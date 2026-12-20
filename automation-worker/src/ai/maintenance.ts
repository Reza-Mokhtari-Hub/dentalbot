import {
  detectAndRecoverStalledJobs,
  processQueuedJobs,
  verifyOrRecoverJobSubmission,
} from "../jobs/pipeline.ts";
import { recordActivityLog } from "../logging/logger.ts";
import type { WorkerEnv } from "../types.ts";
import { getAiOrchestrationConfig, hasTable } from "./config.ts";
import { discoverAllProviders } from "./discovery.ts";
import { parseDbUtc } from "./health.ts";
import type { AdapterFactory } from "./orchestrator.ts";
import { evaluateStoredTaskPlansHealth, PLAN_REVIEW_CONSECUTIVE_FAILURES_THRESHOLD } from "./planHealth.ts";
import { selectModelCandidatesForTask } from "./selection.ts";
import { runModelHealthTest } from "./testing.ts";
import { isKnownTaskKey } from "./tasks.ts";

export { evaluateStoredTaskPlansHealth, PLAN_REVIEW_CONSECUTIVE_FAILURES_THRESHOLD };

export interface MaintenanceSummary {
  discoveryRan: boolean;
  discoveredProviders: number;
  probedModelsCount: number;
  recoveredHealthyCount: number;
  plansFlaggedNeedsReview?: number;
  flaggedPlanTaskKeys?: string[];
  waitingJobsChecked: number;
  waitingJobsResumed: number;
  resumedJobIds: string[];
  stalledChecked?: number;
  stalledRecovered?: number;
  recoveredStalledJobIds?: string[];
  queuedProcessed?: number;
  needsReviewEscalatedCount?: number;
  needsReviewJobIds?: string[];
}

