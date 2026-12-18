import { sanitizeUntrustedResearchText } from "../security/crypto.ts";
import type { VerifiedReference } from "../types.ts";

export const ABSTRACT_SNIPPET_MAX_CHARS = 2500;
export const FULL_TEXT_EXCERPT_MAX_CHARS = 2500;
export const MAX_RESEARCH_REFERENCES = 12;

export interface SectionEvidencePacket {
  sectionIndex: number;
  heading: string;
  referenceIndices: number[];
  references: Array<VerifiedReference & { refIndex: number }>;
  formattedEvidence: string;
}

export interface ResearchQueryResult {
  query: string;
  subQueries?: string[];
  references: VerifiedReference[];
  filteredOutCount?: number;
  insufficientRelevantCount?: boolean;
  sectionEvidencePackets?: SectionEvidencePacket[];
  sourcesQueried: string[];
  sourcesUnavailable: string[];
  hasConflictingEvidence: boolean;
  conflictSummary: string;
}

const NON_MEDICAL_OR_BUSINESS_JOURNAL_RX =
  /\b(business|finance|financial|economics|marketing|management\s+review|supply\s+chain|sustainability|agriculture|agronomy|veterinary|equine|canine|bovine|fisheries|aquaculture|petroleum|metallurgy|computer\s+science|accounting|banking|insurance|real\s+estate)\b/i;

const TECHNICAL_ISO_STANDARD_RX =
  /\b(ISO\s*\d+|IEC\s*\d+|number\s+coding\s+system|technical\s+specification|standard\s+designation|dental\s+rotary\s+instruments\.\s*number\s+coding|vocabulary\s*[—\-]\s*part|conformity\s+assessment|test\s+method\s+for\s+rotary)\b/i;

const DENTAL_OR_ORAL_DOMAIN_RX =
  /\b(dent(?:al|istry|in|ist|ure)?|oral|endodont(?:ic|ics)?|periodont(?:al|ics|ology)?|orthodont(?:ic|ics)?|prosthodont(?:ic|ics)?|implant|pulp(?:al|itis|otomy)?|root\s+canal|canal\s+ledge|obturation|gutta[-\s]?percha|enamel|caries|molar|premolar|incisor|canine|gingiv(?:a|al|itis)?|alveolar|occlus(?:ion|al)|composite|adhesive|cementation|zirconia|ceramic|bracket|archwire|torque|tipping|bioceramic|sodium\s+hypochlorite|naocl|edta|mta|biodentine|cbct|maxillofacial|periapical|resorption|perforation|extraction|mandib|maxill)\b/i;

const QUERY_STOPWORDS = new Set([
  "dental", "dentistry", "oral", "tooth", "teeth", "clinical", "patient", "patients",
  "study", "studies", "review", "systematic", "meta", "analysis", "trial", "randomized",
  "controlled", "outcomes", "technique", "protocol", "management", "treatment", "therapy",
  "guide", "approach", "failure", "complications", "comparison", "versus", "between",
  "using", "with", "from", "after", "effect", "effects", "factors", "role", "case",
]);

export function extractRelevantTopicTokens(query: string): string[] {
  const rawTokens = String(query || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !QUERY_STOPWORDS.has(t));
  return Array.from(new Set(rawTokens));
}

export function normalizeReferenceTitleForDedupe(title: string): string {
  return String(title || "")
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, "")
    .slice(0, 96);
}

export function normalizeDoiForDedupe(doi?: string): string {
  return String(doi || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/[.,;)]+$/, "");
}

export function isReferenceRelevantAndValid(
  ref: VerifiedReference,
  topicTokens: string[]
): { relevant: boolean; reason?: string } {
  const title = String(ref.title || "").trim();
  const journal = String(ref.journal || "").trim();
  const haystack = `${title} ${ref.abstractSnippet || ""} ${journal}`.toLowerCase();

  if (!title || title.length < 8) {
    return { relevant: false, reason: "empty_or_short_title" };
  }
  if (TECHNICAL_ISO_STANDARD_RX.test(title)) {
    return { relevant: false, reason: "iso_or_technical_standard" };
  }
  if (NON_MEDICAL_OR_BUSINESS_JOURNAL_RX.test(journal)) {
    return { relevant: false, reason: "non_medical_or_business_journal" };
  }
  if (!DENTAL_OR_ORAL_DOMAIN_RX.test(haystack)) {
    return { relevant: false, reason: "non_dental_domain" };
  }
  if (topicTokens.length > 0) {
    const overlapCount = topicTokens.reduce((acc, tok) => (haystack.includes(tok) ? acc + 1 : acc), 0);
    if (overlapCount === 0) {
      return { relevant: false, reason: "zero_topic_keyword_overlap" };
    }
  }
  return { relevant: true };
}

