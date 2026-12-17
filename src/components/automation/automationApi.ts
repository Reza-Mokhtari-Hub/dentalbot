import { parseJsonResponse } from "../../utils/safety";

export type AutomationSubTab =
  | "overview"
  | "author_connection"
  | "providers"
  | "models"
  | "model_audit"
  | "test_center"
  | "task_routing"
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
  | "storage_cleanup"
  | "cleanup_settings"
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
  { id: "models", number: 4, label: "مدل‌ها و زنجیره جایگزینی", group: "ai" },
  { id: "model_audit", number: 5, label: "ممیزی و پاکسازی مدل‌ها", group: "ai" },
  { id: "test_center", number: 6, label: "مرکز تست ۳سطحی AI", group: "ai" },
  { id: "task_routing", number: 7, label: "مسیریابی وظایف و امتیازدهی", group: "ai" },
  { id: "api_keys", number: 8, label: "مدیریت کلیدهای API و توکن", group: "ai" },
  { id: "generation_settings", number: 9, label: "تنظیمات تولید مقاله", group: "editorial" },
  { id: "prompts", number: 10, label: "پرامپت جامع تحریریه", group: "editorial" },
  { id: "topics", number: 11, label: "توزیع موضوعات و دسته‌ها", group: "editorial" },
  { id: "schedule", number: 12, label: "زمان‌بندی انتشار و تقویم", group: "editorial" },
  { id: "generate", number: 13, label: "تولید دستی مقاله", group: "pipeline" },
  { id: "articles", number: 14, label: "تاریخچه مقالات", group: "pipeline" },
  { id: "duplicates", number: 15, label: "تشخیص تکراری ۱۰لایه", group: "pipeline" },
  { id: "quality", number: 16, label: "کنترل و ارزیابی کیفیت", group: "pipeline" },
  { id: "research", number: 17, label: "پژوهش و منابع علمی", group: "pipeline" },
  { id: "queue", number: 18, label: "مدیریت صف و خطاهای ناموفق", group: "reliability" },
  { id: "activity_logs", number: 19, label: "گزارش فعالیت و لاگ سیستم", group: "reliability" },
  { id: "weekly_reports", number: 20, label: "گزارش هفتگی عملکرد ربات", group: "reliability" },
  { id: "monitoring", number: 21, label: "مصرف مدل و Failover", group: "reliability" },
  { id: "storage_cleanup", number: 22, label: "فضای دیتابیس و پاکسازی", group: "reliability" },
  { id: "cleanup_settings", number: 23, label: "تنظیمات پاکسازی و نگهداری", group: "reliability" },
  { id: "security", number: 24, label: "احراز هویت و امنیت ربات", group: "reliability" },
];

export const SECTION_GROUPS: Array<{ id: AutomationSubTab | string; group: string; title: string }> = [
  { id: "g1", group: "control", title: "پایش کلی و اتصال نویسنده" },
  { id: "g2", group: "ai", title: "موتور AI، ممیزی و تست" },
  { id: "g3", group: "editorial", title: "راهبرد تحریریه" },
  { id: "g4", group: "pipeline", title: "تولید، پژوهش و کیفیت" },
  { id: "g5", group: "reliability", title: "لاگ‌ها، فضا، پاکسازی و امنیت" },
];

