import {
  exportAuditReportToCsv,
  executeAdvancedCleanup,
  executeSafeCleanup,
  getLatestAuditDetails,
  previewModelCleanup,
  runGlobalModelAudit,
} from "./ai/audit.ts";
import { getAiOrchestrationConfig, hasColumn, hasTable, saveAiOrchestrationConfig } from "./ai/config.ts";
import { discoverAllProviders, discoverProviderModels } from "./ai/discovery.ts";
import {
  isTimestampAfter,
  mapFailureToProviderHealthStatus,
  parseDbUtc,
  resetProviderAndModelHealth,
  sanitizeIncorrectProviderCooldowns,
} from "./ai/health.ts";
import {
  addProviderKey,
  clearProviderKeyRelatedBlocks,
  deleteProviderKey,
  ensureProviderKeysBackfilled,
  listAllProviderKeysGrouped,
  listProviderKeys,
  recordKeyFailure,
  recordKeySuccess,
  resetProviderKeysHealth,
  resolveOrderedKeysForExecution,
  shouldRotateApiKeyOnError,
  syncProviderPrimaryKeySnapshot,
  updateProviderKey,
} from "./ai/keyPool.ts";
import { recoverWaitingJobs, runScheduledAiMaintenance } from "./ai/maintenance.ts";
import {
  analyzeAutoModelAssignments,
  applyAutoModelAssignments,
  deleteTaskModelPreference,
  listTaskModelPreferences,
  upsertTaskModelPreference,
} from "./ai/autoAssign.ts";
import { countBenchmarkWords, listAllModelBenchmarks } from "./ai/benchmarks.ts";
import { clearTaskPlanReviewStatus } from "./ai/planHealth.ts";
import { selectModelCandidatesForTask } from "./ai/selection.ts";
import { getTaskSpecification, isKnownTaskKey, normalizeTaskKey, TASK_REGISTRY } from "./ai/tasks.ts";
import {
  runBatchTests,
  runModelHealthTest,
  runModelTaskCompatibilitySuite,
  runProviderConnectivityTest,
} from "./ai/testing.ts";
import {
  AuthorAuthError,
  disconnectAuthorConnection,
  ensureActiveAuthorSession,
  getAuthorConnectionRow,
  loginAuthorWithDentalfy,
  saveAuthorCredentials,
  toPublicAuthorConnection,
  verifyStoredAuthorSession,
} from "./dentalfy/authorAuth.ts";
import {
  checkDentalfyMediaUploadPreflight,
  DentalfyClientError,
  resolveActiveDentalfyAuthMode,
  resolveDentalfyToken,
  verifyDentalfyConnection,
} from "./dentalfy/client.ts";
import {
  cancelCleanupExecution,
  captureStorageSnapshot,
  CLEANUP_CATEGORY_KEYS,
  ensureCleanupSettings,
  evaluateScheduledCleanupCron,
  getCleanupStatusAndHistory,
  getStorageOverview,
  getStorageTrends,
  pauseCleanupExecution,
  previewDatabaseCleanup,
  resumeCleanupExecution,
  startDatabaseCleanup,
  updateCleanupSettings,
} from "./db/cleanup.ts";
import { ensureAutomationSeedData } from "./db/d1.ts";
import { computeCategoryBalance } from "./editorial/balancing.ts";
import { evaluateDuplicateContent } from "./editorial/dedupe.ts";
import { validatePersianDentalTerminology } from "./editorial/glossary.ts";
import {
  DEFAULT_MIN_WORD_COUNT_DEEP,
  DEFAULT_MIN_WORD_COUNT_STANDARD,
  DEPTH_PROFILES,
} from "./editorial/quality.ts";
import {
  approveOrRestorePromptVersion,
  composeLayeredSystemPrompt,
  getActiveMasterPrompt,
  saveNewMasterPromptVersion,
} from "./editorial/prompts.ts";
import {
  cancelJobContinuations,
  type ContinuationDispatchRequest,
  createArticleJob,
  detectAndRecoverStalledJobs,
  isJobStalled,
  prepareJobForCheckpointRetry,
  prepareJobForExpansionRetry,
  processQueuedJobs,
  retryFeaturedImageForJob,
  runArticleJobPipeline,
  STEP_METADATA,
  syncCategoriesAndArticleIndex,
  verifyOrRecoverJobSubmission,
} from "./jobs/pipeline.ts";
import { loadImageWorkflowSettings, saveImageWorkflowSettings } from "./media/featuredImage.ts";
import {
  cleanupExpiredLogs,
  exportActivityLogsToCsv,
  exportActivityLogsToJson,
  getActivitySummaryCounters,
  queryActivityLogs,
  queryErrorLogs,
  recordActivityLog,
  redactSensitiveString,
} from "./logging/logger.ts";
import { createProviderAdapter, ProviderApiError } from "./providers/adapters.ts";
import { OFFICIAL_PROVIDER_CATALOG, PROVIDER_ONBOARDING_STEPS } from "./providers/catalog.ts";
import { executeWithFailover, type AdapterFactory } from "./providers/router.ts";
import {
  computeNextWeeklyReportRunIso,
  evaluateWeeklyReportCron,
  generateWeeklyReport,
  getWeeklyReportSettings,
  type WeeklyReportRecord,
} from "./reporting/weekly.ts";
import {
  gatherVerifiedDentalResearch,
  verifyCitationIdentifier,
} from "./research/sources.ts";
import {
  computeNextScheduledRunIso,
  computeUpcomingScheduledRuns,
  evaluateScheduleAt,
  getScheduleCounts,
  isValidIanaTimezone,
  normalizeCustomWindows,
  normalizePostingTimes,
  normalizeTimeStr,
  normalizeWeekdayArray,
  type ScheduleSettingsRow,
} from "./scheduler/engine.ts";
import {
  createBotSession,
  extractBearerToken,
  getBotUserCount,
  hashBotPassword,
  syncEnvBootstrapAdmin,
  verifyBotPassword,
  verifyBotSessionToken,
  type VerifiedBotSession,
} from "./security/auth.ts";
import {
  decryptSecret,
  encryptSecret,
  maskApiKey,
  sha256Hex,
  validateHttpsEndpointUrl,
  verifyHmacRequest,
} from "./security/crypto.ts";
import { ALL_TASK_TYPES, type ArticleFormat, type ArticleLength, CANONICAL_TASK_TYPES, type TaskType, type WorkerEnv } from "./types.ts";

let bootStartupLogged = false;
const cachedOriginByDb = new WeakMap<WorkerEnv["DB"], string>();

function isPersistableWorkerOrigin(rawOrigin: string): boolean {
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host === "example.com" ||
      host.endsWith(".example.com")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const CONTINUATION_LOOPBACK_BLOCK_TTL_MS = 6 * 3600_000;

async function isContinuationLoopbackBlocked(db: WorkerEnv["DB"], origin: string): Promise<boolean> {
  if (!origin || !isPersistableWorkerOrigin(origin)) return false;
  try {
    const row = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'continuation_loopback_blocked'")
      .first<{ value_json: string }>();
    if (!row?.value_json) return false;
    const parsed = JSON.parse(row.value_json) as { origin?: string; expiresAt?: string };
    if (!parsed?.origin || parsed.origin !== origin) return false;
    if (parsed.expiresAt && new Date(parsed.expiresAt).getTime() <= Date.now()) return false;
    return true;
  } catch {
    return false;
  }
}

async function recordContinuationLoopbackBlocked(db: WorkerEnv["DB"], origin: string): Promise<void> {
  if (!origin || !isPersistableWorkerOrigin(origin)) return;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CONTINUATION_LOOPBACK_BLOCK_TTL_MS).toISOString();
  await db
    .prepare(
      `INSERT INTO bot_kv_settings (key, value_json, updated_at)
       VALUES ('continuation_loopback_blocked', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
    )
    .bind(JSON.stringify({ origin, blockedAt: now.toISOString(), expiresAt, code: 1042 }))
    .run()
    .catch(() => {});
}

async function clearContinuationLoopbackBlocked(db: WorkerEnv["DB"]): Promise<void> {
  await db
    .prepare("DELETE FROM bot_kv_settings WHERE key = 'continuation_loopback_blocked'")
    .run()
    .catch(() => {});
}

function createContinuationDispatcher(
  db: WorkerEnv["DB"],
  origin: string,
  fetchFn?: typeof fetch,
  dispatcherOptions?: { trackLoopbackBlock?: boolean }
): (req: ContinuationDispatchRequest) => Promise<void> {
  const safeFetch = fetchFn || globalThis.fetch.bind(globalThis);
  const safeOrigin = origin && origin !== "null" ? origin.replace(/\/+$/, "") : "http://localhost";
  const trackLoopbackBlock = dispatcherOptions?.trackLoopbackBlock !== false;
  return async (req: ContinuationDispatchRequest): Promise<void> => {
    const rawToken = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
    const tokenHash = await sha256Hex(`cont:${rawToken}`);
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    await db
      .prepare("INSERT INTO service_tokens (id, token_type, value_hash, expires_at) VALUES (?, 'job_continuation', ?, ?)")
      .bind(crypto.randomUUID(), tokenHash, expiresAt)
      .run();

    const dispatchRes = await safeFetch(`${safeOrigin}/api/v1/internal/jobs/continue`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Dentalfy-Continuation-Token": rawToken,
      },
      body: JSON.stringify({
        jobId: req.jobId,
        nextStepName: req.nextStepName,
        hop: req.hop,
        queueId: req.queueId,
        triggerSource: req.triggerSource,
      }),
    });

    if (!dispatchRes.ok) {
      const errTxt = await dispatchRes.text().catch(() => "");
      if (trackLoopbackBlock && dispatchRes.status === 404 && errTxt.includes("1042")) {
        await recordContinuationLoopbackBlocked(db, safeOrigin);
      }
      throw new Error(`Continuation endpoint returned HTTP ${dispatchRes.status}: ${errTxt.slice(0, 200)}`);
    }

    if (trackLoopbackBlock) {
      await clearContinuationLoopbackBlocked(db);
    }

    const hasQ = await hasTable(db, "job_continuation_queue");
    if (hasQ && req.queueId) {
      await db
        .prepare(
          `UPDATE job_continuation_queue
           SET status = CASE WHEN status = 'queued' THEN 'dispatched' ELSE status END,
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(req.queueId)
        .run()
        .catch(() => {});
    }
  };
}

function buildCorsHeaders(request: Request, env: WorkerEnv): Record<string, string> {
  const origin = request.headers.get("origin");
  const baseHeaders: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  };
  if (!origin) return baseHeaders;

  try {
    const reqUrl = new URL(request.url);
    const originUrl = new URL(origin);
    const allowedList = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const sameOrigin = originUrl.origin === reqUrl.origin;
    const explicitlyAllowed = allowedList.includes(originUrl.origin);
    const localPreview =
      originUrl.hostname === "localhost" ||
      originUrl.hostname === "127.0.0.1" ||
      originUrl.hostname.endsWith(".pages.dev") ||
      originUrl.hostname.endsWith(".workers.dev");

    if (sameOrigin || explicitlyAllowed || localPreview) {
      return {
        ...baseHeaders,
        "Access-Control-Allow-Origin": origin,
        Vary: "Origin",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Authorization, Idempotency-Key, X-Dentalfy-Timestamp, X-Dentalfy-Nonce, X-Dentalfy-Signature",
      };
    }
  } catch {
    // ignore malformed origin
  }
  return baseHeaders;
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...(extraHeaders || {}),
    },
  });
}

