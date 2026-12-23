import type { CanonicalTaskType, D1DatabaseLike, ProviderHealthStatus, ProviderProtocol } from "../types.ts";
import {
  getCachedBenchmarksMap,
  LONG_OUTPUT_BENCHMARK_TARGET_WORDS,
  LONG_OUTPUT_FALLBACK_MIN_RATIO,
  LONG_OUTPUT_RANK1_MIN_RATIO,
  type ModelBenchmarkRecord,
} from "./benchmarks.ts";
import { getAiOrchestrationConfig, hasTable, hasColumn, type AiScoringWeights } from "./config.ts";
import { evaluateModelAttemptGate, isTimestampAfter, parseUtcMs, sanitizeIncorrectProviderCooldowns } from "./health.ts";
import { getProviderKeyPoolAvailabilityMap } from "./keyPool.ts";
import { getTaskLookupKeys, getTaskSpecification } from "./tasks.ts";

export interface ScoredModelCandidate {
  routeId: string | null;
  providerId: string;
  providerSlug: string;
  providerName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  billingTier: string;
  encryptedApiKey: string | null;
  keyIv: string | null;
  modelId: string;
  displayName: string;
  priorityOrder: number;
  maxRetries: number;
  timeoutMs: number;
  isFreeTier: number | null;
  contextWindow: number | null;
  supportsVision?: boolean;
  healthStatus: ProviderHealthStatus;
  modelHealthStatus: string;
  compatibilityStatus: string;
  quotaState: string;
  cooldownUntil: string | null;
  asHalfOpenProbe: boolean;
  selectionScore: number;
  scoreBreakdown: {
    health: number;
    compatibility: number;
    reliability: number;
    quality: number;
    speed: number;
    cost: number;
    preferenceBonus: number;
  };
  preferenceMode?: "pinned" | "preferred" | "fallback" | null;
  preferenceRank?: number | null;
  preferenceAssignedBy?: "auto" | "manual" | null;
  lengthObedienceRatio?: number | null;
  glossaryAccuracy?: number | null;
  persianPassed?: boolean | null;
  isUnbenchmarked?: boolean;
  source: "route_chain" | "auto_discovered";
}

export interface RejectedCandidateInfo {
  providerId: string;
  providerName: string;
  modelId: string;
  reasonCode: string;
  reasonDetail: string;
  nextRetryAt: string | null;
  rejectionScope?: "provider" | "model" | "task";
  originalErrorCategory?: string | null;
  cooldownExpiry?: string | null;
  sourceEvent?: string | null;
  isPermanent?: boolean;
  preferenceMode?: "pinned" | "preferred" | "fallback" | "excluded" | null;
  preferenceRank?: number | null;
}

export interface ModelSelectionPlan {
  canonicalTask: CanonicalTaskType;
  freeOnlyMode: boolean;
  allowPaidFallback: boolean;
  fallbackPolicy: "auto_multi_provider" | "same_provider_first" | "strict_chain_only";
  minQualityThreshold: number;
  weights: AiScoringWeights;
  candidates: ScoredModelCandidate[];
  rejectedCandidates: RejectedCandidateInfo[];
  earliestRetryAt: string | null;
}

function computeSpeedScore(avgLatencyMs: number | null): number {
  if (avgLatencyMs === null || !Number.isFinite(avgLatencyMs) || avgLatencyMs <= 0) return 70;
  if (avgLatencyMs <= 1200) return 96;
  if (avgLatencyMs <= 2500) return 85;
  if (avgLatencyMs <= 5000) return 72;
  if (avgLatencyMs <= 10000) return 55;
  return 35;
}

function computeCostScore(isFreeTier: number | null, billingTier: string): number {
  if (isFreeTier === 1) return 100;
  if (billingTier === "free_tier" && isFreeTier !== 0) return 95;
  if (billingTier === "free_trial") return 72;
  if (billingTier === "self_hosted") return 90;
  return 35;
}

const DEFAULT_UNBENCHMARKED_QUALITY_PRIOR = 70;

const LONG_OUTPUT_GATED_TASKS = new Set<CanonicalTaskType>([
  "article_drafting",
  "article_expansion",
  "article_rewriting",
  "article_outline",
]);

const PERSIAN_QUALITY_GATED_TASKS = new Set<CanonicalTaskType>([
  "article_drafting",
  "article_expansion",
  "article_rewriting",
  "article_outline",
  "medical_accuracy_review",
  "content_review",
  "fact_checking",
  "persian_language_review",
  "faq_generation",
  "research_synthesis",
]);

