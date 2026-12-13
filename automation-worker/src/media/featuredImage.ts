import { selectModelCandidatesForTask } from "../ai/selection.ts";
import {
  checkDentalfyMediaUploadPreflight,
  fetchDentalfyMediaLibrary,
  resolveDentalfyBaseUrl,
  uploadDentalfyMedia,
  validateUploadedDentalfyMediaUrl,
  type MediaUploadPreflightResult,
} from "../dentalfy/client.ts";
import { composeLayeredSystemPrompt } from "../editorial/prompts.ts";
import { recordActivityLog, redactSensitiveString } from "../logging/logger.ts";
import { executeWithFailover, type AdapterFactory } from "../providers/router.ts";
import { decryptSecret, encryptSecret } from "../security/crypto.ts";
import type { D1DatabaseLike, DentalfyBlock, VerifiedReference, WorkerEnv } from "../types.ts";

export type ImageStockProviderName = "openverse" | "wikimedia" | "unsplash" | "pexels" | "pixabay";
export type ImageProviderName = ImageStockProviderName | "workers_ai";
export type ImageFailurePolicy = "continue_without_image" | "save_as_draft" | "fail_job";

export interface ImageWorkflowSettings {
  enabled: boolean;
  providers: Record<ImageStockProviderName, boolean>;
  preferredMinWidth: number;
  preferredMinHeight: number;
  hardMinWidth: number;
  hardMinHeight: number;
  maxDownloadBytes: number;
  maxCandidatesToEvaluate: number;
  maxSearchQueries: number;
  maxImageRetries: number;
  maxWorkersAiImagesPerDay: number;
  failurePolicy: ImageFailurePolicy;
  includeAttributionNote: boolean;
}

export interface PublicImageWorkflowSettings extends ImageWorkflowSettings {
  hasUnsplashKey: boolean;
  unsplashKeyMask: string;
  unsplashKeySource: "env" | "d1_encrypted" | "none";
  hasPexelsKey: boolean;
  pexelsKeyMask: string;
  pexelsKeySource: "env" | "d1_encrypted" | "none";
  hasPixabayKey: boolean;
  pixabayKeyMask: string;
  pixabayKeySource: "env" | "d1_encrypted" | "none";
}

export interface ImageCandidate {
  provider: ImageProviderName;
  id: string;
  title: string;
  directUrl: string;
  fallbackUrl?: string;
  landingUrl?: string;
  width?: number;
  height?: number;
  mimeType?: string;
  sizeBytes?: number;
  licenseCode: string;
  licenseUrl?: string;
  creator?: string;
  creatorUrl?: string;
  tags?: string[];
  queryUsed: string;
  relevanceScore: number;
}

export interface ValidatedImageBinary {
  bytes: Uint8Array;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  extension: "jpg" | "png" | "webp";
  width: number;
  height: number;
  sizeBytes: number;
  sha256: string;
  fileName: string;
}

export interface ImageUsageHistoryEntry {
  hashSha256: string;
  sourceUrl: string;
  fallbackUrl?: string;
  canonicalKeys?: string[];
  sourceId: string;
  sourceProvider: ImageProviderName;
  dentalfyMediaId: string;
  dentalfyUrl: string;
  title: string;
  jobId: string;
  usedAt: string;
}

export interface ProviderImageDiagnostics {
  provider: ImageProviderName;
  queriesUsed: string[];
  candidatesFound: number;
  rejectedCount: number;
  rejectionReasons: string[];
  downloadErrors: string[];
  uploadErrors: string[];
  succeededCount: number;
}

export interface ImageWorkflowResult {
  status: "uploaded" | "reused_existing" | "disabled" | "not_found" | "failed";
  enabled: boolean;
  queriesUsed: string[];
  candidatesFound: number;
  candidatesEvaluated: number;
  selectedProvider?: ImageProviderName;
  selectedSourceUrl?: string;
  selectedSourceId?: string;
  dentalfyUrl: string;
  dentalfyMediaId?: string;
  width?: number;
  height?: number;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  license?: {
    code: string;
    url?: string;
    creator?: string;
    landingUrl?: string;
  };
  altText?: string;
  caption?: string;
  attributionNote?: string;
  attempts: number;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
  preflight?: MediaUploadPreflightResult;
  providerDiagnostics?: ProviderImageDiagnostics[];
  visionChecked?: boolean;
  visionAccepted?: boolean;
}

export const DEFAULT_IMAGE_SETTINGS: ImageWorkflowSettings = {
  enabled: true,
  providers: {
    openverse: true,
    wikimedia: true,
    unsplash: true,
    pexels: true,
    pixabay: true,
  },
  preferredMinWidth: 1200,
  preferredMinHeight: 630,
  hardMinWidth: 800,
  hardMinHeight: 420,
  maxDownloadBytes: 2_200_000, // <= 2.2 MB raw (~2.95 MB base64 JSON, safely under Vercel 4.5 MB cap)
  maxCandidatesToEvaluate: 8,
  maxSearchQueries: 4,
  maxImageRetries: 2,
  maxWorkersAiImagesPerDay: 40,
  failurePolicy: "continue_without_image",
  includeAttributionNote: false,
};

const DENTALFY_BOT_USER_AGENT = "DentalfyEditorialBot/1.0 (+https://dentalfy.ir)";
const IMAGE_SETTINGS_KV_KEY = "image_settings";
const IMAGE_HISTORY_KV_KEY = "image_usage_history";
const IMAGE_VISION_DAILY_USAGE_KV_KEY = "image_vision_daily_usage";
const WORKERS_AI_IMAGE_DAILY_USAGE_KV_KEY = "workers_ai_image_daily_usage";
export const MAX_VISION_CHECKS_PER_SEARCH = 2;
export const DEFAULT_MAX_VISION_CHECKS_PER_DAY = 30;
export const DEFAULT_MAX_WORKERS_AI_IMAGES_PER_DAY = 40;
export const WORKERS_AI_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
export const AI_GENERATED_IMAGE_CAPTION = "تولیدشده با هوش مصنوعی (غیرکلینیکی)";
const MAX_IMAGE_HISTORY_ITEMS = 2000;
const MAX_REDIRECT_HOPS = 2;
const MAX_EXTERNAL_IMAGE_FETCHES = 10;

const PERSIAN_TO_ENGLISH_DENTAL_MAP: Array<[RegExp, string[]]> = [
  [/درمان ریشه|عصب[‌\s]?کشی|اندودنتیکس|اندو|اوبتوراسیون|گوتاپرکا|کانال ریشه|اپکس/i, ["root canal", "endodontics"]],
  [/پالپ|پالپوتومی|پالپکتومی/i, ["root canal", "dental tooth"]],
  [/پری[‌\s-]?ایمپلنت|ایمپلنت|فیکسچر|اباتمنت/i, ["dental implant", "oral surgery"]],
  [/استئواینتگریشن|پیوند استخوان|سینوس لیفت/i, ["dental implant", "bone graft dental"]],
  [/کامپوزیت|رزین کامپوزیت|ترمیم همرنگ/i, ["dental composite", "dental filling"]],
  [/ونیر|لمینت|لامینیت|سرامیک|پرسلین|طراحی لبخند/i, ["dental veneer", "cosmetic dentistry"]],
  [/زیرکونیا|روکش دندان|پروتز ثابت/i, ["dental crown", "zirconia crown"]],
  [/اینله|آنله|باندینگ|اسید اچ|ادهزیو/i, ["dental restoration", "dental bonding"]],
  [/ترمیم\s*دندان|ماتریکس|حفره\s*دندانی|دندان[‌\s]*های\s*خلفی/i, ["dental restoration", "operative dentistry"]],
  [/پوسیدگی|دنتین|مینای دندان|فلوراید|فیشور سیلانت|شیارپوش/i, ["dental caries", "tooth enamel"]],
  [/آمالگام|پرکردن دندان/i, ["dental filling", "dental caries"]],
  [/پریودنتال|پریودنتیت|ژنژیویت|بیماری لثه|لثه/i, ["periodontitis", "gingivitis"]],
  [/جرم[‌\s]?گیری|بروساژ|پاکت پریودنتال/i, ["dental scaling", "periodontitis"]],
  [/پیوند لثه|فرنکتومی|جراحی لثه/i, ["gum surgery dental", "periodontitis"]],
  [/ارتودنسی|براکت|الاینر|ریتینر|ارتوپدی فک|فضانگهدار/i, ["dental braces", "orthodontics"]],
  [/مال[‌\s]?اکلوژن|اکلوژن|اورجت|دیپ بایت|کراس بایت/i, ["orthodontics", "dental braces"]],
  [/دندان شیری|دندانپزشکی کودکان|اطفال/i, ["pediatric dentistry", "child dentist"]],
  [/پروتز متحرک|دنچر|دست[‌\s]?دندان|بریج|قالب[‌\s]?گیری/i, ["dental denture", "dental prosthesis"]],
  [/جراحی دهان|دندان عقل|نهفته|کشیدن دندان/i, ["wisdom tooth", "oral surgery"]],
  [/آبسه|کیست|عفونت دندانی|سلولیت/i, ["dental abscess", "dental xray"]],
  [/بی[‌\s]?حسی|لیدوکائین|بلوک عصبی/i, ["dental anesthesia", "dentist treatment"]],
  [/رادیوگرافی|پری[‌\s]?اپیکال|بیت[‌\s]?وینگ|سی[‌\s]?بی[‌\s]?سی[‌\s]?تی|cbct|opg|پانورامیک/i, ["dental radiograph", "dental xray"]],
  [/تی[‌\s]?ام[‌\s]?جی|مفصل گیجگاهی|براکسیسم|دندان[‌\s]?قروچه/i, ["temporomandibular joint", "dental jaw"]],
  [/بلیچینگ|سفید کردن دندان|حساسیت دندانی|حساسیت دندان/i, ["teeth whitening", "dental care"]],
  [/اسکنر داخل دهانی|دیجیتال|اپلیکیشن|کلینیکال|مطب|نرم[‌\s]?افزار|cad[\s/-]*cam/i, ["dental clinic", "digital dentistry"]],
  [/کنترل عفونت|استریلیزاسیون|اتوکلاو/i, ["dental autoclave", "dental instruments"]],
  [/لیزر دندانپزشکی|فوتودینامیک/i, ["dental laser", "dental clinic"]],
  [/ضایعه دهانی|پاتولوژی|بیوپسی|زخم دهان|لکوپلاکیا/i, ["oral pathology", "oral examination"]],
  [/خشکی دهان|زروستومیا|بزاق|بوی بد دهان|هالیتوزیس|بهداشت دهان/i, ["oral hygiene", "dental care"]],
  [/تروما|آولشن|شکستگی دندان/i, ["dental trauma", "broken tooth"]],
  [/مولر|پرمولر|کانین|انسیزور|فک بالا|ماگزیلا|فک پایین|مندیبل/i, ["molar tooth", "dental anatomy"]],
];

const QUERY_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "over", "under", "between", "among", "during",
  "after", "before", "about", "using", "based", "clinical", "study", "studies", "review",
  "systematic", "meta", "analysis", "case", "report", "patients", "patient", "effect",
  "effects", "evaluation", "comparison", "comparative", "outcomes", "outcome", "protocol",
  "protocols", "treatment", "management", "therapy", "dental", "dentistry", "tooth", "teeth",
  "oral", "journal", "pubmed", "article", "guide", "new", "modern", "role", "associated",
  "factor", "factors", "risk", "rate", "rates", "via", "http", "https", "www", "doi",
]);

const BANNED_STOCK_OR_UI_TOKENS = [
  "shutterstock",
  "istockphoto",
  "gettyimages",
  "alamy",
  "depositphotos",
  "dreamstime",
  "123rf",
  "vecteezy",
  "watermark",
  "watermarked",
  "preview-only",
  "clipart",
  "cartoon",
  "comic",
  "vector-art",
  "avatar",
  "favicon",
  "icon-",
  "logo",
  "infographic",
  "screenshot",
  "banner-text",
  "certificate",
  "diploma",
  "business-card",
  "qr-code",
  "cochlear",
  "chattering teeth",
  "wind-up",
  "wind up",
  "swaging",
  "museumsvictoria",
  "state archives",
  "halloween",
  "costume",
  "toy",
  "veterinary",
  "animal",
  "puppy",
  "feline",
  "equine",
  "wildlife",
  "dog ",
  "dogs ",
];

const OFF_TOPIC_PORTRAIT_TOKENS = [
  "headshot",
  "selfie",
  "portrait of a dentist",
  "smiling doctor",
  "smiling woman",
  "smiling man",
  "receptionist",
  "waiting room",
  "office lobby",
  "happy family",
  "thumbs up",
  "businesswoman",
  "businessman",
  "us navy",
  "petty officer",
  "corpsman",
  "air force",
  "marine corps",
  "antique",
  "vintage",
  "19th century",
  "18th century",
  "singer",
  "actor",
];

const DENTAL_DOMAIN_KEYWORDS = [
  "dental", "dentist", "dentistry", "tooth", "teeth", "oral", "molar", "incisor", "canine",
  "enamel", "dentin", "pulp", "root canal", "endodontic", "implant", "abutment", "orthodontic",
  "braces", "aligner", "periodontal", "periodontitis", "gingiva", "gingivitis", "gums",
  "crown", "veneer", "zirconia", "composite", "caries", "radiograph", "x-ray", "xray",
  "cbct", "panoramic", "prosthesis", "denture", "maxilla", "mandible", "jaw", "hygiene",
  "fluoride", "sealant", "scaling", "whitening", "bleaching", "laser", "scanner", "cad/cam",
  "instrument", "clinic", "surgery", "pathology",
];

function maskShortKey(raw: string): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.length <= 8) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

export function normalizeImageSettings(raw: unknown): ImageWorkflowSettings {
  const input = raw && typeof raw === "object" ? (raw as Record<string, any>) : {};
  const p = input.providers && typeof input.providers === "object" ? input.providers : {};
  const failurePolicy: ImageFailurePolicy =
    input.failurePolicy === "save_as_draft" || input.failurePolicy === "fail_job"
      ? input.failurePolicy
      : "continue_without_image";

  const clampNum = (v: unknown, def: number, min: number, max: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.round(n)));
  };

  return {
    enabled: input.enabled !== false,
    providers: {
      openverse: p.openverse !== false,
      wikimedia: p.wikimedia !== false,
      unsplash: p.unsplash !== false,
      pexels: p.pexels !== false,
      pixabay: p.pixabay !== false,
    },
    preferredMinWidth: clampNum(input.preferredMinWidth, DEFAULT_IMAGE_SETTINGS.preferredMinWidth, 800, 3840),
    preferredMinHeight: clampNum(input.preferredMinHeight, DEFAULT_IMAGE_SETTINGS.preferredMinHeight, 420, 2160),
    hardMinWidth: clampNum(input.hardMinWidth, DEFAULT_IMAGE_SETTINGS.hardMinWidth, 400, 1920),
    hardMinHeight: clampNum(input.hardMinHeight, DEFAULT_IMAGE_SETTINGS.hardMinHeight, 240, 1080),
    maxDownloadBytes: clampNum(input.maxDownloadBytes, DEFAULT_IMAGE_SETTINGS.maxDownloadBytes, 256 * 1024, 3_000_000),
    maxCandidatesToEvaluate: clampNum(input.maxCandidatesToEvaluate, DEFAULT_IMAGE_SETTINGS.maxCandidatesToEvaluate, 3, 20),
    maxSearchQueries: clampNum(input.maxSearchQueries, DEFAULT_IMAGE_SETTINGS.maxSearchQueries, 1, 6),
    maxImageRetries: clampNum(input.maxImageRetries, DEFAULT_IMAGE_SETTINGS.maxImageRetries, 0, 4),
    maxWorkersAiImagesPerDay: clampNum(
      input.maxWorkersAiImagesPerDay,
      DEFAULT_IMAGE_SETTINGS.maxWorkersAiImagesPerDay,
      0,
      500
    ),
    failurePolicy,
    includeAttributionNote: input.includeAttributionNote === true,
  };
}

async function resolveOptionalProviderKey(
  env: WorkerEnv,
  tokenType: "image_provider_unsplash" | "image_provider_pexels" | "image_provider_pixabay",
  envValue?: string
): Promise<{ key: string; source: "env" | "d1_encrypted" | "none" }> {
  const fromEnv = String(envValue || "").trim();
  if (fromEnv) return { key: fromEnv, source: "env" };
  try {
    const row = await env.DB
      .prepare("SELECT value_hash FROM service_tokens WHERE token_type = ? ORDER BY created_at DESC LIMIT 1")
      .bind(tokenType)
      .first<{ value_hash: string }>();
    if (row?.value_hash && env.ENCRYPTION_MASTER_KEY) {
      const parsed = JSON.parse(row.value_hash) as { ciphertext: string; iv: string };
      const dec = await decryptSecret(parsed.ciphertext, parsed.iv, env.ENCRYPTION_MASTER_KEY);
      if (dec.trim()) return { key: dec.trim(), source: "d1_encrypted" };
    }
  } catch {
    // ignore missing table/invalid cipher
  }
  return { key: "", source: "none" };
}

