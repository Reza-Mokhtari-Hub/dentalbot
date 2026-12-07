import {
  detectAndRecoverStalledJobs,
  processQueuedJobs,
  verifyOrRecoverJobSubmission,
} from "../jobs/pipeline.ts";
import { recordActivityLog } from "../logging/logger.ts";
import type { WorkerEnv } from "../types.ts";
import { getAiOrchestrationConfig, hasTable } from "./config.ts";
import { discoverAllProviders } from "./discovery.ts";
import type { AdapterFactory } from "./orchestrator.ts";
import { selectModelCandidatesForTask } from "./selection.ts";
import { runModelHealthTest } from "./testing.ts";
import { isKnownTaskKey } from "./tasks.ts";

export interface MaintenanceSummary {
  discoveryRan: boolean;
  discoveredProviders: number;
  probedModelsCount: number;
  recoveredHealthyCount: number;
  waitingJobsChecked: number;
  waitingJobsResumed: number;
  resumedJobIds: string[];
  stalledChecked?: number;
  stalledRecovered?: number;
  recoveredStalledJobIds?: string[];
  queuedProcessed?: number;
}

export async function runScheduledAiMaintenance(
  env: WorkerEnv,
  now = new Date(),
  options?: { force?: boolean; adapterFactory?: AdapterFactory }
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
  const discoveryDue =
    options?.force ||
    !lastDiscoveryIso ||
    now.getTime() - Date.parse(lastDiscoveryIso) >= config.maintenance.discoveryIntervalHours * 3600_000;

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

  if (hasMh) {
    const nowIso = now.toISOString();
    const unknownCutoff = new Date(now.getTime() - config.maintenance.unknownRecheckMinutes * 60_000).toISOString();
    const healthyCutoff = new Date(now.getTime() - config.maintenance.healthyRecheckHours * 3600_000).toISOString();

    // Tiered bounded checks (max 4 probes per cron tick to protect free quotas):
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
           CASE
             WHEN mh.circuit_state = 'open' THEN 1
             WHEN mh.quota_state = 'QUOTA_EXHAUSTED' THEN 2
             WHEN mh.health_status = 'unknown' THEN 3
             ELSE 4
           END ASC
         LIMIT 4`
      )
      .bind(nowIso, nowIso, unknownCutoff, healthyCutoff)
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

  return {
    discoveryRan,
    discoveredProviders,
    probedModelsCount,
    recoveredHealthyCount,
  };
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
    runPipelineFn: canDispatchIsolated ? undefined : params.runPipelineFn,
  }).catch((err) => {
    console.error(JSON.stringify({ event: "MAINTENANCE_STALLED_RECOVERY_ERROR", error: String(err) }));
    return {
      checkedCount: 0,
      recoveredCount: 0,
      recoveredJobIds: [] as string[],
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
          maxInvocationDurationMs: 24_000,
          adapterFactory: params.adapterFactory,
          dispatchContinuation: params.dispatchContinuation,
          preferContinuationDispatch: params.preferContinuationDispatch ?? true,
          runPipelineFn: params.runPipelineFn,
        }).catch((err) => {
          console.error(JSON.stringify({ event: "MAINTENANCE_QUEUED_PROCESS_ERROR", error: String(err) }));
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
    return {
      waitingJobsChecked: 0,
      waitingJobsResumed: 0,
      resumedJobIds: [],
      stalledChecked: stalledRes.checkedCount,
      stalledRecovered: stalledRes.recoveredCount,
      recoveredStalledJobIds: stalledRes.recoveredJobIds,
      queuedProcessed: queuedRes.queuedProcessed,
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

    if (params.dispatchContinuation) {
      await params
        .dispatchContinuation({
          jobId: job.id,
          nextStepName: job.current_stage || "topic_selection",
          hop: 1,
          queueId: null,
          triggerSource: "waiting_recovery",
        })
        .catch(() => {});
    } else if (!params.skipInlineExecution) {
      await params.runPipelineFn({
        env,
        jobId: job.id,
        adapterFactory: params.adapterFactory,
        dispatchContinuation: params.dispatchContinuation,
      });
    }
  }

  return {
    waitingJobsChecked: waitingRows.results.length,
    waitingJobsResumed,
    resumedJobIds,
    stalledChecked: stalledRes.checkedCount,
    stalledRecovered: stalledRes.recoveredCount,
    recoveredStalledJobIds: stalledRes.recoveredJobIds,
    queuedProcessed: queuedRes.queuedProcessed,
  };
}
