import type { DentalfyBlock, QualityWeights, VerifiedReference } from "../types.ts";

export type QualityDimensionKey = keyof QualityWeights;

export type IssueSeverity = "minor" | "moderate" | "serious" | "critical";

export type DetectedScoreScale =
  | "percentage_0_100"
  | "fractional_0_1"
  | "scale_0_10"
  | "weighted_share"
  | "mixed_or_malformed"
  | "deterministic_fallback";

export interface DimensionRawInput {
  score?: unknown;
  actualScore?: unknown;
  explanation?: string;
  evidence?: string;
  recommendation?: string;
}

export interface QualityEvaluationInput {
  title: string;
  summary: string;
  category: string;
  targetAudience?: string;
  blocks: DentalfyBlock[];
  references: VerifiedReference[];
  expectedVerifiedRefs: VerifiedReference[];
  seoTitle?: string;
  seoDescription?: string;
  weights: QualityWeights;
  threshold: number;
  aiRubricScores?: Partial<Record<QualityDimensionKey, unknown>> & {
    __normalized0To100?: boolean;
    scale?: "0-100" | "0-10" | "0-1" | "weighted";
  };
  aiDimensionDetails?: Partial<Record<QualityDimensionKey, DimensionRawInput>>;
  aiReportedOverallScore?: unknown;
  aiReviewerSummary?: string;
  aiRevisionNotes?: string[];
  aiUnsupportedClaims?: string[];
  aiPersianIssues?: string[];
  aiSeoIssues?: string[];
  aiCriticalFailures?: string[];
  aiModerateIssues?: string[];
  aiMinorImprovements?: string[];
  wasRevisedAfterReview?: boolean;
  aiReportedFreshPostRevision?: boolean;
}

export interface DimensionPenalty {
  code: string;
  severity: IssueSeverity;
  pointsDeducted: number;
  reason: string;
}

export interface DimensionBreakdownItem {
  dimension: QualityDimensionKey;
  labelFa: string;
  maxScore: 100;
  actualScore: number;
  rawAiScore: number | null;
  deterministicScore: number | null;
  weight: number;
  normalizedWeightPercent: number;
  weightedContribution: number;
  explanation: string;
  evidence: string;
  recommendation: string;
  penaltiesApplied: DimensionPenalty[];
}

export interface CategorizedQualityIssue {
  severity: IssueSeverity;
  dimension: QualityDimensionKey;
  message: string;
  evidence?: string;
  recommendation?: string;
  pointsDeducted: number;
}

export interface NormalizationDiagnostics {
  detectedScale: DetectedScoreScale;
  normalizationCount: number;
  rawInputSnapshot: Record<string, unknown>;
  normalizedScores: Partial<Record<QualityDimensionKey, number>>;
  missingOrMalformedDimensions: QualityDimensionKey[];
  contradictionDetected: boolean;
  aiReportedOverallScore: number | null;
  warnings: string[];
  __normalized0To100: true;
}

export interface QualityAuditResult {
  overallScore: number;
  passed: boolean;
  thresholdUsed: number;
  dimensions: QualityWeights;
  dimensionBreakdown: DimensionBreakdownItem[];
  categorizedIssues: CategorizedQualityIssue[];
  criticalFailures: string[];
  gateFailureReasons: string[];
  normalization: NormalizationDiagnostics;
  evaluatorMode: "ai_plus_deterministic" | "deterministic_fallback";
  safetyFlags: string[];
  verifiedReferencesCount: number;
  unverifiedReferencesCount: number;
  persianRatio: number;
  wordCount: number;
  reviewerSummary: string;
  revisionNotes: string[];
}

export const QUALITY_DIMENSION_ORDER: QualityDimensionKey[] = [
  "scientificAccuracy",
  "practicalUsefulness",
  "originality",
  "completeness",
  "educationalClarity",
  "logicalStructure",
  "persianQuality",
  "seoQuality",
];

export const QUALITY_DIMENSION_LABELS_FA: Record<QualityDimensionKey, string> = {
  scientificAccuracy: "دقت علمی و استناد بالینی",
  practicalUsefulness: "کاربرد عملی و بالینی",
  originality: "اصالت محتوا و عمق تحلیلی",
  completeness: "جامعیت و پوشش کامل موضوع",
  educationalClarity: "وضوح آموزشی و تبیین مفاهیم",
  logicalStructure: "ساختار منطقی و خوانایی",
  persianQuality: "کیفیت نگارش علمی فارسی",
  seoQuality: "ساختار سئو و متادیتا",
};

const HIGH_RISK_KEYWORDS = [
  "دوز", "dosage", "میلی‌گرم", "mg", "آنتی‌بیوتیک", "antibiotic", "آموکسی‌سیلین", "کلیندامایسین",
  "جراحی", "surgery", "ایمپلنت", "implant", "سینوس لیفت", "کودک", "اطفال", "pediatric", "اورژانس", "emergency",
  "آنافیلاکسی", "بیهوشی", "بی‌حسی", "اپینفرین", "epinephrine", "بارداری", "pregnancy",
];

