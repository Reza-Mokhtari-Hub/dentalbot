import { sha256Hex } from "./crypto.ts";
import type { D1DatabaseLike, WorkerEnv } from "../types.ts";

const textEncoder = new TextEncoder();
const PBKDF2_ITERATIONS = 100_000;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function timingSafeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function hashBotPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  return `pbkdf2_v1$${toBase64(salt)}$${toBase64(new Uint8Array(derivedBits))}`;
}

export async function verifyBotPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 3 || parts[0] !== "pbkdf2_v1") {
    return false;
  }
  try {
    const salt = fromBase64(parts[1]);
    const expected = fromBase64(parts[2]);
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      textEncoder.encode(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: salt as BufferSource,
        iterations: PBKDF2_ITERATIONS,
        hash: "SHA-256",
      },
      keyMaterial,
      256
    );
    return timingSafeBytesEqual(new Uint8Array(derivedBits), expected);
  } catch {
    return false;
  }
}

export interface BotUserPublic {
  id: string;
  username: string;
  displayName: string;
  role: string;
  lastLoginAt: string | null;
}

export interface VerifiedBotSession {
  sessionId: string;
  tokenHash: string;
  expiresAt: string;
  user: BotUserPublic;
}

/**
 * Ensures initial operator exists when BOT_ADMIN_PASSWORD secret is configured in Cloudflare Secrets.
 * Never overwrites an existing operator so password changes made inside the Bot Dashboard persist cleanly.
 */
export async function syncEnvBootstrapAdmin(env: WorkerEnv): Promise<void> {
  const envPass = (env.BOT_ADMIN_PASSWORD || "").trim();
  if (!envPass) return;
  const countRow = await env.DB.prepare("SELECT COUNT(*) as cnt FROM bot_users").first<{ cnt: number }>();
  if (Number(countRow?.cnt || 0) > 0) return;

  const username = (env.BOT_ADMIN_USERNAME || "admin").trim().toLowerCase() || "admin";
  const hash = await hashBotPassword(envPass);
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO bot_users (id, username, display_name, password_hash, role, is_active)
       VALUES (?, ?, ?, ?, 'admin', 1)`
    )
    .bind("bot-admin-1", username, "مدیر ربات تحریریه", hash)
    .run();
}

export async function getBotUserCount(db: D1DatabaseLike): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) as cnt FROM bot_users").first<{ cnt: number }>();
  return Number(row?.cnt || 0);
}

export async function createBotSession(
  db: D1DatabaseLike,
  userId: string,
  userAgent = "",
  ttlHours = 24
): Promise<{ sessionToken: string; expiresAt: string; sessionId: string }> {
  const rawToken = `dfybot_${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const tokenHash = await sha256Hex(rawToken);
  const sessionId = `sess-${crypto.randomUUID()}`;
  const expiresAt = new Date(Date.now() + ttlHours * 3600_000).toISOString();

  await db
    .prepare(
      `INSERT INTO bot_sessions (id, user_id, token_hash, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(sessionId, userId, tokenHash, userAgent.slice(0, 200), expiresAt)
    .run();

  // Prune expired sessions opportunistically
  await db
    .prepare("DELETE FROM bot_sessions WHERE expires_at < ?")
    .bind(new Date().toISOString())
    .run()
    .catch(() => {});

  return { sessionToken: rawToken, expiresAt, sessionId };
}

export function extractBearerToken(request: Request): string {
  const auth = request.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return "";
  return auth.slice(7).trim();
}

export async function verifyBotSessionToken(
  db: D1DatabaseLike,
  rawToken: string
): Promise<VerifiedBotSession | null> {
  const token = (rawToken || "").trim();
  if (!token || !token.startsWith("dfybot_")) return null;
  const tokenHash = await sha256Hex(token);
  const nowIso = new Date().toISOString();

  const row = await db
    .prepare(
      `SELECT s.id as sessionId, s.token_hash as tokenHash, s.expires_at as expiresAt,
              u.id as userId, u.username, u.display_name as displayName, u.role,
              u.is_active as isActive, u.last_login_at as lastLoginAt
       FROM bot_sessions s
       JOIN bot_users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.is_active = 1
       LIMIT 1`
    )
    .bind(tokenHash, nowIso)
    .first<Record<string, any>>();

  if (!row) return null;

  return {
    sessionId: String(row.sessionId),
    tokenHash: String(row.tokenHash),
    expiresAt: String(row.expiresAt),
    user: {
      id: String(row.userId),
      username: String(row.username),
      displayName: String(row.displayName),
      role: String(row.role),
      lastLoginAt: row.lastLoginAt ? String(row.lastLoginAt) : null,
    },
  };
}
