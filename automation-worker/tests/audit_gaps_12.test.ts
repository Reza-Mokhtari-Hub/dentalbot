import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseDbUtc } from "../src/ai/health.ts";
import { escalateNeedsReviewJobs, recoverWaitingJobs } from "../src/ai/maintenance.ts";
import { executeWithFailover, type AdapterFactory } from "../src/providers/router.ts";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { saveNewMasterPromptVersion } from "../src/editorial/prompts.ts";
import {
  DEPTH_PROFILES,
  getDepthProfile,
  scoreTopicSpecificity,
} from "../src/editorial/quality.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import {
  AI_GENERATED_IMAGE_CAPTION,
  acquireAndUploadFeaturedImage,
  DEFAULT_MAX_VISION_CHECKS_PER_DAY,
  DEFAULT_MAX_WORKERS_AI_IMAGES_PER_DAY,
  generateFallbackImageWithWorkersAi,
  MAX_VISION_CHECKS_PER_SEARCH,
  WORKERS_AI_IMAGE_MODEL,
} from "../src/media/featuredImage.ts";
import {
  classifyHttpError,
  createProviderAdapter,
  type AIProviderAdapter,
} from "../src/providers/adapters.ts";
import { buildSectionEvidencePackets, parsePubMedEfetchXml } from "../src/research/sources.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { DentalfyBlock, VerifiedReference, WorkerEnv } from "../src/types.ts";

const MASTER_KEY = "audit-gaps-12-master-key-32-bytes!!";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function loadAllMigrationsSql(): string {
  const dir = new URL("../migrations/", import.meta.url).pathname;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
}

function makeMinimalValidPng(width = 1024, height = 768): Uint8Array {
  const bytes = new Uint8Array(600);
  // PNG signature
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  // "IHDR"
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes[24] = 8; // bit depth
  bytes[25] = 2; // RGB
  // Place IEND marker near tail (for >=4096 or small PNG validation)
  bytes.set([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82], bytes.length - 12);
  return bytes;
}

