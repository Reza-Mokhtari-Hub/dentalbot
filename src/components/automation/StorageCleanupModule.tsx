import React from "react";
import {
  AlertTriangle,
  Archive,
  Bell,
  CheckCircle2,
  Clock,
  Database,
  Eye,
  HardDrive,
  History,
  Info,
  Lock,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  X,
  XCircle,
} from "lucide-react";
import { EmptyState, StatCard } from "../ui/UiPrimitives";
import { autoApi, type AutomationSubTab } from "./automationApi";

export interface StorageCleanupModuleProps {
  mode: "storage_cleanup" | "cleanup_settings";
  onRefreshOverview: () => Promise<void>;
  onNavigateTab: (tab: AutomationSubTab) => void;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

const EXECUTION_STATUS_META: Record<string, { label: string; cls: string }> = {
  running: {
    label: "در حال اجرا",
    cls: "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300",
  },
  paused: {
    label: "متوقف (Pause)",
    cls: "bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300",
  },
  completed: {
    label: "تکمیل‌شده",
    cls: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
  },
  partially_completed: {
    label: "تکمیل جزئی",
    cls: "bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300",
  },
  failed: {
    label: "ناموفق",
    cls: "bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300",
  },
  cancelled: {
    label: "لغوشده",
    cls: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  },
};

function formatBytesFa(bytes: number | null | undefined): string {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "۰ B";
  if (n < 1024) return `${n.toLocaleString("fa-IR")} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDateFa(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("fa-IR");
}

export function StorageCleanupModule({
  mode,
  onRefreshOverview,
  onNavigateTab,
  showToast,
}: StorageCleanupModuleProps) {
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState("");

  // Overview, trends, status, settings
  const [overview, setOverview] = React.useState<any>(null);
  const [trends, setTrends] = React.useState<any>(null);
  const [history, setHistory] = React.useState<any[]>([]);
  const [activeExecution, setActiveExecution] = React.useState<any>(null);
  const [settings, setSettings] = React.useState<any>(null);

  // Manual Cleanup Workspace state
  const [selectedCategories, setSelectedCategories] = React.useState<string[]>([
    "execution_logs",
    "activity_logs",
    "temporary_records",
  ]);
  const [retentionOverrides, setRetentionOverrides] = React.useState<Record<string, number>>({});
  const [preview, setPreview] = React.useState<any>(null);
  const [selectedExecutionDetail, setSelectedExecutionDetail] = React.useState<any>(null);

  // Confirmation modal state
  const [confirmModal, setConfirmModal] = React.useState<{
    open: boolean;
    cleanupMode: "selected" | "all";
    categories: string[];
    title: string;
    previewSummary: any | null;
  } | null>(null);
  const [typedConfirmPhrase, setTypedConfirmPhrase] = React.useState("");

  const loadStorageDashboard = React.useCallback(async (withSnapshot = true) => {
    setLoading(true);
    const [ovRes, trendRes, statusRes] = await Promise.all([
      autoApi(`/storage/overview${withSnapshot ? "" : "?snapshot=0"}`),
      autoApi("/storage/trends?days=30"),
      autoApi("/storage/cleanup/status"),
    ]);
    setLoading(false);
    if (ovRes.ok) setOverview(ovRes.data?.overview || null);
    else showToast(ovRes.error || "خطا در دریافت وضعیت فضای دیتابیس", "error");

    if (trendRes.ok) setTrends(trendRes.data || null);
    if (statusRes.ok) {
      setHistory(statusRes.data?.executions || []);
      setActiveExecution(statusRes.data?.activeExecution || null);
      if (statusRes.data?.settings) setSettings(statusRes.data.settings);
    }
  }, [showToast]);

  const loadSettingsOnly = React.useCallback(async () => {
    setLoading(true);
    const res = await autoApi("/storage/cleanup/settings");
    setLoading(false);
    if (res.ok && res.data?.settings) {
      setSettings(res.data.settings);
    } else {
      showToast(res.error || "خطا در دریافت تنظیمات پاکسازی", "error");
    }
  }, [showToast]);

  React.useEffect(() => {
    if (mode === "storage_cleanup") {
      void loadStorageDashboard(true);
    } else {
      void loadSettingsOnly();
    }
  }, [mode, loadStorageDashboard, loadSettingsOnly]);

  // Poll status smoothly while a cleanup execution is actively running
  React.useEffect(() => {
    if (mode !== "storage_cleanup" || activeExecution?.status !== "running") return;
    const timer = setInterval(async () => {
      const res = await autoApi("/storage/cleanup/status");
      if (res.ok) {
        setHistory(res.data?.executions || []);
        setActiveExecution(res.data?.activeExecution || null);
        if (!res.data?.activeExecution) {
          void loadStorageDashboard(false);
        }
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [mode, activeExecution?.status, loadStorageDashboard]);

  // -------------------------------------------------------------------------
  // MANUAL CLEANUP ACTIONS
  // -------------------------------------------------------------------------
  const handleToggleCategory = (cat: string) => {
    setSelectedCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]
    );
  };

  const handleRunPreview = async (catsOverride?: string[]) => {
    const targetCats = catsOverride && catsOverride.length > 0 ? catsOverride : selectedCategories;
    if (targetCats.length === 0) {
      showToast("لطفاً حداقل یک دسته را برای پیش‌نمایش انتخاب کنید.", "info");
      return;
    }
    setBusy("preview");
    const res = await autoApi("/storage/cleanup/preview", {
      method: "POST",
      body: { categories: targetCats, retentionOverrides },
    });
    setBusy("");
    if (res.ok) {
      setPreview(res.data?.preview || null);
      showToast("پیش‌نمایش پاکسازی بدون تغییر در دیتابیس محاسبه شد.", "info");
    } else {
      showToast(res.error || "خطا در اجرای پیش‌نمایش پاکسازی", "error");
    }
  };

  const openConfirmModal = async (
    cleanupMode: "selected" | "all",
    cats: string[],
    title: string
  ) => {
    if (cleanupMode === "selected" && cats.length === 0) {
      showToast("حداقل یک دسته‌بندی پاکسازی را انتخاب کنید.", "info");
      return;
    }
    setBusy("preconfirm");
    const prevRes = await autoApi("/storage/cleanup/preview", {
      method: "POST",
      body: {
        categories: cleanupMode === "all" ? undefined : cats,
        retentionOverrides,
      },
    });
    setBusy("");
    if (!prevRes.ok) {
      showToast(prevRes.error || "امکان محاسبه پیش‌نمایش قبل از تایید وجود ندارد", "error");
      return;
    }
    setTypedConfirmPhrase("");
    setConfirmModal({
      open: true,
      cleanupMode,
      categories: cats,
      title,
      previewSummary: prevRes.data?.preview || null,
    });
  };

  const handleExecuteConfirmedCleanup = async () => {
    if (!confirmModal) return;
    if (confirmModal.cleanupMode === "all" && typedConfirmPhrase.trim() !== "CLEANUP") {
      showToast("برای اجرای پاکسازی کامل باید عبارت «CLEANUP» را دقیق وارد کنید.", "error");
      return;
    }
    setBusy("execute");
    const idempotencyKey = `ui-clean-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const res = await autoApi("/storage/cleanup/start", {
      method: "POST",
      body: {
        confirmed: true,
        mode: confirmModal.cleanupMode,
        categories: confirmModal.categories,
        retentionOverrides,
        confirmationPhrase: confirmModal.cleanupMode === "all" ? typedConfirmPhrase.trim() : undefined,
        idempotencyKey,
      },
    });
    setBusy("");
    setConfirmModal(null);
    if (res.ok) {
      const exec = res.data?.execution;
      showToast(
        exec?.completionSummary || "عملیات پاکسازی دیتابیس با موفقیت اجرا شد.",
        exec?.status === "failed" ? "error" : "success"
      );
      await Promise.all([loadStorageDashboard(true), onRefreshOverview()]);
    } else {
      showToast(res.error || "خطا در اجرای پاکسازی دیتابیس", "error");
    }
  };

