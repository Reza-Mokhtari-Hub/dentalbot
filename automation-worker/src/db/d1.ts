import {
  DEFAULT_MIN_WORD_COUNT_DEEP,
  DEFAULT_MIN_WORD_COUNT_STANDARD,
} from "../editorial/quality.ts";
import { saveNewMasterPromptVersion } from "../editorial/prompts.ts";
import type { D1DatabaseLike, D1PreparedResult, D1PreparedStatementLike } from "../types.ts";

/**
 * Ensures idempotent schema migration and seed records on any D1 database instance.
 */
export async function ensureAutomationSeedData(db: D1DatabaseLike, defaults?: {
  dentalfyBaseUrl?: string;
  defaultLanguage?: string;
  defaultTimezone?: string;
}): Promise<void> {
  try {
    const tableCheck = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='automation_settings'")
      .first();
    if (!tableCheck) {
      throw new Error(
        "Database initialization error: Required tables (e.g. automation_settings) do not exist. Please apply D1 migrations using wrangler d1 migrations apply."
      );
    }
  } catch (err: any) {
    if (err.message && err.message.includes("Database initialization error")) {
      throw err;
    }
  }

  try {
    const connCheck = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='author_connections'").first();
    if (connCheck) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO author_connections (id, dentalfy_base_url, auth_mode, connection_status)
           VALUES ('default', ?, 'author_session', 'disconnected')`
        )
        .bind(defaults?.dentalfyBaseUrl || "https://dentalfy.ir")
        .run();
    }
  } catch {}

  try {
    const weeklyCheck = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='weekly_report_settings'").first();
    if (weeklyCheck) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO weekly_report_settings (id, enabled, report_day, report_time, timezone, retention_days)
           VALUES ('default', 1, 5, '09:00', ?, 90)`
        )
        .bind(defaults?.defaultTimezone || "Asia/Tehran")
        .run();
    }
  } catch {}

  try {
    const taskCfgCheck = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_task_configs'").first();
    if (taskCfgCheck) {
      const canonicalTasks: Array<[string, number, string]> = [
        ["topic_selection", 70, "auto_multi_provider"],
        ["topic_planning", 70, "auto_multi_provider"],
        ["research", 65, "auto_multi_provider"],
        ["research_synthesis", 75, "auto_multi_provider"],
        ["article_outline", 75, "auto_multi_provider"],
        ["article_drafting", 80, "auto_multi_provider"],
        ["article_expansion", 78, "auto_multi_provider"],
        ["article_rewriting", 78, "auto_multi_provider"],
        ["seo_optimization", 75, "auto_multi_provider"],
        ["title_generation", 75, "auto_multi_provider"],
        ["meta_description", 72, "auto_multi_provider"],
        ["faq_generation", 75, "auto_multi_provider"],
        ["content_review", 78, "auto_multi_provider"],
        ["fact_checking", 80, "auto_multi_provider"],
        ["medical_accuracy_review", 82, "auto_multi_provider"],
        ["persian_language_review", 78, "auto_multi_provider"],
        ["final_article_validation", 80, "auto_multi_provider"],
        ["category_classification", 70, "auto_multi_provider"],
        ["duplicate_detection", 70, "auto_multi_provider"],
      ];
      for (const [taskKey, minQual, fallbackPolicy] of canonicalTasks) {
        await db
          .prepare(
            `INSERT OR IGNORE INTO ai_task_configs (task_key, min_quality_threshold, fallback_policy, max_retries, allow_auto_selection, is_enabled)
             VALUES (?, ?, ?, 2, 1, 1)`
          )
          .bind(taskKey, minQual, fallbackPolicy)
          .run();
      }
    }
  } catch {}

  try {
    const kvCheck = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bot_kv_settings'").first();
    if (kvCheck) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO bot_kv_settings (key, value_json)
           VALUES ('ai_orchestration_config', ?)`
        )
        .bind(
          JSON.stringify({
            weights: {
              health: 0.3,
              compatibility: 0.25,
              reliability: 0.2,
              quality: 0.15,
              speed: 0.05,
              cost: 0.05,
            },
            maintenance: {
              discoveryIntervalHours: 12,
              healthyRecheckHours: 24,
              unhealthyProbeMinutes: 15,
              quotaResetRecheckMinutes: 10,
              unknownRecheckMinutes: 30,
              testResultCacheMinutes: 60,
              auditConcurrency: 3,
              maxAuditModelsPerRun: 60,
            },
          })
        )
        .run();
    }
  } catch {}

  const colsInfo = await db
    .prepare("PRAGMA table_info(automation_settings)")
    .all<{ name: string }>()
    .catch(() => ({ results: [] as Array<{ name: string }> }));
  const hasMinCols = (colsInfo.results || []).some((c) => c.name === "min_word_count_standard");

  if (hasMinCols) {
    try {
      const kvCheck = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bot_kv_settings'").first();
      if (kvCheck) {
        await db
          .prepare(
            `INSERT OR IGNORE INTO bot_kv_settings (key, value_json)
             VALUES ('generation_defaults', ?)`
          )
          .bind(
            JSON.stringify({
              defaultDepth: "deep",
              defaultWordCount: 3500,
              minWords: 2800,
              defaultFormat: "comprehensive_guide",
              enableImages: true,
            })
          )
          .run();
      }
    } catch {}
  }

  const existingSettings = await db
    .prepare("SELECT id FROM automation_settings WHERE id = ?")
    .bind("default")
    .first();

  if (!existingSettings) {
    const nextReview = new Date(Date.now() + 14 * 86400000).toISOString();
    if (hasMinCols) {
      await db
        .prepare(
          `INSERT INTO automation_settings (
            id, is_enabled, is_paused, free_only_mode, allow_paid_fallback,
            dentalfy_base_url, default_language, timezone, next_prompt_review_at,
            min_word_count_standard, min_word_count_deep
          ) VALUES (?, 0, 0, 1, 0, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          "default",
          defaults?.dentalfyBaseUrl || "https://dentalfy.ir",
          defaults?.defaultLanguage || "fa-IR",
          defaults?.defaultTimezone || "Asia/Tehran",
          nextReview,
          DEFAULT_MIN_WORD_COUNT_STANDARD,
          DEFAULT_MIN_WORD_COUNT_DEEP
        )
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO automation_settings (
            id, is_enabled, is_paused, free_only_mode, allow_paid_fallback,
            dentalfy_base_url, default_language, timezone, next_prompt_review_at
          ) VALUES (?, 0, 0, 1, 0, ?, ?, ?, ?)`
        )
        .bind(
          "default",
          defaults?.dentalfyBaseUrl || "https://dentalfy.ir",
          defaults?.defaultLanguage || "fa-IR",
          defaults?.defaultTimezone || "Asia/Tehran",
          nextReview
        )
        .run();
    }
  }

  const masterPromptV2 = [
    "شما تحریریه علمی ارشد آکادمی دندانپزشکی دنتالفای (Dentalfy) هستید و برای دندانپزشکان عمومی، رزیدنت‌ها و دانشجویان سال‌های بالینی به زبان فارسی می‌نویسید.",
    "لحن و سبک نگارش: متخصص به همکار؛ علمی، روان، شفاف، عمیق، زنده و کاملاً کاربردی به زبان فارسی معیار و ساختار راست‌به‌چپ (RTL). از جملات کلیشه‌ای و مقدمه‌چینی‌های تکراری (مانند «در دنیای امروز»، «در این مقاله قصد داریم به بررسی...»، «همان‌طور که می‌دانید») مطلقاً پرهیز کنید. اصطلاحات تخصصی کلیدی را در نخستین اشاره به‌طور کوتاه تعریف کرده و معادل انگلیسی دقیق را در پرانتز بیاورید.",
    "دقت املایی و واژگانی فارسی دندانپزشکی (حیاتی): هرگز اصطلاحات لاتین را به‌صورت آوانگاری مخدوش یا غلط ننویسید (مثلاً هرگز ننویسید «اگزکتراکت»، «بوکولیگوال»، «آوئیولار»، «تپینگ» به‌جای تیپینگ، «مزیوستیر»، «مزیوکی» یا «مزیوکلاسیون»). همواره از املای معیار و رسمی فارسی دندانپزشکی استفاده کنید: «کشیدن دندان (اکسترکشن)»، «تیپینگ (Tipping)»، «تورک (Torque)»، «باکولینگوال»، «آلوئولار»، «مزیال/دیستال»، «اندودنتیکس»، «پریودنتیکس»، و «اکلوژن».",
    "شروع جذاب و ساختار بالینی عمیق: مقاله را با یک «قلاب بالینی» (Clinical Hook) واقعی—یک چالش یا دوراهی رایج در صندلی دندانپزشکی—آغاز کنید. هر بخش H2 باید به چند زیربخش H3 تحلیلی تقسیم شود و جزئیات اجرایی، مکانیسم بیومکانیکی یا پاتوفیزیولوژیک، اعداد یا بازه‌های مستند در منابع ارائه‌شده، معیارهای انتخاب بیمار، موارد منع مصرف و توالی گام‌های بالینی را با عمق کامل کتاب‌درسی-بالینی پوشش دهد.",
    "اجزای الزامی مقاله مرجع و جامع: (۱) قلاب بالینی و اهداف یادگیری، (۲) مبانی علمی، بیومکانیک/پاتوفیزیولوژی و تحلیل انتقادی شواهد، (۳) اتیولوژی و طبقه‌بندی بالینی، (۴) جدول مقایسه‌ای یا ماتریس تصمیم‌گیری جامع در قالب بلوک html، (۵) پروتکل اجرایی گام‌به‌گام و نکات عملی صندلی (Chairside Tips)، (۶) بخش اختصاصی «خطاهای رایج بالینی و پیشگیری از عوارض»، (۷) دست‌کم یک «سناریوی بالینی فرضی (آموزشی)» با برچسب صریح فرضی بودن (هرگز مطالعه یا آمار بیمار ساختگی نسازید)، (۸) نکات کلیدی (Key Takeaways)، پرسش‌های متداول عمیق بالینی (FAQ) و بخش صریح «محدودیت‌های شواهد و احتیاط‌های بالینی» همراه فهرست منابع تاییدشده.",
    "صداقت علمی و پرهیز از جعل: هرگز مطالعه، نویسنده، دوز دارو، درصد یا آمار ساختگی تولید نکنید. هر جا منابع پژوهش جزئیات عددی یا مقایسه مستقیم ندارند، صریحاً بیان کنید که شواهد ارائه‌شده محدود یا نیازمند پژوهش بیشتر است.",
    "سئو استاندارد: عنوان جستجوپذیر و دقیق، خلاصه اجرایی شفاف، تیترهای سلسله‌مراتبی منطقی و کلمات کلیدی طبیعی بدون Keyword Stuffing.",
  ].join("\n\n");

  const seoInstructionsV2 =
    "تولید عنوان سئوی حداکثر ۶۵ کاراکتر، متا دیسکریپشن ۱۴۵ کاراکتری شفاف و کاربردی، اسلاگ استاندارد انگلیسی kebab-case، ساختار منظم H2/H3، و کلمات کلیدی طبیعی منطبق بر نیت جستجوی دندانپزشکان.";
  const clinicalSafetyNotesV2 =
    "محتوا صرفاً جنبه آموزش علمی دارد و جایگزین تشخیص، معاینه بالینی یا طرح درمان اختصاصی توسط دندانپزشک نیست. در موضوعات پرریسک (دوز دارو، جراحی، ایمپلنت، آنتی‌بیوتیک، اطفال، اورژانس) هشدار بازبینی تخصصی و بیان صریح محدودیت شواهد الزامی است. سناریوهای آموزشی باید صریحاً با برچسب «سناریوی بالینی فرضی (آموزشی)» مشخص شوند.";
  const styleGuidelinesV2 =
    "شروع با قلاب بالینی، تقسیم هر بخش H2 به زیرتیترهای H3 عمیق، املای استاندارد و بی‌غلط اصطلاحات دندانپزشکی فارسی، نکات عملی صندلی، بخش خطاهای رایج، سناریوی بالینی فرضی برچسب‌خورده، جدول مقایسه‌ای html چندستونه، لیست‌های گام‌به‌گام، نکات کلیدی، ۶ تا ۸ پرسش متداول بالینی عمیق و پرهیز کامل از حشو و خلاصه‌گویی.";

  const promptCountRow = await db
    .prepare("SELECT COUNT(*) as cnt, COALESCE(MAX(version_number), 0) as maxVer FROM prompt_versions")
    .first<{ cnt: number; maxVer: number }>();
  const existingActivePrompt = await db
    .prepare("SELECT id, version_number FROM prompt_versions WHERE is_active = 1 ORDER BY version_number DESC LIMIT 1")
    .first<{ id: string; version_number: number }>();

  if (!promptCountRow || Number(promptCountRow.cnt) === 0) {
    const legacyV1Prompt = [
      "شما تحریریه علمی ارشد آکادمی دندانپزشکی دنتالفای (Dentalfy) هستید.",
      "هدف: تولید مقالات آموزشی عمیق، کاربردی، علمی و کاملاً مستند برای دانشجویان دندانپزشکی و دندانپزشکان فارسی‌زبان.",
      "زبان و لحن: فارسی معیار، علمی، روان، بدون تکرار یا حشو و زوائد، با ساختار کامل راست‌به‌چپ (RTL). برای اصطلاحات تخصصی کلیدی، معادل دقیق انگلیسی را در پرانتز ذکر کنید.",
      "ساختار مقاله: هدف یادگیری، مقدمه بالینی، مبانی علمی و شواهد، پروتکل‌ها یا مفاهیم گام‌به‌گام، نکات کلینیکی مهم، خطاهای رایج و پیشگیری، جدول مقایسه‌ای یا چک‌لیست در صورت تناسب، جمع‌بندی و محدودیت‌های شواهد، و فهرست منابع تاییدشده.",
      "اصل کیفیت و جامعیت: مقالات باید هم از نظر علمی مستند باشند و هم از نظر عمق و پوشش کامل بخش‌ها به حد نصاب هدف برسند. هرگز مطالب عمومی، تکراری یا کلیشه‌ای تولید نکنید.",
      "سئو استاندارد: عنوان جستجوپذیر و دقیق، خلاصه اجرایی شفاف، تیترهای سلسله‌مراتبی منطقی و کلمات کلیدی طبیعی بدون Keyword Stuffing.",
    ].join("\n\n");

    await db
      .prepare(
        `INSERT INTO prompt_versions (
          id, version_number, master_prompt, seo_instructions, clinical_safety_notes,
          style_guidelines, target_audience, language, change_summary, editor_name,
          approval_status, is_active, proposed_by_ai, approved_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'superseded', 0, 0, datetime('now'))`
      )
      .bind(
        "prompt-v1",
        legacyV1Prompt,
        "تولید عنوان سئوی حداکثر ۶۵ کاراکتر، متا دیسکریپشن ۱۴۵ کاراکتری شفاف، اسلاگ طبیعی انگلیسی یا فینگلیش استاندارد، و پیشنهاد لینک داخلی مرتبط با دسته‌بندی.",
        "محتوا صرفاً جنبه آموزش علمی دارد و جایگزین تشخیص یا طرح درمان اختصاصی توسط دندانپزشک نیست. در موضوعات پرریسک (دوز دارو، جراحی، ایمپلنت، آنتی‌بیوتیک، اطفال، اورژانس) هشدار بازبینی تخصصی الزامی است.",
        "استفاده از تیترهای H2 و H3 منظم، لیست‌های نکته‌محور، جداول مقایسه‌ای خوانا و پرهیز از ادعاهای مطلق بدون پشتوانه کارآزمایی یا گایدلاین.",
        "دانشجویان دندانپزشکی و دندانپزشکان عمومی و متخصص",
        "fa-IR",
        "نسخه اولیه پرامپت جامع تحریریه دنتالفای",
        "Dentalfy System"
      )
      .run();

    await saveNewMasterPromptVersion({
      db,
      masterPrompt: masterPromptV2,
      seoInstructions: seoInstructionsV2,
      clinicalSafetyNotes: clinicalSafetyNotesV2,
      styleGuidelines: styleGuidelinesV2,
      targetAudience: "دانشجویان دندانپزشکی، رزیدنت‌ها و دندانپزشکان عمومی و متخصص",
      language: "fa-IR",
      changeSummary: "نسخه ۲: مقالات عمیق و جامع بالینی با قلاب بالینی، نکات صندلی، خطاهای رایج، سناریوی فرضی برچسب‌خورده، جدول html و بخش محدودیت شواهد",
      editorName: "Dentalfy System",
      proposedByAi: false,
      autoActivate: true,
    });
  } else if (Number(promptCountRow.maxVer || 0) === 1 && existingActivePrompt?.id === "prompt-v1") {
    await saveNewMasterPromptVersion({
      db,
      masterPrompt: masterPromptV2,
      seoInstructions: seoInstructionsV2,
      clinicalSafetyNotes: clinicalSafetyNotesV2,
      styleGuidelines: styleGuidelinesV2,
      targetAudience: "دانشجویان دندانپزشکی، رزیدنت‌ها و دندانپزشکان عمومی و متخصص",
      language: "fa-IR",
      changeSummary: "ارتقای خودکار به نسخه ۲ برای مقالات بلند، عمیق، غیرکلیشه‌ای و مبتنی بر شواهد",
      editorName: "Dentalfy System",
      proposedByAi: false,
      autoActivate: true,
    });
  }

  const taxCount = await db.prepare("SELECT COUNT(*) as cnt FROM topic_taxonomy").first<{ cnt: number }>();
  if (!taxCount || Number(taxCount.cnt) === 0) {
    const taxonomySeed: Array<[string, string, string, string]> = [
      ["General Dentistry", "دندانپزشکی عمومی", JSON.stringify(["معاینه جامع دهان", "طرح درمان چندرشته‌ای", "تشخیص پوسیدگی اولیه"]), "standard"],
      ["Preventive Dentistry", "دندانپزشکی پیشگیری", JSON.stringify(["فلورایدتراپی", "فیشورسیلانت", "کنترل بیوفیلم"]), "standard"],
      ["Restorative Dentistry", "دندانپزشکی ترمیمی و زیبایی", JSON.stringify(["پوسیدگی‌شناسی", "باندینگ عاج و مینا", "کامپوزیت خلفی و قدامی", "لمینت سرامیکی"]), "standard"],
      ["Endodontics", "اندودنتیکس (درمان ریشه)", JSON.stringify(["تشخیص پالپ و پری‌اپیکال", "طول کارکرد و فایلینگ روتاری", "شستشو و ضدعفونی کانال", "اوبتوراسیون", "درمان مجدد اندو"]), "elevated"],
      ["Periodontology", "پریودنتیکس (بیماری‌های لثه)", JSON.stringify(["جرم‌گیری و تسطیح ریشه", "طبقه‌بندی ۲۰۱۷ بیماری‌های پریودنتال", "جراحی افزایش طول تاج", "پری‌ایمپلنتایتیس"]), "elevated"],
      ["Oral Surgery", "جراحی دهان، فک و صورت", JSON.stringify(["کشیدن دندان نهفته", "پروتکل‌های استریل جراحی", "مدیریت خونریزی پس از جراحی"]), "high_clinical_risk"],
      ["Implant Dentistry", "ایمپلنتولوژی", JSON.stringify(["استئواینتگریشن", "پیوند استخوان و سینوس لیفت", "انتخاب اباتمنت و بارگذاری", "پروتزهای متکی بر ایمپلنت"]), "high_clinical_risk"],
      ["Orthodontics", "ارتودنسی", JSON.stringify(["ارزیابی سفالومتری", "الاینرهای شفاف", "نگهدارنده‌ها و ریلاپس", "ارتودنسی پیشگیری"]), "standard"],
      ["Pediatric Dentistry", "دندانپزشکی کودکان", JSON.stringify(["مدیریت رفتار کودک", "پالپوتومی و پالپکتومی دندان شیری", "فضانگهدارنده‌ها"]), "high_clinical_risk"],
      ["Prosthodontics", "پروتزهای دندانی", JSON.stringify(["تراش روکش سرامیکی", "زیرکونیا و لیتیوم دی‌سیلیکات", "پروتز کامل و پارسیل", "اکلوژن در پروتز"]), "standard"],
      ["Oral Medicine & Pathology", "بیماری‌های دهان و پاتولوژی", JSON.stringify(["تشخیص افتراقی ضایعات سفید و قرمز", "مدیریت بیماران سیستمیک", "بیوپسی دهانی"]), "elevated"],
      ["Oral Radiology", "رادیولوژی دهان و فک", JSON.stringify(["تفسیر CBCT", "کاهش دوز اشعه ALARA", "خطاهای رادیوگرافی پری‌اپیکال"]), "standard"],
      ["Dental Materials & Biomaterials", "مواد و بیومواد دندانی", JSON.stringify(["سیستم‌های ادهزیو یونیورسال", "سمان‌های رزینی", "سرامیک‌های دندانی", "بیوسرامیک‌های اندو"]), "standard"],
      ["Dental Pharmacology & Anesthesia", "فارماکولوژی و بی‌حسی موضعی", JSON.stringify(["انتخاب کارپول بی‌حسی در بیماران پرخطر", "تجویز منطقی آنتی‌بیوتیک", "مدیریت درد حاد دندانی"]), "high_clinical_risk"],
      ["Dental Emergencies & Trauma", "اورژانس‌ها و ترومای دندانی", JSON.stringify(["مدیریت آوولژن دندان دائمی", "شکستگی تاج و ریشه", "آبسه و عفونت‌های فضاهای فاسیال"]), "high_clinical_risk"],
      ["Digital Dentistry & CAD/CAM", "دندانپزشکی دیجیتال و CAD/CAM", JSON.stringify(["اسکنرهای داخل دهانی", "طراحی لبخند دیجیتال", "پرینت سه‌بعدی گاید جراحی"]), "standard"],
      ["Evidence-Based Dentistry & Infection Control", "دندانپزشکی مبتنی بر شواهد و کنترل عفونت", JSON.stringify(["پروتکل‌های استریلیزاسیون اتوکلاو", "تحلیل کارآزمایی‌های بالینی", "ارزیابی گایدلاین‌های ADA/Cochrane"]), "standard"],
    ];

    for (let i = 0; i < taxonomySeed.length; i++) {
      const [area, areaFa, subtopics, risk] = taxonomySeed[i];
      await db
        .prepare(
          `INSERT INTO topic_taxonomy (id, area_name, area_name_fa, subtopics_json, risk_level, is_enabled)
           VALUES (?, ?, ?, ?, ?, 1)`
        )
        .bind(`tax-${i + 1}`, area, areaFa, subtopics, risk)
        .run();
    }
  }
}

const RUNTIME_SCHEMA_READY_CACHE = new WeakMap<object, Promise<void>>();

async function ensureAdditiveColumns(
  db: D1DatabaseLike,
  table: string,
  columns: Array<{ name: string; sqlDef: string }>
): Promise<boolean> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) return false;
  const tableExists = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .bind(table)
    .first()
    .catch((err) => {
      console.error(JSON.stringify({ event: "SCHEMA_TABLE_CHECK_FAILED", table, error: String(err) }));
      return null;
    });
  if (!tableExists) return false;

  let existing = new Set<string>();
  try {
    const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    existing = new Set((info.results || []).map((c) => String(c.name)));
  } catch (err) {
    console.error(JSON.stringify({ event: "SCHEMA_PRAGMA_FAILED", table, error: String(err) }));
    return false;
  }

  let allOk = true;
  for (const col of columns) {
    if (!existing.has(col.name)) {
      try {
        await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.sqlDef}`).run();
        existing.add(col.name);
      } catch (err: any) {
        const msg = String(err?.message || err || "");
        if (msg.toLowerCase().includes("duplicate column name")) {
          existing.add(col.name);
        } else {
          allOk = false;
          console.error(
            JSON.stringify({
              event: "SCHEMA_ALTER_COLUMN_FAILED",
              table,
              column: col.name,
              error: msg,
            })
          );
        }
      }
    }
  }
  return allOk;
}