async function auditEvent(env: WorkerEnv, actor: string, action: string, target: string, details = "") {
  await env.DB
    .prepare("INSERT INTO audit_events (id, actor, action, target, details) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), actor, action, target, details.slice(0, 400))
    .run();
}

function getWorkersAiRuntimeStatus(env: WorkerEnv) {
  const bindingConfigured = Boolean(env.AI);
  const restSecretConfigured = Boolean(env.CLOUDFLARE_ACCOUNT_ID?.trim() && env.CLOUDFLARE_API_TOKEN?.trim());
  return {
    bindingConfigured,
    restSecretConfigured,
    status: bindingConfigured
      ? ("binding_configured" as const)
      : restSecretConfigured
      ? ("rest_configured" as const)
      : ("configuration_missing" as const),
    message: bindingConfigured
      ? "Cloudflare Workers AI در محیط اجرایی پیکربندی شده است."
      : restSecretConfigured
      ? "Cloudflare Workers AI از طریق متغیرهای محیطی Worker پیکربندی شده است."
      : "Cloudflare Workers AI is not configured. Other AI providers can continue operating.",
  };
}

export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  options?: {
    skipHmacForTrustedInProcess?: boolean;
    adapterFactory?: AdapterFactory;
    researchProviderOverride?: Parameters<typeof gatherVerifiedDentalResearch>[1];
    waitUntil?: (p: Promise<unknown>) => void;
    dispatchFetch?: typeof fetch;
    externalImageFetch?: typeof fetch;
  }
): Promise<Response> {
  await ensureAutomationSeedData(env.DB, {
    dentalfyBaseUrl: env.DENTALFY_BASE_URL,
    defaultLanguage: env.DEFAULT_LANGUAGE,
    defaultTimezone: env.DEFAULT_TIMEZONE,
  });
  await syncEnvBootstrapAdmin(env);

  if (!bootStartupLogged) {
    bootStartupLogged = true;
    await recordActivityLog(env.DB, {
      severity: "INFO",
      category: "startup",
      action: "worker_initialized",
      description: "سرویس ربات تحریریه دنتالفای آماده دریافت درخواست‌ها است.",
      status: "info",
    }).catch(() => {});
  }

  const corsHeaders = buildCorsHeaders(request, env);
  const url = new URL(request.url);
  if (isPersistableWorkerOrigin(url.origin) && cachedOriginByDb.get(env.DB) !== url.origin) {
    cachedOriginByDb.set(env.DB, url.origin);
    const persistOrigin = env.DB
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('worker_public_origin', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
      )
      .bind(JSON.stringify({ origin: url.origin }))
      .run()
      .catch(() => {});
    if (options?.waitUntil) {
      options.waitUntil(persistOrigin);
    } else {
      await persistOrigin;
    }
  }
  let path = url.pathname;
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  if (path === "/api/auth/status" || path === "/api/auth/me") path = "/api/v1/auth/status";
  if (path === "/api/auth/setup") path = "/api/v1/auth/setup";
  if (path === "/api/auth/login") path = "/api/v1/auth/login";
  if (path === "/api/auth/logout") path = "/api/v1/auth/logout";
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const respond = (data: unknown, status = 200) => jsonResponse(data, status, corsHeaders);

  if (path === "/health" && method === "GET") {
    const [settings, jobCols, stepCols, hasContQ] = await Promise.all([
      env.DB
        .prepare("SELECT is_enabled, is_paused, schedule_mode, next_run_at FROM automation_settings WHERE id = 'default'")
        .first(),
      env.DB.prepare("PRAGMA table_info(article_jobs)").all<{ name: string }>().catch(() => ({ results: [] as Array<{ name: string }> })),
      env.DB.prepare("PRAGMA table_info(job_steps)").all<{ name: string }>().catch(() => ({ results: [] as Array<{ name: string }> })),
      hasTable(env.DB, "job_continuation_queue"),
    ]);
    const jobColSet = new Set((jobCols.results || []).map((c) => String(c.name)));
    const stepColSet = new Set((stepCols.results || []).map((c) => String(c.name)));
    const requiredJobCols = ["last_heartbeat_at", "execution_id", "stalled_count", "pause_reason", "needs_review_reason", "effective_config_json"];
    const requiredStepCols = ["execution_type", "execution_state", "last_heartbeat_at", "lease_expires_at"];
    const missingColumns = [
      ...requiredJobCols.filter((c) => !jobColSet.has(c)).map((c) => `article_jobs.${c}`),
      ...requiredStepCols.filter((c) => !stepColSet.has(c)).map((c) => `job_steps.${c}`),
      ...(!hasContQ ? ["table:job_continuation_queue"] : []),
    ];
    return respond({
      ok: true,
      service: "dentalfy-ai-editorial-worker",
      buildTag: "2026-12-23-production-ready",
      schemaOk: missingColumns.length === 0,
      missingColumns,
      hasSelfBinding: Boolean(env.SELF),
      hasQueueBinding: Boolean(env.ARTICLE_QUEUE),
      settings,
    });
  }

  const rawBody = method === "GET" || method === "HEAD" ? "" : await request.text();
  let body: any = {};
  if (rawBody) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      return respond({ success: false, error: "Invalid JSON request body" }, 400);
    }
  }

  const db = env.DB;

  const buildContinuationDispatcher = () => {
    const fetchFn =
      options?.dispatchFetch ||
      (env.SELF ? env.SELF.fetch.bind(env.SELF) : globalThis.fetch.bind(globalThis));
    const origin = url.origin && url.origin !== "null" ? url.origin : "https://worker.internal";
    return createContinuationDispatcher(db, origin, fetchFn, {
      trackLoopbackBlock: !env.SELF,
    });
  };
  const canUseSelfContinuation = async () => {
    if (options?.dispatchFetch || env.SELF) return true;
    if (!isPersistableWorkerOrigin(url.origin)) return false;
    return !(await isContinuationLoopbackBlocked(db, url.origin));
  };

  // Internal authenticated stage-continuation endpoint (single-use cryptographic token in D1)
  if (path === "/api/v1/internal/jobs/continue" && method === "POST") {
    const rawContToken = request.headers.get("x-dentalfy-continuation-token") || "";
    if (!rawContToken) {
      return respond({ success: false, error: "Missing continuation token" }, 401);
    }
    const tokenHash = await sha256Hex(`cont:${rawContToken}`);
    const nowIso = new Date().toISOString();
    const tokenRow = await db
      .prepare(
        `SELECT id, expires_at FROM service_tokens
         WHERE token_type = 'job_continuation' AND value_hash = ?
         LIMIT 1`
      )
      .bind(tokenHash)
      .first<{ id: string; expires_at: string }>();
    if (!tokenRow || (tokenRow.expires_at && tokenRow.expires_at <= nowIso)) {
      return respond({ success: false, error: "Invalid or expired continuation token" }, 401);
    }
    const consumed = await db
      .prepare("DELETE FROM service_tokens WHERE id = ? AND token_type = 'job_continuation'")
      .bind(tokenRow.id)
      .run();
    if (consumed.meta && consumed.meta.changes === 0) {
      return respond({ success: false, error: "Continuation token already consumed" }, 401);
    }

    const contJobId = String(body.jobId || "").trim();
    const nextStepName = String(body.nextStepName || "").trim();
    const queueId = body.queueId ? String(body.queueId) : null;
    const triggerSource = String(body.triggerSource || "internal_dispatcher");
    if (!contJobId) {
      return respond({ success: false, error: "jobId is required" }, 400);
    }

    const jobRow = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(contJobId).first<Record<string, any>>();
    if (!jobRow) {
      return respond({ success: false, error: "Job not found" }, 404);
    }

    const hasPauseCol = await hasColumn(db, "article_jobs", "pause_reason");
    const isManuallyPaused = jobRow.status === "paused" || (hasPauseCol && Boolean(jobRow.pause_reason));
    if (["cancelled", "completed", "submitted"].includes(String(jobRow.status)) || isManuallyPaused) {
      return respond({ success: true, skipped: true, reason: `Job status=${jobRow.status}`, status: jobRow.status });
    }

    const hasQ = await hasTable(db, "job_continuation_queue");
    if (hasQ) {
      if (queueId) {
        await db
          .prepare(
            `UPDATE job_continuation_queue
             SET status = 'claimed', claimed_at = ?, attempts = attempts + 1, updated_at = ?
             WHERE id = ? AND job_id = ?`
          )
          .bind(nowIso, nowIso, queueId, contJobId)
          .run()
          .catch(() => {});
      }
    }

    await db
      .prepare(
        `INSERT INTO job_logs (id, job_id, level, category, error_type, message, details_json)
         VALUES (?, ?, 'info', ?, 'continuation_claimed', ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        contJobId,
        nextStepName ? `step:${nextStepName}` : "pipeline",
        `Continuation worker claimed stage ${nextStepName || jobRow.current_stage || "next"}`,
        JSON.stringify({
          lifecycle: "QUEUE_RECORD_CLAIMED",
          nextEvent: "NEXT_STAGE_AUTOMATICALLY_STARTED",
          queueId,
          triggerSource,
          hop: Number(body.hop || 0),
        })
      )
      .run()
      .catch(() => {});

    const canContinue = await canUseSelfContinuation();
    const dispatchContinuation = canContinue ? buildContinuationDispatcher() : undefined;
    const pipelineCall = runArticleJobPipeline({
      env,
      jobId: contJobId,
      adapterFactory: options?.adapterFactory,
      researchProviderOverride: options?.researchProviderOverride,
      maxStepsPerInvocation: canContinue ? 2 : undefined,
      maxInvocationDurationMs: 22_000,
      triggerSource: `continue:${triggerSource}`,
      queueRecordId: queueId,
      dispatchContinuation,
    });

    if (body.waitForCompletion) {
      const result = await pipelineCall;
      return respond({ success: true, jobId: contJobId, result });
    }

    const loggedPipelineCall = pipelineCall.catch(async (err) => {
      const errMsg = redactSensitiveString(String((err as any)?.message || err));
      console.error(JSON.stringify({ event: "CONTINUATION_PIPELINE_ERROR", jobId: contJobId, error: errMsg }));
      await recordActivityLog(db, {
        severity: "ERROR",
        category: "generation",
        action: "continuation_pipeline_error",
        description: `خطای پیش‌بینی‌نشده در اجرای ادامه کار ${contJobId}: ${errMsg.slice(0, 260)}`,
        status: "failed",
        jobId: contJobId,
        errorCode: "CONTINUATION_PIPELINE_ERROR",
      }).catch(() => {});
    });

    if (options?.waitUntil) {
      options.waitUntil(loggedPipelineCall);
    } else {
      void loggedPipelineCall;
    }

    return respond(
      {
        success: true,
        accepted: true,
        jobId: contJobId,
        nextStepName: nextStepName || jobRow.current_stage,
        queueId,
      },
      202
    );
  }

  // -------------------------------------------------------------------------
  // 0. STANDALONE BOT OPERATOR AUTHENTICATION (PUBLIC ENDPOINTS)
  // -------------------------------------------------------------------------
  if (path === "/api/v1/auth/status" && method === "GET") {
    const userCount = await getBotUserCount(db);
    const bearer = extractBearerToken(request);
    const session = bearer ? await verifyBotSessionToken(db, bearer) : null;
    return respond({
      success: true,
      setupRequired: userCount === 0,
      envAdminConfigured: Boolean((env.BOT_ADMIN_PASSWORD || "").trim()),
      authenticated: Boolean(session),
      user: session?.user || null,
    });
  }

  if (path === "/api/v1/auth/setup" && method === "POST") {
    const userCount = await getBotUserCount(db);
    if (userCount > 0) {
      return respond({ success: false, error: "حساب مدیر ربات قبلاً ثبت شده است. لطفاً وارد شوید." }, 409);
    }
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    const displayName = String(body.displayName || "مدیر ربات تحریریه").trim();
    if (!/^[a-z0-9_.-]{3,32}$/.test(username)) {
      return respond(
        { success: false, error: "نام کاربری باید بین ۳ تا ۳۲ کاراکتر لاتین (حروف، اعداد، . _ -) باشد." },
        400
      );
    }
    if (password.length < 8) {
      return respond({ success: false, error: "رمز عبور باید حداقل ۸ کاراکتر باشد." }, 400);
    }

    const userId = `bot-user-${crypto.randomUUID().slice(0, 8)}`;
    const passwordHash = await hashBotPassword(password);
    await db
      .prepare(
        `INSERT INTO bot_users (id, username, display_name, password_hash, role, is_active, last_login_at)
         VALUES (?, ?, ?, ?, 'admin', 1, datetime('now'))`
      )
      .bind(userId, username, displayName, passwordHash)
      .run();

    const sess = await createBotSession(db, userId, request.headers.get("user-agent") || "");
    await auditEvent(env, username, "bot_admin_setup", userId, "Initial standalone bot operator created");
    return respond(
      {
        success: true,
        sessionToken: sess.sessionToken,
        expiresAt: sess.expiresAt,
        user: { id: userId, username, displayName, role: "admin", lastLoginAt: new Date().toISOString() },
      },
      201
    );
  }

  if (path === "/api/v1/auth/login" && method === "POST") {
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!username || !password) {
      return respond({ success: false, error: "نام کاربری و رمز عبور الزامی است." }, 400);
    }

    const userRow = await db
      .prepare("SELECT * FROM bot_users WHERE username = ? LIMIT 1")
      .bind(username)
      .first<Record<string, any>>();

    if (!userRow || !userRow.is_active) {
      await auditEvent(env, username || "anonymous", "bot_login_failed", "auth", "User not found or inactive");
      return respond({ success: false, error: "نام کاربری یا رمز عبور نادرست است." }, 401);
    }

    const valid = await verifyBotPassword(password, String(userRow.password_hash || ""));
    if (!valid) {
      await auditEvent(env, username, "bot_login_failed", userRow.id, "Invalid password");
      return respond({ success: false, error: "نام کاربری یا رمز عبور نادرست است." }, 401);
    }

    await db
      .prepare("UPDATE bot_users SET last_login_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
      .bind(userRow.id)
      .run();

    const sess = await createBotSession(db, String(userRow.id), request.headers.get("user-agent") || "");
    await auditEvent(env, username, "bot_login_success", String(userRow.id));
    return respond({
      success: true,
      sessionToken: sess.sessionToken,
      expiresAt: sess.expiresAt,
      user: {
        id: String(userRow.id),
        username: String(userRow.username),
        displayName: String(userRow.display_name || username),
        role: String(userRow.role || "admin"),
        lastLoginAt: new Date().toISOString(),
      },
    });
  }

  if (path === "/api/v1/auth/logout" && method === "POST") {
    const bearer = extractBearerToken(request);
    if (bearer) {
      const tokenHash = await sha256Hex(bearer);
      await db.prepare("DELETE FROM bot_sessions WHERE token_hash = ?").bind(tokenHash).run();
    }
    return respond({ success: true });
  }

  // -------------------------------------------------------------------------
  // AUTHENTICATION GATE FOR ALL PROTECTED /api/v1/* ENDPOINTS
  // -------------------------------------------------------------------------
  let currentSession: VerifiedBotSession | null = null;
  let actorName = "admin";

  if (!options?.skipHmacForTrustedInProcess) {
    const bearer = extractBearerToken(request);
    if (bearer) {
      currentSession = await verifyBotSessionToken(db, bearer);
      if (!currentSession) {
        return respond({ success: false, error: "نشست کاربری منقضی شده یا نامعتبر است." }, 401);
      }
      actorName = currentSession.user.username;
    } else if (request.headers.get("x-dentalfy-signature")) {
      const hmacCheck = await verifyHmacRequest({
        db: env.DB,
        secret: env.WORKER_ADMIN_HMAC_SECRET || "",
        method,
        path: `${url.pathname}${url.search}`,
        body: rawBody,
        timestampHeader: request.headers.get("x-dentalfy-timestamp"),
        nonceHeader: request.headers.get("x-dentalfy-nonce"),
        signatureHeader: request.headers.get("x-dentalfy-signature"),
      });
      if (!hmacCheck.ok) {
        return respond({ success: false, error: hmacCheck.error }, hmacCheck.status);
      }
      actorName = "hmac_service";
    } else {
      return respond({ success: false, error: "احراز هویت برای دسترسی به داشبورد ربات الزامی است." }, 401);
    }
  }

  try {
    // -----------------------------------------------------------------------
    // PROTECTED BOT AUTH & SECURITY SETTINGS ROUTES
    // -----------------------------------------------------------------------
    if (path === "/api/v1/auth/sessions" && method === "GET") {
      if (!currentSession) {
        return respond({ success: true, sessions: [] });
      }
      const rows = await db
        .prepare(
          `SELECT id, user_agent as userAgent, expires_at as expiresAt, created_at as createdAt,
                  CASE WHEN id = ? THEN 1 ELSE 0 END as isCurrent
           FROM bot_sessions
           WHERE user_id = ? AND expires_at > datetime('now')
           ORDER BY created_at DESC`
        )
        .bind(currentSession.sessionId, currentSession.user.id)
        .all();
      return respond({ success: true, sessions: rows.results, user: currentSession.user });
    }

    if (path === "/api/v1/auth/revoke-others" && method === "POST") {
      if (!currentSession) {
        return respond({ success: false, error: "فقط در نشست کاربری فعال در دسترس است." }, 400);
      }
      await db
        .prepare("DELETE FROM bot_sessions WHERE user_id = ? AND id != ?")
        .bind(currentSession.user.id, currentSession.sessionId)
        .run();
      await auditEvent(env, actorName, "bot_sessions_revoked", currentSession.user.id);
      return respond({ success: true });
    }

    if (path === "/api/v1/auth/change-credentials" && method === "POST") {
      if (!currentSession) {
        return respond({ success: false, error: "نشست کاربری یافت نشد." }, 401);
      }
      const currentPassword = String(body.currentPassword || "");
      const newUsername = String(body.newUsername || currentSession.user.username).trim().toLowerCase();
      const newDisplayName = String(body.newDisplayName || currentSession.user.displayName).trim();
      const newPassword = String(body.newPassword || "");

      const userRow = await db
        .prepare("SELECT * FROM bot_users WHERE id = ?")
        .bind(currentSession.user.id)
        .first<Record<string, any>>();
      if (!userRow) return respond({ success: false, error: "کاربر یافت نشد." }, 404);

      if (!(await verifyBotPassword(currentPassword, String(userRow.password_hash || "")))) {
        return respond({ success: false, error: "رمز عبور فعلی نادرست است." }, 401);
      }
      if (!/^[a-z0-9_.-]{3,32}$/.test(newUsername)) {
        return respond({ success: false, error: "نام کاربری جدید معتبر نیست." }, 400);
      }
      if (newPassword && newPassword.length < 8) {
        return respond({ success: false, error: "رمز عبور جدید باید حداقل ۸ کاراکتر باشد." }, 400);
      }

      const nextHash = newPassword ? await hashBotPassword(newPassword) : String(userRow.password_hash);
      await db
        .prepare(
          `UPDATE bot_users SET username = ?, display_name = ?, password_hash = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(newUsername, newDisplayName || newUsername, nextHash, currentSession.user.id)
        .run();

      await db
        .prepare("DELETE FROM bot_sessions WHERE user_id = ? AND id != ?")
        .bind(currentSession.user.id, currentSession.sessionId)
        .run();

      await auditEvent(env, actorName, "bot_credentials_updated", newUsername);
      return respond({
        success: true,
        user: {
          ...currentSession.user,
          username: newUsername,
          displayName: newDisplayName || newUsername,
        },
      });
    }
    // -----------------------------------------------------------------------
    // 1. OVERVIEW
    // -----------------------------------------------------------------------
    if (path === "/api/v1/overview" && method === "GET") {
      const settings = await db.prepare("SELECT * FROM automation_settings WHERE id = 'default'").first<Record<string, any>>();
      const counts = await getScheduleCounts(db);
      const [
        awaitingReviewRow,
        completedRow,
        failedRow,
        dupRejectRow,
        avgQualRow,
        providersRows,
        usageMonthRow,
        unreadNotifs,
      ] = await Promise.all([
        db.prepare("SELECT COUNT(*) as cnt FROM article_jobs WHERE status = 'completed' AND requested_submission_status = 'pending'").first<{ cnt: number }>(),
        db.prepare("SELECT COUNT(*) as cnt FROM article_jobs WHERE status = 'completed'").first<{ cnt: number }>(),
        db.prepare("SELECT COUNT(*) as cnt FROM article_jobs WHERE status IN ('failed','needs_review','waiting_for_provider','failed_quality_threshold','submission_failed','submission_verification_failed','submission_pending_verification')").first<{ cnt: number }>(),
        db.prepare("SELECT COUNT(*) as cnt FROM topic_candidates WHERE status = 'rejected'").first<{ cnt: number }>(),
        db.prepare("SELECT AVG(overall_score) as avgScore FROM quality_reports").first<{ avgScore: number | null }>(),
        db
          .prepare(
            `SELECT p.id, p.name, p.slug, p.protocol, p.billing_tier as billingTier, p.is_enabled as isEnabled,
                    COALESCE(ph.status, 'unknown') as healthStatus, ph.rate_limit_events as rateLimitEvents
             FROM providers p LEFT JOIN provider_health ph ON ph.provider_id = p.id`
          )
          .all(),
        db
          .prepare("SELECT COUNT(*) as requests, COALESCE(SUM(total_tokens),0) as tokens, COALESCE(SUM(estimated_cost_usd),0) as cost FROM model_usage WHERE created_at >= datetime('now', '-30 days')")
          .first<{ requests: number; tokens: number; cost: number }>(),
        db.prepare("SELECT * FROM notification_events ORDER BY created_at DESC LIMIT 10").all(),
      ]);

      const balance = await computeCategoryBalance(db, 30);
      const hasMh = await hasTable(db, "model_health");
      const [authorConnRow, activeAuthMode, mediaPreflight, unresolvedErrRow, latestWeeklyRow, aiHealthStats, failovers24hRow, latestAuditRow] =
        await Promise.all([
          getAuthorConnectionRow(env).catch(() => null),
          resolveActiveDentalfyAuthMode(env).catch(() => "author_session" as const),
          checkDentalfyMediaUploadPreflight(env).catch(() => null),
          db.prepare("SELECT COUNT(*) as cnt FROM error_logs WHERE is_resolved = 0").first<{ cnt: number }>().catch(() => null),
          db
            .prepare("SELECT id, period_label as periodLabel, generated_at_utc as generatedAtUtc, trigger_type as triggerType FROM weekly_reports ORDER BY generated_at_utc DESC LIMIT 1")
            .first<{ id: string; periodLabel: string; generatedAtUtc: string; triggerType: string }>()
            .catch(() => null),
          hasMh
            ? db
                .prepare(
                  `SELECT
                     SUM(CASE WHEN health_status = 'healthy' AND is_archived = 0 THEN 1 ELSE 0 END) as healthyModels,
                     SUM(CASE WHEN health_status = 'degraded' AND is_archived = 0 THEN 1 ELSE 0 END) as degradedModels,
                     SUM(CASE WHEN health_status IN ('unavailable','deprecated','auth_failed','invalid_config') AND is_archived = 0 THEN 1 ELSE 0 END) as unavailableModels,
                     SUM(CASE WHEN quota_state = 'RATE_LIMITED' AND is_archived = 0 THEN 1 ELSE 0 END) as rateLimitedModels,
                     SUM(CASE WHEN quota_state = 'QUOTA_EXHAUSTED' AND is_archived = 0 THEN 1 ELSE 0 END) as quotaExhaustedModels,
                     COUNT(*) as totalTrackedModels
                   FROM model_health`
                )
                .first<Record<string, number>>()
                .catch(() => null)
            : Promise.resolve(null),
          db
            .prepare("SELECT COUNT(*) as cnt FROM quota_events WHERE created_at >= datetime('now', '-1 day')")
            .first<{ cnt: number }>()
            .catch(() => null),
          hasMh
            ? db
                .prepare("SELECT id, completed_at as completedAt, recommended_removals_count as removals FROM model_audit_runs WHERE status = 'completed' ORDER BY started_at DESC LIMIT 1")
                .first<{ id: string; completedAt: string; removals: number }>()
                .catch(() => null)
            : Promise.resolve(null),
        ]);

      return respond({
        success: true,
        overview: {
          robotEnabled: Boolean(settings?.is_enabled),
          isPaused: Boolean(settings?.is_paused),
          freeOnlyMode: Boolean(settings?.free_only_mode),
          autoPublishEnabled: Boolean(settings?.auto_publish_enabled),
          scheduleMode: settings?.schedule_mode || "daily",
          timezone: settings?.timezone || "Asia/Tehran",
          nextRunAt: settings?.is_enabled ? (settings?.next_run_at || null) : null,
          lastRunAt: settings?.last_run_at || null,
          articlesToday: counts.todayCount,
          articlesThisMonth: counts.monthCount,
          activeJobs: counts.activeJobsCount,
          awaitingReview: Number(awaitingReviewRow?.cnt || 0),
          completedCount: Number(completedRow?.cnt || 0),
          failedOrWaitingCount: Number(failedRow?.cnt || 0),
          duplicateCandidatesRejected: Number(dupRejectRow?.cnt || 0),
          averageQualityScore: avgQualRow?.avgScore !== null && avgQualRow?.avgScore !== undefined ? Number(avgQualRow.avgScore.toFixed(1)) : null,
          providers: providersRows.results,
          categoryBalance: balance,
          usage30d: usageMonthRow,
          notifications: unreadNotifs.results,
          dentalfyTokenConfigured: Boolean(settings?.dentalfy_token_configured || env.DENTALFY_AUTOMATION_TOKEN),
          activeAuthMode,
          mediaPreflight,
          authorConnection: authorConnRow ? toPublicAuthorConnection(authorConnRow) : null,
          unresolvedErrorsCount: Number(unresolvedErrRow?.cnt || 0),
          latestWeeklyReport: latestWeeklyRow || null,
          aiSummary: {
            healthyModels: Number(aiHealthStats?.healthyModels || 0),
            degradedModels: Number(aiHealthStats?.degradedModels || 0),
            unavailableModels: Number(aiHealthStats?.unavailableModels || 0),
            rateLimitedModels: Number(aiHealthStats?.rateLimitedModels || 0),
            quotaExhaustedModels: Number(aiHealthStats?.quotaExhaustedModels || 0),
            totalTrackedModels: Number(aiHealthStats?.totalTrackedModels || 0),
            failovers24h: Number(failovers24hRow?.cnt || 0),
            latestAudit: latestAuditRow || null,
          },
          workersAiRuntime: getWorkersAiRuntimeStatus(env),
        },
      });
    }

    // -----------------------------------------------------------------------
    // 2. PROVIDERS & OFFICIAL DIRECTORY
    // -----------------------------------------------------------------------
    if (path === "/api/v1/providers/catalog" && method === "GET") {
      return respond({
        success: true,
        catalog: OFFICIAL_PROVIDER_CATALOG,
        onboardingSteps: PROVIDER_ONBOARDING_STEPS,
      });
    }

    if (path === "/api/v1/providers" && method === "GET") {
      const [hasTextOutCol, hasHealthStatusCol] = await Promise.all([
        hasColumn(db, "provider_models", "supports_text_output"),
        hasColumn(db, "provider_models", "health_status"),
      ]);
      const compatibleExpr = hasTextOutCol
        ? `(SELECT COUNT(*) FROM provider_models pm WHERE pm.provider_id = p.id AND pm.is_enabled = 1 AND COALESCE(pm.supports_text_output, 1) = 1 AND COALESCE(pm.supports_embeddings, 0) = 0)`
        : `(SELECT COUNT(*) FROM provider_models pm WHERE pm.provider_id = p.id AND pm.is_enabled = 1 AND COALESCE(pm.supports_embeddings, 0) = 0)`;
      const unavailableExpr = hasHealthStatusCol
        ? `(SELECT COUNT(*) FROM provider_models pm WHERE pm.provider_id = p.id AND pm.health_status IN ('unavailable', 'deprecated', 'auth_failed', 'incompatible'))`
        : `0`;
      const rows = await db
        .prepare(
          `SELECT p.id, p.slug, p.name, p.category, p.protocol, p.base_url as baseUrl,
                  p.docs_url as docsUrl, p.api_key_page_url as apiKeyPageUrl, p.pricing_url as pricingUrl,
                  p.model_catalog_url as modelCatalogUrl, p.billing_tier as billingTier,
                  p.trial_available as trialAvailable, p.requires_payment_warning as requiresPaymentWarning,
                  p.limitations, p.key_mask as keyMask, p.key_version as keyVersion,
                  p.is_enabled as isEnabled, p.is_custom as isCustom,
                  p.last_synced_at as lastSyncedAt, p.last_tested_at as lastTestedAt, p.created_at as createdAt,
                  COALESCE(ph.status, 'unknown') as healthStatus,
                  ph.rate_limit_events as rateLimitEvents, ph.daily_failures as dailyFailures,
                  ph.cooldown_until as cooldownUntil, ph.last_error_code as lastErrorCode,
                  ph.last_error_message as lastErrorMessage, ph.last_checked_at as lastCheckedAt,
                  ph.updated_at as healthUpdatedAt,
                  (SELECT COUNT(*) FROM provider_models pm WHERE pm.provider_id = p.id) as totalModels,
                  (SELECT COUNT(*) FROM provider_models pm WHERE pm.provider_id = p.id AND pm.is_enabled = 1) as enabledModels,
                  ${compatibleExpr} as compatibleModels,
                  ${unavailableExpr} as unavailableModels,
                  (p.encrypted_api_key IS NOT NULL AND p.key_iv IS NOT NULL) as hasEncryptedKey
           FROM providers p
           LEFT JOIN provider_health ph ON ph.provider_id = p.id
           ORDER BY p.created_at DESC`
        )
        .all();

      const successRows = await db
        .prepare(
          `SELECT mu.provider_id as providerId,
                  mu.model_id as lastSuccessModelId,
                  mu.created_at as lastSuccessAt
           FROM model_usage mu
           INNER JOIN (
             SELECT provider_id, MAX(created_at) as max_created
             FROM model_usage
             WHERE success = 1
             GROUP BY provider_id
           ) latest ON latest.provider_id = mu.provider_id AND latest.max_created = mu.created_at
           WHERE mu.success = 1`
        )
        .all<{ providerId: string; lastSuccessModelId: string; lastSuccessAt: string }>()
        .catch(() => ({ results: [] as Array<{ providerId: string; lastSuccessModelId: string; lastSuccessAt: string }> }));

      const lastSuccessMap = new Map<string, { lastSuccessAt: string; lastSuccessModelId: string }>();
      for (const s of successRows.results || []) {
        if (s.providerId && !lastSuccessMap.has(s.providerId)) {
          lastSuccessMap.set(s.providerId, {
            lastSuccessAt: s.lastSuccessAt,
            lastSuccessModelId: s.lastSuccessModelId,
          });
        }
      }

      const rawRows = (rows.results || []) as Array<Record<string, any>>;
      const keysByProvider = await listAllProviderKeysGrouped(
        db,
        rawRows.map((r) => ({
          id: String(r.id),
          keyMask: r.keyMask,
          keyVersion: r.keyVersion,
          hasEncryptedKey: Boolean(r.hasEncryptedKey),
          healthStatus: r.healthStatus,
          lastTestedAt: r.lastTestedAt,
          createdAt: r.createdAt,
        }))
      );
      const nowIso = new Date().toISOString();

      const workersAiRuntime = getWorkersAiRuntimeStatus(env);
      const enrichedProviders = rawRows.map((row: Record<string, any>) => {
        const lastSuccess = lastSuccessMap.get(String(row.id));
        const apiKeys = keysByProvider.get(String(row.id)) || [];
        const enabledApiKeys = apiKeys.filter((k) => k.isEnabled);
        const readyApiKeys = enabledApiKeys.filter(
          (k) =>
            k.healthStatus !== "auth_failed" &&
            (!k.cooldownUntil || !isTimestampAfter(k.cooldownUntil, nowIso))
        );
        const { hasEncryptedKey: _dropFlag, ...cleanRow } = row;
        const baseDiagnostics = {
          ...cleanRow,
          apiKeys,
          apiKeysCount: apiKeys.length,
          enabledApiKeysCount: enabledApiKeys.length,
          readyApiKeysCount: readyApiKeys.length,
          lastSuccessAt: lastSuccess?.lastSuccessAt || null,
          lastSuccessModelId: lastSuccess?.lastSuccessModelId || null,
          lastErrorAt: row.lastErrorMessage ? (row.healthUpdatedAt || row.lastCheckedAt || null) : null,
        };
        if (row.protocol === "cloudflare_ai") {
          const hasDbRest = Boolean(row.keyMask);
          const authMethod = workersAiRuntime.bindingConfigured
            ? "binding"
            : hasDbRest || workersAiRuntime.restSecretConfigured
            ? "rest"
            : "none";
          return {
            ...baseDiagnostics,
            workersAiConfigured: authMethod !== "none",
            authMethod,
          };
        }
        return {
          ...baseDiagnostics,
          workersAiConfigured: undefined,
          authMethod: "api_key",
        };
      });
      return respond({ success: true, providers: enrichedProviders, workersAiRuntime });
    }

    if (path === "/api/v1/providers" && method === "POST") {
      const slug = String(body.slug || "").trim().toLowerCase();
      const catalogMatch = OFFICIAL_PROVIDER_CATALOG.find((c) => c.slug === slug);
      const name = String(body.name || catalogMatch?.name || "").trim();
      const protocol = String(body.protocol || catalogMatch?.protocol || "openai_compatible");
      const rawBaseUrl = String(body.baseUrl || catalogMatch?.baseUrl || "").trim();
      const rawApiKey = String(body.apiKey || "").trim();

      if (!name || !rawBaseUrl) {
        return respond({ success: false, error: "Provider name and HTTPS base URL are required" }, 400);
      }

      const urlCheck = validateHttpsEndpointUrl(rawBaseUrl);
      if (!urlCheck.ok) {
        return respond({ success: false, error: urlCheck.error }, 400);
      }

      let encryptedApiKey: string | null = null;
      let keyIv: string | null = null;
      let keyMask = "";
      if (rawApiKey) {
        try {
          const masterKey = env.ENCRYPTION_MASTER_KEY || "";
          const enc = await encryptSecret(rawApiKey, masterKey);
          encryptedApiKey = enc.ciphertext;
          keyIv = enc.iv;
          keyMask = maskApiKey(rawApiKey);
        } catch (err: any) {
          return respond(
            { success: false, error: String(err?.message || "ENCRYPTION_MASTER_KEY must be configured (>= 16 chars) before saving provider secrets.") },
            400
          );
        }
      } else if (protocol !== "cloudflare_ai") {
        return respond({ success: false, error: "API key is required for external AI providers" }, 400);
      }

      const id = `prov-${slug || "custom"}-${Date.now()}`;
      const finalSlug = slug || `custom-${Date.now()}`;

      const existingSameSlug = await db
        .prepare("SELECT id, name FROM providers WHERE LOWER(slug) = LOWER(?) LIMIT 1")
        .bind(finalSlug)
        .first<{ id: string; name: string }>();
      if (existingSameSlug) {
        return respond(
          {
            success: false,
            code: "PROVIDER_ALREADY_CONNECTED",
            existingProviderId: existingSameSlug.id,
            existingProviderName: existingSameSlug.name,
            error: `ارائه‌دهنده ${existingSameSlug.name} قبلاً متصل شده است. برای افزودن حساب دیگر از بخش «مدیریت کلیدهای API» همین ارائه‌دهنده کلید جدید اضافه کنید.`,
          },
          409
        );
      }

      try {
        await db
          .prepare(
            `INSERT INTO providers (
               id, slug, name, category, protocol, base_url, docs_url, api_key_page_url,
               pricing_url, model_catalog_url, billing_tier, trial_available,
               requires_payment_warning, limitations, encrypted_api_key, key_iv,
               key_mask, is_enabled, is_custom
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            id,
            finalSlug,
            name,
            catalogMatch ? "built_in" : "custom",
            protocol,
            urlCheck.url,
            String(body.docsUrl || catalogMatch?.docsUrl || ""),
            String(body.apiKeyPageUrl || catalogMatch?.apiKeyPageUrl || ""),
            String(body.pricingUrl || catalogMatch?.pricingUrl || ""),
            String(body.modelCatalogUrl || catalogMatch?.modelCatalogUrl || ""),
            String(body.billingTier || catalogMatch?.billingTier || "unknown"),
            catalogMatch?.trialAvailable ? 1 : 0,
            catalogMatch?.requiresPaymentWarning ? 1 : 0,
            String(body.limitations || catalogMatch?.limitations || ""),
            encryptedApiKey,
            keyIv,
            keyMask,
            body.isEnabled === false ? 0 : 1,
            catalogMatch ? 0 : 1
          )
          .run();
      } catch (insertErr: any) {
        const errMsg = String(insertErr?.message || insertErr || "");
        if (/UNIQUE constraint failed:\s*providers\.slug|SQLITE_CONSTRAINT_UNIQUE/i.test(errMsg)) {
          const dup = await db
            .prepare("SELECT id, name FROM providers WHERE LOWER(slug) = LOWER(?) LIMIT 1")
            .bind(finalSlug)
            .first<{ id: string; name: string }>()
            .catch(() => null);
          return respond(
            {
              success: false,
              code: "PROVIDER_ALREADY_CONNECTED",
              existingProviderId: dup?.id || null,
              existingProviderName: dup?.name || name,
              error: `ارائه‌دهنده ${dup?.name || name} قبلاً متصل شده است. برای افزودن حساب دیگر از بخش «مدیریت کلیدهای API» همین ارائه‌دهنده کلید جدید اضافه کنید.`,
            },
            409
          );
        }
        throw insertErr;
      }

      if (encryptedApiKey && keyIv && (await hasTable(db, "provider_api_keys"))) {
        const keyLabel = String(body.keyLabel || "").trim() || "کلید ۱ (اصلی)";
        await db
          .prepare(
            `INSERT OR IGNORE INTO provider_api_keys (
               id, provider_id, label, encrypted_api_key, key_iv, key_version, key_mask,
               priority_order, is_enabled, health_status
             ) VALUES (?, ?, ?, ?, ?, 1, ?, 1, 1, 'unknown')`
          )
          .bind(`pak-${id}-1`, id, keyLabel, encryptedApiKey, keyIv, keyMask)
          .run();
      }

      await db
        .prepare("INSERT OR IGNORE INTO provider_health (provider_id, status) VALUES (?, 'unknown')")
        .bind(id)
        .run();

      await auditEvent(env, actorName, "provider_added", name, `Protocol: ${protocol}`);
      return respond({ success: true, id, keyMask }, 201);
    }

    const provMatch = /^\/api\/v1\/providers\/([^/]+)$/.exec(path);
    if (provMatch && method === "PUT") {
      const id = provMatch[1];
      const existing = await db.prepare("SELECT * FROM providers WHERE id = ?").bind(id).first<Record<string, any>>();
      if (!existing) return respond({ success: false, error: "Provider not found" }, 404);

      const baseUrl = body.baseUrl ? validateHttpsEndpointUrl(String(body.baseUrl)) : { ok: true as const, url: existing.base_url };
      if (!baseUrl.ok) return respond({ success: false, error: baseUrl.error }, 400);

      let encryptedApiKey = existing.encrypted_api_key;
      let keyIv = existing.key_iv;
      let keyMask = existing.key_mask;
      let keyVersion = Number(existing.key_version || 1);

      if (typeof body.apiKey === "string" && body.apiKey.trim()) {
        const rawRotated = body.apiKey.trim();
        const enc = await encryptSecret(rawRotated, env.ENCRYPTION_MASTER_KEY || "");
        encryptedApiKey = enc.ciphertext;
        keyIv = enc.iv;
        keyMask = maskApiKey(rawRotated);
        keyVersion += 1;

        if (await hasTable(db, "provider_api_keys")) {
          await ensureProviderKeysBackfilled(db, id);
          const primaryKey = await db
            .prepare("SELECT id FROM provider_api_keys WHERE provider_id = ? ORDER BY priority_order ASC, created_at ASC LIMIT 1")
            .bind(id)
            .first<{ id: string }>();
          if (primaryKey) {
            await updateProviderKey(db, env, {
              providerId: id,
              keyId: primaryKey.id,
              apiKey: rawRotated,
            });
          } else {
            await addProviderKey(db, env, {
              providerId: id,
              apiKey: rawRotated,
              label: "کلید ۱ (اصلی)",
              priorityOrder: 1,
            });
          }
        }
      }

      await db
        .prepare(
          `UPDATE providers SET
             name = ?, base_url = ?, billing_tier = ?, is_enabled = ?,
             encrypted_api_key = ?, key_iv = ?, key_mask = ?, key_version = ?,
             updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(
          String(body.name || existing.name),
          baseUrl.url,
          String(body.billingTier || existing.billing_tier),
          typeof body.isEnabled === "boolean" ? (body.isEnabled ? 1 : 0) : existing.is_enabled,
          encryptedApiKey,
          keyIv,
          keyMask,
          keyVersion,
          id
        )
        .run();

      await auditEvent(env, actorName, "provider_updated", existing.name);
      return respond({ success: true, keyMask, keyVersion });
    }

    if (provMatch && method === "DELETE") {
      const id = provMatch[1];
      // Preserve historical job_logs / model_usage / quota_events; remove provider config only
      await db.prepare("DELETE FROM providers WHERE id = ?").bind(id).run();
      await auditEvent(env, actorName, "provider_deleted", id);
      return respond({ success: true });
    }

    const provKeysCollectionMatch = /^\/api\/v1\/providers\/([^/]+)\/keys$/.exec(path);
    if (provKeysCollectionMatch && method === "GET") {
      const id = decodeURIComponent(provKeysCollectionMatch[1]);
      const p = await db.prepare("SELECT id FROM providers WHERE id = ?").bind(id).first<{ id: string }>();
      if (!p) return respond({ success: false, error: "Provider not found" }, 404);
      const keys = await listProviderKeys(db, id);
      return respond({ success: true, providerId: id, keys });
    }

    if (provKeysCollectionMatch && method === "POST") {
      const id = decodeURIComponent(provKeysCollectionMatch[1]);
      const p = await db.prepare("SELECT id, name, protocol FROM providers WHERE id = ?").bind(id).first<{ id: string; name: string; protocol: string }>();
      if (!p) return respond({ success: false, error: "Provider not found" }, 404);
      if (p.protocol === "cloudflare_ai") {
        return respond({ success: false, error: "Cloudflare Workers AI از Binding محیط اجرایی استفاده می‌کند و نیازی به استخر کلید ندارد." }, 400);
      }
      const rawApiKey = String(body.apiKey || "").trim();
      if (!rawApiKey) {
        return respond({ success: false, error: "کلید API جدید الزامی است." }, 400);
      }
      try {
        const created = await addProviderKey(db, env, {
          providerId: id,
          apiKey: rawApiKey,
          label: typeof body.label === "string" ? body.label : undefined,
          priorityOrder: typeof body.priorityOrder === "number" ? body.priorityOrder : undefined,
          isEnabled: typeof body.isEnabled === "boolean" ? body.isEnabled : true,
        });
        await auditEvent(env, actorName, "provider_key_added", p.name, `${created.label} (${created.keyMask})`);
        const keys = await listProviderKeys(db, id);
        return respond({ success: true, key: created, keys }, 201);
      } catch (err: any) {
        return respond(
          { success: false, error: redactSensitiveString(String(err?.message || "خطا در ذخیره کلید API")) },
          400
        );
      }
    }

    const provKeyTestMatch = /^\/api\/v1\/providers\/([^/]+)\/keys\/([^/]+)\/test$/.exec(path);
    if (provKeyTestMatch && method === "POST") {
      const id = decodeURIComponent(provKeyTestMatch[1]);
      const rawKeyId = decodeURIComponent(provKeyTestMatch[2]);
      const p = await db.prepare("SELECT * FROM providers WHERE id = ?").bind(id).first<Record<string, any>>();
      if (!p) return respond({ success: false, error: "Provider not found" }, 404);

      if (rawKeyId === "__legacy_primary__") {
        await ensureProviderKeysBackfilled(db, id);
      }

      const resolved = await resolveOrderedKeysForExecution(db, env, {
        providerId: id,
        protocol: p.protocol,
        fallbackEncryptedApiKey: p.encrypted_api_key,
        fallbackKeyIv: p.key_iv,
        fallbackKeyMask: p.key_mask,
        specificKeyId: rawKeyId === "__legacy_primary__" ? null : rawKeyId,
        includeCooling: true,
      });

      const targetKey = resolved.keys[0];
      if (!targetKey) {
        return respond(
          {
            success: false,
            error: resolved.decryptErrors[0] || "کلید API مورد نظر یافت نشد یا قابل رمزگشایی نیست.",
          },
          resolved.decryptErrors.length > 0 ? 400 : 404
        );
      }

      const adapter = (options?.adapterFactory || createProviderAdapter)({
        id: p.id,
        slug: p.slug,
        name: p.name,
        protocol: p.protocol,
        baseUrl: p.base_url,
        apiKey: targetKey.apiKey,
        billingTier: p.billing_tier,
        workersAiBinding: env.AI,
      });

      const testRes = await adapter.testConnection(body.modelId);
      if (testRes.ok) {
        await recordKeySuccess(db, targetKey.keyId, { tested: true });
        await clearProviderKeyRelatedBlocks(db, id);
        await db
          .prepare(
            `UPDATE provider_health
             SET status = 'healthy', cooldown_until = NULL, last_error_code = NULL, last_error_message = NULL, last_checked_at = datetime('now'), updated_at = datetime('now')
             WHERE provider_id = ?`
          )
          .bind(id)
          .run()
          .catch(() => {});
      } else {
        await recordKeyFailure(db, {
          keyId: targetKey.keyId,
          category: testRes.category || "network_error",
          httpStatus: testRes.httpStatus ?? null,
          message: testRes.message,
          retryAfterSeconds: null,
          tested: true,
        });
      }

      const keys = await listProviderKeys(db, id);
      const testedKey = keys.find((k) => k.id === targetKey.keyId) || keys[0] || null;
      return respond({
        success: testRes.ok,
        ...testRes,
        keyId: targetKey.keyId,
        keyLabel: targetKey.label,
        keyMask: targetKey.keyMask,
        key: testedKey,
        keys,
      });
    }

    const provKeyResetMatch = /^\/api\/v1\/providers\/([^/]+)\/keys\/([^/]+)\/reset$/.exec(path);
    if (provKeyResetMatch && method === "POST") {
      const id = decodeURIComponent(provKeyResetMatch[1]);
      const keyId = decodeURIComponent(provKeyResetMatch[2]);
      const p = await db.prepare("SELECT id FROM providers WHERE id = ?").bind(id).first<{ id: string }>();
      if (!p) return respond({ success: false, error: "Provider not found" }, 404);

      if (keyId === "__legacy_primary__") {
        await ensureProviderKeysBackfilled(db, id);
        await resetProviderKeysHealth(db, id);
      } else {
        await resetProviderKeysHealth(db, id, keyId);
      }
      await db
        .prepare(
          `UPDATE provider_health
           SET status = CASE WHEN status IN ('rate_limited', 'quota_exhausted', 'credits_exhausted', 'auth_failed', 'cooldown') THEN 'unknown' ELSE status END,
               cooldown_until = NULL,
               consecutive_failures = 0,
               updated_at = datetime('now')
           WHERE provider_id = ?`
        )
        .bind(id)
        .run()
        .catch(() => {});

      const keys = await listProviderKeys(db, id);
      return respond({ success: true, keys });
    }

    const provKeyItemMatch = /^\/api\/v1\/providers\/([^/]+)\/keys\/([^/]+)$/.exec(path);
    if (provKeyItemMatch && method === "PUT") {
      const id = decodeURIComponent(provKeyItemMatch[1]);
      const keyId = decodeURIComponent(provKeyItemMatch[2]);
      const p = await db.prepare("SELECT id, name FROM providers WHERE id = ?").bind(id).first<{ id: string; name: string }>();
      if (!p) return respond({ success: false, error: "Provider not found" }, 404);
      try {
        const updated = await updateProviderKey(db, env, {
          providerId: id,
          keyId,
          label: typeof body.label === "string" ? body.label : undefined,
          priorityOrder: typeof body.priorityOrder === "number" ? body.priorityOrder : undefined,
          isEnabled: typeof body.isEnabled === "boolean" ? body.isEnabled : undefined,
          apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
        });
        if (!updated) return respond({ success: false, error: "API key not found" }, 404);
        await auditEvent(env, actorName, "provider_key_updated", p.name, `${updated.label} (${updated.keyMask})`);
        const keys = await listProviderKeys(db, id);
        return respond({ success: true, key: updated, keys });
      } catch (err: any) {
        return respond(
          { success: false, error: redactSensitiveString(String(err?.message || "خطا در بروزرسانی کلید")) },
          400
        );
      }
    }

    if (provKeyItemMatch && method === "DELETE") {
      const id = decodeURIComponent(provKeyItemMatch[1]);
      const keyId = decodeURIComponent(provKeyItemMatch[2]);
      const p = await db.prepare("SELECT id, name FROM providers WHERE id = ?").bind(id).first<{ id: string; name: string }>();
      if (!p) return respond({ success: false, error: "Provider not found" }, 404);
      const del = await deleteProviderKey(db, id, keyId);
      if (!del.deleted) return respond({ success: false, error: "API key not found" }, 404);
      await auditEvent(env, actorName, "provider_key_deleted", p.name, keyId);
      const keys = await listProviderKeys(db, id);
      return respond({ success: true, remainingCount: del.remainingCount, keys });
    }

    const provTestMatch = /^\/api\/v1\/providers\/([^/]+)\/test$/.exec(path);
    if (provTestMatch && method === "POST") {
      const id = provTestMatch[1];
      const p = await db.prepare("SELECT * FROM providers WHERE id = ?").bind(id).first<Record<string, any>>();
      if (!p) return respond({ success: false, error: "Provider not found" }, 404);

      const resolved = await resolveOrderedKeysForExecution(db, env, {
        providerId: id,
        protocol: p.protocol,
        fallbackEncryptedApiKey: p.encrypted_api_key,
        fallbackKeyIv: p.key_iv,
        fallbackKeyMask: p.key_mask,
        includeCooling: true,
      });

      const executableKeys =
        resolved.keys.length > 0
          ? resolved.keys
          : [
              {
                keyId: null,
                isPersisted: false,
                label: "کلید پیش‌فرض",
                keyMask: String(p.key_mask || ""),
                priorityOrder: 1,
                apiKey: "",
                healthStatus: "unknown",
                cooldownUntil: null,
              },
            ];

      let testRes: any = null;
      let testedKey = executableKeys[0];

      for (let idx = 0; idx < executableKeys.length; idx++) {
        const k = executableKeys[idx];
        testedKey = k;
        const adapter = (options?.adapterFactory || createProviderAdapter)({
          id: p.id,
          slug: p.slug,
          name: p.name,
          protocol: p.protocol,
          baseUrl: p.base_url,
          apiKey: k.apiKey,
          billingTier: p.billing_tier,
          workersAiBinding: env.AI,
        });
        testRes = await adapter.testConnection(body.modelId);
        if (testRes.ok) {
          await recordKeySuccess(db, k.keyId, { tested: true });
          break;
        }
        const cat = testRes.category || "network_error";
        if (k.keyId) {
          await recordKeyFailure(db, {
            keyId: k.keyId,
            category: cat,
            httpStatus: testRes.httpStatus ?? null,
            message: testRes.message || "Connection test failed",
            retryAfterSeconds: null,
            tested: true,
          });
        }
        if (shouldRotateApiKeyOnError(cat) && idx + 1 < executableKeys.length) {
          continue;
        }
        break;
      }

      const nextHealthStatus = testRes.ok
        ? "healthy"
        : mapFailureToProviderHealthStatus(testRes.category || "network_error");
      await db
        .prepare("UPDATE providers SET last_tested_at = datetime('now') WHERE id = ?")
        .bind(id)
        .run();
      await db
        .prepare(
          `INSERT INTO provider_health (provider_id, status, last_error_code, last_error_message, cooldown_until, last_checked_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, datetime('now'), datetime('now'))
           ON CONFLICT(provider_id) DO UPDATE SET
             status = excluded.status,
             last_error_code = excluded.last_error_code,
             last_error_message = excluded.last_error_message,
             cooldown_until = CASE WHEN excluded.status IN ('healthy', 'configuration_missing') THEN NULL ELSE provider_health.cooldown_until END,
             last_checked_at = datetime('now'),
             updated_at = datetime('now')`
        )
        .bind(id, nextHealthStatus, testRes.httpStatus ?? null, testRes.ok ? null : testRes.message)
        .run();

      return respond({
        success: testRes.ok,
        ...testRes,
        testedKeyLabel: testedKey?.label || null,
        testedKeyMask: testedKey?.keyMask || null,
      });
    }

    const provRefreshMatch = /^\/api\/v1\/providers\/([^/]+)\/models\/refresh$/.exec(path);
    if (provRefreshMatch && method === "POST") {
      const id = provRefreshMatch[1];
      const p = await db.prepare("SELECT id, name FROM providers WHERE id = ?").bind(id).first<{ id: string; name: string }>();
      if (!p) return respond({ success: false, error: "Provider not found" }, 404);

      const report = await discoverProviderModels(env, id, { adapterFactory: options?.adapterFactory });
      await auditEvent(env, actorName, "models_refreshed", p.name, `${report.discoveredCount} models`);
      if (!report.ok) {
        const statusCode =
          report.httpStatus && report.httpStatus >= 400
            ? report.httpStatus
            : report.errorCategory === "configuration_missing"
            ? 400
            : 502;
        return respond({ success: false, error: report.errorMessage || "Model discovery failed", report }, statusCode);
      }
      return respond({
        success: true,
        count: report.discoveredCount,
        models: report.models,
        report,
      });
    }

    const provHealthResetMatch = /^\/api\/v1\/providers\/([^/]+)\/health\/reset$/.exec(path);
    if (provHealthResetMatch && method === "POST") {
      const id = provHealthResetMatch[1];
      await resetProviderAndModelHealth(db, id);
      return respond({ success: true });
    }

    // -----------------------------------------------------------------------
    // 3. MODELS EXPLORER & DIAGNOSTICS
    // -----------------------------------------------------------------------
    if (path === "/api/v1/models" && method === "GET") {
      const hasMh = await hasTable(db, "model_health");
      const hasCompat = await hasTable(db, "model_task_compatibility");
      const rows = hasMh
        ? await db
            .prepare(
              `SELECT pm.*, p.name as providerName, p.slug as providerSlug, p.billing_tier as providerBillingTier,
                      COALESCE(mh.audit_classification, 'UNKNOWN') as auditClassification,
                      COALESCE(mh.health_status, pm.health_status, 'unknown') as detailedHealthStatus,
                      COALESCE(mh.circuit_state, 'closed') as circuitState,
                      COALESCE(mh.quota_state, 'UNKNOWN') as quotaState,
                      COALESCE(mh.health_score, 50) as healthScore,
                      COALESCE(mh.priority_override, 100) as priorityOverride,
                      COALESCE(mh.is_preferred, 0) as isPreferred,
                      COALESCE(mh.is_archived, 0) as isArchived,
                      COALESCE(mh.is_deprecated, 0) as isDeprecated,
                      mh.duplicate_of as duplicateOf,
                      mh.cooldown_until as cooldownUntil,
                      mh.reset_at as resetAt,
                      mh.avg_latency_ms as avgLatencyMs,
                      mh.consecutive_failures as consecutiveFailures,
                      mh.last_error_code as lastErrorCode,
                      mh.last_error_category as lastErrorCategory,
                      mh.last_error_message as lastErrorMessage,
                      mh.recommended_action as recommendedAction
                      ${
                        hasCompat
                          ? `,(SELECT COUNT(*) FROM model_task_compatibility c WHERE c.provider_id = pm.provider_id AND c.model_id = pm.model_id AND c.compatibility_status IN ('PASSED','PARTIALLY_PASSED')) as compatPassedCount,
                             (SELECT COUNT(*) FROM model_task_compatibility c WHERE c.provider_id = pm.provider_id AND c.model_id = pm.model_id) as compatTotalCount`
                          : ""
                      }
               FROM provider_models pm
               JOIN providers p ON p.id = pm.provider_id
               LEFT JOIN model_health mh ON mh.provider_id = pm.provider_id AND mh.model_id = pm.model_id
               ORDER BY COALESCE(mh.is_preferred, 0) DESC, COALESCE(mh.priority_override, 100) ASC, p.name ASC, pm.model_id ASC`
            )
            .all()
        : await db
            .prepare(
              `SELECT pm.*, p.name as providerName, p.slug as providerSlug, p.billing_tier as providerBillingTier
               FROM provider_models pm
               JOIN providers p ON p.id = pm.provider_id
               ORDER BY p.name ASC, pm.model_id ASC`
            )
            .all();
      return respond({ success: true, models: rows.results });
    }

    const modelUpdateMatch = /^\/api\/v1\/models\/([^/]+)$/.exec(path);
    if (modelUpdateMatch && method === "PUT") {
      const id = decodeURIComponent(modelUpdateMatch[1]);
      const existing = await db.prepare("SELECT * FROM provider_models WHERE id = ?").bind(id).first<Record<string, any>>();
      if (!existing) return respond({ success: false, error: "Model not found" }, 404);

      const isEnabled = typeof body.isEnabled === "boolean" ? (body.isEnabled ? 1 : 0) : existing.is_enabled;
      const assignedTasks = Array.isArray(body.assignedTasks) ? JSON.stringify(body.assignedTasks) : existing.assigned_tasks_json;

      await db
        .prepare("UPDATE provider_models SET is_enabled = ?, assigned_tasks_json = ? WHERE id = ?")
        .bind(isEnabled, assignedTasks, id)
        .run();

      if (await hasTable(db, "model_health")) {
        const curMh = await db
          .prepare("SELECT * FROM model_health WHERE provider_id = ? AND model_id = ?")
          .bind(existing.provider_id, existing.model_id)
          .first<Record<string, any>>();

        const priorityOverride =
          typeof body.priorityOverride === "number"
            ? Math.max(1, Math.min(999, Math.floor(body.priorityOverride)))
            : Number(curMh?.priority_override ?? 100);
        const isPreferred =
          typeof body.isPreferred === "boolean" ? (body.isPreferred ? 1 : 0) : Number(curMh?.is_preferred ?? 0);
        const isArchived =
          typeof body.isArchived === "boolean" ? (body.isArchived ? 1 : 0) : Number(curMh?.is_archived ?? 0);

        await db
          .prepare(
            `INSERT INTO model_health (provider_id, model_id, priority_override, is_preferred, is_archived, updated_at)
             VALUES (?, ?, ?, ?, ?, datetime('now'))
             ON CONFLICT(provider_id, model_id) DO UPDATE SET
               priority_override = excluded.priority_override,
               is_preferred = excluded.is_preferred,
               is_archived = excluded.is_archived,
               updated_at = datetime('now')`
          )
          .bind(existing.provider_id, existing.model_id, priorityOverride, isPreferred, isArchived)
          .run();

        if (body.resetCooldown === true) {
          await db
            .prepare(
              `UPDATE model_health
               SET circuit_state = 'closed', cooldown_until = NULL, consecutive_failures = 0,
                   health_status = CASE WHEN is_deprecated = 1 THEN 'deprecated' ELSE 'unknown' END,
                   quota_state = 'AVAILABLE', updated_at = datetime('now')
               WHERE provider_id = ? AND model_id = ?`
            )
            .bind(existing.provider_id, existing.model_id)
            .run();
        }
      }

      return respond({ success: true });
    }

    const modelDiagMatch = /^\/api\/v1\/models\/([^/]+)\/diagnostics$/.exec(path);
    if (modelDiagMatch && method === "GET") {
      const id = decodeURIComponent(modelDiagMatch[1]);
      const modelRow = await db
        .prepare("SELECT pm.*, p.name as providerName FROM provider_models pm JOIN providers p ON p.id = pm.provider_id WHERE pm.id = ?")
        .bind(id)
        .first<Record<string, any>>();
      if (!modelRow) return respond({ success: false, error: "Model not found" }, 404);

      const [health, compatibility, testRuns, failures] = await Promise.all([
        (await hasTable(db, "model_health"))
          ? db.prepare("SELECT * FROM model_health WHERE provider_id = ? AND model_id = ?").bind(modelRow.provider_id, modelRow.model_id).first()
          : Promise.resolve(null),
        (await hasTable(db, "model_task_compatibility"))
          ? db.prepare("SELECT * FROM model_task_compatibility WHERE provider_id = ? AND model_id = ? ORDER BY task_key ASC").bind(modelRow.provider_id, modelRow.model_id).all()
          : Promise.resolve({ results: [] }),
        (await hasTable(db, "model_test_runs"))
          ? db.prepare("SELECT * FROM model_test_runs WHERE provider_id = ? AND model_id = ? ORDER BY created_at DESC LIMIT 30").bind(modelRow.provider_id, modelRow.model_id).all()
          : Promise.resolve({ results: [] }),
        (await hasTable(db, "model_failure_history"))
          ? db.prepare("SELECT * FROM model_failure_history WHERE provider_id = ? AND model_id = ? ORDER BY created_at DESC LIMIT 30").bind(modelRow.provider_id, modelRow.model_id).all()
          : Promise.resolve({ results: [] }),
      ]);

      return respond({
        success: true,
        model: modelRow,
        health,
        compatibility: compatibility.results,
        testRuns: testRuns.results,
        failureHistory: failures.results,
      });
    }

    const modelTestMatch = /^\/api\/v1\/models\/([^/]+)\/test$/.exec(path);
    if (modelTestMatch && method === "POST") {
      const id = decodeURIComponent(modelTestMatch[1]);
      const modelRow = await db
        .prepare("SELECT pm.* FROM provider_models pm WHERE pm.id = ?")
        .bind(id)
        .first<Record<string, any>>();
      if (!modelRow) return respond({ success: false, error: "Model not found" }, 404);

      const report = await runModelHealthTest(env, modelRow.provider_id, modelRow.model_id, {
        forceFresh: true,
        adapterFactory: options?.adapterFactory,
      });
      if (report.status === "PASSED") {
        return respond({
          success: true,
          latencyMs: report.durationMs,
          output: report.sampleOutput || "OK",
          report,
        });
      }
      return respond(
        {
          success: false,
          error: report.failureReason || `Model test failed (${report.status})`,
          report,
        },
        400
      );
    }

    // -----------------------------------------------------------------------
    // 4. MODEL PRIORITY CHAINS & FAILOVER EVENTS
    // -----------------------------------------------------------------------
    if (path === "/api/v1/routes" && method === "GET") {
      const rows = await db
        .prepare(
          `SELECT r.*, p.name as providerName, p.slug as providerSlug,
                  pm.is_free_tier as isFreeTier, COALESCE(ph.status, 'unknown') as providerHealth,
                  ph.cooldown_until as cooldownUntil
           FROM task_model_routes r
           JOIN providers p ON p.id = r.provider_id
           LEFT JOIN provider_models pm ON pm.provider_id = r.provider_id AND pm.model_id = r.model_id
           LEFT JOIN provider_health ph ON ph.provider_id = r.provider_id
           ORDER BY r.task_type ASC, r.priority_order ASC`
        )
        .all();
      return respond({
        success: true,
        taskTypes: ALL_TASK_TYPES,
        canonicalTaskTypes: CANONICAL_TASK_TYPES,
        routes: rows.results,
      });
    }

    const routeTaskMatch = /^\/api\/v1\/routes\/([^/]+)$/.exec(path);
    if (routeTaskMatch && method === "PUT") {
      const taskTypeInput = routeTaskMatch[1];
      if (!isKnownTaskKey(taskTypeInput)) {
        return respond({ success: false, error: "Unsupported taskType" }, 400);
      }
      const taskType = taskTypeInput as TaskType;
      const items: Array<{ providerId: string; modelId: string; isEnabled?: boolean; maxRetries?: number; timeoutMs?: number }> =
        Array.isArray(body.chain) ? body.chain : [];

      await db.prepare("DELETE FROM task_model_routes WHERE task_type = ?").bind(taskType).run();

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        await db
          .prepare(
            `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            `route-${taskType}-${i + 1}-${Date.now()}`,
            taskType,
            item.providerId,
            item.modelId,
            i + 1,
            item.isEnabled === false ? 0 : 1,
            Number(item.maxRetries || 2),
            Number(item.timeoutMs || 45000)
          )
          .run();
      }
      await auditEvent(env, actorName, "priority_chain_updated", taskType, `${items.length} models`);
      return respond({ success: true });
    }

    if (path === "/api/v1/failover-events" && method === "GET") {
      const rows = await db
        .prepare("SELECT * FROM quota_events ORDER BY created_at DESC LIMIT 100")
        .all();
      return respond({ success: true, events: rows.results });
    }

    // -----------------------------------------------------------------------
    // 5. MASTER EDITORIAL PROMPT & STRATEGY REVIEWS
    // -----------------------------------------------------------------------
    if (path === "/api/v1/prompts" && method === "GET") {
      const versions = await db
        .prepare("SELECT * FROM prompt_versions ORDER BY version_number DESC")
        .all();
      return respond({ success: true, versions: versions.results });
    }

    if (path === "/api/v1/prompts" && method === "POST") {
      if (!body.masterPrompt || String(body.masterPrompt).trim().length < 20) {
        return respond({ success: false, error: "Master editorial prompt text is too short" }, 400);
      }
      const created = await saveNewMasterPromptVersion({
        db,
        masterPrompt: String(body.masterPrompt),
        seoInstructions: String(body.seoInstructions || ""),
        clinicalSafetyNotes: String(body.clinicalSafetyNotes || ""),
        styleGuidelines: String(body.styleGuidelines || ""),
        targetAudience: String(body.targetAudience || "دانشجویان و دندانپزشکان"),
        language: String(body.language || "fa-IR"),
        changeSummary: String(body.changeSummary || "Updated by Administrator"),
        editorName: String(body.editorName || "Admin"),
        autoActivate: body.autoActivate !== false,
      });
      await auditEvent(env, actorName, "prompt_version_created", `v${created.version_number}`);
      return respond({ success: true, version: created }, 201);
    }

    const promptActivateMatch = /^\/api\/v1\/prompts\/([^/]+)\/activate$/.exec(path);
    if (promptActivateMatch && method === "POST") {
      const version = await approveOrRestorePromptVersion(db, promptActivateMatch[1], String(body.editorName || "Admin"));
      if (!version) return respond({ success: false, error: "Prompt version not found" }, 404);
      await auditEvent(env, actorName, "prompt_version_activated", `v${version.version_number}`);
      return respond({ success: true, version });
    }

    if (path === "/api/v1/prompts/review-proposal" && method === "POST") {
      const active = await getActiveMasterPrompt(db);
      const balance = await computeCategoryBalance(db, 30);
      const recentQuality = await db.prepare("SELECT AVG(overall_score) as avgScore FROM quality_reports").first<{ avgScore: number | null }>();
      const settings = await db.prepare("SELECT auto_adopt_prompt_reviews FROM automation_settings WHERE id = 'default'").first<{ auto_adopt_prompt_reviews: number }>();

      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "topic_planning",
        taskInstructions:
          "Analyze Dentalfy editorial performance and propose an improved Master Editorial Prompt in JSON: { proposedMasterPrompt, changeSummary, analysisNotes }.",
      });

      const res = await executeWithFailover<{
        proposedMasterPrompt: string;
        changeSummary: string;
        analysisNotes: string;
      }>({
        env,
        taskType: "topic_planning",
        structured: true,
        adapterFactory: options?.adapterFactory,
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Current Prompt:\n${active.master_prompt}\nCategory Balance: ${JSON.stringify(balance.categories.slice(0, 8))}\nAverage Quality Score: ${recentQuality?.avgScore ?? "Unknown"}`,
          maxOutputTokens: 1600,
        },
      });

      const autoAdopt = Boolean(settings?.auto_adopt_prompt_reviews);
      const created = await saveNewMasterPromptVersion({
        db,
        masterPrompt: res.output.proposedMasterPrompt,
        seoInstructions: active.seo_instructions,
        clinicalSafetyNotes: active.clinical_safety_notes,
        styleGuidelines: active.style_guidelines,
        targetAudience: active.target_audience,
        language: active.language,
        changeSummary: res.output.changeSummary || "AI Scheduled Strategy Review Proposal",
        editorName: `${res.providerName}:${res.modelId}`,
        proposedByAi: true,
        aiAnalysisNotes: res.output.analysisNotes || "",
        autoActivate: autoAdopt,
      });

      return respond({ success: true, proposal: created, autoAdopted: autoAdopt });
    }

    // -----------------------------------------------------------------------
    // 6. CATEGORIES, FAIR ROTATION & TOPIC BANK
    // -----------------------------------------------------------------------
    if (path === "/api/v1/categories" && method === "GET") {
      const windowDays = Number(url.searchParams.get("windowDays") || 30);
      const report = await computeCategoryBalance(db, windowDays);
      return respond({ success: true, report });
    }

    if (path === "/api/v1/categories/sync" && method === "POST") {
      try {
        const result = await syncCategoriesAndArticleIndex(env);
        const report = await computeCategoryBalance(db, 30);
        await auditEvent(env, actorName, "categories_synced", `${result.categoriesSynced} categories, ${result.articlesIndexed} articles`);
        return respond({ success: true, ...result, report });
      } catch (syncErr: any) {
        const safeMsg = redactSensitiveString(String(syncErr?.message || "خطا در همگام‌سازی دسته‌بندی‌ها با سایت دنتالفای"));
        const errStatus = syncErr instanceof DentalfyClientError ? syncErr.status : null;
        const statusCode = errStatus !== null && errStatus >= 400 && errStatus < 600 ? errStatus : 503;
        return respond(
          {
            success: false,
            error: safeMsg,
            code: syncErr instanceof DentalfyClientError ? syncErr.code : "DENTALFY_SYNC_UNAVAILABLE",
          },
          statusCode
        );
      }
    }

    if (path === "/api/v1/categories/equalize" && method === "POST") {
      const enabled = await db.prepare("SELECT id FROM category_configs WHERE is_enabled = 1").all<{ id: string }>();
      const equalWeight = enabled.results.length > 0 ? Number((100 / enabled.results.length).toFixed(2)) : 10;
      await db.prepare("UPDATE category_configs SET target_weight = ? WHERE is_enabled = 1").bind(equalWeight).run();
      return respond({ success: true, equalWeight });
    }

    const catMatch = /^\/api\/v1\/categories\/([^/]+)$/.exec(path);
    if (catMatch && method === "PUT") {
      const id = catMatch[1];
      const existing = await db.prepare("SELECT * FROM category_configs WHERE id = ?").bind(id).first<Record<string, any>>();
      if (!existing) return respond({ success: false, error: "Category config not found" }, 404);

      await db
        .prepare(
          `UPDATE category_configs SET
             automation_label = ?, is_enabled = ?, priority = ?, target_weight = ?,
             min_coverage_percent = ?, max_frequency_per_week = ?, cooldown_hours = ?,
             category_instructions = ?, subtopics_json = ?
           WHERE id = ?`
        )
        .bind(
          String(body.automationLabel ?? existing.automation_label),
          typeof body.isEnabled === "boolean" ? (body.isEnabled ? 1 : 0) : existing.is_enabled,
          Number(body.priority ?? existing.priority),
          Number(body.targetWeight ?? existing.target_weight),
          Number(body.minCoveragePercent ?? existing.min_coverage_percent),
          Number(body.maxFrequencyPerWeek ?? existing.max_frequency_per_week),
          Number(body.cooldownHours ?? existing.cooldown_hours),
          String(body.categoryInstructions ?? existing.category_instructions),
          Array.isArray(body.subtopics) ? JSON.stringify(body.subtopics) : existing.subtopics_json,
          id
        )
        .run();
      return respond({ success: true });
    }

    if (path === "/api/v1/taxonomy" && method === "GET") {
      const rows = await db.prepare("SELECT * FROM topic_taxonomy ORDER BY area_name ASC").all();
      return respond({ success: true, taxonomy: rows.results });
    }

    if (path === "/api/v1/topics" && method === "GET") {
      const rows = await db.prepare("SELECT * FROM topic_candidates ORDER BY created_at DESC LIMIT 200").all();
      return respond({ success: true, topics: rows.results });
    }

    if (path === "/api/v1/topics" && method === "POST") {
      const title = String(body.title || "").trim();
      const categoryName = String(body.categoryName || "").trim();
      if (!title || !categoryName) {
        return respond({ success: false, error: "Title and categoryName are required" }, 400);
      }
      const id = `topic-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
      await db
        .prepare(
          `INSERT INTO topic_candidates (
             id, title, category_id, category_name, subcategory, topic, angle,
             target_audience, educational_objective, content_format, status, source
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual_admin')`
        )
        .bind(
          id,
          title,
          body.categoryId || null,
          categoryName,
          String(body.subcategory || ""),
          String(body.topic || title),
          String(body.angle || "Clinical practical education"),
          String(body.targetAudience || "دانشجویان و دندانپزشکان"),
          String(body.educationalObjective || ""),
          String(body.contentFormat || "comprehensive_guide"),
          String(body.status || "approved")
        )
        .run();
      return respond({ success: true, id }, 201);
    }

    const topicMatch = /^\/api\/v1\/topics\/([^/]+)$/.exec(path);
    if (topicMatch && method === "PUT") {
      await db
        .prepare("UPDATE topic_candidates SET status = ?, rejection_reason = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(String(body.status || "approved"), String(body.rejectionReason || ""), topicMatch[1])
        .run();
      return respond({ success: true });
    }

    // -----------------------------------------------------------------------
    // 7. EDITORIAL CALENDAR
    // -----------------------------------------------------------------------
    if (path === "/api/v1/calendar" && method === "GET") {
      const rows = await db.prepare("SELECT * FROM editorial_calendar ORDER BY scheduled_date ASC, scheduled_time ASC").all();
      return respond({ success: true, entries: rows.results });
    }

    if (path === "/api/v1/calendar" && method === "POST") {
      const id = `cal-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
      await db
        .prepare(
          `INSERT INTO editorial_calendar (id, scheduled_date, scheduled_time, timezone, category_name, topic_title, article_format, status, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          String(body.scheduledDate),
          String(body.scheduledTime || "09:00"),
          String(body.timezone || "Asia/Tehran"),
          String(body.categoryName || "ترمیمی و زیبایی"),
          String(body.topicTitle || "موضوع پیشنهادی"),
          String(body.articleFormat || "comprehensive_guide"),
          String(body.status || "planned"),
          String(body.notes || "")
        )
        .run();
      return respond({ success: true, id }, 201);
    }

    const calMatch = /^\/api\/v1\/calendar\/([^/]+)$/.exec(path);
    if (calMatch && method === "PUT") {
      await db
        .prepare(
          `UPDATE editorial_calendar SET scheduled_date = COALESCE(?, scheduled_date), scheduled_time = COALESCE(?, scheduled_time),
           topic_title = COALESCE(?, topic_title), category_name = COALESCE(?, category_name), status = COALESCE(?, status), updated_at = datetime('now') WHERE id = ?`
        )
        .bind(
          body.scheduledDate ?? null,
          body.scheduledTime ?? null,
          body.topicTitle ?? null,
          body.categoryName ?? null,
          body.status ?? null,
          calMatch[1]
        )
        .run();
      return respond({ success: true });
    }

    if (calMatch && method === "DELETE") {
      await db.prepare("DELETE FROM editorial_calendar WHERE id = ?").bind(calMatch[1]).run();
      return respond({ success: true });
    }

    // -----------------------------------------------------------------------
    // 8. SETTINGS & SCHEDULER CONTROLS
    // -----------------------------------------------------------------------
    if (path === "/api/v1/settings" && method === "GET") {
      const settings = await db.prepare("SELECT * FROM automation_settings WHERE id = 'default'").first<Record<string, any>>();
      const genDefaultsRow = await db
        .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'generation_defaults'")
        .first<{ value_json: string }>();
      let generationDefaults = {
        defaultFormat: "comprehensive_guide",
        defaultDepth: "deep",
        defaultWordCount: 3500,
        defaultAudience: "دانشجویان دندانپزشکی و دندانپزشکان عمومی",
        enableImages: true,
        requireClinicalDisclaimer: true,
      };
      if (genDefaultsRow?.value_json) {
        try {
          generationDefaults = { ...generationDefaults, ...JSON.parse(genDefaultsRow.value_json) };
        } catch {
          // keep defaults
        }
      }

      const [resolvedToken, authorRow, activeAuthMode, loadedImg] = await Promise.all([
        resolveDentalfyToken(env).catch(() => ""),
        getAuthorConnectionRow(env),
        resolveActiveDentalfyAuthMode(env),
        loadImageWorkflowSettings(env),
      ]);
      const envTokenConfigured = Boolean((env.DENTALFY_AUTOMATION_TOKEN || "").trim());
      const authorConnection = toPublicAuthorConnection(authorRow);

      const upcomingRuns = settings
        ? computeUpcomingScheduledRuns(settings as unknown as ScheduleSettingsRow, 5)
        : [];

      return respond({
        success: true,
        settings: {
          ...settings,
          minWordCountStandard: Number(settings?.min_word_count_standard ?? DEFAULT_MIN_WORD_COUNT_STANDARD),
          minWordCountDeep: Number(settings?.min_word_count_deep ?? DEFAULT_MIN_WORD_COUNT_DEEP),
          depthProfiles: DEPTH_PROFILES,
          upcomingRuns,
          autoPublishEnabled: Boolean(settings?.auto_publish_enabled),
          encryptionKeyConfigured: Boolean(env.ENCRYPTION_MASTER_KEY && env.ENCRYPTION_MASTER_KEY.trim().length >= 16),
          envDentalfyTokenConfigured: envTokenConfigured,
          dentalfyTokenConfigured: Boolean(resolvedToken || settings?.dentalfy_token_configured),
          dentalfyTokenMask: resolvedToken ? maskApiKey(resolvedToken) : "",
          dentalfyTokenSource: envTokenConfigured ? "cloudflare_secret" : resolvedToken ? "d1_encrypted" : "none",
          activeAuthMode,
          authorConnection,
          generationDefaults,
          imageSettings: loadedImg.publicSettings,
        },
      });
    }

    if (path === "/api/v1/settings" && method === "PUT") {
      const current = await db.prepare("SELECT * FROM automation_settings WHERE id = 'default'").first<Record<string, any>>();
      if (!current) return respond({ success: false, error: "Settings missing" }, 500);

      const tz = String(body.timezone ?? current.timezone);
      if (!isValidIanaTimezone(tz)) {
        return respond({ success: false, error: `Invalid IANA timezone: ${tz}` }, 400);
      }

      if (body.dentalfyBaseUrl) {
        const baseCheck = validateHttpsEndpointUrl(String(body.dentalfyBaseUrl));
        if (!baseCheck.ok) {
          return respond({ success: false, error: baseCheck.error }, 400);
        }
      }

      if (typeof body.dentalfyAutomationToken === "string" && body.dentalfyAutomationToken.trim()) {
        const enc = await encryptSecret(body.dentalfyAutomationToken.trim(), env.ENCRYPTION_MASTER_KEY || "");
        await db.prepare("DELETE FROM service_tokens WHERE token_type = 'dentalfy_author_token_enc'").run();
        await db
          .prepare("INSERT INTO service_tokens (id, token_type, value_hash, expires_at) VALUES (?, 'dentalfy_author_token_enc', ?, '2099-12-31T23:59:59Z')")
          .bind(crypto.randomUUID(), JSON.stringify(enc))
          .run();
      }

      if (body.clearDentalfyToken === true) {
        await db.prepare("DELETE FROM service_tokens WHERE token_type = 'dentalfy_author_token_enc'").run();
      }

      if (body.generationDefaults && typeof body.generationDefaults === "object") {
        await db
          .prepare(
            `INSERT INTO bot_kv_settings (key, value_json, updated_at)
             VALUES ('generation_defaults', ?, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
          )
          .bind(JSON.stringify(body.generationDefaults))
          .run();
      }

      if (body.imageSettings && typeof body.imageSettings === "object") {
        await saveImageWorkflowSettings(env, body.imageSettings);
      } else if (body.generationDefaults && typeof body.generationDefaults.enableImages === "boolean") {
        await saveImageWorkflowSettings(env, { enabled: body.generationDefaults.enableImages });
      }

      const nextAutoPublish =
        typeof body.autoPublishEnabled === "boolean"
          ? body.autoPublishEnabled
            ? 1
            : 0
          : Number(current.auto_publish_enabled || 0);

      const nextDefaultSubStatus =
        body.defaultSubmissionStatus === "draft"
          ? "draft"
          : body.defaultSubmissionStatus === "published" && nextAutoPublish === 1
          ? "published"
          : body.defaultSubmissionStatus === "pending"
          ? "pending"
          : current.default_submission_status || "pending";

      const nextScheduleMode = String(body.scheduleMode ?? current.schedule_mode ?? "daily");
      if (!["daily", "interval", "weekly", "custom"].includes(nextScheduleMode)) {
        return respond({ success: false, error: `حالت زمان‌بندی نامعتبر است: ${nextScheduleMode}` }, 400);
      }

      let nextPostingTimesJson = String(current.posting_times_json || '["09:00"]');
      let normalizedPostingTimes = normalizePostingTimes(
        (() => {
          try {
            return JSON.parse(nextPostingTimesJson);
          } catch {
            return ["09:00"];
          }
        })(),
        ["09:00"]
      );
      if (body.postingTimes !== undefined) {
        normalizedPostingTimes = normalizePostingTimes(body.postingTimes);
        if ((nextScheduleMode === "daily" || nextScheduleMode === "weekly") && normalizedPostingTimes.length === 0) {
          return respond({ success: false, error: "حداقل یک ساعت معتبر (HH:MM) برای اجرای خودکار انتخاب کنید." }, 400);
        }
        if (normalizedPostingTimes.length > 0) {
          nextPostingTimesJson = JSON.stringify(normalizedPostingTimes);
        }
      }

      let nextCustomWindowsJson = String(current.custom_windows_json || "[]");
      if (body.customWindows !== undefined) {
        const normalizedWindows = normalizeCustomWindows(body.customWindows);
        if (nextScheduleMode === "custom" && normalizedWindows.length === 0) {
          return respond({ success: false, error: "حداقل یک بازه زمانی معتبر (شروع و پایان متفاوت) برای حالت سفارشی ثبت کنید." }, 400);
        }
        nextCustomWindowsJson = JSON.stringify(normalizedWindows);
      }

      const nextWeeklyDaysJson =
        body.weeklyDays !== undefined
          ? JSON.stringify(normalizeWeekdayArray(body.weeklyDays, [1, 3, 5]))
          : current.weekly_days_json;
      const nextActiveDaysJson =
        body.activeDays !== undefined
          ? JSON.stringify(normalizeWeekdayArray(body.activeDays, [0, 1, 2, 3, 4, 5, 6]))
          : current.active_days_json;

      const rawQuietStart = body.quietHoursStart !== undefined ? body.quietHoursStart : current.quiet_hours_start;
      const rawQuietEnd = body.quietHoursEnd !== undefined ? body.quietHoursEnd : current.quiet_hours_end;
      const normQuietStart = rawQuietStart ? normalizeTimeStr(rawQuietStart) : null;
      const normQuietEnd = rawQuietEnd ? normalizeTimeStr(rawQuietEnd) : null;
      const effectiveQuietStart = normQuietStart && normQuietEnd ? normQuietStart : null;
      const effectiveQuietEnd = normQuietStart && normQuietEnd ? normQuietEnd : null;

      const nextDailyCount =
        nextScheduleMode === "daily" || nextScheduleMode === "weekly"
          ? Math.max(1, normalizedPostingTimes.length)
          : Math.max(1, Number(body.dailyCount ?? current.daily_count ?? 1));

      const merged = {
        ...current,
        is_enabled: typeof body.isEnabled === "boolean" ? (body.isEnabled ? 1 : 0) : current.is_enabled,
        is_paused: typeof body.isPaused === "boolean" ? (body.isPaused ? 1 : 0) : current.is_paused,
        free_only_mode: typeof body.freeOnlyMode === "boolean" ? (body.freeOnlyMode ? 1 : 0) : current.free_only_mode,
        allow_paid_fallback: typeof body.allowPaidFallback === "boolean" ? (body.allowPaidFallback ? 1 : 0) : current.allow_paid_fallback,
        monthly_budget_usd: Number(body.monthlyBudgetUsd ?? current.monthly_budget_usd),
        daily_article_limit: Math.max(1, Number(body.dailyArticleLimit ?? current.daily_article_limit)),
        weekly_article_limit: Math.max(1, Number(body.weeklyArticleLimit ?? current.weekly_article_limit)),
        monthly_article_limit: Math.max(1, Number(body.monthlyArticleLimit ?? current.monthly_article_limit)),
        max_concurrent_jobs: Math.max(1, Number(body.maxConcurrentJobs ?? current.max_concurrent_jobs)),
        min_hours_between_articles: Math.max(0, Number(body.minHoursBetweenArticles ?? current.min_hours_between_articles)),
        schedule_mode: nextScheduleMode,
        daily_count: nextDailyCount,
        interval_value: Math.max(1, Number(body.intervalValue ?? current.interval_value)),
        interval_unit: body.intervalUnit === "days" ? "days" : body.intervalUnit === "hours" ? "hours" : String(current.interval_unit || "hours"),
        weekly_days_json: nextWeeklyDaysJson,
        posting_times_json: nextPostingTimesJson,
        custom_windows_json: nextCustomWindowsJson,
        timezone: tz,
        quiet_hours_start: effectiveQuietStart,
        quiet_hours_end: effectiveQuietEnd,
        active_days_json: nextActiveDaysJson,
        missed_job_policy: String(body.missedJobPolicy ?? current.missed_job_policy),
        default_language: String(body.defaultLanguage ?? current.default_language),
        default_submission_status: nextDefaultSubStatus,
        auto_publish_enabled: nextAutoPublish,
        quality_threshold: Number(body.qualityThreshold ?? current.quality_threshold),
        quality_weights_json: body.qualityWeights ? JSON.stringify(body.qualityWeights) : current.quality_weights_json,
        dedupe_reject_threshold: Number(body.dedupeRejectThreshold ?? current.dedupe_reject_threshold),
        dedupe_new_angle_threshold: Number(body.dedupeNewAngleThreshold ?? current.dedupe_new_angle_threshold),
        dedupe_review_threshold: Number(body.dedupeReviewThreshold ?? current.dedupe_review_threshold),
        max_topic_regen_attempts: Number(body.maxTopicRegenAttempts ?? current.max_topic_regen_attempts),
        max_revision_attempts: Number(body.maxRevisionAttempts ?? current.max_revision_attempts),
        prompt_review_interval_days: Number(body.promptReviewIntervalDays ?? current.prompt_review_interval_days),
        auto_adopt_prompt_reviews: typeof body.autoAdoptPromptReviews === "boolean" ? (body.autoAdoptPromptReviews ? 1 : 0) : current.auto_adopt_prompt_reviews,
        dentalfy_base_url: String(body.dentalfyBaseUrl ?? current.dentalfy_base_url),
        dentalfy_author_name: String(body.dentalfyAuthorName ?? current.dentalfy_author_name),
        dentalfy_token_configured: body.dentalfyAutomationToken ? 1 : current.dentalfy_token_configured,
        notifications_config_json: body.notificationsConfig ? JSON.stringify(body.notificationsConfig) : current.notifications_config_json,
      };

      const hasMinWordCountCols = await hasColumn(db, "automation_settings", "min_word_count_standard");
      const nextMinWordsStandard = Math.max(
        250,
        Math.min(
          5000,
          Number(body.minWordCountStandard ?? current.min_word_count_standard ?? DEFAULT_MIN_WORD_COUNT_STANDARD) ||
            DEFAULT_MIN_WORD_COUNT_STANDARD
        )
      );
      const nextMinWordsDeep = Math.max(
        nextMinWordsStandard,
        Math.min(
          8000,
          Number(body.minWordCountDeep ?? current.min_word_count_deep ?? DEFAULT_MIN_WORD_COUNT_DEEP) ||
            DEFAULT_MIN_WORD_COUNT_DEEP
        )
      );

      const nextRunAt = merged.is_enabled
        ? computeNextScheduledRunIso(merged as unknown as ScheduleSettingsRow)
        : null;
      const upcomingRuns = computeUpcomingScheduledRuns(merged as unknown as ScheduleSettingsRow, 5);

      await db
        .prepare(
          `UPDATE automation_settings SET
             is_enabled = ?, is_paused = ?, free_only_mode = ?, allow_paid_fallback = ?,
             monthly_budget_usd = ?, daily_article_limit = ?, weekly_article_limit = ?, monthly_article_limit = ?,
             max_concurrent_jobs = ?, min_hours_between_articles = ?, schedule_mode = ?, daily_count = ?,
             interval_value = ?, interval_unit = ?, weekly_days_json = ?, posting_times_json = ?,
             custom_windows_json = ?, timezone = ?, quiet_hours_start = ?, quiet_hours_end = ?,
             active_days_json = ?, missed_job_policy = ?, next_run_at = ?,
             default_language = ?, default_submission_status = ?, auto_publish_enabled = ?, quality_threshold = ?, quality_weights_json = ?,
             dedupe_reject_threshold = ?, dedupe_new_angle_threshold = ?, dedupe_review_threshold = ?,
             max_topic_regen_attempts = ?, max_revision_attempts = ?, prompt_review_interval_days = ?,
             auto_adopt_prompt_reviews = ?, dentalfy_base_url = ?, dentalfy_author_name = ?,
             dentalfy_token_configured = ?, notifications_config_json = ?, updated_at = datetime('now')
           WHERE id = 'default'`
        )
        .bind(
          merged.is_enabled,
          merged.is_paused,
          merged.free_only_mode,
          merged.allow_paid_fallback,
          merged.monthly_budget_usd,
          merged.daily_article_limit,
          merged.weekly_article_limit,
          merged.monthly_article_limit,
          merged.max_concurrent_jobs,
          merged.min_hours_between_articles,
          merged.schedule_mode,
          merged.daily_count,
          merged.interval_value,
          merged.interval_unit,
          merged.weekly_days_json,
          merged.posting_times_json,
          merged.custom_windows_json,
          merged.timezone,
          merged.quiet_hours_start,
          merged.quiet_hours_end,
          merged.active_days_json,
          merged.missed_job_policy,
          nextRunAt,
          merged.default_language,
          merged.default_submission_status,
          merged.auto_publish_enabled,
          merged.quality_threshold,
          merged.quality_weights_json,
          merged.dedupe_reject_threshold,
          merged.dedupe_new_angle_threshold,
          merged.dedupe_review_threshold,
          merged.max_topic_regen_attempts,
          merged.max_revision_attempts,
          merged.prompt_review_interval_days,
          merged.auto_adopt_prompt_reviews,
          merged.dentalfy_base_url,
          merged.dentalfy_author_name,
          merged.dentalfy_token_configured,
          merged.notifications_config_json
        )
        .run();

      if (hasMinWordCountCols) {
        await db
          .prepare("UPDATE automation_settings SET min_word_count_standard = ?, min_word_count_deep = ? WHERE id = 'default'")
          .bind(nextMinWordsStandard, nextMinWordsDeep)
          .run();
      }

      await auditEvent(env, actorName, "settings_updated", `Schedule: ${merged.schedule_mode} (${tz})`);
      await recordActivityLog(db, {
        severity: "INFO",
        category: "config",
        action: "settings_updated",
        description: `تنظیمات ربات (${merged.schedule_mode} · ${tz} · وضعیت انتشار: ${merged.default_submission_status}) بروزرسانی شد.`,
        status: "success",
      }).catch(() => {});
      return respond({ success: true, nextRunAt, upcomingRuns });
    }

    if (path === "/api/v1/scheduler/pause" && method === "POST") {
      await db.prepare("UPDATE automation_settings SET is_paused = 1, updated_at = datetime('now') WHERE id = 'default'").run();
      await auditEvent(env, actorName, "scheduler_paused", "default");
      return respond({ success: true });
    }
    if (path === "/api/v1/scheduler/resume" && method === "POST") {
      const current = await db.prepare("SELECT * FROM automation_settings WHERE id = 'default'").first<ScheduleSettingsRow>();
      const nextRunAt = current ? computeNextScheduledRunIso({ ...current, is_enabled: 1, is_paused: 0 }) : null;
      await db
        .prepare("UPDATE automation_settings SET is_paused = 0, is_enabled = 1, next_run_at = ?, updated_at = datetime('now') WHERE id = 'default'")
        .bind(nextRunAt)
        .run();
      await auditEvent(env, actorName, "scheduler_resumed", "default");
      return respond({ success: true, nextRunAt });
    }
    if (path === "/api/v1/scheduler/skip-next" && method === "POST") {
      await db.prepare("UPDATE automation_settings SET skip_next_run = 1, updated_at = datetime('now') WHERE id = 'default'").run();
      return respond({ success: true });
    }

    // -----------------------------------------------------------------------
    // 9. JOBS, MANUAL GENERATE NOW & CHECKPOINTS
    // -----------------------------------------------------------------------
    if (path === "/api/v1/jobs" && method === "GET") {
      const hasQueueTbl = await hasTable(db, "job_continuation_queue");
      const [rows, runningStepsRows, submissionStepsRows, queuedContRows] = await Promise.all([
        db.prepare("SELECT * FROM article_jobs ORDER BY created_at DESC LIMIT 100").all<Record<string, any>>(),
        db.prepare("SELECT * FROM job_steps WHERE status = 'running'").all<Record<string, any>>(),
        db
          .prepare("SELECT job_id, output_json FROM job_steps WHERE step_name = 'dentalfy_submission' AND output_json IS NOT NULL")
          .all<{ job_id: string; output_json: string }>(),
        hasQueueTbl
          ? db
              .prepare(
                `SELECT * FROM job_continuation_queue
                 WHERE status IN ('queued', 'dispatched', 'claimed')
                 ORDER BY created_at DESC`
              )
              .all<Record<string, any>>()
          : Promise.resolve({ results: [] as Array<Record<string, any>> }),
      ]);
      const stepsByJob = new Map<string, Array<Record<string, any>>>();
      for (const s of runningStepsRows.results) {
        const list = stepsByJob.get(String(s.job_id)) || [];
        list.push(s);
        stepsByJob.set(String(s.job_id), list);
      }
      const submissionOutByJob = new Map<string, string>();
      for (const s of submissionStepsRows.results) {
        if (s.job_id && s.output_json) {
          submissionOutByJob.set(String(s.job_id), String(s.output_json));
        }
      }
      const contByJob = new Map<string, Record<string, any>>();
      for (const q of queuedContRows.results) {
        if (!contByJob.has(String(q.job_id))) {
          contByJob.set(String(q.job_id), q);
        }
      }
      const now = new Date();
      const enriched = rows.results.map((j) => {
        const jSteps = stepsByJob.get(String(j.id)) || [];
        const stallInfo = isJobStalled(j, jSteps, now);
        const activeStep = jSteps[0] || null;
        const queueEntry = contByJob.get(String(j.id)) || null;
        const leaseExpMs = parseDbUtc(j.lease_expires_at);
        const waitingForContinuation =
          j.status === "queued" &&
          !j.pause_reason &&
          (!j.lease_owner || leaseExpMs === null || leaseExpMs <= now.getTime());

        let coverImage = "";
        let inlineImagesCount = typeof j.inline_images_count === "number" ? Number(j.inline_images_count) : 0;
        try {
          if (j.article_payload_json) {
            const p = JSON.parse(String(j.article_payload_json));
            if (typeof p?.coverImage === "string") coverImage = p.coverImage.trim();
            if (j.inline_images_count === undefined && Array.isArray(p?.content)) {
              inlineImagesCount = p.content.filter((b: any) => b?.type === "image").length;
            }
          }
        } catch {
          // ignore
        }
        let imageWorkflow: Record<string, any> | null = null;
        const subJson = submissionOutByJob.get(String(j.id));
        if (subJson) {
          try {
            const parsedSub = JSON.parse(subJson);
            if (parsedSub?.imageWorkflow && typeof parsedSub.imageWorkflow === "object") {
              imageWorkflow = parsedSub.imageWorkflow;
            }
          } catch {
            // ignore
          }
        }
        let imageDiagnostics: any[] | null = null;
        try {
          if (j.image_diagnostics_json) {
            const parsed = JSON.parse(String(j.image_diagnostics_json));
            if (Array.isArray(parsed)) imageDiagnostics = parsed;
          }
        } catch {
          // ignore
        }
        if (!imageDiagnostics && Array.isArray(imageWorkflow?.providerDiagnostics)) {
          imageDiagnostics = imageWorkflow.providerDiagnostics;
        }
        let mediaPreflight: Record<string, any> | null = null;
        try {
          if (j.media_preflight_json) {
            mediaPreflight = JSON.parse(String(j.media_preflight_json));
          }
        } catch {
          // ignore
        }
        if (!mediaPreflight && imageWorkflow?.preflight && typeof imageWorkflow.preflight === "object") {
          mediaPreflight = imageWorkflow.preflight;
        }
        let sectionWordCounts: any[] | null = null;
        try {
          if (j.section_word_counts_json) {
            const parsed = JSON.parse(String(j.section_word_counts_json));
            if (Array.isArray(parsed)) sectionWordCounts = parsed;
          }
        } catch {
          // ignore
        }
        const imageStatus = coverImage
          ? "uploaded"
          : String(imageWorkflow?.status || (j.enable_images ? "missing" : "disabled"));
        const imageError = !coverImage && imageWorkflow?.errorMessage ? String(imageWorkflow.errorMessage) : null;

        let listEffectiveConfig: Record<string, any> | null = null;
        try {
          if (j.effective_config_json) listEffectiveConfig = JSON.parse(String(j.effective_config_json));
        } catch {
          // ignore
        }
        let listTerminologyFlags: any[] | null = null;
        try {
          if (j.terminology_flags_json) {
            const parsed = JSON.parse(String(j.terminology_flags_json));
            if (Array.isArray(parsed)) listTerminologyFlags = parsed;
          }
        } catch {
          // ignore
        }

        return {
          ...j,
          coverImage,
          hasCoverImage: Boolean(coverImage),
          imageStatus,
          imageError,
          imageWorkflow,
          imageDiagnostics,
          mediaPreflight,
          sectionWordCounts,
          inlineImagesCount,
          effectiveConfig: listEffectiveConfig,
          terminologyFlags: listTerminologyFlags,
          isIndependentReview:
            j.is_independent_review === 1 ? true : j.is_independent_review === 0 ? false : null,
          expansionRetryCount: Number(j.expansion_retry_count || 0),
          isStalled: stallInfo.stalled,
          stalledReason: stallInfo.reason,
          stalledStepKey: stallInfo.stalledStepKey,
          waitingForContinuation,
          continuationEntry: queueEntry,
          activeStep: activeStep
            ? {
                step_name: activeStep.step_name,
                execution_type: activeStep.execution_type || STEP_METADATA[String(activeStep.step_name)]?.executionType || "ai_model",
                execution_state: activeStep.execution_state || activeStep.status,
                provider_id: activeStep.provider_id || null,
                model_id: activeStep.model_id || null,
                last_heartbeat_at: activeStep.last_heartbeat_at || null,
                attempt_number: activeStep.attempt_number || 0,
              }
            : null,
        };
      });
      return respond({ success: true, jobs: enriched });
    }

    if (path === "/api/v1/jobs/recover-stalled" && method === "POST") {
      const dispatchContinuation = buildContinuationDispatcher();
      const stalledRes = await detectAndRecoverStalledJobs(env, {
        staleThresholdMs: body.staleThresholdMs ? Number(body.staleThresholdMs) : undefined,
        autoResume: body.autoResume !== false,
        adapterFactory: options?.adapterFactory,
        dispatchContinuation,
      });
      const queuedRes = await processQueuedJobs(env, {
        limit: 3,
        maxInvocationDurationMs: 24_000,
        adapterFactory: options?.adapterFactory,
        dispatchContinuation,
      });
      return respond({
        success: true,
        stalled: stalledRes,
        queued: queuedRes,
      });
    }

    const jobDetailMatch = /^\/api\/v1\/jobs\/([^/]+)$/.exec(path);
    if (jobDetailMatch && method === "GET") {
      const id = jobDetailMatch[1];
      const [hasOrch, hasFailHist, hasQueueTbl, hasSubAttemptsTbl] = await Promise.all([
        hasTable(db, "job_orchestration_state"),
        hasTable(db, "model_failure_history"),
        hasTable(db, "job_continuation_queue"),
        hasTable(db, "submission_attempts"),
      ]);
      const [job, steps, logs, qualityReport, orchestrationState, failureHistory, continuationQueue, submissionAttempts, activePromptRow] = await Promise.all([
        db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(id).first<Record<string, any>>(),
        db.prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC").bind(id).all<Record<string, any>>(),
        db.prepare("SELECT * FROM job_logs WHERE job_id = ? ORDER BY created_at DESC LIMIT 100").bind(id).all(),
        db.prepare("SELECT * FROM quality_reports WHERE job_id = ? ORDER BY created_at DESC LIMIT 1").bind(id).first(),
        hasOrch
          ? db.prepare("SELECT * FROM job_orchestration_state WHERE job_id = ?").bind(id).first()
          : Promise.resolve(null),
        hasFailHist
          ? db.prepare("SELECT * FROM model_failure_history WHERE job_id = ? ORDER BY created_at DESC LIMIT 50").bind(id).all()
          : Promise.resolve({ results: [] }),
        hasQueueTbl
          ? db.prepare("SELECT * FROM job_continuation_queue WHERE job_id = ? ORDER BY created_at DESC LIMIT 15").bind(id).all()
          : Promise.resolve({ results: [] }),
        hasSubAttemptsTbl
          ? db.prepare("SELECT * FROM submission_attempts WHERE job_id = ? ORDER BY attempt_number DESC, attempted_at DESC LIMIT 20").bind(id).all()
          : Promise.resolve({ results: [] }),
        db
          .prepare("SELECT id, version_number, change_summary, approved_at FROM prompt_versions WHERE is_active = 1 LIMIT 1")
          .first<{ id: string; version_number: number; change_summary: string | null; approved_at: string | null }>()
          .catch(() => null),
      ]);
      if (!job) return respond({ success: false, error: "Job not found" }, 404);
      const now = new Date();
      const stallInfo = isJobStalled(job, steps.results, now);
      const enrichedSteps = steps.results.map((s) => {
        const meta = STEP_METADATA[String(s.step_name)];
        const resolvedExecType =
          s.execution_type && s.execution_type !== "pending"
            ? s.execution_type
            : meta?.executionType || "ai_model";
        const resolvedExecState =
          s.execution_state && s.execution_state !== "waiting"
            ? s.execution_state
            : s.status === "completed"
            ? "completed"
            : s.status === "running"
            ? "running"
            : s.status === "failed"
            ? "recoverable_failure"
            : "waiting";
        const stepStalled = s.status === "running" && stallInfo.stalled && stallInfo.stalledStepKey === s.step_name;
        return {
          ...s,
          execution_type: resolvedExecType,
          execution_state: resolvedExecState,
          isStalled: stepStalled,
        };
      });
      const submissionStepRow = steps.results.find((s) => s.step_name === "dentalfy_submission");
      let imageWorkflow: Record<string, any> | null = null;
      if (submissionStepRow?.output_json) {
        try {
          const parsedStepOut = JSON.parse(String(submissionStepRow.output_json));
          if (parsedStepOut?.imageWorkflow && typeof parsedStepOut.imageWorkflow === "object") {
            imageWorkflow = parsedStepOut.imageWorkflow;
          }
        } catch {
          // ignore malformed step output
        }
      }
      let payloadCoverImage = "";
      let detailInlineImagesCount = typeof job.inline_images_count === "number" ? Number(job.inline_images_count) : 0;
      if (job.article_payload_json) {
        try {
          const parsedPayload = JSON.parse(String(job.article_payload_json));
          if (job.inline_images_count === undefined && Array.isArray(parsedPayload?.content)) {
            detailInlineImagesCount = parsedPayload.content.filter((b: any) => b?.type === "image").length;
          }
          if (typeof parsedPayload?.coverImage === "string" && parsedPayload.coverImage.trim()) {
            payloadCoverImage = parsedPayload.coverImage.trim();
            if (!imageWorkflow) {
              imageWorkflow = {
                status: "uploaded",
                enabled: Boolean(job.enable_images),
                dentalfyUrl: payloadCoverImage,
                altText: parsedPayload.coverImageAlt || job.title || "",
              };
            }
          }
        } catch {
          // ignore
        }
      }
      let detailImageDiagnostics: any[] | null = null;
      try {
        if (job.image_diagnostics_json) {
          const parsed = JSON.parse(String(job.image_diagnostics_json));
          if (Array.isArray(parsed)) detailImageDiagnostics = parsed;
        }
      } catch {
        // ignore
      }
      if (!detailImageDiagnostics && Array.isArray(imageWorkflow?.providerDiagnostics)) {
        detailImageDiagnostics = imageWorkflow.providerDiagnostics;
      }
      let detailMediaPreflight: Record<string, any> | null = null;
      try {
        if (job.media_preflight_json) {
          detailMediaPreflight = JSON.parse(String(job.media_preflight_json));
        }
      } catch {
        // ignore
      }
      if (!detailMediaPreflight && imageWorkflow?.preflight && typeof imageWorkflow.preflight === "object") {
        detailMediaPreflight = imageWorkflow.preflight;
      }
      let detailSectionWordCounts: any[] | null = null;
      try {
        if (job.section_word_counts_json) {
          const parsed = JSON.parse(String(job.section_word_counts_json));
          if (Array.isArray(parsed)) detailSectionWordCounts = parsed;
        }
      } catch {
        // ignore
      }
      const detailImageStatus = payloadCoverImage
        ? "uploaded"
        : String(imageWorkflow?.status || (job.enable_images ? "missing" : "disabled"));

      const safeParseJson = <T,>(raw: unknown): T | null => {
        if (!raw) return null;
        try {
          return JSON.parse(String(raw)) as T;
        } catch {
          return null;
        }
      };
      const effectiveConfig = safeParseJson<Record<string, any>>(job.effective_config_json);
      const terminologyFlags = safeParseJson<any[]>(job.terminology_flags_json);
      const modelDecisions = safeParseJson<any[]>(job.model_decisions_json);
      const aiCallEvents = safeParseJson<any[]>(job.ai_call_events_json);
      const topicCandidates = safeParseJson<any[]>(job.topic_candidates_json);
      const outlineValidation = safeParseJson<Record<string, any>>(job.outline_validation_json);
      const inlineImagesPlan = safeParseJson<any[]>(job.inline_images_plan_json);

      return respond({
        success: true,
        job: {
          ...job,
          coverImage: payloadCoverImage,
          hasCoverImage: Boolean(payloadCoverImage),
          imageStatus: detailImageStatus,
          imageError: !payloadCoverImage && imageWorkflow?.errorMessage ? String(imageWorkflow.errorMessage) : null,
          imageWorkflow,
          imageDiagnostics: detailImageDiagnostics,
          mediaPreflight: detailMediaPreflight,
          sectionWordCounts: detailSectionWordCounts,
          inlineImagesCount: detailInlineImagesCount,
          effectiveConfig,
          isIndependentReview:
            job.is_independent_review === 1 ? true : job.is_independent_review === 0 ? false : null,
          terminologyFlags: Array.isArray(terminologyFlags) ? terminologyFlags : null,
          modelDecisions: Array.isArray(modelDecisions) ? modelDecisions : null,
          aiCallEvents: Array.isArray(aiCallEvents) ? aiCallEvents : null,
          topicCandidates: Array.isArray(topicCandidates) ? topicCandidates : null,
          outlineValidation,
          inlineImagesPlan: Array.isArray(inlineImagesPlan) ? inlineImagesPlan : null,
          expansionRetryCount: Number(job.expansion_retry_count || 0),
          activePromptVersion: activePromptRow
            ? {
                id: activePromptRow.id,
                versionNumber: Number(activePromptRow.version_number),
                changeSummary: activePromptRow.change_summary || null,
                approvedAt: activePromptRow.approved_at || null,
              }
            : null,
          isStalled: stallInfo.stalled,
          stalledReason: stallInfo.reason,
          stalledStepKey: stallInfo.stalledStepKey,
          waitingForContinuation:
            job.status === "queued" &&
            !job.pause_reason &&
            (!job.lease_owner || (parseDbUtc(job.lease_expires_at) ?? 0) <= now.getTime()),
        },
        steps: enrichedSteps,
        logs: logs.results,
        qualityReport,
        orchestrationState,
        failureHistory: failureHistory.results,
        continuationQueue: continuationQueue.results,
        submissionAttempts: submissionAttempts.results,
      });
    }

    const verifyJobMatch = /^\/api\/v1\/jobs\/([^/]+)\/verify-submission$/.exec(path);
    if (verifyJobMatch && method === "POST") {
      const id = verifyJobMatch[1];
      const result = await verifyOrRecoverJobSubmission(env, id);
      return respond({ success: result.ok, ...result }, result.statusCode || 200);
    }

    const retryImageMatch = /^\/api\/v1\/jobs\/([^/]+)\/retry-image$/.exec(path);
    if (retryImageMatch && method === "POST") {
      const id = retryImageMatch[1];
      const result = await retryFeaturedImageForJob(env, id, {
        forceNew: Boolean(body?.forceNew),
        externalImageFetch: options?.externalImageFetch,
      });
      if (result.ok) {
        await auditEvent(
          env,
          actorName,
          "job_image_retried",
          id,
          result.remotePostUpdated ? `Updated Dentalfy post ${result.postId}` : "Updated pending job image"
        );
      }
      return respond({ success: result.ok, ...result }, result.statusCode || (result.ok ? 200 : 500));
    }

    if (path === "/api/v1/jobs/generate" && method === "POST") {
      const genDefaultsKvManual = await db
        .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'generation_defaults'")
        .first<{ value_json: string }>()
        .catch(() => null);
      let manualDefaults: {
        defaultDepth?: string;
        defaultWordCount?: number;
        defaultFormat?: string;
        defaultAudience?: string;
        enableImages?: boolean;
      } = {};
      if (genDefaultsKvManual?.value_json) {
        try {
          manualDefaults = JSON.parse(genDefaultsKvManual.value_json);
        } catch {
          // ignore malformed kv
        }
      }
      const requestedStatus =
        body.requestedSubmissionStatus === "draft"
          ? "draft"
          : body.requestedSubmissionStatus === "published"
          ? "published"
          : "pending";
      const resolvedDepth = body.contentDepth || manualDefaults.defaultDepth || "deep";
      const resolvedTargetWordCount = body.targetWordCount
        ? Number(body.targetWordCount)
        : manualDefaults.defaultWordCount && Number(manualDefaults.defaultWordCount) > 0
        ? Number(manualDefaults.defaultWordCount)
        : undefined;
      const resolvedEnableImages =
        typeof body.enableImages === "boolean"
          ? body.enableImages
          : manualDefaults.enableImages !== false;
      const jobId = await createArticleJob(db, {
        triggerType: "manual",
        categoryId: body.categoryId,
        categoryName: body.categoryName,
        requestedTopic: body.requestedTopic,
        articleFormat: body.articleFormat || manualDefaults.defaultFormat || "comprehensive_guide",
        contentDepth: resolvedDepth,
        targetWordCount: resolvedTargetWordCount,
        targetAudience: body.targetAudience || manualDefaults.defaultAudience,
        additionalInstructions: body.additionalInstructions,
        enableImages: resolvedEnableImages,
        requestedSubmissionStatus: requestedStatus,
      });

      const dispatchContinuation = buildContinuationDispatcher();

      if (body.waitForCompletion) {
        const result = await runArticleJobPipeline({
          env,
          jobId,
          adapterFactory: options?.adapterFactory,
          researchProviderOverride: options?.researchProviderOverride,
          triggerSource: "manual_sync",
        });
        return respond({ success: true, jobId, result }, 201);
      }

      if (env.ARTICLE_QUEUE) {
        await env.ARTICLE_QUEUE.send({ jobId });
        return respond({ success: true, jobId, status: "queued", dispatchedVia: "queue" }, 202);
      }

      const canSelfDispatchContinuation = await canUseSelfContinuation();
      const runPromise = runArticleJobPipeline({
        env,
        jobId,
        adapterFactory: options?.adapterFactory,
        researchProviderOverride: options?.researchProviderOverride,
        maxStepsPerInvocation: options?.waitUntil && canSelfDispatchContinuation ? 2 : undefined,
        maxInvocationDurationMs: options?.waitUntil ? 22_000 : undefined,
        triggerSource: "manual_generate",
        dispatchContinuation: canSelfDispatchContinuation ? dispatchContinuation : undefined,
      });
      const loggedGeneratePromise = runPromise.catch(async (err) => {
        const errMsg = redactSensitiveString(String((err as any)?.message || err));
        console.error(JSON.stringify({ event: "MANUAL_GENERATE_PIPELINE_ERROR", jobId, error: errMsg }));
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "generation",
          action: "manual_generate_pipeline_error",
          description: `خطا در اجرای کار تولید مقاله ${jobId}: ${errMsg.slice(0, 260)}`,
          status: "failed",
          jobId,
          errorCode: "MANUAL_GENERATE_PIPELINE_ERROR",
        }).catch(() => {});
      });
      if (options?.waitUntil) {
        options.waitUntil(loggedGeneratePromise);
      } else {
        void loggedGeneratePromise;
      }

      return respond({ success: true, jobId, status: "queued", dispatchedVia: "background" }, 202);
    }

    if (path === "/api/v1/jobs/purge-old" && method === "POST") {
      const jobRows = await db
        .prepare(
          `SELECT id FROM article_jobs WHERE status IN ('completed', 'submitted', 'cancelled', 'failed', 'failed_quality_threshold', 'submission_failed', 'submission_verification_failed')`
        )
        .all<{ id: string }>();

      const jobIds = (jobRows.results || []).map((r) => r.id);
      let deletedCount = 0;

      if (jobIds.length > 0) {
        for (const jid of jobIds) {
          await db.prepare("DELETE FROM job_steps WHERE job_id = ?").bind(jid).run().catch(() => {});
          await db.prepare("DELETE FROM job_logs WHERE job_id = ?").bind(jid).run().catch(() => {});
          await db.prepare("DELETE FROM job_orchestration_state WHERE job_id = ?").bind(jid).run().catch(() => {});
          await db.prepare("DELETE FROM model_failure_history WHERE job_id = ?").bind(jid).run().catch(() => {});
          await db.prepare("DELETE FROM job_continuation_queue WHERE job_id = ?").bind(jid).run().catch(() => {});
          await db.prepare("DELETE FROM submission_attempts WHERE job_id = ?").bind(jid).run().catch(() => {});
          await db.prepare("DELETE FROM quality_reports WHERE job_id = ?").bind(jid).run().catch(() => {});
          await db.prepare("DELETE FROM article_jobs WHERE id = ?").bind(jid).run().catch(() => {});
          deletedCount++;
        }
      }

      const hasQ = await hasTable(db, "job_continuation_queue");
      if (hasQ) {
        await db
          .prepare("DELETE FROM job_continuation_queue WHERE status IN ('completed', 'cancelled', 'failed', 'dispatched')")
          .run()
          .catch(() => {});
      }

      await auditEvent(env, actorName, "jobs_purged", "article_jobs", `Purged ${deletedCount} old/finished jobs and queues`);
      return respond({ success: true, purgedCount: deletedCount });
    }

    const jobActionMatch = /^\/api\/v1\/jobs\/([^/]+)\/(pause|resume|retry|cancel)$/.exec(path);
    if (jobActionMatch && method === "POST") {
      const [, id, action] = jobActionMatch;
      const job = await db.prepare("SELECT status FROM article_jobs WHERE id = ?").bind(id).first<{ status: string }>();
      if (!job) return respond({ success: false, error: "Job not found" }, 404);

      // Do not mutate completed/submitted jobs into fake states
      if (["completed", "submitted"].includes(job.status)) {
        return respond({ success: false, error: "Completed or submitted jobs cannot be altered" }, 409);
      }

      if (action === "pause") {
        const [hasPauseReasonCol, hasExecCol] = await Promise.all([
          hasColumn(db, "article_jobs", "pause_reason"),
          hasColumn(db, "article_jobs", "execution_id"),
        ]);
        const extraCols = `${hasPauseReasonCol ? "pause_reason = 'manual', " : ""}${hasExecCol ? "execution_id = NULL, worker_id = NULL, " : ""}`;
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'paused', ${extraCols}lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(id)
          .run();
        await cancelJobContinuations(db, id, "manual_pause");
        await recordActivityLog(db, {
          severity: "INFO",
          category: "scheduler",
          action: "job_paused",
          description: `کار ${id} توسط مدیر متوقف شد.`,
          status: "info",
          jobId: id,
        }).catch(() => {});
        return respond({ success: true, status: "paused", pauseReason: "manual" });
      }
      if (action === "cancel") {
        const hasExecCol = await hasColumn(db, "article_jobs", "execution_id");
        const extraCols = hasExecCol ? "execution_id = NULL, worker_id = NULL, " : "";
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, ${extraCols}updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(id)
          .run();
        await cancelJobContinuations(db, id, "manual_cancel");
        await recordActivityLog(db, {
          severity: "WARNING",
          category: "scheduler",
          action: "job_cancelled",
          description: `کار ${id} توسط مدیر لغو شد.`,
          status: "warning",
          jobId: id,
        }).catch(() => {});
        return respond({ success: true, status: "cancelled" });
      }

      // Resume or Retry safely prepares any stalled steps while preserving completed checkpoints
      const prep = await prepareJobForCheckpointRetry(db, id, {
        force: Boolean(body.force),
        triggerSource: action === "retry" ? "manual_retry" : "manual_resume",
      });
      if (prep.ok === false) {
        return respond({ success: false, error: prep.error }, prep.statusCode);
      }

      await recordActivityLog(db, {
        severity: "INFO",
        category: "retry",
        action: action === "retry" ? "job_retried" : "job_resumed",
        description: `کار ${id} برای اجرای مجدد از آخرین Checkpoint در صف قرار گرفت (${prep.recoveredStepsCount} مرحله بازیابی شد).`,
        status: "info",
        jobId: id,
      }).catch(() => {});

      const dispatchContinuation = buildContinuationDispatcher();

      if (body.waitForCompletion) {
        const result = await runArticleJobPipeline({
          env,
          jobId: id,
          adapterFactory: options?.adapterFactory,
          researchProviderOverride: options?.researchProviderOverride,
          triggerSource: action === "retry" ? "manual_retry" : "manual_resume",
        });
        return respond({ success: true, jobId: id, result });
      }

      if (env.ARTICLE_QUEUE) {
        await env.ARTICLE_QUEUE.send({ jobId: id, checkpointRetry: true, queueId: prep.queueId });
        return respond({ success: true, jobId: id, status: "queued", dispatchedVia: "queue" });
      }

      const canSelfDispatchContinuation = await canUseSelfContinuation();
      const runPromise = runArticleJobPipeline({
        env,
        jobId: id,
        adapterFactory: options?.adapterFactory,
        researchProviderOverride: options?.researchProviderOverride,
        maxStepsPerInvocation: options?.waitUntil && canSelfDispatchContinuation ? 2 : undefined,
        maxInvocationDurationMs: options?.waitUntil ? 22_000 : undefined,
        triggerSource: action === "retry" ? "manual_retry" : "manual_resume",
        queueRecordId: prep.queueId,
        dispatchContinuation: canSelfDispatchContinuation ? dispatchContinuation : undefined,
      });
      const loggedRunPromise = runPromise.catch(async (err) => {
        const errMsg = redactSensitiveString(String((err as any)?.message || err));
        console.error(JSON.stringify({ event: "MANUAL_RETRY_PIPELINE_ERROR", jobId: id, error: errMsg }));
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "generation",
          action: "manual_retry_pipeline_error",
          description: `خطا در اجرای مجدد کار ${id}: ${errMsg.slice(0, 260)}`,
          status: "failed",
          jobId: id,
          errorCode: "MANUAL_RETRY_PIPELINE_ERROR",
        }).catch(() => {});
      });
      if (options?.waitUntil) options.waitUntil(loggedRunPromise);
      else void loggedRunPromise;
      return respond({ success: true, jobId: id, status: "queued", dispatchedVia: "background" });
    }

    const retryExpansionMatch = /^\/api\/v1\/jobs\/([^/]+)\/retry-expansion$/.exec(path);
    if (retryExpansionMatch && method === "POST") {
      const id = retryExpansionMatch[1];
      const prep = await prepareJobForExpansionRetry(db, id);
      if (prep.ok === false) {
        return respond({ success: false, error: prep.error }, prep.statusCode);
      }

      await recordActivityLog(db, {
        severity: "INFO",
        category: "retry",
        action: "job_expansion_retry",
        description: `کار ${id} برای تلاش مجدد با بسط محتوا و بخش‌های ذخیره (#${prep.expansionRetryCount}) در صف قرار گرفت.`,
        status: "info",
        jobId: id,
      }).catch(() => {});

      const dispatchContinuation = buildContinuationDispatcher();

      if (body.waitForCompletion) {
        const result = await runArticleJobPipeline({
          env,
          jobId: id,
          adapterFactory: options?.adapterFactory,
          researchProviderOverride: options?.researchProviderOverride,
          triggerSource: "manual_expansion_retry",
        });
        return respond({
          success: true,
          jobId: id,
          expansionRetryCount: prep.expansionRetryCount,
          queueId: prep.queueId,
          result,
        });
      }

      if (env.ARTICLE_QUEUE) {
        await env.ARTICLE_QUEUE.send({ jobId: id, checkpointRetry: true, queueId: prep.queueId });
        return respond({
          success: true,
          jobId: id,
          expansionRetryCount: prep.expansionRetryCount,
          queueId: prep.queueId,
          status: "queued",
          dispatchedVia: "queue",
        });
      }

      const canSelfDispatchContinuation = await canUseSelfContinuation();
      const runPromise = runArticleJobPipeline({
        env,
        jobId: id,
        adapterFactory: options?.adapterFactory,
        researchProviderOverride: options?.researchProviderOverride,
        maxStepsPerInvocation: options?.waitUntil && canSelfDispatchContinuation ? 2 : undefined,
        maxInvocationDurationMs: options?.waitUntil ? 22_000 : undefined,
        triggerSource: "manual_expansion_retry",
        queueRecordId: prep.queueId,
        dispatchContinuation: canSelfDispatchContinuation ? dispatchContinuation : undefined,
      });
      const loggedExpansionPromise = runPromise.catch(async (err) => {
        const errMsg = redactSensitiveString(String((err as any)?.message || err));
        console.error(JSON.stringify({ event: "EXPANSION_RETRY_PIPELINE_ERROR", jobId: id, error: errMsg }));
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "generation",
          action: "expansion_retry_pipeline_error",
          description: `خطا در اجرای مجدد بسط محتوای کار ${id}: ${errMsg.slice(0, 260)}`,
          status: "failed",
          jobId: id,
          errorCode: "EXPANSION_RETRY_PIPELINE_ERROR",
        }).catch(() => {});
      });
      if (options?.waitUntil) options.waitUntil(loggedExpansionPromise);
      else void loggedExpansionPromise;
      return respond({
        success: true,
        jobId: id,
        expansionRetryCount: prep.expansionRetryCount,
        queueId: prep.queueId,
        status: "queued",
        dispatchedVia: "background",
      });
    }

    // -----------------------------------------------------------------------
    // 10. ARTICLES, QUALITY REPORTS, DUPLICATES, USAGE & LOGS
    // -----------------------------------------------------------------------
    if (path === "/api/v1/articles" && method === "GET") {
      const [hasEvidenceCols, hasPhase3Cols] = await Promise.all([
        hasColumn(db, "article_jobs", "submission_verification_status"),
        hasColumn(db, "article_jobs", "image_diagnostics_json"),
      ]);
      const evidenceSelect = hasEvidenceCols
        ? `, j.submission_verification_status as submissionVerificationStatus,
           j.submission_endpoint as submissionEndpoint,
           j.submission_http_status as submissionHttpStatus,
           j.remote_post_status as remotePostStatus,
           j.submission_verified_at as submissionVerifiedAt`
        : "";
      const phase3Select = hasPhase3Cols
        ? `, j.word_count as wordCount,
           j.image_diagnostics_json as imageDiagnosticsJson,
           j.media_preflight_json as mediaPreflightJson,
           j.section_word_counts_json as sectionWordCountsJson,
           j.inline_images_count as inlineImagesCount`
        : "";
      const [rows, submissionStepsRows] = await Promise.all([
        db
          .prepare(
            `SELECT j.id, j.title, j.slug, j.category_name as categoryName, j.status,
                    j.requested_submission_status as submissionStatus, j.quality_score as qualityScore,
                    j.duplicate_score as duplicateScore, j.models_used_json as modelsUsedJson,
                    j.references_json as referencesJson, j.dentalfy_post_id as dentalfyPostId,
                    j.dentalfy_post_url as dentalfyPostUrl, j.article_payload_json as articlePayloadJson,
                    j.enable_images as enableImages,
                    j.created_at as createdAt, j.completed_at as completedAt${evidenceSelect}${phase3Select}
             FROM article_jobs j
             WHERE j.status IN ('completed', 'submitted')
               AND j.dentalfy_post_id IS NOT NULL
             ORDER BY j.created_at DESC LIMIT 100`
          )
          .all<Record<string, any>>(),
        db
          .prepare("SELECT job_id, output_json FROM job_steps WHERE step_name = 'dentalfy_submission' AND output_json IS NOT NULL")
          .all<{ job_id: string; output_json: string }>(),
      ]);

      const stepMap = new Map<string, Record<string, any>>();
      for (const s of submissionStepsRows.results || []) {
        if (!s.job_id || !s.output_json) continue;
        try {
          const parsed = JSON.parse(String(s.output_json));
          if (parsed?.imageWorkflow && typeof parsed.imageWorkflow === "object") {
            stepMap.set(String(s.job_id), parsed.imageWorkflow);
          }
        } catch {
          // ignore
        }
      }

      const articles = (rows.results || []).map((art) => {
        let coverImage = "";
        let inlineImagesCount = typeof art.inlineImagesCount === "number" ? Number(art.inlineImagesCount) : 0;
        try {
          if (art.articlePayloadJson) {
            const p = JSON.parse(String(art.articlePayloadJson));
            if (typeof p?.coverImage === "string") coverImage = p.coverImage.trim();
            if (art.inlineImagesCount === undefined && Array.isArray(p?.content)) {
              inlineImagesCount = p.content.filter((b: any) => b?.type === "image").length;
            }
          }
        } catch {
          // ignore
        }
        const iw = stepMap.get(String(art.id)) || null;
        let imageDiagnostics: any[] | null = null;
        try {
          if (art.imageDiagnosticsJson) {
            const parsed = JSON.parse(String(art.imageDiagnosticsJson));
            if (Array.isArray(parsed)) imageDiagnostics = parsed;
          }
        } catch {
          // ignore
        }
        if (!imageDiagnostics && Array.isArray(iw?.providerDiagnostics)) {
          imageDiagnostics = iw.providerDiagnostics;
        }
        let mediaPreflight: Record<string, any> | null = null;
        try {
          if (art.mediaPreflightJson) mediaPreflight = JSON.parse(String(art.mediaPreflightJson));
        } catch {
          // ignore
        }
        if (!mediaPreflight && iw?.preflight && typeof iw.preflight === "object") {
          mediaPreflight = iw.preflight;
        }
        let sectionWordCounts: any[] | null = null;
        try {
          if (art.sectionWordCountsJson) {
            const parsed = JSON.parse(String(art.sectionWordCountsJson));
            if (Array.isArray(parsed)) sectionWordCounts = parsed;
          }
        } catch {
          // ignore
        }
        const imageStatus = coverImage
          ? "uploaded"
          : String(iw?.status || (art.enableImages ? "missing" : "disabled"));
        const imageError = !coverImage && iw?.errorMessage ? String(iw.errorMessage) : null;
        return {
          ...art,
          coverImage,
          hasCoverImage: Boolean(coverImage),
          imageStatus,
          imageError,
          imageWorkflow: iw,
          imageDiagnostics,
          mediaPreflight,
          sectionWordCounts,
          inlineImagesCount,
        };
      });

      return respond({ success: true, articles });
    }

    if (path === "/api/v1/quality-reports" && method === "GET") {
      const rows = await db
        .prepare(
          `SELECT qr.*, j.title as jobTitle, j.category_name as categoryName
           FROM quality_reports qr
           JOIN article_jobs j ON j.id = qr.job_id
           ORDER BY qr.created_at DESC LIMIT 100`
        )
        .all();
      return respond({ success: true, reports: rows.results });
    }

    if (path === "/api/v1/duplicates/index" && method === "GET") {
      const rows = await db.prepare("SELECT * FROM article_index ORDER BY synced_at DESC LIMIT 200").all();
      return respond({ success: true, articles: rows.results });
    }

    if (path === "/api/v1/duplicates/check" && method === "POST") {
      const title = String(body.title || "").trim();
      if (!title) return respond({ success: false, error: "Title is required" }, 400);
      const settings = await db.prepare("SELECT * FROM automation_settings WHERE id = 'default'").first<Record<string, any>>();
      const result = await evaluateDuplicateContent(
        db,
        {
          title,
          summary: String(body.summary || ""),
          keywords: Array.isArray(body.keywords) ? body.keywords : [],
          angle: String(body.angle || ""),
        },
        {
          veryHighReject: Number(settings?.dedupe_reject_threshold || 0.82),
          highNewAngle: Number(settings?.dedupe_new_angle_threshold || 0.68),
          moderateReview: Number(settings?.dedupe_review_threshold || 0.52),
        }
      );
      return respond({ success: true, result });
    }

    if (path === "/api/v1/usage" && method === "GET") {
      const [byProvider, byModel, dailyTrend, totals] = await Promise.all([
        db
          .prepare(
            `SELECT u.provider_id as providerId, COALESCE(p.name, u.provider_id) as providerName,
                    COUNT(*) as requests, SUM(u.total_tokens) as totalTokens,
                    SUM(u.estimated_cost_usd) as estimatedCostUsd,
                    MAX(u.is_cost_estimated) as isCostEstimated
             FROM model_usage u
             LEFT JOIN providers p ON p.id = u.provider_id
             GROUP BY u.provider_id`
          )
          .all(),
        db
          .prepare(
            `SELECT u.model_id as modelId, u.provider_id as providerId,
                    COUNT(*) as requests, SUM(u.total_tokens) as totalTokens,
                    AVG(u.latency_ms) as avgLatencyMs, SUM(u.estimated_cost_usd) as estimatedCostUsd
             FROM model_usage u
             GROUP BY u.provider_id, u.model_id`
          )
          .all(),
        db
          .prepare(
            `SELECT substr(created_at, 1, 10) as day, COUNT(*) as requests, SUM(total_tokens) as tokens
             FROM model_usage
             WHERE created_at >= datetime('now', '-30 days')
             GROUP BY substr(created_at, 1, 10)
             ORDER BY day ASC`
          )
          .all(),
        db
          .prepare(
            `SELECT COUNT(*) as totalRequests, COALESCE(SUM(total_tokens), 0) as totalTokens,
                    COALESCE(SUM(estimated_cost_usd), 0) as estimatedCostUsd,
                    (SELECT COUNT(*) FROM quota_events) as totalFailovers
             FROM model_usage`
          )
          .first(),
      ]);

      return respond({
        success: true,
        usage: {
          byProvider: byProvider.results,
          byModel: byModel.results,
          dailyTrend: dailyTrend.results,
          totals,
        },
      });
    }

    if (path === "/api/v1/logs" && method === "GET") {
      const level = url.searchParams.get("level");
      const category = url.searchParams.get("category");
      const jobId = url.searchParams.get("jobId");

      const conditions: string[] = [];
      const bindings: unknown[] = [];
      if (level) {
        conditions.push("level = ?");
        bindings.push(level);
      }
      if (category) {
        conditions.push("category = ?");
        bindings.push(category);
      }
      if (jobId) {
        conditions.push("job_id = ?");
        bindings.push(jobId);
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const rows = await db
        .prepare(`SELECT * FROM job_logs ${where} ORDER BY created_at DESC LIMIT 200`)
        .bind(...bindings)
        .all();

      const auditRows = await db.prepare("SELECT * FROM audit_events ORDER BY created_at DESC LIMIT 100").all();
      return respond({ success: true, logs: rows.results, auditEvents: auditRows.results });
    }

    if (path === "/api/v1/notifications" && method === "GET") {
      const rows = await db.prepare("SELECT * FROM notification_events ORDER BY created_at DESC LIMIT 50").all();
      return respond({ success: true, notifications: rows.results });
    }

    if (path === "/api/v1/notifications/read-all" && method === "POST") {
      await db.prepare("UPDATE notification_events SET is_read = 1").run();
      return respond({ success: true });
    }

    // -----------------------------------------------------------------------
    // 11. STANDALONE CRON TICK, DENTALFY VERIFICATION & LIVE RESEARCH
    // -----------------------------------------------------------------------
    if (path === "/api/v1/cron/tick" && method === "POST") {
      const dispatchContinuation = buildContinuationDispatcher();
      const result = await runScheduledCronTick(env, new Date(), { dispatchContinuation });
      await auditEvent(env, actorName, "manual_cron_tick", result.jobId || "none", result.reason);
      return respond({ success: true, ...result });
    }

    if (path === "/api/v1/dentalfy/verify" && method === "POST") {
      const report = await verifyDentalfyConnection(env);
      return respond({ success: true, report });
    }

    if (path === "/api/v1/research/search" && method === "POST") {
      const query = String(body.query || "").trim();
      if (!query || query.length < 3) {
        return respond({ success: false, error: "عبارت جستجوی علمی (حداقل ۳ کاراکتر انگلیسی) الزامی است." }, 400);
      }
      const research = await gatherVerifiedDentalResearch(query);
      return respond({ success: true, research });
    }

    if (path === "/api/v1/research/verify-id" && method === "POST") {
      const doi = body.doi ? String(body.doi).trim() : undefined;
      const pmid = body.pmid ? String(body.pmid).trim() : undefined;
      if (!doi && !pmid) {
        return respond({ success: false, error: "شناسه DOI یا PMID الزامی است." }, 400);
      }
      const verification = await verifyCitationIdentifier({ doi, pmid });
      return respond({ success: true, verification });
    }

    if (path === "/api/v1/media/preflight" && method === "GET") {
      const preflight = await checkDentalfyMediaUploadPreflight(env);
      return respond({ success: true, preflight });
    }

    // -----------------------------------------------------------------------
    // 12. DENTAlFY AUTHOR ACCOUNT CONNECTION («اتصال حساب نویسنده»)
    // -----------------------------------------------------------------------
    if (path === "/api/v1/author-connection" && method === "GET") {
      const [row, activeAuthMode, mediaPreflight] = await Promise.all([
        getAuthorConnectionRow(env),
        resolveActiveDentalfyAuthMode(env),
        checkDentalfyMediaUploadPreflight(env),
      ]);
      return respond({
        success: true,
        connection: toPublicAuthorConnection(row),
        activeAuthMode,
        mediaPreflight,
      });
    }

    if (path === "/api/v1/author-connection" && method === "PUT") {
      try {
        const connection = await saveAuthorCredentials(env, {
          email: String(body.email || ""),
          password: typeof body.password === "string" ? body.password : undefined,
          dentalfyBaseUrl: body.dentalfyBaseUrl ? String(body.dentalfyBaseUrl) : undefined,
          authMode: body.authMode === "automation_token" ? "automation_token" : "author_session",
        });
        await auditEvent(env, actorName, "author_credentials_saved", connection.email);
        const activeAuthMode = await resolveActiveDentalfyAuthMode(env);
        return respond({ success: true, connection, activeAuthMode });
      } catch (err: any) {
        const status = err instanceof AuthorAuthError && err.status ? err.status : 400;
        return respond({ success: false, error: redactSensitiveString(err?.message || "خطا در ذخیره اطلاعات نویسنده") }, status);
      }
    }

    if (path === "/api/v1/author-connection/test" && method === "POST") {
      try {
        if (body.email && typeof body.password === "string" && body.password.length > 0) {
          await saveAuthorCredentials(env, {
            email: String(body.email),
            password: body.password,
            dentalfyBaseUrl: body.dentalfyBaseUrl ? String(body.dentalfyBaseUrl) : undefined,
            authMode: body.authMode === "automation_token" ? "automation_token" : "author_session",
          });
        }

        const row = await getAuthorConnectionRow(env);
        let connection = toPublicAuthorConnection(row);

        if (row.encrypted_session_json && !body.forceLogin && !(body.email && body.password)) {
          const verified = await verifyStoredAuthorSession(env);
          if (verified.valid) {
            connection = verified.connection;
          } else {
            const relogin = await loginAuthorWithDentalfy(env, { isReconnect: true });
            connection = relogin.connection;
          }
        } else {
          const loginRes = await loginAuthorWithDentalfy(env, { isReconnect: false });
          connection = loginRes.connection;
        }

        const activeAuthMode = await resolveActiveDentalfyAuthMode(env);
        return respond({ success: true, connection, activeAuthMode });
      } catch (err: any) {
        const row = await getAuthorConnectionRow(env).catch(() => null);
        const status = err instanceof AuthorAuthError && err.status ? err.status : 401;
        return respond(
          {
            success: false,
            error: redactSensitiveString(err?.message || "تست اتصال حساب نویسنده ناموفق بود"),
            code: err instanceof AuthorAuthError ? err.code : "failed",
            connection: row ? toPublicAuthorConnection(row) : null,
          },
          status >= 400 && status < 600 ? status : 502
        );
      }
    }

    if (path === "/api/v1/author-connection/reconnect" && method === "POST") {
      try {
        const loginRes = await loginAuthorWithDentalfy(env, { isReconnect: true });
        await auditEvent(env, actorName, "author_reconnected", loginRes.connection.email);
        const activeAuthMode = await resolveActiveDentalfyAuthMode(env);
        return respond({ success: true, connection: loginRes.connection, activeAuthMode });
      } catch (err: any) {
        const row = await getAuthorConnectionRow(env).catch(() => null);
        const status = err instanceof AuthorAuthError && err.status ? err.status : 401;
        return respond(
          {
            success: false,
            error: redactSensitiveString(err?.message || "اتصال مجدد ناموفق بود"),
            code: err instanceof AuthorAuthError ? err.code : "failed",
            connection: row ? toPublicAuthorConnection(row) : null,
          },
          status >= 400 && status < 600 ? status : 502
        );
      }
    }

    if (path === "/api/v1/author-connection/disconnect" && method === "POST") {
      const connection = await disconnectAuthorConnection(env);
      await auditEvent(env, actorName, "author_disconnected", connection.email || "default");
      const activeAuthMode = await resolveActiveDentalfyAuthMode(env);
      return respond({ success: true, connection, activeAuthMode });
    }

    // -----------------------------------------------------------------------
    // 13. COMPREHENSIVE ACTIVITY & ERROR LOGS («گزارش فعالیت و لاگ سیستم»)
    // -----------------------------------------------------------------------
    if (path === "/api/v1/activity-logs" && method === "GET") {
      const filters = {
        search: url.searchParams.get("search") || undefined,
        from: url.searchParams.get("from") || undefined,
        to: url.searchParams.get("to") || undefined,
        severity: url.searchParams.get("severity") || undefined,
        category: url.searchParams.get("category") || undefined,
        jobId: url.searchParams.get("jobId") || undefined,
        status: url.searchParams.get("status") || undefined,
        limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 100,
        offset: url.searchParams.get("offset") ? Number(url.searchParams.get("offset")) : 0,
      };
      const [result, summary] = await Promise.all([
        queryActivityLogs(db, filters),
        getActivitySummaryCounters(db, filters.from, filters.to),
      ]);
      return respond({ success: true, ...result, summary });
    }

    if (path === "/api/v1/activity-logs/summary" && method === "GET") {
      const summary = await getActivitySummaryCounters(
        db,
        url.searchParams.get("from") || undefined,
        url.searchParams.get("to") || undefined
      );
      return respond({ success: true, summary });
    }

    if (path === "/api/v1/activity-logs/export" && method === "GET") {
      const format = (url.searchParams.get("format") || "csv").toLowerCase();
      const { logs } = await queryActivityLogs(db, {
        search: url.searchParams.get("search") || undefined,
        from: url.searchParams.get("from") || undefined,
        to: url.searchParams.get("to") || undefined,
        severity: url.searchParams.get("severity") || undefined,
        category: url.searchParams.get("category") || undefined,
        jobId: url.searchParams.get("jobId") || undefined,
        status: url.searchParams.get("status") || undefined,
        limit: 500,
      });

      if (format === "json") {
        return new Response(exportActivityLogsToJson(logs), {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="dentalfy-bot-activity-logs-${new Date().toISOString().slice(0, 10)}.json"`,
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      return new Response(exportActivityLogsToCsv(logs), {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="dentalfy-bot-activity-logs-${new Date().toISOString().slice(0, 10)}.csv"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (path === "/api/v1/activity-logs/cleanup" && method === "POST") {
      const weeklyCfg = await getWeeklyReportSettings(db);
      const retentionDays = Math.min(
        3650,
        Math.max(1, Number(body.retentionDays ?? weeklyCfg.retention_days ?? 90))
      );
      const result = await cleanupExpiredLogs(db, retentionDays);
      await recordActivityLog(db, {
        severity: "INFO",
        category: "system",
        action: "log_retention_cleanup",
        description: `پاکسازی لاگ‌های قدیمی‌تر از ${retentionDays} روز انجام شد (گزارش‌های هفتگی حفظ شدند).`,
        status: "success",
        details: result,
      });
      return respond({ success: true, ...result });
    }

    if (path === "/api/v1/error-logs" && method === "GET") {
      const errors = await queryErrorLogs(db, {
        search: url.searchParams.get("search") || undefined,
        from: url.searchParams.get("from") || undefined,
        to: url.searchParams.get("to") || undefined,
        severity: url.searchParams.get("severity") || undefined,
        category: url.searchParams.get("category") || undefined,
        jobId: url.searchParams.get("jobId") || undefined,
        unresolvedOnly: url.searchParams.get("unresolvedOnly") === "1",
        limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 100,
      });
      return respond({ success: true, errors });
    }

    const errResolveMatch = /^\/api\/v1\/error-logs\/([^/]+)\/resolve$/.exec(path);
    if (errResolveMatch && method === "POST") {
      await db.prepare("UPDATE error_logs SET is_resolved = 1 WHERE id = ?").bind(errResolveMatch[1]).run();
      return respond({ success: true });
    }

    // -----------------------------------------------------------------------
    // 14. AUTOMATIC WEEKLY PERFORMANCE REPORTS («گزارش هفتگی عملکرد ربات»)
    // -----------------------------------------------------------------------
    if (path === "/api/v1/weekly-reports" && method === "GET") {
      const [reportsRes, reportSettings] = await Promise.all([
        db.prepare("SELECT * FROM weekly_reports ORDER BY generated_at_utc DESC LIMIT 52").all<WeeklyReportRecord>(),
        getWeeklyReportSettings(db),
      ]);
      const reports = reportsRes.results.map((r) => {
        let summary = null;
        try {
          summary = JSON.parse(r.summary_json);
        } catch {
          summary = null;
        }
        return { ...r, summary };
      });
      return respond({ success: true, reports, settings: reportSettings });
    }

    if (path === "/api/v1/weekly-reports/generate" && method === "POST") {
      const { report, summary } = await generateWeeklyReport(db, {
        triggerType: "manual",
        now: new Date(),
        periodStartUtc: body.periodStartUtc ? String(body.periodStartUtc) : undefined,
        periodEndUtc: body.periodEndUtc ? String(body.periodEndUtc) : undefined,
        runLogCleanup: Boolean(body.runLogCleanup),
      });
      return respond({ success: true, report: { ...report, summary } }, 201);
    }

    if (path === "/api/v1/weekly-reports/settings" && method === "GET") {
      const reportSettings = await getWeeklyReportSettings(db);
      return respond({ success: true, settings: reportSettings });
    }

    if (path === "/api/v1/weekly-reports/settings" && method === "PUT") {
      const current = await getWeeklyReportSettings(db);
      const tz = String(body.timezone ?? current.timezone);
      if (!isValidIanaTimezone(tz)) {
        return respond({ success: false, error: `منطقه زمانی معتبر نیست: ${tz}` }, 400);
      }
      const reportDay = Math.min(6, Math.max(0, Number(body.reportDay ?? current.report_day)));
      const reportTime = String(body.reportTime ?? current.report_time);
      if (!/^\d{1,2}:\d{2}$/.test(reportTime)) {
        return respond({ success: false, error: "فرمت ساعت گزارش باید HH:MM باشد." }, 400);
      }
      const retentionDays = Math.min(3650, Math.max(7, Number(body.retentionDays ?? current.retention_days)));
      const enabled = typeof body.enabled === "boolean" ? (body.enabled ? 1 : 0) : current.enabled;
      const nextRunAt = computeNextWeeklyReportRunIso({
        report_day: reportDay,
        report_time: reportTime,
        timezone: tz,
      });

      await db
        .prepare(
          `UPDATE weekly_report_settings
           SET enabled = ?, report_day = ?, report_time = ?, timezone = ?, retention_days = ?, next_run_at = ?, updated_at = datetime('now')
           WHERE id = 'default'`
        )
        .bind(enabled, reportDay, reportTime, tz, retentionDays, nextRunAt)
        .run();

      await recordActivityLog(db, {
        severity: "INFO",
        category: "config",
        action: "weekly_report_settings_updated",
        description: `تنظیمات گزارش هفتگی بروزرسانی شد (روز ${reportDay} ساعت ${reportTime}، نگهداری لاگ ${retentionDays} روز).`,
        status: "success",
      }).catch(() => {});

      const updated = await getWeeklyReportSettings(db);
      return respond({ success: true, settings: updated });
    }

    const weeklyDlMatch = /^\/api\/v1\/weekly-reports\/([^/]+)\/download$/.exec(path);
    if (weeklyDlMatch && method === "GET") {
      const row = await db
        .prepare("SELECT * FROM weekly_reports WHERE id = ?")
        .bind(weeklyDlMatch[1])
        .first<WeeklyReportRecord>();
      if (!row) return respond({ success: false, error: "گزارش هفتگی یافت نشد." }, 404);
      const format = (url.searchParams.get("format") || "md").toLowerCase();
      if (format === "json") {
        let parsedSummary: unknown = null;
        try {
          parsedSummary = JSON.parse(row.summary_json);
        } catch {
          parsedSummary = row.summary_json;
        }
        return new Response(
          JSON.stringify(
            {
              id: row.id,
              periodStartUtc: row.period_start_utc,
              periodEndUtc: row.period_end_utc,
              periodLabel: row.period_label,
              timezone: row.timezone,
              generatedAtUtc: row.generated_at_utc,
              triggerType: row.trigger_type,
              summary: parsedSummary,
            },
            null,
            2
          ),
          {
            status: 200,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="dentalfy-weekly-report-${row.id}.json"`,
              "X-Content-Type-Options": "nosniff",
            },
          }
        );
      }
      return new Response(`\uFEFF${row.markdown_report}`, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `attachment; filename="dentalfy-weekly-report-${row.id}.md"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    // -----------------------------------------------------------------------
    // 15. AI ORCHESTRATION, DISCOVERY, MODEL AUDIT & CLEANUP, 3-LEVEL TEST CENTER
    // -----------------------------------------------------------------------
    if (path === "/api/v1/ai/config" && method === "GET") {
      const config = await getAiOrchestrationConfig(db);
      return respond({ success: true, config });
    }

    if (path === "/api/v1/ai/config" && method === "PUT") {
      const config = await saveAiOrchestrationConfig(db, {
        weights: body.weights,
        maintenance: body.maintenance,
      });
      await auditEvent(env, actorName, "ai_orchestration_config_updated", "default");
      return respond({ success: true, config });
    }

    if (path === "/api/v1/ai/discover-all" && method === "POST") {
      const report = await discoverAllProviders(env, {
        includeDisabled: Boolean(body.includeDisabled),
        adapterFactory: options?.adapterFactory,
      });
      await auditEvent(env, actorName, "ai_discover_all", `${report.succeededProviders}/${report.totalProviders}`, `${report.totalModelsDiscovered} models`);
      return respond({ success: true, ...report });
    }

    if (path === "/api/v1/ai/maintenance/run" && method === "POST") {
      const maint = await runScheduledAiMaintenance(env, new Date(), {
        force: body.force !== false,
        adapterFactory: options?.adapterFactory,
      });
      const canCont = await canUseSelfContinuation();
      const recovery = await recoverWaitingJobs(env, {
        adapterFactory: options?.adapterFactory,
        dispatchContinuation: canCont ? buildContinuationDispatcher() : undefined,
        preferContinuationDispatch: true,
        skipInlineExecution: maint.discoveryRan || maint.probedModelsCount >= 3,
        runPipelineFn: runArticleJobPipeline,
      });
      return respond({ success: true, maintenance: maint, recovery });
    }

    if (path === "/api/v1/ai/maintenance/recover-cooldowns" && method === "POST") {
      const result = await sanitizeIncorrectProviderCooldowns(db);
      await auditEvent(
        env,
        actorName,
        "ai_recover_cooldowns",
        `count:${result.recoveredCount}`,
        `providers:${result.recoveredProviders.join(",") || "none"}`
      );
      return respond({ success: true, ...result });
    }

    if (path === "/api/v1/ai/audit/run" && method === "POST") {
      const report = await runGlobalModelAudit(env, {
        triggerType: "manual",
        skipLiveProbe: Boolean(body.skipLiveProbe),
        forceFresh: Boolean(body.forceFresh),
        adapterFactory: options?.adapterFactory,
      });
      await auditEvent(env, actorName, "ai_global_audit_run", report.auditRunId, `${report.totalModels} models`);
      return respond({ success: true, report });
    }

    if (path === "/api/v1/ai/audit/runs" && method === "GET") {
      if (!(await hasTable(db, "model_audit_runs"))) {
        return respond({ success: true, runs: [], latest: null });
      }
      const runs = await db.prepare("SELECT * FROM model_audit_runs ORDER BY started_at DESC LIMIT 30").all();
      const latest = await getLatestAuditDetails(db);
      return respond({ success: true, runs: runs.results, latest });
    }

    const auditExportMatch = /^\/api\/v1\/ai\/audit\/runs\/([^/]+)\/export$/.exec(path);
    if (auditExportMatch && method === "GET") {
      const details = await getLatestAuditDetails(db, auditExportMatch[1] === "latest" ? undefined : auditExportMatch[1]);
      if (!details) return respond({ success: false, error: "گزارش ممیزی یافت نشد." }, 404);
      const format = (url.searchParams.get("format") || "json").toLowerCase();
      if (format === "csv") {
        return new Response(exportAuditReportToCsv(details.findings), {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="dentalfy-model-audit-${details.run.id}.csv"`,
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      return new Response(JSON.stringify(details, null, 2), {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="dentalfy-model-audit-${details.run.id}.json"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const auditRunDetailMatch = /^\/api\/v1\/ai\/audit\/runs\/([^/]+)$/.exec(path);
    if (auditRunDetailMatch && method === "GET") {
      const details = await getLatestAuditDetails(db, auditRunDetailMatch[1] === "latest" ? undefined : auditRunDetailMatch[1]);
      if (!details) return respond({ success: false, error: "گزارش ممیزی یافت نشد." }, 404);
      return respond({ success: true, ...details });
    }

    if (path === "/api/v1/ai/audit/cleanup/preview" && method === "POST") {
      const preview = await previewModelCleanup(db, body.auditRunId);
      return respond({ success: true, ...preview });
    }

    if (path === "/api/v1/ai/audit/cleanup/safe" && method === "POST") {
      const result = await executeSafeCleanup(db, actorName, body.auditRunId);
      return respond({ success: true, ...result });
    }

    if (path === "/api/v1/ai/audit/cleanup/advanced" && method === "POST") {
      if (body.confirmed !== true) {
        return respond({ success: false, error: "پاکسازی پیشرفته نیازمند تایید صریح (confirmed: true) است." }, 400);
      }
      const targets = Array.isArray(body.targets) ? body.targets : [];
      const result = await executeAdvancedCleanup(db, actorName, {
        confirmed: true,
        auditRunId: body.auditRunId,
        operation: body.operation === "delete" ? "delete" : body.operation === "disable" ? "disable" : "archive",
        targets,
      });
      return respond({ success: true, ...result });
    }

    const testCenterProvMatch = /^\/api\/v1\/ai\/test-center\/provider\/([^/]+)$/.exec(path);
    if (testCenterProvMatch && method === "POST") {
      const report = await runProviderConnectivityTest(env, testCenterProvMatch[1], {
        adapterFactory: options?.adapterFactory,
      });
      return respond({ success: report.status === "PASSED", report });
    }

    if (path === "/api/v1/ai/test-center/model" && method === "POST") {
      const providerId = String(body.providerId || "");
      const modelId = String(body.modelId || "");
      if (!providerId || !modelId) {
        return respond({ success: false, error: "providerId و modelId الزامی است" }, 400);
      }
      const level = Number(body.level || 2);
      if (level === 3) {
        const suite = await runModelTaskCompatibilitySuite(env, providerId, modelId, {
          taskKeys: Array.isArray(body.taskKeys) ? body.taskKeys : undefined,
          adapterFactory: options?.adapterFactory,
        });
        return respond({ success: true, level: 3, suite });
      }
      const report = await runModelHealthTest(env, providerId, modelId, {
        forceFresh: body.forceFresh !== false,
        adapterFactory: options?.adapterFactory,
      });
      return respond({ success: report.status === "PASSED", level: 2, report });
    }

    if (path === "/api/v1/ai/test-center/batch" && method === "POST") {
      const scope =
        body.scope === "provider_models" || body.scope === "model_tasks" ? body.scope : "all_providers";
      const result = await runBatchTests(env, {
        scope,
        providerId: body.providerId,
        modelId: body.modelId,
        forceFresh: Boolean(body.forceFresh),
        taskKeys: Array.isArray(body.taskKeys) ? body.taskKeys : undefined,
        adapterFactory: options?.adapterFactory,
      });
      return respond({ success: true, ...result });
    }

    if (path === "/api/v1/ai/test-center/runs" && method === "GET") {
      if (!(await hasTable(db, "model_test_runs"))) {
        return respond({ success: true, runs: [] });
      }
      const level = url.searchParams.get("level");
      const providerId = url.searchParams.get("providerId");
      const conds: string[] = [];
      const binds: unknown[] = [];
      if (level) {
        conds.push("level = ?");
        binds.push(Number(level));
      }
      if (providerId) {
        conds.push("provider_id = ?");
        binds.push(providerId);
      }
      const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
      const rows = await db
        .prepare(`SELECT * FROM model_test_runs ${where} ORDER BY created_at DESC LIMIT 120`)
        .bind(...binds)
        .all();
      return respond({ success: true, runs: rows.results });
    }

    if (path === "/api/v1/ai/tasks" && method === "GET") {
      const [hasCfg, prefs] = await Promise.all([
        hasTable(db, "ai_task_configs"),
        listTaskModelPreferences(db),
      ]);
      const cfgRows = hasCfg ? await db.prepare("SELECT * FROM ai_task_configs").all<Record<string, any>>() : { results: [] };
      const cfgMap = new Map(cfgRows.results.map((r) => [r.task_key, r]));
      const prefsByTask = new Map<string, typeof prefs>();
      for (const p of prefs) {
        const canonical = isKnownTaskKey(p.task_key) ? normalizeTaskKey(p.task_key) : p.task_key;
        const arr = prefsByTask.get(canonical) || [];
        arr.push(p);
        prefsByTask.set(canonical, arr);
      }

      const tasks = CANONICAL_TASK_TYPES.map((key) => {
        const spec = getTaskSpecification(key);
        const cfg = cfgMap.get(key);
        const taskPrefs = prefsByTask.get(key) || [];
        return {
          ...spec,
          taskKey: key,
          preferredProviderId: cfg?.preferred_provider_id || null,
          preferredModelId: cfg?.preferred_model_id || null,
          minQualityThreshold: Number(cfg?.min_quality_threshold ?? spec.minQualityThreshold),
          fallbackPolicy: cfg?.fallback_policy || "auto_multi_provider",
          maxRetries: Number(cfg?.max_retries ?? 2),
          allowAutoSelection: cfg ? Boolean(cfg.allow_auto_selection) : true,
          isEnabled: cfg ? Boolean(cfg.is_enabled) : true,
          planStatus: cfg?.plan_status || "active",
          planReviewReason: cfg?.plan_review_reason || null,
          planReviewAt: cfg?.plan_review_at || null,
          preferences: taskPrefs,
        };
      });
      return respond({ success: true, tasks, registryCount: Object.keys(TASK_REGISTRY).length });
    }

    if (path === "/api/v1/ai/auto-assign/analyze" && method === "POST") {
      const workersAiAvailable = Boolean(env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN));
      const report = await analyzeAutoModelAssignments(db, {
        taskKeys: Array.isArray(body.taskKeys) ? body.taskKeys.map(String) : undefined,
        maxPerTask: body.maxPerTask !== undefined ? Number(body.maxPerTask) : undefined,
        overrideManual: Boolean(body.overrideManual),
        workersAiAvailable,
        env,
        runBenchmarks: Boolean(body.runBenchmarks),
        forceBenchmarks: Boolean(body.forceBenchmarks),
        maxBenchmarksPerRun: body.maxBenchmarksPerRun !== undefined ? Number(body.maxBenchmarksPerRun) : undefined,
        adapterFactory: options?.adapterFactory,
      });
      return respond({ success: true, report });
    }

    if (path === "/api/v1/ai/auto-assign/benchmarks" && method === "GET") {
      const benchmarks = await listAllModelBenchmarks(db);
      return respond({ success: true, benchmarks });
    }

    if (path === "/api/v1/ai/auto-assign/benchmarks" && method === "POST") {
      const workersAiAvailable = Boolean(env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN));
      const report = await analyzeAutoModelAssignments(db, {
        taskKeys: Array.isArray(body.taskKeys)
          ? body.taskKeys.map(String)
          : ["article_drafting", "article_expansion", "article_rewriting"],
        maxPerTask: body.maxPerTask !== undefined ? Number(body.maxPerTask) : 3,
        overrideManual: Boolean(body.overrideManual),
        workersAiAvailable,
        env,
        runBenchmarks: true,
        forceBenchmarks: Boolean(body.forceFresh || body.forceBenchmarks),
        maxBenchmarksPerRun: body.maxModels !== undefined ? Number(body.maxModels) : 8,
        adapterFactory: options?.adapterFactory,
      });
      const benchmarks = await listAllModelBenchmarks(db);
      return respond({ success: true, report, benchmarks });
    }

    if (path === "/api/v1/ai/auto-assign/apply" && method === "POST") {
      const workersAiAvailable = Boolean(env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN));
      const result = await applyAutoModelAssignments(db, {
        taskKeys: Array.isArray(body.taskKeys) ? body.taskKeys.map(String) : undefined,
        maxPerTask: body.maxPerTask !== undefined ? Number(body.maxPerTask) : undefined,
        overrideManual: Boolean(body.overrideManual),
        syncRoutes: body.syncRoutes !== false,
        workersAiAvailable,
        env,
        runBenchmarks: Boolean(body.runBenchmarks),
        forceBenchmarks: Boolean(body.forceBenchmarks),
        maxBenchmarksPerRun: body.maxBenchmarksPerRun !== undefined ? Number(body.maxBenchmarksPerRun) : undefined,
        adapterFactory: options?.adapterFactory,
      });
      await auditEvent(
        env,
        actorName,
        "ai_auto_assign_applied",
        `${result.updatedTasks} tasks`,
        `${result.totalPreferencesWritten} preferences`
      );
      return respond({ success: true, result });
    }

    if (path === "/api/v1/ai/auto-assign" && method === "DELETE") {
      const taskKeyParam = url.searchParams.get("taskKey") || (body.taskKey ? String(body.taskKey) : undefined);
      if (taskKeyParam && !isKnownTaskKey(taskKeyParam)) {
        return respond({ success: false, error: `Unknown task key: ${taskKeyParam}` }, 400);
      }
      const autoOnlyParam = url.searchParams.get("autoOnly");
      const autoOnly =
        autoOnlyParam !== null
          ? autoOnlyParam !== "false" && autoOnlyParam !== "0"
          : body.autoOnly !== false;
      const resetParam = url.searchParams.get("resetTaskConfig");
      const resetTaskConfig =
        resetParam !== null
          ? resetParam === "true" || resetParam === "1"
          : body.resetTaskConfig === true
            ? true
            : body.resetTaskConfig === false
              ? false
              : undefined;

      const deleted = await deleteTaskModelPreference(db, {
        taskKey: taskKeyParam,
        autoOnly,
        resetTaskConfig,
      });
      await auditEvent(
        env,
        actorName,
        "ai_auto_assign_cleared",
        taskKeyParam || "all_tasks",
        `deleted=${deleted.deletedCount}, autoOnly=${autoOnly}`
      );
      return respond({ success: true, ...deleted });
    }

    const aiTaskPrefsMatch = /^\/api\/v1\/ai\/tasks\/([^/]+)\/preferences$/.exec(path);
    if (aiTaskPrefsMatch) {
      const taskKeyInput = decodeURIComponent(aiTaskPrefsMatch[1]);
      if (!isKnownTaskKey(taskKeyInput)) {
        return respond({ success: false, error: `Unknown task key: ${taskKeyInput}` }, 400);
      }
      const canonical = normalizeTaskKey(taskKeyInput);

      if (method === "GET") {
        const preferences = await listTaskModelPreferences(db, canonical);
        return respond({ success: true, taskKey: canonical, preferences });
      }

      if (method === "PUT") {
        const providerId = String(body.providerId || "").trim();
        const modelId = String(body.modelId || "").trim();
        if (!providerId || !modelId) {
          return respond({ success: false, error: "providerId and modelId are required" }, 400);
        }
        const providerRow = await db
          .prepare("SELECT id FROM providers WHERE id = ? LIMIT 1")
          .bind(providerId)
          .first<{ id: string }>();
        if (!providerRow) {
          return respond({ success: false, error: `Provider not found: ${providerId}` }, 404);
        }
        const preferenceMode =
          body.preferenceMode === "pinned" ||
          body.preferenceMode === "preferred" ||
          body.preferenceMode === "fallback" ||
          body.preferenceMode === "excluded"
            ? body.preferenceMode
            : "preferred";

        const preference = await upsertTaskModelPreference(db, {
          taskKey: canonical,
          providerId,
          modelId,
          preferenceMode,
          priorityRank: body.priorityRank !== undefined ? Number(body.priorityRank) : undefined,
          suitabilityScore: body.suitabilityScore !== undefined ? Number(body.suitabilityScore) : undefined,
          rationaleFa: body.rationaleFa !== undefined ? String(body.rationaleFa) : undefined,
          assignedBy: "manual",
          isEnabled: body.isEnabled !== false,
        });
        await auditEvent(
          env,
          actorName,
          "task_model_preference_updated",
          canonical,
          `${providerId}/${modelId}:${preferenceMode}`
        );
        const preferences = await listTaskModelPreferences(db, canonical);
        return respond({ success: true, taskKey: canonical, preference, preferences });
      }

      if (method === "DELETE") {
        const id = url.searchParams.get("id") || (body.id ? String(body.id) : undefined);
        const providerId = url.searchParams.get("providerId") || (body.providerId ? String(body.providerId) : undefined);
        const modelId = url.searchParams.get("modelId") || (body.modelId ? String(body.modelId) : undefined);
        const autoOnlyParam = url.searchParams.get("autoOnly");
        const autoOnly =
          autoOnlyParam !== null
            ? autoOnlyParam === "true" || autoOnlyParam === "1"
            : Boolean(body.autoOnly);
        const resetParam = url.searchParams.get("resetTaskConfig");
        const resetTaskConfig =
          resetParam !== null
            ? resetParam !== "false" && resetParam !== "0"
            : body.resetTaskConfig === undefined
              ? true
              : Boolean(body.resetTaskConfig);

        const deleted = await deleteTaskModelPreference(db, {
          id,
          taskKey: canonical,
          providerId,
          modelId,
          autoOnly,
          resetTaskConfig,
        });
        await auditEvent(
          env,
          actorName,
          "task_model_preference_deleted",
          canonical,
          providerId && modelId ? `${providerId}/${modelId}` : `deleted=${deleted.deletedCount}`
        );
        const preferences = await listTaskModelPreferences(db, canonical);
        return respond({ success: true, taskKey: canonical, ...deleted, preferences });
      }
    }

    const aiTaskUpdateMatch = /^\/api\/v1\/ai\/tasks\/([^/]+)$/.exec(path);
    if (aiTaskUpdateMatch && method === "PUT") {
      const taskKeyInput = aiTaskUpdateMatch[1];
      if (!isKnownTaskKey(taskKeyInput)) {
        return respond({ success: false, error: `Unknown task key: ${taskKeyInput}` }, 400);
      }
      const canonical = normalizeTaskKey(taskKeyInput);
      const spec = getTaskSpecification(canonical);
      await db
        .prepare(
          `INSERT INTO ai_task_configs (
             task_key, preferred_provider_id, preferred_model_id, min_quality_threshold,
             fallback_policy, max_retries, allow_auto_selection, is_enabled, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(task_key) DO UPDATE SET
             preferred_provider_id = excluded.preferred_provider_id,
             preferred_model_id = excluded.preferred_model_id,
             min_quality_threshold = excluded.min_quality_threshold,
             fallback_policy = excluded.fallback_policy,
             max_retries = excluded.max_retries,
             allow_auto_selection = excluded.allow_auto_selection,
             is_enabled = excluded.is_enabled,
             updated_at = datetime('now')`
        )
        .bind(
          canonical,
          body.preferredProviderId || null,
          body.preferredModelId || null,
          Number(body.minQualityThreshold ?? spec.minQualityThreshold),
          body.fallbackPolicy === "same_provider_first" || body.fallbackPolicy === "strict_chain_only"
            ? body.fallbackPolicy
            : "auto_multi_provider",
          Math.max(1, Math.min(4, Number(body.maxRetries ?? 2))),
          body.allowAutoSelection === false ? 0 : 1,
          body.isEnabled === false ? 0 : 1
        )
        .run();
      await clearTaskPlanReviewStatus(db, canonical);
      await auditEvent(env, actorName, "ai_task_policy_updated", canonical);
      return respond({ success: true, taskKey: canonical });
    }

    const aiTaskCandidatesMatch = /^\/api\/v1\/ai\/tasks\/([^/]+)\/candidates$/.exec(path);
    if (aiTaskCandidatesMatch && method === "GET") {
      const taskKeyInput = aiTaskCandidatesMatch[1];
      if (!isKnownTaskKey(taskKeyInput)) {
        return respond({ success: false, error: `Unknown task key: ${taskKeyInput}` }, 400);
      }
      const workersAiAvailable = Boolean(env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN));
      const plan = await selectModelCandidatesForTask(db, taskKeyInput, { workersAiAvailable });
      return respond({
        success: true,
        canonicalTask: plan.canonicalTask,
        freeOnlyMode: plan.freeOnlyMode,
        fallbackPolicy: plan.fallbackPolicy,
        weights: plan.weights,
        candidates: plan.candidates.map((c) => ({
          providerId: c.providerId,
          providerName: c.providerName,
          modelId: c.modelId,
          selectionScore: c.selectionScore,
          scoreBreakdown: c.scoreBreakdown,
          healthStatus: c.modelHealthStatus,
          compatibilityStatus: c.compatibilityStatus,
          quotaState: c.quotaState,
          preferenceMode: c.preferenceMode || null,
          preferenceRank: c.preferenceRank || null,
          preferenceAssignedBy: c.preferenceAssignedBy || null,
          lengthObedienceRatio: c.lengthObedienceRatio ?? null,
          glossaryAccuracy: c.glossaryAccuracy ?? null,
          isUnbenchmarked: c.isUnbenchmarked ?? true,
          source: c.source,
        })),
        rejectedCandidates: plan.rejectedCandidates,
        earliestRetryAt: plan.earliestRetryAt,
      });
    }

    if (path === "/api/v1/ai/quick-writer-test" && method === "POST") {
      const requestedWords = 350;
      const minAcceptableWords = Math.round(requestedWords * 0.8); // 280 words
      const candidateIndex = Math.max(0, Number(body.candidateIndex ?? 0) || 0);
      const workersAiAvailable = Boolean(env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN));
      const plan = await selectModelCandidatesForTask(db, "article_drafting", { workersAiAvailable });

      const requestedProviderId = body.providerId ? String(body.providerId).trim() : "";
      const requestedModelId = body.modelId ? String(body.modelId).trim() : "";

      let selectedCandidate =
        requestedProviderId && requestedModelId
          ? plan.candidates.find(
              (c) => c.providerId === requestedProviderId && c.modelId === requestedModelId
            )
          : plan.candidates[candidateIndex];

      if (!selectedCandidate && !requestedProviderId && candidateIndex > 0 && plan.candidates.length > 0) {
        return respond(
          {
            success: false,
            error: "مدل جایگزین دیگری در صف نامزدهای فعلی برای نگارش مقاله باقی نمانده است.",
            totalCandidates: plan.candidates.length,
            candidateIndex,
            hasNextCandidate: false,
          },
          404
        );
      }

      if (!selectedCandidate) {
        return respond(
          {
            success: false,
            error: "هیچ مدل آماده و سالمی برای وظیفه نگارش مقاله (article_drafting) یافت نشد.",
            totalCandidates: plan.candidates.length,
            candidateIndex,
            hasNextCandidate: false,
          },
          404
        );
      }

      const resolvedKeys = await resolveOrderedKeysForExecution(db, env, {
        providerId: selectedCandidate.providerId,
        protocol: selectedCandidate.protocol,
        fallbackEncryptedApiKey: selectedCandidate.encryptedApiKey,
        fallbackKeyIv: selectedCandidate.keyIv,
        includeCooling: false,
      });

      const executableKeys = resolvedKeys.keys;
      const testTopic =
        typeof body.topic === "string" && body.topic.trim().length > 4
          ? body.topic.trim()
          : "مدیریت پوسیدگی عمیق عاج و تکنیک مرحله‌ای حفاظت از پالپ زنده با MTA و بایودنتین در دندان‌های دائمی";
      const startedAt = Date.now();
      const matchedIdx = plan.candidates.findIndex(
        (c) =>
          c.providerId === selectedCandidate!.providerId &&
          c.modelId === selectedCandidate!.modelId
      );
      const effectiveIndex = matchedIdx >= 0 ? matchedIdx : candidateIndex;
      const hasNextCandidate = effectiveIndex + 1 < plan.candidates.length;

      if (executableKeys.length === 0) {
        return respond({
          success: false,
          error: resolvedKeys.decryptErrors[0] || "هیچ کلید API آماده‌ای برای این ارائه‌دهنده یافت نشد.",
          modelName: selectedCandidate.displayName || selectedCandidate.modelId,
          providerId: selectedCandidate.providerId,
          providerName: selectedCandidate.providerName,
          modelId: selectedCandidate.modelId,
          requestedWords,
          minAcceptableWords,
          generatedWords: 0,
          lengthRatio: 0,
          meetsThreshold80: false,
          durationMs: 1,
          finishReason: "error",
          outputText: "",
          candidateIndex: effectiveIndex,
          totalCandidates: plan.candidates.length,
          hasNextCandidate,
        });
      }

      let lastErr: any = null;
      for (let keyIdx = 0; keyIdx < executableKeys.length; keyIdx++) {
        const activeKey = executableKeys[keyIdx];
        const adapter = (options?.adapterFactory || createProviderAdapter)({
          id: selectedCandidate.providerId,
          slug: selectedCandidate.providerSlug,
          name: selectedCandidate.providerName,
          protocol: selectedCandidate.protocol,
          baseUrl: selectedCandidate.baseUrl,
          apiKey: activeKey.apiKey,
          billingTier: selectedCandidate.billingTier,
          workersAiBinding: env.AI,
        });

        try {
          const genRes = await adapter.generateText(selectedCandidate.modelId, {
            systemPrompt:
              "شما متخصص و مدرس برجسته دندانپزشکی ترمیمی هستید. فقط به زبان فارسی علمی، روان و کاربردی بنویسید و از زیاده‌گویی یا تولید آمار جعلی خودداری کنید.",
            userPrompt: `درباره موضوع بالینی زیر یک بخش آموزشی کامل حدود ${requestedWords} کلمه در ۳ تا ۴ پاراگراف منسجم به زبان فارسی بنویسید. فقط متن فارسی بخش را بدون توضیحات اضافه ارائه دهید.\nموضوع: ${testTopic}`,
            maxOutputTokens: 1600,
            temperature: 0.4,
            jsonMode: false,
            timeoutMs: 30_000,
            thinkingBudget: 0,
          });

          await recordKeySuccess(db, activeKey.keyId);
          const durationMs = Math.max(1, Date.now() - startedAt);
          const outputText = String(genRes.text || "").trim();
          const generatedWords = countBenchmarkWords(outputText);
          const lengthRatio = Number((generatedWords / requestedWords).toFixed(2));
          const meetsThreshold80 = generatedWords >= minAcceptableWords;
          const finishReason = genRes.finishReason ?? null;
          const termCheck = validatePersianDentalTerminology(outputText);

          return respond({
            success: true,
            modelName: selectedCandidate.displayName || selectedCandidate.modelId,
            providerId: selectedCandidate.providerId,
            providerName: selectedCandidate.providerName,
            modelId: selectedCandidate.modelId,
            keyLabel: activeKey.label,
            keyMask: activeKey.keyMask,
            requestedWords,
            minAcceptableWords,
            generatedWords,
            lengthRatio,
            lengthObedienceRatio: lengthRatio,
            glossaryAccuracy: termCheck.glossaryAccuracy,
            terminologyErrorCount: termCheck.errorCount,
            terminologyFlags: termCheck.flags,
            meetsThreshold80,
            durationMs,
            finishReason,
            outputText,
            candidateIndex: effectiveIndex,
            totalCandidates: plan.candidates.length,
            hasNextCandidate,
          });
        } catch (err: any) {
          lastErr = err;
          const classified =
            err instanceof ProviderApiError
              ? err.classified
              : adapter.classifyError(null, String(err?.message || "Quick writer test failed"));
          const cat = String(classified.category || "network_error");
          if (activeKey.keyId && shouldRotateApiKeyOnError(cat)) {
            await recordKeyFailure(db, {
              keyId: activeKey.keyId,
              category: cat,
              httpStatus: classified.httpStatus ?? null,
              message: String(classified.message || err?.message || "Quick writer test failed"),
              retryAfterSeconds: classified.retryAfterSeconds ?? null,
            });
            if (keyIdx + 1 < executableKeys.length) {
              continue;
            }
          }
          break;
        }
      }

      const durationMs = Math.max(1, Date.now() - startedAt);
      return respond({
        success: false,
        error: redactSensitiveString(String(lastErr?.message || "خطا در اجرای تست سریع نویسنده")),
        modelName: selectedCandidate.displayName || selectedCandidate.modelId,
        providerId: selectedCandidate.providerId,
        providerName: selectedCandidate.providerName,
        modelId: selectedCandidate.modelId,
        requestedWords,
        minAcceptableWords,
        generatedWords: 0,
        lengthRatio: 0,
        meetsThreshold80: false,
        durationMs,
        finishReason: "error",
        outputText: "",
        candidateIndex: effectiveIndex,
        totalCandidates: plan.candidates.length,
        hasNextCandidate,
      });
    }

    // -----------------------------------------------------------------------
    // 16. DATABASE STORAGE, RETENTION & CLEANUP MANAGEMENT (ADMIN ONLY)
    // -----------------------------------------------------------------------
    if (path.startsWith("/api/v1/storage")) {
      if (currentSession && currentSession.user.role !== "admin") {
        return respond(
          { success: false, error: "فقط مدیر سیستم (Admin) مجاز به دسترسی به مدیریت فضا و پاکسازی دیتابیس است." },
          403
        );
      }

      if (path === "/api/v1/storage/overview" && method === "GET") {
        const overview = await getStorageOverview(db, {
          captureSnapshotIfStale: url.searchParams.get("snapshot") !== "0",
        });
        return respond({ success: true, overview });
      }

      if (path === "/api/v1/storage/trends" && method === "GET") {
        const days = url.searchParams.get("days") ? Number(url.searchParams.get("days")) : 30;
        const trends = await getStorageTrends(db, days);
        return respond({ success: true, ...trends });
      }

      if (path === "/api/v1/storage/snapshots" && method === "POST") {
        const snapshotId = await captureStorageSnapshot(db, {
          cleanupDeletedRecords: Number(body.cleanupDeletedRecords || 0),
        });
        return respond({ success: true, snapshotId });
      }

      if (path === "/api/v1/storage/cleanup/settings" && method === "GET") {
        const cleanupSettings = await ensureCleanupSettings(db);
        return respond({ success: true, settings: cleanupSettings });
      }

      if (path === "/api/v1/storage/cleanup/settings" && method === "PUT") {
        const updated = await updateCleanupSettings(db, body, actorName);
        if (!updated.ok) {
          return respond({ success: false, error: updated.error }, 400);
        }
        return respond({ success: true, settings: updated.settings });
      }

      if (path === "/api/v1/storage/cleanup/preview" && method === "POST") {
        const preview = await previewDatabaseCleanup(db, {
          categories: Array.isArray(body.categories) ? body.categories.map(String) : undefined,
          retentionOverrides:
            body.retentionOverrides && typeof body.retentionOverrides === "object"
              ? body.retentionOverrides
              : undefined,
        });
        return respond({ success: true, preview });
      }

      if (path === "/api/v1/storage/cleanup/start" && method === "POST") {
        if (body.confirmed !== true) {
          return respond(
            { success: false, error: "اجرای پاکسازی دستی نیازمند تایید صریح در مودال تایید است." },
            400
          );
        }

        const mode = String(body.mode || "selected");
        let categories: string[] = Array.isArray(body.categories) ? body.categories.map(String) : [];
        if (mode === "all") {
          if (String(body.confirmationPhrase || "").trim() !== "CLEANUP") {
            return respond(
              {
                success: false,
                error: "برای پاکسازی کامل تمام دسته‌های مجاز، وارد کردن عبارت «CLEANUP» الزامی است.",
              },
              400
            );
          }
          categories = [...CLEANUP_CATEGORY_KEYS];
        } else if (categories.length >= CLEANUP_CATEGORY_KEYS.length) {
          if (String(body.confirmationPhrase || "").trim() !== "CLEANUP") {
            return respond(
              {
                success: false,
                error: "برای پاکسازی کامل همه دسته‌ها، وارد کردن عبارت «CLEANUP» الزامی است.",
              },
              400
            );
          }
        }

        const idempotencyKey =
          request.headers.get("Idempotency-Key") ||
          (body.idempotencyKey ? String(body.idempotencyKey) : undefined);

        const result = await startDatabaseCleanup(db, {
          executionType: "manual",
          categories,
          retentionOverrides:
            body.retentionOverrides && typeof body.retentionOverrides === "object"
              ? body.retentionOverrides
              : undefined,
          batchSize: body.batchSize !== undefined ? Number(body.batchSize) : undefined,
          maxRecordsPerRun: body.maxRecordsPerRun !== undefined ? Number(body.maxRecordsPerRun) : undefined,
          maxBatchesPerRun: body.maxBatchesPerRun !== undefined ? Number(body.maxBatchesPerRun) : undefined,
          idempotencyKey,
          actorUsername: actorName,
          actorUserId: currentSession?.user?.id || null,
        });

        if (!result.ok) {
          return respond({ success: false, error: result.error }, result.statusCode);
        }
        return respond({
          success: true,
          deduplicated: Boolean(result.deduplicated),
          execution: result.execution,
        });
      }

      if (path === "/api/v1/storage/cleanup/status" && method === "GET") {
        const statusData = await getCleanupStatusAndHistory(db, { limit: 15 });
        return respond({ success: true, ...statusData });
      }

      if (path === "/api/v1/storage/cleanup/pause" && method === "POST") {
        const res = await pauseCleanupExecution(
          db,
          body.executionId ? String(body.executionId) : undefined,
          actorName
        );
        if (!res.ok) return respond({ success: false, error: res.error }, res.statusCode);
        return respond({ success: true, execution: res.execution });
      }

      if (path === "/api/v1/storage/cleanup/resume" && method === "POST") {
        const res = await resumeCleanupExecution(
          db,
          body.executionId ? String(body.executionId) : undefined,
          actorName,
          {
            maxRecordsPerRun: body.maxRecordsPerRun !== undefined ? Number(body.maxRecordsPerRun) : undefined,
            maxBatchesPerRun: body.maxBatchesPerRun !== undefined ? Number(body.maxBatchesPerRun) : undefined,
          }
        );
        if (!res.ok) return respond({ success: false, error: res.error }, res.statusCode);
        return respond({ success: true, execution: res.execution });
      }

      if (path === "/api/v1/storage/cleanup/cancel" && method === "POST") {
        const res = await cancelCleanupExecution(
          db,
          body.executionId ? String(body.executionId) : undefined,
          actorName
        );
        if (!res.ok) return respond({ success: false, error: res.error }, res.statusCode);
        return respond({ success: true, execution: res.execution });
      }

      if (path === "/api/v1/storage/cleanup/history" && method === "GET") {
        const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 30;
        const statusData = await getCleanupStatusAndHistory(db, { limit });
        return respond({ success: true, executions: statusData.executions });
      }

      const historyDetailMatch = /^\/api\/v1\/storage\/cleanup\/history\/([^/]+)$/.exec(path);
      if (historyDetailMatch && method === "GET") {
        const res = await getCleanupStatusAndHistory(db, { executionId: historyDetailMatch[1] });
        if (!res.execution) {
          return respond({ success: false, error: "سابقه اجرای پاکسازی یافت نشد." }, 404);
        }
        return respond({ success: true, execution: res.execution });
      }
    }

    return respond({ success: false, error: `Endpoint not found: ${method} ${path}` }, 404);
  } catch (err: any) {
    const safeError = redactSensitiveString(String(err?.message || "Worker internal error"));
    await recordActivityLog(db, {
      severity: "ERROR",
      category: "api",
      action: "api_request_error",
      description: `خطای داخلی مسیر ${method} ${path}: ${safeError}`,
      status: "failed",
      errorCode: "WORKER_INTERNAL_ERROR",
      stackOrDetails: safeError,
    }).catch(() => {});
    return respond({ success: false, error: safeError }, 500);
  }
}

