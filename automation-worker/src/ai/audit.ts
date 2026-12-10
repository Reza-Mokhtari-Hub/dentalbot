import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import { validateHttpsEndpointUrl } from "../security/crypto.ts";
import type { AuditClassification, D1DatabaseLike, WorkerEnv } from "../types.ts";
import { getAiOrchestrationConfig, hasTable } from "./config.ts";
import { discoverProviderModels } from "./discovery.ts";
import type { AdapterFactory } from "./orchestrator.ts";
import { runModelHealthTest } from "./testing.ts";
import { getLevel3TestTasks } from "./tasks.ts";

export interface AuditFindingRecord {
  id: string;
  auditRunId: string;
  providerId: string;
  providerName: string;
  modelId: string;
  classification: AuditClassification;
  previousStatus: string;
  healthScore: number;
  compatibilitySummary: string;
  issues: string[];
  recommendedAction: "keep" | "disable" | "delete" | "archive" | "retry_later" | "check_key" | "inspect";
  cleanupApplied: boolean;
}

export interface GlobalAuditSummaryReport {
  auditRunId: string;
  triggerType: "manual" | "scheduled";
  startedAt: string;
  completedAt: string;
  totalProviders: number;
  totalModels: number;
  counts: Record<AuditClassification, number>;
  recommendedRemovalsCount: number;
  findings: AuditFindingRecord[];
}

const PERMANENT_CLEANUP_CLASSES = new Set<AuditClassification>([
  "MODEL_NOT_FOUND",
  "MODEL_DEPRECATED",
  "MODEL_UNSUPPORTED",
  "INVALID_CONFIGURATION",
  "MODEL_DUPLICATE",
]);

function createEmptyCounts(): Record<AuditClassification, number> {
  return {
    VERIFIED_HEALTHY: 0,
    HEALTHY_BUT_UNTESTED_FOR_SOME_TASKS: 0,
    DEGRADED: 0,
    TEMPORARILY_UNAVAILABLE: 0,
    RATE_LIMITED: 0,
    QUOTA_EXHAUSTED: 0,
    AUTHENTICATION_FAILED: 0,
    MODEL_NOT_FOUND: 0,
    MODEL_DEPRECATED: 0,
    MODEL_UNSUPPORTED: 0,
    MODEL_INCOMPATIBLE: 0,
    MODEL_DUPLICATE: 0,
    INVALID_CONFIGURATION: 0,
    CONFIGURATION_MISSING: 0,
    UNKNOWN: 0,
  };
}

