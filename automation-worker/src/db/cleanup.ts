import { hasColumn, hasTable } from "../ai/config.ts";
import { parseDbUtc } from "../ai/health.ts";
import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import { getZonedParts, isValidIanaTimezone } from "../scheduler/engine.ts";
import type { D1DatabaseLike } from "../types.ts";

// ============================================================================
// ALLOWLISTED CLEANUP CATEGORIES & PROTECTED SYSTEM TABLES
// ============================================================================

export const CLEANUP_CATEGORY_KEYS = [
  "completed_jobs",
  "failed_jobs",
  "execution_logs",
  "error_logs",
  "quality_reports",
  "notification_history",
  "activity_logs",
  "audit_events",
  "completed_task_records",
  "temporary_records",
] as const;

export type CleanupCategoryKey = (typeof CLEANUP_CATEGORY_KEYS)[number];

export const CLEANUP_SCHEDULE_FREQUENCIES = [
  "daily",
  "weekly",
  "every_12_hours",
  "every_6_hours",
] as const;

export type CleanupScheduleFrequency = (typeof CLEANUP_SCHEDULE_FREQUENCIES)[number];

export type CleanupExecutionStatus =
  | "running"
  | "paused"
  | "completed"
  | "partially_completed"
  | "failed"
  | "cancelled";

export interface CleanupCategoryPolicy {
  key: CleanupCategoryKey;
  label: string;
  labelFa: string;
  descriptionFa: string;
  enabled: boolean;
  retentionDays: number;
  minAgeDays: number;
  maxBatchSize: number;
  manualAllowed: boolean;
  autoAllowed: boolean;
  affectedTables: string[];
}

export const DEFAULT_CATEGORY_POLICIES: Record<CleanupCategoryKey, CleanupCategoryPolicy> = {
  completed_jobs: {
    key: "completed_jobs",
    label: "Completed Jobs",
    labelFa: "جاب‌های تکمیل‌شده",
    descriptionFa: "جاب‌های تکمیل‌شده و ارسال‌شده قدیمی (به‌جز موارد تاییدنشده یا درگیر در تداوم/تقویم)",
    enabled: true,
    retentionDays: 30,
    minAgeDays: 7,
    maxBatchSize: 50,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: ["article_jobs"],
  },
  failed_jobs: {
    key: "failed_jobs",
    label: "Failed Jobs",
    labelFa: "جاب‌های ناموفق و لغوشده",
    descriptionFa: "جاب‌های پایان‌یافته با خطا یا لغوشده بدون نیاز به بازیابی (جاب‌های متوقف‌شده و در انتظار ارائه‌دهنده محافظت می‌شوند)",
    enabled: true,
    retentionDays: 14,
    minAgeDays: 3,
    maxBatchSize: 50,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: ["article_jobs"],
  },
  execution_logs: {
    key: "execution_logs",
    label: "Execution Logs",
    labelFa: "لاگ‌های اجرای پایپ‌لاین",
    descriptionFa: "رکوردهای قدیمی جدول job_logs غیرمرتبط با جاب‌های فعال یا در حال بازیابی",
    enabled: true,
    retentionDays: 14,
    minAgeDays: 1,
    maxBatchSize: 100,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: ["job_logs"],
  },
  error_logs: {
    key: "error_logs",
    label: "Error Logs",
    labelFa: "گزارش خطاهای سیستم",
    descriptionFa: "رکوردهای قدیمی error_logs (خطاهای بحرانی حل‌نشده و خطاهای جاب‌های فعال محافظت می‌شوند)",
    enabled: true,
    retentionDays: 30,
    minAgeDays: 3,
    maxBatchSize: 100,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: ["error_logs"],
  },
  quality_reports: {
    key: "quality_reports",
    label: "Quality Reports",
    labelFa: "گزارش‌های ارزیابی کیفیت",
    descriptionFa: "گزارش‌های قدیمی ارزیابی ۸بعدی کیفیت متعلق به جاب‌های پایان‌یافته قدیمی",
    enabled: true,
    retentionDays: 90,
    minAgeDays: 14,
    maxBatchSize: 50,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: ["quality_reports"],
  },
  notification_history: {
    key: "notification_history",
    label: "Notification History",
    labelFa: "تاریخچه اعلان‌ها",
    descriptionFa: "اعلان‌های قدیمی جدول notification_events غیرمرتبط با جاب‌های فعال",
    enabled: true,
    retentionDays: 30,
    minAgeDays: 1,
    maxBatchSize: 100,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: ["notification_events"],
  },
  activity_logs: {
    key: "activity_logs",
    label: "Activity Logs",
    labelFa: "لاگ فعالیت‌های داشبورد",
    descriptionFa: "لاگ‌های عملیاتی قدیمی activity_logs غیرمرتبط با جاب‌های فعال یا در حال بررسی",
    enabled: true,
    retentionDays: 30,
    minAgeDays: 3,
    maxBatchSize: 100,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: ["activity_logs"],
  },
  audit_events: {
    key: "audit_events",
    label: "Audit Events",
    labelFa: "رویدادهای ممیزی غیرحساس",
    descriptionFa: "فقط رویدادهای ممیزی غیرامنیتی قدیمی (ممیزی‌های احراز هویت، توکن‌ها، تنظیمات و پاکسازی همواره محافظت می‌شوند و پاکسازی خودکار پیش‌فرض خاموش است)",
    enabled: true,
    retentionDays: 90,
    minAgeDays: 30,
    maxBatchSize: 50,
    manualAllowed: true,
    autoAllowed: false,
    affectedTables: ["audit_events"],
  },
  completed_task_records: {
    key: "completed_task_records",
    label: "Old Completed Task Records",
    labelFa: "سوابق مراحل و تست‌های قدیمی",
    descriptionFa: "مراحل جاب‌های پایان‌یافته، صف ادامه تکمیل‌شده و گزارش‌های قدیمی تست/ممیزی مدل (چک‌پوینت جاب‌های فعال و متوقف‌شده کاملاً محفوظ است)",
    enabled: true,
    retentionDays: 30,
    minAgeDays: 7,
    maxBatchSize: 50,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: ["job_continuation_queue", "job_steps", "model_test_runs", "model_audit_runs"],
  },
  temporary_records: {
    key: "temporary_records",
    label: "Expired Temporary Records",
    labelFa: "رکوردهای موقت منقضی‌شده",
    descriptionFa: "توکن‌ها و نشست‌های منقضی‌شده، تاریخچه خطای قدیمی مدل‌ها و کاندیدهای موضوعی منقضی بدون ارجاع",
    enabled: true,
    retentionDays: 7,
    minAgeDays: 1,
    maxBatchSize: 100,
    manualAllowed: true,
    autoAllowed: true,
    affectedTables: [
      "service_tokens",
      "bot_sessions",
      "quota_events",
      "model_failure_history",
      "topic_candidates",
    ],
  },
};

export const PROTECTED_SYSTEM_POLICY_ITEMS: Array<{
  id: string;
  titleFa: string;
  tables: string[];
  reasonFa: string;
}> = [
  {
    id: "active_jobs",
    titleFa: "جاب‌های فعال، زمان‌بندی‌شده، صف، متوقف‌شده و در حال بازیابی",
    tables: ["article_jobs", "job_steps", "job_continuation_queue", "job_orchestration_state"],
    reasonFa: "هرگونه جاب در وضعیت غیرپایانی، دارای Lease معتبر، دارای Continuation Queue فعال، یا متصل به تقویم سردبیری فعال هرگز حذف نمی‌شود.",
  },
  {
    id: "draft_pending_articles",
    titleFa: "مقالات پیش‌نویس، در انتظار تایید و در حال ثبت",
    tables: ["article_jobs", "submission_attempts"],
    reasonFa: "مقالات با وضعیت draft/pending که هنوز در دنتالفای تایید نهایی نشده‌اند یا در وضعیت submission_pending_verification هستند هرگز حذف نمی‌شوند.",
  },
  {
    id: "editorial_dedupe",
    titleFa: "شاخص مقالات منتشرشده، اثرانگشت جلوگیری از تکرار و گزارش‌های هفتگی",
    tables: ["article_index", "content_fingerprints", "topic_history", "weekly_reports", "weekly_report_settings"],
    reasonFa: "داده مرجع برای جلوگیری ۱۰لایه از تکرار موضوع و آرشیو گزارش‌های هفتگی در تمام سناریوهای پاکسازی مصون است.",
  },
  {
    id: "ai_providers_config",
    titleFa: "ارائه‌دهندگان AI، مدل‌های فعال، مسیریابی، پرامپت‌ها و تنظیمات تحریریه",
    tables: [
      "providers",
      "provider_api_keys",
      "provider_models",
      "task_model_routes",
      "provider_health",
      "model_health",
      "model_task_compatibility",
      "ai_task_configs",
      "prompt_versions",
      "category_configs",
      "topic_taxonomy",
      "automation_settings",
    ],
    reasonFa: "کلیدهای رمزنگاری‌شده ارائه‌دهندگان، زنجیره مدل‌ها، پرامپت‌های مصوب و آستانه کیفیت مقاله هرگز پاکسازی نمی‌شوند.",
  },
  {
    id: "auth_security_audit",
    titleFa: "کاربران مدیر، نشست‌های فعال، اتصال نویسنده و رویدادهای ممیزی امنیتی",
    tables: ["bot_users", "bot_sessions", "bot_kv_settings", "author_connections", "service_tokens", "audit_events", "d1_migrations"],
    reasonFa: "حساب‌های کاربری، نشست‌های معتبر، توکن‌های غیرمنقضی و تمام لاگ‌های امنیتی/احراز هویت در audit_events به‌طور کامل محافظت می‌شوند.",
  },
];

// Static allowlist of known Dentalfy D1 tables & primary content columns for safe logical size calculation
const KNOWN_TABLE_BYTE_EXPRS: Array<{
  table: string;
  labelFa: string;
  group: "jobs" | "logs" | "quality" | "audit" | "ai" | "editorial" | "system";
  protectedAlways: boolean;
  expr: string;
}> = [
  {
    table: "article_jobs",
    labelFa: "جاب‌های مقالات (article_jobs)",
    group: "jobs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(title),0)+COALESCE(LENGTH(article_payload_json),0)+COALESCE(LENGTH(research_brief_json),0)+COALESCE(LENGTH(outline_json),0)+COALESCE(LENGTH(references_json),0)+COALESCE(LENGTH(error_summary),0)+128",
  },
  {
    table: "job_steps",
    labelFa: "مراحل و چک‌پوینت‌های جاب (job_steps)",
    group: "jobs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(input_json),0)+COALESCE(LENGTH(output_json),0)+COALESCE(LENGTH(error_message),0)+96",
  },
  {
    table: "job_continuation_queue",
    labelFa: "صف تداوم اجرای جاب‌ها (job_continuation_queue)",
    group: "jobs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(last_error),0)+96",
  },
  {
    table: "job_orchestration_state",
    labelFa: "وضعیت ارکستراسیون جاب‌ها",
    group: "jobs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(job_id),0)+COALESCE(LENGTH(blocked_reason),0)+96",
  },
  {
    table: "submission_attempts",
    labelFa: "تلاش‌های ارسال به دنتالفای (submission_attempts)",
    group: "jobs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(error_message),0)+COALESCE(LENGTH(endpoint),0)+96",
  },
  {
    table: "job_logs",
    labelFa: "لاگ‌های اجرای پایپ‌لاین (job_logs)",
    group: "logs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(message),0)+COALESCE(LENGTH(details_json),0)+64",
  },
  {
    table: "activity_logs",
    labelFa: "لاگ فعالیت‌های سیستم (activity_logs)",
    group: "logs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(description),0)+COALESCE(LENGTH(details_json),0)+96",
  },
  {
    table: "error_logs",
    labelFa: "گزارش خطاهای سیستم (error_logs)",
    group: "logs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(message),0)+COALESCE(LENGTH(stack_or_details),0)+96",
  },
  {
    table: "notification_events",
    labelFa: "اعلان‌های داشبورد (notification_events)",
    group: "logs",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(title),0)+COALESCE(LENGTH(message),0)+64",
  },
  {
    table: "quality_reports",
    labelFa: "گزارش‌های ارزیابی کیفیت (quality_reports)",
    group: "quality",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(dimensions_json),0)+COALESCE(LENGTH(safety_flags_json),0)+COALESCE(LENGTH(reviewer_summary),0)+COALESCE(LENGTH(revision_notes_json),0)+96",
  },
  {
    table: "audit_events",
    labelFa: "رویدادهای ممیزی و امنیت (audit_events)",
    group: "audit",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(action),0)+COALESCE(LENGTH(target),0)+COALESCE(LENGTH(details),0)+64",
  },
  {
    table: "model_test_runs",
    labelFa: "نتایج تست مدل‌های AI (model_test_runs)",
    group: "ai",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(details_json),0)+COALESCE(LENGTH(error_summary),0)+96",
  },
  {
    table: "model_audit_runs",
    labelFa: "اجراهای ممیزی مدل‌ها (model_audit_runs)",
    group: "ai",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(summary_json),0)+96",
  },
  {
    table: "model_audit_results",
    labelFa: "یافته‌های ممیزی مدل‌ها (model_audit_results)",
    group: "ai",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(issues_json),0)+COALESCE(LENGTH(compatibility_summary),0)+96",
  },
  {
    table: "model_failure_history",
    labelFa: "تاریخچه خطاهای مدل‌ها (model_failure_history)",
    group: "ai",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(raw_message),0)+96",
  },
  {
    table: "quota_events",
    labelFa: "رویدادهای سهمیه و Failover (quota_events)",
    group: "ai",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(error_summary),0)+96",
  },
  {
    table: "model_usage",
    labelFa: "آمار مصرف مدل‌ها (model_usage)",
    group: "ai",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(model_id),0)+96",
  },
  {
    table: "service_tokens",
    labelFa: "توکن‌های سرویس و Nonce (service_tokens)",
    group: "system",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(value_hash),0)+64",
  },
  {
    table: "bot_sessions",
    labelFa: "نشست‌های ورود مدیر (bot_sessions)",
    group: "system",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(user_agent),0)+64",
  },
  {
    table: "topic_candidates",
    labelFa: "کاندیدهای موضوعی (topic_candidates)",
    group: "editorial",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(topic_title),0)+COALESCE(LENGTH(rejection_reason),0)+96",
  },
  {
    table: "article_index",
    labelFa: "شاخص مقالات دنتالفای (article_index — محافظت‌شده)",
    group: "editorial",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(post_id),0)+COALESCE(LENGTH(title),0)+COALESCE(LENGTH(summary),0)+COALESCE(LENGTH(headings_json),0)+96",
  },
  {
    table: "content_fingerprints",
    labelFa: "اثرانگشت ضدتکرار ۱۰لایه (content_fingerprints — محافظت‌شده)",
    group: "editorial",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(title),0)+COALESCE(LENGTH(summary),0)+COALESCE(LENGTH(headings_json),0)+COALESCE(LENGTH(embedding_json),0)+96",
  },
  {
    table: "topic_history",
    labelFa: "تاریخچه موضوعات مصوب (topic_history — محافظت‌شده)",
    group: "editorial",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(topic_title),0)+64",
  },
  {
    table: "editorial_calendar",
    labelFa: "تقویم سردبیری (editorial_calendar — محافظت‌شده)",
    group: "editorial",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(topic_title),0)+COALESCE(LENGTH(notes),0)+64",
  },
  {
    table: "weekly_reports",
    labelFa: "آرشیو گزارش‌های هفتگی (weekly_reports — محافظت‌شده)",
    group: "editorial",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(summary_json),0)+COALESCE(LENGTH(markdown_report),0)+96",
  },
  {
    table: "providers",
    labelFa: "ارائه‌دهندگان AI و کلیدها (providers — محافظت‌شده)",
    group: "ai",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(name),0)+COALESCE(LENGTH(encrypted_api_key),0)+128",
  },
  {
    table: "provider_api_keys",
    labelFa: "استخر کلیدهای API ارائه‌دهندگان (provider_api_keys — محافظت‌شده)",
    group: "ai",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(label),0)+COALESCE(LENGTH(encrypted_api_key),0)+COALESCE(LENGTH(last_error_message),0)+128",
  },
  {
    table: "provider_models",
    labelFa: "فهرست مدل‌های AI (provider_models — محافظت‌شده)",
    group: "ai",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(model_id),0)+96",
  },
  {
    table: "prompt_versions",
    labelFa: "نسخه‌های پرامپت جامع (prompt_versions — محافظت‌شده)",
    group: "editorial",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(master_prompt),0)+COALESCE(LENGTH(seo_instructions),0)+128",
  },
  {
    table: "automation_settings",
    labelFa: "تنظیمات هسته ربات (automation_settings — محافظت‌شده)",
    group: "system",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(dentalfy_base_url),0)+128",
  },
  {
    table: "bot_users",
    labelFa: "کاربران ربات (bot_users — محافظت‌شده)",
    group: "system",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(username),0)+96",
  },
  {
    table: "author_connections",
    labelFa: "اتصال نویسنده دنتالفای (author_connections — محافظت‌شده)",
    group: "system",
    protectedAlways: true,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(encrypted_session_json),0)+128",
  },
  {
    table: "cleanup_executions",
    labelFa: "تاریخچه اجراهای پاکسازی (cleanup_executions)",
    group: "system",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(checkpoint_json),0)+COALESCE(LENGTH(category_results_json),0)+COALESCE(LENGTH(completion_summary),0)+96",
  },
  {
    table: "storage_snapshots",
    labelFa: "اسنپ‌شات‌های روند فضا (storage_snapshots)",
    group: "system",
    protectedAlways: false,
    expr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(table_counts_json),0)+96",
  },
];

