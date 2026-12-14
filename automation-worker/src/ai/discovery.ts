import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import { createProviderAdapter, ProviderApiError } from "../providers/adapters.ts";
import { decryptSecret, validateHttpsEndpointUrl } from "../security/crypto.ts";
import type { NormalizedModelInfo, WorkerEnv } from "../types.ts";
import { hasColumn, hasTable } from "./config.ts";
import {
  mapFailureToAuditClassification,
  mapFailureToModelHealthStatus,
  mapFailureToProviderHealthStatus,
} from "./health.ts";
import {
  recordKeyFailure,
  recordKeySuccess,
  resolveOrderedKeysForExecution,
  shouldRotateApiKeyOnError,
} from "./keyPool.ts";
import type { AdapterFactory } from "./orchestrator.ts";

export interface ProviderDiscoveryReport {
  providerId: string;
  providerName: string;
  providerSlug: string;
  ok: boolean;
  discoveredCount: number;
  addedCount: number;
  updatedCount: number;
  deprecatedCount: number;
  duplicateCount: number;
  errorCategory?: string;
  httpStatus?: number | null;
  errorMessage?: string;
  models: NormalizedModelInfo[];
}

export function normalizeCanonicalModelKey(providerId: string, modelId: string): string {
  const clean = modelId
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/-latest$/, "")
    .replace(/-\d{3}$/, "")
    .trim();
  return `${providerId}::${clean}`;
}

