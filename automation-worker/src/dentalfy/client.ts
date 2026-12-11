import {
  AuthorAuthError,
  decryptStoredAuthorSession,
  ensureActiveAuthorSession,
  fetchDentalfyWithSameSiteRedirects,
  getAuthorConnectionRow,
  toPublicAuthorConnection,
} from "./authorAuth.ts";
import { DentalfyContentValidationError, normalizeAndValidateDentalfyContent } from "./content.ts";
import { parseDbUtc } from "../ai/health.ts";
import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import { decryptSecret } from "../security/crypto.ts";
import type { AuthorAuthMode, DentalfyBlock, WorkerEnv } from "../types.ts";

export interface DentalfyCategoryDTO {
  _id: string;
  name: string;
  slug: string;
  parent: string | null;
  articleCount?: number;
}

export interface DentalfyContentIndexItem {
  _id: string;
  title: string;
  slug: string;
  normalizedTitle: string;
  category: string;
  status: string;
  summary: string;
  tags: string[];
  headings: string[];
  isAiGenerated: boolean;
  publishedAt: string | null;
  createdAt: string;
}

export interface DentalfySubmitPostPayload {
  title: string;
  slug?: string;
  summary: string;
  category: string;
  tags: string[];
  content: DentalfyBlock[];
  references: Array<{
    title: string;
    url?: string;
    authors?: string;
    year?: string;
    source?: string;
    doi?: string;
  }>;
  coverImage?: string;
  coverImageAlt?: string;
  seoTitle: string;
  seoDescription: string;
  seoKeywords: string[];
  status: "pending" | "draft" | "published";
  allowDirectPublish?: boolean;
  automationSource: string;
  automationJobId: string;
  idempotencyKey: string;
}

export class DentalfyClientError extends Error {
  public readonly validationCode?: string;
  public readonly validationErrors?: unknown[];
  public readonly endpoint?: string;
  public readonly authMode?: AuthorAuthMode;
  public readonly responseDetails?: string;

  constructor(
    message: string,
    public readonly status: number | null,
    public readonly code:
      | "unauthorized"
      | "forbidden"
      | "conflict"
      | "validation"
      | "rate_limited"
      | "unavailable"
      | "timeout",
    extra?: {
      validationCode?: string;
      validationErrors?: unknown[];
      endpoint?: string;
      authMode?: AuthorAuthMode;
      responseDetails?: string;
    }
  ) {
    super(message);
    this.name = "DentalfyClientError";
    this.validationCode = extra?.validationCode;
    this.validationErrors = extra?.validationErrors;
    this.endpoint = extra?.endpoint;
    this.authMode = extra?.authMode;
    this.responseDetails = extra?.responseDetails;
  }
}

