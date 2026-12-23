import {
  CANONICAL_TASK_TYPES,
  type CanonicalTaskType,
  type D1DatabaseLike,
  type ProviderProtocol,
  type WorkerEnv,
} from "../types.ts";
import {
  getCachedBenchmarksMap,
  LONG_OUTPUT_BENCHMARK_TARGET_WORDS,
  LONG_OUTPUT_FALLBACK_MIN_RATIO,
  LONG_OUTPUT_RANK1_MIN_RATIO,
  runModelBenchmarksBatch,
  type BenchmarkTargetModel,
  type ModelBenchmarkRecord,
} from "./benchmarks.ts";
import { getAiOrchestrationConfig, hasColumn, hasTable } from "./config.ts";
import { evaluateModelAttemptGate, sanitizeIncorrectProviderCooldowns } from "./health.ts";
import { getProviderKeyPoolAvailabilityMap } from "./keyPool.ts";
import type { AdapterFactory } from "./orchestrator.ts";
import { clearTaskPlanReviewStatus } from "./planHealth.ts";
import { getTaskLookupKeys, getTaskSpecification, isKnownTaskKey, normalizeTaskKey } from "./tasks.ts";

export type PreferenceMode = "pinned" | "preferred" | "fallback" | "excluded";
export type TaskCapabilityTier = "heavy_clinical" | "balanced_bilingual" | "fast_utility";
export type ModelCapabilityTier = "heavy" | "balanced" | "light";

export interface TaskModelPreferenceRow {
  id: string;
  task_key: string;
  provider_id: string;
  provider_name?: string;
  provider_slug?: string;
  model_id: string;
  display_name?: string | null;
  preference_mode: PreferenceMode;
  priority_rank: number;
  suitability_score: number;
  rationale_fa: string;
  assigned_by: "auto" | "manual";
  is_enabled: number;
  health_status?: string | null;
  is_free_tier?: number | null;
  created_at: string;
  updated_at: string;
}

export interface AutoAssignRecommendedModel {
  rank: number;
  providerId: string;
  providerName: string;
  providerSlug: string;
  protocol: ProviderProtocol;
  modelId: string;
  displayName: string;
  preferenceMode: PreferenceMode;
  assignedBy: "auto" | "manual";
  isFreeTier: boolean;
  contextWindow: number | null;
  modelTier: ModelCapabilityTier;
  suitabilityScore: number;
  healthStatus: string;
  compatibilityStatus: string;
  avgLatencyMs: number | null;
  rationaleFa: string;
  persianQualityRatio?: number | null;
  persianSampleWords?: number | null;
  persianPassed?: boolean | null;
  longOutputOk?: boolean | null;
  longOutputWords?: number | null;
  longOutputRequestedWords?: number | null;
  longOutputLengthRatio?: number | null;
  longOutputMaxWords?: number | null;
  longOutputJsonValid?: boolean | null;
  lengthObedienceRatio?: number | null;
  glossaryAccuracy?: number | null;
  benchmarkLatencyMs?: number | null;
  lastFinishReason?: string | null;
  isUnbenchmarked?: boolean | null;
  benchmarkStatus?: string | null;
  benchmarkedAt?: string | null;
  benchmarkFromCache?: boolean | null;
}

export interface AutoAssignSkippedModel {
  providerId: string;
  providerName: string;
  modelId: string;
  reasonCode: string;
  reasonFa: string;
}

export interface TaskAutoAssignAnalysis {
  taskKey: CanonicalTaskType;
  labelFa: string;
  taskTier: TaskCapabilityTier;
  taskTierLabelFa: string;
  currentPreferredProviderId: string | null;
  currentPreferredModelId: string | null;
  hasManualPin: boolean;
  manualExcludedCount: number;
  wouldChange: boolean;
  recommended: AutoAssignRecommendedModel[];
  skippedCount: number;
  skippedSample: AutoAssignSkippedModel[];
  summaryFa: string;
}

export interface AutoAssignAnalysisReport {
  analyzedAt: string;
  freeOnlyMode: boolean;
  allowPaidFallback: boolean;
  totalTasks: number;
  tasksWithRecommendations: number;
  tasksNeedingChange: number;
  eligiblePoolCount: number;
  totalPoolCount: number;
  benchmarksSummary: {
    cachedModelsCount: number;
    newlyMeasuredCount: number;
    passedBothCount: number;
  };
  tasks: TaskAutoAssignAnalysis[];
}

export interface AutoAssignApplyResult {
  appliedAt: string;
  updatedTasks: number;
  skippedManualPinTasks: number;
  totalPreferencesWritten: number;
  routesSynced: boolean;
  analysis: AutoAssignAnalysisReport;
}

const LONG_PERSIAN_WRITING_TASKS = new Set<CanonicalTaskType>([
  "article_drafting",
  "article_expansion",
  "article_rewriting",
]);

const LONG_OUTPUT_RANK1_TASKS = new Set<CanonicalTaskType>([
  "article_drafting",
  "article_expansion",
  "article_rewriting",
  "article_outline",
]);

function getMeasuredLengthRatio(bm?: ModelBenchmarkRecord | null): number | null {
  if (!bm || bm.benchmarkStatus === "NOT_RUN" || bm.benchmarkStatus === "ERROR") {
    return null;
  }
  return bm.lengthObedienceRatio !== null && bm.lengthObedienceRatio !== undefined
    ? bm.lengthObedienceRatio
    : bm.longOutputLengthRatio !== null && bm.longOutputLengthRatio !== undefined
      ? bm.longOutputLengthRatio
      : bm.longOutputWords / LONG_OUTPUT_BENCHMARK_TARGET_WORDS;
}

export function isModelDisqualifiedFromRank1ByLength(
  taskKey: CanonicalTaskType,
  bm?: ModelBenchmarkRecord | null
): boolean {
  if (!LONG_OUTPUT_RANK1_TASKS.has(taskKey)) return false;
  if (!bm || bm.benchmarkStatus === "NOT_RUN" || bm.benchmarkStatus === "ERROR") {
    return false;
  }
  if (!bm.longOutputJsonValid) return true;
  const ratio = getMeasuredLengthRatio(bm);
  return ratio !== null && ratio < LONG_OUTPUT_RANK1_MIN_RATIO;
}

export function isModelBlockedFromFallbackByLength(
  taskKey: CanonicalTaskType,
  bm?: ModelBenchmarkRecord | null
): boolean {
  if (!LONG_OUTPUT_RANK1_TASKS.has(taskKey)) return false;
  if (!bm || bm.benchmarkStatus === "NOT_RUN" || bm.benchmarkStatus === "ERROR") {
    return false;
  }
  if (!bm.longOutputJsonValid) return true;
  const ratio = getMeasuredLengthRatio(bm);
  return ratio !== null && ratio < LONG_OUTPUT_FALLBACK_MIN_RATIO;
}

const HEAVY_CLINICAL_TASKS = new Set<CanonicalTaskType>([
  "article_drafting",
  "article_expansion",
  "article_rewriting",
  "medical_accuracy_review",
  "research_synthesis",
  "fact_checking",
  "content_review",
]);

const BALANCED_BILINGUAL_TASKS = new Set<CanonicalTaskType>([
  "topic_selection",
  "topic_planning",
  "article_outline",
  "persian_language_review",
  "faq_generation",
  "final_article_validation",
]);

export function classifyTaskCapabilityTier(taskKey: CanonicalTaskType): TaskCapabilityTier {
  if (HEAVY_CLINICAL_TASKS.has(taskKey)) return "heavy_clinical";
  if (BALANCED_BILINGUAL_TASKS.has(taskKey)) return "balanced_bilingual";
  return "fast_utility";
}

function getTaskTierLabelFa(tier: TaskCapabilityTier): string {
  switch (tier) {
    case "heavy_clinical":
      return "استدلال سنگین و دقت بالینی";
    case "balanced_bilingual":
      return "ساختاردهی و زبان فارسی";
    case "fast_utility":
      return "چابک، سئو و دسته‌بندی";
  }
}

const NEUTRAL_UNBENCHMARKED_QUALITY_PRIOR = 70;

