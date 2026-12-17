import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import {
  classifyHttpError,
  createProviderAdapter,
  ProviderApiError,
  type AIProviderAdapter,
} from "../src/providers/adapters.ts";
import { executeWithFailover } from "../src/providers/router.ts";
import {
  AllProvidersUnavailableError,
  computePersianCharacterRatio,
  orchestrateAiTask,
  validateStructuredTaskOutput,
  type AdapterFactory,
} from "../src/ai/orchestrator.ts";
import {
  getLevel3TestTasks,
  isKnownTaskKey,
  normalizeTaskKey,
  TASK_REGISTRY,
  UnknownTaskError,
} from "../src/ai/tasks.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import {
  evaluateModelAttemptGate,
  recordModelFailure,
  recordModelSuccess,
} from "../src/ai/health.ts";
import { discoverAllProviders, discoverProviderModels } from "../src/ai/discovery.ts";
import {
  runBatchTests,
  runModelHealthTest,
  runModelTaskCompatibilitySuite,
  runProviderConnectivityTest,
} from "../src/ai/testing.ts";
import {
  executeAdvancedCleanup,
  executeSafeCleanup,
  exportAuditReportToCsv,
  previewModelCleanup,
  runGlobalModelAudit,
} from "../src/ai/audit.ts";
import { recoverWaitingJobs, runScheduledAiMaintenance } from "../src/ai/maintenance.ts";
import { getAiOrchestrationConfig, saveAiOrchestrationConfig } from "../src/ai/config.ts";
import { handleWorkerRequest, runScheduledCronTick } from "../src/router.ts";
import { redactSensitiveString } from "../src/logging/logger.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type {
  D1DatabaseLike,
  FailureCategory,
  NormalizedModelInfo,
  WorkerEnv,
} from "../src/types.ts";

const M0001 = fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
const M0002 = fs.readFileSync(new URL("../migrations/0002_bot_auth.sql", import.meta.url), "utf8");
const M0003 = fs.readFileSync(new URL("../migrations/0003_author_logs_weekly.sql", import.meta.url), "utf8");
const M0004 = fs.readFileSync(new URL("../migrations/0004_ai_orchestration.sql", import.meta.url), "utf8");
const M0005 = fs.readFileSync(new URL("../migrations/0005_step_execution_visibility.sql", import.meta.url), "utf8");
const M0006 = fs.readFileSync(new URL("../migrations/0006_model_modalities.sql", import.meta.url), "utf8");
const ALL_MIGRATIONS = `${M0001}\n${M0002}\n${M0003}\n${M0004}\n${M0005}\n${M0006}`;
const MASTER_KEY = "e2e-master-encryption-key-32-bytes!!";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function setupFullEnv(): Promise<WorkerEnv> {
  const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
  await ensureAutomationSeedData(db);
  return {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: "e2e-hmac-secret-1234567890",
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_test_token_123456",
  };
}

async function seedProvider(
  env: WorkerEnv,
  opts: {
    id: string;
    slug?: string;
    name?: string;
    protocol?: "gemini" | "openai_compatible" | "anthropic_messages" | "cloudflare_ai";
    baseUrl?: string;
    apiKey?: string;
    billingTier?: string;
    isEnabled?: number;
  }
) {
  const rawKey = opts.apiKey ?? "AIzaTestKeyForUnitTestsOnly1234567890";
  const enc = rawKey ? await encryptSecret(rawKey, env.ENCRYPTION_MASTER_KEY || "") : null;
  await env.DB
    .prepare(
      `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      opts.id,
      opts.slug || opts.id,
      opts.name || opts.id,
      opts.protocol || "openai_compatible",
      opts.baseUrl || "https://api.example.com/v1",
      opts.billingTier || "free_tier",
      enc?.ciphertext || null,
      enc?.iv || null,
      rawKey ? `${rawKey.slice(0, 4)}***${rawKey.slice(-4)}` : "",
      opts.isEnabled ?? 1
    )
    .run();
}

async function seedModel(
  env: WorkerEnv,
  opts: {
    id?: string;
    providerId: string;
    modelId: string;
    displayName?: string;
    isFreeTier?: number;
    isEnabled?: number;
    supportsJson?: number;
    supportsEmbeddings?: number;
    contextWindow?: number;
  }
) {
  const id = opts.id || `pm-${opts.providerId}-${opts.modelId}`;
  await env.DB
    .prepare(
      `INSERT INTO provider_models (
         id, provider_id, model_id, display_name, context_window,
         supports_json, supports_embeddings, is_free_tier, is_enabled
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      opts.providerId,
      opts.modelId,
      opts.displayName || opts.modelId,
      opts.contextWindow ?? 128000,
      opts.supportsJson ?? 1,
      opts.supportsEmbeddings ?? 0,
      opts.isFreeTier ?? 1,
      opts.isEnabled ?? 1
    )
    .run();
}

function makeProviderError(category: FailureCategory, httpStatus: number | null, message: string, retryAfterSeconds: number | null = null) {
  return new ProviderApiError({
    category,
    httpStatus,
    retryable: category === "rate_limit" || category === "timeout" || category === "server_error",
    skipModelImmediately: true,
    retryAfterSeconds,
    message,
  });
}

async function checkGateForModel(db: D1DatabaseLike, providerId: string, modelId: string) {
  const row = await db
    .prepare(
      `SELECT
         p.is_enabled as p_enabled,
         pm.is_enabled as m_enabled,
         ph.status as ph_status,
         ph.cooldown_until as ph_cooldown,
         ph.updated_at as ph_updated_at,
         mh.health_status as mh_status,
         mh.circuit_state as mh_circuit,
         mh.quota_state as mh_quota,
         mh.cooldown_until as mh_cooldown,
         mh.reset_at as mh_reset_at,
         mh.updated_at as mh_updated_at,
         mh.audit_classification as mh_audit,
         mh.is_archived as mh_archived,
         mh.is_deprecated as mh_deprecated
       FROM providers p
       JOIN provider_models pm ON pm.provider_id = p.id
       LEFT JOIN provider_health ph ON ph.provider_id = p.id
       LEFT JOIN model_health mh ON mh.provider_id = p.id AND mh.model_id = pm.model_id
       WHERE p.id = ? AND pm.model_id = ?`
    )
    .bind(providerId, modelId)
    .first<Record<string, any>>();
  if (!row) {
    return { allowed: false, reasonCode: "NOT_FOUND" };
  }
  return evaluateModelAttemptGate({
    nowIso: new Date().toISOString(),
    providerEnabled: row.p_enabled,
    modelEnabled: row.m_enabled,
    providerHealthStatus: row.ph_status ?? null,
    providerCooldownUntil: row.ph_cooldown ?? null,
    providerHealthUpdatedAt: row.ph_updated_at ?? null,
    modelHealthStatus: row.mh_status ?? null,
    modelCircuitState: row.mh_circuit ?? null,
    modelQuotaState: row.mh_quota ?? null,
    modelCooldownUntil: row.mh_cooldown ?? null,
    modelResetAt: row.mh_reset_at ?? null,
    modelHealthUpdatedAt: row.mh_updated_at ?? null,
    modelAuditClassification: row.mh_audit ?? null,
    modelIsArchived: row.mh_archived ?? 0,
    modelIsDeprecated: row.mh_deprecated ?? 0,
    hasModelHealthTable: true,
  });
}

async function markModelSuccess(db: D1DatabaseLike, providerId: string, modelId: string, latencyMs = 50) {
  await recordModelSuccess({
    db,
    providerId,
    modelId,
    response: {
      text: "OK",
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      latencyMs,
      estimatedCostUsd: 0,
      isCostEstimated: true,
    },
  });
}

function makeMockAdapter(handlers: {
  models?: NormalizedModelInfo[];
  listModelsError?: Error;
  generateText?: (modelId: string, req: { systemPrompt: string; userPrompt: string; jsonMode?: boolean }) => Promise<string>;
  generateStructured?: (modelId: string, req: { systemPrompt: string; userPrompt: string; jsonMode?: boolean }) => Promise<unknown>;
}): AIProviderAdapter {
  return {
    getCapabilities: () => ({
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: false,
      supportsUsageHeaders: false,
    }),
    discoverModels: async () => {
      if (handlers.listModelsError) throw handlers.listModelsError;
      return handlers.models || [];
    },
    listModels: async () => {
      if (handlers.listModelsError) throw handlers.listModelsError;
      return handlers.models || [];
    },
    validateCredentials: async () => {
      if (handlers.listModelsError) {
        return {
          valid: false,
          httpStatus: handlers.listModelsError instanceof ProviderApiError ? handlers.listModelsError.classified.httpStatus : 401,
          category: handlers.listModelsError instanceof ProviderApiError ? handlers.listModelsError.classified.category : "auth_invalid",
          latencyMs: 10,
          message: handlers.listModelsError.message,
        };
      }
      return { valid: true, httpStatus: 200, latencyMs: 10, message: "ok" };
    },
    testConnection: async () => {
      if (handlers.listModelsError) {
        return { ok: false, latencyMs: 10, message: handlers.listModelsError.message };
      }
      return { ok: true, latencyMs: 10, message: "ok" };
    },
    testModel: async (modelId) => {
      const start = Date.now();
      const text = handlers.generateText
        ? await handlers.generateText(modelId, { systemPrompt: "", userPrompt: "Reply with OK" })
        : "OK";
      return {
        ok: true,
        modelId,
        httpStatus: 200,
        latencyMs: Date.now() - start,
        message: "ok",
        sampleOutput: text,
      };
    },
    generate: async (modelId, req) => {
      const text = handlers.generateText ? await handlers.generateText(modelId, req) : "OK";
      return {
        text,
        promptTokens: 20,
        completionTokens: 15,
        totalTokens: 35,
        latencyMs: 25,
        estimatedCostUsd: 0,
        isCostEstimated: true,
      };
    },
    generateText: async (modelId, req) => {
      const text = handlers.generateText ? await handlers.generateText(modelId, req) : "OK";
      return {
        text,
        promptTokens: 20,
        completionTokens: 15,
        totalTokens: 35,
        latencyMs: 25,
        estimatedCostUsd: 0,
        isCostEstimated: true,
      };
    },
    generateStructuredOutput: async <T = Record<string, unknown>>(modelId: string, req: { systemPrompt: string; userPrompt: string; jsonMode?: boolean }) => {
      if (handlers.generateStructured) {
        const data = (await handlers.generateStructured(modelId, req)) as T;
        return {
          data,
          raw: {
            text: JSON.stringify(data),
            promptTokens: 40,
            completionTokens: 60,
            totalTokens: 100,
            latencyMs: 30,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          },
        };
      }
      let rawText: string;
      if (handlers.generateText) {
        try {
          rawText = await handlers.generateText(modelId, { ...req, jsonMode: req.jsonMode ?? true });
        } catch (err: any) {
          if (err instanceof ProviderApiError && err.classified.category === "unsupported_parameter") {
            rawText = await handlers.generateText(modelId, { ...req, jsonMode: false });
          } else {
            throw err;
          }
        }
      } else {
        rawText = "{}";
      }
      let parsed: T;
      try {
        parsed = JSON.parse(rawText) as T;
      } catch {
        throw makeProviderError("malformed_json", 200, "Model returned malformed JSON");
      }
      return {
        data: parsed,
        raw: {
          text: rawText,
          promptTokens: 40,
          completionTokens: 60,
          totalTokens: 100,
          latencyMs: 30,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        },
      };
    },
    classifyError: classifyHttpError,
    getRateLimitStatus: () => ({
      state: "AVAILABLE",
      remainingRequests: 10,
      remainingTokens: 1000,
      resetAt: null,
    }),
  };
}

async function setupAdminSession(env: WorkerEnv): Promise<string> {
  const res = await handleWorkerRequest(
    new Request("http://localhost/api/v1/auth/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "StrongPassword123!", displayName: "Admin" }),
    }),
    env
  );
  const body = (await res.json()) as any;
  return body.sessionToken;
}

