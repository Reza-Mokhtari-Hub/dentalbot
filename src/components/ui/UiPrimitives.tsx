import React from "react";
import { Inbox, X } from "lucide-react";

export function StatCard({
  title,
  value,
  subtitle,
  icon: Icon,
  tone = "indigo",
  onClick,
}: {
  title: string;
  value: number | string;
  subtitle?: string;
  icon: React.ComponentType<{ className?: string }>;
  tone?: "indigo" | "emerald" | "amber" | "rose" | "slate";
  onClick?: () => void;
}) {
  const toneClasses: Record<string, string> = {
    indigo: "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300",
    emerald: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
    amber: "bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
    rose: "bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300",
    slate: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  };
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={`text-right w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex items-start justify-between gap-4 transition-colors ${
        onClick ? "hover:border-indigo-400 dark:hover:border-indigo-500 cursor-pointer" : ""
      }`}
    >
      <div className="space-y-1.5 min-w-0">
        <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 truncate">{title}</p>
        <p className="text-2xl font-extrabold text-slate-900 dark:text-white tabular-nums">
          {typeof value === "number" ? value.toLocaleString("fa-IR") : value}
        </p>
        {subtitle && <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">{subtitle}</p>}
      </div>
      <div className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${toneClasses[tone] || toneClasses.indigo}`}>
        <Icon className="w-5 h-5" />
      </div>
    </Tag>
  );
}

export function ToastBanner({
  toast,
  onDismiss,
}: {
  toast: { type: "success" | "error" | "info"; text: string } | null;
  onDismiss: () => void;
}) {
  if (!toast) return null;
  const styles =
    toast.type === "error"
      ? "bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/90 dark:border-rose-800 dark:text-rose-200"
      : toast.type === "info"
      ? "bg-indigo-50 border-indigo-200 text-indigo-800 dark:bg-indigo-950/90 dark:border-indigo-800 dark:text-indigo-200"
      : "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/90 dark:border-emerald-800 dark:text-emerald-200";
  return (
    <div
      role="status"
      className={`fixed bottom-5 left-5 right-5 sm:right-auto sm:max-w-md z-50 px-4 py-3 rounded-xl border shadow-lg flex items-center justify-between gap-3 text-xs font-bold ${styles}`}
      dir="rtl"
    >
      <span className="leading-relaxed">{toast.text}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="بستن اعلان"
        className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  icon: Icon = Inbox,
  action,
}: {
  title: string;
  description: string;
  icon?: React.ComponentType<{ className?: string }>;
  action?: React.ReactNode;
}) {
  return (
    <div className="py-8 px-4 text-center space-y-3">
      <div className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-400 flex items-center justify-center mx-auto">
        <Icon className="w-6 h-6" />
      </div>
      <h3 className="text-sm font-extrabold text-slate-800 dark:text-slate-100">{title}</h3>
      <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">{description}</p>
      {action && <div className="pt-2">{action}</div>}
    </div>
  );
}
