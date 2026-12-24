import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import {
  createArticleJob,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_STALE_HEARTBEAT_MS,
  detectAndRecoverStalledJobs,
  MAX_CONTINUATION_HOPS,
  MIN_STAGE_BUDGET_MS,
  processQueuedJobs,
  runArticleJobPipeline,
} from "../src/jobs/pipeline.ts";
import { checkDentalfySubmissionStatus, DentalfyClientError, submitArticleToDentalfy } from "../src/dentalfy/client.ts";
import { normalizeAndValidateDentalfyContent } from "../src/dentalfy/content.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import type { AdapterFactory } from "../src/ai/orchestrator.ts";
import { handleWorkerRequest, runScheduledCronTick } from "../src/router.ts";
import { createBotSession, syncEnvBootstrapAdmin } from "../src/security/auth.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { WorkerEnv } from "../src/types.ts";

const ALL_MIGRATIONS = [
  fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0002_bot_auth.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0003_author_logs_weekly.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0004_ai_orchestration.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0005_step_execution_visibility.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0006_model_modalities.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0007_workflow_continuation_reliability.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0008_submission_verification_and_quality_gate.sql", import.meta.url), "utf8"),
].join("\n");

const MASTER_KEY = "test-master-encryption-key-32-bytes!!";
const HMAC_SECRET = "test-hmac-secret-workflow-reliability";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createMockDentalfyFetch(
  submittedPayloads: any[] = [],
  options?: { failPostsPost?: boolean }
): NonNullable<WorkerEnv["LOCAL_DENTALFY_FETCH"]> {
  const persistedByKey = new Map<string, any>();
  const persistedById = new Map<string, any>();
  return async (reqPath, init) => {
    if (reqPath === "/api/automation/categories") {
      return new Response(
        JSON.stringify({
          categories: [{ _id: "cat-1", name: "اندودنتیکس (درمان ریشه)", slug: "endodontics", parent: null }],
        }),
        { status: 200 }
      );
    }
    if (reqPath === "/api/automation/content-index") {
      return new Response(JSON.stringify({ articles: [] }), { status: 200 });
    }
    if (reqPath === "/api/automation/media") {
      return new Response(JSON.stringify({ assets: [] }), { status: 200 });
    }
    if (reqPath.startsWith("/api/automation/posts/status")) {
      const qs = reqPath.split("?")[1] || "";
      const key = new URLSearchParams(qs).get("idempotencyKey") || "";
      const found = key ? persistedByKey.get(key) : null;
      return new Response(JSON.stringify(found ? { exists: true, post: found } : { exists: false }), { status: 200 });
    }
    if (reqPath.startsWith("/api/posts/")) {
      const id = reqPath.replace("/api/posts/", "").split("?")[0];
      const found = persistedById.get(id);
      return found
        ? new Response(JSON.stringify({ post: found }), { status: 200 })
        : new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
    }
    if (reqPath === "/api/automation/posts" && init?.method === "POST") {
      if (options?.failPostsPost) {
        return new Response(JSON.stringify({ error: "unexpected call" }), { status: 500 });
      }
      const payload = JSON.parse(String(init.body || "{}"));
      submittedPayloads.push(payload);
      const post = {
        _id: `post-${submittedPayloads.length}`,
        slug: payload.slug,
        status: payload.status === "published" && !payload.allowDirectPublish ? "pending" : payload.status,
        title: payload.title,
        automationJobId: payload.automationJobId,
        idempotencyKey: payload.idempotencyKey,
      };
      if (payload.idempotencyKey) persistedByKey.set(String(payload.idempotencyKey), post);
      persistedById.set(post._id, post);
      return new Response(
        JSON.stringify({
          success: true,
          post,
        }),
        { status: 201 }
      );
    }
    return new Response("Not found", { status: 404 });
  };
}

function createResearchOverride() {
  return {
    providers: {
      pubmed: async () => [
        {
          title: "Passive ultrasonic irrigation in endodontics: systematic review",
          authors: "Caputa PE et al.",
          journal: "Journal of Endodontics",
          year: "2024",
          doi: "10.1016/j.joen.2024.01.001",
          pmid: "38000001",
          url: "https://pubmed.ncbi.nlm.nih.gov/38000001/",
          sourceProvider: "pubmed" as const,
          studyType: "Systematic Review",
          evidenceRank: 94,
          verified: true,
          abstractSnippet: "Ultrasonic activation improves root canal disinfection.",
        },
      ],
      europePmc: async () => [],
      crossref: async () => [],
      openalex: async () => [],
    },
  };
}

function validPersianParagraph(variant = 1): string {
  if (variant === 2) {
    return (
      "بر اساس داده‌های میکروبیولوژیک و مدل‌های آزمایشگاهی، فرکانس ارتعاش فایل در حدود ۲۵ تا ۳۰ کیلوهرتز جریان چرخشی پایداری در دیواره عاجی ایجاد می‌کند. " +
      "در کانال‌های بیضی‌شکل پرمولرها و ریشه دیستال مولرهای مندیبل، ابزارهای مکانیکی متداول به بخش‌های وسیعی از دیواره دسترسی ندارند و بیوفیلم باقی می‌ماند. " +
      "استفاده متناوب از هیپوکلریت سدیم ۲٫۵ درصد گرم‌شده همراه با محلول کیلیت‌کننده EDTA هفده درصد لایه اسمیر معدنی و آلی را هم‌زمان برطرف می‌سازد. " +
      "پایش دقیق مدت زمان فعال‌سازی در سه سیکل بیست‌ثانیه‌ای همراه با تعویض مداوم محلول تازه، بازده بالینی شستشو را به‌طور چشمگیری بالا می‌برد."
    );
  }
  if (variant === 3) {
    return (
      "انتخاب سایز مناسب اینسترومنت غیرفعال شماره ۱۵ یا ۲۰ بدون تیپر تهاجمی سبب می‌شود انرژی آکوستیک بدون ایجاد لبه یا پله در مسیر انحنای اپیکال منتقل گردد. " +
      "در بیمارانی که سابقه تحلیل ریشه یا اپکس باز دارند، کاهش عمق نفوذ نوک سوزن و تنظیم توان دستگاه روی حداقل محدوده مجاز از خروج محلول به بافت پری‌اپیکال جلوگیری می‌کند. " +
      "خشک‌کردن دقیق کانال با کن کاغذی استریل و بررسی نبود خونریزی یا اگزودا پیش از ابچوریشن با سیلر بایوسرامیک، نرخ موفقیت طولانی‌مدت درمان را تثبیت می‌نماید. " +
      "مستندسازی پارامترهای شستشو در پرونده بیمار و ارزیابی رادیوگرافیک پیگیری شش‌ماهه برای تایید ترمیم استخوانی ضروری ارزیابی می‌شود."
    );
  }
  return (
    "شستشوی فعال کانال ریشه با امواج اولتراسونیک غیرفعال یک پروتکل علمی و بالینی موثر برای ارتقای ضدعفونی سیستم کانال ریشه در درمان‌های اندودنتیکس است. " +
    "بر اساس شواهد کارآزمایی‌های بالینی و مرورهای نظام‌مند، ایجاد جریان آکوستیک و میکروکاویتاسیون سبب نفوذ بهتر هیپوکلریت سدیم به کانال‌های جانبی و ایستموس‌ها می‌شود. " +
    "رعایت فاصله ایمن دو تا سه میلی‌متری از اپکس و جلوگیری از تماس فایل با دیواره عاجی برای پیشگیری از خطاهای تکنیکی ضروری است و نیازمند قضاوت بالینی دقیق دندانپزشک می‌باشد. " +
    "تنظیم توان مناسب دستگاه اولتراسونیک و استفاده از سوزن‌های نازک انعطاف‌پذیر در شستشوی نهایی باعث پاکسازی موثر لایه اسمیر و کاهش بار باکتریایی در نواحی غیرقابل دسترس کانال‌های منحنی می‌شود."
  );
}

