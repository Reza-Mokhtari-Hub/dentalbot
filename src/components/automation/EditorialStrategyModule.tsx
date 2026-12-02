import React from "react";
import {
  BookOpen,
  Calendar,
  CalendarClock,
  Clock,
  Equal,
  FileText,
  History,
  Lock,
  Plus,
  RefreshCw,
  Scale,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import { autoApi } from "./automationApi";

export interface EditorialStrategyModuleProps {
  mode: "generation_settings" | "prompts" | "topics" | "schedule";
  settings: any;
  onRefreshOverview: () => Promise<void>;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

const WEEKDAY_NAMES = ["یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنج‌شنبه", "جمعه", "شنبه"];

export const ARTICLE_FORMAT_OPTIONS = [
  { value: "comprehensive_guide", label: "راهنمای جامع آموزشی (Comprehensive Guide)" },
  { value: "clinical_guide", label: "پروتکل و راهنمای بالینی (Clinical Guide)" },
  { value: "evidence_summary", label: "خلاصه شواهد علمی (Evidence Summary)" },
  { value: "topic_comparison", label: "مرور مقایسه‌ای متدها و مواد (Comparison)" },
  { value: "step_by_step_checklist", label: "چک‌لیست گام‌به‌گام اجرایی" },
  { value: "case_based", label: "تحلیل سناریوی بالینی (Case-Based)" },
  { value: "common_mistakes", label: "خطاهای رایج بالینی و پیشگیری" },
  { value: "clinical_decision_support", label: "تصمیم‌یار بالینی (Decision Support)" },
  { value: "research_update", label: "تازه‌های پژوهش و مقالات روز" },
  { value: "material_review", label: "نقد و بررسی مواد دندانپزشکی" },
  { value: "exam_prep", label: "آمادگی آزمون‌ها و بورد تخصصی" },
  { value: "student_resource", label: "منبع آموزشی ویژه دانشجویان" },
  { value: "faq", label: "پرسش و پاسخ تخصصی (FAQ)" },
  { value: "technology_explanation", label: "معرفی فناوری و تجهیزات نوین" },
];

export const ARTICLE_LENGTH_OPTIONS = [
  { value: "short", label: "خلاصه کلینیکی (۹۰۰–۱۲۰۰ کلمه)" },
  { value: "standard", label: "استاندارد آکادمیک (۱۵۰۰–۲۰۰۰ کلمه)" },
  { value: "detailed", label: "تفصیلی تخصصی (۲۲۰۰–۳۰۰۰ کلمه)" },
  { value: "comprehensive", label: "مرجع جامع (۳۲۰۰+ کلمه)" },
];

export function EditorialStrategyModule({
  mode,
  settings,
  onRefreshOverview,
  showToast,
}: EditorialStrategyModuleProps) {
  const [busy, setBusy] = React.useState("");

  // Section 5: Generation Defaults state
  const [genFormat, setGenFormat] = React.useState("comprehensive_guide");
  const [genDepth, setGenDepth] = React.useState("standard");
  const [genWordCount, setGenWordCount] = React.useState(1800);
  const [genAudience, setGenAudience] = React.useState("دانشجویان دندانپزشکی و دندانپزشکان عمومی");
  const [genEnableImages, setGenEnableImages] = React.useState(true);
  const [genRequireDisclaimer, setGenRequireDisclaimer] = React.useState(true);
  const [defaultLanguage, setDefaultLanguage] = React.useState("fa-IR");
  const [defaultSubStatus, setDefaultSubStatus] = React.useState<"pending" | "draft" | "published">("pending");
  const [autoPublishEnabled, setAutoPublishEnabled] = React.useState(false);
  const [qualityThreshold, setQualityThreshold] = React.useState(85);
  const [maxRevisionAttempts, setMaxRevisionAttempts] = React.useState(2);
  const [dedupeRejectThreshold, setDedupeRejectThreshold] = React.useState(0.82);
  const [promptReviewDays, setPromptReviewDays] = React.useState(14);

  // Section 6: Prompts state
  const [versions, setVersions] = React.useState<any[]>([]);
  const [masterPrompt, setMasterPrompt] = React.useState("");
  const [seoInstructions, setSeoInstructions] = React.useState("");
  const [clinicalSafetyNotes, setClinicalSafetyNotes] = React.useState("");
  const [styleGuidelines, setStyleGuidelines] = React.useState("");
  const [targetAudience, setTargetAudience] = React.useState("دانشجویان و دندانپزشکان");
  const [promptLang, setPromptLang] = React.useState("fa-IR");
  const [changeSummary, setChangeSummary] = React.useState("");

  // Section 7: Categories & Topics state
  const [balanceReport, setBalanceReport] = React.useState<any>(null);
  const [taxonomy, setTaxonomy] = React.useState<any[]>([]);
  const [topics, setTopics] = React.useState<any[]>([]);
  const [editingCat, setEditingCat] = React.useState<any>(null);
  const [newTopicTitle, setNewTopicTitle] = React.useState("");
  const [newTopicCat, setNewTopicCat] = React.useState("");
  const [newTopicAngle, setNewTopicAngle] = React.useState("");

  // Section 8: Calendar & Scheduler state
  const [calendarEntries, setCalendarEntries] = React.useState<any[]>([]);
  const [calDate, setCalDate] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [calTime, setCalTime] = React.useState("09:00");
  const [calCat, setCalCat] = React.useState("دندانپزشکی ترمیمی و زیبایی");
  const [calTopic, setCalTopic] = React.useState("");
  const [calFormat, setCalFormat] = React.useState("comprehensive_guide");

  const [schedEnabled, setSchedEnabled] = React.useState(false);
  const [schedMode, setSchedMode] = React.useState("daily");
  const [dailyCount, setDailyCount] = React.useState(1);
  const [intervalValue, setIntervalValue] = React.useState(6);
  const [intervalUnit, setIntervalUnit] = React.useState("hours");
  const [weeklyDays, setWeeklyDays] = React.useState<number[]>([6, 1, 3]);
  const [postingTimesStr, setPostingTimesStr] = React.useState("09:00");
  const [timezone, setTimezone] = React.useState("Asia/Tehran");
  const [quietStart, setQuietStart] = React.useState("");
  const [quietEnd, setQuietEnd] = React.useState("");
  const [dailyLimit, setDailyLimit] = React.useState(2);
  const [weeklyLimit, setWeeklyLimit] = React.useState(10);
  const [monthlyLimit, setMonthlyLimit] = React.useState(40);
  const [minHoursBetween, setMinHoursBetween] = React.useState(4);
  const [maxConcurrent, setMaxConcurrent] = React.useState(1);
  const [missedPolicy, setMissedPolicy] = React.useState("run_once");

  const loadPrompts = React.useCallback(async () => {
    const res = await autoApi("/prompts");
    if (res.ok) {
      const list = res.data?.versions || [];
      setVersions(list);
      const active = list.find((v: any) => v.is_active) || list[0];
      if (active) {
        setMasterPrompt(active.master_prompt || "");
        setSeoInstructions(active.seo_instructions || "");
        setClinicalSafetyNotes(active.clinical_safety_notes || "");
        setStyleGuidelines(active.style_guidelines || "");
        setTargetAudience(active.target_audience || "دانشجویان و دندانپزشکان");
        setPromptLang(active.language || "fa-IR");
      }
    }
  }, []);

  const loadCategoriesAndTopics = React.useCallback(async () => {
    const [catRes, taxRes, topRes] = await Promise.all([
      autoApi("/categories"),
      autoApi("/taxonomy"),
      autoApi("/topics"),
    ]);
    if (catRes.ok) {
      setBalanceReport(catRes.data?.report || null);
      const firstCat = catRes.data?.report?.categories?.[0]?.dentalfyName;
      if (firstCat && !newTopicCat) setNewTopicCat(firstCat);
    }
    if (taxRes.ok) setTaxonomy(taxRes.data?.taxonomy || []);
    if (topRes.ok) setTopics(topRes.data?.topics || []);
  }, [newTopicCat]);

  const loadCalendar = React.useCallback(async () => {
    const res = await autoApi("/calendar");
    if (res.ok) setCalendarEntries(res.data?.entries || []);
  }, []);

  React.useEffect(() => {
    if (mode === "prompts") void loadPrompts();
    if (mode === "topics") void loadCategoriesAndTopics();
    if (mode === "schedule") {
      void loadCalendar();
      void loadCategoriesAndTopics();
    }
  }, [mode, loadPrompts, loadCategoriesAndTopics, loadCalendar]);

  React.useEffect(() => {
    if (settings) {
      if (settings.generationDefaults) {
        setGenFormat(settings.generationDefaults.defaultFormat || "comprehensive_guide");
        setGenDepth(settings.generationDefaults.defaultDepth || "standard");
        setGenWordCount(Number(settings.generationDefaults.defaultWordCount || 1800));
        setGenAudience(settings.generationDefaults.defaultAudience || "دانشجویان دندانپزشکی و دندانپزشکان عمومی");
        setGenEnableImages(settings.generationDefaults.enableImages !== false);
        setGenRequireDisclaimer(settings.generationDefaults.requireClinicalDisclaimer !== false);
      }
      setDefaultLanguage(settings.default_language || "fa-IR");
      const canPub = Boolean(settings.autoPublishEnabled) && settings.activeAuthMode === "author_session" && Boolean(settings.authorConnection?.canPublishDirectly);
      setAutoPublishEnabled(Boolean(settings.autoPublishEnabled));
      setDefaultSubStatus(
        settings.default_submission_status === "draft"
          ? "draft"
          : settings.default_submission_status === "published" && canPub
          ? "published"
          : "pending"
      );
      setQualityThreshold(Number(settings.quality_threshold || 85));
      setMaxRevisionAttempts(Number(settings.max_revision_attempts || 2));
      setDedupeRejectThreshold(Number(settings.dedupe_reject_threshold || 0.82));
      setPromptReviewDays(Number(settings.prompt_review_interval_days || 14));

      setSchedEnabled(Boolean(settings.is_enabled));
      setSchedMode(settings.schedule_mode || "daily");
      setDailyCount(Number(settings.daily_count || 1));
      setIntervalValue(Number(settings.interval_value || 6));
      setIntervalUnit(settings.interval_unit || "hours");
      try {
        setWeeklyDays(JSON.parse(settings.weekly_days_json || "[6,1,3]"));
      } catch {
        setWeeklyDays([6, 1, 3]);
      }
      try {
        const times = JSON.parse(settings.posting_times_json || '["09:00"]');
        setPostingTimesStr(Array.isArray(times) ? times.join(", ") : "09:00");
      } catch {
        setPostingTimesStr("09:00");
      }
      setTimezone(settings.timezone || "Asia/Tehran");
      setQuietStart(settings.quiet_hours_start || "");
      setQuietEnd(settings.quiet_hours_end || "");
      setDailyLimit(Number(settings.daily_article_limit || 2));
      setWeeklyLimit(Number(settings.weekly_article_limit || 10));
      setMonthlyLimit(Number(settings.monthly_article_limit || 40));
      setMinHoursBetween(Number(settings.min_hours_between_articles || 4));
      setMaxConcurrent(Number(settings.max_concurrent_jobs || 1));
      setMissedPolicy(settings.missed_job_policy || "run_once");
    }
  }, [settings]);

  // =========================================================================
  // SECTION 5: ARTICLE GENERATION SETTINGS
  // =========================================================================
  if (mode === "generation_settings") {
    const canPublishViaAuthor =
      settings?.activeAuthMode === "author_session" &&
      Boolean(settings?.authorConnection?.canPublishDirectly);
    const effectiveAutoPublish = canPublishViaAuthor && autoPublishEnabled;

    return (
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy("save-gen-settings");
          const safeStatus =
            defaultSubStatus === "published" && !effectiveAutoPublish
              ? "pending"
              : defaultSubStatus;
          const res = await autoApi("/settings", {
            method: "PUT",
            body: {
              defaultLanguage,
              autoPublishEnabled: effectiveAutoPublish,
              defaultSubmissionStatus: safeStatus,
              qualityThreshold,
              maxRevisionAttempts,
              dedupeRejectThreshold,
              promptReviewIntervalDays: promptReviewDays,
              generationDefaults: {
                defaultFormat: genFormat,
                defaultDepth: genDepth,
                defaultWordCount: genWordCount,
                defaultAudience: genAudience,
                enableImages: genEnableImages,
                requireClinicalDisclaimer: genRequireDisclaimer,
              },
            },
          });
          setBusy("");
          if (res.ok) {
            showToast("تنظیمات پیش‌فرض تولید مقاله با موفقیت ذخیره شد.", "success");
            await onRefreshOverview();
          } else {
            showToast(res.error || "خطا در ذخیره تنظیمات تولید", "error");
          }
        }}
        className="space-y-6"
      >
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <SlidersHorizontal className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              تنظیمات استاندارد تولید مقاله و کنترل‌های انتشار
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              مقادیر پیش‌فرض برای اجراهای زمان‌بندی‌شده و فرم تولید دستی از این بخش خوانده می‌شوند.
            </p>
          </div>
          <div
            className={`px-3.5 py-2 rounded-xl border text-xs font-extrabold flex items-center gap-2 shrink-0 ${
              effectiveAutoPublish
                ? "bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300"
                : "bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300"
            }`}
          >
            <ShieldCheck className="w-4 h-4" />
            {effectiveAutoPublish
              ? "انتشار مستقیم خودکار فعال است (حساب نویسنده)"
              : "حالت ایمن فعال است (فقط pending / draft)"}
          </div>
        </div>

        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
          <h3 className="text-sm font-black text-slate-900 dark:text-white">ساختار و مشخصات پیش‌فرض مقاله</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label htmlFor="gs-format" className="text-xs font-bold block">
                قالب پیش‌فرض مقاله
              </label>
              <select
                id="gs-format"
                value={genFormat}
                onChange={(e) => setGenFormat(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                {ARTICLE_FORMAT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-depth" className="text-xs font-bold block">
                عمق محتوایی پیش‌فرض
              </label>
              <select
                id="gs-depth"
                value={genDepth}
                onChange={(e) => setGenDepth(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                {ARTICLE_LENGTH_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-wordcount" className="text-xs font-bold block">
                تعداد کلمات هدف
              </label>
              <input
                id="gs-wordcount"
                type="number"
                min={600}
                max={6000}
                value={genWordCount}
                onChange={(e) => setGenWordCount(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-language" className="text-xs font-bold block">
                زبان خروجی مقالات
              </label>
              <select
                id="gs-language"
                value={defaultLanguage}
                onChange={(e) => setDefaultLanguage(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="fa-IR">فارسی تخصصی (fa-IR)</option>
                <option value="en-US">انگلیسی علمی (en-US)</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-substatus" className="text-xs font-bold block">
                وضعیت ارسال به دنتالفای (
                <span dir="ltr" className="font-mono">
                  {settings?.activeAuthMode === "automation_token" ? "POST /api/automation/posts" : "POST /api/posts/create"}
                </span>
                )
              </label>
              <select
                id="gs-substatus"
                value={defaultSubStatus}
                onChange={(e) => {
                  const v = e.target.value;
                  setDefaultSubStatus(v === "draft" ? "draft" : v === "published" && effectiveAutoPublish ? "published" : "pending");
                }}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="pending">در صف بازبینی سردبیر (pending)</option>
                <option value="draft">پیش‌نویس خصوصی (draft)</option>
                {effectiveAutoPublish && (
                  <option value="published">انتشار مستقیم در سایت (published — با مجوز نویسنده)</option>
                )}
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-audience" className="text-xs font-bold block">
                مخاطب هدف پیش‌فرض
              </label>
              <input
                id="gs-audience"
                type="text"
                value={genAudience}
                onChange={(e) => setGenAudience(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div className="space-y-1">
              <label htmlFor="gs-qthresh" className="text-xs font-bold block">
                حداقل امتیاز قبولی کیفیت (از ۱۰۰)
              </label>
              <input
                id="gs-qthresh"
                type="number"
                min={50}
                max={99}
                value={qualityThreshold}
                onChange={(e) => setQualityThreshold(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-revisions" className="text-xs font-bold block">
                حداکثر تلاش بازنویسی خودکار
              </label>
              <input
                id="gs-revisions"
                type="number"
                min={0}
                max={5}
                value={maxRevisionAttempts}
                onChange={(e) => setMaxRevisionAttempts(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-dedupe" className="text-xs font-bold block">
                آستانه رد تشابه تکراری (0.50–0.98)
              </label>
              <input
                id="gs-dedupe"
                type="number"
                step="0.01"
                min={0.5}
                max={0.98}
                value={dedupeRejectThreshold}
                onChange={(e) => setDedupeRejectThreshold(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-reviewdays" className="text-xs font-bold block">
                دوره بازنگری پرامپت (روز)
              </label>
              <input
                id="gs-reviewdays"
                type="number"
                min={3}
                max={90}
                value={promptReviewDays}
                onChange={(e) => setPromptReviewDays(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
            <div className="flex flex-wrap gap-5">
              <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={genEnableImages}
                  onChange={(e) => setGenEnableImages(e.target.checked)}
                  className="accent-indigo-600"
                />
                پیشنهاد تصویر و تطبیق رسانه هنگام تولید
              </label>
              <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={genRequireDisclaimer}
                  onChange={(e) => setGenRequireDisclaimer(e.target.checked)}
                  className="accent-indigo-600"
                />
                الزام درج سلب مسئولیت بالینی آموزشی در مقالات پزشکی
              </label>
              {canPublishViaAuthor && (
                <label className="flex items-center gap-2 text-xs font-bold text-amber-800 dark:text-amber-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoPublishEnabled}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAutoPublishEnabled(next);
                      if (!next && defaultSubStatus === "published") {
                        setDefaultSubStatus("pending");
                      }
                    }}
                    className="accent-amber-600"
                  />
                  اجازه انتشار مستقیم خودکار (فقط برای نقش مجاز در حساب نویسنده)
                </label>
              )}
            </div>
            <button
              type="submit"
              disabled={busy === "save-gen-settings"}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              {busy === "save-gen-settings" ? "در حال ذخیره..." : "ذخیره تنظیمات تولید مقاله"}
            </button>
          </div>
        </section>
      </form>
    );
  }

  // =========================================================================
  // SECTION 6: EDITORIAL MASTER PROMPT
  // =========================================================================
  if (mode === "prompts") {
    return (
      <div className="space-y-6">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <FileText className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              پرامپت جامع تحریریه و معماری ۵ لایه
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              قوانین ایمنی سیستم (لایه ۱) غیرقابل تغییر هستند. پرامپت جامع شما (لایه ۲) همراه با دستورالعمل دسته، مقاله و وظیفه ترکیب می‌شود.
            </p>
          </div>
          <button
            type="button"
            disabled={busy === "review-proposal"}
            onClick={async () => {
              setBusy("review-proposal");
              const res = await autoApi("/prompts/review-proposal", { method: "POST", body: {} });
              setBusy("");
              if (res.ok) {
                showToast(
                  res.data?.autoAdopted
                    ? "پیشنهاد بازنگری هوش مصنوعی ایجاد و فعال شد."
                    : "پیشنهاد بازبینی جدید ثبت شد و منتظر تایید مدیر در تاریخچه است.",
                  "success"
                );
                await loadPrompts();
              } else {
                showToast(res.error || "ابتدا مدل task_planning را در بخش انتخاب مدل و زنجیره تنظیم کنید.", "error");
              }
            }}
            className="px-4 py-2 bg-slate-900 dark:bg-indigo-600 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Sparkles className="w-4 h-4" />
            {busy === "review-proposal" ? "در حال تحلیل..." : "تولید پیشنهاد بهبود توسط AI"}
          </button>
        </div>

        {/* Immutable Layer 1 Safety Rules */}
        <div className="bg-slate-100 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2">
          <p className="text-xs font-extrabold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
            <Lock className="w-4 h-4 text-indigo-500" />
            لایه ۱ — قوانین غیرقابل تغییر ایمنی بالینی و تحریریه (Immutable System Safety Rules)
          </p>
          <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
            ممنوعیت جعل DOI/PMID یا آمار کلینیکی · ممنوعیت انتشار مستقیم بدون بررسی انسانی · تلقی منابع پژوهشی خارجی به‌عنوان داده غیرمعتمد (محافظت در برابر Prompt Injection) · الزام درج هشدار آموزشی در موضوعات جراحی، ایمپلنت، دارویی، کودکان و اورژانس.
          </p>
        </div>

        {/* Editable Master Prompt Form */}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy("save-prompt");
            const res = await autoApi("/prompts", {
              method: "POST",
              body: {
                masterPrompt,
                seoInstructions,
                clinicalSafetyNotes,
                styleGuidelines,
                targetAudience,
                language: promptLang,
                changeSummary: changeSummary || "بروزرسانی پرامپت جامع تحریریه",
                autoActivate: true,
              },
            });
            setBusy("");
            if (res.ok) {
              showToast(`نسخه ${res.data?.version?.version_number} ذخیره و فعال شد.`, "success");
              setChangeSummary("");
              await loadPrompts();
            } else {
              showToast(res.error || "خطا در ذخیره پرامپت", "error");
            }
          }}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label htmlFor="pr-lang" className="text-xs font-bold block">
                زبان پیش‌فرض خروجی
              </label>
              <select
                id="pr-lang"
                value={promptLang}
                onChange={(e) => setPromptLang(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="fa-IR">فارسی تخصصی (fa-IR — پیش‌فرض)</option>
                <option value="en-US">انگلیسی علمی (en-US)</option>
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="pr-aud" className="text-xs font-bold block">
                مخاطب هدف
              </label>
              <input
                id="pr-aud"
                type="text"
                value={targetAudience}
                onChange={(e) => setTargetAudience(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="pr-master" className="text-xs font-bold block">
              پرامپت جامع تحریریه (Master Editorial Prompt)
            </label>
            <textarea
              id="pr-master"
              rows={7}
              required
              value={masterPrompt}
              onChange={(e) => setMasterPrompt(e.target.value)}
              className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs leading-relaxed"
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label htmlFor="pr-seo" className="text-xs font-bold block">
                دستورالعمل سئو (SEO)
              </label>
              <textarea
                id="pr-seo"
                rows={4}
                value={seoInstructions}
                onChange={(e) => setSeoInstructions(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs leading-relaxed"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="pr-safety" className="text-xs font-bold block">
                نکات ایمنی بالینی
              </label>
              <textarea
                id="pr-safety"
                rows={4}
                value={clinicalSafetyNotes}
                onChange={(e) => setClinicalSafetyNotes(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs leading-relaxed"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="pr-style" className="text-xs font-bold block">
                راهنمای نگارش و ساختار
              </label>
              <textarea
                id="pr-style"
                rows={4}
                value={styleGuidelines}
                onChange={(e) => setStyleGuidelines(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs leading-relaxed"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 pt-2">
            <input
              type="text"
              aria-label="توضیح تغییرات نسخه پرامپت"
              value={changeSummary}
              onChange={(e) => setChangeSummary(e.target.value)}
              placeholder="توضیح تغییرات این نسخه..."
              className="flex-1 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
            <button
              type="submit"
              disabled={busy === "save-prompt"}
              className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
            >
              {busy === "save-prompt" ? "در حال ثبت نسخه جدید..." : "ثبت و فعال‌سازی نسخه جدید"}
            </button>
          </div>
        </form>

        {/* Version History */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-3">
          <h3 className="text-sm font-black flex items-center gap-2">
            <History className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            تاریخچه نسخه‌ها و پیشنهادهای بازنگری
          </h3>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {versions.map((v) => (
              <div key={v.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-black tabular-nums">نسخه {v.version_number}</span>
                    {v.is_active ? (
                      <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 text-[11px] font-bold">
                        فعال
                      </span>
                    ) : v.approval_status === "pending_review" ? (
                      <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-700 text-[11px] font-bold">
                        پیشنهاد در انتظار تایید
                      </span>
                    ) : null}
                    {v.proposed_by_ai ? (
                      <span className="text-[11px] text-indigo-600 dark:text-indigo-400 font-bold">پیشنهاد هوش مصنوعی</span>
                    ) : null}
                  </div>
                  <p className="text-slate-600 dark:text-slate-300">{v.change_summary}</p>
                  <p className="text-[11px] text-slate-400">
                    ویرایشگر: {v.editor_name} · {v.created_at ? new Date(v.created_at).toLocaleString("fa-IR") : ""}
                  </p>
                </div>
                {!v.is_active && (
                  <button
                    type="button"
                    onClick={async () => {
                      const res = await autoApi(`/prompts/${encodeURIComponent(v.id)}/activate`, {
                        method: "POST",
                        body: {},
                      });
                      if (res.ok) {
                        showToast(`نسخه ${v.version_number} فعال و بازگردانی شد.`, "success");
                        await loadPrompts();
                      }
                    }}
                    className="px-3.5 py-1.5 border border-indigo-300 text-indigo-700 dark:text-indigo-300 rounded-lg font-bold cursor-pointer whitespace-nowrap shrink-0"
                  >
                    تایید و فعال‌سازی این نسخه
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    );
  }

  // =========================================================================
  // SECTION 7: TOPIC & CATEGORY DISTRIBUTION
  // =========================================================================
  if (mode === "topics") {
    const cats: any[] = balanceReport?.categories || [];
    return (
      <div className="space-y-6">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-black flex items-center gap-2">
              <Scale className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              توزیع موضوعات و توازن دسته‌بندی‌ها
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              دسته‌بندی‌ها از سایت dentalfy.ir همگام‌سازی می‌شوند و الگوریتم چرخش عادلانه، موضوع بعدی را بر اساس کسری سهم انتخاب می‌کند.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={async () => {
                setBusy("sync");
                const r = await autoApi("/categories/sync", { method: "POST" });
                setBusy("");
                if (r.ok) {
                  showToast(`${r.data?.categoriesSynced || 0} دسته همگام‌سازی شد.`, "success");
                  await loadCategoriesAndTopics();
                  await onRefreshOverview();
                } else {
                  showToast(r.error || "خطا در همگام‌سازی", "error");
                }
              }}
              className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${busy === "sync" ? "animate-spin" : ""}`} />
              همگام‌سازی از dentalfy.ir
            </button>
            <button
              type="button"
              onClick={async () => {
                await autoApi("/categories/equalize", { method: "POST" });
                showToast("وزن همه دسته‌بندی‌های فعال برابرسازی شد.", "success");
                await loadCategoriesAndTopics();
              }}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Equal className="w-4 h-4" />
              برابرسازی وزن‌ها
            </button>
          </div>
        </div>

        {/* Category Balance Table */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <h3 className="text-sm font-black">توزیع دسته‌بندی‌ها و تنظیمات هر دسته ({cats.length.toLocaleString("fa-IR")})</h3>
          {cats.length === 0 ? (
            <p className="text-xs text-slate-500">روی «همگام‌سازی از dentalfy.ir» کلیک کنید تا دسته‌های واقعی سایت وارد شوند.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-right text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                    <th className="py-2.5 px-3">نام دسته</th>
                    <th className="py-2.5 px-3">وزن هدف / سهم فعلی</th>
                    <th className="py-2.5 px-3">مقالات اخیر / کل</th>
                    <th className="py-2.5 px-3">وضعیت واجد شرایط بودن</th>
                    <th className="py-2.5 px-3">تنظیم</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {cats.map((c) => (
                    <tr key={c.id}>
                      <td className="py-3 px-3 font-bold">{c.dentalfyName}</td>
                      <td className="py-3 px-3 tabular-nums">
                        هدف: {c.targetSharePercent}% · فعلی: {c.actualSharePercent}%
                      </td>
                      <td className="py-3 px-3 tabular-nums">
                        {c.recentArticleCount} / {c.totalArticleCount ?? c.recentArticleCount}
                      </td>
                      <td className="py-3 px-3">
                        {!c.isEnabled ? (
                          <span className="text-slate-400">غیرفعال</span>
                        ) : c.isCoolingDown ? (
                          <span className="text-amber-600">
                            در استراحت / سقف هفتگی{c.cooldownRemainingHours ? ` (${c.cooldownRemainingHours} ساعت)` : ""}
                          </span>
                        ) : (
                          <span className="text-emerald-600 font-bold tabular-nums">
                            واجد شرایط (کسری: {c.deficitPercent > 0 ? `+${c.deficitPercent}%` : `${c.deficitPercent}%`})
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3">
                        <button
                          type="button"
                          onClick={() =>
                            setEditingCat({
                              id: c.id,
                              name: c.dentalfyName,
                              isEnabled: c.isEnabled,
                              targetWeight: c.targetWeight,
                              maxFrequencyPerWeek: c.maxFrequencyPerWeek ?? 5,
                              cooldownHours: c.cooldownHours ?? 24,
                              categoryInstructions: c.categoryInstructions || "",
                            })
                          }
                          className="px-2.5 py-1 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-bold cursor-pointer"
                        >
                          ویرایش وزن/دستور
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {editingCat && (
            <div className="p-4 bg-slate-50 dark:bg-slate-800/70 rounded-xl border border-indigo-200 dark:border-indigo-800 space-y-3">
              <h4 className="text-xs font-black">ویرایش تنظیمات دسته: {editingCat.name}</h4>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-[11px] font-bold block mb-1">وزن هدف (Target Weight)</label>
                  <input
                    type="number"
                    value={editingCat.targetWeight}
                    onChange={(e) => setEditingCat({ ...editingCat, targetWeight: Number(e.target.value) })}
                    className="w-full px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold block mb-1">سقف هفتگی مقاله</label>
                  <input
                    type="number"
                    value={editingCat.maxFrequencyPerWeek}
                    onChange={(e) => setEditingCat({ ...editingCat, maxFrequencyPerWeek: Number(e.target.value) })}
                    className="w-full px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold block mb-1">فاصله استراحت (ساعت)</label>
                  <input
                    type="number"
                    value={editingCat.cooldownHours}
                    onChange={(e) => setEditingCat({ ...editingCat, cooldownHours: Number(e.target.value) })}
                    className="w-full px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-xs tabular-nums"
                  />
                </div>
              </div>
              <div>
                <label className="text-[11px] font-bold block mb-1">دستورالعمل تحریریه اختصاصی این دسته (لایه ۳)</label>
                <textarea
                  rows={2}
                  value={editingCat.categoryInstructions}
                  onChange={(e) => setEditingCat({ ...editingCat, categoryInstructions: e.target.value })}
                  className="w-full px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-xs"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingCat(null)}
                  className="px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 rounded-lg text-xs font-bold cursor-pointer"
                >
                  انصراف
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await autoApi(`/categories/${encodeURIComponent(editingCat.id)}`, {
                      method: "PUT",
                      body: editingCat,
                    });
                    if (res.ok) {
                      showToast("تنظیمات دسته ذخیره شد.", "success");
                      setEditingCat(null);
                      await loadCategoriesAndTopics();
                    }
                  }}
                  className="px-4 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-bold cursor-pointer"
                >
                  ذخیره
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Topic Bank */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <h3 className="text-sm font-black">بانک موضوعات تاییدشده و پیشنهادی ({topics.length.toLocaleString("fa-IR")})</h3>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await autoApi("/topics", {
                method: "POST",
                body: {
                  title: newTopicTitle,
                  categoryName: newTopicCat || cats[0]?.dentalfyName || "دندانپزشکی ترمیمی و زیبایی",
                  angle: newTopicAngle || "آموزش گام‌به‌گام بالینی",
                  status: "approved",
                },
              });
              if (res.ok) {
                showToast("موضوع به بانک موضوعات تاییدشده اضافه شد.", "success");
                setNewTopicTitle("");
                setNewTopicAngle("");
                await loadCategoriesAndTopics();
              } else {
                showToast(res.error || "خطا در افزودن موضوع", "error");
              }
            }}
            className="grid grid-cols-1 md:grid-cols-4 gap-2"
          >
            <input
              type="text"
              required
              aria-label="عنوان موضوع پیشنهادی جدید"
              value={newTopicTitle}
              onChange={(e) => setNewTopicTitle(e.target.value)}
              placeholder="عنوان موضوع پیشنهادی جدید..."
              className="md:col-span-2 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
            <input
              type="text"
              aria-label="نام دسته‌بندی موضوع"
              value={newTopicCat}
              onChange={(e) => setNewTopicCat(e.target.value)}
              placeholder="دسته‌بندی..."
              className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
            <button
              type="submit"
              className="px-4 py-2 bg-slate-900 dark:bg-indigo-600 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              افزودن موضوع
            </button>
          </form>

          {topics.length > 0 && (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {topics.slice(0, 15).map((t) => (
                <div key={t.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                  <div>
                    <p className="font-bold">{t.title}</p>
                    <p className="text-[11px] text-slate-500">
                      {t.category_name} · {t.source} · وضعیت: {t.status}
                    </p>
                  </div>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={async () => {
                        await autoApi(`/topics/${encodeURIComponent(t.id)}`, {
                          method: "PUT",
                          body: { status: t.status === "approved" ? "rejected" : "approved" },
                        });
                        await loadCategoriesAndTopics();
                      }}
                      className="px-2.5 py-1 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-bold cursor-pointer"
                    >
                      {t.status === "approved" ? "رد کردن" : "تایید"}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Dental Clinical Taxonomy */}
        <section className="space-y-3">
          <h3 className="text-sm font-black flex items-center gap-2 text-slate-900 dark:text-white">
            <BookOpen className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            تاکسونومی ۱۷ شاخه تخصصی دندانپزشکی و سطح ریسک بالینی
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {taxonomy.map((tx) => {
              let subs: string[] = [];
              try {
                subs = JSON.parse(tx.subtopics_json || "[]");
              } catch {
                subs = [];
              }
              return (
                <div key={tx.id} className="bg-white dark:bg-slate-900 p-3.5 border border-slate-200 dark:border-slate-800 rounded-xl space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-extrabold">{tx.area_name_fa}</p>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        tx.risk_level === "high_clinical_risk"
                          ? "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                          : tx.risk_level === "elevated"
                          ? "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                          : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                      }`}
                    >
                      {tx.risk_level}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500">{subs.join(" · ")}</p>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    );
  }

  // =========================================================================
  // SECTION 8: PUBLISHING SCHEDULE & EDITORIAL CALENDAR
  // =========================================================================
  return (
    <div className="space-y-6">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy("save-sched");
          const postingTimes = postingTimesStr
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const res = await autoApi("/settings", {
            method: "PUT",
            body: {
              isEnabled: schedEnabled,
              scheduleMode: schedMode,
              dailyCount,
              intervalValue,
              intervalUnit,
              weeklyDays,
              postingTimes: postingTimes.length > 0 ? postingTimes : ["09:00"],
              timezone,
              quietHoursStart: quietStart || null,
              quietHoursEnd: quietEnd || null,
              dailyArticleLimit: dailyLimit,
              weeklyArticleLimit: weeklyLimit,
              monthlyArticleLimit: monthlyLimit,
              minHoursBetweenArticles: minHoursBetween,
              maxConcurrentJobs: maxConcurrent,
              missedJobPolicy: missedPolicy,
            },
          });
          setBusy("");
          if (res.ok) {
            showToast(
              `زمان‌بندی ذخیره شد. اجرای بعدی: ${res.data?.nextRunAt ? new Date(res.data.nextRunAt).toLocaleString("fa-IR") : "نامشخص"}`,
              "success"
            );
            await onRefreshOverview();
          } else {
            showToast(res.error || "خطا در ذخیره زمان‌بندی", "error");
          }
        }}
        className="space-y-5"
      >
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-black flex flex-wrap items-center gap-2">
              <CalendarClock className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span>زمان‌بندی خودکار انتشار و تقویم تحریریه</span>
              <span dir="ltr" className="text-xs font-bold text-slate-400 inline-block">
                (Cloudflare Cron + IANA DST)
              </span>
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              پشتیبانی کامل از منطقه زمانی IANA، ساعت سکوت، سقف روزانه/هفتگی/ماهانه و سیاست اجراهای جامانده.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 px-3.5 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-extrabold cursor-pointer">
              <input
                type="checkbox"
                checked={schedEnabled}
                onChange={(e) => setSchedEnabled(e.target.checked)}
                className="accent-indigo-600"
              />
              فعال‌سازی زمان‌بندی خودکار
            </label>
            <button
              type="button"
              onClick={async () => {
                await autoApi("/scheduler/skip-next", { method: "POST" });
                showToast("نوبت اجرای بعدی رد (Skip) خواهد شد.", "info");
                await onRefreshOverview();
              }}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              رد کردن نوبت بعدی
            </button>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label htmlFor="sch-mode" className="text-xs font-bold block">
                حالت زمان‌بندی
              </label>
              <select
                id="sch-mode"
                value={schedMode}
                onChange={(e) => setSchedMode(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="daily">روزانه (Daily — ساعت‌های مشخص)</option>
                <option value="interval">بازه‌ای (Interval — هر X ساعت/روز)</option>
                <option value="weekly">هفتگی (Weekly — روزهای انتخابی هفته)</option>
                <option value="custom">سفارشی (Custom Windows)</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="sch-tz" className="text-xs font-bold block">
                منطقه زمانی (IANA Timezone)
              </label>
              <input
                id="sch-tz"
                type="text"
                dir="ltr"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                placeholder="Asia/Tehran"
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="sch-times" className="text-xs font-bold block">
                ساعت‌های اجرا (با کاما، 24h)
              </label>
              <input
                id="sch-times"
                type="text"
                dir="ltr"
                value={postingTimesStr}
                onChange={(e) => setPostingTimesStr(e.target.value)}
                placeholder="09:00, 18:00"
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
              />
            </div>
          </div>

          {schedMode === "interval" && (
            <div className="grid grid-cols-2 gap-4 p-4 bg-slate-50 dark:bg-slate-800/60 rounded-xl">
              <div className="space-y-1">
                <label className="text-xs font-bold block">مقدار بازه</label>
                <input
                  type="number"
                  min={1}
                  value={intervalValue}
                  onChange={(e) => setIntervalValue(Number(e.target.value))}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold block">واحد</label>
                <select
                  value={intervalUnit}
                  onChange={(e) => setIntervalUnit(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                >
                  <option value="hours">ساعت</option>
                  <option value="days">روز</option>
                </select>
              </div>
            </div>
          )}

          {schedMode === "weekly" && (
            <div className="p-4 bg-slate-50 dark:bg-slate-800/60 rounded-xl space-y-2">
              <label className="text-xs font-bold block">روزهای فعال هفته</label>
              <div className="flex flex-wrap gap-2">
                {WEEKDAY_NAMES.map((dayName, idx) => {
                  const active = weeklyDays.includes(idx);
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() =>
                        setWeeklyDays((prev) =>
                          prev.includes(idx) ? prev.filter((d) => d !== idx) : [...prev, idx]
                        )
                      }
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                        active
                          ? "bg-indigo-600 text-white"
                          : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                      }`}
                    >
                      {dayName}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">سقف روزانه</label>
              <input
                type="number"
                min={1}
                value={dailyLimit}
                onChange={(e) => setDailyLimit(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">سقف هفتگی</label>
              <input
                type="number"
                min={1}
                value={weeklyLimit}
                onChange={(e) => setWeeklyLimit(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">سقف ماهانه</label>
              <input
                type="number"
                min={1}
                value={monthlyLimit}
                onChange={(e) => setMonthlyLimit(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">حداقل فاصله (ساعت)</label>
              <input
                type="number"
                min={0}
                value={minHoursBetween}
                onChange={(e) => setMinHoursBetween(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">شروع ساعت سکوت (Quiet Start)</label>
              <input
                type="time"
                dir="ltr"
                value={quietStart}
                onChange={(e) => setQuietStart(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">پایان ساعت سکوت (Quiet End)</label>
              <input
                type="time"
                dir="ltr"
                value={quietEnd}
                onChange={(e) => setQuietEnd(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">سیاست اجراهای جامانده</label>
              <select
                value={missedPolicy}
                onChange={(e) => setMissedPolicy(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="run_once">اجرای یکباره در اولین فرصت</option>
                <option value="skip">نادیده‌گرفتن و انتظار تا نوبت بعدی</option>
                <option value="require_approval">نیازمند تایید مدیر</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <p className="text-xs text-slate-500 tabular-nums">
              <Clock className="w-3.5 h-3.5 inline ml-1" />
              اجرای بعدی برنامه‌ریزی‌شده:{" "}
              {settings?.next_run_at ? new Date(settings.next_run_at).toLocaleString("fa-IR") : "تنظیم‌نشده"}
            </p>
            <button
              type="submit"
              disabled={busy === "save-sched"}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer"
            >
              {busy === "save-sched" ? "در حال ذخیره..." : "ذخیره تنظیمات زمان‌بندی"}
            </button>
          </div>
        </div>
      </form>

      {/* Editorial Calendar */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <h3 className="text-sm font-black flex items-center gap-2">
          <Calendar className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          تقویم تحریریه و موضوعات زمان‌بندی‌شده ({calendarEntries.length.toLocaleString("fa-IR")})
        </h3>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const res = await autoApi("/calendar", {
              method: "POST",
              body: {
                scheduledDate: calDate,
                scheduledTime: calTime,
                timezone: settings?.timezone || "Asia/Tehran",
                categoryName: calCat,
                topicTitle: calTopic,
                articleFormat: calFormat,
              },
            });
            if (res.ok) {
              showToast("برنامه جدید به تقویم تحریریه اضافه شد.", "success");
              setCalTopic("");
              await loadCalendar();
            } else {
              showToast(res.error || "خطا در ثبت تقویم", "error");
            }
          }}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5"
        >
          <input
            type="date"
            dir="ltr"
            aria-label="تاریخ انتشار تقویم"
            required
            value={calDate}
            onChange={(e) => setCalDate(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          />
          <input
            type="time"
            dir="ltr"
            aria-label="ساعت انتشار تقویم"
            required
            value={calTime}
            onChange={(e) => setCalTime(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          />
          <input
            type="text"
            aria-label="دسته‌بندی تقویم"
            required
            value={calCat}
            onChange={(e) => setCalCat(e.target.value)}
            placeholder="دسته‌بندی..."
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          />
          <input
            type="text"
            aria-label="عنوان موضوع در تقویم"
            required
            value={calTopic}
            onChange={(e) => setCalTopic(e.target.value)}
            placeholder="عنوان/موضوع برنامه‌ریزی‌شده..."
            className="lg:col-span-2 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          />
          <button
            type="submit"
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
          >
            افزودن به تقویم
          </button>
        </form>

        {calendarEntries.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center">هنوز موردی در تقویم تحریریه ثبت نشده است.</p>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {calendarEntries.map((entry) => (
              <div key={entry.id} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div>
                  <p className="font-bold text-slate-900 dark:text-white">{entry.topic_title}</p>
                  <p className="text-[11px] text-slate-500 tabular-nums">
                    <span dir="ltr">{entry.scheduled_date} {entry.scheduled_time}</span>
                    {" · "}
                    {entry.category_name}
                    {" · "}
                    وضعیت: {entry.status}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label={`حذف ${entry.topic_title} از تقویم`}
                  onClick={async () => {
                    await autoApi(`/calendar/${encodeURIComponent(entry.id)}`, { method: "DELETE" });
                    await loadCalendar();
                  }}
                  className="p-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
