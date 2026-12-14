import { redactSensitiveString } from "../logging/logger.ts";
import { decryptSecret, encryptSecret, maskApiKey } from "../security/crypto.ts";
import type { D1DatabaseLike, FailureCategory, ProviderProtocol, WorkerEnv } from "../types.ts";
import { hasTable } from "./config.ts";
import { computeCooldownSeconds, isTimestampAfter, parseUtcMs } from "./health.ts";

export type KeyHealthStatus =
  | "unknown"
  | "healthy"
  | "rate_limited"
  | "quota_exhausted"
  | "credits_exhausted"
  | "auth_failed"
  | "temporarily_unavailable";

export interface ProviderApiKeyPublicSummary {
  id: string;
  providerId: string;
  label: string;
  keyMask: string;
  keyVersion: number;
  priorityOrder: number;
  isEnabled: boolean;
  healthStatus: KeyHealthStatus;
  cooldownUntil: string | null;
  consecutiveFailures: number;
  dailyFailures: number;
  rateLimitEvents: number;
  successCount: number;
  failureCount: number;
  lastUsedAt: string | null;
  lastSuccessAt: string | null;
  lastTestedAt: string | null;
  lastErrorCode: number | null;
  lastErrorCategory: string | null;
  lastErrorMessage: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  isVirtualLegacy?: boolean;
}

export interface ResolvedExecutableKey {
  keyId: string | null;
  isPersisted: boolean;
  label: string;
  keyMask: string;
  priorityOrder: number;
  apiKey: string;
  healthStatus: string;
  cooldownUntil: string | null;
}

export interface ProviderKeyPoolAvailability {
  providerId: string;
  hasPoolRows: boolean;
  hasAnyConfiguredKey: boolean;
  hasReadyKey: boolean;
  totalKeysCount: number;
  enabledKeysCount: number;
  readyKeysCount: number;
  coolingKeysCount: number;
  authFailedKeysCount: number;
  hasKeyFailureTelemetry: boolean;
  earliestRetryAt: string | null;
  blockingReasonCode: string | null;
  blockingReasonDetail: string | null;
}

export function shouldRotateApiKeyOnError(category: FailureCategory | string): boolean {
  return (
    category === "rate_limit" ||
    category === "daily_quota" ||
    category === "monthly_quota" ||
    category === "quota_exhausted" ||
    category === "credits_exhausted" ||
    category === "auth_invalid"
  );
}

export function mapFailureToKeyHealthStatus(category: FailureCategory | string): KeyHealthStatus {
  switch (category) {
    case "auth_invalid":
      return "auth_failed";
    case "rate_limit":
      return "rate_limited";
    case "credits_exhausted":
      return "credits_exhausted";
    case "daily_quota":
    case "monthly_quota":
    case "quota_exhausted":
      return "quota_exhausted";
    case "timeout":
    case "network_error":
    case "server_error":
    case "temporarily_unavailable":
      return "temporarily_unavailable";
    default:
      return "healthy";
  }
}

function mapKeyRowToPublic(r: Record<string, any>): ProviderApiKeyPublicSummary {
  return {
    id: String(r.id),
    providerId: String(r.provider_id),
    label: String(r.label || ""),
    keyMask: String(r.key_mask || ""),
    keyVersion: Number(r.key_version || 1),
    priorityOrder: Number(r.priority_order || 1),
    isEnabled: Boolean(r.is_enabled),
    healthStatus: (String(r.health_status || "unknown") as KeyHealthStatus) || "unknown",
    cooldownUntil: r.cooldown_until ? String(r.cooldown_until) : null,
    consecutiveFailures: Number(r.consecutive_failures || 0),
    dailyFailures: Number(r.daily_failures || 0),
    rateLimitEvents: Number(r.rate_limit_events || 0),
    successCount: Number(r.success_count || 0),
    failureCount: Number(r.failure_count || 0),
    lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
    lastSuccessAt: r.last_success_at ? String(r.last_success_at) : null,
    lastTestedAt: r.last_tested_at ? String(r.last_tested_at) : null,
    lastErrorCode: r.last_error_code !== null && r.last_error_code !== undefined ? Number(r.last_error_code) : null,
    lastErrorCategory: r.last_error_category ? String(r.last_error_category) : null,
    lastErrorMessage: r.last_error_message ? String(r.last_error_message) : null,
    createdAt: r.created_at ? String(r.created_at) : null,
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  };
}

/**
 * Ensures any legacy single-key provider (`providers.encrypted_api_key`) is safely
 * materialized into `provider_api_keys` before pool mutations.
 */
