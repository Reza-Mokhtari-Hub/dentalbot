import { sanitizeUntrustedResearchText } from "../security/crypto.ts";
import type { VerifiedReference } from "../types.ts";

export interface ResearchQueryResult {
  query: string;
  references: VerifiedReference[];
  sourcesQueried: string[];
  sourcesUnavailable: string[];
  hasConflictingEvidence: boolean;
  conflictSummary: string;
}

function scoreStudyEvidenceRank(studyType: string, title: string, yearStr: string): number {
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

  return Math.max(10, Math.min(100, score));
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 12000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    const res = await fetch(url, {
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

export async function searchPubMed(query: string, limit = 5): Promise<VerifiedReference[]> {
  const term = encodeURIComponent(`${query} AND (dentistry[MeSH Terms] OR dental[Title/Abstract])`);
  const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${term}&retmax=${limit}&sort=relevance&retmode=json`;
  const searchData = await fetchJsonWithTimeout(searchUrl);
  const ids: string[] = searchData?.esearchresult?.idlist || [];
  if (ids.length === 0) return [];

  const summaryUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${ids.join(",")}&retmode=json`;
  const summaryData = await fetchJsonWithTimeout(summaryUrl);
  const resultObj = summaryData?.result || {};

  const refs: VerifiedReference[] = [];
  for (const pmid of ids) {
    const item = resultObj[pmid];
    if (!item || !item.title) continue;
    const authorsList: string[] = Array.isArray(item.authors)
      ? item.authors.slice(0, 3).map((a: any) => a?.name || "").filter(Boolean)
      : [];
    const authors = authorsList.length > 0 ? `${authorsList.join(", ")}${item.authors?.length > 3 ? " et al." : ""}` : "PubMed Indexed Authors";
    const pubDate = String(item.pubdate || "");
    const yearMatch = /\b(19|20)\d{2}\b/.exec(pubDate);
    const year = yearMatch ? yearMatch[0] : "";
    const articleIds: Array<{ idtype?: string; value?: string }> = Array.isArray(item.articleids) ? item.articleids : [];
    const doi = articleIds.find((a) => a.idtype === "doi")?.value || undefined;
    const pubTypes: string[] = Array.isArray(item.pubtype) ? item.pubtype : [];
    const studyType = pubTypes[0] || "Peer-Reviewed Study";
    const cleanTitle = sanitizeUntrustedResearchText(String(item.title), 300);

    refs.push({
      title: cleanTitle,
      authors: sanitizeUntrustedResearchText(authors, 180),
      journal: sanitizeUntrustedResearchText(String(item.fulljournalname || item.source || "PubMed"), 160),
      year,
      doi,
      pmid,
      url: `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/`,
      sourceProvider: "pubmed",
      studyType,
      evidenceRank: scoreStudyEvidenceRank(studyType, cleanTitle, year),
      verified: true,
    });
  }
  return refs;
}

export async function searchEuropePmc(query: string, limit = 5): Promise<VerifiedReference[]> {
  const q = encodeURIComponent(`${query} AND (dental OR dentistry)`);
  const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${q}&format=json&resultType=core&pageSize=${limit}`;
  const data = await fetchJsonWithTimeout(url);
  const list: Array<Record<string, any>> = data?.resultList?.result || [];
  const refs: VerifiedReference[] = [];

  for (const item of list) {
    if (!item.title) continue;
    const year = String(item.pubYear || "");
    const pmid = item.pmid ? String(item.pmid) : undefined;
    const doi = item.doi ? String(item.doi) : undefined;
    const studyType = Array.isArray(item.pubTypeList?.pubType)
      ? String(item.pubTypeList.pubType[0] || "Journal Article")
      : "Journal Article";
    const cleanTitle = sanitizeUntrustedResearchText(String(item.title), 300);

    refs.push({
      title: cleanTitle,
      authors: sanitizeUntrustedResearchText(String(item.authorString || "Indexed Authors"), 180),
      journal: sanitizeUntrustedResearchText(String(item.journalTitle || "Europe PMC"), 160),
      year,
      doi,
      pmid,
      url: doi
        ? `https://doi.org/${encodeURIComponent(doi)}`
        : pmid
          ? `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/`
          : `https://europepmc.org/article/MED/${encodeURIComponent(String(item.id || ""))}`,
      sourceProvider: "europe_pmc",
      studyType,
      evidenceRank: scoreStudyEvidenceRank(studyType, cleanTitle, year),
      verified: true,
      abstractSnippet: item.abstractText ? sanitizeUntrustedResearchText(String(item.abstractText), 700) : undefined,
    });
  }
  return refs;
}

