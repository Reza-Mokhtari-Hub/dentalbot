import { validatePersianDentalTerminology } from "../editorial/glossary.ts";
import { stripMarkupForWordCount } from "../editorial/quality.ts";
import { redactSensitiveString } from "../logging/logger.ts";
import { createProviderAdapter, ProviderApiError } from "../providers/adapters.ts";
import type { D1DatabaseLike, ProviderProtocol, WorkerEnv } from "../types.ts";
import { hasColumn, hasTable } from "./config.ts";
import { isTimestampAfter } from "./health.ts";
import { resolveOrderedKeysForExecution } from "./keyPool.ts";
import { computePersianCharacterRatio, type AdapterFactory } from "./orchestrator.ts";

export type BenchmarkStatus = "PASSED" | "PARTIAL" | "FAILED" | "ERROR" | "NOT_RUN";

export const QUICK_WRITER_BENCHMARK_TARGET_WORDS = 350;
export const LONG_OUTPUT_BENCHMARK_TARGET_WORDS = 600;
export const LONG_OUTPUT_RANK1_MIN_RATIO = 0.7;
export const LONG_OUTPUT_FALLBACK_MIN_RATIO = 0.8;

function countPlainWords(text: string): number {
  const plain = stripMarkupForWordCount(text || "");
  if (!plain) return 0;
  return plain.split(/\s+/).filter(Boolean).length;
}

export interface ModelBenchmarkRecord {
  providerId: string;
  modelId: string;
  persianRatio: number | null;
  persianSampleWords: number;
  persianPassed: boolean;
  longOutputOk: boolean;
  longOutputWords: number;
  longOutputRequestedWords: number;
  longOutputLengthRatio: number | null;
  longOutputMaxWords: number;
  longOutputMaxTokens: number;
  longOutputJsonValid: boolean;
  lengthObedienceRatio: number | null;
  glossaryAccuracy: number | null;
  lastFinishReason: string | null;
  benchmarkLatencyMs: number | null;
  benchmarkStatus: BenchmarkStatus;
  errorSummary: string;
  benchmarkedAt: string;
  expiresAt: string;
  fromCache: boolean;
}

export interface BenchmarkTargetModel {
  providerId: string;
  providerSlug: string;
  providerName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  billingTier: string;
  encryptedApiKey: string | null;
  keyIv: string | null;
  modelId: string;
  supportsJson: boolean;
}

export function countBenchmarkWords(text: string): number {
  return String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function collectStrings(value: unknown, bucket: string[], depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) bucket.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, bucket, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Skip structural keys like block `type` ("paragraph", "heading")
      if (k === "type" || k === "role" || k === "id") continue;
      collectStrings(v, bucket, depth + 1);
    }
  }
}

export function extractTextFromJsonOutput(data: unknown): { validJsonObject: boolean; text: string } {
  if (data === null || data === undefined || typeof data !== "object" || Array.isArray(data)) {
    return { validJsonObject: false, text: "" };
  }
  const bucket: string[] = [];
  collectStrings(data, bucket, 0);
  const text = bucket.join(" ").trim();
  const hasStructuredContent = text.length >= 20;
  return { validJsonObject: hasStructuredContent, text };
}

