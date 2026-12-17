import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { analyzeAutoModelAssignments } from "../src/ai/autoAssign.ts";
import { benchmarkSingleModel } from "../src/ai/benchmarks.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { composeLayeredSystemPrompt } from "../src/editorial/prompts.ts";
import {
  detectGarbledPersianDentalTerms,
  evaluateArticleQuality,
  QUALITY_DIMENSION_ORDER,
} from "../src/editorial/quality.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import { runScheduledCronTick } from "../src/router.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { DentalfyBlock, QualityWeights, VerifiedReference, WorkerEnv } from "../src/types.ts";

const MASTER_KEY = "regression-master-encryption-key-32b!!";

function loadAllMigrationsSql(): string {
  const dir = new URL("../migrations/", import.meta.url).pathname;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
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

const VERIFIED_REFS: VerifiedReference[] = [
  {
    sourceProvider: "pubmed",
    title: "Anterior torque control with rectangular orthodontic archwires: finite element and clinical evaluation",
    authors: "Alizadeh S, Rezaei M",
    journal: "Am J Orthod Dentofacial Orthop",
    year: "2024",
    doi: "10.1016/j.ajodo.2024.02.008",
    pmid: "38900112",
    url: "https://pubmed.ncbi.nlm.nih.gov/38900112/",
    studyType: "Randomized Controlled Trial",
    evidenceRank: 94,
    abstractSnippet: "Stainless steel rectangular archwires provide superior labiolingual root torque compared to round wires.",
    verified: true,
  },
  {
    sourceProvider: "crossref",
    title: "Biomechanical limits of root movement and alveolar bone remodeling in maxillary incisors",
    authors: "Taheri N",
    journal: "Angle Orthod",
    year: "2023",
    doi: "10.2319/041223-267.1",
    url: "https://doi.org/10.2319/041223-267.1",
    studyType: "Systematic Review",
    evidenceRank: 92,
    abstractSnippet: "Excessive buccolingual torque increases risk of apical root resorption and cortical fenestration.",
    verified: true,
  },
];

function makePersianSentenceBlock(topic: string, targetWords: number, seed = 1): string {
  const clinicalVerbs = ["ارزیابی می‌شود", "تنظیم می‌گردد", "پایش می‌شود", "کنترل می‌گردد", "بررسی می‌شود", "تعدیل می‌گردد"];
  const anatomies = ["استخوان کورتیکال باکال", "صفحه پالاتال", "الیاف لیگامان پریودنتال", "اپکس ریشه قدامی", "شیار براکت ۰٫۰۲۲ اینچ", "تاج کلینیکی انسیزور"];
  const protocols = ["ثبت زاویه گشتاور", "پایش رادیوگرافی پری‌اپیکال", "تعدیل گام‌به‌گام نیرو", "بررسی سابقه تروما", "کنترل انکوریج سگمنتال", "ارزیابی ضخامت جینگوا"];
  const out: string[] = [];
  let words = 0;
  let i = 0;
  while (words < targetWords) {
    const verb = clinicalVerbs[(i + seed) % clinicalVerbs.length];
    const anat = anatomies[(i * 2 + seed) % anatomies.length];
    const proto = protocols[(i * 3 + seed) % protocols.length];
    const stepFa = (i + 1 + seed * 17).toLocaleString("fa-IR");
    const mmVal = ((0.18 + ((i + seed) % 5) * 0.04)).toFixed(2);
    const line = `در مرحله ${stepFa} از مبحث «${topic}»، وضعیت ${anat} همراه با ${proto} در ضخامت ${mmVal} میلی‌متر به صورت دقیق ${verb} تا ریسک تحلیل ریشه کاهش یابد [1].`;
    out.push(line);
    words += line.split(/\s+/).filter(Boolean).length;
    i++;
  }
  return out.join(" ");
}

async function setupSeededWorkerEnv(): Promise<{ db: any; env: WorkerEnv }> {
  const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
  await ensureAutomationSeedData(db);
  await db
    .prepare(
      "UPDATE automation_settings SET quality_threshold = 70, min_word_count_standard = 1600, min_word_count_deep = 2800, fail_closed_on_index_error = 0 WHERE id = 'default'"
    )
    .run();

  const enc = await encryptSecret("sk-regression-key-123456", MASTER_KEY);
  await db
    .prepare(
      `INSERT INTO providers (id, slug, name, category, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
       VALUES ('prov-reg', 'gemini', 'Gemini Reg', 'primary', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'AIza***', 1)`
    )
    .bind(enc.ciphertext, enc.iv)
    .run();
  await db
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window)
       VALUES ('pm-reg', 'prov-reg', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 1000000)`
    )
    .run();
  for (const t of [
    "topic_planning",
    "research_synthesis",
    "article_outlining",
    "article_writing",
    "article_expansion",
    "article_editing",
    "medical_evidence_review",
    "seo_optimization",
    "faq_generation",
    "content_review",
  ]) {
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms)
         VALUES (?, ?, 'prov-reg', 'gemini-2.5-flash', 1, 1, 1, 15000)`
      )
      .bind(`rt-reg-${t}`, t)
      .run();
  }

  const tokenEnc = await encryptSecret(
    JSON.stringify({ token: "tok-reg", cookieHeader: "sid=tok-reg", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }),
    MASTER_KEY
  );
  await db
    .prepare(
      `INSERT OR REPLACE INTO author_connections (id, dentalfy_base_url, email, auth_mode, encrypted_session_json, session_iv, session_expires_at, connection_status)
       VALUES ('default', 'https://dentalfy.ir', 'editor@dentalfy.ir', 'author_session', ?, ?, ?, 'connected')`
    )
    .bind(tokenEnc.ciphertext, tokenEnc.iv, new Date(Date.now() + 86_400_000).toISOString())
    .run();

  const persistedByKey = new Map<string, any>();
  const env: WorkerEnv = {
    DB: db as any,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: "reg-hmac-secret-12345678",
    DENTALFY_BASE_URL: "https://dentalfy.ir",
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_reg_token_p1",
    LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
      if (reqPath === "/api/auth/me") return new Response(JSON.stringify({ user: { _id: "u1", role: "author" } }), { status: 200 });
      if (reqPath.includes("categories")) {
        return new Response(JSON.stringify({ categories: [{ _id: "c1", name: "ارتودنسی", slug: "ortho" }] }), { status: 200 });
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
      if (
        (reqPath === "/api/automation/posts" || reqPath === "/api/posts" || reqPath === "/api/posts/create") &&
        init?.method === "POST"
      ) {
        const payload = JSON.parse(String(init.body || "{}"));
        const post = { _id: "post-reg-001", slug: payload.slug || "reg-post", status: payload.status || "pending", title: payload.title };
        persistedByKey.set(String(payload.idempotencyKey || "latest"), post);
        return new Response(JSON.stringify({ success: true, post }), { status: 201 });
      }
      if (reqPath.includes("post-reg-001") || reqPath.includes("/api/posts/")) {
        const latest = persistedByKey.values().next().value || { _id: "post-reg-001", slug: "reg-post", status: "pending" };
        return new Response(JSON.stringify({ post: latest, ...latest }), { status: 200 });
      }
      return new Response(JSON.stringify({ posts: Array.from(persistedByKey.values()) }), { status: 200 });
    },
  };
  return { db, env };
}

