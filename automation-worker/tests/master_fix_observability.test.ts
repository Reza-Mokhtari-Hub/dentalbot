import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { analyzeAutoModelAssignments } from "../src/ai/autoAssign.ts";
import { listAllModelBenchmarks, runModelBenchmarksBatch } from "../src/ai/benchmarks.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { createBotSession, syncEnvBootstrapAdmin } from "../src/security/auth.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { VerifiedReference, WorkerEnv } from "../src/types.ts";

const MASTER_KEY = "master-fix-observability-key-32b!!";
const HMAC_SECRET = "master-fix-observability-hmac-secret";

function loadMigrationsUpTo(maxNumber: number): string {
  const dir = new URL("../migrations/", import.meta.url).pathname;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .filter((f) => Number(f.slice(0, 4)) <= maxNumber)
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
}

function makeDistinctPersianProse(seedPrefix: string, sectionIdx: number, targetWords: number): string {
  const verbs = [
    "ارزیابی می‌شود", "تثبیت می‌گردد", "اصلاح می‌شود", "پایش می‌گردد", "گزارش می‌شود",
    "بازبینی می‌گردد", "سنجیده می‌شود", "تعیین می‌گردد", "کنترل می‌شود", "ثبت می‌گردد",
    "تحلیل می‌شود", "تعدیل می‌گردد",
  ];
  const connectors = [
    "در این راستا", "مطابق شواهد", "بر پایه معیارها", "از منظر بالینی", "طبق یافته‌ها",
    "در ادامه روند", "با توجه به ساختار", "در مقایسه عملی", "به شکل مرحله‌ای",
  ];
  const dentalRoots = [
    "عاج", "مینای", "پالپ", "اپکس", "کورونال", "مزیال", "دیستال", "باکال", "لینگوال",
    "پری‌اپیکال", "ایستموس", "کاسپ", "سمنتوم", "فورامن", "تاجی", "کانالی", "رادیوگرافیک", "میکروسکوپی",
  ];
  const paragraphs: string[] = [];
  const wordsPerPara = Math.max(85, Math.ceil(targetWords / 3));
  for (let pIdx = 0; pIdx < 3; pIdx++) {
    const sentences: string[] = [];
    let pWords = 0;
    let k = 0;
    while (pWords < wordsPerPara) {
      const uid = sectionIdx * 1000 + pIdx * 100 + k + 1;
      const rootA = dentalRoots[(sectionIdx * 3 + pIdx * 5 + k) % dentalRoots.length];
      const rootB = dentalRoots[(sectionIdx * 7 + pIdx * 2 + k + 3) % dentalRoots.length];
      const verb = verbs[(sectionIdx + pIdx * 4 + k) % verbs.length];
      const conn = connectors[(sectionIdx * 2 + pIdx * 3 + k) % connectors.length];
      const refIdx = ((sectionIdx + pIdx + k) % 5) + 1;
      const tok1 = `شاخص_${uid}_الف`;
      const tok2 = `مؤلفه_${uid}_ب`;
      const tok3 = `پروتکل_${uid}_ج`;
      const tok4 = `مقیاس_${uid}_د`;
      const val = (10 + (uid % 45)).toLocaleString("fa-IR");
      const sent =
        `${conn} ${tok1} در ناحیه ${rootA} با ${tok2} و محور ${rootB} تحت عنوان ${tok3} به میزان ${val} میلی‌متر از طریق ${tok4} پیرامون ${seedPrefix} ${verb} [${refIdx}].`;
      sentences.push(sent);
      pWords += sent.split(/\s+/).filter(Boolean).length;
      k += 1;
    }
    paragraphs.push(sentences.join(" "));
  }
  return paragraphs.join("\n\n");
}

function makeLedgeVerifiedRefs(): VerifiedReference[] {
  return [
    {
      sourceProvider: "pubmed",
      title: "Management of endodontic canal ledge formation in curved molar root canals: clinical negotiation protocol",
      authors: "Hosseini S, Moradi R",
      journal: "J Endod",
      year: "2025",
      doi: "10.1016/j.joen.2025.01.012",
      pmid: "39501001",
      url: "https://pubmed.ncbi.nlm.nih.gov/39501001/",
      studyType: "Randomized Controlled Trial",
      evidenceRank: 95,
      abstractSnippet: "Pre-curved small K-files with EDTA lubrication achieve 84% ledge bypass in curved molar canals.",
      verified: true,
    },
    {
      sourceProvider: "europe_pmc",
      title: "Etiology and prevention of root canal ledge errors during molar rotary instrumentation",
      authors: "Karimi N, Taheri M",
      journal: "Int Endod J",
      year: "2024",
      doi: "10.1111/iej.14099",
      pmid: "39402002",
      url: "https://pubmed.ncbi.nlm.nih.gov/39402002/",
      studyType: "Systematic Review",
      evidenceRank: 93,
      abstractSnippet: "Loss of glide path and straight-line access are primary predictors of endodontic canal ledge formation.",
      verified: true,
    },
    {
      sourceProvider: "crossref",
      title: "CBCT diagnostic evaluation of iatrogenic canal ledge and root perforation in mandibular molars",
      authors: "Ahmadi P, Rezaei K",
      journal: "Clin Oral Investig",
      year: "2024",
      doi: "10.1007/s00784-024-05501-x",
      url: "https://doi.org/10.1007/s00784-024-05501-x",
      studyType: "Cohort Study",
      evidenceRank: 88,
      abstractSnippet: "CBCT differentiates bypassable canal ledge from apical transportation before endodontic retreatment.",
      verified: true,
    },
    {
      sourceProvider: "openalex",
      title: "Long-term clinical prognosis of bypassed canal ledge in curved endodontic molar therapy",
      authors: "Nouri M, Sadeghi A",
      journal: "Aust Endod J",
      year: "2023",
      doi: "10.1111/aej.12771",
      url: "https://doi.org/10.1111/aej.12771",
      studyType: "Clinical Trial",
      evidenceRank: 86,
      abstractSnippet: "Successful ledge bypass combined with ultrasonic irrigation yields 88% two-year periapical healing.",
      verified: true,
    },
    {
      sourceProvider: "pubmed",
      title: "Martensitic NiTi glide path files reduce canal ledge incidence in curved molar endodontics",
      authors: "Farhadi L, Ebrahimi T",
      journal: "J Dent Res",
      year: "2025",
      doi: "10.1177/002203452512004",
      pmid: "39603005",
      url: "https://pubmed.ncbi.nlm.nih.gov/39603005/",
      studyType: "Randomized Controlled Trial",
      evidenceRank: 92,
      abstractSnippet: "Heat-treated NiTi glide path files lower iatrogenic ledge incidence in severe molar curvatures.",
      verified: true,
    },
  ];
}

