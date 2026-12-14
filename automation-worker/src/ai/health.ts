import type {
  AuditClassification,
  D1DatabaseLike,
  FailureCategory,
  GenerateTextResponse,
  ProviderHealthStatus,
  QuotaState,
} from "../types.ts";
import { hasTable } from "./config.ts";

export interface ModelAttemptGateResult {
  allowed: boolean;
  rejectionScope?: "provider" | "model" | "task";
  reasonCode?: string;
  reasonDetail?: string;
  originalErrorCategory?: string | null;
  cooldownStart?: string | null;
  cooldownExpiry?: string | null;
  sourceEvent?: string | null;
  isPermanent?: boolean;
  asHalfOpenProbe?: boolean;
  nextRetryAt?: string | null;
}

export function parseDbUtc(ts: string | number | null | undefined): number | null {
  if (ts === null || ts === undefined) return null;
  if (typeof ts === "number") {
    return Number.isFinite(ts) ? ts : null;
  }
  const raw = String(ts).trim();
  if (!raw) return null;
  if (/^\d{10,13}$/.test(raw)) {
    const num = Number(raw);
    return Number.isFinite(num) ? (raw.length === 10 ? num * 1000 : num) : null;
  }
  let normalized = raw;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    normalized = `${raw}T00:00:00Z`;
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
    normalized = `${raw.replace(" ", "T")}Z`;
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
    normalized = `${raw.replace(" ", "T")}Z`;
  }
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function parseUtcMs(ts: string | null | undefined): number | null {
  return parseDbUtc(ts);
}

export function isTimestampAfter(
  candidate: string | null | undefined,
  referenceIso: string
): boolean {
  if (!candidate) return false;
  const candMs = parseUtcMs(candidate);
  const refMs = parseUtcMs(referenceIso);
  if (candMs !== null && refMs !== null) {
    return candMs > refMs;
  }
  return String(candidate) > referenceIso;
}

export function isModelSpecificFailureCategory(category: FailureCategory | string): boolean {
  return (
    category === "model_unavailable" ||
    category === "model_deprecated" ||
    category === "incompatible_output_modality" ||
    category === "invalid_request" ||
    category === "unsupported_parameter" ||
    category === "output_truncated" ||
    category === "malformed_json" ||
    category === "empty_response" ||
    category === "invalid_response"
  );
}

export function isProviderWideFailureCategory(category: FailureCategory | string): boolean {
  return (
    category === "rate_limit" ||
    category === "daily_quota" ||
    category === "monthly_quota" ||
    category === "quota_exhausted" ||
    category === "auth_invalid" ||
    category === "credits_exhausted" ||
    category === "server_error" ||
    category === "network_error" ||
    category === "timeout"
  );
}

export function mapFailureToProviderHealthStatus(category: FailureCategory | string): ProviderHealthStatus {
  switch (category) {
    case "configuration_missing":
      return "configuration_missing";
    case "auth_invalid":
      return "invalid_api_key";
    case "credits_exhausted":
      return "credits_exhausted";
    case "daily_quota":
    case "monthly_quota":
    case "quota_exhausted":
      return "quota_exhausted";
    case "rate_limit":
      return "rate_limited";
    case "model_unavailable":
    case "model_deprecated":
      return "model_unavailable";
    case "server_error":
    case "timeout":
    case "network_error":
    default:
      return "temporarily_unavailable";
  }
}

export function mapFailureToModelHealthStatus(category: FailureCategory | string): string {
  switch (category) {
    case "configuration_missing":
      return "invalid_config";
    case "incompatible_output_modality":
      return "incompatible";
    case "auth_invalid":
      return "auth_failed";
    case "credits_exhausted":
    case "daily_quota":
    case "monthly_quota":
    case "quota_exhausted":
      return "quota_exhausted";
    case "rate_limit":
      return "rate_limited";
    case "model_deprecated":
      return "deprecated";
    case "model_unavailable":
      return "unavailable";
    case "invalid_request":
    case "unsupported_parameter":
      return "degraded";
    case "output_truncated":
    case "malformed_json":
    case "empty_response":
    case "invalid_response":
    case "server_error":
    case "timeout":
    case "network_error":
      return "degraded";
    default:
      return "unavailable";
  }
}