function computeMeasuredQualityScore(
  bm: ModelBenchmarkRecord | undefined,
  compatQualityScore: unknown
): { qualityScore: number; isUnbenchmarked: boolean } {
  const explicitCompat = Number(compatQualityScore);
  const hasBm = Boolean(bm && bm.benchmarkStatus !== "NOT_RUN" && bm.benchmarkStatus !== "ERROR");
  if (!hasBm || !bm) {
    return {
      qualityScore:
        Number.isFinite(explicitCompat) && explicitCompat > 0
          ? explicitCompat
          : DEFAULT_UNBENCHMARKED_QUALITY_PRIOR,
      isUnbenchmarked: true,
    };
  }
  const lenRatio = Math.min(
    1,
    Math.max(0, bm.lengthObedienceRatio ?? bm.longOutputLengthRatio ?? bm.longOutputWords / LONG_OUTPUT_BENCHMARK_TARGET_WORDS)
  );
  const persianRatio = Math.min(1, Math.max(0, bm.persianRatio ?? 0.5));
  const glossaryAcc = Math.min(1, Math.max(0, bm.glossaryAccuracy ?? (bm.persianPassed ? 0.9 : 0.6)));
  const jsonBonus = bm.longOutputJsonValid ? 10 : 0;
  const persianFailPenalty = bm.persianPassed === false ? 30 : 0;
  const measured = Math.round(
    Math.max(10, Math.min(100, lenRatio * 40 + persianRatio * 30 + glossaryAcc * 20 + jsonBonus - persianFailPenalty))
  );
  return {
    qualityScore:
      Number.isFinite(explicitCompat) && explicitCompat > 0
        ? Math.round(measured * 0.65 + explicitCompat * 0.35)
        : measured,
    isUnbenchmarked: false,
  };
}

