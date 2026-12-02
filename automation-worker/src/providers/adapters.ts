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

export interface AIProviderAdapter {
  getCapabilities(): ProviderCapabilities;
  listModels(): Promise<NormalizedModelInfo[]>;
  testConnection(modelId?: string): Promise<{ ok: boolean; latencyMs: number; message: string; sampleModel?: string }>;
  generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse>;
  generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest): Promise<{
    data: T;
    raw: GenerateTextResponse;
  }>;
  embedText?(modelId: string, texts: string[]): Promise<number[][]>;
  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError;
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
  return null;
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
  const retryAfterSeconds = parseRetryAfterSeconds(headers);

  if (httpStatus === 401 || lower.includes("invalid api key") || lower.includes("api_key_invalid") || lower.includes("unauthorized") || lower.includes("incorrect api key")) {
    return {
      category: "auth_invalid",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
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
      message: message || "Permission denied for provider credential",
    };
  }

  if (httpStatus === 402 || lower.includes("insufficient_quota") || lower.includes("insufficient credits") || lower.includes("credit balance") || lower.includes("payment required") || lower.includes("billing")) {
    return {
      category: "credits_exhausted",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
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
      message: message || "Monthly quota exhausted",
    };
  }

  if (
    (lower.includes("daily") || lower.includes("per day") || lower.includes("rpd") || lower.includes("tpd")) &&
    (httpStatus === 429 || lower.includes("quota") || lower.includes("limit") || lower.includes("exhausted"))
  ) {
    return {
      category: "daily_quota",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: retryAfterSeconds ?? 3600,
      message: message || "Daily quota exhausted",
    };
  }

  if (httpStatus === 429 || lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("resource_exhausted")) {
    // Distinguish short RPM limit vs daily quota when Retry-After > 600s
    const isLongCooldown = retryAfterSeconds !== null && retryAfterSeconds > 600;
    return {
      category: isLongCooldown ? "daily_quota" : "rate_limit",
      httpStatus,
      retryable: !isLongCooldown,
      skipModelImmediately: isLongCooldown,
      retryAfterSeconds: retryAfterSeconds ?? 30,
      message: message || "Rate limit reached",
    };
  }

  if (httpStatus === 404 || lower.includes("model not found") || lower.includes("does not exist") || lower.includes("model_not_found") || lower.includes("unsupported model")) {
    return {
      category: "model_unavailable",
      httpStatus,
      retryable: false,
      skipModelImmediately: true,
      retryAfterSeconds: null,
      message: message || "Requested model unavailable",
    };
  }

  if (lower.includes("timeout") || lower.includes("aborted") || httpStatus === 408 || httpStatus === 504) {
    return {
      category: "timeout",
      httpStatus,
      retryable: true,
      skipModelImmediately: false,
      retryAfterSeconds: 5,
      message: message || "Provider request timed out",
    };
  }

  if (httpStatus !== null && httpStatus >= 500) {
    return {
      category: "server_error",
      httpStatus,
      retryable: true,
      skipModelImmediately: false,
      retryAfterSeconds: 10,
      message: message || `Provider server error (${httpStatus})`,
    };
  }

  if (httpStatus === null) {
    return {
      category: "network_error",
      httpStatus: null,
      retryable: true,
      skipModelImmediately: false,
      retryAfterSeconds: 5,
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
): Promise<Response> {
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    // Disallow untrusted redirects to internal addresses
    const res = await fetch(checked.url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
    return res;
  } catch (err: any) {
    const msg = String(err?.message || err || "Network error");
    const isTimeout = msg.toLowerCase().includes("abort") || msg.toLowerCase().includes("timeout");
    throw new ProviderApiError(classifyHttpError(isTimeout ? 408 : null, msg));
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonSafely<T>(rawText: string): T {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  return JSON.parse(cleaned) as T;
}

// ---------------------------------------------------------------------------
// 1. GOOGLE GEMINI NATIVE ADAPTER
// ---------------------------------------------------------------------------
export class GeminiAdapter implements AIProviderAdapter {
  constructor(private readonly config: ProviderRuntimeConfig) {}

  getCapabilities(): ProviderCapabilities {
    return {
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: true,
      supportsUsageHeaders: false,
    };
  }

  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError {
    return classifyHttpError(httpStatus, message, headers);
  }

  async listModels(): Promise<NormalizedModelInfo[]> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const res = await fetchWithTimeoutAndSsrfCheck(`${base}/models?pageSize=100`, {
      method: "GET",
      headers: {
        "x-goog-api-key": this.config.apiKey,
      },
    }, 20000);

    const text = await res.text();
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
      normalized.push({
        modelId,
        displayName: String(m.displayName || modelId),
        contextWindow: typeof m.inputTokenLimit === "number" ? m.inputTokenLimit : null,
        maxOutputTokens: typeof m.outputTokenLimit === "number" ? m.outputTokenLimit : null,
        inputModalities: lower.includes("vision") || lower.includes("gemini-2") || lower.includes("gemini-3") || lower.includes("gemini-4") ? ["text", "image"] : ["text"],
        outputModalities: lower.includes("image") ? ["text", "image"] : ["text"],
        supportsJson: supportsGen ? true : null,
        supportsTools: supportsGen ? true : null,
        supportsReasoning: typeof m.thinking === "boolean" ? m.thinking : lower.includes("pro") || lower.includes("neon") || lower.includes("carbon") || lower.includes("hydrogen") ? true : null,
        supportsVision: lower.includes("gemini-3") || lower.includes("gemini-4") || lower.includes("gemini-2.5") ? true : null,
        supportsEmbeddings: supportsEmbed,
        isFreeTier: this.config.billingTier === "free_tier" && !lower.includes("carbon") && !lower.includes("neon") && !lower.includes("argon") ? true : null,
        pricingSummary: "Unknown (check ai.google.dev/pricing)",
      });
    }
    return normalized;
  }

  async testConnection(modelId = "gemini-4-hydrogen") {
    const start = Date.now();
    try {
      const models = await this.listModels();
      const targetModel = models.find((m) => m.modelId === modelId)?.modelId || models.find((m) => !m.supportsEmbeddings)?.modelId || modelId;
      const out = await this.generateText(targetModel, {
        systemPrompt: "Respond briefly.",
        userPrompt: "Reply with OK.",
        maxOutputTokens: 16,
        timeoutMs: 15000,
      });
      return {
        ok: Boolean(out.text),
        latencyMs: Date.now() - start,
        message: `Connected cleanly (${models.length} models discovered)`,
        sampleModel: targetModel,
      };
    } catch (err: any) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err?.message || "Connection test failed",
      };
    }
  }

  async generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const start = Date.now();
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const cleanModel = modelId.replace(/^models\//, "");

    const generationConfig: Record<string, unknown> = {};
    if (req.jsonMode) {
      generationConfig.responseMimeType = "application/json";
    }
    if (req.maxOutputTokens) {
      generationConfig.maxOutputTokens = req.maxOutputTokens;
    }

    const body: Record<string, unknown> = {
      contents: [{ role: "user", parts: [{ text: req.userPrompt }] }],
      generationConfig,
    };
    if (req.systemPrompt) {
      body.systemInstruction = { parts: [{ text: req.systemPrompt }] };
    }

    const res = await fetchWithTimeoutAndSsrfCheck(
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

    const rawText = await res.text();
    if (!res.ok) {
      throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
    }

    const parsed = JSON.parse(rawText) as Record<string, any>;
    const candidateText =
      parsed.candidates?.[0]?.content?.parts
        ?.map((p: any) => p?.text || "")
        .join("") || "";

    if (!candidateText.trim()) {
      throw new ProviderApiError({
        category: "invalid_response",
        httpStatus: res.status,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 2,
        message: "Gemini returned empty response text",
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
    };
  }

  async generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest) {
    const raw = await this.generateText(modelId, { ...req, jsonMode: true });
    try {
      const data = parseJsonSafely<T>(raw.text);
      return { data, raw };
    } catch {
      throw new ProviderApiError({
        category: "invalid_response",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 1,
        message: "Model returned invalid JSON structure",
      });
    }
  }

  async embedText(modelId: string, texts: string[]): Promise<number[][]> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const cleanModel = modelId.replace(/^models\//, "");
    const vectors: number[][] = [];
    for (const t of texts) {
      const res = await fetchWithTimeoutAndSsrfCheck(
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
      const raw = await res.text();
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
  constructor(private readonly config: ProviderRuntimeConfig) {}

  getCapabilities(): ProviderCapabilities {
    return {
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: true,
      supportsUsageHeaders: true,
    };
  }

  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError {
    return classifyHttpError(httpStatus, message, headers);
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
    const res = await fetchWithTimeoutAndSsrfCheck(
      `${base}/models`,
      {
        method: "GET",
        headers: this.buildHeaders(),
      },
      20000
    );
    const rawText = await res.text();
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
      const chosen = modelId || models.find((m) => !m.supportsEmbeddings && (m.isFreeTier !== false))?.modelId || models[0]?.modelId;
      if (!chosen) {
        return { ok: true, latencyMs: Date.now() - start, message: "Authenticated, but model catalog returned empty list" };
      }
      const res = await this.generateText(chosen, {
        systemPrompt: "Respond briefly.",
        userPrompt: "Reply with OK.",
        maxOutputTokens: 16,
        timeoutMs: 15000,
      });
      return {
        ok: Boolean(res.text),
        latencyMs: Date.now() - start,
        message: `Connected (${models.length} models discovered)`,
        sampleModel: chosen,
      };
    } catch (err: any) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err?.message || "Connection test failed",
      };
    }
  }

  async generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const start = Date.now();
    const base = this.config.baseUrl.replace(/\/+$/, "");

    const body: Record<string, unknown> = {
      model: modelId,
      messages: [
        ...(req.systemPrompt ? [{ role: "system", content: req.systemPrompt }] : []),
        { role: "user", content: req.userPrompt },
      ],
    };
    if (typeof req.temperature === "number") body.temperature = req.temperature;
    if (typeof req.maxOutputTokens === "number") body.max_tokens = req.maxOutputTokens;
    if (req.jsonMode) body.response_format = { type: "json_object" };

    const res = await fetchWithTimeoutAndSsrfCheck(
      `${base}/chat/completions`,
      {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
      },
      req.timeoutMs || 45000
    );

    const rawText = await res.text();
    if (!res.ok) {
      throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
    }

    const parsed = JSON.parse(rawText) as Record<string, any>;
    const content = String(parsed.choices?.[0]?.message?.content || "");
    if (!content.trim()) {
      throw new ProviderApiError({
        category: "invalid_response",
        httpStatus: res.status,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 2,
        message: "Provider returned empty completion",
      });
    }

    const usage = parsed.usage || {};
    const promptTokens = Number(usage.prompt_tokens || 0);
    const completionTokens = Number(usage.completion_tokens || 0);
    const totalTokens = Number(usage.total_tokens || promptTokens + completionTokens);

    return {
      text: content,
      promptTokens,
      completionTokens,
      totalTokens,
      latencyMs: Date.now() - start,
      estimatedCostUsd: Number(usage.cost || 0),
      isCostEstimated: !usage.cost,
      observedRemainingRequests: parseIntHeader(res.headers, ["x-ratelimit-remaining-requests"]),
      observedRemainingTokens: parseIntHeader(res.headers, ["x-ratelimit-remaining-tokens"]),
      observedResetAt: res.headers.get("x-ratelimit-reset-requests") || null,
    };
  }

  async generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest) {
    const raw = await this.generateText(modelId, { ...req, jsonMode: true });
    try {
      const data = parseJsonSafely<T>(raw.text);
      return { data, raw };
    } catch {
      throw new ProviderApiError({
        category: "invalid_response",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 1,
        message: "Model returned malformed JSON output",
      });
    }
  }

  async embedText(modelId: string, texts: string[]): Promise<number[][]> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const res = await fetchWithTimeoutAndSsrfCheck(
      `${base}/embeddings`,
      {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ model: modelId, input: texts }),
      },
      20000
    );
    const raw = await res.text();
    if (!res.ok) throw new ProviderApiError(this.classifyError(res.status, raw, res.headers));
    const data = JSON.parse(raw) as { data?: Array<{ embedding: number[] }> };
    return Array.isArray(data.data) ? data.data.map((d) => d.embedding) : [];
  }
}