function evaluateMeasuredModelProfile(
  bm: ModelBenchmarkRecord | undefined,
  avgLatencyMs: number | null,
  compatQualityScore: unknown
): {
  tier: ModelCapabilityTier;
  isFast: boolean;
  baseQuality: number;
  isUnbenchmarked: boolean;
} {
  const isUnbenchmarked = !bm || bm.benchmarkStatus === "NOT_RUN" || bm.benchmarkStatus === "ERROR";
  const effectiveLatency =
    avgLatencyMs !== null && Number.isFinite(avgLatencyMs) && avgLatencyMs > 0
      ? avgLatencyMs
      : bm?.benchmarkLatencyMs ?? null;
  const isFast = effectiveLatency !== null && effectiveLatency <= 1500;
  const explicitCompat = Number(compatQualityScore);

  if (isUnbenchmarked || !bm) {
    return {
      tier: "balanced",
      isFast,
      baseQuality:
        Number.isFinite(explicitCompat) && explicitCompat > 0
          ? explicitCompat
          : NEUTRAL_UNBENCHMARKED_QUALITY_PRIOR,
      isUnbenchmarked: true,
    };
  }

  const ratio = Math.min(1, Math.max(0, getMeasuredLengthRatio(bm) ?? 0));
  const persian = Math.min(1, Math.max(0, bm.persianRatio ?? 0.5));
  const glossary = Math.min(1, Math.max(0, bm.glossaryAccuracy ?? (bm.persianPassed ? 0.9 : 0.6)));
  const jsonBonus = bm.longOutputJsonValid ? 10 : 0;
  const measuredQuality = Math.round(Math.max(10, Math.min(100, ratio * 40 + persian * 30 + glossary * 20 + jsonBonus)));

  const tier: ModelCapabilityTier =
    bm.longOutputOk && bm.persianPassed && ratio >= 0.85
      ? "heavy"
      : !bm.longOutputJsonValid || ratio < LONG_OUTPUT_RANK1_MIN_RATIO
        ? "light"
        : "balanced";

  return {
    tier,
    isFast,
    baseQuality:
      Number.isFinite(explicitCompat) && explicitCompat > 0
        ? Math.round(measuredQuality * 0.65 + explicitCompat * 0.35)
        : measuredQuality,
    isUnbenchmarked: false,
  };
}

function isAudioOrNonEditorialModel(modelId: string, supportsTextOutput: unknown, supportsEmbeddings: unknown): boolean {
  const lower = String(modelId || "").toLowerCase();
  if (supportsTextOutput === 0) return true;
  if (supportsEmbeddings === 1 && !lower.includes("gemini")) return true;
  return (
    lower.includes("tts") ||
    (lower.includes("audio") && !lower.includes("audio-in")) ||
    lower.includes("imagen") ||
    lower.includes("nano-banana") ||
    lower.includes("veo") ||
    lower.includes("lyria") ||
    lower.includes("robotics") ||
    lower.includes("computer-use") ||
    lower.includes("flash-live") ||
    lower.includes("live-preview") ||
    /-live-\d+/.test(lower) ||
    lower.endsWith("-live") ||
    lower.includes("antigravity") ||
    lower.includes("deep-research") ||
    lower.includes("transcribe") ||
    lower.includes("gemini-omni") ||
    lower.includes("omni-flash") ||
    lower.includes("customtools") ||
    lower === "aqa" ||
    lower.startsWith("aqa-")
  );
}

function isKnownFreeModel(isFreeTier: unknown, billingTier: string): boolean {
  if (isFreeTier === 1) return true;
  if (billingTier === "free_tier" && isFreeTier !== 0) return true;
  return false;
}

function computeSpeedScore(avgLatencyMs: number | null): number {
  if (avgLatencyMs !== null && Number.isFinite(avgLatencyMs) && avgLatencyMs > 0) {
    if (avgLatencyMs <= 1200) return 96;
    if (avgLatencyMs <= 2500) return 86;
    if (avgLatencyMs <= 5000) return 72;
    if (avgLatencyMs <= 9000) return 56;
    return 36;
  }
  return 70;
}

function computeCostScore(isFreeTier: unknown, billingTier: string): number {
  if (isFreeTier === 1) return 100;
  if (billingTier === "free_tier" && isFreeTier !== 0) return 95;
  if (billingTier === "free_trial") return 72;
  if (billingTier === "self_hosted") return 90;
  return 35;
}

function normalizePrefMode(raw: unknown): PreferenceMode {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "pinned" || s === "preferred" || s === "fallback" || s === "excluded") {
    return s;
  }
  return "preferred";
}

function buildRationaleFa(params: {
  taskTier: TaskCapabilityTier;
  modelTier: ModelCapabilityTier;
  isFast: boolean;
  isFree: boolean;
  compatStatus: string;
  avgLatencyMs: number | null;
  contextWindow: number | null;
  isPinned: boolean;
  rank: number;
  diverseProvider: boolean;
  benchmark?: ModelBenchmarkRecord | null;
}): string {
  const parts: string[] = [];
  if (params.isPinned) {
    parts.push("تثبیت‌شده به‌صورت دستی در اولویت اول");
  } else if (params.rank === 1) {
    if (params.taskTier === "heavy_clinical" && params.modelTier === "heavy") {
      parts.push("مناسب برای نگارش و استدلال عمیق بالینی");
    } else if (params.taskTier === "fast_utility" && params.isFast) {
      parts.push("پاسخ‌دهی سریع و بهینه برای وظایف سبک و سئو");
    } else if (params.modelTier === "balanced") {
      parts.push("تعادل مطلوب بین دقت فارسی و سرعت اجرا");
    } else {
      parts.push("بالاترین امتیاز ترکیبی سلامت و سازگاری");
    }
  } else {
    parts.push(
      params.diverseProvider
        ? `پشتیبان سطح ${params.rank} از ارائه‌دهنده متفاوت جهت پایداری Failover`
        : `پشتیبان سطح ${params.rank} با سلامت تاییدشده`
    );
  }

  if (params.compatStatus === "PASSED") parts.push("تست سازگاری موفق (PASSED)");
  if (params.benchmark && params.benchmark.benchmarkStatus !== "NOT_RUN" && params.benchmark.benchmarkStatus !== "ERROR") {
    if (params.benchmark.persianRatio !== null) {
      parts.push(`فارسی ${Math.round(params.benchmark.persianRatio * 100)}٪`);
    }
    if (params.benchmark.glossaryAccuracy !== null) {
      parts.push(`دقت واژگان ${Math.round(params.benchmark.glossaryAccuracy * 100)}٪`);
    }
    if (params.benchmark.longOutputJsonValid) {
      const pct = Math.round((getMeasuredLengthRatio(params.benchmark) ?? 0) * 100);
      parts.push(
        params.benchmark.longOutputOk
          ? `خروجی بلند ${params.benchmark.longOutputMaxWords} کلمه (${pct}٪ هدف)`
          : `خروجی JSON محدود (${params.benchmark.longOutputWords}/${LONG_OUTPUT_BENCHMARK_TARGET_WORDS} کلمه، ${pct}٪ هدف)`
      );
    } else {
      parts.push("خروجی بلند JSON نامعتبر");
    }
  } else {
    parts.push("تست‌نشده (امتیاز پایه خنثی ۷۰)");
  }
  if (params.isFree) parts.push("سهمیه رایگان");
  if (params.contextWindow && params.contextWindow >= 64000) {
    parts.push(`کانتکست ${Math.round(params.contextWindow / 1000)}K`);
  }
  if (params.avgLatencyMs && params.avgLatencyMs > 0) {
    parts.push(`میانگین تاخیر ${Math.round(params.avgLatencyMs)}ms`);
  }

  return parts.join(" · ");
}

function computeLongWritingBenchmarkAdjustment(bm: ModelBenchmarkRecord | undefined): number {
  if (!bm || bm.benchmarkStatus === "NOT_RUN" || bm.benchmarkStatus === "ERROR") {
    return 0;
  }
  let adj = 0;
  if (bm.persianRatio !== null) {
    if (bm.persianRatio >= 0.85 && bm.persianSampleWords >= 200) adj += 8;
    else if (bm.persianRatio >= 0.72) adj += 4;
    else if (bm.persianRatio < 0.55) adj -= 20;
    else adj -= 10;
  }
  if (bm.glossaryAccuracy !== null) {
    if (bm.glossaryAccuracy >= 0.9) adj += 4;
    else if (bm.glossaryAccuracy < 0.7) adj -= 12;
  }
  if (bm.longOutputOk) {
    adj += 14;
    if (bm.longOutputMaxWords >= 800) adj += 3;
  } else if (!bm.longOutputJsonValid) {
    adj -= 22;
  } else if (bm.longOutputWords >= 450) {
    adj -= 2;
  } else {
    adj -= 16;
  }
  return adj;
}

