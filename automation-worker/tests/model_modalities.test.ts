import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import {
  classifyHttpError,
  createProviderAdapter,
} from "../src/providers/adapters.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import { isProviderWideFailureCategory } from "../src/ai/health.ts";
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

describe("Gemini Model Modality Awareness and TTS Filtering Suite", () => {
  it("1. correctly identifies gemini-2.5-flash-preview-tts as audio-only / incompatible with text output during model discovery", async () => {
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-2.5-flash-preview-tts",
              displayName: "Gemini 2.5 Flash Preview TTS",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/gemini-2.5-flash",
              displayName: "Gemini 2.5 Flash",
              supportedGenerationMethods: ["generateContent"],
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const adapter = createProviderAdapter({
      id: "prov-google",
      name: "Google Gemini",
      slug: "google",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "encrypted-key",
      billingTier: "free_tier",
    });

    const models = await adapter.listModels();
    assert.equal(models.length, 2);

    const ttsModel = models.find((m) => m.modelId === "gemini-2.5-flash-preview-tts");
    assert.ok(ttsModel);
    assert.equal(ttsModel.supportsTextOutput, false);
    assert.equal(ttsModel.supportsAudioOutput, true);
    assert.equal(ttsModel.modelPurpose, "text_to_speech");
    assert.deepEqual(ttsModel.outputModalities, ["audio"]);

    const textModel = models.find((m) => m.modelId === "gemini-2.5-flash");
    assert.ok(textModel);
    assert.equal(textModel.supportsTextOutput, true);
    assert.equal(textModel.supportsAudioOutput, false);
    assert.equal(textModel.modelPurpose, "general_text");
  });

  it("2. classifies response modality 400 error as incompatible_output_modality without breaking provider", () => {
    const errBody = JSON.stringify({
      error: {
        code: 400,
        message: "The requested combination of response modalities (TEXT) is not supported by the model. models/gemini-2.5-flash-preview-tts accepts the following combination of response modalities: AUDIO",
        status: "INVALID_ARGUMENT"
      }
    });

    const classification = classifyHttpError(400, errBody);
    assert.equal(classification.category, "incompatible_output_modality");
    assert.equal(classification.retryable, false);
    assert.equal(isProviderWideFailureCategory(classification.category), false);
  });

  it("3. excludes supportsTextOutput = false models from text editorial tasks like article_outline", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("AIzaTestKey", MASTER_KEY);

    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p1', 'google', 'Google', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES ('m1', 'p1', 'gemini-2.5-flash-preview-tts', 'TTS', 128000, 1, 0, 1, 0, 1, 'text_to_speech', 1)`
      )
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, context_window, supports_json, supports_embeddings, is_free_tier, supports_text_output, supports_audio_output, model_purpose, is_enabled)
         VALUES ('m2', 'p1', 'gemini-2.5-flash', 'Flash', 128000, 1, 0, 1, 1, 0, 'general_text', 1)`
      )
      .run();

    const plan = await selectModelCandidatesForTask(db, "article_outline");
    assert.equal(plan.candidates.length, 1);
    assert.equal(plan.candidates[0].modelId, "gemini-2.5-flash");
  });
});