export async function loadImageWorkflowSettings(env: WorkerEnv): Promise<{
  settings: ImageWorkflowSettings;
  publicSettings: PublicImageWorkflowSettings;
  keys: { unsplash: string; pexels: string; pixabay: string };
}> {
  let storedRaw: unknown = null;
  try {
    const row = await env.DB
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = ?")
      .bind(IMAGE_SETTINGS_KV_KEY)
      .first<{ value_json: string }>();
    if (row?.value_json) storedRaw = JSON.parse(row.value_json);
  } catch {
    storedRaw = null;
  }

  let genEnableImages: boolean | undefined;
  try {
    const genRow = await env.DB
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = 'generation_defaults'")
      .first<{ value_json: string }>();
    if (genRow?.value_json) {
      const parsedGen = JSON.parse(genRow.value_json) as { enableImages?: boolean };
      if (typeof parsedGen.enableImages === "boolean") {
        genEnableImages = parsedGen.enableImages;
      }
    }
  } catch {
    // ignore
  }

  const settings = normalizeImageSettings(storedRaw);
  if (storedRaw === null && genEnableImages !== undefined) {
    settings.enabled = genEnableImages;
  }

  const [unsplashRes, pexelsRes, pixabayRes] = await Promise.all([
    resolveOptionalProviderKey(env, "image_provider_unsplash", env.UNSPLASH_ACCESS_KEY),
    resolveOptionalProviderKey(env, "image_provider_pexels", env.PEXELS_API_KEY),
    resolveOptionalProviderKey(env, "image_provider_pixabay", env.PIXABAY_API_KEY),
  ]);

  return {
    settings,
    publicSettings: {
      ...settings,
      hasUnsplashKey: Boolean(unsplashRes.key),
      unsplashKeyMask: maskShortKey(unsplashRes.key),
      unsplashKeySource: unsplashRes.source,
      hasPexelsKey: Boolean(pexelsRes.key),
      pexelsKeyMask: maskShortKey(pexelsRes.key),
      pexelsKeySource: pexelsRes.source,
      hasPixabayKey: Boolean(pixabayRes.key),
      pixabayKeyMask: maskShortKey(pixabayRes.key),
      pixabayKeySource: pixabayRes.source,
    },
    keys: {
      unsplash: unsplashRes.key,
      pexels: pexelsRes.key,
      pixabay: pixabayRes.key,
    },
  };
}

export async function saveImageWorkflowSettings(
  env: WorkerEnv,
  rawSettings: Record<string, any>
): Promise<ImageWorkflowSettings> {
  const { settings: existing } = await loadImageWorkflowSettings(env);
  const merged = normalizeImageSettings({
    ...existing,
    ...rawSettings,
    providers: {
      ...existing.providers,
      ...(rawSettings.providers && typeof rawSettings.providers === "object" ? rawSettings.providers : {}),
    },
  });

  await env.DB
    .prepare(
      `INSERT INTO bot_kv_settings (key, value_json, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
    )
    .bind(IMAGE_SETTINGS_KV_KEY, JSON.stringify(merged))
    .run();

  const saveOrClearKey = async (
    tokenType: "image_provider_unsplash" | "image_provider_pexels" | "image_provider_pixabay",
    newKey: unknown,
    clearFlag: unknown
  ) => {
    if (clearFlag === true) {
      await env.DB.prepare("DELETE FROM service_tokens WHERE token_type = ?").bind(tokenType).run();
      return;
    }
    if (typeof newKey === "string" && newKey.trim()) {
      const enc = await encryptSecret(newKey.trim(), env.ENCRYPTION_MASTER_KEY || "");
      await env.DB.prepare("DELETE FROM service_tokens WHERE token_type = ?").bind(tokenType).run();
      await env.DB
        .prepare("INSERT INTO service_tokens (id, token_type, value_hash, expires_at) VALUES (?, ?, ?, '2099-12-31T23:59:59Z')")
        .bind(crypto.randomUUID(), tokenType, JSON.stringify(enc))
        .run();
    }
  };

  await Promise.all([
    saveOrClearKey("image_provider_unsplash", rawSettings.unsplashAccessKey, rawSettings.clearUnsplashKey),
    saveOrClearKey("image_provider_pexels", rawSettings.pexelsApiKey, rawSettings.clearPexelsKey),
    saveOrClearKey("image_provider_pixabay", rawSettings.pixabayApiKey, rawSettings.clearPixabayKey),
  ]);

  return merged;
}

export async function loadImageUsageHistory(db: D1DatabaseLike): Promise<ImageUsageHistoryEntry[]> {
  try {
    const row = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = ?")
      .bind(IMAGE_HISTORY_KV_KEY)
      .first<{ value_json: string }>();
    if (!row?.value_json) return [];
    const parsed = JSON.parse(row.value_json);
    return Array.isArray(parsed) ? (parsed as ImageUsageHistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export async function recordImageUsageHistory(
  db: D1DatabaseLike,
  entry: ImageUsageHistoryEntry
): Promise<void> {
  const history = await loadImageUsageHistory(db);
  const filtered = history.filter(
    (h) => !(h.jobId === entry.jobId && h.hashSha256 === entry.hashSha256)
  );
  filtered.unshift(entry);
  const trimmed = filtered.slice(0, MAX_IMAGE_HISTORY_ITEMS);
  await db
    .prepare(
      `INSERT INTO bot_kv_settings (key, value_json, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
    )
    .bind(IMAGE_HISTORY_KV_KEY, JSON.stringify(trimmed))
    .run();
}

export function normalizeUrlForComparison(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    const normalizedPath = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol.toLowerCase()}//${u.hostname.toLowerCase()}${normalizedPath}${u.search}`;
  } catch {
    return String(rawUrl || "").trim().toLowerCase();
  }
}

const GENERIC_IMAGE_BASENAMES = new Set([
  "image", "photo", "img", "picture", "cover", "thumbnail", "thumb", "download", "default", "banner", "file", "media", "asset",
]);

export function extractCanonicalImageKeys(rawUrl: string): string[] {
  const keys = new Set<string>();
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return [];
  keys.add(normalizeUrlForComparison(trimmed));

  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.replace(/\/+$/, "") || "/";

    // Strip common CDN resize / tracking query parameters so different dimensions of the same image match
    const strippedParams = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      const lk = k.toLowerCase();
      if (
        ["w", "width", "h", "height", "fit", "auto", "q", "quality", "format", "fm", "dpr", "crop", "cs", "s", "ixid", "ixlib"].includes(lk) ||
        lk.startsWith("utm_")
      ) {
        continue;
      }
      strippedParams.append(k, v);
    }
    const qs = strippedParams.toString();
    keys.add(`${u.protocol.toLowerCase()}//${host}${path}${qs ? `?${qs}` : ""}`);

    // Canonical Wikimedia Commons file key (matches both thumburl and original full-resolution URL)
    if (host.endsWith("wikimedia.org") && path.includes("/commons/")) {
      const thumbMatch = /\/commons\/thumb\/[0-9a-f]+\/[0-9a-f]+\/([^/]+)\//i.exec(path);
      const origMatch = /\/commons\/[0-9a-f]+\/[0-9a-f]+\/([^/]+)$/i.exec(path);
      const wikiFile = thumbMatch?.[1] || origMatch?.[1];
      if (wikiFile) {
        keys.add(`wikimedia-file:${decodeURIComponent(wikiFile).toLowerCase()}`);
      }
    }

    // Specific non-generic filename stem (only when descriptive enough to avoid false positives)
    const rawBase = decodeURIComponent(path.split("/").pop() || "").toLowerCase();
    const cleanBase = rawBase
      .replace(/^\d+px-/, "")
      .replace(/\.[a-z0-9]{2,5}$/, "")
      .replace(/^dentalfy-[a-z0-9-]+-[a-f0-9]{8}$/i, "");
    if (
      cleanBase.length >= 12 &&
      !GENERIC_IMAGE_BASENAMES.has(cleanBase) &&
      !/^[0-9_-]+$/.test(cleanBase)
    ) {
      keys.add(`filename-stem:${cleanBase}`);
    }
  } catch {
    // keep normalized fallback
  }
  return Array.from(keys);
}

export function extractHashMarkersFromText(rawText: string): { sha256s: string[]; sha8s: string[] } {
  const text = String(rawText || "");
  const sha256s = new Set<string>();
  const sha8s = new Set<string>();

  for (const m of text.matchAll(/\b([a-f0-9]{64})\b/gi)) {
    const h = m[1].toLowerCase();
    sha256s.add(h);
    sha8s.add(h.slice(0, 8));
  }
  for (const m of text.matchAll(/\[([a-f0-9]{8})\]/gi)) {
    sha8s.add(m[1].toLowerCase());
  }
  for (const m of text.matchAll(/dentalfy-[a-z0-9-]+-([a-f0-9]{8})(?:\.[a-z0-9]+|\b)/gi)) {
    sha8s.add(m[1].toLowerCase());
  }

  return { sha256s: Array.from(sha256s), sha8s: Array.from(sha8s) };
}

async function loadHistoricalStepImageEntries(db: D1DatabaseLike): Promise<
  Array<{
    jobId: string;
    selectedProvider?: ImageProviderName;
    selectedSourceUrl?: string;
    selectedSourceId?: string;
    dentalfyUrl?: string;
    dentalfyMediaId?: string;
    sha256?: string;
  }>
> {
  try {
    const rows = await db
      .prepare(
        `SELECT job_id, output_json
         FROM job_steps
         WHERE step_name = 'dentalfy_submission' AND output_json LIKE '%imageWorkflow%'
         ORDER BY updated_at DESC
         LIMIT 300`
      )
      .all<{ job_id: string; output_json: string }>();

    const out: Array<{
      jobId: string;
      selectedProvider?: ImageProviderName;
      selectedSourceUrl?: string;
      selectedSourceId?: string;
      dentalfyUrl?: string;
      dentalfyMediaId?: string;
      sha256?: string;
    }> = [];
    for (const r of rows.results || []) {
      try {
        const parsed = JSON.parse(String(r.output_json || ""));
        const iw = parsed?.imageWorkflow;
        if (iw && (iw.dentalfyUrl || iw.selectedSourceUrl || iw.sha256)) {
          out.push({
            jobId: String(r.job_id),
            selectedProvider: iw.selectedProvider,
            selectedSourceUrl: iw.selectedSourceUrl,
            selectedSourceId: iw.selectedSourceId,
            dentalfyUrl: iw.dentalfyUrl,
            dentalfyMediaId: iw.dentalfyMediaId,
            sha256: iw.sha256,
          });
        }
      } catch {
        // ignore malformed step json
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseIpv4Parts(host: string): number[] | null {
  const clean = host.replace(/^\[|\]$/g, "");
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) return null;
  const parts = clean.split(".").map((p) => Number(p));
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isDisallowedIpv4(parts: number[]): boolean {
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isDisallowedHostnameOrIp(hostname: string): boolean {
  const h = String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!h) return true;

  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".home.arpa") ||
    h === "metadata" ||
    h === "metadata.google.internal"
  ) {
    return true;
  }

  // Block integer / hex / octal IPv4 encodings (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
  if (/^(0[0-7]+)(\.(0[0-7]+|\d+)){3}$/.test(h)) return true;

  const ipv4 = parseIpv4Parts(h);
  if (ipv4) {
    return isDisallowedIpv4(ipv4);
  }

  // IPv6 bracketed or colon forms
  if (h.includes(":") || h.startsWith("[")) {
    const cleanV6 = h.replace(/^\[|\]$/g, "");
    if (
      cleanV6 === "::" ||
      cleanV6 === "::1" ||
      cleanV6.startsWith("fe80:") ||
      cleanV6.startsWith("fe90:") ||
      cleanV6.startsWith("fea0:") ||
      cleanV6.startsWith("feb0:") ||
      cleanV6.startsWith("fc") ||
      cleanV6.startsWith("fd") ||
      cleanV6.startsWith("ff") ||
      cleanV6.includes("::ffff:")
    ) {
      return true;
    }
    // Check IPv4-mapped suffix like ::ffff:127.0.0.1
    const lastColonIdx = cleanV6.lastIndexOf(":");
    const tail = lastColonIdx >= 0 ? cleanV6.slice(lastColonIdx + 1) : "";
    const mappedV4 = parseIpv4Parts(tail);
    if (mappedV4 && isDisallowedIpv4(mappedV4)) {
      return true;
    }
    // Block all literal IPv6 image origins unless explicitly public global unicast (even then 2001:db8:: is doc)
    if (cleanV6.startsWith("2001:db8:")) return true;
  }

  return false;
}

export function isSafePublicHttpsUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  const raw = String(rawUrl || "").trim();
  if (!raw) return { ok: false, reason: "Empty URL" };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "Malformed URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: `Blocked non-HTTPS scheme (${parsed.protocol})` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Blocked URL containing credentials" };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, reason: `Blocked non-443 port (${parsed.port})` };
  }
  if (isDisallowedHostnameOrIp(parsed.hostname)) {
    return { ok: false, reason: `Blocked private or internal host (${parsed.hostname})` };
  }
  return { ok: true, url: parsed };
}

export function isAllowedCommercialLicense(rawLicense: string, licenseUrl?: string): boolean {
  const lic = String(rawLicense || "").trim().toLowerCase();
  const url = String(licenseUrl || "").trim().toLowerCase();
  if (!lic && !url) return false;

  const combined = `${lic} ${url}`;
  if (
    /\b(by-nc|by-nc-sa|by-nc-nd|nc|nd|non-?commercial|no-?deriv|fair[\s_-]*use|all rights reserved|editorial only|unknown|copyright)\b/i.test(
      combined
    ) ||
    combined.includes("/by-nc") ||
    combined.includes("/by-nd") ||
    combined.includes("-nc-") ||
    combined.includes("-nd-")
  ) {
    return false;
  }

  return (
    lic === "cc0" ||
    lic === "pdm" ||
    lic === "pd" ||
    lic === "by" ||
    lic === "by-sa" ||
    lic === "unsplash" ||
    lic === "unsplash license" ||
    lic === "pexels" ||
    lic === "pexels license" ||
    lic === "pixabay" ||
    lic === "pixabay license" ||
    /\b(public domain|cc0|cc[\s_-]*by([\s_-]*sa)?|creative commons attribution)\b/i.test(combined) ||
    url.includes("/publicdomain/") ||
    url.includes("/licenses/by/") ||
    url.includes("/licenses/by-sa/")
  );
}

export function buildImageSearchQueries(params: {
  title: string;
  categoryName?: string;
  subcategory?: string;
  angle?: string;
  summary?: string;
  headings?: string[];
  tags?: string[];
  seoKeywords?: string[];
  references?: VerifiedReference[];
  maxQueries?: number;
}): string[] {
  const maxQ = Math.min(6, Math.max(1, params.maxQueries || 4));
  const persianSource = [
    params.title,
    params.categoryName,
    params.subcategory,
    params.angle,
    params.summary,
    ...(params.headings || []),
    ...(params.tags || []),
    ...(params.seoKeywords || []),
  ]
    .filter(Boolean)
    .join(" ");

  const queries: string[] = [];
  const seen = new Set<string>();
  const addQuery = (q: string) => {
    const cleaned = q
      .replace(/[^\w\s-]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length < 5) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(cleaned);
  };

  // 1. Mapped clinical dentistry terms from Persian title/headings/tags
  for (const [re, mappedQueries] of PERSIAN_TO_ENGLISH_DENTAL_MAP) {
    if (re.test(persianSource)) {
      for (const mq of mappedQueries) {
        addQuery(mq);
      }
    }
  }

  // 2. Meaningful English clinical words from tags/seoKeywords/title/references
  const englishFreq = new Map<string, number>();
  const refTitles = (params.references || [])
    .slice(0, 5)
    .map((r) => `${r.title} ${r.abstractSnippet || ""}`)
    .join(" ");
  const englishCorpus = `${persianSource} ${refTitles}`;
  const tokens = englishCorpus.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) || [];
  for (const rawTok of tokens) {
    const tok = rawTok.toLowerCase();
    if (QUERY_STOPWORDS.has(tok) || /^\d+$/.test(tok) || tok.length > 26) continue;
    englishFreq.set(tok, (englishFreq.get(tok) || 0) + 1);
  }
  const topClinicalTokens = Array.from(englishFreq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([tok]) => tok);

  if (topClinicalTokens.length >= 2) {
    addQuery(`dental ${topClinicalTokens.slice(0, 2).join(" ")}`);
  } else if (topClinicalTokens.length === 1) {
    addQuery(`dental ${topClinicalTokens[0]}`);
  }

  // 3. Fallback clinical dentistry queries (only if specific queries didn't fill budget)
  addQuery("dental procedure");
  addQuery("dental examination");
  addQuery("dental clinic");
  addQuery("dentistry");

  return queries.slice(0, maxQ);
}

const GENERIC_STOCK_PHRASE_PATTERNS: RegExp[] = [
  /\bsmiling\b/i,
  /\bhappy\s+(family|patient|woman|man|couple|people|person)\b/i,
  /\bdentist\s+portrait\b/i,
  /\bportrait\s+of\b/i,
  /\breceptionist\b/i,
  /\bwaiting\s+room\b/i,
  /\boffice\s+lobby\b/i,
  /\bthumbs\s+up\b/i,
  /^(dental clinic|dentistry|dentist|tooth|teeth|doctor|medical)$/i,
];

export function isGenericStockImageQuery(query: string): boolean {
  const clean = String(query || "").trim().toLowerCase();
  if (clean.length < 5) return true;
  return GENERIC_STOCK_PHRASE_PATTERNS.some((re) => re.test(clean));
}