export const TASK_TYPE_LABELS: Record<string, { label: string; desc: string }> = {
  topic_selection: { label: "انتخاب موضوع (Topic Selection)", desc: "پیشنهاد موضوع بالینی جدید و کوئری انگلیسی پژوهش" },
  research: { label: "تلفیق پژوهش علمی (Research)", desc: "استخراج یافته‌های تاییدشده و محدودیت‌ها از منابع" },
  article_outline: { label: "طراحی ساختار مقاله (Outline)", desc: "چیدمان سلسله‌مراتبی تیترهای آموزشی و سئو" },
  article_drafting: { label: "نگارش مقاله (Article Drafting)", desc: "تولید متن علمی فارسی استاندارد با ساختار بلوکی دنتالفای" },
  article_expansion: { label: "توسعه و بسط بخش‌ها (Expansion)", desc: "غنی‌سازی عمق علمی و جزئیات بالینی بخش‌های مقاله" },
  article_rewriting: { label: "بازنویسی و اصلاح خودکار (Rewriting)", desc: "ارتقای کیفیت مقالات زیر حد نصاب پیش از ارسال" },
  seo_optimization: { label: "بهینه‌سازی سئو (SEO Optimization)", desc: "عنوان سئو، متا دیسکریپشن، اسلاگ و کلیدواژه‌ها" },
  title_generation: { label: "تولید عنوان (Title Generation)", desc: "عنوان علمی دقیق، جذاب و استاندارد برای سئو" },
  meta_description: { label: "تولید متا دیسکریپشن (Meta Description)", desc: "خلاصه استاندارد موتورهای جستجو به زبان فارسی" },
  faq_generation: { label: "تولید سوالات متداول (FAQ Generation)", desc: "پرسش و پاسخ‌های بالینی کاربردی برای بیماران و دانشجویان" },
  content_review: { label: "بازبینی جامع محتوا (Content Review)", desc: "ارزیابی ۸بعدی کیفیت علمی، وضوح و ساختار" },
  fact_checking: { label: "راستی‌آزمایی علمی (Fact Checking)", desc: "انطباق گزاره‌ها با یافته‌های معتبر دندانپزشکی" },
  medical_accuracy_review: { label: "بازبینی دقت بالینی (Medical Review)", desc: "انطباق ادعاهای بالینی با ایمنی بیمار و شواهد" },
  persian_language_review: { label: "بازبینی زبان فارسی (Persian Review)", desc: "کنترل فصاحت، نگارش معیار و اصطلاحات تخصصی فارسی" },
  duplicate_detection: { label: "تشخیص تشابه معنایی (Dedupe)", desc: "مقایسه مفهومی موضوع برای جلوگیری از هم‌پوشانی" },
  category_classification: { label: "طبقه‌بندی موضوعی (Classification)", desc: "تطبیق موضوع با دسته‌بندی‌های رسمی دنتالفای" },
  reference_validation: { label: "راستی‌آزمایی استنادها (Citations)", desc: "انطباق رفرنس‌ها با DOI و PMID واقعی" },
  quality_evaluation: { label: "ارزیابی کیفیت ۸بعدی (Quality Eval)", desc: "نمره‌دهی ساختاریافته دقت علمی، وضوح و سئو" },
  final_article_validation: { label: "تایید نهایی پیش از انتشار (Final Validation)", desc: "کنترل نهایی تمام بلوک‌ها، متادیتا و سیاست‌های تحریریه" },
  image_query_generation: { label: "تولید کوئری هوشمند تصویر (Image Queries)", desc: "تبدیل عنوان و تیترهای مقاله به کلیدواژه‌های تخصصی انگلیسی تصویر" },
  image_relevance_check: { label: "ارزیابی بصری تناسب تصویر (Vision Check)", desc: "بررسی تناسب تصویر بالینی/آموزشی با موضوع بخش با مدل بینایی" },
  // Legacy alias keys
  topic_planning: { label: "برنامه‌ریزی موضوع (Topic Planning)", desc: "معادل legacy انتخاب موضوع" },
  research_synthesis: { label: "تلفیق شواهد علمی (Research Synthesis)", desc: "معادل legacy پژوهش علمی" },
  article_outlining: { label: "طراحی ساختار مقاله (Outlining)", desc: "معادل legacy طراحی ساختار" },
  article_writing: { label: "نگارش کامل مقاله (Article Writing)", desc: "معادل legacy نگارش مقاله" },
  article_editing: { label: "بازنویسی و اصلاح خودکار (Editing)", desc: "معادل legacy بازنویسی مقاله" },
  medical_evidence_review: { label: "بازبینی شواهد و ایمنی بالینی", desc: "معادل legacy بازبینی دقت بالینی" },
  seo_metadata: { label: "سئو و متادیتا (SEO Metadata)", desc: "معادل legacy بهینه‌سازی سئو" },
};

export type BadgeTone = "emerald" | "indigo" | "amber" | "rose" | "slate";

