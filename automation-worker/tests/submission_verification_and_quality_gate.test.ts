import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { saveAuthorCredentials } from "../src/dentalfy/authorAuth.ts";
import { fetchDentalfyWithSameSiteRedirects } from "../src/dentalfy/authorAuth.ts";
import {
  createArticleJob,
  prepareJobForCheckpointRetry,
  runArticleJobPipeline,
  verifyOrRecoverJobSubmission,
} from "../src/jobs/pipeline.ts";
import { handleWorkerRequest } from "../src/router.ts";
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

const MASTER_KEY = "test-master-key-submission-verify-32b!!";
const HMAC_SECRET = "test-hmac-secret-submission-verify";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function sampleVerifiedRef() {
  return {
    title: "Space management protocols in fixed orthodontic therapy: a systematic review",
    authors: "Ngan P, Alkire R",
    journal: "American Journal of Orthodontics",
    year: "2024",
    doi: "10.1016/j.ajodo.2024.02.003",
    pmid: "38123456",
    url: "https://pubmed.ncbi.nlm.nih.gov/38123456/",
    sourceProvider: "pubmed" as const,
    studyType: "Systematic Review",
    evidenceRank: 95,
    verified: true,
    abstractSnippet: "Controlled arch length preservation reduces unwanted tipping and anchorage loss.",
  };
}

function validPersianArticleBody(repeat = 3): string {
  const unit =
    "مدیریت فضا در ارتودنسی ثابت یکی از ارکان کلیدی دستیابی به اکلوژن پایدار و پیشگیری از نهفتگی یا انحراف محور دندان‌های دائمی است. " +
    "بر اساس شواهد کارآزمایی‌های بالینی و مرورهای نظام‌مند، کنترل انکوریج خلفی و حفظ طول قوس دندانی با استفاده از فضا‌نگهدارنده‌های ثابت و لوپ‌های کنترل‌شده نیازمند تحلیل دقیق کست و رادیوگرافی است. " +
    "انتخاب نادرست زمان‌بندی و نیروی بیش‌ازحد می‌تواند سبب تحلیل ریشه، از دست رفتن انکوریج مزیالی و برهم‌خوردن میدلاین شود؛ بنابراین پایش دوره‌ای بیمار در فواصل منظم ضروری است.";
  return Array.from({ length: repeat }, () => unit).join(" ");
}

function passingQualityAudit(thresholdUsed = 85) {
  return {
    overallScore: 91.5,
    passed: true,
    thresholdUsed,
    dimensions: {
      scientificAccuracy: 94,
      practicalUsefulness: 91,
      originality: 89,
      completeness: 90,
      educationalClarity: 92,
      logicalStructure: 91,
      persianQuality: 92,
      seoQuality: 90,
    },
    safetyFlags: [],
    verifiedReferencesCount: 1,
    unverifiedReferencesCount: 0,
    reviewerSummary: "مقاله دارای دقت علمی، استناد معتبر و ساختار آموزشی کامل است.",
    revisionNotes: [],
  };
}