function buildBenchmarkFields(bm: ModelBenchmarkRecord | undefined) {
  const ratio = getMeasuredLengthRatio(bm);
  const isUnbenchmarked = !bm || bm.benchmarkStatus === "NOT_RUN" || bm.benchmarkStatus === "ERROR";
  return {
    persianQualityRatio: bm?.persianRatio ?? null,
    persianSampleWords: bm ? bm.persianSampleWords : null,
    persianPassed: bm ? bm.persianPassed : null,
    longOutputOk: bm ? bm.longOutputOk : null,
    longOutputWords: bm ? bm.longOutputWords : null,
    longOutputRequestedWords: bm ? bm.longOutputRequestedWords ?? LONG_OUTPUT_BENCHMARK_TARGET_WORDS : null,
    longOutputLengthRatio: ratio !== null ? Number(ratio.toFixed(2)) : null,
    longOutputMaxWords: bm ? bm.longOutputMaxWords : null,
    longOutputJsonValid: bm ? bm.longOutputJsonValid : null,
    lengthObedienceRatio: isUnbenchmarked ? null : bm?.lengthObedienceRatio ?? (ratio !== null ? Number(ratio.toFixed(2)) : null),
    glossaryAccuracy: isUnbenchmarked ? null : bm?.glossaryAccuracy ?? null,
    benchmarkLatencyMs: isUnbenchmarked ? null : bm?.benchmarkLatencyMs ?? null,
    lastFinishReason: isUnbenchmarked ? null : bm?.lastFinishReason ?? null,
    isUnbenchmarked,
    benchmarkStatus: bm?.benchmarkStatus ?? null,
    benchmarkedAt: bm?.benchmarkedAt ?? null,
    benchmarkFromCache: bm ? bm.fromCache : null,
  };
}