export function mapFailureToAuditClassification(category: FailureCategory | string): AuditClassification {
  switch (category) {
    case "configuration_missing":
      return "CONFIGURATION_MISSING";
    case "incompatible_output_modality":
      return "MODEL_INCOMPATIBLE";
    case "auth_invalid":
      return "AUTHENTICATION_FAILED";
    case "credits_exhausted":
    case "daily_quota":
    case "monthly_quota":
    case "quota_exhausted":
      return "QUOTA_EXHAUSTED";
    case "rate_limit":
      return "RATE_LIMITED";
    case "model_deprecated":
      return "MODEL_DEPRECATED";
    case "model_unavailable":
      return "MODEL_NOT_FOUND";
    case "unsupported_parameter":
    case "invalid_request":
      return "MODEL_UNSUPPORTED";
    case "output_truncated":
    case "malformed_json":
    case "empty_response":
    case "invalid_response":
      return "DEGRADED";
    case "server_error":
    case "timeout":
    case "network_error":
      return "TEMPORARILY_UNAVAILABLE";
    default:
      return "UNKNOWN";
  }
}

export function mapFailureToQuotaState(category: FailureCategory | string): QuotaState {
  if (category === "rate_limit") return "RATE_LIMITED";
  if (
    category === "daily_quota" ||
    category === "monthly_quota" ||
    category === "quota_exhausted" ||
    category === "credits_exhausted"
  ) {
    return "QUOTA_EXHAUSTED";
  }
  return "UNKNOWN";
}

export function computeCooldownSeconds(
  category: FailureCategory | string,
  retryAfterSeconds: number | null,
  consecutiveFailures: number
): number {
  if (category === "auth_invalid" || category === "credits_exhausted") {
    return 86400; // 24h hold until admin updates key/billing
  }
  if (category === "model_deprecated" || category === "model_unavailable") {
    return 86400;
  }
  if (category === "daily_quota" || category === "quota_exhausted") {
    return retryAfterSeconds ? Math.max(retryAfterSeconds, 3600) : 3600 * 6;
  }
  if (category === "monthly_quota") {
    return 86400;
  }
  if (category === "rate_limit") {
    return retryAfterSeconds ?? Math.min(300, 15 * Math.pow(2, Math.min(4, consecutiveFailures)));
  }
  if (
    category === "output_truncated" ||
    category === "malformed_json" ||
    category === "empty_response" ||
    category === "invalid_response" ||
    category === "unsupported_parameter"
  ) {
    return Math.min(180, 15 * Math.max(1, consecutiveFailures));
  }
  if (category === "invalid_request") {
    return 1800;
  }
  return Math.min(600, 20 * Math.pow(2, Math.min(4, consecutiveFailures)));
}

