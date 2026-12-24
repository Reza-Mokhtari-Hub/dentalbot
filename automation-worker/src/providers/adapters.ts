import { validateHttpsEndpointUrl } from "../security/crypto.ts";
import type {
  ClassifiedProviderError,
  GenerateTextRequest,
  GenerateTextResponse,
  NormalizedModelInfo,
  ProviderProtocol,
  WorkersAIBindingLike,
} from "../types.ts";

export interface ProviderRuntimeConfig {
  id: string;
  slug: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  billingTier: string;
  workersAiBinding?: WorkersAIBindingLike;
}

export interface ProviderCapabilities {
  supportsModelDiscovery: boolean;
  supportsJsonMode: boolean;
  supportsEmbeddings: boolean;
  supportsUsageHeaders: boolean;
}

export interface CredentialValidationResult {
  valid: boolean;
  httpStatus: number | null;
  category?: ClassifiedProviderError["category"];
  message: string;
  latencyMs: number;
}

export interface ModelTestResult {
  ok: boolean;
  modelId: string;
  latencyMs: number;
  httpStatus: number | null;
  category?: ClassifiedProviderError["category"];
  message: string;
  sampleOutput?: string;
}

export interface RateLimitStatus {
  state: "AVAILABLE" | "RATE_LIMITED" | "QUOTA_EXHAUSTED" | "UNKNOWN";
  remainingRequests: number | null;
  remainingTokens: number | null;
  resetAt: string | null;
}

export interface AIProviderAdapter {
  getCapabilities(): ProviderCapabilities;
  discoverModels?(): Promise<NormalizedModelInfo[]>;
  validateCredentials?(): Promise<CredentialValidationResult>;
  listModels(): Promise<NormalizedModelInfo[]>;
  testConnection(modelId?: string): Promise<{
    ok: boolean;
    latencyMs: number;
    message: string;
    sampleModel?: string;
    category?: ClassifiedProviderError["category"];
    httpStatus?: number | null;
  }>;
  testModel?(modelId: string): Promise<ModelTestResult>;
  generate?(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse>;
  generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse>;
  generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest): Promise<{
    data: T;
    raw: GenerateTextResponse;
  }>;
  embedText?(modelId: string, texts: string[]): Promise<number[][]>;
  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError;
  getRateLimitStatus?(): RateLimitStatus;
}

function parseRetryAfterSeconds(headers?: Headers): number | null {
  if (!headers) return null;
  const raw = headers.get("retry-after") || headers.get("x-ratelimit-reset-requests");
  if (!raw) return null;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric >= 0) return Math.ceil(numeric);
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) {
    return Math.max(1, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return parseDurationStringSeconds(raw);
}

function parseDurationStringSeconds(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const plainSec = /^(\d+(?:\.\d+)?)\s*s?$/i.exec(trimmed);
  if (plainSec) {
    const val = Number(plainSec[1]);
    return Number.isFinite(val) && val >= 0 ? Math.ceil(val) : null;
  }
  const h = /(\d+(?:\.\d+)?)\s*h/i.exec(trimmed);
  const m = /(\d+(?:\.\d+)?)\s*m/i.exec(trimmed);
  const s = /(\d+(?:\.\d+)?)\s*s/i.exec(trimmed);
  if (!h && !m && !s) return null;
  const total =
    (h ? Number(h[1]) * 3600 : 0) +
    (m ? Number(m[1]) * 60 : 0) +
    (s ? Number(s[1]) : 0);
  return Number.isFinite(total) && total > 0 ? Math.ceil(total) : null;
}

function extractGeminiQuotaDetails(message: string): {
  retryAfterSeconds: number | null;
  quotaScope: "model" | "provider" | "unknown";
  isDailyOrLongQuota: boolean;
} {
  let retryAfterSeconds: number | null = null;
  let hasModelDimension = false;
  let hasProjectOrAccountScope = false;
  let isDailyOrLongQuota = false;

  const trimmed = (message || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { details?: unknown[]; message?: string; status?: string } };
      const details = Array.isArray(parsed?.error?.details) ? parsed.error!.details! : [];
      for (const item of details) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, any>;
        const typeStr = String(rec["@type"] || "");
        if (typeStr.endsWith("RetryInfo") && typeof rec.retryDelay === "string") {
          const parsedDelay = parseDurationStringSeconds(rec.retryDelay);
          if (parsedDelay !== null) {
            retryAfterSeconds = retryAfterSeconds === null ? parsedDelay : Math.max(retryAfterSeconds, parsedDelay);
          }
        }
        if (typeStr.endsWith("QuotaFailure") && Array.isArray(rec.violations)) {
          for (const v of rec.violations as Array<Record<string, any>>) {
            const quotaId = String(v?.quotaId || "");
            const quotaMetric = String(v?.quotaMetric || "");
            const dims = (v?.quotaDimensions && typeof v.quotaDimensions === "object"
              ? v.quotaDimensions
              : {}) as Record<string, unknown>;
            const resetDelay = parseDurationStringSeconds(
              typeof v?.quotaResetDelay === "string" ? v.quotaResetDelay : null
            );
            if (resetDelay !== null) {
              retryAfterSeconds = retryAfterSeconds === null ? resetDelay : Math.max(retryAfterSeconds, resetDelay);
              if (resetDelay > 600) isDailyOrLongQuota = true;
            }
            const idLower = `${quotaId} ${quotaMetric}`.toLowerCase();
            if (idLower.includes("perday") || idLower.includes("per_day") || idLower.includes("daily")) {
              isDailyOrLongQuota = true;
            }
            if (dims.model || idLower.includes("permodel")) {
              hasModelDimension = true;
            }
            if (
              (idLower.includes("perproject") || idLower.includes("peruser") || idLower.includes("billing")) &&
              !dims.model
            ) {
              hasProjectOrAccountScope = true;
            }
          }
        }
      }
    } catch {
      // Fall back to text heuristics
    }
  }

  const lower = (message || "").toLowerCase();
  if (!retryAfterSeconds) {
    const retryInMatch = /retry (?:in|after)\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds|m|min|h)/i.exec(message || "");
    if (retryInMatch) {
      const n = Number(retryInMatch[1]);
      const unit = retryInMatch[2].toLowerCase();
      if (Number.isFinite(n) && n > 0) {
        retryAfterSeconds = Math.ceil(unit.startsWith("h") ? n * 3600 : unit.startsWith("m") ? n * 60 : n);
      }
    }
  }
  if (!hasProjectOrAccountScope && (lower.includes("per project") || lower.includes("project-wide") || lower.includes("account quota"))) {
    hasProjectOrAccountScope = true;
  }
  if (
    !hasModelDimension &&
    !hasProjectOrAccountScope &&
    (lower.includes("per model") ||
      lower.includes("model quota") ||
      lower.includes("for model ") ||
      /\bmodel:\s*[a-z0-9._-]+/i.test(message || "") ||
      (lower.includes("limit: 0") && lower.includes("free_tier")))
  ) {
    hasModelDimension = true;
  }

  const quotaScope: "model" | "provider" | "unknown" = hasProjectOrAccountScope
    ? "provider"
    : hasModelDimension
    ? "model"
    : "unknown";

  return { retryAfterSeconds, quotaScope, isDailyOrLongQuota };
}

function parseIntHeader(headers: Headers | undefined, keys: string[]): number | null {
  if (!headers) return null;
  for (const k of keys) {
    const v = headers.get(k);
    if (v !== null && v !== "") {
      const n = Number(v);
      if (Number.isFinite(n)) return Math.floor(n);
    }
  }
  return null;
}

