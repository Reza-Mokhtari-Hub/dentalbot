import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { selectModelCandidatesForTask } from "../src/ai/selection.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { saveAuthorCredentials } from "../src/dentalfy/authorAuth.ts";
import { checkDentalfyMediaUploadPreflight } from "../src/dentalfy/client.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import {
  acquireAndUploadFeaturedImage,
  generateSmartImageQueriesWithAi,
  sanitizeClinicalImageQuery,
} from "../src/media/featuredImage.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { createBotSession, syncEnvBootstrapAdmin } from "../src/security/auth.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { DentalfyBlock, WorkerEnv } from "../src/types.ts";

const MASTER_KEY = "test-master-key-phase3-images-32b!!";
const HMAC_SECRET = "test-hmac-secret-phase3-images";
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

function toBody(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function makeValidJpegBytes(width = 1400, height = 800, salt = 5): Uint8Array {
  const bytes = new Uint8Array(640);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  bytes[4] = 0x00;
  bytes[5] = 0x10;
  bytes[20] = 0xff;
  bytes[21] = 0xc0;
  bytes[22] = 0x00;
  bytes[23] = 0x11;
  bytes[24] = 8;
  bytes[25] = (height >>> 8) & 0xff;
  bytes[26] = height & 0xff;
  bytes[27] = (width >>> 8) & 0xff;
  bytes[28] = width & 0xff;
  for (let i = 40; i < bytes.length; i++) {
    bytes[i] = (i * 19 + salt * 37) & 0xff;
  }
  return bytes;
}

function makeRichClinicalText(topic: string, wordsTarget: number, seedOffset = 1): string {
  const chunks = [
    `در ارزیابی بالینی ${topic}، پایش ضخامت عاج باقی‌مانده و کنترل رطوبت با رابردم پیش‌شرط کلیدی دوام ترمیم محسوب می‌شود.`,
    `مطالعات کوهورت نشان می‌دهد استفاده از سمان‌های بیوسرامیک سیلیکات کلسیم پس از هموستاز زیر ۵ دقیقه پل عاجی همگن‌تری می‌سازد.`,
    `هنگام آماده‌سازی حفره کلاس دو در پرمولرها و مولرها، تنظیم ماتریکس سکشنال و گوه آناتومیک از اورهنگ جینجیوال پیشگیری می‌کند.`,
    `نوردهی دقیق دستگاه لایت‌کیور با شدت ۱۰۰۰ میلی‌وات بر سانتی‌متر مربع و قرارگیری نوک لایت‌گاید عمود بر سطح باعث پلیمریزاسیون کامل‌تر می‌شود.`,
    `در پیگیری‌های ۶ و ۱۲ ماهه، آزمون حرارتی سرما و ارزیابی رادیوگرافیک پری‌اپیکال برای رد نکروز بی‌علامت و تحلیل ریشه ضروری است.`,
    `به‌کارگیری لوپ بزرگنمایی ۳.۵ برابر امکان تشخیص ترک‌های ریز مینایی و باقی‌مانده پوسیدگی نرم را در ناحیه DEJ به‌طور محسوسی بهبود می‌بخشد.`,
  ];
  const out: string[] = [];
  let words = 0;
  let i = 0;
  while (words < wordsTarget) {
    const sentence = `${chunks[(i + seedOffset) % chunks.length]} (گام بالینی ${i + 1 + seedOffset}).`;
    out.push(sentence);
    words += sentence.split(/\s+/).filter(Boolean).length;
    i++;
  }
  return out.join(" ");
}

function buildValidLongArticleBlocks(options?: { includeInlineSlots?: boolean; thinFirstSection?: boolean }): DentalfyBlock[] {
  const sec1Words = options?.thinFirstSection ? 35 : 340;
  const sec2Words = 340;
  const sec3Words = 340;
  const sec4Words = 340;
  const sec5Words = 340;
  const sec6Words = 340;

  const blocks: DentalfyBlock[] = [
    {
      id: "lead-1",
      type: "text",
      value: makeRichClinicalText("درمان پالپ زنده و ترمیم دندان‌های خلفی", 70, 0),
    },
    { id: "h-1", type: "heading", value: { level: "h2", text: "ایزولاسیون رابردم و کنترل خونریزی پالپ" } },
    { id: "p-1", type: "text", value: makeRichClinicalText("ایزولاسیون رابردم در درمان ریشه", sec1Words, 1) },
  ];

  if (options?.includeInlineSlots) {
    blocks.push({
      id: "slot-1",
      type: "image_slot",
      value: {
        query: "rubber dam isolation molar",
        altFa: "ایزولاسیون دندان مولر با رابردم حین درمان ریشه",
        captionFa: "شکل ۱: ایزولاسیون کامل با رابردم برای کنترل رطوبت",
      },
    } as DentalfyBlock);
  }

  blocks.push(
    { id: "h-2", type: "heading", value: { level: "h2", text: "کاربرد MTA و بایودنتین در پالپ‌کپینگ" } },
    { id: "p-2", type: "text", value: makeRichClinicalText("پوشش مستقیم پالپ با MTA", sec2Words, 2) }
  );

  if (options?.includeInlineSlots) {
    blocks.push({
      id: "slot-2",
      type: "image_slot",
      value: {
        query: "MTA pulp capping radiograph",
        altFa: "رادیوگرافی درمان پوشش پالپ با MTA",
        captionFa: "شکل ۲: نمای رادیوگرافیک ماده بیوسرامیک",
      },
    } as DentalfyBlock);
  }

  blocks.push(
    { id: "h-3", type: "heading", value: { level: "h2", text: "آماده‌سازی حفره و انتخاب سیستم ادهزیو" } },
    { id: "p-3", type: "text", value: makeRichClinicalText("باندینگ یونیورسال در عاج عمقی", sec3Words, 3) },
    { id: "h-4", type: "heading", value: { level: "h2", text: "تکنیک لایه‌گذاری رزین کامپوزیت" } },
    { id: "p-4", type: "text", value: makeRichClinicalText("ترمیم کامپوزیت خلفی", sec4Words, 4) },
    { id: "h-5", type: "heading", value: { level: "h2", text: "سناریوی بالینی فرضی و مدیریت خطاهای کنار یونیت" } },
    {
      id: "p-5",
      type: "text",
      value:
        `سناریوی بالینی فرضی: بیمار ۳۴ ساله با پوسیدگی عمیق در مولر اول مندیبل و پاسخ طبیعی به تست سرما مراجعه می‌کند. ${makeRichClinicalText("پایش کنار یونیت", sec5Words, 5)}`,
    },
    { id: "h-6", type: "heading", value: { level: "h2", text: "پروتکل پیگیری دوره‌ای و محدودیت شواهد" } },
    {
      id: "p-6",
      type: "text",
      value: `با وجود نرخ موفقیت بالا، شواهد بلندمدت بالای ۵ سال برای برخی سمان‌های نوین همچنان محدود است. ${makeRichClinicalText("پایش دوره‌ای رادیوگرافیک", sec6Words, 6)}`,
    },
    {
      id: "tbl-1",
      type: "html",
      value: {
        code: "<table><thead><tr><th>ماده بیوسرامیک</th><th>زمان گیرش اولیه</th><th>ریسک تغییر رنگ</th></tr></thead><tbody><tr><td>MTA</td><td>۱۵ تا ۳۰ دقیقه</td><td>متوسط تا بالا</td></tr><tr><td>بایودنتین</td><td>۱۲ دقیقه</td><td>بسیار کم</td></tr></tbody></table>",
      },
    },
    {
      id: "list-faq",
      type: "list",
      value: {
        listType: "ordered",
        items: [
          "آیا هموستاز بالای ۵ دقیقه مانع پوشش مستقیم پالپ است؟ بله، تداوم خونریزی نشانه التهاب غیرقابل برگشت است.",
          "چه زمان رادیوگرافی پیگیری انجام شود؟ در فواصل ۳، ۶ و ۱۲ ماه توصیه می‌شود.",
        ],
      },
    }
  );

  return blocks;
}

async function setupPhase3Env(opts?: { authMode?: "author_session" | "automation_token"; connectAuthor?: boolean }) {
  const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
  await ensureAutomationSeedData(db, { dentalfyBaseUrl: "https://dentalfy.ir" });

  await db
    .prepare("UPDATE automation_settings SET quality_threshold = 65, auto_publish_enabled = 0, min_word_count_standard = 1600, min_word_count_deep = 2400 WHERE id = 'default'")
    .run();

  const encKey = await encryptSecret("secret-ai-key-phase3-test", MASTER_KEY);
  await db
    .prepare(
      `INSERT INTO providers (id, name, slug, protocol, base_url, encrypted_api_key, key_iv, key_mask, billing_tier, is_enabled)
       VALUES ('p-phase3', 'Phase3AI', 'phase3-ai', 'openai_compatible', 'https://api.example.com/v1', ?, ?, 'sec***p3', 'free_tier', 1)`
    )
    .bind(encKey.ciphertext, encKey.iv)
    .run();

  await db
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, supports_vision, supports_embeddings, context_window)
       VALUES
         ('pm-text', 'p-phase3', 'model-text-only', 'Text Clinical Model', 1, 1, 1, 0, 0, 65536),
         ('pm-vision', 'p-phase3', 'model-vision-pro', 'Vision Clinical Model', 1, 1, 1, 1, 0, 65536)`
    )
    .run();

  for (const t of ["image_query_generation", "article_expansion", "article_editing", "content_review"]) {
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
         VALUES (?, ?, 'p-phase3', 'model-text-only', 1, 1)`
      )
      .bind(`rt-${t}`, t)
      .run();
  }
  await db
    .prepare(
      `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
       VALUES ('rt-vision', 'image_relevance_check', 'p-phase3', 'model-vision-pro', 1, 1)`
    )
    .run();

  const authMode = opts?.authMode ?? "author_session";
  const connectAuthor = opts?.connectAuthor ?? (authMode === "author_session");

  await db.prepare("UPDATE author_connections SET auth_mode = ? WHERE id = 'default'").bind(authMode).run();

  const env: WorkerEnv = {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
    DENTALFY_BASE_URL: "https://dentalfy.ir",
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_token_phase3",
    BOT_ADMIN_USERNAME: "admin",
    BOT_ADMIN_PASSWORD: "AdminPassword!2026",
  };

  if (connectAuthor) {
    await saveAuthorCredentials(env, {
      email: "author@dentalfy.ir",
      password: "super-secret-author-password",
      dentalfyBaseUrl: "https://dentalfy.ir",
      authMode: "author_session",
    });
    const encSess = await encryptSecret(
      JSON.stringify({
        token: "author-session-token-phase3",
        cookieHeader: "dentalfy_sid=phase3-cookie",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
      MASTER_KEY
    );
    await db
      .prepare(
        `UPDATE author_connections
         SET encrypted_session_json = ?, session_iv = ?, session_expires_at = ?,
             connection_status = 'connected', author_id = 'author-p3', author_name = 'دکتر محمدی',
             author_role = 'author', author_permissions_json = '["posts:create","media:upload"]'
         WHERE id = 'default'`
      )
      .bind(encSess.ciphertext, encSess.iv, new Date(Date.now() + 86_400_000).toISOString())
      .run();
  }

  await syncEnvBootstrapAdmin(env);
  const adminUser = await db.prepare("SELECT id FROM bot_users WHERE username = 'admin'").first<any>();
  const session = await createBotSession(db, adminUser.id, "phase3-test", 24);
  return { db, env, sessionToken: session.sessionToken };
}

function sampleVerifiedRefs() {
  return [
    {
      title: "Calcium silicate cements for direct pulp capping in mature molars: randomized controlled trial",
      authors: "Hosseini S, Rezaei M",
      journal: "Journal of Endodontics",
      year: "2025",
      doi: "10.1016/j.joen.2025.03.001",
      pmid: "39500111",
      url: "https://pubmed.ncbi.nlm.nih.gov/39500111/",
      sourceProvider: "pubmed" as const,
      studyType: "Randomized Controlled Trial",
      evidenceRank: 96,
      verified: true,
      abstractSnippet: "Direct pulp capping with Biodentine achieved 93% clinical success under rubber dam isolation.",
    },
    {
      title: "Rubber dam isolation effects on adhesive restoration longevity",
      authors: "Wang Y, Chen L",
      journal: "Operative Dentistry",
      year: "2024",
      doi: "10.2341/opdent.2024.112",
      pmid: "38900222",
      url: "https://pubmed.ncbi.nlm.nih.gov/38900222/",
      sourceProvider: "pubmed" as const,
      studyType: "Systematic Review",
      evidenceRank: 94,
      verified: true,
      abstractSnippet: "Rubber dam isolation significantly improves bond durability in posterior composite restorations.",
    },
  ];
}

async function seedCompletedStages1To10(
  db: WorkerEnv["DB"],
  jobId: string,
  blocks: DentalfyBlock[],
  wordCountOverride?: number
) {
  const title = "ایزولاسیون رابردم و پوشش مستقیم پالپ با MTA و بایودنتین";
  const slug = "rubber-dam-pulp-capping-mta-guide";
  const refs = sampleVerifiedRefs();
  const articleObj = {
    title,
    slug,
    summary: "راهنمای علمی و بالینی کاربرد ایزولاسیون رابردم و سمان‌های بیوسرامیک در پوشش مستقیم پالپ مولرها.",
    seoTitle: "ایزولاسیون رابردم و پوشش پالپ با MTA | دنتالفای",
    seoDescription: "بررسی پروتکل گام‌به‌گام ایزولاسیون رابردم و پوشش مستقیم پالپ با سمان‌های بیوسرامیک بر پایه شواهد.",
    seoKeywords: ["رابردم", "پوشش پالپ", "MTA", "بایودنتین"],
    tags: ["اندودنتیکس", "ترمیمی"],
    blocks,
    citedReferenceIndices: [1, 2],
  };

  const wc = wordCountOverride ?? 2150;
  const sectionWordCounts = [
    { heading: "ایزولاسیون رابردم و کنترل خونریزی پالپ", wordCount: 340 },
    { heading: "کاربرد MTA و بایودنتین در پالپ‌کپینگ", wordCount: 340 },
    { heading: "آماده‌سازی حفره و انتخاب سیستم ادهزیو", wordCount: 340 },
    { heading: "تکنیک لایه‌گذاری رزین کامپوزیت", wordCount: 340 },
    { heading: "سناریوی بالینی فرضی و مدیریت خطاهای کنار یونیت", wordCount: 340 },
    { heading: "پروتکل پیگیری دوره‌ای و محدودیت شواهد", wordCount: 340 },
  ];

  await db
    .prepare(
      `UPDATE article_jobs
       SET title = ?, slug = ?, summary = ?, category_name = ?, word_count = ?,
           target_word_count = 2000, content_depth = 'standard',
           section_word_counts_json = ?, references_json = ?
       WHERE id = ?`
    )
    .bind(title, slug, articleObj.summary, "درمان ریشه (اندودانتیکس)", wc, JSON.stringify(sectionWordCounts), JSON.stringify(refs), jobId)
    .run();

  const stages: Array<[string, unknown]> = [
    [
      "topic_selection",
      {
        title,
        englishQuery: "rubber dam isolation pulp capping MTA",
        categoryName: "درمان ریشه (اندودانتیکس)",
        subcategory: "درمان پالپ زنده",
        angle: "ایزولاسیون رابردم و مقایسه MTA و بایودنتین",
        educationalObjective: "پروتکل عملی پوشش پالپ",
        searchIntent: "vital pulp therapy guideline",
        keywords: ["رابردم", "MTA", "بایودنتین"],
      },
    ],
    ["research", { references: refs, sourcesQueried: ["pubmed"] }],
    ["research_synthesis", { establishedFacts: ["ایزولاسیون رابردم و بیوسرامیک‌ها بقای پالپ را افزایش می‌دهند."] }],
    [
      "outlining",
      {
        title,
        sections: sectionWordCounts.map((s) => ({ heading: s.heading, subheadings: [], keyPoints: ["نکات کلینیکی"], referenceIndices: [1, 2] })),
      },
    ],
    ["drafting", articleObj],
    [
      "independent_review",
      {
        needsRevision: false,
        criticalFailures: [],
        unsupportedClaims: [],
        moderateIssues: [],
        minorImprovements: [],
        issues: [],
        persianIssues: [],
        seoIssues: [],
        genericityScore: 92,
        genericityIssues: [],
        failingSectionHeadings: [],
        rubricScores: {
          scientificAccuracy: 92,
          practicalUsefulness: 91,
          originality: 88,
          completeness: 90,
          educationalClarity: 91,
          logicalStructure: 92,
          persianQuality: 92,
          seoQuality: 90,
        },
        summary: "مقاله استاندارد و جامع است.",
      },
    ],
    ["revision", articleObj],
    ["reference_check", refs],
    ["duplicate_check", { passed: true, highestScore: 0.08, reason: "unique", matches: [] }],
    [
      "quality_evaluation",
      {
        overallScore: 90,
        passed: true,
        thresholdUsed: 65,
        wordCount: wc,
        minWordCount: 1600,
        targetWordCount: 2000,
        dimensions: {
          scientificAccuracy: 92,
          practicalUsefulness: 91,
          originality: 88,
          completeness: 90,
          educationalClarity: 91,
          logicalStructure: 92,
          persianQuality: 92,
          seoQuality: 90,
        },
        safetyFlags: [],
        criticalFailures: [],
        gateFailureReasons: [],
        verifiedReferencesCount: 2,
        unverifiedReferencesCount: 0,
        genericityDiagnostics: {
          genericPhraseCount: 0,
          specificTermDensity: 0.9,
          thinSections: [],
          sectionWordCounts,
          failingSectionHeadings: [],
        },
        normalization: { detectedScale: "0-100" },
        reviewerSummary: "مقاله واجد شرایط ارسال است.",
        revisionNotes: [],
      },
    ],
  ];

  for (const [step, out] of stages) {
    await db
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
      .bind(JSON.stringify(out), jobId, step)
      .run();
  }
}

describe("Phase 3: Media Preflight, Smart Queries, Vision Check, 1-Image-Per-Hop Inline Slots, Diagnostics & Length Gate", () => {
  it("1. Preflight blocks upload in automation_token mode and disconnected author_session, allows when connected, and exposes via API routes", async () => {
    // a) automation_token mode -> blocked with actionable Persian guidance
    const { env: tokenEnv, sessionToken: tokenAuthJwt } = await setupPhase3Env({
      authMode: "automation_token",
      connectAuthor: false,
    });
    const pfToken = await checkDentalfyMediaUploadPreflight(tokenEnv);
    assert.equal(pfToken.canUpload, false);
    assert.equal(pfToken.errorCode, "MEDIA_PREFLIGHT_AUTH_MODE_UNSUPPORTED");
    assert.ok(pfToken.message.includes("author_session"));

    const pfApiRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/media/preflight", {
        headers: { Authorization: `Bearer ${tokenAuthJwt}` },
      }),
      tokenEnv
    );
    assert.equal(pfApiRes.status, 200);
    const pfApiJson = (await pfApiRes.json()) as any;
    assert.equal(pfApiJson.preflight.canUpload, false);
    assert.equal(pfApiJson.preflight.errorCode, "MEDIA_PREFLIGHT_AUTH_MODE_UNSUPPORTED");

    // b) author_session disconnected without credentials -> blocked
    const { db: discDb, env: discEnv } = await setupPhase3Env({
      authMode: "author_session",
      connectAuthor: false,
    });
    discEnv.DENTALFY_AUTOMATION_TOKEN = undefined;
    const pfNoCred = await checkDentalfyMediaUploadPreflight(discEnv);
    assert.equal(pfNoCred.canUpload, false);
    assert.equal(pfNoCred.errorCode, "MEDIA_PREFLIGHT_NO_CREDENTIALS");

    // c) author_session explicitly disconnected while keeping email -> blocked
    await saveAuthorCredentials(discEnv, {
      email: "author@dentalfy.ir",
      password: "secret",
      dentalfyBaseUrl: "https://dentalfy.ir",
      authMode: "author_session",
    });
    await discDb.prepare("UPDATE author_connections SET connection_status = 'disconnected' WHERE id = 'default'").run();
    const pfDisc = await checkDentalfyMediaUploadPreflight(discEnv);
    assert.equal(pfDisc.canUpload, false);
    assert.equal(pfDisc.errorCode, "MEDIA_PREFLIGHT_SESSION_DISCONNECTED");

    // d) Connected author_session -> canUpload: true on /media/preflight, /overview, and /author-connection
    const { env: okEnv, sessionToken: okJwt } = await setupPhase3Env({
      authMode: "author_session",
      connectAuthor: true,
    });
    const pfOk = await checkDentalfyMediaUploadPreflight(okEnv);
    assert.equal(pfOk.canUpload, true);

    const ovRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/overview", {
        headers: { Authorization: `Bearer ${okJwt}` },
      }),
      okEnv
    );
    assert.equal(ovRes.status, 200);
    const ovJson = (await ovRes.json()) as any;
    assert.equal(ovJson.overview.mediaPreflight.canUpload, true);

    const acRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/author-connection", {
        headers: { Authorization: `Bearer ${okJwt}` },
      }),
      okEnv
    );
    assert.equal(acRes.status, 200);
    const acJson = (await acRes.json()) as any;
    assert.equal(acJson.mediaPreflight.canUpload, true);
  });

  it("2. Smart query sanitizer & AI generator strip stock clichés, vision task excludes non-vision models, and vision check rejects off-topic images", async () => {
    assert.equal(sanitizeClinicalImageQuery("smiling dentist portrait"), null);
    assert.equal(sanitizeClinicalImageQuery("happy family"), null);
    assert.equal(sanitizeClinicalImageQuery("dental clinic"), null);
    assert.equal(sanitizeClinicalImageQuery("rubber dam isolation molar"), "rubber dam isolation molar");

    const { db, env } = await setupPhase3Env({ authMode: "author_session", connectAuthor: true });

    // Vision task must exclude pm-text (supports_vision=0) and select pm-vision (supports_vision=1)
    const visionSel = await selectModelCandidatesForTask(db, "image_relevance_check");
    assert.ok(visionSel.candidates.length >= 1);
    assert.equal(visionSel.candidates[0].modelId, "model-vision-pro");
    assert.ok(!visionSel.candidates.some((c) => c.modelId === "model-text-only"));

    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_modelId, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("featuredQueries") || req.systemPrompt.includes("image_query_generation")) {
          data = {
            featuredQueries: ["smiling family", "rubber dam isolation molar", "MTA pulp capping radiograph"],
            sectionQueries: {
              "ایزولاسیون رابردم": ["dental clinic", "rubber dam clamp molar"],
            },
          };
        } else if (req.systemPrompt.includes("visual reviewer")) {
          // Reject candidate containing "Offtopic" in its title, accept relevant clinical candidate
          if (req.userPrompt.includes("Offtopic")) {
            data = { relevant: false, confidence: 0.94, reason: "Generic lifestyle room unrelated to molar endodontics" };
          } else {
            data = { relevant: true, confidence: 0.95, reason: "Shows rubber dam isolation clinical procedure" };
          }
        }
        return {
          data,
          raw: { text: JSON.stringify(data), promptTokens: 20, completionTokens: 30, totalTokens: 50, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const smartQ = await generateSmartImageQueriesWithAi({
      env,
      jobId: "job-smart-q",
      title: "ایزولاسیون رابردم و پوشش پالپ با MTA",
      headings: ["ایزولاسیون رابردم"],
      adapterFactory,
    });
    assert.equal(smartQ.usedAi, true);
    assert.ok(smartQ.featuredQueries.includes("rubber dam isolation molar"));
    assert.ok(!smartQ.featuredQueries.some((q) => q.toLowerCase().includes("smiling family")));
    assert.deepEqual(smartQ.sectionQueries["ایزولاسیون رابردم"], ["rubber dam clamp molar"]);

    // Vision rejection + acceptance during acquireAndUploadFeaturedImage
    const imgBad = makeValidJpegBytes(1400, 800, 11);
    const imgGood = makeValidJpegBytes(1400, 800, 22);
    const extFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-bad",
                title: "Offtopic Rubber dam isolation molar MTA pulp capping clinical",
                url: "https://cdn.example.org/offtopic-clinic.jpg",
                width: 1600,
                height: 900,
                license: "cc0",
              },
              {
                id: "ov-good",
                title: "Rubber dam isolation molar treatment clinical",
                url: "https://cdn.example.org/rubber-dam-molar.jpg",
                width: 1280,
                height: 720,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (u.includes("offtopic-clinic.jpg")) {
        return new Response(toBody(imgBad), { status: 200, headers: { "Content-Type": "image/jpeg" } });
      }
      return new Response(toBody(imgGood), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    }) as typeof fetch;

    env.LOCAL_DENTALFY_FETCH = async (reqPath) => {
      if (reqPath === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (reqPath === "/api/media/upload") {
        return new Response(
          JSON.stringify({ success: true, _id: "m-vis-ok", url: "https://res.cloudinary.com/dentalfy/image/upload/v1/rubber-dam-ok.jpg" }),
          { status: 201 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const imgRes = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-vision-check",
      title: "ایزولاسیون رابردم در درمان ریشه مولر",
      aiQueries: smartQ.featuredQueries,
      adapterFactory,
      externalFetchFn: extFetch,
    });
    assert.equal(imgRes.status, "uploaded");
    assert.equal(imgRes.visionChecked, true);
    assert.equal(imgRes.visionAccepted, true);
    assert.equal(imgRes.selectedSourceId, "ov-good");
    const ovDiag = imgRes.providerDiagnostics?.find((d) => d.provider === "openverse");
    assert.ok(ovDiag);
    assert.ok(ovDiag.rejectedCount >= 1);
    assert.ok(ovDiag.rejectionReasons.some((r) => r.includes("بینایی")));
    assert.equal(ovDiag.succeededCount, 1);
  });

  it("3. Stage 11 enforces 1-image-per-hop continuation, resolves inline slots, strips unresolved slots cleanly, and persists diagnostics to /jobs and /articles", async () => {
    const { db, env, sessionToken } = await setupPhase3Env({ authMode: "author_session", connectAuthor: true });
    const submittedPayloads: any[] = [];
    const uploadedFiles: string[] = [];

    const imgCover = makeValidJpegBytes(1400, 800, 31);
    const imgInline = makeValidJpegBytes(1200, 720, 42);

    const extFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        const q = decodeURIComponent(u);
        if (q.includes("MTA") || q.includes("pulp") || q.includes("بایودنتین")) {
          // Force slot-2 candidate download 404 so we also test graceful stripping of unresolved image_slot
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: "ov-slot2-broken",
                  title: "MTA pulp capping radiograph broken link",
                  url: "https://cdn.example.org/broken-slot2.jpg",
                  width: 1200,
                  height: 720,
                  license: "cc0",
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-cover-1",
                title: "Endodontic rubber dam isolation molar clinical",
                url: "https://cdn.example.org/cover-endo.jpg",
                width: 1400,
                height: 800,
                license: "cc0",
              },
              {
                id: "ov-inline-1",
                title: "Dental clamp rubber dam isolation molar tooth",
                url: "https://cdn.example.org/inline-rubber-dam.jpg",
                width: 1200,
                height: 720,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (u.includes("broken-slot2.jpg")) {
        return new Response("Not Found", { status: 404 });
      }
      if (u.includes("cover-endo.jpg")) {
        return new Response(toBody(imgCover), { status: 200, headers: { "Content-Type": "image/jpeg" } });
      }
      return new Response(toBody(imgInline), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    }) as typeof fetch;

    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (reqPath === "/api/media/upload") {
        const idx = uploadedFiles.length + 1;
        const url = `https://res.cloudinary.com/dentalfy/image/upload/v1/p3-img-${idx}.jpg`;
        uploadedFiles.push(url);
        return new Response(JSON.stringify({ success: true, _id: `m-p3-${idx}`, url }), { status: 201 });
      }
      if (reqPath === "/api/posts/create" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        submittedPayloads.push(body);
        return new Response(
          JSON.stringify({
            success: true,
            _id: "post-p3-inline-1",
            post: { _id: "post-p3-inline-1", slug: body.slug, status: body.status, coverImage: body.coverImage, content: body.content },
          }),
          { status: 201 }
        );
      }
      if (reqPath === "/api/posts/post-p3-inline-1" && (!init?.method || init.method === "GET")) {
        const last = submittedPayloads[submittedPayloads.length - 1];
        return new Response(JSON.stringify({ _id: "post-p3-inline-1", slug: last.slug, status: last.status, coverImage: last.coverImage }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_modelId, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("featuredQueries") || req.systemPrompt.includes("image_query_generation")) {
          data = {
            featuredQueries: ["rubber dam isolation molar"],
            sectionQueries: {
              "ایزولاسیون رابردم و کنترل خونریزی پالپ": ["rubber dam clamp molar"],
              "کاربرد MTA و بایودنتین در پالپ‌کپینگ": ["MTA pulp capping radiograph"],
            },
          };
        } else if (req.systemPrompt.includes("visual reviewer")) {
          data = { relevant: true, confidence: 0.93, reason: "Clinical dental image matches section" };
        }
        return {
          data,
          raw: { text: JSON.stringify(data), promptTokens: 20, completionTokens: 30, totalTokens: 50, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const jobId = await createArticleJob(db, { triggerType: "manual", enableImages: true });
    await seedCompletedStages1To10(db, jobId, buildValidLongArticleBlocks({ includeInlineSlots: true }));

    // Hop 1: Featured image uploaded -> must yield before inline slot #1
    const hop1 = await runArticleJobPipeline({
      env,
      jobId,
      maxImagesPerInvocation: 1,
      externalImageFetch: extFetch,
      adapterFactory,
    });
    assert.equal(hop1.continued, true);
    assert.equal(hop1.nextStep, "dentalfy_submission");
    assert.equal(uploadedFiles.length, 1);

    // Hop 2: Inline image #1 uploaded -> must yield before inline slot #2
    const hop2 = await runArticleJobPipeline({
      env,
      jobId,
      maxImagesPerInvocation: 1,
      externalImageFetch: extFetch,
      adapterFactory,
    });
    assert.equal(hop2.continued, true);
    assert.equal(hop2.nextStep, "dentalfy_submission");
    assert.equal(uploadedFiles.length, 2);

    // Hop 3: Inline slot #2 fails download -> stripped gracefully -> article submitted cleanly
    const hop3 = await runArticleJobPipeline({
      env,
      jobId,
      maxImagesPerInvocation: 1,
      externalImageFetch: extFetch,
      adapterFactory,
    });
    assert.equal(hop3.status, "completed");
    assert.equal(submittedPayloads.length, 1);

    const payload = submittedPayloads[0];
    assert.equal(payload.coverImage, "https://res.cloudinary.com/dentalfy/image/upload/v1/p3-img-1.jpg");
    const imageBlocks = (payload.content as DentalfyBlock[]).filter((b) => b.type === "image");
    assert.equal(imageBlocks.length, 1, "Must keep resolved inline image block");
    assert.equal((imageBlocks[0].value as any).url, "https://res.cloudinary.com/dentalfy/image/upload/v1/p3-img-2.jpg");
    assert.ok(!(payload.content as DentalfyBlock[]).some((b) => b.type === "image_slot"), "No raw image_slot may leak into submitted payload");

    // Verify API exposure on /jobs, /jobs/:id, and /articles
    const jobRes = await handleWorkerRequest(
      new Request(`https://bot.example.com/api/v1/jobs/${jobId}`, { headers: { Authorization: `Bearer ${sessionToken}` } }),
      env
    );
    assert.equal(jobRes.status, 200);
    const jobJson = (await jobRes.json()) as any;
    assert.equal(jobJson.job.inlineImagesCount, 1);
    assert.equal(jobJson.job.mediaPreflight.canUpload, true);
    assert.ok(Array.isArray(jobJson.job.imageDiagnostics) && jobJson.job.imageDiagnostics.length >= 1);
    assert.ok(Array.isArray(jobJson.job.sectionWordCounts) && jobJson.job.sectionWordCounts.length === 6);

    const artRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/articles", { headers: { Authorization: `Bearer ${sessionToken}` } }),
      env
    );
    assert.equal(artRes.status, 200);
    const artJson = (await artRes.json()) as any;
    const foundArt = (artJson.articles || []).find((a: any) => a.id === jobId);
    assert.ok(foundArt);
    assert.equal(foundArt.inlineImagesCount, 1);
    assert.equal(foundArt.hasCoverImage, true);
    assert.ok(Array.isArray(foundArt.sectionWordCounts) && foundArt.sectionWordCounts.length === 6);
  });

  it("4. Stage 10 runs article_expansion on thin sections and enforces LENGTH_GATE_BLOCKED when expansion still falls short", async () => {
    const { db, env } = await setupPhase3Env({ authMode: "automation_token", connectAuthor: false });
    const submitted: any[] = [];
    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/posts" && init?.method === "POST") {
        submitted.push(JSON.parse(String(init.body || "{}")));
      }
      return new Response(JSON.stringify({ articles: [], categories: [] }), { status: 200 });
    };

    const jobId = await createArticleJob(db, { triggerType: "manual", enableImages: false });
    // Seed Stages 1..9 completed, leaving Stage 10 (quality_evaluation) pending on an article with a very thin section + low total words
    const shortBlocks: DentalfyBlock[] = [
      { id: "h-1", type: "heading", value: { level: "h2", text: "بخش کوتاه اول" } },
      { id: "p-1", type: "text", value: makeRichClinicalText("بخش کوتاه اول", 45, 1) },
      { id: "h-2", type: "heading", value: { level: "h2", text: "بخش کوتاه دوم" } },
      { id: "p-2", type: "text", value: makeRichClinicalText("بخش کوتاه دوم", 180, 2) },
    ];
    await seedCompletedStages1To10(db, jobId, shortBlocks, 230);
    await db
      .prepare("UPDATE job_steps SET status = 'pending', output_json = NULL WHERE job_id = ? AND step_name IN ('quality_evaluation', 'dentalfy_submission')")
      .bind(jobId)
      .run();

    let expansionAttempts = 0;
    const shortReturningAdapter = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_modelId, req) => {
        if (req.systemPrompt.includes("article_expansion") || req.systemPrompt.includes("Expand and deepen")) {
          expansionAttempts++;
          const data: any = {
            title: "بخش توسعه‌یافته اما همچنان کوتاه",
            blocks: [
              { id: "h-exp", type: "heading", value: { level: "h2", text: "بخش کوتاه اول" } },
              { id: "p-exp", type: "text", value: makeRichClinicalText("بخش کوتاه اول", 65, 9) },
            ],
          };
          return {
            data,
            raw: { text: JSON.stringify(data), promptTokens: 10, completionTokens: 20, totalTokens: 30, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        return {
          data: {} as any,
          raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const blockedRes = await runArticleJobPipeline({ env, jobId, adapterFactory: shortReturningAdapter });
    assert.equal(blockedRes.status, "failed_quality_threshold");
    assert.ok(expansionAttempts >= 1, "Must attempt article_expansion before blocking");
    assert.equal(submitted.length, 0, "Must never submit under-length article to Dentalfy");

    const lenLog = await db
      .prepare("SELECT category, error_type, message FROM job_logs WHERE job_id = ? AND error_type = 'LENGTH_GATE_BLOCKED' LIMIT 1")
      .bind(jobId)
      .first<{ category: string; error_type: string; message: string }>();
    assert.ok(lenLog, "Must emit LENGTH_GATE_BLOCKED step event log");
  });

  it("5. POST /api/v1/jobs/:id/retry-image returns 422 preflight when disconnected, and repairs cover + inline slot on published post when connected", async () => {
    // a) Disconnected preflight -> HTTP 422
    const { db: dbDisc, env: envDisc, sessionToken: jwtDisc } = await setupPhase3Env({
      authMode: "automation_token",
      connectAuthor: false,
    });
    const discJobId = await createArticleJob(dbDisc, { triggerType: "manual", enableImages: true });
    await seedCompletedStages1To10(dbDisc, discJobId, buildValidLongArticleBlocks({ includeInlineSlots: false }));

    const res422 = await handleWorkerRequest(
      new Request(`https://bot.example.com/api/v1/jobs/${discJobId}/retry-image`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwtDisc}` },
        body: JSON.stringify({}),
      }),
      envDisc
    );
    assert.equal(res422.status, 422);
    const json422 = (await res422.json()) as any;
    assert.equal(json422.success, false);
    assert.equal(json422.preflight.canUpload, false);
    assert.equal(json422.preflight.errorCode, "MEDIA_PREFLIGHT_AUTH_MODE_UNSUPPORTED");

    // b) Connected author_session -> repairs published post missing coverImage + unresolved slot
    const { db, env, sessionToken } = await setupPhase3Env({ authMode: "author_session", connectAuthor: true });
    const pubJobId = await createArticleJob(db, { triggerType: "manual", enableImages: true });
    const blocksWithOneSlot = [
      ...buildValidLongArticleBlocks({ includeInlineSlots: false }),
      {
        id: "slot-repair-1",
        type: "image_slot",
        value: {
          query: "rubber dam isolation molar",
          altFa: "تصویر ایزولاسیون رابردم",
          captionFa: "شکل: ایزولاسیون رابردم",
        },
      } as DentalfyBlock,
    ];
    await seedCompletedStages1To10(db, pubJobId, blocksWithOneSlot);

    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'completed', current_stage = 'completed',
             dentalfy_post_id = 'post-pub-repair-1', remote_post_status = 'published',
             article_payload_json = ?
         WHERE id = ?`
      )
      .bind(
        JSON.stringify({
          title: "ایزولاسیون رابردم و پوشش مستقیم پالپ با MTA و بایودنتین",
          slug: "rubber-dam-pulp-capping-mta-guide",
          summary: "خلاصه مقاله",
          coverImage: "",
          content: blocksWithOneSlot,
          tags: ["اندودنتیکس"],
        }),
        pubJobId
      )
      .run();

    const img1 = makeValidJpegBytes(1400, 800, 61);
    const img2 = makeValidJpegBytes(1200, 720, 62);
    let uploadIdx = 0;
    const patchedBodies: any[] = [];

    const extFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-rep-1",
                title: "Endodontic rubber dam isolation molar clinical",
                url: "https://cdn.example.org/rep-cover.jpg",
                width: 1400,
                height: 800,
                license: "cc0",
              },
              {
                id: "ov-rep-2",
                title: "Dental clamp rubber dam isolation treatment",
                url: "https://cdn.example.org/rep-inline.jpg",
                width: 1200,
                height: 720,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (u.includes("rep-cover.jpg")) {
        return new Response(toBody(img1), { status: 200, headers: { "Content-Type": "image/jpeg" } });
      }
      return new Response(toBody(img2), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    }) as typeof fetch;

    env.LOCAL_DENTALFY_FETCH = async (reqPath, init) => {
      if (reqPath === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (reqPath === "/api/media/upload") {
        uploadIdx++;
        return new Response(
          JSON.stringify({
            success: true,
            _id: `m-rep-${uploadIdx}`,
            url: `https://res.cloudinary.com/dentalfy/image/upload/v1/repaired-${uploadIdx}.jpg`,
          }),
          { status: 201 }
        );
      }
      if (reqPath === "/api/posts/post-pub-repair-1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}"));
        patchedBodies.push(body);
        return new Response(JSON.stringify({ _id: "post-pub-repair-1", status: "published", ...body }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const retryOkRes = await handleWorkerRequest(
      new Request(`https://bot.example.com/api/v1/jobs/${pubJobId}/retry-image`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({}),
      }),
      env,
      { externalImageFetch: extFetch }
    );
    assert.equal(retryOkRes.status, 200);
    const retryOkJson = (await retryOkRes.json()) as any;
    assert.equal(retryOkJson.success, true);
    assert.equal(retryOkJson.remotePostUpdated, true);
    assert.equal(retryOkJson.coverImage, "https://res.cloudinary.com/dentalfy/image/upload/v1/repaired-1.jpg");
    assert.equal(retryOkJson.inlineImagesCount, 1);
    assert.ok(Array.isArray(retryOkJson.imageDiagnostics) && retryOkJson.imageDiagnostics.length >= 1);
    assert.equal(patchedBodies.length, 1);
    assert.equal(patchedBodies[0].coverImage, "https://res.cloudinary.com/dentalfy/image/upload/v1/repaired-1.jpg");
    assert.ok(Array.isArray(patchedBodies[0].content));
    assert.equal(patchedBodies[0].content.filter((b: any) => b.type === "image").length, 1);
    assert.ok(!patchedBodies[0].content.some((b: any) => b.type === "image_slot"));
  });

  it("6. Mocked fetch diagnostics record no-candidates, oversize image (>2.2MB) download errors, and upload 401 auth errors cleanly", async () => {
    const { env } = await setupPhase3Env({ authMode: "author_session", connectAuthor: true });
    env.LOCAL_DENTALFY_FETCH = async (reqPath) => {
      if (reqPath === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (reqPath === "/api/media/upload") {
        return new Response(JSON.stringify({ error: "Unauthorized author session" }), { status: 401 });
      }
      return new Response("Not found", { status: 404 });
    };

    // a) No candidates returned by any provider -> not_found + providerDiagnostics preserved
    const noCandFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      if (u.startsWith("https://commons.wikimedia.org")) return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const noCandRes = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-nocand-6a",
      title: "ایزولاسیون رابردم",
      aiQueries: ["rubber dam isolation molar"],
      externalFetchFn: noCandFetch,
    });
    assert.equal(noCandRes.status, "not_found");
    assert.equal(noCandRes.candidatesFound, 0);
    assert.ok(Array.isArray(noCandRes.providerDiagnostics) && noCandRes.providerDiagnostics.length >= 1);

    // b) Oversize image (>2.2MB) -> rejected cleanly & recorded in downloadErrors
    const oversizeFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-huge-6b",
                title: "Rubber dam isolation molar high-res clinical",
                url: "https://cdn.example.org/huge-molar.jpg",
                width: 1400,
                height: 800,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      const tooBig = new Uint8Array(2_400_000);
      return new Response(toBody(tooBig), {
        status: 200,
        headers: { "Content-Type": "image/jpeg", "Content-Length": String(tooBig.byteLength) },
      });
    }) as typeof fetch;

    const oversizeRes = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-oversize-6b",
      title: "ایزولاسیون رابردم",
      aiQueries: ["rubber dam isolation molar"],
      externalFetchFn: oversizeFetch,
      enableVisionCheck: false,
    });
    assert.equal(oversizeRes.status, "failed");
    const ovHugeDiag = oversizeRes.providerDiagnostics?.find((d) => d.provider === "openverse");
    assert.ok(ovHugeDiag && ovHugeDiag.downloadErrors.length >= 1);

    // c) Upload auth error (401) -> fails visibly & records uploadErrors
    const validBytes = makeValidJpegBytes(1400, 800, 91);
    const authFailFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-auth-6c",
                title: "Rubber dam isolation molar clinical",
                url: "https://cdn.example.org/auth-fail-molar.jpg",
                width: 1400,
                height: 800,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      return new Response(toBody(validBytes), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    }) as typeof fetch;

    const authErrRes = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-autherr-6c",
      title: "ایزولاسیون رابردم",
      aiQueries: ["rubber dam isolation molar"],
      externalFetchFn: authFailFetch,
      enableVisionCheck: false,
    });
    assert.equal(authErrRes.status, "failed");
    assert.ok(String(authErrRes.errorCode || "").includes("UNAUTHORIZED"));
    const ovAuthDiag = authErrRes.providerDiagnostics?.find((d) => d.provider === "openverse");
    assert.ok(ovAuthDiag && ovAuthDiag.uploadErrors.length >= 1);
  });
});