export function evaluateModelAttemptGate(params: {
  nowIso: string;
  providerEnabled: number | boolean;
  modelEnabled: number | boolean;
  providerHealthStatus: string | null;
  providerCooldownUntil: string | null;
  providerHealthUpdatedAt?: string | null;
  providerLastError?: string | null;
  modelHealthStatus?: string | null;
  modelCircuitState?: string | null;
  modelQuotaState?: string | null;
  modelCooldownUntil?: string | null;
  modelResetAt?: string | null;
  modelHealthUpdatedAt?: string | null;
  modelLastErrorCategory?: string | null;
  modelAuditClassification?: string | null;
  modelIsArchived?: number | boolean | null;
  modelIsDeprecated?: number | boolean | null;
  hasModelHealthTable: boolean;
}): ModelAttemptGateResult {
  if (!params.providerEnabled) {
    return {
      allowed: false,
      rejectionScope: "provider",
      reasonCode: "PROVIDER_DISABLED",
      reasonDetail: "ارائه‌دهنده غیرفعال است",
      isPermanent: true,
    };
  }
  if (!params.modelEnabled || params.modelIsArchived) {
    return {
      allowed: false,
      rejectionScope: "model",
      reasonCode: "ARCHIVED_OR_DISABLED",
      reasonDetail: "مدل غیرفعال یا بایگانی شده است",
      isPermanent: true,
    };
  }
  if (params.modelIsDeprecated || params.modelAuditClassification === "MODEL_DEPRECATED") {
    return {
      allowed: false,
      rejectionScope: "model",
      reasonCode: "MODEL_DEPRECATED",
      reasonDetail: "مدل منسوخ یا متوقف شده است",
      originalErrorCategory: "model_deprecated",
      isPermanent: true,
    };
  }
  if (params.modelAuditClassification === "MODEL_NOT_FOUND" || params.modelHealthStatus === "unavailable") {
    return {
      allowed: false,
      rejectionScope: "model",
      reasonCode: "MODEL_UNAVAILABLE",
      reasonDetail: "مدل در سرور ارائه‌دهنده یافت نشد (404)",
      originalErrorCategory: "model_unavailable",
      isPermanent: true,
    };
  }
  if (params.modelAuditClassification === "INVALID_CONFIGURATION") {
    return {
      allowed: false,
      rejectionScope: "provider",
      reasonCode: "INVALID_CONFIGURATION",
      reasonDetail: "پیکربندی مدل یا ارائه‌دهنده نامعتبر است",
      isPermanent: true,
    };
  }

  if (
    params.providerHealthStatus === "configuration_missing" ||
    params.modelAuditClassification === "CONFIGURATION_MISSING"
  ) {
    return {
      allowed: false,
      rejectionScope: "provider",
      reasonCode: "CONFIGURATION_MISSING",
      reasonDetail: "Cloudflare Workers AI is not configured. Other AI providers can continue operating.",
      originalErrorCategory: "configuration_missing",
      sourceEvent: params.providerLastError || "Configuration missing",
      isPermanent: true,
    };
  }

  // Provider-wide hard blocks
  if (params.providerHealthStatus === "invalid_api_key" || params.modelHealthStatus === "auth_failed") {
    return {
      allowed: false,
      rejectionScope: "provider",
      reasonCode: "PROVIDER_AUTHENTICATION_FAILED",
      reasonDetail: "کلید API ارائه‌دهنده نامعتبر است",
      originalErrorCategory: "auth_invalid",
      sourceEvent: params.providerLastError || "Authentication failed",
      isPermanent: true,
    };
  }
  if (params.providerHealthStatus === "disabled") {
    return {
      allowed: false,
      rejectionScope: "provider",
      reasonCode: "PROVIDER_DISABLED",
      reasonDetail: "سلامت ارائه‌دهنده غیرفعال است",
      isPermanent: true,
    };
  }
  if (params.providerHealthStatus === "credits_exhausted") {
    return {
      allowed: false,
      rejectionScope: "provider",
      reasonCode: "PROVIDER_CREDITS_EXHAUSTED",
      reasonDetail: "اعتبار مالی ارائه‌دهنده به پایان رسیده است",
      originalErrorCategory: "credits_exhausted",
      sourceEvent: params.providerLastError || "Billing/Credits exhausted",
      nextRetryAt: params.providerCooldownUntil || null,
      cooldownExpiry: params.providerCooldownUntil || null,
      isPermanent: false,
    };
  }

  // Detect manual/test SQL reset on provider_health overriding older provider-wide cooldown.
  // Never bypass per-model circuit breakers caused by model-specific failures OR an active model cooldown / quota exhaustion.
  const hasActiveModelCooldown = isTimestampAfter(params.modelCooldownUntil, params.nowIso);
  const hasActiveModelQuotaHold =
    (params.modelQuotaState || "UNKNOWN") === "QUOTA_EXHAUSTED" &&
    isTimestampAfter(params.modelResetAt || params.modelCooldownUntil, params.nowIso);
  const provUpdatedMs = parseUtcMs(params.providerHealthUpdatedAt);
  const modelUpdatedMs = parseUtcMs(params.modelHealthUpdatedAt);
  const provNewerThanModel =
    modelUpdatedMs === null || (provUpdatedMs !== null && provUpdatedMs >= modelUpdatedMs);

  const providerManuallyReset =
    (params.providerHealthStatus === "healthy" || params.providerHealthStatus === "unknown") &&
    !params.providerCooldownUntil &&
    !hasActiveModelCooldown &&
    !hasActiveModelQuotaHold &&
    params.modelCircuitState !== "open" &&
    Boolean(params.providerHealthUpdatedAt) &&
    !isModelSpecificFailureCategory(params.modelLastErrorCategory || "") &&
    provNewerThanModel;

  if (providerManuallyReset) {
    return { allowed: true };
  }

  // Provider-wide temporary cooldown (ONLY for genuine provider-wide rate/quota/network events)
  if (isTimestampAfter(params.providerCooldownUntil, params.nowIso)) {
    const provStatus = params.providerHealthStatus || "";
    const lastErr = (params.providerLastError || "").toLowerCase();
    const isModelSpecificError =
      params.hasModelHealthTable &&
      (provStatus === "model_unavailable" ||
        lastErr.includes("modality") ||
        lastErr.includes("modalities") ||
        lastErr.includes("not supported by the model") ||
        lastErr.includes("system instruction") ||
        lastErr.includes("model not found") ||
        lastErr.includes("unsupported model") ||
        lastErr.includes("does not exist"));

    if (!isModelSpecificError) {
      const isRate = provStatus === "rate_limited" || lastErr.includes("rate limit") || lastErr.includes("429");
      const isQuota = provStatus === "quota_exhausted" || lastErr.includes("quota") || lastErr.includes("resource_exhausted");
      const reasonCode = isRate
        ? "PROVIDER_RATE_LIMITED"
        : isQuota
          ? "PROVIDER_QUOTA_EXHAUSTED"
          : provStatus === "invalid_api_key"
            ? "PROVIDER_AUTHENTICATION_FAILED"
            : "PROVIDER_COOLDOWN";
      return {
        allowed: false,
        rejectionScope: "provider",
        reasonCode,
        reasonDetail: `ارائه‌دهنده تا ${params.providerCooldownUntil} در دوره انتظار است (${isRate ? "محدودیت نرخ درخواست" : isQuota ? "اتمام سهمیه" : "انتظار بازیابی"})`,
        cooldownExpiry: params.providerCooldownUntil,
        sourceEvent: params.providerLastError || `Provider status: ${provStatus}`,
        originalErrorCategory: isRate ? "rate_limit" : isQuota ? "quota_exhausted" : "temporarily_unavailable",
        isPermanent: false,
        nextRetryAt: params.providerCooldownUntil,
      };
    }
  }

  // Per-model gate
  if (params.modelAuditClassification === "MODEL_INCOMPATIBLE" && params.modelHealthStatus === "incompatible") {
    return {
      allowed: false,
      rejectionScope: "model",
      reasonCode: "MODEL_TASK_INCOMPATIBLE",
      reasonDetail: "مدل با وظایف استاندارد متنی سازگار نیست",
      originalErrorCategory: "incompatible_output_modality",
      isPermanent: true,
    };
  }

  const quotaState = params.modelQuotaState || "UNKNOWN";
  if (quotaState === "QUOTA_EXHAUSTED") {
    const resetTarget = params.modelResetAt || params.modelCooldownUntil;
    if (isTimestampAfter(resetTarget, params.nowIso)) {
      return {
        allowed: false,
        rejectionScope: "model",
        reasonCode: "MODEL_COOLDOWN",
        reasonDetail: `سهمیه مدل تا ${resetTarget} تمام شده است`,
        cooldownExpiry: resetTarget,
        originalErrorCategory: "quota_exhausted",
        isPermanent: false,
        nextRetryAt: resetTarget,
      };
    }
    return { allowed: true, asHalfOpenProbe: true };
  }

  if (params.modelCircuitState === "open") {
    if (isTimestampAfter(params.modelCooldownUntil, params.nowIso)) {
      return {
        allowed: false,
        rejectionScope: "model",
        reasonCode: "MODEL_COOLDOWN",
        reasonDetail: `مدار محافظ مدل تا ${params.modelCooldownUntil} باز است`,
        cooldownExpiry: params.modelCooldownUntil,
        originalErrorCategory: quotaState === "RATE_LIMITED" ? "rate_limit" : "circuit_open",
        isPermanent: false,
        nextRetryAt: params.modelCooldownUntil,
      };
    }
    // Cooldown expired -> allow controlled half_open probe!
    return { allowed: true, asHalfOpenProbe: true };
  }

  if (isTimestampAfter(params.modelCooldownUntil, params.nowIso)) {
    return {
      allowed: false,
      rejectionScope: "model",
      reasonCode: "MODEL_COOLDOWN",
      reasonDetail: `مدل تا ${params.modelCooldownUntil} در انتظار بازیابی است`,
      cooldownExpiry: params.modelCooldownUntil,
      originalErrorCategory: quotaState === "RATE_LIMITED" ? "rate_limit" : "model_cooldown",
      isPermanent: false,
      nextRetryAt: params.modelCooldownUntil,
    };
  }

  return { allowed: true };
}

