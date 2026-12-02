import { parseJsonResponse } from "../../utils/safety";

export type AutomationSubTab =
  | "overview"
  | "author_connection"
  | "providers"
  | "models"
  | "api_keys"
  | "generation_settings"
  | "prompts"
  | "topics"
  | "schedule"
  | "generate"
  | "articles"
  | "duplicates"
  | "quality"
  | "research"
  | "queue"
  | "activity_logs"
  | "weekly_reports"
  | "monitoring"
  | "security";

export const AUTOMATION_TABS: Array<{
  id: AutomationSubTab;
  number: number;
  label: string;
  group: "control" | "ai" | "editorial" | "pipeline" | "reliability";
}> = [
  { id: "overview", number: 1, label: "داشبورد نمای کلی", group: "control" },
  { id: "author_connection", number: 2, label: "اتصال حساب نویسنده", group: "control" },
  { id: "providers", number: 3, label: "ارائه‌دهندگان AI", group: "ai" },
  { id: "models", number: 4, label: "انتخاب مدل و زنجیره جایگزینی", group: "ai" },
  { id: "api_keys", number: 5, label: "مدیریت کلیدهای API و توکن", group: "ai" },
  { id: "generation_settings", number: 6, label: "تنظیمات تولید مقاله", group: "editorial" },
  { id: "prompts", number: 7, label: "پرامپت جامع تحریریه", group: "editorial" },
  { id: "topics", number: 8, label: "توزیع موضوعات و دسته‌ها", group: "editorial" },
  { id: "schedule", number: 9, label: "زمان‌بندی انتشار و تقویم", group: "editorial" },
  { id: "generate", number: 10, label: "تولید دستی مقاله", group: "pipeline" },
  { id: "articles", number: 11, label: "تاریخچه مقالات", group: "pipeline" },
  { id: "duplicates", number: 12, label: "تشخیص تکراری ۱۰لایه", group: "pipeline" },
  { id: "quality", number: 13, label: "کنترل و ارزیابی کیفیت", group: "pipeline" },
  { id: "research", number: 14, label: "پژوهش و منابع علمی", group: "pipeline" },
  { id: "queue", number: 15, label: "مدیریت صف و خطاهای ناموفق", group: "reliability" },
  { id: "activity_logs", number: 16, label: "گزارش فعالیت و لاگ سیستم", group: "reliability" },
  { id: "weekly_reports", number: 17, label: "گزارش هفتگی عملکرد ربات", group: "reliability" },
  { id: "monitoring", number: 18, label: "مصرف مدل و Failover", group: "reliability" },
  { id: "security", number: 19, label: "احراز هویت و امنیت ربات", group: "reliability" },
];

export const SECTION_GROUPS: Array<{ id: AutomationSubTab | string; group: string; title: string }> = [
  { id: "g1", group: "control", title: "پایش کلی و اتصال نویسنده" },
  { id: "g2", group: "ai", title: "موتور AI و کلیدها" },
  { id: "g3", group: "editorial", title: "راهبرد تحریریه" },
  { id: "g4", group: "pipeline", title: "تولید، پژوهش و کیفیت" },
  { id: "g5", group: "reliability", title: "لاگ‌ها، گزارش هفتگی و امنیت" },
];

export const TASK_TYPE_LABELS: Record<string, { label: string; desc: string }> = {
  topic_planning: { label: "برنامه‌ریزی موضوع (Topic Planning)", desc: "پیشنهاد موضوع بالینی جدید و کوئری انگلیسی پژوهش" },
  research_synthesis: { label: "تلفیق شواهد علمی (Research Synthesis)", desc: "استخراج یافته‌های تاییدشده و محدودیت‌ها از منابع" },
  article_outlining: { label: "طراحی ساختار مقاله (Outlining)", desc: "چیدمان سلسله‌مراتبی تیترهای آموزشی و سئو" },
  article_writing: { label: "نگارش کامل مقاله (Article Writing)", desc: "تولید متن علمی فارسی استاندارد با ساختار بلوکی دنتالفای" },
  article_editing: { label: "بازنویسی و اصلاح خودکار (Editing)", desc: "ارتقای کیفیت مقالات زیر حد نصاب پیش از ارسال" },
  quality_evaluation: { label: "ارزیابی کیفیت ۸بعدی (Quality Eval)", desc: "نمره‌دهی ساختاریافته دقت علمی، وضوح و سئو" },
  medical_evidence_review: { label: "بازبینی شواهد و ایمنی بالینی", desc: "انطباق ادعاهای بالینی با استنادهای تاییدشده" },
  seo_metadata: { label: "سئو و متادیتا (SEO Metadata)", desc: "عنوان سئو، متا دیسکریپشن، اسلاگ و کلیدواژه‌ها" },
  category_classification: { label: "طبقه‌بندی موضوعی (Classification)", desc: "تطبیق موضوع با دسته‌بندی‌های رسمی دنتالفای" },
  duplicate_detection: { label: "تشخیص تشابه معنایی (Dedupe)", desc: "مقایسه مفهومی موضوع برای جلوگیری از هم‌پوشانی" },
  reference_validation: { label: "راستی‌آزمایی استنادها (Citations)", desc: "انطباق رفرنس‌ها با DOI و PMID واقعی" },
};

