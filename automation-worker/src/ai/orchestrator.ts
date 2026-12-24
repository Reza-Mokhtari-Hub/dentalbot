import { normalizeAndValidateDentalfyContent } from "../dentalfy/content.ts";
import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import { classifyHttpError, createProviderAdapter, ProviderApiError, type AIProviderAdapter } from "../providers/adapters.ts";
import { decryptSecret } from "../security/crypto.ts";
import type {
  CanonicalTaskType,
  ClassifiedProviderError,
  D1DatabaseLike,
  GenerateTextRequest,
  GenerateTextResponse,
  ProviderProtocol,
  TaskType,
  WorkerEnv,
} from "../types.ts";
import { hasTable } from "./config.ts";
import { isTimestampAfter, parseUtcMs, recordModelFailure, recordModelSuccess } from "./health.ts";
import {
  recordKeyFailure,
  recordKeySuccess,
  resolveOrderedKeysForExecution,
  shouldRotateApiKeyOnError,
} from "./keyPool.ts";
import {
  selectModelCandidatesForTask,
  type RejectedCandidateInfo,
  type ScoredModelCandidate,
} from "./selection.ts";
import { getTaskSpecification, normalizeTaskKey } from "./tasks.ts";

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

export interface SkippedPreferredModelInfo {
  providerId: string;
  providerName: string;
  modelId: string;
  preferenceMode: "pinned" | "preferred" | "fallback";
  preferenceRank: number | null;
  reasonCode: string;
  reasonDetail: string;
}

export interface OrchestrationProgressEvent {
  phase:
    | "selecting_model"
    | "ai_request_started"
    | "ai_heartbeat"
    | "ai_request_completed"
    | "ai_request_failed";
  providerId?: string;
  providerName?: string;
  modelId?: string;
  attemptNumber?: number;
  fallbackNumber?: number;
  preferenceMode?: "pinned" | "preferred" | "fallback" | null;
  preferenceRank?: number | null;
  isHalfOpenProbe?: boolean;
  selectionScore?: number;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  skippedPreferredModels?: SkippedPreferredModelInfo[];
  errorCode?: string;
  errorMessage?: string;
  durationMs?: number;
  nextRetryAt?: string | null;
}

export interface OrchestratedExecutionResult<T = string> {
  output: T;
  canonicalTask: CanonicalTaskType;
  providerId: string;
  providerName: string;
  modelId: string;
  raw: GenerateTextResponse;
  failoversCount: number;
  attemptsCount: number;
  selectionScore: number;
  preferenceMode: "pinned" | "preferred" | "fallback" | null;
  preferenceRank: number | null;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  skippedPreferredModels: SkippedPreferredModelInfo[];
  selectedCandidates: Array<{ providerId: string; modelId: string; score: number }>;
  rejectedCandidates: RejectedCandidateInfo[];
  isIndependentReview: boolean;
}

export class AllProvidersUnavailableError extends Error {
  public readonly nextRetryAt: string | null;
  public readonly rejectedCandidates: RejectedCandidateInfo[];
  public readonly attemptedModels: Array<{
    providerId: string;
    modelId: string;
    category: string;
    message: string;
  }>;

  constructor(
    message: string,
    public readonly taskType: TaskType,
    details?: {
      nextRetryAt?: string | null;
      rejectedCandidates?: RejectedCandidateInfo[];
      attemptedModels?: Array<{ providerId: string; modelId: string; category: string; message: string }>;
    }
  ) {
    super(message);
    this.name = "AllProvidersUnavailableError";
    this.nextRetryAt = details?.nextRetryAt || null;
    this.rejectedCandidates = details?.rejectedCandidates || [];
    this.attemptedModels = details?.attemptedModels || [];
  }
}

export interface OutputValidationResult {
  ok: boolean;
  reason?: string;
}

export function computePersianCharacterRatio(text: string): number {
  const persianChars = (text.match(/[\u0600-\u06FF]/g) || []).length;
  const latinChars = (text.match(/[A-Za-z]/g) || []).length;
  const totalLetters = persianChars + latinChars;
  if (totalLetters === 0) return 0;
  return persianChars / totalLetters;
}

export function validateStructuredTaskOutput(
  canonicalTask: CanonicalTaskType,
  output: unknown
): OutputValidationResult {
  if (output === null || output === undefined) {
    return { ok: false, reason: "Model returned null/undefined output" };
  }
  if (typeof output !== "object" || Array.isArray(output)) {
    return { ok: false, reason: "Structured output must be a JSON object" };
  }

  const obj = output as Record<string, unknown>;
  const spec = getTaskSpecification(canonicalTask);
  if (spec.requiredJsonKeys && spec.requiredJsonKeys.length > 0) {
    const isMultiTopicCandidates =
      (canonicalTask === "topic_planning" || canonicalTask === "topic_selection") &&
      Array.isArray(obj.candidates) &&
      obj.candidates.length > 0;
    const isQuizPayload =
      canonicalTask === "faq_generation" &&
      Array.isArray(obj.questions) &&
      obj.questions.length > 0;
    if (isMultiTopicCandidates) {
      const validCand = (obj.candidates as unknown[]).some(
        (cand) =>
          cand &&
          typeof cand === "object" &&
          !Array.isArray(cand) &&
          spec.requiredJsonKeys!.every(
            (key) => key in (cand as Record<string, unknown>) && (cand as Record<string, unknown>)[key] !== undefined && (cand as Record<string, unknown>)[key] !== null
          )
      );
      if (!validCand) {
        return {
          ok: false,
          reason: `Candidates array missing required keys (${spec.requiredJsonKeys.join(", ")}) for task "${canonicalTask}"`,
        };
      }
    } else if (isQuizPayload) {
      const validQuiz = (obj.questions as unknown[]).some(
        (q) =>
          q &&
          typeof q === "object" &&
          !Array.isArray(q) &&
          typeof (q as Record<string, unknown>).question === "string" &&
          String((q as Record<string, unknown>).question).trim().length > 0 &&
          Array.isArray((q as Record<string, unknown>).options) &&
          ((q as Record<string, unknown>).options as unknown[]).length >= 2
      );
      if (!validQuiz) {
        return {
          ok: false,
          reason: `Questions array invalid for quiz payload under task "${canonicalTask}"`,
        };
      }
    } else {
      for (const key of spec.requiredJsonKeys) {
        if (!(key in obj) || obj[key] === undefined || obj[key] === null) {
          return { ok: false, reason: `Missing required JSON key "${key}" for task "${canonicalTask}"` };
        }
        if (Array.isArray(obj[key]) && (obj[key] as unknown[]).length === 0 && (key === "blocks" || key === "sections" || key === "establishedFacts")) {
          return { ok: false, reason: `Required array "${key}" cannot be empty for task "${canonicalTask}"` };
        }
      }
    }
  }

  if (canonicalTask === "research_synthesis") {
    const facts = Array.isArray(obj.establishedFacts) ? obj.establishedFacts : [];
    const nonEmptyFacts = facts.filter((f) => typeof f === "string" && f.trim().length > 0);
    if (nonEmptyFacts.length === 0) {
      return { ok: false, reason: "Research synthesis must contain at least one non-empty establishedFact" };
    }
  }

  if (canonicalTask === "article_drafting" || canonicalTask === "article_expansion" || canonicalTask === "article_rewriting") {
    const blocks = Array.isArray(obj.blocks) ? obj.blocks : [];
    const blockCheck = normalizeAndValidateDentalfyContent(blocks, {
      allowEmpty: false,
      allowImageSlots: true,
    });
    if (!blockCheck.ok) {
      const firstErr = blockCheck.errors[0];
      return {
        ok: false,
        reason: `Article content blocks invalid (${firstErr?.path || "content"}): ${firstErr?.message || "invalid block"}`,
      };
    }
    obj.blocks = blockCheck.blocks;

    const combinedText = `${String(obj.title || "")} ${String(obj.summary || "")} ${blockCheck.blocks
      .map((b: any) => {
        if (typeof b?.value === "string") return b.value;
        if (b?.type === "image_slot" && b?.value && typeof b.value === "object") {
          return `${String(b.value.altFa || "")} ${String(b.value.captionFa || "")}`;
        }
        return JSON.stringify(b?.value || "");
      })
      .join(" ")}`;
    if (combinedText.trim().length < 25) {
      return { ok: false, reason: "Article blocks text is too short / empty" };
    }
    if (computePersianCharacterRatio(combinedText) < 0.15) {
      return { ok: false, reason: "Article content failed Persian language verification check" };
    }
  }

  return { ok: true };
}