export async function ensureProviderKeysBackfilled(
  db: D1DatabaseLike,
  providerId: string
): Promise<boolean> {
  if (!(await hasTable(db, "provider_api_keys"))) return false;

  const existingCount = await db
    .prepare("SELECT COUNT(*) as c FROM provider_api_keys WHERE provider_id = ?")
    .bind(providerId)
    .first<{ c: number }>();

  if ((existingCount?.c || 0) > 0) return false;

  const p = await db
    .prepare("SELECT encrypted_api_key, key_iv, key_version, key_mask FROM providers WHERE id = ?")
    .bind(providerId)
    .first<{
      encrypted_api_key: string | null;
      key_iv: string | null;
      key_version: number | null;
      key_mask: string | null;
    }>();

  if (!p?.encrypted_api_key || !p?.key_iv) return false;

  const backfillId = `pak-${providerId}-1`;
  await db
    .prepare(
      `INSERT OR IGNORE INTO provider_api_keys (
         id, provider_id, label, encrypted_api_key, key_iv, key_version, key_mask,
         priority_order, is_enabled, health_status
       ) VALUES (?, ?, 'کلید ۱ (اصلی)', ?, ?, ?, ?, 1, 1, 'unknown')`
    )
    .bind(
      backfillId,
      providerId,
      p.encrypted_api_key,
      p.key_iv,
      Number(p.key_version || 1),
      String(p.key_mask || "")
    )
    .run();

  return true;
}

/**
 * Keeps `providers.encrypted_api_key`, `key_iv`, `key_mask`, `key_version` synced to
 * the primary enabled key in `provider_api_keys` for backward compatibility.
 */