export async function runScheduledAiMaintenance(
  env: WorkerEnv,
  now = new Date(),
  options?: {
    force?: boolean;
    adapterFactory?: AdapterFactory;
    maxProbes?: number;
    skipProbingIfPendingJobs?: boolean;
  }
): Promise<Omit<MaintenanceSummary, "waitingJobsChecked" | "waitingJobsResumed" | "resumedJobIds">> {
  const db = env.DB;
  const config = await getAiOrchestrationConfig(db);
  const hasKv = await hasTable(db, "bot_kv_settings");
  const hasMh = await hasTable(db, "model_health");

  let lastDiscoveryIso: string | null = null;
  if (hasKv) {
    const kv = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'ai_maintenance_state'")
      .first<{ value_json: string }>();
    if (kv?.value_json) {
      try {
        lastDiscoveryIso = JSON.parse(kv.value_json).lastDiscoveryAt || null;
      } catch {
        lastDiscoveryIso = null;
      }
    }
  }

  let discoveryRan = false;
  let discoveredProviders = 0;
  const lastDiscoveryMs = parseDbUtc(lastDiscoveryIso);
  const discoveryDue =
    options?.force ||
    lastDiscoveryMs === null ||
    now.getTime() - lastDiscoveryMs >= config.maintenance.discoveryIntervalHours * 3600_000;

  if (discoveryDue) {
    const disc = await discoverAllProviders(env, { adapterFactory: options?.adapterFactory });
    discoveryRan = true;
    discoveredProviders = disc.succeededProviders;
    if (hasKv) {
      await db
        .prepare(
          `INSERT INTO bot_kv_settings (key, value_json, updated_at)
           VALUES ('ai_maintenance_state', ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
        )
        .bind(JSON.stringify({ lastDiscoveryAt: now.toISOString() }))
        .run();
    }
  }

  let probedModelsCount = 0;
  let recoveredHealthyCount = 0;

  const requestedMaxProbes =
    typeof options?.maxProbes === "number" ? Math.max(0, Math.min(4, Math.floor(options.maxProbes))) : 2;
  let effectiveMaxProbes = requestedMaxProbes;

  if (options?.skipProbingIfPendingJobs && !options?.force && effectiveMaxProbes > 0) {
    const pendingRow = await db
      .prepare(
        `SELECT COUNT(*) as cnt FROM article_jobs
         WHERE status IN ('queued', 'planning', 'researching', 'outlining', 'writing', 'reviewing', 'revising', 'quality_check', 'submitting', 'running')`
      )
      .first<{ cnt: number }>()
      .catch(() => null);
    if (pendingRow && Number(pendingRow.cnt || 0) > 0) {
      effectiveMaxProbes = 0;
    }
  }

  if (hasMh && effectiveMaxProbes > 0) {
    const nowIso = now.toISOString();
    const unknownCutoff = new Date(now.getTime() - config.maintenance.unknownRecheckMinutes * 60_000).toISOString();
    const healthyCutoff = new Date(now.getTime() - config.maintenance.healthyRecheckHours * 3600_000).toISOString();

    const hasPrefs = await hasTable(db, "task_model_preferences");
    const prefOrderExpr = hasPrefs
      ? `CASE WHEN EXISTS (
             SELECT 1 FROM task_model_preferences tmp
             WHERE tmp.provider_id = mh.provider_id
               AND tmp.model_id = mh.model_id
               AND tmp.is_enabled = 1
               AND tmp.preference_mode IN ('pinned', 'preferred', 'fallback')
           ) THEN 0 ELSE 1 END ASC,`
      : "";

    // Tiered bounded checks (default max 2 probes per cron tick so Cron stays well within Worker wall-clock budget):
    // Stored preferred models are prioritized first so rank-1 degradation is detected promptly.
    // Priority 1: Expired cooldown / quota reset pending
    // Priority 2: Unknown models never tested
    // Priority 3: Stale healthy models
    const candidates = await db
      .prepare(
        `SELECT mh.provider_id, mh.model_id, mh.health_status, mh.quota_state, mh.cooldown_until, mh.reset_at, mh.last_tested_at
         FROM model_health mh
         JOIN provider_models pm ON pm.provider_id = mh.provider_id AND pm.model_id = mh.model_id
         JOIN providers p ON p.id = mh.provider_id
         LEFT JOIN provider_health ph ON ph.provider_id = p.id
         WHERE p.is_enabled = 1
           AND pm.is_enabled = 1
           AND mh.is_archived = 0
           AND mh.is_deprecated = 0
           AND COALESCE(mh.health_status, 'unknown') != 'deprecated'
           AND COALESCE(pm.health_status, 'unknown') != 'deprecated'
           AND COALESCE(pm.supports_embeddings, 0) = 0
           AND COALESCE(ph.status, 'unknown') != 'configuration_missing'
           AND mh.audit_classification NOT IN ('AUTHENTICATION_FAILED', 'INVALID_CONFIGURATION', 'CONFIGURATION_MISSING', 'MODEL_NOT_FOUND', 'MODEL_DEPRECATED', 'MODEL_DUPLICATE')
           AND (
             (mh.circuit_state = 'open' AND (mh.cooldown_until IS NULL OR mh.cooldown_until <= ?))
             OR (mh.quota_state = 'QUOTA_EXHAUSTED' AND (mh.reset_at IS NULL OR mh.reset_at <= ?))
             OR (mh.health_status = 'unknown' AND (mh.last_tested_at IS NULL OR mh.last_tested_at <= ?))
             OR (mh.health_status = 'healthy' AND mh.last_tested_at IS NOT NULL AND mh.last_tested_at <= ?)
           )
         ORDER BY
           ${prefOrderExpr}
           CASE
             WHEN mh.circuit_state = 'open' THEN 1
             WHEN mh.quota_state = 'QUOTA_EXHAUSTED' THEN 2
             WHEN mh.health_status = 'unknown' THEN 3
             ELSE 4
           END ASC
         LIMIT ?`
      )
      .bind(nowIso, nowIso, unknownCutoff, healthyCutoff, effectiveMaxProbes)
      .all<{ provider_id: string; model_id: string; health_status: string }>();

    for (const c of candidates.results) {
      const res = await runModelHealthTest(env, c.provider_id, c.model_id, {
        forceFresh: true,
        adapterFactory: options?.adapterFactory,
      });
      probedModelsCount++;
      if (res.status === "PASSED" && c.health_status !== "healthy") {
        recoveredHealthyCount++;
      }
    }
  }

  const planHealth = await evaluateStoredTaskPlansHealth(db, { now }).catch(() => ({
    evaluatedCount: 0,
    flaggedTaskKeys: [] as string[],
    newlyFlaggedTaskKeys: [] as string[],
    clearedTaskKeys: [] as string[],
  }));

  return {
    discoveryRan,
    discoveredProviders,
    probedModelsCount,
    recoveredHealthyCount,
    plansFlaggedNeedsReview: planHealth.flaggedTaskKeys.length,
    flaggedPlanTaskKeys: planHealth.flaggedTaskKeys,
  };
}

export async function escalateNeedsReviewJobs(
  env: WorkerEnv,
  options?: {
    now?: Date;
    waitingMaxAgeMinutes?: number;
    failedGraceMinutes?: number;
    excludeJobIds?: Iterable<string>;
  }
): Promise<{ escalatedCount: number; escalatedJobIds: string[] }> {
  const db = env.DB;
  const now = options?.now || new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const waitingMaxAgeMs = Math.max(0, Number(options?.waitingMaxAgeMinutes ?? 360)) * 60_000;
  const failedGraceMs = Math.max(0, Number(options?.failedGraceMinutes ?? 30)) * 60_000;
  const excluded = new Set<string>(options?.excludeJobIds || []);

  const colRows = await db
    .prepare("PRAGMA table_info(article_jobs)")
    .all<{ name: string }>()
    .catch(() => ({ results: [] as Array<{ name: string }> }));
  const colSet = new Set((colRows.results || []).map((c) => String(c.name || "")));
  const hasNeedsReviewCols = colSet.has("needs_review_reason") && colSet.has("needs_review_at");
  const hasRetryCols = colSet.has("retry_count");
  const hasLastErrCol = colSet.has("last_error_code");
  const hasNotifTable = await hasTable(db, "notification_events").catch(() => false);

  const selectCols = [
    "id",
    "status",
    "title",
    "error_summary",
    "updated_at",
    "created_at",
    hasRetryCols ? "retry_count" : "0 as retry_count",
    hasLastErrCol ? "last_error_code" : "NULL as last_error_code",
  ].join(", ");

  const rows = await db
    .prepare(
      `SELECT ${selectCols}
       FROM article_jobs
       WHERE status IN ('waiting_for_provider', 'failed', 'failed_quality_threshold', 'submission_verification_failed', 'submission_failed')
       ORDER BY updated_at ASC
       LIMIT 25`
    )
    .all<{
      id: string;
      status: string;
      title: string | null;
      error_summary: string | null;
      updated_at: string | null;
      created_at: string | null;
      retry_count: number | null;
      last_error_code: string | null;
    }>()
    .catch(() => ({ results: [] }));

  const escalatedJobIds: string[] = [];

  for (const job of rows.results || []) {
    if (excluded.has(job.id)) continue;
    const refMs = parseDbUtc(job.updated_at) ?? parseDbUtc(job.created_at) ?? nowMs;
    const ageMs = Math.max(0, nowMs - refMs);

    let shouldEscalate = false;
    let reason = "";

    if (job.status === "waiting_for_provider") {
      if (ageMs >= waitingMaxAgeMs) {
        shouldEscalate = true;
        reason = "توقف طولانی در وضعیت انتظار برای مدل یا سهمیه بدون بازیابی خودکار؛ نیازمند بررسی انسانی.";
      }
    } else if (
      Number(job.retry_count || 0) >= 1 ||
      job.last_error_code === "MAX_CONTINUATION_HOPS_EXCEEDED" ||
      ageMs >= failedGraceMs
    ) {
      shouldEscalate = true;
      if (job.status === "failed_quality_threshold") {
        reason =
          (job.error_summary && job.error_summary.trim()) ||
          "مقاله در گیت کیفیت متوقف شد و پس از تلاش‌های مجاز نیازمند بررسی انسانی است.";
      } else {
        reason =
          (job.error_summary && job.error_summary.trim()) ||
          "خطای تکرارشونده در پردازش خودکار کار؛ نیازمند بررسی و تصمیم انسانی.";
      }
    }

    if (!shouldEscalate) continue;
    const cleanReason = reason.slice(0, 600);

    if (hasNeedsReviewCols) {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'needs_review',
               needs_review_reason = ?,
               needs_review_at = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               updated_at = datetime('now')
           WHERE id = ? AND status != 'needs_review'`
        )
        .bind(cleanReason, nowIso, job.id)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'needs_review',
               lease_owner = NULL,
               lease_expires_at = NULL,
               updated_at = datetime('now')
           WHERE id = ? AND status != 'needs_review'`
        )
        .bind(job.id)
        .run();
    }

    await db
      .prepare(
        `INSERT INTO job_logs (id, job_id, level, category, error_type, message, details_json)
         VALUES (?, ?, 'warn', 'maintenance', 'needs_review', ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        job.id,
        `کار به وضعیت نیازمند بررسی انسانی منتقل شد: ${cleanReason}`,
        JSON.stringify({ previousStatus: job.status, escalatedAt: nowIso })
      )
      .run()
      .catch(() => {});

    if (hasNotifTable) {
      await db
        .prepare(
          `INSERT INTO notification_events (id, type, severity, title, message, related_job_id)
           VALUES (?, 'needs_review', 'warning', ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          `نیازمند بررسی انسانی: ${job.title || job.id}`,
          cleanReason,
          job.id
        )
        .run()
        .catch(() => {});
    }

    await recordActivityLog(db, {
      severity: "WARNING",
      category: "retry",
      action: "job_escalated_needs_review",
      description: `کار ${job.id} به دلیل «${cleanReason}» به وضعیت نیازمند بررسی انسانی (needs_review) منتقل شد.`,
      status: "warning",
      jobId: job.id,
      details: { previousStatus: job.status, reason: cleanReason },
    }).catch(() => {});

    escalatedJobIds.push(job.id);
  }

  return { escalatedCount: escalatedJobIds.length, escalatedJobIds };
}

export async function recoverWaitingJobs(
  env: WorkerEnv,
  params: {
    now?: Date;
    staleThresholdMs?: number;
    adapterFactory?: AdapterFactory;
    dispatchContinuation?: (req: {
      jobId: string;
      nextStepName: string;
      hop: number;
      queueId: string | null;
      triggerSource: string;
    }) => Promise<void>;
    preferContinuationDispatch?: boolean;
    skipInlineExecution?: boolean;
    runPipelineFn: (args: {
      env: WorkerEnv;
      jobId: string;
      adapterFactory?: AdapterFactory;
      maxInvocationDurationMs?: number;
      dispatchContinuation?: (req: {
        jobId: string;
        nextStepName: string;
        hop: number;
        queueId: string | null;
        triggerSource: string;
      }) => Promise<void>;
    }) => Promise<unknown>;
  }
): Promise<{
  waitingJobsChecked: number;
  waitingJobsResumed: number;
  resumedJobIds: string[];
  stalledChecked: number;
  stalledRecovered: number;
  recoveredStalledJobIds: string[];
  queuedProcessed: number;
  needsReviewEscalatedCount: number;
  needsReviewJobIds: string[];
}> {
  const db = env.DB;
  const now = params.now || new Date();
  const nowIso = now.toISOString();
  const canDispatchIsolated = Boolean(env.ARTICLE_QUEUE || params.dispatchContinuation);

  // 1. Detect and safely recover any jobs stuck in running/active states with expired lease / stale heartbeat
  const stalledRes = await detectAndRecoverStalledJobs(env, {
    now,
    staleThresholdMs: params.staleThresholdMs,
    autoResume: !params.skipInlineExecution || canDispatchIsolated,
    adapterFactory: params.adapterFactory,
    dispatchContinuation: params.dispatchContinuation,
    runPipelineFn: params.skipInlineExecution ? undefined : params.runPipelineFn,
  }).catch(async (err) => {
    const errMsg = String((err as any)?.message || err);
    console.error(JSON.stringify({ event: "MAINTENANCE_STALLED_RECOVERY_ERROR", error: errMsg }));
    await recordActivityLog(db, {
      severity: "ERROR",
      category: "retry",
      action: "stalled_recovery_error",
      description: `خطا در بررسی و بازیابی کارهای متوقف‌شده: ${errMsg.slice(0, 300)}`,
      status: "failed",
      errorCode: "MAINTENANCE_STALLED_RECOVERY_ERROR",
    }).catch(() => {});
    return {
      checkedCount: 0,
      recoveredCount: 0,
      recoveredJobIds: [] as string[],
      dispatchedJobIds: [] as string[],
      skippedActiveCount: 0,
    };
  });

  // 2. Continue any queued jobs yielded cleanly between pipeline steps
  const queuedRes =
    params.skipInlineExecution && !canDispatchIsolated
      ? { queuedFound: 0, queuedProcessed: 0, jobIds: [] as string[] }
      : await processQueuedJobs(env, {
          now,
          limit: canDispatchIsolated ? 3 : 1,
          maxInvocationDurationMs: canDispatchIsolated ? 25_000 : 35_000,
          excludeJobIds: stalledRes.dispatchedJobIds,
          adapterFactory: params.adapterFactory,
          dispatchContinuation: params.dispatchContinuation,
          preferContinuationDispatch: params.preferContinuationDispatch ?? true,
          skipInlineFallback: params.skipInlineExecution,
          runPipelineFn: params.runPipelineFn,
        }).catch(async (err) => {
          const errMsg = String((err as any)?.message || err);
          console.error(JSON.stringify({ event: "MAINTENANCE_QUEUED_PROCESS_ERROR", error: errMsg }));
          await recordActivityLog(db, {
            severity: "ERROR",
            category: "retry",
            action: "queued_process_error",
            description: `خطا در پردازش صف کارهای در انتظار: ${errMsg.slice(0, 300)}`,
            status: "failed",
            errorCode: "MAINTENANCE_QUEUED_PROCESS_ERROR",
          }).catch(() => {});
          return { queuedFound: 0, queuedProcessed: 0, jobIds: [] as string[] };
        });

  // 2b. Reconcile any async-accepted / 503-pending submission verification jobs (read-only verification only)
  const pendingVerifyRows = await db
    .prepare(
      `SELECT id FROM article_jobs
       WHERE status = 'submission_pending_verification'
       ORDER BY updated_at ASC
       LIMIT 2`
    )
    .all<{ id: string }>()
    .catch(() => ({ results: [] as Array<{ id: string }> }));

  for (const pv of pendingVerifyRows.results) {
    await verifyOrRecoverJobSubmission(env, pv.id).catch(() => null);
  }

  const settings = await db
    .prepare("SELECT max_concurrent_jobs FROM automation_settings WHERE id = 'default'")
    .first<{ max_concurrent_jobs: number }>();
  const maxConcurrent = Math.max(1, Number(settings?.max_concurrent_jobs || 1));

  const activeRow = await db
    .prepare(
      `SELECT COUNT(*) as cnt FROM article_jobs
       WHERE status NOT IN ('scheduled','completed','submitted','failed','cancelled','paused','waiting_for_provider')
         AND lease_owner IS NOT NULL AND lease_expires_at > ?`
    )
    .bind(nowIso)
    .first<{ cnt: number }>();
  let availableSlots = Math.max(0, maxConcurrent - Number(activeRow?.cnt || 0));

  if (availableSlots === 0) {
    const escalationRes = await escalateNeedsReviewJobs(env, { now }).catch(() => ({
      escalatedCount: 0,
      escalatedJobIds: [] as string[],
    }));
    return {
      waitingJobsChecked: 0,
      waitingJobsResumed: 0,
      resumedJobIds: [],
      stalledChecked: stalledRes.checkedCount,
      stalledRecovered: stalledRes.recoveredCount,
      recoveredStalledJobIds: stalledRes.recoveredJobIds,
      queuedProcessed: queuedRes.queuedProcessed,
      needsReviewEscalatedCount: escalationRes.escalatedCount,
      needsReviewJobIds: escalationRes.escalatedJobIds,
    };
  }

  const hasOrch = await hasTable(db, "job_orchestration_state");
  const waitingRows = hasOrch
    ? await db
        .prepare(
          `SELECT j.id, j.current_stage, jos.current_task_key, jos.next_retry_at
           FROM article_jobs j
           LEFT JOIN job_orchestration_state jos ON jos.job_id = j.id
           WHERE j.status = 'waiting_for_provider'
             AND (j.lease_owner IS NULL OR j.lease_expires_at <= ?)
           ORDER BY j.updated_at ASC
           LIMIT 10`
        )
        .bind(nowIso)
        .all<{ id: string; current_stage: string | null; current_task_key: string | null; next_retry_at: string | null }>()
    : await db
        .prepare(
          `SELECT id, current_stage, NULL as current_task_key, NULL as next_retry_at
           FROM article_jobs
           WHERE status = 'waiting_for_provider'
             AND (lease_owner IS NULL OR lease_expires_at <= ?)
           ORDER BY updated_at ASC
           LIMIT 10`
        )
        .bind(nowIso)
        .all<{ id: string; current_stage: string | null; current_task_key: string | null; next_retry_at: string | null }>();

  let waitingJobsResumed = 0;
  const resumedJobIds: string[] = [];

  for (const job of waitingRows.results) {
    if (availableSlots <= 0) break;

    const retryDue = !job.next_retry_at || job.next_retry_at <= nowIso;
    const taskKey =
      job.current_task_key && isKnownTaskKey(job.current_task_key)
        ? job.current_task_key
        : "article_drafting";

    const plan = await selectModelCandidatesForTask(db, taskKey, {
      now,
      workersAiAvailable: Boolean(env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN)),
    });
    const hasHealthyCandidateNow = plan.candidates.length > 0;

    if (!retryDue && !hasHealthyCandidateNow) {
      continue;
    }
    if (!hasHealthyCandidateNow) {
      continue;
    }

    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'queued', error_summary = NULL, updated_at = datetime('now')
         WHERE id = ? AND status = 'waiting_for_provider'`
      )
      .bind(job.id)
      .run();

    await recordActivityLog(db, {
      severity: "INFO",
      category: "retry",
      action: "waiting_job_auto_recovered",
      description: `جاب در حال انتظار ${job.id} به‌طور خودکار با در دسترس قرار گرفتن مدل سالم از سر گرفته شد.`,
      status: "info",
      jobId: job.id,
    }).catch(() => {});

    availableSlots--;
    waitingJobsResumed++;
    resumedJobIds.push(job.id);

    let dispatchedWaiting = false;
    if (params.dispatchContinuation) {
      try {
        await params.dispatchContinuation({
          jobId: job.id,
          nextStepName: job.current_stage || "topic_selection",
          hop: 1,
          queueId: null,
          triggerSource: "waiting_recovery",
        });
        dispatchedWaiting = true;
      } catch (err) {
        dispatchedWaiting = false;
        const errMsg = String((err as any)?.message || err);
        console.error(JSON.stringify({ event: "WAITING_DISPATCH_FAILED", jobId: job.id, error: errMsg }));
        await recordActivityLog(db, {
          severity: "WARNING",
          category: "retry",
          action: "waiting_dispatch_failed",
          description: `ارسال درخواست ادامه برای کار در انتظار ${job.id} ناموفق بود؛ از اجرای مستقیم یا Cron بعدی استفاده می‌شود: ${errMsg.slice(0, 240)}`,
          status: "warning",
          jobId: job.id,
          errorCode: "WAITING_DISPATCH_FAILED",
        }).catch(() => {});
      }
    }
    if (!dispatchedWaiting && !params.skipInlineExecution) {
      await params
        .runPipelineFn({
          env,
          jobId: job.id,
          adapterFactory: params.adapterFactory,
          maxInvocationDurationMs: 25_000,
          dispatchContinuation: undefined,
        })
        .catch(async (err) => {
          const errMsg = String((err as any)?.message || err);
          await recordActivityLog(db, {
            severity: "ERROR",
            category: "generation",
            action: "waiting_inline_resume_failed",
            description: `خطا در اجرای مجدد کار ${job.id}: ${errMsg.slice(0, 240)}`,
            status: "failed",
            jobId: job.id,
            errorCode: "WAITING_INLINE_RESUME_FAILED",
          }).catch(() => {});
        });
    }
  }

  const escalationRes = await escalateNeedsReviewJobs(env, {
    now,
    excludeJobIds: resumedJobIds,
  }).catch(() => ({ escalatedCount: 0, escalatedJobIds: [] as string[] }));

  return {
    waitingJobsChecked: waitingRows.results.length,
    waitingJobsResumed,
    resumedJobIds,
    stalledChecked: stalledRes.checkedCount,
    stalledRecovered: stalledRes.recoveredCount,
    recoveredStalledJobIds: stalledRes.recoveredJobIds,
    queuedProcessed: queuedRes.queuedProcessed,
    needsReviewEscalatedCount: escalationRes.escalatedCount,
    needsReviewJobIds: escalationRes.escalatedJobIds,
  };
}
