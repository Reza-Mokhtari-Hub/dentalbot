export type ProviderProtocol =
  | "gemini"
  | "openai_compatible"
  | "anthropic_messages"
  | "cloudflare_ai";

export type BillingTier =
  | "free_tier"
  | "free_trial"
  | "pay_as_you_go"
  | "paid_subscription"
  | "self_hosted"
  | "unknown";

export type ProviderHealthStatus =
  | "healthy"
  | "rate_limited"
  | "quota_exhausted"
  | "credits_exhausted"
  | "temporarily_unavailable"
  | "invalid_api_key"
  | "model_unavailable"
  | "disabled"
  | "unknown";

export type TaskType =
  | "topic_planning"
  | "research_synthesis"
  | "article_outlining"
  | "article_writing"
  | "article_editing"
  | "quality_evaluation"
  | "medical_evidence_review"
  | "seo_metadata"
  | "category_classification"
  | "duplicate_detection"
  | "reference_validation";

export const ALL_TASK_TYPES: TaskType[] = [
  "topic_planning",
  "research_synthesis",
  "article_outlining",
  "article_writing",
  "article_editing",
  "quality_evaluation",
  "medical_evidence_review",
  "seo_metadata",
  "category_classification",
  "duplicate_detection",
  "reference_validation",
];

export type JobStatus =
  | "scheduled"
  | "queued"
  | "starting"
  | "planning"
  | "researching"
  | "outlining"
  | "writing"
  | "reviewing"
  | "revising"
  | "checking_references"
  | "checking_duplicates"
  | "evaluating_quality"
  | "ready_for_submission"
  | "submitting"
  | "submitted"
  | "completed"
  | "waiting_for_provider"
  | "failed"
  | "cancelled"
  | "paused";

export type ScheduleMode = "daily" | "interval" | "weekly" | "custom";

export type ArticleFormat =
  | "comprehensive_guide"
  | "clinical_guide"
  | "evidence_summary"
  | "topic_comparison"
  | "step_by_step_checklist"
  | "faq"
  | "case_based"
  | "common_mistakes"
  | "clinical_decision_support"
  | "research_update"
  | "material_review"
  | "exam_prep"
  | "student_resource"
  | "technology_explanation";

export type ArticleLength = "short" | "standard" | "detailed" | "comprehensive";

export interface QualityWeights {
  scientificAccuracy: number;
  practicalUsefulness: number;
  originality: number;
  completeness: number;
  educationalClarity: number;
  logicalStructure: number;
  persianQuality: number;
  seoQuality: number;
}

export interface D1PreparedResult<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: {
    changes: number;
    last_row_id: number;
  };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1PreparedResult<T>>;
  run(): Promise<D1PreparedResult>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec(query: string): Promise<{ count: number; duration: number }>;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<D1PreparedResult<T>[]>;
}