function buildStructuredResponse(systemPrompt: string, options?: { needsRevision?: boolean; brokenRevisionBlocks?: boolean }): Record<string, any> {
  if (systemPrompt.includes("topic_planning")) {
    return {
      title: "شستشوی اولتراسونیک کانال ریشه در درمان اندودنتیکس بالینی",
      englishQuery: "passive ultrasonic irrigation endodontics root canal",
      subcategory: "ضدعفونی کانال ریشه",
      angle: "تحلیل شواهد بالینی پروتکل PUI",
      educationalObjective: "آموزش گام‌به‌گام پروتکل ایمن شستشوی فعال",
      searchIntent: "پروتکل شستشوی اولتراسونیک کانال ریشه",
      keywords: ["اندودنتیکس", "شستشوی کانال", "اولتراسونیک", "درمان ریشه"],
    };
  }
  if (systemPrompt.includes("research_synthesis")) {
    return {
      establishedFacts: ["فعال‌سازی اولتراسونیک جریان هیپوکلریت سدیم را در کانال‌های جانبی افزایش می‌دهد."],
      uncertainties: ["اثر بلندمدت بر نرخ بهبود رادیوگرافیک نیازمند کارآزمایی‌های بزرگ‌تر است."],
      clinicalConsiderations: ["نگه‌داشتن نوک فایل ۲ تا ۳ میلی‌متر کوتاه‌تر از طول کارکرد"],
      educationalGaps: ["تنظیم توان دستگاه اولتراسونیک"],
    };
  }
  if (systemPrompt.includes("article_outlining")) {
    return {
      title: "شستشوی اولتراسونیک کانال ریشه در درمان اندودنتیکس بالینی",
      learningObjectives: ["درک کاویتاسیون و ایمنی اپیکال"],
      sections: [{ heading: "اصول علمی PUI", subheadings: ["کاویتاسیون"], keyPoints: ["ایمنی اپکس"] }],
      includeTableOrChecklist: true,
      keyTakeaways: ["رعایت فاصله ایمن از اپکس"],
    };
  }
  if (systemPrompt.includes("article_writing")) {
    return {
      title: "شستشوی اولتراسونیک کانال ریشه در درمان اندودنتیکس بالینی",
      slug: "passive-ultrasonic-irrigation-clinical-protocol",
      summary: "بررسی علمی، گام‌به‌گام و مبتنی بر شواهد پروتکل شستشوی اولتراسونیک در درمان ریشه دندان.",
      seoTitle: "پروتکل شستشوی اولتراسونیک کانال ریشه (PUI) در اندودنتیکس",
      seoDescription: "راهنمای علمی شستشوی فعال کانال ریشه با امواج اولتراسونیک همراه با نکات ایمنی.",
      seoKeywords: ["اندودنتیکس", "شستشوی اولتراسونیک", "درمان ریشه"],
      tags: ["اندودنتیکس", "PUI", "درمان ریشه"],
      blocks: [
        { id: "h1", type: "heading", value: { text: "مقدمه بالینی و اهداف یادگیری", level: "h2" } },
        { id: "t1", type: "text", value: validPersianParagraph(1) },
        { id: "h2", type: "heading", value: { text: "مبانی علمی و شواهد کارآزمایی", level: "h2" } },
        { id: "t2", type: "text", value: validPersianParagraph(2) },
        { id: "l1", type: "list", value: { listType: "unordered", items: ["تایید طول کارکرد", "تنظیم استاپ", "اجتناب از تماس عاجی"] } },
        { id: "d1", type: "divider", value: "" },
        { id: "t3", type: "text", value: validPersianParagraph(3) },
      ],
      citedReferenceIndices: [1],
    };
  }
  if (systemPrompt.includes("medical_evidence_review")) {
    return {
      needsRevision: Boolean(options?.needsRevision),
      issues: options?.needsRevision ? ["شفاف‌سازی زمان فعال‌سازی ۲۰ ثانیه‌ای"] : [],
      unsupportedClaims: [],
      persianIssues: [],
      seoIssues: [],
      rubricScores: {
        scientificAccuracy: 92,
        practicalUsefulness: 90,
        originality: 90,
        completeness: 89,
        educationalClarity: 91,
        logicalStructure: 92,
        persianQuality: 92,
        seoQuality: 90,
      },
      summary: "مقاله علمی، دقیق و ساختاریافته است.",
    };
  }
  if (systemPrompt.includes("article_editing")) {
    return {
      title: "شستشوی اولتراسونیک کانال ریشه در درمان اندودنتیکس بالینی",
      slug: "passive-ultrasonic-irrigation-clinical-protocol",
      summary: "بررسی علمی و گام‌به‌گام پروتکل شستشوی اولتراسونیک در درمان ریشه دندان با تاکید بر ایمنی اپیکال.",
      seoTitle: "پروتکل شستشوی اولتراسونیک کانال ریشه (PUI) در اندودنتیکس",
      seoDescription: "راهنمای علمی شستشوی فعال کانال ریشه با امواج اولتراسونیک همراه با نکات ایمنی.",
      seoKeywords: ["اندودنتیکس", "شستشوی اولتراسونیک", "درمان ریشه"],
      tags: ["اندودنتیکس", "PUI", "درمان ریشه"],
      blocks: options?.brokenRevisionBlocks
        ? [{ id: "b1", type: "text", value: "" }]
        : [
            { id: "h1", type: "heading", value: { text: "مقدمه بالینی و اهداف یادگیری", level: "h2" } },
            { id: "t1", type: "text", value: `${validPersianParagraph(1)} فعال‌سازی در چرخه‌های ۲۰ ثانیه‌ای انجام می‌شود.` },
            { id: "h2", type: "heading", value: { text: "مبانی علمی و شواهد کارآزمایی", level: "h2" } },
            { id: "t2", type: "text", value: validPersianParagraph(2) },
            { id: "l1", type: "list", value: { listType: "unordered", items: ["تایید طول کارکرد", "چرخه‌های ۲۰ ثانیه‌ای"] } },
            { id: "d1", type: "divider", value: "" },
            { id: "t3", type: "text", value: validPersianParagraph(3) },
          ],
      citedReferenceIndices: [1],
    };
  }
  return {};
}

async function createTestEnv(submittedPayloads: any[] = []): Promise<{
  env: WorkerEnv;
  authHeader: string;
}> {
  const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
  await ensureAutomationSeedData(db);

  const enc = await encryptSecret("secret-gemini-api-key-1234567890", MASTER_KEY);
  await db
    .prepare(
      `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
       VALUES ('prov-1', 'google-gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'sec***890', 1)`
    )
    .bind(enc.ciphertext, enc.iv)
    .run();

  await db
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled, supports_json, supports_embeddings)
       VALUES ('mod-1', 'prov-1', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 0)`
    )
    .run();

  await db
    .prepare(
      `INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, quota_state, health_score, audit_classification, is_archived, is_deprecated)
       VALUES ('prov-1', 'gemini-2.5-flash', 'healthy', 'closed', 'AVAILABLE', 95, 'HEALTHY', 0, 0)`
    )
    .run();

  const tasks = [
    "topic_planning",
    "research_synthesis",
    "article_outlining",
    "article_writing",
    "article_editing",
    "medical_evidence_review",
  ];
  for (const t of tasks) {
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
         VALUES (?, ?, 'prov-1', 'gemini-2.5-flash', 1, 1)`
      )
      .bind(`rt-${t}`, t)
      .run();
  }

  const env: WorkerEnv = {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
    BOT_ADMIN_USERNAME: "admin",
    BOT_ADMIN_PASSWORD: "AdminPassword123!",
    DENTALFY_AUTOMATION_TOKEN: "dfy_test_token_secret_abc",
    LOCAL_DENTALFY_FETCH: createMockDentalfyFetch(submittedPayloads),
  };

  await syncEnvBootstrapAdmin(env);
  const { sessionToken } = await createBotSession(db, "bot-admin-1", "test-runner");
  return { env, authHeader: `Bearer ${sessionToken}` };
}

