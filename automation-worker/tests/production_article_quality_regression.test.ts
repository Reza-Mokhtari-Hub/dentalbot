import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { benchmarkSingleModel } from "../src/ai/benchmarks.ts";
import { orchestrateAiTask as executeWithFailover } from "../src/ai/orchestrator.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import {
  createLocalNodeD1Database,
  ensureAutomationSeedData,
  ensureWorkerRuntimeSchemaAndPrompt,
} from "../src/db/d1.ts";
import {
  formatGlossaryInjection,
  repairGarbledPersianDentalTerms,
  validatePersianDentalTerminology,
} from "../src/editorial/glossary.ts";
import {
  detectGarbledPersianDentalTerms,
  evaluateArticleQuality,
  scoreTopicSpecificity,
  validateOutlineStructure,
} from "../src/editorial/quality.ts";
import { recoverWaitingJobs, runScheduledAiMaintenance } from "../src/ai/maintenance.ts";
import {
  createArticleJob,
  detectAndRecoverStalledJobs,
  isJobStalled,
  MIN_STAGE_BUDGET_MS,
  resolveTargetAndMinWords,
  runArticleJobPipeline,
} from "../src/jobs/pipeline.ts";
import { handleWorkerRequest } from "../src/router.ts";
import {
  classifyHttpError,
  createProviderAdapter,
  ProviderApiError,
  type AIProviderAdapter,
} from "../src/providers/adapters.ts";
import {
  buildResearchSubQueries,
  extractCoreDentalQuery,
  searchPubMed,
} from "../src/research/sources.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { QualityWeights, VerifiedReference, WorkerEnv } from "../src/types.ts";

const MASTER_KEY = "prod-regression-master-key-32b!!";

function loadMigrationsRange(maxNumber = 9999): string {
  const dir = new URL("../migrations/", import.meta.url).pathname;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .filter((f) => Number(f.slice(0, 4)) <= maxNumber)
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
}

const DEFAULT_WEIGHTS: QualityWeights = {
  scientificAccuracy: 25,
  practicalUsefulness: 20,
  originality: 15,
  completeness: 10,
  educationalClarity: 10,
  logicalStructure: 10,
  persianQuality: 5,
  seoQuality: 5,
};

function makeClinicalPersianParagraph(seed: string, idx: number, targetWords: number): string {
  const sentences: string[] = [];
  let words = 0;
  let k = 0;
  while (words < targetWords) {
    const refIdx = ((idx + k) % 5) + 1;
    const s =
      `در بخش ${idx + 1} (${seed}) نکته ${k + 1}، پایش طول کارکرد با اپکس لوکیتور الکترونیکی در کانال‌های کلسیفیده همراه با رادیوگرافی پری‌اپیکال و آماده‌سازی کانال بدون خطای لبه بررسی می‌شود [${refIdx}].`;
    sentences.push(s);
    words += s.split(/\s+/).filter(Boolean).length;
    k += 1;
  }
  return sentences.join(" ");
}

function makeEndoRefs(): VerifiedReference[] {
  return [
    {
      sourceProvider: "pubmed",
      title: "Electronic apex locator accuracy in calcified root canals and apical resorption",
      authors: "Hosseini S, Moradi R",
      journal: "J Endod",
      year: "2025",
      doi: "10.1016/j.joen.2025.02.001",
      pmid: "39601001",
      url: "https://pubmed.ncbi.nlm.nih.gov/39601001/",
      studyType: "Randomized Controlled Trial",
      evidenceRank: 95,
      abstractSnippet: "Multi-frequency electronic apex locators improve working length determination in calcified canals.",
      verified: true,
    },
    {
      sourceProvider: "europe_pmc",
      title: "Working length determination in teeth with inflammatory root resorption using EAL and CBCT",
      authors: "Karimi N, Taheri M",
      journal: "Int Endod J",
      year: "2024",
      doi: "10.1111/iej.14111",
      pmid: "39402222",
      url: "https://pubmed.ncbi.nlm.nih.gov/39402222/",
      studyType: "Systematic Review",
      evidenceRank: 93,
      abstractSnippet: "Open apices and resorption alter impedance readings unless canal bleeding and exudate are controlled.",
      verified: true,
    },
    {
      sourceProvider: "crossref",
      title: "Management of calcified root canals and ultrasonic troughing protocols for apex location",
      authors: "Ahmadi P, Rezaei K",
      journal: "Clin Oral Investig",
      year: "2024",
      doi: "10.1007/s00784-024-05600-1",
      url: "https://doi.org/10.1007/s00784-024-05600-1",
      studyType: "Cohort Study",
      evidenceRank: 89,
      abstractSnippet: "Ultrasonic guidance and EDTA gel facilitate canal patency prior to electronic apex measurement.",
      verified: true,
    },
    {
      sourceProvider: "openalex",
      title: "Influence of sodium hypochlorite and chelating irrigants on electronic apex locator stability",
      authors: "Nouri M, Sadeghi A",
      journal: "Aust Endod J",
      year: "2023",
      doi: "10.1111/aej.12777",
      url: "https://doi.org/10.1111/aej.12777",
      studyType: "Observational Study",
      evidenceRank: 84,
      abstractSnippet: "Excessive conductive irrigant in the pulp chamber produces short-circuit working length errors.",
      verified: true,
    },
    {
      sourceProvider: "pubmed",
      title: "Diagnostic accuracy of electronic working length measurement combined with periapical radiography",
      authors: "Shirazi H, Bahrami F",
      journal: "J Dent Res",
      year: "2024",
      doi: "10.1177/0022034524123456",
      pmid: "39303333",
      url: "https://pubmed.ncbi.nlm.nih.gov/39303333/",
      studyType: "Systematic Review",
      evidenceRank: 91,
      abstractSnippet: "Combining digital periapical radiography with multi-frequency EAL reduces over-instrumentation.",
      verified: true,
    },
  ];
}

