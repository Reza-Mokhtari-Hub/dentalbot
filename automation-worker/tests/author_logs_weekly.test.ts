import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import {
  disconnectAuthorConnection,
  loginAuthorWithDentalfy,
  saveAuthorCredentials,
} from "../src/dentalfy/authorAuth.ts";
import { submitArticleToDentalfy } from "../src/dentalfy/client.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import {
  cleanupExpiredLogs,
  exportActivityLogsToCsv,
  exportActivityLogsToJson,
  getActivitySummaryCounters,
  queryActivityLogs,
  queryErrorLogs,
  recordActivityLog,
  redactSensitiveString,
  sanitizeLogValue,
} from "../src/logging/logger.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import {
  evaluateWeeklyReportCron,
  generateWeeklyReport,
  shouldRunWeeklyReportAt,
  zonedDateTimeToUtc,
} from "../src/reporting/weekly.ts";
import { handleWorkerRequest, runScheduledCronTick } from "../src/router.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { WorkerEnv } from "../src/types.ts";

const MIGRATION_0001 = fs.readFileSync(
  new URL("../migrations/0001_init.sql", import.meta.url),
  "utf8"
);
const MIGRATION_0003 = fs.readFileSync(
  new URL("../migrations/0003_author_logs_weekly.sql", import.meta.url),
  "utf8"
);

const MASTER_KEY = "test-master-encryption-key-32-bytes!!";

function makeJwtWithExp(expSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "author-1", exp: expSec })).toString("base64url");
  return `${payload}.${header}.fakesig`;
}

async function setupFreshDb() {
  const db = await createLocalNodeD1Database(":memory:", MIGRATION_0001);
  await ensureAutomationSeedData(db);
  // Apply 0003 explicitly too to verify SQL file syntax cleanly
  const statements = MIGRATION_0003.split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
  return db;
}