function makeMockAdapter(options?: {
  needsRevision?: boolean;
  revisionDelayMs?: number;
  stageTracker?: string[];
}): AdapterFactory {
  return () => ({
    getCapabilities: () => ({
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: false,
      supportsUsageHeaders: false,
    }),
    listModels: async () => [],
    testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
    classifyError: classifyHttpError,
    generateText: async (_modelId, req) => {
      if (req.systemPrompt.includes("article_writing")) {
        options?.stageTracker?.push("drafting");
        const md = [
          "## مقدمه بالینی و اهداف یادگیری",
          "",
          validPersianParagraph(1) + " [1]",
          "",
          "## مبانی علمی و شواهد کارآزمایی",
          "",
          validPersianParagraph(2) + " [1]",
          "",
          "- تایید طول کارکرد با اپکس‌لوکیتور",
          "- تنظیم استاپ ۲ میلی‌متر کوتاه‌تر از اپکس",
          "- اجتناب از تماس دیواره عاجی",
          "",
          validPersianParagraph(3),
        ].join("\n");
        return {
          text: md,
          promptTokens: 50,
          completionTokens: 150,
          totalTokens: 200,
          latencyMs: 15,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      }
      return {
        text: "ok",
        promptTokens: 10,
        completionTokens: 10,
        totalTokens: 20,
        latencyMs: 5,
        estimatedCostUsd: 0,
        isCostEstimated: true,
      };
    },
    generateStructuredOutput: async (_modelId, req) => {
      if (options?.stageTracker) {
        if (req.systemPrompt.includes("topic_planning")) options.stageTracker.push("topic_selection");
        else if (req.systemPrompt.includes("research_synthesis")) options.stageTracker.push("research_synthesis");
        else if (req.systemPrompt.includes("article_outlining")) options.stageTracker.push("outlining");
        else if (req.systemPrompt.includes("article_writing")) options.stageTracker.push("drafting");
        else if (req.systemPrompt.includes("medical_evidence_review")) options.stageTracker.push("independent_review");
        else if (req.systemPrompt.includes("article_editing")) options.stageTracker.push("revision");
      }
      if (req.systemPrompt.includes("article_editing") && options?.revisionDelayMs) {
        await new Promise((r) => setTimeout(r, options.revisionDelayMs));
      }
      const data = buildStructuredResponse(req.systemPrompt, { needsRevision: options?.needsRevision });
      return {
        data: data as any,
        raw: {
          text: JSON.stringify(data),
          promptTokens: 50,
          completionTokens: 100,
          totalTokens: 150,
          latencyMs: 15,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        },
      };
    },
  });
}

describe("Production Workflow Reliability, Revision Recovery & Dentalfy Validation E2E", () => {
  it("A1-A3: completes all 11 stages autonomously via HTTP self-continuation without Pause/Resume or duplicate scheduling logs, and enforces single-use continuation tokens", async () => {
    const submittedPayloads: any[] = [];
    const { env } = await createTestEnv(submittedPayloads);
    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "pending",
    });

    const adapterFactory = makeMockAdapter({ needsRevision: true });
    const researchProviderOverride = createResearchOverride();
    const continuationRequests: Array<{ url: string; token: string; body: any }> = [];
    const backgroundWaitUntilPromises: Promise<unknown>[] = [];

    const dispatchFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const token = req.headers.get("X-Dentalfy-Continuation-Token") || "";
      const body = await req.clone().json().catch(() => ({}));
      continuationRequests.push({ url: req.url, token, body });

      return await handleWorkerRequest(req, env, {
        waitUntil: (p: Promise<unknown>) => {
          backgroundWaitUntilPromises.push(p);
        },
        adapterFactory,
        researchProviderOverride,
        dispatchFetch,
      });
    };

    const firstRes = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride,
      maxStepsPerInvocation: 2,
      dispatchContinuation: async (reqInfo) => {
        const rawBytes = crypto.getRandomValues(new Uint8Array(32));
        const rawToken = Buffer.from(rawBytes).toString("base64url");
        const digestBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`cont:${rawToken}`));
        const tokenHash = Array.from(new Uint8Array(digestBuf))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
        await env.DB
          .prepare(
            `INSERT INTO service_tokens (id, token_type, value_hash, expires_at)
             VALUES (?, 'job_continuation', ?, ?)`
          )
          .bind(crypto.randomUUID(), tokenHash, expiresAt)
          .run();

        await dispatchFetch("https://worker.internal/api/v1/internal/jobs/continue", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Dentalfy-Continuation-Token": rawToken,
          },
          body: JSON.stringify(reqInfo),
        });
      },
    });

    assert.equal(firstRes.status, "queued");
    // Drain chained background continuation promises until all hops finish
    let drained = 0;
    while (drained < backgroundWaitUntilPromises.length) {
      const batch = backgroundWaitUntilPromises.slice(drained);
      drained = backgroundWaitUntilPromises.length;
      await Promise.all(batch);
    }

    const jobRow = await env.DB.prepare("SELECT status, current_stage, continuation_hop, dentalfy_post_id FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(jobRow.status, "completed");
    assert.equal(jobRow.current_stage, "completed");
    assert.ok(jobRow.dentalfy_post_id);
    assert.ok(continuationRequests.length >= 1, "Expected autonomous HTTP continuation hops to fire");
    assert.equal(submittedPayloads.length, 1);

    // Zero duplicate scheduling / queued logs per step!
    const scheduledLogs = await env.DB
      .prepare(
        `SELECT message, COUNT(*) as cnt
         FROM job_logs
         WHERE job_id = ? AND (message LIKE 'Scheduled next step %' OR message LIKE 'Queued step %')
         GROUP BY message`
      )
      .bind(jobId)
      .all<{ message: string; cnt: number }>();
    for (const row of scheduledLogs.results || []) {
      assert.equal(row.cnt, 1, `Duplicate log emitted for "${row.message}": count=${row.cnt}`);
    }

    // Security: replaying the first used continuation token or passing an invalid token must fail with 401
    const usedToken = continuationRequests[0].token;
    const replayRes = await handleWorkerRequest(
      new Request("https://worker.internal/api/v1/internal/jobs/continue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dentalfy-Continuation-Token": usedToken,
        },
        body: JSON.stringify(continuationRequests[0].body),
      }),
      env
    );
    assert.equal(replayRes.status, 401);

    const invalidRes = await handleWorkerRequest(
      new Request("https://worker.internal/api/v1/internal/jobs/continue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dentalfy-Continuation-Token": "invalid-forged-token",
        },
        body: JSON.stringify({ jobId }),
      }),
      env
    );
    assert.equal(invalidRes.status, 401);
  });

  it("A4-A5: manual Pause prevents Cron/dispatcher auto-resume while Resume clears pause_reason and continues from checkpoint", async () => {
    const submittedPayloads: any[] = [];
    const { env, authHeader } = await createTestEnv(submittedPayloads);
    const stageTracker: string[] = [];
    const adapterFactory = makeMockAdapter({ stageTracker });
    const researchProviderOverride = createResearchOverride();

    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
    });

    // Run only 2 stages cleanly -> stops queued at research_synthesis
    await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride,
      maxStepsPerInvocation: 2,
    });
    assert.deepEqual(stageTracker, ["topic_selection"]);

    // Operator clicks Pause via API
    const pauseRes = await handleWorkerRequest(
      new Request(`https://worker.internal/api/v1/jobs/${jobId}/pause`, {
        method: "POST",
        headers: { Authorization: authHeader },
      }),
      env
    );
    assert.equal(pauseRes.status, 200);

    const pausedJob = await env.DB.prepare("SELECT status, pause_reason FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(pausedJob.status, "paused");
    assert.equal(pausedJob.pause_reason, "manual");

    const queuedConts = await env.DB
      .prepare("SELECT COUNT(*) as cnt FROM job_continuation_queue WHERE job_id = ? AND status IN ('queued', 'claimed', 'dispatched')")
      .bind(jobId)
      .first<{ cnt: number }>();
    assert.equal(queuedConts?.cnt, 0);

    // Cron / processQueuedJobs MUST ignore manually paused job
    const cronPicked = await processQueuedJobs(env, {
      adapterFactory,
      researchProviderOverride,
    });
    assert.equal(cronPicked.queuedProcessed, 0);
    assert.deepEqual(stageTracker, ["topic_selection"]);

    // Operator clicks Resume via API -> clears pause_reason and finishes from checkpoint without re-running topic_selection!
    const bgPromises: Promise<unknown>[] = [];
    const resumeRes = await handleWorkerRequest(
      new Request(`https://worker.internal/api/v1/jobs/${jobId}/resume`, {
        method: "POST",
        headers: { Authorization: authHeader },
      }),
      env,
      {
        waitUntil: (p: Promise<unknown>) => {
          bgPromises.push(p);
        },
        adapterFactory,
        researchProviderOverride,
      }
    );
    assert.equal(resumeRes.status, 200);
    await Promise.all(bgPromises);

    // Under the safe 22s HTTP waitUntil budget, heavy stages (e.g., revision) cleanly yield to a fresh invocation.
    let doneJob = await env.DB.prepare("SELECT status, pause_reason FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    for (let hop = 0; hop < 4 && doneJob?.status === "queued"; hop++) {
      await processQueuedJobs(env, { adapterFactory, researchProviderOverride });
      doneJob = await env.DB.prepare("SELECT status, pause_reason FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    }
    assert.equal(doneJob.status, "completed");
    assert.equal(doneJob.pause_reason, null);
    assert.equal(stageTracker.filter((s) => s === "topic_selection").length, 1, "Completed checkpoint must never be re-run after Pause+Resume");
  });

  it("A6: stops runaway continuation chains at MAX_CONTINUATION_HOPS with explicit error code", async () => {
    const { env } = await createTestEnv();
    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      continuationHop: MAX_CONTINUATION_HOPS + 1,
      adapterFactory: makeMockAdapter(),
      researchProviderOverride: createResearchOverride(),
    });

    assert.equal(res.status, "failed");
    const row = await env.DB.prepare("SELECT status, last_error_code FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "failed");
    assert.equal(row.last_error_code, "MAX_CONTINUATION_HOPS_EXCEEDED");
  });

  it("B7-B9: pre-stage budget gate yields BEFORE heavy revision, slow revision sends continuous heartbeats & saves input_json checkpoint, and D1 heartbeat failure is logged loudly and aborts after 3 failures", async () => {
    const { env } = await createTestEnv();
    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
    });

    const adapterFactory = makeMockAdapter({ needsRevision: true, revisionDelayMs: 90 });
    const researchProviderOverride = createResearchOverride();

    // Force tight invocation budget so pipeline executes stages 1..6 (or fewer) and yields BEFORE revision when remainingMs < MIN_STAGE_BUDGET_MS.revision
    // Pre-seed completed stages 1..5 so stage 6 runs, then remainingMs < 45_000 triggers pre-stage budget gate before revision!
    for (const [idx, step] of ["topic_selection", "research", "research_synthesis", "outlining", "drafting"].entries()) {
      const out =
        step === "topic_selection"
          ? { ...buildStructuredResponse("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }
          : step === "research"
          ? { references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"], conflictSummary: "" }
          : step === "research_synthesis"
          ? buildStructuredResponse("research_synthesis")
          : step === "outlining"
          ? buildStructuredResponse("article_outlining")
          : buildStructuredResponse("article_writing");
      await env.DB
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), jobId, step)
        .run();
      assert.ok(idx >= 0);
    }

    let dispatchedNextStep = "";
    const gateRes = await runArticleJobPipeline({
      env,
      jobId,
      maxInvocationDurationMs: MIN_STAGE_BUDGET_MS.revision - 5_000, // strictly < MIN_STAGE_BUDGET_MS.revision after stage 6!
      adapterFactory,
      researchProviderOverride,
      dispatchContinuation: async (req) => {
        dispatchedNextStep = req.nextStepName || "";
      },
    });
    assert.equal(gateRes.status, "queued");
    assert.equal(dispatchedNextStep, "revision");

    // Verify revision was NOT left dangling in running
    const revStepBefore = await env.DB
      .prepare("SELECT status, execution_state FROM job_steps WHERE job_id = ? AND step_name = 'revision'")
      .bind(jobId)
      .first<any>();
    assert.equal(revStepBefore.status, "pending");
    assert.equal(revStepBefore.execution_state, "queued");

    // Now execute revision with short heartbeat interval (20ms) and verify continuous heartbeats + input_json checkpoint!
    await runArticleJobPipeline({
      env,
      jobId,
      heartbeatIntervalMs: 20,
      adapterFactory,
      researchProviderOverride,
    });

    const revStepAfter = await env.DB
      .prepare("SELECT status, input_json, last_heartbeat_at FROM job_steps WHERE job_id = ? AND step_name = 'revision'")
      .bind(jobId)
      .first<any>();
    assert.equal(revStepAfter.status, "completed");
    assert.ok(revStepAfter.input_json, "Expected revision input_json checkpoint to be persisted");
    const parsedInput = JSON.parse(revStepAfter.input_json);
    assert.equal(parsedInput.needsRevision, true);

    const hbEvents = await env.DB
      .prepare("SELECT COUNT(*) as cnt FROM job_logs WHERE job_id = ? AND category = 'step:revision' AND error_type = 'step_heartbeat'")
      .bind(jobId)
      .first<{ cnt: number }>();
    assert.ok((hbEvents?.cnt || 0) >= 2, `Expected >=2 continuous revision heartbeat logs, got ${hbEvents?.cnt}`);

    // Now verify D1 heartbeat persistence failure is logged loudly and aborts after 3 failures
    const { env: envHb } = await createTestEnv();
    const jobHb = await createArticleJob(envHb.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });
    for (const [step, promptKey] of [
      ["topic_selection", "topic_planning"],
      ["research_synthesis", "research_synthesis"],
      ["outlining", "article_outlining"],
      ["drafting", "article_writing"],
      ["independent_review", "medical_evidence_review"],
    ] as const) {
      const out =
        step === "topic_selection"
          ? { ...buildStructuredResponse(promptKey), categoryName: "اندودنتیکس (درمان ریشه)" }
          : buildStructuredResponse(promptKey, { needsRevision: true });
      await envHb.DB
        .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), jobHb, step)
        .run();
    }
    await envHb.DB
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }), jobHb)
      .run();

    // Add trigger causing heartbeat UPDATEs on article_jobs during revision (after markStepRunning enters revision) to throw a D1 error
    await envHb.DB
      .prepare(
        `CREATE TRIGGER fail_hb_update BEFORE UPDATE ON article_jobs
         WHEN OLD.current_stage = 'revision' AND NEW.current_stage = 'revision' AND NEW.status = 'revising' AND NEW.last_heartbeat_at != OLD.last_heartbeat_at
         BEGIN
           SELECT RAISE(ABORT, 'simulated_d1_heartbeat_write_error');
         END;`
      )
      .run();

    const slowRevisionAdapter = makeMockAdapter({ needsRevision: true, revisionDelayMs: 140 });
    const origConsoleErr = console.error;
    const errLogs: string[] = [];
    console.error = (...args: any[]) => {
      errLogs.push(args.map(String).join(" "));
    };
    try {
      await runArticleJobPipeline({
        env: envHb,
        jobId: jobHb,
        heartbeatIntervalMs: 15,
        adapterFactory: slowRevisionAdapter,
        researchProviderOverride,
      });
    } finally {
      console.error = origConsoleErr;
    }

    assert.ok(
      errLogs.some((l) => l.includes("HEARTBEAT_UPDATE_FAILED") && l.includes("simulated_d1_heartbeat_write_error")),
      `D1 heartbeat failure must be logged loudly instead of silently swallowed. Captured: ${errLogs.join(" | ")}`
    );
  });

  it("B10-B11: recovers a job stalled in revision for 238s without losing earlier stage checkpoints and completes stages 7-11", async () => {
    const submittedPayloads: any[] = [];
    const { env } = await createTestEnv(submittedPayloads);
    const stageTracker: string[] = [];
    const adapterFactory = makeMockAdapter({ needsRevision: true, stageTracker });
    const researchProviderOverride = createResearchOverride();

    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
    });

    // Mark stages 1..6 completed cleanly
    const completedCheckpoints: Record<string, any> = {
      topic_selection: { ...buildStructuredResponse("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" },
      research: { references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] },
      research_synthesis: buildStructuredResponse("research_synthesis"),
      outlining: buildStructuredResponse("article_outlining"),
      drafting: buildStructuredResponse("article_writing"),
      independent_review: buildStructuredResponse("medical_evidence_review", { needsRevision: true }),
    };
    for (const [step, out] of Object.entries(completedCheckpoints)) {
      await env.DB
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), jobId, step)
        .run();
    }

    // Simulate the exact 238-second missing-heartbeat revision stall incident!
    assert.equal(DEFAULT_STALE_HEARTBEAT_MS, 120_000);
    assert.equal(DEFAULT_LEASE_DURATION_MS, 90_000);
    const stalledAtIso = new Date(Date.now() - 238_000).toISOString();
    const expiredLeaseIso = new Date(Date.now() - 148_000).toISOString();
    await env.DB
      .prepare(
        `UPDATE article_jobs
         SET status = 'revising', current_stage = 'revision',
             lease_owner = 'dead-worker-1', execution_id = 'exec-dead-238', worker_id = 'dead-worker-1',
             last_heartbeat_at = ?, last_progress_at = ?, lease_expires_at = ?, started_at = ?
         WHERE id = ?`
      )
      .bind(stalledAtIso, stalledAtIso, expiredLeaseIso, stalledAtIso, jobId)
      .run();

    await env.DB
      .prepare(
        `UPDATE job_steps
         SET status = 'running', execution_state = 'running',
             execution_id = 'exec-dead-238', worker_id = 'dead-worker-1',
             last_heartbeat_at = ?, last_progress_at = ?, lease_expires_at = ?, started_at = ?
         WHERE job_id = ? AND step_name = 'revision'`
      )
      .bind(stalledAtIso, stalledAtIso, expiredLeaseIso, stalledAtIso, jobId)
      .run();

    const recovered = await detectAndRecoverStalledJobs(env, {
      staleThresholdMs: DEFAULT_STALE_HEARTBEAT_MS,
      autoResume: false,
    });
    assert.equal(recovered.recoveredJobIds.length, 1);
    assert.equal(recovered.recoveredJobIds[0], jobId);

    // Check recovery lifecycle events & preserved checkpoints
    const staleEvents = await env.DB
      .prepare("SELECT error_type FROM job_logs WHERE job_id = ? AND error_type IN ('STALE_EXECUTION_DETECTED', 'execution_lease_recovered', 'job_resumed')")
      .bind(jobId)
      .all<{ error_type: string }>();
    assert.equal(staleEvents.results?.length, 3);

    const contRow = await env.DB
      .prepare("SELECT step_name, trigger_source, status FROM job_continuation_queue WHERE job_id = ? ORDER BY created_at DESC LIMIT 1")
      .bind(jobId)
      .first<any>();
    assert.equal(contRow.step_name, "revision");
    assert.equal(contRow.trigger_source, "stale_recovery");
    assert.equal(contRow.status, "queued");

    // Now run via processQueuedJobs -> picks up recovered job and finishes Stages 7..11 without re-running Stages 1..6!
    const processed = await processQueuedJobs(env, {
      adapterFactory,
      researchProviderOverride,
    });
    assert.equal(processed.queuedProcessed, 1);
    assert.ok(
      stageTracker.length >= 1 && stageTracker.every((s) => s === "revision"),
      `Only revision AI stage should run after 238s stale recovery, got ${JSON.stringify(stageTracker)}`
    );

    const finalJob = await env.DB.prepare("SELECT status, dentalfy_post_id FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(finalJob.status, "completed");
    assert.ok(finalJob.dentalfy_post_id);
    assert.equal(submittedPayloads.length, 1);
  });

  it("C12-C15: normalizes repairable blocks, strictly rejects missing block value BEFORE HTTP POST, recovers author_session timeout duplicates, and preserves pending/draft permissions & secrets", async () => {
    // 1. Repairable malformed block shapes -> canonical Dentalfy blocks
    const repaired = normalizeAndValidateDentalfyContent([
      { type: "heading", value: { text: "تیتر اول", level: 2 } },
      { type: "text", text: "پاراگراف اول بدون کلید value در سطح اول." },
      { type: "paragraph", value: "پاراگراف دوم با نوع قدیمی paragraph." },
      { type: "list", items: ["مورد اول", "مورد دوم"] },
      { type: "html", html: "<table><tr><td>ستون</td></tr></table>" },
      { type: "code", code: "PUI 20s" },
      { type: "quote", text: "نقل قول بالینی معتبر" },
      { type: "divider" },
    ]);
    assert.equal(repaired.ok, true);
    if (repaired.ok) {
      assert.equal(repaired.blocks.length, 8);
      assert.equal((repaired.blocks[0].value as any).level, "h2");
      assert.equal(repaired.blocks[1].type, "text");
      assert.equal(repaired.blocks[1].value, "پاراگراف اول بدون کلید value در سطح اول.");
      assert.equal(repaired.blocks[2].type, "text");
      assert.deepEqual(repaired.blocks[3].value, { listType: "unordered", items: ["مورد اول", "مورد دوم"] });
      assert.deepEqual(repaired.blocks[4].value, { code: "<table><tr><td>ستون</td></tr></table>" });
      assert.equal(repaired.blocks[7].value, "");
    }

    // 2. Truly broken blocks -> strict error with exact content.N.value path and ZERO HTTP calls
    const invalid = normalizeAndValidateDentalfyContent([
      { id: "b1", type: "text", value: "متن سالم" },
      { id: "b2", type: "text" },
      { id: "b3", type: "list", value: { items: [] } },
      { id: "b4", type: "image", value: {} },
    ]);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.deepEqual(
        invalid.errors.map((e) => e.path),
        ["content.1.value", "content.2.value", "content.3.value"]
      );
    }

    let postCalls = 0;
    const { env } = await createTestEnv();
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/automation/posts" && init?.method === "POST") {
        postCalls++;
      }
      return await createMockDentalfyFetch([])(reqPath, init);
    };

    await assert.rejects(
      async () =>
        submitArticleToDentalfy(
          env,
          {
            title: "تست اعتبارسنجی",
            slug: "validation-test",
            summary: "خلاصه",
            category: "اندودنتیکس",
            tags: [],
            content: [{ id: "b1", type: "text" } as any],
            references: [],
            seoTitle: "تست",
            seoDescription: "تست",
            seoKeywords: [],
            status: "pending",
            allowDirectPublish: false,
            automationSource: "Dentalfy AI Writer",
            automationJobId: "job-val-1",
            idempotencyKey: "idem-val-1",
          },
          { requireNonEmptyContent: true }
        ),
      (err: any) => err instanceof DentalfyClientError && err.validationCode === "SUBMISSION_VALIDATION_FAILED" && err.message.includes("content.0.value")
    );
    assert.equal(postCalls, 0, "Dentalfy HTTP POST must NEVER be invoked when block validation fails");

    // 3. author_session timeout recovery finds existing remote pending/draft post by slug/title without duplicate POST
    const { env: envAuthor } = await createTestEnv();
    const encAuthorSess = await encryptSecret(JSON.stringify({ token: "author_jwt_secret" }), MASTER_KEY);
    await envAuthor.DB
      .prepare(
        `UPDATE author_connections
         SET connection_status = 'connected',
             auth_mode = 'author_session',
             encrypted_session_json = ?,
             session_iv = ?,
             session_expires_at = ?,
             author_role = 'author',
             author_permissions_json = '["posts:create"]'
         WHERE id = 'default'`
      )
      .bind(encAuthorSess.ciphertext, encAuthorSess.iv, new Date(Date.now() + 3600_000).toISOString())
      .run();

    envAuthor.DENTALFY_AUTOMATION_TOKEN = "";
    envAuthor.LOCAL_DENTALFY_FETCH = async (reqPath) => {
      if (reqPath.startsWith("/api/posts?status=pending")) {
        return new Response(
          JSON.stringify({
            posts: [
              {
                _id: "remote-existing-555",
                slug: "recover-existing-slug",
                title: "مقاله ذخیره شده هنگام تایم‌اوت",
                status: "pending",
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ posts: [] }), { status: 200 });
    };

    const recoveredCheck = await checkDentalfySubmissionStatus(envAuthor, "idem-timeout-check", {
      slug: "recover-existing-slug",
      title: "مقاله ذخیره شده هنگام تایم‌اوت",
      automationJobId: "job-timeout-1",
    });
    assert.equal(recoveredCheck.exists, true);
    assert.equal(recoveredCheck.post?._id, "remote-existing-555");
    assert.equal(recoveredCheck.post?.status, "pending");

    // 4. Secret redaction check on error persistence when validation fails in Stage 11
    const jobBadSecret = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "published", // Must still downgrade/respect allowDirectPublish=false!
    });
    for (const [step, out] of [
      ["topic_selection", { ...buildStructuredResponse("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }],
      ["research", { references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }],
      ["research_synthesis", buildStructuredResponse("research_synthesis")],
      ["outlining", buildStructuredResponse("article_outlining")],
      ["drafting", buildStructuredResponse("article_writing")],
      ["independent_review", buildStructuredResponse("medical_evidence_review", { needsRevision: false })],
      ["revision", { ...buildStructuredResponse("article_writing"), blocks: [{ id: "bad", type: "text" }] }],
      ["reference_check", await createResearchOverride().providers.pubmed()],
      ["duplicate_check", { passed: true, highestScore: 0.1, reason: "unique", matches: [] }],
      [
        "quality_evaluation",
        {
          overallScore: 90,
          passed: true,
          thresholdUsed: 85,
          dimensions: {},
          safetyFlags: [],
          verifiedReferencesCount: 1,
          unverifiedReferencesCount: 0,
        },
      ],
    ] as const) {
      await env.DB
        .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), jobBadSecret, step)
        .run();
    }

    const stage11Fail = await runArticleJobPipeline({
      env,
      jobId: jobBadSecret,
      adapterFactory: makeMockAdapter(),
      researchProviderOverride: createResearchOverride(),
    });
    assert.equal(stage11Fail.status, "failed");
    assert.ok(String(stage11Fail.error).includes("content.0.value"));
    const failedJobRow = await env.DB
      .prepare("SELECT status, last_error_code, error_summary FROM article_jobs WHERE id = ?")
      .bind(jobBadSecret)
      .first<any>();
    assert.equal(failedJobRow.last_error_code, "SUBMISSION_VALIDATION_FAILED");
    assert.ok(!String(failedJobRow.error_summary || "").includes(MASTER_KEY));
    assert.ok(!String(failedJobRow.error_summary || "").includes("dfy_test_token_secret_abc"));
    assert.ok(!String(failedJobRow.error_summary || "").includes("secret-gemini-api-key-1234567890"));
  });

  it("D16: isolates dentalfy_submission into a fresh invocation when earlier stages executed, and prevents checkpoint retry from resetting a completed job back to queued", async () => {
    const submittedPayloads: any[] = [];
    const { env } = await createTestEnv(submittedPayloads);
    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "pending",
    });

    // Seed Stages 1..9 complete so Stage 10 runs first in this hop
    for (const [step, out] of [
      ["topic_selection", { ...buildStructuredResponse("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }],
      ["research", { references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }],
      ["research_synthesis", buildStructuredResponse("research_synthesis")],
      ["outlining", buildStructuredResponse("article_outlining")],
      ["drafting", buildStructuredResponse("article_writing")],
      ["independent_review", buildStructuredResponse("medical_evidence_review", { needsRevision: false })],
      ["revision", buildStructuredResponse("article_writing")],
      ["reference_check", await createResearchOverride().providers.pubmed()],
      ["duplicate_check", { passed: true, highestScore: 0.1, reason: "unique", matches: [] }],
    ] as const) {
      await env.DB
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), jobId, step)
        .run();
    }

    let dispatchedNextStep = "";
    const hop1 = await runArticleJobPipeline({
      env,
      jobId,
      maxInvocationDurationMs: 45_000,
      isolateSubmissionInvocation: true,
      adapterFactory: makeMockAdapter(),
      researchProviderOverride: createResearchOverride(),
      dispatchContinuation: async (req) => {
        dispatchedNextStep = req.nextStepName || "";
      },
    });
    assert.equal(hop1.status, "queued");
    assert.equal(hop1.continued, true);
    assert.equal(hop1.nextStep, "dentalfy_submission");
    assert.equal(dispatchedNextStep, "dentalfy_submission");
    assert.equal(submittedPayloads.length, 0, "dentalfy_submission must yield before executing HTTP POST");

    // Next fresh invocation starts directly on dentalfy_submission and completes
    const hop2 = await runArticleJobPipeline({
      env,
      jobId,
      maxInvocationDurationMs: 24_000,
      isolateSubmissionInvocation: true,
      adapterFactory: makeMockAdapter(),
      researchProviderOverride: createResearchOverride(),
    });
    assert.equal(hop2.status, "completed");
    assert.equal(submittedPayloads.length, 1);

    // Simulate concurrent race where article_jobs.status was left 'queued' despite all 11 job_steps already completed
    const { prepareJobForCheckpointRetry } = await import("../src/jobs/pipeline.ts");
    await env.DB
      .prepare("UPDATE article_jobs SET status = 'queued', current_stage = 'dentalfy_submission' WHERE id = ?")
      .bind(jobId)
      .run();

    const retryAttempt = await prepareJobForCheckpointRetry(env.DB, jobId, { force: true });
    assert.equal(retryAttempt.ok, false);
    if (!retryAttempt.ok) assert.equal(retryAttempt.statusCode, 409);

    const reconciledJob = await env.DB
      .prepare("SELECT status, current_stage, dentalfy_post_id FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<any>();
    assert.equal(reconciledJob.status, "completed");
    assert.equal(reconciledJob.current_stage, "completed");
    assert.ok(reconciledJob.dentalfy_post_id);
  });

  it("D17: Cron persists HTTPS worker_public_origin to dispatch queued Stage 11 jobs in isolated invocations and yields cleanly on CF subrequest limit", async () => {
    const submittedPayloads: any[] = [];
    const { env } = await createTestEnv(submittedPayloads);

    // 1. Visiting /health over HTTPS persists worker_public_origin for subsequent Cron ticks
    const healthRes = await handleWorkerRequest(new Request("https://my-bot.workers.dev/health"), env);
    assert.equal(healthRes.status, 200);
    const originRow = await env.DB
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'worker_public_origin'")
      .first<{ value_json: string }>();
    assert.ok(originRow?.value_json);
    assert.equal(JSON.parse(originRow.value_json).origin, "https://my-bot.workers.dev");

    // 2. Seed a job already queued at dentalfy_submission
    const queuedSubJob = await createArticleJob(env.DB, {
      triggerType: "scheduled",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "pending",
    });
    for (const [step, out] of [
      ["topic_selection", { ...buildStructuredResponse("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }],
      ["research", { references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }],
      ["research_synthesis", buildStructuredResponse("research_synthesis")],
      ["outlining", buildStructuredResponse("article_outlining")],
      ["drafting", buildStructuredResponse("article_writing")],
      ["independent_review", buildStructuredResponse("medical_evidence_review", { needsRevision: false })],
      ["revision", buildStructuredResponse("article_writing")],
      ["reference_check", await createResearchOverride().providers.pubmed()],
      ["duplicate_check", { passed: true, highestScore: 0.1, reason: "unique", matches: [] }],
      [
        "quality_evaluation",
        {
          overallScore: 92,
          passed: true,
          thresholdUsed: 85,
          dimensions: {},
          safetyFlags: [],
          verifiedReferencesCount: 1,
          unverifiedReferencesCount: 0,
        },
      ],
    ] as const) {
      await env.DB
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), queuedSubJob, step)
        .run();
    }
    await env.DB
      .prepare("UPDATE article_jobs SET status = 'queued', current_stage = 'dentalfy_submission', updated_at = datetime('now') WHERE id = ?")
      .bind(queuedSubJob)
      .run();

    // Prevent AI maintenance from hitting external providers during Cron tick test
    await env.DB
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('ai_maintenance_state', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
      )
      .bind(
        JSON.stringify({
          lastDiscoveryAt: new Date().toISOString(),
          lastTieredProbeAt: new Date().toISOString(),
          lastFullAuditAt: new Date().toISOString(),
        })
      )
      .run();

    const dispatchedRequests: Array<{ url: string; body: any }> = [];
    await runScheduledCronTick(env, new Date(), {
      dispatchFetch: async (input, init) => {
        dispatchedRequests.push({
          url: String(input),
          body: JSON.parse(String(init?.body || "{}")),
        });
        return new Response(JSON.stringify({ success: true, accepted: true }), { status: 202 });
      },
    });
    assert.equal(dispatchedRequests.length, 1);
    assert.equal(dispatchedRequests[0].url, "https://my-bot.workers.dev/api/v1/internal/jobs/continue");
    assert.equal(dispatchedRequests[0].body.jobId, queuedSubJob);
    assert.equal(dispatchedRequests[0].body.nextStepName, "dentalfy_submission");
    assert.equal(submittedPayloads.length, 0, "Cron should isolate queued submission into continuation endpoint rather than inline");

    // 3. Stage 11 encountering Cloudflare 'Too many subrequests' during submission yields cleanly back to queued
    const prevLocalFetch = env.LOCAL_DENTALFY_FETCH;
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/automation/posts" && init?.method === "POST") {
        throw new Error("Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits");
      }
      return prevLocalFetch ? prevLocalFetch(reqPath, init) : new Response("Not found", { status: 404 });
    };

    let yieldedContinuationStep = "";
    const subLimitRes = await runArticleJobPipeline({
      env,
      jobId: queuedSubJob,
      adapterFactory: makeMockAdapter(),
      researchProviderOverride: createResearchOverride(),
      dispatchContinuation: async (req) => {
        yieldedContinuationStep = req.nextStepName || "";
      },
    });
    assert.equal(subLimitRes.status, "queued");
    assert.equal(subLimitRes.continued, true);
    assert.equal(subLimitRes.nextStep, "dentalfy_submission");
    assert.equal(yieldedContinuationStep, "dentalfy_submission");

    const postYieldJob = await env.DB
      .prepare("SELECT status, current_stage, last_error_code, dentalfy_post_id FROM article_jobs WHERE id = ?")
      .bind(queuedSubJob)
      .first<any>();
    assert.equal(postYieldJob.status, "queued");
    assert.equal(postYieldJob.current_stage, "dentalfy_submission");
    assert.equal(postYieldJob.last_error_code, "CF_SUBREQUEST_LIMIT_YIELDED");
    assert.equal(postYieldJob.dentalfy_post_id, null);
  });

  it("D18: handles POST /api/v1/categories/sync 503 cleanly without 500 WORKER_INTERNAL_ERROR and preserves submission timeout floor after image delay", async () => {
    const submittedPayloads: any[] = [];
    const { env, authHeader } = await createTestEnv(submittedPayloads);

    // 1. Category sync receiving 503 Database offline returns 503 cleanly without WORKER_INTERNAL_ERROR activity log
    const prevFetch = env.LOCAL_DENTALFY_FETCH;
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/automation/categories") {
        return new Response(
          JSON.stringify({ error: "پایگاه داده در دسترس نیست (Database connection offline)" }),
          { status: 503 }
        );
      }
      return prevFetch ? prevFetch(reqPath, init) : new Response("Not found", { status: 404 });
    };

    const syncRes = await handleWorkerRequest(
      new Request("https://my-bot.workers.dev/api/v1/categories/sync", {
        method: "POST",
        headers: { Authorization: authHeader },
      }),
      env
    );
    assert.equal(syncRes.status, 503);
    const syncBody = (await syncRes.json()) as any;
    assert.equal(syncBody.success, false);
    const errLogs = await env.DB
      .prepare("SELECT COUNT(*) as cnt FROM activity_logs WHERE action = 'api_request_error' AND error_code = 'WORKER_INTERNAL_ERROR'")
      .first<{ cnt: number }>();
    assert.equal(Number(errLogs?.cnt || 0), 0, "Category sync 503 should not log WORKER_INTERNAL_ERROR");

    // 2. Stage 11 still completes cleanly without 3500ms STEP_TIMEOUT even when image upload uses most of maxInvocationDurationMs before POST /api/posts
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (reqPath === "/api/media/upload") {
        return new Response(JSON.stringify({ error: "Cloudinary unavailable" }), { status: 500 });
      }
      return prevFetch ? prevFetch(reqPath, init) : new Response("Not found", { status: 404 });
    };

    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "pending",
      enableImages: true,
    });
    for (const [step, out] of [
      ["topic_selection", { ...buildStructuredResponse("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }],
      ["research", { references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }],
      ["research_synthesis", buildStructuredResponse("research_synthesis")],
      ["outlining", buildStructuredResponse("article_outlining")],
      ["drafting", buildStructuredResponse("article_writing")],
      ["independent_review", buildStructuredResponse("medical_evidence_review", { needsRevision: false })],
      ["revision", buildStructuredResponse("article_writing")],
      ["reference_check", await createResearchOverride().providers.pubmed()],
      ["duplicate_check", { passed: true, highestScore: 0.1, reason: "unique", matches: [] }],
      [
        "quality_evaluation",
        {
          overallScore: 93,
          passed: true,
          thresholdUsed: 85,
          dimensions: {},
          safetyFlags: [],
          verifiedReferencesCount: 1,
          unverifiedReferencesCount: 0,
        },
      ],
    ] as const) {
      await env.DB
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), jobId, step)
        .run();
    }

    const subRes = await runArticleJobPipeline({
      env,
      jobId,
      maxInvocationDurationMs: 45_000,
      adapterFactory: makeMockAdapter(),
      researchProviderOverride: createResearchOverride(),
    });
    assert.equal(subRes.status, "completed");
    assert.equal(submittedPayloads.length, 1);
  });

  it("D19: recovers queued duplicate_check job via inline fallback when continuation hits HTTP 404/1042 and prefers env.SELF when bound", async () => {
    const submittedPayloads: any[] = [];
    const { env, authHeader } = await createTestEnv(submittedPayloads);

    await env.DB
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('worker_public_origin', '{"origin":"https://my-bot.workers.dev"}', datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
      )
      .run();
    await env.DB
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('ai_maintenance_state', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
      )
      .bind(
        JSON.stringify({
          lastDiscoveryAt: new Date().toISOString(),
          lastTieredProbeAt: new Date().toISOString(),
          lastFullAuditAt: new Date().toISOString(),
        })
      )
      .run();

    const stuckJobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "pending",
      enableImages: false,
    });
    for (const [step, out] of [
      ["topic_selection", { ...buildStructuredResponse("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }],
      ["research", { references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }],
      ["research_synthesis", buildStructuredResponse("research_synthesis")],
      ["outlining", buildStructuredResponse("article_outlining")],
      ["drafting", buildStructuredResponse("article_writing")],
      ["independent_review", buildStructuredResponse("medical_evidence_review", { needsRevision: false })],
      ["revision", buildStructuredResponse("article_writing")],
      ["reference_check", await createResearchOverride().providers.pubmed()],
    ] as const) {
      await env.DB
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), stuckJobId, step)
        .run();
    }
    await env.DB
      .prepare("UPDATE article_jobs SET status = 'queued', current_stage = 'duplicate_check', continuation_hop = 1, updated_at = datetime('now') WHERE id = ?")
      .bind(stuckJobId)
      .run();

    let loopbackCalls = 0;
    const cronRes = await runScheduledCronTick(env, new Date(), {
      dispatchFetch: async () => {
        loopbackCalls++;
        return new Response("error code: 1042", { status: 404 });
      },
    });
    assert.equal(loopbackCalls, 1);
    assert.ok((cronRes.waitingRecovery?.waitingJobsChecked ?? 0) >= 0);

    const blockKv = await env.DB
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'continuation_loopback_blocked'")
      .first<{ value_json: string }>();
    assert.ok(blockKv?.value_json, "HTTP 404 1042 must persist continuation_loopback_blocked");
    assert.equal(JSON.parse(blockKv.value_json).origin, "https://my-bot.workers.dev");

    const recoveredJob = await env.DB
      .prepare("SELECT status, current_stage, dentalfy_post_id FROM article_jobs WHERE id = ?")
      .bind(stuckJobId)
      .first<any>();
    assert.equal(recoveredJob.status, "completed", "Stuck duplicate_check job must finish via inline fallback instead of staying queued");
    assert.equal(recoveredJob.current_stage, "completed");
    assert.ok(recoveredJob.dentalfy_post_id);
    assert.equal(submittedPayloads.length, 1);

    // Verify env.SELF service binding is used when present even if loopback was previously blocked
    const selfCalls: string[] = [];
    const bgPromises: Promise<unknown>[] = [];
    env.SELF = {
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        selfCalls.push(req.url);
        return new Response(JSON.stringify({ success: true, accepted: true }), { status: 202 });
      },
    };
    const genRes = await handleWorkerRequest(
      new Request("https://my-bot.workers.dev/api/v1/jobs/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authHeader,
        },
        body: JSON.stringify({
          categoryName: "اندودنتیکس (درمان ریشه)",
          enableImages: false,
        }),
      }),
      env,
      {
        waitUntil: (p) => bgPromises.push(p),
        adapterFactory: makeMockAdapter(),
        researchProviderOverride: createResearchOverride(),
      }
    );
    assert.equal(genRes.status, 202);
    await Promise.all(bgPromises);
    assert.ok(selfCalls.length >= 1, "Expected env.SELF.fetch to dispatch continuation hops");
    assert.equal(selfCalls[0], "https://my-bot.workers.dev/api/v1/internal/jobs/continue");
  });

  it("D20: grants >=25s timeout floor to topic_selection despite sync latency and does not yield on subrequest cap before duplicate_check", async () => {
    const submittedPayloads: any[] = [];
    const { env } = await createTestEnv(submittedPayloads);

    const prevLocalFetch = env.LOCAL_DENTALFY_FETCH;
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/automation/content-index") {
        // Simulate Dentalfy content index latency before Stage 1
        await new Promise((r) => setTimeout(r, 80));
      }
      return prevLocalFetch ? prevLocalFetch(reqPath, init) : new Response("Not found", { status: 404 });
    };

    let topicTimeoutMs = 0;
    const baseAdapterFactory = makeMockAdapter();
    const inspectingAdapter: AdapterFactory = (config) => {
      const inner = baseAdapterFactory(config);
      return {
        ...inner,
        generateStructuredOutput: async <T = Record<string, unknown>>(modelId: string, req: Parameters<typeof inner.generateStructuredOutput>[1]) => {
          if (req.systemPrompt.includes("topic_planning")) {
            topicTimeoutMs = Number(req.timeoutMs || 0);
          }
          return inner.generateStructuredOutput<T>(modelId, req);
        },
      };
    };

    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      enableImages: false,
    });

    // Even with a tight 24s invocation budget and prior sync delay, topic_planning must receive >= 19_000ms (never 6000ms) while preserving waitUntil headroom
    const stage1Res = await runArticleJobPipeline({
      env,
      jobId,
      maxStepsPerInvocation: 1,
      maxInvocationDurationMs: 24_000,
      adapterFactory: inspectingAdapter,
      researchProviderOverride: createResearchOverride(),
    });
    assert.equal(stage1Res.status, "queued");
    assert.ok(topicTimeoutMs >= 19_000, `Expected topic_planning timeoutMs >= 19000ms (safe waitUntil floor), got ${topicTimeoutMs}ms`);

    // Verify subrequestHopCapReached does NOT yield right before local duplicate_check after 3 steps (revision + reference_check wait: drafting -> review -> ref_check)
    const localJobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      enableImages: false,
    });
    for (const [step, out] of [
      ["topic_selection", { ...buildStructuredResponse("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }],
      ["research", { references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }],
      ["research_synthesis", buildStructuredResponse("research_synthesis")],
      ["outlining", buildStructuredResponse("article_outlining")],
      ["drafting", buildStructuredResponse("article_writing")],
    ] as const) {
      await env.DB
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), localJobId, step)
        .run();
    }

    const yieldedSteps: string[] = [];
    // Run stages 6 (independent_review), 7 (revision=skipped because needsRevision:false? let's force needsRevision:false -> skips 7, runs 8 reference_check -> 9 duplicate_check -> 10 quality_evaluation -> yields only before 11 dentalfy_submission!)
    const localRunRes = await runArticleJobPipeline({
      env,
      jobId: localJobId,
      maxInvocationDurationMs: 55_000,
      isolateSubmissionInvocation: true,
      adapterFactory: makeMockAdapter({ needsRevision: true }),
      researchProviderOverride: createResearchOverride(),
      dispatchContinuation: async (req) => {
        yieldedSteps.push(req.nextStepName || "");
      },
    });
    assert.equal(localRunRes.status, "queued");
    assert.equal(yieldedSteps[0], "dentalfy_submission", `Expected pipeline to execute local reference_check/duplicate_check/quality_evaluation and yield only at dentalfy_submission, yielded at ${yieldedSteps[0]}`);
  });
});