// ---------------------------------------------------------------------------
// 3. ANTHROPIC MESSAGES API ADAPTER
// ---------------------------------------------------------------------------
export class AnthropicAdapter implements AIProviderAdapter {
  constructor(private readonly config: ProviderRuntimeConfig) {}

  getCapabilities(): ProviderCapabilities {
    return {
      supportsModelDiscovery: true,
      supportsJsonMode: false,
      supportsEmbeddings: false,
      supportsUsageHeaders: true,
    };
  }

  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError {
    return classifyHttpError(httpStatus, message, headers);
  }

  async listModels(): Promise<NormalizedModelInfo[]> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const res = await fetchWithTimeoutAndSsrfCheck(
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
    const rawText = await res.text();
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
      const target = modelId || models[0]?.modelId || "claude-sonnet-4-20250514";
      const res = await this.generateText(target, {
        systemPrompt: "Respond briefly.",
        userPrompt: "Reply with OK.",
        maxOutputTokens: 16,
        timeoutMs: 15000,
      });
      return {
        ok: Boolean(res.text),
        latencyMs: Date.now() - start,
        message: `Connected (${models.length} Anthropic models discovered)`,
        sampleModel: target,
      };
    } catch (err: any) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err?.message || "Connection test failed",
      };
    }
  }

  async generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const start = Date.now();
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const res = await fetchWithTimeoutAndSsrfCheck(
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
          messages: [{ role: "user", content: req.userPrompt }],
        }),
      },
      req.timeoutMs || 45000
    );

    const rawText = await res.text();
    if (!res.ok) throw new ProviderApiError(this.classifyError(res.status, rawText, res.headers));
    const parsed = JSON.parse(rawText) as Record<string, any>;
    const text = Array.isArray(parsed.content)
      ? parsed.content.map((c: any) => (c.type === "text" ? c.text : "")).join("")
      : "";
    if (!text.trim()) {
      throw new ProviderApiError({
        category: "invalid_response",
        httpStatus: res.status,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 2,
        message: "Anthropic returned empty content",
      });
    }
    const promptTokens = Number(parsed.usage?.input_tokens || 0);
    const completionTokens = Number(parsed.usage?.output_tokens || 0);
    return {
      text,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      latencyMs: Date.now() - start,
      estimatedCostUsd: 0,
      isCostEstimated: true,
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
    } catch {
      throw new ProviderApiError({
        category: "invalid_response",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 1,
        message: "Anthropic returned invalid JSON",
      });
    }
  }
}

