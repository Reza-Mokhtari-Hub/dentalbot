import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { analyzeAutoModelAssignments, applyAutoModelAssignments } from "../src/ai/autoAssign.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { MIN_WORD_COUNT_RATIO } from "../src/editorial/quality.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { createBotSession, syncEnvBootstrapAdmin } from "../src/security/auth.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { DentalfyBlock, VerifiedReference, WorkerEnv } from "../src/types.ts";

const MASTER_KEY = "phase6-test-master-encryption-key-32b!";
const HMAC_SECRET = "phase6-test-hmac-secret-key-0123456789";

function loadAllMigrationsSql(): string {
  const dir = new URL("../migrations/", import.meta.url).pathname;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
}

function makeRichPersianParagraphs(seedPrefix: string, targetWords: number): string {
  const verbs = [
    "اجرا می‌شود", "تثبیت می‌گردد", "بررسی خواهد شد", "ارزیابی می‌شود",
    "کالیبره می‌گردد", "کنترل می‌شود", "پایش خواهد شد", "ثبت می‌گردد",
    "اصلاح می‌شود", "سنجیده خواهد شد", "تنظیم می‌گردد", "تایید می‌شود",
    "پایش می‌شود", "پیش‌بینی می‌گردد", "الگوبرداری می‌شود", "تکمیل می‌گردد",
  ];
  const contexts = [
    "حفره عمیق اکلوزومزیال مولر اول فک پایین",
    "دیواره آگزیال دندان پرمولر دوم فک بالا",
    "سقف اتاق پالپ در کیس پوسیدگی نزدیک شاخ پالپی",
    "ناحیه سرویکال و مارجین جینجیوال کلاس دو",
    "کاسپ باکال مولر دائمی با ترک میکروسکوپی",
    "سطح رادیکولار مجاور سمانتوم تاجی",
    "استاندارد ایزولاسیون رطوبتی تحت لوپ بزرگنمایی",
    "تغییرات میکروسکوپی لایه هیبرید عاجی",
    "تنش انقباضی پلیمریزاسیون در دیواره پالپال",
    "هموستاز موضعی پیش از اعمال بیوسرامیک",
    "بازسازی آناتومیک نقطه تماس پروگزیمال",
    "پاسخ سلولی ادنتوبلاست‌ها پس از درمان",
    "پایداری مکانیکی ترمیم زیر بار اکلوزالی",
  ];
  const protocols = [
    "استفاده از رابردم بدون نشت و شستشوی ملایم با کلرهگزیدین دو درصد بدون الکل",
    "کاربرد سمان کلسیم‌سیلیکات با ضخامت دقیق 2.2 mm روی بافت عروقی نمایان",
    "حذف انتخابی عاج عفونی نرم با فرز کارباید سرعت پایین و حفظ عاج متاثر عمقی",
    "فشار ملایم پنبه آغشته به هیپوکلریت رقیق برای هموستاز کامل زیر 4 min",
    "اعمال ادهزیو یونیورسال حاوی مونومر عملکردی در حالت اچ انتخابی مینای محیطی",
    "لایه گذاری افقی کامپوزیت بالک‌فیل با شدت نور 1100 mW در زمان 20 sec",
    "بررسی ارتفاع اکلوژن استاتیک و اکسکورسیونی با کاغذ آرتیکولاسیون چهل میکرونی",
    "پالیش تدریجی با دیسک‌های اکسید آلومینیوم و نوارهای پرداخت پروگزیمال",
    "ثبت رادیوگرافی بایت‌وینگ پایه و مقایسه تراکم عاج ترمیمی در بازه شش ماهه",
    "انجام آزمون حرارتی سرد با اسپری تترافلوئورواتان و کنترل پاسخ تاخیری بیمار",
    "انتخاب ماتریس سکشنال کانتور شده همراه گوه چوبی جهت بازسازی صحیح امرژنس پروفایل",
    "ارزیابی حساسیت پس از درمان هنگام جویدن با ابزار تست شکست کاسپال",
    "پرهیز از خشک‌کردن شدید با جریان هوا و نگهداری رطوبت متعادل فیبریل‌های کلاژن",
    "گزارش بالینی سناریوی فرضی بیمار جوان بدون سابقه درد خودبه‌خودی شبانه",
  ];
  const outcomes = [
    "حفظ حیات پالپ و شکل‌گیری پل عاجی همگن در رادیوگرافی پیگیری",
    "کاهش چشمگیر ریزنشت باکتریایی و پیشگیری از حساسیت حرارتی پس از عمل",
    "افزایش دوام باند رزین به عاج اسکلروتیک و جلوگیری از جداشدگی لبه‌ای",
    "کاهش التهاب مزمن بافت نرم و بازگشت عملکرد طبیعی جویدن بدون نیاز به درمان ریشه",
    "بهبود شاخص‌های بقا تا بالای نود درصد در مطالعات کارآزمایی تصادفی‌شده",
    "بهینه‌سازی تطابق مارجینال و جلوگیری از تغییر رنگ تاجی در ناحیه استتیک",
    "کاهش زمان کار صندلی دندانپزشکی ضمن حفظ حداکثر ایمنی بیولوژیک بافت",
    "تضمین توزیع یکنواخت نیروهای اکلوزالی در تماس‌های سنتریک و لترال",
    "جلوگیری از شکستگی دیواره نازک باقیمانده در دندان‌های خلفی پرتنش",
    "پاسخ قابل پیش‌بینی کلینیکی و رضایت طولانی‌مدت بیمار در معاینات دوره‌ای",
    "مهار تکثیر میکروبی باقی‌مانده در توبول‌های عاجی عمقی با ایجاد محیط قلیایی",
  ];

  let seed = 0;
  for (let i = 0; i < seedPrefix.length; i++) {
    seed = (seed * 31 + seedPrefix.charCodeAt(i)) % 997;
  }
  const chunks: string[] = [];
  let words = 0;
  let idx = 0;
  while (words < targetWords) {
    const c1 = contexts[(idx * 3 + seed) % contexts.length];
    const c2 = contexts[(idx * 7 + 5 + seed) % contexts.length];
    const p1 = protocols[(idx * 5 + 2 + seed) % protocols.length];
    const p2 = protocols[(idx * 11 + 6 + seed) % protocols.length];
    const o1 = outcomes[(idx * 4 + 1 + seed) % outcomes.length];
    const v1 = verbs[(idx * 3 + seed) % verbs.length];
    const v2 = verbs[(idx * 9 + 4 + seed) % verbs.length];
    const refTag = idx % 2 === 0 ? "[1]" : "[2]";
    const uniqueNum = (idx + 1 + seed * 3).toLocaleString("fa-IR");
    const p =
      `در بخش «${seedPrefix}» گام ${uniqueNum}: پیرامون ${c1}، راهکار ${p1} به‌طور دقیق ${v1} تا ${o1} حاصل گردد ${refTag}. ` +
      `هم‌زمان در ${c2} و با تکیه بر ${p2}، وضعیت بافت زنده ${v2} که خطر عارضه بالینی شماره ${uniqueNum} را کاهش می‌دهد ${refTag}.`;
    chunks.push(p);
    words += p.split(/\s+/).filter(Boolean).length;
    idx++;
  }
  return chunks.join("\n\n");
}