export async function analyzeAutoModelAssignments(
  db: D1DatabaseLike,
  options?: {
    taskKeys?: string[];
    maxPerTask?: number;
    overrideManual?: boolean;
    workersAiAvailable?: boolean;
    now?: Date;
    env?: WorkerEnv;
    runBenchmarks?: boolean;
    forceBenchmarks?: boolean;
    maxBenchmarksPerRun?: number;
    adapterFactory?: AdapterFactory;
  }
): Promise<AutoAssignAnalysisReport> {
  const now = options?.now || new Date();
  const nowIso = now.toISOString();
  const maxPerTask = Math.max(1, Math.min(5, Number(options?.maxPerTask || 3)));
  const overrideManual = Boolean(options?.overrideManual);

  await sanitizeIncorrectProviderCooldowns(db);

  const [settings, orchConfig, hasMh, hasCompat, hasTaskCfg, hasPrefsTable, hasTextOutputCol, benchmarkMap, keyPoolAvailability] =
    await Promise.all([
      db
        .prepare("SELECT free_only_mode, allow_paid_fallback FROM automation_settings WHERE id = 'default'")
        .first<{ free_only_mode: number; allow_paid_fallback: number }>(),
      getAiOrchestrationConfig(db),
      hasTable(db, "model_health"),
      hasTable(db, "model_task_compatibility"),
      hasTable(db, "ai_task_configs"),
      hasTable(db, "task_model_preferences"),
      hasColumn(db, "provider_models", "supports_text_output"),
      getCachedBenchmarksMap(db, now),
      getProviderKeyPoolAvailabilityMap(db, nowIso),
    ]);

  const freeOnlyMode = settings ? Boolean(settings.free_only_mode) : true;
  const allowPaidFallback = settings ? Boolean(settings.allow_paid_fallback) : false;

  const poolRows = await db
    .prepare(
      `SELECT
         pm.provider_id as providerId,
         pm.model_id as modelId,
         COALESCE(pm.display_name, pm.model_id) as displayName,
         pm.context_window as contextWindow,
         pm.supports_json as supportsJson,
         pm.supports_vision as supportsVision,
         pm.supports_embeddings as supportsEmbeddings,
         ${hasTextOutputCol ? "pm.supports_text_output as supportsTextOutput," : "1 as supportsTextOutput,"}
         pm.is_free_tier as isFreeTier,
         pm.is_enabled as modelEnabled,
         p.slug as providerSlug,
         p.name as providerName,
         p.protocol as protocol,
         p.base_url as baseUrl,
         p.billing_tier as billingTier,
         p.encrypted_api_key as encryptedApiKey,
         p.key_iv as keyIv,
         p.is_enabled as providerEnabled,
         COALESCE(ph.status, 'unknown') as providerHealthStatus,
         ph.cooldown_until as providerCooldownUntil,
         ph.updated_at as providerHealthUpdatedAt,
         ph.last_error_message as providerLastError
       FROM provider_models pm
       JOIN providers p ON p.id = pm.provider_id
       LEFT JOIN provider_health ph ON ph.provider_id = pm.provider_id`
    )
    .all<Record<string, any>>();

  const healthMap = new Map<string, Record<string, any>>();
  if (hasMh) {
    const mhRows = await db.prepare("SELECT * FROM model_health").all<Record<string, any>>();
    for (const h of mhRows.results) {
      healthMap.set(`${h.provider_id}::${h.model_id}`, h);
    }
  }

  const compatMap = new Map<string, Map<string, Record<string, any>>>();
  if (hasCompat) {
    const cRows = await db.prepare("SELECT * FROM model_task_compatibility").all<Record<string, any>>();
    for (const c of cRows.results) {
      const tKey = String(c.task_key);
      let taskMap = compatMap.get(tKey);
      if (!taskMap) {
        taskMap = new Map();
        compatMap.set(tKey, taskMap);
      }
      taskMap.set(`${c.provider_id}::${c.model_id}`, c);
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
    // ignore if model_usage unavailable
  }

  const taskConfigMap = new Map<string, Record<string, any>>();
  if (hasTaskCfg) {
    const cfgRows = await db.prepare("SELECT * FROM ai_task_configs").all<Record<string, any>>();
    for (const cfg of cfgRows.results) {
      taskConfigMap.set(String(cfg.task_key), cfg);
    }
  }

  const existingPrefsByTask = new Map<string, TaskModelPreferenceRow[]>();
  if (hasPrefsTable) {
    const prefRows = await db
      .prepare("SELECT * FROM task_model_preferences WHERE is_enabled = 1 ORDER BY priority_rank ASC")
      .all<TaskModelPreferenceRow>();
    for (const p of prefRows.results) {
      const canonical = isKnownTaskKey(p.task_key) ? normalizeTaskKey(p.task_key) : p.task_key;
      const list = existingPrefsByTask.get(canonical) || [];
      list.push(p);
      existingPrefsByTask.set(canonical, list);
    }
  }

  let newlyMeasuredCount = 0;
  if (options?.runBenchmarks && options?.env) {
    const benchmarkTargets: BenchmarkTargetModel[] = [];
    for (const row of poolRows.results) {
      const modelKey = `${row.providerId}::${row.modelId}`;
      const mh = healthMap.get(modelKey);
      const protocol = String(row.protocol || "openai_compatible") as ProviderProtocol;
      const poolAvail = keyPoolAvailability.get(String(row.providerId));
      if (protocol === "cloudflare_ai") {
        const hasWorkersAiConfig =
          Boolean(options?.workersAiAvailable) || Boolean(row.encryptedApiKey && row.keyIv);
        if (!hasWorkersAiConfig || row.providerHealthStatus === "configuration_missing") continue;
      } else if (!poolAvail ? (!row.encryptedApiKey || !row.keyIv) : !poolAvail.hasAnyConfiguredKey) {
        continue;
      }
      if (isAudioOrNonEditorialModel(row.modelId, row.supportsTextOutput, row.supportsEmbeddings)) continue;
      const lowerModel = String(row.modelId).toLowerCase();
      const isGemmaGemini = protocol === "gemini" && lowerModel.includes("gemma");
      if (row.supportsJson === 0 || isGemmaGemini) continue;
      const isFree = isKnownFreeModel(row.isFreeTier, String(row.billingTier || "unknown"));
      if (freeOnlyMode && !allowPaidFallback && !isFree) continue;
      if (mh?.audit_classification === "MODEL_DUPLICATE") continue;

      const gate = evaluateModelAttemptGate({
        nowIso,
        providerEnabled: row.providerEnabled,
        modelEnabled: row.modelEnabled,
        providerHealthStatus: row.providerHealthStatus,
        providerCooldownUntil: row.providerCooldownUntil,
        providerHealthUpdatedAt: row.providerHealthUpdatedAt,
        providerLastError: row.providerLastError,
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
      if (!gate.allowed || gate.asHalfOpenProbe) continue;

      benchmarkTargets.push({
        providerId: String(row.providerId),
        providerSlug: String(row.providerSlug),
        providerName: String(row.providerName),
        protocol,
        baseUrl: String(row.baseUrl || "https://api.example.com/v1"),
        billingTier: String(row.billingTier || "unknown"),
        encryptedApiKey: row.encryptedApiKey || null,
        keyIv: row.keyIv || null,
        modelId: String(row.modelId),
        supportsJson: row.supportsJson !== 0,
      });
    }

    const batch = await runModelBenchmarksBatch(options.env, benchmarkTargets, {
      forceFresh: options.forceBenchmarks,
      maxModels: options.maxBenchmarksPerRun ?? 8,
      adapterFactory: options.adapterFactory,
      now,
    });
    newlyMeasuredCount = batch.measuredCount;
    for (const rec of batch.records) {
      benchmarkMap.set(`${rec.providerId}::${rec.modelId}`, rec);
    }
  }

  const targetTasks: CanonicalTaskType[] =
    options?.taskKeys && options.taskKeys.length > 0
      ? Array.from(
          new Set(
            options.taskKeys
              .filter((k) => isKnownTaskKey(k))
              .map((k) => normalizeTaskKey(k))
          )
        )
      : [...CANONICAL_TASK_TYPES];

  const eligiblePoolKeys = new Set<string>();
  const taskAnalyses: TaskAutoAssignAnalysis[] = [];

  for (const taskKey of targetTasks) {
    const spec = getTaskSpecification(taskKey);
    const taskTier = classifyTaskCapabilityTier(taskKey);
    const taskTierLabelFa = getTaskTierLabelFa(taskTier);
    const taskCfg = taskConfigMap.get(taskKey);
    const existingPrefs = existingPrefsByTask.get(taskKey) || [];
    const prefByModelKey = new Map<string, TaskModelPreferenceRow>();
    for (const p of existingPrefs) {
      prefByModelKey.set(`${p.provider_id}::${p.model_id}`, p);
    }

    const manualExcludedKeys = new Set(
      existingPrefs
        .filter((p) => p.preference_mode === "excluded")
        .map((p) => `${p.provider_id}::${p.model_id}`)
    );

    const manualPinnedPref =
      !overrideManual
        ? existingPrefs.find((p) => p.assigned_by === "manual" && p.preference_mode === "pinned")
        : undefined;

    const taskCompatMap = compatMap.get(taskKey);
    const skipped: AutoAssignSkippedModel[] = [];
    const scored: Array<{
      providerId: string;
      providerName: string;
      providerSlug: string;
      protocol: ProviderProtocol;
      modelId: string;
      displayName: string;
      isFreeTier: boolean;
      contextWindow: number | null;
      modelTier: ModelCapabilityTier;
      isFast: boolean;
      suitabilityScore: number;
      rawSuitabilityScore: number;
      healthStatus: string;
      compatibilityStatus: string;
      avgLatencyMs: number | null;
      isManualPinned: boolean;
      benchmark?: ModelBenchmarkRecord;
    }> = [];

    for (const row of poolRows.results) {
      const modelKey = `${row.providerId}::${row.modelId}`;
      const mh = healthMap.get(modelKey);
      const compat = taskCompatMap?.get(modelKey);
      const usage = usageMap.get(modelKey);
      const protocol = String(row.protocol || "openai_compatible") as ProviderProtocol;

      if (manualExcludedKeys.has(modelKey)) {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "EXCLUDED_BY_PREFERENCE",
          reasonFa: "مستثنی‌شده توسط کاربر برای این وظیفه",
        });
        continue;
      }

      const poolAvail = keyPoolAvailability.get(String(row.providerId));
      if (protocol === "cloudflare_ai") {
        const hasWorkersAiConfig =
          Boolean(options?.workersAiAvailable) || Boolean(row.encryptedApiKey && row.keyIv);
        if (!hasWorkersAiConfig || row.providerHealthStatus === "configuration_missing") {
          skipped.push({
            providerId: String(row.providerId),
            providerName: String(row.providerName),
            modelId: String(row.modelId),
            reasonCode: "CONFIGURATION_MISSING",
            reasonFa: "پیکربندی Cloudflare Workers AI کامل نیست",
          });
          continue;
        }
      } else if (!poolAvail ? (!row.encryptedApiKey || !row.keyIv) : !poolAvail.hasAnyConfiguredKey) {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "MISSING_KEY",
          reasonFa: "کلید API ارائه‌دهنده ثبت نشده است",
        });
        continue;
      } else if (poolAvail && poolAvail.hasPoolRows && poolAvail.enabledKeysCount === 0) {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "ALL_KEYS_DISABLED",
          reasonFa: "تمام کلیدهای API این ارائه‌دهنده غیرفعال شده‌اند",
        });
        continue;
      }

      if (isAudioOrNonEditorialModel(row.modelId, row.supportsTextOutput, row.supportsEmbeddings)) {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "INCOMPATIBLE_OUTPUT_MODALITY",
          reasonFa: "فاقد خروجی متنی تحریریه (صوتی/تصویری/Embedding)",
        });
        continue;
      }

      const lowerModel = String(row.modelId).toLowerCase();
      const isGemmaGemini = protocol === "gemini" && lowerModel.includes("gemma");
      if (spec.requiresJson && (row.supportsJson === 0 || isGemmaGemini)) {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "NO_JSON_SUPPORT",
          reasonFa: "فاقد پشتیبانی از خروجی JSON ساختاریافته مورد نیاز این وظیفه",
        });
        continue;
      }

      const isFree = isKnownFreeModel(row.isFreeTier, String(row.billingTier || "unknown"));
      if (freeOnlyMode && !allowPaidFallback && !isFree) {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "PAID_BLOCKED_FREE_ONLY",
          reasonFa: "در حالت فقط رایگان (Free-Only) مسدود شده است",
        });
        continue;
      }

      const contextWindow = typeof row.contextWindow === "number" ? row.contextWindow : null;
      if (contextWindow !== null && contextWindow > 0 && contextWindow < spec.minContextWindow) {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "CONTEXT_TOO_SMALL",
          reasonFa: `کانتکست ${contextWindow} کمتر از حداقل موردنیاز (${spec.minContextWindow})`,
        });
        continue;
      }

      const compatStatus = String(compat?.compatibility_status || "NOT_TESTED");
      if (compatStatus === "UNSUPPORTED" || compatStatus === "FAILED") {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "INCOMPATIBLE_TASK",
          reasonFa: `تست سازگاری وظیفه ناموفق (${compatStatus})`,
        });
        continue;
      }

      if (mh?.audit_classification === "MODEL_DUPLICATE") {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: "DUPLICATE_MODEL",
          reasonFa: "مدل تکراری (همتا با نسخه اصلی)",
        });
        continue;
      }

      const gate = evaluateModelAttemptGate({
        nowIso,
        providerEnabled: row.providerEnabled,
        modelEnabled: row.modelEnabled,
        providerHealthStatus: row.providerHealthStatus,
        providerCooldownUntil: row.providerCooldownUntil,
        providerHealthUpdatedAt: row.providerHealthUpdatedAt,
        providerLastError: row.providerLastError,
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

      if (!gate.allowed || gate.asHalfOpenProbe) {
        skipped.push({
          providerId: String(row.providerId),
          providerName: String(row.providerName),
          modelId: String(row.modelId),
          reasonCode: gate.reasonCode || "UNHEALTHY",
          reasonFa: gate.reasonDetail || "مدل در شرایط سلامت/سهمیه آماده نیست",
        });
        continue;
      }

      eligiblePoolKeys.add(modelKey);

      const bm = benchmarkMap.get(modelKey);
      const rawAvgLatencyMs =
        mh?.avg_latency_ms !== null && mh?.avg_latency_ms !== undefined
          ? Number(mh.avg_latency_ms)
          : usage?.avgLatency ?? bm?.benchmarkLatencyMs ?? null;
      const profile = evaluateMeasuredModelProfile(bm, rawAvgLatencyMs, compat?.quality_score);
      const mhScore = mh
        ? Number(mh.health_score ?? 68)
        : row.providerHealthStatus === "healthy"
          ? 86
          : 70;
      const compatibilityScore =
        compatStatus === "PASSED"
          ? Number(compat?.compatibility_score ?? 96)
          : compatStatus === "PARTIALLY_PASSED"
            ? Number(compat?.compatibility_score ?? 74)
            : row.supportsJson === 1
              ? 66
              : 58;
      const reliabilityScore =
        usage && usage.total > 0 ? Math.round((usage.ok / usage.total) * 100) : 76;
      const avgLatencyMs = rawAvgLatencyMs;
      const speedScore = computeSpeedScore(avgLatencyMs);
      const costScore = computeCostScore(row.isFreeTier ?? null, String(row.billingTier || "unknown"));
      const compatQuality = profile.baseQuality;

      // Capability & measured-benchmark fit (zero model/provider name heuristics)
      let tierFitScore = compatQuality;
      if (taskTier === "heavy_clinical" && !profile.isUnbenchmarked) {
        if (profile.tier === "heavy") tierFitScore = Math.min(100, compatQuality + 10);
        else if (profile.tier === "light") tierFitScore = Math.max(25, compatQuality - 20);
      } else if (taskTier === "fast_utility") {
        if (profile.isFast) {
          tierFitScore = Math.min(100, 88 + (isFree ? 6 : 0));
        } else {
          tierFitScore = Math.max(60, compatQuality);
        }
      }

      if (spec.requiresVision) {
        const inferredVision =
          row.supportsVision === 1 ||
          (row.supportsVision !== 0 &&
            (lowerModel.includes("vision") ||
              lowerModel.includes("-vl") ||
              lowerModel.includes("gpt-4o") ||
              protocol === "anthropic_messages" ||
              (protocol === "gemini" &&
                (lowerModel.includes("gemini-2") ||
                  lowerModel.includes("gemini-3") ||
                  lowerModel.includes("gemini-4") ||
                  lowerModel.includes("gemini-1.5")))));
        tierFitScore = inferredVision
          ? Math.min(100, tierFitScore + 18)
          : row.supportsVision === 0
            ? Math.max(10, tierFitScore - 35)
            : Math.max(25, tierFitScore - 15);
      }
      if (taskTier === "heavy_clinical" && contextWindow && contextWindow >= 64000) {
        tierFitScore = Math.min(100, tierFitScore + 4);
      }

      const isLongWritingTask =
        LONG_PERSIAN_WRITING_TASKS.has(taskKey) || taskKey === "article_outline";
      const benchmarkAdj = isLongWritingTask ? computeLongWritingBenchmarkAdjustment(bm) : 0;
      if (isLongWritingTask && benchmarkAdj !== 0) {
        tierFitScore = Math.max(10, Math.min(100, tierFitScore + benchmarkAdj));
      }

      const w = orchConfig.weights;
      const baseWeighted =
        mhScore * w.health +
        compatibilityScore * w.compatibility +
        reliabilityScore * w.reliability +
        tierFitScore * (w.quality + 0.1) +
        speedScore * (taskTier === "fast_utility" ? Math.max(w.speed, 0.14) : w.speed) +
        costScore * w.cost;

      // Normalize softly into intuitive 0..100+ range & add measured compatibility bonus
      const normalizedScore =
        baseWeighted /
        (w.health +
          w.compatibility +
          w.reliability +
          (w.quality + 0.1) +
          (taskTier === "fast_utility" ? Math.max(w.speed, 0.14) : w.speed) +
          w.cost);

      const compatBonus = compatStatus === "PASSED" ? 6 : 0;
      const tierAdjustment =
        taskTier === "heavy_clinical" && !profile.isUnbenchmarked
          ? profile.tier === "heavy"
            ? 6
            : profile.tier === "light"
              ? -12
              : 0
          : taskTier === "fast_utility" && profile.isFast
            ? 8
            : 0;

      const isManualPinned =
        Boolean(manualPinnedPref) &&
        manualPinnedPref?.provider_id === String(row.providerId) &&
        manualPinnedPref?.model_id === String(row.modelId);

      const benchmarkScoreDelta = isLongWritingTask ? Math.round(benchmarkAdj * 0.7) : 0;

      const rawSuitabilityScore = Number(
        Math.max(1, normalizedScore + compatBonus + tierAdjustment + benchmarkScoreDelta).toFixed(2)
      );
      const suitabilityScore = Number(
        Math.max(1, Math.min(100, rawSuitabilityScore)).toFixed(1)
      );

      scored.push({
        providerId: String(row.providerId),
        providerName: String(row.providerName),
        providerSlug: String(row.providerSlug),
        protocol,
        modelId: String(row.modelId),
        displayName: String(row.displayName || row.modelId),
        isFreeTier: isFree,
        contextWindow,
        modelTier: profile.tier,
        isFast: profile.isFast,
        suitabilityScore,
        rawSuitabilityScore,
        healthStatus: String(mh?.health_status || row.providerHealthStatus || "unknown"),
        compatibilityStatus: compatStatus,
        avgLatencyMs,
        isManualPinned,
        benchmark: bm,
      });
    }

    // Select top maxPerTask with manual pin preserved + soft provider diversity on fallback picks
    // Phase 6: models that scored < 70% of the benchmark length target cannot hold Rank 1 for drafting/expansion
    const chosen: AutoAssignRecommendedModel[] = [];
    const remaining = [...scored];
    const usedProviders = new Set<string>();
    let rank1DisqualifiedNotice = false;

    for (const item of remaining) {
      if (isModelDisqualifiedFromRank1ByLength(taskKey, item.benchmark)) {
        const pct = item.benchmark?.longOutputJsonValid
          ? Math.round((getMeasuredLengthRatio(item.benchmark) ?? 0) * 100)
          : 0;
        skipped.push({
          providerId: item.providerId,
          providerName: item.providerName,
          modelId: item.modelId,
          reasonCode: "BENCHMARK_LENGTH_BELOW_70_PERCENT",
          reasonFa: `طول خروجی بنچمارک (${pct}٪ هدف) کمتر از ۷۰٪ است و مجاز به رتبه ۱ نیست`,
        });
      } else if (isModelBlockedFromFallbackByLength(taskKey, item.benchmark)) {
        const pct = Math.round((getMeasuredLengthRatio(item.benchmark) ?? 0) * 100);
        skipped.push({
          providerId: item.providerId,
          providerName: item.providerName,
          modelId: item.modelId,
          reasonCode: "BENCHMARK_LENGTH_BELOW_80_PERCENT",
          reasonFa: `طول خروجی بنچمارک (${pct}٪ هدف) کمتر از ۸۰٪ است و برای جایگاه پشتیبان مسدود است`,
        });
      }
    }

    if (manualPinnedPref) {
      const pinnedIdx = remaining.findIndex(
        (c) =>
          c.providerId === manualPinnedPref.provider_id &&
          c.modelId === manualPinnedPref.model_id
      );
      if (pinnedIdx >= 0 && !isModelDisqualifiedFromRank1ByLength(taskKey, remaining[pinnedIdx].benchmark)) {
        const [item] = remaining.splice(pinnedIdx, 1);
        usedProviders.add(item.providerId);
        chosen.push({
          rank: 1,
          providerId: item.providerId,
          providerName: item.providerName,
          providerSlug: item.providerSlug,
          protocol: item.protocol,
          modelId: item.modelId,
          displayName: item.displayName,
          preferenceMode: "pinned",
          assignedBy: "manual",
          isFreeTier: item.isFreeTier,
          contextWindow: item.contextWindow,
          modelTier: item.modelTier,
          suitabilityScore: item.suitabilityScore,
          healthStatus: item.healthStatus,
          compatibilityStatus: item.compatibilityStatus,
          avgLatencyMs: item.avgLatencyMs,
          rationaleFa: buildRationaleFa({
            taskTier,
            modelTier: item.modelTier,
            isFast: item.isFast,
            isFree: item.isFreeTier,
            compatStatus: item.compatibilityStatus,
            avgLatencyMs: item.avgLatencyMs,
            contextWindow: item.contextWindow,
            isPinned: true,
            rank: 1,
            diverseProvider: false,
            benchmark: item.benchmark,
          }),
          ...buildBenchmarkFields(item.benchmark),
        });
      }
    }

    const tierRankValue = (tier: ModelCapabilityTier): number =>
      tier === "heavy" ? 3 : tier === "balanced" ? 2 : 1;

    let nextAssignedRank = chosen.length + 1;
    while (chosen.length < maxPerTask && remaining.length > 0) {
      remaining.sort((a, b) => {
        const aDiv = chosen.length > 0 && !usedProviders.has(a.providerId) ? 6 : 0;
        const bDiv = chosen.length > 0 && !usedProviders.has(b.providerId) ? 6 : 0;
        if (b.suitabilityScore + bDiv !== a.suitabilityScore + aDiv) {
          return b.suitabilityScore + bDiv - (a.suitabilityScore + aDiv);
        }
        if (b.suitabilityScore !== a.suitabilityScore) {
          return b.suitabilityScore - a.suitabilityScore;
        }
        if (b.rawSuitabilityScore !== a.rawSuitabilityScore) {
          return b.rawSuitabilityScore - a.rawSuitabilityScore;
        }
        const aLen = getMeasuredLengthRatio(a.benchmark) ?? 0.7;
        const bLen = getMeasuredLengthRatio(b.benchmark) ?? 0.7;
        if (Math.abs(bLen - aLen) > 0.005) {
          return bLen - aLen;
        }
        const aPersian = a.benchmark?.persianRatio ?? 0.7;
        const bPersian = b.benchmark?.persianRatio ?? 0.7;
        if (Math.abs(bPersian - aPersian) > 0.005) {
          return bPersian - aPersian;
        }
        const aGloss = a.benchmark?.glossaryAccuracy ?? 0.7;
        const bGloss = b.benchmark?.glossaryAccuracy ?? 0.7;
        if (Math.abs(bGloss - aGloss) > 0.005) {
          return bGloss - aGloss;
        }
        const tierDiff = tierRankValue(b.modelTier) - tierRankValue(a.modelTier);
        if (tierDiff !== 0) {
          return tierDiff;
        }
        const aLat = a.avgLatencyMs ?? 999999;
        const bLat = b.avgLatencyMs ?? 999999;
        if (aLat !== bLat) {
          return aLat - bLat;
        }
        return a.modelId.localeCompare(b.modelId);
      });

      let pickIdx = 0;
      if (nextAssignedRank === 1) {
        const preferredRank1Idx = remaining.findIndex(
          (candidate) =>
            !isModelDisqualifiedFromRank1ByLength(taskKey, candidate.benchmark) &&
            !isModelBlockedFromFallbackByLength(taskKey, candidate.benchmark)
        );
        const eligibleRank1Idx =
          preferredRank1Idx >= 0
            ? preferredRank1Idx
            : remaining.findIndex(
                (candidate) => !isModelDisqualifiedFromRank1ByLength(taskKey, candidate.benchmark)
              );
        if (eligibleRank1Idx >= 0) {
          pickIdx = eligibleRank1Idx;
        } else {
          // No model meets Rank 1 (>= 70%) — fallback only allows >= 80%, so no auto pick remains
          rank1DisqualifiedNotice = true;
          break;
        }
      } else {
        const eligibleFallbackIdx = remaining.findIndex(
          (candidate) => !isModelBlockedFromFallbackByLength(taskKey, candidate.benchmark)
        );
        if (eligibleFallbackIdx >= 0) {
          pickIdx = eligibleFallbackIdx;
        } else {
          break;
        }
      }

      const [next] = remaining.splice(pickIdx, 1);
      const rank = nextAssignedRank;
      nextAssignedRank += 1;
      const diverseProvider = chosen.length > 0 && !usedProviders.has(next.providerId);
      usedProviders.add(next.providerId);

      chosen.push({
        rank,
        providerId: next.providerId,
        providerName: next.providerName,
        providerSlug: next.providerSlug,
        protocol: next.protocol,
        modelId: next.modelId,
        displayName: next.displayName,
        preferenceMode: rank === 1 ? "preferred" : "fallback",
        assignedBy: "auto",
        isFreeTier: next.isFreeTier,
        contextWindow: next.contextWindow,
        modelTier: next.modelTier,
        suitabilityScore: next.suitabilityScore,
        healthStatus: next.healthStatus,
        compatibilityStatus: next.compatibilityStatus,
        avgLatencyMs: next.avgLatencyMs,
        rationaleFa: buildRationaleFa({
          taskTier,
          modelTier: next.modelTier,
          isFast: next.isFast,
          isFree: next.isFreeTier,
          compatStatus: next.compatibilityStatus,
          avgLatencyMs: next.avgLatencyMs,
          contextWindow: next.contextWindow,
          isPinned: false,
          rank,
          diverseProvider,
          benchmark: next.benchmark,
        }),
        ...buildBenchmarkFields(next.benchmark),
      });
    }

    const currentPrefProv = taskCfg?.preferred_provider_id ? String(taskCfg.preferred_provider_id) : null;
    const currentPrefModel = taskCfg?.preferred_model_id ? String(taskCfg.preferred_model_id) : null;
    const topPick = chosen.find((c) => c.rank === 1) || null;
    const activeNonExcludedCount = existingPrefs.filter((p) => p.preference_mode !== "excluded").length;

    const wouldChange =
      chosen.length > 0 &&
      ((topPick ? currentPrefProv !== topPick.providerId || currentPrefModel !== topPick.modelId : currentPrefModel !== null) ||
        activeNonExcludedCount !== chosen.length ||
        !chosen.every((rec) => {
          const prev = prefByModelKey.get(`${rec.providerId}::${rec.modelId}`);
          return (
            Boolean(prev) &&
            prev?.preference_mode === rec.preferenceMode &&
            Number(prev?.priority_rank) === rec.rank
          );
        }));

    const summaryFa =
      chosen.length === 0
        ? `هیچ مدل سالم و سازگاری برای وظیفه «${spec.labelFa}» یافت نشد (${skipped.length} مدل رد شدند).`
        : rank1DisqualifiedNotice || !topPick
          ? `هیچ مدلی شرط طول ≥ ۷۰٪ بنچمارک را برای رتبه ۱ احراز نکرد؛ ${chosen.length} مدل فقط به‌عنوان پشتیبان انتخاب شدند.`
          : manualPinnedPref && topPick.assignedBy === "manual"
            ? `مدل تثبیت‌شده دستی (${topPick.modelId}) حفظ شد و ${Math.max(0, chosen.length - 1)} مدل پشتیبان انتخاب گردید.`
            : `پیشنهاد اصلی: ${topPick.modelId} (${topPick.providerName}) با امتیاز ${topPick.suitabilityScore} و ${Math.max(0, chosen.length - 1)} پشتیبان.`;

    taskAnalyses.push({
      taskKey,
      labelFa: spec.labelFa,
      taskTier,
      taskTierLabelFa,
      currentPreferredProviderId: currentPrefProv,
      currentPreferredModelId: currentPrefModel,
      hasManualPin: Boolean(manualPinnedPref),
      manualExcludedCount: manualExcludedKeys.size,
      wouldChange,
      recommended: chosen,
      skippedCount: skipped.length,
      skippedSample: skipped.slice(0, 8),
      summaryFa,
    });
  }

  const cachedModelsCount = Array.from(benchmarkMap.values()).filter((b) =>
    eligiblePoolKeys.has(`${b.providerId}::${b.modelId}`)
  ).length;
  const passedBothCount = Array.from(benchmarkMap.values()).filter(
    (b) => eligiblePoolKeys.has(`${b.providerId}::${b.modelId}`) && b.persianPassed && b.longOutputOk
  ).length;

  return {
    analyzedAt: nowIso,
    freeOnlyMode,
    allowPaidFallback,
    totalTasks: taskAnalyses.length,
    tasksWithRecommendations: taskAnalyses.filter((t) => t.recommended.length > 0).length,
    tasksNeedingChange: taskAnalyses.filter((t) => t.wouldChange).length,
    eligiblePoolCount: eligiblePoolKeys.size,
    totalPoolCount: poolRows.results.length,
    benchmarksSummary: {
      cachedModelsCount,
      newlyMeasuredCount,
      passedBothCount,
    },
    tasks: taskAnalyses,
  };
}

