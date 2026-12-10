import type { CanonicalTaskType, TaskType } from "../types.ts";

export interface TaskSpecification {
  canonicalKey: CanonicalTaskType;
  labelFa: string;
  descriptionFa: string;
  aliases: string[];
  requiresJson: boolean;
  requiresPersian: boolean;
  minContextWindow: number;
  maxOutputTokens: number;
  defaultTimeoutMs: number;
  minQualityThreshold: number;
  preferredOutputFormat: "json" | "persian_blocks_json" | "persian_text" | "metadata_json";
  isEditorialCritical: boolean;
  requiresVision?: boolean;
  runInLevel3TestCenter: boolean;
  requiredJsonKeys?: string[];
  testPrompt: {
    systemPrompt: string;
    userPrompt: string;
    expectedJsonKeys?: string[];
    requirePersianOutput?: boolean;
  };
}

export const TASK_REGISTRY: Record<CanonicalTaskType, TaskSpecification> = {
  topic_selection: {
    canonicalKey: "topic_selection",
    labelFa: "انتخاب موضوع (Topic Selection)",
    descriptionFa: "انتخاب موضوع بالینی غیراشباع و پرکاربرد برای مخاطبان دندانپزشکی",
    aliases: ["topic_selection"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 4096,
    maxOutputTokens: 900,
    defaultTimeoutMs: 30000,
    minQualityThreshold: 70,
    preferredOutputFormat: "json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["title", "englishQuery"],
    testPrompt: {
      systemPrompt: "You are a dental editorial planner. Return ONLY valid JSON.",
      userPrompt:
        'Suggest 1 concise Persian dental topic in JSON with keys: title, englishQuery, keywords (string[]).',
      expectedJsonKeys: ["title", "englishQuery"],
      requirePersianOutput: true,
    },
  },
  topic_planning: {
    canonicalKey: "topic_planning",
    labelFa: "برنامه‌ریزی موضوع (Topic Planning)",
    descriptionFa: "پیشنهاد موضوع بالینی جدید، زاویه آموزشی و کوئری انگلیسی پژوهش",
    aliases: ["topic_planning"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 4096,
    maxOutputTokens: 900,
    defaultTimeoutMs: 30000,
    minQualityThreshold: 70,
    preferredOutputFormat: "json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["title", "englishQuery"],
    testPrompt: {
      systemPrompt: "You are a dental topic planner. Return ONLY valid JSON.",
      userPrompt:
        'Return JSON for a dental topic plan with keys: title (Persian), englishQuery (English), subcategory, angle.',
      expectedJsonKeys: ["title", "englishQuery"],
      requirePersianOutput: true,
    },
  },
  research: {
    canonicalKey: "research",
    labelFa: "پژوهش علمی (Research)",
    descriptionFa: "تدوین کوئری جستجو و تحلیل اولیه شواهد علمی PubMed و Crossref",
    aliases: ["research"],
    requiresJson: true,
    requiresPersian: false,
    minContextWindow: 4096,
    maxOutputTokens: 900,
    defaultTimeoutMs: 30000,
    minQualityThreshold: 65,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    runInLevel3TestCenter: false,
    requiredJsonKeys: ["queries"],
    testPrompt: {
      systemPrompt: "Return ONLY valid JSON.",
      userPrompt: 'Return JSON with key "queries": array of 2 PubMed search strings for dental bonding.',
      expectedJsonKeys: ["queries"],
    },
  },
  research_synthesis: {
    canonicalKey: "research_synthesis",
    labelFa: "تلفیق شواهد علمی (Research Synthesis)",
    descriptionFa: "استخراج یافته‌های تاییدشده، محدودیت‌ها و نکات بالینی از منابع معتبر",
    aliases: ["research_synthesis"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 8192,
    maxOutputTokens: 2400,
    defaultTimeoutMs: 45000,
    minQualityThreshold: 75,
    preferredOutputFormat: "json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["establishedFacts"],
    testPrompt: {
      systemPrompt: "Synthesize scientific dental findings into ONLY valid JSON.",
      userPrompt:
        'Given study "MTA vs Biodentine pulp capping shows comparable success", return JSON: { "establishedFacts": ["..."], "uncertainties": ["..."] } in Persian.',
      expectedJsonKeys: ["establishedFacts", "uncertainties"],
      requirePersianOutput: true,
    },
  },
  article_outline: {
    canonicalKey: "article_outline",
    labelFa: "طراحی ساختار مقاله (Article Outline)",
    descriptionFa: "چیدمان سلسله‌مراتبی تیترهای آموزشی، اهداف یادگیری و چک‌لیست بالینی",
    aliases: ["article_outline", "article_outlining"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 8192,
    maxOutputTokens: 3200,
    defaultTimeoutMs: 45000,
    minQualityThreshold: 75,
    preferredOutputFormat: "json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["title", "sections"],
    testPrompt: {
      systemPrompt: "Design a concise Persian dental article outline. Return ONLY valid JSON.",
      userPrompt:
        'Return JSON for topic "پوشش مستقیم پالپ با بایودنتین": { "title": "...", "learningObjectives": ["..."], "sections": [{ "heading": "...", "keyPoints": ["..."] }] }.',
      expectedJsonKeys: ["title", "sections"],
      requirePersianOutput: true,
    },
  },
  article_drafting: {
    canonicalKey: "article_drafting",
    labelFa: "نگارش کامل مقاله (Article Drafting)",
    descriptionFa: "نگارش مقاله علمی فارسی استاندارد در قالب بلوک‌های ساختاریافته دنتالفای",
    aliases: ["article_drafting", "article_writing"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 16000,
    maxOutputTokens: 4500,
    defaultTimeoutMs: 60000,
    minQualityThreshold: 80,
    preferredOutputFormat: "persian_blocks_json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["title", "blocks"],
    testPrompt: {
      systemPrompt: "Write Persian dental content as ONLY valid JSON.",
      userPrompt:
        'Return JSON: { "title": "اصول ایزولاسیون رابردم در ترمیم کامپوزیت", "blocks": [{ "id": "t1", "type": "text", "value": "ایزولاسیون رابردم رطوبت را کنترل کرده و باندینگ عاجی را بهبود می‌بخشد." }] }.',
      expectedJsonKeys: ["title", "blocks"],
      requirePersianOutput: true,
    },
  },
  article_expansion: {
    canonicalKey: "article_expansion",
    labelFa: "غنی‌سازی و بسط مقاله (Article Expansion)",
    descriptionFa: "گسترش عمق علمی، پروتکل‌های گام‌به‌گام و نکات کلینیکی بخش‌های کوتاه",
    aliases: ["article_expansion"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 16000,
    maxOutputTokens: 4500,
    defaultTimeoutMs: 55000,
    minQualityThreshold: 78,
    preferredOutputFormat: "persian_blocks_json",
    isEditorialCritical: false,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["title", "blocks"],
    testPrompt: {
      systemPrompt: "Expand dental draft section into ONLY valid JSON.",
      userPrompt:
        'Expand into JSON: { "title": "پروتکل اچینگ انتخابی", "blocks": [{ "id": "t1", "type": "text", "value": "در باندینگ مینا اچینگ ۱۵ ثانیه‌ای با اسید فسفریک ۳۷ درصد پیوند میکرو مکانیکی پایداری ایجاد می‌کند." }] }.',
      expectedJsonKeys: ["title", "blocks"],
      requirePersianOutput: true,
    },
  },
  article_rewriting: {
    canonicalKey: "article_rewriting",
    labelFa: "بازنویسی و اصلاح مقاله (Article Rewriting)",
    descriptionFa: "رفع ایرادات علمی، بهبود روانی فارسی و اصلاح نواقص گزارش‌شده",
    aliases: ["article_rewriting", "article_editing"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 16000,
    maxOutputTokens: 4500,
    defaultTimeoutMs: 55000,
    minQualityThreshold: 78,
    preferredOutputFormat: "persian_blocks_json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["title", "blocks"],
    testPrompt: {
      systemPrompt: "Revise Persian dental text into ONLY valid JSON.",
      userPrompt:
        'Improve clarity and return JSON: { "title": "مدیریت پوسیدگی عمیق", "blocks": [{ "id": "t1", "type": "text", "value": "برداشت انتخابی عاج نرم‌شده در مجاورت پالپ خطر اکسپوز غیرضروری پالپ را کاهش می‌دهد." }] }.',
      expectedJsonKeys: ["title", "blocks"],
      requirePersianOutput: true,
    },
  },
  seo_optimization: {
    canonicalKey: "seo_optimization",
    labelFa: "بهینه‌سازی سئو (SEO Optimization)",
    descriptionFa: "بهینه‌سازی اسلاگ، عنوان سئو، متا دیسکریپشن و کلیدواژه‌های تخصصی",
    aliases: ["seo_optimization", "seo_metadata"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 4096,
    maxOutputTokens: 1200,
    defaultTimeoutMs: 30000,
    minQualityThreshold: 75,
    preferredOutputFormat: "metadata_json",
    isEditorialCritical: false,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["seoTitle", "seoDescription"],
    testPrompt: {
      systemPrompt: "Generate Persian SEO metadata as ONLY valid JSON.",
      userPrompt:
        'Return JSON for article "لمینت سرامیکی": { "seoTitle": "...", "seoDescription": "...", "seoKeywords": ["..."] } in Persian.',
      expectedJsonKeys: ["seoTitle", "seoDescription"],
      requirePersianOutput: true,
    },
  },
  title_generation: {
    canonicalKey: "title_generation",
    labelFa: "تولید عنوان مقاله (Title Generation)",
    descriptionFa: "تولید عناوین علمی دقیق، غیرتکراری و جستجوپذیر فارسی",
    aliases: ["title_generation"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 4096,
    maxOutputTokens: 500,
    defaultTimeoutMs: 25000,
    minQualityThreshold: 75,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["titles"],
    testPrompt: {
      systemPrompt: "Generate Persian dental titles in ONLY valid JSON.",
      userPrompt: 'Return JSON: { "titles": ["دو عنوان علمی فارسی درباره روکش زیرکونیا"] }.',
      expectedJsonKeys: ["titles"],
      requirePersianOutput: true,
    },
  },
  meta_description: {
    canonicalKey: "meta_description",
    labelFa: "تولید متا دیسکریپشن (Meta Description)",
    descriptionFa: "نگارش توضیحات متا ۱۴۰ تا ۱۵۵ کاراکتری شفاف و استاندارد",
    aliases: ["meta_description"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 4096,
    maxOutputTokens: 400,
    defaultTimeoutMs: 25000,
    minQualityThreshold: 72,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["metaDescription"],
    testPrompt: {
      systemPrompt: "Return ONLY valid JSON.",
      userPrompt:
        'Return JSON with key "metaDescription": one concise Persian SEO meta description (under 155 chars) about dental implants.',
      expectedJsonKeys: ["metaDescription"],
      requirePersianOutput: true,
    },
  },
  faq_generation: {
    canonicalKey: "faq_generation",
    labelFa: "تولید پرسش‌های متداول (FAQ Generation)",
    descriptionFa: "طراحی پرسش و پاسخ‌های علمی بالینی برای انتهای مقاله",
    aliases: ["faq_generation"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 4096,
    maxOutputTokens: 1800,
    defaultTimeoutMs: 35000,
    minQualityThreshold: 75,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["faqs"],
    testPrompt: {
      systemPrompt: "Generate clinical Persian FAQs as ONLY valid JSON.",
      userPrompt: 'Return JSON: { "faqs": [{ "question": "سوال فارسی", "answer": "پاسخ علمی فارسی" }] } about root canal.',
      expectedJsonKeys: ["faqs"],
      requirePersianOutput: true,
    },
  },
  content_review: {
    canonicalKey: "content_review",
    labelFa: "بازبینی و ارزیابی کیفیت (Content Review)",
    descriptionFa: "ارزیابی ساختار، وضوح آموزشی، انسجام و امتیازدهی ۸ بعدی مقاله",
    aliases: ["content_review", "quality_evaluation"],
    requiresJson: true,
    requiresPersian: false,
    minContextWindow: 8192,
    maxOutputTokens: 1500,
    defaultTimeoutMs: 40000,
    minQualityThreshold: 78,
    preferredOutputFormat: "json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["needsRevision"],
    testPrompt: {
      systemPrompt: "Review dental content quality. Return ONLY valid JSON.",
      userPrompt: 'Return JSON: { "needsRevision": false, "issues": [], "summary": "بررسی ساختار و وضوح تایید شد." }.',
      expectedJsonKeys: ["needsRevision", "summary"],
    },
  },
  fact_checking: {
    canonicalKey: "fact_checking",
    labelFa: "راستی‌آزمایی علمی (Fact Checking)",
    descriptionFa: "تطبیق ادعاهای علمی و ارجاعات مقاله با منابع معتبر و عدم جعل رفرنس",
    aliases: ["fact_checking", "reference_validation"],
    requiresJson: true,
    requiresPersian: false,
    minContextWindow: 8192,
    maxOutputTokens: 1200,
    defaultTimeoutMs: 35000,
    minQualityThreshold: 80,
    preferredOutputFormat: "json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["verified", "flaggedClaims"],
    testPrompt: {
      systemPrompt: "Perform dental fact checking. Return ONLY valid JSON.",
      userPrompt: 'Return JSON: { "verified": true, "flaggedClaims": [] } checking "Sodium hypochlorite dissolves necrotic tissue".',
      expectedJsonKeys: ["verified", "flaggedClaims"],
    },
  },
  medical_accuracy_review: {
    canonicalKey: "medical_accuracy_review",
    labelFa: "بازبینی دقت و ایمنی پزشکی (Medical Accuracy Review)",
    descriptionFa: "بازبینی تخصصی شواهد بالینی، دوزها، منع مصرف و هشدارهای پزشکی",
    aliases: ["medical_accuracy_review", "medical_evidence_review"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 8192,
    maxOutputTokens: 1600,
    defaultTimeoutMs: 45000,
    minQualityThreshold: 82,
    preferredOutputFormat: "json",
    isEditorialCritical: true,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["needsRevision"],
    testPrompt: {
      systemPrompt: "Perform medical accuracy review. Return ONLY valid JSON.",
      userPrompt:
        'Return JSON: { "needsRevision": false, "issues": [], "unsupportedClaims": [], "summary": "ادعاها با شواهد هم‌راستاست." }.',
      expectedJsonKeys: ["needsRevision", "unsupportedClaims"],
    },
  },
  persian_language_review: {
    canonicalKey: "persian_language_review",
    labelFa: "ویرایش زبان فارسی تخصصی (Persian Language Review)",
    descriptionFa: "کنترل نگارش فارسی معیار، یکدستی اصطلاحات، RTL و حذف حشو زبانی",
    aliases: ["persian_language_review"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 8192,
    maxOutputTokens: 1500,
    defaultTimeoutMs: 40000,
    minQualityThreshold: 78,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["persianScore", "persianIssues"],
    testPrompt: {
      systemPrompt: "Evaluate Persian scientific writing quality. Return ONLY valid JSON.",
      userPrompt:
        'Evaluate "پوشش مستقیم پالپ یک روش محافظه‌کارانه در دندانپزشکی است." and return JSON: { "persianScore": 90, "persianIssues": [] }.',
      expectedJsonKeys: ["persianScore", "persianIssues"],
    },
  },
  final_article_validation: {
    canonicalKey: "final_article_validation",
    labelFa: "اعتبارسنجی نهایی مقاله (Final Article Validation)",
    descriptionFa: "تایید نهایی آماده بودن بلوک‌ها، متادیتا، ایمنی و استاندارد انتشار",
    aliases: ["final_article_validation"],
    requiresJson: true,
    requiresPersian: false,
    minContextWindow: 8192,
    maxOutputTokens: 1000,
    defaultTimeoutMs: 35000,
    minQualityThreshold: 80,
    preferredOutputFormat: "json",
    isEditorialCritical: true,
    runInLevel3TestCenter: false,
    requiredJsonKeys: ["approved", "reasons"],
    testPrompt: {
      systemPrompt: "Validate article readiness. Return ONLY valid JSON.",
      userPrompt: 'Return JSON: { "approved": true, "reasons": [] }.',
      expectedJsonKeys: ["approved", "reasons"],
    },
  },
  category_classification: {
    canonicalKey: "category_classification",
    labelFa: "طبقه‌بندی موضوعی (Category Classification)",
    descriptionFa: "تطبیق هوشمند موضوع با دسته‌بندی‌های رسمی دنتالفای",
    aliases: ["category_classification"],
    requiresJson: true,
    requiresPersian: true,
    minContextWindow: 4096,
    maxOutputTokens: 500,
    defaultTimeoutMs: 25000,
    minQualityThreshold: 70,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    runInLevel3TestCenter: false,
    requiredJsonKeys: ["category"],
    testPrompt: {
      systemPrompt: "Classify dental topic. Return ONLY valid JSON.",
      userPrompt: 'Return JSON: { "category": "اندودنتیکس" } for root canal irrigation.',
      expectedJsonKeys: ["category"],
    },
  },
  duplicate_detection: {
    canonicalKey: "duplicate_detection",
    labelFa: "تشخیص تشابه معنایی (Duplicate Detection)",
    descriptionFa: "مقایسه مفهومی موضوع جدید با مقالات موجود جهت جلوگیری از هم‌پوشانی",
    aliases: ["duplicate_detection"],
    requiresJson: true,
    requiresPersian: false,
    minContextWindow: 4096,
    maxOutputTokens: 500,
    defaultTimeoutMs: 25000,
    minQualityThreshold: 70,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    runInLevel3TestCenter: false,
    requiredJsonKeys: ["isDuplicate"],
    testPrompt: {
      systemPrompt: "Compare topics for semantic duplication. Return ONLY valid JSON.",
      userPrompt: 'Return JSON: { "isDuplicate": false, "reason": "Distinct clinical angle" }.',
      expectedJsonKeys: ["isDuplicate"],
    },
  },
  image_query_generation: {
    canonicalKey: "image_query_generation",
    labelFa: "تولید کوئری هوشمند تصویر (Image Query Generation)",
    descriptionFa: "تبدیل عنوان مقاله و تیتر بخش‌ها به عبارات دقیق بالینی انگلیسی برای جستجوی تصویر مرتبط",
    aliases: ["image_query_generation"],
    requiresJson: true,
    requiresPersian: false,
    minContextWindow: 4096,
    maxOutputTokens: 900,
    defaultTimeoutMs: 25000,
    minQualityThreshold: 70,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    runInLevel3TestCenter: true,
    requiredJsonKeys: ["featuredQueries"],
    testPrompt: {
      systemPrompt: "Generate specific clinical English stock/medical image search queries. Return ONLY valid JSON.",
      userPrompt:
        'Return JSON: { "featuredQueries": ["rubber dam isolation molar", "endodontic access cavity"], "sectionQueries": {} }.',
      expectedJsonKeys: ["featuredQueries"],
    },
  },
  image_relevance_check: {
    canonicalKey: "image_relevance_check",
    labelFa: "ارزیابی ارتباط بصری تصویر (Image Relevance Check)",
    descriptionFa: "تطبیق تصویر کاندید با موضوع علمی بخش و رد تصاویر نامرتبط یا تبلیغاتی با کمک بینایی ماشین",
    aliases: ["image_relevance_check"],
    requiresJson: true,
    requiresPersian: false,
    minContextWindow: 4096,
    maxOutputTokens: 500,
    defaultTimeoutMs: 25000,
    minQualityThreshold: 72,
    preferredOutputFormat: "json",
    isEditorialCritical: false,
    requiresVision: true,
    runInLevel3TestCenter: false,
    requiredJsonKeys: ["relevant"],
    testPrompt: {
      systemPrompt: "Evaluate whether a dental image matches a clinical section topic. Return ONLY valid JSON.",
      userPrompt:
        'Return JSON: { "relevant": true, "confidence": 0.9, "reason": "Shows dental molar isolation diagram" }.',
      expectedJsonKeys: ["relevant"],
    },
  },
};

const ALIAS_LOOKUP: Record<string, CanonicalTaskType> = (() => {
  const map: Record<string, CanonicalTaskType> = {};
  for (const spec of Object.values(TASK_REGISTRY)) {
    map[spec.canonicalKey] = spec.canonicalKey;
    for (const alias of spec.aliases) {
      map[alias.toLowerCase()] = spec.canonicalKey;
    }
  }
  return map;
})();

export class UnknownTaskError extends Error {
  constructor(public readonly taskInput: string) {
    super(`Unknown or unsupported AI task "${taskInput}". Register it in TASK_REGISTRY before executing.`);
    this.name = "UnknownTaskError";
  }
}

export function normalizeTaskKey(taskKey: string): CanonicalTaskType {
  const cleaned = String(taskKey || "").trim().toLowerCase();
  const resolved = ALIAS_LOOKUP[cleaned];
  if (!resolved) {
    throw new UnknownTaskError(taskKey);
  }
  return resolved;
}

export function isKnownTaskKey(taskKey: string): taskKey is TaskType {
  const cleaned = String(taskKey || "").trim().toLowerCase();
  return Boolean(ALIAS_LOOKUP[cleaned]);
}

export function getTaskSpecification(taskKey: string): TaskSpecification {
  const canonical = normalizeTaskKey(taskKey);
  return TASK_REGISTRY[canonical];
}

export function getTaskLookupKeys(taskKey: string): string[] {
  const spec = getTaskSpecification(taskKey);
  return Array.from(new Set([spec.canonicalKey, ...spec.aliases]));
}

export function getLevel3TestTasks(): TaskSpecification[] {
  return Object.values(TASK_REGISTRY).filter((spec) => spec.runInLevel3TestCenter);
}
