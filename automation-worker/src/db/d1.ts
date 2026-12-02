import type { D1DatabaseLike, D1PreparedResult, D1PreparedStatementLike } from "../types.ts";

/**
 * Ensures idempotent schema migration and seed records on any D1 database instance.
 */
export async function ensureAutomationSeedData(db: D1DatabaseLike, defaults?: {
  dentalfyBaseUrl?: string;
  defaultLanguage?: string;
  defaultTimezone?: string;
}): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS bot_users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT 'اپراتور ربات تحریریه',
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      is_active INTEGER NOT NULL DEFAULT 1,
      last_login_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bot_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES bot_users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      user_agent TEXT DEFAULT '',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_bot_sessions_token ON bot_sessions(token_hash, expires_at);
    CREATE TABLE IF NOT EXISTS bot_kv_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS author_connections (
      id TEXT PRIMARY KEY DEFAULT 'default',
      email TEXT NOT NULL DEFAULT '',
      dentalfy_base_url TEXT NOT NULL DEFAULT 'https://dentalfy.ir',
      encrypted_password TEXT,
      password_iv TEXT,
      auth_mode TEXT NOT NULL DEFAULT 'author_session',
      encrypted_session_json TEXT,
      session_iv TEXT,
      author_id TEXT,
      author_name TEXT,
      author_role TEXT,
      author_permissions_json TEXT NOT NULL DEFAULT '[]',
      connection_status TEXT NOT NULL DEFAULT 'disconnected',
      last_login_at TEXT,
      last_verified_at TEXT,
      session_expires_at TEXT,
      last_error_code TEXT,
      last_error_message TEXT,
      login_attempt_count INTEGER NOT NULL DEFAULT 0,
      failed_attempt_count INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,
      rate_limited_until TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS activity_logs (
      id TEXT PRIMARY KEY,
      timestamp_utc TEXT NOT NULL,
      display_timestamp TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      severity TEXT NOT NULL DEFAULT 'INFO',
      category TEXT NOT NULL DEFAULT 'system',
      action TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'info',
      job_id TEXT,
      article_id TEXT,
      provider_id TEXT,
      model_id TEXT,
      duration_ms INTEGER,
      error_code TEXT,
      details_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_activity_logs_ts ON activity_logs(timestamp_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_activity_logs_sev_cat ON activity_logs(severity, category, status);
    CREATE INDEX IF NOT EXISTS idx_activity_logs_job ON activity_logs(job_id);
    CREATE TABLE IF NOT EXISTS error_logs (
      id TEXT PRIMARY KEY,
      activity_log_id TEXT,
      timestamp_utc TEXT NOT NULL,
      display_timestamp TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      severity TEXT NOT NULL DEFAULT 'ERROR',
      category TEXT NOT NULL,
      action TEXT NOT NULL,
      message TEXT NOT NULL,
      error_code TEXT,
      stack_or_details TEXT,
      job_id TEXT,
      article_id TEXT,
      is_resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_error_logs_ts ON error_logs(timestamp_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_error_logs_cat_sev ON error_logs(category, severity);
    CREATE INDEX IF NOT EXISTS idx_error_logs_job ON error_logs(job_id);
    CREATE TABLE IF NOT EXISTS weekly_reports (
      id TEXT PRIMARY KEY,
      period_start_utc TEXT NOT NULL,
      period_end_utc TEXT NOT NULL,
      period_label TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      generated_at_utc TEXT NOT NULL,
      trigger_type TEXT NOT NULL DEFAULT 'scheduled',
      status TEXT NOT NULL DEFAULT 'completed',
      summary_json TEXT NOT NULL,
      markdown_report TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(period_start_utc, period_end_utc)
    );
    CREATE INDEX IF NOT EXISTS idx_weekly_reports_period ON weekly_reports(period_end_utc DESC);
    CREATE TABLE IF NOT EXISTS weekly_report_settings (
      id TEXT PRIMARY KEY DEFAULT 'default',
      enabled INTEGER NOT NULL DEFAULT 1,
      report_day INTEGER NOT NULL DEFAULT 5,
      report_time TEXT NOT NULL DEFAULT '09:00',
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      retention_days INTEGER NOT NULL DEFAULT 90,
      last_generated_at TEXT,
      next_run_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  await db
    .prepare(
      `INSERT OR IGNORE INTO author_connections (id, dentalfy_base_url, auth_mode, connection_status)
       VALUES ('default', ?, 'author_session', 'disconnected')`
    )
    .bind(defaults?.dentalfyBaseUrl || "https://dentalfy.ir")
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO weekly_report_settings (id, enabled, report_day, report_time, timezone, retention_days)
       VALUES ('default', 1, 5, '09:00', ?, 90)`
    )
    .bind(defaults?.defaultTimezone || "Asia/Tehran")
    .run();

  const existingSettings = await db
    .prepare("SELECT id FROM automation_settings WHERE id = ?")
    .bind("default")
    .first();

  if (!existingSettings) {
    const nextReview = new Date(Date.now() + 14 * 86400000).toISOString();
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

  const existingPrompt = await db
    .prepare("SELECT id FROM prompt_versions WHERE is_active = 1 LIMIT 1")
    .first();

  if (!existingPrompt) {
    const defaultMasterPrompt = [
      "شما تحریریه علمی ارشد آکادمی دندانپزشکی دنتالفای (Dentalfy) هستید.",
      "هدف: تولید مقالات آموزشی عمیق، کاربردی، علمی و کاملاً مستند برای دانشجویان دندانپزشکی و دندانپزشکان فارسی‌زبان.",
      "زبان و لحن: فارسی معیار، علمی، روان، بدون تکرار یا حشو و زوائد، با ساختار کامل راست‌به‌چپ (RTL). برای اصطلاحات تخصصی کلیدی، معادل دقیق انگلیسی را در پرانتز ذکر کنید.",
      "ساختار مقاله: هدف یادگیری، مقدمه بالینی، مبانی علمی و شواهد، پروتکل‌ها یا مفاهیم گام‌به‌گام، نکات کلینیکی مهم، خطاهای رایج و پیشگیری، جدول مقایسه‌ای یا چک‌لیست در صورت تناسب، جمع‌بندی و محدودیت‌های شواهد، و فهرست منابع تاییدشده.",
      "اصل طلایی کیفیت: دقت علمی و کاربرد واقعی بالینی بر طول مقاله اولویت دارد. هرگز مطالب عمومی، تکراری یا کلیشه‌ای تولید نکنید.",
      "سئو استاندارد: عنوان جستجوپذیر و دقیق، خلاصه اجرایی شفاف، تیترهای سلسله‌مراتبی منطقی و کلمات کلیدی طبیعی بدون Keyword Stuffing.",
    ].join("\n\n");

    await db
      .prepare(
        `INSERT INTO prompt_versions (
          id, version_number, master_prompt, seo_instructions, clinical_safety_notes,
          style_guidelines, target_audience, language, change_summary, editor_name,
          approval_status, is_active, proposed_by_ai, approved_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 1, 0, datetime('now'))`
      )
      .bind(
        "prompt-v1",
        defaultMasterPrompt,
        "تولید عنوان سئوی حداکثر ۶۵ کاراکتر، متا دیسکریپشن ۱۴۵ کاراکتری شفاف، اسلاگ طبیعی انگلیسی یا فینگلیش استاندارد، و پیشنهاد لینک داخلی مرتبط با دسته‌بندی.",
        "محتوا صرفاً جنبه آموزش علمی دارد و جایگزین تشخیص یا طرح درمان اختصاصی توسط دندانپزشک نیست. در موضوعات پرریسک (دوز دارو، جراحی، ایمپلنت، آنتی‌بیوتیک، اطفال، اورژانس) هشدار بازبینی تخصصی الزامی است.",
        "استفاده از تیترهای H2 و H3 منظم، لیست‌های نکته‌محور، جداول مقایسه‌ای خوانا و پرهیز از ادعاهای مطلق بدون پشتوانه کارآزمایی یا گایدلاین.",
        "دانشجویان دندانپزشکی و دندانپزشکان عمومی و متخصص",
        "fa-IR",
        "نسخه اولیه پرامپت جامع تحریریه دنتالفای",
        "Dentalfy System"
      )
      .run();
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

/**
 * Node.js local D1-compatible SQLite wrapper using built-in `node:sqlite` (Node 22+).
 * Allows running the exact Cloudflare D1 migrations and parameterized SQL queries
 * locally in tests and preview without external Wrangler/D1 credentials.
 */
export async function createLocalNodeD1Database(dbPath: string, migrationSql: string): Promise<D1DatabaseLike> {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(migrationSql);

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