export function filterAndDedupeDentalReferences(
  refs: VerifiedReference[],
  query: string
): { references: VerifiedReference[]; filteredOutCount: number } {
  const topicTokens = extractRelevantTopicTokens(query);
  let filteredOutCount = 0;
  const dedupedByKey = new Map<string, VerifiedReference>();
  const seenNormalizedTitles = new Map<string, string>();

  for (const ref of refs) {
    const rel = isReferenceRelevantAndValid(ref, topicTokens);
    if (!rel.relevant) {
      filteredOutCount++;
      continue;
    }

    const normDoi = normalizeDoiForDedupe(ref.doi);
    const normPmid = String(ref.pmid || "").trim();
    const normTitle = normalizeReferenceTitleForDedupe(ref.title);

    const existingKeyByTitle = normTitle ? seenNormalizedTitles.get(normTitle) : undefined;
    const primaryKey =
      (normDoi ? `doi:${normDoi}` : "") ||
      (normPmid ? `pmid:${normPmid}` : "") ||
      `title:${normTitle}`;
    const resolvedKey =
      (dedupedByKey.has(primaryKey) ? primaryKey : undefined) ||
      (normPmid && dedupedByKey.has(`pmid:${normPmid}`) ? `pmid:${normPmid}` : undefined) ||
      existingKeyByTitle ||
      primaryKey;

    const existing = dedupedByKey.get(resolvedKey);
    if (!existing) {
      dedupedByKey.set(resolvedKey, {
        ...ref,
        doi: normDoi || ref.doi,
      });
      if (normTitle) seenNormalizedTitles.set(normTitle, resolvedKey);
      continue;
    }

    const preferNew =
      (ref.abstractSnippet?.length || 0) > (existing.abstractSnippet?.length || 0) ||
      ref.evidenceRank > existing.evidenceRank;
    dedupedByKey.set(resolvedKey, {
      ...(preferNew ? ref : existing),
      pmid: ref.pmid || existing.pmid,
      pmcid: ref.pmcid || existing.pmcid,
      doi: normalizeDoiForDedupe(ref.doi || existing.doi) || existing.doi,
      isOpenAccess: Boolean(ref.isOpenAccess || existing.isOpenAccess),
      abstractSnippet:
        (ref.abstractSnippet?.length || 0) >= (existing.abstractSnippet?.length || 0)
          ? ref.abstractSnippet || existing.abstractSnippet
          : existing.abstractSnippet,
      fullTextExcerpt: ref.fullTextExcerpt || existing.fullTextExcerpt,
      evidenceRank: Math.max(ref.evidenceRank, existing.evidenceRank),
    });
  }

  return {
    references: Array.from(dedupedByKey.values()),
    filteredOutCount,
  };
}