export async function applyAutoModelAssignments(
  db: D1DatabaseLike,
  options?: {
    taskKeys?: string[];
    maxPerTask?: number;
    overrideManual?: boolean;
    syncRoutes?: boolean;
    workersAiAvailable?: boolean;
    env?: WorkerEnv;
    runBenchmarks?: boolean;
    forceBenchmarks?: boolean;
    maxBenchmarksPerRun?: number;
    adapterFactory?: AdapterFactory;
  }
): Promise<AutoAssignApplyResult> {
  const overrideManual = Boolean(options?.overrideManual);
  const syncRoutes = options?.syncRoutes !== false;
  const analysis = await analyzeAutoModelAssignments(db, options);

  const [hasPrefsTable, hasTaskCfg] = await Promise.all([
    hasTable(db, "task_model_preferences"),
    hasTable(db, "ai_task_configs"),
  ]);

  let updatedTasks = 0;
  let skippedManualPinTasks = 0;
  let totalPreferencesWritten = 0;

  for (const task of analysis.tasks) {
    if (task.recommended.length === 0) continue;

    if (hasPrefsTable) {
      if (overrideManual) {
        await db
          .prepare("DELETE FROM task_model_preferences WHERE task_key = ? AND preference_mode != 'excluded'")
          .bind(task.taskKey)
          .run();
      } else {
        await db
          .prepare("DELETE FROM task_model_preferences WHERE task_key = ? AND assigned_by = 'auto'")
          .bind(task.taskKey)
          .run();
      }

      for (const rec of task.recommended) {
        if (rec.assignedBy === "manual" && !overrideManual) {
          skippedManualPinTasks++;
          continue;
        }
        const prefId = `pref-${task.taskKey}-${rec.providerId}-${rec.modelId}`.slice(0, 120);
        await db
          .prepare(
            `INSERT INTO task_model_preferences (
               id, task_key, provider_id, model_id, preference_mode, priority_rank,
               suitability_score, rationale_fa, assigned_by, is_enabled, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', 1, datetime('now'), datetime('now'))
             ON CONFLICT(task_key, provider_id, model_id) DO UPDATE SET
               preference_mode = excluded.preference_mode,
               priority_rank = excluded.priority_rank,
               suitability_score = excluded.suitability_score,
               rationale_fa = excluded.rationale_fa,
               assigned_by = 'auto',
               is_enabled = 1,
               updated_at = datetime('now')`
          )
          .bind(
            prefId,
            task.taskKey,
            rec.providerId,
            rec.modelId,
            rec.preferenceMode,
            rec.rank,
            rec.suitabilityScore,
            rec.rationaleFa
          )
          .run();
        totalPreferencesWritten++;
      }
    }

    const topPick = task.recommended.find((c) => c.rank === 1) || null;
    if (hasTaskCfg) {
      const spec = getTaskSpecification(task.taskKey);
      await db
        .prepare(
          `INSERT INTO ai_task_configs (
             task_key, preferred_provider_id, preferred_model_id, min_quality_threshold,
             fallback_policy, max_retries, allow_auto_selection, is_enabled, updated_at
           ) VALUES (?, ?, ?, ?, 'auto_multi_provider', 2, 1, 1, datetime('now'))
           ON CONFLICT(task_key) DO UPDATE SET
             preferred_provider_id = excluded.preferred_provider_id,
             preferred_model_id = excluded.preferred_model_id,
             allow_auto_selection = 1,
             updated_at = datetime('now')`
        )
        .bind(
          task.taskKey,
          topPick ? topPick.providerId : null,
          topPick ? topPick.modelId : null,
          spec.minQualityThreshold
        )
        .run();
      await clearTaskPlanReviewStatus(db, task.taskKey);
    }

    if (syncRoutes && task.recommended.length > 0) {
      await db.prepare("DELETE FROM task_model_routes WHERE task_type = ?").bind(task.taskKey).run();
      const spec = getTaskSpecification(task.taskKey);
      for (let i = 0; i < task.recommended.length; i++) {
        const rec = task.recommended[i];
        await db
          .prepare(
            `INSERT INTO task_model_routes (
               id, task_type, provider_id, model_id, priority_order, is_enabled, max_retries, timeout_ms
             ) VALUES (?, ?, ?, ?, ?, 1, 2, ?)`
          )
          .bind(
            `route-auto-${task.taskKey}-${i + 1}-${Date.now()}`,
            task.taskKey,
            rec.providerId,
            rec.modelId,
            i + 1,
            spec.defaultTimeoutMs
          )
          .run();
      }
    }

    updatedTasks++;
  }

  return {
    appliedAt: new Date().toISOString(),
    updatedTasks,
    skippedManualPinTasks,
    totalPreferencesWritten,
    routesSynced: syncRoutes,
    analysis,
  };
}

