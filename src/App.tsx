import React from "react";
import { BotLoginView, type BotUser } from "./components/BotLoginView";
import { AutomationHub } from "./components/automation/AutomationHub";
import { autoApi, setBotSessionToken, setUnauthorizedHandler } from "./components/automation/automationApi";
import { ToastBanner } from "./components/ui/UiPrimitives";

export default function App() {
  const [darkMode, setDarkMode] = React.useState(false);
  const [checkingAuth, setCheckingAuth] = React.useState(true);
  const [setupRequired, setSetupRequired] = React.useState(false);
  const [currentUser, setCurrentUser] = React.useState<BotUser | null>(null);
  const [toast, setToast] = React.useState<{ type: "success" | "error" | "info"; text: string } | null>(null);

  React.useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add("dark");
    else root.classList.remove("dark");
  }, [darkMode]);

  const showToast = React.useCallback((text: string, type: "success" | "error" | "info" = "info") => {
    setToast({ text, type });
  }, []);

  React.useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const checkStatus = React.useCallback(async () => {
    setCheckingAuth(true);
    const res = await autoApi<{
      setupRequired: boolean;
      authenticated: boolean;
      user: BotUser | null;
    }>("/auth/status", { skipAuthRedirect: true });
    if (res.ok && res.data) {
      setSetupRequired(Boolean(res.data.setupRequired));
      if (!res.data.authenticated) {
        setBotSessionToken("");
        setCurrentUser(null);
      } else {
        setCurrentUser(res.data.user);
      }
    }
    setCheckingAuth(false);
  }, []);

  React.useEffect(() => {
    setUnauthorizedHandler(() => {
      setBotSessionToken("");
      setCurrentUser(null);
      showToast("نشست شما منقضی شد. لطفاً دوباره وارد شوید.", "error");
      void checkStatus();
    });
    void checkStatus();
    return () => setUnauthorizedHandler(null);
  }, [checkStatus, showToast]);

  const handleAuthenticated = ({ sessionToken, user }: { sessionToken: string; user: BotUser }) => {
    setBotSessionToken(sessionToken);
    setSetupRequired(false);
    setCurrentUser(user);
    showToast(`خوش آمدید، ${user.displayName}`, "success");
  };

  const handleLogout = async () => {
    await autoApi("/auth/logout", { method: "POST", skipAuthRedirect: true });
    setBotSessionToken("");
    setCurrentUser(null);
    showToast("از کنسول ربات خارج شدید.", "info");
    await checkStatus();
  };

  if (checkingAuth) {
    return (
      <div
        dir="rtl"
        className="min-h-screen bg-slate-50 dark:bg-[#090d16] text-slate-700 dark:text-slate-300 flex items-center justify-center text-xs font-bold"
      >
        در حال بررسی وضعیت احراز هویت کنسول ربات...
      </div>
    );
  }

  return (
    <>
      {currentUser ? (
        <AutomationHub
          currentUser={currentUser}
          onUserUpdated={setCurrentUser}
          onLogout={handleLogout}
          darkMode={darkMode}
          onToggleDark={() => setDarkMode((v) => !v)}
          showToast={showToast}
        />
      ) : (
        <BotLoginView
          setupRequired={setupRequired}
          darkMode={darkMode}
          onToggleDark={() => setDarkMode((v) => !v)}
          onAuthenticated={handleAuthenticated}
        />
      )}
      <ToastBanner toast={toast} onDismiss={() => setToast(null)} />
    </>
  );
}