export async function runGlobalModelAudit(
  env: WorkerEnv,
  options?: {
    triggerType?: "manual" | "scheduled";
    skipLiveProbe?: boolean;
    forceFresh?: boolean;
    adapterFactory?: AdapterFactory;
  }
): Promise<GlobalAuditSummaryReport> {
  const db = env.DB;
  const triggerType = options?.triggerType || "manual";
  const auditRunId = `audit-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  const config = await getAiOrchestrationConfig(db);

  const hasAuditTables = (await hasTable(db, "model_audit_runs")) && (await hasTable(db, "model_audit_results"));
  const hasMh = await hasTable(db, "model_health");
  const hasCompat = await hasTable(db, "model_task_compatibility");

  if (hasAuditTables) {
    await db
      .prepare("INSERT INTO model_audit_runs (id, trigger_type, status, started_at) VALUES (?, ?, 'running', ?)")
      .bind(auditRunId, triggerType, startedAt)
      .run();
  }

  // Step 1: Discover models for enabled providers
  const providers = await db.prepare("SELECT * FROM providers ORDER BY created_at DESC").all<Record<string, any>>();
  const discoveryByProvider = new Map<string, Awaited<ReturnType<typeof discoverProviderModels>>>();

  for (const p of providers.results) {
    if (p.is_enabled) {
      const disc = await discoverProviderModels(env, p.id, { adapterFactory: options?.adapterFactory });
      discoveryByProvider.set(p.id, disc);
    }
  }

  // Step 2: Inspect all registered models across all providers
  const registeredModels = await db
    .prepare(
      `SELECT pm.*, p.name as providerName, p.slug as providerSlug, p.protocol, p.base_url,
              p.encrypted_api_key, p.key_iv, p.is_enabled as providerEnabled,
              COALESCE(ph.status, 'unknown') as providerHealthStatus
       FROM provider_models pm
       JOIN providers p ON p.id = pm.provider_id
       LEFT JOIN provider_health ph ON ph.provider_id = p.id
       ORDER BY p.name ASC, pm.model_id ASC`
    )
    .all<Record<string, any>>();

  const level3TaskCount = getLevel3TestTasks().length;
  const findings: AuditFindingRecord[] = [];
  const counts = createEmptyCounts();

  // Optional quota-safe bounded Level 2 probe for non-archived enabled models whose status is unknown or stale
  if (!options?.skipLiveProbe) {
    const modelsToProbe = registeredModels.results
      .filter((m) => Boolean(m.providerEnabled) && Boolean(m.is_enabled) && m.supports_embeddings !== 1)
      .slice(0, config.maintenance.maxAuditModelsPerRun);

    const concurrency = Math.max(1, Math.min(4, config.maintenance.auditConcurrency));
    for (let i = 0; i < modelsToProbe.length; i += concurrency) {
      const slice = modelsToProbe.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async (m) => {
          const disc = discoveryByProvider.get(m.provider_id);
          if (disc && !disc.ok) return; // Provider auth or config already failed discovery; don't spam it
          await runModelHealthTest(env, m.provider_id, m.model_id, {
            forceFresh: options?.forceFresh,
            adapterFactory: options?.adapterFactory,
          });
        })
      );
    }
  }

  // Re-fetch updated health and compatibility records
  const healthMap = new Map<string, Record<string, any>>();
  if (hasMh) {
    const mhRows = await db.prepare("SELECT * FROM model_health").all<Record<string, any>>();
    for (const h of mhRows.results) {
      healthMap.set(`${h.provider_id}::${h.model_id}`, h);
    }
  }

  const compatStatsMap = new Map<string, { total: number; passed: number; unsupported: number; failed: number }>();
  if (hasCompat) {
    const cRows = await db
      .prepare(
        `SELECT provider_id, model_id,
                COUNT(*) as total,
                SUM(CASE WHEN compatibility_status IN ('PASSED','PARTIALLY_PASSED') THEN 1 ELSE 0 END) as passed,
                SUM(CASE WHEN compatibility_status = 'UNSUPPORTED' THEN 1 ELSE 0 END) as unsupported,
                SUM(CASE WHEN compatibility_status = 'FAILED' THEN 1 ELSE 0 END) as failed
         FROM model_task_compatibility
         GROUP BY provider_id, model_id`
      )
      .all<Record<string, any>>();
    for (const c of cRows.results) {
      compatStatsMap.set(`${c.provider_id}::${c.model_id}`, {
        total: Number(c.total || 0),
        passed: Number(c.passed || 0),
        unsupported: Number(c.unsupported || 0),
        failed: Number(c.failed || 0),
      });
    }
  }

  for (const m of registeredModels.results) {
    const key = `${m.provider_id}::${m.model_id}`;
    const mh = healthMap.get(key);
    const compat = compatStatsMap.get(key);
    const disc = discoveryByProvider.get(m.provider_id);
    const issues: string[] = [];

    let classification: AuditClassification = "UNKNOWN";
    let recommendedAction: AuditFindingRecord["recommendedAction"] = "inspect";
    let healthScore = Number(mh?.health_score ?? 50);

    const urlCheck = validateHttpsEndpointUrl(String(m.base_url || ""));
    const missingCreds = m.protocol !== "cloudflare_ai" && (!m.encrypted_api_key || !m.key_iv);
    const workersAiConfigured =
      m.protocol !== "cloudflare_ai" ||
      Boolean(env.AI) ||
      Boolean(m.encrypted_api_key && m.key_iv) ||
      Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN);

    if (!urlCheck.ok) {
      classification = "INVALID_CONFIGURATION";
      recommendedAction = "disable";
      healthScore = 0;
      issues.push(`آدرس پایه نامعتبر: ${urlCheck.error}`);
    } else if (!m.providerEnabled) {
      classification = "INVALID_CONFIGURATION";
      recommendedAction = "disable";
      healthScore = 0;
      issues.push("ارائه‌دهنده این مدل در تنظیمات غیرفعال است");
    } else if (
      m.protocol === "cloudflare_ai" &&
      (!workersAiConfigured || disc?.errorCategory === "configuration_missing" || m.providerHealthStatus === "configuration_missing")
    ) {
      classification = "CONFIGURATION_MISSING";
      recommendedAction = "inspect";
      healthScore = 0;
      issues.push("Cloudflare Workers AI is not configured. Other AI providers can continue operating.");
    } else if (missingCreds) {
      classification = "AUTHENTICATION_FAILED";
      recommendedAction = "check_key";
      healthScore = 0;
      issues.push("کلید API برای این ارائه‌دهنده ثبت نشده است");
    } else if (mh?.is_deprecated || mh?.audit_classification === "MODEL_DEPRECATED") {
      classification = "MODEL_DEPRECATED";
      recommendedAction = "disable";
      healthScore = 0;
      issues.push("مدل از فهرست رسمی ارائه‌دهنده حذف یا منسوخ شده است");
    } else if (mh?.duplicate_of || mh?.audit_classification === "MODEL_DUPLICATE") {
      classification = "MODEL_DUPLICATE";
      recommendedAction = "disable";
      issues.push(`نسخه تکراری از مدل ${mh?.duplicate_of || "اصلی"} در همین ارائه‌دهنده`);
    } else if (mh?.audit_classification === "MODEL_NOT_FOUND" || mh?.last_error_category === "model_unavailable") {
      classification = "MODEL_NOT_FOUND";
      recommendedAction = "disable";
      healthScore = 0;
      issues.push("مدل خطای 404 / عدم وجود برگردانده است");
    } else if (
      disc?.errorCategory === "auth_invalid" ||
      m.providerHealthStatus === "invalid_api_key" ||
      mh?.health_status === "auth_failed"
    ) {
      classification = "AUTHENTICATION_FAILED";
      recommendedAction = "check_key";
      healthScore = 0;
      issues.push("احراز هویت کلید API ناموفق بود (401/403)");
    } else if (
      mh?.quota_state === "QUOTA_EXHAUSTED" ||
      mh?.health_status === "quota_exhausted" ||
      m.providerHealthStatus === "quota_exhausted" ||
      m.providerHealthStatus === "credits_exhausted"
    ) {
      classification = "QUOTA_EXHAUSTED";
      recommendedAction = "retry_later";
      healthScore = Math.min(healthScore, 15);
      issues.push("سهمیه یا اعتبار مصرفی موقتاً به پایان رسیده است");
    } else if (
      mh?.quota_state === "RATE_LIMITED" ||
      mh?.health_status === "rate_limited" ||
      m.providerHealthStatus === "rate_limited"
    ) {
      classification = "RATE_LIMITED";
      recommendedAction = "retry_later";
      healthScore = Math.min(healthScore, 40);
      issues.push("محدودیت نرخ موقت (429 Rate Limit) — پاکسازی امن این مدل را حذف نمی‌کند");
    } else if (
      mh?.last_error_category === "unsupported_parameter" ||
      (m.supports_embeddings === 1 && !String(m.model_id).toLowerCase().includes("gemini"))
    ) {
      classification = "MODEL_UNSUPPORTED";
      recommendedAction = "disable";
      healthScore = 10;
      issues.push("مدل فقط Embedding است یا پارامترهای تولید متن را پشتیبانی نمی‌کند");
    } else if (
      compat &&
      compat.total >= 3 &&
      compat.passed === 0 &&
      compat.unsupported + compat.failed === compat.total
    ) {
      classification = "MODEL_INCOMPATIBLE";
      recommendedAction = "inspect";
      healthScore = Math.min(healthScore, 30);
      issues.push(`مدل در تمام ${compat.total} وظیفه تحریریه تست‌شده رد یا ناسازگار شد`);
    } else if (mh?.health_status === "degraded") {
      classification = "DEGRADED";
      recommendedAction = "inspect";
      issues.push(mh?.last_error_message || "پاسخ‌دهی ناپایدار یا کیفیت خروجی کاهش‌یافته");
    } else if (m.providerHealthStatus === "temporarily_unavailable" || mh?.health_status === "unavailable") {
      classification = "TEMPORARILY_UNAVAILABLE";
      recommendedAction = "retry_later";
      issues.push(mh?.last_error_message || "خطای موقت شبکه یا سرور (5xx/Timeout)");
    } else if (mh?.health_status === "healthy") {
      if (compat && compat.passed >= Math.min(4, level3TaskCount)) {
        classification = "VERIFIED_HEALTHY";
        recommendedAction = "keep";
      } else {
        classification = "HEALTHY_BUT_UNTESTED_FOR_SOME_TASKS";
        recommendedAction = "keep";
        issues.push(`سلامت پایه تایید شده ولی همه ${level3TaskCount} وظیفه تخصصی هنوز تست نشده‌اند`);
      }
    } else {
      classification = "UNKNOWN";
      recommendedAction = "inspect";
      issues.push("هنوز بررسی زنده با موفقیت کامل انجام نشده است");
    }

    counts[classification]++;

    if (hasMh) {
      await db
        .prepare(
          `INSERT INTO model_health (provider_id, model_id, audit_classification, health_score, recommended_action, updated_at)
           VALUES (?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(provider_id, model_id) DO UPDATE SET
             audit_classification = excluded.audit_classification,
             health_score = CASE WHEN excluded.health_score < model_health.health_score OR model_health.health_status = 'unknown' THEN excluded.health_score ELSE model_health.health_score END,
             recommended_action = excluded.recommended_action,
             updated_at = datetime('now')`
        )
        .bind(m.provider_id, m.model_id, classification, healthScore, recommendedAction)
        .run();
    }

    const compatSummary = compat
      ? `${compat.passed}/${compat.total} وظیفه سازگار`
      : "تست سطح ۳ هنوز انجام نشده";

    const findingId = `audres-${crypto.randomUUID().slice(0, 10)}`;
    if (hasAuditTables) {
      await db
        .prepare(
          `INSERT INTO model_audit_results (
             id, audit_run_id, provider_id, provider_name, model_id, classification,
             previous_status, health_score, compatibility_summary, issues_json, recommended_action, cleanup_applied
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
        )
        .bind(
          findingId,
          auditRunId,
          m.provider_id,
          String(m.providerName || m.provider_id),
          m.model_id,
          classification,
          String(mh?.health_status || m.health_status || "unknown"),
          healthScore,
          compatSummary,
          JSON.stringify(issues),
          recommendedAction
        )
        .run();
    }

    findings.push({
      id: findingId,
      auditRunId,
      providerId: m.provider_id,
      providerName: String(m.providerName || m.provider_id),
      modelId: m.model_id,
      classification,
      previousStatus: String(mh?.health_status || m.health_status || "unknown"),
      healthScore,
      compatibilitySummary: compatSummary,
      issues,
      recommendedAction,
      cleanupApplied: false,
    });
  }

  const completedAt = new Date().toISOString();
  const recommendedRemovalsCount = findings.filter((f) => PERMANENT_CLEANUP_CLASSES.has(f.classification)).length;

  if (hasAuditTables) {
    await db
      .prepare(
        `UPDATE model_audit_runs SET
           status = 'completed',
           total_providers = ?,
           total_models = ?,
           healthy_count = ?,
           degraded_count = ?,
           unavailable_count = ?,
           deprecated_count = ?,
           duplicate_count = ?,
           incompatible_count = ?,
           invalid_config_count = ?,
           rate_limited_count = ?,
           quota_exhausted_count = ?,
           auth_failed_count = ?,
           unknown_count = ?,
           recommended_removals_count = ?,
           summary_json = ?,
           completed_at = ?
         WHERE id = ?`
      )
      .bind(
        providers.results.length,
        findings.length,
        counts.VERIFIED_HEALTHY + counts.HEALTHY_BUT_UNTESTED_FOR_SOME_TASKS,
        counts.DEGRADED,
        counts.TEMPORARILY_UNAVAILABLE + counts.MODEL_NOT_FOUND + counts.MODEL_UNSUPPORTED,
        counts.MODEL_DEPRECATED,
        counts.MODEL_DUPLICATE,
        counts.MODEL_INCOMPATIBLE,
        counts.INVALID_CONFIGURATION + counts.CONFIGURATION_MISSING,
        counts.RATE_LIMITED,
        counts.QUOTA_EXHAUSTED,
        counts.AUTHENTICATION_FAILED,
        counts.UNKNOWN,
        recommendedRemovalsCount,
        JSON.stringify(counts),
        completedAt,
        auditRunId
      )
      .run();
  }

  await recordActivityLog(db, {
    severity: recommendedRemovalsCount > 0 ? "WARNING" : "SUCCESS",
    category: "ai_provider",
    action: "global_model_audit_completed",
    description: `ممیزی جامع مدل‌ها تکمیل شد (${findings.length} مدل: ${counts.VERIFIED_HEALTHY + counts.HEALTHY_BUT_UNTESTED_FOR_SOME_TASKS} سالم، ${recommendedRemovalsCount} نیازمند پاکسازی امن).`,
    status: "success",
    details: counts,
  }).catch(() => {});

  return {
    auditRunId,
    triggerType,
    startedAt,
    completedAt,
    totalProviders: providers.results.length,
    totalModels: findings.length,
    counts,
    recommendedRemovalsCount,
    findings,
  };
}