export async function listTaskModelPreferences(
  db: D1DatabaseLike,
  taskKeyInput?: string
): Promise<TaskModelPreferenceRow[]> {
  if (!(await hasTable(db, "task_model_preferences"))) {
    return [];
  }
  const hasMh = await hasTable(db, "model_health");

  const filterKeys =
    taskKeyInput && isKnownTaskKey(taskKeyInput)
      ? getTaskLookupKeys(normalizeTaskKey(taskKeyInput))
      : taskKeyInput
        ? [taskKeyInput]
        : null;

  const whereClause = filterKeys
    ? `WHERE pref.task_key IN (${filterKeys.map(() => "?").join(", ")})`
    : "";

  const sql = `SELECT
       pref.*,
       p.name as provider_name,
       p.slug as provider_slug,
       pm.display_name as display_name,
       pm.is_free_tier as is_free_tier
       ${hasMh ? ", mh.health_status as health_status" : ", NULL as health_status"}
     FROM task_model_preferences pref
     JOIN providers p ON p.id = pref.provider_id
     LEFT JOIN provider_models pm ON pm.provider_id = pref.provider_id AND pm.model_id = pref.model_id
     ${hasMh ? "LEFT JOIN model_health mh ON mh.provider_id = pref.provider_id AND mh.model_id = pref.model_id" : ""}
     ${whereClause}
     ORDER BY
       CASE pref.preference_mode
         WHEN 'pinned' THEN 0
         WHEN 'preferred' THEN 1
         WHEN 'fallback' THEN 2
         ELSE 3
       END ASC,
       pref.priority_rank ASC,
       pref.updated_at DESC`;

  const res = filterKeys
    ? await db.prepare(sql).bind(...filterKeys).all<TaskModelPreferenceRow>()
    : await db.prepare(sql).all<TaskModelPreferenceRow>();

  return res.results || [];
}

