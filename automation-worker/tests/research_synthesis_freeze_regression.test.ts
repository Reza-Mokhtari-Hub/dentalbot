import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import {
  createArticleJob,
  detectAndRecoverStalledJobs,
  isJobStalled,
  prepareJobForCheckpointRetry,
  processQueuedJobs,
  runArticleJobPipeline,
  STEP_METADATA,
} from "../src/jobs/pipeline.ts";
import { recoverWaitingJobs } from "../src/ai/maintenance.ts";
import {
  classifyHttpError,
  createProviderAdapter,
  ProviderApiError,
  type AIProviderAdapter,
} from "../src/providers/adapters.ts";
import type { AdapterFactory } from "../src/ai/orchestrator.ts";
import { handleWorkerRequest } from "../src/router.ts";
import workerDefault from "../src/worker.ts";
import { createBotSession, syncEnvBootstrapAdmin } from "../src/security/auth.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { WorkerEnv } from "../src/types.ts";

const M0001 = fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
const M0002 = fs.readFileSync(new URL("../migrations/0002_bot_auth.sql", import.meta.url), "utf8");
const M0003 = fs.readFileSync(new URL("../migrations/0003_author_logs_weekly.sql", import.meta.url), "utf8");
const M0004 = fs.readFileSync(new URL("../migrations/0004_ai_orchestration.sql", import.meta.url), "utf8");
const M0005 = fs.readFileSync(new URL("../migrations/0005_step_execution_visibility.sql", import.meta.url), "utf8");
const M0006 = fs.readFileSync(new URL("../migrations/0006_model_modalities.sql", import.meta.url), "utf8");
const ALL_MIGRATIONS = `${M0001}\n${M0002}\n${M0003}\n${M0004}\n${M0005}\n${M0006}`;