export const JOB_STATUS_LABELS: Record<string, { label: string; tone: "indigo" | "emerald" | "amber" | "rose" | "slate" }> = {
  scheduled: { label: "زمان‌بندی‌شده", tone: "slate" },
  queued: { label: "در صف انتظار", tone: "slate" },
  starting: { label: "شروع پردازش", tone: "indigo" },
  planning: { label: "انتخاب موضوع", tone: "indigo" },
  researching: { label: "پژوهش علمی", tone: "indigo" },
  outlining: { label: "طراحی ساختار", tone: "indigo" },
  writing: { label: "نگارش مقاله", tone: "indigo" },
  reviewing: { label: "بازبینی علمی", tone: "indigo" },
  revising: { label: "در حال اصلاح", tone: "amber" },
  checking_references: { label: "تایید منابع", tone: "indigo" },
  checking_duplicates: { label: "بررسی تکراری", tone: "indigo" },
  evaluating_quality: { label: "ارزیابی کیفیت", tone: "indigo" },
  ready_for_submission: { label: "آماده ارسال", tone: "indigo" },
  submitting: { label: "ارسال به دنتالفای", tone: "indigo" },
  submitted: { label: "ارسال‌شده", tone: "emerald" },
  completed: { label: "تکمیل‌شده", tone: "emerald" },
  waiting_for_provider: { label: "منتظر مدل/سهمیه", tone: "amber" },
  paused: { label: "متوقف‌شده", tone: "slate" },
  failed: { label: "ناموفق", tone: "rose" },
  cancelled: { label: "لغوشده", tone: "slate" },
};

let inMemorySessionToken = "";
let unauthorizedHandler: (() => void) | null = null;

export function setBotSessionToken(token: string) {
  inMemorySessionToken = token;
}

export function setUnauthorizedHandler(fn: (() => void) | null) {
  unauthorizedHandler = fn;
}

function getApiBase(): string {
  const configured = String((import.meta as any)?.env?.VITE_WORKER_API_BASE_URL || "").trim();
  return configured ? configured.replace(/\/+$/, "") : "";
}

export async function autoApi<T = any>(
  subPath: string,
  options: { method?: string; body?: unknown; skipAuthRedirect?: boolean } = {}
): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  const normalizedPath = subPath.startsWith("/api/")
    ? subPath
    : subPath === "/health"
    ? "/health"
    : `/api/v1${subPath.startsWith("/") ? subPath : `/${subPath}`}`;

  const url = `${getApiBase()}${normalizedPath}`;
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (inMemorySessionToken) {
    headers.Authorization = `Bearer ${inMemorySessionToken}`;
  }

  const res = await fetch(url, {
    method: options.method || "GET",
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (res.status === 401 && !options.skipAuthRedirect && inMemorySessionToken && unauthorizedHandler) {
    inMemorySessionToken = "";
    unauthorizedHandler();
  }

  const data = await parseJsonResponse<any>(res);
  return {
    ok: res.ok,
    status: res.status,
    data,
    error: !res.ok ? data?.error || `خطای ارتباط (${res.status})` : undefined,
  };
}

export async function downloadBotFile(subPath: string, fallbackFilename: string): Promise<{ ok: boolean; error?: string }> {
  const normalizedPath = subPath.startsWith("/api/")
    ? subPath
    : `/api/v1${subPath.startsWith("/") ? subPath : `/${subPath}`}`;
  const url = `${getApiBase()}${normalizedPath}`;
  const headers: Record<string, string> = {};
  if (inMemorySessionToken) {
    headers.Authorization = `Bearer ${inMemorySessionToken}`;
  }

  const res = await fetch(url, { method: "GET", headers });
  if (!res.ok) {
    const errData = await parseJsonResponse<any>(res);
    return { ok: false, error: errData?.error || `خطا در دریافت فایل (${res.status})` };
  }

  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = fallbackFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  return { ok: true };
}