export async function selectModelCandidatesForTask(
  db: D1DatabaseLike,
  taskInput: string,
  options?: {
    excludeKeys?: Set<string>;
    now?: Date;
    workersAiAvailable?: boolean;
  }
): Promise<ModelSelectionPlan> {
  const spec = getTaskSpecification(taskInput);
  const lookupKeys = getTaskLookupKeys(spec.canonicalKey);
  const nowIso = (options?.now || new Date()).toISOString();

  // Safely auto-heal any provider mistakenly placed in cooldown by a model-specific failure
  await sanitizeIncorrectProviderCooldowns(db);

  const nowDate = options?.now || new Date();
  const [settings, orchConfig, hasMh, hasCompat, hasTaskCfg, hasPrefsTable, hasTextOutputCol, keyPoolAvailability, benchmarkMap] = await Promise.all([
    db.prepare("SELECT free_only_mode, allow_paid_fallback FROM automation_settings WHERE id = 'default'").first<{
      free_only_mode: number;
      allow_paid_fallback: number;
    }>(),
    getAiOrchestrationConfig(db),
    hasTable(db, "model_health"),
    hasTable(db, "model_task_compatibility"),
    hasTable(db, "ai_task_configs"),
    hasTable(db, "task_model_preferences"),
    hasColumn(db, "provider_models", "supports_text_output"),
    getProviderKeyPoolAvailabilityMap(db, nowIso),
    getCachedBenchmarksMap(db, nowDate),
  ]);

  const freeOnlyMode = settings ? Boolean(settings.free_only_mode) : true;
  const allowPaidFallback = settings ? Boolean(settings.allow_paid_fallback) : false;

  let taskConfig: {
    preferred_provider_id: string | null;
    preferred_model_id: string | null;
    min_quality_threshold: number;
    fallback_policy: string;
    max_retries: number;
    allow_auto_selection: number;
    is_enabled: number;
  } | null = null;

  if (hasTaskCfg) {
    taskConfig = await db
      .prepare("SELECT * FROM ai_task_configs WHERE task_key = ?")
      .bind(spec.canonicalKey)
      .first();
  }

  const fallbackPolicy = (
    taskConfig?.fallback_policy === "same_provider_first" || taskConfig?.fallback_policy === "strict_chain_only"
      ? taskConfig.fallback_policy
      : "auto_multi_provider"
  ) as "auto_multi_provider" | "same_provider_first" | "strict_chain_only";

  const minQualityThreshold = Number(taskConfig?.min_quality_threshold ?? spec.minQualityThreshold);
  const allowAutoSelection = taskConfig ? Boolean(taskConfig.allow_auto_selection) : true;

  if (taskConfig && !taskConfig.is_enabled) {
    return {
      canonicalTask: spec.canonicalKey,
      freeOnlyMode,
      allowPaidFallback,
      fallbackPolicy,
      minQualityThreshold,
      weights: orchConfig.weights,
      candidates: [],
      rejectedCandidates: [
        {
          providerId: "*",
          providerName: "Task Config",
          modelId: "*",
          reasonCode: "TASK_DISABLED",
          reasonDetail: `وظیفه ${spec.canonicalKey} توسط مدیر غیرفعال شده است.`,
          nextRetryAt: null,
          rejectionScope: "task",
          isPermanent: true,
        },
      ],
      earliestRetryAt: null,
    };
  }

  // 1. Load configured task routes (covering canonical + legacy aliases)
  const placeholders = lookupKeys.map(() => "?").join(", ");
  const routeRows = await db
    .prepare(
      `SELECT
         r.id as routeId,
         r.provider_id as providerId,
         r.model_id as modelId,
         r.priority_order as priorityOrder,
         r.max_retries as maxRetries,
         r.timeout_ms as timeoutMs,
         p.slug as providerSlug,
         p.name as providerName,
         p.protocol as protocol,
         p.base_url as baseUrl,
         p.billing_tier as billingTier,
         p.encrypted_api_key as encryptedApiKey,
         p.key_iv as keyIv,
         p.is_enabled as providerEnabled,
         COALESCE(pm.display_name, r.model_id) as displayName,
         pm.context_window as contextWindow,
         pm.supports_json as supportsJson,
         pm.supports_vision as supportsVision,
         pm.supports_embeddings as supportsEmbeddings,
         ${hasTextOutputCol ? "pm.supports_text_output as supportsTextOutput," : "1 as supportsTextOutput,"}
         pm.is_free_tier as isFreeTier,
         COALESCE(pm.is_enabled, 1) as modelEnabled,
         COALESCE(ph.status, 'unknown') as providerHealthStatus,
         ph.cooldown_until as providerCooldownUntil,
         ph.updated_at as providerHealthUpdatedAt,
         ph.last_error_message as providerLastError,
         ph.last_error_code as providerLastErrorCode
       FROM task_model_routes r
       JOIN providers p ON p.id = r.provider_id
       LEFT JOIN provider_models pm ON pm.provider_id = r.provider_id AND pm.model_id = r.model_id
       LEFT JOIN provider_health ph ON ph.provider_id = r.provider_id
       WHERE r.task_type IN (${placeholders}) AND r.is_enabled = 1
       ORDER BY r.priority_order ASC`
    )
    .bind(...lookupKeys)
    .all<Record<string, any>>();

  // 2. Load all discovered provider models for automatic selection & failover
  const discoveredRows =
    fallbackPolicy !== "strict_chain_only" && allowAutoSelection
      ? await db
          .prepare(
            `SELECT
               NULL as routeId,
               pm.provider_id as providerId,
               pm.model_id as modelId,
               1000 as priorityOrder,
               ? as maxRetries,
               ? as timeoutMs,
               p.slug as providerSlug,
               p.name as providerName,
               p.protocol as protocol,
               p.base_url as baseUrl,
               p.billing_tier as billingTier,
               p.encrypted_api_key as encryptedApiKey,
               p.key_iv as keyIv,
               p.is_enabled as providerEnabled,
               pm.display_name as displayName,
               pm.context_window as contextWindow,
               pm.supports_json as supportsJson,
               pm.supports_vision as supportsVision,
               pm.supports_embeddings as supportsEmbeddings,
               ${hasTextOutputCol ? "pm.supports_text_output as supportsTextOutput," : "1 as supportsTextOutput,"}
               pm.is_free_tier as isFreeTier,
               pm.is_enabled as modelEnabled,
               COALESCE(ph.status, 'unknown') as providerHealthStatus,
               ph.cooldown_until as providerCooldownUntil,
               ph.updated_at as providerHealthUpdatedAt,
               ph.last_error_message as providerLastError,
               ph.last_error_code as providerLastErrorCode
             FROM provider_models pm
             JOIN providers p ON p.id = pm.provider_id
             LEFT JOIN provider_health ph ON ph.provider_id = pm.provider_id`
          )
          .bind(taskConfig?.max_retries ?? 2, spec.defaultTimeoutMs)
          .all<Record<string, any>>()
      : { results: [] as Record<string, any>[] };

  // Deduplicate keeping explicit route_chain metadata if present
  const mergedMap = new Map<string, { row: Record<string, any>; source: "route_chain" | "auto_discovered" }>();
  for (const r of routeRows.results) {
    mergedMap.set(`${r.providerId}::${r.modelId}`, { row: r, source: "route_chain" });
  }
  for (const r of discoveredRows.results) {
    const key = `${r.providerId}::${r.modelId}`;
    if (!mergedMap.has(key)) {
      mergedMap.set(key, { row: r, source: "auto_discovered" });
    }
  }

  // Load model_health, compatibility, and usage statistics in bulk
  const healthMap = new Map<string, Record<string, any>>();
  if (hasMh) {
    const mhRows = await db.prepare("SELECT * FROM model_health").all<Record<string, any>>();
    for (const h of mhRows.results) {
      healthMap.set(`${h.provider_id}::${h.model_id}`, h);
    }
  }

  const compatMap = new Map<string, Record<string, any>>();
  if (hasCompat) {
    const cRows = await db
      .prepare("SELECT * FROM model_task_compatibility WHERE task_key = ?")
      .bind(spec.canonicalKey)
      .all<Record<string, any>>();
    for (const c of cRows.results) {
      compatMap.set(`${c.provider_id}::${c.model_id}`, c);
    }
  }

  const usageMap = new Map<string, { total: number; ok: number; avgLatency: number }>();
  try {
    const uRows = await db
      .prepare(
        `SELECT provider_id, model_id, COUNT(*) as total, SUM(success) as ok, AVG(latency_ms) as avgLatency
         FROM model_usage
         WHERE created_at >= datetime('now', '-30 days')
         GROUP BY provider_id, model_id`
      )
      .all<{ provider_id: string; model_id: string; total: number; ok: number; avgLatency: number }>();
    for (const u of uRows.results) {
      usageMap.set(`${u.provider_id}::${u.model_id}`, {
        total: Number(u.total || 0),
        ok: Number(u.ok || 0),
        avgLatency: Number(u.avgLatency || 0),
      });
    }
  } catch {
    // ignore if unavailable
  }

  const prefMap = new Map<
    string,
    { preference_mode: string; priority_rank: number; assigned_by: string; rationale_fa: string }
  >();
  if (hasPrefsTable) {
    const pRows = await db
      .prepare(
        `SELECT task_key, provider_id, model_id, preference_mode, priority_rank, assigned_by, rationale_fa
         FROM task_model_preferences
         WHERE task_key IN (${placeholders}) AND is_enabled = 1`
      )
      .bind(...lookupKeys)
      .all<Record<string, any>>();
    const modeWeight: Record<string, number> = {
      excluded: 4,
      pinned: 3,
      preferred: 2,
      fallback: 1,
    };
    for (const p of pRows.results) {
      const k = `${p.provider_id}::${p.model_id}`;
      const existing = prefMap.get(k);
      if (!existing) {
        prefMap.set(k, {
          preference_mode: String(p.preference_mode || "preferred"),
          priority_rank: Number(p.priority_rank || 1),
          assigned_by: String(p.assigned_by || "auto"),
          rationale_fa: String(p.rationale_fa || ""),
        });
      } else {
        const nextW = modeWeight[String(p.preference_mode)] || 0;
        const prevW = modeWeight[existing.preference_mode] || 0;
        if (nextW > prevW || (nextW === prevW && p.task_key === spec.canonicalKey)) {
          prefMap.set(k, {
            preference_mode: String(p.preference_mode || "preferred"),
            priority_rank: Number(p.priority_rank || 1),
            assigned_by: String(p.assigned_by || "auto"),
            rationale_fa: String(p.rationale_fa || ""),
          });
        }
      }
    }
  }

  const candidates: ScoredModelCandidate[] = [];
  const rejectedCandidates: RejectedCandidateInfo[] = [];
  const retryTimes: string[] = [];

  for (const [key, entry] of mergedMap.entries()) {
    const r = entry.row;
    const mh = healthMap.get(key);
    const compat = compatMap.get(key);
    const usage = usageMap.get(key);
    const pref = prefMap.get(key);
    const lowerModel = String(r.modelId).toLowerCase();
    const prefModeTag =
      pref &&
      (pref.preference_mode === "pinned" ||
        pref.preference_mode === "preferred" ||
        pref.preference_mode === "fallback" ||
        pref.preference_mode === "excluded")
        ? (pref.preference_mode as "pinned" | "preferred" | "fallback" | "excluded")
        : null;
    const prefRankTag = pref ? Number(pref.priority_rank || 1) : null;
    const pushRejected = (info: Omit<RejectedCandidateInfo, "preferenceMode" | "preferenceRank">) => {
      rejectedCandidates.push({
        ...info,
        preferenceMode: prefModeTag,
        preferenceRank: prefRankTag,
      });
    };

    if (pref?.preference_mode === "excluded") {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "EXCLUDED_BY_PREFERENCE",
        reasonDetail: pref.rationale_fa || "این مدل برای این وظیفه مستثنی (Excluded) شده است",
        nextRetryAt: null,
        rejectionScope: "task",
        isPermanent: true,
      });
      continue;
    }

    if (options?.excludeKeys?.has(key)) {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "ALREADY_TRIED_IN_JOB",
        reasonDetail: "این مدل قبلاً در همین اجرا خطا داده و موقتاً کنار گذاشته شد",
        nextRetryAt: null,
        rejectionScope: "model",
        isPermanent: false,
      });
      continue;
    }

    // Credentials & Workers AI binding / Multi-Key Pool check
    const poolAvail = keyPoolAvailability.get(String(r.providerId));
    if (r.protocol === "cloudflare_ai") {
      const hasWorkersAiConfig =
        Boolean(options?.workersAiAvailable) || Boolean(r.encryptedApiKey && r.keyIv);
      if (!hasWorkersAiConfig || r.providerHealthStatus === "configuration_missing") {
        pushRejected({
          providerId: String(r.providerId),
          providerName: String(r.providerName),
          modelId: String(r.modelId),
          reasonCode: "CONFIGURATION_MISSING",
          reasonDetail: "Cloudflare Workers AI is not configured. Other AI providers can continue operating.",
          nextRetryAt: null,
          rejectionScope: "provider",
          originalErrorCategory: "configuration_missing",
          isPermanent: true,
        });
        continue;
      }
    } else if (!poolAvail ? (!r.encryptedApiKey || !r.keyIv) : !poolAvail.hasAnyConfiguredKey) {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "MISSING_KEY",
        reasonDetail: "کلید API برای این ارائه‌دهنده ثبت نشده است",
        nextRetryAt: null,
        rejectionScope: "provider",
        originalErrorCategory: "auth_invalid",
        isPermanent: true,
      });
      continue;
    } else if (poolAvail && !poolAvail.hasReadyKey) {
      if (poolAvail.earliestRetryAt) retryTimes.push(poolAvail.earliestRetryAt);
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: poolAvail.blockingReasonCode || "ALL_KEYS_UNAVAILABLE",
        reasonDetail: poolAvail.blockingReasonDetail || "هیچ کلید API آماده‌ای برای این ارائه‌دهنده در دسترس نیست",
        nextRetryAt: poolAvail.earliestRetryAt,
        rejectionScope: "provider",
        originalErrorCategory:
          poolAvail.blockingReasonCode === "ALL_KEYS_AUTH_FAILED"
            ? "auth_invalid"
            : poolAvail.blockingReasonCode === "ALL_KEYS_QUOTA_EXHAUSTED"
              ? "quota_exhausted"
              : "rate_limit",
        cooldownExpiry: poolAvail.earliestRetryAt,
        isPermanent:
          poolAvail.blockingReasonCode === "ALL_KEYS_DISABLED" ||
          poolAvail.blockingReasonCode === "ALL_KEYS_AUTH_FAILED",
      });
      continue;
    }

    // Output modality check: text/editorial tasks require supportsTextOutput !== 0 and not TTS/Audio/Image/Video/Music/Specialized non-editorial models
    const isKnownAudioOrTts =
      lowerModel.includes("tts") ||
      (lowerModel.includes("audio") && !lowerModel.includes("audio-in")) ||
      lowerModel.includes("imagen") ||
      lowerModel.includes("nano-banana") ||
      lowerModel.includes("veo") ||
      lowerModel.includes("lyria") ||
      lowerModel.includes("robotics") ||
      lowerModel.includes("computer-use") ||
      lowerModel.includes("flash-live") ||
      lowerModel.includes("live-preview") ||
      /-live-\d+/.test(lowerModel) ||
      lowerModel.endsWith("-live") ||
      lowerModel.includes("antigravity") ||
      lowerModel.includes("deep-research") ||
      lowerModel.includes("transcribe") ||
      lowerModel.includes("gemini-omni") ||
      lowerModel.includes("omni-flash") ||
      lowerModel.includes("customtools") ||
      lowerModel === "aqa" ||
      lowerModel.startsWith("aqa-");
    if (r.supportsTextOutput === 0 || isKnownAudioOrTts) {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "INCOMPATIBLE_OUTPUT_MODALITY",
        reasonDetail: "مدل فاقد پشتیبانی از خروجی متنی (Text Output) برای این وظیفه است",
        nextRetryAt: null,
        rejectionScope: "model",
        originalErrorCategory: "incompatible_output_modality",
        isPermanent: true,
      });
      continue;
    }

    // Embedding-only models cannot perform text/editorial tasks
    if (r.supportsEmbeddings === 1 && !lowerModel.includes("gemini")) {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "EMBEDDING_ONLY_MODEL",
        reasonDetail: "مدل صرفاً مخصوص بردارهای Embedding است",
        nextRetryAt: null,
        rejectionScope: "model",
        isPermanent: true,
      });
      continue;
    }

    // Structured JSON capability gate: when spec requires JSON, model must support JSON mode
    // (Note: Gemma on Gemini API does not support responseMimeType="application/json")
    const isGemmaGemini = r.protocol === "gemini" && lowerModel.includes("gemma");
    if (spec.requiresJson && (r.supportsJson === 0 || isGemmaGemini)) {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "NO_JSON_SUPPORT",
        reasonDetail: `مدل برای وظیفه ساختاریافته ${spec.canonicalKey} فاقد پشتیبانی JSON است`,
        nextRetryAt: null,
        rejectionScope: "model",
        originalErrorCategory: "unsupported_parameter",
        isPermanent: true,
      });
      continue;
    }

    const inferredVision =
      r.supportsVision === 1 ||
      (r.supportsVision !== 0 &&
        (lowerModel.includes("vision") ||
          lowerModel.includes("-vl") ||
          lowerModel.includes("gpt-4o") ||
          r.protocol === "anthropic_messages" ||
          (r.protocol === "gemini" &&
            (lowerModel.includes("gemini-2") ||
              lowerModel.includes("gemini-3") ||
              lowerModel.includes("gemini-4") ||
              lowerModel.includes("gemini-1.5")))));

    if (spec.requiresVision && !inferredVision) {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "NO_VISION_SUPPORT",
        reasonDetail: `مدل برای وظیفه بینایی ${spec.canonicalKey} فاقد پشتیبانی ورودی تصویر است`,
        nextRetryAt: null,
        rejectionScope: "model",
        originalErrorCategory: "incompatible_output_modality",
        isPermanent: true,
      });
      continue;
    }

    // Strict Free-Only check
    if (freeOnlyMode && !allowPaidFallback) {
      const modelIsFree = r.isFreeTier === 1;
      const providerIsFree = r.billingTier === "free_tier" && r.isFreeTier !== 0;
      if (!modelIsFree && !providerIsFree) {
        pushRejected({
          providerId: String(r.providerId),
          providerName: String(r.providerName),
          modelId: String(r.modelId),
          reasonCode: "PAID_BLOCKED_FREE_ONLY",
          reasonDetail: "در حالت فقط رایگان (Free-Only Mode) مدل غیررایگان مسدود شده است",
          nextRetryAt: null,
          rejectionScope: "model",
          isPermanent: true,
        });
        continue;
      }
    }

    // Context window check when explicitly known and smaller than minimum required
    const contextWindow = typeof r.contextWindow === "number" ? r.contextWindow : null;
    if (contextWindow !== null && contextWindow > 0 && contextWindow < spec.minContextWindow) {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "CONTEXT_TOO_SMALL",
        reasonDetail: `پنجره کانتکست (${contextWindow}) از حداقل مورد نیاز (${spec.minContextWindow}) کمتر است`,
        nextRetryAt: null,
        rejectionScope: "model",
        isPermanent: true,
      });
      continue;
    }

    // Task-level compatibility gate (failed/unsupported for this specific task)
    const compatStatus = String(compat?.compatibility_status || "NOT_TESTED");
    if (compatStatus === "UNSUPPORTED" || compatStatus === "FAILED") {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "INCOMPATIBLE_TASK",
        reasonDetail: `مدل برای وظیفه ${spec.canonicalKey} ناسازگار ارزیابی شده (${compatStatus})`,
        nextRetryAt: null,
        rejectionScope: "task",
        originalErrorCategory: compat?.last_error_category || "unsupported_parameter",
        isPermanent: true,
      });
      continue;
    }

    // Duplicate preference check (skip secondary duplicates in auto-discovered pool if marked MODEL_DUPLICATE)
    if (entry.source === "auto_discovered" && mh?.audit_classification === "MODEL_DUPLICATE") {
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: "DUPLICATE_MODEL",
        reasonDetail: `مدل تکراری (همتا با ${mh.duplicate_of || "مدل اصلی"})`,
        nextRetryAt: null,
        rejectionScope: "model",
        isPermanent: true,
      });
      continue;
    }

    // Health, Circuit Breaker, Quota & Audit gate
    const bypassProviderCooldownDueToPool = Boolean(
      poolAvail &&
        poolAvail.hasPoolRows &&
        poolAvail.hasReadyKey &&
        (poolAvail.totalKeysCount > 1 || poolAvail.hasKeyFailureTelemetry) &&
        r.providerHealthStatus !== "configuration_missing"
    );
    const gate = evaluateModelAttemptGate({
      nowIso,
      providerEnabled: r.providerEnabled,
      modelEnabled: r.modelEnabled,
      providerHealthStatus: bypassProviderCooldownDueToPool
        ? (r.providerHealthStatus === "healthy" ? "healthy" : "unknown")
        : r.providerHealthStatus,
      providerCooldownUntil: bypassProviderCooldownDueToPool ? null : r.providerCooldownUntil,
      providerHealthUpdatedAt: r.providerHealthUpdatedAt,
      providerLastError: r.providerLastError,
      modelHealthStatus: mh?.health_status,
      modelCircuitState: mh?.circuit_state,
      modelQuotaState: mh?.quota_state,
      modelCooldownUntil: mh?.cooldown_until,
      modelResetAt: mh?.reset_at,
      modelHealthUpdatedAt: mh?.updated_at,
      modelLastErrorCategory: mh?.last_error_category,
      modelAuditClassification: mh?.audit_classification,
      modelIsArchived: mh?.is_archived,
      modelIsDeprecated: mh?.is_deprecated,
      hasModelHealthTable: hasMh,
    });

    if (!gate.allowed) {
      if (gate.nextRetryAt) retryTimes.push(gate.nextRetryAt);
      pushRejected({
        providerId: String(r.providerId),
        providerName: String(r.providerName),
        modelId: String(r.modelId),
        reasonCode: gate.reasonCode || "UNHEALTHY",
        reasonDetail: gate.reasonDetail || "مدل در شرایط سلامت مناسب نیست",
        nextRetryAt: gate.nextRetryAt || null,
        rejectionScope: gate.rejectionScope || "model",
        originalErrorCategory: gate.originalErrorCategory || null,
        cooldownExpiry: gate.cooldownExpiry || null,
        sourceEvent: gate.sourceEvent || null,
        isPermanent: gate.isPermanent ?? false,
      });
      continue;
    }

    const bm = benchmarkMap.get(key);
    const hasMeasuredBm = Boolean(bm && bm.benchmarkStatus !== "NOT_RUN" && bm.benchmarkStatus !== "ERROR");
    const measuredLengthRatio =
      hasMeasuredBm && bm
        ? bm.lengthObedienceRatio ?? bm.longOutputLengthRatio ?? Number((bm.longOutputWords / LONG_OUTPUT_BENCHMARK_TARGET_WORDS).toFixed(2))
        : null;

    if (LONG_OUTPUT_GATED_TASKS.has(spec.canonicalKey) && hasMeasuredBm && bm) {
      if (!bm.longOutputJsonValid || (measuredLengthRatio !== null && measuredLengthRatio < LONG_OUTPUT_RANK1_MIN_RATIO)) {
        pushRejected({
          providerId: String(r.providerId),
          providerName: String(r.providerName),
          modelId: String(r.modelId),
          reasonCode: "BENCHMARK_LENGTH_BELOW_70_PERCENT",
          reasonDetail: `عملکرد مدل در بنچمارک طول (${measuredLengthRatio !== null ? Math.round(measuredLengthRatio * 100) : 0}٪ هدف) کمتر از ۷۰٪ بوده و برای وظایف نگارش/ساختار بلند مجاز نیست`,
          nextRetryAt: null,
          rejectionScope: "task",
          isPermanent: false,
        });
        continue;
      }
    }

    // Multi-factor weighted score (0-100)
    const mhScore = mh
      ? Number(mh.health_score ?? 65)
      : r.providerHealthStatus === "healthy"
        ? 85
        : 68;
    const healthScore = gate.asHalfOpenProbe ? Math.min(45, mhScore) : mhScore;

    const compatibilityScore =
      compatStatus === "PASSED"
        ? Number(compat?.compatibility_score ?? 95)
        : compatStatus === "PARTIALLY_PASSED"
          ? Number(compat?.compatibility_score ?? 72)
          : r.supportsJson === 1 && spec.requiresJson
            ? 65
            : 58;

    const reliabilityScore =
      usage && usage.total > 0 ? Math.round((usage.ok / usage.total) * 100) : 75;

    const { qualityScore, isUnbenchmarked } = computeMeasuredQualityScore(bm, compat?.quality_score);

    const speedScore = computeSpeedScore(
      mh?.avg_latency_ms !== null && mh?.avg_latency_ms !== undefined
        ? Number(mh.avg_latency_ms)
        : usage?.avgLatency ?? bm?.benchmarkLatencyMs ?? null
    );
    const costScore = computeCostScore(r.isFreeTier ?? null, String(r.billingTier || "unknown"));

    const w = orchConfig.weights;
    let totalScore =
      healthScore * w.health +
      compatibilityScore * w.compatibility +
      reliabilityScore * w.reliability +
      qualityScore * w.quality +
      speedScore * w.speed +
      costScore * w.cost;

    let preferenceBonus = 0;
    if (pref) {
      const rank = Math.max(1, Number(pref.priority_rank || 1));
      if (pref.preference_mode === "pinned") {
        preferenceBonus += Math.max(36, 48 - (rank - 1) * 3);
      } else if (pref.preference_mode === "preferred") {
        preferenceBonus += Math.max(16, 26 - (rank - 1) * 4);
      } else if (pref.preference_mode === "fallback") {
        preferenceBonus += Math.max(4, 10 - (rank - 1) * 2);
      }
    }
    if (
      taskConfig &&
      taskConfig.preferred_provider_id === r.providerId &&
      (!taskConfig.preferred_model_id || taskConfig.preferred_model_id === r.modelId)
    ) {
      preferenceBonus += 30;
    }
    if (mh?.is_preferred) {
      preferenceBonus += 18;
    }
    if (typeof mh?.priority_override === "number" && mh.priority_override !== 100) {
      preferenceBonus += Math.max(-25, Math.min(25, (100 - mh.priority_override) * 0.25));
    }
    if (entry.source === "route_chain") {
      // Explicit configured route chain preserves deterministic priority ordering unless unhealthy
      preferenceBonus += Math.max(4, 22 - Math.min(18, Number(r.priorityOrder || 1) * 2));
    }
    if (fallbackPolicy === "same_provider_first" && taskConfig?.preferred_provider_id === r.providerId) {
      preferenceBonus += 12;
    }

    if (PERSIAN_QUALITY_GATED_TASKS.has(spec.canonicalKey) && hasMeasuredBm && bm && bm.persianPassed === false) {
      preferenceBonus -= 28;
    }

    totalScore = Number((totalScore + preferenceBonus).toFixed(2));

    candidates.push({
      routeId: r.routeId || null,
      providerId: String(r.providerId),
      providerSlug: String(r.providerSlug),
      providerName: String(r.providerName),
      protocol: r.protocol as ProviderProtocol,
      baseUrl: String(r.baseUrl),
      billingTier: String(r.billingTier || "unknown"),
      encryptedApiKey: r.encryptedApiKey || null,
      keyIv: r.keyIv || null,
      modelId: String(r.modelId),
      displayName: String(r.displayName || r.modelId),
      priorityOrder: Number(r.priorityOrder || 1000),
      maxRetries: Number(r.maxRetries || taskConfig?.max_retries || 2),
      timeoutMs: Number(r.timeoutMs || spec.defaultTimeoutMs),
      isFreeTier: r.isFreeTier ?? null,
      contextWindow,
      supportsVision: inferredVision,
      healthStatus: r.providerHealthStatus as ProviderHealthStatus,
      modelHealthStatus: String(mh?.health_status || r.providerHealthStatus || "unknown"),
      compatibilityStatus: compatStatus,
      quotaState: String(mh?.quota_state || "UNKNOWN"),
      cooldownUntil: mh?.cooldown_until || r.providerCooldownUntil || null,
      asHalfOpenProbe: Boolean(gate.asHalfOpenProbe),
      selectionScore: totalScore,
      scoreBreakdown: {
        health: Math.round(healthScore),
        compatibility: Math.round(compatibilityScore),
        reliability: Math.round(reliabilityScore),
        quality: Math.round(qualityScore),
        speed: Math.round(speedScore),
        cost: Math.round(costScore),
        preferenceBonus: Number(preferenceBonus.toFixed(1)),
      },
      preferenceMode:
        pref && (pref.preference_mode === "pinned" || pref.preference_mode === "preferred" || pref.preference_mode === "fallback")
          ? pref.preference_mode
          : null,
      preferenceRank: pref ? Number(pref.priority_rank || 1) : null,
      preferenceAssignedBy: pref ? (pref.assigned_by === "manual" ? "manual" : "auto") : null,
      lengthObedienceRatio: measuredLengthRatio,
      glossaryAccuracy: hasMeasuredBm && bm ? bm.glossaryAccuracy : null,
      persianPassed: hasMeasuredBm && bm ? bm.persianPassed : null,
      isUnbenchmarked,
      source: entry.source,
    });
  }

  const prefModeTier = (mode: ScoredModelCandidate["preferenceMode"]): number => {
    if (mode === "pinned") return 0;
    if (mode === "preferred") return 1;
    if (mode === "fallback") return 2;
    return 3;
  };

  candidates.sort((a, b) => {
    // Hard Tier A vs Tier B priority: any usable task_model_preferences entry
    // (pinned / preferred / fallback) ALWAYS precedes unpreferred auto-scored candidates.
    const aHasPref = a.preferenceMode !== null && a.preferenceMode !== undefined;
    const bHasPref = b.preferenceMode !== null && b.preferenceMode !== undefined;
    if (aHasPref !== bHasPref) {
      return aHasPref ? -1 : 1;
    }

    if (aHasPref && bHasPref) {
      const aPinned = a.preferenceMode === "pinned" ? 0 : 1;
      const bPinned = b.preferenceMode === "pinned" ? 0 : 1;
      if (aPinned !== bPinned) return aPinned - bPinned;

      const aRank = Number.isFinite(Number(a.preferenceRank)) ? Number(a.preferenceRank) : 999;
      const bRank = Number.isFinite(Number(b.preferenceRank)) ? Number(b.preferenceRank) : 999;
      if (aRank !== bRank) return aRank - bRank;

      const aModeTier = prefModeTier(a.preferenceMode);
      const bModeTier = prefModeTier(b.preferenceMode);
      if (aModeTier !== bModeTier) return aModeTier - bModeTier;
    }

    if (spec.requiresVision && Boolean(a.supportsVision) !== Boolean(b.supportsVision)) {
      return a.supportsVision ? -1 : 1;
    }

    if (fallbackPolicy === "strict_chain_only") {
      if (a.priorityOrder !== b.priorityOrder) return a.priorityOrder - b.priorityOrder;
    }
    if (b.selectionScore !== a.selectionScore) return b.selectionScore - a.selectionScore;
    if (a.priorityOrder !== b.priorityOrder) return a.priorityOrder - b.priorityOrder;
    const editorialStabilityRank = (id: string): number => {
      const l = id.toLowerCase();
      let score = 0;
      if (l.includes("gemini-2.5-flash") && !l.includes("lite")) score += 60;
      else if (l.includes("gemini-3.1-flash-lite") && !l.includes("preview")) score += 58;
      else if (l.includes("gemini-2.5-flash-lite")) score += 10;
      else if (l.includes("flash-lite")) score += 48;
      else if (l.includes("flash")) score += 50;
      else if (l.includes("gemini-2.5-pro")) score += 42;
      else if (l.includes("pro")) score += 30;
      if (l.includes("preview") || l.includes("exp")) score -= 25;
      if (l.includes("latest")) score -= 5;
      if (l.includes("gemma")) score -= 35;
      return score;
    };
    const rankDiff = editorialStabilityRank(b.modelId) - editorialStabilityRank(a.modelId);
    if (rankDiff !== 0) return rankDiff;
    return a.modelId.localeCompare(b.modelId);
  });

  // Enforce < 0.80 measured length_obedience_ratio and failed Persian benchmark blocks on fallback slots (index >= 1)
  const finalCandidates: ScoredModelCandidate[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (
      i >= 1 &&
      PERSIAN_QUALITY_GATED_TASKS.has(spec.canonicalKey) &&
      c.isUnbenchmarked === false &&
      c.persianPassed === false
    ) {
      rejectedCandidates.push({
        providerId: c.providerId,
        providerName: c.providerName,
        modelId: c.modelId,
        reasonCode: "BENCHMARK_PERSIAN_FAILED",
        reasonDetail: "مدل در بنچمارک نگارش و واژگان فارسی بالینی رد شده و برای جایگاه پشتیبان مسدود است",
        nextRetryAt: null,
        rejectionScope: "task",
        isPermanent: false,
        preferenceMode: c.preferenceMode || null,
        preferenceRank: c.preferenceRank || null,
      });
      continue;
    }
    if (
      i >= 1 &&
      LONG_OUTPUT_GATED_TASKS.has(spec.canonicalKey) &&
      c.isUnbenchmarked === false &&
      typeof c.lengthObedienceRatio === "number" &&
      c.lengthObedienceRatio < LONG_OUTPUT_FALLBACK_MIN_RATIO
    ) {
      rejectedCandidates.push({
        providerId: c.providerId,
        providerName: c.providerName,
        modelId: c.modelId,
        reasonCode: "BENCHMARK_LENGTH_BELOW_80_PERCENT",
        reasonDetail: `نسبت پایبندی به طول در بنچمارک (${Math.round(c.lengthObedienceRatio * 100)}٪) کمتر از ۸۰٪ است و برای جایگاه پشتیبان مسدود شده است`,
        nextRetryAt: null,
        rejectionScope: "task",
        isPermanent: false,
        preferenceMode: c.preferenceMode || null,
        preferenceRank: c.preferenceRank || null,
      });
      continue;
    }
    finalCandidates.push(c);
  }

  const sortedRetries = retryTimes
    .filter((t) => isTimestampAfter(t, nowIso))
    .sort((a, b) => (parseUtcMs(a) ?? 0) - (parseUtcMs(b) ?? 0));
  return {
    canonicalTask: spec.canonicalKey,
    freeOnlyMode,
    allowPaidFallback,
    fallbackPolicy,
    minQualityThreshold,
    weights: orchConfig.weights,
    candidates: finalCandidates,
    rejectedCandidates,
    earliestRetryAt: sortedRetries[0] || null,
  };
}