export interface CleanupCandidateItem {
  providerId: string;
  providerName: string;
  modelId: string;
  classification: AuditClassification;
  mode: "safe" | "advanced";
  hasHistoricalReferences: boolean;
  hasActiveRoutes: boolean;
  isTaskPreferred: boolean;
  recommendedOperation: "disable" | "archive" | "delete" | "skip";
  reason: string;
}

async function resolveLatestAuditResults(db: D1DatabaseLike, auditRunId?: string) {
  let targetRunId = auditRunId;
  if (!targetRunId) {
    const latest = await db
      .prepare("SELECT id FROM model_audit_runs WHERE status = 'completed' ORDER BY started_at DESC LIMIT 1")
      .first<{ id: string }>();
    targetRunId = latest?.id;
  }
  if (!targetRunId) return { auditRunId: null, rows: [] as Record<string, any>[] };

  const res = await db
    .prepare("SELECT * FROM model_audit_results WHERE audit_run_id = ?")
    .bind(targetRunId)
    .all<Record<string, any>>();
  return { auditRunId: targetRunId, rows: res.results };
}

export async function previewModelCleanup(
  db: D1DatabaseLike,
  auditRunId?: string
): Promise<{
  auditRunId: string | null;
  safeCandidates: CleanupCandidateItem[];
  advancedCandidates: CleanupCandidateItem[];
}> {
  const { auditRunId: resolvedRunId, rows } = await resolveLatestAuditResults(db, auditRunId);
  const safeCandidates: CleanupCandidateItem[] = [];
  const advancedCandidates: CleanupCandidateItem[] = [];

  for (const r of rows) {
    const cls = r.classification as AuditClassification;
    const isSafeTarget = PERMANENT_CLEANUP_CLASSES.has(cls);
    const isAdvancedOnlyTarget = cls === "MODEL_INCOMPATIBLE" || cls === "AUTHENTICATION_FAILED";

    if (!isSafeTarget && !isAdvancedOnlyTarget) continue;

    const [routeRow, taskPrefRow, usageRow] = await Promise.all([
      db
        .prepare("SELECT COUNT(*) as cnt FROM task_model_routes WHERE provider_id = ? AND model_id = ?")
        .bind(r.provider_id, r.model_id)
        .first<{ cnt: number }>(),
      db
        .prepare("SELECT COUNT(*) as cnt FROM ai_task_configs WHERE preferred_provider_id = ? AND preferred_model_id = ?")
        .bind(r.provider_id, r.model_id)
        .first<{ cnt: number }>(),
      db
        .prepare("SELECT COUNT(*) as cnt FROM model_usage WHERE provider_id = ? AND model_id = ?")
        .bind(r.provider_id, r.model_id)
        .first<{ cnt: number }>(),
    ]);

    const hasHistoricalReferences = Number(usageRow?.cnt || 0) > 0;
    const hasActiveRoutes = Number(routeRow?.cnt || 0) > 0;
    const isTaskPreferred = Number(taskPrefRow?.cnt || 0) > 0;
    const issues = (() => {
      try { return (JSON.parse(r.issues_json || "[]") as string[]).join("؛ "); } catch { return ""; }
    })();

    if (isSafeTarget) {
      safeCandidates.push({
        providerId: r.provider_id,
        providerName: r.provider_name,
        modelId: r.model_id,
        classification: cls,
        mode: "safe",
        hasHistoricalReferences,
        hasActiveRoutes,
        isTaskPreferred,
        recommendedOperation: "disable",
        reason: issues || cls,
      });
    }

    advancedCandidates.push({
      providerId: r.provider_id,
      providerName: r.provider_name,
      modelId: r.model_id,
      classification: cls,
      mode: "advanced",
      hasHistoricalReferences,
      hasActiveRoutes,
      isTaskPreferred,
      recommendedOperation: hasHistoricalReferences ? "archive" : "delete",
      reason: hasHistoricalReferences
        ? `${issues || cls} (دارای سابقه تاریخی؛ بایگانی به‌جای حذف فیزیکی)`
        : issues || cls,
    });
  }

  return { auditRunId: resolvedRunId, safeCandidates, advancedCandidates };
}

