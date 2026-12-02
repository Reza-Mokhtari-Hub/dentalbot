import React from "react";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  RefreshCw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { EmptyState, StatCard } from "../ui/UiPrimitives";
import {
  AUDIT_CLASSIFICATION_META,
  autoApi,
  downloadBotFile,
  type BadgeTone,
} from "./automationApi";

export interface ModelAuditModuleProps {
  onRefreshOverview: () => Promise<void>;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

function toneBadgeClass(tone: BadgeTone): string {
  switch (tone) {
    case "emerald":
      return "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300";
    case "amber":
      return "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300";
    case "rose":
      return "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300";
    case "indigo":
      return "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300";
    default:
      return "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
  }
}

export function ModelAuditModule({ onRefreshOverview, showToast }: ModelAuditModuleProps) {
  const [runs, setRuns] = React.useState<any[]>([]);
  const [selectedRun, setSelectedRun] = React.useState<any>(null);
  const [findings, setFindings] = React.useState<any[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [runningAudit, setRunningAudit] = React.useState(false);
  const [liveProbe, setLiveProbe] = React.useState(true);

  const [search, setSearch] = React.useState("");
  const [providerFilter, setProviderFilter] = React.useState("all");
  const [classFilter, setClassFilter] = React.useState("all");
  const [onlyRemovable, setOnlyRemovable] = React.useState(false);

  const [cleanupPreview, setCleanupPreview] = React.useState<any>(null);
  const [cleanupBusy, setCleanupBusy] = React.useState("");
  const [showAdvancedModal, setShowAdvancedModal] = React.useState(false);
  const [advancedOp, setAdvancedOp] = React.useState<"archive" | "disable" | "delete">("archive");
  const [selectedTargets, setSelectedTargets] = React.useState<Record<string, boolean>>({});
  const [advancedConfirmed, setAdvancedConfirmed] = React.useState(false);

  const loadRuns = React.useCallback(async (runId?: string) => {
    setLoading(true);
    const res = await autoApi("/ai/audit/runs");
    if (res.ok) {
      setRuns(res.data?.runs || []);
      if (runId) {
        const det = await autoApi(`/ai/audit/runs/${encodeURIComponent(runId)}`);
        if (det.ok) {
          setSelectedRun(det.data?.run || null);
          setFindings(det.data?.findings || []);
        }
      } else if (res.data?.latest) {
        setSelectedRun(res.data.latest.run || null);
        setFindings(res.data.latest.findings || []);
      } else {
        setSelectedRun(null);
        setFindings([]);
      }
    }
    setLoading(false);
  }, []);

  React.useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  const handleRunFullAudit = async () => {
    setRunningAudit(true);
    setCleanupPreview(null);
    const res = await autoApi("/ai/audit/run", {
      method: "POST",
      body: {
        skipLiveProbe: !liveProbe,
        forceFresh: liveProbe,
      },
    });
    setRunningAudit(false);
    if (res.ok && res.data?.report) {
      const report = res.data.report;
      showToast(
        `ممیزی کامل انجام شد: ${report.totalModels || 0} مدل بررسی و ${report.recommendedRemovalsCount || 0} مورد نیازمند پاکسازی شناسایی شد.`,
        "success"
      );
      await loadRuns(report.auditRunId);
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در اجرای ممیزی کامل مدل‌ها", "error");
    }
  };

  const handlePreviewCleanup = async () => {
    setCleanupBusy("preview");
    const res = await autoApi("/ai/audit/cleanup/preview", {
      method: "POST",
      body: { auditRunId: selectedRun?.id },
    });
    setCleanupBusy("");
    if (res.ok) {
      setCleanupPreview(res.data);
      const nextMap: Record<string, boolean> = {};
      for (const item of res.data?.advancedCandidates || []) {
        nextMap[`${item.providerId}::${item.modelId}`] = true;
      }
      setSelectedTargets(nextMap);
      setAdvancedConfirmed(false);
      showToast(
        `پیش‌نمایش پاکسازی: ${(res.data?.safeCandidates || []).length} مورد ایمن و ${(res.data?.advancedCandidates || []).length} مورد پیشرفته`,
        "info"
      );
    } else {
      showToast(res.error || "خطا در پیش‌نمایش پاکسازی", "error");
    }
  };

  const handleSafeCleanup = async () => {
    setCleanupBusy("safe");
    const res = await autoApi("/ai/audit/cleanup/safe", {
      method: "POST",
      body: { auditRunId: selectedRun?.id },
    });
    setCleanupBusy("");
    if (res.ok) {
      showToast(
        `پاکسازی ایمن انجام شد: ${res.data?.disabledCount || 0} مدل معیوب غیرفعال شدند و سوابق تاریخی دست‌نخورده ماندند.`,
        "success"
      );
      setCleanupPreview(null);
      await loadRuns(selectedRun?.id);
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در اجرای پاکسازی ایمن", "error");
    }
  };

  const handleAdvancedCleanup = async () => {
    if (!advancedConfirmed) {
      showToast("لطفاً تیک تایید پاکسازی پیشرفته را فعال کنید.", "error");
      return;
    }
    const targets = Object.entries(selectedTargets)
      .filter(([, checked]) => checked)
      .map(([composite]) => {
        const [providerId, ...rest] = composite.split("::");
        return { providerId, modelId: rest.join("::") };
      });
    if (targets.length === 0) {
      showToast("حداقل یک مدل را انتخاب کنید.", "error");
      return;
    }
    setCleanupBusy("advanced");
    const res = await autoApi("/ai/audit/cleanup/advanced", {
      method: "POST",
      body: {
        confirmed: true,
        auditRunId: selectedRun?.id,
        operation: advancedOp,
        targets,
      },
    });
    setCleanupBusy("");
    if (res.ok) {
      showToast(
        `پاکسازی پیشرفته انجام شد: ${res.data?.archivedCount || 0} بایگانی، ${res.data?.disabledCount || 0} غیرفعال و ${res.data?.deletedCount || 0} حذف شد.`,
        "success"
      );
      setShowAdvancedModal(false);
      setCleanupPreview(null);
      await loadRuns(selectedRun?.id);
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در پاکسازی پیشرفته", "error");
    }
  };

  const handleExport = async (format: "json" | "csv") => {
    const runId = selectedRun?.id || "latest";
    const res = await downloadBotFile(
      `/ai/audit/runs/${encodeURIComponent(runId)}/export?format=${format}`,
      `dentalfy-model-audit-${runId}.${format}`
    );
    if (!res.ok) {
      showToast(res.error || "خطا در دریافت خروجی گزارش ممیزی", "error");
    }
  };

  const providersInFindings = Array.from(new Set(findings.map((f) => String(f.providerId || "")))).filter(Boolean);

  const filteredFindings = findings.filter((f) => {
    if (providerFilter !== "all" && f.providerId !== providerFilter) return false;
    if (classFilter !== "all" && f.classification !== classFilter) return false;
    if (onlyRemovable && !["disable", "delete", "archive"].includes(String(f.recommendedAction))) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        String(f.modelId || "").toLowerCase().includes(q) ||
        String(f.providerName || f.providerId || "").toLowerCase().includes(q) ||
        (Array.isArray(f.issues) ? f.issues.join(" ") : "").toLowerCase().includes(q)
      );
    }
    return true;
  });

