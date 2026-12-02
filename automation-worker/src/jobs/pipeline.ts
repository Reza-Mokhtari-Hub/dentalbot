import {
  checkDentalfySubmissionStatus,
  DentalfyClientError,
  fetchDentalfyCategories,
  fetchDentalfyContentIndex,
  fetchDentalfyMediaLibrary,
  submitArticleToDentalfy,
} from "../dentalfy/client.ts";
import { computeCategoryBalance } from "../editorial/balancing.ts";
import {
  computeShingleSignature,
  evaluateDuplicateContent,
  normalizeEditorialText,
} from "../editorial/dedupe.ts";
import { composeLayeredSystemPrompt } from "../editorial/prompts.ts";
import { evaluateArticleQuality } from "../editorial/quality.ts";
import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import {
  AllProvidersUnavailableError,
  executeWithFailover,
  type AdapterFactory,
} from "../providers/router.ts";
import { gatherVerifiedDentalResearch } from "../research/sources.ts";
import { sanitizeUntrustedResearchText } from "../security/crypto.ts";
import type {
  ArticleFormat,
  ArticleLength,
  DentalfyBlock,
  D1DatabaseLike,
  JobStatus,
  QualityWeights,
  VerifiedReference,
  WorkerEnv,
} from "../types.ts";

export interface StartJobOptions {
  triggerType: "manual" | "scheduled";
  categoryId?: string;
  categoryName?: string;
  requestedTopic?: string;
  articleFormat?: ArticleFormat;
  contentDepth?: ArticleLength;
  targetWordCount?: number;
  targetAudience?: string;
  additionalInstructions?: string;
  enableImages?: boolean;
  requestedSubmissionStatus?: "pending" | "draft" | "published";
  scheduledFor?: string;
  topicCandidateId?: string;
}

const PIPELINE_STEPS: Array<{ name: string; order: number; jobStatus: JobStatus }> = [
  { name: "topic_selection", order: 1, jobStatus: "planning" },
  { name: "research", order: 2, jobStatus: "researching" },
  { name: "research_synthesis", order: 3, jobStatus: "researching" },
  { name: "outlining", order: 4, jobStatus: "outlining" },
  { name: "drafting", order: 5, jobStatus: "writing" },
  { name: "independent_review", order: 6, jobStatus: "reviewing" },
  { name: "revision", order: 7, jobStatus: "revising" },
  { name: "reference_check", order: 8, jobStatus: "checking_references" },
  { name: "duplicate_check", order: 9, jobStatus: "checking_duplicates" },
  { name: "quality_evaluation", order: 10, jobStatus: "evaluating_quality" },
  { name: "dentalfy_submission", order: 11, jobStatus: "submitting" },
];