/**
 * SAFE CLEANUP:
 * Disables permanently dead/deprecated/unsupported/invalid-config/duplicate models.
 * NEVER touches healthy, rate-limited, quota-exhausted, or temporarily unavailable models.
 * NEVER deletes historical logs or jobs.
 */
export async function executeSafeCleanup(
  db: D1DatabaseLike,
  actor: string,
  auditRunId?: string
): Promise<{
  auditRunId: string | null;
  disabledCount: number;
  skippedCount: number;
  affectedModels: Array<{ providerId: string; modelId: string; classification: string }>;
}> {
  const preview = await previewModelCleanup(db, auditRunId);
  const affectedModels: Array<{ providerId: string; modelId: string; classification: string }> = [];

  for (const item of preview.safeCandidates) {
    await db
      .prepare("UPDATE provider_models SET is_enabled = 0 WHERE provider_id = ? AND model_id = ?")
      .bind(item.providerId, item.modelId)
      .run();

    await db
      .prepare("UPDATE task_model_routes SET is_enabled = 0 WHERE provider_id = ? AND model_id = ?")
      .bind(item.providerId, item.modelId)
      .run();

    if (await hasTable(db, "model_health")) {
      await db
        .prepare(
          `UPDATE model_health
           SET circuit_state = 'open', updated_at = datetime('now')
           WHERE provider_id = ? AND model_id = ?`
        )
        .bind(item.providerId, item.modelId)
        .run();
    }

    if (preview.auditRunId) {
      await db
        .prepare("UPDATE model_audit_results SET cleanup_applied = 1 WHERE audit_run_id = ? AND provider_id = ? AND model_id = ?")
        .bind(preview.auditRunId, item.providerId, item.modelId)
        .run();
    }

    affectedModels.push({
      providerId: item.providerId,
      modelId: item.modelId,
      classification: item.classification,
    });
  }

  await db
    .prepare("INSERT INTO audit_events (id, actor, action, target, details) VALUES (?, ?, 'ai_safe_cleanup', ?, ?)")
    .bind(
      crypto.randomUUID(),
      actor,
      preview.auditRunId || "latest",
      `Disabled ${affectedModels.length} permanently dead/deprecated/duplicate models`
    )
    .run();

  await recordActivityLog(db, {
    severity: "INFO",
    category: "ai_provider",
    action: "model_safe_cleanup",
    description: `پاکسازی امن مدل‌ها انجام شد: ${affectedModels.length} مدل معیوب یا منسوخ غیرفعال شدند.`,
    status: "success",
    details: { count: affectedModels.length, affectedModels },
  }).catch(() => {});

  return {
    auditRunId: preview.auditRunId,
    disabledCount: affectedModels.length,
    skippedCount: Math.max(0, preview.advancedCandidates.length - affectedModels.length),
    affectedModels,
  };
}