// Active / non-terminal / protected job statuses that MUST NEVER be deleted
export const PROTECTED_JOB_STATUSES = [
  "scheduled",
  "queued",
  "starting",
  "planning",
  "researching",
  "outlining",
  "writing",
  "reviewing",
  "revising",
  "checking_references",
  "checking_duplicates",
  "evaluating_quality",
  "ready_for_submission",
  "submitting",
  "waiting_for_provider",
  "paused",
  "submission_pending_verification",
] as const;

const SECURITY_SENSITIVE_AUDIT_SQL_PREDICATE = `(
  LOWER(action) LIKE 'bot_%'
  OR LOWER(action) LIKE 'auth_%'
  OR LOWER(action) LIKE 'author_%'
  OR LOWER(action) LIKE '%password%'
  OR LOWER(action) LIKE '%credential%'
  OR LOWER(action) LIKE '%token%'
  OR LOWER(action) LIKE '%secret%'
  OR LOWER(action) LIKE '%security%'
  OR LOWER(action) LIKE '%admin%'
  OR LOWER(action) LIKE 'cleanup_%'
)`;

const inMemoryActiveRunners = new Set<string>();

export interface CleanupSettings {
  id: string;
  autoCleanupEnabled: boolean;
  scheduleFrequency: CleanupScheduleFrequency;
  preferredWindowStart: string;
  preferredWindowEnd: string;
  timezone: string;
  defaultBatchSize: number;
  maxRecordsPerRun: number;
  maxBatchesPerRun: number;
  executionTimeoutMs: number;
  lockTtlSeconds: number;
  notifyOnStarted: boolean;
  notifyOnCompleted: boolean;
  notifyOnPartial: boolean;
  notifyOnFailed: boolean;
  notifyOnPaused: boolean;
  notifyOnResumed: boolean;
  notifyOnLockExpired: boolean;
  notifyOnStorageWarning: boolean;
  notifyOnHighGrowth: boolean;
  storageWarningPercent: number;
  storageCriticalPercent: number;
  storageQuotaBytes: number | null;
  highGrowthThresholdRecords: number;
  cleanupHistoryRetentionDays: number;
  nextScheduledCleanupAt: string | null;
  lastCleanupAt: string | null;
  lastCleanupStatus: string | null;
  lastCleanupSummary: string | null;
  categories: Record<CleanupCategoryKey, CleanupCategoryPolicy>;
  updatedAt: string;
}

export interface CleanupPreviewCategoryItem {
  category: CleanupCategoryKey;
  label: string;
  labelFa: string;
  enabled: boolean;
  autoAllowed: boolean;
  retentionDays: number;
  effectiveRetentionDays: number;
  clampedToMinAge: boolean;
  cutoffUtc: string;
  eligibleCount: number;
  protectedCount: number;
  estimatedLogicalBytesToFree: number;
  affectedTables: string[];
  protectionReasons: string[];
  foreignKeyImpact: string[];
  warnings: string[];
}

export interface CleanupPreviewResult {
  generatedAt: string;
  categories: CleanupPreviewCategoryItem[];
  totalEligibleRecords: number;
  totalProtectedRecords: number;
  totalEstimatedLogicalBytesToFree: number;
  warnings: string[];
  protectedPolicies: typeof PROTECTED_SYSTEM_POLICY_ITEMS;
}

export interface CleanupExecutionRecord {
  id: string;
  idempotencyKey: string | null;
  executionType: "manual" | "automatic";
  triggeredByUserId: string | null;
  triggeredByUsername: string;
  startedAt: string;
  endedAt: string | null;
  status: CleanupExecutionStatus;
  selectedCategories: CleanupCategoryKey[];
  retentionPolicies: Record<string, number>;
  checkpoint: {
    currentCategoryIndex: number;
    processedByCategory: Record<string, number>;
    batchSize?: number;
    stopReason?: string;
  };
  categoryResults: Record<
    string,
    {
      examined: number;
      deleted: number;
      skipped: number;
      protectedCount: number;
      batches: number;
      cutoffUtc: string;
    }
  >;
  recordsExamined: number;
  recordsDeleted: number;
  recordsSkipped: number;
  recordsProtected: number;
  batchesExecuted: number;
  durationMs: number;
  errorCode: string | null;
  errorDetails: string | null;
  completionSummary: string | null;
  heartbeatAt: string | null;
  pauseRequested: boolean;
  cancelRequested: boolean;
}

// ============================================================================
// CAPABILITY & SETTINGS HELPERS
// ============================================================================

async function getCleanupDbCapabilities(db: D1DatabaseLike) {
  const [
    hasCleanupSettings,
    hasCleanupLocks,
    hasCleanupExecutions,
    hasStorageSnapshots,
    hasContinuationQueue,
    hasSubmissionVerificationCol,
    hasSubmissionAttempts,
    hasModelTestRuns,
    hasModelAuditRuns,
    hasModelFailureHistory,
  ] = await Promise.all([
    hasTable(db, "cleanup_settings"),
    hasTable(db, "cleanup_locks"),
    hasTable(db, "cleanup_executions"),
    hasTable(db, "storage_snapshots"),
    hasTable(db, "job_continuation_queue"),
    hasColumn(db, "article_jobs", "submission_verification_status"),
    hasTable(db, "submission_attempts"),
    hasTable(db, "model_test_runs"),
    hasTable(db, "model_audit_runs"),
    hasTable(db, "model_failure_history"),
  ]);
  return {
    hasCleanupSettings,
    hasCleanupLocks,
    hasCleanupExecutions,
    hasStorageSnapshots,
    hasContinuationQueue,
    hasSubmissionVerificationCol,
    hasSubmissionAttempts,
    hasModelTestRuns,
    hasModelAuditRuns,
    hasModelFailureHistory,
  };
}

export function isValidCleanupCategoryKey(key: string): key is CleanupCategoryKey {
  return (CLEANUP_CATEGORY_KEYS as readonly string[]).includes(key);
}

function normalizeCategoriesConfig(rawJson?: string | null): Record<CleanupCategoryKey, CleanupCategoryPolicy> {
  const result = {} as Record<CleanupCategoryKey, CleanupCategoryPolicy>;
  let parsed: Record<string, any> = {};
  if (rawJson) {
    try {
      const obj = JSON.parse(rawJson);
      if (obj && typeof obj === "object") parsed = obj;
    } catch {
      parsed = {};
    }
  }

  for (const key of CLEANUP_CATEGORY_KEYS) {
    const def = DEFAULT_CATEGORY_POLICIES[key];
    const override = parsed[key] || {};
    const minAge = def.minAgeDays;
    const rawRet = Number(override.retentionDays ?? def.retentionDays);
    const retentionDays = Number.isFinite(rawRet) ? Math.min(3650, Math.max(minAge, Math.round(rawRet))) : def.retentionDays;
    const rawBatch = Number(override.maxBatchSize ?? def.maxBatchSize);
    const maxBatchSize = Number.isFinite(rawBatch) ? Math.min(200, Math.max(10, Math.round(rawBatch))) : def.maxBatchSize;
    result[key] = {
      ...def,
      enabled: typeof override.enabled === "boolean" ? override.enabled : def.enabled,
      retentionDays,
      maxBatchSize,
      manualAllowed: typeof override.manualAllowed === "boolean" ? override.manualAllowed : def.manualAllowed,
      autoAllowed:
        key === "audit_events"
          ? typeof override.autoAllowed === "boolean"
            ? override.autoAllowed
            : false
          : typeof override.autoAllowed === "boolean"
          ? override.autoAllowed
          : def.autoAllowed,
    };
  }
  return result;
}

function parseHhMm(raw: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || "").trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return { hour, minute };
}

function formatHhMm(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function computeNextScheduledCleanupAt(
  cfg: Pick<
    CleanupSettings,
    "autoCleanupEnabled" | "scheduleFrequency" | "preferredWindowStart" | "timezone" | "lastCleanupAt"
  >,
  nowUtc = new Date()
): string | null {
  if (!cfg.autoCleanupEnabled) return null;
  const tz = isValidIanaTimezone(cfg.timezone) ? cfg.timezone : "Asia/Tehran";
  const start = parseHhMm(cfg.preferredWindowStart) || { hour: 3, minute: 0 };

  if (cfg.scheduleFrequency === "every_6_hours") {
    const lastMs = parseDbUtc(cfg.lastCleanupAt);
    const baseMs = lastMs !== null ? Math.max(nowUtc.getTime(), lastMs + 6 * 3600_000) : nowUtc.getTime() + 60_000;
    return new Date(baseMs).toISOString();
  }
  if (cfg.scheduleFrequency === "every_12_hours") {
    const lastMs = parseDbUtc(cfg.lastCleanupAt);
    const baseMs = lastMs !== null ? Math.max(nowUtc.getTime(), lastMs + 12 * 3600_000) : nowUtc.getTime() + 60_000;
    return new Date(baseMs).toISOString();
  }

  const localNow = getZonedParts(nowUtc, tz);
  const daysToAdd = cfg.scheduleFrequency === "weekly" ? 7 : 1;
  // Find next occurrence of preferredWindowStart in target timezone
  for (let offset = 0; offset <= daysToAdd + 1; offset++) {
    const targetDayUtc = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + offset, 12, 0, 0));
    const p = getZonedParts(targetDayUtc, tz);
    // Solve local wall clock to UTC using 3 fixed-point steps
    const targetAsUtc = Date.UTC(p.year, p.month - 1, p.day, start.hour, start.minute, 0);
    let guess = targetAsUtc;
    for (let i = 0; i < 3; i++) {
      const gp = getZonedParts(new Date(guess), tz);
      const diff = targetAsUtc - Date.UTC(gp.year, gp.month - 1, gp.day, gp.hour, gp.minute, 0);
      if (diff === 0) break;
      guess += diff;
    }
    if (guess > nowUtc.getTime() + 30_000) {
      if (cfg.scheduleFrequency === "weekly" && cfg.lastCleanupAt) {
        const lastMs = parseDbUtc(cfg.lastCleanupAt);
        if (lastMs !== null && guess - lastMs < 6 * 86400_000) {
          continue;
        }
      }
      return new Date(guess).toISOString();
    }
  }
  return new Date(nowUtc.getTime() + 86400_000).toISOString();
}

export function isWithinPreferredWindow(
  preferredStart: string,
  preferredEnd: string,
  timezone: string,
  nowUtc = new Date()
): boolean {
  const s = parseHhMm(preferredStart);
  const e = parseHhMm(preferredEnd);
  if (!s || !e) return true;
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Tehran";
  const local = getZonedParts(nowUtc, tz);
  const nowMin = local.hour * 60 + local.minute;
  const startMin = s.hour * 60 + s.minute;
  const endMin = e.hour * 60 + e.minute;
  if (startMin === endMin) return true;
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin <= endMin;
  }
  // Wraps past midnight (e.g. 23:00 -> 02:00)
  return nowMin >= startMin || nowMin <= endMin;
}

