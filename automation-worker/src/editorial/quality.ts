import { validatePersianDentalTerminology } from "./glossary.ts";
import type {
  DentalfyBlock,
  EffectiveConfigValueSource,
  EffectiveDepthConfig,
  OutlineValidationResult,
  QualityWeights,
  TerminologyFlag,
  VerifiedReference,
} from "../types.ts";

export type QualityDimensionKey = keyof QualityWeights;

export type ContentDepthKey = "short" | "standard" | "detailed" | "deep" | "comprehensive";

export interface DepthProfile {
  key: ContentDepthKey;
  labelFa: string;
  targetWords: number;
  minWords: number;
  sectionCount: number;
  wordsPerSection: number;
}

export const MIN_WORD_COUNT_RATIO = 0.8;

export const DEPTH_PROFILES: Record<ContentDepthKey, DepthProfile> = {
  short: {
    key: "short",
    labelFa: "خلاصه کلینیکی",
    targetWords: 1000,
    minWords: Math.round(1000 * MIN_WORD_COUNT_RATIO), // 800
    sectionCount: 4,
    wordsPerSection: 250,
  },
  standard: {
    key: "standard",
    labelFa: "استاندارد آکادمیک",
    targetWords: 2000,
    minWords: Math.round(2000 * MIN_WORD_COUNT_RATIO), // 1600
    sectionCount: 6,
    wordsPerSection: 335,
  },
  detailed: {
    key: "detailed",
    labelFa: "تفصیلی تخصصی",
    targetWords: 2800,
    minWords: Math.round(2800 * MIN_WORD_COUNT_RATIO), // 2240
    sectionCount: 10,
    wordsPerSection: 280,
  },
  deep: {
    key: "deep",
    labelFa: "جامع بالینی (عمیق)",
    targetWords: 3500,
    minWords: Math.round(3500 * MIN_WORD_COUNT_RATIO), // 2800
    sectionCount: 12,
    wordsPerSection: 300,
  },
  comprehensive: {
    key: "comprehensive",
    labelFa: "مرجع جامع",
    targetWords: 3500,
    minWords: Math.round(3500 * MIN_WORD_COUNT_RATIO), // 2800
    sectionCount: 12,
    wordsPerSection: 300,
  },
};

export const DEFAULT_MIN_WORD_COUNT_STANDARD = DEPTH_PROFILES.standard.minWords; // 1600
export const DEFAULT_MIN_WORD_COUNT_DEEP = DEPTH_PROFILES.deep.minWords; // 2800

export function normalizeContentDepth(rawDepth?: string | null): ContentDepthKey {
  const normalized = String(rawDepth || "").trim().toLowerCase();
  if (normalized === "short") return "short";
  if (normalized === "standard") return "standard";
  if (normalized === "detailed") return "detailed";
  if (normalized === "comprehensive") return "comprehensive";
  if (normalized === "deep") return "deep";
  return "deep";
}

export function getDepthProfile(rawDepth?: string | null): DepthProfile {
  return DEPTH_PROFILES[normalizeContentDepth(rawDepth)];
}

/**
 * Single source of truth for effective target/minimum word count resolution.
 * Precedence (highest to lowest):
 * 1. Explicit per-job target_word_count (when intentionally >= depthProfile.minWords)
 * 2. Category override (when provided, clamped >= depthProfile.minWords)
 * 3. Global settings (min_word_count_standard / min_word_count_deep), NEVER below depthProfile.minWords
 * 4. DEPTH_PROFILES[depth]
 */
export function resolveEffectiveDepthConfig(params: {
  jobContentDepth?: string | null;
  generationDefaultsDepth?: string | null;
  jobTargetWordCount?: number | null;
  categoryMinWords?: number | null;
  categoryTargetWords?: number | null;
  settingsMinStandard?: number | null;
  settingsMinDeep?: number | null;
  promptVersionNumber?: number | null;
  promptVersionId?: string | null;
}): EffectiveDepthConfig {
  let depth: ContentDepthKey = "deep";
  let depthSource: EffectiveConfigValueSource = "depth_profile:deep";
  if (params.jobContentDepth && String(params.jobContentDepth).trim()) {
    depth = normalizeContentDepth(params.jobContentDepth);
    depthSource = "job_override";
  } else if (params.generationDefaultsDepth && String(params.generationDefaultsDepth).trim()) {
    depth = normalizeContentDepth(params.generationDefaultsDepth);
    depthSource = "settings_override";
  }

  const profile = DEPTH_PROFILES[depth];
  const profileSource = `depth_profile:${depth}` as EffectiveConfigValueSource;

  let targetWords = profile.targetWords;
  let minWords = profile.minWords;
  let targetSource: EffectiveConfigValueSource = profileSource;
  let minSource: EffectiveConfigValueSource = profileSource;

  // Step 3: Global settings (never below depthProfile.minWords)
  const rawSettingsMin =
    depth === "standard"
      ? Number(params.settingsMinStandard ?? 0)
      : depth === "deep" || depth === "comprehensive"
      ? Number(params.settingsMinDeep ?? 0)
      : 0;
  if (Number.isFinite(rawSettingsMin) && rawSettingsMin > profile.minWords) {
    minWords = Math.round(rawSettingsMin);
    minSource = "settings_override";
    targetWords = Math.max(targetWords, Math.round(minWords / MIN_WORD_COUNT_RATIO));
    targetSource = "settings_override";
  }

  // Step 2: Category override (never below depthProfile.minWords)
  const rawCatMin = Number(params.categoryMinWords ?? 0);
  const rawCatTarget = Number(params.categoryTargetWords ?? 0);
  if (Number.isFinite(rawCatMin) && rawCatMin >= profile.minWords) {
    minWords = Math.max(minWords, Math.round(rawCatMin));
    minSource = "category_override";
  }
  if (Number.isFinite(rawCatTarget) && rawCatTarget >= profile.targetWords) {
    targetWords = Math.max(targetWords, Math.round(rawCatTarget));
    minWords = Math.max(minWords, Math.round(targetWords * MIN_WORD_COUNT_RATIO));
    targetSource = "category_override";
    minSource = "category_override";
  }

  // Step 1: Explicit per-job override (only honored when >= profile.minWords so stale low numbers never undercut floor)
  const rawJobTarget = Number(params.jobTargetWordCount ?? 0);
  if (Number.isFinite(rawJobTarget) && rawJobTarget >= profile.minWords && rawJobTarget !== profile.targetWords) {
    targetWords = Math.round(rawJobTarget);
    minWords = Math.max(profile.minWords, Math.round(targetWords * MIN_WORD_COUNT_RATIO));
    targetSource = "job_override";
    minSource = "job_override";
  }

  return {
    depth,
    targetWords,
    minWords,
    sectionCount: profile.sectionCount,
    sources: {
      depth: depthSource,
      targetWords: targetSource,
      minWords: minSource,
      sectionCount: profileSource,
    },
    promptVersionNumber: params.promptVersionNumber ?? null,
    promptVersionId: params.promptVersionId ?? null,
  };
}

export interface TopicSpecificityInput {
  title: string;
  englishQuery?: string;
  subcategory?: string;
  angle?: string;
  educationalObjective?: string;
  keywords?: string[];
}

export interface TopicSpecificityResult {
  score: number;
  passed: boolean;
  isGeneric: boolean;
  reason: string;
  matchedSignals: string[];
  genericPatternsHit: string[];
}