export async function resolveDentalfyToken(env: WorkerEnv): Promise<string> {
  if (env.DENTALFY_AUTOMATION_TOKEN && env.DENTALFY_AUTOMATION_TOKEN.trim()) {
    return env.DENTALFY_AUTOMATION_TOKEN.trim();
  }
  const stored = await env.DB
    .prepare(
      "SELECT value_hash FROM service_tokens WHERE token_type = 'dentalfy_author_token_enc' ORDER BY created_at DESC LIMIT 1"
    )
    .first<{ value_hash: string }>();

  if (stored?.value_hash && env.ENCRYPTION_MASTER_KEY) {
    try {
      const parsed = JSON.parse(stored.value_hash) as { ciphertext: string; iv: string };
      return await decryptSecret(parsed.ciphertext, parsed.iv, env.ENCRYPTION_MASTER_KEY);
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Resolves the active authentication strategy strictly without silent fallback:
 * - If author credentials/session are configured and auth_mode === 'author_session', ALWAYS uses 'author_session'.
 * - If auth_mode === 'automation_token', uses 'automation_token'.
 * - If no author credentials exist yet and an automation token is configured (legacy/CI setup), uses 'automation_token'.
 */
export async function resolveActiveDentalfyAuthMode(env: WorkerEnv): Promise<AuthorAuthMode> {
  try {
    const row = await env.DB
      .prepare("SELECT email, encrypted_password, encrypted_session_json, auth_mode FROM author_connections WHERE id = 'default'")
      .first<{
        email?: string;
        encrypted_password?: string | null;
        encrypted_session_json?: string | null;
        auth_mode?: string;
      }>();

    if (row) {
      if (row.auth_mode === "automation_token") {
        return "automation_token";
      }
      if (row.email || row.encrypted_password || row.encrypted_session_json) {
        return "author_session";
      }
    }
  } catch {
    // Table may not exist in minimal legacy unit tests
  }

  const token = await resolveDentalfyToken(env).catch(() => "");
  if (token) return "automation_token";
  return "author_session";
}

export async function resolveDentalfyBaseUrl(env: WorkerEnv): Promise<string> {
  try {
    const conn = await env.DB
      .prepare("SELECT dentalfy_base_url FROM author_connections WHERE id = 'default'")
      .first<{ dentalfy_base_url: string }>();
    if (conn?.dentalfy_base_url) {
      return (env.DENTALFY_BASE_URL || conn.dentalfy_base_url).replace(/\/+$/, "");
    }
  } catch {
    // ignore if table missing
  }
  const settings = await env.DB
    .prepare("SELECT dentalfy_base_url FROM automation_settings WHERE id = 'default'")
    .first<{ dentalfy_base_url: string }>()
    .catch(() => null);
  return (env.DENTALFY_BASE_URL || settings?.dentalfy_base_url || "https://dentalfy.ir").replace(/\/+$/, "");
}

async function resolveBaseUrl(env: WorkerEnv): Promise<string> {
  return resolveDentalfyBaseUrl(env);
}

const resolvedRedirectOriginByEnv = new WeakMap<WorkerEnv, Map<string, string>>();

async function dentalfyFetchWithMeta(
  env: WorkerEnv,
  path: string,
  init: RequestInit = {},
  timeoutMs = 20000
): Promise<{ response: Response; finalUrl: string }> {
  if (env.LOCAL_DENTALFY_FETCH) {
    const response = await env.LOCAL_DENTALFY_FETCH(path, init);
    return { response, finalUrl: path };
  }
  const baseUrl = await resolveBaseUrl(env);
  let baseOrigin = baseUrl;
  try {
    baseOrigin = new URL(baseUrl).origin;
  } catch {
    // keep raw baseUrl
  }
  const envCache = resolvedRedirectOriginByEnv.get(env);
  const effectiveBase = envCache?.get(baseOrigin) || baseUrl;
  const fullUrl = `${effectiveBase}${path}`;

  const method = String(init.method || "GET").toUpperCase();
  const endpointLabel = `${method} ${path}`;
  try {
    const resMeta = await fetchDentalfyWithSameSiteRedirects(fullUrl, init, timeoutMs);
    try {
      const finalOrigin = new URL(resMeta.finalUrl).origin;
      if (finalOrigin && finalOrigin !== baseOrigin) {
        const cache = envCache || new Map<string, string>();
        cache.set(baseOrigin, finalOrigin);
        resolvedRedirectOriginByEnv.set(env, cache);
      }
    } catch {
      // ignore malformed finalUrl
    }
    return resMeta;
  } catch (err: any) {
    const msg = redactSensitiveString(String(err?.message || err || ""));
    const isTimeout = msg.toLowerCase().includes("abort") || msg.toLowerCase().includes("timeout");
    throw new DentalfyClientError(
      isTimeout ? `Dentalfy API request timed out (${endpointLabel})` : `Dentalfy network error (${endpointLabel}): ${msg}`,
      isTimeout ? 408 : null,
      isTimeout ? "timeout" : "unavailable",
      { endpoint: endpointLabel, responseDetails: msg }
    );
  }
}

async function dentalfyFetch(
  env: WorkerEnv,
  path: string,
  init: RequestInit = {},
  timeoutMs = 20000
): Promise<Response> {
  const { response } = await dentalfyFetchWithMeta(env, path, init, timeoutMs);
  return response;
}

function classifyDentalfyHttpError(
  status: number,
  bodyText: string,
  extra?: { endpoint?: string; authMode?: AuthorAuthMode }
): DentalfyClientError {
  const sanitizedBody = redactSensitiveString(String(bodyText || "")).trim();
  let msg = sanitizedBody;
  let validationCode: string | undefined;
  let validationErrors: unknown[] | undefined;
  try {
    const j = sanitizedBody ? JSON.parse(sanitizedBody) : null;
    if (j && typeof j === "object") {
      if (j.error) msg = String(j.error);
      else if (j.message) msg = String(j.message);
      else if (j.detail) msg = String(j.detail);
      if (typeof j.code === "string") validationCode = j.code;
      if (Array.isArray(j.errors)) {
        validationErrors = j.errors;
        if (!j.error && !j.message && j.errors.length > 0) {
          msg = j.errors.map((e: any) => (typeof e === "string" ? e : String(e?.message || e?.msg || JSON.stringify(e)))).join(" | ");
        }
      }
    }
  } catch {
    // keep sanitized raw text
  }
  msg = redactSensitiveString(msg).slice(0, 600);
  const detailsExtra = {
    endpoint: extra?.endpoint,
    authMode: extra?.authMode,
    validationCode,
    validationErrors,
    responseDetails: sanitizedBody ? sanitizedBody.slice(0, 600) : undefined,
  };
  if (status === 401) return new DentalfyClientError(msg || "احراز هویت دنتالفای نامعتبر یا منقضی است", 401, "unauthorized", detailsExtra);
  if (status === 403) return new DentalfyClientError(msg || "عدم دسترسی در حساب دنتالفای", 403, "forbidden", detailsExtra);
  if (status === 409) return new DentalfyClientError(msg || "تضاد یا مقاله تکراری در دنتالفای", 409, "conflict", detailsExtra);
  if (status === 429) return new DentalfyClientError(msg || "محدودیت نرخ درخواست در دنتالفای", 429, "rate_limited", detailsExtra);
  if (status === 413) {
    return new DentalfyClientError(
      msg || "حجم تصویر ارسالی از سقف مجاز سرور دنتالفای بیشتر است (HTTP 413).",
      413,
      "validation",
      detailsExtra
    );
  }
  if (status === 400 || status === 422) return new DentalfyClientError(msg || "خطای اعتبارسنجی ورودی دنتالفای", status, "validation", detailsExtra);
  return new DentalfyClientError(msg || `HTTP ${status}`, status, "unavailable", detailsExtra);
}

async function getAuthorHeadersIfAvailable(env: WorkerEnv): Promise<Record<string, string>> {
  try {
    const row = await getAuthorConnectionRow(env);
    const sess = await decryptStoredAuthorSession(env, row);
    if (!sess) return {};
    const h: Record<string, string> = { Authorization: `Bearer ${sess.token}` };
    if (sess.cookieHeader) h.Cookie = sess.cookieHeader;
    return h;
  } catch {
    return {};
  }
}

export async function fetchDentalfyCategories(env: WorkerEnv): Promise<DentalfyCategoryDTO[]> {
  const authMode = await resolveActiveDentalfyAuthMode(env);
  const headers: Record<string, string> = {};
  if (authMode === "automation_token") {
    const token = await resolveDentalfyToken(env);
    if (token) headers.Authorization = `Bearer ${token}`;
  } else {
    Object.assign(headers, await getAuthorHeadersIfAvailable(env));
  }

  const res = await dentalfyFetch(env, "/api/automation/categories", { method: "GET", headers });
  if (res.status === 404 || res.status === 401 || res.status === 403) {
    // Public /api/categories is available on standard Dentalfy deployments
    const fallback = await dentalfyFetch(env, "/api/categories", { method: "GET", headers });
    if (!fallback.ok) throw classifyDentalfyHttpError(fallback.status, await fallback.text());
    return (await fallback.json()) as DentalfyCategoryDTO[];
  }
  if (!res.ok) throw classifyDentalfyHttpError(res.status, await res.text());
  const data = (await res.json()) as { categories?: DentalfyCategoryDTO[] } | DentalfyCategoryDTO[];
  return Array.isArray(data) ? data : data.categories || [];
}

function mapRawPostsToIndex(posts: Array<Record<string, any>>): DentalfyContentIndexItem[] {
  return posts.map((p) => {
    const blocks = Array.isArray(p.content) ? p.content : [];
    const headings: string[] = blocks
      .filter((b: any) => b?.type === "heading")
      .map((b: any) => (typeof b.value === "string" ? b.value : String(b.value?.text || "")))
      .filter(Boolean);

    return {
      _id: String(p._id || p.id || ""),
      title: String(p.title || ""),
      slug: String(p.slug || ""),
      normalizedTitle: String(p.normalizedTitle || p.title || ""),
      category: String(p.category || ""),
      status: String(p.status || "published"),
      summary: String(p.summary || ""),
      tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
      headings,
      isAiGenerated: Boolean(p.isAiGenerated || p.automationSource),
      publishedAt: p.publishedAt ? String(p.publishedAt) : null,
      createdAt: String(p.createdAt || new Date().toISOString()),
    };
  });
}

export async function fetchDentalfyContentIndex(env: WorkerEnv): Promise<DentalfyContentIndexItem[]> {
  const authMode = await resolveActiveDentalfyAuthMode(env);
  if (authMode === "automation_token") {
    const token = await resolveDentalfyToken(env);
    if (token) {
      const res = await dentalfyFetch(env, "/api/automation/content-index", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = (await res.json()) as { articles?: DentalfyContentIndexItem[] };
        return data.articles || [];
      }
      if (res.status !== 404) {
        throw classifyDentalfyHttpError(res.status, await res.text());
      }
    }
  }

  // Standard Dentalfy /api/posts (with author headers if connected so pending/draft posts are also visible if allowed)
  const authorHeaders = await getAuthorHeadersIfAvailable(env);
  const fallback = await dentalfyFetch(env, "/api/posts", { method: "GET", headers: authorHeaders });
  if (!fallback.ok) {
    throw classifyDentalfyHttpError(fallback.status, await fallback.text(), {
      endpoint: "GET /api/posts",
      authMode,
    });
  }
  const postsRaw = await fallback.json().catch(() => null);
  const posts = extractPostList(postsRaw);

  const combined = new Map<string, DentalfyContentIndexItem>();
  for (const item of mapRawPostsToIndex(posts)) {
    if (item._id) combined.set(item._id, item);
  }

  // When authenticated as author/editor/admin, also fetch pending & draft posts to prevent duplicates
  if (authorHeaders.Authorization) {
    for (const st of ["pending", "draft"]) {
      const extraRes = await dentalfyFetch(env, `/api/posts?status=${st}`, {
        method: "GET",
        headers: authorHeaders,
      }).catch(() => null);
      if (extraRes?.ok) {
        const parsedExtra = await extraRes.json().catch(() => null);
        for (const item of mapRawPostsToIndex(extractPostList(parsedExtra))) {
          if (item._id && !combined.has(item._id)) combined.set(item._id, item);
        }
      }
    }
  }

  return Array.from(combined.values());
}

export async function verifyDentalfyConnection(env: WorkerEnv): Promise<{
  reachable: boolean;
  baseUrl: string;
  activeAuthMode: AuthorAuthMode;
  authorConnection: ReturnType<typeof toPublicAuthorConnection> | null;
  tokenConfigured: boolean;
  tokenSource: "cloudflare_secret" | "d1_encrypted" | "none";
  tokenFormatValid: boolean;
  categoriesReachable: boolean;
  categoriesCount: number;
  contentIndexMode: "automation_endpoint" | "public_posts_fallback" | "unavailable";
  indexedPublishedPosts: number;
  writeEndpoint: string;
  missingUpstreamEndpoints: string[];
}> {
  const baseUrl = await resolveBaseUrl(env);
  const activeAuthMode = await resolveActiveDentalfyAuthMode(env);

  let authorConnection: ReturnType<typeof toPublicAuthorConnection> | null = null;
  try {
    authorConnection = toPublicAuthorConnection(await getAuthorConnectionRow(env));
  } catch {
    authorConnection = null;
  }

  const envToken = (env.DENTALFY_AUTOMATION_TOKEN || "").trim();
  const token = await resolveDentalfyToken(env).catch(() => "");
  const tokenSource: "cloudflare_secret" | "d1_encrypted" | "none" = envToken
    ? "cloudflare_secret"
    : token
    ? "d1_encrypted"
    : "none";

  let categoriesReachable = false;
  let categoriesCount = 0;
  try {
    const cats = await fetchDentalfyCategories(env);
    categoriesReachable = true;
    categoriesCount = cats.length;
  } catch {
    categoriesReachable = false;
  }

  let contentIndexMode: "automation_endpoint" | "public_posts_fallback" | "unavailable" = "unavailable";
  let indexedPublishedPosts = 0;
  const missingUpstreamEndpoints: string[] = [];

  try {
    if (activeAuthMode === "automation_token" && token) {
      const idxRes = await dentalfyFetch(env, "/api/automation/content-index", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (idxRes.ok) {
        const data = (await idxRes.json()) as { articles?: unknown[] };
        contentIndexMode = "automation_endpoint";
        indexedPublishedPosts = Array.isArray(data?.articles) ? data.articles.length : 0;
      } else if (idxRes.status === 404) {
        missingUpstreamEndpoints.push("/api/automation/content-index");
      }
    }
  } catch {
    // fallback below
  }

  if (contentIndexMode === "unavailable") {
    try {
      const postsRes = await dentalfyFetch(env, "/api/posts", { method: "GET" });
      if (postsRes.ok) {
        const arr = (await postsRes.json()) as unknown[];
        contentIndexMode = "public_posts_fallback";
        indexedPublishedPosts = Array.isArray(arr) ? arr.length : 0;
      }
    } catch {
      contentIndexMode = "unavailable";
    }
  }

  return {
    reachable: categoriesReachable || contentIndexMode !== "unavailable",
    baseUrl,
    activeAuthMode,
    authorConnection,
    tokenConfigured: Boolean(token),
    tokenSource,
    tokenFormatValid: Boolean(token && token.startsWith("dfy_live_")),
    categoriesReachable,
    categoriesCount,
    contentIndexMode,
    indexedPublishedPosts,
    writeEndpoint:
      activeAuthMode === "author_session"
        ? `${baseUrl}/api/posts/create`
        : `${baseUrl}/api/automation/posts`,
    missingUpstreamEndpoints,
  };
}

export interface DentalfyMediaLibraryItem {
  _id: string;
  title: string;
  url: string;
  fileName?: string;
  sourceImageUrl?: string;
  sha256?: string;
}

export async function fetchDentalfyMediaLibrary(
  env: WorkerEnv
): Promise<DentalfyMediaLibraryItem[]> {
  const extractMediaItems = (parsedMedia: unknown): DentalfyMediaLibraryItem[] => {
    const list: Array<Record<string, any>> = Array.isArray(parsedMedia)
      ? parsedMedia
      : parsedMedia && typeof parsedMedia === "object"
      ? ((parsedMedia as any).items ||
        (parsedMedia as any).media ||
        (parsedMedia as any).assets ||
        (parsedMedia as any).files ||
        (Array.isArray((parsedMedia as any).data) ? (parsedMedia as any).data : []))
      : [];
    if (!Array.isArray(list)) return [];
    return list
      .filter((m) => m && (m.url || m.secure_url || m.fileUrl))
      .map((m, i) => ({
        _id: String(m._id || m.id || `media-${i}`),
        title: String(m.title || m.filename || m.fileName || "media"),
        url: String(m.url || m.secure_url || m.fileUrl),
        fileName:
          typeof (m.fileName || m.filename || m.originalName) === "string"
            ? String(m.fileName || m.filename || m.originalName)
            : undefined,
        sourceImageUrl:
          typeof (m.sourceImageUrl || m.sourceUrl) === "string"
            ? String(m.sourceImageUrl || m.sourceUrl)
            : undefined,
        sha256:
          typeof (m.sha256 || m.hashSha256 || m.hash) === "string"
            ? String(m.sha256 || m.hashSha256 || m.hash)
            : undefined,
      }));
  };

  const authMode = await resolveActiveDentalfyAuthMode(env);
  if (authMode === "author_session") {
    const authorHeaders = await getAuthorHeadersIfAvailable(env);
    if (!authorHeaders.Authorization) return [];
    const mediaListPath = env.LOCAL_DENTALFY_FETCH ? "/api/media/list" : "/api/media/list?limit=250";
    const res = await dentalfyFetch(
      env,
      mediaListPath,
      {
        method: "GET",
        headers: authorHeaders,
      },
      6_000
    ).catch(() => null);
    if (!res?.ok) return [];
    const parsedMedia = await res.json().catch(() => null);
    return extractMediaItems(parsedMedia);
  }

  const token = await resolveDentalfyToken(env);
  if (!token) return [];
  const res = await dentalfyFetch(
    env,
    "/api/automation/media",
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    },
    6_000
  ).catch(() => null);
  if (!res?.ok) return [];
  const data = (await res.json().catch(() => ({}))) as unknown;
  return extractMediaItems(data);
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x2000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

const DISALLOWED_EXTERNAL_MEDIA_HOSTS = [
  "unsplash.com",
  "images.unsplash.com",
  "wikimedia.org",
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
  "openverse.org",
  "api.openverse.org",
  "pexels.com",
  "images.pexels.com",
  "pixabay.com",
  "cdn.pixabay.com",
  "staticflickr.com",
  "live.staticflickr.com",
  "flickr.com",
  "shutterstock.com",
  "istockphoto.com",
  "gettyimages.com",
  "depositphotos.com",
  "dreamstime.com",
  "123rf.com",
  "alamy.com",
];

function stripWwwHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

export function validateUploadedDentalfyMediaUrl(
  rawUrl: string,
  dentalfyBaseUrl: string,
  sourceImageUrl?: string
): { ok: true; resolvedUrl: string } | { ok: false; error: string } {
  const candidate = String(rawUrl || "").trim();
  if (!candidate) {
    return { ok: false, error: "پاسخ آپلود رسانه دنتالفای فاقد آدرس تصویر است." };
  }
  if (/^data:/i.test(candidate) || /^javascript:/i.test(candidate)) {
    return { ok: false, error: "آدرس رسانه بازگشتی نامعتبر است (data/javascript مجاز نیست)." };
  }

  let base: URL;
  try {
    base = new URL(dentalfyBaseUrl);
  } catch {
    base = new URL("https://dentalfy.ir");
  }

  let parsed: URL;
  try {
    parsed = candidate.startsWith("/") ? new URL(candidate, base.origin) : new URL(candidate);
  } catch {
    return { ok: false, error: "ساختار URL بازگشتی از دنتالفای نامعتبر است." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "آدرس رسانه بازگشتی باید HTTPS باشد." };
  }

  if (sourceImageUrl) {
    try {
      const srcParsed = new URL(sourceImageUrl);
      if (
        srcParsed.hostname.toLowerCase() === parsed.hostname.toLowerCase() &&
        srcParsed.pathname === parsed.pathname
      ) {
        return { ok: false, error: "سرور دنتالفای به جای آدرس داخلی آپلودشده، لینک منبع خارجی را برگرداند." };
      }
    } catch {
      // ignore malformed source comparison
    }
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  ) {
    return { ok: false, error: `آدرس رسانه بازگشتی نامعتبر یا محلی است (${host}).` };
  }

  for (const blocked of DISALLOWED_EXTERNAL_MEDIA_HOSTS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) {
      return { ok: false, error: `آدرس بازگشتی به دامنه خارجی غیرمجاز (${host}) اشاره دارد.` };
    }
  }

  const baseRoot = stripWwwHost(base.hostname);
  const returnedRoot = stripWwwHost(host);
  const isSameDentalfySite = returnedRoot === baseRoot || returnedRoot.endsWith(`.${baseRoot}`);
  const isDentalfyStorageCdn =
    host === "res.cloudinary.com" ||
    host.endsWith(".cloudinary.com") ||
    host.endsWith(".blob.vercel-storage.com") ||
    host.endsWith(".r2.dev") ||
    host.endsWith(".amazonaws.com") ||
    host.endsWith(".digitaloceanspaces.com") ||
    host.endsWith(".supabase.co") ||
    host === "utfs.io" ||
    host.endsWith(".ufs.sh") ||
    host.endsWith(".uploadthing.com");

  if (!isSameDentalfySite && !isDentalfyStorageCdn) {
    return {
      ok: false,
      error: `آدرس رسانه بازگشتی (${host}) متعلق به دامنه دنتالفای یا مخزن رسانه تأییدشده نیست.`,
    };
  }

  return { ok: true, resolvedUrl: parsed.toString() };
}

export interface MediaUploadPreflightResult {
  canUpload: boolean;
  authMode: AuthorAuthMode;
  connectionStatus: string;
  authorEmail?: string;
  authorName?: string;
  errorCode?: string;
  message: string;
  actionHint?: string;
}

export async function checkDentalfyMediaUploadPreflight(
  env: WorkerEnv
): Promise<MediaUploadPreflightResult> {
  const authMode = await resolveActiveDentalfyAuthMode(env);
  let row: {
    email?: string;
    author_name?: string | null;
    connection_status?: string | null;
    encrypted_password?: string | null;
    encrypted_session_json?: string | null;
    session_expires_at?: string | null;
    rate_limited_until?: string | null;
    last_error_message?: string | null;
  } | null = null;

  try {
    row = await env.DB
      .prepare(
        `SELECT email, author_name, connection_status, encrypted_password,
                encrypted_session_json, session_expires_at, rate_limited_until, last_error_message
         FROM author_connections WHERE id = 'default'`
      )
      .first();
  } catch {
    row = null;
  }

  const connectionStatus = String(row?.connection_status || "disconnected");

  if (authMode !== "author_session") {
    return {
      canUpload: false,
      authMode,
      connectionStatus,
      authorEmail: row?.email || undefined,
      authorName: row?.author_name || undefined,
      errorCode: "MEDIA_PREFLIGHT_AUTH_MODE_UNSUPPORTED",
      message:
        "آپلود تصویر به دنتالفای فقط در حالت اتصال حساب نویسنده (author_session) ممکن است؛ هم‌اکنون حالت توکن اتوماسیون فعال است. لطفاً در بخش «اتصال حساب نویسنده» با ایمیل و رمز عبور حساب نویسنده وارد شوید.",
      actionHint: "تغییر حالت به «نشست حساب نویسنده (author_session)» و تست اتصال",
    };
  }

  if (!row || (!row.encrypted_session_json && (!row.email || !row.encrypted_password))) {
    return {
      canUpload: false,
      authMode,
      connectionStatus,
      errorCode: "MEDIA_PREFLIGHT_NO_CREDENTIALS",
      message:
        "حساب نویسنده دنتالفای متصل نیست و امکان آپلود تصویر وجود ندارد. لطفاً در بخش «اتصال حساب نویسنده»، ایمیل و رمز عبور حساب را ثبت و گزینه «آزمایش و اتصال» را اجرا کنید.",
      actionHint: "ثبت و تست اتصال در بخش اتصال حساب نویسنده",
    };
  }

  const rateLimitedMs = parseDbUtc(row.rate_limited_until);
  if (rateLimitedMs !== null && rateLimitedMs > Date.now()) {
    return {
      canUpload: false,
      authMode,
      connectionStatus: connectionStatus || "unavailable",
      authorEmail: row.email || undefined,
      authorName: row.author_name || undefined,
      errorCode: "MEDIA_PREFLIGHT_RATE_LIMITED",
      message:
        "حساب نویسنده دنتالفای موقتاً در محدودیت نرخ ورود (Rate Limit) قرار دارد. پس از پایان زمان انتظار، از بخش «اتصال حساب نویسنده» دوباره متصل شوید.",
      actionHint: "تمدید اتصال در بخش اتصال حساب نویسنده پس از اتمام محدودیت",
    };
  }

  if (connectionStatus === "disconnected" || (connectionStatus === "failed" && !row.encrypted_password)) {
    return {
      canUpload: false,
      authMode,
      connectionStatus,
      authorEmail: row.email || undefined,
      authorName: row.author_name || undefined,
      errorCode: "MEDIA_PREFLIGHT_SESSION_DISCONNECTED",
      message:
        "نشست حساب نویسنده دنتالفای قطع است. لطفاً به بخش «اتصال حساب نویسنده» بروید و روی «آزمایش و اتصال» کلیک کنید.",
      actionHint: "اتصال مجدد در بخش اتصال حساب نویسنده",
    };
  }

  if (connectionStatus === "expired" && !row.encrypted_password) {
    return {
      canUpload: false,
      authMode,
      connectionStatus,
      authorEmail: row.email || undefined,
      authorName: row.author_name || undefined,
      errorCode: "MEDIA_PREFLIGHT_SESSION_EXPIRED",
      message:
        "نشست حساب نویسنده منقضی شده و رمز عبور ذخیره نشده است. لطفاً رمز عبور نویسنده را دوباره در بخش «اتصال حساب نویسنده» ثبت و آزمایش کنید.",
      actionHint: "ورود مجدد در بخش اتصال حساب نویسنده",
    };
  }

  return {
    canUpload: true,
    authMode,
    connectionStatus: connectionStatus || "connected",
    authorEmail: row.email || undefined,
    authorName: row.author_name || undefined,
    message: row.author_name
      ? `آپلود رسانه از طریق حساب نویسنده «${row.author_name}» آماده است.`
      : "آپلود رسانه از طریق نشست فعال حساب نویسنده آماده است.",
  };
}

export interface DentalfyUploadedMediaResult {
  mediaId: string;
  url: string;
  resourceType: string;
  title: string;
  httpStatus: number;
}

export async function uploadDentalfyMedia(
  env: WorkerEnv,
  input: {
    bytes: Uint8Array;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    fileName: string;
    title: string;
    sourceImageUrl?: string;
    jobId?: string;
    uploadMode?: "json" | "multipart";
    asciiTitleFallback?: boolean;
  }
): Promise<DentalfyUploadedMediaResult> {
  const endpoint = "POST /api/media/upload";
  const authMode = await resolveActiveDentalfyAuthMode(env);
  if (authMode !== "author_session") {
    throw new DentalfyClientError(
      "آپلود تصویر در دنتالفای نیازمند اتصال فعال حساب نویسنده (author_session) است؛ حالت automation_token برای POST /api/media/upload مجاز نیست.",
      401,
      "unauthorized",
      { endpoint, authMode }
    );
  }

  let activeAuth: Awaited<ReturnType<typeof ensureActiveAuthorSession>>;
  try {
    activeAuth = await ensureActiveAuthorSession(env, false);
  } catch (err: any) {
    const msg = err instanceof AuthorAuthError ? err.message : String(err?.message || "احراز هویت حساب نویسنده ناموفق بود");
    const status = err instanceof AuthorAuthError ? err.status : 401;
    const code =
      err instanceof AuthorAuthError && err.code === "rate_limited"
        ? "rate_limited"
        : err instanceof AuthorAuthError && err.code === "unavailable"
        ? "unavailable"
        : err instanceof AuthorAuthError && err.code === "forbidden"
        ? "forbidden"
        : "unauthorized";
    throw new DentalfyClientError(msg, status, code, { endpoint, authMode: "author_session" });
  }

  // Vercel Serverless Functions enforce a ~4.5 MB JSON body ceiling; base64 expands bytes by ~33.4%.
  if (input.bytes.byteLength > 3_150_000) {
    throw new DentalfyClientError(
      `حجم تصویر (${Math.round(input.bytes.byteLength / 1024)} KB) پس از کدگذاری Base64 از سقف مجاز آپلود عبور می‌کند.`,
      413,
      "validation",
      { endpoint, authMode: "author_session" }
    );
  }

  const baseUrl = await resolveDentalfyBaseUrl(env);
  const safeUploadFileName =
    String(input.fileName || "dentalfy-image.jpg")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "dentalfy-image.jpg";
  const asciiStem =
    safeUploadFileName
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80) || "dental article image";
  const sanitizedTitle =
    String(input.title || "")
      .replace(/[\u200B-\u200F\uFEFF\u064B-\u065F\u0670]+/g, " ")
      .replace(/[\[\]|=<>{}\\?#%&"«»‘’“”'~^*()]+/g, " ")
      .replace(/[:;،؛]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100) || "تصویر مقاله دندانپزشکی";
  const safeUploadTitle = input.asciiTitleFallback
    ? sanitizedTitle.replace(/[^\x20-\x7E]+/g, " ").replace(/\s+/g, " ").trim() || asciiStem
    : sanitizedTitle;

  const isMultipart = input.uploadMode === "multipart";
  const bodyJson = isMultipart
    ? null
    : JSON.stringify({
        file: `data:${input.mimeType};base64,${bytesToBase64(input.bytes)}`,
        fileType: "image",
        title: safeUploadTitle,
        fileName: safeUploadFileName,
      });

  const sendUpload = async (token: string, cookieHeader?: string) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (cookieHeader) headers.Cookie = cookieHeader;

    let body: BodyInit;
    if (isMultipart) {
      const form = new FormData();
      const copy = new Uint8Array(input.bytes.byteLength);
      copy.set(input.bytes);
      const filePart: Blob =
        typeof File !== "undefined"
          ? new File([copy.buffer], safeUploadFileName, { type: input.mimeType })
          : new Blob([copy.buffer], { type: input.mimeType });
      form.append("file", filePart, safeUploadFileName);
      form.append("fileType", "image");
      form.append("title", safeUploadTitle);
      form.append("fileName", safeUploadFileName);
      body = form;
    } else {
      headers["Content-Type"] = "application/json";
      body = bodyJson!;
    }

    return dentalfyFetchWithMeta(
      env,
      "/api/media/upload",
      {
        method: "POST",
        headers,
        body,
      },
      25_000
    );
  };

  let { response: res } = await sendUpload(activeAuth.session.token, activeAuth.session.cookieHeader);

  if (res.status === 401) {
    await recordActivityLog(env.DB, {
      severity: "WARNING",
      category: "auth",
      action: "author_session_expired_during_media_upload",
      description: "نشست نویسنده هنگام آپلود تصویر منقضی شده بود؛ تلاش مجدد ورود انجام می‌شود.",
      status: "warning",
      jobId: input.jobId,
      errorCode: "SESSION_EXPIRED",
    }).catch(() => {});

    try {
      activeAuth = await ensureActiveAuthorSession(env, true);
      const retried = await sendUpload(activeAuth.session.token, activeAuth.session.cookieHeader);
      res = retried.response;
    } catch (reauthErr: any) {
      const msg = reauthErr instanceof Error ? reauthErr.message : "تمدید نشست نویسنده هنگام آپلود تصویر ناموفق بود";
      throw new DentalfyClientError(msg, 401, "unauthorized", { endpoint, authMode: "author_session" });
    }
  }

  const text = await res.text();
  if (!res.ok) {
    throw classifyDentalfyHttpError(res.status, text, { endpoint, authMode: "author_session" });
  }

  let parsed: any;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new DentalfyClientError("پاسخ غیرJSON از سرویس آپلود رسانه دنتالفای دریافت شد.", 502, "unavailable", {
      endpoint,
      authMode: "author_session",
      responseDetails: redactSensitiveString(text).slice(0, 400),
    });
  }

  if (!parsed || typeof parsed !== "object" || parsed.success === false || parsed.ok === false) {
    const errMsg = redactSensitiveString(String(parsed?.error || parsed?.message || "سرور دنتالفای آپلود تصویر را رد کرد."));
    throw new DentalfyClientError(errMsg, res.status >= 400 ? res.status : 502, "unavailable", {
      endpoint,
      authMode: "author_session",
      responseDetails: redactSensitiveString(text).slice(0, 400),
    });
  }

  const rawReturnedUrl = String(
    parsed.url ||
      parsed.secure_url ||
      parsed.fileUrl ||
      parsed.media?.url ||
      parsed.media?.secure_url ||
      parsed.data?.url ||
      parsed.data?.secure_url ||
      parsed.result?.url ||
      parsed.file?.url ||
      ""
  ).trim();
  const validatedUrl = validateUploadedDentalfyMediaUrl(rawReturnedUrl, baseUrl, input.sourceImageUrl);
  if (!validatedUrl.ok) {
    throw new DentalfyClientError(validatedUrl.error, 502, "validation", {
      endpoint,
      authMode: "author_session",
      responseDetails: redactSensitiveString(text).slice(0, 400),
    });
  }

  const mediaId = String(
    parsed._id ||
      parsed.id ||
      parsed.mediaId ||
      parsed.media?._id ||
      parsed.media?.id ||
      parsed.data?._id ||
      parsed.data?.id ||
      validatedUrl.resolvedUrl
  ).trim();

  return {
    mediaId,
    url: validatedUrl.resolvedUrl,
    resourceType: String(parsed.resourceType || parsed.media?.resourceType || "image"),
    title: String(parsed.title || parsed.media?.title || input.title),
    httpStatus: res.status,
  };
}

function normalizeMatchKey(val: unknown): string {
  return String(val || "")
    .trim()
    .toLowerCase()
    .replace(/[\u200c\s]+/g, " ");
}

export interface DentalfyVerificationResult {
  verificationStatus: "verified" | "submission_verification_failed" | "submission_pending_verification";
  exists: boolean;
  httpStatus: number | null;
  endpointUsed: string;
  post?: { _id: string; slug?: string; status: string; title?: string; author?: unknown };
  reason: string;
}

function parseSingleDentalfyPost(raw: any): { _id: string; slug?: string; status: string; title?: string; author?: unknown } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.success === false || raw.ok === false) return null;

  const candidates = [
    raw.post,
    raw.article,
    raw.createdPost,
    raw.data?.post,
    raw.data?.article,
    raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : null,
    raw.result && typeof raw.result === "object" && !Array.isArray(raw.result) ? raw.result : null,
    raw,
  ];

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const id = String(candidate._id || candidate.id || candidate.postId || candidate.insertedId || "").trim();
    if (!id) continue;
    return {
      _id: id,
      slug: candidate.slug ? String(candidate.slug) : undefined,
      status: String(candidate.status || "pending"),
      title: candidate.title ? String(candidate.title) : undefined,
      author: candidate.author,
    };
  }
  return null;
}