export async function ensureCleanupSettings(db: D1DatabaseLike, fallbackTimezone = "Asia/Tehran"): Promise<CleanupSettings> {
  const hasTbl = await hasTable(db, "cleanup_settings");
  const defaultCats = normalizeCategoriesConfig(null);
  const tz = isValidIanaTimezone(fallbackTimezone) ? fallbackTimezone : "Asia/Tehran";

  if (!hasTbl) {
    return {
      id: "default",
      autoCleanupEnabled: false,
      scheduleFrequency: "daily",
      preferredWindowStart: "03:00",
      preferredWindowEnd: "05:00",
      timezone: tz,
      defaultBatchSize: 50,
      maxRecordsPerRun: 500,
      maxBatchesPerRun: 10,
      executionTimeoutMs: 20_000,
      lockTtlSeconds: 180,
      notifyOnStarted: true,
      notifyOnCompleted: true,
      notifyOnPartial: true,
      notifyOnFailed: true,
      notifyOnPaused: true,
      notifyOnResumed: true,
      notifyOnLockExpired: true,
      notifyOnStorageWarning: true,
      notifyOnHighGrowth: true,
      storageWarningPercent: 70,
      storageCriticalPercent: 85,
      storageQuotaBytes: null,
      highGrowthThresholdRecords: 1000,
      cleanupHistoryRetentionDays: 180,
      nextScheduledCleanupAt: null,
      lastCleanupAt: null,
      lastCleanupStatus: null,
      lastCleanupSummary: null,
      categories: defaultCats,
      updatedAt: new Date().toISOString(),
    };
  }

  let row = await db.prepare("SELECT * FROM cleanup_settings WHERE id = 'default'").first<Record<string, any>>();
  if (!row) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO cleanup_settings (
           id, auto_cleanup_enabled, schedule_frequency, preferred_window_start, preferred_window_end,
           timezone, categories_config_json
         ) VALUES ('default', 0, 'daily', '03:00', '05:00', ?, ?)`
      )
      .bind(tz, JSON.stringify(defaultCats))
      .run();
    row = await db.prepare("SELECT * FROM cleanup_settings WHERE id = 'default'").first<Record<string, any>>();
  }

  return mapSettingsRow(row || {});
}

function mapSettingsRow(row: Record<string, any>): CleanupSettings {
  const categories = normalizeCategoriesConfig(row.categories_config_json);
  const freq = (CLEANUP_SCHEDULE_FREQUENCIES as readonly string[]).includes(String(row.schedule_frequency || ""))
    ? (String(row.schedule_frequency) as CleanupScheduleFrequency)
    : "daily";
  return {
    id: String(row.id || "default"),
    autoCleanupEnabled: Boolean(row.auto_cleanup_enabled),
    scheduleFrequency: freq,
    preferredWindowStart: String(row.preferred_window_start || "03:00"),
    preferredWindowEnd: String(row.preferred_window_end || "05:00"),
    timezone: String(row.timezone || "Asia/Tehran"),
    defaultBatchSize: Math.min(200, Math.max(10, Number(row.default_batch_size || 50))),
    maxRecordsPerRun: Math.min(5000, Math.max(20, Number(row.max_records_per_run || 500))),
    maxBatchesPerRun: Math.min(50, Math.max(1, Number(row.max_batches_per_run || 10))),
    executionTimeoutMs: Math.min(45_000, Math.max(3000, Number(row.execution_timeout_ms || 20_000))),
    lockTtlSeconds: Math.min(900, Math.max(30, Number(row.lock_ttl_seconds || 180))),
    notifyOnStarted: row.notify_on_started === undefined ? true : Boolean(row.notify_on_started),
    notifyOnCompleted: row.notify_on_completed === undefined ? true : Boolean(row.notify_on_completed),
    notifyOnPartial: row.notify_on_partial === undefined ? true : Boolean(row.notify_on_partial),
    notifyOnFailed: row.notify_on_failed === undefined ? true : Boolean(row.notify_on_failed),
    notifyOnPaused: row.notify_on_paused === undefined ? true : Boolean(row.notify_on_paused),
    notifyOnResumed: row.notify_on_resumed === undefined ? true : Boolean(row.notify_on_resumed),
    notifyOnLockExpired: row.notify_on_lock_expired === undefined ? true : Boolean(row.notify_on_lock_expired),
    notifyOnStorageWarning: row.notify_on_storage_warning === undefined ? true : Boolean(row.notify_on_storage_warning),
    notifyOnHighGrowth: row.notify_on_high_growth === undefined ? true : Boolean(row.notify_on_high_growth),
    storageWarningPercent: Math.min(95, Math.max(20, Number(row.storage_warning_percent || 70))),
    storageCriticalPercent: Math.min(99, Math.max(30, Number(row.storage_critical_percent || 85))),
    storageQuotaBytes:
      row.storage_quota_bytes !== null && row.storage_quota_bytes !== undefined && Number(row.storage_quota_bytes) > 0
        ? Number(row.storage_quota_bytes)
        : null,
    highGrowthThresholdRecords: Math.max(50, Number(row.high_growth_threshold_records || 1000)),
    cleanupHistoryRetentionDays: Math.min(3650, Math.max(7, Number(row.cleanup_history_retention_days || 180))),
    nextScheduledCleanupAt: row.next_scheduled_cleanup_at ? String(row.next_scheduled_cleanup_at) : null,
    lastCleanupAt: row.last_cleanup_at ? String(row.last_cleanup_at) : null,
    lastCleanupStatus: row.last_cleanup_status ? String(row.last_cleanup_status) : null,
    lastCleanupSummary: row.last_cleanup_summary ? String(row.last_cleanup_summary) : null,
    categories,
    updatedAt: String(row.updated_at || new Date().toISOString()),
  };
}

export async function updateCleanupSettings(
  db: D1DatabaseLike,
  patch: Record<string, any>,
  actor: string
): Promise<{ ok: true; settings: CleanupSettings } | { ok: false; error: string }> {
  const hasTbl = await hasTable(db, "cleanup_settings");
  if (!hasTbl) {
    return { ok: false, error: "جدول تنظیمات پاکسازی (migration 0010) هنوز روی دیتابیس اعمال نشده است." };
  }

  const current = await ensureCleanupSettings(db);
  const timezone = String(patch.timezone ?? current.timezone).trim();
  if (!isValidIanaTimezone(timezone)) {
    return { ok: false, error: `منطقه زمانی معتبر نیست: ${timezone}` };
  }

  const startParsed = parseHhMm(String(patch.preferredWindowStart ?? current.preferredWindowStart));
  const endParsed = parseHhMm(String(patch.preferredWindowEnd ?? current.preferredWindowEnd));
  if (!startParsed || !endParsed) {
    return { ok: false, error: "بازه زمانی اجرای پاکسازی باید به فرمت HH:MM باشد." };
  }
  const preferredWindowStart = formatHhMm(startParsed.hour, startParsed.minute);
  const preferredWindowEnd = formatHhMm(endParsed.hour, endParsed.minute);

  const freqInput = String(patch.scheduleFrequency ?? current.scheduleFrequency);
  if (!(CLEANUP_SCHEDULE_FREQUENCIES as readonly string[]).includes(freqInput)) {
    return { ok: false, error: "دوره تکرار زمان‌بندی پاکسازی نامعتبر است." };
  }
  const scheduleFrequency = freqInput as CleanupScheduleFrequency;

  const autoCleanupEnabled =
    typeof patch.autoCleanupEnabled === "boolean" ? patch.autoCleanupEnabled : current.autoCleanupEnabled;

  const defaultBatchSize = Math.min(200, Math.max(10, Math.round(Number(patch.defaultBatchSize ?? current.defaultBatchSize))));
  const maxRecordsPerRun = Math.min(5000, Math.max(20, Math.round(Number(patch.maxRecordsPerRun ?? current.maxRecordsPerRun))));
  const maxBatchesPerRun = Math.min(50, Math.max(1, Math.round(Number(patch.maxBatchesPerRun ?? current.maxBatchesPerRun))));
  const executionTimeoutMs = Math.min(45_000, Math.max(3000, Math.round(Number(patch.executionTimeoutMs ?? current.executionTimeoutMs))));
  const lockTtlSeconds = Math.min(900, Math.max(30, Math.round(Number(patch.lockTtlSeconds ?? current.lockTtlSeconds))));

  const storageWarningPercent = Math.min(95, Math.max(20, Math.round(Number(patch.storageWarningPercent ?? current.storageWarningPercent))));
  const storageCriticalPercent = Math.min(
    99,
    Math.max(storageWarningPercent + 1, Math.round(Number(patch.storageCriticalPercent ?? current.storageCriticalPercent)))
  );
  const rawQuota = patch.storageQuotaBytes === null || patch.storageQuotaBytes === "" ? null : Number(patch.storageQuotaBytes ?? current.storageQuotaBytes);
  const storageQuotaBytes = rawQuota !== null && Number.isFinite(rawQuota) && rawQuota > 0 ? Math.round(rawQuota) : null;

  const highGrowthThresholdRecords = Math.max(50, Math.round(Number(patch.highGrowthThresholdRecords ?? current.highGrowthThresholdRecords)));
  const cleanupHistoryRetentionDays = Math.min(
    3650,
    Math.max(7, Math.round(Number(patch.cleanupHistoryRetentionDays ?? current.cleanupHistoryRetentionDays)))
  );

  // Merge and strictly validate per-category rules against server minAgeDays
  const nextCategories: Record<CleanupCategoryKey, CleanupCategoryPolicy> = { ...current.categories };
  if (patch.categories && typeof patch.categories === "object") {
    for (const key of Object.keys(patch.categories)) {
      if (!isValidCleanupCategoryKey(key)) {
        return { ok: false, error: `دسته‌بندی پاکسازی نامعتبر است: ${key}` };
      }
      const def = DEFAULT_CATEGORY_POLICIES[key];
      const incoming = patch.categories[key] || {};
      const reqRet = Number(incoming.retentionDays ?? nextCategories[key].retentionDays);
      if (!Number.isFinite(reqRet) || reqRet < def.minAgeDays) {
        return {
          ok: false,
          error: `حداقل دوره نگهداری مجاز برای دسته «${def.labelFa}» برابر با ${def.minAgeDays} روز است.`,
        };
      }
      const reqBatch = Number(incoming.maxBatchSize ?? nextCategories[key].maxBatchSize);
      nextCategories[key] = {
        ...def,
        enabled: typeof incoming.enabled === "boolean" ? incoming.enabled : nextCategories[key].enabled,
        retentionDays: Math.min(3650, Math.round(reqRet)),
        maxBatchSize: Number.isFinite(reqBatch) ? Math.min(200, Math.max(10, Math.round(reqBatch))) : nextCategories[key].maxBatchSize,
        manualAllowed: typeof incoming.manualAllowed === "boolean" ? incoming.manualAllowed : nextCategories[key].manualAllowed,
        autoAllowed: typeof incoming.autoAllowed === "boolean" ? incoming.autoAllowed : nextCategories[key].autoAllowed,
      };
    }
  }

  const nextScheduledCleanupAt = computeNextScheduledCleanupAt({
    autoCleanupEnabled,
    scheduleFrequency,
    preferredWindowStart,
    timezone,
    lastCleanupAt: current.lastCleanupAt,
  });

  const b = (val: unknown, fallback: boolean) => (typeof val === "boolean" ? (val ? 1 : 0) : fallback ? 1 : 0);

  await db
    .prepare(
      `UPDATE cleanup_settings
       SET auto_cleanup_enabled = ?,
           schedule_frequency = ?,
           preferred_window_start = ?,
           preferred_window_end = ?,
           timezone = ?,
           default_batch_size = ?,
           max_records_per_run = ?,
           max_batches_per_run = ?,
           execution_timeout_ms = ?,
           lock_ttl_seconds = ?,
           notify_on_started = ?,
           notify_on_completed = ?,
           notify_on_partial = ?,
           notify_on_failed = ?,
           notify_on_paused = ?,
           notify_on_resumed = ?,
           notify_on_lock_expired = ?,
           notify_on_storage_warning = ?,
           notify_on_high_growth = ?,
           storage_warning_percent = ?,
           storage_critical_percent = ?,
           storage_quota_bytes = ?,
           high_growth_threshold_records = ?,
           cleanup_history_retention_days = ?,
           next_scheduled_cleanup_at = ?,
           categories_config_json = ?,
           updated_at = datetime('now')
       WHERE id = 'default'`
    )
    .bind(
      autoCleanupEnabled ? 1 : 0,
      scheduleFrequency,
      preferredWindowStart,
      preferredWindowEnd,
      timezone,
      defaultBatchSize,
      maxRecordsPerRun,
      maxBatchesPerRun,
      executionTimeoutMs,
      lockTtlSeconds,
      b(patch.notifyOnStarted, current.notifyOnStarted),
      b(patch.notifyOnCompleted, current.notifyOnCompleted),
      b(patch.notifyOnPartial, current.notifyOnPartial),
      b(patch.notifyOnFailed, current.notifyOnFailed),
      b(patch.notifyOnPaused, current.notifyOnPaused),
      b(patch.notifyOnResumed, current.notifyOnResumed),
      b(patch.notifyOnLockExpired, current.notifyOnLockExpired),
      b(patch.notifyOnStorageWarning, current.notifyOnStorageWarning),
      b(patch.notifyOnHighGrowth, current.notifyOnHighGrowth),
      storageWarningPercent,
      storageCriticalPercent,
      storageQuotaBytes,
      highGrowthThresholdRecords,
      cleanupHistoryRetentionDays,
      nextScheduledCleanupAt,
      JSON.stringify(nextCategories)
    )
    .run();

  await emitAuditAndLog(db, {
    actor,
    action: "cleanup_settings_updated",
    target: "cleanup_settings:default",
    details: `auto=${autoCleanupEnabled}, freq=${scheduleFrequency}, window=${preferredWindowStart}-${preferredWindowEnd} (${timezone})`,
    severity: "INFO",
    descriptionFa: `تنظیمات نگهداری و پاکسازی دیتابیس بروزرسانی شد (پاکسازی خودکار: ${autoCleanupEnabled ? "فعال" : "غیرفعال"}).`,
  });

  const updated = await ensureCleanupSettings(db);
  return { ok: true, settings: updated };
}

// ============================================================================
// SERVER-SIDE PROTECTED QUERY BUILDERS (STRICTLY ALLOWLISTED SQL)
// ============================================================================

/**
 * Protected article_jobs SQL predicate (returns 1 if job IS PROTECTED and must NEVER be deleted).
 */
function buildProtectedJobClause(
  caps: Awaited<ReturnType<typeof getCleanupDbCapabilities>>,
  nowIso: string
): { sql: string; binds: unknown[] } {
  const statusList = PROTECTED_JOB_STATUSES.map(() => "?").join(", ");
  const clauses: string[] = [
    `status IN (${statusList})`,
    `(lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND datetime(lease_expires_at) > datetime(?))`,
    `EXISTS (SELECT 1 FROM editorial_calendar ec WHERE ec.job_id = article_jobs.id AND ec.status IN ('planned','in_progress','paused'))`,
  ];
  const binds: unknown[] = [...PROTECTED_JOB_STATUSES, nowIso];

  // Unverified / draft / pending articles must remain protected unless explicitly verified in Dentalfy
  // (terminal failed/cancelled jobs never completed submission and remain cleanable under failed_jobs)
  if (caps.hasSubmissionVerificationCol) {
    clauses.push(
      `(status IN ('completed','submitted') AND requested_submission_status IN ('draft','pending') AND (dentalfy_post_id IS NULL OR COALESCE(submission_verification_status, '') != 'verified'))`
    );
    clauses.push(`COALESCE(submission_verification_status, '') = 'submission_pending_verification'`);
  } else {
    clauses.push(`(status IN ('completed','submitted') AND requested_submission_status IN ('draft','pending') AND dentalfy_post_id IS NULL)`);
  }

  if (caps.hasContinuationQueue) {
    clauses.push(
      `EXISTS (SELECT 1 FROM job_continuation_queue q WHERE q.job_id = article_jobs.id AND q.status IN ('queued','claimed','running'))`
    );
  }
  if (caps.hasSubmissionAttempts) {
    clauses.push(
      `EXISTS (SELECT 1 FROM submission_attempts sa WHERE sa.job_id = article_jobs.id AND sa.verification_status IN ('submission_pending_verification','accepted_pending_verification','submitted_unverified'))`
    );
  }

  return { sql: `(${clauses.join(" OR ")})`, binds };
}

interface CategoryPlanDescriptor {
  table: string;
  idCol: string;
  eligibleWhere: string;
  eligibleBinds: unknown[];
  protectedWhere: string;
  protectedBinds: unknown[];
  byteExpr: string;
}

function buildCategoryPlans(
  category: CleanupCategoryKey,
  cutoffIso: string,
  nowIso: string,
  caps: Awaited<ReturnType<typeof getCleanupDbCapabilities>>
): {
  plans: CategoryPlanDescriptor[];
  protectionReasons: string[];
  foreignKeyImpact: string[];
  warnings: string[];
} {
  const protJob = buildProtectedJobClause(caps, nowIso);
  const protectedJobIdSubquery = `SELECT id FROM article_jobs WHERE ${protJob.sql}`;

  switch (category) {
    case "completed_jobs":
      return {
        plans: [
          {
            table: "article_jobs",
            idCol: "id",
            eligibleWhere: `status IN ('completed','submitted') AND datetime(COALESCE(completed_at, updated_at, created_at)) < datetime(?) AND NOT ${protJob.sql}`,
            eligibleBinds: [cutoffIso, ...protJob.binds],
            protectedWhere: `status IN ('completed','submitted') AND (${protJob.sql} OR datetime(COALESCE(completed_at, updated_at, created_at)) >= datetime(?))`,
            protectedBinds: [...protJob.binds, cutoffIso],
            byteExpr:
              "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(title),0)+COALESCE(LENGTH(article_payload_json),0)+COALESCE(LENGTH(research_brief_json),0)+COALESCE(LENGTH(outline_json),0)+COALESCE(LENGTH(references_json),0)+128",
          },
        ],
        protectionReasons: [
          "جاب‌های فعال، زمان‌بندی‌شده، متوقف‌شده، در صف ادامه یا دارای Lease معتبر مستثنی هستند.",
          "پیش‌نویس‌ها و مقالات pending بدون تایید ثبت نهایی (verified) در دنتالفای محافظت می‌شوند.",
        ],
        foreignKeyImpact: [
          "حذف جاب تکمیل‌شده قدیمی با رعایت FOREIGN KEY، ردیف‌های وابسته در job_steps و quality_reports و job_continuation_queue را به‌طور یکپارچه پاکسازی می‌کند.",
          "جداول article_index، content_fingerprints و topic_history بدون وابستگی Cascade کاملاً محفوظ می‌مانند تا تشخیص محتوای تکراری مختل نشود.",
        ],
        warnings: [],
      };

    case "failed_jobs":
      return {
        plans: [
          {
            table: "article_jobs",
            idCol: "id",
            eligibleWhere: `status IN ('failed','cancelled','failed_quality_threshold','submission_failed','submission_verification_failed') AND datetime(COALESCE(updated_at, created_at)) < datetime(?) AND NOT ${protJob.sql}`,
            eligibleBinds: [cutoffIso, ...protJob.binds],
            protectedWhere: `status IN ('failed','cancelled','failed_quality_threshold','submission_failed','submission_verification_failed') AND (${protJob.sql} OR datetime(COALESCE(updated_at, created_at)) >= datetime(?))`,
            protectedBinds: [...protJob.binds, cutoffIso],
            byteExpr:
              "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(title),0)+COALESCE(LENGTH(article_payload_json),0)+COALESCE(LENGTH(error_summary),0)+128",
          },
        ],
        protectionReasons: [
          "جاب‌های در حال انتظار ارائه‌دهنده (waiting_for_provider)، متوقف‌شده (paused) یا دارای تلاش مجدد در صف هرگز حذف نمی‌شوند.",
        ],
        foreignKeyImpact: [
          "مراحل و گزارش‌های وابسته به جاب ناموفق قدیمی از طریق Foreign Key Cascade به‌صورت یکپارچه حذف می‌شوند.",
        ],
        warnings: [],
      };

    case "execution_logs":
      return {
        plans: [
          {
            table: "job_logs",
            idCol: "id",
            eligibleWhere: `datetime(created_at) < datetime(?) AND (job_id IS NULL OR job_id NOT IN (${protectedJobIdSubquery}))`,
            eligibleBinds: [cutoffIso, ...protJob.binds],
            protectedWhere: `datetime(created_at) >= datetime(?) OR (job_id IS NOT NULL AND job_id IN (${protectedJobIdSubquery}))`,
            protectedBinds: [cutoffIso, ...protJob.binds],
            byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(message),0)+COALESCE(LENGTH(details_json),0)+64",
          },
        ],
        protectionReasons: ["لاگ‌های متعلق به جاب‌های فعال، متوقف‌شده یا در حال بازیابی محافظت می‌شوند."],
        foreignKeyImpact: ["جدول مستقل بدون اثر جانبی روی جداول محتوایی."],
        warnings: [],
      };

    case "error_logs":
      return {
        plans: [
          {
            table: "error_logs",
            idCol: "id",
            eligibleWhere: `datetime(timestamp_utc) < datetime(?) AND NOT (severity = 'CRITICAL' AND is_resolved = 0) AND (job_id IS NULL OR job_id NOT IN (${protectedJobIdSubquery}))`,
            eligibleBinds: [cutoffIso, ...protJob.binds],
            protectedWhere: `datetime(timestamp_utc) >= datetime(?) OR (severity = 'CRITICAL' AND is_resolved = 0) OR (job_id IS NOT NULL AND job_id IN (${protectedJobIdSubquery}))`,
            protectedBinds: [cutoffIso, ...protJob.binds],
            byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(message),0)+COALESCE(LENGTH(stack_or_details),0)+96",
          },
        ],
        protectionReasons: [
          "خطاهای بحرانی حل‌نشده (CRITICAL unresolved) و خطاهای مرتبط با جاب‌های فعال محافظت می‌شوند.",
        ],
        foreignKeyImpact: ["جدول مستقل؛ گزارش‌های هفتگی ذخیره‌شده دست‌نخورده باقی می‌مانند."],
        warnings: [],
      };

    case "quality_reports":
      return {
        plans: [
          {
            table: "quality_reports",
            idCol: "id",
            eligibleWhere: `datetime(created_at) < datetime(?) AND job_id NOT IN (${protectedJobIdSubquery})`,
            eligibleBinds: [cutoffIso, ...protJob.binds],
            protectedWhere: `datetime(created_at) >= datetime(?) OR job_id IN (${protectedJobIdSubquery})`,
            protectedBinds: [cutoffIso, ...protJob.binds],
            byteExpr:
              "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(dimensions_json),0)+COALESCE(LENGTH(reviewer_summary),0)+COALESCE(LENGTH(revision_notes_json),0)+96",
          },
        ],
        protectionReasons: ["گزارش‌های کیفیت جاب‌های فعال، متوقف‌شده یا منتظر تایید ارسال محافظت می‌شوند."],
        foreignKeyImpact: ["رکورد اصلی مقاله یا جاب حذف نمی‌شود؛ فقط تاریخچه گزارش کیفیت قدیمی پاکسازی می‌شود."],
        warnings: [],
      };

    case "notification_history":
      return {
        plans: [
          {
            table: "notification_events",
            idCol: "id",
            eligibleWhere: `datetime(created_at) < datetime(?) AND (job_id IS NULL OR job_id NOT IN (${protectedJobIdSubquery}))`,
            eligibleBinds: [cutoffIso, ...protJob.binds],
            protectedWhere: `datetime(created_at) >= datetime(?) OR (job_id IS NOT NULL AND job_id IN (${protectedJobIdSubquery}))`,
            protectedBinds: [cutoffIso, ...protJob.binds],
            byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(title),0)+COALESCE(LENGTH(message),0)+64",
          },
        ],
        protectionReasons: ["اعلان‌های مرتبط با جاب‌های فعال و اعلان‌های جدیدتر از دوره نگهداری محافظت می‌شوند."],
        foreignKeyImpact: ["جدول مستقل اعلان‌ها."],
        warnings: [],
      };

    case "activity_logs":
      return {
        plans: [
          {
            table: "activity_logs",
            idCol: "id",
            eligibleWhere: `datetime(timestamp_utc) < datetime(?) AND (job_id IS NULL OR job_id NOT IN (${protectedJobIdSubquery}))`,
            eligibleBinds: [cutoffIso, ...protJob.binds],
            protectedWhere: `datetime(timestamp_utc) >= datetime(?) OR (job_id IS NOT NULL AND job_id IN (${protectedJobIdSubquery}))`,
            protectedBinds: [cutoffIso, ...protJob.binds],
            byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(description),0)+COALESCE(LENGTH(details_json),0)+96",
          },
        ],
        protectionReasons: ["رویدادهای مرتبط با جاب‌های فعال یا در حال بررسی محافظت می‌شوند."],
        foreignKeyImpact: ["گزارش‌های هفتگی (weekly_reports) کاملاً مستقل بوده و حفظ می‌شوند."],
        warnings: [],
      };

    case "audit_events":
      return {
        plans: [
          {
            table: "audit_events",
            idCol: "id",
            eligibleWhere: `datetime(created_at) < datetime(?) AND NOT ${SECURITY_SENSITIVE_AUDIT_SQL_PREDICATE}`,
            eligibleBinds: [cutoffIso],
            protectedWhere: `datetime(created_at) >= datetime(?) OR ${SECURITY_SENSITIVE_AUDIT_SQL_PREDICATE}`,
            protectedBinds: [cutoffIso],
            byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(action),0)+COALESCE(LENGTH(target),0)+COALESCE(LENGTH(details),0)+64",
          },
        ],
        protectionReasons: [
          "رکوردهای امنیتی و احراز هویت (ورود مدیر، تغییر رمز، اتصال نویسنده، توکن‌ها و تاریخچه پاکسازی) هرگز به‌صورت خودکار یا دستی پاک نمی‌شوند.",
        ],
        foreignKeyImpact: ["جدول ممیزی مستقل."],
        warnings: ["پاکسازی خودکار این دسته در تنظیمات پیش‌فرض غیرفعال است تا ردپای ممیزی حفظ شود."],
      };

    case "completed_task_records": {
      const plans: CategoryPlanDescriptor[] = [];
      if (caps.hasContinuationQueue) {
        plans.push({
          table: "job_continuation_queue",
          idCol: "id",
          eligibleWhere: `status IN ('completed','cancelled','failed') AND datetime(COALESCE(completed_at, updated_at, created_at)) < datetime(?) AND job_id NOT IN (${protectedJobIdSubquery})`,
          eligibleBinds: [cutoffIso, ...protJob.binds],
          protectedWhere: `status NOT IN ('completed','cancelled','failed') OR datetime(COALESCE(completed_at, updated_at, created_at)) >= datetime(?) OR job_id IN (${protectedJobIdSubquery})`,
          protectedBinds: [cutoffIso, ...protJob.binds],
          byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(last_error),0)+96",
        });
      }
      plans.push({
        table: "job_steps",
        idCol: "id",
        eligibleWhere: `status IN ('completed','skipped') AND datetime(COALESCE(completed_at, started_at)) < datetime(?) AND job_id NOT IN (${protectedJobIdSubquery}) AND job_id IN (SELECT id FROM article_jobs WHERE status IN ('completed','submitted','failed','cancelled','failed_quality_threshold','submission_failed','submission_verification_failed'))`,
        eligibleBinds: [cutoffIso, ...protJob.binds],
        protectedWhere: `status NOT IN ('completed','skipped') OR datetime(COALESCE(completed_at, started_at)) >= datetime(?) OR job_id IN (${protectedJobIdSubquery})`,
        protectedBinds: [cutoffIso, ...protJob.binds],
        byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(input_json),0)+COALESCE(LENGTH(output_json),0)+96",
      });
      if (caps.hasModelTestRuns) {
        plans.push({
          table: "model_test_runs",
          idCol: "id",
          eligibleWhere: `datetime(created_at) < datetime(?)`,
          eligibleBinds: [cutoffIso],
          protectedWhere: `datetime(created_at) >= datetime(?)`,
          protectedBinds: [cutoffIso],
          byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(details_json),0)+96",
        });
      }
      if (caps.hasModelAuditRuns) {
        plans.push({
          table: "model_audit_runs",
          idCol: "id",
          eligibleWhere: `status = 'completed' AND datetime(COALESCE(completed_at, started_at)) < datetime(?)`,
          eligibleBinds: [cutoffIso],
          protectedWhere: `status != 'completed' OR datetime(COALESCE(completed_at, started_at)) >= datetime(?)`,
          protectedBinds: [cutoffIso],
          byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(summary_json),0)+96",
        });
      }
      return {
        plans,
        protectionReasons: [
          "چک‌پوینت‌های مراحل (job_steps) و صف تداوم جاب‌های فعال، متوقف‌شده یا قابل بازیابی کاملاً محافظت می‌شوند.",
        ],
        foreignKeyImpact: [
          "حذف model_audit_runs قدیمی ردیف‌های جزئیات model_audit_results وابسته را به‌صورت Cascade پاکسازی می‌کند.",
        ],
        warnings: [],
      };
    }

    case "temporary_records": {
      const plans: CategoryPlanDescriptor[] = [
        {
          table: "service_tokens",
          idCol: "id",
          eligibleWhere: `datetime(expires_at) < datetime(?) AND datetime(expires_at) < datetime(?)`,
          eligibleBinds: [cutoffIso, nowIso],
          protectedWhere: `datetime(expires_at) >= datetime(?) OR datetime(expires_at) >= datetime(?)`,
          protectedBinds: [cutoffIso, nowIso],
          byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(value_hash),0)+64",
        },
        {
          table: "bot_sessions",
          idCol: "id",
          eligibleWhere: `datetime(expires_at) < datetime(?) AND datetime(expires_at) < datetime(?)`,
          eligibleBinds: [cutoffIso, nowIso],
          protectedWhere: `datetime(expires_at) >= datetime(?) OR datetime(expires_at) >= datetime(?)`,
          protectedBinds: [cutoffIso, nowIso],
          byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(user_agent),0)+64",
        },
        {
          table: "quota_events",
          idCol: "id",
          eligibleWhere: `datetime(created_at) < datetime(?)`,
          eligibleBinds: [cutoffIso],
          protectedWhere: `datetime(created_at) >= datetime(?)`,
          protectedBinds: [cutoffIso],
          byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(error_summary),0)+96",
        },
        {
          table: "topic_candidates",
          idCol: "id",
          eligibleWhere: `status IN ('rejected','used') AND datetime(created_at) < datetime(?) AND id NOT IN (SELECT topic_candidate_id FROM article_jobs WHERE topic_candidate_id IS NOT NULL) AND id NOT IN (SELECT topic_candidate_id FROM editorial_calendar WHERE topic_candidate_id IS NOT NULL)`,
          eligibleBinds: [cutoffIso],
          protectedWhere: `status NOT IN ('rejected','used') OR datetime(created_at) >= datetime(?) OR id IN (SELECT topic_candidate_id FROM article_jobs WHERE topic_candidate_id IS NOT NULL)`,
          protectedBinds: [cutoffIso],
          byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(topic_title),0)+96",
        },
      ];
      if (caps.hasModelFailureHistory) {
        plans.push({
          table: "model_failure_history",
          idCol: "id",
          eligibleWhere: `datetime(created_at) < datetime(?)`,
          eligibleBinds: [cutoffIso],
          protectedWhere: `datetime(created_at) >= datetime(?)`,
          protectedBinds: [cutoffIso],
          byteExpr: "COALESCE(LENGTH(id),0)+COALESCE(LENGTH(raw_message),0)+96",
        });
      }
      return {
        plans,
        protectionReasons: [
          "توکن‌ها و نشست‌های معتبر و غیرمنقضی هرگز حذف نمی‌شوند.",
          "کاندیدهای موضوعی متصل به جاب یا تقویم سردبیری محافظت می‌شوند.",
        ],
        foreignKeyImpact: ["پاکسازی ایمن با حفظ ارجاعات فعال."],
        warnings: [],
      };
    }
  }
}

// ============================================================================
// NOTIFICATION & LOGGING HELPERS
// ============================================================================

async function emitCleanupNotification(
  db: D1DatabaseLike,
  settings: CleanupSettings,
  eventType:
    | "cleanup_started"
    | "cleanup_completed"
    | "cleanup_partial"
    | "cleanup_failed"
    | "cleanup_paused"
    | "cleanup_resumed"
    | "cleanup_lock_expired"
    | "storage_warning"
    | "storage_high_growth",
  severity: "info" | "success" | "warning" | "error",
  title: string,
  message: string
): Promise<void> {
  const toggleMap: Record<typeof eventType, boolean> = {
    cleanup_started: settings.notifyOnStarted,
    cleanup_completed: settings.notifyOnCompleted,
    cleanup_partial: settings.notifyOnPartial,
    cleanup_failed: settings.notifyOnFailed,
    cleanup_paused: settings.notifyOnPaused,
    cleanup_resumed: settings.notifyOnResumed,
    cleanup_lock_expired: settings.notifyOnLockExpired,
    storage_warning: settings.notifyOnStorageWarning,
    storage_high_growth: settings.notifyOnHighGrowth,
  };
  if (!toggleMap[eventType]) return;

  await db
    .prepare(
      `INSERT INTO notification_events (id, event_type, severity, title, message, is_read)
       VALUES (?, ?, ?, ?, ?, 0)`
    )
    .bind(crypto.randomUUID(), eventType, severity, title.slice(0, 200), redactSensitiveString(message).slice(0, 600))
    .run()
    .catch(() => {});
}

async function emitAuditAndLog(
  db: D1DatabaseLike,
  opts: {
    actor: string;
    action: string;
    target: string;
    details?: string;
    severity: "INFO" | "SUCCESS" | "WARNING" | "ERROR";
    descriptionFa: string;
    detailsObj?: Record<string, unknown>;
  }
) {
  await db
    .prepare("INSERT INTO audit_events (id, actor, action, target, details) VALUES (?, ?, ?, ?, ?)")
    .bind(
      crypto.randomUUID(),
      opts.actor,
      opts.action,
      opts.target,
      redactSensitiveString(opts.details || "").slice(0, 400)
    )
    .run()
    .catch(() => {});

  await recordActivityLog(db, {
    severity: opts.severity,
    category: "system",
    action: opts.action,
    description: opts.descriptionFa,
    status: opts.severity === "ERROR" ? "failed" : opts.severity === "WARNING" ? "warning" : "success",
    details: opts.detailsObj,
  }).catch(() => {});
}

// ============================================================================
// STORAGE OVERVIEW, LOGICAL ESTIMATION & TREND SNAPSHOTS
// ============================================================================

export async function getStorageOverview(
  db: D1DatabaseLike,
  opts: { now?: Date; captureSnapshotIfStale?: boolean } = {}
) {
  const now = opts.now || new Date();
  const nowIso = now.toISOString();
  const settings = await ensureCleanupSettings(db);
  const caps = await getCleanupDbCapabilities(db);

  // Discover existing tables in SQLite / D1
  const existingTableRows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all<{ name: string }>();
  const existingTableSet = new Set(existingTableRows.results.map((r) => r.name));

  // Query exact row counts & logical payload bytes per known table
  const tableBreakdown: Array<{
    table: string;
    labelFa: string;
    group: string;
    rowCount: number;
    estimatedLogicalBytes: number;
    protectedAlways: boolean;
  }> = [];

  let totalRecords = 0;
  let totalEstimatedLogicalBytes = 0;

  for (const meta of KNOWN_TABLE_BYTE_EXPRS) {
    if (!existingTableSet.has(meta.table)) continue;
    try {
      const row = await db
        .prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(${meta.expr}), 0) as bytes FROM "${meta.table}"`)
        .first<{ cnt: number; bytes: number }>();
      const rowCount = Number(row?.cnt || 0);
      const bytes = Number(row?.bytes || 0);
      totalRecords += rowCount;
      totalEstimatedLogicalBytes += bytes;
      tableBreakdown.push({
        table: meta.table,
        labelFa: meta.labelFa,
        group: meta.group,
        rowCount,
        estimatedLogicalBytes: bytes,
        protectedAlways: meta.protectedAlways,
      });
    } catch {
      const fallback = await db
        .prepare(`SELECT COUNT(*) as cnt FROM "${meta.table}"`)
        .first<{ cnt: number }>()
        .catch(() => ({ cnt: 0 }));
      const rowCount = Number(fallback?.cnt || 0);
      totalRecords += rowCount;
      tableBreakdown.push({
        table: meta.table,
        labelFa: meta.labelFa,
        group: meta.group,
        rowCount,
        estimatedLogicalBytes: rowCount * 128,
        protectedAlways: meta.protectedAlways,
      });
    }
  }

  // Account for any remaining user tables not in KNOWN_TABLE_BYTE_EXPRS
  for (const tbl of existingTableSet) {
    if (KNOWN_TABLE_BYTE_EXPRS.some((k) => k.table === tbl)) continue;
    if (!/^[a-zA-Z0-9_]+$/.test(tbl)) continue;
    const row = await db
      .prepare(`SELECT COUNT(*) as cnt FROM "${tbl}"`)
      .first<{ cnt: number }>()
      .catch(() => ({ cnt: 0 }));
    const rowCount = Number(row?.cnt || 0);
    totalRecords += rowCount;
    const est = rowCount * 96;
    totalEstimatedLogicalBytes += est;
    tableBreakdown.push({
      table: tbl,
      labelFa: tbl,
      group: "system",
      rowCount,
      estimatedLogicalBytes: est,
      protectedAlways: true,
    });
  }

  // Job breakdown counts
  const jobsCountsRow = await db
    .prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status IN ('starting','planning','researching','outlining','writing','reviewing','revising','checking_references','checking_duplicates','evaluating_quality','ready_for_submission','submitting') THEN 1 ELSE 0 END) as active,
         SUM(CASE WHEN status IN ('queued','scheduled') THEN 1 ELSE 0 END) as queued,
         SUM(CASE WHEN status IN ('paused','waiting_for_provider') THEN 1 ELSE 0 END) as pausedOrWaiting,
         SUM(CASE WHEN status IN ('completed','submitted') THEN 1 ELSE 0 END) as completed,
         SUM(CASE WHEN status IN ('failed','cancelled','failed_quality_threshold','submission_failed','submission_verification_failed') THEN 1 ELSE 0 END) as failed,
         SUM(CASE WHEN status = 'submission_pending_verification' THEN 1 ELSE 0 END) as pendingVerification
       FROM article_jobs`
    )
    .first<Record<string, number>>();

  // Compute eligible vs protected counts per cleanup category
  const categoryStats: Array<{
    category: CleanupCategoryKey;
    label: string;
    labelFa: string;
    retentionDays: number;
    enabled: boolean;
    autoAllowed: boolean;
    eligibleCount: number;
    protectedCount: number;
    estimatedLogicalBytesToFree: number;
  }> = [];

  let totalEligibleRecords = 0;
  let totalProtectedRecords = 0;

  for (const key of CLEANUP_CATEGORY_KEYS) {
    const policy = settings.categories[key];
    const cutoffIso = new Date(now.getTime() - policy.retentionDays * 86400_000).toISOString();
    const { plans } = buildCategoryPlans(key, cutoffIso, nowIso, caps);

    let elig = 0;
    let prot = 0;
    let bytes = 0;
    for (const p of plans) {
      if (!existingTableSet.has(p.table)) continue;
      const eRow = await db
        .prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(${p.byteExpr}), 0) as bytes FROM "${p.table}" WHERE ${p.eligibleWhere}`)
        .bind(...p.eligibleBinds)
        .first<{ cnt: number; bytes: number }>()
        .catch(() => ({ cnt: 0, bytes: 0 }));
      const pRow = await db
        .prepare(`SELECT COUNT(*) as cnt FROM "${p.table}" WHERE ${p.protectedWhere}`)
        .bind(...p.protectedBinds)
        .first<{ cnt: number }>()
        .catch(() => ({ cnt: 0 }));
      elig += Number(eRow?.cnt || 0);
      bytes += Number(eRow?.bytes || 0);
      prot += Number(pRow?.cnt || 0);
    }

    totalEligibleRecords += elig;
    totalProtectedRecords += prot;
    categoryStats.push({
      category: key,
      label: policy.label,
      labelFa: policy.labelFa,
      retentionDays: policy.retentionDays,
      enabled: policy.enabled,
      autoAllowed: policy.autoAllowed,
      eligibleCount: elig,
      protectedCount: prot,
      estimatedLogicalBytesToFree: bytes,
    });
  }

  // Active lock & active execution status
  const activeLock = caps.hasCleanupLocks
    ? await db
        .prepare("SELECT * FROM cleanup_locks WHERE lock_name = 'global_cleanup' AND status = 'active' AND datetime(expires_at) > datetime(?)")
        .bind(nowIso)
        .first<Record<string, any>>()
    : null;

  const activeExecution = caps.hasCleanupExecutions
    ? await db
        .prepare("SELECT * FROM cleanup_executions WHERE status IN ('running','paused') ORDER BY started_at DESC LIMIT 1")
        .first<Record<string, any>>()
    : null;

  // Threshold status calculation (only compute quota percentage if quotaBytes is actually known/configured)
  const quotaBytes = settings.storageQuotaBytes;
  const usagePercent =
    quotaBytes && quotaBytes > 0 ? Number(((totalEstimatedLogicalBytes / quotaBytes) * 100).toFixed(2)) : null;
  const storageStatusLevel: "normal" | "warning" | "critical" =
    usagePercent === null
      ? "normal"
      : usagePercent >= settings.storageCriticalPercent
      ? "critical"
      : usagePercent >= settings.storageWarningPercent
      ? "warning"
      : "normal";

  const logsCount = tableBreakdown
    .filter((t) => ["job_logs", "activity_logs", "error_logs", "notification_events"].includes(t.table))
    .reduce((acc, t) => acc + t.rowCount, 0);
  const qualityReportsCount = tableBreakdown.find((t) => t.table === "quality_reports")?.rowCount || 0;
  const auditEventsCount = tableBreakdown.find((t) => t.table === "audit_events")?.rowCount || 0;

  // Optionally capture snapshot (at most once per 15 min)
  if (opts.captureSnapshotIfStale && caps.hasStorageSnapshots) {
    const latestSnap = await db
      .prepare("SELECT captured_at FROM storage_snapshots ORDER BY captured_at DESC LIMIT 1")
      .first<{ captured_at: string }>();
    const latestMs = parseDbUtc(latestSnap?.captured_at) ?? 0;
    if (latestMs === 0 || now.getTime() - latestMs >= 15 * 60_000) {
      await captureStorageSnapshot(db, {
        now,
        totalRecords,
        estimatedLogicalBytes: totalEstimatedLogicalBytes,
        jobsCount: Number(jobsCountsRow?.total || 0),
        logsCount,
        qualityReportsCount,
        auditEventsCount,
        cleanupDeletedRecords: 0,
        tableCounts: Object.fromEntries(tableBreakdown.map((t) => [t.table, t.rowCount])),
      });
    }
  }

  return {
    capturedAt: nowIso,
    sizeMeasurement: {
      estimatedLogicalBytes: totalEstimatedLogicalBytes,
      actualDatabaseBytes: null as number | null,
      quotaBytes,
      usagePercent,
      storageStatusLevel,
      measurementLabelFa: "حجم منطقی تخمینی (محاسبه‌شده از مجموع داده‌های جداول)",
      physicalSizeNoteFa: quotaBytes
        ? "ظرفیت مرجع تنظیم‌شده برای محاسبه آستانه هشدار فعال است؛ حجم فیزیکی صفحات D1 توسط زیرساخت Cloudflare مدیریت می‌شود."
        : "اندازه فیزیکی فایل D1 از داخل Worker مستقیماً در دسترس نیست؛ مقادیر فوق حجم واقعی منطقی رکوردهای ذخیره‌شده است.",
      d1OptimizationNoteFa:
        "حذف ردیف‌ها تعداد رکوردها و رشد فضای منطقی D1 را کاهش می‌دهد. اجرای VACUUM خودکار بدون بررسی انجام نمی‌شود.",
    },
    summary: {
      totalRecords,
      totalEstimatedLogicalBytes,
      totalEligibleRecords,
      totalProtectedRecords,
      jobsCount: Number(jobsCountsRow?.total || 0),
      logsCount,
      qualityReportsCount,
      auditEventsCount,
      oldLogsCount: categoryStats
        .filter((c) => c.category === "execution_logs" || c.category === "activity_logs" || c.category === "error_logs")
        .reduce((acc, c) => acc + c.eligibleCount, 0),
    },
    jobsBreakdown: {
      total: Number(jobsCountsRow?.total || 0),
      active: Number(jobsCountsRow?.active || 0),
      queued: Number(jobsCountsRow?.queued || 0),
      pausedOrWaiting: Number(jobsCountsRow?.pausedOrWaiting || 0),
      completed: Number(jobsCountsRow?.completed || 0),
      failed: Number(jobsCountsRow?.failed || 0),
      pendingVerification: Number(jobsCountsRow?.pendingVerification || 0),
    },
    scheduleStatus: {
      autoCleanupEnabled: settings.autoCleanupEnabled,
      scheduleFrequency: settings.scheduleFrequency,
      preferredWindowStart: settings.preferredWindowStart,
      preferredWindowEnd: settings.preferredWindowEnd,
      timezone: settings.timezone,
      lastCleanupAt: settings.lastCleanupAt,
      lastCleanupStatus: settings.lastCleanupStatus,
      lastCleanupSummary: settings.lastCleanupSummary,
      nextScheduledCleanupAt: settings.nextScheduledCleanupAt,
    },
    activeLock: activeLock
      ? {
          executionId: String(activeLock.execution_id),
          ownerId: String(activeLock.owner_id),
          startedAt: String(activeLock.started_at),
          expiresAt: String(activeLock.expires_at),
        }
      : null,
    activeExecution: activeExecution ? mapExecutionRow(activeExecution) : null,
    categoryStats,
    tableBreakdown: tableBreakdown.sort((a, b) => b.estimatedLogicalBytes - a.estimatedLogicalBytes),
    protectedPolicies: PROTECTED_SYSTEM_POLICY_ITEMS,
  };
}

