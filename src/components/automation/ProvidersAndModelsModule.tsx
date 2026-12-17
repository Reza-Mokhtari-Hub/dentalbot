import React from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Archive,
  CheckCircle2,
  Clock,
  Cpu,
  ExternalLink,
  GitBranch,
  HelpCircle,
  Key,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Star,
  Stethoscope,
  Trash2,
  Wifi,
  X,
} from "lucide-react";
import { EmptyState } from "../ui/UiPrimitives";
import {
  AUDIT_CLASSIFICATION_META,
  HEALTH_STATUS_META,
  KEY_HEALTH_STATUS_META,
  QUOTA_STATE_META,
  TASK_TYPE_LABELS,
  TEST_STATUS_META,
  autoApi,
  runQuickWriterTest,
  type AutomationSubTab,
  type ProviderApiKeyItem,
  type QuickWriterTestResult,
} from "./automationApi";

export interface ProvidersAndModelsModuleProps {
  mode: "providers" | "models" | "api_keys";
  settings: any;
  onRefreshOverview: () => Promise<void>;
  onNavigateTab?: (tab: AutomationSubTab) => void;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

export function ProvidersAndModelsModule({
  mode,
  settings,
  onRefreshOverview,
  onNavigateTab,
  showToast,
}: ProvidersAndModelsModuleProps) {
  const [providers, setProviders] = React.useState<any[]>([]);
  const [workersAiRuntime, setWorkersAiRuntime] = React.useState<any>(null);
  const [catalog, setCatalog] = React.useState<any[]>([]);
  const [onboardingSteps, setOnboardingSteps] = React.useState<string[]>([]);
  const [models, setModels] = React.useState<any[]>([]);
  const [routes, setRoutes] = React.useState<any[]>([]);
  const [taskTypes, setTaskTypes] = React.useState<string[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [busyId, setBusyId] = React.useState("");

  // Add / Custom Provider form
  const [showAddForm, setShowAddForm] = React.useState(false);
  const [showGuide, setShowGuide] = React.useState(false);
  const [formSlug, setFormSlug] = React.useState("");
  const [formName, setFormName] = React.useState("");
  const [formProtocol, setFormProtocol] = React.useState("openai_compatible");
  const [formBaseUrl, setFormBaseUrl] = React.useState("");
  const [formBillingTier, setFormBillingTier] = React.useState("free_tier");
  const [formApiKey, setFormApiKey] = React.useState("");

  // Key rotation & Multi-Key Pool state
  const [rotateTargetId, setRotateTargetId] = React.useState("");
  const [rotateKeyInput, setRotateKeyInput] = React.useState("");
  const [expandedKeyPoolProviderId, setExpandedKeyPoolProviderId] = React.useState("");
  const [newPoolKeyProviderId, setNewPoolKeyProviderId] = React.useState("");
  const [newPoolKeyLabel, setNewPoolKeyLabel] = React.useState("");
  const [newPoolKeyValue, setNewPoolKeyValue] = React.useState("");

  // Dentalfy restricted token & verification state (Section 4)
  const [dentalfyBaseUrlInput, setDentalfyBaseUrlInput] = React.useState("https://dentalfy.ir");
  const [dentalfyTokenInput, setDentalfyTokenInput] = React.useState("");
  const [verifyReport, setVerifyReport] = React.useState<any>(null);

  // Models filter state (Section 3)
  const [modelSearch, setModelSearch] = React.useState("");
  const [modelProviderFilter, setModelProviderFilter] = React.useState("all");
  const [modelFreeOnly, setModelFreeOnly] = React.useState(false);
  const [modelCapFilter, setModelCapFilter] = React.useState("all");
  const [showArchivedModels, setShowArchivedModels] = React.useState(false);
  const [modelDiagnostics, setModelDiagnostics] = React.useState<any>(null);

  // Priority Chain state (Section 3)
  const [selectedTask, setSelectedTask] = React.useState("article_writing");
  const [draftChain, setDraftChain] = React.useState<
    Array<{ providerId: string; modelId: string; isEnabled: boolean; maxRetries: number; timeoutMs: number }>
  >([]);
  const [addModelComposite, setAddModelComposite] = React.useState("");

  // Quick Writer Test state (Phase 6)
  const [quickWriterLoading, setQuickWriterLoading] = React.useState(false);
  const [quickWriterResult, setQuickWriterResult] = React.useState<QuickWriterTestResult | null>(null);
  const [quickWriterError, setQuickWriterError] = React.useState("");

  const handleRunQuickWriterTest = async (candidateIndex = 0) => {
    setQuickWriterLoading(true);
    setQuickWriterError("");
    const res = await runQuickWriterTest({ candidateIndex });
    setQuickWriterLoading(false);
    if (!res.ok || !res.data) {
      setQuickWriterError(res.error || "اجرای تست سریع نویسنده با خطا مواجه شد.");
      return;
    }
    setQuickWriterResult(res.data);
  };

  const loadData = React.useCallback(async () => {
    setLoading(true);
    const [provRes, catRes, modRes, routeRes] = await Promise.all([
      autoApi("/providers"),
      autoApi("/providers/catalog"),
      autoApi("/models"),
      autoApi("/routes"),
    ]);
    if (provRes.ok) {
      setProviders(provRes.data?.providers || []);
      setWorkersAiRuntime(provRes.data?.workersAiRuntime || null);
    }
    if (catRes.ok) {
      setCatalog(catRes.data?.catalog || []);
      setOnboardingSteps(catRes.data?.onboardingSteps || []);
    }
    if (modRes.ok) setModels(modRes.data?.models || []);
    if (routeRes.ok) {
      setRoutes(routeRes.data?.routes || []);
      setTaskTypes(routeRes.data?.taskTypes || Object.keys(TASK_TYPE_LABELS));
    }
    setLoading(false);
  }, []);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  React.useEffect(() => {
    if (settings?.dentalfy_base_url) {
      setDentalfyBaseUrlInput(settings.dentalfy_base_url);
    }
  }, [settings]);

  React.useEffect(() => {
    const taskRoutes = routes
      .filter((r) => r.task_type === selectedTask)
      .sort((a, b) => Number(a.priority_order) - Number(b.priority_order))
      .map((r) => ({
        providerId: r.provider_id,
        modelId: r.model_id,
        isEnabled: Boolean(r.is_enabled),
        maxRetries: Number(r.max_retries || 2),
        timeoutMs: Number(r.timeout_ms || 45000),
      }));
    setDraftChain(taskRoutes);
  }, [routes, selectedTask]);

  const handlePrefillCatalog = (item: any) => {
    setFormSlug(item.slug || "");
    setFormName(item.name || "");
    setFormProtocol(item.protocol || "openai_compatible");
    setFormBaseUrl(item.baseUrl || "");
    setFormBillingTier(item.billingTier || "free_tier");
    setFormApiKey("");
    setShowAddForm(true);
  };

  const handleAddProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyId("create-provider");
    const res = await autoApi("/providers", {
      method: "POST",
      body: {
        slug: formSlug || undefined,
        name: formName,
        protocol: formProtocol,
        baseUrl: formBaseUrl,
        billingTier: formBillingTier,
        apiKey: formApiKey,
      },
    });
    setBusyId("");
    if (res.ok) {
      showToast(
        formProtocol === "cloudflare_ai"
          ? `ارائه‌دهنده ${formName} (Cloudflare Workers AI) ثبت شد.`
          : `ارائه‌دهنده ${formName} با رمزنگاری AES-256-GCM ذخیره شد.`,
        "success"
      );
      const newProviderId = res.data?.id as string | undefined;
      setShowAddForm(false);
      setFormApiKey("");
      if (newProviderId) {
        await autoApi(`/providers/${encodeURIComponent(newProviderId)}/models/refresh`, { method: "POST", body: {} }).catch(() => null);
      }
      await loadData();
      await onRefreshOverview();
    } else if (res.data?.code === "PROVIDER_ALREADY_CONNECTED" && res.data?.existingProviderId) {
      showToast(
        res.error || "این ارائه‌دهنده قبلاً متصل شده است؛ کلید جدید را به استخر کلیدهای آن اضافه کنید.",
        "info"
      );
      setShowAddForm(false);
      setExpandedKeyPoolProviderId(res.data.existingProviderId);
      setNewPoolKeyProviderId(res.data.existingProviderId);
      setNewPoolKeyValue(formApiKey);
      setNewPoolKeyLabel("");
    } else {
      showToast(res.error || "خطا در ثبت ارائه‌دهنده", "error");
    }
  };

  const handleTestProvider = async (p: any) => {
    setBusyId(`test-${p.id}`);
    const res = await autoApi(`/providers/${encodeURIComponent(p.id)}/test`, { method: "POST", body: {} });
    if (Number(p.modelsCount || 0) === 0 && res.data?.category !== "auth_invalid") {
      await autoApi(`/providers/${encodeURIComponent(p.id)}/models/refresh`, { method: "POST", body: {} }).catch(() => null);
    }
    setBusyId("");
    showToast(res.data?.message || res.error || "تست انجام شد", res.ok && res.data?.ok ? "success" : "error");
    await loadData();
    await onRefreshOverview();
  };

  const handleRefreshModels = async (p: any) => {
    setBusyId(`refresh-${p.id}`);
    const res = await autoApi(`/providers/${encodeURIComponent(p.id)}/models/refresh`, { method: "POST", body: {} });
    setBusyId("");
    if (res.ok) {
      showToast(`${res.data?.count || 0} مدل از ${p.name} کشف و ذخیره شد.`, "success");
      await loadData();
    } else {
      showToast(res.error || "خطا در کشف مدل‌ها", "error");
    }
  };

  const handleToggleProvider = async (p: any) => {
    const res = await autoApi(`/providers/${encodeURIComponent(p.id)}`, {
      method: "PUT",
      body: { isEnabled: !Boolean(p.isEnabled) },
    });
    if (res.ok) {
      await loadData();
      await onRefreshOverview();
    }
  };

  const handleDeleteProvider = async (p: any) => {
    const res = await autoApi(`/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
    if (res.ok) {
      showToast(`ارائه‌دهنده ${p.name} حذف شد.`, "info");
      await loadData();
      await onRefreshOverview();
    }
  };

  const handleRotateKey = async (id: string) => {
    if (!rotateKeyInput.trim()) return;
    setBusyId(`rot-${id}`);
    const res = await autoApi(`/providers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: { apiKey: rotateKeyInput.trim() },
    });
    setBusyId("");
    if (res.ok) {
      showToast("کلید API با موفقیت بروزرسانی و رمزنگاری شد.", "success");
      setRotateTargetId("");
      setRotateKeyInput("");
      await loadData();
    } else {
      showToast(res.error || "خطا در تغییر کلید", "error");
    }
  };

