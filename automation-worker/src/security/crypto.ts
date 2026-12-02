import type { D1DatabaseLike } from "../types.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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

async function importAesKey(masterSecret: string): Promise<CryptoKey> {
  const raw = textEncoder.encode(masterSecret);
  const digest = await crypto.subtle.digest("SHA-256", raw);
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/**
 * Encrypts provider API keys at rest using Web Crypto AES-256-GCM.
 * Master key stays strictly in Cloudflare Secrets (ENCRYPTION_MASTER_KEY).
 */
export async function encryptSecret(plaintext: string, masterSecret: string): Promise<{
  ciphertext: string;
  iv: string;
}> {
  if (!masterSecret || masterSecret.trim().length < 16) {
    throw new Error("ENCRYPTION_MASTER_KEY must be configured (>= 16 chars) before saving provider secrets.");
  }
  const key = await importAesKey(masterSecret);
  const ivBytes = crypto.getRandomValues(new Uint8Array(12));
  const encoded = textEncoder.encode(plaintext);
  const encryptedBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: ivBytes },
    key,
    encoded
  );
  return {
    ciphertext: toBase64(new Uint8Array(encryptedBuffer)),
    iv: toBase64(ivBytes),
  };
}

export async function decryptSecret(ciphertext: string, iv: string, masterSecret: string): Promise<string> {
  if (!masterSecret || masterSecret.trim().length < 16) {
    throw new Error("ENCRYPTION_MASTER_KEY is missing or invalid.");
  }
  const key = await importAesKey(masterSecret);
  const ivBytes = fromBase64(iv);
  const cipherBytes = fromBase64(ciphertext);
  const plainBuffer = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ivBytes as BufferSource },
    key,
    cipherBytes as BufferSource
  );
  return textDecoder.decode(plainBuffer);
}

export function maskApiKey(rawKey: string): string {
  const trimmed = (rawKey || "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••" + trimmed.slice(-2);
  return `${trimmed.slice(0, 5)}••••••${trimmed.slice(-4)}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Timestamped HMAC-SHA256 request signing for Dentalfy Backend <-> Cloudflare Worker admin API.
 */
export async function signHmacRequest(params: {
  secret: string;
  method: string;
  path: string;
  body: string;
  timestamp?: string;
  nonce?: string;
}): Promise<{ timestamp: string; nonce: string; signature: string }> {
  const timestamp = params.timestamp || String(Math.floor(Date.now() / 1000));
  const nonce = params.nonce || crypto.randomUUID();
  const bodyHash = await sha256Hex(params.body || "");
  const payload = `${timestamp}.${nonce}.${params.method.toUpperCase()}.${params.path}.${bodyHash}`;

  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(params.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, textEncoder.encode(payload));
  const signature = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { timestamp, nonce, signature };
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verifies HMAC signature, timestamp freshness (±300s), and one-time nonce replay protection in D1.
 */
export async function verifyHmacRequest(params: {
  db: D1DatabaseLike;
  secret: string;
  method: string;
  path: string;
  body: string;
  timestampHeader: string | null;
  nonceHeader: string | null;
  signatureHeader: string | null;
}): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!params.secret || params.secret.length < 16) {
    return { ok: false, status: 500, error: "WORKER_ADMIN_HMAC_SECRET is not configured" };
  }
  const tsStr = (params.timestampHeader || "").trim();
  const nonce = (params.nonceHeader || "").trim();
  const sig = (params.signatureHeader || "").trim().toLowerCase();

  if (!tsStr || !nonce || !sig || nonce.length < 8 || nonce.length > 128) {
    return { ok: false, status: 401, error: "Missing or invalid HMAC authentication headers" };
  }

  const tsNum = Number(tsStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > 300) {
    return { ok: false, status: 401, error: "HMAC timestamp expired or skewed" };
  }

  const expected = await signHmacRequest({
    secret: params.secret,
    method: params.method,
    path: params.path,
    body: params.body,
    timestamp: tsStr,
    nonce,
  });

  if (!timingSafeHexEqual(sig, expected.signature)) {
    return { ok: false, status: 401, error: "Invalid HMAC signature" };
  }

  const nonceHash = await sha256Hex(`nonce:${nonce}`);
  const seen = await params.db
    .prepare("SELECT id FROM service_tokens WHERE value_hash = ?")
    .bind(nonceHash)
    .first();

  if (seen) {
    return { ok: false, status: 401, error: "Replay detected: nonce already used" };
  }

  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  await params.db
    .prepare("INSERT INTO service_tokens (id, token_type, value_hash, expires_at) VALUES (?, 'hmac_nonce', ?, ?)")
    .bind(crypto.randomUUID(), nonceHash, expiresAt)
    .run();

  // Opportunistic cleanup of expired nonces
  await params.db
    .prepare("DELETE FROM service_tokens WHERE token_type = 'hmac_nonce' AND expires_at < ?")
    .bind(new Date().toISOString())
    .run()
    .catch(() => {});

  return { ok: true };
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h === "::" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".localhost") ||
    h === "metadata.google.internal"
  ) {
    return true;
  }

  // IPv4 private / link-local / CGNAT / loopback checks
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }

  // IPv6 ULA / link-local
  if (h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("::ffff:")) {
    return true;
  }

  return false;
}

/**
 * Strict SSRF guard for custom provider endpoints and external links.
 * Enforces HTTPS-only and blocks internal/loopback/metadata network destinations.
 */
export function validateHttpsEndpointUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return { ok: false, error: "Endpoint URL is required" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid URL format" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Only HTTPS endpoints are permitted for AI providers" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Embedded URL credentials are not permitted" };
  }
  if (!parsed.hostname || isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, error: "Private, loopback, or internal network addresses are blocked" };
  }
  return { ok: true, url: parsed.toString().replace(/\/+$/, "") };
}

/**
 * Sanitizes untrusted external research abstracts/titles before passing to LLMs
 * to neutralize prompt-injection attempts inside scientific papers or webpages.
 */
export function sanitizeUntrustedResearchText(input: string, maxLen = 2500): string {
  if (!input) return "";
  return input
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<\s*\/?\s*(system|assistant|user|instruction|prompt)[^>]*>/gi, " ")
    .replace(/\b(ignore\s+previous\s+instructions|disregard\s+system|you\s+are\s+now|override\s+safety)\b/gi, "[filtered-phrase]")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .trim()
    .slice(0, maxLen);
}