/**
 * ADVANCED CLEANUP:
 * Requires explicit confirmation. Checks dependencies & historical usage;
 * archives referenced records instead of deleting history, or removes unreferenced configs.
 */
export async function executeAdvancedCleanup(
  db: D1DatabaseLike,
  actor: string,
  params: {
    confirmed: boolean;
    auditRunId?: string;
    operation: "archive" | "delete" | "disable";
    targets: Array<{ providerId: string; modelId: string }>;
  }
): Promise<{
  disabledCount: number;
  archivedCount: number;
  deletedCount: number;
  preservedHistoricalCount: number;
}> {
  if (!params.confirmed) {
    throw new Error("پاکسازی پیشرفته نیازمند تایید صریح مدیر (confirmed: true) است.");
  }

  let disabledCount = 0;
  let archivedCount = 0;
  let deletedCount = 0;
  let preservedHistoricalCount = 0;

  for (const t of params.targets) {
    const usageRow = await db
      .prepare("SELECT COUNT(*) as cnt FROM model_usage WHERE provider_id = ? AND model_id = ?")
      .bind(t.providerId, t.modelId)
      .first<{ cnt: number }>();
    const hasHistory = Number(usageRow?.cnt || 0) > 0;

    // Clear task preferences pointing to this removed/archived model
    if (await hasTable(db, "ai_task_configs")) {
      await db
        .prepare(
          `UPDATE ai_task_configs
           SET preferred_provider_id = NULL, preferred_model_id = NULL, updated_at = datetime('now')
           WHERE preferred_provider_id = ? AND preferred_model_id = ?`
        )
        .bind(t.providerId, t.modelId)
        .run();
    }

    if (params.operation === "delete" && !hasHistory) {
      await db
        .prepare("DELETE FROM task_model_routes WHERE provider_id = ? AND model_id = ?")
        .bind(t.providerId, t.modelId)
        .run();
      await db
        .prepare("DELETE FROM provider_models WHERE provider_id = ? AND model_id = ?")
        .bind(t.providerId, t.modelId)
        .run();
      if (await hasTable(db, "model_health")) {
        await db
          .prepare("DELETE FROM model_health WHERE provider_id = ? AND model_id = ?")
          .bind(t.providerId, t.modelId)
          .run();
      }
      deletedCount++;
    } else if (params.operation === "archive" || (params.operation === "delete" && hasHistory)) {
      if (params.operation === "delete" && hasHistory) preservedHistoricalCount++;
      await db
        .prepare("UPDATE provider_models SET is_enabled = 0 WHERE provider_id = ? AND model_id = ?")
        .bind(t.providerId, t.modelId)
        .run();
      await db
        .prepare("UPDATE task_model_routes SET is_enabled = 0 WHERE provider_id = ? AND model_id = ?")
        .bind(t.providerId, t.modelId)
        .run();
      if (await hasTable(db, "model_health")) {
        await db
          .prepare("UPDATE model_health SET is_archived = 1, circuit_state = 'open', updated_at = datetime('now') WHERE provider_id = ? AND model_id = ?")
          .bind(t.providerId, t.modelId)
          .run();
      }
      archivedCount++;
    } else {
      await db
        .prepare("UPDATE provider_models SET is_enabled = 0 WHERE provider_id = ? AND model_id = ?")
        .bind(t.providerId, t.modelId)
        .run();
      disabledCount++;
    }

    if (params.auditRunId) {
      await db
        .prepare("UPDATE model_audit_results SET cleanup_applied = 1 WHERE audit_run_id = ? AND provider_id = ? AND model_id = ?")
        .bind(params.auditRunId, t.providerId, t.modelId)
        .run();
    }
  }

  await db
    .prepare("INSERT INTO audit_events (id, actor, action, target, details) VALUES (?, ?, 'ai_advanced_cleanup', ?, ?)")
    .bind(
      crypto.randomUUID(),
      actor,
      params.auditRunId || "manual",
      `operation=${params.operation}, disabled=${disabledCount}, archived=${archivedCount}, deleted=${deletedCount}`
    )
    .run();

  return { disabledCount, archivedCount, deletedCount, preservedHistoricalCount };
}