export async function runScheduledCronTick(
  env: WorkerEnv,
  now = new Date(),
  options?: {
    dispatchContinuation?: (req: ContinuationDispatchRequest) => Promise<void>;
    dispatchFetch?: typeof fetch;
  }
): Promise<{
  dispatched: boolean;
  reason: string;
  jobId?: string;
  weeklyReportGenerated?: boolean;
  weeklyReportId?: string;
  aiMaintenance?: { discoveryRan: boolean; probedModelsCount: number; recoveredHealthyCount: number };
  waitingRecovery?: { waitingJobsChecked: number; waitingJobsResumed: number; resumedJobIds: string[] };
  storageCleanup?: { executed: boolean; reason: string; executionId?: string; deletedRecords?: number };
}> {
  await ensureAutomationSeedData(env.DB, {
    dentalfyBaseUrl: env.DENTALFY_BASE_URL,
    defaultLanguage: env.DEFAULT_LANGUAGE,
    defaultTimezone: env.DEFAULT_TIMEZONE,
  });

  let effectiveDispatchContinuation = options?.dispatchContinuation;
  if (!effectiveDispatchContinuation && !env.ARTICLE_QUEUE) {
    let resolvedOrigin = env.WORKER_PUBLIC_URL?.trim() || "";
    if (!resolvedOrigin) {
      const originKv = await env.DB
        .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'worker_public_origin'")
        .first<{ value_json: string }>()
        .catch(() => null);
      if (originKv?.value_json) {
        try {
          const parsed = JSON.parse(originKv.value_json) as { origin?: string };
          if (parsed?.origin) resolvedOrigin = parsed.origin;
        } catch {
          // ignore malformed origin JSON
        }
      }
    }
    if (!resolvedOrigin) {
      resolvedOrigin = cachedOriginByDb.get(env.DB) || "";
    }
    const hasCustomOrSelfFetch = Boolean(options?.dispatchFetch || env.SELF);
    const loopbackBlocked =
      !hasCustomOrSelfFetch && isPersistableWorkerOrigin(resolvedOrigin)
        ? await isContinuationLoopbackBlocked(env.DB, resolvedOrigin)
        : false;
    if (hasCustomOrSelfFetch || (isPersistableWorkerOrigin(resolvedOrigin) && !loopbackBlocked)) {
      const originForDispatch = isPersistableWorkerOrigin(resolvedOrigin)
        ? resolvedOrigin
        : "https://worker.internal";
      const fetchForDispatch =
        options?.dispatchFetch || (env.SELF ? env.SELF.fetch.bind(env.SELF) : undefined);
      effectiveDispatchContinuation = createContinuationDispatcher(
        env.DB,
        originForDispatch,
        fetchForDispatch,
        { trackLoopbackBlock: !env.SELF }
      );
    }
  }

  // 0. Run tiered AI health maintenance (deferring probes whenever jobs are queued/active)
  //    and recover eligible waiting_for_provider / queued / stalled jobs
  const aiMaintenance = await runScheduledAiMaintenance(env, now, {
    maxProbes: 2,
    skipProbingIfPendingJobs: true,
  }).catch(async (err) => {
    const errMsg = redactSensitiveString(String((err as any)?.message || err));
    console.error(JSON.stringify({ event: "CRON_AI_MAINTENANCE_ERROR", error: errMsg }));
    await recordActivityLog(env.DB, {
      severity: "WARNING",
      category: "ai_provider",
      action: "cron_ai_maintenance_error",
      description: `خطا در بررسی دوره‌ای سلامت مدل‌ها: ${errMsg.slice(0, 260)}`,
      status: "warning",
      errorCode: "CRON_AI_MAINTENANCE_ERROR",
    }).catch(() => {});
    return {
      discoveryRan: false,
      discoveredProviders: 0,
      probedModelsCount: 0,
      recoveredHealthyCount: 0,
    };
  });
  const heavyMaintenanceFetches = aiMaintenance.discoveryRan || aiMaintenance.probedModelsCount >= 3;
  const waitingRecovery = await recoverWaitingJobs(env, {
    now,
    dispatchContinuation: effectiveDispatchContinuation,
    preferContinuationDispatch: true,
    skipInlineExecution: heavyMaintenanceFetches,
    runPipelineFn: runArticleJobPipeline,
  }).catch(async (err) => {
    const errMsg = redactSensitiveString(String((err as any)?.message || err));
    console.error(JSON.stringify({ event: "CRON_RECOVERY_ERROR", error: errMsg }));
    await recordActivityLog(env.DB, {
      severity: "ERROR",
      category: "retry",
      action: "cron_recovery_error",
      description: `خطا در بازیابی خودکار کارهای در انتظار: ${errMsg.slice(0, 260)}`,
      status: "failed",
      errorCode: "CRON_RECOVERY_ERROR",
    }).catch(() => {});
    return { waitingJobsChecked: 0, waitingJobsResumed: 0, resumedJobIds: [] as string[] };
  });

  // 1. Evaluate Automatic Weekly Performance Review & Retention Cleanup
  const weeklyTick = await evaluateWeeklyReportCron(env.DB, now).catch(() => ({
    generated: false,
    reason: "Weekly report evaluation error",
    reportId: undefined,
  }));

  // 1b. Evaluate Scheduled Database Storage Cleanup & Growth Monitoring (if migration 0010 applied)
  const storageCleanupTick = await evaluateScheduledCleanupCron(env.DB, now).catch(() => ({
    executed: false,
    reason: "Storage cleanup evaluation error",
  }));

  const settings = await env.DB
    .prepare("SELECT * FROM automation_settings WHERE id = 'default'")
    .first<ScheduleSettingsRow>();
  if (!settings) {
    return {
      dispatched: false,
      reason: "Missing automation settings",
      weeklyReportGenerated: weeklyTick.generated,
      weeklyReportId: weeklyTick.reportId,
      aiMaintenance,
      waitingRecovery,
      storageCleanup: storageCleanupTick,
    };
  }

  const tz = settings.timezone || "Asia/Tehran";
  const nowIso = now.toISOString();
  const [counts, activeSlotsRes] = await Promise.all([
    getScheduleCounts(env.DB, now, tz),
    env.DB
      .prepare("SELECT value_hash FROM service_tokens WHERE token_type = 'cron_slot' AND expires_at > ?")
      .bind(nowIso)
      .all<{ value_hash: string }>()
      .catch(() => ({ results: [] as Array<{ value_hash: string }> })),
  ]);
  const dispatchedSlotKeys = new Set((activeSlotsRes.results || []).map((r) => String(r.value_hash)));
  const evalRes = evaluateScheduleAt(settings, now, { ...counts, dispatchedSlotKeys });

  if (settings.skip_next_run && evalRes.reason.includes("Skipped next run")) {
    await env.DB
      .prepare("UPDATE automation_settings SET skip_next_run = 0, next_run_at = ?, updated_at = datetime('now') WHERE id = 'default'")
      .bind(evalRes.nextRunAtIso)
      .run();
    return {
      dispatched: false,
      reason: evalRes.reason,
      weeklyReportGenerated: weeklyTick.generated,
      weeklyReportId: weeklyTick.reportId,
      aiMaintenance,
      waitingRecovery,
      storageCleanup: storageCleanupTick,
    };
  }

  if (!evalRes.shouldDispatch) {
    if (settings.is_enabled && evalRes.nextRunAtIso && evalRes.nextRunAtIso !== settings.next_run_at) {
      await env.DB
        .prepare("UPDATE automation_settings SET next_run_at = ?, updated_at = datetime('now') WHERE id = 'default'")
        .bind(evalRes.nextRunAtIso)
        .run()
        .catch(() => {});
    }
    return {
      dispatched: false,
      reason: evalRes.reason,
      weeklyReportGenerated: weeklyTick.generated,
      weeklyReportId: weeklyTick.reportId,
      aiMaintenance,
      waitingRecovery,
      storageCleanup: storageCleanupTick,
    };
  }

  // 2. If author_session mode is active, validate/refresh Dentalfy author session before dispatching
  const activeAuthMode = await resolveActiveDentalfyAuthMode(env);
  if (activeAuthMode === "author_session") {
    try {
      await ensureActiveAuthorSession(env, false);
    } catch (err: any) {
      const msg = redactSensitiveString(String(err?.message || "Author authentication failed during scheduled run"));
      await env.DB
        .prepare("UPDATE automation_settings SET is_paused = 1, updated_at = datetime('now') WHERE id = 'default'")
        .run();
      await recordActivityLog(env.DB, {
        severity: "CRITICAL",
        category: "auth",
        action: "scheduled_author_auth_failed",
        description: `زمان‌بندی خودکار به دلیل خطای احراز هویت نویسنده متوقف شد: ${msg}`,
        status: "failed",
        errorCode: "SCHEDULED_AUTH_FAILED",
      }).catch(() => {});
      return {
        dispatched: false,
        reason: `Paused scheduled run due to author auth failure: ${msg}`,
        weeklyReportGenerated: weeklyTick.generated,
        weeklyReportId: weeklyTick.reportId,
        aiMaintenance,
        waitingRecovery,
        storageCleanup: storageCleanupTick,
      };
    }
  }

  // Idempotent cron dispatch slot lock in D1 so duplicate cron events never double-dispatch
  const existingSlot = await env.DB
    .prepare("SELECT id FROM service_tokens WHERE value_hash = ?")
    .bind(`cron:${evalRes.dispatchSlotKey}`)
    .first();
  if (existingSlot) {
    return {
      dispatched: false,
      reason: `Cron slot ${evalRes.dispatchSlotKey} already dispatched`,
      weeklyReportGenerated: weeklyTick.generated,
      weeklyReportId: weeklyTick.reportId,
      aiMaintenance,
      waitingRecovery,
      storageCleanup: storageCleanupTick,
    };
  }

  await env.DB
    .prepare("DELETE FROM service_tokens WHERE token_type = 'cron_slot' AND expires_at <= ?")
    .bind(nowIso)
    .run()
    .catch(() => {});

  await env.DB
    .prepare("INSERT INTO service_tokens (id, token_type, value_hash, expires_at) VALUES (?, 'cron_slot', ?, ?)")
    .bind(crypto.randomUUID(), `cron:${evalRes.dispatchSlotKey}`, new Date(now.getTime() + 48 * 3600_000).toISOString())
    .run();

  const fullSettings = await env.DB
    .prepare("SELECT default_submission_status, auto_publish_enabled FROM automation_settings WHERE id = 'default'")
    .first<{ default_submission_status: string; auto_publish_enabled: number }>()
    .catch(() => null);

  const scheduledSubStatus =
    fullSettings?.default_submission_status === "draft"
      ? "draft"
      : fullSettings?.default_submission_status === "published" && Boolean(fullSettings?.auto_publish_enabled)
      ? "published"
      : "pending";

  const genDefaultsKv = await env.DB
    .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'generation_defaults'")
    .first<{ value_json: string }>()
    .catch(() => null);
  let scheduledEnableImages = true;
  let scheduledDepth: ArticleLength = "deep";
  let scheduledTargetWordCount: number | undefined;
  let scheduledFormat: ArticleFormat = "comprehensive_guide";
  let scheduledAudience: string | undefined;
  if (genDefaultsKv?.value_json) {
    try {
      const parsedGen = JSON.parse(genDefaultsKv.value_json) as {
        enableImages?: boolean;
        defaultDepth?: string;
        defaultWordCount?: number;
        defaultFormat?: ArticleFormat;
        defaultAudience?: string;
      };
      if (parsedGen.enableImages === false) scheduledEnableImages = false;
      if (
        typeof parsedGen.defaultDepth === "string" &&
        ["short", "standard", "detailed", "deep", "comprehensive"].includes(parsedGen.defaultDepth.trim())
      ) {
        scheduledDepth = parsedGen.defaultDepth.trim() as ArticleLength;
      }
      if (typeof parsedGen.defaultWordCount === "number" && parsedGen.defaultWordCount > 0) {
        scheduledTargetWordCount = parsedGen.defaultWordCount;
      }
      if (typeof parsedGen.defaultFormat === "string" && parsedGen.defaultFormat.trim()) {
        scheduledFormat = parsedGen.defaultFormat.trim() as ArticleFormat;
      }
      if (typeof parsedGen.defaultAudience === "string" && parsedGen.defaultAudience.trim()) {
        scheduledAudience = parsedGen.defaultAudience.trim();
      }
    } catch {
      // keep defaults
    }
  }

  const jobId = await createArticleJob(env.DB, {
    triggerType: "scheduled",
    articleFormat: scheduledFormat,
    contentDepth: scheduledDepth,
    targetWordCount: scheduledTargetWordCount,
    targetAudience: scheduledAudience,
    enableImages: scheduledEnableImages,
    requestedSubmissionStatus: scheduledSubStatus,
  });

  await recordActivityLog(env.DB, {
    severity: "INFO",
    category: "scheduler",
    action: "scheduled_job_dispatched",
    description: `اجرای زمان‌بندی‌شده با شناسه ${jobId} آغاز شد (${evalRes.reason}).`,
    status: "info",
    jobId,
  }).catch(() => {});

  await env.DB
    .prepare("UPDATE automation_settings SET last_run_at = ?, next_run_at = ?, updated_at = datetime('now') WHERE id = 'default'")
    .bind(nowIso, evalRes.nextRunAtIso)
    .run();

  if (env.ARTICLE_QUEUE) {
    await env.ARTICLE_QUEUE.send({ jobId });
  } else if (heavyMaintenanceFetches && effectiveDispatchContinuation) {
    let dispatchedScheduled = false;
    try {
      await effectiveDispatchContinuation({
        jobId,
        nextStepName: "topic_selection",
        hop: 0,
        queueId: null,
        triggerSource: "scheduled_cron",
      });
      dispatchedScheduled = true;
    } catch (err) {
      dispatchedScheduled = false;
      const errMsg = redactSensitiveString(String((err as any)?.message || err));
      console.error(JSON.stringify({ event: "SCHEDULED_DISPATCH_FAILED", jobId, error: errMsg }));
      await recordActivityLog(env.DB, {
        severity: "WARNING",
        category: "scheduler",
        action: "scheduled_dispatch_failed",
        description: `ارسال درخواست ادامه برای کار زمان‌بندی‌شده ${jobId} ناموفق بود؛ Cron بعدی ادامه را بر عهده می‌گیرد: ${errMsg.slice(0, 240)}`,
        status: "warning",
        jobId,
        errorCode: "SCHEDULED_DISPATCH_FAILED",
      }).catch(() => {});
    }
    if (!dispatchedScheduled && !aiMaintenance.discoveryRan && aiMaintenance.probedModelsCount < 3) {
      await runArticleJobPipeline({
        env,
        jobId,
        maxStepsPerInvocation: undefined,
        maxInvocationDurationMs: 22_000,
        triggerSource: "scheduled_cron",
        dispatchContinuation: undefined,
      });
    }
  } else if (heavyMaintenanceFetches) {
    // AI maintenance already consumed significant subrequests in this Cron tick and no continuation dispatcher is available;
    // keep the new job cleanly queued so the next 0-probe Cron tick executes it with full subrequest budget.
  } else {
    let dispatchedCleanly = false;
    if (effectiveDispatchContinuation && aiMaintenance.probedModelsCount > 0) {
      try {
        await effectiveDispatchContinuation({
          jobId,
          nextStepName: "topic_selection",
          hop: 0,
          queueId: null,
          triggerSource: "scheduled_cron",
        });
        dispatchedCleanly = true;
      } catch (err) {
        dispatchedCleanly = false;
        const errMsg = redactSensitiveString(String((err as any)?.message || err));
        console.error(JSON.stringify({ event: "SCHEDULED_DISPATCH_FAILED", jobId, error: errMsg }));
        await recordActivityLog(env.DB, {
          severity: "WARNING",
          category: "scheduler",
          action: "scheduled_dispatch_failed",
          description: `ارسال درخواست ادامه برای کار زمان‌بندی‌شده ${jobId} ناموفق بود؛ اجرای مستقیم جایگزین می‌شود: ${errMsg.slice(0, 240)}`,
          status: "warning",
          jobId,
          errorCode: "SCHEDULED_DISPATCH_FAILED",
        }).catch(() => {});
      }
    }
    if (!dispatchedCleanly) {
      const canContInScheduled = Boolean(effectiveDispatchContinuation) && aiMaintenance.probedModelsCount === 0;
      await runArticleJobPipeline({
        env,
        jobId,
        maxStepsPerInvocation: canContInScheduled ? 2 : undefined,
        maxInvocationDurationMs: 25_000,
        triggerSource: "scheduled_cron",
        dispatchContinuation: canContInScheduled ? effectiveDispatchContinuation : undefined,
      });
    }
  }

  return {
    dispatched: true,
    reason: evalRes.reason,
    jobId,
    weeklyReportGenerated: weeklyTick.generated,
    weeklyReportId: weeklyTick.reportId,
    aiMaintenance,
    waitingRecovery,
    storageCleanup: storageCleanupTick,
  };
}
