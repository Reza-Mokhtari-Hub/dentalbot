import React from "react";
import {
  AlertTriangle,
  BarChart3,
  CalendarClock,
  CheckCircle2,
  Download,
  FileText,
  RefreshCw,
  Save,
  Sparkles,
} from "lucide-react";
import { EmptyState } from "../ui/UiPrimitives";
import { autoApi, downloadBotFile } from "./automationApi";

export interface WeeklyReportsModuleProps {
  onRefreshOverview: () => Promise<void>;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

const WEEKDAY_OPTIONS = [
  { value: 6, label: "شنبه" },
  { value: 0, label: "یکشنبه" },
  { value: 1, label: "دوشنبه" },
  { value: 2, label: "سه‌شنبه" },
  { value: 3, label: "چهارشنبه" },
  { value: 4, label: "پنج‌شنبه" },
  { value: 5, label: "جمعه (توصیه‌شده)" },
];

const TIMEZONE_PRESETS = [
  "Asia/Tehran",
  "UTC",
  "Europe/London",
  "America/New_York",
  "Europe/Berlin",
  "Asia/Dubai",
];

export function WeeklyReportsModule({ onRefreshOverview, showToast }: WeeklyReportsModuleProps) {
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState("");
  const [reports, setReports] = React.useState<any[]>([]);
  const [selectedReport, setSelectedReport] = React.useState<any>(null);

  const [enabled, setEnabled] = React.useState(true);
  const [reportDay, setReportDay] = React.useState(5);
  const [reportTime, setReportTime] = React.useState("09:00");
  const [timezone, setTimezone] = React.useState("Asia/Tehran");
  const [retentionDays, setRetentionDays] = React.useState(90);
  const [nextRunAt, setNextRunAt] = React.useState<string | null>(null);

  const loadReports = React.useCallback(async () => {
    setLoading(true);
    const res = await autoApi("/weekly-reports");
    setLoading(false);
    if (res.ok) {
      const list = res.data?.reports || [];
      setReports(list);
      setSelectedReport((prev: any) => (prev ? list.find((r: any) => r.id === prev.id) || list[0] : list[0]) || null);
      const s = res.data?.settings;
      if (s) {
        setEnabled(Boolean(s.enabled));
        setReportDay(Number(s.report_day ?? 5));
        setReportTime(s.report_time || "09:00");
        setTimezone(s.timezone || "Asia/Tehran");
        setRetentionDays(Number(s.retention_days ?? 90));
        setNextRunAt(s.next_run_at || null);
      }
    }
  }, []);

  React.useEffect(() => {
    void loadReports();
  }, [loadReports]);

  const handleGenerateNow = async () => {
    setBusy("generate");
    const res = await autoApi("/weekly-reports/generate", { method: "POST", body: {} });
    setBusy("");
    if (res.ok && res.data?.report) {
      showToast("گزارش هفتگی جدید بر اساس لاگ‌ها و اجراهای واقعی تولید و ذخیره شد.", "success");
      await loadReports();
      setSelectedReport(res.data.report);
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در تولید گزارش هفتگی", "error");
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy("save-settings");
    const res = await autoApi("/weekly-reports/settings", {
      method: "PUT",
      body: { enabled, reportDay, reportTime, timezone, retentionDays },
    });
    setBusy("");
    if (res.ok) {
      setNextRunAt(res.data?.settings?.next_run_at || null);
      showToast("زمان‌بندی گزارش هفتگی و سیاست نگهداری لاگ‌ها ذخیره شد.", "success");
    } else {
      showToast(res.error || "خطا در ذخیره تنظیمات گزارش هفتگی", "error");
    }
  };

  const handleDownload = async (reportId: string, format: "md" | "json") => {
    setBusy(`dl-${format}`);
    const res = await downloadBotFile(
      `/weekly-reports/${encodeURIComponent(reportId)}/download?format=${format}`,
      `dentalfy-weekly-report-${reportId}.${format}`
    );
    setBusy("");
    if (res.ok) {
      showToast(`فایل گزارش (${format.toUpperCase()}) دریافت شد.`, "success");
    } else {
      showToast(res.error || "خطا در دانلود گزارش", "error");
    }
  };

  const summary = selectedReport?.summary;

  return (
    <div className="space-y-6">
      {/* Header & Manual Generate Now */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
            <BarChart3 className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white">
              گزارش هفتگی عملکرد ربات (Automatic Weekly Performance Review)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              تحلیل جامع هفته گذشته صرفاً بر پایه داده‌های واقعی ثبت‌شده در D1؛ گزارش‌های هفتگی پس از پاکسازی لاگ‌های قدیمی نیز برای تاریخچه حفظ می‌شوند.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={busy !== ""}
            onClick={handleGenerateNow}
            className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
          >
            <Sparkles className="w-4 h-4" />
            {busy === "generate" ? "در حال تجمیع آمار واقعی..." : "تولید گزارش هفتگی همین الان"}
          </button>
          <button
            type="button"
            onClick={() => void loadReports()}
            aria-label="بروزرسانی گزارش‌های هفتگی"
            className="p-2.5 border border-slate-200 dark:border-slate-700 rounded-xl cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </section>

      {/* Schedule & Retention Settings */}
      <form
        onSubmit={handleSaveSettings}
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-black flex items-center gap-2">
            <CalendarClock className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            تنظیمات تولید خودکار هفتگی و مدت نگهداری لاگ‌ها
          </h3>
          {nextRunAt && (
            <span className="text-[11px] text-slate-500 tabular-nums">
              اجرای خودکار بعدی: {new Date(nextRunAt).toLocaleString("fa-IR")}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
          <label className="flex items-center gap-2 text-xs font-bold px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="accent-indigo-600"
            />
            تولید خودکار هفتگی فعال باشد
          </label>

          <div className="space-y-1">
            <label htmlFor="wr-day" className="text-xs font-bold block">
              روز هفته گزارش
            </label>
            <select
              id="wr-day"
              value={reportDay}
              onChange={(e) => setReportDay(Number(e.target.value))}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              {WEEKDAY_OPTIONS.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="wr-time" className="text-xs font-bold block">
              ساعت اجرا
            </label>
            <input
              id="wr-time"
              type="time"
              value={reportTime}
              onChange={(e) => setReportTime(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="wr-tz" className="text-xs font-bold block">
              منطقه زمانی (IANA DST-Safe)
            </label>
            <select
              id="wr-tz"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
              dir="ltr"
            >
              {TIMEZONE_PRESETS.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="wr-ret" className="text-xs font-bold block">
              نگهداری لاگ عملیاتی (روز)
            </label>
            <input
              id="wr-ret"
              type="number"
              min={7}
              max={3650}
              value={retentionDays}
              onChange={(e) => setRetentionDays(Number(e.target.value))}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
            />
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={busy === "save-settings"}
            className="px-4 py-2 bg-slate-900 dark:bg-indigo-600 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            {busy === "save-settings" ? "در حال ذخیره..." : "ذخیره تنظیمات گزارش هفتگی"}
          </button>
        </div>
      </form>

      {/* Historical List + Full 17-Section Viewer */}
      {reports.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6">
          <EmptyState
            icon={FileText}
            title="هنوز گزارش هفتگی ثبت نشده است"
            description="برای مشاهده تحلیل کامل ۷ روز اخیر روی دکمه «تولید گزارش هفتگی همین الان» کلیک کنید تا گزارش واقعی ساخته شود."
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* History Selector */}
          <aside className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3 h-fit">
            <h3 className="text-xs font-black text-slate-800 dark:text-slate-100">
              آرشیو گزارش‌های هفتگی ({reports.length.toLocaleString("fa-IR")})
            </h3>
            <div className="space-y-1.5 max-h-[520px] overflow-y-auto">
              {reports.map((r) => {
                const active = selectedReport?.id === r.id;
                return (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setSelectedReport(r)}
                    className={`w-full text-right p-3 rounded-xl border text-xs transition-colors cursor-pointer space-y-1 ${
                      active
                        ? "bg-indigo-600 text-white border-indigo-600"
                        : "bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-800 hover:border-indigo-400"
                    }`}
                  >
                    <p className="font-black leading-relaxed" dir="auto">
                      {r.period_label}
                    </p>
                    <p className={`text-[11px] tabular-nums ${active ? "text-indigo-100" : "text-slate-500"}`}>
                      {r.trigger_type === "scheduled" ? "خودکار" : "دستی"} ·{" "}
                      {new Date(r.generated_at_utc).toLocaleString("fa-IR")}
                    </p>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Selected Report Detailed View */}
          {selectedReport && summary && (
            <section className="lg:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
                <div>
                  <h3 className="text-sm font-black text-slate-900 dark:text-white">
                    گزارش بازه: {summary.periodLabel}
                  </h3>
                  <p className="text-[11px] text-slate-500 font-mono mt-0.5" dir="ltr">
                    {summary.periodStartUtc} → {summary.periodEndUtc}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleDownload(selectedReport.id, "md")}
                    className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    دانلود Markdown
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownload(selectedReport.id, "json")}
                    className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    دانلود JSON
                  </button>
                </div>
              </div>

              {/* Execution & Article Counters */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums">
                {[
                  { label: "کل اجراهای ربات", val: summary.totalBotExecutions },
                  { label: "مقالات تولیدشده", val: summary.articlesGeneratedCount },
                  { label: "ارسال‌شده به دنتالفای", val: summary.articlesSubmittedCount },
                  { label: "منتشرشده مستقیم", val: summary.articlesPublishedCount },
                  { label: "پیش‌نویس‌ها (Draft)", val: summary.draftsSavedCount },
                  { label: "صف بازبینی (Pending)", val: summary.pendingReviewCount },
                  { label: "اجراهای ناموفق", val: summary.failedRunsCount },
                  { label: "تکراری‌های ردشده", val: summary.duplicatesDetectedAndSkipped },
                ].map((m, idx) => (
                  <div key={idx} className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl">
                    <p className="text-[11px] text-slate-500">{m.label}</p>
                    <p className="text-lg font-black mt-0.5">{Number(m.val || 0).toLocaleString("fa-IR")}</p>
                  </div>
                ))}
              </div>

              {/* Auth, Scheduler & Failover Summary */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div className="p-4 bg-slate-50 dark:bg-slate-800/60 rounded-xl space-y-1.5 tabular-nums">
                  <p className="font-black text-slate-800 dark:text-slate-100">خلاصه زمان‌بندی و عملکرد</p>
                  <p>زمان‌بندی‌شده: {summary.scheduledJobsSummary?.totalScheduledDispatched ?? 0} · دستی: {summary.scheduledJobsSummary?.manualJobsDispatched ?? 0}</p>
                  <p>تکمیل‌شده: {summary.scheduledJobsSummary?.completedJobs ?? 0} · ناموفق: {summary.scheduledJobsSummary?.failedJobs ?? 0} · منتظر مدل: {summary.scheduledJobsSummary?.waitingForProviderJobs ?? 0}</p>
                  <p>میانگین زمان تولید: {summary.scheduledJobsSummary?.avgGenerationDurationMs ?? 0} ms</p>
                </div>
                <div className="p-4 bg-slate-50 dark:bg-slate-800/60 rounded-xl space-y-1.5 tabular-nums">
                  <p className="font-black text-slate-800 dark:text-slate-100">احراز هویت و جایگزینی مدل (Failover)</p>
                  <p>خطای ورود نویسنده: {summary.authFailuresAndExpirations?.loginFailures ?? 0}</p>
                  <p>انقضای نشست نویسنده: {summary.authFailuresAndExpirations?.sessionExpirations ?? 0}</p>
                  <p>کل رویدادهای Failover مدل: {summary.modelFallbacksAndFailures?.totalFailoverEvents ?? 0}</p>
                </div>
              </div>

              {/* AI Providers Table */}
              <div className="space-y-2">
                <h4 className="text-xs font-black">مصرف ارائه‌دهندگان هوش مصنوعی در این بازه</h4>
                {(summary.aiProviderUsage || []).length === 0 ? (
                  <p className="text-xs text-slate-500">درخواستی برای مدل‌های هوش مصنوعی در این بازه ثبت نشده است.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-right text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                          <th className="py-2 px-2">ارائه‌دهنده</th>
                          <th className="py-2 px-2">درخواست</th>
                          <th className="py-2 px-2">توکن کل</th>
                          <th className="py-2 px-2">هزینه برآوردی</th>
                          <th className="py-2 px-2">خطا</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                        {summary.aiProviderUsage.map((p: any, i: number) => (
                          <tr key={i}>
                            <td className="py-2 px-2 font-bold">{p.providerName}</td>
                            <td className="py-2 px-2">{p.requests}</td>
                            <td className="py-2 px-2">{Number(p.totalTokens).toLocaleString("fa-IR")}</td>
                            <td className="py-2 px-2">${Number(p.estimatedCostUsd).toFixed(4)}</td>
                            <td className="py-2 px-2">{p.failures}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Frequent Errors */}
              {(summary.mostFrequentErrors || []).length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-xs font-black">پرتکرارترین خطاهای ثبت‌شده</h4>
                  <div className="space-y-1.5 text-xs">
                    {summary.mostFrequentErrors.map((e: any, idx: number) => (
                      <div key={idx} className="p-2.5 bg-rose-50/60 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-900 rounded-xl flex items-center justify-between gap-2">
                        <span className="truncate">
                          <strong dir="ltr" className="font-mono ml-1.5">[{e.errorCode}]</strong>
                          {e.messageSample}
                        </span>
                        <span className="font-black tabular-nums shrink-0">{e.count} بار</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Critical Problems & Recommended Actions */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div className="p-4 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/40 dark:bg-amber-950/20 space-y-2">
                  <p className="font-black text-amber-900 dark:text-amber-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" />
                    مشکلات بحرانی نیازمند توجه
                  </p>
                  {(summary.criticalProblemsRequiringAttention || []).length === 0 ? (
                    <p className="text-slate-600 dark:text-slate-300">مشکل بحرانی در این هفته ثبت نشده است.</p>
                  ) : (
                    <ul className="list-disc list-inside space-y-1 text-slate-700 dark:text-slate-200">
                      {summary.criticalProblemsRequiringAttention.map((item: string, i: number) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="p-4 rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 space-y-2">
                  <p className="font-black text-emerald-900 dark:text-emerald-300 flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" />
                    اقدامات اصلاحی پیشنهادی
                  </p>
                  <ul className="list-disc list-inside space-y-1 text-slate-700 dark:text-slate-200">
                    {(summary.recommendedCorrectiveActions || []).map((item: string, i: number) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
