import { parseDbUtc } from "../ai/health.ts";
import { recordActivityLog } from "../logging/logger.ts";
import { decryptSecret, encryptSecret, validateHttpsEndpointUrl } from "../security/crypto.ts";
import type {
  AuthorAuthMode,
  AuthorConnectionPublic,
  AuthorConnectionStatus,
  WorkerEnv,
} from "../types.ts";

export interface AuthorConnectionRow {
  id: string;
  email: string;
  dentalfy_base_url: string;
  encrypted_password: string | null;
  password_iv: string | null;
  auth_mode: AuthorAuthMode;
  encrypted_session_json: string | null;
  session_iv: string | null;
  author_id: string | null;
  author_name: string | null;
  author_role: string | null;
  author_permissions_json: string;
  connection_status: AuthorConnectionStatus;
  last_login_at: string | null;
  last_verified_at: string | null;
  session_expires_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  login_attempt_count: number;
  failed_attempt_count: number;
  last_attempt_at: string | null;
  rate_limited_until: string | null;
  updated_at: string;
}

export interface StoredAuthorSession {
  token: string;
  cookieHeader?: string;
}

export class AuthorAuthError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly code:
      | "invalid_credentials"
      | "suspended"
      | "expired"
      | "rate_limited"
      | "unavailable"
      | "not_configured"
      | "forbidden"
  ) {
    super(message);
    this.name = "AuthorAuthError";
  }
}

export function canAuthorPublishDirectly(role: string | null, permissions: string[]): boolean {
  if (role === "admin") return true;
  return permissions.includes("all") || permissions.includes("posts:publish");
}

function decodeDentalfyTokenExpiryIso(token: string): string | null {
  try {
    const [payloadB64] = String(token || "").split(".");
    if (!payloadB64) return null;
    const normalized = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const json = atob(padded);
    const parsed = JSON.parse(json) as { exp?: number };
    if (typeof parsed.exp === "number" && Number.isFinite(parsed.exp)) {
      return new Date(parsed.exp * 1000).toISOString();
    }
    return null;
  } catch {
    return null;
  }
}

function extractCookiePair(setCookieHeader: string | null): string {
  if (!setCookieHeader) return "";
  const firstSegment = setCookieHeader.split(";")[0]?.trim() || "";
  if (firstSegment.includes("=")) return firstSegment;
  return "";
}

export function validateDentalfyBaseUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  return validateHttpsEndpointUrl(rawUrl);
}