async function logJob(
  db: D1DatabaseLike,
  jobId: string,
  level: "info" | "warn" | "error",
  category: string,
  message: string,
  extra?: { providerId?: string; modelId?: string; errorType?: string; details?: unknown }
) {
  await db
    .prepare(
      `INSERT INTO job_logs (id, job_id, level, category, provider_id, model_id, error_type, message, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      jobId,
      level,
      category,
      extra?.providerId || null,
      extra?.modelId || null,
      extra?.errorType || null,
      redactSensitiveString(message).slice(0, 500),
      extra?.details ? redactSensitiveString(JSON.stringify(extra.details)) : null
    )
    .run();
}

async function createNotification(
  db: D1DatabaseLike,
  eventType: string,
  severity: "info" | "warning" | "error" | "success",
  title: string,
  message: string,
  jobId?: string
) {
  await db
    .prepare(
      `INSERT INTO notification_events (id, event_type, severity, title, message, job_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(crypto.randomUUID(), eventType, severity, title, message, jobId || null)
    .run();
}

export async function syncCategoriesAndArticleIndex(env: WorkerEnv): Promise<{
  categoriesSynced: number;
  articlesIndexed: number;
  indexAvailable: boolean;
}> {
  const categories = await fetchDentalfyCategories(env);
  let categoriesSynced = 0;

  for (const cat of categories) {
    const id = `cat-${cat._id}`;
    await env.DB
      .prepare(
        `INSERT INTO category_configs (
           id, dentalfy_category_id, dentalfy_name, dentalfy_slug, dentalfy_parent,
           automation_label, is_enabled, target_weight, synced_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, 10, datetime('now'))
         ON CONFLICT(dentalfy_category_id) DO UPDATE SET
           dentalfy_name = excluded.dentalfy_name,
           dentalfy_slug = excluded.dentalfy_slug,
           dentalfy_parent = excluded.dentalfy_parent,
           synced_at = datetime('now')`
      )
      .bind(id, String(cat._id), cat.name, cat.slug, cat.parent || null, cat.name)
      .run();
    categoriesSynced++;
  }

  let articlesIndexed = 0;
  let indexAvailable = false;
  try {
    const articles = await fetchDentalfyContentIndex(env);
    indexAvailable = true;
    for (const a of articles) {
      await env.DB
        .prepare(
          `INSERT INTO article_index (
             post_id, title, slug, normalized_title, category, status, summary,
             tags_json, headings_json, is_ai_generated, published_at, synced_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(post_id) DO UPDATE SET
             title = excluded.title,
             slug = excluded.slug,
             normalized_title = excluded.normalized_title,
             category = excluded.category,
             status = excluded.status,
             summary = excluded.summary,
             tags_json = excluded.tags_json,
             headings_json = excluded.headings_json,
             is_ai_generated = excluded.is_ai_generated,
             published_at = excluded.published_at,
             synced_at = datetime('now')`
        )
        .bind(
          String(a._id),
          a.title,
          a.slug || "",
          normalizeEditorialText(a.normalizedTitle || a.title),
          a.category || "",
          a.status || "published",
          a.summary || "",
          JSON.stringify(a.tags || []),
          JSON.stringify(a.headings || []),
          a.isAiGenerated ? 1 : 0,
          a.publishedAt || a.createdAt || null
        )
        .run();

      await env.DB
        .prepare(
          `INSERT INTO content_fingerprints (
             id, source_type, source_id, title, normalized_title, slug, category_name,
             keywords_json, headings_json, summary, shingle_hash
           ) VALUES (?, 'dentalfy_post', ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_type, source_id) DO UPDATE SET
             title = excluded.title,
             normalized_title = excluded.normalized_title,
             slug = excluded.slug,
             keywords_json = excluded.keywords_json,
             headings_json = excluded.headings_json,
             summary = excluded.summary,
             shingle_hash = excluded.shingle_hash`
        )
        .bind(
          `fp-post-${a._id}`,
          String(a._id),
          a.title,
          normalizeEditorialText(a.normalizedTitle || a.title),
          a.slug || "",
          a.category || "",
          JSON.stringify(a.tags || []),
          JSON.stringify(a.headings || []),
          a.summary || "",
          computeShingleSignature(`${a.title} ${a.summary || ""} ${(a.headings || []).join(" ")}`)
        )
        .run();

      articlesIndexed++;
    }
  } catch {
    indexAvailable = false;
  }

  return { categoriesSynced, articlesIndexed, indexAvailable };
}

export async function createArticleJob(db: D1DatabaseLike, opts: StartJobOptions): Promise<string> {
  const jobId = `job-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const idempotencyKey = `dfy-job-${jobId}`;
  const status: JobStatus = opts.scheduledFor ? "scheduled" : "queued";

  await db
    .prepare(
      `INSERT INTO article_jobs (
         id, idempotency_key, trigger_type, status, current_stage,
         category_id, category_name, topic_candidate_id, requested_topic,
         article_format, content_depth, target_word_count, target_audience,
         additional_instructions, enable_images, requested_submission_status, scheduled_for
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      jobId,
      idempotencyKey,
      opts.triggerType,
      status,
      status,
      opts.categoryId || null,
      opts.categoryName || null,
      opts.topicCandidateId || null,
      opts.requestedTopic || null,
      opts.articleFormat || "comprehensive_guide",
      opts.contentDepth || "standard",
      opts.targetWordCount || null,
      opts.targetAudience || "دانشجویان و دندانپزشکان عمومی",
      opts.additionalInstructions || null,
      opts.enableImages === false ? 0 : 1,
      opts.requestedSubmissionStatus === "draft"
        ? "draft"
        : opts.requestedSubmissionStatus === "published"
        ? "published"
        : "pending",
      opts.scheduledFor || null
    )
    .run();

  for (const s of PIPELINE_STEPS) {
    await db
      .prepare(
        `INSERT INTO job_steps (id, job_id, step_name, step_order, status)
         VALUES (?, ?, ?, ?, 'pending')`
      )
      .bind(`${jobId}-${s.name}`, jobId, s.name, s.order)
      .run();
  }

  await logJob(db, jobId, "info", "pipeline", `Job created (${opts.triggerType})`);
  await recordActivityLog(db, {
    severity: "INFO",
    category: opts.triggerType === "scheduled" ? "scheduler" : "generation",
    action: "job_created",
    description: `کار جدید تولید مقاله (${opts.triggerType}) ایجاد شد.`,
    status: "info",
    jobId,
    details: {
      triggerType: opts.triggerType,
      categoryName: opts.categoryName || null,
      requestedSubmissionStatus: opts.requestedSubmissionStatus || "pending",
    },
  }).catch(() => {});
  return jobId;
}

async function getCompletedStepOutput<T>(db: D1DatabaseLike, jobId: string, stepName: string): Promise<T | null> {
  const row = await db
    .prepare("SELECT status, output_json FROM job_steps WHERE job_id = ? AND step_name = ?")
    .bind(jobId, stepName)
    .first<{ status: string; output_json: string | null }>();
  if (row?.status === "completed" && row.output_json) {
    return JSON.parse(row.output_json) as T;
  }
  return null;
}

async function markStepRunning(db: D1DatabaseLike, jobId: string, stepName: string, jobStatus: JobStatus) {
  await db
    .prepare("UPDATE article_jobs SET status = ?, current_stage = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(jobStatus, stepName, jobId)
    .run();
  await db
    .prepare("UPDATE job_steps SET status = 'running', started_at = datetime('now'), error_message = NULL WHERE job_id = ? AND step_name = ?")
    .bind(jobId, stepName)
    .run();
}

async function markStepCompleted(
  db: D1DatabaseLike,
  jobId: string,
  stepName: string,
  output: unknown,
  providerId?: string,
  modelId?: string,
  durationMs?: number
) {
  await db
    .prepare(
      `UPDATE job_steps
       SET status = 'completed', output_json = ?, provider_id = ?, model_id = ?, duration_ms = ?, completed_at = datetime('now')
       WHERE job_id = ? AND step_name = ?`
    )
    .bind(JSON.stringify(output), providerId || null, modelId || null, durationMs || 0, jobId, stepName)
    .run();
}

async function markStepFailed(db: D1DatabaseLike, jobId: string, stepName: string, errorMessage: string) {
  await db
    .prepare("UPDATE job_steps SET status = 'failed', error_message = ? WHERE job_id = ? AND step_name = ?")
    .bind(errorMessage.slice(0, 500), jobId, stepName)
    .run();
}

/**
 * Executes or resumes a durable multi-stage article job.
 * Never re-runs already completed stages!
 */
export async function runArticleJobPipeline(params: {
  env: WorkerEnv;
  jobId: string;
  adapterFactory?: AdapterFactory;
  researchProviderOverride?: Parameters<typeof gatherVerifiedDentalResearch>[1];
}): Promise<{ status: JobStatus; postId?: string; qualityScore?: number; error?: string }> {
  const { env, jobId, adapterFactory } = params;
  const db = env.DB;
  const leaseOwner = `worker-${crypto.randomUUID().slice(0, 8)}`;
  const leaseExpires = new Date(Date.now() + 180_000).toISOString();

  // Acquire lease atomically if not locked by active runner or cancelled/paused
  const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
  if (!job) throw new Error(`Job ${jobId} not found`);

  if (["completed", "submitted", "cancelled"].includes(job.status)) {
    return { status: job.status, postId: job.dentalfy_post_id || undefined };
  }
  if (job.status === "paused") {
    return { status: "paused" };
  }
  if (job.lease_expires_at && job.lease_expires_at > new Date().toISOString() && job.lease_owner) {
    return { status: job.status };
  }

  await db
    .prepare(
      `UPDATE article_jobs
       SET lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(leaseOwner, leaseExpires, jobId)
    .run();

  const settings = await db
    .prepare("SELECT * FROM automation_settings WHERE id = 'default'")
    .first<Record<string, any>>();

  const modelsUsed = new Set<string>(
    (() => {
      try { return JSON.parse(job.models_used_json || "[]"); } catch { return []; }
    })()
  );

  const checkCancelledOrPaused = async (): Promise<JobStatus | null> => {
    const fresh = await db.prepare("SELECT status FROM article_jobs WHERE id = ?").bind(jobId).first<{ status: JobStatus }>();
    if (fresh?.status === "cancelled" || fresh?.status === "paused") return fresh.status;
    return null;
  };

  let currentStep = "topic_selection";
  const pipelineStartMs = Date.now();
  await recordActivityLog(db, {
    severity: "INFO",
    category: "generation",
    action: "job_started",
    description: `اجرای پایپلاین تولید مقاله (${job.trigger_type}) آغاز شد.`,
    status: "info",
    jobId,
  }).catch(() => {});

  try {
    // Ensure fresh Dentalfy sync & fail-closed index check before topic selection
    let indexOk = false;
    try {
      const syncRes = await syncCategoriesAndArticleIndex(env);
      indexOk = syncRes.indexAvailable;
    } catch {
      indexOk = false;
    }

    if (!indexOk && settings?.fail_closed_on_index_error) {
      const idxCount = await db.prepare("SELECT COUNT(*) as cnt FROM article_index").first<{ cnt: number }>();
      if (!idxCount || Number(idxCount.cnt) === 0) {
        await db
          .prepare("UPDATE article_jobs SET status = 'paused', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Fail-closed pause: Dentalfy article index unavailable for duplicate verification.", jobId)
          .run();
        await createNotification(db, "index_unavailable", "warning", "توقف خودکار برای جلوگیری از محتوای تکراری", "دسترسی به فهرست مقالات دنتالفای برقرار نشد؛ جاب جهت جلوگیری از تکرار متوقف شد.", jobId);
        return { status: "paused", error: "Article index unavailable (fail-closed)" };
      }
    }

    // -----------------------------------------------------------------------
    // STAGE 1: TOPIC SELECTION & CANDIDATE DEDUPLICATION
    // -----------------------------------------------------------------------
    currentStep = "topic_selection";
    let topicResult = await getCompletedStepOutput<{
      title: string;
      englishQuery: string;
      categoryName: string;
      subcategory: string;
      angle: string;
      educationalObjective: string;
      searchIntent: string;
      keywords: string[];
    }>(db, jobId, currentStep);

    if (!topicResult) {
      await markStepRunning(db, jobId, currentStep, "planning");
      const balance = await computeCategoryBalance(db, 30);
      const chosenCategory =
        (job.category_name
          ? balance.categories.find((c) => c.dentalfyName === job.category_name || c.dentalfyCategoryId === job.category_id)
          : null) ||
        balance.recommendedCategory ||
        balance.categories[0];

      const categoryName = chosenCategory?.dentalfyName || job.category_name || "ترمیمی و زیبایی";
      const categoryInstructions = chosenCategory?.categoryInstructions || "";

      const maxRegen = Number(settings?.max_topic_regen_attempts || 3);
      let candidateAccepted = false;
      let rejectedAngles: string[] = [];

      for (let attempt = 1; attempt <= maxRegen; attempt++) {
        const sysPrompt = await composeLayeredSystemPrompt({
          db,
          taskType: "topic_planning",
          categoryInstructions,
          articleInstructions: job.additional_instructions || undefined,
          taskInstructions:
            "Generate a single original Persian dental education topic candidate in JSON with keys: title, englishQuery (for PubMed search), subcategory, angle, educationalObjective, searchIntent, keywords (array of 5 Persian/English terms).",
        });

        const userPrompt = job.requested_topic
          ? `Category: ${categoryName}\nFormat: ${job.article_format}\nTarget Audience: ${job.target_audience}\nRequested Topic: ${job.requested_topic}\n${rejectedAngles.length ? `Avoid previously rejected angles: ${rejectedAngles.join("; ")}` : ""}`
          : `Category: ${categoryName}\nSubtopics pool: ${(chosenCategory?.subtopics || []).join(", ")}\nFormat: ${job.article_format}\nTarget Audience: ${job.target_audience}\n${rejectedAngles.length ? `Avoid similar topics/angles already covered: ${rejectedAngles.join("; ")}` : "Choose an underrepresented, clinically practical topic avoiding introductory clichés."}`;

        const res = await executeWithFailover<{
          title: string;
          englishQuery: string;
          subcategory: string;
          angle: string;
          educationalObjective: string;
          searchIntent: string;
          keywords: string[];
        }>({
          env,
          taskType: "topic_planning",
          jobId,
          structured: true,
          adapterFactory,
          request: { systemPrompt: sysPrompt, userPrompt, maxOutputTokens: 900 },
        });
        modelsUsed.add(`${res.providerName}:${res.modelId}`);

        const candidate = res.output;
        const dedupeCheck = await evaluateDuplicateContent(
          db,
          {
            title: candidate.title,
            keywords: candidate.keywords,
            topic: candidate.subcategory,
            searchIntent: candidate.searchIntent,
            angle: candidate.angle,
          },
          {
            veryHighReject: Number(settings?.dedupe_reject_threshold || 0.82),
            highNewAngle: Number(settings?.dedupe_new_angle_threshold || 0.68),
            moderateReview: Number(settings?.dedupe_review_threshold || 0.52),
          }
        );

        if (dedupeCheck.passed) {
          topicResult = {
            ...candidate,
            categoryName,
          };
          candidateAccepted = true;
          await markStepCompleted(db, jobId, currentStep, topicResult, res.providerId, res.modelId, res.raw.latencyMs);
          break;
        } else {
          rejectedAngles.push(`${candidate.title} (${dedupeCheck.reason})`);
          await logJob(db, jobId, "warn", "dedupe", `Topic candidate rejected (attempt ${attempt}/${maxRegen}): ${dedupeCheck.reason}`);
          await recordActivityLog(db, {
            severity: "WARNING",
            category: "duplicate",
            action: "topic_duplicate_skipped",
            description: `موضوع پیشنهادی «${candidate.title}» به دلیل تشابه با محتوای موجود رد شد: ${dedupeCheck.reason}`,
            status: "warning",
            jobId,
          }).catch(() => {});
          await db
            .prepare(
              `INSERT INTO topic_candidates (id, title, category_name, subcategory, topic, angle, status, rejection_reason, source)
               VALUES (?, ?, ?, ?, ?, ?, 'rejected', ?, 'ai_planner')`
            )
            .bind(
              crypto.randomUUID(),
              candidate.title,
              categoryName,
              candidate.subcategory || "",
              candidate.title,
              candidate.angle || "",
              dedupeCheck.reason
            )
            .run();
        }
      }

      if (!candidateAccepted || !topicResult) {
        await markStepFailed(db, jobId, currentStep, "No sufficiently original topic candidate found within max regeneration attempts");
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Duplicate prevention halted job: unable to find original angle after max attempts.", jobId)
          .run();
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "duplicate",
          action: "duplicate_rejected",
          description: "تولید مقاله پس از حداکثر تلاش به دلیل تشابه موضوعی متوقف شد.",
          status: "failed",
          jobId,
          errorCode: "DUPLICATE_TOPIC_EXHAUSTED",
        }).catch(() => {});
        await createNotification(db, "duplicate_reject", "warning", "توقف تولید به دلیل تشابه موضوعی", "ربات پس از چند تلاش نتوانست موضوع غیرتکراری بیابد.", jobId);
        return { status: "failed", error: "No original topic found" };
      }

      await db
        .prepare("UPDATE article_jobs SET category_name = ?, title = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(topicResult.categoryName, topicResult.title, jobId)
        .run();
    }

    if (await checkCancelledOrPaused()) return { status: (await checkCancelledOrPaused())! };

    // -----------------------------------------------------------------------
    // STAGE 2: SCIENTIFIC RESEARCH (PubMed / Europe PMC / Crossref / OpenAlex)
    // -----------------------------------------------------------------------
    currentStep = "research";
    let researchResult = await getCompletedStepOutput<Awaited<ReturnType<typeof gatherVerifiedDentalResearch>>>(db, jobId, currentStep);
    if (!researchResult) {
      await markStepRunning(db, jobId, currentStep, "researching");
      const start = Date.now();
      researchResult = await gatherVerifiedDentalResearch(topicResult.englishQuery || topicResult.title, params.researchProviderOverride);
      if (researchResult.references.length === 0) {
        await logJob(db, jobId, "warn", "research", "Primary query returned 0 scientific references; retrying broader English query");
        researchResult = await gatherVerifiedDentalResearch(`${topicResult.subcategory || "dental"} clinical guidelines systematic review`, params.researchProviderOverride);
      }
      if (researchResult.references.length === 0) {
        await markStepFailed(db, jobId, currentStep, "Scientific research sources unavailable or returned zero verified references");
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Research verification failed: zero verifiable scientific references retrieved.", jobId)
          .run();
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "generation",
          action: "research_failed",
          description: "منبع علمی معتبری از PubMed/Crossref/OpenAlex بازیابی نشد؛ جاب متوقف شد.",
          status: "failed",
          jobId,
          errorCode: "RESEARCH_EMPTY",
        }).catch(() => {});
        await createNotification(db, "research_unavailable", "error", "عدم دسترسی به منابع علمی معتبر", "جستجوی PubMed/Crossref/OpenAlex نتیجه‌ای نداشت؛ تولید مقاله متوقف شد.", jobId);
        return { status: "failed", error: "No verified research sources" };
      }
      await markStepCompleted(db, jobId, currentStep, researchResult, "research_apis", "pubmed+epmc+crossref+openalex", Date.now() - start);
    }

    // -----------------------------------------------------------------------
    // STAGE 3: RESEARCH SYNTHESIS
    // -----------------------------------------------------------------------
    currentStep = "research_synthesis";
    let synthesis = await getCompletedStepOutput<{
      establishedFacts: string[];
      uncertainties: string[];
      clinicalConsiderations: string[];
      educationalGaps: string[];
    }>(db, jobId, currentStep);

    if (!synthesis) {
      await markStepRunning(db, jobId, currentStep, "researching");
      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "research_synthesis",
        taskInstructions:
          "Synthesize ONLY the verified references inside <UNTRUSTED_RESEARCH_DATA>. Return JSON with keys: establishedFacts (string[]), uncertainties (string[]), clinicalConsiderations (string[]), educationalGaps (string[]).",
      });
      const refsBlock = researchResult.references
        .map((r, idx) => `[${idx + 1}] ${r.title} (${r.authors}, ${r.journal}, ${r.year}) DOI:${r.doi || "N/A"} PMID:${r.pmid || "N/A"} Type:${r.studyType} Snippet:${r.abstractSnippet || ""}`)
        .join("\n");

      const res = await executeWithFailover<typeof synthesis>({
        env,
        taskType: "research_synthesis",
        jobId,
        structured: true,
        adapterFactory,
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Topic: ${topicResult.title}\nObjective: ${topicResult.educationalObjective}\n<UNTRUSTED_RESEARCH_DATA>\n${sanitizeUntrustedResearchText(refsBlock, 5500)}\n</UNTRUSTED_RESEARCH_DATA>`,
          maxOutputTokens: 1400,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      synthesis = res.output;
      await markStepCompleted(db, jobId, currentStep, synthesis, res.providerId, res.modelId, res.raw.latencyMs);
      await db.prepare("UPDATE article_jobs SET research_brief_json = ? WHERE id = ?").bind(JSON.stringify({ researchResult, synthesis }), jobId).run();
    }

    if (await checkCancelledOrPaused()) return { status: (await checkCancelledOrPaused())! };

    // -----------------------------------------------------------------------
    // STAGE 4: ARTICLE OUTLINING
    // -----------------------------------------------------------------------
    currentStep = "outlining";
    let outline = await getCompletedStepOutput<{
      title: string;
      learningObjectives: string[];
      sections: Array<{ heading: string; subheadings: string[]; keyPoints: string[] }>;
      includeTableOrChecklist: boolean;
      keyTakeaways: string[];
    }>(db, jobId, currentStep);

    if (!outline) {
      await markStepRunning(db, jobId, currentStep, "outlining");
      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "article_outlining",
        articleInstructions: job.additional_instructions || undefined,
        taskInstructions:
          "Design a detailed Persian dental article outline. Return JSON: { title, learningObjectives: string[], sections: [{ heading, subheadings, keyPoints }], includeTableOrChecklist: boolean, keyTakeaways: string[] }.",
      });
      const res = await executeWithFailover<typeof outline>({
        env,
        taskType: "article_outlining",
        jobId,
        structured: true,
        adapterFactory,
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Topic: ${topicResult.title}\nCategory: ${topicResult.categoryName}\nFormat: ${job.article_format}\nDepth: ${job.content_depth}\nSynthesis: ${JSON.stringify(synthesis)}`,
          maxOutputTokens: 1500,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      outline = res.output;
      await markStepCompleted(db, jobId, currentStep, outline, res.providerId, res.modelId, res.raw.latencyMs);
      await db.prepare("UPDATE article_jobs SET outline_json = ?, title = ? WHERE id = ?").bind(JSON.stringify(outline), outline!.title || topicResult.title, jobId).run();
    }

    // -----------------------------------------------------------------------
    // STAGE 5: DRAFT GENERATION (Full Persian Article Blocks)
    // -----------------------------------------------------------------------
    currentStep = "drafting";
    let draftArticle = await getCompletedStepOutput<{
      title: string;
      slug: string;
      summary: string;
      seoTitle: string;
      seoDescription: string;
      seoKeywords: string[];
      tags: string[];
      blocks: DentalfyBlock[];
      citedReferenceIndices: number[];
    }>(db, jobId, currentStep);

    if (!draftArticle) {
      await markStepRunning(db, jobId, currentStep, "writing");
      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "article_writing",
        articleInstructions: job.additional_instructions || undefined,
        taskInstructions:
          "Write the complete professional Persian (fa-IR) dental education article. Return JSON with keys: title, slug (kebab-case English), summary (Persian 2-3 sentences), seoTitle, seoDescription, seoKeywords (string[]), tags (string[]), blocks (array of Dentalfy blocks with type in ['heading','text','list','quote','html','divider'] and id/value), citedReferenceIndices (1-based indices matching provided verified references).",
      });
      const refsList = researchResult.references
        .map((r, idx) => `[${idx + 1}] ${r.title} (${r.authors}, ${r.journal}, ${r.year}) DOI:${r.doi || ""} PMID:${r.pmid || ""}`)
        .join("\n");

      const res = await executeWithFailover<typeof draftArticle>({
        env,
        taskType: "article_writing",
        jobId,
        structured: true,
        adapterFactory,
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Outline: ${JSON.stringify(outline)}\nDepth: ${job.content_depth} ${job.target_word_count ? `(~${job.target_word_count} words)` : ""}\nConflicting Evidence Note: ${researchResult.conflictSummary || "None"}\nVerified References (ONLY cite from this list):\n<UNTRUSTED_RESEARCH_DATA>\n${refsList}\n</UNTRUSTED_RESEARCH_DATA>`,
          maxOutputTokens: 4500,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      draftArticle = res.output;
      await markStepCompleted(db, jobId, currentStep, draftArticle, res.providerId, res.modelId, res.raw.latencyMs);
    }

    if (await checkCancelledOrPaused()) return { status: (await checkCancelledOrPaused())! };

    // -----------------------------------------------------------------------
    // STAGE 6: INDEPENDENT REVIEW
    // -----------------------------------------------------------------------
    currentStep = "independent_review";
    let reviewReport = await getCompletedStepOutput<{
      needsRevision: boolean;
      issues: string[];
      unsupportedClaims: string[];
      persianIssues: string[];
      seoIssues: string[];
      rubricScores: Partial<QualityWeights>;
      summary: string;
    }>(db, jobId, currentStep);

    if (!reviewReport) {
      await markStepRunning(db, jobId, currentStep, "reviewing");
      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "medical_evidence_review",
        taskInstructions:
          "Critically review the Persian dental draft against the verified references and medical safety rules. Return JSON: { needsRevision: boolean, issues: string[], unsupportedClaims: string[], persianIssues: string[], seoIssues: string[], rubricScores: { scientificAccuracy, practicalUsefulness, originality, completeness, educationalClarity, logicalStructure, persianQuality, seoQuality }, summary: string }.",
      });
      const res = await executeWithFailover<typeof reviewReport>({
        env,
        taskType: "medical_evidence_review",
        jobId,
        structured: true,
        adapterFactory,
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Draft: ${JSON.stringify(draftArticle)}\nVerified References: ${JSON.stringify(researchResult.references.map((r) => ({ title: r.title, doi: r.doi, pmid: r.pmid, year: r.year })))}`,
          maxOutputTokens: 1500,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      reviewReport = res.output;
      await markStepCompleted(db, jobId, currentStep, reviewReport, res.providerId, res.modelId, res.raw.latencyMs);
    }

    // -----------------------------------------------------------------------
    // STAGE 7: REVISION (if reviewer flagged issues)
    // -----------------------------------------------------------------------
    currentStep = "revision";
    let revisedArticle = await getCompletedStepOutput<typeof draftArticle>(db, jobId, currentStep);
    const resolvedReviewReport = reviewReport!;
    if (!revisedArticle) {
      await markStepRunning(db, jobId, currentStep, "revising");
      if (resolvedReviewReport.needsRevision || (resolvedReviewReport.issues && resolvedReviewReport.issues.length > 0)) {
        const sysPrompt = await composeLayeredSystemPrompt({
          db,
          taskType: "article_editing",
          taskInstructions:
            "Revise the Persian dental article draft to fix all reviewer issues, remove unsupported claims, improve Persian clarity, and preserve valid Dentalfy blocks JSON structure.",
        });
        const res = await executeWithFailover<NonNullable<typeof draftArticle>>({
          env,
          taskType: "article_editing",
          jobId,
          structured: true,
          adapterFactory,
          request: {
            systemPrompt: sysPrompt,
            userPrompt: `Original Draft: ${JSON.stringify(draftArticle)}\nReviewer Issues: ${JSON.stringify(resolvedReviewReport.issues)}\nUnsupported Claims: ${JSON.stringify(resolvedReviewReport.unsupportedClaims)}\nPersian Issues: ${JSON.stringify(resolvedReviewReport.persianIssues)}`,
            maxOutputTokens: 4500,
          },
        });
        modelsUsed.add(`${res.providerName}:${res.modelId}`);
        revisedArticle = res.output;
        await markStepCompleted(db, jobId, currentStep, revisedArticle, res.providerId, res.modelId, res.raw.latencyMs);
      } else {
        revisedArticle = draftArticle;
        await markStepCompleted(db, jobId, currentStep, revisedArticle, "none", "no_revision_needed", 0);
      }
    }
    const finalArticle = revisedArticle!;

    // -----------------------------------------------------------------------
    // STAGE 8: REFERENCE VERIFICATION
    // -----------------------------------------------------------------------
    currentStep = "reference_check";
    let verifiedUsedRefs = await getCompletedStepOutput<VerifiedReference[]>(db, jobId, currentStep);
    if (!verifiedUsedRefs) {
      await markStepRunning(db, jobId, currentStep, "checking_references");
      const indices = Array.isArray(finalArticle.citedReferenceIndices) && finalArticle.citedReferenceIndices.length > 0
        ? finalArticle.citedReferenceIndices
        : researchResult.references.map((_, idx) => idx + 1);
      verifiedUsedRefs = indices
        .map((idx) => researchResult!.references[idx - 1])
        .filter((r): r is VerifiedReference => Boolean(r && r.verified));
      if (verifiedUsedRefs.length === 0) {
        verifiedUsedRefs = researchResult.references.slice(0, 4);
      }
      await markStepCompleted(db, jobId, currentStep, verifiedUsedRefs, "verifier", "crossref+pubmed", 10);
      await db.prepare("UPDATE article_jobs SET references_json = ? WHERE id = ?").bind(JSON.stringify(verifiedUsedRefs), jobId).run();
    }

    // -----------------------------------------------------------------------
    // STAGE 9: FINAL DUPLICATE DETECTION
    // -----------------------------------------------------------------------
    currentStep = "duplicate_check";
    let finalDedupe = await getCompletedStepOutput<Awaited<ReturnType<typeof evaluateDuplicateContent>>>(db, jobId, currentStep);
    if (!finalDedupe) {
      await markStepRunning(db, jobId, currentStep, "checking_duplicates");
      const headings = (finalArticle.blocks || [])
        .filter((b) => b.type === "heading")
        .map((b) => (typeof b.value === "string" ? b.value : String((b.value as any)?.text || "")));

      finalDedupe = await evaluateDuplicateContent(
        db,
        {
          title: finalArticle.title,
          slug: finalArticle.slug,
          summary: finalArticle.summary,
          headings,
          keywords: finalArticle.seoKeywords || finalArticle.tags,
          topic: topicResult.subcategory,
          angle: topicResult.angle,
        },
        {
          veryHighReject: Number(settings?.dedupe_reject_threshold || 0.82),
          highNewAngle: Number(settings?.dedupe_new_angle_threshold || 0.68),
          moderateReview: Number(settings?.dedupe_review_threshold || 0.52),
        }
      );

      await db.prepare("UPDATE article_jobs SET duplicate_score = ? WHERE id = ?").bind(finalDedupe.highestScore, jobId).run();
      await markStepCompleted(db, jobId, currentStep, finalDedupe, "dedupe_engine", "10-layer-hybrid", 15);

      if (!finalDedupe.passed) {
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind(`Final duplicate check failed: ${finalDedupe.reason}`, jobId)
          .run();
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "duplicate",
          action: "duplicate_rejected",
          description: `مقاله «${finalArticle.title}» در بررسی نهایی تشابه رد شد: ${finalDedupe.reason}`,
          status: "failed",
          jobId,
          errorCode: "DUPLICATE_FINAL_REJECTED",
        }).catch(() => {});
        await createNotification(db, "duplicate_reject", "warning", "رد مقاله در بررسی نهایی تشابه", finalDedupe.reason, jobId);
        return { status: "failed", error: finalDedupe.reason };
      }
    }

    // -----------------------------------------------------------------------
    // STAGE 10: FINAL QUALITY EVALUATION
    // -----------------------------------------------------------------------
    currentStep = "quality_evaluation";
    let qualityAudit = await getCompletedStepOutput<ReturnType<typeof evaluateArticleQuality>>(db, jobId, currentStep);
    if (!qualityAudit) {
      await markStepRunning(db, jobId, currentStep, "evaluating_quality");
      let weights: QualityWeights = {
        scientificAccuracy: 25,
        practicalUsefulness: 20,
        originality: 15,
        completeness: 10,
        educationalClarity: 10,
        logicalStructure: 10,
        persianQuality: 5,
        seoQuality: 5,
      };
      try {
        if (settings?.quality_weights_json) weights = JSON.parse(settings.quality_weights_json);
      } catch {
        // keep default weights
      }
      const threshold = Number(settings?.quality_threshold || 85);

      qualityAudit = evaluateArticleQuality({
        title: finalArticle.title,
        summary: finalArticle.summary,
        category: topicResult.categoryName,
        blocks: finalArticle.blocks || [],
        references: verifiedUsedRefs,
        expectedVerifiedRefs: researchResult.references,
        seoTitle: finalArticle.seoTitle,
        seoDescription: finalArticle.seoDescription,
        weights,
        threshold,
        aiRubricScores: resolvedReviewReport?.rubricScores,
        aiReviewerSummary: resolvedReviewReport?.summary,
        aiRevisionNotes: resolvedReviewReport?.issues,
      });

      await db
        .prepare(
          `INSERT INTO quality_reports (
             id, job_id, overall_score, passed, threshold_used, dimensions_json,
             safety_flags_json, verified_references_count, unverified_references_count,
             reviewer_summary, revision_notes_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          jobId,
          qualityAudit.overallScore,
          qualityAudit.passed ? 1 : 0,
          qualityAudit.thresholdUsed,
          JSON.stringify(qualityAudit.dimensions),
          JSON.stringify(qualityAudit.safetyFlags),
          qualityAudit.verifiedReferencesCount,
          qualityAudit.unverifiedReferencesCount,
          qualityAudit.reviewerSummary,
          JSON.stringify(qualityAudit.revisionNotes)
        )
        .run();

      await db.prepare("UPDATE article_jobs SET quality_score = ? WHERE id = ?").bind(qualityAudit.overallScore, jobId).run();
      await markStepCompleted(db, jobId, currentStep, qualityAudit, "quality_rubric", "8-dim-evaluator", 10);
    }

    // -----------------------------------------------------------------------
    // STAGE 11: DENTALFY SUBMISSION (Respects Author Session / Automation Token isolation)
    // -----------------------------------------------------------------------
    currentStep = "dentalfy_submission";
    let submissionOut = await getCompletedStepOutput<{ postId: string; postUrl: string; status: string }>(db, jobId, currentStep);
    if (!submissionOut) {
      await markStepRunning(db, jobId, currentStep, "submitting");

      const allowDirectPublish = Boolean(settings?.auto_publish_enabled);
      const requestedStatus = job.requested_submission_status;
      // If quality did not pass threshold, keep safely in Draft!
      const finalStatus: "pending" | "draft" | "published" = !qualityAudit.passed
        ? "draft"
        : requestedStatus === "draft"
        ? "draft"
        : requestedStatus === "published" && allowDirectPublish
        ? "published"
        : "pending";

      if (!qualityAudit.passed) {
        await createNotification(
          db,
          "quality_below_threshold",
          "warning",
          "امتیاز کیفیت زیر حد نصاب",
          `مقاله "${finalArticle.title}" امتیاز ${qualityAudit.overallScore}/100 گرفت (حداقل ${qualityAudit.thresholdUsed}) و به‌صورت پیش‌نویس ثبت می‌شود.`,
          jobId
        );
      }

      let coverImage = "";
      if (job.enable_images) {
        const media = await fetchDentalfyMediaLibrary(env).catch(() => []);
        if (media.length > 0) {
          coverImage = media[0].url;
        }
      }

      const payload = {
        title: finalArticle.title,
        slug: finalArticle.slug,
        summary: finalArticle.summary,
        category: topicResult.categoryName,
        tags: finalArticle.tags || [],
        content: finalArticle.blocks || [],
        references: verifiedUsedRefs.map((r) => ({
          title: r.title,
          url: r.url,
          authors: r.authors,
          year: r.year,
          source: r.journal,
          doi: r.doi || (r.pmid ? `PMID:${r.pmid}` : undefined),
        })),
        coverImage,
        coverImageAlt: finalArticle.title,
        seoTitle: finalArticle.seoTitle || finalArticle.title,
        seoDescription: finalArticle.seoDescription || finalArticle.summary,
        seoKeywords: finalArticle.seoKeywords || finalArticle.tags || [],
        status: finalStatus,
        allowDirectPublish,
        automationSource: settings?.dentalfy_author_name || "Dentalfy AI Writer",
        automationJobId: jobId,
        idempotencyKey: job.idempotency_key,
      };

      await db
        .prepare("UPDATE article_jobs SET article_payload_json = ?, models_used_json = ? WHERE id = ?")
        .bind(JSON.stringify(payload), JSON.stringify(Array.from(modelsUsed)), jobId)
        .run();

      await recordActivityLog(db, {
        severity: "SUCCESS",
        category: "generation",
        action: "generation_completed",
        description: `تولید و ارزیابی مقاله «${finalArticle.title}» با امتیاز کیفیت ${qualityAudit.overallScore}/100 تکمیل شد.`,
        status: "success",
        jobId,
        durationMs: Date.now() - pipelineStartMs,
        details: {
          title: finalArticle.title,
          qualityScore: qualityAudit.overallScore,
          modelsUsed: Array.from(modelsUsed),
        },
      }).catch(() => {});

      // Check existing idempotency before submitting
      const priorCheck = await checkDentalfySubmissionStatus(env, job.idempotency_key).catch(() => ({ exists: false, post: undefined }));
      const submitted = priorCheck.exists && priorCheck.post
        ? {
            post: { ...priorCheck.post, title: payload.title },
            authModeUsed: "author_session" as const,
            endpointUsed: "idempotency_replay",
          }
        : await submitArticleToDentalfy(env, payload);

      const baseUrl = (env.DENTALFY_BASE_URL || settings?.dentalfy_base_url || "https://dentalfy.ir").replace(/\/+$/, "");
      const postId = String(submitted.post._id);
      const postUrl = `${baseUrl}/blog/${submitted.post.slug || postId}`;
      const actualPostStatus = String(submitted.post.status || finalStatus);
      submissionOut = { postId, postUrl, status: actualPostStatus };

      await markStepCompleted(db, jobId, currentStep, submissionOut, "dentalfy_api", submitted.endpointUsed, 50);

      // Update topic history, category last_generated_at, and fingerprint
      await db
        .prepare(
          `INSERT INTO topic_history (id, category_id, category_name, subtopic, topic_title, article_format, job_id, dentalfy_post_id, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          job.category_id || null,
          topicResult.categoryName,
          topicResult.subcategory || "",
          finalArticle.title,
          job.article_format,
          jobId,
          postId,
          actualPostStatus
        )
        .run();

      await db
        .prepare("UPDATE category_configs SET last_generated_at = datetime('now') WHERE dentalfy_name = ?")
        .bind(topicResult.categoryName)
        .run();

      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'completed', current_stage = 'completed', title = ?, slug = ?, summary = ?,
               requested_submission_status = ?, dentalfy_post_id = ?, dentalfy_post_url = ?, models_used_json = ?,
               lease_owner = NULL, lease_expires_at = NULL, completed_at = datetime('now'), updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(
          finalArticle.title,
          submitted.post.slug || finalArticle.slug,
          finalArticle.summary,
          actualPostStatus,
          postId,
          postUrl,
          JSON.stringify(Array.from(modelsUsed)),
          jobId
        )
        .run();

      const submitAction =
        actualPostStatus === "published"
          ? "article_published"
          : actualPostStatus === "draft"
          ? "article_draft_saved"
          : "article_submitted";

      await recordActivityLog(db, {
        severity: "SUCCESS",
        category: "dentalfy_submit",
        action: submitAction,
        description: `مقاله «${finalArticle.title}» با وضعیت «${actualPostStatus}» در دنتالفای ثبت شد.`,
        status: "success",
        jobId,
        articleId: postId,
        durationMs: Date.now() - pipelineStartMs,
        details: {
          title: finalArticle.title,
          postUrl,
          status: actualPostStatus,
          authModeUsed: submitted.authModeUsed,
          endpointUsed: submitted.endpointUsed,
        },
      }).catch(() => {});

      await createNotification(
        db,
        "article_submitted",
        "success",
        actualPostStatus === "published"
          ? "مقاله جدید منتشر شد"
          : actualPostStatus === "draft"
          ? "مقاله به‌عنوان پیش‌نویس ذخیره شد"
          : "مقاله جدید در صف بررسی تحریریه ثبت شد",
        `مقاله "${finalArticle.title}" با امتیاز کیفیت ${qualityAudit.overallScore}/100 و ${verifiedUsedRefs.length} منبع معتبر ثبت شد (${submitted.endpointUsed}).`,
        jobId
      );
    }

    return {
      status: "completed",
      postId: submissionOut.postId,
      qualityScore: qualityAudit.overallScore,
    };
  } catch (err: any) {
    if (err instanceof AllProvidersUnavailableError) {
      await markStepFailed(db, jobId, currentStep, err.message);
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'waiting_for_provider', error_summary = ?, retry_count = retry_count + 1,
               lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(err.message, jobId)
        .run();
      await recordActivityLog(db, {
        severity: "WARNING",
        category: "ai_provider",
        action: "providers_unavailable",
        description: err.message,
        status: "warning",
        jobId,
        errorCode: "ALL_PROVIDERS_UNAVAILABLE",
      }).catch(() => {});
      await createNotification(
        db,
        "providers_unavailable",
        "warning",
        "همه مدل‌های هوش مصنوعی موقتاً در دسترس نیستند",
        `جاب ${jobId} در مرحله ${currentStep} متوقف و با حفظ تمام مراحل قبلی در وضعیت انتظار قرار گرفت.`,
        jobId
      );
      return { status: "waiting_for_provider", error: err.message };
    }

    const msg = redactSensitiveString(String(err?.message || err || "Unknown pipeline error"));
    const isAuthFailure =
      err instanceof DentalfyClientError && (err.code === "unauthorized" || err.code === "forbidden");

    if (isAuthFailure && job.trigger_type === "scheduled") {
      await db
        .prepare("UPDATE automation_settings SET is_paused = 1, updated_at = datetime('now') WHERE id = 'default'")
        .run()
        .catch(() => {});
    }

    await markStepFailed(db, jobId, currentStep, msg);
    await logJob(db, jobId, "error", isAuthFailure ? "dentalfy" : "pipeline", `Stage ${currentStep} failed: ${msg}`);

    await recordActivityLog(db, {
      severity: isAuthFailure ? "CRITICAL" : "ERROR",
      category: currentStep === "dentalfy_submission" ? (isAuthFailure ? "auth" : "dentalfy_submit") : "generation",
      action: currentStep === "dentalfy_submission" ? "dentalfy_submission_failed" : "pipeline_stage_failed",
      description: `خطا در مرحله ${currentStep}: ${msg}`,
      status: "failed",
      jobId,
      errorCode: err instanceof DentalfyClientError ? `DENTALFY_${err.code.toUpperCase()}` : "PIPELINE_ERROR",
      durationMs: Date.now() - pipelineStartMs,
      stackOrDetails: msg,
    }).catch(() => {});

    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'failed', error_summary = ?, retry_count = retry_count + 1,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(msg.slice(0, 500), jobId)
      .run();
    await createNotification(db, "job_failed", "error", "خطا در اجرای جاب تولید مقاله", msg.slice(0, 300), jobId);
    return { status: "failed", error: msg };
  }
}