  const summaryCounts = React.useMemo(() => {
    if (!selectedRun?.summary_json) return null;
    try {
      return typeof selectedRun.summary_json === "string"
        ? JSON.parse(selectedRun.summary_json)
        : selectedRun.summary_json;
    } catch {
      return null;
    }
  }, [selectedRun]);

  const safeCount = Number((cleanupPreview?.safeCandidates || []).length);
  const advancedCount = Number((cleanupPreview?.advancedCandidates || []).length);

  return (
    <div className="space-y-6">
      {/* Header & Primary Action Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
            <ScanSearch className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            ممیزی جامع و پاکسازی هوشمند مدل‌ها (GLOBAL MODEL AUDIT & CLEANUP)
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            بررسی تمام ارائه‌دهندگان و مدل‌های ثبت‌شده، کشف مدل‌های منسوخ یا تکراری، تشخیص محدودیت سهمیه و پاکسازی ایمن با حفظ سوابق تاریخی.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <label className="flex items-center gap-2 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer">
            <input
              type="checkbox"
              checked={liveProbe}
              onChange={(e) => setLiveProbe(e.target.checked)}
              className="accent-indigo-600"
            />
            تست زنده سلامت (Level 2 Probe)
          </label>

          <button
            type="button"
            disabled={runningAudit}
            onClick={handleRunFullAudit}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Sparkles className={`w-4 h-4 ${runningAudit ? "animate-spin" : ""}`} />
            {runningAudit ? "در حال ممیزی کامل..." : "RUN FULL MODEL AUDIT"}
          </button>

          <button
            type="button"
            disabled={cleanupBusy !== "" || !selectedRun}
            onClick={handlePreviewCleanup}
            className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            پیش‌نمایش پاکسازی
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      {selectedRun && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <StatCard
            title="کل مدل‌های بررسی‌شده"
            value={Number(selectedRun.total_models || 0)}
            subtitle={`${Number(selectedRun.total_providers || 0).toLocaleString("fa-IR")} ارائه‌دهنده`}
            icon={ScanSearch}
            tone="indigo"
          />
          <StatCard
            title="مدل‌های سالم و آماده"
            value={Number(selectedRun.healthy_count || 0)}
            subtitle="VERIFIED_HEALTHY"
            icon={CheckCircle2}
            tone="emerald"
          />
          <StatCard
            title="محدودیت نرخ / سهمیه"
            value={Number(summaryCounts?.RATE_LIMITED || 0) + Number(summaryCounts?.QUOTA_EXHAUSTED || 0)}
            subtitle={`${Number(summaryCounts?.RATE_LIMITED || 0)} نرخ · ${Number(summaryCounts?.QUOTA_EXHAUSTED || 0)} اتمام سهمیه`}
            icon={AlertTriangle}
            tone="amber"
          />
          <StatCard
            title="منسوخ / یافت‌نشده / نامعتبر"
            value={Number(selectedRun.invalid_or_deprecated_count || 0)}
            subtitle={`${Number(summaryCounts?.MODEL_DUPLICATE || 0)} تکراری`}
            icon={ShieldAlert}
            tone="rose"
          />
          <StatCard
            title="نیازمند پاکسازی"
            value={Number(selectedRun.recommended_removals_count || 0)}
            subtitle={selectedRun.completed_at ? new Date(selectedRun.completed_at).toLocaleString("fa-IR") : "تکمیل‌شده"}
            icon={Archive}
            tone={Number(selectedRun.recommended_removals_count || 0) > 0 ? "amber" : "slate"}
          />
        </div>
      )}

      {/* Cleanup Action Panel */}
      {cleanupPreview && (
        <section className="bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800 rounded-2xl p-5 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-black text-amber-950 dark:text-amber-200 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-amber-600" />
                گزارش پیش‌نمایش پاکسازی ایمن و پیشرفته
              </h3>
              <p className="text-xs text-amber-800 dark:text-amber-300 mt-1 tabular-nums">
                موارد ایمن قابل پاکسازی فوری: <strong>{safeCount.toLocaleString("fa-IR")}</strong> مدل
                {" · "}
                موارد پیشرفته (تحت بررسی دستی): <strong>{advancedCount.toLocaleString("fa-IR")}</strong> مدل
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={cleanupBusy !== "" || safeCount === 0}
                onClick={handleSafeCleanup}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white rounded-xl text-xs font-extrabold cursor-pointer whitespace-nowrap"
              >
                {cleanupBusy === "safe" ? "در حال پاکسازی ایمن..." : "SAFE CLEANUP (پاکسازی ایمن)"}
              </button>
              <button
                type="button"
                disabled={cleanupBusy !== "" || advancedCount === 0}
                onClick={() => setShowAdvancedModal(true)}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white rounded-xl text-xs font-extrabold cursor-pointer whitespace-nowrap"
              >
                ADVANCED CLEANUP (پاکسازی پیشرفته)
              </button>
            </div>
          </div>
          <p className="text-[11px] text-amber-900/80 dark:text-amber-200/80">
            پاکسازی ایمن تنها مدل‌های منسوخ، یافت‌نشده، پشتیبانی‌نشده، نامعتبر یا تکراری را غیرفعال می‌کند و هیچ سابقه مقاله، گزارش مصرف یا مدل سالم/محدود موقتی را تغییر نمی‌دهد.
          </p>
        </section>
      )}

      {/* Findings Table + Filters + Export */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              نتایج ممیزی مدل‌ها ({filteredFindings.length.toLocaleString("fa-IR")})
            </h3>
            <p className="text-[11px] text-slate-500">
              طبقه‌بندی ۱۴گانه سلامت، دلیل دقیق خطا، خلاصه سازگاری و اقدام پیشنهادی
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {runs.length > 0 && (
              <select
                aria-label="انتخاب اجرای ممیزی"
                value={selectedRun?.id || ""}
                onChange={(e) => void loadRuns(e.target.value)}
                className="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {new Date(r.started_at).toLocaleString("fa-IR")} ({r.total_models} مدل)
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              disabled={!selectedRun}
              onClick={() => void handleExport("json")}
              className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" />
              خروجی JSON
            </button>
            <button
              type="button"
              disabled={!selectedRun}
              onClick={() => void handleExport("csv")}
              className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" />
              خروجی CSV
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <input
            type="text"
            aria-label="جستجوی مدل یا خطا"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="جستجوی نام مدل یا علت خطا..."
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          />
          <select
            aria-label="فیلتر ارائه‌دهنده"
            value={providerFilter}
            onChange={(e) => setProviderFilter(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          >
            <option value="all">همه ارائه‌دهندگان</option>
            {providersInFindings.map((pid) => (
              <option key={pid} value={pid}>
                {pid}
              </option>
            ))}
          </select>
          <select
            aria-label="فیلتر طبقه‌بندی ممیزی"
            value={classFilter}
            onChange={(e) => setClassFilter(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          >
            <option value="all">همه طبقه‌بندی‌ها (۱۴ وضعیت)</option>
            {Object.entries(AUDIT_CLASSIFICATION_META).map(([key, meta]) => (
              <option key={key} value={key}>
                {meta.label} ({key})
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer">
            <input
              type="checkbox"
              checked={onlyRemovable}
              onChange={(e) => setOnlyRemovable(e.target.checked)}
              className="accent-indigo-600"
            />
            فقط موارد نیازمند پاکسازی
          </label>
        </div>

        {loading ? (
          <p className="text-xs text-slate-400 py-6 text-center">در حال بارگذاری نتایج ممیزی...</p>
        ) : filteredFindings.length === 0 ? (
          <EmptyState
            icon={ScanSearch}
            title="نتیجه‌ای برای نمایش وجود ندارد"
            description="برای بررسی کامل تمام ارائه‌دهندگان و مدل‌های متصل، روی دکمه «RUN FULL MODEL AUDIT» کلیک کنید."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-3">مدل / ارائه‌دهنده</th>
                  <th className="py-3 px-3">طبقه‌بندی ممیزی</th>
                  <th className="py-3 px-3">امتیاز سلامت</th>
                  <th className="py-3 px-3">سازگاری وظایف</th>
                  <th className="py-3 px-3">اقدام پیشنهادی</th>
                  <th className="py-3 px-3">توضیحات / علت</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {filteredFindings.map((f) => {
                  const meta = AUDIT_CLASSIFICATION_META[f.classification] || {
                    label: f.classification,
                    tone: "slate" as BadgeTone,
                  };
                  return (
                    <tr key={f.id}>
                      <td className="py-3 px-3">
                        <p dir="ltr" className="font-mono font-bold text-slate-900 dark:text-white">
                          {f.modelId}
                        </p>
                        <p className="text-[11px] text-slate-500">{f.providerName || f.providerId}</p>
                      </td>
                      <td className="py-3 px-3">
                        <span className={`px-2 py-0.5 rounded text-[11px] font-bold ${toneBadgeClass(meta.tone)}`}>
                          {meta.label}
                        </span>
                      </td>
                      <td className="py-3 px-3 tabular-nums font-bold">{Math.round(Number(f.healthScore || 0))}/100</td>
                      <td className="py-3 px-3 text-[11px] text-slate-600 dark:text-slate-300">
                        {f.compatibilitySummary || "—"}
                      </td>
                      <td className="py-3 px-3">
                        <span dir="ltr" className="font-mono text-[11px] font-bold text-slate-700 dark:text-slate-300">
                          {f.recommendedAction}
                          {f.cleanupApplied ? " (اعمال‌شده)" : ""}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-[11px] text-slate-500 max-w-xs">
                        {Array.isArray(f.issues) && f.issues.length > 0 ? f.issues.join("؛ ") : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Advanced Cleanup Confirmation Modal */}
      {showAdvancedModal && cleanupPreview && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-2xl w-full max-h-[85vh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-black text-rose-700 dark:text-rose-400 flex items-center gap-2">
                <Trash2 className="w-4 h-4" />
                پاکسازی پیشرفته مدل‌ها (نیازمند تایید صریح)
              </h3>
              <button
                type="button"
                onClick={() => setShowAdvancedModal(false)}
                className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                بستن
              </button>
            </div>

            <div className="space-y-1">
              <label htmlFor="adv-op" className="text-xs font-bold block">
                نوع عملیات روی مدل‌های انتخاب‌شده
              </label>
              <select
                id="adv-op"
                value={advancedOp}
                onChange={(e) => setAdvancedOp(e.target.value as any)}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="archive">بایگانی ایمن (Archive — حفظ ۱۰۰٪ تاریخچه و خروج از چرخه انتخاب)</option>
                <option value="disable">غیرفعال‌سازی (Disable)</option>
                <option value="delete">حذف مدل‌های بدون سابقه (مدل‌های دارای سابقه به‌صورت خودکار فقط بایگانی می‌شوند)</option>
              </select>
            </div>

            <div className="space-y-2 max-h-60 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-xl p-3">
              {(cleanupPreview.advancedCandidates || []).map((item: any) => {
                const key = `${item.providerId}::${item.modelId}`;
                return (
                  <label
                    key={key}
                    className="flex items-start justify-between gap-3 p-2 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800/60 text-xs cursor-pointer"
                  >
                    <span className="flex items-start gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedTargets[key])}
                        onChange={(e) =>
                          setSelectedTargets((prev) => ({ ...prev, [key]: e.target.checked }))
                        }
                        className="mt-1 accent-rose-600"
                      />
                      <span className="min-w-0">
                        <span dir="ltr" className="font-mono font-bold block truncate">
                          {item.modelId}
                        </span>
                        <span className="text-[11px] text-slate-500 block">
                          {item.providerName || item.providerId} · {item.classification} · {item.reason}
                        </span>
                      </span>
                    </span>
                    <span className="flex flex-wrap gap-1 shrink-0 text-[10px]">
                      {item.hasActiveRoutes && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-bold">زنجیره فعال</span>
                      )}
                      {item.hasHistoricalReferences && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 font-bold">دارای سابقه</span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>

            <label className="flex items-start gap-2 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs font-bold text-rose-900 dark:text-rose-200 cursor-pointer">
              <input
                type="checkbox"
                checked={advancedConfirmed}
                onChange={(e) => setAdvancedConfirmed(e.target.checked)}
                className="mt-0.5 accent-rose-600"
              />
              تایید می‌کنم که عملیات پاکسازی پیشرفته روی مدل‌های انتخاب‌شده اجرا شود (سوابق مقالات و لاگ‌های مصرف همچنان دست‌نخورده می‌مانند).
            </label>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAdvancedModal(false)}
                className="px-4 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer"
              >
                انصراف
              </button>
              <button
                type="button"
                disabled={!advancedConfirmed || cleanupBusy === "advanced"}
                onClick={handleAdvancedCleanup}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white rounded-xl text-xs font-extrabold cursor-pointer"
              >
                {cleanupBusy === "advanced" ? "در حال اجرا..." : "تایید و اجرای پاکسازی پیشرفته"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
