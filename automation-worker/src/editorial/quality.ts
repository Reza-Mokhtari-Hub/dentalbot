import type { DentalfyBlock, QualityWeights, VerifiedReference } from "../types.ts";

export interface QualityEvaluationInput {
  title: string;
  summary: string;
  category: string;
  blocks: DentalfyBlock[];
  references: VerifiedReference[];
  expectedVerifiedRefs: VerifiedReference[];
  seoTitle?: string;
  seoDescription?: string;
  weights: QualityWeights;
  threshold: number;
  aiRubricScores?: Partial<QualityWeights>;
  aiReviewerSummary?: string;
  aiRevisionNotes?: string[];
}

export interface QualityAuditResult {
  overallScore: number;
  passed: boolean;
  thresholdUsed: number;
  dimensions: QualityWeights;
  safetyFlags: string[];
  verifiedReferencesCount: number;
  unverifiedReferencesCount: number;
  persianRatio: number;
  wordCount: number;
  reviewerSummary: string;
  revisionNotes: string[];
}

const HIGH_RISK_KEYWORDS = [
  "دوز", "dosage", "میلی‌گرم", "mg", "آنتی‌بیوتیک", "antibiotic", "آموکسی‌سیلین", "کلیندامایسین",
  "جراحی", "surgery", "ایمپلنت", "implant", "سینوس لیفت", "کودک", "اطفال", "pediatric", "اورژانس", "emergency",
  "آنافیلاکسی", "بیهوشی", "بی‌حسی", "اپینفرین", "epinephrine", "بارداری", "pregnancy",
];

