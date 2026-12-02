import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import { decryptSecret } from "../security/crypto.ts";
import type {
  D1DatabaseLike,
  GenerateTextRequest,
  GenerateTextResponse,
  ProviderHealthStatus,
  ProviderProtocol,
  TaskType,
  WorkerEnv,
} from "../types.ts";
import { createProviderAdapter, ProviderApiError, type AIProviderAdapter } from "./adapters.ts";

export interface RouteCandidate {
  routeId: string;
  providerId: string;
  providerSlug: string;
  providerName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  billingTier: string;
  encryptedApiKey: string | null;
  keyIv: string | null;
  modelId: string;
  priorityOrder: number;
  maxRetries: number;
  timeoutMs: number;
  isFreeTier: number | null;
  healthStatus: ProviderHealthStatus;
  cooldownUntil: string | null;
}

export interface RoutedExecutionResult<T = string> {
  output: T;
  providerId: string;
  providerName: string;
  modelId: string;
  raw: GenerateTextResponse;
  failoversCount: number;
}

export class AllProvidersUnavailableError extends Error {
  constructor(message: string, public readonly taskType: TaskType) {
    super(message);
    this.name = "AllProvidersUnavailableError";
  }
}

export type AdapterFactory = (config: {
  id: string;
  slug: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  billingTier: string;
  workersAiBinding?: WorkerEnv["AI"];
}) => AIProviderAdapter;

function mapFailureToHealthStatus(category: string): ProviderHealthStatus {
  switch (category) {
    case "auth_invalid":
      return "invalid_api_key";
    case "credits_exhausted":
      return "credits_exhausted";
    case "daily_quota":
    case "monthly_quota":
      return "quota_exhausted";
    case "rate_limit":
      return "rate_limited";
    case "model_unavailable":
      return "model_unavailable";
    case "server_error":
    case "timeout":
    case "network_error":
      return "temporarily_unavailable";
    default:
      return "temporarily_unavailable";
  }
}

function computeCooldownSeconds(category: string, retryAfterSeconds: number | null, consecutiveFailures: number): number {
  if (category === "auth_invalid" || category === "credits_exhausted") {
    return 86400; // 24h hold until admin rotates key or adds credits
  }
  if (category === "daily_quota") {
    return retryAfterSeconds ? Math.max(retryAfterSeconds, 3600) : 3600 * 6;
  }
  if (category === "monthly_quota") {
    return 86400;
  }
  if (category === "rate_limit") {
    return retryAfterSeconds ?? Math.min(300, 15 * Math.pow(2, Math.min(4, consecutiveFailures)));
  }
  return Math.min(600, 20 * Math.pow(2, Math.min(4, consecutiveFailures)));
}

export async function getEligibleRoutesForTask(
  db: D1DatabaseLike,
  taskType: TaskType
): Promise<{
  freeOnlyMode: boolean;
  allowPaidFallback: boolean;
  routes: RouteCandidate[];
}> {
  const settings = await db
    .prepare("SELECT free_only_mode, allow_paid_fallback FROM automation_settings WHERE id = 'default'")
    .first<{ free_only_mode: number; allow_paid_fallback: number }>();

  const freeOnlyMode = settings ? Boolean(settings.free_only_mode) : true;
  const allowPaidFallback = settings ? Boolean(settings.allow_paid_fallback) : false;

  const rows = await db
    .prepare(
      `SELECT
         r.id as routeId,
         r.provider_id as providerId,
         p.slug as providerSlug,
         p.name as providerName,
         p.protocol as protocol,
         p.base_url as baseUrl,
         p.billing_tier as billingTier,
         p.encrypted_api_key as encryptedApiKey,
         p.key_iv as keyIv,
         r.model_id as modelId,
         r.priority_order as priorityOrder,
         r.max_retries as maxRetries,
         r.timeout_ms as timeoutMs,
         pm.is_free_tier as isFreeTier,
         COALESCE(ph.status, 'unknown') as healthStatus,
         ph.cooldown_until as cooldownUntil
       FROM task_model_routes r
       JOIN providers p ON p.id = r.provider_id
       LEFT JOIN provider_models pm ON pm.provider_id = r.provider_id AND pm.model_id = r.model_id
       LEFT JOIN provider_health ph ON ph.provider_id = r.provider_id
       WHERE r.task_type = ?
         AND r.is_enabled = 1
         AND p.is_enabled = 1
         AND (pm.is_enabled IS NULL OR pm.is_enabled = 1)
       ORDER BY r.priority_order ASC`
    )
    .bind(taskType)
    .all<RouteCandidate>();

  const nowIso = new Date().toISOString();
  const eligible = rows.results.filter((route) => {
    if (route.healthStatus === "invalid_api_key" || route.healthStatus === "disabled") {
      return false;
    }
    if (route.cooldownUntil && route.cooldownUntil > nowIso) {
      return false;
    }
    if (freeOnlyMode && !allowPaidFallback) {
      // Strict Free-Only Mode: allow only models/providers classified as free tier
      const modelIsFree = route.isFreeTier === 1;
      const providerIsFree = route.billingTier === "free_tier" && route.isFreeTier !== 0;
      if (!modelIsFree && !providerIsFree) {
        return false;
      }
    }
    return true;
  });

  return { freeOnlyMode, allowPaidFallback, routes: eligible };
}