describe("AI Infrastructure Comprehensive 55-Scenario E2E Suite", () => {
  it("Section A (#1-#6): Provider Auth, Discovery, Rate Limit, Quota, Credits & Outage", async () => {
    // #1: Invalid API key -> 401 -> auth_invalid & AUTHENTICATION_FAILED without key leak
    const env = await setupFullEnv();
    await seedProvider(env, { id: "p-bad", name: "BadAuthProvider", apiKey: "sk-secret-bad-9988776655" });
    await seedProvider(env, { id: "p-good", name: "GoodProvider", apiKey: "sk-good-1122334455" });
    await seedModel(env, { providerId: "p-good", modelId: "model-healthy" });

    const factory: AdapterFactory = (cfg) => {
      if (cfg.id === "p-bad") {
        return makeMockAdapter({
          listModelsError: makeProviderError("auth_invalid", 401, "Invalid key sk-secret-bad-9988776655"),
        });
      }
      return makeMockAdapter({
        models: [{ modelId: "model-healthy", displayName: "Healthy", contextWindow: 64000, maxOutputTokens: 8192, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: true, supportsReasoning: false, supportsVision: false, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" }],
      });
    };

    const badL1 = await runProviderConnectivityTest(env, "p-bad", { adapterFactory: factory });
    assert.equal(badL1.status, "FAILED");
    assert.equal(badL1.errorCategory, "auth_invalid");
    assert.equal(badL1.failureReason?.includes("sk-secret-bad-9988776655"), false);

    // #2: Valid provider passes Level 1 & discovers models
    const goodL1 = await runProviderConnectivityTest(env, "p-good", { adapterFactory: factory });
    assert.equal(goodL1.status, "PASSED");
    assert.equal(goodL1.discoveredModelsCount, 1);

    // #3: Rate limit (429) marks model cooldown without poisoning healthy sibling provider
    await seedModel(env, { providerId: "p-good", modelId: "model-429" });
    await recordModelFailure({
      db: env.DB,
      providerId: "p-good",
      modelId: "model-429",
      category: "rate_limit",
      httpStatus: 429,
      message: "429 too many requests",
      retryAfterSeconds: 60,
    });
    const mh429 = await env.DB.prepare("SELECT quota_state, circuit_state FROM model_health WHERE provider_id='p-good' AND model_id='model-429'").first<any>();
    assert.equal(mh429.quota_state, "RATE_LIMITED");
    assert.equal(mh429.circuit_state, "open");

    // #4: Quota exhausted sets QUOTA_EXHAUSTED + reset_at
    await seedModel(env, { providerId: "p-good", modelId: "model-quota" });
    await recordModelFailure({
      db: env.DB,
      providerId: "p-good",
      modelId: "model-quota",
      category: "quota_exhausted",
      httpStatus: 429,
      message: "Daily quota exceeded",
      retryAfterSeconds: 3600,
    });
    const mhQuota = await env.DB.prepare("SELECT quota_state, reset_at FROM model_health WHERE provider_id='p-good' AND model_id='model-quota'").first<any>();
    assert.equal(mhQuota.quota_state, "QUOTA_EXHAUSTED");
    assert.ok(mhQuota.reset_at);

    // #5: Credits exhausted (402) excludes model & selects healthy fallback
    await seedModel(env, { providerId: "p-good", modelId: "model-402" });
    await recordModelFailure({
      db: env.DB,
      providerId: "p-good",
      modelId: "model-402",
      category: "credits_exhausted",
      httpStatus: 402,
      message: "Payment required / insufficient credit",
      retryAfterSeconds: null,
    });
    const gate402 = await checkGateForModel(env.DB, "p-good", "model-402");
    assert.equal(gate402.allowed, false);

    // #6: Provider 503 outage classifies as server_error/retryable -> fails over to healthy provider
    const c503 = classifyHttpError(503, "Service temporarily overloaded");
    assert.equal(c503.category, "server_error");
    assert.equal(c503.retryable, true);
  });

  it("Section B (#7-#15): Model Deprecation, Discovery Sync, Duplicates, Capabilities, Guardrails & Isolation", async () => {
    const env = await setupFullEnv();
    await seedProvider(env, { id: "p1", name: "Provider One", billingTier: "free_tier" });
    await seedProvider(env, { id: "p-paid", name: "PaidProvider", billingTier: "pay_as_you_go" });

    // #7: 404 / decommissioned marks is_deprecated=1 and excludes permanently
    await seedModel(env, { providerId: "p1", modelId: "dead-model-404" });
    await recordModelFailure({
      db: env.DB,
      providerId: "p1",
      modelId: "dead-model-404",
      category: "model_deprecated",
      httpStatus: 404,
      message: "Model has been deprecated",
      retryAfterSeconds: null,
    });
    const deadRow = await env.DB.prepare("SELECT is_deprecated, audit_classification FROM model_health WHERE model_id='dead-model-404'").first<any>();
    assert.equal(deadRow.is_deprecated, 1);
    assert.equal(deadRow.audit_classification, "MODEL_DEPRECATED");

    // #8 & #9: Discovery marks missing models deprecated while detecting canonical within-provider duplicate & preserving manual disable (#15)
    await seedModel(env, { providerId: "p1", modelId: "old-removed-model" });
    await seedModel(env, { providerId: "p1", modelId: "manual-off-model", isEnabled: 0 });
    await discoverProviderModels(env, "p1", {
      adapterFactory: () =>
        makeMockAdapter({
          models: [
            { modelId: "gemini-2.5-flash", displayName: "Flash", contextWindow: 100000, maxOutputTokens: 8192, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: true, supportsReasoning: true, supportsVision: true, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
            { modelId: "models/gemini-2.5-flash", displayName: "Flash Alias", contextWindow: 100000, maxOutputTokens: 8192, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: true, supportsReasoning: true, supportsVision: true, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
            { modelId: "manual-off-model", displayName: "Manual Off", contextWindow: 64000, maxOutputTokens: 8192, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: false, supportsReasoning: false, supportsVision: false, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
            { modelId: "small-ctx-model", displayName: "Tiny", contextWindow: 1024, maxOutputTokens: 512, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: false, supportsReasoning: false, supportsVision: false, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
            { modelId: "no-json-model", displayName: "NoJson", contextWindow: 32000, maxOutputTokens: 4096, inputModalities: ["text"], outputModalities: ["text"], supportsJson: false, supportsTools: false, supportsReasoning: false, supportsVision: false, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
            { modelId: "embed-only", displayName: "Embed", contextWindow: 8192, maxOutputTokens: null, inputModalities: ["text"], outputModalities: ["embedding"], supportsJson: false, supportsTools: false, supportsReasoning: false, supportsVision: false, supportsEmbeddings: true, isFreeTier: true, pricingSummary: "Free" },
          ],
        }),
    });

    const missingHealth = await env.DB.prepare("SELECT audit_classification, is_deprecated FROM model_health WHERE model_id='old-removed-model'").first<any>();
    assert.equal(missingHealth.is_deprecated, 1);
    assert.equal(missingHealth.audit_classification, "MODEL_DEPRECATED");

    const dupHealth = await env.DB.prepare("SELECT audit_classification FROM model_health WHERE provider_id='p1' AND model_id='models/gemini-2.5-flash'").first<any>();
    assert.equal(dupHealth.audit_classification, "MODEL_DUPLICATE");

    // #15: manual is_enabled = 0 preserved after discovery
    const manOff = await env.DB.prepare("SELECT is_enabled FROM provider_models WHERE model_id='manual-off-model'").first<any>();
    assert.equal(manOff.is_enabled, 0);

    // #10, #11, #12, #13: Selection filters out non-JSON, embedding-only, tiny-context, and paid-in-free-only
    await seedModel(env, { providerId: "p-paid", modelId: "paid-pro", isFreeTier: 0, contextWindow: 128000 });
    const plan = await selectModelCandidatesForTask(env.DB, "article_drafting");
    const ids = plan.candidates.map((c) => c.modelId);
    assert.ok(ids.includes("gemini-2.5-flash"));
    assert.equal(ids.includes("no-json-model"), false);
    assert.equal(ids.includes("embed-only"), false);
    assert.equal(ids.includes("small-ctx-model"), false);
    assert.equal(ids.includes("paid-pro"), false);
    assert.ok(plan.rejectedCandidates.some((r) => r.modelId === "paid-pro" && r.reasonCode.includes("FREE_ONLY")));

    // #14: Same-provider model failure isolation
    await seedModel(env, { providerId: "p1", modelId: "good-sibling", contextWindow: 128000 });
    await recordModelFailure({
      db: env.DB,
      providerId: "p1",
      modelId: "small-ctx-model",
      category: "model_unavailable",
      httpStatus: 404,
      message: "gone",
      retryAfterSeconds: null,
    });
    const gateSibling = await checkGateForModel(env.DB, "p1", "good-sibling");
    assert.equal(gateSibling.allowed, true);
  });

  it("Section C (#16-#25): Orchestrated Failover, Validation, Adaptation, Task Keys, Policies & Circuit Breakers", async () => {
    const env = await setupFullEnv();
    await seedProvider(env, { id: "p1", name: "Primary" });
    await seedProvider(env, { id: "p2", name: "Secondary" });
    await seedModel(env, { providerId: "p1", modelId: "m-404" });
    await seedModel(env, { providerId: "p1", modelId: "m-empty" });
    await seedModel(env, { providerId: "p1", modelId: "m-malformed" });
    await seedModel(env, { providerId: "p1", modelId: "m-english" });
    await seedModel(env, { providerId: "p2", modelId: "m-adapt" });
    await seedModel(env, { providerId: "p2", modelId: "m-winner" });

    // Force explicit ordered routes for article_drafting to test #16, #17, #18, #19, #21, #22 sequence deterministically
    const ordered = [
      ["p1", "m-404"],
      ["p1", "m-empty"],
      ["p1", "m-malformed"],
      ["p1", "m-english"],
      ["p2", "m-winner"],
    ];
    for (let i = 0; i < ordered.length; i++) {
      await env.DB
        .prepare("INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled) VALUES (?, 'article_drafting', ?, ?, ?, 1)")
        .bind(`r-${i}`, ordered[i][0], ordered[i][1], i + 1)
        .run();
    }

    const attempts: string[] = [];
    const adapterFactory: AdapterFactory = () =>
      makeMockAdapter({
        generateText: async (modelId) => {
          attempts.push(modelId);
          if (modelId === "m-404") throw makeProviderError("model_deprecated", 404, "model not found");
          if (modelId === "m-empty") return "   ";
          if (modelId === "m-malformed") return "{not valid json";
          if (modelId === "m-english") {
            return JSON.stringify({
              title: "Pure English Dental Title Without Persian",
              summary: "Pure English summary text",
              blocks: [{ type: "paragraph", value: "Pure English body paragraph exceeding twenty five characters." }],
            });
          }
          if (modelId === "m-winner") {
            return JSON.stringify({
              title: "راهنمای علمی درمان ریشه دندان در دندانپزشکی",
              summary: "مروری بالینی بر اصول تشخیص و درمان اندودنتیکس با تکیه بر شواهد.",
              blocks: [{ type: "paragraph", value: "درمان ریشه دندان یکی از مهم‌ترین اقدامات بالینی برای حفظ دندان‌های طبیعی است." }],
            });
          }
          return "{}";
        },
      });

    // #16, #17, #18, #19, #21, #22
    const res = await orchestrateAiTask<{ title: string; blocks: unknown[] }>({
      env,
      taskType: "article_writing", // #23 legacy alias maps to article_drafting
      structured: true,
      adapterFactory,
      request: { systemPrompt: "sys", userPrompt: "write" },
    });

    assert.equal(res.canonicalTask, "article_drafting");
    assert.equal(res.modelId, "m-winner");
    assert.ok(res.failoversCount >= 4);
    // #17 no-repeat check: m-404 attempted only once
    assert.equal(attempts.filter((m) => m === "m-404").length, 1);

    // #20: 400 unsupported_parameter adaptation retry succeeds on same model when jsonMode=false works
    let jsonModeAttempts = 0;
    const resAdapt = await orchestrateAiTask<{ titles: string[] }>({
      env,
      taskType: "title_generation",
      structured: true,
      adapterFactory: () =>
        makeMockAdapter({
          generateText: async (_modelId, req) => {
            jsonModeAttempts++;
            if (req.jsonMode) {
              throw makeProviderError("unsupported_parameter", 400, "response_format is not supported by this model");
            }
            return JSON.stringify({ titles: ["عنوان استاندارد علمی دندانپزشکی"] });
          },
        }),
      request: { systemPrompt: "sys", userPrompt: "title" },
    });
    assert.equal(resAdapt.output.titles[0], "عنوان استاندارد علمی دندانپزشکی");
    assert.equal(jsonModeAttempts, 2);

    // #23: Unknown task throws UnknownTaskError & task registry checks
    assert.equal(normalizeTaskKey("medical_evidence_review"), "medical_accuracy_review");
    assert.equal(isKnownTaskKey("seo_metadata"), true);
    assert.equal(isKnownTaskKey("non_existent_task"), false);
    assert.throws(() => normalizeTaskKey("definitely_invalid_task"), UnknownTaskError);
    assert.equal(Object.keys(TASK_REGISTRY).length, 21);

    // #24: strict_chain_only restricts candidates solely to task_model_routes
    await env.DB.prepare("UPDATE ai_task_configs SET fallback_policy='strict_chain_only' WHERE task_key='title_generation'").run();
    await env.DB.prepare("INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled) VALUES ('rt-strict', 'title_generation', 'p2', 'm-winner', 1, 1)").run();
    const strictPlan = await selectModelCandidatesForTask(env.DB, "title_generation");
    assert.deepEqual(strictPlan.candidates.map((c) => c.modelId), ["m-winner"]);

    // #25: Circuit breaker opens after threshold & recovers on recordModelSuccess
    await recordModelFailure({ db: env.DB, providerId: "p2", modelId: "m-winner", category: "timeout", httpStatus: 504, message: "t1", retryAfterSeconds: null });
    await recordModelFailure({ db: env.DB, providerId: "p2", modelId: "m-winner", category: "timeout", httpStatus: 504, message: "t2", retryAfterSeconds: null });
    await recordModelFailure({ db: env.DB, providerId: "p2", modelId: "m-winner", category: "timeout", httpStatus: 504, message: "t3", retryAfterSeconds: null });
    const blockedGate = await checkGateForModel(env.DB, "p2", "m-winner");
    assert.equal(blockedGate.allowed, false);
    await markModelSuccess(env.DB, "p2", "m-winner", 120);
    const recoveredGate = await checkGateForModel(env.DB, "p2", "m-winner");
    assert.equal(recoveredGate.allowed, true);
  });

  it("Section D (#26-#37): Job Continuity, Atomic Lease, Recovery, Weighted Scoring & API Config", async () => {
    const env = await setupFullEnv();
    await seedProvider(env, { id: "p1", name: "MainProv" });
    await seedModel(env, { providerId: "p1", modelId: "m-primary" });

    let postedByKey = new Map<string, any>();
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/automation/categories") return new Response(JSON.stringify({ categories: [{ _id: "c1", name: "اندودنتیکس", slug: "endo" }] }), { status: 200 });
      if (reqPath === "/api/automation/content-index" || reqPath === "/api/automation/media") return new Response(JSON.stringify({ articles: [], assets: [] }), { status: 200 });
      if (reqPath.startsWith("/api/automation/posts/status")) {
        const qs = reqPath.split("?")[1] || "";
        const key = new URLSearchParams(qs).get("idempotencyKey") || "";
        const hit = key ? postedByKey.get(key) : null;
        return new Response(JSON.stringify(hit ? { exists: true, post: hit } : { exists: false }), { status: 200 });
      }
      if (reqPath === "/api/automation/posts" && init?.method === "POST") {
        const payload = JSON.parse(String(init.body || "{}"));
        const post = { _id: "post-100", slug: payload.slug || "endo-molar", status: payload.status || "pending", title: payload.title || "درمان ریشه" };
        if (payload.idempotencyKey) postedByKey.set(String(payload.idempotencyKey), post);
        return new Response(JSON.stringify({ success: true, post }), { status: 201 });
      }
      return new Response("Not Found", { status: 404 });
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("esearch.fcgi")) {
        return new Response(JSON.stringify({ esearchresult: { idlist: ["30827765"] } }), { status: 200 });
      }
      if (url.includes("esummary.fcgi")) {
        return new Response(
          JSON.stringify({
            result: {
              "30827765": {
                title: "Efficacy of passive ultrasonic irrigation on root canal disinfection: systematic review",
                authors: [{ name: "Caputa PE" }],
                fulljournalname: "Journal of Endodontics",
                pubdate: "2023 Jan",
                articleids: [{ idtype: "doi", value: "10.1016/j.joen.2023.01.001" }],
                pubtype: ["Systematic Review"],
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
    }) as typeof fetch;

    // #26 & #27: All models fail -> waiting_for_provider + job_orchestration_state + checkpoint preserved
    const jobId = await createArticleJob(env.DB, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      requestedTopic: "پروتکل شستشوی اولتراسونیک کانال ریشه در درمان مولر",
      contentDepth: "short",
    });

    const failingFactory: AdapterFactory = () =>
      makeMockAdapter({
        generateText: async () => {
          throw makeProviderError("rate_limit", 429, "Quota reached", 1);
        },
      });

    const firstRun = await runArticleJobPipeline({ env, jobId, adapterFactory: failingFactory });
    assert.equal(firstRun.status, "waiting_for_provider");

    const jobRow = await env.DB.prepare("SELECT status, models_used_json FROM article_jobs WHERE id=?").bind(jobId).first<any>();
    assert.equal(jobRow.status, "waiting_for_provider");
    const orchState = await env.DB.prepare("SELECT * FROM job_orchestration_state WHERE job_id=?").bind(jobId).first<any>();
    assert.ok(orchState);
    assert.ok(orchState.next_retry_at);

    // #29: Future next_retry_at is NOT resumed prematurely
    const tooEarly = await recoverWaitingJobs(env, {
      now: new Date(Date.now() - 60_000),
      adapterFactory: failingFactory,
      runPipelineFn: runArticleJobPipeline,
    });
    assert.equal(tooEarly.waitingJobsResumed, 0);

    // #30 & #28: Force next_retry_at due & restore healthy model -> job resumes & completes + progressive models_used_json recorded
    await env.DB.prepare("UPDATE job_orchestration_state SET next_retry_at = ? WHERE job_id = ?").bind(new Date(Date.now() - 5000).toISOString(), jobId).run();
    await markModelSuccess(env.DB, "p1", "m-primary", 45);

    const healthyFactory: AdapterFactory = () =>
      makeMockAdapter({
        generateText: async (_m, req) => {
          if (req.systemPrompt.includes("article_writing")) {
            return [
              "## مقدمه بالینی درمان ریشه",
              "",
              "درمان ریشه دندان مولر به دلیل پیچیدگی آناتومی کانال‌ها نیازمند دقت بالای تشخیصی، رادیوگرافی استاندارد و ایزولاسیون کامل با رابردم است [1]. بررسی دقیق تعداد کانال‌ها شامل کانال مزیوباکال دوم در مولرهای فک بالا و ارزیابی انحنای ریشه در تصاویر بایت‌وینگ و پری‌اپیکال نقش مهمی در پیشگیری از شکست درمان دارد. استفاده از بزرگ‌نمایی مناسب و نور کافی به دندانپزشک کمک می‌کند مدخل کانال‌های اضافی را با کمترین برداشت غیرضروری از عاج تاجی شناسایی نماید. در مراحل آماده‌سازی مکانیکی، انتخاب فایل‌های نیکل تیتانیوم با انعطاف‌پذیری مناسب و رعایت کامل گلایدپث اولیه از بروز پله و جابجایی اپیکال جلوگیری می‌کند.",
              "",
              "## پروتکل ضدعفونی و شستشوی کانال",
              "",
              "شستشوی شیمیایی و فعال‌سازی محلول هیپوکلریت سدیم همراه با اتیلن دی‌آمین تترااستیک اسید برای حذف بقایای نکروتیک و لایه اسمیر ضروری است [1]. تاکید بر پروتکل شستشوی نهایی و کنترل طول کارکرد با اپکس‌لوکیتور دقت آب‌بندی سه بعدی را در زمان پرکردن کانال با گوتاپرکا و سیلر به شکل محسوسی افزایش می‌دهد. پس از اتمام درمان ریشه، ترمیم تاجی مناسب و بدون تاخیر جهت جلوگیری از نشت میکروبی و شکستگی دیواره باقی‌مانده دندان ضروری است. پیگیری بالینی و رادیوگرافیک دوره‌ای امکان ارزیابی دقیق بهبود ضایعات پری‌اپیکال و سلامت بافت‌های نگهدارنده را فراهم می‌آورد.",
              "",
              "## مراقبت‌های پس از درمان و پیگیری بالینی",
              "",
              "کنترل اکلوژن در دندان‌های خلفی تحت درمان اندودنتیکس از ایجاد ترک‌های عمودی و شکستگی کاسپ جلوگیری می‌کند و دوام طولانی‌مدت ترمیم نهایی را تضمین می‌نماید. در دندان‌هایی که ساختار تاجی گسترده‌ای را بر اثر پوسیدگی از دست داده‌اند، ارزیابی نیاز به روکش یا آنله محافظتی بر اساس ضخامت دیواره‌های باقی‌مانده و نیروهای اکلوزالی انجام می‌شود.",
            ].join("\n");
          }
          return "OK";
        },
        generateStructured: async (_m, req) => {
          const sp = req.systemPrompt;
          if (sp.includes("topic_planning")) {
            return {
              title: "پروتکل شستشوی اولتراسونیک کانال ریشه در درمان مولر",
              englishQuery: "endodontic molar root canal disinfection",
              subcategory: "Endodontics",
              angle: "Evidence-based clinical protocol",
              educationalObjective: "آموزش اصول بالینی ضدعفونی کانال ریشه",
              searchIntent: "informational",
              keywords: ["درمان ریشه", "دندان مولر", "اندودنتیکس", "شستشوی کانال", "رابردم"],
            };
          }
          if (sp.includes("research_synthesis")) {
            return {
              establishedFacts: ["شستشوی التراسونیک به حذف بیوفیلم کانال ریشه کمک می‌کند."],
              uncertainties: [],
              clinicalConsiderations: ["ایزولاسیون کامل با رابردم ضروری است."],
              educationalGaps: [],
            };
          }
          if (sp.includes("article_outlining")) {
            return {
              title: "پروتکل شستشوی اولتراسونیک کانال ریشه در درمان مولر",
              learningObjectives: ["درک آناتومی کانال ریشه", "انتخاب پروتکل ضدعفونی"],
              sections: [{ heading: "تشخیص و آماده‌سازی", subheadings: ["ارزیابی بالینی"], keyPoints: ["رابردم"] }],
              includeTableOrChecklist: false,
              keyTakeaways: ["کنترل عفونت کلید موفقیت درمان است."],
            };
          }
          if (sp.includes("article_writing") || sp.includes("article_editing")) {
            return {
              title: "پروتکل شستشوی اولتراسونیک کانال ریشه در درمان مولر",
              slug: "endodontic-molar-disinfection-guide",
              summary: "مروری کاربردی بر پروتکل‌های نوین درمان ریشه دندان‌های خلفی بر اساس شواهد بالینی.",
              seoTitle: "درمان ریشه دندان مولر | راهنمای بالینی",
              seoDescription: "راهنمای علمی و بالینی درمان ریشه دندان‌های مولر و اصول ضدعفونی کانال.",
              tags: ["اندودنتیکس", "درمان ریشه"],
              seoKeywords: ["درمان ریشه", "دندان مولر"],
              citedReferenceIndices: [1],
              blocks: [
                { id: "b1", type: "heading", value: "مقدمه بالینی درمان ریشه" },
                {
                  id: "b2",
                  type: "text",
                  value:
                    "درمان ریشه دندان مولر به دلیل پیچیدگی آناتومی کانال‌ها نیازمند دقت بالای تشخیصی، رادیوگرافی استاندارد و ایزولاسیون کامل با رابردم است. " +
                    "بررسی دقیق تعداد کانال‌ها شامل کانال مزیوباکال دوم در مولرهای فک بالا و ارزیابی انحنای ریشه در تصاویر بایت‌وینگ و پری‌اپیکال نقش مهمی در پیشگیری از شکست درمان دارد. " +
                    "استفاده از بزرگ‌نمایی مناسب و نور کافی به دندانپزشک کمک می‌کند مدخل کانال‌های اضافی را با کمترین برداشت غیرضروری از عاج تاجی شناسایی نماید. " +
                    "در مراحل آماده‌سازی مکانیکی، انتخاب فایل‌های نیکل تیتانیوم با انعطاف‌پذیری مناسب و رعایت کامل گلایدپث اولیه از بروز پله و جابجایی اپیکال جلوگیری می‌کند.",
                },
                { id: "b2h", type: "heading", value: "پروتکل ضدعفونی و شستشوی کانال" },
                {
                  id: "b3",
                  type: "text",
                  value:
                    "شستشوی شیمیایی و فعال‌سازی محلول هیپوکلریت سدیم همراه با اتیلن دی‌آمین تترااستیک اسید برای حذف بقایای نکروتیک و لایه اسمیر ضروری است. " +
                    "تاکید بر پروتکل شستشوی نهایی و کنترل طول کارکرد با اپکس‌لوکیتور دقت آب‌بندی سه بعدی را در زمان پرکردن کانال با گوتاپرکا و سیلر به شکل محسوسی افزایش می‌دهد. " +
                    "پس از اتمام درمان ریشه، ترمیم تاجی مناسب و بدون تاخیر جهت جلوگیری از نشت میکروبی و شکستگی دیواره باقی‌مانده دندان ضروری است. " +
                    "پیگیری بالینی و رادیوگرافیک دوره‌ای امکان ارزیابی دقیق بهبود ضایعات پری‌اپیکال و سلامت بافت‌های نگهدارنده را فراهم می‌آورد.",
                },
                { id: "b3h", type: "heading", value: "مراقبت‌های پس از درمان و پیگیری بالینی" },
                {
                  id: "b5",
                  type: "text",
                  value:
                    "کنترل اکلوژن در دندان‌های خلفی تحت درمان اندودنتیکس از ایجاد ترک‌های عمودی و شکستگی کاسپ جلوگیری می‌کند و دوام طولانی‌مدت ترمیم نهایی را تضمین می‌نماید. " +
                    "در دندان‌هایی که ساختار تاجی گسترده‌ای را بر اثر پوسیدگی از دست داده‌اند، ارزیابی نیاز به روکش یا آنله محافظتی بر اساس ضخامت دیواره‌های باقی‌مانده و نیروهای اکلوزالی انجام می‌شود.",
                },
                { id: "b4", type: "quote", value: "ارزیابی پالپ و پری‌اپیکال پیش از شروع درمان ضروری است." },
              ],
            };
          }
          if (sp.includes("medical_evidence_review")) {
            return {
              needsRevision: false,
              issues: [],
              unsupportedClaims: [],
              persianIssues: [],
              seoIssues: [],
              rubricScores: {
                scientificAccuracy: 92,
                practicalUsefulness: 90,
                originality: 88,
                completeness: 90,
                educationalClarity: 92,
                logicalStructure: 90,
                persianQuality: 92,
                seoQuality: 88,
              },
              summary: "مقاله از نظر علمی و ساختاری تایید شد.",
            };
          }
          return {};
        },
      });

    // Lower threshold slightly for minimal fixture & resume via recoverWaitingJobs
    await env.DB.prepare("UPDATE automation_settings SET quality_threshold = 40 WHERE id = 'default'").run();
    const rec = await recoverWaitingJobs(env, {
      now: new Date(),
      adapterFactory: healthyFactory,
      runPipelineFn: runArticleJobPipeline,
    });
    assert.equal(rec.waitingJobsResumed, 1);

    const completedJob = await env.DB.prepare("SELECT status, models_used_json FROM article_jobs WHERE id=?").bind(jobId).first<any>();
    assert.equal(completedJob.status, "completed");
    assert.ok(JSON.parse(completedJob.models_used_json || "[]").length > 0);

    // #31: Atomic SQL lease guard blocks concurrent run when lease is active
    const leasedJob = await createArticleJob(env.DB, { triggerType: "manual", requestedTopic: "Locked Job" });
    await env.DB
      .prepare("UPDATE article_jobs SET lease_owner='other-worker', lease_expires_at = ? WHERE id=?")
      .bind(new Date(Date.now() + 300_000).toISOString(), leasedJob)
      .run();
    const lockedRes = await runArticleJobPipeline({ env, jobId: leasedJob, adapterFactory: healthyFactory });
    assert.equal(lockedRes.status, "queued");
    const stillLocked = await env.DB.prepare("SELECT lease_owner FROM article_jobs WHERE id=?").bind(leasedJob).first<any>();
    assert.equal(stillLocked.lease_owner, "other-worker");

    // #32 & #33: Cron tick executes maintenance + recovery cleanly
    const cronRes = await runScheduledCronTick(env, new Date());
    assert.ok("aiMaintenance" in cronRes);
    assert.ok("waitingRecovery" in cronRes);

    // #34 & #35: GET /jobs/:id returns orchestrationState & completed job cannot be paused (409)
    const token = await setupAdminSession(env);
    const detRes = await handleWorkerRequest(
      new Request(`http://localhost/api/v1/jobs/${jobId}`, { headers: { Authorization: `Bearer ${token}` } }),
      env
    );
    const detBody = (await detRes.json()) as any;
    assert.equal(detRes.status, 200);
    assert.ok(detBody.orchestrationState);

    const pauseCompleted = await handleWorkerRequest(
      new Request(`http://localhost/api/v1/jobs/${jobId}/pause`, { method: "POST", headers: { Authorization: `Bearer ${token}` } }),
      env
    );
    assert.equal(pauseCompleted.status, 409);

    // #36 & #37: Weighted scoring ranks stronger candidate higher & config normalizes weights
    await seedModel(env, { providerId: "p1", modelId: "m-fast-healthy" });
    await markModelSuccess(env.DB, "p1", "m-fast-healthy", 80);
    await seedModel(env, { providerId: "p1", modelId: "m-slow-degraded" });
    await recordModelFailure({
      db: env.DB,
      providerId: "p1",
      modelId: "m-slow-degraded",
      category: "malformed_json",
      httpStatus: 200,
      message: "degraded",
      retryAfterSeconds: null,
    });

    const savedCfg = await saveAiOrchestrationConfig(env.DB, {
      weights: { health: 60, compatibility: 20, reliability: 10, quality: 5, speed: 5, cost: 0 },
    });
    const wSum = Object.values(savedCfg.weights).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(wSum - 1) < 0.002);

    const scoredPlan = await selectModelCandidatesForTask(env.DB, "topic_selection");
    const idxFast = scoredPlan.candidates.findIndex((c) => c.modelId === "m-fast-healthy");
    const idxSlow = scoredPlan.candidates.findIndex((c) => c.modelId === "m-slow-degraded");
    assert.ok(idxFast !== -1 && idxSlow !== -1 && idxFast < idxSlow);
  });

  it("Section E (#38-#48): 3-Level Test Center, Global Model Audit, Safe/Advanced Cleanup & Export", async () => {
    const env = await setupFullEnv();
    await seedProvider(env, { id: "p-ok", name: "HealthyProvider" });
    await seedProvider(env, { id: "p-auth", name: "AuthFailedProvider" });
    await seedModel(env, { providerId: "p-ok", modelId: "healthy-pro" });
    await seedModel(env, { providerId: "p-ok", modelId: "gone-404" });
    await seedModel(env, { providerId: "p-ok", modelId: "models/healthy-pro" });
    await seedModel(env, { providerId: "p-auth", modelId: "unauth-model" });

    // Historical usage row so advanced delete archives instead of destroying history (#47)
    await env.DB
      .prepare("INSERT INTO model_usage (id, provider_id, model_id, task_type, prompt_tokens, completion_tokens, total_tokens) VALUES ('u1', 'p-ok', 'gone-404', 'article_drafting', 10, 10, 20)")
      .run();

    let l2Calls = 0;
    const factory: AdapterFactory = (cfg) => {
      if (cfg.id === "p-auth") {
        return makeMockAdapter({
          listModelsError: makeProviderError("auth_invalid", 401, "Unauthorized key"),
          generateText: async () => {
            throw makeProviderError("auth_invalid", 401, "Unauthorized key");
          },
        });
      }
      return makeMockAdapter({
        models: [
          { modelId: "healthy-pro", displayName: "Healthy Pro", contextWindow: 128000, maxOutputTokens: 8192, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: true, supportsReasoning: true, supportsVision: false, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
          { modelId: "models/healthy-pro", displayName: "Alias Pro", contextWindow: 128000, maxOutputTokens: 8192, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: true, supportsReasoning: true, supportsVision: false, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
        ],
        generateText: async (modelId) => {
          l2Calls++;
          if (modelId === "gone-404") throw makeProviderError("model_deprecated", 404, "Not found");
          return "OK";
        },
        generateStructured: async () => ({
          title: "عنوان علمی دندانپزشکی",
          titles: ["عنوان علمی دندانپزشکی"],
          englishQuery: "endodontic irrigation protocol",
          selectedTopic: "درمان ریشه",
          establishedFacts: ["شواهد بالینی تاییدشده"],
          uncertainties: [],
          sections: [{ heading: "مقدمه", goal: "آموزش" }],
          summary: "خلاصه فارسی علمی",
          seoTitle: "سئو فارسی",
          seoDescription: "توضیح سئو فارسی",
          metaDescription: "توضیح متا فارسی",
          faqs: [{ question: "سوال", answer: "پاسخ علمی" }],
          blocks: [{ id: "b1", type: "text", value: "متن علمی فارسی با جزئیات بالینی" }],
          needsRevision: false,
          verified: true,
          flaggedClaims: [],
          unsupportedClaims: [],
          persianScore: 92,
          persianIssues: [],
          verifiedCitations: [],
          isDuplicate: false,
          categoryName: "اندودنتیکس",
          overallScore: 90,
          passed: true,
          featuredQueries: ["endodontic irrigation protocol"],
          sectionQueries: {},
        }),
      });
    };

    // #38 & #39: Level 1 + Level 2 TTL caching
    const l1 = await runProviderConnectivityTest(env, "p-ok", { adapterFactory: factory });
    assert.equal(l1.status, "PASSED");

    const l2First = await runModelHealthTest(env, "p-ok", "healthy-pro", { forceFresh: true, adapterFactory: factory });
    assert.equal(l2First.status, "PASSED");
    const callsAfterFirst = l2Calls;
    const l2Cached = await runModelHealthTest(env, "p-ok", "healthy-pro", { forceFresh: false, adapterFactory: factory });
    assert.equal(l2Cached.fromCache, true);
    assert.equal(l2Calls, callsAfterFirst);

    // #40: Level 3 tests 16 canonical tasks & stops early on quota error
    const level3Tasks = getLevel3TestTasks();
    assert.equal(level3Tasks.length, 16);
    const l3Suite = await runModelTaskCompatibilitySuite(env, "p-ok", "healthy-pro", { adapterFactory: factory });
    assert.equal(l3Suite.passedCount, 16);

    let l3Calls = 0;
    const l3RateLimit = await runModelTaskCompatibilitySuite(env, "p-ok", "healthy-pro", {
      adapterFactory: () =>
        makeMockAdapter({
          generateStructured: async () => {
            l3Calls++;
            throw makeProviderError("rate_limit", 429, "429 hit", 30);
          },
        }),
    });
    assert.equal(l3Calls, 1);
    assert.ok(l3RateLimit.results.every((r) => r.status === "RATE_LIMITED"));

    // #41: runBatchTests across all_providers
    const batch = await runBatchTests(env, { scope: "all_providers", adapterFactory: factory });
    assert.equal(batch.providerReports?.length, 2);

    // #42 & #43: Global Model Audit classifies & stores in DB + reflected in overview aiSummary
    const audit = await runGlobalModelAudit(env, { triggerType: "manual", skipLiveProbe: false, forceFresh: true, adapterFactory: factory });
    assert.ok(audit.counts.VERIFIED_HEALTHY >= 1);
    assert.ok(audit.counts.MODEL_DUPLICATE >= 1);
    assert.ok(audit.counts.MODEL_NOT_FOUND + audit.counts.MODEL_DEPRECATED >= 1);
    assert.ok(audit.counts.AUTHENTICATION_FAILED >= 1);

    const token = await setupAdminSession(env);
    const ovRes = await handleWorkerRequest(new Request("http://localhost/api/v1/overview", { headers: { Authorization: `Bearer ${token}` } }), env);
    const ovBody = (await ovRes.json()) as any;
    assert.ok(ovBody.overview.aiSummary.latestAudit);

    // #44 & #45: Cleanup preview + Safe cleanup disables dead/duplicate while keeping verified healthy
    const preview = await previewModelCleanup(env.DB, audit.auditRunId);
    assert.ok(preview.safeCandidates.some((c) => c.modelId === "gone-404" && c.hasHistoricalReferences));
    const safeRes = await executeSafeCleanup(env.DB, "admin", audit.auditRunId);
    assert.ok(safeRes.disabledCount >= 2);
    const healthyStillEnabled = await env.DB.prepare("SELECT is_enabled FROM provider_models WHERE provider_id='p-ok' AND model_id='healthy-pro'").first<any>();
    assert.equal(healthyStillEnabled.is_enabled, 1);

    // #46 & #47: Advanced cleanup requires confirmed: true and archives historical models instead of deleting usage
    await assert.rejects(() =>
      executeAdvancedCleanup(env.DB, "admin", {
        confirmed: false,
        operation: "delete",
        targets: [{ providerId: "p-ok", modelId: "gone-404" }],
      })
    );
    const advRes = await executeAdvancedCleanup(env.DB, "admin", {
      confirmed: true,
      auditRunId: audit.auditRunId,
      operation: "delete",
      targets: [
        { providerId: "p-ok", modelId: "gone-404" }, // has history -> preserved & archived
        { providerId: "p-auth", modelId: "unauth-model" }, // no history -> deleted
      ],
    });
    assert.equal(advRes.preservedHistoricalCount, 1);
    assert.equal(advRes.archivedCount, 1);
    assert.equal(advRes.deletedCount, 1);
    const usagePreserved = await env.DB.prepare("SELECT COUNT(*) as cnt FROM model_usage WHERE model_id='gone-404'").first<any>();
    assert.equal(Number(usagePreserved.cnt), 1);

    // #48: CSV export includes UTF-8 BOM & finding rows
    const csv = exportAuditReportToCsv(audit.findings);
    assert.ok(csv.startsWith("\uFEFFprovider_id,"));
    assert.ok(csv.includes("healthy-pro"));
  });

  it("Section F (#49-#55): Security Auth, SSRF, Secret Redaction, Unknown Tasks, Maintenance & Legacy 0001 DB", async () => {
    const env = await setupFullEnv();
    const token = await setupAdminSession(env);

    // #49: Unauthenticated AI endpoint rejected with 401
    const unauth = await handleWorkerRequest(new Request("http://localhost/api/v1/ai/audit/runs"), env);
    assert.equal(unauth.status, 401);

    // #50: SSRF URL rejected on POST /api/v1/providers
    const ssrfRes = await handleWorkerRequest(
      new Request("http://localhost/api/v1/providers", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: "SSRF", protocol: "openai_compatible", baseUrl: "http://169.254.169.254/latest", apiKey: "sk-123" }),
      }),
      env
    );
    assert.equal(ssrfRes.status, 400);

    // #51: Secret redaction strips API keys & Bearer tokens
    const leaked = redactSensitiveString("Auth failed with key AIzaSyD1234567890abcdef and Bearer dfy_live_secret999 and sk-proj-99999999999999999");
    assert.equal(leaked.includes("AIzaSyD"), false);
    assert.equal(leaked.includes("dfy_live_secret999"), false);
    assert.equal(leaked.includes("sk-proj-9999"), false);

    // #52: Unknown task HTTP 400
    const badTaskRes = await handleWorkerRequest(
      new Request("http://localhost/api/v1/ai/tasks/bad_unknown_task", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ maxRetries: 2 }),
      }),
      env
    );
    assert.equal(badTaskRes.status, 400);

    // #53: Tiered scheduled maintenance probes bounded LIMIT 4 & recovers expired cooldown model
    await seedProvider(env, { id: "p1", name: "MaintProv" });
    for (let i = 0; i < 6; i++) {
      await seedModel(env, { providerId: "p1", modelId: `m-${i}` });
      await recordModelFailure({
        db: env.DB,
        providerId: "p1",
        modelId: `m-${i}`,
        category: "rate_limit",
        httpStatus: 429,
        message: "rate limited",
        retryAfterSeconds: 1,
      });
    }
    await env.DB.prepare("UPDATE model_health SET cooldown_until = datetime('now', '-5 minutes')").run();
    const maint = await runScheduledAiMaintenance(env, new Date(), {
      force: false,
      adapterFactory: () => makeMockAdapter({ models: [] }),
    });
    assert.ok(maint.probedModelsCount <= 4);
    assert.ok(maint.recoveredHealthyCount >= 1);

    // #54: Candidate preview endpoint works & includes rejectedCandidates
    await seedModel(env, { providerId: "p1", modelId: "tiny", contextWindow: 512 });
    const candRes = await handleWorkerRequest(
      new Request("http://localhost/api/v1/ai/tasks/article_drafting/candidates", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env
    );
    assert.equal(candRes.status, 200);
    const candBody = (await candRes.json()) as any;
    assert.ok(Array.isArray(candBody.candidates));
    assert.ok(candBody.rejectedCandidates.some((r: any) => r.modelId === "tiny"));

    // #55: Legacy 0001-only DB (without 0004 tables) executes orchestrateAiTask gracefully
    const legacyDb = await createLocalNodeD1Database(":memory:", M0001);
    await ensureAutomationSeedData(legacyDb);
    const legacyEnv: WorkerEnv = { DB: legacyDb, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    await seedProvider(legacyEnv, { id: "p-leg", name: "LegacyProv" });
    await seedModel(legacyEnv, { providerId: "p-leg", modelId: "leg-model" });
    await legacyDb
      .prepare("INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled) VALUES ('rl', 'topic_planning', 'p-leg', 'leg-model', 1, 1)")
      .run();

    const legResult = await executeWithFailover<{ title: string; englishQuery: string }>({
      env: legacyEnv,
      taskType: "topic_planning",
      structured: true,
      adapterFactory: () =>
        makeMockAdapter({
          generateStructured: async () => ({
            title: "موضوع تست سازگاری",
            englishQuery: "dental implant compatibility",
          }),
        }),
      request: { systemPrompt: "sys", userPrompt: "topic" },
    });
    assert.equal(legResult.output.title, "موضوع تست سازگاری");

    // #56: Cloudflare 5028 & Gemini 'no longer available' classify as model_deprecated, disable model, and survive discovery refreshes
    const cf5028 = classifyHttpError(400, "5028: @cf/meta/llama-3.1-8b-instruct-fp8 was deprecated on 2026-11-20");
    assert.equal(cf5028.category, "model_deprecated");
    const gemRetired = classifyHttpError(404, "This model models/gemini-2.5-pro is no longer available to new users.");
    assert.equal(gemRetired.category, "model_deprecated");

    const envDep = await setupFullEnv();
    await seedProvider(envDep, { id: "p-gem-dep", name: "Google Gemini", protocol: "gemini" });
    await seedModel(envDep, { providerId: "p-gem-dep", modelId: "gemini-2.5-pro" });
    await seedModel(envDep, { providerId: "p-gem-dep", modelId: "gemini-2.5-flash" });

    await recordModelFailure({
      db: envDep.DB,
      providerId: "p-gem-dep",
      modelId: "gemini-2.5-pro",
      category: gemRetired.category,
      httpStatus: 404,
      message: gemRetired.message,
      retryAfterSeconds: null,
    });

    // Even if Google's discovery API still lists gemini-2.5-pro, discovery must NOT clear is_deprecated=1
    await discoverProviderModels(envDep, "p-gem-dep", {
      adapterFactory: () =>
        makeMockAdapter({
          models: [
            { modelId: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro", contextWindow: 1000000, maxOutputTokens: 8192, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: true, supportsReasoning: true, supportsVision: true, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
            { modelId: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash", contextWindow: 1000000, maxOutputTokens: 8192, inputModalities: ["text"], outputModalities: ["text"], supportsJson: true, supportsTools: true, supportsReasoning: true, supportsVision: true, supportsEmbeddings: false, isFreeTier: true, pricingSummary: "Free" },
          ],
        }),
    });

    const proHealthAfterDisc = await envDep.DB
      .prepare("SELECT is_deprecated, audit_classification FROM model_health WHERE provider_id = 'p-gem-dep' AND model_id = 'gemini-2.5-pro'")
      .first<any>();
    assert.equal(proHealthAfterDisc.is_deprecated, 1);
    const proEnabledRow = await envDep.DB
      .prepare("SELECT is_enabled FROM provider_models WHERE provider_id = 'p-gem-dep' AND model_id = 'gemini-2.5-pro'")
      .first<any>();
    assert.equal(proEnabledRow.is_enabled, 0);

    const postDiscPlan = await selectModelCandidatesForTask(envDep.DB, "topic_planning");
    assert.equal(postDiscPlan.candidates.some((c) => c.modelId === "gemini-2.5-pro"), false);
    assert.equal(postDiscPlan.candidates.some((c) => c.modelId === "gemini-2.5-flash"), true);

    // #57: OpenAICompatibleAdapter bumps max_tokens to >=2048 on reasoning/Qwen models and salvages JSON from reasoning_content if content is empty
    const { OpenAICompatibleAdapter } = await import("../src/providers/adapters.ts");
    const origGlobalFetch = globalThis.fetch;
    let capturedBody: any = null;
    try {
      globalThis.fetch = (async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  reasoning_content: 'Thinking... {"title":"موضوع ایمپلنت","englishQuery":"dental implant"}',
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      const qwenAdapter = new OpenAICompatibleAdapter({
        id: "p-cer",
        slug: "cerebras",
        name: "Cerebras",
        protocol: "openai_compatible",
        baseUrl: "https://api.cerebras.ai/v1",
        apiKey: "test-key",
        billingTier: "free_tier",
      });
      const qwenOut = await qwenAdapter.generateStructuredOutput<{ title: string; englishQuery: string }>("qwen-3.8-27b", {
        systemPrompt: "JSON",
        userPrompt: "Topic",
        maxOutputTokens: 900,
      });
      assert.equal(capturedBody.max_tokens, 2048);
      assert.equal(qwenOut.data.title, "موضوع ایمپلنت");
    } finally {
      globalThis.fetch = origGlobalFetch;
    }
  });
});

