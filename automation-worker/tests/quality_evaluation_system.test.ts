import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import {
  analyzeDentalTerminology,
  evaluateArticleQuality,
  normalizeQualityRubricScores,
  QUALITY_DIMENSION_ORDER,
} from "../src/editorial/quality.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import { classifyHttpError } from "../src/providers/adapters.ts";
import type { AdapterFactory } from "../src/ai/orchestrator.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { createBotSession, syncEnvBootstrapAdmin } from "../src/security/auth.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { DentalfyBlock, QualityWeights, VerifiedReference, WorkerEnv } from "../src/types.ts";

const ALL_MIGRATIONS = [
  fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0002_bot_auth.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0003_author_logs_weekly.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0004_ai_orchestration.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0005_step_execution_visibility.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0006_model_modalities.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0007_workflow_continuation_reliability.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0008_submission_verification_and_quality_gate.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0009_quality_explainability.sql", import.meta.url), "utf8"),
].join("\n");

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

const MASTER_KEY = "test-master-encryption-key-32-bytes!!";
const HMAC_SECRET = "test-hmac-secret-quality-evaluation";

const SAMPLE_VERIFIED_REFS: VerifiedReference[] = [
  {
    sourceProvider: "pubmed",
    title: "Apical root resorption during fixed orthodontic treatment: systematic clinical review",
    authors: "Weltman B, Vig KW",
    journal: "Am J Orthod Dentofacial Orthop",
    year: "2022",
    doi: "10.1016/j.ajodo.2022.01.001",
    pmid: "35123456",
    url: "https://pubmed.ncbi.nlm.nih.gov/35123456/",
    studyType: "Systematic Review",
    evidenceRank: 1,
    abstractSnippet: "Light continuous forces reduce severe apical root resorption risk.",
    verified: true,
  },
  {
    sourceProvider: "crossref",
    title: "Space management strategies in mixed and permanent dentition fixed orthodontics",
    authors: "Ngan P",
    journal: "Seminars in Orthodontics",
    year: "2021",
    doi: "10.1053/j.sodo.2021.05.004",
    url: "https://doi.org/10.1053/j.sodo.2021.05.004",
    studyType: "Clinical Guidelines",
    evidenceRank: 2,
    abstractSnippet: "Anchorage control and arch perimeter preservation protocols.",
    verified: true,
  },
];

function buildStrongPersianOrthodonticBlocks(options?: { withInlineTermDefinition?: boolean }): DentalfyBlock[] {
  const termParagraph = options?.withInlineTermDefinition
    ? "در بیماران تحت درمان ارتودنسی ثابت، پایش رادیوگرافیک دوره‌ای برای تشخیص زودهنگام تحلیل ریشه (رزورپشن ریشه عبارت است از کوتاه‌شدن یا جذب تدریجی ساختار ریشه دندان در پاسخ به فشارهای مکانیکی زیاد) حیاتی تلقی می‌شود."
    : "در بیماران تحت درمان ارتودنسی ثابت، پایش رادیوگرافیک دوره‌ای برای پیشگیری از رزورپشن ریشه و کنترل دقیق نیروهای وارده ضروری است.";

  return [
    { id: "h1", type: "heading", value: { text: "اصول بالینی مدیریت فضا در ارتودنسی ثابت", level: "h2" } },
    {
      id: "t1",
      type: "text",
      value:
        "مدیریت دقیق فضا در قوس دندانی نیازمند اندازه‌گیری اختلاف طول قوس، تحلیل رادیوگرافیک جوانه‌های دندانی و ارزیابی روابط اسکلتی بیمار در جلسات معاینه اولیه است. " +
        "برنامه‌ریزی صحیح بین رویکردهای غیرکشیدنی مانند استریپینگ مینایی و گسترش عرضی قوس با روش‌های کشیدنی مستلزم سنجش شیب دندان‌های قدامی و ضخامت بافت استخوانی آلوئول است. " +
        termParagraph,
    },
    { id: "h2", type: "heading", value: { text: "انتخاب دستگاه‌های حفظ فضا و کنترل انکوریج خلفی", level: "h2" } },
    {
      id: "t2",
      type: "text",
      value:
        "در مواردی که دندان شیری زودتر از موعد از دست می‌رود، به‌کارگیری نگهدارنده فضای بند و لوپ، قوس لینگوال یا دستگاه نانس از مزیالیزه‌شدن مولر اول دائمی جلوگیری می‌کند. " +
        "هنگام بستن فضا در سیستم‌های براکت ثابت، استفاده از مکانیک اسلایدینگ روی وایرهای استیل سفت همراه با تکیه‌گاه اسکلتی مینی‌اسکرو امکان کنترل سه‌بعدی محور ریشه را فراهم می‌آورد. " +
        "اعمال نیروهای سبک و پیوسته بین پنجاه تا یکصد گرم باعث حرکت فیزیولوژیک دندان درون استخوان اسفنجی شده و خطر هیالینیزاسیون بیش‌ازحد لیگامان پریودنتال را کاهش می‌دهد.",
    },
    { id: "h3", type: "heading", value: { text: "چک‌لیست عملی ارزیابی بیمار پیش از بستن فضا", level: "h3" } },
    {
      id: "l1",
      type: "list",
      value: {
        listType: "unordered",
        items: [
          "ثبت رادیوگرافی پانورامیک و پری‌اپیکال پایه جهت ارزیابی طول اولیه ریشه و سلامت پریودنتال",
          "تعیین میزان انکوریج موردنیاز شامل حداقل، متوسط یا حداکثری پیش از انتخاب نوع براکت و قوس سیمی",
          "آموزش دقیق بهداشت بین‌دندانی با مسواک ارتودنسی و کنترل پلاک میکروبی در هر ویزیت شش‌هفته‌ای",
          "بازبینی تقارن خط میانی قوس فکی و تطابق اکلوژن فانکشنال پیش از ورود به فاز فینیشینگ",
        ],
      },
    },
    {
      id: "t3",
      type: "text",
      value:
        "در پایان فاز فعال درمان، تثبیت نتایج با ریتینرهای ثابت لینگوال و پلاک‌های شفاف متحرک نقش تعیین‌کننده‌ای در پیشگیری از بازگشت فضا و حفظ هم‌ترازی پایدار دندان‌ها ایفا می‌کند. " +
        "پیگیری منظم شش‌ماهه و کنترل تداخلات اکلوزالی به متخصص کمک می‌کند ثبات بلندمدت قوس دندانی و سلامت بافت‌های نگهدارنده را تضمین نماید.",
    },
  ];
}