export function extractTextFromBlocks(blocks: DentalfyBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (!b || b.value == null) continue;
    if (typeof b.value === "string") {
      parts.push(b.value);
    } else if (typeof b.value === "object") {
      const v = b.value as Record<string, any>;
      if (v.text) parts.push(String(v.text));
      if (v.title) parts.push(String(v.title));
      if (v.caption) parts.push(String(v.caption));
      if (v.code) parts.push(String(v.code));
      if (v.question) parts.push(String(v.question));
      if (Array.isArray(v.items)) {
        parts.push(v.items.map((i: any) => (typeof i === "string" ? i : JSON.stringify(i))).join(" "));
      }
    }
  }
  return parts.join(" ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

export function computePersianCharacterRatio(text: string): number {
  const letters = text.match(/[\p{L}]/gu) || [];
  if (letters.length === 0) return 0;
  const persianLetters = text.match(/[\u0600-\u06FF]/g) || [];
  return persianLetters.length / letters.length;
}

export function detectHighRiskDentalTopics(text: string): string[] {
  const lower = text.toLowerCase();
  const flags: string[] = [];
  for (const kw of HIGH_RISK_KEYWORDS) {
    if (lower.includes(kw)) {
      flags.push(kw);
    }
  }
  return Array.from(new Set(flags));
}

export function validateSubmittedReferences(
  submittedRefs: Array<{ title: string; doi?: string; pmid?: string; url?: string }>,
  verifiedPool: VerifiedReference[]
): { verifiedCount: number; unverifiedCount: number; unverifiedTitles: string[] } {
  const validDois = new Set(verifiedPool.map((r) => (r.doi || "").toLowerCase()).filter(Boolean));
  const validPmids = new Set(verifiedPool.map((r) => (r.pmid || "").trim()).filter(Boolean));
  const validTitles = new Set(verifiedPool.map((r) => r.title.toLowerCase().slice(0, 60)));

  let verifiedCount = 0;
  let unverifiedCount = 0;
  const unverifiedTitles: string[] = [];

  for (const ref of submittedRefs) {
    const doiMatch = ref.doi && validDois.has(ref.doi.toLowerCase().trim());
    const pmidMatch = ref.pmid && validPmids.has(ref.pmid.trim());
    const titleMatch = ref.title && validTitles.has(ref.title.toLowerCase().slice(0, 60));

    // Reject fabricated DOI syntax outright
    if (ref.doi && !/^10\.\d{4,9}\/[-._;()/:A-Z0-9]+$/i.test(ref.doi.trim())) {
      unverifiedCount++;
      unverifiedTitles.push(ref.title || ref.doi);
      continue;
    }

    if (doiMatch || pmidMatch || (titleMatch && !ref.doi && !ref.pmid)) {
      verifiedCount++;
    } else {
      unverifiedCount++;
      unverifiedTitles.push(ref.title || ref.doi || ref.pmid || "Unknown reference");
    }
  }

  return { verifiedCount, unverifiedCount, unverifiedTitles };
}

/**
 * Computes deterministic + rubric-grounded 8-dimension quality score.
 * Never falsifies scores: missing citations, fake DOIs, poor Persian RTL formatting,
 * or repetitive/thin content penalize the score transparently.
 */
export function evaluateArticleQuality(input: QualityEvaluationInput): QualityAuditResult {
  const fullText = `${input.title} ${input.summary} ${extractTextFromBlocks(input.blocks)}`;
  const words = fullText.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const persianRatio = computePersianCharacterRatio(fullText);

  const headingsCount = input.blocks.filter((b) => b.type === "heading").length;
  const hasChecklistOrTable = input.blocks.some((b) => {
    if (b.type === "list") return true;
    if (b.type !== "html") return false;
    const rawHtml =
      typeof b.value === "string"
        ? b.value
        : typeof (b.value as any)?.code === "string"
        ? String((b.value as any).code)
        : JSON.stringify(b.value || "");
    return /<table|<ul|<ol/i.test(rawHtml);
  });

  const refValidation = validateSubmittedReferences(input.references, input.expectedVerifiedRefs);
  const safetyHits = detectHighRiskDentalTopics(fullText);
  const safetyFlags: string[] = [];
  if (safetyHits.length > 0) {
    safetyFlags.push(`High-risk clinical topic detected (${safetyHits.slice(0, 4).join(", ")}) — mandatory human specialist review recommended.`);
  }
  if (refValidation.unverifiedCount > 0) {
    safetyFlags.push(`${refValidation.unverifiedCount} unverified or mismatched citation(s) detected and flagged.`);
  }

  // Deterministic baseline guards so AI reviewer cannot inflate weak drafts
  const refPenalty =
    input.references.length === 0
      ? 35
      : refValidation.unverifiedCount > 0
        ? Math.min(40, refValidation.unverifiedCount * 15)
        : 0;
  const structureScoreDet = Math.min(100, headingsCount * 18 + (hasChecklistOrTable ? 20 : 0) + (wordCount >= 450 ? 25 : 5));
  const persianScoreDet = persianRatio >= 0.65 ? 95 : persianRatio >= 0.45 ? 75 : 40;
  const seoScoreDet =
    (input.seoTitle && input.seoTitle.length >= 15 ? 45 : 20) +
    (input.seoDescription && input.seoDescription.length >= 50 ? 45 : 20) +
    (headingsCount >= 3 ? 10 : 0);

  // Detect repetition via unique token ratio
  const uniqueTokens = new Set(words.map((w) => w.toLowerCase()));
  const lexicalDiversity = wordCount > 0 ? uniqueTokens.size / wordCount : 0;
  const repetitionPenalty = wordCount > 200 && lexicalDiversity < 0.28 ? 25 : 0;

  const ai = input.aiRubricScores || {};
  const clamp = (n: number | undefined, fallback: number) =>
    Math.max(0, Math.min(100, typeof n === "number" && Number.isFinite(n) ? n : fallback));

  const dimensions: QualityWeights = {
    scientificAccuracy: Math.max(0, clamp(ai.scientificAccuracy, 82) - refPenalty),
    practicalUsefulness: clamp(ai.practicalUsefulness, wordCount >= 450 ? 84 : 60),
    originality: Math.max(0, clamp(ai.originality, 85) - repetitionPenalty),
    completeness: clamp(ai.completeness, wordCount >= 500 ? 84 : 58),
    educationalClarity: clamp(ai.educationalClarity, 84),
    logicalStructure: Math.round((clamp(ai.logicalStructure, structureScoreDet) + structureScoreDet) / 2),
    persianQuality: Math.round((clamp(ai.persianQuality, persianScoreDet) + persianScoreDet) / 2),
    seoQuality: Math.round((clamp(ai.seoQuality, seoScoreDet) + seoScoreDet) / 2),
  };

  const w = input.weights;
  const totalWeight =
    w.scientificAccuracy +
    w.practicalUsefulness +
    w.originality +
    w.completeness +
    w.educationalClarity +
    w.logicalStructure +
    w.persianQuality +
    w.seoQuality;

  const weightedSum =
    dimensions.scientificAccuracy * w.scientificAccuracy +
    dimensions.practicalUsefulness * w.practicalUsefulness +
    dimensions.originality * w.originality +
    dimensions.completeness * w.completeness +
    dimensions.educationalClarity * w.educationalClarity +
    dimensions.logicalStructure * w.logicalStructure +
    dimensions.persianQuality * w.persianQuality +
    dimensions.seoQuality * w.seoQuality;

  const overallScore = totalWeight > 0 ? Number((weightedSum / totalWeight).toFixed(1)) : 0;
  const passed =
    overallScore >= input.threshold &&
    refValidation.unverifiedCount === 0 &&
    persianRatio >= 0.35 &&
    wordCount >= 250;

  const revisionNotes = [...(input.aiRevisionNotes || [])];
  if (input.references.length === 0) {
    revisionNotes.push("No verified scientific references included.");
  }
  if (refValidation.unverifiedCount > 0) {
    revisionNotes.push(`Remove or verify unverified citations: ${refValidation.unverifiedTitles.join(", ")}`);
  }
  if (persianRatio < 0.45) {
    revisionNotes.push("Persian language ratio is below threshold for fa-IR clinical articles.");
  }
  if (wordCount < 300) {
    revisionNotes.push("Article body is too short for meaningful clinical education.");
  }

  return {
    overallScore,
    passed,
    thresholdUsed: input.threshold,
    dimensions,
    safetyFlags,
    verifiedReferencesCount: refValidation.verifiedCount,
    unverifiedReferencesCount: refValidation.unverifiedCount,
    persianRatio: Number(persianRatio.toFixed(3)),
    wordCount,
    reviewerSummary:
      input.aiReviewerSummary ||
      (passed
        ? "Article passed structured quality, citation verification, and Persian structure evaluation."
        : "Article did not meet minimum quality or citation verification threshold."),
    revisionNotes,
  };
}