async function updateProviderHealthSuccess(db: D1DatabaseLike, providerId: string, res: GenerateTextResponse) {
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
      res.observedRemainingRequests ?? null,
      res.observedRemainingTokens ?? null,
      res.observedResetAt ?? null
    )
    .run();
}

async function updateProviderHealthFailure(
  db: D1DatabaseLike,
  providerId: string,
  category: string,
  httpStatus: number | null,
  message: string,
  retryAfterSeconds: number | null
) {
  const prev = await db
    .prepare("SELECT consecutive_failures, daily_failures, rate_limit_events FROM provider_health WHERE provider_id = ?")
    .bind(providerId)
    .first<{ consecutive_failures: number; daily_failures: number; rate_limit_events: number }>();

  const consecutiveFailures = (prev?.consecutive_failures || 0) + 1;
  const dailyFailures = (prev?.daily_failures || 0) + 1;
  const rateLimitEvents = (prev?.rate_limit_events || 0) + (category === "rate_limit" ? 1 : 0);
  const newStatus = mapFailureToHealthStatus(category);
  const cooldownSec = computeCooldownSeconds(category, retryAfterSeconds, consecutiveFailures);
  const cooldownUntil = new Date(Date.now() + cooldownSec * 1000).toISOString();

  await db
    .prepare(
      `INSERT INTO provider_health (
         provider_id, status, consecutive_failures, daily_failures, rate_limit_events,
         cooldown_until, retry_after_seconds, last_error_code, last_error_message,
         last_checked_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(provider_id) DO UPDATE SET
         status = excluded.status,
         consecutive_failures = excluded.consecutive_failures,
         daily_failures = excluded.daily_failures,
         rate_limit_events = excluded.rate_limit_events,
         cooldown_until = excluded.cooldown_until,
         retry_after_seconds = excluded.retry_after_seconds,
         last_error_code = excluded.last_error_code,
         last_error_message = excluded.last_error_message,
         last_checked_at = datetime('now'),
         updated_at = datetime('now')`
    )
    .bind(
      providerId,
      newStatus,
      consecutiveFailures,
      dailyFailures,
      rateLimitEvents,
      cooldownUntil,
      retryAfterSeconds,
      httpStatus,
      message.slice(0, 400)
    )
    .run();
}