function extractPostList(raw: any): Array<Record<string, any>> {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    if (Array.isArray(raw.posts)) return raw.posts;
    if (Array.isArray(raw.articles)) return raw.articles;
    if (Array.isArray(raw.data)) return raw.data;
    if (Array.isArray(raw.items)) return raw.items;
    if (Array.isArray(raw.docs)) return raw.docs;
    if (Array.isArray(raw.results)) return raw.results;
    if (raw.data && typeof raw.data === "object") {
      if (Array.isArray(raw.data.posts)) return raw.data.posts;
      if (Array.isArray(raw.data.articles)) return raw.data.articles;
      if (Array.isArray(raw.data.items)) return raw.data.items;
      if (Array.isArray(raw.data.docs)) return raw.data.docs;
      if (Array.isArray(raw.data.results)) return raw.data.results;
    }
  }
  return [];
}

function doesRemotePostMatch(
  p: Record<string, any>,
  criteria: {
    postId?: string;
    idempotencyKey?: string;
    automationJobId?: string;
    slug?: string;
    title?: string;
  }
): boolean {
  const pId = String(p._id || p.id || "").trim();
  if (!pId) return false;
  if (criteria.postId && pId === criteria.postId) return true;
  if (criteria.automationJobId && String(p.automationJobId || "").trim() === criteria.automationJobId) return true;
  if (criteria.idempotencyKey && String(p.idempotencyKey || "").trim() === criteria.idempotencyKey) return true;
  if (criteria.slug && normalizeMatchKey(p.slug) === normalizeMatchKey(criteria.slug)) return true;
  if (criteria.title && normalizeMatchKey(p.title || p.normalizedTitle) === normalizeMatchKey(criteria.title)) return true;
  return false;
}