export async function recordModelSuccess(params: {
  db: D1DatabaseLike;
  providerId: string;
  modelId: string;
  response: GenerateTextResponse;
  qualityScore?: number;
}): Promise<void> {
  const { db, providerId, modelId, response } = params;

  await db
    .prepare(
      `INSERT INTO provider_health (
         provider_id, status, consecutive_failures, cooldown_until,
         observed_remaining_requests, observed_remaining_tokens, observed_reset_at,
         last_checked_at, updated_at
       ) VALUES (?, 'healthy', 0, NULL, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(provider_id) DO UPDATE SET
         status = 'healthy',
         consecutive_failures = 0,
         cooldown_until = NULL,
         observed_remaining_requests = COALESCE(excluded.observed_remaining_requests, provider_health.observed_remaining_requests),
         observed_remaining_tokens = COALESCE(excluded.observed_remaining_tokens, provider_health.observed_remaining_tokens),
         observed_reset_at = COALESCE(excluded.observed_reset_at, provider_health.observed_reset_at),
         last_checked_at = datetime('now'),
         updated_at = datetime('now')`
    )
    .bind(
      providerId,
      response.observedRemainingRequests ?? null,
      response.observedRemainingTokens ?? null,
      response.observedResetAt ?? null
    )
    .run();

  await db
    .prepare(
      `UPDATE provider_models
       SET health_status = 'healthy', last_tested_at = datetime('now'), last_test_latency_ms = ?, last_error = NULL
       WHERE provider_id = ? AND model_id = ?`
    )
    .bind(response.latencyMs, providerId, modelId)
    .run();

  if (await hasTable(db, "model_health")) {
    const prev = await db
      .prepare("SELECT success_count, failure_count, avg_latency_ms, health_score FROM model_health WHERE provider_id = ? AND model_id = ?")
      .bind(providerId, modelId)
      .first<{ success_count: number; failure_count: number; avg_latency_ms: number | null; health_score: number }>();

    const nextSuccess = (prev?.success_count || 0) + 1;
    const prevAvg = prev?.avg_latency_ms ?? response.latencyMs;
    const nextAvgLatency = Math.round(prevAvg * 0.7 + response.latencyMs * 0.3);
    const total = nextSuccess + (prev?.failure_count || 0);
    const ratioScore = total > 0 ? (nextSuccess / total) * 100 : 100;
    const nextHealthScore = Math.min(100, Math.max(70, Math.round((prev?.health_score ?? 80) * 0.4 + ratioScore * 0.6)));
    const quotaState: QuotaState = response.observedRemainingRequests === 0 ? "RATE_LIMITED" : "AVAILABLE";

    await db
      .prepare(
        `INSERT INTO model_health (
           provider_id, model_id, audit_classification, health_status, circuit_state,
           health_score, quota_state, consecutive_failures, success_count, avg_latency_ms,
           cooldown_until, retry_after_seconds, reset_at, last_tested_at, last_success_at,
           last_error_code, last_error_category, last_error_message, updated_at
         ) VALUES (?, ?, 'VERIFIED_HEALTHY', 'healthy', 'closed', ?, ?, 0, 1, ?, NULL, NULL, ?, datetime('now'), datetime('now'), NULL, NULL, NULL, datetime('now'))
         ON CONFLICT(provider_id, model_id) DO UPDATE SET
           audit_classification = CASE WHEN model_health.audit_classification IN ('MODEL_DUPLICATE') THEN model_health.audit_classification ELSE 'VERIFIED_HEALTHY' END,
           health_status = 'healthy',
           circuit_state = 'closed',
           health_score = excluded.health_score,
           quota_state = excluded.quota_state,
           consecutive_failures = 0,
           success_count = model_health.success_count + 1,
           avg_latency_ms = excluded.avg_latency_ms,
           cooldown_until = NULL,
           retry_after_seconds = NULL,
           reset_at = excluded.reset_at,
           last_tested_at = datetime('now'),
           last_success_at = datetime('now'),
           last_error_code = NULL,
           last_error_category = NULL,
           last_error_message = NULL,
           updated_at = datetime('now')`
      )
      .bind(
        providerId,
        modelId,
        nextHealthScore,
        quotaState,
        nextAvgLatency,
        response.observedResetAt ?? null
      )
      .run();
  }
}

