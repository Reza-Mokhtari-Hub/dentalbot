import { hasColumn, hasTable } from "../ai/config.ts";
import {
  checkDentalfySubmissionStatus,
  DentalfyClientError,
  fetchDentalfyCategories,
  fetchDentalfyContentIndex,
  fetchDentalfyMediaLibrary,
  submitArticleToDentalfy,
} from "../dentalfy/client.ts";
import { computeCategoryBalance } from "../editorial/balancing.ts";
import {
  computeShingleSignature,
  evaluateDuplicateContent,
  normalizeEditorialText,
} from "../editorial/dedupe.ts";
import { composeLayeredSystemPrompt } from "../editorial/prompts.ts";
import { evaluateArticleQuality } from "../editorial/quality.ts";
import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import {
  AllProvidersUnavailableError,
  executeWithFailover,
  runWithStepTimeout,
  type AdapterFactory,
  type OrchestrationProgressEvent,
} from "../providers/router.ts";
import { gatherVerifiedDentalResearch } from "../research/sources.ts";
import { sanitizeUntrustedResearchText } from "../security/crypto.ts";
import type {
  ArticleFormat,
  ArticleLength,
  DentalfyBlock,
  D1DatabaseLike,
  JobStatus,
  QualityWeights,
  StepExecutionState,
  StepExecutionType,
  StepLifecycleEvent,
  VerifiedReference,
  WorkerEnv,
} from "../types.ts";

export interface StartJobOptions {
  triggerType: "manual" | "scheduled";
  categoryId?: string;
  categoryName?: string;
  requestedTopic?: string;
  articleFormat?: ArticleFormat;
  contentDepth?: ArticleLength;
  targetWordCount?: number;
  targetAudience?: string;
  additionalInstructions?: string;
  enableImages?: boolean;
  requestedSubmissionStatus?: "pending" | "draft" | "published";
  scheduledFor?: string;
  topicCandidateId?: string;
}

export interface StepDefinition {
  name: string;
  order: number;
  jobStatus: JobStatus;
  executionType: StepExecutionType;
  defaultTimeoutMs: number;
}

export const STEP_METADATA: Record<string, StepDefinition> = {
  topic_selection: {
    name: "topic_selection",
    order: 1,
    jobStatus: "planning",
    executionType: "ai_model",
    defaultTimeoutMs: 90_000,
  },
  research: {
    name: "research",
    order: 2,
    jobStatus: "researching",
    executionType: "external_research_api",
    defaultTimeoutMs: 45_000,
  },
  research_synthesis: {
    name: "research_synthesis",
    order: 3,
    jobStatus: "researching",
    executionType: "ai_model",
    defaultTimeoutMs: 75_000,
  },
  outlining: {
    name: "outlining",
    order: 4,
    jobStatus: "outlining",
    executionType: "ai_model",
    defaultTimeoutMs: 75_000,
  },
  drafting: {
    name: "drafting",
    order: 5,
    jobStatus: "writing",
    executionType: "ai_model",
    defaultTimeoutMs: 120_000,
  },
  independent_review: {
    name: "independent_review",
    order: 6,
    jobStatus: "reviewing",
    executionType: "ai_model",
    defaultTimeoutMs: 75_000,
  },
  revision: {
    name: "revision",
    order: 7,
    jobStatus: "revising",
    executionType: "ai_model",
    defaultTimeoutMs: 110_000,
  },
  reference_check: {
    name: "reference_check",
    order: 8,
    jobStatus: "checking_references",
    executionType: "local_evaluation",
    defaultTimeoutMs: 30_000,
  },
  duplicate_check: {
    name: "duplicate_check",
    order: 9,
    jobStatus: "checking_duplicates",
    executionType: "database_io",
    defaultTimeoutMs: 30_000,
  },
  quality_evaluation: {
    name: "quality_evaluation",
    order: 10,
    jobStatus: "evaluating_quality",
    executionType: "local_evaluation",
    defaultTimeoutMs: 30_000,
  },
  dentalfy_submission: {
    name: "dentalfy_submission",
    order: 11,
    jobStatus: "submitting",
    executionType: "dentalfy_api",
    defaultTimeoutMs: 45_000,
  },
};

const PIPELINE_STEPS: StepDefinition[] = Object.values(STEP_METADATA).sort((a, b) => a.order - b.order);

export const DEFAULT_LEASE_DURATION_MS = 120_000;
export const DEFAULT_STALE_HEARTBEAT_MS = 180_000;

interface SchemaCapabilities {
  hasStepVisibilityCols: boolean;
  hasJobVisibilityCols: boolean;
}

async function getSchemaCapabilities(db: D1DatabaseLike): Promise<SchemaCapabilities> {
  const [hasStepVisibilityCols, hasJobVisibilityCols] = await Promise.all([
    hasColumn(db, "job_steps", "execution_type"),
    hasColumn(db, "article_jobs", "last_heartbeat_at"),
  ]);
  return { hasStepVisibilityCols, hasJobVisibilityCols };
}

