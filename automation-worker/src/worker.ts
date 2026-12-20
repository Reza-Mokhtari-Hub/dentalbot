import { ensureWorkerRuntimeSchemaAndPrompt } from "./db/d1.ts";
import { runArticleJobPipeline } from "./jobs/pipeline.ts";
import { handleWorkerRequest, runScheduledCronTick } from "./router.ts";
import type { WorkerEnv } from "./types.ts";

export interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface CfScheduledController {
  cron: string;
  scheduledTime: number;
  noRetry?(): void;
}

export interface CfQueueMessage<T = unknown> {
  id: string;
  body: T;
  ack(): void;
  retry(): void;
}

export interface CfMessageBatch<T = unknown> {
  queue: string;
  messages: CfQueueMessage<T>[];
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: CfExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
      await ensureWorkerRuntimeSchemaAndPrompt(env.DB, { dentalfyBaseUrl: env.DENTALFY_BASE_URL }).catch((err) => {
        console.error(JSON.stringify({ event: "WORKER_FETCH_SCHEMA_HEAL_ERROR", error: String(err) }));
      });
      return handleWorkerRequest(request, env, {
        waitUntil: (promise) => ctx.waitUntil(promise),
      });
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Dentalfy AI Editorial Automation Worker", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },

  async scheduled(_controller: CfScheduledController, env: WorkerEnv, ctx: CfExecutionContext): Promise<void> {
    await ensureWorkerRuntimeSchemaAndPrompt(env.DB, { dentalfyBaseUrl: env.DENTALFY_BASE_URL }).catch((err) => {
      console.error(JSON.stringify({ event: "WORKER_CRON_SCHEMA_HEAL_ERROR", error: String(err) }));
    });
    ctx.waitUntil(runScheduledCronTick(env, new Date()));
  },

  async queue(batch: CfMessageBatch<{ jobId?: string; continuationOfStep?: string; queueId?: string | null; hop?: number }>, env: WorkerEnv): Promise<void> {
    await ensureWorkerRuntimeSchemaAndPrompt(env.DB, { dentalfyBaseUrl: env.DENTALFY_BASE_URL }).catch((err) => {
      console.error(JSON.stringify({ event: "WORKER_QUEUE_SCHEMA_HEAL_ERROR", error: String(err) }));
    });
    for (const msg of batch.messages) {
      const jobId = msg.body?.jobId;
      if (!jobId) {
        msg.ack();
        continue;
      }
      try {
        await runArticleJobPipeline({
          env,
          jobId,
          maxStepsPerInvocation: 2,
          maxInvocationDurationMs: 55_000,
          triggerSource: "cloudflare_queue",
          queueRecordId: msg.body?.queueId || null,
        });
        msg.ack();
      } catch (err) {
        console.error(JSON.stringify({ event: "QUEUE_CONSUMER_ERROR", jobId, error: String(err) }));
        msg.retry();
      }
    }
  },
};
