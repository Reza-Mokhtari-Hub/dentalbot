import { redactSensitiveString } from "../logging/logger.ts";
import { createProviderAdapter, ProviderApiError } from "../providers/adapters.ts";
import { decryptSecret } from "../security/crypto.ts";
import type { CanonicalTaskType, FailureCategory, TestStatus, WorkerEnv } from "../types.ts";
import { getAiOrchestrationConfig, hasTable } from "./config.ts";
import { discoverProviderModels } from "./discovery.ts";
import {
  mapFailureToProviderHealthStatus,
  parseDbUtc,
  recordModelFailure,
  recordModelSuccess,
} from "./health.ts";
import { computePersianCharacterRatio, type AdapterFactory } from "./orchestrator.ts";
import { evaluateStoredTaskPlansHealth } from "./planHealth.ts";
import { getLevel3TestTasks, getTaskSpecification } from "./tasks.ts";

export interface ModelHealthTestReport {
  id: string;
  level: 2;
  providerId: string;
  providerName: string;
  modelId: string;
  status: TestStatus;
  httpStatus: number | null;
  durationMs: number;
  errorCategory: string | null;
  failureReason: string | null;
  healthScore: number;
  recommendedAction: string;
  fromCache?: boolean;
  sampleOutput?: string;
}

export interface TaskCompatibilityTestReport {
  id: string;
  level: 3;
  providerId: string;
  modelId: string;
  taskKey: CanonicalTaskType;
  status: TestStatus;
  httpStatus: number | null;
  durationMs: number;
  errorCategory: string | null;
  failureReason: string | null;
  compatibilityScore: number;
  qualityScore: number;
  recommendedAction: string;
}

export interface ProviderConnectivityTestReport {
  id: string;
  level: 1;
  providerId: string;
  providerName: string;
  status: TestStatus;
  credentialsValid: boolean;
  discoveredModelsCount: number;
  sampleModelTested: string | null;
  httpStatus: number | null;
  durationMs: number;
  errorCategory: string | null;
  failureReason: string | null;
  recommendedAction: string;
}

function mapFailureToTestStatus(category: FailureCategory | string): TestStatus {
  if (category === "configuration_missing") return "CONFIGURATION_MISSING";
  if (category === "rate_limit") return "RATE_LIMITED";
  if (category === "daily_quota" || category === "monthly_quota" || category === "quota_exhausted" || category === "credits_exhausted") {
    return "QUOTA_EXHAUSTED";
  }
  if (category === "unsupported_parameter" || category === "model_deprecated") {
    return "UNSUPPORTED";
  }
  return "FAILED";
}

function recommendActionForCategory(category?: string | null): string {
  switch (category) {
    case "configuration_missing":
      return "Cloudflare Workers AI در محیط اجرایی پیکربندی نشده است؛ سایر ارائه‌دهندگان به‌طور عادی کار می‌کنند";
    case "auth_invalid":
      return "کلید API ارائه‌دهنده را بررسی یا جایگزین کنید";
    case "credits_exhausted":
      return "اعتبار مالی حساب را شارژ کنید یا از مدل رایگان استفاده کنید";
    case "rate_limit":
      return "تست یا اجرا پس از پایان محدودیت نرخ (Rate Limit) به‌طور خودکار انجام می‌شود";
    case "daily_quota":
    case "monthly_quota":
    case "quota_exhausted":
      return "سهمیه تمام شده؛ تا زمان Reset خودکار از مدل جایگزین استفاده می‌شود";
    case "model_unavailable":
    case "model_deprecated":
      return "این مدل در دسترس نیست؛ توسط پاکسازی امن غیرفعال می‌شود";
    case "unsupported_parameter":
      return "پارامترهای درخواست با این مدل سازگار نیست (UNSUPPORTED)";
    case "malformed_json":
    case "invalid_response":
      return "خروجی ساختاریافته ناقص بود؛ برای کارهای سبک‌تر مناسب‌تر است";
    default:
      return "وضعیت سلامت بررسی شد";
  }
}