/**
 * Independently verifies whether a submitted article actually exists in Dentalfy's remote database.
 * NEVER treats local D1 rows as proof of remote existence.
 */
export async function verifyDentalfyPostExists(
  env: WorkerEnv,
  params: {
    postId?: string;
    idempotencyKey: string;
    automationJobId?: string;
    slug?: string;
    title?: string;
    requestedStatus?: string;
  }
): Promise<DentalfyVerificationResult> {
  const authMode = await resolveActiveDentalfyAuthMode(env);

  if (authMode === "automation_token") {
    const token = await resolveDentalfyToken(env);
    if (!token) {
      return {
        verificationStatus: "submission_pending_verification",
        exists: false,
        httpStatus: 401,
        endpointUsed: "GET /api/automation/posts/status",
        reason: "توکن اتوماسیون دنتالفای برای راستی‌آزمایی وجود مقاله در دسترس نیست.",
      };
    }

    const statusPath = `/api/automation/posts/status?idempotencyKey=${encodeURIComponent(params.idempotencyKey)}`;
    try {
      const { response: res, finalUrl } = await dentalfyFetchWithMeta(
        env,
        statusPath,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        },
        12_000
      );
      const endpointLabel = `GET ${finalUrl}`;
      const text = await res.text().catch(() => "");

      if (res.status >= 500 || res.status === 429 || res.status === 408) {
        return {
          verificationStatus: "submission_pending_verification",
          exists: false,
          httpStatus: res.status,
          endpointUsed: endpointLabel,
          reason: `خطای موقت دنتالفای هنگام تایید وجود مقاله (HTTP ${res.status}).`,
        };
      }

      if (res.status === 401 || res.status === 403) {
        return {
          verificationStatus: "submission_pending_verification",
          exists: false,
          httpStatus: res.status,
          endpointUsed: endpointLabel,
          reason: `خطای دسترسی هنگام تایید وجود مقاله (HTTP ${res.status}).`,
        };
      }

      if (res.ok) {
        let data: any = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          return {
            verificationStatus: "submission_pending_verification",
            exists: false,
            httpStatus: res.status,
            endpointUsed: endpointLabel,
            reason: "پاسخ غیرJSON از endpoint بررسی وضعیت دنتالفای دریافت شد.",
          };
        }

        if (data?.exists === true && data?.post && (data.post._id || data.post.id)) {
          return {
            verificationStatus: "verified",
            exists: true,
            httpStatus: res.status,
            endpointUsed: endpointLabel,
            post: {
              _id: String(data.post._id || data.post.id),
              slug: data.post.slug ? String(data.post.slug) : params.slug,
              status: String(data.post.status || params.requestedStatus || "pending"),
              title: data.post.title ? String(data.post.title) : params.title,
              author: data.post.author,
            },
            reason: "وجود مقاله در دیتابیس دنتالفای تایید شد.",
          };
        }

        return {
          verificationStatus: "submission_verification_failed",
          exists: false,
          httpStatus: res.status,
          endpointUsed: endpointLabel,
          reason: "دنتالفای وجود این مقاله را در پایگاه داده تایید نکرد (exists=false).",
        };
      }

      // If /api/automation/posts/status is 404, try /api/posts/:id if postId is known
      if (res.status === 404 && params.postId) {
        const directRes = await dentalfyFetchWithMeta(
          env,
          `/api/posts/${encodeURIComponent(params.postId)}`,
          { method: "GET", headers: { Authorization: `Bearer ${token}` } },
          12_000
        ).catch(() => null);
        if (directRes) {
          const dText = await directRes.response.text().catch(() => "");
          if (directRes.response.ok) {
            const dJson = JSON.parse(dText || "{}");
            const post = parseSingleDentalfyPost(dJson);
            if (post) {
              return {
                verificationStatus: "verified",
                exists: true,
                httpStatus: directRes.response.status,
                endpointUsed: `GET ${directRes.finalUrl}`,
                post,
                reason: "وجود مقاله از طریق API خواندن پست تایید شد.",
              };
            }
          }
          if (directRes.response.status >= 500 || directRes.response.status === 429) {
            return {
              verificationStatus: "submission_pending_verification",
              exists: false,
              httpStatus: directRes.response.status,
              endpointUsed: `GET ${directRes.finalUrl}`,
              reason: `خطای موقت دنتالفای در بررسی مستقیم پست (HTTP ${directRes.response.status}).`,
            };
          }
          return {
            verificationStatus: "submission_verification_failed",
            exists: false,
            httpStatus: directRes.response.status,
            endpointUsed: `GET ${directRes.finalUrl}`,
            reason: `پست گزارش‌شده با شناسه ${params.postId} در دنتالفای یافت نشد (HTTP ${directRes.response.status}).`,
          };
        }
      }

      return {
        verificationStatus: "submission_verification_failed",
        exists: false,
        httpStatus: res.status,
        endpointUsed: endpointLabel,
        reason: `endpoint بررسی وضعیت دنتالفای پاسخ ${res.status} برگرداند.`,
      };
    } catch (err: any) {
      return {
        verificationStatus: "submission_pending_verification",
        exists: false,
        httpStatus: err instanceof DentalfyClientError ? err.status : null,
        endpointUsed: `GET ${statusPath}`,
        reason: redactSensitiveString(String(err?.message || "خطای شبکه هنگام راستی‌آزمایی وجود مقاله")),
      };
    }
  }

  // author_session verification path
  let authHeaders = await getAuthorHeadersIfAvailable(env);
  if (!authHeaders.Authorization) {
    try {
      const active = await ensureActiveAuthorSession(env, false);
      authHeaders = { Authorization: `Bearer ${active.session.token}` };
      if (active.session.cookieHeader) authHeaders.Cookie = active.session.cookieHeader;
    } catch {
      authHeaders = {};
    }
  }

  let sawInconclusive = false;
  let lastHttpStatus: number | null = null;
  let lastEndpoint = "GET /api/posts";
  let lastErrorReason = "";

  const fetchWithAuthorRetry = async (path: string) => {
    let result = await dentalfyFetchWithMeta(env, path, { method: "GET", headers: authHeaders }, 12_000);
    if (result.response.status === 401 && authHeaders.Authorization) {
      try {
        const refreshed = await ensureActiveAuthorSession(env, true);
        authHeaders = { Authorization: `Bearer ${refreshed.session.token}` };
        if (refreshed.session.cookieHeader) authHeaders.Cookie = refreshed.session.cookieHeader;
        result = await dentalfyFetchWithMeta(env, path, { method: "GET", headers: authHeaders }, 12_000);
      } catch {
        // leave 401 to be classified below
      }
    }
    return result;
  };

  if (params.postId) {
    const directPath = `/api/posts/${encodeURIComponent(params.postId)}`;
    try {
      const { response, finalUrl } = await fetchWithAuthorRetry(directPath);
      lastHttpStatus = response.status;
      lastEndpoint = `GET ${finalUrl}`;
      const bodyText = await response.text().catch(() => "");

      if (response.ok) {
        try {
          const parsed = bodyText ? JSON.parse(bodyText) : null;
          const post = parseSingleDentalfyPost(parsed);
          if (post) {
            return {
              verificationStatus: "verified",
              exists: true,
              httpStatus: response.status,
              endpointUsed: lastEndpoint,
              post,
              reason: `وجود پست با شناسه ${post._id} در دنتالفای تایید شد.`,
            };
          }
          sawInconclusive = true;
          lastErrorReason = "پاسخ 200 بدون شیء معتبر پست دریافت شد.";
        } catch {
          sawInconclusive = true;
          lastErrorReason = "پاسخ غیرJSON در بررسی مستقیم پست دریافت شد.";
        }
      } else if (response.status === 404) {
        lastErrorReason = `پست ${params.postId} در مسیر مستقیم یافت نشد (404).`;
      } else {
        sawInconclusive = true;
        lastErrorReason = `پاسخ غیرقطعی ${response.status} در مسیر ${lastEndpoint}`;
      }
    } catch (err: any) {
      sawInconclusive = true;
      lastHttpStatus = err instanceof DentalfyClientError ? err.status : null;
      lastEndpoint = `GET ${directPath}`;
      lastErrorReason = redactSensitiveString(String(err?.message || "خطای ارتباط با دنتالفای"));
    }
  }

  const listPaths =
    params.requestedStatus === "draft"
      ? ["/api/posts?status=draft", "/api/posts?status=pending", "/api/posts"]
      : ["/api/posts?status=pending", "/api/posts?status=draft", "/api/posts"];

  const probeListPath = async (listPath: string, isOptionalEndpoint = false): Promise<DentalfyVerificationResult | null> => {
    try {
      const { response, finalUrl } = await fetchWithAuthorRetry(listPath);
      const endpointUsed = `GET ${finalUrl}`;
      const bodyText = await response.text().catch(() => "");

      if (!isOptionalEndpoint || response.ok || response.status >= 500 || response.status === 429) {
        lastHttpStatus = response.status;
        lastEndpoint = endpointUsed;
      }

      if (response.ok) {
        let parsed: any = null;
        try {
          parsed = bodyText ? JSON.parse(bodyText) : null;
        } catch {
          sawInconclusive = true;
          return null;
        }
        const items = extractPostList(parsed);
        for (const item of items) {
          if (doesRemotePostMatch(item, params)) {
            return {
              verificationStatus: "verified",
              exists: true,
              httpStatus: response.status,
              endpointUsed,
              post: {
                _id: String(item._id || item.id),
                slug: item.slug ? String(item.slug) : params.slug,
                status: String(item.status || params.requestedStatus || "pending"),
                title: item.title ? String(item.title) : params.title,
                author: item.author,
              },
              reason: `پست در فهرست ${listPath} پیدا و تایید شد.`,
            };
          }
        }
      } else if (response.status >= 500 || response.status === 429 || response.status === 401 || response.status === 403) {
        if (!isOptionalEndpoint || (response.status >= 500 || response.status === 429)) {
          sawInconclusive = true;
          lastErrorReason = `پاسخ غیرقطعی ${response.status} در ${listPath}`;
        }
      }
    } catch (err: any) {
      if (!isOptionalEndpoint) {
        sawInconclusive = true;
        lastErrorReason = redactSensitiveString(String(err?.message || "خطای ارتباط در بررسی فهرست"));
      }
    }
    return null;
  };

  for (const listPath of listPaths) {
    const hit = await probeListPath(listPath, false);
    if (hit) return hit;
  }

  // Fallback author/CMS listing routes in case /api/posts only returns published articles
  if (authHeaders.Authorization) {
    for (const optionalPath of ["/api/posts/my", "/api/admin/posts"]) {
      const hit = await probeListPath(optionalPath, true);
      if (hit) return hit;
    }
  }

  if (sawInconclusive) {
    return {
      verificationStatus: "submission_pending_verification",
      exists: false,
      httpStatus: lastHttpStatus,
      endpointUsed: lastEndpoint,
      reason: lastErrorReason || "امکان راستی‌آزمایی قطعی وجود مقاله در دنتالفای به‌دلیل خطای موقت سرور میسر نشد.",
    };
  }

  return {
    verificationStatus: "submission_verification_failed",
    exists: false,
    httpStatus: lastHttpStatus,
    endpointUsed: lastEndpoint,
    reason:
      lastErrorReason ||
      "مقاله پس از ثبت در دنتالفای، در هیچ‌یک از فهرست‌های خواندنی (id / pending / draft / published) یافت نشد.",
  };
}