export function sanitizeClinicalImageQuery(raw: string): string | null {
  const cleaned = String(raw || "")
    .replace(/[^\w\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length < 5 || isGenericStockImageQuery(cleaned)) return null;
  return cleaned.slice(0, 80);
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(binary);
}

export async function generateSmartImageQueriesWithAi(params: {
  env: WorkerEnv;
  jobId: string;
  title: string;
  categoryName?: string;
  subcategory?: string;
  headings?: string[];
  references?: VerifiedReference[];
  maxFeaturedQueries?: number;
  adapterFactory?: AdapterFactory;
}): Promise<{
  usedAi: boolean;
  featuredQueries: string[];
  sectionQueries: Record<string, string[]>;
}> {
  const fallbackFeatured = buildImageSearchQueries({
    title: params.title,
    categoryName: params.categoryName,
    subcategory: params.subcategory,
    headings: params.headings,
    references: params.references,
    maxQueries: params.maxFeaturedQueries || 4,
  });

  try {
    const selection = await selectModelCandidatesForTask(params.env.DB, "image_query_generation", {
      workersAiAvailable: Boolean(params.env.AI || (params.env.CLOUDFLARE_ACCOUNT_ID && params.env.CLOUDFLARE_API_TOKEN)),
    }).catch(() => ({ candidates: [] as any[] }));

    if (!params.adapterFactory && (!selection.candidates || selection.candidates.length === 0)) {
      return { usedAi: false, featuredQueries: fallbackFeatured, sectionQueries: {} };
    }
    if (selection.candidates && selection.candidates.length === 0) {
      return { usedAi: false, featuredQueries: fallbackFeatured, sectionQueries: {} };
    }

    const headingsList = (params.headings || []).slice(0, 8);
    const sysPrompt = await composeLayeredSystemPrompt({
      db: params.env.DB,
      taskType: "image_query_generation",
      taskInstructions:
        "Translate the Persian dental article title and H2 section headings into 2 to 4 concrete, specific English clinical/anatomical/procedural image search queries per item (e.g., 'rubber dam isolation molar', 'MTA pulp capping radiograph', 'zirconia crown margin preparation'). " +
        "STRICTLY AVOID generic stock phrases such as 'smiling', 'happy family', 'dentist portrait', 'dental clinic', 'dentistry', 'waiting room'. " +
        "Return ONLY valid JSON: { \"featuredQueries\": string[], \"sectionQueries\": { [sectionHeading: string]: string[] } }.",
    });

    const refTitles = (params.references || [])
      .slice(0, 4)
      .map((r) => r.title)
      .filter(Boolean)
      .join(" | ");

    const res = await executeWithFailover<{
      featuredQueries?: string[];
      sectionQueries?: Record<string, string[]>;
    }>({
      env: params.env,
      taskType: "image_query_generation",
      jobId: params.jobId,
      structured: true,
      adapterFactory: params.adapterFactory,
      maxTotalDurationMs: 12_000,
      request: {
        systemPrompt: sysPrompt,
        userPrompt:
          `Article Title: ${params.title}\n` +
          `Category: ${params.categoryName || ""}\n` +
          `Subcategory: ${params.subcategory || ""}\n` +
          `H2 Headings: ${JSON.stringify(headingsList)}\n` +
          (refTitles ? `Reference Context: ${refTitles}` : ""),
        maxOutputTokens: 700,
      },
    });

    const out = res?.output;
    if (!out || typeof out !== "object") {
      return { usedAi: false, featuredQueries: fallbackFeatured, sectionQueries: {} };
    }

    const cleanList = (arr: unknown): string[] => {
      if (!Array.isArray(arr)) return [];
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const item of arr) {
        const s = sanitizeClinicalImageQuery(String(item || ""));
        if (!s) continue;
        const k = s.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        cleaned.push(s);
      }
      return cleaned;
    };

    const aiFeatured = cleanList(out.featuredQueries).slice(0, params.maxFeaturedQueries || 4);
    const mergedFeatured = Array.from(
      new Set([
        ...aiFeatured,
        ...fallbackFeatured.filter((q) => !isGenericStockImageQuery(q)),
        ...fallbackFeatured,
      ])
    ).slice(0, Math.max(2, params.maxFeaturedQueries || 4));

    const sectionQueries: Record<string, string[]> = {};
    if (out.sectionQueries && typeof out.sectionQueries === "object") {
      for (const [k, v] of Object.entries(out.sectionQueries)) {
        const cleanedSec = cleanList(v).slice(0, 4);
        if (cleanedSec.length > 0) {
          sectionQueries[String(k)] = cleanedSec;
        }
      }
    }

    return {
      usedAi: aiFeatured.length > 0 || Object.keys(sectionQueries).length > 0,
      featuredQueries: mergedFeatured,
      sectionQueries,
    };
  } catch {
    return { usedAi: false, featuredQueries: fallbackFeatured, sectionQueries: {} };
  }
}

async function readDailyImageUsageCount(
  db: D1DatabaseLike,
  kvKey: string,
  now = new Date()
): Promise<{ dateUtc: string; count: number }> {
  const dateUtc = now.toISOString().slice(0, 10);
  try {
    const row = await db
      .prepare("SELECT value_json FROM bot_kv_settings WHERE key = ?")
      .bind(kvKey)
      .first<{ value_json: string }>();
    if (row?.value_json) {
      const parsed = JSON.parse(row.value_json) as { dateUtc?: string; count?: number };
      if (parsed.dateUtc === dateUtc && Number.isFinite(Number(parsed.count))) {
        return { dateUtc, count: Math.max(0, Math.floor(Number(parsed.count))) };
      }
    }
  } catch {
    // fallback cleanly on fresh DBs without bot_kv_settings
  }
  return { dateUtc, count: 0 };
}

async function incrementDailyImageUsageCount(
  db: D1DatabaseLike,
  kvKey: string,
  now = new Date()
): Promise<number> {
  const cur = await readDailyImageUsageCount(db, kvKey, now);
  const nextCount = cur.count + 1;
  try {
    await db
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
      )
      .bind(kvKey, JSON.stringify({ dateUtc: cur.dateUtc, count: nextCount }))
      .run();
  } catch {
    // ignore missing KV table in unit tests
  }
  return nextCount;
}

function base64ToUint8Array(rawBase64: string): Uint8Array | null {
  try {
    const clean = String(rawBase64 || "").replace(/^data:[^;]+;base64,/i, "").trim();
    if (!clean) return null;
    const binStr = atob(clean);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function decodeWorkersAiBinaryOutput(raw: unknown): Promise<Uint8Array | null> {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (typeof (raw as { getReader?: unknown }).getReader === "function") {
    const reader = (raw as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return merged;
  }
  if (typeof (raw as { arrayBuffer?: unknown }).arrayBuffer === "function") {
    const buf = await (raw as Response).arrayBuffer();
    return new Uint8Array(buf);
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, any>;
    const b64 = typeof obj.image === "string" ? obj.image : typeof obj.result?.image === "string" ? obj.result.image : "";
    if (b64) return base64ToUint8Array(b64);
  }
  return null;
}

export async function generateFallbackImageWithWorkersAi(params: {
  env: WorkerEnv;
  jobId: string;
  title: string;
  queries: string[];
  sectionHeading?: string;
  hardMinWidth: number;
  hardMinHeight: number;
  maxDailyImages?: number;
  now?: Date;
  externalFetchFn?: typeof fetch;
  altFa?: string;
  captionFa?: string;
  onHeartbeat?: () => Promise<void>;
}): Promise<
  | {
      ok: true;
      data: ValidatedImageBinary;
      mediaId: string;
      dentalfyUrl: string;
      promptUsed: string;
      altText: string;
      caption: string;
      attributionNote: string;
    }
  | {
      ok: false;
      code: string;
      error: string;
    }
> {
  const hasBinding = Boolean(params.env.AI && typeof params.env.AI.run === "function");
  const accountId = String(params.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = String(params.env.CLOUDFLARE_API_TOKEN || "").trim();
  const hasRest = Boolean(accountId && apiToken);

  if (!hasBinding && !hasRest) {
    return {
      ok: false,
      code: "WORKERS_AI_UNAVAILABLE",
      error: "سرویس Workers AI برای تولید تصویر جایگزین پیکربندی نشده است.",
    };
  }

  const dailyCap = Math.max(0, params.maxDailyImages ?? DEFAULT_MAX_WORKERS_AI_IMAGES_PER_DAY);
  const now = params.now || new Date();
  const usage = await readDailyImageUsageCount(params.env.DB, WORKERS_AI_IMAGE_DAILY_USAGE_KV_KEY, now);
  if (usage.count >= dailyCap) {
    return {
      ok: false,
      code: "WORKERS_AI_DAILY_CAP_REACHED",
      error: `سقف روزانه تولید تصویر با هوش مصنوعی (${dailyCap} تصویر در روز) تکمیل شده است.`,
    };
  }

  const cleanTopicHint =
    params.queries.find((q) => q && !isGenericStockImageQuery(q)) ||
    params.queries[0] ||
    "clinical dentistry restorative procedure";
  const promptUsed =
    `Photorealistic clinical dental education photography depicting ${cleanTopicHint}, ` +
    "modern sterile dental clinic macro view, natural balanced lighting, sharp anatomical detail, no text, no watermark, no logo.";

  if (params.onHeartbeat) await params.onHeartbeat().catch(() => {});

  // Reserve/record daily usage slot immediately before calling CF Workers AI inference
  await incrementDailyImageUsageCount(params.env.DB, WORKERS_AI_IMAGE_DAILY_USAGE_KV_KEY, now);

  let rawOutput: unknown = null;
  try {
    if (hasBinding && params.env.AI) {
      rawOutput = await params.env.AI.run(WORKERS_AI_IMAGE_MODEL, {
        prompt: promptUsed,
        steps: 4,
      });
    } else {
      const fetchFn = params.externalFetchFn || globalThis.fetch;
      const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${WORKERS_AI_IMAGE_MODEL}`;
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: promptUsed, steps: 4 }),
      });
      if (!res.ok) {
        return {
          ok: false,
          code: `WORKERS_AI_HTTP_${res.status}`,
          error: `تولید تصویر با Workers AI با کد ${res.status} ناموفق بود.`,
        };
      }
      const ct = String(res.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("application/json")) {
        rawOutput = await res.json().catch(() => null);
      } else {
        rawOutput = res;
      }
    }
  } catch (err: any) {
    const msg = redactSensitiveString(String(err?.message || err || "Workers AI failed"));
    return {
      ok: false,
      code: /too many subrequests/i.test(msg) ? "CF_SUBREQUEST_LIMIT_HIT" : "WORKERS_AI_INFERENCE_FAILED",
      error: msg,
    };
  }

  const bytes = await decodeWorkersAiBinaryOutput(rawOutput);
  if (!bytes || bytes.byteLength === 0) {
    return {
      ok: false,
      code: "WORKERS_AI_EMPTY_IMAGE",
      error: "مدل تصویرساز Workers AI خروجی باینری معتبری برنگرداند.",
    };
  }

  const inspected = await inspectImageBinary(bytes, {
    hardMinWidth: Math.min(params.hardMinWidth, 512),
    hardMinHeight: Math.min(params.hardMinHeight, 420),
    titleHint: cleanTopicHint,
  });
  if (!inspected.ok) {
    return {
      ok: false,
      code: "WORKERS_AI_INVALID_IMAGE",
      error: inspected.error,
    };
  }

  const bin = inspected.data;
  const baseTitle =
    String(params.altFa || params.sectionHeading || params.title || "تصویر مقاله دندانپزشکی")
      .replace(/[\u200B-\u200F\uFEFF\u064B-\u065F\u0670]+/g, " ")
      .replace(/[\[\]|=<>{}\\?#%&"«»‘’“”'~^*()]+/g, " ")
      .replace(/[:;،؛]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 85) || "تصویر علمی دندانپزشکی";
  const uploadTitle = `${baseTitle} (${AI_GENERATED_IMAGE_CAPTION})`.slice(0, 110);

  let uploaded: { mediaId: string; url: string } | null = null;
  let lastErrCode = "WORKERS_AI_UPLOAD_FAILED";
  let lastErrMsg = "آپلود تصویر تولیدشده با هوش مصنوعی به دنتالفای ناموفق بود.";

  for (const mode of bin.mimeType === "image/webp" ? (["json"] as const) : (["json", "multipart"] as const)) {
    try {
      const up = await uploadDentalfyMedia(params.env, {
        bytes: bin.bytes,
        mimeType: bin.mimeType,
        fileName: bin.fileName,
        title: uploadTitle,
        sourceImageUrl: `workers-ai://${WORKERS_AI_IMAGE_MODEL}/${bin.sha256.slice(0, 12)}`,
        jobId: params.jobId,
        uploadMode: mode,
        asciiTitleFallback: mode === "multipart",
      });
      uploaded = { mediaId: up.mediaId, url: up.url };
      break;
    } catch (err: any) {
      lastErrMsg = redactSensitiveString(String(err?.message || err || lastErrMsg));
      if (/too many subrequests/i.test(lastErrMsg)) {
        lastErrCode = "CF_SUBREQUEST_LIMIT_HIT";
        break;
      }
      lastErrCode = err?.code ? `DENTALFY_IMAGE_${String(err.code).toUpperCase()}` : "WORKERS_AI_UPLOAD_FAILED";
      if (err?.code === "unauthorized" || err?.code === "forbidden") break;
    }
  }

  if (!uploaded) {
    return {
      ok: false,
      code: lastErrCode,
      error: lastErrMsg,
    };
  }

  const dentalfyBaseUrl = await resolveDentalfyBaseUrl(params.env);
  const urlCheck = validateUploadedDentalfyMediaUrl(uploaded.url, dentalfyBaseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: "IMAGE_URL_VALIDATION_FAILED",
      error: urlCheck.error,
    };
  }

  await recordImageUsageHistory(params.env.DB, {
    hashSha256: bin.sha256,
    sourceUrl: `workers-ai://${WORKERS_AI_IMAGE_MODEL}/${bin.sha256.slice(0, 12)}`,
    canonicalKeys: [`workers-ai:${bin.sha256.slice(0, 16)}`],
    sourceId: `flux-1-schnell:${bin.sha256.slice(0, 12)}`,
    sourceProvider: "workers_ai",
    dentalfyMediaId: uploaded.mediaId,
    dentalfyUrl: urlCheck.resolvedUrl,
    title: bin.fileName,
    jobId: params.jobId,
    usedAt: now.toISOString(),
  }).catch(() => {});

  const caption = params.captionFa
    ? `${params.captionFa.trim()} — ${AI_GENERATED_IMAGE_CAPTION}`
    : AI_GENERATED_IMAGE_CAPTION;
  const altText = `${params.altFa || params.sectionHeading || params.title} — ${AI_GENERATED_IMAGE_CAPTION}`;

  await recordActivityLog(params.env.DB, {
    severity: "SUCCESS",
    category: "image",
    action: "workers_ai_image_generated",
    description: `تصویر جایگزین با مدل Workers AI (${WORKERS_AI_IMAGE_MODEL}) ساخته و در دنتالفای آپلود شد (${AI_GENERATED_IMAGE_CAPTION}).`,
    status: "success",
    jobId: params.jobId,
    details: {
      model: WORKERS_AI_IMAGE_MODEL,
      dentalfyMediaId: uploaded.mediaId,
      dentalfyUrl: urlCheck.resolvedUrl,
      width: bin.width,
      height: bin.height,
      caption,
    },
  }).catch(() => {});

  return {
    ok: true,
    data: bin,
    mediaId: uploaded.mediaId,
    dentalfyUrl: urlCheck.resolvedUrl,
    promptUsed,
    altText,
    caption,
    attributionNote: AI_GENERATED_IMAGE_CAPTION,
  };
}

export async function evaluateImageRelevanceWithVision(params: {
  env: WorkerEnv;
  jobId: string;
  topicTitle: string;
  sectionHeading?: string;
  candidateTitle: string;
  queryUsed: string;
  binary: ValidatedImageBinary;
  adapterFactory?: AdapterFactory;
  maxVisionChecksPerDay?: number;
  now?: Date;
}): Promise<{ checked: boolean; accepted: boolean; confidence?: number; reason?: string }> {
  try {
    const dailyCap = Math.max(0, params.maxVisionChecksPerDay ?? DEFAULT_MAX_VISION_CHECKS_PER_DAY);
    const now = params.now || new Date();
    const usage = await readDailyImageUsageCount(params.env.DB, IMAGE_VISION_DAILY_USAGE_KV_KEY, now);
    if (usage.count >= dailyCap) {
      return { checked: false, accepted: true, reason: "vision_daily_cap_deterministic_fallback" };
    }

    const selection = await selectModelCandidatesForTask(params.env.DB, "image_relevance_check", {
      workersAiAvailable: Boolean(params.env.AI || (params.env.CLOUDFLARE_ACCOUNT_ID && params.env.CLOUDFLARE_API_TOKEN)),
    }).catch(() => ({ candidates: [] as any[] }));

    if (!selection.candidates || selection.candidates.length === 0) {
      return { checked: false, accepted: true, reason: "no_vision_model_available" };
    }

    await incrementDailyImageUsageCount(params.env.DB, IMAGE_VISION_DAILY_USAGE_KV_KEY, now);

    const base64 = uint8ToBase64(params.binary.bytes);
    const sysPrompt =
      "You are a dental editorial visual reviewer. Inspect the attached clinical/educational image and decide whether it is clinically appropriate and visually relevant to the target dental topic/section (reject unrelated lifestyle portraits, happy smiling stock families, clinic reception lobbies, watermarks, or off-topic scenes). " +
      'Return ONLY JSON: { "relevant": boolean, "confidence": number (0..1), "reason": string }.';

    const res = await executeWithFailover<{
      relevant?: boolean;
      confidence?: number;
      reason?: string;
    }>({
      env: params.env,
      taskType: "image_relevance_check",
      jobId: params.jobId,
      structured: true,
      adapterFactory: params.adapterFactory,
      maxTotalDurationMs: 10_000,
      request: {
        systemPrompt: sysPrompt,
        userPrompt:
          `Article Title: ${params.topicTitle}\n` +
          (params.sectionHeading ? `Section Heading: ${params.sectionHeading}\n` : "") +
          `Search Query: ${params.queryUsed}\n` +
          `Candidate Description: ${params.candidateTitle}`,
        images: [{ base64, mimeType: params.binary.mimeType }],
        maxOutputTokens: 250,
      },
    });

    const out = res?.output;
    if (!out || typeof out.relevant !== "boolean") {
      return { checked: false, accepted: true, reason: "vision_unstructured_fallback" };
    }

    const confidence = typeof out.confidence === "number" ? out.confidence : 0.8;
    const accepted = out.relevant || confidence < 0.55;
    return {
      checked: true,
      accepted,
      confidence,
      reason: out.reason ? String(out.reason).slice(0, 160) : undefined,
    };
  } catch {
    return { checked: false, accepted: true, reason: "vision_check_skipped_fallback" };
  }
}

export function scoreImageCandidate(
  candidate: Omit<ImageCandidate, "relevanceScore">,
  searchContext: {
    queries: string[];
    preferredMinWidth: number;
    preferredMinHeight: number;
    hardMinWidth: number;
    hardMinHeight: number;
  }
): { accepted: boolean; score: number; rejectReason?: string } {
  // 1. Safe HTTPS public URL check
  const urlCheck = isSafePublicHttpsUrl(candidate.directUrl);
  if (!urlCheck.ok) {
    return { accepted: false, score: -100, rejectReason: urlCheck.reason };
  }

  // 2. License check
  if (!isAllowedCommercialLicense(candidate.licenseCode, candidate.licenseUrl)) {
    return {
      accepted: false,
      score: -100,
      rejectReason: `Disallowed or unverified license (${candidate.licenseCode || "none"})`,
    };
  }

  // 3. Disallow SVG / GIF / TIFF / stock watermarks / UI icons / nonsense titles
  const lowerUrl = candidate.directUrl.toLowerCase();
  const lowerTitle = String(candidate.title || "").trim().toLowerCase();
  const lowerMime = String(candidate.mimeType || "").toLowerCase();
  const lowerTags = (candidate.tags || []).join(" ").toLowerCase();
  const allText = `${lowerTitle} ${lowerUrl} ${lowerTags}`;

  if (lowerTitle.replace(/[^a-z0-9\u0600-\u06ff]+/gi, "").length < 3) {
    return { accepted: false, score: -100, rejectReason: "Candidate title lacks meaningful description" };
  }

  if (
    lowerMime.includes("svg") ||
    lowerMime.includes("gif") ||
    lowerMime.includes("tiff") ||
    lowerMime.includes("bmp") ||
    lowerMime.includes("html") ||
    /\.(svg|gif|bmp|ico|pdf|html|tif|tiff|xcf)(\?|$)/i.test(lowerUrl)
  ) {
    return { accepted: false, score: -100, rejectReason: "Unsupported image format (SVG/GIF/TIFF/HTML)" };
  }

  for (const banned of BANNED_STOCK_OR_UI_TOKENS) {
    if (allText.includes(banned)) {
      return { accepted: false, score: -100, rejectReason: `Contains banned watermark/non-photo marker (${banned})` };
    }
  }

  // 4. Dimension & aspect constraints (when provider returns dimensions)
  const w = Number(candidate.width || 0);
  const h = Number(candidate.height || 0);
  if (w > 0 && h > 0) {
    if (w < searchContext.hardMinWidth || h < searchContext.hardMinHeight) {
      return { accepted: false, score: -50, rejectReason: `Below minimum dimensions (${w}x${h})` };
    }
    const ratio = w / h;
    if (ratio < 0.9 || ratio > 3.2) {
      return { accepted: false, score: -40, rejectReason: `Unsuitable aspect ratio (${ratio.toFixed(2)})` };
    }
  }

  // 5. Semantic relevance scoring
  let score = 0;
  const queryTerms = new Set(
    searchContext.queries
      .join(" ")
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !QUERY_STOPWORDS.has(t))
  );

  let matchedQueryTokens = 0;
  for (const term of queryTerms) {
    if (allText.includes(term)) {
      matchedQueryTokens++;
      score += 18;
    }
  }

  let matchedDentalDomain = 0;
  for (const dkw of DENTAL_DOMAIN_KEYWORDS) {
    if (allText.includes(dkw)) {
      matchedDentalDomain++;
      score += 12;
    }
  }

  // Require at least one clinical/dental/query anchor so totally unrelated photos never slip through
  if (matchedQueryTokens === 0 && matchedDentalDomain === 0) {
    return { accepted: false, score: -20, rejectReason: "Lacks dental/clinical relevance in title or tags" };
  }

  // Penalize generic portrait / military / historical / office lifestyle fluff
  for (const fluff of OFF_TOPIC_PORTRAIT_TOKENS) {
    if (allText.includes(fluff)) {
      score -= 35;
    }
  }

  // Prefer direct reliable image CDNs over Flickr (which frequently returns 403/429 to automated fetchers)
  if (
    lowerUrl.includes("upload.wikimedia.org") ||
    lowerUrl.includes("thumb.wikimedia.org") ||
    lowerUrl.includes("images.unsplash.com") ||
    lowerUrl.includes("images.pexels.com") ||
    lowerUrl.includes("cdn.pixabay.com")
  ) {
    score += 15;
  } else if (lowerUrl.includes("staticflickr.com")) {
    score -= 15;
  }

  // Prefer JPEG/PNG over WebP and compact sizes for fast, reliable Vercel/Cloudinary uploads
  if (lowerMime.includes("jpeg") || lowerMime.includes("jpg") || lowerMime.includes("png")) {
    score += 10;
  } else if (lowerMime.includes("webp")) {
    score -= 10;
  }
  const knownBytes = Number(candidate.sizeBytes || 0);
  if (knownBytes > 0) {
    if (knownBytes <= 750_000) score += 15;
    else if (knownBytes > 1_100_000) score -= 25;
  }

  // Resolution & landscape bonuses
  if (w >= searchContext.preferredMinWidth && h >= searchContext.preferredMinHeight) {
    score += 20;
  }
  if (w > 0 && h > 0) {
    const ratio = w / h;
    if (ratio >= 1.25 && ratio <= 2.1) score += 15;
    else if (ratio > 1.0) score += 6;
  }

  if (score <= 0) {
    return { accepted: false, score, rejectReason: "Candidate relevance score too low after penalties" };
  }

  return { accepted: true, score };
}