async function logJob(
  db: D1DatabaseLike,
  jobId: string,
  level: "info" | "warn" | "error",
  category: string,
  message: string,
  extra?: { providerId?: string; modelId?: string; errorType?: string; details?: unknown }
) {
  try {
    await db
      .prepare(
        `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        jobId,
        level,
        category,
        extra?.providerId || null,
        extra?.modelId || null,
        extra?.errorType || null,
        redactSensitiveString(message).slice(0, 500),
        extra?.details ? redactSensitiveString(JSON.stringify(extra.details)).slice(0, 2000) : null
      )
      .run();
  } catch {
    // non-fatal log insert
  }
}

async function emitStepEvent(params: {
  db: D1DatabaseLike;
  jobId: string;
  stepKey: string;
  event: StepLifecycleEvent;
  level?: "info" | "warn" | "error";
  executionId?: string;
  workerId?: string;
  providerId?: string;
  modelId?: string;
  durationMs?: number;
  errorCode?: string;
  message?: string;
  details?: Record<string, unknown>;
}) {
  const ts = new Date().toISOString();
  const payload = {
    event: params.event,
    job_id: params.jobId,
    step_key: params.stepKey,
    execution_id: params.executionId || null,
    worker_id: params.workerId || null,
    provider_id: params.providerId || null,
    model_id: params.modelId || null,
    duration_ms: params.durationMs ?? null,
    error_code: params.errorCode || null,
    timestamp: ts,
    ...(params.details || {}),
  };

  await logJob(
    params.db,
    params.jobId,
    params.level || "info",
    `step:${params.stepKey}`,
    params.message || `${params.event} (${params.stepKey})`,
    {
      providerId: params.providerId,
      modelId: params.modelId,
      errorType: params.errorCode || params.event,
      details: payload,
    }
  );
}

async function createNotification(
  db: D1DatabaseLike,
  eventType: string,
  severity: "info" | "warning" | "error" | "success",
  title: string,
  message: string,
  jobId?: string
) {
  try {
    await db
      .prepare(
        `INSERT INTO notification_events (id, event_type, severity, title, message, job_id)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(crypto.randomUUID(), eventType, severity, title, message, jobId || null)
      .run();
  } catch {
    // non-fatal
  }
}

export async function syncCategoriesAndArticleIndex(env: WorkerEnv): Promise<{
  categoriesSynced: number;
  articlesIndexed: number;
  indexAvailable: boolean;
}> {
  const categories = await fetchDentalfyCategories(env);
  let categoriesSynced = 0;

  for (const cat of categories) {
    const id = `cat-${cat._id}`;
    await env.DB
      .prepare(
        `INSERT INTO category_configs (
           id, dentalfy_category_id, dentalfy_name, dentalfy_slug, dentalfy_parent,
           automation_label, is_enabled, target_weight, synced_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, 10, datetime('now'))
         ON CONFLICT(dentalfy_category_id) DO UPDATE SET
           dentalfy_name = excluded.dentalfy_name,
           dentalfy_slug = excluded.dentalfy_slug,
           dentalfy_parent = excluded.dentalfy_parent,
           synced_at = datetime('now')`
      )
      .bind(id, String(cat._id), cat.name, cat.slug, cat.parent || null, cat.name)
      .run();
    categoriesSynced++;
  }

  let articlesIndexed = 0;
  let indexAvailable = false;
  try {
    const articles = await fetchDentalfyContentIndex(env);
    indexAvailable = true;
    for (const a of articles) {
      await env.DB
        .prepare(
          `INSERT INTO article_index (
             post_id, title, slug, normalized_title, category, status, summary,
             tags_json, headings_json, is_ai_generated, published_at, synced_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(post_id) DO UPDATE SET
             title = excluded.title,
             slug = excluded.slug,
             normalized_title = excluded.normalized_title,
             category = excluded.category,
             status = excluded.status,
             summary = excluded.summary,
             tags_json = excluded.tags_json,
             headings_json = excluded.headings_json,
             is_ai_generated = excluded.is_ai_generated,
             published_at = excluded.published_at,
             synced_at = datetime('now')`
        )
        .bind(
          String(a._id),
          a.title,
          a.slug || "",
          normalizeEditorialText(a.normalizedTitle || a.title),
          a.category || "",
          a.status || "published",
          a.summary || "",
          JSON.stringify(a.tags || []),
          JSON.stringify(a.headings || []),
          a.isAiGenerated ? 1 : 0,
          a.publishedAt || a.createdAt || null
        )
        .run();

      await env.DB
        .prepare(
          `INSERT INTO content_fingerprints (
             id, source_type, source_id, title, normalized_title, slug, category_name,
             keywords_json, headings_json, summary, shingle_hash
           ) VALUES (?, 'dentalfy_post', ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_type, source_id) DO UPDATE SET
             title = excluded.title,
             normalized_title = excluded.normalized_title,
             slug = excluded.slug,
             keywords_json = excluded.keywords_json,
             headings_json = excluded.headings_json,
             summary = excluded.summary,
             shingle_hash = excluded.shingle_hash`
        )
        .bind(
          `fp-post-${a._id}`,
          String(a._id),
          a.title,
          normalizeEditorialText(a.normalizedTitle || a.title),
          a.slug || "",
          a.category || "",
          JSON.stringify(a.tags || []),
          JSON.stringify(a.headings || []),
          a.summary || "",
          computeShingleSignature(`${a.title} ${a.summary || ""} ${(a.headings || []).join(" ")}`)
        )
        .run();

      articlesIndexed++;
    }
  } catch {
    indexAvailable = false;
  }

  return { categoriesSynced, articlesIndexed, indexAvailable };
}

export async function createArticleJob(db: D1DatabaseLike, opts: StartJobOptions): Promise<string> {
  const jobId = `job-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const idempotencyKey = `dfy-job-${jobId}`;
  const status: JobStatus = opts.scheduledFor ? "scheduled" : "queued";
  const caps = await getSchemaCapabilities(db);

  await db
    .prepare(
      `INSERT INTO article_jobs (
         id, idempotency_key, trigger_type, status, current_stage,
         category_id, category_name, topic_candidate_id, requested_topic,
         article_format, content_depth, target_word_count, target_audience,
         additional_instructions, enable_images, requested_submission_status, scheduled_for
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      jobId,
      idempotencyKey,
      opts.triggerType,
      status,
      status,
      opts.categoryId || null,
      opts.categoryName || null,
      opts.topicCandidateId || null,
      opts.requestedTopic || null,
      opts.articleFormat || "comprehensive_guide",
      opts.contentDepth || "standard",
      opts.targetWordCount || null,
      opts.targetAudience || "دانشجویان و دندانپزشکان عمومی",
      opts.additionalInstructions || null,
      opts.enableImages === false ? 0 : 1,
      opts.requestedSubmissionStatus === "draft"
        ? "draft"
        : opts.requestedSubmissionStatus === "published"
        ? "published"
        : "pending",
      opts.scheduledFor || null
    )
    .run();

  for (const s of PIPELINE_STEPS) {
    if (caps.hasStepVisibilityCols) {
      await db
        .prepare(
          `INSERT INTO job_steps (
             id, job_id, step_name, step_order, status,
             execution_type, execution_state, updated_at
           ) VALUES (?, ?, ?, ?, 'pending', ?, ?, datetime('now'))`
        )
        .bind(`${jobId}-${s.name}`, jobId, s.name, s.order, s.executionType, s.order === 1 ? "queued" : "waiting")
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO job_steps (id, job_id, step_name, step_order, status)
           VALUES (?, ?, ?, ?, 'pending')`
        )
        .bind(`${jobId}-${s.name}`, jobId, s.name, s.order)
        .run();
    }
  }

  await logJob(db, jobId, "info", "pipeline", `Job created (${opts.triggerType})`);
  await emitStepEvent({
    db,
    jobId,
    stepKey: "topic_selection",
    event: "step_queued",
    message: "Initial step topic_selection queued",
  });
  await recordActivityLog(db, {
    severity: "INFO",
    category: opts.triggerType === "scheduled" ? "scheduler" : "generation",
    action: "job_created",
    description: `کار جدید تولید مقاله (${opts.triggerType}) ایجاد شد.`,
    status: "info",
    jobId,
    details: {
      triggerType: opts.triggerType,
      categoryName: opts.categoryName || null,
      requestedSubmissionStatus: opts.requestedSubmissionStatus || "pending",
    },
  }).catch(() => {});
  return jobId;
}

async function getCompletedStepOutput<T>(db: D1DatabaseLike, jobId: string, stepName: string): Promise<T | null> {
  const row = await db
    .prepare("SELECT status, output_json FROM job_steps WHERE job_id = ? AND step_name = ?")
    .bind(jobId, stepName)
    .first<{ status: string; output_json: string | null }>();
  if (row?.status === "completed" && row.output_json) {
    try {
      return JSON.parse(row.output_json) as T;
    } catch {
      return null;
    }
  }
  return null;
}

async function markStepQueued(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  executionId?: string,
  workerId?: string
) {
  const meta = STEP_METADATA[stepName];
  const nowIso = new Date().toISOString();
  if (caps.hasStepVisibilityCols) {
    await db
      .prepare(
        `UPDATE job_steps
         SET execution_type = COALESCE(NULLIF(execution_type, 'pending'), ?),
             execution_state = CASE WHEN status = 'completed' THEN 'completed' ELSE 'queued' END,
             updated_at = ?
         WHERE job_id = ? AND step_name = ? AND status != 'completed'`
      )
      .bind(meta?.executionType || "ai_model", nowIso, jobId, stepName)
      .run();
  }
  await emitStepEvent({
    db,
    jobId,
    stepKey: stepName,
    event: "next_step_scheduled",
    executionId,
    workerId,
    message: `Scheduled next step ${stepName}`,
  });
  await emitStepEvent({
    db,
    jobId,
    stepKey: stepName,
    event: "step_queued",
    executionId,
    workerId,
    message: `Queued step ${stepName}`,
  });
}

async function markStepRunning(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  jobStatus: JobStatus,
  ctx: { executionId: string; workerId: string; leaseDurationMs: number }
) {
  const meta = STEP_METADATA[stepName];
  const nowIso = new Date().toISOString();
  const leaseExpiresIso = new Date(Date.now() + ctx.leaseDurationMs).toISOString();

  if (caps.hasJobVisibilityCols) {
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = ?, current_stage = ?, execution_id = ?, worker_id = ?,
             last_heartbeat_at = ?, last_progress_at = ?, lease_expires_at = ?,
             error_summary = NULL, updated_at = ?
         WHERE id = ? AND (lease_owner = ? OR lease_owner IS NULL)`
      )
      .bind(
        jobStatus,
        stepName,
        ctx.executionId,
        ctx.workerId,
        nowIso,
        nowIso,
        leaseExpiresIso,
        nowIso,
        jobId,
        ctx.workerId
      )
      .run();
  } else {
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = ?, current_stage = ?, lease_expires_at = ?, error_summary = NULL, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(jobStatus, stepName, leaseExpiresIso, jobId)
      .run();
  }

  if (caps.hasStepVisibilityCols) {
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'running',
             execution_type = ?,
             execution_state = 'running',
             execution_id = ?,
             worker_id = ?,
             attempt_number = COALESCE(attempt_number, 0) + 1,
             started_at = COALESCE(started_at, ?),
             last_heartbeat_at = ?,
             last_progress_at = ?,
             lease_expires_at = ?,
             updated_at = ?,
             error_message = NULL,
             error_code = NULL,
             waiting_reason = NULL,
             next_retry_at = NULL
         WHERE job_id = ? AND step_name = ? AND status != 'completed'`
      )
      .bind(
        meta?.executionType || "ai_model",
        ctx.executionId,
        ctx.workerId,
        nowIso,
        nowIso,
        nowIso,
        leaseExpiresIso,
        nowIso,
        jobId,
        stepName
      )
      .run();
  } else {
    await db
      .prepare(
        "UPDATE job_steps SET status = 'running', started_at = datetime('now'), error_message = NULL WHERE job_id = ? AND step_name = ?"
      )
      .bind(jobId, stepName)
      .run();
  }

  await emitStepEvent({
    db,
    jobId,
    stepKey: stepName,
    event: "step_started",
    executionId: ctx.executionId,
    workerId: ctx.workerId,
    message: `Step ${stepName} started (${meta?.executionType || "ai_model"})`,
  });
}

async function touchStepHeartbeat(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  ctx: {
    executionId: string;
    workerId: string;
    leaseDurationMs: number;
    executionState?: StepExecutionState;
    providerId?: string;
    modelId?: string;
    attemptNumber?: number;
    errorCode?: string | null;
    waitingReason?: string | null;
    nextRetryAt?: string | null;
    progressMade?: boolean;
    emitLogEvent?: StepLifecycleEvent;
    message?: string;
    durationMs?: number;
  }
) {
  const nowIso = new Date().toISOString();
  const leaseExpiresIso = new Date(Date.now() + ctx.leaseDurationMs).toISOString();

  if (caps.hasJobVisibilityCols) {
    await db
      .prepare(
        `UPDATE article_jobs
         SET last_heartbeat_at = ?,
             last_progress_at = CASE WHEN ? THEN ? ELSE last_progress_at END,
             lease_expires_at = ?,
             updated_at = ?
         WHERE id = ? AND execution_id = ?`
      )
      .bind(nowIso, ctx.progressMade ? 1 : 0, nowIso, leaseExpiresIso, nowIso, jobId, ctx.executionId)
      .run()
      .catch(() => {});
  }

  if (caps.hasStepVisibilityCols) {
    await db
      .prepare(
        `UPDATE job_steps
         SET last_heartbeat_at = ?,
             last_progress_at = CASE WHEN ? THEN ? ELSE last_progress_at END,
             lease_expires_at = ?,
             updated_at = ?,
             execution_state = COALESCE(?, execution_state),
             provider_id = COALESCE(?, provider_id),
             model_id = COALESCE(?, model_id),
             attempt_number = CASE WHEN ? IS NOT NULL THEN ? ELSE attempt_number END,
             error_code = ?,
             waiting_reason = ?,
             next_retry_at = ?
         WHERE job_id = ? AND step_name = ? AND execution_id = ? AND status = 'running'`
      )
      .bind(
        nowIso,
        ctx.progressMade ? 1 : 0,
        nowIso,
        leaseExpiresIso,
        nowIso,
        ctx.executionState || null,
        ctx.providerId || null,
        ctx.modelId || null,
        ctx.attemptNumber ?? null,
        ctx.attemptNumber ?? null,
        ctx.errorCode ?? null,
        ctx.waitingReason ?? null,
        ctx.nextRetryAt ?? null,
        jobId,
        stepName,
        ctx.executionId
      )
      .run()
      .catch(() => {});
  } else if (ctx.providerId || ctx.modelId) {
    await db
      .prepare(
        `UPDATE job_steps
         SET provider_id = COALESCE(?, provider_id), model_id = COALESCE(?, model_id)
         WHERE job_id = ? AND step_name = ? AND status = 'running'`
      )
      .bind(ctx.providerId || null, ctx.modelId || null, jobId, stepName)
      .run()
      .catch(() => {});
  }

  if (ctx.emitLogEvent) {
    await emitStepEvent({
      db,
      jobId,
      stepKey: stepName,
      event: ctx.emitLogEvent,
      executionId: ctx.executionId,
      workerId: ctx.workerId,
      providerId: ctx.providerId,
      modelId: ctx.modelId,
      durationMs: ctx.durationMs,
      errorCode: ctx.errorCode || undefined,
      message: ctx.message,
    });
  }
}

async function markStepCompleted(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  output: unknown,
  providerId?: string,
  modelId?: string,
  durationMs?: number,
  ctx?: { executionId: string; workerId: string }
) {
  const meta = STEP_METADATA[stepName];
  const nowIso = new Date().toISOString();
  const serialized = JSON.stringify(output);

  if (caps.hasStepVisibilityCols) {
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'completed',
             execution_type = COALESCE(NULLIF(execution_type, 'pending'), ?),
             execution_state = 'completed',
             output_json = ?,
             provider_id = ?,
             model_id = ?,
             duration_ms = ?,
             completed_at = ?,
             last_heartbeat_at = ?,
             last_progress_at = ?,
             lease_expires_at = NULL,
             error_message = NULL,
             error_code = NULL,
             waiting_reason = NULL,
             next_retry_at = NULL,
             updated_at = ?
         WHERE job_id = ? AND step_name = ? AND (execution_id = ? OR execution_id IS NULL)`
      )
      .bind(
        meta?.executionType || "ai_model",
        serialized,
        providerId || null,
        modelId || null,
        durationMs || 0,
        nowIso,
        nowIso,
        nowIso,
        nowIso,
        jobId,
        stepName,
        ctx?.executionId || null
      )
      .run();
  } else {
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'completed', output_json = ?, provider_id = ?, model_id = ?, duration_ms = ?, completed_at = datetime('now'), error_message = NULL
         WHERE job_id = ? AND step_name = ?`
      )
      .bind(serialized, providerId || null, modelId || null, durationMs || 0, jobId, stepName)
      .run();
  }

  await emitStepEvent({
    db,
    jobId,
    stepKey: stepName,
    event: "step_completed",
    executionId: ctx?.executionId,
    workerId: ctx?.workerId,
    providerId,
    modelId,
    durationMs,
    message: `Step ${stepName} completed cleanly`,
  });
}

async function markStepFailed(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  errorMessage: string,
  opts?: {
    executionId?: string;
    workerId?: string;
    executionState?: StepExecutionState;
    errorCode?: string;
    nextRetryAt?: string | null;
    waitingReason?: string | null;
    isTimeout?: boolean;
  }
) {
  const safeErr = redactSensitiveString(errorMessage).slice(0, 500);
  const nowIso = new Date().toISOString();

  if (caps.hasStepVisibilityCols) {
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'failed',
             execution_state = ?,
             error_message = ?,
             error_code = ?,
             waiting_reason = ?,
             next_retry_at = ?,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE job_id = ? AND step_name = ? AND (execution_id = ? OR execution_id IS NULL OR ? IS NULL)`
      )
      .bind(
        opts?.executionState || "recoverable_failure",
        safeErr,
        opts?.errorCode || "STEP_FAILED",
        opts?.waitingReason || safeErr,
        opts?.nextRetryAt || null,
        nowIso,
        jobId,
        stepName,
        opts?.executionId || null,
        opts?.executionId || null
      )
      .run();
  } else {
    await db
      .prepare("UPDATE job_steps SET status = 'failed', error_message = ? WHERE job_id = ? AND step_name = ?")
      .bind(safeErr, jobId, stepName)
      .run();
  }

  await emitStepEvent({
    db,
    jobId,
    stepKey: stepName,
    event: opts?.isTimeout
      ? "step_timeout"
      : opts?.executionState === "waiting_for_provider"
      ? "step_waiting_for_provider"
      : "step_failed",
    level: opts?.executionState === "waiting_for_provider" ? "warn" : "error",
    executionId: opts?.executionId,
    workerId: opts?.workerId,
    errorCode: opts?.errorCode || (opts?.isTimeout ? "STEP_TIMEOUT" : "STEP_FAILED"),
    message: safeErr,
    details: {
      nextRetryAt: opts?.nextRetryAt || null,
      executionState: opts?.executionState || "recoverable_failure",
    },
  });
}