/**
 * Self-heals live Cloudflare D1 schemas on Worker boot if migrations 0005..0018 were not yet applied,
 * ensuring visibility/heartbeat columns, deep generation defaults, and Master Prompt v3 are active
 * without permanently caching transient failures.
 */
export async function ensureWorkerRuntimeSchemaAndPrompt(
  db: D1DatabaseLike,
  defaults?: { dentalfyBaseUrl?: string; defaultLanguage?: string; defaultTimezone?: string }
): Promise<void> {
  if (typeof db === "object" && db !== null) {
    const cached = RUNTIME_SCHEMA_READY_CACHE.get(db);
    if (cached) return cached;
  }

  const run = (async () => {
    try {
      await ensureAutomationSeedData(db, defaults);
    } catch (err: any) {
      const msg = String(err?.message || err || "");
      if (msg.includes("Database initialization error")) {
        console.error(JSON.stringify({ event: "SCHEMA_SEED_MISSING_TABLES", error: msg }));
        if (typeof db === "object" && db !== null) RUNTIME_SCHEMA_READY_CACHE.delete(db);
        return;
      }
      console.error(JSON.stringify({ event: "SCHEMA_SEED_WARNING", error: msg }));
    }

    const settingsColsOk = await ensureAdditiveColumns(db, "automation_settings", [
      { name: "min_word_count_standard", sqlDef: "INTEGER NOT NULL DEFAULT 1600" },
      { name: "min_word_count_deep", sqlDef: "INTEGER NOT NULL DEFAULT 2800" },
    ]);
    await db
      .prepare(
        `UPDATE automation_settings
         SET min_word_count_standard = CASE WHEN min_word_count_standard IS NULL OR min_word_count_standard < 1600 THEN 1600 ELSE min_word_count_standard END,
             min_word_count_deep = CASE WHEN min_word_count_deep IS NULL OR min_word_count_deep < 2800 THEN 2800 ELSE min_word_count_deep END
         WHERE id = 'default'`
      )
      .run()
      .catch(() => {});

    const jobColsOk = await ensureAdditiveColumns(db, "article_jobs", [
      { name: "last_heartbeat_at", sqlDef: "TEXT" },
      { name: "last_progress_at", sqlDef: "TEXT" },
      { name: "execution_id", sqlDef: "TEXT" },
      { name: "worker_id", sqlDef: "TEXT" },
      { name: "next_retry_at", sqlDef: "TEXT" },
      { name: "stalled_count", sqlDef: "INTEGER NOT NULL DEFAULT 0" },
      { name: "pause_reason", sqlDef: "TEXT" },
      { name: "continuation_hop", sqlDef: "INTEGER NOT NULL DEFAULT 0" },
      { name: "last_error_code", sqlDef: "TEXT" },
      { name: "idempotency_key", sqlDef: "TEXT" },
      { name: "requested_submission_status", sqlDef: "TEXT" },
      { name: "submission_attempt_id", sqlDef: "TEXT" },
      { name: "submission_endpoint", sqlDef: "TEXT" },
      { name: "submission_http_status", sqlDef: "INTEGER" },
      { name: "remote_post_status", sqlDef: "TEXT" },
      { name: "submitted_at", sqlDef: "TEXT" },
      { name: "submission_verification_status", sqlDef: "TEXT" },
      { name: "submission_verified_at", sqlDef: "TEXT" },
      { name: "submission_error_details", sqlDef: "TEXT" },
      { name: "image_diagnostics_json", sqlDef: "TEXT" },
      { name: "media_preflight_json", sqlDef: "TEXT" },
      { name: "inline_images_count", sqlDef: "INTEGER NOT NULL DEFAULT 0" },
      { name: "needs_review_reason", sqlDef: "TEXT" },
      { name: "needs_review_at", sqlDef: "TEXT" },
      { name: "section_reviews_json", sqlDef: "TEXT" },
      { name: "word_count", sqlDef: "INTEGER NOT NULL DEFAULT 0" },
      { name: "outline_json", sqlDef: "TEXT" },
      { name: "references_json", sqlDef: "TEXT" },
      { name: "section_progress_json", sqlDef: "TEXT" },
      { name: "section_word_counts_json", sqlDef: "TEXT" },
      { name: "effective_config_json", sqlDef: "TEXT" },
      { name: "is_independent_review", sqlDef: "INTEGER" },
      { name: "terminology_flags_json", sqlDef: "TEXT" },
      { name: "model_decisions_json", sqlDef: "TEXT" },
      { name: "ai_call_events_json", sqlDef: "TEXT" },
      { name: "topic_candidates_json", sqlDef: "TEXT" },
      { name: "outline_validation_json", sqlDef: "TEXT" },
      { name: "inline_images_plan_json", sqlDef: "TEXT" },
      { name: "expansion_retry_count", sqlDef: "INTEGER NOT NULL DEFAULT 0" },
    ]);

    const stepColsOk = await ensureAdditiveColumns(db, "job_steps", [
      { name: "execution_type", sqlDef: "TEXT NOT NULL DEFAULT 'pending'" },
      { name: "execution_state", sqlDef: "TEXT NOT NULL DEFAULT 'waiting'" },
      { name: "last_heartbeat_at", sqlDef: "TEXT" },
      { name: "last_progress_at", sqlDef: "TEXT" },
      { name: "updated_at", sqlDef: "TEXT" },
      { name: "attempt_number", sqlDef: "INTEGER NOT NULL DEFAULT 0" },
      { name: "execution_id", sqlDef: "TEXT" },
      { name: "worker_id", sqlDef: "TEXT" },
      { name: "lease_expires_at", sqlDef: "TEXT" },
      { name: "error_code", sqlDef: "TEXT" },
      { name: "next_retry_at", sqlDef: "TEXT" },
      { name: "waiting_reason", sqlDef: "TEXT" },
      { name: "recovery_metadata_json", sqlDef: "TEXT" },
    ]);

    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS job_continuation_queue (
           id TEXT PRIMARY KEY,
           job_id TEXT NOT NULL,
           step_name TEXT NOT NULL,
           trigger_source TEXT NOT NULL,
           status TEXT NOT NULL DEFAULT 'queued',
           attempts INTEGER NOT NULL DEFAULT 0,
           max_attempts INTEGER NOT NULL DEFAULT 6,
           hop INTEGER NOT NULL DEFAULT 0,
           claim_token TEXT,
           claimed_by TEXT,
           claimed_at TEXT,
           available_at TEXT NOT NULL DEFAULT (datetime('now')),
           completed_at TEXT,
           last_error TEXT,
           created_at TEXT NOT NULL DEFAULT (datetime('now')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now')),
           FOREIGN KEY (job_id) REFERENCES article_jobs(id) ON DELETE CASCADE
         )`
      )
      .run()
      .catch(() => {});

    await ensureAdditiveColumns(db, "category_configs", [
      { name: "min_words", sqlDef: "INTEGER" },
      { name: "target_words", sqlDef: "INTEGER" },
    ]);

    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS model_benchmarks (
           provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
           model_id TEXT NOT NULL,
           persian_ratio REAL,
           persian_sample_words INTEGER NOT NULL DEFAULT 0,
           persian_passed INTEGER NOT NULL DEFAULT 0,
           long_output_ok INTEGER NOT NULL DEFAULT 0,
           long_output_words INTEGER NOT NULL DEFAULT 0,
           long_output_max_words INTEGER NOT NULL DEFAULT 0,
           long_output_max_tokens INTEGER NOT NULL DEFAULT 0,
           long_output_json_valid INTEGER NOT NULL DEFAULT 0,
           benchmark_status TEXT NOT NULL DEFAULT 'NOT_RUN',
           error_summary TEXT DEFAULT '',
           benchmarked_at TEXT NOT NULL DEFAULT (datetime('now')),
           expires_at TEXT NOT NULL DEFAULT (datetime('now', '+7 days')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now')),
           PRIMARY KEY (provider_id, model_id)
         )`
      )
      .run()
      .catch(() => {});

    await ensureAdditiveColumns(db, "model_benchmarks", [
      { name: "length_obedience_ratio", sqlDef: "REAL" },
      { name: "glossary_accuracy", sqlDef: "REAL" },
      { name: "last_finish_reason", sqlDef: "TEXT" },
      { name: "benchmark_latency_ms", sqlDef: "INTEGER" },
    ]);

    // Ensure generation_defaults exists with deep depth
    await db
      .prepare(
        `INSERT OR IGNORE INTO bot_kv_settings (key, value_json)
         VALUES ('generation_defaults', '{"defaultDepth":"deep","defaultWordCount":3500,"minWords":2800,"defaultFormat":"comprehensive_guide","enableImages":true}')`
      )
      .run()
      .catch(() => {});

    // Upgrade obsolete active prompts (<= v2 or precision-over-length clause) to Master Prompt v3
    try {
      const activePrompt = await db
        .prepare("SELECT id, version_number, master_prompt FROM prompt_versions WHERE is_active = 1 ORDER BY version_number DESC LIMIT 1")
        .first<{ id: string; version_number: number; master_prompt?: string }>();
      if (
        !activePrompt ||
        Number(activePrompt.version_number || 0) <= 2 ||
        String(activePrompt.master_prompt || "").includes("بر طول مقاله اولویت دارد")
      ) {
        await db
          .prepare(
            `UPDATE prompt_versions
             SET is_active = 0,
                 approval_status = CASE WHEN approval_status = 'approved' THEN 'superseded' ELSE approval_status END
             WHERE is_active = 1`
          )
          .run()
          .catch(() => {});
        await db
          .prepare(
            `INSERT OR IGNORE INTO prompt_versions (
               id, version_number, master_prompt, seo_instructions, clinical_safety_notes,
               style_guidelines, target_audience, language, change_summary, editor_name,
               approval_status, is_active, proposed_by_ai, approved_at
             ) SELECT
               'prompt-master-v3',
               COALESCE((SELECT MAX(version_number) FROM prompt_versions), 0) + 1,
               ?, ?, ?, ?, ?, 'fa-IR', ?, 'Dentalfy System', 'approved', 1, 0, datetime('now')
             WHERE NOT EXISTS (SELECT 1 FROM prompt_versions WHERE is_active = 1)`
          )
          .bind(
            [
              "شما تحریریه علمی ارشد آکادمی دندانپزشکی دنتالفای (Dentalfy) هستید و برای دندانپزشکان عمومی، رزیدنت‌ها و دانشجویان سال‌های بالینی به زبان فارسی می‌نویسید.",
              "لحن و سبک نگارش: متخصص به همکار؛ علمی، روان، شفاف، عمیق و کاملاً کاربردی به زبان فارسی معیار و ساختار راست‌به‌چپ (RTL). از جملات کلیشه‌ای و مقدمه‌چینی‌های تکراری مطلقاً پرهیز کنید. اصطلاحات تخصصی کلیدی را در نخستین اشاره به‌طور کوتاه تعریف کرده و معادل انگلیسی دقیق را در پرانتز بیاورید.",
              "دقت املایی و واژگانی فارسی دندانپزشکی: همواره از املای معیار فارسی دندانپزشکی استفاده کنید (مانند «کشیدن دندان (اکسترکشن)»، «پری‌اپیکال (Periapical)»، «آماده‌سازی کانال (پرپریشن)»، «تیپینگ (Tipping)»، «تورک (Torque)»، «باکولینگوال (Buccolingual)»، «آلوئولار (Alveolar)»، «اندودنتیکس»، «پریودنتیکس»، «اکلوژن») و از آوانگاری‌های مخدوش خودداری کنید.",
              "ساختار جامع بالینی: مقاله عمیق باید دست‌کم ۱۲ بخش H2 هدفمند، زیربخش‌های تحلیلی H3، حداقل ۳ جدول html مقایسه‌ای یا ماتریس تصمیم‌گیری، سناریوی بالینی فرضی (آموزشی) با برچسب صریح، خطاهای رایج و پیشگیری، نکات عملی صندلی، پرسش‌های متداول بالینی، خودآزمایی و فهرست منابع تاییدشده داشته باشد و به طول و عمق کامل هدف دست یابد.",
              "صداقت علمی و پرهیز از جعل: هرگز مطالعه، نویسنده، دوز دارو، درصد یا آمار ساختگی تولید نکنید. هر جا منابع پژوهش جزئیات عددی یا مقایسه مستقیم ندارند، صریحاً محدودیت شواهد را بیان کنید.",
            ].join("\n\n"),
            "تولید عنوان سئوی حداکثر ۶۵ کاراکتر، متا دیسکریپشن ۱۴۵ کاراکتری شفاف، اسلاگ استاندارد انگلیسی kebab-case، ساختار سلسله‌مراتبی H2/H3، و کلمات کلیدی طبیعی.",
            "محتوا صرفاً جنبه آموزش علمی دارد و جایگزین تشخیص، معاینه بالینی یا طرح درمان اختصاصی توسط دندانپزشک نیست. در موضوعات پرریسک (دوز دارو، جراحی، ایمپلنت، آنتی‌بیوتیک، اطفال، اورژانس) هشدار بازبینی تخصصی و بیان محدودیت شواهد الزامی است.",
            "شروع با قلاب بالینی و نکات کلیدی، تقسیم بخش‌های H2 به زیربخش‌های H3 تحلیلی، املای معیار دندانپزشکی فارسی، جداول html ساختاریافته، چک‌لیست اجرایی، خطاهای رایج، سناریوی بالینی فرضی برچسب‌خورده، پرسش‌های متداول عمیق و آزمون خودارزیابی.",
            "دانشجویان دندانپزشکی، رزیدنت‌ها و دندانپزشکان عمومی و متخصص",
            "نسخه ۳ (ارتقای خودکار Runtime): ساختار مرجع جامع ۱۲+ بخشی، واژگان استاندارد و حذف کامل جمله محدودکننده طول"
          )
          .run()
          .catch(() => {});
        await db
          .prepare(
            `UPDATE prompt_versions
             SET is_active = 1, approval_status = 'approved'
             WHERE id = 'prompt-master-v3'
               AND NOT EXISTS (SELECT 1 FROM prompt_versions WHERE is_active = 1)`
          )
          .run()
          .catch(() => {});
      }
    } catch {}

    if ((!settingsColsOk || !jobColsOk || !stepColsOk) && typeof db === "object" && db !== null) {
      RUNTIME_SCHEMA_READY_CACHE.delete(db);
    }
  })();

  if (typeof db === "object" && db !== null) {
    RUNTIME_SCHEMA_READY_CACHE.set(db, run);
  }
  return run;
}

