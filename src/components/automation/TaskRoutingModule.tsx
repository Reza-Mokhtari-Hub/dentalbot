import React from "react";
import {
  CheckCircle2,
  Eye,
  Plus,
  RefreshCw,
  Save,
  Sliders,
  Sparkles,
  Trash2,
  Workflow,
  Zap,
} from "lucide-react";
import { TASK_TYPE_LABELS, autoApi } from "./automationApi";

const PREFERENCE_MODE_LABELS: Record<string, string> = {
  pinned: "تثبیت اولویت اول (Pinned)",
  preferred: "ترجیحی (Preferred)",
  fallback: "پشتیبان (Fallback)",
  excluded: "مستثنی / مسدود (Excluded)",
};

export interface TaskRoutingModuleProps {
  onRefreshOverview: () => Promise<void>;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

export function TaskRoutingModule({ onRefreshOverview, showToast }: TaskRoutingModuleProps) {
  const [tasks, setTasks] = React.useState<any[]>([]);
  const [providers, setProviders] = React.useState<any[]>([]);
  const [models, setModels] = React.useState<any[]>([]);
  const [selectedTaskKey, setSelectedTaskKey] = React.useState("article_drafting");
  const [taskDraft, setTaskDraft] = React.useState<any>(null);

  const [weights, setWeights] = React.useState({
    health: 30,
    compatibility: 25,
    reliability: 20,
    quality: 15,
    speed: 5,
    cost: 5,
  });
  const [maintenance, setMaintenance] = React.useState({
    discoveryIntervalHours: 12,
    healthyRecheckHours: 24,
    unhealthyProbeMinutes: 15,
    quotaResetRecheckMinutes: 10,
    unknownRecheckMinutes: 30,
    testResultCacheMinutes: 60,
  });

  const [candidatePlan, setCandidatePlan] = React.useState<any>(null);
  const [autoReport, setAutoReport] = React.useState<any>(null);
  const [overrideManual, setOverrideManual] = React.useState(false);
  const [runBenchmarksOnAnalyze, setRunBenchmarksOnAnalyze] = React.useState(false);
  const [taskPreferences, setTaskPreferences] = React.useState<any[]>([]);
  const [prefDraft, setPrefDraft] = React.useState<{
    modelKey: string;
    preferenceMode: "pinned" | "preferred" | "fallback" | "excluded";
    priorityRank: number;
  }>({
    modelKey: "",
    preferenceMode: "preferred",
    priorityRank: 1,
  });
  const [busy, setBusy] = React.useState("");

  const loadTaskPreferences = React.useCallback(async (taskKey: string) => {
    const res = await autoApi(`/ai/tasks/${encodeURIComponent(taskKey)}/preferences`);
    if (res.ok) {
      setTaskPreferences(res.data?.preferences || []);
    }
  }, []);

  const loadData = React.useCallback(async () => {
    const [cfgRes, tasksRes, provRes, modRes] = await Promise.all([
      autoApi("/ai/config"),
      autoApi("/ai/tasks"),
      autoApi("/providers"),
      autoApi("/models"),
    ]);
    if (cfgRes.ok && cfgRes.data?.config) {
      if (cfgRes.data.config.weights) {
        const w = cfgRes.data.config.weights;
        setWeights({
          health: Math.round(Number(w.health ?? 0.3) * 100),
          compatibility: Math.round(Number(w.compatibility ?? 0.25) * 100),
          reliability: Math.round(Number(w.reliability ?? 0.2) * 100),
          quality: Math.round(Number(w.quality ?? 0.15) * 100),
          speed: Math.round(Number(w.speed ?? 0.05) * 100),
          cost: Math.round(Number(w.cost ?? 0.05) * 100),
        });
      }
      if (cfgRes.data.config.maintenance) {
        setMaintenance((prev) => ({ ...prev, ...cfgRes.data.config.maintenance }));
      }
    }
    if (tasksRes.ok) {
      setTasks(tasksRes.data?.tasks || []);
    }
    if (provRes.ok) setProviders(provRes.data?.providers || []);
    if (modRes.ok) setModels(modRes.data?.models || []);
  }, []);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  React.useEffect(() => {
    const match = tasks.find((t) => t.taskKey === selectedTaskKey);
    if (match) {
      setTaskDraft({
        preferredProviderId: match.preferredProviderId || "",
        preferredModelId: match.preferredModelId || "",
        fallbackPolicy: match.fallbackPolicy || "auto_multi_provider",
        minQualityThreshold: Number(match.minQualityThreshold ?? 75),
        maxRetries: Number(match.maxRetries ?? 2),
        allowAutoSelection: Boolean(match.allowAutoSelection),
        isEnabled: Boolean(match.isEnabled),
      });
      setCandidatePlan(null);
      if (Array.isArray(match.preferences)) {
        setTaskPreferences(match.preferences);
      }
    }
    void loadTaskPreferences(selectedTaskKey);
  }, [tasks, selectedTaskKey, loadTaskPreferences]);

  const weightSum =
    Number(weights.health) +
    Number(weights.compatibility) +
    Number(weights.reliability) +
    Number(weights.quality) +
    Number(weights.speed) +
    Number(weights.cost);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy("save-config");
    const res = await autoApi("/ai/config", {
      method: "PUT",
      body: { weights, maintenance },
    });
    setBusy("");
    if (res.ok && res.data?.config) {
      const w = res.data.config.weights;
      if (w) {
        setWeights({
          health: Math.round(Number(w.health ?? 0.3) * 100),
          compatibility: Math.round(Number(w.compatibility ?? 0.25) * 100),
          reliability: Math.round(Number(w.reliability ?? 0.2) * 100),
          quality: Math.round(Number(w.quality ?? 0.15) * 100),
          speed: Math.round(Number(w.speed ?? 0.05) * 100),
          cost: Math.round(Number(w.cost ?? 0.05) * 100),
        });
      }
      if (res.data.config.maintenance) {
        setMaintenance((prev) => ({ ...prev, ...res.data.config.maintenance }));
      }
      showToast("وزن‌های امتیازدهی و بازه‌های نگهداری خودکار ذخیره شدند (نرمال‌سازی خودکار به ۱۰۰٪).", "success");
    } else {
      showToast(res.error || "خطا در ذخیره پیکربندی ارکستراسیون", "error");
    }
  };