  const handleResetHealth = async (id: string) => {
    await autoApi(`/providers/${encodeURIComponent(id)}/health/reset`, { method: "POST" });
    showToast("وضعیت سلامت و دوره انتظار بازنشانی شد.", "success");
    await loadData();
  };

  const handleAddPoolKey = async (provider: any, e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const rawKey = (newPoolKeyProviderId === provider.id ? newPoolKeyValue : "").trim();
    if (!rawKey) {
      showToast("لطفاً کلید API جدید را وارد کنید.", "error");
      return;
    }
    setBusyId(`add-key-${provider.id}`);
    const res = await autoApi(`/providers/${encodeURIComponent(provider.id)}/keys`, {
      method: "POST",
      body: {
        apiKey: rawKey,
        label: (newPoolKeyProviderId === provider.id ? newPoolKeyLabel : "").trim() || undefined,
      },
    });
    setBusyId("");
    if (res.ok) {
      showToast(`کلید جدید (${res.data?.key?.keyMask || "ثبت‌شده"}) به استخر ${provider.name} اضافه شد.`, "success");
      setNewPoolKeyValue("");
      setNewPoolKeyLabel("");
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در افزودن کلید جدید", "error");
    }
  };

  const handleTestPoolKey = async (providerId: string, keyItem: ProviderApiKeyItem) => {
    setBusyId(`test-key-${keyItem.id}`);
    const res = await autoApi(
      `/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyItem.id)}/test`,
      { method: "POST", body: {} }
    );
    setBusyId("");
    showToast(
      res.data?.message || res.error || (res.ok ? "کلید سالم و فعال است." : "خطا در تست کلید"),
      res.ok && res.data?.ok ? "success" : "error"
    );
    await loadData();
    await onRefreshOverview();
  };

  const handleResetPoolKey = async (providerId: string, keyItem: ProviderApiKeyItem) => {
    setBusyId(`reset-key-${keyItem.id}`);
    const res = await autoApi(
      `/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyItem.id)}/reset`,
      { method: "POST", body: {} }
    );
    setBusyId("");
    if (res.ok) {
      showToast(`دوره انتظار کلید «${keyItem.label || keyItem.keyMask}» بازنشانی شد.`, "success");
      await loadData();
    } else {
      showToast(res.error || "خطا در بازنشانی کلید", "error");
    }
  };

  const handleTogglePoolKey = async (providerId: string, keyItem: ProviderApiKeyItem) => {
    setBusyId(`toggle-key-${keyItem.id}`);
    const res = await autoApi(
      `/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyItem.id)}`,
      {
        method: "PUT",
        body: { isEnabled: !keyItem.isEnabled },
      }
    );
    setBusyId("");
    if (res.ok) {
      showToast(
        !keyItem.isEnabled
          ? `کلید «${keyItem.label || keyItem.keyMask}» فعال شد.`
          : `کلید «${keyItem.label || keyItem.keyMask}» غیرفعال شد.`,
        "info"
      );
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در تغییر وضعیت کلید", "error");
    }
  };

  const handleMovePoolKey = async (
    providerId: string,
    keys: ProviderApiKeyItem[],
    idx: number,
    dir: -1 | 1
  ) => {
    const targetIdx = idx + dir;
    if (targetIdx < 0 || targetIdx >= keys.length) return;
    const current = keys[idx];
    const neighbor = keys[targetIdx];
    const currentPrio = current.priorityOrder;
    const neighborPrio = neighbor.priorityOrder === currentPrio ? currentPrio + dir : neighbor.priorityOrder;
    setBusyId(`move-key-${current.id}`);
    await Promise.all([
      autoApi(`/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(current.id)}`, {
        method: "PUT",
        body: { priorityOrder: Math.max(1, neighborPrio) },
      }),
      autoApi(`/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(neighbor.id)}`, {
        method: "PUT",
        body: { priorityOrder: Math.max(1, currentPrio) },
      }),
    ]);
    setBusyId("");
    await loadData();
  };

  const handleDeletePoolKey = async (providerId: string, keyItem: ProviderApiKeyItem) => {
    setBusyId(`del-key-${keyItem.id}`);
    const res = await autoApi(
      `/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyItem.id)}`,
      { method: "DELETE" }
    );
    setBusyId("");
    if (res.ok) {
      showToast(`کلید «${keyItem.label || keyItem.keyMask}» حذف شد.`, "info");
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در حذف کلید", "error");
    }
  };

