import type { D1DatabaseLike } from "../types.ts";

export interface AiScoringWeights {
  health: number;
  compatibility: number;
  reliability: number;
  quality: number;
  speed: number;
  cost: number;
}

export interface AiMaintenanceConfig {
  discoveryIntervalHours: number;
  healthyRecheckHours: number;
  unhealthyProbeMinutes: number;
  quotaResetRecheckMinutes: number;
  unknownRecheckMinutes: number;
  testResultCacheMinutes: number;
  auditConcurrency: number;
  maxAuditModelsPerRun: number;
}

export interface AiOrchestrationConfig {
  weights: AiScoringWeights;
  maintenance: AiMaintenanceConfig;
}

export const DEFAULT_AI_ORCHESTRATION_CONFIG: AiOrchestrationConfig = {
  weights: {
    health: 0.3,
    compatibility: 0.25,
    reliability: 0.2,
    quality: 0.15,
    speed: 0.05,
    cost: 0.05,
  },
  maintenance: {
    discoveryIntervalHours: 12,
    healthyRecheckHours: 24,
    unhealthyProbeMinutes: 15,
    quotaResetRecheckMinutes: 10,
    unknownRecheckMinutes: 30,
    testResultCacheMinutes: 60,
    auditConcurrency: 3,
    maxAuditModelsPerRun: 60,
  },
};

export async function hasTable(db: D1DatabaseLike, tableName: string): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .bind(tableName)
      .first<{ name: string }>();
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

export async function getTableColumns(db: D1DatabaseLike, tableName: string): Promise<Set<string>> {
  try {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) return new Set();
    const res = await db.prepare(`PRAGMA table_info(${tableName})`).all<{ name: string }>();
    return new Set((res.results || []).map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

export async function hasColumn(db: D1DatabaseLike, tableName: string, columnName: string): Promise<boolean> {
  const cols = await getTableColumns(db, tableName);
  return cols.has(columnName);
}

export async function hasOrchestrationTables(db: D1DatabaseLike): Promise<boolean> {
  const [mh, tc] = await Promise.all([hasTable(db, "model_health"), hasTable(db, "ai_task_configs")]);
  return mh && tc;
}

export function normalizeScoringWeights(input?: Partial<AiScoringWeights>): AiScoringWeights {
  const raw: AiScoringWeights = {
    health: Math.max(0, Number(input?.health ?? DEFAULT_AI_ORCHESTRATION_CONFIG.weights.health)),
    compatibility: Math.max(0, Number(input?.compatibility ?? DEFAULT_AI_ORCHESTRATION_CONFIG.weights.compatibility)),
    reliability: Math.max(0, Number(input?.reliability ?? DEFAULT_AI_ORCHESTRATION_CONFIG.weights.reliability)),
    quality: Math.max(0, Number(input?.quality ?? DEFAULT_AI_ORCHESTRATION_CONFIG.weights.quality)),
    speed: Math.max(0, Number(input?.speed ?? DEFAULT_AI_ORCHESTRATION_CONFIG.weights.speed)),
    cost: Math.max(0, Number(input?.cost ?? DEFAULT_AI_ORCHESTRATION_CONFIG.weights.cost)),
  };
  const sum = raw.health + raw.compatibility + raw.reliability + raw.quality + raw.speed + raw.cost;
  if (sum <= 0) return { ...DEFAULT_AI_ORCHESTRATION_CONFIG.weights };
  return {
    health: Number((raw.health / sum).toFixed(4)),
    compatibility: Number((raw.compatibility / sum).toFixed(4)),
    reliability: Number((raw.reliability / sum).toFixed(4)),
    quality: Number((raw.quality / sum).toFixed(4)),
    speed: Number((raw.speed / sum).toFixed(4)),
    cost: Number((raw.cost / sum).toFixed(4)),
  };
}

export async function getAiOrchestrationConfig(db: D1DatabaseLike): Promise<AiOrchestrationConfig> {
  const hasKv = await hasTable(db, "bot_kv_settings");
  if (!hasKv) return DEFAULT_AI_ORCHESTRATION_CONFIG;

  try {
    const row = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'ai_orchestration_config'")
      .first<{ value_json: string }>();
    if (!row?.value_json) return DEFAULT_AI_ORCHESTRATION_CONFIG;
    const parsed = JSON.parse(row.value_json) as Partial<AiOrchestrationConfig>;
    return {
      weights: normalizeScoringWeights(parsed.weights),
      maintenance: {
        ...DEFAULT_AI_ORCHESTRATION_CONFIG.maintenance,
        ...(parsed.maintenance || {}),
      },
    };
  } catch {
    return DEFAULT_AI_ORCHESTRATION_CONFIG;
  }
}

export async function saveAiOrchestrationConfig(
  db: D1DatabaseLike,
  update: Partial<{ weights: Partial<AiScoringWeights>; maintenance: Partial<AiMaintenanceConfig> }>
): Promise<AiOrchestrationConfig> {
  const current = await getAiOrchestrationConfig(db);
  const next: AiOrchestrationConfig = {
    weights: update.weights ? normalizeScoringWeights({ ...current.weights, ...update.weights }) : current.weights,
    maintenance: {
      ...current.maintenance,
      ...(update.maintenance || {}),
      discoveryIntervalHours: Math.max(1, Math.min(168, Number(update.maintenance?.discoveryIntervalHours ?? current.maintenance.discoveryIntervalHours))),
      healthyRecheckHours: Math.max(1, Math.min(168, Number(update.maintenance?.healthyRecheckHours ?? current.maintenance.healthyRecheckHours))),
      unhealthyProbeMinutes: Math.max(1, Math.min(1440, Number(update.maintenance?.unhealthyProbeMinutes ?? current.maintenance.unhealthyProbeMinutes))),
      quotaResetRecheckMinutes: Math.max(1, Math.min(1440, Number(update.maintenance?.quotaResetRecheckMinutes ?? current.maintenance.quotaResetRecheckMinutes))),
      unknownRecheckMinutes: Math.max(5, Math.min(1440, Number(update.maintenance?.unknownRecheckMinutes ?? current.maintenance.unknownRecheckMinutes))),
      testResultCacheMinutes: Math.max(1, Math.min(1440, Number(update.maintenance?.testResultCacheMinutes ?? current.maintenance.testResultCacheMinutes))),
      auditConcurrency: Math.max(1, Math.min(6, Number(update.maintenance?.auditConcurrency ?? current.maintenance.auditConcurrency))),
      maxAuditModelsPerRun: Math.max(5, Math.min(250, Number(update.maintenance?.maxAuditModelsPerRun ?? current.maintenance.maxAuditModelsPerRun))),
    },
  };

  if (await hasTable(db, "bot_kv_settings")) {
    await db
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('ai_orchestration_config', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
      )
      .bind(JSON.stringify(next))
      .run();
  }
  return next;
}