// ---------------------------------------------------------------------------
// 4. CLOUDFLARE WORKERS AI ADAPTER (Binding + Catalog REST fallback)
// ---------------------------------------------------------------------------
export class CloudflareWorkersAIAdapter implements AIProviderAdapter {
  constructor(private readonly config: ProviderRuntimeConfig) {}

  getCapabilities(): ProviderCapabilities {
    return {
      supportsModelDiscovery: true,
      supportsJsonMode: true,
      supportsEmbeddings: true,
      supportsUsageHeaders: false,
    };
  }

  classifyError(httpStatus: number | null, message: string, headers?: Headers): ClassifiedProviderError {
    return classifyHttpError(httpStatus, message, headers);
  }

  async listModels(): Promise<NormalizedModelInfo[]> {
    // Cloudflare Workers AI catalog requires account ID or curated binding catalog when token not provided
    if (this.config.apiKey && this.config.apiKey.includes(":")) {
      const [accountId, token] = this.config.apiKey.split(":", 2);
      const res = await fetchWithTimeoutAndSsrfCheck(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        },
        20000
      );
      if (res.ok) {
        const data = (await res.json()) as { result?: Array<Record<string, any>> };
        return (data.result || []).map((m) => ({
          modelId: String(m.name),
          displayName: String(m.name),
          contextWindow: null,
          maxOutputTokens: null,
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportsJson: null,
          supportsTools: null,
          supportsReasoning: null,
          supportsVision: String(m.task?.name || "").toLowerCase().includes("image"),
          supportsEmbeddings: String(m.task?.name || "").toLowerCase().includes("embedding"),
          isFreeTier: null,
          pricingSummary: "10,000 Neurons/day free; Workers Paid beyond quota",
        }));
      }
    }