export async function syncProviderPrimaryKeySnapshot(
  db: D1DatabaseLike,
  providerId: string
): Promise<{ keyMask: string; keyVersion: number }> {
  if (!(await hasTable(db, "provider_api_keys"))) {
    const p = await db
      .prepare("SELECT key_mask, key_version FROM providers WHERE id = ?")
      .bind(providerId)
      .first<{ key_mask: string | null; key_version: number | null }>();
    return { keyMask: String(p?.key_mask || ""), keyVersion: Number(p?.key_version || 1) };
  }

  const rows = await db
    .prepare(
      `SELECT encrypted_api_key, key_iv, key_mask, key_version, is_enabled, health_status, priority_order, created_at
       FROM provider_api_keys
       WHERE provider_id = ?
       ORDER BY
         is_enabled DESC,
         CASE WHEN health_status = 'auth_failed' THEN 1 ELSE 0 END ASC,
         priority_order ASC,
         created_at ASC`
    )
    .bind(providerId)
    .all<{
      encrypted_api_key: string;
      key_iv: string;
      key_mask: string;
      key_version: number;
      is_enabled: number;
      health_status: string;
    }>();

  const list = rows.results || [];
  const active = list.find((r) => Boolean(r.is_enabled)) || null;
  const fallback = list[0] || null;

  const keyMask = active?.key_mask || fallback?.key_mask || "";
  const keyVersion = Number(active?.key_version || fallback?.key_version || 1);

  await db
    .prepare(
      `UPDATE providers
       SET encrypted_api_key = ?, key_iv = ?, key_mask = ?, key_version = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(
      active ? active.encrypted_api_key : null,
      active ? active.key_iv : null,
      keyMask,
      keyVersion,
      providerId
    )
    .run();

  return { keyMask, keyVersion };
}

export async function listProviderKeys(
  db: D1DatabaseLike,
  providerId: string
): Promise<ProviderApiKeyPublicSummary[]> {
  const hasPool = await hasTable(db, "provider_api_keys");
  if (hasPool) {
    const rows = await db
      .prepare(
        `SELECT * FROM provider_api_keys
         WHERE provider_id = ?
         ORDER BY priority_order ASC, created_at ASC`
      )
      .bind(providerId)
      .all<Record<string, any>>();
    if ((rows.results || []).length > 0) {
      return (rows.results || []).map(mapKeyRowToPublic);
    }
  }

  const p = await db
    .prepare(
      `SELECT p.id, p.encrypted_api_key, p.key_iv, p.key_mask, p.key_version, p.last_tested_at, p.created_at, p.updated_at,
              COALESCE(ph.status, 'unknown') as health_status
       FROM providers p
       LEFT JOIN provider_health ph ON ph.provider_id = p.id
       WHERE p.id = ?`
    )
    .bind(providerId)
    .first<Record<string, any>>();

  if (!p?.encrypted_api_key || !p?.key_iv) return [];

  return [
    {
      id: "__legacy_primary__",
      providerId: String(p.id),
      label: "کلید ۱ (اصلی)",
      keyMask: String(p.key_mask || ""),
      keyVersion: Number(p.key_version || 1),
      priorityOrder: 1,
      isEnabled: true,
      healthStatus: (String(p.health_status || "unknown") as KeyHealthStatus) || "unknown",
      cooldownUntil: null,
      consecutiveFailures: 0,
      dailyFailures: 0,
      rateLimitEvents: 0,
      successCount: 0,
      failureCount: 0,
      lastUsedAt: null,
      lastSuccessAt: null,
      lastTestedAt: p.last_tested_at ? String(p.last_tested_at) : null,
      lastErrorCode: null,
      lastErrorCategory: null,
      lastErrorMessage: null,
      createdAt: p.created_at ? String(p.created_at) : null,
      updatedAt: p.updated_at ? String(p.updated_at) : null,
      isVirtualLegacy: true,
    },
  ];
}

export async function listAllProviderKeysGrouped(
  db: D1DatabaseLike,
  providerRows?: Array<{
    id: string;
    keyMask?: string | null;
    keyVersion?: number | null;
    hasEncryptedKey?: boolean;
    healthStatus?: string | null;
    lastTestedAt?: string | null;
    createdAt?: string | null;
  }>
): Promise<Map<string, ProviderApiKeyPublicSummary[]>> {
  const grouped = new Map<string, ProviderApiKeyPublicSummary[]>();
  const hasPool = await hasTable(db, "provider_api_keys");

  if (hasPool) {
    const rows = await db
      .prepare(
        `SELECT * FROM provider_api_keys
         ORDER BY provider_id ASC, priority_order ASC, created_at ASC`
      )
      .all<Record<string, any>>();
    for (const r of rows.results || []) {
      const pid = String(r.provider_id);
      const list = grouped.get(pid) || [];
      list.push(mapKeyRowToPublic(r));
      grouped.set(pid, list);
    }
  }

  if (providerRows) {
    for (const p of providerRows) {
      if (!grouped.has(p.id) && p.hasEncryptedKey) {
        grouped.set(p.id, [
          {
            id: "__legacy_primary__",
            providerId: p.id,
            label: "کلید ۱ (اصلی)",
            keyMask: String(p.keyMask || ""),
            keyVersion: Number(p.keyVersion || 1),
            priorityOrder: 1,
            isEnabled: true,
            healthStatus: (String(p.healthStatus || "unknown") as KeyHealthStatus) || "unknown",
            cooldownUntil: null,
            consecutiveFailures: 0,
            dailyFailures: 0,
            rateLimitEvents: 0,
            successCount: 0,
            failureCount: 0,
            lastUsedAt: null,
            lastSuccessAt: null,
            lastTestedAt: p.lastTestedAt ? String(p.lastTestedAt) : null,
            lastErrorCode: null,
            lastErrorCategory: null,
            lastErrorMessage: null,
            createdAt: p.createdAt ? String(p.createdAt) : null,
            updatedAt: p.createdAt ? String(p.createdAt) : null,
            isVirtualLegacy: true,
          },
        ]);
      }
    }
  }

  return grouped;
}

export async function addProviderKey(
  db: D1DatabaseLike,
  env: WorkerEnv,
  params: {
    providerId: string;
    apiKey: string;
    label?: string;
    priorityOrder?: number;
    isEnabled?: boolean;
  }
): Promise<ProviderApiKeyPublicSummary> {
  const trimmedKey = params.apiKey.trim();
  if (!trimmedKey) {
    throw new Error("کلید API نمی‌تواند خالی باشد");
  }

  await ensureProviderKeysBackfilled(db, params.providerId);

  const enc = await encryptSecret(trimmedKey, env.ENCRYPTION_MASTER_KEY || "");
  const keyMask = maskApiKey(trimmedKey);

  const stats = await db
    .prepare("SELECT COUNT(*) as c, COALESCE(MAX(priority_order), 0) as maxPrio FROM provider_api_keys WHERE provider_id = ?")
    .bind(params.providerId)
    .first<{ c: number; maxPrio: number }>();

  const nextPriority =
    typeof params.priorityOrder === "number" && Number.isFinite(params.priorityOrder) && params.priorityOrder >= 1
      ? Math.round(params.priorityOrder)
      : Number(stats?.maxPrio || 0) + 1;
  const label = (params.label || "").trim() || `کلید ${(stats?.c || 0) + 1}`;
  const isEnabled = params.isEnabled === false ? 0 : 1;
  const id = `pak-${crypto.randomUUID().slice(0, 12)}`;

  await db
    .prepare(
      `INSERT INTO provider_api_keys (
         id, provider_id, label, encrypted_api_key, key_iv, key_version, key_mask,
         priority_order, is_enabled, health_status
       ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'unknown')`
    )
    .bind(
      id,
      params.providerId,
      label,
      enc.ciphertext,
      enc.iv,
      keyMask,
      nextPriority,
      isEnabled
    )
    .run();

  await syncProviderPrimaryKeySnapshot(db, params.providerId);

  // If provider_health / model_health were previously blocked because old keys exhausted or failed auth,
  // unblock them immediately so the new enabled key can be scheduled right away.
  if (isEnabled === 1) {
    await clearProviderKeyRelatedBlocks(db, params.providerId);
  }

  const created = await db
    .prepare("SELECT * FROM provider_api_keys WHERE id = ?")
    .bind(id)
    .first<Record<string, any>>();
  if (!created) {
    throw new Error("Failed to read created API key");
  }
  return mapKeyRowToPublic(created);
}

export async function updateProviderKey(
  db: D1DatabaseLike,
  env: WorkerEnv,
  params: {
    providerId: string;
    keyId: string;
    label?: string;
    priorityOrder?: number;
    isEnabled?: boolean;
    apiKey?: string;
  }
): Promise<ProviderApiKeyPublicSummary | null> {
  await ensureProviderKeysBackfilled(db, params.providerId);

  let targetId = params.keyId;
  if (targetId === "__legacy_primary__") {
    const first = await db
      .prepare("SELECT id FROM provider_api_keys WHERE provider_id = ? ORDER BY priority_order ASC, created_at ASC LIMIT 1")
      .bind(params.providerId)
      .first<{ id: string }>();
    if (!first) return null;
    targetId = first.id;
  }

  const existing = await db
    .prepare("SELECT * FROM provider_api_keys WHERE id = ? AND provider_id = ?")
    .bind(targetId, params.providerId)
    .first<Record<string, any>>();
  if (!existing) return null;

  let encryptedApiKey = String(existing.encrypted_api_key);
  let keyIv = String(existing.key_iv);
  let keyMask = String(existing.key_mask || "");
  let keyVersion = Number(existing.key_version || 1);
  let healthStatus = String(existing.health_status || "unknown");
  let cooldownUntil: string | null = existing.cooldown_until ? String(existing.cooldown_until) : null;
  let consecutiveFailures = Number(existing.consecutive_failures || 0);
  let lastErrorCode = existing.last_error_code ?? null;
  let lastErrorCategory = existing.last_error_category ?? null;
  let lastErrorMessage = existing.last_error_message ?? null;

  if (typeof params.apiKey === "string" && params.apiKey.trim()) {
    const raw = params.apiKey.trim();
    const enc = await encryptSecret(raw, env.ENCRYPTION_MASTER_KEY || "");
    encryptedApiKey = enc.ciphertext;
    keyIv = enc.iv;
    keyMask = maskApiKey(raw);
    keyVersion += 1;
    healthStatus = "unknown";
    cooldownUntil = null;
    consecutiveFailures = 0;
    lastErrorCode = null;
    lastErrorCategory = null;
    lastErrorMessage = null;
  }

  const nextLabel = typeof params.label === "string" ? params.label.trim() || existing.label : existing.label;
  const nextPriority =
    typeof params.priorityOrder === "number" && Number.isFinite(params.priorityOrder) && params.priorityOrder >= 1
      ? Math.round(params.priorityOrder)
      : Number(existing.priority_order || 1);
  const nextEnabled = typeof params.isEnabled === "boolean" ? (params.isEnabled ? 1 : 0) : Number(existing.is_enabled);

  await db
    .prepare(
      `UPDATE provider_api_keys
       SET label = ?,
           priority_order = ?,
           is_enabled = ?,
           encrypted_api_key = ?,
           key_iv = ?,
           key_mask = ?,
           key_version = ?,
           health_status = ?,
           cooldown_until = ?,
           consecutive_failures = ?,
           last_error_code = ?,
           last_error_category = ?,
           last_error_message = ?,
           updated_at = datetime('now')
       WHERE id = ? AND provider_id = ?`
    )
    .bind(
      nextLabel,
      nextPriority,
      nextEnabled,
      encryptedApiKey,
      keyIv,
      keyMask,
      keyVersion,
      healthStatus,
      cooldownUntil,
      consecutiveFailures,
      lastErrorCode,
      lastErrorCategory,
      lastErrorMessage,
      targetId,
      params.providerId
    )
    .run();

  await syncProviderPrimaryKeySnapshot(db, params.providerId);

  if (nextEnabled === 1 && healthStatus !== "auth_failed" && !cooldownUntil) {
    await clearProviderKeyRelatedBlocks(db, params.providerId);
  }

  const updated = await db
    .prepare("SELECT * FROM provider_api_keys WHERE id = ?")
    .bind(targetId)
    .first<Record<string, any>>();
  return updated ? mapKeyRowToPublic(updated) : null;
}

export async function deleteProviderKey(
  db: D1DatabaseLike,
  providerId: string,
  keyId: string
): Promise<{ deleted: boolean; remainingCount: number }> {
  await ensureProviderKeysBackfilled(db, providerId);

  let targetId = keyId;
  if (targetId === "__legacy_primary__") {
    const first = await db
      .prepare("SELECT id FROM provider_api_keys WHERE provider_id = ? ORDER BY priority_order ASC, created_at ASC LIMIT 1")
      .bind(providerId)
      .first<{ id: string }>();
    if (!first) return { deleted: false, remainingCount: 0 };
    targetId = first.id;
  }

  const res = await db
    .prepare("DELETE FROM provider_api_keys WHERE id = ? AND provider_id = ?")
    .bind(targetId, providerId)
    .run();

  const remaining = await db
    .prepare("SELECT COUNT(*) as c FROM provider_api_keys WHERE provider_id = ?")
    .bind(providerId)
    .first<{ c: number }>();

  await syncProviderPrimaryKeySnapshot(db, providerId);

  return {
    deleted: Number(res?.meta?.changes || 0) > 0,
    remainingCount: Number(remaining?.c || 0),
  };
}

export async function getProviderKeyPoolAvailabilityMap(
  db: D1DatabaseLike,
  nowIso = new Date().toISOString()
): Promise<Map<string, ProviderKeyPoolAvailability>> {
  const result = new Map<string, ProviderKeyPoolAvailability>();
  const provRows = await db
    .prepare("SELECT id, encrypted_api_key, key_iv FROM providers")
    .all<{ id: string; encrypted_api_key: string | null; key_iv: string | null }>();

  const rowsByProv = new Map<string, Array<Record<string, any>>>();
  if (await hasTable(db, "provider_api_keys")) {
    const keyRows = await db
      .prepare("SELECT * FROM provider_api_keys ORDER BY priority_order ASC, created_at ASC")
      .all<Record<string, any>>();
    for (const r of keyRows.results || []) {
      const pid = String(r.provider_id);
      const bucket = rowsByProv.get(pid) || [];
      bucket.push(r);
      rowsByProv.set(pid, bucket);
    }
  }

  for (const p of provRows.results || []) {
    const pid = String(p.id);
    const poolRows = rowsByProv.get(pid) || [];
    if (poolRows.length === 0) {
      const hasLegacy = Boolean(p.encrypted_api_key && p.key_iv);
      result.set(pid, {
        providerId: pid,
        hasPoolRows: false,
        hasAnyConfiguredKey: hasLegacy,
        hasReadyKey: hasLegacy,
        totalKeysCount: hasLegacy ? 1 : 0,
        enabledKeysCount: hasLegacy ? 1 : 0,
        readyKeysCount: hasLegacy ? 1 : 0,
        coolingKeysCount: 0,
        authFailedKeysCount: 0,
        hasKeyFailureTelemetry: false,
        earliestRetryAt: null,
        blockingReasonCode: hasLegacy ? null : "MISSING_KEY",
        blockingReasonDetail: hasLegacy ? null : "کلید API برای این ارائه‌دهنده ثبت نشده است",
      });
      continue;
    }

    const enabled = poolRows.filter((r) => Boolean(r.is_enabled));
    const hasKeyFailureTelemetry = poolRows.some(
      (r) =>
        Number(r.failure_count || 0) > 0 ||
        Number(r.success_count || 0) > 0 ||
        Boolean(r.cooldown_until) ||
        String(r.health_status || "unknown") !== "unknown"
    );

    if (enabled.length === 0) {
      result.set(pid, {
        providerId: pid,
        hasPoolRows: true,
        hasAnyConfiguredKey: true,
        hasReadyKey: false,
        totalKeysCount: poolRows.length,
        enabledKeysCount: 0,
        readyKeysCount: 0,
        coolingKeysCount: 0,
        authFailedKeysCount: 0,
        hasKeyFailureTelemetry,
        earliestRetryAt: null,
        blockingReasonCode: "ALL_KEYS_DISABLED",
        blockingReasonDetail: "همه کلیدهای API این ارائه‌دهنده غیرفعال شده‌اند",
      });
      continue;
    }

    const ready: Array<Record<string, any>> = [];
    const cooling: Array<{ row: Record<string, any>; cooldownUntil: string }> = [];
    const authFailed: Array<Record<string, any>> = [];

    for (const r of enabled) {
      const status = String(r.health_status || "unknown");
      const cooldown = r.cooldown_until ? String(r.cooldown_until) : "";
      if (status === "auth_failed") {
        authFailed.push(r);
      } else if (cooldown && isTimestampAfter(cooldown, nowIso)) {
        cooling.push({ row: r, cooldownUntil: cooldown });
      } else {
        ready.push(r);
      }
    }

    cooling.sort(
      (a, b) => (parseUtcMs(a.cooldownUntil) ?? 0) - (parseUtcMs(b.cooldownUntil) ?? 0)
    );
    const earliestRetryAt = cooling[0]?.cooldownUntil || null;

    let blockingReasonCode: string | null = null;
    let blockingReasonDetail: string | null = null;
    if (ready.length === 0) {
      if (cooling.length > 0) {
        const sampleCat = String(cooling[0].row.last_error_category || "");
        const sampleStatus = String(cooling[0].row.health_status || "");
        const isQuota =
          sampleStatus === "quota_exhausted" ||
          sampleStatus === "credits_exhausted" ||
          sampleCat === "quota_exhausted" ||
          sampleCat === "daily_quota" ||
          sampleCat === "monthly_quota" ||
          sampleCat === "credits_exhausted";
        blockingReasonCode = isQuota ? "ALL_KEYS_QUOTA_EXHAUSTED" : "ALL_KEYS_RATE_LIMITED";
        blockingReasonDetail = `همه ${enabled.length} کلید فعال این ارائه‌دهنده در انتظار بازیابی هستند (نزدیک‌ترین زمان: ${earliestRetryAt})`;
      } else {
        blockingReasonCode = "ALL_KEYS_AUTH_FAILED";
        blockingReasonDetail = `همه ${enabled.length} کلید فعال این ارائه‌دهنده خطای احراز هویت دارند`;
      }
    }

    result.set(pid, {
      providerId: pid,
      hasPoolRows: true,
      hasAnyConfiguredKey: true,
      hasReadyKey: ready.length > 0,
      totalKeysCount: poolRows.length,
      enabledKeysCount: enabled.length,
      readyKeysCount: ready.length,
      coolingKeysCount: cooling.length,
      authFailedKeysCount: authFailed.length,
      hasKeyFailureTelemetry,
      earliestRetryAt,
      blockingReasonCode,
      blockingReasonDetail,
    });
  }

  return result;
}

/**
 * Resolves ordered, decrypted API keys ready to execute for a provider.
 * Keys in `provider_api_keys` are returned in priority order (Account 1 until exhausted -> Account 2 -> ...),
 * skipping keys currently in cooldown or marked auth_failed (unless `includeCooling` is true).
 * Falls back transparently to legacy `providers.encrypted_api_key` when no pool rows exist.
 */
export async function resolveOrderedKeysForExecution(
  db: D1DatabaseLike,
  env: WorkerEnv,
  params: {
    providerId: string;
    protocol: ProviderProtocol | string;
    fallbackEncryptedApiKey?: string | null;
    fallbackKeyIv?: string | null;
    fallbackKeyMask?: string | null;
    nowIso?: string;
    specificKeyId?: string | null;
    includeCooling?: boolean;
  }
): Promise<{
  keys: ResolvedExecutableKey[];
  hasPoolRows: boolean;
  totalEnabledKeys: number;
  skippedCoolingKeys: number;
  skippedAuthFailedKeys: number;
  earliestRetryAt: string | null;
  decryptErrors: string[];
}> {
  const nowIso = params.nowIso || new Date().toISOString();
  const masterKey = env.ENCRYPTION_MASTER_KEY || "";
  const decryptErrors: string[] = [];

  if (params.protocol === "cloudflare_ai") {
    let cfKey = "";
    if (params.fallbackEncryptedApiKey && params.fallbackKeyIv) {
      try {
        cfKey = await decryptSecret(params.fallbackEncryptedApiKey, params.fallbackKeyIv, masterKey);
      } catch {
        cfKey = "";
      }
    }
    if (!cfKey && env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) {
      cfKey = `${env.CLOUDFLARE_ACCOUNT_ID.trim()}:${env.CLOUDFLARE_API_TOKEN.trim()}`;
    }
    return {
      keys: [
        {
          keyId: null,
          isPersisted: false,
          label: "Workers AI Binding",
          keyMask: cfKey ? maskApiKey(cfKey) : "env.AI",
          priorityOrder: 1,
          apiKey: cfKey,
          healthStatus: "healthy",
          cooldownUntil: null,
        },
      ],
      hasPoolRows: false,
      totalEnabledKeys: 1,
      skippedCoolingKeys: 0,
      skippedAuthFailedKeys: 0,
      earliestRetryAt: null,
      decryptErrors: [],
    };
  }

  const hasPool = await hasTable(db, "provider_api_keys");
  if (hasPool) {
    let rows: Array<Record<string, any>> = [];
    if (params.specificKeyId && params.specificKeyId !== "__legacy_primary__") {
      const one = await db
        .prepare("SELECT * FROM provider_api_keys WHERE provider_id = ? AND id = ?")
        .bind(params.providerId, params.specificKeyId)
        .first<Record<string, any>>();
      if (one) rows = [one];
    } else {
      const all = await db
        .prepare(
          `SELECT * FROM provider_api_keys
           WHERE provider_id = ?
           ORDER BY priority_order ASC, consecutive_failures ASC, created_at ASC`
        )
        .bind(params.providerId)
        .all<Record<string, any>>();
      rows = all.results || [];
    }

    if (rows.length > 0) {
      const enabledRows = params.specificKeyId ? rows : rows.filter((r) => Boolean(r.is_enabled));
      const ready: ResolvedExecutableKey[] = [];
      const coolingFallback: ResolvedExecutableKey[] = [];
      const retryTimes: string[] = [];
      let skippedCoolingKeys = 0;
      let skippedAuthFailedKeys = 0;

      for (const r of enabledRows) {
        const status = String(r.health_status || "unknown");
        const cooldown = r.cooldown_until ? String(r.cooldown_until) : null;

        if (!params.specificKeyId) {
          if (status === "auth_failed") {
            skippedAuthFailedKeys++;
            continue;
          }
          if (cooldown && isTimestampAfter(cooldown, nowIso)) {
            retryTimes.push(cooldown);
            if (!params.includeCooling) {
              skippedCoolingKeys++;
              continue;
            }
          }
        }

        try {
          const decrypted = await decryptSecret(
            String(r.encrypted_api_key),
            String(r.key_iv),
            masterKey
          );
          const item: ResolvedExecutableKey = {
            keyId: String(r.id),
            isPersisted: true,
            label: String(r.label || `کلید ${r.priority_order || 1}`),
            keyMask: String(r.key_mask || ""),
            priorityOrder: Number(r.priority_order || 1),
            apiKey: decrypted,
            healthStatus: status,
            cooldownUntil: cooldown,
          };
          if (cooldown && isTimestampAfter(cooldown, nowIso)) {
            coolingFallback.push(item);
          } else {
            ready.push(item);
          }
        } catch (err: any) {
          decryptErrors.push(redactSensitiveString(String(err?.message || "Decrypt failed")));
        }
      }

      const sortedRetries = retryTimes.sort(
        (a, b) => (parseUtcMs(a) ?? 0) - (parseUtcMs(b) ?? 0)
      );

      return {
        keys: params.includeCooling ? [...ready, ...coolingFallback] : ready,
        hasPoolRows: true,
        totalEnabledKeys: enabledRows.length,
        skippedCoolingKeys,
        skippedAuthFailedKeys,
        earliestRetryAt: sortedRetries[0] || null,
        decryptErrors,
      };
    }
  }

  // Legacy fallback: single key directly on providers row
  let encKey = params.fallbackEncryptedApiKey || null;
  let encIv = params.fallbackKeyIv || null;
  let mask = params.fallbackKeyMask || "";
  if (!encKey || !encIv) {
    const provRow = await db
      .prepare("SELECT encrypted_api_key, key_iv, key_mask FROM providers WHERE id = ?")
      .bind(params.providerId)
      .first<{ encrypted_api_key: string | null; key_iv: string | null; key_mask: string | null }>();
    encKey = provRow?.encrypted_api_key || null;
    encIv = provRow?.key_iv || null;
    mask = String(provRow?.key_mask || "");
  }

  if (!encKey || !encIv) {
    return {
      keys: [],
      hasPoolRows: false,
      totalEnabledKeys: 0,
      skippedCoolingKeys: 0,
      skippedAuthFailedKeys: 0,
      earliestRetryAt: null,
      decryptErrors,
    };
  }

  try {
    const decrypted = await decryptSecret(encKey, encIv, masterKey);
    return {
      keys: [
        {
          keyId: null,
          isPersisted: false,
          label: "کلید ۱ (اصلی)",
          keyMask: mask,
          priorityOrder: 1,
          apiKey: decrypted,
          healthStatus: "unknown",
          cooldownUntil: null,
        },
      ],
      hasPoolRows: false,
      totalEnabledKeys: 1,
      skippedCoolingKeys: 0,
      skippedAuthFailedKeys: 0,
      earliestRetryAt: null,
      decryptErrors,
    };
  } catch (err: any) {
    decryptErrors.push(redactSensitiveString(String(err?.message || "Decrypt failed")));
    return {
      keys: [],
      hasPoolRows: false,
      totalEnabledKeys: 1,
      skippedCoolingKeys: 0,
      skippedAuthFailedKeys: 0,
      earliestRetryAt: null,
      decryptErrors,
    };
  }
}

export async function recordKeySuccess(
  db: D1DatabaseLike,
  keyId: string | null | undefined,
  options?: { tested?: boolean }
): Promise<void> {
  if (!keyId || keyId === "__legacy_primary__") return;
  if (!(await hasTable(db, "provider_api_keys"))) return;

  await db
    .prepare(
      `UPDATE provider_api_keys
       SET health_status = 'healthy',
           cooldown_until = NULL,
           consecutive_failures = 0,
           success_count = success_count + 1,
           last_used_at = datetime('now'),
           last_success_at = datetime('now'),
           last_tested_at = CASE WHEN ? = 1 THEN datetime('now') ELSE last_tested_at END,
           last_error_code = NULL,
           last_error_category = NULL,
           last_error_message = NULL,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(options?.tested ? 1 : 0, keyId)
    .run()
    .catch(() => {});
}

export async function recordKeyFailure(
  db: D1DatabaseLike,
  params: {
    keyId: string | null | undefined;
    category: FailureCategory | string;
    httpStatus: number | null;
    message: string;
    retryAfterSeconds: number | null;
    tested?: boolean;
  }
): Promise<{ cooldownUntil: string | null; nextRetryAt: string | null; keyHealthStatus: KeyHealthStatus }> {
  const keyStatus = mapFailureToKeyHealthStatus(params.category);
  if (!params.keyId || params.keyId === "__legacy_primary__") {
    return { cooldownUntil: null, nextRetryAt: null, keyHealthStatus: keyStatus };
  }
  if (!(await hasTable(db, "provider_api_keys"))) {
    return { cooldownUntil: null, nextRetryAt: null, keyHealthStatus: keyStatus };
  }

  const prev = await db
    .prepare("SELECT consecutive_failures FROM provider_api_keys WHERE id = ?")
    .bind(params.keyId)
    .first<{ consecutive_failures: number }>();

  const nextConsec = (prev?.consecutive_failures || 0) + 1;
  const effectiveCategory = (params.category || "network_error") as FailureCategory;

  let cooldownUntil: string | null = null;
  if (params.category === "auth_invalid") {
    // auth_failed marks key unusable until user updates or resets it
    cooldownUntil = null;
  } else if (shouldRotateApiKeyOnError(params.category) || keyStatus === "temporarily_unavailable") {
    const cooldownSec = computeCooldownSeconds(effectiveCategory, params.retryAfterSeconds, nextConsec);
    cooldownUntil = new Date(Date.now() + cooldownSec * 1000).toISOString();
  }

  const safeMsg = redactSensitiveString(String(params.message || "")).slice(0, 350);

  await db
    .prepare(
      `UPDATE provider_api_keys
       SET health_status = ?,
           cooldown_until = ?,
           consecutive_failures = ?,
           daily_failures = daily_failures + 1,
           rate_limit_events = rate_limit_events + CASE WHEN ? = 'rate_limit' THEN 1 ELSE 0 END,
           failure_count = failure_count + 1,
           last_used_at = datetime('now'),
           last_tested_at = CASE WHEN ? = 1 THEN datetime('now') ELSE last_tested_at END,
           last_error_code = ?,
           last_error_category = ?,
           last_error_message = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(
      keyStatus,
      cooldownUntil,
      nextConsec,
      String(params.category),
      params.tested ? 1 : 0,
      params.httpStatus,
      String(params.category),
      safeMsg,
      params.keyId
    )
    .run()
    .catch(() => {});

  return {
    cooldownUntil,
    nextRetryAt: cooldownUntil,
    keyHealthStatus: keyStatus,
  };
}

export async function clearProviderKeyRelatedBlocks(
  db: D1DatabaseLike,
  providerId: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE provider_health
       SET status = CASE
             WHEN status IN ('rate_limited', 'quota_exhausted', 'credits_exhausted', 'auth_failed', 'invalid_api_key', 'cooldown')
             THEN 'unknown'
             ELSE status
           END,
           cooldown_until = NULL,
           consecutive_failures = 0,
           updated_at = datetime('now')
       WHERE provider_id = ?`
    )
    .bind(providerId)
    .run()
    .catch(() => {});

  if (await hasTable(db, "model_health")) {
    await db
      .prepare(
        `UPDATE model_health
         SET health_status = 'unknown',
             circuit_state = 'closed',
             quota_state = 'UNKNOWN',
             cooldown_until = NULL,
             reset_at = NULL,
             retry_after_seconds = NULL,
             consecutive_failures = 0,
             updated_at = datetime('now')
         WHERE provider_id = ?
           AND is_archived = 0
           AND is_deprecated = 0
           AND (
             health_status IN ('rate_limited', 'quota_exhausted', 'credits_exhausted', 'auth_failed')
             OR quota_state IN ('RATE_LIMITED', 'DAILY_QUOTA_EXHAUSTED', 'MONTHLY_QUOTA_EXHAUSTED', 'QUOTA_EXHAUSTED', 'CREDITS_EXHAUSTED')
           )`
      )
      .bind(providerId)
      .run()
      .catch(() => {});
  }
}

export async function resetProviderKeysHealth(
  db: D1DatabaseLike,
  providerId: string,
  keyId?: string
): Promise<void> {
  if (!(await hasTable(db, "provider_api_keys"))) return;

  if (keyId && keyId !== "__legacy_primary__") {
    await db
      .prepare(
        `UPDATE provider_api_keys
         SET health_status = 'unknown',
             cooldown_until = NULL,
             consecutive_failures = 0,
             last_error_code = NULL,
             last_error_category = NULL,
             last_error_message = NULL,
             updated_at = datetime('now')
         WHERE id = ? AND provider_id = ?`
      )
      .bind(keyId, providerId)
      .run();
    await clearProviderKeyRelatedBlocks(db, providerId);
    return;
  }

  await db
    .prepare(
      `UPDATE provider_api_keys
       SET health_status = 'unknown',
           cooldown_until = NULL,
           consecutive_failures = 0,
           last_error_code = NULL,
           last_error_category = NULL,
           last_error_message = NULL,
           updated_at = datetime('now')
       WHERE provider_id = ?`
    )
    .bind(providerId)
    .run();
  await clearProviderKeyRelatedBlocks(db, providerId);
}
