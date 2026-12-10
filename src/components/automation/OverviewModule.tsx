import React from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bot,
  CalendarClock,
  CheckCircle2,
  ClipboardList,
  Coins,
  Database,
  FileCheck2,
  FlaskConical,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Zap,
} from "lucide-react";
import { StatCard } from "../ui/UiPrimitives";
import { HEALTH_STATUS_META, autoApi, type AutomationSubTab } from "./automationApi";

function formatDateTimeInTz(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("fa-IR", {
      timeZone: timeZone || "Asia/Tehran",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString("fa-IR");
  }
}

export interface OverviewModuleProps {
  overview: any;
  settings: any;
  onRefresh: () => Promise<void>;
  onNavigateTab: (tab: AutomationSubTab) => void;
  onOpenGenerateModal: () => void;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

export function OverviewModule({
  overview,
  settings,
  onRefresh,
  onNavigateTab,
  onOpenGenerateModal,
  showToast,
}: OverviewModuleProps) {
  const [busyAction, setBusyAction] = React.useState("");

  const handleTogglePause = async () => {
    setBusyAction("pause");
    const endpoint = overview?.isPaused ? "/scheduler/resume" : "/scheduler/pause";
    const res = await autoApi(endpoint, { method: "POST" });
    setBusyAction("");
    if (res.ok) {
      showToast(overview?.isPaused ? "ربات تحریریه فعال و از سر گرفته شد" : "ربات تحریریه موقتاً متوقف شد", "success");
      await onRefresh();
    } else {
      showToast(res.error || "خطا در تغییر وضعیت ربات", "error");
    }
  };

  const handleCronTick = async () => {
    setBusyAction("cron");
    const res = await autoApi("/cron/tick", { method: "POST" });
    setBusyAction("");
    if (res.ok) {
      showToast(
        res.data?.dispatched
          ? `اجرای زمان‌بندی انجام شد (شناسه: ${res.data.jobId})`
          : `ارزیابی زمان‌بندی: ${res.data?.reason || "در انتظار نوبت بعدی"}`,
        res.data?.dispatched ? "success" : "info"
      );
      await onRefresh();
    } else {
      showToast(res.error || "خطا در اجرای تیک زمان‌بندی", "error");
    }
  };

  const handleSyncCategories = async () => {
    setBusyAction("sync");
    const res = await autoApi("/categories/sync", { method: "POST" });
    setBusyAction("");
    if (res.ok) {
      showToast(
        `همگام‌سازی با dentalfy.ir انجام شد: ${res.data?.categoriesSynced || 0} دسته و ${res.data?.articlesIndexed || 0} مقاله`,
        "success"
      );
      await onRefresh();
    } else {
      showToast(res.error || "خطا در همگام‌سازی با دنتالفای", "error");
    }
  };

  const handleMarkRead = async () => {
    await autoApi("/notifications/read-all", { method: "POST" });
    await onRefresh();
  };

  const handleRunMaintenance = async () => {
    setBusyAction("maint");
    const res = await autoApi("/ai/maintenance/run", { method: "POST", body: { force: true } });
    setBusyAction("");
    if (res.ok) {
      showToast(
        `نگهداری AI انجام شد: ${res.data?.maintenance?.recoveredHealthyCount || 0} مدل بازیابی و ${res.data?.recovery?.waitingJobsResumed || 0} کار از سر گرفته شد.`,
        "success"
      );
      await onRefresh();
    } else {
      showToast(res.error || "خطا در اجرای نگهداری خودکار", "error");
    }
  };

  const providers: any[] = overview?.providers || [];
  const balanceCategories: any[] = overview?.categoryBalance?.categories || [];
  const notifications: any[] = overview?.notifications || [];

  return (
    <div className="space-y-6">
      {/* Status & Primary Controls Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 flex items-center justify-center shrink-0">
            <Bot className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-black text-slate-900 dark:text-white">
              وضعیت موتور خودکار ربات تحریریه
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              <span>
                {overview?.isPaused
                  ? "متوقف‌شده"
                  : overview?.robotEnabled
                  ? "فعال و آماده زمان‌بندی"
                  : "آماده تولید دستی (زمان‌بندی خودکار خاموش)"}
              </span>
              {" · "}
              <span>{overview?.freeOnlyMode ? "فقط مدل‌های رایگان" : "مجاز به مدل‌های پولی"}</span>
              {" · "}
              <span className="tabular-nums">منطقه زمانی: {overview?.timezone || "Asia/Tehran"}</span>
              {" · "}
              <span dir="ltr" className="font-mono">{settings?.dentalfy_base_url || "https://dentalfy.ir"}</span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap xl:flex-nowrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenGenerateModal}
            className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Sparkles className="w-3.5 h-3.5" />
            تولید فوری مقاله
          </button>

          <button
            type="button"
            disabled={busyAction !== ""}
            onClick={handleTogglePause}
            className={`px-3 py-2 rounded-xl text-xs font-bold border flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 ${
              overview?.isPaused
                ? "bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300"
                : "bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-300"
            }`}
          >
            {overview?.isPaused ? <PlayCircle className="w-3.5 h-3.5" /> : <PauseCircle className="w-3.5 h-3.5" />}
            {overview?.isPaused ? "از سرگیری ربات" : "توقف اضطراری"}
          </button>

          <button
            type="button"
            disabled={busyAction !== ""}
            onClick={handleSyncCategories}
            className="px-3 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busyAction === "sync" ? "animate-spin" : ""}`} />
            همگام‌سازی دنتالفای
          </button>

          <button
            type="button"
            disabled={busyAction !== ""}
            onClick={handleCronTick}
            className="px-3 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <CalendarClock className="w-3.5 h-3.5" />
            تیک زمان‌بندی
          </button>

          <button
            type="button"
            disabled={busyAction !== ""}
            onClick={handleRunMaintenance}
            className="px-3 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Zap className={`w-3.5 h-3.5 text-amber-500 ${busyAction === "maint" ? "animate-pulse" : ""}`} />
            بازیابی AI
          </button>
        </div>
      </div>

      {/* Dentalfy Author Account / Token Connection Status Banner */}
      {(() => {
        const activeMode = overview?.activeAuthMode || "author_session";
        const conn = overview?.authorConnection;
        const connStatus = conn?.connectionStatus || "disconnected";

        if (activeMode === "author_session") {
          if (connStatus === "connected") {
            return (
              <div className="bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-3">
                  <UserCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-xs font-extrabold text-emerald-900 dark:text-emerald-200">
                        حساب نویسنده دنتالفای متصل است: {conn?.authorName || conn?.authorEmail}
                      </p>
                      {overview?.mediaPreflight?.canUpload && (
                        <span className="px-2 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-900/60 text-emerald-800 dark:text-emerald-200 text-[10px] font-bold">
                          آپلود تصویر آماده است
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-emerald-800 dark:text-emerald-300/90 leading-relaxed">
                      ارسال مقالات با نشست رسمی نویسنده از طریق{" "}
                      <code dir="ltr" className="mx-1 font-mono">POST /api/posts/create</code> انجام می‌شود (نقش:{" "}
                      <span dir="ltr" className="font-mono">{conn?.authorRole || "author"}</span>
                      {conn?.canPublishDirectly ? " · مجاز به انتشار مستقیم در صورت تایید مدیر" : " · در صف بازبینی pending"}).
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigateTab("author_connection")}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
                >
                  مدیریت اتصال نویسنده
                </button>
              </div>
            );
          }

          return (
            <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="text-xs font-extrabold text-amber-900 dark:text-amber-200">
                    {connStatus === "expired"
                      ? "نشست حساب نویسنده دنتالفای منقضی شده است"
                      : connStatus === "failed"
                      ? "خطا در احراز هویت حساب نویسنده دنتالفای"
                      : connStatus === "unavailable"
                      ? "درگاه احراز هویت دنتالفای موقتاً در دسترس نیست"
                      : "حساب نویسنده دنتالفای هنوز متصل نشده است"}
                  </p>
                  <p className="text-[11px] text-amber-800 dark:text-amber-300/90 leading-relaxed">
                    {conn?.lastError
                      ? `آخرین خطا: ${conn.lastError}`
                      : "برای انتشار مقالات با حساب نویسنده واقعی خود، ایمیل و رمز عبور حساب نویسنده دنتالفای را در بخش اتصال ثبت و تست کنید."}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onNavigateTab("author_connection")}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
              >
                اتصال حساب نویسنده
              </button>
            </div>
          );
        }

        if (!overview?.dentalfyTokenConfigured) {
          return (
            <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="text-xs font-extrabold text-amber-900 dark:text-amber-200">
                    روش اتصال روی توکن اتوماسیون است اما توکن ثبت نشده است
                  </p>
                  <p className="text-[11px] text-amber-800 dark:text-amber-300/90 leading-relaxed">
                    می‌توانید از بخش «اتصال حساب نویسنده» با ایمیل و رمز عبور نویسنده متصل شوید یا توکن <code dir="ltr" className="mx-1 font-mono">dfy_live_...</code> را در مدیریت کلیدها ثبت کنید.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => onNavigateTab("author_connection")}
                  className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
                >
                  اتصال حساب نویسنده
                </button>
                <button
                  type="button"
                  onClick={() => onNavigateTab("api_keys")}
                  className="px-3.5 py-2 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
                >
                  مدیریت کلیدها
                </button>
              </div>
            </div>
          );
        }

        return null;
      })()}

      {/* Media Upload Preflight Warning Banner */}
      {overview?.mediaPreflight && !overview.mediaPreflight.canUpload && (
        <div className="bg-rose-50/90 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-xs font-extrabold text-rose-900 dark:text-rose-200">
                  پیش‌نیاز آپلود تصویر فعال نیست (آپلود رسانه به دنتالفای غیرفعال است)
                </p>
                {overview.mediaPreflight.errorCode && (
                  <span dir="ltr" className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/50 text-rose-700 dark:text-rose-300">
                    {overview.mediaPreflight.errorCode}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-rose-800 dark:text-rose-300/90 leading-relaxed">
                {overview.mediaPreflight.message}
                {overview.mediaPreflight.actionHint ? ` (${overview.mediaPreflight.actionHint})` : ""}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab("author_connection")}
            className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
          >
            راه‌اندازی اتصال نویسنده
          </button>
        </div>
      )}

      {/* Cloudflare Workers AI Runtime Status Notice (Non-blocking for other providers) */}
      {overview?.workersAiRuntime?.status === "configuration_missing" &&
        providers.some((p) => p.protocol === "cloudflare_ai" || p.healthStatus === "configuration_missing") && (
          <div className="bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-xs font-extrabold text-amber-900 dark:text-amber-200">
                  Cloudflare Workers AI پیکربندی نشده است — سایر ارائه‌دهندگان به‌طور عادی به کار خود ادامه می‌دهند
                </p>
                <p className="text-[11px] text-amber-800 dark:text-amber-300/90 leading-relaxed">
                  Cloudflare Workers AI is not configured. Other AI providers can continue operating. این ارائه‌دهنده تا زمان اتصال Binding محیط اجرایی (<code dir="ltr" className="font-mono">env.AI</code>) از مسیریابی خودکار کنار گذاشته می‌شود.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab("providers")}
              className="px-4 py-2 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 hover:bg-amber-100/60 dark:hover:bg-amber-900/40 rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
            >
              مدیریت ارائه‌دهندگان
            </button>
          </div>
        )}

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <StatCard
          title="تولیدشده امروز / این ماه"
          value={`${Number(overview?.articlesToday || 0).toLocaleString("fa-IR")} / ${Number(overview?.articlesThisMonth || 0).toLocaleString("fa-IR")}`}
          subtitle={
            overview?.robotEnabled
              ? overview?.isPaused
                ? "ربات موقتاً متوقف است"
                : overview?.nextRunAt
                ? `اجرای بعدی: ${formatDateTimeInTz(overview.nextRunAt, overview?.timezone || "Asia/Tehran")}`
                : "در انتظار محاسبه نوبت بعدی"
              : "زمان‌بندی خودکار غیرفعال"
          }
          icon={CalendarClock}
          tone="indigo"
          onClick={() => onNavigateTab("schedule")}
        />
        <StatCard
          title="ارسال‌شده به صف بازبینی"
          value={Number(overview?.awaitingReview || 0)}
          subtitle={`${Number(overview?.completedCount || 0).toLocaleString("fa-IR")} مقاله تکمیل‌شده`}
          icon={FileCheck2}
          tone="emerald"
          onClick={() => onNavigateTab("articles")}
        />
        <StatCard
          title="میانگین امتیاز کیفیت"
          value={overview?.averageQualityScore !== null && overview?.averageQualityScore !== undefined ? `${overview.averageQualityScore} / ۱۰۰` : "—"}
          subtitle={`${Number(overview?.duplicateCandidatesRejected || 0).toLocaleString("fa-IR")} موضوع تکراری ردشده`}
          icon={ShieldCheck}
          tone="amber"
          onClick={() => onNavigateTab("quality")}
        />
        <StatCard
          title="درخواست‌های AI (۳۰ روز)"
          value={Number(overview?.usage30d?.requests || 0)}
          subtitle={`${Number(overview?.usage30d?.tokens || 0).toLocaleString("fa-IR")} توکن · $${Number(overview?.usage30d?.cost || 0).toFixed(4)}`}
          icon={Coins}
          tone={overview?.failedOrWaitingCount > 0 ? "rose" : "slate"}
          onClick={() => onNavigateTab("monitoring")}
        />
      </div>

      {/* AI Orchestration Health Summary Strip */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-black text-slate-900 dark:text-white flex items-center gap-1.5">
              <Zap className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              سلامت خودکار موتور AI و ارکستراسیون مدل‌ها:
            </span>
            <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 font-bold tabular-nums">
              سالم: {Number(overview?.aiSummary?.healthyModels || 0).toLocaleString("fa-IR")}
            </span>
            <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300 font-bold tabular-nums">
              محدود/ناپایدار: {(Number(overview?.aiSummary?.degradedModels || 0) + Number(overview?.aiSummary?.rateLimitedModels || 0)).toLocaleString("fa-IR")}
            </span>
            <span className="px-2 py-0.5 rounded bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300 font-bold tabular-nums">
              اتمام سهمیه/خارج از دسترس: {(Number(overview?.aiSummary?.quotaExhaustedModels || 0) + Number(overview?.aiSummary?.unavailableModels || 0)).toLocaleString("fa-IR")}
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 font-bold tabular-nums">
              Failover ۲۴ ساعت: {Number(overview?.aiSummary?.failovers24h || 0).toLocaleString("fa-IR")}
            </span>
          </div>
          {overview?.aiSummary?.latestAudit && (
            <p className="text-[11px] text-slate-500 tabular-nums">
              آخرین ممیزی جامع: {new Date(overview.aiSummary.latestAudit.completedAt).toLocaleString("fa-IR")} · موارد نیازمند پاکسازی:{" "}
              {Number(overview.aiSummary.latestAudit.removals || 0).toLocaleString("fa-IR")}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onNavigateTab("model_audit")}
            className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <ScanSearch className="w-3.5 h-3.5" />
            ممیزی و پاکسازی مدل‌ها
          </button>
          <button
            type="button"
            onClick={() => onNavigateTab("test_center")}
            className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <FlaskConical className="w-3.5 h-3.5" />
            مرکز تست ۳سطحی
          </button>
        </div>
      </div>

      {/* Activity Logs, Weekly Report & Database Storage Quick Strip */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <button
          type="button"
          onClick={() => onNavigateTab("activity_logs")}
          className="text-right bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-indigo-700 rounded-2xl p-4 flex items-center justify-between gap-3 cursor-pointer transition-colors"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              Number(overview?.unresolvedErrorsCount || 0) > 0
                ? "bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400"
                : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
            }`}>
              <ClipboardList className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-black text-slate-900 dark:text-white">
                گزارش فعالیت و خطاهای سیستم
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                {Number(overview?.unresolvedErrorsCount || 0) > 0
                  ? `${Number(overview.unresolvedErrorsCount).toLocaleString("fa-IR")} خطای حل‌نشده نیازمند بررسی`
                  : "بدون خطای حل‌نشده · مشاهده کامل رویدادها و خروجی CSV/JSON"}
              </p>
            </div>
          </div>
          <span className="text-xs font-bold text-indigo-600 dark:text-indigo-400 shrink-0">مشاهده لاگ‌ها</span>
        </button>

        <button
          type="button"
          onClick={() => onNavigateTab("weekly_reports")}
          className="text-right bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-indigo-700 rounded-2xl p-4 flex items-center justify-between gap-3 cursor-pointer transition-colors"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <BarChart3 className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-black text-slate-900 dark:text-white">
                گزارش هفتگی عملکرد ربات
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                {overview?.latestWeeklyReport?.periodLabel
                  ? `آخرین گزارش: ${overview.latestWeeklyReport.periodLabel}`
                  : "هنوز گزارش هفتگی تولید نشده است (تنظیم زمان‌بندی و تولید دستی)"}
              </p>
            </div>
          </div>
          <span className="text-xs font-bold text-indigo-600 dark:text-indigo-400 shrink-0">گزارش هفتگی</span>
        </button>

        <button
          type="button"
          onClick={() => onNavigateTab("storage_cleanup")}
          className="text-right bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-indigo-700 rounded-2xl p-4 flex items-center justify-between gap-3 cursor-pointer transition-colors"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <Database className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-black text-slate-900 dark:text-white">
                فضای دیتابیس D1 و پاکسازی
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                پایش حجم جداول، پیش‌نمایش ایمن، نگهداری خودکار و تاریخچه پاکسازی
              </p>
            </div>
          </div>
          <span className="text-xs font-bold text-indigo-600 dark:text-indigo-400 shrink-0">مدیریت فضا</span>
        </button>
      </div>

      {/* Main Content Split: Category Balance & Provider Health */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Category Balance */}
        <section className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white">
                توازن و پوشش دسته‌بندی‌ها (۳۰ روز اخیر)
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                انتخاب موضوع بر اساس بیشترین شکاف نسبت به سهم هدف (Weighted Deficit Round-Robin)
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab("topics")}
              className="text-xs font-bold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer whitespace-nowrap shrink-0"
            >
              تنظیم وزن‌ها
            </button>
          </div>

          {balanceCategories.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500 space-y-2">
              <p>هنوز دسته‌بندی‌های dentalfy.ir همگام‌سازی نشده‌اند.</p>
              <button
                type="button"
                onClick={handleSyncCategories}
                className="px-3.5 py-1.5 bg-indigo-600 text-white rounded-lg font-bold cursor-pointer"
              >
                همگام‌سازی دسته‌بندی‌ها
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {balanceCategories.slice(0, 7).map((cat) => (
                <div key={cat.id} className="space-y-1">
                  <div className="flex items-center justify-between text-xs gap-2">
                    <span className="font-bold text-slate-800 dark:text-slate-200 truncate">
                      {cat.dentalfyName}
                      {!cat.isEnabled ? (
                        <span className="text-[10px] font-normal text-slate-400 mr-2">(غیرفعال)</span>
                      ) : cat.isCoolingDown ? (
                        <span className="text-[10px] font-normal text-amber-600 mr-2">
                          (در دوره استراحت{cat.cooldownRemainingHours ? ` ${cat.cooldownRemainingHours} ساعت` : ""})
                        </span>
                      ) : null}
                    </span>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                      فعلی {cat.actualSharePercent}% · هدف {cat.targetSharePercent}% · مقالات {cat.recentArticleCount}
                    </span>
                  </div>
                  <div className="h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden flex">
                    <div
                      className="h-full bg-indigo-600 dark:bg-indigo-500 rounded-full transition-all"
                      style={{ width: `${Math.min(100, Math.max(4, cat.actualSharePercent))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Providers Health + Active Alerts */}
        <section className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              سلامت ارائه‌دهندگان متصل
            </h3>
            <button
              type="button"
              onClick={() => onNavigateTab("providers")}
              className="text-xs font-bold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer whitespace-nowrap shrink-0"
            >
              مدیریت ارائه‌دهندگان
            </button>
          </div>

          {providers.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-500 space-y-2">
              <p>هیچ ارائه‌دهنده هوش مصنوعی هنوز ثبت نشده است.</p>
              <button
                type="button"
                onClick={() => onNavigateTab("providers")}
                className="px-3.5 py-1.5 bg-indigo-600 text-white rounded-lg font-bold cursor-pointer"
              >
                افزودن ارائه‌دهنده (Gemini / Groq / OpenRouter)
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {providers.map((p) => (
                <div key={p.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <p className="font-bold text-slate-800 dark:text-slate-100 truncate">{p.name}</p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      <span>{p.billingTier}</span>
                      {" · "}
                      <span className="tabular-nums">خطای سهمیه: {Number(p.rateLimitEvents || 0).toLocaleString("fa-IR")}</span>
                    </p>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold shrink-0 ${
                      p.healthStatus === "healthy"
                        ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                        : p.healthStatus === "rate_limited" ||
                          p.healthStatus === "cooldown" ||
                          p.healthStatus === "degraded" ||
                          p.healthStatus === "configuration_missing"
                        ? "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                        : p.healthStatus === "unavailable" || p.healthStatus === "quota_exhausted" || p.healthStatus === "auth_failed"
                        ? "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                        : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    {p.healthStatus === "healthy" ? <CheckCircle2 className="w-3 h-3" /> : <Activity className="w-3 h-3" />}
                    {HEALTH_STATUS_META[p.healthStatus]?.label || p.healthStatus || "تست‌نشده"}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Recent Notifications */}
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-extrabold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                رویدادهای اخیر ربات
              </h4>
              {notifications.length > 0 && (
                <button
                  type="button"
                  onClick={handleMarkRead}
                  className="text-[11px] font-bold text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  خوانده‌شدن همه
                </button>
              )}
            </div>
            {notifications.length === 0 ? (
              <p className="text-[11px] text-slate-400">رویداد جدیدی ثبت نشده است.</p>
            ) : (
              <div className="space-y-1.5 max-h-44 overflow-y-auto">
                {notifications.slice(0, 5).map((n) => (
                  <div
                    key={n.id}
                    className={`p-2.5 rounded-xl text-[11px] border ${
                      n.severity === "error"
                        ? "bg-rose-50/70 border-rose-200 dark:bg-rose-950/30 dark:border-rose-900"
                        : n.severity === "warning"
                        ? "bg-amber-50/70 border-amber-200 dark:bg-amber-950/30 dark:border-amber-900"
                        : "bg-slate-50 border-slate-200 dark:bg-slate-800/50 dark:border-slate-800"
                    }`}
                  >
                    <p className="font-bold text-slate-800 dark:text-slate-100">{n.title}</p>
                    <p className="text-slate-600 dark:text-slate-400 mt-0.5">{n.message}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