export async function discoverProviderModels(
  env: WorkerEnv,
  providerId: string,
  options?: { adapterFactory?: AdapterFactory }
): Promise<ProviderDiscoveryReport> {
  const db = env.DB;
  const p = await db.prepare("SELECT * FROM providers WHERE id = ?").bind(providerId).first<Record<string, any>>();
  if (!p) {
    throw new Error(`Provider ${providerId} not found`);
  }

  const factory = options?.adapterFactory || createProviderAdapter;
  const hasMh = await hasTable(db, "model_health");
  const hasModalityCols = await hasColumn(db, "provider_models", "supports_text_output");

  const urlCheck = validateHttpsEndpointUrl(String(p.base_url || ""));
  if (!urlCheck.ok) {
    if (hasMh) {
      await db
        .prepare(
          `UPDATE model_health
           SET audit_classification = 'INVALID_CONFIGURATION', health_status = 'invalid_config',
               last_error_message = ?, updated_at = datetime('now')
           WHERE provider_id = ? AND is_archived = 0`
        )
        .bind(urlCheck.error, providerId)
        .run();
    }
    return {
      providerId,
      providerName: p.name,
      providerSlug: p.slug,
      ok: false,
      discoveredCount: 0,
      addedCount: 0,
      updatedCount: 0,
      deprecatedCount: 0,
      duplicateCount: 0,
      errorCategory: "invalid_request",
      httpStatus: null,
      errorMessage: urlCheck.error,
      models: [],
    };
  }

  const resolvedKeys = await resolveOrderedKeysForExecution(db, env, {
    providerId,
    protocol: p.protocol,
    fallbackEncryptedApiKey: p.encrypted_api_key,
    fallbackKeyIv: p.key_iv,
    fallbackKeyMask: p.key_mask,
    includeCooling: false,
  });

  if (resolvedKeys.keys.length === 0) {
    return {
      providerId,
      providerName: p.name,
      providerSlug: p.slug,
      ok: false,
      discoveredCount: 0,
      addedCount: 0,
      updatedCount: 0,
      deprecatedCount: 0,
      duplicateCount: 0,
      errorCategory: "auth_invalid",
      httpStatus: resolvedKeys.decryptErrors.length > 0 ? null : 401,
      errorMessage:
        resolvedKeys.decryptErrors.length > 0
          ? `خطا در رمزگشایی کلید API: ${resolvedKeys.decryptErrors[0]}`
          : resolvedKeys.totalEnabledKeys === 0
            ? "کلید API ثبت نشده است"
            : "هیچ کلید API آماده‌ای برای کشف مدل در دسترس نیست",
      models: [],
    };
  }

  let discovered: NormalizedModelInfo[] = [];
  let lastClassifiedError: any = null;
  let succeededKeyId: string | null = null;

  for (let idx = 0; idx < resolvedKeys.keys.length; idx++) {
    const k = resolvedKeys.keys[idx];
    const adapter = factory({
      id: p.id,
      slug: p.slug,
      name: p.name,
      protocol: p.protocol,
      baseUrl: p.base_url,
      apiKey: k.apiKey,
      billingTier: p.billing_tier,
      workersAiBinding: env.AI,
    });
    try {
      discovered = adapter.discoverModels ? await adapter.discoverModels() : await adapter.listModels();
      succeededKeyId = k.keyId;
      lastClassifiedError = null;
      await recordKeySuccess(db, k.keyId);
      break;
    } catch (err: any) {
      const classified =
        err instanceof ProviderApiError ? err.classified : adapter.classifyError(null, String(err?.message || "Discovery failed"));
      lastClassifiedError = classified;
      if (k.keyId && shouldRotateApiKeyOnError(classified.category)) {
        await recordKeyFailure(db, {
          keyId: k.keyId,
          category: classified.category,
          httpStatus: classified.httpStatus,
          message: classified.message,
          retryAfterSeconds: classified.retryAfterSeconds,
        });
        if (idx + 1 < resolvedKeys.keys.length) {
          continue;
        }
      }
      break;
    }
  }

  try {
    if (lastClassifiedError) {
      throw new ProviderApiError(lastClassifiedError);
    }

    const existingRows = await db
      .prepare("SELECT id, model_id, is_enabled FROM provider_models WHERE provider_id = ?")
      .bind(providerId)
      .all<{ id: string; model_id: string; is_enabled: number }>();

    const existingSet = new Set(existingRows.results.map((r) => r.model_id));
    const discoveredSet = new Set(discovered.map((m) => m.modelId));

    let addedCount = 0;
    let updatedCount = 0;
    let deprecatedCount = 0;
    let duplicateCount = 0;

    // Track canonical keys within this provider to spot alias duplicates while keeping primary
    const seenCanonical = new Map<string, string>();
    // Sort shorter/cleaner names first so canonical base becomes primary
    const sortedForDedup = [...discovered].sort((a, b) => a.modelId.length - b.modelId.length);
    const duplicateTargets = new Map<string, string>();
    for (const m of sortedForDedup) {
      const cKey = normalizeCanonicalModelKey(providerId, m.modelId);
      const primary = seenCanonical.get(cKey);
      if (primary && primary !== m.modelId) {
        duplicateTargets.set(m.modelId, primary);
        duplicateCount++;
      } else {
        seenCanonical.set(cKey, m.modelId);
      }
    }

    for (const m of discovered) {
      const existed = existingSet.has(m.modelId);
      if (existed) updatedCount++;
      else addedCount++;

      // IMPORTANT: Preserve manual is_enabled override on existing models!
      if (hasModalityCols) {
        await db
          .prepare(
            `INSERT INTO provider_models (
               id, provider_id, model_id, display_name, context_window, max_output_tokens,
               input_modalities_json, output_modalities_json, supports_json, supports_tools,
               supports_reasoning, supports_vision, supports_embeddings, supports_text_output,
               supports_audio_output, supports_image_output, model_purpose, is_free_tier,
               pricing_summary, is_enabled, health_status, discovered_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'unknown', datetime('now'))
             ON CONFLICT(provider_id, model_id) DO UPDATE SET
               display_name = excluded.display_name,
               context_window = COALESCE(excluded.context_window, provider_models.context_window),
               max_output_tokens = COALESCE(excluded.max_output_tokens, provider_models.max_output_tokens),
               input_modalities_json = excluded.input_modalities_json,
               output_modalities_json = excluded.output_modalities_json,
               supports_json = COALESCE(excluded.supports_json, provider_models.supports_json),
               supports_tools = COALESCE(excluded.supports_tools, provider_models.supports_tools),
               supports_reasoning = COALESCE(excluded.supports_reasoning, provider_models.supports_reasoning),
               supports_vision = COALESCE(excluded.supports_vision, provider_models.supports_vision),
               supports_embeddings = COALESCE(excluded.supports_embeddings, provider_models.supports_embeddings),
               supports_text_output = COALESCE(excluded.supports_text_output, provider_models.supports_text_output),
               supports_audio_output = COALESCE(excluded.supports_audio_output, provider_models.supports_audio_output),
               supports_image_output = COALESCE(excluded.supports_image_output, provider_models.supports_image_output),
               model_purpose = COALESCE(excluded.model_purpose, provider_models.model_purpose),
               is_free_tier = COALESCE(excluded.is_free_tier, provider_models.is_free_tier),
               pricing_summary = excluded.pricing_summary,
               discovered_at = datetime('now')`
          )
          .bind(
            `pm-${providerId}-${m.modelId}`,
            providerId,
            m.modelId,
            m.displayName,
            m.contextWindow,
            m.maxOutputTokens,
            JSON.stringify(m.inputModalities),
            JSON.stringify(m.outputModalities),
            m.supportsJson === null ? null : m.supportsJson ? 1 : 0,
            m.supportsTools === null ? null : m.supportsTools ? 1 : 0,
            m.supportsReasoning === null ? null : m.supportsReasoning ? 1 : 0,
            m.supportsVision === null ? null : m.supportsVision ? 1 : 0,
            m.supportsEmbeddings === null ? null : m.supportsEmbeddings ? 1 : 0,
            m.supportsTextOutput === false ? 0 : 1,
            m.supportsAudioOutput ? 1 : 0,
            m.supportsImageOutput ? 1 : 0,
            m.modelPurpose || "general_text",
            m.isFreeTier === null ? null : m.isFreeTier ? 1 : 0,
            m.pricingSummary
          )
          .run();
      } else {
        await db
          .prepare(
            `INSERT INTO provider_models (
               id, provider_id, model_id, display_name, context_window, max_output_tokens,
               input_modalities_json, output_modalities_json, supports_json, supports_tools,
               supports_reasoning, supports_vision, supports_embeddings, is_free_tier,
               pricing_summary, is_enabled, health_status, discovered_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'unknown', datetime('now'))
             ON CONFLICT(provider_id, model_id) DO UPDATE SET
               display_name = excluded.display_name,
               context_window = COALESCE(excluded.context_window, provider_models.context_window),
               max_output_tokens = COALESCE(excluded.max_output_tokens, provider_models.max_output_tokens),
               input_modalities_json = excluded.input_modalities_json,
               output_modalities_json = excluded.output_modalities_json,
               supports_json = COALESCE(excluded.supports_json, provider_models.supports_json),
               supports_tools = COALESCE(excluded.supports_tools, provider_models.supports_tools),
               supports_reasoning = COALESCE(excluded.supports_reasoning, provider_models.supports_reasoning),
               supports_vision = COALESCE(excluded.supports_vision, provider_models.supports_vision),
               supports_embeddings = COALESCE(excluded.supports_embeddings, provider_models.supports_embeddings),
               is_free_tier = COALESCE(excluded.is_free_tier, provider_models.is_free_tier),
               pricing_summary = excluded.pricing_summary,
               discovered_at = datetime('now')`
          )
          .bind(
            `pm-${providerId}-${m.modelId}`,
            providerId,
            m.modelId,
            m.displayName,
            m.contextWindow,
            m.maxOutputTokens,
            JSON.stringify(m.inputModalities),
            JSON.stringify(m.outputModalities),
            m.supportsJson === null ? null : m.supportsJson ? 1 : 0,
            m.supportsTools === null ? null : m.supportsTools ? 1 : 0,
            m.supportsReasoning === null ? null : m.supportsReasoning ? 1 : 0,
            m.supportsVision === null ? null : m.supportsVision ? 1 : 0,
            m.supportsEmbeddings === null ? null : m.supportsEmbeddings ? 1 : 0,
            m.isFreeTier === null ? null : m.isFreeTier ? 1 : 0,
            m.pricingSummary
          )
          .run();
      }

      if (hasMh) {
        const dupPrimary = duplicateTargets.get(m.modelId) || null;
        await db
          .prepare(
            `INSERT INTO model_health (
               provider_id, model_id, audit_classification, health_status, is_deprecated, duplicate_of, updated_at
             ) VALUES (?, ?, ?, 'unknown', 0, ?, datetime('now'))
             ON CONFLICT(provider_id, model_id) DO UPDATE SET
               is_deprecated = CASE
                 WHEN model_health.last_error_category IN ('model_deprecated', 'model_unavailable')
                   OR model_health.audit_classification = 'MODEL_NOT_FOUND'
                 THEN model_health.is_deprecated
                 ELSE 0
               END,
               duplicate_of = excluded.duplicate_of,
               audit_classification = CASE
                 WHEN model_health.last_error_category IN ('model_deprecated', 'model_unavailable')
                   OR model_health.audit_classification = 'MODEL_NOT_FOUND'
                 THEN model_health.audit_classification
                 WHEN excluded.duplicate_of IS NOT NULL THEN 'MODEL_DUPLICATE'
                 WHEN model_health.audit_classification = 'MODEL_DEPRECATED' THEN 'UNKNOWN'
                 ELSE model_health.audit_classification
               END,
               updated_at = datetime('now')`
          )
          .bind(providerId, m.modelId, dupPrimary ? "MODEL_DUPLICATE" : "UNKNOWN", dupPrimary)
          .run();
      }
    }

    // Mark previously registered models missing from live catalog as deprecated (never delete history!)
    if (discovered.length > 0) {
      for (const old of existingRows.results) {
        if (!discoveredSet.has(old.model_id)) {
          deprecatedCount++;
          await db
            .prepare("UPDATE provider_models SET is_enabled = 0, health_status = 'deprecated' WHERE provider_id = ? AND model_id = ?")
            .bind(providerId, old.model_id)
            .run()
            .catch(() => {});
          if (hasMh) {
            await db
              .prepare(
                `INSERT INTO model_health (
                   provider_id, model_id, audit_classification, health_status, is_deprecated, recommended_action, updated_at
                 ) VALUES (?, ?, 'MODEL_DEPRECATED', 'deprecated', 1, 'disable', datetime('now'))
                 ON CONFLICT(provider_id, model_id) DO UPDATE SET
                   audit_classification = 'MODEL_DEPRECATED',
                   health_status = 'deprecated',
                   is_deprecated = 1,
                   recommended_action = 'disable',
                   updated_at = datetime('now')`
              )
              .bind(providerId, old.model_id)
              .run();
          }
        }
      }
    }

    await db.prepare("UPDATE providers SET last_synced_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").bind(providerId).run();

    // Never mark a provider 'healthy' solely because models were listed; only clear stale missing/auth block to 'unknown' pending live inference
    await db
      .prepare(
        `UPDATE provider_health
         SET status = 'unknown', cooldown_until = NULL, last_error_code = NULL, last_error_message = NULL, updated_at = datetime('now')
         WHERE provider_id = ? AND status IN ('configuration_missing', 'invalid_api_key')`
      )
      .bind(providerId)
      .run();

    await recordActivityLog(db, {
      severity: "INFO",
      category: "ai_provider",
      action: "models_discovered",
      description: `کشف مدل‌ها برای ${p.name} تکمیل شد: ${discovered.length} مدل (${addedCount} جدید، ${deprecatedCount} منسوخ، ${duplicateCount} تکراری).`,
      status: "success",
      providerId,
    }).catch(() => {});

    return {
      providerId,
      providerName: p.name,
      providerSlug: p.slug,
      ok: true,
      discoveredCount: discovered.length,
      addedCount,
      updatedCount,
      deprecatedCount,
      duplicateCount,
      models: discovered,
    };
  } catch (err: any) {
    const fallbackAdapter = factory({
      id: p.id,
      slug: p.slug,
      name: p.name,
      protocol: p.protocol,
      baseUrl: p.base_url,
      apiKey: resolvedKeys.keys[0]?.apiKey || "",
      billingTier: p.billing_tier,
      workersAiBinding: env.AI,
    });
    const classified =
      err instanceof ProviderApiError ? err.classified : fallbackAdapter.classifyError(null, String(err?.message || "Discovery failed"));
    void succeededKeyId;

    const provStatus = mapFailureToProviderHealthStatus(classified.category);

    await db
      .prepare(
        `INSERT INTO provider_health (provider_id, status, cooldown_until, last_error_code, last_error_message, last_checked_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, datetime('now'), datetime('now'))
         ON CONFLICT(provider_id) DO UPDATE SET
           status = excluded.status,
           cooldown_until = CASE WHEN excluded.status = 'configuration_missing' THEN NULL ELSE provider_health.cooldown_until END,
           last_error_code = excluded.last_error_code,
           last_error_message = excluded.last_error_message,
           last_checked_at = datetime('now'),
           updated_at = datetime('now')`
      )
      .bind(providerId, provStatus, classified.httpStatus, redactSensitiveString(classified.message).slice(0, 350))
      .run();

    if (hasMh) {
      await db
        .prepare(
          `UPDATE model_health
           SET audit_classification = ?, health_status = ?, cooldown_until = CASE WHEN ? = 'configuration_missing' THEN NULL ELSE cooldown_until END,
               last_error_code = ?, last_error_category = ?, last_error_message = ?, updated_at = datetime('now')
           WHERE provider_id = ? AND is_archived = 0`
        )
        .bind(
          mapFailureToAuditClassification(classified.category),
          mapFailureToModelHealthStatus(classified.category),
          classified.category,
          classified.httpStatus,
          classified.category,
          redactSensitiveString(classified.message).slice(0, 350),
          providerId
        )
        .run();
    }

    return {
      providerId,
      providerName: p.name,
      providerSlug: p.slug,
      ok: false,
      discoveredCount: 0,
      addedCount: 0,
      updatedCount: 0,
      deprecatedCount: 0,
      duplicateCount: 0,
      errorCategory: classified.category,
      httpStatus: classified.httpStatus,
      errorMessage: redactSensitiveString(classified.message),
      models: [],
    };
  }
}