function makeRichPersianSectionMarkdown(heading: string, repeatParagraphs = 6, bucketIndex?: number): string {
  const bank: string[] = [
    "ارزیابی اولیه با آزمون سرما و تست الکتریکی پالپ (EPT) برای سنجش پاسخ نوروسنسوری عصب A-دلتا در دندان‌های مولر انجام می‌شود [1]. ثبت آستانه تحریک و مقایسه با دندان قرینه سالم خطای تشخیصی ناشی از نکروز نسبی را کاهش می‌دهد [2].",
    "رادیوگرافی پری‌اپیکال با تکنیک موازی و زوایای تغییریافته کلارک امکان شناسایی انحنای ریشه، تحلیل داخلی و کانال‌های فرعی MB2 را فراهم می‌سازد [1]. در موارد ابهام آناتومیک، تصویربرداری مخروطی سه‌بعدی CBCT با فیلد کوچک دقت ارزیابی ضایعات پری‌رادیکولار را به ۹۴ درصد می‌رساند [2].",
    "ایزولاسیون سه‌گانه با رابردم ضخیم، کلمپ باله‌دار متناسب با طوق دندان و خمیر آب‌بند اوراسیل از نشت بزاق به داخل حفره دسترسی جلوگیری می‌کند [1]. آلودگی باکتریایی ناشی از نشت بزاق حتی در تماس کوتاه ۳۰ ثانیه‌ای می‌تواند میزان کلونیزاسیون استرپتوکوک را چند برابر نماید [2].",
    "تعیین طول کارکرد با اپکس‌لوکیتور نسل پنجم در حالت کانال مرطوب تا فاصله ۰.۵ میلی‌متری تنگی اپیکال دقت بالایی دارد [1]. تایید نهایی موقعیت نوک فایل شماره ۱۵ با عکس کنترل رادیوگرافیک از عبور ابزار به بافت پری‌اپیکال پیشگیری می‌کند [2].",
    "آماده‌سازی مکانیکی کانال با فایل‌های نیکل-تیتانیوم حرارتی (Controlled Memory) خطر ایجاد لِج، ترنسپورتاسیون و شکست ابزار در انحناهای تند را کاهش می‌دهد [1]. حرکت پکینگ آرام به همراه گلایدپث اولیه با فایل دستی ۸ و ۱۰ ضروری است [2].",
    "پروتکل شستشوی فعال شامل هیپوکلریت سدیم ۲.۵ درصد گرم‌شده به همراه اکتیواسیون التراسونیک پسیو به مدت ۶۰ ثانیه در هر کانال است [1]. برای حذف اسمیر لایر در مرحله نهایی از محلول EDTA ۱۷ درصد به مدت یک دقیقه استفاده می‌شود تا توبول‌های عاجی باز شوند [2].",
    "مواد سمان سیلیکات کلسیم از جمله Biodentine و MTA سفید فاقد سمیت سلولی بوده و تشکیل پل عاجی همگن را در ناحیه اکسپوژر تحریک می‌کنند [1]. زمان گیرش اولیه بایودنتین حدود ۱۲ دقیقه گزارش شده که انجام ترمیم تاجی در همان جلسه را تسهیل می‌نماید [2].",
    "اچینگ انتخابی مینا به مدت ۱۵ ثانیه با اسید فسفریک ۳۷ درصد و استفاده از ادهزیو یونیورسال در مد سلف‌اچ روی عاج عمیق، حساسیت پس از درمان را کاهش می‌دهد [1]. تبخیر کامل حلال استون یا اتانول با جریان هوای ملایم پیش از لایت‌کیور به مدت ۵ ثانیه الزامی است [2].",
    "کامپوزیت‌های بالک‌فیل با قابلیت کیور تا عمق ۴ میلی‌متر و شاخص انقباض پلیمریزاسیون زیر ۱.۸ درصد استرس وارد بر کاسپ‌های باقیمانده را محدود می‌کنند [1]. سنجش خروجی لایت‌کیور ال‌ای‌دی با رادیومتر پیش از شروع کار باید دست‌کم ۱۰۰۰ میلی‌وات بر سانتی‌مترمربع باشد [2].",
    "پوشش کامل کاسپ با انله سرامیکی لیتیوم دی‌سیلیکات در دندان‌هایی که بیش از یک دیواره مارجینال را از دست داده‌اند بقای ۵ ساله را بالای ۹۲ درصد نگه می‌دارد [1]. ضخامت اکلوزالی حداقل ۱.۵ میلی‌متر در نواحی تحت بار برای جلوگیری از شکست توده سرامیک حیاتی است [2].",
    "تنظیم دقیق تماس‌های مرکزیک و پیشگیری از تداخلات غیرکاری با کاغذ آرتیکولیشن ۴۰ میکرونی بلافاصله پس از سمان‌گذاری انجام می‌شود [2]. پالیش نهایی سطوح سرامیکی تنظیم‌شده با لاستیک‌های الماسه و خمیر آلومینا زبری سطح را به زیر ۰.۲ میکرومتر می‌رساند [1].",
    "پایش میکروبی پاکت‌های پریودنتال بالای ۵ میلی‌متر و شاخص خونریزی هنگام پروبینگ (BOP) نشانگر التهاب فعال در بافت اطراف ایمپلنت است [2]. دبریدمان سطح تیتانیوم با کورت‌های فیبر کربنی یا ایرپولیشینگ پودر گلایسین بدون ایجاد خراش میکروسکوپی انجام می‌گردد [1].",
    "تخریب بیوفیلم باکتریایی در نواحی فورکیشن درجه دو با ترکیب جرم‌گیری التراسونیک نوک باریک و شستشوی موضعی کلرهگزیدین ۰.۱۲ درصد بهبود می‌یابد [1]. ارزیابی مجدد بافت نرم ۶ هفته پس از فاز اول درمان برای تصمیم‌گیری جراحی رجنریتیو صورت می‌گیرد [2].",
    "پیوند بافت همبند ساب‌اپیتلیال در کیس‌های دارای ضخامت کم لثه کراتینیزه، ثبات حاشیه لثه و زیبایی ناحیه قدامی ماگزیلا را تضمین می‌کند [1]. بخیه‌زنی با نخ مونوفیلامنت ۶-۰ بدون کشش در فلپ کرونالی احتمال نکروز لبه زخم را به حداقل می‌رساند [2].",
    "در بارگذاری فوری ایمپلنت ناحیه استتیک، دستیابی به گشتاور کاشت حداقل ۳۵ نیوتن‌سانتی‌متر و مقدار ISQ بالای ۷۰ پیش‌شرط مکانیکی اصلی است [1]. رهایی کرون موقت از هرگونه تماس اکلوزالی در حرکات اکسانترک ریسک میکروموشن بالای ۱۵۰ میکرومتر را از بین می‌برد [2].",
    "انتخاب کارپول بی‌حسی آرتیکائین ۴ درصد همراه اپی‌نفرین ۱:۱۰۰۰۰۰ در بلوک منتال یا انفیلتراسیون باکال مولر فک پایین میزان بی‌حسی پالپی موثرتری فراهم می‌آورد [1]. پرهیز از تزریق سریع زیر ۱۰ ثانیه درد بافتی و افزایش ناگهانی ضربان قلب را به حداقل می‌رساند [2].",
    "کنترل درد التهابی پس از جراحی دهان با تجویز زمان‌بندی‌شده ایبوپروفن ۴۰۰ تا ۶۰۰ میلی‌گرم یا ترکیب آن با استامینوفن ۵۰۰ میلی‌گرم در بیماران بدون منع مصرف موثر است [1]. آموزش بیمار درباره کمپرس سرد متناوب ۱۵ دقیقه‌ای در ۲۴ ساعت نخست ورم و اکیموز را کم می‌کند [2].",
    "در ترومای آوولژن دندان دائمی، نگهداری ریشه در محلول نمکی متعادل هنکس (HBSS) یا شیر سرد پاستوریزه حیات سلول‌های رباط پریودنتال (PDL) را حفظ می‌کند [1]. زمان خارج از ساکت زیر ۳۰ دقیقه همراه با آتل انعطاف‌پذیر دو هفته‌ای بهترین پیش‌آگهی التیام پریودنتال را دارد [2].",
    "کنترل خطاهای رایج در پالپوتومی نسبی شامل پرهیز از کاربرد سولفات فریک در خونریزی غیرقابل مهار با فشار گاز آغشته به نرمال سالین ۵ دقیقه‌ای است [1]. چنانچه هموستاز برقرار نشود، بافت التهابی عمیق‌تر بوده و باید به سمت پالپکتومی تغییر مسیر داد [2].",
    "آموزش خودمراقبتی خانگی شامل مسواک برقی نرم با تکنیک باس تعدیل‌شده، نخ دندان سوپرفلاس زیر پونتیک و فلورایدتراپی موضعی شبانه است [2]. ویزیت‌های پیگیری ۳، ۶ و ۱۲ ماهه با ثبت رادیوگرافیک استاندارد امکان مداخله زودهنگام در عود پوسیدگی را فراهم می‌کند [1].",
    "ارزیابی سیستمیک بیمار پیش از مداخلات تهاجمی شامل کنترل هموگلوبین گلیکوزیله زیر ۷.۵ درصد در دیابت، بررسی INR در مصرف‌کنندگان وارفارین و سابقه بیس‌فسفونات‌های وریدی است [1]. هماهنگی با پزشک معالج در تغییر داروهای ضدانعقاد ریسک ترومبوآمبولی و خونریزی شدید را متعادل می‌سازد [2].",
    "طراحی لبخند دیجیتال و مکاپ مستقیم با رزین بیس‌اکریل در جلسه مشاوره پیش‌نمایش دقیقی از نسبت طول به عرض انسیزورهای سانترال ارائه می‌دهد [2]. زاویه اینترپروگزیمال، خط لبخند و حمایت لب بالا پیش از هرگونه تراش مینایی توسط بیمار و دندانپزشک ارزیابی می‌گردد [1].",
    "مدیریت پرفوراسیون کف اتاق پالپ در صورت وقوع فوری نیازمند شستشوی ملایم با کلرهگزیدین و مهروموم بی‌درنگ با سمان بیوسرامیک بدون ایجاد فشار اضافی است [1]. تاخیر در ترمیم بیش از ۲۴ ساعت نفوذ اپیتلیال و تشکیل پاکت پریودنتال عمودی غیرقابل برگشت را تسهیل می‌نماید [2].",
    "ساختار جدول تصمیم‌گیری بالینی در پرونده الکترونیک، شفافیت ارتباط بین متخصص ترمیمی، اندودنتیست و پریودنتیست را افزایش داده و پیگیری گام‌به‌گام درمان را تضمین می‌کند [2]. ثبت کد رنگ سمان، نوع باندینگ و شماره فایل نهایی در گزارش کار مراجعات آینده را تسهیل می‌سازد [1].",
  ];
  let hash = 0;
  for (let i = 0; i < heading.length; i++) {
    hash = (hash * 31 + heading.charCodeAt(i)) >>> 0;
  }
  const stride = Math.max(repeatParagraphs, 8);
  const startOffset = bucketIndex !== undefined ? bucketIndex * stride : (hash % 3) * stride;
  const paras: string[] = [`## ${heading}`, ""];
  for (let i = 0; i < repeatParagraphs; i++) {
    const idx = (startOffset + i) % bank.length;
    paras.push(`در چارچوب «${heading}» (بند ${i + 1}): ${bank[idx]}`, "");
  }
  paras.push(
    `- گام ۱ در ${heading}: ارزیابی حیات پالپ و وضعیت پریودنتال در ۳ سطح`,
    `- گام ۲ در ${heading}: اجرای پروتکل ایزولاسیون استاندارد طی ۵ دقیقه`,
    `- گام ۳ در ${heading}: کنترل ضخامت ماده به میزان ۲ میلی‌متر`,
    `- گام ۴ در ${heading}: ثبت نتایج پیگیری بالینی ۶ ماهه در پرونده`,
    ""
  );
  return paras.join("\n");
}