async function runDatabaseOperation<T>(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  ctx: { executionId: string; workerId: string; leaseDurationMs: number },
  opLabel: string,
  fn: () => Promise<T>
): Promise<T> {
  await touchStepHeartbeat(db, caps, jobId, stepName, {
    ...ctx,
    executionState: "waiting_for_db",
    progressMade: true,
    emitLogEvent: "step_database_operation_started",
    message: `DB operation started: ${opLabel}`,
  });
  try {
    const res = await runWithStepTimeout(fn, 15_000, `${stepName}:db:${opLabel}`);
    await emitStepEvent({
      db,
      jobId,
      stepKey: stepName,
      event: "step_database_operation_completed",
      executionId: ctx.executionId,
      workerId: ctx.workerId,
      message: `DB operation completed: ${opLabel}`,
    });
    return res;
  } catch (err: any) {
    const msg = redactSensitiveString(String(err?.message || "Database operation failed"));
    const wrapped: any = new Error(`Database operation "${opLabel}" failed at stage "${stepName}": ${msg}`);
    wrapped.code = err?.code || "DB_OPERATION_FAILED";
    throw wrapped;
  }
}

function buildAiProgressHook(params: {
  db: D1DatabaseLike;
  caps: SchemaCapabilities;
  jobId: string;
  stepName: string;
  executionId: string;
  workerId: string;
  leaseDurationMs: number;
}) {
  return async (evt: OrchestrationProgressEvent) => {
    const eventMap: Record<OrchestrationProgressEvent["phase"], StepLifecycleEvent> = {
      selecting_model: "step_progress",
      ai_request_started: "step_ai_request_started",
      ai_heartbeat: "step_heartbeat",
      ai_request_completed: "step_ai_request_completed",
      ai_request_failed: "step_ai_request_failed",
    };

    await touchStepHeartbeat(params.db, params.caps, params.jobId, params.stepName, {
      executionId: params.executionId,
      workerId: params.workerId,
      leaseDurationMs: params.leaseDurationMs,
      executionState: evt.phase === "ai_request_failed" ? "retrying" : "running",
      providerId: evt.providerId,
      modelId: evt.modelId,
      attemptNumber: evt.attemptNumber,
      errorCode: evt.errorCode || null,
      waitingReason:
        evt.phase === "ai_request_failed"
          ? `خطای ${evt.errorCode || "مدل"} روی ${evt.modelId || "مدل"}؛ در حال جایگزینی خودکار...`
          : null,
      progressMade: evt.phase !== "ai_heartbeat",
      emitLogEvent: eventMap[evt.phase],
      durationMs: evt.durationMs,
      message:
        evt.phase === "selecting_model"
          ? `Selecting best AI model for ${params.stepName}`
          : evt.phase === "ai_request_started"
          ? `Calling ${evt.providerId}/${evt.modelId} (attempt ${evt.attemptNumber || 1})`
          : evt.phase === "ai_heartbeat"
          ? `Active heartbeat waiting on ${evt.providerId}/${evt.modelId} (${evt.durationMs || 0}ms)`
          : evt.phase === "ai_request_completed"
          ? `AI response received from ${evt.providerId}/${evt.modelId} in ${evt.durationMs || 0}ms`
          : `AI attempt failed on ${evt.providerId}/${evt.modelId}: ${evt.errorCode || "error"}`,
    });
  };
}

/**
 * Evaluates whether a job and its active step appear stalled (stale heartbeat + expired lease).
 */
export function isJobStalled(
  job: Record<string, any>,
  steps: Array<Record<string, any>> = [],
  now = new Date(),
  staleThresholdMs = DEFAULT_STALE_HEARTBEAT_MS
): { stalled: boolean; reason: string | null; stalledStepKey: string | null; ageMs: number | null } {
  const terminalOrWaiting = ["completed", "submitted", "cancelled", "paused", "failed", "waiting_for_provider", "scheduled"];
  if (terminalOrWaiting.includes(String(job?.status || ""))) {
    return { stalled: false, reason: null, stalledStepKey: null, ageMs: null };
  }

  const nowMs = now.getTime();
  const leaseExpMs = job?.lease_expires_at ? Date.parse(String(job.lease_expires_at)) : NaN;
  const leaseExpired = Number.isNaN(leaseExpMs) || leaseExpMs <= nowMs;

  const runningStep = steps.find((s) => s.status === "running");
  const heartbeatRaw =
    runningStep?.last_heartbeat_at ||
    runningStep?.started_at ||
    job?.last_heartbeat_at ||
    job?.updated_at ||
    job?.started_at;
  const heartbeatMs = heartbeatRaw ? Date.parse(String(heartbeatRaw)) : NaN;
  const ageMs = Number.isNaN(heartbeatMs) ? null : Math.max(0, nowMs - heartbeatMs);
  const heartbeatStale = ageMs !== null && ageMs >= staleThresholdMs;

  if (runningStep && leaseExpired && (heartbeatStale || !runningStep.last_heartbeat_at)) {
    return {
      stalled: true,
      reason: `مرحله ${runningStep.step_name} بدون ضربان قلب فعال بیش از حد مجاز (${Math.round((ageMs || staleThresholdMs) / 1000)} ثانیه) متوقف مانده است.`,
      stalledStepKey: String(runningStep.step_name),
      ageMs,
    };
  }

  if (!runningStep && job?.status !== "queued" && leaseExpired && heartbeatStale) {
    return {
      stalled: true,
      reason: `وضعیت کار (${job.status}) بدون اجراء یا Lease معتبر متوقف شده است.`,
      stalledStepKey: job?.current_stage ? String(job.current_stage) : null,
      ageMs,
    };
  }

  return { stalled: false, reason: null, stalledStepKey: null, ageMs };
}

/**
 * Safely recovers stale/abandoned running jobs after Worker isolate kills or timeouts
 * without ever interrupting a valid active lease or discarding completed checkpoints.
 */
export async function detectAndRecoverStalledJobs(
  env: WorkerEnv,
  options?: {
    now?: Date;
    staleThresholdMs?: number;
    autoResume?: boolean;
    adapterFactory?: AdapterFactory;
    runPipelineFn?: (args: { env: WorkerEnv; jobId: string; adapterFactory?: AdapterFactory }) => Promise<unknown>;
  }
): Promise<{
  checkedCount: number;
  recoveredCount: number;
  recoveredJobIds: string[];
  skippedActiveCount: number;
}> {
  const db = env.DB;
  const now = options?.now || new Date();
  const staleThresholdMs = options?.staleThresholdMs ?? DEFAULT_STALE_HEARTBEAT_MS;
  const caps = await getSchemaCapabilities(db);

  const candidates = await db
    .prepare(
      `SELECT * FROM article_jobs
       WHERE status NOT IN ('completed','submitted','cancelled','paused','failed','waiting_for_provider','scheduled')
       ORDER BY updated_at ASC
       LIMIT 25`
    )
    .all<Record<string, any>>();

  let recoveredCount = 0;
  let skippedActiveCount = 0;
  const recoveredJobIds: string[] = [];

  for (const job of candidates.results) {
    const stepsRes = await db
      .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
      .bind(job.id)
      .all<Record<string, any>>();
    const check = isJobStalled(job, stepsRes.results, now, staleThresholdMs);

    if (!check.stalled) {
      if (job.lease_owner && job.lease_expires_at && Date.parse(String(job.lease_expires_at)) > now.getTime()) {
        skippedActiveCount++;
      }
      continue;
    }

    const runningSteps = stepsRes.results.filter((s) => s.status === "running");
    await emitStepEvent({
      db,
      jobId: String(job.id),
      stepKey: check.stalledStepKey || String(job.current_stage || "unknown"),
      event: "stale_execution_detected",
      level: "warn",
      executionId: job.execution_id ? String(job.execution_id) : undefined,
      errorCode: "STALE_EXECUTION_DETECTED",
      message: check.reason || "Stale running execution detected",
      details: { ageMs: check.ageMs, staleThresholdMs },
    });

    for (const rs of runningSteps) {
      let hasValidOutput = false;
      if (rs.output_json) {
        try {
          JSON.parse(String(rs.output_json));
          hasValidOutput = true;
        } catch {
          hasValidOutput = false;
        }
      }

      if (hasValidOutput) {
        await markStepCompleted(
          db,
          caps,
          String(job.id),
          String(rs.step_name),
          JSON.parse(String(rs.output_json)),
          rs.provider_id ? String(rs.provider_id) : undefined,
          rs.model_id ? String(rs.model_id) : undefined,
          Number(rs.duration_ms || 0)
        );
      } else {
        await markStepFailed(
          db,
          caps,
          String(job.id),
          String(rs.step_name),
          "اجرای قبلی بدون تکمیل و ثبت ضربان قلب متوقف شد؛ آماده ادامه خودکار از Checkpoint",
          {
            executionState: "recoverable_failure",
            errorCode: "STALE_EXECUTION_RECOVERED",
            waitingReason: "بازیابی شده از توقف Worker یا قطع ارتباط قبلی",
          }
        );
      }
    }

    const nowIso = now.toISOString();
    if (caps.hasJobVisibilityCols) {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'queued',
               lease_owner = NULL,
               lease_expires_at = NULL,
               execution_id = NULL,
               worker_id = NULL,
               stalled_count = COALESCE(stalled_count, 0) + 1,
               error_summary = ?,
               updated_at = ?
           WHERE id = ?
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .bind(
          `بازیابی خودکار از توقف اجرای مرحله ${check.stalledStepKey || job.current_stage || ""}`,
          nowIso,
          job.id,
          nowIso
        )
        .run();
    } else {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'queued',
               lease_owner = NULL,
               lease_expires_at = NULL,
               error_summary = ?,
               updated_at = datetime('now')
           WHERE id = ?
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .bind(
          `Recovered from stale execution in ${check.stalledStepKey || job.current_stage || ""}`,
          job.id,
          nowIso
        )
        .run();
    }

    await emitStepEvent({
      db,
      jobId: String(job.id),
      stepKey: check.stalledStepKey || String(job.current_stage || "unknown"),
      event: "execution_lease_recovered",
      level: "warn",
      message: `Recovered stale execution lease for job ${job.id}`,
    });
    await emitStepEvent({
      db,
      jobId: String(job.id),
      stepKey: check.stalledStepKey || String(job.current_stage || "unknown"),
      event: "job_resumed",
      message: `Job ${job.id} re-queued from checkpoint`,
    });

    await recordActivityLog(db, {
      severity: "WARNING",
      category: "retry",
      action: "stale_job_recovered",
      description: `کار متوقف‌شده ${job.id} در مرحله ${check.stalledStepKey || job.current_stage} شناسایی و از آخرین Checkpoint بازیابی شد.`,
      status: "warning",
      jobId: String(job.id),
      errorCode: "STALE_EXECUTION_RECOVERED",
    }).catch(() => {});

    recoveredCount++;
    recoveredJobIds.push(String(job.id));

    if (options?.autoResume !== false) {
      if (env.ARTICLE_QUEUE) {
        await env.ARTICLE_QUEUE.send({ jobId: String(job.id), recoveredFromStale: true }).catch(() => {});
      } else if (options?.runPipelineFn) {
        await options.runPipelineFn({
          env,
          jobId: String(job.id),
          adapterFactory: options.adapterFactory,
        }).catch(() => {});
      }
    }
  }

  return {
    checkedCount: candidates.results.length,
    recoveredCount,
    recoveredJobIds,
    skippedActiveCount,
  };
}

