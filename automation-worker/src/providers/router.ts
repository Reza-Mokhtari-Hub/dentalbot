import {
  AllProvidersUnavailableError,
  orchestrateAiTask,
  type AdapterFactory,
  type OrchestrationProgressEvent,
} from "../ai/orchestrator.ts";
import { selectModelCandidatesForTask } from "../ai/selection.ts";
import { classifyHttpError } from "./adapters.ts";
import type {
  D1DatabaseLike,
  GenerateTextRequest,
  GenerateTextResponse,
  ProviderHealthStatus,
  ProviderProtocol,
  TaskType,
  WorkerEnv,
} from "../types.ts";

export { AllProvidersUnavailableError, type AdapterFactory, type OrchestrationProgressEvent };

export interface RouteCandidate {
  routeId: string;
  providerId: string;
  providerSlug: string;
  providerName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  billingTier: string;
  encryptedApiKey: string | null;
  keyIv: string | null;
  modelId: string;
  priorityOrder: number;
  maxRetries: number;
  timeoutMs: number;
  isFreeTier: number | null;
  healthStatus: ProviderHealthStatus;
  cooldownUntil: string | null;
  selectionScore?: number;
}

export interface RoutedExecutionResult<T = string> {
  output: T;
  providerId: string;
  providerName: string;
  modelId: string;
  raw: GenerateTextResponse;
  failoversCount: number;
  preferenceMode?: "pinned" | "preferred" | "fallback" | null;
  preferenceRank?: number | null;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  skippedPreferredModels?: Array<{
    providerId: string;
    providerName: string;
    modelId: string;
    preferenceMode: "pinned" | "preferred" | "fallback";
    preferenceRank: number | null;
    reasonCode: string;
    reasonDetail: string;
  }>;
  isIndependentReview?: boolean;
}

export async function getEligibleRoutesForTask(
  db: D1DatabaseLike,
  taskType: TaskType | string,
  options?: { workersAiAvailable?: boolean }
): Promise<{
  freeOnlyMode: boolean;
  allowPaidFallback: boolean;
  routes: RouteCandidate[];
}> {
  const plan = await selectModelCandidatesForTask(db, taskType, {
    workersAiAvailable: options?.workersAiAvailable,
  });
  return {
    freeOnlyMode: plan.freeOnlyMode,
    allowPaidFallback: plan.allowPaidFallback,
    routes: plan.candidates.map((c) => ({
      routeId: c.routeId || `auto-${c.providerId}-${c.modelId}`,
      providerId: c.providerId,
      providerSlug: c.providerSlug,
      providerName: c.providerName,
      protocol: c.protocol,
      baseUrl: c.baseUrl,
      billingTier: c.billingTier,
      encryptedApiKey: c.encryptedApiKey,
      keyIv: c.keyIv,
      modelId: c.modelId,
      priorityOrder: c.priorityOrder,
      maxRetries: c.maxRetries,
      timeoutMs: c.timeoutMs,
      isFreeTier: c.isFreeTier,
      healthStatus: c.healthStatus,
      cooldownUntil: c.cooldownUntil,
      selectionScore: c.selectionScore,
    })),
  };
}

/**
 * Central AI entry point preserved for compatibility across pipeline & router.
 * All executions route through the central AI orchestration engine.
 */
export async function executeWithFailover<T = string>(params: {
  env: WorkerEnv;
  taskType: TaskType | string;
  jobId?: string;
  request: GenerateTextRequest;
  structured?: boolean;
  skipOutputValidation?: boolean;
  skipFailureHealthRecordingOnOutputError?: boolean;
  excludeModelKeys?: Set<string> | string[];
  preferExcludeModelKeys?: Set<string> | string[];
  adapterFactory?: AdapterFactory;
  sleepMs?: (ms: number) => Promise<void>;
  now?: Date;
  maxTotalDurationMs?: number;
  maxCandidatesToTry?: number;
  heartbeatIntervalMs?: number;
  onProgress?: (event: OrchestrationProgressEvent) => Promise<void> | void;
  shouldAbort?: () => Promise<{ abort: boolean; reason?: string }> | { abort: boolean; reason?: string };
}): Promise<RoutedExecutionResult<T>> {
  const res = await orchestrateAiTask<T>(params);
  return {
    output: res.output,
    providerId: res.providerId,
    providerName: res.providerName,
    modelId: res.modelId,
    raw: res.raw,
    failoversCount: res.failoversCount,
    preferenceMode: res.preferenceMode,
    preferenceRank: res.preferenceRank,
    fallbackUsed: res.fallbackUsed,
    fallbackReason: res.fallbackReason,
    skippedPreferredModels: res.skippedPreferredModels,
    isIndependentReview: res.isIndependentReview,
  };
}

export async function runWithStepTimeout<T>(
  promiseFactory: () => Promise<T>,
  timeoutMs: number,
  stepName: string
): Promise<T> {
  const effectiveMs = Math.max(200, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promiseFactory(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err: any = new Error(`Step "${stepName}" timed out after ${effectiveMs}ms`);
          err.code = "STEP_TIMEOUT";
          err.classified = classifyHttpError(408, err.message);
          reject(err);
        }, effectiveMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
