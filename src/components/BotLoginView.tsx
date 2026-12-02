import React from "react";
import { Bot, Eye, EyeOff, Lock, Moon, ShieldCheck, Sun, Terminal } from "lucide-react";
import { autoApi } from "./automation/automationApi";

export interface BotUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
  lastLoginAt: string | null;
}

export interface BotLoginViewProps {
  setupRequired: boolean;
  darkMode: boolean;
  onToggleDark: () => void;
  onAuthenticated: (payload: { sessionToken: string; user: BotUser }) => void;
}

export function BotLoginView({
  setupRequired,
  darkMode,
  onToggleDark,
  onAuthenticated,
}: BotLoginViewProps) {
  const [username, setUsername] = React.useState("admin");
  const [displayName, setDisplayName] = React.useState("مدیر ربات تحریریه");
  const [password, setPassword] = React.useState("");
  const [confirmPassword, setConfirmPassword] = React.useState("");
  const [showPassword, setShowPassword] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");

    if (setupRequired) {
      if (password.length < 8) {
        setErrorMsg("رمز عبور باید حداقل ۸ کاراکتر باشد.");
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg("تکرار رمز عبور مطابقت ندارد.");
        return;
      }
    }

    setBusy(true);
    const endpoint = setupRequired ? "/auth/setup" : "/auth/login";
    const res = await autoApi<{ sessionToken: string; user: BotUser }>(endpoint, {
      method: "POST",
      skipAuthRedirect: true,
      body: setupRequired
        ? { username: username.trim(), displayName: displayName.trim(), password }
        : { username: username.trim(), password },
    });
    setBusy(false);

    if (res.ok && res.data?.sessionToken && res.data?.user) {
      onAuthenticated({
        sessionToken: res.data.sessionToken,
        user: res.data.user,
      });
    } else {
      setErrorMsg(res.error || "احراز هویت ناموفق بود.");
    }
  };

  return (
    <div
      dir="rtl"
      className="min-h-screen bg-slate-50 dark:bg-[#090d16] text-slate-900 dark:text-slate-100 flex flex-col justify-between p-4 sm:p-6"
    >
      {/* Minimal Top Utility */}
      <header className="max-w-5xl w-full mx-auto flex items-center justify-between">
        <div className="flex items-center gap-2.5 text-xs font-bold text-slate-600 dark:text-slate-400">
          <Terminal className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          <span>Cloudflare Workers · D1 Autonomous Pipeline</span>
        </div>
        <button
          type="button"
          onClick={onToggleDark}
          aria-label="تغییر تم روشن یا تاریک"
          className="px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
        >
          {darkMode ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-600" />}
          <span>{darkMode ? "حالت روشن" : "حالت تاریک"}</span>
        </button>
      </header>

      {/* Main Auth Panel */}
      <main className="max-w-md w-full mx-auto my-8">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 sm:p-8 shadow-sm space-y-6">
          <div className="space-y-3 text-center">
            <div className="w-12 h-12 rounded-2xl bg-indigo-600 text-white flex items-center justify-center mx-auto">
              <Bot className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-lg font-black text-slate-900 dark:text-white">
                {setupRequired
                  ? "راه‌اندازی اولیه کنسول ربات تحریریه"
                  : "ورود به کنسول مستقل ربات تحریریه"}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                {setupRequired
                  ? "حساب مدیر این ربات مستقل را ثبت کنید. پس از ثبت اولیه، این فرم قفل می‌شود."
                  : "مدیریت مستقل تولید، پژوهش علمی و ارسال مقالات به API دنتالفای"}
              </p>
            </div>
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300"
            >
              {errorMsg}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="bot-username" className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                نام کاربری (Username)
              </label>
              <input
                id="bot-username"
                type="text"
                dir="ltr"
                required
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
                className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
              />
            </div>

            {setupRequired && (
              <div className="space-y-1.5">
                <label htmlFor="bot-displayname" className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                  نام نمایشی اپراتور
                </label>
                <input
                  id="bot-displayname"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="bot-password" className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                رمز عبور
              </label>
              <div className="relative">
                <input
                  id="bot-password"
                  type={showPassword ? "text" : "password"}
                  dir="ltr"
                  required
                  autoComplete={setupRequired ? "new-password" : "current-password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3.5 py-2.5 pl-10 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? "مخفی کردن رمز عبور" : "نمایش رمز عبور"}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {setupRequired && (
              <div className="space-y-1.5">
                <label htmlFor="bot-password-confirm" className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                  تکرار رمز عبور (حداقل ۸ کاراکتر)
                </label>
                <input
                  id="bot-password-confirm"
                  type={showPassword ? "text" : "password"}
                  dir="ltr"
                  required
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 transition-colors"
            >
              <Lock className="w-4 h-4" />
              {busy
                ? "در حال پردازش..."
                : setupRequired
                ? "ثبت حساب مدیر و ورود به کنسول"
                : "ورود به داشبورد ربات"}
            </button>
          </form>

          <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex items-start gap-2.5 text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
            <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
            <span>
              این نرم‌افزار کاملاً مستقل از وب‌سایت عمومی دنتالفای است و پس از ورود، اتصال رسمی به حساب نویسنده (ایمیل و رمز رمزنگاری‌شده) یا توکن محدود (<code dir="ltr" className="font-mono">dfy_live_...</code>) را با پایش کامل لاگ‌ها مدیریت می‌کند.
            </span>
          </div>
        </div>
      </main>

      <footer className="max-w-5xl w-full mx-auto text-center text-[11px] text-slate-400">
        Standalone AI Blog Automation Bot · Powered by Cloudflare Workers &amp; D1
      </footer>
    </div>
  );
}