export async function executeWithFailover<T = string>(params: {
  env: WorkerEnv;
  taskType: TaskType;
  jobId?: string;
  request: GenerateTextRequest;
  structured?: boolean;
  adapterFactory?: AdapterFactory;
  /** Optional short sleep hook (overridable in tests) */
  sleepMs?: (ms: number) => Promise<void>;
}): Promise<RoutedExecutionResult<T>> {
  const { env, taskType, jobId, request, structured } = params;
  const db = env.DB;
  const factory = params.adapterFactory || createProviderAdapter;
  const sleep = params.sleepMs || ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const { routes, freeOnlyMode } = await getEligibleRoutesForTask(db, taskType);
  if (routes.length === 0) {
    throw new AllProvidersUnavailableError(
      freeOnlyMode
        ? `No eligible free-tier models configured or healthy for task "${taskType}".`
        : `No eligible models configured or healthy for task "${taskType}".`,
      taskType
    );
  }

  let failoversCount = 0;
  let lastQuotaEventId: string | null = null;

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    let decryptedKey = "";

    if (route.protocol !== "cloudflare_ai") {
      if (!route.encryptedApiKey || !route.keyIv) {
        continue;
      }
      try {
        decryptedKey = await decryptSecret(
          route.encryptedApiKey,
          route.keyIv,
          env.ENCRYPTION_MASTER_KEY || ""
        );
      } catch (err: any) {
        await db
          .prepare(
            `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message)
             VALUES (?, ?, 'error', 'security', ?, ?, 'decrypt_failed', ?)`
          )
          .bind(crypto.randomUUID(), jobId || null, route.providerId, route.modelId, String(err?.message || "Failed to decrypt key"))
          .run();
        continue;
      }
    }

    const adapter = factory({
      id: route.providerId,
      slug: route.providerSlug,
      name: route.providerName,
      protocol: route.protocol,
      baseUrl: route.baseUrl,
      apiKey: decryptedKey,
      billingTier: route.billingTier,
      workersAiBinding: env.AI,
    });

    const maxAttempts = Math.max(1, Math.min(3, route.maxRetries || 1));

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        let output: T;
        let raw: GenerateTextResponse;

        if (structured) {
          const res = await adapter.generateStructuredOutput<T>(route.modelId, {
            ...request,
            timeoutMs: request.timeoutMs || route.timeoutMs || 45000,
          });
          output = res.data;
          raw = res.raw;
        } else {
          raw = await adapter.generateText(route.modelId, {
            ...request,
            timeoutMs: request.timeoutMs || route.timeoutMs || 45000,
          });
          output = raw.text as unknown as T;
        }

        await updateProviderHealthSuccess(db, route.providerId, raw);

        // Record usage
        await db
          .prepare(
            `INSERT INTO model_usage (
               id, job_id, task_type, provider_id, model_id,
               prompt_tokens, completion_tokens, total_tokens,
               estimated_cost_usd, is_cost_estimated, is_free_tier, latency_ms, success
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
          )
          .bind(
            crypto.randomUUID(),
            jobId || null,
            taskType,
            route.providerId,
            route.modelId,
            raw.promptTokens,
            raw.completionTokens,
            raw.totalTokens,
            raw.estimatedCostUsd,
            raw.isCostEstimated ? 1 : 0,
            route.isFreeTier,
            raw.latencyMs
          )
          .run();

        if (lastQuotaEventId) {
          await db
            .prepare(
              `UPDATE quota_events
               SET fallback_provider_id = ?, fallback_model_id = ?, eventually_succeeded = 1
               WHERE id = ?`
            )
            .bind(route.providerId, route.modelId, lastQuotaEventId)
            .run();
        }

        return {
          output,
          providerId: route.providerId,
          providerName: route.providerName,
          modelId: route.modelId,
          raw,
          failoversCount,
        };
      } catch (err: any) {
        const classified =
          err instanceof ProviderApiError
            ? err.classified
            : adapter.classifyError(null, String(err?.message || "Unknown error"));

        // Short retry only if retryable, not invalid key, and retryAfter <= 8s
        const canShortRetry =
          classified.retryable &&
          !classified.skipModelImmediately &&
          attempt < maxAttempts &&
          (classified.retryAfterSeconds === null || classified.retryAfterSeconds <= 8);

        if (canShortRetry) {
          const waitSec = classified.retryAfterSeconds || Math.min(4, attempt * 2);
          await sleep(waitSec * 1000);
          continue;
        }

        // Update provider health & circuit breaker
        await updateProviderHealthFailure(
          db,
          route.providerId,
          classified.category,
          classified.httpStatus,
          classified.message,
          classified.retryAfterSeconds
        );

        // Log failover event (never storing API keys!)
        const nextRoute = routes[i + 1];
        const eventId = crypto.randomUUID();
        lastQuotaEventId = eventId;
        failoversCount += 1;

        await db
          .prepare(
            `INSERT INTO quota_events (
               id, job_id, task_type, original_provider_id, original_model_id,
               failure_category, http_status, error_summary,
               fallback_provider_id, fallback_model_id, eventually_succeeded
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
          )
          .bind(
            eventId,
            jobId || null,
            taskType,
            route.providerId,
            route.modelId,
            classified.category,
            classified.httpStatus,
            classified.message.slice(0, 400),
            nextRoute?.providerId || null,
            nextRoute?.modelId || null
          )
          .run();

        await db
          .prepare(
            `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message)
             VALUES (?, ?, 'warn', 'failover', ?, ?, ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            jobId || null,
            route.providerId,
            route.modelId,
            classified.category,
            redactSensitiveString(`Failover triggered (${classified.category}, HTTP ${classified.httpStatus ?? "N/A"}): ${classified.message.slice(0, 200)}`)
          )
          .run();

        await recordActivityLog(db, {
          severity: nextRoute ? "WARNING" : "ERROR",
          category: "ai_provider",
          action: nextRoute ? "ai_provider_failover" : "ai_provider_failed",
          description: nextRoute
            ? `خطای مدل ${route.providerName}/${route.modelId} (${classified.category})؛ انتقال خودکار به ${nextRoute.providerName}/${nextRoute.modelId}.`
            : `خطای مدل ${route.providerName}/${route.modelId} (${classified.category}): ${classified.message}`,
          status: nextRoute ? "warning" : "failed",
          jobId: jobId || null,
          providerId: route.providerId,
          modelId: route.modelId,
          errorCode: `AI_${classified.category.toUpperCase()}`,
          details: {
            taskType,
            httpStatus: classified.httpStatus,
            fallbackProvider: nextRoute?.providerName || null,
            fallbackModel: nextRoute?.modelId || null,
          },
        }).catch(() => {});

        break; // Move to next model in priority chain
      }
    }
  }

  throw new AllProvidersUnavailableError(
    `All ${routes.length} eligible models failed for task "${taskType}".`,
    taskType
  );
}