export async function upsertTaskModelPreference(
  db: D1DatabaseLike,
  input: {
    taskKey: string;
    providerId: string;
    modelId: string;
    preferenceMode: PreferenceMode;
    priorityRank?: number;
    suitabilityScore?: number;
    rationaleFa?: string;
    assignedBy?: "auto" | "manual";
    isEnabled?: boolean;
  }
): Promise<TaskModelPreferenceRow | null> {
  if (!(await hasTable(db, "task_model_preferences"))) {
    throw new Error("جدول task_model_preferences هنوز ایجاد نشده است (Migration 0012 لازم است).");
  }
  const canonicalTask = normalizeTaskKey(input.taskKey);
  const mode = normalizePrefMode(input.preferenceMode);
  const rank = Math.max(1, Math.min(20, Number(input.priorityRank || (mode === "fallback" ? 2 : 1))));
  const score = Number.isFinite(Number(input.suitabilityScore)) ? Number(input.suitabilityScore) : 0;
  const assignedBy = input.assignedBy === "auto" ? "auto" : "manual";
  const isEnabled = input.isEnabled === false ? 0 : 1;
  const rationale =
    String(input.rationaleFa || "").trim() ||
    (mode === "pinned"
      ? "تثبیت‌شده توسط مدیر در اولویت اول"
      : mode === "excluded"
        ? "مستثنی‌شده توسط مدیر از انتخاب برای این وظیفه"
        : mode === "fallback"
          ? `مدل پشتیبان ردیف ${rank}`
          : "مدل ترجیحی انتخاب‌شده توسط مدیر");

  // If setting a new manual pin at rank 1, demote previous manual pins on the same task to preferred
  if (mode === "pinned" && isEnabled === 1) {
    await db
      .prepare(
        `UPDATE task_model_preferences
         SET preference_mode = 'preferred', updated_at = datetime('now')
         WHERE task_key = ? AND preference_mode = 'pinned' AND NOT (provider_id = ? AND model_id = ?)`
      )
      .bind(canonicalTask, input.providerId, input.modelId)
      .run();
  }

  const prefId = `pref-${canonicalTask}-${input.providerId}-${input.modelId}`.slice(0, 120);
  await db
    .prepare(
      `INSERT INTO task_model_preferences (
         id, task_key, provider_id, model_id, preference_mode, priority_rank,
         suitability_score, rationale_fa, assigned_by, is_enabled, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(task_key, provider_id, model_id) DO UPDATE SET
         preference_mode = excluded.preference_mode,
         priority_rank = excluded.priority_rank,
         suitability_score = CASE WHEN excluded.suitability_score > 0 THEN excluded.suitability_score ELSE task_model_preferences.suitability_score END,
         rationale_fa = excluded.rationale_fa,
         assigned_by = excluded.assigned_by,
         is_enabled = excluded.is_enabled,
         updated_at = datetime('now')`
    )
    .bind(
      prefId,
      canonicalTask,
      input.providerId,
      input.modelId,
      mode,
      rank,
      score,
      rationale,
      assignedBy,
      isEnabled
    )
    .run();

  if (await hasTable(db, "ai_task_configs")) {
    const spec = getTaskSpecification(canonicalTask);
    if (mode === "pinned" && isEnabled === 1) {
      await db
        .prepare(
          `INSERT INTO ai_task_configs (
             task_key, preferred_provider_id, preferred_model_id, min_quality_threshold,
             fallback_policy, max_retries, allow_auto_selection, is_enabled, updated_at
           ) VALUES (?, ?, ?, ?, 'auto_multi_provider', 2, 1, 1, datetime('now'))
           ON CONFLICT(task_key) DO UPDATE SET
             preferred_provider_id = excluded.preferred_provider_id,
             preferred_model_id = excluded.preferred_model_id,
             updated_at = datetime('now')`
        )
        .bind(canonicalTask, input.providerId, input.modelId, spec.minQualityThreshold)
        .run();
    } else if (mode === "excluded") {
      await db
        .prepare(
          `UPDATE ai_task_configs
           SET preferred_provider_id = NULL, preferred_model_id = NULL, updated_at = datetime('now')
           WHERE task_key = ? AND preferred_provider_id = ? AND preferred_model_id = ?`
        )
        .bind(canonicalTask, input.providerId, input.modelId)
        .run();
    }
  }

  await clearTaskPlanReviewStatus(db, canonicalTask);
  const all = await listTaskModelPreferences(db, canonicalTask);
  return all.find((p) => p.provider_id === input.providerId && p.model_id === input.modelId) || null;
}

