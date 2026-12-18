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
  | "configuration_missing"
  | "disabled"
  | "unknown";

export type CanonicalTaskType =
  | "topic_selection"
  | "topic_planning"
  | "research"
  | "research_synthesis"
  | "article_outline"
  | "article_drafting"
  | "article_expansion"
  | "article_rewriting"
  | "seo_optimization"
  | "title_generation"
  | "meta_description"
  | "faq_generation"
  | "content_review"
  | "fact_checking"
  | "medical_accuracy_review"
  | "persian_language_review"
  | "final_article_validation"
  | "category_classification"
  | "duplicate_detection"
  | "image_query_generation"
  | "image_relevance_check";

export type LegacyTaskType =
  | "article_outlining"
  | "article_writing"
  | "article_editing"
  | "quality_evaluation"
  | "medical_evidence_review"
  | "seo_metadata"
  | "reference_validation";

export type TaskType = CanonicalTaskType | LegacyTaskType;

export const CANONICAL_TASK_TYPES: CanonicalTaskType[] = [
  "topic_selection",
  "topic_planning",
  "research",
  "research_synthesis",
  "article_outline",
  "article_drafting",
  "article_expansion",
  "article_rewriting",
  "seo_optimization",
  "title_generation",
  "meta_description",
  "faq_generation",
  "content_review",
  "fact_checking",
  "medical_accuracy_review",
  "persian_language_review",
  "final_article_validation",
  "category_classification",
  "duplicate_detection",
  "image_query_generation",
  "image_relevance_check",
];

/** Backward-compatible list preserving original 11 legacy keys for existing API consumers */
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

export type AuditClassification =
  | "VERIFIED_HEALTHY"
  | "HEALTHY_BUT_UNTESTED_FOR_SOME_TASKS"
  | "DEGRADED"
  | "TEMPORARILY_UNAVAILABLE"
  | "RATE_LIMITED"
  | "QUOTA_EXHAUSTED"
  | "AUTHENTICATION_FAILED"
  | "MODEL_NOT_FOUND"
  | "MODEL_DEPRECATED"
  | "MODEL_UNSUPPORTED"
  | "MODEL_INCOMPATIBLE"
  | "MODEL_DUPLICATE"
  | "INVALID_CONFIGURATION"
  | "CONFIGURATION_MISSING"
  | "UNKNOWN";

export type TestStatus =
  | "PASSED"
  | "FAILED"
  | "PARTIALLY_PASSED"
  | "UNSUPPORTED"
  | "SKIPPED"
  | "RATE_LIMITED"
  | "QUOTA_EXHAUSTED"
  | "CONFIGURATION_MISSING"
  | "NOT_TESTED";

export type QuotaState =
  | "AVAILABLE"
  | "RATE_LIMITED"
  | "QUOTA_EXHAUSTED"
  | "UNKNOWN"
  | "RESET_PENDING";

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
  | "failed_quality_threshold"
  | "ready_for_submission"
  | "submitting"
  | "submission_pending_verification"
  | "submission_verification_failed"
  | "submission_failed"
  | "submitted"
  | "completed"
  | "waiting_for_provider"
  | "failed"
  | "needs_review"
  | "cancelled"
  | "paused";

export type StepExecutionType =
  | "ai_model"
  | "external_research_api"
  | "local_evaluation"
  | "dentalfy_api"
  | "database_io"
  | "pending";

export type StepExecutionState =
  | "waiting"
  | "queued"
  | "running"
  | "waiting_for_provider"
  | "waiting_for_review"
  | "waiting_for_db"
  | "retrying"
  | "recoverable_failure"
  | "permanently_failed"
  | "completed";

export type StepLifecycleEvent =
  | "step_queued"
  | "step_started"
  | "step_heartbeat"
  | "step_progress"
  | "step_waiting_for_provider"
  | "step_ai_request_started"
  | "step_ai_request_completed"
  | "step_ai_request_failed"
  | "step_database_operation_started"
  | "step_database_operation_completed"
  | "step_completed"
  | "step_failed"
  | "step_timeout"
  | "stale_execution_detected"
  | "execution_lease_recovered"
  | "job_resumed"
  | "next_step_scheduled"
  | "WORKFLOW_STAGE_COMPLETED"
  | "NEXT_STAGE_CREATED"
  | "NEXT_STAGE_QUEUED"
  | "NEXT_STAGE_DISPATCH_REQUESTED"
  | "DISPATCHER_STARTED"
  | "QUEUE_RECORD_FOUND"
  | "QUEUE_RECORD_CLAIMED"
  | "STAGE_EXECUTION_STARTED"
  | "NEXT_STAGE_AUTOMATICALLY_STARTED"
  | "HEARTBEAT_UPDATED"
  | "HEARTBEAT_UPDATE_FAILED"
  | "HEARTBEAT_STALE"
  | "LEASE_EXPIRED"
  | "LEASE_LOST"
  | "STALE_JOB_DETECTED"
  | "LEASE_RECOVERED"
  | "EXECUTION_RECOVERED"
  | "SUBMISSION_VALIDATION_FAILED"
  | "QUALITY_GATE_BLOCKED"
  | "FEATURED_IMAGE_READY"
  | "FEATURED_IMAGE_FAILED"
  | "IMAGE_SLOT_RESOLVED"
  | "IMAGE_SLOT_DROPPED"
  | "MEDIA_PREFLIGHT_FAILED"
  | "SECTION_EXPANDED"
  | "SECTION_AUTO_EXPANDED"
  | "SECTION_ACCEPTED_SHORT_AFTER_EXPANSIONS"
  | "LENGTH_GATE_BLOCKED"
  | "LENGTH_SHORTFALL_NEEDS_REVIEW"
  | "SUBMISSION_STARTED"
  | "SUBMISSION_HTTP_RESPONSE"
  | "SUBMISSION_ASYNC_ACCEPTED"
  | "SUBMISSION_VERIFICATION_STARTED"
  | "SUBMISSION_VERIFICATION_SUCCEEDED"
  | "SUBMISSION_VERIFICATION_FAILED"
  | "SUBMISSION_VERIFICATION_INCONCLUSIVE";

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