async function logOrchestrationAttempt(params: {
  db: D1DatabaseLike;
  jobId?: string;
  canonicalTask: CanonicalTaskType;
  candidate: ScoredModelCandidate;
  attemptNumber: number;
  fallbackNumber: number;
  succeeded: boolean;
  durationMs: number;
  failureCategory?: string | null;
  httpStatus?: number | null;
  errorMessage?: string | null;
  retryAfterSeconds?: number | null;
  nextRetryAt?: string | null;
  nextCandidate?: ScoredModelCandidate | null;
  rejectedCandidates: RejectedCandidateInfo[];
}) {
  if (!(await hasTable(params.db, "model_failure_history"))) return;
  try {
    await params.db
      .prepare(
        `INSERT INTO model_failure_history (
           id, job_id, task_key, provider_id, model_id, attempt_number, fallback_number,
           health_status, compatibility_status, selection_score, failure_category, error_code,
           error_message, response_duration_ms, retry_after_seconds, next_retry_at,
           selected_fallback_provider_id, selected_fallback_model_id, rejected_candidates_json, succeeded
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        params.jobId || null,
        params.canonicalTask,
        params.candidate.providerId,
        params.candidate.modelId,
        params.attemptNumber,
        params.fallbackNumber,
        params.candidate.modelHealthStatus,
        params.candidate.compatibilityStatus,
        params.candidate.selectionScore,
        params.failureCategory || null,
        params.httpStatus ?? null,
        params.errorMessage ? redactSensitiveString(params.errorMessage).slice(0, 400) : null,
        params.durationMs,
        params.retryAfterSeconds ?? null,
        params.nextRetryAt || null,
        params.nextCandidate?.providerId || null,
        params.nextCandidate?.modelId || null,
        JSON.stringify(params.rejectedCandidates.slice(0, 20)),
        params.succeeded ? 1 : 0
      )
      .run();
  } catch {
    // non-fatal audit trace
  }
}

async function persistJobOrchestrationState(params: {
  db: D1DatabaseLike;
  jobId?: string;
  canonicalTask: CanonicalTaskType;
  currentProviderId: string | null;
  currentModelId: string | null;
  attemptNumber: number;
  fallbackNumber: number;
  nextRetryAt: string | null;
  failedModels: Array<{ providerId: string; modelId: string; category: string; message: string }>;
  selectedCandidates: Array<{ providerId: string; modelId: string; score: number }>;
  rejectedCandidates: RejectedCandidateInfo[];
}) {
  if (!params.jobId || !(await hasTable(params.db, "job_orchestration_state"))) return;
  try {
    await params.db
      .prepare(
        `INSERT INTO job_orchestration_state (
           job_id, current_task_key, current_provider_id, current_model_id,
           attempt_number, fallback_number, next_retry_at,
           failed_models_json, selected_models_json, rejected_candidates_json,
           attempt_history_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(job_id) DO UPDATE SET
           current_task_key = excluded.current_task_key,
           current_provider_id = excluded.current_provider_id,
           current_model_id = excluded.current_model_id,
           attempt_number = excluded.attempt_number,
           fallback_number = excluded.fallback_number,
           next_retry_at = excluded.next_retry_at,
           failed_models_json = excluded.failed_models_json,
           selected_models_json = excluded.selected_models_json,
           rejected_candidates_json = excluded.rejected_candidates_json,
           attempt_history_json = excluded.attempt_history_json,
           updated_at = datetime('now')`
      )
      .bind(
        params.jobId,
        params.canonicalTask,
        params.currentProviderId,
        params.currentModelId,
        params.attemptNumber,
        params.fallbackNumber,
        params.nextRetryAt,
        JSON.stringify(params.failedModels),
        JSON.stringify(params.selectedCandidates),
        JSON.stringify(params.rejectedCandidates.slice(0, 25)),
        JSON.stringify(params.failedModels.slice(-20))
      )
      .run();
  } catch {
    // non-fatal if job doesn't exist or test DB lacks FK parent
  }
}

const EDITORIAL_LOW_THINKING_TASKS = new Set<string>([
  "topic_selection",
  "topic_planning",
  "research",
  "research_synthesis",
  "article_outline",
  "article_outlining",
  "article_writing",
  "article_drafting",
  "article_expansion",
  "article_rewriting",
  "article_editing",
  "medical_evidence_review",
  "medical_accuracy_review",
  "quality_evaluation",
  "content_review",
  "fact_checking",
  "duplicate_detection",
  "reference_validation",
  "reference_verification",
  "persian_language_review",
  "final_article_validation",
  "seo_optimization",
  "seo_metadata",
  "faq_generation",
  "readability_editing",
  "title_generation",
  "meta_description",
  "summary_generation",
  "category_classification",
  "image_query_generation",
  "image_relevance_check",
]);

export async function orchestrateAiTask<T = string>(params: {
  env: WorkerEnv;
  taskType: TaskType | string;
  jobId?: string;
  request: GenerateTextRequest;
  structured?: boolean;
  skipOutputValidation?: boolean;
  skipFailureHealthRecordingOnOutputError?: boolean;
  excludeModelKeys?: Set<string> | string[];
  preferExcludeModelKeys?: Set<string> | string[];
  adapterFactory?: AdapterFactory;
  sleepMs?: (ms: number) => Promise<void>;
  now?: Date;
  maxTotalDurationMs?: number;
  maxCandidatesToTry?: number;
  heartbeatIntervalMs?: number;
  onProgress?: (event: OrchestrationProgressEvent) => Promise<void> | void;
  shouldAbort?: () => Promise<{ abort: boolean; reason?: string }> | { abort: boolean; reason?: string };
}): Promise<OrchestratedExecutionResult<T>> {
  const { env, taskType, jobId, request, structured } = params;
  const db = env.DB;
  const factory = params.adapterFactory || createProviderAdapter;
  const sleep = params.sleepMs || ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxTotalDurationMs = Math.max(2000, params.maxTotalDurationMs ?? 60_000);
  const maxCandidatesToTry = Math.max(1, params.maxCandidatesToTry ?? 6);
  const heartbeatIntervalMs = params.heartbeatIntervalMs ?? 5_000;
  let deadlineMs = Date.now() + maxTotalDurationMs;

  const emitProgress = async (evt: OrchestrationProgressEvent) => {
    if (!params.onProgress) return;
    try {
      await params.onProgress(evt);
    } catch {
      // non-fatal observability hook
    }
  };

  // Task normalization MUST fail explicitly if unknown
  const canonicalTask = normalizeTaskKey(taskType);
  await emitProgress({ phase: "selecting_model" });
  const workersAiAvailable = Boolean(
    env.AI || (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN)
  );
  const hardExcludeSet = params.excludeModelKeys
    ? new Set(Array.from(params.excludeModelKeys))
    : undefined;
  const preferExcludeSet = params.preferExcludeModelKeys
    ? new Set(Array.from(params.preferExcludeModelKeys))
    : undefined;

  let plan = await selectModelCandidatesForTask(db, canonicalTask, {
    workersAiAvailable,
    now: params.now,
    excludeKeys: hardExcludeSet,
  });

  let isIndependentReview = true;
  if (preferExcludeSet && preferExcludeSet.size > 0) {
    const independentCandidates = plan.candidates.filter(
      (c) => !preferExcludeSet.has(`${c.providerId}::${c.modelId}`)
    );
    if (independentCandidates.length > 0) {
      const mergedExcluded = new Set([...(hardExcludeSet ? Array.from(hardExcludeSet) : []), ...Array.from(preferExcludeSet)]);
      plan = await selectModelCandidatesForTask(db, canonicalTask, {
        workersAiAvailable,
        now: params.now,
        excludeKeys: mergedExcluded,
      });
      if (jobId) {
        await db
          .prepare(
            `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message, details_json)
             VALUES (?, ?, 'info', 'model_selection', ?, ?, 'independent_reviewer_selected', ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            jobId,
            plan.candidates[0]?.providerId || "none",
            plan.candidates[0]?.modelId || "none",
            `مدل‌های نویسنده مقاله (${Array.from(preferExcludeSet).join(", ")}) برای تضمین استقلال بازبینی علمی (${canonicalTask}) کنار گذاشته شدند و مدل مستقل ${plan.candidates[0]?.providerId}/${plan.candidates[0]?.modelId} انتخاب شد.`,
            JSON.stringify({ excluded_writer_models: Array.from(preferExcludeSet), selected: `${plan.candidates[0]?.providerId}::${plan.candidates[0]?.modelId}` })
          )
          .run()
          .catch(() => {});
      }
    } else if (plan.candidates.length > 0) {
      isIndependentReview = false;
      if (jobId) {
        await db
          .prepare(
            `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message, details_json)
             VALUES (?, ?, 'warn', 'model_selection', ?, ?, 'non_independent_review', ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            jobId,
            plan.candidates[0]?.providerId || "none",
            plan.candidates[0]?.modelId || "none",
            `non-independent review: هیچ مدل مستقلی غیر از مدل نویسنده برای ${canonicalTask} در دسترس نبود و ناچار از مدل ${plan.candidates[0]?.providerId}/${plan.candidates[0]?.modelId} استفاده شد.`,
            JSON.stringify({ writer_models: Array.from(preferExcludeSet), selected: `${plan.candidates[0]?.providerId}::${plan.candidates[0]?.modelId}` })
          )
          .run()
          .catch(() => {});
      }
    }
  }

  const skippedPreferredModels: SkippedPreferredModelInfo[] = plan.rejectedCandidates
    .filter(
      (r) =>
        r.preferenceMode === "pinned" ||
        r.preferenceMode === "preferred" ||
        r.preferenceMode === "fallback"
    )
    .map((r) => ({
      providerId: r.providerId,
      providerName: r.providerName,
      modelId: r.modelId,
      preferenceMode: r.preferenceMode as "pinned" | "preferred" | "fallback",
      preferenceRank: r.preferenceRank ?? null,
      reasonCode: r.reasonCode,
      reasonDetail: r.reasonDetail,
    }));

  if (skippedPreferredModels.length > 0) {
    const firstValid = plan.candidates[0] || null;
    const rank1Skipped = skippedPreferredModels.find((s) => s.preferenceRank === 1) || skippedPreferredModels[0];
    const skipSummary = skippedPreferredModels
      .map(
        (s) =>
          `مدل ${s.providerId}/${s.modelId} (رتبه #${s.preferenceRank ?? "-"}, ${s.preferenceMode}): ${s.reasonCode} — ${s.reasonDetail}`
      )
      .join(" | ");
    const persianMsg = firstValid
      ? `رد شدن مدل ترجیحی ردیف ${rank1Skipped.preferenceRank ?? 1} (${rank1Skipped.providerId}/${rank1Skipped.modelId}) برای ${canonicalTask} به دلیل «${rank1Skipped.reasonDetail}» (${rank1Skipped.reasonCode})؛ استفاده از مدل جایگزین ${firstValid.providerId}/${firstValid.modelId} (رتبه #${firstValid.preferenceRank ?? "خودکار"}). جزئیات: ${skipSummary}`
      : `رد شدن مدل ترجیحی ردیف ${rank1Skipped.preferenceRank ?? 1} (${rank1Skipped.providerId}/${rank1Skipped.modelId}) برای ${canonicalTask} و نبود هیچ مدل سالم جایگزین: ${skipSummary}`;
    await db
      .prepare(
        `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message, details_json)
         VALUES (?, ?, 'warn', 'model_selection', ?, ?, 'preferred_model_skipped', ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        jobId || null,
        firstValid?.providerId || skippedPreferredModels[0].providerId,
        firstValid?.modelId || skippedPreferredModels[0].modelId,
        redactSensitiveString(persianMsg).slice(0, 1000),
        JSON.stringify({
          task_key: canonicalTask,
          rank1_skip_reason_fa: `رد شدن رتبه ۱ (${rank1Skipped.modelId}): ${rank1Skipped.reasonDetail}`,
          skipped_preferred_models: skippedPreferredModels,
          selected_provider_id: firstValid?.providerId || null,
          selected_model_id: firstValid?.modelId || null,
          selected_preference_rank: firstValid?.preferenceRank ?? null,
          selected_preference_mode: firstValid?.preferenceMode ?? null,
        })
      )
      .run()
      .catch(() => {});
  }

  if (plan.candidates.length === 0) {
    const reasonSummary = plan.rejectedCandidates
      .slice(0, 4)
      .map((r) => `${r.providerName}/${r.modelId}: ${r.reasonCode}`)
      .join(" | ");
    const msg = plan.freeOnlyMode
      ? `No eligible free-tier models configured or healthy for task "${canonicalTask}".${reasonSummary ? ` (${reasonSummary})` : ""}`
      : `No eligible models configured or healthy for task "${canonicalTask}".${reasonSummary ? ` (${reasonSummary})` : ""}`;

    await persistJobOrchestrationState({
      db,
      jobId,
      canonicalTask,
      currentProviderId: null,
      currentModelId: null,
      attemptNumber: 0,
      fallbackNumber: 0,
      nextRetryAt: plan.earliestRetryAt,
      failedModels: [],
      selectedCandidates: [],
      rejectedCandidates: plan.rejectedCandidates,
    });

    throw new AllProvidersUnavailableError(msg, canonicalTask, {
      nextRetryAt: plan.earliestRetryAt,
      rejectedCandidates: plan.rejectedCandidates,
      attemptedModels: [],
    });
  }

  let failoversCount = 0;
  let totalAttempts = 0;
  let lastQuotaEventId: string | null = null;
  const triedKeys = new Set<string>();
  const skipProviderIdsInCall = new Set<string>();
  const failedModels: Array<{ providerId: string; modelId: string; category: string; message: string }> = [];
  const cooldownTimes: string[] = [];
  if (plan.earliestRetryAt) cooldownTimes.push(plan.earliestRetryAt);

  const selectedSummary = plan.candidates.map((c) => ({
    providerId: c.providerId,
    modelId: c.modelId,
    score: c.selectionScore,
  }));

  const limitedCandidates = plan.candidates.slice(0, maxCandidatesToTry);
  let budgetExceeded = false;
  if (maxTotalDurationMs >= 15_000) {
    deadlineMs = Date.now() + maxTotalDurationMs;
  }

  for (let i = 0; i < limitedCandidates.length; i++) {
    if (params.shouldAbort) {
      const abortState = await Promise.resolve(params.shouldAbort()).catch(() => ({ abort: false, reason: undefined }));
      if (abortState.abort) {
        const err: any = new Error(abortState.reason || `Execution aborted during ${canonicalTask}`);
        err.code = "EXECUTION_ABORTED";
        throw err;
      }
    }
    if (Date.now() >= deadlineMs - 500) {
      budgetExceeded = true;
      break;
    }
    const candidate = limitedCandidates[i];
    if (skipProviderIdsInCall.has(candidate.providerId)) {
      continue;
    }
    const candidateKey = `${candidate.providerId}::${candidate.modelId}`;
    if (triedKeys.has(candidateKey)) continue;
    triedKeys.add(candidateKey);

    const currentNowIso = (params.now || new Date()).toISOString();
    const resolvedKeyPool = await resolveOrderedKeysForExecution(db, env, {
      providerId: candidate.providerId,
      protocol: candidate.protocol,
      fallbackEncryptedApiKey: candidate.encryptedApiKey,
      fallbackKeyIv: candidate.keyIv,
      nowIso: currentNowIso,
    });

    if (resolvedKeyPool.decryptErrors.length > 0 && resolvedKeyPool.keys.length === 0) {
      await db
        .prepare(
          `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message)
           VALUES (?, ?, 'error', 'security', ?, ?, 'decrypt_failed', ?)`
        )
        .bind(
          crypto.randomUUID(),
          jobId || null,
          candidate.providerId,
          candidate.modelId,
          resolvedKeyPool.decryptErrors.join(" | ").slice(0, 400)
        )
        .run();
      continue;
    }

    if (resolvedKeyPool.keys.length === 0) {
      if (resolvedKeyPool.earliestRetryAt) {
        cooldownTimes.push(resolvedKeyPool.earliestRetryAt);
      }
      continue;
    }

    await persistJobOrchestrationState({
      db,
      jobId,
      canonicalTask,
      currentProviderId: candidate.providerId,
      currentModelId: candidate.modelId,
      attemptNumber: totalAttempts + 1,
      fallbackNumber: failoversCount,
      nextRetryAt: null,
      failedModels,
      selectedCandidates: selectedSummary,
      rejectedCandidates: plan.rejectedCandidates,
    });

    const outrankingSkipped = skippedPreferredModels.filter((s) => {
      if (!candidate.preferenceMode) return true;
      if (s.preferenceMode === "pinned" && candidate.preferenceMode !== "pinned") return true;
      const sRank = s.preferenceRank ?? 999;
      const cRank = candidate.preferenceRank ?? 999;
      return sRank < cRank || (s.preferenceMode === "preferred" && candidate.preferenceMode === "fallback");
    });
    const skipReasons = outrankingSkipped.map(
      (s) =>
        `رد شدن مدل ترجیحی ردیف ${s.preferenceRank ?? "-"} (${s.providerId}/${s.modelId}، ${s.preferenceMode}): ${s.reasonCode} — ${s.reasonDetail}`
    );
    const runtimeFailReasons = failedModels.map(
      (f) => `${f.providerId}/${f.modelId}: ${f.category} (${f.message.slice(0, 80)})`
    );
    const allFallbackReasons = [...skipReasons, ...runtimeFailReasons];
    const fallbackUsedForCandidate = allFallbackReasons.length > 0 || failoversCount > 0;
    const fallbackReasonForCandidate = allFallbackReasons.length > 0 ? allFallbackReasons.join(" | ") : null;

    const maxAttempts = Math.max(1, Math.min(3, candidate.maxRetries || 1));
    const maxLoopAttempts = Math.max(2, maxAttempts + 1);
    let validationCorrectionTried = false;
    let truncationRetryTried = false;
    let disableJsonMode = false;
    let boostMaxTokens = false;
    let boostedTokenCap = request.maxOutputTokens || 2048;

    let candidateFallbackReason = fallbackReasonForCandidate;
    let candidateFallbackUsed = fallbackUsedForCandidate;
    const keyRotationNotes: string[] = [];
    let stopCandidateLoop = false;

    for (let keyIdx = 0; keyIdx < resolvedKeyPool.keys.length && !stopCandidateLoop; keyIdx++) {
      const activeKey = resolvedKeyPool.keys[keyIdx];
      const hasMoreKeysInPool = keyIdx + 1 < resolvedKeyPool.keys.length;

      const adapter = factory({
        id: candidate.providerId,
        slug: candidate.providerSlug,
        name: candidate.providerName,
        protocol: candidate.protocol,
        baseUrl: candidate.baseUrl,
        apiKey: activeKey.apiKey,
        billingTier: candidate.billingTier,
        workersAiBinding: env.AI,
      });

      const effectiveFallbackReason = [candidateFallbackReason, ...keyRotationNotes]
        .filter(Boolean)
        .join(" | ") || null;
      const effectiveFallbackUsed = candidateFallbackUsed || keyRotationNotes.length > 0;

      for (let attempt = 1; attempt <= maxLoopAttempts; attempt++) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs < 500) {
          budgetExceeded = true;
          stopCandidateLoop = true;
          break;
        }
        totalAttempts += 1;
        const attemptStart = Date.now();
        const effectiveTimeoutMs = Math.max(
          500,
          Math.min(request.timeoutMs || candidate.timeoutMs || 45000, remainingMs)
        );

        await emitProgress({
          phase: "ai_request_started",
          providerId: candidate.providerId,
          providerName: candidate.providerName,
          modelId: candidate.modelId,
          attemptNumber: totalAttempts,
          fallbackNumber: failoversCount,
          preferenceMode: candidate.preferenceMode ?? null,
          preferenceRank: candidate.preferenceRank ?? null,
          isHalfOpenProbe: candidate.asHalfOpenProbe,
          selectionScore: candidate.selectionScore,
          fallbackUsed: effectiveFallbackUsed,
          fallbackReason: effectiveFallbackReason,
          skippedPreferredModels: outrankingSkipped,
        });

        let hbTimer: ReturnType<typeof setInterval> | undefined;
        if (heartbeatIntervalMs > 0) {
          hbTimer = setInterval(() => {
            void emitProgress({
              phase: "ai_heartbeat",
              providerId: candidate.providerId,
              providerName: candidate.providerName,
              modelId: candidate.modelId,
              attemptNumber: totalAttempts,
              preferenceMode: candidate.preferenceMode ?? null,
              preferenceRank: candidate.preferenceRank ?? null,
              durationMs: Date.now() - attemptStart,
            });
          }, heartbeatIntervalMs);
        }

        if (params.shouldAbort) {
          const abortState = await Promise.resolve(params.shouldAbort()).catch(() => ({ abort: false, reason: undefined }));
          if (abortState.abort) {
            if (hbTimer) clearInterval(hbTimer);
            const err: any = new Error(abortState.reason || `Execution aborted before calling ${candidate.modelId}`);
            err.code = "EXECUTION_ABORTED";
            throw err;
          }
        }

        try {
          let output: T;
          let raw: GenerateTextResponse;
          const resolvedThinkingBudget =
            request.thinkingBudget !== undefined
              ? request.thinkingBudget
              : EDITORIAL_LOW_THINKING_TASKS.has(canonicalTask) || EDITORIAL_LOW_THINKING_TASKS.has(String(taskType))
              ? 0
              : undefined;
          const nextMaxTokens = boostMaxTokens
            ? boostedTokenCap
            : request.maxOutputTokens;
          const effectiveRequest: GenerateTextRequest = validationCorrectionTried
            ? {
                ...request,
                thinkingBudget: resolvedThinkingBudget,
                jsonMode: disableJsonMode ? false : request.jsonMode,
                maxOutputTokens: nextMaxTokens,
                userPrompt: `${request.userPrompt}\n\nIMPORTANT: Respond strictly with complete, non-empty valid JSON matching all required keys in Persian where appropriate.`,
                timeoutMs: effectiveTimeoutMs,
              }
            : {
                ...request,
                thinkingBudget: resolvedThinkingBudget,
                maxOutputTokens: nextMaxTokens,
                jsonMode: disableJsonMode ? false : request.jsonMode,
                timeoutMs: effectiveTimeoutMs,
              };

          const runAdapterWithHardTimeout = async <R>(fn: () => Promise<R>): Promise<R> => {
            let guardTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                fn(),
                new Promise<never>((_, reject) => {
                  guardTimer = setTimeout(() => {
                    reject(
                      new ProviderApiError(
                        classifyHttpError(408, `AI request timed out after ${effectiveTimeoutMs}ms`)
                      )
                    );
                  }, effectiveTimeoutMs + 150);
                }),
              ]);
            } finally {
              if (guardTimer) clearTimeout(guardTimer);
            }
          };

          if (structured) {
            const res = await runAdapterWithHardTimeout(() =>
              adapter.generateStructuredOutput<T>(candidate.modelId, effectiveRequest)
            );
            output = res.data;
            raw = res.raw;
            if (
              raw.truncated ||
              raw.finishReason === "MAX_TOKENS" ||
              raw.finishReason === "length" ||
              raw.finishReason === "max_tokens"
            ) {
              throw new ProviderApiError({
                category: "output_truncated",
                httpStatus: 200,
                retryable: !truncationRetryTried,
                skipModelImmediately: truncationRetryTried,
                retryAfterSeconds: 0,
                message: `Structured output truncated (finishReason=${raw.finishReason || "truncated"})`,
              });
            }
            if (!params.skipOutputValidation) {
              const valCheck = validateStructuredTaskOutput(canonicalTask, output);
              if (!valCheck.ok) {
                throw new ProviderApiError({
                  category: "invalid_response",
                  httpStatus: 200,
                  retryable: !validationCorrectionTried,
                  skipModelImmediately: validationCorrectionTried,
                  retryAfterSeconds: 1,
                  message: valCheck.reason || "Output failed editorial validation",
                });
              }
            }
          } else {
            raw = await runAdapterWithHardTimeout(() =>
              adapter.generateText(candidate.modelId, effectiveRequest)
            );
            if (!raw.text || !raw.text.trim()) {
              throw new ProviderApiError({
                category: "empty_response",
                httpStatus: 200,
                retryable: true,
                skipModelImmediately: false,
                retryAfterSeconds: 1,
                message: "Empty text returned",
              });
            }
            const finishReasonTruncated =
              Boolean(raw.truncated) ||
              raw.finishReason === "MAX_TOKENS" ||
              raw.finishReason === "length" ||
              raw.finishReason === "max_tokens";
            if (finishReasonTruncated && (effectiveRequest.maxOutputTokens ?? 1024) >= 64) {
              throw new ProviderApiError({
                category: "output_truncated",
                httpStatus: 200,
                retryable: !truncationRetryTried,
                skipModelImmediately: truncationRetryTried,
                retryAfterSeconds: 0,
                message: `Text output truncated (finishReason=${raw.finishReason || "truncated"})`,
              });
            }
            output = raw.text as unknown as T;
          }

          await recordKeySuccess(db, activeKey.keyId);
          await recordModelSuccess({
            db,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            response: raw,
          });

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
              canonicalTask,
              candidate.providerId,
              candidate.modelId,
              raw.promptTokens,
              raw.completionTokens,
              raw.totalTokens,
              raw.estimatedCostUsd,
              raw.isCostEstimated ? 1 : 0,
              candidate.isFreeTier,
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
              .bind(candidate.providerId, candidate.modelId, lastQuotaEventId)
              .run();
          }

          await logOrchestrationAttempt({
            db,
            jobId,
            canonicalTask,
            candidate,
            attemptNumber: totalAttempts,
            fallbackNumber: failoversCount,
            succeeded: true,
            durationMs: raw.latencyMs,
            rejectedCandidates: plan.rejectedCandidates,
          });

          await persistJobOrchestrationState({
            db,
            jobId,
            canonicalTask,
            currentProviderId: candidate.providerId,
            currentModelId: candidate.modelId,
            attemptNumber: totalAttempts,
            fallbackNumber: failoversCount,
            nextRetryAt: null,
            failedModels,
            selectedCandidates: selectedSummary,
            rejectedCandidates: plan.rejectedCandidates,
          });

          if (hbTimer) clearInterval(hbTimer);

          const keyDesc = activeKey.keyId
            ? ` [key=${activeKey.label}${activeKey.keyMask ? ` (${activeKey.keyMask})` : ""}]`
            : "";
          const execMessage =
            `Task ${canonicalTask} completed via ${candidate.providerId}/${candidate.modelId}${keyDesc} ` +
            `[rank=${candidate.preferenceRank ?? "auto"}, mode=${candidate.preferenceMode ?? "auto"}` +
            `${candidate.asHalfOpenProbe ? ", halfOpenProbe=true" : ""}]` +
            (effectiveFallbackUsed && effectiveFallbackReason
              ? ` — fallback used: ${effectiveFallbackReason}`
              : "");

          await db
            .prepare(
              `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message, details_json)
               VALUES (?, ?, ?, 'model_execution', ?, ?, ?, ?, ?)`
            )
            .bind(
              crypto.randomUUID(),
              jobId || null,
              effectiveFallbackUsed ? "warn" : "info",
              candidate.providerId,
              candidate.modelId,
              effectiveFallbackUsed ? "fallback_model_completed" : "model_completed",
              redactSensitiveString(execMessage).slice(0, 1000),
              JSON.stringify({
                task_key: canonicalTask,
                provider_id: candidate.providerId,
                model_id: candidate.modelId,
                provider_key_id: activeKey.keyId,
                provider_key_label: activeKey.label,
                provider_key_mask: activeKey.keyMask,
                preference_mode: candidate.preferenceMode ?? null,
                preference_rank: candidate.preferenceRank ?? null,
                is_half_open_probe: candidate.asHalfOpenProbe,
                selection_score: candidate.selectionScore,
                attempts_count: totalAttempts,
                failovers_count: failoversCount,
                fallback_used: effectiveFallbackUsed,
                fallback_reason: effectiveFallbackReason,
                skipped_preferred_models: outrankingSkipped,
              })
            )
            .run()
            .catch(() => {});

          await emitProgress({
            phase: "ai_request_completed",
            providerId: candidate.providerId,
            providerName: candidate.providerName,
            modelId: candidate.modelId,
            attemptNumber: totalAttempts,
            fallbackNumber: failoversCount,
            preferenceMode: candidate.preferenceMode ?? null,
            preferenceRank: candidate.preferenceRank ?? null,
            isHalfOpenProbe: candidate.asHalfOpenProbe,
            selectionScore: candidate.selectionScore,
            fallbackUsed: effectiveFallbackUsed,
            fallbackReason: effectiveFallbackReason,
            skippedPreferredModels: outrankingSkipped,
            durationMs: raw.latencyMs,
          });

          return {
            output,
            canonicalTask,
            providerId: candidate.providerId,
            providerName: candidate.providerName,
            modelId: candidate.modelId,
            raw,
            failoversCount,
            attemptsCount: totalAttempts,
            selectionScore: candidate.selectionScore,
            preferenceMode: candidate.preferenceMode ?? null,
            preferenceRank: candidate.preferenceRank ?? null,
            fallbackUsed: effectiveFallbackUsed,
            fallbackReason: effectiveFallbackReason,
            skippedPreferredModels,
            selectedCandidates: selectedSummary,
            rejectedCandidates: plan.rejectedCandidates,
            isIndependentReview,
          };
        } catch (err: any) {
          if (hbTimer) clearInterval(hbTimer);
          const classified: ClassifiedProviderError =
            err instanceof ProviderApiError
              ? err.classified
              : adapter.classifyError(null, String(err?.message || "Unknown provider error"));

          const durationMs = Date.now() - attemptStart;

          await emitProgress({
            phase: "ai_request_failed",
            providerId: candidate.providerId,
            providerName: candidate.providerName,
            modelId: candidate.modelId,
            attemptNumber: totalAttempts,
            fallbackNumber: failoversCount,
            preferenceMode: candidate.preferenceMode ?? null,
            preferenceRank: candidate.preferenceRank ?? null,
            isHalfOpenProbe: candidate.asHalfOpenProbe,
            errorCode: classified.category,
            errorMessage: classified.message,
            durationMs,
          });

          const isModelScopedQuota =
            (classified.category === "rate_limit" ||
              classified.category === "daily_quota" ||
              classified.category === "monthly_quota" ||
              classified.category === "quota_exhausted") &&
            classified.quotaScope === "model";
          const isKeyRotatableError =
            shouldRotateApiKeyOnError(classified.category) &&
            (hasMoreKeysInPool || !isModelScopedQuota);

          // If another healthy API key exists in this provider's pool and the error is quota/rate-limit/credits/auth,
          // do NOT burn retry budget waiting on the exhausted key — rotate immediately to the next key!
          if (isKeyRotatableError && hasMoreKeysInPool) {
            const keyFail = await recordKeyFailure(db, {
              keyId: activeKey.keyId,
              category: classified.category,
              httpStatus: classified.httpStatus,
              message: classified.message,
              retryAfterSeconds: classified.retryAfterSeconds,
            });
            if (classified.category !== "auth_invalid" && keyFail.nextRetryAt) {
              cooldownTimes.push(keyFail.nextRetryAt);
            }

            const nextKey = resolvedKeyPool.keys[keyIdx + 1];
            failoversCount += 1;
            const eventId = crypto.randomUUID();
            lastQuotaEventId = eventId;

            keyRotationNotes.push(
              `چرخش کلید ${activeKey.label} (${activeKey.keyMask || "legacy"}) ← ${nextKey.label} (${nextKey.keyMask || "key"}): ${classified.category}`
            );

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
                canonicalTask,
                candidate.providerId,
                candidate.modelId,
                classified.category,
                classified.httpStatus,
                redactSensitiveString(
                  `[key:${activeKey.label}(${activeKey.keyMask}) -> ${nextKey.label}(${nextKey.keyMask})] ${classified.message}`
                ).slice(0, 400),
                candidate.providerId,
                candidate.modelId
              )
              .run();

            await db
              .prepare(
                `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message, details_json)
                 VALUES (?, ?, 'warn', 'failover', ?, ?, 'api_key_rotated', ?, ?)`
              )
              .bind(
                crypto.randomUUID(),
                jobId || null,
                candidate.providerId,
                candidate.modelId,
                redactSensitiveString(
                  `API key rotation on ${candidate.providerName}/${candidate.modelId}: ${activeKey.label} (${activeKey.keyMask}) failed (${classified.category}, HTTP ${classified.httpStatus ?? "N/A"}) -> switching to ${nextKey.label} (${nextKey.keyMask})`
                ).slice(0, 1000),
                JSON.stringify({
                  from_key_id: activeKey.keyId,
                  from_key_label: activeKey.label,
                  from_key_mask: activeKey.keyMask,
                  to_key_id: nextKey.keyId,
                  to_key_label: nextKey.label,
                  to_key_mask: nextKey.keyMask,
                  category: classified.category,
                  http_status: classified.httpStatus,
                })
              )
              .run()
              .catch(() => {});

            await logOrchestrationAttempt({
              db,
              jobId,
              canonicalTask,
              candidate,
              attemptNumber: totalAttempts,
              fallbackNumber: failoversCount,
              succeeded: false,
              durationMs,
              failureCategory: classified.category,
              httpStatus: classified.httpStatus,
              errorMessage: `Key ${activeKey.label} (${activeKey.keyMask}) rotated -> ${nextKey.label}: ${classified.message}`,
              retryAfterSeconds: classified.retryAfterSeconds,
              nextRetryAt: keyFail.nextRetryAt,
              nextCandidate: candidate,
              rejectedCandidates: plan.rejectedCandidates,
            });

            await recordActivityLog(db, {
              severity: "WARNING",
              category: "ai_provider",
              action: "ai_provider_key_rotated",
              description: `کلید ${activeKey.label} (${activeKey.keyMask || "-"}) از ${candidate.providerName} به دلیل ${classified.category} کنار گذاشته شد؛ جابجایی خودکار به کلید ${nextKey.label} (${nextKey.keyMask || "-"}).`,
              status: "warning",
              jobId: jobId || null,
              providerId: candidate.providerId,
              modelId: candidate.modelId,
              errorCode: `AI_${classified.category.toUpperCase()}`,
              details: {
                taskType: canonicalTask,
                fromKeyId: activeKey.keyId,
                toKeyId: nextKey.keyId,
                httpStatus: classified.httpStatus,
              },
            }).catch(() => {});

            break; // break inner attempt loop -> proceed directly to keyIdx + 1!
          }

          // Allow at most 1 controlled correction attempt on truncation / malformed JSON / invalid_response / unsupported_parameter
          const isTruncationRetry =
            classified.category === "output_truncated" &&
            !truncationRetryTried &&
            attempt < maxLoopAttempts;

          const isOutputAdaptable =
            (classified.category === "malformed_json" ||
              classified.category === "invalid_response" ||
              classified.category === "empty_response" ||
              classified.category === "unsupported_parameter") &&
            !validationCorrectionTried &&
            attempt < maxLoopAttempts;

          const remainingMsForRetry = deadlineMs - Date.now();
          const minRetryHeadroomMs =
            isTruncationRetry || isOutputAdaptable
              ? 6_000
              : (classified.retryAfterSeconds ?? 2) * 1000 + 500;
          const canShortRetry =
            (isTruncationRetry ||
              isOutputAdaptable ||
              (classified.retryable &&
                !classified.skipModelImmediately &&
                attempt < maxAttempts &&
                (classified.retryAfterSeconds === null || classified.retryAfterSeconds <= 8))) &&
            remainingMsForRetry >= minRetryHeadroomMs;

          if (canShortRetry) {
            if (isTruncationRetry) {
              truncationRetryTried = true;
              boostMaxTokens = true;
              const currentCap = Math.max(1024, boostedTokenCap || request.maxOutputTokens || 2000);
              boostedTokenCap = Math.min(8192, Math.max(currentCap + 1024, Math.round(currentCap * 1.6)));
            } else if (isOutputAdaptable) {
              validationCorrectionTried = true;
              if (classified.category === "unsupported_parameter") {
                disableJsonMode = true;
              }
              if (classified.category === "empty_response") {
                boostMaxTokens = true;
                boostedTokenCap = Math.max(request.maxOutputTokens || 1024, 2400);
              }
            }
            const expBackoffSec = Math.min(8, Math.pow(2, attempt - 1));
            const baseSec = isTruncationRetry || isOutputAdaptable ? 0 : Math.max(0, classified.retryAfterSeconds ?? expBackoffSec);
            const jitterMs = isTruncationRetry || isOutputAdaptable || baseSec === 0 ? 0 : Math.floor(Math.random() * 600);
            const maxWaitMs = Math.max(0, deadlineMs - Date.now() - 500);
            const waitMs = Math.min(maxWaitMs, baseSec * 1000 + jitterMs);
            if (waitMs > 0) await sleep(waitMs);
            continue;
          }

          // No more keys left in this provider's pool OR error is model/config specific:
          stopCandidateLoop = true;

          if (isKeyRotatableError && activeKey.keyId) {
            await recordKeyFailure(db, {
              keyId: activeKey.keyId,
              category: classified.category,
              httpStatus: classified.httpStatus,
              message: classified.message,
              retryAfterSeconds: classified.retryAfterSeconds,
            });
          }

          // Update model_health & provider_health circuit breakers unless suppressed for best-effort output validation
          const isOutputOnlyFailure =
            classified.category === "invalid_response" ||
            classified.category === "malformed_json" ||
            classified.category === "empty_response" ||
            classified.category === "output_truncated";
          const failureInfo =
            params.skipFailureHealthRecordingOnOutputError && isOutputOnlyFailure
              ? { nextRetryAt: null as string | null }
              : await recordModelFailure({
                  db,
                  providerId: candidate.providerId,
                  modelId: candidate.modelId,
                  category: classified.category,
                  httpStatus: classified.httpStatus,
                  message: classified.message,
                  retryAfterSeconds: classified.retryAfterSeconds,
                  quotaScope: classified.quotaScope,
                });

          const shouldSkipRestOfProvider =
            classified.category === "auth_invalid" ||
            classified.category === "credits_exhausted" ||
            classified.category === "configuration_missing" ||
            ((classified.category === "rate_limit" ||
              classified.category === "daily_quota" ||
              classified.category === "monthly_quota" ||
              classified.category === "quota_exhausted") &&
              classified.quotaScope !== "model");

          if (shouldSkipRestOfProvider) {
            skipProviderIdsInCall.add(candidate.providerId);
          }

          if (
            classified.category !== "auth_invalid" &&
            classified.category !== "configuration_missing" &&
            failureInfo.nextRetryAt
          ) {
            cooldownTimes.push(failureInfo.nextRetryAt);
          }

          failedModels.push({
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            category: classified.category,
            message: redactSensitiveString(classified.message).slice(0, 200),
          });

          const nextCandidate =
            limitedCandidates
              .slice(i + 1)
              .find(
                (c) =>
                  !triedKeys.has(`${c.providerId}::${c.modelId}`) &&
                  !skipProviderIdsInCall.has(c.providerId)
              ) || null;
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
              canonicalTask,
              candidate.providerId,
              candidate.modelId,
              classified.category,
              classified.httpStatus,
              redactSensitiveString(classified.message).slice(0, 400),
              nextCandidate?.providerId || null,
              nextCandidate?.modelId || null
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
              candidate.providerId,
              candidate.modelId,
              classified.category,
              redactSensitiveString(
                `Failover triggered (${classified.category}, HTTP ${classified.httpStatus ?? "N/A"}): ${classified.message.slice(0, 200)}`
              )
            )
            .run();

          await logOrchestrationAttempt({
            db,
            jobId,
            canonicalTask,
            candidate,
            attemptNumber: totalAttempts,
            fallbackNumber: failoversCount,
            succeeded: false,
            durationMs,
            failureCategory: classified.category,
            httpStatus: classified.httpStatus,
            errorMessage: classified.message,
            retryAfterSeconds: classified.retryAfterSeconds,
            nextRetryAt: failureInfo.nextRetryAt,
            nextCandidate,
            rejectedCandidates: plan.rejectedCandidates,
          });

          await recordActivityLog(db, {
            severity: nextCandidate ? "WARNING" : "ERROR",
            category: "ai_provider",
            action: nextCandidate ? "ai_provider_failover" : "ai_provider_failed",
            description: nextCandidate
              ? `خطای مدل ${candidate.providerName}/${candidate.modelId} (${classified.category})؛ انتقال خودکار به ${nextCandidate.providerName}/${nextCandidate.modelId}.`
              : `خطای مدل ${candidate.providerName}/${candidate.modelId} (${classified.category}): ${redactSensitiveString(classified.message)}`,
            status: nextCandidate ? "warning" : "failed",
            jobId: jobId || null,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            errorCode: `AI_${classified.category.toUpperCase()}`,
            details: {
              taskType: canonicalTask,
              httpStatus: classified.httpStatus,
              fallbackProvider: nextCandidate?.providerName || null,
              fallbackModel: nextCandidate?.modelId || null,
            },
          }).catch(() => {});

          break;
        }
      }
      if (budgetExceeded) break;
    }
    if (budgetExceeded) break;
  }

  const nowIso = (params.now || new Date()).toISOString();
  const futureRetries = cooldownTimes
    .filter((t) => isTimestampAfter(t, nowIso))
    .sort((a, b) => (parseUtcMs(a) ?? 0) - (parseUtcMs(b) ?? 0));
  const earliestRetry = futureRetries[0] || new Date((params.now ? params.now.getTime() : Date.now()) + 120_000).toISOString();

  await persistJobOrchestrationState({
    db,
    jobId,
    canonicalTask,
    currentProviderId: null,
    currentModelId: null,
    attemptNumber: totalAttempts,
    fallbackNumber: failoversCount,
    nextRetryAt: earliestRetry,
    failedModels,
    selectedCandidates: selectedSummary,
    rejectedCandidates: plan.rejectedCandidates,
  });

  // If independent review excluded writer models and all remaining candidates failed at runtime,
  // retry once allowing writer models with an explicit non-independent review warning.
  if (preferExcludeSet && preferExcludeSet.size > 0 && isIndependentReview) {
    if (jobId) {
      await db
        .prepare(
          `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message, details_json)
           VALUES (?, ?, 'warn', 'model_selection', 'fallback', 'writer_models', 'non_independent_review_fallback', ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          jobId,
          `تمام مدل‌های مستقل برای ${canonicalTask} با خطا مواجه شدند؛ بازبینی به‌صورت موقت با مدل نویسنده (non-independent review) انجام می‌شود.`,
          JSON.stringify({ excluded_writer_models: Array.from(preferExcludeSet), reason: budgetExceeded ? "budget_exceeded" : "all_independent_failed" })
        )
        .run()
        .catch(() => {});
    }
    const failedKeys = new Set<string>(
      [
        ...(hardExcludeSet ? Array.from(hardExcludeSet) : []),
        ...failedModels.map((fm) => `${fm.providerId}::${fm.modelId}`),
      ]
    );
    const fallbackRes = await orchestrateAiTask<T>({
      ...params,
      excludeModelKeys: failedKeys,
      preferExcludeModelKeys: undefined,
      maxTotalDurationMs: Math.max(8_000, Math.min(maxTotalDurationMs, 15_000)),
    });
    return { ...fallbackRes, isIndependentReview: false };
  }

  throw new AllProvidersUnavailableError(
    budgetExceeded
      ? `Execution time budget (${maxTotalDurationMs}ms) reached for task "${canonicalTask}" after ${totalAttempts} attempts.`
      : `All ${limitedCandidates.length} eligible models failed for task "${canonicalTask}".`,
    canonicalTask,
    {
      nextRetryAt: earliestRetry,
      rejectedCandidates: plan.rejectedCandidates,
      attemptedModels: failedModels,
    }
  );
}
