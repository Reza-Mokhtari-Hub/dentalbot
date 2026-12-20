import type { TerminologyFlag } from "../types.ts";

export interface DentalGlossaryEntry {
  id: string;
  canonicalPersian: string;
  english: string;
  englishAliases?: string[];
  acceptedVariants: string[];
  wrongVariants: string[];
  domain: "general" | "endodontics" | "orthodontics" | "restorative" | "periodontics" | "surgery_implant";
  /** Optional context regex required before flagging ambiguous wrong variants (e.g. تپینگ in ortho vs percussion tapping test) */
  wrongVariantContextRx?: RegExp;
  /** Whether omitting English equivalent on first mention emits a warning flag */
  checkEnglishOnFirstUse?: boolean;
}

export const PERSIAN_DENTAL_GLOSSARY: DentalGlossaryEntry[] = [
  {
    id: "extraction",
    canonicalPersian: "کشیدن دندان (اکسترکشن)",
    english: "Extraction",
    englishAliases: ["Tooth Extraction", "Exodontia"],
    acceptedVariants: ["کشیدن دندان", "اکسترکشن", "خارج‌سازی دندان", "خارج کردن دندان"],
    wrongVariants: ["اگزکتراکت", "اگزترکت", "اگزتراکشن", "اکزتراکت"],
    domain: "surgery_implant",
  },
  {
    id: "tipping",
    canonicalPersian: "تیپینگ",
    english: "Tipping",
    englishAliases: ["Crown Tipping", "Uncontrolled Tipping", "Controlled Tipping"],
    acceptedVariants: ["تیپینگ", "خم‌شدن تاج"],
    wrongVariants: ["تپینگ"],
    wrongVariantContextRx: /ارتودنسی|براکت|آرچ‌?وایر|تورک|تاج\s+و\s+ریشه|باکولینگوال|کنترل\s+ریشه|تیپینگ/i,
    domain: "orthodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "torque",
    canonicalPersian: "تورک",
    english: "Torque",
    englishAliases: ["Root Torque", "Buccolingual Torque", "Third-Order Bend"],
    acceptedVariants: ["تورک", "گشتاور"],
    wrongVariants: ["تورکو", "ترکیو"],
    domain: "orthodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "buccolingual",
    canonicalPersian: "باکولینگوال",
    english: "Buccolingual",
    acceptedVariants: ["باکولینگوال", "دهلیزی-زبانی"],
    wrongVariants: ["بوکولیگوال", "بوکولنگوال", "باکولیگوال", "بوکولینگال"],
    domain: "general",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "alveolar",
    canonicalPersian: "آلوئولار",
    english: "Alveolar",
    englishAliases: ["Alveolar Bone", "Alveolar Crest", "Alveolar Ridge"],
    acceptedVariants: ["آلوئولار", "استخوان آلوئول"],
    wrongVariants: ["آوئیولار", "آلویولار", "آلوئولر"],
    domain: "general",
  },
  {
    id: "mesial_distal",
    canonicalPersian: "مزیال / دیستال",
    english: "Mesial / Distal",
    englishAliases: ["Mesial", "Distal", "Mesiodistal"],
    acceptedVariants: ["مزیال", "دیستال", "مزیودیستال"],
    wrongVariants: ["مزیوستیر", "مزیوکی", "دیستوکی", "مزیوکلاسیون"],
    domain: "general",
  },
  {
    id: "endodontics",
    canonicalPersian: "اندودنتیکس",
    english: "Endodontics",
    englishAliases: ["Endodontic", "Root Canal Therapy"],
    acceptedVariants: ["اندودنتیکس", "درمان ریشه"],
    wrongVariants: ["اندودانتیستری", "اندودنتیستری", "اندودونتیستری"],
    domain: "endodontics",
  },
  {
    id: "periodontics",
    canonicalPersian: "پریودنتیکس",
    english: "Periodontics",
    englishAliases: ["Periodontology", "Periodontal"],
    acceptedVariants: ["پریودنتیکس", "پریودنتولوژی"],
    wrongVariants: ["پریودانتیستری", "پریودنتیستری"],
    domain: "periodontics",
  },
  {
    id: "orthodontics",
    canonicalPersian: "ارتودنسی",
    english: "Orthodontics",
    englishAliases: ["Orthodontic"],
    acceptedVariants: ["ارتودنسی"],
    wrongVariants: ["ارتودانتیستری", "اورتودانتیک"],
    domain: "orthodontics",
  },
  {
    id: "apical",
    canonicalPersian: "اپیکال",
    english: "Apical",
    englishAliases: ["Apical Constriction", "Apical Foramen"],
    acceptedVariants: ["اپیکال", "انتهای ریشه"],
    wrongVariants: ["اپیکالیت"],
    domain: "endodontics",
  },
  {
    id: "periapical",
    canonicalPersian: "پری‌اپیکال",
    english: "Periapical",
    englishAliases: ["Periapical Tissue", "Periapical Lesion", "Periapical Radiograph"],
    acceptedVariants: ["پری‌اپیکال", "پری اپیکال"],
    wrongVariants: ["پری‌آمیکال", "پری آمیکال", "پری‌آپیکالیت", "پری اپیکالیت"],
    domain: "endodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "canal_preparation",
    canonicalPersian: "آماده‌سازی کانال (پرپریشن)",
    english: "Canal Preparation",
    englishAliases: ["Root Canal Preparation", "Chemo-mechanical Preparation", "Over-preparation"],
    acceptedVariants: ["آماده‌سازی کانال", "آماده سازی کانال", "پرپریشن"],
    wrongVariants: ["پره‌پرپریشن", "پره پرپریشن", "پره‌پریشن", "پره پریشن"],
    domain: "endodontics",
  },
  {
    id: "garbled_overuse_abrasion",
    canonicalPersian: "کاربرد بیش‌ازحد / سایش (ابریژن)",
    english: "Overuse / Abrasion",
    acceptedVariants: ["کاربرد بیش‌ازحد", "استفاده بیش‌ازحد", "ابریژن", "سایش دندانی"],
    wrongVariants: ["اوربروز", "اووربروز"],
    domain: "general",
  },
  {
    id: "cementation",
    canonicalPersian: "سمان‌کردن (سمانتاسیون)",
    english: "Cementation",
    englishAliases: ["Luting", "Adhesive Cementation"],
    acceptedVariants: ["سمان‌کردن", "سمان کردن", "سمانتاسیون"],
    wrongVariants: ["سمان‌تاسیون", "سمنتیشن"],
    domain: "restorative",
  },
  {
    id: "ledge_formation",
    canonicalPersian: "پله کانالی (لج)",
    english: "Ledge Formation",
    englishAliases: ["Ledge", "Canal Ledge"],
    acceptedVariants: ["پله کانالی", "ایجاد پله", "لج"],
    wrongVariants: ["لجیشن", "لیج کانالی"],
    domain: "endodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "zipping_transportation",
    canonicalPersian: "انحراف مسیر کانال (ترنسپورتیشن / زیپینگ)",
    english: "Canal Transportation",
    englishAliases: ["Zipping", "Apical Transportation", "Transportation"],
    acceptedVariants: ["انحراف مسیر کانال", "ترنسپورتیشن", "زیپینگ"],
    wrongVariants: ["ترانسپورتاسیون کانالی"],
    domain: "endodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "working_length",
    canonicalPersian: "طول کارکرد",
    english: "Working Length",
    englishAliases: ["WL"],
    acceptedVariants: ["طول کارکرد"],
    wrongVariants: ["ورکینگ لنگت"],
    domain: "endodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "obturation",
    canonicalPersian: "اوبتوراسیون (پرکردن کانال)",
    english: "Obturation",
    englishAliases: ["Root Canal Obturation", "Thermoplasticized Obturation"],
    acceptedVariants: ["اوبتوراسیون", "پرکردن کانال"],
    wrongVariants: ["اوبتوراسیونت", "ابتوریشن"],
    domain: "endodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "gutta_percha",
    canonicalPersian: "گوتاپرکا",
    english: "Gutta-Percha",
    englishAliases: ["Gutta Percha", "GP"],
    acceptedVariants: ["گوتاپرکا"],
    wrongVariants: ["گوتاپرچا", "گوتا پرچا"],
    domain: "endodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "rubber_dam",
    canonicalPersian: "رابردم",
    english: "Rubber Dam",
    englishAliases: ["Dental Dam"],
    acceptedVariants: ["رابردم", "ایزولاسیون با رابردم"],
    wrongVariants: ["رابر دام"],
    domain: "general",
  },
  {
    id: "anchorage",
    canonicalPersian: "انکوریج",
    english: "Anchorage",
    englishAliases: ["TAD", "Temporary Anchorage Device"],
    acceptedVariants: ["انکوریج", "تکیه‌گاه ارتودنسی"],
    wrongVariants: ["انکوراژ"],
    domain: "orthodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "osseointegration",
    canonicalPersian: "استئواینتگریشن",
    english: "Osseointegration",
    acceptedVariants: ["استئواینتگریشن", "اسئواینتگریشن", "یکپارچگی استخوانی"],
    wrongVariants: ["اوسئواینتگراسیون", "استواینتگریشن"],
    domain: "surgery_implant",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "root_resorption",
    canonicalPersian: "تحلیل ریشه (رزورپشن)",
    english: "Root Resorption",
    englishAliases: ["External Root Resorption", "Internal Root Resorption", "Resorption"],
    acceptedVariants: ["تحلیل ریشه", "رزورپشن"],
    wrongVariants: ["رزوربسیون"],
    domain: "endodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "bioceramic",
    canonicalPersian: "بیوسرامیک",
    english: "Bioceramic",
    englishAliases: ["MTA", "Biodentine", "Calcium Silicate"],
    acceptedVariants: ["بیوسرامیک", "بیوسرامیکی"],
    wrongVariants: ["بایوسرامیکیت"],
    domain: "endodontics",
  },
  {
    id: "occlusion",
    canonicalPersian: "اکلوژن",
    english: "Occlusion",
    englishAliases: ["Occlusal", "Centric Occlusion"],
    acceptedVariants: ["اکلوژن", "اکلوزال"],
    wrongVariants: ["اوکلوژن", "اکلوسیون"],
    domain: "general",
  },
  {
    id: "hybrid_layer",
    canonicalPersian: "لایه هیبرید",
    english: "Hybrid Layer",
    acceptedVariants: ["لایه هیبرید"],
    wrongVariants: ["لایه هایبریدی"],
    domain: "restorative",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "perforation",
    canonicalPersian: "پرفوراسیون",
    english: "Perforation",
    englishAliases: ["Strip Perforation", "Furcation Perforation"],
    acceptedVariants: ["پرفوراسیون", "سوراخ‌شدگی"],
    wrongVariants: ["پرفوراسیونیت", "پرفوریشن"],
    domain: "endodontics",
    checkEnglishOnFirstUse: true,
  },
  {
    id: "abutment",
    canonicalPersian: "اباتمنت",
    english: "Abutment",
    englishAliases: ["Implant Abutment", "Healing Abutment", "Zirconia Abutment", "Titanium Abutment"],
    acceptedVariants: ["اباتمنت"],
    wrongVariants: ["ابزرنت", "ابازنت", "اباتمان", "آباتمان", "ابتمنت"],
    domain: "surgery_implant",
    checkEnglishOnFirstUse: true,
  },
];