describe("Production Article Quality Regression Suite", () => {
  it("1. ensureWorkerRuntimeSchemaAndPrompt self-heals unmigrated <=0010 DB and upgrades legacy precision-over-length prompt", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange(10));
    await ensureAutomationSeedData(db);

    // Simulate legacy v2 prompt containing the precision-over-length trap
    await db.prepare("UPDATE prompt_versions SET is_active = 0").run();
    await db
      .prepare(
        `INSERT OR REPLACE INTO prompt_versions (id, version_number, master_prompt, change_summary, approval_status, is_active)
         VALUES ('prompt-legacy-v2', 2, 'دقت علمی همیشه بر طول مقاله اولویت دارد.', 'legacy', 'approved', 1)`
      )
      .run();

    await ensureWorkerRuntimeSchemaAndPrompt(db, { dentalfyBaseUrl: "https://dentalfy.ir" });

    // Check 0011..0018 columns were added cleanly
    const settingsInfo = await db.prepare("PRAGMA table_info('automation_settings')").all<{ name: string }>();
    const settingCols = new Set((settingsInfo.results || []).map((c) => c.name));
    assert.ok(settingCols.has("min_word_count_standard"), "Expected min_word_count_standard self-healed");
    assert.ok(settingCols.has("min_word_count_deep"), "Expected min_word_count_deep self-healed");

    const jobsInfo = await db.prepare("PRAGMA table_info('article_jobs')").all<{ name: string }>();
    const jobCols = new Set((jobsInfo.results || []).map((c) => c.name));
    for (const col of [
      "content_depth",
      "section_word_counts_json",
      "inline_images_plan_json",
      "ai_call_events_json",
      "model_decisions_json",
    ]) {
      assert.ok(jobCols.has(col), `Expected article_jobs.${col} self-healed`);
    }

    const bmInfo = await db.prepare("PRAGMA table_info('model_benchmarks')").all<{ name: string }>();
    const bmCols = new Set((bmInfo.results || []).map((c) => c.name));
    assert.ok(bmCols.has("persian_passed"), "Expected model_benchmarks.persian_passed self-healed");
    assert.ok(bmCols.has("length_obedience_ratio"), "Expected model_benchmarks.length_obedience_ratio self-healed");

    const activePrompt = await db
      .prepare("SELECT id, master_prompt FROM prompt_versions WHERE is_active = 1 LIMIT 1")
      .first<{ id: string; master_prompt: string }>();
    assert.equal(activePrompt?.id, "prompt-master-v3");
    assert.ok(!activePrompt?.master_prompt.includes("بر طول مقاله اولویت دارد"));

    const genKv = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'generation_defaults'")
      .first<{ value_json: string }>();
    assert.ok(genKv?.value_json, "Expected generation_defaults KV to exist");
    const parsedKv = JSON.parse(genKv!.value_json);
    assert.equal(parsedKv.defaultDepth, "deep");
  });

  it("2. createArticleJob & resolveTargetAndMinWords honor generation_defaults.defaultDepth and category_configs table", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureWorkerRuntimeSchemaAndPrompt(db, { dentalfyBaseUrl: "https://dentalfy.ir" });

    await db
      .prepare(
        `INSERT OR REPLACE INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('generation_defaults', ?, datetime('now'))`
      )
      .bind(JSON.stringify({ defaultDepth: "detailed", targetAudience: "دندانپزشکان عمومی", enableImages: true }))
      .run();

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryId: "cat-endo",
      categoryName: "اندودانتیکس",
    });
    const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
    assert.equal(job?.content_depth, "detailed");

    // Verify category_configs override works cleanly without SQL typo errors
    await db
      .prepare(
        `INSERT INTO category_configs (id, dentalfy_category_id, dentalfy_name, dentalfy_slug, automation_label, min_words, target_words, is_enabled)
         VALUES ('cat-cfg-1', 'cat-endo', 'اندودانتیکس', 'endodontics', 'اندودانتیکس', 3100, 3600, 1)`
      )
      .run();

    const catRow = await db
      .prepare("SELECT * FROM category_configs WHERE dentalfy_name = ? OR dentalfy_category_id = ? LIMIT 1")
      .bind("اندودانتیکس", "cat-endo")
      .first<{ min_words?: number | null; target_words?: number | null }>();
    const resolved = resolveTargetAndMinWords(job, null, true, {
      generationDefaultsDepth: "detailed",
      categoryMinWords: catRow?.min_words ?? null,
      categoryTargetWords: catRow?.target_words ?? null,
    });
    assert.ok(resolved.effectiveMinWords >= 3100);
    assert.ok(resolved.effectiveTargetWords >= 3600);
  });

  it("3. glossary & quality detect and repair پری‌آمیکال / پره‌پرپریشن / اوربروز, fix detailed outline role, and infer deep depth", () => {
    const sample =
      "در رادیوگرافی پری‌آمیکال و حین پره‌پرپریشن کانال، اوربروز دستگاه باعث خطای طول کارکرد می‌شود.";
    const detected = detectGarbledPersianDentalTerms(sample);
    assert.ok(detected.length >= 3, `Expected >=3 garbled hits, got ${detected.length}`);
    assert.ok(detected.some((m) => /پری.{0,2}آمیکال/.test(m.matched)));
    assert.ok(detected.some((m) => /پره‌پرپریشن/.test(m.matched)));
    assert.ok(detected.some((m) => /اوربروز/.test(m.matched)));

    const termValidation = validatePersianDentalTerminology(sample);
    assert.ok(termValidation.errorCount >= 3);

    const repaired = repairGarbledPersianDentalTerms(sample);
    assert.ok(repaired.text.includes("پری‌اپیکال"));
    assert.ok(repaired.text.includes("آماده‌سازی کانال (پرپریشن)"));
    assert.ok(!/پری‌آمیکال|پره‌پرپریشن|اوربروز/.test(repaired.text));

    const inj = formatGlossaryInjection("مدیریت خطاهای اپکس لوکیتور در کانال‌های کلسیفیده");
    assert.ok(inj.includes("پری‌اپیکال"));
    assert.ok(inj.includes("آماده‌سازی کانال"));

    // Detailed outline check uses canonical "common_errors_complications" role
    const badOutline = validateOutlineStructure(
      {
        sections: [
          { heading: "مقدمه", role: "intro_epidemiology", targetWords: 260, mustInclude: ["a", "b"] },
          { heading: "اصول", role: "pathology_mechanism", targetWords: 280, mustInclude: ["a", "b"] },
          { heading: "تشخیص", role: "diagnosis_imaging", targetWords: 280, mustInclude: ["a", "b"] },
          { heading: "مقایسه", role: "differential_comparison", targetWords: 260, mustInclude: ["a", "b"] },
          { heading: "پیشگیری", role: "prevention_protocol", targetWords: 260, mustInclude: ["a", "b"] },
          { heading: "درمان", role: "step_by_step_management", targetWords: 320, mustInclude: ["a", "b"] },
          { heading: "مواد", role: "materials_and_tools", targetWords: 260, mustInclude: ["a", "b"] },
          { heading: "جمع‌بندی", role: "prognosis_followup", targetWords: 240, mustInclude: ["a", "b"] },
        ],
        extraSections: [],
      },
      { contentDepth: "detailed", effectiveTargetWords: 2800 }
    );
    assert.equal(badOutline.valid, false);
    assert.ok(badOutline.missingRoles.includes("خطاهای رایج و عوارض"));

    // evaluateArticleQuality infers deep depth from minWordCount=2800 when contentDepth omitted
    const evalRefs = makeEndoRefs();
    const evalRes = evaluateArticleQuality({
      title: "مقاله کوتاه تست",
      summary: "خلاصه کوتاه تست مقاله بالینی دندانپزشکی",
      category: "اندودانتیکس",
      blocks: [
        { id: "h1", type: "heading", value: { text: "مقدمه", level: "h2" } },
        { id: "p1", type: "text", value: makeClinicalPersianParagraph("اپکس", 0, 500) },
      ],
      aiRubricScores: {
        scientificAccuracy: 90,
        practicalUsefulness: 90,
        originality: 85,
        completeness: 90,
        educationalClarity: 90,
        logicalStructure: 90,
        persianQuality: 90,
        seoQuality: 90,
      },
      weights: DEFAULT_WEIGHTS,
      threshold: 70,
      references: evalRefs,
      expectedVerifiedRefs: evalRefs,
      minWordCount: 2800,
    });
    assert.equal(evalRes.passed, false);
    assert.equal(evalRes.minWordCountUsed, 2800);
    assert.ok(evalRes.gateFailureReasons.some((r) => /H2|حداقل کلمه|عمق|جدول/i.test(r)));
  });

  it("4. research/sources.ts extractCoreDentalQuery & searchPubMed broadening fallback recover from 0-result narrow queries", async () => {
    const core = extractCoreDentalQuery(
      "Managing electronic apex locator errors in calcified and resorbed root canals systematic review",
      4
    );
    assert.equal(core.split(/\s+/).length, 4);
    assert.ok(!/systematic|review/i.test(core));

    const subQueries = buildResearchSubQueries("electronic apex locator errors in calcified and resorbed canals");
    assert.equal(subQueries.length, 3);
    assert.ok(!subQueries[2].includes("systematic review"));

    const seenTerms: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("esearch.fcgi")) {
        const parsed = new URL(url);
        const term = parsed.searchParams.get("term") || "";
        seenTerms.push(term);
        // First narrow query returns 0 IDs; broadened core query returns 1 PMID
        if (seenTerms.length === 1) {
          return new Response(JSON.stringify({ esearchresult: { idlist: [] } }), { status: 200 });
        }
        return new Response(JSON.stringify({ esearchresult: { idlist: ["39601001"] } }), { status: 200 });
      }
      if (url.includes("esummary.fcgi")) {
        return new Response(
          JSON.stringify({
            result: {
              uids: ["39601001"],
              "39601001": {
                title: "Electronic apex locator accuracy in calcified root canals",
                authors: [{ name: "Hosseini S" }],
                fulljournalname: "Journal of Endodontics",
                pubdate: "2025 Jan",
                articleids: [{ idtype: "doi", value: "10.1016/j.joen.2025.02.001" }],
                pubtype: ["Randomized Controlled Trial"],
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes("efetch.fcgi")) {
        return new Response(
          `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>39601001</PMID><Article><Abstract><AbstractText>Accurate working length in calcified root canals.</AbstractText></Abstract></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`,
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    const refs = await searchPubMed("electronic apex locator errors calcified resorbed root canals", 5, { fetchFn: mockFetch });
    assert.equal(seenTerms.length, 2, "Expected PubMed to retry once with broadened core terms");
    assert.equal(refs.length, 1);
    assert.equal(refs[0].pmid, "39601001");
  });

  it("5. benchmarks & selection reject/demote models with persianPassed === false on Persian writing/review tasks", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("sk-bench-key-123456", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, category, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('prov-bm', 'openrouter', 'Test OpenRouter', 'primary', 'openai_compatible', 'https://example.test/v1', 'free_tier', ?, ?, 'sk***', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window)
         VALUES ('pm-bad', 'prov-bm', 'bad-persian-model', 'Bad Persian Model', 1, 1, 1, 128000),
                ('pm-good', 'prov-bm', 'good-persian-model', 'Good Persian Model', 1, 1, 1, 128000)`
      )
      .run();

    // Benchmark bad model emitting garbled Persian terms -> persianPassed must be false
    const badResult = await benchmarkSingleModel(
      { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY } as WorkerEnv,
      {
        providerId: "prov-bm",
        providerSlug: "openrouter",
        providerName: "Test OpenRouter",
        protocol: "openai_compatible",
        baseUrl: "https://example.test/v1",
        billingTier: "free_tier",
        encryptedApiKey: enc.ciphertext,
        keyIv: enc.iv,
        modelId: "bad-persian-model",
        supportsJson: true,
      },
      {
        forceFresh: true,
        adapterFactory: () =>
          ({
            generateText: async () => ({
              text: Array(45)
                .fill("در رادیوگرافی پری‌آمیکال و حین پره‌پرپریشن کانال، اوربروز دستگاه بررسی می‌شود.")
                .join(" "),
              latencyMs: 50,
              finishReason: "stop",
              promptTokens: 10,
              completionTokens: 100,
              totalTokens: 110,
              estimatedCostUsd: 0,
              isCostEstimated: false,
            }),
            generateStructuredOutput: async () => ({
              data: {
                title: "تست",
                blocks: [
                  {
                    type: "text",
                    value: Array(85)
                      .fill("در رادیوگرافی پری‌آمیکال و حین پره‌پرپریشن کانال، اوربروز دستگاه بررسی می‌شود.")
                      .join(" "),
                  },
                ],
              },
              raw: {
                text: "{}",
                latencyMs: 60,
                finishReason: "stop",
                promptTokens: 10,
                completionTokens: 100,
                totalTokens: 110,
                estimatedCostUsd: 0,
                isCostEstimated: false,
              },
            }),
          }) as unknown as AIProviderAdapter,
      }
    );
    assert.equal(badResult.record.persianPassed, false);
    assert.equal(badResult.record.longOutputOk, false);

    // Seed healthy benchmark for good model
    await db
      .prepare(
        `INSERT OR REPLACE INTO model_benchmarks (
           provider_id, model_id, persian_ratio, persian_sample_words, persian_passed,
           long_output_ok, long_output_words, long_output_max_words, long_output_max_tokens,
           long_output_json_valid, length_obedience_ratio, glossary_accuracy,
           benchmark_status, benchmarked_at, expires_at, updated_at
         ) VALUES ('prov-bm', 'good-persian-model', 0.92, 420, 1, 1, 610, 610, 2000, 1, 1.0, 0.98, 'PASSED', datetime('now'), datetime('now', '+7 days'), datetime('now'))`
      )
      .run();

    const plan = await selectModelCandidatesForTask(db, "article_drafting");
    assert.equal(plan.candidates[0]?.modelId, "good-persian-model");
    assert.ok(
      plan.rejectedCandidates.some((r) => r.modelId === "bad-persian-model" && r.reasonCode === "BENCHMARK_PERSIAN_FAILED"),
      "Expected bad-persian-model rejected with BENCHMARK_PERSIAN_FAILED from fallback slot"
    );
  });

  it("6. Stage 5 strips leaked appendix/self-test headings, repairs terminology, adds quiz/refs/image_slot, and Stage 6 reviews all 12+ sections across yield", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);
    await db
      .prepare(
        "UPDATE automation_settings SET quality_threshold = 70, min_word_count_standard = 1600, min_word_count_deep = 2400, fail_closed_on_index_error = 0 WHERE id = 'default'"
      )
      .run();

    const enc = await encryptSecret("sk-pipe-key-123456", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, category, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('prov-w', 'gemini', 'Writer Prov', 'primary', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'AIza***', 1),
                ('prov-r', 'openrouter', 'Reviewer Prov', 'secondary', 'openai_compatible', 'https://openrouter.ai/api/v1', 'free_tier', ?, ?, 'sk***', 1)`
      )
      .bind(enc.ciphertext, enc.iv, enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window)
         VALUES ('pm-w', 'prov-w', 'writer-v1', 'Writer V1', 1, 1, 1, 1000000),
                ('pm-r', 'prov-r', 'reviewer-v1', 'Reviewer V1', 1, 1, 1, 128000)`
      )
      .run();
    for (const t of [
      "topic_planning",
      "research_synthesis",
      "article_outlining",
      "article_writing",
      "article_expansion",
      "article_editing",
      "seo_optimization",
      "faq_generation",
      "content_review",
    ]) {
      await db
        .prepare(
          `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms)
           VALUES (?, ?, 'prov-w', 'writer-v1', 1, 1, 1, 15000)`
        )
        .bind(`rt-${t}`, t)
        .run();
    }
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms)
         VALUES ('rt-rev', 'medical_evidence_review', 'prov-r', 'reviewer-v1', 1, 1, 1, 15000)`
      )
      .run();

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      DENTALFY_BASE_URL: "https://dentalfy.test",
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryId: "cat-endo",
      categoryName: "اندودانتیکس",
      requestedTopic: "مدیریت خطاهای اپکس لوکیتور الکترونیکی در کانال‌های کلسیفیده و تحلیل‌رفته",
      contentDepth: "deep",
      enableImages: true,
    });

    const sectionRoles = [
      { heading: "مقدمه و اهمیت بالینی تعیین دقیق طول کارکرد", role: "intro_epidemiology", hasTable: false, requiresCaseStudy: false },
      { heading: "اصول الکتریکی و پاتوفیزیولوژی امپدانس اپکس لوکیتور", role: "pathology_mechanism", hasTable: false, requiresCaseStudy: false },
      { heading: "جدول علل و ریسک‌فاکتورهای خطا در کانال‌های کلسیفیده", role: "etiology_risk_factors", hasTable: true, requiresCaseStudy: false },
      { heading: "تشخیص و مقایسه با رادیوگرافی پری‌اپیکال", role: "diagnosis_imaging", hasTable: false, requiresCaseStudy: false },
      { heading: "جدول مقایسه بالینی روش‌های تعیین طول کارکرد", role: "differential_comparison", hasTable: true, requiresCaseStudy: false },
      { heading: "پروتکل پیشگیری از خطای خوانش", role: "prevention_protocol", hasTable: false, requiresCaseStudy: false },
      { heading: "جدول مدیریت گام‌به‌گام در کانال کلسیفیده", role: "step_by_step_management", hasTable: true, requiresCaseStudy: false },
      { heading: "ابزارها، مواد و نکات عملی کنار صندلی (Chairside)", role: "materials_and_tools", hasTable: false, requiresCaseStudy: false },
      { heading: "خطاهای رایج و عوارض پرفوراسیون", role: "common_errors_complications", hasTable: false, requiresCaseStudy: false },
      { heading: "سناریوی بالینی فرضی (آموزشی)", role: "clinical_case_study", hasTable: false, requiresCaseStudy: true },
      { heading: "پیامدهای بالینی، پیش‌آگهی و پیگیری درمان", role: "prognosis_followup", hasTable: false, requiresCaseStudy: false },
      { heading: "چک‌لیست خلاصه و جمع‌بندی اجرایی", role: "summary_checklist_conclusion", hasTable: false, requiresCaseStudy: false },
    ];

    const reviewedHeadings: string[] = [];
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({
        supportsModelDiscovery: false,
        supportsJsonMode: true,
        supportsEmbeddings: false,
        supportsUsageHeaders: false,
      }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: () => ({
        category: "unknown",
        httpStatus: 500,
        retryable: false,
        skipModelImmediately: false,
        retryAfterSeconds: null,
        message: "unknown",
      }),
      generateText: async (_modelId, req) => {
        const userPrompt = req.userPrompt || "";
        const headingMatch = userPrompt.match(/"heading":"([^"]+)"/);
        const heading = headingMatch?.[1] || "بخش بالینی";
        const isFirst = heading === sectionRoles[0].heading;
        const isTableSec =
          heading === sectionRoles[2].heading ||
          heading === sectionRoles[4].heading ||
          heading === sectionRoles[6].heading;

        // Intentionally inject garbled terms in section 1, and leak fake appendix sections in section 12
        const body =
          makeClinicalPersianParagraph(heading, 0, 215) +
          (isFirst ? " ارزیابی پری‌آمیکال در طول پره‌پرپریشن با اوربروز باید کنترل شود." : "") +
          (isTableSec
            ? "\n\n| معیار بالینی | وضعیت کلسیفیکاسیون | اقدام پیشنهادی |\n| --- | --- | --- |\n| خوانش ناپایدار | کلسیفیکاسیون تاجی | استفاده از EDTA و رادیوگرافی [1] |\n| امپدانس متغیر | تحلیل آپیکال | کنترل خونریزی و مخروط کاغذی [2] |"
            : "") +
          (heading === sectionRoles[11].heading
            ? "\n\n## منابع علمی\n\n—\n\n## سؤالات خودارزیابی\n\n۱. تست متنی ساده؟"
            : "");

        return {
          text: `## ${heading}\n\n${body}`,
          latencyMs: 25,
          finishReason: "stop",
          promptTokens: 50,
          completionTokens: 250,
          totalTokens: 300,
          estimatedCostUsd: 0,
          isCostEstimated: false,
        };
      },
      generateStructuredOutput: async <T>(_modelId: string, req: { systemPrompt: string; userPrompt: string }) => {
        const sys = req.systemPrompt || "";
        const userPrompt = req.userPrompt || "";
        const makeRaw = (latencyMs = 20) => ({
          text: "{}",
          latencyMs,
          finishReason: "stop",
          promptTokens: 50,
          completionTokens: 150,
          totalTokens: 200,
          estimatedCostUsd: 0,
          isCostEstimated: false,
        });
        if (sys.includes("establishedFacts")) {
          return {
            data: {
              establishedFacts: ["تغییر امپدانس الکتریکی در کلسیفیکاسیون و تحلیل آپیکال [1] [2]."],
              uncertainties: ["کاهش دقت در اپکس باز و تحلیل گسترده بدون کنترل خونریزی [2]."],
              clinicalConsiderations: ["خشک کردن اتاقک پالپ و ایجاد گلایدپث با EDTA [3] [4]."],
              educationalGaps: ["تطبیق قرائت الکترونیکی با رادیوگرافی پری‌اپیکال در موارد کلسیفیده [5]."],
            } as unknown as T,
            raw: makeRaw(20),
          };
        }
        if (sys.includes("Generate refined Persian SEO")) {
          return {
            data: {
              slug: "managing-electronic-apex-locator-errors-calcified-resorbed-canals",
              summary: "خلاصه بالینی کنترل خطاهای اپکس لوکیتور در کانال‌های کلسیفیده و تحلیل‌رفته.",
              seoTitle: "مدیریت خطاهای اپکس لوکیتور الکترونیکی در کانال کلسیفیده",
              seoDescription: "راهنمای علمی و بالینی تعیین طول کارکرد دقیق با اپکس لوکیتور در کانال‌های کلسیفیده و تحلیل‌رفته.",
              seoKeywords: ["اپکس لوکیتور", "کانال کلسیفیده"],
              tags: ["اندودانتیکس", "اپکس لوکیتور"],
            } as unknown as T,
            raw: makeRaw(15),
          };
        }
        if (sys.includes("practical clinical FAQs")) {
          return {
            data: {
              faqs: Array.from({ length: 8 }, (_, idx) => ({
                question: `سوال بالینی متداول شماره ${idx + 1} درباره خطای اپکس لوکیتور چیست؟`,
                answer:
                  "در کانال‌های کلسیفیده باید ابتدا مسیر اولیه با فایل‌های دستی کوچک و ژل شلاته‌کننده باز شود و خشک کردن محفظه پالپ انجام گردد [1] [2]. سپس قرائت دستگاه با رادیوگرافی پری‌اپیکال تطبیق داده می‌شود [5].",
              })),
            } as unknown as T,
            raw: makeRaw(20),
          };
        }
        if (sys.includes("self-test multiple-choice quiz")) {
          return {
            data: {
              questions: Array.from({ length: 4 }, (_, idx) => ({
                question: `پرسش خودارزیابی ${idx + 1}: کدام عامل موجب قرائت زودهنگام کاذب در اپکس لوکیتور می‌شود؟`,
                options: ["وجود هیپوکلریت اضافی در اتاقک پالپ", "خشک بودن کامل تاج", "فایل استیل بدون تماس", "عایق‌بندی رابردم"],
                correctAnswerIndex: 0,
                explanation: "الکترولیت اضافی باعث اتصال کوتاه و قرائت کاذب کوتاه می‌شود [4].",
              })),
            } as unknown as T,
            raw: makeRaw(20),
          };
        }
        if (userPrompt.includes("Section Markdown:")) {
          const m = userPrompt.match(/Heading:\s*(.+)/);
          if (m?.[1]) reviewedHeadings.push(m[1].trim());
          return {
            data: {
              needsRevision: false,
              criticalFailures: [],
              unsupportedClaims: [],
              moderateIssues: [],
              minorImprovements: [],
              issues: [],
              persianIssues: [],
              seoIssues: [],
              genericityScore: 15,
              genericityIssues: [],
              rubricScores: {
                scientificAccuracy: 90,
                practicalUsefulness: 88,
                originality: 85,
                completeness: 88,
                educationalClarity: 90,
                logicalStructure: 90,
                persianQuality: 92,
                seoQuality: 88,
              },
              summary: "بخش با کیفیت علمی و فارسی استاندارد تایید شد.",
            } as unknown as T,
            raw: makeRaw(40),
          };
        }
        if (sys.includes("outline") || userPrompt.includes("Research Synthesis")) {
          return {
            data: {
              title: "مدیریت خطاهای اپکس لوکیتور الکترونیکی در کانال‌های کلسیفیده و تحلیل‌رفته",
              slug: "managing-electronic-apex-locator-errors-calcified-resorbed-canals",
              summary: "مقاله جامع بالینی درباره خطاهای اپکس لوکیتور در کانال‌های کلسیفیده و تحلیل‌رفته.",
              seoTitle: "مدیریت خطاهای اپکس لوکیتور الکترونیکی",
              seoDescription: "بررسی علمی خطاهای اپکس لوکیتور در کانال کلسیفیده و تحلیل‌رفته.",
              seoKeywords: ["اپکس لوکیتور", "طول کارکرد"],
              tags: ["اندودانتیکس"],
              keyTakeaways: ["کنترل الکترولیت", "تطبیق با رادیوگرافی پری‌اپیکال", "گلایدپث ایمن"],
              plannedTablesCount: 3,
              hasComparisonTable: true,
              sections: sectionRoles.map((s) => ({
                heading: s.heading,
                role: s.role,
                targetWords: 300,
                minParagraphs: 2,
                hasTable: s.hasTable,
                plannedTables: s.hasTable ? 1 : 0,
                requiresCaseStudy: s.requiresCaseStudy,
                mustInclude: ["پروتکل عملی کنترل خطا", "نکته بالینی مستند", s.heading],
                requiredSpecifics: ["معیار میلی‌متری و توالی ابزار"],
                referenceIndices: [1, 2, 3],
              })),
              extraSections: [
                { heading: "ملاحظات ویژه در بیماران پرخطر", role: "special_populations", targetWords: 260, mustInclude: ["پایش سیستمیک"] },
                { heading: "محدودیت شواهد فعلی", role: "evidence_limitations", targetWords: 260, mustInclude: ["شکاف پژوهشی"] },
              ],
            } as unknown as T,
            raw: makeRaw(25),
          };
        }
        return {
          data: {
            title: "مدیریت خطاهای اپکس لوکیتور الکترونیکی در کانال‌های کلسیفیده و تحلیل‌رفته",
            slug: "managing-electronic-apex-locator-errors-calcified-resorbed-canals",
            englishQuery: "electronic apex locator errors calcified resorbed root canals",
            subcategory: "endodontics",
            educationalObjective: "آموزش گام‌به‌گام تشخیص و کنترل خطای اپکس لوکیتور",
            clinicalFocus: "working length in calcified and resorbed canals",
            targetQuestions: ["علت خطا چیست؟", "راهکار بالینی چیست؟"],
            keywords: ["اپکس لوکیتور", "طول کارکرد"],
            seoTitle: "مدیریت خطاهای اپکس لوکیتور الکترونیکی",
            seoDescription: "بررسی جامع علل و راهکارهای کنترل خطای اپکس لوکیتور در کانال‌های کلسیفیده و تحلیل‌رفته.",
            specificityRationale: "Focused single endodontic troubleshooting problem",
            estimatedWordDepth: 3400,
            shouldProceed: true,
          } as unknown as T,
          raw: makeRaw(20),
        };
      },
    });

    const refs = makeEndoRefs();
    const researchProviderOverride = {
      providers: {
        pubmed: async () => refs,
        europePmc: async () => [],
        crossref: async () => [],
        openalex: async () => [],
      },
    };
    // Run Stages 1..5 cleanly
    const runUpToStage5 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride,
      strictMasterFixGates: true,
      maxStepsPerInvocation: 5,
      maxSectionsPerHop: 20,
      sleepMs: async () => {},
    });
    assert.equal(runUpToStage5.status, "queued", `Expected queued, got ${runUpToStage5.status}: ${runUpToStage5.error || ""}`);
    assert.equal(runUpToStage5.nextStep, "independent_review");

    const postDraftStep = await db
      .prepare("SELECT output_json FROM job_steps WHERE job_id = ? AND step_name = 'drafting'")
      .bind(jobId)
      .first<{ output_json: string }>();
    const postDraftJob = await db
      .prepare("SELECT inline_images_plan_json FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<{ inline_images_plan_json: string }>();
    const draftPayload = JSON.parse(postDraftStep!.output_json) as { blocks: Array<Record<string, any>> };
    const blocks = draftPayload.blocks;
    const fullText = JSON.stringify(blocks);

    // Garbled terms repaired deterministically
    assert.ok(!/پری‌آمیکال|پره‌پرپریشن|اوربروز/.test(fullText));
    assert.ok(fullText.includes("پری‌اپیکال"));
    assert.ok(fullText.includes("آماده‌سازی کانال (پرپریشن)"));

    // Leaked fake "منابع علمی" (with "—") and plain-text "سؤالات خودارزیابی" stripped,
    // replaced by canonical FAQ + 4 interactive quiz blocks + clickable references!
    assert.ok(!blocks.some((b) => b.type === "text" && String(b.value).trim() === "—"));
    const quizBlocks = blocks.filter((b) => b.type === "quiz");
    assert.equal(quizBlocks.length, 4, "Expected 4 interactive quiz blocks after stripping plain-text self-test leak");
    assert.ok(
      blocks.some((b) => b.type === "heading" && b.value?.text === "سوالات متداول بالینی"),
      "Expected canonical FAQ heading"
    );
    assert.ok(
      blocks.some((b) => b.type === "heading" && b.value?.text === "منابع علمی و مراجع تاییدشده"),
      "Expected canonical verified references heading"
    );

    // Fallback inline image slots injected even when LLM emitted 0 [IMAGE_SLOT] lines
    const inlinePlan = JSON.parse(postDraftJob!.inline_images_plan_json || "[]");
    assert.ok(inlinePlan.length >= 1, "Expected fallback inline image slots in inline_images_plan_json");

    // Count substantive H2 sections produced by Stage 5 (12 primary + any reserve sections drafted to reach minWords)
    const substantiveH2Count = blocks.filter(
      (b) =>
        b.type === "heading" &&
        b.value?.level === "h2" &&
        !/سوالات متداول|آزمون کوتاه|منابع علمی و مراجع/.test(String(b.value?.text || ""))
    ).length;
    assert.ok(substantiveH2Count >= 12, `Expected >= 12 substantive H2 sections, got ${substantiveH2Count}`);

    // Verify Stage 6 mid-stage yield + resume covers ALL substantive H2 sections (> 10)
    // First hop with very small maxInvocationDurationMs triggers checkpoint yield after partial section reviews
    const hop1 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: () => {
        const base = adapterFactory();
        return {
          ...base,
          generateStructuredOutput: async <T>(modelId: string, req: any) => {
            await new Promise((r) => setTimeout(r, 35));
            return base.generateStructuredOutput<T>(modelId, req);
          },
        };
      },
      researchProviderOverride,
      strictMasterFixGates: true,
      maxInvocationDurationMs: 120,
      sleepMs: async () => {},
    });
    assert.equal(hop1.continued, true, "Expected Stage 6 independent_review to yield mid-stage when budget runs low");

    const midStepRow = await db
      .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'independent_review'")
      .bind(jobId)
      .first<{ input_json: string | null }>();
    const midCheckpoint = JSON.parse(midStepRow!.input_json || "{}");
    assert.ok(
      Array.isArray(midCheckpoint.completedSectionReviews) &&
        midCheckpoint.completedSectionReviews.length >= 1 &&
        midCheckpoint.completedSectionReviews.length < substantiveH2Count,
      `Expected partial checkpoint in independent_review, got ${midCheckpoint.completedSectionReviews?.length}`
    );

    // Resume Stage 6 with maxStepsPerInvocation = 1 so it stops cleanly right after completing independent_review
    const hop2 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride,
      strictMasterFixGates: true,
      maxStepsPerInvocation: 1,
      sleepMs: async () => {},
    });
    assert.equal(hop2.status, "queued");

    const doneStepRow = await db
      .prepare("SELECT status, output_json FROM job_steps WHERE job_id = ? AND step_name = 'independent_review'")
      .bind(jobId)
      .first<{ status: string; output_json: string | null }>();
    assert.equal(doneStepRow?.status, "completed");
    const reviewOutput = JSON.parse(doneStepRow!.output_json || "{}");
    const h2List = blocks.filter((b) => b.type === "heading").map((b) => `${b.value?.level}:${b.value?.text}`);
    const revList = (reviewOutput.sectionReviews || []).map((r: any) => r.heading);
    assert.equal(
      reviewOutput.sectionReviews?.length,
      substantiveH2Count,
      `Expected all ${substantiveH2Count} substantive H2 sections reviewed across yield/resume, got ${reviewOutput.sectionReviews?.length}. H2s=${JSON.stringify(h2List)} vs Revs=${JSON.stringify(revList)}`
    );
    assert.equal(reviewedHeadings.length, substantiveH2Count);
  });
});

