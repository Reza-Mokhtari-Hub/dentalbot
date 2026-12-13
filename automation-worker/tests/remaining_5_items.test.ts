import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { applyAutoModelAssignments, upsertTaskModelPreference } from "../src/ai/autoAssign.ts";
import { parseDbUtc } from "../src/ai/health.ts";
import {
  evaluateStoredTaskPlansHealth,
  PLAN_REVIEW_CONSECUTIVE_FAILURES_THRESHOLD,
  runScheduledAiMaintenance,
} from "../src/ai/maintenance.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import { runModelHealthTest } from "../src/ai/testing.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { markdownToDentalfyBlocks } from "../src/dentalfy/content.ts";
import {
  DEFAULT_MIN_WORD_COUNT_DEEP,
  DEFAULT_MIN_WORD_COUNT_STANDARD,
  DEPTH_PROFILES,
  MIN_WORD_COUNT_RATIO,
} from "../src/editorial/quality.ts";
import {
  computeMaxContinuationHops,
  createArticleJob,
  MAX_CONTINUATION_HOPS,
  resolveTargetAndMinWords,
  runArticleJobPipeline,
} from "../src/jobs/pipeline.ts";
import {
  AI_GENERATED_IMAGE_CAPTION,
  acquireAndUploadFeaturedImage,
  DEFAULT_MAX_WORKERS_AI_IMAGES_PER_DAY,
  resolveSingleInlineImageSlot,
} from "../src/media/featuredImage.ts";
import { classifyHttpError, ProviderApiError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import { executeWithFailover, type AdapterFactory } from "../src/providers/router.ts";
import { generateWeeklyReport } from "../src/reporting/weekly.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { createBotSession } from "../src/security/auth.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { DentalfyBlock, VerifiedReference, WorkerEnv } from "../src/types.ts";

const MASTER_KEY = "remaining-5-items-test-master-key-32b!";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function loadAllMigrations(): Array<{ name: string; sql: string }> {
  const dir = new URL("../migrations/", import.meta.url).pathname;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({
      name,
      sql: fs.readFileSync(path.join(dir, name), "utf8"),
    }));
}

function loadAllMigrationsSql(): string {
  return loadAllMigrations()
    .map((m) => m.sql)
    .join("\n");
}

function makeMinimalValidPng(width = 1024, height = 768, uniqueSeed = 1): Uint8Array {
  const bytes = new Uint8Array(640);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  view.setUint32(32, uniqueSeed, false);
  bytes[24] = 8;
  bytes[25] = 2;
  bytes.set([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82], bytes.length - 12);
  return bytes;
}

function makeRichPersianSectionMarkdown(
  heading: string,
  repeatParagraphs = 9,
  sectionIndex = 0,
  includeImageSlot = false
): string {
  const clinicalSubtopics = [
    "تشخیص حیات پالپ و آزمون حرارتی",
    "تفسیر رادیوگرافی پری‌اپیکال دیجیتال",
    "ایزولاسیون رابردم و آب‌بندی سریکال",
    "برداشت انتخابی عاج پوسیده",
    "شستشو و ضدعفونی حفره با هیپوکلریت",
    "پوشش بیوسرامیک با تری‌کلسیم سیلیکات",
    "اچینگ انتخابی مینای محیطی",
    "ادهزیو یونیورسال و کنترل حلال",
    "لایه‌گذاری کامپوزیت بالک‌فیل",
    "تنظیم اکلوژن و پالیشینگ نهایی",
    "پایش کلینیکی و رادیوگرافیک دوره‌ای",
  ];
  const bioMaterials = [
    "بایودنتین با زمان گیرش ۱۲ دقیقه",
    "سمان MTA سفید عاری از تغییر رنگ",
    "گلاس آینومر تقویت‌شده با رزین",
    "رزین کامپوزیت نانوهایبرید کم‌انقباض",
    "محلول کلرهگزیدین ۲ درصد و EDTA",
    "چسب سلف‌اچ ۱۰-MDP",
    "خمیر آب‌بند بدون لاتکس",
    "کلسیم هیدروکساید با pH قلیایی",
    "سیلر بیوسرامیک آماده مصرف",
    "دیسک پرداخت اکسید آلومینیوم",
    "نوار ماتریس سکشنال آناتومیک",
  ];
  const parameters = [
    "ضخامت ۲.۲ میلی‌متری لایه محافظ",
    "هموستاز کامل طی ۴ دقیقه",
    "شدت نور ۱۱۲۰ میلی‌وات بر سانتی‌مترمربع",
    "تست الکتریکی با آستانه ۳۸ میکرواهم",
    "ایزولاسیون ۳۰ ثانیه‌ای بدون نشت بزاق",
    "تراش محافظه‌کارانه دیواره آگزیال ۱.۸ میلی‌متری",
    "کنترل ریزنشت با بزرگنمایی ۴ برابر لوپ",
    "ارزیابی مارجین با سوند نوک‌تیز ۰.۲ میلی‌متری",
    "بررسی تماس اکلوزال با کاغذ ۴۰ میکرونی",
    "بازبینی عکس بایت‌وینگ دیجیتال ۱۲ ماهه",
    "کنترل C-Factor حفره در دیواره باکال",
  ];
  const teethRegions = [
    "مولر اول فک پایین",
    "مولر دوم ماگزیلا",
    "پرمولر اول فک بالا",
    "پرمولر دوم ماندیبول",
    "دندان‌های قدامی ماگزیلا",
    "شاخک مزیوباکال",
    "ناحیه فورکیشن ریشه",
    "دیواره دیستال کلاس دو",
    "سقف اتاق پالپ",
    "طوق سمنتوم-مینا",
    "لبه اینسایزال ترمیمی",
  ];

  const paras: string[] = [`## ${heading}`, ""];
  for (let i = 0; i < repeatParagraphs; i++) {
    const sIdx = (sectionIndex * 11 + i) % clinicalSubtopics.length;
    const mIdx = (sectionIndex * 7 + i * 3) % bioMaterials.length;
    const pIdx = (sectionIndex * 5 + i * 2) % parameters.length;
    const tIdx = (sectionIndex * 3 + i * 5) % teethRegions.length;
    const subtopic = clinicalSubtopics[sIdx];
    const mat = bioMaterials[mIdx];
    const param = parameters[pIdx];
    const region = teethRegions[tIdx];
    const refTag = (sectionIndex + i) % 2 === 0 ? "[1]" : "[2]";

    paras.push(
      `در بخش شماره ${(sectionIndex + 1).toLocaleString("fa-IR")} (${heading}) پیرامون «${subtopic}» روی ${region}، کارآزمایی‌های بالینی نشان داده‌اند که بهره‌گیری هم‌زمان از ${mat} همراه با رعایت ${param} پایداری بافت پالپ و تطابق لبه‌ای ترمیم را به‌طور چشمگیری افزایش می‌دهد ${refTag}. از منظر تکنیکی، مستندسازی دقیق وضعیت ${region} پیش از آغاز کار در گام ${(i + 1).toLocaleString("fa-IR")} موجب پیشگیری از حساسیت حرارتی پس از درمان و بهبود پیش‌آگهی درازمدت بیمار می‌گردد ${refTag}.`,
      ""
    );
    if (includeImageSlot && i === 1) {
      paras.push(
        `[IMAGE_SLOT: query="endodontic molar bioceramic restoration step ${sectionIndex + 1}" alt="نمای بالینی ${heading}" caption="نمای بالینی مراحل اجرایی در ${heading}"]`,
        ""
      );
    }
  }
  paras.push(
    `- معیار پایش ۱ در ${heading}: کنترل رطوبت ${teethRegions[sectionIndex % teethRegions.length]}، هموستاز زیر ۵ دقیقه و ثبت پاسخ پالپی`,
    `- معیار پایش ۲ در ${heading}: بررسی دقیق مارجین و اکلوژن با کاغذ آرتیکولاسیون ۴۰ میکرونی پس از کاربرد ${bioMaterials[sectionIndex % bioMaterials.length]}`,
    ""
  );
  return paras.join("\n");
}