describe("Master Fix: Migration 0018, Observability, Benchmarks, AutoAssign Neutral Priors & Strict Deep Pipeline", () => {
  it("1. Migration 0018 adds observability columns, seeds deep=3500/2800 defaults, and upgrades legacy obsolete prompts to prompt-master-v3", async () => {
    // First apply migrations 0001..0017 and insert an obsolete legacy prompt
    const sqlBefore18 = loadMigrationsUpTo(17);
    const db = await createLocalNodeD1Database(":memory:", sqlBefore18);
    await ensureAutomationSeedData(db);

    await db
      .prepare(
        `INSERT OR REPLACE INTO prompt_versions (
           id, version_number, master_prompt, seo_instructions, clinical_safety_notes,
           style_guidelines, target_audience, language, change_summary, editor_name,
           approval_status, is_active, proposed_by_ai, approved_at
         ) VALUES (
           'prompt-legacy-obsolete', 10,
           'پرامپت قدیمی: دقت علمی و شفافیت بالینی بر طول مقاله اولویت دارد.',
           'سئو', 'ایمنی', 'سبک', 'دندانپزشکان', 'fa-IR', 'legacy', 'admin', 'approved', 1, 0, datetime('now')
         )`
      )
      .run();

    // Now apply 0018 on top of the populated DB
    const sql0018 = fs.readFileSync(
      path.join(new URL("../migrations/", import.meta.url).pathname, "0018_master_fix_pipeline_observability.sql"),
      "utf8"
    );
    await db.exec(sql0018);

    const activePrompt = await db
      .prepare("SELECT id, version_number, master_prompt, is_active FROM prompt_versions WHERE is_active = 1")
      .first<any>();
    assert.equal(activePrompt.id, "prompt-master-v3");
    assert.ok(!String(activePrompt.master_prompt).includes("بر طول مقاله اولویت دارد"));

    const oldPrompt = await db
      .prepare("SELECT is_active, approval_status FROM prompt_versions WHERE id = 'prompt-legacy-obsolete'")
      .first<any>();
    assert.equal(Number(oldPrompt.is_active), 0);
    assert.equal(oldPrompt.approval_status, "superseded");

    const genDefaultsRow = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'generation_defaults'")
      .first<{ value_json: string }>();
    const genDefaults = JSON.parse(genDefaultsRow!.value_json);
    assert.equal(genDefaults.defaultDepth, "deep");
    assert.equal(genDefaults.defaultWordCount, 3500);
    assert.equal(genDefaults.minWords, 2800);

    const settingsRow = await db
      .prepare("SELECT min_word_count_standard, min_word_count_deep FROM automation_settings WHERE id = 'default'")
      .first<any>();
    assert.equal(Number(settingsRow.min_word_count_standard), 1600);
    assert.equal(Number(settingsRow.min_word_count_deep), 2800);

    // Check observability columns exist by selecting them
    const colsCheck = await db
      .prepare(
        `SELECT effective_config_json, is_independent_review, terminology_flags_json, model_decisions_json,
                ai_call_events_json, topic_candidates_json, outline_validation_json, inline_images_plan_json, expansion_retry_count
         FROM article_jobs LIMIT 1`
      )
      .all();
    assert.ok(Array.isArray(colsCheck.results));
  });

  it("2. AutoAssign gives unbenchmarked models neutral 70 prior (zero name heuristics) and disqualifies <70% Rank 1 / blocks <80% fallback", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsUpTo(18));
    await ensureAutomationSeedData(db);
    const enc = await encryptSecret("sk-neutral-prior-key-1234", MASTER_KEY);

    // Two unbenchmarked providers/models with identical capabilities — zero hardcoded model-name boost!
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled) VALUES
           ('p-alpha', 'alpha', 'Alpha AI', 'openai_compatible', 'https://api.alpha.example/v1', 'free_tier', ?, ?, 'al***', 1),
           ('p-gem-unbm', 'gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'gm***', 1)`
      )
      .bind(enc.ciphertext, enc.iv, enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window) VALUES
           ('m-alpha', 'p-alpha', 'alpha-clinical-model', 'Alpha Clinical', 1, 1, 1, 128000),
           ('m-gem-unbm', 'p-gem-unbm', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1, 1, 1, 128000)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, health_score, quota_state, avg_latency_ms, updated_at) VALUES
           ('p-alpha', 'alpha-clinical-model', 'healthy', 'closed', 90, 'AVAILABLE', 1000, datetime('now')),
           ('p-gem-unbm', 'gemini-2.5-pro', 'healthy', 'closed', 90, 'AVAILABLE', 1000, datetime('now'))`
      )
      .run();

    const neutralReport = await analyzeAutoModelAssignments(db, {
      taskKeys: ["article_drafting"],
      workersAiAvailable: false,
      runBenchmarks: false,
    });
    const draftRecs = neutralReport.tasks[0].recommended;
    assert.equal(draftRecs.length, 2);
    assert.equal(
      draftRecs[0].suitabilityScore,
      draftRecs[1].suitabilityScore,
      "Unbenchmarked models with identical health/context must share exact neutral score without model-name heuristics"
    );
    assert.equal(draftRecs[0].isUnbenchmarked, true);
    assert.equal(draftRecs[1].isUnbenchmarked, true);

    // Now seed measured benchmarks:
    // - alpha-clinical-model: 0.62 (< 70%) -> disqualified from Rank 1 & blocked from fallback
    // - mid-model: 0.76 (>= 70%, < 80%) -> eligible for Rank 1 only as last resort, blocked from fallback
    // - gemini-2.5-pro: 0.94 (>= 80%) -> Rank 1
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled) VALUES
           ('p-mid', 'mid', 'Mid AI', 'openai_compatible', 'https://api.mid.example/v1', 'free_tier', ?, ?, 'md***', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window) VALUES
           ('m-mid', 'p-mid', 'mid-writer-model', 'Mid Writer', 1, 1, 1, 128000)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, health_score, quota_state, avg_latency_ms, updated_at) VALUES
           ('p-mid', 'mid-writer-model', 'healthy', 'closed', 90, 'AVAILABLE', 1000, datetime('now'))`
      )
      .run();

    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 86_400_000).toISOString();
    await db
      .prepare(
        `INSERT INTO model_benchmarks (
           provider_id, model_id, persian_ratio, persian_sample_words, persian_passed,
           long_output_ok, long_output_words, long_output_max_words, long_output_max_tokens,
           long_output_json_valid, benchmark_status, length_obedience_ratio, glossary_accuracy,
           benchmark_latency_ms, benchmarked_at, expires_at
         ) VALUES
           ('p-alpha', 'alpha-clinical-model', 0.92, 240, 1, 0, 372, 372, 1200, 1, 'PARTIAL', 0.62, 0.90, 900, ?, ?),
           ('p-mid', 'mid-writer-model', 0.94, 280, 1, 0, 456, 456, 1400, 1, 'PARTIAL', 0.76, 0.92, 950, ?, ?),
           ('p-gem-unbm', 'gemini-2.5-pro', 0.97, 360, 1, 1, 610, 610, 2200, 1, 'PASSED', 0.94, 0.96, 850, ?, ?)`
      )
      .bind(nowIso, expIso, nowIso, expIso, nowIso, expIso)
      .run();

    const bmReport = await analyzeAutoModelAssignments(db, {
      taskKeys: ["article_drafting"],
      workersAiAvailable: false,
      runBenchmarks: false,
    });
    const bmTask = bmReport.tasks[0];
    assert.equal(bmTask.recommended.length, 1, "Only >=80% model survives once Rank 1 is filled and <80% models are fallback-blocked");
    assert.equal(bmTask.recommended[0].modelId, "gemini-2.5-pro");
    assert.equal(bmTask.recommended[0].lengthObedienceRatio, 0.94);

    const skippedCodes = bmTask.skippedSample.map((s) => `${s.modelId}:${s.reasonCode}`);
    assert.ok(skippedCodes.includes("alpha-clinical-model:BENCHMARK_LENGTH_BELOW_70_PERCENT"));
    assert.ok(skippedCodes.includes("mid-writer-model:BENCHMARK_LENGTH_BELOW_80_PERCENT"));
  });

  it("3. runModelBenchmarksBatch persists length_obedience_ratio, glossary_accuracy, last_finish_reason & benchmark_latency_ms", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsUpTo(18));
    await ensureAutomationSeedData(db);
    const enc = await encryptSecret("sk-bm-persist-key-1234", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('p-bm-1', 'gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'bm***', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    const env: WorkerEnv = {
      DB: db as any,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
    };

    const bmAdapter: AIProviderAdapter = {
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({
        text: `پالپیت برگشت‌پذیر (Reversible Pulpitis) و عایق‌بندی رابردم (Rubber Dam) در ترمیم دندان. ${makeDistinctPersianProse("ایزولاسیون بالینی", 1, 360)}`,
        finishReason: "STOP",
        promptTokens: 30,
        completionTokens: 420,
        totalTokens: 450,
        latencyMs: 310,
        estimatedCostUsd: 0,
        isCostEstimated: true,
      }),
      generateStructuredOutput: async <T,>() => ({
        data: {
          title: "ترمیم کامپوزیت کلاس پنج و ایزولاسیون رابردم (Rubber Dam)",
          blocks: [
            { type: "heading", value: "تشخیص افتراقی و پروتکل بالینی" },
            {
              type: "paragraph",
              value: `تحلیل ریشه (Root Resorption) و پریودنتیت آپیکال (Apical Periodontitis) با رابردم (Rubber Dam). ${makeDistinctPersianProse("پروتکل درمانی", 2, 620)}`,
            },
          ],
        } as unknown as T,
        raw: {
          text: "{}",
          finishReason: "STOP",
          promptTokens: 40,
          completionTokens: 740,
          totalTokens: 780,
          latencyMs: 490,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        },
      }),
    };

    const batch = await runModelBenchmarksBatch(
      env,
      [
        {
          providerId: "p-bm-1",
          providerSlug: "gemini",
          providerName: "Google Gemini",
          protocol: "gemini",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          billingTier: "free_tier",
          encryptedApiKey: enc.ciphertext,
          keyIv: enc.iv,
          modelId: "gemini-2.5-flash",
          supportsJson: true,
        },
      ],
      { forceFresh: true, adapterFactory: () => bmAdapter }
    );

    assert.equal(batch.measuredCount, 1);
    const list = await listAllModelBenchmarks(db);
    assert.equal(list.length, 1);
    assert.equal(list[0].benchmarkStatus, "PASSED");
    assert.ok(typeof list[0].lengthObedienceRatio === "number" && list[0].lengthObedienceRatio >= 1);
    assert.ok(typeof list[0].glossaryAccuracy === "number" && list[0].glossaryAccuracy >= 0.9);
    assert.equal(list[0].lastFinishReason, "STOP");
    assert.equal(list[0].benchmarkLatencyMs, 400);
  });

  it("4. Strict deep Master Fix pipeline executes all 12+ sections, 3+ tables, 8+ FAQs, 4 quiz blocks, independent review & full GET /jobs/:id observability + retry-expansion", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsUpTo(17));
    await ensureAutomationSeedData(db);
    const sql0018 = fs.readFileSync(
      path.join(new URL("../migrations/", import.meta.url).pathname, "0018_master_fix_pipeline_observability.sql"),
      "utf8"
    );
    await db.exec(sql0018);
    await db
      .prepare("UPDATE automation_settings SET quality_threshold = 70, fail_closed_on_index_error = 0 WHERE id = 'default'")
      .run();

    const enc = await encryptSecret("sk-master-fix-key-123456", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled) VALUES
           ('p-writer', 'gemini', 'Writer Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'wr***', 1),
           ('p-reviewer', 'openrouter', 'Independent Reviewer', 'openai_compatible', 'https://openrouter.ai/api/v1', 'free_tier', ?, ?, 'rv***', 1)`
      )
      .bind(enc.ciphertext, enc.iv, enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window) VALUES
           ('pm-writer', 'p-writer', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1, 1, 1, 1000000),
           ('pm-reviewer', 'p-reviewer', 'deepseek-r1-reviewer', 'DeepSeek Reviewer', 1, 1, 1, 128000)`
      )
      .run();

    for (const task of [
      "topic_planning",
      "research_synthesis",
      "article_outlining",
      "article_writing",
      "article_expansion",
      "article_editing",
      "seo_optimization",
      "faq_generation",
    ]) {
      await db
        .prepare(
          `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
           VALUES (?, ?, 'p-writer', 'gemini-2.5-pro', 1, 1)`
        )
        .bind(`rt-w-${task}`, task)
        .run();
    }
    for (const reviewTask of ["medical_evidence_review", "content_review"]) {
      await db
        .prepare(
          `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
           VALUES (?, ?, 'p-reviewer', 'deepseek-r1-reviewer', 1, 1)`
        )
        .bind(`rt-r-${reviewTask}`, reviewTask)
        .run();
    }

    const submittedPayloads: any[] = [];
    const persistedByKey = new Map<string, any>();
    const env: WorkerEnv = {
      DB: db as any,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
      BOT_ADMIN_USERNAME: "admin",
      BOT_ADMIN_PASSWORD: "AdminPassword123!",
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_master_fix_token",
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/automation/categories") {
          return new Response(JSON.stringify({ categories: [{ _id: "cat-endo", name: "اندودنتیکس", slug: "endodontics" }] }), { status: 200 });
        }
        if (reqPath === "/api/automation/content-index") {
          return new Response(JSON.stringify({ articles: [] }), { status: 200 });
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
          const post = { _id: "post-mf-001", slug: payload.slug, status: payload.status || "pending", title: payload.title };
          if (payload.idempotencyKey) persistedByKey.set(String(payload.idempotencyKey), post);
          return new Response(JSON.stringify({ success: true, post }), { status: 201 });
        }
        if (reqPath.includes("/api/posts/post-mf-001")) {
          const latest = submittedPayloads[0] || { title: "پله کانالی" };
          return new Response(JSON.stringify({ post: { _id: "post-mf-001", slug: latest.slug, status: "pending", title: latest.title } }), { status: 200 });
        }
        return new Response(JSON.stringify({ posts: [] }), { status: 200 });
      },
    };

    await syncEnvBootstrapAdmin(env);
    const { sessionToken } = await createBotSession(db, "bot-admin-1", "master-fix-test");
    const authHeader = `Bearer ${sessionToken}`;

    // Create default deep job (inherits deep + 3500/2800 via 0018 generation_defaults)
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      enableImages: false,
    });

    const deepSections = [
      { heading: "قلاب بالینی و اهداف یادگیری در مدیریت پله کانالی", role: "hook_objectives", plannedTables: 0 },
      { heading: "تعریف، مکانیسم تشکیل پله کانالی و پاتوفیزیولوژی دیواره عاجی", role: "definition_mechanism", plannedTables: 0 },
      { heading: "اتیولوژی و طبقه‌بندی عوامل بروز پله در مولرهای منحنی", role: "etiology_classification", plannedTables: 0 },
      { heading: "تشخیص افتراقی پله کانالی و جدول مقایسه‌ای با انسداد دبری", role: "differential_diagnosis_table", plannedTables: 1 },
      { heading: "پیامدهای بالینی و عواقب درمان‌نشده پله بر پاکسازی اپیکال", role: "clinical_consequences", plannedTables: 0 },
      { heading: "ارزیابی تشخیصی، رادیوگرافی زاویه‌دار و نقش CBCT", role: "diagnostic_workup", plannedTables: 0 },
      { heading: "اصول پیشگیری و رعایت مسیر لغزش اولیه (Glide Path)", role: "prevention", plannedTables: 0 },
      { heading: "پروتکل گام‌به‌گام مدیریت و عبور از پله کانالی با جدول انتخاب فایل", role: "step_by_step_management", plannedTables: 1 },
      { heading: "پیش‌آگهی درمان، محدودیت‌های شواهد و برنامه پیگیری رادیوگرافیک", role: "prognosis_limitations", plannedTables: 0 },
      { heading: "خطاهای رایج، جلوگیری از پرفوراسیون دیواره و عوارض جانبی", role: "common_errors_complications", plannedTables: 0 },
      { heading: "نکات عملی کنار صندلی (Chairside) و ماتریس مقایسه پروتکل‌ها", role: "chairside_tips", plannedTables: 1 },
      { heading: "سناریوی بالینی فرضی (آموزشی) و چک‌لیست جمع‌بندی نهایی", role: "teaching_case_study", plannedTables: 0 },
    ];

    const winnerTopic = "پروتکل گام‌به‌گام مدیریت پله کانالی (Ledge) در درمان ریشه مولرهای منحنی";
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        const match = /Write (?:reserve )?section (\d+) of (\d+)/.exec(req.systemPrompt);
        const idx = match ? Number(match[1]) : 1;
        const secDef = deepSections[(idx - 1) % deepSections.length];
        const parts: string[] = [
          `## ${secDef.heading}`,
          "",
          makeDistinctPersianProse(secDef.heading, idx, 270),
          "",
        ];
        if (secDef.plannedTables > 0) {
          parts.push(
            `<table><thead><tr><th>شاخص بالینی ${idx}</th><th>روش استاندارد</th><th>ملاحظه ایمنی</th></tr></thead><tbody><tr><td>پیش‌خمیدگی فایل ۱۰</td><td>زاویه ۳۰ تا ۴۵ درجه</td><td>کنترل بدون فشار اپیکال</td></tr><tr><td>شستشوی کمکی</td><td>هیپوکلریت ۲٫۵ درصد + EDTA</td><td>عدم خروج از اپکس</td></tr></tbody></table>`,
            ""
          );
        }
        if (idx === 8 || idx === 12) {
          parts.push(
            "1. ایجاد دسترسی مستقیم کرونال بدون برداشت غیرضروری عاج.",
            "2. پیش‌خم‌کردن نوک فایل استیل شماره ۱۰ در ۳ میلی‌متر انتهایی.",
            "3. عبور ملایم با حرکت ساعتی و تایید طول کارکرد با اپکس‌لوکیتور.",
            ""
          );
        }
        if (idx === 12) {
          parts.push(
            "### سناریوی بالینی فرضی (آموزشی)",
            "در یک سناریوی بالینی فرضی (آموزشی)، بیمار ۳۵ ساله با دندان مولر اول پایین و پله در عمق ۱۶ میلی‌متری کانال مزیوباکال مراجعه می‌کند؛ با رادیوگرافی زاویه‌دار، لوبریکانت EDTA و فایل شماره ۸ پیش‌خمیده عبور کامل از پله حاصل شده و ابچوریشن با سیلر بایوسرامیک انجام می‌شود [1].",
            ""
          );
        }
        return {
          text: parts.join("\n"),
          finishReason: "STOP",
          promptTokens: 60,
          completionTokens: 320,
          totalTokens: 380,
          latencyMs: 12,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (_m, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("topic_planning")) {
          data = {
            candidates: [
              {
                title: "همه چیز درباره درمان ریشه دندان",
                englishQuery: "everything about root canal",
                subcategory: "اندودنتیکس",
                angle: "معرفی",
                educationalObjective: "آشنایی",
                searchIntent: "info",
                keywords: ["درمان ریشه"],
              },
              {
                title: "اصول کلی فایلینگ کانال در دندانپزشکی",
                englishQuery: "general root canal filing",
                subcategory: "اندودنتیکس",
                angle: "عمومی",
                educationalObjective: "مرور",
                searchIntent: "info",
                keywords: ["فایل"],
              },
              {
                title: winnerTopic,
                englishQuery: "endodontic canal ledge management curved molar",
                subcategory: "اندودنتیکس بالینی",
                angle: "تشخیص، عبور با فایل پیش‌خمیده و پیشگیری در مولرهای منحنی",
                educationalObjective: "اجرای پروتکل بالینی عبور از پله کانالی بدون پرفوراسیون",
                searchIntent: "clinical protocol",
                keywords: ["پله کانالی", "اندودنتیکس", "مولر منحنی", "فایل پیش‌خمیده", "CBCT"],
              },
              {
                title: "انتخاب سیلر بیوسرامیک در پرکردن کانال ریشه",
                englishQuery: "bioceramic sealer obturation",
                subcategory: "اندودنتیکس",
                angle: "مقایسه مواد",
                educationalObjective: "انتخاب سیلر",
                searchIntent: "guide",
                keywords: ["سیلر"],
              },
              {
                title: "تست‌های حیات پالپ در دندان‌های دارای روکش",
                englishQuery: "pulp vitality tests crowned teeth",
                subcategory: "تشخیص",
                angle: "ارزیابی",
                educationalObjective: "تشخیص",
                searchIntent: "guide",
                keywords: ["پالپ"],
              },
            ],
          };
        } else if (req.systemPrompt.includes("research_synthesis")) {
          data = {
            establishedFacts: ["تشکیل پله کانالی اغلب ناشی از فقدان مسیر لغزش اولیه در کانال‌های منحنی است."],
            uncertainties: ["نرخ موفقیت بلندمدت بسته به موقعیت پله نسبت به انحنا متغیر است."],
            clinicalConsiderations: ["استفاده از فایل شماره ۸ یا ۱۰ پیش‌خمیده و پرهیز از فشار چرخشی زیاد"],
            educationalGaps: ["تمایز پله قابل عبور از انسداد کامل با دبری"],
          };
        } else if (req.systemPrompt.includes("article_outlining")) {
          data = {
            title: winnerTopic,
            learningObjectives: ["تشخیص پله کانالی", "اجرای تکنیک عبور ایمن"],
            sections: deepSections.map((s, i) => ({
              heading: s.heading,
              subheadings: [`جزئیات بالینی بخش ${i + 1}`],
              keyPoints: [s.heading, "استاندارد علمی و استناد بالینی"],
              mustInclude: ["معیارهای تشخیصی", "اقدامات کنار صندلی"],
              targetWordCount: 300,
              plannedTables: s.plannedTables,
              hasTable: s.plannedTables > 0,
              role: s.role,
              referenceIndices: [1, 2, 3],
            })),
            extraSections: [
              {
                heading: "تحلیل موارد نیازمند جراحی پری‌اپیکال در شکست عبور از پله",
                keyPoints: ["اندیکاسیون اپیکوکتومی"],
                mustInclude: ["معیارهای ارجاع به اندودنتیست"],
                targetWordCount: 300,
                referenceIndices: [4],
              },
              {
                heading: "پروتکل ضدعفونی نهایی پس از عبور موفق از پله",
                keyPoints: ["فعال‌سازی اولتراسونیک"],
                mustInclude: ["هیپوکلریت سدیم و EDTA"],
                targetWordCount: 300,
                referenceIndices: [5],
              },
            ],
            includeTableOrChecklist: true,
            plannedTablesCount: 3,
            keyTakeaways: ["ایجاد Glide Path اولیه مهم‌ترین راهکار پیشگیری از پله کانالی است."],
          };
        } else if (req.systemPrompt.includes("seo_optimization")) {
          data = {
            slug: "canal-ledge-management-curved-molar-endodontics",
            summary: "راهنمای جامع و مبتنی بر شواهد برای تشخیص، عبور ایمن و پیشگیری از پله کانالی در درمان ریشه مولرهای منحنی.",
            seoTitle: "مدیریت پله کانالی (Ledge) در درمان ریشه | راهنمای بالینی",
            seoDescription: "پروتکل تخصصی تشخیص افتراقی، ابزارهای عبور از پله کانالی و راهکارهای پیشگیری در کانال‌های منحنی مولر بر پایه شواهد علمی.",
            tags: ["اندودنتیکس", "پله کانالی", "درمان ریشه"],
            seoKeywords: ["پله کانالی", "درمان ریشه مولر", "اندودنتیکس"],
          };
        } else if (req.systemPrompt.includes("faq_generation") && req.systemPrompt.includes("Generate exactly 4 evidence-based clinical self-test")) {
          data = {
            questions: [
              {
                question: "مهم‌ترین عامل پیشگیری از تشکیل پله در کانال‌های منحنی چیست؟",
                options: ["ایجاد مسیر لغزش (Glide Path) با فایل‌های کوچک", "افزایش سرعت روتاری به ۱۰۰۰ دور", "حذف شستشو در یک‌سوم کرونال", "فشار عمودی مستقیم با فایل ۳۵"],
                correctAnswerIndex: 0,
                explanation: "حفظ مسیر لغزش اولیه و دسترسی مستقیم خطر انحراف فایل و ایجاد پله را کاهش می‌دهد.",
              },
              {
                question: "نخستین ابزار پیشنهادی برای تلاش جهت عبور از پله کانالی کدام است؟",
                options: ["فایل استیل شماره ۸ یا ۱۰ با نوک پیش‌خمیده", "درل گیتس گلیـدن شماره ۴", "فایل روتاری تیپر ۰٫۰۸", "پلاگر حرارتی"],
                correctAnswerIndex: 0,
                explanation: "فایل دستی کوچک با نوک خمیده امکان جهت‌دهی به مسیر اصلی کانال را فراهم می‌کند.",
              },
              {
                question: "کدام تصویربرداری برای افتراق دقیق پله از پرفوراسیون در کیس‌های پیچیده بیشترین کمک را دارد؟",
                options: ["اسکن CBCT با میدان دید محدود", "رادیوگرافی پانورامیک", "بایت‌وینگ افقی", "سفالوگرام جانبی"],
                correctAnswerIndex: 0,
                explanation: "تصویربرداری سه‌بعدی CBCT موقعیت کانال اصلی و ضخامت دیواره باقیمانده را دقیق‌تر نشان می‌دهد.",
              },
              {
                question: "پس از عبور موفقیت‌آمیز از پله کانالی چه زمانی به فایل روتاری منتقل می‌شویم؟",
                options: ["پس از تثبیت مسیر لغزش تا طول کارکرد با فایل دستی ۱۵ یا ۲۰", "بلافاصله پیش از رسیدن به طول کارکرد", "بدون نیاز به تایید اپکس‌لوکیتور", "تنها با استفاده از اسید فسفریک"],
                correctAnswerIndex: 0,
                explanation: "تا زمانی که مسیر اصلی با فایل‌های دستی تثبیت نشود استفاده از روتاری می‌تواند پله را تشدید کند.",
              },
            ],
          };
        } else if (req.systemPrompt.includes("faq_generation")) {
          const faqItems = [
            {
              q: "اولین نشانه لمسی تشکیل پله کانالی حین اینسترومنتیشن چیست؟",
              a: "از دست رفتن احساس پیشروی نرم فایل و برخورد نوک ابزار به دیواره سخت عاجی پیش از طول کارکرد نشان‌دهنده ایجاد پله است.",
            },
            {
              q: "چرا ایجاد دسترسی مستقیم تاجی احتمال بروز پله را کاهش می‌دهد؟",
              a: "برداشتن مثلث‌های عاجی تاجی انحنای مسیر ورود را کم کرده و تنش خمشی فایل‌های چرخشی را در دیواره بیرونی خنثی می‌سازد.",
            },
            {
              q: "فایل شماره هشت پیش‌خمیده با چه زاویه‌ای برای عبور تنظیم می‌شود؟",
              a: "حدود دو تا سه میلی‌متر انتهایی فایل استیل با زاویه سی تا چهل‌وپنج درجه خم شده و علامت استاپر هم‌جهت انحنا قرار می‌گیرد.",
            },
            {
              q: "نقش محلول لوبریکانت کلاته‌کننده در مرحله عبور از پله چیست؟",
              a: "ترکیب EDTA با نرم‌کردن لایه اسمیر و دبری متراکم اصطکاک مکانیکی را کاسته و لغزش نوک فایل به کانال اصلی را آسان می‌کند.",
            },
            {
              q: "چه تفاوتی میان انسداد با دبری و پله واقعی در رادیوگرافی وجود دارد؟",
              a: "در انسداد با دبری نوک فایل حین فشار ملایم حس ارتجاعی دارد اما در پله کانالی فایل از محور اصلی انحنا خارج شده و متوقف می‌شود.",
            },
            {
              q: "اسکن CBCT در کدام موارد پیچیده برای افتراق پرفوراسیون ضروری است؟",
              a: "هنگامی که خونریزی مداوم یا درد شدید هنگام خشک‌کردن کانال وجود داشته باشد تصویربرداری سه‌بعدی موقعیت دقیق دیواره عاجی را مشخص می‌کند.",
            },
            {
              q: "پس از عبور موفقیت‌آمیز از پله تا چه شماره‌ای فایل دستی ادامه می‌یابد؟",
              a: "لازم است مسیر لغزش با فایل‌های دستی پانزده و بیست به‌طور کامل هموار گردد تا پله از میان رفته و خطر شکستگی روتاری رفع شود.",
            },
            {
              q: "اگر عبور از پله با روش غیرجراحی ناممکن باشد چه تصمیمی گرفته می‌شود؟",
              a: "تطهیر حداکثری تا سطح پله، پرکردن با مواد بیوسرامیک و برنامه‌ریزی پیگیری رادیوگرافیک یا اپیکوکتومی در صورت ضایعه پایدار توصیه می‌گردد.",
            },
          ];
          data = {
            faqs: faqItems.map((item) => ({ question: item.q, answer: item.a })),
          };
        } else if (req.systemPrompt.includes("medical_evidence_review") || req.systemPrompt.includes("content_review")) {
          data = {
            needsRevision: false,
            criticalFailures: [],
            unsupportedClaims: [],
            moderateIssues: [],
            minorImprovements: [],
            issues: [],
            persianIssues: [],
            seoIssues: [],
            genericityScore: 93,
            rubricScores: {
              scientificAccuracy: 92,
              practicalUsefulness: 91,
              originality: 90,
              completeness: 92,
              educationalClarity: 91,
              logicalStructure: 92,
              persianQuality: 93,
              seoQuality: 91,
            },
            summary: "ساختار ۱۲ بخشی جامع، جداول مقایسه‌ای، سناریو و آزمون خودارزیابی کامل است.",
          };
        } else if (req.systemPrompt.includes("article_editing")) {
          const secMatch = /Section Heading:\s*(.+)/i.exec(req.userPrompt || "");
          const heading = secMatch ? secMatch[1].trim() : deepSections[0].heading;
          data = {
            title: winnerTopic,
            blocks: [
              { id: "rev-h2", type: "heading", value: { text: heading, level: "h2" } },
              {
                id: "rev-p1",
                type: "text",
                value: makeDistinctPersianProse(`بازنگری ${heading}`, 99, 310),
              },
            ],
          };
        }
        return {
          data,
          raw: { text: JSON.stringify(data), finishReason: "STOP", promptTokens: 40, completionTokens: 120, totalTokens: 160, latencyMs: 10, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const refs = makeLedgeVerifiedRefs();
    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      strictMasterFixGates: true,
      researchProviderOverride: {
        providers: {
          pubmed: async () => [refs[0], refs[4]],
          europePmc: async () => [refs[1]],
          crossref: async () => [refs[2]],
          openalex: async () => [refs[3]],
        },
      },
    });

    assert.equal(res.status, "completed", `Expected completed, got ${res.status}: ${res.error}`);
    assert.equal(submittedPayloads.length, 1);

    const submitted = submittedPayloads[0];
    const submittedBlocks = submitted.content as Array<any>;
    const tableCount = submittedBlocks.filter((b) => b.type === "html" && /<table/i.test(String(b.value?.code || ""))).length;
    const quizCount = submittedBlocks.filter((b) => b.type === "quiz").length;
    const h3FaqCount = submittedBlocks.filter((b) => b.type === "heading" && b.value?.level === "h3").length;
    assert.ok(tableCount >= 3, `Expected >= 3 HTML tables, got ${tableCount}`);
    assert.equal(quizCount, 4, `Expected 4 quiz blocks, got ${quizCount}`);
    assert.ok(h3FaqCount >= 8, `Expected >= 8 FAQ H3 blocks, got ${h3FaqCount}`);

    // Verify GET /api/v1/jobs/:id exposes all Master Fix observability fields cleanly
    const detailRes = await handleWorkerRequest(
      new Request(`https://automation.dentalfy.example/api/v1/jobs/${jobId}`, {
        method: "GET",
        headers: { Authorization: authHeader },
      }),
      env
    );
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as any;
    assert.equal(detail.success, true);
    assert.equal(detail.job.effectiveConfig?.depth, "deep");
    assert.equal(detail.job.effectiveConfig?.targetWords, 3500);
    assert.equal(detail.job.effectiveConfig?.minWords, 2800);
    assert.equal(detail.job.isIndependentReview, true);
    assert.ok(Array.isArray(detail.job.terminologyFlags));
    assert.ok(Array.isArray(detail.job.modelDecisions) && detail.job.modelDecisions.length >= 5);
    assert.ok(Array.isArray(detail.job.aiCallEvents) && detail.job.aiCallEvents.length >= 5);
    assert.ok(Array.isArray(detail.job.topicCandidates) && detail.job.topicCandidates.length === 5);
    assert.equal(detail.job.outlineValidation?.valid, true);
    assert.equal(detail.job.expansionRetryCount, 0);
    assert.equal(detail.job.activePromptVersion?.id, "prompt-master-v3");
    assert.ok(detail.job.word_count >= 2800, `Expected word_count >= 2800, got ${detail.job.word_count}`);

    // Verify POST /api/v1/jobs/:id/retry-expansion resets reserveEvaluated and increments expansion_retry_count
    const reviewJobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "deep",
      enableImages: false,
    });
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'needs_review', needs_review_reason = 'Short after initial pass',
             section_progress_json = '{"reserveEvaluated":true,"completedSectionIndices":[0,1]}'
         WHERE id = ?`
      )
      .bind(reviewJobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET input_json = ? WHERE job_id = ? AND step_name = 'drafting'")
      .bind(JSON.stringify({ reserveEvaluated: true, completedSectionIndices: [0, 1] }), reviewJobId)
      .run();

    const retryExpRes = await handleWorkerRequest(
      new Request(`https://worker.internal/api/v1/jobs/${reviewJobId}/retry-expansion`, {
        method: "POST",
        headers: { Authorization: authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      env
    );
    assert.equal(retryExpRes.status, 200);
    const retryExpBody = (await retryExpRes.json()) as any;
    assert.equal(retryExpBody.expansionRetryCount, 1);

    const updatedReviewJob = await db
      .prepare("SELECT status, current_stage, expansion_retry_count, section_progress_json FROM article_jobs WHERE id = ?")
      .bind(reviewJobId)
      .first<any>();
    assert.equal(Number(updatedReviewJob.expansion_retry_count), 1);
    assert.equal(JSON.parse(updatedReviewJob.section_progress_json).reserveEvaluated, false);
  });
});
