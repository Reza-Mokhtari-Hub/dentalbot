import React from "react";
import {
  CheckCircle2,
  Eye,
  RefreshCw,
  Save,
  Sliders,
  Workflow,
  Zap,
} from "lucide-react";
import { TASK_TYPE_LABELS, autoApi } from "./automationApi";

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
  const [busy, setBusy] = React.useState("");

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
    }
  }, [tasks, selectedTaskKey]);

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

  const selectedTaskMeta = tasks.find((t) => t.taskKey === selectedTaskKey);
  const filteredModelsForPref = models.filter(
    (m) => !m.isArchived && (!taskDraft?.preferredProviderId || m.provider_id === taskDraft.preferredProviderId)
  );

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

      {/* 19 Canonical Tasks + Live Selection Preview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 space-y-1 max-h-[640px] overflow-y-auto">
          <p className="px-2 py-1.5 text-[11px] font-extrabold text-slate-400">
            وظایف رسمی ارکستراسیون ({tasks.length.toLocaleString("fa-IR")})
          </p>
          {tasks.map((t) => {
            const active = selectedTaskKey === t.taskKey;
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
                <span className="truncate">{TASK_TYPE_LABELS[t.taskKey]?.label || t.taskKey}</span>
                <span className={`text-[10px] shrink-0 ${active ? "text-indigo-200" : "text-slate-400"}`}>
                  {t.allowAutoSelection ? "خودکار" : "زنجیره"}
                </span>
              </button>
            );
          })}
        </div>

        <div className="lg:col-span-8 space-y-5">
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
                  {candidatePlan.candidates.slice(0, 8).map((c: any, idx: number) => (
                    <div
                      key={`${c.providerId}-${c.modelId}`}
                      className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <p className="font-bold flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 tabular-nums">
                            #{idx + 1}
                          </span>
                          <span dir="ltr" className="font-mono">{c.modelId}</span>
                        </p>
                        <p className="text-[11px] text-slate-500">
                          {c.providerName} · سلامت: {c.healthStatus} · سازگاری: {c.compatibilityStatus} · سهمیه: {c.quotaState}
                        </p>
                      </div>
                      <div className="text-left shrink-0 tabular-nums">
                        <span className="text-sm font-black text-emerald-700 dark:text-emerald-400">
                          {Number(c.selectionScore || 0).toFixed(1)} امتیاز
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {(candidatePlan.rejectedCandidates || []).length > 0 && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1.5">
                  <p className="text-[11px] font-extrabold text-slate-500">مدل‌های حذف‌شده از انتخاب فعلی و علت رد:</p>
                  <div className="max-h-40 overflow-y-auto space-y-1 text-[11px]">
                    {candidatePlan.rejectedCandidates.slice(0, 15).map((r: any, idx: number) => (
                      <div key={idx} className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                        <span dir="ltr" className="font-mono truncate">{r.providerId} / {r.modelId}</span>
                        <span dir="ltr" className="font-mono text-rose-600 dark:text-rose-400 shrink-0">{r.reasonDetail || r.reasonCode}</span>
                      </div>
                    ))}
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