export async function deleteTaskModelPreference(
  db: D1DatabaseLike,
  options?: {
    id?: string;
    taskKey?: string;
    providerId?: string;
    modelId?: string;
    autoOnly?: boolean;
    resetTaskConfig?: boolean;
  }
): Promise<{ deletedCount: number; resetConfigsCount: number }> {
  const hasPrefsTable = await hasTable(db, "task_model_preferences");
  const hasTaskCfg = await hasTable(db, "ai_task_configs");
  let deletedCount = 0;
  let resetConfigsCount = 0;

  const canonicalTask =
    options?.taskKey && isKnownTaskKey(options.taskKey)
      ? normalizeTaskKey(options.taskKey)
      : options?.taskKey || undefined;

  if (hasPrefsTable) {
    if (options?.id) {
      const res = await db
        .prepare("DELETE FROM task_model_preferences WHERE id = ?")
        .bind(options.id)
        .run();
      deletedCount = Number(res.meta?.changes || 0);
    } else if (canonicalTask && options?.providerId && options?.modelId) {
      const lookupKeys = isKnownTaskKey(canonicalTask)
        ? getTaskLookupKeys(canonicalTask)
        : [canonicalTask];
      const ph = lookupKeys.map(() => "?").join(", ");
      const res = await db
        .prepare(
          `DELETE FROM task_model_preferences
           WHERE task_key IN (${ph}) AND provider_id = ? AND model_id = ?`
        )
        .bind(...lookupKeys, options.providerId, options.modelId)
        .run();
      deletedCount = Number(res.meta?.changes || 0);

      if (hasTaskCfg && options?.resetTaskConfig !== false) {
        const cfgRes = await db
          .prepare(
            `UPDATE ai_task_configs
             SET preferred_provider_id = NULL, preferred_model_id = NULL, updated_at = datetime('now')
             WHERE task_key IN (${ph}) AND preferred_provider_id = ? AND preferred_model_id = ?`
          )
          .bind(...lookupKeys, options.providerId, options.modelId)
          .run();
        resetConfigsCount = Number(cfgRes.meta?.changes || 0);
      }
    } else if (canonicalTask) {
      const lookupKeys = isKnownTaskKey(canonicalTask)
        ? getTaskLookupKeys(canonicalTask)
        : [canonicalTask];
      const ph = lookupKeys.map(() => "?").join(", ");
      const rowsToDelete = await db
        .prepare(
          options?.autoOnly
            ? `SELECT task_key, provider_id, model_id FROM task_model_preferences WHERE task_key IN (${ph}) AND assigned_by = 'auto'`
            : `SELECT task_key, provider_id, model_id FROM task_model_preferences WHERE task_key IN (${ph})`
        )
        .bind(...lookupKeys)
        .all<{ task_key: string; provider_id: string; model_id: string }>();

      const sql = options?.autoOnly
        ? `DELETE FROM task_model_preferences WHERE task_key IN (${ph}) AND assigned_by = 'auto'`
        : `DELETE FROM task_model_preferences WHERE task_key IN (${ph})`;
      const res = await db.prepare(sql).bind(...lookupKeys).run();
      deletedCount = Number(res.meta?.changes || 0);

      if (hasTaskCfg && options?.resetTaskConfig) {
        const cfgRes = await db
          .prepare(
            `UPDATE ai_task_configs
             SET preferred_provider_id = NULL, preferred_model_id = NULL, updated_at = datetime('now')
             WHERE task_key IN (${ph})`
          )
          .bind(...lookupKeys)
          .run();
        resetConfigsCount = Number(cfgRes.meta?.changes || 0);
      } else if (hasTaskCfg && options?.resetTaskConfig !== false) {
        for (const r of rowsToDelete.results || []) {
          const cfgRes = await db
            .prepare(
              `UPDATE ai_task_configs
               SET preferred_provider_id = NULL, preferred_model_id = NULL, updated_at = datetime('now')
               WHERE task_key = ? AND preferred_provider_id = ? AND preferred_model_id = ?`
            )
            .bind(r.task_key, r.provider_id, r.model_id)
            .run();
          resetConfigsCount += Number(cfgRes.meta?.changes || 0);
        }
      }
    } else {
      const rowsToDelete = await db
        .prepare(
          options?.autoOnly
            ? "SELECT task_key, provider_id, model_id FROM task_model_preferences WHERE assigned_by = 'auto'"
            : "SELECT task_key, provider_id, model_id FROM task_model_preferences"
        )
        .all<{ task_key: string; provider_id: string; model_id: string }>();

      const sql = options?.autoOnly
        ? "DELETE FROM task_model_preferences WHERE assigned_by = 'auto'"
        : "DELETE FROM task_model_preferences";
      const res = await db.prepare(sql).run();
      deletedCount = Number(res.meta?.changes || 0);

      if (hasTaskCfg && options?.resetTaskConfig) {
        const cfgRes = await db
          .prepare(
            "UPDATE ai_task_configs SET preferred_provider_id = NULL, preferred_model_id = NULL, updated_at = datetime('now')"
          )
          .run();
        resetConfigsCount = Number(cfgRes.meta?.changes || 0);
      } else if (hasTaskCfg && options?.resetTaskConfig !== false) {
        for (const r of rowsToDelete.results || []) {
          const cfgRes = await db
            .prepare(
              `UPDATE ai_task_configs
               SET preferred_provider_id = NULL, preferred_model_id = NULL, updated_at = datetime('now')
               WHERE task_key = ? AND preferred_provider_id = ? AND preferred_model_id = ?`
            )
            .bind(r.task_key, r.provider_id, r.model_id)
            .run();
          resetConfigsCount += Number(cfgRes.meta?.changes || 0);
        }
      }
    }
  } else if (hasTaskCfg && options?.resetTaskConfig) {
    if (canonicalTask) {
      const cfgRes = await db
        .prepare(
          "UPDATE ai_task_configs SET preferred_provider_id = NULL, preferred_model_id = NULL, updated_at = datetime('now') WHERE task_key = ?"
        )
        .bind(canonicalTask)
        .run();
      resetConfigsCount = Number(cfgRes.meta?.changes || 0);
    }
  }

  await clearTaskPlanReviewStatus(db, canonicalTask);
  return { deletedCount, resetConfigsCount };
}