const GENERIC_TOPIC_PATTERNS: Array<{ label: string; rx: RegExp }> = [
  { label: "تعریف کلی (چیست)", rx: /(?:^|\s)چیست(?:\s|$|[؟?،])/i },
  { label: "پرسش مزایا/کاربردهای کلی", rx: /و\s+(?:چه\s+)?(?:کاربردی|مزایایی|عوارضی|انواعی)\s+دارد\s*[؟?]?$/i },
  { label: "مقدمه یا آشنایی کلی", rx: /^(?:آشنایی\s+با|مقدمه(?:‌?ای)?\s+بر|کلیات|مروری\s+کلی\s+بر|همه\s+چیز\s+درباره)/i },
  { label: "معرفی عمومی", rx: /^(?:معرفی|بررسی\s+کلی|راهنمای\s+کلی)\s+[^\n]{3,35}$/i },
  {
    label: "عنوان فصل کتاب‌درسی/کلی",
    rx: /^(?:کلیات|مروری\s+بر|مدیریت\s+و\s+اصول\s+کامل|راهنمای\s+کامل|(?:اصول|مبانی)\s+[^\n]{3,55}\s+در\s+دندانپزشکی(?:\s+مدرن|\s+نوین)?)$/i,
  },
  {
    label: "عنوان فصل‌محور با «راهنمای جامع»",
    rx: /^راهنمای\s+جامع\s+(?:ارزیابی\s+و\s+مدیریت|انتخاب\s+و\s+استفاده\s+از|مدیریت|اصول|کلیات|مبانی|آشنایی\s+با)\b[^\n]{0,65}\sدر\s+(?:ایمپلنتولوژی|اندودنتیکس|ارتودنسی|پریودنتیکس|دندانپزشکی(?:\s+مدرن|\s+نوین)?|پروتز(?:های\s+دندانی)?|جراحی\s+دهان|ترمیمی(?:\s+و\s+زیبایی)?)\s*$/i,
  },
  {
    label: "عنوان کلی بدون تمرکز بالینی",
    rx: /^(?:مدیریت|درمان|تشخیص|تکنیک‌های|روش‌های|کاربرد|مراقبت‌های)\s+[^\n]{3,35}\s+در\s+دندانپزشکی(?:\s+مدرن|\s+نوین|\s+امروز)?$/i,
  },
  { label: "عنوان بیش از حد عمومی انگلیسی", rx: /^(?:what\s+is|introduction\s+to|overview\s+of|all\s+about|guide\s+to|principles\s+of|fundamentals\s+of)\b/i },
];

const SPECIFICITY_SIGNAL_GROUPS: Array<{ label: string; points: number; rx: RegExp }> = [
  {
    label: "مقایسه یا انتخاب بالینی",
    points: 16,
    rx: /(?:مقایسه|در\s+برابر|انتخاب\s+بین|تشخیص\s+افتراقی|\bvs\.?\b|\bcompar(?:ison|ed)\b)/i,
  },
  {
    label: "پروتکل یا مدیریت عوارض",
    points: 18,
    rx: /(?:پروتکل|گام‌به‌گام|مدیریت\s+عوارض|پیشگیری\s+از\s+شکست|درمان\s+عوارض|خطاهای\s+رایج|شکست\s+درمان|تصمیم‌گیری\s+بالینی|تنظیم\s+اکلوژن|رفع\s+پله|عبور\s+از)/i,
  },
  {
    label: "ماده، تکنیک یا اندیکاسیون تخصصی",
    points: 16,
    rx: /(?:بیوسرامیک|بایودنتین|سمان\s+رزینی|زیرکونیا|لیتیوم|رابردم|اچینگ|سلف‌اچ|یونیورسال|هیپوکلریت|ایمپلنت\s+فوری|سینوس\s+لیفت|پرفوراسیون|اپن‌اپکس|اپکسیفیکاسیون|پالپوتومی|پری‌ایمپلنتیت|پله\s+کانالی|لج|تورک|آرچ‌وایر|فایل\s+روتاری|CBCT|\bMTA\b|\bBiodentine\b|\bNaOCl\b|\bEDTA\b|\bLedge\b)/i,
  },
  {
    label: "پارامتر دقیق یا جمعیت هدف بالینی",
    points: 12,
    rx: /(?:مولر|پرمولر|قدامی|خلفی|اطفال|کودکان|دیابت|بارداری|پوسیدگی\s+عمیق|عصب‌کشی‌شده|درمان\s+ریشه‌شده|کانال\s+منحنی|انحنای\s+ریشه|\d+\s*(?:میلی‌?متر|درصد|ماه|سال|سانتی‌?متر|دقیقه|درجه|mm|%))/i,
  },
];

/**
 * Evaluates whether a proposed topic candidate is clinically specific enough
 * rather than a generic textbook 101 overview ("... چیست" / "آشنایی با ..." / chapter-level titles).
 */