function decodeXmlEntities(input: string): string {
  return String(input || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

function stripXmlTags(input: string): string {
  return decodeXmlEntities(input)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreStudyEvidenceRank(studyType: string, title: string, yearStr: string, hasFullAbstract = false): number {
  const lower = `${studyType} ${title}`.toLowerCase();
  let score = 40;
  if (lower.includes("guideline") || lower.includes("consensus") || lower.includes("practice guideline")) score = 95;
  else if (lower.includes("meta-analysis") || lower.includes("systematic review") || lower.includes("cochrane")) score = 90;
  else if (lower.includes("randomized controlled trial") || lower.includes("randomised") || lower.includes("rct")) score = 80;
  else if (lower.includes("clinical trial") || lower.includes("cohort")) score = 70;
  else if (lower.includes("review")) score = 60;

  const year = Number(yearStr);
  if (Number.isFinite(year) && year >= 2020) score += 5;
  else if (Number.isFinite(year) && year < 2010) score -= 10;

  if (hasFullAbstract) score += 3;

  return Math.max(10, Math.min(100, score));
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 12000, fetchFn: typeof fetch = fetch): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "DentalfyEditorialResearchBot/1.0 (https://dentalfy.ir)",
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url: string, timeoutMs = 12000, fetchFn: typeof fetch = fetch): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/xml, text/xml, text/plain;q=0.9",
        "User-Agent": "DentalfyEditorialResearchBot/1.0 (https://dentalfy.ir)",
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

export interface ParsedPubMedArticleXml {
  pmid: string;
  title?: string;
  authors?: string;
  journal?: string;
  year?: string;
  doi?: string;
  pmcid?: string;
  studyType?: string;
  abstractSnippet?: string;
}

/**
 * Zero-dependency XML parser for NCBI PubMed efetch.fcgi (`retmode=xml`) responses.
 * Extracts full structured abstracts, DOI, PMCID, authors, journal, year, and publication types.
 */
export function parsePubMedEfetchXml(xmlText: string): Record<string, ParsedPubMedArticleXml> {
  const parsed: Record<string, ParsedPubMedArticleXml> = {};
  if (!xmlText || !/<PubmedArticle\b/i.test(xmlText)) return parsed;

  const articleBlocks = xmlText.match(/<PubmedArticle\b[\s\S]*?<\/PubmedArticle>/gi) || [];
  for (const block of articleBlocks) {
    const pmidMatch = /<MedlineCitation[^>]*>[\s\S]*?<PMID[^>]*>(\d+)<\/PMID>/i.exec(block);
    const pmid = pmidMatch ? pmidMatch[1].trim() : "";
    if (!pmid) continue;

    const titleMatch = /<ArticleTitle[^>]*>([\s\S]*?)<\/ArticleTitle>/i.exec(block);
    const title = titleMatch ? sanitizeUntrustedResearchText(stripXmlTags(titleMatch[1]), 320) : undefined;

    const journalMatch = /<Journal>[\s\S]*?<Title[^>]*>([\s\S]*?)<\/Title>/i.exec(block);
    const journal = journalMatch ? sanitizeUntrustedResearchText(stripXmlTags(journalMatch[1]), 160) : undefined;

    const yearMatch =
      /<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/i.exec(block) ||
      /<PubDate>[\s\S]*?<MedlineDate[^>]*>[^<]*?\b((?:19|20)\d{2})\b/i.exec(block);
    const year = yearMatch ? yearMatch[1] : undefined;

    const doiMatch = /<ArticleId\s+IdType=["']doi["'][^>]*>([\s\S]*?)<\/ArticleId>/i.exec(block);
    const doi = doiMatch ? stripXmlTags(doiMatch[1]) : undefined;

    const pmcMatch = /<ArticleId\s+IdType=["']pmc["'][^>]*>([\s\S]*?)<\/ArticleId>/i.exec(block);
    const pmcid = pmcMatch ? stripXmlTags(pmcMatch[1]) : undefined;

    const pubTypeMatches = Array.from(block.matchAll(/<PublicationType[^>]*>([\s\S]*?)<\/PublicationType>/gi));
    const pubTypes = pubTypeMatches.map((m) => stripXmlTags(m[1])).filter(Boolean);
    const studyType =
      pubTypes.find((t) => /guideline|meta-analysis|systematic review|randomized controlled trial|clinical trial/i.test(t)) ||
      pubTypes[0];

    const authorMatches = Array.from(block.matchAll(/<Author\b[\s\S]*?<\/Author>/gi));
    const authorNames = authorMatches
      .slice(0, 3)
      .map((m) => {
        const last = /<LastName>([\s\S]*?)<\/LastName>/i.exec(m[0])?.[1] || "";
        const init = /<Initials>([\s\S]*?)<\/Initials>/i.exec(m[0])?.[1] || "";
        const coll = /<CollectiveName>([\s\S]*?)<\/CollectiveName>/i.exec(m[0])?.[1] || "";
        return coll ? stripXmlTags(coll) : `${stripXmlTags(last)} ${stripXmlTags(init)}`.trim();
      })
      .filter(Boolean);
    const authors =
      authorNames.length > 0
        ? sanitizeUntrustedResearchText(`${authorNames.join(", ")}${authorMatches.length > 3 ? " et al." : ""}`, 180)
        : undefined;

    const abstractParts: string[] = [];
    const absSectionMatches = Array.from(block.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/gi));
    for (const m of absSectionMatches) {
      const attrs = m[1] || "";
      const labelMatch = /\bLabel=["']([^"']+)["']/i.exec(attrs);
      const label = labelMatch ? decodeXmlEntities(labelMatch[1]).trim() : "";
      const body = stripXmlTags(m[2] || "");
      if (!body) continue;
      abstractParts.push(label ? `${label}: ${body}` : body);
    }
    const abstractRaw = abstractParts.join(" ");
    const abstractSnippet = abstractRaw
      ? sanitizeUntrustedResearchText(abstractRaw, ABSTRACT_SNIPPET_MAX_CHARS)
      : undefined;

    parsed[pmid] = {
      pmid,
      title,
      authors,
      journal,
      year,
      doi,
      pmcid,
      studyType,
      abstractSnippet,
    };
  }
  return parsed;
}

export async function fetchEuropePmcFullTextExcerpt(
  pmcid: string,
  options?: { fetchFn?: typeof fetch; maxChars?: number }
): Promise<string | undefined> {
  const cleanPmcid = String(pmcid || "").trim().toUpperCase();
  if (!/^PMC\d+$/.test(cleanPmcid)) return undefined;
  try {
    const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/${encodeURIComponent(cleanPmcid)}/fullTextXML`;
    const xml = await fetchTextWithTimeout(url, 10000, options?.fetchFn || fetch);
    if (!xml || !/<(?:article|body|sec|p)\b/i.test(xml)) return undefined;

    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(xml);
    const targetXml = (bodyMatch ? bodyMatch[1] : xml)
      .replace(/<ref-list\b[\s\S]*?<\/ref-list>/gi, " ")
      .replace(/<table-wrap\b[\s\S]*?<\/table-wrap>/gi, " ")
      .replace(/<fig\b[\s\S]*?<\/fig>/gi, " ");
    const stripped = stripXmlTags(targetXml);
    if (!stripped || stripped.length < 60) return undefined;
    return sanitizeUntrustedResearchText(stripped, options?.maxChars ?? FULL_TEXT_EXCERPT_MAX_CHARS);
  } catch {
    return undefined;
  }
}

const RESEARCH_QUERY_STOPWORDS = new Set([
  "in", "of", "for", "the", "a", "an", "and", "or", "with", "on", "to", "from", "by", "during", "using",
  "managing", "management", "treatment", "errors", "causes", "prevention", "diagnosis", "prognosis",
  "review", "clinical", "study", "systematic", "approach", "protocol",
]);

export function extractCoreDentalQuery(rawQuery: string, maxTerms = 5): string {
  const tokens = String(rawQuery || "")
    .replace(/[^\w\s-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const meaningful = tokens.filter((t) => t.length > 2 && !RESEARCH_QUERY_STOPWORDS.has(t.toLowerCase()));
  const chosen = (meaningful.length >= 2 ? meaningful : tokens).slice(0, maxTerms);
  return chosen.join(" ");
}

export async function searchPubMed(
  query: string,
  limit = 6,
  options?: { fetchFn?: typeof fetch }
): Promise<VerifiedReference[]> {
  const fetchFn = options?.fetchFn || fetch;
  const runPubMedEsearch = async (rawTerm: string): Promise<string[]> => {
    const encoded = encodeURIComponent(rawTerm);
    const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encoded}&retmax=${limit}&sort=relevance&retmode=json`;
    const searchData = await fetchJsonWithTimeout(searchUrl, 12000, fetchFn);
    return Array.isArray(searchData?.esearchresult?.idlist) ? searchData.esearchresult.idlist : [];
  };

  let ids: string[] = await runPubMedEsearch(`${query} AND (dentistry[MeSH Terms] OR dental[Title/Abstract])`);
  if (ids.length === 0) {
    const core = extractCoreDentalQuery(query, 4);
    if (core && core.toLowerCase() !== query.trim().toLowerCase()) {
      ids = await runPubMedEsearch(
        `${core} AND (dentistry[MeSH Terms] OR dental[Title/Abstract] OR endodontic[Title/Abstract])`
      );
    }
  }
  if (ids.length === 0) return [];

  const summaryUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${ids.join(",")}&retmode=json`;
  const efetchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${ids.join(",")}&retmode=xml`;

  const [summaryData, efetchXml] = await Promise.all([
    fetchJsonWithTimeout(summaryUrl, 12000, fetchFn),
    fetchTextWithTimeout(efetchUrl, 12000, fetchFn).catch(() => ""),
  ]);
  const resultObj = summaryData?.result || {};
  const parsedXmlByPmid = parsePubMedEfetchXml(efetchXml);

  const refs: VerifiedReference[] = [];
  for (const pmid of ids) {
    const item = resultObj[pmid];
    const xmlMeta = parsedXmlByPmid[pmid];
    if ((!item || !item.title) && !xmlMeta?.title) continue;

    const authorsList: string[] = Array.isArray(item?.authors)
      ? item.authors.slice(0, 3).map((a: any) => a?.name || "").filter(Boolean)
      : [];
    const authors =
      xmlMeta?.authors ||
      (authorsList.length > 0
        ? `${authorsList.join(", ")}${item.authors?.length > 3 ? " et al." : ""}`
        : "PubMed Indexed Authors");
    const pubDate = String(item?.pubdate || "");
    const yearMatch = /\b(19|20)\d{2}\b/.exec(pubDate);
    const year = xmlMeta?.year || (yearMatch ? yearMatch[0] : "");
    const articleIds: Array<{ idtype?: string; value?: string }> = Array.isArray(item?.articleids) ? item.articleids : [];
    const doi = xmlMeta?.doi || articleIds.find((a) => a.idtype === "doi")?.value || undefined;
    const pmcid = xmlMeta?.pmcid || articleIds.find((a) => a.idtype === "pmc")?.value || undefined;
    const pubTypes: string[] = Array.isArray(item?.pubtype) ? item.pubtype : [];
    const studyType = xmlMeta?.studyType || pubTypes[0] || "Peer-Reviewed Study";
    const cleanTitle = xmlMeta?.title || sanitizeUntrustedResearchText(String(item.title), 300);
    const abstractSnippet = xmlMeta?.abstractSnippet;

    refs.push({
      title: cleanTitle,
      authors: sanitizeUntrustedResearchText(authors, 180),
      journal: sanitizeUntrustedResearchText(xmlMeta?.journal || String(item?.fulljournalname || item?.source || "PubMed"), 160),
      year,
      doi,
      pmid,
      pmcid,
      isOpenAccess: Boolean(pmcid),
      url: `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/`,
      sourceProvider: "pubmed",
      studyType,
      evidenceRank: scoreStudyEvidenceRank(studyType, cleanTitle, year, Boolean(abstractSnippet)),
      verified: true,
      ...(abstractSnippet ? { abstractSnippet } : {}),
    });
  }
  return refs;
}

export async function searchEuropePmc(
  query: string,
  limit = 6,
  options?: { fetchFn?: typeof fetch }
): Promise<VerifiedReference[]> {
  const fetchFn = options?.fetchFn || fetch;
  const q = encodeURIComponent(`${query} AND (dental OR dentistry)`);
  const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${q}&format=json&resultType=core&pageSize=${limit}`;
  const data = await fetchJsonWithTimeout(url, 12000, fetchFn);
  const list: Array<Record<string, any>> = data?.resultList?.result || [];
  const refs: VerifiedReference[] = [];

  for (const item of list) {
    if (!item.title) continue;
    const year = String(item.pubYear || "");
    const pmid = item.pmid ? String(item.pmid) : undefined;
    const pmcid = item.pmcid ? String(item.pmcid) : undefined;
    const isOpenAccess = item.isOpenAccess === "Y" || item.isOpenAccess === true;
    const doi = item.doi ? String(item.doi) : undefined;
    const studyType = Array.isArray(item.pubTypeList?.pubType)
      ? String(item.pubTypeList.pubType[0] || "Journal Article")
      : "Journal Article";
    const cleanTitle = sanitizeUntrustedResearchText(String(item.title), 300);
    const abstractSnippet = item.abstractText
      ? sanitizeUntrustedResearchText(String(item.abstractText), ABSTRACT_SNIPPET_MAX_CHARS)
      : undefined;

    refs.push({
      title: cleanTitle,
      authors: sanitizeUntrustedResearchText(String(item.authorString || "Indexed Authors"), 180),
      journal: sanitizeUntrustedResearchText(String(item.journalTitle || "Europe PMC"), 160),
      year,
      doi,
      pmid,
      pmcid,
      isOpenAccess,
      url: doi
        ? `https://doi.org/${encodeURIComponent(doi)}`
        : pmid
          ? `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/`
          : `https://europepmc.org/article/MED/${encodeURIComponent(String(item.id || ""))}`,
      sourceProvider: "europe_pmc",
      studyType,
      evidenceRank: scoreStudyEvidenceRank(studyType, cleanTitle, year, Boolean(abstractSnippet)),
      verified: true,
      abstractSnippet,
    });
  }
  return refs;
}