export async function discoverAllProviders(
  env: WorkerEnv,
  options?: { includeDisabled?: boolean; adapterFactory?: AdapterFactory }
): Promise<{
  totalProviders: number;
  succeededProviders: number;
  totalModelsDiscovered: number;
  reports: ProviderDiscoveryReport[];
}> {
  const rows = await env.DB
    .prepare(options?.includeDisabled ? "SELECT id FROM providers ORDER BY created_at DESC" : "SELECT id FROM providers WHERE is_enabled = 1 ORDER BY created_at DESC")
    .all<{ id: string }>();

  const reports: ProviderDiscoveryReport[] = [];
  for (const row of rows.results) {
    try {
      reports.push(await discoverProviderModels(env, row.id, { adapterFactory: options?.adapterFactory }));
    } catch (err: any) {
      reports.push({
        providerId: row.id,
        providerName: row.id,
        providerSlug: "unknown",
        ok: false,
        discoveredCount: 0,
        addedCount: 0,
        updatedCount: 0,
        deprecatedCount: 0,
        duplicateCount: 0,
        errorCategory: "unknown",
        errorMessage: redactSensitiveString(String(err?.message || "Discovery error")),
        models: [],
      });
    }
  }

  return {
    totalProviders: reports.length,
    succeededProviders: reports.filter((r) => r.ok).length,
    totalModelsDiscovered: reports.reduce((acc, r) => acc + r.discoveredCount, 0),
    reports,
  };
}