    if (!this.config.workersAiBinding) {
      throw new ProviderApiError({
        category: "auth_invalid",
        httpStatus: 401,
        retryable: false,
        skipModelImmediately: true,
        retryAfterSeconds: null,
        message: "Cloudflare Workers AI requires either env.AI binding or accountId:apiToken credential.",
      });
    }

    return [
      {
        modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        displayName: "Llama 3.3 70B Instruct (Workers AI)",
        contextWindow: null,
        maxOutputTokens: null,
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsJson: true,
        supportsTools: true,
        supportsReasoning: null,
        supportsVision: false,
        supportsEmbeddings: false,
        isFreeTier: null,
        pricingSummary: "Workers AI Neurons quota",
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
        isFreeTier: null,
        pricingSummary: "Workers AI Neurons quota",
      },
    ];
  }

  async testConnection(modelId = "@cf/meta/llama-3.3-70b-instruct-fp8-fast") {
    const start = Date.now();
    try {
      if (!this.config.workersAiBinding && !this.config.apiKey.includes(":")) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: "Cloudflare AI binding is not attached and accountId:token is not configured.",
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
        message: "Cloudflare Workers AI connected",
        sampleModel: modelId,
      };
    } catch (err: any) {
      return { ok: false, latencyMs: Date.now() - start, message: err?.message || "Workers AI test failed" };
    }
  }

  async generateText(modelId: string, req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const start = Date.now();
    if (this.config.workersAiBinding) {
      const result = (await this.config.workersAiBinding.run(modelId, {
        messages: [
          ...(req.systemPrompt ? [{ role: "system", content: req.systemPrompt }] : []),
          { role: "user", content: req.userPrompt },
        ],
        max_tokens: req.maxOutputTokens || 2048,
      })) as { response?: string };
      const text = String(result?.response || "");
      if (!text.trim()) {
        throw new ProviderApiError({
          category: "invalid_response",
          httpStatus: 200,
          retryable: true,
          skipModelImmediately: false,
          retryAfterSeconds: 2,
          message: "Workers AI returned empty text",
        });
      }
      return {
        text,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - start,
        estimatedCostUsd: 0,
        isCostEstimated: true,
      };
    }

    if (!this.config.apiKey.includes(":")) {
      throw new ProviderApiError({
        category: "auth_invalid",
        httpStatus: 401,
        retryable: false,
        skipModelImmediately: true,
        retryAfterSeconds: null,
        message: "Workers AI credentials missing",
      });
    }

    const [accountId, token] = this.config.apiKey.split(":", 2);
    const res = await fetchWithTimeoutAndSsrfCheck(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${modelId}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          messages: [
            ...(req.systemPrompt ? [{ role: "system", content: req.systemPrompt }] : []),
            { role: "user", content: req.userPrompt },
          ],
        }),
      },
      req.timeoutMs || 45000
    );
    const raw = await res.text();
    if (!res.ok) throw new ProviderApiError(this.classifyError(res.status, raw, res.headers));
    const parsed = JSON.parse(raw) as { result?: { response?: string } };
    const text = String(parsed.result?.response || "");
    return {
      text,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      latencyMs: Date.now() - start,
      estimatedCostUsd: 0,
      isCostEstimated: true,
    };
  }

  async generateStructuredOutput<T = Record<string, unknown>>(modelId: string, req: GenerateTextRequest) {
    const raw = await this.generateText(modelId, {
      ...req,
      userPrompt: `${req.userPrompt}\n\nReturn ONLY valid JSON without markdown.`,
    });
    try {
      return { data: parseJsonSafely<T>(raw.text), raw };
    } catch {
      throw new ProviderApiError({
        category: "invalid_response",
        httpStatus: 200,
        retryable: true,
        skipModelImmediately: false,
        retryAfterSeconds: 1,
        message: "Workers AI returned malformed JSON",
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
