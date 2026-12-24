import { hasColumn, hasTable } from "../ai/config.ts";
import { parseDbUtc } from "../ai/health.ts";
import {
  checkDentalfyMediaUploadPreflight,
  checkDentalfySubmissionStatus,
  DentalfyClientError,
  fetchDentalfyCategories,
  fetchDentalfyContentIndex,
  resolveActiveDentalfyAuthMode,
  submitArticleToDentalfy,
  updateDentalfyPostCoverImage,
  validateUploadedDentalfyMediaUrl,
  verifyDentalfyPostExists,
  type DentalfyVerificationResult,
  type MediaUploadPreflightResult,
} from "../dentalfy/client.ts";
import {
  DentalfyContentValidationError,
  blocksToMarkdown,
  extractImageSlotsFromBlocks,
  markdownToDentalfyBlocks,
  normalizeAndValidateDentalfyContent,
  stripUnresolvedImageSlots,
} from "../dentalfy/content.ts";
import { computeCategoryBalance } from "../editorial/balancing.ts";
import {
  computeShingleSignature,
  evaluateDuplicateContent,
  normalizeEditorialText,
} from "../editorial/dedupe.ts";
import {
  formatGlossaryInjection,
  repairGarbledPersianDentalTerms,
  validatePersianDentalTerminology,
} from "../editorial/glossary.ts";
import { composeLayeredSystemPrompt } from "../editorial/prompts.ts";
import {
  DEFAULT_MIN_WORD_COUNT_DEEP,
  DEFAULT_MIN_WORD_COUNT_STANDARD,
  MIN_WORD_COUNT_RATIO,
  analyzeSectionSpecificityAndGenericity,
  countBodyWords,
  detectGarbledPersianDentalTerms,
  evaluateArticleQuality,
  getDepthProfile,
  normalizeContentDepth,
  resolveEffectiveDepthConfig,
  scoreTopicSpecificity,
  validateOutlineStructure,
  type SectionWordCountItem,
} from "../editorial/quality.ts";
import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import {
  acquireAndUploadFeaturedImage,
  generateSmartImageQueriesWithAi,
  loadImageWorkflowSettings,
  resolveSingleInlineImageSlot,
  type ImageWorkflowResult,
  type ProviderImageDiagnostics,
} from "../media/featuredImage.ts";
import {
  AllProvidersUnavailableError,
  executeWithFailover,
  runWithStepTimeout,
  type AdapterFactory,
  type OrchestrationProgressEvent,
} from "../providers/router.ts";
import {
  buildResearchSubQueries,
  buildSectionEvidencePackets,
  extractCoreDentalQuery,
  filterAndDedupeDentalReferences,
  gatherVerifiedDentalResearch,
} from "../research/sources.ts";
import { sanitizeUntrustedResearchText } from "../security/crypto.ts";
import type {
  AiCallEvent,
  ArticleFormat,
  ArticleLength,
  DentalfyBlock,
  D1DatabaseLike,
  EffectiveDepthConfig,
  JobStatus,
  OutlineValidationResult,
  QualityWeights,
  StepExecutionState,
  StepExecutionType,
  StepLifecycleEvent,
  TerminologyFlag,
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

export interface StepDefinition {
  name: string;
  order: number;
  jobStatus: JobStatus;
  executionType: StepExecutionType;
  defaultTimeoutMs: number;
}

export const STEP_METADATA: Record<string, StepDefinition> = {
  topic_selection: {
    name: "topic_selection",
    order: 1,
    jobStatus: "planning",
    executionType: "ai_model",
    defaultTimeoutMs: 90_000,
  },
  research: {
    name: "research",
    order: 2,
    jobStatus: "researching",
    executionType: "external_research_api",
    defaultTimeoutMs: 45_000,
  },
  research_synthesis: {
    name: "research_synthesis",
    order: 3,
    jobStatus: "researching",
    executionType: "ai_model",
    defaultTimeoutMs: 75_000,
  },
  outlining: {
    name: "outlining",
    order: 4,
    jobStatus: "outlining",
    executionType: "ai_model",
    defaultTimeoutMs: 75_000,
  },
  drafting: {
    name: "drafting",
    order: 5,
    jobStatus: "writing",
    executionType: "ai_model",
    defaultTimeoutMs: 120_000,
  },
  independent_review: {
    name: "independent_review",
    order: 6,
    jobStatus: "reviewing",
    executionType: "ai_model",
    defaultTimeoutMs: 75_000,
  },
  revision: {
    name: "revision",
    order: 7,
    jobStatus: "revising",
    executionType: "ai_model",
    defaultTimeoutMs: 110_000,
  },
  reference_check: {
    name: "reference_check",
    order: 8,
    jobStatus: "checking_references",
    executionType: "local_evaluation",
    defaultTimeoutMs: 30_000,
  },
  duplicate_check: {
    name: "duplicate_check",
    order: 9,
    jobStatus: "checking_duplicates",
    executionType: "database_io",
    defaultTimeoutMs: 30_000,
  },
  quality_evaluation: {
    name: "quality_evaluation",
    order: 10,
    jobStatus: "evaluating_quality",
    executionType: "local_evaluation",
    defaultTimeoutMs: 30_000,
  },
  dentalfy_submission: {
    name: "dentalfy_submission",
    order: 11,
    jobStatus: "submitting",
    executionType: "dentalfy_api",
    defaultTimeoutMs: 55_000,
  },
};

const PIPELINE_STEPS: StepDefinition[] = Object.values(STEP_METADATA).sort((a, b) => a.order - b.order);

export const DEFAULT_LEASE_DURATION_MS = 90_000;
export const DEFAULT_STALE_HEARTBEAT_MS = 120_000;

export function computeMaxContinuationHops(options?: {
  sectionCount?: number;
  imageCount?: number;
  extraBuffer?: number;
}): number {
  const sections = Math.max(1, Math.min(24, Math.round(options?.sectionCount ?? 10)));
  const images = Math.max(0, Math.min(12, Math.round(options?.imageCount ?? 4)));
  const buffer = Math.max(4, Math.min(40, Math.round(options?.extraBuffer ?? 16)));
  // 11 pipeline stages + (sections - 1) intra-drafting hops + (1 featured + inline images + submission hop) + review/revision/retry buffer
  return PIPELINE_STEPS.length + (sections - 1) + (images + 2) + buffer;
}

export const MAX_CONTINUATION_HOPS = computeMaxContinuationHops({
  sectionCount: 10,
  imageCount: 4,
  extraBuffer: 16,
});

export const MIN_STAGE_BUDGET_MS: Record<string, number> = {
  topic_selection: 18_000,
  research: 22_000,
  research_synthesis: 18_000,
  outlining: 20_000,
  drafting: 20_000,
  independent_review: 20_000,
  revision: 22_000,
  reference_check: 2_500,
  duplicate_check: 2_500,
  quality_evaluation: 2_500,
  dentalfy_submission: 20_000,
};

interface SchemaCapabilities {
  hasStepVisibilityCols: boolean;
  hasJobVisibilityCols: boolean;
  hasContinuationQueueTable: boolean;
  hasJobContinuationCols: boolean;
  hasStepCheckpointCols: boolean;
  hasSubmissionEvidenceCols: boolean;
  hasSubmissionAttemptsTable: boolean;
  hasQualityExplainabilityCols: boolean;
  hasLongArticleCols: boolean;
  hasPhase3DiagnosticsCols: boolean;
  hasAuditGapsCols: boolean;
  hasMasterFixCols: boolean;
}

async function getSchemaCapabilities(db: D1DatabaseLike): Promise<SchemaCapabilities> {
  const [
    hasStepVisibilityCols,
    hasJobVisibilityCols,
    hasContinuationQueueTable,
    hasJobContinuationCols,
    hasStepCheckpointCols,
    hasSubmissionEvidenceCols,
    hasSubmissionAttemptsTable,
    hasQualityExplainabilityCols,
    hasLongArticleCols,
    hasPhase3DiagnosticsCols,
    hasAuditGapsCols,
    hasMasterFixCols,
  ] = await Promise.all([
    hasColumn(db, "job_steps", "execution_type"),
    hasColumn(db, "article_jobs", "last_heartbeat_at"),
    hasTable(db, "job_continuation_queue"),
    hasColumn(db, "article_jobs", "pause_reason"),
    hasColumn(db, "job_steps", "input_json"),
    hasColumn(db, "article_jobs", "submission_verification_status"),
    hasTable(db, "submission_attempts"),
    hasColumn(db, "quality_reports", "dimension_breakdown_json"),
    hasColumn(db, "automation_settings", "min_word_count_standard"),
    hasColumn(db, "article_jobs", "image_diagnostics_json"),
    hasColumn(db, "article_jobs", "section_reviews_json"),
    hasColumn(db, "article_jobs", "effective_config_json"),
  ]);
  return {
    hasStepVisibilityCols,
    hasJobVisibilityCols,
    hasContinuationQueueTable,
    hasJobContinuationCols,
    hasStepCheckpointCols,
    hasSubmissionEvidenceCols,
    hasSubmissionAttemptsTable,
    hasQualityExplainabilityCols,
    hasLongArticleCols,
    hasPhase3DiagnosticsCols,
    hasAuditGapsCols,
    hasMasterFixCols,
  };
}

async function getNextSubmissionAttemptNumber(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string
): Promise<number> {
  if (!caps.hasSubmissionAttemptsTable) return 1;
  try {
    const row = await db
      .prepare("SELECT COALESCE(MAX(attempt_number), 0) as maxAttempt FROM submission_attempts WHERE job_id = ?")
      .bind(jobId)
      .first<{ maxAttempt: number }>();
    return Number(row?.maxAttempt || 0) + 1;
  } catch {
    return 1;
  }
}

async function recordSubmissionAttempt(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  entry: {
    id: string;
    jobId: string;
    attemptNumber: number;
    idempotencyKey?: string | null;
    authMode?: string | null;
    endpoint?: string | null;
    finalUrl?: string | null;
    httpStatus?: number | null;
    asyncAccepted?: boolean;
    remotePostId?: string | null;
    remotePostStatus?: string | null;
    requestedStatus?: string | null;
    verificationStatus: string;
    verifiedViaEndpoint?: string | null;
    durationMs?: number | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    attemptedAt?: string;
    verifiedAt?: string | null;
  }
): Promise<void> {
  if (!caps.hasSubmissionAttemptsTable) return;
  try {
    await db
      .prepare(
        `INSERT INTO submission_attempts (
           id, job_id, attempt_number, idempotency_key, auth_mode, endpoint, final_url, http_status,
           async_accepted, remote_post_id, remote_post_status, requested_status,
           verification_status, verified_via_endpoint, duration_ms, error_code,
           error_message, attempted_at, verified_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        entry.id,
        entry.jobId,
        entry.attemptNumber,
        entry.idempotencyKey || null,
        entry.authMode || null,
        entry.endpoint || null,
        entry.finalUrl ? redactSensitiveString(entry.finalUrl).slice(0, 500) : null,
        entry.httpStatus ?? null,
        entry.asyncAccepted ? 1 : 0,
        entry.remotePostId || null,
        entry.remotePostStatus || null,
        entry.requestedStatus || null,
        entry.verificationStatus,
        entry.verifiedViaEndpoint || null,
        entry.durationMs ?? null,
        entry.errorCode || null,
        entry.errorMessage ? redactSensitiveString(entry.errorMessage).slice(0, 1000) : null,
        entry.attemptedAt || new Date().toISOString(),
        entry.verifiedAt || null
      )
      .run();
  } catch {
    // non-fatal audit insert
  }
}

async function persistSubmissionEvidence(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  fields: {
    attemptId?: string | null;
    endpoint?: string | null;
    httpStatus?: number | null;
    remotePostStatus?: string | null;
    submittedAt?: string | null;
    verificationStatus?: string | null;
    verifiedAt?: string | null;
    errorDetails?: string | null;
  }
): Promise<void> {
  if (!caps.hasSubmissionEvidenceCols) return;
  try {
    await db
      .prepare(
        `UPDATE article_jobs
         SET submission_attempt_id = COALESCE(?, submission_attempt_id),
             submission_endpoint = COALESCE(?, submission_endpoint),
             submission_http_status = COALESCE(?, submission_http_status),
             remote_post_status = COALESCE(?, remote_post_status),
             submitted_at = COALESCE(?, submitted_at),
             submission_verification_status = ?,
             submission_verified_at = ?,
             submission_error_details = ?
         WHERE id = ?`
      )
      .bind(
        fields.attemptId ?? null,
        fields.endpoint ?? null,
        fields.httpStatus ?? null,
        fields.remotePostStatus ?? null,
        fields.submittedAt ?? null,
        fields.verificationStatus ?? null,
        fields.verifiedAt ?? null,
        fields.errorDetails ? redactSensitiveString(fields.errorDetails).slice(0, 1000) : null,
        jobId
      )
      .run();
  } catch {
    // non-fatal evidence update
  }
}

export function resolveTargetAndMinWords(
  job: Record<string, any> | null | undefined,
  settings: Record<string, any> | null | undefined,
  hasLongArticleCols: boolean,
  extras?: {
    generationDefaultsDepth?: string | null;
    categoryMinWords?: number | null;
    categoryTargetWords?: number | null;
    promptVersionNumber?: number | null;
    promptVersionId?: string | null;
  }
): {
  effectiveTargetWords: number;
  effectiveMinWords: number;
  contentDepth: string;
  recommendedSections: number;
  effectiveConfig: EffectiveDepthConfig;
} {
  const cfg = resolveEffectiveDepthConfig({
    jobContentDepth: job?.content_depth ?? null,
    generationDefaultsDepth: extras?.generationDefaultsDepth ?? "deep",
    jobTargetWordCount: job?.target_word_count ? Number(job.target_word_count) : null,
    categoryMinWords: extras?.categoryMinWords ?? null,
    categoryTargetWords: extras?.categoryTargetWords ?? null,
    settingsMinStandard: settings?.min_word_count_standard ?? DEFAULT_MIN_WORD_COUNT_STANDARD,
    settingsMinDeep: settings?.min_word_count_deep ?? DEFAULT_MIN_WORD_COUNT_DEEP,
    promptVersionNumber: extras?.promptVersionNumber ?? null,
    promptVersionId: extras?.promptVersionId ?? null,
  });

  if (!hasLongArticleCols) {
    const explicitTarget =
      job?.target_word_count && Number(job.target_word_count) > 0 ? Number(job.target_word_count) : 0;
    const legacyMin = explicitTarget > 0 ? Math.max(250, Math.round(explicitTarget * 0.8)) : 250;
    return {
      effectiveTargetWords: explicitTarget > 0 ? explicitTarget : cfg.targetWords,
      effectiveMinWords: legacyMin,
      contentDepth: cfg.depth,
      recommendedSections: cfg.sectionCount,
      effectiveConfig: { ...cfg, minWords: legacyMin },
    };
  }

  return {
    effectiveTargetWords: cfg.targetWords,
    effectiveMinWords: cfg.minWords,
    contentDepth: cfg.depth,
    recommendedSections: cfg.sectionCount,
    effectiveConfig: cfg,
  };
}

function extractBlockPlainText(block: DentalfyBlock): string {
  if (!block) return "";
  if (
    block.type === "image_slot" ||
    block.type === "image" ||
    block.type === "video" ||
    block.type === "pdf" ||
    block.type === "divider"
  ) {
    return "";
  }
  const v = (typeof block.value === "object" && block.value !== null ? (block.value as any) : {}) as Record<string, any>;
  if (typeof block.value === "string") return block.value.replace(/<[^>]+>/g, " ").trim();
  if (block.type === "list" && Array.isArray(v.items)) {
    return v.items.map((item: any) => (typeof item === "string" ? item : JSON.stringify(item))).join(" ");
  }
  if (block.type === "html" && v.code) {
    return String(v.code).replace(/<[^>]+>/g, " ").trim();
  }
  return String(v.text || v.title || v.question || "").replace(/<[^>]+>/g, " ").trim();
}

function countWordsInBlocks(blocks: DentalfyBlock[]): number {
  if (!Array.isArray(blocks) || blocks.length === 0) return 0;
  return blocks
    .map(extractBlockPlainText)
    .join(" ")
    .split(/\s+/)
    .filter(Boolean).length;
}

function isFaqOrSummaryHeading(heading: string): boolean {
  const h = String(heading || "").trim().toLowerCase();
  return /سوالات\s+متداول|پرسش‌های\s+متداول|پرسش\s+و\s+پاسخ|\bfaq\b/i.test(h);
}

function isNonProseAppendixHeading(heading: string): boolean {
  const h = String(heading || "").trim().toLowerCase();
  return (
    isFaqOrSummaryHeading(h) ||
    /آزمون|خودارزیابی|\bquiz\b|منابع(?:\s+علمی)?\s+و\s+مراجع|منابع\s+علمی|مراجع\s+علمی|فهرست\s+منابع|مراجع\s+تاییدشده|\breferences\b/i.test(h)
  );
}

function splitBlocksByH2Sections(blocks: DentalfyBlock[]): {
  introBlocks: DentalfyBlock[];
  sections: Array<{ heading: string; blocks: DentalfyBlock[]; wordCount: number }>;
} {
  const introBlocks: DentalfyBlock[] = [];
  const sections: Array<{ heading: string; blocks: DentalfyBlock[]; wordCount: number }> = [];
  let current: { heading: string; blocks: DentalfyBlock[] } | null = null;

  for (const b of blocks || []) {
    if (!b) continue;
    if (b.type === "heading") {
      const v = (typeof b.value === "object" && b.value !== null ? (b.value as any) : {}) as Record<string, any>;
      const level = String(v.level || "h2").toLowerCase();
      const text = String(v.text || (typeof b.value === "string" ? b.value : "")).trim();
      if (level === "h2" || level === "2" || !current) {
        if (current) {
          sections.push({
            heading: current.heading,
            blocks: current.blocks,
            wordCount: countWordsInBlocks(current.blocks),
          });
        }
        current = { heading: text || "بخش بدون عنوان", blocks: [b] };
        continue;
      }
    }
    if (current) {
      current.blocks.push(b);
    } else {
      introBlocks.push(b);
    }
  }
  if (current) {
    sections.push({
      heading: current.heading,
      blocks: current.blocks,
      wordCount: countWordsInBlocks(current.blocks),
    });
  }
  return { introBlocks, sections };
}

function findSectionHeadingForBlockIndex(blocks: DentalfyBlock[], targetIdx: number): string {
  let heading = "";
  for (let i = 0; i <= targetIdx && i < blocks.length; i++) {
    const b = blocks[i];
    if (b?.type === "heading") {
      const v = (typeof b.value === "object" && b.value !== null ? (b.value as any) : {}) as Record<string, any>;
      const level = String(v.level || "h2").toLowerCase();
      const text = String(v.text || (typeof b.value === "string" ? b.value : "")).trim();
      if (text && (level === "h2" || level === "2" || !heading)) {
        heading = text;
      }
    }
  }
  return heading;
}

function mergeProviderImageDiagnosticsList(
  existing: ProviderImageDiagnostics[],
  incoming: ProviderImageDiagnostics[]
): ProviderImageDiagnostics[] {
  const map = new Map<string, ProviderImageDiagnostics>();
  const addOne = (item: ProviderImageDiagnostics) => {
    if (!item?.provider) return;
    const prev = map.get(item.provider);
    if (!prev) {
      map.set(item.provider, {
        provider: item.provider,
        queriesUsed: [...(item.queriesUsed || [])],
        candidatesFound: Number(item.candidatesFound || 0),
        rejectedCount: Number(item.rejectedCount || 0),
        rejectionReasons: [...(item.rejectionReasons || [])],
        downloadErrors: [...(item.downloadErrors || [])],
        uploadErrors: [...(item.uploadErrors || [])],
        succeededCount: Number(item.succeededCount || 0),
      });
      return;
    }
    for (const q of item.queriesUsed || []) {
      if (q && !prev.queriesUsed.includes(q)) prev.queriesUsed.push(q);
    }
    prev.candidatesFound += Number(item.candidatesFound || 0);
    prev.rejectedCount += Number(item.rejectedCount || 0);
    for (const r of item.rejectionReasons || []) {
      if (r && !prev.rejectionReasons.includes(r) && prev.rejectionReasons.length < 10) {
        prev.rejectionReasons.push(r);
      }
    }
    for (const e of item.downloadErrors || []) {
      if (e && !prev.downloadErrors.includes(e) && prev.downloadErrors.length < 8) {
        prev.downloadErrors.push(e);
      }
    }
    for (const e of item.uploadErrors || []) {
      if (e && !prev.uploadErrors.includes(e) && prev.uploadErrors.length < 8) {
        prev.uploadErrors.push(e);
      }
    }
    prev.succeededCount += Number(item.succeededCount || 0);
  };
  for (const item of existing || []) addOne(item);
  for (const item of incoming || []) addOne(item);
  return Array.from(map.values());
}

function normalizeSectionHeadingBlocks(
  rawBlocks: DentalfyBlock[],
  expectedHeading: string,
  sectionIndex: number,
  allowExtractLeadIntro: boolean
): { leadIntroBlocks: DentalfyBlock[]; sectionBlocks: DentalfyBlock[] } {
  const blocks = [...(rawBlocks || [])];
  let leadIntroBlocks: DentalfyBlock[] = [];
  const firstH2Idx = blocks.findIndex(
    (b) => b.type === "heading" && String((b.value as any)?.level || "h2").toLowerCase() !== "h3"
  );

  if (firstH2Idx >= 0) {
    if (allowExtractLeadIntro && firstH2Idx > 0) {
      leadIntroBlocks = blocks.slice(0, firstH2Idx);
    }
    const sectionSlice = blocks.slice(firstH2Idx);
    return {
      leadIntroBlocks,
      sectionBlocks: sectionSlice,
    };
  }

  if (allowExtractLeadIntro && blocks.length >= 2 && blocks[0].type === "text") {
    leadIntroBlocks = [blocks[0]];
    const rest = blocks.slice(1);
    return {
      leadIntroBlocks,
      sectionBlocks: [
        { id: `h2-sec-${sectionIndex}-${crypto.randomUUID().slice(0, 6)}`, type: "heading", value: { text: expectedHeading, level: "h2" } },
        ...rest,
      ],
    };
  }

  return {
    leadIntroBlocks: [],
    sectionBlocks: [
      { id: `h2-sec-${sectionIndex}-${crypto.randomUUID().slice(0, 6)}`, type: "heading", value: { text: expectedHeading, level: "h2" } },
      ...blocks,
    ],
  };
}

function summarizeSectionForRollingContext(heading: string, blocks: DentalfyBlock[]): string {
  const snippet = blocks
    .filter((b) => b.type !== "heading")
    .map(extractBlockPlainText)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
  return `- ${heading}: ${snippet}${snippet.length >= 220 ? "..." : ""}`;
}

function buildQualityGateFailureMessage(audit: {
  overallScore: number;
  thresholdUsed: number;
  unverifiedReferencesCount?: number;
  safetyFlags?: string[];
  revisionNotes?: string[];
  gateFailureReasons?: string[];
  criticalFailures?: string[];
}): string {
  const reasons: string[] = [];
  if (Array.isArray(audit.gateFailureReasons) && audit.gateFailureReasons.length > 0) {
    reasons.push(...audit.gateFailureReasons.slice(0, 3));
  } else {
    reasons.push(`امتیاز کیفیت (${audit.overallScore}/100) کمتر از حداقل حد نصاب (${audit.thresholdUsed}/100) است`);
    if (Number(audit.unverifiedReferencesCount || 0) > 0) {
      reasons.push(`${audit.unverifiedReferencesCount} منبع نامعتبر/تأییدنشده`);
    }
    if (Array.isArray(audit.safetyFlags) && audit.safetyFlags.length > 0) {
      reasons.push(`هشدارها: ${audit.safetyFlags.slice(0, 3).join("، ")}`);
    } else if (Array.isArray(audit.revisionNotes) && audit.revisionNotes.length > 0) {
      reasons.push(String(audit.revisionNotes[0]));
    }
  }
  if (
    Array.isArray(audit.criticalFailures) &&
    audit.criticalFailures.length > 0 &&
    !reasons.some((r) => r.includes(audit.criticalFailures![0]))
  ) {
    reasons.push(`ایراد بحرانی: ${audit.criticalFailures[0]}`);
  }
  return `ارسال به دنتالفای توسط گیت کیفیت مسدود شد: ${reasons.join(" | ")}`;
}

async function insertQualityReportRecord(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  audit: ReturnType<typeof evaluateArticleQuality>
): Promise<void> {
  const id = crypto.randomUUID();
  if (caps.hasQualityExplainabilityCols) {
    await db
      .prepare(
        `INSERT INTO quality_reports (
           id, job_id, overall_score, passed, threshold_used, dimensions_json,
           safety_flags_json, verified_references_count, unverified_references_count,
           reviewer_summary, revision_notes_json,
           dimension_breakdown_json, categorized_issues_json, gate_failure_reasons_json,
           normalization_json, evaluator_mode, word_count, persian_ratio
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        jobId,
        audit.overallScore,
        audit.passed ? 1 : 0,
        audit.thresholdUsed,
        JSON.stringify(audit.dimensions),
        JSON.stringify(audit.safetyFlags),
        audit.verifiedReferencesCount,
        audit.unverifiedReferencesCount,
        audit.reviewerSummary,
        JSON.stringify(audit.revisionNotes),
        JSON.stringify(audit.dimensionBreakdown || []),
        JSON.stringify(audit.categorizedIssues || []),
        JSON.stringify(audit.gateFailureReasons || []),
        JSON.stringify(audit.normalization || {}),
        audit.evaluatorMode || "ai_plus_deterministic",
        Number(audit.wordCount || 0),
        Number(audit.persianRatio || 0)
      )
      .run();
    return;
  }

  await db
    .prepare(
      `INSERT INTO quality_reports (
         id, job_id, overall_score, passed, threshold_used, dimensions_json,
         safety_flags_json, verified_references_count, unverified_references_count,
         reviewer_summary, revision_notes_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      jobId,
      audit.overallScore,
      audit.passed ? 1 : 0,
      audit.thresholdUsed,
      JSON.stringify(audit.dimensions),
      JSON.stringify(audit.safetyFlags),
      audit.verifiedReferencesCount,
      audit.unverifiedReferencesCount,
      audit.reviewerSummary,
      JSON.stringify(audit.revisionNotes)
    )
    .run();
}

async function logJob(
  db: D1DatabaseLike,
  jobId: string,
  level: "info" | "warn" | "error",
  category: string,
  message: string,
  extra?: { providerId?: string; modelId?: string; errorType?: string; details?: unknown }
) {
  try {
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
        extra?.details ? redactSensitiveString(JSON.stringify(extra.details)).slice(0, 2000) : null
      )
      .run();
  } catch {
    // non-fatal log insert
  }
}

async function emitStepEvent(params: {
  db: D1DatabaseLike;
  jobId: string;
  stepKey: string;
  event: StepLifecycleEvent;
  level?: "info" | "warn" | "error";
  executionId?: string;
  workerId?: string;
  providerId?: string;
  modelId?: string;
  durationMs?: number;
  errorCode?: string;
  message?: string;
  details?: Record<string, unknown>;
}) {
  const ts = new Date().toISOString();
  const payload = {
    event: params.event,
    job_id: params.jobId,
    step_key: params.stepKey,
    execution_id: params.executionId || null,
    worker_id: params.workerId || null,
    provider_id: params.providerId || null,
    model_id: params.modelId || null,
    duration_ms: params.durationMs ?? null,
    error_code: params.errorCode || null,
    timestamp: ts,
    ...(params.details || {}),
  };

  await logJob(
    params.db,
    params.jobId,
    params.level || "info",
    `step:${params.stepKey}`,
    params.message || `${params.event} (${params.stepKey})`,
    {
      providerId: params.providerId,
      modelId: params.modelId,
      errorType: params.errorCode || params.event,
      details: payload,
    }
  );
}

async function createNotification(
  db: D1DatabaseLike,
  eventType: string,
  severity: "info" | "warning" | "error" | "success",
  title: string,
  message: string,
  jobId?: string
) {
  try {
    await db
      .prepare(
        `INSERT INTO notification_events (id, event_type, severity, title, message, job_id)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(crypto.randomUUID(), eventType, severity, title, message, jobId || null)
      .run();
  } catch {
    // non-fatal
  }
}

async function runD1BatchChunked(
  db: D1DatabaseLike,
  statements: Array<ReturnType<D1DatabaseLike["prepare"]>>,
  chunkSize = 50
): Promise<void> {
  if (statements.length === 0) return;
  for (let i = 0; i < statements.length; i += chunkSize) {
    const chunk = statements.slice(i, i + chunkSize);
    if (typeof db.batch === "function") {
      await db.batch(chunk);
    } else {
      for (const stmt of chunk) {
        await stmt.run();
      }
    }
  }
}

export async function syncCategoriesAndArticleIndex(env: WorkerEnv): Promise<{
  categoriesSynced: number;
  articlesIndexed: number;
  indexAvailable: boolean;
}> {
  const categories = await fetchDentalfyCategories(env);
  let categoriesSynced = 0;

  const categoryStmts: Array<ReturnType<D1DatabaseLike["prepare"]>> = [];
  for (const cat of categories) {
    const id = `cat-${cat._id}`;
    categoryStmts.push(
      env.DB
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
    );
    categoriesSynced++;
  }
  await runD1BatchChunked(env.DB, categoryStmts, 50);

  let articlesIndexed = 0;
  let indexAvailable = false;
  try {
    const articles = await fetchDentalfyContentIndex(env);
    indexAvailable = true;
    const articleStmts: Array<ReturnType<D1DatabaseLike["prepare"]>> = [];
    for (const a of articles) {
      const normalized = normalizeEditorialText(a.normalizedTitle || a.title);
      const tagsJson = JSON.stringify(a.tags || []);
      const headingsJson = JSON.stringify(a.headings || []);
      articleStmts.push(
        env.DB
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
            normalized,
            a.category || "",
            a.status || "published",
            a.summary || "",
            tagsJson,
            headingsJson,
            a.isAiGenerated ? 1 : 0,
            a.publishedAt || a.createdAt || null
          )
      );

      articleStmts.push(
        env.DB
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
            normalized,
            a.slug || "",
            a.category || "",
            tagsJson,
            headingsJson,
            a.summary || "",
            computeShingleSignature(`${a.title} ${a.summary || ""} ${(a.headings || []).join(" ")}`)
          )
      );

      articlesIndexed++;
    }
    await runD1BatchChunked(env.DB, articleStmts, 50);
    await env.DB
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('dentalfy_index_last_sync', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
      )
      .bind(JSON.stringify({ syncedAt: new Date().toISOString(), articlesIndexed, categoriesSynced }))
      .run()
      .catch(() => {});
  } catch {
    indexAvailable = false;
  }

  return { categoriesSynced, articlesIndexed, indexAvailable };
}

export async function createArticleJob(db: D1DatabaseLike, opts: StartJobOptions): Promise<string> {
  const jobId = `job-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const idempotencyKey = `dfy-job-${jobId}`;
  const status: JobStatus = opts.scheduledFor ? "scheduled" : "queued";
  const caps = await getSchemaCapabilities(db);

  let defaultDepth: string = (caps.hasLongArticleCols || caps.hasMasterFixCols) ? "deep" : "standard";
  let defaultAudience: string = "دانشجویان و دندانپزشکان عمومی";
  let defaultEnableImages = true;
  try {
    const kvRow = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'generation_defaults'")
      .first<{ value_json: string }>();
    if (kvRow?.value_json) {
      const parsed = JSON.parse(kvRow.value_json) as Record<string, any>;
      const kvDepth =
        (typeof parsed.defaultDepth === "string" && parsed.defaultDepth.trim()) ||
        (typeof parsed.contentDepth === "string" && parsed.contentDepth.trim()) ||
        "";
      if (kvDepth) {
        defaultDepth = kvDepth;
      }
      if (typeof parsed.targetAudience === "string" && parsed.targetAudience.trim()) {
        defaultAudience = parsed.targetAudience.trim();
      }
      if (typeof parsed.enableImages === "boolean") {
        defaultEnableImages = parsed.enableImages;
      }
    }
  } catch {
    // ignore if bot_kv_settings missing in minimal test DB
  }

  const chosenDepth = opts.contentDepth || defaultDepth || "deep";
  const enableImages = opts.enableImages !== undefined ? opts.enableImages : defaultEnableImages;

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
      chosenDepth,
      opts.targetWordCount || null,
      opts.targetAudience || defaultAudience,
      opts.additionalInstructions || null,
      enableImages ? 1 : 0,
      opts.requestedSubmissionStatus === "draft"
        ? "draft"
        : opts.requestedSubmissionStatus === "published"
        ? "published"
        : "pending",
      opts.scheduledFor || null
    )
    .run();

  for (const s of PIPELINE_STEPS) {
    if (caps.hasStepVisibilityCols) {
      await db
        .prepare(
          `INSERT INTO job_steps (
             id, job_id, step_name, step_order, status,
             execution_type, execution_state, updated_at
           ) VALUES (?, ?, ?, ?, 'pending', ?, ?, datetime('now'))`
        )
        .bind(`${jobId}-${s.name}`, jobId, s.name, s.order, s.executionType, s.order === 1 ? "queued" : "waiting")
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO job_steps (id, job_id, step_name, step_order, status)
           VALUES (?, ?, ?, ?, 'pending')`
        )
        .bind(`${jobId}-${s.name}`, jobId, s.name, s.order)
        .run();
    }
  }

  await logJob(db, jobId, "info", "pipeline", `Job created (${opts.triggerType})`);
  await emitStepEvent({
    db,
    jobId,
    stepKey: "topic_selection",
    event: "step_queued",
    message: "Initial step topic_selection queued",
  });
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
    try {
      return JSON.parse(row.output_json) as T;
    } catch {
      return null;
    }
  }
  return null;
}

async function enqueueContinuationRecord(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  params: {
    jobId: string;
    stepName: string;
    triggerSource: string;
    hop?: number;
    availableAt?: string;
  }
): Promise<string | null> {
  if (!caps.hasContinuationQueueTable) return null;
  const nowIso = new Date().toISOString();
  const availableAt = params.availableAt || nowIso;
  try {
    const existing = await db
      .prepare(
        `SELECT id FROM job_continuation_queue
         WHERE job_id = ? AND step_name = ? AND status IN ('queued', 'dispatched')
         ORDER BY created_at DESC LIMIT 1`
      )
      .bind(params.jobId, params.stepName)
      .first<{ id: string }>();

    if (existing?.id) {
      await db
        .prepare(
          `UPDATE job_continuation_queue
           SET trigger_source = ?, hop = ?, available_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(params.triggerSource, params.hop ?? 0, availableAt, nowIso, existing.id)
        .run();
      return existing.id;
    }

    const queueId = `q-${crypto.randomUUID().slice(0, 12)}`;
    await db
      .prepare(
        `INSERT INTO job_continuation_queue (
           id, job_id, step_name, trigger_source, status, attempts, hop, available_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?)`
      )
      .bind(queueId, params.jobId, params.stepName, params.triggerSource, params.hop ?? 0, availableAt, nowIso, nowIso)
      .run();
    return queueId;
  } catch {
    return null;
  }
}

export async function cancelJobContinuations(
  db: D1DatabaseLike,
  jobId: string,
  reason = "cancelled"
): Promise<void> {
  try {
    const hasQ = await hasTable(db, "job_continuation_queue");
    if (!hasQ) return;
    await db
      .prepare(
        `UPDATE job_continuation_queue
         SET status = 'cancelled', last_error = ?, updated_at = datetime('now')
         WHERE job_id = ? AND status IN ('queued', 'claimed', 'dispatched')`
      )
      .bind(reason, jobId)
      .run();
  } catch {
    // non-fatal cleanup
  }
}

async function markContinuationCompleted(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName?: string
): Promise<void> {
  if (!caps.hasContinuationQueueTable) return;
  try {
    const nowIso = new Date().toISOString();
    if (stepName) {
      await db
        .prepare(
          `UPDATE job_continuation_queue
           SET status = 'completed', completed_at = ?, updated_at = ?
           WHERE job_id = ? AND step_name = ? AND status IN ('queued', 'claimed', 'dispatched')`
        )
        .bind(nowIso, nowIso, jobId, stepName)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE job_continuation_queue
           SET status = 'completed', completed_at = ?, updated_at = ?
           WHERE job_id = ? AND status IN ('queued', 'claimed', 'dispatched')`
        )
        .bind(nowIso, nowIso, jobId)
        .run();
    }
  } catch {
    // non-fatal
  }
}

async function markStepQueued(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  executionId?: string,
  workerId?: string,
  opts?: {
    triggerSource?: string;
    hop?: number;
    scheduledStepsInRun?: Set<string>;
  }
): Promise<string | null> {
  const meta = STEP_METADATA[stepName];
  const nowIso = new Date().toISOString();
  const dedupeKey = `${jobId}::${stepName}`;
  const alreadyEmittedThisRun = Boolean(opts?.scheduledStepsInRun?.has(dedupeKey));

  if (caps.hasStepVisibilityCols) {
    await db
      .prepare(
        `UPDATE job_steps
         SET execution_type = COALESCE(NULLIF(execution_type, 'pending'), ?),
             execution_state = CASE WHEN status = 'completed' THEN 'completed' ELSE 'queued' END,
             updated_at = ?
         WHERE job_id = ? AND step_name = ? AND status != 'completed'`
      )
      .bind(meta?.executionType || "ai_model", nowIso, jobId, stepName)
      .run();
  }

  const queueId = await enqueueContinuationRecord(db, caps, {
    jobId,
    stepName,
    triggerSource: opts?.triggerSource || "stage_completed",
    hop: opts?.hop ?? 0,
  });

  if (!alreadyEmittedThisRun) {
    opts?.scheduledStepsInRun?.add(dedupeKey);
    await emitStepEvent({
      db,
      jobId,
      stepKey: stepName,
      event: "next_step_scheduled",
      executionId,
      workerId,
      message: `Scheduled next step ${stepName}`,
      details: { queueId, lifecycle: "NEXT_STAGE_CREATED" },
    });
    await emitStepEvent({
      db,
      jobId,
      stepKey: stepName,
      event: "step_queued",
      executionId,
      workerId,
      message: `Queued step ${stepName}`,
      details: { queueId, lifecycle: "NEXT_STAGE_QUEUED" },
    });
  }

  return queueId;
}

async function markStepRunning(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  jobStatus: JobStatus,
  ctx: { executionId: string; workerId: string; leaseDurationMs: number; stepInput?: unknown }
) {
  const meta = STEP_METADATA[stepName];
  const nowIso = new Date().toISOString();
  const leaseExpiresIso = new Date(Date.now() + ctx.leaseDurationMs).toISOString();

  if (caps.hasJobVisibilityCols) {
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = ?, current_stage = ?, execution_id = ?, worker_id = ?,
             last_heartbeat_at = ?, last_progress_at = ?, lease_expires_at = ?,
             error_summary = NULL, updated_at = ?
         WHERE id = ? AND (lease_owner = ? OR lease_owner IS NULL)`
      )
      .bind(
        jobStatus,
        stepName,
        ctx.executionId,
        ctx.workerId,
        nowIso,
        nowIso,
        leaseExpiresIso,
        nowIso,
        jobId,
        ctx.workerId
      )
      .run();
  } else {
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = ?, current_stage = ?, lease_expires_at = ?, error_summary = NULL, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(jobStatus, stepName, leaseExpiresIso, jobId)
      .run();
  }

  if (caps.hasStepVisibilityCols) {
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'running',
             execution_type = ?,
             execution_state = 'running',
             execution_id = ?,
             worker_id = ?,
             attempt_number = COALESCE(attempt_number, 0) + 1,
             started_at = COALESCE(started_at, ?),
             last_heartbeat_at = ?,
             last_progress_at = ?,
             lease_expires_at = ?,
             updated_at = ?,
             error_message = NULL,
             error_code = NULL,
             waiting_reason = NULL,
             next_retry_at = NULL
         WHERE job_id = ? AND step_name = ? AND status != 'completed'`
      )
      .bind(
        meta?.executionType || "ai_model",
        ctx.executionId,
        ctx.workerId,
        nowIso,
        nowIso,
        nowIso,
        leaseExpiresIso,
        nowIso,
        jobId,
        stepName
      )
      .run();
  } else {
    await db
      .prepare(
        "UPDATE job_steps SET status = 'running', started_at = datetime('now'), error_message = NULL WHERE job_id = ? AND step_name = ?"
      )
      .bind(jobId, stepName)
      .run();
  }

  if (caps.hasStepCheckpointCols && ctx.stepInput !== undefined) {
    await db
      .prepare("UPDATE job_steps SET input_json = ? WHERE job_id = ? AND step_name = ? AND execution_id = ?")
      .bind(JSON.stringify(ctx.stepInput), jobId, stepName, ctx.executionId)
      .run()
      .catch(() => {});
  }

  await markContinuationCompleted(db, caps, jobId, stepName);

  await emitStepEvent({
    db,
    jobId,
    stepKey: stepName,
    event: "step_started",
    executionId: ctx.executionId,
    workerId: ctx.workerId,
    message: `Step ${stepName} started (${meta?.executionType || "ai_model"})`,
    details: { lifecycle: "STAGE_EXECUTION_STARTED" },
  });
}

export interface HeartbeatUpdateResult {
  ok: boolean;
  code: "HEARTBEAT_UPDATED" | "HEARTBEAT_UPDATE_FAILED" | "LEASE_LOST" | "JOB_STOPPED";
  changes: number;
  error?: string;
}

async function touchStepHeartbeat(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  ctx: {
    executionId: string;
    workerId: string;
    leaseDurationMs: number;
    executionState?: StepExecutionState;
    providerId?: string;
    modelId?: string;
    attemptNumber?: number;
    errorCode?: string | null;
    waitingReason?: string | null;
    nextRetryAt?: string | null;
    progressMade?: boolean;
    emitLogEvent?: StepLifecycleEvent;
    message?: string;
    durationMs?: number;
    details?: Record<string, unknown>;
  }
): Promise<HeartbeatUpdateResult> {
  const nowIso = new Date().toISOString();
  const leaseExpiresIso = new Date(Date.now() + ctx.leaseDurationMs).toISOString();
  let totalChanges = 0;

  try {
    if (caps.hasJobVisibilityCols) {
      const jobRes = await db
        .prepare(
          `UPDATE article_jobs
           SET last_heartbeat_at = ?,
               last_progress_at = CASE WHEN ? THEN ? ELSE last_progress_at END,
               lease_expires_at = ?,
               updated_at = ?
           WHERE id = ? AND execution_id = ? AND status NOT IN ('paused', 'cancelled', 'completed', 'submitted')`
        )
        .bind(nowIso, ctx.progressMade ? 1 : 0, nowIso, leaseExpiresIso, nowIso, jobId, ctx.executionId)
        .run();
      totalChanges += Number(jobRes.meta?.changes || 0);
      if (jobRes.meta && jobRes.meta.changes === 0) {
        const fresh = await db
          .prepare("SELECT status, execution_id FROM article_jobs WHERE id = ?")
          .bind(jobId)
          .first<{ status: string; execution_id: string | null }>()
          .catch(() => null);
        const stopped = fresh?.status === "paused" || fresh?.status === "cancelled";
        await emitStepEvent({
          db,
          jobId,
          stepKey: stepName,
          event: "LEASE_LOST",
          level: "warn",
          executionId: ctx.executionId,
          workerId: ctx.workerId,
          errorCode: stopped ? "JOB_STOPPED" : "LEASE_LOST",
          message: stopped
            ? `Heartbeat detected job ${jobId} is ${fresh?.status} during ${stepName}`
            : `Execution ${ctx.executionId} lost lease ownership on job ${jobId} (current execution_id=${fresh?.execution_id || "none"})`,
        });
        return {
          ok: false,
          code: stopped ? "JOB_STOPPED" : "LEASE_LOST",
          changes: 0,
        };
      }
    } else {
      const legacyJobRes = await db
        .prepare(
          `UPDATE article_jobs
           SET lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND (lease_owner = ? OR lease_owner IS NULL) AND status NOT IN ('paused', 'cancelled', 'completed', 'submitted')`
        )
        .bind(leaseExpiresIso, nowIso, jobId, ctx.workerId)
        .run();
      totalChanges += Number(legacyJobRes.meta?.changes || 0);
      if (legacyJobRes.meta && legacyJobRes.meta.changes === 0) {
        const fresh = await db
          .prepare("SELECT status FROM article_jobs WHERE id = ?")
          .bind(jobId)
          .first<{ status: string }>()
          .catch(() => null);
        const stopped = fresh?.status === "paused" || fresh?.status === "cancelled";
        return { ok: false, code: stopped ? "JOB_STOPPED" : "LEASE_LOST", changes: 0 };
      }
    }

    if (caps.hasStepVisibilityCols) {
      const stepRes = await db
        .prepare(
          `UPDATE job_steps
           SET last_heartbeat_at = ?,
               last_progress_at = CASE WHEN ? THEN ? ELSE last_progress_at END,
               lease_expires_at = ?,
               updated_at = ?,
               execution_state = COALESCE(?, execution_state),
               provider_id = COALESCE(?, provider_id),
               model_id = COALESCE(?, model_id),
               attempt_number = CASE WHEN ? IS NOT NULL THEN ? ELSE attempt_number END,
               error_code = ?,
               waiting_reason = ?,
               next_retry_at = ?
           WHERE job_id = ? AND step_name = ? AND execution_id = ? AND status = 'running'`
        )
        .bind(
          nowIso,
          ctx.progressMade ? 1 : 0,
          nowIso,
          leaseExpiresIso,
          nowIso,
          ctx.executionState || null,
          ctx.providerId || null,
          ctx.modelId || null,
          ctx.attemptNumber ?? null,
          ctx.attemptNumber ?? null,
          ctx.errorCode ?? null,
          ctx.waitingReason ?? null,
          ctx.nextRetryAt ?? null,
          jobId,
          stepName,
          ctx.executionId
        )
        .run();
      totalChanges += Number(stepRes.meta?.changes || 0);
      if (stepRes.meta && stepRes.meta.changes === 0) {
        await emitStepEvent({
          db,
          jobId,
          stepKey: stepName,
          event: "LEASE_LOST",
          level: "warn",
          executionId: ctx.executionId,
          workerId: ctx.workerId,
          errorCode: "LEASE_LOST",
          message: `Step ${stepName} no longer owned by execution ${ctx.executionId}`,
        });
        return { ok: false, code: "LEASE_LOST", changes: 0 };
      }
    } else if (ctx.providerId || ctx.modelId) {
      const stepRes = await db
        .prepare(
          `UPDATE job_steps
           SET provider_id = COALESCE(?, provider_id), model_id = COALESCE(?, model_id)
           WHERE job_id = ? AND step_name = ? AND status = 'running'`
        )
        .bind(ctx.providerId || null, ctx.modelId || null, jobId, stepName)
        .run();
      totalChanges += Number(stepRes.meta?.changes || 0);
    }
  } catch (err: any) {
    const safeErr = redactSensitiveString(String(err?.message || err || "D1 heartbeat update error"));
    console.error(
      JSON.stringify({
        event: "HEARTBEAT_UPDATE_FAILED",
        jobId,
        stepName,
        executionId: ctx.executionId,
        error: safeErr,
      })
    );
    await emitStepEvent({
      db,
      jobId,
      stepKey: stepName,
      event: "HEARTBEAT_UPDATE_FAILED",
      level: "error",
      executionId: ctx.executionId,
      workerId: ctx.workerId,
      errorCode: "HEARTBEAT_UPDATE_FAILED",
      message: `D1 heartbeat persistence failed during ${stepName}: ${safeErr}`,
    }).catch(() => {});
    return {
      ok: false,
      code: "HEARTBEAT_UPDATE_FAILED",
      changes: 0,
      error: safeErr,
    };
  }

  if (ctx.emitLogEvent) {
    const mergedDetails =
      ctx.emitLogEvent === "step_heartbeat"
        ? { lifecycle: "HEARTBEAT_UPDATED", ...(ctx.details || {}) }
        : ctx.details;
    await emitStepEvent({
      db,
      jobId,
      stepKey: stepName,
      event: ctx.emitLogEvent,
      executionId: ctx.executionId,
      workerId: ctx.workerId,
      providerId: ctx.providerId,
      modelId: ctx.modelId,
      durationMs: ctx.durationMs,
      errorCode: ctx.errorCode || undefined,
      message: ctx.message,
      details: mergedDetails,
    });
  }

  return { ok: true, code: "HEARTBEAT_UPDATED", changes: totalChanges };
}

async function markStepCompleted(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  output: unknown,
  providerId?: string,
  modelId?: string,
  durationMs?: number,
  ctx?: { executionId: string; workerId: string; recoveryOverride?: boolean }
): Promise<{ committed: boolean }> {
  const meta = STEP_METADATA[stepName];
  const nowIso = new Date().toISOString();
  const serialized = JSON.stringify(output);
  let committed = true;

  if (caps.hasStepVisibilityCols) {
    const useStrictExecutionCas = Boolean(ctx?.executionId && !ctx?.recoveryOverride);
    const res = useStrictExecutionCas
      ? await db
          .prepare(
            `UPDATE job_steps
             SET status = 'completed',
                 execution_type = COALESCE(NULLIF(execution_type, 'pending'), ?),
                 execution_state = 'completed',
                 output_json = ?,
                 provider_id = ?,
                 model_id = ?,
                 duration_ms = ?,
                 completed_at = ?,
                 last_heartbeat_at = ?,
                 last_progress_at = ?,
                 lease_expires_at = NULL,
                 error_message = NULL,
                 error_code = NULL,
                 waiting_reason = NULL,
                 next_retry_at = NULL,
                 updated_at = ?
             WHERE job_id = ? AND step_name = ? AND execution_id = ? AND status = 'running'`
          )
          .bind(
            meta?.executionType || "ai_model",
            serialized,
            providerId || null,
            modelId || null,
            durationMs || 0,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            jobId,
            stepName,
            ctx!.executionId
          )
          .run()
      : await db
          .prepare(
            `UPDATE job_steps
             SET status = 'completed',
                 execution_type = COALESCE(NULLIF(execution_type, 'pending'), ?),
                 execution_state = 'completed',
                 output_json = ?,
                 provider_id = ?,
                 model_id = ?,
                 duration_ms = ?,
                 completed_at = ?,
                 last_heartbeat_at = ?,
                 last_progress_at = ?,
                 lease_expires_at = NULL,
                 error_message = NULL,
                 error_code = NULL,
                 waiting_reason = NULL,
                 next_retry_at = NULL,
                 updated_at = ?
             WHERE job_id = ? AND step_name = ?`
          )
          .bind(
            meta?.executionType || "ai_model",
            serialized,
            providerId || null,
            modelId || null,
            durationMs || 0,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            jobId,
            stepName
          )
          .run();

    committed = !res.meta || res.meta.changes > 0;
    if (!committed) {
      await emitStepEvent({
        db,
        jobId,
        stepKey: stepName,
        event: "LEASE_LOST",
        level: "warn",
        executionId: ctx?.executionId,
        workerId: ctx?.workerId,
        errorCode: "LEASE_LOST",
        message: `Refused stale completion of ${stepName}: execution ${ctx?.executionId || "unknown"} no longer owns step`,
      });
      return { committed: false };
    }
  } else {
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'completed', output_json = ?, provider_id = ?, model_id = ?, duration_ms = ?, completed_at = datetime('now'), error_message = NULL
         WHERE job_id = ? AND step_name = ?`
      )
      .bind(serialized, providerId || null, modelId || null, durationMs || 0, jobId, stepName)
      .run();
  }

  await emitStepEvent({
    db,
    jobId,
    stepKey: stepName,
    event: "step_completed",
    executionId: ctx?.executionId,
    workerId: ctx?.workerId,
    providerId,
    modelId,
    durationMs,
    message: `Step ${stepName} completed cleanly`,
    details: { lifecycle: "WORKFLOW_STAGE_COMPLETED" },
  });
  return { committed: true };
}

async function markStepFailed(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  errorMessage: string,
  opts?: {
    executionId?: string;
    workerId?: string;
    recoveryOverride?: boolean;
    executionState?: StepExecutionState;
    errorCode?: string;
    nextRetryAt?: string | null;
    waitingReason?: string | null;
    isTimeout?: boolean;
  }
) {
  const safeErr = redactSensitiveString(errorMessage).slice(0, 500);
  const nowIso = new Date().toISOString();

  if (caps.hasStepVisibilityCols) {
    const strictCas = Boolean(opts?.executionId && !opts?.recoveryOverride);
    const res = strictCas
      ? await db
          .prepare(
            `UPDATE job_steps
             SET status = 'failed',
                 execution_state = ?,
                 error_message = ?,
                 error_code = ?,
                 waiting_reason = ?,
                 next_retry_at = ?,
                 lease_expires_at = NULL,
                 updated_at = ?
             WHERE job_id = ? AND step_name = ? AND (execution_id = ? OR (execution_id IS NULL AND status = 'pending')) AND status != 'completed'`
          )
          .bind(
            opts?.executionState || "recoverable_failure",
            safeErr,
            opts?.errorCode || "STEP_FAILED",
            opts?.waitingReason || safeErr,
            opts?.nextRetryAt || null,
            nowIso,
            jobId,
            stepName,
            opts!.executionId
          )
          .run()
      : await db
          .prepare(
            `UPDATE job_steps
             SET status = 'failed',
                 execution_state = ?,
                 error_message = ?,
                 error_code = ?,
                 waiting_reason = ?,
                 next_retry_at = ?,
                 lease_expires_at = NULL,
                 updated_at = ?
             WHERE job_id = ? AND step_name = ? AND (execution_id = ? OR execution_id IS NULL OR ? IS NULL)`
          )
          .bind(
            opts?.executionState || "recoverable_failure",
            safeErr,
            opts?.errorCode || "STEP_FAILED",
            opts?.waitingReason || safeErr,
            opts?.nextRetryAt || null,
            nowIso,
            jobId,
            stepName,
            opts?.executionId || null,
            opts?.executionId || null
          )
          .run();

    if (res.meta && res.meta.changes === 0 && strictCas) {
      return;
    }
  } else {
    await db
      .prepare("UPDATE job_steps SET status = 'failed', error_message = ? WHERE job_id = ? AND step_name = ?")
      .bind(safeErr, jobId, stepName)
      .run();
  }

  await emitStepEvent({
    db,
    jobId,
    stepKey: stepName,
    event: opts?.isTimeout
      ? "step_timeout"
      : opts?.executionState === "waiting_for_provider"
      ? "step_waiting_for_provider"
      : "step_failed",
    level: opts?.executionState === "waiting_for_provider" ? "warn" : "error",
    executionId: opts?.executionId,
    workerId: opts?.workerId,
    errorCode: opts?.errorCode || (opts?.isTimeout ? "STEP_TIMEOUT" : "STEP_FAILED"),
    message: safeErr,
    details: {
      nextRetryAt: opts?.nextRetryAt || null,
      executionState: opts?.executionState || "recoverable_failure",
    },
  });
}

async function runDatabaseOperation<T>(
  db: D1DatabaseLike,
  caps: SchemaCapabilities,
  jobId: string,
  stepName: string,
  ctx: { executionId: string; workerId: string; leaseDurationMs: number },
  opLabel: string,
  fn: () => Promise<T>
): Promise<T> {
  await touchStepHeartbeat(db, caps, jobId, stepName, {
    ...ctx,
    executionState: "waiting_for_db",
    progressMade: true,
    emitLogEvent: "step_database_operation_started",
    message: `DB operation started: ${opLabel}`,
  });
  try {
    const res = await runWithStepTimeout(fn, 15_000, `${stepName}:db:${opLabel}`);
    await emitStepEvent({
      db,
      jobId,
      stepKey: stepName,
      event: "step_database_operation_completed",
      executionId: ctx.executionId,
      workerId: ctx.workerId,
      message: `DB operation completed: ${opLabel}`,
    });
    return res;
  } catch (err: any) {
    const msg = redactSensitiveString(String(err?.message || "Database operation failed"));
    const wrapped: any = new Error(`Database operation "${opLabel}" failed at stage "${stepName}": ${msg}`);
    wrapped.code = err?.code || "DB_OPERATION_FAILED";
    throw wrapped;
  }
}

function buildAiProgressHook(params: {
  db: D1DatabaseLike;
  caps: SchemaCapabilities;
  jobId: string;
  stepName: string;
  executionId: string;
  workerId: string;
  leaseDurationMs: number;
  onLeaseLost?: (reason: string) => void;
  onJobStopped?: (reason: string) => void;
  onHeartbeatFailure?: (err: string) => void;
}) {
  let consecutiveHbFailures = 0;
  return async (evt: OrchestrationProgressEvent) => {
    const eventMap: Record<OrchestrationProgressEvent["phase"], StepLifecycleEvent> = {
      selecting_model: "step_progress",
      ai_request_started: "step_ai_request_started",
      ai_heartbeat: "step_heartbeat",
      ai_request_completed: "step_ai_request_completed",
      ai_request_failed: "step_ai_request_failed",
    };

    const rankTag = evt.preferenceRank
      ? ` [rank #${evt.preferenceRank} (${evt.preferenceMode || "preferred"})]`
      : evt.preferenceMode
        ? ` [${evt.preferenceMode}]`
        : " [auto]";
    const probeTag = evt.isHalfOpenProbe ? " [half-open probe]" : "";
    const fallbackTag =
      evt.fallbackUsed && evt.fallbackReason ? ` — fallback: ${evt.fallbackReason}` : "";

    const stepEventDetails =
      evt.phase === "ai_request_started" ||
      evt.phase === "ai_request_completed" ||
      evt.phase === "ai_request_failed"
        ? {
            preference_mode: evt.preferenceMode ?? null,
            preference_rank: evt.preferenceRank ?? null,
            is_half_open_probe: Boolean(evt.isHalfOpenProbe),
            selection_score: evt.selectionScore ?? null,
            fallback_used: Boolean(evt.fallbackUsed),
            fallback_reason: evt.fallbackReason || null,
            skipped_preferred_models: evt.skippedPreferredModels || [],
          }
        : undefined;

    const hbRes = await touchStepHeartbeat(params.db, params.caps, params.jobId, params.stepName, {
      executionId: params.executionId,
      workerId: params.workerId,
      leaseDurationMs: params.leaseDurationMs,
      executionState: evt.phase === "ai_request_failed" ? "retrying" : "running",
      providerId: evt.providerId,
      modelId: evt.modelId,
      attemptNumber: evt.attemptNumber,
      errorCode: evt.errorCode || null,
      waitingReason:
        evt.phase === "ai_request_failed"
          ? `خطای ${evt.errorCode || "مدل"} روی ${evt.modelId || "مدل"}؛ در حال جایگزینی خودکار...`
          : null,
      progressMade: evt.phase !== "ai_heartbeat",
      emitLogEvent: eventMap[evt.phase],
      durationMs: evt.durationMs,
      details: stepEventDetails,
      message:
        evt.phase === "selecting_model"
          ? `Selecting best AI model for ${params.stepName}`
          : evt.phase === "ai_request_started"
          ? `Calling ${evt.providerId}/${evt.modelId}${rankTag}${probeTag} (attempt ${evt.attemptNumber || 1})${fallbackTag}`
          : evt.phase === "ai_heartbeat"
          ? `Active heartbeat waiting on ${evt.providerId}/${evt.modelId} (${evt.durationMs || 0}ms)`
          : evt.phase === "ai_request_completed"
          ? `AI response received from ${evt.providerId}/${evt.modelId}${rankTag}${probeTag} in ${evt.durationMs || 0}ms${fallbackTag}`
          : `AI attempt failed on ${evt.providerId}/${evt.modelId}${rankTag}: ${evt.errorCode || "error"}`,
    });

    if (hbRes.ok) {
      consecutiveHbFailures = 0;
      return;
    }

    if (hbRes.code === "JOB_STOPPED") {
      params.onJobStopped?.(`Job ${params.jobId} was paused or cancelled during ${params.stepName}`);
    } else if (hbRes.code === "LEASE_LOST") {
      params.onLeaseLost?.(`Execution ${params.executionId} lost lease during ${params.stepName}`);
    } else if (hbRes.code === "HEARTBEAT_UPDATE_FAILED") {
      consecutiveHbFailures++;
      params.onHeartbeatFailure?.(hbRes.error || "D1 heartbeat update failed");
      if (consecutiveHbFailures >= 3) {
        params.onLeaseLost?.(`Repeated D1 heartbeat write failures (${consecutiveHbFailures}) during ${params.stepName}`);
      }
    }
  };
}

/**
 * Evaluates whether a job and its active step appear stalled (stale heartbeat + expired lease).
 */
export function isJobStalled(
  job: Record<string, any>,
  steps: Array<Record<string, any>> = [],
  now = new Date(),
  staleThresholdMs = DEFAULT_STALE_HEARTBEAT_MS
): { stalled: boolean; reason: string | null; stalledStepKey: string | null; ageMs: number | null } {
  const terminalOrWaiting = [
    "completed",
    "submitted",
    "cancelled",
    "paused",
    "failed",
    "failed_quality_threshold",
    "needs_review",
    "submission_pending_verification",
    "submission_verification_failed",
    "submission_failed",
    "waiting_for_provider",
    "scheduled",
  ];
  if (terminalOrWaiting.includes(String(job?.status || ""))) {
    return { stalled: false, reason: null, stalledStepKey: null, ageMs: null };
  }

  const nowMs = now.getTime();
  const leaseExpMs = parseDbUtc(job?.lease_expires_at) ?? NaN;
  const leaseExpired = Number.isNaN(leaseExpMs) || leaseExpMs <= nowMs;

  const runningStep = steps.find((s) => s.status === "running");
  const heartbeatRaw =
    runningStep?.last_heartbeat_at ||
    runningStep?.started_at ||
    job?.last_heartbeat_at ||
    job?.updated_at ||
    job?.started_at;
  const heartbeatMs = parseDbUtc(heartbeatRaw) ?? NaN;
  const ageMs = Number.isNaN(heartbeatMs) ? null : Math.max(0, nowMs - heartbeatMs);
  const heartbeatStale = ageMs !== null && ageMs >= staleThresholdMs;

  if (runningStep && leaseExpired && (heartbeatStale || (!runningStep.last_heartbeat_at && ageMs === null))) {
    return {
      stalled: true,
      reason: `مرحله ${runningStep.step_name} بدون ضربان قلب فعال بیش از حد مجاز (${Math.round((ageMs || staleThresholdMs) / 1000)} ثانیه) متوقف مانده است.`,
      stalledStepKey: String(runningStep.step_name),
      ageMs,
    };
  }

  if (!runningStep && job?.status !== "queued" && leaseExpired && heartbeatStale) {
    return {
      stalled: true,
      reason: `وضعیت کار (${job.status}) بدون اجراء یا Lease معتبر متوقف شده است.`,
      stalledStepKey: job?.current_stage ? String(job.current_stage) : null,
      ageMs,
    };
  }

  return { stalled: false, reason: null, stalledStepKey: null, ageMs };
}

export interface ContinuationDispatchRequest {
  jobId: string;
  nextStepName: string;
  hop: number;
  queueId: string | null;
  triggerSource: string;
}

/**
 * Safely recovers stale/abandoned running jobs after Worker isolate kills or timeouts
 * without ever interrupting a valid active lease or discarding completed checkpoints.
 */
export async function detectAndRecoverStalledJobs(
  env: WorkerEnv,
  options?: {
    now?: Date;
    staleThresholdMs?: number;
    autoResume?: boolean;
    adapterFactory?: AdapterFactory;
    dispatchContinuation?: (req: ContinuationDispatchRequest) => Promise<void>;
    runPipelineFn?: (args: {
      env: WorkerEnv;
      jobId: string;
      adapterFactory?: AdapterFactory;
      maxInvocationDurationMs?: number;
      dispatchContinuation?: (req: ContinuationDispatchRequest) => Promise<void>;
    }) => Promise<unknown>;
  }
): Promise<{
  checkedCount: number;
  recoveredCount: number;
  recoveredJobIds: string[];
  dispatchedJobIds: string[];
  skippedActiveCount: number;
}> {
  const db = env.DB;
  const now = options?.now || new Date();
  const staleThresholdMs = options?.staleThresholdMs ?? DEFAULT_STALE_HEARTBEAT_MS;
  const caps = await getSchemaCapabilities(db);

  const candidates = await db
    .prepare(
      `SELECT * FROM article_jobs
       WHERE status NOT IN ('completed','submitted','cancelled','paused','failed','needs_review','failed_quality_threshold','submission_pending_verification','submission_verification_failed','submission_failed','waiting_for_provider','scheduled')
       ORDER BY updated_at ASC
       LIMIT 25`
    )
    .all<Record<string, any>>();

  let recoveredCount = 0;
  let skippedActiveCount = 0;
  const recoveredJobIds: string[] = [];
  const dispatchedJobIds: string[] = [];

  for (const job of candidates.results) {
    const stepsRes = await db
      .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
      .bind(job.id)
      .all<Record<string, any>>();
    const check = isJobStalled(job, stepsRes.results, now, staleThresholdMs);

    if (!check.stalled) {
      const jExpMs = parseDbUtc(job.lease_expires_at);
      if (job.lease_owner && jExpMs !== null && jExpMs > now.getTime()) {
        skippedActiveCount++;
      }
      continue;
    }

    const nowIso = now.toISOString();
    const priorStalledCount = caps.hasJobVisibilityCols ? Number(job.stalled_count || 0) : 0;
    const MAX_STALE_RECOVERIES = 5;
    if (caps.hasJobVisibilityCols && priorStalledCount >= MAX_STALE_RECOVERIES) {
      const escalateStep = check.stalledStepKey || String(job.current_stage || "unknown");
      const escalateReason = `توقف مکرر در مرحله ${escalateStep} (${priorStalledCount} بار بازیابی ناموفق)؛ نیازمند بررسی مدل هوش مصنوعی یا تنظیمات.`;
      const escalateRes = await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'needs_review',
               ${caps.hasAuditGapsCols ? "needs_review_reason = ?, needs_review_at = ?," : ""}
               ${caps.hasJobContinuationCols ? "last_error_code = 'STALE_RECOVERY_LIMIT_EXCEEDED', pause_reason = NULL," : ""}
               lease_owner = NULL,
               lease_expires_at = NULL,
               execution_id = NULL,
               worker_id = NULL,
               error_summary = ?,
               updated_at = ?
           WHERE id = ?
             AND status NOT IN ('completed','submitted','cancelled','paused','failed','needs_review','failed_quality_threshold','submission_pending_verification','submission_verification_failed','submission_failed','waiting_for_provider','scheduled')
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .bind(
          ...(caps.hasAuditGapsCols
            ? [escalateReason, nowIso, escalateReason, nowIso, job.id, nowIso]
            : [escalateReason, nowIso, job.id, nowIso])
        )
        .run();
      if (escalateRes.meta && escalateRes.meta.changes === 0) {
        continue;
      }
      await cancelJobContinuations(db, String(job.id), "stale_recovery_limit_exceeded").catch(() => {});
      for (const rs of stepsRes.results.filter((s) => s.status === "running")) {
        await markStepFailed(db, caps, String(job.id), String(rs.step_name), escalateReason, {
          executionId: rs.execution_id ? String(rs.execution_id) : undefined,
          recoveryOverride: true,
          executionState: "waiting_for_review",
          errorCode: "STALE_RECOVERY_LIMIT_EXCEEDED",
        });
      }
      await recordActivityLog(db, {
        severity: "WARNING",
        category: "retry",
        action: "stale_recovery_limit_exceeded",
        description: `کار ${job.id} پس از ${priorStalledCount} بار توقف در مرحله ${escalateStep} به وضعیت نیازمند بررسی انسانی (needs_review) منتقل شد.`,
        status: "warning",
        jobId: String(job.id),
        errorCode: "STALE_RECOVERY_LIMIT_EXCEEDED",
      }).catch(() => {});
      await createNotification(
        db,
        "stale_recovery_limit_exceeded",
        "warning",
        "توقف مکرر کار در یک مرحله",
        escalateReason,
        String(job.id)
      ).catch(() => {});
      continue;
    }

    // Acquire conditional ownership of stale recovery via SQL CAS so concurrent recoveries do not race
    const recoveryClaimRes = caps.hasJobVisibilityCols
      ? caps.hasJobContinuationCols
        ? await db
            .prepare(
              `UPDATE article_jobs
               SET status = 'queued',
                   lease_owner = NULL,
                   lease_expires_at = NULL,
                   execution_id = NULL,
                   worker_id = NULL,
                   pause_reason = NULL,
                   last_error_code = 'STALE_EXECUTION_RECOVERED',
                   stalled_count = COALESCE(stalled_count, 0) + 1,
                   error_summary = ?,
                   updated_at = ?
                 WHERE id = ?
                   AND status NOT IN ('completed','submitted','cancelled','paused','failed','failed_quality_threshold','submission_pending_verification','submission_verification_failed','submission_failed','waiting_for_provider','scheduled')
                   AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
            )
            .bind(
              `بازیابی خودکار از توقف اجرای مرحله ${check.stalledStepKey || job.current_stage || ""}`,
              nowIso,
              job.id,
              nowIso
            )
            .run()
        : await db
            .prepare(
              `UPDATE article_jobs
               SET status = 'queued',
                   lease_owner = NULL,
                   lease_expires_at = NULL,
                   execution_id = NULL,
                   worker_id = NULL,
                   stalled_count = COALESCE(stalled_count, 0) + 1,
                   error_summary = ?,
                   updated_at = ?
               WHERE id = ?
                 AND status NOT IN ('completed','submitted','cancelled','paused','failed','failed_quality_threshold','submission_pending_verification','submission_verification_failed','submission_failed','waiting_for_provider','scheduled')
                 AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
            )
            .bind(
              `بازیابی خودکار از توقف اجرای مرحله ${check.stalledStepKey || job.current_stage || ""}`,
              nowIso,
              job.id,
              nowIso
            )
            .run()
      : await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'queued',
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 error_summary = ?,
                 updated_at = datetime('now')
             WHERE id = ?
               AND status NOT IN ('completed','submitted','cancelled','paused','failed','failed_quality_threshold','submission_pending_verification','submission_verification_failed','submission_failed','waiting_for_provider','scheduled')
               AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
          )
          .bind(
            `بازیابی خودکار از توقف اجرای مرحله ${check.stalledStepKey || job.current_stage || ""}`,
            job.id,
            nowIso
          )
          .run();

    if (recoveryClaimRes.meta && recoveryClaimRes.meta.changes === 0) {
      continue;
    }

    const runningSteps = stepsRes.results.filter((s) => s.status === "running");
    await emitStepEvent({
      db,
      jobId: String(job.id),
      stepKey: check.stalledStepKey || String(job.current_stage || "unknown"),
      event: "stale_execution_detected",
      level: "warn",
      executionId: job.execution_id ? String(job.execution_id) : undefined,
      errorCode: "STALE_EXECUTION_DETECTED",
      message: check.reason || "Stale running execution detected",
      details: { ageMs: check.ageMs, staleThresholdMs, lifecycle: "STALE_JOB_DETECTED" },
    });

    for (const rs of runningSteps) {
      let hasValidOutput = false;
      if (rs.output_json) {
        try {
          JSON.parse(String(rs.output_json));
          hasValidOutput = true;
        } catch {
          hasValidOutput = false;
        }
      }

      if (hasValidOutput) {
        await markStepCompleted(
          db,
          caps,
          String(job.id),
          String(rs.step_name),
          JSON.parse(String(rs.output_json)),
          rs.provider_id ? String(rs.provider_id) : undefined,
          rs.model_id ? String(rs.model_id) : undefined,
          Number(rs.duration_ms || 0),
          {
            executionId: rs.execution_id ? String(rs.execution_id) : "stale-recovery",
            workerId: rs.worker_id ? String(rs.worker_id) : "stale-recovery",
            recoveryOverride: true,
          }
        );
      } else {
        await markStepFailed(
          db,
          caps,
          String(job.id),
          String(rs.step_name),
          "اجرای قبلی بدون تکمیل و ثبت ضربان قلب متوقف شد؛ آماده ادامه خودکار از Checkpoint",
          {
            executionId: rs.execution_id ? String(rs.execution_id) : undefined,
            recoveryOverride: true,
            executionState: "recoverable_failure",
            errorCode: "STALE_EXECUTION_RECOVERED",
            waitingReason: "بازیابی شده از توقف Worker یا قطع ارتباط قبلی",
          }
        );
      }
    }

    const resumeStepName = check.stalledStepKey || String(job.current_stage || "topic_selection");
    const nextHop = Number(job.continuation_hop || 0) + 1;
    const queueId = await enqueueContinuationRecord(db, caps, {
      jobId: String(job.id),
      stepName: resumeStepName,
      triggerSource: "stale_recovery",
      hop: nextHop,
    });

    await emitStepEvent({
      db,
      jobId: String(job.id),
      stepKey: resumeStepName,
      event: "execution_lease_recovered",
      level: "warn",
      message: `Recovered stale execution lease for job ${job.id}`,
      details: { queueId, lifecycle: "LEASE_RECOVERED" },
    });
    await emitStepEvent({
      db,
      jobId: String(job.id),
      stepKey: resumeStepName,
      event: "job_resumed",
      message: `Job ${job.id} re-queued from checkpoint`,
      details: { queueId, lifecycle: "EXECUTION_RECOVERED" },
    });

    await recordActivityLog(db, {
      severity: "WARNING",
      category: "retry",
      action: "stale_job_recovered",
      description: `کار متوقف‌شده ${job.id} در مرحله ${resumeStepName} شناسایی و از آخرین Checkpoint بازیابی شد.`,
      status: "warning",
      jobId: String(job.id),
      errorCode: "STALE_EXECUTION_RECOVERED",
    }).catch(() => {});

    recoveredCount++;
    recoveredJobIds.push(String(job.id));

    if (options?.autoResume !== false) {
      let dispatchedStaleOk = false;
      if (env.ARTICLE_QUEUE) {
        try {
          await env.ARTICLE_QUEUE.send({
            jobId: String(job.id),
            recoveredFromStale: true,
            queueId,
          });
          dispatchedStaleOk = true;
        } catch (err) {
          console.error(JSON.stringify({ event: "QUEUE_SEND_FAILED", jobId: job.id, error: String(err) }));
        }
      } else if (options?.dispatchContinuation) {
        try {
          await options.dispatchContinuation({
            jobId: String(job.id),
            nextStepName: resumeStepName,
            hop: nextHop,
            queueId,
            triggerSource: "stale_recovery",
          });
          dispatchedStaleOk = true;
        } catch (err) {
          const errMsg = redactSensitiveString(String((err as any)?.message || err));
          console.error(JSON.stringify({ event: "DISPATCH_CONTINUATION_FAILED", jobId: job.id, error: errMsg }));
          await logJob(
            db,
            String(job.id),
            "warn",
            "pipeline",
            `Stale recovery continuation dispatch failed (${resumeStepName}): ${errMsg}`
          ).catch(() => {});
          await recordActivityLog(db, {
            severity: "WARNING",
            category: "retry",
            action: "stale_dispatch_failed",
            description: `ارسال درخواست ادامه برای کار بازیابی‌شده ${job.id} در مرحله ${resumeStepName} ناموفق بود: ${errMsg.slice(0, 240)}`,
            status: "warning",
            jobId: String(job.id),
            errorCode: "STALE_DISPATCH_FAILED",
          }).catch(() => {});
        }
      }
      if (dispatchedStaleOk) {
        dispatchedJobIds.push(String(job.id));
      } else if (options?.runPipelineFn) {
        dispatchedJobIds.push(String(job.id));
        await options
          .runPipelineFn({
            env,
            jobId: String(job.id),
            adapterFactory: options.adapterFactory,
            maxInvocationDurationMs: 25_000,
            dispatchContinuation: undefined,
          })
          .catch(async (err) => {
            const errMsg = redactSensitiveString(String((err as any)?.message || err));
            console.error(JSON.stringify({ event: "STALE_RESUME_PIPELINE_FAILED", jobId: job.id, error: errMsg }));
            await recordActivityLog(db, {
              severity: "ERROR",
              category: "generation",
              action: "stale_resume_pipeline_failed",
              description: `خطا در اجرای مجدد کار بازیابی‌شده ${job.id}: ${errMsg.slice(0, 240)}`,
              status: "failed",
              jobId: String(job.id),
              errorCode: "STALE_RESUME_PIPELINE_FAILED",
            }).catch(() => {});
          });
      }
    }
  }

  return {
    checkedCount: candidates.results.length,
    recoveredCount,
    recoveredJobIds,
    dispatchedJobIds,
    skippedActiveCount,
  };
}

/**
 * Picks up queued jobs without an active lease (used as Cron continuation fallback
 * or by internal continuation dispatcher). Explicitly excludes manually paused jobs.
 */
export async function processQueuedJobs(
  env: WorkerEnv,
  options?: {
    now?: Date;
    limit?: number;
    maxInvocationDurationMs?: number;
    excludeJobIds?: Iterable<string>;
    adapterFactory?: AdapterFactory;
    researchProviderOverride?: Parameters<typeof gatherVerifiedDentalResearch>[1];
    preferContinuationDispatch?: boolean;
    skipInlineFallback?: boolean;
    dispatchContinuation?: (req: ContinuationDispatchRequest) => Promise<void>;
    runPipelineFn?: (args: {
      env: WorkerEnv;
      jobId: string;
      adapterFactory?: AdapterFactory;
      maxInvocationDurationMs?: number;
      dispatchContinuation?: (req: ContinuationDispatchRequest) => Promise<void>;
    }) => Promise<unknown>;
  }
): Promise<{ queuedFound: number; queuedProcessed: number; jobIds: string[] }> {
  const db = env.DB;
  const nowIso = (options?.now || new Date()).toISOString();
  const limit = Math.max(1, Math.min(5, options?.limit ?? 2));
  const caps = await getSchemaCapabilities(db);
  const excludedIds = new Set<string>(options?.excludeJobIds || []);

  const pauseGuard = caps.hasJobContinuationCols ? "AND (pause_reason IS NULL OR pause_reason = '')" : "";
  const queuedRows = await db
    .prepare(
      `SELECT id, current_stage, ${caps.hasJobContinuationCols ? "COALESCE(continuation_hop, 0) as hop" : "0 as hop"}
       FROM article_jobs
       WHERE status = 'queued'
         ${pauseGuard}
         AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
       ORDER BY updated_at ASC
       LIMIT ?`
    )
    .bind(nowIso, limit + excludedIds.size)
    .all<{ id: string; current_stage: string | null; hop: number }>();

  const processedIds: string[] = [];
  const runner =
    options?.runPipelineFn ||
    ((args) =>
      runArticleJobPipeline({
        env: args.env,
        jobId: args.jobId,
        adapterFactory: args.adapterFactory,
        researchProviderOverride: options?.researchProviderOverride,
        maxInvocationDurationMs: args.maxInvocationDurationMs,
        dispatchContinuation: args.dispatchContinuation,
        triggerSource: "queued_poller",
      }));

  for (const row of queuedRows.results) {
    if (excludedIds.has(String(row.id))) continue;
    if (processedIds.length >= limit) break;
    processedIds.push(row.id);
    let dispatchedRemotely = false;
    let dispatchAttemptFailed = false;
    if (env.ARTICLE_QUEUE) {
      try {
        await env.ARTICLE_QUEUE.send({ jobId: row.id });
        dispatchedRemotely = true;
      } catch (err) {
        dispatchAttemptFailed = true;
        console.error(JSON.stringify({ event: "QUEUE_SEND_FAILED", jobId: row.id, error: String(err) }));
      }
    } else if (options?.dispatchContinuation && (!options?.runPipelineFn || options?.preferContinuationDispatch)) {
      const qId = await enqueueContinuationRecord(db, caps, {
        jobId: row.id,
        stepName: row.current_stage || "topic_selection",
        triggerSource: "cron_recovery",
        hop: Number(row.hop || 0) + 1,
      });
      try {
        await options.dispatchContinuation({
          jobId: row.id,
          nextStepName: row.current_stage || "topic_selection",
          hop: Number(row.hop || 0) + 1,
          queueId: qId,
          triggerSource: "cron_recovery",
        });
        dispatchedRemotely = true;
      } catch (err) {
        dispatchAttemptFailed = true;
        const errMsg = redactSensitiveString(String((err as any)?.message || err));
        console.error(JSON.stringify({ event: "CRON_DISPATCH_FAILED", jobId: row.id, error: errMsg }));
        await logJob(
          db,
          row.id,
          "warn",
          "pipeline",
          `Cron continuation dispatch failed (${row.current_stage || "topic_selection"}); falling back to inline execution: ${errMsg}`
        ).catch(() => {});
        await recordActivityLog(db, {
          severity: "WARNING",
          category: "retry",
          action: "cron_dispatch_failed",
          description: `ارسال درخواست ادامه از Cron برای کار ${row.id} ناموفق بود؛ اجرای مستقیم جایگزین می‌شود: ${errMsg.slice(0, 240)}`,
          status: "warning",
          jobId: row.id,
          errorCode: "CRON_DISPATCH_FAILED",
        }).catch(() => {});
      }
    }

    if (!dispatchedRemotely && !options?.skipInlineFallback) {
      await runner({
        env,
        jobId: row.id,
        adapterFactory: options?.adapterFactory,
        maxInvocationDurationMs: options?.maxInvocationDurationMs,
        dispatchContinuation: dispatchAttemptFailed ? undefined : options?.dispatchContinuation,
      }).catch(async (err) => {
        const msg = redactSensitiveString(String(err?.message || err || "Queued job run failed"));
        await recordActivityLog(db, {
          severity: "ERROR",
          category: "generation",
          action: "queued_job_runner_error",
          description: `خطا در اجرای خودکار کار در صف ${row.id}: ${msg}`,
          status: "failed",
          jobId: row.id,
        }).catch(() => {});
      });
    }
  }

  return {
    queuedFound: queuedRows.results.length,
    queuedProcessed: processedIds.length,
    jobIds: processedIds,
  };
}

/**
 * Prepares a paused, failed, waiting, or stalled job for safe checkpoint retry.
 * Rejects altering completed/submitted jobs or active non-stalled executions.
 */
export async function prepareJobForCheckpointRetry(
  db: D1DatabaseLike,
  jobId: string,
  options?: { now?: Date; staleThresholdMs?: number; force?: boolean; triggerSource?: string }
): Promise<{ ok: true; recoveredStepsCount: number; queueId: string | null } | { ok: false; statusCode: number; error: string }> {
  const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
  if (!job) return { ok: false, statusCode: 404, error: "Job not found" };

  if (["completed", "submitted"].includes(String(job.status))) {
    return { ok: false, statusCode: 409, error: "Completed or submitted jobs cannot be altered" };
  }

  const now = options?.now || new Date();
  const nowIso = now.toISOString();
  const stepsRes = await db
    .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
    .bind(jobId)
    .all<Record<string, any>>();

  const stallInfo = isJobStalled(job, stepsRes.results, now, options?.staleThresholdMs ?? 60_000);
  const jobExpMs = parseDbUtc(job.lease_expires_at);
  const leaseActive =
    job.lease_owner &&
    jobExpMs !== null &&
    jobExpMs > now.getTime();

  const retryableStatuses = [
    "paused",
    "failed",
    "waiting_for_provider",
    "failed_quality_threshold",
    "needs_review",
    "submission_pending_verification",
    "submission_verification_failed",
    "submission_failed",
  ];
  if (leaseActive && !stallInfo.stalled && !options?.force && !retryableStatuses.includes(String(job.status))) {
    return {
      ok: false,
      statusCode: 409,
      error: "این کار هم‌اکنون دارای Lease و ضربان قلب فعال است؛ لطفاً چند لحظه صبر کنید یا ابتدا مکث بزنید.",
    };
  }

  const caps = await getSchemaCapabilities(db);
  const stuckRunning = stepsRes.results.filter((s) => s.status === "running");
  let recoveredStepsCount = 0;

  for (const rs of stuckRunning) {
    let hasValidOut = false;
    if (rs.output_json) {
      try {
        JSON.parse(String(rs.output_json));
        hasValidOut = true;
      } catch {
        hasValidOut = false;
      }
    }
    if (hasValidOut) {
      await markStepCompleted(
        db,
        caps,
        jobId,
        String(rs.step_name),
        JSON.parse(String(rs.output_json)),
        rs.provider_id ? String(rs.provider_id) : undefined,
        rs.model_id ? String(rs.model_id) : undefined,
        Number(rs.duration_ms || 0),
        {
          executionId: rs.execution_id ? String(rs.execution_id) : "manual-retry",
          workerId: rs.worker_id ? String(rs.worker_id) : "manual-retry",
          recoveryOverride: true,
        }
      );
    } else {
      await markStepFailed(
        db,
        caps,
        jobId,
        String(rs.step_name),
        "بازیابی دستی از Checkpoint توسط مدیر پس از توقف مرحله",
        {
          executionId: rs.execution_id ? String(rs.execution_id) : undefined,
          recoveryOverride: true,
          executionState: "recoverable_failure",
          errorCode: "MANUAL_CHECKPOINT_RETRY",
          waitingReason: "درخواست تلاش مجدد از آخرین Checkpoint",
        }
      );
    }
    recoveredStepsCount++;
  }

  await cancelJobContinuations(db, jobId, "superseded_by_retry");

  // If blocked by quality threshold, reset only Stage 10 so Stages 1-9 remain preserved
  if (String(job.status) === "failed_quality_threshold") {
    await db
      .prepare(
        caps.hasStepVisibilityCols
          ? `UPDATE job_steps
             SET status = 'pending', execution_state = 'queued', error_message = NULL, error_code = NULL, waiting_reason = NULL, updated_at = ?
             WHERE job_id = ? AND step_name = 'quality_evaluation'`
          : `UPDATE job_steps
             SET status = 'pending', error_message = NULL
             WHERE job_id = ? AND step_name = 'quality_evaluation'`
      )
      .bind(...(caps.hasStepVisibilityCols ? [nowIso, jobId] : [jobId]))
      .run()
      .catch(() => {});
  }

  const refreshedSteps = await db
    .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
    .bind(jobId)
    .all<Record<string, any>>();

  const nextPendingStep = refreshedSteps.results.find((s) => s.status !== "completed");
  if (!nextPendingStep) {
    const subStep = refreshedSteps.results.find((s) => s.step_name === "dentalfy_submission");
    let subOut: { postId?: string; postUrl?: string; status?: string } | null = null;
    if (subStep?.output_json) {
      try {
        subOut = JSON.parse(String(subStep.output_json));
      } catch {
        subOut = null;
      }
    }
    if (subOut?.postId) {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'completed', current_stage = 'completed',
               dentalfy_post_id = COALESCE(dentalfy_post_id, ?),
               dentalfy_post_url = COALESCE(dentalfy_post_url, ?),
               error_summary = NULL, lease_owner = NULL, lease_expires_at = NULL,
               completed_at = COALESCE(completed_at, datetime('now')), updated_at = ?
           WHERE id = ? AND status NOT IN ('completed', 'submitted', 'cancelled')`
        )
        .bind(subOut.postId, subOut.postUrl || null, nowIso, jobId)
        .run()
        .catch(() => {});
      await markContinuationCompleted(db, caps, jobId).catch(() => {});
    }
    return { ok: false, statusCode: 409, error: "Completed or submitted jobs cannot be altered" };
  }

  const nextStepToRun =
    nextPendingStep.step_name ||
    String(job.current_stage || "topic_selection");

  const retryUpdateRes = caps.hasJobVisibilityCols
    ? caps.hasJobContinuationCols
      ? await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'queued', current_stage = ?, error_summary = NULL, lease_owner = NULL, lease_expires_at = NULL,
                 execution_id = NULL, worker_id = NULL, next_retry_at = NULL,
                 pause_reason = NULL, last_error_code = NULL, continuation_hop = 0, updated_at = ?
             WHERE id = ? AND status NOT IN ('completed', 'submitted', 'cancelled')`
          )
          .bind(nextStepToRun, nowIso, jobId)
          .run()
      : await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'queued', current_stage = ?, error_summary = NULL, lease_owner = NULL, lease_expires_at = NULL,
                 execution_id = NULL, worker_id = NULL, next_retry_at = NULL, updated_at = ?
             WHERE id = ? AND status NOT IN ('completed', 'submitted', 'cancelled')`
          )
          .bind(nextStepToRun, nowIso, jobId)
          .run()
    : await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'queued', current_stage = ?, error_summary = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
           WHERE id = ? AND status NOT IN ('completed', 'submitted', 'cancelled')`
        )
        .bind(nextStepToRun, jobId)
        .run();

  if (retryUpdateRes.meta && retryUpdateRes.meta.changes === 0) {
    return { ok: false, statusCode: 409, error: "Completed or submitted jobs cannot be altered" };
  }

  const queueId = await enqueueContinuationRecord(db, caps, {
    jobId,
    stepName: String(nextStepToRun),
    triggerSource: options?.triggerSource || "manual_retry",
    hop: 1,
  });

  await emitStepEvent({
    db,
    jobId,
    stepKey: String(nextStepToRun),
    event: "job_resumed",
    message: `Job ${jobId} prepared for checkpoint retry (recoveredSteps=${recoveredStepsCount})`,
    details: { queueId, lifecycle: "EXECUTION_RECOVERED" },
  });

  return { ok: true, recoveredStepsCount, queueId };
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
  externalImageFetch?: typeof fetch;
  maxStepsPerInvocation?: number;
  maxInvocationDurationMs?: number;
  stepTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  leaseDurationMs?: number;
  sleepMs?: (ms: number) => Promise<void>;
  triggerSource?: string;
  queueRecordId?: string | null;
  continuationHop?: number;
  isolateSubmissionInvocation?: boolean;
  maxImagesPerInvocation?: number;
  maxSectionsPerHop?: number;
  strictMasterFixGates?: boolean;
  dispatchContinuation?: (req: ContinuationDispatchRequest) => Promise<void>;
}): Promise<{
  status: JobStatus;
  postId?: string;
  qualityScore?: number;
  error?: string;
  continued?: boolean;
  nextStep?: string;
}> {
  const { env, jobId, adapterFactory } = params;
  const db = env.DB;
  const caps = await getSchemaCapabilities(db);
  const executionId = `exec-${crypto.randomUUID().slice(0, 12)}`;
  const workerId = `worker-${crypto.randomUUID().slice(0, 8)}`;
  const leaseDurationMs = Math.max(15_000, params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  const leaseExpires = new Date(Date.now() + leaseDurationMs).toISOString();
  const heartbeatIntervalMs = params.heartbeatIntervalMs ?? 5_000;

  // Acquire lease atomically via SQL WHERE guard so concurrent workers never collide
  const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
  if (!job) throw new Error(`Job ${jobId} not found`);

  if (["completed", "submitted", "cancelled"].includes(job.status)) {
    return { status: job.status, postId: job.dentalfy_post_id || undefined };
  }
  if (job.status === "paused") {
    return { status: "paused" };
  }

  let knownSectionCount = (() => {
    try {
      const parsedOut = job.outline_json ? JSON.parse(job.outline_json) : null;
      if (parsedOut && Array.isArray(parsedOut.sections) && parsedOut.sections.length > 0) {
        const extra = Array.isArray(parsedOut.extraSections) ? parsedOut.extraSections.length : 0;
        return parsedOut.sections.length + extra;
      }
    } catch {}
    if (!caps.hasMasterFixCols) {
      return getDepthProfile(job.content_depth || "standard").sectionCount;
    }
    return Math.max(10, getDepthProfile(job.content_depth).sectionCount);
  })();
  let knownImageCount = job.enable_images ? 4 : 0;
  const getEffectiveMaxContinuationHops = () =>
    Math.max(
      MAX_CONTINUATION_HOPS,
      computeMaxContinuationHops({
        sectionCount: knownSectionCount,
        imageCount: knownImageCount,
        extraBuffer: 16,
      })
    );

  const currentHop = Math.max(caps.hasJobContinuationCols ? Number(job.continuation_hop || 0) : 0, params.continuationHop ?? 0);
  const preRunMaxHops = getEffectiveMaxContinuationHops();
  if (currentHop > preRunMaxHops) {
    const stepName = String(job.current_stage || "topic_selection");
    const hopErr = `Maximum continuation hops (${preRunMaxHops}) exceeded before stage ${stepName}`;
    await markStepFailed(db, caps, jobId, stepName, hopErr, {
      executionId,
      workerId,
      recoveryOverride: true,
      executionState: "permanently_failed",
      errorCode: "MAX_CONTINUATION_HOPS_EXCEEDED",
    });
    await cancelJobContinuations(db, jobId, "max_hops_exceeded");
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'failed',
             error_summary = ?, ${caps.hasJobContinuationCols ? "last_error_code = 'MAX_CONTINUATION_HOPS_EXCEEDED'," : ""}
             lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(hopErr, jobId)
      .run();
    return { status: "failed", error: hopErr };
  }
  const nowIso = new Date().toISOString();
  const leaseResult = caps.hasJobVisibilityCols
    ? caps.hasJobContinuationCols
      ? await db
          .prepare(
            `UPDATE article_jobs
             SET lease_owner = ?, lease_expires_at = ?, execution_id = ?, worker_id = ?,
                 last_heartbeat_at = ?, pause_reason = NULL, started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
             WHERE id = ?
               AND status NOT IN ('completed', 'submitted', 'cancelled', 'paused')
               AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`
          )
          .bind(workerId, leaseExpires, executionId, workerId, nowIso, jobId, nowIso)
          .run()
      : await db
          .prepare(
            `UPDATE article_jobs
             SET lease_owner = ?, lease_expires_at = ?, execution_id = ?, worker_id = ?,
                 last_heartbeat_at = ?, started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
             WHERE id = ?
               AND status NOT IN ('completed', 'submitted', 'cancelled', 'paused')
               AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`
          )
          .bind(workerId, leaseExpires, executionId, workerId, nowIso, jobId, nowIso)
          .run()
    : await db
        .prepare(
          `UPDATE article_jobs
           SET lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
           WHERE id = ?
             AND status NOT IN ('completed', 'submitted', 'cancelled', 'paused')
             AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .bind(workerId, leaseExpires, jobId, nowIso)
        .run();

  if (!leaseResult.meta || leaseResult.meta.changes === 0) {
    const fresh = await db.prepare("SELECT status, dentalfy_post_id FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
    return { status: (fresh?.status || job.status) as JobStatus, postId: fresh?.dentalfy_post_id || undefined };
  }

  let leaseReleased = false;
  const releaseLeaseIfOwned = async () => {
    if (leaseReleased) return;
    leaseReleased = true;
    if (caps.hasJobVisibilityCols) {
      await db
        .prepare(
          `UPDATE article_jobs
           SET lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL
           WHERE id = ? AND execution_id = ?`
        )
        .bind(jobId, executionId)
        .run()
        .catch(() => {});
    } else {
      await db
        .prepare("UPDATE article_jobs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND lease_owner = ?")
        .bind(jobId, workerId)
        .run()
        .catch(() => {});
    }

    // Never leave a step stuck in 'running' owned by this finished execution
    if (caps.hasStepVisibilityCols) {
      await db
        .prepare(
          `UPDATE job_steps
           SET status = 'failed',
               execution_state = 'recoverable_failure',
               error_code = COALESCE(error_code, 'EXECUTION_ABORTED'),
               error_message = COALESCE(error_message, 'اجرای این مرحله ناتمام ماند و برای بازیابی آماده شد.'),
               lease_expires_at = NULL,
               updated_at = datetime('now')
           WHERE job_id = ? AND execution_id = ? AND status = 'running'`
        )
        .bind(jobId, executionId)
        .run()
        .catch(() => {});
    } else {
      await db
        .prepare(
          `UPDATE job_steps
           SET status = 'failed',
               error_message = COALESCE(error_message, 'اجرای این مرحله ناتمام ماند و برای بازیابی آماده شد.')
           WHERE job_id = ? AND status = 'running'`
        )
        .bind(jobId)
        .run()
        .catch(() => {});
    }
  };

  const settings = await db
    .prepare("SELECT * FROM automation_settings WHERE id = 'default'")
    .first<Record<string, any>>();

  let generationDefaultsDepth: string | null = null;
  try {
    const genKv = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'generation_defaults'")
      .first<{ value_json: string }>();
    if (genKv?.value_json) {
      const parsedGen = JSON.parse(genKv.value_json) as { defaultDepth?: string; contentDepth?: string };
      const kvDepth =
        (typeof parsedGen?.defaultDepth === "string" && parsedGen.defaultDepth.trim()) ||
        (typeof parsedGen?.contentDepth === "string" && parsedGen.contentDepth.trim()) ||
        "";
      if (kvDepth) generationDefaultsDepth = kvDepth;
    }
  } catch {
    // ignore missing bot_kv_settings
  }

  let categoryOverrideRow: { min_words?: number | null; target_words?: number | null } | null = null;
  if (job.category_name || job.category_id) {
    try {
      categoryOverrideRow = await db
        .prepare("SELECT * FROM category_configs WHERE dentalfy_name = ? OR dentalfy_category_id = ? LIMIT 1")
        .bind(job.category_name || "", job.category_id || "")
        .first<{ min_words?: number | null; target_words?: number | null }>();
    } catch {
      categoryOverrideRow = null;
    }
  }

  let activePromptInfo: { id?: string; version_number?: number } | null = null;
  try {
    activePromptInfo = await db
      .prepare("SELECT id, version_number FROM prompt_versions WHERE is_active = 1 ORDER BY version_number DESC LIMIT 1")
      .first<{ id?: string; version_number?: number }>();
  } catch {
    activePromptInfo = null;
  }

  const resolvedDepthData = resolveTargetAndMinWords(job, settings, caps.hasLongArticleCols, {
    generationDefaultsDepth,
    categoryMinWords: categoryOverrideRow?.min_words ?? null,
    categoryTargetWords: categoryOverrideRow?.target_words ?? null,
    promptVersionId: activePromptInfo?.id ?? null,
    promptVersionNumber: activePromptInfo?.version_number ?? null,
  });

  if (caps.hasMasterFixCols) {
    await db
      .prepare("UPDATE article_jobs SET effective_config_json = ? WHERE id = ?")
      .bind(JSON.stringify(resolvedDepthData.effectiveConfig), jobId)
      .run()
      .catch(() => {});
  }

  let aiCallEvents: AiCallEvent[] = (() => {
    try {
      const parsed = job.ai_call_events_json ? JSON.parse(String(job.ai_call_events_json)) : [];
      return Array.isArray(parsed) ? (parsed as AiCallEvent[]) : [];
    } catch {
      return [];
    }
  })();

  let modelDecisions: Array<Record<string, unknown>> = (() => {
    try {
      const parsed = job.model_decisions_json ? JSON.parse(String(job.model_decisions_json)) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  })();

  const recordStageAiOutcome = async (
    stage: string,
    taskType: string,
    res: {
      providerId: string;
      modelId: string;
      raw?: {
        latencyMs?: number;
        promptTokens?: number;
        completionTokens?: number;
        finishReason?: string | null;
        truncated?: boolean;
      };
      preferenceMode?: string | null;
      preferenceRank?: number | null;
      fallbackUsed?: boolean;
      fallbackReason?: string | null;
      skippedPreferredModels?: unknown[];
      isIndependentReview?: boolean;
    } | null | undefined,
    opts?: { sectionHeading?: string; succeeded?: boolean; errorMessage?: string }
  ) => {
    if (!res && opts?.succeeded !== false) return;
    aiCallEvents.push({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      stage,
      taskType,
      ...(opts?.sectionHeading ? { sectionHeading: opts.sectionHeading } : {}),
      providerId: res?.providerId || "unknown",
      modelId: res?.modelId || "unknown",
      latencyMs: Number(res?.raw?.latencyMs || 0),
      promptTokens: Number(res?.raw?.promptTokens || 0),
      completionTokens: Number(res?.raw?.completionTokens || 0),
      finishReason: res?.raw?.finishReason ?? null,
      truncated: Boolean(res?.raw?.truncated),
      succeeded: opts?.succeeded !== false,
      ...(opts?.errorMessage ? { errorMessage: opts.errorMessage } : {}),
    });
    if (aiCallEvents.length > 120) {
      aiCallEvents = aiCallEvents.slice(-120);
    }
    if (
      res &&
      (res.fallbackUsed ||
        res.preferenceMode ||
        (res.skippedPreferredModels && res.skippedPreferredModels.length > 0) ||
        res.isIndependentReview !== undefined)
    ) {
      modelDecisions.push({
        timestamp: new Date().toISOString(),
        stage,
        taskType,
        ...(opts?.sectionHeading ? { sectionHeading: opts.sectionHeading } : {}),
        selectedProviderId: res.providerId,
        selectedModelId: res.modelId,
        preferenceMode: res.preferenceMode ?? null,
        preferenceRank: res.preferenceRank ?? null,
        fallbackUsed: Boolean(res.fallbackUsed),
        fallbackReason: res.fallbackReason ?? null,
        skippedPreferredModels: res.skippedPreferredModels || [],
        ...(res.isIndependentReview !== undefined ? { isIndependentReview: res.isIndependentReview } : {}),
      });
      if (modelDecisions.length > 80) {
        modelDecisions = modelDecisions.slice(-80);
      }
    }
    if (caps.hasMasterFixCols) {
      await db
        .prepare("UPDATE article_jobs SET ai_call_events_json = ?, model_decisions_json = ? WHERE id = ?")
        .bind(JSON.stringify(aiCallEvents), JSON.stringify(modelDecisions), jobId)
        .run()
        .catch(() => {});
    }
  };

  const modelsUsed = new Set<string>(
    (() => {
      try {
        return JSON.parse(job.models_used_json || "[]");
      } catch {
        return [];
      }
    })()
  );

  const checkCancelledOrPaused = async (): Promise<JobStatus | null> => {
    const fresh = await db.prepare("SELECT status FROM article_jobs WHERE id = ?").bind(jobId).first<{ status: JobStatus }>();
    if (fresh?.status === "cancelled" || fresh?.status === "paused") return fresh.status;
    return null;
  };

  let currentStep = String(job.current_stage || "topic_selection");
  const pipelineStartMs = Date.now();
  let stage11StartMs = Date.now();
  let stage11AuthMode: string | null = null;
  let stage11ExpectedEndpoint: string | null = null;
  let stepsExecutedThisRun = 0;
  const scheduledStepsInRun = new Set<string>();
  let stepAbortedReason: string | null = null;

  const yieldForContinuationIfBudgetReached = async (
    nextStepName: string,
    options?: { midStageBudgetMs?: number; sectionsExecutedInStage?: number; budgetOnly?: boolean }
  ) => {
    const stepsLimitReached =
      typeof params.maxStepsPerInvocation === "number" &&
      params.maxStepsPerInvocation > 0 &&
      stepsExecutedThisRun >= params.maxStepsPerInvocation;
    const elapsedMs = Date.now() - pipelineStartMs;
    const hasInvocationBudget =
      typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0;
    const remainingMs = hasInvocationBudget ? params.maxInvocationDurationMs! - elapsedMs : Infinity;
    const minRequiredMs = options?.midStageBudgetMs
      ? Math.min(options.midStageBudgetMs, Math.max(50, params.maxInvocationDurationMs ? params.maxInvocationDurationMs * 0.45 : options.midStageBudgetMs))
      : MIN_STAGE_BUDGET_MS[nextStepName] ?? 10_000;
    const timeLimitReached =
      hasInvocationBudget &&
      (elapsedMs >= params.maxInvocationDurationMs! ||
        ((stepsExecutedThisRun > 0 || Number(options?.sectionsExecutedInStage || 0) > 0) &&
          remainingMs < minRequiredMs));

    const shouldIsolateForSubrequests =
      params.isolateSubmissionInvocation ??
      (hasInvocationBudget && !env.LOCAL_DENTALFY_FETCH);
    // Guarantee Stage 11 (dentalfy_submission) starts on a fresh Cloudflare Worker invocation
    // with 0 prior subrequests, and run 1 drafted section per continuation hop whenever
    // bounded/queued continuation execution is active.
    const submissionIsolationReached =
      shouldIsolateForSubrequests && nextStepName === "dentalfy_submission" && stepsExecutedThisRun > 0;
    const oneSectionPerHopEnabled =
      typeof params.maxSectionsPerHop === "number"
        ? params.maxSectionsPerHop > 0
        : hasInvocationBudget || Boolean(env.ARTICLE_QUEUE) || Boolean(params.dispatchContinuation);
    const maxSectionsThisHop = Math.max(1, params.maxSectionsPerHop ?? 1);
    const sectionHopCapReached =
      !options?.budgetOnly &&
      nextStepName === "drafting" &&
      oneSectionPerHopEnabled &&
      Number(options?.sectionsExecutedInStage || 0) >= maxSectionsThisHop;
    const isLocalDbStep =
      nextStepName === "reference_check" ||
      nextStepName === "duplicate_check" ||
      nextStepName === "quality_evaluation";
    const subrequestHopCapReached =
      shouldIsolateForSubrequests && !isLocalDbStep && stepsExecutedThisRun >= 3;

    if (
      !stepsLimitReached &&
      !timeLimitReached &&
      !submissionIsolationReached &&
      !sectionHopCapReached &&
      !subrequestHopCapReached
    ) {
      return null;
    }

    const yieldMaxHops = getEffectiveMaxContinuationHops();
    if (currentHop >= yieldMaxHops) {
      const hopErr = `Maximum continuation hops (${yieldMaxHops}) exceeded before stage ${nextStepName}`;
      await markStepFailed(db, caps, jobId, nextStepName, hopErr, {
        executionId,
        workerId,
        recoveryOverride: true,
        executionState: "permanently_failed",
        errorCode: "MAX_CONTINUATION_HOPS_EXCEEDED",
      });
      await cancelJobContinuations(db, jobId, "max_hops_exceeded");
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'failed',
               error_summary = ?, ${caps.hasJobContinuationCols ? "last_error_code = 'MAX_CONTINUATION_HOPS_EXCEEDED'," : ""}
               lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(hopErr, jobId)
        .run();
      leaseReleased = true;
      return { status: "failed" as JobStatus, error: hopErr };
    }

    const nextHop = currentHop + 1;
    const queueId = await markStepQueued(db, caps, jobId, nextStepName, executionId, workerId, {
      triggerSource: "budget_yield",
      hop: nextHop,
      scheduledStepsInRun,
    });

    if (caps.hasJobVisibilityCols) {
      if (caps.hasJobContinuationCols) {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'queued', current_stage = ?, continuation_hop = ?, pause_reason = NULL,
                 lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                 updated_at = datetime('now')
             WHERE id = ? AND execution_id = ?`
          )
          .bind(nextStepName, nextHop, jobId, executionId)
          .run();
      } else {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'queued', current_stage = ?, lease_owner = NULL, lease_expires_at = NULL,
                 execution_id = NULL, worker_id = NULL, updated_at = datetime('now')
             WHERE id = ? AND execution_id = ?`
          )
          .bind(nextStepName, jobId, executionId)
          .run();
      }
    } else {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = 'queued', current_stage = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(nextStepName, jobId)
        .run();
    }
    leaseReleased = true;

    await emitStepEvent({
      db,
      jobId,
      stepKey: nextStepName,
      event: "NEXT_STAGE_DISPATCH_REQUESTED",
      executionId,
      workerId,
      message: `Yielding execution to fresh invocation for stage ${nextStepName} (hop=${nextHop}, remainingMs=${Number.isFinite(remainingMs) ? Math.max(0, Math.round(remainingMs)) : "unbounded"})`,
      details: { queueId, hop: nextHop, stepsExecutedThisRun, elapsedMs },
    });

    if (env.ARTICLE_QUEUE) {
      await env.ARTICLE_QUEUE.send({
        jobId,
        continuationOfStep: nextStepName,
        hop: nextHop,
        queueId,
      }).catch((err) => {
        console.error(JSON.stringify({ event: "QUEUE_SEND_FAILED", jobId, nextStepName, error: String(err) }));
      });
    } else if (params.dispatchContinuation) {
      await params
        .dispatchContinuation({
          jobId,
          nextStepName,
          hop: nextHop,
          queueId,
          triggerSource: "stage_yield",
        })
        .catch(async (err) => {
          const errMsg = redactSensitiveString(String((err as any)?.message || err));
          await logJob(db, jobId, "warn", "pipeline", `Continuation subrequest dispatch failed (${nextStepName}); Cron fallback will resume: ${errMsg}`);
          await recordActivityLog(db, {
            severity: "WARNING",
            category: "retry",
            action: "continuation_dispatch_failed",
            description: `ارسال درخواست ادامه برای مرحله ${nextStepName} ناموفق بود؛ Cron بعدی ادامه را بر عهده می‌گیرد: ${errMsg.slice(0, 240)}`,
            status: "warning",
            jobId,
            errorCode: "CONTINUATION_DISPATCH_FAILED",
          }).catch(() => {});
        });
    }
    return { status: "queued" as JobStatus, continued: true, nextStep: nextStepName };
  };

  await recordActivityLog(db, {
    severity: "INFO",
    category: "generation",
    action: "job_started",
    description: `اجرای پایپلاین تولید مقاله (${job.trigger_type}) آغاز شد.`,
    status: "info",
    jobId,
    details: { executionId, workerId, triggerSource: params.triggerSource || "direct", hop: currentHop },
  }).catch(() => {});

  const handleLeaseConflictReturn = async (): Promise<{
    status: JobStatus;
    postId?: string;
    error?: string;
  }> => {
    await releaseLeaseIfOwned();
    const fresh = await db.prepare("SELECT status, dentalfy_post_id, error_summary FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
    return {
      status: (fresh?.status || "queued") as JobStatus,
      postId: fresh?.dentalfy_post_id || undefined,
      error: fresh?.error_summary || undefined,
    };
  };

  try {
    // Ensure fresh Dentalfy sync & fail-closed index check before topic selection and (when stale) before duplicate check.
    // Skip redundant sync during intermediate AI/drafting hops so each invocation keeps full wall-clock & subrequest budget.
    const [hasTopicDone, hasRefCheckDone, hasDedupeDone] = await Promise.all([
      getCompletedStepOutput(db, jobId, "topic_selection"),
      getCompletedStepOutput(db, jobId, "reference_check"),
      getCompletedStepOutput(db, jobId, "duplicate_check"),
    ]);
    let shouldSyncDentalfyIndex = !hasTopicDone;
    if (!shouldSyncDentalfyIndex && !hasDedupeDone && (currentStep === "duplicate_check" || Boolean(hasRefCheckDone))) {
      const syncKv = await db
        .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'dentalfy_index_last_sync'")
        .first<{ value_json: string }>()
        .catch(() => null);
      let syncAgeMs = Infinity;
      if (syncKv?.value_json) {
        try {
          const parsedSync = JSON.parse(syncKv.value_json) as { syncedAt?: string };
          if (parsedSync?.syncedAt) {
            syncAgeMs = Date.now() - new Date(parsedSync.syncedAt).getTime();
          }
        } catch {
          syncAgeMs = Infinity;
        }
      }
      shouldSyncDentalfyIndex = !Number.isFinite(syncAgeMs) || syncAgeMs > 120_000;
    }

    if (shouldSyncDentalfyIndex) {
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
            .prepare(
              `UPDATE article_jobs
               SET status = 'paused', ${caps.hasJobContinuationCols ? "pause_reason = 'fail_closed_index'," : ""} error_summary = ?, lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ?`
            )
            .bind("Fail-closed pause: Dentalfy article index unavailable for duplicate verification.", jobId)
            .run();
          leaseReleased = true;
          await createNotification(
            db,
            "index_unavailable",
            "warning",
            "توقف خودکار برای جلوگیری از محتوای تکراری",
            "دسترسی به فهرست مقالات دنتالفای برقرار نشد؛ جاب جهت جلوگیری از تکرار متوقف شد.",
            jobId
          );
          return { status: "paused", error: "Article index unavailable (fail-closed)" };
        }
      }
    }

    const execCtx = { executionId, workerId, leaseDurationMs };
    const AI_STAGES = new Set([
      "topic_selection",
      "research_synthesis",
      "outlining",
      "drafting",
      "independent_review",
      "revision",
    ]);
    const getStepTimeout = (stepName: string, allowInitialFloor = stepsExecutedThisRun === 0) => {
      const baseTimeout = Math.max(1000, params.stepTimeoutMs ?? STEP_METADATA[stepName]?.defaultTimeoutMs ?? 60_000);
      if (typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0) {
        const remainingMs = Math.max(0, params.maxInvocationDurationMs - (Date.now() - pipelineStartMs));
        const isTinyTestBudget = params.maxInvocationDurationMs < 5_000;
        const minFloor =
          params.stepTimeoutMs || isTinyTestBudget || !allowInitialFloor
            ? 100
            : stepName === "dentalfy_submission"
            ? 20_000
            : stepName === "topic_selection"
            ? 19_000
            : AI_STAGES.has(stepName)
            ? 18_000
            : stepName === "research"
            ? 16_000
            : 6_000;
        const safeCap = Math.max(minFloor, remainingMs - 2_000);
        return Math.min(baseTimeout, safeCap);
      }
      return baseTimeout;
    };

    const makeStageAiHooks = (stepName: string) => {
      stepAbortedReason = null;
      return {
        shouldAbort: () => (stepAbortedReason ? { abort: true, reason: stepAbortedReason } : { abort: false }),
        onProgress: buildAiProgressHook({
          db,
          caps,
          jobId,
          stepName,
          ...execCtx,
          onLeaseLost: (r) => {
            stepAbortedReason = r;
          },
          onJobStopped: (r) => {
            stepAbortedReason = r;
          },
        }),
      };
    };

    const BLOCK_FORMAT_INSTRUCTIONS =
      "Every item in blocks MUST be an object { id: string, type: 'heading'|'text'|'list'|'quote'|'html'|'divider'" +
      (job.enable_images ? "|'image_slot'" : "") +
      ", value: ... } with exact value formats: " +
      "heading -> { \"text\": \"...\", \"level\": \"h2\" | \"h3\" }, " +
      "text -> \"plain paragraph text string\", " +
      "list -> { \"listType\": \"unordered\" | \"ordered\", \"items\": [\"...\"] }, " +
      "quote -> { \"text\": \"...\", \"author\": \"...\" }, " +
      "html -> { \"code\": \"<table>...</table>\" }, " +
      "divider -> \"\"" +
      (job.enable_images
        ? ", image_slot -> { \"query\": \"concrete English dental clinical search phrase (e.g. 'rubber dam isolation molar'; NEVER generic 'dentist'/'smiling')\", \"altFa\": \"توضیح جایگزین فارسی\", \"captionFa\": \"کپشن علمی کوتاه فارسی\" } (at most 1 per relevant H2 section, max 3-4 in entire article)"
        : "") +
      ". NEVER put text/items/code outside the value field and NEVER omit value.";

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
      await markStepRunning(db, caps, jobId, currentStep, "planning", execCtx);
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
      const rejectedAngles: string[] = [];
      const allEvaluatedCandidates: Array<{
        attempt: number;
        title: string;
        englishQuery: string;
        subcategory: string;
        angle: string;
        specificityScore: number;
        specificityPassed: boolean;
        specificityReason: string;
        genericPatternsHit: string[];
        dedupeHighestScore: number;
        dedupePassed: boolean;
        combinedScore: number;
        selected: boolean;
        rejectionReason?: string;
      }> = [];

      type RawTopicCandidate = {
        title: string;
        englishQuery: string;
        subcategory: string;
        angle: string;
        educationalObjective: string;
        searchIntent: string;
        keywords: string[];
      };

      for (let attempt = 1; attempt <= maxRegen; attempt++) {
        const sysPrompt = await composeLayeredSystemPrompt({
          db,
          taskType: "topic_planning",
          categoryInstructions,
          articleInstructions: job.additional_instructions || undefined,
          taskInstructions:
            "Generate 5 diverse, narrow, clinically actionable Persian dental education topic candidates with specific procedures/materials/lesions/comparisons (NEVER broad textbook chapter titles like 'مدیریت کامل ... در دندانپزشکی' or generic 'چیست / مزایا / آشنایی کلی') in JSON: { candidates: [{ title, englishQuery (for PubMed search), subcategory, angle, educationalObjective, searchIntent, keywords (array of 5 Persian/English terms) }] }.",
        });

        const userPrompt = job.requested_topic
          ? `Category: ${categoryName}\nFormat: ${job.article_format}\nTarget Audience: ${job.target_audience}\nRequested Topic: ${job.requested_topic}\nProvide 5 refined clinical topic candidates.\n${rejectedAngles.length ? `Avoid previously rejected angles: ${rejectedAngles.join("; ")}` : ""}`
          : `Category: ${categoryName}\nSubtopics pool: ${(chosenCategory?.subtopics || []).join(", ")}\nFormat: ${job.article_format}\nTarget Audience: ${job.target_audience}\nProvide 5 distinct, clinically practical topic candidates.\n${rejectedAngles.length ? `Avoid similar topics/angles already covered: ${rejectedAngles.join("; ")}` : "Choose underrepresented, clinically practical topics avoiding introductory clichés."}`;

        const hooks = makeStageAiHooks(currentStep);
        const res = await executeWithFailover<
          RawTopicCandidate | { candidates?: RawTopicCandidate[] } | RawTopicCandidate[]
        >({
          env,
          taskType: "topic_planning",
          jobId,
          structured: true,
          adapterFactory,
          sleepMs: params.sleepMs,
          maxTotalDurationMs: getStepTimeout(currentStep),
          heartbeatIntervalMs,
          onProgress: hooks.onProgress,
          shouldAbort: hooks.shouldAbort,
          request: { systemPrompt: sysPrompt, userPrompt, maxOutputTokens: 3000 },
        });
        modelsUsed.add(`${res.providerName}:${res.modelId}`);
        await recordStageAiOutcome("topic_selection", "topic_planning", res);

        const rawOutput = res.output as any;
        const normalizedCandidates: RawTopicCandidate[] = (
          Array.isArray(rawOutput?.candidates)
            ? rawOutput.candidates
            : Array.isArray(rawOutput)
              ? rawOutput
              : rawOutput && typeof rawOutput === "object" && rawOutput.title
                ? [rawOutput]
                : []
        ).filter((c: any) => c && typeof c.title === "string" && c.title.trim().length > 0);

        const passingCandidates: Array<{
          candidate: RawTopicCandidate;
          specificityScore: number;
          dedupeHighestScore: number;
          combinedScore: number;
          evalIndex: number;
        }> = [];

        for (const candidate of normalizedCandidates) {
          const specificityCheck = scoreTopicSpecificity({
            title: candidate.title,
            englishQuery: candidate.englishQuery,
            subcategory: candidate.subcategory,
            angle: candidate.angle,
            educationalObjective: candidate.educationalObjective,
            keywords: candidate.keywords,
          });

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

          const combinedScore = Number(
            (specificityCheck.score - dedupeCheck.highestScore * 45).toFixed(2)
          );
          const rejectReason =
            !specificityCheck.passed
              ? specificityCheck.reason
              : !dedupeCheck.passed
              ? dedupeCheck.reason
              : undefined;

          const evalIndex = allEvaluatedCandidates.length;
          allEvaluatedCandidates.push({
            attempt,
            title: candidate.title,
            englishQuery: candidate.englishQuery || "",
            subcategory: candidate.subcategory || "",
            angle: candidate.angle || "",
            specificityScore: specificityCheck.score,
            specificityPassed: specificityCheck.passed,
            specificityReason: specificityCheck.reason,
            genericPatternsHit: specificityCheck.genericPatternsHit,
            dedupeHighestScore: dedupeCheck.highestScore,
            dedupePassed: dedupeCheck.passed,
            combinedScore,
            selected: false,
            ...(rejectReason ? { rejectionReason: rejectReason } : {}),
          });

          if (specificityCheck.passed && dedupeCheck.passed) {
            passingCandidates.push({
              candidate,
              specificityScore: specificityCheck.score,
              dedupeHighestScore: dedupeCheck.highestScore,
              combinedScore,
              evalIndex,
            });
          } else {
            rejectedAngles.push(`${candidate.title} (${rejectReason})`);
            await logJob(
              db,
              jobId,
              "warn",
              !specificityCheck.passed ? "topic_specificity" : "dedupe",
              `Topic candidate rejected (attempt ${attempt}/${maxRegen}, specificity=${specificityCheck.score}, dedupe=${dedupeCheck.highestScore.toFixed(2)}): ${rejectReason}`
            );
            await recordActivityLog(db, {
              severity: "WARNING",
              category: !specificityCheck.passed ? "generation" : "duplicate",
              action: !specificityCheck.passed ? "topic_generic_rejected" : "topic_duplicate_skipped",
              description: `موضوع پیشنهادی «${candidate.title}» رد شد: ${rejectReason}`,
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
                rejectReason || "rejected"
              )
              .run()
              .catch(() => {});
          }
        }

        if (passingCandidates.length > 0) {
          passingCandidates.sort(
            (a, b) =>
              b.combinedScore - a.combinedScore ||
              b.specificityScore - a.specificityScore
          );
          const best = passingCandidates[0];
          if (allEvaluatedCandidates[best.evalIndex]) {
            allEvaluatedCandidates[best.evalIndex].selected = true;
          }
          await logJob(
            db,
            jobId,
            "info",
            "topic_selection",
            `Scored ${normalizedCandidates.length} topic candidates (${passingCandidates.length} passed); selected "${best.candidate.title}" (combinedScore=${best.combinedScore}, specificity=${best.specificityScore}, dedupe=${best.dedupeHighestScore.toFixed(2)})`
          );
          topicResult = {
            ...best.candidate,
            categoryName,
          };
          candidateAccepted = true;
          if (caps.hasMasterFixCols) {
            await db
              .prepare("UPDATE article_jobs SET topic_candidates_json = ? WHERE id = ?")
              .bind(JSON.stringify(allEvaluatedCandidates), jobId)
              .run()
              .catch(() => {});
          }
          const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_topic_selection", async () => {
            return await markStepCompleted(db, caps, jobId, currentStep, topicResult, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
          });
          if (!commitRes.committed) return await handleLeaseConflictReturn();
          break;
        }
      }

      if (!candidateAccepted || !topicResult) {
        if (caps.hasMasterFixCols && allEvaluatedCandidates.length > 0) {
          await db
            .prepare("UPDATE article_jobs SET topic_candidates_json = ? WHERE id = ?")
            .bind(JSON.stringify(allEvaluatedCandidates), jobId)
            .run()
            .catch(() => {});
        }
        await markStepFailed(db, caps, jobId, currentStep, "No sufficiently original topic candidate found within max regeneration attempts", {
          ...execCtx,
          executionState: "permanently_failed",
          errorCode: "DUPLICATE_TOPIC_EXHAUSTED",
        });
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Duplicate prevention halted job: unable to find original angle after max attempts.", jobId)
          .run();
        leaseReleased = true;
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

      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "research", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    const pauseCheck1 = await checkCancelledOrPaused();
    if (pauseCheck1) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck1 };
    }
    const yieldAfterTopic = await yieldForContinuationIfBudgetReached("research");
    if (yieldAfterTopic) return yieldAfterTopic;

    // -----------------------------------------------------------------------
    // STAGE 2: SCIENTIFIC RESEARCH (PubMed / Europe PMC / Crossref / OpenAlex)
    // -----------------------------------------------------------------------
    currentStep = "research";
    let researchResult = await getCompletedStepOutput<Awaited<ReturnType<typeof gatherVerifiedDentalResearch>>>(db, jobId, currentStep);
    if (!researchResult) {
      await markStepRunning(db, caps, jobId, currentStep, "researching", execCtx);
      const start = Date.now();
      let hbTimer: ReturnType<typeof setInterval> | undefined;
      if (heartbeatIntervalMs > 0) {
        hbTimer = setInterval(() => {
          void touchStepHeartbeat(db, caps, jobId, currentStep, {
            ...execCtx,
            emitLogEvent: "step_heartbeat",
            message: "Querying scientific literature APIs",
            durationMs: Date.now() - start,
          });
        }, heartbeatIntervalMs);
      }

      const stage2Depth = normalizeContentDepth(job.content_depth);
      const minRefsForStage2 =
        caps.hasLongArticleCols &&
        (stage2Depth === "deep" || stage2Depth === "comprehensive" || stage2Depth === "detailed") &&
        (!params.researchProviderOverride || Boolean(params.strictMasterFixGates))
          ? 5
          : 1;

      try {
        researchResult = await runWithStepTimeout(
          async () => {
            const baseQuery = topicResult!.englishQuery || topicResult!.title;
            const researchOpts = params.researchProviderOverride
              ? params.researchProviderOverride
              : {
                  subQueries: buildResearchSubQueries(baseQuery, [
                    baseQuery,
                    `${baseQuery} clinical protocol technique outcomes`,
                    `${baseQuery} complications failure systematic review`,
                  ]),
                };
            let res = await gatherVerifiedDentalResearch(baseQuery, researchOpts);
            if (res.references.length < minRefsForStage2) {
              await logJob(
                db,
                jobId,
                "warn",
                "research",
                `Primary query returned ${res.references.length} relevant scientific references (< ${minRefsForStage2} required); retrying broader clinical query`
              );
              const coreBase = extractCoreDentalQuery(baseQuery, 4) || baseQuery.split(/\s+/).slice(0, 4).join(" ");
              const broaderQuery = `${coreBase} ${topicResult!.subcategory || "dental"} clinical`.trim();
              const broaderRes = await gatherVerifiedDentalResearch(
                broaderQuery,
                params.researchProviderOverride
              );
              const merged = filterAndDedupeDentalReferences(
                [...res.references, ...broaderRes.references],
                `${baseQuery} ${broaderQuery}`
              );
              res = {
                ...res,
                references: merged.references.slice(0, 12),
                filteredOutCount: (res.filteredOutCount || 0) + (broaderRes.filteredOutCount || 0) + merged.filteredOutCount,
                insufficientRelevantCount: merged.references.length < minRefsForStage2,
                sourcesUnavailable: Array.from(new Set([...res.sourcesUnavailable, ...broaderRes.sourcesUnavailable])),
              };
            }
            return res;
          },
          getStepTimeout(currentStep),
          "research"
        );
      } finally {
        if (hbTimer) clearInterval(hbTimer);
      }

      const refCount = Array.isArray(researchResult?.references) ? researchResult!.references.length : 0;
      if (!researchResult || refCount < minRefsForStage2) {
        const reasonMsg =
          refCount === 0
            ? "منبع علمی معتبری از PubMed/Crossref/OpenAlex بازیابی نشد؛ جاب نیاز به بررسی دستی دارد."
            : `تعداد منابع علمی تاییدشده و مرتبط (${refCount}) کمتر از حداقل ۵ منبع معتبر برای مقاله تخصصی است.`;
        await markStepFailed(db, caps, jobId, currentStep, reasonMsg, {
          ...execCtx,
          executionState: "waiting_for_review",
          errorCode: refCount === 0 ? "RESEARCH_EMPTY" : "INSUFFICIENT_VERIFIED_REFERENCES",
        });
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'needs_review',
                 ${caps.hasAuditGapsCols ? "needs_review_reason = ?, needs_review_at = ?," : ""}
                 error_summary = ?,
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(
            ...(caps.hasAuditGapsCols
              ? [
                  refCount === 0 ? "no_verified_references" : "insufficient_verified_references",
                  new Date().toISOString(),
                  reasonMsg,
                  jobId,
                ]
              : [reasonMsg, jobId])
          )
          .run();
        leaseReleased = true;
        await recordActivityLog(db, {
          severity: "WARNING",
          category: "generation",
          action: "research_insufficient_needs_review",
          description: reasonMsg,
          status: "warning",
          jobId,
          errorCode: refCount === 0 ? "RESEARCH_EMPTY" : "INSUFFICIENT_VERIFIED_REFERENCES",
        }).catch(() => {});
        await createNotification(
          db,
          "insufficient_verified_references",
          "warning",
          "نیاز به بررسی دستی: منابع علمی ناکافی",
          reasonMsg,
          jobId
        );
        return { status: "needs_review", error: reasonMsg };
      }

      const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_research_output", async () => {
        return await markStepCompleted(db, caps, jobId, currentStep, researchResult, "research_apis", "pubmed+epmc+crossref+openalex", Date.now() - start, execCtx);
      });
      if (!commitRes.committed) return await handleLeaseConflictReturn();
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "research_synthesis", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    const pauseCheck2 = await checkCancelledOrPaused();
    if (pauseCheck2) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck2 };
    }
    const yieldAfterResearch = await yieldForContinuationIfBudgetReached("research_synthesis");
    if (yieldAfterResearch) return yieldAfterResearch;

    // -----------------------------------------------------------------------
    // STAGE 3: RESEARCH SYNTHESIS (AI-driven structured synthesis + explicit validation)
    // -----------------------------------------------------------------------
    currentStep = "research_synthesis";
    let synthesis = await getCompletedStepOutput<{
      establishedFacts: string[];
      uncertainties: string[];
      clinicalConsiderations: string[];
      educationalGaps: string[];
    }>(db, jobId, currentStep);

    if (!synthesis) {
      // Pre-check: ensure valid non-empty research references exist before initializing synthesis
      if (!researchResult || !Array.isArray(researchResult.references) || researchResult.references.length === 0) {
        await markStepFailed(
          db,
          caps,
          jobId,
          currentStep,
          "Cannot run research_synthesis: upstream research output has zero verified references",
          {
            ...execCtx,
            executionState: "recoverable_failure",
            errorCode: "RESEARCH_INPUT_MISSING",
          }
        );
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind("Research synthesis pre-check failed: missing verified research references.", jobId)
          .run();
        leaseReleased = true;
        return { status: "failed", error: "Research synthesis pre-check failed: missing verified research references" };
      }

      await markStepRunning(db, caps, jobId, currentStep, "researching", execCtx);
      await touchStepHeartbeat(db, caps, jobId, currentStep, {
        ...execCtx,
        progressMade: true,
        emitLogEvent: "step_progress",
        message: `Preparing ${researchResult.references.length} verified references for AI research_synthesis`,
      });

      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "research_synthesis",
        taskInstructions:
          "Synthesize ONLY the verified references inside <UNTRUSTED_RESEARCH_DATA>. Return JSON with keys: establishedFacts (string[]), uncertainties (string[]), clinicalConsiderations (string[]), educationalGaps (string[]).",
      });
      const refsBlock = researchResult.references
        .map((r, idx) => {
          const lines = [
            `[${idx + 1}] ${r.title} (${r.authors}, ${r.journal}, ${r.year}) DOI:${r.doi || "N/A"} PMID:${r.pmid || "N/A"} Type:${r.studyType}`,
          ];
          if (r.abstractSnippet) lines.push(`Abstract: ${r.abstractSnippet}`);
          if (r.fullTextExcerpt) lines.push(`FullTextExcerpt: ${r.fullTextExcerpt}`);
          return lines.join("\n");
        })
        .join("\n\n");

      const hooks = makeStageAiHooks(currentStep);
      const res = await executeWithFailover<typeof synthesis>({
        env,
        taskType: "research_synthesis",
        jobId,
        structured: true,
        adapterFactory,
        sleepMs: params.sleepMs,
        maxTotalDurationMs:
          typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0
            ? Math.min(getStepTimeout(currentStep), 22_000)
            : getStepTimeout(currentStep),
        heartbeatIntervalMs,
        onProgress: hooks.onProgress,
        shouldAbort: hooks.shouldAbort,
        request: {
          systemPrompt: sysPrompt,
          userPrompt: `Topic: ${topicResult.title}\nObjective: ${topicResult.educationalObjective}\n<UNTRUSTED_RESEARCH_DATA>\n${sanitizeUntrustedResearchText(refsBlock, 16000)}\n</UNTRUSTED_RESEARCH_DATA>`,
          maxOutputTokens: 2400,
        },
      });
      modelsUsed.add(`${res.providerName}:${res.modelId}`);
      await recordStageAiOutcome("research_synthesis", "research_synthesis", res);
      synthesis = res.output;

      const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_research_synthesis", async () => {
        if (caps.hasJobVisibilityCols) {
          const briefRes = await db
            .prepare("UPDATE article_jobs SET research_brief_json = ?, updated_at = datetime('now') WHERE id = ? AND execution_id = ?")
            .bind(JSON.stringify({ researchResult, synthesis }), jobId, executionId)
            .run();
          if (briefRes.meta && briefRes.meta.changes === 0) return { committed: false };
        } else {
          await db
            .prepare("UPDATE article_jobs SET research_brief_json = ?, updated_at = datetime('now') WHERE id = ?")
            .bind(JSON.stringify({ researchResult, synthesis }), jobId)
            .run();
        }
        return await markStepCompleted(db, caps, jobId, currentStep, synthesis, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
      });
      if (!commitRes.committed) return await handleLeaseConflictReturn();

      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "outlining", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    const pauseCheck3 = await checkCancelledOrPaused();
    if (pauseCheck3) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck3 };
    }
    const yieldAfterSynthesis = await yieldForContinuationIfBudgetReached("outlining");
    if (yieldAfterSynthesis) return yieldAfterSynthesis;

    const { effectiveTargetWords, effectiveMinWords, contentDepth, recommendedSections } = resolvedDepthData;

    // -----------------------------------------------------------------------
    // STAGE 4: ARTICLE OUTLINING (with depth-aware structural validation + retry)
    // -----------------------------------------------------------------------
    currentStep = "outlining";
    type OutlineSectionItem = {
      heading: string;
      subheadings?: string[];
      keyPoints: string[];
      mustInclude?: string[];
      subQuestions?: string[];
      requiredSpecifics?: string[];
      targetWordCount?: number;
      targetWords?: number;
      plannedTables?: number;
      hasTable?: boolean;
      role?: string;
      referenceIndices?: number[];
    };
    type OutlinePayload = {
      title: string;
      learningObjectives: string[];
      sections: OutlineSectionItem[];
      extraSections?: OutlineSectionItem[];
      includeTableOrChecklist: boolean;
      plannedTablesCount?: number;
      includeHypotheticalScenario?: boolean;
      keyTakeaways: string[];
      outlineValidation?: OutlineValidationResult;
      sectionEvidencePackets?: ReturnType<typeof buildSectionEvidencePackets>;
      reserveSectionEvidencePackets?: ReturnType<typeof buildSectionEvidencePackets>;
    };
    let outline = await getCompletedStepOutput<OutlinePayload>(db, jobId, currentStep);

    if (!outline) {
      await markStepRunning(db, caps, jobId, currentStep, "outlining", execCtx);
      const perSectionTargetHint = Math.max(260, Math.round(effectiveTargetWords / Math.max(1, recommendedSections)));
      const sectionCountGuidance =
        contentDepth === "deep" || contentDepth === "comprehensive"
          ? `12 to 15 (minimum 12)`
          : `${recommendedSections}`;
      const minTablesGuidance =
        contentDepth === "deep" || contentDepth === "comprehensive"
          ? 3
          : contentDepth === "detailed"
          ? 2
          : 1;

      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "article_outlining",
        articleInstructions: job.additional_instructions || undefined,
        taskInstructions:
          `Design a comprehensive, textbook-grade practical Persian (fa-IR) dental article outline with ${sectionCountGuidance} substantive H2 sections aligned with depth "${contentDepth}" and total target ${effectiveTargetWords} words (~${perSectionTargetHint} words per H2). ` +
          `Each section MUST define 2-3 analytical subheadings (H3), role, mustInclude (non-negotiable clinical parameters, mechanisms, diagnostic thresholds, or procedural checkpoints), subQuestions (specific clinical questions the section must answer), requiredSpecifics (concrete steps, chairside pearls, etiology/classification, material/technique trade-offs, common errors), targetWordCount (at least ${perSectionTargetHint} so sum >= ${effectiveTargetWords}), plannedTables (number of HTML tables in this section, total >= ${minTablesGuidance} across article), and referenceIndices (1-based indices into verified references). ` +
          `For depth "${contentDepth}", explicitly cover ALL mandatory clinical roles across sections: (1) clinical hook & learning objectives, (2) definition & pathophysiology/mechanism, (3) etiology, risk factors & classification, (4) differential diagnosis & comparison HTML table, (5) clinical consequences of untreated condition, (6) diagnostic workup & radiography, (7) prevention protocol, (8) step-by-step clinical management protocol, (9) prognosis, limitations & follow-up, (10) common errors & complications, (11) chairside practical tips, (12) clearly labeled hypothetical teaching case study ('سناریوی بالینی فرضی (آموزشی)'), and (13) summary checklist HTML table & conclusion. ` +
          "ALSO optionally define 1-2 short reserve sections in `extraSections` if output budget permits (otherwise omit `extraSections` and return `[]`). " +
          "Use ONLY standard Persian dental orthography (never phonetic corruptions). Keep each array concise (2-3 short items per field) so JSON completes cleanly within token limits. " +
          "Return ONLY JSON: { title, learningObjectives: string[], sections: [{ heading, role, subheadings: string[], keyPoints: string[], mustInclude: string[], subQuestions: string[], requiredSpecifics: string[], targetWordCount: number, plannedTables: number, referenceIndices: number[] }], extraSections: [{ heading, role, subheadings: string[], keyPoints: string[], mustInclude: string[], subQuestions: string[], requiredSpecifics: string[], targetWordCount: number, plannedTables: number, referenceIndices: number[] }], includeTableOrChecklist: boolean, plannedTablesCount: number, includeHypotheticalScenario: boolean, keyTakeaways: string[] }.",
      });
      const refsIndexSummary = researchResult.references
        .map((r, idx) => `[${idx + 1}] ${r.title} (${r.year || "n.d."}, ${r.studyType})`)
        .join("\n");

      let lastValidation: OutlineValidationResult | null = null;
      let acceptedRes: Awaited<ReturnType<typeof executeWithFailover<OutlinePayload>>> | null = null;
      let acceptedOutline: OutlinePayload | null = null;
      const strictOutlineValidation =
        caps.hasLongArticleCols &&
        (Boolean(params.strictMasterFixGates) ||
          ((contentDepth === "deep" || contentDepth === "comprehensive" || contentDepth === "detailed") &&
            !params.researchProviderOverride));
      const maxOutlineAttempts = strictOutlineValidation ? 3 : 1;

      let priorOutlineAttempts = 0;
      try {
        const outStepRow = await db
          .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'outlining'")
          .bind(jobId)
          .first<{ input_json: string | null }>();
        if (outStepRow?.input_json) {
          const parsedOutCp = JSON.parse(String(outStepRow.input_json)) as {
            attemptsDone?: number;
            lastValidation?: OutlineValidationResult | null;
          };
          if (typeof parsedOutCp?.attemptsDone === "number" && parsedOutCp.attemptsDone > 0) {
            priorOutlineAttempts = parsedOutCp.attemptsDone;
          }
          if (parsedOutCp?.lastValidation) {
            lastValidation = parsedOutCp.lastValidation;
          }
        }
      } catch {
        // Ignore malformed outline checkpoint
      }
      const startOutlineAttempt = priorOutlineAttempts < maxOutlineAttempts ? priorOutlineAttempts + 1 : 1;
      const hasBoundedInvocation =
        typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0;
      let outlineCallsInHop = 0;

      for (let outlineAttempt = startOutlineAttempt; outlineAttempt <= maxOutlineAttempts; outlineAttempt++) {
        if (outlineCallsInHop > 0) {
          const outlineYield = await yieldForContinuationIfBudgetReached("outlining", {
            midStageBudgetMs: 13_000,
            sectionsExecutedInStage: outlineCallsInHop,
          });
          if (outlineYield) return outlineYield;
        }
        const retryFeedback =
          lastValidation && !lastValidation.valid
            ? `\n\nPREVIOUS OUTLINE WAS REJECTED FOR STRUCTURAL GAPS (Attempt ${outlineAttempt - 1}). Fix EVERY item below:\n- ${lastValidation.errors.join("\n- ")}`
            : "";
        const hooks = makeStageAiHooks(currentStep);
        const outlineCallBudget = getStepTimeout(currentStep, outlineCallsInHop === 0 && stepsExecutedThisRun === 0);
        const res = await executeWithFailover<OutlinePayload>({
          env,
          taskType: "article_outlining",
          jobId,
          structured: true,
          adapterFactory,
          sleepMs: params.sleepMs,
          maxTotalDurationMs: hasBoundedInvocation ? Math.min(outlineCallBudget, 22_000) : outlineCallBudget,
          heartbeatIntervalMs,
          onProgress: hooks.onProgress,
          shouldAbort: hooks.shouldAbort,
          request: {
            systemPrompt: sysPrompt,
            userPrompt:
              `Topic: ${topicResult.title}\nCategory: ${topicResult.categoryName}\nFormat: ${job.article_format}\nDepth: ${contentDepth} (recommended ${recommendedSections}+ H2 sections)\nTarget Word Count: ~${effectiveTargetWords} words (minimum ${effectiveMinWords})\nTarget Audience: ${job.target_audience || "دندانپزشکان"}\nVerified References:\n${refsIndexSummary}\nSynthesis: ${JSON.stringify(synthesis)}${retryFeedback}`,
            maxOutputTokens: 4500,
          },
        });
        outlineCallsInHop++;
        modelsUsed.add(`${res.providerName}:${res.modelId}`);
        await recordStageAiOutcome("outlining", "article_outlining", res);
        if (!res.output) {
          throw new Error("Outlining stage returned empty outline payload");
        }
        const rawOutline = res.output;
        let normalizedSections = Array.isArray(rawOutline.sections) ? [...rawOutline.sections] : [];
        if (normalizedSections.length > 0) {
          normalizedSections = normalizedSections.map((s) => ({
            ...s,
            targetWordCount: Number(s?.targetWordCount || s?.targetWords || perSectionTargetHint),
          }));
          const currentTargetSum = normalizedSections.reduce(
            (sum, s) => sum + Math.max(0, Number(s?.targetWordCount || 0)),
            0
          );
          if (currentTargetSum < effectiveTargetWords) {
            const perSecMin = Math.max(
              perSectionTargetHint,
              Math.round(effectiveTargetWords / Math.max(1, normalizedSections.length))
            );
            normalizedSections = normalizedSections.map((s) => ({
              ...s,
              targetWordCount: Math.max(perSecMin, Number(s?.targetWordCount || 0)),
            }));
          }

          // Deterministically ensure comparison/checklist sections carry table slots if sections already meet H2 count
          const depthMinH2 =
            contentDepth === "deep" || contentDepth === "comprehensive"
              ? 12
              : contentDepth === "detailed"
              ? 8
              : contentDepth === "standard"
              ? 6
              : 4;
          const depthMinTables =
            contentDepth === "deep" || contentDepth === "comprehensive"
              ? 3
              : contentDepth === "detailed"
              ? 2
              : contentDepth === "standard"
              ? 1
              : 0;
          if (normalizedSections.length >= depthMinH2 && depthMinTables > 0) {
            let currentTables = normalizedSections.reduce((cnt, s) => {
              const txt = [s?.heading || "", ...(s?.keyPoints || []), ...(s?.mustInclude || []), s?.role || ""].join(" ");
              if (Number(s?.plannedTables || 0) > 0) return cnt + Number(s.plannedTables);
              if (s?.hasTable || /جدول|مقایسه‌ای|چک‌لیست|ماتریس|table|<table>/i.test(txt)) return cnt + 1;
              return cnt;
            }, 0);
            if (currentTables < depthMinTables) {
              for (const s of normalizedSections) {
                if (currentTables >= depthMinTables) break;
                const txt = `${s?.heading || ""} ${s?.role || ""}`;
                const isTableSuitable =
                  /مقایس|تشخیص\s+افتراقی|پروتکل|درمان|چک‌لیست|جمع‌بندی|خلاصه|عوارض|خطا|table|checklist|comparison/i.test(txt);
                if (isTableSuitable && Number(s?.plannedTables || 0) === 0 && !s?.hasTable) {
                  s.plannedTables = 1;
                  s.hasTable = true;
                  currentTables++;
                }
              }
            }
          }
        }

        let rawExtraSections = Array.isArray(rawOutline.extraSections) ? rawOutline.extraSections : [];
        if (rawExtraSections.length === 0 && normalizedSections.length > 0 && contentDepth !== "short") {
          const allRefIdx = researchResult.references.map((_, i) => i + 1).slice(0, 4);
          rawExtraSections = [
            {
              heading: `ماتریس تصمیم‌گیری بالینی و تشخیص افتراقی در ${topicResult.subcategory || topicResult.title}`,
              subheadings: ["مقایسه سناریوهای درمان", "موارد منع مصرف و احتیاط‌ها"],
              keyPoints: ["تصمیم‌گیری بر پایه شواهد", "ارزیابی ریسک بیمار"],
              mustInclude: ["معیارهای انتخاب درمان", "جدول مقایسه بالینی"],
              subQuestions: ["در چه بیمارانی رویکرد محافظه‌کارانه ارجح است؟"],
              requiredSpecifics: ["چک‌لیست پیش‌ازدرمان", "جدول تصمیم‌گیری"],
              targetWordCount: perSectionTargetHint,
              plannedTables: 1,
              referenceIndices: allRefIdx,
            },
            {
              heading: "مدیریت عوارض احتمالی و پروتکل پیگیری بلندمدت",
              subheadings: ["علائم هشدار پس از درمان", "زمان‌بندی ویزیت‌های پایش"],
              keyPoints: ["پیشگیری از شکست درمان", "آموزش مراقبت‌های بیمار"],
              mustInclude: ["گام‌های رفع عارضه", "فواصل پایش بالینی و رادیوگرافیک"],
              subQuestions: ["اولین اقدام در مواجهه با شکست بالینی چیست؟"],
              requiredSpecifics: ["پروتکل مرحله‌ای مدیریت عارضه"],
              targetWordCount: perSectionTargetHint,
              plannedTables: 0,
              referenceIndices: allRefIdx,
            },
          ];
        }

        const validation = validateOutlineStructure(
          {
            sections: normalizedSections.map((s) => ({
              heading: s.heading,
              keyPoints: s.keyPoints,
              mustInclude: s.mustInclude,
              targetWords: Number(s.targetWordCount || s.targetWords || 0),
              plannedTables: s.plannedTables,
              hasTable: s.hasTable,
              role: s.role,
            })),
            extraSections: rawExtraSections.map((s) => ({
              heading: s.heading,
              keyPoints: s.keyPoints,
              mustInclude: s.mustInclude,
              targetWords: Number(s.targetWordCount || s.targetWords || 0),
              role: s.role,
            })),
            hasComparisonTable: rawOutline.includeTableOrChecklist,
            plannedTablesCount: rawOutline.plannedTablesCount,
          },
          {
            contentDepth,
            effectiveTargetWords,
            attempt: outlineAttempt,
          }
        );
        lastValidation = validation;

        const computedPackets = buildSectionEvidencePackets(normalizedSections, researchResult.references);
        const reservePackets = buildSectionEvidencePackets(rawExtraSections, researchResult.references);
        const candidateOutline: OutlinePayload = {
          ...rawOutline,
          sections: normalizedSections,
          extraSections: rawExtraSections,
          outlineValidation: validation,
          sectionEvidencePackets: computedPackets,
          reserveSectionEvidencePackets: reservePackets,
        };

        if (validation.valid || (!strictOutlineValidation && normalizedSections.length > 0)) {
          acceptedOutline = candidateOutline;
          acceptedRes = res;
          if (!validation.valid) {
            await logJob(
              db,
              jobId,
              "warn",
              "outlining",
              `Outline structural advisory (${contentDepth}): ${validation.errors.join(" | ")}`
            );
          }
          break;
        }

        await db
          .prepare("UPDATE job_steps SET input_json = ? WHERE job_id = ? AND step_name = 'outlining'")
          .bind(JSON.stringify({ attemptsDone: outlineAttempt, lastValidation: validation }), jobId)
          .run()
          .catch(() => {});
        await touchStepHeartbeat(db, caps, jobId, currentStep, {
          ...execCtx,
          progressMade: true,
          emitLogEvent: "step_progress",
          message: `Outline attempt ${outlineAttempt}/${maxOutlineAttempts} failed structural validation; checkpointed for retry`,
        });

        await logJob(
          db,
          jobId,
          "warn",
          "outlining",
          `Outline validation failed (attempt ${outlineAttempt}/${maxOutlineAttempts}): ${validation.errors.join(" | ")}`
        );
      }

      if (caps.hasMasterFixCols && lastValidation) {
        await db
          .prepare("UPDATE article_jobs SET outline_validation_json = ? WHERE id = ?")
          .bind(JSON.stringify(lastValidation), jobId)
          .run()
          .catch(() => {});
      }

      if (!acceptedOutline || !acceptedRes || (strictOutlineValidation && !lastValidation?.valid)) {
        const errMsg = `طرح ساختار مقاله پس از ${maxOutlineAttempts} تلاش با الزامات عمق "${contentDepth}" منطبق نشد: ${(lastValidation?.errors || []).join("؛ ")}`;
        await markStepFailed(db, caps, jobId, currentStep, errMsg, {
          ...execCtx,
          executionState: "waiting_for_review",
          errorCode: "OUTLINE_VALIDATION_FAILED",
        });
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'needs_review',
                 ${caps.hasAuditGapsCols ? "needs_review_reason = ?, needs_review_at = ?," : ""}
                 error_summary = ?,
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(
            ...(caps.hasAuditGapsCols
              ? ["outline_validation_failed", new Date().toISOString(), errMsg, jobId]
              : [errMsg, jobId])
          )
          .run();
        leaseReleased = true;
        await recordActivityLog(db, {
          severity: "WARNING",
          category: "generation",
          action: "outline_validation_failed",
          description: errMsg.slice(0, 320),
          status: "warning",
          jobId,
          errorCode: "OUTLINE_VALIDATION_FAILED",
        }).catch(() => {});
        await createNotification(
          db,
          "outline_validation_failed",
          "warning",
          "نیاز به بررسی دستی: ساختار طرح مقاله ناقص است",
          errMsg,
          jobId
        );
        return { status: "needs_review", error: errMsg };
      }

      outline = acceptedOutline;
      const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_outline", async () => {
        if (caps.hasJobVisibilityCols) {
          const outRes = await db
            .prepare("UPDATE article_jobs SET outline_json = ?, title = ? WHERE id = ? AND execution_id = ?")
            .bind(JSON.stringify(outline), outline!.title || topicResult!.title, jobId, executionId)
            .run();
          if (outRes.meta && outRes.meta.changes === 0) return { committed: false };
        } else {
          await db
            .prepare("UPDATE article_jobs SET outline_json = ?, title = ? WHERE id = ?")
            .bind(JSON.stringify(outline), outline!.title || topicResult!.title, jobId)
            .run();
        }
        return await markStepCompleted(db, caps, jobId, currentStep, outline, acceptedRes!.providerId, acceptedRes!.modelId, acceptedRes!.raw.latencyMs, execCtx);
      });
      if (!commitRes.committed) return await handleLeaseConflictReturn();
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "drafting", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    const pauseCheck4 = await checkCancelledOrPaused();
    if (pauseCheck4) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck4 };
    }
    const yieldAfterOutline = await yieldForContinuationIfBudgetReached("drafting");
    if (yieldAfterOutline) return yieldAfterOutline;

    // -----------------------------------------------------------------------
    // STAGE 5: RESUMABLE SECTION-BY-SECTION MARKDOWN DRAFTING (1 section = 1 call = 1 hop) + SEO & FAQ
    // -----------------------------------------------------------------------
    type ArticleDraftPayload = {
      title: string;
      slug: string;
      summary: string;
      seoTitle: string;
      seoDescription: string;
      seoKeywords: string[];
      tags: string[];
      blocks: DentalfyBlock[];
      citedReferenceIndices: number[];
      writerModelKeys?: string[];
      sectionReports?: SectionWordCountItem[];
      reserveSectionsEvaluated?: boolean;
    };
    type DraftSectionCheckpoint = {
      index: number;
      heading: string;
      markdown?: string;
      blocks: DentalfyBlock[];
      wordCount: number;
      targetWords?: number;
      writerModel?: string;
      expansionCount?: number;
      finishReason?: string | null;
      acceptedShortAfterExpansions?: boolean;
      isReserveSection?: boolean;
      citedReferenceIndices: number[];
      summaryLine: string;
      writerModelKey?: string;
    };
    type DraftCheckpointState = {
      title?: string;
      slug?: string;
      summary?: string;
      seoTitle?: string;
      seoDescription?: string;
      seoKeywords?: string[];
      tags?: string[];
      introBlocks: DentalfyBlock[];
      completedSections: DraftSectionCheckpoint[];
      citedReferenceIndices: number[];
      writerModelKeys?: string[];
      lastProviderId?: string;
      lastModelId?: string;
      totalLatencyMs: number;
      reserveCursor?: number;
      reserveEvaluated?: boolean;
      seoDone?: boolean;
      faqDone?: boolean;
      faqBlocks?: DentalfyBlock[];
      quizDone?: boolean;
      quizBlocks?: DentalfyBlock[];
    };

    currentStep = "drafting";
    let draftArticle = await getCompletedStepOutput<ArticleDraftPayload>(db, jobId, currentStep);

    if (!draftArticle) {
      await markStepRunning(db, caps, jobId, currentStep, "writing", execCtx);
      const resolvedOutline = outline!;

      const outlineSections: OutlineSectionItem[] =
        Array.isArray(resolvedOutline.sections) && resolvedOutline.sections.length > 0
          ? resolvedOutline.sections
          : [
              {
                heading: resolvedOutline.title || topicResult.title,
                subheadings: [],
                keyPoints: resolvedOutline.learningObjectives || [topicResult.educationalObjective || "تحلیل علمی و بالینی"],
                targetWordCount: effectiveTargetWords,
              },
            ];
      const reserveSections: OutlineSectionItem[] = Array.isArray(resolvedOutline.extraSections)
        ? resolvedOutline.extraSections.filter((s) => s && typeof s.heading === "string" && s.heading.trim().length > 0)
        : [];
      knownSectionCount = Math.max(knownSectionCount, outlineSections.length + reserveSections.length);

      const sectionPackets =
        Array.isArray(resolvedOutline.sectionEvidencePackets) && resolvedOutline.sectionEvidencePackets.length === outlineSections.length
          ? resolvedOutline.sectionEvidencePackets
          : buildSectionEvidencePackets(outlineSections, researchResult.references);
      const reservePackets =
        Array.isArray(resolvedOutline.reserveSectionEvidencePackets) &&
        resolvedOutline.reserveSectionEvidencePackets.length === reserveSections.length
          ? resolvedOutline.reserveSectionEvidencePackets
          : buildSectionEvidencePackets(reserveSections, researchResult.references);

      // Load any existing section-by-section drafting checkpoint
      let cp: DraftCheckpointState = {
        title: resolvedOutline.title || topicResult.title,
        introBlocks: [],
        completedSections: [],
        citedReferenceIndices: [],
        writerModelKeys: [],
        totalLatencyMs: 0,
        reserveCursor: 0,
        reserveEvaluated: false,
      };
      try {
        const stepRow = await db
          .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'drafting'")
          .bind(jobId)
          .first<{ input_json: string | null }>();
        const jobProgressRow = caps.hasLongArticleCols
          ? await db
              .prepare("SELECT section_progress_json FROM article_jobs WHERE id = ?")
              .bind(jobId)
              .first<{ section_progress_json: string | null }>()
          : null;

        for (const rawJson of [stepRow?.input_json, jobProgressRow?.section_progress_json]) {
          if (!rawJson) continue;
          const parsed = JSON.parse(rawJson);
          if (
            parsed &&
            Array.isArray(parsed.completedSections) &&
            (parsed.completedSections.length > cp.completedSections.length ||
              Number(parsed.reserveCursor || 0) > Number(cp.reserveCursor || 0))
          ) {
            cp = {
              title: parsed.title || cp.title,
              slug: parsed.slug || cp.slug,
              summary: parsed.summary || cp.summary,
              seoTitle: parsed.seoTitle || cp.seoTitle,
              seoDescription: parsed.seoDescription || cp.seoDescription,
              seoKeywords: Array.isArray(parsed.seoKeywords) ? parsed.seoKeywords : cp.seoKeywords,
              tags: Array.isArray(parsed.tags) ? parsed.tags : cp.tags,
              introBlocks: Array.isArray(parsed.introBlocks) ? parsed.introBlocks : [],
              completedSections: parsed.completedSections,
              citedReferenceIndices: Array.isArray(parsed.citedReferenceIndices) ? parsed.citedReferenceIndices : [],
              writerModelKeys: Array.isArray(parsed.writerModelKeys) ? parsed.writerModelKeys : [],
              lastProviderId: parsed.lastProviderId,
              lastModelId: parsed.lastModelId,
              totalLatencyMs: Number(parsed.totalLatencyMs || 0),
              reserveCursor: Number(parsed.reserveCursor || 0),
              reserveEvaluated: Boolean(parsed.reserveEvaluated),
              seoDone: Boolean(parsed.seoDone),
              faqDone: Boolean(parsed.faqDone),
              faqBlocks: Array.isArray(parsed.faqBlocks) ? parsed.faqBlocks : undefined,
              quizDone: Boolean(parsed.quizDone),
              quizBlocks: Array.isArray(parsed.quizBlocks) ? parsed.quizBlocks : undefined,
            };
          }
        }
      } catch {
        // Ignore malformed checkpoint and draft from clean state
      }

      const saveDraftCheckpoint = async (state: DraftCheckpointState) => {
        const serialized = JSON.stringify(state);
        await db
          .prepare("UPDATE job_steps SET input_json = ?, updated_at = datetime('now') WHERE job_id = ? AND step_name = 'drafting'")
          .bind(serialized, jobId)
          .run()
          .catch(() => {});
        if (caps.hasLongArticleCols) {
          await db
            .prepare("UPDATE article_jobs SET section_progress_json = ?, updated_at = datetime('now') WHERE id = ?")
            .bind(serialized, jobId)
            .run()
            .catch(() => {});
        }
      };

      const refsFallbackList = researchResult.references
        .map((r, idx) => `[${idx + 1}] ${r.title} (${r.authors}, ${r.journal}, ${r.year}) DOI:${r.doi || ""} PMID:${r.pmid || ""}`)
        .join("\n");
      const allOutlineHeadings = outlineSections.map((s, idx) => `${idx + 1}. ${s.heading}`).join("\n");
      const isMultiSectionPlan = caps.hasLongArticleCols || outlineSections.length > 1;
      let sectionsExecutedThisHop = 0;
      const hasBoundedDraftInvocation =
        typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0;

      const expandSavedSectionIfNeeded = async (
        checkpointIdx: number,
        sec: OutlineSectionItem,
        secPacket: ReturnType<typeof buildSectionEvidencePackets>[number] | undefined
      ) => {
        const savedSec = cp.completedSections[checkpointIdx];
        if (!savedSec) return null;
        const defaultSecTarget = caps.hasLongArticleCols
          ? Math.round(effectiveTargetWords / Math.max(1, outlineSections.length))
          : Math.round(effectiveMinWords / MIN_WORD_COUNT_RATIO / Math.max(1, outlineSections.length));
        const secTargetWords = Math.max(200, Number(savedSec.targetWords || sec?.targetWordCount || defaultSecTarget));
        const secRequestedWords = Math.round(secTargetWords * 1.3);
        const minParagraphs = Math.max(3, Math.round(secTargetWords / 85));
        const secMinAcceptWords = Math.round(secTargetWords * MIN_WORD_COUNT_RATIO);
        const evidenceText = secPacket?.formattedEvidence || refsFallbackList;
        const glossaryInjection = formatGlossaryInjection(topicResult.title);
        const missingDetailsList = [
          ...(Array.isArray(sec?.mustInclude) ? sec.mustInclude : []),
          ...(Array.isArray(sec?.requiredSpecifics) ? sec.requiredSpecifics : []),
          ...(Array.isArray(sec?.subQuestions) ? sec.subQuestions : []),
          ...(Array.isArray(sec?.keyPoints) ? sec.keyPoints : []),
        ]
          .map((item) => String(item || "").trim())
          .filter(Boolean);

        while (
          savedSec.wordCount < secMinAcceptWords &&
          Number(savedSec.expansionCount || 0) < 2 &&
          !savedSec.acceptedShortAfterExpansions
        ) {
          if (sectionsExecutedThisHop > 0) {
            const expYield = await yieldForContinuationIfBudgetReached("drafting", {
              midStageBudgetMs: 13_000,
              sectionsExecutedInStage: sectionsExecutedThisHop,
              budgetOnly: true,
            });
            if (expYield) return expYield;
          }

          const nextExpansionPass = Number(savedSec.expansionCount || 0) + 1;
          savedSec.expansionCount = nextExpansionPass;
          try {
            const checklistStr =
              missingDetailsList.length > 0
                ? missingDetailsList.map((item, idx) => `${idx + 1}. ${item}`).join("\n")
                : "توضیح مرحله‌به‌مرحله بالینی، معیارهای تصمیم‌گیری، خطاهای رایج و مثال عملی";
            const expSysPrompt = await composeLayeredSystemPrompt({
              db,
              taskType: "article_expansion",
              articleInstructions: job.additional_instructions || undefined,
              taskInstructions:
                `Expand and enrich ONLY section "${savedSec.heading}" in fluent scientific Persian from ${savedSec.wordCount} words to at least ${secRequestedWords} words (` +
                `حداقل ${secRequestedWords} کلمه و حداقل ${minParagraphs} پاراگراف). ` +
                `${glossaryInjection} ` +
                `Cover EVERY missing point from mustInclude and the section evidence table without fabricating citations or statistics. Return JSON with { title, blocks }. ${BLOCK_FORMAT_INSTRUCTIONS}`,
            });
            const expHooks = makeStageAiHooks(currentStep);
            const expBudget = getStepTimeout("revision", sectionsExecutedThisHop === 0 && stepsExecutedThisRun === 0);
            const expRes = await executeWithFailover<any>({
              env,
              taskType: "article_expansion",
              jobId,
              structured: true,
              skipFailureHealthRecordingOnOutputError: true,
              adapterFactory,
              sleepMs: params.sleepMs,
              maxTotalDurationMs: hasBoundedDraftInvocation ? Math.min(expBudget, 20_000) : Math.min(expBudget, 30_000),
              heartbeatIntervalMs,
              onProgress: expHooks.onProgress,
              shouldAbort: expHooks.shouldAbort,
              request: {
                systemPrompt: expSysPrompt,
                userPrompt:
                  `Section Heading: ${savedSec.heading}\n` +
                  `Expansion Pass: ${nextExpansionPass}/2\n` +
                  `Current Word Count: ${savedSec.wordCount}\n` +
                  `Acceptance Threshold (80%): ${secMinAcceptWords} | Requested Length (1.3x): حداقل ${secRequestedWords} کلمه و حداقل ${minParagraphs} پاراگراف\n` +
                  `Missing Details Checklist (mustInclude / specifics):\n${checklistStr}\n\n` +
                  `Current Section Blocks:\n${JSON.stringify(savedSec.blocks)}\n\n` +
                  `Section Evidence Table:\n<UNTRUSTED_RESEARCH_DATA>\n${sanitizeUntrustedResearchText(evidenceText, 8000)}\n</UNTRUSTED_RESEARCH_DATA>`,
                maxOutputTokens: 3800,
              },
            });
            await recordStageAiOutcome("drafting", "article_expansion", expRes, {
              sectionHeading: savedSec.heading,
            });
            let candidateBlocks: DentalfyBlock[] | null = null;
            if (Array.isArray(expRes?.output?.blocks) && expRes.output.blocks.length > 0) {
              candidateBlocks = expRes.output.blocks;
            } else if (typeof expRes?.raw?.text === "string" && expRes.raw.text.trim()) {
              candidateBlocks = markdownToDentalfyBlocks(expRes.raw.text.trim(), {
                allowImageSlots: Boolean(job.enable_images),
                maxImageSlots: 2,
                idPrefix: `sec${checkpointIdx + 1}-exp${nextExpansionPass}`,
              });
            }
            if (candidateBlocks && candidateBlocks.length > 0) {
              const normExp = normalizeAndValidateDentalfyContent(candidateBlocks, {
                allowEmpty: false,
                allowImageSlots: Boolean(job.enable_images),
              });
              if (normExp.ok) {
                const nextSecBlocks = normalizeSectionHeadingBlocks(
                  normExp.blocks,
                  savedSec.heading,
                  checkpointIdx,
                  false
                ).sectionBlocks;
                const nextWordCount = countBodyWords(nextSecBlocks);
                cp.totalLatencyMs += Number(expRes.raw?.latencyMs || 0);
                modelsUsed.add(`${expRes.providerName}:${expRes.modelId}`);
                savedSec.finishReason = expRes.raw?.finishReason ?? savedSec.finishReason;
                savedSec.writerModel = `${expRes.providerName}/${expRes.modelId}`;
                const expWriterKey = `${expRes.providerId}::${expRes.modelId}`;
                savedSec.writerModelKey = expWriterKey;
                if (!cp.writerModelKeys) cp.writerModelKeys = [];
                if (!cp.writerModelKeys.includes(expWriterKey)) cp.writerModelKeys.push(expWriterKey);
                if (nextWordCount > savedSec.wordCount) {
                  const beforeWc = savedSec.wordCount;
                  savedSec.blocks = nextSecBlocks;
                  savedSec.wordCount = nextWordCount;
                  savedSec.summaryLine = summarizeSectionForRollingContext(savedSec.heading, nextSecBlocks);
                  await emitStepEvent({
                    db,
                    jobId,
                    stepKey: "drafting",
                    event: "SECTION_AUTO_EXPANDED",
                    executionId,
                    workerId,
                    providerId: expRes.providerId,
                    modelId: expRes.modelId,
                    message: `Auto-expanded section "${savedSec.heading}" (pass ${nextExpansionPass}/2): ${beforeWc} -> ${nextWordCount} words`,
                    details: {
                      sectionIndex: checkpointIdx,
                      heading: savedSec.heading,
                      expansionCount: nextExpansionPass,
                      wordsBefore: beforeWc,
                      wordsAfter: nextWordCount,
                      minAcceptWords: secMinAcceptWords,
                    },
                  });
                }
              }
            }
            sectionsExecutedThisHop++;
            await saveDraftCheckpoint(cp);
            await touchStepHeartbeat(db, caps, jobId, currentStep, {
              ...execCtx,
              progressMade: true,
              emitLogEvent: "step_progress",
              message: `Expanded section "${savedSec.heading}" (${savedSec.wordCount} words, pass=${nextExpansionPass})`,
            });
          } catch (expErr: any) {
            await logJob(
              db,
              jobId,
              "warn",
              "drafting",
              `Section auto-expansion ${nextExpansionPass}/2 skipped for "${savedSec.heading}": ${String(expErr?.message || expErr)}`
            );
            savedSec.acceptedShortAfterExpansions = true;
            await saveDraftCheckpoint(cp);
            break;
          }
        }

        if (savedSec.wordCount < secMinAcceptWords && Number(savedSec.expansionCount || 0) >= 2 && !savedSec.acceptedShortAfterExpansions) {
          savedSec.acceptedShortAfterExpansions = true;
          await saveDraftCheckpoint(cp);
          await emitStepEvent({
            db,
            jobId,
            stepKey: "drafting",
            event: "SECTION_ACCEPTED_SHORT_AFTER_EXPANSIONS",
            level: "warn",
            executionId,
            workerId,
            message: `Section "${savedSec.heading}" remained under 80% target (${savedSec.wordCount}/${secMinAcceptWords}) after ${savedSec.expansionCount} expansions; accepted as-is`,
            details: {
              sectionIndex: checkpointIdx,
              heading: savedSec.heading,
              wordCount: savedSec.wordCount,
              minAcceptWords: secMinAcceptWords,
              expansionCount: savedSec.expansionCount,
            },
          });
        }
        return null;
      };

      const draftSingleSectionWithExpansion = async (args: {
        sec: OutlineSectionItem;
        secPacket: ReturnType<typeof buildSectionEvidencePackets>[number] | undefined;
        sectionNumber: number;
        totalCount: number;
        checkpointIndex: number;
        isFirstSection: boolean;
        isReserveSection: boolean;
      }) => {
        const { sec, secPacket, sectionNumber, totalCount, checkpointIndex, isFirstSection, isReserveSection } = args;
        const evidenceText = secPacket?.formattedEvidence || refsFallbackList;
        const defaultSecTarget = caps.hasLongArticleCols
          ? Math.round(effectiveTargetWords / Math.max(1, outlineSections.length))
          : Math.round(effectiveMinWords / MIN_WORD_COUNT_RATIO / Math.max(1, outlineSections.length));
        const secTargetWords = Math.max(
          200,
          Number(sec.targetWordCount || defaultSecTarget)
        );
        const secRequestedWords = Math.round(secTargetWords * 1.3);
        const minParagraphs = Math.max(3, Math.round(secTargetWords / 85));
        const secMinAcceptWords = Math.round(secTargetWords * MIN_WORD_COUNT_RATIO);
        const rollingSummary =
          cp.completedSections.length > 0
            ? cp.completedSections.map((cs) => cs.summaryLine).join("\n")
            : "هیچ بخشی هنوز نوشته نشده است (این نخستین بخش مقاله است).";

        const roleLabel = isReserveSection
          ? `Write reserve section ${sectionNumber} of ${totalCount}`
          : `Write section ${sectionNumber} of ${totalCount}`;

        const glossaryInjection = formatGlossaryInjection(topicResult.title);
        const sysPrompt = await composeLayeredSystemPrompt({
          db,
          taskType: "article_writing",
          articleInstructions: job.additional_instructions || undefined,
          taskInstructions:
            `${roleLabel} in rich, textbook-grade fluent Persian (fa-IR) Markdown ONLY (do NOT wrap in JSON) for the dental education article "${resolvedOutline.title || topicResult.title}". ` +
            (isFirstSection
              ? `Start with an engaging clinical hook paragraph (1-2 sharp paragraphs introducing the chairside dilemma without clichéd openings like 'در دنیای امروز'), followed immediately by "## ${sec.heading}" and deep analytical clinical prose. `
              : `Do NOT write a general article introduction and do NOT repeat concepts covered in the rolling summary. Start directly with "## ${sec.heading}". `) +
            `Target length for THIS section: ~${secRequestedWords} Persian words (1.3x target). حداقل ${secRequestedWords} کلمه و حداقل ${minParagraphs} پاراگراف بنویسید. Do NOT write superficial summaries—break the section into 2-3 clear "###" subsections covering mechanisms/biomechanics, exact clinical reasoning, bullet (-) or numbered (1.) chairside protocols, > clinical pearls, and a Markdown table (| col | col |) or clearly-labelled hypothetical clinical scenario ('«سناریوی بالینی فرضی (آموزشی)»') where appropriate. ` +
            `${glossaryInjection}\n` +
            `STRICT ORTHOGRAPHY & SCOPE: Use canonical Persian dental terms with bilingual English equivalents in parentheses on first mention (e.g., «پری‌اپیکال (Periapical)»، «آماده‌سازی کانال (Canal Preparation)»، «تیپینگ (Tipping)»، «تورک (Torque)»، «باکولینگوال (Buccolingual)»، «آلوئولار (Alveolar)»، «کشیدن دندان (Extraction)»); NEVER emit garbled phonetic spellings («پری‌آمیکال»، «پره‌پرپریشن»، «اوربروز»، «اگزکتراکت»، «بوکولیگوال»، «آوئیولار»، «تپینگ» به‌جای تیپینگ، «مزیوستیر»). Do NOT add trailing «## منابع», «## مراجع», «## سؤالات خودارزیابی», or «## آزمون» inside this section (canonical FAQ, interactive quiz, and verified references are assembled separately after all sections finish). ` +
            (job.enable_images
              ? `Optionally insert at most 1 inline clinical image placeholder line as [IMAGE_SLOT: query="specific English dental procedure photo" alt="توضیح فارسی" caption="کپشن علمی کوتاه"] (never use generic words like 'dentist' or 'smiling'). `
              : "") +
            `Cite verified sources inline as [1], [2] matching the provided section evidence table. Never fabricate studies, statistics, or dosages; if sources lack a detail, explicitly state that evidence is limited.`,
        });

        const hooks = makeStageAiHooks(currentStep);
        const sectionBudget = getStepTimeout(currentStep, sectionsExecutedThisHop === 0 && stepsExecutedThisRun === 0);
        const res = await executeWithFailover<string>({
          env,
          taskType: "article_writing",
          jobId,
          structured: false,
          adapterFactory,
          sleepMs: params.sleepMs,
          maxTotalDurationMs: hasBoundedDraftInvocation ? Math.min(sectionBudget, 22_000) : Math.min(sectionBudget, 42_000),
          heartbeatIntervalMs,
          onProgress: hooks.onProgress,
          shouldAbort: hooks.shouldAbort,
          request: {
            systemPrompt: sysPrompt,
            userPrompt:
              `Article Title: ${resolvedOutline.title || topicResult.title}\n` +
              `Target Audience: ${job.target_audience || "دندانپزشکان و دانشجویان دندانپزشکی"}\n` +
              `Full Article Outline Headings (for context, write ONLY this section):\n${allOutlineHeadings}\n\n` +
              `Rolling Summary of Previous Sections (avoid repetition):\n${rollingSummary}\n\n` +
              `Current ${isReserveSection ? "Reserve " : ""}Section (${sectionNumber}/${totalCount}):\n${JSON.stringify(sec)}\n` +
              `Target Section Word Count (acceptance min 80%=${secMinAcceptWords}): ${secTargetWords} | Requested Length (1.3x): حداقل ${secRequestedWords} کلمه و حداقل ${minParagraphs} پاراگراف\n` +
              `Conflicting Evidence Note: ${researchResult.conflictSummary || "None"}\n` +
              `Verified Section Evidence Table & Abstracts (ONLY cite from provided reference numbers):\n<UNTRUSTED_RESEARCH_DATA>\n${sanitizeUntrustedResearchText(evidenceText, 12000)}\n</UNTRUSTED_RESEARCH_DATA>`,
            maxOutputTokens: outlineSections.length > 1 && contentDepth === "short" ? 3200 : 4000,
          },
        });
        modelsUsed.add(`${res.providerName}:${res.modelId}`);
        await recordStageAiOutcome("drafting", "article_writing", res, { sectionHeading: sec.heading });
        let writerKey = `${res.providerId}::${res.modelId}`;
        let writerModelDisplay = `${res.providerName}/${res.modelId}`;
        if (!cp.writerModelKeys) cp.writerModelKeys = [];
        if (!cp.writerModelKeys.includes(writerKey)) cp.writerModelKeys.push(writerKey);

        const rawMarkdown = String(res.raw?.text || res.output || "").trim();
        if (!rawMarkdown) {
          throw new Error(`Drafting stage returned empty Markdown for section "${sec.heading}"`);
        }

        const parsedMdBlocks = markdownToDentalfyBlocks(rawMarkdown, {
          allowImageSlots: Boolean(job.enable_images),
          maxImageSlots: 2,
          idPrefix: `sec${checkpointIndex + 1}`,
        });
        const normSec = normalizeAndValidateDentalfyContent(parsedMdBlocks, {
          allowEmpty: false,
          allowImageSlots: Boolean(job.enable_images),
        });
        if (!normSec.ok) {
          throw new DentalfyContentValidationError(normSec.errors);
        }

        const { leadIntroBlocks, sectionBlocks: initialSecBlocks } = normalizeSectionHeadingBlocks(
          normSec.blocks,
          sec.heading,
          checkpointIndex,
          isFirstSection && cp.introBlocks.length === 0 && outlineSections.length > 1
        );
        if (leadIntroBlocks.length > 0 && cp.introBlocks.length === 0) {
          cp.introBlocks = leadIntroBlocks;
        }

        const currentBlocks = initialSecBlocks;
        const currentWordCount = countBodyWords(currentBlocks);
        const currentFinishReason: string | null = res.raw?.finishReason ?? null;
        const sectionLatencyMs = Number(res.raw.latencyMs || 0);

        const finalSectionText = currentBlocks.map(extractBlockPlainText).join(" ");
        const extractedCiteMatches = Array.from(`${rawMarkdown} ${finalSectionText}`.matchAll(/\[(\d{1,2})\]/g))
          .map((m) => Number(m[1]))
          .filter((idx) => idx >= 1 && idx <= researchResult.references.length);
        const sectionCites =
          extractedCiteMatches.length > 0
            ? Array.from(new Set(extractedCiteMatches))
            : secPacket?.referenceIndices || [];
        cp.citedReferenceIndices = Array.from(new Set([...cp.citedReferenceIndices, ...sectionCites]));
        cp.lastProviderId = res.providerId;
        cp.lastModelId = res.modelId;
        cp.totalLatencyMs += sectionLatencyMs;
        cp.completedSections.push({
          index: checkpointIndex,
          heading: sec.heading,
          markdown: rawMarkdown,
          blocks: currentBlocks,
          wordCount: currentWordCount,
          targetWords: secTargetWords,
          writerModel: writerModelDisplay,
          expansionCount: 0,
          finishReason: currentFinishReason,
          acceptedShortAfterExpansions: false,
          isReserveSection,
          citedReferenceIndices: sectionCites,
          summaryLine: summarizeSectionForRollingContext(sec.heading, currentBlocks),
          writerModelKey: writerKey,
        });

        await saveDraftCheckpoint(cp);
        await touchStepHeartbeat(db, caps, jobId, currentStep, {
          ...execCtx,
          progressMade: true,
          emitLogEvent: "step_progress",
          message: `Completed ${isReserveSection ? "reserve " : ""}section "${sec.heading}" (${currentWordCount} words)`,
        });
        sectionsExecutedThisHop++;

        return await expandSavedSectionIfNeeded(cp.completedSections.length - 1, sec, secPacket);
      };

      // Resume any pending auto-expansion on the last checkpointed section before continuing
      if (cp.completedSections.length > 0) {
        const lastIdx = cp.completedSections.length - 1;
        const lastSec = cp.completedSections[lastIdx];
        const primaryDoneCount = cp.completedSections.filter((cs) => !cs.isReserveSection).length;
        const matchedSec = lastSec.isReserveSection
          ? reserveSections[Math.max(0, Number(cp.reserveCursor || 1) - 1)]
          : outlineSections[Math.max(0, primaryDoneCount - 1)];
        const matchedPacket = lastSec.isReserveSection
          ? reservePackets[Math.max(0, Number(cp.reserveCursor || 1) - 1)]
          : sectionPackets[Math.max(0, primaryDoneCount - 1)];
        if (matchedSec) {
          const resumeExpYield = await expandSavedSectionIfNeeded(lastIdx, matchedSec, matchedPacket);
          if (resumeExpYield) return resumeExpYield;
        }
      }

      const initialPrimaryCompletedCount = cp.completedSections.filter((cs) => !cs.isReserveSection).length;
      for (let sIdx = initialPrimaryCompletedCount; sIdx < outlineSections.length; sIdx++) {
        const pauseMidDraft = await checkCancelledOrPaused();
        if (pauseMidDraft) {
          await releaseLeaseIfOwned();
          return { status: pauseMidDraft };
        }

        if (sectionsExecutedThisHop > 0) {
          const preSectionYield = await yieldForContinuationIfBudgetReached("drafting", {
            midStageBudgetMs: 14_000,
            sectionsExecutedInStage: sectionsExecutedThisHop,
          });
          if (preSectionYield) return preSectionYield;
        }

        const draftYield = await draftSingleSectionWithExpansion({
          sec: outlineSections[sIdx],
          secPacket: sectionPackets[sIdx],
          sectionNumber: sIdx + 1,
          totalCount: outlineSections.length,
          checkpointIndex: cp.completedSections.length,
          isFirstSection: sIdx === 0,
          isReserveSection: false,
        });
        if (draftYield) return draftYield;

        // Checkpoint & yield after 1 section per hop when bounded/continuation execution is active
        if (sIdx + 1 < outlineSections.length) {
          const midYield = await yieldForContinuationIfBudgetReached("drafting", {
            midStageBudgetMs: 14_000,
            sectionsExecutedInStage: sectionsExecutedThisHop,
          });
          if (midYield) return midYield;
        }
      }

      // Phase 6: Append reserve `extraSections` if total drafted word count is still below effectiveMinWords
      while (!cp.reserveEvaluated) {
        const currentTotalWords = countBodyWords([
          ...cp.introBlocks,
          ...cp.completedSections.flatMap((cs) => cs.blocks),
        ]);
        const cursor = Number(cp.reserveCursor || 0);
        if (currentTotalWords >= effectiveMinWords || cursor >= reserveSections.length) {
          cp.reserveEvaluated = true;
          await saveDraftCheckpoint(cp);
          break;
        }

        const pauseMidReserve = await checkCancelledOrPaused();
        if (pauseMidReserve) {
          await releaseLeaseIfOwned();
          return { status: pauseMidReserve };
        }

        // Only yield BEFORE drafting the next reserve section if we already ran work in this hop
        if (sectionsExecutedThisHop > 0) {
          const midYield = await yieldForContinuationIfBudgetReached("drafting", {
            midStageBudgetMs: 14_000,
            sectionsExecutedInStage: sectionsExecutedThisHop,
          });
          if (midYield) return midYield;
        }

        const resSec = reserveSections[cursor];
        const resPacket = reservePackets[cursor];
        await logJob(
          db,
          jobId,
          "info",
          "drafting",
          `Total word count ${currentTotalWords} < min ${effectiveMinWords}; drafting reserve section ${cursor + 1}/${reserveSections.length}: "${resSec.heading}"`
        );
        const reserveYield = await draftSingleSectionWithExpansion({
          sec: resSec,
          secPacket: resPacket,
          sectionNumber: cursor + 1,
          totalCount: reserveSections.length,
          checkpointIndex: cp.completedSections.length,
          isFirstSection: false,
          isReserveSection: true,
        });
        cp.reserveCursor = cursor + 1;
        const postWords = countBodyWords([
          ...cp.introBlocks,
          ...cp.completedSections.flatMap((cs) => cs.blocks),
        ]);
        if (!reserveYield && (postWords >= effectiveMinWords || cp.reserveCursor >= reserveSections.length)) {
          cp.reserveEvaluated = true;
        }
        await saveDraftCheckpoint(cp);
        if (reserveYield) return reserveYield;
      }

      // Assemble all drafted sections and strip any LLM-hallucinated plain-text appendix headings
      // (references / plain-text self-test sections) so canonical FAQ, interactive quiz blocks,
      // and clickable verified references are always appended cleanly.
      let assembledBlocks: DentalfyBlock[] = [
        ...cp.introBlocks,
        ...cp.completedSections.flatMap((cs) => cs.blocks),
      ];
      const APPENDIX_LEAK_HEADING_RE =
        /^(?:منابع(?:\s+علمی(?:\s+و\s+مراجع.*)?)?|مراجع(?:\s+علمی)?|فهرست\s+منابع|references|آزمون\s*(?:کوتاه\s*)?خودارزیابی(?:\s+بالینی)?|س[وؤ]الات\s+خودارزیابی|پرسش‌های\s+خودارزیابی)(?=$|\s|:|—|-|\()/i;
      const splitAfterDraft = splitBlocksByH2Sections(assembledBlocks);
      const cleanedDraftSections = splitAfterDraft.sections.filter(
        (sec) => sec.blocks.some((b) => b.type === "quiz") || !APPENDIX_LEAK_HEADING_RE.test(sec.heading.trim())
      );
      if (cleanedDraftSections.length > 0 && cleanedDraftSections.length < splitAfterDraft.sections.length) {
        assembledBlocks = [
          ...splitAfterDraft.introBlocks,
          ...cleanedDraftSections.flatMap((sec) => sec.blocks),
        ];
      }

      // Dedicated SEO metadata call + FAQ + 4-Question Quiz generation for multi-section / Phase 1+ articles
      if (isMultiSectionPlan) {
        if (!cp.seoDone) {
          if (sectionsExecutedThisHop > 0) {
            const seoYield = await yieldForContinuationIfBudgetReached("drafting", {
              midStageBudgetMs: 12_000,
              sectionsExecutedInStage: sectionsExecutedThisHop,
              budgetOnly: true,
            });
            if (seoYield) return seoYield;
          }
          try {
            const seoSysPrompt = await composeLayeredSystemPrompt({
              db,
              taskType: "seo_optimization",
              taskInstructions:
                "Generate refined Persian SEO metadata for this clinical dental article. Return ONLY JSON: { title?: string, slug: string (kebab-case English), summary: string (2-3 Persian sentences), seoTitle: string, seoDescription: string, seoKeywords: string[], tags: string[] }.",
            });
            const seoHooks = makeStageAiHooks(currentStep);
            const seoBudget = getStepTimeout(currentStep, sectionsExecutedThisHop === 0 && stepsExecutedThisRun === 0);
            const seoRes = await executeWithFailover<{
              title?: string;
              slug?: string;
              summary?: string;
              seoTitle: string;
              seoDescription: string;
              seoKeywords?: string[];
              tags?: string[];
            }>({
              env,
              taskType: "seo_optimization",
              jobId,
              structured: true,
              adapterFactory,
              sleepMs: params.sleepMs,
              maxTotalDurationMs: Math.min(seoBudget, 18_000),
              heartbeatIntervalMs,
              onProgress: seoHooks.onProgress,
              shouldAbort: seoHooks.shouldAbort,
              request: {
                systemPrompt: seoSysPrompt,
                userPrompt: `Article Title: ${cp.title || resolvedOutline.title || topicResult.title}\nHeadings: ${outlineSections.map((s) => s.heading).join(" | ")}\nDraft Summary: ${cp.summary || topicResult.educationalObjective || ""}`,
                maxOutputTokens: 1200,
              },
            });
            await recordStageAiOutcome("drafting", "seo_optimization", seoRes);
            if (seoRes?.output?.seoTitle && seoRes?.output?.seoDescription) {
              modelsUsed.add(`${seoRes.providerName}:${seoRes.modelId}`);
              cp.seoTitle = seoRes.output.seoTitle;
              cp.seoDescription = seoRes.output.seoDescription;
              if (seoRes.output.slug) cp.slug = seoRes.output.slug;
              if (seoRes.output.summary) cp.summary = seoRes.output.summary;
              if (Array.isArray(seoRes.output.seoKeywords) && seoRes.output.seoKeywords.length > 0) {
                cp.seoKeywords = seoRes.output.seoKeywords;
              }
              if (Array.isArray(seoRes.output.tags) && seoRes.output.tags.length > 0) {
                cp.tags = seoRes.output.tags;
              }
            }
          } catch (seoErr: any) {
            await logJob(db, jobId, "warn", "drafting", `SEO metadata generation fallback used: ${String(seoErr?.message || seoErr)}`);
          }
          cp.seoDone = true;
          sectionsExecutedThisHop++;
          await saveDraftCheckpoint(cp);
        }

        const alreadyHasFaqHeading = splitBlocksByH2Sections(assembledBlocks).sections.some((sec) =>
          isFaqOrSummaryHeading(sec.heading)
        );
        if (!alreadyHasFaqHeading) {
          if (cp.faqDone && Array.isArray(cp.faqBlocks) && cp.faqBlocks.length > 0) {
            assembledBlocks.push(...cp.faqBlocks);
          } else if (!cp.faqDone) {
            if (sectionsExecutedThisHop > 0) {
              const faqYield = await yieldForContinuationIfBudgetReached("drafting", {
                midStageBudgetMs: 14_000,
                sectionsExecutedInStage: sectionsExecutedThisHop,
                budgetOnly: true,
              });
              if (faqYield) return faqYield;
            }
            try {
              const faqTargetRange = contentDepth === "deep" || contentDepth === "comprehensive" ? "8 to 10 (minimum 8)" : "6 to 8";
              const faqSysPrompt = await composeLayeredSystemPrompt({
                db,
                taskType: "faq_generation",
                taskInstructions:
                  `Generate ${faqTargetRange} deep practical clinical FAQs in Persian answering real chairside diagnostic and decision-making questions dentists or advanced students ask about this topic (3-5 analytical sentences per answer), strictly grounded in the retrieved references (no invented numbers or claims) and using clean standard Persian dental orthography. Return ONLY JSON: { faqs: [{ question: string, answer: string }] }.`,
              });
              const faqHooks = makeStageAiHooks(currentStep);
              const faqBudget = getStepTimeout(currentStep, sectionsExecutedThisHop === 0 && stepsExecutedThisRun === 0);
              const faqRes = await executeWithFailover<{
                faqs: Array<{ question: string; answer: string }>;
              }>({
                env,
                taskType: "faq_generation",
                jobId,
                structured: true,
                adapterFactory,
                sleepMs: params.sleepMs,
                maxTotalDurationMs: hasBoundedDraftInvocation ? Math.min(faqBudget, 21_000) : Math.min(faqBudget, 28_000),
                heartbeatIntervalMs,
                onProgress: faqHooks.onProgress,
                shouldAbort: faqHooks.shouldAbort,
                request: {
                  systemPrompt: faqSysPrompt,
                  userPrompt: `Article Title: ${cp.title || resolvedOutline.title || topicResult.title}\nKey Takeaways: ${JSON.stringify(resolvedOutline.keyTakeaways || [])}\nVerified References:\n${refsFallbackList}`,
                  maxOutputTokens: 3000,
                },
              });
              await recordStageAiOutcome("drafting", "faq_generation", faqRes);
              if (Array.isArray(faqRes?.output?.faqs) && faqRes.output.faqs.length > 0) {
                const validFaqs = faqRes.output.faqs.filter(
                  (f) => f && typeof f.question === "string" && typeof f.answer === "string" && f.question.trim() && f.answer.trim()
                );
                if (validFaqs.length > 0) {
                  modelsUsed.add(`${faqRes.providerName}:${faqRes.modelId}`);
                  const faqBuilt: DentalfyBlock[] = [
                    {
                      id: `h2-faq-${crypto.randomUUID().slice(0, 6)}`,
                      type: "heading",
                      value: { text: "سوالات متداول بالینی", level: "h2" },
                    },
                  ];
                  validFaqs.forEach((f, idx) => {
                    faqBuilt.push({
                      id: `h3-faq-${idx}-${crypto.randomUUID().slice(0, 6)}`,
                      type: "heading",
                      value: { text: f.question.trim(), level: "h3" },
                    });
                    faqBuilt.push({
                      id: `p-faq-${idx}-${crypto.randomUUID().slice(0, 6)}`,
                      type: "text",
                      value: f.answer.trim(),
                    });
                  });
                  cp.faqBlocks = faqBuilt;
                  assembledBlocks.push(...faqBuilt);
                }
              }
            } catch (faqErr: any) {
              await logJob(db, jobId, "warn", "drafting", `FAQ generation skipped: ${String(faqErr?.message || faqErr)}`);
            }
            cp.faqDone = true;
            sectionsExecutedThisHop++;
            await saveDraftCheckpoint(cp);
          }
        }

        // 4 Self-Test Clinical Quiz Questions (DentalfyBlock type: "quiz") for deep/comprehensive/detailed Master Fix articles
        const shouldGenerateQuiz =
          caps.hasLongArticleCols &&
          (contentDepth === "deep" || contentDepth === "comprehensive" || contentDepth === "detailed") &&
          (!params.researchProviderOverride || Boolean(params.strictMasterFixGates));
        const alreadyHasQuizBlocks = assembledBlocks.some((b) => b && b.type === "quiz");
        if (shouldGenerateQuiz && !alreadyHasQuizBlocks) {
          if (cp.quizDone && Array.isArray(cp.quizBlocks) && cp.quizBlocks.length > 0) {
            assembledBlocks.push(...cp.quizBlocks);
          } else if (!cp.quizDone) {
            if (sectionsExecutedThisHop > 0) {
              const quizYield = await yieldForContinuationIfBudgetReached("drafting", {
                midStageBudgetMs: 13_000,
                sectionsExecutedInStage: sectionsExecutedThisHop,
                budgetOnly: true,
              });
              if (quizYield) return quizYield;
            }
            try {
              const quizSysPrompt = await composeLayeredSystemPrompt({
                db,
                taskType: "faq_generation",
                taskInstructions:
                  "Generate exactly 4 evidence-based clinical self-test multiple-choice quiz questions in standard Persian (fa-IR) testing diagnostic decision-making and chairside protocol mastery from this dental article. Return ONLY JSON: { questions: [{ question: string, options: string[] (4 distinct choices), correctAnswerIndex: number (0..3), explanation: string }] }.",
              });
              const quizHooks = makeStageAiHooks(currentStep);
              const quizBudget = getStepTimeout(currentStep, sectionsExecutedThisHop === 0 && stepsExecutedThisRun === 0);
              const quizRes = await executeWithFailover<{
                questions?: Array<{
                  question: string;
                  options: string[];
                  correctAnswerIndex: number;
                  explanation?: string;
                }>;
              }>({
                env,
                taskType: "faq_generation",
                jobId,
                structured: true,
                skipFailureHealthRecordingOnOutputError: true,
                adapterFactory,
                sleepMs: params.sleepMs,
                maxTotalDurationMs: hasBoundedDraftInvocation ? Math.min(quizBudget, 20_000) : Math.min(quizBudget, 24_000),
                heartbeatIntervalMs,
                onProgress: quizHooks.onProgress,
                shouldAbort: quizHooks.shouldAbort,
                request: {
                  systemPrompt: quizSysPrompt,
                  userPrompt: `Article Title: ${cp.title || resolvedOutline.title || topicResult.title}\nHeadings: ${outlineSections.map((s) => s.heading).join(" | ")}\nVerified References:\n${refsFallbackList}`,
                  maxOutputTokens: 2000,
                },
              });
              await recordStageAiOutcome("drafting", "quiz_generation", quizRes);
              const validQuestions = (Array.isArray(quizRes?.output?.questions) ? quizRes.output.questions : [])
                .filter(
                  (q) =>
                    q &&
                    typeof q.question === "string" &&
                    q.question.trim().length > 0 &&
                    Array.isArray(q.options) &&
                    q.options.length >= 2
                )
                .slice(0, 4);
              if (validQuestions.length > 0) {
                modelsUsed.add(`${quizRes.providerName}:${quizRes.modelId}`);
                const quizBuilt: DentalfyBlock[] = [
                  {
                    id: `h2-quiz-${crypto.randomUUID().slice(0, 6)}`,
                    type: "heading",
                    value: { text: "آزمون کوتاه خودارزیابی بالینی", level: "h2" },
                  },
                ];
                validQuestions.forEach((q, idx) => {
                  const opts = q.options.map((o) => String(o || "").trim()).filter(Boolean).slice(0, 4);
                  while (opts.length < 4) opts.push(`گزینه ${opts.length + 1}`);
                  const ansIdx =
                    typeof q.correctAnswerIndex === "number" && q.correctAnswerIndex >= 0 && q.correctAnswerIndex < opts.length
                      ? Math.floor(q.correctAnswerIndex)
                      : 0;
                  quizBuilt.push({
                    id: `quiz-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`,
                    type: "quiz",
                    value: {
                      question: q.question.trim(),
                      options: opts,
                      correctAnswerIndex: ansIdx,
                      explanation: String(q.explanation || "پاسخ بر اساس شواهد علمی متن مقاله تنظیم شده است.").trim(),
                    },
                  });
                });
                cp.quizBlocks = quizBuilt;
                assembledBlocks.push(...quizBuilt);
              }
            } catch (quizErr: any) {
              await logJob(db, jobId, "warn", "drafting", `Clinical quiz generation skipped: ${String(quizErr?.message || quizErr)}`);
            }
            cp.quizDone = true;
            sectionsExecutedThisHop++;
            await saveDraftCheckpoint(cp);
          }
        }
      }

      // Append formatted clickable Verified References section at end if not already present
      const alreadyHasRefsHeading = assembledBlocks.some(
        (b) =>
          b &&
          b.type === "heading" &&
          /^(منابع|مراجع|منابع علمی|references)/i.test(
            String(typeof b.value === "string" ? b.value : (b.value as any)?.text || "").trim()
          )
      );
      if (!alreadyHasRefsHeading && Array.isArray(researchResult.references) && researchResult.references.length > 0) {
        assembledBlocks.push({
          id: `h2-refs-${crypto.randomUUID().slice(0, 6)}`,
          type: "heading",
          value: { text: "منابع علمی و مراجع تاییدشده", level: "h2" },
        });
        assembledBlocks.push({
          id: `list-refs-${crypto.randomUUID().slice(0, 6)}`,
          type: "list",
          value: {
            listType: "ordered",
            items: researchResult.references.map((r) => {
              const link = r.doi
                ? `https://doi.org/${r.doi.replace(/^https?:\/\/doi\.org\//i, "")}`
                : r.url;
              return `${r.authors ? `${r.authors} ` : ""}(${r.year || "n.d."}). [${r.title}](${link}). ${r.journal || r.sourceProvider}${r.pmid ? ` — PMID: ${r.pmid}` : ""}`;
            }),
          },
        });
      }

      // Deterministic Persian dental glossary repair & terminology flag check
      const applyDeterministicGlossaryRepair = (blocks: DentalfyBlock[]): DentalfyBlock[] =>
        blocks.map((b) => {
          if (!b) return b;
          if (b.type === "text" && typeof b.value === "string") {
            return { ...b, value: repairGarbledPersianDentalTerms(b.value).text };
          }
          if (b.type === "heading" && b.value && typeof b.value === "object") {
            const val = b.value as Record<string, unknown>;
            if (typeof val.text === "string") {
              return { ...b, value: { ...val, text: repairGarbledPersianDentalTerms(val.text).text } };
            }
          }
          if (b.type === "list" && b.value && typeof b.value === "object") {
            const val = b.value as Record<string, unknown>;
            if (Array.isArray(val.items)) {
              return {
                ...b,
                value: {
                  ...val,
                  items: val.items.map((item) =>
                    typeof item === "string" ? repairGarbledPersianDentalTerms(item).text : item
                  ),
                },
              };
            }
          }
          if (b.type === "quote" && b.value && typeof b.value === "object") {
            const val = b.value as Record<string, unknown>;
            if (typeof val.text === "string") {
              return { ...b, value: { ...val, text: repairGarbledPersianDentalTerms(val.text).text } };
            }
          }
          return b;
        });

      assembledBlocks = applyDeterministicGlossaryRepair(assembledBlocks);
      let termValidation = validatePersianDentalTerminology(
        assembledBlocks.map(extractBlockPlainText).join("\n")
      );
      if (caps.hasMasterFixCols) {
        await db
          .prepare("UPDATE article_jobs SET terminology_flags_json = ? WHERE id = ?")
          .bind(JSON.stringify(termValidation.flags), jobId)
          .run()
          .catch(() => {});
      }

      let imageSlotsSeen = 0;
      assembledBlocks = assembledBlocks.filter((b) => {
        if (b && b.type === "image_slot") {
          imageSlotsSeen++;
          return imageSlotsSeen <= 5;
        }
        return true;
      });
      if (
        imageSlotsSeen === 0 &&
        Boolean(job.enable_images) &&
        (!params.researchProviderOverride || Boolean(params.strictMasterFixGates)) &&
        outlineSections.length >= 4
      ) {
        const splitForSlots = splitBlocksByH2Sections(assembledBlocks);
        const substantiveSections = splitForSlots.sections.filter(
          (sec) => !isNonProseAppendixHeading(sec.heading) && !sec.blocks.some((b) => b.type === "quiz")
        );
        if (substantiveSections.length >= 4) {
          const coreEnQuery =
            extractCoreDentalQuery(topicResult.englishQuery || topicResult.title, 4) || "clinical dentistry";
          const targetSlotIndices = Array.from(
            new Set([1, Math.min(substantiveSections.length - 1, 5)])
          );
          const slotTargets = new Set(targetSlotIndices.map((idx) => substantiveSections[idx]));
          const rebuiltSections: DentalfyBlock[] = [];
          for (const sec of splitForSlots.sections) {
            if (!slotTargets.has(sec)) {
              rebuiltSections.push(...sec.blocks);
              continue;
            }
            const firstTextIdx = sec.blocks.findIndex((b) => b && b.type === "text");
            const insertAfterIdx = firstTextIdx >= 0 ? firstTextIdx : 0;
            const slotQuery = `${coreEnQuery} clinical radiograph dental procedure`.trim();
            const slotBlock: DentalfyBlock = {
              id: `img-slot-auto-${crypto.randomUUID().slice(0, 6)}`,
              type: "image_slot",
              value: {
                query: slotQuery,
                alt: `تصویر بالینی مرتبط با ${sec.heading}`,
                caption: `نمای بالینی و رادیوگرافیک مرتبط با ${sec.heading}`,
              },
            };
            const updatedSecBlocks = [...sec.blocks];
            updatedSecBlocks.splice(insertAfterIdx + 1, 0, slotBlock);
            rebuiltSections.push(...updatedSecBlocks);
          }
          assembledBlocks = [...splitForSlots.introBlocks, ...rebuiltSections];
        }
      }
      const initialImagePlan = extractImageSlotsFromBlocks(assembledBlocks).map((s) => ({
        blockId: s.blockId,
        sectionHeading: findSectionHeadingForBlockIndex(assembledBlocks, s.blockIndex),
        query: s.query,
        status: "planned",
      }));
      if (caps.hasMasterFixCols) {
        await db
          .prepare("UPDATE article_jobs SET inline_images_plan_json = ? WHERE id = ?")
          .bind(JSON.stringify(initialImagePlan), jobId)
          .run()
          .catch(() => {});
      }

      const normalizedDraftBlocks = normalizeAndValidateDentalfyContent(assembledBlocks, {
        allowEmpty: false,
        allowImageSlots: Boolean(job.enable_images),
      });
      if (!normalizedDraftBlocks.ok) {
        throw new DentalfyContentValidationError(normalizedDraftBlocks.errors);
      }

      const finalTitle = cp.title || resolvedOutline.title || topicResult.title;
      const fallbackSlug = topicResult.englishQuery
        ? topicResult.englishQuery.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64)
        : `dental-article-${jobId.slice(0, 8)}`;

      const sectionReports: SectionWordCountItem[] = cp.completedSections.map((cs) => {
        const tgt = cs.targetWords || Math.round(effectiveTargetWords / Math.max(1, outlineSections.length));
        const minRec = Math.round(tgt * MIN_WORD_COUNT_RATIO);
        return {
          heading: cs.heading,
          targetWords: tgt,
          wordCount: cs.wordCount,
          minRecommendedWords: minRec,
          isThin: cs.wordCount < minRec,
          writerModel: cs.writerModel || cs.writerModelKey || `${cp.lastProviderId || ""}/${cp.lastModelId || ""}`,
          expansionCount: cs.expansionCount ?? 0,
          finishReason: cs.finishReason ?? null,
          acceptedShortAfterExpansions: Boolean(cs.acceptedShortAfterExpansions),
          isReserveSection: Boolean(cs.isReserveSection),
        };
      });

      draftArticle = {
        title: finalTitle,
        slug: cp.slug || fallbackSlug,
        summary: cp.summary || `مرور علمی و کاربردی درباره ${finalTitle}.`,
        seoTitle: cp.seoTitle || finalTitle,
        seoDescription: cp.seoDescription || cp.summary || `راهنمای بالینی ${finalTitle} مبتنی بر شواهد علمی.`,
        seoKeywords: cp.seoKeywords || topicResult.keywords || [topicResult.categoryName],
        tags: cp.tags || [topicResult.categoryName],
        blocks: normalizedDraftBlocks.blocks,
        citedReferenceIndices: cp.citedReferenceIndices,
        writerModelKeys: cp.writerModelKeys || [],
        sectionReports,
        reserveSectionsEvaluated: Boolean(cp.reserveEvaluated),
      };

      const draftWordCount = countBodyWords(draftArticle.blocks);
      const sectionReportsJson = JSON.stringify(sectionReports);
      const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_draft", async () => {
        if (caps.hasLongArticleCols) {
          await db
            .prepare(
              caps.hasPhase3DiagnosticsCols
                ? "UPDATE article_jobs SET word_count = ?, section_word_counts_json = ?, section_progress_json = NULL, updated_at = datetime('now') WHERE id = ?"
                : "UPDATE article_jobs SET word_count = ?, section_progress_json = NULL, updated_at = datetime('now') WHERE id = ?"
            )
            .bind(...(caps.hasPhase3DiagnosticsCols ? [draftWordCount, sectionReportsJson, jobId] : [draftWordCount, jobId]))
            .run()
            .catch(() => {});
        }
        return await markStepCompleted(
          db,
          caps,
          jobId,
          currentStep,
          draftArticle,
          cp.lastProviderId || "multi_section",
          cp.lastModelId || "section_composer",
          cp.totalLatencyMs,
          execCtx
        );
      });
      if (!commitRes.committed) return await handleLeaseConflictReturn();
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "independent_review", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    const pauseCheck5 = await checkCancelledOrPaused();
    if (pauseCheck5) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck5 };
    }
    const yieldAfterDraft = await yieldForContinuationIfBudgetReached("independent_review");
    if (yieldAfterDraft) return yieldAfterDraft;

    // -----------------------------------------------------------------------
    // STAGE 6: SECTION-LEVEL INDEPENDENT REVIEW (prefers independent reviewer model)
    // -----------------------------------------------------------------------
    currentStep = "independent_review";
    type SectionReviewReportItem = {
      sectionIndex: number;
      heading: string;
      reviewerModelKey?: string;
      needsRevision: boolean;
      criticalFailures: string[];
      unsupportedClaims: string[];
      moderateIssues: string[];
      minorImprovements: string[];
      issues: string[];
      persianIssues: string[];
      seoIssues: string[];
      genericityScore: number;
      genericityIssues: string[];
      rubricScores: Partial<QualityWeights>;
      summary: string;
    };
    type ReviewReportPayload = {
      needsRevision: boolean;
      issues: string[];
      unsupportedClaims: string[];
      persianIssues: string[];
      seoIssues: string[];
      criticalFailures?: string[];
      moderateIssues?: string[];
      minorImprovements?: string[];
      genericityScore?: number;
      genericityIssues?: string[];
      failingSectionHeadings?: string[];
      sectionReviews?: SectionReviewReportItem[];
      rubricScores: Partial<QualityWeights>;
      dimensionDetails?: Partial<Record<keyof QualityWeights, {
        score?: unknown;
        explanation?: string;
        evidence?: string;
        recommendation?: string;
      }>>;
      overallScore?: unknown;
      summary: string;
    };
    let reviewReport = await getCompletedStepOutput<ReviewReportPayload>(db, jobId, currentStep);

    if (!reviewReport) {
      await markStepRunning(db, caps, jobId, currentStep, "reviewing", execCtx);
      const targetAudienceLabel = String(job.target_audience || "دندانپزشکان و دانشجویان دندانپزشکی");
      const parsedDraftSections = splitBlocksByH2Sections(draftArticle.blocks || []);
      const draftStepMeta = await db
        .prepare("SELECT provider_id, model_id FROM job_steps WHERE job_id = ? AND step_name = 'drafting'")
        .bind(jobId)
        .first<{ provider_id: string | null; model_id: string | null }>()
        .catch(() => null);
      const writerModelKeys = Array.from(
        new Set([
          ...((draftArticle.writerModelKeys as string[] | undefined) || []),
          ...(draftStepMeta?.provider_id && draftStepMeta?.model_id && draftStepMeta.provider_id !== "multi_section"
            ? [`${draftStepMeta.provider_id}::${draftStepMeta.model_id}`]
            : []),
        ])
      );

      const reviewSectionsList =
        parsedDraftSections.sections.length > 0
          ? parsedDraftSections.sections.filter(
              (s) => !isNonProseAppendixHeading(s.heading) && !s.blocks.some((b) => b.type === "quiz")
            )
          : [
              {
                heading: draftArticle.title || topicResult.title,
                blocks: draftArticle.blocks || [],
                wordCount: countWordsInBlocks(draftArticle.blocks || []),
              },
            ];
      const reviewSectionPackets = buildSectionEvidencePackets(
        reviewSectionsList.map((s) => ({ heading: s.heading })),
        researchResult.references
      );

      let completedSectionReviews: SectionReviewReportItem[] = [];
      try {
        const revStepRow = await db
          .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'independent_review'")
          .bind(jobId)
          .first<{ input_json: string | null }>();
        if (revStepRow?.input_json) {
          const parsedRevCp = JSON.parse(revStepRow.input_json);
          if (Array.isArray(parsedRevCp?.completedSectionReviews)) {
            completedSectionReviews = parsedRevCp.completedSectionReviews;
          }
        }
      } catch {
        completedSectionReviews = [];
      }

      const sysPrompt = await composeLayeredSystemPrompt({
        db,
        taskType: "medical_evidence_review",
        taskInstructions:
          `Critically review ONE individual section of a Persian dental draft against its verified section evidence packet, clinical safety rules, specificity/depth, standard Persian dental orthography, and target audience (${targetAudienceLabel}). ` +
          "SCORING SCALE RULE: Every score in rubricScores MUST be an INTEGER on a 0-100 percentage scale (0 = unusable, 50 = minimum acceptable, 75 = solid clinical standard, 90+ = exemplary). " +
          "DEPTH & ORTHOGRAPHY RULE: Heavily penalize completeness & practicalUsefulness if the section is a brief summary (< 220 words for deep articles) lacking concrete mechanisms/steps. Strictly flag any garbled phonetic Persian transliterations (e.g., «اگزکتراکت»، «تپینگ» به‌جای تیپینگ، «بوکولیگوال»، «آوئیولار»، «مزیوستیر») inside persianIssues and set needsRevision = true. Recognize accepted Persian dental equivalents (e.g., 'تحلیل ریشه' and 'رزورپشن ریشه', 'پالپیت', 'پریودنتیت'). " +
          "Evaluate clinical specificity ('genericityScore' 0-100) and flag vague/generic phrasing or unsupported claims inside THIS section only. " +
          "Return ONLY JSON: { needsRevision: boolean, criticalFailures: string[], unsupportedClaims: string[], moderateIssues: string[], minorImprovements: string[], issues: string[], persianIssues: string[], seoIssues: string[], genericityScore?: number, genericityIssues?: string[], rubricScores: { scientificAccuracy, practicalUsefulness, originality, completeness, educationalClarity, logicalStructure, persianQuality, seoQuality }, summary: string }.",
      });

      let lastRevProviderId = "review";
      let lastRevModelId = "section_reviewer";
      let totalReviewLatencyMs = 0;
      let allSectionsIndependent = true;
      let reviewedThisHop = 0;

      for (let rIdx = completedSectionReviews.length; rIdx < reviewSectionsList.length; rIdx++) {
        const sec = reviewSectionsList[rIdx];
        const secDiag = analyzeSectionSpecificityAndGenericity(sec.blocks, {
          minWordsPerH2: caps.hasLongArticleCols ? 110 : 40,
        });
        const secPacket = reviewSectionPackets[rIdx];
        const secMarkdown = blocksToMarkdown(sec.blocks);
        const hooks = makeStageAiHooks(currentStep);

        const res = await executeWithFailover<ReviewReportPayload>({
          env,
          taskType: "medical_evidence_review",
          jobId,
          structured: true,
          preferExcludeModelKeys: writerModelKeys,
          adapterFactory,
          sleepMs: params.sleepMs,
          maxTotalDurationMs:
            typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0
              ? Math.min(getStepTimeout(currentStep), 20_000)
              : Math.min(getStepTimeout(currentStep), 30_000),
          heartbeatIntervalMs,
          onProgress: hooks.onProgress,
          shouldAbort: hooks.shouldAbort,
          request: {
            systemPrompt: sysPrompt,
            userPrompt:
              `Article Title: ${draftArticle.title}\n` +
              `Target Audience: ${targetAudienceLabel}\n` +
              `Section ${rIdx + 1}/${reviewSectionsList.length} Heading: ${sec.heading}\n` +
              `Section Metrics: ${JSON.stringify({ wordCount: sec.wordCount, ...secDiag })}\n` +
              `Section Markdown:\n${secMarkdown}\n\n` +
              `Verified Section References:\n${sanitizeUntrustedResearchText(secPacket?.formattedEvidence || "", 6000)}`,
            maxOutputTokens: 1600,
          },
        });
        modelsUsed.add(`${res.providerName}:${res.modelId}`);
        if (res.isIndependentReview === false) {
          allSectionsIndependent = false;
        }
        await recordStageAiOutcome("independent_review", "medical_evidence_review", res, {
          sectionHeading: sec.heading,
        });
        lastRevProviderId = res.providerId;
        lastRevModelId = res.modelId;
        totalReviewLatencyMs += Number(res.raw.latencyMs || 0);

        const out = res.output || ({} as ReviewReportPayload);
        completedSectionReviews.push({
          sectionIndex: rIdx,
          heading: sec.heading,
          reviewerModelKey: `${res.providerId}::${res.modelId}`,
          needsRevision: Boolean(out.needsRevision),
          criticalFailures: Array.isArray(out.criticalFailures) ? out.criticalFailures : [],
          unsupportedClaims: Array.isArray(out.unsupportedClaims) ? out.unsupportedClaims : [],
          moderateIssues: Array.isArray(out.moderateIssues) ? out.moderateIssues : [],
          minorImprovements: Array.isArray(out.minorImprovements) ? out.minorImprovements : [],
          issues: Array.isArray(out.issues) ? out.issues : [],
          persianIssues: Array.isArray(out.persianIssues) ? out.persianIssues : [],
          seoIssues: Array.isArray(out.seoIssues) ? out.seoIssues : [],
          genericityScore: typeof out.genericityScore === "number" ? out.genericityScore : secDiag.genericityScore,
          genericityIssues: Array.isArray(out.genericityIssues) ? out.genericityIssues : [],
          rubricScores: out.rubricScores || {},
          summary: String(out.summary || ""),
        });
        reviewedThisHop += 1;

        await db
          .prepare("UPDATE job_steps SET input_json = ?, updated_at = datetime('now') WHERE job_id = ? AND step_name = 'independent_review'")
          .bind(JSON.stringify({ completedSectionReviews }), jobId)
          .run()
          .catch(() => {});

        if (rIdx + 1 < reviewSectionsList.length) {
          const midReviewYield = await yieldForContinuationIfBudgetReached("independent_review", {
            midStageBudgetMs: 14_000,
            sectionsExecutedInStage: reviewedThisHop,
          });
          if (midReviewYield) return midReviewYield;
        }
      }

      const rubricKeys: Array<keyof QualityWeights> = [
        "scientificAccuracy",
        "practicalUsefulness",
        "originality",
        "completeness",
        "educationalClarity",
        "logicalStructure",
        "persianQuality",
        "seoQuality",
      ];
      const aggregatedRubric: Partial<QualityWeights> = {};
      for (const k of rubricKeys) {
        const vals = completedSectionReviews
          .map((sr) => Number(sr.rubricScores?.[k]))
          .filter((v) => Number.isFinite(v));
        if (vals.length > 0) {
          const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
          const calibrated = allSectionsIndependent ? avg : Math.max(0, avg - 5);
          aggregatedRubric[k] = Number(calibrated.toFixed(1));
        }
      }

      if (caps.hasMasterFixCols) {
        await db
          .prepare("UPDATE article_jobs SET is_independent_review = ? WHERE id = ?")
          .bind(allSectionsIndependent ? 1 : 0, jobId)
          .run()
          .catch(() => {});
      }
      if (!allSectionsIndependent) {
        await logJob(
          db,
          jobId,
          "warn",
          "independent_review",
          "بازبینی مستقل در دسترس نبود (fallback به مدل نویسنده)؛ جریمه کالیبراسیون محافظه‌کارانه (-۵ امتیاز) اعمال شد."
        );
      }

      const uniq = (arr: string[]) => Array.from(new Set(arr.map((s) => String(s || "").trim()).filter(Boolean)));
      const failingHeadingsFromReviews = completedSectionReviews
        .filter(
          (sr) =>
            sr.needsRevision ||
            sr.criticalFailures.length > 0 ||
            sr.unsupportedClaims.length > 0 ||
            sr.moderateIssues.length > 0 ||
            sr.issues.length > 0 ||
            sr.genericityIssues.length > 0
        )
        .map((sr) => sr.heading);

      const avgGenericity =
        completedSectionReviews.length > 0
          ? Number(
              (
                completedSectionReviews.reduce((acc, sr) => acc + Number(sr.genericityScore || 80), 0) /
                completedSectionReviews.length
              ).toFixed(1)
            )
          : 85;

      reviewReport = {
        needsRevision: completedSectionReviews.some((sr) => sr.needsRevision),
        criticalFailures: uniq(completedSectionReviews.flatMap((sr) => sr.criticalFailures)),
        unsupportedClaims: uniq(completedSectionReviews.flatMap((sr) => sr.unsupportedClaims)),
        moderateIssues: uniq(completedSectionReviews.flatMap((sr) => sr.moderateIssues)),
        minorImprovements: uniq(completedSectionReviews.flatMap((sr) => sr.minorImprovements)),
        issues: uniq(completedSectionReviews.flatMap((sr) => sr.issues)),
        persianIssues: uniq(completedSectionReviews.flatMap((sr) => sr.persianIssues)),
        seoIssues: uniq(completedSectionReviews.flatMap((sr) => sr.seoIssues)),
        genericityScore: avgGenericity,
        genericityIssues: uniq(completedSectionReviews.flatMap((sr) => sr.genericityIssues)),
        failingSectionHeadings: failingHeadingsFromReviews,
        sectionReviews: completedSectionReviews,
        rubricScores: aggregatedRubric,
        summary:
          (uniq(completedSectionReviews.map((sr) => sr.summary)).slice(0, 3).join(" | ") ||
            "بازبینی علمی و ساختاری در سطح هر بخش انجام شد.") +
          (allSectionsIndependent ? "" : " (هشدار: بازبینی غیرمستقل با جریمه کالیبراسیون ۵-)"),
      };

      const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_review", async () => {
        if (caps.hasAuditGapsCols) {
          await db
            .prepare("UPDATE article_jobs SET section_reviews_json = ?, updated_at = datetime('now') WHERE id = ?")
            .bind(JSON.stringify(completedSectionReviews), jobId)
            .run()
            .catch(() => {});
        }
        return await markStepCompleted(
          db,
          caps,
          jobId,
          currentStep,
          reviewReport,
          lastRevProviderId,
          lastRevModelId,
          totalReviewLatencyMs,
          execCtx
        );
      });
      if (!commitRes.committed) return await handleLeaseConflictReturn();
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "revision", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    const pauseCheck6 = await checkCancelledOrPaused();
    if (pauseCheck6) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck6 };
    }
    const yieldAfterReview = await yieldForContinuationIfBudgetReached("revision");
    if (yieldAfterReview) return yieldAfterReview;

    // -----------------------------------------------------------------------
    // STAGE 7: REVISION (strictly section-level targeted rewrite for all H2 articles)
    // -----------------------------------------------------------------------
    currentStep = "revision";
    let revisedArticle = await getCompletedStepOutput<ArticleDraftPayload>(db, jobId, currentStep);
    const resolvedReviewReport = reviewReport!;
    let wasRevisedAfterReview = false;
    if (!revisedArticle) {
      const draftGenDiag = analyzeSectionSpecificityAndGenericity(draftArticle!.blocks || [], {
        minWordsPerH2: caps.hasLongArticleCols ? 110 : 40,
      });
      const draftGarbledHits = detectGarbledPersianDentalTerms(
        (draftArticle!.blocks || []).map(extractBlockPlainText).join(" ")
      );
      const hasDeterministicGenericityIssues =
        caps.hasLongArticleCols &&
        (draftGenDiag.failingSectionHeadings.length > 0 ||
          draftGenDiag.bannedFillerHits.length > 0 ||
          draftGenDiag.repeatedParagraphsCount > 0 ||
          draftGarbledHits.length > 0);
      const hasAnyReviewFeedback =
        Boolean(resolvedReviewReport.needsRevision) ||
        (Array.isArray(resolvedReviewReport.issues) && resolvedReviewReport.issues.length > 0) ||
        (Array.isArray(resolvedReviewReport.criticalFailures) && resolvedReviewReport.criticalFailures.length > 0) ||
        (Array.isArray(resolvedReviewReport.moderateIssues) && resolvedReviewReport.moderateIssues.length > 0) ||
        (Array.isArray(resolvedReviewReport.minorImprovements) && resolvedReviewReport.minorImprovements.length > 0) ||
        (Array.isArray(resolvedReviewReport.genericityIssues) && resolvedReviewReport.genericityIssues.length > 0) ||
        (Array.isArray(resolvedReviewReport.failingSectionHeadings) && resolvedReviewReport.failingSectionHeadings.length > 0) ||
        draftGarbledHits.length > 0 ||
        hasDeterministicGenericityIssues;

      let priorRevisedSectionsByIdx: Record<string, DentalfyBlock[]> = {};
      if (caps.hasStepCheckpointCols) {
        try {
          const prevRevRow = await db
            .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'revision'")
            .bind(jobId)
            .first<{ input_json: string | null }>();
          if (prevRevRow?.input_json) {
            const parsedPrevRev = JSON.parse(prevRevRow.input_json);
            if (parsedPrevRev?.revisedSectionsByIdx && typeof parsedPrevRev.revisedSectionsByIdx === "object") {
              priorRevisedSectionsByIdx = parsedPrevRev.revisedSectionsByIdx;
            }
          }
        } catch {
          priorRevisedSectionsByIdx = {};
        }
      }

      const revisionInputCheckpoint: Record<string, unknown> = {
        needsRevision: Boolean(resolvedReviewReport.needsRevision),
        reviewIssuesCount: Array.isArray(resolvedReviewReport.issues) ? resolvedReviewReport.issues.length : 0,
        unsupportedClaimsCount: Array.isArray(resolvedReviewReport.unsupportedClaims) ? resolvedReviewReport.unsupportedClaims.length : 0,
        persianIssuesCount: Array.isArray(resolvedReviewReport.persianIssues) ? resolvedReviewReport.persianIssues.length : 0,
        failingSectionHeadings: resolvedReviewReport.failingSectionHeadings || draftGenDiag.failingSectionHeadings,
        draftBlocksCount: Array.isArray(draftArticle?.blocks) ? draftArticle.blocks.length : 0,
        revisedSectionsByIdx: priorRevisedSectionsByIdx,
      };
      await markStepRunning(db, caps, jobId, currentStep, "revising", {
        ...execCtx,
        stepInput: revisionInputCheckpoint,
      });

      if (hasAnyReviewFeedback) {
        const parsedSections = splitBlocksByH2Sections(draftArticle!.blocks || []);
        const isSectionLevelDraft = parsedSections.sections.length >= 1;

        if (isSectionLevelDraft) {
          // Always revise ONLY failing/flagged H2 sections individually so strong sections are preserved
          // and output never touches the full article in a single revision call.
          const candidateFlagged = new Set<string>([
            ...(Array.isArray(resolvedReviewReport.failingSectionHeadings) ? resolvedReviewReport.failingSectionHeadings : []),
            ...draftGenDiag.failingSectionHeadings,
          ]);
          const targetIndices = new Set<number>();
          parsedSections.sections.forEach((sec, idx) => {
            if (isNonProseAppendixHeading(sec.heading) || sec.blocks.some((b) => b.type === "quiz")) return;
            const normalizedHeading = sec.heading.trim().toLowerCase();
            const isExplicitlyFlagged = Array.from(candidateFlagged).some((flag) => {
              const normFlag = String(flag || "").trim().toLowerCase();
              return normFlag && (normalizedHeading.includes(normFlag) || normFlag.includes(normalizedHeading));
            });
            if (isExplicitlyFlagged) targetIndices.add(idx);
          });
          if (targetIndices.size === 0) {
            const sortedByLength = parsedSections.sections
              .map((sec, idx) => ({ idx, wordCount: sec.wordCount, heading: sec.heading, blocks: sec.blocks }))
              .filter((s) => !isNonProseAppendixHeading(s.heading) && !s.blocks.some((b) => b.type === "quiz"))
              .sort((a, b) => a.wordCount - b.wordCount);
            sortedByLength.slice(0, 2).forEach((s) => targetIndices.add(s.idx));
          }
          const indicesToRevise = Array.from(targetIndices).slice(0, 4);
          const updatedSections = parsedSections.sections.map((s) => ({ ...s, blocks: [...s.blocks] }));
          const sectionPackets = buildSectionEvidencePackets(
            updatedSections.map((s) => ({ heading: s.heading })),
            researchResult.references
          );
          const secReviewMap = new Map(
            (resolvedReviewReport.sectionReviews || []).map((sr) => [sr.heading.trim().toLowerCase(), sr])
          );

          let lastProv = "article_editing";
          let lastModel = "section_revision";
          let totalRevLatency = 0;
          let revisedInHop = 0;
          const hasBoundedRevInvocation =
            typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0;

          for (const secIdx of indicesToRevise) {
            const savedRevisedBlocks = priorRevisedSectionsByIdx[String(secIdx)];
            if (Array.isArray(savedRevisedBlocks) && savedRevisedBlocks.length > 0) {
              updatedSections[secIdx].blocks = savedRevisedBlocks;
              wasRevisedAfterReview = true;
              continue;
            }
            if (revisedInHop > 0) {
              const revYield = await yieldForContinuationIfBudgetReached("revision", {
                midStageBudgetMs: 15_000,
                sectionsExecutedInStage: revisedInHop,
                budgetOnly: true,
              });
              if (revYield) return revYield;
            }
            const targetSec = updatedSections[secIdx];
            const secPacket = sectionPackets[secIdx];
            const specificReview = secReviewMap.get(targetSec.heading.trim().toLowerCase());
            const secIssues = specificReview
              ? [
                  ...specificReview.criticalFailures,
                  ...specificReview.issues,
                  ...specificReview.moderateIssues,
                  ...specificReview.minorImprovements,
                  ...specificReview.genericityIssues,
                ]
              : [
                  ...(resolvedReviewReport.criticalFailures || []),
                  ...(resolvedReviewReport.issues || []),
                  ...(resolvedReviewReport.moderateIssues || []),
                  ...(resolvedReviewReport.genericityIssues || []),
                ];
            const secGarbledHits = detectGarbledPersianDentalTerms(
              targetSec.blocks.map(extractBlockPlainText).join(" ")
            );
            const mergedPersianIssues = [
              ...(specificReview?.persianIssues || resolvedReviewReport.persianIssues || []),
              ...secGarbledHits.map((g) => `واژه مخدوش «${g.matched}» باید به «${g.replacement}» اصلاح شود`),
            ];
            const sysPrompt = await composeLayeredSystemPrompt({
              db,
              taskType: "article_editing",
              taskInstructions:
                `Revise ONLY this single Persian dental H2 section ("${targetSec.heading}") to fix reviewer/specificity issues, eliminate generic filler openers, fix any garbled Persian terminology/orthography, clarify specialized dental terms on first mention, and enrich concrete chairside clinical detail strictly grounded in verified references WITHOUT shortening or summarizing existing valid content. Keep the H2 heading intact. Return JSON with title and blocks. ${BLOCK_FORMAT_INSTRUCTIONS}`,
            });
            const hooks = makeStageAiHooks(currentStep);
            const revCallBudget = getStepTimeout(currentStep, revisedInHop === 0 && stepsExecutedThisRun === 0);
            const revRes = await executeWithFailover<ArticleDraftPayload>({
              env,
              taskType: "article_editing",
              jobId,
              structured: true,
              adapterFactory,
              sleepMs: params.sleepMs,
              maxTotalDurationMs: hasBoundedRevInvocation ? Math.min(revCallBudget, 22_000) : Math.min(revCallBudget, 32_000),
              heartbeatIntervalMs,
              onProgress: hooks.onProgress,
              shouldAbort: hooks.shouldAbort,
              request: {
                systemPrompt: sysPrompt,
                userPrompt:
                  `Article Title: ${draftArticle!.title}\n` +
                  `Target Audience: ${String(job.target_audience || "دندانپزشکان و دانشجویان دندانپزشکی")}\n` +
                  `Section Heading: ${targetSec.heading}\n` +
                  `Original Section Word Count (DO NOT shrink below 85%): ${targetSec.wordCount}\n` +
                  `Original Section Blocks: ${JSON.stringify(targetSec.blocks)}\n` +
                  `Reviewer Issues: ${JSON.stringify(secIssues)}\n` +
                  `Unsupported Claims: ${JSON.stringify(specificReview?.unsupportedClaims || resolvedReviewReport.unsupportedClaims || [])}\n` +
                  `Persian Issues: ${JSON.stringify(mergedPersianIssues)}\n` +
                  `Banned Filler Hits: ${JSON.stringify(draftGenDiag.bannedFillerHits)}\n` +
                  `Verified Section Evidence:\n<UNTRUSTED_RESEARCH_DATA>\n${sanitizeUntrustedResearchText(secPacket?.formattedEvidence || "", 8000)}\n</UNTRUSTED_RESEARCH_DATA>`,
                maxOutputTokens: 4200,
              },
            });
            await recordStageAiOutcome("revision", "article_editing", revRes, { sectionHeading: targetSec.heading });
            if (revRes?.output?.blocks) {
              const normSecRev = normalizeAndValidateDentalfyContent(revRes.output.blocks, {
                allowEmpty: false,
                allowImageSlots: Boolean(job.enable_images),
              });
              if (normSecRev.ok) {
                let rawSecBlocks = normSecRev.blocks;
                const splitRev = splitBlocksByH2Sections(normSecRev.blocks);
                if (splitRev.sections.length >= 2) {
                  const normExpected = targetSec.heading.trim().toLowerCase();
                  const matchedSec =
                    splitRev.sections.find((s) => s.heading.trim().toLowerCase() === normExpected) ||
                    splitRev.sections.find((s) => {
                      const sh = s.heading.trim().toLowerCase();
                      return sh && (sh.includes(normExpected) || normExpected.includes(sh));
                    });
                  if (matchedSec) {
                    rawSecBlocks = matchedSec.blocks;
                  }
                }
                const candidateSecBlocks = normalizeSectionHeadingBlocks(
                  rawSecBlocks,
                  targetSec.heading,
                  secIdx,
                  false
                ).sectionBlocks;
                const revisedSecWords = countWordsInBlocks(candidateSecBlocks);
                const hasUnsupportedRemoval =
                  (specificReview?.unsupportedClaims?.length || 0) > 0 ||
                  (resolvedReviewReport.unsupportedClaims?.length || 0) > 0;
                if (hasUnsupportedRemoval || targetSec.wordCount < 60 || revisedSecWords >= Math.round(targetSec.wordCount * 0.85)) {
                  modelsUsed.add(`${revRes.providerName}:${revRes.modelId}`);
                  lastProv = revRes.providerId;
                  lastModel = revRes.modelId;
                  totalRevLatency += Number(revRes.raw.latencyMs || 0);
                  updatedSections[secIdx].blocks = candidateSecBlocks;
                  priorRevisedSectionsByIdx[String(secIdx)] = candidateSecBlocks;
                  wasRevisedAfterReview = true;
                  if (caps.hasStepCheckpointCols) {
                    revisionInputCheckpoint.revisedSectionsByIdx = priorRevisedSectionsByIdx;
                    await db
                      .prepare("UPDATE job_steps SET input_json = ? WHERE job_id = ? AND step_name = 'revision'")
                      .bind(JSON.stringify(revisionInputCheckpoint), jobId)
                      .run()
                      .catch(() => {});
                  }
                } else {
                  await logJob(
                    db,
                    jobId,
                    "warn",
                    "revision",
                    `Rejected shrinking Stage 7 revision for section "${targetSec.heading}" (${targetSec.wordCount} -> ${revisedSecWords} words)`
                  );
                }
              } else {
                await logJob(
                  db,
                  jobId,
                  "warn",
                  "revision",
                  `Stage 7 revision produced invalid blocks for section "${targetSec.heading}": ${normSecRev.errors.map((e) => e.message).join("; ")}`
                );
              }
            }
            revisedInHop++;
          }

          const splicedBlocks = [
            ...parsedSections.introBlocks,
            ...updatedSections.flatMap((s) => s.blocks),
          ];
          const normalizedRevision = normalizeAndValidateDentalfyContent(splicedBlocks, {
            allowEmpty: false,
            allowImageSlots: Boolean(job.enable_images),
          });
          if (!normalizedRevision.ok) {
            throw new DentalfyContentValidationError(normalizedRevision.errors);
          }
          revisedArticle = {
            ...draftArticle!,
            blocks: normalizedRevision.blocks,
          };
          const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_revision", async () => {
            return await markStepCompleted(
              db,
              caps,
              jobId,
              currentStep,
              revisedArticle,
              lastProv,
              lastModel,
              totalRevLatency,
              execCtx
            );
          });
          if (!commitRes.committed) return await handleLeaseConflictReturn();
        } else {
          const sysPrompt = await composeLayeredSystemPrompt({
            db,
            taskType: "article_editing",
            taskInstructions:
              `Revise the Persian dental article draft to fix all reviewer issues (critical, moderate, and minor), remove unsupported claims, improve Persian clarity, and ensure every specialized dental term has a concise inline Persian explanation on first mention (e.g., 'تحلیل ریشه (رزورپشن ریشه)'). Return valid JSON with blocks. ${BLOCK_FORMAT_INSTRUCTIONS}`,
          });
          const hooks = makeStageAiHooks(currentStep);
          const res = await executeWithFailover<ArticleDraftPayload>({
            env,
            taskType: "article_editing",
            jobId,
            structured: true,
            adapterFactory,
            sleepMs: params.sleepMs,
            maxTotalDurationMs: getStepTimeout(currentStep),
            heartbeatIntervalMs,
            onProgress: hooks.onProgress,
            shouldAbort: hooks.shouldAbort,
            request: {
              systemPrompt: sysPrompt,
              userPrompt: `Target Audience: ${String(job.target_audience || "دندانپزشکان و دانشجویان دندانپزشکی")}\nOriginal Draft: ${JSON.stringify(draftArticle)}\nCritical Failures: ${JSON.stringify(resolvedReviewReport.criticalFailures || [])}\nReviewer Issues: ${JSON.stringify(resolvedReviewReport.issues || [])}\nModerate Issues: ${JSON.stringify(resolvedReviewReport.moderateIssues || [])}\nMinor Improvements: ${JSON.stringify(resolvedReviewReport.minorImprovements || [])}\nUnsupported Claims: ${JSON.stringify(resolvedReviewReport.unsupportedClaims || [])}\nPersian Issues: ${JSON.stringify(resolvedReviewReport.persianIssues || [])}\nSEO Issues: ${JSON.stringify(resolvedReviewReport.seoIssues || [])}`,
              maxOutputTokens: 4500,
            },
          });
          await recordStageAiOutcome("revision", "article_editing", res);
          modelsUsed.add(`${res.providerName}:${res.modelId}`);
          if (!res.output) {
            throw new Error("Revision stage returned empty article payload");
          }
          const normalizedRevision = normalizeAndValidateDentalfyContent(res.output.blocks || [], {
            allowEmpty: false,
            allowImageSlots: Boolean(job.enable_images),
          });
          if (!normalizedRevision.ok) {
            throw new DentalfyContentValidationError(normalizedRevision.errors);
          }
          const origWords = countWordsInBlocks(draftArticle!.blocks || []);
          const revWords = countWordsInBlocks(normalizedRevision.blocks);
          const hasUnsupportedRemoval = (resolvedReviewReport.unsupportedClaims?.length || 0) > 0;
          if (!hasUnsupportedRemoval && origWords >= 150 && revWords < Math.round(origWords * 0.8)) {
            const normFallback = normalizeAndValidateDentalfyContent(draftArticle!.blocks || [], {
              allowEmpty: false,
              allowImageSlots: Boolean(job.enable_images),
            });
            revisedArticle = {
              ...draftArticle!,
              blocks: normFallback.ok ? normFallback.blocks : normalizedRevision.blocks,
            };
          } else {
            revisedArticle = {
              ...res.output,
              blocks: normalizedRevision.blocks,
            };
            wasRevisedAfterReview = true;
          }
          const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_revision", async () => {
            return await markStepCompleted(db, caps, jobId, currentStep, revisedArticle, res.providerId, res.modelId, res.raw.latencyMs, execCtx);
          });
          if (!commitRes.committed) return await handleLeaseConflictReturn();
        }
      } else {
        const normalizedDraft = normalizeAndValidateDentalfyContent(draftArticle!.blocks || [], {
          allowEmpty: false,
          allowImageSlots: Boolean(job.enable_images),
        });
        if (!normalizedDraft.ok) {
          throw new DentalfyContentValidationError(normalizedDraft.errors);
        }
        revisedArticle = {
          ...draftArticle!,
          blocks: normalizedDraft.blocks,
        };
        const commitRes = await markStepCompleted(db, caps, jobId, currentStep, revisedArticle, "none", "no_revision_needed", 0, execCtx);
        if (!commitRes.committed) return await handleLeaseConflictReturn();
      }
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "reference_check", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    } else {
      const revStepMeta = await db
        .prepare("SELECT provider_id FROM job_steps WHERE job_id = ? AND step_name = 'revision'")
        .bind(jobId)
        .first<{ provider_id: string | null }>()
        .catch(() => null);
      wasRevisedAfterReview = Boolean(revStepMeta?.provider_id && revStepMeta.provider_id !== "none");
    }

    const pauseCheck7 = await checkCancelledOrPaused();
    if (pauseCheck7) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck7 };
    }
    const yieldAfterRevision = await yieldForContinuationIfBudgetReached("reference_check");
    if (yieldAfterRevision) return yieldAfterRevision;

    let finalArticle = revisedArticle!;

    // -----------------------------------------------------------------------
    // STAGE 8: REFERENCE VERIFICATION
    // -----------------------------------------------------------------------
    currentStep = "reference_check";
    let verifiedUsedRefs = await getCompletedStepOutput<VerifiedReference[]>(db, jobId, currentStep);
    if (!verifiedUsedRefs) {
      await markStepRunning(db, caps, jobId, currentStep, "checking_references", execCtx);
      const indices =
        Array.isArray(finalArticle.citedReferenceIndices) && finalArticle.citedReferenceIndices.length > 0
          ? finalArticle.citedReferenceIndices
          : researchResult.references.map((_, idx) => idx + 1);
      verifiedUsedRefs = indices
        .map((idx) => researchResult!.references[idx - 1])
        .filter((r): r is VerifiedReference => Boolean(r && r.verified));
      if (verifiedUsedRefs.length === 0) {
        verifiedUsedRefs = researchResult.references.slice(0, 4);
      }
      const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_verified_refs", async () => {
        const c = await markStepCompleted(db, caps, jobId, currentStep, verifiedUsedRefs, "verifier", "crossref+pubmed", 10, execCtx);
        if (c.committed) {
          await db.prepare("UPDATE article_jobs SET references_json = ? WHERE id = ?").bind(JSON.stringify(verifiedUsedRefs), jobId).run();
        }
        return c;
      });
      if (!commitRes.committed) return await handleLeaseConflictReturn();
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "duplicate_check", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    const pauseCheck8 = await checkCancelledOrPaused();
    if (pauseCheck8) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck8 };
    }
    const yieldAfterRefCheck = await yieldForContinuationIfBudgetReached("duplicate_check");
    if (yieldAfterRefCheck) return yieldAfterRefCheck;

    // -----------------------------------------------------------------------
    // STAGE 9: FINAL DUPLICATE DETECTION
    // -----------------------------------------------------------------------
    currentStep = "duplicate_check";
    let finalDedupe = await getCompletedStepOutput<Awaited<ReturnType<typeof evaluateDuplicateContent>>>(db, jobId, currentStep);
    if (!finalDedupe) {
      await markStepRunning(db, caps, jobId, currentStep, "checking_duplicates", execCtx);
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
      const commitRes = await markStepCompleted(db, caps, jobId, currentStep, finalDedupe, "dedupe_engine", "10-layer-hybrid", 15, execCtx);
      if (!commitRes.committed) return await handleLeaseConflictReturn();

      if (!finalDedupe.passed) {
        await db
          .prepare("UPDATE article_jobs SET status = 'failed', error_summary = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?")
          .bind(`Final duplicate check failed: ${finalDedupe.reason}`, jobId)
          .run();
        leaseReleased = true;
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
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "quality_evaluation", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    const pauseCheck9 = await checkCancelledOrPaused();
    if (pauseCheck9) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck9 };
    }
    const yieldAfterDedupe = await yieldForContinuationIfBudgetReached("quality_evaluation");
    if (yieldAfterDedupe) return yieldAfterDedupe;

    // -----------------------------------------------------------------------
    // STAGE 10: FINAL QUALITY EVALUATION
    // -----------------------------------------------------------------------
    currentStep = "quality_evaluation";
    let qualityAudit = await getCompletedStepOutput<ReturnType<typeof evaluateArticleQuality>>(db, jobId, currentStep);
    if (!qualityAudit) {
      await markStepRunning(db, caps, jobId, currentStep, "evaluating_quality", execCtx);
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

      let evalRubricScores = resolvedReviewReport?.rubricScores;
      let evalDimensionDetails = resolvedReviewReport?.dimensionDetails;
      let evalReportedOverall = resolvedReviewReport?.overallScore;
      let evalSummary = resolvedReviewReport?.summary;
      let evalRevisionNotes = resolvedReviewReport?.issues;
      let evalUnsupportedClaims = resolvedReviewReport?.unsupportedClaims;
      let evalPersianIssues = resolvedReviewReport?.persianIssues;
      let evalSeoIssues = resolvedReviewReport?.seoIssues;
      let evalCriticalFailures = resolvedReviewReport?.criticalFailures;
      let evalModerateIssues = resolvedReviewReport?.moderateIssues;
      let evalMinorImprovements = resolvedReviewReport?.minorImprovements;
      let aiReportedFreshPostRevision = false;

      // If Stage 7 revised the article and an explicit content_review/quality_evaluation route exists,
      // perform a fresh post-revision AI evaluation on finalArticle so pre-revision scores aren't stale.
      if (wasRevisedAfterReview) {
        try {
          const explicitQualRoute = await db
            .prepare(
              "SELECT COUNT(*) as cnt FROM task_model_routes WHERE task_type IN ('quality_evaluation', 'content_review') AND is_enabled = 1"
            )
            .first<{ cnt: number }>();
          if (Number(explicitQualRoute?.cnt || 0) > 0) {
            const evalSysPrompt = await composeLayeredSystemPrompt({
              db,
              taskType: "content_review",
              taskInstructions:
                "Perform a fresh post-revision 8-dimension quality evaluation of this Persian dental article. " +
                "All scores in rubricScores MUST be integers 0-100 (never 0-1, 0-10, or weighted shares). " +
                "Return JSON: { criticalFailures: string[], unsupportedClaims: string[], moderateIssues: string[], minorImprovements: string[], issues: string[], persianIssues: string[], seoIssues: string[], rubricScores: { scientificAccuracy, practicalUsefulness, originality, completeness, educationalClarity, logicalStructure, persianQuality, seoQuality }, dimensionDetails?: { [dim]: { score, explanation, evidence, recommendation } }, overallScore?: number, summary: string }.",
            });
            const hooks = makeStageAiHooks(currentStep);
            const postRevRes = await executeWithFailover<typeof resolvedReviewReport>({
              env,
              taskType: "content_review",
              jobId,
              structured: true,
              adapterFactory,
              sleepMs: params.sleepMs,
              maxTotalDurationMs: Math.min(getStepTimeout(currentStep), 25_000),
              heartbeatIntervalMs,
              onProgress: hooks.onProgress,
              shouldAbort: hooks.shouldAbort,
              request: {
                systemPrompt: evalSysPrompt,
                userPrompt: `Revised Article: ${JSON.stringify(finalArticle)}\nVerified References: ${JSON.stringify(verifiedUsedRefs.map((r) => ({ title: r.title, doi: r.doi, pmid: r.pmid, year: r.year })))}`,
                maxOutputTokens: 1600,
              },
            });
            await recordStageAiOutcome("quality_evaluation", "content_review", postRevRes);
            if (postRevRes?.output?.rubricScores) {
              modelsUsed.add(`${postRevRes.providerName}:${postRevRes.modelId}`);
              evalRubricScores = postRevRes.output.rubricScores;
              evalDimensionDetails = postRevRes.output.dimensionDetails;
              evalReportedOverall = postRevRes.output.overallScore;
              evalSummary = postRevRes.output.summary;
              evalRevisionNotes = postRevRes.output.issues;
              evalUnsupportedClaims = postRevRes.output.unsupportedClaims;
              evalPersianIssues = postRevRes.output.persianIssues;
              evalSeoIssues = postRevRes.output.seoIssues;
              evalCriticalFailures = postRevRes.output.criticalFailures;
              evalModerateIssues = postRevRes.output.moderateIssues;
              evalMinorImprovements = postRevRes.output.minorImprovements;
              aiReportedFreshPostRevision = true;
            }
          }
        } catch (postRevErr: any) {
          await logJob(
            db,
            jobId,
            "warn",
            "quality_evaluation",
            `Post-revision quality review call skipped: ${String(postRevErr?.message || postRevErr)}`
          );
        }
      }

      const runQualityAudit = (revisedFlag: boolean, freshAiFlag: boolean) =>
        evaluateArticleQuality({
          title: finalArticle.title,
          summary: finalArticle.summary,
          category: topicResult.categoryName,
          targetAudience: job.target_audience || undefined,
          blocks: finalArticle.blocks || [],
          references: verifiedUsedRefs,
          expectedVerifiedRefs: researchResult.references,
          seoTitle: finalArticle.seoTitle,
          seoDescription: finalArticle.seoDescription,
          weights,
          threshold,
          minWordCount: effectiveMinWords,
          targetWordCount: effectiveTargetWords,
          contentDepth,
          aiRubricScores: evalRubricScores,
          aiDimensionDetails: evalDimensionDetails,
          aiReportedOverallScore: evalReportedOverall,
          aiReviewerSummary: evalSummary,
          aiRevisionNotes: evalRevisionNotes,
          aiUnsupportedClaims: evalUnsupportedClaims,
          aiPersianIssues: evalPersianIssues,
          aiSeoIssues: evalSeoIssues,
          aiCriticalFailures: evalCriticalFailures,
          aiModerateIssues: evalModerateIssues,
          aiMinorImprovements: evalMinorImprovements,
          aiGenericityIssues: resolvedReviewReport?.genericityIssues,
          aiGenericityScore:
            typeof resolvedReviewReport?.genericityScore === "number"
              ? resolvedReviewReport.genericityScore
              : undefined,
          wasRevisedAfterReview: revisedFlag,
          aiReportedFreshPostRevision: freshAiFlag,
        });

      qualityAudit = runQualityAudit(wasRevisedAfterReview, aiReportedFreshPostRevision);

      const hasLengthOrThinFailure = () =>
        qualityAudit!.wordCount < effectiveMinWords ||
        (qualityAudit!.genericityDiagnostics?.thinSections?.length || 0) > 0;

      const maxRecoveryPasses = Math.max(1, Math.min(3, Number(job.max_revision_attempts || 2)));
      let currentRevisionAttempts = Number(job.revision_attempts || 0);

      // Bounded multi-pass recovery loop: whenever the draft misses the overall threshold, minWordCount, or per-section
      // depth requirements without critical/reference failures, expand/enrich thin or flagged H2 sections cleanly.
      if (
        (!qualityAudit.passed || (caps.hasLongArticleCols && hasLengthOrThinFailure())) &&
        qualityAudit.criticalFailures.length === 0 &&
        qualityAudit.unverifiedReferencesCount === 0 &&
        qualityAudit.persianRatio >= 0.35 &&
        qualityAudit.wordCount >= (caps.hasLongArticleCols ? 120 : Math.min(250, effectiveMinWords)) &&
        (hasLengthOrThinFailure()
          ? qualityAudit.overallScore >= 25
          : qualityAudit.overallScore >= Math.max(30, qualityAudit.thresholdUsed - 32)) &&
        currentRevisionAttempts < maxRecoveryPasses
      ) {
        try {
          const rewriteTaskCfg = await db
            .prepare("SELECT is_enabled FROM ai_task_configs WHERE task_key IN ('article_expansion', 'article_rewriting', 'article_editing') LIMIT 1")
            .first<{ is_enabled: number }>()
            .catch(() => null);
          const rewritingAllowed = !rewriteTaskCfg || Number(rewriteTaskCfg.is_enabled) !== 0;

          if (rewritingAllowed) {
            for (let pass = currentRevisionAttempts; pass < maxRecoveryPasses; pass++) {
              if (qualityAudit.passed && (!caps.hasLongArticleCols || !hasLengthOrThinFailure())) {
                break;
              }
              const parsedFinalSections = splitBlocksByH2Sections(finalArticle.blocks || []);
              let improvedThisPass = false;

              if (parsedFinalSections.sections.length >= 2) {
                const thinSet = new Set(
                  (qualityAudit.genericityDiagnostics?.thinSections || [])
                    .map((t) => String((t as any)?.heading || t || "").trim().toLowerCase())
                    .filter(Boolean)
                );
                const flaggedHeadings = qualityAudit.genericityDiagnostics?.failingSectionHeadings || [];
                const targetIdxList = parsedFinalSections.sections
                  .map((s, idx) => {
                    const norm = s.heading.trim().toLowerCase();
                    const isThin =
                      thinSet.has(norm) ||
                      Array.from(thinSet).some((t) => t && (norm.includes(t) || t.includes(norm))) ||
                      s.wordCount < (caps.hasLongArticleCols ? 110 : 40);
                    const isFlagged = flaggedHeadings.some(
                      (f) => s.heading.includes(f) || f.includes(s.heading)
                    );
                    return { idx, heading: s.heading, wordCount: s.wordCount, isThin, isFlagged };
                  })
                  .filter(
                    (s) =>
                      !isNonProseAppendixHeading(s.heading) &&
                      !parsedFinalSections.sections[s.idx]?.blocks.some((b) => b.type === "quiz")
                  )
                  .sort(
                    (a, b) =>
                      Number(b.isThin) - Number(a.isThin) ||
                      Number(b.isFlagged) - Number(a.isFlagged) ||
                      a.wordCount - b.wordCount
                  )
                  .slice(0, 2)
                  .map((s) => s.idx);

                const updatedSecs = parsedFinalSections.sections.map((s) => ({ ...s, blocks: [...s.blocks] }));
                let lastProv = "article_expansion";
                let lastModel = "targeted_expansion";
                let totalLat = 0;

                for (const sIdx of targetIdxList) {
                  const sec = updatedSecs[sIdx];
                  const secWordsBefore = sec.wordCount;
                  const useExpansionTask = hasLengthOrThinFailure();
                  const taskTypeToRun = useExpansionTask ? "article_expansion" : "article_editing";
                  const minSecWords = Math.max(180, Math.round(effectiveTargetWords / Math.max(2, updatedSecs.length)));
                  const polishPrompt = await composeLayeredSystemPrompt({
                    db,
                    taskType: taskTypeToRun,
                    taskInstructions: useExpansionTask
                      ? `Expand and deepen ONLY section "${sec.heading}" in Persian from ${secWordsBefore} words to at least ${minSecWords} words using concrete chairside steps, clinical criteria, pitfalls, and verified citations. NEVER fabricate references or fill with clichés. Return JSON with title and blocks. ${BLOCK_FORMAT_INSTRUCTIONS}`
                      : `Polish and enrich ONLY section "${sec.heading}" in Persian to fix quality/specificity notes (${JSON.stringify(qualityAudit.revisionNotes.slice(0, 3))}) while adding concrete clinical detail without filler. Return JSON with title and blocks. ${BLOCK_FORMAT_INSTRUCTIONS}`,
                  });
                  const hooks = makeStageAiHooks("quality_evaluation");
                  const secRevRes = await executeWithFailover<ArticleDraftPayload>({
                    env,
                    taskType: taskTypeToRun,
                    jobId,
                    structured: true,
                    adapterFactory,
                    sleepMs: params.sleepMs,
                    maxTotalDurationMs: Math.min(getStepTimeout("revision"), 28_000),
                    heartbeatIntervalMs,
                    onProgress: hooks.onProgress,
                    shouldAbort: hooks.shouldAbort,
                    request: {
                      systemPrompt: polishPrompt,
                      userPrompt:
                        `Section Heading: ${sec.heading}\nCurrent Word Count: ${secWordsBefore}\n` +
                        `Section Blocks: ${JSON.stringify(sec.blocks)}\n` +
                        `Gate Notes: ${JSON.stringify(qualityAudit.revisionNotes)}\n` +
                        `Verified References: ${JSON.stringify(verifiedUsedRefs.map((r) => ({ title: r.title, doi: r.doi, pmid: r.pmid, year: r.year })))}`,
                      maxOutputTokens: 4500,
                    },
                  });
                  await recordStageAiOutcome("quality_evaluation", taskTypeToRun, secRevRes, {
                    sectionHeading: sec.heading,
                  });
                  if (secRevRes?.output?.blocks) {
                    const normSecTarget = normalizeAndValidateDentalfyContent(secRevRes.output.blocks, {
                      allowEmpty: false,
                      allowImageSlots: Boolean(job.enable_images),
                    });
                    if (normSecTarget.ok) {
                      const nextSecBlocks = normalizeSectionHeadingBlocks(
                        normSecTarget.blocks,
                        sec.heading,
                        sIdx,
                        false
                      ).sectionBlocks;
                      const secWordsAfter = countBodyWords(nextSecBlocks);
                      const allowsAccept = useExpansionTask
                        ? secWordsAfter >= secWordsBefore
                        : secWordsBefore < 60 || secWordsAfter >= Math.round(secWordsBefore * 0.85);
                      if (allowsAccept) {
                        modelsUsed.add(`${secRevRes.providerName}:${secRevRes.modelId}`);
                        lastProv = secRevRes.providerId;
                        lastModel = secRevRes.modelId;
                        totalLat += Number(secRevRes.raw.latencyMs || 0);
                        updatedSecs[sIdx].blocks = nextSecBlocks;
                        updatedSecs[sIdx].wordCount = secWordsAfter;
                        improvedThisPass = true;
                        wasRevisedAfterReview = true;

                        await emitStepEvent({
                          db,
                          jobId,
                          stepKey: "quality_evaluation",
                          event: "SECTION_EXPANDED",
                          executionId,
                          workerId,
                          providerId: secRevRes.providerId,
                          modelId: secRevRes.modelId,
                          message: `Expanded section "${sec.heading}": ${secWordsBefore} -> ${secWordsAfter} words`,
                          details: {
                            pass: pass + 1,
                            sectionHeading: sec.heading,
                            wordsBefore: secWordsBefore,
                            wordsAfter: secWordsAfter,
                            taskType: taskTypeToRun,
                          },
                        });
                      }
                    }
                  }
                }

                if (improvedThisPass) {
                  const rebuilt = normalizeAndValidateDentalfyContent(
                    [...parsedFinalSections.introBlocks, ...updatedSecs.flatMap((s) => s.blocks)],
                    { allowEmpty: false, allowImageSlots: Boolean(job.enable_images) }
                  );
                  if (rebuilt.ok) {
                    finalArticle = { ...finalArticle, blocks: rebuilt.blocks };
                    currentRevisionAttempts++;
                    const newWc = countWordsInBlocks(finalArticle.blocks);
                    await db
                      .prepare(
                        caps.hasLongArticleCols
                          ? "UPDATE article_jobs SET revision_attempts = revision_attempts + 1, word_count = ?, updated_at = datetime('now') WHERE id = ?"
                          : "UPDATE article_jobs SET revision_attempts = revision_attempts + 1, updated_at = datetime('now') WHERE id = ?"
                      )
                      .bind(...(caps.hasLongArticleCols ? [newWc, jobId] : [jobId]))
                      .run()
                      .catch(() => {});
                    await markStepCompleted(db, caps, jobId, "revision", finalArticle, lastProv, lastModel, totalLat, execCtx).catch(() => {});
                    qualityAudit = runQualityAudit(true, false);
                  } else {
                    break;
                  }
                } else {
                  break;
                }
              } else {
                const wordsBefore = qualityAudit.wordCount;
                const useExpansionTask = hasLengthOrThinFailure();
                const taskTypeToRun = useExpansionTask ? "article_expansion" : "article_editing";
                const targetPrompt = await composeLayeredSystemPrompt({
                  db,
                  taskType: taskTypeToRun,
                  taskInstructions: useExpansionTask
                    ? `Expand and enrich this Persian dental article from ${wordsBefore} words to at least ${effectiveMinWords} words across structured H2 sections without fluff or invented references. ${BLOCK_FORMAT_INSTRUCTIONS}`
                    : `Perform a targeted editorial polish to address the remaining minor/moderate quality evaluation notes and improve Persian clarity and inline term definitions. ${BLOCK_FORMAT_INSTRUCTIONS}`,
                });
                const hooks = makeStageAiHooks("quality_evaluation");
                const revRes = await executeWithFailover<ArticleDraftPayload>({
                  env,
                  taskType: taskTypeToRun,
                  jobId,
                  structured: true,
                  adapterFactory,
                  sleepMs: params.sleepMs,
                  maxTotalDurationMs: Math.min(getStepTimeout("revision"), 35_000),
                  heartbeatIntervalMs,
                  onProgress: hooks.onProgress,
                  shouldAbort: hooks.shouldAbort,
                  request: {
                    systemPrompt: targetPrompt,
                    userPrompt: `Article: ${JSON.stringify(finalArticle)}\nGate Notes: ${JSON.stringify(qualityAudit.revisionNotes)}\nWeak Dimensions: ${JSON.stringify(qualityAudit.dimensionBreakdown.filter((d) => d.actualScore < threshold).map((d) => ({ dimension: d.dimension, score: d.actualScore, recommendation: d.recommendation })))}`,
                    maxOutputTokens: 6000,
                  },
                });
                await recordStageAiOutcome("quality_evaluation", taskTypeToRun, revRes);
                if (revRes?.output?.blocks) {
                  const normTarget = normalizeAndValidateDentalfyContent(revRes.output.blocks, {
                    allowEmpty: false,
                    allowImageSlots: Boolean(job.enable_images),
                  });
                  if (normTarget.ok) {
                    const wordsAfter = countBodyWords(normTarget.blocks);
                    if (!useExpansionTask || wordsAfter > wordsBefore) {
                      modelsUsed.add(`${revRes.providerName}:${revRes.modelId}`);
                      finalArticle = { ...revRes.output, blocks: normTarget.blocks };
                      wasRevisedAfterReview = true;
                      improvedThisPass = true;
                      currentRevisionAttempts++;
                      await db
                        .prepare(
                          caps.hasLongArticleCols
                            ? "UPDATE article_jobs SET revision_attempts = revision_attempts + 1, word_count = ?, updated_at = datetime('now') WHERE id = ?"
                            : "UPDATE article_jobs SET revision_attempts = revision_attempts + 1, updated_at = datetime('now') WHERE id = ?"
                        )
                        .bind(...(caps.hasLongArticleCols ? [wordsAfter, jobId] : [jobId]))
                        .run()
                        .catch(() => {});
                      await markStepCompleted(db, caps, jobId, "revision", finalArticle, revRes.providerId, revRes.modelId, revRes.raw.latencyMs, execCtx).catch(() => {});
                      await emitStepEvent({
                        db,
                        jobId,
                        stepKey: "quality_evaluation",
                        event: "SECTION_EXPANDED",
                        executionId,
                        workerId,
                        providerId: revRes.providerId,
                        modelId: revRes.modelId,
                        message: `Expanded article content: ${wordsBefore} -> ${wordsAfter} words`,
                        details: { pass: pass + 1, wordsBefore, wordsAfter, taskType: taskTypeToRun },
                      });
                      qualityAudit = runQualityAudit(true, false);
                    }
                  }
                }
                if (!improvedThisPass) break;
              }
            }
          }
        } catch (recoveryErr: any) {
          await logJob(
            db,
            jobId,
            "warn",
            "quality_evaluation",
            `Stage 10 bounded recovery expansion failed: ${String(recoveryErr?.message || recoveryErr)}`
          );
        }
      }

      const draftReportsByHeading = new Map<string, SectionWordCountItem>(
        (Array.isArray(draftArticle?.sectionReports) ? draftArticle.sectionReports : []).map((rep) => [
          rep.heading.trim().toLowerCase(),
          rep,
        ])
      );
      const enrichedSectionCounts: SectionWordCountItem[] = (
        qualityAudit.genericityDiagnostics?.sectionWordCounts || []
      ).map((item) => {
        const key = item.heading.trim().toLowerCase();
        const match =
          draftReportsByHeading.get(key) ||
          Array.from(draftReportsByHeading.values()).find(
            (rep) =>
              rep.heading.trim().toLowerCase().includes(key) ||
              key.includes(rep.heading.trim().toLowerCase())
          );
        return match
          ? {
              ...item,
              targetWords: match.targetWords,
              writerModel: match.writerModel,
              expansionCount: match.expansionCount ?? 0,
              finishReason: match.finishReason ?? null,
              acceptedShortAfterExpansions: Boolean(match.acceptedShortAfterExpansions),
              isReserveSection: Boolean(match.isReserveSection),
            }
          : item;
      });
      if (qualityAudit.genericityDiagnostics) {
        qualityAudit.genericityDiagnostics.sectionWordCounts = enrichedSectionCounts;
      }
      qualityAudit.sectionWordCounts = enrichedSectionCounts;
      const sectionWordCountsJson = JSON.stringify(enrichedSectionCounts);

      if (caps.hasMasterFixCols && qualityAudit.terminologyFlags) {
        await db
          .prepare("UPDATE article_jobs SET terminology_flags_json = ? WHERE id = ?")
          .bind(JSON.stringify(qualityAudit.terminologyFlags), jobId)
          .run()
          .catch(() => {});
      }

      // Deterministic structural gate check for deep / comprehensive / detailed / standard / short
      const finalSplitSections = splitBlocksByH2Sections(finalArticle.blocks || []);
      const substantiveH2Count = finalSplitSections.sections.filter(
        (s) => !isFaqOrSummaryHeading(s.heading) && !/آزمون|خودارزیابی|quiz|منابع|مراجع|references/i.test(s.heading)
      ).length;
      const htmlTableCount = (finalArticle.blocks || []).filter(
        (b) => b && b.type === "html" && /<table/i.test(String((b.value as any)?.code || ""))
      ).length;
      const faqSection = finalSplitSections.sections.find((s) => isFaqOrSummaryHeading(s.heading));
      const faqQuestionCount = faqSection
        ? faqSection.blocks.filter((b) => b && b.type === "heading" && (b.value as any)?.level === "h3").length
        : 0;
      const quizBlockCount = (finalArticle.blocks || []).filter((b) => b && b.type === "quiz").length;

      const enforceStrictDeepContract =
        caps.hasLongArticleCols &&
        (contentDepth === "deep" || contentDepth === "comprehensive") &&
        (!params.researchProviderOverride || Boolean(params.strictMasterFixGates));
      const enforceStrictDetailedContract =
        caps.hasLongArticleCols &&
        contentDepth === "detailed" &&
        (!params.researchProviderOverride || Boolean(params.strictMasterFixGates));

      if (enforceStrictDeepContract) {
        if (substantiveH2Count < 12) {
          qualityAudit.gateFailureReasons.push(
            `تعداد بخش‌های اصلی H2 (${substantiveH2Count}) کمتر از حداقل ۱۲ بخش برای عمق ${contentDepth} است.`
          );
        }
        if (htmlTableCount < 3) {
          qualityAudit.gateFailureReasons.push(
            `تعداد جداول مقایسه‌ای/تصمیم‌گیری HTML (${htmlTableCount}) کمتر از حداقل ۳ جدول برای عمق ${contentDepth} است.`
          );
        }
        if (faqQuestionCount < 8) {
          qualityAudit.gateFailureReasons.push(
            `تعداد پرسش‌های متداول بالینی (${faqQuestionCount}) کمتر از حداقل ۸ سوال برای عمق ${contentDepth} است.`
          );
        }
        if (quizBlockCount < 4) {
          qualityAudit.gateFailureReasons.push(
            `تعداد سوالات آزمون خودارزیابی (${quizBlockCount}) کمتر از ۴ سوال اجباری برای عمق ${contentDepth} است.`
          );
        }
        if (qualityAudit.verifiedReferencesCount < 5) {
          qualityAudit.gateFailureReasons.push(
            `تعداد منابع علمی تاییدشده (${qualityAudit.verifiedReferencesCount}) کمتر از حداقل ۵ منبع معتبر است.`
          );
        }
        qualityAudit.passed = qualityAudit.gateFailureReasons.length === 0;
        if (!qualityAudit.passed && qualityAudit.wordCount < effectiveMinWords) {
          qualityAudit.overallScore = Math.min(qualityAudit.overallScore, 60);
        }
      } else if (enforceStrictDetailedContract) {
        if (substantiveH2Count < 8) {
          qualityAudit.gateFailureReasons.push(
            `تعداد بخش‌های اصلی H2 (${substantiveH2Count}) کمتر از حداقل ۸ بخش برای عمق detailed است.`
          );
        }
        if (htmlTableCount < 2) {
          qualityAudit.gateFailureReasons.push(
            `تعداد جداول HTML (${htmlTableCount}) کمتر از حداقل ۲ جدول برای عمق detailed است.`
          );
        }
        if (qualityAudit.verifiedReferencesCount < 5) {
          qualityAudit.gateFailureReasons.push(
            `تعداد منابع علمی تاییدشده (${qualityAudit.verifiedReferencesCount}) کمتر از حداقل ۵ منبع معتبر است.`
          );
        }
        qualityAudit.passed = qualityAudit.gateFailureReasons.length === 0;
        if (!qualityAudit.passed && qualityAudit.wordCount < effectiveMinWords) {
          qualityAudit.overallScore = Math.min(qualityAudit.overallScore, 60);
        }
      }

      if (!qualityAudit.passed) {
        const blockMsg = buildQualityGateFailureMessage(qualityAudit);
        const blockedByLength = hasLengthOrThinFailure();
        const isPureLengthShortfallAfterReserves =
          Boolean(draftArticle?.reserveSectionsEvaluated) &&
          qualityAudit.criticalFailures.length === 0 &&
          qualityAudit.verifiedReferencesCount > 0 &&
          qualityAudit.unverifiedReferencesCount === 0 &&
          qualityAudit.persianRatio >= 0.35 &&
          blockedByLength;
        const qualityFailureStatus: JobStatus = isPureLengthShortfallAfterReserves
          ? "needs_review"
          : "failed_quality_threshold";
        const errCode = isPureLengthShortfallAfterReserves
          ? "LENGTH_SHORTFALL_NEEDS_REVIEW"
          : blockedByLength && qualityAudit.criticalFailures.length === 0 && qualityAudit.overallScore >= 40
          ? "LENGTH_GATE_BLOCKED"
          : "QUALITY_THRESHOLD_FAILED";
        const reviewReason = isPureLengthShortfallAfterReserves
          ? `طول مقاله پس از بسط بخش‌ها و استفاده از بخش‌های ذخیره (${qualityAudit.wordCount} کلمه) همچنان به حداقل عمق (${effectiveMinWords} کلمه) نرسید و نیازمند بازبینی ویراستار است.`
          : blockMsg;
        const reviewAtIso = new Date().toISOString();

        const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_quality_gate_block", async () => {
          await insertQualityReportRecord(db, caps, jobId, qualityAudit!);

          await db
            .prepare("UPDATE job_steps SET output_json = ? WHERE job_id = ? AND step_name = ?")
            .bind(JSON.stringify(qualityAudit), jobId, currentStep)
            .run()
            .catch(() => {});

          await markStepFailed(db, caps, jobId, currentStep, reviewReason, {
            executionId,
            workerId,
            executionState: isPureLengthShortfallAfterReserves ? "waiting_for_review" : "permanently_failed",
            errorCode: errCode,
            waitingReason: isPureLengthShortfallAfterReserves ? reviewReason : undefined,
          });

          if (caps.hasPhase3DiagnosticsCols) {
            await db
              .prepare("UPDATE article_jobs SET section_word_counts_json = ?, word_count = ? WHERE id = ?")
              .bind(sectionWordCountsJson, qualityAudit!.wordCount, jobId)
              .run()
              .catch(() => {});
          }

          if (caps.hasJobVisibilityCols) {
            await db
              .prepare(
                `UPDATE article_jobs
                 SET status = ?, current_stage = 'quality_evaluation',
                     quality_score = ?, error_summary = ?,
                     ${caps.hasAuditGapsCols ? "needs_review_reason = ?, needs_review_at = ?," : ""}
                     ${caps.hasJobContinuationCols ? "last_error_code = ?, pause_reason = NULL," : ""}
                     lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                     completed_at = NULL, updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(
                ...(caps.hasAuditGapsCols
                  ? caps.hasJobContinuationCols
                    ? [
                        qualityFailureStatus,
                        qualityAudit!.overallScore,
                        reviewReason.slice(0, 500),
                        isPureLengthShortfallAfterReserves ? reviewReason.slice(0, 500) : null,
                        isPureLengthShortfallAfterReserves ? reviewAtIso : null,
                        errCode,
                        jobId,
                      ]
                    : [
                        qualityFailureStatus,
                        qualityAudit!.overallScore,
                        reviewReason.slice(0, 500),
                        isPureLengthShortfallAfterReserves ? reviewReason.slice(0, 500) : null,
                        isPureLengthShortfallAfterReserves ? reviewAtIso : null,
                        jobId,
                      ]
                  : caps.hasJobContinuationCols
                  ? [qualityFailureStatus, qualityAudit!.overallScore, reviewReason.slice(0, 500), errCode, jobId]
                  : [qualityFailureStatus, qualityAudit!.overallScore, reviewReason.slice(0, 500), jobId])
              )
              .run();
          } else {
            await db
              .prepare(
                `UPDATE article_jobs
                 SET status = ?, current_stage = 'quality_evaluation',
                     quality_score = ?, error_summary = ?,
                     lease_owner = NULL, lease_expires_at = NULL, completed_at = NULL, updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(qualityFailureStatus, qualityAudit!.overallScore, reviewReason.slice(0, 500), jobId)
              .run();
          }
          await persistSubmissionEvidence(db, caps, jobId, {
            verificationStatus: "blocked_quality_threshold",
            errorDetails: reviewReason,
          });
          await cancelJobContinuations(db, jobId, errCode.toLowerCase());
          return { committed: true };
        });
        if (!commitRes.committed) return await handleLeaseConflictReturn();
        leaseReleased = true;

        if (blockedByLength) {
          await emitStepEvent({
            db,
            jobId,
            stepKey: "quality_evaluation",
            event: isPureLengthShortfallAfterReserves ? "LENGTH_SHORTFALL_NEEDS_REVIEW" : "LENGTH_GATE_BLOCKED",
            level: "warn",
            executionId,
            workerId,
            errorCode: errCode,
            message: reviewReason,
            details: {
              wordCount: qualityAudit.wordCount,
              minWordCount: effectiveMinWords,
              thinSections: qualityAudit.genericityDiagnostics?.thinSections || [],
              sectionWordCounts: enrichedSectionCounts,
            },
          });
        }

        await emitStepEvent({
          db,
          jobId,
          stepKey: "quality_evaluation",
          event: "QUALITY_GATE_BLOCKED",
          level: "error",
          executionId,
          workerId,
          errorCode: errCode,
          message: reviewReason,
          details: {
            overallScore: qualityAudit.overallScore,
            thresholdUsed: qualityAudit.thresholdUsed,
            unverifiedReferencesCount: qualityAudit.unverifiedReferencesCount,
            detectedScale: qualityAudit.normalization.detectedScale,
            gateFailureReasons: qualityAudit.gateFailureReasons,
            criticalFailures: qualityAudit.criticalFailures,
          },
        });
        await recordActivityLog(db, {
          severity: isPureLengthShortfallAfterReserves ? "WARNING" : "ERROR",
          category: "generation",
          action: isPureLengthShortfallAfterReserves ? "length_shortfall_needs_review" : "quality_threshold_failed",
          description: reviewReason,
          status: isPureLengthShortfallAfterReserves ? "warning" : "failed",
          jobId,
          errorCode: errCode,
          details: {
            overallScore: qualityAudit.overallScore,
            thresholdUsed: qualityAudit.thresholdUsed,
            safetyFlags: qualityAudit.safetyFlags,
            gateFailureReasons: qualityAudit.gateFailureReasons,
            detectedScale: qualityAudit.normalization.detectedScale,
          },
        }).catch(() => {});
        await createNotification(
          db,
          isPureLengthShortfallAfterReserves ? "length_shortfall_needs_review" : "quality_threshold_failed",
          isPureLengthShortfallAfterReserves ? "warning" : "error",
          isPureLengthShortfallAfterReserves
            ? "نیاز به بازبینی دستی: کمبود طول مقاله"
            : "مسدودسازی ارسال: عدم احراز حد نصاب کیفیت یا ساختار",
          reviewReason,
          jobId
        );
        return {
          status: qualityFailureStatus,
          qualityScore: qualityAudit.overallScore,
          error: reviewReason,
        };
      }

      const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_quality_report", async () => {
        const c = await markStepCompleted(db, caps, jobId, currentStep, qualityAudit, "quality_rubric", "8-dim-evaluator-v2", 10, execCtx);
        if (!c.committed) return c;
        await insertQualityReportRecord(db, caps, jobId, qualityAudit!);
        if (caps.hasPhase3DiagnosticsCols) {
          await db
            .prepare("UPDATE article_jobs SET quality_score = ?, word_count = ?, section_word_counts_json = ? WHERE id = ?")
            .bind(qualityAudit!.overallScore, qualityAudit!.wordCount, sectionWordCountsJson, jobId)
            .run();
        } else if (caps.hasLongArticleCols) {
          await db
            .prepare("UPDATE article_jobs SET quality_score = ?, word_count = ? WHERE id = ?")
            .bind(qualityAudit!.overallScore, qualityAudit!.wordCount, jobId)
            .run();
        } else {
          await db.prepare("UPDATE article_jobs SET quality_score = ? WHERE id = ?").bind(qualityAudit!.overallScore, jobId).run();
        }
        return c;
      });
      if (!commitRes.committed) return await handleLeaseConflictReturn();
      stepsExecutedThisRun++;
      await markStepQueued(db, caps, jobId, "dentalfy_submission", executionId, workerId, {
        triggerSource: "stage_completed",
        hop: currentHop,
        scheduledStepsInRun,
      });
    }

    // Defense-in-depth quality gate check even when Stage 10 came from an earlier checkpoint
    if (!qualityAudit || !qualityAudit.passed) {
      const blockMsg = qualityAudit
        ? buildQualityGateFailureMessage(qualityAudit)
        : "ارسال به دنتالفای به‌دلیل نبود گزارش ارزیابی کیفیت معتبر مسدود شد.";
      await db
        .prepare(
          caps.hasJobVisibilityCols
            ? `UPDATE article_jobs
               SET status = 'failed_quality_threshold', current_stage = 'quality_evaluation',
                   error_summary = ?,
                   ${caps.hasJobContinuationCols ? "last_error_code = 'QUALITY_THRESHOLD_FAILED'," : ""}
                   lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                   completed_at = NULL, updated_at = datetime('now')
               WHERE id = ?`
            : `UPDATE article_jobs
               SET status = 'failed_quality_threshold', current_stage = 'quality_evaluation',
                   error_summary = ?, lease_owner = NULL, lease_expires_at = NULL,
                   completed_at = NULL, updated_at = datetime('now')
               WHERE id = ?`
        )
        .bind(blockMsg.slice(0, 500), jobId)
        .run();
      await persistSubmissionEvidence(db, caps, jobId, {
        verificationStatus: "blocked_quality_threshold",
        errorDetails: blockMsg,
      });
      await cancelJobContinuations(db, jobId, "quality_threshold_failed");
      leaseReleased = true;
      await emitStepEvent({
        db,
        jobId,
        stepKey: "quality_evaluation",
        event: "QUALITY_GATE_BLOCKED",
        level: "error",
        executionId,
        workerId,
        errorCode: "QUALITY_THRESHOLD_FAILED",
        message: blockMsg,
      });
      return {
        status: "failed_quality_threshold",
        qualityScore: qualityAudit?.overallScore,
        error: blockMsg,
      };
    }

    const pauseCheck10 = await checkCancelledOrPaused();
    if (pauseCheck10) {
      await releaseLeaseIfOwned();
      return { status: pauseCheck10 };
    }
    const yieldAfterQuality = await yieldForContinuationIfBudgetReached("dentalfy_submission");
    if (yieldAfterQuality) return yieldAfterQuality;

    // -----------------------------------------------------------------------
    // STAGE 11: DENTALFY SUBMISSION + INDEPENDENT REMOTE VERIFICATION
    // -----------------------------------------------------------------------
    currentStep = "dentalfy_submission";
    let submissionOut = await getCompletedStepOutput<{
      postId: string;
      postUrl: string;
      status: string;
      imageWorkflow?: ImageWorkflowResult;
    }>(db, jobId, currentStep);
    if (!submissionOut) {
      stage11StartMs = Date.now();
      stage11AuthMode = await resolveActiveDentalfyAuthMode(env).catch(() => "author_session");
      stage11ExpectedEndpoint =
        stage11AuthMode === "automation_token" ? "POST /api/automation/posts" : "POST /api/posts/create";

      await markStepRunning(db, caps, jobId, currentStep, "submitting", execCtx);

      // Pre-submission content normalization (allow transient image_slot markers until resolved/stripped)
      const preSubmissionNorm = normalizeAndValidateDentalfyContent(finalArticle.blocks || [], {
        allowEmpty: false,
        allowImageSlots: Boolean(job.enable_images),
      });
      if (!preSubmissionNorm.ok) {
        throw new DentalfyContentValidationError(preSubmissionNorm.errors);
      }

      const skipImageForExistingRemotePost =
        Boolean(job.dentalfy_post_id) || String(job.status) === "submission_pending_verification";

      // Defense-in-depth pre-submission length re-verification (never submit an unexpectedly shrunk article)
      if (
        caps.hasLongArticleCols &&
        !skipImageForExistingRemotePost &&
        typeof qualityAudit?.minWordCountUsed === "number" &&
        Number(qualityAudit.minWordCountUsed) >= 600
      ) {
        const preSubmitWordCount = countBodyWords(preSubmissionNorm.blocks);
        const preSubmitGen = analyzeSectionSpecificityAndGenericity(preSubmissionNorm.blocks, { minWordsPerH2: 110 });
        if (preSubmitWordCount < effectiveMinWords || preSubmitGen.thinSections.length > 0) {
          const thinDesc = preSubmitGen.thinSections
            .map((s) => `${s.heading} (${s.wordCount} کلمه)`)
            .join("، ");
          const lenMsg =
            preSubmitWordCount < effectiveMinWords
              ? `تعداد کلمات مقاله (${preSubmitWordCount}) پیش از ارسال از حداقل مجاز (${effectiveMinWords}) کمتر است و ارسال مسدود شد.`
              : `بخش(های) با عمق ناکافی پیش از ارسال شناسایی شد (${thinDesc}) و ارسال مسدود شد.`;
          await markStepFailed(db, caps, jobId, currentStep, lenMsg, {
            executionId,
            workerId,
            executionState: "permanently_failed",
            errorCode: "LENGTH_GATE_BLOCKED",
          });
          await db
            .prepare(
              caps.hasJobVisibilityCols
                ? `UPDATE article_jobs
                   SET status = 'failed_quality_threshold', current_stage = 'quality_evaluation',
                       error_summary = ?,
                       ${caps.hasJobContinuationCols ? "last_error_code = 'LENGTH_GATE_BLOCKED', pause_reason = NULL," : ""}
                       lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                       completed_at = NULL, updated_at = datetime('now')
                   WHERE id = ?`
                : `UPDATE article_jobs
                   SET status = 'failed_quality_threshold', current_stage = 'quality_evaluation',
                       error_summary = ?, lease_owner = NULL, lease_expires_at = NULL,
                       completed_at = NULL, updated_at = datetime('now')
                   WHERE id = ?`
            )
            .bind(lenMsg.slice(0, 500), jobId)
            .run();
          await cancelJobContinuations(db, jobId, "length_gate_blocked");
          leaseReleased = true;
          await emitStepEvent({
            db,
            jobId,
            stepKey: currentStep,
            event: "LENGTH_GATE_BLOCKED",
            level: "error",
            executionId,
            workerId,
            errorCode: "LENGTH_GATE_BLOCKED",
            message: lenMsg,
            details: {
              wordCount: preSubmitWordCount,
              minWordCount: effectiveMinWords,
              thinSections: preSubmitGen.thinSections,
            },
          });
          return {
            status: "failed_quality_threshold",
            qualityScore: qualityAudit.overallScore,
            error: lenMsg,
          };
        }
      }

      // Never downgrade failed-quality articles to draft; respect explicit author/automation status boundaries
      const allowDirectPublish = Boolean(settings?.auto_publish_enabled);
      const requestedStatus = job.requested_submission_status;
      let finalStatus: "pending" | "draft" | "published" =
        requestedStatus === "draft"
          ? "draft"
          : requestedStatus === "published" && allowDirectPublish
          ? "published"
          : "pending";

      const baseUrl = (env.DENTALFY_BASE_URL || settings?.dentalfy_base_url || "https://dentalfy.ir").replace(/\/+$/, "");

      let coverImage = "";
      let coverImageAlt = "";
      let workingBlocks = [...preSubmissionNorm.blocks];
      let imageWorkflowResult: ImageWorkflowResult = {
        status: "disabled",
        enabled: false,
        queriesUsed: [],
        candidatesFound: 0,
        candidatesEvaluated: 0,
        dentalfyUrl: "",
        attempts: 0,
        durationMs: 0,
        providerDiagnostics: [],
      };

      type MediaSlotCheckpointItem = {
        blockId: string;
        query: string;
        altFa: string;
        captionFa: string;
        sectionHeading: string;
      };
      type MediaStageCheckpoint = {
        preflight?: MediaUploadPreflightResult;
        aiQueries?: { featuredQueries: string[]; sectionQueries: Record<string, string[]> };
        featuredAttempted?: boolean;
        featuredResult?: ImageWorkflowResult;
        slotQueue?: MediaSlotCheckpointItem[];
        nextSlotCursor?: number;
        resolvedSlots?: Record<string, DentalfyBlock>;
        droppedSlotIds?: string[];
        usedHashes?: string[];
        usedUrls?: string[];
        providerDiagnostics?: ProviderImageDiagnostics[];
      };

      let mediaCp: MediaStageCheckpoint = {};
      if (job.enable_images && !skipImageForExistingRemotePost) {
        const subStepInputRow = caps.hasStepCheckpointCols
          ? await db
              .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'dentalfy_submission'")
              .bind(jobId)
              .first<{ input_json: string | null }>()
              .catch(() => null)
          : null;
        if (subStepInputRow?.input_json) {
          try {
            const parsedCp = JSON.parse(String(subStepInputRow.input_json));
            if (parsedCp && typeof parsedCp === "object") {
              mediaCp = parsedCp as MediaStageCheckpoint;
            }
          } catch {
            mediaCp = {};
          }
        }

        const saveMediaCheckpoint = async () => {
          if (caps.hasStepCheckpointCols) {
            await db
              .prepare("UPDATE job_steps SET input_json = ?, updated_at = datetime('now') WHERE job_id = ? AND step_name = 'dentalfy_submission'")
              .bind(JSON.stringify(mediaCp), jobId)
              .run()
              .catch(() => {});
          }
        };

        const yieldStage11ImageHop = async (reason: string) => {
          const nextHop = currentHop + 1;
          const queueId = await markStepQueued(db, caps, jobId, "dentalfy_submission", executionId, workerId, {
            triggerSource: "image_hop_yield",
            hop: nextHop,
            scheduledStepsInRun,
          });
          if (caps.hasJobVisibilityCols && caps.hasJobContinuationCols) {
            await db
              .prepare(
                `UPDATE article_jobs
                 SET status = 'queued', current_stage = 'dentalfy_submission', continuation_hop = ?, pause_reason = NULL,
                     lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                     updated_at = datetime('now')
                 WHERE id = ? AND execution_id = ?`
              )
              .bind(nextHop, jobId, executionId)
              .run();
          } else {
            await db
              .prepare(
                `UPDATE article_jobs
                 SET status = 'queued', current_stage = 'dentalfy_submission',
                     lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(jobId)
              .run();
          }
          leaseReleased = true;
          await emitStepEvent({
            db,
            jobId,
            stepKey: "dentalfy_submission",
            event: "NEXT_STAGE_DISPATCH_REQUESTED",
            executionId,
            workerId,
            message: `${reason} (hop=${nextHop})`,
            details: { queueId, hop: nextHop, nextSlotCursor: mediaCp.nextSlotCursor || 0 },
          });
          if (env.ARTICLE_QUEUE) {
            await env.ARTICLE_QUEUE.send({
              jobId,
              continuationOfStep: "dentalfy_submission",
              hop: nextHop,
              queueId,
            }).catch(() => {});
          } else if (params.dispatchContinuation) {
            await params
              .dispatchContinuation({
                jobId,
                nextStepName: "dentalfy_submission",
                hop: nextHop,
                queueId,
                triggerSource: "image_hop_yield",
              })
              .catch(() => {});
          }
          return { status: "queued" as JobStatus, continued: true, nextStep: "dentalfy_submission" };
        };

        const { settings: imgSettings } = await loadImageWorkflowSettings(env);
        const articleHeadings = workingBlocks
          .filter((b) => b.type === "heading")
          .map((b) => (typeof b.value === "string" ? b.value : String((b.value as any)?.text || "")))
          .filter(Boolean);

        // 1) Preflight media capability check
        if (!mediaCp.preflight) {
          mediaCp.preflight = await checkDentalfyMediaUploadPreflight(env);
          await saveMediaCheckpoint();
          if (caps.hasPhase3DiagnosticsCols) {
            await db
              .prepare("UPDATE article_jobs SET media_preflight_json = ? WHERE id = ?")
              .bind(JSON.stringify(mediaCp.preflight), jobId)
              .run()
              .catch(() => {});
          }
        }

        const enforceOneImagePerHop =
          params.maxImagesPerInvocation === 1 ||
          Boolean(env.ARTICLE_QUEUE) ||
          Boolean(params.dispatchContinuation) ||
          (typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0);

        if (!mediaCp.preflight.canUpload) {
          imageWorkflowResult = {
            status: "failed",
            enabled: true,
            queriesUsed: [],
            candidatesFound: 0,
            candidatesEvaluated: 0,
            dentalfyUrl: "",
            attempts: 0,
            durationMs: 0,
            errorCode: mediaCp.preflight.errorCode || "MEDIA_PREFLIGHT_FAILED",
            errorMessage: mediaCp.preflight.message,
            preflight: mediaCp.preflight,
            providerDiagnostics: [],
          };
          await db
            .prepare("UPDATE job_steps SET output_json = ? WHERE job_id = ? AND step_name = ?")
            .bind(JSON.stringify({ imageWorkflow: imageWorkflowResult }), jobId, currentStep)
            .run()
            .catch(() => {});
          if (caps.hasPhase3DiagnosticsCols) {
            await db
              .prepare(
                "UPDATE article_jobs SET image_diagnostics_json = ?, media_preflight_json = ?, inline_images_count = 0 WHERE id = ?"
              )
              .bind("[]", JSON.stringify(mediaCp.preflight), jobId)
              .run()
              .catch(() => {});
          }
          await emitStepEvent({
            db,
            jobId,
            stepKey: currentStep,
            event: "MEDIA_PREFLIGHT_FAILED",
            level: imgSettings.failurePolicy === "fail_job" ? "error" : "warn",
            executionId,
            workerId,
            errorCode: imageWorkflowResult.errorCode,
            message: mediaCp.preflight.message,
            details: { preflight: mediaCp.preflight, failurePolicy: imgSettings.failurePolicy },
          });
          await logJob(
            db,
            jobId,
            imgSettings.failurePolicy === "fail_job" ? "error" : "warn",
            "image",
            mediaCp.preflight.message,
            { errorType: imageWorkflowResult.errorCode, details: { preflight: mediaCp.preflight } }
          );
          if (imgSettings.failurePolicy === "fail_job") {
            const pfErr = Object.assign(new Error(mediaCp.preflight.message), {
              code: imageWorkflowResult.errorCode,
            });
            throw pfErr;
          }
          if (imgSettings.failurePolicy === "save_as_draft") {
            finalStatus = "draft";
          }
          coverImage = "";
          coverImageAlt = "";
        } else {
          // 2) Prepare AI queries + slot queue once on first Stage 11 hop
          if (!mediaCp.aiQueries) {
            const smartQueries = await generateSmartImageQueriesWithAi({
              env,
              jobId,
              title: finalArticle.title,
              categoryName: topicResult.categoryName,
              subcategory: topicResult.subcategory,
              headings: articleHeadings,
              references: verifiedUsedRefs,
              adapterFactory,
            });
            mediaCp.aiQueries = {
              featuredQueries: smartQueries.featuredQueries,
              sectionQueries: smartQueries.sectionQueries,
            };
          }
          if (!mediaCp.slotQueue) {
            const rawSlots = extractImageSlotsFromBlocks(workingBlocks);
            mediaCp.slotQueue = rawSlots.map((s) => ({
              blockId: s.blockId,
              query: s.query,
              altFa: s.altFa,
              captionFa: s.captionFa,
              sectionHeading: findSectionHeadingForBlockIndex(workingBlocks, s.blockIndex),
            }));
            mediaCp.nextSlotCursor = 0;
            mediaCp.resolvedSlots ||= {};
            mediaCp.droppedSlotIds ||= [];
            mediaCp.usedHashes ||= [];
            mediaCp.usedUrls ||= [];
            mediaCp.providerDiagnostics ||= [];
          }
          knownImageCount = Math.max(knownImageCount, mediaCp.slotQueue.length);

          let processedImageInThisInvocation = false;

          // 3) Hop A: Acquire & upload Featured Image if not yet attempted
          if (!mediaCp.featuredAttempted) {
            const featuredRes = await acquireAndUploadFeaturedImage({
              env,
              jobId,
              title: finalArticle.title,
              categoryName: topicResult.categoryName,
              subcategory: topicResult.subcategory,
              angle: topicResult.angle,
              summary: finalArticle.summary,
              headings: articleHeadings,
              tags: finalArticle.tags || [],
              seoKeywords: finalArticle.seoKeywords || [],
              references: verifiedUsedRefs,
              enableImages: Boolean(job.enable_images),
              skipPreflightCheck: true,
              aiQueries: mediaCp.aiQueries.featuredQueries,
              adapterFactory,
              maxDurationMs:
                typeof params.maxInvocationDurationMs === "number" && params.maxInvocationDurationMs > 0
                  ? Math.max(12_000, Math.min(20_000, Math.floor(params.maxInvocationDurationMs * 0.55)))
                  : 20_000,
              externalFetchFn: params.externalImageFetch,
              onHeartbeat: async () => {
                await touchStepHeartbeat(db, caps, jobId, currentStep, {
                  executionId,
                  workerId,
                  leaseDurationMs,
                  executionState: "running",
                });
              },
            });

            if (
              featuredRes.enabled &&
              (featuredRes.errorCode === "CF_SUBREQUEST_LIMIT_HIT" ||
                /too many subrequests/i.test(featuredRes.errorMessage || "")) &&
              currentHop < getEffectiveMaxContinuationHops()
            ) {
              await saveMediaCheckpoint();
              const subreqErr = Object.assign(new Error(featuredRes.errorMessage || "CF_SUBREQUEST_LIMIT_HIT"), {
                code: "CF_SUBREQUEST_LIMIT_HIT",
              });
              throw subreqErr;
            }

            mediaCp.featuredAttempted = true;
            mediaCp.featuredResult = featuredRes;
            mediaCp.providerDiagnostics = mergeProviderImageDiagnosticsList(
              mediaCp.providerDiagnostics || [],
              featuredRes.providerDiagnostics || []
            );
            const usedHashes = (mediaCp.usedHashes ||= []);
            if (featuredRes.sha256 && !usedHashes.includes(featuredRes.sha256)) {
              usedHashes.push(featuredRes.sha256);
            }
            const usedUrls = (mediaCp.usedUrls ||= []);
            if (featuredRes.selectedSourceUrl && !usedUrls.includes(featuredRes.selectedSourceUrl)) {
              usedUrls.push(featuredRes.selectedSourceUrl);
            }
            await saveMediaCheckpoint();
            processedImageInThisInvocation = true;

            if (featuredRes.enabled && (featuredRes.status === "failed" || featuredRes.status === "not_found")) {
              const imgErrCode = featuredRes.errorCode || "IMAGE_WORKFLOW_FAILED";
              const imgErrMsg = featuredRes.errorMessage || "تهیه یا آپلود تصویر شاخص ناموفق بود.";
              await db
                .prepare("UPDATE job_steps SET output_json = ? WHERE job_id = ? AND step_name = ?")
                .bind(
                  JSON.stringify({
                    imageWorkflow: { ...featuredRes, providerDiagnostics: mediaCp.providerDiagnostics, preflight: mediaCp.preflight },
                  }),
                  jobId,
                  currentStep
                )
                .run()
                .catch(() => {});
              await emitStepEvent({
                db,
                jobId,
                stepKey: currentStep,
                event: "FEATURED_IMAGE_FAILED",
                level: imgSettings.failurePolicy === "fail_job" ? "error" : "warn",
                executionId,
                workerId,
                errorCode: imgErrCode,
                message: `Featured image unavailable (${imgSettings.failurePolicy}): ${imgErrMsg}`,
              });
              await logJob(db, jobId, imgSettings.failurePolicy === "fail_job" ? "error" : "warn", "image", imgErrMsg, {
                errorType: imgErrCode,
                details: { failurePolicy: imgSettings.failurePolicy },
              });
              if (imgSettings.failurePolicy === "fail_job") {
                const imgErr = Object.assign(new Error(imgErrMsg), { code: imgErrCode });
                throw imgErr;
              }
            }

            if (
              enforceOneImagePerHop &&
              (mediaCp.slotQueue?.length || 0) > (mediaCp.nextSlotCursor || 0) &&
              currentHop < getEffectiveMaxContinuationHops()
            ) {
              return await yieldStage11ImageHop("Featured image stage finished; yielding for inline section image #1");
            }
          }

          // 4) Hop B..N: Resolve inline section image_slots (one per hop when multi-hop enabled)
          while ((mediaCp.nextSlotCursor || 0) < (mediaCp.slotQueue?.length || 0)) {
            if (enforceOneImagePerHop && processedImageInThisInvocation && currentHop < getEffectiveMaxContinuationHops()) {
              return await yieldStage11ImageHop(
                `Yielding before inline image slot ${(mediaCp.nextSlotCursor || 0) + 1}/${mediaCp.slotQueue.length}`
              );
            }
            const cursor = mediaCp.nextSlotCursor || 0;
            const slot = mediaCp.slotQueue[cursor];
            mediaCp.nextSlotCursor = cursor + 1;

            const slotRes = await resolveSingleInlineImageSlot({
              env,
              jobId,
              articleTitle: finalArticle.title,
              sectionHeading: slot.sectionHeading,
              slot: {
                id: slot.blockId,
                query: slot.query,
                altFa: slot.altFa,
                captionFa: slot.captionFa,
              },
              preferredQueries: mediaCp.aiQueries?.sectionQueries?.[slot.sectionHeading],
              excludeHashes: mediaCp.usedHashes,
              excludeUrls: mediaCp.usedUrls,
              skipPreflightCheck: true,
              maxDurationMs: 14_000,
              externalFetchFn: params.externalImageFetch,
              adapterFactory,
              onHeartbeat: async () => {
                await touchStepHeartbeat(db, caps, jobId, currentStep, {
                  executionId,
                  workerId,
                  leaseDurationMs,
                  executionState: "running",
                });
              },
            });

            if (
              !slotRes.resolved &&
              slotRes.imageWorkflow.errorCode === "CF_SUBREQUEST_LIMIT_HIT" &&
              currentHop < getEffectiveMaxContinuationHops()
            ) {
              mediaCp.nextSlotCursor = cursor;
              await saveMediaCheckpoint();
              const subreqErr = Object.assign(new Error(slotRes.imageWorkflow.errorMessage || "CF_SUBREQUEST_LIMIT_HIT"), {
                code: "CF_SUBREQUEST_LIMIT_HIT",
              });
              throw subreqErr;
            }

            mediaCp.providerDiagnostics = mergeProviderImageDiagnosticsList(
              mediaCp.providerDiagnostics || [],
              slotRes.imageWorkflow.providerDiagnostics || []
            );

            if (slotRes.resolved && slotRes.block) {
              mediaCp.resolvedSlots ||= {};
              mediaCp.resolvedSlots[slot.blockId] = slotRes.block;
              if (slotRes.sha256) mediaCp.usedHashes?.push(slotRes.sha256);
              if (slotRes.sourceUrl) mediaCp.usedUrls?.push(slotRes.sourceUrl);
              await emitStepEvent({
                db,
                jobId,
                stepKey: currentStep,
                event: "IMAGE_SLOT_RESOLVED",
                executionId,
                workerId,
                message: `Resolved inline image for section "${slot.sectionHeading || "article"}" (${slotRes.imageWorkflow.selectedProvider})`,
                details: {
                  slotId: slot.blockId,
                  sectionHeading: slot.sectionHeading,
                  dentalfyUrl: (slotRes.block.value as any)?.url,
                  provider: slotRes.imageWorkflow.selectedProvider,
                },
              });
            } else {
              mediaCp.droppedSlotIds ||= [];
              mediaCp.droppedSlotIds.push(slot.blockId);
              await emitStepEvent({
                db,
                jobId,
                stepKey: currentStep,
                event: "IMAGE_SLOT_DROPPED",
                level: "warn",
                executionId,
                workerId,
                errorCode: slotRes.imageWorkflow.errorCode || "IMAGE_SLOT_UNRESOLVED",
                message: `Dropped unresolved inline image_slot "${slot.blockId}" in "${slot.sectionHeading}": ${slotRes.imageWorkflow.errorMessage || "no matching candidate"}`,
                details: {
                  slotId: slot.blockId,
                  sectionHeading: slot.sectionHeading,
                  query: slot.query,
                },
              });
            }

            processedImageInThisInvocation = true;
            await saveMediaCheckpoint();

            if (
              enforceOneImagePerHop &&
              mediaCp.nextSlotCursor < mediaCp.slotQueue.length &&
              currentHop < getEffectiveMaxContinuationHops()
            ) {
              return await yieldStage11ImageHop(
                `Resolved inline image ${mediaCp.nextSlotCursor}/${mediaCp.slotQueue.length}; yielding to fresh hop`
              );
            }
          }

          // 5) Finalize featured image result & merged diagnostics
          if (mediaCp.featuredResult) {
            imageWorkflowResult = {
              ...mediaCp.featuredResult,
              preflight: mediaCp.preflight,
              providerDiagnostics: mediaCp.providerDiagnostics || mediaCp.featuredResult.providerDiagnostics || [],
            };
          }

          await db
            .prepare("UPDATE job_steps SET output_json = ? WHERE job_id = ? AND step_name = ?")
            .bind(JSON.stringify({ imageWorkflow: imageWorkflowResult }), jobId, currentStep)
            .run()
            .catch(() => {});

          if (imageWorkflowResult.status === "uploaded" || imageWorkflowResult.status === "reused_existing") {
            const urlValidation = validateUploadedDentalfyMediaUrl(
              imageWorkflowResult.dentalfyUrl,
              baseUrl,
              imageWorkflowResult.selectedSourceUrl
            );
            if (urlValidation.ok) {
              coverImage = urlValidation.resolvedUrl;
              coverImageAlt = imageWorkflowResult.altText || finalArticle.title;
              await emitStepEvent({
                db,
                jobId,
                stepKey: currentStep,
                event: "FEATURED_IMAGE_READY",
                executionId,
                workerId,
                message: `Featured image ready via ${imageWorkflowResult.selectedProvider || "dentalfy"} (mediaId=${imageWorkflowResult.dentalfyMediaId || "—"})`,
                details: {
                  status: imageWorkflowResult.status,
                  provider: imageWorkflowResult.selectedProvider,
                  dentalfyMediaId: imageWorkflowResult.dentalfyMediaId,
                  dentalfyUrl: coverImage,
                  license: imageWorkflowResult.license?.code,
                },
              });
              await logJob(
                db,
                jobId,
                "info",
                "image",
                `تصویر شاخص تأیید و روی دنتالفای آپلود شد (${imageWorkflowResult.selectedProvider || "dentalfy"} · mediaId=${imageWorkflowResult.dentalfyMediaId || "—"})`,
                { details: { dentalfyUrl: coverImage, license: imageWorkflowResult.license?.code } }
              );
            } else {
              imageWorkflowResult = {
                ...imageWorkflowResult,
                status: "failed",
                dentalfyUrl: "",
                errorCode: "IMAGE_URL_VALIDATION_FAILED",
                errorMessage: urlValidation.error,
              };
            }
          }

          if (
            imageWorkflowResult.enabled &&
            (imageWorkflowResult.status === "failed" || imageWorkflowResult.status === "not_found")
          ) {
            if (imgSettings.failurePolicy === "save_as_draft") {
              finalStatus = "draft";
            }
            coverImage = "";
            coverImageAlt = "";
          }
        }
      }

      // Apply resolved inline image blocks & strip any unresolved image_slot markers before final submission
      const resolvedMap = mediaCp.resolvedSlots || {};
      workingBlocks = workingBlocks.map((b) =>
        b && b.type === "image_slot" && b.id && resolvedMap[b.id] ? resolvedMap[b.id] : b
      );
      const { blocks: strippedBlocks, droppedCount } = stripUnresolvedImageSlots(workingBlocks);
      if (droppedCount > 0 && !(mediaCp.droppedSlotIds && mediaCp.droppedSlotIds.length > 0)) {
        await emitStepEvent({
          db,
          jobId,
          stepKey: currentStep,
          event: "IMAGE_SLOT_DROPPED",
          level: "warn",
          executionId,
          workerId,
          message: `Stripped ${droppedCount} unresolved inline image_slot block(s) before Dentalfy submission`,
          details: { droppedCount },
        });
      }

      const validationRes = normalizeAndValidateDentalfyContent(strippedBlocks, {
        allowEmpty: false,
        allowImageSlots: false,
      });
      if (!validationRes.ok) {
        throw new DentalfyContentValidationError(validationRes.errors);
      }
      const normalizedContentBlocks = validationRes.blocks;
      const inlineImagesCount = normalizedContentBlocks.filter((b) => b.type === "image").length;
      const finalAssembledWordCount = countBodyWords(normalizedContentBlocks);
      const finalAssembledGen = analyzeSectionSpecificityAndGenericity(normalizedContentBlocks, { minWordsPerH2: 110 });

      if (caps.hasMasterFixCols && Array.isArray(mediaCp.slotQueue)) {
        const inlinePlan = mediaCp.slotQueue.map((slot) => {
          const resolvedBlock = resolvedMap[slot.blockId];
          const val = (resolvedBlock?.value || {}) as Record<string, unknown>;
          const wasDropped = Array.isArray(mediaCp.droppedSlotIds) && mediaCp.droppedSlotIds.includes(slot.blockId);
          return {
            blockId: slot.blockId,
            sectionHeading: slot.sectionHeading,
            query: slot.query,
            status: resolvedBlock ? "uploaded" : wasDropped ? "dropped" : "skipped",
            ...(resolvedBlock && val.url ? { dentalfyUrl: String(val.url) } : {}),
            ...(resolvedBlock && val.provider ? { provider: String(val.provider) } : {}),
            ...(wasDropped ? { reason: "no_suitable_candidate" } : {}),
          };
        });
        await db
          .prepare("UPDATE article_jobs SET inline_images_plan_json = ? WHERE id = ?")
          .bind(JSON.stringify(inlinePlan), jobId)
          .run()
          .catch(() => {});
      }

      const priorSectionReports: SectionWordCountItem[] = [
        ...(Array.isArray(draftArticle?.sectionReports) ? draftArticle.sectionReports : []),
        ...(Array.isArray(qualityAudit?.sectionWordCounts) ? qualityAudit.sectionWordCounts : []),
      ];
      const priorByHeading = new Map<string, SectionWordCountItem>();
      for (const rep of priorSectionReports) {
        if (rep?.heading) {
          priorByHeading.set(rep.heading.trim().toLowerCase(), rep);
        }
      }
      const enrichedFinalSectionWordCounts: SectionWordCountItem[] = (finalAssembledGen.sectionWordCounts || []).map(
        (item) => {
          const key = item.heading.trim().toLowerCase();
          const match =
            priorByHeading.get(key) ||
            Array.from(priorByHeading.values()).find(
              (rep) =>
                rep.heading.trim().toLowerCase().includes(key) ||
                key.includes(rep.heading.trim().toLowerCase())
            );
          return match
            ? {
                ...item,
                targetWords: match.targetWords ?? item.targetWords,
                writerModel: match.writerModel ?? item.writerModel,
                expansionCount: match.expansionCount ?? item.expansionCount ?? 0,
                finishReason: match.finishReason ?? item.finishReason ?? null,
                acceptedShortAfterExpansions: Boolean(match.acceptedShortAfterExpansions),
                isReserveSection: Boolean(match.isReserveSection),
              }
            : item;
        }
      );
      const finalSectionWordCountsJson = JSON.stringify(enrichedFinalSectionWordCounts);

      if (
        caps.hasLongArticleCols &&
        !skipImageForExistingRemotePost &&
        typeof qualityAudit?.minWordCountUsed === "number" &&
        Number(qualityAudit.minWordCountUsed) >= 600 &&
        (finalAssembledWordCount < effectiveMinWords || finalAssembledGen.thinSections.length > 0)
      ) {
        const postThinDesc = finalAssembledGen.thinSections
          .map((s) => `${s.heading} (${s.wordCount} کلمه)`)
          .join("، ");
        const postImageLenMsg =
          finalAssembledWordCount < effectiveMinWords
            ? `تعداد کلمات نهایی مقاله (${finalAssembledWordCount}) پس از درج تصاویر از حداقل مجاز (${effectiveMinWords}) کمتر است و ارسال مسدود شد.`
            : `بخش(های) با عمق ناکافی در نسخه نهایی شناسایی شد (${postThinDesc}) و ارسال مسدود شد.`;
        await markStepFailed(db, caps, jobId, currentStep, postImageLenMsg, {
          executionId,
          workerId,
          executionState: "waiting_for_review",
          errorCode: "LENGTH_GATE_BLOCKED",
          waitingReason: postImageLenMsg,
        });
        await db
          .prepare(
            caps.hasJobVisibilityCols
              ? `UPDATE article_jobs
                 SET status = 'needs_review', current_stage = 'quality_evaluation',
                     word_count = ?, ${caps.hasPhase3DiagnosticsCols ? "section_word_counts_json = ?," : ""}
                     error_summary = ?,
                     ${caps.hasAuditGapsCols ? "needs_review_reason = ?, needs_review_at = ?," : ""}
                     ${caps.hasJobContinuationCols ? "last_error_code = 'LENGTH_GATE_BLOCKED', pause_reason = NULL," : ""}
                     lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                     completed_at = NULL, updated_at = datetime('now')
                 WHERE id = ?`
              : `UPDATE article_jobs
                 SET status = 'needs_review', current_stage = 'quality_evaluation',
                     word_count = ?, error_summary = ?, lease_owner = NULL, lease_expires_at = NULL,
                     completed_at = NULL, updated_at = datetime('now')
                 WHERE id = ?`
          )
          .bind(
            ...(caps.hasJobVisibilityCols
              ? caps.hasAuditGapsCols
                ? caps.hasPhase3DiagnosticsCols
                  ? [finalAssembledWordCount, finalSectionWordCountsJson, postImageLenMsg.slice(0, 500), postImageLenMsg.slice(0, 500), new Date().toISOString(), jobId]
                  : [finalAssembledWordCount, postImageLenMsg.slice(0, 500), postImageLenMsg.slice(0, 500), new Date().toISOString(), jobId]
                : caps.hasPhase3DiagnosticsCols
                ? [finalAssembledWordCount, finalSectionWordCountsJson, postImageLenMsg.slice(0, 500), jobId]
                : [finalAssembledWordCount, postImageLenMsg.slice(0, 500), jobId]
              : [finalAssembledWordCount, postImageLenMsg.slice(0, 500), jobId])
          )
          .run();
        await cancelJobContinuations(db, jobId, "length_gate_blocked");
        leaseReleased = true;
        await emitStepEvent({
          db,
          jobId,
          stepKey: currentStep,
          event: "LENGTH_GATE_BLOCKED",
          level: "error",
          executionId,
          workerId,
          errorCode: "LENGTH_GATE_BLOCKED",
          message: postImageLenMsg,
          details: {
            wordCount: finalAssembledWordCount,
            minWordCount: effectiveMinWords,
            thinSections: finalAssembledGen.thinSections,
          },
        });
        return {
          status: "needs_review",
          qualityScore: qualityAudit.overallScore,
          error: postImageLenMsg,
        };
      }

      if (caps.hasPhase3DiagnosticsCols) {
        await db
          .prepare(
            "UPDATE article_jobs SET image_diagnostics_json = ?, media_preflight_json = COALESCE(?, media_preflight_json), inline_images_count = ?, word_count = ?, section_word_counts_json = ? WHERE id = ?"
          )
          .bind(
            JSON.stringify(imageWorkflowResult.providerDiagnostics || mediaCp.providerDiagnostics || []),
            mediaCp.preflight ? JSON.stringify(mediaCp.preflight) : null,
            inlineImagesCount,
            finalAssembledWordCount,
            finalSectionWordCountsJson,
            jobId
          )
          .run()
          .catch(() => {});
      } else if (caps.hasLongArticleCols) {
        await db
          .prepare("UPDATE article_jobs SET word_count = ? WHERE id = ?")
          .bind(finalAssembledWordCount, jobId)
          .run()
          .catch(() => {});
      }

      const payload = {
        title: finalArticle.title,
        slug: finalArticle.slug,
        summary: finalArticle.summary,
        category: topicResult.categoryName,
        tags: finalArticle.tags || [],
        content: normalizedContentBlocks,
        references: verifiedUsedRefs.map((r) => ({
          title: r.title,
          url: r.url,
          authors: r.authors,
          year: r.year,
          source: r.journal,
          doi: r.doi || (r.pmid ? `PMID:${r.pmid}` : undefined),
        })),
        coverImage,
        coverImageAlt: coverImage ? coverImageAlt || finalArticle.title : "",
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
          normalizedBlockCount: normalizedContentBlocks.length,
          autoRepairedBlocks: validationRes.repairedCount,
        },
      }).catch(() => {});

      const submitStartMs = Date.now();
      stage11StartMs = submitStartMs;
      const submittedAtIso = new Date().toISOString();
      const attemptId = `sub-${crypto.randomUUID().slice(0, 12)}`;
      const attemptNumber = await getNextSubmissionAttemptNumber(db, caps, jobId);

      await emitStepEvent({
        db,
        jobId,
        stepKey: currentStep,
        event: "SUBMISSION_STARTED",
        executionId,
        workerId,
        message: `Starting Dentalfy submission attempt #${attemptNumber} via ${stage11ExpectedEndpoint} (requested status: ${finalStatus})`,
        details: { attemptId, requestedStatus: finalStatus, authMode: stage11AuthMode, endpoint: stage11ExpectedEndpoint },
      });

      const submissionExecution = await runWithStepTimeout(
        async (): Promise<{
          candidatePostId: string | null;
          candidateSlug: string | null;
          candidateStatus: string | null;
          authModeUsed: "automation_token" | "author_session";
          endpointUsed: string;
          finalUrl?: string;
          httpStatus: number;
          asyncAccepted: boolean;
          verification: DentalfyVerificationResult;
        }> => {
          const priorCheck = await checkDentalfySubmissionStatus(env, job.idempotency_key, {
            existingPostId: job.dentalfy_post_id ? String(job.dentalfy_post_id) : undefined,
            slug: payload.slug,
            title: payload.title,
            automationJobId: jobId,
            requestedStatus: finalStatus,
            isInitialAttempt:
              attemptNumber === 1 &&
              !job.dentalfy_post_id &&
              String(job.status) !== "submission_pending_verification",
          }).catch(() => ({
            exists: false,
            verificationStatus: "submission_verification_failed" as const,
            post: undefined,
            verifiedVia: undefined,
            error: undefined,
          }));

          // If a remote article already exists matching id/idempotencyKey/automationJobId/slug/title, never POST a duplicate!
          if (priorCheck.exists && priorCheck.post && priorCheck.post._id) {
            const matchedId = String(priorCheck.post._id);
            const matchedStatus = String(priorCheck.post.status || finalStatus);
            const matchedEndpoint = priorCheck.endpointUsed || "idempotency_replay";
            return {
              candidatePostId: matchedId,
              candidateSlug: priorCheck.post.slug || payload.slug,
              candidateStatus: matchedStatus,
              authModeUsed: (matchedEndpoint.includes("/automation/") ? "automation_token" : "author_session") as
                | "automation_token"
                | "author_session",
              endpointUsed: matchedEndpoint,
              httpStatus: 200,
              asyncAccepted: false,
              verification: {
                exists: true,
                verificationStatus: "verified",
                httpStatus: 200,
                endpointUsed: matchedEndpoint,
                post: priorCheck.post,
                reason: "پست متناظر پیش‌تر در دنتالفای ثبت شده است.",
              },
            };
          }

          // If this job previously recorded a postId or pending verification and read probes are currently inconclusive (5xx/network),
          // stay pending verification rather than risking a duplicate POST.
          if (
            (job.dentalfy_post_id || String(job.status) === "submission_pending_verification") &&
            priorCheck.verificationStatus === "submission_pending_verification"
          ) {
            return {
              candidatePostId: job.dentalfy_post_id ? String(job.dentalfy_post_id) : null,
              candidateSlug: payload.slug,
              candidateStatus: job.requested_submission_status || finalStatus,
              authModeUsed: "author_session",
              endpointUsed: "remote_read_inconclusive_guard",
              httpStatus: 503,
              asyncAccepted: false,
              verification: {
                exists: false,
                verificationStatus: "submission_pending_verification",
                httpStatus: 503,
                endpointUsed: priorCheck.endpointUsed || "GET /api/posts",
                reason:
                  priorCheck.error ||
                  "بررسی وجود پست قبلی در دنتالفای با خطای موقت مواجه شد؛ برای جلوگیری از تکرار، ارسال جدید متوقف شد.",
              },
            };
          }

          const submitted = await submitArticleToDentalfy(env, payload, { requireNonEmptyContent: true });

          await emitStepEvent({
            db,
            jobId,
            stepKey: currentStep,
            event: "SUBMISSION_HTTP_RESPONSE",
            executionId,
            workerId,
            message: `Dentalfy POST responded HTTP ${submitted.httpStatus} via ${submitted.endpointUsed}${submitted.asyncAccepted ? " (async_accepted)" : ""}`,
            details: {
              attemptId,
              httpStatus: submitted.httpStatus,
              endpointUsed: submitted.endpointUsed,
              asyncAccepted: submitted.asyncAccepted,
              returnedPostId: submitted.post?._id || null,
            },
          });

          if (submitted.asyncAccepted) {
            await emitStepEvent({
              db,
              jobId,
              stepKey: currentStep,
              event: "SUBMISSION_ASYNC_ACCEPTED",
              level: "warn",
              executionId,
              workerId,
              message: `Dentalfy accepted submission asynchronously without synchronous confirmation (HTTP ${submitted.httpStatus})`,
              details: { attemptId, returnedPostId: submitted.post?._id || null },
            });
            return {
              candidatePostId: submitted.post?._id ? String(submitted.post._id) : null,
              candidateSlug: submitted.post?.slug || payload.slug,
              candidateStatus: submitted.post?.status || finalStatus,
              authModeUsed: submitted.authModeUsed,
              endpointUsed: submitted.endpointUsed,
              finalUrl: submitted.finalUrl,
              httpStatus: submitted.httpStatus,
              asyncAccepted: true,
              verification: {
                exists: false,
                verificationStatus: "submission_pending_verification",
                httpStatus: submitted.httpStatus,
                endpointUsed: submitted.endpointUsed,
                reason: `سرور دنتالفای درخواست را به‌صورت غیرهمگام پذیرفت (HTTP ${submitted.httpStatus})؛ تأیید وجود مقاله در دیتابیس هنوز نهایی نشده است.`,
              },
            };
          }

          await emitStepEvent({
            db,
            jobId,
            stepKey: currentStep,
            event: "SUBMISSION_VERIFICATION_STARTED",
            executionId,
            workerId,
            message: `Independently verifying persisted Dentalfy article ${submitted.post._id}`,
            details: { attemptId, candidatePostId: submitted.post._id },
          });

          const verification = await verifyDentalfyPostExists(env, {
            postId: submitted.post._id ? String(submitted.post._id) : undefined,
            idempotencyKey: job.idempotency_key,
            automationJobId: jobId,
            slug: submitted.post.slug || payload.slug,
            title: payload.title,
            requestedStatus: submitted.post.status || finalStatus,
          });

          return {
            candidatePostId: verification.post?._id || (submitted.post._id ? String(submitted.post._id) : null),
            candidateSlug: verification.post?.slug || submitted.post.slug || payload.slug,
            candidateStatus: verification.post?.status || submitted.post.status || finalStatus,
            authModeUsed: submitted.authModeUsed,
            endpointUsed: submitted.endpointUsed,
            finalUrl: submitted.finalUrl,
            httpStatus: submitted.httpStatus,
            asyncAccepted: false,
            verification,
          };
        },
        getStepTimeout(currentStep),
        "dentalfy_submission"
      );

      const durationMs = Math.max(1, Date.now() - submitStartMs);
      const verification = submissionExecution.verification;

      if (verification.verificationStatus !== "verified") {
        const isPending = verification.verificationStatus === "submission_pending_verification";
        const targetStatus: JobStatus = isPending ? "submission_pending_verification" : "submission_verification_failed";
        const errCode = submissionExecution.asyncAccepted
          ? "SUBMISSION_ASYNC_ACCEPTED"
          : isPending
          ? "SUBMISSION_VERIFICATION_INCONCLUSIVE"
          : "SUBMISSION_VERIFICATION_FAILED";
        const errMsg =
          verification.reason ||
          (isPending
            ? "وضعیت ثبت مقاله در دنتالفای به‌طور قطعی تأیید نشد و در انتظار بررسی مجدد است."
            : "دنتالفای پاسخ مثبت داد اما بررسی مستقل نشان داد مقاله در دیتابیس دنتالفای وجود ندارد.");

        await recordSubmissionAttempt(db, caps, {
          id: attemptId,
          jobId,
          attemptNumber,
          idempotencyKey: job.idempotency_key ? String(job.idempotency_key) : null,
          authMode: submissionExecution.authModeUsed,
          endpoint: submissionExecution.endpointUsed,
          finalUrl: submissionExecution.finalUrl || null,
          httpStatus: submissionExecution.httpStatus,
          asyncAccepted: submissionExecution.asyncAccepted,
          remotePostId: submissionExecution.candidatePostId,
          remotePostStatus: submissionExecution.candidateStatus,
          requestedStatus: finalStatus,
          verificationStatus: targetStatus,
          verifiedViaEndpoint: verification.endpointUsed || null,
          durationMs,
          errorCode: errCode,
          errorMessage: errMsg,
          attemptedAt: submittedAtIso,
        });

        await emitStepEvent({
          db,
          jobId,
          stepKey: currentStep,
          event: isPending ? "SUBMISSION_VERIFICATION_INCONCLUSIVE" : "SUBMISSION_VERIFICATION_FAILED",
          level: isPending ? "warn" : "error",
          executionId,
          workerId,
          durationMs,
          errorCode: errCode,
          message: errMsg,
          details: {
            attemptId,
            candidatePostId: submissionExecution.candidatePostId,
            endpointUsed: submissionExecution.endpointUsed,
            httpStatus: submissionExecution.httpStatus,
            verifiedVia: verification.endpointUsed || null,
          },
        });

        await markStepFailed(db, caps, jobId, currentStep, errMsg, {
          executionId,
          workerId,
          executionState: isPending ? "recoverable_failure" : "permanently_failed",
          errorCode: errCode,
          waitingReason: errMsg,
        });

        await db
          .prepare(
            caps.hasJobVisibilityCols
              ? `UPDATE article_jobs
                 SET status = ?, current_stage = 'dentalfy_submission',
                     dentalfy_post_id = COALESCE(?, dentalfy_post_id),
                     error_summary = ?,
                     ${caps.hasJobContinuationCols ? "last_error_code = ?, pause_reason = NULL," : ""}
                     lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                     completed_at = NULL, updated_at = datetime('now')
                 WHERE id = ?`
              : `UPDATE article_jobs
                 SET status = ?, current_stage = 'dentalfy_submission',
                     dentalfy_post_id = COALESCE(?, dentalfy_post_id),
                     error_summary = ?, lease_owner = NULL, lease_expires_at = NULL,
                     completed_at = NULL, updated_at = datetime('now')
                 WHERE id = ?`
          )
          .bind(
            ...(caps.hasJobVisibilityCols && caps.hasJobContinuationCols
              ? [targetStatus, submissionExecution.candidatePostId, errMsg.slice(0, 500), errCode, jobId]
              : [targetStatus, submissionExecution.candidatePostId, errMsg.slice(0, 500), jobId])
          )
          .run();

        await persistSubmissionEvidence(db, caps, jobId, {
          attemptId,
          endpoint: submissionExecution.endpointUsed,
          httpStatus: submissionExecution.httpStatus,
          remotePostStatus: submissionExecution.candidateStatus,
          submittedAt: submittedAtIso,
          verificationStatus: targetStatus,
          verifiedAt: null,
          errorDetails: errMsg,
        });

        await cancelJobContinuations(db, jobId, targetStatus);
        leaseReleased = true;

        await recordActivityLog(db, {
          severity: isPending ? "WARNING" : "ERROR",
          category: "dentalfy_submit",
          action: isPending ? "submission_pending_verification" : "submission_verification_failed",
          description: errMsg,
          status: isPending ? "warning" : "failed",
          jobId,
          articleId: submissionExecution.candidatePostId || undefined,
          errorCode: errCode,
          durationMs,
          details: {
            attemptId,
            endpointUsed: submissionExecution.endpointUsed,
            httpStatus: submissionExecution.httpStatus,
            verifiedVia: verification.endpointUsed || null,
          },
        }).catch(() => {});

        await createNotification(
          db,
          isPending ? "submission_pending_verification" : "submission_verification_failed",
          isPending ? "warning" : "error",
          isPending ? "ارسال در انتظار تأیید وجود مقاله در دنتالفای" : "مقاله در دنتالفای یافت نشد (خطای تأیید ثبت)",
          errMsg,
          jobId
        );

        return {
          status: targetStatus,
          postId: submissionExecution.candidatePostId || undefined,
          qualityScore: qualityAudit.overallScore,
          error: errMsg,
        };
      }

      // Remote verification confirmed the article genuinely exists in Dentalfy
      const postId = String(verification.post?._id || submissionExecution.candidatePostId);
      const verifiedSlug = submissionExecution.candidateSlug || postId;
      const postUrl = `${baseUrl}/blog/${verifiedSlug}`;
      const actualPostStatus = String(verification.post?.status || submissionExecution.candidateStatus || finalStatus);
      const verifiedAtIso = new Date().toISOString();
      submissionOut = { postId, postUrl, status: actualPostStatus, imageWorkflow: imageWorkflowResult };

      await emitStepEvent({
        db,
        jobId,
        stepKey: currentStep,
        event: "SUBMISSION_VERIFICATION_SUCCEEDED",
        executionId,
        workerId,
        durationMs,
        message: `Confirmed article ${postId} exists in Dentalfy (${actualPostStatus}) via ${verification.endpointUsed}`,
        details: {
          attemptId,
          postId,
          remoteStatus: actualPostStatus,
          verifiedVia: verification.endpointUsed,
        },
      });

      await recordSubmissionAttempt(db, caps, {
        id: attemptId,
        jobId,
        attemptNumber,
        idempotencyKey: job.idempotency_key ? String(job.idempotency_key) : null,
        authMode: submissionExecution.authModeUsed,
        endpoint: submissionExecution.endpointUsed,
        finalUrl: submissionExecution.finalUrl || null,
        httpStatus: submissionExecution.httpStatus,
        asyncAccepted: false,
        remotePostId: postId,
        remotePostStatus: actualPostStatus,
        requestedStatus: finalStatus,
        verificationStatus: "verified",
        verifiedViaEndpoint: verification.endpointUsed || null,
        durationMs,
        attemptedAt: submittedAtIso,
        verifiedAt: verifiedAtIso,
      });

      const commitRes = await runDatabaseOperation(db, caps, jobId, currentStep, execCtx, "save_submission_completion", async () => {
        const c = await markStepCompleted(
          db,
          caps,
          jobId,
          currentStep,
          submissionOut,
          "dentalfy_api",
          submissionExecution.endpointUsed,
          durationMs,
          execCtx
        );
        if (!c.committed) return c;

        const existingTopicRow = await db
          .prepare("SELECT id FROM topic_history WHERE job_id = ? LIMIT 1")
          .bind(jobId)
          .first<{ id: string }>()
          .catch(() => null);
        if (!existingTopicRow) {
          await db
            .prepare(
              `INSERT INTO topic_history (id, category_id, category_name, subtopic, topic_title, article_format, job_id, dentalfy_post_id, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              crypto.randomUUID(),
              job.category_id || null,
              topicResult!.categoryName,
              topicResult!.subcategory || "",
              finalArticle.title,
              job.article_format,
              jobId,
              postId,
              actualPostStatus
            )
            .run();
        }

        await db
          .prepare("UPDATE category_configs SET last_generated_at = datetime('now') WHERE dentalfy_name = ?")
          .bind(topicResult!.categoryName)
          .run();

        if (caps.hasJobContinuationCols) {
          await db
            .prepare(
              `UPDATE article_jobs
               SET status = 'completed', current_stage = 'completed', title = ?, slug = ?, summary = ?,
                   requested_submission_status = ?, dentalfy_post_id = ?, dentalfy_post_url = ?, models_used_json = ?,
                   pause_reason = NULL, last_error_code = NULL, error_summary = NULL,
                   lease_owner = NULL, lease_expires_at = NULL, completed_at = datetime('now'), updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(
              finalArticle.title,
              verifiedSlug,
              finalArticle.summary,
              actualPostStatus,
              postId,
              postUrl,
              JSON.stringify(Array.from(modelsUsed)),
              jobId
            )
            .run();
        } else {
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
              verifiedSlug,
              finalArticle.summary,
              actualPostStatus,
              postId,
              postUrl,
              JSON.stringify(Array.from(modelsUsed)),
              jobId
            )
            .run();
        }
        await persistSubmissionEvidence(db, caps, jobId, {
          attemptId,
          endpoint: submissionExecution.endpointUsed,
          httpStatus: submissionExecution.httpStatus,
          remotePostStatus: actualPostStatus,
          submittedAt: submittedAtIso,
          verificationStatus: "verified",
          verifiedAt: verifiedAtIso,
          errorDetails: null,
        });
        await markContinuationCompleted(db, caps, jobId);
        return c;
      });
      if (!commitRes.committed) return await handleLeaseConflictReturn();
      leaseReleased = true;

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
        description: `مقاله «${finalArticle.title}» با وضعیت «${actualPostStatus}» در دنتالفای ثبت و وجود آن تأیید شد.`,
        status: "success",
        jobId,
        articleId: postId,
        durationMs,
        details: {
          title: finalArticle.title,
          postUrl,
          status: actualPostStatus,
          authModeUsed: submissionExecution.authModeUsed,
          endpointUsed: submissionExecution.endpointUsed,
          httpStatus: submissionExecution.httpStatus,
          verifiedVia: verification.endpointUsed,
          verifiedAt: verifiedAtIso,
          attemptId,
        },
      }).catch(() => {});

      await createNotification(
        db,
        "article_submitted",
        "success",
        actualPostStatus === "published"
          ? "مقاله جدید منتشر و تأیید شد"
          : actualPostStatus === "draft"
          ? "مقاله به‌عنوان پیش‌نویس ذخیره و تأیید شد"
          : "مقاله جدید در صف بررسی تحریریه ثبت و تأیید شد",
        `مقاله "${finalArticle.title}" با امتیاز کیفیت ${qualityAudit.overallScore}/100 و ${verifiedUsedRefs.length} منبع معتبر ثبت و وجود آن در دنتالفای تأیید شد (${submissionExecution.endpointUsed}).`,
        jobId
      );
    } else if (submissionOut?.postId && !["completed", "submitted"].includes(String(job.status))) {
      await db
        .prepare(
          caps.hasJobContinuationCols
            ? `UPDATE article_jobs
               SET status = 'completed', current_stage = 'completed',
                   dentalfy_post_id = COALESCE(dentalfy_post_id, ?),
                   dentalfy_post_url = COALESCE(dentalfy_post_url, ?),
                   requested_submission_status = COALESCE(?, requested_submission_status),
                   pause_reason = NULL, last_error_code = NULL, error_summary = NULL,
                   lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                   completed_at = COALESCE(completed_at, datetime('now')), updated_at = datetime('now')
               WHERE id = ?`
            : `UPDATE article_jobs
               SET status = 'completed', current_stage = 'completed',
                   dentalfy_post_id = COALESCE(dentalfy_post_id, ?),
                   dentalfy_post_url = COALESCE(dentalfy_post_url, ?),
                   lease_owner = NULL, lease_expires_at = NULL,
                   completed_at = COALESCE(completed_at, datetime('now')), updated_at = datetime('now')
               WHERE id = ?`
        )
        .bind(
          ...(caps.hasJobContinuationCols
            ? [submissionOut.postId, submissionOut.postUrl || null, submissionOut.status || null, jobId]
            : [submissionOut.postId, submissionOut.postUrl || null, jobId])
        )
        .run()
        .catch(() => {});
      await markContinuationCompleted(db, caps, jobId).catch(() => {});
      leaseReleased = true;
    }

    return {
      status: "completed",
      postId: submissionOut.postId,
      qualityScore: qualityAudit.overallScore,
    };
  } catch (err: any) {
    if (err instanceof AllProvidersUnavailableError) {
      await markStepFailed(db, caps, jobId, currentStep, err.message, {
        executionId,
        workerId,
        executionState: "waiting_for_provider",
        errorCode: "ALL_PROVIDERS_UNAVAILABLE",
        nextRetryAt: err.nextRetryAt,
        waitingReason: err.message,
      });
      await cancelJobContinuations(db, jobId, "waiting_for_provider");
      if (caps.hasJobVisibilityCols) {
        if (caps.hasJobContinuationCols) {
          await db
            .prepare(
              `UPDATE article_jobs
               SET status = 'waiting_for_provider', error_summary = ?, models_used_json = ?, retry_count = retry_count + 1,
                   last_error_code = 'ALL_PROVIDERS_UNAVAILABLE', next_retry_at = ?,
                   lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                   updated_at = datetime('now')
               WHERE id = ? AND (execution_id = ? OR execution_id IS NULL)`
            )
            .bind(
              err.nextRetryAt ? `${err.message} (Next auto-retry: ${err.nextRetryAt})` : err.message,
              JSON.stringify(Array.from(modelsUsed)),
              err.nextRetryAt || null,
              jobId,
              executionId
            )
            .run();
        } else {
          await db
            .prepare(
              `UPDATE article_jobs
               SET status = 'waiting_for_provider', error_summary = ?, models_used_json = ?, retry_count = retry_count + 1,
                   next_retry_at = ?, lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                   updated_at = datetime('now')
               WHERE id = ? AND (execution_id = ? OR execution_id IS NULL)`
            )
            .bind(
              err.nextRetryAt ? `${err.message} (Next auto-retry: ${err.nextRetryAt})` : err.message,
              JSON.stringify(Array.from(modelsUsed)),
              err.nextRetryAt || null,
              jobId,
              executionId
            )
            .run();
        }
      } else {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'waiting_for_provider', error_summary = ?, models_used_json = ?, retry_count = retry_count + 1,
                 lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(
            err.nextRetryAt ? `${err.message} (Next auto-retry: ${err.nextRetryAt})` : err.message,
            JSON.stringify(Array.from(modelsUsed)),
            jobId
          )
          .run();
      }
      leaseReleased = true;

      await recordActivityLog(db, {
        severity: "WARNING",
        category: "ai_provider",
        action: "providers_unavailable",
        description: err.message,
        status: "warning",
        jobId,
        errorCode: "ALL_PROVIDERS_UNAVAILABLE",
        details: {
          nextRetryAt: err.nextRetryAt,
          rejectedCount: err.rejectedCandidates.length,
          attemptedCount: err.attemptedModels.length,
        },
      }).catch(() => {});
      await createNotification(
        db,
        "providers_unavailable",
        "warning",
        "همه مدل‌های هوش مصنوعی موقتاً در دسترس نیستند",
        `جاب ${jobId} در مرحله ${currentStep} متوقف و با حفظ تمام مراحل قبلی در وضعیت انتظار قرار گرفت.${err.nextRetryAt ? ` تلاش مجدد خودکار: ${err.nextRetryAt}` : ""}`,
        jobId
      );
      return { status: "waiting_for_provider", error: err.message };
    }

    // Handle cooperative abort caused by external pause/cancel or lease takeover
    if (err?.code === "EXECUTION_ABORTED") {
      const fresh = await db
        .prepare("SELECT status, execution_id FROM article_jobs WHERE id = ?")
        .bind(jobId)
        .first<{ status: JobStatus; execution_id: string | null }>()
        .catch(() => null);
      if (fresh && (fresh.status === "paused" || fresh.status === "cancelled" || (fresh.execution_id && fresh.execution_id !== executionId))) {
        await releaseLeaseIfOwned();
        return { status: fresh.status };
      }
    }

    const msg = redactSensitiveString(String(err?.message || err || "Unknown pipeline error"));

    if (
      currentStep === "dentalfy_submission" &&
      (err?.code === "CF_SUBREQUEST_LIMIT_HIT" || /too many subrequests/i.test(msg)) &&
      !job.dentalfy_post_id &&
      currentHop < getEffectiveMaxContinuationHops()
    ) {
      const nextHop = currentHop + 1;
      const queueId = await markStepQueued(db, caps, jobId, "dentalfy_submission", executionId, workerId, {
        triggerSource: "subrequest_budget_yield",
        hop: nextHop,
        scheduledStepsInRun,
      });
      if (caps.hasJobVisibilityCols && caps.hasJobContinuationCols) {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'queued', current_stage = 'dentalfy_submission', continuation_hop = ?, pause_reason = NULL,
                 last_error_code = 'CF_SUBREQUEST_LIMIT_YIELDED', error_summary = ?,
                 lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL,
                 updated_at = datetime('now')
             WHERE id = ? AND status NOT IN ('completed', 'submitted', 'cancelled')`
          )
          .bind(nextHop, "صف ارسال برای اجرای مجزا با سهمیه subrequest تازه آماده شد.", jobId)
          .run()
          .catch(() => {});
      } else {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = 'queued', current_stage = 'dentalfy_submission',
                 error_summary = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
             WHERE id = ? AND status NOT IN ('completed', 'submitted', 'cancelled')`
          )
          .bind("صف ارسال برای اجرای مجزا با سهمیه subrequest تازه آماده شد.", jobId)
          .run()
          .catch(() => {});
      }
      leaseReleased = true;

      if (env.ARTICLE_QUEUE) {
        await env.ARTICLE_QUEUE.send({ jobId, continuationOfStep: "dentalfy_submission", hop: nextHop, queueId }).catch(() => {});
      } else if (params.dispatchContinuation) {
        await params
          .dispatchContinuation({
            jobId,
            nextStepName: "dentalfy_submission",
            hop: nextHop,
            queueId,
            triggerSource: "subrequest_budget_yield",
          })
          .catch(() => {});
      }
      return { status: "queued", continued: true, nextStep: "dentalfy_submission" };
    }

    const isContentValidation = err instanceof DentalfyContentValidationError || err?.code === "SUBMISSION_VALIDATION_FAILED";
    const isAuthFailure =
      err instanceof DentalfyClientError && (err.code === "unauthorized" || err.code === "forbidden");
    const isTimeout = err?.code === "STEP_TIMEOUT" || err?.classified?.category === "timeout" || /timed out/i.test(msg);

    const resolvedErrorCode = isContentValidation
      ? "SUBMISSION_VALIDATION_FAILED"
      : isTimeout
      ? "STEP_TIMEOUT"
      : err instanceof DentalfyClientError
      ? `DENTALFY_${err.code.toUpperCase()}`
      : err?.code
      ? String(err.code)
      : "PIPELINE_ERROR";

    if (isAuthFailure && job.trigger_type === "scheduled") {
      await db
        .prepare("UPDATE automation_settings SET is_paused = 1, updated_at = datetime('now') WHERE id = 'default'")
        .run()
        .catch(() => {});
    }

    await markStepFailed(db, caps, jobId, currentStep, msg, {
      executionId,
      workerId,
      executionState: isTimeout || isContentValidation ? "recoverable_failure" : "permanently_failed",
      errorCode: resolvedErrorCode,
      waitingReason: isContentValidation ? "خطای اعتبارسنجی بلوک‌های محتوا پیش از ارسال به دنتالفای" : undefined,
      isTimeout,
    });
    await logJob(db, jobId, "error", isAuthFailure ? "dentalfy" : "pipeline", `Stage ${currentStep} failed: ${msg}`, {
      errorType: resolvedErrorCode,
    });

    await recordActivityLog(db, {
      severity: isAuthFailure ? "CRITICAL" : "ERROR",
      category: currentStep === "dentalfy_submission" ? (isAuthFailure ? "auth" : "dentalfy_submit") : "generation",
      action: isContentValidation
        ? "SUBMISSION_VALIDATION_FAILED"
        : isTimeout
        ? "pipeline_step_timeout"
        : currentStep === "dentalfy_submission"
        ? "dentalfy_submission_failed"
        : "pipeline_stage_failed",
      description: `خطا در مرحله ${currentStep}: ${msg}`,
      status: "failed",
      jobId,
      errorCode: resolvedErrorCode,
      durationMs: Date.now() - pipelineStartMs,
      stackOrDetails: msg,
    }).catch(() => {});

    const isImageFailure =
      String(err?.code || "").startsWith("IMAGE_") ||
      String(err?.code || "").startsWith("DENTALFY_IMAGE_");
    const isSubmissionHttpFailure =
      currentStep === "dentalfy_submission" && !isContentValidation && !isImageFailure;
    const finalFailureStatus: JobStatus = isSubmissionHttpFailure ? "submission_failed" : "failed";

    if (isSubmissionHttpFailure) {
      const attemptId = `sub-${crypto.randomUUID().slice(0, 12)}`;
      const attemptNum = await getNextSubmissionAttemptNumber(db, caps, jobId);
      const failDurationMs = Math.max(1, Date.now() - stage11StartMs);
      const failAuthMode =
        err instanceof DentalfyClientError ? err.authMode || stage11AuthMode : stage11AuthMode;
      const failEndpoint =
        err instanceof DentalfyClientError
          ? err.endpoint || stage11ExpectedEndpoint || "dentalfy_api"
          : stage11ExpectedEndpoint || null;
      const failHttpStatus = err instanceof DentalfyClientError ? err.status : isTimeout ? 408 : null;
      const sanitizedDetails =
        err instanceof DentalfyClientError && err.responseDetails
          ? redactSensitiveString(`${msg} | ${err.responseDetails}`).slice(0, 1000)
          : msg;

      await recordSubmissionAttempt(db, caps, {
        id: attemptId,
        jobId,
        attemptNumber: attemptNum,
        idempotencyKey: job.idempotency_key ? String(job.idempotency_key) : null,
        authMode: failAuthMode,
        endpoint: failEndpoint,
        httpStatus: failHttpStatus,
        asyncAccepted: false,
        requestedStatus: job.requested_submission_status || null,
        verificationStatus: "submission_failed",
        durationMs: failDurationMs,
        errorCode: resolvedErrorCode,
        errorMessage: sanitizedDetails,
      });
      await persistSubmissionEvidence(db, caps, jobId, {
        attemptId,
        endpoint: failEndpoint,
        httpStatus: failHttpStatus,
        submittedAt: new Date().toISOString(),
        verificationStatus: "submission_failed",
        errorDetails: sanitizedDetails,
      });
    }

    await cancelJobContinuations(db, jobId, `${finalFailureStatus}:${resolvedErrorCode}`);

    if (caps.hasJobVisibilityCols) {
      if (caps.hasJobContinuationCols) {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = ?, error_summary = ?, last_error_code = ?, retry_count = retry_count + 1,
                 completed_at = NULL, lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL, updated_at = datetime('now')
             WHERE id = ? AND (execution_id = ? OR execution_id IS NULL)`
          )
          .bind(finalFailureStatus, msg.slice(0, 500), resolvedErrorCode, jobId, executionId)
          .run();
      } else {
        await db
          .prepare(
            `UPDATE article_jobs
             SET status = ?, error_summary = ?, retry_count = retry_count + 1,
                 completed_at = NULL, lease_owner = NULL, lease_expires_at = NULL, execution_id = NULL, worker_id = NULL, updated_at = datetime('now')
             WHERE id = ? AND (execution_id = ? OR execution_id IS NULL)`
          )
          .bind(finalFailureStatus, msg.slice(0, 500), jobId, executionId)
          .run();
      }
    } else {
      await db
        .prepare(
          `UPDATE article_jobs
           SET status = ?, error_summary = ?, retry_count = retry_count + 1,
               completed_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(finalFailureStatus, msg.slice(0, 500), jobId)
        .run();
    }
    leaseReleased = true;

    await createNotification(db, isSubmissionHttpFailure ? "submission_failed" : "job_failed", "error", "خطا در اجرای جاب تولید مقاله", msg.slice(0, 300), jobId);
    return { status: finalFailureStatus, error: msg };
  } finally {
    await releaseLeaseIfOwned();
  }
}

/**
 * Safely verifies an existing or previously reported Dentalfy submission without
 * restarting Stages 1-10 or creating duplicate posts. Used for recovery of jobs like
 * `job-1796310455755-1e5f69c0` and operator verification actions.
 */
export async function verifyOrRecoverJobSubmission(
  env: WorkerEnv,
  jobId: string
): Promise<{
  ok: boolean;
  statusCode?: number;
  jobId: string;
  previousStatus: string;
  status: JobStatus;
  qualityBlocked?: boolean;
  verification?: DentalfyVerificationResult;
  message: string;
}> {
  const db = env.DB;
  const caps = await getSchemaCapabilities(db);
  const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
  if (!job) {
    return {
      ok: false,
      statusCode: 404,
      jobId,
      previousStatus: "missing",
      status: "failed",
      message: "Job not found",
    };
  }

  const previousStatus = String(job.status);
  const settings = await db
    .prepare("SELECT * FROM automation_settings WHERE id = 'default'")
    .first<Record<string, any>>()
    .catch(() => null);
  const baseUrl = (env.DENTALFY_BASE_URL || settings?.dentalfy_base_url || "https://dentalfy.ir").replace(/\/+$/, "");

  const qualityStep = await db
    .prepare("SELECT output_json FROM job_steps WHERE job_id = ? AND step_name = 'quality_evaluation'")
    .bind(jobId)
    .first<{ output_json: string | null }>()
    .catch(() => null);
  const qualityReport = await db
    .prepare("SELECT overall_score, passed, threshold_used, unverified_references_count, safety_flags_json, revision_notes_json FROM quality_reports WHERE job_id = ? ORDER BY created_at DESC LIMIT 1")
    .bind(jobId)
    .first<Record<string, any>>()
    .catch(() => null);

  let parsedAudit: any = null;
  if (qualityStep?.output_json) {
    try {
      parsedAudit = JSON.parse(String(qualityStep.output_json));
    } catch {
      parsedAudit = null;
    }
  } else if (qualityReport) {
    parsedAudit = {
      overallScore: Number(qualityReport.overall_score || 0),
      passed: Boolean(qualityReport.passed),
      thresholdUsed: Number(qualityReport.threshold_used || settings?.quality_threshold || 85),
      unverifiedReferencesCount: Number(qualityReport.unverified_references_count || 0),
      safetyFlags: (() => {
        try {
          return JSON.parse(String(qualityReport.safety_flags_json || "[]"));
        } catch {
          return [];
        }
      })(),
      revisionNotes: (() => {
        try {
          return JSON.parse(String(qualityReport.revision_notes_json || "[]"));
        } catch {
          return [];
        }
      })(),
    };
  }

  // Diagnostic read-only probe of any previously reported remote post ID / slug / title
  const verification = await verifyDentalfyPostExists(env, {
    postId: job.dentalfy_post_id ? String(job.dentalfy_post_id) : undefined,
    idempotencyKey: job.idempotency_key ? String(job.idempotency_key) : jobId,
    automationJobId: jobId,
    slug: job.slug ? String(job.slug) : undefined,
    title: job.title ? String(job.title) : undefined,
    requestedStatus: job.requested_submission_status ? String(job.requested_submission_status) : undefined,
  });

  const attemptId = `ver-${crypto.randomUUID().slice(0, 12)}`;
  const attemptNumber = await getNextSubmissionAttemptNumber(db, caps, jobId);
  const nowIso = new Date().toISOString();

  // Enforce blocking quality gate first (do not leave low-score article marked completed/submitted)
  if (parsedAudit && parsedAudit.passed === false) {
    const blockMsg = buildQualityGateFailureMessage(parsedAudit);
    const combinedMsg = verification.exists
      ? `${blockMsg} (پست قبلی با شناسه ${verification.post?._id} در دنتالفای با وضعیت ${verification.post?.status} مشاهده شد؛ ارسال مجدد مسدود است.)`
      : `${blockMsg} (بررسی دنتالفای: ${verification.verificationStatus}${verification.reason ? ` — ${verification.reason}` : ""})`;

    await recordSubmissionAttempt(db, caps, {
      id: attemptId,
      jobId,
      attemptNumber,
      endpoint: verification.endpointUsed || "verify_recovery",
      remotePostId: verification.post?._id || (job.dentalfy_post_id ? String(job.dentalfy_post_id) : null),
      remotePostStatus: verification.post?.status || null,
      requestedStatus: job.requested_submission_status ? String(job.requested_submission_status) : null,
      verificationStatus: verification.verificationStatus,
      verifiedViaEndpoint: verification.endpointUsed || null,
      errorCode: "QUALITY_THRESHOLD_FAILED",
      errorMessage: combinedMsg,
      verifiedAt: verification.exists ? nowIso : null,
    });

    await db
      .prepare(
        caps.hasJobContinuationCols
          ? `UPDATE article_jobs
             SET status = 'failed_quality_threshold', current_stage = 'quality_evaluation',
                 quality_score = ?, error_summary = ?,
                 last_error_code = 'QUALITY_THRESHOLD_FAILED',
                 completed_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
             WHERE id = ?`
          : `UPDATE article_jobs
             SET status = 'failed_quality_threshold', current_stage = 'quality_evaluation',
                 quality_score = ?, error_summary = ?,
                 completed_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
             WHERE id = ?`
      )
      .bind(Number(parsedAudit.overallScore || job.quality_score || 0), combinedMsg.slice(0, 500), jobId)
      .run();

    await persistSubmissionEvidence(db, caps, jobId, {
      attemptId,
      endpoint: verification.endpointUsed || job.submission_endpoint || null,
      remotePostStatus: verification.post?.status || null,
      verificationStatus: verification.exists ? "blocked_quality_threshold" : verification.verificationStatus,
      verifiedAt: verification.exists ? nowIso : null,
      errorDetails: combinedMsg,
    });

    await markStepFailed(db, caps, jobId, "quality_evaluation", blockMsg, {
      recoveryOverride: true,
      executionState: "permanently_failed",
      errorCode: "QUALITY_THRESHOLD_FAILED",
    });

    await emitStepEvent({
      db,
      jobId,
      stepKey: "quality_evaluation",
      event: "QUALITY_GATE_BLOCKED",
      level: "error",
      errorCode: "QUALITY_THRESHOLD_FAILED",
      message: combinedMsg,
    });

    await recordActivityLog(db, {
      severity: "ERROR",
      category: "generation",
      action: "recovery_quality_gate_enforced",
      description: combinedMsg,
      status: "failed",
      jobId,
      articleId: job.dentalfy_post_id ? String(job.dentalfy_post_id) : undefined,
      errorCode: "QUALITY_THRESHOLD_FAILED",
    }).catch(() => {});

    return {
      ok: true,
      jobId,
      previousStatus,
      status: "failed_quality_threshold",
      qualityBlocked: true,
      verification,
      message: combinedMsg,
    };
  }

  if (verification.verificationStatus === "verified") {
    const verifiedPostId = String(verification.post?._id || job.dentalfy_post_id);
    const verifiedSlug = verification.post?.slug || job.slug || verifiedPostId;
    const postUrl = `${baseUrl}/blog/${verifiedSlug}`;
    const actualStatus = String(verification.post?.status || job.requested_submission_status || "pending");

    await recordSubmissionAttempt(db, caps, {
      id: attemptId,
      jobId,
      attemptNumber,
      endpoint: verification.endpointUsed || "verify_recovery",
      httpStatus: 200,
      remotePostId: verifiedPostId,
      remotePostStatus: actualStatus,
      requestedStatus: job.requested_submission_status ? String(job.requested_submission_status) : null,
      verificationStatus: "verified",
      verifiedViaEndpoint: verification.endpointUsed || null,
      verifiedAt: nowIso,
    });

    await markStepCompleted(
      db,
      caps,
      jobId,
      "dentalfy_submission",
      { postId: verifiedPostId, postUrl, status: actualStatus },
      "dentalfy_api",
      verification.endpointUsed || "verify_recovery",
      1,
      { executionId: "verify-recovery", workerId: "verify-recovery", recoveryOverride: true }
    );

    const existingTopic = await db
      .prepare("SELECT id FROM topic_history WHERE job_id = ? LIMIT 1")
      .bind(jobId)
      .first<{ id: string }>()
      .catch(() => null);
    if (!existingTopic && job.title) {
      await db
        .prepare(
          `INSERT INTO topic_history (id, category_id, category_name, subtopic, topic_title, article_format, job_id, dentalfy_post_id, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          job.category_id || null,
          job.category_name || "",
          "",
          String(job.title),
          job.article_format || "clinical_guide",
          jobId,
          verifiedPostId,
          actualStatus
        )
        .run()
        .catch(() => {});
    }

    await db
      .prepare(
        caps.hasJobContinuationCols
          ? `UPDATE article_jobs
             SET status = 'completed', current_stage = 'completed',
                 dentalfy_post_id = ?, dentalfy_post_url = ?, requested_submission_status = ?,
                 slug = COALESCE(?, slug), error_summary = NULL, last_error_code = NULL,
                 completed_at = COALESCE(completed_at, datetime('now')),
                 lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
             WHERE id = ?`
          : `UPDATE article_jobs
             SET status = 'completed', current_stage = 'completed',
                 dentalfy_post_id = ?, dentalfy_post_url = ?, requested_submission_status = ?,
                 slug = COALESCE(?, slug), error_summary = NULL,
                 completed_at = COALESCE(completed_at, datetime('now')),
                 lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
             WHERE id = ?`
      )
      .bind(verifiedPostId, postUrl, actualStatus, verifiedSlug, jobId)
      .run();

    await persistSubmissionEvidence(db, caps, jobId, {
      attemptId,
      endpoint: verification.endpointUsed || null,
      httpStatus: 200,
      remotePostStatus: actualStatus,
      verificationStatus: "verified",
      verifiedAt: nowIso,
      errorDetails: null,
    });

    await emitStepEvent({
      db,
      jobId,
      stepKey: "dentalfy_submission",
      event: "SUBMISSION_VERIFICATION_SUCCEEDED",
      message: `Verified existing Dentalfy post ${verifiedPostId} (${actualStatus}) via ${verification.endpointUsed}`,
    });

    return {
      ok: true,
      jobId,
      previousStatus,
      status: "completed",
      verification,
      message: `مقاله با شناسه ${verifiedPostId} و وضعیت «${actualStatus}» در دنتالفای تأیید شد.`,
    };
  }

  const targetStatus: JobStatus =
    verification.verificationStatus === "submission_pending_verification"
      ? "submission_pending_verification"
      : "submission_verification_failed";
  const errCode =
    targetStatus === "submission_pending_verification"
      ? "SUBMISSION_VERIFICATION_INCONCLUSIVE"
      : "SUBMISSION_VERIFICATION_FAILED";
  const msg =
    verification.reason ||
    (targetStatus === "submission_pending_verification"
      ? "بررسی وجود مقاله در دنتالفای به‌طور قطعی به نتیجه نرسید."
      : "مقاله گزارش‌شده در دنتالفای یافت نشد.");

  await recordSubmissionAttempt(db, caps, {
    id: attemptId,
    jobId,
    attemptNumber,
    endpoint: verification.endpointUsed || "verify_recovery",
    remotePostId: verification.post?._id || (job.dentalfy_post_id ? String(job.dentalfy_post_id) : null),
    remotePostStatus: verification.post?.status || null,
    requestedStatus: job.requested_submission_status ? String(job.requested_submission_status) : null,
    verificationStatus: targetStatus,
    verifiedViaEndpoint: verification.endpointUsed || null,
    errorCode: errCode,
    errorMessage: msg,
  });

  await markStepFailed(db, caps, jobId, "dentalfy_submission", msg, {
    recoveryOverride: true,
    executionState: targetStatus === "submission_pending_verification" ? "recoverable_failure" : "permanently_failed",
    errorCode: errCode,
    waitingReason: msg,
  });

  await db
    .prepare(
      caps.hasJobContinuationCols
        ? `UPDATE article_jobs
           SET status = ?, current_stage = 'dentalfy_submission',
               error_summary = ?, last_error_code = ?, completed_at = NULL,
               lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
           WHERE id = ?`
        : `UPDATE article_jobs
           SET status = ?, current_stage = 'dentalfy_submission',
               error_summary = ?, completed_at = NULL,
               lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now')
           WHERE id = ?`
    )
    .bind(...(caps.hasJobContinuationCols ? [targetStatus, msg.slice(0, 500), errCode, jobId] : [targetStatus, msg.slice(0, 500), jobId]))
    .run();

  await persistSubmissionEvidence(db, caps, jobId, {
    attemptId,
    endpoint: verification.endpointUsed || null,
    remotePostStatus: verification.post?.status || null,
    verificationStatus: targetStatus,
    verifiedAt: null,
    errorDetails: msg,
  });

  await emitStepEvent({
    db,
    jobId,
    stepKey: "dentalfy_submission",
    event: targetStatus === "submission_pending_verification" ? "SUBMISSION_VERIFICATION_INCONCLUSIVE" : "SUBMISSION_VERIFICATION_FAILED",
    level: targetStatus === "submission_pending_verification" ? "warn" : "error",
    errorCode: errCode,
    message: msg,
  });

  return {
    ok: true,
    jobId,
    previousStatus,
    status: targetStatus,
    verification,
    message: msg,
  };
}

export async function retryFeaturedImageForJob(
  env: WorkerEnv,
  jobId: string,
  options?: {
    forceNew?: boolean;
    externalImageFetch?: typeof fetch;
    adapterFactory?: AdapterFactory;
  }
): Promise<{
  ok: boolean;
  statusCode: number;
  jobId: string;
  postId?: string;
  coverImage?: string;
  coverImageAlt?: string;
  dentalfyMediaId?: string;
  inlineImagesCount?: number;
  preflight?: MediaUploadPreflightResult;
  imageDiagnostics?: ProviderImageDiagnostics[];
  imageWorkflow?: ImageWorkflowResult;
  remotePostUpdated?: boolean;
  uploadedToMedia?: boolean;
  endpointUsed?: string;
  message?: string;
  error?: string;
}> {
  const db = env.DB;
  const caps = await getSchemaCapabilities(db);
  const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
  if (!job) {
    return { ok: false, statusCode: 404, jobId, error: "Job not found" };
  }

  const settings = await db
    .prepare("SELECT dentalfy_base_url FROM automation_settings WHERE id = 'default'")
    .first<{ dentalfy_base_url?: string }>()
    .catch(() => null);
  const baseUrl = (env.DENTALFY_BASE_URL || settings?.dentalfy_base_url || "https://dentalfy.ir").replace(/\/+$/, "");

  const stepsRows = await db
    .prepare("SELECT step_name, output_json FROM job_steps WHERE job_id = ?")
    .bind(jobId)
    .all<{ step_name: string; output_json: string | null }>();

  let topicOut: Record<string, any> | null = null;
  let submissionOut: Record<string, any> | null = null;
  for (const row of stepsRows.results || []) {
    if (!row.output_json) continue;
    try {
      const parsed = JSON.parse(row.output_json);
      if (row.step_name === "topic_selection") topicOut = parsed;
      if (row.step_name === "dentalfy_submission") submissionOut = parsed;
    } catch {
      // ignore malformed step JSON
    }
  }

  const preflight = await checkDentalfyMediaUploadPreflight(env);
  if (caps.hasPhase3DiagnosticsCols) {
    await db
      .prepare("UPDATE article_jobs SET media_preflight_json = ? WHERE id = ?")
      .bind(JSON.stringify(preflight), jobId)
      .run()
      .catch(() => {});
  }
  if (!preflight.canUpload) {
    const failedPfWorkflow: ImageWorkflowResult = {
      status: "failed",
      enabled: true,
      queriesUsed: [],
      candidatesFound: 0,
      candidatesEvaluated: 0,
      dentalfyUrl: "",
      attempts: 0,
      durationMs: 0,
      errorCode: preflight.errorCode || "MEDIA_PREFLIGHT_FAILED",
      errorMessage: preflight.message,
      preflight,
      providerDiagnostics: [],
    };
    await db
      .prepare("UPDATE job_steps SET output_json = ?, updated_at = datetime('now') WHERE job_id = ? AND step_name = 'dentalfy_submission'")
      .bind(JSON.stringify({ ...(submissionOut || {}), imageWorkflow: failedPfWorkflow }), jobId)
      .run()
      .catch(() => {});
    await logJob(db, jobId, "warn", "image", `تلاش مجدد تصویر مسدود شد (پیش‌نیاز آپلود): ${preflight.message}`, {
      errorType: preflight.errorCode || "MEDIA_PREFLIGHT_FAILED",
    });
    return {
      ok: false,
      statusCode: 422,
      jobId,
      preflight,
      imageDiagnostics: [],
      imageWorkflow: failedPfWorkflow,
      remotePostUpdated: false,
      uploadedToMedia: false,
      error: preflight.message,
    };
  }

  let payload: Record<string, any> | null = null;
  if (job.article_payload_json) {
    try {
      payload = JSON.parse(String(job.article_payload_json));
    } catch {
      payload = null;
    }
  }

  let refs: VerifiedReference[] = [];
  if (Array.isArray(payload?.references)) {
    refs = payload.references;
  } else if (job.references_json) {
    try {
      const parsedRefs = JSON.parse(String(job.references_json));
      if (Array.isArray(parsedRefs)) refs = parsedRefs;
    } catch {
      refs = [];
    }
  }

  const title = String(payload?.title || job.title || topicOut?.title || job.requested_topic || "مقاله دندانپزشکی").trim();
  const headings: string[] = Array.isArray(payload?.content)
    ? payload.content
        .filter((b: any) => b?.type === "heading")
        .map((b: any) => (typeof b.value === "string" ? b.value : String(b.value?.text || "")))
        .filter(Boolean)
    : [];

  const smartQueries = await generateSmartImageQueriesWithAi({
    env,
    jobId,
    title,
    categoryName: String(payload?.category || job.category_name || topicOut?.categoryName || ""),
    subcategory: topicOut?.subcategory ? String(topicOut.subcategory) : undefined,
    headings,
    references: refs,
    adapterFactory: options?.adapterFactory,
  });

  const baseWorkflow = await acquireAndUploadFeaturedImage({
    env,
    jobId,
    title,
    categoryName: String(payload?.category || job.category_name || topicOut?.categoryName || ""),
    subcategory: topicOut?.subcategory ? String(topicOut.subcategory) : undefined,
    angle: topicOut?.angle ? String(topicOut.angle) : undefined,
    summary: String(payload?.summary || job.summary || ""),
    headings,
    tags: Array.isArray(payload?.tags) ? payload.tags.map(String) : [],
    seoKeywords: Array.isArray(payload?.seoKeywords) ? payload.seoKeywords.map(String) : [],
    references: refs,
    enableImages: true,
    ignoreExistingSameJobImage: Boolean(options?.forceNew),
    skipPreflightCheck: true,
    aiQueries: smartQueries.featuredQueries,
    adapterFactory: options?.adapterFactory,
    maxDurationMs: 25_000,
    externalFetchFn: options?.externalImageFetch,
  });

  let mergedDiagnostics = [...(baseWorkflow.providerDiagnostics || [])];
  let imageWorkflow: ImageWorkflowResult = {
    ...baseWorkflow,
    preflight,
    providerDiagnostics: mergedDiagnostics,
  };

  if (caps.hasPhase3DiagnosticsCols) {
    await db
      .prepare("UPDATE article_jobs SET image_diagnostics_json = ? WHERE id = ?")
      .bind(JSON.stringify(mergedDiagnostics), jobId)
      .run()
      .catch(() => {});
  }

  const mergedSubmissionOut = {
    ...(submissionOut && typeof submissionOut === "object" ? submissionOut : {}),
    imageWorkflow,
  };
  await db
    .prepare("UPDATE job_steps SET output_json = ?, updated_at = datetime('now') WHERE job_id = ? AND step_name = 'dentalfy_submission'")
    .bind(JSON.stringify(mergedSubmissionOut), jobId)
    .run()
    .catch(() => {});

  if (imageWorkflow.status !== "uploaded" && imageWorkflow.status !== "reused_existing") {
    const errMsg = imageWorkflow.errorMessage || "یافتن یا آپلود تصویر شاخص ناموفق بود.";
    await logJob(db, jobId, "warn", "image", `تلاش مجدد تصویر شاخص ناموفق بود: ${errMsg}`, {
      errorType: imageWorkflow.errorCode || "IMAGE_WORKFLOW_FAILED",
    });
    return {
      ok: false,
      statusCode: 422,
      jobId,
      preflight,
      imageDiagnostics: mergedDiagnostics,
      imageWorkflow,
      remotePostUpdated: false,
      uploadedToMedia: false,
      error: errMsg,
    };
  }

  const urlCheck = validateUploadedDentalfyMediaUrl(
    imageWorkflow.dentalfyUrl,
    baseUrl,
    imageWorkflow.selectedSourceUrl
  );
  if (!urlCheck.ok) {
    const failedWorkflow: ImageWorkflowResult = {
      ...imageWorkflow,
      status: "failed",
      dentalfyUrl: "",
      errorCode: "IMAGE_URL_VALIDATION_FAILED",
      errorMessage: urlCheck.error,
    };
    await db
      .prepare("UPDATE job_steps SET output_json = ?, updated_at = datetime('now') WHERE job_id = ? AND step_name = 'dentalfy_submission'")
      .bind(JSON.stringify({ ...(submissionOut || {}), imageWorkflow: failedWorkflow }), jobId)
      .run()
      .catch(() => {});
    return {
      ok: false,
      statusCode: 422,
      jobId,
      preflight,
      imageDiagnostics: mergedDiagnostics,
      imageWorkflow: failedWorkflow,
      remotePostUpdated: false,
      uploadedToMedia: false,
      error: urlCheck.error,
    };
  }

  const finalCoverUrl = urlCheck.resolvedUrl;
  const finalCoverAlt = imageWorkflow.altText || title;

  // Also resolve any remaining inline image_slot placeholders in payload.content
  let updatedContentBlocks: DentalfyBlock[] | undefined;
  let contentChangedForInline = false;
  if (Array.isArray(payload?.content) && payload.content.length > 0) {
    const rawContentBlocks = payload.content as DentalfyBlock[];
    const pendingSlots = extractImageSlotsFromBlocks(rawContentBlocks);
    if (pendingSlots.length > 0) {
      contentChangedForInline = true;
      const usedHashes = new Set<string>(imageWorkflow.sha256 ? [imageWorkflow.sha256] : []);
      const usedUrls = new Set<string>(imageWorkflow.selectedSourceUrl ? [imageWorkflow.selectedSourceUrl] : []);
      const resolvedSlotMap: Record<string, DentalfyBlock> = {};
      for (const slot of pendingSlots.slice(0, 3)) {
        const secHeading = findSectionHeadingForBlockIndex(rawContentBlocks, slot.blockIndex);
        const slotRes = await resolveSingleInlineImageSlot({
          env,
          jobId,
          articleTitle: title,
          sectionHeading: secHeading,
          slot: { id: slot.blockId, query: slot.query, altFa: slot.altFa, captionFa: slot.captionFa },
          preferredQueries: smartQueries.sectionQueries?.[secHeading],
          excludeHashes: usedHashes,
          excludeUrls: usedUrls,
          skipPreflightCheck: true,
          maxDurationMs: 10_000,
          externalFetchFn: options?.externalImageFetch,
          adapterFactory: options?.adapterFactory,
        });
        mergedDiagnostics = mergeProviderImageDiagnosticsList(
          mergedDiagnostics,
          slotRes.imageWorkflow.providerDiagnostics || []
        );
        if (slotRes.resolved && slotRes.block) {
          resolvedSlotMap[slot.blockId] = slotRes.block;
          if (slotRes.sha256) usedHashes.add(slotRes.sha256);
          if (slotRes.sourceUrl) usedUrls.add(slotRes.sourceUrl);
        }
      }
      const mapped = rawContentBlocks.map((b) =>
        b && b.type === "image_slot" && b.id && resolvedSlotMap[b.id] ? resolvedSlotMap[b.id] : b
      );
      const { blocks: stripped } = stripUnresolvedImageSlots(mapped);
      const norm = normalizeAndValidateDentalfyContent(stripped, { allowEmpty: false, allowImageSlots: false });
      updatedContentBlocks = norm.ok ? norm.blocks : stripped;
      imageWorkflow = { ...imageWorkflow, providerDiagnostics: mergedDiagnostics };
    }
  }

  const finalBlocksForCount = updatedContentBlocks || (Array.isArray(payload?.content) ? (payload.content as DentalfyBlock[]) : []);
  const inlineImagesCount = finalBlocksForCount.filter((b) => b?.type === "image").length;

  const postId = job.dentalfy_post_id ? String(job.dentalfy_post_id).trim() : "";

  if (postId) {
    try {
      const remoteRes = await updateDentalfyPostCoverImage(env, {
        postId,
        coverImage: finalCoverUrl,
        coverImageAlt: finalCoverAlt,
        ...(contentChangedForInline && updatedContentBlocks ? { content: updatedContentBlocks } : {}),
        slug: payload?.slug || (job.slug ? String(job.slug) : undefined),
        title,
        remoteStatus: job.remote_post_status
          ? String(job.remote_post_status)
          : job.requested_submission_status
          ? String(job.requested_submission_status)
          : undefined,
        articlePayload: payload,
      });

      if (payload) {
        const updatedPayload = {
          ...payload,
          ...(contentChangedForInline && updatedContentBlocks ? { content: updatedContentBlocks } : {}),
          coverImage: finalCoverUrl,
          coverImageAlt: finalCoverAlt,
        };
        await db
          .prepare("UPDATE article_jobs SET article_payload_json = ?, enable_images = 1, updated_at = datetime('now') WHERE id = ?")
          .bind(JSON.stringify(updatedPayload), jobId)
          .run();
      } else {
        await db
          .prepare("UPDATE article_jobs SET enable_images = 1, updated_at = datetime('now') WHERE id = ?")
          .bind(jobId)
          .run();
      }

      if (caps.hasPhase3DiagnosticsCols) {
        await db
          .prepare("UPDATE article_jobs SET image_diagnostics_json = ?, inline_images_count = ? WHERE id = ?")
          .bind(JSON.stringify(mergedDiagnostics), inlineImagesCount, jobId)
          .run()
          .catch(() => {});
      }

      await recordActivityLog(db, {
        severity: "SUCCESS",
        category: "image",
        action: "article_featured_image_repaired",
        description: `تصویر شاخص مقاله «${title}» با موفقیت آپلود و روی مقاله دنتالفای (${postId}) ثبت شد.`,
        status: "success",
        jobId,
        articleId: postId,
        details: {
          endpointUsed: remoteRes.endpointUsed,
          dentalfyMediaId: imageWorkflow.dentalfyMediaId,
          dentalfyUrl: finalCoverUrl,
          provider: imageWorkflow.selectedProvider,
          inlineImagesCount,
        },
      }).catch(() => {});

      await logJob(
        db,
        jobId,
        "info",
        "image",
        `تصویر شاخص با موفقیت آپلود و روی مقاله منتشرشده/ثبت‌شده (${postId}) متصل شد (${remoteRes.endpointUsed}).`,
        { details: { dentalfyUrl: finalCoverUrl, mediaId: imageWorkflow.dentalfyMediaId, inlineImagesCount } }
      );

      return {
        ok: true,
        statusCode: 200,
        jobId,
        postId,
        coverImage: finalCoverUrl,
        coverImageAlt: finalCoverAlt,
        dentalfyMediaId: imageWorkflow.dentalfyMediaId,
        inlineImagesCount,
        preflight,
        imageDiagnostics: mergedDiagnostics,
        imageWorkflow,
        remotePostUpdated: true,
        uploadedToMedia: true,
        endpointUsed: remoteRes.endpointUsed,
        message: "تصویر شاخص با موفقیت آپلود و روی مقاله دنتالفای ثبت شد.",
      };
    } catch (err: any) {
      const errMsg = redactSensitiveString(String(err?.message || err || "خطا در به‌روزرسانی مقاله دنتالفای"));
      const httpStatus = err instanceof DentalfyClientError && err.status ? err.status : 502;
      await recordActivityLog(db, {
        severity: "ERROR",
        category: "image",
        action: "article_featured_image_remote_update_failed",
        description: `تصویر شاخص در رسانه آپلود شد اما اتصال آن به مقاله دنتالفای (${postId}) ناموفق بود: ${errMsg}`,
        status: "failed",
        jobId,
        articleId: postId,
        errorCode: "REMOTE_POST_IMAGE_UPDATE_FAILED",
        details: {
          dentalfyUrl: finalCoverUrl,
          dentalfyMediaId: imageWorkflow.dentalfyMediaId,
          endpoint: err instanceof DentalfyClientError ? err.endpoint : undefined,
        },
      }).catch(() => {});

      await logJob(db, jobId, "error", "image", `اتصال تصویر به مقاله دنتالفای ناموفق بود: ${errMsg}`, {
        errorType: "REMOTE_POST_IMAGE_UPDATE_FAILED",
      });

      return {
        ok: false,
        statusCode: httpStatus >= 400 ? httpStatus : 502,
        jobId,
        postId,
        coverImage: finalCoverUrl,
        coverImageAlt: finalCoverAlt,
        dentalfyMediaId: imageWorkflow.dentalfyMediaId,
        inlineImagesCount,
        preflight,
        imageDiagnostics: mergedDiagnostics,
        imageWorkflow,
        remotePostUpdated: false,
        uploadedToMedia: true,
        error: `تصویر در کتابخانه رسانه دنتالفای آپلود شد، اما به‌روزرسانی مقاله ناموفق بود: ${errMsg}`,
      };
    }
  }

  // No remote Dentalfy post yet — save coverImage (and any resolved inline images) into D1 payload so upcoming submission attaches them
  if (payload) {
    const updatedPayload = {
      ...payload,
      ...(contentChangedForInline && updatedContentBlocks ? { content: updatedContentBlocks } : {}),
      coverImage: finalCoverUrl,
      coverImageAlt: finalCoverAlt,
    };
    await db
      .prepare("UPDATE article_jobs SET article_payload_json = ?, enable_images = 1, updated_at = datetime('now') WHERE id = ?")
      .bind(JSON.stringify(updatedPayload), jobId)
      .run();
  } else {
    await db
      .prepare("UPDATE article_jobs SET enable_images = 1, updated_at = datetime('now') WHERE id = ?")
      .bind(jobId)
      .run();
  }

  if (caps.hasPhase3DiagnosticsCols) {
    await db
      .prepare("UPDATE article_jobs SET image_diagnostics_json = ?, inline_images_count = ? WHERE id = ?")
      .bind(JSON.stringify(mergedDiagnostics), inlineImagesCount, jobId)
      .run()
      .catch(() => {});
  }

  await logJob(
    db,
    jobId,
    "info",
    "image",
    `تصویر شاخص با موفقیت آپلود شد و آماده ارسال به همراه مقاله است (${imageWorkflow.dentalfyMediaId || finalCoverUrl}).`
  );

  return {
    ok: true,
    statusCode: 200,
    jobId,
    coverImage: finalCoverUrl,
    coverImageAlt: finalCoverAlt,
    dentalfyMediaId: imageWorkflow.dentalfyMediaId,
    inlineImagesCount,
    preflight,
    imageDiagnostics: mergedDiagnostics,
    imageWorkflow,
    remotePostUpdated: false,
    uploadedToMedia: true,
    message: "تصویر شاخص با موفقیت تهیه و آپلود شد و برای ارسال مقاله آماده است.",
  };
}

/**
 * Reopens a needs_review / failed_quality_threshold job for targeted expansion & reserve
 * section drafting while preserving already drafted primary sections, then re-queues at drafting.
 */
export async function prepareJobForExpansionRetry(
  db: D1DatabaseLike,
  jobId: string,
  options?: { now?: Date }
): Promise<
  | { ok: true; jobId: string; expansionRetryCount: number; queueId: string | null }
  | { ok: false; statusCode: number; error: string }
> {
  const job = await db.prepare("SELECT * FROM article_jobs WHERE id = ?").bind(jobId).first<Record<string, any>>();
  if (!job) return { ok: false, statusCode: 404, error: "Job not found" };
  if (["completed", "submitted", "cancelled"].includes(String(job.status))) {
    return { ok: false, statusCode: 409, error: "Completed, submitted, or cancelled jobs cannot be re-expanded" };
  }

  const caps = await getSchemaCapabilities(db);
  const nowIso = (options?.now || new Date()).toISOString();
  await cancelJobContinuations(db, jobId, "superseded_by_expansion_retry");

  // Reopen drafting checkpoint with reserveEvaluated = false so reserve extraSections can be drafted
  const draftStep = await db
    .prepare("SELECT input_json FROM job_steps WHERE job_id = ? AND step_name = 'drafting'")
    .bind(jobId)
    .first<{ input_json: string | null }>()
    .catch(() => null);
  const rawCp = draftStep?.input_json || (caps.hasLongArticleCols ? job.section_progress_json : null);
  if (rawCp) {
    try {
      const parsed = JSON.parse(String(rawCp));
      if (parsed && typeof parsed === "object") {
        parsed.reserveEvaluated = false;
        const updatedCp = JSON.stringify(parsed);
        await db
          .prepare("UPDATE job_steps SET input_json = ?, updated_at = ? WHERE job_id = ? AND step_name = 'drafting'")
          .bind(updatedCp, nowIso, jobId)
          .run()
          .catch(() => {});
        if (caps.hasLongArticleCols) {
          await db
            .prepare("UPDATE article_jobs SET section_progress_json = ? WHERE id = ?")
            .bind(updatedCp, jobId)
            .run()
            .catch(() => {});
        }
      }
    } catch {
      // ignore malformed checkpoint
    }
  }

  const stepsToReopen = [
    "drafting",
    "independent_review",
    "revision",
    "reference_check",
    "duplicate_check",
    "quality_evaluation",
    "dentalfy_submission",
  ];
  for (const stepName of stepsToReopen) {
    await db
      .prepare(
        caps.hasStepVisibilityCols
          ? `UPDATE job_steps
             SET status = 'pending', execution_state = 'queued', error_message = NULL, error_code = NULL, waiting_reason = NULL, output_json = NULL, updated_at = ?
             WHERE job_id = ? AND step_name = ?`
          : `UPDATE job_steps
             SET status = 'pending', error_message = NULL, output_json = NULL
             WHERE job_id = ? AND step_name = ?`
      )
      .bind(...(caps.hasStepVisibilityCols ? [nowIso, jobId, stepName] : [jobId, stepName]))
      .run()
      .catch(() => {});
  }

  const nextRetryCount = Number(job.expansion_retry_count || 0) + 1;
  await db
    .prepare(
      `UPDATE article_jobs
       SET status = 'queued',
           current_stage = 'drafting',
           error_summary = NULL,
           ${caps.hasAuditGapsCols ? "needs_review_reason = NULL, needs_review_at = NULL," : ""}
           ${caps.hasMasterFixCols ? "expansion_retry_count = ?," : ""}
           ${caps.hasJobContinuationCols ? "pause_reason = NULL, last_error_code = NULL, continuation_hop = 0," : ""}
           lease_owner = NULL,
           lease_expires_at = NULL,
           execution_id = NULL,
           worker_id = NULL,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(...(caps.hasMasterFixCols ? [nextRetryCount, jobId] : [jobId]))
    .run();

  const queueId = await enqueueContinuationRecord(db, caps, {
    jobId,
    stepName: "drafting",
    triggerSource: "expansion_retry",
    hop: 1,
  });

  await emitStepEvent({
    db,
    jobId,
    stepKey: "drafting",
    event: "job_resumed",
    message: `Job reopened for content expansion retry #${nextRetryCount}`,
    details: { queueId, expansionRetryCount: nextRetryCount },
  });

  return { ok: true, jobId, expansionRetryCount: nextRetryCount, queueId };
}