describe("Regression: Short Article Score Inflation, Garbled Persian Dental Terms, Stage Guards & Model Routing", () => {
  it("1. Prevents short (~580 word) drafts with inflated AI rubric scores (95 across all dims) from scoring >= threshold, while keeping exact math parity", () => {
    const short580Blocks: DentalfyBlock[] = [
      { id: "h1", type: "heading", value: { level: "h2", text: "نقش آرچ‌وایر در کنترل تورک" } },
      { id: "p1", type: "text", value: makePersianSentenceBlock("کنترل تورک قدامی", 150, 1) },
      { id: "h2", type: "heading", value: { level: "h2", text: "انتخاب سیم مستطیلی و استیل" } },
      { id: "p2", type: "text", value: makePersianSentenceBlock("سیم مستطیلی ارتودنسی", 150, 2) },
      { id: "h3", type: "heading", value: { level: "h2", text: "پایش ریشه و ملاحظات بالینی" } },
      { id: "p3", type: "text", value: makePersianSentenceBlock("پایش رادیوگرافیک ریشه", 150, 3) },
      { id: "h4", type: "heading", value: { level: "h2", text: "سناریوی بالینی فرضی (آموزشی)" } },
      {
        id: "p4",
        type: "text",
        value: `سناریوی بالینی فرضی: ${makePersianSentenceBlock("بیمار ارتودنسی", 120, 4)}`,
      },
    ];

    const audit = evaluateArticleQuality({
      title: "نقش آرچ‌وایرها در کنترل تورک و موقعیت ریشه دندان‌های قدامی",
      summary: "بررسی مکانیسم کنترل تورک با سیم‌های مستطیلی در ارتودنسی ثابت بر پایه شواهد بالینی.",
      category: "ارتودنسی",
      blocks: short580Blocks,
      references: VERIFIED_REFS,
      expectedVerifiedRefs: VERIFIED_REFS,
      seoTitle: "کنترل تورک و موقعیت ریشه با آرچ‌وایر ارتودنسی",
      seoDescription: "راهنمای علمی کنترل تورک ریشه دندان‌های قدامی با آرچ‌وایرهای مستطیلی در ارتودنسی ثابت.",
      weights: DEFAULT_WEIGHTS,
      threshold: 70,
      minWordCount: 1600,
      targetWordCount: 2000,
      contentDepth: "standard",
      aiRubricScores: {
        scientificAccuracy: 95,
        practicalUsefulness: 95,
        originality: 95,
        completeness: 95,
        educationalClarity: 95,
        logicalStructure: 95,
        persianQuality: 95,
        seoQuality: 95,
      },
    });

    assert.equal(audit.passed, false, "A 580-word draft against minWordCount=1600 must NEVER pass");
    assert.ok(
      audit.overallScore < 70,
      `Inflated AI 95 scores on a 580-word draft must score < 70 threshold, got ${audit.overallScore}`
    );
    const comp = audit.dimensionBreakdown.find((d) => d.dimension === "completeness")!;
    assert.ok(comp.actualScore < 25, `Completeness must not be inflated to 45+, got ${comp.actualScore}`);
    assert.ok(audit.gateFailureReasons.some((r) => r.includes("حداقل مجاز ۱۶۰۰") || r.includes("1600")));

    // Strict weight reproducibility check
    const totalWeight = QUALITY_DIMENSION_ORDER.reduce((s, k) => s + DEFAULT_WEIGHTS[k], 0);
    const recomputed = Number(
      (audit.dimensionBreakdown.reduce((s, d) => s + d.actualScore * d.weight, 0) / totalWeight).toFixed(1)
    );
    assert.equal(audit.overallScore, recomputed);
  });

  it("2. Detects incident garbled Persian dental transliterations without false-positives on standard percussion tapping, and penalizes persianQuality + scientificAccuracy", () => {
    const garbledSample =
      "در ارتودنسی ثابت برای کنترل تورک و حرکت باکولینگوال ریشه پس از اگزکتراکت دندان پرمولر، باید مراقب تپینگ تاج دندان و استخوان آوئیولار در محور مزیوستیر بود تا مزیوکلاسیون ایجاد نشود.";
    const hits = detectGarbledPersianDentalTerms(garbledSample);
    const matchedWords = hits.map((h) => h.matched);

    assert.ok(matchedWords.includes("اگزکتراکت"));
    assert.ok(matchedWords.includes("تپینگ"));
    assert.ok(matchedWords.includes("آوئیولار"));
    assert.ok(matchedWords.includes("مزیوستیر"));
    assert.ok(matchedWords.includes("مزیوکلاسیون"));

    // Standard non-orthodontic percussion test should NOT false-positive on تپینگ
    const cleanEndoSample =
      "در معاینه اندودنتیکس، تست دق (تپینگ روی تاج دندان با دسته آینه) و تست سرما برای ارزیابی التهاب پری‌اپیکال و پریودنتیت استفاده می‌شود.";
    assert.equal(detectGarbledPersianDentalTerms(cleanEndoSample).length, 0);

    const audit = evaluateArticleQuality({
      title: "کنترل تورک و ریشه در ارتودنسی",
      summary: "بررسی بالینی تورک ریشه.",
      category: "ارتودنسی",
      blocks: [{ id: "g1", type: "text", value: `${garbledSample} ${makePersianSentenceBlock("تورک", 260, 5)}` }],
      references: VERIFIED_REFS,
      expectedVerifiedRefs: VERIFIED_REFS,
      seoTitle: "کنترل تورک در ارتودنسی ثابت",
      seoDescription: "بررسی کنترل تورک و حرکت ریشه در درمان ارتودنسی ثابت با آرچ‌وایر.",
      weights: DEFAULT_WEIGHTS,
      threshold: 70,
      aiRubricScores: {
        scientificAccuracy: 95,
        practicalUsefulness: 92,
        originality: 90,
        completeness: 90,
        educationalClarity: 90,
        logicalStructure: 90,
        persianQuality: 96,
        seoQuality: 90,
      },
    });

    const persianDim = audit.dimensionBreakdown.find((d) => d.dimension === "persianQuality")!;
    assert.ok(persianDim.actualScore <= 55, `Garbled Persian terms must drag persianQuality down from 96, got ${persianDim.actualScore}`);
    assert.ok(audit.criticalFailures.some((f) => f.includes("مخدوش")));
    assert.equal(audit.passed, false);
  });

  it("3. Normalizes short LLM outlines upward in Stage 4, prevents shrinking Stage 7 revisions, and enforces Stage 11 minWordCountUsed gate cleanly", async () => {
    const { db, env } = await setupSeededWorkerEnv();
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      contentDepth: "standard",
      enableImages: false,
    });

    let stage5RequestedTargets: number[] = [];
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        const m = /Acceptance Threshold|acceptance min 80%=(\d+)/.exec(req.userPrompt);
        if (m) stage5RequestedTargets.push(Number(m[1]));
        const hm = /Write (?:reserve )?section (\d+) of \d+/.exec(req.systemPrompt);
        const idx = hm ? Number(hm[1]) : 1;
        const scenarioNote =
          idx >= 4
            ? "\n\n### سناریوی بالینی فرضی\nدر یک سناریوی بالینی فرضی (آموزشی)، بیمار ۲۴ ساله با دیپ‌بایت اسکلتی متوسط و زاویه انسیزور کاهش‌یافته نیازمند کنترل گشتاور ۰٫۰۱۹×۰٫۰۲۵ اینچ است [2].\n"
            : "";
        return {
          text: `## بخش بالینی شماره ${idx}\n\n${makePersianSentenceBlock(`پروتکل کنترل تورک بخش ${idx}`, 460, idx)}${scenarioNote}`,
          finishReason: "STOP",
          promptTokens: 50,
          completionTokens: 250,
          totalTokens: 300,
          latencyMs: 10,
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
                title: "پروتکل کنترل تورک قدامی با آرچ‌وایر استیل در بیماران ارتودنسی",
                englishQuery: "anterior torque control rectangular steel archwire orthodontics",
                subcategory: "ارتودنسی ثابت",
                angle: "بیومکانیک و کنترل ریشه",
                educationalObjective: "آموزش کنترل گشتاور ریشه",
                searchIntent: "clinical protocol",
                keywords: ["تورک", "آرچ‌وایر", "ارتودنسی"],
              },
            ],
          };
        } else if (req.systemPrompt.includes("research_synthesis")) {
          data = { establishedFacts: ["سیم مستطیلی استیل کنترل گشتاور بهتری دارد."], uncertainties: [], clinicalConsiderations: ["پایش پری‌اپیکال"], educationalGaps: [] };
        } else if (req.systemPrompt.includes("article_outlining")) {
          // Intentionally tiny outline (4x150 = 600 < 2000!) + empty extraSections -> Stage 4 MUST normalize upward!
          data = {
            title: "پروتکل کنترل تورک قدامی با آرچ‌وایر استیل",
            learningObjectives: ["درک کنترل تورک"],
            sections: [
              { heading: "مبانی بیومکانیک تورک", keyPoints: ["گشتاور"], targetWordCount: 150, referenceIndices: [1] },
              { heading: "انتخاب ابعاد سیم", keyPoints: ["استیل"], targetWordCount: 150, referenceIndices: [1, 2] },
              { heading: "پروتکل فعال‌سازی بالینی", keyPoints: ["گام‌ها"], targetWordCount: 150, referenceIndices: [2] },
              { heading: "خطاهای رایج و پیشگیری", keyPoints: ["تحلیل ریشه"], targetWordCount: 150, referenceIndices: [1] },
            ],
            extraSections: [],
            includeTableOrChecklist: true,
            keyTakeaways: ["پایش رادیوگرافیک"],
          };
        } else if (req.systemPrompt.includes("medical_evidence_review")) {
          data = {
            needsRevision: true,
            criticalFailures: [],
            unsupportedClaims: [],
            moderateIssues: ["تقویت نکات بالینی"],
            minorImprovements: [],
            issues: ["تقویت نکات بالینی"],
            persianIssues: [],
            seoIssues: [],
            genericityScore: 88,
            rubricScores: {
              scientificAccuracy: 90,
              practicalUsefulness: 88,
              originality: 88,
              completeness: 88,
              educationalClarity: 90,
              logicalStructure: 90,
              persianQuality: 90,
              seoQuality: 90,
            },
            summary: "خوب",
          };
        } else if (req.systemPrompt.includes("article_editing")) {
          // Simulate Stage 7 trying to shrink a 440-word section down to 70 words -> MUST BE REJECTED!
          data = {
            title: "خلاصه‌شده",
            blocks: [
              { id: "h-sh", type: "heading", value: { level: "h2", text: "مبانی بیومکانیک تورک" } },
              { id: "p-sh", type: "text", value: makePersianSentenceBlock("خلاصه کوتاه", 65, 99) },
            ],
          };
        } else if (req.systemPrompt.includes("seo_optimization")) {
          data = { slug: "anterior-torque-control-archwire", summary: "راهنمای علمی کنترل تورک قدامی با آرچ‌وایر.", seoTitle: "کنترل تورک با آرچ‌وایر", seoDescription: "پروتکل بالینی کنترل تورک قدامی با آرچ‌وایر استیل در ارتودنسی ثابت." };
        } else if (req.systemPrompt.includes("faq_generation")) {
          data = { faqs: [{ question: "بهترین سیم برای تورک چیست؟", answer: "سیم استیل ضدزنگ با ابعاد کامل در مراحل پایانی کاربرد دارد." }] };
        }
        return {
          data,
          raw: { text: JSON.stringify(data), finishReason: "STOP", promptTokens: 40, completionTokens: 120, totalTokens: 160, latencyMs: 8, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: {
        providers: {
          pubmed: async () => [VERIFIED_REFS[0]],
          europePmc: async () => [VERIFIED_REFS[1]],
          crossref: async () => [],
          openalex: async () => [],
        },
      },
    });

    assert.equal(res.status, "completed", `Expected completed, got ${res.status}: ${res.error}`);
    // Stage 4 normalized 4x150=600 up to 4x500=2000 -> 80% min accept threshold must be 400 (NOT 120!)
    assert.ok(stage5RequestedTargets.some((v) => v >= 400), `Expected normalized 80% target >= 400, got ${JSON.stringify(stage5RequestedTargets)}`);

    const warnLog = (await db
      .prepare("SELECT message FROM job_logs WHERE job_id = ? AND category = 'revision' AND message LIKE '%Rejected shrinking Stage 7%' LIMIT 1")
      .bind(jobId)
      .first()) as { message: string } | null;
    assert.ok(warnLog, "Stage 7 must log rejection of shrinking revision instead of collapsing article length");

    const outlineRow = (await db.prepare("SELECT outline_json FROM article_jobs WHERE id = ?").bind(jobId).first()) as { outline_json: string } | null;
    const savedOutline = JSON.parse(outlineRow!.outline_json);
    assert.ok(Array.isArray(savedOutline.extraSections) && savedOutline.extraSections.length >= 2, "Stage 4 must populate reserve extraSections when model omits them");
  });

  it("4. Stage 11 defense-in-depth minWordCountUsed check blocks under-length cached audits with readable section headings (no [object Object])", async () => {
    const { db, env } = await setupSeededWorkerEnv();
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      contentDepth: "standard",
      enableImages: false,
    });

    const shrunkBlocks: DentalfyBlock[] = [
      { id: "h1", type: "heading", value: { level: "h2", text: "بخش کوتاه غیرمجاز" } },
      { id: "p1", type: "text", value: makePersianSentenceBlock("محتوای کوتاه", 50, 1) },
    ];
    const forgedPassedAudit = {
      overallScore: 91,
      passed: true,
      thresholdUsed: 70,
      minWordCountUsed: 1600,
      targetWordCountUsed: 2000,
      dimensions: { scientificAccuracy: 90, practicalUsefulness: 90, originality: 90, completeness: 90, educationalClarity: 90, logicalStructure: 90, persianQuality: 95, seoQuality: 90 },
      dimensionBreakdown: [],
      categorizedIssues: [],
      criticalFailures: [],
      gateFailureReasons: [],
      normalization: { detectedScale: "percentage_0_100", normalizationCount: 1, rawInputSnapshot: {}, normalizedScores: {}, missingOrMalformedDimensions: [], contradictionDetected: false, aiReportedOverallScore: 91, warnings: [], __normalized0To100: true },
      evaluatorMode: "ai_plus_deterministic",
      safetyFlags: [],
      verifiedReferencesCount: 2,
      unverifiedReferencesCount: 0,
      persianRatio: 0.9,
      wordCount: 55,
      sectionWordCounts: [],
      genericityDiagnostics: { genericityScore: 90, h2SectionCount: 1, thinSections: [], sectionWordCounts: [], concreteItemsCount: 1, bannedFillerHits: [], repeatedParagraphsCount: 0, failingSectionHeadings: [] },
      reviewerSummary: "forged",
      revisionNotes: [],
    };

    const completedMap: Record<string, any> = {
      topic_selection: { title: "عنوان تست", englishQuery: "torque", categoryName: "ارتودنسی", subcategory: "ارتودنسی", angle: "تورک", educationalObjective: "تست", searchIntent: "guide", keywords: ["تورک"] },
      research: { references: VERIFIED_REFS, sourcesQueried: ["pubmed"] },
      research_synthesis: { establishedFacts: ["a"], uncertainties: [], clinicalConsiderations: [], educationalGaps: [] },
      outlining: { title: "عنوان تست", learningObjectives: ["a"], sections: [{ heading: "بخش کوتاه غیرمجاز", keyPoints: ["a"] }] },
      drafting: { title: "عنوان تست", slug: "torque-test", summary: "خلاصه", seoTitle: "عنوان", seoDescription: "توضیح", blocks: shrunkBlocks, citedReferenceIndices: [1, 2] },
      independent_review: { needsRevision: false, issues: [], rubricScores: {} },
      revision: { title: "عنوان تست", slug: "torque-test", summary: "خلاصه", seoTitle: "عنوان", seoDescription: "توضیح", blocks: shrunkBlocks, citedReferenceIndices: [1, 2] },
      reference_check: VERIFIED_REFS,
      duplicate_check: { passed: true, highestScore: 0.1 },
      quality_evaluation: forgedPassedAudit,
    };

    for (const [step, out] of Object.entries(completedMap)) {
      await db
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), jobId, step)
        .run();
    }

    const res = await runArticleJobPipeline({ env, jobId });
    assert.equal(res.status, "failed_quality_threshold");
    assert.ok(res.error && !res.error.includes("[object Object]"), `Error must not contain [object Object]: ${res.error}`);
  });

  it("5. Auto-assigns Gemini above CF Workers AI Llama FP8 on Persian writing tasks, fails benchmarks on garbled terms, and forwards generation_defaults in scheduled cron", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("sk-key-routing-test-1234", MASTER_KEY);
    await db
      .prepare(`INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled) VALUES ('p-cf', 'cf', 'CF Workers AI', 'cloudflare_ai', 'https://api.cloudflare.com', 'free_tier', ?, ?, 'cf***', 1)`)
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(`INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled) VALUES ('p-gem', 'gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 'AI***', 1)`)
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(`INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window) VALUES ('m-cf', 'p-cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama 70B FP8', 1, 1, 1, 128000)`)
      .run();
    await db
      .prepare(`INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window) VALUES ('m-gem', 'p-gem', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 1000000)`)
      .run();
    await db.prepare(`INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, health_score, quota_state, avg_latency_ms, updated_at) VALUES ('p-cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'healthy', 'closed', 92, 'AVAILABLE', 1200, datetime('now'))`).run();
    await db.prepare(`INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, health_score, quota_state, avg_latency_ms, updated_at) VALUES ('p-gem', 'gemini-2.5-flash', 'healthy', 'closed', 92, 'AVAILABLE', 1200, datetime('now'))`).run();
    const bmNow = new Date().toISOString();
    const bmExp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    await db
      .prepare(
        `INSERT INTO model_benchmarks (
           provider_id, model_id, persian_ratio, persian_sample_words, persian_passed,
           long_output_ok, long_output_words, long_output_max_words, long_output_max_tokens,
           long_output_json_valid, benchmark_status, length_obedience_ratio, glossary_accuracy,
           benchmark_latency_ms, benchmarked_at, expires_at
         ) VALUES
           ('p-cf', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 0.90, 290, 1, 1, 460, 460, 1200, 1, 'PASSED', 0.77, 0.84, 1500, ?, ?),
           ('p-gem', 'gemini-2.5-flash', 0.97, 360, 1, 1, 580, 580, 1600, 1, 'PASSED', 0.97, 0.98, 900, ?, ?)`
      )
      .bind(bmNow, bmExp, bmNow, bmExp)
      .run();

    const report = await analyzeAutoModelAssignments(db, {
      taskKeys: ["article_drafting", "medical_accuracy_review", "persian_language_review"],
      workersAiAvailable: true,
      runBenchmarks: false,
    });
    for (const tk of ["article_drafting", "medical_accuracy_review", "persian_language_review"]) {
      const task = report.tasks.find((t) => t.taskKey === tk)!;
      assert.equal(task.recommended[0].modelId, "gemini-2.5-flash", `Expected gemini-2.5-flash Rank 1 for ${tk} based on measured benchmark, got ${task.recommended[0].modelId}`);
    }

    // Benchmark check: garbled Persian dental terms fail persianPassed
    const bmEnv: WorkerEnv = {
      DB: db as any,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      WORKER_ADMIN_HMAC_SECRET: "reg-hmac-secret-12345678",
    };
    const garbledAdapter: AIProviderAdapter = {
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({
        text: `${makePersianSentenceBlock("حفره عمیق و اگزکتراکت و آوئیولار و مزیوکلاسیون", 150, 1)} اگزکتراکت آوئیولار مزیوکلاسیون تپینگ`,
        promptTokens: 20,
        completionTokens: 150,
        totalTokens: 170,
        latencyMs: 10,
        estimatedCostUsd: 0,
        isCostEstimated: true,
      }),
      generateStructuredOutput: async <T,>() => ({
        data: { title: "تست", blocks: [{ type: "paragraph", value: makePersianSentenceBlock("تست عاج", 620, 2) }] } as unknown as T,
        raw: { text: "{}", promptTokens: 20, completionTokens: 400, totalTokens: 420, latencyMs: 10, estimatedCostUsd: 0, isCostEstimated: true },
      }),
    };
    const bmRes = await benchmarkSingleModel(
      bmEnv,
      {
        providerId: "p-cf",
        providerSlug: "cf",
        providerName: "CF",
        protocol: "cloudflare_ai",
        baseUrl: "https://api.cloudflare.com",
        billingTier: "free_tier",
        encryptedApiKey: null,
        keyIv: null,
        modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        supportsJson: true,
      },
      { forceFresh: true, adapterFactory: () => garbledAdapter }
    );
    assert.equal(bmRes.record.persianPassed, false, "Benchmark must mark persianPassed = false on garbled Persian terms");

    // Scheduled cron forwards generation_defaults to created article_jobs row
    await db
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('generation_defaults', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
      )
      .bind(
        JSON.stringify({
          defaultDepth: "detailed",
          defaultWordCount: 2800,
          defaultFormat: "clinical_protocol",
          defaultAudience: "رزیدنت‌های تخصصی دندانپزشکی",
          enableImages: false,
        })
      )
      .run();
    await db
      .prepare(
        `UPDATE automation_settings
         SET is_enabled = 1, is_paused = 0, schedule_mode = 'daily', posting_times_json = '["10:00"]',
             active_days_json = '[0,1,2,3,4,5,6]', daily_article_limit = 5, weekly_article_limit = 35,
             monthly_article_limit = 150, min_hours_between_articles = 2, timezone = 'UTC',
             last_run_at = NULL, next_run_at = NULL
         WHERE id = 'default'`
      )
      .run();

    const tickEnv: WorkerEnv = {
      DB: db as any,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      WORKER_ADMIN_HMAC_SECRET: "reg-hmac-secret-12345678",
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_reg_token_123456",
      ARTICLE_QUEUE: {
        send: async () => {},
      } as any,
    };
    const tickRes = await runScheduledCronTick(tickEnv, new Date("2026-12-15T10:01:00Z"));
    assert.equal(tickRes.dispatched, true, `Expected cron dispatch, got reason=${tickRes.reason}`);
    assert.ok(tickRes.jobId);
    const createdJob = await db
      .prepare("SELECT content_depth, target_word_count, article_format, target_audience, enable_images FROM article_jobs WHERE id = ?")
      .bind(tickRes.jobId)
      .first<any>();
    assert.equal(createdJob.content_depth, "detailed");
    assert.equal(Number(createdJob.target_word_count), 2800);
    assert.equal(createdJob.article_format, "clinical_protocol");
    assert.equal(createdJob.target_audience, "رزیدنت‌های تخصصی دندانپزشکی");
    assert.equal(Number(createdJob.enable_images), 0);
  });
});