  const renderProviderKeyPoolPanel = (p: any) => {
    const keys: ProviderApiKeyItem[] = Array.isArray(p.apiKeys) ? p.apiKeys : [];
    const isThisFormActive = newPoolKeyProviderId === p.id;
    return (
      <div className="mt-3 pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-extrabold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
            <Key className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
            <span>استخر کلیدهای API و چرخش خودکار ({p.name})</span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            کلیدها به ترتیب اولویت مصرف می‌شوند؛ در صورت اتمام سهمیه (429 / Quota) یا خطای کلید، سیستم خودکار سراغ کلید بعدی می‌رود.
          </p>
        </div>

        {keys.length === 0 ? (
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            هنوز کلید فعالی برای این ارائه‌دهنده ثبت نشده است. از فرم زیر یک کلید اضافه کنید.
          </p>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            {keys.map((k, idx) => {
              const statusMeta = KEY_HEALTH_STATUS_META[k.healthStatus] || KEY_HEALTH_STATUS_META.unknown;
              const toneClass =
                statusMeta.tone === "emerald"
                  ? "text-emerald-700 dark:text-emerald-400"
                  : statusMeta.tone === "amber"
                  ? "text-amber-700 dark:text-amber-400"
                  : statusMeta.tone === "rose"
                  ? "text-rose-600 dark:text-rose-400"
                  : "text-slate-600 dark:text-slate-300";
              return (
                <div
                  key={k.id}
                  className={`px-3 py-2.5 flex flex-col lg:flex-row lg:items-center justify-between gap-2 text-xs ${
                    !k.isEnabled ? "opacity-60 bg-slate-50/70 dark:bg-slate-800/30" : ""
                  }`}
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                        #{(idx + 1).toLocaleString("fa-IR")}
                      </span>
                      <span className="font-black text-slate-900 dark:text-white">
                        {k.label || `کلید ${idx + 1}`}
                      </span>
                      <span dir="ltr" className="font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        {k.keyMask || "—"}
                      </span>
                      <span className={`inline-flex items-center gap-1 text-[11px] font-bold ${toneClass}`}>
                        {statusMeta.tone === "emerald" ? (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        ) : statusMeta.tone === "amber" ? (
                          <Clock className="w-3.5 h-3.5" />
                        ) : statusMeta.tone === "rose" ? (
                          <AlertTriangle className="w-3.5 h-3.5" />
                        ) : (
                          <Key className="w-3.5 h-3.5" />
                        )}
                        {statusMeta.label}
                      </span>
                      {!k.isEnabled && (
                        <span className="text-[11px] font-bold text-slate-500">(غیرفعال)</span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums flex flex-wrap gap-x-3 gap-y-0.5">
                      <span>موفق: {k.successCount.toLocaleString("fa-IR")}</span>
                      <span>خطا: {k.failureCount.toLocaleString("fa-IR")}</span>
                      {k.cooldownUntil && (
                        <span className="text-amber-700 dark:text-amber-400">
                          انتظار تا: <span dir="ltr" className="font-mono">{k.cooldownUntil}</span>
                        </span>
                      )}
                      {k.lastErrorMessage && (
                        <span className="text-rose-600 dark:text-rose-400 truncate max-w-md">
                          {k.lastErrorMessage}
                        </span>
                      )}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {keys.length > 1 && (
                      <>
                        <button
                          type="button"
                          disabled={idx === 0 || busyId === `move-key-${k.id}`}
                          onClick={() => handleMovePoolKey(p.id, keys, idx, -1)}
                          aria-label={`افزایش اولویت ${k.label || k.keyMask}`}
                          className="p-1.5 border border-slate-200 dark:border-slate-700 rounded-lg disabled:opacity-35 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === keys.length - 1 || busyId === `move-key-${k.id}`}
                          onClick={() => handleMovePoolKey(p.id, keys, idx, 1)}
                          aria-label={`کاهش اولویت ${k.label || k.keyMask}`}
                          className="p-1.5 border border-slate-200 dark:border-slate-700 rounded-lg disabled:opacity-35 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={busyId === `test-key-${k.id}`}
                      onClick={() => handleTestPoolKey(p.id, k)}
                      className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap"
                    >
                      {busyId === `test-key-${k.id}` ? "در حال تست..." : "تست کلید"}
                    </button>
                    {(k.cooldownUntil || (k.healthStatus !== "healthy" && k.healthStatus !== "unknown")) && (
                      <button
                        type="button"
                        disabled={busyId === `reset-key-${k.id}`}
                        onClick={() => handleResetPoolKey(p.id, k)}
                        className="px-2.5 py-1 border border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap"
                      >
                        رفع انتظار
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyId === `toggle-key-${k.id}`}
                      onClick={() => handleTogglePoolKey(p.id, k)}
                      className="px-2.5 py-1 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap"
                    >
                      {k.isEnabled ? "غیرفعال" : "فعال"}
                    </button>
                    <button
                      type="button"
                      disabled={busyId === `del-key-${k.id}`}
                      onClick={() => handleDeletePoolKey(p.id, k)}
                      aria-label={`حذف کلید ${k.label || k.keyMask}`}
                      className="p-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <form
          onSubmit={(e) => handleAddPoolKey(p, e)}
          className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end pt-1"
        >
          <div className="sm:col-span-3 space-y-1">
            <label htmlFor={`pool-label-${p.id}`} className="text-[11px] font-bold text-slate-600 dark:text-slate-300 block">
              عنوان حساب / اکانت
            </label>
            <input
              id={`pool-label-${p.id}`}
              type="text"
              value={isThisFormActive ? newPoolKeyLabel : ""}
              onFocus={() => {
                if (newPoolKeyProviderId !== p.id) {
                  setNewPoolKeyProviderId(p.id);
                  setNewPoolKeyValue("");
                  setNewPoolKeyLabel("");
                }
              }}
              onChange={(e) => {
                setNewPoolKeyProviderId(p.id);
                setNewPoolKeyLabel(e.target.value);
              }}
              placeholder="مثلاً اکانت جمینای ۲"
              className="w-full px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs"
            />
          </div>
          <div className="sm:col-span-6 space-y-1">
            <label htmlFor={`pool-key-${p.id}`} className="text-[11px] font-bold text-slate-600 dark:text-slate-300 block">
              کلید API حساب جدید ({p.name})
            </label>
            <input
              id={`pool-key-${p.id}`}
              type="password"
              dir="ltr"
              value={isThisFormActive ? newPoolKeyValue : ""}
              onFocus={() => {
                if (newPoolKeyProviderId !== p.id) {
                  setNewPoolKeyProviderId(p.id);
                  setNewPoolKeyValue("");
                  setNewPoolKeyLabel("");
                }
              }}
              onChange={(e) => {
                setNewPoolKeyProviderId(p.id);
                setNewPoolKeyValue(e.target.value);
              }}
              placeholder="AIza... / gsk_... / sk-..."
              className="w-full px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-mono"
            />
          </div>
          <div className="sm:col-span-3">
            <button
              type="submit"
              disabled={busyId === `add-key-${p.id}` || !isThisFormActive || !newPoolKeyValue.trim()}
              className="w-full px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white rounded-lg text-xs font-bold flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              {busyId === `add-key-${p.id}` ? "در حال ثبت..." : "افزودن کلید جدید"}
            </button>
          </div>
        </form>
      </div>
    );
  };

  const handleSaveDentalfyToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyId("save-dfy-token");
    const res = await autoApi("/settings", {
      method: "PUT",
      body: {
        dentalfyBaseUrl: dentalfyBaseUrlInput.trim(),
        dentalfyAutomationToken: dentalfyTokenInput.trim() || undefined,
      },
    });
    setBusyId("");
    if (res.ok) {
      setDentalfyTokenInput("");
      showToast("تنظیمات اتصال و توکن دنتالفای با موفقیت ذخیره شد.", "success");
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در ذخیره توکن دنتالفای", "error");
    }
  };

  const handleClearDentalfyToken = async () => {
    setBusyId("clear-dfy-token");
    const res = await autoApi("/settings", {
      method: "PUT",
      body: { clearDentalfyToken: true },
    });
    setBusyId("");
    if (res.ok) {
      showToast("توکن ذخیره‌شده در دیتابیس D1 حذف شد.", "info");
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در حذف توکن", "error");
    }
  };

  const handleVerifyDentalfy = async () => {
    setBusyId("verify-dfy");
    const res = await autoApi("/dentalfy/verify", { method: "POST", body: {} });
    setBusyId("");
    if (res.ok) {
      setVerifyReport(res.data?.report || null);
      showToast(
        res.data?.report?.reachable
          ? "ارتباط با API وب‌سایت dentalfy.ir برقرار است."
          : "سرور dentalfy.ir در دسترس نیست یا پاسخ نداد.",
        res.data?.report?.reachable ? "success" : "error"
      );
    } else {
      showToast(res.error || "خطا در تست اتصال دنتالفای", "error");
    }
  };

  const filteredModels = models.filter((m) => {
    if (!showArchivedModels && Boolean(m.isArchived)) return false;
    if (modelProviderFilter !== "all" && m.provider_id !== modelProviderFilter) return false;
    if (modelFreeOnly && !m.is_free_tier) return false;
    if (modelCapFilter === "json" && !m.supports_json) return false;
    if (modelCapFilter === "reasoning" && !m.supports_reasoning) return false;
    if (modelCapFilter === "vision" && !m.supports_vision) return false;
    if (modelCapFilter === "embeddings" && !m.supports_embeddings) return false;
    if (modelSearch.trim()) {
      const q = modelSearch.trim().toLowerCase();
      return (
        String(m.model_id || "").toLowerCase().includes(q) ||
        String(m.display_name || "").toLowerCase().includes(q) ||
        String(m.providerName || "").toLowerCase().includes(q)
      );
    }
    return true;
  });

  const handleDiscoverAllProviders = async () => {
    setBusyId("discover-all");
    const res = await autoApi("/ai/discover-all", { method: "POST", body: {} });
    setBusyId("");
    if (res.ok) {
      showToast(
        `کشف مدل‌های همه ارائه‌دهندگان انجام شد: ${res.data?.succeededProviders || 0}/${res.data?.totalProviders || 0} موفق · ${res.data?.totalModelsDiscovered || 0} مدل`,
        "success"
      );
      await loadData();
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در کشف همگانی مدل‌ها", "error");
    }
  };

  const handleOpenDiagnostics = async (modelId: string) => {
    setBusyId(`diag-${modelId}`);
    const res = await autoApi(`/models/${encodeURIComponent(modelId)}/diagnostics`);
    setBusyId("");
    if (res.ok) {
      setModelDiagnostics(res.data);
    } else {
      showToast(res.error || "خطا در دریافت گزارش تشخیصی مدل", "error");
    }
  };

  const handleAddToChain = () => {
    if (!addModelComposite) return;
    const [providerId, ...rest] = addModelComposite.split("::");
    const modelId = rest.join("::");
    if (!providerId || !modelId) return;
    if (draftChain.some((c) => c.providerId === providerId && c.modelId === modelId)) {
      showToast("این مدل هم‌اکنون در زنجیره اولویت وجود دارد.", "info");
      return;
    }
    setDraftChain((prev) => [
      ...prev,
      { providerId, modelId, isEnabled: true, maxRetries: 2, timeoutMs: 45000 },
    ]);
    setAddModelComposite("");
  };

  const handleMoveChain = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= draftChain.length) return;
    setDraftChain((prev) => {
      const next = [...prev];
      const temp = next[idx];
      next[idx] = next[target];
      next[target] = temp;
      return next;
    });
  };

  const handleSaveChain = async () => {
    setBusyId("save-chain");
    const res = await autoApi(`/routes/${encodeURIComponent(selectedTask)}`, {
      method: "PUT",
      body: { chain: draftChain },
    });
    setBusyId("");
    if (res.ok) {
      showToast(`زنجیره اولویت برای «${TASK_TYPE_LABELS[selectedTask]?.label || selectedTask}» ذخیره شد.`, "success");
      await loadData();
    } else {
      showToast(res.error || "خطا در ذخیره اولویت", "error");
    }
  };

  const handleToggleCostPolicy = async (patch: Record<string, unknown>) => {
    const res = await autoApi("/settings", { method: "PUT", body: patch });
    if (res.ok) {
      showToast("سیاست مصرف و مدل‌های رایگان بروزرسانی شد.", "success");
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در ذخیره تنظیمات هزینه", "error");
    }
  };

  // =========================================================================
  // SECTION 2: AI PROVIDER MANAGEMENT
  // =========================================================================
  if (mode === "providers") {
    return (
      <div className="space-y-6">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <Layers className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              مدیریت ارائه‌دهندگان هوش مصنوعی (Multi-Provider AI)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              اتصال مستقیم از Cloudflare Worker به ارائه‌دهندگان معتبر با محافظ SSRF و رمزنگاری AES-256-GCM کلیدها در D1.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busyId === "discover-all"}
              onClick={handleDiscoverAllProviders}
              className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${busyId === "discover-all" ? "animate-spin" : ""}`} />
              {busyId === "discover-all" ? "در حال کشف همه..." : "کشف همه مدل‌ها"}
            </button>
            {onNavigateTab && (
              <button
                type="button"
                onClick={() => onNavigateTab("model_audit")}
                className="px-3.5 py-2 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <ScanSearch className="w-4 h-4" />
                ممیزی جامع مدل‌ها
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowGuide((v) => !v)}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <HelpCircle className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              راهنمای ۱۰ مرحله‌ای کلید API
            </button>
            <button
              type="button"
              onClick={() => {
                setFormSlug("");
                setFormName("");
                setFormProtocol("openai_compatible");
                setFormBaseUrl("https://");
                setFormBillingTier("unknown");
                setFormApiKey("");
                setShowAddForm((v) => !v);
              }}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              افزودن ارائه‌دهنده سفارشی HTTPS
            </button>
          </div>
        </div>

        {/* Explicit Encryption Key Warning Banner (Admin-Only, Never Auto-Generates or Mutates Keys) */}
        {settings && settings.encryptionKeyConfigured === false && (
          <div className="rounded-2xl p-4 border bg-rose-50/80 border-rose-200 text-rose-900 dark:bg-rose-950/30 dark:border-rose-800/70 dark:text-rose-200 flex items-start gap-3 text-xs">
            <ShieldAlert className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-extrabold">
                متغیر امنیتی ENCRYPTION_MASTER_KEY (&ge; 16 کاراکتر) روی Cloudflare Worker تنظیم نشده است
              </p>
              <p className="text-[11px] opacity-90 leading-relaxed">
                ذخیره کلیدهای جدید یا رمزگشایی کلیدهای موجود تا زمان بازگردانی مقدار اصلی{" "}
                <code dir="ltr" className="font-mono">ENCRYPTION_MASTER_KEY</code> در Cloudflare Worker Secrets مسدود است. لطفاً کلید اصلی قبلی را بازگردانی کنید و رکوردهای D1 را پاک یا بازنویسی نکنید.
              </p>
            </div>
          </div>
        )}

        {/* Cloudflare Workers AI Runtime Status */}
        {workersAiRuntime &&
          (workersAiRuntime.bindingConfigured ||
            workersAiRuntime.restSecretConfigured ||
            providers.some((p) => p.protocol === "cloudflare_ai" || p.healthStatus === "configuration_missing")) && (
            <div
              className={`rounded-2xl p-4 border flex items-start gap-3 text-xs ${
                workersAiRuntime.bindingConfigured || workersAiRuntime.restSecretConfigured
                  ? "bg-emerald-50/70 border-emerald-200 text-emerald-900 dark:bg-emerald-950/30 dark:border-emerald-800/70 dark:text-emerald-200"
                  : "bg-amber-50/80 border-amber-200 text-amber-900 dark:bg-amber-950/30 dark:border-amber-800/70 dark:text-amber-200"
              }`}
            >
              {workersAiRuntime.bindingConfigured || workersAiRuntime.restSecretConfigured ? (
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              )}
              <div className="space-y-1">
                <p className="font-extrabold">
                  {workersAiRuntime.bindingConfigured
                    ? "اتصال Cloudflare Workers AI از طریق Binding (env.AI) فعال است"
                    : workersAiRuntime.restSecretConfigured
                    ? "Cloudflare Workers AI از طریق متغیرهای محیطی Worker پیکربندی شده است"
                    : "Cloudflare Workers AI پیکربندی نشده است — سایر ارائه‌دهندگان به‌طور عادی به کار خود ادامه می‌دهند"}
                </p>
                <p className="text-[11px] opacity-90 leading-relaxed">
                  {workersAiRuntime.bindingConfigured
                    ? "احراز هویت Workers AI مستقیماً از طریق env.AI انجام می‌شود و نیازی به وارد کردن توکن در داشبورد نیست."
                    : workersAiRuntime.restSecretConfigured
                    ? "اعتبارنامه REST از متغیرهای امنیتی Worker خوانده می‌شود و در داشبورد نمایش داده نمی‌شود."
                    : "Cloudflare Workers AI is not configured. Other AI providers can continue operating. در صورت استفاده از Binding استاندارد Cloudflare ([ai] binding = \"AI\") نیازی به ثبت توکن دستی در داشبورد نیست."}
                </p>
              </div>
            </div>
          )}

        {showGuide && (
          <div className="bg-slate-900 text-slate-100 rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-indigo-400" />
                راهنمای گام‌به‌گام دریافت و اتصال امن کلید API
              </h3>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="text-xs text-slate-400 hover:text-white cursor-pointer"
              >
                بستن
              </button>
            </div>
            <ol className="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs text-slate-300 list-decimal list-inside">
              {onboardingSteps.map((step, idx) => (
                <li key={idx} className="leading-relaxed">
                  {step}
                </li>
              ))}
            </ol>
          </div>
        )}

        {showAddForm && (
          <form
            onSubmit={handleAddProvider}
            className="bg-white dark:bg-slate-900 border border-indigo-300 dark:border-indigo-800 rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black">افزودن / اتصال ارائه‌دهنده جدید</h3>
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="text-xs text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                انصراف
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <div className="space-y-1">
                <label htmlFor="prov-name" className="text-[11px] font-bold text-slate-600 dark:text-slate-300 block">
                  نام ارائه‌دهنده
                </label>
                <input
                  id="prov-name"
                  type="text"
                  required
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="مثلاً Google Gemini یا Groq"
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="prov-protocol" className="text-[11px] font-bold text-slate-600 dark:text-slate-300 block">
                  پروتکل ارتباطی
                </label>
                <select
                  id="prov-protocol"
                  value={formProtocol}
                  onChange={(e) => setFormProtocol(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                >
                  <option value="gemini">Google Gemini Native API</option>
                  <option value="openai_compatible">OpenAI-Compatible (Chat Completions + /models)</option>
                  <option value="anthropic_messages">Anthropic Messages API</option>
                  <option value="cloudflare_ai">Cloudflare Workers AI Binding</option>
                </select>
              </div>

              <div className="space-y-1">
                <label htmlFor="prov-tier" className="text-[11px] font-bold text-slate-600 dark:text-slate-300 block">
                  سطح صورتحساب
                </label>
                <select
                  id="prov-tier"
                  value={formBillingTier}
                  onChange={(e) => setFormBillingTier(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                >
                  <option value="free_tier">دارای پلن رایگان (Free Tier)</option>
                  <option value="free_trial">اعتبار آزمایشی محدود (Free Trial)</option>
                  <option value="pay_as_you_go">پولی (Pay-As-You-Go)</option>
                  <option value="self_hosted">میزبانی اختصاصی / Worker Binding</option>
                  <option value="unknown">نامشخص</option>
                </select>
              </div>

              <div className="sm:col-span-2 space-y-1">
                <label htmlFor="prov-url" className="text-[11px] font-bold text-slate-600 dark:text-slate-300 block">
                  آدرس پایه HTTPS (فقط HTTPS عمومی مجاز است)
                </label>
                <input
                  id="prov-url"
                  type="url"
                  dir="ltr"
                  required
                  value={formBaseUrl}
                  onChange={(e) => setFormBaseUrl(e.target.value)}
                  placeholder="https://api.groq.com/openai/v1"
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
                />
              </div>

              {formProtocol === "cloudflare_ai" ? (
                <div className="space-y-1">
                  <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300 block">
                    روش احراز هویت Cloudflare Workers AI
                  </span>
                  <div className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-[11px] text-slate-600 dark:text-slate-300">
                    {workersAiRuntime?.bindingConfigured
                      ? "اتصال مستقیم با env.AI Binding فعال است (بدون نیاز به ورود توکن)."
                      : "احراز هویت از طریق Cloudflare Worker Binding (env.AI) انجام می‌شود و نیازی به وارد کردن توکن در داشبورد نیست."}
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <label htmlFor="prov-key" className="text-[11px] font-bold text-slate-600 dark:text-slate-300 block">
                    کلید API (الزامی)
                  </label>
                  <input
                    id="prov-key"
                    type="password"
                    dir="ltr"
                    required
                    value={formApiKey}
                    onChange={(e) => setFormApiKey(e.target.value)}
                    placeholder="AIza... / gsk_... / sk-..."
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
                  />
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="submit"
                disabled={busyId === "create-provider"}
                className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {busyId === "create-provider" ? "در حال رمزنگاری و ذخیره..." : "ذخیره امن ارائه‌دهنده"}
              </button>
            </div>
          </form>
        )}

        {/* Connected Providers List */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-black">ارائه‌دهندگان متصل ({providers.length.toLocaleString("fa-IR")})</h3>
            {loading && <span className="text-xs text-slate-400">در حال بارگذاری...</span>}
          </div>

          {providers.length === 0 ? (
            <EmptyState
              icon={Layers}
              title="هنوز ارائه‌دهنده‌ای متصل نشده است"
              description="از دایرکتوری رسمی زیر یک ارائه‌دهنده را انتخاب کنید یا آدرس HTTPS سفارشی بیفزایید."
            />
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {providers.map((p) => (
                <div key={p.id} className="py-4 first:pt-1 last:pb-1">
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-black text-slate-900 dark:text-white">{p.name}</span>
                        <span
                          className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                            p.healthStatus === "healthy"
                              ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                              : p.healthStatus === "rate_limited" ||
                                p.healthStatus === "cooldown" ||
                                p.healthStatus === "configuration_missing"
                              ? "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                              : p.healthStatus === "unavailable" || p.healthStatus === "quota_exhausted" || p.healthStatus === "auth_failed"
                              ? "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                              : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                          }`}
                        >
                          {HEALTH_STATUS_META[p.healthStatus]?.label || p.healthStatus}
                        </span>
                        {!p.isEnabled && (
                          <span className="px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-[11px] font-bold">
                            غیرفعال
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        <span dir="ltr" className="font-mono">{p.baseUrl}</span>
                        {" · "}
                        <span>پروتکل: {p.protocol}</span>
                        {" · "}
                        <span dir="ltr" className="font-mono">
                          {p.protocol === "cloudflare_ai"
                            ? p.authMethod === "binding"
                              ? "Workers AI Binding (env.AI)"
                              : p.authMethod === "rest"
                              ? p.keyMask || "Workers AI REST Secret"
                              : "Workers AI (پیکربندی‌نشده)"
                            : `کلید اصلی: ${p.keyMask || "—"}`}
                        </span>
                        {p.protocol !== "cloudflare_ai" && (
                          <>
                            {" · "}
                            <span className="tabular-nums font-bold text-indigo-700 dark:text-indigo-300">
                              استخر کلیدها: {(p.readyApiKeysCount ?? (p.keyMask ? 1 : 0)).toLocaleString("fa-IR")} آماده از{" "}
                              {(p.apiKeysCount ?? (p.keyMask ? 1 : 0)).toLocaleString("fa-IR")}
                            </span>
                          </>
                        )}
                        {" · "}
                        <span className="tabular-nums">
                          مدل‌ها: {p.enabledModels || 0}/{p.totalModels || 0}
                          {typeof p.compatibleModels === "number" ? ` (متنی سازگار: ${p.compatibleModels})` : ""}
                        </span>
                      </p>
                      {(p.lastSuccessAt || p.lastCheckedAt || p.cooldownUntil) && (
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap gap-x-3 gap-y-0.5">
                          {p.lastSuccessAt && (
                            <span>
                              آخرین موفقیت:{" "}
                              <span dir="ltr" className="font-mono">
                                {p.lastSuccessAt}
                                {p.lastSuccessModelId ? ` (${p.lastSuccessModelId})` : ""}
                              </span>
                            </span>
                          )}
                          {p.lastCheckedAt && (
                            <span>
                              آخرین بررسی: <span dir="ltr" className="font-mono">{p.lastCheckedAt}</span>
                            </span>
                          )}
                          {p.cooldownUntil && (
                            <span className="text-amber-700 dark:text-amber-400">
                              پایان انتظار: <span dir="ltr" className="font-mono">{p.cooldownUntil}</span>
                            </span>
                          )}
                        </p>
                      )}
                      {p.lastErrorMessage && (
                        <p
                          className={`text-[11px] ${
                            p.healthStatus === "configuration_missing"
                              ? "text-amber-700 dark:text-amber-400"
                              : "text-rose-600 dark:text-rose-400"
                          }`}
                        >
                          {p.healthStatus === "configuration_missing" ? "وضعیت: " : "آخرین خطا: "}
                          {p.lastErrorMessage}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={busyId === `test-${p.id}`}
                        onClick={() => handleTestProvider(p)}
                        className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                      >
                        {busyId === `test-${p.id}` ? "در حال تست..." : "تست اتصال"}
                      </button>
                      <button
                        type="button"
                        disabled={busyId === `refresh-${p.id}`}
                        onClick={() => handleRefreshModels(p)}
                        className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${busyId === `refresh-${p.id}` ? "animate-spin" : ""}`} />
                        کشف مدل‌ها
                      </button>
                      {p.protocol !== "cloudflare_ai" && (
                        <button
                          type="button"
                          onClick={() => {
                            const nextOpen = expandedKeyPoolProviderId === p.id ? "" : p.id;
                            setExpandedKeyPoolProviderId(nextOpen);
                            if (nextOpen) {
                              setNewPoolKeyProviderId(p.id);
                            }
                          }}
                          className="px-2.5 py-1.5 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0 tabular-nums"
                        >
                          <Key className="w-3.5 h-3.5 inline ml-1" />
                          استخر کلیدها ({(p.apiKeysCount ?? (p.keyMask ? 1 : 0)).toLocaleString("fa-IR")})
                        </button>
                      )}
                      {p.protocol !== "cloudflare_ai" && (
                        <button
                          type="button"
                          onClick={() => {
                            setRotateTargetId(rotateTargetId === p.id ? "" : p.id);
                            setRotateKeyInput("");
                          }}
                          className="px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                        >
                          جایگزینی سریع کلید
                        </button>
                      )}
                      {p.healthStatus !== "healthy" && p.healthStatus !== "unknown" && (
                        <button
                          type="button"
                          onClick={() => handleResetHealth(p.id)}
                          className="px-2.5 py-1.5 border border-amber-200 text-amber-700 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                        >
                          <RotateCcw className="w-3.5 h-3.5 inline ml-1" />
                          رفع دوره انتظار
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleToggleProvider(p)}
                        className="px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                      >
                        {p.isEnabled ? "غیرفعال‌سازی" : "فعال‌سازی"}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteProvider(p)}
                        aria-label={`حذف ارائه‌دهنده ${p.name}`}
                        className="p-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {rotateTargetId === p.id && (
                    <div className="mt-2 flex items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                      <input
                        type="password"
                        dir="ltr"
                        value={rotateKeyInput}
                        onChange={(e) => setRotateKeyInput(e.target.value)}
                        placeholder="کلید API جدید برای جایگزینی کلید اول..."
                        aria-label={`کلید جدید برای ${p.name}`}
                        className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-mono"
                      />
                      <button
                        type="button"
                        onClick={() => handleRotateKey(p.id)}
                        className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                      >
                        ذخیره
                      </button>
                    </div>
                  )}

                  {expandedKeyPoolProviderId === p.id && p.protocol !== "cloudflare_ai" && renderProviderKeyPoolPanel(p)}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Official Provider Directory */}
        <section className="space-y-3">
          <div>
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              دایرکتوری رسمی ارائه‌دهندگان معتبر هوش مصنوعی ({catalog.length.toLocaleString("fa-IR")})
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              لینک‌های رسمی دریافت کلید API، مستندات و تعرفه برای راه‌اندازی سریع.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {catalog.map((item) => (
              <div
                key={item.slug}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 flex flex-col justify-between gap-3"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <h4 className="text-xs font-black text-slate-900 dark:text-white">{item.name}</h4>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                        item.billingTier === "free_tier"
                          ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                          : item.billingTier === "free_trial"
                          ? "bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300"
                          : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                      }`}
                    >
                      {item.billingTier === "free_tier"
                        ? "Free Tier"
                        : item.billingTier === "free_trial"
                        ? "Free Trial"
                        : "Pay-As-You-Go"}
                    </span>
                  </div>
                  <p dir="ltr" className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed text-left">
                    {item.limitations}
                  </p>
                  {item.requiresPaymentWarning && (
                    <p className="text-[10px] text-amber-700 dark:text-amber-400 flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                      نیازمند ثبت کارت یا پرداخت پس از اتمام اعتبار
                    </p>
                  )}
                </div>

                <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <div className="flex flex-wrap gap-2 text-[11px]">
                    <a
                      href={item.apiKeyPageUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                    >
                      دریافت کلید <ExternalLink className="w-3 h-3" />
                    </a>
                    <span className="text-slate-300">·</span>
                    <a
                      href={item.docsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-slate-600 dark:text-slate-300 hover:underline inline-flex items-center gap-1"
                    >
                      مستندات <ExternalLink className="w-3 h-3" />
                    </a>
                    <span className="text-slate-300">·</span>
                    <a
                      href={item.pricingUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-slate-600 dark:text-slate-300 hover:underline inline-flex items-center gap-1"
                    >
                      تعرفه <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                  {(() => {
                    const existingConnected = providers.find((pr) => pr.slug === item.slug);
                    if (existingConnected && item.protocol !== "cloudflare_ai") {
                      return (
                        <button
                          type="button"
                          onClick={() => {
                            setExpandedKeyPoolProviderId(existingConnected.id);
                            setNewPoolKeyProviderId(existingConnected.id);
                            window.scrollTo({ top: 0, behavior: "smooth" });
                          }}
                          className="w-full py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 dark:bg-indigo-950/50 dark:hover:bg-indigo-900/50 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 rounded-lg text-[11px] font-bold cursor-pointer"
                        >
                          افزودن کلید حساب دیگر به {item.name} ({(existingConnected.apiKeysCount ?? 1).toLocaleString("fa-IR")} کلید)
                        </button>
                      );
                    }
                    return (
                      <button
                        type="button"
                        onClick={() => handlePrefillCatalog(item)}
                        className="w-full py-1.5 bg-slate-900 hover:bg-slate-800 dark:bg-indigo-600 dark:hover:bg-indigo-700 text-white rounded-lg text-[11px] font-bold cursor-pointer"
                      >
                        اتصال به {item.name}
                      </button>
                    );
                  })()}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    );
  }

  // =========================================================================
  // SECTION 3: MODEL SELECTION & ORDERED FALLBACK CHAINS (11 TASKS)
  // =========================================================================
  if (mode === "models") {
    return (
      <div className="space-y-6">
        {/* Cost Guardrails Header */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <GitBranch className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              انتخاب مدل و زنجیره اولویت جایگزینی خودکار (۱۱ وظیفه تخصصی)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              در خطای سهمیه (429)، اتمام توکن یا تایم‌اوت، سیستم بدون از دست رفتن Checkpoint سراغ مدل بعدی زنجیره می‌رود.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => handleToggleCostPolicy({ freeOnlyMode: !Boolean(settings?.free_only_mode) })}
              className={`px-3.5 py-2 rounded-xl text-xs font-extrabold border flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 ${
                settings?.free_only_mode
                  ? "bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300"
                  : "bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-300"
              }`}
            >
              {settings?.free_only_mode ? <ShieldCheck className="w-4 h-4" /> : <ShieldAlert className="w-4 h-4" />}
              حالت فقط رایگان: {settings?.free_only_mode ? "روشن" : "خاموش"}
            </button>

            <button
              type="button"
              onClick={() => handleToggleCostPolicy({ allowPaidFallback: !Boolean(settings?.allow_paid_fallback) })}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold border cursor-pointer whitespace-nowrap shrink-0 ${
                settings?.allow_paid_fallback
                  ? "bg-amber-50 border-amber-300 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
                  : "bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
              }`}
            >
              جایگزینی پولی (Fallback): {settings?.allow_paid_fallback ? "مجاز" : "مسدود"}
            </button>
          </div>
        </div>

        {/* Phase 6: Quick Writer Test Card */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                <Cpu className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                تست سریع نویسنده (بررسی طول واقعی خروجی مقاله)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                مدل فعال <span dir="ltr" className="font-mono">article_drafting</span> را با یک بخش ۳۵۰ کلمه‌ای بالینی به فارسی آزمایش می‌کند تا از کوتاه‌نویسی یا قطع خروجی مطمئن شوید (حداقل قابل قبول: ۲۸۰ کلمه معادل ۸۰٪).
              </p>
            </div>
            <button
              type="button"
              disabled={quickWriterLoading}
              onClick={() => void handleRunQuickWriterTest(0)}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${quickWriterLoading ? "animate-spin" : ""}`} />
              {quickWriterLoading ? "در حال تولید نمونه..." : "تست سریع نویسنده"}
            </button>
          </div>

          {quickWriterError && (
            <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200">
              {quickWriterError}
            </div>
          )}

          {quickWriterResult && (() => {
            const isShortFail = !quickWriterResult.meetsThreshold80 || Number(quickWriterResult.generatedWords || 0) < 280;
            const effectiveRatio = quickWriterResult.lengthObedienceRatio ?? quickWriterResult.lengthRatio ?? 0;
            const ratioPct = Math.round(Number(effectiveRatio) * 100);
            const glossaryPct =
              typeof quickWriterResult.glossaryAccuracy === "number"
                ? Math.round(quickWriterResult.glossaryAccuracy * 100)
                : null;
            const termErrCount = Number(quickWriterResult.terminologyErrorCount ?? 0);
            const termFlags = Array.isArray(quickWriterResult.terminologyFlags)
              ? quickWriterResult.terminologyFlags
              : [];
            return (
              <div
                className={`p-4 rounded-xl border space-y-3 text-xs ${
                  isShortFail
                    ? "bg-rose-50/80 border-rose-300 text-rose-950 dark:bg-rose-950/30 dark:border-rose-800 dark:text-rose-100"
                    : "bg-emerald-50/60 border-emerald-200 text-slate-900 dark:bg-emerald-950/20 dark:border-emerald-800 dark:text-slate-100"
                }`}
              >
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-black">
                      {isShortFail ? "طول خروجی کمتر از ۸۰٪ هدف است (رد شده)" : "خروجی استاندارد و قابل قبول"}
                    </span>
                    <span className="text-slate-400">·</span>
                    <span dir="ltr" className="font-mono font-bold">
                      {quickWriterResult.modelId}
                    </span>
                    <span className="text-[11px] opacity-80">({quickWriterResult.providerName})</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 tabular-nums text-[11px] font-bold">
                    <span>
                      نامزد {(quickWriterResult.candidateIndex + 1).toLocaleString("fa-IR")} از{" "}
                      {quickWriterResult.totalCandidates.toLocaleString("fa-IR")}
                    </span>
                    <span className="text-slate-400">·</span>
                    <span>
                      تولیدشده: {Number(quickWriterResult.generatedWords || 0).toLocaleString("fa-IR")} از{" "}
                      {Number(quickWriterResult.requestedWords || 350).toLocaleString("fa-IR")} کلمه ({ratioPct.toLocaleString("fa-IR")}٪)
                    </span>
                    {glossaryPct !== null && (
                      <>
                        <span className="text-slate-400">·</span>
                        <span className={glossaryPct >= 80 ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-300"}>
                          دقت واژگان تخصصی: {glossaryPct.toLocaleString("fa-IR")}٪
                          {termErrCount > 0 ? ` (${termErrCount.toLocaleString("fa-IR")} هشدار)` : ""}
                        </span>
                      </>
                    )}
                    <span className="text-slate-400">·</span>
                    <span>زمان: {Number(quickWriterResult.durationMs || 0).toLocaleString("fa-IR")}ms</span>
                    <span className="text-slate-400">·</span>
                    <span>
                      پایان: <code dir="ltr" className="font-mono">{quickWriterResult.finishReason || "—"}</code>
                    </span>
                  </div>
                </div>

                {termFlags.length > 0 && (
                  <div className="p-2.5 rounded-lg bg-amber-50/90 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 space-y-1 text-[11px] text-amber-900 dark:text-amber-200">
                    <p className="font-bold">هشدارهای نگارش و واژگان تخصصی دندانپزشکی ({termFlags.length.toLocaleString("fa-IR")}):</p>
                    <ul className="list-disc pr-4 space-y-0.5">
                      {termFlags.slice(0, 6).map((fl, fIdx) => (
                        <li key={fIdx}>
                          <span className="font-bold">{fl.term || fl.english || "اصطلاح"}</span>
                          {fl.issue ? ` — ${fl.issue}` : ""}
                          {fl.suggestion ? ` (پیشنهاد: ${fl.suggestion})` : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {quickWriterResult.error && (
                  <p className="text-[11px] text-rose-700 dark:text-rose-300 font-bold">
                    خطای مدل: {quickWriterResult.error}
                  </p>
                )}

                {quickWriterResult.outputText && (
                  <div className="p-3 rounded-lg bg-white/90 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700 max-h-60 overflow-y-auto text-xs leading-relaxed whitespace-pre-wrap text-slate-800 dark:text-slate-200">
                    {quickWriterResult.outputText}
                  </div>
                )}

                {isShortFail && quickWriterResult.hasNextCandidate && (
                  <div className="flex items-center justify-end">
                    <button
                      type="button"
                      disabled={quickWriterLoading}
                      onClick={() => void handleRunQuickWriterTest(quickWriterResult.candidateIndex + 1)}
                      className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
                    >
                      {quickWriterLoading ? "در حال آزمایش مدل بعدی..." : "مدل بعدی را امتحان کن"}
                    </button>
                  </div>
                )}
              </div>
            );
          })()}
        </section>

        {/* 11-Task Priority Fallback Builder */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 space-y-1">
            <p className="px-2 py-1.5 text-[11px] font-extrabold text-slate-400">وظایف ۱۱گانه هوش مصنوعی</p>
            {taskTypes.map((t) => {
              const meta = TASK_TYPE_LABELS[t];
              const count = routes.filter((r) => r.task_type === t && r.is_enabled).length;
              const active = selectedTask === t;
              return (
                <button
                  key={t}
                  type="button"
                  onClick={() => setSelectedTask(t)}
                  className={`w-full text-right px-3 py-2.5 rounded-xl text-xs flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                    active
                      ? "bg-indigo-600 text-white font-bold"
                      : "hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200"
                  }`}
                >
                  <span className="truncate">{meta?.label || t}</span>
                  <span className={`text-[11px] tabular-nums shrink-0 ${active ? "text-indigo-200" : "text-slate-400"}`}>
                    {count.toLocaleString("fa-IR")} مدل
                  </span>
                </button>
              );
            })}
          </div>

          <div className="lg:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-black">{TASK_TYPE_LABELS[selectedTask]?.label || selectedTask}</h3>
                <p className="text-[11px] text-slate-500">{TASK_TYPE_LABELS[selectedTask]?.desc}</p>
              </div>
              <button
                type="button"
                disabled={busyId === "save-chain"}
                onClick={handleSaveChain}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
              >
                {busyId === "save-chain" ? "در حال ذخیره..." : "ذخیره زنجیره اولویت"}
              </button>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <select
                aria-label="انتخاب مدل جهت افزودن به زنجیره اولویت"
                value={addModelComposite}
                onChange={(e) => setAddModelComposite(e.target.value)}
                className="flex-1 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                <option value="">انتخاب مدل کشف‌شده جهت افزودن به زنجیره...</option>
                {models
                  .filter((m) => m.is_enabled)
                  .map((m) => (
                    <option key={m.id} value={`${m.provider_id}::${m.model_id}`}>
                      {m.providerName} — {m.model_id} {m.is_free_tier ? "(رایگان)" : ""}
                    </option>
                  ))}
              </select>
              <button
                type="button"
                onClick={handleAddToChain}
                className="px-4 py-2 bg-slate-900 dark:bg-indigo-600 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
              >
                افزودن به زنجیره
              </button>
            </div>

            {draftChain.length === 0 ? (
              <div className="p-8 text-center border border-dashed border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-500">
                هنوز مدلی برای این وظیفه تنظیم نشده است. پس از کشف مدل‌ها در بخش «ارائه‌دهندگان AI»، مدل‌ها را به ترتیب اولویت اضافه کنید.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {draftChain.map((item, idx) => {
                  const prov = providers.find((p) => p.id === item.providerId);
                  return (
                    <div
                      key={`${item.providerId}-${item.modelId}`}
                      className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="w-6 h-6 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 font-black flex items-center justify-center tabular-nums shrink-0">
                          {idx + 1}
                        </span>
                        <div className="min-w-0">
                          <p className="font-mono font-bold truncate" dir="ltr">
                            {item.modelId}
                          </p>
                          <p className="text-[11px] text-slate-500">{prov?.name || item.providerId}</p>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleMoveChain(idx, -1)}
                          aria-label={`افزایش اولویت ${item.modelId}`}
                          className="p-1.5 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleMoveChain(idx, 1)}
                          aria-label={`کاهش اولویت ${item.modelId}`}
                          className="p-1.5 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDraftChain((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label={`حذف ${item.modelId} از زنجیره`}
                          className="p-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Discovered Models Explorer */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                <Cpu className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                کاوشگر مدل‌های کشف‌شده ({filteredModels.length.toLocaleString("fa-IR")})
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                فهرست زنده از API هر ارائه‌دهنده دریافت می‌شود (بدون مدل‌های سخت‌کد شده).
              </p>
            </div>
            <button
              type="button"
              onClick={loadData}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
              بروزرسانی فهرست
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <input
              type="text"
              aria-label="جستجوی مدل"
              value={modelSearch}
              onChange={(e) => setModelSearch(e.target.value)}
              placeholder="جستجوی نام یا شناسه مدل..."
              className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
            <select
              aria-label="فیلتر ارائه‌دهنده"
              value={modelProviderFilter}
              onChange={(e) => setModelProviderFilter(e.target.value)}
              className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              <option value="all">همه ارائه‌دهندگان</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <select
              aria-label="فیلتر قابلیت مدل"
              value={modelCapFilter}
              onChange={(e) => setModelCapFilter(e.target.value)}
              className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              <option value="all">همه قابلیت‌ها</option>
              <option value="json">خروجی ساختاریافته JSON</option>
              <option value="reasoning">استدلال پیشرفته (Reasoning)</option>
              <option value="vision">پردازش تصویر (Vision)</option>
              <option value="embeddings">بردار معنایی (Embeddings)</option>
            </select>
            <label className="flex items-center gap-2 px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer">
              <input
                type="checkbox"
                checked={modelFreeOnly}
                onChange={(e) => setModelFreeOnly(e.target.checked)}
                className="accent-indigo-600"
              />
              فقط مدل‌های رایگان (Free Tier)
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label className="flex items-center gap-2 font-bold text-slate-600 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={showArchivedModels}
                onChange={(e) => setShowArchivedModels(e.target.checked)}
                className="accent-indigo-600"
              />
              نمایش مدل‌های بایگانی‌شده ({models.filter((m) => Boolean(m.isArchived)).length.toLocaleString("fa-IR")})
            </label>
            {onNavigateTab && (
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => onNavigateTab("model_audit")}
                  className="text-indigo-600 dark:text-indigo-400 font-bold hover:underline cursor-pointer"
                >
                  ممیزی و پاکسازی مدل‌ها ←
                </button>
                <button
                  type="button"
                  onClick={() => onNavigateTab("test_center")}
                  className="text-indigo-600 dark:text-indigo-400 font-bold hover:underline cursor-pointer"
                >
                  مرکز تست ۳سطحی ←
                </button>
              </div>
            )}
          </div>

          {filteredModels.length === 0 ? (
            <EmptyState
              icon={Cpu}
              title="مدلی در فهرست یافت نشد"
              description="ابتدا در بخش «ارائه‌دهندگان AI» روی دکمه «کشف مدل‌ها» کلیک کنید."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-right text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-3">شناسه مدل</th>
                    <th className="py-3 px-3">ارائه‌دهنده</th>
                    <th className="py-3 px-3">کانتکست / قابلیت‌ها</th>
                    <th className="py-3 px-3">تعرفه</th>
                    <th className="py-3 px-3">سلامت و ممیزی</th>
                    <th className="py-3 px-3">سازگاری و سهمیه</th>
                    <th className="py-3 px-3">عملیات و اولویت</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredModels.map((m) => {
                    const hStatus = m.detailedHealthStatus || m.health_status || "unknown";
                    const hMeta = HEALTH_STATUS_META[hStatus] || { label: hStatus, tone: "slate" };
                    const aClass = m.auditClassification || "UNKNOWN";
                    const aMeta = AUDIT_CLASSIFICATION_META[aClass] || { label: aClass, tone: "slate" };
                    const qMeta = QUOTA_STATE_META[m.quotaState || "UNKNOWN"] || { label: m.quotaState || "نامشخص", tone: "slate" };
                    return (
                      <tr key={m.id} className={m.isArchived ? "opacity-60" : ""}>
                        <td className="py-3 px-3">
                          <div className="flex items-center gap-1.5">
                            {Boolean(m.isPreferred) && (
                              <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
                            )}
                            <p className="font-mono font-bold text-slate-900 dark:text-white" dir="ltr">
                              {m.model_id}
                            </p>
                          </div>
                          <p className="text-[11px] text-slate-500">{m.display_name}</p>
                        </td>
                        <td className="py-3 px-3 font-bold">{m.providerName}</td>
                        <td className="py-3 px-3 text-[11px] text-slate-600 dark:text-slate-300">
                          <span className="tabular-nums block font-bold">
                            {m.context_window ? Number(m.context_window).toLocaleString("fa-IR") : "نامشخص"} توکن
                          </span>
                          <span className="text-slate-500">
                            {[
                              m.supports_json ? "JSON" : null,
                              m.supports_tools ? "Tools" : null,
                              m.supports_reasoning ? "Reasoning" : null,
                              m.supports_vision ? "Vision" : null,
                              m.supports_embeddings ? "Embeddings" : null,
                            ]
                              .filter(Boolean)
                              .join(" · ") || "متن استاندارد"}
                          </span>
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              m.is_free_tier
                                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                                : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                            }`}
                          >
                            {m.is_free_tier ? "رایگان" : m.pricing_summary || "پولی / نامشخص"}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-[11px] space-y-1">
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                hMeta.tone === "emerald"
                                  ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                                  : hMeta.tone === "amber"
                                  ? "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                                  : hMeta.tone === "rose"
                                  ? "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                                  : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                              }`}
                            >
                              {hMeta.label}
                            </span>
                            {m.healthScore !== undefined && (
                              <span className="tabular-nums font-bold text-slate-500">({Math.round(Number(m.healthScore))})</span>
                            )}
                          </div>
                          <p className="text-[10px] text-slate-400">
                            {aMeta.label}
                            {m.last_test_latency_ms ? ` · ${m.last_test_latency_ms}ms` : ""}
                          </p>
                        </td>
                        <td className="py-3 px-3 text-[11px] space-y-1">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold inline-block ${
                              qMeta.tone === "emerald"
                                ? "bg-emerald-50 text-emerald-700"
                                : qMeta.tone === "amber"
                                ? "bg-amber-50 text-amber-700"
                                : qMeta.tone === "rose"
                                ? "bg-rose-50 text-rose-700"
                                : "bg-slate-100 text-slate-600 dark:bg-slate-800"
                            }`}
                          >
                            {qMeta.label}
                          </span>
                          <p className="text-[10px] text-slate-500 tabular-nums">
                            سازگاری:{" "}
                            {Number(m.compatTotalCount || 0) > 0
                              ? `${m.compatPassedCount || 0}/${m.compatTotalCount}`
                              : "تست‌نشده"}
                          </p>
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              disabled={busyId === `mtest-${m.id}`}
                              onClick={async () => {
                                setBusyId(`mtest-${m.id}`);
                                const r = await autoApi(`/models/${encodeURIComponent(m.id)}/test`, { method: "POST" });
                                setBusyId("");
                                showToast(
                                  r.ok ? `پاسخ دریافت شد (${r.data?.latencyMs}ms): ${r.data?.output}` : r.error || "خطا",
                                  r.ok ? "success" : "error"
                                );
                                await loadData();
                              }}
                              className="px-2 py-1 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 rounded-lg text-[10px] font-bold cursor-pointer whitespace-nowrap"
                            >
                              {busyId === `mtest-${m.id}` ? "تست..." : "تست"}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleOpenDiagnostics(m.id)}
                              title="جزئیات تشخیصی و ماتریس وظایف"
                              className="px-2 py-1 border border-slate-200 dark:border-slate-700 rounded-lg text-[10px] font-bold flex items-center gap-1 cursor-pointer whitespace-nowrap"
                            >
                              <Stethoscope className="w-3 h-3" />
                              تشخیص
                            </button>
                            <button
                              type="button"
                              title="مدل برگزیده"
                              onClick={async () => {
                                await autoApi(`/models/${encodeURIComponent(m.id)}`, {
                                  method: "PUT",
                                  body: { isPreferred: !Boolean(m.isPreferred) },
                                });
                                await loadData();
                              }}
                              className={`p-1.5 rounded-lg border cursor-pointer ${
                                m.isPreferred
                                  ? "border-amber-300 bg-amber-50 text-amber-600"
                                  : "border-slate-200 dark:border-slate-700 text-slate-400"
                              }`}
                            >
                              <Star className="w-3 h-3" />
                            </button>
                            {(m.circuitState === "open" || hStatus === "rate_limited" || hStatus === "cooldown") && (
                              <button
                                type="button"
                                title="رفع دوره انتظار و مدار شکن"
                                onClick={async () => {
                                  await autoApi(`/models/${encodeURIComponent(m.id)}`, {
                                    method: "PUT",
                                    body: { resetCooldown: true },
                                  });
                                  showToast("مدار شکن و دوره انتظار مدل بازنشانی شد.", "success");
                                  await loadData();
                                }}
                                className="p-1.5 rounded-lg border border-amber-200 text-amber-700 cursor-pointer"
                              >
                                <RotateCcw className="w-3 h-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              title={m.isArchived ? "خروج از بایگانی" : "بایگانی مدل"}
                              onClick={async () => {
                                await autoApi(`/models/${encodeURIComponent(m.id)}`, {
                                  method: "PUT",
                                  body: { isArchived: !Boolean(m.isArchived) },
                                });
                                await loadData();
                              }}
                              className={`p-1.5 rounded-lg border cursor-pointer ${
                                m.isArchived
                                  ? "border-indigo-300 bg-indigo-50 text-indigo-700"
                                  : "border-slate-200 dark:border-slate-700 text-slate-400"
                              }`}
                            >
                              <Archive className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                await autoApi(`/models/${encodeURIComponent(m.id)}`, {
                                  method: "PUT",
                                  body: { isEnabled: !Boolean(m.is_enabled) },
                                });
                                await loadData();
                              }}
                              className={`px-2 py-1 rounded-lg text-[10px] font-bold cursor-pointer whitespace-nowrap ${
                                m.is_enabled
                                  ? "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300"
                                  : "bg-slate-100 text-slate-500 dark:bg-slate-800"
                              }`}
                            >
                              {m.is_enabled ? "فعال" : "غیرفعال"}
                            </button>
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

        {/* Model Diagnostics Modal */}
        {modelDiagnostics && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-3xl w-full max-h-[85vh] overflow-y-auto p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-black flex items-center gap-2">
                    <Stethoscope className="w-4 h-4 text-indigo-600" />
                    تشخیص دقیق مدل: <span dir="ltr" className="font-mono">{modelDiagnostics.model?.model_id}</span>
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    ارائه‌دهنده: {modelDiagnostics.model?.providerName} · امتیاز سلامت:{" "}
                    {Math.round(Number(modelDiagnostics.health?.health_score ?? 50))}/100 · وضعیت مدار شکن:{" "}
                    <span dir="ltr" className="font-mono">{modelDiagnostics.health?.circuit_state || "closed"}</span>
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="بستن جزئیات مدل"
                  onClick={() => setModelDiagnostics(null)}
                  className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 text-xs">
                <label className="font-bold flex items-center gap-2">
                  اولویت دستی (کمتر = اولویت بالاتر):
                  <input
                    type="number"
                    min={1}
                    max={999}
                    defaultValue={Number(modelDiagnostics.health?.priority_override ?? 100)}
                    onBlur={async (e) => {
                      await autoApi(`/models/${encodeURIComponent(modelDiagnostics.model.id)}`, {
                        method: "PUT",
                        body: { priorityOverride: Number(e.target.value) },
                      });
                      showToast("اولویت دستی مدل ذخیره شد.", "success");
                      await loadData();
                    }}
                    className="w-20 px-2 py-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg tabular-nums"
                  />
                </label>
                {modelDiagnostics.health?.last_error_message && (
                  <span className="text-rose-600 dark:text-rose-400 text-[11px]">
                    آخرین خطا: {modelDiagnostics.health.last_error_message}
                  </span>
                )}
              </div>

              <div className="space-y-2">
                <h4 className="text-xs font-black">ماتریس سازگاری وظایف ({(modelDiagnostics.compatibility || []).length})</h4>
                {(modelDiagnostics.compatibility || []).length === 0 ? (
                  <p className="text-xs text-slate-500">هنوز تست سطح ۳ برای این مدل اجرا نشده است.</p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {modelDiagnostics.compatibility.map((c: any) => {
                      const tMeta = TEST_STATUS_META[c.compatibility_status] || { label: c.compatibility_status, tone: "slate" };
                      return (
                        <div key={c.task_key} className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
                          <span className="font-bold truncate">{TASK_TYPE_LABELS[c.task_key]?.label || c.task_key}</span>
                          <span className="text-[10px] font-bold shrink-0">{tMeta.label} ({Math.round(Number(c.score || 0))})</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <h4 className="text-xs font-black">سابقه خطاهای مدل ({(modelDiagnostics.failureHistory || []).length})</h4>
                {(modelDiagnostics.failureHistory || []).length === 0 ? (
                  <p className="text-xs text-slate-500">خطایی برای این مدل ثبت نشده است.</p>
                ) : (
                  <div className="space-y-1.5 max-h-40 overflow-y-auto text-[11px]">
                    {modelDiagnostics.failureHistory.map((fh: any) => (
                      <div key={fh.id} className="p-2 rounded-lg bg-rose-50/50 dark:bg-rose-950/20 border border-rose-200/70 dark:border-rose-900">
                        <span className="font-bold text-rose-700 dark:text-rose-300">
                          [{fh.failure_category}{fh.http_status ? ` · HTTP ${fh.http_status}` : ""}]
                        </span>{" "}
                        <span>{fh.error_message}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // SECTION 4: API KEY VAULT & DENTALFY RESTRICTED TOKEN MANAGEMENT
  // =========================================================================
  return (
    <div className="space-y-6">
      {/* Encryption Status Banner */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
            <Lock className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white">
              خزانه کلیدهای API و توکن محدود دنتالفای
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              کلیه کلیدهای ذخیره‌شده پیش از درج در D1 با <span dir="ltr" className="font-mono">AES-256-GCM</span> رمزنگاری می‌شوند و فقط نسخه ماسک‌شده نمایش داده می‌شود.
            </p>
          </div>
        </div>
        <span
          className={`px-3 py-1.5 rounded-xl text-xs font-extrabold whitespace-nowrap shrink-0 ${
            settings?.encryptionKeyConfigured
              ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
              : "bg-rose-50 text-rose-800 dark:bg-rose-950/40 dark:text-rose-300"
          }`}
        >
          {settings?.encryptionKeyConfigured
            ? "کلید رمزنگاری Worker فعال است"
            : "هشدار: ENCRYPTION_MASTER_KEY پیکربندی نشده"}
        </span>
      </div>

      {settings && settings.encryptionKeyConfigured === false && (
        <div className="rounded-2xl p-4 border bg-rose-50/80 border-rose-200 text-rose-900 dark:bg-rose-950/30 dark:border-rose-800/70 dark:text-rose-200 flex items-start gap-3 text-xs">
          <ShieldAlert className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-extrabold">
              ENCRYPTION_MASTER_KEY (&ge; 16 chars) باید در Cloudflare Worker Secrets تنظیم شود
            </p>
            <p className="text-[11px] opacity-90 leading-relaxed">
              هیچ کلید پیش‌فرض یا جایگزینی وجود ندارد؛ بدون مقدار اصلی{" "}
              <code dir="ltr" className="font-mono">ENCRYPTION_MASTER_KEY</code> ذخیره توکن جدید متوقف می‌شود و اسرار ذخیره‌شده قبلی دست‌نخورده باقی می‌مانند.
            </p>
          </div>
        </div>
      )}

      {/* Dentalfy Restricted Writer Token Manager */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
              <Key className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              توکن نویسنده محدود دنتالفای (Dentalfy Automation Writer Token)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              این ربات هرگز ایمیل یا رمز عبور نویسنده شما را ذخیره نمی‌کند؛ تنها از توکن محدود <code dir="ltr" className="font-mono">dfy_live_...</code> برای ارسال به <code dir="ltr" className="font-mono">POST /api/automation/posts</code> استفاده می‌کند.
            </p>
          </div>
          <button
            type="button"
            disabled={busyId === "verify-dfy"}
            onClick={handleVerifyDentalfy}
            className="px-4 py-2 bg-slate-900 hover:bg-slate-800 dark:bg-indigo-600 dark:hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Wifi className="w-4 h-4" />
            {busyId === "verify-dfy" ? "در حال بررسی..." : "تست اتصال زنده به dentalfy.ir"}
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="p-3.5 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
            <p className="text-slate-500 text-[11px]">منبع توکن فعال</p>
            <p className="font-black mt-1">
              {settings?.dentalfyTokenSource === "cloudflare_secret"
                ? "Cloudflare Secret (ENV)"
                : settings?.dentalfyTokenSource === "d1_encrypted"
                ? "دیتابیس D1 (رمزنگاری‌شده)"
                : "تنظیم‌نشده"}
            </p>
          </div>
          <div className="p-3.5 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
            <p className="text-slate-500 text-[11px]">ماسک توکن</p>
            <p dir="ltr" className="font-mono font-bold mt-1">
              {settings?.dentalfyTokenMask || "—"}
            </p>
          </div>
          <div className="p-3.5 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
            <p className="text-slate-500 text-[11px]">سیاست امنیتی ارسال</p>
            <p className="font-black mt-1 text-emerald-700 dark:text-emerald-400">
              فقط pending / draft (انتشار مستقیم مسدود)
            </p>
          </div>
        </div>

        <form onSubmit={handleSaveDentalfyToken} className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-5 space-y-1">
            <label htmlFor="dfy-base-url" className="text-xs font-bold block">
              آدرس پایه وب‌سایت دنتالفای
            </label>
            <input
              id="dfy-base-url"
              type="url"
              dir="ltr"
              required
              value={dentalfyBaseUrlInput}
              onChange={(e) => setDentalfyBaseUrlInput(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
          </div>
          <div className="md:col-span-5 space-y-1">
            <label htmlFor="dfy-token-input" className="text-xs font-bold block">
              ثبت یا جایگزینی توکن (<span dir="ltr" className="font-mono">dfy_live_...</span>)
            </label>
            <input
              id="dfy-token-input"
              type="password"
              dir="ltr"
              value={dentalfyTokenInput}
              onChange={(e) => setDentalfyTokenInput(e.target.value)}
              placeholder="dfy_live_..."
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
          </div>
          <div className="md:col-span-2 flex gap-2">
            <button
              type="submit"
              disabled={busyId === "save-dfy-token"}
              className="flex-1 py-2 px-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              ذخیره امن
            </button>
            {settings?.dentalfyTokenSource === "d1_encrypted" && (
              <button
                type="button"
                onClick={handleClearDentalfyToken}
                aria-label="حذف توکن دنتالفای از D1"
                className="p-2 text-rose-600 border border-rose-200 dark:border-rose-900 rounded-xl cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            )}
          </div>
        </form>

        {verifyReport && (
          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-black flex items-center gap-1.5">
                {verifyReport.reachable ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-rose-600" />
                )}
                گزارش بررسی قرارداد API وب‌سایت {verifyReport.baseUrl}
              </span>
              <span dir="ltr" className="font-mono text-[11px] text-slate-500">
                {verifyReport.writeEndpoint}
              </span>
            </div>
            <p className="text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
              دسته‌بندی‌ها: {verifyReport.categoriesReachable ? `${verifyReport.categoriesCount} دسته دریافت شد` : "ناموفق"}
              {" · "}
              ایندکس مقالات: {verifyReport.contentIndexMode} ({verifyReport.indexedPublishedPosts} مقاله)
              {" · "}
              فرمت توکن: {verifyReport.tokenFormatValid ? "معتبر (dfy_live_...)" : "تنظیم‌نشده یا فرمت غیرمعمول"}
            </p>
            {Array.isArray(verifyReport.missingUpstreamEndpoints) && verifyReport.missingUpstreamEndpoints.length > 0 && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300">
                اندپوینت‌های اختیاری غایب در سرور مقصد (Fallback فعال است):{" "}
                <span dir="ltr" className="font-mono">{verifyReport.missingUpstreamEndpoints.join(", ")}</span>
              </p>
            )}
          </div>
        )}
      </section>

      {/* AI Provider Multi-Key Pools & Rotation */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
        <div className="space-y-1">
          <h3 className="text-sm font-black">
            استخر کلیدهای API ارائه‌دهندگان هوش مصنوعی ({providers.length.toLocaleString("fa-IR")} ارائه‌دهنده)
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            می‌توانید برای هر ارائه‌دهنده (مانند Google Gemini یا Groq) چند کلید API از حساب‌های مختلف اضافه کنید؛ با اتمام سهمیه هر کلید، سیستم خودکار سراغ کلید بعدی می‌رود.
          </p>
        </div>
        {providers.length === 0 ? (
          <EmptyState
            icon={Key}
            title="کلید ارائه‌دهنده‌ای ثبت نشده است"
            description="برای افزودن کلید Gemini، Groq، OpenRouter یا OpenAI به بخش «ارائه‌دهندگان AI» بروید."
          />
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {providers.map((p) => (
              <div key={p.id} className="py-5 first:pt-1 last:pb-1 space-y-3 text-xs">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <p className="font-black text-sm text-slate-900 dark:text-white">{p.name}</p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                      {p.protocol === "cloudflare_ai" ? (
                        <span dir="ltr" className="font-mono">
                          {p.authMethod === "binding"
                            ? "Workers AI Binding (env.AI)"
                            : p.authMethod === "rest"
                            ? p.keyMask || "Workers AI REST Secret"
                            : "پیکربندی‌نشده"}
                        </span>
                      ) : (
                        <>
                          <span>
                            تعداد کلیدها: {(p.apiKeysCount ?? (p.keyMask ? 1 : 0)).toLocaleString("fa-IR")} (
                            {(p.readyApiKeysCount ?? (p.keyMask ? 1 : 0)).toLocaleString("fa-IR")} آماده)
                          </span>
                          {" · "}
                          <span>کلید اصلی: </span>
                          <span dir="ltr" className="font-mono">{p.keyMask || "—"}</span>
                        </>
                      )}
                    </p>
                  </div>
                  {p.protocol === "cloudflare_ai" && (
                    <span
                      className={`px-3 py-1.5 rounded-xl text-[11px] font-bold ${
                        p.workersAiConfigured
                          ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                          : "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                      }`}
                    >
                      {p.workersAiConfigured
                        ? "متصل از طریق محیط اجرایی Worker (بدون نیاز به توکن داشبورد)"
                        : "پیکربندی‌نشده (سایر ارائه‌دهندگان فعال هستند)"}
                    </span>
                  )}
                </div>

                {p.protocol !== "cloudflare_ai" && renderProviderKeyPoolPanel(p)}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