export function classifyHttpError(
  httpStatus: number | null,
  message: string,
  headers?: Headers
): ClassifiedProviderError {
  const lower = (message || "").toLowerCase();
  const headerRetryAfter = parseRetryAfterSeconds(headers);
  const geminiDetails = extractGeminiQuotaDetails(message || "");
  const retryAfterSeconds = headerRetryAfter ?? geminiDetails.retryAfterSeconds;

  if (
    httpStatus === 401 ||
    lower.includes("invalid api key") ||
    lower.includes("api_key_invalid") ||
    lower.includes("unauthorized") ||
    lower.includes("incorrect api key") ||
    lower.includes("authentication_error")
  ) {
    return {
      category: "auth_invalid",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      quotaScope: "provider",
      message: message || "Invalid API key or unauthorized credential",
    };
  }

  if (httpStatus === 403 && (lower.includes("permission") || lower.includes("forbidden") || lower.includes("invalid"))) {
    return {
      category: "auth_invalid",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      quotaScope: "provider",
      message: message || "Permission denied for provider credential",
    };
  }

  if (
    httpStatus === 402 ||
    lower.includes("insufficient_quota") ||
    lower.includes("insufficient credits") ||
    lower.includes("credit balance") ||
    lower.includes("payment required") ||
    (lower.includes("billing") && httpStatus !== 429 && !lower.includes("resource_exhausted") && !lower.includes("quota"))
  ) {
    return {
      category: "credits_exhausted",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      quotaScope: "provider",
      message: message || "Provider credits or billing balance exhausted",
    };
  }

  if (lower.includes("monthly") && (lower.includes("quota") || lower.includes("limit") || lower.includes("exceeded"))) {
    return {
      category: "monthly_quota",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds,
      quotaScope: "provider",
      message: message || "Monthly quota exhausted",
    };
  }

  if (
    (lower.includes("daily") || lower.includes("per day") || lower.includes("rpd") || lower.includes("tpd") || geminiDetails.isDailyOrLongQuota) &&
    (httpStatus === 429 || lower.includes("quota") || lower.includes("limit") || lower.includes("exhausted") || lower.includes("resource_exhausted"))
  ) {
    return {
      category: "daily_quota",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: retryAfterSeconds ?? 3600,
      quotaScope: geminiDetails.quotaScope === "model" ? "model" : "provider",
      message: message || "Daily quota exhausted",
    };
  }

  if (httpStatus === 429 || lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("resource_exhausted")) {
    const isLongCooldown = retryAfterSeconds !== null && retryAfterSeconds > 600;
    return {
      category: isLongCooldown ? "daily_quota" : "rate_limit",
      httpStatus,
      retryable: !isLongCooldown,
      skipModelImmediately: isLongCooldown || geminiDetails.quotaScope === "model",
      retryAfterSeconds: retryAfterSeconds ?? 30,
      quotaScope: geminiDetails.quotaScope === "model" ? "model" : "provider",
      message: message || "Rate limit reached",
    };
  }

  if (
    lower.includes("deprecated") ||
    lower.includes("decommissioned") ||
    lower.includes("retired") ||
    lower.includes("end of life") ||
    lower.includes("no longer supported") ||
    lower.includes("no longer available") ||
    lower.includes("5028")
  ) {
    return {
      category: "model_deprecated",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      message: message || "Model is deprecated or retired",
    };
  }

  if (
    httpStatus === 404 ||
    lower.includes("model not found") ||
    lower.includes("does not exist") ||
    lower.includes("model_not_found") ||
    lower.includes("unsupported model")
  ) {
    return {
      category: "model_unavailable",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      message: message || "Requested model unavailable",
    };
  }

  // Unsupported parameter / JSON mode error (400) -> allow 1 request adaptation
  if (
    (httpStatus === 400 || httpStatus === 422) &&
    (lower.includes("response_format") ||
      lower.includes("json_object") ||
      lower.includes("responsemimetype") ||
      lower.includes("unsupported parameter") ||
      lower.includes("unknown parameter") ||
      lower.includes("max_tokens") ||
      lower.includes("thinkingbudget") ||
      lower.includes("thinking_budget") ||
      lower.includes("thinking config") ||
      lower.includes("budget 0 is invalid") ||
      lower.includes("system instruction is not enabled") ||
      lower.includes("developer instruction is not enabled"))
  ) {
    const param = lower.includes("response_format") || lower.includes("json_object")
      ? "response_format"
      : lower.includes("responsemimetype")
      ? "responseMimeType"
      : lower.includes("thinking") || lower.includes("budget 0")
      ? "thinkingConfig"
      : lower.includes("system") || lower.includes("developer instruction")
      ? "systemPrompt"
      : "parameter";
    return {
      category: "unsupported_parameter",
      httpStatus,
      retryable: true,
      skipModelImmediately: false,
      retryAfterSeconds: 0,
      message: message || `Unsupported request parameter (${param})`,
      unsupportedParameter: param,
    };
  }

  if (lower.includes("modality") || lower.includes("response modalities") || lower.includes("not supported by the model")) {
    return {
      category: "incompatible_output_modality",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      message: message || "Model output modality incompatible with task",
    };
  }

  if (httpStatus === 400 || httpStatus === 422) {
    return {
      category: "invalid_request",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      message: message || `Invalid request (${httpStatus})`,
    };
  }

  if (lower.includes("timeout") || lower.includes("aborted") || httpStatus === 408 || httpStatus === 504) {
    return {
      category: "timeout",
      httpStatus,
      retryable: true,
      skipModelImmediately: false,
      retryAfterSeconds: retryAfterSeconds ?? 2,
      message: message || "Provider request timed out",
    };
  }

  if (httpStatus !== null && httpStatus >= 500) {
    return {
      category: "server_error",
      httpStatus,
      retryable: true,
      skipModelImmediately: false,
      retryAfterSeconds: retryAfterSeconds ?? 10,
      message: message || `Provider server error (${httpStatus})`,
    };
  }

  if (httpStatus === null) {
    return {
      category: "network_error",
      httpStatus: null,
      retryable: true,
      skipModelImmediately: false,
      retryAfterSeconds: retryAfterSeconds ?? 2,
      message: message || "Network communication failure",
    };
  }

  return {
    category: "unknown",
    httpStatus,
    retryable: false,
    skipModelImmediately: true,
    retryAfterSeconds: null,
    message: message || "Unhandled provider error",
  };
}

export class ProviderApiError extends Error {
  public readonly classified: ClassifiedProviderError;
  constructor(classified: ClassifiedProviderError) {
    super(classified.message);
    this.name = "ProviderApiError";
    this.classified = classified;
  }
}

async function fetchWithTimeoutAndSsrfCheck(
  rawUrl: string,
  init: RequestInit,
  timeoutMs = 45000
): Promise<{ res: Response; rawText: string }> {
  const checked = validateHttpsEndpointUrl(rawUrl);
  if (!checked.ok) {
    throw new ProviderApiError({
      category: "network_error",
      httpStatus: null,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      message: checked.error,
    });
  }
  const effectiveTimeoutMs = Math.max(100, timeoutMs);
  const controller = new AbortController();
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  const abortTimer = setTimeout(() => controller.abort("timeout"), effectiveTimeoutMs);

  const timeoutPromise = new Promise<never>((_, reject) => {
    hardTimer = setTimeout(() => {
      reject(
        new ProviderApiError(
          classifyHttpError(408, `Provider request timed out after ${effectiveTimeoutMs}ms`)
        )
      );
    }, effectiveTimeoutMs + 100);
  });

  try {
    // Disallow untrusted redirects to internal addresses and keep timeout active until body is fully read
    const execFetchAndRead = async () => {
      const res = await fetch(checked.url, {
        ...init,
        redirect: "error",
        signal: controller.signal,
      });
      const rawText = await res.text();
      return { res, rawText };
    };
    return await Promise.race([execFetchAndRead(), timeoutPromise]);
  } catch (err: any) {
    if (err instanceof ProviderApiError) throw err;
    const msg = String(err?.message || err || "Network error");
    const isTimeout = msg.toLowerCase().includes("abort") || msg.toLowerCase().includes("timeout");
    throw new ProviderApiError(classifyHttpError(isTimeout ? 408 : null, msg));
  } finally {
    clearTimeout(abortTimer);
    if (hardTimer) clearTimeout(hardTimer);
  }
}

