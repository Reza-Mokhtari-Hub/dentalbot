import type { D1DatabaseLike } from "../types.ts";

export interface DuplicateCandidateInput {
  title: string;
  slug?: string;
  summary?: string;
  headings?: string[];
  keywords?: string[];
  topic?: string;
  subtopic?: string;
  searchIntent?: string;
  angle?: string;
  embedding?: number[];
}

export interface DuplicateMatchDetail {
  sourceId: string;
  sourceType: string;
  matchedTitle: string;
  overallScore: number;
  layerScores: {
    exactTitle: boolean;
    slugMatch: boolean;
    fingerprintJaccard: number;
    keywordOverlap: number;
    semanticOrTfIdf: number;
    summarySimilarity: number;
    headingSimilarity: number;
    topicSubtopicOverlap: number;
    searchIntentOverlap: number;
    angleOverlap: number;
  };
  reason: string;
}

export interface DuplicateEvaluationResult {
  classification: "very_high_reject" | "high_new_angle" | "moderate_review" | "low_eligible";
  highestScore: number;
  matches: DuplicateMatchDetail[];
  passed: boolean;
  reason: string;
}

export function normalizeEditorialText(input: string): string {
  if (!input) return "";
  return input
    .toLowerCase()
    .replace(/[\u064B-\u065F]/g, "") // Arabic/Persian diacritics
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/ة/g, "ه")
    .replace(/أ|إ|آ/g, "ا")
    .replace(/[\u200B-\u200D\uFEFF]/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP_WORDS = new Set([
  "در", "به", "از", "با", "برای", "و", "یا", "که", "این", "آن", "های", "ها", "را", "یک", "بر", "تا", "است", "هست",
  "شود", "می", "شد", "انجام", "روش", "بررسی", "کامل", "جامع", "راهنمای", "مقاله", "آموزش", "تخصصی", "بالینی",
  "the", "and", "for", "with", "in", "of", "to", "a", "an", "guide", "clinical", "dental", "dentistry",
]);

export function tokenizeEditorial(text: string): string[] {
  const norm = normalizeEditorialText(text);
  if (!norm) return [];
  return norm.split(" ").filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

export function buildShingles(text: string, n = 3): Set<string> {
  const tokens = tokenizeEditorial(text);
  const shingles = new Set<string>();
  if (tokens.length === 0) return shingles;
  if (tokens.length < n) {
    shingles.add(tokens.join("_"));
    return shingles;
  }
  for (let i = 0; i <= tokens.length - n; i++) {
    shingles.add(tokens.slice(i, i + n).join("_"));
  }
  return shingles;
}

export function computeShingleSignature(text: string): string {
  const set = Array.from(buildShingles(text, 2)).sort().slice(0, 24);
  return set.join("|");
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function cosineSimilarityArrays(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : Math.max(0, Math.min(1, dot / denom));
}

function cosineLexicalSimilarity(textA: string, textB: string): number {
  const tokensA = tokenizeEditorial(textA);
  const tokensB = tokenizeEditorial(textB);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const freqA = new Map<string, number>();
  const freqB = new Map<string, number>();
  for (const t of tokensA) freqA.set(t, (freqA.get(t) || 0) + 1);
  for (const t of tokensB) freqB.set(t, (freqB.get(t) || 0) + 1);

  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (const [term, countA] of freqA) {
    magA += countA * countA;
    const countB = freqB.get(term) || 0;
    dot += countA * countB;
  }
  for (const [, countB] of freqB) {
    magB += countB * countB;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * 10-Layer Duplicate Content Detection Engine.
 * Compares candidate against Dentalfy published/pending/draft index, topic bank,
 * and previously rejected topics. Never treats same-category articles with distinct
 * angles/topics as false-positive duplicates.
 */
export async function evaluateDuplicateContent(
  db: D1DatabaseLike,
  candidate: DuplicateCandidateInput,
  thresholds?: {
    veryHighReject?: number;
    highNewAngle?: number;
    moderateReview?: number;
  }
): Promise<DuplicateEvaluationResult> {
  const rejectThreshold = thresholds?.veryHighReject ?? 0.82;
  const newAngleThreshold = thresholds?.highNewAngle ?? 0.68;
  const reviewThreshold = thresholds?.moderateReview ?? 0.52;

  const normCandTitle = normalizeEditorialText(candidate.title);
  const normCandSlug = (candidate.slug || "").trim().toLowerCase();
  const candSummary = candidate.summary || "";
  const candHeadingsText = (candidate.headings || []).join(" ");
  const candKeywordsSet = new Set((candidate.keywords || []).flatMap((k) => tokenizeEditorial(k)));
  const candTitleTokens = new Set(tokenizeEditorial(candidate.title));
  const candFingerprintShingles = buildShingles(
    `${candidate.title} ${candSummary} ${candHeadingsText}`,
    2
  );
  const candTopicText = `${candidate.topic || ""} ${candidate.subtopic || ""}`.trim();

  // Gather sources from article_index, content_fingerprints, and rejected/active topic_candidates
  const [indexRows, fingerprintRows, topicRows] = await Promise.all([
    db
      .prepare("SELECT post_id, title, slug, normalized_title, summary, tags_json, headings_json FROM article_index")
      .all<{
        post_id: string;
        title: string;
        slug: string | null;
        normalized_title: string;
        summary: string;
        tags_json: string;
        headings_json: string;
      }>(),
    db
      .prepare(
        "SELECT source_id, source_type, title, normalized_title, slug, keywords_json, headings_json, summary, search_intent, angle, shingle_hash, embedding_json FROM content_fingerprints"
      )
      .all<{
        source_id: string;
        source_type: string;
        title: string;
        normalized_title: string;
        slug: string | null;
        keywords_json: string;
        headings_json: string;
        summary: string;
        search_intent: string;
        angle: string;
        shingle_hash: string;
        embedding_json: string | null;
      }>(),
    db
      .prepare(
        "SELECT id, title, topic, subcategory, angle, status FROM topic_candidates WHERE status IN ('rejected', 'scheduled', 'in_progress', 'completed')"
      )
      .all<{
        id: string;
        title: string;
        topic: string;
        subcategory: string;
        angle: string;
        status: string;
      }>(),
  ]);

  const matches: DuplicateMatchDetail[] = [];

  const evaluateAgainstRecord = (rec: {
    sourceId: string;
    sourceType: string;
    title: string;
    normalizedTitle: string;
    slug?: string | null;
    summary?: string;
    keywords?: string[];
    headings?: string[];
    topicText?: string;
    searchIntent?: string;
    angle?: string;
    embedding?: number[] | null;
  }) => {
    const exactTitle =
      Boolean(normCandTitle) &&
      normalizeEditorialText(rec.normalizedTitle || rec.title) === normCandTitle;
    const slugMatch = Boolean(normCandSlug && rec.slug && rec.slug.toLowerCase() === normCandSlug);

    const recHeadingsText = (rec.headings || []).join(" ");
    const recSummary = rec.summary || "";
    const recShingles = buildShingles(`${rec.title} ${recSummary} ${recHeadingsText}`, 2);
    const fingerprintJaccard = jaccardSimilarity(candFingerprintShingles, recShingles);

    const recKeywordSet = new Set([
      ...(rec.keywords || []).flatMap((k) => tokenizeEditorial(k)),
      ...tokenizeEditorial(rec.title),
    ]);
    const candKwCombined = new Set([...candKeywordsSet, ...candTitleTokens]);
    const keywordOverlap = jaccardSimilarity(candKwCombined, recKeywordSet);

    let semanticOrTfIdf = cosineLexicalSimilarity(
      `${candidate.title} ${candSummary}`,
      `${rec.title} ${recSummary}`
    );
    if (candidate.embedding && rec.embedding && candidate.embedding.length === rec.embedding.length) {
      semanticOrTfIdf = Math.max(semanticOrTfIdf, cosineSimilarityArrays(candidate.embedding, rec.embedding));
    }

    const summarySimilarity = candSummary && recSummary
      ? cosineLexicalSimilarity(candSummary, recSummary)
      : 0;
    const headingSimilarity = candHeadingsText && recHeadingsText
      ? cosineLexicalSimilarity(candHeadingsText, recHeadingsText)
      : 0;
    const topicSubtopicOverlap = candTopicText && rec.topicText
      ? cosineLexicalSimilarity(candTopicText, rec.topicText)
      : cosineLexicalSimilarity(candidate.title, rec.title);
    const searchIntentOverlap = candidate.searchIntent && rec.searchIntent
      ? cosineLexicalSimilarity(candidate.searchIntent, rec.searchIntent)
      : 0;
    const angleOverlap = candidate.angle && rec.angle
      ? cosineLexicalSimilarity(candidate.angle, rec.angle)
      : 0;

    // Weighted composite score across all 10 layers
    let overallScore = 0;
    if (exactTitle || slugMatch) {
      overallScore = 1.0;
    } else {
      const titleCosine = cosineLexicalSimilarity(candidate.title, rec.title);
      overallScore =
        titleCosine * 0.28 +
        semanticOrTfIdf * 0.22 +
        fingerprintJaccard * 0.14 +
        keywordOverlap * 0.12 +
        summarySimilarity * 0.08 +
        headingSimilarity * 0.06 +
        topicSubtopicOverlap * 0.05 +
        searchIntentOverlap * 0.03 +
        angleOverlap * 0.02;

      // Distinct angle + distinct search intent mitigates partial topic overlap
      if (candidate.angle && rec.angle && angleOverlap < 0.25 && titleCosine < 0.72) {
        overallScore *= 0.85;
      }
    }

    overallScore = Number(Math.min(1, overallScore).toFixed(3));
    if (overallScore >= 0.35 || exactTitle || slugMatch) {
      matches.push({
        sourceId: rec.sourceId,
        sourceType: rec.sourceType,
        matchedTitle: rec.title,
        overallScore,
        layerScores: {
          exactTitle,
          slugMatch,
          fingerprintJaccard: Number(fingerprintJaccard.toFixed(3)),
          keywordOverlap: Number(keywordOverlap.toFixed(3)),
          semanticOrTfIdf: Number(semanticOrTfIdf.toFixed(3)),
          summarySimilarity: Number(summarySimilarity.toFixed(3)),
          headingSimilarity: Number(headingSimilarity.toFixed(3)),
          topicSubtopicOverlap: Number(topicSubtopicOverlap.toFixed(3)),
          searchIntentOverlap: Number(searchIntentOverlap.toFixed(3)),
          angleOverlap: Number(angleOverlap.toFixed(3)),
        },
        reason: exactTitle
          ? "Exact normalized title match"
          : slugMatch
            ? "Duplicate slug match"
            : `Composite 10-layer similarity ${(overallScore * 100).toFixed(1)}% with "${rec.title}"`,
      });
    }
  };

  for (const row of indexRows.results) {
    let tags: string[] = [];
    let headings: string[] = [];
    try { tags = JSON.parse(row.tags_json || "[]"); } catch { tags = []; }
    try { headings = JSON.parse(row.headings_json || "[]"); } catch { headings = []; }
    evaluateAgainstRecord({
      sourceId: row.post_id,
      sourceType: "dentalfy_post",
      title: row.title,
      normalizedTitle: row.normalized_title,
      slug: row.slug,
      summary: row.summary,
      keywords: tags,
      headings,
    });
  }

  for (const row of fingerprintRows.results) {
    let keywords: string[] = [];
    let headings: string[] = [];
    let embedding: number[] | null = null;
    try { keywords = JSON.parse(row.keywords_json || "[]"); } catch { keywords = []; }
    try { headings = JSON.parse(row.headings_json || "[]"); } catch { headings = []; }
    try { embedding = row.embedding_json ? JSON.parse(row.embedding_json) : null; } catch { embedding = null; }
    evaluateAgainstRecord({
      sourceId: row.source_id,
      sourceType: row.source_type,
      title: row.title,
      normalizedTitle: row.normalized_title,
      slug: row.slug,
      summary: row.summary,
      keywords,
      headings,
      searchIntent: row.search_intent,
      angle: row.angle,
      embedding,
    });
  }

  for (const row of topicRows.results) {
    evaluateAgainstRecord({
      sourceId: row.id,
      sourceType: row.status === "rejected" ? "rejected_topic" : "topic_bank",
      title: row.title,
      normalizedTitle: normalizeEditorialText(row.title),
      topicText: `${row.topic} ${row.subcategory}`,
      angle: row.angle,
    });
  }

  matches.sort((a, b) => b.overallScore - a.overallScore);
  const highestScore = matches[0]?.overallScore || 0;

  if (highestScore >= rejectThreshold) {
    return {
      classification: "very_high_reject",
      highestScore,
      matches: matches.slice(0, 5),
      passed: false,
      reason: matches[0]?.reason || "Very high similarity detected",
    };
  }
  if (highestScore >= newAngleThreshold) {
    return {
      classification: "high_new_angle",
      highestScore,
      matches: matches.slice(0, 5),
      passed: false,
      reason: `High similarity (${Math.round(highestScore * 100)}%): regenerate with a distinct educational angle`,
    };
  }
  if (highestScore >= reviewThreshold) {
    return {
      classification: "moderate_review",
      highestScore,
      matches: matches.slice(0, 5),
      passed: true,
      reason: `Moderate overlap (${Math.round(highestScore * 100)}%): allowed with editorial review note`,
    };
  }
  return {
    classification: "low_eligible",
    highestScore,
    matches: matches.slice(0, 5),
    passed: true,
    reason: "Original topic/content cleared across all 10 deduplication layers",
  };
}
