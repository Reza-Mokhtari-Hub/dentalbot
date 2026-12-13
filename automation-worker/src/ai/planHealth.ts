import { recordActivityLog } from "../logging/logger.ts";
import type { D1DatabaseLike } from "../types.ts";
import { hasColumn, hasTable } from "./config.ts";
import { getTaskSpecification, isKnownTaskKey, normalizeTaskKey } from "./tasks.ts";

export const PLAN_REVIEW_CONSECUTIVE_FAILURES_THRESHOLD = 3;

export interface TaskPlanHealthEvaluationResult {
  evaluatedCount: number;
  flaggedTaskKeys: string[];
  newlyFlaggedTaskKeys: string[];
  clearedTaskKeys: string[];
}

export async function clearTaskPlanReviewStatus(
  db: D1DatabaseLike,
  taskKey?: string
): Promise<void> {
  const [hasCfg, hasPlanCol] = await Promise.all([
    hasTable(db, "ai_task_configs"),
    hasColumn(db, "ai_task_configs", "plan_status"),
  ]);
  if (!hasCfg || !hasPlanCol) return;

  if (taskKey) {
    const canonical = isKnownTaskKey(taskKey) ? normalizeTaskKey(taskKey) : taskKey;
    await db
      .prepare(
        `UPDATE ai_task_configs
         SET plan_status = 'active',
             plan_review_reason = NULL,
             plan_review_at = NULL,
             updated_at = datetime('now')
         WHERE task_key = ? AND plan_status != 'active'`
      )
      .bind(canonical)
      .run()
      .catch(() => {});
  } else {
    await db
      .prepare(
        `UPDATE ai_task_configs
         SET plan_status = 'active',
             plan_review_reason = NULL,
             plan_review_at = NULL,
             updated_at = datetime('now')
         WHERE plan_status != 'active'`
      )
      .run()
      .catch(() => {});
  }
}

