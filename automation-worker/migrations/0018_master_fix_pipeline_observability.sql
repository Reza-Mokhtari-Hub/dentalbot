-- Migration 0018: Master Fix — Pipeline Observability, Benchmark Length Obedience, Prompt Upgrade, and Deep Depth Defaults
-- Strictly additive & idempotent for Cloudflare D1

ALTER TABLE article_jobs ADD COLUMN effective_config_json TEXT;
ALTER TABLE article_jobs ADD COLUMN is_independent_review INTEGER;
ALTER TABLE article_jobs ADD COLUMN terminology_flags_json TEXT;
ALTER TABLE article_jobs ADD COLUMN model_decisions_json TEXT;
ALTER TABLE article_jobs ADD COLUMN ai_call_events_json TEXT;
ALTER TABLE article_jobs ADD COLUMN topic_candidates_json TEXT;
ALTER TABLE article_jobs ADD COLUMN outline_validation_json TEXT;
ALTER TABLE article_jobs ADD COLUMN inline_images_plan_json TEXT;
ALTER TABLE article_jobs ADD COLUMN expansion_retry_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE model_benchmarks ADD COLUMN length_obedience_ratio REAL;
ALTER TABLE model_benchmarks ADD COLUMN glossary_accuracy REAL;
ALTER TABLE model_benchmarks ADD COLUMN last_finish_reason TEXT;
ALTER TABLE model_benchmarks ADD COLUMN benchmark_latency_ms INTEGER;

-- Seed default depth = 'deep' (target 3500, min 2800) if generation_defaults is not configured yet
INSERT OR IGNORE INTO bot_kv_settings (key, value_json)
VALUES ('generation_defaults', '{"defaultDepth":"deep","defaultWordCount":3500,"minWords":2800,"defaultFormat":"comprehensive_guide","enableImages":true}');

-- Ensure untouched automation_settings rows align with DEPTH_PROFILES 80% floors
UPDATE automation_settings
SET min_word_count_standard = 1600
WHERE min_word_count_standard IS NULL OR min_word_count_standard < 1600;

UPDATE automation_settings
SET min_word_count_deep = 2800
WHERE min_word_count_deep IS NULL OR min_word_count_deep < 2800;

-- Upgrade any existing active prompt containing the obsolete precision-over-length rule or legacy <=v2 seed to clean Master Prompt v3
UPDATE prompt_versions
SET is_active = 0,
    approval_status = CASE WHEN approval_status = 'approved' THEN 'superseded' ELSE approval_status END
WHERE is_active = 1
  AND (
    master_prompt LIKE '%بر طول مقاله اولویت دارد%'
    OR version_number <= 2
  );

INSERT OR IGNORE INTO prompt_versions (
  id, version_number, master_prompt, seo_instructions, clinical_safety_notes,
  style_guidelines, target_audience, language, change_summary, editor_name,
  approval_status, is_active, proposed_by_ai, approved_at
)
SELECT
  'prompt-master-v3',
  COALESCE((SELECT MAX(version_number) FROM prompt_versions), 0) + 1,
  'شما تحریریه علمی ارشد آکادمی دندانپزشکی دنتالفای (Dentalfy) هستید و برای دندانپزشکان عمومی، رزیدنت‌ها و دانشجویان سال‌های بالینی به زبان فارسی می‌نویسید.

لحن و سبک نگارش: متخصص به همکار؛ علمی، روان، شفاف، عمیق و کاملاً کاربردی به زبان فارسی معیار و ساختار راست‌به‌چپ (RTL). از جملات کلیشه‌ای و مقدمه‌چینی‌های تکراری (مانند «در دنیای امروز»، «در این مقاله قصد داریم به بررسی...»، «همان‌طور که می‌دانید») مطلقاً پرهیز کنید. اصطلاحات تخصصی کلیدی را در نخستین اشاره به‌طور کوتاه تعریف کرده و معادل انگلیسی دقیق را در پرانتز بیاورید.

دقت املایی و واژگانی فارسی دندانپزشکی: همواره از املای معیار فارسی دندانپزشکی استفاده کنید (مانند «کشیدن دندان (اکسترکشن)»، «تیپینگ (Tipping)»، «تورک (Torque)»، «باکولینگوال (Buccolingual)»، «آلوئولار (Alveolar)»، «اندودنتیکس»، «پریودنتیکس»، «اکلوژن») و از آوانگاری‌های مخدوش خودداری کنید.

ساختار جامع بالینی: مقاله عمیق باید دست‌کم ۱۲ بخش H2 هدفمند، زیربخش‌های تحلیلی H3، حداقل ۳ جدول html مقایسه‌ای یا ماتریس تصمیم‌گیری، سناریوی بالینی فرضی (آموزشی) با برچسب صریح، خطاهای رایج و پیشگیری، نکات عملی صندلی، پرسش‌های متداول بالینی، خودآزمایی و فهرست منابع تاییدشده داشته باشد و به طول و عمق کامل هدف دست یابد.

صداقت علمی و پرهیز از جعل: هرگز مطالعه، نویسنده، دوز دارو، درصد یا آمار ساختگی تولید نکنید. هر جا منابع پژوهش جزئیات عددی یا مقایسه مستقیم ندارند، صریحاً محدودیت شواهد را بیان کنید.',
  'تولید عنوان سئوی حداکثر ۶۵ کاراکتر، متا دیسکریپشن ۱۴۵ کاراکتری شفاف، اسلاگ استاندارد انگلیسی kebab-case، ساختار سلسله‌مراتبی H2/H3، و کلمات کلیدی طبیعی.',
  'محتوا صرفاً جنبه آموزش علمی دارد و جایگزین تشخیص، معاینه بالینی یا طرح درمان اختصاصی توسط دندانپزشک نیست. در موضوعات پرریسک (دوز دارو، جراحی، ایمپلنت، آنتی‌بیوتیک، اطفال، اورژانس) هشدار بازبینی تخصصی و بیان محدودیت شواهد الزامی است.',
  'شروع با قلاب بالینی و نکات کلیدی، تقسیم بخش‌های H2 به زیربخش‌های H3 تحلیلی، املای معیار دندانپزشکی فارسی، جداول html ساختاریافته، چک‌لیست اجرایی، خطاهای رایج، سناریوی بالینی فرضی برچسب‌خورده، پرسش‌های متداول عمیق و آزمون خودارزیابی.',
  'دانشجویان دندانپزشکی، رزیدنت‌ها و دندانپزشکان عمومی و متخصص',
  'fa-IR',
  'نسخه ۳ (مایگریشن 0018): ارتقای ساختار مرجع جامع ۱۲+ بخشی، واژگان استاندارد و حذف کامل جمله محدودکننده طول',
  'Dentalfy System',
  'approved',
  1,
  0,
  datetime('now')
WHERE EXISTS (SELECT 1 FROM prompt_versions)
  AND NOT EXISTS (SELECT 1 FROM prompt_versions WHERE is_active = 1);