export async function searchOpenverseCandidates(
  query: string,
  fetchFn: typeof fetch = globalThis.fetch
): Promise<Omit<ImageCandidate, "relevanceScore">[]> {
  const url = new URL("https://api.openverse.org/v1/images/");
  url.searchParams.set("q", query);
  url.searchParams.set("license_type", "commercial");
  url.searchParams.set("page_size", "20");
  url.searchParams.set("mature", "false");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": DENTALFY_BOT_USER_AGENT,
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => null)) as { results?: Array<Record<string, any>> } | null;
    if (!data || !Array.isArray(data.results)) return [];

    return data.results
      .filter((r) => typeof r?.url === "string" && r.url.startsWith("https://"))
      .map((r) => ({
        provider: "openverse" as const,
        id: String(r.id || r.url),
        title: String(r.title || query),
        directUrl: String(r.url),
        landingUrl: typeof r.foreign_landing_url === "string" ? r.foreign_landing_url : undefined,
        width: Number(r.width || 0) || undefined,
        height: Number(r.height || 0) || undefined,
        mimeType: typeof r.filetype === "string" && r.filetype ? `image/${r.filetype.replace(/^\./, "")}` : undefined,
        sizeBytes: Number(r.filesize || 0) || undefined,
        licenseCode: String(r.license || "").toUpperCase(),
        licenseUrl: typeof r.license_url === "string" ? r.license_url : undefined,
        creator: typeof r.creator === "string" ? r.creator : undefined,
        creatorUrl: typeof r.creator_url === "string" ? r.creator_url : undefined,
        tags: Array.isArray(r.tags)
          ? r.tags.map((t: any) => String(t?.name || t || "")).filter(Boolean)
          : [],
        queryUsed: query,
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function searchWikimediaCandidates(
  query: string,
  maxDownloadBytes: number,
  fetchFn: typeof fetch = globalThis.fetch
): Promise<Omit<ImageCandidate, "relevanceScore">[]> {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrnamespace", "6");
  url.searchParams.set("gsrsearch", `${query} filetype:bitmap`);
  url.searchParams.set("gsrlimit", "15");
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "url|size|mime|extmetadata");
  url.searchParams.set("iiurlwidth", "1280");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": DENTALFY_BOT_USER_AGENT,
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => null)) as { query?: { pages?: Record<string, any> } } | null;
    const pages = data?.query?.pages;
    if (!pages || typeof pages !== "object") return [];

    const out: Omit<ImageCandidate, "relevanceScore">[] = [];
    for (const page of Object.values(pages)) {
      const ii = Array.isArray(page?.imageinfo) ? page.imageinfo[0] : null;
      if (!ii || typeof ii.url !== "string") continue;
      const ext = ii.extmetadata || {};
      const licenseShort = String(ext.LicenseShortName?.value || "").replace(/<[^>]+>/g, "").trim();
      const licenseUrl = String(ext.LicenseUrl?.value || "").replace(/<[^>]+>/g, "").trim();
      const artist = String(ext.Artist?.value || "").replace(/<[^>]+>/g, "").trim();
      const desc = String(ext.ImageDescription?.value || "").replace(/<[^>]+>/g, "").trim();
      const origSize = Number(ii.size || 0);
      const origW = Number(ii.width || 0);
      const origH = Number(ii.height || 0);
      const origMime = String(ii.mime || "").toLowerCase();
      const hasSafeThumb = typeof ii.thumburl === "string" && ii.thumburl.startsWith("https://");
      const origIsUnsupportedRaster =
        origMime.includes("tiff") || origMime.includes("bmp") || origMime.includes("xcf");

      if (origIsUnsupportedRaster && !hasSafeThumb) continue;

      // Prefer 1200px thumbnail whenever original exceeds 600 KB or 1400px width, or is TIFF/BMP (keeps upload fast & well under Vercel/Cloudinary caps)
      const preferThumb =
        hasSafeThumb &&
        (origIsUnsupportedRaster || origSize > Math.min(600_000, maxDownloadBytes) || origW > 1400 || origH > 1000);

      const chosenUrl = preferThumb ? String(ii.thumburl) : String(ii.url);
      const fallbackUrl =
        preferThumb && !origIsUnsupportedRaster && origSize > 0 && origSize <= maxDownloadBytes
          ? String(ii.url)
          : !preferThumb && hasSafeThumb
          ? String(ii.thumburl)
          : undefined;
      const chosenW = preferThumb ? Number(ii.thumbwidth || origW || 0) : origW;
      const chosenH = preferThumb ? Number(ii.thumbheight || origH || 0) : origH;
      const effectiveMime = preferThumb
        ? chosenUrl.toLowerCase().includes(".png")
          ? "image/png"
          : "image/jpeg"
        : origMime || undefined;
      const titleClean = String(page.title || "")
        .replace(/^File:/i, "")
        .replace(/\.[a-z0-9]+$/i, "")
        .replace(/[_-]+/g, " ");

      out.push({
        provider: "wikimedia",
        id: String(page.pageid || chosenUrl),
        title: desc ? `${titleClean} ${desc.slice(0, 140)}` : titleClean,
        directUrl: chosenUrl,
        fallbackUrl,
        landingUrl: typeof ii.descriptionurl === "string" ? ii.descriptionurl : undefined,
        width: chosenW || undefined,
        height: chosenH || undefined,
        mimeType: effectiveMime,
        sizeBytes: preferThumb ? undefined : origSize || undefined,
        licenseCode: licenseShort,
        licenseUrl: licenseUrl || undefined,
        creator: artist || undefined,
        tags: titleClean.split(/\s+/).filter(Boolean),
        queryUsed: query,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function searchUnsplashCandidates(
  query: string,
  accessKey: string,
  fetchFn: typeof fetch = globalThis.fetch
): Promise<Omit<ImageCandidate, "relevanceScore">[]> {
  if (!accessKey) return [];
  const url = new URL("https://api.unsplash.com/search/photos");
  url.searchParams.set("query", query);
  url.searchParams.set("orientation", "landscape");
  url.searchParams.set("per_page", "10");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Client-ID ${accessKey}`,
        "User-Agent": DENTALFY_BOT_USER_AGENT,
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => null)) as { results?: Array<Record<string, any>> } | null;
    if (!data || !Array.isArray(data.results)) return [];
    return data.results
      .filter((r) => typeof r?.urls?.regular === "string")
      .map((r) => ({
        provider: "unsplash" as const,
        id: String(r.id || r.urls.regular),
        title: String(r.alt_description || r.description || query),
        directUrl: String(r.urls.regular),
        fallbackUrl: typeof r.urls?.small === "string" && r.urls.small !== r.urls.regular ? String(r.urls.small) : undefined,
        landingUrl: typeof r.links?.html === "string" ? r.links.html : undefined,
        width: Number(r.width || 0) || undefined,
        height: Number(r.height || 0) || undefined,
        mimeType: "image/jpeg",
        licenseCode: "Unsplash License",
        licenseUrl: "https://unsplash.com/license",
        creator: typeof r.user?.name === "string" ? r.user.name : undefined,
        creatorUrl: typeof r.user?.links?.html === "string" ? r.user.links.html : undefined,
        tags: Array.isArray(r.tags) ? r.tags.map((t: any) => String(t?.title || "")).filter(Boolean) : [],
        queryUsed: query,
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function searchPexelsCandidates(
  query: string,
  apiKey: string,
  fetchFn: typeof fetch = globalThis.fetch
): Promise<Omit<ImageCandidate, "relevanceScore">[]> {
  if (!apiKey) return [];
  const url = new URL("https://api.pexels.com/v1/search");
  url.searchParams.set("query", query);
  url.searchParams.set("orientation", "landscape");
  url.searchParams.set("per_page", "10");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: apiKey,
        "User-Agent": DENTALFY_BOT_USER_AGENT,
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => null)) as { photos?: Array<Record<string, any>> } | null;
    if (!data || !Array.isArray(data.photos)) return [];
    return data.photos
      .filter((r) => typeof r?.src?.large === "string" || typeof r?.src?.large2x === "string")
      .map((r) => {
        const primaryUrl = String(r.src.large || r.src.large2x);
        const altUrl =
          typeof r.src?.medium === "string" && r.src.medium !== primaryUrl
            ? String(r.src.medium)
            : typeof r.src?.large2x === "string" && r.src.large2x !== primaryUrl
            ? String(r.src.large2x)
            : undefined;
        return {
          provider: "pexels" as const,
          id: String(r.id || r.url),
          title: String(r.alt || query),
          directUrl: primaryUrl,
          fallbackUrl: altUrl,
          landingUrl: typeof r.url === "string" ? r.url : undefined,
          width: Number(r.width || 0) || undefined,
          height: Number(r.height || 0) || undefined,
          mimeType: "image/jpeg",
          licenseCode: "Pexels License",
          licenseUrl: "https://www.pexels.com/license/",
          creator: typeof r.photographer === "string" ? r.photographer : undefined,
          creatorUrl: typeof r.photographer_url === "string" ? r.photographer_url : undefined,
          queryUsed: query,
        };
      });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function searchPixabayCandidates(
  query: string,
  apiKey: string,
  fetchFn: typeof fetch = globalThis.fetch
): Promise<Omit<ImageCandidate, "relevanceScore">[]> {
  if (!apiKey) return [];
  const url = new URL("https://pixabay.com/api/");
  url.searchParams.set("key", apiKey);
  url.searchParams.set("q", query);
  url.searchParams.set("image_type", "photo");
  url.searchParams.set("orientation", "horizontal");
  url.searchParams.set("safesearch", "true");
  url.searchParams.set("per_page", "10");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": DENTALFY_BOT_USER_AGENT,
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => null)) as { hits?: Array<Record<string, any>> } | null;
    if (!data || !Array.isArray(data.hits)) return [];
    return data.hits
      .filter((r) => typeof r?.largeImageURL === "string")
      .map((r) => ({
        provider: "pixabay" as const,
        id: String(r.id || r.largeImageURL),
        title: String(r.tags || query),
        directUrl: String(r.largeImageURL),
        landingUrl: typeof r.pageURL === "string" ? r.pageURL : undefined,
        width: Number(r.imageWidth || 0) || undefined,
        height: Number(r.imageHeight || 0) || undefined,
        mimeType: "image/jpeg",
        licenseCode: "Pixabay License",
        licenseUrl: "https://pixabay.com/service/license-summary/",
        creator: typeof r.user === "string" ? r.user : undefined,
        tags: typeof r.tags === "string" ? r.tags.split(",").map((s: string) => s.trim()).filter(Boolean) : [],
        queryUsed: query,
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  // Verify PNG signature 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const chunkType = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunkType !== "IHDR") return null;
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return null;
  }
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    // Standalone markers without length
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      continue;
    }
    if (offset + 1 >= bytes.length) break;
    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2) break;
    // Start of Frame markers (baseline, extended sequential, progressive, lossless)
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 6 < bytes.length) {
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += segLen;
  }
  return null;
}

function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== "RIFF" || webp !== "WEBP") return null;

  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === "VP8 " && bytes.length >= 30) {
    // Keyframe start code 9D 01 2A at byte 23
    if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = readUint16LE(bytes, 26) & 0x3fff;
      const height = readUint16LE(bytes, 28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
  } else if (chunk === "VP8L" && bytes.length >= 25) {
    if (bytes[20] === 0x2f) {
      const b0 = bytes[21];
      const b1 = bytes[22];
      const b2 = bytes[23];
      const b3 = bytes[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (width > 0 && height > 0) return { width, height };
    }
  } else if (chunk === "VP8X" && bytes.length >= 30) {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

export async function inspectImageBinary(
  bytes: Uint8Array,
  options: {
    hardMinWidth: number;
    hardMinHeight: number;
    titleHint?: string;
  }
): Promise<{ ok: true; data: ValidatedImageBinary } | { ok: false; error: string }> {
  if (!bytes || bytes.length === 0) {
    return { ok: false, error: "Downloaded file is empty (0 bytes)" };
  }

  // Reject HTML / SVG / XML / JS masquerading as an image before size check
  const headText = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.min(512, bytes.length)))
    .trimStart()
    .toLowerCase();
  if (
    headText.startsWith("<html") ||
    headText.startsWith("<!doctype") ||
    headText.startsWith("<svg") ||
    headText.startsWith("<?xml") ||
    headText.startsWith("<script") ||
    headText.startsWith("{")
  ) {
    return { ok: false, error: "Downloaded payload is HTML/XML/SVG/JSON text instead of binary image" };
  }

  if (bytes.length < 256) {
    return { ok: false, error: `Downloaded file too small (${bytes.length} bytes)` };
  }

  let mimeType: "image/jpeg" | "image/png" | "image/webp" | null = null;
  let extension: "jpg" | "png" | "webp" | null = null;
  let dims: { width: number; height: number } | null = null;

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    mimeType = "image/jpeg";
    extension = "jpg";
    dims = parseJpegDimensions(bytes);
  } else if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    mimeType = "image/png";
    extension = "png";
    dims = parsePngDimensions(bytes);
  } else if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    mimeType = "image/webp";
    extension = "webp";
    dims = parseWebpDimensions(bytes);
  } else {
    return { ok: false, error: "Unsupported or corrupted image signature (expected JPEG, PNG, or WebP)" };
  }

  if (!dims) {
    return { ok: false, error: `Could not read valid ${mimeType} dimensions from image header` };
  }

  // Verify binary completeness for real downloaded images (>= 4 KB) so truncated streams never reach Cloudinary
  if (bytes.length >= 4096) {
    const tailStart = Math.max(0, bytes.length - 256);
    if (mimeType === "image/jpeg") {
      let hasEoi = false;
      for (let i = tailStart; i < bytes.length - 1; i++) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
          hasEoi = true;
          break;
        }
      }
      if (!hasEoi) {
        return { ok: false, error: "Truncated or corrupted JPEG image (missing EOI marker)" };
      }
    } else if (mimeType === "image/png") {
      let hasIend = false;
      const pngTailStart = Math.max(0, bytes.length - 64);
      for (let i = pngTailStart; i <= bytes.length - 4; i++) {
        if (bytes[i] === 0x49 && bytes[i + 1] === 0x45 && bytes[i + 2] === 0x4e && bytes[i + 3] === 0x44) {
          hasIend = true;
          break;
        }
      }
      if (!hasIend) {
        return { ok: false, error: "Truncated or corrupted PNG image (missing IEND chunk)" };
      }
    }
  }

  if (dims.width < options.hardMinWidth || dims.height < options.hardMinHeight) {
    return {
      ok: false,
      error: `Image dimensions ${dims.width}x${dims.height} below minimum ${options.hardMinWidth}x${options.hardMinHeight}`,
    };
  }
  if (dims.height > dims.width * 1.15) {
    return {
      ok: false,
      error: `Image orientation unsuitable for article cover (${dims.width}x${dims.height})`,
    };
  }

  const sha256 = await sha256Hex(bytes);
  const safeSlug = String(options.titleHint || "dental-article")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "dental-article";

  return {
    ok: true,
    data: {
      bytes,
      mimeType,
      extension,
      width: dims.width,
      height: dims.height,
      sizeBytes: bytes.length,
      sha256,
      fileName: `dentalfy-${safeSlug}-${sha256.slice(0, 8)}.${extension}`,
    },
  };
}

async function readResponseBytesWithCap(
  res: Response,
  maxBytes: number
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }> {
  const lenHeader = res.headers.get("content-length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, error: `Content-Length ${declared} exceeds max limit ${maxBytes} bytes` };
    }
  }

  if (!res.body) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      return { ok: false, error: `Downloaded file exceeds max limit ${maxBytes} bytes` };
    }
    return { ok: true, bytes: new Uint8Array(ab) };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel("Exceeded maxDownloadBytes").catch(() => {});
          return { ok: false, error: `Streamed image exceeded max limit ${maxBytes} bytes` };
        }
        chunks.push(value);
      }
    }
  } catch (err: any) {
    return { ok: false, error: redactSensitiveString(String(err?.message || "Failed reading image stream")) };
  }

  const isUncompressed = !res.headers.get("content-encoding");
  const declaredLen = lenHeader ? Number(lenHeader) : 0;
  if (isUncompressed && Number.isFinite(declaredLen) && declaredLen > 0 && total < declaredLen) {
    return {
      ok: false,
      error: `Truncated image download (${total} of ${declaredLen} bytes received)`,
    };
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

export async function downloadAndValidateImageBinary(
  imageUrl: string,
  options: {
    maxDownloadBytes: number;
    hardMinWidth: number;
    hardMinHeight: number;
    titleHint?: string;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  }
): Promise<{ ok: true; data: ValidatedImageBinary; finalUrl: string } | { ok: false; error: string }> {
  const fetchFn = options.fetchFn || globalThis.fetch;
  let currentUrl = imageUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const urlCheck = isSafePublicHttpsUrl(currentUrl);
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.reason };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs || 15_000);
    let res: Response;
    try {
      res = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "image/webp,image/png,image/jpeg,image/*;q=0.8",
          "User-Agent": DENTALFY_BOT_USER_AGENT,
        },
        signal: controller.signal,
      });
    } catch (err: any) {
      clearTimeout(timer);
      const msg = redactSensitiveString(String(err?.message || err || "Image download failed"));
      return { ok: false, error: msg };
    }

    if (res.status >= 300 && res.status < 400) {
      clearTimeout(timer);
      const loc = res.headers.get("location");
      if (!loc) {
        return { ok: false, error: `Redirect HTTP ${res.status} missing Location header` };
      }
      if (hop === MAX_REDIRECT_HOPS) {
        return { ok: false, error: "Too many redirects while downloading image" };
      }
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return { ok: false, error: "Invalid redirect Location URL" };
      }
      continue;
    }

    if (!res.ok) {
      clearTimeout(timer);
      return { ok: false, error: `Image server returned HTTP ${res.status}` };
    }

    const ct = String(res.headers.get("content-type") || "").toLowerCase();
    if (
      ct &&
      (ct.includes("text/html") ||
        ct.includes("application/xhtml") ||
        ct.includes("image/svg") ||
        ct.includes("text/xml") ||
        ct.includes("application/xml") ||
        ct.includes("application/javascript") ||
        ct.includes("application/json") ||
        ct.includes("text/plain"))
    ) {
      clearTimeout(timer);
      return { ok: false, error: `Rejected non-raster Content-Type: ${ct}` };
    }

    const readRes = await readResponseBytesWithCap(res, options.maxDownloadBytes);
    clearTimeout(timer);
    if (!readRes.ok) {
      return { ok: false, error: readRes.error };
    }

    const inspected = await inspectImageBinary(readRes.bytes, {
      hardMinWidth: options.hardMinWidth,
      hardMinHeight: options.hardMinHeight,
      titleHint: options.titleHint,
    });
    if (!inspected.ok) {
      return { ok: false, error: inspected.error };
    }

    return { ok: true, data: inspected.data, finalUrl: currentUrl };
  }

  return { ok: false, error: "Exceeded redirect hop limit" };
}

function formatAttributionNote(candidate: ImageCandidate): string {
  const parts: string[] = [];
  if (candidate.creator) parts.push(`Image credit: ${candidate.creator}`);
  if (candidate.licenseCode) parts.push(`License: ${candidate.licenseCode}`);
  if (candidate.provider) parts.push(`Source: ${candidate.provider}`);
  return parts.join(" · ");
}

export async function acquireAndUploadFeaturedImage(params: {
  env: WorkerEnv;
  jobId: string;
  title: string;
  categoryName?: string;
  subcategory?: string;
  angle?: string;
  summary?: string;
  headings?: string[];
  tags?: string[];
  seoKeywords?: string[];
  references?: VerifiedReference[];
  enableImages?: boolean;
  ignoreExistingSameJobImage?: boolean;
  maxDurationMs?: number;
  onHeartbeat?: () => Promise<void>;
  externalFetchFn?: typeof fetch;
  aiQueries?: string[];
  adapterFactory?: AdapterFactory;
  skipPreflightCheck?: boolean;
  excludeHashes?: Iterable<string>;
  excludeUrls?: Iterable<string>;
  enableVisionCheck?: boolean;
  maxVisionChecksPerDay?: number;
  enableWorkersAiFallback?: boolean;
  maxWorkersAiImagesPerDay?: number;
  now?: Date;
}): Promise<ImageWorkflowResult> {
  const startMs = Date.now();
  const workflowDeadlineMs = startMs + Math.max(4_000, params.maxDurationMs ?? 16_000);
  const timeRemainingMs = () => Math.max(0, workflowDeadlineMs - Date.now());
  const db = params.env.DB;
  const rawExternalFetch = params.externalFetchFn || globalThis.fetch;
  let externalFetchesUsed = 0;
  let subrequestLimitHit = false;

  const externalFetch: typeof fetch = async (input, init) => {
    if (subrequestLimitHit || externalFetchesUsed >= MAX_EXTERNAL_IMAGE_FETCHES) {
      throw new Error("IMAGE_SUBREQUEST_BUDGET_REACHED");
    }
    externalFetchesUsed++;
    try {
      return await rawExternalFetch(input, init);
    } catch (err: any) {
      const msg = String(err?.message || err || "");
      if (/too many subrequests/i.test(msg)) {
        subrequestLimitHit = true;
      }
      throw err;
    }
  };
  const remainingExternalFetches = () =>
    subrequestLimitHit ? 0 : Math.max(0, MAX_EXTERNAL_IMAGE_FETCHES - externalFetchesUsed);

  const { settings, keys } = await loadImageWorkflowSettings(params.env);
  const enabled = params.enableImages !== false && settings.enabled;
  if (!enabled) {
    return {
      status: "disabled",
      enabled: false,
      queriesUsed: [],
      candidatesFound: 0,
      candidatesEvaluated: 0,
      dentalfyUrl: "",
      attempts: 0,
      durationMs: Date.now() - startMs,
      providerDiagnostics: [],
    };
  }

  let preflightResult: MediaUploadPreflightResult | undefined;
  if (!params.skipPreflightCheck) {
    preflightResult = await checkDentalfyMediaUploadPreflight(params.env);
    if (!preflightResult.canUpload) {
      await recordActivityLog(db, {
        severity: settings.failurePolicy === "fail_job" ? "ERROR" : "WARNING",
        category: "image",
        action: "media_preflight_failed",
        description: preflightResult.message,
        status: settings.failurePolicy === "fail_job" ? "failed" : "warning",
        jobId: params.jobId,
        errorCode: preflightResult.errorCode || "MEDIA_PREFLIGHT_FAILED",
        details: { preflight: preflightResult },
      }).catch(() => {});
      return {
        status: "failed",
        enabled: true,
        queriesUsed: [],
        candidatesFound: 0,
        candidatesEvaluated: 0,
        dentalfyUrl: "",
        attempts: 0,
        durationMs: Date.now() - startMs,
        errorCode: preflightResult.errorCode || "MEDIA_PREFLIGHT_FAILED",
        errorMessage: preflightResult.message,
        preflight: preflightResult,
        providerDiagnostics: [],
      };
    }
  }

  const diagMap = new Map<ImageProviderName, ProviderImageDiagnostics>();
  const ensureProviderDiag = (provider: ImageProviderName): ProviderImageDiagnostics => {
    let d = diagMap.get(provider);
    if (!d) {
      d = {
        provider,
        queriesUsed: [],
        candidatesFound: 0,
        rejectedCount: 0,
        rejectionReasons: [],
        downloadErrors: [],
        uploadErrors: [],
        succeededCount: 0,
      };
      diagMap.set(provider, d);
    }
    return d;
  };
  const pushReason = (arr: string[], msg: string, cap = 6) => {
    const clean = redactSensitiveString(msg).slice(0, 180);
    if (clean && !arr.includes(clean) && arr.length < cap) arr.push(clean);
  };
  const getProviderDiagnosticsList = (): ProviderImageDiagnostics[] => Array.from(diagMap.values());

  const fallbackQueries = buildImageSearchQueries({
    title: params.title,
    categoryName: params.categoryName,
    subcategory: params.subcategory,
    angle: params.angle,
    summary: params.summary,
    headings: params.headings,
    tags: params.tags,
    seoKeywords: params.seoKeywords,
    references: params.references,
    maxQueries: settings.maxSearchQueries,
  });

  const cleanAiQueries = (params.aiQueries || [])
    .map((q) => sanitizeClinicalImageQuery(q))
    .filter((q): q is string => Boolean(q));
  const queries = Array.from(
    new Set([
      ...cleanAiQueries,
      ...fallbackQueries.filter((q) => !isGenericStockImageQuery(q)),
      ...fallbackQueries,
    ])
  ).slice(0, settings.maxSearchQueries);

  await recordActivityLog(db, {
    severity: "INFO",
    category: "image",
    action: "image_search_started",
    description: `جستجوی تصویر شاخص مرتبط برای مقاله «${params.title}» آغاز شد.`,
    status: "info",
    jobId: params.jobId,
    details: { queries },
  }).catch(() => {});

  // Load D1 image history + previous job_steps + live Dentalfy Media Library (only 1 Dentalfy subrequest)
  const [history, stepHistory, dentalfyMedia, dentalfyBaseUrl] = await Promise.all([
    loadImageUsageHistory(db),
    loadHistoricalStepImageEntries(db),
    fetchDentalfyMediaLibrary(params.env).catch(() => []),
    resolveDentalfyBaseUrl(params.env),
  ]);

  // If this exact job already has a recorded uploaded Dentalfy image (e.g., retry during submission), reuse it cleanly
  const sameJobHistory = params.ignoreExistingSameJobImage
    ? undefined
    : history.find((h) => h.jobId === params.jobId && h.dentalfyUrl) ||
      stepHistory.find((s) => s.jobId === params.jobId && s.dentalfyUrl);
  if (sameJobHistory && sameJobHistory.dentalfyUrl) {
    const sameSourceUrl = "sourceUrl" in sameJobHistory ? sameJobHistory.sourceUrl : sameJobHistory.selectedSourceUrl;
    const sameProvider = "sourceProvider" in sameJobHistory ? sameJobHistory.sourceProvider : sameJobHistory.selectedProvider;
    const sameSourceId = "sourceId" in sameJobHistory ? sameJobHistory.sourceId : sameJobHistory.selectedSourceId;
    const sameSha256 = "hashSha256" in sameJobHistory ? sameJobHistory.hashSha256 : sameJobHistory.sha256;

    const urlCheck = validateUploadedDentalfyMediaUrl(sameJobHistory.dentalfyUrl, dentalfyBaseUrl, sameSourceUrl);
    if (urlCheck.ok) {
      await recordActivityLog(db, {
        severity: "INFO",
        category: "image",
        action: "image_reused_existing",
        description: `تصویر شاخص قبلاً برای این کار در دنتالفای آپلود شده است و بدون تکرار استفاده می‌شود.`,
        status: "info",
        jobId: params.jobId,
        details: {
          dentalfyMediaId: sameJobHistory.dentalfyMediaId,
          dentalfyUrl: urlCheck.resolvedUrl,
          sha256: sameSha256,
        },
      }).catch(() => {});

      return {
        status: "reused_existing",
        enabled: true,
        queriesUsed: queries,
        candidatesFound: 0,
        candidatesEvaluated: 0,
        selectedProvider: sameProvider,
        selectedSourceUrl: sameSourceUrl,
        selectedSourceId: sameSourceId,
        dentalfyUrl: urlCheck.resolvedUrl,
        dentalfyMediaId: sameJobHistory.dentalfyMediaId,
        sha256: sameSha256,
        altText: params.title,
        attempts: 0,
        durationMs: Date.now() - startMs,
        preflight: preflightResult,
        providerDiagnostics: getProviderDiagnosticsList(),
      };
    }
  }

  const usedSourceUrls = new Set<string>();
  const usedSourceIds = new Set<string>();
  const usedCanonicalKeys = new Set<string>();
  const usedHashesByOtherJobs = new Set<string>();
  const usedSha8ByOtherJobs = new Set<string>();
  const existingMediaFileNames = new Set<string>();

  const registerExternalUrlKeys = (rawUrl?: string) => {
    if (!rawUrl) return;
    usedSourceUrls.add(normalizeUrlForComparison(rawUrl));
    for (const k of extractCanonicalImageKeys(rawUrl)) {
      usedCanonicalKeys.add(k);
    }
  };

  for (const h of params.excludeHashes || []) {
    const low = String(h || "").trim().toLowerCase();
    if (low) {
      usedHashesByOtherJobs.add(low);
      if (low.length >= 8) usedSha8ByOtherJobs.add(low.slice(0, 8));
    }
  }
  for (const u of params.excludeUrls || []) {
    registerExternalUrlKeys(u);
  }

  for (const h of history) {
    registerExternalUrlKeys(h.sourceUrl);
    registerExternalUrlKeys(h.fallbackUrl);
    for (const ck of h.canonicalKeys || []) usedCanonicalKeys.add(ck);
    if (h.sourceProvider && h.sourceId) usedSourceIds.add(`${h.sourceProvider}:${h.sourceId}`);
    if (h.jobId !== params.jobId || params.ignoreExistingSameJobImage) {
      if (h.hashSha256) {
        const lowerSha = String(h.hashSha256).toLowerCase();
        usedHashesByOtherJobs.add(lowerSha);
        if (lowerSha.length >= 8) usedSha8ByOtherJobs.add(lowerSha.slice(0, 8));
      }
      if (h.title) {
        existingMediaFileNames.add(String(h.title).toLowerCase());
        const markers = extractHashMarkersFromText(h.title);
        for (const s256 of markers.sha256s) usedHashesByOtherJobs.add(s256);
        for (const s8 of markers.sha8s) usedSha8ByOtherJobs.add(s8);
      }
    }
  }

  for (const sh of stepHistory) {
    registerExternalUrlKeys(sh.selectedSourceUrl);
    if (sh.selectedProvider && sh.selectedSourceId) usedSourceIds.add(`${sh.selectedProvider}:${sh.selectedSourceId}`);
    if ((sh.jobId !== params.jobId || params.ignoreExistingSameJobImage) && sh.sha256) {
      const lowerSha = String(sh.sha256).toLowerCase();
      usedHashesByOtherJobs.add(lowerSha);
      if (lowerSha.length >= 8) usedSha8ByOtherJobs.add(lowerSha.slice(0, 8));
    }
  }

  // Register EVERY asset already present in Dentalfy's live Media Library so previously uploaded images are never duplicated!
  for (const m of dentalfyMedia) {
    if (m.sourceImageUrl) registerExternalUrlKeys(m.sourceImageUrl);
    if (m.url) usedSourceUrls.add(normalizeUrlForComparison(m.url));
    if (m.fileName) existingMediaFileNames.add(m.fileName.toLowerCase());
    if (m.title) existingMediaFileNames.add(m.title.toLowerCase());
    if (m.sha256) {
      const lowerSha = String(m.sha256).toLowerCase();
      usedHashesByOtherJobs.add(lowerSha);
      if (lowerSha.length >= 8) usedSha8ByOtherJobs.add(lowerSha.slice(0, 8));
    }
    const markers = extractHashMarkersFromText(`${m.title || ""} ${m.fileName || ""} ${m.url || ""}`);
    for (const s256 of markers.sha256s) usedHashesByOtherJobs.add(s256);
    for (const s8 of markers.sha8s) usedSha8ByOtherJobs.add(s8);
  }

  // Search enabled providers across prioritized queries while keeping payloads fast and reliable for Vercel/Cloudinary
  const effectiveMaxBytes = Math.min(settings.maxDownloadBytes, 2_200_000);
  const scoreAndRankPool = (
    pool: Omit<ImageCandidate, "relevanceScore">[],
    contextQueries: string[],
    recordRejections = true
  ): ImageCandidate[] => {
    const seenCandidateUrl = new Set<string>();
    const scoredList: ImageCandidate[] = [];
    for (const cand of pool) {
      const normUrl = normalizeUrlForComparison(cand.directUrl);
      if (!normUrl || seenCandidateUrl.has(normUrl)) continue;
      seenCandidateUrl.add(normUrl);

      const d = ensureProviderDiag(cand.provider);
      const normFallback = cand.fallbackUrl ? normalizeUrlForComparison(cand.fallbackUrl) : "";
      const directCanonical = extractCanonicalImageKeys(cand.directUrl);
      const fallbackCanonical = cand.fallbackUrl ? extractCanonicalImageKeys(cand.fallbackUrl) : [];
      const alreadyUsedBeforeDownload =
        usedSourceUrls.has(normUrl) ||
        (normFallback ? usedSourceUrls.has(normFallback) : false) ||
        usedSourceIds.has(`${cand.provider}:${cand.id}`) ||
        directCanonical.some((k) => usedCanonicalKeys.has(k)) ||
        fallbackCanonical.some((k) => usedCanonicalKeys.has(k));

      if (alreadyUsedBeforeDownload) {
        if (recordRejections) {
          d.rejectedCount++;
          pushReason(d.rejectionReasons, "قبلاً در دنتالفای یا کار دیگری استفاده شده است");
        }
        continue;
      }

      const scored = scoreImageCandidate(cand, {
        queries: contextQueries,
        preferredMinWidth: settings.preferredMinWidth,
        preferredMinHeight: settings.preferredMinHeight,
        hardMinWidth: settings.hardMinWidth,
        hardMinHeight: settings.hardMinHeight,
      });
      if (!scored.accepted) {
        if (recordRejections) {
          d.rejectedCount++;
          if (scored.rejectReason) pushReason(d.rejectionReasons, scored.rejectReason);
        }
        continue;
      }
      scoredList.push({ ...cand, relevanceScore: scored.score });
    }
    scoredList.sort((a, b) => b.relevanceScore - a.relevanceScore);
    return scoredList;
  };

  const countEnabledSearchProviders = () => {
    let n = 0;
    if (settings.providers.openverse) n++;
    if (settings.providers.wikimedia) n++;
    if (settings.providers.unsplash && keys.unsplash) n++;
    if (settings.providers.pexels && keys.pexels) n++;
    if (settings.providers.pixabay && keys.pixabay) n++;
    return n;
  };

  const runSearchQueries = async (queryBatch: string[]): Promise<Omit<ImageCandidate, "relevanceScore">[]> => {
    const collected: Omit<ImageCandidate, "relevanceScore">[] = [];
    const limitedQueries = queryBatch.slice(0, 2);
    const providerCount = Math.max(1, countEnabledSearchProviders());

    for (let qi = 0; qi < limitedQueries.length; qi++) {
      if (subrequestLimitHit || remainingExternalFetches() < providerCount + 2 || timeRemainingMs() < 3_500) break;
      const q = limitedQueries[qi];
      if (params.onHeartbeat) await params.onHeartbeat().catch(() => {});
      const searches: Promise<{ provider: ImageProviderName; items: Omit<ImageCandidate, "relevanceScore">[] }>[] = [];
      if (settings.providers.openverse) {
        ensureProviderDiag("openverse").queriesUsed.push(q);
        searches.push(searchOpenverseCandidates(q, externalFetch).then((items) => ({ provider: "openverse" as const, items })));
      }
      if (settings.providers.wikimedia) {
        ensureProviderDiag("wikimedia").queriesUsed.push(q);
        searches.push(
          searchWikimediaCandidates(q, effectiveMaxBytes, externalFetch).then((items) => ({ provider: "wikimedia" as const, items }))
        );
      }
      if (settings.providers.unsplash && keys.unsplash) {
        ensureProviderDiag("unsplash").queriesUsed.push(q);
        searches.push(searchUnsplashCandidates(q, keys.unsplash, externalFetch).then((items) => ({ provider: "unsplash" as const, items })));
      }
      if (settings.providers.pexels && keys.pexels) {
        ensureProviderDiag("pexels").queriesUsed.push(q);
        searches.push(searchPexelsCandidates(q, keys.pexels, externalFetch).then((items) => ({ provider: "pexels" as const, items })));
      }
      if (settings.providers.pixabay && keys.pixabay) {
        ensureProviderDiag("pixabay").queriesUsed.push(q);
        searches.push(searchPixabayCandidates(q, keys.pixabay, externalFetch).then((items) => ({ provider: "pixabay" as const, items })));
      }
      const batch = await Promise.all(searches);
      for (const entry of batch) {
        const d = ensureProviderDiag(entry.provider);
        d.candidatesFound += entry.items.length;
        collected.push(...entry.items);
      }
      // Stop after Q1 if we already have >= 3 valid scored candidates (saves 2-5 search subrequests)
      if (scoreAndRankPool(collected, limitedQueries, false).length >= 3) {
        break;
      }
    }
    return collected;
  };

  let rawPool = await runSearchQueries(queries);
  let scoredCandidates = scoreAndRankPool(rawPool, queries, true);

  // If narrow topic queries produced zero usable candidates, run ONE broad dentistry fallback query
  if (scoredCandidates.length === 0 && !subrequestLimitHit && remainingExternalFetches() >= 4) {
    const broadFallbacks = ["dental clinic", "dental radiograph", "dentistry"]
      .filter((fq) => !queries.some((q) => q.toLowerCase() === fq))
      .slice(0, 1);
    if (broadFallbacks.length > 0) {
      const broadPool = await runSearchQueries(broadFallbacks);
      rawPool = [...rawPool, ...broadPool];
      scoredCandidates = scoreAndRankPool(rawPool, [...queries, ...broadFallbacks], true);
    }
  }

  const candidateEvalCap = Math.min(Math.max(1, settings.maxCandidatesToEvaluate), 5);
  const topCandidates = scoredCandidates.slice(0, candidateEvalCap);

  let evaluatedCount = 0;
  let lastErrorCode = subrequestLimitHit ? "IMAGE_SUBREQUEST_LIMIT" : topCandidates.length === 0 ? "IMAGE_NOT_FOUND" : "IMAGE_WORKFLOW_FAILED";
  let lastErrorMessage = subrequestLimitHit
    ? "به دلیل محدودیت تعداد درخواست‌های مجاز در اجرای Worker، جستجوی تصویر متوقف شد."
    : topCandidates.length === 0
    ? "تصویر معتبر و مرتبط با مجوز آزاد از منابع اینترنتی یافت نشد."
    : "دانلود یا آپلود تصویر ناموفق بود.";
  let totalUploadAttempts = 0;
  let seenCloudinaryRejection = false;
  let preferredUploadMode: "json" | "multipart" = "json";
  let bestMultipartFallback: { candidate: ImageCandidate; bin: ValidatedImageBinary; cleanTitle: string } | null = null;
  let visionChecked = false;
  let visionAccepted: boolean | undefined;
  let visionChecksRemainingThisSearch = MAX_VISION_CHECKS_PER_SEARCH;

  const tryEvaluateCandidates = async (
    candidateList: ImageCandidate[]
  ): Promise<ImageWorkflowResult | null> => {
    for (const candidate of candidateList) {
      const pDiag = ensureProviderDiag(candidate.provider);
      if (subrequestLimitHit || remainingExternalFetches() < 1) {
        lastErrorCode = "IMAGE_SUBREQUEST_BUDGET_REACHED";
        lastErrorMessage = "سقف ایمن درخواست‌های خارجی برای تهیه تصویر پر شد و مقاله بدون تصویر ادامه می‌یابد.";
        break;
      }
      if (evaluatedCount > 0 && timeRemainingMs() < 2_500) {
        break;
      }
      if (params.onHeartbeat) await params.onHeartbeat().catch(() => {});
      evaluatedCount++;

      let dlRes = await downloadAndValidateImageBinary(candidate.directUrl, {
        maxDownloadBytes: effectiveMaxBytes,
        hardMinWidth: settings.hardMinWidth,
        hardMinHeight: settings.hardMinHeight,
        titleHint: candidate.queryUsed || candidate.title,
        timeoutMs: 8_000,
        fetchFn: externalFetch,
      });

      if (
        !dlRes.ok &&
        !subrequestLimitHit &&
        remainingExternalFetches() >= 1 &&
        candidate.fallbackUrl &&
        normalizeUrlForComparison(candidate.fallbackUrl) !== normalizeUrlForComparison(candidate.directUrl)
      ) {
        dlRes = await downloadAndValidateImageBinary(candidate.fallbackUrl, {
          maxDownloadBytes: effectiveMaxBytes,
          hardMinWidth: settings.hardMinWidth,
          hardMinHeight: settings.hardMinHeight,
          titleHint: candidate.queryUsed || candidate.title,
          timeoutMs: 8_000,
          fetchFn: externalFetch,
        });
      }

      if (!dlRes.ok) {
        lastErrorCode =
          subrequestLimitHit || dlRes.error.includes("IMAGE_SUBREQUEST_BUDGET_REACHED")
            ? "IMAGE_SUBREQUEST_BUDGET_REACHED"
            : "IMAGE_DOWNLOAD_OR_VALIDATION_FAILED";
        lastErrorMessage = dlRes.error;
        pushReason(pDiag.downloadErrors, dlRes.error, 5);
        if (subrequestLimitHit) break;
        continue;
      }

      const bin = dlRes.data;
      const lowerSha = bin.sha256.toLowerCase();
      const sha8 = lowerSha.slice(0, 8);

      // Re-check latest D1 image_usage_history right before upload to stop concurrent-worker duplicates
      const freshHistory = await loadImageUsageHistory(db);
      for (const h of freshHistory) {
        if ((h.jobId !== params.jobId || params.ignoreExistingSameJobImage) && h.hashSha256) {
          const hs = String(h.hashSha256).toLowerCase();
          usedHashesByOtherJobs.add(hs);
          if (hs.length >= 8) usedSha8ByOtherJobs.add(hs.slice(0, 8));
        }
      }

      // Strict pre-upload duplicate binary / Dentalfy Media Library hash check
      if (
        usedHashesByOtherJobs.has(lowerSha) ||
        usedSha8ByOtherJobs.has(sha8) ||
        existingMediaFileNames.has(bin.fileName.toLowerCase())
      ) {
        lastErrorCode = "IMAGE_DUPLICATE_HASH";
        lastErrorMessage = "تصویر دانلودشده قبلاً در دنتالفای یا مقاله دیگری آپلود شده است و برای جلوگیری از تکرار رد شد.";
        pDiag.rejectedCount++;
        pushReason(pDiag.rejectionReasons, "هش باینری تصویر تکراری بود");
        await recordActivityLog(db, {
          severity: "INFO",
          category: "image",
          action: "image_duplicate_blocked_before_upload",
          description: `تصویر تکراری پیش از آپلود به دنتالفای شناسایی و حذف شد (sha8=${sha8}).`,
          status: "info",
          jobId: params.jobId,
          details: {
            provider: candidate.provider,
            sourceUrl: candidate.directUrl,
            sha256: lowerSha,
            sha8,
          },
        }).catch(() => {});
        continue;
      }

      if (
        params.enableVisionCheck !== false &&
        visionChecksRemainingThisSearch > 0 &&
        timeRemainingMs() >= 4_500
      ) {
        visionChecksRemainingThisSearch--;
        const visionRes = await evaluateImageRelevanceWithVision({
          env: params.env,
          jobId: params.jobId,
          topicTitle: params.title,
          candidateTitle: candidate.title,
          queryUsed: candidate.queryUsed,
          binary: bin,
          adapterFactory: params.adapterFactory,
          maxVisionChecksPerDay: params.maxVisionChecksPerDay,
          now: params.now,
        });
        if (visionRes.checked) {
          visionChecked = true;
          visionAccepted = visionRes.accepted;
          if (!visionRes.accepted) {
            pDiag.rejectedCount++;
            pushReason(
              pDiag.rejectionReasons,
              `رد در بررسی بینایی: ${visionRes.reason || "تصویر با موضوع مقاله مرتبط نبود"}`
            );
            lastErrorCode = "IMAGE_VISION_REJECTED";
            lastErrorMessage = visionRes.reason || "تصویر در بررسی بصری مرتبط تشخیص داده نشد.";
            continue;
          }
        }
      }

      await recordActivityLog(db, {
        severity: "INFO",
        category: "image",
        action: "image_downloaded_and_validated",
        description: `تصویر معتبر (${bin.mimeType}, ${bin.width}x${bin.height}, ${bin.sizeBytes} بایت) از ${candidate.provider} دریافت و بررسی شد.`,
        status: "info",
        jobId: params.jobId,
        details: {
          provider: candidate.provider,
          license: candidate.licenseCode,
          width: bin.width,
          height: bin.height,
          mimeType: bin.mimeType,
          sizeBytes: bin.sizeBytes,
          sha256: bin.sha256,
          externalFetchesUsed,
        },
      }).catch(() => {});

      // Upload validated image to Dentalfy via existing author session with bounded retries
      let uploadOutcome:
        | { ok: true; mediaId: string; url: string }
        | { ok: false; code: string; message: string } = {
        ok: false,
        code: "IMAGE_UPLOAD_FAILED",
        message: "آپلود تصویر به دنتالفای انجام نشد",
      };

      const cleanUploadTitle =
        String(params.title || "")
          .replace(/[\u200B-\u200F\uFEFF\u064B-\u065F\u0670]+/g, " ")
          .replace(/[\[\]|=<>{}\\?#%&"«»‘’“”'~^*()]+/g, " ")
          .replace(/[:;،؛]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 100) || "تصویر مقاله دندانپزشکی";

      const candidateRetries = totalUploadAttempts >= 3 ? 1 : Math.min(2, Math.max(2, 1 + Math.max(0, settings.maxImageRetries)));
      let lastWasGatewayOrNetwork = false;
      const triedModesOnCandidate = new Set<"json" | "multipart">();
      let candidateAttemptMode: "json" | "multipart" =
        bin.mimeType === "image/webp" ? "json" : preferredUploadMode;

      for (let attempt = 1; attempt <= candidateRetries; attempt++) {
        // Before retrying upload after a gateway/timeout/network failure, verify Dentalfy didn't already persist it
        if (attempt > 1 && lastWasGatewayOrNetwork) {
          const latestMedia = await fetchDentalfyMediaLibrary(params.env).catch(() => []);
          const existingMatch = latestMedia.find((m) => {
            const markers = extractHashMarkersFromText(`${m.title || ""} ${m.fileName || ""} ${m.url || ""} ${m.sha256 || ""}`);
            return markers.sha256s.includes(lowerSha) || markers.sha8s.includes(sha8);
          });
          if (existingMatch) {
            const validExisting = validateUploadedDentalfyMediaUrl(existingMatch.url, dentalfyBaseUrl, candidate.directUrl);
            if (validExisting.ok) {
              uploadOutcome = { ok: true, mediaId: existingMatch._id, url: validExisting.resolvedUrl };
              break;
            }
          }
        }

        totalUploadAttempts++;
        triedModesOnCandidate.add(candidateAttemptMode);
        if (params.onHeartbeat) await params.onHeartbeat().catch(() => {});
        try {
          const uploaded = await uploadDentalfyMedia(params.env, {
            bytes: bin.bytes,
            mimeType: bin.mimeType,
            fileName: bin.fileName,
            title: cleanUploadTitle,
            sourceImageUrl: candidate.directUrl,
            jobId: params.jobId,
            uploadMode: candidateAttemptMode,
            asciiTitleFallback: candidateAttemptMode === "multipart" || seenCloudinaryRejection || attempt > 1,
          });
          uploadOutcome = { ok: true, mediaId: uploaded.mediaId, url: uploaded.url };
          break;
        } catch (err: any) {
          const baseErrMsg = redactSensitiveString(String(err?.message || err || "Upload failed"));
          const errMsg =
            err?.status && !baseErrMsg.includes(String(err.status))
              ? `${baseErrMsg} (HTTP ${err.status})`
              : baseErrMsg;
          const hitCfLimit = /too many subrequests/i.test(errMsg);
          if (hitCfLimit) {
            subrequestLimitHit = true;
          }
          const errCode = hitCfLimit
            ? "CF_SUBREQUEST_LIMIT_HIT"
            : err?.code
            ? `DENTALFY_IMAGE_${String(err.code).toUpperCase()}`
            : "IMAGE_UPLOAD_FAILED";
          uploadOutcome = { ok: false, code: errCode, message: errMsg };
          pushReason(pDiag.uploadErrors, errMsg, 5);
          lastWasGatewayOrNetwork =
            err?.status === 502 ||
            err?.status === 503 ||
            err?.status === 504 ||
            err?.status === 408 ||
            err?.code === "timeout" ||
            /timeout|gateway/i.test(errMsg);
          const isCloudinaryOrProtocolRejection =
            /cloudinary|formdata|multipart|ناموفق|unsupported/i.test(errMsg) ||
            err?.status === 400 ||
            err?.status === 415 ||
            err?.status === 500 ||
            err?.status === 502;
          if (isCloudinaryOrProtocolRejection) {
            seenCloudinaryRejection = true;
            if (
              bin.mimeType !== "image/webp" &&
              (!bestMultipartFallback || bestMultipartFallback.bin.mimeType === "image/webp")
            ) {
              bestMultipartFallback = { candidate, bin, cleanTitle: cleanUploadTitle };
            }
          }

          if (
            subrequestLimitHit ||
            err?.code === "unauthorized" ||
            err?.code === "forbidden" ||
            err?.status === 413 ||
            bin.mimeType === "image/webp"
          ) {
            break;
          }

          // Immediately switch between JSON <-> multipart/form-data on the very same downloaded JPEG/PNG binary
          if (isCloudinaryOrProtocolRejection) {
            if (candidateAttemptMode === "json" && !triedModesOnCandidate.has("multipart")) {
              candidateAttemptMode = "multipart";
              preferredUploadMode = "multipart";
              continue;
            }
            if (candidateAttemptMode === "multipart" && !triedModesOnCandidate.has("json")) {
              candidateAttemptMode = "json";
              preferredUploadMode = "json";
              continue;
            }
          }

          if (err?.code === "validation" || (isCloudinaryOrProtocolRejection && bin.sizeBytes > 800_000)) {
            break;
          }
        }
      }

      if (!uploadOutcome.ok) {
        lastErrorCode = uploadOutcome.code;
        lastErrorMessage = uploadOutcome.message;
        // If Dentalfy upload endpoint rejected due to auth or subrequest ceiling, stop immediately
        if (
          subrequestLimitHit ||
          uploadOutcome.code.includes("UNAUTHORIZED") ||
          uploadOutcome.code.includes("FORBIDDEN")
        ) {
          break;
        }
        continue;
      }

      pDiag.succeededCount++;
      const attributionNote = formatAttributionNote(candidate);
      const altText = settings.includeAttributionNote && attributionNote
        ? `${params.title} (${attributionNote})`
        : params.title;

      await recordImageUsageHistory(db, {
        hashSha256: bin.sha256,
        sourceUrl: candidate.directUrl,
        fallbackUrl: candidate.fallbackUrl,
        canonicalKeys: [
          ...extractCanonicalImageKeys(candidate.directUrl),
          ...(candidate.fallbackUrl ? extractCanonicalImageKeys(candidate.fallbackUrl) : []),
        ],
        sourceId: candidate.id,
        sourceProvider: candidate.provider,
        dentalfyMediaId: uploadOutcome.mediaId,
        dentalfyUrl: uploadOutcome.url,
        title: bin.fileName,
        jobId: params.jobId,
        usedAt: new Date().toISOString(),
      }).catch(() => {});

      const providerDiagnostics = getProviderDiagnosticsList();
      await recordActivityLog(db, {
        severity: "SUCCESS",
        category: "image",
        action: "image_uploaded_to_dentalfy",
        description: `تصویر شاخص با موفقیت در دنتالفای آپلود شد (${candidate.provider} · ${bin.width}x${bin.height}).`,
        status: "success",
        jobId: params.jobId,
        durationMs: Date.now() - startMs,
        details: {
          provider: candidate.provider,
          dentalfyMediaId: uploadOutcome.mediaId,
          dentalfyUrl: uploadOutcome.url,
          license: candidate.licenseCode,
          width: bin.width,
          height: bin.height,
          sha256: bin.sha256,
          attempts: totalUploadAttempts,
          externalFetchesUsed,
          providerDiagnostics,
        },
      }).catch(() => {});

      return {
        status: "uploaded",
        enabled: true,
        queriesUsed: queries,
        candidatesFound: rawPool.length,
        candidatesEvaluated: evaluatedCount,
        selectedProvider: candidate.provider,
        selectedSourceUrl: candidate.directUrl,
        selectedSourceId: candidate.id,
        dentalfyUrl: uploadOutcome.url,
        dentalfyMediaId: uploadOutcome.mediaId,
        width: bin.width,
        height: bin.height,
        mimeType: bin.mimeType,
        sizeBytes: bin.sizeBytes,
        sha256: bin.sha256,
        license: {
          code: candidate.licenseCode,
          url: candidate.licenseUrl,
          creator: candidate.creator,
          landingUrl: candidate.landingUrl,
        },
        altText,
        attributionNote: attributionNote || undefined,
        attempts: totalUploadAttempts,
        durationMs: Date.now() - startMs,
        preflight: preflightResult,
        providerDiagnostics,
        visionChecked,
        visionAccepted,
      };
    }
    return null;
  };

  const primarySuccess = topCandidates.length > 0 ? await tryEvaluateCandidates(topCandidates) : null;
  if (primarySuccess) return primarySuccess;

  // If primary candidates failed download without auth/subrequest ceiling, run ONE broad fallback if budget permits
  if (
    topCandidates.length > 0 &&
    !subrequestLimitHit &&
    remainingExternalFetches() >= 4 &&
    timeRemainingMs() >= 4_000 &&
    !lastErrorCode.includes("UNAUTHORIZED") &&
    !lastErrorCode.includes("FORBIDDEN")
  ) {
    const broadFallbacks = ["dental clinic", "dental radiograph", "dentistry"]
      .filter((fq) => !queries.some((q) => q.toLowerCase() === fq))
      .slice(0, 1);
    if (broadFallbacks.length > 0) {
      const triedUrls = new Set(topCandidates.map((c) => normalizeUrlForComparison(c.directUrl)));
      const broadPool = await runSearchQueries(broadFallbacks);
      rawPool = [...rawPool, ...broadPool];
      const extraCandidates = scoreAndRankPool(broadPool, broadFallbacks, true)
        .filter((c) => !triedUrls.has(normalizeUrlForComparison(c.directUrl)))
        .slice(0, 3);
      if (extraCandidates.length > 0) {
        const fallbackSuccess = await tryEvaluateCandidates(extraCandidates);
        if (fallbackSuccess) return fallbackSuccess;
      }
    }
  }

  // Last-resort multipart/form-data upload fallback if JSON uploads were rejected by Cloudinary/FormData endpoint
  const mp = bestMultipartFallback as {
    candidate: ImageCandidate;
    bin: ValidatedImageBinary;
    cleanTitle: string;
  } | null;
  if (
    seenCloudinaryRejection &&
    mp &&
    mp.bin.mimeType !== "image/webp" &&
    !subrequestLimitHit &&
    timeRemainingMs() >= 2_000
  ) {
    totalUploadAttempts++;
    const mpDiag = ensureProviderDiag(mp.candidate.provider);
    try {
      const uploadedMp = await uploadDentalfyMedia(params.env, {
        bytes: mp.bin.bytes,
        mimeType: mp.bin.mimeType,
        fileName: mp.bin.fileName,
        title: mp.cleanTitle,
        sourceImageUrl: mp.candidate.directUrl,
        jobId: params.jobId,
        uploadMode: "multipart",
        asciiTitleFallback: true,
      });
      mpDiag.succeededCount++;
      const attributionNote = formatAttributionNote(mp.candidate);
      const altText =
        settings.includeAttributionNote && attributionNote ? `${params.title} (${attributionNote})` : params.title;

      await recordImageUsageHistory(db, {
        hashSha256: mp.bin.sha256,
        sourceUrl: mp.candidate.directUrl,
        fallbackUrl: mp.candidate.fallbackUrl,
        canonicalKeys: [
          ...extractCanonicalImageKeys(mp.candidate.directUrl),
          ...(mp.candidate.fallbackUrl ? extractCanonicalImageKeys(mp.candidate.fallbackUrl) : []),
        ],
        sourceId: mp.candidate.id,
        sourceProvider: mp.candidate.provider,
        dentalfyMediaId: uploadedMp.mediaId,
        dentalfyUrl: uploadedMp.url,
        title: mp.bin.fileName,
        jobId: params.jobId,
        usedAt: new Date().toISOString(),
      }).catch(() => {});

      const providerDiagnostics = getProviderDiagnosticsList();
      await recordActivityLog(db, {
        severity: "SUCCESS",
        category: "image",
        action: "image_uploaded_to_dentalfy",
        description: `تصویر شاخص با موفقیت از طریق FormData در دنتالفای آپلود شد (${mp.candidate.provider} · ${mp.bin.width}x${mp.bin.height}).`,
        status: "success",
        jobId: params.jobId,
        durationMs: Date.now() - startMs,
        details: {
          provider: mp.candidate.provider,
          dentalfyMediaId: uploadedMp.mediaId,
          dentalfyUrl: uploadedMp.url,
          uploadMode: "multipart",
          sha256: mp.bin.sha256,
          attempts: totalUploadAttempts,
          providerDiagnostics,
        },
      }).catch(() => {});

      return {
        status: "uploaded",
        enabled: true,
        queriesUsed: queries,
        candidatesFound: rawPool.length,
        candidatesEvaluated: evaluatedCount,
        selectedProvider: mp.candidate.provider,
        selectedSourceUrl: mp.candidate.directUrl,
        selectedSourceId: mp.candidate.id,
        dentalfyUrl: uploadedMp.url,
        dentalfyMediaId: uploadedMp.mediaId,
        width: mp.bin.width,
        height: mp.bin.height,
        mimeType: mp.bin.mimeType,
        sizeBytes: mp.bin.sizeBytes,
        sha256: mp.bin.sha256,
        license: {
          code: mp.candidate.licenseCode,
          url: mp.candidate.licenseUrl,
          creator: mp.candidate.creator,
          landingUrl: mp.candidate.landingUrl,
        },
        altText,
        attributionNote: attributionNote || undefined,
        attempts: totalUploadAttempts,
        durationMs: Date.now() - startMs,
        preflight: preflightResult,
        providerDiagnostics,
        visionChecked,
        visionAccepted,
      };
    } catch (mpErr: any) {
      const mpMsg = redactSensitiveString(String(mpErr?.message || mpErr || ""));
      pushReason(mpDiag.uploadErrors, mpMsg, 5);
      if (/too many subrequests/i.test(mpMsg)) {
        lastErrorCode = "CF_SUBREQUEST_LIMIT_HIT";
        lastErrorMessage = mpMsg;
      }
    }
  }

  // Workers AI flux-1-schnell fallback when stock providers yield no usable image (respecting daily quota)
  if (
    params.enableWorkersAiFallback !== false &&
    !subrequestLimitHit &&
    !lastErrorCode.includes("UNAUTHORIZED") &&
    !lastErrorCode.includes("FORBIDDEN") &&
    timeRemainingMs() >= 2_500
  ) {
    const aiDiag = ensureProviderDiag("workers_ai");
    aiDiag.queriesUsed = queries.slice(0, 2);
    const aiGen = await generateFallbackImageWithWorkersAi({
      env: params.env,
      jobId: params.jobId,
      title: params.title,
      queries,
      hardMinWidth: settings.hardMinWidth,
      hardMinHeight: settings.hardMinHeight,
      maxDailyImages: params.maxWorkersAiImagesPerDay ?? settings.maxWorkersAiImagesPerDay,
      now: params.now,
      externalFetchFn: externalFetch,
      onHeartbeat: params.onHeartbeat,
    });
    if (aiGen.ok) {
      aiDiag.succeededCount++;
      totalUploadAttempts++;
      return {
        status: "uploaded",
        enabled: true,
        queriesUsed: queries,
        candidatesFound: rawPool.length + 1,
        candidatesEvaluated: evaluatedCount + 1,
        selectedProvider: "workers_ai",
        selectedSourceUrl: `workers-ai://${WORKERS_AI_IMAGE_MODEL}/${aiGen.data.sha256.slice(0, 12)}`,
        selectedSourceId: `flux-1-schnell:${aiGen.data.sha256.slice(0, 12)}`,
        dentalfyUrl: aiGen.dentalfyUrl,
        dentalfyMediaId: aiGen.mediaId,
        width: aiGen.data.width,
        height: aiGen.data.height,
        mimeType: aiGen.data.mimeType,
        sizeBytes: aiGen.data.sizeBytes,
        sha256: aiGen.data.sha256,
        license: {
          code: "AI Generated (Cloudflare Workers AI)",
          creator: WORKERS_AI_IMAGE_MODEL,
        },
        altText: aiGen.altText,
        caption: aiGen.caption,
        attributionNote: aiGen.attributionNote,
        attempts: totalUploadAttempts,
        durationMs: Date.now() - startMs,
        preflight: preflightResult,
        providerDiagnostics: getProviderDiagnosticsList(),
        visionChecked,
        visionAccepted,
      };
    } else if (aiGen.code !== "WORKERS_AI_UNAVAILABLE") {
      aiDiag.rejectedCount++;
      pushReason(aiDiag.uploadErrors, aiGen.error, 4);
      if (aiGen.code === "WORKERS_AI_DAILY_CAP_REACHED" && topCandidates.length === 0) {
        lastErrorCode = aiGen.code;
        lastErrorMessage = aiGen.error;
      }
    }
  }

  const providerDiagnostics = getProviderDiagnosticsList();
  await recordActivityLog(db, {
    severity: settings.failurePolicy === "fail_job" ? "ERROR" : "WARNING",
    category: "image",
    action: topCandidates.length === 0 ? "image_not_found" : "image_workflow_failed",
    description:
      topCandidates.length === 0
        ? lastErrorMessage
        : `انتخاب یا آپلود تصویر شاخص ناموفق بود: ${lastErrorMessage}`,
    status: settings.failurePolicy === "fail_job" ? "failed" : "warning",
    jobId: params.jobId,
    errorCode: lastErrorCode,
    durationMs: Date.now() - startMs,
    details: {
      queries,
      candidatesFound: rawPool.length,
      candidatesEvaluated: evaluatedCount,
      attempts: totalUploadAttempts,
      externalFetchesUsed,
      failurePolicy: settings.failurePolicy,
      providerDiagnostics,
    },
  }).catch(() => {});

  return {
    status: topCandidates.length === 0 ? "not_found" : "failed",
    enabled: true,
    queriesUsed: queries,
    candidatesFound: rawPool.length,
    candidatesEvaluated: evaluatedCount,
    dentalfyUrl: "",
    attempts: totalUploadAttempts,
    durationMs: Date.now() - startMs,
    errorCode: lastErrorCode,
    errorMessage: lastErrorMessage,
    preflight: preflightResult,
    providerDiagnostics,
    visionChecked,
    visionAccepted,
  };
}

export async function resolveSingleInlineImageSlot(params: {
  env: WorkerEnv;
  jobId: string;
  articleTitle: string;
  sectionHeading: string;
  slot: {
    id: string;
    query: string;
    altFa?: string;
    captionFa?: string;
  };
  preferredQueries?: string[];
  excludeHashes?: Iterable<string>;
  excludeUrls?: Iterable<string>;
  skipPreflightCheck?: boolean;
  maxDurationMs?: number;
  onHeartbeat?: () => Promise<void>;
  externalFetchFn?: typeof fetch;
  adapterFactory?: AdapterFactory;
  enableVisionCheck?: boolean;
  maxVisionChecksPerDay?: number;
  enableWorkersAiFallback?: boolean;
  maxWorkersAiImagesPerDay?: number;
  now?: Date;
}): Promise<{
  resolved: boolean;
  block?: DentalfyBlock;
  imageWorkflow: ImageWorkflowResult;
  sha256?: string;
  sourceUrl?: string;
}> {
  const startMs = Date.now();
  const workflowDeadlineMs = startMs + Math.max(4_000, params.maxDurationMs ?? 15_000);
  const timeRemainingMs = () => Math.max(0, workflowDeadlineMs - Date.now());
  const db = params.env.DB;
  const rawExternalFetch = params.externalFetchFn || globalThis.fetch;
  let externalFetchesUsed = 0;
  let subrequestLimitHit = false;

  const externalFetch: typeof fetch = async (input, init) => {
    if (subrequestLimitHit || externalFetchesUsed >= MAX_EXTERNAL_IMAGE_FETCHES) {
      throw new Error("IMAGE_SUBREQUEST_BUDGET_REACHED");
    }
    externalFetchesUsed++;
    try {
      return await rawExternalFetch(input, init);
    } catch (err: any) {
      const msg = String(err?.message || err || "");
      if (/too many subrequests/i.test(msg)) subrequestLimitHit = true;
      throw err;
    }
  };
  const remainingExternalFetches = () =>
    subrequestLimitHit ? 0 : Math.max(0, MAX_EXTERNAL_IMAGE_FETCHES - externalFetchesUsed);

  const { settings, keys } = await loadImageWorkflowSettings(params.env);
  if (!settings.enabled) {
    return {
      resolved: false,
      imageWorkflow: {
        status: "disabled",
        enabled: false,
        queriesUsed: [],
        candidatesFound: 0,
        candidatesEvaluated: 0,
        dentalfyUrl: "",
        attempts: 0,
        durationMs: Date.now() - startMs,
        providerDiagnostics: [],
      },
    };
  }

  let preflightResult: MediaUploadPreflightResult | undefined;
  if (!params.skipPreflightCheck) {
    preflightResult = await checkDentalfyMediaUploadPreflight(params.env);
    if (!preflightResult.canUpload) {
      return {
        resolved: false,
        imageWorkflow: {
          status: "failed",
          enabled: true,
          queriesUsed: [],
          candidatesFound: 0,
          candidatesEvaluated: 0,
          dentalfyUrl: "",
          attempts: 0,
          durationMs: Date.now() - startMs,
          errorCode: preflightResult.errorCode || "MEDIA_PREFLIGHT_FAILED",
          errorMessage: preflightResult.message,
          preflight: preflightResult,
          providerDiagnostics: [],
        },
      };
    }
  }

  const slotFallbackQueries = buildImageSearchQueries({
    title: params.sectionHeading || params.articleTitle,
    headings: [params.sectionHeading].filter(Boolean),
    maxQueries: 3,
  });

  const cleanPreferred = [...(params.preferredQueries || []), params.slot.query]
    .map((q) => sanitizeClinicalImageQuery(q))
    .filter((q): q is string => Boolean(q));

  const queries = Array.from(
    new Set([
      ...cleanPreferred,
      ...slotFallbackQueries.filter((q) => !isGenericStockImageQuery(q)),
      ...slotFallbackQueries,
    ])
  ).slice(0, 3);

  const [history, dentalfyMedia, dentalfyBaseUrl] = await Promise.all([
    loadImageUsageHistory(db),
    fetchDentalfyMediaLibrary(params.env).catch(() => []),
    resolveDentalfyBaseUrl(params.env),
  ]);

  const usedSourceUrls = new Set<string>();
  const usedCanonicalKeys = new Set<string>();
  const usedHashes = new Set<string>();
  const usedSha8 = new Set<string>();
  const existingNames = new Set<string>();

  const registerUrl = (raw?: string) => {
    if (!raw) return;
    usedSourceUrls.add(normalizeUrlForComparison(raw));
    for (const k of extractCanonicalImageKeys(raw)) usedCanonicalKeys.add(k);
  };

  for (const h of params.excludeHashes || []) {
    const low = String(h || "").trim().toLowerCase();
    if (low) {
      usedHashes.add(low);
      if (low.length >= 8) usedSha8.add(low.slice(0, 8));
    }
  }
  for (const u of params.excludeUrls || []) registerUrl(u);
  for (const h of history) {
    registerUrl(h.sourceUrl);
    registerUrl(h.fallbackUrl);
    for (const ck of h.canonicalKeys || []) usedCanonicalKeys.add(ck);
    if (h.hashSha256) {
      const low = String(h.hashSha256).toLowerCase();
      usedHashes.add(low);
      if (low.length >= 8) usedSha8.add(low.slice(0, 8));
    }
  }
  for (const m of dentalfyMedia) {
    registerUrl(m.sourceImageUrl);
    if (m.url) usedSourceUrls.add(normalizeUrlForComparison(m.url));
    if (m.fileName) existingNames.add(m.fileName.toLowerCase());
    if (m.sha256) {
      const low = String(m.sha256).toLowerCase();
      usedHashes.add(low);
      if (low.length >= 8) usedSha8.add(low.slice(0, 8));
    }
  }

  const diagMap = new Map<ImageProviderName, ProviderImageDiagnostics>();
  const ensureDiag = (provider: ImageProviderName): ProviderImageDiagnostics => {
    let d = diagMap.get(provider);
    if (!d) {
      d = {
        provider,
        queriesUsed: [],
        candidatesFound: 0,
        rejectedCount: 0,
        rejectionReasons: [],
        downloadErrors: [],
        uploadErrors: [],
        succeededCount: 0,
      };
      diagMap.set(provider, d);
    }
    return d;
  };
  const pushReason = (arr: string[], msg: string) => {
    const clean = redactSensitiveString(msg).slice(0, 180);
    if (clean && !arr.includes(clean) && arr.length < 6) arr.push(clean);
  };

  const effectiveMaxBytes = Math.min(settings.maxDownloadBytes, 2_200_000);
  const inlineHardMinW = Math.min(settings.hardMinWidth, 640);
  const inlineHardMinH = Math.min(settings.hardMinHeight, 360);

  let rawPool: Omit<ImageCandidate, "relevanceScore">[] = [];
  for (const q of queries.slice(0, 2)) {
    if (subrequestLimitHit || remainingExternalFetches() < 2 || timeRemainingMs() < 3_000) break;
    if (params.onHeartbeat) await params.onHeartbeat().catch(() => {});
    const searches: Promise<{ provider: ImageProviderName; items: Omit<ImageCandidate, "relevanceScore">[] }>[] = [];
    if (settings.providers.openverse) {
      ensureDiag("openverse").queriesUsed.push(q);
      searches.push(searchOpenverseCandidates(q, externalFetch).then((items) => ({ provider: "openverse" as const, items })));
    }
    if (settings.providers.wikimedia) {
      ensureDiag("wikimedia").queriesUsed.push(q);
      searches.push(searchWikimediaCandidates(q, effectiveMaxBytes, externalFetch).then((items) => ({ provider: "wikimedia" as const, items })));
    }
    if (settings.providers.unsplash && keys.unsplash) {
      ensureDiag("unsplash").queriesUsed.push(q);
      searches.push(searchUnsplashCandidates(q, keys.unsplash, externalFetch).then((items) => ({ provider: "unsplash" as const, items })));
    }
    if (settings.providers.pexels && keys.pexels) {
      ensureDiag("pexels").queriesUsed.push(q);
      searches.push(searchPexelsCandidates(q, keys.pexels, externalFetch).then((items) => ({ provider: "pexels" as const, items })));
    }
    if (settings.providers.pixabay && keys.pixabay) {
      ensureDiag("pixabay").queriesUsed.push(q);
      searches.push(searchPixabayCandidates(q, keys.pixabay, externalFetch).then((items) => ({ provider: "pixabay" as const, items })));
    }
    const batch = await Promise.all(searches);
    for (const b of batch) {
      ensureDiag(b.provider).candidatesFound += b.items.length;
      rawPool.push(...b.items);
    }
    if (rawPool.length >= 4) break;
  }

  const seenUrls = new Set<string>();
  const scored: ImageCandidate[] = [];
  for (const cand of rawPool) {
    const norm = normalizeUrlForComparison(cand.directUrl);
    if (!norm || seenUrls.has(norm)) continue;
    seenUrls.add(norm);
    const d = ensureDiag(cand.provider);
    const normFb = cand.fallbackUrl ? normalizeUrlForComparison(cand.fallbackUrl) : "";
    const keysDirect = extractCanonicalImageKeys(cand.directUrl);
    if (
      usedSourceUrls.has(norm) ||
      (normFb && usedSourceUrls.has(normFb)) ||
      keysDirect.some((k) => usedCanonicalKeys.has(k))
    ) {
      d.rejectedCount++;
      pushReason(d.rejectionReasons, "تکراری در همین مقاله یا تاریخچه تصاویر");
      continue;
    }
    const sc = scoreImageCandidate(cand, {
      queries,
      preferredMinWidth: settings.preferredMinWidth,
      preferredMinHeight: settings.preferredMinHeight,
      hardMinWidth: inlineHardMinW,
      hardMinHeight: inlineHardMinH,
    });
    if (!sc.accepted) {
      d.rejectedCount++;
      if (sc.rejectReason) pushReason(d.rejectionReasons, sc.rejectReason);
      continue;
    }
    scored.push({ ...cand, relevanceScore: sc.score });
  }
  scored.sort((a, b) => b.relevanceScore - a.relevanceScore);

  const top = scored.slice(0, 4);

  let evaluated = 0;
  let attempts = 0;
  let lastCode = subrequestLimitHit ? "CF_SUBREQUEST_LIMIT_HIT" : top.length === 0 ? "IMAGE_NOT_FOUND" : "IMAGE_WORKFLOW_FAILED";
  let lastMessage = top.length === 0 ? "تصویر مرتبط و غیرتکراری برای بخش موردنظر یافت نشد." : "تهیه تصویر بخش ناموفق بود.";
  let visionChecked = false;
  let visionAccepted: boolean | undefined;
  let visionChecksRemainingThisSearch = MAX_VISION_CHECKS_PER_SEARCH;

  for (const cand of top) {
    if (subrequestLimitHit || remainingExternalFetches() < 1 || (evaluated > 0 && timeRemainingMs() < 2_500)) break;
    evaluated++;
    const pDiag = ensureDiag(cand.provider);
    let dl = await downloadAndValidateImageBinary(cand.directUrl, {
      maxDownloadBytes: effectiveMaxBytes,
      hardMinWidth: inlineHardMinW,
      hardMinHeight: inlineHardMinH,
      titleHint: cand.queryUsed || cand.title,
      timeoutMs: 8_000,
      fetchFn: externalFetch,
    });
    if (!dl.ok && cand.fallbackUrl && !subrequestLimitHit && remainingExternalFetches() >= 1) {
      dl = await downloadAndValidateImageBinary(cand.fallbackUrl, {
        maxDownloadBytes: effectiveMaxBytes,
        hardMinWidth: inlineHardMinW,
        hardMinHeight: inlineHardMinH,
        titleHint: cand.queryUsed || cand.title,
        timeoutMs: 8_000,
        fetchFn: externalFetch,
      });
    }
    if (!dl.ok) {
      lastCode = subrequestLimitHit ? "CF_SUBREQUEST_LIMIT_HIT" : "IMAGE_DOWNLOAD_OR_VALIDATION_FAILED";
      lastMessage = dl.error;
      pushReason(pDiag.downloadErrors, dl.error);
      continue;
    }

    const bin = dl.data;
    const lowerSha = bin.sha256.toLowerCase();
    const sha8 = lowerSha.slice(0, 8);
    if (usedHashes.has(lowerSha) || usedSha8.has(sha8) || existingNames.has(bin.fileName.toLowerCase())) {
      pDiag.rejectedCount++;
      pushReason(pDiag.rejectionReasons, "هش باینری تکراری با تصویر شاخص یا مقالات دیگر");
      continue;
    }

    if (
      params.enableVisionCheck !== false &&
      visionChecksRemainingThisSearch > 0 &&
      timeRemainingMs() >= 4_000
    ) {
      visionChecksRemainingThisSearch--;
      const vision = await evaluateImageRelevanceWithVision({
        env: params.env,
        jobId: params.jobId,
        topicTitle: params.articleTitle,
        sectionHeading: params.sectionHeading,
        candidateTitle: cand.title,
        queryUsed: cand.queryUsed,
        binary: bin,
        adapterFactory: params.adapterFactory,
        maxVisionChecksPerDay: params.maxVisionChecksPerDay,
        now: params.now,
      });
      if (vision.checked) {
        visionChecked = true;
        visionAccepted = vision.accepted;
        if (!vision.accepted) {
          pDiag.rejectedCount++;
          pushReason(pDiag.rejectionReasons, `رد بینایی: ${vision.reason || "نامرتبط با بخش"}`);
          lastCode = "IMAGE_VISION_REJECTED";
          lastMessage = vision.reason || "تصویر با موضوع بخش هم‌خوانی نداشت.";
          continue;
        }
      }
    }

    attempts++;
    const cleanTitle =
      String(params.slot.altFa || params.sectionHeading || params.articleTitle)
        .replace(/[\[\]|=<>{}\\?#%&"«»‘’“”'~^*()]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 90) || "تصویر علمی دندانپزشکی";

    let uploaded: { mediaId: string; url: string } | null = null;
    for (const mode of bin.mimeType === "image/webp" ? (["json"] as const) : (["json", "multipart"] as const)) {
      try {
        const up = await uploadDentalfyMedia(params.env, {
          bytes: bin.bytes,
          mimeType: bin.mimeType,
          fileName: bin.fileName,
          title: cleanTitle,
          sourceImageUrl: cand.directUrl,
          jobId: params.jobId,
          uploadMode: mode,
          asciiTitleFallback: mode === "multipart",
        });
        uploaded = { mediaId: up.mediaId, url: up.url };
        break;
      } catch (err: any) {
        const msg = redactSensitiveString(String(err?.message || err || "Upload failed"));
        pushReason(pDiag.uploadErrors, msg);
        if (/too many subrequests/i.test(msg)) {
          subrequestLimitHit = true;
          lastCode = "CF_SUBREQUEST_LIMIT_HIT";
          lastMessage = msg;
          break;
        }
        lastCode = err?.code ? `DENTALFY_IMAGE_${String(err.code).toUpperCase()}` : "IMAGE_UPLOAD_FAILED";
        lastMessage = msg;
        if (err?.code === "unauthorized" || err?.code === "forbidden") break;
      }
    }

    if (!uploaded) {
      if (subrequestLimitHit || lastCode.includes("UNAUTHORIZED") || lastCode.includes("FORBIDDEN")) break;
      continue;
    }

    const urlCheck = validateUploadedDentalfyMediaUrl(uploaded.url, dentalfyBaseUrl, cand.directUrl);
    if (!urlCheck.ok) {
      lastCode = "IMAGE_URL_VALIDATION_FAILED";
      lastMessage = urlCheck.error;
      continue;
    }

    pDiag.succeededCount++;
    await recordImageUsageHistory(db, {
      hashSha256: bin.sha256,
      sourceUrl: cand.directUrl,
      fallbackUrl: cand.fallbackUrl,
      canonicalKeys: extractCanonicalImageKeys(cand.directUrl),
      sourceId: cand.id,
      sourceProvider: cand.provider,
      dentalfyMediaId: uploaded.mediaId,
      dentalfyUrl: urlCheck.resolvedUrl,
      title: bin.fileName,
      jobId: params.jobId,
      usedAt: new Date().toISOString(),
    }).catch(() => {});

    const alt = String(params.slot.altFa || params.sectionHeading || params.articleTitle).trim();
    const caption = String(params.slot.captionFa || "").trim();
    const block: DentalfyBlock = {
      id: params.slot.id,
      type: "image",
      value: {
        url: urlCheck.resolvedUrl,
        alt,
        ...(caption ? { caption } : {}),
      },
    };

    return {
      resolved: true,
      block,
      sha256: bin.sha256,
      sourceUrl: cand.directUrl,
      imageWorkflow: {
        status: "uploaded",
        enabled: true,
        queriesUsed: queries,
        candidatesFound: rawPool.length,
        candidatesEvaluated: evaluated,
        selectedProvider: cand.provider,
        selectedSourceUrl: cand.directUrl,
        selectedSourceId: cand.id,
        dentalfyUrl: urlCheck.resolvedUrl,
        dentalfyMediaId: uploaded.mediaId,
        width: bin.width,
        height: bin.height,
        mimeType: bin.mimeType,
        sizeBytes: bin.sizeBytes,
        sha256: bin.sha256,
        license: {
          code: cand.licenseCode,
          url: cand.licenseUrl,
          creator: cand.creator,
          landingUrl: cand.landingUrl,
        },
        altText: alt,
        attempts,
        durationMs: Date.now() - startMs,
        preflight: preflightResult,
        providerDiagnostics: Array.from(diagMap.values()),
        visionChecked,
        visionAccepted,
      },
    };
  }

  if (
    params.enableWorkersAiFallback !== false &&
    !subrequestLimitHit &&
    !lastCode.includes("UNAUTHORIZED") &&
    !lastCode.includes("FORBIDDEN") &&
    timeRemainingMs() >= 2_500
  ) {
    const aiDiag = ensureDiag("workers_ai");
    aiDiag.queriesUsed = queries.slice(0, 2);
    const aiGen = await generateFallbackImageWithWorkersAi({
      env: params.env,
      jobId: params.jobId,
      title: params.articleTitle,
      sectionHeading: params.sectionHeading,
      queries,
      hardMinWidth: inlineHardMinW,
      hardMinHeight: inlineHardMinH,
      maxDailyImages: params.maxWorkersAiImagesPerDay ?? settings.maxWorkersAiImagesPerDay,
      now: params.now,
      externalFetchFn: externalFetch,
      altFa: params.slot.altFa,
      captionFa: params.slot.captionFa,
      onHeartbeat: params.onHeartbeat,
    });
    if (aiGen.ok) {
      aiDiag.succeededCount++;
      attempts++;
      const block: DentalfyBlock = {
        id: params.slot.id,
        type: "image",
        value: {
          url: aiGen.dentalfyUrl,
          alt: aiGen.altText,
          caption: aiGen.caption,
        },
      };
      return {
        resolved: true,
        block,
        sha256: aiGen.data.sha256,
        sourceUrl: `workers-ai://${WORKERS_AI_IMAGE_MODEL}/${aiGen.data.sha256.slice(0, 12)}`,
        imageWorkflow: {
          status: "uploaded",
          enabled: true,
          queriesUsed: queries,
          candidatesFound: rawPool.length + 1,
          candidatesEvaluated: evaluated + 1,
          selectedProvider: "workers_ai",
          selectedSourceUrl: `workers-ai://${WORKERS_AI_IMAGE_MODEL}/${aiGen.data.sha256.slice(0, 12)}`,
          selectedSourceId: `flux-1-schnell:${aiGen.data.sha256.slice(0, 12)}`,
          dentalfyUrl: aiGen.dentalfyUrl,
          dentalfyMediaId: aiGen.mediaId,
          width: aiGen.data.width,
          height: aiGen.data.height,
          mimeType: aiGen.data.mimeType,
          sizeBytes: aiGen.data.sizeBytes,
          sha256: aiGen.data.sha256,
          license: {
            code: "AI Generated (Cloudflare Workers AI)",
            creator: WORKERS_AI_IMAGE_MODEL,
          },
          altText: aiGen.altText,
          caption: aiGen.caption,
          attributionNote: aiGen.attributionNote,
          attempts,
          durationMs: Date.now() - startMs,
          preflight: preflightResult,
          providerDiagnostics: Array.from(diagMap.values()),
          visionChecked,
          visionAccepted,
        },
      };
    } else if (aiGen.code !== "WORKERS_AI_UNAVAILABLE") {
      aiDiag.rejectedCount++;
      pushReason(aiDiag.uploadErrors, aiGen.error);
      if (aiGen.code === "WORKERS_AI_DAILY_CAP_REACHED" && top.length === 0) {
        lastCode = aiGen.code;
        lastMessage = aiGen.error;
      }
    }
  }

  return {
    resolved: false,
    imageWorkflow: {
      status: top.length === 0 ? "not_found" : "failed",
      enabled: true,
      queriesUsed: queries,
      candidatesFound: rawPool.length,
      candidatesEvaluated: evaluated,
      dentalfyUrl: "",
      attempts,
      durationMs: Date.now() - startMs,
      errorCode: lastCode,
      errorMessage: lastMessage,
      preflight: preflightResult,
      providerDiagnostics: Array.from(diagMap.values()),
      visionChecked,
      visionAccepted,
    },
  };
}

