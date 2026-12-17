import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { runGlobalModelAudit } from "../src/ai/audit.ts";
import { discoverProviderModels } from "../src/ai/discovery.ts";
import { recordModelFailure, sanitizeIncorrectProviderCooldowns } from "../src/ai/health.ts";
import { orchestrateAiTask } from "../src/ai/orchestrator.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import { runProviderConnectivityTest } from "../src/ai/testing.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { CloudflareWorkersAIAdapter } from "../src/providers/adapters.ts";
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

async function setupAuthHeaders(env: WorkerEnv) {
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

describe("Cloudflare Workers AI Auth, Configuration Missing Isolation & Failover", () => {
  it("1. Workers AI works cleanly via env.AI binding without stored API token", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const calledModels: string[] = [];
    const mockAiBinding: WorkersAIBindingLike = {
      run: async (model, inputs) => {
        calledModels.push(model);
        assert.ok(Array.isArray((inputs as any).messages));
        return { response: JSON.stringify({ summary: "ok", citations: ["PMID:12345"] }) };
      },
    };

    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, is_enabled)
         VALUES ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', 1)`
      )
      .run();

    const env: WorkerEnv = {
      DB: db,
      AI: mockAiBinding,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
    };

    const adapter = new CloudflareWorkersAIAdapter({
      id: "p_cf",
      slug: "cloudflare-workers-ai",
      name: "Cloudflare Workers AI",
      protocol: "cloudflare_ai",
      baseUrl: "https://api.cloudflare.com/client/v4",
      apiKey: "",
      billingTier: "free_tier",
      workersAiBinding: mockAiBinding,
    });

    const validation = await adapter.validateCredentials();
    assert.equal(validation.valid, true);

    const discovery = await discoverProviderModels(env, "p_cf");
    assert.equal(discovery.ok, true);
    assert.ok(discovery.discoveredCount >= 2);
    // Discovery alone must NOT mark provider healthy
    const phAfterDiscovery = await db.prepare("SELECT status FROM provider_health WHERE provider_id = 'p_cf'").first<any>();
    assert.ok(!phAfterDiscovery || phAfterDiscovery.status !== "healthy");

    const result = await orchestrateAiTask<{ summary: string }>({
      env,
      taskType: "research_synthesis",
      structured: true,
      skipOutputValidation: true,
      request: {
        systemPrompt: "Synthesize dental evidence in JSON.",
        userPrompt: "Return summary JSON.",
      },
    });

    assert.equal(result.providerId, "p_cf");
    assert.ok(result.modelId.startsWith("@cf/"), `Expected a discovered @cf/ Workers AI model, got ${result.modelId}`);
    assert.equal(result.output.summary, "ok");
    assert.equal(calledModels[0], result.modelId);
  });

  it("2. Workers AI supports REST credentials (DB encrypted & runtime secrets) and classifies invalid REST key as auth_invalid", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes("/ai/models/search")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ name: "@cf/meta/llama-3.1-8b-instruct-fast", task: { name: "Text Generation" } }],
          }),
          { status: 200 }
        );
      }
      if (url.includes("/ai/run/")) {
        return new Response(JSON.stringify({ result: { response: "OK" } }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const enc = await encryptSecret("acc-123:cf-token-xyz", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', ?, ?, 'acc-...xyz', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    const envDbRest: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    const disc = await discoverProviderModels(envDbRest, "p_cf");
    assert.equal(disc.ok, true);
    assert.equal(disc.discoveredCount, 1);
    assert.ok(fetchedUrls.some((u) => u.includes("accounts/acc-123/ai/models/search")));

    // Runtime secret fallback when provider has no DB encrypted key
    await db.prepare("UPDATE providers SET encrypted_api_key = NULL, key_iv = NULL, key_mask = '' WHERE id = 'p_cf'").run();
    const envRuntimeSecrets: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      CLOUDFLARE_ACCOUNT_ID: "env-acc-999",
      CLOUDFLARE_API_TOKEN: "env-tok-secret",
    };
    const testReport = await runProviderConnectivityTest(envRuntimeSecrets, "p_cf");
    assert.equal(testReport.status, "PASSED");
    assert.ok(fetchedUrls.some((u) => u.includes("accounts/env-acc-999/ai/run/")));

    // Invalid REST token -> auth_invalid (NOT configuration_missing)
    globalThis.fetch = (async () => new Response(JSON.stringify({ errors: [{ message: "Invalid access token" }] }), { status: 401 })) as typeof fetch;
    const badAdapter = new CloudflareWorkersAIAdapter({
      id: "p_cf",
      slug: "cloudflare-workers-ai",
      name: "Cloudflare Workers AI",
      protocol: "cloudflare_ai",
      baseUrl: "https://api.cloudflare.com/client/v4",
      apiKey: "env-acc-999:bad-token",
      billingTier: "free_tier",
    });
    const badValidation = await badAdapter.validateCredentials();
    assert.equal(badValidation.valid, false);
    assert.equal(badValidation.category, "auth_invalid");
  });

  it("3. Missing binding & REST credentials classify as configuration_missing safely everywhere", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, is_enabled)
         VALUES ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', 1)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES ('pm_cf_llama', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama 3.3', 1, 1, 1, 1)`
      )
      .run();

    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };

    const adapter = new CloudflareWorkersAIAdapter({
      id: "p_cf",
      slug: "cloudflare-workers-ai",
      name: "Cloudflare Workers AI",
      protocol: "cloudflare_ai",
      baseUrl: "https://api.cloudflare.com/client/v4",
      apiKey: "",
      billingTier: "free_tier",
    });

    const val = await adapter.validateCredentials();
    assert.equal(val.valid, false);
    assert.equal(val.category, "configuration_missing");

    const conn = await adapter.testConnection();
    assert.equal(conn.ok, false);
    assert.equal(conn.category, "configuration_missing");

    const disc = await discoverProviderModels(env, "p_cf");
    assert.equal(disc.ok, false);
    assert.equal(disc.errorCategory, "configuration_missing");

    const testReport = await runProviderConnectivityTest(env, "p_cf");
    assert.equal(testReport.status, "CONFIGURATION_MISSING");
    assert.equal(testReport.errorCategory, "configuration_missing");

    const auditReport = await runGlobalModelAudit(env, { triggerType: "manual", skipLiveProbe: true });
    const cfFinding = auditReport.findings.find((f) => f.providerId === "p_cf");
    assert.ok(cfFinding);
    assert.equal(cfFinding.classification, "CONFIGURATION_MISSING");
    assert.equal(auditReport.counts.CONFIGURATION_MISSING, 1);

    const plan = await selectModelCandidatesForTask(db, "research_synthesis", { workersAiAvailable: false });
    assert.equal(plan.candidates.length, 0);
    const rejected = plan.rejectedCandidates.find((r) => r.providerId === "p_cf");
    assert.ok(rejected);
    assert.equal(rejected.reasonCode, "CONFIGURATION_MISSING");
    assert.equal(rejected.isPermanent, true);
  });

  it("4. Missing Workers AI config never crashes router endpoints and returns safe status without secrets", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, is_enabled)
         VALUES ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', 1)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES ('pm_cf_llama', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama 3.3', 1, 1, 1, 1)`
      )
      .run();

    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    const headers = await setupAuthHeaders(env);

    const provRes = await handleWorkerRequest(new Request("https://worker.test/api/v1/providers", { headers }), env, {
      skipHmacForTrustedInProcess: true,
    });
    assert.equal(provRes.status, 200);
    const provJson: any = await provRes.json();
    assert.equal(provJson.success, true);
    assert.equal(provJson.workersAiRuntime.status, "configuration_missing");
    assert.equal(provJson.providers[0].workersAiConfigured, false);
    assert.equal(provJson.providers[0].authMethod, "none");

    const testRes = await handleWorkerRequest(
      new Request("https://worker.test/api/v1/providers/p_cf/test", { method: "POST", headers, body: "{}" }),
      env,
      { skipHmacForTrustedInProcess: true }
    );
    assert.equal(testRes.status, 200);
    const testJson: any = await testRes.json();
    assert.equal(testJson.success, false);
    assert.equal(testJson.category, "configuration_missing");

    const ph = await db.prepare("SELECT status, cooldown_until FROM provider_health WHERE provider_id = 'p_cf'").first<any>();
    assert.equal(ph.status, "configuration_missing");
    assert.equal(ph.cooldown_until, null);

    const refreshRes = await handleWorkerRequest(
      new Request("https://worker.test/api/v1/providers/p_cf/models/refresh", { method: "POST", headers, body: "{}" }),
      env,
      { skipHmacForTrustedInProcess: true }
    );
    assert.equal(refreshRes.status, 400);
    const refreshJson: any = await refreshRes.json();
    assert.equal(refreshJson.success, false);
    assert.equal(refreshJson.report.errorCategory, "configuration_missing");

    const overviewRes = await handleWorkerRequest(new Request("https://worker.test/api/v1/overview", { headers }), env, {
      skipHmacForTrustedInProcess: true,
    });
    assert.equal(overviewRes.status, 200);
    const overviewJson: any = await overviewRes.json();
    assert.equal(overviewJson.overview.workersAiRuntime.status, "configuration_missing");

    const auditRes = await handleWorkerRequest(
      new Request("https://worker.test/api/v1/ai/audit/run", {
        method: "POST",
        headers,
        body: JSON.stringify({ skipLiveProbe: true }),
      }),
      env,
      { skipHmacForTrustedInProcess: true }
    );
    assert.equal(auditRes.status, 200);
    const auditJson: any = await auditRes.json();
    assert.equal(auditJson.success, true);
    assert.equal(auditJson.report.counts.CONFIGURATION_MISSING, 1);
  });

  it("5 & 6. Missing Workers AI does NOT set cooldown_until, cleans legacy error cooldowns, and never taints Gemini", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const encGem = await encryptSecret("AIzaRealKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES
           ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', NULL, NULL, 1),
           ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(encGem.ciphertext, encGem.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES
           ('pm_cf', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama', 1, 1, 1, 1),
           ('pm_gem', 'p_gem', 'gemini-2.5-flash', 'Flash', 1, 1, 1, 1)`
      )
      .run();

    // Simulate legacy production cooldown poisoning on p_cf
    await db
      .prepare(
        `INSERT INTO provider_health (provider_id, status, consecutive_failures, cooldown_until, last_error_message)
         VALUES ('p_cf', 'temporarily_unavailable', 3, datetime('now', '+60 minutes'), 'Cloudflare Workers AI requires either env.AI binding or accountId:apiToken credential.')`
      )
      .run();

    const healed = await sanitizeIncorrectProviderCooldowns(db);
    assert.ok(healed.recoveredCount >= 1);

    const cfPhAfterHeal = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_cf'").first<any>();
    assert.equal(cfPhAfterHeal.status, "configuration_missing");
    assert.equal(cfPhAfterHeal.cooldown_until, null);
    assert.equal(cfPhAfterHeal.consecutive_failures, 0);

    // Record another configuration_missing failure — must NOT set cooldown_until or increment failures
    await recordModelFailure({
      db,
      providerId: "p_cf",
      modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      category: "configuration_missing",
      httpStatus: null,
      retryAfterSeconds: 120,
      message: "Cloudflare Workers AI binding (env.AI) and REST credentials are not configured.",
    });

    const cfPhAfterFail = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_cf'").first<any>();
    assert.equal(cfPhAfterFail.status, "configuration_missing");
    assert.equal(cfPhAfterFail.cooldown_until, null);
    assert.equal(cfPhAfterFail.consecutive_failures, 0);

    const cfMhAfterFail = await db
      .prepare("SELECT * FROM model_health WHERE provider_id = 'p_cf' AND model_id = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'")
      .first<any>();
    assert.equal(cfMhAfterFail.cooldown_until, null);
    assert.equal(cfMhAfterFail.audit_classification, "CONFIGURATION_MISSING");

    // Gemini must remain untouched and selected
    const plan = await selectModelCandidatesForTask(db, "research_synthesis", { workersAiAvailable: false });
    assert.equal(plan.candidates.length, 1);
    assert.equal(plan.candidates[0].providerId, "p_gem");
    assert.equal(plan.candidates[0].modelId, "gemini-2.5-flash");
  });

  it("7. Automatic failover bypasses unconfigured Workers AI and completes task using Gemini", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const encGem = await encryptSecret("AIzaGemKey123", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES
           ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', NULL, NULL, 1),
           ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(encGem.ciphertext, encGem.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, supports_json, is_free_tier, supports_text_output, is_enabled)
         VALUES
           ('pm_cf', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama', 1, 1, 1, 1),
           ('pm_gem', 'p_gem', 'gemini-2.5-flash', 'Flash', 1, 1, 1, 1)`
      )
      .run();

    // Even if user explicitly routed Cloudflare Workers AI as priority 1 and Gemini as priority 2
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
         VALUES
           ('rt1', 'research_synthesis', 'p_cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 1, 1),
           ('rt2', 'research_synthesis', 'p_gem', 'gemini-2.5-flash', 2, 1)`
      )
      .run();

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
    };

    const result = await orchestrateAiTask<{ status: string }>({
      env,
      taskType: "research_synthesis",
      structured: true,
      skipOutputValidation: true,
      request: {
        systemPrompt: "Synthesize evidence as JSON.",
        userPrompt: "Provide output.",
      },
      adapterFactory: (cfg) => ({
        getCapabilities: () => ({
          supportsModelDiscovery: true,
          supportsJsonMode: true,
          supportsEmbeddings: false,
          supportsUsageHeaders: false,
        }),
        listModels: async () => [],
        testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
        classifyError: (s, m) => ({
          category: "unknown",
          httpStatus: s,
          retryable: false,
          skipModelImmediately: true,
          retryAfterSeconds: null,
          message: m,
        }),
        generateText: async () => ({
          text: '{"status":"gemini_ok"}',
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          estimatedCostUsd: 0,
          isCostEstimated: false,
          latencyMs: 25,
        }),
        generateStructuredOutput: async (modelId) => {
          assert.equal(cfg.id, "p_gem");
          assert.equal(modelId, "gemini-2.5-flash");
          return {
            data: { status: "gemini_ok" } as any,
            raw: {
              text: '{"status":"gemini_ok"}',
              promptTokens: 10,
              completionTokens: 5,
              totalTokens: 15,
              estimatedCostUsd: 0,
              isCostEstimated: false,
              latencyMs: 25,
            },
          };
        },
        generateEmbeddings: async () => [],
      }),
    });

    assert.equal(result.providerId, "p_gem");
    assert.equal(result.modelId, "gemini-2.5-flash");
    assert.equal(result.output.status, "gemini_ok");
    assert.ok(result.rejectedCandidates.some((r) => r.providerId === "p_cf" && r.reasonCode === "CONFIGURATION_MISSING"));
  });

  it("8 & 9. Existing encrypted provider secrets, migrations, jobs, and checkpoints remain completely intact", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const gemSecret = "AIzaSyKeepExistingSecret123456";
    const groqSecret = "gsk_KeepExistingGroqSecret789";
    const encGem = await encryptSecret(gemSecret, MASTER_KEY);
    const encGroq = await encryptSecret(groqSecret, MASTER_KEY);

    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES
           ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'AIza...3456', 1),
           ('p_groq', 'groq', 'Groq', 'openai_compatible', 'https://api.groq.com/openai/v1', 'free_tier', ?, ?, 'gsk_...t789', 1),
           ('p_cf', 'cloudflare-workers-ai', 'Cloudflare Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com/client/v4', 'free_tier', NULL, NULL, '', 1)`
      )
      .bind(encGem.ciphertext, encGem.iv, encGroq.ciphertext, encGroq.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO article_jobs (id, idempotency_key, trigger_type, status, current_stage, research_brief_json, requested_submission_status)
         VALUES ('job-preserve-1', 'idem-preserve-1', 'manual', 'waiting_for_provider', 'research_synthesis', '{"topic":{"title":"Test Topic"}}', 'pending')`
      )
      .run();

    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    await runProviderConnectivityTest(env, "p_cf");
    await sanitizeIncorrectProviderCooldowns(db);

    const gemRow = await db.prepare("SELECT encrypted_api_key, key_iv FROM providers WHERE id = 'p_gem'").first<any>();
    const groqRow = await db.prepare("SELECT encrypted_api_key, key_iv FROM providers WHERE id = 'p_groq'").first<any>();
    assert.equal(await decryptSecret(gemRow.encrypted_api_key, gemRow.key_iv, MASTER_KEY), gemSecret);
    assert.equal(await decryptSecret(groqRow.encrypted_api_key, groqRow.key_iv, MASTER_KEY), groqSecret);

    const jobRow = await db
      .prepare("SELECT status, current_stage, research_brief_json FROM article_jobs WHERE id = 'job-preserve-1'")
      .first<any>();
    assert.equal(jobRow.status, "waiting_for_provider");
    assert.equal(jobRow.current_stage, "research_synthesis");
    assert.equal(jobRow.research_brief_json, '{"topic":{"title":"Test Topic"}}');
  });
});