function makeTestRefs(): VerifiedReference[] {
  return [
    {
      title: "Calcium Silicate Cements in Vital Pulp Therapy: A Two-Year Randomized Trial",
      authors: "Ahmadi R et al.",
      journal: "J Endod",
      year: "2025",
      doi: "10.1016/j.joen.2025.03.009",
      pmid: "39222111",
      url: "https://pubmed.ncbi.nlm.nih.gov/39222111/",
      sourceProvider: "pubmed",
      studyType: "Randomized Controlled Trial",
      evidenceRank: 95,
      verified: true,
      abstractSnippet: "At 24 months calcium silicate cements achieved 94.1% vital pulp preservation.",
    },
    {
      title: "Selective Enamel Etching and Universal Adhesive Longevity in Posterior Restorations",
      authors: "Karimi M et al.",
      journal: "Oper Dent",
      year: "2024",
      doi: "10.2341/24-088",
      pmid: "39011222",
      url: "https://pubmed.ncbi.nlm.nih.gov/39011222/",
      sourceProvider: "pubmed",
      studyType: "Systematic Review",
      evidenceRank: 93,
      verified: true,
      abstractSnippet: "Selective enamel etching improved 5-year marginal adaptation over self-etch alone.",
    },
  ];
}

async function setupSeededEnvWithProviders(
  providers: Array<{ id: string; slug: string; protocol: "gemini" | "openai_compatible"; modelId: string; apiKey?: string }>
) {
  const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
  await ensureAutomationSeedData(db);
  await db
    .prepare("UPDATE automation_settings SET quality_threshold = 70, fail_closed_on_index_error = 0 WHERE id = 'default'")
    .run();

  for (const p of providers) {
    const enc = await encryptSecret(p.apiKey || `key-${p.id}-secret-123`, MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES (?, ?, ?, ?, 'https://api.example.com/v1', 'free_tier', ?, ?, 1)`
      )
      .bind(p.id, p.slug, `Provider ${p.id}`, p.protocol, enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled, supports_json, context_window)
         VALUES (?, ?, ?, ?, 1, 1, 1, 65536)`
      )
      .bind(`pm-${p.id}-${p.modelId}`, p.id, p.modelId, p.modelId)
      .run();

    await db
      .prepare(
        `INSERT INTO model_health (provider_id, model_id, health_status, circuit_state, quota_state, health_score, audit_classification, is_archived, is_deprecated)
         VALUES (?, ?, 'healthy', 'closed', 'AVAILABLE', 95, 'HEALTHY', 0, 0)`
      )
      .bind(p.id, p.modelId)
      .run();
  }

  const sessEnc = await encryptSecret(JSON.stringify({ token: "author-sess-jwt-remaining5" }), MASTER_KEY);
  const passEnc = await encryptSecret("author-secret-pass-remaining5", MASTER_KEY);
  await db
    .prepare(
      `INSERT OR REPLACE INTO author_connections (
         id, email, dentalfy_base_url, encrypted_password, password_iv,
         auth_mode, encrypted_session_json, session_iv,
         author_id, author_name, author_role, author_permissions_json,
         connection_status, session_expires_at
       ) VALUES ('default', 'author@dentalfy.ir', 'https://dentalfy.ir', ?, ?, 'author_session', ?, ?, 'auth-1', 'دکتر نویسنده', 'editor', '["all"]', 'connected', ?)`
    )
    .bind(passEnc.ciphertext, passEnc.iv, sessEnc.ciphertext, sessEnc.iv, new Date(Date.now() + 86_400_000).toISOString())
    .run();

  const submittedPayloads: any[] = [];
  const uploadedMedia: any[] = [];
  const persistedByKey = new Map<string, any>();

  const env: WorkerEnv = {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    DENTALFY_BASE_URL: "https://dentalfy.ir",
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_rem5_token",
    LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
      const method = String(init?.method || "GET").toUpperCase();
      if (reqPath === "/api/automation/categories" || reqPath === "/api/categories") {
        return new Response(
          JSON.stringify({ categories: [{ _id: "cat-endo", name: "اندودنتیکس", slug: "endo" }] }),
          { status: 200 }
        );
      }
      if (reqPath === "/api/automation/content-index") {
        return new Response(JSON.stringify({ articles: Array.from(persistedByKey.values()) }), { status: 200 });
      }
      if ((reqPath === "/api/automation/media" || reqPath.startsWith("/api/media/list")) && method === "GET") {
        return new Response(JSON.stringify({ items: [], assets: [] }), { status: 200 });
      }
      if ((reqPath === "/api/media/upload" || reqPath === "/api/automation/media") && method === "POST") {
        const body = init?.body;
        let parsedTitle = "uploaded";
        if (typeof body === "string") {
          try {
            parsedTitle = JSON.parse(body).title || parsedTitle;
          } catch {}
        }
        uploadedMedia.push({ reqPath, title: parsedTitle });
        const id = `med-${uploadedMedia.length}`;
        return new Response(
          JSON.stringify({
            success: true,
            url: `https://dentalfy.ir/uploads/${id}.png`,
            media: { _id: id, url: `https://dentalfy.ir/uploads/${id}.png`, title: parsedTitle },
          }),
          { status: 201 }
        );
      }
      if (reqPath.startsWith("/api/automation/posts/status") && method === "GET") {
        const key = new URLSearchParams(reqPath.split("?")[1] || "").get("idempotencyKey") || "";
        const hit = key ? persistedByKey.get(key) : null;
        return new Response(JSON.stringify(hit ? { exists: true, post: hit } : { exists: false }), { status: 200 });
      }
      if (method === "GET" && (reqPath === "/api/posts" || reqPath.startsWith("/api/posts?") || reqPath === "/api/posts/my" || reqPath === "/api/admin/posts")) {
        const list = Array.from(persistedByKey.values());
        return new Response(JSON.stringify({ articles: list, posts: list }), { status: 200 });
      }
      if (method === "GET" && reqPath.startsWith("/api/posts/")) {
        const targetId = decodeURIComponent(reqPath.slice("/api/posts/".length).split("?")[0] || "");
        const hit = Array.from(persistedByKey.values()).find((p) => p._id === targetId);
        return hit
          ? new Response(JSON.stringify({ post: hit }), { status: 200 })
          : new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      }
      if ((reqPath === "/api/automation/posts" || reqPath === "/api/posts/create" || reqPath === "/api/posts") && method === "POST") {
        const payload = JSON.parse(String(init?.body || "{}"));
        submittedPayloads.push(payload);
        const post = {
          _id: `post-${submittedPayloads.length}`,
          slug: payload.slug,
          status: payload.status || "pending",
          title: payload.title,
          automationJobId: payload.automationJobId,
          idempotencyKey: payload.idempotencyKey,
        };
        persistedByKey.set(String(payload.idempotencyKey || post._id), post);
        return new Response(JSON.stringify({ success: true, post }), { status: 201 });
      }
      return new Response("Not found", { status: 404 });
    },
  };

  return { db, env, submittedPayloads, uploadedMedia };
}