function extractBalancedJsonSubstring(text: string): string | null {
  let startIdx = -1;
  let openChar = "";
  let closeChar = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      startIdx = i;
      openChar = ch;
      closeChar = ch === "{" ? "}" : "]";
      break;
    }
  }
  if (startIdx < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

function sanitizeJsonControlCharsAndTrailingCommas(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code === 0x0a) {
        out += "\\n";
        continue;
      }
      if (code === 0x0d) {
        out += "\\r";
        continue;
      }
      if (code === 0x09) {
        out += "\\t";
        continue;
      }
      if (code < 0x20) {
        out += " ";
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && (input[j] === " " || input[j] === "\t" || input[j] === "\n" || input[j] === "\r")) {
        j++;
      }
      if (input[j] === "}" || input[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function formatMalformedJsonDiagnostic(raw: GenerateTextResponse, parseErr?: unknown): string {
  const finish = raw.finishReason || "unknown";
  const textLen = raw.text ? raw.text.length : 0;
  const preview = (raw.text || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/(?:AIza[0-9A-Za-z_-]{10,}|sk-[0-9A-Za-z_-]{10,}|Bearer\s+\S+)/gi, "[REDACTED]")
    .trim()
    .slice(0, 100);
  const reason = parseErr instanceof Error ? parseErr.message.slice(0, 80) : "";
  const parts = [`finish=${finish}`, `len=${textLen}`];
  if (reason) parts.push(`parseErr=${reason}`);
  if (preview) parts.push(`preview="${preview}"`);
  return parts.join(", ");
}

function parseJsonSafely<T>(rawText: string): T {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch (err) {
    const repairedCleaned = sanitizeJsonControlCharsAndTrailingCommas(cleaned);
    if (repairedCleaned !== cleaned) {
      try {
        return JSON.parse(repairedCleaned) as T;
      } catch {
        // Fall through to balanced substring extraction
      }
    }
    const extracted = extractBalancedJsonSubstring(cleaned);
    if (extracted) {
      try {
        return JSON.parse(extracted) as T;
      } catch (extractErr) {
        const repairedExtracted = sanitizeJsonControlCharsAndTrailingCommas(extracted);
        if (repairedExtracted !== extracted) {
          return JSON.parse(repairedExtracted) as T;
        }
        throw extractErr;
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 1. GOOGLE GEMINI NATIVE ADAPTER
// ---------------------------------------------------------------------------
export class GeminiAdapter implements AIProviderAdapter {
  private lastRateLimit: RateLimitStatus = { state: "UNKNOWN", remainingRequests: null, remainingTokens: null, resetAt: null };
  constructor(private readonly config: ProviderRuntimeConfig) {}

  getCapabilities(): ProviderCapabilities {
    return {
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: true,
      supportsUsageHeaders: false,
    };
  }

  getRateLimitStatus(): RateLimitStatus {
    return this.lastRateLimit;
  }

  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError {
    return classifyHttpError(httpStatus, message, headers);
  }

  async discoverModels(): Promise<NormalizedModelInfo[]> {
    return this.listModels();
  }

  async validateCredentials(): Promise<CredentialValidationResult> {
    const start = Date.now();
    try {
      const models = await this.listModels();
      return {
        valid: true,
        httpStatus: 200,
        message: `Credentials verified (${models.length} models discovered)`,
        latencyMs: Date.now() - start,
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        valid: false,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
        latencyMs: Date.now() - start,
      };
    }
  }

  async listModels(): Promise<NormalizedModelInfo[]> {
    const rawBase = this.config.baseUrl.replace(/\/+$/, "");
    const base = /^https:\/\/generativelanguage\.googleapis\.com$/i.test(rawBase) ? `${rawBase}/v1beta` : rawBase;
    const { res, rawText: text } = await fetchWithTimeoutAndSsrfCheck(`${base}/models?pageSize=100`, {
      method: "GET",
      headers: {
        "x-goog-api-key": this.config.apiKey,
      },
    }, 20000);

    if (!res.ok) {
      throw new ProviderApiError(this.classifyError(res.status, text, res.headers));
    }
    const payload = JSON.parse(text) as { models?: Array<Record<string, any>> };
    const models = Array.isArray(payload.models) ? payload.models : [];
    const normalized: NormalizedModelInfo[] = [];
    for (const m of models) {
      const fullName = String(m.name || "");
      const modelId = fullName.replace(/^models\//, "");
      if (!modelId) continue;
      const methods: string[] = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      const supportsEmbed = methods.includes("embedContent");
      const supportsGen = methods.includes("generateContent");
      if (!supportsGen && !supportsEmbed) continue;

      const lower = modelId.toLowerCase();
      const isTts = lower.includes("tts") || lower.includes("native-audio") || (lower.includes("audio") && !lower.includes("audio-in"));
      const isImageGen = lower.includes("image") || lower.includes("imagen") || lower.includes("nano-banana");
      const isVideoOrMusic = lower.includes("veo") || lower.includes("lyria");
      const isSpecializedNonText =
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
        lower.startsWith("aqa-");
      const isEmbed = supportsEmbed;
      const isGemma = lower.includes("gemma");
      const supportsTextOutput = !isTts && !isImageGen && !isVideoOrMusic && !isSpecializedNonText && !isEmbed;
      const supportsAudioOutput = isTts;
      const supportsImageOutput = isImageGen;
      const modelPurpose = isTts
        ? "text_to_speech"
        : isImageGen
          ? "image_generation"
          : isVideoOrMusic
            ? "media_generation"
            : isSpecializedNonText
              ? "specialized_non_editorial"
              : isEmbed
                ? "embeddings"
                : isGemma
                  ? "open_weights_text"
                  : "general_text";
      const outputModalities = isTts
        ? ["audio"]
        : isImageGen
          ? ["text", "image"]
          : isVideoOrMusic
            ? ["video"]
            : isEmbed
              ? ["embedding"]
              : ["text"];

      normalized.push({
        modelId,
        displayName: String(m.displayName || modelId),
        contextWindow: typeof m.inputTokenLimit === "number" ? m.inputTokenLimit : null,
        maxOutputTokens: typeof m.outputTokenLimit === "number" ? m.outputTokenLimit : null,
        inputModalities: lower.includes("vision") || lower.includes("gemini-2") || lower.includes("gemini-3") || lower.includes("gemini-4") ? ["text", "image"] : ["text"],
        outputModalities,
        supportsJson: supportsGen && supportsTextOutput && !isGemma ? true : false,
        supportsTools: supportsGen && !isGemma ? true : false,
        supportsReasoning: typeof m.thinking === "boolean" ? m.thinking : lower.includes("pro") || lower.includes("neon") || lower.includes("carbon") || lower.includes("hydrogen") ? true : null,
        supportsVision: lower.includes("gemini-3") || lower.includes("gemini-4") || lower.includes("gemini-2.5") ? true : null,
        supportsEmbeddings: supportsEmbed,
        supportsTextOutput,
        supportsAudioOutput,
        supportsImageOutput,
        modelPurpose,
        isFreeTier: this.config.billingTier === "free_tier" && !lower.includes("carbon") && !lower.includes("neon") && !lower.includes("argon") ? true : null,
        pricingSummary: "Unknown (check ai.google.dev/pricing)",
      });
    }
    return normalized;
  }

  async testModel(modelId: string): Promise<ModelTestResult> {
    const start = Date.now();
    try {
      const out = await this.generateText(modelId, {
        systemPrompt: "Respond briefly.",
        userPrompt: "Reply with OK.",
        maxOutputTokens: 16,
        timeoutMs: 15000,
      });
      return {
        ok: Boolean(out.text),
        modelId,
        latencyMs: Date.now() - start,
        httpStatus: 200,
        message: "Model responded cleanly",
        sampleOutput: out.text.slice(0, 80),
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        ok: false,
        modelId,
        latencyMs: Date.now() - start,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
      };
    }
  }

  async testConnection(modelId?: string) {
    const start = Date.now();
    try {
      const models = await this.listModels();
      const scoreGeminiProbe = (m: NormalizedModelInfo): number => {
        const lower = m.modelId.toLowerCase();
        if (m.supportsEmbeddings || m.supportsAudioOutput || m.supportsImageOutput || m.supportsTextOutput === false) {
          return -1000;
        }
        let score = 0;
        if (lower.includes("flash-lite")) score += 120;
        else if (lower.includes("flash")) score += 100;
        else if (lower.includes("pro")) score += 40;
        if (lower.includes("gemini-2.5")) score += 50;
        else if (lower.includes("gemini-3")) score += 45;
        else if (lower.includes("gemini-2.0")) score += 35;
        else if (lower.includes("gemini-4")) score += 30;
        if (lower.includes("preview") || lower.includes("exp")) score -= 60;
        if (lower.includes("gemma")) score -= 80;
        return score;
      };

      const ranked = models
        .filter((m) => !m.supportsEmbeddings && m.supportsTextOutput !== false)
        .sort((a, b) => scoreGeminiProbe(b) - scoreGeminiProbe(a))
        .map((m) => m.modelId);

      const candidates: string[] = [];
      if (modelId && modelId.trim()) candidates.push(modelId.trim());
      for (const mId of ranked) {
        if (!candidates.includes(mId)) candidates.push(mId);
      }
      if (candidates.length === 0) {
        const fallback = models.find((m) => !m.supportsEmbeddings)?.modelId;
        if (fallback) candidates.push(fallback);
      }

      if (candidates.length === 0) {
        return {
          ok: true,
          latencyMs: Date.now() - start,
          httpStatus: 200,
          message: "Authenticated, but no generative models discovered",
        };
      }

      const maxProbes = Math.min(4, candidates.length);
      let lastErr: ClassifiedProviderError | null = null;
      for (let i = 0; i < maxProbes; i++) {
        const candidateModel = candidates[i];
        try {
          const out = await this.generateText(candidateModel, {
            systemPrompt: "Respond briefly.",
            userPrompt: "Reply with OK.",
            maxOutputTokens: 16,
            timeoutMs: 12000,
            thinkingBudget: 0,
          });
          return {
            ok: Boolean(out.text),
            latencyMs: Date.now() - start,
            httpStatus: 200,
            message: `Connected cleanly (${models.length} models discovered, tested: ${candidateModel})`,
            sampleModel: candidateModel,
          };
        } catch (err: any) {
          const classified =
            err instanceof ProviderApiError
              ? err.classified
              : this.classifyError(null, String(err?.message || "Connection test failed"));
          lastErr = classified;
          const abortAcrossModels =
            classified.category === "auth_invalid" ||
            classified.category === "credits_exhausted" ||
            classified.category === "configuration_missing" ||
            ((classified.category === "daily_quota" ||
              classified.category === "monthly_quota" ||
              classified.category === "quota_exhausted") &&
              classified.quotaScope === "provider");
          if (abortAcrossModels) {
            break;
          }
        }
      }

      return {
        ok: false,
        latencyMs: Date.now() - start,
        category: lastErr?.category || "network_error",
        httpStatus: lastErr?.httpStatus ?? null,
        message: lastErr?.message || "Connection test failed",
      };
    } catch (err: any) {
      const classified =
        err instanceof ProviderApiError
          ? err.classified
          : this.classifyError(null, String(err?.message || "Connection test failed"));
      return {
        ok: false,
        latencyMs: Date.now() - start,
        category: classified.category,
        httpStatus: classified.httpStatus,
        message: classified.message || err?.message || "Connection test failed",
      };
    }
  }

  async generate(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    return this.generateText(modelId, req);
  }

  async generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const start = Date.now();
    const rawBase = this.config.baseUrl.replace(/\/+$/, "");
    const base = /^https:\/\/generativelanguage\.googleapis\.com$/i.test(rawBase) ? `${rawBase}/v1beta` : rawBase;
    const cleanModel = modelId.replace(/^models\//, "");

    const generationConfig: Record<string, unknown> = {};
    if (req.jsonMode) {
      generationConfig.responseMimeType = "application/json";
    }
    if (req.maxOutputTokens) {
      generationConfig.maxOutputTokens = req.maxOutputTokens;
    }
    const thinkingAllowedOnModel =
      typeof req.thinkingBudget === "number" &&
      (!cleanModel.toLowerCase().includes("gemini-1.") && !cleanModel.toLowerCase().includes("gemma"));
    if (thinkingAllowedOnModel) {
      generationConfig.thinkingConfig = {
        thinkingBudget: Math.max(0, Math.round(req.thinkingBudget!)),
      };
    }

    const userParts: Array<Record<string, unknown>> = [{ text: req.userPrompt }];
    if (Array.isArray(req.images)) {
      for (const img of req.images) {
        if (!img) continue;
        if (img.base64) {
          userParts.push({
            inlineData: {
              mimeType: img.mimeType || "image/jpeg",
              data: img.base64,
            },
          });
        } else if (img.url) {
          userParts.push({
            text: `[Image URL for visual inspection: ${img.url}]`,
          });
        }
      }
    }

    const sendGeminiRequest = async (cfg: Record<string, unknown>) => {
      const body: Record<string, unknown> = {
        contents: [{ role: "user", parts: userParts }],
        generationConfig: cfg,
      };
      if (req.systemPrompt) {
        body.systemInstruction = { parts: [{ text: req.systemPrompt }] };
      }
      return fetchWithTimeoutAndSsrfCheck(
        `${base}/models/${encodeURIComponent(cleanModel)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.config.apiKey,
          },
          body: JSON.stringify(body),
        },
        req.timeoutMs || 45000
      );
    };

    let { res, rawText } = await sendGeminiRequest(generationConfig);
    if (!res.ok) {
      const classified = this.classifyError(res.status, rawText, res.headers);
      if (
        classified.category === "unsupported_parameter" &&
        "thinkingConfig" in generationConfig &&
        /thinking|budget/i.test(rawText)
      ) {
        let retryDone = false;
        if (cleanModel.toLowerCase().includes("gemini-3")) {
          const minimalCfg = {
            ...generationConfig,
            thinkingConfig: { thinkingLevel: "minimal" },
          };
          const minimalOut = await sendGeminiRequest(minimalCfg);
          if (minimalOut.res.ok) {
            res = minimalOut.res;
            rawText = minimalOut.rawText;
            retryDone = true;
          } else {
            const minClassified = this.classifyError(minimalOut.res.status, minimalOut.rawText, minimalOut.res.headers);
            if (minClassified.category !== "unsupported_parameter") {
              res = minimalOut.res;
              rawText = minimalOut.rawText;
              retryDone = true;
            }
          }
        }
        if (!retryDone) {
          const retryCfg = { ...generationConfig };
          delete retryCfg.thinkingConfig;
          const retryOut = await sendGeminiRequest(retryCfg);
          res = retryOut.res;
          rawText = retryOut.rawText;
        }
      }
    }

    if (!res.ok) {
      throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
    }

    const parsed = JSON.parse(rawText) as Record<string, any>;
    const firstCandidate = parsed.candidates?.[0];
    const finishReason = firstCandidate?.finishReason ? String(firstCandidate.finishReason) : null;
    const truncated = finishReason === "MAX_TOKENS";
    const candidateText =
      firstCandidate?.content?.parts
        ?.filter((p: any) => !p?.thought && typeof p?.text === "string")
        .map((p: any) => p.text)
        .join("") || "";

    if (!candidateText.trim()) {
      throw new ProviderApiError({
        category: truncated ? "output_truncated" : "empty_response",
        httpStatus: res.status,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: truncated ? 1 : 2,
        message: truncated
          ? "Gemini response exhausted tokens before producing visible text (finishReason=MAX_TOKENS)"
          : "Gemini returned empty response text",
      });
    }

    const usage = parsed.usageMetadata || {};
    const promptTokens = Number(usage.promptTokenCount || 0);
    const completionTokens = Number(usage.candidatesTokenCount || 0);
    const totalTokens = Number(usage.totalTokenCount || promptTokens + completionTokens);

    return {
      text: candidateText,
      promptTokens,
      completionTokens,
      totalTokens,
      latencyMs: Date.now() - start,
      estimatedCostUsd: 0,
      isCostEstimated: true,
      finishReason,
      truncated,
    };
  }

  async generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest) {
    let raw: GenerateTextResponse;
    try {
      raw = await this.generateText(modelId, { ...req, jsonMode: true });
    } catch (err: any) {
      if (err instanceof ProviderApiError && err.classified.category === "unsupported_parameter") {
        // Adapt request once by removing strict responseMimeType and instructing JSON explicitly
        raw = await this.generateText(modelId, {
          ...req,
          jsonMode: false,
          userPrompt: `${req.userPrompt}\n\nRespond ONLY with valid raw JSON (no markdown fences).`,
        });
      } else {
        throw err;
      }
    }
    try {
      const data = parseJsonSafely<T>(raw.text);
      return { data, raw };
    } catch (parseErr) {
      if (raw.truncated || raw.finishReason === "MAX_TOKENS") {
        throw new ProviderApiError({
          category: "output_truncated",
          httpStatus: 200,
          retryable: true,
          skipModelImmediately: false,
          retryAfterSeconds: 0,
          message: `Gemini structured output truncated (finishReason=${raw.finishReason || "MAX_TOKENS"})`,
        });
      }
      throw new ProviderApiError({
        category: "malformed_json",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 1,
        message: `Model returned invalid JSON structure (${formatMalformedJsonDiagnostic(raw, parseErr)})`,
      });
    }
  }

  async embedText(modelId: string, texts: string[]): Promise<number[][]> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const cleanModel = modelId.replace(/^models\//, "");
    const vectors: number[][] = [];
    for (const t of texts) {
      const { res, rawText: raw } = await fetchWithTimeoutAndSsrfCheck(
        `${base}/models/${encodeURIComponent(cleanModel)}:embedContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.config.apiKey,
          },
          body: JSON.stringify({
            model: `models/${cleanModel}`,
            content: { parts: [{ text: t.slice(0, 6000) }] },
          }),
        },
        20000
      );
      if (!res.ok) throw new ProviderApiError(this.classifyError(res.status, raw, res.headers));
      const data = JSON.parse(raw) as { embedding?: { values?: number[] } };
      vectors.push(Array.isArray(data.embedding?.values) ? data.embedding!.values! : []);
    }
    return vectors;
  }
}

// ---------------------------------------------------------------------------
// 2. OPENAI-COMPATIBLE ADAPTER (Groq, OpenRouter, NVIDIA NIM, Cerebras, Mistral, OpenAI, DeepSeek, etc.)
// ---------------------------------------------------------------------------
export class OpenAICompatibleAdapter implements AIProviderAdapter {
  private lastRateLimit: RateLimitStatus = { state: "UNKNOWN", remainingRequests: null, remainingTokens: null, resetAt: null };
  constructor(private readonly config: ProviderRuntimeConfig) {}

  getCapabilities(): ProviderCapabilities {
    return {
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: true,
      supportsUsageHeaders: true,
    };
  }

  getRateLimitStatus(): RateLimitStatus {
    return this.lastRateLimit;
  }

  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError {
    return classifyHttpError(httpStatus, message, headers);
  }

  async discoverModels(): Promise<NormalizedModelInfo[]> {
    return this.listModels();
  }

  async validateCredentials(): Promise<CredentialValidationResult> {
    const start = Date.now();
    try {
      const models = await this.listModels();
      return {
        valid: true,
        httpStatus: 200,
        message: `Credentials verified (${models.length} models discovered)`,
        latencyMs: Date.now() - start,
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        valid: false,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
        latencyMs: Date.now() - start,
      };
    }
  }

  async testModel(modelId: string): Promise<ModelTestResult> {
    const start = Date.now();
    try {
      const res = await this.generateText(modelId, {
        systemPrompt: "Respond briefly.",
        userPrompt: "Reply with OK.",
        maxOutputTokens: 16,
        timeoutMs: 15000,
      });
      return {
        ok: Boolean(res.text),
        modelId,
        latencyMs: Date.now() - start,
        httpStatus: 200,
        message: "Model responded cleanly",
        sampleOutput: res.text.slice(0, 80),
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        ok: false,
        modelId,
        latencyMs: Date.now() - start,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
      };
    }
  }

  async generate(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    return this.generateText(modelId, req);
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.config.apiKey}`,
    };
    if (this.config.slug === "openrouter") {
      headers["HTTP-Referer"] = "https://dentalfy.ir";
      headers["X-Title"] = "Dentalfy AI Editorial Platform";
    }
    return headers;
  }

  async listModels(): Promise<NormalizedModelInfo[]> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const { res, rawText } = await fetchWithTimeoutAndSsrfCheck(
      `${base}/models`,
      {
        method: "GET",
        headers: this.buildHeaders(),
      },
      20000
    );
    if (!res.ok) {
      throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
    }
    const payload = JSON.parse(rawText) as { data?: Array<Record<string, any>>; models?: Array<Record<string, any>> };
    const list = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];

    return list
      .map((m): NormalizedModelInfo | null => {
        const modelId = String(m.id || m.name || "").trim();
        if (!modelId) return null;
        const lower = modelId.toLowerCase();
        const pricingObj = m.pricing && typeof m.pricing === "object" ? m.pricing : null;
        const promptPrice = pricingObj ? Number(pricingObj.prompt ?? NaN) : NaN;
        const completionPrice = pricingObj ? Number(pricingObj.completion ?? NaN) : NaN;

        const isOpenRouterFree =
          this.config.slug === "openrouter" &&
          (lower.endsWith(":free") || (Number.isFinite(promptPrice) && promptPrice === 0 && completionPrice === 0));

        const isFreeTier =
          this.config.slug === "openrouter"
            ? isOpenRouterFree
            : this.config.billingTier === "free_tier"
              ? true
              : this.config.billingTier === "pay_as_you_go"
                ? false
                : null;

        let pricingSummary = "Unknown";
        if (isOpenRouterFree) {
          pricingSummary = "Free variant ($0)";
        } else if (Number.isFinite(promptPrice) && Number.isFinite(completionPrice)) {
          pricingSummary = `$${(promptPrice * 1_000_000).toFixed(2)}/1M in · $${(completionPrice * 1_000_000).toFixed(2)}/1M out`;
        }

        const contextWindow =
          typeof m.context_length === "number"
            ? m.context_length
            : typeof m.context_window === "number"
              ? m.context_window
              : typeof m.max_model_len === "number"
                ? m.max_model_len
                : null;

        const maxOutput =
          typeof m.top_provider?.max_completion_tokens === "number"
            ? m.top_provider.max_completion_tokens
            : typeof m.max_completion_tokens === "number"
              ? m.max_completion_tokens
              : null;

        const supportsVision =
          Array.isArray(m.architecture?.input_modalities)
            ? m.architecture.input_modalities.includes("image")
            : lower.includes("vision") || lower.includes("vl")
              ? true
              : null;

        const supportsEmbeddings = lower.includes("embed") || lower.includes("bge") ? true : null;

        return {
          modelId,
          displayName: String(m.name || modelId),
          contextWindow,
          maxOutputTokens: maxOutput,
          inputModalities: supportsVision ? ["text", "image"] : ["text"],
          outputModalities: ["text"],
          supportsJson: null,
          supportsTools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes("tools") : null,
          supportsReasoning: lower.includes("r1") || lower.includes("reason") || lower.includes("thinking") || lower.includes("o1") || lower.includes("o3") ? true : null,
          supportsVision,
          supportsEmbeddings,
          isFreeTier,
          pricingSummary,
        };
      })
      .filter((x): x is NormalizedModelInfo => x !== null);
  }

  async testConnection(modelId?: string) {
    const start = Date.now();
    try {
      const models = await this.listModels();
      const candidates: string[] = [];
      if (modelId && modelId.trim()) candidates.push(modelId.trim());
      for (const m of models) {
        if (m.supportsTextOutput !== false && !m.supportsEmbeddings && m.isFreeTier !== false && !candidates.includes(m.modelId)) {
          candidates.push(m.modelId);
        }
      }
      for (const m of models) {
        if (m.supportsTextOutput !== false && !m.supportsEmbeddings && !candidates.includes(m.modelId)) {
          candidates.push(m.modelId);
        }
      }
      for (const m of models) {
        if (!m.supportsEmbeddings && !candidates.includes(m.modelId)) {
          candidates.push(m.modelId);
        }
      }

      if (candidates.length === 0) {
        return { ok: true, latencyMs: Date.now() - start, httpStatus: 200, message: "Authenticated, but model catalog returned empty list" };
      }

      const maxProbes = Math.min(3, candidates.length);
      let lastErr: ClassifiedProviderError | null = null;
      for (let i = 0; i < maxProbes; i++) {
        const chosen = candidates[i];
        try {
          const res = await this.generateText(chosen, {
            systemPrompt: "Respond briefly.",
            userPrompt: "Reply with OK.",
            maxOutputTokens: 16,
            timeoutMs: 15000,
          });
          return {
            ok: Boolean(res.text),
            latencyMs: Date.now() - start,
            httpStatus: 200,
            message: `Connected (${models.length} models discovered, tested: ${chosen})`,
            sampleModel: chosen,
          };
        } catch (err: any) {
          const classified =
            err instanceof ProviderApiError
              ? err.classified
              : this.classifyError(null, String(err?.message || "Connection test failed"));
          lastErr = classified;
          if (
            classified.category === "auth_invalid" ||
            classified.category === "credits_exhausted" ||
            classified.category === "configuration_missing"
          ) {
            break;
          }
        }
      }

      return {
        ok: false,
        latencyMs: Date.now() - start,
        category: lastErr?.category || "network_error",
        httpStatus: lastErr?.httpStatus ?? null,
        message: lastErr?.message || "Connection test failed",
      };
    } catch (err: any) {
      const classified =
        err instanceof ProviderApiError
          ? err.classified
          : this.classifyError(null, String(err?.message || "Connection test failed"));
      return {
        ok: false,
        latencyMs: Date.now() - start,
        category: classified.category,
        httpStatus: classified.httpStatus,
        message: classified.message || err?.message || "Connection test failed",
      };
    }
  }

  async generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const start = Date.now();
    const base = this.config.baseUrl.replace(/\/+$/, "");

    const userContent: unknown =
      Array.isArray(req.images) && req.images.length > 0
        ? [
            { type: "text", text: req.userPrompt },
            ...req.images
              .filter((img) => Boolean(img?.url || img?.base64))
              .map((img) => ({
                type: "image_url",
                image_url: {
                  url: img.base64
                    ? `data:${img.mimeType || "image/jpeg"};base64,${img.base64}`
                    : String(img.url),
                  ...(img.detail ? { detail: img.detail } : {}),
                },
              })),
          ]
        : req.userPrompt;

    const body: Record<string, unknown> = {
      model: modelId,
      messages: [
        ...(req.systemPrompt ? [{ role: "system", content: req.systemPrompt }] : []),
        { role: "user", content: userContent },
      ],
    };
    const lowerModelId = modelId.toLowerCase();
    const isReasoningStyleModel =
      lowerModelId.includes("qwen") ||
      lowerModelId.includes("r1") ||
      lowerModelId.includes("reason") ||
      lowerModelId.includes("thinking") ||
      lowerModelId.includes("glm");
    if (typeof req.temperature === "number") body.temperature = req.temperature;
    if (typeof req.maxOutputTokens === "number") {
      body.max_tokens = isReasoningStyleModel ? Math.max(req.maxOutputTokens, 2048) : req.maxOutputTokens;
    }
    if (req.jsonMode) body.response_format = { type: "json_object" };

    const { res, rawText } = await fetchWithTimeoutAndSsrfCheck(
      `${base}/chat/completions`,
      {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
      },
      req.timeoutMs || 45000
    );

    if (!res.ok) {
      throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
    }

    const parsed = JSON.parse(rawText) as Record<string, any>;
    const firstChoice = parsed.choices?.[0];
    const finishReason = firstChoice?.finish_reason ? String(firstChoice.finish_reason) : null;
    const truncated = finishReason === "length";
    const msgObj = firstChoice?.message || {};
    let content = String(msgObj.content || "");
    if (!content.trim() && req.jsonMode) {
      const reasoningRaw = String(msgObj.reasoning_content || msgObj.reasoning || "");
      const braceStart = reasoningRaw.indexOf("{");
      const braceEnd = reasoningRaw.lastIndexOf("}");
      if (braceStart >= 0 && braceEnd > braceStart) {
        const candidateJson = reasoningRaw.slice(braceStart, braceEnd + 1);
        try {
          JSON.parse(candidateJson);
          content = candidateJson;
        } catch {
          // leave content empty so normal failover handles incomplete reasoning
        }
      }
    }
    if (!content.trim()) {
      throw new ProviderApiError({
        category: truncated ? "output_truncated" : "empty_response",
        httpStatus: res.status,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: truncated ? 1 : 2,
        message: truncated
          ? "Provider completion truncated before emitting visible text (finish_reason=length)"
          : "Provider returned empty completion",
      });
    }

    const usage = parsed.usage || {};
    const promptTokens = Number(usage.prompt_tokens || 0);
    const completionTokens = Number(usage.completion_tokens || 0);
    const totalTokens = Number(usage.total_tokens || promptTokens + completionTokens);

    const obsRemReq = parseIntHeader(res.headers, ["x-ratelimit-remaining-requests"]);
    const obsRemTok = parseIntHeader(res.headers, ["x-ratelimit-remaining-tokens"]);
    const obsReset = res.headers.get("x-ratelimit-reset-requests") || null;
    this.lastRateLimit = {
      state: obsRemReq === 0 || obsRemTok === 0 ? "RATE_LIMITED" : "AVAILABLE",
      remainingRequests: obsRemReq,
      remainingTokens: obsRemTok,
      resetAt: obsReset,
    };

    return {
      text: content,
      promptTokens,
      completionTokens,
      totalTokens,
      latencyMs: Date.now() - start,
      estimatedCostUsd: Number(usage.cost || 0),
      isCostEstimated: !usage.cost,
      finishReason,
      truncated,
      observedRemainingRequests: obsRemReq,
      observedRemainingTokens: obsRemTok,
      observedResetAt: obsReset,
    };
  }

  async generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest) {
    let raw: GenerateTextResponse;
    try {
      raw = await this.generateText(modelId, { ...req, jsonMode: true });
    } catch (err: any) {
      if (err instanceof ProviderApiError && err.classified.category === "unsupported_parameter") {
        // Retry once without response_format if endpoint rejects json_object parameter
        raw = await this.generateText(modelId, {
          ...req,
          jsonMode: false,
          userPrompt: `${req.userPrompt}\n\nRespond ONLY with valid raw JSON (no markdown fences).`,
        });
      } else {
        throw err;
      }
    }
    try {
      const data = parseJsonSafely<T>(raw.text);
      return { data, raw };
    } catch (parseErr) {
      if (raw.truncated || raw.finishReason === "length") {
        throw new ProviderApiError({
          category: "output_truncated",
          httpStatus: 200,
          retryable: true,
          skipModelImmediately: false,
          retryAfterSeconds: 0,
          message: `OpenAI-compatible structured output truncated (finish_reason=${raw.finishReason || "length"})`,
        });
      }
      throw new ProviderApiError({
        category: "malformed_json",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 1,
        message: `Model returned malformed JSON output (${formatMalformedJsonDiagnostic(raw, parseErr)})`,
      });
    }
  }

  async embedText(modelId: string, texts: string[]): Promise<number[][]> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const { res, rawText: raw } = await fetchWithTimeoutAndSsrfCheck(
      `${base}/embeddings`,
      {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ model: modelId, input: texts }),
      },
      20000
    );
    if (!res.ok) throw new ProviderApiError(this.classifyError(res.status, raw, res.headers));
    const data = JSON.parse(raw) as { data?: Array<{ embedding: number[] }> };
    return Array.isArray(data.data) ? data.data.map((d) => d.embedding) : [];
  }
}

// ---------------------------------------------------------------------------
// 3. ANTHROPIC MESSAGES API ADAPTER
// ---------------------------------------------------------------------------
export class AnthropicAdapter implements AIProviderAdapter {
  private lastRateLimit: RateLimitStatus = { state: "UNKNOWN", remainingRequests: null, remainingTokens: null, resetAt: null };
  constructor(private readonly config: ProviderRuntimeConfig) {}

  getCapabilities(): ProviderCapabilities {
    return {
      supportsModelDiscovery: true,
      supportsJsonMode: false,
      supportsEmbeddings: false,
      supportsUsageHeaders: true,
    };
  }

  getRateLimitStatus(): RateLimitStatus {
    return this.lastRateLimit;
  }

  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError {
    return classifyHttpError(httpStatus, message, headers);
  }

  async discoverModels(): Promise<NormalizedModelInfo[]> {
    return this.listModels();
  }

  async validateCredentials(): Promise<CredentialValidationResult> {
    const start = Date.now();
    try {
      const models = await this.listModels();
      return {
        valid: true,
        httpStatus: 200,
        message: `Anthropic credentials verified (${models.length} models discovered)`,
        latencyMs: Date.now() - start,
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        valid: false,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
        latencyMs: Date.now() - start,
      };
    }
  }

  async testModel(modelId: string): Promise<ModelTestResult> {
    const start = Date.now();
    try {
      const res = await this.generateText(modelId, {
        systemPrompt: "Respond briefly.",
        userPrompt: "Reply with OK.",
        maxOutputTokens: 16,
        timeoutMs: 15000,
      });
      return {
        ok: Boolean(res.text),
        modelId,
        latencyMs: Date.now() - start,
        httpStatus: 200,
        message: "Model responded cleanly",
        sampleOutput: res.text.slice(0, 80),
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        ok: false,
        modelId,
        latencyMs: Date.now() - start,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
      };
    }
  }

  async generate(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    return this.generateText(modelId, req);
  }

  async listModels(): Promise<NormalizedModelInfo[]> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const { res, rawText } = await fetchWithTimeoutAndSsrfCheck(
      `${base}/models`,
      {
        method: "GET",
        headers: {
          "x-api-key": this.config.apiKey,
          "anthropic-version": "2023-06-01",
        },
      },
      20000
    );
    if (!res.ok) throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
    const payload = JSON.parse(rawText) as { data?: Array<Record<string, any>> };
    return (payload.data || []).map((m) => ({
      modelId: String(m.id),
      displayName: String(m.display_name || m.id),
      contextWindow: typeof m.max_input_tokens === "number" ? m.max_input_tokens : null,
      maxOutputTokens: typeof m.max_tokens === "number" ? m.max_tokens : null,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportsJson: null,
      supportsTools: true,
      supportsReasoning: String(m.id).includes("claude") ? true : null,
      supportsVision: true,
      supportsEmbeddings: false,
      isFreeTier: false,
      pricingSummary: "Pay-as-you-go (anthropic.com/pricing)",
    }));
  }

  async testConnection(modelId?: string) {
    const start = Date.now();
    try {
      const models = await this.listModels();
      const candidates: string[] = [];
      if (modelId && modelId.trim()) candidates.push(modelId.trim());
      for (const m of models) {
        if (!candidates.includes(m.modelId)) candidates.push(m.modelId);
      }
      if (candidates.length === 0) {
        return { ok: true, latencyMs: Date.now() - start, httpStatus: 200, message: "Authenticated, but no Anthropic models discovered" };
      }

      const maxProbes = Math.min(3, candidates.length);
      let lastErr: ClassifiedProviderError | null = null;
      for (let i = 0; i < maxProbes; i++) {
        const target = candidates[i];
        try {
          const res = await this.generateText(target, {
            systemPrompt: "Respond briefly.",
            userPrompt: "Reply with OK.",
            maxOutputTokens: 16,
            timeoutMs: 15000,
          });
          return {
            ok: Boolean(res.text),
            latencyMs: Date.now() - start,
            httpStatus: 200,
            message: `Connected (${models.length} Anthropic models discovered, tested: ${target})`,
            sampleModel: target,
          };
        } catch (err: any) {
          const classified =
            err instanceof ProviderApiError
              ? err.classified
              : this.classifyError(null, String(err?.message || "Connection test failed"));
          lastErr = classified;
          if (
            classified.category === "auth_invalid" ||
            classified.category === "credits_exhausted" ||
            classified.category === "configuration_missing"
          ) {
            break;
          }
        }
      }

      return {
        ok: false,
        latencyMs: Date.now() - start,
        category: lastErr?.category || "network_error",
        httpStatus: lastErr?.httpStatus ?? null,
        message: lastErr?.message || "Connection test failed",
      };
    } catch (err: any) {
      const classified =
        err instanceof ProviderApiError
          ? err.classified
          : this.classifyError(null, String(err?.message || "Connection test failed"));
      return {
        ok: false,
        latencyMs: Date.now() - start,
        category: classified.category,
        httpStatus: classified.httpStatus,
        message: classified.message || err?.message || "Connection test failed",
      };
    }
  }

  async generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const start = Date.now();
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const userContent: unknown =
      Array.isArray(req.images) && req.images.length > 0
        ? [
            { type: "text", text: req.userPrompt },
            ...req.images
              .filter((img) => Boolean(img?.base64 || img?.url))
              .map((img) =>
                img.base64
                  ? {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: img.mimeType || "image/jpeg",
                        data: img.base64,
                      },
                    }
                  : {
                      type: "image",
                      source: {
                        type: "url",
                        url: String(img.url),
                      },
                    }
              ),
          ]
        : req.userPrompt;

    const { res, rawText } = await fetchWithTimeoutAndSsrfCheck(
      `${base}/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: modelId,
          max_tokens: req.maxOutputTokens || 4096,
          system: req.systemPrompt || undefined,
          messages: [{ role: "user", content: userContent }],
        }),
      },
      req.timeoutMs || 45000
    );

    if (!res.ok) throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
    const parsed = JSON.parse(rawText) as Record<string, any>;
    const text = Array.isArray(parsed.content)
      ? parsed.content.map((c: any) => (c.type === "text" ? c.text : "")).join("")
      : "";
    if (!text.trim()) {
      throw new ProviderApiError({
        category: "empty_response",
        httpStatus: res.status,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 2,
        message: "Anthropic returned empty content",
      });
    }
    const promptTokens = Number(parsed.usage?.input_tokens || 0);
    const completionTokens = Number(parsed.usage?.output_tokens || 0);
    const finishReason = typeof parsed.stop_reason === "string" ? parsed.stop_reason : null;
    const truncated = finishReason === "max_tokens";
    return {
      text,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      latencyMs: Date.now() - start,
      estimatedCostUsd: 0,
      isCostEstimated: true,
      finishReason,
      truncated,
      observedRemainingRequests: parseIntHeader(res.headers, ["anthropic-ratelimit-requests-remaining"]),
      observedRemainingTokens: parseIntHeader(res.headers, ["anthropic-ratelimit-tokens-remaining"]),
      observedResetAt: res.headers.get("anthropic-ratelimit-requests-reset") || null,
    };
  }

  async generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest) {
    const raw = await this.generateText(modelId, {
      ...req,
      userPrompt: `${req.userPrompt}\n\nRespond ONLY with valid raw JSON (no markdown fences).`,
    });
    try {
      const data = parseJsonSafely<T>(raw.text);
      return { data, raw };
    } catch (parseErr) {
      if (raw.truncated) {
        throw new ProviderApiError({
          category: "output_truncated",
          httpStatus: 200,
          retryable: true,
          skipModelImmediately: false,
          retryAfterSeconds: 1,
          message: `Anthropic structured JSON truncated (${raw.finishReason || "max_tokens"})`,
        });
      }
      throw new ProviderApiError({
        category: "malformed_json",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 1,
        message: `Anthropic returned invalid JSON (${formatMalformedJsonDiagnostic(raw, parseErr)})`,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// 4. CLOUDFLARE WORKERS AI ADAPTER (Binding + Catalog REST fallback)
// ---------------------------------------------------------------------------
export class CloudflareWorkersAIAdapter implements AIProviderAdapter {
  private lastRateLimit: RateLimitStatus = { state: "UNKNOWN", remainingRequests: null, remainingTokens: null, resetAt: null };
  constructor(private readonly config: ProviderRuntimeConfig) {}

  private parseRestCredentials(): { accountId: string; token: string } | null {
    const raw = String(this.config.apiKey || "").trim();
    const idx = raw.indexOf(":");
    if (idx <= 0) return null;
    const accountId = raw.slice(0, idx).trim();
    const token = raw.slice(idx + 1).trim();
    if (!accountId || !token) return null;
    return { accountId, token };
  }

  private hasBinding(): boolean {
    return Boolean(this.config.workersAiBinding && typeof this.config.workersAiBinding.run === "function");
  }

  private missingConfigError(): ProviderApiError {
    return new ProviderApiError({
      category: "configuration_missing",
      httpStatus: null,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      message: "Cloudflare Workers AI binding (env.AI) and REST credentials are not configured.",
    });
  }

  getCapabilities(): ProviderCapabilities {
    return {
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: true,
      supportsUsageHeaders: false,
    };
  }

  getRateLimitStatus(): RateLimitStatus {
    return this.lastRateLimit;
  }

  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError {
    const lower = (message || "").toLowerCase();
    if (
      lower.includes("not configured") ||
      lower.includes("requires either env.ai binding") ||
      lower.includes("workers ai credentials")
    ) {
      return {
        category: "configuration_missing",
        httpStatus: null,
        retryable: false,
        skipModelImmediately: true,
        retryAfterSeconds: null,
        message: message || "Cloudflare Workers AI binding (env.AI) and REST credentials are not configured.",
      };
    }
    return classifyHttpError(httpStatus, message, headers);
  }

  async discoverModels(): Promise<NormalizedModelInfo[]> {
    return this.listModels();
  }

  async validateCredentials(): Promise<CredentialValidationResult> {
    const start = Date.now();
    if (this.hasBinding()) {
      return {
        valid: true,
        httpStatus: 200,
        message: "Cloudflare Workers AI binding (env.AI) configured",
        latencyMs: Date.now() - start,
      };
    }

    const rest = this.parseRestCredentials();
    if (!rest) {
      return {
        valid: false,
        httpStatus: null,
        category: "configuration_missing",
        message: "Cloudflare Workers AI binding (env.AI) and REST credentials are not configured.",
        latencyMs: Date.now() - start,
      };
    }

    try {
      const { res, rawText } = await fetchWithTimeoutAndSsrfCheck(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(rest.accountId)}/ai/models/search?per_page=1`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${rest.token}` },
        },
        15000
      );
      if (res.ok) {
        return {
          valid: true,
          httpStatus: 200,
          message: "Cloudflare Workers AI REST credentials verified",
          latencyMs: Date.now() - start,
        };
      }
      const classified = this.classifyError(res.status, rawText, res.headers);
      return {
        valid: false,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
        latencyMs: Date.now() - start,
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        valid: false,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
        latencyMs: Date.now() - start,
      };
    }
  }

  async testModel(modelId: string): Promise<ModelTestResult> {
    const start = Date.now();
    try {
      const res = await this.generateText(modelId, {
        systemPrompt: "Respond briefly.",
        userPrompt: "Reply with OK.",
        maxOutputTokens: 16,
      });
      return {
        ok: Boolean(res.text),
        modelId,
        latencyMs: Date.now() - start,
        httpStatus: 200,
        message: "Workers AI model responded cleanly",
        sampleOutput: res.text.slice(0, 80),
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        ok: false,
        modelId,
        latencyMs: Date.now() - start,
        httpStatus: classified.httpStatus,
        category: classified.category,
        message: classified.message,
      };
    }
  }

  async generate(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    return this.generateText(modelId, req);
  }

  async listModels(): Promise<NormalizedModelInfo[]> {
    const rest = this.parseRestCredentials();
    if (rest) {
      const { res, rawText } = await fetchWithTimeoutAndSsrfCheck(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(rest.accountId)}/ai/models/search`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${rest.token}` },
        },
        20000
      );
      if (res.ok) {
        const data = JSON.parse(rawText) as { result?: Array<Record<string, any>> };
        const DEPRECATED_CF_MODELS = new Set(["@cf/meta/llama-3.1-8b-instruct-fp8"]);
        return (data.result || [])
          .filter((m) => !DEPRECATED_CF_MODELS.has(String(m.name || "")))
          .map((m) => {
          const taskName = String(m.task?.name || "").toLowerCase();
          const isEmbedding = taskName.includes("embedding");
          const isVision = taskName.includes("image");
          const isAudio = taskName.includes("speech") || taskName.includes("audio");
          return {
            modelId: String(m.name),
            displayName: String(m.name),
            contextWindow: null,
            maxOutputTokens: null,
            inputModalities: ["text"],
            outputModalities: isEmbedding ? ["embedding"] : isAudio ? ["audio"] : ["text"],
            supportsJson: null,
            supportsTools: null,
            supportsReasoning: null,
            supportsVision: isVision,
            supportsEmbeddings: isEmbedding,
            supportsTextOutput: !isEmbedding && !isAudio,
            supportsAudioOutput: isAudio,
            supportsImageOutput: isVision && taskName.includes("text-to-image"),
            modelPurpose: isEmbedding ? "embedding" : isAudio ? "text_to_speech" : "general_text",
            isFreeTier: true,
            pricingSummary: "10,000 Neurons/day free; Workers Paid beyond quota",
          };
        });
      }
      if (!this.hasBinding() || res.status === 401 || res.status === 403) {
        throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
      }
    }

    if (!this.hasBinding()) {
      throw this.missingConfigError();
    }

    return [
      {
        modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        displayName: "Llama 3.3 70B Instruct (Workers AI)",
        contextWindow: 128000,
        maxOutputTokens: 8192,
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsJson: true,
        supportsTools: true,
        supportsReasoning: null,
        supportsVision: false,
        supportsEmbeddings: false,
        supportsTextOutput: true,
        supportsAudioOutput: false,
        supportsImageOutput: false,
        modelPurpose: "general_text",
        isFreeTier: true,
        pricingSummary: "Workers AI Neurons quota (env.AI binding)",
      },
      {
        modelId: "@cf/mistralai/mistral-small-3.1-24b-instruct",
        displayName: "Mistral Small 3.1 24B Instruct (Workers AI)",
        contextWindow: 128000,
        maxOutputTokens: 8192,
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        supportsJson: true,
        supportsTools: true,
        supportsReasoning: null,
        supportsVision: true,
        supportsEmbeddings: false,
        supportsTextOutput: true,
        supportsAudioOutput: false,
        supportsImageOutput: false,
        modelPurpose: "general_text",
        isFreeTier: true,
        pricingSummary: "Workers AI Neurons quota (env.AI binding)",
      },
      {
        modelId: "@cf/meta/llama-3.1-8b-instruct-fast",
        displayName: "Llama 3.1 8B Instruct Fast (Workers AI)",
        contextWindow: 128000,
        maxOutputTokens: 4096,
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsJson: true,
        supportsTools: true,
        supportsReasoning: null,
        supportsVision: false,
        supportsEmbeddings: false,
        supportsTextOutput: true,
        supportsAudioOutput: false,
        supportsImageOutput: false,
        modelPurpose: "general_text",
        isFreeTier: true,
        pricingSummary: "Workers AI Neurons quota (env.AI binding)",
      },
      {
        modelId: "@cf/baai/bge-m3",
        displayName: "BGE-M3 Multilingual Embeddings (Workers AI)",
        contextWindow: 8192,
        maxOutputTokens: null,
        inputModalities: ["text"],
        outputModalities: ["embedding"],
        supportsJson: false,
        supportsTools: false,
        supportsReasoning: false,
        supportsVision: false,
        supportsEmbeddings: true,
        supportsTextOutput: false,
        supportsAudioOutput: false,
        supportsImageOutput: false,
        modelPurpose: "embedding",
        isFreeTier: true,
        pricingSummary: "Workers AI Neurons quota (env.AI binding)",
      },
    ];
  }

  async testConnection(modelId = "@cf/meta/llama-3.3-70b-instruct-fp8-fast") {
    const start = Date.now();
    try {
      if (!this.hasBinding() && !this.parseRestCredentials()) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          category: "configuration_missing" as const,
          httpStatus: null,
          message: "Cloudflare Workers AI is not configured. Other AI providers can continue operating.",
        };
      }
      const res = await this.generateText(modelId, {
        systemPrompt: "Respond briefly.",
        userPrompt: "Reply OK.",
        maxOutputTokens: 16,
      });
      return {
        ok: Boolean(res.text),
        latencyMs: Date.now() - start,
        httpStatus: 200,
        message: "Cloudflare Workers AI connected",
        sampleModel: modelId,
      };
    } catch (err: any) {
      const classified = err instanceof ProviderApiError ? err.classified : this.classifyError(null, String(err?.message || ""));
      return {
        ok: false,
        latencyMs: Date.now() - start,
        category: classified.category,
        httpStatus: classified.httpStatus,
        message: classified.message || "Workers AI test failed",
      };
    }
  }

  async generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const start = Date.now();
    if (this.hasBinding()) {
      const bindingTimeoutMs = Math.max(100, req.timeoutMs || 45000);
      let bindingTimer: ReturnType<typeof setTimeout> | undefined;
      let result: any;
      try {
        result = await Promise.race([
          this.config.workersAiBinding!.run(modelId, {
            messages: [
              ...(req.systemPrompt ? [{ role: "system", content: req.systemPrompt }] : []),
              { role: "user", content: req.userPrompt },
            ],
            max_tokens: req.maxOutputTokens || 2048,
          }),
          new Promise<never>((_, reject) => {
            bindingTimer = setTimeout(() => {
              reject(
                new ProviderApiError(
                  classifyHttpError(408, `Workers AI binding timed out after ${bindingTimeoutMs}ms`)
                )
              );
            }, bindingTimeoutMs);
          }),
        ]);
      } catch (err: any) {
        if (err instanceof ProviderApiError) throw err;
        throw new ProviderApiError(this.classifyError(null, String(err?.message || "Workers AI binding execution failed")));
      } finally {
        if (bindingTimer) clearTimeout(bindingTimer);
      }

      const text = String(
        result?.response ??
          result?.choices?.[0]?.message?.content ??
          ""
      );
      const rawFinish =
        result?.finish_reason ??
        result?.finishReason ??
        result?.choices?.[0]?.finish_reason ??
        result?.choices?.[0]?.finishReason ??
        null;
      const finishReason = rawFinish ? String(rawFinish) : null;
      const truncated =
        finishReason === "length" ||
        finishReason === "max_tokens" ||
        finishReason === "MAX_TOKENS";
      if (!text.trim()) {
        throw new ProviderApiError({
          category: truncated ? "output_truncated" : "empty_response",
          httpStatus: 200,
          retryable: true,
          skipModelImmediately: false,
          retryAfterSeconds: truncated ? 0 : 2,
          message: truncated
            ? "Workers AI binding truncated output before emitting text"
            : "Workers AI returned empty text",
        });
      }
      return {
        text,
        promptTokens: Number(result?.usage?.prompt_tokens || 0),
        completionTokens: Number(result?.usage?.completion_tokens || 0),
        totalTokens: Number(result?.usage?.total_tokens || 0),
        latencyMs: Date.now() - start,
        estimatedCostUsd: 0,
        isCostEstimated: true,
        finishReason,
        truncated,
      };
    }

    const rest = this.parseRestCredentials();
    if (!rest) {
      throw this.missingConfigError();
    }

    const { res, rawText: raw } = await fetchWithTimeoutAndSsrfCheck(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(rest.accountId)}/ai/run/${modelId}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({
          messages: [
            ...(req.systemPrompt ? [{ role: "system", content: req.systemPrompt }] : []),
            { role: "user", content: req.userPrompt },
          ],
          max_tokens: req.maxOutputTokens || 2048,
        }),
      },
      req.timeoutMs || 45000
    );
    if (!res.ok) throw new ProviderApiError(this.classifyError(res.status, raw, res.headers));
    const parsed = JSON.parse(raw) as {
      result?: {
        response?: string;
        finish_reason?: string;
        finishReason?: string;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        choices?: Array<{
          finish_reason?: string;
          finishReason?: string;
          message?: { content?: string };
        }>;
      };
    };
    const text = String(parsed.result?.response ?? parsed.result?.choices?.[0]?.message?.content ?? "");
    const rawFinish =
      parsed.result?.finish_reason ??
      parsed.result?.finishReason ??
      parsed.result?.choices?.[0]?.finish_reason ??
      parsed.result?.choices?.[0]?.finishReason ??
      null;
    const finishReason = rawFinish ? String(rawFinish) : null;
    const truncated =
      finishReason === "length" ||
      finishReason === "max_tokens" ||
      finishReason === "MAX_TOKENS";
    if (!text.trim()) {
      throw new ProviderApiError({
        category: truncated ? "output_truncated" : "empty_response",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: truncated ? 0 : 2,
        message: truncated
          ? "Workers AI REST API truncated output before emitting text"
          : "Workers AI REST API returned empty text",
      });
    }
    return {
      text,
      promptTokens: Number(parsed.result?.usage?.prompt_tokens || 0),
      completionTokens: Number(parsed.result?.usage?.completion_tokens || 0),
      totalTokens: Number(parsed.result?.usage?.total_tokens || 0),
      latencyMs: Date.now() - start,
      estimatedCostUsd: 0,
      isCostEstimated: true,
      finishReason,
      truncated,
    };
  }

  async generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest) {
    const raw = await this.generateText(modelId, {
      ...req,
      userPrompt: `${req.userPrompt}\n\nReturn ONLY valid JSON without markdown.`,
    });
    try {
      return { data: parseJsonSafely<T>(raw.text), raw };
    } catch (parseErr) {
      if (raw.truncated) {
        throw new ProviderApiError({
          category: "output_truncated",
          httpStatus: 200,
          retryable: true,
          skipModelImmediately: false,
          retryAfterSeconds: 0,
          message: `Workers AI structured output truncated (finishReason=${raw.finishReason || "length"})`,
        });
      }
      throw new ProviderApiError({
        category: "malformed_json",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 1,
        message: `Workers AI returned malformed JSON (${formatMalformedJsonDiagnostic(raw, parseErr)})`,
      });
    }
  }
}

export function createProviderAdapter(config: ProviderRuntimeConfig): AIProviderAdapter {
  switch (config.protocol) {
    case "gemini":
      return new GeminiAdapter(config);
    case "anthropic_messages":
      return new AnthropicAdapter(config);
    case "cloudflare_ai":
      return new CloudflareWorkersAIAdapter(config);
    case "openai_compatible":
    default:
      return new OpenAICompatibleAdapter(config);
  }
}