function mapBenchmarkRow(row: Record<string, any>, fromCache = true): ModelBenchmarkRecord {
  const status = (String(row.benchmark_status || "NOT_RUN") as BenchmarkStatus) || "NOT_RUN";
  const longOutputWords = Number(row.long_output_words || 0);
  const longOutputLengthRatio =
    status !== "NOT_RUN" && status !== "ERROR"
      ? Number((longOutputWords / LONG_OUTPUT_BENCHMARK_TARGET_WORDS).toFixed(2))
      : null;
  const storedLengthRatio =
    row.length_obedience_ratio !== null && row.length_obedience_ratio !== undefined
      ? Number(row.length_obedience_ratio)
      : longOutputLengthRatio;
  return {
    providerId: String(row.provider_id),
    modelId: String(row.model_id),
    persianRatio:
      row.persian_ratio !== null && row.persian_ratio !== undefined ? Number(row.persian_ratio) : null,
    persianSampleWords: Number(row.persian_sample_words || 0),
    persianPassed: Boolean(row.persian_passed),
    longOutputOk: Boolean(row.long_output_ok),
    longOutputWords,
    longOutputRequestedWords: LONG_OUTPUT_BENCHMARK_TARGET_WORDS,
    longOutputLengthRatio,
    longOutputMaxWords: Number(row.long_output_max_words || 0),
    longOutputMaxTokens: Number(row.long_output_max_tokens || 0),
    longOutputJsonValid: Boolean(row.long_output_json_valid),
    lengthObedienceRatio: status !== "NOT_RUN" && status !== "ERROR" ? storedLengthRatio : null,
    glossaryAccuracy:
      row.glossary_accuracy !== null && row.glossary_accuracy !== undefined
        ? Number(row.glossary_accuracy)
        : null,
    lastFinishReason: row.last_finish_reason ? String(row.last_finish_reason) : null,
    benchmarkLatencyMs:
      row.benchmark_latency_ms !== null && row.benchmark_latency_ms !== undefined
        ? Number(row.benchmark_latency_ms)
        : null,
    benchmarkStatus: status,
    errorSummary: String(row.error_summary || ""),
    benchmarkedAt: String(row.benchmarked_at || ""),
    expiresAt: String(row.expires_at || ""),
    fromCache,
  };
}

export async function getCachedBenchmarksMap(
  db: D1DatabaseLike,
  now = new Date()
): Promise<Map<string, ModelBenchmarkRecord>> {
  const result = new Map<string, ModelBenchmarkRecord>();
  if (!(await hasTable(db, "model_benchmarks"))) {
    return result;
  }
  const nowIso = now.toISOString();
  const rows = await db
    .prepare("SELECT * FROM model_benchmarks")
    .all<Record<string, any>>()
    .catch(() => ({ results: [] as Record<string, any>[] }));

  for (const row of rows.results || []) {
    const rec = mapBenchmarkRow(row, true);
    if (rec.expiresAt && !isTimestampAfter(rec.expiresAt, nowIso)) {
      continue;
    }
    result.set(`${rec.providerId}::${rec.modelId}`, rec);
  }
  return result;
}

export async function listAllModelBenchmarks(db: D1DatabaseLike): Promise<ModelBenchmarkRecord[]> {
  if (!(await hasTable(db, "model_benchmarks"))) return [];
  const rows = await db
    .prepare("SELECT * FROM model_benchmarks ORDER BY long_output_ok DESC, persian_ratio DESC, updated_at DESC")
    .all<Record<string, any>>()
    .catch(() => ({ results: [] as Record<string, any>[] }));
  return (rows.results || []).map((r) => mapBenchmarkRow(r, true));
}

async function resolveTargetApiKey(
  env: WorkerEnv,
  target: BenchmarkTargetModel
): Promise<string> {
  const resolved = await resolveOrderedKeysForExecution(env.DB, env, {
    providerId: target.providerId,
    protocol: target.protocol,
    fallbackEncryptedApiKey: target.encryptedApiKey,
    fallbackKeyIv: target.keyIv,
    includeCooling: false,
  });
  if (target.protocol === "cloudflare_ai") {
    return resolved.keys[0]?.apiKey || "";
  }
  if (resolved.keys.length === 0) {
    throw new Error(
      resolved.decryptErrors[0] || `Missing ready API key for provider ${target.providerId}`
    );
  }
  return resolved.keys[0].apiKey;
}