function makeRichBlocksForJson(seedPrefix: string, targetWords: number): DentalfyBlock[] {
  const paras = makeRichPersianParagraphs(seedPrefix, targetWords).split("\n\n");
  const blocks: DentalfyBlock[] = paras.map((p, i) => ({
    id: `blk-${seedPrefix.slice(0, 6)}-${i}`,
    type: "text",
    value: p,
  }));
  blocks.push({
    id: `lst-${seedPrefix.slice(0, 6)}`,
    type: "list",
    value: {
      listType: "ordered",
      items: [
        `گام اول (${seedPrefix}): ارزیابی حیات پالپ و رادیوگرافی استاندارد`,
        `گام دوم (${seedPrefix}): ایزولاسیون کامل با رابردم و هموستاز زیر ۴ دقیقه`,
      ],
    },
  });
  return blocks;
}

function makeVerifiedRefs(): VerifiedReference[] {
  return [
    {
      title: "Bioceramic Pulp Capping Outcomes in Permanent Molars",
      authors: "Ahmadi R et al.",
      journal: "J Endod",
      year: "2025",
      doi: "10.1016/j.joen.2025.04.011",
      pmid: "39300111",
      url: "https://pubmed.ncbi.nlm.nih.gov/39300111/",
      sourceProvider: "pubmed",
      studyType: "Randomized Controlled Trial",
      evidenceRank: 95,
      verified: true,
      abstractSnippet: "At 24 months bioceramic pulp capping demonstrated 94.3% survival.",
    },
    {
      title: "Selective Caries Removal and Adhesive Marginal Sealing Protocol",
      authors: "Karimi M et al.",
      journal: "Oper Dent",
      year: "2024",
      doi: "10.2341/24-112",
      pmid: "39100222",
      url: "https://pubmed.ncbi.nlm.nih.gov/39100222/",
      sourceProvider: "europe_pmc",
      studyType: "Systematic Review",
      evidenceRank: 92,
      verified: true,
      abstractSnippet: "Selective caries removal reduces accidental pulp exposure significantly.",
    },
  ];
}

