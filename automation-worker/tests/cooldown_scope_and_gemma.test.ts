import fs from "node:fs";
import { afterEach, describe, it, expect } from "vitest";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import {
  classifyHttpError,
  createProviderAdapter,
} from "../src/providers/adapters.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import {
  evaluateModelAttemptGate,
  recordModelFailure,
  sanitizeIncorrectProviderCooldowns,
  isModelSpecificFailureCategory,
  isProviderWideFailureCategory,
} from "../src/ai/health.ts";
import { encryptSecret } from "../src/security/crypto.ts";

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

describe("AI Orchestration: Cooldown Scope, Modality Isolation & Gemma JSON Gates", () => {
  it("1. TTS modality 400 error does NOT set provider_health.cooldown_until or taint provider", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_gemini', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES ('pm_tts', 'p_gemini', 'gemini-2.5-flash-preview-tts', 'TTS', 128000, 1, 0, 1, 0, 1, 'text_to_speech', 1)`
      )
      .run();

    await db
      .prepare(
        `INSERT INTO provider_health (provider_id, status, consecutive_failures)
         VALUES ('p_gemini', 'healthy', 0)`
      )
      .run();

    const ttsError = {
      category: "incompatible_output_modality" as const,
      httpStatus: 400,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      message: "The requested combination of response modalities (TEXT) is not supported by the model.",
    };

    expect(isModelSpecificFailureCategory(ttsError.category)).toBe(true);
    expect(isProviderWideFailureCategory(ttsError.category)).toBe(false);

    // Record the failure on the TTS model
    await recordModelFailure({
      db,
      providerId: "p_gemini",
      modelId: "gemini-2.5-flash-preview-tts",
      category: ttsError.category,
      httpStatus: ttsError.httpStatus,
      message: ttsError.message,
      retryAfterSeconds: ttsError.retryAfterSeconds,
    });

    // Verify provider_health was NOT poisoned
    const ph = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_gemini'").first<any>();
    expect(ph.status).toBe("healthy");
    expect(ph.cooldown_until).toBe(null);
    expect(ph.consecutive_failures).toBe(0);

    // Verify model_health was marked incompatible with audit classification
    const mh = await db
      .prepare("SELECT * FROM model_health WHERE provider_id = 'p_gemini' AND model_id = 'gemini-2.5-flash-preview-tts'")
      .first<any>();
    expect(mh).toBeTruthy();
    expect(mh.health_status).toBe("incompatible");
    expect(mh.audit_classification).toBe("MODEL_INCOMPATIBLE");
  });

  it("2. TTS models are rejected with INCOMPATIBLE_OUTPUT_MODALITY in candidate selection", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_gemini', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    // Insert TTS model with legacy supports_text_output = 1 to test name heuristic fallback
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES ('pm_tts1', 'p_gemini', 'gemini-2.5-flash-preview-tts', 'TTS', 128000, 1, 0, 1, 1, 1, 'text_to_speech', 1)`
      )
      .run();

    const plan = await selectModelCandidatesForTask(db, "research_synthesis");
    expect(plan.candidates.length).toBe(0);
    const rejected = plan.rejectedCandidates.find((r) => r.modelId === "gemini-2.5-flash-preview-tts");
    expect(rejected).toBeTruthy();
    expect(rejected?.reasonCode).toBe("INCOMPATIBLE_OUTPUT_MODALITY");
    expect(rejected?.rejectionScope).toBe("model");
    expect(rejected?.isPermanent).toBe(true);
  });

  it("3. Sibling text models remain healthy and eligible when a TTS model fails", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_gemini', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES
           ('pm_tts', 'p_gemini', 'gemini-2.5-flash-preview-tts', 'TTS', 128000, 1, 0, 1, 0, 1, 'text_to_speech', 1),
           ('pm_flash', 'p_gemini', 'gemini-2.5-flash', 'Flash', 1048576, 1, 0, 1, 1, 0, 'general_text', 1)`
      )
      .run();

    // Trigger failure on the TTS model
    await recordModelFailure({
      db,
      providerId: "p_gemini",
      modelId: "gemini-2.5-flash-preview-tts",
      category: "incompatible_output_modality",
      httpStatus: 400,
      retryAfterSeconds: null,
      message: "The requested combination of response modalities (TEXT) is not supported",
    });

    // Select candidates for research_synthesis
    const plan = await selectModelCandidatesForTask(db, "research_synthesis");
    expect(plan.candidates.length).toBe(1);
    expect(plan.candidates[0].modelId).toBe("gemini-2.5-flash");
    expect(plan.candidates[0].healthStatus).toBe("healthy");
  });

  it("4. Gemma models are rejected from JSON tasks (NO_JSON_SUPPORT) without breaking provider health", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_gemini', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES
           ('pm_gemma1', 'p_gemini', 'gemma-4-26b-a4b-it', 'Gemma 26B', 128000, 0, 0, 1, 1, 0, 'open_weights_text', 1),
           ('pm_gemma2', 'p_gemini', 'gemma-4-31b-it', 'Gemma 31B', 128000, 0, 0, 1, 1, 0, 'open_weights_text', 1),
           ('pm_flash', 'p_gemini', 'gemini-2.5-flash', 'Gemini Flash', 1048576, 1, 0, 1, 1, 0, 'general_text', 1)`
      )
      .run();

    // research_synthesis requires structured JSON output
    const plan = await selectModelCandidatesForTask(db, "research_synthesis");
    expect(plan.candidates.length).toBe(1);
    expect(plan.candidates[0].modelId).toBe("gemini-2.5-flash");

    const rejectedGemma1 = plan.rejectedCandidates.find((r) => r.modelId === "gemma-4-26b-a4b-it");
    expect(rejectedGemma1).toBeTruthy();
    expect(rejectedGemma1?.reasonCode).toBe("NO_JSON_SUPPORT");
    expect(rejectedGemma1?.rejectionScope).toBe("model");

    // But for a non-JSON task (like article_drafting), Gemma is eligible
    const plainPlan = await selectModelCandidatesForTask(db, "article_drafting");
    const eligibleGemma = plainPlan.candidates.find((c) => c.modelId === "gemma-4-26b-a4b-it");
    expect(eligibleGemma).toBeTruthy();
  });

  it("5. Genuine 429 rate limit sets PROVIDER_RATE_LIMITED provider cooldown", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_rate', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES ('pm_f', 'p_rate', 'gemini-2.5-flash', 'Flash', 1048576, 1, 0, 1, 1, 0, 'general_text', 1)`
      )
      .run();

    await recordModelFailure({
      db,
      providerId: "p_rate",
      modelId: "gemini-2.5-flash",
      category: "rate_limit",
      httpStatus: 429,
      retryAfterSeconds: 60,
      message: "Resource has been exhausted (e.g. check quota / rate limit)",
    });

    const ph = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_rate'").first<any>();
    expect(ph.status).toBe("rate_limited");
    expect(ph.cooldown_until).toBeTruthy();

    // Gate should evaluate to PROVIDER_RATE_LIMITED
    const gate = evaluateModelAttemptGate({
      nowIso: new Date().toISOString(),
      providerEnabled: 1,
      modelEnabled: 1,
      providerHealthStatus: ph.status,
      providerCooldownUntil: ph.cooldown_until,
      providerLastError: ph.last_error_message,
      hasModelHealthTable: true,
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reasonCode).toBe("PROVIDER_RATE_LIMITED");
    expect(gate.rejectionScope).toBe("provider");
  });

  it("6. Genuine quota exhaustion sets PROVIDER_QUOTA_EXHAUSTED and preserves reset timestamp", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_quota', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await recordModelFailure({
      db,
      providerId: "p_quota",
      modelId: "gemini-2.5-flash",
      category: "daily_quota",
      httpStatus: 429,
      retryAfterSeconds: 3600,
      message: "Daily quota limit reached for this account",
    });

    const ph = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_quota'").first<any>();
    expect(ph.status).toBe("quota_exhausted");
    expect(ph.cooldown_until).toBeTruthy();

    const gate = evaluateModelAttemptGate({
      nowIso: new Date().toISOString(),
      providerEnabled: 1,
      modelEnabled: 1,
      providerHealthStatus: ph.status,
      providerCooldownUntil: ph.cooldown_until,
      providerLastError: ph.last_error_message,
      hasModelHealthTable: true,
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reasonCode).toBe("PROVIDER_QUOTA_EXHAUSTED");
    expect(gate.rejectionScope).toBe("provider");
  });

  it("7. Model 404 does not poison sibling models", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_gem', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES
           ('pm_404', 'p_gem', 'gemini-nonexistent-model', 'Nonexistent', 128000, 1, 0, 1, 1, 0, 'general_text', 1),
           ('pm_real', 'p_gem', 'gemini-2.5-flash', 'Real Model', 1048576, 1, 0, 1, 1, 0, 'general_text', 1)`
      )
      .run();

    await recordModelFailure({
      db,
      providerId: "p_gem",
      modelId: "gemini-nonexistent-model",
      category: "model_unavailable",
      httpStatus: 404,
      retryAfterSeconds: null,
      message: "Model models/gemini-nonexistent-model not found",
    });

    const ph = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_gem'").first<any>();
    expect(ph?.status || "healthy").toBe("healthy");
    expect(ph?.cooldown_until || null).toBe(null);

    const plan = await selectModelCandidatesForTask(db, "article_outline");
    expect(plan.candidates.length).toBe(1);
    expect(plan.candidates[0].modelId).toBe("gemini-2.5-flash");
  });

  it("8. Model-specific invalid request does not poison sibling models", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_req', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES
           ('pm_m1', 'p_req', 'model-with-param-issue', 'M1', 128000, 1, 0, 1, 1, 0, 'general_text', 1),
           ('pm_m2', 'p_req', 'gemini-2.5-flash', 'Flash', 1048576, 1, 0, 1, 1, 0, 'general_text', 1)`
      )
      .run();

    await recordModelFailure({
      db,
      providerId: "p_req",
      modelId: "model-with-param-issue",
      category: "invalid_request",
      httpStatus: 400,
      retryAfterSeconds: null,
      message: "Invalid request payload for this specific model architecture",
    });

    const ph = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_req'").first<any>();
    expect(ph?.status || "healthy").toBe("healthy");
    expect(ph?.cooldown_until || null).toBe(null);

    const plan = await selectModelCandidatesForTask(db, "article_outline");
    expect(plan.candidates.length).toBe(1);
    expect(plan.candidates[0].modelId).toBe("gemini-2.5-flash");
  });

  it("9. Global auth failure sets PROVIDER_AUTHENTICATION_FAILED", async () => {
    const gate = evaluateModelAttemptGate({
      nowIso: new Date().toISOString(),
      providerEnabled: 1,
      modelEnabled: 1,
      providerHealthStatus: "invalid_api_key",
      providerCooldownUntil: null,
      hasModelHealthTable: true,
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reasonCode).toBe("PROVIDER_AUTHENTICATION_FAILED");
    expect(gate.rejectionScope).toBe("provider");
    expect(gate.isPermanent).toBe(true);
  });

  it("10. Cooldown history and failure events are preserved in database tables", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_hist', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await recordModelFailure({
      db,
      providerId: "p_hist",
      modelId: "gemini-2.5-flash",
      category: "rate_limit",
      httpStatus: 429,
      retryAfterSeconds: 30,
      message: "Too Many Requests",
    });

    const ph = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_hist'").first<any>();
    expect(ph.rate_limit_events).toBeGreaterThanOrEqual(1);
    expect(ph.daily_failures).toBeGreaterThanOrEqual(1);

    const mh = await db.prepare("SELECT * FROM model_health WHERE provider_id = 'p_hist' AND model_id = 'gemini-2.5-flash'").first<any>();
    expect(mh.failure_count).toBeGreaterThanOrEqual(1);
    expect(mh.circuit_state).toBe("open");
  });

  it("11. sanitizeIncorrectProviderCooldowns clears TTS/modality cooldowns but preserves genuine 429/quota cooldowns", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const futureIso = new Date(Date.now() + 3600000).toISOString();

    // Insert providers first to satisfy foreign key constraints
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, is_enabled)
         VALUES
           ('p_tainted_tts', 'p1', 'P1', 'gemini', 'https://example.com', 'free_tier', 1),
           ('p_genuine_rate', 'p2', 'P2', 'gemini', 'https://example.com', 'free_tier', 1),
           ('p_genuine_quota', 'p3', 'P3', 'gemini', 'https://example.com', 'free_tier', 1)`
      )
      .run();

    // Provider 1: Tainted by TTS modality error (Should be auto-healed)
    await db
      .prepare(
        `INSERT INTO provider_health (provider_id, status, cooldown_until, last_error_code, last_error_message)
         VALUES ('p_tainted_tts', 'temporarily_unavailable', ?, 400, 'The requested combination of response modalities (TEXT) is not supported by the model')`
      )
      .bind(futureIso)
      .run();

    // Provider 2: Genuine 429 rate limit (Must NOT be cleared)
    await db
      .prepare(
        `INSERT INTO provider_health (provider_id, status, cooldown_until, last_error_code, last_error_message)
         VALUES ('p_genuine_rate', 'rate_limited', ?, 429, 'Rate limit exceeded: 15 RPM for free tier')`
      )
      .bind(futureIso)
      .run();

    // Provider 3: Genuine quota exhaustion (Must NOT be cleared)
    await db
      .prepare(
        `INSERT INTO provider_health (provider_id, status, cooldown_until, last_error_code, last_error_message)
         VALUES ('p_genuine_quota', 'quota_exhausted', ?, 429, 'Quota exceeded: Resource has been exhausted')`
      )
      .bind(futureIso)
      .run();

    const result = await sanitizeIncorrectProviderCooldowns(db);
    expect(result.recoveredCount).toBe(1);
    expect(result.recoveredProviders).toEqual(["p_tainted_tts"]);

    const p1 = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_tainted_tts'").first<any>();
    expect(p1.cooldown_until).toBe(null);
    expect(p1.status).toBe("healthy");

    const p2 = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_genuine_rate'").first<any>();
    expect(p2.cooldown_until).toBe(futureIso);
    expect(p2.status).toBe("rate_limited");

    const p3 = await db.prepare("SELECT * FROM provider_health WHERE provider_id = 'p_genuine_quota'").first<any>();
    expect(p3.cooldown_until).toBe(futureIso);
    expect(p3.status).toBe("quota_exhausted");
  });

  it("12. Free-only task routing remains strictly enforced", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_paid', 'openai', 'OpenAI', 'openai', 'https://api.openai.com/v1', 'pay_as_you_go', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES ('pm_gpt', 'p_paid', 'gpt-4o', 'GPT-4o', 128000, 1, 0, 0, 1, 0, 'general_text', 1)`
      )
      .run();

    const plan = await selectModelCandidatesForTask(db, "research_synthesis");
    expect(plan.candidates.length).toBe(0);
    const rejected = plan.rejectedCandidates.find((r) => r.modelId === "gpt-4o");
    expect(rejected).toBeTruthy();
    expect(rejected?.reasonCode).toBe("PAID_BLOCKED_FREE_ONLY");
  });

  it("13. Research synthesis failover succeeds across eligible text models", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p_multi', 'google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES
           ('pm1', 'p_multi', 'gemini-2.5-flash-preview-tts', 'TTS Model', 128000, 1, 0, 1, 0, 1, 'text_to_speech', 1),
           ('pm2', 'p_multi', 'gemma-4-26b-a4b-it', 'Gemma Model', 128000, 0, 0, 1, 1, 0, 'open_weights_text', 1),
           ('pm3', 'p_multi', 'gemini-2.5-flash', 'Flash Model', 1048576, 1, 0, 1, 1, 0, 'general_text', 1),
           ('pm4', 'p_multi', 'gemini-2.5-pro', 'Pro Model', 2097152, 1, 0, 1, 1, 0, 'general_text', 1)`
      )
      .run();

    const plan = await selectModelCandidatesForTask(db, "research_synthesis");

    // Only Flash & Pro support both Text Output AND Structured JSON
    expect(plan.candidates.length).toBe(2);
    const candidateIds = plan.candidates.map((c) => c.modelId);
    expect(candidateIds).toContain("gemini-2.5-flash");
    expect(candidateIds).toContain("gemini-2.5-pro");

    // If flash was already tried in job, failover automatically selects pro
    const excludeSet = new Set(["p_multi::gemini-2.5-flash"]);
    const failoverPlan = await selectModelCandidatesForTask(db, "research_synthesis", { excludeKeys: excludeSet });
    expect(failoverPlan.candidates.length).toBe(1);
    expect(failoverPlan.candidates[0].modelId).toBe("gemini-2.5-pro");
  });

  it("14. GeminiAdapter lists Gemma models with supportsJson=false and selects text-capable target in testConnection", async () => {
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u.includes("/models?")) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-2.5-flash-preview-tts",
                displayName: "Gemini TTS",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemma-4-26b-a4b-it",
                displayName: "Gemma 26B",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-2.5-flash",
                displayName: "Gemini 2.5 Flash",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "OK" }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const adapter = createProviderAdapter({
      id: "p_test",
      name: "Google Gemini",
      slug: "google",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "dummy-key",
      billingTier: "free_tier",
    });

    const models = await adapter.listModels();
    const gemma = models.find((m) => m.modelId === "gemma-4-26b-a4b-it");
    expect(gemma).toBeTruthy();
    expect(gemma?.supportsJson).toBe(false);
    expect(gemma?.supportsTools).toBe(false);
    expect(gemma?.modelPurpose).toBe("open_weights_text");

    // testConnection must skip TTS model and pick a text model (not TTS!)
    const conn = await adapter.testConnection();
    expect(conn.ok).toBe(true);
    expect(conn.sampleModel).not.toBe("gemini-2.5-flash-preview-tts");
  });
});
