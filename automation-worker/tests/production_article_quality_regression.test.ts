import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { benchmarkSingleModel } from "../src/ai/benchmarks.ts";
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
  validateOutlineStructure,
} from "../src/editorial/quality.ts";
import { createArticleJob, resolveTargetAndMinWords, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import type { AIProviderAdapter } from "../src/providers/adapters.ts";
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