export async function searchCrossref(query: string, limit = 4): Promise<VerifiedReference[]> {
  const q = encodeURIComponent(`${query} dental dentistry`);
  const url = `https://api.crossref.org/works?query=${q}&rows=${limit}&select=DOI,title,author,container-title,published,type`;
  const data = await fetchJsonWithTimeout(url);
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

    refs.push({
      title: cleanTitle,
      authors: sanitizeUntrustedResearchText(authorsArr.join(", ") || "Crossref Authors", 180),
      journal: sanitizeUntrustedResearchText(journal || "Peer-Reviewed Journal", 160),
      year,
      doi: String(item.DOI),
      url: `https://doi.org/${encodeURIComponent(String(item.DOI))}`,
      sourceProvider: "crossref",
      studyType: String(item.type || "journal-article"),
      evidenceRank: scoreStudyEvidenceRank(String(item.type || ""), cleanTitle, year),
      verified: true,
    });
  }
  return refs;
}

export async function searchOpenAlex(query: string, limit = 4): Promise<VerifiedReference[]> {
  const q = encodeURIComponent(`${query} dentistry`);
  const url = `https://api.openalex.org/works?search=${q}&per-page=${limit}&sort=cited_by_count:desc`;
  const data = await fetchJsonWithTimeout(url);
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

/**
 * Queries real public scientific literature APIs in parallel and merges/deduplicates
 * verified references ranked by clinical evidence quality.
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
  }
): Promise<ResearchQueryResult> {
  const pm = options?.providers?.pubmed || searchPubMed;
  const epmc = options?.providers?.europePmc || searchEuropePmc;
  const cr = options?.providers?.crossref || searchCrossref;
  const oa = options?.providers?.openalex || searchOpenAlex;

  const sourcesQueried = ["PubMed", "Europe PMC", "Crossref", "OpenAlex"];
  const sourcesUnavailable: string[] = [];

  const results = await Promise.allSettled([
    pm(englishResearchQuery, 4),
    epmc(englishResearchQuery, 4),
    cr(englishResearchQuery, 3),
    oa(englishResearchQuery, 3),
  ]);

  const combined: VerifiedReference[] = [];
  results.forEach((res, idx) => {
    if (res.status === "fulfilled") {
      combined.push(...res.value);
    } else {
      sourcesUnavailable.push(sourcesQueried[idx]);
    }
  });

  // Deduplicate by DOI, PMID, or normalized title
  const deduped = new Map<string, VerifiedReference>();
  for (const ref of combined) {
    const key = ref.doi?.toLowerCase() || ref.pmid || ref.title.toLowerCase().slice(0, 80);
    const existing = deduped.get(key);
    if (!existing || ref.evidenceRank > existing.evidenceRank || (!existing.abstractSnippet && ref.abstractSnippet)) {
      deduped.set(key, {
        ...ref,
        abstractSnippet: ref.abstractSnippet || existing?.abstractSnippet,
      });
    }
  }

  const ranked = Array.from(deduped.values())
    .sort((a, b) => b.evidenceRank - a.evidenceRank)
    .slice(0, 8);

  const hasConflictIndicators = ranked.some((r) =>
    /controvers|conflict|uncertain|insufficient evidence|limited evidence|no significant difference/i.test(
      `${r.title} ${r.abstractSnippet || ""}`
    )
  );

  return {
    query: englishResearchQuery,
    references: ranked,
    sourcesQueried,
    sourcesUnavailable,
    hasConflictingEvidence: hasConflictIndicators,
    conflictSummary: hasConflictIndicators
      ? "One or more retrieved sources note mixed, uncertain, or limited clinical evidence; article must present balanced limitations."
      : "",
  };
}