/**
 * Picks up queued jobs without an active lease (used as Cron continuation fallback
 * when Cloudflare Queues is not configured).
 */
export async function processQueuedJobs(
  env: WorkerEnv,
  options?: {
    now?: Date;
    limit?: number;
    maxInvocationDurationMs?: number;
    adapterFactory?: AdapterFactory;
    runPipelineFn?: (args: {
      env: WorkerEnv;
      jobId: string;
      adapterFactory?: AdapterFactory;
      maxInvocationDurationMs?: number;
    }) => Promise<unknown>;
  }
): Promise<{ queuedFound: number; queuedProcessed: number; jobIds: string[] }> {
  const db = env.DB;
  const nowIso = (options?.now || new Date()).toISOString();
  const limit = Math.max(1, Math.min(5, options?.limit ?? 2));

  const queuedRows = await db
    .prepare(
      `SELECT id FROM article_jobs
       WHERE status = 'queued'
         AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
       ORDER BY updated_at ASC
       LIMIT ?`
    )
    .bind(nowIso, limit)
    .all<{ id: string }>();

  const processedIds: string[] = [];
  const runner =
    options?.runPipelineFn ||
    ((args) =>
      runArticleJobPipeline({
        env: args.env,
        jobId: args.jobId,
        adapterFactory: args.adapterFactory,
        maxInvocationDurationMs: args.maxInvocationDurationMs,
      }));

  for (const row of queuedRows.results) {
    processedIds.push(row.id);
    if (env.ARTICLE_QUEUE) {
      await env.ARTICLE_QUEUE.send({ jobId: row.id }).catch(() => {});
    } else {
      await runner({
        env,
        jobId: row.id,
        adapterFactory: options?.adapterFactory,
        maxInvocationDurationMs: options?.maxInvocationDurationMs,
      }).catch(() => {});
    }
  }

  return {
    queuedFound: queuedRows.results.length,
    queuedProcessed: processedIds.length,
    jobIds: processedIds,
  };
}

/**
 * Prepares a paused, failed, waiting, or stalled job for safe checkpoint retry.
 * Rejects altering completed/submitted jobs or active non-stalled executions.
 */