const DENTAL_TERMINOLOGY_PATTERNS: Array<{
  canonical: string;
  variants: RegExp[];
}> = [
  {
    canonical: "تحلیل ریشه / رزورپشن ریشه (Root Resorption)",
    variants: [/تحلیل\s+ریشه/i, /رزورپشن\s+ریشه/i, /جذب\s+ریشه/i, /root\s+resorption/i],
  },
  {
    canonical: "انکوریج (Anchorage)",
    variants: [/انکوریج/i, /anchorage/i, /تکیه‌گاه/i],
  },
  {
    canonical: "درمان ریشه / اندودنتیکس (Endodontics)",
    variants: [/درمان\s+ریشه/i, /اندودنتیکس/i, /عصب‌?کشی/i, /endodontic/i],
  },
  {
    canonical: "ایزولاسیون با رابردم (Rubber Dam)",
    variants: [/رابردم/i, /ایزولاسیون/i, /rubber\s+dam/i],
  },
  {
    canonical: "باندینگ و اچینگ (Bonding / Etching)",
    variants: [/باندینگ/i, /اچینگ/i, /لایه\s+هیبرید/i, /hybrid\s+layer/i],
  },
  {
    canonical: "اکلوژن (Occlusion)",
    variants: [/اکلوژن/i, /اكلوژن/i, /اکلوزال/i, /occlusion/i],
  },
  {
    canonical: "استئواینتگریشن (Osseointegration)",
    variants: [/استئواینتگریشن/i, /اسئواینتگریشن/i, /osseointegration/i],
  },
  {
    canonical: "پالپیت (Pulpitis)",
    variants: [/پالپیت/i, /التهاب\s+پالپ/i, /pulpitis/i],
  },
  {
    canonical: "پریودنتیت (Periodontitis)",
    variants: [/پریودنتیت/i, /التهاب\s+پریودنتال/i, /periodontitis/i],
  },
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

/**
 * Computes Persian script ratio across prose words while tolerating standard
 * bilingual dental parenthetical equivalents like `(Root Resorption)` or `(CBCT)`
 * and DOI/PMID strings so well-written academic Persian articles are not penalized.
 */
export function computePersianCharacterRatio(text: string): number {
  const cleanedForProse = String(text || "")
    // Strip standard parenthetical Latin medical glossary tags: e.g. (Root Resorption), (NaOCl 5.25%)
    .replace(/\(\s*[A-Za-z0-9][A-Za-z0-9\s.,/%+\-:]{1,60}\)/g, " ")
    // Strip URLs / DOIs if present
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b10\.\d{4,9}\/\S+/gi, " ");

  const proseLetters = cleanedForProse.match(/[\p{L}]/gu) || [];
  const rawLetters = String(text || "").match(/[\p{L}]/gu) || [];
  const letters = proseLetters.length >= 10 ? proseLetters : rawLetters;
  if (letters.length === 0) return 0;
  const persianLetters = (proseLetters.length >= 10 ? cleanedForProse : String(text || "")).match(/[\u0600-\u06FF]/g) || [];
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

function toAsciiDigits(str: string): string {
  return str
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
}

function parseFiniteNumeric(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    let trimmed = toAsciiDigits(value).trim().replace(/%$/, "").trim();
    const slashMatch = /^([+-]?\d+(?:\.\d+)?)\s*\/\s*(100|10|1)$/.exec(trimmed);
    if (slashMatch) {
      trimmed = slashMatch[1];
    }
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if ("score" in obj) return parseFiniteNumeric(obj.score);
    if ("actualScore" in obj) return parseFiniteNumeric(obj.actualScore);
    if ("value" in obj) return parseFiniteNumeric(obj.value);
  }
  return null;
}

function clampScore(n: number): number {
  return Number(Math.max(0, Math.min(100, n)).toFixed(1));
}

export function analyzeDentalTerminology(fullText: string): {
  recognizedTerms: string[];
  definedTermsCount: number;
  hasInlineDefinitions: boolean;
} {
  const recognizedTerms: string[] = [];
  for (const entry of DENTAL_TERMINOLOGY_PATTERNS) {
    if (entry.variants.some((rx) => rx.test(fullText))) {
      recognizedTerms.push(entry.canonical);
    }
  }
  // Inline definition cues in Persian scientific prose
  const definitionCues = [
    /\([A-Za-z][A-Za-z\s\-]{2,45}\)/g,
    /فرایندی\s+است\s+که/g,
    /به\s+معنای/g,
    /عبارت\s+است\s+از/g,
    /تعریف\s+می‌?شود/g,
    /شامل\s+/g,
    /اطلاق\s+می‌?شود/g,
  ];
  let definedTermsCount = 0;
  for (const cue of definitionCues) {
    const matches = fullText.match(cue);
    if (matches) definedTermsCount += matches.length;
  }
  return {
    recognizedTerms,
    definedTermsCount,
    hasInlineDefinitions: definedTermsCount >= 1,
  };
}

/**
 * Normalizes AI-provided 8-dimension quality scores ONCE and strictly into [0, 100].
 * Prevents fractional (0-1), 10-point (0-10), weighted-share (sum=100), double-normalized (>100),
 * or malformed/missing AI rubric outputs from silently collapsing scores to ~15/100.
 */