export async function captureStorageSnapshot(
  db: D1DatabaseLike,
  input?: {
    now?: Date;
    totalRecords?: number;
    estimatedLogicalBytes?: number;
    jobsCount?: number;
    logsCount?: number;
    qualityReportsCount?: number;
    auditEventsCount?: number;
    cleanupDeletedRecords?: number;
    tableCounts?: Record<string, number>;
  }
) {
  if (!(await hasTable(db, "storage_snapshots"))) return null;
  const now = input?.now || new Date();
  const capturedAt = now.toISOString();
  const snapshotDate = capturedAt.slice(0, 10);

  let data = input;
  if (data?.totalRecords === undefined) {
    const ov = await getStorageOverview(db, { now, captureSnapshotIfStale: false });
    data = {
      now,
      totalRecords: ov.summary.totalRecords,
      estimatedLogicalBytes: ov.summary.totalEstimatedLogicalBytes,
      jobsCount: ov.summary.jobsCount,
      logsCount: ov.summary.logsCount,
      qualityReportsCount: ov.summary.qualityReportsCount,
      auditEventsCount: ov.summary.auditEventsCount,
      cleanupDeletedRecords: input?.cleanupDeletedRecords || 0,
      tableCounts: Object.fromEntries(ov.tableBreakdown.map((t) => [t.table, t.rowCount])),
    };
  }

  const id = `snap-${crypto.randomUUID().slice(0, 12)}`;
  await db
    .prepare(
      `INSERT INTO storage_snapshots (
         id, snapshot_date, captured_at, total_records, estimated_logical_bytes,
         jobs_count, logs_count, quality_reports_count, audit_events_count,
         cleanup_deleted_records, table_counts_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      snapshotDate,
      capturedAt,
      Number(data.totalRecords || 0),
      Number(data.estimatedLogicalBytes || 0),
      Number(data.jobsCount || 0),
      Number(data.logsCount || 0),
      Number(data.qualityReportsCount || 0),
      Number(data.auditEventsCount || 0),
      Number(data.cleanupDeletedRecords || 0),
      JSON.stringify(data.tableCounts || {})
    )
    .run();
  return id;
}

export async function getStorageTrends(db: D1DatabaseLike, days = 30) {
  const settings = await ensureCleanupSettings(db);
  if (!(await hasTable(db, "storage_snapshots"))) {
    return { snapshots: [], growthDeltaRecords: 0, growthDeltaBytes: 0, highGrowthDetected: false };
  }
  const safeDays = Math.min(365, Math.max(1, Math.round(days)));
  const cutoffIso = new Date(Date.now() - safeDays * 86400_000).toISOString();
  const rows = await db
    .prepare("SELECT * FROM storage_snapshots WHERE datetime(captured_at) >= datetime(?) ORDER BY captured_at ASC LIMIT 200")
    .bind(cutoffIso)
    .all<Record<string, any>>();

  const snapshots = rows.results.map((r) => ({
    id: String(r.id),
    snapshotDate: String(r.snapshot_date),
    capturedAt: String(r.captured_at),
    totalRecords: Number(r.total_records || 0),
    estimatedLogicalBytes: Number(r.estimated_logical_bytes || 0),
    jobsCount: Number(r.jobs_count || 0),
    logsCount: Number(r.logs_count || 0),
    qualityReportsCount: Number(r.quality_reports_count || 0),
    auditEventsCount: Number(r.audit_events_count || 0),
    cleanupDeletedRecords: Number(r.cleanup_deleted_records || 0),
  }));

  let growthDeltaRecords = 0;
  let growthDeltaBytes = 0;
  if (snapshots.length >= 2) {
    const first = snapshots[0];
    const last = snapshots[snapshots.length - 1];
    growthDeltaRecords = last.totalRecords - first.totalRecords;
    growthDeltaBytes = last.estimatedLogicalBytes - first.estimatedLogicalBytes;
  }
  const highGrowthDetected = growthDeltaRecords >= settings.highGrowthThresholdRecords;
  return {
    snapshots,
    growthDeltaRecords,
    growthDeltaBytes,
    highGrowthDetected,
    highGrowthThresholdRecords: settings.highGrowthThresholdRecords,
  };
}

// ============================================================================
// DRY-RUN PREVIEW (STRICTLY READ-ONLY)
// ============================================================================

export async function previewDatabaseCleanup(
  db: D1DatabaseLike,
  opts: {
    categories?: string[];
    retentionOverrides?: Record<string, number>;
    now?: Date;
  } = {}
): Promise<CleanupPreviewResult> {
  const now = opts.now || new Date();
  const nowIso = now.toISOString();
  const settings = await ensureCleanupSettings(db);
  const caps = await getCleanupDbCapabilities(db);

  const requestedCats: CleanupCategoryKey[] =
    Array.isArray(opts.categories) && opts.categories.length > 0
      ? opts.categories.filter(isValidCleanupCategoryKey)
      : [...CLEANUP_CATEGORY_KEYS];

  const existingTableRows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all<{ name: string }>();
  const existingTableSet = new Set(existingTableRows.results.map((r) => r.name));

  const categories: CleanupPreviewCategoryItem[] = [];
  const globalWarnings: string[] = [];
  let totalEligibleRecords = 0;
  let totalProtectedRecords = 0;
  let totalEstimatedLogicalBytesToFree = 0;

  for (const key of requestedCats) {
    const policy = settings.categories[key];
    const overrideRaw = opts.retentionOverrides?.[key];
    const requestedDays =
      overrideRaw !== undefined && Number.isFinite(Number(overrideRaw))
        ? Math.round(Number(overrideRaw))
        : policy.retentionDays;

    const clampedToMinAge = requestedDays < policy.minAgeDays;
    const effectiveRetentionDays = Math.min(3650, Math.max(policy.minAgeDays, requestedDays));
    const cutoffIso = new Date(now.getTime() - effectiveRetentionDays * 86400_000).toISOString();

    const built = buildCategoryPlans(key, cutoffIso, nowIso, caps);
    const warnings = [...built.warnings];
    if (clampedToMinAge) {
      warnings.push(
        `بازه درخواستی (${requestedDays} روز) کمتر از حداقل ایمنی سرور بود و به ${policy.minAgeDays} روز محدود شد.`
      );
      globalWarnings.push(`${policy.labelFa}: حداقل نگهداری ایمن (${policy.minAgeDays} روز) اعمال شد.`);
    }

    let eligibleCount = 0;
    let protectedCount = 0;
    let estimatedBytes = 0;

    for (const p of built.plans) {
      if (!existingTableSet.has(p.table)) continue;
      const eRow = await db
        .prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(${p.byteExpr}), 0) as bytes FROM "${p.table}" WHERE ${p.eligibleWhere}`)
        .bind(...p.eligibleBinds)
        .first<{ cnt: number; bytes: number }>()
        .catch(() => ({ cnt: 0, bytes: 0 }));
      const pRow = await db
        .prepare(`SELECT COUNT(*) as cnt FROM "${p.table}" WHERE ${p.protectedWhere}`)
        .bind(...p.protectedBinds)
        .first<{ cnt: number }>()
        .catch(() => ({ cnt: 0 }));

      eligibleCount += Number(eRow?.cnt || 0);
      estimatedBytes += Number(eRow?.bytes || 0);
      protectedCount += Number(pRow?.cnt || 0);
    }

    totalEligibleRecords += eligibleCount;
    totalProtectedRecords += protectedCount;
    totalEstimatedLogicalBytesToFree += estimatedBytes;

    categories.push({
      category: key,
      label: policy.label,
      labelFa: policy.labelFa,
      enabled: policy.enabled,
      autoAllowed: policy.autoAllowed,
      retentionDays: policy.retentionDays,
      effectiveRetentionDays,
      clampedToMinAge,
      cutoffUtc: cutoffIso,
      eligibleCount,
      protectedCount,
      estimatedLogicalBytesToFree: estimatedBytes,
      affectedTables: policy.affectedTables,
      protectionReasons: built.protectionReasons,
      foreignKeyImpact: built.foreignKeyImpact,
      warnings,
    });
  }

  return {
    generatedAt: nowIso,
    categories,
    totalEligibleRecords,
    totalProtectedRecords,
    totalEstimatedLogicalBytesToFree,
    warnings: globalWarnings,
    protectedPolicies: PROTECTED_SYSTEM_POLICY_ITEMS,
  };
}

