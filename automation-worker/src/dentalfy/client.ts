import {
  AuthorAuthError,
  decryptStoredAuthorSession,
  ensureActiveAuthorSession,
  getAuthorConnectionRow,
  toPublicAuthorConnection,
} from "./authorAuth.ts";
import { DentalfyContentValidationError, normalizeAndValidateDentalfyContent } from "./content.ts";
import { recordActivityLog } from "../logging/logger.ts";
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
    extra?: { validationCode?: string; validationErrors?: unknown[] }
  ) {
    super(message);
    this.name = "DentalfyClientError";
    this.validationCode = extra?.validationCode;
    this.validationErrors = extra?.validationErrors;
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

async function resolveBaseUrl(env: WorkerEnv): Promise<string> {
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

async function dentalfyFetch(
  env: WorkerEnv,
  path: string,
  init: RequestInit = {},
  timeoutMs = 20000
): Promise<Response> {
  if (env.LOCAL_DENTALFY_FETCH) {
    return env.LOCAL_DENTALFY_FETCH(path, init);
  }
  const baseUrl = await resolveBaseUrl(env);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    return await fetch(`${baseUrl}${path}`, {
      ...init,
      signal: controller.signal,
    });
  } catch (err: any) {
    const msg = String(err?.message || err || "");
    const isTimeout = msg.toLowerCase().includes("abort") || msg.toLowerCase().includes("timeout");
    throw new DentalfyClientError(
      isTimeout ? "Dentalfy API request timed out" : `Dentalfy network error: ${msg}`,
      isTimeout ? 408 : null,
      isTimeout ? "timeout" : "unavailable"
    );
  } finally {
    clearTimeout(timer);
  }
}

function classifyDentalfyHttpError(status: number, bodyText: string): DentalfyClientError {
  let msg = bodyText;
  try {
    const j = JSON.parse(bodyText);
    if (j?.error) msg = String(j.error);
  } catch {
    // keep raw text
  }
  if (status === 401) return new DentalfyClientError(msg || "احراز هویت دنتالفای نامعتبر یا منقضی است", 401, "unauthorized");
  if (status === 403) return new DentalfyClientError(msg || "عدم دسترسی در حساب دنتالفای", 403, "forbidden");
  if (status === 409) return new DentalfyClientError(msg || "تضاد یا مقاله تکراری در دنتالفای", 409, "conflict");
  if (status === 429) return new DentalfyClientError(msg || "محدودیت نرخ درخواست در دنتالفای", 429, "rate_limited");
  if (status === 400) return new DentalfyClientError(msg || "خطای اعتبارسنجی ورودی دنتالفای", 400, "validation");
  return new DentalfyClientError(msg || `HTTP ${status}`, status, "unavailable");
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
    throw classifyDentalfyHttpError(fallback.status, await fallback.text());
  }
  const posts = (await fallback.json()) as Array<Record<string, any>>;
  if (!Array.isArray(posts)) return [];

  const combined = new Map<string, DentalfyContentIndexItem>();
  for (const item of mapRawPostsToIndex(posts)) {
    combined.set(item._id, item);
  }

  // When authenticated as author/editor/admin, also fetch pending & draft posts to prevent duplicates
  if (authorHeaders.Authorization) {
    for (const st of ["pending", "draft"]) {
      const extraRes = await dentalfyFetch(env, `/api/posts?status=${st}`, {
        method: "GET",
        headers: authorHeaders,
      }).catch(() => null);
      if (extraRes?.ok) {
        const arr = (await extraRes.json().catch(() => [])) as Array<Record<string, any>>;
        if (Array.isArray(arr)) {
          for (const item of mapRawPostsToIndex(arr)) {
            if (!combined.has(item._id)) combined.set(item._id, item);
          }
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

export async function fetchDentalfyMediaLibrary(
  env: WorkerEnv
): Promise<Array<{ _id: string; title: string; url: string }>> {
  const authMode = await resolveActiveDentalfyAuthMode(env);
  if (authMode === "author_session") {
    const authorHeaders = await getAuthorHeadersIfAvailable(env);
    if (!authorHeaders.Authorization) return [];
    const res = await dentalfyFetch(env, "/api/media/list", {
      method: "GET",
      headers: authorHeaders,
    }).catch(() => null);
    if (!res?.ok) return [];
    const list = (await res.json().catch(() => [])) as Array<{ _id?: string; title?: string; url?: string; filename?: string }>;
    if (!Array.isArray(list)) return [];
    return list
      .filter((m) => m?.url)
      .map((m, i) => ({
        _id: String(m._id || `media-${i}`),
        title: String(m.title || m.filename || "media"),
        url: String(m.url),
      }));
  }

  const token = await resolveDentalfyToken(env);
  if (!token) return [];
  const res = await dentalfyFetch(env, "/api/automation/media", {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  if (!res?.ok) return [];
  const data = (await res.json().catch(() => ({}))) as { assets?: Array<{ _id: string; title: string; url: string }> };
  return data.assets || [];
}

function normalizeMatchKey(val: unknown): string {
  return String(val || "")
    .trim()
    .toLowerCase()
    .replace(/[\u200c\s]+/g, " ");
}

export async function checkDentalfySubmissionStatus(
  env: WorkerEnv,
  idempotencyKey: string,
  lookupHints?: { slug?: string; title?: string; automationJobId?: string }
): Promise<{ exists: boolean; post?: { _id: string; slug?: string; status: string } }> {
  const authMode = await resolveActiveDentalfyAuthMode(env);
  if (authMode === "automation_token") {
    const token = await resolveDentalfyToken(env);
    if (!token) return { exists: false };
    const res = await dentalfyFetch(
      env,
      `/api/automation/posts/status?idempotencyKey=${encodeURIComponent(idempotencyKey)}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (!res.ok) return { exists: false };
    return (await res.json()) as { exists: boolean; post?: { _id: string; slug?: string; status: string } };
  }

  // 1. Check local article_jobs idempotency record first
  try {
    const row = await env.DB
      .prepare(
        "SELECT dentalfy_post_id, slug, requested_submission_status FROM article_jobs WHERE idempotency_key = ? AND dentalfy_post_id IS NOT NULL LIMIT 1"
      )
      .bind(idempotencyKey)
      .first<{ dentalfy_post_id: string; slug: string | null; requested_submission_status: string }>();
    if (row?.dentalfy_post_id) {
      return {
        exists: true,
        post: {
          _id: row.dentalfy_post_id,
          slug: row.slug || undefined,
          status: row.requested_submission_status || "pending",
        },
      };
    }
  } catch {
    // ignore
  }

  // 2. If local record isn't written yet (e.g. isolate crash right after HTTP POST), query remote Dentalfy posts with author session
  if (lookupHints?.slug || lookupHints?.title || lookupHints?.automationJobId) {
    try {
      const authorHeaders = await getAuthorHeadersIfAvailable(env);
      if (authorHeaders.Authorization) {
        const targetSlug = normalizeMatchKey(lookupHints.slug);
        const targetTitle = normalizeMatchKey(lookupHints.title);
        for (const path of ["/api/posts?status=pending", "/api/posts?status=draft", "/api/posts"]) {
          const res = await dentalfyFetch(env, path, { method: "GET", headers: authorHeaders }, 10_000).catch(() => null);
          if (!res?.ok) continue;
          const body = await res.json().catch(() => null);
          const list: Array<Record<string, any>> = Array.isArray(body)
            ? body
            : Array.isArray((body as any)?.posts)
            ? (body as any).posts
            : [];
          for (const p of list) {
            const pId = String(p._id || p.id || "");
            if (!pId) continue;
            const slugMatch = targetSlug && normalizeMatchKey(p.slug) === targetSlug;
            const titleMatch = targetTitle && normalizeMatchKey(p.title || p.normalizedTitle) === targetTitle;
            const jobMatch = lookupHints.automationJobId && String(p.automationJobId || "") === lookupHints.automationJobId;
            if (slugMatch || titleMatch || jobMatch) {
              return {
                exists: true,
                post: {
                  _id: pId,
                  slug: p.slug ? String(p.slug) : lookupHints.slug,
                  status: String(p.status || "pending"),
                },
              };
            }
          }
        }
      }
    } catch {
      // non-fatal lookup
    }
  }

  return { exists: false };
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
  authModeUsed: AuthorAuthMode;
  endpointUsed: string;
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
      throw new DentalfyClientError(msg, status, code);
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

      return dentalfyFetch(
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
            seoTitle: normalizedPayload.seoTitle,
            seoDescription: normalizedPayload.seoDescription,
            seoKeywords: normalizedPayload.seoKeywords,
            status: desiredStatus,
          }),
        },
        25000
      );
    };

    try {
      let res = await sendAuthorCreate(activeAuth.session.token, activeAuth.session.cookieHeader);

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
          res = await sendAuthorCreate(activeAuth.session.token, activeAuth.session.cookieHeader);
        } catch (reauthErr: any) {
          const msg = reauthErr instanceof Error ? reauthErr.message : "تمدید نشست نویسنده ناموفق بود";
          throw new DentalfyClientError(msg, 401, "unauthorized");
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
        throw classifyDentalfyHttpError(res.status, text);
      }

      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new DentalfyClientError("پاسخ نامعتبر از سرور دنتالفای هنگام ثبت مقاله", 502, "unavailable");
      }

      if (!parsed?.post || (!parsed.post._id && !parsed.post.id)) {
        throw new DentalfyClientError("سرور دنتالفای شناسه مقاله ایجادشده را بازنگرداند.", 502, "unavailable");
      }

      const postId = String(parsed.post._id || parsed.post.id);
      const actualStatus = String(parsed.post.status || desiredStatus);

      return {
        post: {
          _id: postId,
          slug: parsed.post.slug ? String(parsed.post.slug) : normalizedPayload.slug,
          status: actualStatus,
          title: String(parsed.post.title || normalizedPayload.title),
          author: parsed.post.author ?? activeAuth.connection.authorId,
        },
        authModeUsed: "author_session",
        endpointUsed: "POST /api/posts/create",
      };
    } catch (err: any) {
      if (err instanceof DentalfyClientError && (err.code === "timeout" || err.code === "unavailable")) {
        const check = await checkDentalfySubmissionStatus(env, normalizedPayload.idempotencyKey, {
          slug: normalizedPayload.slug,
          title: normalizedPayload.title,
          automationJobId: normalizedPayload.automationJobId,
        }).catch(() => ({
          exists: false,
          post: undefined,
        }));
        if (check.exists && check.post) {
          return {
            post: { ...check.post, title: normalizedPayload.title },
            idempotentReplay: true,
            authModeUsed: "author_session",
            endpointUsed: "POST /api/posts/create",
          };
        }
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Explicit Automation Token Mode (POST /api/automation/posts)
  // -------------------------------------------------------------------------
  const token = await resolveDentalfyToken(env);
  if (!token) {
    throw new DentalfyClientError("Dentalfy author API token missing", 401, "unauthorized");
  }

  // Enforce strict pending/draft policy on automation token endpoint
  const safeStatus = normalizedPayload.status === "draft" ? "draft" : "pending";

  try {
    const res = await dentalfyFetch(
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
      throw classifyDentalfyHttpError(res.status, text);
    }
    const parsed = JSON.parse(text) as {
      post: { _id: string; slug?: string; status: string; title: string; author?: unknown };
      idempotentReplay?: boolean;
    };
    return {
      ...parsed,
      authModeUsed: "automation_token",
      endpointUsed: "POST /api/automation/posts",
    };
  } catch (err: any) {
    if (err instanceof DentalfyClientError && (err.code === "timeout" || err.code === "unavailable")) {
      const check = await checkDentalfySubmissionStatus(env, normalizedPayload.idempotencyKey, {
        slug: normalizedPayload.slug,
        title: normalizedPayload.title,
        automationJobId: normalizedPayload.automationJobId,
      }).catch(() => ({
        exists: false,
        post: undefined,
      }));
      if (check.exists && check.post) {
        return {
          post: { ...check.post, title: normalizedPayload.title },
          idempotentReplay: true,
          authModeUsed: "automation_token",
          endpointUsed: "POST /api/automation/posts",
        };
      }
    }
    throw err;
  }
}