describe("Cross-Hop Resumability & Self-Healing Schema Regression", () => {
  it("ensureWorkerRuntimeSchemaAndPrompt heals pre-0005 D1 schema so stale recovery uses full visibility & continuation queue", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange(4));
    await ensureWorkerRuntimeSchemaAndPrompt(db);

    const jobColsRes = await db.prepare("PRAGMA table_info(article_jobs)").all<{ name: string }>();
    const jobColNames = new Set(jobColsRes.results.map((r) => r.name));
    for (const col of [
      "last_heartbeat_at",
      "last_progress_at",
      "execution_id",
      "worker_id",
      "pause_reason",
      "continuation_hop",
      "needs_review_reason",
    ]) {
      assert.ok(jobColNames.has(col), `Expected article_jobs.${col} after self-healing`);
    }

    const qTable = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_continuation_queue'")
      .first<{ name: string }>();
    assert.equal(qTable?.name, "job_continuation_queue");

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryId: "cat-impl",
      categoryName: "ایمپلنتولوژی",
      requestedTopic: "برنامه ریزی ایمپلنت با CBCT",
      contentDepth: "deep",
    });

    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'running', current_stage = 'outlining', execution_id = 'exec-stale-1',
             last_heartbeat_at = '2020-01-01T00:00:00.000Z',
             lease_expires_at = '2020-01-01T00:01:00.000Z',
             updated_at = '2020-01-01T00:00:00.000Z'
         WHERE id = ?`
      )
      .bind(jobId)
      .run();
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'running', execution_state = 'running', execution_id = 'exec-stale-1',
             last_heartbeat_at = '2020-01-01T00:00:00.000Z',
             lease_expires_at = '2020-01-01T00:01:00.000Z'
         WHERE job_id = ? AND step_name = 'outlining'`
      )
      .bind(jobId)
      .run();

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
    };
    const dispatched: Array<{ jobId: string; nextStepName: string }> = [];
    const stalledRes = await detectAndRecoverStalledJobs(env, {
      now: new Date("2026-12-18T12:00:00.000Z"),
      dispatchContinuation: async (p) => {
        dispatched.push({ jobId: p.jobId, nextStepName: p.nextStepName });
      },
    });

    assert.equal(stalledRes.recoveredCount, 1);
    assert.deepEqual(stalledRes.dispatchedJobIds, [jobId]);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].nextStepName, "outlining");

    const updatedJob = await db
      .prepare("SELECT status, error_summary FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<{ status: string; error_summary: string | null }>();
    assert.equal(updatedJob?.status, "queued");
    assert.ok(
      !String(updatedJob?.error_summary || "").includes("Recovered from stale execution in"),
      `Expected full-visibility recovery message instead of legacy fallback: ${updatedJob?.error_summary}`
    );

    const qRow = await db
      .prepare("SELECT step_name, trigger_source FROM job_continuation_queue WHERE job_id = ?")
      .bind(jobId)
      .first<{ step_name: string; trigger_source: string }>();
    assert.equal(qRow?.step_name, "outlining");
    assert.equal(qRow?.trigger_source, "stale_recovery");
  });

  it("Stage 4 outlining checkpoints failed validation attempts & yields cleanly across hops without repeating attempt 1", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);
    await db
      .prepare(
        "UPDATE automation_settings SET quality_threshold = 70, min_word_count_deep = 2400 WHERE id = 'default'"
      )
      .run();

    const enc = await encryptSecret("sk-outline-key-123456", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, category, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('prov-o', 'gemini', 'Outline Prov', 'primary', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'AIza***', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window)
         VALUES ('pm-o', 'prov-o', 'outline-v1', 'Outline V1', 1, 1, 1, 1000000)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms)
         VALUES ('rt-o', 'article_outlining', 'prov-o', 'outline-v1', 1, 1, 1, 15000)`
      )
      .run();

    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryId: "cat-impl",
      categoryName: "ایمپلنتولوژی",
      requestedTopic: "ارزیابی سه‌بعدی CBCT در ایمپلنت‌های ناحیه استتیک",
      contentDepth: "deep",
    });

    const refs = makeEndoRefs();
    const topicPayload = {
      title: "ارزیابی سه‌بعدی CBCT در ایمپلنت‌های ناحیه استتیک",
      slug: "cbct-esthetic-implant",
      subcategory: "CBCT",
      educationalObjective: "بررسی دقیق استخوان با CBCT",
      keywords: ["CBCT", "ایمپلنت"],
      seoTitle: "ارزیابی سه‌بعدی CBCT در ایمپلنت",
      seoDescription: "تحلیل CBCT در ایمپلنت.",
      shouldProceed: true,
    };
    const researchPayload = {
      queries: ["CBCT implant"],
      references: refs,
      evidenceQuality: "strong",
      conflictSummary: "None",
    };
    const synthesisPayload = {
      establishedFacts: ["CBCT ضخامت صفحه باکال را دقیق نشان می‌دهد [1]."],
      uncertainties: [],
      clinicalConsiderations: ["فاصله ایمن تا کانال عصبی [2]."],
      educationalGaps: [],
    };
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'queued', current_stage = 'outlining', title = ?, slug = ?
         WHERE id = ?`
      )
      .bind(topicPayload.title, topicPayload.slug, jobId)
      .run();
    for (const [step, out] of [
      ["topic_selection", topicPayload],
      ["research", researchPayload],
      ["research_synthesis", synthesisPayload],
    ] as const) {
      await db
        .prepare(
          `UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ?
           WHERE job_id = ? AND step_name = ?`
        )
        .bind(JSON.stringify(out), jobId, step)
        .run();
    }

    const fullRoles = [
      { heading: "مقدمه و اهمیت ارزیابی سه‌بعدی", role: "intro_epidemiology", hasTable: false, requiresCaseStudy: false },
      { heading: "آناتومی باکال و پاتوفیزیولوژی تحلیل استخوان", role: "pathology_mechanism", hasTable: false, requiresCaseStudy: false },
      { heading: "جدول علل و ریسک‌فاکتورهای شکست ایمپلنت", role: "etiology_risk_factors", hasTable: true, requiresCaseStudy: false },
      { heading: "پروتکل تصویربرداری، تشخیص و CBCT", role: "diagnosis_imaging", hasTable: false, requiresCaseStudy: false },
      { heading: "جدول مقایسه بالینی روش‌های جراحی دیجیتال", role: "differential_comparison", hasTable: true, requiresCaseStudy: false },
      { heading: "پروتکل پیشگیری از آسیب عصبی و پیامدهای عدم درمان", role: "prevention_protocol", hasTable: false, requiresCaseStudy: false },
      { heading: "جدول گام‌به‌گام برنامه‌ریزی و مدیریت ایمپلنت", role: "step_by_step_management", hasTable: true, requiresCaseStudy: false },
      { heading: "ابزارها، گاید جراحی و نکات عملی کنار صندلی (Chairside)", role: "materials_and_tools", hasTable: false, requiresCaseStudy: false },
      { heading: "خطاهای رایج و عوارض در تفسیر CBCT", role: "common_errors_complications", hasTable: false, requiresCaseStudy: false },
      { heading: "سناریوی بالینی فرضی (آموزشی)", role: "clinical_case_study", hasTable: false, requiresCaseStudy: true },
      { heading: "پیش‌آگهی و پیگیری رادیوگرافیک", role: "prognosis_followup", hasTable: false, requiresCaseStudy: false },
      { heading: "چک‌لیست خلاصه و جمع‌بندی نهایی", role: "summary_checklist_conclusion", hasTable: false, requiresCaseStudy: false },
    ];

    let outlineCallCount = 0;
    let sawAttempt1FeedbackOnCall2 = false;
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: () => ({ category: "unknown", httpStatus: 500, retryable: false, skipModelImmediately: false, retryAfterSeconds: null, message: "unknown" }),
      generateText: async () => ({
        text: "",
        latencyMs: 10,
        finishReason: "stop",
        promptTokens: 10,
        completionTokens: 10,
        totalTokens: 20,
        estimatedCostUsd: 0,
        isCostEstimated: false,
      }),
      generateStructuredOutput: async <T>(_modelId: string, req: { userPrompt: string }) => {
        outlineCallCount++;
        if (outlineCallCount === 1) {
          await new Promise((r) => setTimeout(r, 45));
          return {
            data: {
              title: topicPayload.title,
              learningObjectives: ["هدف ۱"],
              sections: fullRoles.slice(0, 4).map((s) => ({
                heading: s.heading,
                role: s.role,
                subheadings: ["زیربخش ۱", "زیربخش ۲"],
                keyPoints: ["نکته ۱"],
                mustInclude: ["جزئیات"],
                targetWordCount: 250,
                plannedTables: 0,
                referenceIndices: [1],
              })),
              includeTableOrChecklist: false,
              plannedTablesCount: 0,
              includeHypotheticalScenario: false,
              keyTakeaways: ["نکته کلیدی"],
            } as unknown as T,
            raw: { text: "{}", latencyMs: 45, finishReason: "stop", promptTokens: 50, completionTokens: 100, totalTokens: 150, estimatedCostUsd: 0, isCostEstimated: false },
          };
        }
        sawAttempt1FeedbackOnCall2 = (req.userPrompt || "").includes("PREVIOUS OUTLINE WAS REJECTED");
        return {
          data: {
            title: topicPayload.title,
            learningObjectives: ["هدف ۱", "هدف ۲"],
            sections: fullRoles.map((s) => ({
              heading: s.heading,
              role: s.role,
              subheadings: ["مبانی", "پروتکل"],
              keyPoints: ["تحلیل بالینی"],
              mustInclude: ["جزئیات بالینی"],
              subQuestions: ["چگونه ارزیابی شود؟"],
              requiredSpecifics: ["پروتکل عملی"],
              targetWordCount: 260,
              plannedTables: s.hasTable ? 1 : 0,
              hasTable: s.hasTable,
              referenceIndices: [1, 2],
            })),
            includeTableOrChecklist: true,
            plannedTablesCount: 3,
            includeHypotheticalScenario: true,
            keyTakeaways: ["جمع‌بندی بالینی"],
          } as unknown as T,
          raw: { text: "{}", latencyMs: 25, finishReason: "stop", promptTokens: 50, completionTokens: 300, totalTokens: 350, estimatedCostUsd: 0, isCostEstimated: false },
        };
      },
    });

    const hop1 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      strictMasterFixGates: true,
      maxInvocationDurationMs: 70,
      sleepMs: async () => {},
    });
    assert.equal(hop1.status, "queued");
    assert.equal(hop1.continued, true);
    assert.equal(hop1.nextStep, "outlining");
    assert.equal(outlineCallCount, 1, "Expected Hop 1 to stop after Attempt 1 and yield before Attempt 2");

    const outStepMid = await db
      .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'outlining'")
      .bind(jobId)
      .first<{ input_json: string | null }>();
    const outCp = JSON.parse(outStepMid!.input_json || "{}");
    assert.equal(outCp.attemptsDone, 1);

    const hop2 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      strictMasterFixGates: true,
      maxStepsPerInvocation: 1,
      sleepMs: async () => {},
    });
    assert.equal(hop2.status, "queued");
    assert.equal(hop2.nextStep, "drafting");
    assert.equal(outlineCallCount, 2, "Expected Hop 2 to resume directly at Attempt 2 without repeating Attempt 1");
    assert.equal(sawAttempt1FeedbackOnCall2, true);
  });

  it("Stage 5 drafting saves initial section draft BEFORE yielding during auto-expansion and resumes expansion + SEO/FAQ cleanly", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);
    await db
      .prepare("UPDATE automation_settings SET quality_threshold = 70, min_word_count_standard = 700 WHERE id = 'default'")
      .run();

    const enc = await encryptSecret("sk-draft-key-123456", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, category, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('prov-d', 'gemini', 'Draft Prov', 'primary', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'AIza***', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window)
         VALUES ('pm-d', 'prov-d', 'draft-v1', 'Draft V1', 1, 1, 1, 1000000)`
      )
      .run();
    for (const t of ["article_writing", "article_expansion", "seo_optimization", "faq_generation"]) {
      await db
        .prepare(
          `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms)
           VALUES (?, ?, 'prov-d', 'draft-v1', 1, 1, 1, 15000)`
        )
        .bind(`rt-${t}`, t)
        .run();
    }

    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryId: "cat-impl",
      categoryName: "ایمپلنتولوژی",
      requestedTopic: "ارزیابی استخوان آلوئولار با CBCT در ایمپلنت",
      contentDepth: "standard",
      enableImages: false,
    });

    const refs = makeEndoRefs();
    const topicPayload = {
      title: "ارزیابی استخوان آلوئولار با CBCT در ایمپلنت",
      slug: "cbct-alveolar-implant",
      subcategory: "CBCT",
      educationalObjective: "بررسی استخوان آلوئولار با CBCT",
      keywords: ["CBCT", "ایمپلنت"],
      seoTitle: "ارزیابی استخوان آلوئولار با CBCT",
      seoDescription: "تحلیل استخوان آلوئولار با CBCT.",
      shouldProceed: true,
    };
    const researchPayload = { queries: ["CBCT"], references: refs, evidenceQuality: "strong", conflictSummary: "None" };
    const synthesisPayload = { establishedFacts: ["CBCT [1]."], uncertainties: [], clinicalConsiderations: ["[2]."], educationalGaps: [] };
    const outlinePayload = {
      title: topicPayload.title,
      learningObjectives: ["هدف ۱"],
      sections: [
        { heading: "بخش اول ارزیابی سه‌بعدی", subheadings: ["زیربخش"], keyPoints: ["نکته"], mustInclude: ["جزئیات"], targetWordCount: 400, referenceIndices: [1] },
        { heading: "بخش دوم اجرای جراحی", subheadings: ["زیربخش"], keyPoints: ["نکته"], mustInclude: ["جزئیات"], targetWordCount: 400, referenceIndices: [2] },
      ],
      extraSections: [],
      includeTableOrChecklist: false,
      keyTakeaways: ["نکته کلیدی"],
    };
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'queued', current_stage = 'drafting', title = ?, slug = ?
         WHERE id = ?`
      )
      .bind(topicPayload.title, topicPayload.slug, jobId)
      .run();
    for (const [step, out] of [
      ["topic_selection", topicPayload],
      ["research", researchPayload],
      ["research_synthesis", synthesisPayload],
      ["outlining", outlinePayload],
    ] as const) {
      await db
        .prepare(
          `UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ?
           WHERE job_id = ? AND step_name = ?`
        )
        .bind(JSON.stringify(out), jobId, step)
        .run();
    }

    let writeCalls = 0;
    let expandCalls = 0;
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: () => ({ category: "unknown", httpStatus: 500, retryable: false, skipModelImmediately: false, retryAfterSeconds: null, message: "unknown" }),
      generateText: async (_m, req: { userPrompt?: string }) => {
        writeCalls++;
        await new Promise((r) => setTimeout(r, 45));
        const matchedHeading = String(req.userPrompt || "").match(/"heading":"([^"]+)"/)?.[1] || "";
        const heading = matchedHeading || "بخش دوم اجرای جراحی";
        // Section 1 initially short (~130 words < 320 minAccept) to trigger auto-expansion; Section 2 full (>= 360 body words)
        const words = heading.includes("بخش اول") ? 130 : 420;
        return {
          text: `## ${heading}\n\n${makeClinicalPersianParagraph(heading, writeCalls, words)}`,
          latencyMs: 45,
          finishReason: "stop",
          promptTokens: 50,
          completionTokens: 200,
          totalTokens: 250,
          estimatedCostUsd: 0,
          isCostEstimated: false,
        };
      },
      generateStructuredOutput: async <T>(_m: string, req: { systemPrompt: string; userPrompt: string }) => {
        const sys = req.systemPrompt || "";
        const raw = { text: "{}", latencyMs: 30, finishReason: "stop", promptTokens: 40, completionTokens: 150, totalTokens: 190, estimatedCostUsd: 0, isCostEstimated: false };
        if (sys.includes("Expand and enrich ONLY section")) {
          expandCalls++;
          await new Promise((r) => setTimeout(r, 30));
          return {
            data: {
              title: "بخش اول ارزیابی سه‌بعدی",
              blocks: [
                { id: "h2-1", type: "heading", value: { text: "بخش اول ارزیابی سه‌بعدی", level: "h2" } },
                { id: "p-1", type: "text", value: makeClinicalPersianParagraph("گسترش بخش اول", 1, 420) },
              ],
            } as unknown as T,
            raw,
          };
        }
        if (sys.includes("Generate refined Persian SEO")) {
          return {
            data: {
              slug: "cbct-alveolar-implant",
              summary: "خلاصه بالینی ایمپلنت",
              seoTitle: "ارزیابی استخوان آلوئولار با CBCT در ایمپلنت",
              seoDescription: "تحلیل CBCT در ایمپلنت‌های دندانی.",
              seoKeywords: ["CBCT", "ایمپلنت"],
              tags: ["ایمپلنتولوژی"],
            } as unknown as T,
            raw,
          };
        }
        return {
          data: {
            faqs: Array.from({ length: 6 }, (_, i) => ({
              question: `سوال بالینی ${i + 1} درباره CBCT چیست؟`,
              answer: "ارزیابی استخوان با CBCT دقت جراحی را افزایش می‌دهد [1].",
            })),
          } as unknown as T,
          raw,
        };
      },
    });

    // Hop 1: Drafts Section 1 short, persists checkpoint immediately, yields BEFORE expansion because remainingMs < 13s
    const hop1 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      maxInvocationDurationMs: 70,
      sleepMs: async () => {},
    });
    assert.equal(hop1.continued, true);
    assert.equal(hop1.nextStep, "drafting");
    assert.equal(writeCalls, 1);
    assert.equal(expandCalls, 0);

    const cp1Row = await db
      .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'drafting'")
      .bind(jobId)
      .first<{ input_json: string | null }>();
    const cp1 = JSON.parse(cp1Row!.input_json || "{}");
    assert.equal(cp1.completedSections?.length, 1, "Section 1 initial draft must be checkpointed before yielding for expansion");
    assert.equal(cp1.completedSections[0].expansionCount, 0);

    // Subsequent hops: resume expansion for Section 1, draft Section 2, and complete SEO + FAQ across yields
    let safetyHops = 0;
    let finalRes: Awaited<ReturnType<typeof runArticleJobPipeline>> | null = null;
    while (safetyHops < 8) {
      safetyHops++;
      const res = await runArticleJobPipeline({
        env,
        jobId,
        adapterFactory,
        maxStepsPerInvocation: 1,
        maxInvocationDurationMs: 250,
        sleepMs: async () => {},
      });
      finalRes = res;
      if (res.nextStep === "independent_review") break;
    }

    assert.equal(finalRes?.nextStep, "independent_review");
    assert.equal(writeCalls, 2, "Neither Section 1 nor Section 2 should ever be re-drafted across hops");
    assert.equal(expandCalls, 1, "Pending expansion for Section 1 should run exactly once on resume");
  });

  it("recoverWaitingJobs does not double-dispatch a stalled job via processQueuedJobs in the same Cron tick", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryId: "cat-impl",
      categoryName: "ایمپلنتولوژی",
      requestedTopic: "ارزیابی استخوان با CBCT",
      contentDepth: "deep",
    });

    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'running', current_stage = 'drafting', execution_id = 'exec-stalled-dup',
             last_heartbeat_at = '2020-01-01T00:00:00.000Z',
             lease_expires_at = '2020-01-01T00:01:00.000Z',
             updated_at = '2020-01-01T00:00:00.000Z'
         WHERE id = ?`
      )
      .bind(jobId)
      .run();
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'running', execution_state = 'running', execution_id = 'exec-stalled-dup',
             last_heartbeat_at = '2020-01-01T00:00:00.000Z',
             lease_expires_at = '2020-01-01T00:01:00.000Z'
         WHERE job_id = ? AND step_name = 'drafting'`
      )
      .bind(jobId)
      .run();

    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    const dispatchedIds: string[] = [];
    const res = await recoverWaitingJobs(env, {
      now: new Date("2026-12-18T12:00:00.000Z"),
      skipInlineExecution: true,
      dispatchContinuation: async (p) => {
        dispatchedIds.push(p.jobId);
      },
      runPipelineFn: async () => ({ status: "queued" }),
    });

    assert.equal(res.stalledRecovered, 1);
    assert.deepEqual(dispatchedIds, [jobId], "Job should be dispatched exactly once (not duplicated by processQueuedJobs)");
    assert.equal(res.queuedProcessed, 0);
  });
});