export async function searchCrossref(
  query: string,
  limit = 5,
  options?: { fetchFn?: typeof fetch }
): Promise<VerifiedReference[]> {
  const fetchFn = options?.fetchFn || fetch;
  const q = encodeURIComponent(`${query} dental dentistry`);
  const url = `https://api.crossref.org/works?query=${q}&rows=${limit}&select=DOI,title,author,container-title,published,type,abstract`;
  const data = await fetchJsonWithTimeout(url, 12000, fetchFn);
  const items: Array<Record<string, any>> = data?.message?.items || [];
  const refs: VerifiedReference[] = [];

  for (const item of items) {
    const title = Array.isArray(item.title) ? String(item.title[0] || "") : String(item.title || "");
    if (!title || !item.DOI) continue;
    const authorsArr = Array.isArray(item.author)
      ? item.author.slice(0, 3).map((a: any) => `${a.given || ""} ${a.family || ""}`.trim()).filter(Boolean)
      : [];
    const yearParts = item.published?.["date-parts"]?.[0];
    const year = Array.isArray(yearParts) && yearParts[0] ? String(yearParts[0]) : "";
    const journal = Array.isArray(item["container-title"]) ? String(item["container-title"][0] || "") : "";
    const cleanTitle = sanitizeUntrustedResearchText(title, 300);
    const abstractSnippet = item.abstract
      ? sanitizeUntrustedResearchText(stripXmlTags(String(item.abstract)), ABSTRACT_SNIPPET_MAX_CHARS)
      : undefined;

    refs.push({
      title: cleanTitle,
      authors: sanitizeUntrustedResearchText(authorsArr.join(", ") || "Crossref Authors", 180),
      journal: sanitizeUntrustedResearchText(journal || "Peer-Reviewed Journal", 160),
      year,
      doi: String(item.DOI),
      url: `https://doi.org/${encodeURIComponent(String(item.DOI))}`,
      sourceProvider: "crossref",
      studyType: String(item.type || "journal-article"),
      evidenceRank: scoreStudyEvidenceRank(String(item.type || ""), cleanTitle, year, Boolean(abstractSnippet)),
      verified: true,
      ...(abstractSnippet ? { abstractSnippet } : {}),
    });
  }
  return refs;
}