export async function evaluateStoredTaskPlansHealth(
  db: D1DatabaseLike,
  options?: {
    consecutiveFailuresThreshold?: number;
    now?: Date;
    taskKey?: string;
  }
): Promise<TaskPlanHealthEvaluationResult> {
  const threshold = Math.max(2, Math.min(10, Number(options?.consecutiveFailuresThreshold ?? PLAN_REVIEW_CONSECUTIVE_FAILURES_THRESHOLD)));
  const nowIso = (options?.now || new Date()).toISOString();

  const [hasCfg, hasPlanCol, hasPrefs, hasMh, hasNotif] = await Promise.all([
    hasTable(db, "ai_task_configs"),
    hasColumn(db, "ai_task_configs", "plan_status"),
    hasTable(db, "task_model_preferences"),
    hasTable(db, "model_health"),
    hasTable(db, "notification_events"),
  ]);

  if (!hasCfg || !hasPlanCol || !hasMh) {
    return { evaluatedCount: 0, flaggedTaskKeys: [], newlyFlaggedTaskKeys: [], clearedTaskKeys: [] };
  }

  const [cfgRowsRes, prefRowsRes, mhRowsRes, pmRowsRes, provRowsRes] = await Promise.all([
    db.prepare("SELECT * FROM ai_task_configs").all<Record<string, any>>(),
    hasPrefs
      ? db
          .prepare(
            `SELECT task_key, provider_id, model_id, preference_mode, priority_rank, assigned_by, is_enabled
             FROM task_model_preferences
             WHERE is_enabled = 1 AND preference_mode IN ('pinned', 'preferred', 'fallback')
             ORDER BY
               CASE preference_mode WHEN 'pinned' THEN 0 ELSE 1 END ASC,
               priority_rank ASC,
               CASE preference_mode WHEN 'preferred' THEN 0 ELSE 1 END ASC,
               updated_at DESC`
          )
          .all<Record<string, any>>()
      : Promise.resolve({ results: [] as Record<string, any>[] }),
    db.prepare("SELECT * FROM model_health").all<Record<string, any>>(),
    db.prepare("SELECT provider_id, model_id, health_status, is_enabled FROM provider_models").all<Record<string, any>>(),
    db.prepare("SELECT id, name, is_enabled FROM providers").all<Record<string, any>>(),
  ]);

  const cfgMap = new Map<string, Record<string, any>>();
  for (const c of cfgRowsRes.results || []) {
    const key = isKnownTaskKey(String(c.task_key)) ? normalizeTaskKey(String(c.task_key)) : String(c.task_key);
    cfgMap.set(key, c);
  }

  const mhMap = new Map<string, Record<string, any>>();
  for (const h of mhRowsRes.results || []) {
    mhMap.set(`${h.provider_id}::${h.model_id}`, h);
  }

  const pmMap = new Map<string, Record<string, any>>();
  for (const pm of pmRowsRes.results || []) {
    pmMap.set(`${pm.provider_id}::${pm.model_id}`, pm);
  }

  const provMap = new Map<string, Record<string, any>>();
  for (const p of provRowsRes.results || []) {
    provMap.set(String(p.id), p);
  }

  type PrefPlanEntry = {
    taskKey: string;
    providerId: string;
    modelId: string;
    preferenceMode: string;
    priorityRank: number;
  };

  const prefsByTask = new Map<string, PrefPlanEntry[]>();
  for (const p of prefRowsRes.results || []) {
    const rawTask = String(p.task_key || "");
    const taskKey = isKnownTaskKey(rawTask) ? normalizeTaskKey(rawTask) : rawTask;
    if (options?.taskKey && taskKey !== (isKnownTaskKey(options.taskKey) ? normalizeTaskKey(options.taskKey) : options.taskKey)) {
      continue;
    }
    const arr = prefsByTask.get(taskKey) || [];
    arr.push({
      taskKey,
      providerId: String(p.provider_id),
      modelId: String(p.model_id),
      preferenceMode: String(p.preference_mode || "preferred"),
      priorityRank: Number(p.priority_rank || 1),
    });
    prefsByTask.set(taskKey, arr);
  }

  // Fallback to ai_task_configs preferred_provider_id/model_id when no ranked preferences exist
  for (const [taskKey, cfg] of cfgMap.entries()) {
    if (options?.taskKey && taskKey !== (isKnownTaskKey(options.taskKey) ? normalizeTaskKey(options.taskKey) : options.taskKey)) {
      continue;
    }
    if (!prefsByTask.has(taskKey) && cfg.preferred_provider_id && cfg.preferred_model_id) {
      prefsByTask.set(taskKey, [
        {
          taskKey,
          providerId: String(cfg.preferred_provider_id),
          modelId: String(cfg.preferred_model_id),
          preferenceMode: "preferred",
          priorityRank: 1,
        },
      ]);
    }
  }

  let evaluatedCount = 0;
  const flaggedTaskKeys: string[] = [];
  const newlyFlaggedTaskKeys: string[] = [];
  const clearedTaskKeys: string[] = [];

  for (const [taskKey, entries] of prefsByTask.entries()) {
    if (entries.length === 0) continue;
    evaluatedCount++;

    entries.sort((a, b) => {
      const aPinned = a.preferenceMode === "pinned" ? 0 : 1;
      const bPinned = b.preferenceMode === "pinned" ? 0 : 1;
      if (aPinned !== bPinned) return aPinned - bPinned;
      if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
      const aPref = a.preferenceMode === "preferred" ? 0 : 1;
      const bPref = b.preferenceMode === "preferred" ? 0 : 1;
      return aPref - bPref;
    });

    const rank1 = entries[0];
    const key = `${rank1.providerId}::${rank1.modelId}`;
    const mh = mhMap.get(key);
    const pm = pmMap.get(key);
    const prov = provMap.get(rank1.providerId);
    const cfg = cfgMap.get(taskKey);
    const prevPlanStatus = String(cfg?.plan_status || "active");

    const isDeprecated =
      Number(mh?.is_deprecated || 0) === 1 ||
      mh?.health_status === "deprecated" ||
      pm?.health_status === "deprecated" ||
      mh?.audit_classification === "MODEL_DEPRECATED" ||
      mh?.audit_classification === "MODEL_NOT_FOUND";

    const consecFailures = Number(mh?.consecutive_failures || 0);
    const isRepeatedFailure = !isDeprecated && consecFailures >= threshold && mh?.health_status !== "healthy";

    if (isDeprecated || isRepeatedFailure) {
      const spec = getTaskSpecification(taskKey);
      const provName = String(prov?.name || rank1.providerId);
      const nextHealthyBackup = entries.slice(1).find((cand) => {
        const ck = `${cand.providerId}::${cand.modelId}`;
        const cmh = mhMap.get(ck);
        const cpm = pmMap.get(ck);
        return (
          Number(cmh?.is_deprecated || 0) === 0 &&
          cpm?.is_enabled !== 0 &&
          cmh?.health_status !== "deprecated" &&
          cmh?.health_status !== "unavailable" &&
          cmh?.health_status !== "auth_failed" &&
          cmh?.circuit_state !== "open"
        );
      });

      const issueFa = isDeprecated
        ? `مدل رتبه‌ی ۱ (${rank1.modelId} از ${provName}) منسوخ یا ناموجود شده است`
        : `مدل رتبه‌ی ۱ (${rank1.modelId} از ${provName}) در ${consecFailures.toLocaleString("fa-IR")} بررسی سلامت پیاپی با خطا مواجه شد`;
      const backupSuffix = nextHealthyBackup
        ? ` جایگزین خودکار فعال روی مدل رتبه‌ی بعدی (${nextHealthyBackup.modelId}) انجام می‌شود.`
        : " سیستم به‌طور خودکار از سایر مدل‌های سالم موجود استفاده می‌کند.";
      const reason = `${issueFa}.${backupSuffix} پلن وظیفه «${spec.labelFa}» نیازمند بررسی است.`;

      await db
        .prepare(
          `INSERT INTO ai_task_configs (
             task_key, preferred_provider_id, preferred_model_id, min_quality_threshold,
             fallback_policy, max_retries, allow_auto_selection, is_enabled,
             plan_status, plan_review_reason, plan_review_at, updated_at
           ) VALUES (?, ?, ?, ?, 'auto_multi_provider', 2, 1, 1, 'needs_review', ?, ?, datetime('now'))
           ON CONFLICT(task_key) DO UPDATE SET
             allow_auto_selection = 1,
             plan_status = 'needs_review',
             plan_review_reason = excluded.plan_review_reason,
             plan_review_at = CASE
               WHEN ai_task_configs.plan_status = 'needs_review' AND ai_task_configs.plan_review_at IS NOT NULL
                 THEN ai_task_configs.plan_review_at
               ELSE excluded.plan_review_at
             END,
             updated_at = datetime('now')`
        )
        .bind(taskKey, rank1.providerId, rank1.modelId, spec.minQualityThreshold, reason, nowIso)
        .run();

      flaggedTaskKeys.push(taskKey);

      if (prevPlanStatus !== "needs_review") {
        newlyFlaggedTaskKeys.push(taskKey);
        if (hasNotif) {
          await db
            .prepare(
              `INSERT INTO notification_events (id, event_type, severity, title, message)
               VALUES (?, 'task_plan_needs_review', 'warning', ?, ?)`
            )
            .bind(
              `notif-plan-${crypto.randomUUID().slice(0, 10)}`,
              `نیاز به بررسی پلن مدل: ${spec.labelFa}`,
              reason
            )
            .run()
            .catch(() => {});
        }
        await recordActivityLog(db, {
          severity: "WARNING",
          category: "ai_provider",
          action: "task_plan_needs_review",
          description: reason,
          status: "warning",
          details: {
            taskKey,
            providerId: rank1.providerId,
            modelId: rank1.modelId,
            consecutiveFailures: consecFailures,
            isDeprecated,
            fallbackModelId: nextHealthyBackup?.modelId || null,
          },
        }).catch(() => {});
      }
    } else if (
      prevPlanStatus === "needs_review" &&
      mh?.health_status === "healthy" &&
      consecFailures === 0 &&
      !isDeprecated
    ) {
      await db
        .prepare(
          `UPDATE ai_task_configs
           SET plan_status = 'active',
               plan_review_reason = NULL,
               plan_review_at = NULL,
               updated_at = datetime('now')
           WHERE task_key = ?`
        )
        .bind(taskKey)
        .run()
        .catch(() => {});
      clearedTaskKeys.push(taskKey);
    }
  }

  return {
    evaluatedCount,
    flaggedTaskKeys,
    newlyFlaggedTaskKeys,
    clearedTaskKeys,
  };
}