async function setupEnv(opts?: { authMode?: "author_session" | "automation_token" }) {
  const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
  await ensureAutomationSeedData(db, { dentalfyBaseUrl: "https://dentalfy.ir" });

  const encKey = await encryptSecret("secret-ai-key-1234567890", MASTER_KEY);
  await db
    .prepare(
      `INSERT INTO providers (id, name, slug, protocol, base_url, encrypted_api_key, key_iv, key_mask, billing_tier, is_enabled)
       VALUES ('p-test', 'TestProvider', 'test-prov', 'openai_compatible', 'https://api.example.com/v1', ?, ?, 'sec***890', 'free_tier', 1)`
    )
    .bind(encKey.ciphertext, encKey.iv)
    .run();
  await db
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, supports_embeddings)
       VALUES ('pm-1', 'p-test', 'model-clinical', 'Clinical Model', 1, 1, 1, 0)`
    )
    .run();

  const authMode = opts?.authMode || "author_session";
  await db
    .prepare("UPDATE automation_settings SET quality_threshold = 85, auto_publish_enabled = 0 WHERE id = 'default'")
    .run();
  await db
    .prepare("UPDATE author_connections SET auth_mode = ? WHERE id = 'default'")
    .bind(authMode)
    .run();

  const env: WorkerEnv = {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
    DENTALFY_BASE_URL: "https://dentalfy.ir",
    DENTALFY_AUTOMATION_TOKEN: authMode === "automation_token" ? "dfy_test_token_secret_xyz" : undefined,
  };

  if (authMode === "author_session") {
    await saveAuthorCredentials(env, {
      email: "author@dentalfy.ir",
      password: "super-secret-author-password",
      dentalfyBaseUrl: "https://dentalfy.ir",
      authMode: "author_session",
    });
    const encSess = await encryptSecret(
      JSON.stringify({
        token: "author-cookie-session-secret-xyz",
        cookieHeader: "dentalfy_sid=author-cookie-session-secret-xyz",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
      MASTER_KEY
    );
    await db
      .prepare(
        `UPDATE author_connections
         SET encrypted_session_json = ?, session_iv = ?, session_expires_at = ?,
             connection_status = 'connected', author_id = 'author-1', author_name = 'دکتر رضایی',
             author_role = 'author', author_permissions_json = '[]'
         WHERE id = 'default'`
      )
      .bind(encSess.ciphertext, encSess.iv, new Date(Date.now() + 86_400_000).toISOString())
      .run();
  }

  return { db, env };
}

async function seedStages1To9(
  db: WorkerEnv["DB"],
  jobId: string,
  overrides?: {
    title?: string;
    slug?: string;
    blocks?: any[];
    skipStage10?: boolean;
    qualityAudit?: any;
  }
) {
  const title = overrides?.title || "روش‌های پیشرفته برای مدیریت فضا در ارتودنسی ثابت";
  const slug = overrides?.slug || "advanced-space-management-fixed-orthodontics";
  const ref = sampleVerifiedRef();
  const blocks = overrides?.blocks || [
    { id: "h1", type: "heading", value: { text: "مبانی علمی و کنترل انکوریج در ارتودنسی ثابت", level: "h2" } },
    { id: "t1", type: "text", value: validPersianArticleBody(2) },
    { id: "h2", type: "heading", value: { text: "انتخاب فضا‌نگهدارنده و ملاحظات بالینی", level: "h2" } },
    { id: "t2", type: "text", value: validPersianArticleBody(2) },
    {
      id: "l1",
      type: "list",
      value: {
        listType: "unordered",
        items: ["ارزیابی طول قوس و تناسب بولتون", "حفظ انکوریج خلفی در فضاهای استخراج"],
      },
    },
  ];

  const stages: Array<[string, unknown]> = [
    [
      "topic_selection",
      {
        title,
        englishQuery: "space management fixed orthodontics anchorage review",
        categoryName: "ارتودنسی",
        subcategory: "ارتودنسی ثابت",
        angle: "تحلیل بالینی کنترل فضا و انکوریج",
        educationalObjective: "آموزش روش‌های پیشرفته کنترل فضا در درمان ثابت",
        searchIntent: "مدیریت فضا در ارتودنسی",
        keywords: ["ارتودنسی ثابت", "مدیریت فضا", "انکوریج"],
      },
    ],
    ["research", { references: [ref], sourcesQueried: ["pubmed"] }],
    ["research_synthesis", { establishedFacts: ["کنترل انکوریج جلوی مزیالی‌شدن ناخواسته را می‌گیرد."] }],
    ["outlining", { title, sections: [{ heading: "مبانی", subheadings: [], keyPoints: ["انکوریج"] }] }],
    [
      "drafting",
      {
        title,
        slug,
        summary: "مروری علمی بر روش‌های پیشرفته مدیریت فضا و حفظ انکوریج در ارتودنسی ثابت.",
        seoTitle: "مدیریت فضا در ارتودنسی ثابت | راهنمای بالینی",
        seoDescription: "بررسی اصولی روش‌های حفظ فضا و کنترل انکوریج در درمان ارتودنسی ثابت.",
        seoKeywords: ["ارتودنسی ثابت", "مدیریت فضا"],
        tags: ["ارتودنسی", "انکوریج"],
        blocks,
        citedReferenceIndices: [1],
      },
    ],
    [
      "independent_review",
      {
        needsRevision: false,
        issues: [],
        rubricScores: {
          scientificAccuracy: 94,
          practicalUsefulness: 92,
          originality: 90,
          completeness: 90,
          educationalClarity: 91,
          logicalStructure: 92,
          persianQuality: 92,
          seoQuality: 90,
        },
        summary: "بازبینی علمی تایید شد.",
      },
    ],
    [
      "revision",
      {
        title,
        slug,
        summary: "مروری علمی بر روش‌های پیشرفته مدیریت فضا و حفظ انکوریج در ارتودنسی ثابت.",
        seoTitle: "مدیریت فضا در ارتودنسی ثابت | راهنمای بالینی",
        seoDescription: "بررسی اصولی روش‌های حفظ فضا و کنترل انکوریج در درمان ارتودنسی ثابت.",
        seoKeywords: ["ارتودنسی ثابت", "مدیریت فضا"],
        tags: ["ارتودنسی", "انکوریج"],
        blocks,
        citedReferenceIndices: [1],
      },
    ],
    ["reference_check", [ref]],
    ["duplicate_check", { passed: true, highestScore: 0.12, reason: "unique", matches: [] }],
  ];

  if (!overrides?.skipStage10) {
    stages.push(["quality_evaluation", overrides?.qualityAudit || passingQualityAudit()]);
  }

  for (const [step, out] of stages) {
    await db
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
      .bind(JSON.stringify(out), jobId, step)
      .run();
  }
}

describe("Dentalfy Submission Verification & Blocking Quality Gate Suite", () => {
  it("Scenario 1: marks job submission_verification_failed when POST 201 returns an ID that 404s on GET (never completed, no article_draft_saved)", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (reqPath === "/api/posts") return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      if (reqPath.startsWith("/api/posts?status=")) return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      if (reqPath === "/api/posts/create" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            success: true,
            post: { _id: "6b1188cad7055b3310fd4bcf", slug: "phantom-post", status: "draft", title: "مقاله آزمایشی" },
          }),
          { status: 201 }
        );
      }
      if (reqPath === "/api/posts/6b1188cad7055b3310fd4bcf") {
        return new Response(JSON.stringify({ error: "پستی یافت نشد" }), { status: 404 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "draft",
    });
    await seedStages1To9(db, jobId);

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "submission_verification_failed");

    const row = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "submission_verification_failed");
    assert.equal(row.completed_at, null);
    assert.equal(row.dentalfy_post_id, "6b1188cad7055b3310fd4bcf");
    assert.equal(row.submission_verification_status, "submission_verification_failed");
    assert.equal(row.submission_http_status, 201);
    assert.equal(row.last_error_code, "SUBMISSION_VERIFICATION_FAILED");

    const attempts = await db.prepare("SELECT * FROM submission_attempts WHERE job_id = ?").bind(jobId).all<any>();
    assert.equal(attempts.results.length, 1);
    assert.equal(attempts.results[0].verification_status, "submission_verification_failed");
    assert.equal(attempts.results[0].remote_post_id, "6b1188cad7055b3310fd4bcf");

    // Must NOT emit false article_draft_saved / article_submitted / article_published logs
    const fakeSavedLogs = await db
      .prepare("SELECT * FROM activity_logs WHERE job_id = ? AND action IN ('article_draft_saved','article_submitted','article_published')")
      .bind(jobId)
      .all<any>();
    assert.equal(fakeSavedLogs.results.length, 0);
  });

  it("Scenario 2: marks job submission_pending_verification on async HTTP 202 / { accepted: true } without marking completed", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (reqPath.startsWith("/api/posts") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      }
      if (reqPath === "/api/posts/create" && init?.method === "POST") {
        return new Response(JSON.stringify({ accepted: true, queued: true, jobId: "remote-q-99" }), { status: 202 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "pending",
    });
    await seedStages1To9(db, jobId);

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "submission_pending_verification");

    const row = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "submission_pending_verification");
    assert.equal(row.submission_verification_status, "submission_pending_verification");
    assert.equal(row.submission_http_status, 202);
    assert.equal(row.completed_at, null);

    const attempts = await db.prepare("SELECT * FROM submission_attempts WHERE job_id = ?").bind(jobId).all<any>();
    assert.equal(attempts.results.length, 1);
    assert.equal(attempts.results[0].async_accepted, 1);
    assert.equal(attempts.results[0].verification_status, "submission_pending_verification");
  });

  it("Scenario 3: marks job submission_failed on POST 500 and HTTP 200 { success: false } without false completion", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (reqPath.startsWith("/api/posts") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      }
      if (reqPath === "/api/posts/create" && init?.method === "POST") {
        return new Response(JSON.stringify({ success: false, error: "Database write rejected" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "pending",
    });
    await seedStages1To9(db, jobId);

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "submission_failed");

    const row = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "submission_failed");
    assert.equal(row.submission_verification_status, "submission_failed");
    assert.equal(row.completed_at, null);

    const attempts = await db.prepare("SELECT * FROM submission_attempts WHERE job_id = ?").bind(jobId).all<any>();
    assert.equal(attempts.results.length, 1);
    assert.equal(attempts.results[0].verification_status, "submission_failed");
  });

  it("Scenario 4: follows same-site 308 apex->www redirects preserving Cookie/Authorization, verifies remote draft/pending persistence, records real durationMs and full evidence", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    const remotePosts = new Map<string, any>();
    const observedHeaders: Array<{ url: string; method: string; cookie: string | null; auth: string | null }> = [];

    // Mock globalThis.fetch to test real HTTP 308 apex -> www redirect handling end-to-end
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const hdrs = new Headers(init?.headers || {});
      observedHeaders.push({
        url,
        method: init?.method || "GET",
        cookie: hdrs.get("Cookie"),
        auth: hdrs.get("Authorization"),
      });

      const u = new URL(url);
      if (u.hostname === "dentalfy.ir") {
        return new Response(null, {
          status: 308,
          headers: { Location: `https://www.dentalfy.ir${u.pathname}${u.search}` },
        });
      }

      if (u.pathname === "/api/auth/me") {
        return new Response(
          JSON.stringify({ user: { id: "author-1", name: "دکتر رضایی", role: "author", canPublishDirectly: false } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.pathname === "/api/categories" || u.pathname === "/api/posts/categories") {
        return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      }
      if (u.pathname === "/api/media/list") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (u.pathname === "/api/posts" && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ posts: Array.from(remotePosts.values()) }), { status: 200 });
      }
      if (u.pathname === "/api/posts/create" && init?.method === "POST") {
        await new Promise((r) => setTimeout(r, 15));
        const body = JSON.parse(String(init.body || "{}"));
        const created = {
          _id: "6b2000000000000000000001",
          slug: body.slug,
          title: body.title,
          status: body.status,
          automationJobId: body.automationJobId,
          idempotencyKey: body.idempotencyKey,
        };
        remotePosts.set(created._id, created);
        return new Response(JSON.stringify({ success: true, post: created }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.pathname === "/api/posts/6b2000000000000000000001") {
        const hit = remotePosts.get("6b2000000000000000000001");
        return hit
          ? new Response(JSON.stringify({ post: hit }), { status: 200 })
          : new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "pending",
    });
    await seedStages1To9(db, jobId);

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "completed");
    assert.equal(res.postId, "6b2000000000000000000001");

    // Verify 308 apex -> www redirect preserved Cookie & Authorization
    const wwwPostReq = observedHeaders.find((h) => h.url === "https://www.dentalfy.ir/api/posts/create" && h.method === "POST");
    assert.ok(wwwPostReq);
    assert.ok(wwwPostReq.cookie?.includes("author-cookie-session-secret-xyz"));
    assert.ok(wwwPostReq.auth?.includes("Bearer author-cookie-session-secret-xyz"));

    // Cross-domain redirect must be blocked!
    globalThis.fetch = (async () =>
      new Response(null, { status: 308, headers: { Location: "https://evil.example.com/steal" } })) as typeof fetch;
    await assert.rejects(() =>
      fetchDentalfyWithSameSiteRedirects("https://dentalfy.ir/api/posts/create", { method: "POST" })
    );

    const row = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "completed");
    assert.equal(row.submission_verification_status, "verified");
    assert.equal(row.submission_http_status, 201);
    assert.equal(row.remote_post_status, "pending");
    assert.ok(row.submission_verified_at);

    const step11 = await db
      .prepare("SELECT status, duration_ms FROM job_steps WHERE job_id = ? AND step_name = 'dentalfy_submission'")
      .bind(jobId)
      .first<any>();
    assert.equal(step11.status, "completed");
    assert.ok(Number(step11.duration_ms) >= 10);

    const attempts = await db.prepare("SELECT * FROM submission_attempts WHERE job_id = ?").bind(jobId).all<any>();
    assert.equal(attempts.results.length, 1);
    assert.equal(attempts.results[0].verification_status, "verified");
    assert.equal(attempts.results[0].remote_post_id, "6b2000000000000000000001");
  });

  it("Scenario 5: blocks low-quality 14.8/100 article at Stage 10 quality gate with failed_quality_threshold and zero Dentalfy POST requests", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    let postCalls = 0;
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (init?.method === "POST" && reqPath.includes("/posts")) {
        postCalls++;
      }
      if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (reqPath === "/api/posts") return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "draft",
    });
    // Extremely short, broken English/non-clinical body that scores ~14.8/100 in Stage 10
    await seedStages1To9(db, jobId, {
      skipStage10: true,
      blocks: [{ id: "short-1", type: "text", value: "short draft text only" }],
    });
    // Override independent_review with low rubric scores so Stage 10 scores well below 85
    await db
      .prepare("UPDATE job_steps SET output_json = ? WHERE job_id = ? AND step_name = 'independent_review'")
      .bind(
        JSON.stringify({
          needsRevision: true,
          issues: ["متن ناقص و غیرفارسی"],
          rubricScores: {
            scientificAccuracy: 10,
            practicalUsefulness: 10,
            originality: 15,
            completeness: 10,
            educationalClarity: 15,
            logicalStructure: 15,
            persianQuality: 10,
            seoQuality: 20,
          },
        }),
        jobId
      )
      .run();

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "failed_quality_threshold");
    assert.equal(postCalls, 0);

    const row = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "failed_quality_threshold");
    assert.equal(row.last_error_code, "QUALITY_THRESHOLD_FAILED");
    assert.equal(row.submission_verification_status, "blocked_quality_threshold");
    assert.equal(row.dentalfy_post_id, null);
    assert.equal(row.completed_at, null);

    // Retry preserves Stages 1-9 and queues from Stage 10
    const prep = await prepareJobForCheckpointRetry(db, jobId);
    assert.equal(prep.ok, true);
    const stage1 = await db
      .prepare("SELECT status FROM job_steps WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(jobId)
      .first<any>();
    assert.equal(stage1.status, "completed");
  });

  it("Scenario 6: prevents duplicate Dentalfy POSTs when a remote post already matches id, automationJobId, slug, or title", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    let postCalls = 0;
    const title = "مدیریت پیشرفته فضای دندان‌های خلفی در ارتودنسی";
    const slug = "advanced-posterior-space-management";

    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (reqPath === "/api/posts/create" && init?.method === "POST") {
        postCalls++;
        return new Response(JSON.stringify({ error: "Duplicate POST should not happen" }), { status: 500 });
      }
      if (reqPath === "/api/posts" || reqPath.startsWith("/api/posts?status=")) {
        return new Response(
          JSON.stringify({
            posts: [
              {
                _id: "existing-post-match-77",
                title,
                slug,
                status: "pending",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (reqPath === "/api/posts/existing-post-match-77") {
        return new Response(
          JSON.stringify({ post: { _id: "existing-post-match-77", title, slug, status: "pending" } }),
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "pending",
    });
    await seedStages1To9(db, jobId, { title, slug });

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "completed");
    assert.equal(res.postId, "existing-post-match-77");
    assert.equal(postCalls, 0);

    const row = await db.prepare("SELECT status, dentalfy_post_id, submission_verification_status FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "completed");
    assert.equal(row.dentalfy_post_id, "existing-post-match-77");
    assert.equal(row.submission_verification_status, "verified");
  });

  it("Scenario 7: verifyOrRecoverJobSubmission & POST /jobs/:id/verify-submission safely recover exact incident job-1796310455755-1e5f69c0 without duplicates or Stage 1-10 restart", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    await syncEnvBootstrapAdmin({ ...env, BOT_ADMIN_USERNAME: "admin", BOT_ADMIN_PASSWORD: "AdminPassword123!" });
    const admin = await db.prepare("SELECT * FROM bot_users LIMIT 1").first<any>();
    const session = await createBotSession(db, admin.id, "test-agent", 24);

    let postCalls = 0;
    let probedIds: string[] = [];
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (init?.method === "POST") {
        postCalls++;
      }
      if (reqPath.startsWith("/api/posts/")) {
        probedIds.push(reqPath);
        return new Response(JSON.stringify({ error: "پستی یافت نشد" }), { status: 404 });
      }
      if (reqPath.startsWith("/api/posts")) {
        return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const incidentJobId = "job-1796310455755-1e5f69c0";
    await db
      .prepare(
        `INSERT INTO article_jobs (
           id, trigger_type, category_name, status, current_stage, title, slug,
           requested_submission_status, quality_score, dentalfy_post_id, idempotency_key, completed_at
         ) VALUES (?, 'manual', 'ارتودنسی', 'completed', 'completed', ?, ?, 'draft', 14.8, '6b1188cad7055b3310fd4bcf', 'idem-incident-1', datetime('now'))`
      )
      .bind(
        incidentJobId,
        "روش‌های پیشرفته برای مدیریت فضا در ارتودنسی ثابت",
        "advanced-space-management-fixed-orthodontics"
      )
      .run();
    for (const [ord, name] of [
      "topic_selection",
      "research",
      "research_synthesis",
      "outlining",
      "drafting",
      "independent_review",
      "revision",
      "reference_check",
      "duplicate_check",
      "quality_evaluation",
      "dentalfy_submission",
    ].entries()) {
      await db
        .prepare("INSERT INTO job_steps (id, job_id, step_name, step_order, status, output_json) VALUES (?, ?, ?, ?, 'completed', ?)")
        .bind(
          `${incidentJobId}-${name}`,
          incidentJobId,
          name,
          ord + 1,
          name === "quality_evaluation"
            ? JSON.stringify({ overallScore: 14.8, passed: false, thresholdUsed: 85, unverifiedReferencesCount: 2, safetyFlags: ["persian_ratio_low"], revisionNotes: ["بازنویسی کامل"] })
            : JSON.stringify({ ok: true })
        )
        .run();
    }

    const req = new Request(`https://worker.local/api/v1/jobs/${incidentJobId}/verify-submission`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.sessionToken}` },
    });
    const resp = await handleWorkerRequest(req, env);
    assert.equal(resp.status, 200);
    const data = (await resp.json()) as any;

    assert.equal(data.status, "failed_quality_threshold");
    assert.equal(data.qualityBlocked, true);
    assert.equal(data.verification.verificationStatus, "submission_verification_failed");
    assert.ok(probedIds.includes("/api/posts/6b1188cad7055b3310fd4bcf"));
    assert.equal(postCalls, 0);

    // Stages 1-9 MUST remain untouched & completed
    const step1 = await db
      .prepare("SELECT status FROM job_steps WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(incidentJobId)
      .first<any>();
    assert.equal(step1.status, "completed");

    const updatedJob = await db.prepare("SELECT status, completed_at, last_error_code FROM article_jobs WHERE id = ?").bind(incidentJobId).first<any>();
    assert.equal(updatedJob.status, "failed_quality_threshold");
    assert.equal(updatedJob.completed_at, null);
    assert.equal(updatedJob.last_error_code, "QUALITY_THRESHOLD_FAILED");
  });

  it("Scenario 8: handles partial failure (remote post succeeds & verifies, local D1 write fails) and reconciles cleanly via verifyOrRecoverJobSubmission with zero duplicate POST", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    let postCalls = 0;
    const remotePosts = new Map<string, any>();

    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (reqPath === "/api/posts/create" && init?.method === "POST") {
        postCalls++;
        const body = JSON.parse(String(init.body || "{}"));
        const created = { _id: "post-partial-900", slug: body.slug, title: body.title, status: body.status, automationJobId: body.automationJobId };
        remotePosts.set(created._id, created);
        return new Response(JSON.stringify({ success: true, post: created }), { status: 201 });
      }
      if (reqPath === "/api/posts/post-partial-900") {
        const hit = remotePosts.get("post-partial-900");
        return hit ? new Response(JSON.stringify({ post: hit }), { status: 200 }) : new Response("Not Found", { status: 404 });
      }
      if (reqPath === "/api/posts" || reqPath.startsWith("/api/posts?status=")) {
        return new Response(JSON.stringify({ posts: Array.from(remotePosts.values()) }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "pending",
    });
    await seedStages1To9(db, jobId);

    // Inject transient D1 failure right when final article_jobs completion UPDATE executes after remote verification
    const origPrepare = db.prepare.bind(db);
    let injectedOnce = false;
    const flakyDb: typeof db = {
      ...db,
      prepare(sql: string) {
        if (!injectedOnce && sql.includes("UPDATE article_jobs") && sql.includes("SET status = 'completed'")) {
          injectedOnce = true;
          const stmt = origPrepare(sql);
          return {
            bind(...args: unknown[]) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  throw new Error("Simulated D1 transient write failure after remote verification");
                },
              };
            },
          } as any;
        }
        return origPrepare(sql);
      },
    };

    const firstAttempt = await runArticleJobPipeline({ env: { ...env, DB: flakyDb }, jobId });
    assert.equal(firstAttempt.status, "submission_failed");
    assert.equal(postCalls, 1);

    // Now recover via verifyOrRecoverJobSubmission on healthy DB -> must find post-partial-900 & complete with 0 duplicate POSTs!
    const recovered = await verifyOrRecoverJobSubmission(env, jobId);
    assert.equal(recovered.status, "completed");
    assert.equal(postCalls, 1);

    const row = await db.prepare("SELECT status, dentalfy_post_id, submission_verification_status FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "completed");
    assert.equal(row.dentalfy_post_id, "post-partial-900");
    assert.equal(row.submission_verification_status, "verified");
  });

  it("Scenario 9: marks job submission_pending_verification when Dentalfy read verification returns 503 Database offline", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (reqPath === "/api/posts" && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      }
      if (reqPath.startsWith("/api/posts?status=")) {
        return new Response(JSON.stringify({ error: "Database connection offline" }), { status: 503 });
      }
      if (reqPath === "/api/posts/create" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ success: true, post: { _id: "post-503-check", slug: "s503", status: "pending", title: "test" } }),
          { status: 201 }
        );
      }
      if (reqPath === "/api/posts/post-503-check") {
        return new Response(JSON.stringify({ error: "Database connection offline" }), { status: 503 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "pending",
    });
    await seedStages1To9(db, jobId);

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "submission_pending_verification");

    const row = await db.prepare("SELECT status, submission_verification_status, completed_at FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(row.status, "submission_pending_verification");
    assert.equal(row.submission_verification_status, "submission_pending_verification");
    assert.equal(row.completed_at, null);
  });

  it("Scenario 10: redacts secrets across submission_attempts/error logs and never bypasses author direct-publish restrictions", async () => {
    const { db, env } = await setupEnv({ authMode: "author_session" });
    let capturedSubmittedPayload: any = null;

    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") return new Response(JSON.stringify([{ _id: "c1", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
      if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (reqPath.startsWith("/api/posts") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      }
      if (reqPath === "/api/posts/create" && init?.method === "POST") {
        capturedSubmittedPayload = JSON.parse(String(init.body || "{}"));
        return new Response(
          JSON.stringify({
            success: false,
            error: "Rejected Bearer author-cookie-session-secret-xyz and Cookie session=author-cookie-session-secret-xyz",
          }),
          { status: 403 }
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    // Request published while auto_publish_enabled=0 -> must downgrade to pending (never bypass permissions)
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "published",
    });
    await seedStages1To9(db, jobId);

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "submission_failed");
    assert.equal(capturedSubmittedPayload.status, "pending");
    assert.notEqual(capturedSubmittedPayload.status, "published");

    const row = await db
      .prepare("SELECT error_summary, submission_error_details FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<any>();
    const attempt = await db.prepare("SELECT error_message FROM submission_attempts WHERE job_id = ?").bind(jobId).first<any>();

    for (const fieldVal of [row.error_summary, row.submission_error_details, attempt.error_message]) {
      assert.ok(!String(fieldVal || "").includes("author-cookie-session-secret-xyz"));
      assert.ok(!String(fieldVal || "").includes("super-secret-author-password"));
      assert.ok(!String(fieldVal || "").includes(MASTER_KEY));
    }
  });
});