async function persistBenchmarkRecord(db: D1DatabaseLike, rec: ModelBenchmarkRecord): Promise<void> {
  if (!(await hasTable(db, "model_benchmarks"))) return;
  const hasMasterCols = await hasColumn(db, "model_benchmarks", "length_obedience_ratio");
  if (hasMasterCols) {
    await db
      .prepare(
        `INSERT INTO model_benchmarks (
           provider_id, model_id, persian_ratio, persian_sample_words, persian_passed,
           long_output_ok, long_output_words, long_output_max_words, long_output_max_tokens,
           long_output_json_valid, length_obedience_ratio, glossary_accuracy,
           last_finish_reason, benchmark_latency_ms, benchmark_status, error_summary,
           benchmarked_at, expires_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(provider_id, model_id) DO UPDATE SET
           persian_ratio = excluded.persian_ratio,
           persian_sample_words = excluded.persian_sample_words,
           persian_passed = excluded.persian_passed,
           long_output_ok = excluded.long_output_ok,
           long_output_words = excluded.long_output_words,
           long_output_max_words = MAX(model_benchmarks.long_output_max_words, excluded.long_output_max_words),
           long_output_max_tokens = MAX(model_benchmarks.long_output_max_tokens, excluded.long_output_max_tokens),
           long_output_json_valid = excluded.long_output_json_valid,
           length_obedience_ratio = excluded.length_obedience_ratio,
           glossary_accuracy = excluded.glossary_accuracy,
           last_finish_reason = excluded.last_finish_reason,
           benchmark_latency_ms = excluded.benchmark_latency_ms,
           benchmark_status = excluded.benchmark_status,
           error_summary = excluded.error_summary,
           benchmarked_at = excluded.benchmarked_at,
           expires_at = excluded.expires_at,
           updated_at = datetime('now')`
      )
      .bind(
        rec.providerId,
        rec.modelId,
        rec.persianRatio,
        rec.persianSampleWords,
        rec.persianPassed ? 1 : 0,
        rec.longOutputOk ? 1 : 0,
        rec.longOutputWords,
        rec.longOutputMaxWords,
        rec.longOutputMaxTokens,
        rec.longOutputJsonValid ? 1 : 0,
        rec.lengthObedienceRatio,
        rec.glossaryAccuracy,
        rec.lastFinishReason,
        rec.benchmarkLatencyMs,
        rec.benchmarkStatus,
        rec.errorSummary.slice(0, 350),
        rec.benchmarkedAt,
        rec.expiresAt
      )
      .run();
    return;
  }

  await db
    .prepare(
      `INSERT INTO model_benchmarks (
         provider_id, model_id, persian_ratio, persian_sample_words, persian_passed,
         long_output_ok, long_output_words, long_output_max_words, long_output_max_tokens,
         long_output_json_valid, benchmark_status, error_summary,
         benchmarked_at, expires_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(provider_id, model_id) DO UPDATE SET
         persian_ratio = excluded.persian_ratio,
         persian_sample_words = excluded.persian_sample_words,
         persian_passed = excluded.persian_passed,
         long_output_ok = excluded.long_output_ok,
         long_output_words = excluded.long_output_words,
         long_output_max_words = MAX(model_benchmarks.long_output_max_words, excluded.long_output_max_words),
         long_output_max_tokens = MAX(model_benchmarks.long_output_max_tokens, excluded.long_output_max_tokens),
         long_output_json_valid = excluded.long_output_json_valid,
         benchmark_status = excluded.benchmark_status,
         error_summary = excluded.error_summary,
         benchmarked_at = excluded.benchmarked_at,
         expires_at = excluded.expires_at,
         updated_at = datetime('now')`
    )
    .bind(
      rec.providerId,
      rec.modelId,
      rec.persianRatio,
      rec.persianSampleWords,
      rec.persianPassed ? 1 : 0,
      rec.longOutputOk ? 1 : 0,
      rec.longOutputWords,
      rec.longOutputMaxWords,
      rec.longOutputMaxTokens,
      rec.longOutputJsonValid ? 1 : 0,
      rec.benchmarkStatus,
      rec.errorSummary.slice(0, 350),
      rec.benchmarkedAt,
      rec.expiresAt
    )
    .run();
}