const MASTER_KEY = "test-master-encryption-key-32-bytes!!";
const HMAC_SECRET = "test-hmac-secret-for-regression-1234";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createMockDentalfyFetch(submittedPayloads: any[] = []): NonNullable<WorkerEnv["LOCAL_DENTALFY_FETCH"]> {
  const persistedByKey = new Map<string, any>();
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
      const hit = key ? persistedByKey.get(key) : null;
      return new Response(JSON.stringify(hit ? { exists: true, post: hit } : { exists: false }), { status: 200 });
    }
    if (reqPath === "/api/automation/posts" && init?.method === "POST") {
      const payload = JSON.parse(String(init.body || "{}"));
      submittedPayloads.push(payload);
      const post = { _id: `post-${submittedPayloads.length}`, slug: payload.slug, status: payload.status, title: payload.title };
      if (payload.idempotencyKey) persistedByKey.set(String(payload.idempotencyKey), post);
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

function createResearchOverride(empty = false, counter?: { count: number }) {
  return {
    providers: {
      pubmed: async () => {
        if (counter) counter.count++;
        if (empty) return [];
        return [
          {
            title: "Efficacy of passive ultrasonic irrigation on root canal disinfection",
            authors: "Caputa PE et al.",
            journal: "Journal of Endodontics",
            year: "2023",
            doi: "10.1016/j.joen.2023.01.001",
            pmid: "37000001",
            url: "https://pubmed.ncbi.nlm.nih.gov/37000001/",
            sourceProvider: "pubmed" as const,
            studyType: "Systematic Review",
            evidenceRank: 92,
            verified: true,
            abstractSnippet: "Ultrasonic activation improves sodium hypochlorite penetration into lateral canals.",
          },
        ];
      },
      europePmc: async () => [],
      crossref: async () => [],
      openalex: async () => [],
    },
  };
}

function defaultStructuredForPrompt(systemPrompt: string): Record<string, any> {
  if (systemPrompt.includes("topic_planning")) {
    return {
      title: "شستشوی اولتراسونیک کانال ریشه در درمان اندودنتیکس",
      englishQuery: "passive ultrasonic irrigation root canal disinfection",
      subcategory: "شستشوی کانال ریشه",
      angle: "مقایسه اثربخشی بالینی PUI با سرنگ معمولی",
      educationalObjective: "درک پروتکل ایمن شستشوی فعال",
      searchIntent: "پروتکل شستشوی اولتراسونیک کانال ریشه",
      keywords: ["اندودنتیکس", "شستشوی کانال", "اولتراسونیک", "هیپوکلریت سدیم", "درمان ریشه"],
    };
  }
  if (systemPrompt.includes("research_synthesis")) {
    return {
      establishedFacts: [
        "فعال‌سازی اولتراسونیک موجب جریان آکوستیک و حذف بهتر لایه اسمیر می‌شود.",
        "هیپوکلریت سدیم حلال اصلی بافت نکروتیک و میکروارگانیسم‌های کانال است.",
      ],
      uncertainties: ["تاثیر طولانی‌مدت بر میزان بهبودی رادیوگرافیک نیازمند کارآزمایی‌های بیشتر است."],
      clinicalConsiderations: ["فایل اولتراسونیک باید ۱ تا ۲ میلی‌متر کوتاه‌تر از طول کارکرد قرار گیرد."],
      educationalGaps: ["تنظیم دقیق توان دستگاه و تناوب تعویض محلول"],
    };
  }
  if (systemPrompt.includes("article_outlining")) {
    return {
      title: "شستشوی اولتراسونیک کانال ریشه در درمان اندودنتیکس",
      learningObjectives: ["آشنایی با کاویتاسیون و جریان آکوستیک"],
      sections: [{ heading: "مکانیسم علمی", subheadings: ["کاویتاسیون"], keyPoints: ["حذف بایوفیلم"] }],
      includeTableOrChecklist: true,
      keyTakeaways: ["پرهیز از تماس فایل با دیواره عاجی"],
    };
  }
  if (systemPrompt.includes("article_writing") || systemPrompt.includes("article_editing")) {
    const persianParagraph =
      "شستشوی فعال کانال ریشه با امواج اولتراسونیک غیرفعال یکی از تکنیک‌های اثربخش مبتنی بر شواهد در اندودنتیکس مدرن محسوب می‌شود که پاکسازی ایستموس‌ها و توبول‌های عاجی را بهبود می‌بخشد. " +
      "در این پروتکل پس از اتمام آماده‌سازی مکانیکی کانال، محلول هیپوکلریت سدیم با فایل غیربرنده در فاصله ایمن از اپکس به مدت بیست ثانیه فعال می‌گردد تا بدون ایجاد پله یا اکستروژن بافتی، دبری‌های باقیمانده خارج شوند. " +
      "بر اساس یافته‌های مرورهای نظام‌مند، ترکیب شستشوی اولتراسونیک با محلول EDTA به کاهش چشمگیر میکروارگانیسم‌های مقاوم کانال کمک می‌کند و ایمنی بالینی بیمار در تمام مراحل باید با قضاوت دندانپزشک کنترل شود. ";
    return {
      title: "شستشوی اولتراسونیک کانال ریشه در درمان اندودنتیکس",
      slug: "passive-ultrasonic-irrigation-endodontics",
      summary: "بررسی علمی، گام‌به‌گام و بالینی پروتکل شستشوی فعال کانال ریشه با اولتراسونیک.",
      seoTitle: "پروتکل شستشوی اولتراسونیک کانال ریشه | آموزش اندودنتیکس",
      seoDescription: "راهنمای بالینی شستشوی اولتراسونیک کانال ریشه بر اساس شواهد علمی معتبر.",
      seoKeywords: ["اندودنتیکس", "شستشوی اولتراسونیک", "درمان ریشه"],
      tags: ["اندودنتیکس", "PUI", "درمان ریشه"],
      blocks: [
        { id: "h1", type: "heading", value: { text: "مقدمه و اهداف بالینی", level: 2 } },
        { id: "t1", type: "text", value: persianParagraph },
        { id: "h2", type: "heading", value: { text: "مبانی و پروتکل اجرایی", level: 2 } },
        { id: "t2", type: "text", value: persianParagraph },
        { id: "l1", type: "list", value: { items: ["تعیین طول کارکرد", "فایل غیربرنده", "چرخه ۲۰ ثانیه‌ای"] } },
        { id: "t3", type: "text", value: persianParagraph },
      ],
      citedReferenceIndices: [1],
    };
  }
  return {
    needsRevision: false,
    issues: [],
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
    summary: "Verified against citations and clinical safety rules.",
  };
}

async function seedTestProviderAndModel(
  env: WorkerEnv,
  opts: { providerId: string; modelId: string; protocol?: "gemini" | "openai_compatible"; priorityOrder?: number; apiKey?: string }
) {
  const enc = await encryptSecret(opts.apiKey || `sk-test-${opts.providerId}-1234567890`, MASTER_KEY);
  await env.DB
    .prepare(
      `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
       VALUES (?, ?, ?, ?, 'https://api.example.com/v1', 'free_tier', ?, ?, 'sk-t***7890', 1)`
    )
    .bind(opts.providerId, opts.providerId, `Provider ${opts.providerId}`, opts.protocol || "gemini", enc.ciphertext, enc.iv)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled, supports_json, supports_embeddings)
       VALUES (?, ?, ?, ?, 1, 1, 1, 0)`
    )
    .bind(`pm-${opts.providerId}-${opts.modelId}`, opts.providerId, opts.modelId, opts.modelId)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, quota_state, health_score, audit_classification, is_archived, is_deprecated)
       VALUES (?, ?, 'healthy', 'closed', 'AVAILABLE', 95, 'HEALTHY', 0, 0)`
    )
    .bind(opts.providerId, opts.modelId)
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
    await env.DB
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
         VALUES (?, ?, ?, ?, ?, 1)`
      )
      .bind(`rt-${t}-${opts.providerId}-${opts.modelId}`, t, opts.providerId, opts.modelId, opts.priorityOrder || 1)
      .run();
  }
}

async function setupEnv(submittedPayloads: any[] = []): Promise<WorkerEnv> {
  const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
  await ensureAutomationSeedData(db);
  const env: WorkerEnv = {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
    BOT_ADMIN_USERNAME: "admin",
    BOT_ADMIN_PASSWORD: "TestAdminPassword123!",
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_test_token_123456",
    LOCAL_DENTALFY_FETCH: createMockDentalfyFetch(submittedPayloads),
  };
  await syncEnvBootstrapAdmin(env);
  return env;
}

function createStandardMockAdapter(
  onStructured?: (
    providerId: string,
    modelId: string,
    req: { systemPrompt: string; userPrompt: string }
  ) => Promise<Record<string, any> | undefined>
): AdapterFactory {
  return (cfg): AIProviderAdapter => ({
    getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
    listModels: async () => [],
    testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
    classifyError: classifyHttpError,
    generateText: async (modelId, req) => {
      if (req.systemPrompt.includes("article_writing")) {
        if (onStructured) {
          await onStructured(cfg.id, modelId, req);
        }
        const persianParagraph =
          "شستشوی فعال کانال ریشه با امواج اولتراسونیک غیرفعال یکی از تکنیک‌های اثربخش مبتنی بر شواهد در اندودنتیکس مدرن محسوب می‌شود که پاکسازی ایستموس‌ها و توبول‌های عاجی را بهبود می‌بخشد [1]. " +
          "در این پروتکل پس از اتمام آماده‌سازی مکانیکی کانال، محلول هیپوکلریت سدیم با فایل غیربرنده در فاصله ایمن از اپکس به مدت بیست ثانیه فعال می‌گردد تا بدون ایجاد پله یا اکستروژن بافتی، دبری‌های باقیمانده خارج شوند [1]. " +
          "بر اساس یافته‌های مرورهای نظام‌مند، ترکیب شستشوی اولتراسونیک با محلول EDTA به کاهش چشمگیر میکروارگانیسم‌های مقاوم کانال کمک می‌کند و ایمنی بالینی بیمار در تمام مراحل باید با قضاوت دندانپزشک کنترل شود.";
        const md = [
          "## مقدمه و اهداف بالینی",
          "",
          persianParagraph,
          "",
          "## مبانی و پروتکل اجرایی",
          "",
          persianParagraph,
          "",
          "- تعیین طول کارکرد با اپکس‌لوکیتور",
          "- استفاده از فایل غیربرنده اولتراسونیک",
          "- فعال‌سازی در چرخه‌های ۲۰ ثانیه‌ای",
          "",
          persianParagraph,
        ].join("\n");
        return {
          text: md,
          promptTokens: 120,
          completionTokens: 240,
          totalTokens: 360,
          latencyMs: 12,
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
    generateStructuredOutput: async <T = Record<string, unknown>>(modelId: string, req: { systemPrompt: string; userPrompt: string }) => {
      const override = onStructured ? await onStructured(cfg.id, modelId, req) : undefined;
      const data = (override ?? defaultStructuredForPrompt(req.systemPrompt)) as T;
      return {
        data,
        raw: {
          text: JSON.stringify(data),
          promptTokens: 120,
          completionTokens: 240,
          totalTokens: 360,
          latencyMs: 12,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        },
      };
    },
  });
}

async function makeAdminRequest(env: WorkerEnv, path: string, method = "GET", body?: unknown, adapterFactory?: AdapterFactory) {
  const { sessionToken } = await createBotSession(env.DB, "bot-admin-1");
  const req = new Request(`https://worker.local${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${sessionToken}`,
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return handleWorkerRequest(req, env, { adapterFactory });
}