export function normalizeQualityRubricScores(params: {
  rawRubricScores?: unknown;
  rawDimensionDetails?: unknown;
  aiReportedOverallScore?: unknown;
  weights: QualityWeights;
  alreadyNormalized?: boolean;
  explicitScale?: "0-100" | "0-10" | "0-1" | "weighted";
}): NormalizationDiagnostics {
  const rawObj: Record<string, unknown> =
    params.rawRubricScores && typeof params.rawRubricScores === "object"
      ? { ...(params.rawRubricScores as Record<string, unknown>) }
      : {};
  const detailObj: Record<string, unknown> =
    params.rawDimensionDetails && typeof params.rawDimensionDetails === "object"
      ? { ...(params.rawDimensionDetails as Record<string, unknown>) }
      : {};

  // Guard against double normalization
  const isAlreadyNormalized =
    Boolean(params.alreadyNormalized) ||
    rawObj.__normalized0To100 === true ||
    Number((rawObj as any)?.normalization?.normalizationCount || 0) >= 1;

  const warnings: string[] = [];
  const rawInputSnapshot: Record<string, unknown> = {};
  const parsedMap = new Map<QualityDimensionKey, number>();
  const missingOrMalformedDimensions: QualityDimensionKey[] = [];

  for (const key of QUALITY_DIMENSION_ORDER) {
    const candidate = key in rawObj ? rawObj[key] : detailObj[key];
    rawInputSnapshot[key] = candidate ?? null;
    const numeric = parseFiniteNumeric(candidate);
    if (numeric === null || numeric < 0) {
      missingOrMalformedDimensions.push(key);
      if (candidate !== undefined && candidate !== null) {
        warnings.push(`Malformed AI score for ${key}: "${String(candidate).slice(0, 40)}"`);
      }
    } else {
      parsedMap.set(key, numeric);
    }
  }

  const normalizedScores: Partial<Record<QualityDimensionKey, number>> = {};
  const validValues = Array.from(parsedMap.values());
  const rawOverall = parseFiniteNumeric(params.aiReportedOverallScore);

  if (validValues.length === 0) {
    return {
      detectedScale: "deterministic_fallback",
      normalizationCount: 1,
      rawInputSnapshot,
      normalizedScores,
      missingOrMalformedDimensions,
      contradictionDetected: false,
      aiReportedOverallScore: rawOverall,
      warnings: warnings.length > 0 ? warnings : ["AI rubric scores were missing or empty; deterministic rubric applied."],
      __normalized0To100: true,
    };
  }

  let detectedScale: DetectedScoreScale = "percentage_0_100";
  const maxVal = Math.max(...validValues);
  const minVal = Math.min(...validValues);
  const sumVal = validValues.reduce((acc, v) => acc + v, 0);

  if (isAlreadyNormalized) {
    detectedScale = "percentage_0_100";
    for (const [k, v] of parsedMap.entries()) {
      normalizedScores[k] = clampScore(v);
    }
  } else if (minVal > 100 && maxVal <= 10000) {
    // Double-multiplied values (e.g. 8500 instead of 85)
    detectedScale = "mixed_or_malformed";
    warnings.push("AI scores exceeded 100 (possible accidental *100); rescaled once by /100.");
    for (const [k, v] of parsedMap.entries()) {
      normalizedScores[k] = clampScore(v / 100);
    }
  } else if (
    params.explicitScale === "0-1" ||
    (params.explicitScale !== "0-100" && minVal >= 0 && maxVal <= 1 && maxVal > 0)
  ) {
    detectedScale = "fractional_0_1";
    warnings.push("AI returned 0-1 fractional scores; normalized once to 0-100 percentage scale.");
    for (const [k, v] of parsedMap.entries()) {
      normalizedScores[k] = clampScore(v * 100);
    }
  } else if (
    params.explicitScale === "weighted" ||
    (params.explicitScale !== "0-100" &&
      parsedMap.size >= 5 &&
      sumVal >= 20 &&
      sumVal <= 102 &&
      (maxVal > 10 ||
        ((parsedMap.get("scientificAccuracy") ?? 0) > (parsedMap.get("persianQuality") ?? 0) * 1.8 &&
          (parsedMap.get("practicalUsefulness") ?? 0) > (parsedMap.get("seoQuality") ?? 0) * 1.5)) &&
      Array.from(parsedMap.entries()).every(([k, v]) => v <= Math.max(1, params.weights[k]) + 0.5) &&
      (parsedMap.get("persianQuality") ?? 0) <= Math.max(5, params.weights.persianQuality) + 0.5 &&
      (parsedMap.get("seoQuality") ?? 0) <= Math.max(5, params.weights.seoQuality) + 0.5 &&
      (parsedMap.get("scientificAccuracy") ?? 0) <= Math.max(25, params.weights.scientificAccuracy) + 0.5)
  ) {
    detectedScale = "weighted_share";
    warnings.push("AI returned weighted point shares instead of 0-100 scores; converted once to 0-100 per dimension.");
    for (const [k, v] of parsedMap.entries()) {
      const w = Number(params.weights[k] || 0);
      normalizedScores[k] = w > 0 ? clampScore((v / w) * 100) : clampScore(v);
    }
  } else if (
    params.explicitScale === "0-10" ||
    (params.explicitScale !== "0-100" &&
      parsedMap.size >= 4 &&
      minVal >= 0 &&
      maxVal <= 10 &&
      maxVal > 1)
  ) {
    detectedScale = "scale_0_10";
    warnings.push("AI returned 0-10 rubric scores; normalized once to 0-100 percentage scale.");
    for (const [k, v] of parsedMap.entries()) {
      normalizedScores[k] = clampScore(v * 10);
    }
  } else {
    detectedScale = "percentage_0_100";
    for (const [k, v] of parsedMap.entries()) {
      if (v > 100) {
        warnings.push(`Clamped out-of-range score for ${k} (${v} -> 100).`);
        detectedScale = "mixed_or_malformed";
      }
      normalizedScores[k] = clampScore(v);
    }
  }

  let normalizedReportedOverall: number | null = null;
  let contradictionDetected = false;
  if (rawOverall !== null) {
    if (detectedScale === "fractional_0_1" && rawOverall >= 0 && rawOverall <= 1) {
      normalizedReportedOverall = clampScore(rawOverall * 100);
    } else if (detectedScale === "scale_0_10" && rawOverall >= 0 && rawOverall <= 10) {
      normalizedReportedOverall = clampScore(rawOverall * 10);
    } else if (rawOverall > 100 && rawOverall <= 10000) {
      normalizedReportedOverall = clampScore(rawOverall / 100);
    } else {
      normalizedReportedOverall = clampScore(rawOverall);
    }

    const normVals = Object.values(normalizedScores).filter((v): v is number => typeof v === "number");
    if (normVals.length > 0 && normalizedReportedOverall !== null) {
      let wSum = 0;
      let wTot = 0;
      for (const k of QUALITY_DIMENSION_ORDER) {
        const val = normalizedScores[k];
        if (typeof val === "number") {
          const w = Number(params.weights[k] || 0);
          wSum += val * w;
          wTot += w;
        }
      }
      const computedFromDims = wTot > 0 ? wSum / wTot : normVals.reduce((a, b) => a + b, 0) / normVals.length;
      if (Math.abs(computedFromDims - normalizedReportedOverall) > 15) {
        contradictionDetected = true;
        warnings.push(
          `Contradictory AI overallScore (${normalizedReportedOverall}) vs dimension weighted average (${computedFromDims.toFixed(1)}); using dimension breakdown math.`
        );
      }
    }
  }

  return {
    detectedScale,
    normalizationCount: 1,
    rawInputSnapshot,
    normalizedScores,
    missingOrMalformedDimensions,
    contradictionDetected,
    aiReportedOverallScore: normalizedReportedOverall,
    warnings,
    __normalized0To100: true,
  };
}