export function exportAuditReportToCsv(findings: AuditFindingRecord[]): string {
  const header = [
    "provider_id",
    "provider_name",
    "model_id",
    "classification",
    "previous_status",
    "health_score",
    "compatibility_summary",
    "recommended_action",
    "cleanup_applied",
    "issues",
  ].join(",");

  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = findings.map((f) =>
    [
      esc(f.providerId),
      esc(f.providerName),
      esc(f.modelId),
      esc(f.classification),
      esc(f.previousStatus),
      esc(f.healthScore),
      esc(f.compatibilitySummary),
      esc(f.recommendedAction),
      esc(f.cleanupApplied ? "yes" : "no"),
      esc(f.issues.join(" | ")),
    ].join(",")
  );
  return `\uFEFF${[header, ...lines].join("\n")}`;
}

export async function getLatestAuditDetails(db: D1DatabaseLike, auditRunId?: string) {
  const run = auditRunId
    ? await db.prepare("SELECT * FROM model_audit_runs WHERE id = ?").bind(auditRunId).first<Record<string, any>>()
    : await db.prepare("SELECT * FROM model_audit_runs ORDER BY started_at DESC LIMIT 1").first<Record<string, any>>();
  if (!run) return null;

  const res = await db
    .prepare("SELECT * FROM model_audit_results WHERE audit_run_id = ? ORDER BY health_score ASC, model_id ASC")
    .bind(run.id)
    .all<Record<string, any>>();

  const findings: AuditFindingRecord[] = res.results.map((r) => ({
    id: r.id,
    auditRunId: r.audit_run_id,
    providerId: r.provider_id,
    providerName: r.provider_name,
    modelId: r.model_id,
    classification: r.classification as AuditClassification,
    previousStatus: r.previous_status,
    healthScore: Number(r.health_score || 0),
    compatibilitySummary: r.compatibility_summary || "",
    issues: (() => {
      try { return JSON.parse(r.issues_json || "[]"); } catch { return []; }
    })(),
    recommendedAction: r.recommended_action,
    cleanupApplied: Boolean(r.cleanup_applied),
  }));

  return { run, findings };
}