async function resolveAdapterForProvider(
  env: WorkerEnv,
  providerId: string,
  adapterFactory?: AdapterFactory
) {
  const p = await env.DB.prepare("SELECT * FROM providers WHERE id = ?").bind(providerId).first<Record<string, any>>();
  if (!p) throw new Error(`Provider ${providerId} not found`);

  let apiKey = "";
  if (p.protocol === "cloudflare_ai") {
    if (p.encrypted_api_key && p.key_iv) {
      try {
        apiKey = await decryptSecret(p.encrypted_api_key, p.key_iv, env.ENCRYPTION_MASTER_KEY || "");
      } catch {
        apiKey = "";
      }
    }
    if (!apiKey && env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) {
      apiKey = `${env.CLOUDFLARE_ACCOUNT_ID.trim()}:${env.CLOUDFLARE_API_TOKEN.trim()}`;
    }
  } else {
    if (!p.encrypted_api_key || !p.key_iv) {
      throw new ProviderApiError({
        category: "auth_invalid",
        httpStatus: 401,
        retryable: false,
        skipModelImmediately: true,
        retryAfterSeconds: null,
        message: "API key is missing",
      });
    }
    apiKey = await decryptSecret(p.encrypted_api_key, p.key_iv, env.ENCRYPTION_MASTER_KEY || "");
  }

  const factory = adapterFactory || createProviderAdapter;
  const adapter = factory({
    id: p.id,
    slug: p.slug,
    name: p.name,
    protocol: p.protocol,
    baseUrl: p.base_url,
    apiKey,
    billingTier: p.billing_tier,
    workersAiBinding: env.AI,
  });

  return { provider: p, adapter };
}