// ============================================================================
// LOCKING, EXECUTION, BATCHING, PAUSE / RESUME / CANCEL & HISTORY
// ============================================================================

async function acquireCleanupLock(
  db: D1DatabaseLike,
  settings: CleanupSettings,
  executionId: string,
  ownerId: string,
  actor: string,
  now: Date
): Promise<{ acquired: true } | { acquired: false; activeExecutionId: string; expiresAt: string }> {
  if (!(await hasTable(db, "cleanup_locks"))) return { acquired: true };
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + settings.lockTtlSeconds * 1000).toISOString();

  const existing = await db
    .prepare("SELECT * FROM cleanup_locks WHERE lock_name = 'global_cleanup'")
    .first<Record<string, any>>();

  if (existing && existing.status === "active") {
    const expMs = parseDbUtc(String(existing.expires_at || ""));
    if (expMs !== null && expMs > now.getTime()) {
      return {
        acquired: false,
        activeExecutionId: String(existing.execution_id),
        expiresAt: String(existing.expires_at),
      };
    }

    // Previous lock expired! Recover safely and mark orphaned execution
    const oldExecId = String(existing.execution_id || "");
    await db
      .prepare("UPDATE cleanup_locks SET status = 'expired' WHERE lock_name = 'global_cleanup'")
      .run();

    if (oldExecId && (await hasTable(db, "cleanup_executions"))) {
      await db
        .prepare(
          `UPDATE cleanup_executions
           SET status = 'partially_completed',
               ended_at = COALESCE(ended_at, ?),
               error_code = 'LOCK_EXPIRED',
               error_details = 'قفل اجرای قبلی منقضی شد و توسط مکانیزم بازیابی ایمن آزاد گردید.',
               updated_at = datetime('now')
           WHERE id = ? AND status = 'running'`
        )
        .bind(nowIso, oldExecId)
        .run();
    }

    await emitCleanupNotification(
      db,
      settings,
      "cleanup_lock_expired",
      "warning",
      "انقضای قفل پاکسازی دیتابیس و بازیابی ایمن",
      `قفل اجرای ${oldExecId} پس از اتمام زمان مجاز منقضی شد و به‌صورت ایمن آزاد گردید.`
    );
    await emitAuditAndLog(db, {
      actor,
      action: "cleanup_lock_expired",
      target: oldExecId || "global_cleanup",
      severity: "WARNING",
      descriptionFa: `قفل منقضی‌شده اجرای پاکسازی (${oldExecId}) بازیابی و آزاد شد.`,
    });
  }

  await db
    .prepare(
      `INSERT INTO cleanup_locks (
         lock_name, execution_id, owner_id, started_at, expires_at, status, last_heartbeat_at, last_progress_at
       ) VALUES ('global_cleanup', ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(lock_name) DO UPDATE SET
         execution_id = excluded.execution_id,
         owner_id = excluded.owner_id,
         started_at = excluded.started_at,
         expires_at = excluded.expires_at,
         status = 'active',
         last_heartbeat_at = excluded.last_heartbeat_at,
         last_progress_at = excluded.last_progress_at`
    )
    .bind(executionId, ownerId, nowIso, expiresIso, nowIso, nowIso)
    .run();

  return { acquired: true };
}