describe("Production Activity Log CSV Fixes Regression", () => {
  it("runScheduledAiMaintenance defers model probing when pending jobs exist and caps default probes at 2", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("sk-maint-key-123456", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, category, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('prov-m', 'gemini', 'Maint Prov', 'primary', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'AIza***', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    for (let i = 1; i <= 4; i++) {
      await db
        .prepare(
          `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window)
           VALUES (?, 'prov-m', ?, ?, 1, 1, 1, 1000000)`
        )
        .bind(`pm-m-${i}`, `maint-model-${i}`, `Maint Model ${i}`)
        .run();
      await db
        .prepare(
          `INSERT INTO model_health (provider_id, model_id, audit_classification, health_status, is_archived, is_deprecated)
           VALUES ('prov-m', ?, 'UNKNOWN', 'unknown', 0, 0)`
        )
        .bind(`maint-model-${i}`)
        .run();
    }
    await db
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('ai_maintenance_state', ?, datetime('now'))`
      )
      .bind(JSON.stringify({ lastDiscoveryAt: new Date("2026-12-20T12:00:00.000Z").toISOString() }))
      .run();

    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    const probeCalls: string[] = [];
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: () => ({ category: "unknown", httpStatus: 500, retryable: false, skipModelImmediately: false, retryAfterSeconds: null, message: "err" }),
      generateText: async (modelId) => {
        probeCalls.push(modelId);
        return {
          text: "OK",
          latencyMs: 5,
          finishReason: "stop",
          promptTokens: 2,
          completionTokens: 2,
          totalTokens: 4,
          estimatedCostUsd: 0,
          isCostEstimated: false,
        };
      },
      generateStructuredOutput: async <T>() => {
        throw new Error("unused");
      },
    });

    // Insert a queued job -> skipProbingIfPendingJobs must defer all background probes
    await createArticleJob(db, {
      triggerType: "scheduled",
      contentDepth: "deep",
    });

    const deferred = await runScheduledAiMaintenance(env, new Date("2026-12-20T12:05:00.000Z"), {
      skipProbingIfPendingJobs: true,
      adapterFactory,
    });
    assert.equal(deferred.probedModelsCount, 0);
    assert.equal(probeCalls.length, 0);

    // Clear queued job -> default maxProbes caps probes at 2 (never 4)
    await db.prepare("UPDATE article_jobs SET status = 'completed'").run();
    const idleRun = await runScheduledAiMaintenance(env, new Date("2026-12-20T12:05:00.000Z"), {
      skipProbingIfPendingJobs: true,
      adapterFactory,
    });
    assert.equal(idleRun.probedModelsCount, 2);
    assert.equal(probeCalls.length, 2);
  });

  it("detectAndRecoverStalledJobs logs stale_dispatch_failed and bounds inline fallback duration", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);

    const jobId = await createArticleJob(db, {
      triggerType: "scheduled",
      requestedTopic: "مدیریت خطای اپکس لوکیتور در کانال کلسیفیده",
      contentDepth: "deep",
    });
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'running', current_stage = 'outlining', execution_id = 'exec-fail-disp',
             last_heartbeat_at = '2020-01-01T00:00:00.000Z',
             lease_expires_at = '2020-01-01T00:01:00.000Z',
             updated_at = '2020-01-01T00:00:00.000Z'
         WHERE id = ?`
      )
      .bind(jobId)
      .run();
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'running', execution_state = 'running', execution_id = 'exec-fail-disp',
             last_heartbeat_at = '2020-01-01T00:00:00.000Z',
             lease_expires_at = '2020-01-01T00:01:00.000Z'
         WHERE job_id = ? AND step_name = 'outlining'`
      )
      .bind(jobId)
      .run();

    let fallbackBudgetSeen: number | undefined;
    await detectAndRecoverStalledJobs(
      { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY },
      {
        now: new Date("2026-12-20T12:00:00.000Z"),
        dispatchContinuation: async () => {
          throw new Error("Continuation endpoint returned HTTP 404: error code: 1042");
        },
        runPipelineFn: async (args) => {
          fallbackBudgetSeen = args.maxInvocationDurationMs;
          return { status: "queued" };
        },
      }
    );

    assert.equal(fallbackBudgetSeen, 25_000);
    const logRow = await db
      .prepare(
        "SELECT action, error_code FROM activity_logs WHERE job_id = ? AND action = 'stale_dispatch_failed' LIMIT 1"
      )
      .bind(jobId)
      .first<{ action: string; error_code: string | null }>();
    assert.equal(logRow?.action, "stale_dispatch_failed");
    assert.equal(logRow?.error_code, "STALE_DISPATCH_FAILED");
  });

  it("POST /api/v1/providers returns 409 PROVIDER_ALREADY_CONNECTED on case-insensitive duplicate slug instead of 500", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
    };
    const setupRes = await handleWorkerRequest(
      new Request("https://bot.dentalfy.ir/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "StrongPassword123!", displayName: "Admin" }),
      }),
      env
    );
    const { sessionToken } = (await setupRes.json()) as { sessionToken: string };
    assert.ok(sessionToken);

    const req1 = new Request("https://bot.dentalfy.ir/api/v1/providers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        slug: "google-gemini",
        name: "Google Gemini",
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "AIzaSyTestKey1234567890",
      }),
    });
    const res1 = await handleWorkerRequest(req1, env);
    assert.equal(res1.status, 201);

    const req2 = new Request("https://bot.dentalfy.ir/api/v1/providers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        slug: "GOOGLE-GEMINI",
        name: "Google Gemini Duplicate",
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "AIzaSyTestKey9876543210",
      }),
    });
    const res2 = await handleWorkerRequest(req2, env);
    assert.equal(res2.status, 409);
    const json2 = (await res2.json()) as { code?: string };
    assert.equal(json2.code, "PROVIDER_ALREADY_CONNECTED");
  });

  it("MIN_STAGE_BUDGET_MS prevents starved AI hops after earlier stages", () => {
    for (const stage of [
      "topic_selection",
      "research_synthesis",
      "outlining",
      "drafting",
      "independent_review",
      "revision",
    ]) {
      assert.ok(
        MIN_STAGE_BUDGET_MS[stage] >= 18_000,
        `Expected MIN_STAGE_BUDGET_MS.${stage} >= 18000, got ${MIN_STAGE_BUDGET_MS[stage]}`
      );
    }
  });

  it("detectAndRecoverStalledJobs escalates repeatedly stalled outlining jobs (stalled_count >= 5) to needs_review", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange());
    await ensureAutomationSeedData(db);

    const jobId = await createArticleJob(db, {
      triggerType: "scheduled",
      requestedTopic: "برنامه‌ریزی ایمپلنت در ناحیه استتیک",
      contentDepth: "deep",
    });
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'running', current_stage = 'outlining', execution_id = 'exec-loop-5',
             stalled_count = 5,
             last_heartbeat_at = '2020-01-01T00:00:00.000Z',
             lease_expires_at = '2020-01-01T00:01:00.000Z',
             updated_at = '2020-01-01T00:00:00.000Z'
         WHERE id = ?`
      )
      .bind(jobId)
      .run();
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'running', execution_state = 'running', execution_id = 'exec-loop-5',
             last_heartbeat_at = '2020-01-01T00:00:00.000Z',
             lease_expires_at = '2020-01-01T00:01:00.000Z'
         WHERE job_id = ? AND step_name = 'outlining'`
      )
      .bind(jobId)
      .run();

    let dispatched = false;
    const res = await detectAndRecoverStalledJobs(
      { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY },
      {
        now: new Date("2026-12-20T12:00:00.000Z"),
        dispatchContinuation: async () => {
          dispatched = true;
        },
      }
    );

    assert.equal(dispatched, false);
    assert.equal(res.recoveredCount, 0);
    const updated = await db
      .prepare("SELECT status, last_error_code FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<{ status: string; last_error_code: string | null }>();
    assert.equal(updated?.status, "needs_review");
    assert.equal(updated?.last_error_code, "STALE_RECOVERY_LIMIT_EXCEEDED");

    const logRow = await db
      .prepare(
        "SELECT action, error_code FROM activity_logs WHERE job_id = ? AND action = 'stale_recovery_limit_exceeded' LIMIT 1"
      )
      .bind(jobId)
      .first<{ action: string; error_code: string | null }>();
    assert.equal(logRow?.action, "stale_recovery_limit_exceeded");
    assert.equal(logRow?.error_code, "STALE_RECOVERY_LIMIT_EXCEEDED");
  });

  it("repairs garbled abutment term (ابزرنت -> اباتمنت) and rejects broad 'راهنمای جامع ... در ایمپلنتولوژی' titles", () => {
    const repaired = repairGarbledPersianDentalTerms("انتخاب و استفاده از ابزرنت های مختلف در ایمپلنتولوژی");
    assert.ok(repaired.text.includes("اباتمنت"), `Expected repaired text to include اباتمنت, got: ${repaired.text}`);
    assert.ok(!repaired.text.includes("ابزرنت"));

    const broad1 = scoreTopicSpecificity({
      title: "راهنمای جامع ارزیابی و مدیریت استخوان فک در ایمپلنتولوژی",
    });
    assert.equal(broad1.passed, false);
    assert.equal(broad1.isGeneric, true);

    const broad2 = scoreTopicSpecificity({
      title: "راهنمای جامع انتخاب و استفاده از ابزرنت های مختلف در ایمپلنتولوژی",
    });
    assert.equal(broad2.passed, false);
    assert.equal(broad2.isGeneric, true);

    const specific = scoreTopicSpecificity({
      title: "راهنمای جامع بالینی پوشش مستقیم پالپ با سمان‌های بیوسرامیک",
      angle: "مقایسه MTA و Biodentine در مولرهای دائمی با پوسیدگی عمیق",
      educationalObjective: "پروتکل گام‌به‌گام کنترل خونریزی و سیلینگ تاجی",
      keywords: ["پوشش مستقیم پالپ", "بیوسرامیک", "Biodentine", "MTA"],
    });
    assert.equal(specific.passed, true);
  });

  it("retries ensureWorkerRuntimeSchemaAndPrompt after transient failure instead of caching broken no-op", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange(4));
    let failOnce = true;
    const flakyDb = {
      ...db,
      prepare(query: string) {
        if (failOnce && query.includes("PRAGMA table_info(article_jobs)")) {
          failOnce = false;
          return {
            bind() {
              return this;
            },
            async first() {
              throw new Error("Transient D1 busy");
            },
            async all() {
              throw new Error("Transient D1 busy");
            },
            async run() {
              throw new Error("Transient D1 busy");
            },
          };
        }
        return db.prepare(query);
      },
    };

    await ensureWorkerRuntimeSchemaAndPrompt(flakyDb as any);
    // Second call must retry because the first run failed on article_jobs PRAGMA and evicted cache
    await ensureWorkerRuntimeSchemaAndPrompt(flakyDb as any);

    const jobCols = await db.prepare("PRAGMA table_info(article_jobs)").all<{ name: string }>();
    const jobColSet = new Set(jobCols.results.map((r) => r.name));
    assert.ok(jobColSet.has("last_heartbeat_at"), "Expected article_jobs.last_heartbeat_at to be healed on retry");
    assert.ok(jobColSet.has("stalled_count"), "Expected article_jobs.stalled_count to be healed on retry");
  });

  it("does not prematurely mark a running step stalled at 103s when last_heartbeat_at is null but ageMs < 120s", () => {
    const now = new Date("2026-12-20T20:23:25.000Z");
    const startedAt = new Date(now.getTime() - 103_000).toISOString();
    const expiredLease = new Date(now.getTime() - 13_000).toISOString();

    const notYetStalled = isJobStalled(
      { status: "researching", current_stage: "research_synthesis", lease_expires_at: expiredLease, started_at: startedAt },
      [{ step_name: "research_synthesis", status: "running", started_at: startedAt, last_heartbeat_at: null }],
      now,
      120_000
    );
    assert.equal(notYetStalled.stalled, false);

    const stalledAt125s = isJobStalled(
      { status: "researching", current_stage: "research_synthesis", lease_expires_at: expiredLease, started_at: startedAt },
      [
        {
          step_name: "research_synthesis",
          status: "running",
          started_at: new Date(now.getTime() - 125_000).toISOString(),
          last_heartbeat_at: null,
        },
      ],
      now,
      120_000
    );
    assert.equal(stalledAt125s.stalled, true);
  });

  it("uses Persian recovery message on legacy schema and exposes schemaOk diagnostics on GET /health", async () => {
    const legacyDb = await createLocalNodeD1Database(":memory:", loadMigrationsRange(4));
    await ensureAutomationSeedData(legacyDb);

    const jobId = await createArticleJob(legacyDb, {
      triggerType: "manual",
      categoryId: "cat-impl",
      categoryName: "ایمپلنتولوژی",
      requestedTopic: "پروتکل جراحی ایمپلنت در فک پایین",
      contentDepth: "standard",
    });
    await legacyDb
      .prepare(
        `UPDATE article_jobs
         SET status = 'writing', current_stage = 'drafting',
             lease_expires_at = '2020-01-01T00:01:00.000Z', updated_at = '2020-01-01T00:00:00.000Z'
         WHERE id = ?`
      )
      .bind(jobId)
      .run();
    await legacyDb
      .prepare(
        `UPDATE job_steps
         SET status = 'running', started_at = '2020-01-01T00:00:00.000Z'
         WHERE job_id = ? AND step_name = 'drafting'`
      )
      .bind(jobId)
      .run();

    await detectAndRecoverStalledJobs(
      { DB: legacyDb, ENCRYPTION_MASTER_KEY: MASTER_KEY },
      { now: new Date("2026-12-20T12:00:00.000Z"), autoResume: false }
    );
    const recoveredJob = await legacyDb
      .prepare("SELECT error_summary FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<{ error_summary: string | null }>();
    assert.ok(
      !String(recoveredJob?.error_summary || "").includes("Recovered from stale execution in"),
      `Unexpected English legacy summary: ${recoveredJob?.error_summary}`
    );
    assert.ok(String(recoveredJob?.error_summary || "").includes("drafting"));

    // Verify /health reports missing columns on legacy DB, then schemaOk=true after healing
    const legacyHealthRes = await handleWorkerRequest(
      new Request("https://worker.example/health"),
      { DB: legacyDb, ENCRYPTION_MASTER_KEY: MASTER_KEY }
    );
    const legacyHealth = (await legacyHealthRes.json()) as any;
    assert.equal(legacyHealth.schemaOk, false);
    assert.ok(Array.isArray(legacyHealth.missingColumns) && legacyHealth.missingColumns.includes("article_jobs.last_heartbeat_at"));
    assert.equal(legacyHealth.buildTag, "2026-12-23-production-ready");

    await ensureWorkerRuntimeSchemaAndPrompt(legacyDb);
    const healedHealthRes = await handleWorkerRequest(
      new Request("https://worker.example/health"),
      { DB: legacyDb, ENCRYPTION_MASTER_KEY: MASTER_KEY }
    );
    const healedHealth = (await healedHealthRes.json()) as any;
    assert.equal(healedHealth.schemaOk, true);
    assert.deepEqual(healedHealth.missingColumns, []);
  });

  it("classifies Gemini limit:0/model quota as model-scoped and thinkingBudget/developer instruction as unsupported_parameter", () => {
    const modelQuotaErr = classifyHttpError(
      429,
      "You exceeded your current quota, limit: 0, free_tier_requests, model: gemini-pro-latest"
    );
    assert.equal(modelQuotaErr.quotaScope, "model");

    const thinkingErr = classifyHttpError(400, "Budget 0 is invalid. This model only works in thinking mode.");
    assert.equal(thinkingErr.category, "unsupported_parameter");

    const devInstrErr = classifyHttpError(
      400,
      "Developer instruction is not enabled for models/antigravity-preview-05-2026"
    );
    assert.equal(devInstrErr.category, "unsupported_parameter");
  });

  it("excludes non-editorial Gemini models in selection and ranks active stable Flash models ahead of deprecated/preview models", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange(9999));
    await ensureWorkerRuntimeSchemaAndPrompt(db);
    await db
      .prepare(
        `INSERT INTO providers (id, name, slug, protocol, base_url, billing_tier, is_enabled, encrypted_api_key, key_iv, key_mask)
         VALUES ('p-gem', 'Google Gemini', 'google-gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', 1, 'enc-test', 'iv-test', 'AIza***test')`
      )
      .run();

    const modelIds = [
      "antigravity-preview-05-2026",
      "deep-research-max-preview-04-2026",
      "gemini-nano-banana-3",
      "gemini-omni-1.2-flash",
      "gemini-3.5-transcribe",
      "gemini-3.1-pro-preview-customtools",
      "gemini-2.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-2.5-flash",
    ];
    for (const mid of modelIds) {
      await db
        .prepare(
          `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, supports_text_output)
           VALUES (?, 'p-gem', ?, ?, 1, 1, 1, 1)`
        )
        .bind(`pm-${mid}`, mid, mid)
        .run();
    }

    const plan = await selectModelCandidatesForTask(db, "topic_planning", { workersAiAvailable: false });
    const ids = plan.candidates.map((c) => c.modelId);
    assert.ok(!ids.includes("antigravity-preview-05-2026"));
    assert.ok(!ids.includes("deep-research-max-preview-04-2026"));
    assert.ok(!ids.includes("gemini-nano-banana-3"));
    assert.ok(!ids.includes("gemini-omni-1.2-flash"));
    assert.ok(!ids.includes("gemini-3.5-transcribe"));
    assert.ok(!ids.includes("gemini-3.1-pro-preview-customtools"));
    assert.equal(ids[0], "gemini-2.5-flash");
    assert.equal(ids[1], "gemini-3.1-flash-lite");

    assert.ok(MIN_STAGE_BUDGET_MS.research >= 22_000);
    assert.ok(MIN_STAGE_BUDGET_MS.revision >= 22_000);
    assert.ok(MIN_STAGE_BUDGET_MS.independent_review >= 20_000);
    assert.ok(createProviderAdapter);
  });

  it("filters Gemini thought parts, falls back to thinkingLevel=minimal on Gemini 3, and repairs trailing commas/raw newlines in JSON", async () => {
    const origFetch = globalThis.fetch;
    const seenThinkingConfigs: unknown[] = [];
    let callCount = 0;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      callCount++;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      seenThinkingConfigs.push(body?.generationConfig?.thinkingConfig ?? null);
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            error: { code: 400, message: "Invalid thinkingBudget parameter for this model" },
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
      // Second call uses thinkingLevel: "minimal" and returns a thought part plus JSON with raw newline + trailing comma
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  { thought: true, text: "Internal reasoning {not valid json}" },
                  {
                    text: '{\n  "title": "خط اول\nخط دوم",\n  "items": ["یک", "دو",],\n}',
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const adapter = createProviderAdapter({
        id: "p-gem-test",
        name: "Google Gemini",
        slug: "google-gemini",
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        billingTier: "free_tier",
        apiKey: "dummy-not-real-key-1234",
      });
      const out = await adapter.generateStructuredOutput<{ title: string; items: string[] }>(
        "gemini-3-flash-preview",
        {
          systemPrompt: "sys",
          userPrompt: "usr",
          maxOutputTokens: 1000,
          thinkingBudget: 0,
        }
      );
      assert.deepEqual(seenThinkingConfigs, [{ thinkingBudget: 0 }, { thinkingLevel: "minimal" }]);
      assert.equal(out.data.title, "خط اول\nخط دوم");
      assert.deepEqual(out.data.items, ["یک", "دو"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("includes finishReason, length, and redacted preview in malformed_json error diagnostics", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [{ text: "not json at all AIzaSySecretKeyLeakCheck123456" }],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 12, totalTokenCount: 17 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as typeof fetch;

    try {
      const adapter = createProviderAdapter({
        id: "p-gem-diag",
        name: "Google Gemini",
        slug: "google-gemini",
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        billingTier: "free_tier",
        apiKey: "dummy-not-real-key-5678",
      });
      await assert.rejects(
        () =>
          adapter.generateStructuredOutput("gemini-2.5-flash", {
            systemPrompt: "sys",
            userPrompt: "usr",
            maxOutputTokens: 500,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ProviderApiError);
          assert.equal(err.classified.category, "malformed_json");
          assert.match(err.classified.message, /finish=STOP/);
          assert.match(err.classified.message, /len=\d+/);
          assert.ok(!err.classified.message.includes("AIzaSySecretKeyLeakCheck123456"));
          assert.match(err.classified.message, /\[REDACTED\]/);
          return true;
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("skips same-model malformed_json retry when remaining budget < 6000ms and fails over immediately", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadMigrationsRange(9999));
    await ensureWorkerRuntimeSchemaAndPrompt(db);
    const enc = await encryptSecret("dummy-key-alpha", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, name, slug, protocol, base_url, billing_tier, is_enabled, encrypted_api_key, key_iv, key_mask)
         VALUES
           ('p-1', 'Google Gemini', 'google-gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', 1, ?, ?, 'AIza***1'),
           ('p-2', 'Mistral AI', 'mistral-ai', 'openai_compatible', 'https://api.mistral.ai/v1', 'free_tier', 1, ?, ?, 'mst***2')`
      )
      .bind(enc.ciphertext, enc.iv, enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, supports_text_output)
         VALUES
           ('m-1', 'p-1', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 1),
           ('m-2', 'p-2', 'mistral-small-latest', 'Mistral Small', 1, 1, 1, 1)`
      )
      .run();

    const calls: string[] = [];
    const res = await executeWithFailover<{ ok: boolean }>({
      env: { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY },
      taskType: "topic_planning",
      structured: true,
      skipOutputValidation: true,
      maxTotalDurationMs: 4_500,
      request: { systemPrompt: "sys", userPrompt: "usr", maxOutputTokens: 1000 },
      adapterFactory: (cfg: { id: string }) => ({
        getCapabilities: () => ({
          supportsModelDiscovery: false,
          supportsJsonMode: true,
          supportsEmbeddings: false,
          supportsUsageHeaders: false,
        }),
        getRateLimitStatus: () => ({ state: "UNKNOWN", remainingRequests: null, remainingTokens: null, resetAt: null }),
        classifyError: classifyHttpError,
        discoverModels: async () => [],
        validateCredentials: async () => ({ valid: true, httpStatus: 200, message: "ok", latencyMs: 1 }),
        listModels: async () => [],
        testConnection: async () => ({ ok: true, latencyMs: 1, httpStatus: 200, message: "ok" }),
        generate: async () => ({
          text: "",
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          latencyMs: 1,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        }),
        generateText: async () => ({
          text: "",
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          latencyMs: 1,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        }),
        generateStructuredOutput: async (modelId: string) => {
          calls.push(`${cfg.id}:${modelId}`);
          if (cfg.id === "p-1") {
            throw new ProviderApiError({
              category: "malformed_json",
              httpStatus: 200,
              retryable: true,
              skipModelImmediately: false,
              retryAfterSeconds: 1,
              message: "Model returned invalid JSON structure (finish=STOP, len=50)",
            });
          }
          return {
            data: { ok: true } as any,
            raw: {
              text: '{"ok":true}',
              promptTokens: 5,
              completionTokens: 5,
              totalTokens: 10,
              latencyMs: 10,
              estimatedCostUsd: 0,
              isCostEstimated: true,
            },
          };
        },
      }),
    });

    assert.equal(res.output.ok, true);
    assert.deepEqual(calls, ["p-1:gemini-2.5-flash", "p-2:mistral-small-latest"]);
  });

  it("caps topic_planning timeout to preserve waitUntil headroom while setting maxOutputTokens to 3000", async () => {
    const pipelineSrc = fs.readFileSync(
      new URL("../src/jobs/pipeline.ts", import.meta.url),
      "utf8"
    );
    const routerSrc = fs.readFileSync(
      new URL("../src/router.ts", import.meta.url),
      "utf8"
    );
    assert.match(pipelineSrc, /stepName === "topic_selection"\s*\?\s*19_000/);
    assert.match(pipelineSrc, /taskType: "topic_planning"[\s\S]{0,400}maxOutputTokens: 3000/);
    assert.match(routerSrc, /action === "retry" \? "manual_retry" : "manual_resume"/);
    const waitUntil25Count = (routerSrc.match(/options\?\.waitUntil \? 25_000/g) || []).length;
    assert.equal(waitUntil25Count, 0);
    const waitUntil22Count = (routerSrc.match(/options\?\.waitUntil \? 22_000/g) || []).length;
    assert.ok(waitUntil22Count >= 3);
  });
});