export async function benchmarkSingleModel(
  env: WorkerEnv,
  target: BenchmarkTargetModel,
  options?: {
    forceFresh?: boolean;
    ttlHours?: number;
    adapterFactory?: AdapterFactory;
    now?: Date;
  }
): Promise<{ record: ModelBenchmarkRecord; quotaOrRateLimited: boolean }> {
  const now = options?.now || new Date();
  const nowIso = now.toISOString();
  const ttlHours = Math.max(1, Number(options?.ttlHours ?? 168));

  if (!options?.forceFresh && (await hasTable(env.DB, "model_benchmarks"))) {
    const cachedRow = await env.DB
      .prepare("SELECT * FROM model_benchmarks WHERE provider_id = ? AND model_id = ?")
      .bind(target.providerId, target.modelId)
      .first<Record<string, any>>()
      .catch(() => null);
    if (cachedRow && isTimestampAfter(cachedRow.expires_at, nowIso)) {
      return { record: mapBenchmarkRow(cachedRow, true), quotaOrRateLimited: false };
    }
  }

  let prevMaxWords = 0;
  let prevMaxTokens = 0;
  if (await hasTable(env.DB, "model_benchmarks")) {
    const prev = await env.DB
      .prepare("SELECT long_output_max_words, long_output_max_tokens FROM model_benchmarks WHERE provider_id = ? AND model_id = ?")
      .bind(target.providerId, target.modelId)
      .first<{ long_output_max_words: number; long_output_max_tokens: number }>()
      .catch(() => null);
    prevMaxWords = Number(prev?.long_output_max_words || 0);
    prevMaxTokens = Number(prev?.long_output_max_tokens || 0);
  }

  const factory = options?.adapterFactory || createProviderAdapter;
  const apiKey = await resolveTargetApiKey(env, target);
  const adapter = factory({
    id: target.providerId,
    slug: target.providerSlug,
    name: target.providerName,
    protocol: target.protocol,
    baseUrl: target.baseUrl,
    apiKey,
    billingTier: target.billingTier,
    workersAiBinding: env.AI,
  });

  let persianRatio: number | null = null;
  let persianSampleWords = 0;
  let persianPassed = false;
  let longOutputOk = false;
  let longOutputWords = 0;
  let longOutputMaxWords = prevMaxWords;
  let longOutputMaxTokens = prevMaxTokens;
  let longOutputJsonValid = false;
  let glossaryAccuracy: number | null = null;
  let lastFinishReason: string | null = null;
  let benchmarkLatencyMs: number | null = null;
  let longAttempted = false;
  const errors: string[] = [];
  let quotaOrRateLimited = false;

  // Benchmark 1: 350-word structured Persian clinical section prose + dental glossary compliance
  try {
    const persianRes = await adapter.generateText(target.modelId, {
      systemPrompt:
        "شما متخصص دندانپزشکی ترمیمی هستید. فقط به زبان فارسی علمی و معیار بنویسید و از نوشتن آوانگاری‌های مخدوش یا کلمات انگلیسی غیرضروری خودداری کنید.",
      userPrompt:
        "یک بخش علمی بالینی ساختاریافته دقیقاً در حدود ۳۵۰ کلمه درباره حفاظت از حیات پالپ (Vital Pulp Therapy) در ترمیم پوسیدگی‌های عمیق عاج، انتخاب ماده بیوسرامیک (Bioceramic) و کنترل ریزنشت با رابردم (Rubber Dam) بنویسید.",
      maxOutputTokens: 1600,
      temperature: 0.3,
      jsonMode: false,
      timeoutMs: 25_000,
      thinkingBudget: 0,
    });
    const text = String(persianRes.text || "").trim();
    persianSampleWords = countPlainWords(text);
    persianRatio = Number(computePersianCharacterRatio(text).toFixed(4));
    const termCheck = validatePersianDentalTerminology(text);
    glossaryAccuracy = termCheck.glossaryAccuracy;
    lastFinishReason = persianRes.finishReason ? String(persianRes.finishReason) : null;
    if (Number.isFinite(Number(persianRes.latencyMs)) && Number(persianRes.latencyMs) > 0) {
      benchmarkLatencyMs = Math.round(Number(persianRes.latencyMs));
    }
    if (termCheck.errorCount > 0) {
      errors.push(
        `persian_garbled_terms: ${termCheck.flags
          .filter((f) => f.kind === "garbled_spelling")
          .map((g) => g.term)
          .slice(0, 4)
          .join(", ")}`
      );
    }
    persianPassed = persianRatio >= 0.72 && persianSampleWords >= 120 && termCheck.errorCount === 0;
  } catch (err: any) {
    const cl = err instanceof ProviderApiError ? err.classified : adapter.classifyError(null, String(err?.message || ""));
    errors.push(`persian_sample: ${cl.category} — ${redactSensitiveString(cl.message).slice(0, 120)}`);
    if (
      cl.category === "rate_limit" ||
      cl.category === "daily_quota" ||
      cl.category === "monthly_quota" ||
      cl.category === "quota_exhausted" ||
      cl.category === "credits_exhausted" ||
      cl.category === "auth_invalid"
    ) {
      quotaOrRateLimited = true;
    }
  }

  // Benchmark 2: Long-Output Ability (>= 600-word Persian section as valid JSON)
  if (!quotaOrRateLimited) {
    longAttempted = true;
    try {
      const longRes = await adapter.generateStructuredOutput<Record<string, unknown>>(target.modelId, {
        systemPrompt:
          "You are a Persian clinical dentistry author. Respond STRICTLY with valid JSON only, containing fluent scientific Persian prose.",
        userPrompt:
          "یک بخش کامل بالینی دندانپزشکی درباره تشخیص افتراقی، ایزولاسیون با رابردم (Rubber Dam) و تکنیک گام‌به‌گام ترمیم کامپوزیتی کلاس پنج بنویسید که متن فارسی داخل بلوک‌ها حداقل ۶۰۰ کلمه باشد. خروجی را فقط به صورت JSON معتبر برگردانید: {\"title\": \"...\", \"blocks\": [{\"type\": \"heading\", \"value\": \"...\"}, {\"type\": \"paragraph\", \"value\": \"...\"}]}",
        maxOutputTokens: 3200,
        temperature: 0.3,
        jsonMode: target.supportsJson,
        timeoutMs: 40_000,
        thinkingBudget: 0,
      });
      const extracted = extractTextFromJsonOutput(longRes.data);
      longOutputJsonValid = extracted.validJsonObject;
      longOutputWords = extracted.validJsonObject ? countPlainWords(extracted.text) : 0;
      const longPersianRatio = extracted.text ? computePersianCharacterRatio(extracted.text) : 0;
      const longTermCheck = extracted.text ? validatePersianDentalTerminology(extracted.text) : null;
      if (longTermCheck) {
        glossaryAccuracy =
          glossaryAccuracy !== null
            ? Number(Math.min(glossaryAccuracy, longTermCheck.glossaryAccuracy).toFixed(3))
            : longTermCheck.glossaryAccuracy;
        if (longTermCheck.errorCount >= 1) {
          errors.push(
            `long_output_garbled_terms: ${longTermCheck.flags
              .filter((f) => f.kind === "garbled_spelling")
              .map((g) => g.term)
              .slice(0, 4)
              .join(", ")}`
          );
        }
      }
      if (longRes.raw.finishReason) {
        lastFinishReason = String(longRes.raw.finishReason);
      }
      const longLat = Number(longRes.raw.latencyMs || 0);
      if (Number.isFinite(longLat) && longLat > 0) {
        benchmarkLatencyMs =
          benchmarkLatencyMs !== null ? Math.round((benchmarkLatencyMs + longLat) / 2) : Math.round(longLat);
      }
      longOutputOk =
        longOutputJsonValid &&
        longOutputWords >= 600 &&
        longPersianRatio >= 0.65 &&
        (longTermCheck ? longTermCheck.errorCount <= 1 : true);
      longOutputMaxWords = Math.max(longOutputMaxWords, longOutputWords);
      longOutputMaxTokens = Math.max(longOutputMaxTokens, Number(longRes.raw.completionTokens || 0));
    } catch (err: any) {
      const cl = err instanceof ProviderApiError ? err.classified : adapter.classifyError(null, String(err?.message || ""));
      errors.push(`long_output_json: ${cl.category} — ${redactSensitiveString(cl.message).slice(0, 120)}`);
      if (
        cl.category === "rate_limit" ||
        cl.category === "daily_quota" ||
        cl.category === "monthly_quota" ||
        cl.category === "quota_exhausted" ||
        cl.category === "credits_exhausted" ||
        cl.category === "auth_invalid"
      ) {
        quotaOrRateLimited = true;
      }
    }
  }

  const benchmarkStatus: BenchmarkStatus =
    quotaOrRateLimited && persianRatio === null && !longOutputJsonValid
      ? "ERROR"
      : persianPassed && longOutputOk
        ? "PASSED"
        : persianPassed || longOutputOk || longOutputJsonValid
          ? "PARTIAL"
          : "FAILED";

  const expiresMs =
    benchmarkStatus === "ERROR"
      ? now.getTime() + 15 * 60 * 1000
      : now.getTime() + ttlHours * 3600 * 1000;

  const b1Ratio = persianSampleWords / QUICK_WRITER_BENCHMARK_TARGET_WORDS;
  const b2Ratio = longOutputJsonValid ? longOutputWords / LONG_OUTPUT_BENCHMARK_TARGET_WORDS : 0;
  const longOutputLengthRatio =
    benchmarkStatus !== "ERROR" ? Number(b2Ratio.toFixed(2)) : null;
  const lengthObedienceRatio =
    benchmarkStatus !== "ERROR"
      ? Number((longAttempted ? Math.min(b1Ratio, b2Ratio) : b1Ratio).toFixed(2))
      : null;

  const record: ModelBenchmarkRecord = {
    providerId: target.providerId,
    modelId: target.modelId,
    persianRatio,
    persianSampleWords,
    persianPassed,
    longOutputOk,
    longOutputWords,
    longOutputRequestedWords: LONG_OUTPUT_BENCHMARK_TARGET_WORDS,
    longOutputLengthRatio,
    longOutputMaxWords,
    longOutputMaxTokens,
    longOutputJsonValid,
    lengthObedienceRatio,
    glossaryAccuracy,
    lastFinishReason,
    benchmarkLatencyMs,
    benchmarkStatus,
    errorSummary: errors.join(" | "),
    benchmarkedAt: nowIso,
    expiresAt: new Date(expiresMs).toISOString(),
    fromCache: false,
  };

  await persistBenchmarkRecord(env.DB, record);
  return { record, quotaOrRateLimited };
}