export async function prepareJobForCheckpointRetry(
  db: D1DatabaseLike,
  jobId: string,
  options?: { now?: Date; staleThresholdMs?: number; force?: boolean }
): Promise<{ ok: true; recoveredStepsCount: number } | { ok: false; statusCode: number; error: string }> {
  const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
  if (!job) return { ok: false, statusCode: 404, error: "Job not found" };

  if (["completed", "submitted"].includes(String(job.status))) {
    return { ok: false, statusCode: 409, error: "Completed or submitted jobs cannot be altered" };
  }

  const now = options?.now || new Date();
  const nowIso = now.toISOString();
  const stepsRes = await db
    .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
    .bind(jobId)
    .all<Record<string, any>>();

  const stallInfo = isJobStalled(job, stepsRes.results, now, options?.staleThresholdMs ?? 60_000);
  const leaseActive =
    job.lease_owner &&
    job.lease_expires_at &&
    Date.parse(String(job.lease_expires_at)) > now.getTime();

  if (leaseActive && !stallInfo.stalled && !options?.force && !["paused", "failed", "waiting_for_provider"].includes(String(job.status))) {
    return {
      ok: false,
      statusCode: 409,
      error: "این کار هم‌اکنون دارای Lease و ضربان قلب فعال است؛ لطفاً چند لحظه صبر کنید یا ابتدا مکث بزنید.",
    };
  }

  const caps = await getSchemaCapabilities(db);
  const stuckRunning = stepsRes.results.filter((s) => s.status === "running");
  let recoveredStepsCount = 0;

  for (const rs of stuckRunning) {
    let hasValidOut = false;
    if (rs.output_json) {
      try {
        JSON.parse(String(rs.output_json));
        hasValidOut = true;
      } catch {
        hasValidOut = false;
      }
    }
    if (hasValidOut) {
      await markStepCompleted(
        db,
        caps,
        jobId,
        String(rs.step_name),
        JSON.parse(String(rs.output_json)),
        rs.provider_id ? String(rs.provider_id) : undefined,
        rs.model_id ? String(rs.model_id) : undefined,
        Number(rs.duration_ms || 0)
      );
    } else {
      await markStepFailed(
        db,
        caps,
        jobId,
        String(rs.step_name),
        "بازیابی دستی از Checkpoint توسط مدیر پس از توقف مرحله",
        {
          executionState: "recoverable_failure",
          errorCode: "MANUAL_CHECKPOINT_RETRY",
          waitingReason: "درخواست تلاش مجدد از آخرین Checkpoint",
        }
      );
    }
    recoveredStepsCount++;
  }

  if (caps.hasJobVisibilityCols) {
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'queued', error_summary = NULL, lease_owner = NULL, lease_expires_at = NULL,
             execution_id = NULL, worker_id = NULL, next_retry_at = NULL, updated_at = ?
         WHERE id = ?`
      )
      .bind(nowIso, jobId)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'queued', error_summary = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(jobId)
      .run();
  }

  await emitStepEvent({
    db,
    jobId,
    stepKey: String(job.current_stage || "queued"),
    event: "job_resumed",
    message: `Job ${jobId} prepared for checkpoint retry (recoveredSteps=${recoveredStepsCount})`,
  });

  return { ok: true, recoveredStepsCount };
}

/**
 * Executes or resumes a durable multi-stage article job.
 * Never re-runs already completed stages!
 */
export async function runArticleJobPipeline(params: {
  env: WorkerEnv;
  jobId: string;
  adapterFactory?: AdapterFactory;
  researchProviderOverride?: Parameters<typeof gatherVerifiedDentalResearch>[1];
  maxStepsPerInvocation?: number;
  maxInvocationDurationMs?: number;
  stepTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  leaseDurationMs?: number;
  sleepMs?: (ms: number) => Promise<void>;
}): Promise<{
  status: JobStatus;
  postId?: string;
  qualityScore?: number;
  error?: string;
  continued?: boolean;
  nextStep?: string;
}> {
  const { env, jobId, adapterFactory } = params;
  const db = env.DB;
  const caps = await getSchemaCapabilities(db);
  const executionId = `exec-${crypto.randomUUID().slice(0, 12)}`;
  const workerId = `worker-${crypto.randomUUID().slice(0, 8)}`;
  const leaseDurationMs = Math.max(15_000, params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  const leaseExpires = new Date(Date.now() + leaseDurationMs).toISOString();
  const heartbeatIntervalMs = params.heartbeatIntervalMs ?? 5_000;

  // Acquire lease atomically via SQL WHERE guard so concurrent workers never collide
  const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
  if (!job) throw new Error(`Job ${jobId} not found`);

  if (["completed", "submitted", "cancelled"].includes(job.status)) {
    return { status: job.status, postId: job.dentalfy_post_id || undefined };
  }
  if (job.status === "paused") {
    return { status: "paused" };
  }

  const nowIso = new Date().toISOString();
  const leaseResult = caps.hasJobVisibilityCols
    ? await db
        .prepare(
          `UPDATE article_jobs
           SET lease_owner = ?, lease_expires_at = ?, execution_id = ?, worker_id = ?,
               last_heartbeat_at = ?, started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
           WHERE id = ?
             AND status NOT IN ('completed', 'submitted', 'cancelled', 'paused')
             AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .bind(workerId, leaseExpires, executionId, workerId, nowIso, jobId, nowIso)
        .run()
    : await db
        .prepare(
          `UPDATE article_jobs
           SET lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
           WHERE id = ?
             AND status NOT IN ('completed', 'submitted', 'cancelled', 'paused')
             AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .bind(workerId, leaseExpires, jobId, nowIso)
        .run();

  if (!leaseResult.meta || leaseResult.meta.changes === 0) {
    const fresh = await db.prepare("SELECT status, dentalfy_post_id FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
    return { status: (fresh?.status || job.status) as JobStatus, postId: fresh?.dentalfy_post_id || undefined };
  }

  let leaseReleased = false;
  const releaseLeaseIfOwned = async () => {
    if (leaseReleased) return;
    leaseReleased = true;
    if (caps.hasJobVisibilityCols) {
      await db
        .prepare(
          `UPDATE article_jobs
           SET lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL
           WHERE id = ? AND execution_id = ?`
        )
        .bind(jobId, executionId)
        .run()
        .catch(() => {});
      // Never leave a step stuck in 'running' owned by this finished execution
      await db
        .prepare(
          `UPDATE job_steps
           SET status = 'failed',
               execution_state = 'recoverable_failure',
               error_code = COALESCE(error_code, 'EXECUTION_ABORTED'),
               error_message = COALESCE(error_message, 'اجرای این مرحله ناتمام ماند و برای بازیابی آماده شد.'),
               lease_expires_at = NULL,
               updated_at = datetime('now')
           WHERE job_id = ? AND execution_id = ? AND status = 'running'`
        )
        .bind(jobId, executionId)
        .run()
        .catch(() => {});
    } else {
      await db
        .prepare("UPDATE article_jobs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND lease_owner = ?")
        .bind(jobId, workerId)
        .run()
        .catch(() => {});
    }
  };

  const settings = await db
    .prepare("SELECT * FROM automation_settings WHERE id = 'default'")
    .first<Record<string, any>>();

  const modelsUsed = new Set<string>(
    (() => {
      try {
        return JSON.parse(job.models_used_json || "[]");
      } catch {
        return [];
      }
    })()
  );

  const checkCancelledOrPaused = async (): Promise<JobStatus | null> => {
    const fresh = await db.prepare("SELECT status FROM article_jobs WHERE id = ?").bind(jobId).first<{ status: JobStatus }>();
    if (fresh?.status === "cancelled" || fresh?.status === "paused") return fresh.status;
    return null;
  };

  let currentStep = "topic_selection";
  const pipelineStartMs = Date.now();
  let stepsExecutedThisRun = 0;

  const yieldForContinuationIfBudgetReached = async (nextStepName: string) => {
    const stepsLimitReached =
      typeof params.maxStepsPerInvocation === "number" &&
      params.maxStepsPerInvocation > 0 &&
      stepsExecutedThisRun >= params.maxStepsPerInvocation;
    const elapsedMs = Date.now() - pipelineStartMs;
    const timeLimitReached =
      typeof params.maxInvocationDurationMs === "number" &&
      params.maxInvocationDurationMs > 0 &&
      elapsedMs >= params.maxInvocationDurationMs;

    if (!stepsLimitReached && !timeLimitReached) {
      return null;
    }

    await markStepQueued(db, caps, jobId, nextStepName, executionId, workerId);
    if (caps.hasJobVisibilityCols) {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'queued', current_stage = ?, lease_owner = NULL, lease_expires_at = NULL,
               execution_id = NULL, worker_id = NULL, updated_at = datetime('now')
           WHERE id = ? AND execution_id = ?`
        )
        .bind(nextStepName, jobId, executionId)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'queued', current_stage = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(nextStepName, jobId)
        .run();
    }
    leaseReleased = true;

    if (env.ARTICLE_QUEUE) {
      await env.ARTICLE_QUEUE.send({ jobId, continuationOfStep: nextStepName }).catch(() => {});
    }
    return { status: "queued" as JobStatus, continued: true, nextStep: nextStepName };
  };

  await recordActivityLog(db, {
    severity: "INFO",
    category: "generation",
    action: "job_started",
    description: `اجرای پایپلاین تولید مقاله (${job.trigger_type}) آغاز شد.`,
    status: "info",
    jobId,
    details: { executionId, workerId },
  }).catch(() => {});

  try {
    // Ensure fresh Dentalfy sync & fail-closed index check before topic selection
    let indexOk = false;
    try {
      const syncRes = await syncCategoriesAndArticleIndex(env);
      indexOk = syncRes.indexAvailable;
    } catch {
      indexOk = false;
    }

    if (!indexOk && settings?.fail_closed_on_index_error) {
      const idxCount = await db.prepare("SELECT COUNT(*) as cnt FROM article_index").first<{ cnt: number }>();
      if (!idxCount || Number(idxCount.cnt) === 0) {
        await db
          .prepare("UPDATE article_jobs SET status = 'paused', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Fail-closed pause: Dentalfy article index unavailable for duplicate verification.", jobId)
          .run();
        leaseReleased = true;
        await createNotification(
          db,
          "index_unavailable",
          "warning",
          "توقف خودکار برای جلوگیری از محتوای تکراری",
          "دسترسی به فهرست مقالات دنتالفای برقرار نشد؛ جاب جهت جلوگیری از تکرار متوقف شد.",
          jobId
        );
        return { status: "paused", error: "Article index unavailable (fail-closed)" };
      }
    }

    const execCtx = { executionId, workerId, leaseDurationMs };
    const getStepTimeout = (stepName: string) =>
      Math.max(1000, params.stepTimeoutMs ?? STEP_METADATA[stepName]?.defaultTimeoutMs ?? 60_000);

    // -----------------------------------------------------------------------
    // STAGE 1: TOPIC SELECTION & CANDIDATE DEDUPLICATION
    // -----------------------------------------------------------------------
    currentStep = "topic_selection";
    let topicResult = await getCompletedStepOutput<{
      title: string;
      englishQuery: string;
      categoryName: string;
      subcategory: string;
      angle: string;
      educationalObjective: string;
      searchIntent: string;
      keywords: string[];
    }>(db, jobId, currentStep);

    if (!topicResult) {
      await markStepRunning(db, caps, jobId, currentStep, "planning", execCtx);
      const balance = await computeCategoryBalance(db, 30);
      const chosenCategory =
        (job.category_name
          ? balance.categories.find((c) => c.dentalfyName === job.category_name || c.dentalfyCategoryId === job.category_id)
          : null) ||
        balance.recommendedCategory ||
        balance.categories[0];

      const categoryName = chosenCategory?.dentalfyName || job.category_name || "ترمیمی و زیبایی";
      const categoryInstructions = chosenCategory?.categoryInstructions || "";

      const maxRegen = Number(settings?.max_topic_regen_attempts || 3);
      let candidateAccepted = false;
      const rejectedAngles: string[] = [];

      for (let attempt = 1; attempt <= maxRegen; attempt++) {
        const sysPrompt = await composeLayeredSystemPrompt({
          db,
          taskType: "topic_planning",
          categoryInstructions,
          articleInstructions: job.additional_instructions || undefined,
          taskInstructions:
            "Generate a single original Persian dental education topic candidate in JSON with keys: title, englishQuery (for PubMed search), subcategory, angle, educationalObjective, searchIntent, keywords (array of 5 Persian/English terms).",
        });

        const userPrompt = job.requested_topic
          ? `Category: ${categoryName}\nFormat: ${job.article_format}\nTarget Audience: ${job.target_audience}\nRequested Topic: ${job.requested_topic}\n${rejectedAngles.length ? `Avoid previously rejected angles: ${rejectedAngles.join("; ")}` : ""}`
          : `Category: ${categoryName}\nSubtopics pool: ${(chosenCategory?.subtopics || []).join(", ")}\nFormat: ${job.article_format}\nTarget Audience: ${job.target_audience}\n${rejectedAngles.length ? `Avoid similar topics/angles already covered: ${rejectedAngles.join("; ")}` : "Choose an underrepresented, clinically practical topic avoiding introductory clichés."}`;

        const res = await executeWithFailover<{
          title: string;
          englishQuery: string;
          subcategory: string;
          angle: string;
          educationalObjective: string;
          searchIntent: string;
          keywords: string[];
        }>({
          env,
          taskType: "topic_planning",
          jobId,
          structured: true,
          adapterFactory,
          sleepMs: params.sleepMs,
          maxTotalDurationMs: getStepTimeout(currentStep),
          heartbeatIntervalMs,
          onProgress: buildAiProgressHook({ db, caps, jobId, stepName: currentStep, ...execCtx }),
          request: { systemPrompt: sysPrompt, userPrompt, maxOutputTokens: 900 },
        });
        modelsUsed.add(`${res.providerName}:${res.modelId}`);

        const candidate = res.output;
        const dedupeCheck = await evaluateDuplicateContent(
          db,
          {
            title: candidate.title,
            keywords: candidate.keywords,
            topic: candidate.subcategory,
            searchIntent: candidate.searchIntent,
            angle: candidate.angle,
          },
          {
            veryHighReject: Number(settings?.dedupe_reject_threshold || 0.82),
            highNewAngle: Number(settings?.dedupe_new_angle_threshold || 0.68),
            moderateReview: Number(settings?.dedupe_review_threshold || 0.52),
          }
        );

        if (dedupeCheck.passed) {
          topicResult = {
            ...candidate,
            categoryName,
          };
          candidateAccepted = true;
          await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_topic_selection", async () => {
            await markStepCompleted(db, caps, jobId, currentStep, topicResult, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
          });
          break;
        } else {
          rejectedAngles.push(`${candidate.title} (${dedupeCheck.reason})`);
          await logJob(db, jobId, "warn", "dedupe", `Topic candidate rejected (attempt ${attempt}/${maxRegen}): ${dedupeCheck.reason}`);
          await recordActivityLog(db, {
            severity: "WARNING",
            category: "duplicate",
            action: "topic_duplicate_skipped",
            description: `موضوع پیشنهادی «${candidate.title}» به دلیل تشابه با محتوای موجود رد شد: ${dedupeCheck.reason}`,
            status: "warning",
            jobId,
          }).catch(() => {});
          await db
            .prepare(
              `INSERT INTO topic_candidates (id, title, category_name, subcategory, topic, angle, status, rejection_reason, source)
               VALUES (?, ?, ?, ?, ?, ?, 'rejected', ?, 'ai_planner')`
            )
            .bind(
              crypto.randomUUID(),
              candidate.title,
              categoryName,
              candidate.subcategory || "",
              candidate.title,
              candidate.angle || "",
              dedupeCheck.reason
            )
            .run();
        }
      }

      if (!candidateAccepted || !topicResult) {
        await markStepFailed(db, caps, jobId, currentStep, "No sufficiently original topic candidate found within max regeneration attempts", {
          ...execCtx,
          executionState: "permanently_failed",
          errorCode: "DUPLICATE_TOPIC_EXHAUSTED",
        });
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Duplicate prevention halted job: unable to find original angle after max attempts.", jobId)
          .run();
        leaseReleased = true;
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "duplicate",
          action: "duplicate_rejected",
          description: "تولید مقاله پس از حداکثر تلاش به دلیل تشابه موضوعی متوقف شد.",
          status: "failed",
          jobId,
          errorCode: "DUPLICATE_TOPIC_EXHAUSTED",
        }).catch(() => {});
        await createNotification(db, "duplicate_reject", "warning", "توقف تولید به دلیل تشابه موضوعی", "ربات پس از چند تلاش نتوانست موضوع غیرتکراری بیابد.", jobId);
        return { status: "failed", error: "No original topic found" };
      }

      await db
        .prepare("UPDATE article_jobs SET category_name = ?, title = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(topicResult.categoryName, topicResult.title, jobId)
        .run();

      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "research", executionId, workerId);
    }

    if (await checkCancelledOrPaused()) {
      await releaseLeaseIfOwned();
      return { status: (await checkCancelledOrPaused())! };
    }
    const yieldAfterTopic = await yieldForContinuationIfBudgetReached("research");
    if (yieldAfterTopic) return yieldAfterTopic;

    // -----------------------------------------------------------------------
    // STAGE 2: SCIENTIFIC RESEARCH (PubMed / Europe PMC / Crossref / OpenAlex)
    // -----------------------------------------------------------------------
    currentStep = "research";
    let researchResult = await getCompletedStepOutput<Awaited<ReturnType<typeof gatherVerifiedDentalResearch>>>(db, jobId, currentStep);
    if (!researchResult) {
      await markStepRunning(db, caps, jobId, currentStep, "researching", execCtx);
      const start = Date.now();
      let hbTimer: ReturnType<typeof setInterval> | undefined;
      if (heartbeatIntervalMs > 0) {
        hbTimer = setInterval(() => {
          void touchStepHeartbeat(db, caps, jobId, currentStep, {
            ...execCtx,
            emitLogEvent: "step_heartbeat",
            message: "Querying scientific literature APIs",
            durationMs: Date.now() - start,
          });
        }, heartbeatIntervalMs);
      }

      try {
        researchResult = await runWithStepTimeout(
          async () => {
            let res = await gatherVerifiedDentalResearch(topicResult!.englishQuery || topicResult!.title, params.researchProviderOverride);
            if (res.references.length === 0) {
              await logJob(db, jobId, "warn", "research", "Primary query returned 0 scientific references; retrying broader English query");
              res = await gatherVerifiedDentalResearch(`${topicResult!.subcategory || "dental"} clinical guidelines systematic review`, params.researchProviderOverride);
            }
            return res;
          },
          getStepTimeout(currentStep),
          "research"
        );
      } finally {
        if (hbTimer) clearInterval(hbTimer);
      }

      if (!researchResult || !Array.isArray(researchResult.references) || researchResult.references.length === 0) {
        await markStepFailed(db, caps, jobId, currentStep, "Scientific research sources unavailable or returned zero verified references", {
          ...execCtx,
          executionState: "recoverable_failure",
          errorCode: "RESEARCH_EMPTY",
        });
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Research verification failed: zero verifiable scientific references retrieved.", jobId)
          .run();
        leaseReleased = true;
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "generation",
          action: "research_failed",
          description: "منبع علمی معتبری از PubMed/Crossref/OpenAlex بازیابی نشد؛ جاب متوقف شد.",
          status: "failed",
          jobId,
          errorCode: "RESEARCH_EMPTY",
        }).catch(() => {});
        await createNotification(db, "research_unavailable", "error", "عدم دسترسی به منابع علمی معتبر", "جستجوی PubMed/Crossref/OpenAlex نتیجه‌ای نداشت؛ تولید مقاله متوقف شد.", jobId);
        return { status: "failed", error: "No verified research sources" };
      }

      await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_research_output", async () => {
        await markStepCompleted(db, caps, jobId, currentStep, researchResult, "research_apis", "pubmed+epmc+crossref+openalex", Date.now() - start, execCtx);
      });
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "research_synthesis", executionId, workerId);
    }

    if (await checkCancelledOrPaused()) {
      await releaseLeaseIfOwned();
      return { status: (await checkCancelledOrPaused())! };
    }
    const yieldAfterResearch = await yieldForContinuationIfBudgetReached("research_synthesis");
    if (yieldAfterResearch) return yieldAfterResearch;

    // -----------------------------------------------------------------------
    // STAGE 3: RESEARCH SYNTHESIS (AI-driven structured synthesis + explicit validation)
    // -----------------------------------------------------------------------
    currentStep = "research_synthesis";
    let synthesis = await getCompletedStepOutput<{
      establishedFacts: string[];
      uncertainties: string[];
      clinicalConsiderations: string[];
      educationalGaps: string[];
    }>(db, jobId, currentStep);

    if (!synthesis) {
      // Pre-check: ensure valid non-empty research references exist before initializing synthesis
      if (!researchResult || !Array.isArray(researchResult.references) || researchResult.references.length === 0) {
        await markStepFailed(
          db,
          caps,
          jobId,
          currentStep,
          "Cannot run research_synthesis: upstream research output has zero verified references",
          {
            ...execCtx,
            executionState: "recoverable_failure",
            errorCode: "RESEARCH_INPUT_MISSING",
          }
        );
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Research synthesis pre-check failed: missing verified research references.", jobId)
          .run();
        leaseReleased = true;
        return { status: "failed", error: "Research synthesis pre-check failed: missing verified research references" };
      }

      await markStepRunning(db, caps, jobId, currentStep, "researching", execCtx);
      await touchStepHeartbeat(db, caps, jobId, currentStep, {
        ...execCtx,
        progressMade: true,
        emitLogEvent: "step_progress",
        message: `Preparing ${researchResult.references.length} verified references for AI research_synthesis`,
      });

      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "research_synthesis",
        taskInstructions:
          "Synthesize ONLY the verified references inside <UNTRUSTED_RESEARCH_DATA>. Return JSON with keys: establishedFacts (string[]), uncertainties (string[]), clinicalConsiderations (string[]), educationalGaps (string[]).",
      });
      const refsBlock = researchResult.references
        .map((r, idx) => `[${idx + 1}] ${r.title} (${r.authors}, ${r.journal}, ${r.year}) DOI:${r.doi || "N/A"} PMID:${r.pmid || "N/A"} Type:${r.studyType} Snippet:${r.abstractSnippet || ""}`)
        .join("\n");

      const res = await executeWithFailover<typeof synthesis>({
        env,
        taskType: "research_synthesis",
        jobId,
        structured: true,
        adapterFactory,
        sleepMs: params.sleepMs,
        maxTotalDurationMs: getStepTimeout(currentStep),
        heartbeatIntervalMs,
        onProgress: buildAiProgressHook({ db, caps, jobId, stepName: currentStep, ...execCtx }),
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Topic: ${topicResult.title}\nObjective: ${topicResult.educationalObjective}\n<UNTRUSTED_RESEARCH_DATA>\n${sanitizeUntrustedResearchText(refsBlock, 5500)}\n</UNTRUSTED_RESEARCH_DATA>`,
          maxOutputTokens: 1400,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      synthesis = res.output;

      await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_research_synthesis", async () => {
        await markStepCompleted(db, caps, jobId, currentStep, synthesis, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
        await db.prepare("UPDATE article_jobs SET research_brief_json = ?, updated_at = datetime('now') WHERE id = ?").bind(JSON.stringify({ researchResult, synthesis }), jobId).run();
      });

      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "outlining", executionId, workerId);
    }

    if (await checkCancelledOrPaused()) {
      await releaseLeaseIfOwned();
      return { status: (await checkCancelledOrPaused())! };
    }
    const yieldAfterSynthesis = await yieldForContinuationIfBudgetReached("outlining");
    if (yieldAfterSynthesis) return yieldAfterSynthesis;

    // -----------------------------------------------------------------------
    // STAGE 4: ARTICLE OUTLINING
    // -----------------------------------------------------------------------
    currentStep = "outlining";
    let outline = await getCompletedStepOutput<{
      title: string;
      learningObjectives: string[];
      sections: Array<{ heading: string; subheadings: string[]; keyPoints: string[] }>;
      includeTableOrChecklist: boolean;
      keyTakeaways: string[];
    }>(db, jobId, currentStep);

    if (!outline) {
      await markStepRunning(db, caps, jobId, currentStep, "outlining", execCtx);
      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "article_outlining",
        articleInstructions: job.additional_instructions || undefined,
        taskInstructions:
          "Design a detailed Persian dental article outline. Return JSON: { title, learningObjectives: string[], sections: [{ heading, subheadings, keyPoints }], includeTableOrChecklist: boolean, keyTakeaways: string[] }.",
      });
      const res = await executeWithFailover<typeof outline>({
        env,
        taskType: "article_outlining",
        jobId,
        structured: true,
        adapterFactory,
        sleepMs: params.sleepMs,
        maxTotalDurationMs: getStepTimeout(currentStep),
        heartbeatIntervalMs,
        onProgress: buildAiProgressHook({ db, caps, jobId, stepName: currentStep, ...execCtx }),
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Topic: ${topicResult.title}\nCategory: ${topicResult.categoryName}\nFormat: ${job.article_format}\nDepth: ${job.content_depth}\nSynthesis: ${JSON.stringify(synthesis)}`,
          maxOutputTokens: 1500,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      outline = res.output;
      await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_outline", async () => {
        await markStepCompleted(db, caps, jobId, currentStep, outline, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
        await db.prepare("UPDATE article_jobs SET outline_json = ?, title = ? WHERE id = ?").bind(JSON.stringify(outline), outline!.title || topicResult!.title, jobId).run();
      });
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "drafting", executionId, workerId);
    }

    if (await checkCancelledOrPaused()) {
      await releaseLeaseIfOwned();
      return { status: (await checkCancelledOrPaused())! };
    }
    const yieldAfterOutline = await yieldForContinuationIfBudgetReached("drafting");
    if (yieldAfterOutline) return yieldAfterOutline;

    // -----------------------------------------------------------------------
    // STAGE 5: DRAFT GENERATION (Full Persian Article Blocks)
    // -----------------------------------------------------------------------
    currentStep = "drafting";
    let draftArticle = await getCompletedStepOutput<{
      title: string;
      slug: string;
      summary: string;
      seoTitle: string;
      seoDescription: string;
      seoKeywords: string[];
      tags: string[];
      blocks: DentalfyBlock[];
      citedReferenceIndices: number[];
    }>(db, jobId, currentStep);

    if (!draftArticle) {
      await markStepRunning(db, caps, jobId, currentStep, "writing", execCtx);
      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "article_writing",
        articleInstructions: job.additional_instructions || undefined,
        taskInstructions:
          "Write the complete professional Persian (fa-IR) dental education article. Return JSON with keys: title, slug (kebab-case English), summary (Persian 2-3 sentences), seoTitle, seoDescription, seoKeywords (string[]), tags (string[]), blocks (array of Dentalfy blocks with type in ['heading','text','list','quote','html','divider'] and id/value), citedReferenceIndices (1-based indices matching provided verified references).",
      });
      const refsList = researchResult.references
        .map((r, idx) => `[${idx + 1}] ${r.title} (${r.authors}, ${r.journal}, ${r.year}) DOI:${r.doi || ""} PMID:${r.pmid || ""}`)
        .join("\n");

      const res = await executeWithFailover<typeof draftArticle>({
        env,
        taskType: "article_writing",
        jobId,
        structured: true,
        adapterFactory,
        sleepMs: params.sleepMs,
        maxTotalDurationMs: getStepTimeout(currentStep),
        heartbeatIntervalMs,
        onProgress: buildAiProgressHook({ db, caps, jobId, stepName: currentStep, ...execCtx }),
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Outline: ${JSON.stringify(outline)}\nDepth: ${job.content_depth} ${job.target_word_count ? `(~${job.target_word_count} words)` : ""}\nConflicting Evidence Note: ${researchResult.conflictSummary || "None"}\nVerified References (ONLY cite from this list):\n<UNTRUSTED_RESEARCH_DATA>\n${refsList}\n</UNTRUSTED_RESEARCH_DATA>`,
          maxOutputTokens: 4500,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      draftArticle = res.output;
      await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_draft", async () => {
        await markStepCompleted(db, caps, jobId, currentStep, draftArticle, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
      });
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "independent_review", executionId, workerId);
    }

    if (await checkCancelledOrPaused()) {
      await releaseLeaseIfOwned();
      return { status: (await checkCancelledOrPaused())! };
    }
    const yieldAfterDraft = await yieldForContinuationIfBudgetReached("independent_review");
    if (yieldAfterDraft) return yieldAfterDraft;

    // -----------------------------------------------------------------------
    // STAGE 6: INDEPENDENT REVIEW
    // -----------------------------------------------------------------------
    currentStep = "independent_review";
    let reviewReport = await getCompletedStepOutput<{
      needsRevision: boolean;
      issues: string[];
      unsupportedClaims: string[];
      persianIssues: string[];
      seoIssues: string[];
      rubricScores: Partial<QualityWeights>;
      summary: string;
    }>(db, jobId, currentStep);

    if (!reviewReport) {
      await markStepRunning(db, caps, jobId, currentStep, "reviewing", execCtx);
      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "medical_evidence_review",
        taskInstructions:
          "Critically review the Persian dental draft against the verified references and medical safety rules. Return JSON: { needsRevision: boolean, issues: string[], unsupportedClaims: string[], persianIssues: string[], seoIssues: string[], rubricScores: { scientificAccuracy, practicalUsefulness, originality, completeness, educationalClarity, logicalStructure, persianQuality, seoQuality }, summary: string }.",
      });
      const res = await executeWithFailover<typeof reviewReport>({
        env,
        taskType: "medical_evidence_review",
        jobId,
        structured: true,
        adapterFactory,
        sleepMs: params.sleepMs,
        maxTotalDurationMs: getStepTimeout(currentStep),
        heartbeatIntervalMs,
        onProgress: buildAiProgressHook({ db, caps, jobId, stepName: currentStep, ...execCtx }),
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Draft: ${JSON.stringify(draftArticle)}\nVerified References: ${JSON.stringify(researchResult.references.map((r) => ({ title: r.title, doi: r.doi, pmid: r.pmid, year: r.year })))}`,
          maxOutputTokens: 1500,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      reviewReport = res.output;
      await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_review", async () => {
        await markStepCompleted(db, caps, jobId, currentStep, reviewReport, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
      });
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "revision", executionId, workerId);
    }

    if (await checkCancelledOrPaused()) {
      await releaseLeaseIfOwned();
      return { status: (await checkCancelledOrPaused())! };
    }
    const yieldAfterReview = await yieldForContinuationIfBudgetReached("revision");
    if (yieldAfterReview) return yieldAfterReview;

    // -----------------------------------------------------------------------
    // STAGE 7: REVISION (if reviewer flagged issues)
    // -----------------------------------------------------------------------
    currentStep = "revision";
    let revisedArticle = await getCompletedStepOutput<typeof draftArticle>(db, jobId, currentStep);
    const resolvedReviewReport = reviewReport!;
    if (!revisedArticle) {
      await markStepRunning(db, caps, jobId, currentStep, "revising", execCtx);
      if (resolvedReviewReport.needsRevision || (resolvedReviewReport.issues && resolvedReviewReport.issues.length > 0)) {
        const sysPrompt = await composeLayeredSystemPrompt({
          db,
          taskType: "article_editing",
          taskInstructions:
            "Revise the Persian dental article draft to fix all reviewer issues, remove unsupported claims, improve Persian clarity, and preserve valid Dentalfy blocks JSON structure.",
        });
        const res = await executeWithFailover<NonNullable<typeof draftArticle>>({
          env,
          taskType: "article_editing",
          jobId,
          structured: true,
          adapterFactory,
          sleepMs: params.sleepMs,
          maxTotalDurationMs: getStepTimeout(currentStep),
          heartbeatIntervalMs,
          onProgress: buildAiProgressHook({ db, caps, jobId, stepName: currentStep, ...execCtx }),
          request: {
            systemPrompt: sysPrompt,
            userPrompt: `Original Draft: ${JSON.stringify(draftArticle)}\nReviewer Issues: ${JSON.stringify(resolvedReviewReport.issues)}\nUnsupported Claims: ${JSON.stringify(resolvedReviewReport.unsupportedClaims)}\nPersian Issues: ${JSON.stringify(resolvedReviewReport.persianIssues)}`,
            maxOutputTokens: 4500,
          },
        });
        modelsUsed.add(`${res.providerName}:${res.modelId}`);
        revisedArticle = res.output;
        await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_revision", async () => {
          await markStepCompleted(db, caps, jobId, currentStep, revisedArticle, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
        });
        stepsExecutedThisRun++;
      } else {
        revisedArticle = draftArticle;
        await markStepCompleted(db, caps, jobId, currentStep, revisedArticle, "none", "no_revision_needed", 0, execCtx);
      }
      await markStepQueued(db, caps, jobId, "reference_check", executionId, workerId);
    }
    const finalArticle = revisedArticle!;

    // -----------------------------------------------------------------------
    // STAGE 8: REFERENCE VERIFICATION
    // -----------------------------------------------------------------------
    currentStep = "reference_check";
    let verifiedUsedRefs = await getCompletedStepOutput<VerifiedReference[]>(db, jobId, currentStep);
    if (!verifiedUsedRefs) {
      await markStepRunning(db, caps, jobId, currentStep, "checking_references", execCtx);
      const indices =
        Array.isArray(finalArticle.citedReferenceIndices) && finalArticle.citedReferenceIndices.length > 0
          ? finalArticle.citedReferenceIndices
          : researchResult.references.map((_, idx) => idx + 1);
      verifiedUsedRefs = indices
        .map((idx) => researchResult!.references[idx - 1])
        .filter((r): r is VerifiedReference => Boolean(r && r.verified));
      if (verifiedUsedRefs.length === 0) {
        verifiedUsedRefs = researchResult.references.slice(0, 4);
      }
      await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_verified_refs", async () => {
        await markStepCompleted(db, caps, jobId, currentStep, verifiedUsedRefs, "verifier", "crossref+pubmed", 10, execCtx);
        await db.prepare("UPDATE article_jobs SET references_json = ? WHERE id = ?").bind(JSON.stringify(verifiedUsedRefs), jobId).run();
      });
      await markStepQueued(db, caps, jobId, "duplicate_check", executionId, workerId);
    }

    // -----------------------------------------------------------------------
    // STAGE 9: FINAL DUPLICATE DETECTION
    // -----------------------------------------------------------------------
    currentStep = "duplicate_check";
    let finalDedupe = await getCompletedStepOutput<Awaited<ReturnType<typeof evaluateDuplicateContent>>>(db, jobId, currentStep);
    if (!finalDedupe) {
      await markStepRunning(db, caps, jobId, currentStep, "checking_duplicates", execCtx);
      const headings = (finalArticle.blocks || [])
        .filter((b) => b.type === "heading")
        .map((b) => (typeof b.value === "string" ? b.value : String((b.value as any)?.text || "")));

      finalDedupe = await evaluateDuplicateContent(
        db,
        {
          title: finalArticle.title,
          slug: finalArticle.slug,
          summary: finalArticle.summary,
          headings,
          keywords: finalArticle.seoKeywords || finalArticle.tags,
          topic: topicResult.subcategory,
          angle: topicResult.angle,
        },
        {
          veryHighReject: Number(settings?.dedupe_reject_threshold || 0.82),
          highNewAngle: Number(settings?.dedupe_new_angle_threshold || 0.68),
          moderateReview: Number(settings?.dedupe_review_threshold || 0.52),
        }
      );

      await db.prepare("UPDATE article_jobs SET duplicate_score = ? WHERE id = ?").bind(finalDedupe.highestScore, jobId).run();
      await markStepCompleted(db, caps, jobId, currentStep, finalDedupe, "dedupe_engine", "10-layer-hybrid", 15, execCtx);

      if (!finalDedupe.passed) {
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind(`Final duplicate check failed: ${finalDedupe.reason}`, jobId)
          .run();
        leaseReleased = true;
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "duplicate",
          action: "duplicate_rejected",
          description: `مقاله «${finalArticle.title}» در بررسی نهایی تشابه رد شد: ${finalDedupe.reason}`,
          status: "failed",
          jobId,
          errorCode: "DUPLICATE_FINAL_REJECTED",
        }).catch(() => {});
        await createNotification(db, "duplicate_reject", "warning", "رد مقاله در بررسی نهایی تشابه", finalDedupe.reason, jobId);
        return { status: "failed", error: finalDedupe.reason };
      }
      await markStepQueued(db, caps, jobId, "quality_evaluation", executionId, workerId);
    }

    // -----------------------------------------------------------------------
    // STAGE 10: FINAL QUALITY EVALUATION
    // -----------------------------------------------------------------------
    currentStep = "quality_evaluation";
    let qualityAudit = await getCompletedStepOutput<ReturnType<typeof evaluateArticleQuality>>(db, jobId, currentStep);
    if (!qualityAudit) {
      await markStepRunning(db, caps, jobId, currentStep, "evaluating_quality", execCtx);
      let weights: QualityWeights = {
        scientificAccuracy: 25,
        practicalUsefulness: 20,
        originality: 15,
        completeness: 10,
        educationalClarity: 10,
        logicalStructure: 10,
        persianQuality: 5,
        seoQuality: 5,
      };
      try {
        if (settings?.quality_weights_json) weights = JSON.parse(settings.quality_weights_json);
      } catch {
        // keep default weights
      }
      const threshold = Number(settings?.quality_threshold || 85);

      qualityAudit = evaluateArticleQuality({
        title: finalArticle.title,
        summary: finalArticle.summary,
        category: topicResult.categoryName,
        blocks: finalArticle.blocks || [],
        references: verifiedUsedRefs,
        expectedVerifiedRefs: researchResult.references,
        seoTitle: finalArticle.seoTitle,
        seoDescription: finalArticle.seoDescription,
        weights,
        threshold,
        aiRubricScores: resolvedReviewReport?.rubricScores,
        aiReviewerSummary: resolvedReviewReport?.summary,
        aiRevisionNotes: resolvedReviewReport?.issues,
      });

      await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_quality_report", async () => {
        await db
          .prepare(
            `INSERT INTO quality_reports (
               id, job_id, overall_score, passed, threshold_used, dimensions_json,
               safety_flags_json, verified_references_count, unverified_references_count,
               reviewer_summary, revision_notes_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            jobId,
            qualityAudit!.overallScore,
            qualityAudit!.passed ? 1 : 0,
            qualityAudit!.thresholdUsed,
            JSON.stringify(qualityAudit!.dimensions),
            JSON.stringify(qualityAudit!.safetyFlags),
            qualityAudit!.verifiedReferencesCount,
            qualityAudit!.unverifiedReferencesCount,
            qualityAudit!.reviewerSummary,
            JSON.stringify(qualityAudit!.revisionNotes)
          )
          .run();

        await db.prepare("UPDATE article_jobs SET quality_score = ? WHERE id = ?").bind(qualityAudit!.overallScore, jobId).run();
        await markStepCompleted(db, caps, jobId, currentStep, qualityAudit, "quality_rubric", "8-dim-evaluator", 10, execCtx);
      });
      await markStepQueued(db, caps, jobId, "dentalfy_submission", executionId, workerId);
    }

    // -----------------------------------------------------------------------
    // STAGE 11: DENTALFY SUBMISSION
    // -----------------------------------------------------------------------
    currentStep = "dentalfy_submission";
    let submissionOut = await getCompletedStepOutput<{ postId: string; postUrl: string; status: string }>(db, jobId, currentStep);
    if (!submissionOut) {
      await markStepRunning(db, caps, jobId, currentStep, "submitting", execCtx);

      const allowDirectPublish = Boolean(settings?.auto_publish_enabled);
      const requestedStatus = job.requested_submission_status;
      const finalStatus: "pending" | "draft" | "published" = !qualityAudit.passed
        ? "draft"
        : requestedStatus === "draft"
        ? "draft"
        : requestedStatus === "published" && allowDirectPublish
        ? "published"
        : "pending";

      if (!qualityAudit.passed) {
        await createNotification(
          db,
          "quality_below_threshold",
          "warning",
          "امتیاز کیفیت زیر حد نصاب",
          `مقاله "${finalArticle.title}" امتیاز ${qualityAudit.overallScore}/100 گرفت (حداقل ${qualityAudit.thresholdUsed}) و به‌صورت پیش‌نویس ثبت می‌شود.`,
          jobId
        );
      }

      let coverImage = "";
      if (job.enable_images) {
        const media = await fetchDentalfyMediaLibrary(env).catch(() => []);
        if (media.length > 0) {
          coverImage = media[0].url;
        }
      }

      const payload = {
        title: finalArticle.title,
        slug: finalArticle.slug,
        summary: finalArticle.summary,
        category: topicResult.categoryName,
        tags: finalArticle.tags || [],
        content: finalArticle.blocks || [],
        references: verifiedUsedRefs.map((r) => ({
          title: r.title,
          url: r.url,
          authors: r.authors,
          year: r.year,
          source: r.journal,
          doi: r.doi || (r.pmid ? `PMID:${r.pmid}` : undefined),
        })),
        coverImage,
        coverImageAlt: finalArticle.title,
        seoTitle: finalArticle.seoTitle || finalArticle.title,
        seoDescription: finalArticle.seoDescription || finalArticle.summary,
        seoKeywords: finalArticle.seoKeywords || finalArticle.tags || [],
        status: finalStatus,
        allowDirectPublish,
        automationSource: settings?.dentalfy_author_name || "Dentalfy AI Writer",
        automationJobId: jobId,
        idempotencyKey: job.idempotency_key,
      };

      await db
        .prepare("UPDATE article_jobs SET article_payload_json = ?, models_used_json = ? WHERE id = ?")
        .bind(JSON.stringify(payload), JSON.stringify(Array.from(modelsUsed)), jobId)
        .run();

      await recordActivityLog(db, {
        severity: "SUCCESS",
        category: "generation",
        action: "generation_completed",
        description: `تولید و ارزیابی مقاله «${finalArticle.title}» با امتیاز کیفیت ${qualityAudit.overallScore}/100 تکمیل شد.`,
        status: "success",
        jobId,
        durationMs: Date.now() - pipelineStartMs,
        details: {
          title: finalArticle.title,
          qualityScore: qualityAudit.overallScore,
          modelsUsed: Array.from(modelsUsed),
        },
      }).catch(() => {});

      const submitted = await runWithStepTimeout(
        async () => {
          const priorCheck = await checkDentalfySubmissionStatus(env, job.idempotency_key).catch(() => ({
            exists: false,
            post: undefined,
          }));
          return priorCheck.exists && priorCheck.post
            ? {
                post: { ...priorCheck.post, title: payload.title },
                authModeUsed: "author_session" as const,
                endpointUsed: "idempotency_replay",
              }
            : await submitArticleToDentalfy(env, payload);
        },
        getStepTimeout(currentStep),
        "dentalfy_submission"
      );

      const baseUrl = (env.DENTALFY_BASE_URL || settings?.dentalfy_base_url || "https://dentalfy.ir").replace(/\/+$/, "");
      const postId = String(submitted.post._id);
      const postUrl = `${baseUrl}/blog/${submitted.post.slug || postId}`;
      const actualPostStatus = String(submitted.post.status || finalStatus);
      submissionOut = { postId, postUrl, status: actualPostStatus };

      await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_submission_completion", async () => {
        await markStepCompleted(db, caps, jobId, currentStep, submissionOut, "dentalfy_api", submitted.endpointUsed, 50, execCtx);

        await db
          .prepare(
            `INSERT INTO topic_history (id, category_id, category_name, subtopic, topic_title, article_format, job_id, dentalfy_post_id, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            job.category_id || null,
            topicResult!.categoryName,
            topicResult!.subcategory || "",
            finalArticle.title,
            job.article_format,
            jobId,
            postId,
            actualPostStatus
          )
          .run();

        await db
          .prepare("UPDATE category_configs SET last_generated_at = datetime('now') WHERE dentalfy_name = ?")
          .bind(topicResult!.categoryName)
          .run();

        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'completed', current_stage = 'completed', title = ?, slug = ?, summary = ?,
                 requested_submission_status = ?, dentalfy_post_id = ?, dentalfy_post_url = ?, models_used_json = ?,
                 lease_owner = NULL, lease_expires_at = NULL, completed_at = datetime('now'), updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(
            finalArticle.title,
            submitted.post.slug || finalArticle.slug,
            finalArticle.summary,
            actualPostStatus,
            postId,
            postUrl,
            JSON.stringify(Array.from(modelsUsed)),
            jobId
          )
          .run();
      });
      leaseReleased = true;

      const submitAction =
        actualPostStatus === "published"
          ? "article_published"
          : actualPostStatus === "draft"
          ? "article_draft_saved"
          : "article_submitted";

      await recordActivityLog(db, {
        severity: "SUCCESS",
        category: "dentalfy_submit",
        action: submitAction,
        description: `مقاله «${finalArticle.title}» با وضعیت «${actualPostStatus}» در دنتالفای ثبت شد.`,
        status: "success",
        jobId,
        articleId: postId,
        durationMs: Date.now() - pipelineStartMs,
        details: {
          title: finalArticle.title,
          postUrl,
          status: actualPostStatus,
          authModeUsed: submitted.authModeUsed,
          endpointUsed: submitted.endpointUsed,
        },
      }).catch(() => {});

      await createNotification(
        db,
        "article_submitted",
        "success",
        actualPostStatus === "published"
          ? "مقاله جدید منتشر شد"
          : actualPostStatus === "draft"
          ? "مقاله به‌عنوان پیش‌نویس ذخیره شد"
          : "مقاله جدید در صف بررسی تحریریه ثبت شد",
        `مقاله "${finalArticle.title}" با امتیاز کیفیت ${qualityAudit.overallScore}/100 و ${verifiedUsedRefs.length} منبع معتبر ثبت شد (${submitted.endpointUsed}).`,
        jobId
      );
    }

    return {
      status: "completed",
      postId: submissionOut.postId,
      qualityScore: qualityAudit.overallScore,
    };
  } catch (err: any) {
    if (err instanceof AllProvidersUnavailableError) {
      await markStepFailed(db, caps, jobId, currentStep, err.message, {
        executionId,
        workerId,
        executionState: "waiting_for_provider",
        errorCode: "ALL_PROVIDERS_UNAVAILABLE",
        nextRetryAt: err.nextRetryAt,
        waitingReason: err.message,
      });
      if (caps.hasJobVisibilityCols) {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'waiting_for_provider', error_summary = ?, models_used_json = ?, retry_count = retry_count + 1,
                 next_retry_at = ?, lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(
            err.nextRetryAt ? `${err.message} (Next auto-retry: ${err.nextRetryAt})` : err.message,
            JSON.stringify(Array.from(modelsUsed)),
            err.nextRetryAt || null,
            jobId
          )
          .run();
      } else {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'waiting_for_provider', error_summary = ?, models_used_json = ?, retry_count = retry_count + 1,
                 lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(
            err.nextRetryAt ? `${err.message} (Next auto-retry: ${err.nextRetryAt})` : err.message,
            JSON.stringify(Array.from(modelsUsed)),
            jobId
          )
          .run();
      }
      leaseReleased = true;

      await recordActivityLog(db, {
        severity: "WARNING",
        category: "ai_provider",
        action: "providers_unavailable",
        description: err.message,
        status: "warning",
        jobId,
        errorCode: "ALL_PROVIDERS_UNAVAILABLE",
        details: {
          nextRetryAt: err.nextRetryAt,
          rejectedCount: err.rejectedCandidates.length,
          attemptedCount: err.attemptedModels.length,
        },
      }).catch(() => {});
      await createNotification(
        db,
        "providers_unavailable",
        "warning",
        "همه مدل‌های هوش مصنوعی موقتاً در دسترس نیستند",
        `جاب ${jobId} در مرحله ${currentStep} متوقف و با حفظ تمام مراحل قبلی در وضعیت انتظار قرار گرفت.${err.nextRetryAt ? ` تلاش مجدد خودکار: ${err.nextRetryAt}` : ""}`,
        jobId
      );
      return { status: "waiting_for_provider", error: err.message };
    }

    const msg = redactSensitiveString(String(err?.message || err || "Unknown pipeline error"));
    const isAuthFailure =
      err instanceof DentalfyClientError && (err.code === "unauthorized" || err.code === "forbidden");
    const isTimeout = err?.code === "STEP_TIMEOUT" || err?.classified?.category === "timeout" || /timed out/i.test(msg);

    if (isAuthFailure && job.trigger_type === "scheduled") {
      await db
        .prepare("UPDATE automation_settings SET is_paused = 1, updated_at = datetime('now') WHERE id = 'default'")
        .run()
        .catch(() => {});
    }

    await markStepFailed(db, caps, jobId, currentStep, msg, {
      executionId,
      workerId,
      executionState: isTimeout ? "recoverable_failure" : "permanently_failed",
      errorCode: isTimeout
        ? "STEP_TIMEOUT"
        : err?.code
        ? String(err.code)
        : "PIPELINE_ERROR",
      isTimeout,
    });
    await logJob(db, jobId, "error", isAuthFailure ? "dentalfy" : "pipeline", `Stage ${currentStep} failed: ${msg}`);

    await recordActivityLog(db, {
      severity: isAuthFailure ? "CRITICAL" : "ERROR",
      category: currentStep === "dentalfy_submission" ? (isAuthFailure ? "auth" : "dentalfy_submit") : "generation",
      action: isTimeout
        ? "pipeline_step_timeout"
        : currentStep === "dentalfy_submission"
        ? "dentalfy_submission_failed"
        : "pipeline_stage_failed",
      description: `خطا در مرحله ${currentStep}: ${msg}`,
      status: "failed",
      jobId,
      errorCode: isTimeout
        ? "STEP_TIMEOUT"
        : err instanceof DentalfyClientError
        ? `DENTALFY_${err.code.toUpperCase()}`
        : "PIPELINE_ERROR",
      durationMs: Date.now() - pipelineStartMs,
      stackOrDetails: msg,
    }).catch(() => {});

    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'failed', error_summary = ?, retry_count = retry_count + 1,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(msg.slice(0, 500), jobId)
      .run();
    leaseReleased = true;

    await createNotification(db, "job_failed", "error", "خطا در اجرای جاب تولید مقاله", msg.slice(0, 300), jobId);
    return { status: "failed", error: msg };
  } finally {
    await releaseLeaseIfOwned();
  }
}
