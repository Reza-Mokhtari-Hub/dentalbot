import React from "react";
import {
  AlertTriangle,
  BookOpen,
  Calendar,
  CalendarClock,
  CheckCircle2,
  Clock,
  Equal,
  FileText,
  History,
  Image as ImageIcon,
  Lock,
  Plus,
  RefreshCw,
  Scale,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { autoApi } from "./automationApi";

export interface EditorialStrategyModuleProps {
  mode: "generation_settings" | "prompts" | "topics" | "schedule";
  settings: any;
  onRefreshOverview: () => Promise<void>;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

const PERSIAN_WEEKDAYS_ORDERED: Array<{ day: number; label: string }> = [
  { day: 6, label: "شنبه" },
  { day: 0, label: "یکشنبه" },
  { day: 1, label: "دوشنبه" },
  { day: 2, label: "سه‌شنبه" },
  { day: 3, label: "چهارشنبه" },
  { day: 4, label: "پنج‌شنبه" },
  { day: 5, label: "جمعه" },
];

const COMMON_TIMEZONES: Array<{ value: string; label: string }> = [
  { value: "Asia/Tehran", label: "تهران — ایران (Asia/Tehran)" },
  { value: "UTC", label: "ساعت هماهنگ جهانی (UTC)" },
  { value: "Asia/Dubai", label: "دبی (Asia/Dubai)" },
  { value: "Europe/Istanbul", label: "استانبول (Europe/Istanbul)" },
  { value: "Europe/Berlin", label: "برلین (Europe/Berlin)" },
  { value: "Europe/London", label: "لندن (Europe/London)" },
  { value: "America/New_York", label: "نیویورک (America/New_York)" },
  { value: "America/Los_Angeles", label: "لس‌آنجلس (America/Los_Angeles)" },
];

const HOURS_24 = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
const MINUTES_60 = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0"));

function timeToMins(t: string): number {
  const [h, m] = String(t || "00:00").split(":").map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

function normalizeTime24(raw: string): string | null {
  const ascii = String(raw || "")
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .trim();
  const m = /^(\d{1,2})\s*[:：.]\s*(\d{1,2})$/.exec(ascii);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function normalizeTimesList(raw: unknown): string[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
    ? raw.split(/[,،؛;\n]+/).map((s) => s.trim())
    : [];
  const uniq = new Set<string>();
  for (const item of arr) {
    const n = normalizeTime24(String(item || ""));
    if (n) uniq.add(n);
  }
  return Array.from(uniq).sort((a, b) => timeToMins(a) - timeToMins(b));
}

function isInQuietClient(timeStr: string, qStart: string, qEnd: string): boolean {
  const sNorm = normalizeTime24(qStart);
  const eNorm = normalizeTime24(qEnd);
  const tNorm = normalizeTime24(timeStr);
  if (!sNorm || !eNorm || !tNorm) return false;
  const cur = timeToMins(tNorm);
  const s = timeToMins(sNorm);
  const e = timeToMins(eNorm);
  if (s === e) return false;
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

function formatZonedFull(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("fa-IR", {
      timeZone: timeZone || "Asia/Tehran",
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString("fa-IR");
  }
}

function TimeSelect24({
  value,
  onChange,
  ariaLabel,
  allowEmpty = false,
}: {
  value: string;
  onChange: (val: string) => void;
  ariaLabel: string;
  allowEmpty?: boolean;
}) {
  const normalized = value ? normalizeTime24(value) || "09:00" : "";
  const [hourVal, minVal] = normalized ? normalized.split(":") : ["", ""];

  return (
    <div dir="ltr" className="inline-flex items-center gap-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-2 py-1.5 text-xs font-mono">
      <select
        aria-label={`${ariaLabel} - ساعت`}
        value={hourVal}
        onChange={(e) => {
          const h = e.target.value;
          if (!h) {
            onChange("");
          } else {
            onChange(`${h}:${minVal || "00"}`);
          }
        }}
        className="bg-transparent outline-none cursor-pointer font-bold tabular-nums"
      >
        {allowEmpty && <option value="">--</option>}
        {HOURS_24.map((h) => (
          <option key={h} value={h} className="bg-white dark:bg-slate-900">
            {h}
          </option>
        ))}
      </select>
      <span className="text-slate-400 font-bold">:</span>
      <select
        aria-label={`${ariaLabel} - دقیقه`}
        value={minVal}
        disabled={allowEmpty && !hourVal}
        onChange={(e) => {
          const m = e.target.value;
          if (!m) {
            onChange("");
          } else {
            onChange(`${hourVal || "09"}:${m}`);
          }
        }}
        className="bg-transparent outline-none cursor-pointer font-bold tabular-nums disabled:opacity-40"
      >
        {allowEmpty && <option value="">--</option>}
        {MINUTES_60.map((m) => (
          <option key={m} value={m} className="bg-white dark:bg-slate-900">
            {m}
          </option>
        ))}
      </select>
    </div>
  );
}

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
  { value: "short", label: "خلاصه کلینیکی (هدف ۱۰۰۰ · حداقل ۸۰۰ کلمه)" },
  { value: "standard", label: "استاندارد آکادمیک (هدف ۲۰۰۰ · حداقل ۱۶۰۰ کلمه)" },
  { value: "detailed", label: "تفصیلی تخصصی (هدف ۲۸۰۰ · حداقل ۲۲۴۰ کلمه)" },
  { value: "deep", label: "جامع بالینی / عمیق (هدف ۳۵۰۰ · حداقل ۲۸۰۰ کلمه — پیش‌فرض)" },
  { value: "comprehensive", label: "مرجع جامع (هدف ۳۵۰۰ · حداقل ۲۸۰۰ کلمه)" },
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
  const [genDepth, setGenDepth] = React.useState("deep");
  const [genWordCount, setGenWordCount] = React.useState(3500);
  const [genAudience, setGenAudience] = React.useState("دانشجویان دندانپزشکی و دندانپزشکان عمومی");
  const [genEnableImages, setGenEnableImages] = React.useState(true);
  const [genRequireDisclaimer, setGenRequireDisclaimer] = React.useState(true);
  const [defaultLanguage, setDefaultLanguage] = React.useState("fa-IR");
  const [defaultSubStatus, setDefaultSubStatus] = React.useState<"pending" | "draft" | "published">("pending");
  const [autoPublishEnabled, setAutoPublishEnabled] = React.useState(false);
  const [qualityThreshold, setQualityThreshold] = React.useState(85);
  const [minWordCountStandard, setMinWordCountStandard] = React.useState(1600);
  const [minWordCountDeep, setMinWordCountDeep] = React.useState(2800);
  const [maxRevisionAttempts, setMaxRevisionAttempts] = React.useState(2);
  const [dedupeRejectThreshold, setDedupeRejectThreshold] = React.useState(0.82);
  const [promptReviewDays, setPromptReviewDays] = React.useState(14);
  const [imgFailurePolicy, setImgFailurePolicy] = React.useState<"continue_without_image" | "save_as_draft" | "fail_job">("continue_without_image");
  const [imgMinWidth, setImgMinWidth] = React.useState(1200);
  const [imgMinHeight, setImgMinHeight] = React.useState(630);
  const [imgMaxRetries, setImgMaxRetries] = React.useState(2);
  const [imgMaxDownloadMb, setImgMaxDownloadMb] = React.useState(2);
  const [imgWorkersAiDailyCap, setImgWorkersAiDailyCap] = React.useState(40);
  const [imgIncludeAttrib, setImgIncludeAttrib] = React.useState(false);
  const [imgProviders, setImgProviders] = React.useState({
    openverse: true,
    wikimedia: true,
    unsplash: true,
    pexels: true,
    pixabay: true,
  });
  const [unsplashKeyInput, setUnsplashKeyInput] = React.useState("");
  const [pexelsKeyInput, setPexelsKeyInput] = React.useState("");
  const [pixabayKeyInput, setPixabayKeyInput] = React.useState("");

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
  const [activeDays, setActiveDays] = React.useState<number[]>([0, 1, 2, 3, 4, 5, 6]);
  const [postingTimes, setPostingTimes] = React.useState<string[]>(["09:00"]);
  const [pendingAddTime, setPendingAddTime] = React.useState("12:00");
  const [customWindows, setCustomWindows] = React.useState<Array<{ start: string; end: string }>>([
    { start: "09:00", end: "12:00" },
  ]);
  const [pendingWinStart, setPendingWinStart] = React.useState("14:00");
  const [pendingWinEnd, setPendingWinEnd] = React.useState("18:00");
  const [timezone, setTimezone] = React.useState("Asia/Tehran");
  const [customTimezoneMode, setCustomTimezoneMode] = React.useState(false);
  const [quietStart, setQuietStart] = React.useState("");
  const [quietEnd, setQuietEnd] = React.useState("");
  const [dailyLimit, setDailyLimit] = React.useState(2);
  const [weeklyLimit, setWeeklyLimit] = React.useState(10);
  const [monthlyLimit, setMonthlyLimit] = React.useState(40);
  const [minHoursBetween, setMinHoursBetween] = React.useState(4);
  const [maxConcurrent, setMaxConcurrent] = React.useState(1);
  const [missedPolicy, setMissedPolicy] = React.useState("run_once");
  const [upcomingRunsPreview, setUpcomingRunsPreview] = React.useState<string[]>([]);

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
        setGenDepth(settings.generationDefaults.defaultDepth || "deep");
        setGenWordCount(Number(settings.generationDefaults.defaultWordCount || 3500));
        setGenAudience(settings.generationDefaults.defaultAudience || "دانشجویان دندانپزشکی و دندانپزشکان عمومی");
        setGenEnableImages(settings.generationDefaults.enableImages !== false);
        setGenRequireDisclaimer(settings.generationDefaults.requireClinicalDisclaimer !== false);
      }
      if (settings.imageSettings) {
        const im = settings.imageSettings;
        if (typeof im.enabled === "boolean" && settings.generationDefaults?.enableImages === undefined) {
          setGenEnableImages(im.enabled);
        }
        if (im.failurePolicy === "save_as_draft" || im.failurePolicy === "fail_job") {
          setImgFailurePolicy(im.failurePolicy);
        } else {
          setImgFailurePolicy("continue_without_image");
        }
        setImgMinWidth(Number(im.preferredMinWidth || 1200));
        setImgMinHeight(Number(im.preferredMinHeight || 630));
        setImgMaxRetries(Number(im.maxImageRetries ?? 2));
        setImgMaxDownloadMb(Math.max(1, Math.min(3, Math.round(Number(im.maxDownloadBytes || 2200000) / (1024 * 1024)))));
        setImgWorkersAiDailyCap(Number(im.maxWorkersAiImagesPerDay ?? 40));
        setImgIncludeAttrib(Boolean(im.includeAttributionNote));
        if (im.providers && typeof im.providers === "object") {
          setImgProviders({
            openverse: im.providers.openverse !== false,
            wikimedia: im.providers.wikimedia !== false,
            unsplash: im.providers.unsplash !== false,
            pexels: im.providers.pexels !== false,
            pixabay: im.providers.pixabay !== false,
          });
        }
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
      const stdDefault = Number(settings.depthProfiles?.standard?.minWords ?? 1600);
      const deepDefault = Number(settings.depthProfiles?.comprehensive?.minWords ?? 2800);
      setMinWordCountStandard(Number(settings.minWordCountStandard ?? settings.min_word_count_standard ?? stdDefault));
      setMinWordCountDeep(Number(settings.minWordCountDeep ?? settings.min_word_count_deep ?? deepDefault));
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
        setActiveDays(JSON.parse(settings.active_days_json || "[0,1,2,3,4,5,6]"));
      } catch {
        setActiveDays([0, 1, 2, 3, 4, 5, 6]);
      }
      try {
        const parsedTimes = normalizeTimesList(JSON.parse(settings.posting_times_json || '["09:00"]'));
        setPostingTimes(parsedTimes.length > 0 ? parsedTimes : ["09:00"]);
      } catch {
        setPostingTimes(["09:00"]);
      }
      try {
        const parsedWins = JSON.parse(settings.custom_windows_json || "[]");
        if (Array.isArray(parsedWins) && parsedWins.length > 0) {
          setCustomWindows(parsedWins);
        }
      } catch {
        // keep default window
      }
      const loadedTz = settings.timezone || "Asia/Tehran";
      setTimezone(loadedTz);
      setCustomTimezoneMode(!COMMON_TIMEZONES.some((t) => t.value === loadedTz));
      setQuietStart(settings.quiet_hours_start || "");
      setQuietEnd(settings.quiet_hours_end || "");
      setDailyLimit(Number(settings.daily_article_limit || 2));
      setWeeklyLimit(Number(settings.weekly_article_limit || 10));
      setMonthlyLimit(Number(settings.monthly_article_limit || 40));
      setMinHoursBetween(Number(settings.min_hours_between_articles ?? 4));
      setMaxConcurrent(Number(settings.max_concurrent_jobs || 1));
      setMissedPolicy(settings.missed_job_policy || "run_once");
      setUpcomingRunsPreview(Array.isArray(settings.upcomingRuns) ? settings.upcomingRuns : []);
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
              minWordCountStandard,
              minWordCountDeep,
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
              imageSettings: {
                enabled: genEnableImages,
                failurePolicy: imgFailurePolicy,
                preferredMinWidth: imgMinWidth,
                preferredMinHeight: imgMinHeight,
                maxImageRetries: imgMaxRetries,
                maxDownloadBytes: Math.max(1, Math.min(3, imgMaxDownloadMb)) * 1024 * 1024,
                maxWorkersAiImagesPerDay: Math.max(0, Math.min(500, Number(imgWorkersAiDailyCap ?? 40))),
                includeAttributionNote: imgIncludeAttrib,
                providers: imgProviders,
                ...(unsplashKeyInput.trim() ? { unsplashAccessKey: unsplashKeyInput.trim() } : {}),
                ...(pexelsKeyInput.trim() ? { pexelsApiKey: pexelsKeyInput.trim() } : {}),
                ...(pixabayKeyInput.trim() ? { pixabayApiKey: pixabayKeyInput.trim() } : {}),
              },
            },
          });
          setBusy("");
          if (res.ok) {
            setUnsplashKeyInput("");
            setPexelsKeyInput("");
            setPixabayKeyInput("");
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

            <div className="space-y-1">
              <label htmlFor="gs-minwords-std" className="text-xs font-bold block">
                حداقل کلمات مجاز گیت کیفیت (استاندارد)
              </label>
              <input
                id="gs-minwords-std"
                type="number"
                min={300}
                max={5000}
                value={minWordCountStandard}
                onChange={(e) => setMinWordCountStandard(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="gs-minwords-deep" className="text-xs font-bold block">
                حداقل کلمات مجاز گیت کیفیت (تفصیلی/جامع)
              </label>
              <input
                id="gs-minwords-deep"
                type="number"
                min={600}
                max={8000}
                value={minWordCountDeep}
                onChange={(e) => setMinWordCountDeep(Number(e.target.value))}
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

        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                <ImageIcon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                جستجو، اعتبارسنجی و آپلود تصویر شاخص مقالات
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                تصویر مرتبط با موضوع مقاله از منابع دارای مجوز آزاد پیدا و سمت سرور دانلود، راستی‌آزمایی و به دنتالفای آپلود می‌شود.
              </p>
            </div>
            <span
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold ${
                genEnableImages
                  ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                  : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
              }`}
            >
              {genEnableImages ? "جستجو و آپلود خودکار فعال" : "غیرفعال"}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="space-y-1">
              <label htmlFor="img-policy" className="text-xs font-bold block">
                سیاست در صورت نبود یا خطای تصویر
              </label>
              <select
                id="img-policy"
                value={imgFailurePolicy}
                onChange={(e) =>
                  setImgFailurePolicy(
                    e.target.value === "save_as_draft" || e.target.value === "fail_job"
                      ? e.target.value
                      : "continue_without_image"
                  )
                }
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="continue_without_image">ادامه ثبت مقاله بدون تصویر (پیشنهادی)</option>
                <option value="save_as_draft">ذخیره مقاله به صورت پیش‌نویس (draft)</option>
                <option value="fail_job">توقف با خطای صریح تصویر</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="img-width" className="text-xs font-bold block">
                حداقل عرض ترجیحی (px)
              </label>
              <input
                id="img-width"
                type="number"
                min={800}
                max={3840}
                value={imgMinWidth}
                onChange={(e) => setImgMinWidth(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="img-retries" className="text-xs font-bold block">
                حداکثر تلاش مجدد آپلود
              </label>
              <input
                id="img-retries"
                type="number"
                min={0}
                max={4}
                value={imgMaxRetries}
                onChange={(e) => setImgMaxRetries(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="img-maxmb" className="text-xs font-bold block">
                حداکثر حجم فایل (مگابایت)
              </label>
              <input
                id="img-maxmb"
                type="number"
                min={1}
                max={3}
                value={imgMaxDownloadMb}
                onChange={(e) => setImgMaxDownloadMb(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="img-workers-ai-cap" className="text-xs font-bold block">
                سقف روزانه تصویر هوش مصنوعی (Workers AI)
              </label>
              <input
                id="img-workers-ai-cap"
                type="number"
                min={0}
                max={500}
                value={imgWorkersAiDailyCap}
                onChange={(e) => setImgWorkersAiDailyCap(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-4 pt-1">
            {(
              [
                { key: "openverse", label: "Openverse (بدون کلید API)" },
                { key: "wikimedia", label: "Wikimedia Commons (بدون کلید API)" },
                { key: "unsplash", label: "Unsplash (کلید اختیاری)" },
                { key: "pexels", label: "Pexels (کلید اختیاری)" },
                { key: "pixabay", label: "Pixabay (کلید اختیاری)" },
              ] as const
            ).map((item) => (
              <label key={item.key} className="flex items-center gap-1.5 text-xs font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={imgProviders[item.key]}
                  onChange={(e) =>
                    setImgProviders((prev) => ({ ...prev, [item.key]: e.target.checked }))
                  }
                  className="accent-indigo-600"
                />
                {item.label}
              </label>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div className="space-y-1">
              <label className="text-[11px] font-bold block text-slate-600 dark:text-slate-300">
                کلید Unsplash (اختیاری){" "}
                {settings?.imageSettings?.hasUnsplashKey && (
                  <span dir="ltr" className="font-mono text-emerald-600">
                    [{settings.imageSettings.unsplashKeyMask}]
                  </span>
                )}
              </label>
              <input
                type="password"
                autoComplete="off"
                placeholder={settings?.imageSettings?.hasUnsplashKey ? "تغییر کلید فعلی..." : "Access Key (اختیاری)"}
                value={unsplashKeyInput}
                onChange={(e) => setUnsplashKeyInput(e.target.value)}
                className="w-full px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                dir="ltr"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block text-slate-600 dark:text-slate-300">
                کلید Pexels (اختیاری){" "}
                {settings?.imageSettings?.hasPexelsKey && (
                  <span dir="ltr" className="font-mono text-emerald-600">
                    [{settings.imageSettings.pexelsKeyMask}]
                  </span>
                )}
              </label>
              <input
                type="password"
                autoComplete="off"
                placeholder={settings?.imageSettings?.hasPexelsKey ? "تغییر کلید فعلی..." : "API Key (اختیاری)"}
                value={pexelsKeyInput}
                onChange={(e) => setPexelsKeyInput(e.target.value)}
                className="w-full px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                dir="ltr"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block text-slate-600 dark:text-slate-300">
                کلید Pixabay (اختیاری){" "}
                {settings?.imageSettings?.hasPixabayKey && (
                  <span dir="ltr" className="font-mono text-emerald-600">
                    [{settings.imageSettings.pixabayKeyMask}]
                  </span>
                )}
              </label>
              <input
                type="password"
                autoComplete="off"
                placeholder={settings?.imageSettings?.hasPixabayKey ? "تغییر کلید فعلی..." : "API Key (اختیاری)"}
                value={pixabayKeyInput}
                onChange={(e) => setPixabayKeyInput(e.target.value)}
                className="w-full px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                dir="ltr"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
            <input
              type="checkbox"
              checked={imgIncludeAttrib}
              onChange={(e) => setImgIncludeAttrib(e.target.checked)}
              className="accent-indigo-600"
            />
            درج نام صاحب اثر و نوع مجوز در متن جایگزین تصویر (Alt Attribution)
          </label>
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
          {(() => {
            const activeVersion = versions.find((v) => v.is_active) || versions[0];
            if (!activeVersion) return null;
            return (
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2.5 py-0.5 rounded-lg bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 font-black tabular-nums">
                    نسخه فعال: #{Number(activeVersion.version_number || 1).toLocaleString("fa-IR")}
                  </span>
                  {activeVersion.change_summary && (
                    <span className="text-[11px] text-slate-600 dark:text-slate-300">
                      {activeVersion.change_summary}
                    </span>
                  )}
                </div>
                <span dir="ltr" className="font-mono text-[10px] text-slate-400">
                  {activeVersion.id}
                </span>
              </div>
            );
          })()}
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
  const sortedTimes = normalizeTimesList(postingTimes);
  const minSlotGapHours = (() => {
    if (sortedTimes.length < 2) return null;
    let minGapMins = Infinity;
    for (let i = 1; i < sortedTimes.length; i++) {
      minGapMins = Math.min(minGapMins, timeToMins(sortedTimes[i]) - timeToMins(sortedTimes[i - 1]));
    }
    const overnightGap = 24 * 60 - timeToMins(sortedTimes[sortedTimes.length - 1]) + timeToMins(sortedTimes[0]);
    minGapMins = Math.min(minGapMins, overnightGap);
    return Number((minGapMins / 60).toFixed(2));
  })();

  const isTimedMode = schedMode === "daily" || schedMode === "weekly";
  const quietBlockedTimes = isTimedMode && quietStart && quietEnd
    ? sortedTimes.filter((t) => isInQuietClient(t, quietStart, quietEnd))
    : [];
  const dailyLimitConflict = isTimedMode && dailyLimit < sortedTimes.length;
  const minHoursConflict =
    isTimedMode && minSlotGapHours !== null && minHoursBetween > 0 && minHoursBetween >= minSlotGapHours;
  const recommendedMinHours =
    minSlotGapHours !== null ? Math.max(0, Math.floor(minSlotGapHours) - (Number.isInteger(minSlotGapHours) ? 1 : 0)) : 0;

  const applyPostingTimesSelection = (nextRaw: string[]) => {
    const next = normalizeTimesList(nextRaw);
    setPostingTimes(next);
    setDailyCount(Math.max(1, next.length));
    if (dailyLimit < next.length) {
      setDailyLimit(next.length);
    }
    if (next.length >= 2) {
      let minGap = Infinity;
      for (let i = 1; i < next.length; i++) {
        minGap = Math.min(minGap, timeToMins(next[i]) - timeToMins(next[i - 1]));
      }
      const overnightGap = 24 * 60 - timeToMins(next[next.length - 1]) + timeToMins(next[0]);
      minGap = Math.min(minGap, overnightGap);
      const gapHrs = minGap / 60;
      if (minHoursBetween >= gapHrs) {
        setMinHoursBetween(Math.max(0, Math.floor(gapHrs) - (Number.isInteger(gapHrs) ? 1 : 0)));
      }
    }
  };

  return (
    <div className="space-y-6">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (isTimedMode && sortedTimes.length === 0) {
            showToast("حداقل یک ساعت اجرا اضافه کنید.", "error");
            return;
          }
          if (schedMode === "weekly" && weeklyDays.length === 0) {
            showToast("در حالت هفتگی حداقل یک روز هفته را انتخاب کنید.", "error");
            return;
          }
          if (schedMode === "custom" && customWindows.length === 0) {
            showToast("در حالت سفارشی حداقل یک بازه زمانی اضافه کنید.", "error");
            return;
          }

          setBusy("save-sched");
          const effectiveDailyCount = isTimedMode ? Math.max(1, sortedTimes.length) : Math.max(1, dailyCount);
          const res = await autoApi("/settings", {
            method: "PUT",
            body: {
              isEnabled: schedEnabled,
              scheduleMode: schedMode,
              dailyCount: effectiveDailyCount,
              intervalValue,
              intervalUnit,
              weeklyDays,
              activeDays,
              postingTimes: sortedTimes.length > 0 ? sortedTimes : ["09:00"],
              customWindows,
              timezone: timezone.trim() || "Asia/Tehran",
              quietHoursStart: quietStart && quietEnd ? quietStart : null,
              quietHoursEnd: quietStart && quietEnd ? quietEnd : null,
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
            if (Array.isArray(res.data?.upcomingRuns)) {
              setUpcomingRunsPreview(res.data.upcomingRuns);
            }
            showToast(
              schedEnabled
                ? `زمان‌بندی ذخیره شد. اجرای بعدی: ${res.data?.nextRunAt ? formatZonedFull(res.data.nextRunAt, timezone) : "نامشخص"}`
                : "تنظیمات زمان‌بندی ذخیره شد (زمان‌بندی خودکار غیرفعال است).",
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
              اجرای دقیق در ساعت‌های انتخاب‌شده بر اساس منطقه زمانی، با جلوگیری خودکار از تداخل سقف و فاصله زمانی.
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

        {Boolean(settings?.is_paused) && (
          <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 text-rose-900 dark:text-rose-200 font-bold">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>
                زمان‌بندی خودکار در حالت توقف موقت (Paused) قرار دارد و تا زمان از سرگیری، هیچ نوبتی اجرا نمی‌شود.
              </span>
            </div>
            <button
              type="button"
              disabled={busy === "resume-sched"}
              onClick={async () => {
                setBusy("resume-sched");
                const res = await autoApi("/scheduler/resume", { method: "POST" });
                setBusy("");
                if (res.ok) {
                  showToast("زمان‌بندی خودکار دوباره فعال و از سر گرفته شد.", "success");
                  await onRefreshOverview();
                } else {
                  showToast(res.error || "خطا در از سرگیری زمان‌بندی", "error");
                }
              }}
              className="px-4 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              {busy === "resume-sched" ? "در حال فعال‌سازی..." : "از سرگیری زمان‌بندی"}
            </button>
          </div>
        )}

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
          {/* Row 1: Schedule Mode + Timezone */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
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
                <option value="daily">روزانه (Daily — ساعت‌های مشخص در روز)</option>
                <option value="weekly">هفتگی (Weekly — روزها و ساعت‌های انتخابی هفته)</option>
                <option value="interval">بازه‌ای (Interval — هر X ساعت یا روز)</option>
                <option value="custom">سفارشی (Custom — بازه‌های زمانی دلخواه)</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="sch-tz-select" className="text-xs font-bold block">
                منطقه زمانی (IANA Timezone)
              </label>
              <div className="flex gap-2">
                <select
                  id="sch-tz-select"
                  value={customTimezoneMode ? "__custom__" : timezone}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === "__custom__") {
                      setCustomTimezoneMode(true);
                    } else {
                      setCustomTimezoneMode(false);
                      setTimezone(val);
                    }
                  }}
                  className="flex-1 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                >
                  {COMMON_TIMEZONES.map((tzOpt) => (
                    <option key={tzOpt.value} value={tzOpt.value}>
                      {tzOpt.label}
                    </option>
                  ))}
                  <option value="__custom__">منطقه زمانی دلخواه (ورود دستی IANA)</option>
                </select>
                {customTimezoneMode && (
                  <input
                    id="sch-tz"
                    type="text"
                    dir="ltr"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    placeholder="Asia/Tehran"
                    className="w-44 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
                  />
                )}
              </div>
            </div>
          </div>

          {/* Visual Time Picker for Daily & Weekly Modes */}
          {isTimedMode && (
            <div className="p-4 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 rounded-2xl space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-black text-slate-900 dark:text-white flex items-center gap-1.5">
                    <Clock className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                    انتخاب ساعت‌های اجرا در شبانه‌روز ({sortedTimes.length.toLocaleString("fa-IR")} نوبت)
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    ساعت و دقیقه را انتخاب کرده و «افزودن ساعت» را بزنید یا از الگوهای آماده استفاده کنید.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { label: "۱ بار", times: ["09:00"] },
                    { label: "۲ بار", times: ["09:00", "18:00"] },
                    { label: "۳ بار", times: ["08:00", "14:00", "20:00"] },
                    { label: "۴ بار", times: ["08:00", "12:00", "16:00", "20:00"] },
                    { label: "۵ بار", times: ["08:00", "11:00", "14:00", "17:00", "20:00"] },
                  ].map((preset) => {
                    const isMatch =
                      sortedTimes.length === preset.times.length &&
                      preset.times.every((t, idx) => sortedTimes[idx] === t);
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => applyPostingTimesSelection(preset.times)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer transition-colors ${
                          isMatch
                            ? "bg-indigo-600 text-white"
                            : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:border-indigo-400"
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Add Time Picker Row */}
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">افزودن ساعت جدید (۲۴ ساعته):</span>
                <TimeSelect24
                  value={pendingAddTime}
                  onChange={setPendingAddTime}
                  ariaLabel="انتخاب ساعت جدید اجرا"
                />
                <button
                  type="button"
                  onClick={() => {
                    const norm = normalizeTime24(pendingAddTime);
                    if (!norm) return;
                    if (sortedTimes.includes(norm)) {
                      showToast(`ساعت ${norm} از قبل در لیست وجود دارد.`, "info");
                      return;
                    }
                    applyPostingTimesSelection([...sortedTimes, norm]);
                  }}
                  className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  افزودن ساعت
                </button>
              </div>

              {/* Selected Time Slots Grid */}
              <div className="flex flex-wrap gap-2">
                {sortedTimes.map((t, index) => {
                  const blockedByQuiet = quietStart && quietEnd ? isInQuietClient(t, quietStart, quietEnd) : false;
                  return (
                    <div
                      key={t}
                      className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs ${
                        blockedByQuiet
                          ? "bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200"
                          : "bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100"
                      }`}
                    >
                      <span className="text-[10px] text-slate-400 font-bold tabular-nums">
                        نوبت {(index + 1).toLocaleString("fa-IR")}
                      </span>
                      <span dir="ltr" className="font-mono font-black text-sm tabular-nums">
                        {t}
                      </span>
                      {blockedByQuiet && (
                        <span className="text-[10px] font-bold text-amber-700 dark:text-amber-300">
                          (تداخل با ساعت سکوت)
                        </span>
                      )}
                      {sortedTimes.length > 1 && (
                        <button
                          type="button"
                          aria-label={`حذف ساعت ${t}`}
                          onClick={() => applyPostingTimesSelection(sortedTimes.filter((x) => x !== t))}
                          className="p-0.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Interval Mode Settings */}
          {schedMode === "interval" && (
            <div className="grid grid-cols-2 gap-4 p-4 bg-slate-50 dark:bg-slate-800/60 rounded-xl">
              <div className="space-y-1">
                <label className="text-xs font-bold block">مقدار بازه</label>
                <input
                  type="number"
                  min={1}
                  value={intervalValue}
                  onChange={(e) => setIntervalValue(Math.max(1, Number(e.target.value)))}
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

          {/* Custom Windows Builder */}
          {schedMode === "custom" && (
            <div className="p-4 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 rounded-2xl space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-black text-slate-900 dark:text-white">
                  بازه‌های زمانی مجاز اجرا (Custom Windows)
                </h3>
                <div className="flex items-center gap-2 text-xs">
                  <label className="font-bold">تعداد مقاله در روز:</label>
                  <input
                    type="number"
                    min={1}
                    max={24}
                    value={dailyCount}
                    onChange={(e) => setDailyCount(Math.max(1, Number(e.target.value)))}
                    className="w-16 px-2 py-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-xs tabular-nums"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span>از</span>
                <TimeSelect24 value={pendingWinStart} onChange={setPendingWinStart} ariaLabel="شروع بازه سفارشی" />
                <span>تا</span>
                <TimeSelect24 value={pendingWinEnd} onChange={setPendingWinEnd} ariaLabel="پایان بازه سفارشی" />
                <button
                  type="button"
                  onClick={() => {
                    if (pendingWinStart === pendingWinEnd) {
                      showToast("ساعت شروع و پایان بازه نباید یکسان باشد.", "error");
                      return;
                    }
                    setCustomWindows((prev) => [...prev, { start: pendingWinStart, end: pendingWinEnd }]);
                  }}
                  className="px-3 py-1.5 bg-indigo-600 text-white rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  افزودن بازه
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {customWindows.map((w, idx) => (
                  <div
                    key={`${w.start}-${w.end}-${idx}`}
                    className="inline-flex items-center gap-2 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                  >
                    <span dir="ltr" className="font-mono font-bold tabular-nums">
                      {w.start} — {w.end}
                    </span>
                    {customWindows.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setCustomWindows((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-slate-400 hover:text-rose-600 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Active Days / Weekly Days Selector */}
          <div className="p-4 bg-slate-50 dark:bg-slate-800/60 rounded-xl space-y-2">
            <label className="text-xs font-bold block">
              {schedMode === "weekly" ? "روزهای اجرای هفتگی" : "روزهای فعال هفته"}
            </label>
            <div className="flex flex-wrap gap-2">
              {PERSIAN_WEEKDAYS_ORDERED.map(({ day, label }) => {
                const targetList = schedMode === "weekly" ? weeklyDays : activeDays;
                const active = targetList.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    onClick={() => {
                      if (schedMode === "weekly") {
                        setWeeklyDays((prev) =>
                          prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]
                        );
                      } else {
                        setActiveDays((prev) =>
                          prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]
                        );
                      }
                    }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                      active
                        ? "bg-indigo-600 text-white"
                        : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Conflict Diagnostics Banner (Prevents Silent Blocking!) */}
          {(dailyLimitConflict || minHoursConflict || quietBlockedTimes.length > 0) && (
            <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-xs space-y-2">
              <p className="font-black text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                هشدار تداخل با ساعت‌های انتخابی (ممکن است مانع اجرای برخی نوبت‌ها شود):
              </p>
              <ul className="list-disc pr-5 space-y-1 text-[11px] text-amber-800 dark:text-amber-300">
                {dailyLimitConflict && (
                  <li>
                    شما {sortedTimes.length.toLocaleString("fa-IR")} ساعت در روز انتخاب کرده‌اید اما «سقف روزانه» روی{" "}
                    {dailyLimit.toLocaleString("fa-IR")} مقاله است.
                  </li>
                )}
                {minHoursConflict && (
                  <li>
                    فاصله بین ساعت‌های انتخابی حداقل {minSlotGapHours} ساعت است، اما «حداقل فاصله» روی{" "}
                    {minHoursBetween} ساعت تنظیم شده و نوبت‌های نزدیک را مسدود می‌کند.
                  </li>
                )}
                {quietBlockedTimes.length > 0 && (
                  <li>
                    ساعت‌های{" "}
                    <span dir="ltr" className="font-mono font-bold">
                      {quietBlockedTimes.join(", ")}
                    </span>{" "}
                    درون بازه «ساعت سکوت» ({quietStart} تا {quietEnd}) قرار دارند و اجرا نمی‌شوند.
                  </li>
                )}
              </ul>
              {(dailyLimitConflict || minHoursConflict) && (
                <button
                  type="button"
                  onClick={() => {
                    if (dailyLimitConflict) setDailyLimit(sortedTimes.length);
                    if (minHoursConflict) setMinHoursBetween(recommendedMinHours);
                    showToast("سقف روزانه و حداقل فاصله با ساعت‌های انتخابی هماهنگ شد.", "info");
                  }}
                  className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-[11px] font-bold cursor-pointer"
                >
                  اصلاح خودکار سقف روزانه و حداقل فاصله
                </button>
              )}
            </div>
          )}

          {/* Quotas & Interval */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">سقف روزانه (مقاله)</label>
              <input
                type="number"
                min={1}
                value={dailyLimit}
                onChange={(e) => setDailyLimit(Math.max(1, Number(e.target.value)))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">سقف هفتگی (مقاله)</label>
              <input
                type="number"
                min={1}
                value={weeklyLimit}
                onChange={(e) => setWeeklyLimit(Math.max(1, Number(e.target.value)))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">سقف ماهانه (مقاله)</label>
              <input
                type="number"
                min={1}
                value={monthlyLimit}
                onChange={(e) => setMonthlyLimit(Math.max(1, Number(e.target.value)))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">حداقل فاصله (ساعت)</label>
              <input
                type="number"
                min={0}
                value={minHoursBetween}
                onChange={(e) => setMinHoursBetween(Math.max(0, Number(e.target.value)))}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
          </div>

          {/* Quiet Hours & Missed Policy */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">شروع ساعت سکوت (اختیاری)</label>
              <div className="flex items-center gap-2">
                <TimeSelect24
                  value={quietStart}
                  onChange={(v) => {
                    setQuietStart(v);
                    if (v && !quietEnd) setQuietEnd("06:00");
                  }}
                  ariaLabel="شروع ساعت سکوت"
                  allowEmpty
                />
                {(quietStart || quietEnd) && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuietStart("");
                      setQuietEnd("");
                    }}
                    className="px-2 py-1 text-[11px] font-bold text-slate-500 hover:text-rose-600 cursor-pointer"
                  >
                    حذف سکوت
                  </button>
                )}
              </div>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold block">پایان ساعت سکوت (اختیاری)</label>
              <div>
                <TimeSelect24
                  value={quietEnd}
                  onChange={(v) => {
                    setQuietEnd(v);
                    if (v && !quietStart) setQuietStart("23:00");
                  }}
                  ariaLabel="پایان ساعت سکوت"
                  allowEmpty
                />
              </div>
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

          {/* Next Run & Upcoming Runs Preview */}
          <div className="p-4 rounded-xl bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-200/80 dark:border-indigo-900 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs font-bold text-indigo-950 dark:text-indigo-200 tabular-nums">
                <Clock className="w-3.5 h-3.5 inline ml-1" />
                {schedEnabled ? (
                  <>
                    اجرای بعدی ثبت‌شده ({timezone}):{" "}
                    {settings?.next_run_at ? formatZonedFull(settings.next_run_at, timezone) : "پس از ذخیره محاسبه می‌شود"}
                  </>
                ) : (
                  "زمان‌بندی خودکار در حال حاضر غیرفعال است (برای فعال‌سازی تیک بالا را بزنید و ذخیره کنید)"
                )}
              </p>
              <button
                type="submit"
                disabled={busy === "save-sched"}
                className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer"
              >
                {busy === "save-sched" ? "در حال ذخیره..." : "ذخیره تنظیمات زمان‌بندی"}
              </button>
            </div>
            {upcomingRunsPreview.length > 0 && (
              <div className="pt-2 border-t border-indigo-200/60 dark:border-indigo-900/60 space-y-1">
                <p className="text-[11px] font-bold text-indigo-800 dark:text-indigo-300 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  پیش‌نمایش ۵ نوبت آینده (به وقت {timezone}):
                </p>
                <div className="flex flex-wrap gap-2">
                  {upcomingRunsPreview.map((iso, i) => (
                    <span
                      key={`${iso}-${i}`}
                      className="px-2.5 py-1 bg-white/80 dark:bg-slate-900/70 border border-indigo-200 dark:border-indigo-800 rounded-lg text-[11px] font-bold text-slate-700 dark:text-slate-200 tabular-nums"
                    >
                      {formatZonedFull(iso, timezone)}
                    </span>
                  ))}
                </div>
              </div>
            )}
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
                timezone: settings?.timezone || timezone || "Asia/Tehran",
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
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 items-center"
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
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-bold text-slate-500">ساعت:</span>
            <TimeSelect24 value={calTime} onChange={(v) => setCalTime(v || "09:00")} ariaLabel="ساعت انتشار تقویم" />
          </div>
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