export function scoreTopicSpecificity(input: TopicSpecificityInput): TopicSpecificityResult {
  const title = String(input.title || "").trim();
  const angle = String(input.angle || "").trim();
  const objective = String(input.educationalObjective || "").trim();
  const fullContext = [title, angle, objective, input.subcategory || "", (input.keywords || []).join(" ")].join(" ");
  const titleWords = title.split(/\s+/).filter(Boolean);

  const genericPatternsHit: string[] = [];
  for (const pat of GENERIC_TOPIC_PATTERNS) {
    if (pat.rx.test(title) || pat.rx.test(String(input.englishQuery || "").trim())) {
      genericPatternsHit.push(pat.label);
    }
  }

  const matchedSignals: string[] = [];
  let score = 48;

  if (titleWords.length >= 6) {
    score += 12;
    matchedSignals.push("طول عنوان توصیفی (۶+ کلمه)");
  } else if (titleWords.length >= 4) {
    score += 6;
  } else {
    score -= 22;
  }

  let hasClinicalAnchor = false;
  for (const sig of SPECIFICITY_SIGNAL_GROUPS) {
    if (sig.rx.test(fullContext)) {
      score += sig.points;
      matchedSignals.push(sig.label);
      hasClinicalAnchor = true;
    }
  }

  if (angle.split(/\s+/).filter(Boolean).length >= 3 && !GENERIC_TOPIC_PATTERNS.some((p) => p.rx.test(angle))) {
    score += 8;
    matchedSignals.push("زاویه بالینی مشخص");
  }

  // Chapter-level broad titles lacking concrete clinical comparison/lesion/protocol anchors must fail
  if (!hasClinicalAnchor) {
    score -= 18;
    if (/(?:در\s+دندانپزشکی|مدیریت\s+و\s+اصول|کامل|جامع|مروری)/i.test(title)) {
      genericPatternsHit.push("عنوان کتاب‌درسی بدون لنگر بالینی مشخص");
    }
  }

  if (genericPatternsHit.length > 0) {
    score -= 40 * genericPatternsHit.length;
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const isGeneric = genericPatternsHit.length > 0 || !hasClinicalAnchor || score < 55 || titleWords.length < 3;
  const passed = !isGeneric && score >= 55;

  const reason = passed
    ? `موضوع از اختصاصیت بالینی کافی برخوردار است (امتیاز ${score}/100).`
    : genericPatternsHit.length > 0
      ? `موضوع بیش از حد کلی/کتاب‌درسی است (${genericPatternsHit.join("، ")})؛ امتیاز اختصاصیت: ${score}/100.`
      : `موضوع فاقد لنگر بالینی مشخص (مقایسه، ضایعه یا پروتکل گام‌به‌گام) است (امتیاز اختصاصیت ${score}/100).`;

  return {
    score,
    passed,
    isGeneric,
    reason,
    matchedSignals,
    genericPatternsHit,
  };
}

export interface OutlineSectionLike {
  heading?: string;
  keyPoints?: string[];
  targetWords?: number;
  mustInclude?: string[];
  plannedTables?: number;
  hasTable?: boolean;
  role?: string;
}

export interface OutlineStructureInput {
  sections?: OutlineSectionLike[];
  extraSections?: OutlineSectionLike[];
  hasComparisonTable?: boolean;
  plannedTablesCount?: number;
}

const DEEP_REQUIRED_OUTLINE_ROLES: Array<{ id: string; labelFa: string; rx: RegExp }> = [
  {
    id: "hook_objectives",
    labelFa: "قلاب بالینی و اهداف یادگیری",
    rx: /مقدمه|قلاب|اهداف\s+یادگیری|اهمیت\s+بالینی|چرا\s+مهم|hook|objective/i,
  },
  {
    id: "definition_mechanism",
    labelFa: "تعریف، مکانیسم و پاتوفیزیولوژی",
    rx: /تعریف|مکانیسم|پاتوفیزیولوژی|ماهیت|بیومکانیک|آناتومی|mechanism|definition|pathophysiology/i,
  },
  {
    id: "etiology_classification",
    labelFa: "علل، اتیولوژی و طبقه‌بندی",
    rx: /اتیولوژی|علل|عوامل|طبقه‌بندی|دسته‌بندی|انواع|ریسک|etiology|classification/i,
  },
  {
    id: "differential_diagnosis_table",
    labelFa: "تشخیص افتراقی / جدول مقایسه‌ای",
    rx: /تشخیص\s+افتراقی|مقایسه|جدول\s+مقایسه|تمایز|differential|comparison/i,
  },
  {
    id: "clinical_consequences",
    labelFa: "پیامدهای بالینی و پیش‌آگهی",
    rx: /پیامد|عواقب|عوارض\s+درمان‌نشده|اثر\s+بر|کاهش\s+طول|consequence|impact|sequelae/i,
  },
  {
    id: "diagnostic_workup",
    labelFa: "ارزیابی تشخیصی و رادیوگرافی",
    rx: /تشخیصی|معاینه|رادیوگرافی|تست|ارزیابی\s+بالینی|CBCT|diagnostic|imaging|workup/i,
  },
  {
    id: "prevention",
    labelFa: "پروتکل پیشگیری",
    rx: /پیشگیری|جلوگیری|اصول\s+ایمن|کنترل\s+ریسک|prevent|prophylaxis/i,
  },
  {
    id: "step_by_step_management",
    labelFa: "پروتکل گام‌به‌گام مدیریت/درمان",
    rx: /پروتکل|گام‌به‌گام|مرحله‌به‌مرحله|مدیریت\s+بالینی|درمان|تکنیک|مراحل\s+اجرا|step-by-step|management|protocol/i,
  },
  {
    id: "prognosis_limitations",
    labelFa: "پیش‌آگهی، محدودیت‌ها و پیگیری",
    rx: /پیش‌آگهی|محدودیت|پیگیری|موفقیت|بقا|prognosis|limitation|follow-?up/i,
  },
  {
    id: "common_errors_complications",
    labelFa: "خطاهای رایج و عوارض",
    rx: /خطاهای\s+رایج|اشتباهات|عوارض|شکست|پرفوراسیون|شکستگی\s+ابزار|error|complication|pitfall/i,
  },
  {
    id: "chairside_tips",
    labelFa: "نکات عملی کنار صندلی (Chairside)",
    rx: /کنار\s+صندلی|توصیه(?:‌|\s+)های\s+عملی|نکات\s+کاربردی|تصمیم‌گیری\s+سریع|chairside|practical\s+tip/i,
  },
  {
    id: "teaching_case_study",
    labelFa: "سناریوی بالینی فرضی (آموزشی)",
    rx: /سناریوی\s+بالینی\s+فرضی|case\s+study|مورد\s+بالینی\s+آموزشی/i,
  },
  {
    id: "summary_checklist_conclusion",
    labelFa: "چک‌لیست خلاصه و جمع‌بندی",
    rx: /چک‌لیست|جمع‌بندی|خلاصه|نتیجه‌گیری|checklist|summary|conclusion/i,
  },
];

/**
 * Validates whether an article outline meets the structural contract for its target depth
 * (section count, HTML tables, reserve sections, planned word budget, and required clinical roles).
 */
export function validateOutlineStructure(
  outline: OutlineStructureInput | null | undefined,
  params: { contentDepth?: string | null; effectiveTargetWords: number; attempt?: number }
): OutlineValidationResult {
  const depth = normalizeContentDepth(params.contentDepth);
  const sections = Array.isArray(outline?.sections) ? outline!.sections : [];
  const extraSections = Array.isArray(outline?.extraSections) ? outline!.extraSections : [];
  const attempt = Math.max(1, Number(params.attempt || 1));

  const h2Count = sections.length;
  const extraSectionsCount = extraSections.length;
  const plannedTotalWords = sections.reduce((sum, s) => sum + Math.max(0, Number(s?.targetWords || 0)), 0);

  let inferredTables = 0;
  for (const s of sections) {
    const secText = [s?.heading || "", ...(s?.keyPoints || []), ...(s?.mustInclude || []), s?.role || ""].join(" ");
    if (Number(s?.plannedTables || 0) > 0) {
      inferredTables += Number(s.plannedTables);
    } else if (s?.hasTable || /جدول|مقایسه‌ای|چک‌لیست|ماتریس|table|<table>/i.test(secText)) {
      inferredTables += 1;
    }
  }
  const explicitTables = Number(outline?.plannedTablesCount || 0) + (outline?.hasComparisonTable ? 1 : 0);
  const tableCount = Math.max(inferredTables, explicitTables);

  const minH2 = depth === "deep" || depth === "comprehensive" ? 12 : depth === "detailed" ? 8 : depth === "standard" ? 6 : 4;
  const minTables = depth === "deep" || depth === "comprehensive" ? 3 : depth === "detailed" ? 2 : depth === "standard" ? 1 : 0;
  const minExtra = depth === "short" ? 1 : 2;

  const combinedSectionTexts = sections.map((s) =>
    [s?.heading || "", ...(s?.keyPoints || []), ...(s?.mustInclude || []), s?.role || ""].join(" ")
  );
  const fullOutlineCorpus = combinedSectionTexts.join("\n");

  const rolesToCheck =
    depth === "deep" || depth === "comprehensive"
      ? DEEP_REQUIRED_OUTLINE_ROLES
      : depth === "detailed"
      ? DEEP_REQUIRED_OUTLINE_ROLES.filter((r) =>
          ["hook_objectives", "differential_diagnosis_table", "step_by_step_management", "common_errors_complications", "teaching_case_study", "summary_checklist_conclusion"].includes(r.id)
        )
      : DEEP_REQUIRED_OUTLINE_ROLES.filter((r) =>
          ["step_by_step_management", "summary_checklist_conclusion"].includes(r.id)
        );

  const missingRoles: string[] = [];
  for (const role of rolesToCheck) {
    if (!role.rx.test(fullOutlineCorpus)) {
      missingRoles.push(role.labelFa);
    }
  }

  const errors: string[] = [];
  if (h2Count < minH2) {
    errors.push(`تعداد بخش‌های H2 طرح (${h2Count}) کمتر از حداقل ${minH2} بخش برای عمق ${depth} است.`);
  }
  if (tableCount < minTables) {
    errors.push(`تعداد جداول برنامه‌ریزی‌شده (${tableCount}) کمتر از حداقل ${minTables} جدول برای عمق ${depth} است.`);
  }
  if (extraSectionsCount < minExtra) {
    errors.push(`تعداد بخش‌های ذخیره (extraSections=${extraSectionsCount}) کمتر از حداقل ${minExtra} است.`);
  }
  if (plannedTotalWords < params.effectiveTargetWords) {
    errors.push(`مجموع کلمات برنامه‌ریزی‌شده طرح (${plannedTotalWords}) کمتر از هدف موثر (${params.effectiveTargetWords}) است.`);
  }
  if (missingRoles.length > 0) {
    errors.push(`نقش‌های بالینی اجباری در طرح یافت نشدند: ${missingRoles.join("، ")}.`);
  }

  return {
    valid: errors.length === 0,
    h2Count,
    tableCount,
    extraSectionsCount,
    plannedTotalWords,
    missingRoles,
    errors,
    attempt,
  };
}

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
  aiGenericityIssues?: string[];
  aiGenericityScore?: unknown;
  wasRevisedAfterReview?: boolean;
  aiReportedFreshPostRevision?: boolean;
  minWordCount?: number;
  targetWordCount?: number;
  contentDepth?: string;
  strictAntiGenericCheck?: boolean;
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

export interface SectionDepthReport {
  heading: string;
  wordCount: number;
  hasConcreteElement: boolean;
  issues: string[];
}

export interface SectionWordCountItem {
  heading: string;
  targetWords?: number;
  wordCount: number;
  minRecommendedWords: number;
  isThin: boolean;
  writerModel?: string;
  expansionCount?: number;
  finishReason?: string | null;
  acceptedShortAfterExpansions?: boolean;
  isReserveSection?: boolean;
}

export interface GenericityDiagnostics {
  genericityScore: number;
  h2SectionCount: number;
  thinSections: SectionDepthReport[];
  sectionWordCounts: SectionWordCountItem[];
  concreteItemsCount: number;
  bannedFillerHits: string[];
  repeatedParagraphsCount: number;
  failingSectionHeadings: string[];
}

export interface QualityAuditResult {
  overallScore: number;
  passed: boolean;
  thresholdUsed: number;
  minWordCountUsed: number;
  targetWordCountUsed: number | null;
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
  terminologyFlags: TerminologyFlag[];
  terminologyBlocked: boolean;
  sectionWordCounts: SectionWordCountItem[];
  genericityDiagnostics: GenericityDiagnostics;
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

const NON_BODY_SECTION_HEADING_RX =
  /^(?:منابع(?:\s+و\s+مآخذ|\s+علمی(?:\s+و\s+مراجع.*)?)?|فهرست\s+منابع(?:\s+علمی(?:\s+تاییدشده)?)?|مراجع(?:\s+علمی)?|references|سوالات\s+متداول(?:\s+بالینی)?|پرسش‌های\s+متداول(?:\s+بالینی)?|پرسش\s+و\s+پاسخ|faq|آزمون\s*(?:کوتاه\s*)?خودارزیابی(?:\s+بالینی)?|آزمون\s+خودآزمایی|خودآزمایی|آزمون\s+کوتاه|س[وؤ]الات\s+(?:آزمون|خودارزیابی)|self[\s-]*test|quiz|سلب\s+مسئولیت(?:\s+پزشکی)?|تذکر\s+قانونی|disclaimer)(?=$|\s|:|—|-|\()/i;

const BOILERPLATE_DISCLAIMER_TEXT_RX =
  /این\s+(?:مقاله|مطلب)\s+صرفاً\s+جنبه\s+آموزش(?:ی|\s+علمی)\s+دارد\s+و\s+جایگزین\s+تشخیص/i;

export function stripMarkupForWordCount(raw: string): string {
  return String(raw || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, " ")
    .replace(/^\s*[-*_]{3,}\s*$/gm, " ")
    .replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*$/gm, " ")
    .replace(/\|/g, " ")
    .replace(/[*_`~>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractTextFromBlocks(blocks: DentalfyBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (!b || b.value == null) continue;
    // Never count transient image_slot metadata, media blocks, quiz widgets, or captions toward article prose
    if (b.type === "image_slot" || b.type === "image" || b.type === "video" || b.type === "pdf" || b.type === "divider" || b.type === "quiz") {
      continue;
    }
    if (typeof b.value === "string") {
      parts.push(b.value);
    } else if (typeof b.value === "object") {
      const v = b.value as Record<string, any>;
      if (v.text) parts.push(String(v.text));
      if (v.title) parts.push(String(v.title));
      if (v.code) parts.push(String(v.code));
      if (Array.isArray(v.items)) {
        parts.push(v.items.map((i: any) => (typeof i === "string" ? i : JSON.stringify(i))).join(" "));
      }
    }
  }
  return stripMarkupForWordCount(parts.join(" "));
}

/**
 * Extracts ONLY clinical article body text for length accounting:
 * Excludes FAQ sections, self-test quiz sections/blocks, references lists,
 * medical disclaimers, image captions/alt text, HTML chrome, and markdown syntax.
 */
export function extractBodyTextFromBlocks(blocks: DentalfyBlock[]): string {
  const parts: string[] = [];
  let inExcludedNonBodySection = false;

  for (const b of blocks) {
    if (!b || b.value == null) continue;
    if (b.type === "heading") {
      const v = (typeof b.value === "object" && b.value !== null ? (b.value as any) : {}) as Record<string, any>;
      const level = String(v.level || "h2").toLowerCase();
      const headingText = String(v.text || (typeof b.value === "string" ? b.value : "")).trim();
      if (level === "h2" || level === "2" || level === "h1") {
        inExcludedNonBodySection = NON_BODY_SECTION_HEADING_RX.test(headingText);
      } else if (NON_BODY_SECTION_HEADING_RX.test(headingText)) {
        inExcludedNonBodySection = true;
      }
      if (!inExcludedNonBodySection && headingText) {
        parts.push(headingText);
      }
      continue;
    }

    if (inExcludedNonBodySection) continue;
    if (b.type === "image_slot" || b.type === "image" || b.type === "video" || b.type === "pdf" || b.type === "divider" || b.type === "quiz") {
      continue;
    }

    let rawText = "";
    if (typeof b.value === "string") {
      rawText = b.value;
    } else if (typeof b.value === "object") {
      const v = b.value as Record<string, any>;
      if (b.type === "html" && v.code) rawText = String(v.code);
      else if (b.type === "list" && Array.isArray(v.items)) {
        rawText = v.items.map((i: any) => (typeof i === "string" ? i : String(i?.text || i?.label || ""))).join(" ");
      } else {
        rawText = [v.text, v.title].filter(Boolean).map(String).join(" ");
      }
    }

    if (!rawText || BOILERPLATE_DISCLAIMER_TEXT_RX.test(rawText)) {
      continue;
    }
    const clean = stripMarkupForWordCount(rawText);
    if (clean) parts.push(clean);
  }

  return parts.join(" ").replace(/\s+/g, " ").trim();
}

export function countBodyWords(blocks: DentalfyBlock[]): number {
  const txt = extractBodyTextFromBlocks(blocks);
  return txt ? txt.split(/\s+/).filter(Boolean).length : 0;
}

export function countParagraphs(blocks: DentalfyBlock[]): number {
  let count = 0;
  let inExcluded = false;
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === "heading") {
      const v = (typeof b.value === "object" && b.value !== null ? (b.value as any) : {}) as Record<string, any>;
      const h = String(v.text || (typeof b.value === "string" ? b.value : "")).trim();
      const lvl = String(v.level || "h2").toLowerCase();
      if (lvl === "h2" || lvl === "2") inExcluded = NON_BODY_SECTION_HEADING_RX.test(h);
      continue;
    }
    if (inExcluded) continue;
    if (b.type === "text" || b.type === "quote") {
      const txt = extractSingleBlockText(b);
      if (txt && txt.split(/\s+/).filter(Boolean).length >= 8 && !BOILERPLATE_DISCLAIMER_TEXT_RX.test(txt)) {
        count++;
      }
    } else if (b.type === "list") {
      count++;
    }
  }
  return count;
}

const BANNED_GENERIC_OPENERS: RegExp[] = [
  /در\s+دنیای\s+امروز/g,
  /در\s+این\s+مقاله\s+قصد\s+داریم/g,
  /در\s+این\s+مطلب\s+می‌?خواهیم\s+به\s+بررسی/g,
  /همان‌?طور\s+که\s+می‌?دانید/g,
  /در\s+عصر\s+حاضر/g,
  /از\s+دیرباز\s+تاکنون/g,
  /بدون\s+شک\s+یکی\s+از\s+مهم‌?ترین/g,
  /\bin\s+today['’]?s\s+world\b/gi,
  /\bin\s+this\s+article\s+we\s+will\s+discuss\b/gi,
];

function extractSingleBlockText(b: DentalfyBlock): string {
  if (!b || b.value == null) return "";
  if (b.type === "image_slot" || b.type === "image" || b.type === "video" || b.type === "pdf" || b.type === "divider") {
    return "";
  }
  if (typeof b.value === "string") return b.value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const v = b.value as Record<string, any>;
  if (b.type === "list" && Array.isArray(v.items)) {
    return v.items.map((i: any) => (typeof i === "string" ? i : JSON.stringify(i))).join(" ").trim();
  }
  if (b.type === "html" && v.code) return String(v.code).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return String(v.text || v.title || v.question || v.caption || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Evaluates section depth, concrete clinical details, banned generic clichés,
 * and inter-section paragraph duplication so generic padded drafts are flagged by heading.
 */
export function analyzeSectionSpecificityAndGenericity(
  blocks: DentalfyBlock[],
  options?: { minWordsPerH2?: number }
): GenericityDiagnostics {
  const minWordsPerH2 = options?.minWordsPerH2 ?? 110;
  const fullText = extractTextFromBlocks(blocks);

  const bannedFillerHits: string[] = [];
  for (const rx of BANNED_GENERIC_OPENERS) {
    const matches = fullText.match(rx);
    if (matches) {
      for (const m of matches) {
        if (!bannedFillerHits.includes(m.trim())) {
          bannedFillerHits.push(m.trim());
        }
      }
    }
  }

  let concreteItemsCount = 0;
  const paragraphTokensList: Array<{ heading: string; tokens: Set<string>; raw: string }> = [];
  const h2Sections: Array<{ heading: string; wordCount: number; hasConcreteElement: boolean; issues: string[] }> = [];
  let currentSec: { heading: string; words: number; hasConcreteElement: boolean } | null = null;

  const isExemptNonBodyHeading = (h: string) =>
    /^(منابع(?:\s+علمی(?:\s+و\s+مراجع(?:\s+تاییدشده)?)?)?|فهرست\s+منابع|مراجع|references|سوالات\s+متداول(?:\s+بالینی)?|پرسش‌های\s+متداول|پرسش\s+و\s+پاسخ|faq|آزمون(?:\s+کوتاه)?\s+خودارزیابی(?:\s+بالینی)?)$/i.test(
      h.trim()
    );

  const flushSection = () => {
    if (!currentSec) return;
    if (isExemptNonBodyHeading(currentSec.heading)) {
      currentSec = null;
      return;
    }
    const issues: string[] = [];
    if (currentSec.words < minWordsPerH2) {
      issues.push(`حجم بخش «${currentSec.heading}» (${currentSec.words} کلمه) کمتر از حداقل ${minWordsPerH2} کلمه است.`);
    }
    h2Sections.push({
      heading: currentSec.heading,
      wordCount: currentSec.words,
      hasConcreteElement: currentSec.hasConcreteElement,
      issues,
    });
    currentSec = null;
  };

  for (const b of blocks) {
    if (!b) continue;
    if (b.type === "heading") {
      const v = (typeof b.value === "object" && b.value !== null ? (b.value as any) : {}) as Record<string, any>;
      const level = String(v.level || "h2").toLowerCase();
      const headingText = String(v.text || (typeof b.value === "string" ? b.value : "")).trim();
      if (level === "h2" || level === "2" || !currentSec) {
        flushSection();
        currentSec = { heading: headingText || "بخش بدون عنوان", words: 0, hasConcreteElement: false };
      } else if (currentSec) {
        currentSec.words += headingText.split(/\s+/).filter(Boolean).length;
      }
      continue;
    }

    const txt = extractSingleBlockText(b);
    const wCount = txt ? txt.split(/\s+/).filter(Boolean).length : 0;

    if (b.type === "list") {
      concreteItemsCount++;
      if (currentSec) currentSec.hasConcreteElement = true;
    } else if (b.type === "quote") {
      concreteItemsCount++;
      if (currentSec) currentSec.hasConcreteElement = true;
    } else if (b.type === "html") {
      const rawHtml = typeof (b.value as any)?.code === "string" ? String((b.value as any).code) : JSON.stringify(b.value || "");
      if (/<table|<ul|<ol/i.test(rawHtml)) {
        concreteItemsCount++;
        if (currentSec) currentSec.hasConcreteElement = true;
      }
    } else if (b.type === "text" && wCount >= 20) {
      if (/(?:\b\d+(?:\.\d+)?\s*(?:mm|%|mg|sec|min|ml|°C|میلی‌?متر|درصد|ثانیه|دقیقه|گرم|ساعت|بار|مرحله|گام)|گام\s+[۱-۹0-9]|مرحله\s+[۱-۹0-9]|سناریوی\s+بالینی\s+فرضی)/i.test(txt)) {
        concreteItemsCount++;
        if (currentSec) currentSec.hasConcreteElement = true;
      }
      const tokens = new Set(txt.toLowerCase().split(/\s+/).filter((t) => t.length >= 3));
      if (tokens.size >= 12) {
        paragraphTokensList.push({
          heading: currentSec?.heading || "مقدمه",
          tokens,
          raw: txt,
        });
      }
    }

    if (currentSec) {
      currentSec.words += wCount;
    }
  }
  flushSection();

  // Detect duplicated or near-identical paragraphs across sections
  let repeatedParagraphsCount = 0;
  const failingHeadingsSet = new Set<string>();
  for (let i = 0; i < paragraphTokensList.length; i++) {
    for (let j = i + 1; j < paragraphTokensList.length; j++) {
      const a = paragraphTokensList[i];
      const b = paragraphTokensList[j];
      if (a.raw === b.raw) {
        repeatedParagraphsCount++;
        failingHeadingsSet.add(b.heading);
        continue;
      }
      let intersection = 0;
      for (const tk of a.tokens) {
        if (b.tokens.has(tk)) intersection++;
      }
      const union = a.tokens.size + b.tokens.size - intersection;
      if (union > 0 && intersection / union >= 0.85) {
        repeatedParagraphsCount++;
        failingHeadingsSet.add(b.heading);
      }
    }
  }

  const thinSections = h2Sections.filter((s) => s.issues.length > 0);
  for (const s of thinSections) {
    failingHeadingsSet.add(s.heading);
  }

  let genericityScore = 92;
  genericityScore -= Math.min(30, bannedFillerHits.length * 10);
  genericityScore -= Math.min(35, thinSections.length * 9);
  genericityScore -= Math.min(30, repeatedParagraphsCount * 15);
  if (concreteItemsCount === 0) genericityScore -= 22;
  else if (concreteItemsCount < 3) genericityScore -= 10;

  const sectionWordCounts: SectionWordCountItem[] = h2Sections.map((s) => ({
    heading: s.heading,
    wordCount: s.wordCount,
    minRecommendedWords: minWordsPerH2,
    isThin: s.issues.length > 0,
  }));

  return {
    genericityScore: Math.max(10, Math.min(100, genericityScore)),
    h2SectionCount: h2Sections.length,
    thinSections,
    sectionWordCounts,
    concreteItemsCount,
    bannedFillerHits,
    repeatedParagraphsCount,
    failingSectionHeadings: Array.from(failingHeadingsSet),
  };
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

export interface GarbledPersianTermHit {
  matched: string;
  replacement: string;
  severity: "moderate" | "serious";
}

const UNCONDITIONAL_GARBLED_PERSIAN_PATTERNS: Array<{
  rx: RegExp;
  replacement: string;
  severity: "moderate" | "serious";
}> = [
  { rx: /اگزکتراکت|اگزترکت|اگزتراکشن/g, replacement: "کشیدن دندان (اکسترکشن)", severity: "serious" },
  { rx: /بوکولیگوال|بوکولنگوال|باکولیگوال/g, replacement: "باکولینگوال (دهلیزی-زبانی)", severity: "serious" },
  { rx: /آوئیولار|آوئیول(?![\u0600-\u06FF])|آلویولار/g, replacement: "آلوئولار", severity: "serious" },
  { rx: /مزیوستیر/g, replacement: "مزیالی / دیستالی (در محور مزیودیستال)", severity: "serious" },
  { rx: /مزیوکی|دیستوکی/g, replacement: "مزیال / دیستال", severity: "serious" },
  { rx: /مزیوکلاسیون/g, replacement: "انحراف مزیالی / مال‌اکلوژن مزیال", severity: "serious" },
  { rx: /اندودانتیستری|پریودانتیستری|ارتودانتیستری/g, replacement: "اندودنتیکس / پریودنتیکس / ارتودنسی", severity: "moderate" },
  { rx: /سمان‌?تاسیون/g, replacement: "سمان‌کردن (سمانتاسیون)", severity: "moderate" },
  { rx: /اپیکالیت(?![\u0600-\u06FF])/g, replacement: "اپیکال", severity: "moderate" },
  { rx: /پری[\s\u200c]*آمیکال|پری[\s\u200c]*آپیکالیت/g, replacement: "پری‌اپیکال", severity: "serious" },
  { rx: /پر[هه‌][\s\u200c]*پرپریشن|پر[هه‌][\s\u200c]*پریشن/g, replacement: "آماده‌سازی کانال (پرپریشن)", severity: "serious" },
  { rx: /او?وربروز/g, replacement: "کاربرد بیش‌ازحد / سایش (ابریژن)", severity: "serious" },
];

const ORTHO_CONTEXT_RX = /ارتودنسی|براکت|آرچ‌?وایر|تورک|تاج\s+و\s+ریشه|باکولینگوال|کنترل\s+ریشه|تیپینگ/i;
const GARBLED_ORTHO_TIPPING_RX = /تپینگ(?![\s\u200c]*(?:تست|دق|صدا|percussion))/g;

/**
 * Detects phonetic hallucinations and garbled Persian transliterations of dental terms
 * (e.g., «اگزکتراکت», «تپینگ» in ortho, «پری‌آمیکال», «پره‌پرپریشن», «اوربروز»).
 */
export function detectGarbledPersianDentalTerms(fullText: string): GarbledPersianTermHit[] {
  const text = String(fullText || "");
  if (!text) return [];
  const hits: GarbledPersianTermHit[] = [];
  const seenMatched = new Set<string>();

  for (const pat of UNCONDITIONAL_GARBLED_PERSIAN_PATTERNS) {
    const matches = text.match(pat.rx);
    if (matches && matches.length > 0) {
      const m = matches[0].trim();
      if (!seenMatched.has(m)) {
        seenMatched.add(m);
        hits.push({ matched: m, replacement: pat.replacement, severity: pat.severity });
      }
    }
  }

  if (ORTHO_CONTEXT_RX.test(text)) {
    const tippingMatches = text.match(GARBLED_ORTHO_TIPPING_RX);
    if (tippingMatches && tippingMatches.length > 0 && !seenMatched.has("تپینگ")) {
      seenMatched.add("تپینگ");
      hits.push({
        matched: "تپینگ",
        replacement: "تیپینگ (Tipping / خم‌شدن تاج دندان)",
        severity: "serious",
      });
    }
  }

  // Merge any additional garbled spellings detected by canonical glossary.ts
  const glossaryRes = validatePersianDentalTerminology(text);
  for (const flag of glossaryRes.flags) {
    if (flag.kind !== "garbled_spelling") continue;
    const m = flag.term.trim();
    if (m && !seenMatched.has(m)) {
      seenMatched.add(m);
      hits.push({
        matched: m,
        replacement: flag.suggestion,
        severity: flag.severity === "serious" ? "serious" : "moderate",
      });
    }
  }

  return hits;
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
  const bodyText = extractBodyTextFromBlocks(input.blocks);
  const fullText = `${input.title} ${input.summary} ${extractTextFromBlocks(input.blocks)}`;
  const bodyWordsList = bodyText.split(/\s+/).filter(Boolean);
  const wordCount = bodyWordsList.length;
  const words = fullText.split(/\s+/).filter(Boolean);
  const persianRatio = computePersianCharacterRatio(fullText);
  const terminology = analyzeDentalTerminology(fullText);
  const provisionalMinWords = Math.max(100, Number(input.minWordCount ?? 250) || 250);
  const effectiveDepth: ContentDepthKey = input.contentDepth
    ? normalizeContentDepth(input.contentDepth)
    : provisionalMinWords >= 2400
    ? "deep"
    : provisionalMinWords >= 2000
    ? "detailed"
    : "standard";
  const depthProfile = getDepthProfile(effectiveDepth);
  const effectiveMinWordCount =
    input.minWordCount !== undefined && input.minWordCount !== null
      ? Math.max(100, Number(input.minWordCount) || 250)
      : input.contentDepth === "deep" || input.contentDepth === "comprehensive" || input.contentDepth === "detailed"
      ? depthProfile.minWords
      : 250;
  const garbledPersianHits = detectGarbledPersianDentalTerms(fullText);
  const terminologyValidation = validatePersianDentalTerminology(fullText, {
    blockingErrorThreshold: effectiveDepth === "deep" || effectiveDepth === "comprehensive" ? 1 : 2,
  });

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

  const inferredTargetWords =
    input.targetWordCount ??
    (effectiveMinWordCount >= 600 ? depthProfile.targetWords : null);
  const strictAntiGeneric = Boolean(input.strictAntiGenericCheck ?? effectiveMinWordCount >= 600);
  const minWordsPerH2 =
    effectiveMinWordCount >= 1800
      ? 150
      : effectiveMinWordCount >= 900
      ? 110
      : effectiveMinWordCount >= 400
      ? 60
      : 25;
  const genericityDiagnostics = analyzeSectionSpecificityAndGenericity(input.blocks, { minWordsPerH2 });

  // Deterministic baselines per dimension (0..100)
  const structureScoreDet = Math.min(
    100,
    (headingsCount >= 5 ? 54 : headingsCount >= 3 ? 46 : headingsCount * 15) +
      (hasChecklistOrTable ? 22 : 6) +
      (wordCount >= (inferredTargetWords ? Math.round(inferredTargetWords * 0.6) : 450)
        ? 24
        : wordCount >= 280
        ? 16
        : 6)
  );
  const rawPersianScoreDet = persianRatio >= 0.65 ? 95 : persianRatio >= 0.45 ? 78 : persianRatio >= 0.35 ? 60 : 25;
  const persianScoreDet = wordCount < 100 ? Math.min(rawPersianScoreDet, 65) : rawPersianScoreDet;
  const seoScoreDet =
    (input.seoTitle && input.seoTitle.length >= 15 ? 45 : 22) +
    (input.seoDescription && input.seoDescription.length >= 50 ? 45 : 22) +
    (headingsCount >= 3 ? 10 : headingsCount >= 1 ? 5 : 0);

  const uniqueTokens = new Set(words.map((w) => w.toLowerCase()));
  const lexicalDiversity = wordCount > 0 ? uniqueTokens.size / wordCount : 0;
  const ttrThreshold = wordCount > 1500 ? 0.14 : wordCount > 800 ? 0.19 : 0.24;
  const repetitionPenalty = wordCount > 200 && lexicalDiversity < ttrThreshold ? 22 : 0;

  let completenessScoreDet: number;
  if (inferredTargetWords && inferredTargetWords > 0) {
    const ratio = wordCount / inferredTargetWords;
    if (wordCount < effectiveMinWordCount) {
      completenessScoreDet = Math.min(40, Math.max(8, Math.round((wordCount / effectiveMinWordCount) * 40)));
    } else if (ratio >= 0.9) completenessScoreDet = 94;
    else if (ratio >= 0.75) completenessScoreDet = 86;
    else if (ratio >= 0.6) completenessScoreDet = 78;
    else completenessScoreDet = 68;
    if (strictAntiGeneric && genericityDiagnostics.thinSections.length > 0) {
      completenessScoreDet = Math.max(30, completenessScoreDet - Math.min(20, genericityDiagnostics.thinSections.length * 5));
    }
  } else {
    completenessScoreDet = wordCount >= 550 ? 90 : wordCount >= 400 ? 82 : wordCount >= 280 ? 72 : wordCount >= 180 ? 50 : 24;
  }

  const practicalScoreDet =
    inferredTargetWords && inferredTargetWords >= 1200
      ? wordCount < effectiveMinWordCount
        ? 42
        : genericityDiagnostics.concreteItemsCount >= 4
        ? 88
        : genericityDiagnostics.concreteItemsCount >= 2
        ? 78
        : 58
      : wordCount >= 450
      ? 86
      : wordCount >= 280
      ? 76
      : wordCount >= 150
      ? 48
      : 25;
  const clarityScoreDet =
    (wordCount < 150 ? 48 : terminology.hasInlineDefinitions ? 88 : 82) - (headingsCount === 0 ? 15 : 0);
  const scientificScoreDet =
    input.references.length === 0
      ? 34
      : refValidation.unverifiedCount > 0
      ? Math.max(20, 82 - (25 + refValidation.unverifiedCount * 12))
      : 88;
  const baseOriginalityDet = wordCount < 120 ? 55 : Math.max(25, 86 - repetitionPenalty);
  const originalityScoreDet = strictAntiGeneric
    ? Math.round(baseOriginalityDet * 0.5 + genericityDiagnostics.genericityScore * 0.5)
    : baseOriginalityDet;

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
  if (garbledPersianHits.length > 0) {
    const hitList = garbledPersianHits.map((h) => `«${h.matched}» ← «${h.replacement}»`).join("، ");
    categorizedIssues.push({
      severity: garbledPersianHits.length >= 2 || garbledPersianHits.some((h) => h.severity === "serious") ? "serious" : "moderate",
      dimension: "persianQuality",
      message: `واژگان تخصصی فارسی مخدوش یا غلط‌املا در متن مشاهده شد: ${hitList}`,
      evidence: garbledPersianHits.map((h) => h.matched).join(" | "),
      recommendation: `عبارات مخدوش را به معادل معیار فارسی دندانپزشکی اصلاح کنید: ${hitList}`,
      pointsDeducted: Math.min(48, garbledPersianHits.length * 14),
    });
    if (garbledPersianHits.length >= 3) {
      const critMsg = `تکرار متعدد واژگان تخصصی مخدوش و غیراستاندارد فارسی (${garbledPersianHits.map((h) => h.matched).join("، ")}) نیازمند بازنویسی اصطلاحات است.`;
      criticalFailures.push(critMsg);
      categorizedIssues.push({
        severity: "serious",
        dimension: "scientificAccuracy",
        message: critMsg,
        evidence: garbledPersianHits.map((h) => `${h.matched}->${h.replacement}`).join(" | "),
        recommendation: "تمامی اصطلاحات انگلیسی معادل‌یابی‌شده را به املای رسمی فارسی دندانپزشکی اصلاح کنید.",
        pointsDeducted: 16,
      });
    }
  }
  if (wordCount < effectiveMinWordCount) {
    const thresholdLabel = effectiveMinWordCount === 250 ? "۲۵۰ کلمه" : `${effectiveMinWordCount} کلمه`;
    const msg = `حجم محتوای مقاله (${wordCount} کلمه) کمتر از حداقل استاندارد ${thresholdLabel} است.`;
    categorizedIssues.push({
      severity: "serious",
      dimension: "completeness",
      message: msg,
      evidence: `wordCount=${wordCount}, minWordCount=${effectiveMinWordCount}`,
      recommendation: "بخش‌های بالینی، پروتکل گام‌به‌گام، سناریوی آموزشی و جزئیات مبتنی بر شواهد را گسترش دهید.",
      pointsDeducted: 32,
    });
  }
  if (genericityDiagnostics.bannedFillerHits.length > 0) {
    categorizedIssues.push({
      severity: genericityDiagnostics.bannedFillerHits.length >= 2 && strictAntiGeneric ? "serious" : "moderate",
      dimension: "originality",
      message: `عبارات کلیشه‌ای و عمومی در متن دیده شد: ${genericityDiagnostics.bannedFillerHits.join("، ")}`,
      evidence: genericityDiagnostics.bannedFillerHits.join(" | "),
      recommendation: "مقدمه را با یک قلاب بالینی واقعی و جزئیات تخصصی آغاز کرده و جملات کلیشه‌ای را حذف کنید.",
      pointsDeducted: Math.min(20, genericityDiagnostics.bannedFillerHits.length * 8),
    });
  }
  if (strictAntiGeneric) {
    if (genericityDiagnostics.repeatedParagraphsCount > 0) {
      categorizedIssues.push({
        severity: genericityDiagnostics.repeatedParagraphsCount >= 2 ? "critical" : "serious",
        dimension: "originality",
        message: `${genericityDiagnostics.repeatedParagraphsCount} پاراگراف تکراری یا بسیار مشابه بین بخش‌ها شناسایی شد.`,
        evidence: genericityDiagnostics.failingSectionHeadings.join("، "),
        recommendation: "بخش‌های تکراری را با جزئیات جدید و غیرتکراری بازنویسی کنید.",
        pointsDeducted: Math.min(35, genericityDiagnostics.repeatedParagraphsCount * 14),
      });
    }
    if (genericityDiagnostics.thinSections.length > 0) {
      categorizedIssues.push({
        severity: genericityDiagnostics.thinSections.length >= 3 ? "serious" : "moderate",
        dimension: "completeness",
        message: `${genericityDiagnostics.thinSections.length} بخش H2 بیش از حد کوتاه/کم‌عمق است: ${genericityDiagnostics.thinSections
          .slice(0, 4)
          .map((s) => `${s.heading} (${s.wordCount} کلمه)`)
          .join("، ")}`,
        evidence: genericityDiagnostics.thinSections.map((s) => `${s.heading}:${s.wordCount}`).join(" | "),
        recommendation: "هر بخش H2 را با پروتکل گام‌به‌گام، معیارهای انتخاب بیمار و شواهد مستند بسط دهید.",
        pointsDeducted: Math.min(24, genericityDiagnostics.thinSections.length * 6),
      });
    }
    if (genericityDiagnostics.concreteItemsCount < 3) {
      categorizedIssues.push({
        severity: genericityDiagnostics.concreteItemsCount === 0 ? "serious" : "moderate",
        dimension: "practicalUsefulness",
        message: `عناصر بالینی مشخص (لیست گام‌به‌گام، جدول مقایسه‌ای html، مقادیر مستند یا سناریوی بالینی فرضی) ناکافی است (${genericityDiagnostics.concreteItemsCount} مورد).`,
        evidence: `concreteItemsCount=${genericityDiagnostics.concreteItemsCount}`,
        recommendation: "حداقل ۳ جزء کاربردی شامل جدول مقایسه‌ای html، چک‌لیست مرحله‌ای و سناریوی فرضی برچسب‌خورده اضافه کنید.",
        pointsDeducted: 16,
      });
    }
  }
  const genericityResolvedByRevision =
    Boolean(input.wasRevisedAfterReview) &&
    !input.aiReportedFreshPostRevision &&
    genericityDiagnostics.genericityScore >= 80 &&
    genericityDiagnostics.thinSections.length === 0 &&
    genericityDiagnostics.repeatedParagraphsCount === 0 &&
    genericityDiagnostics.bannedFillerHits.length === 0;

  if (!genericityResolvedByRevision) {
    for (const genIssue of input.aiGenericityIssues || []) {
      const trimmed = String(genIssue || "").trim();
      if (!trimmed) continue;
      categorizedIssues.push({
        severity: "moderate",
        dimension: "originality",
        message: `نقد کلی‌گویی: ${trimmed}`,
        recommendation: "پاسخ‌ها و پروتکل‌های بخش مربوطه را با شواهد اختصاصی بازنویسی کنید.",
        pointsDeducted: 10,
      });
    }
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
    const isSeverelyShort =
      wordCount < effectiveMinWordCount && (effectiveMinWordCount >= 600 || wordCount < 250);
    const shortfallRatio = effectiveMinWordCount > 0 ? Math.max(0, Math.min(1, wordCount / effectiveMinWordCount)) : 1;
    const depthCeiling = Math.max(25, Math.min(70, Math.round(26 + shortfallRatio * 44)));

    if (key === "logicalStructure" || key === "persianQuality" || key === "seoQuality") {
      blendedBase =
        rawAiScore !== null
          ? Number((baseAiOrImputed * 0.6 + detScore * 0.4).toFixed(1))
          : detScore;
      if (key === "persianQuality" && garbledPersianHits.length >= 2) {
        blendedBase = Math.min(blendedBase, 68);
      }
      if (key === "logicalStructure" && isSeverelyShort) {
        blendedBase = Math.min(blendedBase, Math.round(depthCeiling + 14));
      }
    } else if (key === "completeness" && wordCount < effectiveMinWordCount) {
      // Short articles (< effectiveMinWordCount) cannot receive inflated completeness from AI alone
      blendedBase = Math.min(blendedBase, detScore);
    } else if (isSeverelyShort && key === "practicalUsefulness") {
      blendedBase = Math.min(blendedBase, Math.max(detScore, depthCeiling));
    } else if (isSeverelyShort && key === "educationalClarity") {
      blendedBase = Math.min(blendedBase, Math.round(depthCeiling + 10));
    } else if (isSeverelyShort && key === "scientificAccuracy") {
      blendedBase = Math.min(blendedBase, Math.round(depthCeiling + 15));
    } else if (key === "originality" && (isSeverelyShort || (strictAntiGeneric && genericityDiagnostics.genericityScore < 75))) {
      if (isSeverelyShort) {
        blendedBase = Math.min(blendedBase, Math.round(depthCeiling + 6));
      }
      if (strictAntiGeneric && genericityDiagnostics.genericityScore < 75) {
        blendedBase = Math.min(blendedBase, Number(((blendedBase + genericityDiagnostics.genericityScore) / 2).toFixed(1)));
      }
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
  let overallScore = totalWeight > 0 ? Number((weightedSum / totalWeight).toFixed(1)) : 0;

  // Hard Workstream H cap: an article below effectiveMinWordCount can NEVER score > 60
  if (wordCount < effectiveMinWordCount) {
    overallScore = Math.min(overallScore, 60);
  }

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
  if (wordCount < effectiveMinWordCount) {
    const thresholdLabel = effectiveMinWordCount === 250 ? "۲۵۰ کلمه" : `${effectiveMinWordCount} کلمه`;
    gateFailureReasons.push(`طول بدنه مقاله (${wordCount} کلمه) کمتر از حداقل مجاز ${thresholdLabel} است.`);
  }
  if (terminologyValidation.blocked) {
    gateFailureReasons.push(
      `تعداد خطاهای واژگانی/املای تخصصی دندانپزشکی (${terminologyValidation.errorCount} مورد) از حد مجاز بیشتر است: ${terminologyValidation.flags
        .filter((f) => f.kind === "garbled_spelling")
        .map((f) => `${f.term} ← ${f.suggestion}`)
        .join("، ")}`
    );
  }
  if (strictAntiGeneric) {
    if (genericityDiagnostics.repeatedParagraphsCount >= 2) {
      gateFailureReasons.push(`تکرار پاراگراف بین بخش‌ها (${genericityDiagnostics.repeatedParagraphsCount} مورد) شناسایی شد.`);
    }
    if (genericityDiagnostics.bannedFillerHits.length >= 2) {
      gateFailureReasons.push(`محتوای کلیشه‌ای بیش‌ازحد (${genericityDiagnostics.bannedFillerHits.join("، ")}) در مقاله وجود دارد.`);
    }
    if (genericityDiagnostics.thinSections.length > 0) {
      const thinList = genericityDiagnostics.thinSections
        .slice(0, 3)
        .map((s) => `${s.heading} (${s.wordCount} کلمه)`)
        .join("، ");
      gateFailureReasons.push(
        `عمق بخش‌های مقاله ناکافی است (${genericityDiagnostics.thinSections.length} از ${Math.max(1, genericityDiagnostics.h2SectionCount)} بخش H2 کمتر از حداقل مجاز هستند: ${thinList}).`
      );
    }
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
    minWordCountUsed: effectiveMinWordCount,
    targetWordCountUsed: inferredTargetWords,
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
    terminologyFlags: terminologyValidation.flags,
    terminologyBlocked: terminologyValidation.blocked,
    sectionWordCounts: genericityDiagnostics.sectionWordCounts,
    genericityDiagnostics,
    reviewerSummary,
    revisionNotes,
  };
}