async function persistTestRun(
  env: WorkerEnv,
  row: {
    id: string;
    batchId?: string;
    level: 1 | 2 | 3;
    providerId: string;
    modelId?: string | null;
    taskKey?: string | null;
    status: TestStatus;
    httpStatus: number | null;
    durationMs: number;
    errorCategory: string | null;
    failureReason: string | null;
    compatibilityScore?: number | null;
    healthScore?: number | null;
    recommendedAction: string;
    details?: Record<string, unknown>;
  }
) {
  if (!(await hasTable(env.DB, "model_test_runs"))) return;
  try {
    await env.DB
      .prepare(
        `INSERT INTO model_test_runs (
           id, batch_id, level, provider_id, model_id, task_key, status,
           http_status, duration_ms, error_category, failure_reason,
           compatibility_score, health_score, recommended_action, details_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        row.id,
        row.batchId || null,
        row.level,
        row.providerId,
        row.modelId || null,
        row.taskKey || null,
        row.status,
        row.httpStatus,
        row.durationMs,
        row.errorCategory,
        row.failureReason ? redactSensitiveString(row.failureReason).slice(0, 400) : null,
        row.compatibilityScore ?? null,
        row.healthScore ?? null,
        row.recommendedAction,
        JSON.stringify(row.details || {})
      )
      .run();
  } catch {
    // ignore test history error on legacy schema
  }
}

/**
 * LEVEL 1: Provider Connectivity & Credential Verification
 */
export async function runProviderConnectivityTest(
  env: WorkerEnv,
  providerId: string,
  options?: { batchId?: string; adapterFactory?: AdapterFactory }
): Promise<ProviderConnectivityTestReport> {
  const start = Date.now();
  const id = `test-l1-${crypto.randomUUID().slice(0, 10)}`;

  try {
    const { provider, adapter } = await resolveAdapterForProvider(env, providerId, options?.adapterFactory);
    const credRes = adapter.validateCredentials
      ? await adapter.validateCredentials()
      : await adapter.testConnection().then((r) => ({
          valid: r.ok,
          httpStatus: r.ok ? 200 : 500,
          message: r.message,
          latencyMs: r.latencyMs,
          category: undefined,
        }));

    if (!credRes.valid) {
      const cat = credRes.category || "auth_invalid";
      const status = mapFailureToTestStatus(cat);
      const provHealth = mapFailureToProviderHealthStatus(cat);
      await env.DB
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
        .bind(providerId, provHealth, credRes.httpStatus, redactSensitiveString(credRes.message).slice(0, 350))
        .run();

      const report: ProviderConnectivityTestReport = {
        id,
        level: 1,
        providerId,
        providerName: provider.name,
        status,
        credentialsValid: false,
        discoveredModelsCount: 0,
        sampleModelTested: null,
        httpStatus: credRes.httpStatus,
        durationMs: Date.now() - start,
        errorCategory: cat,
        failureReason: redactSensitiveString(credRes.message),
        recommendedAction: recommendActionForCategory(cat),
      };
      await persistTestRun(env, {
        ...report,
        batchId: options?.batchId,
      });
      return report;
    }

    const disc = await discoverProviderModels(env, providerId, { adapterFactory: options?.adapterFactory });
    const sampleModel =
      disc.models.find((m) => m.supportsTextOutput !== false && !m.supportsEmbeddings && m.isFreeTier !== false)?.modelId ||
      disc.models.find((m) => m.supportsTextOutput !== false && !m.supportsEmbeddings)?.modelId ||
      disc.models.find((m) => !m.supportsEmbeddings)?.modelId ||
      null;

    let sampleOk = true;
    let sampleErrCat: string | null = null;
    let sampleErrMsg: string | null = null;
    let sampleHttp: number | null = 200;

    if (sampleModel) {
      try {
        const res = await adapter.generateText(sampleModel, {
          systemPrompt: "Respond briefly.",
          userPrompt: "Reply OK.",
          maxOutputTokens: 12,
          timeoutMs: 15000,
        });
        sampleOk = Boolean(res.text);
      } catch (err: any) {
        sampleOk = false;
        const cl = err instanceof ProviderApiError ? err.classified : adapter.classifyError(null, String(err?.message || ""));
        sampleErrCat = cl.category;
        sampleErrMsg = redactSensitiveString(cl.message);
        sampleHttp = cl.httpStatus;
      }
    }

    const status: TestStatus = sampleOk
      ? "PASSED"
      : sampleErrCat
        ? mapFailureToTestStatus(sampleErrCat)
        : "PARTIALLY_PASSED";

    const report: ProviderConnectivityTestReport = {
      id,
      level: 1,
      providerId,
      providerName: provider.name,
      status,
      credentialsValid: true,
      discoveredModelsCount: disc.discoveredCount,
      sampleModelTested: sampleModel,
      httpStatus: sampleHttp,
      durationMs: Date.now() - start,
      errorCategory: sampleErrCat,
      failureReason: sampleErrMsg,
      recommendedAction: sampleOk ? "اتصال ارائه‌دهنده و کشف مدل‌ها تایید شد" : recommendActionForCategory(sampleErrCat),
    };

    await env.DB
      .prepare("UPDATE providers SET last_tested_at = datetime('now') WHERE id = ?")
      .bind(providerId)
      .run();

    await persistTestRun(env, {
      ...report,
      batchId: options?.batchId,
      modelId: sampleModel,
    });
    return report;
  } catch (err: any) {
    const msg = redactSensitiveString(String(err?.message || "Provider connectivity test failed"));
    const report: ProviderConnectivityTestReport = {
      id,
      level: 1,
      providerId,
      providerName: providerId,
      status: "FAILED",
      credentialsValid: false,
      discoveredModelsCount: 0,
      sampleModelTested: null,
      httpStatus: null,
      durationMs: Date.now() - start,
      errorCategory: "unknown",
      failureReason: msg,
      recommendedAction: "پیکربندی ارائه‌دهنده و کلید API را بررسی کنید",
    };
    await persistTestRun(env, { ...report, batchId: options?.batchId });
    return report;
  }
}

/**
 * LEVEL 2: Individual Model Live Health Check (with optional TTL cache)
 */
export async function runModelHealthTest(
  env: WorkerEnv,
  providerId: string,
  modelId: string,
  options?: {
    forceFresh?: boolean;
    batchId?: string;
    adapterFactory?: AdapterFactory;
  }
): Promise<ModelHealthTestReport> {
  const start = Date.now();
  const id = `test-l2-${crypto.randomUUID().slice(0, 10)}`;
  const config = await getAiOrchestrationConfig(env.DB);
  const hasMh = await hasTable(env.DB, "model_health");

  if (!options?.forceFresh && hasMh) {
    const cached = await env.DB
      .prepare(
        `SELECT mh.*, p.name as providerName
         FROM model_health mh
         JOIN providers p ON p.id = mh.provider_id
         WHERE mh.provider_id = ? AND mh.model_id = ?`
      )
      .bind(providerId, modelId)
      .first<Record<string, any>>();

    if (cached?.last_tested_at) {
      const testedMs = parseDbUtc(String(cached.last_tested_at));
      const cacheTtlMs = config.maintenance.testResultCacheMinutes * 60_000;
      if (testedMs !== null && Date.now() - testedMs < cacheTtlMs) {
        const cachedStatus: TestStatus =
          cached.health_status === "healthy"
            ? "PASSED"
            : cached.health_status === "rate_limited"
              ? "RATE_LIMITED"
              : cached.health_status === "quota_exhausted"
                ? "QUOTA_EXHAUSTED"
                : cached.health_status === "unavailable" || cached.health_status === "deprecated"
                  ? "FAILED"
                  : "SKIPPED";
        if (cachedStatus !== "SKIPPED") {
          return {
            id,
            level: 2,
            providerId,
            providerName: String(cached.providerName || providerId),
            modelId,
            status: cachedStatus,
            httpStatus: cached.last_error_code ?? (cachedStatus === "PASSED" ? 200 : null),
            durationMs: Number(cached.avg_latency_ms || 0),
            errorCategory: cached.last_error_category || null,
            failureReason: cached.last_error_message || null,
            healthScore: Number(cached.health_score || 50),
            recommendedAction: cached.recommended_action || "نتیجه کش معتبر است",
            fromCache: true,
          };
        }
      }
    }
  }

  let providerName = providerId;
  try {
    const { provider, adapter } = await resolveAdapterForProvider(env, providerId, options?.adapterFactory);
    providerName = String(provider.name);

    const out = await adapter.generateText(modelId, {
      systemPrompt: "Respond with OK only.",
      userPrompt: "OK",
      maxOutputTokens: 12,
      timeoutMs: 15000,
    });

    await recordModelSuccess({
      db: env.DB,
      providerId,
      modelId,
      response: out,
    });
    await evaluateStoredTaskPlansHealth(env.DB).catch(() => {});

    const report: ModelHealthTestReport = {
      id,
      level: 2,
      providerId,
      providerName,
      modelId,
      status: "PASSED",
      httpStatus: 200,
      durationMs: out.latencyMs || Date.now() - start,
      errorCategory: null,
      failureReason: null,
      healthScore: 95,
      recommendedAction: "مدل سالم و آماده استفاده است",
      sampleOutput: out.text.slice(0, 80),
    };
    await persistTestRun(env, { ...report, batchId: options?.batchId });
    return report;
  } catch (err: any) {
    const classified =
      err instanceof ProviderApiError
        ? err.classified
        : {
            category: "unknown" as FailureCategory,
            httpStatus: null,
            retryable: false,
            skipModelImmediately: true,
            retryAfterSeconds: null,
            message: String(err?.message || "Model test failed"),
          };

    await recordModelFailure({
      db: env.DB,
      providerId,
      modelId,
      category: classified.category,
      httpStatus: classified.httpStatus,
      message: classified.message,
      retryAfterSeconds: classified.retryAfterSeconds,
    });
    await evaluateStoredTaskPlansHealth(env.DB).catch(() => {});

    const status = mapFailureToTestStatus(classified.category);
    const rec = recommendActionForCategory(classified.category);
    const report: ModelHealthTestReport = {
      id,
      level: 2,
      providerId,
      providerName,
      modelId,
      status,
      httpStatus: classified.httpStatus,
      durationMs: Date.now() - start,
      errorCategory: classified.category,
      failureReason: redactSensitiveString(classified.message),
      healthScore: status === "RATE_LIMITED" ? 35 : 0,
      recommendedAction: rec,
    };
    await persistTestRun(env, { ...report, batchId: options?.batchId });
    return report;
  }
}

/**
 * LEVEL 3: Task Compatibility Suite across the 14 Dentalfy tasks
 */
export async function runModelTaskCompatibilitySuite(
  env: WorkerEnv,
  providerId: string,
  modelId: string,
  options?: {
    taskKeys?: string[];
    batchId?: string;
    adapterFactory?: AdapterFactory;
  }
): Promise<{
  providerId: string;
  modelId: string;
  results: TaskCompatibilityTestReport[];
  passedCount: number;
  failedCount: number;
  unsupportedCount: number;
}> {
  const specs =
    options?.taskKeys && options.taskKeys.length > 0
      ? options.taskKeys.map((k) => getTaskSpecification(k))
      : getLevel3TestTasks();

  const { adapter } = await resolveAdapterForProvider(env, providerId, options?.adapterFactory);
  const hasCompat = await hasTable(env.DB, "model_task_compatibility");

  const results: TaskCompatibilityTestReport[] = [];
  let stopEarlyOnQuotaOrAuth = false;
  let stopCategory: FailureCategory | null = null;

  for (const spec of specs) {
    const id = `test-l3-${crypto.randomUUID().slice(0, 10)}`;
    if (stopEarlyOnQuotaOrAuth) {
      const skipStatus: TestStatus =
        stopCategory === "rate_limit"
          ? "RATE_LIMITED"
          : stopCategory === "daily_quota" || stopCategory === "monthly_quota" || stopCategory === "quota_exhausted" || stopCategory === "credits_exhausted"
            ? "QUOTA_EXHAUSTED"
            : "SKIPPED";
      const report: TaskCompatibilityTestReport = {
        id,
        level: 3,
        providerId,
        modelId,
        taskKey: spec.canonicalKey,
        status: skipStatus,
        httpStatus: null,
        durationMs: 0,
        errorCategory: stopCategory,
        failureReason: `متوقف شد تا از هدررفت سهمیه جلوگیری شود (${stopCategory})`,
        compatibilityScore: 0,
        qualityScore: 0,
        recommendedAction: recommendActionForCategory(stopCategory),
      };
      results.push(report);
      continue;
    }

    const start = Date.now();
    try {
      const out = await adapter.generateStructuredOutput<Record<string, unknown>>(modelId, {
        systemPrompt: spec.testPrompt.systemPrompt,
        userPrompt: spec.testPrompt.userPrompt,
        maxOutputTokens: Math.min(350, spec.maxOutputTokens),
        timeoutMs: 25000,
      });

      const data = out.data || {};
      const expected = spec.testPrompt.expectedJsonKeys || [];
      const missingKeys = expected.filter((k) => !(k in data) || data[k] === undefined || data[k] === null);
      const serialized = JSON.stringify(data);
      const persianOk = !spec.testPrompt.requirePersianOutput || computePersianCharacterRatio(serialized) >= 0.08;

      let status: TestStatus = "PASSED";
      let compatScore = 95;
      let qualityScore = 90;
      let failureReason: string | null = null;

      if (missingKeys.length > 0 && missingKeys.length < expected.length) {
        status = "PARTIALLY_PASSED";
        compatScore = 65;
        qualityScore = 65;
        failureReason = `برخی کلیدهای JSON خروجی ناقص بود: ${missingKeys.join(", ")}`;
      } else if (missingKeys.length >= expected.length && expected.length > 0) {
        status = "UNSUPPORTED";
        compatScore = 20;
        qualityScore = 30;
        failureReason = `مدل ساختار JSON مورد نیاز (${expected.join(", ")}) را تولید نکرد`;
      } else if (!persianOk) {
        status = "PARTIALLY_PASSED";
        compatScore = 70;
        qualityScore = 60;
        failureReason = "خروجی فاقد متن فارسی استاندارد بود";
      }

      const rec =
        status === "PASSED"
          ? "سازگار کامل با این وظیفه"
          : status === "PARTIALLY_PASSED"
            ? "سازگاری نسبی؛ به‌عنوان گزینه پشتیبان قابل استفاده است"
            : "ناسازگار با ساختار خروجی این وظیفه";

      if (hasCompat) {
        await env.DB
          .prepare(
            `INSERT INTO model_task_compatibility (
               id, provider_id, model_id, task_key, compatibility_status,
               compatibility_score, quality_score, last_tested_at, last_duration_ms,
               last_error_code, last_error_message, recommended_action, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, 200, ?, ?, datetime('now'))
             ON CONFLICT(provider_id, model_id, task_key) DO UPDATE SET
               compatibility_status = excluded.compatibility_status,
               compatibility_score = excluded.compatibility_score,
               quality_score = excluded.quality_score,
               last_tested_at = datetime('now'),
               last_duration_ms = excluded.last_duration_ms,
               last_error_code = excluded.last_error_code,
               last_error_message = excluded.last_error_message,
               recommended_action = excluded.recommended_action,
               updated_at = datetime('now')`
          )
          .bind(
            `compat-${providerId}-${modelId}-${spec.canonicalKey}`,
            providerId,
            modelId,
            spec.canonicalKey,
            status,
            compatScore,
            qualityScore,
            out.raw.latencyMs || Date.now() - start,
            failureReason,
            rec
          )
          .run();
      }

      const report: TaskCompatibilityTestReport = {
        id,
        level: 3,
        providerId,
        modelId,
        taskKey: spec.canonicalKey,
        status,
        httpStatus: 200,
        durationMs: out.raw.latencyMs || Date.now() - start,
        errorCategory: null,
        failureReason,
        compatibilityScore: compatScore,
        qualityScore,
        recommendedAction: rec,
      };
      await persistTestRun(env, { ...report, batchId: options?.batchId });
      results.push(report);
    } catch (err: any) {
      const classified =
        err instanceof ProviderApiError ? err.classified : adapter.classifyError(null, String(err?.message || "Task test failed"));

      const status = mapFailureToTestStatus(classified.category);
      const rec = recommendActionForCategory(classified.category);
      const dur = Date.now() - start;

      if (
        classified.category === "auth_invalid" ||
        classified.category === "rate_limit" ||
        classified.category === "daily_quota" ||
        classified.category === "monthly_quota" ||
        classified.category === "quota_exhausted" ||
        classified.category === "credits_exhausted" ||
        classified.category === "model_unavailable" ||
        classified.category === "model_deprecated"
      ) {
        stopEarlyOnQuotaOrAuth = true;
        stopCategory = classified.category;
      }

      if (hasCompat) {
        await env.DB
          .prepare(
            `INSERT INTO model_task_compatibility (
               id, provider_id, model_id, task_key, compatibility_status,
               compatibility_score, quality_score, last_tested_at, last_duration_ms,
               last_error_code, last_error_message, recommended_action, updated_at
             ) VALUES (?, ?, ?, ?, ?, 0, 0, datetime('now'), ?, ?, ?, ?, datetime('now'))
             ON CONFLICT(provider_id, model_id, task_key) DO UPDATE SET
               compatibility_status = excluded.compatibility_status,
               compatibility_score = 0,
               quality_score = 0,
               last_tested_at = datetime('now'),
               last_duration_ms = excluded.last_duration_ms,
               last_error_code = excluded.last_error_code,
               last_error_message = excluded.last_error_message,
               recommended_action = excluded.recommended_action,
               updated_at = datetime('now')`
          )
          .bind(
            `compat-${providerId}-${modelId}-${spec.canonicalKey}`,
            providerId,
            modelId,
            spec.canonicalKey,
            status,
            dur,
            classified.httpStatus,
            redactSensitiveString(classified.message).slice(0, 350),
            rec
          )
          .run();
      }

      const report: TaskCompatibilityTestReport = {
        id,
        level: 3,
        providerId,
        modelId,
        taskKey: spec.canonicalKey,
        status,
        httpStatus: classified.httpStatus,
        durationMs: dur,
        errorCategory: classified.category,
        failureReason: redactSensitiveString(classified.message),
        compatibilityScore: 0,
        qualityScore: 0,
        recommendedAction: rec,
      };
      await persistTestRun(env, { ...report, batchId: options?.batchId });
      results.push(report);
    }
  }

  return {
    providerId,
    modelId,
    results,
    passedCount: results.filter((r) => r.status === "PASSED" || r.status === "PARTIALLY_PASSED").length,
    failedCount: results.filter((r) => r.status === "FAILED").length,
    unsupportedCount: results.filter((r) => r.status === "UNSUPPORTED").length,
  };
}

export async function runBatchTests(
  env: WorkerEnv,
  params: {
    scope: "all_providers" | "provider_models" | "model_tasks";
    providerId?: string;
    modelId?: string;
    forceFresh?: boolean;
    taskKeys?: string[];
    adapterFactory?: AdapterFactory;
  }
) {
  const batchId = `batch-${crypto.randomUUID().slice(0, 10)}`;
  const config = await getAiOrchestrationConfig(env.DB);
  const concurrency = Math.max(1, Math.min(4, config.maintenance.auditConcurrency));

  if (params.scope === "model_tasks" && params.providerId && params.modelId) {
    const suite = await runModelTaskCompatibilitySuite(env, params.providerId, params.modelId, {
      taskKeys: params.taskKeys,
      batchId,
      adapterFactory: params.adapterFactory,
    });
    return { batchId, scope: params.scope, suite };
  }

  if (params.scope === "provider_models" && params.providerId) {
    const models = await env.DB
      .prepare("SELECT model_id FROM provider_models WHERE provider_id = ? AND is_enabled = 1 LIMIT ?")
      .bind(params.providerId, config.maintenance.maxAuditModelsPerRun)
      .all<{ model_id: string }>();

    const results: ModelHealthTestReport[] = [];
    for (let i = 0; i < models.results.length; i += concurrency) {
      const slice = models.results.slice(i, i + concurrency);
      const chunk = await Promise.all(
        slice.map((m) =>
          runModelHealthTest(env, params.providerId!, m.model_id, {
            forceFresh: params.forceFresh,
            batchId,
            adapterFactory: params.adapterFactory,
          })
        )
      );
      results.push(...chunk);
    }
    return { batchId, scope: params.scope, modelResults: results };
  }

  const providers = await env.DB.prepare("SELECT id FROM providers WHERE is_enabled = 1").all<{ id: string }>();
  const providerReports: ProviderConnectivityTestReport[] = [];
  for (let i = 0; i < providers.results.length; i += concurrency) {
    const slice = providers.results.slice(i, i + concurrency);
    const chunk = await Promise.all(
      slice.map((p) =>
        runProviderConnectivityTest(env, p.id, { batchId, adapterFactory: params.adapterFactory })
      )
    );
    providerReports.push(...chunk);
  }
  return { batchId, scope: params.scope, providerReports };
}