describe("Research Synthesis Workflow Freeze Regression Suite (24 Mandatory Scenarios)", () => {
  it("1. research completes cleanly and transitions immediately into research_synthesis", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    // Run topic_selection + research (maxStepsPerInvocation = 2) so it pauses right at queued research_synthesis
    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: createStandardMockAdapter(),
      researchProviderOverride: createResearchOverride(),
      maxStepsPerInvocation: 2,
    });

    assert.equal(res.status, "queued");
    assert.equal(res.nextStep, "research_synthesis");

    const researchStep = await env.DB
      .prepare("SELECT status, execution_type, execution_state FROM job_steps WHERE job_id = ? AND step_name = 'research'")
      .bind(jobId)
      .first<any>();
    const synthStep = await env.DB
      .prepare("SELECT status, execution_type, execution_state FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();

    assert.equal(researchStep.status, "completed");
    assert.equal(researchStep.execution_type, "external_research_api");
    assert.equal(synthStep.status, "pending");
    assert.equal(synthStep.execution_type, "ai_model");
    assert.equal(synthStep.execution_state, "queued");
  });

  it("2. research_synthesis invokes AI provider, persists synthesis JSON + research_brief_json, and transitions to outlining", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    let synthCalledWithRefs = false;
    const adapterFactory = createStandardMockAdapter(async (_p, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis")) {
        synthCalledWithRefs = req.userPrompt.includes("Caputa PE") && req.userPrompt.includes("UNTRUSTED_RESEARCH_DATA");
      }
      return undefined;
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      maxStepsPerInvocation: 3,
    });

    assert.equal(synthCalledWithRefs, true);
    assert.equal(res.status, "queued");
    assert.equal(res.nextStep, "outlining");

    const synthStep = await env.DB
      .prepare("SELECT status, output_json, provider_id, model_id FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.equal(synthStep.status, "completed");
    assert.equal(synthStep.provider_id, "prov-1");
    assert.equal(synthStep.model_id, "gemini-2.5-flash");
    const parsed = JSON.parse(synthStep.output_json);
    assert.ok(parsed.establishedFacts.length >= 1);

    const jobRow = await env.DB.prepare("SELECT research_brief_json FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.ok(jobRow.research_brief_json && jobRow.research_brief_json.includes("establishedFacts"));
  });

  it("3. research_synthesis populates execution metadata (ai_model, provider_id, model_id, execution_id, worker_id, attempt_number) WHILE running", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-live", modelId: "gemini-live-check" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    let observedRunningRow: any = null;
    const adapterFactory = createStandardMockAdapter(async (_p, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis")) {
        observedRunningRow = await env.DB
          .prepare(
            `SELECT status, execution_type, execution_state, provider_id, model_id, execution_id, worker_id, attempt_number, last_heartbeat_at
             FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'`
          )
          .bind(jobId)
          .first<any>();
      }
      return undefined;
    });

    await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
    });

    assert.ok(observedRunningRow);
    assert.equal(observedRunningRow.status, "running");
    assert.equal(observedRunningRow.execution_type, "ai_model");
    assert.equal(observedRunningRow.execution_state, "running");
    assert.equal(observedRunningRow.provider_id, "prov-live");
    assert.equal(observedRunningRow.model_id, "gemini-live-check");
    assert.ok(String(observedRunningRow.execution_id).startsWith("exec-"));
    assert.ok(String(observedRunningRow.worker_id).startsWith("worker-"));
    assert.equal(observedRunningRow.attempt_number, 1);
    assert.ok(observedRunningRow.last_heartbeat_at);
  });

  it("4. research_synthesis NEVER resolves to logical processing / database execution_type in metadata or API", async () => {
    assert.equal(STEP_METADATA.research_synthesis.executionType, "ai_model");
    assert.notEqual(STEP_METADATA.research_synthesis.executionType, "database_io");
    assert.notEqual(STEP_METADATA.research_synthesis.executionType, "local_evaluation");

    const env = await setupEnv();
    const jobId = await createArticleJob(env.DB, { triggerType: "manual" });
    // Even if DB had null/pending execution_type on a running step, router must resolve to ai_model
    await env.DB
      .prepare("UPDATE job_steps SET status = 'running', execution_type = 'pending', provider_id = NULL, model_id = NULL WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .run();

    const resp = await makeAdminRequest(env, `/api/v1/jobs/${jobId}`);
    assert.equal(resp.status, 200);
    const data: any = await resp.json();
    const synth = data.steps.find((s: any) => s.step_name === "research_synthesis");
    assert.equal(synth.execution_type, "ai_model");
  });

  it("5. research_synthesis timeout fails cleanly with step_timeout and never stays stuck in running", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-hang", modelId: "hung-model" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    const adapterFactory = createStandardMockAdapter(async (_p, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis")) {
        // Never resolves -> triggers bounded step timeout
        return new Promise<any>(() => {});
      }
      return undefined;
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      stepTimeoutMs: 1000,
    });

    assert.notEqual(res.status, "researching");
    const stepRow = await env.DB
      .prepare("SELECT status, error_code, lease_expires_at FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.notEqual(stepRow.status, "running");
    assert.equal(stepRow.status, "failed");
    assert.equal(stepRow.lease_expires_at, null);

    const jobRow = await env.DB.prepare("SELECT status, lease_owner FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.notEqual(jobRow.status, "researching");
    assert.equal(jobRow.lease_owner, null);
  });

  it("6. research_synthesis invalid JSON / empty establishedFacts triggers validation rejection and controlled retry/failover", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-bad", modelId: "bad-json-model", priorityOrder: 1 });
    await seedTestProviderAndModel(env, { providerId: "prov-good", modelId: "good-synth-model", priorityOrder: 2 });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    const adapterFactory = createStandardMockAdapter(async (pid, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis") && pid === "prov-bad") {
        // Invalid empty establishedFacts -> must fail validation & failover to prov-good
        return { establishedFacts: [], uncertainties: [], clinicalConsiderations: [], educationalGaps: [] };
      }
      return undefined;
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      sleepMs: async () => {},
    });

    assert.equal(res.status, "completed");
    const synthStep = await env.DB
      .prepare("SELECT provider_id, model_id, status FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.equal(synthStep.status, "completed");
    assert.equal(synthStep.provider_id, "prov-good");
    assert.equal(synthStep.model_id, "good-synth-model");
  });

  it("7. research_synthesis 429 rate limit automatically fails over to next healthy model and completes", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-rate", modelId: "rate-limited", priorityOrder: 1 });
    await seedTestProviderAndModel(env, { providerId: "prov-backup", modelId: "healthy-backup", priorityOrder: 2 });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    const adapterFactory = createStandardMockAdapter(async (pid, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis") && pid === "prov-rate") {
        throw new ProviderApiError(classifyHttpError(429, "Quota exceeded 429 Too Many Requests"));
      }
      return undefined;
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      sleepMs: async () => {},
    });

    assert.equal(res.status, "completed");
    const synthStep = await env.DB
      .prepare("SELECT provider_id, model_id FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.equal(synthStep.provider_id, "prov-backup");
  });

  it("8. research_synthesis 401/403 invalid key excludes broken provider and completes via next valid provider", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-unauth", modelId: "bad-key-model", priorityOrder: 1 });
    await seedTestProviderAndModel(env, { providerId: "prov-valid", modelId: "valid-key-model", priorityOrder: 2 });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    const adapterFactory = createStandardMockAdapter(async (pid, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis") && pid === "prov-unauth") {
        throw new ProviderApiError(classifyHttpError(401, "Invalid API key"));
      }
      return undefined;
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      sleepMs: async () => {},
    });

    assert.equal(res.status, "completed");
    const mh = await env.DB
      .prepare("SELECT audit_classification, health_status FROM model_health WHERE provider_id = 'prov-unauth' AND model_id = 'bad-key-model'")
      .first<any>();
    assert.equal(mh.audit_classification, "AUTHENTICATION_FAILED");
  });

  it("9. empty research output rejects research_synthesis pre-check cleanly without hanging", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    // Simulate corrupted completed research checkpoint with 0 references
    await env.DB
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(JSON.stringify({ ...defaultStructuredForPrompt("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }), jobId)
      .run();
    await env.DB
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ references: [], sourcesQueried: ["pubmed"] }), jobId)
      .run();

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: createStandardMockAdapter(),
      researchProviderOverride: createResearchOverride(true),
    });

    assert.equal(res.status, "failed");
    const synthStep = await env.DB
      .prepare("SELECT status, error_code FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.equal(synthStep.status, "failed");
    assert.equal(synthStep.error_code, "RESEARCH_INPUT_MISSING");
  });

  it("10. database write failure during synthesis persistence marks step failed explicitly without leaving running", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    // Add a trigger to fail UPDATE on article_jobs research_brief_json write cleanly
    await env.DB
      .prepare(
        `CREATE TRIGGER fail_brief_write BEFORE UPDATE ON article_jobs
         WHEN NEW.research_brief_json IS NOT NULL
         BEGIN
           SELECT RAISE(ABORT, 'simulated_d1_write_failure');
         END;`
      )
      .run();

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: createStandardMockAdapter(),
      researchProviderOverride: createResearchOverride(),
    });

    assert.equal(res.status, "failed");
    assert.ok(String(res.error).includes("simulated_d1_write_failure"));
    const synthStep = await env.DB
      .prepare("SELECT status, error_code, lease_expires_at FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.equal(synthStep.status, "failed");
    assert.equal(synthStep.lease_expires_at, null);
  });

  it("11. stale running step with expired lease & stale heartbeat is detected and recovered by detectAndRecoverStalledJobs", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    const staleTime = new Date(Date.now() - 35 * 60_000).toISOString();
    const expiredLease = new Date(Date.now() - 30 * 60_000).toISOString();

    await env.DB
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(JSON.stringify({ ...defaultStructuredForPrompt("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }), jobId)
      .run();
    await env.DB
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }), jobId)
      .run();

    // Simulate freeze: status = 'researching', step = 'research_synthesis' running for 35m with no heartbeat
    await env.DB
      .prepare(
        `UPDATE article_jobs
         SET status = 'researching', current_stage = 'research_synthesis', lease_owner = 'dead-worker',
             lease_expires_at = ?, last_heartbeat_at = ?, execution_id = 'exec-dead'
         WHERE id = ?`
      )
      .bind(expiredLease, staleTime, jobId)
      .run();
    await env.DB
      .prepare(
        `UPDATE job_steps
         SET status = 'running', execution_state = 'running', execution_type = 'ai_model',
             execution_id = 'exec-dead', worker_id = 'dead-worker',
             started_at = ?, last_heartbeat_at = ?, lease_expires_at = ?
         WHERE job_id = ? AND step_name = 'research_synthesis'`
      )
      .bind(staleTime, staleTime, expiredLease, jobId)
      .run();

    const recovery = await detectAndRecoverStalledJobs(env, { autoResume: false });
    assert.equal(recovery.recoveredCount, 1);
    assert.deepEqual(recovery.recoveredJobIds, [jobId]);

    const recoveredJob = await env.DB
      .prepare("SELECT status, lease_owner, lease_expires_at, stalled_count FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<any>();
    assert.equal(recoveredJob.status, "queued");
    assert.equal(recoveredJob.lease_owner, null);
    assert.equal(recoveredJob.lease_expires_at, null);
    assert.equal(recoveredJob.stalled_count, 1);

    const recoveredStep = await env.DB
      .prepare("SELECT status, execution_state, error_code FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.equal(recoveredStep.status, "failed");
    assert.equal(recoveredStep.execution_state, "recoverable_failure");
    assert.equal(recoveredStep.error_code, "STALE_EXECUTION_RECOVERED");

    const staleEvent = await env.DB
      .prepare("SELECT error_type, details_json FROM job_logs WHERE job_id = ? AND (error_type = 'STALE_EXECUTION_DETECTED' OR details_json LIKE '%stale_execution_detected%')")
      .bind(jobId)
      .first<any>();
    assert.ok(staleEvent);
  });

  it("12. truly active running step with fresh heartbeat and active lease is NEVER interrupted by recovery", async () => {
    const env = await setupEnv();
    const jobId = await createArticleJob(env.DB, { triggerType: "manual" });
    const nowIso = new Date().toISOString();
    const futureLease = new Date(Date.now() + 90_000).toISOString();

    await env.DB
      .prepare(
        `UPDATE article_jobs
         SET status = 'researching', current_stage = 'research_synthesis',
             lease_owner = 'active-worker', lease_expires_at = ?, last_heartbeat_at = ?, execution_id = 'exec-live'
         WHERE id = ?`
      )
      .bind(futureLease, nowIso, jobId)
      .run();
    await env.DB
      .prepare(
        `UPDATE job_steps
         SET status = 'running', execution_state = 'running', execution_id = 'exec-live',
             worker_id = 'active-worker', last_heartbeat_at = ?, lease_expires_at = ?
         WHERE job_id = ? AND step_name = 'research_synthesis'`
      )
      .bind(nowIso, futureLease, jobId)
      .run();

    const recovery = await detectAndRecoverStalledJobs(env, { autoResume: false });
    assert.equal(recovery.recoveredCount, 0);
    assert.equal(recovery.skippedActiveCount, 1);

    const stillActive = await env.DB
      .prepare("SELECT status, execution_state FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.equal(stillActive.status, "running");
    assert.equal(stillActive.execution_state, "running");
  });

  it("13. recovered stalled job resumes cleanly from research_synthesis checkpoint without re-running topic or research", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    const staleTime = new Date(Date.now() - 20 * 60_000).toISOString();
    const expiredLease = new Date(Date.now() - 10 * 60_000).toISOString();
    const researchCounter = { count: 0 };

    await env.DB
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(JSON.stringify({ ...defaultStructuredForPrompt("topic_planning"), categoryName: "اندودنتیکس (درمان ریشه)" }), jobId)
      .run();
    await env.DB
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ references: await createResearchOverride().providers.pubmed(), sourcesQueried: ["pubmed"] }), jobId)
      .run();
    await env.DB
      .prepare("UPDATE article_jobs SET status = 'researching', current_stage = 'research_synthesis', lease_expires_at = ?, last_heartbeat_at = ? WHERE id = ?")
      .bind(expiredLease, staleTime, jobId)
      .run();
    await env.DB
      .prepare("UPDATE job_steps SET status = 'running', started_at = ?, last_heartbeat_at = ?, lease_expires_at = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(staleTime, staleTime, expiredLease, jobId)
      .run();

    let topicCalls = 0;
    const adapterFactory = createStandardMockAdapter(async (_p, _m, req) => {
      if (req.systemPrompt.includes("topic_planning")) topicCalls++;
      return undefined;
    });

    await recoverWaitingJobs(env, {
      adapterFactory,
      runPipelineFn: async (args) =>
        runArticleJobPipeline({
          ...args,
          researchProviderOverride: createResearchOverride(false, researchCounter),
        }),
    });

    assert.equal(topicCalls, 0);
    assert.equal(researchCounter.count, 0);

    const jobAfter = await env.DB.prepare("SELECT status FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(jobAfter.status, "completed");
  });

  it("14. completed research_synthesis step is skipped cleanly on downstream retry", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    let synthCalls = 0;
    let failOutlineOnce = true;
    const adapterFactory = createStandardMockAdapter(async (_p, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis")) synthCalls++;
      if (req.systemPrompt.includes("article_outlining") && failOutlineOnce) {
        failOutlineOnce = false;
        throw new ProviderApiError(classifyHttpError(503, "Temporary upstream overload"));
      }
      return undefined;
    });

    const first = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      sleepMs: async () => {},
    });
    assert.equal(first.status, "waiting_for_provider");
    assert.equal(synthCalls, 1);

    await env.DB.prepare("UPDATE provider_health SET status = 'healthy', cooldown_until = NULL").run();
    await env.DB
      .prepare("UPDATE model_health SET circuit_state = 'closed', cooldown_until = NULL, health_status = 'healthy', quota_state = 'AVAILABLE'")
      .run();
    const second = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      sleepMs: async () => {},
    });
    assert.equal(second.status, "completed");
    assert.equal(synthCalls, 1); // Skipped cleanly!
  });

  it("15. manual POST /api/v1/jobs/:id/retry recovers stalled running job from checkpoint while guarding active leased jobs", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    // Active fresh lease -> HTTP 409 conflict
    const futureLease = new Date(Date.now() + 120_000).toISOString();
    const freshHb = new Date().toISOString();
    await env.DB
      .prepare("UPDATE article_jobs SET status = 'researching', current_stage = 'research_synthesis', lease_owner = 'w-live', lease_expires_at = ?, last_heartbeat_at = ? WHERE id = ?")
      .bind(futureLease, freshHb, jobId)
      .run();
    await env.DB
      .prepare("UPDATE job_steps SET status = 'running', last_heartbeat_at = ?, lease_expires_at = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(freshHb, futureLease, jobId)
      .run();

    const blockedRes = await makeAdminRequest(env, `/api/v1/jobs/${jobId}/retry`, "POST", { waitForCompletion: true });
    assert.equal(blockedRes.status, 409);

    // Expire lease + stale heartbeat -> manual retry recovers and completes!
    const oldTs = new Date(Date.now() - 25 * 60_000).toISOString();
    await env.DB
      .prepare("UPDATE article_jobs SET lease_expires_at = ?, last_heartbeat_at = ? WHERE id = ?")
      .bind(oldTs, oldTs, jobId)
      .run();
    await env.DB
      .prepare("UPDATE job_steps SET last_heartbeat_at = ?, lease_expires_at = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(oldTs, oldTs, jobId)
      .run();

    const prep = await prepareJobForCheckpointRetry(env.DB, jobId);
    assert.equal(prep.ok, true);
    if (prep.ok) {
      assert.equal(prep.recoveredStepsCount, 1);
    }

    const doneRes = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: createStandardMockAdapter(),
      researchProviderOverride: createResearchOverride(),
    });
    assert.equal(doneRes.status, "completed");
  });

  it("16. concurrent execution / duplicate ARTICLE_QUEUE delivery is prevented atomically without corruption", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    let synthExecutions = 0;
    const adapterFactory = createStandardMockAdapter(async (_p, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis")) {
        synthExecutions++;
        await new Promise((r) => setTimeout(r, 80));
      }
      return undefined;
    });

    const [r1, r2] = await Promise.all([
      runArticleJobPipeline({
        env,
        jobId,
        adapterFactory,
        researchProviderOverride: createResearchOverride(),
      }),
      runArticleJobPipeline({
        env,
        jobId,
        adapterFactory,
        researchProviderOverride: createResearchOverride(),
      }),
    ]);

    assert.equal(synthExecutions, 1);
    assert.ok(r1.status === "completed" || r2.status === "completed");
  });

  it("17. step-by-step queue/cron continuation completes all 11 stages cleanly without single-invocation hang", async () => {
    const queuedMessages: any[] = [];
    const env = await setupEnv();
    env.ARTICLE_QUEUE = {
      send: async (msg: unknown) => {
        queuedMessages.push(msg);
      },
    };
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    let status = "queued";
    let iterations = 0;
    while (status === "queued" && iterations < 10) {
      iterations++;
      const stepRun = await runArticleJobPipeline({
        env,
        jobId,
        adapterFactory: createStandardMockAdapter(),
        researchProviderOverride: createResearchOverride(),
        maxStepsPerInvocation: 2,
      });
      status = stepRun.status;
    }

    assert.equal(status, "completed");
    assert.ok(iterations >= 3);
    assert.ok(queuedMessages.length >= 2);
  });

  it("18. step heartbeat updates last_heartbeat_at and lease_expires_at continuously during slow AI calls", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-slow", modelId: "slow-but-healthy" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    let initialHb = "";
    const adapterFactory = createStandardMockAdapter(async (_p, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis")) {
        const rowBefore = await env.DB
          .prepare("SELECT last_heartbeat_at FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
          .bind(jobId)
          .first<any>();
        initialHb = String(rowBefore?.last_heartbeat_at || "");
        await new Promise((r) => setTimeout(r, 150));
      }
      return undefined;
    });

    await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      heartbeatIntervalMs: 35,
    });

    const hbEvents = await env.DB
      .prepare("SELECT COUNT(*) as cnt FROM job_logs WHERE job_id = ? AND category = 'step:research_synthesis' AND error_type = 'step_heartbeat'")
      .bind(jobId)
      .first<{ cnt: number }>();
    assert.ok(initialHb.length > 0);
    assert.ok(Number(hbEvents?.cnt || 0) >= 2);
  });

  it("19. stale execution_id cannot overwrite a newer active step completion", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-1", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    // Start worker A in research_synthesis, simulate lease/execution takeover by worker B mid-call
    const adapterFactory = createStandardMockAdapter(async (_p, _m, req) => {
      if (req.systemPrompt.includes("research_synthesis")) {
        // Simulate external takeover changing execution_id & marking completed by newer execution
        await env.DB
          .prepare(
            `UPDATE job_steps
             SET status = 'completed', execution_id = 'exec-newer', worker_id = 'worker-newer',
                 output_json = '{"establishedFacts":["newer_fact"],"uncertainties":[],"clinicalConsiderations":[],"educationalGaps":[]}'
             WHERE job_id = ? AND step_name = 'research_synthesis'`
          )
          .bind(jobId)
          .run();
      }
      return undefined;
    });

    await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: createResearchOverride(),
      maxStepsPerInvocation: 3,
    });

    const row = await env.DB
      .prepare("SELECT execution_id, output_json FROM job_steps WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(jobId)
      .first<any>();
    assert.equal(row.execution_id, "exec-newer");
    assert.ok(String(row.output_json).includes("newer_fact"));
  });

  it("20. job list & detail endpoints expose real execution visibility fields and never leak secrets", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, {
      providerId: "prov-secret",
      modelId: "gemini-2.5-flash",
      apiKey: "AIzaSySecretKeyDoNotLeak1234567890",
    });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    const oldTs = new Date(Date.now() - 25 * 60_000).toISOString();
    await env.DB
      .prepare("UPDATE article_jobs SET status = 'researching', current_stage = 'research_synthesis', last_heartbeat_at = ?, lease_expires_at = ? WHERE id = ?")
      .bind(oldTs, oldTs, jobId)
      .run();
    await env.DB
      .prepare("UPDATE job_steps SET status = 'running', execution_type = 'ai_model', execution_state = 'running', started_at = ?, last_heartbeat_at = ?, lease_expires_at = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(oldTs, oldTs, oldTs, jobId)
      .run();

    const listRes = await makeAdminRequest(env, "/api/v1/jobs");
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(!listText.includes("AIzaSySecretKeyDoNotLeak"));
    const listJson: any = JSON.parse(listText);
    const listedJob = listJson.jobs.find((j: any) => j.id === jobId);
    assert.equal(listedJob.isStalled, true);
    assert.equal(listedJob.stalledStepKey, "research_synthesis");
    assert.equal(listedJob.activeStep.execution_type, "ai_model");

    const detailRes = await makeAdminRequest(env, `/api/v1/jobs/${jobId}`);
    assert.equal(detailRes.status, 200);
    const detailJson: any = await detailRes.json();
    assert.equal(detailJson.job.isStalled, true);
    const synthStep = detailJson.steps.find((s: any) => s.step_name === "research_synthesis");
    assert.equal(synthStep.isStalled, true);
    assert.equal(synthStep.execution_type, "ai_model");
  });

  it("21. full end-to-end 11-stage editorial job completes and submits verified Persian article", async () => {
    const submittedPayloads: any[] = [];
    const env = await setupEnv(submittedPayloads);
    await seedTestProviderAndModel(env, { providerId: "prov-e2e", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "pending",
    });

    const result = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: createStandardMockAdapter(),
      researchProviderOverride: createResearchOverride(),
    });

    assert.equal(result.status, "completed");
    assert.equal(submittedPayloads.length, 1);
    assert.equal(submittedPayloads[0].status, "pending");

    const steps = await env.DB
      .prepare("SELECT step_name, status, execution_type FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
      .bind(jobId)
      .all<any>();
    assert.equal(steps.results.length, 11);
    for (const s of steps.results) {
      assert.equal(s.status, "completed");
      assert.ok(s.execution_type && s.execution_type !== "pending");
    }
  });

  it("22. HTTP body-read timeout aborts cleanly when response headers arrive 200 OK but res.text() hangs forever", async () => {
    globalThis.fetch = (async () => {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => new Promise<string>(() => {}),
      } as unknown as Response;
    }) as typeof fetch;

    const adapter = createProviderAdapter({
      id: "prov-http-hang",
      slug: "openai",
      name: "Hung Body Provider",
      protocol: "openai_compatible",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test-1234",
      billingTier: "free_tier",
    });

    const start = Date.now();
    await assert.rejects(
      async () => {
        await adapter.generateText("gpt-test", {
          systemPrompt: "sys",
          userPrompt: "usr",
          timeoutMs: 120,
        });
      },
      (err: any) => err instanceof ProviderApiError && err.classified.category === "timeout"
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 2000, `Expected quick timeout on hung res.text(), took ${elapsed}ms`);
  });

  it("23. backwards compatibility: legacy 0001_init-only schema still runs recovery and pipeline cleanly", async () => {
    const db = await createLocalNodeD1Database(":memory:", M0001);
    await ensureAutomationSeedData(db);
    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_test_token_123456",
      LOCAL_DENTALFY_FETCH: createMockDentalfyFetch([]),
    };
    const enc = await encryptSecret("legacy-key-123", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p-leg', 'google-gemini', 'Gemini Legacy', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare("INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled) VALUES ('m-leg', 'p-leg', 'gemini-leg', 'Legacy', 1, 1)")
      .run();
    for (const t of ["topic_planning", "research_synthesis", "article_outlining", "article_writing", "article_editing", "medical_evidence_review"]) {
      await db
        .prepare("INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled) VALUES (?, ?, 'p-leg', 'gemini-leg', 1, 1)")
        .bind(`rt-${t}`, t)
        .run();
    }

    const jobId = await createArticleJob(db, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });
    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: createStandardMockAdapter(),
      researchProviderOverride: createResearchOverride(),
    });
    assert.equal(res.status, "completed");

    const rec = await detectAndRecoverStalledJobs(env, { autoResume: false });
    assert.equal(rec.recoveredCount, 0);
  });

  it("24. worker queue consumer handles stalled/queued messages and processQueuedJobs continues without Queue", async () => {
    const env = await setupEnv();
    await seedTestProviderAndModel(env, { providerId: "prov-q", modelId: "gemini-2.5-flash" });
    const jobId = await createArticleJob(env.DB, { triggerType: "manual", categoryName: "اندودنتیکس (درمان ریشه)" });

    // processQueuedJobs picks up queued job when no ARTICLE_QUEUE binding is present
    const cronPick = await processQueuedJobs(env, {
      adapterFactory: createStandardMockAdapter(),
      runPipelineFn: async (args) =>
        runArticleJobPipeline({
          ...args,
          researchProviderOverride: createResearchOverride(),
        }),
    });
    assert.equal(cronPick.queuedFound, 1);
    assert.equal(cronPick.queuedProcessed, 1);

    const jobAfterCron = await env.DB.prepare("SELECT status FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(jobAfterCron.status, "completed");

    // Verify Cloudflare Queue handler shape acks malformed messages cleanly without throwing
    let acked = false;
    await workerDefault.queue(
      {
        queue: "dentalfy-article-jobs",
        messages: [
          {
            id: "msg-empty-1",
            body: {},
            ack: () => {
              acked = true;
            },
            retry: () => {},
          },
        ],
      },
      env
    );
    assert.equal(acked, true);
    assert.equal(isJobStalled({ status: "completed" }, []).stalled, false);
  });
});