describe("Remaining 5 Audit Items", () => {
  it("Item 1: Dynamic MAX_CONTINUATION_HOPS completes a 10-section article with 4 images, multi-step research, review, revision & submission across >24 hops", async () => {
    assert.ok(MAX_CONTINUATION_HOPS >= 40, `Expected MAX_CONTINUATION_HOPS >= 40, got ${MAX_CONTINUATION_HOPS}`);
    assert.equal(
      MAX_CONTINUATION_HOPS,
      computeMaxContinuationHops({ sectionCount: 10, imageCount: 4, extraBuffer: 16 })
    );

    const { db, env, submittedPayloads } = await setupSeededEnvWithProviders([
      { id: "p-main", slug: "google-gemini", protocol: "gemini", modelId: "gemini-2.5-flash" },
    ]);
    await db
      .prepare("UPDATE provider_models SET supports_vision = 1 WHERE provider_id = 'p-main'")
      .run();

    const tenSections = Array.from({ length: 10 }, (_, idx) => ({
      heading: `بخش ${idx + 1}: پروتکل تخصصی پالپ و ترمیم عمیق در کیس شماره ${idx + 1}`,
      keyPoints: [`نکته بالینی ${idx + 1}`, `پایش رادیوگرافیک ${idx + 1}`],
      targetWordCount: 340,
    }));
    const refs = makeTestRefs();

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "comprehensive",
      enableImages: true,
    });

    const draftedIndices: number[] = [];
    const reviewedHeadings: string[] = [];
    const revisedHeadings: string[] = [];
    let dispatchCount = 0;

    let topicCallCount = 0;
    const af: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        const m = /Write section (\d+) of 10/.exec(req.systemPrompt);
        const idx = m ? Number(m[1]) - 1 : 0;
        draftedIndices.push(idx);
        const withSlot = idx === 0 || idx === 2 || idx === 4 || idx === 6;
        return {
          text: makeRichPersianSectionMarkdown(tenSections[idx].heading, 9, idx, withSlot),
          finishReason: "STOP",
          promptTokens: 50,
          completionTokens: 400,
          totalTokens: 450,
          latencyMs: 8,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (_m, req) => {
        const sp = req.systemPrompt;
        const okRaw = { text: "{}", promptTokens: 20, completionTokens: 40, totalTokens: 60, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true };
        if (sp.includes("topic_planning")) {
          topicCallCount++;
          const isSecondJob = topicCallCount > 1;
          return {
            data: {
              title: isSecondJob
                ? "ترمیم تاجی اندوکراون و بازسازی کانال در پرمولرهای آسیب‌دیده"
                : "پوشش مستقیم پالپ با بیوسرامیک‌ها در مولرهای دائمی با پوسیدگی عمیق",
              englishQuery: isSecondJob
                ? "endocrown restoration compromised premolars"
                : "vital pulp therapy calcium silicate permanent molars",
              categoryName: "اندودنتیکس",
              subcategory: "درمان پالپ زنده",
              angle: "مقایسه بالینی بایودنتین و MTA در ترمیم عاجی",
              educationalObjective: "آموزش گام‌به‌گام تصمیم‌گیری و اجرا برای دندانپزشکان عمومی",
              searchIntent: "clinical_guide",
              keywords: ["پوشش پالپ", "بیوسرامیک", "بایودنتین", "اندودنتیکس"],
            } as any,
            raw: okRaw,
          };
        }
        if (sp.includes("research_synthesis")) {
          return {
            data: {
              establishedFacts: [
                "سمان‌های تری‌کلسیم سیلیکات در ۲۴ ماه نرخ بقای ۹۴ درصدی نشان داده‌اند [1].",
                "اچینگ انتخابی مینا همراه با ادهزیو یونیورسال سازگاری لبه ترمیم را بهبود می‌دهد [2].",
              ],
              uncertainties: ["پروتکل استاندارد پیگیری پس از ۳۶ ماه نیازمند کارآزمایی‌های بیشتر است."],
              clinicalConsiderations: ["رابردم ضخیم و هموستاز زیر ۵ دقیقه پیش‌شرط اصلی است."],
              educationalGaps: ["جدول تصمیم‌گیری بین پالپوتومی نسبی و پوشش مستقیم نیاز به شفافیت دارد."],
            } as any,
            raw: okRaw,
          };
        }
        if (sp.includes("article_outlining")) {
          const isSecondJob = topicCallCount > 1;
          return {
            data: {
              title: isSecondJob
                ? "ترمیم تاجی اندوکراون و بازسازی کانال در پرمولرهای آسیب‌دیده"
                : "پوشش مستقیم پالپ با بیوسرامیک‌ها در مولرهای دائمی با پوسیدگی عمیق",
              learningObjectives: ["تشخیص حیات پالپ", "انتخاب ماده بیوسرامیک", "ترمیم هم‌زمان تاجی"],
              sections: tenSections,
              includeTableOrChecklist: true,
              keyTakeaways: ["ایزولاسیون با رابردم ضروری است", "لاینر ۲ میلی‌متری بیوسرامیک قرار دهید"],
            } as any,
            raw: okRaw,
          };
        }
        if (sp.includes("seo_optimization")) {
          const isSecondJob = topicCallCount > 1;
          return {
            data: {
              slug: isSecondJob
                ? "endocrown-restoration-compromised-premolars"
                : "vital-pulp-therapy-calcium-silicate-molars",
              summary: "راهنمای جامع پوشش مستقیم پالپ با سمان‌های بیوسرامیک در مولرهای دائمی با پوسیدگی عمیق و پروتکل ترمیم تاجی.",
              seoTitle: isSecondJob
                ? "ترمیم تاجی اندوکراون پرمولر | راهنمای بالینی"
                : "پوشش مستقیم پالپ با بیوسرامیک | راهنمای جامع بالینی",
              seoDescription: "بررسی پروتکل بالینی پوشش مستقیم پالپ با بایودنتین و MTA در مولرهای دائمی بر اساس کارآزمایی‌های معتبر.",
              seoKeywords: ["پوشش پالپ", "بایودنتین", "MTA", "اندودنتیکس"],
              tags: ["اندودنتیکس", "بیوسرامیک"],
            } as any,
            raw: okRaw,
          };
        }
        if (sp.includes("faq_generation")) {
          return {
            data: {
              faqs: [
                {
                  question: "چه زمانی بایودنتین نسبت به MTA ارجح است؟",
                  answer: "در دندان‌های قدامی برای جلوگیری از تغییر رنگ تاجی و زمانی که ترمیم تاجی همان جلسه مد نظر است بایودنتین مزیت دارد.",
                },
              ],
            } as any,
            raw: okRaw,
          };
        }
        if (sp.includes("medical_evidence_review")) {
          const hm = /Heading: ([^\n]+)/.exec(req.userPrompt);
          const h = hm ? hm[1].trim() : "";
          reviewedHeadings.push(h);
          const isSecond = h.includes("بخش 2:");
          return {
            data: {
              needsRevision: isSecond,
              criticalFailures: [],
              unsupportedClaims: [],
              moderateIssues: isSecond ? ["نیاز به بسط جزئیات عاجی"] : [],
              minorImprovements: [],
              issues: isSecond ? ["تکمیل پروتکل"] : [],
              persianIssues: [],
              seoIssues: [],
              genericityScore: isSecond ? 65 : 92,
              rubricScores: {
                scientificAccuracy: 92,
                practicalUsefulness: 90,
                originality: 88,
                completeness: isSecond ? 74 : 91,
                educationalClarity: 90,
                logicalStructure: 91,
                persianQuality: 92,
                seoQuality: 90,
              },
              summary: h,
            } as any,
            raw: okRaw,
          };
        }
        if (sp.includes("article_editing")) {
          const hm = /Section Heading: ([^\n]+)/.exec(req.userPrompt);
          const h = hm ? hm[1].trim() : tenSections[1].heading;
          revisedHeadings.push(h);
          return {
            data: {
              title: h,
              blocks: markdownToDentalfyBlocks(makeRichPersianSectionMarkdown(h, 10, 1), {
                allowImageSlots: false,
                idPrefix: "rev-s2",
              }),
            } as any,
            raw: okRaw,
          };
        }
        if (sp.includes("image_query_generation") || sp.includes("featuredQueries")) {
          return {
            data: {
              featuredQueries: ["dental pulp capping bioceramic restoration", "endodontic rubber dam isolation clinical"],
              sectionQueries: Object.fromEntries(
                tenSections.map((s, i) => [s.heading, [`dental clinical molar step ${i + 1}`, "endodontic treatment"]])
              ),
            } as any,
            raw: okRaw,
          };
        }
        if (sp.includes("image_relevance_check") || sp.includes("dental editorial visual reviewer") || sp.includes('"relevant": boolean')) {
          return {
            data: {
              relevant: true,
              confidence: 0.94,
              reason: "تصویر بالینی دندانپزشکی مرتبط با موضوع بخش است.",
            } as any,
            raw: okRaw,
          };
        }
        return { data: {} as any, raw: okRaw };
      },
    });

    let imageSearchSeq = 0;
    const fakeExternalImageFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.openverse.org")) {
        imageSearchSeq++;
        return new Response(
          JSON.stringify({
            results: [
              {
                id: `ov-${imageSearchSeq}`,
                title: `Dental clinical molar bioceramic endodontic photo ${imageSearchSeq}`,
                url: `https://images.example.org/dental-${imageSearchSeq}.png`,
                foreign_landing_url: `https://openverse.org/image/ov-${imageSearchSeq}`,
                width: 1280,
                height: 720,
                license: "cc0",
                license_version: "1.0",
                creator: "OpenDental",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("images.example.org")) {
        const numMatch = /dental-(\d+)\.png/.exec(url);
        const seed = numMatch ? Number(numMatch[1]) : 99;
        const pngBytes = makeMinimalValidPng(1280, 720, seed);
        return new Response(pngBytes.slice().buffer, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response(JSON.stringify({ results: [], photos: [], hits: [], query: { pages: {} } }), { status: 200 });
    };

    const researchOverride: Parameters<typeof runArticleJobPipeline>[0]["researchProviderOverride"] = {
      providers: {
        pubmed: async () => refs,
        europePmc: async () => [],
        crossref: async () => [],
        openalex: async () => [],
      },
      subQueries: [
        "vital pulp therapy calcium silicate permanent molars",
        "calcium silicate bioceramic direct pulp capping clinical outcomes",
      ],
      enableOaFullText: false,
    };

    let hop = 0;
    let lastResult: Awaited<ReturnType<typeof runArticleJobPipeline>> | null = null;
    while (hop < 55) {
      lastResult = await runArticleJobPipeline({
        env,
        jobId,
        adapterFactory: af,
        researchProviderOverride: researchOverride,
        externalImageFetch: fakeExternalImageFetch,
        maxStepsPerInvocation: 1,
        maxSectionsPerHop: 1,
        maxImagesPerInvocation: 1,
        maxInvocationDurationMs: 60_000,
        dispatchContinuation: async () => {
          dispatchCount++;
        },
      });
      hop++;
      if (lastResult.status !== "queued") break;
    }

    assert.ok(lastResult, "Pipeline must return result");
    assert.equal(lastResult.status, "completed", `Expected completed status, got ${lastResult.status}: ${lastResult.error}`);
    assert.ok(hop >= 18, `Expected multi-hop 10-section + 4-image run to take >= 18 hops (took ${hop} hops)`);
    assert.equal(draftedIndices.length, 10, "All 10 sections must be drafted individually");
    assert.equal(reviewedHeadings.length, 10, "All 10 sections must be reviewed individually");
    assert.equal(revisedHeadings.length, 1, "Targeted revision must revise flagged section 2");
    assert.equal(submittedPayloads.length, 1, "Final post must be submitted to Dentalfy");
    assert.equal(dispatchCount >= 18, true, "Continuation dispatcher should run across stages/sections/images");

    const jobRow = await db
      .prepare("SELECT status, continuation_hop, inline_images_count, dentalfy_post_id, word_count FROM article_jobs WHERE id = ?")
      .bind(jobId)
      .first<any>();
    assert.equal(jobRow.status, "completed");
    assert.ok(jobRow.dentalfy_post_id);
    assert.equal(jobRow.inline_images_count, 4, "4 inline section images must be resolved and uploaded");
    assert.ok(jobRow.word_count >= DEPTH_PROFILES.comprehensive.minWords);
    assert.ok(jobRow.continuation_hop <= MAX_CONTINUATION_HOPS);

    // Also prove a 10-section + 4-image job starting at continuation_hop=25 (above legacy 24 cap) completes cleanly
    assert.ok(computeMaxContinuationHops({ sectionCount: 16, imageCount: 8, extraBuffer: 16 }) > MAX_CONTINUATION_HOPS);
    await db.prepare("DELETE FROM topic_history").run();
    const highHopJobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "comprehensive",
      enableImages: true,
    });
    await db
      .prepare("UPDATE article_jobs SET continuation_hop = 25, outline_json = ? WHERE id = ?")
      .bind(JSON.stringify({ sections: tenSections }), highHopJobId)
      .run();
    const highHopRes = await runArticleJobPipeline({
      env,
      jobId: highHopJobId,
      adapterFactory: af,
      researchProviderOverride: researchOverride,
      externalImageFetch: fakeExternalImageFetch,
    });
    const mhAfterFirst = await db.prepare("SELECT provider_id, model_id, health_status, circuit_state, quota_state, cooldown_until, last_error_code, last_error_message FROM model_health").all();
    const qeAfterFirst = await db.prepare("SELECT task_type, failure_category, error_summary FROM quota_events").all();
    assert.equal(
      highHopRes.status,
      "completed",
      `highHopJobId returned ${highHopRes.status}: ${highHopRes.error} | mh=${JSON.stringify(mhAfterFirst.results)} | qe=${JSON.stringify(qeAfterFirst.results)}`
    );
  });

  it("Item 2: Unified DEPTH_PROFILES & DB defaults (1600 / 2800, >= 80% of target) including migration 0016 upgrade from 2560", async () => {
    assert.equal(MIN_WORD_COUNT_RATIO, 0.8);
    assert.equal(DEFAULT_MIN_WORD_COUNT_STANDARD, 1600);
    assert.equal(DEFAULT_MIN_WORD_COUNT_DEEP, 2800);

    for (const depth of ["short", "standard", "detailed", "comprehensive"] as const) {
      const profile = DEPTH_PROFILES[depth];
      assert.equal(profile.minWords, Math.round(profile.targetWords * MIN_WORD_COUNT_RATIO));
      assert.ok(profile.minWords >= profile.targetWords * 0.8);
      const resolved = resolveTargetAndMinWords({ content_depth: depth }, null, true);
      assert.ok(resolved.effectiveMinWords >= Math.round(resolved.effectiveTargetWords * 0.8));
    }

    // Fresh DB seed produces 1600 & 2800
    const { db, env } = await setupSeededEnvWithProviders([]);
    const seededRow = await db
      .prepare("SELECT min_word_count_standard, min_word_count_deep FROM automation_settings WHERE id = 'default'")
      .first<{ min_word_count_standard: number; min_word_count_deep: number }>();
    assert.equal(seededRow?.min_word_count_standard, 1600);
    assert.equal(seededRow?.min_word_count_deep, 2800);

    await db
      .prepare("INSERT OR IGNORE INTO bot_users (id, username, password_hash, role, is_active) VALUES ('u-r2', 'admin_r2', 'unused', 'admin', 1)")
      .run();
    const { sessionToken } = await createBotSession(db, "u-r2", "test", 12);
    const getRes = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/settings", {
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as any;
    assert.equal(body.settings.minWordCountStandard, 1600);
    assert.equal(body.settings.minWordCountDeep, 2800);
    assert.deepEqual(body.settings.depthProfiles, DEPTH_PROFILES);

    // Legacy 0001..0015 DB having min_word_count_deep=2560 upgrades cleanly to 2800 on migration 0016
    const allMigs = loadAllMigrations();
    const m0001To0015 = allMigs.slice(0, 15).map((m) => m.sql).join("\n");
    const m0016 = allMigs[15];
    assert.ok(m0016.name.startsWith("0016_"));
    const legacyDb = await createLocalNodeD1Database(":memory:", m0001To0015);
    await legacyDb
      .prepare("INSERT INTO automation_settings (id, min_word_count_standard, min_word_count_deep) VALUES ('default', 1600, 2560)")
      .run();
    await legacyDb.exec(m0016.sql);
    const upgraded = await legacyDb
      .prepare("SELECT min_word_count_standard, min_word_count_deep FROM automation_settings WHERE id = 'default'")
      .first<{ min_word_count_standard: number; min_word_count_deep: number }>();
    assert.equal(upgraded?.min_word_count_standard, 1600);
    assert.equal(upgraded?.min_word_count_deep, 2800);
  });

  it("Item 3: Remaining Date.parse calls in automation-worker/src are strictly audited (DB via parseDbUtc; HTTP headers in adapters.ts)", async () => {
    const srcRoot = new URL("../src/", import.meta.url).pathname;
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts")) files.push(full);
      }
    };
    walk(srcRoot);

    const hits: Array<{ file: string; line: number; text: string }> = [];
    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split("\n");
      lines.forEach((lineText, idx) => {
        if (/\bDate\.parse\s*\(/.test(lineText)) {
          hits.push({
            file: path.relative(srcRoot, file).replace(/\\/g, "/"),
            line: idx + 1,
            text: lineText.trim(),
          });
        }
      });
    }

    assert.equal(hits.length, 2, `Expected strictly 2 Date.parse occurrences in automation-worker/src, found: ${JSON.stringify(hits)}`);
    assert.equal(hits[0].file, "ai/health.ts");
    assert.equal(hits[1].file, "providers/adapters.ts");

    // Verify parseDbUtc handles DB SQLite UTC strings cleanly and weekly report parses periodStartUtc/periodEndUtc cleanly
    assert.equal(parseDbUtc("2026-11-10 08:30:00"), Date.UTC(2026, 10, 10, 8, 30, 0));
    const { db } = await setupSeededEnvWithProviders([]);
    const weekly = await generateWeeklyReport(db, {
      periodStartUtc: "2026-11-01 00:00:00",
      periodEndUtc: "2026-11-08 00:00:00",
      triggerType: "manual",
    });
    assert.equal(weekly.report.period_start_utc, "2026-11-01 00:00:00");
    assert.equal(weekly.report.period_end_utc, "2026-11-08 00:00:00");
    assert.ok(weekly.summary.periodLabel);
  });

  it("Item 4: Workers AI daily cap defaults to 40, is configurable via /api/v1/settings, enforced at runtime, and uses non-clinical Persian caption", async () => {
    assert.equal(DEFAULT_MAX_WORKERS_AI_IMAGES_PER_DAY, 40);
    assert.equal(AI_GENERATED_IMAGE_CAPTION, "تولیدشده با هوش مصنوعی (غیرکلینیکی)");

    const { db, env } = await setupSeededEnvWithProviders([]);
    const validPng = makeMinimalValidPng(1024, 768);
    let aiRuns = 0;
    env.AI = {
      run: async () => {
        aiRuns++;
        return validPng;
      },
    };

    await db
      .prepare("INSERT OR IGNORE INTO bot_users (id, username, password_hash, role, is_active) VALUES ('u-r4', 'admin_r4', 'unused', 'admin', 1)")
      .run();
    const { sessionToken } = await createBotSession(db, "u-r4", "test", 12);

    const getRes = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/settings", {
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    const getBody = (await getRes.json()) as any;
    assert.equal(getBody.settings.imageSettings.maxWorkersAiImagesPerDay, 40);

    // Configure custom daily limit = 2 via PUT /api/v1/settings
    const putRes = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/settings", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          imageSettings: {
            maxWorkersAiImagesPerDay: 2,
          },
        }),
      }),
      env
    );
    assert.equal(putRes.status, 200);

    const getRes2 = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/settings", {
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    const getBody2 = (await getRes2.json()) as any;
    assert.equal(getBody2.settings.imageSettings.maxWorkersAiImagesPerDay, 2);

    const emptyStockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ results: [], photos: [], hits: [], query: { pages: {} } }), { status: 200 });

    // 1st image -> uses Workers AI (1/2)
    const f1 = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-cap-1",
      title: "ترمیم پوسیدگی عاجی",
      categoryName: "اندودنتیکس",
      externalFetchFn: emptyStockFetch,
    });
    assert.equal(f1.status, "uploaded");
    assert.equal(f1.selectedProvider, "workers_ai");
    assert.ok(f1.caption?.includes("تولیدشده با هوش مصنوعی (غیرکلینیکی)"));

    // 2nd image -> inline slot uses Workers AI (2/2)
    const s2 = await resolveSingleInlineImageSlot({
      env,
      jobId: "job-cap-2",
      articleTitle: "ترمیم پوسیدگی عاجی",
      sectionHeading: "پروتکل بالینی باندینگ",
      slot: { id: "slot-1", query: "dental adhesive bonding clinical", altFa: "باندینگ دندان", captionFa: "تصویر باندینگ" },
      externalFetchFn: emptyStockFetch,
    });
    assert.equal(s2.resolved, true);
    assert.equal(s2.imageWorkflow.selectedProvider, "workers_ai");
    assert.ok((s2.block?.value as any)?.caption?.includes("تولیدشده با هوش مصنوعی (غیرکلینیکی)"));

    // 3rd image same day -> blocked by saved settings cap (2/2)
    const f3 = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-cap-3",
      title: "کنترل درد پس از عصب‌کشی",
      categoryName: "اندودنتیکس",
      externalFetchFn: emptyStockFetch,
    });
    assert.equal(f3.status, "not_found");
    assert.equal(aiRuns, 2);
  });

  it("Item 5: Stored rank-1 failure (>=3 consecutive checks or deprecation) marks task plan needs_review, notifies once, preserves automatic fallback, and clears on recovery/update", async () => {
    assert.equal(PLAN_REVIEW_CONSECUTIVE_FAILURES_THRESHOLD, 3);

    const { db, env } = await setupSeededEnvWithProviders([
      { id: "p-primary", slug: "google-gemini", protocol: "gemini", modelId: "gemini-primary-pro" },
      { id: "p-backup", slug: "openrouter", protocol: "openai_compatible", modelId: "llama-backup-70b" },
    ]);

    await upsertTaskModelPreference(db, {
      taskKey: "article_drafting",
      providerId: "p-primary",
      modelId: "gemini-primary-pro",
      preferenceMode: "pinned",
      priorityRank: 1,
      assignedBy: "manual",
    });
    await upsertTaskModelPreference(db, {
      taskKey: "article_drafting",
      providerId: "p-backup",
      modelId: "llama-backup-70b",
      preferenceMode: "fallback",
      priorityRank: 2,
      assignedBy: "manual",
    });

    let primaryShouldFail = true;
    const calledModels: string[] = [];
    const af: AdapterFactory = (cfg) => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (modelId) => {
        calledModels.push(`${cfg.id}::${modelId}`);
        if (cfg.id === "p-primary" && primaryShouldFail) {
          throw new ProviderApiError({
            category: "server_error",
            httpStatus: 503,
            retryable: true,
            skipModelImmediately: false,
            retryAfterSeconds: 60,
            message: "Upstream 503 unavailable",
          });
        }
        return {
          text: "پاسخ سالم فارسی برای تست سلامت و تولید مقاله دندانپزشکی.",
          promptTokens: 10,
          completionTokens: 20,
          totalTokens: 30,
          latencyMs: 12,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (modelId) => {
        calledModels.push(`${cfg.id}::${modelId}`);
        if (cfg.id === "p-primary" && primaryShouldFail) {
          throw new ProviderApiError({
            category: "server_error",
            httpStatus: 503,
            retryable: true,
            skipModelImmediately: false,
            retryAfterSeconds: 60,
            message: "Upstream 503 unavailable",
          });
        }
        return {
          data: { ok: true } as any,
          raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 10, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    // Failures 1 & 2 -> below threshold, plan must remain active
    await runModelHealthTest(env, "p-primary", "gemini-primary-pro", { forceFresh: true, adapterFactory: af });
    await runModelHealthTest(env, "p-primary", "gemini-primary-pro", { forceFresh: true, adapterFactory: af });
    const cfgBefore3 = await db
      .prepare("SELECT plan_status FROM ai_task_configs WHERE task_key = 'article_drafting'")
      .first<{ plan_status: string }>();
    assert.equal(cfgBefore3?.plan_status, "active");

    // Failure 3 -> hits threshold (3 consecutive failures) -> needs_review + notification + activity log
    await runModelHealthTest(env, "p-primary", "gemini-primary-pro", { forceFresh: true, adapterFactory: af });
    // Failure 4 -> remains needs_review without duplicate notification
    await runModelHealthTest(env, "p-primary", "gemini-primary-pro", { forceFresh: true, adapterFactory: af });

    const cfgAfter3 = await db
      .prepare("SELECT plan_status, plan_review_reason, plan_review_at FROM ai_task_configs WHERE task_key = 'article_drafting'")
      .first<{ plan_status: string; plan_review_reason: string | null; plan_review_at: string | null }>();
    assert.equal(cfgAfter3?.plan_status, "needs_review");
    assert.ok(cfgAfter3?.plan_review_reason?.includes("gemini-primary-pro"));
    assert.ok(cfgAfter3?.plan_review_at);

    const notifs = await db
      .prepare("SELECT * FROM notification_events WHERE event_type = 'task_plan_needs_review'")
      .all<any>();
    assert.equal(notifs.results.length, 1, "Must notify once when transitioning to needs_review");

    // Verify GET /api/v1/ai/tasks surfaces planStatus & planReviewReason
    await db
      .prepare("INSERT OR IGNORE INTO bot_users (id, username, password_hash, role, is_active) VALUES ('u-r5', 'admin_r5', 'unused', 'admin', 1)")
      .run();
    const { sessionToken } = await createBotSession(db, "u-r5", "test", 12);
    const tasksRes = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/ai/tasks", {
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    assert.equal(tasksRes.status, 200);
    const tasksBody = (await tasksRes.json()) as any;
    const draftingTask = tasksBody.tasks.find((t: any) => t.taskKey === "article_drafting");
    assert.equal(draftingTask.planStatus, "needs_review");
    assert.ok(draftingTask.planReviewReason);

    // Automatic fallback to rank-2 must keep running without manual intervention
    const selectionPlan = await selectModelCandidatesForTask(db, "article_drafting");
    assert.equal(selectionPlan.candidates[0]?.modelId, "llama-backup-70b");

    const execRes = await executeWithFailover<string>({
      env,
      taskType: "article_drafting",
      structured: false,
      adapterFactory: af,
      sleepMs: async () => {},
      request: { systemPrompt: "sys", userPrompt: "write" },
    });
    assert.equal(execRes.modelId, "llama-backup-70b");

    // When primary recovers in scheduled maintenance, plan_status auto-clears back to active
    primaryShouldFail = false;
    const futureNow = new Date(Date.now() + 2 * 3600_000);
    await db
      .prepare("UPDATE model_health SET cooldown_until = '2020-01-01T00:00:00Z' WHERE provider_id = 'p-primary'")
      .run();
    await runScheduledAiMaintenance(env, futureNow, { force: false, adapterFactory: af });

    const cfgRecovered = await db
      .prepare("SELECT plan_status, plan_review_reason FROM ai_task_configs WHERE task_key = 'article_drafting'")
      .first<{ plan_status: string; plan_review_reason: string | null }>();
    assert.equal(cfgRecovered?.plan_status, "active");
    assert.equal(cfgRecovered?.plan_review_reason, null);

    // Also verify immediate needs_review when rank-1 becomes deprecated
    await upsertTaskModelPreference(db, {
      taskKey: "seo_optimization",
      providerId: "p-primary",
      modelId: "gemini-primary-pro",
      preferenceMode: "pinned",
      priorityRank: 1,
      assignedBy: "manual",
    });
    await db
      .prepare("UPDATE model_health SET is_deprecated = 1, health_status = 'deprecated', audit_classification = 'MODEL_DEPRECATED' WHERE provider_id = 'p-primary'")
      .run();
    const evalDep = await evaluateStoredTaskPlansHealth(db);
    assert.ok(evalDep.flaggedTaskKeys.includes("seo_optimization"));

    // Updating task via applyAutoModelAssignments clears needs_review
    await applyAutoModelAssignments(db, {
      taskKeys: ["seo_optimization"],
      overrideManual: true,
      syncRoutes: true,
    });
    const seoCleared = await db
      .prepare("SELECT plan_status FROM ai_task_configs WHERE task_key = 'seo_optimization'")
      .first<{ plan_status: string }>();
    assert.equal(seoCleared?.plan_status, "active");
  });
});