export async function checkDentalfySubmissionStatus(
  env: WorkerEnv,
  idempotencyKey: string,
  lookupHints?: {
    slug?: string;
    title?: string;
    automationJobId?: string;
    existingPostId?: string;
    skipLocalDbLookup?: boolean;
    requestedStatus?: "draft" | "pending" | "published";
    isInitialAttempt?: boolean;
  }
): Promise<{
  exists: boolean;
  verificationStatus?: "verified" | "submission_pending_verification" | "submission_verification_failed";
  endpointUsed?: string;
  error?: string;
  post?: { _id: string; slug?: string; status: string; title?: string };
}> {
  const authMode = await resolveActiveDentalfyAuthMode(env);
  if (authMode === "automation_token") {
    const token = await resolveDentalfyToken(env);
    if (!token) return { exists: false, verificationStatus: "submission_pending_verification" };
    const endpointUsed = "GET /api/automation/posts/status";
    const res = await dentalfyFetch(
      env,
      `/api/automation/posts/status?idempotencyKey=${encodeURIComponent(idempotencyKey)}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (res.status >= 500 || res.status === 429 || res.status === 408) {
      return {
        exists: false,
        verificationStatus: "submission_pending_verification",
        endpointUsed,
        error: `پاسخ غیرقطعی ${res.status} از دنتالفای هنگام بررسی وضعیت پست`,
      };
    }
    if (res.ok) {
      const parsed = (await res.json().catch(() => null)) as {
        exists?: boolean;
        post?: { _id: string; slug?: string; status: string; title?: string };
      } | null;
      if (parsed?.exists && parsed.post && (parsed.post._id || (parsed.post as any).id)) {
        return {
          exists: true,
          verificationStatus: "verified",
          endpointUsed,
          post: {
            _id: String(parsed.post._id || (parsed.post as any).id),
            slug: parsed.post.slug,
            status: String(parsed.post.status || "pending"),
            title: parsed.post.title,
          },
        };
      }
      return { exists: false, verificationStatus: "submission_verification_failed", endpointUsed };
    }
    if (res.status === 404 && lookupHints?.existingPostId) {
      const directEndpoint = `GET /api/posts/${lookupHints.existingPostId}`;
      const directRes = await dentalfyFetch(env, `/api/posts/${encodeURIComponent(lookupHints.existingPostId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => null);
      if (directRes?.ok) {
        const post = parseSingleDentalfyPost(await directRes.json().catch(() => null));
        if (post) return { exists: true, verificationStatus: "verified", endpointUsed: directEndpoint, post };
      } else if (directRes && (directRes.status >= 500 || directRes.status === 429 || directRes.status === 408)) {
        return {
          exists: false,
          verificationStatus: "submission_pending_verification",
          endpointUsed: directEndpoint,
          error: `پاسخ غیرقطعی ${directRes.status} هنگام بررسی شناسه ${lookupHints.existingPostId}`,
        };
      }
    }
    return { exists: false, verificationStatus: "submission_verification_failed", endpointUsed };
  }

  // 1. Check candidate remote post ID (explicit hint or previously recorded local dentalfy_post_id),
  //    but ALWAYS verify against remote Dentalfy rather than trusting local D1 blindly!
  let candidatePostId = lookupHints?.existingPostId || "";
  if (!candidatePostId && !lookupHints?.skipLocalDbLookup) {
    try {
      const row = await env.DB
        .prepare("SELECT dentalfy_post_id FROM article_jobs WHERE idempotency_key = ? AND dentalfy_post_id IS NOT NULL LIMIT 1")
        .bind(idempotencyKey)
        .first<{ dentalfy_post_id: string }>();
      if (row?.dentalfy_post_id) {
        candidatePostId = row.dentalfy_post_id;
      }
    } catch {
      // ignore
    }
  }

  // 2. Query remote Dentalfy endpoints via active author session (with auto-refresh on missing/401)
  let sawInconclusive = false;
  let lastErr: string | undefined;
  let lastEndpointUsed: string | undefined;
  if (candidatePostId || lookupHints?.slug || lookupHints?.title || lookupHints?.automationJobId) {
    try {
      let authorHeaders = await getAuthorHeadersIfAvailable(env);
      if (!authorHeaders.Authorization) {
        try {
          const active = await ensureActiveAuthorSession(env, false);
          authorHeaders = { Authorization: `Bearer ${active.session.token}` };
          if (active.session.cookieHeader) authorHeaders.Cookie = active.session.cookieHeader;
        } catch {
          authorHeaders = {};
        }
      }

      const fetchStatusWithAuthorRetry = async (path: string) => {
        let res = await dentalfyFetch(env, path, { method: "GET", headers: authorHeaders }, 10_000);
        if (res.status === 401 && authorHeaders.Authorization) {
          try {
            const refreshed = await ensureActiveAuthorSession(env, true);
            authorHeaders = { Authorization: `Bearer ${refreshed.session.token}` };
            if (refreshed.session.cookieHeader) authorHeaders.Cookie = refreshed.session.cookieHeader;
            res = await dentalfyFetch(env, path, { method: "GET", headers: authorHeaders }, 10_000);
          } catch {
            // keep 401
          }
        }
        return res;
      };

      if (authorHeaders.Authorization) {
        if (candidatePostId) {
          lastEndpointUsed = `GET /api/posts/${candidatePostId}`;
          const directRes = await fetchStatusWithAuthorRetry(`/api/posts/${encodeURIComponent(candidatePostId)}`).catch(() => null);
          if (!directRes) {
            sawInconclusive = true;
            lastErr = "خطای شبکه هنگام استعلام شناسه مقاله از دنتالفای";
          } else if (directRes.ok) {
            const post = parseSingleDentalfyPost(await directRes.json().catch(() => null));
            if (post) {
              return {
                exists: true,
                verificationStatus: "verified",
                endpointUsed: lastEndpointUsed,
                post,
              };
            }
          } else if (directRes.status >= 500 || directRes.status === 429 || directRes.status === 401 || directRes.status === 403) {
            sawInconclusive = true;
            lastErr = `پاسخ غیرقطعی ${directRes.status} هنگام استعلام شناسه ${candidatePostId}`;
          }
        }

        const listProbePaths =
          lookupHints?.isInitialAttempt && !candidatePostId
            ? lookupHints.requestedStatus === "draft"
              ? ["/api/posts?status=draft", "/api/posts?status=pending"]
              : ["/api/posts?status=pending", "/api/posts"]
            : ["/api/posts?status=pending", "/api/posts?status=draft", "/api/posts", "/api/posts/my"];

        for (const path of listProbePaths) {
          const isOptional = path === "/api/posts/my";
          const res = await fetchStatusWithAuthorRetry(path).catch((probeErr: any) => {
            if (/too many subrequests/i.test(String(probeErr?.message || ""))) {
              sawInconclusive = true;
              lastErr = redactSensitiveString(String(probeErr.message));
              return "SUBREQUEST_LIMIT" as const;
            }
            return null;
          });
          if (res === "SUBREQUEST_LIMIT") break;
          if (!res) {
            if (!isOptional) sawInconclusive = true;
            continue;
          }
          if (!isOptional) lastEndpointUsed = `GET ${path}`;
          if (!res.ok) {
            if (!isOptional && (res.status >= 500 || res.status === 429 || res.status === 401 || res.status === 403)) {
              sawInconclusive = true;
              lastErr = `پاسخ غیرقطعی ${res.status} در ${path}`;
            }
            continue;
          }
          const body = await res.json().catch(() => null);
          const list = extractPostList(body);
          for (const p of list) {
            if (
              doesRemotePostMatch(p, {
                postId: candidatePostId || undefined,
                idempotencyKey,
                automationJobId: lookupHints?.automationJobId,
                slug: lookupHints?.slug,
                title: lookupHints?.title,
              })
            ) {
              return {
                exists: true,
                verificationStatus: "verified",
                endpointUsed: `GET ${path}`,
                post: {
                  _id: String(p._id || p.id),
                  slug: p.slug ? String(p.slug) : lookupHints?.slug,
                  status: String(p.status || "pending"),
                  title: p.title ? String(p.title) : lookupHints?.title,
                },
              };
            }
          }
        }
      }
    } catch (err: any) {
      sawInconclusive = true;
      lastErr = redactSensitiveString(String(err?.message || "خطای ارتباط با دنتالفای"));
    }
  }

  return {
    exists: false,
    verificationStatus: sawInconclusive ? "submission_pending_verification" : "submission_verification_failed",
    endpointUsed: lastEndpointUsed,
    error: lastErr,
  };
}

/**
 * Submits an article to Dentalfy using ONLY the configured active auth mode:
 * - author_session -> POST /api/posts/create with encrypted Author Session + auto-reauth once on 401
 * - automation_token -> POST /api/automation/posts with dfy_live_... token (never auto-publishes)
 * Never silently falls back between modes!
 */
export async function submitArticleToDentalfy(
  env: WorkerEnv,
  payload: DentalfySubmitPostPayload,
  options?: { requireNonEmptyContent?: boolean }
): Promise<{
  post: { _id: string; slug?: string; status: string; title: string; author?: unknown };
  idempotentReplay?: boolean;
  asyncAccepted?: boolean;
  authModeUsed: AuthorAuthMode;
  endpointUsed: string;
  finalUrl?: string;
  httpStatus: number;
}> {
  // Canonical pre-submission content normalization & validation (rejects missing .value BEFORE hitting Dentalfy API)
  const contentCheck = normalizeAndValidateDentalfyContent(payload.content, {
    allowEmpty: !options?.requireNonEmptyContent,
  });
  if (!contentCheck.ok) {
    const err = new DentalfyContentValidationError(contentCheck.errors);
    throw new DentalfyClientError(err.message, 400, "validation", {
      validationCode: "SUBMISSION_VALIDATION_FAILED",
      validationErrors: contentCheck.errors,
    });
  }
  const normalizedPayload: DentalfySubmitPostPayload = {
    ...payload,
    content: contentCheck.blocks,
  };

  const authMode = await resolveActiveDentalfyAuthMode(env);

  if (authMode === "author_session") {
    const authorCreateEndpoint = "POST /api/posts/create";
    let activeAuth: Awaited<ReturnType<typeof ensureActiveAuthorSession>>;
    try {
      activeAuth = await ensureActiveAuthorSession(env, false);
    } catch (err: any) {
      const msg = err instanceof AuthorAuthError ? err.message : String(err?.message || "احراز هویت حساب نویسنده ناموفق بود");
      const status = err instanceof AuthorAuthError ? err.status : 401;
      const code =
        err instanceof AuthorAuthError && err.code === "rate_limited"
          ? "rate_limited"
          : err instanceof AuthorAuthError && err.code === "unavailable"
          ? "unavailable"
          : err instanceof AuthorAuthError && err.code === "forbidden"
          ? "forbidden"
          : "unauthorized";
      throw new DentalfyClientError(msg, status, code, {
        endpoint: authorCreateEndpoint,
        authMode: "author_session",
      });
    }

    const desiredStatus: "draft" | "pending" | "published" =
      normalizedPayload.status === "published" &&
      normalizedPayload.allowDirectPublish &&
      activeAuth.connection.canPublishDirectly
        ? "published"
        : normalizedPayload.status === "draft"
        ? "draft"
        : "pending";

    const sendAuthorCreate = async (token: string, cookieHeader?: string) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": normalizedPayload.idempotencyKey,
      };
      if (cookieHeader) headers.Cookie = cookieHeader;

      return dentalfyFetchWithMeta(
        env,
        "/api/posts/create",
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: normalizedPayload.title,
            slug: normalizedPayload.slug,
            summary: normalizedPayload.summary,
            category: normalizedPayload.category,
            tags: normalizedPayload.tags,
            content: normalizedPayload.content,
            references: normalizedPayload.references,
            coverImage: normalizedPayload.coverImage || "",
            coverImageAlt: normalizedPayload.coverImageAlt || normalizedPayload.title,
            seoTitle: normalizedPayload.seoTitle,
            seoDescription: normalizedPayload.seoDescription,
            seoKeywords: normalizedPayload.seoKeywords,
            status: desiredStatus,
            automationSource: normalizedPayload.automationSource,
            automationJobId: normalizedPayload.automationJobId,
            idempotencyKey: normalizedPayload.idempotencyKey,
          }),
        },
        25000
      );
    };

    try {
      let { response: res, finalUrl } = await sendAuthorCreate(activeAuth.session.token, activeAuth.session.cookieHeader);

      // If session expired/revoked on Dentalfy (401), attempt ONE controlled re-login via stored encrypted credentials
      if (res.status === 401) {
        await recordActivityLog(env.DB, {
          severity: "WARNING",
          category: "auth",
          action: "author_session_expired_during_submit",
          description: "نشست نویسنده هنگام ارسال مقاله منقضی شده بود؛ تلاش مجدد خودکار برای ورود انجام می‌شود.",
          status: "warning",
          jobId: normalizedPayload.automationJobId,
          errorCode: "SESSION_EXPIRED",
        }).catch(() => {});

        try {
          activeAuth = await ensureActiveAuthorSession(env, true);
          const retried = await sendAuthorCreate(activeAuth.session.token, activeAuth.session.cookieHeader);
          res = retried.response;
          finalUrl = retried.finalUrl;
        } catch (reauthErr: any) {
          const msg = reauthErr instanceof Error ? reauthErr.message : "تمدید نشست نویسنده ناموفق بود";
          throw new DentalfyClientError(msg, 401, "unauthorized", {
            endpoint: authorCreateEndpoint,
            authMode: "author_session",
          });
        }
      }

      const text = await res.text();
      if (!res.ok) {
        if (res.status === 401) {
          await env.DB
            .prepare(
              "UPDATE author_connections SET connection_status = 'expired', last_error_code = 'SESSION_EXPIRED', last_error_message = ? WHERE id = 'default'"
            )
            .bind("نشست حساب نویسنده منقضی شده و امکان ارسال خودکار وجود ندارد.")
            .run()
            .catch(() => {});
        }
        throw classifyDentalfyHttpError(res.status, text, {
          endpoint: authorCreateEndpoint,
          authMode: "author_session",
        });
      }

      let parsed: any;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        throw new DentalfyClientError("پاسخ نامعتبر (غیرJSON) از سرور دنتالفای هنگام ثبت مقاله", 502, "unavailable", {
          endpoint: authorCreateEndpoint,
          authMode: "author_session",
          responseDetails: redactSensitiveString(text).slice(0, 400),
        });
      }

      if (!parsed || typeof parsed !== "object" || parsed.success === false || parsed.ok === false) {
        const errMsg = redactSensitiveString(
          String(parsed?.error || parsed?.message || "سرور دنتالفای درخواست ثبت مقاله را رد کرد.")
        );
        throw new DentalfyClientError(errMsg, res.status >= 400 ? res.status : 502, "unavailable", {
          endpoint: authorCreateEndpoint,
          authMode: "author_session",
          responseDetails: redactSensitiveString(text).slice(0, 400),
        });
      }

      const parsedPostCandidate = parseSingleDentalfyPost(parsed);
      const isAsyncAck =
        res.status === 202 ||
        parsed.accepted === true ||
        parsed.queued === true ||
        (parsed.status === "queued" && !parsedPostCandidate) ||
        (Boolean(parsed.jobId) && !parsedPostCandidate);

      if (isAsyncAck) {
        const asyncPostId = parsedPostCandidate?._id || String(parsed?.postId || parsed?.id || "");
        return {
          post: {
            _id: asyncPostId,
            slug: parsedPostCandidate?.slug || (parsed?.post?.slug ? String(parsed.post.slug) : normalizedPayload.slug),
            status: parsedPostCandidate?.status || String(parsed?.post?.status || parsed?.status || "queued"),
            title: parsedPostCandidate?.title || String(parsed?.post?.title || normalizedPayload.title),
            author: parsedPostCandidate?.author ?? parsed?.post?.author ?? activeAuth.connection.authorId,
          },
          asyncAccepted: true,
          authModeUsed: "author_session",
          endpointUsed: authorCreateEndpoint,
          finalUrl,
          httpStatus: res.status,
        };
      }

      if (!parsedPostCandidate) {
        throw new DentalfyClientError("سرور دنتالفای شناسه مقاله ایجادشده را بازنگرداند.", 502, "unavailable", {
          endpoint: authorCreateEndpoint,
          authMode: "author_session",
          responseDetails: redactSensitiveString(text).slice(0, 400),
        });
      }

      return {
        post: {
          _id: parsedPostCandidate._id,
          slug: parsedPostCandidate.slug || normalizedPayload.slug,
          status: parsedPostCandidate.status || desiredStatus,
          title: parsedPostCandidate.title || normalizedPayload.title,
          author: parsedPostCandidate.author ?? activeAuth.connection.authorId,
        },
        authModeUsed: "author_session",
        endpointUsed: authorCreateEndpoint,
        finalUrl,
        httpStatus: res.status,
      };
    } catch (err: any) {
      if (err instanceof DentalfyClientError && (err.code === "timeout" || err.code === "unavailable")) {
        const check = await checkDentalfySubmissionStatus(env, normalizedPayload.idempotencyKey, {
          slug: normalizedPayload.slug,
          title: normalizedPayload.title,
          automationJobId: normalizedPayload.automationJobId,
          skipLocalDbLookup: true,
        }).catch(() => ({
          exists: false,
          post: undefined,
        }));
        if (check.exists && check.post) {
          return {
            post: { ...check.post, title: normalizedPayload.title },
            idempotentReplay: true,
            authModeUsed: "author_session",
            endpointUsed: authorCreateEndpoint,
            httpStatus: 200,
          };
        }
      }
      if (err instanceof DentalfyClientError && (!err.endpoint || !err.authMode)) {
        throw new DentalfyClientError(err.message, err.status, err.code, {
          validationCode: err.validationCode,
          validationErrors: err.validationErrors,
          endpoint: err.endpoint || authorCreateEndpoint,
          authMode: err.authMode || "author_session",
          responseDetails: err.responseDetails,
        });
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Explicit Automation Token Mode (POST /api/automation/posts)
  // -------------------------------------------------------------------------
  const automationEndpoint = "POST /api/automation/posts";
  const token = await resolveDentalfyToken(env);
  if (!token) {
    throw new DentalfyClientError("Dentalfy author API token missing", 401, "unauthorized", {
      endpoint: automationEndpoint,
      authMode: "automation_token",
    });
  }

  // Enforce strict pending/draft policy on automation token endpoint
  const safeStatus = normalizedPayload.status === "draft" ? "draft" : "pending";

  try {
    const { response: res, finalUrl } = await dentalfyFetchWithMeta(
      env,
      "/api/automation/posts",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "Idempotency-Key": normalizedPayload.idempotencyKey,
        },
        body: JSON.stringify({
          ...normalizedPayload,
          status: safeStatus,
        }),
      },
      25000
    );

    const text = await res.text();
    if (!res.ok) {
      throw classifyDentalfyHttpError(res.status, text, {
        endpoint: automationEndpoint,
        authMode: "automation_token",
      });
    }

    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      throw new DentalfyClientError("پاسخ نامعتبر (غیرJSON) از endpoint اتوماسیون دنتالفای", 502, "unavailable", {
        endpoint: automationEndpoint,
        authMode: "automation_token",
        responseDetails: redactSensitiveString(text).slice(0, 400),
      });
    }

    if (!parsed || typeof parsed !== "object" || parsed.success === false || parsed.ok === false) {
      const errMsg = redactSensitiveString(
        String(parsed?.error || parsed?.message || "endpoint اتوماسیون دنتالفای ثبت مقاله را رد کرد.")
      );
      throw new DentalfyClientError(errMsg, res.status >= 400 ? res.status : 502, "unavailable", {
        endpoint: automationEndpoint,
        authMode: "automation_token",
        responseDetails: redactSensitiveString(text).slice(0, 400),
      });
    }

    const parsedPostCandidate = parseSingleDentalfyPost(parsed);
    const isAsyncAck =
      res.status === 202 ||
      parsed.accepted === true ||
      parsed.queued === true ||
      (parsed.status === "queued" && !parsedPostCandidate) ||
      (Boolean(parsed.jobId) && !parsedPostCandidate);

    if (isAsyncAck) {
      const asyncPostId = parsedPostCandidate?._id || String(parsed?.postId || parsed?.id || "");
      return {
        post: {
          _id: asyncPostId,
          slug: parsedPostCandidate?.slug || (parsed?.post?.slug ? String(parsed.post.slug) : normalizedPayload.slug),
          status: parsedPostCandidate?.status || String(parsed?.post?.status || parsed?.status || "queued"),
          title: parsedPostCandidate?.title || String(parsed?.post?.title || normalizedPayload.title),
        },
        asyncAccepted: true,
        authModeUsed: "automation_token",
        endpointUsed: automationEndpoint,
        finalUrl,
        httpStatus: res.status,
      };
    }

    if (!parsedPostCandidate) {
      throw new DentalfyClientError("پاسخ دنتالفای فاقد شناسه واقعی مقاله ذخیره‌شده است.", 502, "unavailable", {
        endpoint: automationEndpoint,
        authMode: "automation_token",
        responseDetails: redactSensitiveString(text).slice(0, 400),
      });
    }

    return {
      post: {
        _id: parsedPostCandidate._id,
        slug: parsedPostCandidate.slug || normalizedPayload.slug,
        status: parsedPostCandidate.status || safeStatus,
        title: parsedPostCandidate.title || normalizedPayload.title,
        author: parsedPostCandidate.author,
      },
      idempotentReplay: Boolean(parsed.idempotentReplay),
      authModeUsed: "automation_token",
      endpointUsed: automationEndpoint,
      finalUrl,
      httpStatus: res.status,
    };
  } catch (err: any) {
    if (err instanceof DentalfyClientError && (err.code === "timeout" || err.code === "unavailable")) {
      const check = await checkDentalfySubmissionStatus(env, normalizedPayload.idempotencyKey, {
        slug: normalizedPayload.slug,
        title: normalizedPayload.title,
        automationJobId: normalizedPayload.automationJobId,
        skipLocalDbLookup: true,
      }).catch(() => ({
        exists: false,
        post: undefined,
      }));
      if (check.exists && check.post) {
        return {
          post: { ...check.post, title: normalizedPayload.title },
          idempotentReplay: true,
          authModeUsed: "automation_token",
          endpointUsed: automationEndpoint,
          httpStatus: 200,
        };
      }
    }
    if (err instanceof DentalfyClientError && (!err.endpoint || !err.authMode)) {
      throw new DentalfyClientError(err.message, err.status, err.code, {
        validationCode: err.validationCode,
        validationErrors: err.validationErrors,
        endpoint: err.endpoint || automationEndpoint,
        authMode: err.authMode || "automation_token",
        responseDetails: err.responseDetails,
      });
    }
    throw err;
  }
}