export const AUDIT_CLASSIFICATION_META: Record<string, { label: string; tone: BadgeTone }> = {
  VERIFIED_HEALTHY: { label: "سالم و تاییدشده", tone: "emerald" },
  HEALTHY_BUT_UNTESTED_FOR_SOME_TASKS: { label: "سالم (برخی وظایف تست‌نشده)", tone: "indigo" },
  DEGRADED: { label: "ناپایدار / افت عملکرد", tone: "amber" },
  TEMPORARILY_UNAVAILABLE: { label: "موقتاً خارج از دسترس", tone: "amber" },
  RATE_LIMITED: { label: "محدودیت نرخ (429)", tone: "amber" },
  QUOTA_EXHAUSTED: { label: "اتمام سهمیه / اعتبار", tone: "rose" },
  AUTHENTICATION_FAILED: { label: "خطای احراز هویت کلید", tone: "rose" },
  MODEL_NOT_FOUND: { label: "یافت نشد (404)", tone: "rose" },
  MODEL_DEPRECATED: { label: "منسوخ‌شده", tone: "rose" },
  MODEL_UNSUPPORTED: { label: "پشتیبانی‌نشده", tone: "rose" },
  MODEL_INCOMPATIBLE: { label: "ناسازگار با وظایف", tone: "rose" },
  MODEL_DUPLICATE: { label: "تکراری", tone: "slate" },
  INVALID_CONFIGURATION: { label: "پیکربندی نامعتبر", tone: "rose" },
  CONFIGURATION_MISSING: { label: "نیازمند پیکربندی (Workers AI)", tone: "amber" },
  UNKNOWN: { label: "نامشخص / نیازمند تست", tone: "slate" },
};

export const TEST_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  PASSED: { label: "موفق (PASSED)", tone: "emerald" },
  PARTIALLY_PASSED: { label: "موفق نسبی", tone: "amber" },
  FAILED: { label: "ناموفق", tone: "rose" },
  CONFIGURATION_MISSING: { label: "پیکربندی‌نشده", tone: "amber" },
  UNSUPPORTED: { label: "پشتیبانی‌نشده", tone: "slate" },
  RATE_LIMITED: { label: "محدودیت نرخ", tone: "amber" },
  QUOTA_EXHAUSTED: { label: "اتمام سهمیه", tone: "rose" },
  SKIPPED: { label: "ردشده / کش", tone: "slate" },
  NOT_TESTED: { label: "تست‌نشده", tone: "slate" },
};

export const HEALTH_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  healthy: { label: "سالم", tone: "emerald" },
  degraded: { label: "افت عملکرد", tone: "amber" },
  rate_limited: { label: "محدودیت نرخ", tone: "amber" },
  cooldown: { label: "دوره انتظار", tone: "amber" },
  quota_exhausted: { label: "اتمام سهمیه", tone: "rose" },
  unavailable: { label: "خارج از دسترس", tone: "rose" },
  temporarily_unavailable: { label: "موقتاً ناموجود", tone: "rose" },
  deprecated: { label: "منسوخ / حذف‌شده", tone: "rose" },
  auth_failed: { label: "خطای کلید", tone: "rose" },
  invalid_config: { label: "تنظیم نامعتبر", tone: "rose" },
  configuration_missing: { label: "پیکربندی‌نشده", tone: "amber" },
  unknown: { label: "تست‌نشده", tone: "slate" },
};

export interface ProviderApiKeyItem {
  id: string;
  providerId: string;
  label: string;
  keyMask: string;
  keyVersion: number;
  priorityOrder: number;
  isEnabled: boolean;
  healthStatus:
    | "unknown"
    | "healthy"
    | "rate_limited"
    | "quota_exhausted"
    | "credits_exhausted"
    | "auth_failed"
    | "temporarily_unavailable";
  cooldownUntil: string | null;
  consecutiveFailures: number;
  dailyFailures: number;
  rateLimitEvents: number;
  successCount: number;
  failureCount: number;
  lastUsedAt: string | null;
  lastSuccessAt: string | null;
  lastTestedAt: string | null;
  lastErrorCode: number | null;
  lastErrorCategory: string | null;
  lastErrorMessage: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  isVirtualLegacy?: boolean;
}