describe("Dentalfy Explainable Quality Evaluation System", () => {
  it("Scenario 1: minor terminology note ('رزورپشن ریشه') only causes a small bounded deduction and never collapses a strong article to ~15.5/100", () => {
    const audit = evaluateArticleQuality({
      title: "روش‌های پیشرفته برای مدیریت فضا در ارتودنسی ثابت",
      summary: "بررسی جامع پروتکل‌های حفظ فضا، کنترل انکوریج و پایش ریشه در ارتودنسی ثابت بر پایه شواهد بالینی.",
      category: "ارتودنسی",
      targetAudience: "دندانپزشکان عمومی و دانشجویان دندانپزشکی",
      blocks: buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: false }),
      references: SAMPLE_VERIFIED_REFS,
      expectedVerifiedRefs: SAMPLE_VERIFIED_REFS,
      seoTitle: "مدیریت پیشرفته فضا در ارتودنسی ثابت | راهنمای بالینی دنتالفای",
      seoDescription:
        "راهنمای علمی و بالینی روش‌های پیشرفته مدیریت فضا در ارتودنسی ثابت، کنترل انکوریج و پیشگیری از تحلیل ریشه همراه با چک‌لیست عملی.",
      weights: DEFAULT_WEIGHTS,
      threshold: 50,
      aiRubricScores: {
        scientificAccuracy: 88,
        practicalUsefulness: 86,
        originality: 82,
        completeness: 84,
        educationalClarity: 80,
        logicalStructure: 88,
        persianQuality: 90,
        seoQuality: 85,
      },
      aiMinorImprovements: [
        "The draft mentions 'رزورپشن ریشه' (root resorption) but does not clearly define it for the target audience.",
      ],
      aiRevisionNotes: [
        "The draft mentions 'رزورپشن ریشه' (root resorption) but does not clearly define it for the target audience.",
      ],
    });

    assert.equal(audit.passed, true, `Expected strong article with 1 minor note to pass >= 50, got ${audit.overallScore}`);
    assert.ok(audit.overallScore >= 78, `Expected overallScore >= 78, got ${audit.overallScore}`);
    assert.equal(audit.criticalFailures.length, 0);

    const clarity = audit.dimensionBreakdown.find((d) => d.dimension === "educationalClarity")!;
    assert.ok(clarity.penaltiesApplied.length >= 1);
    const totalClarityDeduction = clarity.penaltiesApplied.reduce((s, p) => s + p.pointsDeducted, 0);
    assert.ok(totalClarityDeduction <= 8, `Minor note deduction must be bounded <= 8, got ${totalClarityDeduction}`);
    const termIssue = audit.categorizedIssues.find((c) => c.message.includes("رزورپشن ریشه"));
    assert.equal(termIssue?.severity, "minor");
  });

  it("Scenario 2: recognizes Persian dental terminology equivalents and ignores parenthetical English terms in Persian ratio", () => {
    const sampleText =
      "بررسی تخصصی پالپیت (Pulpitis) و تحلیل ریشه (Root Resorption) در پریودنتیت (Periodontitis) همراه با ایمپلنت دندانی (Dental Implant) و باندینگ عاجی (Dentin Bonding). تحلیل ریشه عبارت است از ازدست‌رفتن پیشرونده ساختار عاج یا سمنتوم.";
    const termAnalysis = analyzeDentalTerminology(sampleText);
    assert.ok(termAnalysis.recognizedTerms.some((t) => t.includes("تحلیل ریشه")));
    assert.ok(termAnalysis.recognizedTerms.some((t) => t.includes("پالپیت")));
    assert.ok(termAnalysis.recognizedTerms.some((t) => t.includes("پریودنتیت")));
    assert.ok(termAnalysis.hasInlineDefinitions);

    const audit = evaluateArticleQuality({
      title: "مدیریت تحلیل ریشه و پالپیت در ارتودنسی و اندودنتیکس",
      summary: "توضیح کامل تحلیل ریشه و التهاب پالپ با معادل‌های علمی فارسی و تعریف روشن برای دانشجویان دندانپزشکی.",
      category: "اندودنتیکس",
      blocks: [
        ...buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: true }),
        {
          id: "t-terms",
          type: "text",
          value:
            "تحلیل ریشه (Root Resorption) عبارتی است که به کوتاه‌شدن انتهای ریشه در اثر فشار بیش‌ازحد اطلاق می‌شود و با شناخت پالپیت (Pulpitis) و پریودنتیت (Periodontitis) قابل افتراق است.",
        },
      ],
      references: SAMPLE_VERIFIED_REFS,
      expectedVerifiedRefs: SAMPLE_VERIFIED_REFS,
      seoTitle: "تحلیل ریشه در ارتودنسی و اندودنتیکس | راهنمای علمی",
      seoDescription:
        "آشنایی با علل تحلیل ریشه (رزورپشن ریشه)، پالپیت و راهکارهای پیشگیری بالینی بر اساس شواهد معتبر دندانپزشکی.",
      weights: DEFAULT_WEIGHTS,
      threshold: 50,
    });

    assert.equal(audit.passed, true);
    assert.ok(audit.persianRatio >= 0.75, `Expected parenthetical English terms not to tank Persian ratio, got ${audit.persianRatio}`);
  });

  it("Scenario 3: weak/incomplete article with missing references, short body, and weak structure fails fairly with clear reasons", () => {
    const audit = evaluateArticleQuality({
      title: "مقاله بسیار کوتاه",
      summary: "خلاصه کوتاه",
      category: "عمومی",
      blocks: [{ id: "b1", type: "text", value: "این یک متن بسیار کوتاه و ناکامل درباره ارتودنسی است بدون سرفصل یا چک‌لیست." }],
      references: [],
      expectedVerifiedRefs: SAMPLE_VERIFIED_REFS,
      seoTitle: "کوتاه",
      seoDescription: "کوتاه",
      weights: DEFAULT_WEIGHTS,
      threshold: 50,
    });

    assert.equal(audit.passed, false);
    assert.ok(audit.overallScore < 50, `Expected weak short unreferenced draft < 50, got ${audit.overallScore}`);
    assert.ok(audit.gateFailureReasons.some((r) => r.includes("منبع علمی تاییدشده")));
    assert.ok(audit.gateFailureReasons.some((r) => r.includes("۲۵۰ کلمه")));
  });

  it("Scenario 4: unverified/fabricated citations or unsupported clinical claims are strictly blocked at the gate", () => {
    const fakeRef: VerifiedReference = {
      sourceProvider: "pubmed",
      authors: "Unknown Author",
      journal: "Unverified Journal",
      studyType: "Opinion",
      evidenceRank: 5,
      url: "https://example.invalid/fake",
      title: "Fabricated Study 2099",
      year: "2099",
      doi: "invalid-doi-format",
      verified: false,
    };

    const audit = evaluateArticleQuality({
      title: "روش‌های پیشرفته مدیریت فضا",
      summary: "خلاصه مقاله با مرجع نامعتبر",
      category: "ارتودنسی",
      blocks: buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: true }),
      references: [fakeRef],
      expectedVerifiedRefs: SAMPLE_VERIFIED_REFS,
      seoTitle: "مدیریت فضا در ارتودنسی ثابت - راهنمای جامع بالینی",
      seoDescription:
        "راهنمای علمی و بالینی روش‌های پیشرفته مدیریت فضا در ارتودنسی ثابت، کنترل انکوریج و پیشگیری از تحلیل ریشه.",
      weights: DEFAULT_WEIGHTS,
      threshold: 50,
      aiUnsupportedClaims: ["ادعای جعلی درباره درمان آنی تحلیل ریشه در یک روز"],
    });

    assert.equal(audit.passed, false);
    assert.equal(audit.unverifiedReferencesCount, 1);
    assert.ok(audit.criticalFailures.length >= 2);
    assert.ok(audit.gateFailureReasons.some((r) => r.includes("منبع نامعتبر")));
  });

  it("Scenario 5: correctly normalizes 0-1, 0-10, and weighted-share scales ONCE and prevents double normalization", () => {
    const fractional = normalizeQualityRubricScores({
      rawRubricScores: {
        scientificAccuracy: 0.88,
        practicalUsefulness: 0.84,
        originality: 0.8,
        completeness: 0.82,
        educationalClarity: 0.78,
        logicalStructure: 0.86,
        persianQuality: 0.9,
        seoQuality: 0.85,
      },
      weights: DEFAULT_WEIGHTS,
    });
    assert.equal(fractional.detectedScale, "fractional_0_1");
    assert.equal(fractional.normalizedScores.scientificAccuracy, 88);
    assert.equal(fractional.normalizationCount, 1);

    // Exact 0-10 scale bug that previously collapsed strong drafts to ~15.5/100!
    const tenPoint = normalizeQualityRubricScores({
      rawRubricScores: {
        scientificAccuracy: 7.5,
        practicalUsefulness: 7.4,
        originality: 7.2,
        completeness: 7.0,
        educationalClarity: 7.1,
        logicalStructure: 7.8,
        persianQuality: 8.2,
        seoQuality: 7.6,
      },
      weights: DEFAULT_WEIGHTS,
    });
    assert.equal(tenPoint.detectedScale, "scale_0_10");
    assert.equal(tenPoint.normalizedScores.scientificAccuracy, 75);
    assert.equal(tenPoint.normalizedScores.persianQuality, 82);

    // Weighted shares (e.g. out of [25, 20, 15, 10, 10, 10, 5, 5])
    const weighted = normalizeQualityRubricScores({
      rawRubricScores: {
        scientificAccuracy: 20, // 20/25 = 80
        practicalUsefulness: 16, // 16/20 = 80
        originality: 12, // 12/15 = 80
        completeness: 8, // 8/10 = 80
        educationalClarity: 8, // 8/10 = 80
        logicalStructure: 8, // 8/10 = 80
        persianQuality: 4, // 4/5 = 80
        seoQuality: 4, // 4/5 = 80
      },
      weights: DEFAULT_WEIGHTS,
    });
    assert.equal(weighted.detectedScale, "weighted_share");
    for (const k of QUALITY_DIMENSION_ORDER) {
      assert.equal(weighted.normalizedScores[k], 80);
    }

    // Re-running with __normalized0To100 guard MUST NOT re-scale low 0-100 scores again
    const alreadyNorm = normalizeQualityRubricScores({
      rawRubricScores: {
        scientificAccuracy: 8,
        practicalUsefulness: 9,
        originality: 7,
        completeness: 6,
        educationalClarity: 8,
        logicalStructure: 9,
        persianQuality: 5,
        seoQuality: 8,
        __normalized0To100: true,
      },
      weights: DEFAULT_WEIGHTS,
      alreadyNormalized: true,
    });
    assert.equal(alreadyNorm.normalizedScores.scientificAccuracy, 8);
    assert.equal(alreadyNorm.normalizationCount, 1);
  });

  it("Scenario 6: handles missing, malformed, string, Persian-digit, negative, and >100 values without silent zeroing", () => {
    const norm = normalizeQualityRubricScores({
      rawRubricScores: {
        scientificAccuracy: "۸۶/۱۰۰",
        practicalUsefulness: { score: "84%" },
        originality: "not-a-number",
        completeness: null,
        educationalClarity: -10,
        logicalStructure: 85,
        persianQuality: undefined,
        seoQuality: 82,
      },
      weights: DEFAULT_WEIGHTS,
    });

    assert.equal(norm.normalizedScores.scientificAccuracy, 86);
    assert.equal(norm.normalizedScores.practicalUsefulness, 84);
    assert.equal(norm.missingOrMalformedDimensions.includes("originality"), true);
    assert.equal(norm.missingOrMalformedDimensions.includes("completeness"), true);
    assert.equal(norm.missingOrMalformedDimensions.includes("educationalClarity"), true);

    const audit = evaluateArticleQuality({
      title: "روش‌های پیشرفته مدیریت فضا در ارتودنسی",
      summary: "ارزیابی بازیابی ابعاد مفقود بدون صفرسازی ناعادلانه",
      category: "ارتودنسی",
      blocks: buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: true }),
      references: SAMPLE_VERIFIED_REFS,
      expectedVerifiedRefs: SAMPLE_VERIFIED_REFS,
      seoTitle: "مدیریت فضا در ارتودنسی ثابت | راهنمای کامل بالینی",
      seoDescription:
        "راهنمای علمی و بالینی روش‌های پیشرفته مدیریت فضا در ارتودنسی ثابت همراه با پروتکل‌های کنترل انکوریج.",
      weights: DEFAULT_WEIGHTS,
      threshold: 50,
      aiRubricScores: {
        scientificAccuracy: "۸۶/۱۰۰",
        practicalUsefulness: { score: "84%" },
        originality: "not-a-number",
        completeness: null,
        educationalClarity: -10,
        logicalStructure: 85,
        persianQuality: undefined,
        seoQuality: 82,
      },
    });

    assert.equal(audit.passed, true);
    assert.ok(audit.overallScore >= 80, `Missing/malformed dims should impute fairly, got ${audit.overallScore}`);
    for (const d of audit.dimensionBreakdown) {
      assert.ok(d.actualScore >= 70, `Dimension ${d.dimension} must not silently become 0, got ${d.actualScore}`);
    }
  });

  it("Scenario 7: detects contradictory AI overallScore vs dimension breakdown and computes truth from dimensions", () => {
    const audit = evaluateArticleQuality({
      title: "روش‌های پیشرفته مدیریت فضا در ارتودنسی",
      summary: "بررسی تناقض نمره کل اعلامی مدل با ابعاد ۸گانه",
      category: "ارتودنسی",
      blocks: buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: true }),
      references: SAMPLE_VERIFIED_REFS,
      expectedVerifiedRefs: SAMPLE_VERIFIED_REFS,
      seoTitle: "مدیریت فضا در ارتودنسی ثابت | راهنمای کامل",
      seoDescription:
        "راهنمای علمی و بالینی روش‌های پیشرفته مدیریت فضا در ارتودنسی ثابت و حفظ ریشه دندان.",
      weights: DEFAULT_WEIGHTS,
      threshold: 50,
      aiRubricScores: {
        scientificAccuracy: 88,
        practicalUsefulness: 85,
        originality: 82,
        completeness: 84,
        educationalClarity: 83,
        logicalStructure: 86,
        persianQuality: 90,
        seoQuality: 85,
      },
      aiReportedOverallScore: 15.5,
    });

    assert.equal(audit.normalization.contradictionDetected, true);
    assert.ok(audit.normalization.warnings.some((w) => w.includes("Contradictory AI overallScore")));
    assert.ok(audit.overallScore >= 82, `Truthful dimension average should govern overallScore, got ${audit.overallScore}`);
  });

  it("Scenario 8: final overallScore is 100% mathematically reproducible from dimensionBreakdown weights and contributions", () => {
    const customWeights: QualityWeights = {
      scientificAccuracy: 30,
      practicalUsefulness: 20,
      originality: 10,
      completeness: 10,
      educationalClarity: 10,
      logicalStructure: 10,
      persianQuality: 5,
      seoQuality: 5,
    };

    const audit = evaluateArticleQuality({
      title: "بررسی دقت ریاضی ارزیابی کیفیت ۸ بعدی",
      summary: "تضمین بازتولیدپذیری نمره نهایی از مجموع سهم وزنی ابعاد",
      category: "ارتودنسی",
      blocks: buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: true }),
      references: SAMPLE_VERIFIED_REFS,
      expectedVerifiedRefs: SAMPLE_VERIFIED_REFS,
      seoTitle: "بررسی دقت ریاضی ارزیابی کیفیت در دنتالفای",
      seoDescription:
        "بررسی دقیق معادله وزن‌دهی ۸ بعدی و کنترل استانداردهای علمی مقالات دندانپزشکی دنتالفای.",
      weights: customWeights,
      threshold: 50,
      aiRubricScores: {
        scientificAccuracy: 84,
        practicalUsefulness: 80,
        originality: 78,
        completeness: 82,
        educationalClarity: 79,
        logicalStructure: 85,
        persianQuality: 88,
        seoQuality: 84,
      },
    });

    assert.equal(audit.dimensionBreakdown.length, 8);
    const totalWeight = QUALITY_DIMENSION_ORDER.reduce((s, k) => s + customWeights[k], 0);
    const weightPctSum = audit.dimensionBreakdown.reduce((s, d) => s + d.normalizedWeightPercent, 0);
    assert.equal(Number(weightPctSum.toFixed(1)), 100);

    for (const dim of audit.dimensionBreakdown) {
      const expectedContrib = Number(((dim.actualScore * dim.weight) / totalWeight).toFixed(2));
      assert.equal(dim.weightedContribution, expectedContrib);
      assert.ok(dim.explanation.length > 0);
      assert.ok(dim.evidence.length > 0);
      assert.ok(dim.recommendation.length > 0);
    }

    const recomputedOverall = Number(
      (
        audit.dimensionBreakdown.reduce((s, d) => s + d.actualScore * d.weight, 0) / totalWeight
      ).toFixed(1)
    );
    assert.equal(audit.overallScore, recomputedOverall);
  });

  it("Scenario 9: Stage 6 (0-10 scale + terminology note) -> Stage 7 revision -> Stage 10 persists 0009 breakdown, passes 50/100, and exposes full breakdown on API", async () => {
    const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
    await ensureAutomationSeedData(db);
    await db
      .prepare("UPDATE automation_settings SET quality_threshold = 50, fail_closed_on_index_error = 0 WHERE id = 'default'")
      .run();

    const enc = await encryptSecret("test-key-quality-e2e", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, category, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('prov-q', 'openai', 'Test AI', 'primary', 'openai_compatible', 'https://api.example.com/v1', 'free_tier', ?, ?, 'test***', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window)
         VALUES ('pm-q', 'prov-q', 'gpt-test', 'GPT Test', 1, 1, 1, 32768)`
      )
      .run();
    for (const task of ["topic_planning", "research_synthesis", "article_outlining", "article_writing", "article_editing", "medical_evidence_review"]) {
      await db
        .prepare(
          `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms)
           VALUES (?, ?, 'prov-q', 'gpt-test', 1, 1, 1, 10000)`
        )
        .bind(`rt-${task}`, task)
        .run();
    }

    const sessionEnc = await encryptSecret(
      JSON.stringify({
        token: "author-cookie-session-secret-xyz",
        cookieHeader: "dentalfy_sid=author-cookie-session-secret-xyz",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
      MASTER_KEY
    );
    await db
      .prepare(
        `INSERT OR REPLACE INTO author_connections (id, dentalfy_base_url, email, auth_mode, encrypted_session_json, session_iv, session_expires_at, connection_status)
         VALUES ('default', 'https://dentalfy.ir', 'editor@dentalfy.ir', 'author_session', ?, ?, ?, 'connected')`
      )
      .bind(sessionEnc.ciphertext, sessionEnc.iv, new Date(Date.now() + 86_400_000).toISOString())
      .run();

    let submittedPayload: any = null;
    const env: WorkerEnv = {
      DB: db as any,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
      BOT_ADMIN_USERNAME: "bot-admin-test",
      BOT_ADMIN_PASSWORD: "AdminPassword!2026",
      DENTALFY_BASE_URL: "https://dentalfy.ir",
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/auth/me") {
          return new Response(JSON.stringify({ user: { _id: "author-1", email: "editor@dentalfy.ir", role: "author" } }), { status: 200 });
        }
        if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") {
          return new Response(JSON.stringify([{ _id: "cat-ortho", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
        }
        if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
        if (reqPath === "/api/posts/create" && init?.method === "POST") {
          submittedPayload = JSON.parse(String(init.body || "{}"));
          return new Response(
            JSON.stringify({ success: true, post: { _id: "6b9900001111222233334444", status: "draft", slug: submittedPayload.slug } }),
            { status: 201 }
          );
        }
        if (reqPath === "/api/posts/6b9900001111222233334444") {
          return new Response(
            JSON.stringify({ post: { _id: "6b9900001111222233334444", status: "draft", slug: submittedPayload?.slug, title: submittedPayload?.title } }),
            { status: 200 }
          );
        }
        if (reqPath.startsWith("/api/posts")) {
          return new Response(JSON.stringify({ posts: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      },
    };
    await syncEnvBootstrapAdmin(env);
    const adminRow = await db.prepare("SELECT id FROM bot_users LIMIT 1").first<{ id: string }>();
    const { sessionToken } = await createBotSession(db, adminRow?.id || "bot-admin-1", "test-runner");

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "draft",
    });

    const preSteps: Record<string, any> = {
      topic_selection: {
        title: "روش‌های پیشرفته برای مدیریت فضا در ارتودنسی ثابت",
        englishQuery: "space management fixed orthodontics",
        categoryName: "ارتودنسی",
        subcategory: "ارتودنسی ثابت",
        angle: "پروتکل کنترل انکوریج و ایمنی ریشه",
        educationalObjective: "آشنایی بالینی با حفظ فضا",
        searchIntent: "بالینی",
        keywords: ["ارتودنسی", "مدیریت فضا", "تحلیل ریشه"],
      },
      research: { references: SAMPLE_VERIFIED_REFS, sourcesQueried: ["pubmed", "crossref"] },
      research_synthesis: {
        establishedFacts: ["نیروی سبک خطر تحلیل ریشه را کاهش می‌دهد."],
        uncertainties: [],
        clinicalConsiderations: ["کنترل انکوریج خلفی"],
        educationalGaps: [],
      },
      outlining: {
        title: "روش‌های پیشرفته برای مدیریت فضا در ارتودنسی ثابت",
        learningObjectives: ["درک کنترل فضا"],
        sections: [{ heading: "اصول بالینی", keyPoints: ["انکوریج"] }],
      },
      drafting: {
        title: "روش‌های پیشرفته برای مدیریت فضا در ارتودنسی ثابت",
        slug: "space-management-fixed-orthodontics-v2",
        summary: "بررسی روش‌های پیشرفته مدیریت فضا و پیشگیری از عوارض ریشه در ارتودنسی ثابت.",
        seoTitle: "روش‌های پیشرفته مدیریت فضا در ارتودنسی ثابت | راهنمای علمی",
        seoDescription:
          "راهنمای علمی و بالینی مدیریت فضا در ارتودنسی ثابت، کنترل انکوریج و پایش ریشه بر پایه شواهد معتبر.",
        seoKeywords: ["ارتودنسی ثابت", "مدیریت فضا"],
        tags: ["ارتودنسی"],
        blocks: buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: false }),
        citedReferenceIndices: [1, 2],
      },
    };
    for (const [step, out] of Object.entries(preSteps)) {
      await db
        .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
        .bind(JSON.stringify(out), jobId, step)
        .run();
    }

    const adapterFactory: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "ok", promptTokens: 1, completionTokens: 1, totalTokens: 2, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_m, req) => {
        if (req.systemPrompt.includes("medical_evidence_review")) {
          const data = {
            needsRevision: true,
            criticalFailures: [],
            unsupportedClaims: [],
            moderateIssues: [],
            minorImprovements: [
              "The draft mentions 'رزورپشن ریشه' (root resorption) but does not clearly define it for the target audience.",
            ],
            issues: [
              "The draft mentions 'رزورپشن ریشه' (root resorption) but does not clearly define it for the target audience.",
            ],
            persianIssues: [],
            seoIssues: [],
            // Simulate LLM returning 0-10 scores! Previously caused 15.5/100!
            rubricScores: {
              scientificAccuracy: 8.2,
              practicalUsefulness: 8.0,
              originality: 7.8,
              completeness: 7.6,
              educationalClarity: 7.2,
              logicalStructure: 8.3,
              persianQuality: 8.5,
              seoQuality: 8.0,
            },
            summary: "مقاله بالینی معتبر است و تنها تعریف کوتاه برای رزورپشن ریشه پیشنهاد شد.",
          };
          return {
            data: data as any,
            raw: { text: JSON.stringify(data), promptTokens: 50, completionTokens: 80, totalTokens: 130, latencyMs: 12, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        const revised = {
          ...preSteps.drafting,
          blocks: buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: true }),
        };
        return {
          data: revised as any,
          raw: { text: JSON.stringify(revised), promptTokens: 60, completionTokens: 120, totalTokens: 180, latencyMs: 15, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const result = await runArticleJobPipeline({ env, jobId, adapterFactory });
    assert.equal(result.status, "completed");
    assert.ok(submittedPayload, "Expected qualified revised article to submit to Dentalfy");

    const reportRes = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/quality-reports", {
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    const reportJson = (await reportRes.json()) as any;
    assert.equal(reportRes.status, 200);
    const savedReport = reportJson.reports.find((r: any) => r.job_id === jobId);
    assert.ok(savedReport);
    assert.equal(savedReport.passed, 1);
    assert.ok(savedReport.overall_score >= 78, `Expected normalized post-revision score >= 78, got ${savedReport.overall_score}`);

    const breakdown = JSON.parse(savedReport.dimension_breakdown_json);
    assert.equal(breakdown.length, 8);
    const normDiag = JSON.parse(savedReport.normalization_json);
    assert.equal(normDiag.detectedScale, "scale_0_10");
    assert.equal(normDiag.normalizationCount, 1);

    const detailRes = await handleWorkerRequest(
      new Request(`https://worker.local/api/v1/jobs/${jobId}`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    const detailJson = (await detailRes.json()) as any;
    assert.equal(detailRes.status, 200);
    assert.ok(detailJson.qualityReport?.dimension_breakdown_json);
  });

  it("Scenario 10: Stage 10 performs bounded targeted revision when Stage 7 was skipped and recovers without restarting Stages 1-6", async () => {
    const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
    await ensureAutomationSeedData(db);
    await db
      .prepare("UPDATE automation_settings SET quality_threshold = 80, fail_closed_on_index_error = 0 WHERE id = 'default'")
      .run();

    const enc = await encryptSecret("test-key-quality-s10", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, category, protocol, base_url, billing_tier, encrypted_api_key, key_iv, key_mask, is_enabled)
         VALUES ('prov-q10', 'openai', 'Test AI', 'primary', 'openai_compatible', 'https://api.example.com/v1', 'free_tier', ?, ?, 'test***', 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, context_window)
         VALUES ('pm-q10', 'prov-q10', 'gpt-test', 'GPT Test', 1, 1, 1, 32768)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms)
         VALUES ('rt-edit-10', 'article_editing', 'prov-q10', 'gpt-test', 1, 1, 1, 10000)`
      )
      .run();

    const sessionEnc = await encryptSecret(
      JSON.stringify({
        token: "author-cookie-session-secret-10",
        cookieHeader: "dentalfy_sid=author-cookie-session-secret-10",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
      MASTER_KEY
    );
    await db
      .prepare(
        `INSERT OR REPLACE INTO author_connections (id, dentalfy_base_url, email, auth_mode, encrypted_session_json, session_iv, session_expires_at, connection_status)
         VALUES ('default', 'https://dentalfy.ir', 'editor@dentalfy.ir', 'author_session', ?, ?, ?, 'connected')`
      )
      .bind(sessionEnc.ciphertext, sessionEnc.iv, new Date(Date.now() + 86_400_000).toISOString())
      .run();

    const env: WorkerEnv = {
      DB: db as any,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      DENTALFY_BASE_URL: "https://dentalfy.ir",
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/auth/me") {
          return new Response(JSON.stringify({ user: { _id: "author-1", email: "editor@dentalfy.ir", role: "author" } }), { status: 200 });
        }
        if (reqPath === "/api/categories" || reqPath === "/api/posts/categories") {
          return new Response(JSON.stringify([{ _id: "cat-ortho", name: "ارتودنسی", slug: "orthodontics" }]), { status: 200 });
        }
        if (reqPath === "/api/media/list") return new Response(JSON.stringify({ items: [] }), { status: 200 });
        if (reqPath === "/api/posts/create" && init?.method === "POST") {
          const body = JSON.parse(String(init.body || "{}"));
          return new Response(
            JSON.stringify({ success: true, post: { _id: "6b9900001111222233335555", status: "draft", slug: body.slug } }),
            { status: 201 }
          );
        }
        if (reqPath === "/api/posts/6b9900001111222233335555") {
          return new Response(
            JSON.stringify({ post: { _id: "6b9900001111222233335555", status: "draft", slug: "recovered-slug" } }),
            { status: 200 }
          );
        }
        if (reqPath.startsWith("/api/posts")) {
          return new Response(JSON.stringify({ posts: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      },
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ارتودنسی",
      requestedSubmissionStatus: "draft",
    });

    // Seed Stages 1..9 where Stage 7 skipped AI revision (provider_id='none'), article has >= 260 Persian words
    // but lacks headings, checklist, and SEO metadata (scoring ~71 < 80) -> Stage 10 performs ONE bounded polish
    const baseParagraphs = buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: false }).filter(
      (b) => b.type === "text"
    );
    const weakStructBlocks: DentalfyBlock[] = [
      ...baseParagraphs,
      {
        id: "t4-extra",
        type: "text",
        value:
          "ارزیابی دقیق تناسب اندازه دندان‌های قدامی و خلفی بر اساس شاخص بولتون پیش از شروع بستن فضا به دندانپزشک کمک می‌کند از ایجاد فاصله‌های باقی‌مانده یا بی‌نظمی ثانویه جلوگیری نماید. " +
          "ثبت مستندات تصویری و معاینات پریودنتال در هر جلسه پیگیری برای حفظ سلامت بافت‌های نگهدارنده اهمیت ویژه دارد.",
      },
    ];
    const preSteps: Record<string, any> = {
      topic_selection: {
        title: "مدیریت فضا در ارتودنسی",
        englishQuery: "space management orthodontics",
        categoryName: "ارتودنسی",
        subcategory: "ارتودنسی ثابت",
        angle: "پروتکل بالینی",
        educationalObjective: "آموزش",
        searchIntent: "بالینی",
        keywords: ["ارتودنسی"],
      },
      research: { references: SAMPLE_VERIFIED_REFS, sourcesQueried: ["pubmed"] },
      research_synthesis: { establishedFacts: ["فکت ۱"], uncertainties: [], clinicalConsiderations: [], educationalGaps: [] },
      outlining: { title: "مدیریت فضا", learningObjectives: ["هدف"], sections: [{ heading: "بخش", keyPoints: ["نکته"] }] },
      drafting: {
        title: "مدیریت فضا در ارتودنسی",
        slug: "space-mgmt-recovery",
        summary: "خلاصه اولیه",
        seoTitle: "کوتاه",
        seoDescription: "کوتاه",
        blocks: weakStructBlocks,
        citedReferenceIndices: [1, 2],
      },
      independent_review: {
        needsRevision: false,
        issues: [],
        unsupportedClaims: [],
        persianIssues: [],
        seoIssues: [],
        rubricScores: {
          scientificAccuracy: 82,
          practicalUsefulness: 80,
          originality: 78,
          completeness: 78,
          educationalClarity: 75,
          logicalStructure: 70,
          persianQuality: 85,
          seoQuality: 68,
        },
        summary: "قابل بهبود در ساختار و سئو",
      },
      revision: {
        title: "مدیریت فضا در ارتودنسی",
        slug: "space-mgmt-recovery",
        summary: "خلاصه اولیه",
        seoTitle: "کوتاه",
        seoDescription: "کوتاه",
        blocks: weakStructBlocks,
        citedReferenceIndices: [1, 2],
      },
      reference_check: SAMPLE_VERIFIED_REFS,
      duplicate_check: { passed: true, highestScore: 0.1, reason: "unique" },
    };
    for (const [step, out] of Object.entries(preSteps)) {
      await db
        .prepare(
          "UPDATE job_steps SET status = 'completed', execution_state = 'completed', provider_id = ?, output_json = ? WHERE job_id = ? AND step_name = ?"
        )
        .bind(step === "revision" ? "none" : "mock", JSON.stringify(out), jobId, step)
        .run();
    }

    let editCalls = 0;
    const adapterFactory: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "ok", promptTokens: 1, completionTokens: 1, totalTokens: 2, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_modelId, req) => {
        if (req.systemPrompt.includes("image search queries")) {
          const qData = { featuredQueries: ["orthodontic space management"], sectionQueries: {} };
          return {
            data: qData as any,
            raw: { text: JSON.stringify(qData), promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        editCalls++;
        const polished = {
          ...preSteps.drafting,
          seoTitle: "مدیریت پیشرفته فضا در ارتودنسی ثابت | راهنمای کامل بالینی",
          seoDescription:
            "راهنمای علمی و بالینی روش‌های پیشرفته مدیریت فضا در ارتودنسی ثابت، کنترل انکوریج و پایش تحلیل ریشه.",
          blocks: buildStrongPersianOrthodonticBlocks({ withInlineTermDefinition: true }),
        };
        return {
          data: polished as any,
          raw: { text: JSON.stringify(polished), promptTokens: 40, completionTokens: 80, totalTokens: 120, latencyMs: 10, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const res = await runArticleJobPipeline({ env, jobId, adapterFactory });
    assert.equal(editCalls, 1, "Expected Stage 10 to trigger one bounded targeted revision pass");
    assert.equal(res.status, "completed");

    const jobRow = await db.prepare("SELECT revision_attempts, quality_score FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(jobRow.revision_attempts, 1);
    assert.ok(jobRow.quality_score >= 80);
  });
});
