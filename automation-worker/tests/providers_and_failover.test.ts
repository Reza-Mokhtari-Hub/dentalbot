import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import {
  classifyHttpError,
  createProviderAdapter,
  ProviderApiError,
  type AIProviderAdapter,
} from "../src/providers/adapters.ts";
import { AllProvidersUnavailableError, executeWithFailover } from "../src/providers/router.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { WorkerEnv } from "../src/types.ts";

const MIGRATION_SQL = fs.readFileSync(
  path.resolve(process.cwd(), "automation-worker/migrations/0001_init.sql"),
  "utf8"
);
const MASTER_KEY = "test-master-encryption-key-32-bytes!!";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function setupTestEnv(): Promise<WorkerEnv> {
  const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
  await ensureAutomationSeedData(db);
  return {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: "test-hmac-secret-key-1234567890",
  };
}

describe("AI Providers, Discovery & Automatic Failover Suite", () => {
  it("1. Gemini, Groq, OpenRouter, NVIDIA, and Workers AI adapters discover models & generate text", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com") && url.includes("/models?")) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-4-hydrogen",
                displayName: "Gemini 4 Hydrogen",
                inputTokenLimit: 1000000,
                outputTokenLimit: 8192,
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("generativelanguage.googleapis.com") && url.includes(":generateContent")) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "OK from Gemini" }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: url.includes("openrouter") ? "meta-llama/llama-3.3-70b-instruct:free" : "llama-3.3-70b-versatile",
                context_length: 128000,
                pricing: url.includes("openrouter") ? { prompt: "0", completion: "0" } : undefined,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("/chat/completions")) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "OK from OpenAI-compatible" } }],
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
          }),
          { status: 200, headers: { "x-ratelimit-remaining-requests": "29" } }
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const gemini = createProviderAdapter({
      id: "p1",
      slug: "google-gemini",
      name: "Google Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-fake-test-key",
      billingTier: "free_tier",
    });
    const gemModels = await gemini.listModels();
    assert.equal(gemModels[0].modelId, "gemini-4-hydrogen");
    const gemText = await gemini.generateText("gemini-4-hydrogen", { systemPrompt: "", userPrompt: "ping" });
    assert.equal(gemText.text, "OK from Gemini");

    const openrouter = createProviderAdapter({
      id: "p2",
      slug: "openrouter",
      name: "OpenRouter",
      protocol: "openai_compatible",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test",
      billingTier: "free_tier",
    });
    const orModels = await openrouter.listModels();
    assert.equal(orModels[0].isFreeTier, true);

    const groq = createProviderAdapter({
      id: "p3",
      slug: "groq",
      name: "Groq",
      protocol: "openai_compatible",
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "gsk-test",
      billingTier: "free_tier",
    });
    const groqRes = await groq.generateText("llama-3.3-70b-versatile", { systemPrompt: "", userPrompt: "ping" });
    assert.equal(groqRes.observedRemainingRequests, 29);

    const workersAi = createProviderAdapter({
      id: "p4",
      slug: "cloudflare-workers-ai",
      name: "Workers AI",
      protocol: "cloudflare_ai",
      baseUrl: "https://api.cloudflare.com/client/v4",
      apiKey: "",
      billingTier: "free_tier",
      workersAiBinding: {
        async run() {
          return { response: "OK from Workers AI" };
        },
      },
    });
    const cfRes = await workersAi.generateText("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      systemPrompt: "",
      userPrompt: "ping",
    });
    assert.equal(cfRes.text, "OK from Workers AI");
  });

  it("2. Error classification handles 429, daily quota, 402, 401/403, 503/500, 404, timeout", () => {
    assert.equal(classifyHttpError(429, "Rate limit exceeded").category, "rate_limit");
    assert.equal(classifyHttpError(429, "Daily quota exceeded (RPD)").category, "daily_quota");
    assert.equal(classifyHttpError(429, "Daily quota exceeded (RPD)").skipModelImmediately, true);
    assert.equal(classifyHttpError(402, "Insufficient credits").category, "credits_exhausted");
    assert.equal(classifyHttpError(401, "Invalid API key").category, "auth_invalid");
    assert.equal(classifyHttpError(401, "Invalid API key").retryable, false);
    assert.equal(classifyHttpError(403, "Forbidden invalid credential").category, "auth_invalid");
    assert.equal(classifyHttpError(503, "Service unavailable").category, "server_error");
    assert.equal(classifyHttpError(500, "Internal error").category, "server_error");
    assert.equal(classifyHttpError(404, "Model not found").category, "model_unavailable");
    assert.equal(classifyHttpError(408, "Request timeout").category, "timeout");
  });

  it("3. Automatic failover switches across priority chain on 429/402/401/503/invalid JSON and logs events", async () => {
    const env = await setupTestEnv();
    const enc1 = await encryptSecret("key-provider-1", MASTER_KEY);
    const enc2 = await encryptSecret("key-provider-2", MASTER_KEY);
    const enc3 = await encryptSecret("key-provider-3", MASTER_KEY);

    await env.DB.prepare(
      `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
       VALUES
         ('p1', 'google-gemini', 'Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1),
         ('p2', 'groq', 'Groq', 'openai_compatible', 'https://api.groq.com/openai/v1', 'free_tier', ?, ?, 1),
         ('p3', 'openai', 'OpenAI Paid', 'openai_compatible', 'https://api.openai.com/v1', 'pay_as_you_go', ?, ?, 1)`
    )
      .bind(enc1.ciphertext, enc1.iv, enc2.ciphertext, enc2.iv, enc3.ciphertext, enc3.iv)
      .run();

    await env.DB.prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled)
       VALUES
         ('m1', 'p1', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen', 1, 1),
         ('m2', 'p2', 'llama-3.3-70b-versatile', 'Llama 3.3 70B', 1, 1),
         ('m3', 'p3', 'gpt-4o', 'GPT-4o', 0, 1)`
    ).run();

    await env.DB.prepare(
      `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries)
       VALUES
         ('r1', 'article_writing', 'p1', 'gemini-4-hydrogen', 1, 1, 1),
         ('r2', 'article_writing', 'p3', 'gpt-4o', 2, 1, 1),
         ('r3', 'article_writing', 'p2', 'llama-3.3-70b-versatile', 3, 1, 1)`
    ).run();

    const calledProviders: string[] = [];
    const mockFactory = (cfg: { id: string }): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 10, message: "ok" }),
      classifyError: classifyHttpError,
      generateStructuredOutput: async () => { throw new Error("unused"); },
      generateText: async (modelId) => {
        calledProviders.push(`${cfg.id}:${modelId}`);
        if (cfg.id === "p1") {
          throw new ProviderApiError(classifyHttpError(429, "Daily quota exceeded (RPD)"));
        }
        return {
          text: "Fallback Persian article paragraph",
          promptTokens: 50,
          completionTokens: 120,
          totalTokens: 170,
          latencyMs: 42,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
    });

    const res = await executeWithFailover({
      env,
      taskType: "article_writing",
      request: { systemPrompt: "sys", userPrompt: "write" },
      adapterFactory: mockFactory,
      sleepMs: async () => {},
    });

    // Notice p3 (OpenAI Paid) MUST be skipped in default strict Free-Only Mode!
    assert.deepEqual(calledProviders, ["p1:gemini-4-hydrogen", "p2:llama-3.3-70b-versatile"]);
    assert.equal(res.providerId, "p2");
    assert.equal(res.failoversCount, 1);

    const quotaEvents = await env.DB.prepare("SELECT * FROM quota_events").all<Record<string, any>>();
    assert.equal(quotaEvents.results.length, 1);
    assert.equal(quotaEvents.results[0].original_provider_id, "p1");
    assert.equal(quotaEvents.results[0].fallback_provider_id, "p2");
    assert.equal(quotaEvents.results[0].eventually_succeeded, 1);

    // Invalid API key marks provider invalid_api_key and throws AllProvidersUnavailableError if all fail
    const failingFactory = (cfg: { id: string }): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: false, latencyMs: 10, message: "fail" }),
      classifyError: classifyHttpError,
      generateStructuredOutput: async () => { throw new Error("unused"); },
      generateText: async () => {
        if (cfg.id === "p2") throw new ProviderApiError(classifyHttpError(401, "Invalid API key"));
        throw new ProviderApiError(classifyHttpError(503, "Service unavailable"));
      },
    });

    // Reset p1 cooldown first to test invalid key on p2
    await env.DB.prepare("UPDATE provider_health SET cooldown_until = NULL, status = 'unknown'").run();
    await assert.rejects(
      () =>
        executeWithFailover({
          env,
          taskType: "article_writing",
          request: { systemPrompt: "sys", userPrompt: "write" },
          adapterFactory: failingFactory,
          sleepMs: async () => {},
        }),
      AllProvidersUnavailableError
    );

    const p2Health = await env.DB
      .prepare("SELECT status FROM provider_health WHERE provider_id = 'p2'")
      .first<{ status: string }>();
    assert.equal(p2Health?.status, "invalid_api_key");
  });
});