  const handleSaveTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskDraft) return;
    setBusy("save-task");
    const res = await autoApi(`/ai/tasks/${encodeURIComponent(selectedTaskKey)}`, {
      method: "PUT",
      body: {
        preferredProviderId: taskDraft.preferredProviderId || null,
        preferredModelId: taskDraft.preferredModelId || null,
        fallbackPolicy: taskDraft.fallbackPolicy,
        minQualityThreshold: Number(taskDraft.minQualityThreshold),
        maxRetries: Number(taskDraft.maxRetries),
        allowAutoSelection: taskDraft.allowAutoSelection,
        isEnabled: taskDraft.isEnabled,
      },
    });
    setBusy("");
    if (res.ok) {
      showToast(`سیاست مسیریابی وظیفه «${TASK_TYPE_LABELS[selectedTaskKey]?.label || selectedTaskKey}» ذخیره شد.`, "success");
      await loadData();
    } else {
      showToast(res.error || "خطا در ذخیره تنظیمات وظیفه", "error");
    }
  };

  const handlePreviewCandidates = async () => {
    setBusy("preview-cand");
    const res = await autoApi(`/ai/tasks/${encodeURIComponent(selectedTaskKey)}/candidates`);
    setBusy("");
    if (res.ok) {
      setCandidatePlan(res.data);
    } else {
      showToast(res.error || "خطا در محاسبه رتبه‌بندی کاندیداها", "error");
    }
  };

  const handleRunMaintenance = async () => {
    setBusy("maint");
    const res = await autoApi("/ai/maintenance/run", { method: "POST", body: { force: true } });
    setBusy("");
    if (res.ok) {
      showToast(
        `نگهداری خودکار انجام شد: ${res.data?.maintenance?.recoveredHealthyCount || 0} مدل بازیابی و ${res.data?.recovery?.waitingJobsResumed || 0} کار از سر گرفته شد.`,
        "success"
      );
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در اجرای نگهداری خودکار", "error");
    }
  };

  const handleAnalyzeAutoAssign = async (measureBenchmarks = runBenchmarksOnAnalyze) => {
    setBusy(measureBenchmarks ? "auto-benchmark" : "auto-analyze");
    const res = await autoApi("/ai/auto-assign/analyze", {
      method: "POST",
      body: {
        maxPerTask: 3,
        overrideManual,
        runBenchmarks: measureBenchmarks,
      },
    });
    setBusy("");
    if (res.ok && res.data?.report) {
      setAutoReport(res.data.report);
      const newlyMeasured = Number(res.data.report.benchmarksSummary?.newlyMeasuredCount || 0);
      showToast(
        measureBenchmarks
          ? `تحلیل و بنچمارک تکمیل شد: ${newlyMeasured.toLocaleString("fa-IR")} مدل جدید سنجش و در کش D1 ذخیره شدند.`
          : `تحلیل هوشمند تکمیل شد: ${Number(res.data.report.tasksWithRecommendations || 0).toLocaleString("fa-IR")} وظیفه دارای پیشنهاد مدل هستند.`,
        "info"
      );
    } else {
      showToast(res.error || "خطا در تحلیل تخصیص خودکار مدل‌ها", "error");
    }
  };

  const handleApplyAutoAssign = async (taskKeys?: string[]) => {
    setBusy(taskKeys ? `auto-apply-${taskKeys[0]}` : "auto-apply-all");
    const res = await autoApi("/ai/auto-assign/apply", {
      method: "POST",
      body: { taskKeys, maxPerTask: 3, overrideManual, syncRoutes: true },
    });
    setBusy("");
    if (res.ok && res.data?.result) {
      setAutoReport(res.data.result.analysis);
      showToast(
        `تخصیص خودکار برای ${Number(res.data.result.updatedTasks || 0).toLocaleString("fa-IR")} وظیفه (${Number(res.data.result.totalPreferencesWritten || 0).toLocaleString("fa-IR")} اولویت) با موفقیت ذخیره شد.`,
        "success"
      );
      await Promise.all([loadData(), loadTaskPreferences(selectedTaskKey), onRefreshOverview()]);
    } else {
      showToast(res.error || "خطا در اعمال تخصیص خودکار مدل‌ها", "error");
    }
  };

  const handleClearAutoAssign = async () => {
    setBusy("auto-clear");
    const res = await autoApi("/ai/auto-assign?autoOnly=true", { method: "DELETE" });
    setBusy("");
    if (res.ok) {
      showToast(
        `${Number(res.data?.deletedCount || 0).toLocaleString("fa-IR")} تخصیص خودکار حذف شد (موارد دستی و مستثنی حفظ شدند).`,
        "info"
      );
      await Promise.all([loadData(), loadTaskPreferences(selectedTaskKey)]);
      if (autoReport) {
        void handleAnalyzeAutoAssign();
      }
    } else {
      showToast(res.error || "خطا در حذف تخصیص‌های خودکار", "error");
    }
  };

  const handleSavePreference = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prefDraft.modelKey || !prefDraft.modelKey.includes("::")) {
      showToast("لطفاً ابتدا یک مدل را انتخاب کنید.", "error");
      return;
    }
    const splitIdx = prefDraft.modelKey.indexOf("::");
    const providerId = prefDraft.modelKey.slice(0, splitIdx);
    const modelId = prefDraft.modelKey.slice(splitIdx + 2);
    setBusy("save-pref");
    const res = await autoApi(`/ai/tasks/${encodeURIComponent(selectedTaskKey)}/preferences`, {
      method: "PUT",
      body: {
        providerId,
        modelId,
        preferenceMode: prefDraft.preferenceMode,
        priorityRank: Number(prefDraft.priorityRank || 1),
      },
    });
    setBusy("");
    if (res.ok) {
      setTaskPreferences(res.data?.preferences || []);
      setPrefDraft((p) => ({ ...p, modelKey: "" }));
      showToast("ترجیح مدل برای این وظیفه ثبت شد.", "success");
      await loadData();
    } else {
      showToast(res.error || "خطا در ثبت ترجیح مدل", "error");
    }
  };

  const handleDeletePreference = async (providerId?: string, modelId?: string) => {
    setBusy(providerId && modelId ? `del-pref-${modelId}` : "del-pref-all");
    const query =
      providerId && modelId
        ? `?providerId=${encodeURIComponent(providerId)}&modelId=${encodeURIComponent(modelId)}&resetTaskConfig=true`
        : "?resetTaskConfig=true";
    const res = await autoApi(`/ai/tasks/${encodeURIComponent(selectedTaskKey)}/preferences${query}`, {
      method: "DELETE",
    });
    setBusy("");
    if (res.ok) {
      setTaskPreferences(res.data?.preferences || []);
      showToast("ترجیح مدل حذف شد.", "info");
      await loadData();
    } else {
      showToast(res.error || "خطا در حذف ترجیح مدل", "error");
    }
  };

  const selectedTaskMeta = tasks.find((t) => t.taskKey === selectedTaskKey);
  const filteredModelsForPref = models.filter(
    (m) => !m.isArchived && (!taskDraft?.preferredProviderId || m.provider_id === taskDraft.preferredProviderId)
  );
  const activeSelectableModels = models.filter((m) => !m.isArchived);

  return (
    <div className="space-y-6">
      {/* Scoring Weights & Maintenance Config */}
      <form
        onSubmit={handleSaveConfig}
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5"
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-black flex items-center gap-2">
              <Sliders className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              تنظیمات وزن‌دهی انتخاب هوشمند مدل و نگهداری خودکار
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              موتور انتخاب مدل بر اساس میانگین وزنی ۶ معیار (مجموع فعلی: {weightSum}٪ — در زمان ذخیره به‌طور دقیق به ۱۰۰٪ نرمال می‌شود) بهترین مدل زنده را انتخاب می‌کند.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== ""}
              onClick={handleRunMaintenance}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Zap className="w-3.5 h-3.5 text-amber-500" />
              {busy === "maint" ? "در حال اجرا..." : "اجرای نگهداری و بازیابی کارها"}
            </button>
            <button
              type="submit"
              disabled={busy !== ""}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5" />
              {busy === "save-config" ? "در حال ذخیره..." : "ذخیره وزن‌ها و نگهداری"}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
          {[
            { key: "health", label: "سلامت (Health)" },
            { key: "compatibility", label: "سازگاری (Compatibility)" },
            { key: "reliability", label: "پایداری (Reliability)" },
            { key: "quality", label: "کیفیت (Quality)" },
            { key: "speed", label: "سرعت (Speed)" },
            { key: "cost", label: "صرفه‌جویی هزینه (Cost)" },
          ].map((w) => (
            <div key={w.key} className="space-y-1">
              <label htmlFor={`w-${w.key}`} className="font-bold text-[11px] block truncate">
                {w.label}
              </label>
              <input
                id={`w-${w.key}`}
                type="number"
                min={0}
                max={100}
                value={(weights as any)[w.key]}
                onChange={(e) =>
                  setWeights((prev) => ({ ...prev, [w.key]: Math.max(0, Number(e.target.value)) }))
                }
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs pt-2 border-t border-slate-100 dark:border-slate-800">
          <div className="space-y-1">
            <label htmlFor="m-disc" className="text-[11px] font-bold block">بازه کشف خودکار مدل‌ها (ساعت)</label>
            <input
              id="m-disc"
              type="number"
              min={1}
              value={maintenance.discoveryIntervalHours}
              onChange={(e) => setMaintenance((p) => ({ ...p, discoveryIntervalHours: Number(e.target.value) }))}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="m-probe" className="text-[11px] font-bold block">بازه بررسی مجدد مدل‌های سالم (ساعت)</label>
            <input
              id="m-probe"
              type="number"
              min={1}
              value={maintenance.healthyRecheckHours}
              onChange={(e) => setMaintenance((p) => ({ ...p, healthyRecheckHours: Number(e.target.value) }))}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="m-unhealthy" className="text-[11px] font-bold block">بازه تست مجدد مدل‌های ناسالم (دقیقه)</label>
            <input
              id="m-unhealthy"
              type="number"
              min={1}
              value={maintenance.unhealthyProbeMinutes}
              onChange={(e) => setMaintenance((p) => ({ ...p, unhealthyProbeMinutes: Number(e.target.value) }))}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="m-cache" className="text-[11px] font-bold block">کش نتایج تست سطح ۲ (دقیقه)</label>
            <input
              id="m-cache"
              type="number"
              min={1}
              value={maintenance.testResultCacheMinutes}
              onChange={(e) => setMaintenance((p) => ({ ...p, testResultCacheMinutes: Number(e.target.value) }))}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
            />
          </div>
        </div>
      </form>

      {/* AI Smart Model Auto-Assignment */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base font-black flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              تخصیص هوشمند خودکار مدل‌ها به وظایف
            </h2>
            <p className="text-xs text-slate-500">
              تحلیل و چیدمان خودکار مدل‌های اولویت اول و پشتیبان برای تمام{" "}
              {(tasks.length > 0 ? tasks.length : 21).toLocaleString("fa-IR")} وظیفه بر اساس سلامت زنده، تست سازگاری سطح ۳، ظرفیت کانتکست، پشتیبانی JSON، سهمیه رایگان و تنوع ارائه‌دهنده.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 px-2 cursor-pointer">
              <input
                type="checkbox"
                checked={overrideManual}
                onChange={(e) => setOverrideManual(e.target.checked)}
                className="accent-indigo-600"
              />
              بازنویسی موارد دستی قبلی
            </label>
            <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 px-2 cursor-pointer">
              <input
                type="checkbox"
                checked={runBenchmarksOnAnalyze}
                onChange={(e) => setRunBenchmarksOnAnalyze(e.target.checked)}
                className="accent-indigo-600"
              />
              سنجش فارسی و خروجی بلند حین تحلیل (کش D1)
            </label>
            <button
              type="button"
              disabled={busy !== ""}
              onClick={() => handleAnalyzeAutoAssign(false)}
              className="px-4 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Eye className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              {busy === "auto-analyze" ? "در حال تحلیل..." : "تحلیل و پیشنهاد خودکار مدل‌ها"}
            </button>
            <button
              type="button"
              disabled={busy !== ""}
              onClick={() => handleAnalyzeAutoAssign(true)}
              className="px-3.5 py-2 border border-emerald-200 dark:border-emerald-900/50 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {busy === "auto-benchmark" ? "در حال بنچمارک..." : "سنجش کیفیت فارسی و خروجی ۶۰۰+ کلمه"}
            </button>
            <button
              type="button"
              disabled={busy !== ""}
              onClick={() => handleApplyAutoAssign()}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Zap className="w-3.5 h-3.5" />
              {busy === "auto-apply-all" ? "در حال اعمال..." : "اعمال خودکار روی همه وظایف"}
            </button>
            <button
              type="button"
              disabled={busy !== ""}
              onClick={handleClearAutoAssign}
              className="px-3.5 py-2 border border-rose-200 dark:border-rose-900/50 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              {busy === "auto-clear" ? "در حال حذف..." : "حذف تخصیص‌های خودکار"}
            </button>
          </div>
        </div>

        {autoReport ? (
          <div className="space-y-3 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300 tabular-nums">
              <span>کل وظایف: {Number(autoReport.totalTasks || 0).toLocaleString("fa-IR")}</span>
              <span aria-hidden="true">·</span>
              <span>دارای پیشنهاد: {Number(autoReport.tasksWithRecommendations || 0).toLocaleString("fa-IR")}</span>
              <span aria-hidden="true">·</span>
              <span>نیازمند بروزرسانی: {Number(autoReport.tasksNeedingChange || 0).toLocaleString("fa-IR")}</span>
              <span aria-hidden="true">·</span>
              <span>مدل‌های واجد شرایط: {Number(autoReport.eligiblePoolCount || 0).toLocaleString("fa-IR")} از {Number(autoReport.totalPoolCount || 0).toLocaleString("fa-IR")}</span>
              <span aria-hidden="true">·</span>
              <span>بنچمارک کش‌شده: {Number(autoReport.benchmarksSummary?.cachedModelsCount || 0).toLocaleString("fa-IR")}</span>
              <span aria-hidden="true">·</span>
              <span>تاییدشده فارسی/۶۰۰+ کلمه: {Number(autoReport.benchmarksSummary?.passedBothCount || 0).toLocaleString("fa-IR")}</span>
              <span aria-hidden="true">·</span>
              <span>حالت هزینه: {autoReport.freeOnlyMode && !autoReport.allowPaidFallback ? "فقط رایگان" : "مجاز با پشتیبان پولی"}</span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs text-right border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] text-slate-500">
                    <th className="py-2.5 px-3 font-bold">وظیفه و رده توانمندی</th>
                    <th className="py-2.5 px-3 font-bold">مدل فعلی</th>
                    <th className="py-2.5 px-3 font-bold">پیشنهاد اصلی و پشتیبان‌ها</th>
                    <th className="py-2.5 px-3 font-bold">بنچمارک فارسی / نسبت طول به هدف</th>
                    <th className="py-2.5 px-3 font-bold text-left tabular-nums">امتیاز تناسب</th>
                    <th className="py-2.5 px-3 font-bold">دلیل انتخاب</th>
                    <th className="py-2.5 px-3 font-bold text-left">اقدام</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {(autoReport.tasks || []).map((t: any) => {
                    const top = t.recommended?.[0];
                    const backups = (t.recommended || []).slice(1);
                    const hasBm =
                      top &&
                      !top.isUnbenchmarked &&
                      top.benchmarkStatus &&
                      top.benchmarkStatus !== "NOT_RUN" &&
                      top.benchmarkStatus !== "ERROR";
                    const persianPct =
                      hasBm && top.persianQualityRatio !== null && top.persianQualityRatio !== undefined
                        ? Math.round(Number(top.persianQualityRatio) * 100)
                        : null;
                    const glossaryPct =
                      hasBm && top.glossaryAccuracy !== null && top.glossaryAccuracy !== undefined
                        ? Math.round(Number(top.glossaryAccuracy) * 100)
                        : null;
                    return (
                      <tr key={t.taskKey} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 align-top">
                        <td className="py-2.5 px-3 min-w-[180px]">
                          <button
                            type="button"
                            onClick={() => setSelectedTaskKey(t.taskKey)}
                            className="font-bold text-slate-900 dark:text-slate-100 hover:text-indigo-600 cursor-pointer text-right block"
                          >
                            {t.labelFa}
                          </button>
                          <span className="text-[11px] text-slate-500">{t.taskTierLabelFa}</span>
                        </td>
                        <td className="py-2.5 px-3 min-w-[140px]">
                          {t.currentPreferredModelId ? (
                            <span dir="ltr" className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
                              {t.currentPreferredModelId}
                            </span>
                          ) : (
                            <span className="text-[11px] text-slate-400">انتخاب خودکار</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 min-w-[220px] space-y-1">
                          {top ? (
                            <div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-[11px] font-bold text-slate-900 dark:text-slate-100" dir="ltr">
                                  #1 {top.modelId}
                                </span>
                                <span className="text-[11px] text-slate-500">· {top.providerName}</span>
                              </div>
                              {backups.length > 0 && (
                                <p className="text-[11px] text-slate-500 mt-0.5" dir="ltr">
                                  {backups.map((b: any) => `#${b.rank} ${b.modelId} (${b.providerName})`).join(" · ")}
                                </p>
                              )}
                            </div>
                          ) : (
                            <span className="text-[11px] text-rose-600 dark:text-rose-400">
                              مدل واجد شرایطی یافت نشد
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 min-w-[210px] text-[11px] tabular-nums">
                          {hasBm ? (() => {
                            const reqWords = Number(top.longOutputRequestedWords || 600);
                            const rawRatio =
                              top.lengthObedienceRatio !== null && top.lengthObedienceRatio !== undefined
                                ? Number(top.lengthObedienceRatio)
                                : top.longOutputLengthRatio !== null && top.longOutputLengthRatio !== undefined
                                ? Number(top.longOutputLengthRatio)
                                : Number(top.longOutputWords || 0) / Math.max(1, reqWords);
                            const ratioPct = Math.round(rawRatio * 100);
                            const ratioCompliant = Boolean(top.longOutputJsonValid) && ratioPct >= 70;
                            return (
                              <div className="space-y-0.5">
                                <div className={top.persianPassed ? "text-emerald-700 dark:text-emerald-400 font-semibold" : "text-amber-700 dark:text-amber-400 font-semibold"}>
                                  فارسی:{" "}
                                  {persianPct !== null ? `${persianPct.toLocaleString("fa-IR")}٪` : "—"}
                                  {top.persianSampleWords ? ` (${Number(top.persianSampleWords).toLocaleString("fa-IR")} کلمه)` : ""}
                                  {glossaryPct !== null ? ` · واژگان: ${glossaryPct.toLocaleString("fa-IR")}٪` : ""}
                                </div>
                                <div className={ratioCompliant ? "text-emerald-700 dark:text-emerald-400 font-semibold" : "text-rose-600 dark:text-rose-400 font-semibold"}>
                                  {top.longOutputJsonValid
                                    ? `نسبت پایبندی به طول: ${ratioPct.toLocaleString("fa-IR")}٪ (${Number(top.longOutputWords || 0).toLocaleString("fa-IR")}/${reqWords.toLocaleString("fa-IR")})`
                                    : "نسبت پایبندی به طول: ۰٪ (JSON نامعتبر)"}
                                </div>
                              </div>
                            );
                          })() : top ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-semibold">
                              تست‌نشده (امتیاز پایه خنثی ۷۰)
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-left tabular-nums font-bold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                          {top ? Number(top.suitabilityScore).toFixed(1) : "—"}
                        </td>
                        <td className="py-2.5 px-3 min-w-[220px] text-[11px] text-slate-600 dark:text-slate-300">
                          {top?.rationaleFa || t.summaryFa}
                        </td>
                        <td className="py-2.5 px-3 text-left whitespace-nowrap">
                          <button
                            type="button"
                            disabled={busy !== "" || !top}
                            onClick={() => handleApplyAutoAssign([t.taskKey])}
                            className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg text-[11px] font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap"
                          >
                            {busy === `auto-apply-${t.taskKey}` ? "اعمال..." : t.wouldChange ? "اعمال" : "بروزرسانی"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-slate-500">
            <span>
              برای مشاهده پیشنهاد دقیق مدل‌های هر وظیفه پیش از ذخیره، روی «تحلیل و پیشنهاد خودکار مدل‌ها» کلیک کنید.
            </span>
          </div>
        )}
      </section>

      {/* Canonical Tasks + Live Selection Preview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 space-y-1 max-h-[680px] overflow-y-auto">
          <p className="px-2 py-1.5 text-[11px] font-extrabold text-slate-400">
            وظایف رسمی ارکستراسیون ({tasks.length.toLocaleString("fa-IR")})
          </p>
          {tasks.map((t) => {
            const active = selectedTaskKey === t.taskKey;
            const needsReview = t.planStatus === "needs_review";
            return (
              <button
                key={t.taskKey}
                type="button"
                onClick={() => setSelectedTaskKey(t.taskKey)}
                className={`w-full text-right px-3 py-2.5 rounded-xl text-xs flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                  active
                    ? "bg-indigo-600 text-white font-bold"
                    : "hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200"
                }`}
              >
                <div className="min-w-0 text-right">
                  <span className="truncate block">{TASK_TYPE_LABELS[t.taskKey]?.label || t.taskKey}</span>
                  {t.preferredModelId && (
                    <span dir="ltr" className={`font-mono text-[10px] truncate block ${active ? "text-indigo-100" : "text-slate-400"}`}>
                      {t.preferredModelId}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {needsReview && (
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md whitespace-nowrap ${
                        active
                          ? "bg-amber-400/20 text-amber-100 border border-amber-300/40"
                          : "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                      }`}
                    >
                      نیازمند بررسی
                    </span>
                  )}
                  <span className={`text-[10px] whitespace-nowrap ${active ? "text-indigo-200" : "text-slate-400"}`}>
                    {t.allowAutoSelection ? "خودکار" : "زنجیره"}
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        <div className="lg:col-span-8 space-y-5">
          {selectedTaskMeta?.planStatus === "needs_review" && (
            <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="space-y-1">
                <p className="font-black text-amber-900 dark:text-amber-200">
                  هشدار سلامت پلن ذخیره‌شده: نیازمند بررسی
                </p>
                <p className="text-amber-800 dark:text-amber-300 leading-relaxed">
                  {selectedTaskMeta.planReviewReason ||
                    "مدل رتبه‌ی ۱ این وظیفه در چند بررسی سلامت پیاپی خراب یا منسوخ شده است؛ جایگزین خودکار روی مدل‌های بعدی فعال است."}
                </p>
              </div>
              <button
                type="button"
                disabled={busy !== ""}
                onClick={() => handleApplyAutoAssign([selectedTaskKey])}
                className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl font-bold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
              >
                {busy === `auto-apply-${selectedTaskKey}` ? "در حال بروزرسانی..." : "بروزرسانی خودکار پلن"}
              </button>
            </div>
          )}

          {taskDraft && (
            <form
              onSubmit={handleSaveTask}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-black flex items-center gap-2">
                    <Workflow className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                    {TASK_TYPE_LABELS[selectedTaskKey]?.label || selectedTaskKey}
                  </h3>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    حداقل کانتکست: {Number(selectedTaskMeta?.minContextTokens || 4096).toLocaleString("fa-IR")} توکن
                    {selectedTaskMeta?.requiresJson ? " · نیازمند JSON ساخت‌یافته" : ""}
                    {selectedTaskMeta?.requiresPersian ? " · زبان فارسی" : ""}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={busy !== ""}
                    onClick={handlePreviewCandidates}
                    className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    پیش‌نمایش کاندیداها
                  </button>
                  <button
                    type="submit"
                    disabled={busy !== ""}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer"
                  >
                    {busy === "save-task" ? "ذخیره..." : "ذخیره تنظیمات وظیفه"}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                <div className="space-y-1">
                  <label htmlFor="t-prov" className="font-bold block">ارائه‌دهنده ترجیحی (اختیاری)</label>
                  <select
                    id="t-prov"
                    value={taskDraft.preferredProviderId}
                    onChange={(e) =>
                      setTaskDraft((d: any) => ({ ...d, preferredProviderId: e.target.value, preferredModelId: "" }))
                    }
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                  >
                    <option value="">انتخاب تماماً خودکار بر اساس امتیاز</option>
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="t-model" className="font-bold block">مدل ترجیحی (اختیاری)</label>
                  <select
                    id="t-model"
                    dir="ltr"
                    value={taskDraft.preferredModelId}
                    onChange={(e) => setTaskDraft((d: any) => ({ ...d, preferredModelId: e.target.value }))}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
                  >
                    <option value="">(خودکار)</option>
                    {filteredModelsForPref.map((m) => (
                      <option key={m.id} value={m.model_id}>
                        {m.providerName} — {m.model_id}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="t-policy" className="font-bold block">سیاست Failover و جایگزینی</label>
                  <select
                    id="t-policy"
                    value={taskDraft.fallbackPolicy}
                    onChange={(e) => setTaskDraft((d: any) => ({ ...d, fallbackPolicy: e.target.value }))}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                  >
                    <option value="auto_multi_provider">جایگزینی خودکار بین همه ارائه‌دهندگان (پیشنهادی)</option>
                    <option value="same_provider_first">ابتدا سایر مدل‌های همان ارائه‌دهنده، سپس بقیه</option>
                    <option value="strict_chain_only">فقط مدل‌های زنجیره دستی</option>
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label htmlFor="t-qual" className="font-bold block">آستانه کیفیت</label>
                    <input
                      id="t-qual"
                      type="number"
                      min={0}
                      max={100}
                      value={taskDraft.minQualityThreshold}
                      onChange={(e) => setTaskDraft((d: any) => ({ ...d, minQualityThreshold: Number(e.target.value) }))}
                      className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="t-ret" className="font-bold block">تلاش مجدد</label>
                    <input
                      id="t-ret"
                      type="number"
                      min={1}
                      max={4}
                      value={taskDraft.maxRetries}
                      onChange={(e) => setTaskDraft((d: any) => ({ ...d, maxRetries: Number(e.target.value) }))}
                      className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
                    />
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap gap-4 text-xs pt-1">
                <label className="flex items-center gap-2 font-bold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={taskDraft.allowAutoSelection}
                    onChange={(e) => setTaskDraft((d: any) => ({ ...d, allowAutoSelection: e.target.checked }))}
                    className="accent-indigo-600"
                  />
                  انتخاب و جایگزینی خودکار از کل مدل‌های سالم
                </label>
                <label className="flex items-center gap-2 font-bold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={taskDraft.isEnabled}
                    onChange={(e) => setTaskDraft((d: any) => ({ ...d, isEnabled: e.target.checked }))}
                    className="accent-indigo-600"
                  />
                  وظیفه فعال باشد
                </label>
              </div>
            </form>
          )}

          {/* Per-Task Ranked Model Preferences (Pinned / Preferred / Fallback / Excluded) */}
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-black">
                  ترجیحات رتبه‌بندی و استثنائات مدل برای این وظیفه ({taskPreferences.length.toLocaleString("fa-IR")})
                </h4>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  می‌توانید مدل را در اولویت اول تثبیت (Pinned)، به‌عنوان پشتیبان (Fallback) تعریف یا از این وظیفه مستثنی (Excluded) کنید.
                </p>
              </div>
              {taskPreferences.length > 0 && (
                <button
                  type="button"
                  disabled={busy !== ""}
                  onClick={() => handleDeletePreference()}
                  className="px-3 py-1.5 border border-rose-200 dark:border-rose-900/50 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  پاکسازی ترجیحات این وظیفه
                </button>
              )}
            </div>

            <form onSubmit={handleSavePreference} className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 text-xs pt-1">
              <select
                aria-label="انتخاب مدل"
                dir="ltr"
                value={prefDraft.modelKey}
                onChange={(e) => setPrefDraft((p) => ({ ...p, modelKey: e.target.value }))}
                className="sm:col-span-5 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
              >
                <option value="">انتخاب مدل برای ثبت ترجیح...</option>
                {activeSelectableModels.map((m) => (
                  <option key={`${m.provider_id}::${m.model_id}`} value={`${m.provider_id}::${m.model_id}`}>
                    {m.providerName} — {m.model_id}
                  </option>
                ))}
              </select>

              <select
                aria-label="نوع ترجیح"
                value={prefDraft.preferenceMode}
                onChange={(e) =>
                  setPrefDraft((p) => ({
                    ...p,
                    preferenceMode: e.target.value as any,
                    priorityRank: e.target.value === "fallback" ? Math.max(2, p.priorityRank) : 1,
                  }))
                }
                className="sm:col-span-4 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="pinned">تثبیت اولویت اول (Pinned)</option>
                <option value="preferred">ترجیحی (Preferred)</option>
                <option value="fallback">پشتیبان (Fallback)</option>
                <option value="excluded">مستثنی / مسدود (Excluded)</option>
              </select>

              <input
                type="number"
                aria-label="رتبه اولویت"
                min={1}
                max={10}
                value={prefDraft.priorityRank}
                onChange={(e) => setPrefDraft((p) => ({ ...p, priorityRank: Number(e.target.value) }))}
                className="sm:col-span-1 px-2.5 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-center tabular-nums"
              />

              <button
                type="submit"
                disabled={busy !== ""}
                className="sm:col-span-2 px-3 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                {busy === "save-pref" ? "ثبت..." : "ثبت"}
              </button>
            </form>

            {taskPreferences.length === 0 ? (
              <p className="text-xs text-slate-500 pt-1">
                هنوز ترجیح اختصاصی یا استثنایی برای این وظیفه ثبت نشده است؛ موتور انتخاب مدل از امتیازدهی خودکار استفاده می‌کند.
              </p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800 border-t border-slate-100 dark:border-slate-800">
                {taskPreferences.map((pref: any) => (
                  <div
                    key={`${pref.provider_id}::${pref.model_id}`}
                    className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                          #{Number(pref.priority_rank || 1).toLocaleString("fa-IR")}
                        </span>
                        <span dir="ltr" className="font-mono font-bold text-slate-900 dark:text-slate-100 truncate">
                          {pref.model_id}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {pref.provider_name || pref.provider_id} · {PREFERENCE_MODE_LABELS[pref.preference_mode] || pref.preference_mode} ·{" "}
                          {pref.assigned_by === "manual" ? "دستی" : "خودکار"}
                        </span>
                      </div>
                      {pref.rationale_fa && (
                        <p className="text-[11px] text-slate-500">{pref.rationale_fa}</p>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={busy !== ""}
                      onClick={() => handleDeletePreference(pref.provider_id, pref.model_id)}
                      className="px-2.5 py-1 text-[11px] font-bold text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg flex items-center gap-1 cursor-pointer self-start sm:self-center whitespace-nowrap shrink-0"
                    >
                      <Trash2 className="w-3 h-3" />
                      حذف
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Candidate Ranking & Rejection Preview */}
          {candidatePlan && (
            <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-black flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  پیش‌نمایش زنده رتبه‌بندی کاندیداها ({(candidatePlan.candidates || []).length.toLocaleString("fa-IR")} مجاز ·{" "}
                  {(candidatePlan.rejectedCandidates || []).length.toLocaleString("fa-IR")} ردشده)
                </h4>
                <button
                  type="button"
                  onClick={handlePreviewCandidates}
                  className="text-xs text-indigo-600 font-bold flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  محاسبه مجدد
                </button>
              </div>

              {(candidatePlan.candidates || []).length === 0 ? (
                <p className="text-xs text-rose-600">
                  هیچ کاندیدای فعالی در حال حاضر واجد شرایط نیست.
                  {candidatePlan.earliestRetryAt ? ` اولین تلاش مجدد: ${new Date(candidatePlan.earliestRetryAt).toLocaleString("fa-IR")}` : ""}
                </p>
              ) : (
                <div className="space-y-2">
                  {candidatePlan.candidates.slice(0, 8).map((c: any, idx: number) => {
                    const lengthPct =
                      c.lengthObedienceRatio !== null && c.lengthObedienceRatio !== undefined
                        ? Math.round(Number(c.lengthObedienceRatio) * 100)
                        : null;
                    const glossaryPct =
                      c.glossaryAccuracy !== null && c.glossaryAccuracy !== undefined
                        ? Math.round(Number(c.glossaryAccuracy) * 100)
                        : null;
                    return (
                      <div
                        key={`${c.providerId}-${c.modelId}`}
                        className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <p className="font-bold flex flex-wrap items-center gap-2">
                            <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 tabular-nums">
                              #{idx + 1}
                            </span>
                            <span dir="ltr" className="font-mono">{c.modelId}</span>
                            {c.isUnbenchmarked ? (
                              <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-bold text-slate-600 dark:text-slate-300">
                                تست‌نشده (امتیاز پایه ۷۰)
                              </span>
                            ) : (
                              <>
                                {lengthPct !== null && (
                                  <span
                                    className={`px-2 py-0.5 rounded text-[10px] font-bold tabular-nums ${
                                      lengthPct >= 80
                                        ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                                        : lengthPct >= 70
                                        ? "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                                        : "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                                    }`}
                                  >
                                    طول: {lengthPct.toLocaleString("fa-IR")}٪
                                  </span>
                                )}
                                {glossaryPct !== null && (
                                  <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold tabular-nums">
                                    واژگان: {glossaryPct.toLocaleString("fa-IR")}٪
                                  </span>
                                )}
                              </>
                            )}
                          </p>
                          <p className="text-[11px] text-slate-500">
                            {c.providerName} · سلامت: {c.healthStatus} · سازگاری: {c.compatibilityStatus} · سهمیه: {c.quotaState}
                            {c.preferenceMode ? ` · ترجیح: ${PREFERENCE_MODE_LABELS[c.preferenceMode] || c.preferenceMode}` : ""}
                          </p>
                        </div>
                        <div className="text-left shrink-0 tabular-nums">
                          <span className="text-sm font-black text-emerald-700 dark:text-emerald-400">
                            {Number(c.selectionScore || 0).toFixed(1)} امتیاز
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {(candidatePlan.rejectedCandidates || []).length > 0 && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1.5">
                  <p className="text-[11px] font-extrabold text-slate-500">مدل‌های حذف‌شده از انتخاب فعلی و علت رد:</p>
                  <div className="max-h-40 overflow-y-auto space-y-1 text-[11px]">
                    {candidatePlan.rejectedCandidates.slice(0, 15).map((r: any, idx: number) => {
                      const code = String(r.reasonCode || "");
                      const friendlyHint =
                        code === "BENCHMARK_LENGTH_BELOW_70_PERCENT"
                          ? "حذف از رتبه ۱: پایبندی به طول کمتر از ۷۰٪"
                          : code === "BENCHMARK_LENGTH_BELOW_80_PERCENT"
                          ? "مسدود برای جایگزین (Fallback): پایبندی به طول کمتر از ۸۰٪"
                          : null;
                      return (
                        <div key={idx} className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                          <span dir="ltr" className="font-mono truncate">{r.providerId} / {r.modelId}</span>
                          <span className="text-rose-600 dark:text-rose-400 shrink-0 text-[11px]">
                            {friendlyHint ? `${friendlyHint} (${r.reasonDetail || code})` : (
                              <span dir="ltr" className="font-mono">{r.reasonDetail || code}</span>
                            )}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