async function heartbeatCleanupLock(
  db: D1DatabaseLike,
  executionId: string,
  ownerId: string,
  ttlSeconds: number,
  now = new Date()
) {
  if (!(await hasTable(db, "cleanup_locks"))) return;
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  await db
    .prepare(
      `UPDATE cleanup_locks
       SET last_heartbeat_at = ?, last_progress_at = ?, expires_at = ?
       WHERE lock_name = 'global_cleanup' AND execution_id = ? AND owner_id = ? AND status = 'active'`
    )
    .bind(nowIso, nowIso, expiresIso, executionId, ownerId)
    .run();
}

async function releaseCleanupLock(db: D1DatabaseLike, executionId: string, ownerId?: string) {
  if (!(await hasTable(db, "cleanup_locks"))) return;
  if (ownerId) {
    await db
      .prepare(
        `UPDATE cleanup_locks
         SET status = 'released', last_heartbeat_at = ?
         WHERE lock_name = 'global_cleanup' AND execution_id = ? AND owner_id = ?`
      )
      .bind(new Date().toISOString(), executionId, ownerId)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE cleanup_locks
         SET status = 'released', last_heartbeat_at = ?
         WHERE lock_name = 'global_cleanup' AND execution_id = ?`
      )
      .bind(new Date().toISOString(), executionId)
      .run();
  }
}

export async function startDatabaseCleanup(
  db: D1DatabaseLike,
  opts: {
    executionType: "manual" | "automatic";
    categories: string[];
    retentionOverrides?: Record<string, number>;
    batchSize?: number;
    maxRecordsPerRun?: number;
    maxBatchesPerRun?: number;
    idempotencyKey?: string;
    actorUsername: string;
    actorUserId?: string | null;
    now?: Date;
  }
): Promise<{
  ok: boolean;
  statusCode: number;
  error?: string;
  deduplicated?: boolean;
  execution?: CleanupExecutionRecord;
}> {
  const caps = await getCleanupDbCapabilities(db);
  if (!caps.hasCleanupExecutions || !caps.hasCleanupSettings) {
    return {
      ok: false,
      statusCode: 400,
      error: "جداول پاکسازی دیتابیس (migration 0010) هنوز روی دیتابیس ایجاد نشده‌اند.",
    };
  }

  const settings = await ensureCleanupSettings(db);
  const now = opts.now || new Date();
  const nowIso = now.toISOString();

  // Deduplicate on idempotencyKey if provided
  if (opts.idempotencyKey) {
    const existingByKey = await db
      .prepare("SELECT * FROM cleanup_executions WHERE idempotency_key = ? LIMIT 1")
      .bind(opts.idempotencyKey)
      .first<Record<string, any>>();
    if (existingByKey) {
      return {
        ok: true,
        statusCode: 200,
        deduplicated: true,
        execution: mapExecutionRow(existingByKey),
      };
    }
  }

  // Validate category keys strictly against allowlist
  const rawCats = Array.isArray(opts.categories) ? opts.categories : [];
  if (rawCats.length === 0) {
    return { ok: false, statusCode: 400, error: "حداقل یک دسته‌بندی پاکسازی باید انتخاب شود." };
  }
  const invalidCat = rawCats.find((c) => !isValidCleanupCategoryKey(c));
  if (invalidCat) {
    return { ok: false, statusCode: 400, error: `دسته‌بندی پاکسازی نامعتبر است: ${invalidCat}` };
  }
  const selectedCategories = Array.from(new Set(rawCats)) as CleanupCategoryKey[];

  // Enforce permission policies
  const resolvedPolicies: Record<string, number> = {};
  for (const key of selectedCategories) {
    const pol = settings.categories[key];
    if (opts.executionType === "manual" && !pol.manualAllowed) {
      return { ok: false, statusCode: 403, error: `پاکسازی دستی برای دسته «${pol.labelFa}» غیرفعال شده است.` };
    }
    if (opts.executionType === "automatic" && (!pol.enabled || !pol.autoAllowed)) {
      return { ok: false, statusCode: 403, error: `پاکسازی خودکار برای دسته «${pol.labelFa}» مجاز نیست.` };
    }
    const override = opts.retentionOverrides?.[key];
    const reqDays =
      override !== undefined && Number.isFinite(Number(override)) ? Math.round(Number(override)) : pol.retentionDays;
    resolvedPolicies[key] = Math.min(3650, Math.max(pol.minAgeDays, reqDays));
  }

  const executionId = `clean-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const ownerId = `worker-${crypto.randomUUID().slice(0, 8)}`;

  const lock = await acquireCleanupLock(db, settings, executionId, ownerId, opts.actorUsername, now);
  if (!lock.acquired) {
    return {
      ok: false,
      statusCode: 409,
      error: `یک عملیات پاکسازی دیگر (${lock.activeExecutionId}) هم‌اکنون در حال اجرا است و قفل تا ${lock.expiresAt} معتبر است.`,
    };
  }

  const initialCheckpoint = {
    currentCategoryIndex: 0,
    processedByCategory: {},
    ...(opts.batchSize !== undefined ? { batchSize: opts.batchSize } : {}),
  };
  await db
    .prepare(
      `INSERT INTO cleanup_executions (
         id, idempotency_key, execution_type, triggered_by_user_id, triggered_by_username,
         started_at, status, selected_categories_json, retention_policies_json,
         checkpoint_json, category_results_json, heartbeat_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, '{}', ?)`
    )
    .bind(
      executionId,
      opts.idempotencyKey || null,
      opts.executionType,
      opts.actorUserId || null,
      opts.actorUsername,
      nowIso,
      JSON.stringify(selectedCategories),
      JSON.stringify(resolvedPolicies),
      JSON.stringify(initialCheckpoint),
      nowIso
    )
    .run();

  await emitCleanupNotification(
    db,
    settings,
    "cleanup_started",
    "info",
    "عملیات پاکسازی دیتابیس آغاز شد",
    `پاکسازی ${opts.executionType === "automatic" ? "خودکار" : "دستی"} توسط ${opts.actorUsername} روی ${selectedCategories.length} دسته آغاز شد.`
  );
  await emitAuditAndLog(db, {
    actor: opts.actorUsername,
    action: "cleanup_started",
    target: executionId,
    details: `type=${opts.executionType}, categories=${selectedCategories.join(",")}`,
    severity: "INFO",
    descriptionFa: `عملیات پاکسازی دیتابیس (${executionId}) آغاز شد.`,
    detailsObj: { executionId, executionType: opts.executionType, categories: selectedCategories },
  });

  const finished = await executeCleanupBatchLoop(db, executionId, ownerId, settings, {
    batchSize: opts.batchSize,
    maxRecordsPerRun: opts.maxRecordsPerRun,
    maxBatchesPerRun: opts.maxBatchesPerRun,
    now,
  });

  return { ok: true, statusCode: 200, execution: finished };
}

async function executeCleanupBatchLoop(
  db: D1DatabaseLike,
  executionId: string,
  ownerId: string,
  settings: CleanupSettings,
  opts: {
    batchSize?: number;
    maxRecordsPerRun?: number;
    maxBatchesPerRun?: number;
    now?: Date;
  } = {}
): Promise<CleanupExecutionRecord> {
  const caps = await getCleanupDbCapabilities(db);
  const startClockMs = Date.now();
  const referenceNow = opts.now || new Date();
  const maxRecordsPerRun = Math.min(5000, Math.max(1, Number(opts.maxRecordsPerRun ?? settings.maxRecordsPerRun)));
  const maxBatchesPerRun = Math.min(100, Math.max(1, Number(opts.maxBatchesPerRun ?? settings.maxBatchesPerRun)));

  inMemoryActiveRunners.add(executionId);

  let execRow = await db.prepare("SELECT * FROM cleanup_executions WHERE id = ?").bind(executionId).first<Record<string, any>>();
  if (!execRow) {
    inMemoryActiveRunners.delete(executionId);
    throw new Error(`Cleanup execution ${executionId} not found`);
  }
  let state = mapExecutionRow(execRow);
  const defaultBatchSize = Math.min(
    200,
    Math.max(1, Number(opts.batchSize ?? state.checkpoint.batchSize ?? settings.defaultBatchSize))
  );
  if (opts.batchSize !== undefined) {
    state.checkpoint.batchSize = defaultBatchSize;
  }

  const existingTableRows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all<{ name: string }>();
  const existingTableSet = new Set(existingTableRows.results.map((r) => r.name));

  let runBatches = 0;
  let runDeleted = 0;
  let stopStatus: CleanupExecutionStatus = "completed";
  let stopReason = "completed_all_categories";
  let errorCode: string | null = null;
  let errorDetails: string | null = null;

  try {
    for (let idx = state.checkpoint.currentCategoryIndex; idx < state.selectedCategories.length; idx++) {
      const catKey = state.selectedCategories[idx];
      if (!isValidCleanupCategoryKey(catKey)) continue;

      const policy = settings.categories[catKey];
      const retentionDays = Math.min(3650, Math.max(policy.minAgeDays, Number(state.retentionPolicies[catKey] ?? policy.retentionDays)));
      const batchSize = Math.min(policy.maxBatchSize, defaultBatchSize);
      const cutoffIso = new Date(referenceNow.getTime() - retentionDays * 86400_000).toISOString();
      const nowIso = referenceNow.toISOString();

      const { plans } = buildCategoryPlans(catKey, cutoffIso, nowIso, caps);

      if (!state.categoryResults[catKey]) {
        state.categoryResults[catKey] = {
          examined: 0,
          deleted: 0,
          skipped: 0,
          protectedCount: 0,
          batches: 0,
          cutoffUtc: cutoffIso,
        };
      }

      // Count protected rows once per category for audit visibility
      let catProtected = 0;
      for (const p of plans) {
        if (!existingTableSet.has(p.table)) continue;
        const pRow = await db
          .prepare(`SELECT COUNT(*) as cnt FROM "${p.table}" WHERE ${p.protectedWhere}`)
          .bind(...p.protectedBinds)
          .first<{ cnt: number }>()
          .catch(() => ({ cnt: 0 }));
        catProtected += Number(pRow?.cnt || 0);
      }
      state.categoryResults[catKey].protectedCount = catProtected;
      state.recordsProtected += catProtected;

      let categoryHaltedByControlOrBudget = false;

      for (const plan of plans) {
        if (!existingTableSet.has(plan.table)) continue;

        while (true) {
          // 1. Check Pause / Cancel flags before EVERY batch
          const controlRow = await db
            .prepare("SELECT pause_requested, cancel_requested FROM cleanup_executions WHERE id = ?")
            .bind(executionId)
            .first<{ pause_requested: number; cancel_requested: number }>();

          if (controlRow?.cancel_requested) {
            stopStatus = "cancelled";
            stopReason = "cancelled_by_admin";
            categoryHaltedByControlOrBudget = true;
            break;
          }
          if (controlRow?.pause_requested) {
            stopStatus = "paused";
            stopReason = "paused_by_admin";
            state.checkpoint.currentCategoryIndex = idx;
            categoryHaltedByControlOrBudget = true;
            break;
          }

          // 2. Check Execution Limits (records, batches, timeout)
          if (runDeleted >= maxRecordsPerRun || runBatches >= maxBatchesPerRun || Date.now() - startClockMs >= settings.executionTimeoutMs) {
            stopStatus = "partially_completed";
            stopReason =
              runDeleted >= maxRecordsPerRun
                ? "max_records_per_run_reached"
                : runBatches >= maxBatchesPerRun
                ? "max_batches_per_run_reached"
                : "execution_timeout_guard";
            state.checkpoint.currentCategoryIndex = idx;
            categoryHaltedByControlOrBudget = true;
            break;
          }

          const remainingCap = Math.max(1, maxRecordsPerRun - runDeleted);
          const effectiveBatchLimit = Math.min(batchSize, remainingCap);

          // 3. Revalidate & fetch bounded batch of eligible primary IDs
          const candidates = await db
            .prepare(`SELECT "${plan.idCol}" as id FROM "${plan.table}" WHERE ${plan.eligibleWhere} LIMIT ?`)
            .bind(...plan.eligibleBinds, effectiveBatchLimit)
            .all<{ id: string }>();

          const ids = candidates.results.map((r) => String(r.id)).filter(Boolean);
          if (ids.length === 0) {
            break; // Done with this plan table
          }

          // 4. Renew lock heartbeat & delete only validated IDs re-applying protected predicate
          await heartbeatCleanupLock(db, executionId, ownerId, settings.lockTtlSeconds, new Date());

          const placeholders = ids.map(() => "?").join(", ");
          const delRes = await db
            .prepare(`DELETE FROM "${plan.table}" WHERE "${plan.idCol}" IN (${placeholders}) AND (${plan.eligibleWhere})`)
            .bind(...ids, ...plan.eligibleBinds)
            .run();

          const deletedCount = Number(delRes.meta?.changes || 0);
          const skippedCount = Math.max(0, ids.length - deletedCount);

          runBatches += 1;
          runDeleted += deletedCount;
          state.batchesExecuted += 1;
          state.recordsExamined += ids.length;
          state.recordsDeleted += deletedCount;
          state.recordsSkipped += skippedCount;
          state.categoryResults[catKey].examined += ids.length;
          state.categoryResults[catKey].deleted += deletedCount;
          state.categoryResults[catKey].skipped += skippedCount;
          state.categoryResults[catKey].batches += 1;
          state.checkpoint.currentCategoryIndex = idx;
          state.checkpoint.processedByCategory[catKey] =
            (state.checkpoint.processedByCategory[catKey] || 0) + deletedCount;

          await db
            .prepare(
              `UPDATE cleanup_executions
               SET records_examined = ?, records_deleted = ?, records_skipped = ?, records_protected = ?,
                   batches_executed = ?, checkpoint_json = ?, category_results_json = ?,
                   heartbeat_at = ?, updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(
              state.recordsExamined,
              state.recordsDeleted,
              state.recordsSkipped,
              state.recordsProtected,
              state.batchesExecuted,
              JSON.stringify({ ...state.checkpoint, stopReason }),
              JSON.stringify(state.categoryResults),
              new Date().toISOString(),
              executionId
            )
            .run();
        }

        if (categoryHaltedByControlOrBudget) break;
      }

      if (categoryHaltedByControlOrBudget) break;
      state.checkpoint.currentCategoryIndex = idx + 1;
    }
  } catch (err: any) {
    stopStatus = "failed";
    stopReason = "execution_error";
    errorCode = "CLEANUP_EXECUTION_ERROR";
    errorDetails = redactSensitiveString(String(err?.message || "Unknown cleanup error")).slice(0, 600);
  } finally {
    inMemoryActiveRunners.delete(executionId);
    await releaseCleanupLock(db, executionId, ownerId);
  }

  const endedIso = new Date().toISOString();
  const durationMs = Math.max(1, Date.now() - startClockMs);
  const summaryFa =
    stopStatus === "completed"
      ? `پاکسازی با موفقیت تکمیل شد: ${state.recordsDeleted} رکورد حذف و ${state.recordsProtected} رکورد محافظت‌شده حفظ گردید.`
      : stopStatus === "paused"
      ? `پاکسازی متوقف (Pause) شد: تاکنون ${state.recordsDeleted} رکورد در ${state.batchesExecuted} دسته پاکسازی شده و قابل ادامه است.`
      : stopStatus === "partially_completed"
      ? `پاکسازی جزئی تا سقف مجاز اجرا انجام شد (${state.recordsDeleted} رکورد حذف شد؛ برای ادامه باقی‌مانده می‌توانید Resume کنید).`
      : stopStatus === "cancelled"
      ? `پاکسازی لغو شد (${state.recordsDeleted} رکورد پیش از لغو پاکسازی شده بود).`
      : `خطا در اجرای پاکسازی: ${errorDetails || "خطای داخلی"}`;

  await db
    .prepare(
      `UPDATE cleanup_executions
       SET status = ?,
           ended_at = CASE WHEN ? = 'paused' THEN NULL ELSE ? END,
           duration_ms = duration_ms + ?,
           records_examined = ?,
           records_deleted = ?,
           records_skipped = ?,
           records_protected = ?,
           batches_executed = ?,
           checkpoint_json = ?,
           category_results_json = ?,
           error_code = ?,
           error_details = ?,
           completion_summary = ?,
           pause_requested = CASE WHEN ? = 'paused' THEN 0 ELSE pause_requested END,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(
      stopStatus,
      stopStatus,
      endedIso,
      durationMs,
      state.recordsExamined,
      state.recordsDeleted,
      state.recordsSkipped,
      state.recordsProtected,
      state.batchesExecuted,
      JSON.stringify({ ...state.checkpoint, stopReason }),
      JSON.stringify(state.categoryResults),
      errorCode,
      errorDetails,
      summaryFa,
      stopStatus,
      executionId
    )
    .run();

  if (stopStatus !== "paused") {
    const nextRun = computeNextScheduledCleanupAt({
      autoCleanupEnabled: settings.autoCleanupEnabled,
      scheduleFrequency: settings.scheduleFrequency,
      preferredWindowStart: settings.preferredWindowStart,
      timezone: settings.timezone,
      lastCleanupAt: endedIso,
    });
    await db
      .prepare(
        `UPDATE cleanup_settings
         SET last_cleanup_at = ?, last_cleanup_status = ?, last_cleanup_summary = ?,
             next_scheduled_cleanup_at = ?, updated_at = datetime('now')
         WHERE id = 'default'`
      )
      .bind(endedIso, stopStatus, summaryFa, nextRun)
      .run();

    // Capture post-cleanup storage snapshot
    await captureStorageSnapshot(db, { cleanupDeletedRecords: state.recordsDeleted }).catch(() => {});

    // Enforce cleanup history retention policy
    const historyCutoff = new Date(
      Date.now() - settings.cleanupHistoryRetentionDays * 86400_000
    ).toISOString();
    await db
      .prepare(
        `DELETE FROM cleanup_executions
         WHERE id != ?
           AND status IN ('completed','partially_completed','failed','cancelled')
           AND datetime(started_at) < datetime(?)`
      )
      .bind(executionId, historyCutoff)
      .run()
      .catch(() => {});
  }

  // Emit completion / pause / failure notifications & audit
  if (stopStatus === "completed") {
    await emitCleanupNotification(db, settings, "cleanup_completed", "success", "پاکسازی دیتابیس تکمیل شد", summaryFa);
  } else if (stopStatus === "partially_completed") {
    await emitCleanupNotification(db, settings, "cleanup_partial", "warning", "پاکسازی جزئی دیتابیس", summaryFa);
  } else if (stopStatus === "paused") {
    await emitCleanupNotification(db, settings, "cleanup_paused", "info", "پاکسازی دیتابیس متوقف شد", summaryFa);
  } else if (stopStatus === "failed") {
    await emitCleanupNotification(db, settings, "cleanup_failed", "error", "خطا در پاکسازی دیتابیس", summaryFa);
  }

  await emitAuditAndLog(db, {
    actor: state.triggeredByUsername,
    action: `cleanup_${stopStatus}`,
    target: executionId,
    details: `deleted=${state.recordsDeleted}, protected=${state.recordsProtected}, reason=${stopReason}`,
    severity: stopStatus === "failed" ? "ERROR" : stopStatus === "partially_completed" ? "WARNING" : "SUCCESS",
    descriptionFa: summaryFa,
    detailsObj: { executionId, status: stopStatus, recordsDeleted: state.recordsDeleted, stopReason },
  });

  const finalRow = await db.prepare("SELECT * FROM cleanup_executions WHERE id = ?").bind(executionId).first<Record<string, any>>();
  return mapExecutionRow(finalRow!);
}

export async function pauseCleanupExecution(
  db: D1DatabaseLike,
  executionId: string | undefined,
  actor: string
): Promise<{ ok: boolean; statusCode: number; error?: string; execution?: CleanupExecutionRecord }> {
  if (!(await hasTable(db, "cleanup_executions"))) {
    return { ok: false, statusCode: 400, error: "جدول اجرای پاکسازی موجود نیست." };
  }
  const targetRow = executionId
    ? await db.prepare("SELECT * FROM cleanup_executions WHERE id = ?").bind(executionId).first<Record<string, any>>()
    : await db.prepare("SELECT * FROM cleanup_executions WHERE status = 'running' ORDER BY started_at DESC LIMIT 1").first<Record<string, any>>();

  if (!targetRow) {
    return { ok: false, statusCode: 404, error: "اجرای در حال کار برای توقف یافت نشد." };
  }
  const targetId = String(targetRow.id);
  if (targetRow.status === "paused") {
    return { ok: true, statusCode: 200, execution: mapExecutionRow(targetRow) };
  }
  if (targetRow.status !== "running") {
    return { ok: false, statusCode: 409, error: `اجرا در وضعیت «${targetRow.status}» قابل توقف نیست.` };
  }

  await db
    .prepare("UPDATE cleanup_executions SET pause_requested = 1, updated_at = datetime('now') WHERE id = ?")
    .bind(targetId)
    .run();

  // If no in-memory batch loop is currently driving this execution in this isolate, pause immediately & release lock
  if (!inMemoryActiveRunners.has(targetId)) {
    const settings = await ensureCleanupSettings(db);
    await db
      .prepare(
        `UPDATE cleanup_executions
         SET status = 'paused', pause_requested = 0,
             completion_summary = 'پاکسازی توسط مدیر متوقف (Pause) شد و آماده ادامه از چک‌پوینت است.',
             updated_at = datetime('now')
         WHERE id = ? AND status = 'running'`
      )
      .bind(targetId)
      .run();
    await releaseCleanupLock(db, targetId);
    await emitCleanupNotification(
      db,
      settings,
      "cleanup_paused",
      "info",
      "توقف عملیات پاکسازی دیتابیس",
      `اجرای پاکسازی (${targetId}) توسط ${actor} متوقف شد.`
    );
    await emitAuditAndLog(db, {
      actor,
      action: "cleanup_paused",
      target: targetId,
      severity: "INFO",
      descriptionFa: `اجرای پاکسازی (${targetId}) متوقف شد.`,
    });
  }

  const updated = await db.prepare("SELECT * FROM cleanup_executions WHERE id = ?").bind(targetId).first<Record<string, any>>();
  return { ok: true, statusCode: 200, execution: mapExecutionRow(updated!) };
}

export async function resumeCleanupExecution(
  db: D1DatabaseLike,
  executionId: string | undefined,
  actor: string,
  opts: { maxRecordsPerRun?: number; maxBatchesPerRun?: number; now?: Date } = {}
): Promise<{ ok: boolean; statusCode: number; error?: string; execution?: CleanupExecutionRecord }> {
  if (!(await hasTable(db, "cleanup_executions"))) {
    return { ok: false, statusCode: 400, error: "جدول اجرای پاکسازی موجود نیست." };
  }

  const targetRow = executionId
    ? await db.prepare("SELECT * FROM cleanup_executions WHERE id = ?").bind(executionId).first<Record<string, any>>()
    : await db
        .prepare("SELECT * FROM cleanup_executions WHERE status IN ('paused','partially_completed') ORDER BY started_at DESC LIMIT 1")
        .first<Record<string, any>>();

  if (!targetRow) {
    return { ok: false, statusCode: 404, error: "اجرای متوقف‌شده یا نیمه‌تمامی برای از سرگیری یافت نشد." };
  }
  const targetId = String(targetRow.id);
  if (targetRow.status !== "paused" && targetRow.status !== "partially_completed") {
    return { ok: false, statusCode: 409, error: `اجرا در وضعیت «${targetRow.status}» قابل از سرگیری نیست.` };
  }

  const settings = await ensureCleanupSettings(db);
  const now = opts.now || new Date();
  const ownerId = `worker-${crypto.randomUUID().slice(0, 8)}`;
  const lock = await acquireCleanupLock(db, settings, targetId, ownerId, actor, now);
  if (!lock.acquired) {
    return {
      ok: false,
      statusCode: 409,
      error: `عملیات دیگری (${lock.activeExecutionId}) هم‌اکنون قفل پاکسازی را در اختیار دارد.`,
    };
  }

  await db
    .prepare(
      `UPDATE cleanup_executions
       SET status = 'running', pause_requested = 0, cancel_requested = 0, ended_at = NULL,
           heartbeat_at = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(now.toISOString(), targetId)
    .run();

  await emitCleanupNotification(
    db,
    settings,
    "cleanup_resumed",
    "info",
    "از سرگیری پاکسازی دیتابیس",
    `اجرای پاکسازی (${targetId}) توسط ${actor} از آخرین چک‌پوینت از سر گرفته شد.`
  );
  await emitAuditAndLog(db, {
    actor,
    action: "cleanup_resumed",
    target: targetId,
    severity: "INFO",
    descriptionFa: `اجرای پاکسازی (${targetId}) از سر گرفته شد.`,
  });

  const finished = await executeCleanupBatchLoop(db, targetId, ownerId, settings, {
    maxRecordsPerRun: opts.maxRecordsPerRun,
    maxBatchesPerRun: opts.maxBatchesPerRun,
    now,
  });

  return { ok: true, statusCode: 200, execution: finished };
}

export async function cancelCleanupExecution(
  db: D1DatabaseLike,
  executionId: string | undefined,
  actor: string
): Promise<{ ok: boolean; statusCode: number; error?: string; execution?: CleanupExecutionRecord }> {
  if (!(await hasTable(db, "cleanup_executions"))) {
    return { ok: false, statusCode: 400, error: "جدول اجرای پاکسازی موجود نیست." };
  }

  const targetRow = executionId
    ? await db.prepare("SELECT * FROM cleanup_executions WHERE id = ?").bind(executionId).first<Record<string, any>>()
    : await db
        .prepare("SELECT * FROM cleanup_executions WHERE status IN ('running','paused','partially_completed') ORDER BY started_at DESC LIMIT 1")
        .first<Record<string, any>>();

  if (!targetRow) {
    return { ok: false, statusCode: 404, error: "اجرای فعالی برای لغو یافت نشد." };
  }
  const targetId = String(targetRow.id);
  if (targetRow.status === "completed" || targetRow.status === "cancelled") {
    return { ok: false, statusCode: 409, error: `اجرا قبلاً در وضعیت «${targetRow.status}» پایان یافته است.` };
  }

  await db
    .prepare("UPDATE cleanup_executions SET cancel_requested = 1, updated_at = datetime('now') WHERE id = ?")
    .bind(targetId)
    .run();

  if (!inMemoryActiveRunners.has(targetId)) {
    const endedIso = new Date().toISOString();
    await db
      .prepare(
        `UPDATE cleanup_executions
         SET status = 'cancelled', ended_at = ?, cancel_requested = 0,
             completion_summary = 'پاکسازی توسط مدیر لغو شد.', updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(endedIso, targetId)
      .run();
    await releaseCleanupLock(db, targetId);
    await emitAuditAndLog(db, {
      actor,
      action: "cleanup_cancelled",
      target: targetId,
      severity: "WARNING",
      descriptionFa: `اجرای پاکسازی (${targetId}) توسط مدیر لغو شد.`,
    });
  }

  const updated = await db.prepare("SELECT * FROM cleanup_executions WHERE id = ?").bind(targetId).first<Record<string, any>>();
  return { ok: true, statusCode: 200, execution: mapExecutionRow(updated!) };
}

export async function getCleanupStatusAndHistory(
  db: D1DatabaseLike,
  opts: { limit?: number; executionId?: string } = {}
) {
  const settings = await ensureCleanupSettings(db);
  if (!(await hasTable(db, "cleanup_executions"))) {
    return { activeExecution: null, activeLock: null, executions: [], settings };
  }

  if (opts.executionId) {
    const row = await db.prepare("SELECT * FROM cleanup_executions WHERE id = ?").bind(opts.executionId).first<Record<string, any>>();
    return { execution: row ? mapExecutionRow(row) : null };
  }

  const limit = Math.min(100, Math.max(1, Number(opts.limit || 30)));
  const [execRows, lockRow] = await Promise.all([
    db.prepare("SELECT * FROM cleanup_executions ORDER BY started_at DESC LIMIT ?").bind(limit).all<Record<string, any>>(),
    hasTable(db, "cleanup_locks").then((ok) =>
      ok ? db.prepare("SELECT * FROM cleanup_locks WHERE lock_name = 'global_cleanup'").first<Record<string, any>>() : null
    ),
  ]);

  const executions = execRows.results.map(mapExecutionRow);
  const activeExecution = executions.find((e) => e.status === "running" || e.status === "paused") || null;

  return {
    activeExecution,
    activeLock: lockRow && lockRow.status === "active" ? lockRow : null,
    executions,
    settings,
  };
}

function mapExecutionRow(row: Record<string, any>): CleanupExecutionRecord {
  const parseJson = <T,>(raw: unknown, fallback: T): T => {
    if (!raw || typeof raw !== "string") return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return {
    id: String(row.id),
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    executionType: row.execution_type === "automatic" ? "automatic" : "manual",
    triggeredByUserId: row.triggered_by_user_id ? String(row.triggered_by_user_id) : null,
    triggeredByUsername: String(row.triggered_by_username || "admin"),
    startedAt: String(row.started_at),
    endedAt: row.ended_at ? String(row.ended_at) : null,
    status: String(row.status) as CleanupExecutionStatus,
    selectedCategories: parseJson<CleanupCategoryKey[]>(row.selected_categories_json, []),
    retentionPolicies: parseJson<Record<string, number>>(row.retention_policies_json, {}),
    checkpoint: parseJson(row.checkpoint_json, { currentCategoryIndex: 0, processedByCategory: {} }),
    categoryResults: parseJson(row.category_results_json, {}),
    recordsExamined: Number(row.records_examined || 0),
    recordsDeleted: Number(row.records_deleted || 0),
    recordsSkipped: Number(row.records_skipped || 0),
    recordsProtected: Number(row.records_protected || 0),
    batchesExecuted: Number(row.batches_executed || 0),
    durationMs: Number(row.duration_ms || 0),
    errorCode: row.error_code ? String(row.error_code) : null,
    errorDetails: row.error_details ? String(row.error_details) : null,
    completionSummary: row.completion_summary ? String(row.completion_summary) : null,
    heartbeatAt: row.heartbeat_at ? String(row.heartbeat_at) : null,
    pauseRequested: Boolean(row.pause_requested),
    cancelRequested: Boolean(row.cancel_requested),
  };
}

// ============================================================================
// SCHEDULED CRON EVALUATION & STORAGE ALERT MONITOR
// ============================================================================

export async function evaluateScheduledCleanupCron(
  db: D1DatabaseLike,
  now = new Date()
): Promise<{
  executed: boolean;
  reason: string;
  executionId?: string;
  deletedRecords?: number;
}> {
  if (!(await hasTable(db, "cleanup_settings"))) {
    return { executed: false, reason: "Cleanup tables not migrated" };
  }

  const settings = await ensureCleanupSettings(db);

  // Storage threshold monitoring + snapshot even if auto-cleanup is disabled
  const overview = await getStorageOverview(db, { now, captureSnapshotIfStale: true }).catch(() => null);
  if (overview) {
    if (
      overview.sizeMeasurement.storageStatusLevel === "warning" ||
      overview.sizeMeasurement.storageStatusLevel === "critical"
    ) {
      // Avoid duplicate storage_warning notifications within 12 hours
      const recentWarn = await db
        .prepare(
          `SELECT id FROM notification_events
           WHERE event_type = 'storage_warning' AND datetime(created_at) >= datetime(?)
           LIMIT 1`
        )
        .bind(new Date(now.getTime() - 12 * 3600_000).toISOString())
        .first();
      if (!recentWarn) {
        await emitCleanupNotification(
          db,
          settings,
          "storage_warning",
          overview.sizeMeasurement.storageStatusLevel === "critical" ? "error" : "warning",
          "هشدار ظرفیت فضای دیتابیس",
          `مصرف تخمینی به ${overview.sizeMeasurement.usagePercent}% از ظرفیت مرجع رسیده است (${overview.summary.totalEligibleRecords} رکورد قابل پاکسازی).`
        );
      }
    }

    const trends = await getStorageTrends(db, 7).catch(() => null);
    if (trends?.highGrowthDetected) {
      const recentGrowth = await db
        .prepare(
          `SELECT id FROM notification_events
           WHERE event_type = 'storage_high_growth' AND datetime(created_at) >= datetime(?)
           LIMIT 1`
        )
        .bind(new Date(now.getTime() - 12 * 3600_000).toISOString())
        .first();
      if (!recentGrowth) {
        await emitCleanupNotification(
          db,
          settings,
          "storage_high_growth",
          "warning",
          "رشد غیرعادی رکوردهای دیتابیس",
          `در ۷ روز اخیر ${trends.growthDeltaRecords} رکورد به دیتابیس اضافه شده است (آستانه: ${settings.highGrowthThresholdRecords}).`
        );
      }
    }
  }

  if (!settings.autoCleanupEnabled) {
    return { executed: false, reason: "Automatic database cleanup is disabled" };
  }

  if (
    !isWithinPreferredWindow(
      settings.preferredWindowStart,
      settings.preferredWindowEnd,
      settings.timezone,
      now
    )
  ) {
    return {
      executed: false,
      reason: `Outside preferred cleanup window (${settings.preferredWindowStart}-${settings.preferredWindowEnd} ${settings.timezone})`,
    };
  }

  // Frequency due-check + idempotency key per scheduled period
  const tz = isValidIanaTimezone(settings.timezone) ? settings.timezone : "Asia/Tehran";
  const local = getZonedParts(now, tz);
  const localDateKey = `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;

  let periodKey = `daily:${localDateKey}`;
  if (settings.lastCleanupAt) {
    const lastMs = parseDbUtc(settings.lastCleanupAt);
    if (lastMs !== null) {
      const elapsedHours = (now.getTime() - lastMs) / 3600_000;
      if (settings.scheduleFrequency === "daily") {
        const lastLocal = getZonedParts(new Date(lastMs), tz);
        const lastDateKey = `${lastLocal.year}-${String(lastLocal.month).padStart(2, "0")}-${String(lastLocal.day).padStart(2, "0")}`;
        if (lastDateKey === localDateKey && settings.lastCleanupStatus !== "partially_completed") {
          return { executed: false, reason: "Daily cleanup already executed for today" };
        }
      } else if (settings.scheduleFrequency === "weekly") {
        periodKey = `weekly:${localDateKey.slice(0, 7)}w${Math.ceil(local.day / 7)}`;
        if (elapsedHours < 156 && settings.lastCleanupStatus !== "partially_completed") {
          return { executed: false, reason: "Weekly cleanup period already satisfied" };
        }
      } else if (settings.scheduleFrequency === "every_12_hours") {
        periodKey = `12h:${localDateKey}:${local.hour < 12 ? "am" : "pm"}`;
        if (elapsedHours < 11.5 && settings.lastCleanupStatus !== "partially_completed") {
          return { executed: false, reason: "12-hour cleanup interval not yet elapsed" };
        }
      } else if (settings.scheduleFrequency === "every_6_hours") {
        periodKey = `6h:${localDateKey}:${Math.floor(local.hour / 6)}`;
        if (elapsedHours < 5.5 && settings.lastCleanupStatus !== "partially_completed") {
          return { executed: false, reason: "6-hour cleanup interval not yet elapsed" };
        }
      }
    }
  }

  // Only select categories explicitly enabled AND allowed for automatic cleanup
  const autoCategories = CLEANUP_CATEGORY_KEYS.filter(
    (k) => settings.categories[k].enabled && settings.categories[k].autoAllowed
  );
  if (autoCategories.length === 0) {
    return { executed: false, reason: "No categories enabled for automatic cleanup" };
  }

  const res = await startDatabaseCleanup(db, {
    executionType: "automatic",
    categories: autoCategories,
    idempotencyKey: `auto:${periodKey}`,
    actorUsername: "cron_scheduler",
    now,
  });

  if (!res.ok || !res.execution) {
    return { executed: false, reason: res.error || "Skipped due to lock or validation" };
  }

  return {
    executed: !res.deduplicated,
    reason: res.deduplicated
      ? "Automatic cleanup already ran for this period"
      : `Automatic cleanup ${res.execution.status}`,
    executionId: res.execution.id,
    deletedRecords: res.execution.recordsDeleted,
  };
}