  const handleControlExecution = async (action: "pause" | "resume" | "cancel", executionId?: string) => {
    setBusy(`ctrl-${action}`);
    const res = await autoApi(`/storage/cleanup/${action}`, {
      method: "POST",
      body: executionId ? { executionId } : {},
    });
    setBusy("");
    if (res.ok) {
      showToast(
        action === "pause"
          ? "عملیات پاکسازی متوقف (Pause) شد."
          : action === "resume"
          ? "عملیات پاکسازی از آخرین چک‌پوینت ادامه یافت."
          : "عملیات پاکسازی لغو شد.",
        "success"
      );
      await Promise.all([loadStorageDashboard(false), onRefreshOverview()]);
    } else {
      showToast(res.error || "خطا در تغییر وضعیت اجرای پاکسازی", "error");
    }
  };

  const handleCaptureSnapshot = async () => {
    setBusy("snap");
    const res = await autoApi("/storage/snapshots", { method: "POST", body: {} });
    setBusy("");
    if (res.ok) {
      showToast("اسنپ‌شات جدید وضعیت فضای دیتابیس ثبت شد.", "success");
      await loadStorageDashboard(false);
    } else {
      showToast(res.error || "خطا در ثبت اسنپ‌شات", "error");
    }
  };

  // -------------------------------------------------------------------------
  // SETTINGS SAVE
  // -------------------------------------------------------------------------
  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setBusy("save-settings");
    const res = await autoApi("/storage/cleanup/settings", {
      method: "PUT",
      body: settings,
    });
    setBusy("");
    if (res.ok && res.data?.settings) {
      setSettings(res.data.settings);
      showToast("تنظیمات پاکسازی خودکار و نگهداری با موفقیت ذخیره شد.", "success");
      await onRefreshOverview();
    } else {
      showToast(res.error || "خطا در ذخیره تنظیمات پاکسازی", "error");
    }
  };

  // =========================================================================
  // RENDER: MODE 2 — CLEANUP SETTINGS PAGE («تنظیمات پاکسازی و نگهداری»)
  // =========================================================================
  if (mode === "cleanup_settings") {
    if (loading && !settings) {
      return (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-10 text-center text-xs text-slate-500">
          در حال بارگذاری تنظیمات نگهداری و پاکسازی...
        </div>
      );
    }

    const categoriesList = settings?.categories ? Object.values(settings.categories) as any[] : [];

    return (
      <form onSubmit={handleSaveSettings} className="space-y-6">
        {/* Header */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <SlidersHorizontal className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-black text-slate-900 dark:text-white">
                تنظیمات پاکسازی خودکار و سیاست‌های نگهداری (Retention Policies)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                مدیریت زمان‌بندی Cron، بازه‌های نگهداری هر دسته، سقف دسته‌های ایمن و قوانین محافظت از داده‌های حیاتی در سرور.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onNavigateTab("storage_cleanup")}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Database className="w-3.5 h-3.5" />
              نمای کلی فضا و پاکسازی دستی
            </button>
            <button
              type="submit"
              disabled={busy !== ""}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              {busy === "save-settings" ? "در حال ذخیره..." : "ذخیره تنظیمات"}
            </button>
          </div>
        </section>

        {/* Automatic Cleanup Toggle & Schedule */}
        {settings && (
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-100 dark:border-slate-800">
              <div>
                <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                  <Clock className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  زمان‌بندی پاکسازی خودکار (Cron)
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  پاکسازی خودکار تا زمان فعال‌سازی صریح غیرفعال می‌ماند و صرفاً در بازه زمانی ترجیحی روی دسته‌های مجاز اجرا می‌شود.
                </p>
              </div>
              <label className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={Boolean(settings.autoCleanupEnabled)}
                  onChange={(e) => setSettings({ ...settings, autoCleanupEnabled: e.target.checked })}
                  className="w-4 h-4 accent-indigo-600"
                />
                <span className="text-xs font-black text-slate-800 dark:text-slate-100">
                  {settings.autoCleanupEnabled ? "پاکسازی خودکار فعال است" : "پاکسازی خودکار غیرفعال است"}
                </span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">دوره تکرار</label>
                <select
                  value={settings.scheduleFrequency}
                  onChange={(e) => setSettings({ ...settings, scheduleFrequency: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl"
                >
                  <option value="daily">روزانه (Daily)</option>
                  <option value="weekly">هفتگی (Weekly)</option>
                  <option value="every_12_hours">هر ۱۲ ساعت</option>
                  <option value="every_6_hours">هر ۶ ساعت</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">شروع بازه اجرا (HH:MM)</label>
                <input
                  type="text"
                  dir="ltr"
                  value={settings.preferredWindowStart}
                  onChange={(e) => setSettings({ ...settings, preferredWindowStart: e.target.value })}
                  placeholder="03:00"
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">پایان بازه اجرا (HH:MM)</label>
                <input
                  type="text"
                  dir="ltr"
                  value={settings.preferredWindowEnd}
                  onChange={(e) => setSettings({ ...settings, preferredWindowEnd: e.target.value })}
                  placeholder="05:00"
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">منطقه زمانی (IANA)</label>
                <input
                  type="text"
                  dir="ltr"
                  value={settings.timezone}
                  onChange={(e) => setSettings({ ...settings, timezone: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 text-xs pt-2">
              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">اندازه دسته پیش‌فرض (Batch)</label>
                <input
                  type="number"
                  min={10}
                  max={200}
                  value={settings.defaultBatchSize}
                  onChange={(e) => setSettings({ ...settings, defaultBatchSize: Number(e.target.value) })}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">حداکثر رکورد در هر اجرا</label>
                <input
                  type="number"
                  min={20}
                  max={5000}
                  value={settings.maxRecordsPerRun}
                  onChange={(e) => setSettings({ ...settings, maxRecordsPerRun: Number(e.target.value) })}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">حداکثر دسته در هر اجرا</label>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={settings.maxBatchesPerRun}
                  onChange={(e) => setSettings({ ...settings, maxBatchesPerRun: Number(e.target.value) })}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">محدودیت زمان اجرا (ms)</label>
                <input
                  type="number"
                  min={3000}
                  max={45000}
                  step={1000}
                  value={settings.executionTimeoutMs}
                  onChange={(e) => setSettings({ ...settings, executionTimeoutMs: Number(e.target.value) })}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700 dark:text-slate-300">انقضای قفل (ثانیه)</label>
                <input
                  type="number"
                  min={30}
                  max={900}
                  value={settings.lockTtlSeconds}
                  onChange={(e) => setSettings({ ...settings, lockTtlSeconds: Number(e.target.value) })}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                />
              </div>
            </div>

            <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl text-xs flex flex-wrap items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
              <span>
                اجرای خودکار بعدی:{" "}
                <strong className="tabular-nums text-slate-900 dark:text-white">
                  {settings.autoCleanupEnabled ? formatDateFa(settings.nextScheduledCleanupAt) : "غیرفعال"}
                </strong>
              </span>
              <span>
                آخرین اجرا:{" "}
                <strong className="tabular-nums text-slate-900 dark:text-white">
                  {formatDateFa(settings.lastCleanupAt)}
                </strong>
              </span>
            </div>
          </section>
        )}

        {/* Per-Category Retention Policies Table */}
        {settings && (
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white">
                سیاست‌های نگهداری و پاکسازی به‌تفکیک دسته‌بندی
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                هر دسته‌بندی دارای حداقل روز ایمنی (Minimum Age) در سرور است و پاکسازی خودکار برای رویدادهای ممیزی امنیتی (Audit) پیش‌فرض غیرفعال است.
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-right text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                    <th className="py-2.5 px-2.5">دسته‌بندی</th>
                    <th className="py-2.5 px-2.5">فعال</th>
                    <th className="py-2.5 px-2.5">دوره نگهداری (روز)</th>
                    <th className="py-2.5 px-2.5">حداقل ایمن</th>
                    <th className="py-2.5 px-2.5">حداکثر دسته</th>
                    <th className="py-2.5 px-2.5">پاکسازی دستی</th>
                    <th className="py-2.5 px-2.5">پاکسازی خودکار</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {categoriesList.map((cat) => (
                    <tr key={cat.key} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-2.5 max-w-sm">
                        <p className="font-bold text-slate-900 dark:text-white">{cat.labelFa}</p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                          {cat.descriptionFa}
                        </p>
                      </td>
                      <td className="py-3 px-2.5">
                        <input
                          type="checkbox"
                          aria-label={`فعال‌سازی ${cat.labelFa}`}
                          checked={Boolean(cat.enabled)}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              categories: {
                                ...settings.categories,
                                [cat.key]: { ...cat, enabled: e.target.checked },
                              },
                            })
                          }
                          className="accent-indigo-600"
                        />
                      </td>
                      <td className="py-3 px-2.5">
                        <input
                          type="number"
                          min={cat.minAgeDays}
                          max={3650}
                          value={cat.retentionDays}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              categories: {
                                ...settings.categories,
                                [cat.key]: { ...cat, retentionDays: Number(e.target.value) },
                              },
                            })
                          }
                          className="w-20 px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg tabular-nums"
                        />
                      </td>
                      <td className="py-3 px-2.5 tabular-nums text-slate-500">
                        {Number(cat.minAgeDays).toLocaleString("fa-IR")} روز
                      </td>
                      <td className="py-3 px-2.5">
                        <input
                          type="number"
                          min={10}
                          max={200}
                          value={cat.maxBatchSize}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              categories: {
                                ...settings.categories,
                                [cat.key]: { ...cat, maxBatchSize: Number(e.target.value) },
                              },
                            })
                          }
                          className="w-20 px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg tabular-nums"
                        />
                      </td>
                      <td className="py-3 px-2.5">
                        <input
                          type="checkbox"
                          aria-label={`مجاز در حالت دستی برای ${cat.labelFa}`}
                          checked={Boolean(cat.manualAllowed)}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              categories: {
                                ...settings.categories,
                                [cat.key]: { ...cat, manualAllowed: e.target.checked },
                              },
                            })
                          }
                          className="accent-indigo-600"
                        />
                      </td>
                      <td className="py-3 px-2.5">
                        <input
                          type="checkbox"
                          aria-label={`مجاز در حالت خودکار برای ${cat.labelFa}`}
                          checked={Boolean(cat.autoAllowed)}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              categories: {
                                ...settings.categories,
                                [cat.key]: { ...cat, autoAllowed: e.target.checked },
                              },
                            })
                          }
                          className="accent-indigo-600"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Thresholds & Notifications */}
        {settings && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                <HardDrive className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                آستانه‌های هشدار ظرفیت و نگهداری تاریخچه پاکسازی
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                <div className="space-y-1.5">
                  <label className="font-bold text-slate-700 dark:text-slate-300">هشدار ظرفیت (%)</label>
                  <input
                    type="number"
                    min={20}
                    max={95}
                    value={settings.storageWarningPercent}
                    onChange={(e) => setSettings({ ...settings, storageWarningPercent: Number(e.target.value) })}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="font-bold text-slate-700 dark:text-slate-300">هشدار بحرانی (%)</label>
                  <input
                    type="number"
                    min={30}
                    max={99}
                    value={settings.storageCriticalPercent}
                    onChange={(e) => setSettings({ ...settings, storageCriticalPercent: Number(e.target.value) })}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="font-bold text-slate-700 dark:text-slate-300">سقف سهمیه مرجع (بایت — اختیاری)</label>
                  <input
                    type="number"
                    min={0}
                    value={settings.storageQuotaBytes ?? ""}
                    placeholder="مثلاً 524288000 برای 500MB"
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        storageQuotaBytes: e.target.value ? Number(e.target.value) : null,
                      })
                    }
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums font-mono"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="font-bold text-slate-700 dark:text-slate-300">آستانه رشد سریع (تعداد رکورد)</label>
                  <input
                    type="number"
                    min={50}
                    value={settings.highGrowthThresholdRecords}
                    onChange={(e) => setSettings({ ...settings, highGrowthThresholdRecords: Number(e.target.value) })}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                  />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <label className="font-bold text-slate-700 dark:text-slate-300">
                    مدت نگهداری تاریخچه اجراهای پاکسازی (روز)
                  </label>
                  <input
                    type="number"
                    min={7}
                    max={3650}
                    value={settings.cleanupHistoryRetentionDays}
                    onChange={(e) => setSettings({ ...settings, cleanupHistoryRetentionDays: Number(e.target.value) })}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl tabular-nums"
                  />
                </div>
              </div>
            </section>

            <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                <Bell className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                اعلان‌های رویداد پاکسازی و فضا
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                {[
                  { key: "notifyOnStarted", label: "شروع پاکسازی" },
                  { key: "notifyOnCompleted", label: "تکمیل موفق پاکسازی" },
                  { key: "notifyOnPartial", label: "تکمیل جزئی (رسیدن به سقف دسته)" },
                  { key: "notifyOnFailed", label: "خطا یا شکست پاکسازی" },
                  { key: "notifyOnPaused", label: "توقف موقت (Pause)" },
                  { key: "notifyOnResumed", label: "از سرگیری (Resume)" },
                  { key: "notifyOnLockExpired", label: "انقضای قفل و بازیابی ایمن" },
                  { key: "notifyOnStorageWarning", label: "هشدار آستانه مصرف فضا" },
                  { key: "notifyOnHighGrowth", label: "رشد غیرعادی حجم رکوردها" },
                ].map((item) => (
                  <label
                    key={item.key}
                    className="flex items-center gap-2 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/50 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(settings[item.key])}
                      onChange={(e) => setSettings({ ...settings, [item.key]: e.target.checked })}
                      className="accent-indigo-600"
                    />
                    <span className="font-bold text-slate-700 dark:text-slate-200">{item.label}</span>
                  </label>
                ))}
              </div>
            </section>
          </div>
        )}

        {/* Server-Enforced Protected Data Policy Reference */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              سیاست داده‌های محافظت‌شده (اجرای الزامی در سمت سرور — غیرقابل دور زدن)
            </h3>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            فارغ از تنظیمات یا درخواست‌های کلاینت، موتور پاکسازی Worker همواره موارد زیر را از هرگونه حذف مصون نگه می‌دارد:
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            {[
              "جاب‌های فعال، صف، زمان‌بندی‌شده، متوقف‌شده، در انتظار مدل یا دارای Lease معتبر و Continuation Queue",
              "پیش‌نویس‌ها (draft) و مقالات در صف تایید (pending) بدون تایید نهایی ثبت در دنتالفای",
              "شاخص جلوگیری ۱۰لایه از تکرار (article_index, content_fingerprints, topic_history) و گزارش‌های هفتگی",
              "حساب‌های مدیر، نشست‌های فعال، اتصال نویسنده، توکن‌های غیرمنقضی و رویدادهای ممیزی امنیتی (audit_events)",
              "پیکربندی ارائه‌دهندگان AI، کلیدهای رمزنگاری‌شده، پرامپت‌های مصوب، آستانه کیفیت و تاریخچه مهاجرت D1",
            ].map((txt, idx) => (
              <div
                key={idx}
                className="flex items-start gap-2 p-3 rounded-xl bg-emerald-50/60 dark:bg-emerald-950/20 border border-emerald-200/70 dark:border-emerald-900/60"
              >
                <Lock className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <span className="text-slate-700 dark:text-slate-200 leading-relaxed">{txt}</span>
              </div>
            ))}
          </div>
        </section>
      </form>
    );
  }

  // =========================================================================
  // RENDER: MODE 1 — DATABASE STORAGE & CLEANUP («فضای دیتابیس و پاکسازی»)
  // =========================================================================
  const summary = overview?.summary || {};
  const sizeMeta = overview?.sizeMeasurement || {};
  const jobsBreakdown = overview?.jobsBreakdown || {};
  const schedStatus = overview?.scheduleStatus || {};
  const categoryStats: any[] = overview?.categoryStats || [];
  const tableBreakdown: any[] = overview?.tableBreakdown || [];
  const snapshots: any[] = trends?.snapshots || [];

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
            <Database className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white">
              مدیریت فضای دیتابیس D1 و پاکسازی هدفمند
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              پایش حجم منطقی جداول، پیش‌نمایش Dry-Run، اجرای دسته‌ای ایمن با قفل هم‌زمانی و محافظت کامل از داده‌های فعال و امنیتی.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onNavigateTab("cleanup_settings")}
            className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5" />
            تنظیمات پاکسازی خودکار
          </button>
          <button
            type="button"
            disabled={loading || busy !== ""}
            onClick={() => void loadStorageDashboard(false)}
            className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            بروزرسانی آمار
          </button>
        </div>
      </section>

      {/* Active Execution Live Banner & Pause / Resume / Cancel Controls */}
      {activeExecution && (
        <section className="bg-indigo-50/80 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800 rounded-2xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-black text-indigo-900 dark:text-indigo-200">
                اجرای {activeExecution.status === "paused" ? "متوقف‌شده" : "فعال"} پاکسازی:
              </span>
              <code dir="ltr" className="font-mono text-xs text-indigo-700 dark:text-indigo-300">
                {activeExecution.id}
              </code>
              <span
                className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                  EXECUTION_STATUS_META[activeExecution.status]?.cls || ""
                }`}
              >
                {EXECUTION_STATUS_META[activeExecution.status]?.label || activeExecution.status}
              </span>
            </div>
            <p className="text-xs text-indigo-800 dark:text-indigo-300 tabular-nums">
              بررسی‌شده: {Number(activeExecution.recordsExamined || 0).toLocaleString("fa-IR")} · حذف‌شده:{" "}
              {Number(activeExecution.recordsDeleted || 0).toLocaleString("fa-IR")} · محافظت‌شده:{" "}
              {Number(activeExecution.recordsProtected || 0).toLocaleString("fa-IR")} · دسته‌های اجراشده:{" "}
              {Number(activeExecution.batchesExecuted || 0).toLocaleString("fa-IR")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {activeExecution.status === "running" && (
              <button
                type="button"
                disabled={busy !== ""}
                onClick={() => void handleControlExecution("pause", activeExecution.id)}
                className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <PauseCircle className="w-3.5 h-3.5" />
                توقف موقت (Pause)
              </button>
            )}
            {(activeExecution.status === "paused" || activeExecution.status === "partially_completed") && (
              <button
                type="button"
                disabled={busy !== ""}
                onClick={() => void handleControlExecution("resume", activeExecution.id)}
                className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <PlayCircle className="w-3.5 h-3.5" />
                ادامه از چک‌پوینت (Resume)
              </button>
            )}
            <button
              type="button"
              disabled={busy !== ""}
              onClick={() => void handleControlExecution("cancel", activeExecution.id)}
              className="px-3.5 py-2 border border-rose-300 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <XCircle className="w-3.5 h-3.5" />
              لغو عملیات
            </button>
          </div>
        </section>
      )}

      {/* High Growth or Quota Warning Strip */}
      {(sizeMeta.storageStatusLevel === "warning" ||
        sizeMeta.storageStatusLevel === "critical" ||
        trends?.highGrowthDetected) && (
        <div
          className={`rounded-2xl p-4 border flex items-start gap-3 text-xs ${
            sizeMeta.storageStatusLevel === "critical"
              ? "bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-200"
              : "bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200"
          }`}
        >
          <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-black">هشدار ظرفیت یا رشد سریع رکوردهای دیتابیس</p>
            {sizeMeta.usagePercent !== null && (
              <p className="tabular-nums">
                مصرف تخمینی به {sizeMeta.usagePercent}% از ظرفیت مرجع ({formatBytesFa(sizeMeta.quotaBytes)}) رسیده است.
              </p>
            )}
            {trends?.highGrowthDetected && (
              <p className="tabular-nums">
                رشد اخیر دیتابیس ({Number(trends.growthDeltaRecords || 0).toLocaleString("fa-IR")} رکورد) از آستانه تنظیم‌شده فراتر رفته است.
              </p>
            )}
          </div>
        </div>
      )}

      {/* Primary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <StatCard
          title="کل رکوردهای دیتابیس"
          value={Number(summary.totalRecords || 0)}
          subtitle={`${tableBreakdown.length.toLocaleString("fa-IR")} جدول فعال در D1`}
          icon={Database}
          tone="indigo"
        />
        <StatCard
          title="حجم منطقی تخمینی"
          value={formatBytesFa(sizeMeta.estimatedLogicalBytes)}
          subtitle={
            sizeMeta.quotaBytes
              ? `${sizeMeta.usagePercent}% از مرجع (${formatBytesFa(sizeMeta.quotaBytes)})`
              : "حجم فیزیکی D1 سمت کلودفلر"
          }
          icon={HardDrive}
          tone={sizeMeta.storageStatusLevel === "critical" ? "rose" : sizeMeta.storageStatusLevel === "warning" ? "amber" : "slate"}
        />
        <StatCard
          title="رکوردهای واجد شرایط پاکسازی"
          value={Number(summary.totalEligibleRecords || 0)}
          subtitle={`آزادسازی تخمینی: ${formatBytesFa(
            categoryStats.reduce((acc, c) => acc + Number(c.estimatedLogicalBytesToFree || 0), 0)
          )}`}
          icon={Trash2}
          tone={Number(summary.totalEligibleRecords || 0) > 0 ? "amber" : "emerald"}
        />
        <StatCard
          title="رکوردهای محافظت‌شده"
          value={Number(summary.totalProtectedRecords || 0)}
          subtitle="فعال، متوقف، در صف، پیش‌نویس و امنیتی"
          icon={ShieldCheck}
          tone="emerald"
        />
      </div>

      {/* Jobs / Logs / Schedule Snapshot Strip */}
      <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: "جاب‌های فعال / صف", val: `${Number(jobsBreakdown.active || 0)} / ${Number(jobsBreakdown.queued || 0)}` },
          { label: "جاب‌های متوقف / منتظر", val: Number(jobsBreakdown.pausedOrWaiting || 0) },
          { label: "جاب‌های تکمیل / ناموفق", val: `${Number(jobsBreakdown.completed || 0)} / ${Number(jobsBreakdown.failed || 0)}` },
          { label: "کل لاگ‌ها (قدیمی مجاز)", val: `${Number(summary.logsCount || 0)} (${Number(summary.oldLogsCount || 0)})` },
          { label: "گزارش کیفیت / ممیزی", val: `${Number(summary.qualityReportsCount || 0)} / ${Number(summary.auditEventsCount || 0)}` },
          {
            label: "پاکسازی خودکار",
            val: schedStatus.autoCleanupEnabled ? "فعال" : "خاموش",
            sub: schedStatus.autoCleanupEnabled
              ? `بعدی: ${formatDateFa(schedStatus.nextScheduledCleanupAt)}`
              : `آخرین: ${formatDateFa(schedStatus.lastCleanupAt)}`,
          },
        ].map((item, idx) => (
          <div key={idx} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5">
            <p className="text-[11px] font-bold text-slate-500">{item.label}</p>
            <p className="text-sm font-black tabular-nums mt-1 text-slate-900 dark:text-white">{item.val}</p>
            {item.sub && <p className="text-[10px] text-slate-400 mt-0.5 truncate">{item.sub}</p>}
          </div>
        ))}
      </section>

      {/* Manual Cleanup Controls + Category Selection */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              اجرای پاکسازی دستی و پیش‌نمایش بدون تغییر (Dry Run)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              ابتدا دسته‌ها و بازه نگهداری دلخواه را بررسی کرده و با پیش‌نمایش از تعداد دقیق رکوردهای مجاز و محافظت‌شده مطمئن شوید.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={busy !== "" || selectedCategories.length === 0}
              onClick={() => void handleRunPreview()}
              className="px-3.5 py-2 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Search className="w-3.5 h-3.5" />
              پیش‌نمایش پاکسازی (Dry Run)
            </button>
            <button
              type="button"
              disabled={busy !== "" || selectedCategories.length === 0}
              onClick={() =>
                void openConfirmModal("selected", selectedCategories, "تایید پاکسازی دسته‌های انتخاب‌شده")
              }
              className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              پاکسازی موارد انتخاب‌شده ({selectedCategories.length.toLocaleString("fa-IR")})
            </button>
            <button
              type="button"
              disabled={busy !== ""}
              onClick={() =>
                void openConfirmModal(
                  "all",
                  categoryStats.map((c) => c.category),
                  "پاکسازی کامل تمام دسته‌های مجاز"
                )
              }
              className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              پاکسازی همه موارد مجاز
            </button>
          </div>
        </div>

        {/* Targeted Quick Actions */}
        <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100 dark:border-slate-800">
          <span className="text-[11px] font-bold text-slate-500 ml-1">اقدامات سریع تک‌دسته:</span>
          {[
            { cats: ["completed_jobs"], label: "پاکسازی جاب‌های تکمیل‌شده" },
            { cats: ["failed_jobs"], label: "پاکسازی جاب‌های ناموفق" },
            { cats: ["execution_logs", "activity_logs", "error_logs"], label: "پاکسازی لاگ‌های قدیمی" },
            { cats: ["quality_reports"], label: "پاکسازی گزارش‌های کیفیت قدیمی" },
            { cats: ["notification_history"], label: "پاکسازی اعلان‌های قدیمی" },
            { cats: ["temporary_records"], label: "پاکسازی رکوردهای موقت" },
          ].map((btn, idx) => (
            <button
              key={idx}
              type="button"
              disabled={busy !== ""}
              onClick={() => void openConfirmModal("selected", btn.cats, btn.label)}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-[11px] font-bold cursor-pointer"
            >
              {btn.label}
            </button>
          ))}
        </div>

        {/* Category Selection Grid */}
        <div className="overflow-x-auto">
          <table className="w-full text-right text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                <th className="py-2.5 px-2.5">انتخاب</th>
                <th className="py-2.5 px-2.5">دسته‌بندی</th>
                <th className="py-2.5 px-2.5">بازه نگهداری (روز)</th>
                <th className="py-2.5 px-2.5">واجد شرایط پاکسازی</th>
                <th className="py-2.5 px-2.5">محافظت‌شده</th>
                <th className="py-2.5 px-2.5">آزادسازی تخمینی</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {categoryStats.map((cat) => {
                const checked = selectedCategories.includes(cat.category);
                const val = retentionOverrides[cat.category] ?? cat.retentionDays;
                return (
                  <tr key={cat.category} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="py-3 px-2.5">
                      <input
                        type="checkbox"
                        aria-label={`انتخاب ${cat.labelFa}`}
                        checked={checked}
                        onChange={() => handleToggleCategory(cat.category)}
                        className="accent-indigo-600"
                      />
                    </td>
                    <td className="py-3 px-2.5">
                      <p className="font-bold text-slate-900 dark:text-white">{cat.labelFa}</p>
                      <p className="text-[10px] font-mono text-slate-400" dir="ltr">
                        {cat.category}
                      </p>
                    </td>
                    <td className="py-3 px-2.5">
                      <input
                        type="number"
                        min={1}
                        max={3650}
                        aria-label={`بازه نگهداری ${cat.labelFa}`}
                        value={val}
                        onChange={(e) =>
                          setRetentionOverrides((prev) => ({
                            ...prev,
                            [cat.category]: Number(e.target.value),
                          }))
                        }
                        className="w-20 px-2 py-1 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg tabular-nums"
                      />
                    </td>
                    <td className="py-3 px-2.5 font-black tabular-nums text-amber-700 dark:text-amber-300">
                      {Number(cat.eligibleCount || 0).toLocaleString("fa-IR")}
                    </td>
                    <td className="py-3 px-2.5 font-bold tabular-nums text-emerald-700 dark:text-emerald-300">
                      {Number(cat.protectedCount || 0).toLocaleString("fa-IR")}
                    </td>
                    <td className="py-3 px-2.5 tabular-nums text-slate-600 dark:text-slate-300">
                      {formatBytesFa(cat.estimatedLogicalBytesToFree)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Dry-Run Preview Results Drawer */}
        {preview && (
          <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-black text-slate-900 dark:text-white">
                نتیجه پیش‌نمایش پاکسازی (Dry Run — بدون حذف واقعی)
              </h4>
              <button
                type="button"
                onClick={() => setPreview(null)}
                className="text-xs text-slate-500 hover:text-slate-700 cursor-pointer"
              >
                بستن پیش‌نمایش
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-3 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800">
                <p className="text-slate-500">مجموع رکوردهای قابل حذف</p>
                <p className="text-base font-black text-amber-600 dark:text-amber-400 tabular-nums mt-0.5">
                  {Number(preview.totalEligibleRecords || 0).toLocaleString("fa-IR")}
                </p>
              </div>
              <div className="p-3 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800">
                <p className="text-slate-500">مجموع رکوردهای محافظت‌شده</p>
                <p className="text-base font-black text-emerald-600 dark:text-emerald-400 tabular-nums mt-0.5">
                  {Number(preview.totalProtectedRecords || 0).toLocaleString("fa-IR")}
                </p>
              </div>
              <div className="p-3 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800">
                <p className="text-slate-500">فضای منطقی آزادشده تخمینی</p>
                <p className="text-base font-black text-indigo-600 dark:text-indigo-400 tabular-nums mt-0.5">
                  {formatBytesFa(preview.totalEstimatedLogicalBytesToFree)}
                </p>
              </div>
            </div>

            {Array.isArray(preview.warnings) && preview.warnings.length > 0 && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-300 space-y-1">
                {preview.warnings.map((w: string, i: number) => (
                  <p key={i}>• {w}</p>
                ))}
              </div>
            )}

            <div className="space-y-2">
              {(preview.categories || []).map((c: any) => (
                <div
                  key={c.category}
                  className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-slate-900 dark:text-white">
                      {c.labelFa} (نگهداری موثر: {Number(c.effectiveRetentionDays).toLocaleString("fa-IR")} روز)
                    </span>
                    <span className="tabular-nums text-slate-600 dark:text-slate-300">
                      قابل حذف: <strong>{Number(c.eligibleCount).toLocaleString("fa-IR")}</strong> · محافظت‌شده:{" "}
                      <strong>{Number(c.protectedCount).toLocaleString("fa-IR")}</strong>
                    </span>
                  </div>
                  {(c.protectionReasons || []).map((r: string, i: number) => (
                    <p key={i} className="text-[11px] text-emerald-700 dark:text-emerald-400">
                      حفاظت: {r}
                    </p>
                  ))}
                  {(c.foreignKeyImpact || []).map((fk: string, i: number) => (
                    <p key={i} className="text-[11px] text-slate-500">
                      وابستگی FK: {fk}
                    </p>
                  ))}
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Two-Column Breakdown & Storage Trends */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Per-Table Breakdown */}
        <section className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div>
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              تفکیک فضای منطقی جداول دیتابیس D1
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
              {sizeMeta.physicalSizeNoteFa}
            </p>
          </div>
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-right text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                  <th className="py-2 px-2">جدول</th>
                  <th className="py-2 px-2">تعداد رکورد</th>
                  <th className="py-2 px-2">حجم منطقی تخمینی</th>
                  <th className="py-2 px-2">وضعیت حفاظت</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {tableBreakdown.map((t) => (
                  <tr key={t.table} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-2">
                      <p className="font-bold text-slate-800 dark:text-slate-100">{t.labelFa}</p>
                      <p className="text-[10px] font-mono text-slate-400" dir="ltr">
                        {t.table}
                      </p>
                    </td>
                    <td className="py-2.5 px-2 tabular-nums font-bold">
                      {Number(t.rowCount || 0).toLocaleString("fa-IR")}
                    </td>
                    <td className="py-2.5 px-2 tabular-nums text-slate-600 dark:text-slate-300">
                      {formatBytesFa(t.estimatedLogicalBytes)}
                    </td>
                    <td className="py-2.5 px-2 text-[11px]">
                      {t.protectedAlways ? (
                        <span className="text-emerald-700 dark:text-emerald-400 font-bold">محافظت‌شده دائمی</span>
                      ) : (
                        <span className="text-slate-500">تابع سیاست نگهداری</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Storage Growth & Trend Snapshots */}
        <section className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-1.5">
                <TrendingUp className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                روند رشد فضا و اسنپ‌شات‌ها
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                تغییر دوره اخیر: {Number(trends?.growthDeltaRecords || 0).toLocaleString("fa-IR")} رکورد (
                {formatBytesFa(Math.abs(Number(trends?.growthDeltaBytes || 0)))})
              </p>
            </div>
            <button
              type="button"
              disabled={busy !== ""}
              onClick={() => void handleCaptureSnapshot()}
              className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl text-[11px] font-bold cursor-pointer"
            >
              ثبت اسنپ‌شات اکنون
            </button>
          </div>

          {snapshots.length === 0 ? (
            <EmptyState
              icon={TrendingUp}
              title="هنوز اسنپ‌شاتی ثبت نشده است"
              description="با مشاهده دوره‌ای یا اجرای پاکسازی، روند رشد رکوردها اینجا ثبت می‌شود."
            />
          ) : (
            <div className="overflow-x-auto max-h-80 overflow-y-auto">
              <table className="w-full text-right text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                    <th className="py-2 px-2">زمان ثبت</th>
                    <th className="py-2 px-2">کل رکوردها</th>
                    <th className="py-2 px-2">حجم تخمینی</th>
                    <th className="py-2 px-2">حذف‌شده</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {[...snapshots].reverse().slice(0, 20).map((s) => (
                    <tr key={s.id}>
                      <td className="py-2 px-2 tabular-nums text-[11px] text-slate-600 dark:text-slate-300">
                        {formatDateFa(s.capturedAt)}
                      </td>
                      <td className="py-2 px-2 tabular-nums font-bold">
                        {Number(s.totalRecords).toLocaleString("fa-IR")}
                      </td>
                      <td className="py-2 px-2 tabular-nums">{formatBytesFa(s.estimatedLogicalBytes)}</td>
                      <td className="py-2 px-2 tabular-nums text-emerald-600 dark:text-emerald-400">
                        {Number(s.cleanupDeletedRecords || 0).toLocaleString("fa-IR")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* D1 Compaction Advisory Note */}
          <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-300 flex items-start gap-2">
            <Info className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
            <span>{sizeMeta.d1OptimizationNoteFa}</span>
          </div>
        </section>
      </div>

      {/* Cleanup Execution History */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-1.5">
              <History className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              تاریخچه اجراهای پاکسازی (Cleanup History)
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              گزارش کامل اجراهای دستی و خودکار، تعداد رکوردهای بررسی‌شده/حذف‌شده/محافظت‌شده و وضعیت چک‌پوینت.
            </p>
          </div>
        </div>

        {history.length === 0 ? (
          <EmptyState
            icon={Archive}
            title="هنوز عملیاتی ثبت نشده است"
            description="پس از اجرای اولین پاکسازی دستی یا خودکار، گزارش کامل اینجا نمایش داده می‌شود."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                  <th className="py-2.5 px-2.5">زمان شروع</th>
                  <th className="py-2.5 px-2.5">نوع / مدیر</th>
                  <th className="py-2.5 px-2.5">وضعیت</th>
                  <th className="py-2.5 px-2.5">بررسی / حذف / محافظت</th>
                  <th className="py-2.5 px-2.5">دسته‌ها / مدت</th>
                  <th className="py-2.5 px-2.5">اقدام</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {history.map((ex) => {
                  const st = EXECUTION_STATUS_META[ex.status] || {
                    label: ex.status,
                    cls: "bg-slate-100 text-slate-700",
                  };
                  return (
                    <tr key={ex.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-2.5 tabular-nums whitespace-nowrap">
                        <p className="font-bold text-slate-800 dark:text-slate-100">{formatDateFa(ex.startedAt)}</p>
                        <p className="text-[10px] font-mono text-slate-400" dir="ltr">
                          {ex.id}
                        </p>
                      </td>
                      <td className="py-3 px-2.5 whitespace-nowrap">
                        <p className="font-bold">{ex.executionType === "automatic" ? "خودکار (Cron)" : "دستی"}</p>
                        <p className="text-[11px] text-slate-500 font-mono" dir="ltr">
                          {ex.triggeredByUsername}
                        </p>
                      </td>
                      <td className="py-3 px-2.5 whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-md text-[11px] font-bold ${st.cls}`}>{st.label}</span>
                      </td>
                      <td className="py-3 px-2.5 tabular-nums whitespace-nowrap">
                        <span className="font-bold text-slate-700 dark:text-slate-200">
                          {Number(ex.recordsExamined || 0).toLocaleString("fa-IR")}
                        </span>
                        {" / "}
                        <span className="font-black text-rose-600 dark:text-rose-400">
                          {Number(ex.recordsDeleted || 0).toLocaleString("fa-IR")}
                        </span>
                        {" / "}
                        <span className="font-bold text-emerald-600 dark:text-emerald-400">
                          {Number(ex.recordsProtected || 0).toLocaleString("fa-IR")}
                        </span>
                      </td>
                      <td className="py-3 px-2.5 tabular-nums whitespace-nowrap text-slate-500">
                        {(ex.selectedCategories || []).length.toLocaleString("fa-IR")} دسته · {ex.durationMs || 0} ms
                      </td>
                      <td className="py-3 px-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedExecutionDetail(ex)}
                            className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                          >
                            <Eye className="w-3 h-3" />
                            جزئیات
                          </button>
                          {(ex.status === "paused" || ex.status === "partially_completed") && (
                            <button
                              type="button"
                              disabled={busy !== ""}
                              onClick={() => void handleControlExecution("resume", ex.id)}
                              className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                            >
                              <PlayCircle className="w-3 h-3" />
                              ادامه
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

      {/* Confirmation Modal (Mandatory for Manual Cleanup + Typed "CLEANUP" for Full Cleanup) */}
      {confirmModal?.open && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-slate-900 dark:text-white">{confirmModal.title}</h3>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    حذف رکوردهای واجد شرایط غیرقابل بازگشت است؛ داده‌های محافظت‌شده دست‌نخورده می‌مانند.
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="بستن مودال تایید"
                onClick={() => setConfirmModal(null)}
                className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {confirmModal.previewSummary && (
              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 space-y-2 text-xs">
                <p className="tabular-nums">
                  تعداد رکوردهای واجد شرایط حذف:{" "}
                  <strong className="text-rose-600 dark:text-rose-400">
                    {Number(confirmModal.previewSummary.totalEligibleRecords || 0).toLocaleString("fa-IR")}
                  </strong>
                </p>
                <p className="tabular-nums">
                  تعداد رکوردهای محافظت‌شده که حفظ می‌شوند:{" "}
                  <strong className="text-emerald-600 dark:text-emerald-400">
                    {Number(confirmModal.previewSummary.totalProtectedRecords || 0).toLocaleString("fa-IR")}
                  </strong>
                </p>
                <p className="tabular-nums">
                  فضای منطقی آزادشده تخمینی:{" "}
                  <strong>{formatBytesFa(confirmModal.previewSummary.totalEstimatedLogicalBytesToFree)}</strong>
                </p>
              </div>
            )}

            {confirmModal.cleanupMode === "all" && (
              <div className="space-y-2 text-xs">
                <label className="block font-bold text-rose-700 dark:text-rose-300">
                  برای تایید پاکسازی کامل، عبارت <code dir="ltr" className="font-mono">CLEANUP</code> را تایپ کنید:
                </label>
                <input
                  type="text"
                  dir="ltr"
                  value={typedConfirmPhrase}
                  onChange={(e) => setTypedConfirmPhrase(e.target.value)}
                  placeholder="CLEANUP"
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-rose-300 dark:border-rose-700 rounded-xl font-mono text-xs"
                />
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmModal(null)}
                className="px-4 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer"
              >
                انصراف
              </button>
              <button
                type="button"
                disabled={
                  busy !== "" ||
                  (confirmModal.cleanupMode === "all" && typedConfirmPhrase.trim() !== "CLEANUP")
                }
                onClick={() => void handleExecuteConfirmedCleanup()}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-xl text-xs font-extrabold cursor-pointer"
              >
                {busy === "execute" ? "در حال اجرا..." : "تایید و اجرای پاکسازی"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Execution Detail Inspector Modal */}
      {selectedExecutionDetail && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-2xl w-full max-h-[85vh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-black text-slate-900 dark:text-white">
                  جزئیات اجرای پاکسازی ({selectedExecutionDetail.id})
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  {selectedExecutionDetail.completionSummary || "گزارش اجرا"}
                </p>
              </div>
              <button
                type="button"
                aria-label="بستن جزئیات اجرا"
                onClick={() => setSelectedExecutionDetail(null)}
                className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
                <p className="text-slate-500">بررسی‌شده</p>
                <p className="font-black tabular-nums mt-0.5">
                  {Number(selectedExecutionDetail.recordsExamined || 0).toLocaleString("fa-IR")}
                </p>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
                <p className="text-slate-500">حذف‌شده</p>
                <p className="font-black text-rose-600 dark:text-rose-400 tabular-nums mt-0.5">
                  {Number(selectedExecutionDetail.recordsDeleted || 0).toLocaleString("fa-IR")}
                </p>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
                <p className="text-slate-500">محافظت‌شده</p>
                <p className="font-black text-emerald-600 dark:text-emerald-400 tabular-nums mt-0.5">
                  {Number(selectedExecutionDetail.recordsProtected || 0).toLocaleString("fa-IR")}
                </p>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
                <p className="text-slate-500">دسته‌ها / مدت</p>
                <p className="font-black tabular-nums mt-0.5">
                  {Number(selectedExecutionDetail.batchesExecuted || 0).toLocaleString("fa-IR")} ·{" "}
                  {selectedExecutionDetail.durationMs || 0} ms
                </p>
              </div>
            </div>

            <div className="space-y-1 text-xs">
              <p className="font-bold">نتایج و سیاست نگهداری اعمال‌شده به‌تفکیک دسته:</p>
              <pre
                dir="ltr"
                className="p-3.5 bg-slate-950 text-slate-100 rounded-xl text-[11px] font-mono overflow-x-auto leading-relaxed"
              >
                {JSON.stringify(
                  {
                    selectedCategories: selectedExecutionDetail.selectedCategories,
                    retentionPoliciesDays: selectedExecutionDetail.retentionPolicies,
                    categoryResults: selectedExecutionDetail.categoryResults,
                    checkpoint: selectedExecutionDetail.checkpoint,
                    errorCode: selectedExecutionDetail.errorCode,
                    errorDetails: selectedExecutionDetail.errorDetails,
                  },
                  null,
                  2
                )}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
