import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { discoverProviderModels } from "../src/ai/discovery.ts";
import {
  AllProvidersUnavailableError,
  orchestrateAiTask,
  type AdapterFactory,
} from "../src/ai/orchestrator.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import { addProviderKey } from "../src/ai/keyPool.ts";
import {
  classifyHttpError,
  createProviderAdapter,
  ProviderApiError,
  type AIProviderAdapter,
} from "../src/providers/adapters.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { encryptSecret, signHmacRequest } from "../src/security/crypto.ts";
import type { FailureCategory, NormalizedModelInfo, WorkerEnv } from "../src/types.ts";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ALL_MIGRATIONS = fs
  .readdirSync(MIGRATIONS_DIR.pathname)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => fs.readFileSync(path.join(MIGRATIONS_DIR.pathname, f), "utf8"))
  .join("\n");

const MASTER_KEY = "multi-key-master-encryption-key-32!!";
const HMAC_SECRET = "multi-key-hmac-secret-1234567890";

async function setupEnv(): Promise<WorkerEnv> {
  const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
  await ensureAutomationSeedData(db);
  return {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_test_token_123456",
  };
}

async function signedApiCall(
  env: WorkerEnv,
  method: string,
  reqPath: string,
  bodyObj?: unknown,
  adapterFactory?: AdapterFactory
): Promise<{ status: number; json: any; rawText: string }> {
  const bodyStr = bodyObj !== undefined ? JSON.stringify(bodyObj) : "";
  const urlPath = reqPath.split("?")[0];
  const signed = await signHmacRequest({
    secret: HMAC_SECRET,
    method,
    path: urlPath,
    body: bodyStr,
  });
  const req = new Request(`https://worker.local${reqPath}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-dentalfy-timestamp": signed.timestamp,
      "x-dentalfy-nonce": signed.nonce,
      "x-dentalfy-signature": signed.signature,
    },
    body: method === "GET" || method === "DELETE" ? undefined : bodyStr,
  });
  const res = await handleWorkerRequest(req, env, adapterFactory ? { adapterFactory } : undefined);
  const rawText = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    json = null;
  }
  return { status: res.status, json, rawText };
}

function makeProviderError(
  category: FailureCategory,
  httpStatus: number | null,
  message: string,
  retryAfterSeconds: number | null = null,
  quotaScope: "model" | "provider" | "unknown" = "model"
) {
  return new ProviderApiError({
    category,
    httpStatus,
    retryable: category === "rate_limit" || category === "timeout" || category === "server_error",
    skipModelImmediately: true,
    retryAfterSeconds,
    quotaScope,
    message,
  });
}

function makeKeyAwareMockAdapter(handlers: {
  onValidate?: (apiKey: string) => Promise<{
    valid: boolean;
    httpStatus: number | null;
    category?: FailureCategory;
    latencyMs: number;
    message: string;
  }>;
  onDiscover?: (apiKey: string) => Promise<NormalizedModelInfo[]>;
  onGenerateText?: (apiKey: string, modelId: string, req: { systemPrompt: string; userPrompt: string }) => Promise<string>;
  onGenerateStructured?: (
    apiKey: string,
    modelId: string,
    req: { systemPrompt: string; userPrompt: string }
  ) => Promise<unknown>;
}): AdapterFactory {
  return (cfg) => {
    const adapter: AIProviderAdapter = {
      getCapabilities: () => ({
        supportsModelDiscovery: true,
        supportsJsonMode: true,
        supportsEmbeddings: false,
        supportsUsageHeaders: false,
      }),
      discoverModels: async () => {
        if (handlers.onDiscover) return handlers.onDiscover(cfg.apiKey);
        return [
          {
            modelId: "gemini-2.5-flash",
            displayName: "Gemini 2.5 Flash",
            contextWindow: 1000000,
            maxOutputTokens: 8192,
            inputModalities: ["text"],
            outputModalities: ["text"],
            supportsJson: true,
            supportsTools: true,
            supportsReasoning: false,
            supportsVision: true,
            supportsEmbeddings: false,
            supportsTextOutput: true,
            supportsAudioOutput: false,
            supportsImageOutput: false,
            modelPurpose: "general_text",
            isFreeTier: true,
            pricingSummary: "Free tier",
          },
        ];
      },
      listModels: async () => {
        if (handlers.onDiscover) return handlers.onDiscover(cfg.apiKey);
        return [];
      },
      validateCredentials: async () => {
        if (handlers.onValidate) return handlers.onValidate(cfg.apiKey);
        return {
          valid: true,
          httpStatus: 200,
          latencyMs: 12,
          message: "OK",
        };
      },
      testConnection: async () => {
        if (handlers.onValidate) {
          const v = await handlers.onValidate(cfg.apiKey);
          return {
            ok: v.valid,
            latencyMs: v.latencyMs,
            message: v.message,
            category: v.category ?? undefined,
            httpStatus: v.httpStatus,
          };
        }
        return {
          ok: true,
          latencyMs: 12,
          message: "OK",
          httpStatus: 200,
        };
      },
      testModel: async (modelId) => {
        if (handlers.onGenerateText) {
          const text = await handlers.onGenerateText(cfg.apiKey, modelId, {
            systemPrompt: "health check",
            userPrompt: "OK",
          });
          return { ok: true, modelId, httpStatus: 200, latencyMs: 15, message: text };
        }
        return { ok: true, modelId, httpStatus: 200, latencyMs: 15, message: "OK" };
      },
      generateText: async (modelId, req) => {
        const text = handlers.onGenerateText
          ? await handlers.onGenerateText(cfg.apiKey, modelId, req)
          : "متن علمی فارسی با جزئیات بالینی کافی برای تست";
        return {
          text,
          promptTokens: 30,
          completionTokens: 45,
          totalTokens: 75,
          latencyMs: 25,
          estimatedCostUsd: 0,
          isCostEstimated: true,
          finishReason: "STOP",
          truncated: false,
        };
      },
      generateStructuredOutput: async <T>(modelId: string, req: { systemPrompt: string; userPrompt: string }) => {
        const data = handlers.onGenerateStructured
          ? ((await handlers.onGenerateStructured(cfg.apiKey, modelId, req)) as T)
          : ({
              title: "مدیریت بالینی پوسیدگی عمیق دندان",
              englishQuery: "deep caries clinical pulp capping",
              subcategory: "Restorative",
              angle: "Clinical review",
              educationalObjective: "بررسی اصول بالینی",
              searchIntent: "informational",
              keywords: ["پوسیدگی", "پالپ", "دندانپزشکی"],
            } as unknown as T);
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
            finishReason: "STOP",
            truncated: false,
          },
        };
      },
      classifyError: (httpStatus, rawBody) => classifyHttpError(httpStatus, rawBody),
    };
    return adapter;
  };
}

async function seedGeminiModel(env: WorkerEnv, providerId: string, modelId = "gemini-2.5-flash") {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO provider_models (
       id, provider_id, model_id, display_name, context_window,
       supports_json, supports_embeddings, supports_text_output, is_free_tier, is_enabled
     ) VALUES (?, ?, ?, ?, 1000000, 1, 0, 1, 1, 1)`
  )
    .bind(`pm-${providerId}-${modelId}`, providerId, modelId, modelId)
    .run();
}