function isTerminologyMinorNote(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    /رزورپشن|تحلیل\s+ریشه|اصطلاح|تعریف|توضیح|مخاطب|واژه|واژگان|معادل|terminology|define|definition|clarif|audience|jargon|explain\s+term/i.test(
      lower
    ) && !/خطای\s+علمی|نادرست|غلط|جعلی|دوز|منبع|contradict|fabricat|unsafe|incorrect\s+medical|wrong\s+dosage/i.test(lower)
  );
}

function isCriticalClinicalOrCitationNote(msg: string): boolean {
  return /خطای\s+علمی\s+فاحش|اطلاعات\s+نادرست|ادعای\s+غلط|جعلی|جعل|منع\s+مصرف|دوز\s+اشتباه|خطرناک|fabricat|hallucinat|contradicts\s+evidence|unsafe|wrong\s+dosage|clinical\s+error|scientifically\s+incorrect/i.test(
    msg
  );
}

/**
 * Computes explainable, deterministic + AI-calibrated 8-dimension quality score.
 * Every point in `overallScore` is strictly reproducible from `dimensionBreakdown`.
 */
export function evaluateArticleQuality(input: QualityEvaluationInput): QualityAuditResult {
  const fullText = `${input.title} ${input.summary} ${extractTextFromBlocks(input.blocks)}`;
  const words = fullText.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const persianRatio = computePersianCharacterRatio(fullText);
  const terminology = analyzeDentalTerminology(fullText);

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

  // Deterministic baselines per dimension (0..100)
  const structureScoreDet = Math.min(
    100,
    (headingsCount >= 3 ? 52 : headingsCount * 17) + (hasChecklistOrTable ? 22 : 6) + (wordCount >= 450 ? 26 : wordCount >= 280 ? 18 : 6)
  );
  const rawPersianScoreDet = persianRatio >= 0.65 ? 95 : persianRatio >= 0.45 ? 78 : persianRatio >= 0.35 ? 60 : 25;
  const persianScoreDet = wordCount < 100 ? Math.min(rawPersianScoreDet, 65) : rawPersianScoreDet;
  const seoScoreDet =
    (input.seoTitle && input.seoTitle.length >= 15 ? 45 : 22) +
    (input.seoDescription && input.seoDescription.length >= 50 ? 45 : 22) +
    (headingsCount >= 3 ? 10 : headingsCount >= 1 ? 5 : 0);

  const uniqueTokens = new Set(words.map((w) => w.toLowerCase()));
  const lexicalDiversity = wordCount > 0 ? uniqueTokens.size / wordCount : 0;
  const repetitionPenalty = wordCount > 200 && lexicalDiversity < 0.28 ? 22 : 0;
  const completenessScoreDet = wordCount >= 550 ? 90 : wordCount >= 400 ? 82 : wordCount >= 280 ? 72 : wordCount >= 180 ? 50 : 24;
  const practicalScoreDet = wordCount >= 450 ? 86 : wordCount >= 280 ? 76 : wordCount >= 150 ? 48 : 25;
  const clarityScoreDet =
    (wordCount < 150 ? 48 : terminology.hasInlineDefinitions ? 88 : 82) - (headingsCount === 0 ? 15 : 0);
  const scientificScoreDet =
    input.references.length === 0
      ? 34
      : refValidation.unverifiedCount > 0
      ? Math.max(20, 82 - (25 + refValidation.unverifiedCount * 12))
      : 88;
  const originalityScoreDet = wordCount < 120 ? 55 : Math.max(25, 86 - repetitionPenalty);

  const deterministicBaselines: Record<QualityDimensionKey, number> = {
    scientificAccuracy: scientificScoreDet,
    practicalUsefulness: practicalScoreDet,
    originality: originalityScoreDet,
    completeness: completenessScoreDet,
    educationalClarity: clarityScoreDet,
    logicalStructure: structureScoreDet,
    persianQuality: persianScoreDet,
    seoQuality: seoScoreDet,
  };

  // Single-pass strict normalization of AI rubric inputs
  const normalization = normalizeQualityRubricScores({
    rawRubricScores: input.aiRubricScores,
    rawDimensionDetails: input.aiDimensionDetails,
    aiReportedOverallScore: input.aiReportedOverallScore,
    weights: input.weights,
    alreadyNormalized: Boolean(input.aiRubricScores?.__normalized0To100),
    explicitScale: input.aiRubricScores?.scale,
  });

  const validNormValues = Object.values(normalization.normalizedScores).filter(
    (v): v is number => typeof v === "number"
  );
  const evaluatorMode: QualityAuditResult["evaluatorMode"] =
    validNormValues.length === 0 ? "deterministic_fallback" : "ai_plus_deterministic";

  const siblingAverage =
    validNormValues.length > 0
      ? validNormValues.reduce((a, b) => a + b, 0) / validNormValues.length
      : null;

  // Classify editorial issues cleanly by severity & bounded impact
  const categorizedIssues: CategorizedQualityIssue[] = [];
  const criticalFailures: string[] = [];

  if (input.references.length === 0) {
    categorizedIssues.push({
      severity: "serious",
      dimension: "scientificAccuracy",
      message: "مقاله فاقد منبع علمی تاییدشده است.",
      evidence: "references_count = 0",
      recommendation: "حداقل ۱ تا ۳ منبع علمی تاییدشده از PubMed / Crossref / OpenAlex اضافه کنید.",
      pointsDeducted: 30,
    });
  }
  if (refValidation.unverifiedCount > 0) {
    const msg = `${refValidation.unverifiedCount} منبع یا DOI تاییدنشده/نامعتبر شناسایی شد (${refValidation.unverifiedTitles.slice(0, 2).join("، ")}).`;
    criticalFailures.push(msg);
    categorizedIssues.push({
      severity: "critical",
      dimension: "scientificAccuracy",
      message: msg,
      evidence: refValidation.unverifiedTitles.join(" | "),
      recommendation: "منابع تاییدنشده یا DOI نامعتبر را حذف کرده و تنها به مراجع تاییدشده استناد کنید.",
      pointsDeducted: Math.min(45, 25 + refValidation.unverifiedCount * 10),
    });
  }
  if (persianRatio < 0.35) {
    const msg = `نسبت متن فارسی (${Math.round(persianRatio * 100)}٪) پایین‌تر از حداقل ۳۵٪ برای مقاله تخصصی فارسی است.`;
    criticalFailures.push(msg);
    categorizedIssues.push({
      severity: "critical",
      dimension: "persianQuality",
      message: msg,
      evidence: `persianRatio=${persianRatio.toFixed(2)}`,
      recommendation: "بدنه مقاله را به فارسی معیار و علمی بازنویسی کنید (اصطلاحات انگلیسی فقط در پرانتز آورده شوند).",
      pointsDeducted: 45,
    });
  }
  if (wordCount < 250) {
    const msg = `حجم محتوای مقاله (${wordCount} کلمه) کمتر از حداقل استاندارد ۲۵۰ کلمه است.`;
    categorizedIssues.push({
      severity: "serious",
      dimension: "completeness",
      message: msg,
      evidence: `wordCount=${wordCount}`,
      recommendation: "بخش‌های بالینی، پروتکل گام‌به‌گام و ملاحظات علمی مقاله را تکمیل کنید.",
      pointsDeducted: 28,
    });
  }
  if (repetitionPenalty > 0) {
    categorizedIssues.push({
      severity: "moderate",
      dimension: "originality",
      message: `تنوع واژگانی پایین است (lexicalDiversity=${lexicalDiversity.toFixed(2)}) که نشانه تکرار عبارات است.`,
      evidence: `uniqueTokens=${uniqueTokens.size}/${wordCount}`,
      recommendation: "عبارات تکراری را حذف و محتوای تحلیلی جدید بیفزایید.",
      pointsDeducted: repetitionPenalty,
    });
  }

  for (const crit of input.aiCriticalFailures || []) {
    const trimmed = String(crit || "").trim();
    if (!trimmed) continue;
    criticalFailures.push(trimmed);
    categorizedIssues.push({
      severity: "critical",
      dimension: "scientificAccuracy",
      message: trimmed,
      recommendation: "خطای علمی یا ایمنی گزارش‌شده را قبل از ارسال به دنتالفای اصلاح کنید.",
      pointsDeducted: 35,
    });
  }

  for (const claim of input.aiUnsupportedClaims || []) {
    const trimmed = String(claim || "").trim();
    if (!trimmed) continue;
    criticalFailures.push(`ادعای فاقد پشتوانه علمی: ${trimmed}`);
    categorizedIssues.push({
      severity: "critical",
      dimension: "scientificAccuracy",
      message: `ادعای فاقد پشتوانه علمی: ${trimmed}`,
      recommendation: "ادعای بدون سند را حذف یا به منابع معتبر مستند کنید.",
      pointsDeducted: 30,
    });
  }

  for (const mod of input.aiModerateIssues || []) {
    const trimmed = String(mod || "").trim();
    if (!trimmed) continue;
    categorizedIssues.push({
      severity: "moderate",
      dimension: "completeness",
      message: trimmed,
      recommendation: "بخش مرتبط را تقویت و تکمیل کنید.",
      pointsDeducted: 10,
    });
  }

  for (const minImp of input.aiMinorImprovements || []) {
    const trimmed = String(minImp || "").trim();
    if (!trimmed) continue;
    categorizedIssues.push({
      severity: "minor",
      dimension: "educationalClarity",
      message: trimmed,
      recommendation: "در نخستین اشاره، توضیح کوتاه فارسی برای اصطلاح تخصصی بیفزایید.",
      pointsDeducted: 4,
    });
  }

  for (const pIssue of input.aiPersianIssues || []) {
    const trimmed = String(pIssue || "").trim();
    if (!trimmed) continue;
    const isTermMinor = isTerminologyMinorNote(trimmed);
    categorizedIssues.push({
      severity: isTermMinor ? "minor" : "moderate",
      dimension: isTermMinor ? "educationalClarity" : "persianQuality",
      message: trimmed,
      recommendation: isTermMinor
        ? "افزودن تعریف مختصر فارسی در پرانتز یا جمله نخست بدون تغییر لحن تخصصی."
        : "بازبینی نگارش و روانی جملات فارسی.",
      pointsDeducted: isTermMinor ? 4 : 8,
    });
  }

  for (const sIssue of input.aiSeoIssues || []) {
    const trimmed = String(sIssue || "").trim();
    if (!trimmed) continue;
    categorizedIssues.push({
      severity: "minor",
      dimension: "seoQuality",
      message: trimmed,
      recommendation: "عنوان سئو، متا دیسکریپشن یا تیترها را بهینه کنید.",
      pointsDeducted: 5,
    });
  }

  for (const note of input.aiRevisionNotes || []) {
    const trimmed = String(note || "").trim();
    if (!trimmed) continue;
    // Skip duplicate note if already listed
    if (categorizedIssues.some((ci) => ci.message === trimmed)) continue;
    if (isCriticalClinicalOrCitationNote(trimmed)) {
      criticalFailures.push(trimmed);
      categorizedIssues.push({
        severity: "critical",
        dimension: "scientificAccuracy",
        message: trimmed,
        recommendation: "اصلاح فوری ایراد علمی/ایمنی پیش از ثبت مقاله.",
        pointsDeducted: 30,
      });
    } else if (isTerminologyMinorNote(trimmed)) {
      // If article already was revised or already defines terms clearly inline, reduce impact cleanly
      const alreadyDefined = terminology.definedTermsCount >= 2 && input.wasRevisedAfterReview;
      if (!alreadyDefined) {
        categorizedIssues.push({
          severity: "minor",
          dimension: "educationalClarity",
          message: trimmed,
          recommendation: "برای اصطلاح تخصصی یادشده، یک تعریف کوتاه و روشن در پرانتز یا جمله اول اضافه شود.",
          pointsDeducted: 4,
        });
      }
    } else {
      categorizedIssues.push({
        severity: "moderate",
        dimension: "completeness",
        message: trimmed,
        recommendation: "بخش مربوطه در مرحله بازنگری تکمیل شود.",
        pointsDeducted: 8,
      });
    }
  }

  // Build dimension-by-dimension calibrated scores & explainable breakdown
  const totalWeight = QUALITY_DIMENSION_ORDER.reduce((sum, k) => sum + Number(input.weights[k] || 0), 0);
  const dimensionBreakdown: DimensionBreakdownItem[] = [];
  const dimensions = {} as QualityWeights;

  const penaltiesByDim = (dim: QualityDimensionKey): DimensionPenalty[] => {
    const list: DimensionPenalty[] = [];
    for (const ci of categorizedIssues) {
      if (ci.dimension === dim && ci.pointsDeducted > 0) {
        list.push({
          code: `${dim}_${ci.severity}`,
          severity: ci.severity,
          pointsDeducted: ci.pointsDeducted,
          reason: ci.message,
        });
      }
    }
    return list;
  };

  for (const key of QUALITY_DIMENSION_ORDER) {
    const weight = Number(input.weights[key] || 0);
    const normalizedWeightPercent = totalWeight > 0 ? Number(((weight / totalWeight) * 100).toFixed(2)) : 0;
    const rawAiScore = normalization.normalizedScores[key] ?? null;
    const detScore = deterministicBaselines[key];
    const detail = input.aiDimensionDetails?.[key];

    // Impute missing AI dimension fairly from deterministic baseline + valid sibling average (never silent 0!)
    const baseAiOrImputed =
      rawAiScore !== null
        ? rawAiScore
        : siblingAverage !== null
        ? Number((detScore * 0.65 + siblingAverage * 0.35).toFixed(1))
        : detScore;

    // Blend AI score with deterministic guardrails on structural/linguistic/SEO dimensions,
    // and reflect verified Stage 7 revision improvements when Stage 6 AI scores pre-dated revision
    let blendedBase = baseAiOrImputed;
    if (key === "logicalStructure" || key === "persianQuality" || key === "seoQuality") {
      blendedBase =
        rawAiScore !== null
          ? Number((baseAiOrImputed * 0.6 + detScore * 0.4).toFixed(1))
          : detScore;
    } else if (key === "completeness" && wordCount < 250) {
      // Short articles (<250 words) cannot receive inflated completeness from AI alone
      blendedBase = Math.min(blendedBase, Math.max(detScore, 45));
    } else if (
      input.wasRevisedAfterReview &&
      !input.aiReportedFreshPostRevision &&
      rawAiScore !== null &&
      detScore > rawAiScore &&
      detScore >= 72 &&
      rawAiScore >= 40
    ) {
      blendedBase = Number((rawAiScore * 0.55 + detScore * 0.45).toFixed(1));
    }

    const penalties = penaltiesByDim(key);

    // Bounded deduction per severity tier so minor editorial notes CANNOT collapse a dimension or total score!
    let minorDed = 0;
    let moderateDed = 0;
    let seriousCritDed = 0;
    for (const p of penalties) {
      // Avoid double-subtracting deterministic penalties already built into detScore when rawAiScore is null
      if (rawAiScore === null && (p.reason.includes("حجم محتوای مقاله") || p.reason.includes("نسبت متن فارسی") || p.reason.includes("فاقد منبع"))) {
        continue;
      }
      if (p.severity === "minor") minorDed += p.pointsDeducted;
      else if (p.severity === "moderate") moderateDed += p.pointsDeducted;
      else seriousCritDed += p.pointsDeducted;
    }

    // Cap minor deductions to max 8 pts on any single dimension (proportional editorial adjustment)
    const boundedMinor = Math.min(8, minorDed);
    const boundedModerate = Math.min(20, moderateDed);
    const boundedSeriousCrit = Math.min(60, seriousCritDed);
    const totalDed = boundedMinor + boundedModerate + boundedSeriousCrit;

    // For scientificAccuracy when references = 0 and AI score is high, apply ref penalty once
    let extraScientificPenalty = 0;
    if (key === "scientificAccuracy" && rawAiScore !== null) {
      if (input.references.length === 0 && !penalties.some((p) => p.reason.includes("فاقد منبع"))) {
        extraScientificPenalty += 30;
      }
    }

    const finalDimScore = clampScore(blendedBase - totalDed - extraScientificPenalty);
    dimensions[key] = Math.round(finalDimScore);
    const actualScore = finalDimScore;
    const weightedContribution = totalWeight > 0 ? Number(((actualScore * weight) / totalWeight).toFixed(2)) : 0;

    // Build clear, truthful explanation, evidence, and recommendation
    const dimPenaltiesForReport = [...penalties];
    if (extraScientificPenalty > 0) {
      dimPenaltiesForReport.push({
        code: "missing_references",
        severity: "serious",
        pointsDeducted: extraScientificPenalty,
        reason: "عدم وجود منبع علمی تاییدشده در مقاله.",
      });
    }

    const defaultEvidence: Record<QualityDimensionKey, string> = {
      scientificAccuracy: `منابع تاییدشده: ${refValidation.verifiedCount} | منابع تاییدنشده: ${refValidation.unverifiedCount}`,
      practicalUsefulness: `تعداد کلمات بالینی: ${wordCount} | چک‌لیست/لیست: ${hasChecklistOrTable ? "دارد" : "ندارد"}`,
      originality: `تنوع واژگانی: ${(lexicalDiversity * 100).toFixed(1)}٪ (${uniqueTokens.size} واژه یکتا از ${wordCount})`,
      completeness: `حجم مقاله: ${wordCount} کلمه | سرفصل‌ها: ${headingsCount}`,
      educationalClarity: `اصطلاحات تخصصی شناخته‌شده: ${terminology.recognizedTerms.length} | نشانگر تعریف درون‌متنی: ${terminology.definedTermsCount}`,
      logicalStructure: `تعداد تیتر (H2/H3): ${headingsCount} | جدول/لیست: ${hasChecklistOrTable ? "بله" : "خیر"}`,
      persianQuality: `نسبت نگارش فارسی: ${(persianRatio * 100).toFixed(1)}٪`,
      seoQuality: `طول عنوان سئو: ${(input.seoTitle || "").length} کاراکتر | متادیسکریپشن: ${(input.seoDescription || "").length} کاراکتر`,
    };

    const defaultExplanation =
      dimPenaltiesForReport.length > 0
        ? dimPenaltiesForReport.map((p) => `${p.reason} (-${p.pointsDeducted})`).join("؛ ")
        : rawAiScore !== null
        ? `ارزیابی AI (${rawAiScore}/100) هم‌راستا با شاخص‌های ساختاری (${detScore}/100).`
        : `محاسبه قطعی بر اساس شواهد ساختاری مقاله (${detScore}/100).`;

    const defaultRecommendation =
      dimPenaltiesForReport.length > 0
        ? categorizedIssues.find((ci) => ci.dimension === key)?.recommendation || "رفع موارد کاهنده امتیاز در این بُعد."
        : actualScore >= 85
        ? "نیاز به تغییر خاصی ندارد؛ استاندارد دنتالفای رعایت شده است."
        : "افزایش عمق و جزئیات بالینی برای ارتقای بیشتر امتیاز.";

    dimensionBreakdown.push({
      dimension: key,
      labelFa: QUALITY_DIMENSION_LABELS_FA[key],
      maxScore: 100,
      actualScore,
      rawAiScore,
      deterministicScore: detScore,
      weight,
      normalizedWeightPercent,
      weightedContribution,
      explanation: detail?.explanation?.trim() || defaultExplanation,
      evidence: detail?.evidence?.trim() || defaultEvidence[key],
      recommendation: detail?.recommendation?.trim() || defaultRecommendation,
      penaltiesApplied: dimPenaltiesForReport,
    });
  }

  // Strictly reproducible overallScore computed directly from dimensionBreakdown
  const weightedSum = dimensionBreakdown.reduce((sum, item) => sum + item.actualScore * item.weight, 0);
  const overallScore = totalWeight > 0 ? Number((weightedSum / totalWeight).toFixed(1)) : 0;

  // Determine ALL gate failure reasons explicitly (never blame a minor note for failing)
  const gateFailureReasons: string[] = [];
  if (overallScore < input.threshold) {
    const lowestDims = [...dimensionBreakdown]
      .sort((a, b) => a.actualScore - b.actualScore)
      .slice(0, 3)
      .map((d) => `${d.labelFa}: ${d.actualScore}/100 (وزن ${d.weight}٪)`);
    gateFailureReasons.push(
      `امتیاز کل (${overallScore}/100) کمتر از حداقل حد نصاب (${input.threshold}/100) است — ضعیف‌ترین ابعاد: ${lowestDims.join("، ")}.`
    );
  }
  if (refValidation.verifiedCount === 0) {
    gateFailureReasons.push("مقاله فاقد حتی یک منبع علمی تاییدشده است.");
  }
  if (refValidation.unverifiedCount > 0) {
    gateFailureReasons.push(`${refValidation.unverifiedCount} منبع نامعتبر یا تاییدنشده در مقاله وجود دارد.`);
  }
  if (persianRatio < 0.35) {
    gateFailureReasons.push(`نسبت متن فارسی (${Math.round(persianRatio * 100)}٪) کمتر از حداقل مجاز ۳۵٪ است.`);
  }
  if (wordCount < 250) {
    gateFailureReasons.push(`طول مقاله (${wordCount} کلمه) کمتر از حداقل مجاز ۲۵۰ کلمه است.`);
  }
  if (criticalFailures.length > 0 && !gateFailureReasons.some((r) => r.includes("منبع نامعتبر") || r.includes("نسبت متن فارسی"))) {
    gateFailureReasons.push(`ایراد بحرانی علمی/ایمنی: ${criticalFailures[0]}`);
  }

  const passed = gateFailureReasons.length === 0;

  const severityRank: Record<IssueSeverity, number> = { critical: 0, serious: 1, moderate: 2, minor: 3 };
  const sortedCategorizedIssues = [...categorizedIssues].sort(
    (a, b) => severityRank[a.severity] - severityRank[b.severity]
  );

  const revisionNotes = sortedCategorizedIssues.map((ci) => `[${ci.severity}] ${ci.message}`);

  // Build truthful reviewerSummary that distinguishes major gate blockers vs minor polish
  let reviewerSummary = input.aiReviewerSummary?.trim() || "";
  if (!passed) {
    reviewerSummary = `${gateFailureReasons.join(" | ")}${reviewerSummary ? ` — ${reviewerSummary}` : ""}`;
  } else if (!reviewerSummary) {
    const minorCount = sortedCategorizedIssues.filter((c) => c.severity === "minor").length;
    reviewerSummary =
      minorCount > 0
        ? `مقاله با امتیاز ${overallScore}/100 حد نصاب را با موفقیت گذراند (${minorCount} نکته ویرایشی جزئی با اثر محدود اعمال شد).`
        : "مقاله ارزیابی جامع ۸بعدی، کنترل استناد علمی و استاندارد فارسی دنتالفای را با موفقیت گذراند.";
  }

  return {
    overallScore,
    passed,
    thresholdUsed: input.threshold,
    dimensions,
    dimensionBreakdown,
    categorizedIssues: sortedCategorizedIssues,
    criticalFailures: Array.from(new Set(criticalFailures)),
    gateFailureReasons,
    normalization,
    evaluatorMode,
    safetyFlags,
    verifiedReferencesCount: refValidation.verifiedCount,
    unverifiedReferencesCount: refValidation.unverifiedCount,
    persianRatio: Number(persianRatio.toFixed(3)),
    wordCount,
    reviewerSummary,
    revisionNotes,
  };
}