export async function updateDentalfyPostCoverImage(
  env: WorkerEnv,
  input: {
    postId: string;
    coverImage: string;
    coverImageAlt?: string;
    content?: DentalfyBlock[];
    slug?: string;
    title?: string;
    remoteStatus?: string;
    articlePayload?: Record<string, any> | null;
  }
): Promise<{
  updated: true;
  postId: string;
  endpointUsed: string;
  finalUrl?: string;
  httpStatus: number;
}> {
  const postId = String(input.postId || "").trim();
  if (!postId) {
    throw new DentalfyClientError("شناسه مقاله دنتالفای برای ثبت تصویر شاخص مشخص نیست.", 400, "validation");
  }

  const baseUrl = await resolveDentalfyBaseUrl(env);
  const urlCheck = validateUploadedDentalfyMediaUrl(input.coverImage, baseUrl);
  if (!urlCheck.ok) {
    throw new DentalfyClientError(urlCheck.error, 400, "validation");
  }

  const coverImage = urlCheck.resolvedUrl;
  const coverImageAlt = String(input.coverImageAlt || input.title || input.articlePayload?.title || "تصویر شاخص مقاله").trim();
  const normalizedUpdatedContent = Array.isArray(input.content) && input.content.length > 0 ? input.content : undefined;
  const patchPayload: Record<string, any> = {
    coverImage,
    coverImageAlt,
    ...(normalizedUpdatedContent ? { content: normalizedUpdatedContent } : {}),
  };

  const payloadObj = input.articlePayload && typeof input.articlePayload === "object" ? input.articlePayload : null;
  const putPayload: Record<string, any> = {
    ...(payloadObj?.title || input.title ? { title: String(payloadObj?.title || input.title) } : {}),
    ...(payloadObj?.slug || input.slug ? { slug: String(payloadObj?.slug || input.slug) } : {}),
    ...(payloadObj?.summary ? { summary: payloadObj.summary } : {}),
    ...(payloadObj?.category ? { category: payloadObj.category } : {}),
    ...(Array.isArray(payloadObj?.tags) ? { tags: payloadObj.tags } : {}),
    ...(normalizedUpdatedContent
      ? { content: normalizedUpdatedContent }
      : Array.isArray(payloadObj?.content)
      ? { content: payloadObj.content }
      : {}),
    ...(Array.isArray(payloadObj?.references) ? { references: payloadObj.references } : {}),
    ...(payloadObj?.seoTitle ? { seoTitle: payloadObj.seoTitle } : {}),
    ...(payloadObj?.seoDescription ? { seoDescription: payloadObj.seoDescription } : {}),
    ...(Array.isArray(payloadObj?.seoKeywords) ? { seoKeywords: payloadObj.seoKeywords } : {}),
    ...(input.remoteStatus ? { status: input.remoteStatus } : payloadObj?.status ? { status: payloadObj.status } : {}),
    coverImage,
    coverImageAlt,
  };

  const authMode = await resolveActiveDentalfyAuthMode(env);
  const encodedId = encodeURIComponent(postId);

  if (authMode === "author_session") {
    let activeAuth: Awaited<ReturnType<typeof ensureActiveAuthorSession>>;
    try {
      activeAuth = await ensureActiveAuthorSession(env, false);
    } catch (err: any) {
      const msg = err instanceof AuthorAuthError ? err.message : String(err?.message || "احراز هویت حساب نویسنده ناموفق بود");
      const status = err instanceof AuthorAuthError ? err.status : 401;
      const code =
        err instanceof AuthorAuthError && err.code === "rate_limited"
          ? "rate_limited"
          : err instanceof AuthorAuthError && err.code === "unavailable"
          ? "unavailable"
          : err instanceof AuthorAuthError && err.code === "forbidden"
          ? "forbidden"
          : "unauthorized";
      throw new DentalfyClientError(msg, status, code, {
        endpoint: `PATCH /api/posts/${postId}`,
        authMode: "author_session",
      });
    }

    const candidates: Array<{ method: "PATCH" | "PUT"; path: string; body: Record<string, any> }> = [
      { method: "PATCH", path: `/api/posts/${encodedId}`, body: patchPayload },
      { method: "PUT", path: `/api/posts/${encodedId}`, body: putPayload },
      { method: "PATCH", path: `/api/posts/update`, body: { _id: postId, id: postId, postId, ...patchPayload } },
      { method: "PUT", path: `/api/posts/update`, body: { _id: postId, id: postId, postId, ...putPayload } },
    ];

    let lastNotFoundErr: DentalfyClientError | null = null;
    for (const cand of candidates) {
      const endpointLabel = `${cand.method} ${cand.path}`;
      const sendReq = async (token: string, cookieHeader?: string) => {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        };
        if (cookieHeader) headers.Cookie = cookieHeader;
        return dentalfyFetchWithMeta(
          env,
          cand.path,
          {
            method: cand.method,
            headers,
            body: JSON.stringify(cand.body),
          },
          20_000
        );
      };

      let { response: res, finalUrl } = await sendReq(activeAuth.session.token, activeAuth.session.cookieHeader);
      if (res.status === 401) {
        try {
          activeAuth = await ensureActiveAuthorSession(env, true);
          const retried = await sendReq(activeAuth.session.token, activeAuth.session.cookieHeader);
          res = retried.response;
          finalUrl = retried.finalUrl;
        } catch (reauthErr: any) {
          throw new DentalfyClientError(
            reauthErr instanceof Error ? reauthErr.message : "تمدید نشست نویسنده هنگام ویرایش مقاله ناموفق بود",
            401,
            "unauthorized",
            { endpoint: endpointLabel, authMode: "author_session" }
          );
        }
      }

      if (res.status === 404 || res.status === 405) {
        const txt = await res.text().catch(() => "");
        lastNotFoundErr = classifyDentalfyHttpError(res.status, txt, {
          endpoint: endpointLabel,
          authMode: "author_session",
        });
        continue;
      }

      const text = await res.text().catch(() => "");
      if (!res.ok) {
        throw classifyDentalfyHttpError(res.status, text, {
          endpoint: endpointLabel,
          authMode: "author_session",
        });
      }

      if (text.trim()) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && (parsed.success === false || parsed.ok === false)) {
            throw new DentalfyClientError(
              redactSensitiveString(String(parsed.error || parsed.message || "سرور دنتالفای ویرایش تصویر مقاله را رد کرد.")),
              400,
              "validation",
              { endpoint: endpointLabel, authMode: "author_session", responseDetails: redactSensitiveString(text).slice(0, 400) }
            );
          }
        } catch (parseErr: any) {
          if (parseErr instanceof DentalfyClientError) throw parseErr;
        }
      }

      return {
        updated: true,
        postId,
        endpointUsed: endpointLabel,
        finalUrl,
        httpStatus: res.status,
      };
    }

    throw (
      lastNotFoundErr ||
      new DentalfyClientError(
        "سرور دنتالفای مسیر ویرایش مقاله برای اتصال تصویر شاخص را ندارد (404/405).",
        404,
        "unavailable",
        { endpoint: `PATCH /api/posts/${postId}`, authMode: "author_session" }
      )
    );
  }

  // Automation token mode
  const token = await resolveDentalfyToken(env);
  if (!token) {
    throw new DentalfyClientError("Dentalfy author API token missing", 401, "unauthorized", {
      endpoint: `PATCH /api/automation/posts/${postId}`,
      authMode: "automation_token",
    });
  }

  const autoCandidates: Array<{ method: "PATCH" | "PUT"; path: string; body: Record<string, any> }> = [
    { method: "PATCH", path: `/api/automation/posts/${encodedId}`, body: patchPayload },
    { method: "PUT", path: `/api/automation/posts/${encodedId}`, body: putPayload },
    { method: "PATCH", path: "/api/automation/posts", body: { _id: postId, id: postId, postId, ...patchPayload } },
  ];

  let lastAutoErr: DentalfyClientError | null = null;
  for (const cand of autoCandidates) {
    const endpointLabel = `${cand.method} ${cand.path}`;
    const { response: res, finalUrl } = await dentalfyFetchWithMeta(
      env,
      cand.path,
      {
        method: cand.method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(cand.body),
      },
      20_000
    );
    if (res.status === 404 || res.status === 405) {
      const txt = await res.text().catch(() => "");
      lastAutoErr = classifyDentalfyHttpError(res.status, txt, {
        endpoint: endpointLabel,
        authMode: "automation_token",
      });
      continue;
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      throw classifyDentalfyHttpError(res.status, text, {
        endpoint: endpointLabel,
        authMode: "automation_token",
      });
    }
    return {
      updated: true,
      postId,
      endpointUsed: endpointLabel,
      finalUrl,
      httpStatus: res.status,
    };
  }

  throw (
    lastAutoErr ||
    new DentalfyClientError(
      "endpoint اتوماسیون دنتالفای مسیر ویرایش تصویر مقاله را ندارد (404/405).",
      404,
      "unavailable",
      { endpoint: `PATCH /api/automation/posts/${postId}`, authMode: "automation_token" }
    )
  );
}

