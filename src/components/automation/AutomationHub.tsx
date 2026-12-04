import React from "react";
import {
  Activity,
  AlertTriangle,
  Award,
  BarChart3,
  BookOpen,
  Bot,
  CalendarClock,
  ClipboardList,
  Cpu,
  FileSearch,
  FileText,
  FlaskConical,
  HardDrive,
  History,
  Key,
  Layers,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  RefreshCw,
  Scale,
  ScanSearch,
  Settings2,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Sun,
  UserCheck,
  Workflow,
  X,
} from "lucide-react";
import type { BotUser } from "../BotLoginView";
import { AUTOMATION_TABS, SECTION_GROUPS, autoApi, type AutomationSubTab } from "./automationApi";
import { OverviewModule } from "./OverviewModule";
import { AuthorConnectionModule } from "./AuthorConnectionModule";
import { ProvidersAndModelsModule } from "./ProvidersAndModelsModule";
import { ModelAuditModule } from "./ModelAuditModule";
import { AiTestCenterModule } from "./AiTestCenterModule";
import { TaskRoutingModule } from "./TaskRoutingModule";
import { EditorialStrategyModule } from "./EditorialStrategyModule";
import { JobsAndReportsModule } from "./JobsAndReportsModule";
import { ActivityLogsModule } from "./ActivityLogsModule";
import { WeeklyReportsModule } from "./WeeklyReportsModule";
import { StorageCleanupModule } from "./StorageCleanupModule";