export async function getAuthorConnectionRow(env: WorkerEnv): Promise<AuthorConnectionRow> {
  const row = await env.DB
    .prepare("SELECT * FROM author_connections WHERE id = 'default'")
    .first<AuthorConnectionRow>();

  if (row) return row;

  const baseUrl = (env.DENTALFY_BASE_URL || "https://dentalfy.ir").replace(/\/+$/, "");
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO author_connections (id, dentalfy_base_url, auth_mode, connection_status)
       VALUES ('default', ?, 'author_session', 'disconnected')`
    )
    .bind(baseUrl)
    .run();

  return (await env.DB
    .prepare("SELECT * FROM author_connections WHERE id = 'default'")
    .first<AuthorConnectionRow>())!;
}

export function toPublicAuthorConnection(row: AuthorConnectionRow): AuthorConnectionPublic {
  let permissions: string[] = [];
  try {
    const parsed = JSON.parse(row.author_permissions_json || "[]");
    if (Array.isArray(parsed)) permissions = parsed.map(String);
  } catch {
    permissions = [];
  }

  let effectiveStatus: AuthorConnectionStatus = row.connection_status || "disconnected";
  const expiresMs = parseDbUtc(row.session_expires_at);
  if (
    effectiveStatus === "connected" &&
    expiresMs !== null &&
    expiresMs <= Date.now()
  ) {
    effectiveStatus = "expired";
  }

  return {
    email: row.email || "",
    dentalfyBaseUrl: row.dentalfy_base_url || "https://dentalfy.ir",
    authMode: row.auth_mode === "automation_token" ? "automation_token" : "author_session",
    hasStoredPassword: Boolean(row.encrypted_password && row.password_iv),
    connectionStatus: effectiveStatus,
    authorId: row.author_id || null,
    authorName: row.author_name || null,
    authorRole: row.author_role || null,
    authorPermissions: permissions,
    canPublishDirectly: canAuthorPublishDirectly(row.author_role || null, permissions),
    lastLoginAt: row.last_login_at || null,
    lastVerifiedAt: row.last_verified_at || null,
    sessionExpiresAt: row.session_expires_at || null,
    lastErrorCode: row.last_error_code || null,
    lastErrorMessage: row.last_error_message || null,
    loginAttemptCount: Number(row.login_attempt_count || 0),
    failedAttemptCount: Number(row.failed_attempt_count || 0),
    lastAttemptAt: row.last_attempt_at || null,
    rateLimitedUntil: row.rate_limited_until || null,
  };
}

export function isSameDentalfySiteHost(hostA: string, hostB: string): boolean {
  const norm = (h: string) => h.trim().toLowerCase().replace(/^www\./, "");
  return Boolean(norm(hostA) && norm(hostA) === norm(hostB));
}

export async function fetchDentalfyWithSameSiteRedirects(
  urlStr: string,
  init: RequestInit = {},
  timeoutMs = 15000
): Promise<{ response: Response; finalUrl: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    let currentUrl = urlStr;
    let currentInit: RequestInit = { ...init, redirect: "manual", signal: controller.signal };

    for (let hop = 0; hop < 4; hop++) {
      const res = await fetch(currentUrl, currentInit);
      if (![301, 302, 303, 307, 308].includes(res.status)) {
        return { response: res, finalUrl: currentUrl };
      }

      const location = res.headers.get("location");
      if (!location) {
        return { response: res, finalUrl: currentUrl };
      }

      const fromUrl = new URL(currentUrl);
      const nextUrl = new URL(location, currentUrl);

      if (nextUrl.protocol !== "https:" && fromUrl.protocol === "https:") {
        throw new Error(`Unsafe protocol downgrade redirect blocked (${nextUrl.protocol})`);
      }

      if (!isSameDentalfySiteHost(fromUrl.hostname, nextUrl.hostname)) {
        throw new Error(`Cross-domain redirect blocked (${fromUrl.hostname} -> ${nextUrl.hostname})`);
      }

      const method = (currentInit.method || "GET").toUpperCase();
      try {
        await res.body?.cancel();
      } catch {
        // ignore stream cancel errors
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== "GET" && method !== "HEAD")) {
        currentInit = {
          ...currentInit,
          method: "GET",
          body: undefined,
        };
      }
      currentUrl = nextUrl.toString();
    }

    throw new Error("Too many same-site redirects from Dentalfy");
  } finally {
    clearTimeout(timer);
  }
}

async function rawDentalfyRequest(
  env: WorkerEnv,
  baseUrl: string,
  path: string,
  init: RequestInit = {},
  timeoutMs = 15000
): Promise<Response> {
  if (env.LOCAL_DENTALFY_FETCH) {
    return env.LOCAL_DENTALFY_FETCH(path, init);
  }
  const cleanBase = baseUrl.replace(/\/+$/, "");
  try {
    const { response } = await fetchDentalfyWithSameSiteRedirects(`${cleanBase}${path}`, init, timeoutMs);
    return response;
  } catch (err: any) {
    const msg = String(err?.message || err || "");
    const isTimeout = msg.toLowerCase().includes("abort") || msg.toLowerCase().includes("timeout");
    throw new AuthorAuthError(
      isTimeout ? "اتصال به سرور دنتالفای با وقفه زمانی مواجه شد." : `عدم دسترسی به سرور دنتالفای: ${msg}`,
      isTimeout ? 408 : null,
      "unavailable"
    );
  }
}

export async function saveAuthorCredentials(
  env: WorkerEnv,
  input: {
    email: string;
    password?: string;
    dentalfyBaseUrl?: string;
    authMode?: AuthorAuthMode;
  }
): Promise<AuthorConnectionPublic> {
  const existing = await getAuthorConnectionRow(env);
  const email = input.email.trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AuthorAuthError("فرمت ایمیل نویسنده معتبر نیست.", 400, "invalid_credentials");
  }

  const nextBaseUrl = input.dentalfyBaseUrl
    ? (() => {
        const check = validateDentalfyBaseUrl(input.dentalfyBaseUrl);
        if (!check.ok) throw new AuthorAuthError(check.error, 400, "invalid_credentials");
        return check.url;
      })()
    : existing.dentalfy_base_url || "https://dentalfy.ir";

  let encryptedPassword = existing.encrypted_password;
  let passwordIv = existing.password_iv;

  if (typeof input.password === "string" && input.password.length > 0) {
    const masterKey = env.ENCRYPTION_MASTER_KEY || "";
    const enc = await encryptSecret(input.password, masterKey);
    encryptedPassword = enc.ciphertext;
    passwordIv = enc.iv;
  } else if (!encryptedPassword) {
    throw new AuthorAuthError("رمز عبور حساب نویسنده الزامی است.", 400, "not_configured");
  }

  const emailChanged = email !== (existing.email || "").toLowerCase();
  const authMode: AuthorAuthMode =
    input.authMode === "automation_token" ? "automation_token" : "author_session";

  await env.DB
    .prepare(
      `UPDATE author_connections SET
         email = ?,
         dentalfy_base_url = ?,
         encrypted_password = ?,
         password_iv = ?,
         auth_mode = ?,
         encrypted_session_json = CASE WHEN ? THEN NULL ELSE encrypted_session_json END,
         session_iv = CASE WHEN ? THEN NULL ELSE session_iv END,
         connection_status = CASE WHEN ? THEN 'disconnected' ELSE connection_status END,
         last_error_code = NULL,
         last_error_message = NULL,
         failed_attempt_count = 0,
         rate_limited_until = NULL,
         updated_at = datetime('now')
       WHERE id = 'default'`
    )
    .bind(
      email,
      nextBaseUrl,
      encryptedPassword,
      passwordIv,
      authMode,
      emailChanged || Boolean(input.password) ? 1 : 0,
      emailChanged || Boolean(input.password) ? 1 : 0,
      emailChanged || Boolean(input.password) ? 1 : 0
    )
    .run();

  // Keep automation_settings baseUrl aligned when explicitly changed
  if (input.dentalfyBaseUrl) {
    await env.DB
      .prepare("UPDATE automation_settings SET dentalfy_base_url = ?, updated_at = datetime('now') WHERE id = 'default'")
      .bind(nextBaseUrl)
      .run();
  }

  await recordActivityLog(env.DB, {
    severity: "INFO",
    category: "auth",
    action: "author_credentials_saved",
    description: `اطلاعات اتصال حساب نویسنده (${email}) با رمزنگاری AES-256-GCM ذخیره شد.`,
    status: "success",
    details: { email, dentalfyBaseUrl: nextBaseUrl, authMode },
  });

  return toPublicAuthorConnection(await getAuthorConnectionRow(env));
}

export async function loginAuthorWithDentalfy(
  env: WorkerEnv,
  opts?: {
    overridePassword?: string;
    overrideEmail?: string;
    isReconnect?: boolean;
  }
): Promise<{ connection: AuthorConnectionPublic; session: StoredAuthorSession }> {
  const row = await getAuthorConnectionRow(env);
  const now = new Date();

  const rateLimitedMs = parseDbUtc(row.rate_limited_until);
  if (rateLimitedMs !== null && rateLimitedMs > now.getTime()) {
    const waitSec = Math.ceil((rateLimitedMs - now.getTime()) / 1000);
    throw new AuthorAuthError(
      `محدودیت نرخ ورود فعال است. لطفاً ${waitSec} ثانیه دیگر تلاش کنید.`,
      429,
      "rate_limited"
    );
  }

  const email = (opts?.overrideEmail || row.email || "").trim().toLowerCase();
  let password = opts?.overridePassword || "";
  if (!password) {
    if (!row.encrypted_password || !row.password_iv) {
      throw new AuthorAuthError("اطلاعات ورود نویسنده ذخیره نشده است.", 400, "not_configured");
    }
    try {
      password = await decryptSecret(row.encrypted_password, row.password_iv, env.ENCRYPTION_MASTER_KEY || "");
    } catch {
      throw new AuthorAuthError("خطا در رمزگشایی رمز عبور ذخیره‌شده نویسنده.", 500, "not_configured");
    }
  }

  if (!email || !password) {
    throw new AuthorAuthError("ایمیل و رمز عبور نویسنده کامل نیست.", 400, "not_configured");
  }

  const baseUrl = (row.dentalfy_base_url || env.DENTALFY_BASE_URL || "https://dentalfy.ir").replace(/\/+$/, "");

  await env.DB
    .prepare(
      `UPDATE author_connections
       SET login_attempt_count = login_attempt_count + 1, last_attempt_at = ?, updated_at = datetime('now')
       WHERE id = 'default'`
    )
    .bind(now.toISOString())
    .run();

  let res: Response;
  try {
    res = await rawDentalfyRequest(
      env,
      baseUrl,
      "/api/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      },
      15000
    );
  } catch (err: any) {
    const msg = err instanceof AuthorAuthError ? err.message : String(err?.message || "Dentalfy unavailable");
    await env.DB
      .prepare(
        `UPDATE author_connections
         SET connection_status = 'unavailable', last_error_code = 'API_UNAVAILABLE',
             last_error_message = ?, failed_attempt_count = failed_attempt_count + 1, updated_at = datetime('now')
         WHERE id = 'default'`
      )
      .bind(msg)
      .run();

    await recordActivityLog(env.DB, {
      severity: "ERROR",
      category: "auth",
      action: opts?.isReconnect ? "author_reconnect_failed" : "author_login_failed",
      description: `عدم امکان اتصال به درگاه ورود دنتالفای: ${msg}`,
      status: "failed",
      errorCode: "API_UNAVAILABLE",
      details: { email, baseUrl },
    });
    throw err;
  }

  const rawText = await res.text();
  let parsed: any = {};
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    parsed = {};
  }

  if (!res.ok || !parsed?.token || !parsed?.user) {
    const nextFailCount = Number(row.failed_attempt_count || 0) + 1;
    const isRateLimited = res.status === 429;
    const isSuspended = res.status === 403;
    const backoffSeconds = isRateLimited ? 300 : nextFailCount >= 3 ? Math.min(300, 30 * (nextFailCount - 2)) : 0;
    const rateLimitedUntil = backoffSeconds > 0 ? new Date(now.getTime() + backoffSeconds * 1000).toISOString() : null;
    const errCode = isRateLimited
      ? "AUTH_RATE_LIMITED"
      : isSuspended
      ? "AUTHOR_SUSPENDED"
      : res.status === 401
      ? "INVALID_CREDENTIALS"
      : `HTTP_${res.status}`;
    const errMsg = String(parsed?.error || `ورود نویسنده ناموفق بود (HTTP ${res.status})`);
    const nextStatus: AuthorConnectionStatus = res.status >= 500 ? "unavailable" : "failed";

    await env.DB
      .prepare(
        `UPDATE author_connections
         SET connection_status = ?, last_error_code = ?, last_error_message = ?,
             failed_attempt_count = ?, rate_limited_until = ?, updated_at = datetime('now')
         WHERE id = 'default'`
      )
      .bind(nextStatus, errCode, errMsg, nextFailCount, rateLimitedUntil)
      .run();

    await recordActivityLog(env.DB, {
      severity: isRateLimited || res.status >= 500 ? "CRITICAL" : "ERROR",
      category: "auth",
      action: opts?.isReconnect ? "author_reconnect_failed" : "author_login_failed",
      description: errMsg,
      status: "failed",
      errorCode: errCode,
      details: { email, httpStatus: res.status, failedAttemptCount: nextFailCount },
    });

    throw new AuthorAuthError(
      errMsg,
      res.status,
      isRateLimited ? "rate_limited" : isSuspended ? "suspended" : res.status >= 500 ? "unavailable" : "invalid_credentials"
    );
  }

  const user = parsed.user;
  const role = String(user.role || "author");
  const permissions = Array.isArray(user.permissions) ? user.permissions.map(String) : [];

  if (!["admin", "editor", "author"].includes(role) && !permissions.includes("posts:create")) {
    const errMsg = `حساب ${email} دارای نقش «${role}» است و مجوز ثبت مقاله (author/editor/admin یا posts:create) ندارد.`;
    await env.DB
      .prepare(
        `UPDATE author_connections
         SET connection_status = 'failed', last_error_code = 'AUTHOR_PERMISSION_DENIED',
             last_error_message = ?, updated_at = datetime('now')
         WHERE id = 'default'`
      )
      .bind(errMsg)
      .run();

    await recordActivityLog(env.DB, {
      severity: "ERROR",
      category: "auth",
      action: "author_permission_denied",
      description: errMsg,
      status: "failed",
      errorCode: "AUTHOR_PERMISSION_DENIED",
      details: { email, role, permissions },
    });
    throw new AuthorAuthError(errMsg, 403, "forbidden");
  }

  const cookiePair = extractCookiePair(res.headers.get("set-cookie"));
  const sessionObj: StoredAuthorSession = {
    token: String(parsed.token),
    ...(cookiePair ? { cookieHeader: cookiePair } : {}),
  };

  const encSession = await encryptSecret(JSON.stringify(sessionObj), env.ENCRYPTION_MASTER_KEY || "");
  const expiresAt = decodeDentalfyTokenExpiryIso(sessionObj.token) || new Date(now.getTime() + 7 * 86400_000).toISOString();

  await env.DB
    .prepare(
      `UPDATE author_connections
       SET encrypted_session_json = ?,
           session_iv = ?,
           author_id = ?,
           author_name = ?,
           author_role = ?,
           author_permissions_json = ?,
           connection_status = 'connected',
           last_login_at = ?,
           last_verified_at = ?,
           session_expires_at = ?,
           last_error_code = NULL,
           last_error_message = NULL,
           failed_attempt_count = 0,
           rate_limited_until = NULL,
           updated_at = datetime('now')
       WHERE id = 'default'`
    )
    .bind(
      encSession.ciphertext,
      encSession.iv,
      String(user.id || user._id || ""),
      String(user.name || email),
      role,
      JSON.stringify(permissions),
      now.toISOString(),
      now.toISOString(),
      expiresAt
    )
    .run();

  await recordActivityLog(env.DB, {
    severity: "SUCCESS",
    category: "auth",
    action: opts?.isReconnect ? "author_session_reconnected" : "author_login_success",
    description: `احراز هویت حساب نویسنده «${user.name || email}» (${role}) در دنتالفای با موفقیت انجام شد.`,
    status: "success",
    details: {
      authorId: String(user.id || user._id || ""),
      authorName: String(user.name || email),
      authorRole: role,
      sessionExpiresAt: expiresAt,
      canPublishDirectly: canAuthorPublishDirectly(role, permissions),
    },
  });

  return {
    connection: toPublicAuthorConnection(await getAuthorConnectionRow(env)),
    session: sessionObj,
  };
}

export async function decryptStoredAuthorSession(
  env: WorkerEnv,
  row: AuthorConnectionRow
): Promise<StoredAuthorSession | null> {
  if (!row.encrypted_session_json || !row.session_iv) return null;
  try {
    const json = await decryptSecret(row.encrypted_session_json, row.session_iv, env.ENCRYPTION_MASTER_KEY || "");
    const parsed = JSON.parse(json) as StoredAuthorSession;
    if (!parsed?.token) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function verifyStoredAuthorSession(
  env: WorkerEnv
): Promise<{ valid: boolean; connection: AuthorConnectionPublic; session?: StoredAuthorSession }> {
  const row = await getAuthorConnectionRow(env);
  const storedSession = await decryptStoredAuthorSession(env, row);
  if (!storedSession) {
    return { valid: false, connection: toPublicAuthorConnection(row) };
  }

  const baseUrl = (row.dentalfy_base_url || env.DENTALFY_BASE_URL || "https://dentalfy.ir").replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${storedSession.token}`,
  };
  if (storedSession.cookieHeader) {
    headers.Cookie = storedSession.cookieHeader;
  }

  try {
    const res = await rawDentalfyRequest(env, baseUrl, "/api/auth/me", { method: "GET", headers }, 12000);
    if (res.status === 401 || res.status === 403) {
      await env.DB
        .prepare(
          `UPDATE author_connections
           SET connection_status = 'expired', last_error_code = 'SESSION_EXPIRED',
               last_error_message = 'نشست حساب نویسنده منقضی شده یا باطل شده است.', updated_at = datetime('now')
           WHERE id = 'default'`
        )
        .run();

      await recordActivityLog(env.DB, {
        severity: "WARNING",
        category: "auth",
        action: "author_session_expired",
        description: "نشست حساب نویسنده در دنتالفای منقضی شده یا نامعتبر است.",
        status: "warning",
        errorCode: "SESSION_EXPIRED",
      });
      return { valid: false, connection: toPublicAuthorConnection(await getAuthorConnectionRow(env)) };
    }

    if (!res.ok) {
      await env.DB
        .prepare(
          `UPDATE author_connections
           SET connection_status = 'unavailable', last_error_code = ?,
               last_error_message = ?, updated_at = datetime('now')
           WHERE id = 'default'`
        )
        .bind(`HTTP_${res.status}`, `خطای سرور دنتالفای هنگام بررسی نشست (HTTP ${res.status})`)
        .run();
      return { valid: false, connection: toPublicAuthorConnection(await getAuthorConnectionRow(env)) };
    }

    const data = (await res.json()) as { user?: any };
    const user = data?.user;
    if (user) {
      const permissions = Array.isArray(user.permissions) ? user.permissions.map(String) : [];
      await env.DB
        .prepare(
          `UPDATE author_connections
           SET connection_status = 'connected',
               author_id = COALESCE(?, author_id),
               author_name = COALESCE(?, author_name),
               author_role = COALESCE(?, author_role),
               author_permissions_json = ?,
               last_verified_at = ?,
               last_error_code = NULL,
               last_error_message = NULL,
               updated_at = datetime('now')
           WHERE id = 'default'`
        )
        .bind(
          user.id || null,
          user.name || null,
          user.role || null,
          JSON.stringify(permissions),
          new Date().toISOString()
        )
        .run();
    }

    return {
      valid: true,
      connection: toPublicAuthorConnection(await getAuthorConnectionRow(env)),
      session: storedSession,
    };
  } catch (err: any) {
    const msg = String(err?.message || "Dentalfy unavailable");
    await env.DB
      .prepare(
        `UPDATE author_connections
         SET connection_status = 'unavailable', last_error_code = 'API_UNAVAILABLE',
             last_error_message = ?, updated_at = datetime('now')
         WHERE id = 'default'`
      )
      .bind(msg)
      .run();
    return { valid: false, connection: toPublicAuthorConnection(await getAuthorConnectionRow(env)) };
  }
}