export async function searchOpenAlex(
  query: string,
  limit = 5,
  options?: { fetchFn?: typeof fetch }
): Promise<VerifiedReference[]> {
  const fetchFn = options?.fetchFn || fetch;
  const q = encodeURIComponent(`${query} dentistry`);
  const url = `https://api.openalex.org/works?search=${q}&per-page=${limit}&sort=cited_by_count:desc`;
  const data = await fetchJsonWithTimeout(url, 12000, fetchFn);
  const items: Array<Record<string, any>> = data?.results || [];
  const refs: VerifiedReference[] = [];

  for (const item of items) {
    if (!item.title) continue;
    const doiRaw = item.doi ? String(item.doi).replace(/^https?:\/\/doi\.org\//i, "") : undefined;
    const year = item.publication_year ? String(item.publication_year) : "";
    const authorsArr = Array.isArray(item.authorships)
      ? item.authorships.slice(0, 3).map((a: any) => a?.author?.display_name || "").filter(Boolean)
      : [];
    const journal = String(item.primary_location?.source?.display_name || "OpenAlex Indexed");
    const cleanTitle = sanitizeUntrustedResearchText(String(item.title), 300);

    refs.push({
      title: cleanTitle,
      authors: sanitizeUntrustedResearchText(authorsArr.join(", ") || "OpenAlex Authors", 180),
      journal: sanitizeUntrustedResearchText(journal, 160),
      year,
      doi: doiRaw,
      url: doiRaw ? `https://doi.org/${encodeURIComponent(doiRaw)}` : String(item.id || "https://openalex.org"),
      sourceProvider: "openalex",
      studyType: String(item.type || "article"),
      evidenceRank: scoreStudyEvidenceRank(String(item.type || ""), cleanTitle, year),
      verified: true,
    });
  }
  return refs;
}

/**
 * Verifies whether a DOI or PMID resolves cleanly in Crossref / PubMed.
 * Prevents fabricated DOIs/PMIDs from ever entering published citations.
 */
export async function verifyCitationIdentifier(params: {
  doi?: string;
  pmid?: string;
  fetchFn?: typeof fetchJsonWithTimeout;
}): Promise<{ verified: boolean; resolvedTitle?: string; error?: string }> {
  const loader = params.fetchFn || fetchJsonWithTimeout;
  if (params.doi) {
    const cleanDoi = params.doi.trim().replace(/^https?:\/\/doi\.org\//i, "");
    if (!/^10\.\d{4,9}\/[-._;()/:A-Z0-9]+$/i.test(cleanDoi)) {
      return { verified: false, error: "Invalid DOI syntax" };
    }
    try {
      const data = await loader(`https://api.crossref.org/works/${encodeURIComponent(cleanDoi)}`);
      const title = Array.isArray(data?.message?.title) ? data.message.title[0] : data?.message?.title;
      if (!title) return { verified: false, error: "DOI metadata missing title" };
      return { verified: true, resolvedTitle: String(title) };
    } catch (err: any) {
      return { verified: false, error: err?.message || "DOI verification failed" };
    }
  }

  if (params.pmid) {
    const cleanPmid = params.pmid.trim();
    if (!/^\d{4,10}$/.test(cleanPmid)) {
      return { verified: false, error: "Invalid PMID syntax" };
    }
    try {
      const data = await loader(
        `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${cleanPmid}&retmode=json`
      );
      const item = data?.result?.[cleanPmid];
      if (!item || !item.title) return { verified: false, error: "PMID not found in PubMed" };
      return { verified: true, resolvedTitle: String(item.title) };
    } catch (err: any) {
      return { verified: false, error: err?.message || "PMID verification failed" };
    }
  }

  return { verified: false, error: "Neither DOI nor PMID supplied" };
}

export function buildResearchSubQueries(baseQuery: string, extraSubQueries?: string[]): string[] {
  const cleanBase = String(baseQuery || "").trim();
  const candidates: string[] = [];
  if (cleanBase) candidates.push(cleanBase);
  if (Array.isArray(extraSubQueries)) {
    for (const q of extraSubQueries) {
      const trimmed = String(q || "").trim();
      if (trimmed) candidates.push(trimmed);
    }
  } else if (cleanBase) {
    const core = extractCoreDentalQuery(cleanBase, 4) || cleanBase;
    candidates.push(
      `${core} clinical protocol accuracy outcomes`,
      `${core} complications failure diagnosis`
    );
  }
  const seen = new Set<string>();
  const uniq: string[] = [];
  for (const c of candidates) {
    const key = c.toLowerCase().replace(/\s+/g, " ");
    if (!seen.has(key)) {
      seen.add(key);
      uniq.push(c);
    }
  }
  return uniq.slice(0, 3);
}

/**
 * Builds focused per-section evidence packets mapping outline sections to verified references
 * (including full abstracts and Europe PMC open-access full-text excerpts).
 */
export function buildSectionEvidencePackets(
  sections: Array<{
    heading: string;
    subheadings?: string[];
    keyPoints?: string[];
    subQuestions?: string[];
    requiredSpecifics?: string[];
    referenceIndices?: number[];
  }>,
  references: VerifiedReference[]
): SectionEvidencePacket[] {
  if (!Array.isArray(sections) || sections.length === 0 || !Array.isArray(references) || references.length === 0) {
    return [];
  }

  return sections.map((sec, sectionIndex) => {
    const explicitIndices = Array.isArray(sec.referenceIndices)
      ? sec.referenceIndices
          .map((idx) => Number(idx))
          .filter((idx) => Number.isInteger(idx) && idx >= 1 && idx <= references.length)
      : [];

    let chosenIndices = Array.from(new Set(explicitIndices));
    if (chosenIndices.length === 0) {
      // Keyword overlap ranking fallback across title + abstractSnippet
      const sectionCorpus = [
        sec.heading,
        ...(sec.subheadings || []),
        ...(sec.keyPoints || []),
        ...(sec.subQuestions || []),
        ...(sec.requiredSpecifics || []),
      ]
        .join(" ")
        .toLowerCase();
      const tokens = sectionCorpus.split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
      const scored = references
        .map((r, idx) => {
          const refText = `${r.title} ${r.abstractSnippet || ""} ${r.studyType}`.toLowerCase();
          const overlap = tokens.reduce((acc, tk) => (refText.includes(tk) ? acc + 1 : acc), 0);
          return { refIndex: idx + 1, score: overlap * 10 + r.evidenceRank / 20 };
        })
        .sort((a, b) => b.score - a.score);
      chosenIndices = scored.slice(0, Math.min(4, references.length)).map((s) => s.refIndex);
    }

    const packetRefs = chosenIndices.map((refIndex) => ({
      ...references[refIndex - 1],
      refIndex,
    }));

    const sanitizeCell = (raw: string, maxLen = 140) =>
      String(raw || "")
        .replace(/\|/g, "،")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLen) || "—";

    const evidenceTableHeader =
      `| ردیف | مطالعه و سال | نوع مطالعه | شناسه معتبر | چکیده و یافته‌های کلیدی |\n` +
      `| --- | --- | --- | --- | --- |\n` +
      packetRefs
        .map((r) => {
          const studyLabel = sanitizeCell(`${r.title} (${r.authors}, ${r.journal}, ${r.year})`, 110);
          const typeLabel = sanitizeCell(r.studyType, 40);
          const idLabel = sanitizeCell(r.doi ? `DOI:${r.doi}` : r.pmid ? `PMID:${r.pmid}` : r.url, 60);
          const findingLabel = sanitizeCell(r.fullTextExcerpt || r.abstractSnippet || r.title, 180);
          return `| [${r.refIndex}] | ${studyLabel} | ${typeLabel} | ${idLabel} | ${findingLabel} |`;
        })
        .join("\n");

    const formattedDetails = packetRefs
      .map((r) => {
        const parts = [
          `[${r.refIndex}] ${r.title} (${r.authors}, ${r.journal}, ${r.year}) DOI:${r.doi || "N/A"} PMID:${r.pmid || "N/A"} Type:${r.studyType}`,
        ];
        if (r.abstractSnippet) parts.push(`Abstract: ${r.abstractSnippet}`);
        if (r.fullTextExcerpt) parts.push(`OpenAccess FullText Excerpt: ${r.fullTextExcerpt}`);
        return parts.join("\n");
      })
      .join("\n\n");

    const formattedEvidence = `جدول شواهد بخش:\n${evidenceTableHeader}\n\nجزئیات چکیده و متن شواهد:\n${formattedDetails}`;

    return {
      sectionIndex,
      heading: sec.heading,
      referenceIndices: chosenIndices,
      references: packetRefs,
      formattedEvidence,
    };
  });
}

/**
 * Queries real public scientific literature APIs across subtopics in parallel,
 * fetches PubMed XML abstracts & Europe PMC OA full-text excerpts (within CF subrequest limits),
 * and merges/deduplicates up to 12 verified references ranked by clinical evidence quality.
 */
export async function gatherVerifiedDentalResearch(
  englishResearchQuery: string,
  options?: {
    providers?: {
      pubmed?: typeof searchPubMed;
      europePmc?: typeof searchEuropePmc;
      crossref?: typeof searchCrossref;
      openalex?: typeof searchOpenAlex;
    };
    subQueries?: string[];
    maxReferences?: number;
    fetchFn?: typeof fetch;
    enableOaFullText?: boolean;
  }
): Promise<ResearchQueryResult> {
  const fetchFn = options?.fetchFn || fetch;
  const pm = options?.providers?.pubmed || ((q: string, l?: number) => searchPubMed(q, l, { fetchFn }));
  const epmc = options?.providers?.europePmc || ((q: string, l?: number) => searchEuropePmc(q, l, { fetchFn }));
  const cr = options?.providers?.crossref || ((q: string, l?: number) => searchCrossref(q, l, { fetchFn }));
  const oa = options?.providers?.openalex || ((q: string, l?: number) => searchOpenAlex(q, l, { fetchFn }));

  const hasCustomOverrides = Boolean(options?.providers);
  const queriesToRun =
    options?.subQueries !== undefined
      ? buildResearchSubQueries(englishResearchQuery, options.subQueries)
      : hasCustomOverrides
      ? [englishResearchQuery]
      : buildResearchSubQueries(englishResearchQuery);

  const sourcesQueried = ["PubMed", "Europe PMC", "Crossref", "OpenAlex"];
  const unavailableSet = new Set<string>();
  const combined: VerifiedReference[] = [];

  for (let qIdx = 0; qIdx < queriesToRun.length; qIdx++) {
    const q = queriesToRun[qIdx];
    const perQueryLimit = qIdx === 0 ? 6 : 4;
    const tasks: Array<{ name: string; run: Promise<VerifiedReference[]> }> = [
      { name: "PubMed", run: pm(q, perQueryLimit) },
      { name: "Europe PMC", run: epmc(q, perQueryLimit) },
    ];
    // Keep Crossref & OpenAlex focused on primary + second subquery to respect Cloudflare 50-subrequest budget
    if (qIdx === 0 || qIdx === 1) {
      tasks.push({ name: "Crossref", run: cr(q, qIdx === 0 ? 5 : 3) });
      tasks.push({ name: "OpenAlex", run: oa(q, qIdx === 0 ? 5 : 3) });
    }
    const settled = await Promise.allSettled(tasks.map((t) => t.run));
    settled.forEach((res, idx) => {
      if (res.status === "fulfilled") {
        combined.push(...res.value);
      } else {
        unavailableSet.add(tasks[idx].name);
      }
    });
  }

  let { references: relevantUniqueRefs, filteredOutCount } = filterAndDedupeDentalReferences(
    combined,
    [englishResearchQuery, ...queriesToRun].join(" ")
  );

  // If live multi-provider search still yields < 5 references, broaden once using core clinical terms
  if (!hasCustomOverrides && relevantUniqueRefs.length < 5) {
    const coreFallback = extractCoreDentalQuery(englishResearchQuery, 3);
    if (coreFallback && coreFallback.toLowerCase() !== englishResearchQuery.trim().toLowerCase()) {
      const fallbackTasks: Array<{ name: string; run: Promise<VerifiedReference[]> }> = [
        { name: "PubMed", run: pm(coreFallback, 8) },
        { name: "Europe PMC", run: epmc(coreFallback, 8) },
      ];
      const fallbackSettled = await Promise.allSettled(fallbackTasks.map((t) => t.run));
      fallbackSettled.forEach((res) => {
        if (res.status === "fulfilled") {
          combined.push(...res.value);
        }
      });
      const reFiltered = filterAndDedupeDentalReferences(
        combined,
        [englishResearchQuery, coreFallback, ...queriesToRun].join(" ")
      );
      relevantUniqueRefs = reFiltered.references;
      filteredOutCount = reFiltered.filteredOutCount;
    }
  }

  const maxRefs = Math.max(4, Math.min(16, options?.maxReferences ?? MAX_RESEARCH_REFERENCES));
  const ranked = relevantUniqueRefs
    .sort((a, b) => {
      const absBonusA = a.abstractSnippet ? 4 : 0;
      const absBonusB = b.abstractSnippet ? 4 : 0;
      return b.evidenceRank + absBonusB - (a.evidenceRank + absBonusA);
    })
    .slice(0, maxRefs);

  // Fetch Europe PMC OA fullTextXML for top 2-3 OA articles (when not overridden by simple mocks)
  const shouldFetchOa = options?.enableOaFullText ?? !hasCustomOverrides;
  if (shouldFetchOa) {
    const oaCandidates = ranked.filter((r) => r.pmcid && r.isOpenAccess && !r.fullTextExcerpt).slice(0, 3);
    if (oaCandidates.length > 0) {
      await Promise.allSettled(
        oaCandidates.map(async (ref) => {
          const excerpt = await fetchEuropePmcFullTextExcerpt(ref.pmcid!, { fetchFn });
          if (excerpt) {
            ref.fullTextExcerpt = excerpt;
          }
        })
      );
    }
  }

  const hasConflictIndicators = ranked.some((r) =>
    /controvers|conflict|uncertain|insufficient evidence|limited evidence|no significant difference/i.test(
      `${r.title} ${r.abstractSnippet || ""} ${r.fullTextExcerpt || ""}`
    )
  );

  return {
    query: englishResearchQuery,
    subQueries: queriesToRun,
    references: ranked,
    filteredOutCount,
    insufficientRelevantCount: ranked.length < 5,
    sourcesQueried,
    sourcesUnavailable: Array.from(unavailableSet),
    hasConflictingEvidence: hasConflictIndicators,
    conflictSummary: hasConflictIndicators
      ? "One or more retrieved sources note mixed, uncertain, or limited clinical evidence; article must present balanced limitations."
      : "",
  };
}