export interface AutomationHubProps {
  currentUser: BotUser;
  onUserUpdated: (user: BotUser) => void;
  onLogout: () => Promise<void>;
  darkMode: boolean;
  onToggleDark: () => void;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

const TAB_ICONS: Record<AutomationSubTab, React.ComponentType<{ className?: string }>> = {
  overview: LayoutDashboard,
  author_connection: UserCheck,
  providers: Layers,
  models: Cpu,
  model_audit: ScanSearch,
  test_center: FlaskConical,
  task_routing: Workflow,
  api_keys: Key,
  generation_settings: SlidersHorizontal,
  prompts: FileText,
  topics: Scale,
  schedule: CalendarClock,
  generate: Sparkles,
  articles: History,
  duplicates: FileSearch,
  quality: Award,
  research: BookOpen,
  queue: AlertTriangle,
  activity_logs: ClipboardList,
  weekly_reports: BarChart3,
  monitoring: Activity,
  storage_cleanup: HardDrive,
  cleanup_settings: SlidersHorizontal,
  security: Shield,
};

export function AutomationHub({
  currentUser,
  onUserUpdated,
  onLogout,
  darkMode,
  onToggleDark,
  showToast,
}: AutomationHubProps) {
  const [subTab, setSubTab] = React.useState<AutomationSubTab>("overview");
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const [overview, setOverview] = React.useState<any>(null);
  const [settings, setSettings] = React.useState<any>(null);
  const [loading, setLoading] = React.useState(true);

  const refreshAll = React.useCallback(async () => {
    setLoading(true);
    const [ovRes, setRes] = await Promise.all([autoApi("/overview"), autoApi("/settings")]);
    if (ovRes.ok) setOverview(ovRes.data?.overview || null);
    if (setRes.ok) setSettings(setRes.data?.settings || null);
    setLoading(false);
  }, []);

  React.useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const activeTabMeta = AUTOMATION_TABS.find((t) => t.id === subTab) || AUTOMATION_TABS[0];

  const handleSelectTab = (id: AutomationSubTab) => {
    setSubTab(id);
    setMobileMenuOpen(false);
  };

  const renderSidebarContent = () => (
    <div className="flex flex-col h-full">
      {/* Brand Block */}
      <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0">
            <Bot className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-black text-slate-900 dark:text-white truncate">ربات تحریریه دنتالفای</p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">Cloudflare Worker Bot</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="lg:hidden p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
          aria-label="بستن منو"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* 24 Sections Navigation */}
      <nav aria-label="بخش‌های ۲۴گانه ربات اتوماسیون" className="flex-1 overflow-y-auto p-3 space-y-4">
        {SECTION_GROUPS.map((grp) => {
          const items = AUTOMATION_TABS.filter((t) => t.group === grp.group);
          return (
            <div key={grp.group} className="space-y-1">
              <p className="px-2.5 text-[10px] font-extrabold text-slate-400 dark:text-slate-500">
                {grp.title}
              </p>
              {items.map((item) => {
                const Icon = TAB_ICONS[item.id] || Settings2;
                const active = subTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectTab(item.id)}
                    className={`w-full text-right px-2.5 py-2 rounded-xl text-xs font-bold flex items-center justify-between gap-2 transition-colors cursor-pointer whitespace-nowrap ${
                      active
                        ? "bg-indigo-600 text-white"
                        : "text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/80"
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Icon className="w-4 h-4 shrink-0" />
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span
                      className={`text-[10px] tabular-nums shrink-0 ${
                        active ? "text-indigo-200" : "text-slate-400"
                      }`}
                    >
                      {item.number.toLocaleString("fa-IR")}
                    </span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>

      {/* Operator Footer */}
      <div className="p-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
        <div className="px-2 py-1">
          <p className="text-xs font-extrabold text-slate-800 dark:text-slate-200 truncate">
            {currentUser.displayName}
          </p>
          <p className="text-[11px] font-mono text-slate-400 truncate" dir="ltr">
            @{currentUser.username}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void onLogout()}
          className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 dark:hover:bg-rose-950/30 dark:hover:text-rose-300 text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors"
        >
          <LogOut className="w-3.5 h-3.5" />
          خروج از کنسول ربات
        </button>
      </div>
    </div>
  );

  return (
    <div dir="rtl" className="min-h-screen bg-slate-50 dark:bg-[#090d16] text-slate-900 dark:text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-72 shrink-0 bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 sticky top-0 h-screen">
        {renderSidebarContent()}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-72 max-w-[85vw] bg-white dark:bg-slate-900 h-full border-l border-slate-200 dark:border-slate-800 shadow-xl">
            {renderSidebarContent()}
          </div>
          <div
            className="flex-1 bg-slate-950/60"
            onClick={() => setMobileMenuOpen(false)}
          />
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Utility Header */}
        <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3.5 flex items-center justify-between gap-3 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="باز کردن فهرست بخش‌ها"
              className="lg:hidden p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer shrink-0"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              <h1 className="text-sm sm:text-base font-black text-slate-900 dark:text-white truncate">
                {activeTabMeta.label}
              </h1>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                بخش {activeTabMeta.number.toLocaleString("fa-IR")} از {AUTOMATION_TABS.length.toLocaleString("fa-IR")} · اتصال: {settings?.dentalfy_base_url || "https://dentalfy.ir"}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleSelectTab("generate")}
              className="hidden sm:flex px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Sparkles className="w-3.5 h-3.5" />
              تولید مقاله
            </button>
            <button
              type="button"
              onClick={() => void refreshAll()}
              aria-label="بروزرسانی داده‌ها"
              className="p-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={onToggleDark}
              aria-label="تغییر تم روشن یا تاریک"
              className="p-2 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl cursor-pointer"
            >
              {darkMode ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-600" />}
            </button>
          </div>
        </header>

        {/* Active Module Workspace */}
        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto">
          {subTab === "overview" && (
            <OverviewModule
              overview={overview}
              settings={settings}
              onRefresh={refreshAll}
              onNavigateTab={handleSelectTab}
              onOpenGenerateModal={() => handleSelectTab("generate")}
              showToast={showToast}
            />
          )}

          {subTab === "author_connection" && (
            <AuthorConnectionModule
              onRefreshOverview={refreshAll}
              onNavigateTab={handleSelectTab}
              showToast={showToast}
            />
          )}

          {(subTab === "providers" || subTab === "models" || subTab === "api_keys") && (
            <ProvidersAndModelsModule
              mode={subTab}
              settings={settings}
              onRefreshOverview={refreshAll}
              onNavigateTab={handleSelectTab}
              showToast={showToast}
            />
          )}

          {subTab === "model_audit" && (
            <ModelAuditModule
              onRefreshOverview={refreshAll}
              showToast={showToast}
            />
          )}

          {subTab === "test_center" && (
            <AiTestCenterModule
              onRefreshOverview={refreshAll}
              showToast={showToast}
            />
          )}

          {subTab === "task_routing" && (
            <TaskRoutingModule
              onRefreshOverview={refreshAll}
              showToast={showToast}
            />
          )}

          {(subTab === "generation_settings" ||
            subTab === "prompts" ||
            subTab === "topics" ||
            subTab === "schedule") && (
            <EditorialStrategyModule
              mode={subTab}
              settings={settings}
              onRefreshOverview={refreshAll}
              showToast={showToast}
            />
          )}

          {subTab === "activity_logs" && (
            <ActivityLogsModule
              onRefreshOverview={refreshAll}
              showToast={showToast}
            />
          )}

          {subTab === "weekly_reports" && (
            <WeeklyReportsModule
              onRefreshOverview={refreshAll}
              showToast={showToast}
            />
          )}

          {(subTab === "storage_cleanup" || subTab === "cleanup_settings") && (
            <StorageCleanupModule
              mode={subTab}
              onRefreshOverview={refreshAll}
              onNavigateTab={handleSelectTab}
              showToast={showToast}
            />
          )}

          {(subTab === "generate" ||
            subTab === "articles" ||
            subTab === "duplicates" ||
            subTab === "quality" ||
            subTab === "research" ||
            subTab === "queue" ||
            subTab === "monitoring" ||
            subTab === "security") && (
            <JobsAndReportsModule
              mode={subTab}
              settings={settings}
              currentUser={currentUser}
              onUserUpdated={onUserUpdated}
              onLogout={onLogout}
              onRefreshOverview={refreshAll}
              onNavigateTab={handleSelectTab}
              showToast={showToast}
            />
          )}
        </main>
      </div>
    </div>
  );
}