export async function runModelBenchmarksBatch(
  env: WorkerEnv,
  targets: BenchmarkTargetModel[],
  options?: {
    forceFresh?: boolean;
    maxModels?: number;
    ttlHours?: number;
    adapterFactory?: AdapterFactory;
    now?: Date;
  }
): Promise<{
  records: ModelBenchmarkRecord[];
  measuredCount: number;
  cachedCount: number;
  errorCount: number;
}> {
  const maxModels = Math.max(1, Math.min(20, Number(options?.maxModels ?? 8)));
  const seen = new Set<string>();
  const throttledProviders = new Set<string>();
  const records: ModelBenchmarkRecord[] = [];
  let measuredCount = 0;
  let cachedCount = 0;
  let errorCount = 0;
  let callsAttempted = 0;

  for (const target of targets) {
    const key = `${target.providerId}::${target.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (throttledProviders.has(target.providerId)) continue;
    if (callsAttempted >= maxModels) break;

    const existingCached = !options?.forceFresh
      ? (await getCachedBenchmarksMap(env.DB, options?.now)).get(key)
      : undefined;
    if (existingCached) {
      cachedCount += 1;
      records.push(existingCached);
      continue;
    }

    callsAttempted += 1;
    try {
      const { record, quotaOrRateLimited } = await benchmarkSingleModel(env, target, options);
      records.push(record);
      if (record.benchmarkStatus === "ERROR") {
        errorCount += 1;
      } else {
        measuredCount += 1;
      }
      if (quotaOrRateLimited) {
        throttledProviders.add(target.providerId);
      }
    } catch {
      errorCount += 1;
    }
  }

  return { records, measuredCount, cachedCount, errorCount };
}