describe("Author Auth, Sanitized Activity Logs, and Weekly Reports", () => {
  it("encrypts author credentials/sessions, logs in via /api/auth/login, and never leaks secrets", async () => {
    const db = await setupFreshDb();
    const secretJwt = makeJwtWithExp(Math.floor(Date.now() / 1000) + 86400);
    const cookieSecret = "dentalfy_sid=super_secret_cookie_value_999; HttpOnly; Path=/";

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_should_not_be_used_as_fallback",
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/auth/login" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body || "{}"));
          assert.equal(parsed.email, "author@dentalfy.ir");
          assert.equal(parsed.password, "UltraSecretAuthorPass!23");
          return new Response(
            JSON.stringify({
              success: true,
              token: secretJwt,
              user: {
                _id: "u-author-1",
                name: "دکتر سارا احمدی",
                email: "author@dentalfy.ir",
                role: "author",
                permissions: ["posts:create"],
              },
            }),
            {
              status: 200,
              headers: { "Set-Cookie": cookieSecret },
            }
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    };

    const saved = await saveAuthorCredentials(env, {
      email: "author@dentalfy.ir",
      password: "UltraSecretAuthorPass!23",
      dentalfyBaseUrl: "https://dentalfy.ir",
      authMode: "author_session",
    });
    assert.equal(saved.email, "author@dentalfy.ir");
    assert.equal(saved.hasStoredPassword, true);

    const { connection } = await loginAuthorWithDentalfy(env);
    assert.equal(connection.connectionStatus, "connected");
    assert.equal(connection.authorName, "دکتر سارا احمدی");
    assert.equal(connection.authorRole, "author");
    assert.equal(connection.canPublishDirectly, false);
    assert.ok(connection.lastLoginAt);

    // Raw DB row must store ciphertext, never plaintext password/token/cookie
    const rawRow = await db.prepare("SELECT * FROM author_connections WHERE id = 'default'").first<any>();
    assert.ok(rawRow.encrypted_password && rawRow.password_iv);
    assert.notEqual(rawRow.encrypted_password, "UltraSecretAuthorPass!23");
    assert.ok(!String(rawRow.encrypted_password).includes("UltraSecret"));
    assert.ok(rawRow.encrypted_session_json && rawRow.session_iv);
    assert.ok(!String(rawRow.encrypted_session_json).includes("super_secret_cookie_value_999"));
    assert.ok(!String(rawRow.encrypted_session_json).includes(secretJwt));

    // Activity logs must never contain plaintext password/token/cookie
    const allLogs = await queryActivityLogs(db, { limit: 50 });
    const serialized = JSON.stringify(allLogs.logs);
    assert.ok(!serialized.includes("UltraSecretAuthorPass!23"));
    assert.ok(!serialized.includes("super_secret_cookie_value_999"));
    assert.ok(!serialized.includes(secretJwt));

    // Disconnect clears active session cleanly
    await disconnectAuthorConnection(env);
    const afterDisc = await db.prepare("SELECT connection_status, encrypted_session_json FROM author_connections WHERE id = 'default'").first<any>();
    assert.equal(afterDisc.connection_status, "disconnected");
    assert.equal(afterDisc.encrypted_session_json, null);
  });

  it("handles invalid author credentials (401) without silent fallback to automation token", async () => {
    const db = await setupFreshDb();
    let automationEndpointCalled = false;

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_must_never_be_called",
      LOCAL_DENTALFY_FETCH: async (reqPath) => {
        if (reqPath.startsWith("/api/automation/")) {
          automationEndpointCalled = true;
        }
        if (reqPath === "/api/auth/login") {
          return new Response(JSON.stringify({ error: "ایمیل یا رمز عبور اشتباه است" }), { status: 401 });
        }
        return new Response("Not Found", { status: 404 });
      },
    };

    await saveAuthorCredentials(env, {
      email: "author@dentalfy.ir",
      password: "WrongPassword123",
      authMode: "author_session",
    });

    await assert.rejects(() => loginAuthorWithDentalfy(env), (err: any) => err?.status === 401);

    await assert.rejects(
      () =>
        submitArticleToDentalfy(env, {
          title: "تست مقاله بدون سقوط به توکن",
          slug: "test-no-fallback",
          summary: "خلاصه تست",
          category: "اندودنتیکس",
          tags: ["تست"],
          content: [{ id: "1", type: "text", value: "متن نمونه" }],
          references: [],
          seoTitle: "تست",
          seoDescription: "تست",
          seoKeywords: ["تست"],
          status: "pending",
          automationSource: "dentalfy-cloudflare-ai-worker",
          idempotencyKey: "idem-no-fallback",
          automationJobId: "job-no-fallback",
        }),
      (err: any) => err?.code === "unauthorized"
    );

    assert.equal(automationEndpointCalled, false, "Must NEVER fall back to /api/automation/posts when author_session fails");

    const row = await db.prepare("SELECT connection_status, last_error_code FROM author_connections WHERE id = 'default'").first<any>();
    assert.equal(row.connection_status, "failed");
    assert.equal(row.last_error_code, "INVALID_CREDENTIALS");

    const errs = await queryErrorLogs(db, { category: "auth" });
    assert.ok(errs.length >= 1);
  });

  it("re-authenticates once when session expires (401 on /api/posts/create) and respects admin publish permission", async () => {
    const db = await setupFreshDb();
    let loginCount = 0;
    let createAttempt = 0;
    const submittedStatuses: string[] = [];

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/auth/login") {
          loginCount++;
          return new Response(
            JSON.stringify({
              success: true,
              token: makeJwtWithExp(Math.floor(Date.now() / 1000) + 86400),
              user: {
                _id: "u-admin-1",
                name: "دکتر رضا مختاری",
                email: "admin@dentalfy.ir",
                role: "admin",
                permissions: ["all"],
              },
            }),
            {
              status: 200,
              headers: { "Set-Cookie": `dentalfy_sid=sid_v${loginCount}; HttpOnly` },
            }
          );
        }
        if (reqPath === "/api/posts/create" && init?.method === "POST") {
          createAttempt++;
          if (createAttempt === 1) {
            return new Response(JSON.stringify({ error: "Session expired" }), { status: 401 });
          }
          const body = JSON.parse(String(init.body || "{}"));
          submittedStatuses.push(body.status);
          return new Response(
            JSON.stringify({
              success: true,
              post: { _id: "dfy-post-501", slug: body.slug, status: body.status, title: body.title },
            }),
            { status: 201 }
          );
        }
        return new Response("Not found", { status: 404 });
      },
    };

    await saveAuthorCredentials(env, {
      email: "admin@dentalfy.ir",
      password: "ValidAdminPassword123!",
      authMode: "author_session",
    });
    await loginAuthorWithDentalfy(env);
    assert.equal(loginCount, 1);

    const res = await submitArticleToDentalfy(env, {
      title: "مقاله ایمپلنتولوژی نوین",
      slug: "modern-implantology",
      summary: "خلاصه مقاله",
      category: "ایمپلنتولوژی",
      tags: ["ایمپلنت"],
      content: [{ id: "b1", type: "text", value: "محتوای تست" }],
      references: [],
      seoTitle: "ایمپلنت",
      seoDescription: "ایمپلنت",
      seoKeywords: ["ایمپلنت"],
      status: "published",
      allowDirectPublish: true,
      automationSource: "dentalfy-cloudflare-ai-worker",
      idempotencyKey: "idem-reauth-1",
      automationJobId: "job-reauth-1",
    });

    assert.equal(loginCount, 2, "Should trigger exactly 1 automatic re-login on 401");
    assert.equal(createAttempt, 2);
    assert.equal(res.endpointUsed, "POST /api/posts/create");
    assert.equal(res.post._id, "dfy-post-501");
    assert.equal(res.post.status, "published");
    assert.deepEqual(submittedStatuses, ["published"]);
  });

  it("pauses scheduled runs and logs CRITICAL error when author auth repeatedly fails during cron", async () => {
    const db = await setupFreshDb();
    await db
      .prepare(
        `UPDATE automation_settings
         SET is_enabled = 1, is_paused = 0, schedule_mode = 'daily', daily_count = 1,
             posting_times_json = '["09:00"]', timezone = 'UTC'
         WHERE id = 'default'`
      )
      .run();

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      LOCAL_DENTALFY_FETCH: async () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
    };

    await saveAuthorCredentials(env, {
      email: "author@dentalfy.ir",
      password: "ExpiredOrChangedPassword!",
      authMode: "author_session",
    });

    const tick = await runScheduledCronTick(env, new Date("2026-12-01T09:05:00.000Z"));
    assert.equal(tick.dispatched, false);
    assert.ok(tick.reason.includes("Paused scheduled run"));

    const settingsRow = await db.prepare("SELECT is_paused FROM automation_settings WHERE id = 'default'").first<any>();
    assert.equal(settingsRow.is_paused, 1);

    const crit = await queryErrorLogs(db, { severity: "CRITICAL", category: "auth" });
    assert.ok(crit.length >= 1);
  });

  it("redacts sensitive tokens, JWTs, cookies, and passwords across strings and nested objects", () => {
    const raw =
      "Authorization: Bearer abcdef1234567890 | token dfy_live_secret_98765 | dfybot_internal_12345 | dentalfy_sid=cookie999; eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sigXYZ";
    const redacted = redactSensitiveString(raw);
    assert.ok(!redacted.includes("abcdef1234567890"));
    assert.ok(!redacted.includes("secret_98765"));
    assert.ok(!redacted.includes("internal_12345"));
    assert.ok(!redacted.includes("cookie999"));
    assert.ok(!redacted.includes("sigXYZ"));

    const obj = sanitizeLogValue({
      email: "author@dentalfy.ir",
      password: "MySecretPassword",
      nested: {
        authorization: "Bearer xyz1234567890",
        apiKey: "AIzaSySecretKey12345",
        safeField: "ok",
      },
    }) as any;
    assert.equal(obj.email, "author@dentalfy.ir");
    assert.equal(obj.password, "[REDACTED]");
    assert.equal(obj.nested.authorization, "[REDACTED]");
    assert.equal(obj.nested.apiKey, "[REDACTED]");
    assert.equal(obj.nested.safeField, "ok");
  });

  it("records pipeline activity logs, detects submission failures cleanly, and exports CSV/JSON", async () => {
    const db = await setupFreshDb();
    const enc = await encryptSecret("fake-gemini-key", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p1', 'google-gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled)
         VALUES ('m1', 'p1', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen', 1, 1)`
      )
      .run();
    for (const t of [
      "topic_planning",
      "research_synthesis",
      "article_outlining",
      "article_writing",
      "article_editing",
      "medical_evidence_review",
    ]) {
      await db
        .prepare(
          `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
           VALUES (?, ?, 'p1', 'gemini-4-hydrogen', 1, 1)`
        )
        .bind(`rt-${t}`, t)
        .run();
    }

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      LOCAL_DENTALFY_FETCH: async (reqPath) => {
        if (reqPath === "/api/auth/login") {
          return new Response(
            JSON.stringify({
              success: true,
              token: makeJwtWithExp(Math.floor(Date.now() / 1000) + 86400),
              user: { _id: "u1", name: "Author One", email: "author@dentalfy.ir", role: "author", permissions: [] },
            }),
            { status: 200 }
          );
        }
        if (reqPath === "/api/categories") {
          return new Response(
            JSON.stringify([{ _id: "c1", name: "پروتزهای دندانی", slug: "prosthodontics" }]),
            { status: 200 }
          );
        }
        if (reqPath.startsWith("/api/posts") && !reqPath.startsWith("/api/posts/create")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (reqPath === "/api/automation/content-index") {
          return new Response(JSON.stringify({ articles: [] }), { status: 200 });
        }
        if (reqPath === "/api/media/list") {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        if (reqPath === "/api/posts/create") {
          return new Response(JSON.stringify({ error: "Dentalfy DB temporary error" }), { status: 500 });
        }
        return new Response("Not Found", { status: 404 });
      },
    };

    await saveAuthorCredentials(env, {
      email: "author@dentalfy.ir",
      password: "Password123!",
      authMode: "author_session",
    });
    await loginAuthorWithDentalfy(env);

    const persianText =
      "پروتزهای ثابت دندانی بر پایه زیرکونیا یکی از درمان‌های پرکاربرد در دندانپزشکی ترمیمی و پروتز است که نیازمند تراش دقیق و اکلوزال متعادل است. " +
      "در این مقاله بالینی اصول آماده‌سازی حاشیه، انتخاب سمان رزینی و ارزیابی تماس‌های اکلوژنی بر اساس شواهد علمی مرور می‌شود تا دوام ترمیم افزایش یابد. " +
      "پایش منظم بهداشت اطراف روکش و بررسی رادیوگرافیک مارجین‌ها نقش تعیین‌کننده‌ای در پیشگیری از پوسیدگی ثانویه و التهاب لثه دارد.";

    const mockAdapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 10, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        if (req.systemPrompt.includes("article_writing")) {
          const md = [
            "## مبانی بالینی و طراحی خط خاتمه تراش",
            "",
            persianText + " [1]",
            "",
            "## آماده‌سازی سطح داخلی روکش زیرکونیا",
            "",
            persianText + " [1]",
            "",
            "## پروتکل ایزولاسیون و سمان‌گذاری نهایی",
            "",
            persianText,
            "",
            persianText,
            "",
            "- ایزولاسیون کامل حاشیه تراش با رابردم یا نخ رترکشن",
            "- تمیزکاری پس از امتحان کلینیکی با خمیر غیرچرب",
            "- استفاده از پرایمر حاوی مونومر MDP برای استحکام باند پایدار [1]",
          ].join("\n");
          return {
            text: md,
            promptTokens: 100,
            completionTokens: 200,
            totalTokens: 300,
            latencyMs: 40,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        return {
          text: "ok",
          promptTokens: 5,
          completionTokens: 5,
          totalTokens: 10,
          latencyMs: 10,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async <T = Record<string, unknown>>(_m: string, req: { systemPrompt: string }) => {
        const makeResp = (data: unknown, promptTokens = 20, completionTokens = 20, latencyMs = 20) => ({
          data: data as T,
          raw: {
            text: JSON.stringify(data),
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
            latencyMs,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          },
        });
        if (req.systemPrompt.includes("topic_planning")) {
          return makeResp(
            {
              title: "اصول تراش و سمان‌گذاری روکش‌های تمام سرامیک زیرکونیا",
              englishQuery: "zirconia crown preparation resin cementation dentistry",
              subcategory: "پروتز ثابت",
              angle: "بررسی بالینی عوامل موفقیت باندینگ",
              educationalObjective: "شناخت مراحل تراش و سمان",
              searchIntent: "پروتکل سمان روکش زیرکونیا",
              keywords: ["زیرکونیا", "پروتز ثابت", "سمان رزینی"],
            },
            20,
            30,
            25
          );
        }
        if (req.systemPrompt.includes("research_synthesis")) {
          return makeResp({
            establishedFacts: ["آماده‌سازی سطح زیرکونیا با ایر ابریژن و MDP باند را تقویت می‌کند."],
          });
        }
        if (req.systemPrompt.includes("article_outlining")) {
          return makeResp({
            title: "اصول تراش و سمان‌گذاری روکش‌های تمام سرامیک زیرکونیا",
            sections: [{ heading: "آماده‌سازی سطح", subheadings: [], keyPoints: ["MDP"] }],
          });
        }
        if (req.systemPrompt.includes("article_writing")) {
          return makeResp(
            {
              title: "اصول تراش و سمان‌گذاری روکش‌های تمام سرامیک زیرکونیا",
              slug: "zirconia-crown-cementation-guide",
              summary: "راهنمای علمی و بالینی اصول تراش و سمان‌گذاری روکش‌های زیرکونیا بر اساس شواهد کارآزمایی‌های بالینی.",
              seoTitle: "اصول تراش و سمان‌گذاری روکش‌های زیرکونیا | راهنمای بالینی",
              seoDescription: "بررسی علمی پروتکل آماده‌سازی سطح زیرکونیا، انتخاب سمان رزینی حاوی MDP و کنترل اکلوژن در پروتز ثابت.",
              seoKeywords: ["زیرکونیا", "پروتز ثابت", "سمان رزینی"],
              tags: ["زیرکونیا", "پروتز ثابت"],
              blocks: [
                { id: "h1", type: "heading", value: { text: "مبانی بالینی و طراحی خط خاتمه تراش", level: 2 } },
                { id: "t1", type: "text", value: persianText },
                { id: "h2", type: "heading", value: { text: "آماده‌سازی سطح داخلی روکش زیرکونیا", level: 2 } },
                { id: "t2", type: "text", value: persianText },
                { id: "h3", type: "heading", value: { text: "پروتکل ایزولاسیون و سمان‌گذاری نهایی", level: 2 } },
                { id: "t3", type: "text", value: persianText },
                { id: "t4", type: "text", value: persianText },
                { id: "t5", type: "text", value: persianText },
                { id: "t6", type: "text", value: persianText },
                {
                  id: "l1",
                  type: "list",
                  value: {
                    listType: "unordered",
                    items: ["ایزولاسیون کامل حاشیه تراش", "تمیزکاری پس از امتحان کلینیکی", "استفاده از پرایمر حاوی مونومر MDP"],
                  },
                },
              ],
              citedReferenceIndices: [1],
            },
            100,
            200,
            40
          );
        }
        return makeResp({
          needsRevision: false,
          rubricScores: {
            scientificAccuracy: 92,
            practicalUsefulness: 91,
            originality: 90,
            completeness: 89,
            educationalClarity: 90,
            logicalStructure: 90,
            persianQuality: 92,
            seoQuality: 90,
          },
        });
      },
    });

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "پروتزهای دندانی",
      requestedSubmissionStatus: "pending",
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any) => {
      const u = String(url);
      if (u.includes("eutils.ncbi.nlm.nih.gov") && u.includes("esearch")) {
        return new Response(JSON.stringify({ esearchresult: { idlist: ["39000111"] } }), { status: 200 });
      }
      if (u.includes("eutils.ncbi.nlm.nih.gov") && u.includes("esummary")) {
        return new Response(
          JSON.stringify({
            result: {
              uids: ["39000111"],
              "39000111": {
                title: "Zirconia Crown Cementation Outcomes",
                pubdate: "2024",
                fulljournalname: "Journal of Prosthodontics",
                authors: [{ name: "Lee K" }],
                articleids: [{ idtype: "doi", value: "10.1016/j.prosdent.2024.01.001" }],
                pubtype: ["Systematic Review"],
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
    };

    try {
      const pipeRes = await runArticleJobPipeline({ env, jobId, adapterFactory: mockAdapterFactory });
      assert.equal(pipeRes.status, "submission_failed");
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Must record submission_failed status (not completed) and log ERROR in error_logs
    const jobRow = await db.prepare("SELECT status FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(jobRow.status, "submission_failed");

    const submitErrs = await queryErrorLogs(db, { jobId, category: "dentalfy_submit" });
    assert.ok(submitErrs.length >= 1);

    const jobActivities = await queryActivityLogs(db, { jobId });
    assert.ok(jobActivities.total >= 2);

    const counters = await getActivitySummaryCounters(db);
    assert.ok(counters.articlesGenerated >= 1);
    assert.ok(counters.failedRuns >= 1);

    const csv = exportActivityLogsToCsv(jobActivities.logs);
    assert.ok(csv.includes("timestamp_utc"));
    assert.ok(csv.includes(jobId));

    const jsonStr = exportActivityLogsToJson(jobActivities.logs);
    const parsedJson = JSON.parse(jsonStr);
    assert.equal(parsedJson.count, jobActivities.logs.length);
  });

  it("generates accurate real-data weekly reports, handles DST windows, and preserves reports during log cleanup", async () => {
    const db = await setupFreshDb();

    // Seed an old activity log (120 days ago) and an old error log
    const oldTs = new Date(Date.now() - 120 * 86400_000).toISOString();
    const recentTs = new Date(Date.now() - 2 * 3600_000).toISOString();

    await recordActivityLog(db, {
      severity: "INFO",
      category: "system",
      action: "old_event",
      description: "رویداد قدیمی قابل پاکسازی",
      timestamp: new Date(oldTs),
    });
    await recordActivityLog(db, {
      severity: "SUCCESS",
      category: "generation",
      action: "generation_completed",
      description: "مقاله جدید تولید شد",
      durationMs: 4200,
      timestamp: new Date(recentTs),
      jobId: "job-wk-1",
    });
    await recordActivityLog(db, {
      severity: "SUCCESS",
      category: "dentalfy_submit",
      action: "article_published",
      description: "مقاله با حساب نویسنده منتشر شد",
      timestamp: new Date(recentTs),
      jobId: "job-wk-1",
      articleId: "art-wk-1",
    });
    await recordActivityLog(db, {
      severity: "WARNING",
      category: "duplicate",
      action: "duplicate_rejected",
      description: "موضوع تکراری رد شد",
      timestamp: new Date(recentTs),
    });

    // Generate weekly report
    const { report, summary } = await generateWeeklyReport(db, {
      triggerType: "manual",
      runLogCleanup: false,
    });

    assert.equal(summary.articlesGeneratedCount, 1);
    assert.equal(summary.articlesSubmittedCount, 1);
    assert.equal(summary.articlesPublishedCount, 1);
    assert.equal(summary.duplicatesDetectedAndSkipped, 1);
    assert.equal(summary.scheduledJobsSummary.avgGenerationDurationMs, 4200);
    assert.ok(report.markdown_report.includes("# گزارش هفتگی عملکرد ربات تحریریه دنتالفای"));

    // Run log retention cleanup (90 days): old activity log deleted, recent kept, weekly_reports untouched!
    const cleanup = await cleanupExpiredLogs(db, 90);
    assert.equal(cleanup.deletedActivityLogs, 1);

    const remainingReports = await db.prepare("SELECT COUNT(*) as cnt FROM weekly_reports").first<{ cnt: number }>();
    assert.equal(remainingReports?.cnt, 1, "weekly_reports archive MUST NEVER be deleted by operational log cleanup");

    // DST-aware timezone conversion check: America/New_York spring forward (2026-03-08 09:00 EDT = 13:00 UTC)
    const dstSpring = zonedDateTimeToUtc(2026, 3, 8, 9, 0, "America/New_York");
    assert.equal(dstSpring.toISOString(), "2026-03-08T13:00:00.000Z");
    // Before spring forward (2026-03-07 09:00 EST = 14:00 UTC)
    const dstStandard = zonedDateTimeToUtc(2026, 3, 7, 9, 0, "America/New_York");
    assert.equal(dstStandard.toISOString(), "2026-03-07T14:00:00.000Z");

    // Weekly cron schedule match & idempotency check
    await db
      .prepare("UPDATE weekly_report_settings SET enabled = 1, report_day = 5, report_time = '09:00', timezone = 'UTC', last_generated_at = NULL WHERE id = 'default'")
      .run();
    const fridayMorningUtc = new Date("2026-12-04T09:05:00.000Z"); // Friday = 5
    assert.equal(fridayMorningUtc.getUTCDay(), 5);

    const wkTick1 = await evaluateWeeklyReportCron(db, fridayMorningUtc);
    assert.equal(wkTick1.generated, true);
    assert.ok(wkTick1.reportId);

    // Running cron again 10 minutes later in the same period must NOT duplicate
    const wkTick2 = await evaluateWeeklyReportCron(db, new Date("2026-12-04T09:15:00.000Z"));
    assert.equal(wkTick2.generated, false);

    // Check shouldRunWeeklyReportAt rejects wrong day
    const wrongDay = shouldRunWeeklyReportAt(
      {
        id: "default",
        enabled: 1,
        report_day: 5,
        report_time: "09:00",
        timezone: "UTC",
        retention_days: 90,
        last_generated_at: null,
        next_run_at: null,
        updated_at: "",
      },
      new Date("2026-12-03T09:05:00.000Z") // Thursday = 4
    );
    assert.equal(wrongDay.due, false);
  });

  it("enforces operator authentication on all author-connection, activity-log, and weekly-report routes", async () => {
    const db = await setupFreshDb();
    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
    };

    const protectedEndpoints: Array<{ method: string; path: string }> = [
      { method: "GET", path: "/api/v1/author-connection" },
      { method: "PUT", path: "/api/v1/author-connection" },
      { method: "POST", path: "/api/v1/author-connection/test" },
      { method: "POST", path: "/api/v1/author-connection/reconnect" },
      { method: "POST", path: "/api/v1/author-connection/disconnect" },
      { method: "GET", path: "/api/v1/activity-logs" },
      { method: "GET", path: "/api/v1/activity-logs/summary" },
      { method: "GET", path: "/api/v1/activity-logs/export?format=csv" },
      { method: "POST", path: "/api/v1/activity-logs/cleanup" },
      { method: "GET", path: "/api/v1/error-logs" },
      { method: "GET", path: "/api/v1/weekly-reports" },
      { method: "POST", path: "/api/v1/weekly-reports/generate" },
      { method: "GET", path: "/api/v1/weekly-reports/settings" },
      { method: "PUT", path: "/api/v1/weekly-reports/settings" },
    ];

    for (const ep of protectedEndpoints) {
      const req = new Request(`https://bot.example.com${ep.path}`, {
        method: ep.method,
        body: ep.method === "GET" ? undefined : "{}",
      });
      const res = await handleWorkerRequest(req, env);
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${ep.method} ${ep.path}`);
    }
  });
});
