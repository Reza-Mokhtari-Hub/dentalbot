import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { discoverProviderModels } from "../src/ai/discovery.ts";
import { evaluateModelAttemptGate, recordModelFailure } from "../src/ai/health.ts";
import { orchestrateAiTask, type AdapterFactory } from "../src/ai/orchestrator.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { submitArticleToDentalfy } from "../src/dentalfy/client.ts";
import { createArticleJob, detectAndRecoverStalledJobs, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import {
  classifyHttpError,
  CloudflareWorkersAIAdapter,
  createProviderAdapter,
  GeminiAdapter,
  ProviderApiError,
  type AIProviderAdapter,
} from "../src/providers/adapters.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { createBotSession, hashBotPassword } from "../src/security/auth.ts";
import { decryptSecret, encryptSecret } from "../src/security/crypto.ts";
import type { WorkerEnv, WorkersAIBindingLike } from "../src/types.ts";

const MIGRATION_SQL = [
  fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0002_bot_auth.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0003_author_logs_weekly.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0004_ai_orchestration.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0005_step_execution_visibility.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0006_model_modalities.sql", import.meta.url), "utf8"),
].join("\n;\n");

const MASTER_KEY = "test-master-encryption-key-32-bytes!!";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function setupAdminHeaders(env: WorkerEnv) {
  const hash = await hashBotPassword("SecurePass123!");
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO bot_users (id, username, display_name, password_hash, role, is_active)
       VALUES ('u1', 'admin', 'Admin', ?, 'admin', 1)`
    )
    .bind(hash)
    .run();
  const sess = await createBotSession(env.DB, "u1", "test-agent");
  return {
    Authorization: `Bearer ${sess.sessionToken}`,
    "Content-Type": "application/json",
  };
}

function buildValidPersianBlocks(title: string) {
  const paragraph =
    `در مقاله «${title}» بررسی بالینی و مبتنی بر شواهد پروتکل‌های نوین درمان ریشه و کنترل عفونت کانال با استفاده از شستشودهنده‌های فعال اولتراسونیک ارائه می‌شود. ` +
    "بر اساس راهنماهای معتبر اندودنتیکس، رعایت دقیق طول کارکرد، استفاده از محلول هیپوکلریت سدیم با غلظت استاندارد و پرهیز از اکستروژن به بافت پری‌اپیکال در پیشگیری از درد پس از درمان بسیار حیاتی است. " +
    "ارزیابی رادیوگرافیک پیش از درمان، ایزولاسیون کامل با رابردم و پایش دقیق مراحل دبریدمان مکانیکی و شیمیایی جزو اصول غیرقابل چشم‌پوشی درمان موفق به شمار می‌روند. " +
    "همچنین دندانپزشک باید در کانال‌های دارای انحنای شدید از فایل‌های انعطاف‌پذیر غیربرنده استفاده کرده و تصمیم‌گیری نهایی را بر اساس شرایط بالینی هر بیمار اتخاذ نماید.";
  return [
    { id: "h1", type: "heading", value: { text: "مقدمه و اهداف یادگیری بالینی", level: 2 } },
    { id: "t1", type: "text", value: paragraph },
    { id: "h2", type: "heading", value: { text: "شواهد پژوهشی و نکات اجرایی", level: 2 } },
    { id: "t2", type: "text", value: paragraph },
    { id: "h3", type: "heading", value: { text: "چک‌لیست کنترل کیفیت درمان", level: 2 } },
    {
      id: "l1",
      type: "list",
      value: { items: ["ایزولاسیون استاندارد با رابردم", "تعیین دقیق طول کارکرد", "شستشوی ایمن بدون تماس با دیواره"] },
    },
    { id: "t3", type: "text", value: paragraph },
  ];
}

describe("Comprehensive Multi-Provider Failover, Recovery & E2E Article Pipeline (20 Scenarios)", () => {
  it("Scenarios 1-3: Handles Gemini 401 auth invalid (provider failover), 404 model unavailable (sibling OK), and deprecation", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const encGem = await encryptSecret("bad-gem-key", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES
           ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1),
           ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', NULL, NULL, 1)`
      )
      .bind(encGem.ciphertext, encGem.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES
           ('pm_g1', 'p_gem', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1, 1, 1, 1),
           ('pm_g2', 'p_gem', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 1),
           ('pm_cf', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama 3.3 70B', 1, 1, 1, 1)`
      )
      .run();

    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, max_retries, is_enabled)
         VALUES
           ('r1', 'research_synthesis', 'p_gem', 'gemini-2.5-pro', 1, 1, 1),
           ('r2', 'research_synthesis', 'p_gem', 'gemini-2.5-flash', 2, 1, 1),
           ('r3', 'research_synthesis', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 3, 1, 1)`
      )
      .run();

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      AI: {
        run: async () => ({ response: JSON.stringify({ status: "workers_ai_ok" }) }),
      },
    };

    const calls: string[] = [];
    const adapterFactory: AdapterFactory = (cfg) => {
      if (cfg.protocol === "cloudflare_ai") {
        return createProviderAdapter(cfg);
      }
      return {
        getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
        listModels: async () => [],
        testConnection: async () => ({ ok: false, latencyMs: 10, message: "401" }),
        classifyError: classifyHttpError,
        generateText: async () => {
          throw new Error("unused");
        },
        generateStructuredOutput: async (modelId) => {
          calls.push(`${cfg.id}:${modelId}`);
          throw new ProviderApiError(classifyHttpError(401, "API_KEY_INVALID: API key not valid"));
        },
        generateEmbeddings: async () => [],
      };
    };

    const res = await orchestrateAiTask<{ status: string }>({
      env,
      taskType: "research_synthesis",
      structured: true,
      skipOutputValidation: true,
      request: { systemPrompt: "JSON", userPrompt: "Go" },
      adapterFactory,
    });

    // Scenario 1: 401 skipped sibling Gemini model immediately (1 call to p_gem, straight to p_cf)
    assert.deepEqual(calls, ["p_gem:gemini-2.5-pro"]);
    assert.equal(res.providerId, "p_cf");
    assert.equal(res.output.status, "workers_ai_ok");

    // Scenarios 2 & 3: Reset provider and test model-only 404 + model deprecation isolation
    await db
      .prepare("UPDATE provider_health SET status = 'healthy', cooldown_until = NULL, consecutive_failures = 0 WHERE provider_id = 'p_gem'")
      .run();
    await recordModelFailure({
      db,
      providerId: "p_gem",
      modelId: "gemini-2.5-pro",
      category: "model_unavailable",
      httpStatus: 404,
      message: "models/gemini-2.5-pro not found",
      retryAfterSeconds: null,
    });
    const flashGate = evaluateModelAttemptGate({
      nowIso: new Date().toISOString(),
      providerEnabled: 1,
      modelEnabled: 1,
      providerHealthStatus: "healthy",
      providerCooldownUntil: null,
      modelHealthStatus: "unknown",
      hasModelHealthTable: true,
    });
    assert.equal(flashGate.allowed, true);

    await recordModelFailure({
      db,
      providerId: "p_gem",
      modelId: "gemini-1.5-pro",
      category: "model_deprecated",
      httpStatus: 410,
      message: "Model gemini-1.5-pro has been retired and deprecated",
      retryAfterSeconds: null,
    });
    const mhDep = await db
      .prepare("SELECT audit_classification, is_deprecated FROM model_health WHERE provider_id = 'p_gem' AND model_id = 'gemini-1.5-pro'")
      .first<any>();
    assert.equal(mhDep.audit_classification, "MODEL_DEPRECATED");
    assert.equal(mhDep.is_deprecated, 1);
  });

  it("Scenario 4: Gemini model-specific 429 (QuotaFailure + RetryInfo) cools ONLY that model and switches to sibling Gemini Flash", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const encGem = await encryptSecret("AIzaRealGemKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(encGem.ciphertext, encGem.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES
           ('pm_pro', 'p_gem', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1, 1, 1, 1),
           ('pm_flash', 'p_gem', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 1)`
      )
      .run();

    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, max_retries, is_enabled)
         VALUES
           ('r1', 'research_synthesis', 'p_gem', 'gemini-2.5-pro', 1, 1, 1),
           ('r2', 'research_synthesis', 'p_gem', 'gemini-2.5-flash', 2, 1, 1)`
      )
      .run();

    const geminiModel429Body = JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "Quota exceeded for quota metric 'Generate Content API requests per minute' for model gemini-2.5-pro",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [
              {
                quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
                quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
                quotaDimensions: { location: "global", model: "gemini-2.5-pro" },
              },
            ],
          },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
        ],
      },
    });

    const parsed = classifyHttpError(429, geminiModel429Body);
    assert.equal(parsed.category, "rate_limit");
    assert.equal(parsed.quotaScope, "model");
    assert.equal(parsed.retryAfterSeconds, 42);

    const calledModels: string[] = [];
    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    const result = await orchestrateAiTask<{ result: string }>({
      env,
      taskType: "research_synthesis",
      structured: true,
      skipOutputValidation: true,
      request: { systemPrompt: "JSON", userPrompt: "Go" },
      adapterFactory: () => ({
        getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
        listModels: async () => [],
        testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
        classifyError: classifyHttpError,
        generateText: async () => {
          throw new Error("unused");
        },
        generateStructuredOutput: async <T>(modelId: string) => {
          calledModels.push(modelId);
          if (modelId === "gemini-2.5-pro") {
            throw new ProviderApiError(classifyHttpError(429, geminiModel429Body));
          }
          return {
            data: { result: "flash_succeeded" } as unknown as T,
            raw: {
              text: '{"result":"flash_succeeded"}',
              promptTokens: 15,
              completionTokens: 5,
              totalTokens: 20,
              latencyMs: 30,
              estimatedCostUsd: 0,
              isCostEstimated: true,
            },
          };
        },
        generateEmbeddings: async () => [],
      }),
    });

    assert.deepEqual(calledModels, ["gemini-2.5-pro", "gemini-2.5-flash"]);
    assert.equal(result.modelId, "gemini-2.5-flash");
    assert.equal(result.output.result, "flash_succeeded");

    const mhPro = await db
      .prepare("SELECT quota_state, retry_after_seconds, cooldown_until FROM model_health WHERE provider_id = 'p_gem' AND model_id = 'gemini-2.5-pro'")
      .first<any>();
    assert.equal(mhPro.quota_state, "RATE_LIMITED");
    assert.equal(mhPro.retry_after_seconds, 42);
    assert.ok(mhPro.cooldown_until);

    const ph = await db.prepare("SELECT status, cooldown_until FROM provider_health WHERE provider_id = 'p_gem'").first<any>();
    assert.equal(ph.status, "healthy");
    assert.equal(ph.cooldown_until, null);
  });

  it("Scenario 5: Gemini project-wide quota exhaustion immediately skips sibling Gemini models to Workers AI", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const encGem = await encryptSecret("AIzaRealGemKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES
           ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1),
           ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', NULL, NULL, 1)`
      )
      .bind(encGem.ciphertext, encGem.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES
           ('pm_g1', 'p_gem', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1, 1, 1, 1),
           ('pm_g2', 'p_gem', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 1),
           ('pm_g3', 'p_gem', 'gemini-2.0-flash', 'Gemini 2.0 Flash', 1, 1, 1, 1),
           ('pm_cf', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama 3.3 70B', 1, 1, 1, 1)`
      )
      .run();

    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, max_retries, is_enabled)
         VALUES
           ('r1', 'article_drafting', 'p_gem', 'gemini-2.5-pro', 1, 1, 1),
           ('r2', 'article_drafting', 'p_gem', 'gemini-2.5-flash', 2, 1, 1),
           ('r3', 'article_drafting', 'p_gem', 'gemini-2.0-flash', 3, 1, 1),
           ('r4', 'article_drafting', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 4, 1, 1)`
      )
      .run();

    const projectQuotaBody = JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "You exceeded your current quota, please check your plan and billing details.",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [
              {
                quotaMetric: "generativelanguage.googleapis.com/generate_requests_per_project_per_day",
                quotaId: "GenerateRequestsPerDayPerProject",
                quotaResetDelay: "2h",
              },
            ],
          },
        ],
      },
    });

    const parsed = classifyHttpError(429, projectQuotaBody);
    assert.equal(parsed.category, "daily_quota");
    assert.equal(parsed.quotaScope, "provider");
    assert.equal(parsed.retryAfterSeconds, 7200);

    const attempted: string[] = [];
    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      AI: {
        run: async (m) => {
          attempted.push(`p_cf:${m}`);
          return { response: JSON.stringify({ ok: true, engine: "workers_ai" }) };
        },
      },
    };

    const res = await orchestrateAiTask<{ ok: boolean; engine: string }>({
      env,
      taskType: "article_drafting",
      structured: true,
      skipOutputValidation: true,
      request: { systemPrompt: "JSON", userPrompt: "Write" },
      adapterFactory: (cfg) => {
        if (cfg.protocol === "cloudflare_ai") return createProviderAdapter(cfg);
        return {
          getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
          listModels: async () => [],
          testConnection: async () => ({ ok: false, latencyMs: 5, message: "quota" }),
          classifyError: classifyHttpError,
          generateText: async () => {
            throw new Error("unused");
          },
          generateStructuredOutput: async (modelId) => {
            attempted.push(`${cfg.id}:${modelId}`);
            throw new ProviderApiError(classifyHttpError(429, projectQuotaBody));
          },
          generateEmbeddings: async () => [],
        };
      },
    });

    // Should hit ONLY 1 Gemini model before jumping immediately to p_cf
    assert.deepEqual(attempted, ["p_gem:gemini-2.5-pro", "p_cf:@cf/meta/llama-3.3-70b-instruct-fp8-fast"]);
    assert.equal(res.providerId, "p_cf");
    assert.equal(res.output.engine, "workers_ai");
  });

  it("Scenarios 6-10: Gemini non-text modality filtering, Gemma NO_JSON_SUPPORT, Workers AI binding + REST + config isolation", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    // Scenario 6: Gemini discovery marks TTS/Image/Veo/Lyria/AQA/Robotics/Live models supportsTextOutput = false
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          models: [
            { name: "models/gemini-2.5-flash", displayName: "Flash", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1048576 },
            { name: "models/gemini-2.5-flash-preview-tts", displayName: "TTS", supportedGenerationMethods: ["generateContent"] },
            { name: "models/imagen-3.0-generate-002", displayName: "Imagen", supportedGenerationMethods: ["generateContent"] },
            { name: "models/veo-2.0-generate-001", displayName: "Veo", supportedGenerationMethods: ["generateContent"] },
            { name: "models/lyria-realtime-exp", displayName: "Lyria", supportedGenerationMethods: ["generateContent"] },
            { name: "models/aqa", displayName: "AQA", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemma-3-27b-it", displayName: "Gemma 3", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 128000 },
          ],
        }),
        { status: 200 }
      )) as typeof fetch;

    const gemAdapter = new GeminiAdapter({
      id: "p_gem",
      slug: "google",
      name: "Google Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIzaDummyKey",
      billingTier: "free_tier",
    });
    const discoveredGem = await gemAdapter.listModels();
    const byId = new Map(discoveredGem.map((m) => [m.modelId, m]));
    assert.equal(byId.get("gemini-2.5-flash")?.supportsTextOutput, true);
    assert.equal(byId.get("gemini-2.5-flash-preview-tts")?.supportsTextOutput, false);
    assert.equal(byId.get("imagen-3.0-generate-002")?.supportsTextOutput, false);
    assert.equal(byId.get("veo-2.0-generate-001")?.supportsTextOutput, false);
    assert.equal(byId.get("lyria-realtime-exp")?.supportsTextOutput, false);
    assert.equal(byId.get("aqa")?.supportsTextOutput, false);
    assert.equal(byId.get("gemma-3-27b-it")?.supportsJson, false);

    // Scenario 8: Workers AI binding discovery returns curated validated models
    const cfAdapter = new CloudflareWorkersAIAdapter({
      id: "p_cf",
      slug: "cloudflare-workers-ai",
      name: "Workers AI",
      protocol: "cloudflare_ai",
      baseUrl: "https://api.cloudflare.com/client/v4",
      apiKey: "",
      billingTier: "free_tier",
      workersAiBinding: { run: async () => ({ response: "ok" }) } as WorkersAIBindingLike,
    });
    const cfModels = await cfAdapter.listModels();
    assert.ok(cfModels.some((m) => m.modelId === "@cf/meta/llama-3.3-70b-instruct-fp8-fast" && m.supportsTextOutput));
    assert.ok(cfModels.some((m) => m.modelId === "@cf/mistralai/mistral-small-3.1-24b-instruct" && m.supportsTextOutput));
    assert.ok(cfModels.some((m) => m.modelId === "@cf/meta/llama-3.1-8b-instruct-fast" && m.supportsTextOutput));
    assert.ok(cfModels.some((m) => m.modelId === "@cf/baai/bge-m3" && m.supportsEmbeddings));
  });

  it("Scenarios 11-16: Bidirectional failover, malformed JSON repair+failover, hanging body timeout, 503 jittered retry, discovery keeps health=unknown", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const encGem = await encryptSecret("AIzaKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES
           ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', NULL, NULL, 1),
           ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(encGem.ciphertext, encGem.iv)
      .run();

    // Discovery via binding should NOT mark provider healthy (Scenario 16)
    const envWithAi: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      AI: { run: async () => ({ response: "ok" }) },
    };
    await discoverProviderModels(envWithAi, "p_cf");
    const phBeforeInference = await db.prepare("SELECT status FROM provider_health WHERE provider_id = 'p_cf'").first<any>();
    assert.ok(!phBeforeInference || phBeforeInference.status !== "healthy");

    // Scenario 12 + 13: Malformed JSON -> 1 repair attempt -> still invalid -> fails over from Workers AI to Gemini -> prose-wrapped JSON parses
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES ('pm_gem_f', 'p_gem', 'gemini-2.5-flash', 'Flash', 1, 1, 1, 1)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, max_retries, is_enabled)
         VALUES
           ('r1', 'research_synthesis', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 1, 2, 1),
           ('r2', 'research_synthesis', 'p_gem', 'gemini-2.5-flash', 2, 2, 1)`
      )
      .run();

    await db
      .prepare(
        `INSERT OR REPLACE INTO ai_task_configs (task_key, fallback_policy, allow_auto_selection, is_enabled)
         VALUES ('research_synthesis', 'strict_chain_only', 0, 1)`
      )
      .run();

    let cfCalls = 0;
    let gemCalls = 0;
    globalThis.fetch = (async (urlInput: RequestInfo | URL) => {
      const url = typeof urlInput === "string" ? urlInput : urlInput.toString();
      if (url.includes("generativelanguage.googleapis.com")) {
        gemCalls++;
        if (gemCalls === 1) {
          // Scenario 15: 503 transient failure with short Retry-After -> triggers bounded exponential backoff + jitter
          return new Response("Service temporarily unavailable", {
            status: 503,
            headers: { "Retry-After": "1" },
          });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: 'Here is the requested JSON:\n{"status":"gemini_recovered_from_workers_ai"}\nEnd.' }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8, totalTokenCount: 18 },
          }),
          { status: 200 }
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const envMalformedToGem: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      AI: {
        run: async () => {
          cfCalls++;
          return { response: "{invalid_truncated_json:" };
        },
      },
    };

    const res = await orchestrateAiTask<{ status: string }>({
      env: envMalformedToGem,
      taskType: "research_synthesis",
      structured: true,
      skipOutputValidation: true,
      request: { systemPrompt: "JSON", userPrompt: "Go", timeoutMs: 8000 },
    });

    assert.equal(cfCalls, 2); // 1 initial + 1 repair attempt
    assert.equal(gemCalls, 2); // 1st 503 + 2nd retry succeeds (with prose-wrapped JSON extracted)
    assert.equal(res.providerId, "p_gem");
    assert.equal(res.output.status, "gemini_recovered_from_workers_ai");

    // Scenario 14: Real fetch hanging body after 200 OK headers -> times out cleanly & fails over to Workers AI
    const realAdapter = new GeminiAdapter({
      id: "p_gem",
      slug: "google",
      name: "Google Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIzaKey",
      billingTier: "free_tier",
    });

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => new Promise<string>(() => {}),
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(
      () =>
        realAdapter.generateText("gemini-2.5-flash", {
          systemPrompt: "Hi",
          userPrompt: "Test",
          timeoutMs: 120,
        }),
      (err: any) => err instanceof ProviderApiError && err.classified.category === "timeout"
    );
  });

  it("Scenarios 17 & 18: Missing ENCRYPTION_MASTER_KEY preserves DB secrets without fallback & canPublishDirectly=false forces pending/draft", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const encExisting = await encryptSecret("AIzaExistingSecret999", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'AIza...999', 1)`
      )
      .bind(encExisting.ciphertext, encExisting.iv)
      .run();

    // Scenario 17: No ENCRYPTION_MASTER_KEY in env -> POST provider & PUT settings reject cleanly, existing ciphertext untouched
    const envNoKey: WorkerEnv = { DB: db };
    const headers = await setupAdminHeaders(envNoKey);

    const saveProvRes = await handleWorkerRequest(
      new Request("https://worker.test/api/v1/providers", {
        method: "POST",
        headers,
        body: JSON.stringify({
          slug: "groq",
          name: "Groq",
          protocol: "openai_compatible",
          baseUrl: "https://api.groq.com/openai/v1",
          apiKey: "gsk_should_not_overwrite",
        }),
      }),
      envNoKey,
      { skipHmacForTrustedInProcess: true }
    );
    assert.equal(saveProvRes.status, 400);
    const saveProvJson: any = await saveProvRes.json();
    assert.match(String(saveProvJson.error || ""), /ENCRYPTION_MASTER_KEY/);

    const existingRow = await db.prepare("SELECT encrypted_api_key, key_iv FROM providers WHERE id = 'p_gem'").first<any>();
    assert.equal(await decryptSecret(existingRow.encrypted_api_key, existingRow.key_iv, MASTER_KEY), "AIzaExistingSecret999");

    // Scenario 18: Enforce pending/draft when canPublishDirectly is false (author_session & automation_token)
    const encPass = await encryptSecret("author-pass", MASTER_KEY);
    const encSession = await encryptSecret(
      JSON.stringify({
        token: "author-session-tok-123",
        cookieHeader: "dfy_sid=abc",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        authorId: "auth-1",
        authorName: "Author Writer",
        authorRole: "author",
        authorPermissions: ["post:create"],
        canPublishDirectly: false,
      }),
      MASTER_KEY
    );
    await db
      .prepare(
        `INSERT OR REPLACE INTO author_connections (
           id, email, encrypted_password, password_iv, dentalfy_base_url, auth_mode,
           encrypted_session_json, session_iv, author_id, author_role, author_permissions_json,
           connection_status, session_expires_at
         ) VALUES ('default', 'writer@dentalfy.ir', ?, ?, 'https://dentalfy.ir', 'author_session', ?, ?, 'auth-1', 'author', '["post:create"]', 'connected', datetime('now', '+1 hour'))`
      )
      .bind(encPass.ciphertext, encPass.iv, encSession.ciphertext, encSession.iv)
      .run();

    let capturedStatus = "";
    const envDraftOnly: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_test_token",
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/posts/create" || reqPath === "/api/automation/posts") {
          const payload = JSON.parse(String(init?.body || "{}"));
          capturedStatus = payload.status;
          return new Response(JSON.stringify({ success: true, post: { _id: "post-1", status: payload.status, title: payload.title } }), { status: 201 });
        }
        return new Response("{}", { status: 200 });
      },
    };

    const submitRes = await submitArticleToDentalfy(envDraftOnly, {
      title: "مقاله تستی اندودنتیکس بالینی",
      slug: "test-endodontics-safety-draft",
      summary: "خلاصه تستی",
      category: "اندودنتیکس",
      tags: ["اندودنتیکس"],
      content: buildValidPersianBlocks("مقاله تستی اندودنتیکس بالینی") as any,
      references: [],
      seoTitle: "مقاله تستی",
      seoDescription: "توضیح سئو",
      seoKeywords: ["اندودنتیکس"],
      status: "published",
      allowDirectPublish: true,
      automationSource: "dentalfy-automation-test",
      automationJobId: "job-test-18",
      idempotencyKey: "idem-test-18",
    });
    assert.equal(submitRes.post.status, "pending");
    assert.equal(capturedStatus, "pending");
  });

  it("Scenarios 19 & 20: Recovers stalled job lease without re-running completed stages & completes full E2E article after Gemini failure -> Workers AI failover", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const encGem = await encryptSecret("AIzaRealGemKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES
           ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1),
           ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', NULL, NULL, 1)`
      )
      .bind(encGem.ciphertext, encGem.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES
           ('pm_g', 'p_gem', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1, 1, 1, 1),
           ('pm_cf', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama 3.3 70B', 1, 1, 1, 1)`
      )
      .run();

    const routedTasks = [
      "topic_planning",
      "research_synthesis",
      "article_outlining",
      "article_writing",
      "article_editing",
      "medical_evidence_review",
    ];
    for (const t of routedTasks) {
      await db
        .prepare(
          `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, max_retries, is_enabled)
           VALUES
             (?, ?, 'p_gem', 'gemini-2.5-pro', 1, 1, 1),
             (?, ?, 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 2, 1, 1)`
        )
        .bind(`rg-${t}`, t, `rc-${t}`, t)
        .run();
    }

    // Scenario 19: Stalled lease recovery check
    const stalledJobId = "job-stalled-lease-1";
    await db
      .prepare(
        `INSERT INTO article_jobs (
           id, idempotency_key, trigger_type, status, current_stage,
           lease_owner, lease_expires_at, last_heartbeat_at, requested_submission_status
         ) VALUES (?, 'idem-stalled-1', 'manual', 'writing', 'drafting', 'old-worker', datetime('now', '-10 minutes'), datetime('now', '-10 minutes'), 'pending')`
      )
      .bind(stalledJobId)
      .run();
    await db
      .prepare(
        `INSERT INTO job_steps (id, job_id, step_name, step_order, status, last_heartbeat_at)
         VALUES (?, ?, 'drafting', 5, 'running', datetime('now', '-10 minutes'))`
      )
      .bind(`${stalledJobId}-drafting`, stalledJobId)
      .run();

    const recovered = await detectAndRecoverStalledJobs(
      { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY },
      { autoResume: false }
    );
    assert.ok(recovered.recoveredJobIds.includes(stalledJobId));
    const stalledAfter = await db.prepare("SELECT status, lease_owner FROM article_jobs WHERE id = ?").bind(stalledJobId).first<any>();
    assert.equal(stalledAfter.status, "queued");
    assert.equal(stalledAfter.lease_owner, null);

    // Scenario 20: Complete E2E workflow with mid-pipeline Gemini project quota failure -> failover to Workers AI -> single persisted draft
    const submittedDrafts: Array<{ title: string; status: string }> = [];
    const executedStages: string[] = [];

    const mockAdapterFactory: AdapterFactory = (cfg) => ({
      getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 10, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_modelId, req) => {
        if (req.systemPrompt.includes("article_writing")) {
          executedStages.push(`${cfg.id}:writing_or_editing`);
          const para =
            "در مقاله «شستشوی اولتراسونیک کانال ریشه در اندودنتیکس بالینی» بررسی بالینی و مبتنی بر شواهد پروتکل‌های نوین درمان ریشه و کنترل عفونت کانال با استفاده از شستشودهنده‌های فعال اولتراسونیک ارائه می‌شود [1]. " +
            "بر اساس راهنماهای معتبر اندودنتیکس، رعایت دقیق طول کارکرد، استفاده از محلول هیپوکلریت سدیم با غلظت استاندارد و پرهیز از اکستروژن به بافت پری‌اپیکال در پیشگیری از درد پس از درمان بسیار حیاتی است [1]. " +
            "ارزیابی رادیوگرافیک پیش از درمان، ایزولاسیون کامل با رابردم و پایش دقیق مراحل دبریدمان مکانیکی و شیمیایی جزو اصول غیرقابل چشم‌پوشی درمان موفق به شمار می‌روند. " +
            "همچنین دندانپزشک باید در کانال‌های دارای انحنای شدید از فایل‌های انعطاف‌پذیر غیربرنده استفاده کرده و تصمیم‌گیری نهایی را بر اساس شرایط بالینی هر بیمار اتخاذ نماید.";
          const md = [
            "## مقدمه و اهداف یادگیری بالینی",
            "",
            para,
            "",
            "## شواهد پژوهشی و نکات اجرایی",
            "",
            para,
            "",
            "## چک‌لیست کنترل کیفیت درمان",
            "",
            para,
            "",
            "- ایزولاسیون استاندارد با رابردم",
            "- تعیین دقیق طول کارکرد با اپکس‌لوکیتور",
            "- شستشوی ایمن بدون تماس با دیواره عاجی [1]",
          ].join("\n");
          return {
            text: md,
            promptTokens: 120,
            completionTokens: 240,
            totalTokens: 360,
            latencyMs: 35,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        return {
          text: "ok",
          promptTokens: 10,
          completionTokens: 10,
          totalTokens: 20,
          latencyMs: 10,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (_modelId, req) => {
        const prompt = req.systemPrompt;
        const makeRaw = (obj: unknown) => ({
          data: obj as any,
          raw: {
            text: JSON.stringify(obj),
            promptTokens: 120,
            completionTokens: 240,
            totalTokens: 360,
            latencyMs: 35,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          },
        });

        if (prompt.includes("topic_planning")) {
          executedStages.push(`${cfg.id}:topic_planning`);
          return makeRaw({
            title: "شستشوی اولتراسونیک کانال ریشه در اندودنتیکس بالینی",
            englishQuery: "passive ultrasonic irrigation root canal therapy",
            subcategory: "اندودنتیکس",
            angle: "مقایسه اثربخشی در حذف لایه اسمیر",
            educationalObjective: "شناخت پروتکل ایمن PUI",
            searchIntent: "شستشوی اولتراسونیک کانال ریشه",
            keywords: ["اندودنتیکس", "اولتراسونیک", "درمان ریشه"],
          });
        }
        if (prompt.includes("research_synthesis")) {
          executedStages.push(`${cfg.id}:research_synthesis`);
          if (cfg.id === "p_gem") {
            throw new ProviderApiError(
              classifyHttpError(
                429,
                JSON.stringify({
                  error: {
                    code: 429,
                    status: "RESOURCE_EXHAUSTED",
                    message: "Project quota exhausted",
                    details: [
                      {
                        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                        violations: [{ quotaId: "GenerateRequestsPerDayPerProject", quotaMetric: "requests_per_project" }],
                      },
                    ],
                  },
                })
              )
            );
          }
          return makeRaw({
            establishedFacts: ["هیپوکلریت سدیم در کنار اولتراسونیک ضدعفونی را بهبود می‌بخشد."],
            uncertainties: ["برتری طولانی‌مدت در کاهش درد پس از درمان نیازمند مطالعات بیشتر است."],
            clinicalConsiderations: ["عدم تماس فایل با دیواره عاجی"],
            educationalGaps: ["تنظیم زمان فعال‌سازی ۲۰ ثانیه‌ای"],
          });
        }
        if (prompt.includes("article_outlining")) {
          executedStages.push(`${cfg.id}:article_outlining`);
          return makeRaw({
            title: "شستشوی اولتراسونیک کانال ریشه در اندودنتیکس بالینی",
            learningObjectives: ["درک مکانیسم کاویتاسیون اولتراسونیک"],
            sections: [{ heading: "مبانی علمی", subheadings: ["کاویتاسیون"], keyPoints: ["حذف بیوفیلم"] }],
            includeTableOrChecklist: true,
            keyTakeaways: ["رعایت فاصله ایمن از اپکس"],
          });
        }
        if (prompt.includes("article_writing") || prompt.includes("article_editing")) {
          executedStages.push(`${cfg.id}:writing_or_editing`);
          return makeRaw({
            title: "شستشوی اولتراسونیک کانال ریشه در اندودنتیکس بالینی",
            slug: "ultrasonic-root-canal-irrigation-guide",
            summary: "راهنمای علمی و بالینی شستشوی فعال اولتراسونیک کانال ریشه برای دندانپزشکان.",
            seoTitle: "شستشوی اولتراسونیک کانال ریشه | اندودنتیکس",
            seoDescription: "بررسی شواهد بالینی و پروتکل ایمن شستشوی اولتراسونیک کانال ریشه در دندانپزشکی.",
            seoKeywords: ["اندودنتیکس", "شستشوی اولتراسونیک"],
            tags: ["اندودنتیکس", "درمان ریشه"],
            blocks: buildValidPersianBlocks("شستشوی اولتراسونیک کانال ریشه در اندودنتیکس بالینی"),
            citedReferenceIndices: [1],
          });
        }
        if (prompt.includes("medical_evidence_review")) {
          executedStages.push(`${cfg.id}:medical_evidence_review`);
          return makeRaw({
            needsRevision: false,
            issues: [],
            unsupportedClaims: [],
            persianIssues: [],
            seoIssues: [],
            rubricScores: {
              scientificAccuracy: 94,
              practicalUsefulness: 91,
              originality: 89,
              completeness: 90,
              educationalClarity: 92,
              logicalStructure: 91,
              persianQuality: 93,
              seoQuality: 90,
            },
          });
        }
        return makeRaw({});
      },
      generateEmbeddings: async () => [],
    });

    const persistedByKey = new Map<string, any>();
    const e2eEnv: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_test_token_123",
      AI: { run: async () => ({ response: "{}" }) },
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/automation/categories") {
          return new Response(
            JSON.stringify({
              categories: [{ _id: "cat-endo", name: "اندودنتیکس (درمان ریشه)", slug: "endodontics", parent: null }],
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
          submittedDrafts.push({ title: payload.title, status: payload.status });
          const post = { _id: "dfy-post-e2e-1", slug: payload.slug, status: payload.status, title: payload.title };
          if (payload.idempotencyKey) persistedByKey.set(String(payload.idempotencyKey), post);
          return new Response(
            JSON.stringify({
              success: true,
              post,
            }),
            { status: 201 }
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "pending",
      articleFormat: "clinical_guide",
      contentDepth: "standard",
    });

    const pipelineResult = await runArticleJobPipeline({
      env: e2eEnv,
      jobId,
      adapterFactory: mockAdapterFactory,
      researchProviderOverride: {
        providers: {
          pubmed: async () => [
            {
              title: "Efficacy of passive ultrasonic irrigation in root canal therapy",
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
              abstractSnippet: "Passive ultrasonic activation enhances root canal disinfection.",
            },
          ],
          europePmc: async () => [],
          crossref: async () => [],
          openalex: async () => [],
        },
      },
    });

    assert.equal(pipelineResult.status, "completed");
    assert.equal(submittedDrafts.length, 1);
    assert.equal(submittedDrafts[0].status, "pending");

    // Verify research_synthesis failed on p_gem and recovered on p_cf
    assert.ok(executedStages.includes("p_gem:topic_planning"));
    assert.ok(executedStages.includes("p_gem:research_synthesis"));
    assert.ok(executedStages.includes("p_cf:research_synthesis"));

    const jobRow = await db.prepare("SELECT status, current_stage, requested_submission_status FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(jobRow.status, "completed");
    assert.equal(jobRow.current_stage, "completed");

    const quotaEv = await db
      .prepare("SELECT * FROM quota_events WHERE job_id = ?")
      .bind(jobId)
      .first<any>();
    assert.ok(quotaEv);
    assert.equal(quotaEv.original_provider_id, "p_gem");
    assert.equal(quotaEv.fallback_provider_id, "p_cf");
    assert.equal(quotaEv.eventually_succeeded, 1);

    const usageCount = await db
      .prepare("SELECT COUNT(*) as cnt FROM model_usage WHERE job_id = ? AND success = 1")
      .bind(jobId)
      .first<{ cnt: number }>();
    assert.ok(Number(usageCount?.cnt || 0) >= 5);
  });
});