export type ArticleLength = "short" | "standard" | "detailed" | "deep" | "comprehensive";

export type EffectiveConfigValueSource =
  | "job_override"
  | "category_override"
  | "settings_override"
  | "depth_profile:short"
  | "depth_profile:standard"
  | "depth_profile:detailed"
  | "depth_profile:deep"
  | "depth_profile:comprehensive";

export interface EffectiveDepthConfig {
  depth: ArticleLength;
  targetWords: number;
  minWords: number;
  sectionCount: number;
  sources: {
    depth: EffectiveConfigValueSource;
    targetWords: EffectiveConfigValueSource;
    minWords: EffectiveConfigValueSource;
    sectionCount: EffectiveConfigValueSource;
  };
  promptVersionNumber?: number | null;
  promptVersionId?: string | null;
}

export interface AiCallEvent {
  id: string;
  timestamp: string;
  stage: string;
  taskType: string;
  sectionHeading?: string;
  providerId: string;
  modelId: string;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  finishReason?: string | null;
  truncated?: boolean;
  succeeded: boolean;
  errorMessage?: string;
}

export interface TerminologyFlag {
  term: string;
  kind: "garbled_spelling" | "missing_english_equivalent" | "inconsistent_usage";
  severity: "moderate" | "serious";
  suggestion: string;
  sentenceSnippet?: string;
}

export interface OutlineValidationResult {
  valid: boolean;
  h2Count: number;
  tableCount: number;
  extraSectionsCount: number;
  plannedTotalWords: number;
  missingRoles: string[];
  errors: string[];
  attempt: number;
}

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

export type Ai = WorkersAIBindingLike;

export interface WorkerEnv {
  DB: D1DatabaseLike;
  AI?: Ai;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  ASSETS?: {
    fetch(request: Request | string): Promise<Response>;
  };
  ARTICLE_QUEUE?: {
    send(body: unknown): Promise<void>;
  };
  SELF?: {
    fetch: typeof fetch;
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
  WORKER_PUBLIC_URL?: string;
  UNSPLASH_ACCESS_KEY?: string;
  PEXELS_API_KEY?: string;
  PIXABAY_API_KEY?: string;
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
  supportsTextOutput?: boolean;
  supportsAudioOutput?: boolean;
  supportsImageOutput?: boolean;
  modelPurpose?: string;
  isFreeTier: boolean | null;
  pricingSummary: string;
}

export type FailureCategory =
  | "rate_limit"
  | "daily_quota"
  | "monthly_quota"
  | "quota_exhausted"
  | "credits_exhausted"
  | "auth_invalid"
  | "server_error"
  | "timeout"
  | "network_error"
  | "model_unavailable"
  | "model_deprecated"
  | "invalid_request"
  | "unsupported_parameter"
  | "empty_response"
  | "output_truncated"
  | "malformed_json"
  | "invalid_response"
  | "incompatible_output_modality"
  | "configuration_missing"
  | "unknown";

export interface ClassifiedProviderError {
  category: FailureCategory;
  httpStatus: number | null;
  retryable: boolean;
  skipModelImmediately: boolean;
  retryAfterSeconds: number | null;
  quotaScope?: "model" | "provider" | "unknown";
  message: string;
  unsupportedParameter?: string | null;
}

export interface GenerateTextRequestImage {
  url?: string;
  mimeType?: string;
  base64?: string;
  detail?: "low" | "high" | "auto";
}

export interface GenerateTextRequest {
  systemPrompt: string;
  userPrompt: string;
  images?: GenerateTextRequestImage[];
  temperature?: number;
  maxOutputTokens?: number;
  thinkingBudget?: number | null;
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
  finishReason?: string | null;
  truncated?: boolean;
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
  pmcid?: string;
  isOpenAccess?: boolean;
  url: string;
  sourceProvider: "pubmed" | "europe_pmc" | "crossref" | "openalex";
  studyType: string;
  evidenceRank: number;
  verified: boolean;
  abstractSnippet?: string;
  fullTextExcerpt?: string;
}

export interface DentalfyBlock {
  id: string;
  type: "text" | "heading" | "image" | "image_slot" | "video" | "pdf" | "quote" | "list" | "divider" | "html" | "quiz" | "code";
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

