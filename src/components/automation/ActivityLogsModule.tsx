import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Download,
  Eye,
  Filter,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { EmptyState } from "../ui/UiPrimitives";
import { autoApi, downloadBotFile } from "./automationApi";

export interface ActivityLogsModuleProps {
  onRefreshOverview: () => Promise<void>;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

const SEVERITY_BADGES: Record<string, string> = {
  INFO: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  SUCCESS: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300",
  WARNING: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  ERROR: "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300",
  CRITICAL: "bg-rose-600 text-white",
};

const CATEGORY_LABELS: Record<string, string> = {
  startup: "شروع سرویس",
  scheduler: "زمان‌بندی",
  ai_provider: "مدل‌های AI",
  generation: "تولید مقاله",
  dentalfy_submit: "ارسال به دنتالفای",
  duplicate: "جلوگیری از تکرار",
  category: "دسته‌بندی",
  image: "رسانه و تصویر",
  auth: "احراز هویت",
  api: "درخواست‌های API",
  config: "تغییر تنظیمات",
  retry: "تلاش مجدد",
  reporting: "گزارش‌گیری",
  system: "سیستم",
};

export function ActivityLogsModule({ onRefreshOverview, showToast }: ActivityLogsModuleProps) {
  const [viewMode, setViewMode] = React.useState<"activity" | "errors">("activity");
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState("");

  const [logs, setLogs] = React.useState<any[]>([]);
  const [errorLogs, setErrorLogs] = React.useState<any[]>([]);
  const [total, setTotal] = React.useState(0);
  const [summary, setSummary] = React.useState<any>(null);

  const [search, setSearch] = React.useState("");
  const [severity, setSeverity] = React.useState("");
  const [category, setCategory] = React.useState("");
  const [statusFilter, setStatusFilter] = React.useState("");
  const [jobIdFilter, setJobIdFilter] = React.useState("");
  const [fromDate, setFromDate] = React.useState("");
  const [toDate, setToDate] = React.useState("");
  const [unresolvedOnly, setUnresolvedOnly] = React.useState(false);

  const [selectedRecord, setSelectedRecord] = React.useState<any>(null);

  const buildQueryString = React.useCallback(() => {
    const p = new URLSearchParams();
    if (search.trim()) p.set("search", search.trim());
    if (severity) p.set("severity", severity);
    if (category) p.set("category", category);
    if (statusFilter) p.set("status", statusFilter);
    if (jobIdFilter.trim()) p.set("jobId", jobIdFilter.trim());
    if (fromDate) p.set("from", new Date(`${fromDate}T00:00:00Z`).toISOString());
    if (toDate) p.set("to", new Date(`${toDate}T23:59:59Z`).toISOString());
    if (unresolvedOnly && viewMode === "errors") p.set("unresolvedOnly", "1");
    return p.toString();
  }, [search, severity, category, statusFilter, jobIdFilter, fromDate, toDate, unresolvedOnly, viewMode]);

  const loadData = React.useCallback(async () => {
    setLoading(true);
    const qs = buildQueryString();
    const [actRes, errRes] = await Promise.all([
      autoApi(`/activity-logs${qs ? `?${qs}` : ""}`),
      autoApi(`/error-logs${qs ? `?${qs}` : ""}`),
    ]);
    setLoading(false);
    if (actRes.ok) {
      setLogs(actRes.data?.logs || []);
      setTotal(Number(actRes.data?.total || 0));
      setSummary(actRes.data?.summary || null);
    }
    if (errRes.ok) {
      setErrorLogs(errRes.data?.errors || []);
    }
  }, [buildQueryString]);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleExport = async (format: "csv" | "json") => {
    setBusy(`export-${format}`);
    const qs = buildQueryString();
    const res = await downloadBotFile(
      `/activity-logs/export?format=${format}${qs ? `&${qs}` : ""}`,
      `dentalfy-activity-logs-${new Date().toISOString().slice(0, 10)}.${format}`
    );
    setBusy("");
    if (res.ok) {
      showToast(`فایل ${format.toUpperCase()} با موفقیت دانلود شد.`, "success");
    } else {
      showToast(res.error || "خطا در دریافت فایل خروجی", "error");
    }
  };

  const handleCleanup = async () => {
    setBusy("cleanup");
    const res = await autoApi("/activity-logs/cleanup", { method: "POST", body: {} });
    setBusy("");
    if (res.ok) {
      showToast(
        `پاکسازی انجام شد (${res.data?.deletedActivityLogs || 0} لاگ منقضی حذف شد؛ گزارش‌های هفتگی محفوظ ماندند).`,
        "success"
      );
      await loadData();
    } else {
      showToast(res.error || "خطا در پاکسازی لاگ‌های منقضی", "error");
    }
  };

  const handleRetryJob = async (jobId: string) => {
    setBusy(`retry-${jobId}`);
    const res = await autoApi(`/jobs/${encodeURIComponent(jobId)}/retry`, {
      method: "POST",
      body: { waitForCompletion: false },
    });
    setBusy("");
    if (res.ok) {
      showToast(`کار ${jobId} از آخرین مرحله موفق دوباره به صف ارسال شد.`, "success");
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "امکان اجرای مجدد این کار وجود ندارد", "error");
    }
  };