const DIRECT_GARBLED_FIXES: Array<{ rx: RegExp; replacement: string; contextRx?: RegExp }> = [
  { rx: /اگزکتراکت|اگزترکت|اگزتراکشن|اکزتراکت/g, replacement: "کشیدن دندان (اکسترکشن)" },
  { rx: /بوکولیگوال|بوکولنگوال|باکولیگوال|بوکولینگال/g, replacement: "باکولینگوال" },
  { rx: /آوئیولار|آوئیول(?![\u0600-\u06FF])|آلویولار|آلوئولر/g, replacement: "آلوئولار" },
  { rx: /مزیوستیر/g, replacement: "مزیودیستال" },
  { rx: /مزیوکی/g, replacement: "مزیال" },
  { rx: /دیستوکی/g, replacement: "دیستال" },
  { rx: /مزیوکلاسیون/g, replacement: "مال‌اکلوژن مزیالی" },
  { rx: /اندودانتیستری|اندودنتیستری|اندودونتیستری/g, replacement: "اندودنتیکس" },
  { rx: /پریودانتیستری|پریودنتیستری/g, replacement: "پریودنتیکس" },
  { rx: /ارتودانتیستری|اورتودانتیک/g, replacement: "ارتودنسی" },
  { rx: /پری[\s\u200c]*آمیکال/g, replacement: "پری‌اپیکال" },
  { rx: /پری[\s\u200c]*آپیکالیت/g, replacement: "پری‌اپیکال" },
  { rx: /پر[هه‌][\s\u200c]*پرپریشن|پر[هه‌][\s\u200c]*پریشن/g, replacement: "آماده‌سازی کانال (پرپریشن)" },
  { rx: /او?وربروز/g, replacement: "کاربرد بیش‌ازحد" },
  { rx: /اپیکالیت(?![\u0600-\u06FF])/g, replacement: "اپیکال" },
  { rx: /سمان‌?تاسیون|سمنتیشن/g, replacement: "سمان‌کردن (سمانتاسیون)" },
  { rx: /گوتاپرچا|گوتا\s+پرچا/g, replacement: "گوتاپرکا" },
  { rx: /ورکینگ\s+لنگت/g, replacement: "طول کارکرد (Working Length)" },
  { rx: /انکوراژ/g, replacement: "انکوریج" },
  { rx: /اوسئواینتگراسیون|استواینتگریشن/g, replacement: "استئواینتگریشن" },
  { rx: /رزوربسیون/g, replacement: "رزورپشن (تحلیل ریشه)" },
  { rx: /پرفوریشن|پرفوراسیونیت/g, replacement: "پرفوراسیون" },
  { rx: /ابزرنت|ابازنت|اباتمان|آباتمان|ابتمنت/g, replacement: "اباتمنت" },
  { rx: /لجیشن|لیج\s+کانالی/g, replacement: "پله کانالی (Ledge)" },
  {
    rx: /تپینگ(?![\s\u200c]*(?:تست|دق|صدا|percussion))/g,
    replacement: "تیپینگ",
    contextRx: /ارتودنسی|براکت|آرچ‌?وایر|تورک|تاج\s+و\s+ریشه|باکولینگوال|کنترل\s+ریشه|تیپینگ/i,
  },
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractSentenceAround(text: string, index: number): string {
  const start = Math.max(0, text.lastIndexOf(".", index - 1) + 1);
  const newlineStart = Math.max(start, text.lastIndexOf("\n", index - 1) + 1);
  let end = text.indexOf(".", index);
  if (end === -1) end = text.length;
  const nlEnd = text.indexOf("\n", index);
  if (nlEnd !== -1 && nlEnd < end) end = nlEnd;
  return text.slice(newlineStart, Math.min(text.length, end + 1)).trim().slice(0, 220);
}

/**
 * Formats the authoritative Persian dental terminology table for prompt injection
 * during section drafting, expansion, and review.
 */
export function formatGlossaryInjection(topicContext?: string): string {
  const ctx = String(topicContext || "").toLowerCase();
  const preferredDomains = new Set<DentalGlossaryEntry["domain"]>(["general"]);
  if (
    /اندو|پالپ|کانال|پله|لج|فایل|گوتاپرکا|ریشه|اپکس|کلسیفیده|تحلیل|پری‌?اپیکال|پرفوراسیون|طول\s*کارکرد|آماده‌سازی|endo|pulp|ledge|obturation|canal|apex|calcif|resorp|locator|perforat|periapical|working\s*length/.test(
      ctx
    )
  ) {
    preferredDomains.add("endodontics");
  }
  if (/ارتودنسی|براکت|تورک|تیپینگ|انکوریج|ortho|torque|tipping|bracket/.test(ctx)) {
    preferredDomains.add("orthodontics");
  }
  if (/ایمپلنت|جراحی|کشیدن|سینوس|implant|surgery|extraction|alveolar/.test(ctx)) {
    preferredDomains.add("surgery_implant");
  }
  if (/ترمیمی|کامپوزیت|باندینگ|سمان|پروتز|restor|bond|cement|crown/.test(ctx)) {
    preferredDomains.add("restorative");
  }
  if (/پریو|لثه|perio/.test(ctx)) {
    preferredDomains.add("periodontics");
  }

  const selected = PERSIAN_DENTAL_GLOSSARY.filter(
    (e) => preferredDomains.has(e.domain) || preferredDomains.size <= 1
  ).slice(0, 24);

  const lines = selected.map(
    (e) =>
      `- ${e.canonicalPersian} (${e.english}) | ممنوع: ${e.wrongVariants.slice(0, 3).join("، ")}`
  );
  return [
    "[GLOSSARY GUARD — معیار واژگان دندانپزشکی فارسی]",
    "در نخستین اشاره به هر اصطلاح تخصصی، شکل فارسی معیار را همراه معادل انگلیسی در پرانتز بنویسید (مثال: «پله کانالی (Ledge Formation)»). هرگز آوانگاری‌های مخدوش زیر را ننویسید:",
    ...lines,
  ].join("\n");
}

export interface TerminologyValidationResult {
  passed: boolean;
  blocked: boolean;
  errorCount: number;
  warningCount: number;
  flags: TerminologyFlag[];
  scorePenalty: number;
  glossaryAccuracy: number;
  summaryFa: string;
}

/**
 * Validates Persian dental orthography, garbled phonetic transliterations,
 * and `فارسی (English)` first-use convention with zero false positives on clean prose.
 */
export function validatePersianDentalTerminology(
  fullText: string,
  options?: { blockingErrorThreshold?: number }
): TerminologyValidationResult {
  const text = String(fullText || "");
  const blockingThreshold = Math.max(1, options?.blockingErrorThreshold ?? 2);
  const flags: TerminologyFlag[] = [];
  const seenKeys = new Set<string>();

  let matchedCanonicalEntries = 0;

  for (const entry of PERSIAN_DENTAL_GLOSSARY) {
    // 1. Check garbled / wrong variants
    for (const wrong of entry.wrongVariants) {
      if (entry.wrongVariantContextRx && !entry.wrongVariantContextRx.test(text)) {
        continue;
      }
      const rx =
        wrong === "تپینگ"
          ? /تپینگ(?![\s\u200c]*(?:تست|دق|صدا|percussion))/g
          : new RegExp(escapeRegex(wrong), "g");
      const match = rx.exec(text);
      if (match) {
        const key = `garbled:${wrong}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          flags.push({
            term: wrong,
            kind: "garbled_spelling",
            severity: "serious",
            suggestion: `${entry.canonicalPersian} (${entry.english})`,
            sentenceSnippet: extractSentenceAround(text, match.index),
          });
        }
      }
    }

    // 2. Check accepted usage + first-use `فارسی (English)` convention
    const usedVariant = entry.acceptedVariants.find((v) => new RegExp(escapeRegex(v), "i").test(text));
    if (usedVariant) {
      matchedCanonicalEntries++;
      if (entry.checkEnglishOnFirstUse) {
        const engTerms = [entry.english, ...(entry.englishAliases || [])];
        const hasEng = engTerms.some((eng) => new RegExp(`\\b${escapeRegex(eng)}\\b`, "i").test(text));
        if (!hasEng) {
          const key = `missing_eng:${entry.id}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            const pos = text.search(new RegExp(escapeRegex(usedVariant), "i"));
            flags.push({
              term: usedVariant,
              kind: "missing_english_equivalent",
              severity: "moderate",
              suggestion: `${usedVariant} (${entry.english})`,
              sentenceSnippet: pos >= 0 ? extractSentenceAround(text, pos) : undefined,
            });
          }
        }
      }
    }
  }

  const seriousErrors = flags.filter((f) => f.kind === "garbled_spelling").length;
  const warnings = flags.filter((f) => f.kind !== "garbled_spelling").length;
  const blocked = seriousErrors >= blockingThreshold;
  const scorePenalty = Math.min(48, seriousErrors * 14 + warnings * 3);

  const denominator = Math.max(1, matchedCanonicalEntries + seriousErrors);
  const glossaryAccuracy = Math.max(
    0,
    Math.min(1, Number(((denominator - seriousErrors - warnings * 0.25) / denominator).toFixed(3)))
  );

  const summaryFa =
    flags.length === 0
      ? "تمام اصطلاحات تخصصی دندانپزشکی با املای معیار فارسی و معادل انگلیسی صحیح نگارش شده‌اند."
      : `تعداد ${seriousErrors} غلط املایی/آوانگاری مخدوش و ${warnings} مورد فقدان معادل انگلیسی شناسایی شد.`;

  return {
    passed: seriousErrors === 0,
    blocked,
    errorCount: seriousErrors,
    warningCount: warnings,
    flags,
    scorePenalty,
    glossaryAccuracy,
    summaryFa,
  };
}

/**
 * Deterministically repairs known garbled phonetic dental terms inside prose
 * while keeping surrounding clinical meaning intact (targeted sentence-level polish).
 */
export function repairGarbledPersianDentalTerms(text: string): {
  text: string;
  replacementsApplied: number;
} {
  let out = String(text || "");
  let replacementsApplied = 0;

  for (const rule of DIRECT_GARBLED_FIXES) {
    if (rule.contextRx && !rule.contextRx.test(out)) {
      continue;
    }
    const matches = out.match(rule.rx);
    if (matches && matches.length > 0) {
      replacementsApplied += matches.length;
      out = out.replace(rule.rx, rule.replacement);
    }
  }

  return { text: out, replacementsApplied };
}