async function setupPhase6Env(submittedPayloads: any[] = []): Promise<{
  db: Awaited<ReturnType<typeof createLocalNodeD1Database>>;
  env: WorkerEnv;
}> {
  const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
  await ensureAutomationSeedData(db);
  await db
    .prepare("UPDATE automation_settings SET quality_threshold = 70, fail_closed_on_index_error = 0 WHERE id = 'default'")
    .run();

  const enc = await encryptSecret("sk-phase6-gemini-key-1234567890", MASTER_KEY);
  await db
    .prepare(
      `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
       VALUES ('prov-1', 'google-gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
    )
    .bind(enc.ciphertext, enc.iv)
    .run();

  await db
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled, supports_json, supports_text_output, context_window)
       VALUES ('pm-1', 'prov-1', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 1, 65536)`
    )
    .run();

  await db
    .prepare(
      `INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, quota_state, health_score, audit_classification, is_archived, is_deprecated)
       VALUES ('prov-1', 'gemini-2.5-flash', 'healthy', 'closed', 'AVAILABLE', 95, 'HEALTHY', 0, 0)`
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
    "medical_evidence_review",
  ]) {
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
         VALUES (?, ?, 'prov-1', 'gemini-2.5-flash', 1, 1)`
      )
      .bind(`rt-${t}`, t)
      .run();
  }

  const persistedByKey = new Map<string, any>();
  const env: WorkerEnv = {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
    BOT_ADMIN_USERNAME: "admin",
    BOT_ADMIN_PASSWORD: "Phase6AdminPassword123!",
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_phase6_test_token",
    LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
      if (reqPath === "/api/automation/categories") {
        return new Response(
          JSON.stringify({ categories: [{ _id: "cat-endo", name: "اندودنتیکس", slug: "endodontics" }] }),
          { status: 200 }
        );
      }
      if (reqPath === "/api/automation/content-index") {
        return new Response(JSON.stringify({ articles: [] }), { status: 200 });
      }
      if (reqPath === "/api/automation/media") {
        return new Response(JSON.stringify({ assets: [] }), { status: 200 });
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
        const post = {
          _id: `post-phase6-${submittedPayloads.length}`,
          slug: payload.slug,
          status: payload.status === "published" && !payload.allowDirectPublish ? "pending" : payload.status,
          title: payload.title,
        };
        if (payload.idempotencyKey) persistedByKey.set(String(payload.idempotencyKey), post);
        return new Response(JSON.stringify({ success: true, post }), { status: 201 });
      }
      return new Response("Not found", { status: 404 });
    },
  };

  await syncEnvBootstrapAdmin(env);
  return { db, env };
}

function makeResearchOverride() {
  const refs = makeVerifiedRefs();
  return {
    providers: {
      pubmed: async () => [refs[0]],
      europePmc: async () => [refs[1]],
      crossref: async () => [],
      openalex: async () => [],
    },
  };
}

describe("Phase 6: Article Length & Quality Guarantee Suite", () => {
  it("1. Requests 1.3x targetWords with explicit word + paragraph counts in Stage 5 prompts while accepting at 80% without expansion", async () => {
    const submittedPayloads: any[] = [];
    const { db, env } = await setupPhase6Env(submittedPayloads);
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "short",
      enableImages: false,
    });

    const writingPrompts: Array<{ sys: string; usr: string }> = [];
    let expansionCalls = 0;

    const sections = [
      { heading: "ارزیابی بالینی پالپ", keyPoints: ["آزمون حرارتی"], mustInclude: ["تست سرما"], targetWordCount: 300 },
      { heading: "انتخاب بیوسرامیک مناسب", keyPoints: ["بایودنتین"], mustInclude: ["زمان گیرش ۱۲ دقیقه"], targetWordCount: 300 },
      { heading: "پروتکل ایزولاسیون و هموستاز", keyPoints: ["رابردم"], mustInclude: ["هموستاز زیر ۴ دقیقه"], targetWordCount: 300 },
      { heading: "پایش و پیش‌آگهی طولانی‌مدت", keyPoints: ["بایت‌وینگ"], mustInclude: ["پیگیری ۶ ماهه"], targetWordCount: 300 },
    ];

    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        if (req.systemPrompt.includes("article_writing")) {
          writingPrompts.push({ sys: req.systemPrompt, usr: req.userPrompt });
          const m = /Write section (\d+) of 4/.exec(req.systemPrompt);
          const idx = m ? Number(m[1]) - 1 : 0;
          const h = sections[idx].heading;
          // ~260 words -> >= 240 (80% of 300), < 390 (130% of 300)
          const body = makeRichPersianParagraphs(h, 250);
          return {
            text: `## ${h}\n\n${body}`,
            finishReason: "STOP",
            promptTokens: 60,
            completionTokens: 200,
            totalTokens: 260,
            latencyMs: 10,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        return { text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true };
      },
      generateStructuredOutput: async (_m, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("topic_planning")) {
          data = {
            candidates: [
              {
                title: "پروتکل پوشش مستقیم پالپ با بایودنتین در مولر دائمی",
                englishQuery: "biodentine direct pulp capping permanent molar",
                subcategory: "اندودنتیکس",
                angle: "مقایسه بالینی و زمان هموستاز",
                educationalObjective: "آموزش گام‌به‌گام پوشش پالپ",
                searchIntent: "clinical protocol",
                keywords: ["بایودنتین", "پوشش پالپ", "مولر"],
              },
            ],
          };
        } else if (req.systemPrompt.includes("research_synthesis")) {
          data = {
            establishedFacts: ["بایودنتین پل عاجی همگن ایجاد می‌کند."],
            uncertainties: ["شواهد ۵ ساله در دندان‌های دارای ترک محدود است."],
            clinicalConsiderations: ["هموستاز زیر ۴ دقیقه ضروری است."],
            educationalGaps: ["مقایسه سمان‌ها"],
          };
        } else if (req.systemPrompt.includes("article_outlining")) {
          data = {
            title: "پروتکل پوشش مستقیم پالپ با بایودنتین در مولر دائمی",
            learningObjectives: ["اجرای پروتکل هموستاز و بیوسرامیک"],
            sections,
            extraSections: [],
            includeTableOrChecklist: true,
            keyTakeaways: ["ایزولاسیون کامل با رابردم"],
          };
        } else if (req.systemPrompt.includes("article_expansion")) {
          expansionCalls++;
          data = { title: "expanded", blocks: makeRichBlocksForJson("exp", 320) };
        } else if (req.systemPrompt.includes("seo_optimization")) {
          data = {
            slug: "biodentine-direct-pulp-capping-protocol",
            summary: "پروتکل پوشش مستقیم پالپ با بایودنتین در مولرها.",
            seoTitle: "پوشش مستقیم پالپ با بایودنتین",
            seoDescription: "راهنمای علمی و بالینی پوشش مستقیم پالپ با بایودنتین در دندان‌های مولر.",
            seoKeywords: ["بایودنتین", "پوشش پالپ"],
            tags: ["اندودنتیکس"],
          };
        } else if (req.systemPrompt.includes("faq_generation")) {
          data = {
            faqs: [{ question: "حداکثر زمان هموستاز چقدر است؟", answer: "معمولا زیر ۴ دقیقه با محلول ملایم مدنظر است." }],
          };
        } else if (req.systemPrompt.includes("medical_evidence_review")) {
          data = {
            needsRevision: false,
            criticalFailures: [],
            unsupportedClaims: [],
            moderateIssues: [],
            minorImprovements: [],
            issues: [],
            persianIssues: [],
            seoIssues: [],
            genericityScore: 92,
            rubricScores: {
              scientificAccuracy: 92,
              practicalUsefulness: 90,
              originality: 90,
              completeness: 90,
              educationalClarity: 90,
              logicalStructure: 92,
              persianQuality: 92,
              seoQuality: 90,
            },
            summary: "عالی",
          };
        }
        return {
          data,
          raw: { text: JSON.stringify(data), finishReason: "STOP", promptTokens: 40, completionTokens: 80, totalTokens: 120, latencyMs: 8, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: makeResearchOverride(),
    });

    assert.equal(res.status, "completed");
    assert.equal(writingPrompts.length, 4);
    for (const p of writingPrompts) {
      // 300 * 1.3 = 390 words; Math.max(3, Math.round(300 / 85)) = 4 paragraphs
      assert.ok(p.sys.includes("390"), "System prompt must request 1.3x (390) words");
      assert.ok(p.sys.includes("حداقل 390 کلمه و حداقل 4 پاراگراف"), "System prompt must explicitly include word and paragraph minimums");
      assert.ok(p.usr.includes("حداقل 390 کلمه و حداقل 4 پاراگراف"), "User prompt must echo explicit word and paragraph minimums");
      assert.ok(p.usr.includes("80%=240"), "User prompt must state 80% acceptance threshold (240)");
    }
    assert.equal(expansionCalls, 0, "Sections >= 80% of targetWords (240+) must NOT trigger article_expansion");
  });

  it("2. Auto-expands short sections up to 2 passes with missing mustInclude/evidence; stops at 1 when >=80% and marks short after 2 failed passes", async () => {
    const submittedPayloads: any[] = [];
    const { db, env } = await setupPhase6Env(submittedPayloads);
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "short",
      enableImages: false,
    });

    // Section 0: target 400 (min 320) -> always stays < 320 across 2 expansion attempts -> marked acceptedShortAfterExpansions
    // Section 1: target 350 (min 280) -> pass 1 expansion reaches >= 290 -> stops after 1 expansion
    // Sections 2-3: target 450 (min 360) -> initial draft already >= 370 -> 0 expansions
    const sections = [
      { heading: "تشخیص و آزمون حیات پالپ", mustInclude: ["آزمون حرارتی سرد", "رادیوگرافی پری‌اپیکال"], requiredSpecifics: ["ثبت تاخیر پاسخ"], targetWordCount: 400, referenceIndices: [1] },
      { heading: "مواد بیوسرامیک و مقایسه سمان", mustInclude: ["زمان گیرش ۱۲ دقیقه بایودنتین"], targetWordCount: 350, referenceIndices: [1, 2] },
      { heading: "پروتکل کنترل عفونت حفره", mustInclude: ["رابردم"], targetWordCount: 450, referenceIndices: [2] },
      { heading: "ترمیم نهایی و پیگیری", mustInclude: ["پایش ۶ ماهه"], targetWordCount: 450, referenceIndices: [1] },
    ];

    const expansionCallsByHeading: Record<string, Array<{ userPrompt: string }>> = {};

    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        if (req.systemPrompt.includes("article_writing")) {
          const m = /Write section (\d+) of 4/.exec(req.systemPrompt);
          const idx = m ? Number(m[1]) - 1 : 0;
          const h = sections[idx].heading;
          const wordsWanted = idx === 0 ? 110 : idx === 1 ? 110 : 380;
          return {
            text: `## ${h}\n\n${makeRichPersianParagraphs(h, wordsWanted)}`,
            finishReason: idx === 0 ? "MAX_TOKENS" : "STOP",
            promptTokens: 50,
            completionTokens: 120,
            totalTokens: 170,
            latencyMs: 10,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        return { text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true };
      },
      generateStructuredOutput: async (_m, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("topic_planning")) {
          data = {
            candidates: [
              {
                title: "پروتکل بالینی پالپوتومی جزئی در مولر دائمی با بایودنتین",
                englishQuery: "partial pulpotomy biodentine permanent molar",
                subcategory: "اندودنتیکس",
                angle: "مدیریت بالینی گام‌به‌گام",
                educationalObjective: "ارائه پروتکل",
                searchIntent: "protocol",
                keywords: ["بایودنتین", "پالپوتومی", "مولر"],
              },
            ],
          };
        } else if (req.systemPrompt.includes("research_synthesis")) {
          data = { establishedFacts: ["بایودنتین موثر است."], uncertainties: [], clinicalConsiderations: ["رابردم"], educationalGaps: [] };
        } else if (req.systemPrompt.includes("article_outlining")) {
          data = {
            title: "پروتکل بالینی پالپوتومی جزئی در مولر دائمی با بایودنتین",
            learningObjectives: ["پالپوتومی جزئی"],
            sections,
            extraSections: [],
            includeTableOrChecklist: true,
            keyTakeaways: ["رابردم"],
          };
        } else if (req.systemPrompt.includes("article_expansion")) {
          const hm = /Section Heading: ([^\n]+)/.exec(req.userPrompt);
          const heading = hm ? hm[1].trim() : "unknown";
          if (!expansionCallsByHeading[heading]) expansionCallsByHeading[heading] = [];
          expansionCallsByHeading[heading].push({ userPrompt: req.userPrompt });
          const pass = expansionCallsByHeading[heading].length;
          if (heading === sections[0].heading) {
            // Pass 1 -> ~175 words, Pass 2 -> ~235 words (still < 320)
            data = {
              title: heading,
              blocks: [
                { id: `h2-exp-${pass}`, type: "heading", value: { text: heading, level: "h2" } },
                ...makeRichBlocksForJson(`${heading} بسط ${pass}`, pass === 1 ? 155 : 215),
              ],
            };
          } else {
            // Section 1 reaches >= 310 words on Pass 1 (>= 280)
            data = {
              title: heading,
              blocks: [
                { id: `h2-exp-${pass}`, type: "heading", value: { text: heading, level: "h2" } },
                ...makeRichBlocksForJson(`${heading} کامل`, 310),
              ],
            };
          }
        } else if (req.systemPrompt.includes("seo_optimization")) {
          data = {
            slug: "partial-pulpotomy-biodentine-protocol",
            summary: "پروتکل بالینی پالپوتومی جزئی با بایودنتین.",
            seoTitle: "پالپوتومی جزئی با بایودنتین",
            seoDescription: "راهنمای علمی گام‌به‌گام پالپوتومی جزئی با سمان بیوسرامیک.",
            seoKeywords: ["پالپوتومی", "بایودنتین"],
            tags: ["اندودنتیکس"],
          };
        } else if (req.systemPrompt.includes("faq_generation")) {
          data = { faqs: [{ question: "آیا بایودنتین تغییر رنگ می‌دهد؟", answer: "ریسک تغییر رنگ تاجی بسیار پایین است." }] };
        } else if (req.systemPrompt.includes("medical_evidence_review")) {
          data = {
            needsRevision: false,
            criticalFailures: [],
            unsupportedClaims: [],
            moderateIssues: [],
            minorImprovements: [],
            issues: [],
            persianIssues: [],
            seoIssues: [],
            genericityScore: 90,
            rubricScores: {
              scientificAccuracy: 90,
              practicalUsefulness: 90,
              originality: 88,
              completeness: 90,
              educationalClarity: 90,
              logicalStructure: 90,
              persianQuality: 92,
              seoQuality: 90,
            },
            summary: "تایید شد",
          };
        }
        return {
          data,
          raw: { text: JSON.stringify(data), finishReason: "STOP", promptTokens: 40, completionTokens: 100, totalTokens: 140, latencyMs: 10, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    // Note: in generateText above, returning MAX_TOKENS triggers truncation retry in orchestrator -> pass STOP cleanly in second attempt or pass STOP directly and let test verify normal expansion!
    // Wait: make generateText return STOP (not MAX_TOKENS) when maxOutputTokens > 3200 so retry succeeds cleanly!
    const adaptiveFactory = (): AIProviderAdapter => {
      const a = adapterFactory();
      const origGen = a.generateText;
      a.generateText = async (modelId, req) => {
        const out = await origGen(modelId, req);
        if (req.systemPrompt.includes("article_writing") && (req.maxOutputTokens || 0) > 3200) {
          out.finishReason = "STOP";
        }
        return out;
      };
      return a;
    };

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: adaptiveFactory,
      researchProviderOverride: makeResearchOverride(),
      sleepMs: async () => {},
    });

    assert.equal(res.status, "completed", `Expected completed, got ${res.status}: ${res.error}`);
    assert.equal(expansionCallsByHeading[sections[0].heading]?.length, 2, "Short section must stop strictly at 2 expansion passes");
    assert.equal(expansionCallsByHeading[sections[1].heading]?.length, 1, "Section reaching >=80% on pass 1 must stop at 1 expansion");
    assert.equal(expansionCallsByHeading[sections[2].heading], undefined, "Long section must not trigger expansion");

    const sec0ExpPrompt = expansionCallsByHeading[sections[0].heading][0].userPrompt;
    assert.ok(sec0ExpPrompt.includes("آزمون حرارتی سرد"), "Expansion prompt must include missing mustInclude details");
    assert.ok(sec0ExpPrompt.includes("ثبت تاخیر پاسخ"), "Expansion prompt must include missing requiredSpecifics");
    assert.ok(sec0ExpPrompt.includes("Section Evidence Table"), "Expansion prompt must include section evidence table");

    const shortEvent = await db
      .prepare("SELECT * FROM job_logs WHERE job_id = ? AND error_type = 'SECTION_ACCEPTED_SHORT_AFTER_EXPANSIONS'")
      .bind(jobId)
      .first<any>();
    assert.ok(shortEvent, "Must log SECTION_ACCEPTED_SHORT_AFTER_EXPANSIONS when still < 80% after 2 passes");

    const jobRow = await db.prepare("SELECT section_word_counts_json FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    const counts = JSON.parse(jobRow.section_word_counts_json || "[]") as any[];
    const sec0Report = counts.find((c) => c.heading === sections[0].heading);
    const sec1Report = counts.find((c) => c.heading === sections[1].heading);
    assert.ok(sec0Report);
    assert.equal(sec0Report.expansionCount, 2);
    assert.equal(sec0Report.acceptedShortAfterExpansions, true);
    assert.ok(sec1Report);
    assert.equal(sec1Report.expansionCount, 1);
    assert.equal(sec1Report.acceptedShortAfterExpansions, false);
  });

  it("3a. Appends reserve extraSections across continuation hops until total >= effectiveMinWords", async () => {
    const submittedPayloads: any[] = [];
    const { db, env } = await setupPhase6Env(submittedPayloads);
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "standard", // target 2000, min 1600
      enableImages: false,
    });

    const primarySections = [
      { heading: "بخش اصلی یکم تشخیص", mustInclude: ["تشخیص"], targetWordCount: 350, referenceIndices: [1] },
      { heading: "بخش اصلی دوم مواد", mustInclude: ["مواد"], targetWordCount: 350, referenceIndices: [1, 2] },
      { heading: "بخش اصلی سوم پروتکل", mustInclude: ["پروتکل"], targetWordCount: 350, referenceIndices: [2] },
    ];
    const reserveSections = [
      { heading: "بخش ذخیره یکم مدیریت عوارض", mustInclude: ["کنترل درد"], targetWordCount: 360, referenceIndices: [1] },
      { heading: "بخش ذخیره دوم مقایسه بالینی", mustInclude: ["مقایسه"], targetWordCount: 360, referenceIndices: [2] },
    ];

    // Pre-seed stages 1..4 so Stage 5 drafting runs with primary + extraSections directly across tight hops
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(JSON.stringify({ title: "مقایسه پوشش پالپ", englishQuery: "pulp capping", categoryName: "اندودنتیکس", subcategory: "پالپ", angle: "بالینی", educationalObjective: "آموزش", searchIntent: "guide", keywords: ["پالپ"] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ query: "pulp capping", references: makeVerifiedRefs(), sourcesQueried: ["PubMed"], sourcesUnavailable: [], hasConflictingEvidence: false, conflictSummary: "" }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(JSON.stringify({ establishedFacts: ["بایودنتین موثر است"], uncertainties: [], clinicalConsiderations: [], educationalGaps: [] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'outlining'")
      .bind(
        JSON.stringify({
          title: "مقایسه پوشش پالپ با بیوسرامیک‌ها",
          learningObjectives: ["پروتکل"],
          sections: primarySections,
          extraSections: reserveSections,
          includeTableOrChecklist: true,
          keyTakeaways: ["رابردم"],
        }),
        jobId
      )
      .run();

    const writtenCalls: string[] = [];
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        await new Promise((r) => setTimeout(r, 35));
        const resMatch = /Write reserve section (\d+) of (\d+)/.exec(req.systemPrompt);
        const priMatch = /Write section (\d+) of (\d+)/.exec(req.systemPrompt);
        if (resMatch) {
          const idx = Number(resMatch[1]) - 1;
          const h = reserveSections[idx].heading;
          writtenCalls.push(`reserve:${h}`);
          return {
            text: `## ${h}\n\n${makeRichPersianParagraphs(h, 390)}`,
            finishReason: "STOP",
            promptTokens: 50,
            completionTokens: 150,
            totalTokens: 200,
            latencyMs: 35,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        const idx = priMatch ? Number(priMatch[1]) - 1 : 0;
        const h = primarySections[idx].heading;
        writtenCalls.push(`primary:${h}`);
        // ~350 words each -> 3 * 350 = ~1050 words (< 1600 standard min!)
        return {
          text: `## ${h}\n\n${makeRichPersianParagraphs(h, 330)}`,
          finishReason: "STOP",
          promptTokens: 50,
          completionTokens: 150,
          totalTokens: 200,
          latencyMs: 35,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (_m, req) => {
        if (req.systemPrompt.includes("seo_optimization")) {
          return {
            data: { slug: "pulp-capping-reserves", summary: "مقایسه پوشش پالپ.", seoTitle: "پوشش پالپ", seoDescription: "راهنمای علمی پوشش پالپ با بیوسرامیک." } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        if (req.systemPrompt.includes("faq_generation")) {
          return {
            data: { faqs: [{ question: "نکته مهم هموستاز چیست؟", answer: "توقف خونریزی طی ۴ دقیقه حیاتی است." }] } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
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
            genericityScore: 92,
            rubricScores: { scientificAccuracy: 92, practicalUsefulness: 90, originality: 90, completeness: 90, educationalClarity: 90, logicalStructure: 92, persianQuality: 92, seoQuality: 90 },
            summary: "عالی",
          } as any,
          raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    // Hop 1 yields mid-drafting with tight budget; remaining hops resume seamlessly including reserve sections
    let hopResult = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      maxInvocationDurationMs: 50,
      triggerSource: "direct",
    });
    let safety = 0;
    while (hopResult.status === "queued" && safety < 15) {
      safety++;
      hopResult = await runArticleJobPipeline({
        env,
        jobId,
        adapterFactory,
        maxInvocationDurationMs: safety >= 4 ? 10_000 : 50,
        triggerSource: "queue_consumer",
      });
    }

    assert.equal(hopResult.status, "completed", `Expected completed after reserve sections, got ${hopResult.status}: ${hopResult.error}`);
    assert.ok(writtenCalls.some((c) => c.startsWith("reserve:")), "Must draft reserve sections when primary sections fall below effectiveMinWords");
    assert.equal(submittedPayloads.length, 1);

    const jobRow = await db.prepare("SELECT word_count, section_word_counts_json FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.ok(Number(jobRow.word_count) >= 1600, `Expected word_count >= 1600 after reserves, got ${jobRow.word_count}`);
    const counts = JSON.parse(jobRow.section_word_counts_json || "[]") as any[];
    assert.ok(counts.some((c) => c.isReserveSection === true), "section_word_counts_json must mark reserve sections with isReserveSection: true");
  });

  it("3b. Transitions to status = 'needs_review' (NOT failed/submitted) when reserves are exhausted and ONLY length remains short", async () => {
    const submittedPayloads: any[] = [];
    const { db, env } = await setupPhase6Env(submittedPayloads);
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "standard", // min 1600
      enableImages: false,
    });

    // 4 primary sections (~160 words each -> ~640 words) + 1 reserve (~160 words) -> total ~800 < 1600 even after reserves & expansion!
    const primarySections = [
      { heading: "بخش اول تشخیص", targetWordCount: 160, referenceIndices: [1] },
      { heading: "بخش دوم مواد", targetWordCount: 160, referenceIndices: [1, 2] },
      { heading: "بخش سوم تکنیک", targetWordCount: 160, referenceIndices: [2] },
      { heading: "بخش چهارم پیگیری", targetWordCount: 160, referenceIndices: [1] },
    ];
    const reserveSections = [
      { heading: "بخش ذخیره تکمیلی", targetWordCount: 160, referenceIndices: [1] },
    ];

    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(JSON.stringify({ title: "تست کوتاه ماندن مقاله بعد از ذخیره", englishQuery: "short test", categoryName: "اندودنتیکس", subcategory: "پالپ", angle: "بالینی", educationalObjective: "آموزش", searchIntent: "guide", keywords: ["پالپ"] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ query: "short test", references: makeVerifiedRefs(), sourcesQueried: ["PubMed"], sourcesUnavailable: [], hasConflictingEvidence: false, conflictSummary: "" }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(JSON.stringify({ establishedFacts: ["یافته معتبر"], uncertainties: [], clinicalConsiderations: [], educationalGaps: [] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'outlining'")
      .bind(
        JSON.stringify({
          title: "مقاله با کمبود طول خالص",
          learningObjectives: ["آموزش"],
          sections: primarySections,
          extraSections: reserveSections,
          includeTableOrChecklist: true,
          keyTakeaways: ["رابردم"],
        }),
        jobId
      )
      .run();

    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        const resMatch = /Write reserve section (\d+)/.exec(req.systemPrompt);
        const priMatch = /Write section (\d+)/.exec(req.systemPrompt);
        const heading = resMatch
          ? reserveSections[Number(resMatch[1]) - 1].heading
          : primarySections[priMatch ? Number(priMatch[1]) - 1 : 0].heading;
        // Write >= 160 words (>= 80% of 160 AND >= 110 minWordsPerH2 so sections aren't thin/short, only total < 1600)
        return {
          text: `## ${heading}\n\n${makeRichPersianParagraphs(heading, 175)}`,
          finishReason: "STOP",
          promptTokens: 40,
          completionTokens: 120,
          totalTokens: 160,
          latencyMs: 5,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (_m, req) => {
        if (req.systemPrompt.includes("seo_optimization")) {
          return {
            data: { slug: "pure-length-shortfall", summary: "خلاصه کوتاه بالینی.", seoTitle: "راهنمای بالینی", seoDescription: "راهنمای بالینی مبتنی بر شواهد." } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        if (req.systemPrompt.includes("faq_generation")) {
          return {
            data: { faqs: [{ question: "چند دقیقه هموستاز لازم است؟", answer: "زیر ۴ دقیقه." }] } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        if (req.systemPrompt.includes("article_expansion")) {
          const hm = /Section Heading: ([^\n]+)/.exec(req.userPrompt);
          const heading = hm ? hm[1].trim() : primarySections[0].heading;
          // Return same size so total stays < 1600 even after Stage 10 recovery attempts
          return {
            data: {
              title: heading,
              blocks: [
                { id: "h2-stay", type: "heading", value: { text: heading, level: "h2" } },
                ...makeRichBlocksForJson(heading, 150),
              ],
            } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 20, totalTokens: 30, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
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
            genericityScore: 90,
            rubricScores: { scientificAccuracy: 90, practicalUsefulness: 88, originality: 88, completeness: 85, educationalClarity: 90, logicalStructure: 90, persianQuality: 92, seoQuality: 90 },
            summary: "محتوا دقیق است ولی کوتاه",
          } as any,
          raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      sleepMs: async () => {},
    });

    assert.equal(res.status, "needs_review", `Expected status 'needs_review', got ${res.status}: ${res.error}`);
    assert.equal(submittedPayloads.length, 0, "Must NEVER submit short article to Dentalfy when placed in needs_review");

    const row = await db
      .prepare("SELECT status, last_error_code, needs_review_reason, needs_review_at FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<any>();
    assert.equal(row.status, "needs_review");
    assert.equal(row.last_error_code, "LENGTH_SHORTFALL_NEEDS_REVIEW");
    assert.ok(row.needs_review_reason && row.needs_review_reason.includes("1600"));
    assert.ok(row.needs_review_at);
  });

  it("4. Stage 1 requests 5 candidates, scores all with specificity + dedupe, logs rejected ones, and selects the top-scoring survivor", async () => {
    const submittedPayloads: any[] = [];
    const { db, env } = await setupPhase6Env(submittedPayloads);

    // Seed an existing indexed post so Candidate 2 is caught as a duplicate
    await db
      .prepare(
        `INSERT INTO article_index (post_id, title, slug, normalized_title, category, status, summary, tags_json, headings_json, is_ai_generated)
         VALUES ('existing-1', 'پوشش مستقیم پالپ با بایودنتین در دندان‌های مولر شیری', 'biodentine-primary-molar-pulp-capping', 'پوشش مستقیم پالپ با بایودنتین در دندانهای مولر شیری', 'اندودنتیکس', 'published', 'مرور بالینی پوشش مستقیم پالپ در مولر شیری', '["اندودنتیکس","بایودنتین","پالپ"]', '["مقدمه","پروتکل"]', 0)`
      )
      .run();

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "short",
      enableImages: false,
    });

    let topicPlanningCalls = 0;
    const chosenWinnerTitle = "مقایسه پروتکل بالینی قالب‌گیری دیجیتال ایمپلنت و کنترل رطوبت در ناحیه زیبایی ماگزیلا";

    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        const m = /Write section (\d+) of 3/.exec(req.systemPrompt);
        const h = m ? `بخش ${m[1]}` : "بخش اصلی";
        return {
          text: `## ${h}\n\n${makeRichPersianParagraphs(h, 360)}`,
          finishReason: "STOP",
          promptTokens: 30,
          completionTokens: 100,
          totalTokens: 130,
          latencyMs: 5,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (_m, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("topic_planning")) {
          topicPlanningCalls++;
          data = {
            candidates: [
              // 1. Generic cliché -> rejected by scoreTopicSpecificity
              {
                title: "بایودنتین چیست و چه کاربردی دارد؟",
                englishQuery: "what is biodentine",
                subcategory: "اندودنتیکس",
                angle: "معرفی",
                educationalObjective: "آشنایی",
                searchIntent: "info",
                keywords: ["بایودنتین"],
              },
              // 2. Duplicate of article_index post -> rejected by evaluateDuplicateContent
              {
                title: "پوشش مستقیم پالپ با بایودنتین در دندان‌های مولر شیری",
                englishQuery: "biodentine direct pulp capping primary molars",
                subcategory: "اندودنتیکس",
                angle: "پروتکل بالینی",
                educationalObjective: "آموزش",
                searchIntent: "protocol",
                keywords: ["بایودنتین", "پالپ", "مولر شیری"],
              },
              // 3. Passing, moderate specificity (score 72)
              {
                title: "آماده‌سازی حفره کلاس دو برای ترمیم آمالگام خلفی",
                englishQuery: "amalgam cavity preparation posterior",
                subcategory: "ترمیمی",
                angle: "تکنیک دیواره",
                educationalObjective: "مرور تکنیک",
                searchIntent: "guide",
                keywords: ["حفره"],
              },
              // 4. Highest combined score (100 specificity, 0 duplicate overlap)
              {
                title: chosenWinnerTitle,
                englishQuery: "digital implant impression moisture control anterior maxilla",
                subcategory: "ایمپلنت",
                angle: "مقایسه اسکنر و مدیریت خونریزی لثه‌ای در کیس‌های دشوار",
                educationalObjective: "انتخاب پروتکل",
                searchIntent: "clinical comparison",
                keywords: ["ایمپلنت", "قالب‌گیری دیجیتال", "ماگزیلا", "خونریزی"],
              },
              // 5. Passing, lower specificity (score 60)
              {
                title: "اصول انتخاب نخ بخیه در جراحی‌های لثه",
                englishQuery: "suture selection periodontal surgery",
                subcategory: "پریودنتیکس",
                angle: "انواع نخ",
                educationalObjective: "انتخاب نخ",
                searchIntent: "guide",
                keywords: ["بخیه"],
              },
            ],
          };
        } else if (req.systemPrompt.includes("research_synthesis")) {
          data = { establishedFacts: ["مقایسه بایودنتین و MTA"], uncertainties: [], clinicalConsiderations: ["رابردم"], educationalGaps: [] };
        } else if (req.systemPrompt.includes("article_outlining")) {
          data = {
            title: chosenWinnerTitle,
            learningObjectives: ["مقایسه مواد"],
            sections: [
              { heading: "بخش ۱", targetWordCount: 340, referenceIndices: [1] },
              { heading: "بخش ۲", targetWordCount: 340, referenceIndices: [2] },
              { heading: "بخش ۳", targetWordCount: 340, referenceIndices: [1] },
            ],
            extraSections: [],
            includeTableOrChecklist: true,
            keyTakeaways: ["رابردم"],
          };
        } else if (req.systemPrompt.includes("seo_optimization")) {
          data = { slug: "mta-vs-biodentine-pulp-capping", summary: "مقایسه بالینی MTA و بایودنتین.", seoTitle: "مقایسه MTA و بایودنتین", seoDescription: "مقایسه پروتکل بالینی پوشش مستقیم پالپ." };
        } else if (req.systemPrompt.includes("faq_generation")) {
          data = { faqs: [{ question: "تفاوت اصلی تغییر رنگ چیست؟", answer: "بایودنتین تغییر رنگ کمتری ایجاد می‌کند." }] };
        } else {
          data = {
            needsRevision: false,
            criticalFailures: [],
            unsupportedClaims: [],
            moderateIssues: [],
            minorImprovements: [],
            issues: [],
            persianIssues: [],
            seoIssues: [],
            genericityScore: 92,
            rubricScores: { scientificAccuracy: 92, practicalUsefulness: 90, originality: 92, completeness: 90, educationalClarity: 90, logicalStructure: 92, persianQuality: 92, seoQuality: 90 },
            summary: "عالی",
          };
        }
        return {
          data,
          raw: { text: JSON.stringify(data), finishReason: "STOP", promptTokens: 20, completionTokens: 60, totalTokens: 80, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: {
        providers: {
          pubmed: async () => [
            {
              title: "Digital Implant Impression and Moisture Control in Anterior Maxilla",
              authors: "Moradi S et al.",
              journal: "Int J Oral Maxillofac Implants",
              year: "2025",
              doi: "10.11607/jomi.2025.091",
              pmid: "39400123",
              url: "https://pubmed.ncbi.nlm.nih.gov/39400123/",
              sourceProvider: "pubmed",
              studyType: "Randomized Controlled Trial",
              evidenceRank: 95,
              verified: true,
              abstractSnippet: "Digital intraoral scanning for anterior maxilla implants requires gingival moisture control.",
            },
            ...makeVerifiedRefs(),
          ],
          europePmc: async () => [
            {
              title: "Accuracy of Digital Implant Impression Under Bleeding and Moisture Control in Anterior Maxilla",
              authors: "Hosseini F et al.",
              journal: "Clin Oral Implants Res",
              year: "2024",
              doi: "10.1111/clr.14210",
              pmid: "39200456",
              url: "https://pubmed.ncbi.nlm.nih.gov/39200456/",
              sourceProvider: "europe_pmc",
              studyType: "Systematic Review",
              evidenceRank: 92,
              verified: true,
              abstractSnippet: "Hemostatic retraction improves digital implant impression accuracy in anterior maxilla.",
            },
          ],
          crossref: async () => [],
          openalex: async () => [],
        },
      },
    });

    assert.equal(res.status, "completed");
    assert.equal(topicPlanningCalls, 1, "All 5 candidates must be scored in 1 Stage 1 call without extra loops");

    const topicStep = await db.prepare("SELECT output_json FROM job_steps WHERE job_id = ? AND step_name = 'topic_selection'").bind(jobId).first<any>();
    const selectedTopic = JSON.parse(topicStep.output_json);
    assert.equal(selectedTopic.title, chosenWinnerTitle, "Highest combined-score non-generic non-duplicate candidate must win");

    const rejectedRows = await db.prepare("SELECT title, status, rejection_reason FROM topic_candidates WHERE status = 'rejected'").all<any>();
    const rejectedTitles = (rejectedRows.results || []).map((r) => r.title);
    assert.ok(rejectedTitles.includes("بایودنتین چیست و چه کاربردی دارد؟"), "Generic candidate must be recorded as rejected");
    assert.ok(rejectedTitles.includes("پوشش مستقیم پالپ با بایودنتین در دندان‌های مولر شیری"), "Duplicate candidate must be recorded as rejected");

    const scoreLog = await db
      .prepare("SELECT message FROM job_logs WHERE job_id = ? AND category = 'topic_selection' AND message LIKE 'Scored 5 topic candidates%'")
      .bind(jobId)
      .first<any>();
    assert.ok(scoreLog, "Stage 1 must log summary of scoring all 5 candidates");
  });

  it("5. Excludes models < 70% long-output benchmark from Rank 1 on article_drafting & article_expansion while returning ratio", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
    await ensureAutomationSeedData(db);

    const enc1 = await encryptSecret("sk-short-model-secret-123456", MASTER_KEY);
    const enc2 = await encryptSecret("sk-long-model-secret-123456", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p-fast', 'groq', 'Fast Short Provider', 'openai_compatible', 'https://api.example.com/v1', 'free_tier', ?, ?, 1),
                ('p-long', 'google-gemini', 'Long Gemini Provider', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc1.ciphertext, enc1.iv, enc2.ciphertext, enc2.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled, supports_json, supports_text_output, context_window)
         VALUES ('m-short', 'p-fast', 'fast-writer-short', 'Fast Writer Short', 1, 1, 1, 1, 128000),
                ('m-long', 'p-long', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1, 1, 1, 1, 128000)`
      )
      .run();

    await db
      .prepare(
        `INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, quota_state, health_score, avg_latency_ms, audit_classification, is_archived, is_deprecated)
         VALUES ('p-fast', 'fast-writer-short', 'healthy', 'closed', 'AVAILABLE', 99, 250, 'HEALTHY', 0, 0),
                ('p-long', 'gemini-2.5-pro', 'healthy', 'closed', 'AVAILABLE', 92, 1800, 'HEALTHY', 0, 0)`
      )
      .run();

    // Cached benchmarks: fast-writer-short wrote 350/600 (58% < 70%), gemini-2.5-pro wrote 510/600 (85% >= 70%)
    const futureExp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO model_benchmarks (
           provider_id, model_id, persian_ratio, persian_sample_words, persian_passed,
           long_output_ok, long_output_words, long_output_max_words, long_output_max_tokens,
           long_output_json_valid, benchmark_status, error_summary, benchmarked_at, expires_at
         ) VALUES
           ('p-fast', 'fast-writer-short', 0.94, 100, 1, 0, 350, 350, 800, 1, 'PARTIAL', 'Short output', ?, ?),
           ('p-long', 'gemini-2.5-pro', 0.96, 120, 1, 1, 510, 510, 1200, 1, 'PASSED', '', ?, ?)`
      )
      .bind(nowIso, futureExp, nowIso, futureExp)
      .run();

    const env: WorkerEnv = { DB: db, ENCRYPTION_MASTER_KEY: MASTER_KEY };
    const report = await analyzeAutoModelAssignments(db, { env, runBenchmarks: false });

    const drafting = report.tasks.find((t) => t.taskKey === "article_drafting");
    const expansion = report.tasks.find((t) => t.taskKey === "article_expansion");
    const seo = report.tasks.find((t) => t.taskKey === "seo_optimization");
    assert.ok(drafting && expansion && seo);

    assert.equal(drafting.recommended[0].modelId, "gemini-2.5-pro", "Model < 70% must NEVER be Rank 1 for article_drafting");
    assert.equal(drafting.recommended[0].longOutputLengthRatio, 0.85);
    assert.ok(
      !drafting.recommended.some((r) => r.modelId === "fast-writer-short"),
      "Model < 80% long-output length ratio must be blocked even from fallback on article_drafting"
    );
    assert.ok(
      drafting.skippedSample.some(
        (s) =>
          (s.reasonCode === "BENCHMARK_LENGTH_BELOW_70_PERCENT" || s.reasonCode === "BENCHMARK_LENGTH_BELOW_80_PERCENT") &&
          s.modelId === "fast-writer-short"
      )
    );

    assert.equal(expansion.recommended[0].modelId, "gemini-2.5-pro", "Model < 70% must NEVER be Rank 1 for article_expansion");
    // Fast utility task should still allow fast-writer-short
    assert.equal(seo.recommended[0].modelId, "fast-writer-short");

    // When ALL models fail >= 80% / >= 70% length benchmark, Rank 1 & preferred_model_id must be withheld (NULL)
    await db
      .prepare("UPDATE model_benchmarks SET long_output_words = 300, long_output_ok = 0, benchmark_status = 'PARTIAL' WHERE provider_id = 'p-long'")
      .run();

    const applied = await applyAutoModelAssignments(db, { env, runBenchmarks: false });
    const draftAfterAllShort = applied.analysis.tasks.find((t) => t.taskKey === "article_drafting");
    assert.ok(draftAfterAllShort);
    assert.ok(
      draftAfterAllShort.recommended.length === 0 ||
        draftAfterAllShort.recommended.every((r) => r.rank >= 2 && r.preferenceMode === "fallback")
    );

    const cfgRow = await db
      .prepare("SELECT preferred_provider_id, preferred_model_id FROM ai_task_configs WHERE task_key = 'article_drafting'")
      .first<any>();
    assert.equal(cfgRow.preferred_provider_id, null);
    assert.equal(cfgRow.preferred_model_id, null);
  });

  it("6. Quick Writer Test endpoint tests candidates sequentially with 80% threshold & GET /jobs/:id returns enriched sectionWordCounts", async () => {
    const submittedPayloads: any[] = [];
    const { db, env } = await setupPhase6Env(submittedPayloads);

    // Seed second candidate on a second provider so candidateIndex 0 -> 1 failover test works cleanly
    const enc2 = await encryptSecret("sk-phase6-second-key-1234567890", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('prov-2', 'groq', 'Groq Backup', 'openai_compatible', 'https://api.example.com/v1', 'free_tier', ?, ?, 1)`
      )
      .bind(enc2.ciphertext, enc2.iv)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled, supports_json, supports_text_output, context_window)
         VALUES ('pm-2', 'prov-2', 'llama-3.3-70b', 'Llama 3.3 70B', 1, 1, 1, 1, 65536)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, quota_state, health_score, audit_classification, is_archived, is_deprecated)
         VALUES ('prov-2', 'llama-3.3-70b', 'healthy', 'closed', 'AVAILABLE', 90, 'HEALTHY', 0, 0)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
         VALUES ('rt-draft-2', 'article_drafting', 'prov-2', 'llama-3.3-70b', 2, 1)`
      )
      .run();

    const { sessionToken } = await createBotSession(db, "bot-admin-1");

    const quickAdapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (modelId) => {
        if (modelId === "gemini-2.5-flash") {
          // Candidate 0 returns ~105 words (< 280 -> meetsThreshold80: false)
          return {
            text: makeRichPersianParagraphs("تست کوتاه اول", 95),
            finishReason: "MAX_TOKENS",
            promptTokens: 30,
            completionTokens: 90,
            totalTokens: 120,
            latencyMs: 14,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        // Candidate 1 returns ~330 words (>= 280 -> meetsThreshold80: true)
        return {
          text: makeRichPersianParagraphs("تست کامل دوم", 315),
          finishReason: "STOP",
          promptTokens: 35,
          completionTokens: 290,
          totalTokens: 325,
          latencyMs: 18,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async () => ({
        data: {} as any,
        raw: { text: "{}", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
      }),
    });

    // Quick Writer Test candidate 0 (short)
    const res0 = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/ai/quick-writer-test", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ candidateIndex: 0 }),
      }),
      env,
      { adapterFactory: quickAdapterFactory }
    );
    assert.equal(res0.status, 200);
    const body0 = (await res0.json()) as any;
    assert.equal(body0.success, true);
    assert.equal(body0.modelId, "gemini-2.5-flash");
    assert.equal(body0.requestedWords, 350);
    assert.equal(body0.minAcceptableWords, 280);
    assert.ok(body0.generatedWords < 280);
    assert.equal(body0.meetsThreshold80, false);
    assert.equal(body0.hasNextCandidate, true);
    assert.equal(body0.finishReason, "MAX_TOKENS");
    assert.ok(body0.durationMs >= 1);
    assert.ok(body0.outputText.length > 20);

    // Quick Writer Test candidate 1 (passes 80% threshold)
    const res1 = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/ai/quick-writer-test", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ candidateIndex: 1 }),
      }),
      env,
      { adapterFactory: quickAdapterFactory }
    );
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as any;
    assert.equal(body1.success, true);
    assert.equal(body1.modelId, "llama-3.3-70b");
    assert.ok(body1.generatedWords >= 280);
    assert.equal(body1.meetsThreshold80, true);
    assert.equal(body1.finishReason, "STOP");
    assert.equal(body1.candidateIndex, 1);

    // Also verify GET /api/v1/jobs/:id exposes enriched sectionWordCounts from a job record
    const reportJobId = await createArticleJob(db, { triggerType: "manual", categoryName: "اندودنتیکس", contentDepth: "short" });
    const enrichedReports = [
      {
        heading: "بخش گزارش اول",
        targetWords: 320,
        wordCount: 340,
        minRecommendedWords: Math.round(320 * MIN_WORD_COUNT_RATIO),
        isThin: false,
        writerModel: "Google Gemini/gemini-2.5-flash",
        expansionCount: 1,
        finishReason: "STOP",
        acceptedShortAfterExpansions: false,
        isReserveSection: false,
      },
      {
        heading: "بخش ذخیره گزارش",
        targetWords: 280,
        wordCount: 210,
        minRecommendedWords: Math.round(280 * MIN_WORD_COUNT_RATIO),
        isThin: true,
        writerModel: "Groq Backup/llama-3.3-70b",
        expansionCount: 2,
        finishReason: "MAX_TOKENS",
        acceptedShortAfterExpansions: true,
        isReserveSection: true,
      },
    ];
    await db
      .prepare("UPDATE article_jobs SET section_word_counts_json = ? WHERE id = ?")
      .bind(JSON.stringify(enrichedReports), reportJobId)
      .run();

    const jobDetailRes = await handleWorkerRequest(
      new Request(`https://worker.local/api/v1/jobs/${reportJobId}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    assert.equal(jobDetailRes.status, 200);
    const detailData = (await jobDetailRes.json()) as any;
    assert.equal(detailData.job.sectionWordCounts.length, 2);
    assert.equal(detailData.job.sectionWordCounts[0].writerModel, "Google Gemini/gemini-2.5-flash");
    assert.equal(detailData.job.sectionWordCounts[0].expansionCount, 1);
    assert.equal(detailData.job.sectionWordCounts[0].finishReason, "STOP");
    assert.equal(detailData.job.sectionWordCounts[1].acceptedShortAfterExpansions, true);
    assert.equal(detailData.job.sectionWordCounts[1].isReserveSection, true);
  });
});