  const handleResolveError = async (id: string) => {
    const res = await autoApi(`/error-logs/${encodeURIComponent(id)}/resolve`, { method: "POST", body: {} });
    if (res.ok) {
      showToast("وضعیت خطا به «حل‌شده» تغییر یافت.", "success");
      await loadData();
      await onRefreshOverview();
    }
  };

  const activeRows = viewMode === "activity" ? logs : errorLogs;

  return (
    <div className="space-y-6">
      {/* Header & Exports */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
            <ClipboardList className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white">
              گزارش فعالیت و لاگ سیستم (پالایش‌شده و ضدنشت)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              ثبت تمام رویدادهای واقعی ربات (شروع، احراز هویت نویسنده، مدل‌های AI، تولید، تکرار و ارسال به دنتالفای) بدون افشای رمز عبور یا توکن.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={busy !== ""}
            onClick={() => void handleExport("csv")}
            className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            خروجی CSV
          </button>
          <button
            type="button"
            disabled={busy !== ""}
            onClick={() => void handleExport("json")}
            className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            خروجی JSON
          </button>
          <button
            type="button"
            disabled={busy !== ""}
            onClick={handleCleanup}
            className="px-3.5 py-2 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            پاکسازی لاگ‌های منقضی
          </button>
        </div>
      </section>

      {/* Summary Counters Strip */}
      <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: "کل رویدادها", val: summary?.totalEvents ?? 0, tone: "text-slate-900 dark:text-white" },
          { label: "موفق", val: summary?.successfulRuns ?? 0, tone: "text-emerald-600 dark:text-emerald-400" },
          { label: "خطا و ناموفق", val: summary?.failedRuns ?? 0, tone: "text-rose-600 dark:text-rose-400" },
          { label: "مقاله تولیدشده", val: summary?.articlesGenerated ?? 0, tone: "text-indigo-600 dark:text-indigo-400" },
          { label: "خطای احراز هویت", val: summary?.authFailures ?? 0, tone: "text-amber-600 dark:text-amber-400" },
          { label: "تکراری ردشده", val: summary?.duplicatesPrevented ?? 0, tone: "text-slate-700 dark:text-slate-300" },
        ].map((item, idx) => (
          <div key={idx} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5">
            <p className="text-[11px] font-bold text-slate-500">{item.label}</p>
            <p className={`text-xl font-black tabular-nums mt-1 ${item.tone}`}>
              {Number(item.val).toLocaleString("fa-IR")}
            </p>
          </div>
        ))}
      </section>

      {/* Mode Switch + Filters Bar */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setViewMode("activity")}
              className={`px-4 py-2 rounded-xl text-xs font-extrabold cursor-pointer ${
                viewMode === "activity"
                  ? "bg-indigo-600 text-white"
                  : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
              }`}
            >
              همه فعالیت‌ها ({total.toLocaleString("fa-IR")})
            </button>
            <button
              type="button"
              onClick={() => setViewMode("errors")}
              className={`px-4 py-2 rounded-xl text-xs font-extrabold cursor-pointer flex items-center gap-1.5 ${
                viewMode === "errors"
                  ? "bg-rose-600 text-white"
                  : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              فقط خطاهای سیستم ({errorLogs.length.toLocaleString("fa-IR")})
            </button>
          </div>

          <button
            type="button"
            onClick={() => void loadData()}
            className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            بروزرسانی
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
          <div className="lg:col-span-2 relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-3" />
            <input
              type="text"
              aria-label="جستجو در شرح، خطا یا شناسه"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="جستجو در شرح رویداد، کد خطا، Job ID..."
              className="w-full pr-8 pl-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
          </div>

          <select
            aria-label="فیلتر شدت"
            value={severity}
            onChange={(e) => setSeverity(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          >
            <option value="">همه شدت‌ها (Severity)</option>
            <option value="INFO">INFO</option>
            <option value="SUCCESS">SUCCESS</option>
            <option value="WARNING">WARNING</option>
            <option value="ERROR">ERROR</option>
            <option value="CRITICAL">CRITICAL</option>
          </select>

          <select
            aria-label="فیلتر دسته‌بندی رویداد"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          >
            <option value="">همه دسته‌ها (Category)</option>
            {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>

          <input
            type="date"
            aria-label="از تاریخ"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
          />

          <input
            type="date"
            aria-label="تا تاریخ"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-label="فیلتر وضعیت اجرا"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              <option value="">همه وضعیت‌ها</option>
              <option value="success">موفق (success)</option>
              <option value="failed">ناموفق (failed)</option>
              <option value="warning">هشدار (warning)</option>
              <option value="info">اطلاعات (info)</option>
            </select>

            <input
              type="text"
              dir="ltr"
              aria-label="فیلتر شناسه کار"
              value={jobIdFilter}
              onChange={(e) => setJobIdFilter(e.target.value)}
              placeholder="Job ID..."
              className="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />

            {viewMode === "errors" && (
              <label className="flex items-center gap-1.5 font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={unresolvedOnly}
                  onChange={(e) => setUnresolvedOnly(e.target.checked)}
                  className="accent-rose-600"
                />
                فقط خطاهای حل‌نشده
              </label>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setSearch("");
              setSeverity("");
              setCategory("");
              setStatusFilter("");
              setJobIdFilter("");
              setFromDate("");
              setToDate("");
              setUnresolvedOnly(false);
            }}
            className="text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 font-bold flex items-center gap-1 cursor-pointer"
          >
            <Filter className="w-3.5 h-3.5" />
            پاک کردن فیلترها
          </button>
        </div>

        {/* Table */}
        {activeRows.length === 0 ? (
          <EmptyState
            icon={ClipboardList}
            title="رویدادی مطابق فیلترهای فعلی یافت نشد"
            description="با اجرای اولین تولید مقاله، تست اتصال نویسنده یا تیک زمان‌بندی، لاگ‌ها به‌صورت خودکار اینجا ثبت می‌شوند."
          />
        ) : (
          <div className="overflow-x-auto border-t border-slate-100 dark:border-slate-800 pt-2">
            <table className="w-full text-right text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                  <th className="py-2.5 px-2.5">زمان (منطقه زمانی)</th>
                  <th className="py-2.5 px-2.5">شدت</th>
                  <th className="py-2.5 px-2.5">دسته</th>
                  <th className="py-2.5 px-2.5">رویداد و شرح</th>
                  <th className="py-2.5 px-2.5">Job / مدل / مدت</th>
                  <th className="py-2.5 px-2.5">اقدام</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {activeRows.map((row: any) => {
                  const sevCls = SEVERITY_BADGES[row.severity] || SEVERITY_BADGES.INFO;
                  const descText = viewMode === "activity" ? row.description : row.message;
                  return (
                    <tr key={row.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-2.5 whitespace-nowrap tabular-nums">
                        <p className="font-mono text-[11px] font-bold text-slate-800 dark:text-slate-200" dir="ltr">
                          {row.display_timestamp}
                        </p>
                        <p className="text-[10px] text-slate-400" dir="ltr">
                          {row.timezone}
                        </p>
                      </td>
                      <td className="py-3 px-2.5 whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-black ${sevCls}`}>
                          {row.severity}
                        </span>
                      </td>
                      <td className="py-3 px-2.5 whitespace-nowrap font-bold text-slate-700 dark:text-slate-300">
                        {CATEGORY_LABELS[row.category] || row.category}
                      </td>
                      <td className="py-3 px-2.5 max-w-md">
                        <p className="font-bold text-slate-900 dark:text-white">
                          <span dir="ltr" className="font-mono text-[11px] text-indigo-600 dark:text-indigo-400 ml-1.5">
                            {row.action}
                          </span>
                          {row.error_code ? (
                            <span dir="ltr" className="font-mono text-[10px] text-rose-600 dark:text-rose-400">
                              [{row.error_code}]
                            </span>
                          ) : null}
                        </p>
                        <p className="text-slate-600 dark:text-slate-300 leading-relaxed mt-0.5 line-clamp-2">
                          {descText}
                        </p>
                      </td>
                      <td className="py-3 px-2.5 whitespace-nowrap text-[11px] text-slate-500 tabular-nums">
                        {row.job_id ? (
                          <p className="font-mono" dir="ltr">
                            {row.job_id.slice(0, 18)}
                          </p>
                        ) : (
                          <span>—</span>
                        )}
                        {row.model_id ? (
                          <p className="font-mono text-[10px]" dir="ltr">
                            {row.model_id}
                          </p>
                        ) : null}
                        {row.duration_ms ? <p>{row.duration_ms} ms</p> : null}
                      </td>
                      <td className="py-3 px-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedRecord(row)}
                            className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                          >
                            <Eye className="w-3 h-3" />
                            جزئیات
                          </button>
                          {row.job_id && (row.status === "failed" || row.severity === "ERROR" || row.severity === "CRITICAL") && (
                            <button
                              type="button"
                              disabled={busy === `retry-${row.job_id}`}
                              onClick={() => void handleRetryJob(row.job_id)}
                              className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              تلاش مجدد
                            </button>
                          )}
                          {viewMode === "errors" && !row.is_resolved && (
                            <button
                              type="button"
                              onClick={() => void handleResolveError(row.id)}
                              className="px-2.5 py-1 border border-emerald-300 text-emerald-700 dark:text-emerald-300 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              حل شد
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Log Detail Inspector Modal */}
      {selectedRecord && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-2xl w-full max-h-[85vh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-black text-slate-900 dark:text-white">
                  جزئیات رویداد ({selectedRecord.action})
                </h3>
                <p className="text-[11px] text-slate-500 font-mono mt-1" dir="ltr">
                  UTC: {selectedRecord.timestamp_utc} · Local ({selectedRecord.timezone}): {selectedRecord.display_timestamp}
                </p>
              </div>
              <button
                type="button"
                aria-label="بستن جزئیات لاگ"
                onClick={() => setSelectedRecord(null)}
                className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl space-y-1">
                <p className="font-bold">شرح رویداد:</p>
                <p className="leading-relaxed text-slate-700 dark:text-slate-300">
                  {selectedRecord.description || selectedRecord.message}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
                  <p className="text-[11px] text-slate-500">Job ID</p>
                  <p className="font-mono font-bold mt-0.5" dir="ltr">
                    {selectedRecord.job_id || "—"}
                  </p>
                </div>
                <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
                  <p className="text-[11px] text-slate-500">Article ID / Error Code</p>
                  <p className="font-mono font-bold mt-0.5" dir="ltr">
                    {selectedRecord.article_id || selectedRecord.error_code || "—"}
                  </p>
                </div>
              </div>

              {(selectedRecord.details_json || selectedRecord.stack_or_details) && (
                <div className="space-y-1">
                  <p className="font-bold">داده فنی پالایش‌شده (Sanitized JSON / Stack):</p>
                  <pre
                    dir="ltr"
                    className="p-3.5 bg-slate-950 text-slate-100 rounded-xl text-[11px] font-mono overflow-x-auto leading-relaxed"
                  >
                    {selectedRecord.details_json || selectedRecord.stack_or_details}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