export async function recordModelFailure(params: {
  db: D1DatabaseLike;
  providerId: string;
  modelId: string;
  category: FailureCategory;
  httpStatus: number | null;
  message: string;
  retryAfterSeconds: number | null;
  quotaScope?: "model" | "provider" | "unknown";
}): Promise<{ cooldownUntil: string; nextRetryAt: string; consecutiveFailures: number }> {
  const { db, providerId, modelId, category, httpStatus, message, retryAfterSeconds, quotaScope } = params;
  const hasMh = await hasTable(db, "model_health");

  const prevProv = await db
    .prepare("SELECT status, consecutive_failures, daily_failures, rate_limit_events FROM provider_health WHERE provider_id = ?")
    .bind(providerId)
    .first<{ status: string; consecutive_failures: number; daily_failures: number; rate_limit_events: number }>();

  let modelConsec = 1;
  if (hasMh) {
    const prevModel = await db
      .prepare("SELECT consecutive_failures, health_score FROM model_health WHERE provider_id = ? AND model_id = ?")
      .bind(providerId, modelId)
      .first<{ consecutive_failures: number; health_score: number }>();
    modelConsec = (prevModel?.consecutive_failures || 0) + 1;
  } else {
    modelConsec = (prevProv?.consecutive_failures || 0) + 1;
  }

  const isConfigMissing = category === "configuration_missing";
  const cooldownSec = isConfigMissing ? 0 : computeCooldownSeconds(category, retryAfterSeconds, modelConsec);
  const cooldownUntil = isConfigMissing ? "" : new Date(Date.now() + cooldownSec * 1000).toISOString();
  const modelStatus = mapFailureToModelHealthStatus(category);
  const auditClass = mapFailureToAuditClassification(category);
  const quotaState = mapFailureToQuotaState(category);

  // Model-only errors (and explicitly model-scoped 429 quota limits) on full schema must not poison sibling healthy models on the same provider
  const isModelOnly = hasMh && (isModelSpecificFailureCategory(category) || quotaScope === "model");

  const provConsec = isConfigMissing ? (prevProv?.consecutive_failures || 0) : (prevProv?.consecutive_failures || 0) + 1;
  const provDaily = isConfigMissing ? (prevProv?.daily_failures || 0) : (prevProv?.daily_failures || 0) + 1;
  const provRate = (prevProv?.rate_limit_events || 0) + (category === "rate_limit" ? 1 : 0);
  const provStatus = isModelOnly
    ? (prevProv ? prevProv.status || "healthy" : "healthy")
    : mapFailureToProviderHealthStatus(category);
  const provCooldownUntil = isModelOnly || isConfigMissing ? null : cooldownUntil;

  await db
    .prepare(
      `INSERT INTO provider_health (
         provider_id, status, consecutive_failures, daily_failures, rate_limit_events,
         cooldown_until, retry_after_seconds, last_error_code, last_error_message,
         last_checked_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(provider_id) DO UPDATE SET
         status = CASE WHEN ? = 1 THEN provider_health.status ELSE excluded.status END,
         consecutive_failures = CASE WHEN ? = 1 THEN provider_health.consecutive_failures ELSE excluded.consecutive_failures END,
         daily_failures = excluded.daily_failures,
         rate_limit_events = excluded.rate_limit_events,
         cooldown_until = CASE WHEN ? = 1 THEN provider_health.cooldown_until ELSE excluded.cooldown_until END,
         retry_after_seconds = CASE WHEN ? = 1 THEN provider_health.retry_after_seconds ELSE excluded.retry_after_seconds END,
         last_error_code = CASE WHEN ? = 1 THEN provider_health.last_error_code ELSE excluded.last_error_code END,
         last_error_message = CASE WHEN ? = 1 THEN provider_health.last_error_message ELSE excluded.last_error_message END,
         last_checked_at = datetime('now'),
         updated_at = datetime('now')`
    )
    .bind(
      providerId,
      provStatus,
      provConsec,
      provDaily,
      provRate,
      provCooldownUntil,
      retryAfterSeconds,
      httpStatus,
      message.slice(0, 400),
      isModelOnly ? 1 : 0,
      isModelOnly ? 1 : 0,
      isModelOnly ? 1 : 0,
      isModelOnly ? 1 : 0,
      isModelOnly ? 1 : 0,
      isModelOnly ? 1 : 0
    )
    .run();

  const isDeprecatedModel = category === "model_deprecated";
  await db
    .prepare(
      `UPDATE provider_models
       SET health_status = ?, is_enabled = CASE WHEN ? = 1 THEN 0 ELSE is_enabled END, last_tested_at = datetime('now'), last_error = ?
       WHERE provider_id = ? AND model_id = ?`
    )
    .bind(modelStatus, isDeprecatedModel ? 1 : 0, message.slice(0, 300), providerId, modelId)
    .run();

  if (hasMh) {
    const circuitState = isConfigMissing
      ? "closed"
      : category === "malformed_json" || category === "empty_response" || category === "unsupported_parameter"
        ? modelConsec >= 3
          ? "open"
          : "closed"
        : "open";
    const healthScorePenalty =
      category === "auth_invalid" || category === "model_unavailable" || category === "model_deprecated" || isConfigMissing
        ? 0
        : category === "credits_exhausted" || category === "daily_quota" || category === "monthly_quota" || category === "quota_exhausted"
          ? 10
          : category === "rate_limit"
            ? 35
            : Math.max(15, 60 - modelConsec * 15);
    const resetAt =
      quotaState === "QUOTA_EXHAUSTED" || quotaState === "RATE_LIMITED" ? cooldownUntil : null;
    const mhCooldown = isConfigMissing || circuitState === "closed" ? null : cooldownUntil;

    await db
      .prepare(
        `INSERT INTO model_health (
           provider_id, model_id, audit_classification, health_status, circuit_state,
           health_score, quota_state, consecutive_failures, failure_count,
           cooldown_until, retry_after_seconds, reset_at, is_deprecated,
           last_tested_at, last_failure_at, last_error_code, last_error_category, last_error_message, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?, ?, ?, datetime('now'))
         ON CONFLICT(provider_id, model_id) DO UPDATE SET
           audit_classification = excluded.audit_classification,
           health_status = excluded.health_status,
           circuit_state = excluded.circuit_state,
           health_score = excluded.health_score,
           quota_state = excluded.quota_state,
           consecutive_failures = excluded.consecutive_failures,
           failure_count = CASE WHEN ? = 1 THEN model_health.failure_count ELSE model_health.failure_count + 1 END,
           cooldown_until = excluded.cooldown_until,
           retry_after_seconds = excluded.retry_after_seconds,
           reset_at = COALESCE(excluded.reset_at, model_health.reset_at),
           is_deprecated = CASE WHEN excluded.is_deprecated = 1 THEN 1 ELSE model_health.is_deprecated END,
           last_tested_at = datetime('now'),
           last_failure_at = datetime('now'),
           last_error_code = excluded.last_error_code,
           last_error_category = excluded.last_error_category,
           last_error_message = excluded.last_error_message,
           updated_at = datetime('now')`
      )
      .bind(
        providerId,
        modelId,
        auditClass,
        modelStatus,
        circuitState,
        healthScorePenalty,
        quotaState,
        isConfigMissing ? 0 : modelConsec,
        isConfigMissing ? 0 : 1,
        mhCooldown,
        retryAfterSeconds,
        resetAt,
        category === "model_deprecated" || category === "model_unavailable" ? 1 : 0,
        httpStatus,
        category,
        message.slice(0, 400),
        isConfigMissing ? 1 : 0
      )
      .run();
  }

  return {
    cooldownUntil,
    nextRetryAt: cooldownUntil,
    consecutiveFailures: isConfigMissing ? 0 : modelConsec,
  };
}

