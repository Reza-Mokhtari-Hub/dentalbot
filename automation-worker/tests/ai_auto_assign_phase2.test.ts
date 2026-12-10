import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  analyzeAutoModelAssignments,
  applyAutoModelAssignments,
  deleteTaskModelPreference,
  listTaskModelPreferences,
  upsertTaskModelPreference,
} from "../src/ai/autoAssign.ts";
import { orchestrateAiTask, type OrchestrationProgressEvent } from "../src/ai/orchestrator.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { WorkerEnv } from "../src/types.ts";

const MIGRATION_FILES = [
  "0001_init.sql",
  "0002_bot_auth.sql",
  "0003_author_logs_weekly.sql",
  "0004_ai_orchestration.sql",
  "0005_step_execution_visibility.sql",
  "0006_model_modalities.sql",
  "0007_workflow_continuation_reliability.sql",
  "0008_submission_verification_and_quality_gate.sql",
  "0009_quality_explainability.sql",
  "0010_database_storage_cleanup.sql",
  "0011_long_article_pipeline.sql",
  "0012_task_model_preferences.sql",
  "0013_model_benchmarks.sql",
  "0014_image_diagnostics_and_section_counts.sql",
];

const ALL_MIGRATIONS = MIGRATION_FILES.map((file) =>
  fs.readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8")
).join("\n");

const MASTER_KEY = "phase2-master-encryption-key-32-bytes!";

async function createPhase2Env(): Promise<WorkerEnv> {
  const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
  await ensureAutomationSeedData(db);
  return {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: "phase2-hmac-secret-0123456789",
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_phase2_test_token",
  };
}

async function seedProvider(
  env: WorkerEnv,
  opts: {
    id: string;
    slug?: string;
    name?: string;
    protocol?: "gemini" | "openai_compatible" | "anthropic_messages" | "cloudflare_ai";
    billingTier?: string;
    apiKey?: string;
    healthStatus?: string;
  }
) {
  const rawKey = opts.apiKey ?? "sk-test-phase2-key-1234567890";
  const enc = await encryptSecret(rawKey, env.ENCRYPTION_MASTER_KEY || "");
  await env.DB.prepare(
    `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
     VALUES (?, ?, ?, ?, 'https://api.example.com/v1', ?, ?, ?, 'sk-***7890', 1)`
  )
    .bind(
      opts.id,
      opts.slug || opts.id,
      opts.name || opts.id,
      opts.protocol || "openai_compatible",
      opts.billingTier || "free_tier",
      enc.ciphertext,
      enc.iv
    )
    .run();

  await env.DB.prepare(
    `INSERT INTO provider_health (provider_id, status, updated_at) VALUES (?, ?, datetime('now', '-5 minutes'))`
  )
    .bind(opts.id, opts.healthStatus || "healthy")
    .run();
}