function makeTestRefs(): VerifiedReference[] {
  return [
    {
      title: "Bioceramic Pulp Capping Outcomes in Permanent Molars",
      authors: "Ahmadi R et al.",
      journal: "J Endod",
      year: "2025",
      doi: "10.1016/j.joen.2025.02.001",
      pmid: "39111222",
      url: "https://pubmed.ncbi.nlm.nih.gov/39111222/",
      sourceProvider: "pubmed",
      studyType: "Randomized Controlled Trial",
      evidenceRank: 93,
      verified: true,
      abstractSnippet: "At 24 months, calcium silicate cements showed 93.4% clinical success in deep carious exposures.",
    },
    {
      title: "Marginal Adaptation and Bonding Durability of Universal Adhesives",
      authors: "Karimi M et al.",
      journal: "Oper Dent",
      year: "2024",
      doi: "10.2341/24-045",
      pmid: "38999001",
      url: "https://pubmed.ncbi.nlm.nih.gov/38999001/",
      sourceProvider: "pubmed",
      studyType: "Systematic Review",
      evidenceRank: 95,
      verified: true,
      abstractSnippet: "Selective enamel etching improved marginal integrity compared with self-etch alone.",
    },
  ];
}

async function setupSeededEnvWithProviders(providers: Array<{ id: string; slug: string; protocol: "gemini" | "openai_compatible"; modelId: string; apiKey?: string }>) {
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

  const sessEnc = await encryptSecret(JSON.stringify({ token: "author-sess-jwt-123" }), MASTER_KEY);
  const passEnc = await encryptSecret("author-secret-pass-123", MASTER_KEY);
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
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_audit12_token",
    LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
      const method = String(init?.method || "GET").toUpperCase();
      if (reqPath === "/api/automation/categories" || reqPath === "/api/categories") {
        return new Response(
          JSON.stringify({ categories: [{ _id: "cat-1", name: "اندودنتیکس", slug: "endo" }] }),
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

describe("12-Item Comprehensive Honest Audit Verification Suite", () => {
  it("Item 1: parseDbUtc parses SQLite & ISO strings identically across Asia/Tehran and America/New_York TZ", () => {
    const prevTz = process.env.TZ;
    try {
      process.env.TZ = "Asia/Tehran";
      const sqliteTehran = parseDbUtc("2026-12-01 10:30:00");
      const isoTehran = parseDbUtc("2026-12-01T10:30:00Z");

      process.env.TZ = "America/New_York";
      const sqliteNy = parseDbUtc("2026-12-01 10:30:00");
      const isoNy = parseDbUtc("2026-12-01T10:30:00Z");

      assert.equal(sqliteTehran, isoTehran, "SQLite datetime must be interpreted strictly as UTC");
      assert.equal(sqliteTehran, sqliteNy, "parseDbUtc must be completely independent of process TZ");
      assert.equal(sqliteNy, isoNy);
      assert.equal(parseDbUtc(null), null);
      assert.equal(parseDbUtc(""), null);
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });

  it("Item 2: reads finishReason/finish_reason/stop_reason, retries output_truncated with higher token cap, and applies thinkingBudget=0 to editorial tasks", async () => {
    // 2a. Adapter extraction across Gemini (MAX_TOKENS), OpenAI-compatible (length), Anthropic (max_tokens)
    let capturedGeminiBody: any = null;
    globalThis.fetch = (async (_url, init) => {
      capturedGeminiBody = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "MAX_TOKENS",
              content: { parts: [{ text: "متن نیمه‌تمام..." }] },
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const gemAdapter = createProviderAdapter({
      id: "pg",
      slug: "google-gemini",
      name: "Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIzaTest1234",
      billingTier: "free_tier",
    });
    const gemRaw = await gemAdapter.generateText("gemini-2.5-flash", {
      systemPrompt: "sys",
      userPrompt: "usr",
      maxOutputTokens: 2000,
      thinkingBudget: 0,
    });
    assert.equal(gemRaw.finishReason, "MAX_TOKENS");
    assert.equal(gemRaw.truncated, true);
    assert.equal(capturedGeminiBody.generationConfig?.thinkingConfig?.thinkingBudget, 0);

    // OpenAI-compatible finish_reason = "length"
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "length", message: { content: "truncated text..." } }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
        { status: 200 }
      )) as typeof fetch;
    const openaiAdapter = createProviderAdapter({
      id: "po",
      slug: "openai",
      name: "OpenAI",
      protocol: "openai_compatible",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      billingTier: "free_tier",
    });
    const oaRaw = await openaiAdapter.generateText("gpt-test", {
      systemPrompt: "sys",
      userPrompt: "usr",
      maxOutputTokens: 1500,
    });
    assert.equal(oaRaw.finishReason, "length");
    assert.equal(oaRaw.truncated, true);

    // Anthropic stop_reason = "max_tokens"
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          stop_reason: "max_tokens",
          content: [{ type: "text", text: "anthropic truncated..." }],
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
        { status: 200 }
      )) as typeof fetch;
    const antAdapter = createProviderAdapter({
      id: "pa",
      slug: "anthropic",
      name: "Anthropic",
      protocol: "anthropic_messages",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-test",
      billingTier: "free_tier",
    });
    const antRaw = await antAdapter.generateText("claude-test", {
      systemPrompt: "sys",
      userPrompt: "usr",
      maxOutputTokens: 1500,
    });
    assert.equal(antRaw.finishReason, "max_tokens");
    assert.equal(antRaw.truncated, true);

    // 2b. Orchestrator retry with higher maxOutputTokens + editorial thinkingBudget=0 verification
    const { db, env } = await setupSeededEnvWithProviders([
      { id: "p-trunc", slug: "google-gemini", protocol: "gemini", modelId: "gemini-2.5-flash" },
    ]);
    await db
      .prepare("INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled) VALUES ('r-w', 'article_writing', 'p-trunc', 'gemini-2.5-flash', 1, 1)")
      .run();

    const seenCaps: number[] = [];
    const seenThinking: Array<number | null | undefined> = [];
    const af: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        seenCaps.push(req.maxOutputTokens || 0);
        seenThinking.push(req.thinkingBudget);
        if (seenCaps.length === 1) {
          return {
            text: "## بخش کوتاه",
            finishReason: "MAX_TOKENS",
            truncated: true,
            promptTokens: 20,
            completionTokens: 2000,
            totalTokens: 2020,
            latencyMs: 10,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        return {
          text: makeRichPersianSectionMarkdown("پروتکل کامل بالینی", 4),
          finishReason: "STOP",
          truncated: false,
          promptTokens: 20,
          completionTokens: 800,
          totalTokens: 820,
          latencyMs: 15,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async () => ({ data: {} as any, raw: { text: "{}", promptTokens: 1, completionTokens: 1, totalTokens: 2, latencyMs: 1, estimatedCostUsd: 0, isCostEstimated: true } }),
    });

    const res = await executeWithFailover<string>({
      env,
      taskType: "article_drafting",
      structured: false,
      adapterFactory: af,
      sleepMs: async () => {},
      request: { systemPrompt: "article_writing", userPrompt: "write section", maxOutputTokens: 2000 },
    });

    assert.equal(seenCaps.length, 2, "Orchestrator must automatically retry once after output_truncated");
    assert.ok(seenCaps[1] > seenCaps[0], `Retry token cap (${seenCaps[1]}) must exceed initial cap (${seenCaps[0]})`);
    assert.equal(seenThinking[0], 0, "Editorial task article_drafting must default thinkingBudget to 0");
    assert.ok(res.output.includes("پروتکل کامل بالینی"));
  });

  it("Item 3: section-by-section Markdown drafting runs 1 section = 1 call = 1 hop, saves each section checkpoint, and resumes cleanly", async () => {
    const { db, env } = await setupSeededEnvWithProviders([
      { id: "p1", slug: "google-gemini", protocol: "gemini", modelId: "gemini-2.5-flash" },
    ]);
    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس",
      contentDepth: "short",
    });

    const threeSections = [
      { heading: "بخش اول تشخیص", keyPoints: ["نکته ۱"], targetWordCount: 380 },
      { heading: "بخش دوم انتخاب مواد", keyPoints: ["نکته ۲"], targetWordCount: 380 },
      { heading: "بخش سوم مراقبت و پیگیری", keyPoints: ["نکته ۳"], targetWordCount: 380 },
    ];
    const refs = makeTestRefs();

    await db.prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(JSON.stringify({ title: "پروتکل پوشش مستقیم پالپ با بیوسرامیک", englishQuery: "pulp capping bioceramic", categoryName: "اندودنتیکس", subcategory: "پالپ", angle: "بالینی", educationalObjective: "آموزش", searchIntent: "guide", keywords: ["پالپ"] }), jobId).run();
    await db.prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ query: "pulp", references: refs, sourcesQueried: ["PubMed"], sourcesUnavailable: [], hasConflictingEvidence: false, conflictSummary: "" }), jobId).run();
    await db.prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(JSON.stringify({ establishedFacts: ["مواد بیوسرامیک موفقیت بالایی دارند"], uncertainties: [], clinicalConsiderations: ["رابردم"], educationalGaps: [] }), jobId).run();
    await db.prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'outlining'")
      .bind(JSON.stringify({ title: "پروتکل پوشش مستقیم پالپ با بیوسرامیک", learningObjectives: ["۱"], sections: threeSections, includeTableOrChecklist: true, keyTakeaways: ["۱"] }), jobId).run();

    await db.prepare("UPDATE automation_settings SET min_word_count_standard = 700 WHERE id = 'default'").run();

    const calledHeadings: string[] = [];
    const af: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_m, req) => {
        assert.ok(req.systemPrompt.includes("Markdown ONLY"), "Stage 5 prompt must instruct Markdown-only output");
        const m = /Write section (\d+) of 3/.exec(req.systemPrompt);
        const idx = m ? Number(m[1]) - 1 : 0;
        const h = threeSections[idx].heading;
        calledHeadings.push(h);
        return {
          text: makeRichPersianSectionMarkdown(h, 6, idx),
          promptTokens: 50,
          completionTokens: 250,
          totalTokens: 300,
          latencyMs: 10,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (_m, req) => {
        if (req.systemPrompt.includes("seo_optimization")) {
          return {
            data: { slug: "pulp-capping-bioceramic", summary: "خلاصه بالینی پوشش پالپ با بیوسرامیک.", seoTitle: "پروتکل پوشش پالپ | اندودنتیکس", seoDescription: "راهنمای علمی پوشش مستقیم پالپ با بیوسرامیک.", seoKeywords: ["پالپ"], tags: ["اندودنتیکس"] } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        if (req.systemPrompt.includes("faq_generation")) {
          return {
            data: { faqs: [{ question: "آیا رابردم ضروری است؟", answer: "بله، ایزولاسیون کامل با رابردم پیش‌شرط موفقیت پوشش پالپ است." }] } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        if (req.systemPrompt.includes("article_editing") || req.systemPrompt.includes("article_expansion")) {
          const hm = /Section Heading: ([^\n]+)/.exec(req.userPrompt);
          const h = hm ? hm[1].trim() : "بخش تکمیلی";
          const { markdownToDentalfyBlocks } = await import("../src/dentalfy/content.ts");
          return {
            data: {
              title: h,
              blocks: markdownToDentalfyBlocks(makeRichPersianSectionMarkdown(h, 6), { allowImageSlots: false, idPrefix: "exp" }),
            } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 60, totalTokens: 70, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        return {
          data: {
            needsRevision: false, criticalFailures: [], unsupportedClaims: [], moderateIssues: [], minorImprovements: [], issues: [], persianIssues: [], seoIssues: [],
            genericityScore: 90, rubricScores: { scientificAccuracy: 90, practicalUsefulness: 90, originality: 88, completeness: 90, educationalClarity: 90, logicalStructure: 90, persianQuality: 90, seoQuality: 90 }, summary: "مناسب",
          } as any,
          raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    // Hop 1: maxSectionsPerHop = 1 -> drafts strictly Section 1, saves to section_progress_json, yields!
    const hop1 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: af,
      maxSectionsPerHop: 1,
      maxInvocationDurationMs: 60_000,
    });
    assert.equal(hop1.status, "queued");
    assert.equal(hop1.nextStep, "drafting");
    assert.deepEqual(calledHeadings, ["بخش اول تشخیص"]);

    const jobAfterHop1 = await db.prepare("SELECT section_progress_json FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    const savedCp1 = JSON.parse(jobAfterHop1.section_progress_json);
    assert.equal(savedCp1.completedSections.length, 1);
    assert.equal(savedCp1.completedSections[0].heading, "بخش اول تشخیص");

    // Hop 2: drafts strictly Section 2 without repeating Section 1!
    const hop2 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: af,
      maxSectionsPerHop: 1,
      maxInvocationDurationMs: 60_000,
    });
    assert.equal(hop2.status, "queued");
    assert.equal(hop2.nextStep, "drafting");
    assert.deepEqual(calledHeadings, ["بخش اول تشخیص", "بخش دوم انتخاب مواد"]);

    // Hop 3: drafts Section 3 and finishes Stages 5..11
    const hop3 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: af,
    });
    assert.equal(hop3.status, "completed");
    assert.deepEqual(calledHeadings, threeSections.map((s) => s.heading));
  });

  it("Item 4: DEPTH_PROFILES & migration 0015 min_word_count_standard/deep enforce >=80% ratios across all 4 depths", async () => {
    for (const key of ["short", "standard", "detailed", "comprehensive"] as const) {
      const profile = DEPTH_PROFILES[key];
      assert.ok(profile, `Missing DEPTH_PROFILE for ${key}`);
      const ratio = profile.minWords / profile.targetWords;
      assert.ok(ratio >= 0.8, `${key}: minWords (${profile.minWords}) / targetWords (${profile.targetWords}) = ${ratio.toFixed(2)} < 0.80`);
      assert.equal(getDepthProfile(key).key, key);
    }
    assert.equal(getDepthProfile("deep").key, "detailed");
    assert.equal(getDepthProfile("comprehensive").key, "comprehensive");

    const { db } = await setupSeededEnvWithProviders([]);
    const row = await db
      .prepare("SELECT min_word_count_standard, min_word_count_deep FROM automation_settings WHERE id = 'default'")
      .first<{ min_word_count_standard: number; min_word_count_deep: number }>();
    assert.ok(row);
    assert.ok(row.min_word_count_standard >= 1600, `min_word_count_standard must be >= 1600 (80% of 2000), got ${row.min_word_count_standard}`);
    assert.ok(row.min_word_count_deep >= 2560, `min_word_count_deep must be >= 2560 (80% of 3200), got ${row.min_word_count_deep}`);
  });

  it("Item 5: Master Prompt v2 omits precision-over-length phrase on fresh seed AND preserves custom v2+ prompts on re-seed", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
    await ensureAutomationSeedData(db);

    const active = await db
      .prepare("SELECT id, version_number, master_prompt, is_active FROM prompt_versions WHERE is_active = 1")
      .first<{ id: string; version_number: number; master_prompt: string; is_active: number }>();
    assert.ok(active);
    assert.equal(active.version_number, 2);
    assert.ok(!active.master_prompt.includes("دقت علمی و کاربرد واقعی بالینی بر طول مقاله اولویت دارد"), "Master Prompt v2 must not contain precision-over-length phrase");
    assert.ok(!active.master_prompt.includes("دقت بر طول مقاله اولویت دارد"));
    assert.ok(active.master_prompt.includes("قلاب بالینی"));

    // Custom v3 should never be overwritten on subsequent seed check
    const customRow = await saveNewMasterPromptVersion({
      db,
      masterPrompt: "قوانین اختصاصی نگارش دندانپزشکی با حداقل ۲۲۰۰ کلمه و استناد به منابع معتبر علمی در سطح بالینی.",
      seoInstructions: "سئو استاندارد دنتالفای",
      clinicalSafetyNotes: "اصول ایمنی بالینی",
      styleGuidelines: "نگارش فارسی روان و عمیق",
      targetAudience: "دندانپزشکان",
      language: "fa-IR",
      changeSummary: "پرامپت اختصاصی کلینیک v3",
      editorName: "Admin",
      autoActivate: true,
    });
    await ensureAutomationSeedData(db);
    const activeAfter = await db
      .prepare("SELECT id FROM prompt_versions WHERE is_active = 1")
      .first<{ id: string }>();
    assert.equal(activeAfter?.id, customRow.id);
  });

  it("Item 6: scoreTopicSpecificity rejects generic topics and Stage 1 rejects generic candidate before accepting specific clinical topic", async () => {
    const generic = scoreTopicSpecificity({
      title: "ایمپلنت دندان چیست و چه کاربردی دارد؟",
      englishQuery: "dental implant",
      angle: "مقدمه",
      keywords: ["ایمپلنت"],
    });
    assert.equal(generic.passed, false);
    assert.ok(generic.score < 55);

    const specific = scoreTopicSpecificity({
      title: "مدیریت پری‌ایمپلنتایتیس و دکانتامیناسیون سطح تیتانیوم در مولرهای فک پایین",
      englishQuery: "peri-implantitis titanium surface decontamination clinical protocol",
      subcategory: "پریودنتولوژی",
      angle: "مقایسه لیزر Er:YAG و جراحی رجنریتیو در کاهش پاکت پری‌ایمپلنت",
      educationalObjective: "انتخاب پروتکل دکانتامیناسیون بر اساس عمق نقص استخوانی",
      keywords: ["پری‌ایمپلنتایتیس", "دکانتامیناسیون", "جراحی رجنریتیو"],
    });
    assert.equal(specific.passed, true);
    assert.ok(specific.score >= 55);

    // Stage 1 integration: reject generic attempt 1 and accept specific attempt 2
    const { db, env } = await setupSeededEnvWithProviders([
      { id: "p1", slug: "google-gemini", protocol: "gemini", modelId: "gemini-2.5-flash" },
    ]);
    const jobId = await createArticleJob(db, { triggerType: "manual", categoryName: "اندودنتیکس" });

    let topicCalls = 0;
    const af: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: makeRichPersianSectionMarkdown("دکانتامیناسیون سطح ایمپلنت", 5), promptTokens: 10, completionTokens: 100, totalTokens: 110, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_m, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("topic_planning")) {
          topicCalls++;
          data =
            topicCalls === 1
              ? {
                  title: "ایمپلنت دندان چیست و چه مزایایی دارد",
                  englishQuery: "dental implant",
                  subcategory: "عمومی",
                  angle: "آشنایی کلی",
                  educationalObjective: "معرفی",
                  searchIntent: "general",
                  keywords: ["ایمپلنت"],
                }
              : {
                  title: "مقایسه روش‌های دکانتامیناسیون سطح ایمپلنت در درمان پری‌ایمپلنتایتیس",
                  englishQuery: "peri-implantitis surface decontamination laser vs curette",
                  subcategory: "جراحی ایمپلنت",
                  angle: "مقایسه کلینیکی پروتکل‌های شیمیایی و مکانیکی",
                  educationalObjective: "آموزش انتخاب روش پاکسازی بدون آسیب به رزوه تیتانیوم",
                  searchIntent: "clinical protocol",
                  keywords: ["پری‌ایمپلنتایتیس", "دکانتامیناسیون", "تیتانیوم"],
                };
        } else {
          data = {};
        }
        return { data, raw: { text: JSON.stringify(data), promptTokens: 10, completionTokens: 20, totalTokens: 30, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true } };
      },
    });

    // Yield right after Stage 1 (topic_selection) cleanly
    const step1Res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: af,
      maxStepsPerInvocation: 1,
      researchProviderOverride: { providers: { pubmed: async () => makeTestRefs(), europePmc: async () => [], crossref: async () => [], openalex: async () => [] } },
    });
    assert.equal(step1Res.status, "queued");
    assert.equal(step1Res.nextStep, "research");
    assert.equal(topicCalls, 2, "Stage 1 must regenerate when attempt 1 is generic");

    const rejected = await db
      .prepare("SELECT status, rejection_reason FROM topic_candidates WHERE title LIKE '%ایمپلنت دندان چیست%'")
      .first<{ status: string; rejection_reason: string }>();
    assert.equal(rejected?.status, "rejected");
  });

  it("Item 7: PubMed efetch parser extracts full <AbstractText> sections and buildSectionEvidencePackets delivers Markdown tables to Stage 5", async () => {
    const sampleXml = `
      <PubmedArticleSet>
        <PubmedArticle>
          <MedlineCitation>
            <PMID>39887766</PMID>
            <Article>
              <Abstract>
                <AbstractText Label="METHODS">Forty molars with reversible pulpitis were treated using rubber dam isolation.</AbstractText>
                <AbstractText Label="RESULTS">24-month vital pulp survival reached 93.4% in the Biodentine cohort.</AbstractText>
              </Abstract>
            </Article>
          </MedlineCitation>
        </PubmedArticle>
      </PubmedArticleSet>
    `;
    const parsed = parsePubMedEfetchXml(sampleXml);
    assert.ok(parsed["39887766"]?.abstractSnippet?.includes("METHODS:"));
    assert.ok(parsed["39887766"]?.abstractSnippet?.includes("93.4%"));

    const packets = buildSectionEvidencePackets(
      [{ heading: "مقایسه Biodentine و MTA در پوشش مستقیم پالپ", keyPoints: ["نرخ بقا"], referenceIndices: [1, 2] }],
      makeTestRefs()
    );
    assert.equal(packets.length, 1);
    assert.ok(packets[0].formattedEvidence.includes("جدول شواهد بخش:"));
    assert.ok(packets[0].formattedEvidence.includes("| ردیف | مطالعه و سال |"));
    assert.ok(packets[0].formattedEvidence.includes("93.4%"));
  });

  it("Item 8: Stage 6 reviews sections individually and Stage 7 rewrites ONLY the flagged section even on 2-section articles", async () => {
    const { db, env } = await setupSeededEnvWithProviders([
      { id: "p-rev", slug: "google-gemini", protocol: "gemini", modelId: "gemini-2.5-flash" },
    ]);
    await db.prepare("UPDATE automation_settings SET min_word_count_standard = 500 WHERE id = 'default'").run();

    const jobId = await createArticleJob(db, { triggerType: "manual", categoryName: "اندودنتیکس", contentDepth: "short" });
    const refs = makeTestRefs();

    const strongSecMarkdown = makeRichPersianSectionMarkdown("بخش اول قوی و مستند", 9, 0);
    const weakSecMarkdown = "## بخش دوم نیازمند اصلاح\n\nدر دنیای امروز پالپوتومی موضوع مهمی است و باید توجه کرد.\n";
    const { markdownToDentalfyBlocks } = await import("../src/dentalfy/content.ts");
    const draftBlocks: DentalfyBlock[] = [
      ...markdownToDentalfyBlocks(strongSecMarkdown, { allowImageSlots: false, idPrefix: "s1" }),
      ...markdownToDentalfyBlocks(weakSecMarkdown, { allowImageSlots: false, idPrefix: "s2" }),
    ];

    await db.prepare("UPDATE job_steps SET status='completed', execution_state='completed', output_json=? WHERE job_id=? AND step_name='topic_selection'")
      .bind(JSON.stringify({ title: "پالپوتومی نسبی در دندان‌های دائمی", englishQuery: "partial pulpotomy permanent molars", categoryName: "اندودنتیکس", subcategory: "پالپ", angle: "تکنیک", educationalObjective: "آموزش", searchIntent: "guide", keywords: ["پالپوتومی"] }), jobId).run();
    await db.prepare("UPDATE job_steps SET status='completed', execution_state='completed', output_json=? WHERE job_id=? AND step_name='research'")
      .bind(JSON.stringify({ query: "pulpotomy", references: refs, sourcesQueried: ["PubMed"], sourcesUnavailable: [], hasConflictingEvidence: false, conflictSummary: "" }), jobId).run();
    await db.prepare("UPDATE job_steps SET status='completed', execution_state='completed', output_json=? WHERE job_id=? AND step_name='research_synthesis'")
      .bind(JSON.stringify({ establishedFacts: ["پالپوتومی نسبی نرخ بقای بالایی دارد"], uncertainties: [], clinicalConsiderations: [], educationalGaps: [] }), jobId).run();
    await db.prepare("UPDATE job_steps SET status='completed', execution_state='completed', output_json=? WHERE job_id=? AND step_name='outlining'")
      .bind(JSON.stringify({ title: "پالپوتومی نسبی در دندان‌های دائمی", learningObjectives: ["۱"], sections: [{ heading: "بخش اول قوی و مستند", keyPoints: ["۱"] }, { heading: "بخش دوم نیازمند اصلاح", keyPoints: ["۲"] }], includeTableOrChecklist: false, keyTakeaways: ["۱"] }), jobId).run();
    await db.prepare("UPDATE job_steps SET status='completed', execution_state='completed', output_json=? WHERE job_id=? AND step_name='drafting'")
      .bind(JSON.stringify({
        title: "پالپوتومی نسبی در دندان‌های دائمی",
        slug: "partial-pulpotomy-permanent-molars",
        summary: "مرور بالینی پروتکل پالپوتومی نسبی در مولرهای دائمی.",
        seoTitle: "پالپوتومی نسبی در مولرهای دائمی",
        seoDescription: "راهنمای علمی پالپوتومی نسبی بر پایه شواهد.",
        seoKeywords: ["پالپوتومی"],
        tags: ["اندودنتیکس"],
        blocks: draftBlocks,
        citedReferenceIndices: [1, 2],
      }), jobId).run();

    const reviewedHeadings: string[] = [];
    const revisedHeadings: string[] = [];
    const af: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_m, req) => {
        if (req.systemPrompt.includes("medical_evidence_review")) {
          const hm = /Heading: ([^\n]+)/.exec(req.userPrompt);
          const h = hm ? hm[1].trim() : "";
          reviewedHeadings.push(h);
          const isWeak = h.includes("نیازمند اصلاح");
          return {
            data: {
              needsRevision: isWeak,
              criticalFailures: [],
              unsupportedClaims: [],
              moderateIssues: isWeak ? ["بخش کوتاه و حاوی کلیشه است"] : [],
              minorImprovements: [],
              issues: isWeak ? ["بازنویسی لازم"] : [],
              persianIssues: [],
              seoIssues: [],
              genericityScore: isWeak ? 55 : 92,
              rubricScores: { scientificAccuracy: 90, practicalUsefulness: 88, originality: 88, completeness: isWeak ? 70 : 90, educationalClarity: 88, logicalStructure: 90, persianQuality: 90, seoQuality: 88 },
              summary: h,
            } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        if (req.systemPrompt.includes("article_editing")) {
          const hm = /Section Heading: ([^\n]+)/.exec(req.userPrompt);
          const h = hm ? hm[1].trim() : "";
          revisedHeadings.push(h);
          return {
            data: {
              title: h,
              blocks: markdownToDentalfyBlocks(makeRichPersianSectionMarkdown("بخش دوم نیازمند اصلاح", 9, 1), { allowImageSlots: false, idPrefix: "rev" }),
            } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 80, totalTokens: 90, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        return { data: {} as any, raw: { text: "{}", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true } };
      },
    });

    const pipeRes = await runArticleJobPipeline({ env, jobId, adapterFactory: af });
    assert.equal(pipeRes.status, "completed");
    assert.equal(reviewedHeadings.length, 2, "Stage 6 must review each H2 section individually");
    assert.deepEqual(revisedHeadings, ["بخش دوم نیازمند اصلاح"], "Stage 7 must rewrite ONLY flagged section even on 2-section article");

    const jobRow = await db.prepare("SELECT section_reviews_json FROM article_jobs WHERE id = ?").bind(jobId).first<{ section_reviews_json: string }>();
    assert.ok(jobRow);
    const parsedReviews = JSON.parse(jobRow.section_reviews_json);
    assert.equal(parsedReviews.length, 2);
  });

  it("Item 9: Workers AI flux-1-schnell fallback uploads generated image with Persian AI caption and enforces daily cap", async () => {
    const { env, uploadedMedia } = await setupSeededEnvWithProviders([]);
    const validPng = makeMinimalValidPng(1024, 768);
    let aiModelCalled = "";
    env.AI = {
      run: async (model: string) => {
        aiModelCalled = model;
        return validPng;
      },
    };

    // 9a. Direct Workers AI fallback with daily cap = 1
    const gen1 = await generateFallbackImageWithWorkersAi({
      env,
      jobId: "job-img-1",
      title: "ترمیم دندان خلفی",
      queries: ["composite posterior molar bonding"],
      hardMinWidth: 512,
      hardMinHeight: 420,
      maxDailyImages: 1,
    });
    assert.equal(gen1.ok, true);
    if (gen1.ok) {
      assert.equal(aiModelCalled, WORKERS_AI_IMAGE_MODEL);
      assert.ok(gen1.caption.includes(AI_GENERATED_IMAGE_CAPTION));
      assert.ok(
        uploadedMedia.some(
          (m) => m.title.includes("تولیدشده با هوش مصنوعی") && m.title.includes("غیرکلینیکی")
        )
      );
    }

    // 9b. Second call same day hits daily cap cleanly
    const gen2 = await generateFallbackImageWithWorkersAi({
      env,
      jobId: "job-img-2",
      title: "ترمیم دندان خلفی",
      queries: ["composite posterior molar bonding"],
      hardMinWidth: 512,
      hardMinHeight: 420,
      maxDailyImages: 1,
    });
    assert.equal(gen2.ok, false);
    if (!gen2.ok) {
      assert.equal(gen2.code, "WORKERS_AI_DAILY_CAP_REACHED");
    }
    assert.equal(DEFAULT_MAX_WORKERS_AI_IMAGES_PER_DAY, 40);

    // 9c. acquireAndUploadFeaturedImage triggers Workers AI when all stock searches return empty
    const featRes = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-img-3",
      title: "ایزولاسیون رابردم در اندودنتیکس",
      summary: "پروتکل بالینی رابردم",
      categoryName: "اندودنتیکس",
      maxWorkersAiImagesPerDay: 5,
      externalFetchFn: async () => new Response(JSON.stringify({ results: [], photos: [], hits: [], query: { pages: {} } }), { status: 200 }),
    });
    assert.equal(featRes.status, "uploaded");
    assert.equal(featRes.selectedProvider, "workers_ai");
    assert.ok(featRes.caption?.includes(AI_GENERATED_IMAGE_CAPTION));
    assert.ok(featRes.attributionNote?.includes(AI_GENERATED_IMAGE_CAPTION));
  });

  it("Item 10: image_relevance_check checks at most top <=2 candidates per search and falls back deterministically on daily cap", async () => {
    assert.equal(MAX_VISION_CHECKS_PER_SEARCH, 2);
    assert.equal(DEFAULT_MAX_VISION_CHECKS_PER_DAY, 30);

    const { db, env } = await setupSeededEnvWithProviders([
      { id: "p-vis", slug: "google-gemini", protocol: "gemini", modelId: "gemini-2.5-flash" },
    ]);
    await db
      .prepare("UPDATE provider_models SET supports_vision = 1 WHERE provider_id = 'p-vis'")
      .run();
    await db
      .prepare("INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled) VALUES ('rt-vis', 'image_relevance_check', 'p-vis', 'gemini-2.5-flash', 1, 1)")
      .run();

    let visionCalls = 0;
    const makeUniquePng = (salt: number) => {
      const buf = makeMinimalValidPng(1024, 768);
      buf[120] = salt;
      return buf;
    };
    let searchBatch = 1;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [1, 2, 3, 4].map((n) => ({
              id: `ov-${searchBatch}-${n}`,
              url: `https://images.example.org/dental-macro-${searchBatch}-${n}.png`,
              title: `dental rubber dam clinical procedure ${searchBatch}-${n}`,
              width: 1024,
              height: 768,
              license: "cc0",
            })),
          }),
          { status: 200 }
        );
      }
      if (url.includes("images.example.org/dental-macro-")) {
        const m = /dental-macro-(\d+)-(\d+)\.png/.exec(url);
        const salt = m ? Number(m[1]) * 10 + Number(m[2]) : 1;
        return new Response(makeUniquePng(salt).slice().buffer, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
    };

    // Vision rejects top-2 candidates, so candidate #3 is accepted deterministically WITHOUT extra vision calls (> 2)
    const af: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "{}", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_m, req) => {
        if (req.systemPrompt.includes("dental editorial visual reviewer")) {
          visionCalls++;
          return {
            data: { relevant: false, confidence: 0.9, reason: "off-topic" } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        return { data: {} as any, raw: { text: "{}", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true } };
      },
    });

    const res = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-vis-1",
      title: "rubber dam clinical procedure",
      summary: "dental clinical rubber dam isolation",
      categoryName: "اندودنتیکس",
      externalFetchFn: mockFetch,
      adapterFactory: af,
    });
    assert.equal(res.status, "uploaded");
    assert.ok(visionCalls <= MAX_VISION_CHECKS_PER_SEARCH, `Expected visionCalls <= 2, got ${visionCalls}`);

    // Now simulate daily cap already full (30/30) -> visionCalls stays 0 on next search!
    searchBatch = 2;
    const todayKey = new Date().toISOString().slice(0, 10);
    await db
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('image_vision_daily_usage', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
      )
      .bind(JSON.stringify({ dateUtc: todayKey, count: 30 }))
      .run();

    const prevVisionCalls = visionCalls;
    const resCapped = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-vis-2",
      title: "rubber dam isolation",
      summary: "clinical macro view",
      categoryName: "اندودنتیکس",
      externalFetchFn: mockFetch,
      adapterFactory: af,
    });
    assert.equal(resCapped.status, "uploaded");
    assert.equal(visionCalls, prevVisionCalls, "Must silently fall back to deterministic ranking when vision daily cap is reached");
  });

  it("Item 11: stored model plan enforces strict rank priority + pinned, logs Persian rank-1 skip, and cron escalates failed/stuck jobs to needs_review", async () => {
    const { db, env } = await setupSeededEnvWithProviders([
      { id: "p-pref", slug: "google-gemini", protocol: "gemini", modelId: "preferred-low-score" },
      { id: "p-auto", slug: "openai", protocol: "openai_compatible", modelId: "auto-high-score" },
    ]);

    // Give p-auto higher raw health_score (99) & p-pref lower score (60)
    await db.prepare("UPDATE model_health SET health_score = 99 WHERE provider_id = 'p-auto'").run();
    await db.prepare("UPDATE model_health SET health_score = 60 WHERE provider_id = 'p-pref'").run();
    await db
      .prepare(
        `INSERT INTO task_model_preferences (id, task_key, provider_id, model_id, preference_mode, priority_rank, assigned_by, is_enabled)
         VALUES ('pref-1', 'topic_planning', 'p-pref', 'preferred-low-score', 'preferred', 1, 'manual', 1)`
      )
      .run();

    const plan = await selectModelCandidatesForTask(db, "topic_planning");
    assert.equal(plan.candidates[0].modelId, "preferred-low-score", "Lower-scoring rank-1 preference MUST outrank higher-scoring auto candidate");

    // Verify pinned mode also puts rank first
    await db.prepare("UPDATE task_model_preferences SET preference_mode = 'pinned' WHERE id = 'pref-1'").run();
    const pinnedPlan = await selectModelCandidatesForTask(db, "topic_planning");
    assert.equal(pinnedPlan.candidates[0].preferenceMode, "pinned");

    // Put p-pref in cooldown -> rank-1 skip triggers Persian job_logs entry & runs p-auto
    const futureIso = new Date(Date.now() + 600_000).toISOString();
    await db.prepare("UPDATE model_health SET cooldown_until = ? WHERE provider_id = 'p-pref'").bind(futureIso).run();

    const jobId = await createArticleJob(db, { triggerType: "manual", categoryName: "اندودنتیکس" });
    const af: AdapterFactory = () => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "{}", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async () => ({
        data: { title: "تست انتخاب مدل", englishQuery: "dental caries diagnosis", subcategory: "ترمیم", angle: "بالینی", educationalObjective: "آموزش", searchIntent: "guide", keywords: ["پوسیدگی"] } as any,
        raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
      }),
    });

    const orchRes = await executeWithFailover<any>({
      env,
      taskType: "topic_planning",
      jobId,
      structured: true,
      adapterFactory: af,
      request: { systemPrompt: "topic_planning", userPrompt: "topic", maxOutputTokens: 400 },
    });
    assert.equal(orchRes.modelId, "auto-high-score");

    const skipLog = await db
      .prepare("SELECT message FROM job_logs WHERE job_id = ? AND error_type = 'preferred_model_skipped'")
      .bind(jobId)
      .first<{ message: string }>();
    assert.ok(skipLog?.message.includes("رد شدن مدل ترجیحی ردیف 1"), `Expected Persian rank-1 skip log, got: ${skipLog?.message}`);

    // Escalation via cron / recoverWaitingJobs for stale waiting_for_provider > 6h & failed_quality_threshold
    const jStuck = await createArticleJob(db, { triggerType: "manual" });
    const sevenHoursAgo = new Date(Date.now() - 7 * 3600_000).toISOString();
    await db
      .prepare("UPDATE article_jobs SET status = 'waiting_for_provider', updated_at = ? WHERE id = ?")
      .bind(sevenHoursAgo, jStuck)
      .run();

    const esc = await escalateNeedsReviewJobs(env, { now: new Date() });
    assert.ok(esc.escalatedJobIds.includes(jStuck));
    const escalatedRow = await db
      .prepare("SELECT status, needs_review_reason, needs_review_at FROM article_jobs WHERE id = ?")
      .bind(jStuck)
      .first<{ status: string; needs_review_reason: string; needs_review_at: string }>();
    assert.equal(escalatedRow?.status, "needs_review");
    assert.ok(Boolean(escalatedRow?.needs_review_reason));
    assert.ok(Boolean(escalatedRow?.needs_review_at));
  });

  it("Item 12: independent reviewer excludes Stage 5 writer model when >1 healthy model exists, and falls back when only 1 model exists", async () => {
    const { db, env } = await setupSeededEnvWithProviders([
      { id: "p-writer", slug: "google-gemini", protocol: "gemini", modelId: "writer-model" },
      { id: "p-reviewer", slug: "openai", protocol: "openai_compatible", modelId: "independent-reviewer" },
    ]);

    const jobId = await createArticleJob(db, { triggerType: "manual" });
    let usedModel = "";
    const af: AdapterFactory = (cfg) => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "{}", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (modelId) => {
        usedModel = `${cfg.id}::${modelId}`;
        return {
          data: {
            needsRevision: false, criticalFailures: [], unsupportedClaims: [], moderateIssues: [], minorImprovements: [], issues: [], persianIssues: [], seoIssues: [],
            rubricScores: { scientificAccuracy: 90, practicalUsefulness: 90, originality: 90, completeness: 90, educationalClarity: 90, logicalStructure: 90, persianQuality: 90, seoQuality: 90 },
            summary: "ok",
          } as any,
          raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    // Give writer higher score so without exclusion writer would win
    await db.prepare("UPDATE model_health SET health_score = 99 WHERE provider_id = 'p-writer'").run();
    await db.prepare("UPDATE model_health SET health_score = 80 WHERE provider_id = 'p-reviewer'").run();

    await executeWithFailover({
      env,
      taskType: "medical_evidence_review",
      jobId,
      structured: true,
      preferExcludeModelKeys: ["p-writer::writer-model"],
      adapterFactory: af,
      request: { systemPrompt: "medical_evidence_review", userPrompt: "section", maxOutputTokens: 500 },
    });
    assert.equal(usedModel, "p-reviewer::independent-reviewer", "Reviewer MUST choose independent model when >1 healthy model exists");

    // Disable p-reviewer -> fallback MUST still allow p-writer rather than crashing when only 1 healthy model exists
    await db.prepare("UPDATE providers SET is_enabled = 0 WHERE id = 'p-reviewer'").run();
    await executeWithFailover({
      env,
      taskType: "medical_evidence_review",
      jobId,
      structured: true,
      preferExcludeModelKeys: ["p-writer::writer-model"],
      adapterFactory: af,
      request: { systemPrompt: "medical_evidence_review", userPrompt: "section", maxOutputTokens: 500 },
    });
    assert.equal(usedModel, "p-writer::writer-model", "Must fall back cleanly to sole available model when no independent model exists");
  });
});