export const KEY_HEALTH_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  healthy: { label: "سالم و آماده", tone: "emerald" },
  unknown: { label: "آماده (تست‌نشده)", tone: "slate" },
  rate_limited: { label: "محدودیت نرخ (در انتظار)", tone: "amber" },
  quota_exhausted: { label: "اتمام سهمیه", tone: "rose" },
  credits_exhausted: { label: "اتمام اعتبار", tone: "rose" },
  auth_failed: { label: "خطای احراز هویت کلید", tone: "rose" },
  temporarily_unavailable: { label: "اختلال موقت", tone: "amber" },
};

export const QUOTA_STATE_META: Record<string, { label: string; tone: BadgeTone }> = {
  AVAILABLE: { label: "آماده", tone: "emerald" },
  RATE_LIMITED: { label: "محدودیت نرخ", tone: "amber" },
  QUOTA_EXHAUSTED: { label: "سهمیه تمام", tone: "rose" },
  RESET_PENDING: { label: "در انتظار بازیابی", tone: "amber" },
  UNKNOWN: { label: "نامشخص", tone: "slate" },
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
  needs_review: { label: "نیازمند بررسی انسانی", tone: "amber" },
  failed_quality_threshold: { label: "مسدودشده توسط گیت کیفیت", tone: "rose" },
  submission_pending_verification: { label: "در انتظار تایید ثبت دنتالفای", tone: "amber" },
  submission_verification_failed: { label: "خطای تایید وجود مقاله در دنتالفای", tone: "rose" },
  submission_failed: { label: "خطای ارسال به دنتالفای", tone: "rose" },
  cancelled: { label: "لغوشده", tone: "slate" },
};

export const SUBMISSION_VERIFICATION_LABELS: Record<string, { label: string; tone: "emerald" | "amber" | "rose" | "slate" }> = {
  verified: { label: "تاییدشده در دیتابیس دنتالفای", tone: "emerald" },
  submission_pending_verification: { label: "در انتظار تایید نهایی", tone: "amber" },
  submission_verification_failed: { label: "در دنتالفای یافت نشد", tone: "rose" },
  submission_failed: { label: "ارسال ناموفق", tone: "rose" },
  blocked_quality_threshold: { label: "مسدودشده به‌دلیل کیفیت زیر حد نصاب", tone: "rose" },
};

export const STEP_EXECUTION_TYPE_LABELS: Record<string, string> = {
  ai_model: "مدل هوش مصنوعی (AI)",
  external_research_api: "جستجوی APIهای علمی (PubMed / Europe PMC / Crossref / OpenAlex)",
  local_evaluation: "ارزیابی منطقی و قوانین داخلی",
  dentalfy_api: "ارتباط با API دنتالفای",
  database_io: "پردازش و ذخیره‌سازی دیتابیس",
  pending: "در انتظار تخصیص",
};