export interface WorkersAIBindingLike {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface WorkerEnv {
  DB: D1DatabaseLike;
  AI?: WorkersAIBindingLike;
  ASSETS?: {
    fetch(request: Request | string): Promise<Response>;
  };
  ARTICLE_QUEUE?: {
    send(body: unknown): Promise<void>;
  };
  ENCRYPTION_MASTER_KEY?: string;
  WORKER_ADMIN_HMAC_SECRET?: string;
  BOT_ADMIN_USERNAME?: string;
  BOT_ADMIN_PASSWORD?: string;
  DENTALFY_AUTOMATION_TOKEN?: string;
  DENTALFY_BASE_URL?: string;
  DEFAULT_LANGUAGE?: string;
  DEFAULT_TIMEZONE?: string;
  ALLOWED_ORIGINS?: string;
  /** Optional internal bridge for local/in-process Dentalfy API invocation */
  LOCAL_DENTALFY_FETCH?: (path: string, init?: RequestInit) => Promise<Response>;
}

export interface ProviderCatalogEntry {
  slug: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  websiteUrl: string;
  docsUrl: string;
  apiKeyPageUrl: string;
  pricingUrl: string;
  modelCatalogUrl: string;
  billingTier: BillingTier;
  trialAvailable: boolean;
  requiresPaymentWarning: boolean;
  limitations: string;
  supportedProtocols: ProviderProtocol[];
  defaultModelsHint?: string[];
}

export interface NormalizedModelInfo {
  modelId: string;
  displayName: string;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputModalities: string[];
  outputModalities: string[];
  supportsJson: boolean | null;
  supportsTools: boolean | null;
  supportsReasoning: boolean | null;
  supportsVision: boolean | null;
  supportsEmbeddings: boolean | null;
  isFreeTier: boolean | null;
  pricingSummary: string;
}

export type FailureCategory =
  | "rate_limit"
  | "daily_quota"
  | "monthly_quota"
  | "credits_exhausted"
  | "auth_invalid"
  | "server_error"
  | "timeout"
  | "network_error"
  | "model_unavailable"
  | "invalid_response"
  | "unknown";

export interface ClassifiedProviderError {
  category: FailureCategory;
  httpStatus: number | null;
  retryable: boolean;
  skipModelImmediately: boolean;
  retryAfterSeconds: number | null;
  message: string;
}

export interface GenerateTextRequest {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxOutputTokens?: number;
  jsonMode?: boolean;
  jsonSchema?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface GenerateTextResponse {
  text: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
  isCostEstimated: boolean;
  observedRemainingRequests?: number | null;
  observedRemainingTokens?: number | null;
  observedResetAt?: string | null;
}

export interface VerifiedReference {
  title: string;
  authors: string;
  journal: string;
  year: string;
  doi?: string;
  pmid?: string;
  url: string;
  sourceProvider: "pubmed" | "europe_pmc" | "crossref" | "openalex";
  studyType: string;
  evidenceRank: number;
  verified: boolean;
  abstractSnippet?: string;
}

export interface DentalfyBlock {
  id: string;
  type: "text" | "heading" | "image" | "video" | "pdf" | "quote" | "list" | "divider" | "html" | "quiz" | "code";
  value: unknown;
}

export type AuthorConnectionStatus =
  | "connected"
  | "disconnected"
  | "expired"
  | "failed"
  | "unavailable";

export type AuthorAuthMode = "author_session" | "automation_token";

export interface AuthorConnectionPublic {
  email: string;
  dentalfyBaseUrl: string;
  authMode: AuthorAuthMode;
  hasStoredPassword: boolean;
  connectionStatus: AuthorConnectionStatus;
  authorId: string | null;
  authorName: string | null;
  authorRole: string | null;
  authorPermissions: string[];
  canPublishDirectly: boolean;
  lastLoginAt: string | null;
  lastVerifiedAt: string | null;
  sessionExpiresAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  loginAttemptCount: number;
  failedAttemptCount: number;
  lastAttemptAt: string | null;
  rateLimitedUntil: string | null;
}

export type LogSeverity = "INFO" | "SUCCESS" | "WARNING" | "ERROR" | "CRITICAL";

export type ActivityCategory =
  | "startup"
  | "scheduler"
  | "ai_provider"
  | "generation"
  | "dentalfy_submit"
  | "duplicate"
  | "category"
  | "image"
  | "auth"
  | "api"
  | "config"
  | "retry"
  | "reporting"
  | "system";

export interface ActivityLogRecord {
  id: string;
  timestamp_utc: string;
  display_timestamp: string;
  timezone: string;
  severity: LogSeverity;
  category: ActivityCategory;
  action: string;
  description: string;
  status: "success" | "failed" | "info" | "warning";
  job_id: string | null;
  article_id: string | null;
  provider_id: string | null;
  model_id: string | null;
  duration_ms: number | null;
  error_code: string | null;
  details_json: string | null;
  created_at: string;
}

export interface ErrorLogRecord {
  id: string;
  activity_log_id: string | null;
  timestamp_utc: string;
  display_timestamp: string;
  timezone: string;
  severity: "WARNING" | "ERROR" | "CRITICAL";
  category: ActivityCategory;
  action: string;
  message: string;
  error_code: string | null;
  stack_or_details: string | null;
  job_id: string | null;
  article_id: string | null;
  is_resolved: number;
  created_at: string;
}

export interface WeeklyReportSummary {
  periodStartUtc: string;
  periodEndUtc: string;
  periodLabel: string;
  timezone: string;
  totalBotExecutions: number;
  articlesGeneratedCount: number;
  articlesSubmittedCount: number;
  articlesPublishedCount: number;
  draftsSavedCount: number;
  pendingReviewCount: number;
  failedRunsCount: number;
  aiProviderUsage: Array<{
    providerId: string;
    providerName: string;
    requests: number;
    totalTokens: number;
    estimatedCostUsd: number;
    failures: number;
  }>;
  modelFallbacksAndFailures: {
    totalFailoverEvents: number;
    byCategory: Record<string, number>;
    details: Array<{
      providerId: string;
      modelId: string;
      failureCategory: string;
      fallbackProviderId: string | null;
      fallbackModelId: string | null;
      eventuallySucceeded: boolean;
      count: number;
    }>;
  };
  duplicatesDetectedAndSkipped: number;
  authFailuresAndExpirations: {
    loginFailures: number;
    sessionExpirations: number;
    totalAuthErrors: number;
  };
  scheduledJobsSummary: {
    totalScheduledDispatched: number;
    manualJobsDispatched: number;
    completedJobs: number;
    failedJobs: number;
    waitingForProviderJobs: number;
    avgGenerationDurationMs: number;
  };
  mostFrequentErrors: Array<{
    errorCode: string;
    category: string;
    messageSample: string;
    count: number;
    lastOccurredAt: string;
  }>;
  criticalProblemsRequiringAttention: string[];
  recommendedCorrectiveActions: string[];
  activityTotalsBySeverity: Record<string, number>;
}

