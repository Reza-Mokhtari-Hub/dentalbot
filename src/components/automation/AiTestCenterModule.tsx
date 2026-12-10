import React from "react";
import {
  CheckCircle2,
  FlaskConical,
  Play,
  RefreshCw,
  Server,
  ShieldCheck,
  Zap,
} from "lucide-react";
import { EmptyState } from "../ui/UiPrimitives";
import {
  TASK_TYPE_LABELS,
  TEST_STATUS_META,
  autoApi,
  type BadgeTone,
} from "./automationApi";

export interface AiTestCenterModuleProps {
  onRefreshOverview: () => Promise<void>;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

function toneClass(tone: BadgeTone): string {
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

export function AiTestCenterModule({ onRefreshOverview, showToast }: AiTestCenterModuleProps) {
  const [providers, setProviders] = React.useState<any[]>([]);
  const [models, setModels] = React.useState<any[]>([]);
  const [runs, setRuns] = React.useState<any[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState("");

  const [selectedProviderId, setSelectedProviderId] = React.useState("");
  const [selectedModelId, setSelectedModelId] = React.useState("");
  const [forceFresh, setForceFresh] = React.useState(true);
  const [runsLevelFilter, setRunsLevelFilter] = React.useState("");

  const [level1Results, setLevel1Results] = React.useState<any[]>([]);
  const [level2Results, setLevel2Results] = React.useState<any[]>([]);
  const [level3Suite, setLevel3Suite] = React.useState<any>(null);
  const [level3TaskCount, setLevel3TaskCount] = React.useState<number>(16);

  const loadData = React.useCallback(async () => {
    setLoading(true);
    const [provRes, modRes, runsRes, tasksRes] = await Promise.all([
      autoApi("/providers"),
      autoApi("/models"),
      autoApi(`/ai/test-center/runs${runsLevelFilter ? `?level=${encodeURIComponent(runsLevelFilter)}` : ""}`),
      autoApi("/ai/tasks"),
    ]);
    if (provRes.ok) {
      const list = provRes.data?.providers || [];
      setProviders(list);
      setSelectedProviderId((prev) => prev || list[0]?.id || "");
    }
    if (modRes.ok) {
      setModels(modRes.data?.models || []);
    }
    if (runsRes.ok) {
      setRuns(runsRes.data?.runs || []);
    }
    if (tasksRes.ok && Array.isArray(tasksRes.data?.tasks)) {
      const l3Count = tasksRes.data.tasks.filter((t: any) => t.runInLevel3TestCenter !== false).length;
      if (l3Count > 0) setLevel3TaskCount(l3Count);
    }
    setLoading(false);
  }, [runsLevelFilter]);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  const modelsForSelectedProvider = models.filter(
    (m) => (!selectedProviderId || m.provider_id === selectedProviderId) && !m.isArchived
  );

  React.useEffect(() => {
    if (modelsForSelectedProvider.length > 0) {
      const exists = modelsForSelectedProvider.some((m) => m.model_id === selectedModelId);
      if (!exists) setSelectedModelId(modelsForSelectedProvider[0].model_id);
    } else {
      setSelectedModelId("");
    }
  }, [selectedProviderId, models, selectedModelId, modelsForSelectedProvider]);

  const handleTestAllProviders = async () => {
    setBusy("l1-all");
    const res = await autoApi("/ai/test-center/batch", {
      method: "POST",
      body: { scope: "all_providers", forceFresh },
    });
    setBusy("");
    if (res.ok) {
      const list = res.data?.providerReports || [];
      setLevel1Results(list);
      showToast(`تست سطح ۱ برای ${list.length} ارائه‌دهنده اجرا شد.`, "success");
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در تست سطح ۱ ارائه‌دهندگان", "error");
    }
  };

  const handleTestSingleProvider = async (providerId: string) => {
    setBusy(`l1-${providerId}`);
    const res = await autoApi(`/ai/test-center/provider/${encodeURIComponent(providerId)}`, {
      method: "POST",
      body: {},
    });
    setBusy("");
    if (res.data?.report) {
      setLevel1Results((prev) => [res.data.report, ...prev.filter((r) => r.providerId !== providerId)]);
      showToast(
        res.data.report.status === "PASSED"
          ? `اتصال ارائه‌دهنده برقرار شد (${res.data.report.discoveredModelsCount || 0} مدل کشف شد).`
          : res.data.report.failureReason || "تست اتصال ناموفق بود",
        res.data.report.status === "PASSED" ? "success" : "error"
      );
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در تست ارائه‌دهنده", "error");
    }
  };

  const handleTestProviderModels = async () => {
    if (!selectedProviderId) return;
    setBusy("l2-batch");
    const res = await autoApi("/ai/test-center/batch", {
      method: "POST",
      body: { scope: "provider_models", providerId: selectedProviderId, forceFresh },
    });
    setBusy("");
    if (res.ok) {
      const list = res.data?.modelResults || [];
      setLevel2Results(list);
      showToast(`تست سطح ۲ برای ${list.length} مدل انجام شد.`, "success");
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در تست دسته‌ای مدل‌ها", "error");
    }
  };

  const handleTestSingleModel = async () => {
    if (!selectedProviderId || !selectedModelId) return;
    setBusy("l2-single");
    const res = await autoApi("/ai/test-center/model", {
      method: "POST",
      body: { providerId: selectedProviderId, modelId: selectedModelId, level: 2, forceFresh },
    });
    setBusy("");
    if (res.data?.report) {
      setLevel2Results((prev) => [
        res.data.report,
        ...prev.filter((r) => !(r.providerId === selectedProviderId && r.modelId === selectedModelId)),
      ]);
      showToast(
        res.data.report.status === "PASSED"
          ? `تست سلامت مدل ${selectedModelId} موفق بود (${res.data.report.durationMs}ms)`
          : res.data.report.failureReason || `وضعیت تست: ${res.data.report.status}`,
        res.data.report.status === "PASSED" ? "success" : "error"
      );
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در تست سلامت مدل", "error");
    }
  };

  const handleRunLevel3Suite = async () => {
    if (!selectedProviderId || !selectedModelId) return;
    setBusy("l3-suite");
    const res = await autoApi("/ai/test-center/model", {
      method: "POST",
      body: { providerId: selectedProviderId, modelId: selectedModelId, level: 3 },
    });
    setBusy("");
    if (res.ok && res.data?.suite) {
      setLevel3Suite(res.data.suite);
      const total = (res.data.suite.results || []).length;
      const passed = Number(res.data.suite.passedCount || 0);
      showToast(
        `ارزیابی سازگاری ${total.toLocaleString("fa-IR")} وظیفه تکمیل شد: ${passed}/${total} موفق`,
        passed > 0 ? "success" : "info"
      );
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در تست سطح ۳ وظایف دنتالفای", "error");
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
            <FlaskConical className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            مرکز تست ۳سطحی هوش مصنوعی (GLOBAL AI TEST CENTER)
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            سطح ۱: اتصال و اعتبار کلید ارائه‌دهندگان · سطح ۲: سلامت زنده مدل‌ها · سطح ۳: ماتریس سازگاری با {level3TaskCount.toLocaleString("fa-IR")} وظیفه تخصصی تحریریه دنتالفای
          </p>
        </div>

        <label className="flex items-center gap-2 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer shrink-0">
          <input
            type="checkbox"
            checked={forceFresh}
            onChange={(e) => setForceFresh(e.target.checked)}
            className="accent-indigo-600"
          />
          اجبار تست زنده (نادیده‌گرفتن کش TTL)
        </label>
      </div>

      {/* Level 1: Provider Connectivity */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-black flex items-center gap-2">
              <Server className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              سطح ۱: تست اتصال، کلید API و کشف ارائه‌دهندگان
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              بررسی کلید رمزنگاری‌شده، دسترسی به اندپوینت کشف مدل و طبقه‌بندی دقیق خطاهای احراز هویت یا سهمیه
            </p>
          </div>
          <button
            type="button"
            disabled={busy !== "" || providers.length === 0}
            onClick={handleTestAllProviders}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Zap className="w-3.5 h-3.5" />
            {busy === "l1-all" ? "در حال تست همه..." : "تست همه ارائه‌دهندگان (Level 1)"}
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {providers.map((p) => {
            const latest = level1Results.find((r) => r.providerId === p.id);
            const meta = latest ? TEST_STATUS_META[latest.status] || { label: latest.status, tone: "slate" as BadgeTone } : null;
            return (
              <div key={p.id} className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-black truncate">{p.name}</span>
                  {meta && (
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${toneClass(meta.tone)}`}>
                      {meta.label}
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 truncate">
                  مدل‌ها: {Number(p.totalModels || 0).toLocaleString("fa-IR")}
                  {latest?.durationMs ? ` · ${latest.durationMs}ms` : ""}
                </p>
                {latest?.failureReason && (
                  <p className="text-[11px] text-rose-600 dark:text-rose-400 truncate">{latest.failureReason}</p>
                )}
                <button
                  type="button"
                  disabled={busy !== ""}
                  onClick={() => handleTestSingleProvider(p.id)}
                  className="w-full py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 rounded-lg text-[11px] font-bold cursor-pointer"
                >
                  {busy === `l1-${p.id}` ? "در حال تست..." : "اجرای تست Level 1"}
                </button>
              </div>
            );
          })}
        </div>
      </section>

      {/* Level 2 & Level 3: Model Health & Task Compatibility Matrix */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div>
          <h3 className="text-sm font-black flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            سطح ۲ و ۳: تست سلامت مدل و ماتریس سازگاری {level3TaskCount.toLocaleString("fa-IR")} وظیفه دنتالفای
          </h3>
          <p className="text-[11px] text-slate-500 mt-0.5">
            انتخاب ارائه‌دهنده و مدل برای اجرای تست سبک سلامت (Level 2) یا تست ساختاریافته خروجی JSON/فارسی در تمام {level3TaskCount.toLocaleString("fa-IR")} وظیفه (Level 3)
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-4 space-y-1">
            <label htmlFor="tc-prov" className="text-xs font-bold block">
              ارائه‌دهنده
            </label>
            <select
              id="tc-prov"
              value={selectedProviderId}
              onChange={(e) => setSelectedProviderId(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div className="md:col-span-4 space-y-1">
            <label htmlFor="tc-model" className="text-xs font-bold block">
              مدل ({modelsForSelectedProvider.length.toLocaleString("fa-IR")} مدل)
            </label>
            <select
              id="tc-model"
              value={selectedModelId}
              onChange={(e) => setSelectedModelId(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
              dir="ltr"
            >
              {modelsForSelectedProvider.length === 0 && <option value="">مدلی موجود نیست</option>}
              {modelsForSelectedProvider.map((m) => (
                <option key={m.id} value={m.model_id}>
                  {m.model_id}
                </option>
              ))}
            </select>
          </div>
          <div className="md:col-span-4 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!selectedModelId || busy !== ""}
              onClick={handleTestSingleModel}
              className="px-3.5 py-2 bg-slate-900 dark:bg-slate-700 hover:bg-slate-800 disabled:opacity-40 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              {busy === "l2-single" ? "در حال تست..." : "تست سلامت مدل (L2)"}
            </button>
            <button
              type="button"
              disabled={!selectedProviderId || busy !== ""}
              onClick={handleTestProviderModels}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              {busy === "l2-batch" ? "تست همه..." : "تست کل مدل‌های ارائه‌دهنده"}
            </button>
            <button
              type="button"
              disabled={!selectedModelId || busy !== ""}
              onClick={handleRunLevel3Suite}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              {busy === "l3-suite"
                ? `در حال تست ${level3TaskCount.toLocaleString("fa-IR")} وظیفه...`
                : `ماتریس ${level3TaskCount.toLocaleString("fa-IR")} وظیفه (L3)`}
            </button>
          </div>
        </div>

        {/* Level 2 Result Cards */}
        {level2Results.length > 0 && (
          <div className="space-y-2 pt-2">
            <p className="text-xs font-black text-slate-700 dark:text-slate-300">نتایج اخیر تست سطح ۲:</p>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {level2Results.slice(0, 12).map((r, i) => {
                const meta = TEST_STATUS_META[r.status] || { label: r.status, tone: "slate" as BadgeTone };
                return (
                  <div key={`${r.providerId}-${r.modelId}-${i}`} className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span dir="ltr" className="font-mono font-bold truncate">
                        {r.modelId}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${toneClass(meta.tone)}`}>
                        {meta.label}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 tabular-nums">
                      {r.providerId} · {r.durationMs || 0}ms {r.cached ? "(کش‌شده)" : "(زنده)"}
                    </p>
                    {r.failureReason && <p className="text-[11px] text-rose-600 dark:text-rose-400">{r.failureReason}</p>}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Level 3 Compatibility Matrix */}
        {level3Suite && (
          <div className="space-y-3 pt-3 border-t border-slate-100 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-black flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                نتیجه ماتریس {(level3Suite.results || []).length.toLocaleString("fa-IR")} وظیفه برای{" "}
                <span dir="ltr" className="font-mono">{level3Suite.modelId}</span>
              </h4>
              <span className="text-xs font-bold text-slate-600 dark:text-slate-300 tabular-nums">
                موفق: {Number(level3Suite.passedCount || 0)}/{(level3Suite.results || []).length} · ناموفق:{" "}
                {Number(level3Suite.failedCount || 0)} · پشتیبانی‌نشده: {Number(level3Suite.unsupportedCount || 0)}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {(level3Suite.results || []).map((t: any) => {
                const meta = TEST_STATUS_META[t.status] || { label: t.status, tone: "slate" as BadgeTone };
                return (
                  <div key={t.taskKey} className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 text-xs flex items-start justify-between gap-3">
                    <div className="space-y-0.5 min-w-0">
                      <p className="font-bold truncate">{TASK_TYPE_LABELS[t.taskKey]?.label || t.taskKey}</p>
                      <p className="text-[11px] text-slate-500">
                        سازگاری: {Math.round(Number(t.compatibilityScore || 0))}/100 · تاخیر: {t.durationMs || 0}ms · {t.recommendedAction}
                      </p>
                      {t.failureReason && <p className="text-[11px] text-rose-600 dark:text-rose-400">{t.failureReason}</p>}
                    </div>
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold shrink-0 ${toneClass(meta.tone)}`}>
                      {meta.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Historical Test Runs Log */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-black">تاریخچه تست‌های ذخیره‌شده ({runs.length.toLocaleString("fa-IR")})</h3>
          <div className="flex items-center gap-2">
            <select
              aria-label="فیلتر سطح تست"
              value={runsLevelFilter}
              onChange={(e) => setRunsLevelFilter(e.target.value)}
              className="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              <option value="">همه سطوح (۱ و ۲ و ۳)</option>
              <option value="1">سطح ۱ — اتصال ارائه‌دهنده</option>
              <option value="2">سطح ۲ — سلامت مدل</option>
              <option value="3">سطح ۳ — سازگاری وظایف</option>
            </select>
            <button
              type="button"
              onClick={() => void loadData()}
              className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              بروزرسانی
            </button>
          </div>
        </div>

        {runs.length === 0 ? (
          <EmptyState
            icon={FlaskConical}
            title="هنوز تستی ثبت نشده است"
            description="با اجرای تست‌های سطح ۱، ۲ یا ۳ در بخش‌های بالا، گزارش‌های دقیق زمان و وضعیت در اینجا ثبت می‌شوند."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                  <th className="py-2 px-3">سطح</th>
                  <th className="py-2 px-3">ارائه‌دهنده / مدل</th>
                  <th className="py-2 px-3">وظیفه</th>
                  <th className="py-2 px-3">وضعیت</th>
                  <th className="py-2 px-3">مدت</th>
                  <th className="py-2 px-3">توضیحات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {runs.slice(0, 40).map((run) => {
                  const meta = TEST_STATUS_META[run.status] || { label: run.status, tone: "slate" as BadgeTone };
                  return (
                    <tr key={run.id}>
                      <td className="py-2.5 px-3 font-bold tabular-nums">Level {run.level}</td>
                      <td className="py-2.5 px-3">
                        <span dir="ltr" className="font-mono font-bold block">{run.model_id || "—"}</span>
                        <span className="text-[11px] text-slate-500">{run.provider_id}</span>
                      </td>
                      <td className="py-2.5 px-3 text-[11px]">{run.task_key || "عمومی"}</td>
                      <td className="py-2.5 px-3">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${toneClass(meta.tone)}`}>
                          {meta.label}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 tabular-nums">{run.duration_ms || 0}ms</td>
                      <td className="py-2.5 px-3 text-[11px] text-slate-500 max-w-xs truncate">
                        {run.failure_reason || run.recommended_action || "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