/**
 * Node.js local D1-compatible SQLite wrapper using built-in `node:sqlite` (Node 22+).
 * Allows running the exact Cloudflare D1 migrations and parameterized SQL queries
 * locally in tests and preview without external Wrangler/D1 credentials.
 */
export async function createLocalNodeD1Database(dbPath: string, migrationSql: string): Promise<D1DatabaseLike> {
  // @ts-ignore
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  try {
    sqlite.exec(migrationSql);
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (!msg.includes("duplicate column name")) {
      throw err;
    }
    // Persisted local dev DB already ran some ALTER TABLE ADD COLUMN migrations;
    // execute remaining statements individually skipping already-added columns.
    const statements = migrationSql
      .split(/;\s*(?:\r?\n|$)/)
      .map((s) => s.replace(/^(?:\s*--[^\r\n]*(?:\r?\n|$))+/, "").trim())
      .filter(Boolean);
    for (const stmt of statements) {
      try {
        sqlite.exec(`${stmt};`);
      } catch (stmtErr: any) {
        const stmtMsg = String(stmtErr?.message || "");
        if (/\bALTER\s+TABLE\s+.+\s+ADD\s+COLUMN\b/i.test(stmt) && stmtMsg.includes("duplicate column name")) {
          continue;
        }
        throw stmtErr;
      }
    }
  }

  const normalizeBindings = (values: unknown[]) =>
    values.map((v) => {
      if (v === undefined) return null;
      if (typeof v === "boolean") return v ? 1 : 0;
      return v;
    });

  const makeStatement = (query: string, boundValues: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStatement(query, normalizeBindings(values));
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(query);
      const row = stmt.get(...(boundValues as any[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) {
        return (row[colName] ?? null) as T | null;
      }
      return row as T;
    },
    async all<T = Record<string, unknown>>(): Promise<D1PreparedResult<T>> {
      const stmt = sqlite.prepare(query);
      const rows = stmt.all(...(boundValues as any[])) as T[];
      return {
        results: rows,
        success: true,
        meta: { changes: 0, last_row_id: 0 },
      };
    },
    async run(): Promise<D1PreparedResult> {
      const stmt = sqlite.prepare(query);
      const info = stmt.run(...(boundValues as any[]));
      return {
        results: [],
        success: true,
        meta: {
          changes: Number(info.changes || 0),
          last_row_id: Number(info.lastInsertRowid || 0),
        },
      };
    },
  });

  return {
    prepare(query: string) {
      return makeStatement(query);
    },
    async exec(query: string) {
      const start = Date.now();
      sqlite.exec(query);
      return { count: 1, duration: Date.now() - start };
    },
    async batch<T = unknown>(statements: D1PreparedStatementLike[]) {
      sqlite.exec("BEGIN IMMEDIATE;");
      try {
        const results: D1PreparedResult<T>[] = [];
        for (const s of statements) {
          const r = (await s.all<T>()) as D1PreparedResult<T>;
          results.push(r);
        }
        sqlite.exec("COMMIT;");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK;");
        throw err;
      }
    },
  };
}
