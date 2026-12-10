import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Image as ImageIcon,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  Save,
  ShieldCheck,
  UserCheck,
  Wifi,
  XCircle,
} from "lucide-react";
import { autoApi, fetchMediaPreflight, type AutomationSubTab, type MediaUploadPreflight } from "./automationApi";

export interface AuthorConnectionModuleProps {
  onRefreshOverview: () => Promise<void>;
  onNavigateTab: (tab: AutomationSubTab) => void;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

const STATUS_BADGES: Record<string, { label: string; cls: string }> = {
  connected: {
    label: "متصل و معتبر (Connected)",
    cls: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800",
  },
  disconnected: {
    label: "قطع‌شده / ثبت‌نشده (Disconnected)",
    cls: "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
  },
  expired: {
    label: "نشست منقضی‌شده (Expired)",
    cls: "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800",
  },
  failed: {
    label: "خطای احراز هویت (Failed)",
    cls: "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800",
  },
  unavailable: {
    label: "درگاه دنتالفای در دسترس نیست (Unavailable)",
    cls: "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800",
  },
};

export function AuthorConnectionModule({
  onRefreshOverview,
  onNavigateTab,
  showToast,
}: AuthorConnectionModuleProps) {
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState("");
  const [connection, setConnection] = React.useState<any>(null);
  const [activeAuthMode, setActiveAuthMode] = React.useState<"author_session" | "automation_token">("author_session");
  const [mediaPreflight, setMediaPreflight] = React.useState<MediaUploadPreflight | null>(null);

  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [dentalfyBaseUrl, setDentalfyBaseUrl] = React.useState("https://dentalfy.ir");
  const [authMode, setAuthMode] = React.useState<"author_session" | "automation_token">("author_session");

  const refreshPreflight = React.useCallback(async () => {
    const pfRes = await fetchMediaPreflight();
    if (pfRes.ok && pfRes.data?.preflight) {
      setMediaPreflight(pfRes.data.preflight);
    }
  }, []);

  const loadConnection = React.useCallback(async () => {
    setLoading(true);
    const res = await autoApi("/author-connection");
    setLoading(false);
    if (res.ok && res.data?.connection) {
      const c = res.data.connection;
      setConnection(c);
      setActiveAuthMode(res.data.activeAuthMode || "author_session");
      setEmail(c.email || "");
      setDentalfyBaseUrl(c.dentalfyBaseUrl || "https://dentalfy.ir");
      setAuthMode(c.authMode || "author_session");
      if (res.data.mediaPreflight) {
        setMediaPreflight(res.data.mediaPreflight);
      }
    }
  }, []);

  React.useEffect(() => {
    void loadConnection();
  }, [loadConnection]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy("save");
    const res = await autoApi("/author-connection", {
      method: "PUT",
      body: {
        email: email.trim(),
        password: password || undefined,
        dentalfyBaseUrl: dentalfyBaseUrl.trim(),
        authMode,
      },
    });
    setBusy("");
    if (res.ok) {
      setPassword("");
      setConnection(res.data?.connection || null);
      setActiveAuthMode(res.data?.activeAuthMode || authMode);
      showToast("اطلاعات حساب نویسنده با رمزنگاری AES-256-GCM ذخیره شد.", "success");
      await Promise.all([refreshPreflight(), onRefreshOverview()]);
    } else {
      showToast(res.error || "خطا در ذخیره اطلاعات حساب نویسنده", "error");
    }
  };

  const handleTest = async () => {
    setBusy("test");
    const res = await autoApi("/author-connection/test", {
      method: "POST",
      body: {
        email: email.trim() || undefined,
        password: password || undefined,
        dentalfyBaseUrl: dentalfyBaseUrl.trim() || undefined,
        authMode,
      },
    });
    setBusy("");
    if (res.data?.connection) {
      setConnection(res.data.connection);
    }
    if (res.ok) {
      setPassword("");
      setActiveAuthMode(res.data?.activeAuthMode || "author_session");
      showToast(
        `اتصال موفقیت‌آمیز بود (${res.data?.connection?.authorName || email} · نقش: ${res.data?.connection?.authorRole || "author"})`,
        "success"
      );
      await Promise.all([refreshPreflight(), onRefreshOverview()]);
    } else {
      await refreshPreflight();
      showToast(res.error || "تست ورود به حساب نویسنده ناموفق بود", "error");
    }
  };

  const handleReconnect = async () => {
    setBusy("reconnect");
    const res = await autoApi("/author-connection/reconnect", { method: "POST", body: {} });
    setBusy("");
    if (res.data?.connection) setConnection(res.data.connection);
    if (res.ok) {
      showToast("نشست نویسنده با موفقیت تمدید و متصل شد.", "success");
      await Promise.all([refreshPreflight(), onRefreshOverview()]);
    } else {
      await refreshPreflight();
      showToast(res.error || "اتصال مجدد ناموفق بود", "error");
    }
  };

  const handleDisconnect = async () => {
    setBusy("disconnect");
    const res = await autoApi("/author-connection/disconnect", { method: "POST", body: {} });
    setBusy("");
    if (res.ok) {
      setPassword("");
      setConnection(res.data?.connection || null);
      showToast("اتصال حساب نویسنده قطع و نشست و رمز ذخیره‌شده پاک شدند.", "info");
      await Promise.all([refreshPreflight(), onRefreshOverview()]);
    } else {
      showToast(res.error || "خطا در قطع اتصال", "error");
    }
  };

  const badge = STATUS_BADGES[connection?.connectionStatus || "disconnected"] || STATUS_BADGES.disconnected;

  return (
    <div className="space-y-6">
      {/* Header & Connection Status Banner */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
            <UserCheck className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white">
              اتصال حساب نویسنده دنتالفای (Author Login)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              ربات از طریق درگاه واقعی <code dir="ltr" className="font-mono">POST /api/auth/login</code> به حساب نویسنده متصل شده و مقالات را با هویت نویسنده در{" "}
              <code dir="ltr" className="font-mono">POST /api/posts/create</code> ثبت می‌کند.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <span className={`px-3 py-1.5 rounded-xl border text-xs font-extrabold ${badge.cls}`}>
            {badge.label}
          </span>
          {mediaPreflight && (
            <span
              className={`px-3 py-1.5 rounded-xl border text-xs font-extrabold flex items-center gap-1.5 ${
                mediaPreflight.canUpload
                  ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800"
                  : "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800"
              }`}
            >
              <ImageIcon className="w-3.5 h-3.5" />
              {mediaPreflight.canUpload ? "آپلود تصویر فعال" : "آپلود تصویر غیرفعال"}
            </span>
          )}
          <button
            type="button"
            onClick={() => void loadConnection()}
            aria-label="بروزرسانی وضعیت اتصال نویسنده"
            className="p-2 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </section>

      {/* Media Upload Preflight Diagnostics */}
      {mediaPreflight && (
        <section
          className={`rounded-2xl border p-4 flex items-start gap-3 text-xs ${
            mediaPreflight.canUpload
              ? "bg-emerald-50/70 dark:bg-emerald-950/25 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200"
              : "bg-amber-50/90 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200"
          }`}
        >
          <ImageIcon className="w-5 h-5 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-extrabold">
                {mediaPreflight.canUpload
                  ? "آمادگی آپلود تصویر شاخص و تصاویر داخل متن تایید شد"
                  : "هشدار پیش‌نیاز آپلود تصویر (Media Preflight)"}
              </p>
              {mediaPreflight.errorCode && (
                <span dir="ltr" className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/50">
                  {mediaPreflight.errorCode}
                </span>
              )}
            </div>
            <p className="text-[11px] leading-relaxed">{mediaPreflight.message}</p>
            {!mediaPreflight.canUpload && mediaPreflight.actionHint && (
              <p className="text-[11px] font-bold">اقدام پیشنهادی: {mediaPreflight.actionHint}</p>
            )}
          </div>
        </section>
      )}

      {/* Diagnostics Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1">
          <p className="text-[11px] font-bold text-slate-500">هویت نویسنده متصل</p>
          <p className="text-sm font-black text-slate-900 dark:text-white truncate">
            {connection?.authorName || "متصل نیست"}
          </p>
          <p
            className={`text-[11px] text-slate-500 truncate ${connection?.authorRole ? "font-mono" : ""}`}
            dir={connection?.authorRole ? "ltr" : "rtl"}
          >
            {connection?.authorRole ? `role: ${connection.authorRole}` : "هیچ نشست فعالی ثبت نشده"}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1">
          <p className="text-[11px] font-bold text-slate-500">مجوز انتشار مستقیم</p>
          <p className="text-sm font-black text-slate-900 dark:text-white">
            {connection?.canPublishDirectly ? "دارای مجوز انتشار (posts:publish)" : "فقط ارسال در صف بازبینی / پیش‌نویس"}
          </p>
          <p className="text-[11px] text-slate-500">
            حالت فعال: {activeAuthMode === "author_session" ? "نشست حساب نویسنده" : "توکن اتوماسیون"}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1">
          <p className="text-[11px] font-bold text-slate-500">آخرین ورود موفق</p>
          <p className="text-xs font-black text-slate-900 dark:text-white tabular-nums">
            {connection?.lastLoginAt ? new Date(connection.lastLoginAt).toLocaleString("fa-IR") : "ثبت نشده"}
          </p>
          <p className="text-[11px] text-slate-500 tabular-nums">
            انقضای نشست:{" "}
            {connection?.sessionExpiresAt ? new Date(connection.sessionExpiresAt).toLocaleDateString("fa-IR") : "—"}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1">
          <p className="text-[11px] font-bold text-slate-500">آخرین خطای احراز هویت</p>
          <p className={`text-xs font-bold truncate ${connection?.lastErrorMessage ? "text-rose-600 dark:text-rose-400" : "text-emerald-600 dark:text-emerald-400"}`}>
            {connection?.lastErrorMessage || "خطایی ثبت نشده است"}
          </p>
          <p className="text-[11px] text-slate-500 tabular-nums">
            تلاش‌های ورود: {Number(connection?.loginAttemptCount || 0).toLocaleString("fa-IR")} · ناموفق:{" "}
            {Number(connection?.failedAttemptCount || 0).toLocaleString("fa-IR")}
          </p>
        </div>
      </section>

      {/* Credentials Form & Actions */}
      <form
        onSubmit={handleSave}
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            مشخصات ورود حساب نویسنده در سایت دنتالفای
          </h3>
          <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300 flex items-center gap-1">
            <ShieldCheck className="w-3.5 h-3.5" />
            {connection?.hasStoredPassword
              ? "رمز عبور به‌صورت AES-256-GCM رمزنگاری و ذخیره شده است"
              : "رمزنگاری سرور AES-256-GCM"}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label htmlFor="author-email" className="text-xs font-bold block">
              ایمیل حساب نویسنده دنتالفای (Author Email)
            </label>
            <input
              id="author-email"
              type="email"
              dir="ltr"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="author@dentalfy.ir"
              className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="author-password" className="text-xs font-bold block">
              رمز عبور نویسنده {connection?.hasStoredPassword ? "(برای تغییر وارد کنید، در غیر این صورت خالی بگذارید)" : "(الزامی)"}
            </label>
            <input
              id="author-password"
              type="password"
              dir="ltr"
              required={!connection?.hasStoredPassword}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={connection?.hasStoredPassword ? "•••••••••••••••• (رمز ذخیره‌شده حفظ می‌شود)" : "رمز عبور حساب نویسنده"}
              className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="author-baseurl" className="text-xs font-bold block">
              آدرس پایه وب‌سایت دنتالفای
            </label>
            <input
              id="author-baseurl"
              type="url"
              dir="ltr"
              required
              value={dentalfyBaseUrl}
              onChange={(e) => setDentalfyBaseUrl(e.target.value)}
              className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="author-authmode" className="text-xs font-bold block">
              حالت احراز هویت ارسالی (بدون بازگشت مخفیانه)
            </label>
            <select
              id="author-authmode"
              value={authMode}
              onChange={(e) =>
                setAuthMode(e.target.value === "automation_token" ? "automation_token" : "author_session")
              }
              className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              <option value="author_session">ورود مستقیم با حساب نویسنده (ایمیل + رمز / Session)</option>
              <option value="automation_token">فقط توکن اتوماسیون محدود (dfy_live_...)</option>
            </select>
          </div>
        </div>

        {/* Security & Protocol Truth Box */}
        <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300 space-y-1.5 leading-relaxed">
          <p className="font-extrabold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
            <Lock className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
            تضمین امنیتی و رفتار واقعی درگاه دنتالفای
          </p>
          <p>
            رمز عبور و توکن نشست (<code dir="ltr" className="font-mono">dentalfy_sid</code>) فقط در سمت سرور با{" "}
            <code dir="ltr" className="font-mono">AES-256-GCM</code> رمزنگاری و ذخیره می‌شوند و هرگز به مرورگر یا لاگ‌ها ارسال نمی‌شوند. در حالت نشست نویسنده، در صورت انقضای توکن ۷ روزه، ربات یک بار به صورت خودکار تمدید نشست انجام می‌دهد و در صورت خطای ورود، به‌جای استفاده پنهانی از توکن جایگزین، خطا را ثبت و زمان‌بندی را ایمن متوقف می‌کند.
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={busy !== ""}
              className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              {busy === "save" ? "در حال ذخیره..." : "ذخیره اطلاعات اتصال"}
            </button>

            <button
              type="button"
              disabled={busy !== ""}
              onClick={handleTest}
              className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
            >
              <Wifi className="w-4 h-4" />
              {busy === "test" ? "در حال تست ورود..." : "تست اتصال و ورود"}
            </button>

            {(connection?.connectionStatus === "expired" ||
              connection?.connectionStatus === "failed" ||
              connection?.hasStoredPassword) && (
              <button
                type="button"
                disabled={busy !== ""}
                onClick={handleReconnect}
                className="px-4 py-2.5 border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${busy === "reconnect" ? "animate-spin" : ""}`} />
                اتصال مجدد (Reconnect)
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={busy !== ""}
            onClick={handleDisconnect}
            className="px-4 py-2.5 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            قطع اتصال و پاکسازی نشست
          </button>
        </div>
      </form>

      {/* Quick status guidance */}
      {connection?.connectionStatus === "connected" ? (
        <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5 text-emerald-800 dark:text-emerald-200">
            <CheckCircle2 className="w-5 h-5 shrink-0" />
            <span>
              حساب نویسنده <strong>{connection.authorName}</strong> متصل است. مقالات تولیدشده با شناسه همین نویسنده در دنتالفای ثبت می‌شوند.
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab("generate")}
            className="px-3.5 py-2 bg-emerald-700 hover:bg-emerald-800 text-white rounded-xl font-bold cursor-pointer shrink-0"
          >
            تولید و ارسال مقاله با این حساب
          </button>
        </div>
      ) : connection?.connectionStatus === "failed" || connection?.connectionStatus === "expired" ? (
        <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 flex items-center gap-2.5 text-xs text-rose-800 dark:text-rose-200">
          {connection.connectionStatus === "expired" ? (
            <AlertTriangle className="w-5 h-5 shrink-0" />
          ) : (
            <XCircle className="w-5 h-5 shrink-0" />
          )}
          <span>
            {connection.lastErrorMessage || "نشست نویسنده فعال نیست. لطفاً اطلاعات را بررسی کرده و روی «تست اتصال و ورود» یا «اتصال مجدد» کلیک کنید."}
          </span>
        </div>
      ) : null}
    </div>
  );
}