export async function resetProviderAndModelHealth(db: D1DatabaseLike, providerId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE provider_health
       SET status = 'healthy', consecutive_failures = 0, cooldown_until = NULL, last_error_message = NULL, updated_at = datetime('now')
       WHERE provider_id = ?`
    )
    .bind(providerId)
    .run();

  await db
    .prepare(
      `UPDATE provider_models
       SET health_status = 'unknown', last_error = NULL
       WHERE provider_id = ?`
    )
    .bind(providerId)
    .run();

    if (await hasTable(db, "model_health")) {
    await db
      .prepare(
        `UPDATE model_health
         SET health_status = CASE WHEN is_deprecated = 1 THEN 'deprecated' ELSE 'unknown' END,
             circuit_state = 'closed',
             quota_state = 'AVAILABLE',
             consecutive_failures = 0,
             cooldown_until = NULL,
             retry_after_seconds = NULL,
             last_error_code = NULL,
             last_error_category = NULL,
             last_error_message = NULL,
             updated_at = datetime('now')
         WHERE provider_id = ? AND is_archived = 0`
      )
      .bind(providerId)
      .run();
  }

  if (await hasTable(db, "provider_api_keys")) {
    await db
      .prepare(
        `UPDATE provider_api_keys
         SET health_status = 'unknown',
             cooldown_until = NULL,
             consecutive_failures = 0,
             last_error_code = NULL,
             last_error_category = NULL,
             last_error_message = NULL,
             updated_at = datetime('now')
         WHERE provider_id = ?`
      )
      .bind(providerId)
      .run();
  }
}

/**
 * Safely recovers providers that were incorrectly put into cooldown by a model-specific failure
 * (e.g. Gemini TTS 400 INVALID_ARGUMENT response modality mismatch), while strictly preserving
 * genuine provider-wide rate-limit (429) or quota-exhausted cooldowns.
 */
export async function sanitizeIncorrectProviderCooldowns(
  db: D1DatabaseLike
): Promise<{ recoveredProviders: string[]; recoveredCount: number }> {
  const recoveredProviders: string[] = [];
  try {
    const rows = await db
      .prepare(
        `SELECT provider_id, status, cooldown_until, last_error_message, last_error_code
         FROM provider_health
         WHERE cooldown_until IS NOT NULL
            OR status = 'configuration_missing'
            OR last_error_message LIKE '%env.AI binding%'
            OR last_error_message LIKE '%Workers AI%'`
      )
      .all<{
        provider_id: string;
        status: string;
        cooldown_until: string | null;
        last_error_message: string | null;
        last_error_code: number | null;
      }>();

    for (const r of rows.results || []) {
      const msg = (r.last_error_message || "").toLowerCase();

      const isWorkersAiConfigMissing =
        r.status === "configuration_missing" ||
        msg.includes("requires either env.ai binding") ||
        msg.includes("workers ai credentials") ||
        msg.includes("workers ai binding (env.ai) is not configured");

      if (isWorkersAiConfigMissing) {
        if (r.cooldown_until || r.status !== "configuration_missing") {
          await db
            .prepare(
              `UPDATE provider_health
               SET cooldown_until = NULL,
                   status = 'configuration_missing',
                   consecutive_failures = 0,
                   updated_at = datetime('now')
               WHERE provider_id = ?`
            )
            .bind(r.provider_id)
            .run();
          recoveredProviders.push(r.provider_id);
        }
        continue;
      }

      if (!r.cooldown_until) continue;

      const isModelSpecificError =
        msg.includes("modality") ||
        msg.includes("response modalities") ||
        msg.includes("not supported by the model") ||
        msg.includes("system instruction is not enabled") ||
        msg.includes("model not found") ||
        msg.includes("does not exist") ||
        msg.includes("unsupported model") ||
        (r.last_error_code === 400 && !msg.includes("rate") && !msg.includes("quota"));

      const isGenuineQuotaOrRate =
        r.status === "quota_exhausted" ||
        r.status === "rate_limited" ||
        r.last_error_code === 429 ||
        r.last_error_code === 402 ||
        msg.includes("quota") ||
        msg.includes("rate limit") ||
        msg.includes("resource_exhausted");

      if (isModelSpecificError && !isGenuineQuotaOrRate) {
        await db
          .prepare(
            `UPDATE provider_health
             SET cooldown_until = NULL,
                 status = CASE WHEN status = 'temporarily_unavailable' THEN 'healthy' ELSE status END,
                 consecutive_failures = 0,
                 updated_at = datetime('now')
             WHERE provider_id = ?`
          )
          .bind(r.provider_id)
          .run();
        recoveredProviders.push(r.provider_id);
      }
    }
  } catch {
    // ignore if table doesn't exist
  }
  return { recoveredProviders, recoveredCount: recoveredProviders.length };
}