export const STEP_EXECUTION_STATE_META: Record<string, { label: string; tone: BadgeTone }> = {
  waiting: { label: "در انتظار شروع", tone: "slate" },
  queued: { label: "در صف ادامه", tone: "indigo" },
  running: { label: "در حال اجرا", tone: "indigo" },
  waiting_for_provider: { label: "منتظر پاسخ ارائه‌دهنده AI", tone: "amber" },
  waiting_for_db: { label: "منتظر عملیات دیتابیس", tone: "indigo" },
  retrying: { label: "تلاش مجدد / Failover", tone: "amber" },
  recoverable_failure: { label: "خطای قابل بازیابی", tone: "amber" },
  permanently_failed: { label: "خطای دائمی", tone: "rose" },
  completed: { label: "تکمیل‌شده", tone: "emerald" },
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

export interface MediaUploadPreflight {
  canUpload: boolean;
  authMode: "author_session" | "automation_token";
  connectionStatus: string;
  authorEmail?: string;
  authorName?: string;
  errorCode?: string;
  message: string;
  actionHint?: string;
}

export interface ProviderImageDiagnostics {
  provider: string;
  queriesUsed: string[];
  candidatesFound: number;
  rejectedCount: number;
  rejectionReasons: string[];
  downloadErrors: string[];
  uploadErrors: string[];
  succeededCount: number;
}

export interface SectionWordCountItem {
  heading: string;
  targetWords?: number;
  wordCount: number;
  minRecommendedWords: number;
  isThin: boolean;
  writerModel?: string;
  expansionCount?: number;
  finishReason?: string | null;
  acceptedShortAfterExpansions?: boolean;
  isReserveSection?: boolean;
}

export interface EffectiveDepthConfig {
  depth: string;
  targetWords: number;
  minWords: number;
  sectionCount: number;
  wordsPerSection?: number;
  promptVersionNumber?: number | null;
  promptVersionId?: string | null;
  sources?: {
    depth?: string;
    targetWords?: string;
    minWords?: string;
    sectionCount?: string;
  };
}

export interface TerminologyFlagItem {
  term?: string;
  english?: string;
  issue?: string;
  type?: string;
  suggestion?: string;
  excerpt?: string;
}

export interface TopicCandidateItem {
  title?: string;
  englishQuery?: string;
  clinicalAngle?: string;
  specificityScore?: number;
  duplicateScore?: number;
  selected?: boolean;
  rejectedReason?: string | null;
}

export interface OutlineValidationSummary {
  valid?: boolean;
  h2Count?: number;
  requiredSections?: number;
  reserveCount?: number;
  errors?: string[];
  warnings?: string[];
}

export interface ModelDecisionEvent {
  stage?: string;
  taskKey?: string;
  providerId?: string;
  modelId?: string;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  isIndependentReview?: boolean;
  selectionSource?: string | null;
  timestamp?: string;
}

export interface AiCallEventItem {
  stage?: string;
  taskKey?: string;
  providerId?: string;
  modelId?: string;
  latencyMs?: number;
  finishReason?: string | null;
  wordCount?: number;
  success?: boolean;
  error?: string | null;
  timestamp?: string;
}

export interface QuickWriterTestResult {
  success: boolean;
  error?: string;
  modelName: string;
  providerId: string;
  providerName: string;
  modelId: string;
  requestedWords: number;
  minAcceptableWords?: number;
  generatedWords: number;
  lengthRatio: number;
  lengthObedienceRatio?: number;
  glossaryAccuracy?: number | null;
  terminologyErrorCount?: number;
  terminologyFlags?: TerminologyFlagItem[];
  meetsThreshold80: boolean;
  durationMs: number;
  finishReason: string | null;
  outputText: string;
  candidateIndex: number;
  totalCandidates: number;
  hasNextCandidate: boolean;
}

export async function runQuickWriterTest(payload?: {
  candidateIndex?: number;
  providerId?: string;
  modelId?: string;
  topic?: string;
}) {
  return autoApi<QuickWriterTestResult>("/ai/quick-writer-test", {
    method: "POST",
    body: payload || {},
  });
}

export async function retryJobExpansion(
  jobId: string,
  options?: { waitForCompletion?: boolean }
) {
  return autoApi<{
    success: boolean;
    jobId: string;
    expansionRetryCount?: number;
    queueId?: string;
    status?: string;
    dispatchedVia?: string;
    error?: string;
  }>(`/jobs/${encodeURIComponent(jobId)}/retry-expansion`, {
    method: "POST",
    body: { waitForCompletion: Boolean(options?.waitForCompletion) },
  });
}

export async function fetchMediaPreflight() {
  return autoApi<{
    success: boolean;
    preflight: MediaUploadPreflight;
  }>("/media/preflight");
}

export async function retryJobFeaturedImage(
  jobId: string,
  options?: { forceNew?: boolean }
) {
  return autoApi<{
    success: boolean;
    jobId: string;
    postId?: string;
    coverImage?: string;
    coverImageAlt?: string;
    dentalfyMediaId?: string;
    inlineImagesCount?: number;
    preflight?: MediaUploadPreflight;
    imageDiagnostics?: ProviderImageDiagnostics[];
    remotePostUpdated?: boolean;
    uploadedToMedia?: boolean;
    imageWorkflow?: any;
    message?: string;
    error?: string;
  }>(`/jobs/${encodeURIComponent(jobId)}/retry-image`, {
    method: "POST",
    body: { forceNew: Boolean(options?.forceNew) },
  });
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