describe("Multi-Key API Pool & Automatic Failover", () => {
  it("1. CRUD via router creates pool keys, handles duplicate slug 409, encrypts per key, and never leaks raw secrets", async () => {
    const env = await setupEnv();
    const rawKey1 = "AIzaSyAccountOneSecretKey111111111";
    const rawKey2 = "AIzaSyAccountTwoSecretKey222222222";
    const rawKey2Updated = "AIzaSyAccountTwoRotatedKey9999999";

    // Create Google Gemini provider with initial key
    const createRes = await signedApiCall(env, "POST", "/api/v1/providers", {
      slug: "google_gemini",
      name: "Google Gemini (AI Studio)",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: rawKey1,
      keyLabel: "اکانت جیمیل ۱",
      billingTier: "free_tier",
    });
    assert.equal(createRes.status, 201);
    const providerId = createRes.json.id as string;
    assert.ok(providerId);

    // Duplicate built-in catalog slug returns 409 PROVIDER_ALREADY_CONNECTED pointing to existingProviderId
    const dupRes = await signedApiCall(env, "POST", "/api/v1/providers", {
      slug: "google_gemini",
      name: "Google Gemini Duplicate",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: rawKey2,
    });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.json.code, "PROVIDER_ALREADY_CONNECTED");
    assert.equal(dupRes.json.existingProviderId, providerId);

    // Add 2nd key to the same provider's pool
    const addKeyRes = await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/keys`, {
      apiKey: rawKey2,
      label: "اکانت جیمیل ۲",
    });
    assert.equal(addKeyRes.status, 201);
    assert.equal(addKeyRes.json.keys.length, 2);
    const key1 = addKeyRes.json.keys[0];
    const key2 = addKeyRes.json.keys[1];
    assert.equal(key1.label, "اکانت جیمیل ۱");
    assert.equal(key2.label, "اکانت جیمیل ۲");
    assert.equal(key1.priorityOrder, 1);
    assert.equal(key2.priorityOrder, 2);

    // Verify GET /providers and GET /keys never expose plaintext secrets
    const listProvRes = await signedApiCall(env, "GET", "/api/v1/providers");
    assert.equal(listProvRes.status, 200);
    assert.equal(listProvRes.rawText.includes(rawKey1), false);
    assert.equal(listProvRes.rawText.includes(rawKey2), false);
    const gemProv = listProvRes.json.providers.find((p: any) => p.id === providerId);
    assert.equal(gemProv.apiKeysCount, 2);
    assert.equal(gemProv.enabledApiKeysCount, 2);
    assert.equal(gemProv.readyApiKeysCount, 2);
    assert.equal(gemProv.apiKeys.length, 2);

    // Verify DB stores distinct encrypted ciphertexts & IVs per key
    const dbRows = await env.DB.prepare("SELECT id, encrypted_api_key, key_iv FROM provider_api_keys WHERE provider_id = ? ORDER BY priority_order")
      .bind(providerId)
      .all<{ id: string; encrypted_api_key: string; key_iv: string }>();
    assert.equal(dbRows.results.length, 2);
    assert.notEqual(dbRows.results[0].encrypted_api_key, dbRows.results[1].encrypted_api_key);
    assert.notEqual(dbRows.results[0].key_iv, dbRows.results[1].key_iv);
    assert.equal(dbRows.results[0].encrypted_api_key.includes(rawKey1), false);

    // Update key2 label, priorityOrder, and rotate secret
    const putKeyRes = await signedApiCall(env, "PUT", `/api/v1/providers/${providerId}/keys/${key2.id}`, {
      label: "اکانت ۲ (اصلی جدید)",
      priorityOrder: 1,
      apiKey: rawKey2Updated,
    });
    assert.equal(putKeyRes.status, 200);
    assert.equal(putKeyRes.rawText.includes(rawKey2Updated), false);
    assert.equal(putKeyRes.json.key.label, "اکانت ۲ (اصلی جدید)");
    assert.equal(putKeyRes.json.key.priorityOrder, 1);

    // Delete key1
    const delKeyRes = await signedApiCall(env, "DELETE", `/api/v1/providers/${providerId}/keys/${key1.id}`);
    assert.equal(delKeyRes.status, 200);
    assert.equal(delKeyRes.json.remainingCount, 1);
    const getKeysAfterDel = await signedApiCall(env, "GET", `/api/v1/providers/${providerId}/keys`);
    assert.equal(getKeysAfterDel.json.keys.length, 1);
    assert.equal(getKeysAfterDel.json.keys[0].id, key2.id);
  });

  it("2. Legacy single-key provider works seamlessly and promotes primary key on adding a 2nd key", async () => {
    const env = await setupEnv();
    const legacyRawKey = "AIzaLegacyPrimaryKey1234567890";
    const secondRawKey = "AIzaSecondAccountKey0987654321";
    const enc = await encryptSecret(legacyRawKey, MASTER_KEY);

    // Insert legacy provider directly via SQL with no provider_api_keys rows
    await env.DB.prepare(
      `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
       VALUES ('prov-legacy', 'google_gemini', 'Gemini Legacy', 'gemini', 'https://generativelanguage.googleapis.com', 'free_tier', ?, ?, 'AIzaL••••7890', 1)`
    )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await seedGeminiModel(env, "prov-legacy", "gemini-2.5-flash");

    // GET /providers surfaces virtual legacy key
    const provList = await signedApiCall(env, "GET", "/api/v1/providers");
    const legacyProv = provList.json.providers.find((p: any) => p.id === "prov-legacy");
    assert.equal(legacyProv.apiKeysCount, 1);
    assert.equal(legacyProv.apiKeys[0].id, "__legacy_primary__");
    assert.equal(legacyProv.apiKeys[0].isVirtualLegacy, true);

    // Orchestrator uses legacy key cleanly
    const usedKeys: string[] = [];
    const factory = makeKeyAwareMockAdapter({
      onGenerateStructured: async (apiKey) => {
        usedKeys.push(apiKey);
        return {
          title: "عنوان علمی تست",
          englishQuery: "dental pulp biology",
          subcategory: "Endodontics",
          angle: "Review",
          educationalObjective: "آموزش بالینی",
          searchIntent: "informational",
          keywords: ["پالپ", "دندانپزشکی"],
        };
      },
    });

    const res1 = await orchestrateAiTask({
      env,
      taskType: "topic_planning",
      request: { systemPrompt: "topic_planning", userPrompt: "plan", jsonMode: true },
      structured: true,
      skipOutputValidation: true,
      adapterFactory: factory,
    });
    assert.equal(res1.providerId, "prov-legacy");
    assert.deepEqual(usedKeys, [legacyRawKey]);

    // Adding a 2nd key promotes legacy primary to key #1 and puts new key as #2
    const addRes = await signedApiCall(env, "POST", "/api/v1/providers/prov-legacy/keys", {
      apiKey: secondRawKey,
      label: "کلید دوم",
    });
    assert.equal(addRes.status, 201);
    assert.equal(addRes.json.keys.length, 2);
    assert.equal(addRes.json.keys[0].label, "کلید ۱ (اصلی)");
    assert.equal(addRes.json.keys[0].priorityOrder, 1);
    assert.equal(addRes.json.keys[1].label, "کلید دوم");
    assert.equal(addRes.json.keys[1].priorityOrder, 2);
  });

  it("3. Automatic per-key rotation on 429/quota succeeds on Key 2 within the same call, avoids circuit-breaker poisoning, logs event, and routes subsequent calls straight to Key 2", async () => {
    const env = await setupEnv();
    const key1Secret = "AIzaQuotaExhaustedKey1111111111";
    const key2Secret = "AIzaHealthySecondKey2222222222";

    const createRes = await signedApiCall(env, "POST", "/api/v1/providers", {
      slug: "google_gemini",
      name: "Google Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: key1Secret,
      keyLabel: "اکانت ۱",
    });
    const providerId = createRes.json.id as string;
    const addRes = await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/keys`, {
      apiKey: key2Secret,
      label: "اکانت ۲",
    });
    const key1Id = addRes.json.keys[0].id;
    const key2Id = addRes.json.keys[1].id;
    await seedGeminiModel(env, providerId, "gemini-2.5-flash");

    await env.DB.prepare(
      `INSERT INTO article_jobs (id, idempotency_key, status, current_stage) VALUES ('job-rot-1', 'idem-rot-1', 'running', 'topic_planning')`
    ).run();

    const callTrace: string[] = [];
    const factory = makeKeyAwareMockAdapter({
      onGenerateStructured: async (apiKey) => {
        callTrace.push(apiKey);
        if (apiKey === key1Secret) {
          // Simulate model-scoped 429 from Google AI Studio (should STILL rotate to key2!)
          throw makeProviderError("rate_limit", 429, "Quota exceeded for PerProjectPerModel", 120, "model");
        }
        return {
          title: "اصول بالینی درمان پوسیدگی عمیق",
          englishQuery: "deep caries management",
          subcategory: "Restorative",
          angle: "Clinical protocol",
          educationalObjective: "آموزش بالینی",
          searchIntent: "informational",
          keywords: ["پوسیدگی", "ترمیم"],
        };
      },
    });

    const result1 = await orchestrateAiTask({
      env,
      jobId: "job-rot-1",
      taskType: "topic_planning",
      request: { systemPrompt: "topic_planning", userPrompt: "topic", jsonMode: true },
      structured: true,
      skipOutputValidation: true,
      adapterFactory: factory,
    });

    // Must rotate within the SAME orchestrateAiTask call: Key 1 -> Key 2
    assert.deepEqual(callTrace, [key1Secret, key2Secret]);
    assert.equal(result1.providerId, providerId);
    assert.equal(result1.failoversCount, 1);
    assert.equal(result1.fallbackUsed, true);
    assert.ok(result1.fallbackReason?.includes("چرخش کلید"));

    // Model & Provider circuit breakers remain healthy/closed!
    const mh = await env.DB.prepare("SELECT health_status, circuit_state FROM model_health WHERE provider_id = ? AND model_id = 'gemini-2.5-flash'")
      .bind(providerId)
      .first<{ health_status: string; circuit_state: string }>();
    assert.equal(mh?.health_status, "healthy");
    assert.equal(mh?.circuit_state, "closed");

    const ph = await env.DB.prepare("SELECT status FROM provider_health WHERE provider_id = ?")
      .bind(providerId)
      .first<{ status: string }>();
    assert.equal(ph?.status, "healthy");

    // Key 1 is rate_limited with cooldown_until, Key 2 is healthy with success_count=1
    const k1Row = await env.DB.prepare("SELECT health_status, cooldown_until, failure_count FROM provider_api_keys WHERE id = ?")
      .bind(key1Id)
      .first<any>();
    const k2Row = await env.DB.prepare("SELECT health_status, cooldown_until, success_count FROM provider_api_keys WHERE id = ?")
      .bind(key2Id)
      .first<any>();
    assert.equal(k1Row.health_status, "rate_limited");
    assert.ok(k1Row.cooldown_until);
    assert.equal(k1Row.failure_count, 1);
    assert.equal(k2Row.health_status, "healthy");
    assert.equal(k2Row.cooldown_until, null);
    assert.equal(k2Row.success_count, 1);

    // Rotation logged in job_logs (api_key_rotated) and quota_events without raw key leak
    const rotLog = await env.DB.prepare("SELECT error_type, message FROM job_logs WHERE job_id = 'job-rot-1' AND error_type = 'api_key_rotated'").first<any>();
    assert.ok(rotLog);
    assert.equal(rotLog.message.includes(key1Secret), false);
    assert.equal(rotLog.message.includes(key2Secret), false);

    const quotaEv = await env.DB.prepare("SELECT failure_category, eventually_succeeded FROM quota_events WHERE job_id = 'job-rot-1'").first<any>();
    assert.equal(quotaEv.failure_category, "rate_limit");
    assert.equal(quotaEv.eventually_succeeded, 1);

    // Subsequent call goes DIRECTLY to Key 2 without wasting a call on cooling Key 1
    callTrace.length = 0;
    const result2 = await orchestrateAiTask({
      env,
      jobId: "job-rot-1",
      taskType: "topic_planning",
      request: { systemPrompt: "topic_planning", userPrompt: "topic 2", jsonMode: true },
      structured: true,
      skipOutputValidation: true,
      adapterFactory: factory,
    });
    assert.deepEqual(callTrace, [key2Secret]);
    assert.equal(result2.failoversCount, 0);
  });

  it("4. Multi-step failover (auth_invalid -> Key 3), full pool exhaustion raises AllProvidersUnavailableError, and reset or adding Key 4 recovers immediately", async () => {
    const env = await setupEnv();
    const k1 = "AIzaPoolKeyOne11111111111";
    const k2 = "AIzaPoolKeyTwo22222222222";
    const k3 = "AIzaPoolKeyThree333333333";
    const k4 = "AIzaPoolKeyFour4444444444";

    const createRes = await signedApiCall(env, "POST", "/api/v1/providers", {
      slug: "google_gemini",
      name: "Google Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: k1,
      keyLabel: "کلید ۱",
    });
    const providerId = createRes.json.id as string;
    await addProviderKey(env.DB, env, { providerId, apiKey: k2, label: "کلید ۲" });
    await addProviderKey(env.DB, env, { providerId, apiKey: k3, label: "کلید ۳" });
    await seedGeminiModel(env, providerId, "gemini-2.5-flash");

    // Pass A: Key 1 hits daily_quota, Key 2 hits auth_invalid, Key 3 succeeds
    const traceA: string[] = [];
    const factoryA = makeKeyAwareMockAdapter({
      onGenerateText: async (apiKey) => {
        traceA.push(apiKey);
        if (apiKey === k1) throw makeProviderError("daily_quota", 429, "Daily RPD limit reached", 3600);
        if (apiKey === k2) throw makeProviderError("auth_invalid", 401, "API key expired or invalid", null);
        return "پاسخ موفق از کلید سوم با محتوای بالینی دندانپزشکی";
      },
    });

    const okRes = await orchestrateAiTask<string>({
      env,
      taskType: "article_writing",
      request: { systemPrompt: "write", userPrompt: "pulp", maxOutputTokens: 400 },
      structured: false,
      adapterFactory: factoryA,
    });
    assert.deepEqual(traceA, [k1, k2, k3]);
    assert.equal(okRes.failoversCount, 2);

    const keysStateAfterA = await signedApiCall(env, "GET", `/api/v1/providers/${providerId}/keys`);
    assert.equal(keysStateAfterA.json.keys[0].healthStatus, "quota_exhausted");
    assert.equal(keysStateAfterA.json.keys[1].healthStatus, "auth_failed");
    assert.equal(keysStateAfterA.json.keys[2].healthStatus, "healthy");

    // Pass B: Now only Key 3 is ready; make Key 3 also fail with credits_exhausted -> entire pool exhausted
    const traceB: string[] = [];
    const factoryB = makeKeyAwareMockAdapter({
      onGenerateText: async (apiKey) => {
        traceB.push(apiKey);
        throw makeProviderError("credits_exhausted", 402, "Billing credits depleted", 1800);
      },
    });

    await assert.rejects(
      () =>
        orchestrateAiTask<string>({
          env,
          taskType: "article_writing",
          request: { systemPrompt: "write", userPrompt: "pulp", maxOutputTokens: 400 },
          structured: false,
          adapterFactory: factoryB,
        }),
      (err: any) => err instanceof AllProvidersUnavailableError && Boolean(err.nextRetryAt)
    );
    assert.deepEqual(traceB, [k3]);

    // Selection rejects provider cleanly with pool exhaustion reason until earliest cooldown
    const planWhileExhausted = await selectModelCandidatesForTask(env.DB, "article_writing");
    assert.equal(planWhileExhausted.candidates.length, 0);
    assert.equal(planWhileExhausted.rejectedCandidates[0]?.reasonCode, "ALL_KEYS_QUOTA_EXHAUSTED");

    // Adding a fresh Key 4 immediately restores provider availability!
    const add4 = await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/keys`, {
      apiKey: k4,
      label: "کلید ۴ (تازه)",
    });
    assert.equal(add4.status, 201);

    const planWithKey4 = await selectModelCandidatesForTask(env.DB, "article_writing");
    assert.equal(planWithKey4.candidates.length, 1);

    const k3Id = keysStateAfterA.json.keys[2].id;
    const resetRes = await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/keys/${k3Id}/reset`);
    assert.equal(resetRes.status, 200);
    const k3AfterReset = resetRes.json.keys.find((x: any) => x.id === k3Id);
    assert.equal(k3AfterReset.healthStatus, "unknown");
    assert.equal(k3AfterReset.cooldownUntil, null);
  });

  it("5. Model-specific errors (model_deprecated / malformed_json) do NOT rotate healthy sibling keys", async () => {
    const env = await setupEnv();
    const k1 = "AIzaGoodKeyOne111111111111";
    const k2 = "AIzaGoodKeyTwo222222222222";

    const createRes = await signedApiCall(env, "POST", "/api/v1/providers", {
      slug: "google_gemini",
      name: "Google Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: k1,
      keyLabel: "کلید ۱",
    });
    const providerId = createRes.json.id as string;
    const add2 = await addProviderKey(env.DB, env, { providerId, apiKey: k2, label: "کلید ۲" });
    await seedGeminiModel(env, providerId, "deprecated-model-001");

    const calledKeys: string[] = [];
    const factory = makeKeyAwareMockAdapter({
      onGenerateText: async (apiKey) => {
        calledKeys.push(apiKey);
        throw makeProviderError("model_deprecated", 404, "Model deprecated/not found", null);
      },
    });

    await assert.rejects(
      () =>
        orchestrateAiTask<string>({
          env,
          taskType: "article_writing",
          request: { systemPrompt: "write", userPrompt: "test", maxOutputTokens: 300 },
          structured: false,
          adapterFactory: factory,
        }),
      (err: any) => err instanceof AllProvidersUnavailableError
    );

    // Must only call Key 1 (no pointless rotation to Key 2 on a 404 model_deprecated!)
    assert.deepEqual(calledKeys, [k1]);
    const keysAfter = await signedApiCall(env, "GET", `/api/v1/providers/${providerId}/keys`);
    assert.equal(keysAfter.json.keys[0].failureCount, 0);
    assert.equal(keysAfter.json.keys[1].id, add2.id);
    assert.equal(keysAfter.json.keys[1].failureCount, 0);
  });

  it("6. Individual key test endpoint, model discovery failover, and quick-writer-test failover work across keys", async () => {
    const env = await setupEnv();
    const k1 = "AIzaTestKeyOne111111111111";
    const k2 = "AIzaTestKeyTwo222222222222";

    const createRes = await signedApiCall(env, "POST", "/api/v1/providers", {
      slug: "google_gemini",
      name: "Google Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: k1,
      keyLabel: "کلید ۱",
    });
    const providerId = createRes.json.id as string;
    const addRes = await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/keys`, {
      apiKey: k2,
      label: "کلید ۲",
    });
    const key1Id = addRes.json.keys[0].id;
    const key2Id = addRes.json.keys[1].id;

    // A) Test Key 1 specifically -> auth_failed; Key 2 stays untouched
    const testFactory = makeKeyAwareMockAdapter({
      onValidate: async (apiKey) => {
        if (apiKey === k1) {
          return { valid: false, httpStatus: 401, category: "auth_invalid", latencyMs: 14, message: "Invalid key 1" };
        }
        return { valid: true, httpStatus: 200, latencyMs: 18, message: "OK" };
      },
      onDiscover: async (apiKey) => {
        if (apiKey === k1) {
          throw makeProviderError("rate_limit", 429, "Rate limit during discovery", 60);
        }
        return [
          {
            modelId: "gemini-2.5-pro",
            displayName: "Gemini 2.5 Pro",
            contextWindow: 1000000,
            maxOutputTokens: 8192,
            inputModalities: ["text"],
            outputModalities: ["text"],
            supportsJson: true,
            supportsTools: true,
            supportsReasoning: true,
            supportsVision: true,
            supportsEmbeddings: false,
            supportsTextOutput: true,
            supportsAudioOutput: false,
            supportsImageOutput: false,
            modelPurpose: "general_text",
            isFreeTier: true,
            pricingSummary: "Free tier",
          },
        ];
      },
      onGenerateText: async (apiKey) => {
        if (apiKey === k1) {
          throw makeProviderError("quota_exhausted", 429, "Quota exceeded on key 1", 90);
        }
        return "پوسیدگی عمیق عاج یکی از چالش‌های بالینی مهم در دندانپزشکی ترمیمی است که نیازمند ارزیابی دقیق وضعیت پالپ و انتخاب ماده بیوسرامیکی مناسب جهت حفظ حیات دندان می‌باشد.";
      },
    });

    const testKey1 = await signedApiCall(
      env,
      "POST",
      `/api/v1/providers/${providerId}/keys/${key1Id}/test`,
      {},
      testFactory
    );
    assert.equal(testKey1.status, 200);
    assert.equal(testKey1.json.success, false);
    assert.equal(testKey1.json.key.healthStatus, "auth_failed");

    const testKey2 = await signedApiCall(
      env,
      "POST",
      `/api/v1/providers/${providerId}/keys/${key2Id}/test`,
      {},
      testFactory
    );
    assert.equal(testKey2.status, 200);
    assert.equal(testKey2.json.success, true);
    assert.equal(testKey2.json.key.healthStatus, "healthy");

    // Reset Key 1 so discovery & quick-writer-test both hit Key 1 first and prove real failover to Key 2!
    await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/keys/${key1Id}/reset`);

    const discReport = await discoverProviderModels(env, providerId, { adapterFactory: testFactory });
    assert.equal(discReport.ok, true);
    assert.equal(discReport.addedCount, 1);
    assert.equal(discReport.models[0].modelId, "gemini-2.5-pro");

    // Reset Key 1 again so quick-writer-test hits Key 1 (quota_exhausted) and rotates to Key 2
    await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/keys/${key1Id}/reset`);
    const qwRes = await signedApiCall(
      env,
      "POST",
      "/api/v1/ai/quick-writer-test",
      {
        providerId,
        modelId: "gemini-2.5-pro",
        requestedWords: 120,
      },
      testFactory
    );
    assert.equal(qwRes.status, 200, qwRes.rawText);
    assert.equal(qwRes.json.success, true, qwRes.rawText);
    assert.equal(qwRes.json.keyLabel, "کلید ۲");
    assert.ok(qwRes.json.keyMask);
    assert.equal(qwRes.json.keyMask.includes(k2), false);
    assert.ok(qwRes.json.generatedWords > 10);
  });

  it("7. GeminiAdapter.testConnection prioritizes stable flash models, falls back past 503 UNAVAILABLE high-demand models, and rotates keys on real 429/401", async () => {
    const env = await setupEnv();
    const k1 = "AQ.AbcKeyOne1111111111111111QyZQ";
    const k2 = "AQ.AbcKeyTwo2222222222222222QyZQ";

    const createRes = await signedApiCall(env, "POST", "/api/v1/providers", {
      slug: "google-gemini",
      name: "Google Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: k1,
      keyLabel: "کلید ۱",
    });
    const providerId = createRes.json.id as string;
    await addProviderKey(env.DB, env, { providerId, apiKey: k2, label: "کلید ۲" });

    const originalFetch = globalThis.fetch;
    const probedModels: string[] = [];
    const seenKeys: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const key = String((init?.headers as Record<string, string>)?.["x-goog-api-key"] || "");
      seenKeys.push(key);

      if (url.includes("/models?pageSize=100")) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-2.5-pro-preview-05-06",
                displayName: "Gemini 2.5 Pro Preview",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-2.5-flash-lite",
                displayName: "Gemini 2.5 Flash Lite",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-2.5-flash",
                displayName: "Gemini 2.5 Flash",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const match = /\/models\/([^/:]+):generateContent/.exec(url);
      const modelCalled = match ? decodeURIComponent(match[1]) : "unknown";
      probedModels.push(`${key === k1 ? "k1" : "k2"}:${modelCalled}`);

      // Key 1: flash-lite hits 503 UNAVAILABLE (high demand), then testConnection automatically falls back to gemini-2.5-flash and succeeds!
      if (key === k1 && modelCalled === "gemini-2.5-flash-lite") {
        return new Response(
          JSON.stringify({
            error: {
              code: 503,
              message: "This model is currently experiencing high demand. Spikes in demand are usually temporary.",
              status: "UNAVAILABLE",
            },
          }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const resA = await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/test`, {});
      assert.equal(resA.status, 200);
      assert.equal(resA.json.success, true);
      assert.equal(resA.json.sampleModel, "gemini-2.5-flash");
      assert.deepEqual(probedModels, ["k1:gemini-2.5-flash-lite", "k1:gemini-2.5-flash"]);

      // Now simulate Key 1 hitting 429 quota on generateContent -> real GeminiAdapter returns category='rate_limit' -> POST /test rotates to Key 2!
      probedModels.length = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const key = String((init?.headers as Record<string, string>)?.["x-goog-api-key"] || "");
        if (url.includes("/models?pageSize=100")) {
          return new Response(
            JSON.stringify({
              models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        const match = /\/models\/([^/:]+):generateContent/.exec(url);
        const modelCalled = match ? decodeURIComponent(match[1]) : "unknown";
        probedModels.push(`${key === k1 ? "k1" : "k2"}:${modelCalled}`);
        if (key === k1) {
          return new Response(
            JSON.stringify({ error: { code: 429, message: "Resource exhausted", status: "RESOURCE_EXHAUSTED" } }),
            { status: 429, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      const resB = await signedApiCall(env, "POST", `/api/v1/providers/${providerId}/test`, {});
      assert.equal(resB.status, 200);
      assert.equal(resB.json.success, true);
      assert.equal(resB.json.testedKeyLabel, "کلید ۲");
      assert.deepEqual(probedModels, ["k1:gemini-2.5-flash", "k2:gemini-2.5-flash"]);

      // Verify Key 1 recorded 429 rate_limited and Key 2 recorded healthy
      const keysRes = await signedApiCall(env, "GET", `/api/v1/providers/${providerId}/keys`);
      assert.equal(keysRes.json.keys[0].healthStatus, "rate_limited");
      assert.equal(keysRes.json.keys[0].lastErrorCode, 429);
      assert.equal(keysRes.json.keys[1].healthStatus, "healthy");

      // Direct adapter sanity check for exported createProviderAdapter
      const adapter = createProviderAdapter({
        id: "test",
        slug: "google-gemini",
        name: "Google Gemini",
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: k2,
        billingTier: "free_tier",
      });
      const directTest = await adapter.testConnection();
      assert.equal(directTest.ok, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