/**
 * Ensures there is an active, valid Dentalfy author session.
 * Attempts one controlled re-login via stored encrypted credentials if the token is missing or expired.
 * Never falls back silently to automation_token!
 */
export async function ensureActiveAuthorSession(
  env: WorkerEnv,
  forceRefresh = false
): Promise<{ connection: AuthorConnectionPublic; session: StoredAuthorSession }> {
  const row = await getAuthorConnectionRow(env);
  if (!forceRefresh) {
    const existing = await decryptStoredAuthorSession(env, row);
    const expMs = parseDbUtc(row.session_expires_at);
    const notExpiredLocally = expMs === null || expMs - Date.now() > 5 * 60_000;

    if (existing && row.connection_status === "connected" && notExpiredLocally) {
      return { connection: toPublicAuthorConnection(row), session: existing };
    }

    if (existing && row.connection_status !== "disconnected") {
      const verified = await verifyStoredAuthorSession(env);
      if (verified.valid && verified.session) {
        return { connection: verified.connection, session: verified.session };
      }
    }
  }

  return loginAuthorWithDentalfy(env, { isReconnect: true });
}

export async function disconnectAuthorConnection(env: WorkerEnv): Promise<AuthorConnectionPublic> {
  const row = await getAuthorConnectionRow(env);
  const session = await decryptStoredAuthorSession(env, row);
  const baseUrl = (row.dentalfy_base_url || env.DENTALFY_BASE_URL || "https://dentalfy.ir").replace(/\/+$/, "");

  if (session) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${session.token}`,
    };
    if (session.cookieHeader) headers.Cookie = session.cookieHeader;
    await rawDentalfyRequest(env, baseUrl, "/api/auth/logout", { method: "POST", headers }, 8000).catch(() => {});
  }

  await env.DB
    .prepare(
      `UPDATE author_connections SET
         encrypted_password = NULL,
         password_iv = NULL,
         encrypted_session_json = NULL,
         session_iv = NULL,
         author_id = NULL,
         author_name = NULL,
         author_role = NULL,
         author_permissions_json = '[]',
         connection_status = 'disconnected',
         session_expires_at = NULL,
         last_error_code = NULL,
         last_error_message = NULL,
         failed_attempt_count = 0,
         rate_limited_until = NULL,
         updated_at = datetime('now')
       WHERE id = 'default'`
    )
    .run();

  await recordActivityLog(env.DB, {
    severity: "INFO",
    category: "auth",
    action: "author_disconnected",
    description: `اتصال حساب نویسنده (${row.email || "—"}) قطع و اطلاعات امنیتی آن از ربات پاک شد.`,
    status: "success",
  });

  return toPublicAuthorConnection(await getAuthorConnectionRow(env));
}