async function seedModel(
  env: WorkerEnv,
  opts: {
    providerId: string;
    modelId: string;
    displayName?: string;
    contextWindow?: number;
    supportsJson?: number;
    isFreeTier?: number;
    healthStatus?: string;
    healthScore?: number;
    avgLatencyMs?: number;
    circuitState?: string;
    quotaState?: string;
    cooldownUntil?: string | null;
  }
) {
  await env.DB.prepare(
    `INSERT INTO provider_models (
       id, provider_id, model_id, display_name, context_window,
       supports_json, supports_text_output, is_free_tier, is_enabled
     ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 1)`
  )
    .bind(
      `${opts.providerId}-${opts.modelId}`,
      opts.providerId,
      opts.modelId,
      opts.displayName || opts.modelId,
      opts.contextWindow ?? 64000,
      opts.supportsJson ?? 1,
      opts.isFreeTier ?? 1
    )
    .run();

  await env.DB.prepare(
    `INSERT INTO model_health (
       provider_id, model_id, audit_classification, health_status, circuit_state,
       health_score, quota_state, avg_latency_ms, cooldown_until, updated_at
     ) VALUES (?, ?, 'VERIFIED_HEALTHY', ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      opts.providerId,
      opts.modelId,
      opts.healthStatus || "healthy",
      opts.circuitState || "closed",
      opts.healthScore ?? 90,
      opts.quotaState || "AVAILABLE",
      opts.avgLatencyMs ?? 1400,
      opts.cooldownUntil ?? null,
      new Date().toISOString()
    )
    .run();
}

function makeMockAdapter(handlers: {
  generateText?: AIProviderAdapter["generateText"];
  generateStructuredOutput?: (
    modelId: string,
    req: Parameters<AIProviderAdapter["generateStructuredOutput"]>[1]
  ) => Promise<{ data: any; raw: any }>;
}): AIProviderAdapter {
  return {
    getCapabilities: () => ({
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: false,
      supportsUsageHeaders: false,
    }),
    testConnection: async () => ({ ok: true, latencyMs: 10, message: "ok" }),
    listModels: async () => [],
    classifyError: classifyHttpError,
    generateText:
      handlers.generateText ||
      (async () => {
        throw new Error("not used");
      }),
    generateStructuredOutput: (async <T = Record<string, unknown>>(modelId: string, req: any) => {
      if (!handlers.generateStructuredOutput) {
        throw new Error("not used");
      }
      const res = await handlers.generateStructuredOutput(modelId, req);
      return { data: res.data as T, raw: res.raw };
    }) as AIProviderAdapter["generateStructuredOutput"],
  };
}

describe("Phase 2 — AI Model Auto-Assignment & Per-Task Preferences", () => {
  it("1. Analyze matches flagship models to heavy clinical tasks and fast free models to utility tasks without mutating DB", async () => {
    const env = await createPhase2Env();

    await seedProvider(env, { id: "prov-gemini", name: "Google Gemini", protocol: "gemini" });
    await seedProvider(env, { id: "prov-groq", name: "Groq Cloud", protocol: "openai_compatible" });
    await seedProvider(env, { id: "prov-openrouter", name: "OpenRouter", protocol: "openai_compatible", billingTier: "pay_as_you_go" });

    // Heavy flagship healthy free-tier model
    await seedModel(env, {
      providerId: "prov-gemini",
      modelId: "gemini-2.5-pro",
      contextWindow: 128000,
      isFreeTier: 1,
      healthScore: 95,
      avgLatencyMs: 3200,
    });
    // Fast free utility model on Gemini
    await seedModel(env, {
      providerId: "prov-gemini",
      modelId: "gemini-2.0-flash",
      contextWindow: 64000,
      isFreeTier: 1,
      healthScore: 94,
      avgLatencyMs: 900,
    });
    // Heavy + fast models on Groq (diverse provider!)
    await seedModel(env, {
      providerId: "prov-groq",
      modelId: "llama-3.3-70b-versatile",
      contextWindow: 128000,
      isFreeTier: 1,
      healthScore: 92,
      avgLatencyMs: 1900,
    });
    await seedModel(env, {
      providerId: "prov-groq",
      modelId: "llama-3.1-8b-instant",
      contextWindow: 32000,
      isFreeTier: 1,
      healthScore: 95,
      avgLatencyMs: 650,
    });
    // Ineligible models that must be skipped cleanly:
    // a) Paid model while free_only_mode = 1
    await seedModel(env, {
      providerId: "prov-openrouter",
      modelId: "anthropic/claude-3-7-sonnet",
      contextWindow: 200000,
      isFreeTier: 0,
      healthScore: 99,
    });
    // b) Rate-limited model
    await seedModel(env, {
      providerId: "prov-groq",
      modelId: "qwen-2.5-72b-ratelimited",
      contextWindow: 64000,
      isFreeTier: 1,
      healthStatus: "rate_limited",
      quotaState: "RATE_LIMITED",
      circuitState: "open",
      cooldownUntil: new Date(Date.now() + 20 * 60000).toISOString(),
    });
    // c) Non-JSON Gemma on Gemini
    await seedModel(env, {
      providerId: "prov-gemini",
      modelId: "gemma-3-27b-it",
      contextWindow: 32000,
      supportsJson: 0,
      isFreeTier: 1,
    });

    // Level-3 compatibility bonus on gemini-2.5-pro for article_drafting
    await env.DB.prepare(
      `INSERT INTO model_task_compatibility (id, provider_id, model_id, task_key, compatibility_status, compatibility_score, quality_score)
       VALUES ('c1', 'prov-gemini', 'gemini-2.5-pro', 'article_drafting', 'PASSED', 98, 96)`
    ).run();

    const report = await analyzeAutoModelAssignments(env.DB, { maxPerTask: 3 });
    assert.equal(report.totalTasks, 21);
    assert.equal(report.tasksWithRecommendations, 21);
    assert.equal(report.eligiblePoolCount, 4);

    const drafting = report.tasks.find((t) => t.taskKey === "article_drafting")!;
    assert.equal(drafting.taskTier, "heavy_clinical");
    assert.equal(drafting.recommended[0].modelId, "gemini-2.5-pro");
    assert.equal(drafting.recommended[0].preferenceMode, "preferred");
    assert.equal(drafting.recommended.length, 3);
    // Diverse provider fallback check: Groq's 70B should be in fallback chain
    assert.ok(drafting.recommended.some((r) => r.providerId === "prov-groq"));
    // Paid, rate-limited, and non-JSON models must NEVER appear in recommendations
    for (const t of report.tasks) {
      assert.equal(t.recommended.some((r) => r.modelId === "anthropic/claude-3-7-sonnet"), false);
      assert.equal(t.recommended.some((r) => r.modelId === "qwen-2.5-72b-ratelimited"), false);
      assert.equal(t.recommended.some((r) => r.modelId === "gemma-3-27b-it"), false);
    }

    const seo = report.tasks.find((t) => t.taskKey === "seo_optimization")!;
    assert.equal(seo.taskTier, "fast_utility");
    assert.ok(
      seo.recommended[0].modelId === "llama-3.1-8b-instant" || seo.recommended[0].modelId === "gemini-2.0-flash",
      `Expected fast free model first for SEO, got ${seo.recommended[0].modelId}`
    );

    // Ensure analyze did not mutate D1
    const prefRows = await listTaskModelPreferences(env.DB);
    assert.equal(prefRows.length, 0);
  });

  it("2. Apply persists preferences & routes, preserves manual pins & exclusions, and selection.ts respects ranking + failover", async () => {
    const env = await createPhase2Env();

    await seedProvider(env, { id: "prov-a", name: "Provider A", protocol: "gemini" });
    await seedProvider(env, { id: "prov-b", name: "Provider B", protocol: "openai_compatible" });

    await seedModel(env, { providerId: "prov-a", modelId: "gemini-2.5-pro", contextWindow: 128000, healthScore: 95 });
    await seedModel(env, { providerId: "prov-a", modelId: "gemini-2.0-flash", contextWindow: 64000, healthScore: 90, avgLatencyMs: 800 });
    await seedModel(env, { providerId: "prov-b", modelId: "llama-3.3-70b-versatile", contextWindow: 128000, healthScore: 92, avgLatencyMs: 1600 });

    // Manual pin on medical_accuracy_review -> llama-3.3-70b-versatile
    await upsertTaskModelPreference(env.DB, {
      taskKey: "medical_accuracy_review",
      providerId: "prov-b",
      modelId: "llama-3.3-70b-versatile",
      preferenceMode: "pinned",
      priorityRank: 1,
      assignedBy: "manual",
    });
    // Manual exclusion on article_drafting -> gemini-2.0-flash
    await upsertTaskModelPreference(env.DB, {
      taskKey: "article_drafting",
      providerId: "prov-a",
      modelId: "gemini-2.0-flash",
      preferenceMode: "excluded",
      assignedBy: "manual",
    });

    const applied = await applyAutoModelAssignments(env.DB, {
      maxPerTask: 3,
      overrideManual: false,
      syncRoutes: true,
    });
    assert.equal(applied.updatedTasks, 21);
    assert.ok(applied.totalPreferencesWritten > 21);

    // Manual pin preserved at rank 1 for medical_accuracy_review
    const medPrefs = await listTaskModelPreferences(env.DB, "medical_accuracy_review");
    assert.equal(medPrefs[0].model_id, "llama-3.3-70b-versatile");
    assert.equal(medPrefs[0].preference_mode, "pinned");
    assert.equal(medPrefs[0].assigned_by, "manual");
    assert.ok(medPrefs.some((p) => p.preference_mode === "fallback" && p.assigned_by === "auto"));

    // Selection engine rejects excluded model for article_drafting and orders preferred -> fallback
    const draftPlan = await selectModelCandidatesForTask(env.DB, "article_drafting");
    assert.ok(
      draftPlan.rejectedCandidates.some(
        (r) => r.modelId === "gemini-2.0-flash" && r.reasonCode === "EXCLUDED_BY_PREFERENCE"
      )
    );
    assert.equal(draftPlan.candidates[0].modelId, "gemini-2.5-pro");
    assert.equal(draftPlan.candidates[0].preferenceMode, "preferred");

    // Selection engine places pinned manual model #1 for medical_accuracy_review
    const medPlan1 = await selectModelCandidatesForTask(env.DB, "medical_accuracy_review");
    assert.equal(medPlan1.candidates[0].modelId, "llama-3.3-70b-versatile");
    assert.equal(medPlan1.candidates[0].preferenceMode, "pinned");

    // Simulate runtime rate-limit on pinned model -> selection must gate it and fail over to #2 fallback cleanly!
    const cooldownIso = new Date(Date.now() + 20 * 60000).toISOString();
    await env.DB.prepare(
      `UPDATE model_health SET health_status = 'rate_limited', quota_state = 'RATE_LIMITED', circuit_state = 'open',
       last_error_category = 'rate_limit', cooldown_until = ?, updated_at = ?
       WHERE provider_id = 'prov-b' AND model_id = 'llama-3.3-70b-versatile'`
    )
      .bind(cooldownIso, new Date().toISOString())
      .run();

    const medPlanAfterFailure = await selectModelCandidatesForTask(env.DB, "medical_accuracy_review");
    assert.ok(
      medPlanAfterFailure.candidates.length >= 1,
      "Fallback candidates must remain available when pinned model hits rate limit"
    );
    assert.notEqual(medPlanAfterFailure.candidates[0].modelId, "llama-3.3-70b-versatile");
    assert.equal(medPlanAfterFailure.candidates[0].modelId, "gemini-2.5-pro");

    // Delete auto-only preferences preserves manual pin and manual exclusion
    const delRes = await deleteTaskModelPreference(env.DB, { autoOnly: true });
    assert.ok(delRes.deletedCount > 0);
    const remainingMed = await listTaskModelPreferences(env.DB, "medical_accuracy_review");
    assert.equal(remainingMed.length, 1);
    assert.equal(remainingMed[0].model_id, "llama-3.3-70b-versatile");
    const remainingDraft = await listTaskModelPreferences(env.DB, "article_drafting");
    assert.equal(remainingDraft.length, 1);
    assert.equal(remainingDraft[0].preference_mode, "excluded");
  });

  it("3. HTTP endpoints /api/v1/ai/auto-assign/* and /api/v1/ai/tasks/:taskKey/preferences CRUD end-to-end", async () => {
    const env = await createPhase2Env();
    await seedProvider(env, { id: "prov-g", name: "Gemini", protocol: "gemini" });
    await seedProvider(env, { id: "prov-o", name: "OpenAI Compat", protocol: "openai_compatible" });
    await seedModel(env, { providerId: "prov-g", modelId: "gemini-2.5-pro", contextWindow: 128000, healthScore: 94 });
    await seedModel(env, { providerId: "prov-o", modelId: "qwen-2.5-72b", contextWindow: 64000, healthScore: 89 });

    const callApi = async (path: string, method = "GET", body?: unknown) => {
      const req = new Request(`https://worker.local${path}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const res = await handleWorkerRequest(req, env, { skipHmacForTrustedInProcess: true });
      const data = await res.json() as any;
      return { status: res.status, data };
    };

    // 1. Analyze via HTTP
    const analyzeRes = await callApi("/api/v1/ai/auto-assign/analyze", "POST", { maxPerTask: 2 });
    assert.equal(analyzeRes.status, 200);
    assert.equal(analyzeRes.data.success, true);
    assert.equal(analyzeRes.data.report.totalTasks, 21);

    // 2. Apply via HTTP
    const applyRes = await callApi("/api/v1/ai/auto-assign/apply", "POST", { maxPerTask: 2 });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.data.success, true);
    assert.equal(applyRes.data.result.updatedTasks, 21);

    // 3. GET /api/v1/ai/tasks includes preferences
    const tasksRes = await callApi("/api/v1/ai/tasks", "GET");
    assert.equal(tasksRes.status, 200);
    const outlineTask = tasksRes.data.tasks.find((t: any) => t.taskKey === "article_outline");
    assert.ok(Array.isArray(outlineTask.preferences) && outlineTask.preferences.length >= 1);

    // 4. PUT /api/v1/ai/tasks/:taskKey/preferences (Pin qwen for title_generation)
    const putPrefRes = await callApi("/api/v1/ai/tasks/title_generation/preferences", "PUT", {
      providerId: "prov-o",
      modelId: "qwen-2.5-72b",
      preferenceMode: "pinned",
      priorityRank: 1,
    });
    assert.equal(putPrefRes.status, 200);
    assert.equal(putPrefRes.data.preference.preference_mode, "pinned");

    // 5. Verify candidates endpoint reflects preferenceMode
    const candRes = await callApi("/api/v1/ai/tasks/title_generation/candidates", "GET");
    assert.equal(candRes.status, 200);
    assert.equal(candRes.data.candidates[0].modelId, "qwen-2.5-72b");
    assert.equal(candRes.data.candidates[0].preferenceMode, "pinned");

    // 6. DELETE single preference via query params
    const delSingleRes = await callApi(
      "/api/v1/ai/tasks/title_generation/preferences?providerId=prov-o&modelId=qwen-2.5-72b",
      "DELETE"
    );
    assert.equal(delSingleRes.status, 200);
    assert.equal(delSingleRes.data.deletedCount, 1);
    assert.equal(
      delSingleRes.data.preferences.some((p: any) => p.model_id === "qwen-2.5-72b"),
      false
    );

    // 7. DELETE /api/v1/ai/auto-assign clears auto-assigned rows
    const delAutoRes = await callApi("/api/v1/ai/auto-assign?autoOnly=true", "DELETE");
    assert.equal(delAutoRes.status, 200);
    assert.ok(delAutoRes.data.deletedCount > 0);

    // 8. Validation errors: unknown task key -> 400, unknown provider -> 404
    const badTask = await callApi("/api/v1/ai/tasks/not_a_real_task/preferences", "GET");
    assert.equal(badTask.status, 400);
    const badProv = await callApi("/api/v1/ai/tasks/article_drafting/preferences", "PUT", {
      providerId: "missing-prov",
      modelId: "m1",
      preferenceMode: "preferred",
    });
    assert.equal(badProv.status, 404);
  });

  it("4. HARD PRIORITY: lower-scored preferred model ALWAYS ranks and runs before a higher-scored non-preferred auto model", async () => {
    const env = await createPhase2Env();
    await seedProvider(env, { id: "prov-pref", name: "Preferred Prov", protocol: "openai_compatible" });
    await seedProvider(env, { id: "prov-auto", name: "Auto High Score Prov", protocol: "gemini" });

    // Lower-scored preferred model (slower, lower healthScore, weaker compat/quality)
    await seedModel(env, {
      providerId: "prov-pref",
      modelId: "preferred-slower-model",
      contextWindow: 32000,
      healthScore: 38,
      avgLatencyMs: 18000,
    });
    await env.DB.prepare(
      `INSERT INTO model_task_compatibility (id, provider_id, model_id, task_key, compatibility_status, compatibility_score, quality_score)
       VALUES ('compat-pref-low', 'prov-pref', 'preferred-slower-model', 'topic_selection', 'PARTIALLY_PASSED', 40, 35)`
    ).run();
    // Higher-scored non-preferred auto model (PASSED compat 100, fast 350ms, health 99)
    await seedModel(env, {
      providerId: "prov-auto",
      modelId: "auto-high-score-pro",
      contextWindow: 128000,
      healthScore: 99,
      avgLatencyMs: 350,
    });
    await env.DB.prepare(
      `INSERT INTO model_task_compatibility (id, provider_id, model_id, task_key, compatibility_status, compatibility_score, quality_score)
       VALUES ('compat-auto-hi', 'prov-auto', 'auto-high-score-pro', 'topic_selection', 'PASSED', 100, 99)`
    ).run();

    await upsertTaskModelPreference(env.DB, {
      taskKey: "topic_selection",
      providerId: "prov-pref",
      modelId: "preferred-slower-model",
      preferenceMode: "preferred",
      priorityRank: 1,
      assignedBy: "manual",
    });

    const plan = await selectModelCandidatesForTask(env.DB, "topic_selection");
    assert.equal(plan.candidates[0].modelId, "preferred-slower-model");
    assert.equal(plan.candidates[1].modelId, "auto-high-score-pro");
    assert.ok(
      plan.candidates[0].selectionScore < plan.candidates[1].selectionScore,
      `Expected lower total score on preferred (${plan.candidates[0].selectionScore}) than auto (${plan.candidates[1].selectionScore})`
    );

    const calls: string[] = [];
    const res = await orchestrateAiTask<{ topic: string }>({
      env,
      taskType: "topic_selection",
      jobId: "job-hard-prio-1",
      structured: true,
      skipOutputValidation: true,
      request: {
        systemPrompt: "JSON",
        userPrompt: "Pick a topic",
        jsonMode: true,
      },
      adapterFactory: () =>
        makeMockAdapter({
          generateStructuredOutput: async (modelId) => {
            calls.push(modelId);
            return {
              data: { topic: "ترمیم کامپوزیت دندان" },
              raw: {
                text: '{"topic":"ترمیم کامپوزیت دندان"}',
                modelId,
                providerId: "prov-pref",
                promptTokens: 50,
                completionTokens: 40,
                totalTokens: 90,
                estimatedCostUsd: 0,
                isCostEstimated: true,
                latencyMs: 50,
              },
            };
          },
        }),
    });

    assert.equal(res.modelId, "preferred-slower-model");
    assert.equal(res.preferenceRank, 1);
    assert.equal(res.preferenceMode, "preferred");
    assert.equal(res.fallbackUsed, false);
    assert.deepEqual(calls, ["preferred-slower-model"]);
  });

  it("5. Cooldown/quota failover across ranked preferences -> auto candidate + logs model, preference rank & fallback reason in job_logs and step events", async () => {
    const env = await createPhase2Env();
    await seedProvider(env, { id: "prov-1", name: "Provider 1", protocol: "openai_compatible" });
    await seedProvider(env, { id: "prov-2", name: "Provider 2", protocol: "openai_compatible" });
    await seedProvider(env, { id: "prov-3", name: "Provider 3", protocol: "gemini" });

    // Rank #1 preferred model is quota-exhausted in future
    await seedModel(env, {
      providerId: "prov-1",
      modelId: "pref-rank1-exhausted",
      healthScore: 95,
      healthStatus: "quota_exhausted",
      quotaState: "QUOTA_EXHAUSTED",
      circuitState: "open",
      cooldownUntil: new Date(Date.now() + 30 * 60000).toISOString(),
    });
    // Rank #2 fallback preference (healthy)
    await seedModel(env, {
      providerId: "prov-2",
      modelId: "fallback-rank2-model",
      healthScore: 76,
    });
    // Rank #none unpreferred auto candidate (highest raw score)
    await seedModel(env, {
      providerId: "prov-3",
      modelId: "auto-ranknone-model",
      healthScore: 98,
    });

    await upsertTaskModelPreference(env.DB, {
      taskKey: "faq_generation",
      providerId: "prov-1",
      modelId: "pref-rank1-exhausted",
      preferenceMode: "preferred",
      priorityRank: 1,
      assignedBy: "manual",
    });
    await upsertTaskModelPreference(env.DB, {
      taskKey: "faq_generation",
      providerId: "prov-2",
      modelId: "fallback-rank2-model",
      preferenceMode: "fallback",
      priorityRank: 2,
      assignedBy: "manual",
    });

    const progressEvents: OrchestrationProgressEvent[] = [];
    const runRes1 = await orchestrateAiTask<{ faqs: Array<{ q: string; a: string }> }>({
      env,
      taskType: "faq_generation",
      jobId: "job-fallback-log-1",
      structured: true,
      skipOutputValidation: true,
      onProgress: (evt) => {
        progressEvents.push(evt);
      },
      request: {
        systemPrompt: "JSON",
        userPrompt: "FAQs",
        jsonMode: true,
      },
      adapterFactory: (cfg) =>
        makeMockAdapter({
          generateStructuredOutput: async (modelId) => ({
            data: { faqs: [{ q: "سوال", a: "پاسخ" }] },
            raw: {
              text: '{"faqs":[{"q":"سوال","a":"پاسخ"}]}',
              modelId,
              providerId: cfg.id,
              promptTokens: 30,
              completionTokens: 30,
              totalTokens: 60,
              estimatedCostUsd: 0,
              isCostEstimated: true,
              latencyMs: 30,
            },
          }),
        }),
    });

    assert.equal(runRes1.modelId, "fallback-rank2-model");
    assert.equal(runRes1.preferenceRank, 2);
    assert.equal(runRes1.preferenceMode, "fallback");
    assert.equal(runRes1.fallbackUsed, true);
    assert.ok(runRes1.fallbackReason?.includes("pref-rank1-exhausted"));

    const completedEvt = progressEvents.find((e) => e.phase === "ai_request_completed")!;
    assert.equal(completedEvt.modelId, "fallback-rank2-model");
    assert.equal(completedEvt.preferenceRank, 2);
    assert.equal(completedEvt.fallbackUsed, true);
    assert.ok(completedEvt.fallbackReason?.includes("MODEL_COOLDOWN"));

    const logs = await env.DB
      .prepare("SELECT * FROM job_logs WHERE job_id = 'job-fallback-log-1' ORDER BY created_at ASC")
      .all<Record<string, any>>();
    const selLog = logs.results.find((l) => l.category === "model_selection");
    const execLog = logs.results.find((l) => l.category === "model_execution");
    assert.ok(selLog, "job_logs must contain model_selection skip log");
    assert.ok(execLog, "job_logs must contain model_execution completion log");
    const execDetails = JSON.parse(String(execLog!.details_json || "{}"));
    assert.equal(execDetails.model_id, "fallback-rank2-model");
    assert.equal(execDetails.preference_rank, 2);
    assert.equal(execDetails.fallback_used, true);
    assert.ok(String(execDetails.fallback_reason).includes("pref-rank1-exhausted"));

    // Now put rank #2 in cooldown too -> auto candidate must run!
    await env.DB.prepare(
      `UPDATE model_health SET health_status = 'rate_limited', circuit_state = 'open',
       cooldown_until = ?, updated_at = ? WHERE provider_id = 'prov-2' AND model_id = 'fallback-rank2-model'`
    )
      .bind(new Date(Date.now() + 20 * 60000).toISOString(), new Date().toISOString())
      .run();

    const runRes2 = await orchestrateAiTask<{ faqs: Array<{ q: string; a: string }> }>({
      env,
      taskType: "faq_generation",
      jobId: "job-fallback-log-2",
      structured: true,
      skipOutputValidation: true,
      request: { systemPrompt: "JSON", userPrompt: "FAQs", jsonMode: true },
      adapterFactory: (cfg) =>
        makeMockAdapter({
          generateStructuredOutput: async (modelId) => ({
            data: { faqs: [{ q: "سوال", a: "پاسخ" }] },
            raw: {
              text: '{"faqs":[{"q":"سوال","a":"پاسخ"}]}',
              modelId,
              providerId: cfg.id,
              promptTokens: 20,
              completionTokens: 20,
              totalTokens: 40,
              estimatedCostUsd: 0,
              isCostEstimated: true,
              latencyMs: 25,
            },
          }),
        }),
    });

    assert.equal(runRes2.modelId, "auto-ranknone-model");
    assert.equal(runRes2.preferenceRank, null);
    assert.equal(runRes2.fallbackUsed, true);
    assert.ok(runRes2.fallbackReason?.includes("fallback-rank2-model"));
  });

  it("6. Preferred model recovers and runs FIRST again via half-open probe on next job as soon as cooldown expires", async () => {
    const env = await createPhase2Env();
    await seedProvider(env, { id: "prov-pref", name: "Pref Prov", protocol: "openai_compatible" });
    await seedProvider(env, { id: "prov-auto", name: "Auto Prov", protocol: "gemini" });

    const cooldownUntil = new Date(Date.now() + 60_000).toISOString();
    await seedModel(env, {
      providerId: "prov-pref",
      modelId: "pref-recover-model",
      healthScore: 40,
      healthStatus: "rate_limited",
      quotaState: "RATE_LIMITED",
      circuitState: "open",
      cooldownUntil,
    });
    await seedModel(env, {
      providerId: "prov-auto",
      modelId: "auto-backup-model",
      healthScore: 97,
    });

    await upsertTaskModelPreference(env.DB, {
      taskKey: "article_outline",
      providerId: "prov-pref",
      modelId: "pref-recover-model",
      preferenceMode: "preferred",
      priorityRank: 1,
      assignedBy: "manual",
    });

    const adapterFactory = (cfg: { id: string }): AIProviderAdapter =>
      makeMockAdapter({
        generateStructuredOutput: async (modelId) => ({
          data: { sections: [{ heading: "مقدمه", goal: "توضیح" }] },
          raw: {
            text: '{"sections":[{"heading":"مقدمه","goal":"توضیح"}]}',
            modelId,
            providerId: cfg.id,
            promptTokens: 20,
            completionTokens: 20,
            totalTokens: 40,
            estimatedCostUsd: 0,
            isCostEstimated: true,
            latencyMs: 25,
          },
        }),
      });

    // Job 1 while cooldown active -> auto backup runs
    const job1 = await orchestrateAiTask({
      env,
      taskType: "article_outline",
      jobId: "job-rec-1",
      structured: true,
      skipOutputValidation: true,
      now: new Date(Date.now()),
      request: { systemPrompt: "JSON", userPrompt: "Outline", jsonMode: true },
      adapterFactory,
    });
    assert.equal(job1.modelId, "auto-backup-model");

    // Job 2 after cooldown ends (now = cooldown + 5s) -> preferred model tried FIRST as half-open probe & recovers!
    const job2 = await orchestrateAiTask({
      env,
      taskType: "article_outline",
      jobId: "job-rec-2",
      structured: true,
      skipOutputValidation: true,
      now: new Date(Date.now() + 70_000),
      request: { systemPrompt: "JSON", userPrompt: "Outline", jsonMode: true },
      adapterFactory,
    });
    assert.equal(job2.modelId, "pref-recover-model");
    assert.equal(job2.preferenceRank, 1);

    const mhAfter = await env.DB
      .prepare("SELECT health_status, circuit_state, quota_state, cooldown_until FROM model_health WHERE provider_id = 'prov-pref' AND model_id = 'pref-recover-model'")
      .first<any>();
    assert.equal(mhAfter.health_status, "healthy");
    assert.equal(mhAfter.circuit_state, "closed");
    assert.equal(mhAfter.quota_state, "AVAILABLE");
    assert.equal(mhAfter.cooldown_until, null);
  });

  it("7. Preference survives simulated Worker restart (re-loaded fresh from persistent SQLite D1)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dentalbot-restart-"));
    const dbPath = path.join(tmpDir, "d1.sqlite");

    try {
      {
        const db1 = await createLocalNodeD1Database(dbPath, ALL_MIGRATIONS);
        await ensureAutomationSeedData(db1);
        const env1: WorkerEnv = {
          DB: db1,
          ENCRYPTION_MASTER_KEY: MASTER_KEY,
        };
        await seedProvider(env1, { id: "prov-persist", name: "Persist Prov", protocol: "openai_compatible" });
        await seedProvider(env1, { id: "prov-other", name: "Other Prov", protocol: "gemini" });
        await seedModel(env1, { providerId: "prov-persist", modelId: "persisted-pref-model", healthScore: 70 });
        await seedModel(env1, { providerId: "prov-other", modelId: "other-hi-model", healthScore: 99 });

        await upsertTaskModelPreference(db1, {
          taskKey: "seo_optimization",
          providerId: "prov-persist",
          modelId: "persisted-pref-model",
          preferenceMode: "pinned",
          priorityRank: 1,
          assignedBy: "manual",
        });
      }

      // Fresh DB handle simulating cold Worker restart
      const db2 = await createLocalNodeD1Database(dbPath, "");
      const planAfterRestart = await selectModelCandidatesForTask(db2, "seo_optimization");
      assert.equal(planAfterRestart.candidates[0].modelId, "persisted-pref-model");
      assert.equal(planAfterRestart.candidates[0].preferenceMode, "pinned");
      assert.equal(planAfterRestart.candidates[0].preferenceRank, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("8. Measured Persian (~300w) & long-output (>=600w JSON) benchmarks rank drafting/expansion/rewriting models and cache in D1 without burning quota", async () => {
    const env = await createPhase2Env();
    await seedProvider(env, { id: "prov-a", name: "Provider A", protocol: "openai_compatible" });
    await seedProvider(env, { id: "prov-b", name: "Provider B", protocol: "gemini" });

    // Model A: smaller heuristic name, but strong Persian & >=650w JSON output
    await seedModel(env, {
      providerId: "prov-a",
      modelId: "qwen-balanced-model",
      contextWindow: 64000,
      healthScore: 88,
    });
    // Model B: looks "heavy/pro" by heuristic, but fails Persian ratio & truncates JSON output
    await seedModel(env, {
      providerId: "prov-b",
      modelId: "gemini-2.5-pro",
      contextWindow: 128000,
      healthScore: 94,
    });

    const persianGood = Array.from({ length: 50 }, () => "درمان پوسیدگی عمیق عاج و حفاظت از پالپ زنده با بیوسرامیک دقیق").join(" ");
    const persianLongBlock = Array.from({ length: 120 }, () => "ارزیابی بالینی ایزولاسیون رابردم و انتخاب ماده پوشش‌دهنده پالپ").join(" ");
    const englishBad = "This model mixes lots of English words and fails to stay in clinical Persian language.";

    let adapterCalls = 0;
    const benchmarkAdapterFactory = (cfg: { id: string }): AIProviderAdapter =>
      makeMockAdapter({
        generateText: async (modelId) => {
          adapterCalls += 1;
          const text = modelId === "qwen-balanced-model" ? persianGood : englishBad;
          return {
            text,
            modelId,
            providerId: cfg.id,
            promptTokens: 50,
            completionTokens: 400,
            totalTokens: 450,
            estimatedCostUsd: 0,
            isCostEstimated: true,
            latencyMs: 120,
          };
        },
        generateStructuredOutput: async (modelId) => {
          adapterCalls += 1;
          if (modelId === "qwen-balanced-model") {
            return {
              data: {
                title: "مدیریت پالپ زنده در ترمیم‌های عمیق",
                blocks: [{ type: "paragraph", value: persianLongBlock }],
              },
              raw: {
                text: "{}",
                modelId,
                providerId: cfg.id,
                promptTokens: 60,
                completionTokens: 1200,
                totalTokens: 1260,
                estimatedCostUsd: 0,
                isCostEstimated: true,
                latencyMs: 220,
              },
            };
          }
          return {
            data: {
              title: "Short section",
              blocks: [{ type: "paragraph", value: "Short response only twenty words توضیح مختصر." }],
            },
            raw: {
              text: "{}",
              modelId,
              providerId: cfg.id,
              promptTokens: 60,
              completionTokens: 60,
              totalTokens: 120,
              estimatedCostUsd: 0,
              isCostEstimated: true,
              latencyMs: 100,
            },
          };
        },
      });

    // Run 1: measure & cache benchmarks
    const report1 = await analyzeAutoModelAssignments(env.DB, {
      taskKeys: ["article_drafting", "article_expansion", "article_rewriting"],
      env,
      runBenchmarks: true,
      adapterFactory: benchmarkAdapterFactory,
    });

    assert.equal(adapterCalls, 4, "Should run 2 benchmark calls per eligible model (2 models = 4 calls)");
    assert.equal(report1.benchmarksSummary.newlyMeasuredCount, 2);
    assert.equal(report1.benchmarksSummary.passedBothCount, 1);

    for (const key of ["article_drafting", "article_expansion", "article_rewriting"]) {
      const taskAnalysis = report1.tasks.find((t) => t.taskKey === key)!;
      assert.equal(taskAnalysis.recommended[0].modelId, "qwen-balanced-model");
      assert.equal(taskAnalysis.recommended[0].longOutputOk, true);
      assert.ok((taskAnalysis.recommended[0].persianQualityRatio || 0) >= 0.9);
      assert.ok((taskAnalysis.recommended[0].longOutputMaxWords || 0) >= 600);
    }

    // Run 2: repeat analyze (even with runBenchmarks: true!) MUST hit D1 cache with ZERO new adapter calls
    const callsBeforeRepeat = adapterCalls;
    const report2 = await analyzeAutoModelAssignments(env.DB, {
      taskKeys: ["article_drafting", "article_expansion", "article_rewriting"],
      env,
      runBenchmarks: true,
      adapterFactory: benchmarkAdapterFactory,
    });
    assert.equal(adapterCalls, callsBeforeRepeat, "Cached benchmarks must prevent repeated quota burn");
    assert.equal(report2.benchmarksSummary.newlyMeasuredCount, 0);
    assert.equal(report2.benchmarksSummary.cachedModelsCount, 2);
    const drafting2 = report2.tasks.find((t) => t.taskKey === "article_drafting")!;
    assert.equal(drafting2.recommended[0].modelId, "qwen-balanced-model");
    assert.equal(drafting2.recommended[0].benchmarkFromCache, true);
  });
});
