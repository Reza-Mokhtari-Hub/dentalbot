import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { saveAuthorCredentials } from "../src/dentalfy/authorAuth.ts";
import {
  uploadDentalfyMedia,
  validateUploadedDentalfyMediaUrl,
} from "../src/dentalfy/client.ts";
import {
  createArticleJob,
  runArticleJobPipeline,
} from "../src/jobs/pipeline.ts";
import {
  acquireAndUploadFeaturedImage,
  buildImageSearchQueries,
  downloadAndValidateImageBinary,
  extractCanonicalImageKeys,
  inspectImageBinary,
  isAllowedCommercialLicense,
  isSafePublicHttpsUrl,
  loadImageWorkflowSettings,
  saveImageWorkflowSettings,
  scoreImageCandidate,
  sha256Hex,
} from "../src/media/featuredImage.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { createBotSession, syncEnvBootstrapAdmin } from "../src/security/auth.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { WorkerEnv } from "../src/types.ts";

const ALL_MIGRATIONS = [
  fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0002_bot_auth.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0003_author_logs_weekly.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0004_ai_orchestration.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0005_step_execution_visibility.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0006_model_modalities.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0007_workflow_continuation_reliability.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0008_submission_verification_and_quality_gate.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0009_quality_explainability.sql", import.meta.url), "utf8"),
  fs.readFileSync(new URL("../migrations/0010_database_storage_cleanup.sql", import.meta.url), "utf8"),
].join("\n");

const MASTER_KEY = "test-master-key-featured-image-32b!!";
const HMAC_SECRET = "test-hmac-secret-featured-image";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function toBody(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function makeValidPngBytes(width = 1280, height = 720, salt = 1): Uint8Array {
  const bytes = new Uint8Array(512);
  // PNG magic
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  // IHDR tag
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  // Width BE
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  // Height BE
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  bytes[24] = 8; // bit depth
  bytes[25] = 2; // RGB
  for (let i = 32; i < bytes.length; i++) {
    bytes[i] = (i * 17 + salt) & 0xff;
  }
  return bytes;
}

function makeValidJpegBytes(width = 1400, height = 800, salt = 2): Uint8Array {
  const bytes = new Uint8Array(512);
  // SOI
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  // APP0 marker FF E0 len 16
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  bytes[4] = 0x00;
  bytes[5] = 0x10;
  // SOF0 marker FF C0 at offset 20
  bytes[20] = 0xff;
  bytes[21] = 0xc0;
  bytes[22] = 0x00;
  bytes[23] = 0x11;
  bytes[24] = 8; // precision
  bytes[25] = (height >>> 8) & 0xff;
  bytes[26] = height & 0xff;
  bytes[27] = (width >>> 8) & 0xff;
  bytes[28] = width & 0xff;
  for (let i = 40; i < bytes.length; i++) {
    bytes[i] = (i * 13 + salt) & 0xff;
  }
  return bytes;
}

function makeValidWebpVp8xBytes(width = 1600, height = 900): Uint8Array {
  const bytes = new Uint8Array(512);
  // RIFF .... WEBP
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  // VP8X chunk
  bytes.set([0x56, 0x50, 0x38, 0x58], 12);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  bytes[24] = wMinus1 & 0xff;
  bytes[25] = (wMinus1 >>> 8) & 0xff;
  bytes[26] = (wMinus1 >>> 16) & 0xff;
  bytes[27] = hMinus1 & 0xff;
  bytes[28] = (hMinus1 >>> 8) & 0xff;
  bytes[29] = (hMinus1 >>> 16) & 0xff;
  return bytes;
}

async function setupEnv(opts?: { authMode?: "author_session" | "automation_token" }) {
  const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
  await ensureAutomationSeedData(db, { dentalfyBaseUrl: "https://dentalfy.ir" });

  const encKey = await encryptSecret("secret-ai-key-img-test-1234", MASTER_KEY);
  await db
    .prepare(
      `INSERT INTO providers (id, name, slug, protocol, base_url, encrypted_api_key, key_iv, key_mask, billing_tier, is_enabled)
       VALUES ('p-test', 'TestProvider', 'test-prov', 'openai_compatible', 'https://api.example.com/v1', ?, ?, 'sec***234', 'free_tier', 1)`
    )
    .bind(encKey.ciphertext, encKey.iv)
    .run();
  await db
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_enabled, is_free_tier, supports_json, supports_embeddings)
       VALUES ('pm-1', 'p-test', 'model-clinical', 'Clinical Model', 1, 1, 1, 0)`
    )
    .run();

  const authMode = opts?.authMode || "author_session";
  await db
    .prepare("UPDATE automation_settings SET quality_threshold = 70, auto_publish_enabled = 0 WHERE id = 'default'")
    .run();
  await db
    .prepare("UPDATE author_connections SET auth_mode = ? WHERE id = 'default'")
    .bind(authMode)
    .run();

  const env: WorkerEnv = {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: HMAC_SECRET,
    DENTALFY_BASE_URL: "https://dentalfy.ir",
    DENTALFY_AUTOMATION_TOKEN: authMode === "automation_token" ? "dfy_test_token_img_xyz" : undefined,
  };

  if (authMode === "author_session") {
    await saveAuthorCredentials(env, {
      email: "author@dentalfy.ir",
      password: "super-secret-author-password",
      dentalfyBaseUrl: "https://dentalfy.ir",
      authMode: "author_session",
    });
    const encSess = await encryptSecret(
      JSON.stringify({
        token: "author-session-token-secret-abc",
        cookieHeader: "dentalfy_sid=author-cookie-secret-xyz",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
      MASTER_KEY
    );
    await db
      .prepare(
        `UPDATE author_connections
         SET encrypted_session_json = ?, session_iv = ?, session_expires_at = ?,
             connection_status = 'connected', author_id = 'author-1', author_name = 'دکتر رضایی',
             author_role = 'author', author_permissions_json = '["posts:create","media:upload"]'
         WHERE id = 'default'`
      )
      .bind(encSess.ciphertext, encSess.iv, new Date(Date.now() + 86_400_000).toISOString())
      .run();
  }

  return { db, env };
}

function sampleVerifiedRef() {
  return {
    title: "Endodontic root canal irrigation and ultrasonic activation in molar teeth",
    authors: "Plotino G, Grande NM",
    journal: "Journal of Endodontics",
    year: "2024",
    doi: "10.1016/j.joen.2024.01.005",
    pmid: "38119988",
    url: "https://pubmed.ncbi.nlm.nih.gov/38119988/",
    sourceProvider: "pubmed" as const,
    studyType: "Systematic Review",
    evidenceRank: 95,
    verified: true,
    abstractSnippet: "Ultrasonic irrigant activation improves smear layer removal in curved root canals.",
  };
}

function validPersianBody(repeat = 3): string {
  const unit =
    "درمان ریشه و شستشوی کانال دندان یکی از حساس‌ترین مراحل اندودنتیکس بالینی برای حذف باکتری‌ها و دبری‌های عاجی است. " +
    "استفاده اصولی از هیپوکلریت سدیم همراه با فعال‌سازی اولتراسونیک سبب نفوذ بهتر محلول در کانال‌های جانبی و ایستموس می‌شود. " +
    "رعایت طول کارکرد دقیق با اپکس‌لوکیتور و رادیوگرافی پری‌اپیکال پیشگیری از اکسپوژر بافت‌های پری‌اپیکال را تضمین می‌کند.";
  return Array.from({ length: repeat }, () => unit).join(" ");
}

async function seedStages1To10(db: WorkerEnv["DB"], jobId: string) {
  const title = "پروتکل‌های شستشوی کانال ریشه در درمان اندودنتیکس مولرها";
  const slug = "root-canal-irrigation-protocols";
  const ref = sampleVerifiedRef();
  const blocks = [
    { id: "h-1", type: "heading", value: { level: "h2", text: "اصول بیولوژیک شستشوی کانال" } },
    { id: "p-1", type: "text", value: validPersianBody(3) },
    { id: "h-2", type: "heading", value: { level: "h2", text: "فعال‌سازی اولتراسونیک و ایمنی کلینیکی" } },
    { id: "p-2", type: "text", value: validPersianBody(3) },
  ];
  const articleObj = {
    title,
    slug,
    summary: "بررسی علمی روش‌های شستشوی کانال ریشه و فعال‌سازی اولتراسونیک در دندانپزشکی.",
    seoTitle: "پروتکل‌های شستشوی کانال ریشه | دنتالفای",
    seoDescription: "راهنمای علمی شستشوی کانال ریشه در درمان اندودنتیکس",
    seoKeywords: ["درمان ریشه", "شستشوی کانال"],
    tags: ["درمان ریشه", "اندودنتیکس"],
    blocks,
    citedReferenceIndices: [1],
  };
  const stages: Array<[string, unknown]> = [
    [
      "topic_selection",
      {
        title,
        englishQuery: "endodontic root canal irrigation ultrasonic",
        categoryName: "درمان ریشه (اندودانتیکس)",
        subcategory: "شستشوی کانال ریشه",
        angle: "مقایسه فعال‌سازی اولتراسونیک و شستشوی متداول",
        educationalObjective: "آموزش روش‌های شستشوی کانال ریشه",
        searchIntent: "شستشوی کانال ریشه",
        keywords: ["درمان ریشه", "کانال ریشه", "اندودنتیکس"],
      },
    ],
    ["research", { references: [ref], sourcesQueried: ["pubmed"] }],
    ["research_synthesis", { establishedFacts: ["فعال‌سازی اولتراسونیک پاکسازی کانال را بهبود می‌بخشد."] }],
    ["outlining", { title, sections: [{ heading: "اصول بیولوژیک شستشوی کانال", subheadings: [], keyPoints: ["هیپوکلریت"] }] }],
    ["drafting", articleObj],
    [
      "independent_review",
      {
        needsRevision: false,
        issues: [],
        rubricScores: {
          scientificAccuracy: 94,
          practicalUsefulness: 92,
          originality: 90,
          completeness: 90,
          educationalClarity: 91,
          logicalStructure: 92,
          persianQuality: 92,
          seoQuality: 90,
        },
        summary: "بازبینی علمی تایید شد.",
      },
    ],
    ["revision", articleObj],
    ["reference_check", [ref]],
    ["duplicate_check", { passed: true, highestScore: 0.1, reason: "unique", matches: [] }],
    [
      "quality_evaluation",
      {
        overallScore: 92,
        passed: true,
        thresholdUsed: 70,
        dimensions: {
          scientificAccuracy: 94,
          practicalUsefulness: 92,
          originality: 90,
          completeness: 90,
          educationalClarity: 91,
          logicalStructure: 92,
          persianQuality: 92,
          seoQuality: 90,
        },
        safetyFlags: [],
        verifiedReferencesCount: 1,
        unverifiedReferencesCount: 0,
        reviewerSummary: "مقاله دارای کیفیت مطلوب است.",
        revisionNotes: [],
      },
    ],
  ];
  for (const [step, out] of stages) {
    await db
      .prepare("UPDATE job_steps SET status = 'completed', output_json = ? WHERE job_id = ? AND step_name = ?")
      .bind(JSON.stringify(out), jobId, step)
      .run();
  }
}

describe("Featured Image Search, Validation, Upload & Pipeline Suite", () => {
  it("1. Query builder translates Persian dental topics & references into clinical English search queries", () => {
    const queries = buildImageSearchQueries({
      title: "مقایسه ایمپلنت دندانی و پیوند استخوان در فک بالا",
      categoryName: "جراحی دهان و ایمپلنت",
      headings: ["استئواینتگریشن فیکسچر", "سینوس لیفت ماگزیلا"],
      tags: ["ایمپلنت", "استئواینتگریشن"],
      references: [sampleVerifiedRef()],
      maxQueries: 4,
    });
    assert.ok(queries.length >= 2 && queries.length <= 4);
    assert.ok(queries.some((q) => q.includes("implant")));
    assert.ok(!queries.some((q) => q.toLowerCase().includes("smiling portrait")));
  });

  it("2. License allowlist permits open commercial licenses and strictly blocks NC/ND/FairUse/unknown", () => {
    assert.equal(isAllowedCommercialLicense("cc0"), true);
    assert.equal(isAllowedCommercialLicense("PDM"), true);
    assert.equal(isAllowedCommercialLicense("by", "https://creativecommons.org/licenses/by/4.0/"), true);
    assert.equal(isAllowedCommercialLicense("CC BY-SA 4.0"), true);
    assert.equal(isAllowedCommercialLicense("Unsplash License", "https://unsplash.com/license"), true);

    assert.equal(isAllowedCommercialLicense("by-nc"), false);
    assert.equal(isAllowedCommercialLicense("by-nc-sa"), false);
    assert.equal(isAllowedCommercialLicense("by-nd"), false);
    assert.equal(isAllowedCommercialLicense("Fair use"), false);
    assert.equal(isAllowedCommercialLicense("All rights reserved"), false);
    assert.equal(isAllowedCommercialLicense(""), false);
  });

  it("3. Candidate evaluator filters watermarks, SVG/HTML, tiny thumbnails, portraits, and unrelated photos", () => {
    const ctx = {
      queries: ["endodontic root canal dental"],
      preferredMinWidth: 1200,
      preferredMinHeight: 630,
      hardMinWidth: 800,
      hardMinHeight: 420,
    };

    const watermarked = scoreImageCandidate(
      {
        provider: "openverse",
        id: "w1",
        title: "Endodontic root canal shutterstock preview",
        directUrl: "https://images.example.org/shutterstock-preview.jpg",
        width: 1400,
        height: 800,
        licenseCode: "by",
        queryUsed: "endodontic root canal dental",
      },
      ctx
    );
    assert.equal(watermarked.accepted, false);

    const unrelated = scoreImageCandidate(
      {
        provider: "openverse",
        id: "u1",
        title: "Mountain sunset lake landscape",
        directUrl: "https://cdn.example.org/sunset.jpg",
        width: 1600,
        height: 900,
        licenseCode: "cc0",
        queryUsed: "endodontic root canal dental",
      },
      ctx
    );
    assert.equal(unrelated.accepted, false);

    const good = scoreImageCandidate(
      {
        provider: "wikimedia",
        id: "g1",
        title: "Endodontic root canal molar tooth radiograph clinical",
        directUrl: "https://upload.wikimedia.org/wikipedia/commons/endodontic_molar.jpg",
        width: 1600,
        height: 900,
        licenseCode: "CC BY-SA 4.0",
        queryUsed: "endodontic root canal dental",
      },
      ctx
    );
    assert.equal(good.accepted, true);
    assert.ok(good.score >= 40);
  });

  it("4. SSRF guard blocks HTTP, localhost, private IPv4/IPv6, cloud metadata IP, obfuscated IPs, and credentials", () => {
    const badUrls = [
      "http://images.example.org/tooth.jpg",
      "https://localhost/tooth.jpg",
      "https://127.0.0.1/tooth.jpg",
      "https://10.0.0.5/tooth.jpg",
      "https://172.16.12.4/tooth.jpg",
      "https://192.168.1.10/tooth.jpg",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/tooth.jpg",
      "https://2130706433/tooth.jpg",
      "https://0x7f000001/tooth.jpg",
      "https://[::1]/tooth.jpg",
      "https://[::ffff:127.0.0.1]/tooth.jpg",
      "https://[fe80::1]/tooth.jpg",
      "https://user:pass@cdn.example.org/tooth.jpg",
      "https://cdn.example.org:8443/tooth.jpg",
      "https://metadata.google.internal/computeMetadata/v1/",
    ];
    for (const u of badUrls) {
      assert.equal(isSafePublicHttpsUrl(u).ok, false, `Expected blocked SSRF URL: ${u}`);
    }
    assert.equal(isSafePublicHttpsUrl("https://upload.wikimedia.org/wikipedia/commons/a/ab/tooth.jpg").ok, true);
  });

  it("5. Downloader validates safe redirects and aborts redirects pointing to private/metadata IPs or exceeding hops", async () => {
    const validPng = makeValidPngBytes(1200, 675);
    const ssrfRedirectFetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("step1")) {
        return new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/latest/meta-data" } });
      }
      return new Response(toBody(validPng), { status: 200, headers: { "Content-Type": "image/png" } });
    };

    const blocked = await downloadAndValidateImageBinary("https://cdn.example.org/step1.png", {
      maxDownloadBytes: 2 * 1024 * 1024,
      hardMinWidth: 800,
      hardMinHeight: 420,
      fetchFn: ssrfRedirectFetch as typeof fetch,
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(blocked.error, /private or internal/i);

    const safeRedirectFetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("redir.example.org")) {
        return new Response(null, { status: 301, headers: { Location: "https://media.example.org/final.png" } });
      }
      return new Response(toBody(validPng), { status: 200, headers: { "Content-Type": "image/png" } });
    };
    const okRes = await downloadAndValidateImageBinary("https://redir.example.org/pic.png", {
      maxDownloadBytes: 2 * 1024 * 1024,
      hardMinWidth: 800,
      hardMinHeight: 420,
      fetchFn: safeRedirectFetch as typeof fetch,
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) assert.equal(okRes.finalUrl, "https://media.example.org/final.png");
  });

  it("6. Rejects HTML error pages and SVG payloads disguised with .jpg extensions", async () => {
    const htmlFetch = async () =>
      new Response("<!DOCTYPE html><html><body>Cloudflare Access Denied</body></html>", {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });

    const resHtml = await downloadAndValidateImageBinary("https://cdn.example.org/fake.jpg", {
      maxDownloadBytes: 2 * 1024 * 1024,
      hardMinWidth: 800,
      hardMinHeight: 420,
      fetchFn: htmlFetch as typeof fetch,
    });
    assert.equal(resHtml.ok, false);
    if (!resHtml.ok) assert.match(resHtml.error, /HTML|XML|SVG/i);
  });

  it("7. Streaming downloader stops and rejects files exceeding maxDownloadBytes cap", async () => {
    const streamFetch = async () => {
      const chunk = new Uint8Array(60 * 1024);
      chunk.set(makeValidPngBytes(1200, 675).subarray(0, 64), 0);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "image/png" } });
    };

    const res = await downloadAndValidateImageBinary("https://cdn.example.org/huge.png", {
      maxDownloadBytes: 100 * 1024,
      hardMinWidth: 800,
      hardMinHeight: 420,
      fetchFn: streamFetch as typeof fetch,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /exceeded max limit/i);
  });

  it("8. Parses real PNG, JPEG SOF0, and WebP VP8X dimensions from magic bytes and rejects undersized images", async () => {
    const pngOk = await inspectImageBinary(makeValidPngBytes(1280, 720), { hardMinWidth: 800, hardMinHeight: 420 });
    assert.equal(pngOk.ok, true);
    if (pngOk.ok) {
      assert.equal(pngOk.data.mimeType, "image/png");
      assert.equal(pngOk.data.width, 1280);
      assert.equal(pngOk.data.height, 720);
    }

    const jpgOk = await inspectImageBinary(makeValidJpegBytes(1440, 900), { hardMinWidth: 800, hardMinHeight: 420 });
    assert.equal(jpgOk.ok, true);
    if (jpgOk.ok) {
      assert.equal(jpgOk.data.mimeType, "image/jpeg");
      assert.equal(jpgOk.data.width, 1440);
      assert.equal(jpgOk.data.height, 900);
    }

    const webpOk = await inspectImageBinary(makeValidWebpVp8xBytes(1600, 900), { hardMinWidth: 800, hardMinHeight: 420 });
    assert.equal(webpOk.ok, true);
    if (webpOk.ok) {
      assert.equal(webpOk.data.mimeType, "image/webp");
      assert.equal(webpOk.data.width, 1600);
      assert.equal(webpOk.data.height, 900);
    }

    const tinyPng = await inspectImageBinary(makeValidPngBytes(200, 120), { hardMinWidth: 800, hardMinHeight: 420 });
    assert.equal(tinyPng.ok, false);
  });

  it("9 & 10. Searches Openverse, Wikimedia Commons, and key-configured Unsplash/Pexels/Pixabay providers cleanly", async () => {
    const { env } = await setupEnv();
    env.UNSPLASH_ACCESS_KEY = "unsplash-secret-key-test";
    const pngBytes = makeValidPngBytes(1280, 720, 9);
    const seenProviders: string[] = [];

    const mockExternalFetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("https://api.openverse.org")) {
        seenProviders.push("openverse");
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-bad",
                title: "Endodontic diagram",
                url: "https://cdn.example.org/bad-nc.jpg",
                width: 1400,
                height: 800,
                license: "by-nc",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://commons.wikimedia.org")) {
        seenProviders.push("wikimedia");
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (url.startsWith("https://api.unsplash.com")) {
        seenProviders.push("unsplash");
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "uns-1",
                alt_description: "Dental endodontic clinical instrument microscope",
                width: 1600,
                height: 900,
                urls: { regular: "https://cdn.example.org/dental-uns-1.png" },
                user: { name: "Dr Photo" },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url === "https://cdn.example.org/dental-uns-1.png") {
        return new Response(toBody(pngBytes), { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("Not Found", { status: 404 });
    };

    env.LOCAL_DENTALFY_FETCH = async (path, init) => {
      if (path === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (path === "/api/media/upload") {
        const body = JSON.parse(String(init?.body || "{}"));
        assert.equal(body.fileType, "image");
        assert.ok(String(body.file).startsWith("data:image/png;base64,"));
        return new Response(
          JSON.stringify({
            success: true,
            _id: "media-uns-99",
            url: "https://res.cloudinary.com/dentalfy/image/upload/v1/dental-uns-1.png",
          }),
          { status: 201 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-multi-prov-1",
      title: "درمان ریشه و اندودنتیکس پیشرفته",
      externalFetchFn: mockExternalFetch as typeof fetch,
    });

    assert.equal(res.status, "uploaded");
    assert.equal(res.selectedProvider, "unsplash");
    assert.equal(res.dentalfyMediaId, "media-uns-99");
    assert.equal(res.dentalfyUrl, "https://res.cloudinary.com/dentalfy/image/upload/v1/dental-uns-1.png");
    assert.ok(seenProviders.includes("openverse"));
    assert.ok(seenProviders.includes("wikimedia"));
    assert.ok(seenProviders.includes("unsplash"));
  });

  it("11 & 12. uploadDentalfyMedia handles 401 session expiration with single re-login retry and never uses automation_token silently", async () => {
    const { env } = await setupEnv({ authMode: "author_session" });
    let uploadCalls = 0;
    let reloginCalls = 0;

    env.LOCAL_DENTALFY_FETCH = async (path, init) => {
      const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
      if (path === "/api/media/upload") {
        uploadCalls++;
        if (uploadCalls === 1) {
          return new Response(JSON.stringify({ error: "Expired" }), { status: 401 });
        }
        assert.equal(auth, "Bearer fresh-author-token-2");
        return new Response(
          JSON.stringify({
            success: true,
            _id: "dfy-media-reauth-1",
            url: "/uploads/reauth-dental.png",
          }),
          { status: 201 }
        );
      }
      if (path === "/api/auth/login") {
        reloginCalls++;
        return new Response(
          JSON.stringify({
            token: "fresh-author-token-2",
            user: { _id: "author-1", name: "دکتر رضایی", role: "author", permissions: ["posts:create", "media:upload"] },
          }),
          { status: 200, headers: { "Set-Cookie": "dentalfy_sid=fresh-cookie-2; Path=/; HttpOnly" } }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const uploaded = await uploadDentalfyMedia(env, {
      bytes: makeValidPngBytes(1200, 675),
      mimeType: "image/png",
      fileName: "tooth.png",
      title: "tooth",
      jobId: "job-reauth-upload",
    });

    assert.equal(reloginCalls, 1);
    assert.equal(uploadCalls, 2);
    assert.equal(uploaded.mediaId, "dfy-media-reauth-1");
    assert.equal(uploaded.url, "https://dentalfy.ir/uploads/reauth-dental.png");
  });

  it("13. Rejects upload cleanly when active authMode is automation_token instead of author_session", async () => {
    const { env } = await setupEnv({ authMode: "automation_token" });
    await assert.rejects(
      () =>
        uploadDentalfyMedia(env, {
          bytes: makeValidPngBytes(1200, 675),
          mimeType: "image/png",
          fileName: "tooth.png",
          title: "tooth",
        }),
      /author_session/i
    );
  });

  it("14 & 15. Validates Dentalfy upload response URLs: resolves relative paths and rejects echoed external URLs", () => {
    const rel = validateUploadedDentalfyMediaUrl("/uploads/img-1.webp", "https://dentalfy.ir");
    assert.equal(rel.ok, true);
    if (rel.ok) assert.equal(rel.resolvedUrl, "https://dentalfy.ir/uploads/img-1.webp");

    const cloudinary = validateUploadedDentalfyMediaUrl(
      "https://res.cloudinary.com/dentalfy/image/upload/v1/x.jpg",
      "https://dentalfy.ir",
      "https://upload.wikimedia.org/wikipedia/commons/x.jpg"
    );
    assert.equal(cloudinary.ok, true);

    const echoed = validateUploadedDentalfyMediaUrl(
      "https://images.unsplash.com/photo-123",
      "https://dentalfy.ir",
      "https://images.unsplash.com/photo-123"
    );
    assert.equal(echoed.ok, false);

    const untrusted = validateUploadedDentalfyMediaUrl(
      "https://random-untrusted-domain.example/img.jpg",
      "https://dentalfy.ir"
    );
    assert.equal(untrusted.ok, false);
  });

  it("16. Duplicate protection blocks reusing the same external image hash on a different job, while reusing on same-job retry", async () => {
    const { env } = await setupEnv();
    const sharedBytes = makeValidPngBytes(1280, 720, 42);
    const secondBytes = makeValidPngBytes(1280, 720, 99);
    let mediaUploads = 0;

    const mockExternalFetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-shared",
                title: "Endodontic root canal molar clinical view 1",
                url: "https://cdn.example.org/shared-1.png",
                width: 1280,
                height: 720,
                license: "cc0",
              },
              {
                id: "ov-second",
                title: "Endodontic root canal molar clinical view 2",
                url: "https://cdn.example.org/shared-2.png",
                width: 1280,
                height: 720,
                license: "by",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (url === "https://cdn.example.org/shared-1.png") {
        return new Response(toBody(sharedBytes), { status: 200, headers: { "Content-Type": "image/png" } });
      }
      if (url === "https://cdn.example.org/shared-2.png") {
        return new Response(toBody(secondBytes), { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("Not found", { status: 404 });
    };

    env.LOCAL_DENTALFY_FETCH = async (path) => {
      if (path === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (path === "/api/media/upload") {
        mediaUploads++;
        return new Response(
          JSON.stringify({
            success: true,
            _id: `media-${mediaUploads}`,
            url: `https://res.cloudinary.com/dentalfy/image/upload/v1/asset-${mediaUploads}.png`,
          }),
          { status: 201 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    // Job A gets ov-shared -> media-1
    const first = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-dedupe-A",
      title: "درمان ریشه دندان مولر",
      externalFetchFn: mockExternalFetch as typeof fetch,
    });
    assert.equal(first.status, "uploaded");
    assert.equal(first.dentalfyMediaId, "media-1");

    // Retrying same Job A reuses existing Dentalfy asset without uploading again
    const retrySameJob = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-dedupe-A",
      title: "درمان ریشه دندان مولر",
      externalFetchFn: mockExternalFetch as typeof fetch,
    });
    assert.equal(retrySameJob.status, "reused_existing");
    assert.equal(retrySameJob.dentalfyMediaId, "media-1");
    assert.equal(mediaUploads, 1);

    // Job B skips ov-shared and picks ov-second -> media-2
    const second = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-dedupe-B",
      title: "تکنیک جدید درمان ریشه",
      externalFetchFn: mockExternalFetch as typeof fetch,
    });
    assert.equal(second.status, "uploaded");
    assert.equal(second.dentalfyMediaId, "media-2");
    assert.equal(second.selectedSourceId, "ov-second");
    assert.equal(mediaUploads, 2);
  });

  it("17. Full Stage 11 pipeline searches, downloads, uploads to Dentalfy, and attaches verified Dentalfy coverImage", async () => {
    const { db, env } = await setupEnv();
    const imgBytes = makeValidJpegBytes(1400, 788, 77);
    let submittedPayload: any = null;
    const createdPosts = new Map<string, any>();

    const mockExternalFetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-pipe-1",
                title: "Endodontic root canal tooth treatment",
                url: "https://cdn.example.org/pipe-tooth.jpg",
                width: 1400,
                height: 788,
                license: "cc0",
                creator: "OpenDental",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (url === "https://cdn.example.org/pipe-tooth.jpg") {
        return new Response(toBody(imgBytes), { status: 200, headers: { "Content-Type": "image/jpeg" } });
      }
      return new Response("Not found", { status: 404 });
    };

    env.LOCAL_DENTALFY_FETCH = async (path, init) => {
      if (path === "/api/categories") {
        return new Response(JSON.stringify([{ _id: "c1", name: "درمان ریشه (اندودانتیکس)", slug: "endo" }]), { status: 200 });
      }
      if (path.startsWith("/api/posts?") || path === "/api/posts" || path.startsWith("/api/posts/mine")) {
        return new Response(JSON.stringify({ posts: Array.from(createdPosts.values()) }), { status: 200 });
      }
      if (path === "/api/media/list") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path === "/api/media/upload") {
        return new Response(
          JSON.stringify({
            success: true,
            _id: "dfy-uploaded-777",
            url: "https://res.cloudinary.com/dentalfy/image/upload/v1/pipe-tooth.jpg",
          }),
          { status: 201 }
        );
      }
      if (path === "/api/posts/create") {
        submittedPayload = JSON.parse(String(init?.body || "{}"));
        const created = { _id: "post-img-101", slug: submittedPayload?.slug, status: "pending", title: submittedPayload?.title };
        createdPosts.set("post-img-101", created);
        return new Response(JSON.stringify({ success: true, post: created }), { status: 201 });
      }
      if (path === "/api/posts/post-img-101") {
        return new Response(JSON.stringify({ post: createdPosts.get("post-img-101") }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const jobId = await createArticleJob(db, { triggerType: "manual", enableImages: true });
    await seedStages1To10(db, jobId);
    const result = await runArticleJobPipeline({
      env,
      jobId,
      externalImageFetch: mockExternalFetch as typeof fetch,
    });

    assert.equal(result.status, "completed");
    assert.ok(submittedPayload);
    assert.equal(
      submittedPayload.coverImage,
      "https://res.cloudinary.com/dentalfy/image/upload/v1/pipe-tooth.jpg"
    );
    assert.notEqual(submittedPayload.coverImage, "https://cdn.example.org/pipe-tooth.jpg");
    assert.ok(String(submittedPayload.coverImageAlt).length > 5);
  });

  it("18. Enforces failurePolicy modes: continue_without_image, save_as_draft, and fail_job", async () => {
    const emptyExternalFetch = async () => new Response(JSON.stringify({ results: [], query: { pages: {} } }), { status: 200 });

    // Mode A: save_as_draft downgrades status to draft and clears coverImage
    {
      const { db, env } = await setupEnv();
      await saveImageWorkflowSettings(env, { enabled: true, failurePolicy: "save_as_draft" });
      let submittedPayload: any = null;
      const createdPosts = new Map<string, any>();

      env.LOCAL_DENTALFY_FETCH = async (path, init) => {
        if (path === "/api/categories") return new Response(JSON.stringify([{ _id: "c1", name: "درمان ریشه (اندودانتیکس)", slug: "endo" }]), { status: 200 });
        if (path.startsWith("/api/posts?") || path === "/api/posts" || path.startsWith("/api/posts/mine")) {
          return new Response(JSON.stringify({ posts: Array.from(createdPosts.values()) }), { status: 200 });
        }
        if (path === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
        if (path === "/api/posts/create") {
          submittedPayload = JSON.parse(String(init?.body || "{}"));
          const created = { _id: "post-draft-1", slug: submittedPayload?.slug, status: submittedPayload?.status, title: submittedPayload?.title };
          createdPosts.set("post-draft-1", created);
          return new Response(JSON.stringify({ success: true, post: created }), { status: 201 });
        }
        if (path === "/api/posts/post-draft-1") return new Response(JSON.stringify({ post: createdPosts.get("post-draft-1") }), { status: 200 });
        return new Response("Not found", { status: 404 });
      };

      const jobId = await createArticleJob(db, { triggerType: "manual", enableImages: true, requestedSubmissionStatus: "pending" });
      await seedStages1To10(db, jobId);
      const res = await runArticleJobPipeline({
        env,
        jobId,
        externalImageFetch: emptyExternalFetch as typeof fetch,
      });
      assert.equal(res.status, "completed");
      assert.equal(submittedPayload.status, "draft");
      assert.equal(submittedPayload.coverImage, "");
    }

    // Mode B: fail_job aborts cleanly BEFORE POST /api/posts/create
    {
      const { db, env } = await setupEnv();
      await saveImageWorkflowSettings(env, { enabled: true, failurePolicy: "fail_job" });
      let postCreateCalls = 0;

      env.LOCAL_DENTALFY_FETCH = async (path) => {
        if (path === "/api/categories") return new Response(JSON.stringify([{ _id: "c1", name: "درمان ریشه (اندودانتیکس)", slug: "endo" }]), { status: 200 });
        if (path.startsWith("/api/posts")) return new Response(JSON.stringify({ posts: [] }), { status: 200 });
        if (path === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
        if (path === "/api/posts/create") {
          postCreateCalls++;
          return new Response("Should not be called", { status: 500 });
        }
        return new Response("Not found", { status: 404 });
      };

      const jobId = await createArticleJob(db, { triggerType: "manual", enableImages: true });
      await seedStages1To10(db, jobId);
      const res = await runArticleJobPipeline({
        env,
        jobId,
        externalImageFetch: emptyExternalFetch as typeof fetch,
      });
      assert.equal(res.status, "failed");
      assert.equal(postCreateCalls, 0);
      const jobRow = await db.prepare("SELECT status, last_error_code FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
      assert.equal(jobRow.status, "failed");
      assert.equal(jobRow.last_error_code, "IMAGE_NOT_FOUND");
    }
  });

  it("19 & 20. Router settings/job-detail endpoints encrypt/mask provider keys, expose imageWorkflow, and redact logs", async () => {
    const { db, env } = await setupEnv();
    env.BOT_ADMIN_USERNAME = "admin";
    env.BOT_ADMIN_PASSWORD = "AdminPassword!2026";
    await syncEnvBootstrapAdmin(env);
    const adminUser = await db.prepare("SELECT id, username, role FROM bot_users WHERE username = 'admin'").first<any>();
    const session = await createBotSession(db, adminUser.id, "test-agent", 24);
    const sessionToken = session.sessionToken;

    // Save optional Unsplash secret via PUT /api/v1/settings
    const putReq = new Request("https://bot.example.com/api/v1/settings", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        imageSettings: {
          enabled: true,
          failurePolicy: "save_as_draft",
          preferredMinWidth: 1280,
          unsplashAccessKey: "super_secret_unsplash_key_987654",
        },
      }),
    });
    const putRes = await handleWorkerRequest(putReq, env);
    assert.equal(putRes.status, 200);

    // GET /api/v1/settings must never leak raw API key
    const getReq = new Request("https://bot.example.com/api/v1/settings", {
      method: "GET",
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    const getRes = await handleWorkerRequest(getReq, env);
    const getText = await getRes.text();
    assert.ok(!getText.includes("super_secret_unsplash_key_987654"));
    const getJson = JSON.parse(getText);
    assert.equal(getJson.settings.imageSettings.hasUnsplashKey, true);
    assert.equal(getJson.settings.imageSettings.failurePolicy, "save_as_draft");

    // Verify loaded key internally decrypts properly
    const loaded = await loadImageWorkflowSettings(env);
    assert.equal(loaded.keys.unsplash, "super_secret_unsplash_key_987654");

    // Create completed job step with imageWorkflow and verify GET /api/v1/jobs/:id + redacted activity logs
    const jobId = await createArticleJob(db, { triggerType: "manual", enableImages: true });
    await db
      .prepare("UPDATE job_steps SET output_json = ? WHERE job_id = ? AND step_name = 'dentalfy_submission'")
      .bind(
        JSON.stringify({
          postId: "post-1",
          imageWorkflow: {
            status: "uploaded",
            enabled: true,
            selectedProvider: "openverse",
            dentalfyUrl: "https://res.cloudinary.com/dentalfy/image/upload/v1/a.png",
            dentalfyMediaId: "m-1",
            license: { code: "CC0" },
          },
        }),
        jobId
      )
      .run();

    const jobRes = await handleWorkerRequest(
      new Request(`https://bot.example.com/api/v1/jobs/${jobId}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    const jobJson = (await jobRes.json()) as any;
    assert.equal(jobJson.job.imageWorkflow.status, "uploaded");
    assert.equal(jobJson.job.imageWorkflow.dentalfyMediaId, "m-1");

    const allLogsRes = await db.prepare("SELECT description, details_json FROM activity_logs").all<any>();
    const serializedLogs = JSON.stringify(allLogsRes.results || []);
    assert.ok(!serializedLogs.includes("super_secret_unsplash_key_987654"));
    assert.ok(!serializedLogs.includes("author-session-token-secret-abc"));
    assert.ok(!serializedLogs.includes("author-cookie-secret-xyz"));
    assert.ok(!serializedLogs.includes("super-secret-author-password"));
  });

  it("21. Recovers via fallbackUrl, broad clinical fallback, HTTP 413 skip, Vercel Blob CDN acceptance, and noise filtering", async () => {
    // A. Noise filter blocks veterinary, toy, museum, military, and short nonsense titles
    for (const badTitle of [
      "Canine periodontal disease in dog",
      "Wind up chattering teeth toy",
      "Dental Drill Cochlear Implant museumsvictoria",
      "US Navy Dental Technician Petty Officer",
      "!",
    ]) {
      const sc = scoreImageCandidate(
        {
          provider: "wikimedia",
          id: "noise",
          title: badTitle,
          directUrl: "https://upload.wikimedia.org/wikipedia/commons/a/a1/dental.jpg",
          width: 1280,
          height: 853,
          licenseCode: "CC BY 4.0",
          queryUsed: "dental implant",
        },
        {
          queries: ["dental implant", "periodontitis"],
          preferredMinWidth: 1200,
          preferredMinHeight: 630,
          hardMinWidth: 800,
          hardMinHeight: 420,
        }
      );
      assert.equal(sc.accepted, false, `Expected rejection for noisy title: ${badTitle}`);
    }

    // B. validateUploadedDentalfyMediaUrl accepts Vercel Blob / R2 and rejects Flickr
    assert.equal(
      validateUploadedDentalfyMediaUrl(
        "https://abc123.public.blob.vercel-storage.com/dental-cover.jpg",
        "https://dentalfy.ir"
      ).ok,
      true
    );
    assert.equal(
      validateUploadedDentalfyMediaUrl("https://cdn.r2.dev/dental-cover.jpg", "https://dentalfy.ir").ok,
      true
    );
    assert.equal(
      validateUploadedDentalfyMediaUrl("https://live.staticflickr.com/123/a_b.jpg", "https://dentalfy.ir").ok,
      false
    );

    // C. acquireAndUploadFeaturedImage recovers when primary URL returns 403 -> fallbackUrl, and skips 413 -> second candidate
    const { env } = await setupEnv();
    const pngBytes = makeValidPngBytes(1280, 720);
    let firstCandidateUploadTries = 0;

    const mockExternalFetch = async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        const qParam = new URL(u).searchParams.get("gsrsearch") || "";
        // Narrow query returns nothing; broad fallback ("dental clinic" / "dentist" / "dentistry") returns 2 candidates
        if (!qParam.includes("dental clinic") && !qParam.includes("dentist")) {
          return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                "1": {
                  pageid: 101,
                  title: "File:Dental_clinic_room.jpg",
                  imageinfo: [
                    {
                      url: "https://upload.wikimedia.org/wikipedia/commons/1/11/Dental_clinic_room.jpg",
                      thumburl: "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/11/Dental_clinic_room.jpg/1280px-Dental_clinic_room.jpg",
                      width: 2400,
                      height: 1600,
                      thumbwidth: 1280,
                      thumbheight: 853,
                      size: 1_500_000,
                      mime: "image/jpeg",
                      extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" } },
                    },
                  ],
                },
                "2": {
                  pageid: 102,
                  title: "File:Dentist_treatment_chair.jpg",
                  imageinfo: [
                    {
                      url: "https://upload.wikimedia.org/wikipedia/commons/2/22/Dentist_treatment_chair.jpg",
                      width: 1280,
                      height: 720,
                      size: 300_000,
                      mime: "image/jpeg",
                      extmetadata: { LicenseShortName: { value: "CC0" } },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      // First candidate thumb returns 403, fallback original returns 200 valid PNG, then Dentalfy rejects it with 413
      if (u.includes("1280px-Dental_clinic_room.jpg")) {
        return new Response("Forbidden", { status: 403 });
      }
      if (u.includes("Dental_clinic_room.jpg") || u.includes("Dentist_treatment_chair.jpg")) {
        return new Response(toBody(pngBytes), { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("Not Found", { status: 404 });
    };

    env.LOCAL_DENTALFY_FETCH = async (path, init) => {
      if (path === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (path === "/api/media/upload") {
        const body = JSON.parse(String(init?.body || "{}"));
        if (String(body.fileName || "").includes("chair") || firstCandidateUploadTries >= 1) {
          return new Response(
            JSON.stringify({
              success: true,
              _id: "media-vercel-blob-2",
              url: "https://xyz.public.blob.vercel-storage.com/dentist-chair.png",
            }),
            { status: 201 }
          );
        }
        firstCandidateUploadTries++;
        return new Response(JSON.stringify({ error: "Payload Too Large" }), { status: 413 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const res = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-resilience-21",
      title: "راهنمای بالینی تخصصی برای تشخیص پوسیدگی نهان",
      externalFetchFn: mockExternalFetch as typeof fetch,
    });

    assert.equal(res.status, "uploaded");
    assert.equal(firstCandidateUploadTries, 1, "HTTP 413 must stop retrying the same candidate immediately");
    assert.equal(res.dentalfyMediaId, "media-vercel-blob-2");
    assert.equal(res.dentalfyUrl, "https://xyz.public.blob.vercel-storage.com/dentist-chair.png");
  });

  it("22 & 23. Enforces hard subrequest ceiling (<=12 external fetches), checks /api/media/list for duplicates, and short-circuits search after Q1 when >=3 candidates pass", async () => {
    // A. Worst-case failing downloads must never exceed 12 external fetches and checks /api/media/list once for duplicate protection
    const { env } = await setupEnv();
    let mediaListCalls = 0;
    let externalFetchCount = 0;

    const failingExternalFetch = async (input: RequestInfo | URL) => {
      externalFetchCount++;
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: Array.from({ length: 10 }, (_, i) => ({
              id: `ov-fail-${i}`,
              title: `Endodontic root canal dental tooth treatment image ${i}`,
              url: `https://cdn.example.org/fail-${i}.jpg`,
              width: 1280,
              height: 720,
              license: "cc0",
            })),
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      return new Response("Forbidden", { status: 403 });
    };

    env.LOCAL_DENTALFY_FETCH = async (path) => {
      if (path === "/api/media/list") {
        mediaListCalls++;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const failRes = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-subreq-cap-22",
      title: "درمان ریشه و اوبتوراسیون کانال دندان",
      externalFetchFn: failingExternalFetch as typeof fetch,
    });

    assert.equal(mediaListCalls, 1, "acquireAndUploadFeaturedImage should check /api/media/list once to prevent duplicates");
    assert.equal(failRes.status, "failed");
    assert.ok(
      externalFetchCount <= 12,
      `Expected <= 12 external fetches even under total failure, got ${externalFetchCount}`
    );

    // B. Happy-path Q1 with >=3 scored candidates short-circuits before Q2 (2 search + 1 download = 3 external fetches)
    const { env: envFast } = await setupEnv();
    const validPng = makeValidPngBytes(1280, 720, 55);
    let fastFetchCount = 0;
    let wikimediaQueryCalls = 0;

    const fastExternalFetch = async (input: RequestInfo | URL) => {
      fastFetchCount++;
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              { id: "ov-1", title: "Dental implant root surgery room 1", url: "https://cdn.example.org/ok-1.png", width: 1280, height: 720, license: "cc0" },
              { id: "ov-2", title: "Dental implant root surgery room 2", url: "https://cdn.example.org/ok-2.png", width: 1280, height: 720, license: "cc0" },
              { id: "ov-3", title: "Dental implant root surgery room 3", url: "https://cdn.example.org/ok-3.png", width: 1280, height: 720, license: "cc0" },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        wikimediaQueryCalls++;
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (u.startsWith("https://cdn.example.org/ok-")) {
        return new Response(toBody(validPng), { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("Not found", { status: 404 });
    };

    envFast.LOCAL_DENTALFY_FETCH = async (path) => {
      if (path === "/api/media/upload") {
        return new Response(
          JSON.stringify({
            success: true,
            _id: "media-fast-1",
            url: "https://xyz.public.blob.vercel-storage.com/fast-1.png",
          }),
          { status: 201 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const fastRes = await acquireAndUploadFeaturedImage({
      env: envFast,
      jobId: "job-subreq-fast-23",
      title: "کاشت ایمپلنت دندانی و استئواینتگریشن",
      externalFetchFn: fastExternalFetch as typeof fetch,
    });

    assert.equal(fastRes.status, "uploaded");
    assert.equal(wikimediaQueryCalls, 1, "Should stop after Q1 when >=3 scored candidates already exist");
    assert.equal(fastFetchCount, 3, "Expected 2 Q1 searches + 1 image download = 3 external fetches total");
  });

  it("24. Blocks duplicate images BEFORE download (canonical Wikimedia/resized URLs) and BEFORE upload (Dentalfy Media Library [sha8] & retry guard)", async () => {
    // A. Pre-upload block via Dentalfy Media Library [sha8] + pre-download block via Wikimedia thumb vs original canonical key
    const { env, db } = await setupEnv();
    const dupPng = makeValidPngBytes(1280, 720, 77);
    const uniquePng = makeValidPngBytes(1280, 720, 88);
    const dupSha = await sha256Hex(dupPng);
    const dupSha8 = dupSha.slice(0, 8);
    const uniqueSha = await sha256Hex(uniquePng);

    // Seed D1 image_usage_history with a Wikimedia thumbnail URL from an earlier job
    const usedWikiThumb =
      "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Dental_implant_clinical.jpg/1280px-Dental_implant_clinical.jpg";
    await db
      .prepare(
        `INSERT INTO bot_kv_settings (key, value_json, updated_at)
         VALUES ('image_usage_history', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
      )
      .bind(
        JSON.stringify([
          {
            hashSha256: "deadbeef".repeat(8),
            sourceUrl: usedWikiThumb,
            canonicalKeys: extractCanonicalImageKeys(usedWikiThumb),
            sourceId: "wm-old",
            sourceProvider: "wikimedia",
            dentalfyMediaId: "media-wm-old",
            dentalfyUrl: "https://xyz.public.blob.vercel-storage.com/old-wiki.jpg",
            title: "dentalfy-old-wiki-deadbeef.jpg",
            jobId: "job-previous-wiki",
            usedAt: new Date().toISOString(),
          },
        ])
      )
      .run();

    const downloadedUrls: string[] = [];
    const uploadedTitles: string[] = [];
    const uploadedFiles: string[] = [];

    const mockExternalFetch = async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              // Candidate 1: Full-res Wikimedia URL of the SAME file already used as thumburl -> must be skipped BEFORE download!
              {
                id: "ov-wiki-orig",
                title: "Dental implant clinical surgery fixture",
                url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Dental_implant_clinical.jpg",
                width: 1600,
                height: 900,
                license: "cc0",
              },
              // Candidate 2: Highest-ranked URL with NEW URL, but binary hash sha8 already sits in Dentalfy Media Library -> must be downloaded, hashed, and blocked BEFORE POST /api/media/upload!
              {
                id: "ov-dup-bytes",
                title: "Dental implant oral surgery bone graft",
                url: "https://cdn.example.org/new-mirror-same-bytes.png",
                width: 1280,
                height: 720,
                license: "cc0",
              },
              // Candidate 3: Truly new distinct image -> ranked next and must upload!
              {
                id: "ov-unique",
                title: "Dental implant fixture",
                url: "https://cdn.example.org/brand-new-unique.png",
                width: 1280,
                height: 720,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (u.startsWith("https://cdn.example.org/") || u.startsWith("https://upload.wikimedia.org/")) {
        downloadedUrls.push(u);
        if (u.includes("new-mirror-same-bytes")) {
          return new Response(toBody(dupPng), { status: 200, headers: { "Content-Type": "image/png" } });
        }
        return new Response(toBody(uniquePng), { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("Not found", { status: 404 });
    };

    env.LOCAL_DENTALFY_FETCH = async (path, init) => {
      if (path === "/api/media/list") {
        return new Response(
          JSON.stringify([
            {
              _id: "media-existing-server-dup",
              title: `مقاله قبلی ایمپلنت [${dupSha8}]`,
              url: "https://xyz.public.blob.vercel-storage.com/dentalfy-implant-old-99999999.png",
            },
          ]),
          { status: 200 }
        );
      }
      if (path === "/api/media/upload") {
        const body = JSON.parse(String(init?.body || "{}"));
        uploadedTitles.push(String(body.title || ""));
        uploadedFiles.push(String(body.fileName || ""));
        return new Response(
          JSON.stringify({
            success: true,
            _id: "media-unique-24",
            url: "https://xyz.public.blob.vercel-storage.com/brand-new-unique.png",
          }),
          { status: 201 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-dedupe-24a",
      title: "کاشت ایمپلنت دندانی و بازسازی استخوان فک",
      externalFetchFn: mockExternalFetch as typeof fetch,
    });

    assert.equal(res.status, "uploaded");
    assert.equal(res.sha256, uniqueSha);
    assert.equal(res.dentalfyMediaId, "media-unique-24");
    assert.ok(
      !downloadedUrls.some((u) => u.includes("Dental_implant_clinical.jpg")),
      "Canonical Wikimedia original URL matching historical thumburl must be blocked BEFORE download"
    );
    assert.ok(
      downloadedUrls.some((u) => u.includes("new-mirror-same-bytes.png")),
      "Duplicate binary candidate should be evaluated first so pre-upload [sha8] block runs"
    );
    assert.equal(uploadedFiles.length, 1, "Duplicate binary from Media Library must NEVER be sent to POST /api/media/upload");
    assert.ok(!uploadedTitles[0].includes(`[${dupSha8}]`));

    const blockedLogs = await db
      .prepare("SELECT action, details_json FROM activity_logs WHERE job_id = ? AND action = 'image_duplicate_blocked_before_upload'")
      .bind("job-dedupe-24a")
      .all<{ action: string; details_json: string }>();
    assert.equal((blockedLogs.results || []).length, 1, "Should log image_duplicate_blocked_before_upload");

    // B. Retry duplicate guard: if attempt #1 fails transiently AFTER Dentalfy already persisted [sha8], attempt #2 reuses without re-uploading
    const { env: envRetry } = await setupEnv();
    const retryPng = makeValidPngBytes(1280, 720, 99);
    const retrySha8 = (await sha256Hex(retryPng)).slice(0, 8);
    let mediaListReads = 0;
    let uploadPosts = 0;

    const retryExternalFetch = async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              { id: "ov-r1", title: "Dental root canal 1", url: "https://cdn.example.org/r-1.png", width: 1280, height: 720, license: "cc0" },
              { id: "ov-r2", title: "Dental root canal 2", url: "https://cdn.example.org/r-2.png", width: 1280, height: 720, license: "cc0" },
              { id: "ov-r3", title: "Dental root canal 3", url: "https://cdn.example.org/r-3.png", width: 1280, height: 720, license: "cc0" },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      return new Response(toBody(retryPng), { status: 200, headers: { "Content-Type": "image/png" } });
    };

    envRetry.LOCAL_DENTALFY_FETCH = async (path) => {
      if (path === "/api/media/list") {
        mediaListReads++;
        // First read (initial) is empty; second read (before retry #2) reflects the persisted upload from attempt #1
        if (mediaListReads >= 2) {
          return new Response(
            JSON.stringify([
              {
                _id: "media-persisted-after-timeout",
                title: `درمان ریشه [${retrySha8}]`,
                url: "https://xyz.public.blob.vercel-storage.com/persisted-r1.png",
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path === "/api/media/upload") {
        uploadPosts++;
        return new Response(JSON.stringify({ error: "Gateway Timeout" }), { status: 502 });
      }
      return new Response("Not found", { status: 404 });
    };

    const retryRes = await acquireAndUploadFeaturedImage({
      env: envRetry,
      jobId: "job-retry-guard-24b",
      title: "درمان ریشه دندان و پاکسازی کانال",
      externalFetchFn: retryExternalFetch as typeof fetch,
    });

    assert.equal(retryRes.status, "uploaded");
    assert.equal(uploadPosts, 1, "Should NOT POST /api/media/upload a second time once [sha8] appears in Media Library");
    assert.equal(retryRes.dentalfyMediaId, "media-persisted-after-timeout");
    assert.equal(retryRes.dentalfyUrl, "https://xyz.public.blob.vercel-storage.com/persisted-r1.png");
  });

  it("25. Sanitizes upload title/fileName for Cloudinary, rejects truncated JPEG/PNG binaries pre-upload, and fails over cleanly across candidates on Cloudinary rejection", async () => {
    const { env } = await setupEnv();

    // A. Truncated 5000-byte JPEG without EOI (0xFF 0xD9) is rejected locally
    const truncatedJpeg = new Uint8Array(5000);
    truncatedJpeg.set(makeValidJpegBytes(1280, 720, 41), 0);
    const truncInspect = await inspectImageBinary(truncatedJpeg, { hardMinWidth: 800, hardMinHeight: 420 });
    assert.equal(truncInspect.ok, false);
    if (!truncInspect.ok) {
      assert.ok(truncInspect.error.includes("EOI"));
    }

    // Complete 5000-byte JPEG ending with EOI passes cleanly
    const validCompleteJpeg = new Uint8Array(5000);
    validCompleteJpeg.set(truncatedJpeg, 0);
    validCompleteJpeg[4998] = 0xff;
    validCompleteJpeg[4999] = 0xd9;
    const validInspect = await inspectImageBinary(validCompleteJpeg, { hardMinWidth: 800, hardMinHeight: 420 });
    assert.equal(validInspect.ok, true);

    // B. Sanitization & failover: Candidate 1 returns WebP rejected by Cloudinary -> fails over immediately to Candidate 2 JPEG with clean sanitized title
    const webpBytes = makeValidWebpVp8xBytes(1400, 800);
    const seenPayloads: Array<{ title: string; fileName: string; isWebp: boolean }> = [];
    let uploadCalls = 0;

    const extFetch = async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-webp",
                title: "Dental root canal treatment xray clinical microscope",
                url: "https://cdn.example.org/cand-1.webp",
                width: 1400,
                height: 800,
                license: "cc0",
              },
              {
                id: "ov-jpg",
                title: "Dental root canal clinic radiograph",
                url: "https://cdn.example.org/cand-2.jpg",
                width: 1280,
                height: 720,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      if (u.includes("cand-1.webp")) {
        return new Response(toBody(webpBytes), { status: 200, headers: { "Content-Type": "image/webp" } });
      }
      return new Response(toBody(validCompleteJpeg), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    };

    env.LOCAL_DENTALFY_FETCH = async (path, init) => {
      if (path === "/api/media/list") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path === "/api/media/upload") {
        uploadCalls++;
        const body = JSON.parse(String(init?.body || "{}"));
        const isWebp = String(body.file || "").startsWith("data:image/webp;");
        seenPayloads.push({
          title: String(body.title || ""),
          fileName: String(body.fileName || ""),
          isWebp,
        });
        if (isWebp) {
          return new Response(
            JSON.stringify({ error: "آپلود فایل در سرویس ابری Cloudinary ناموفق بود. لطفاً چند لحظه دیگر دوباره تلاش کنید." }),
            { status: 500 }
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            _id: "media-cloudinary-ok-25",
            url: "https://res.cloudinary.com/dentalfy/image/upload/v1/cand-2.jpg",
          }),
          { status: 201 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-cloudinary-25",
      title: "نقش ماتریکس در ترمیم دندان‌های خلفی: راهنمای گام به گام [تست=۱]",
      externalFetchFn: extFetch as typeof fetch,
    });

    assert.equal(res.status, "uploaded");
    assert.equal(res.dentalfyMediaId, "media-cloudinary-ok-25");
    assert.ok(res.dentalfyUrl.includes("res.cloudinary.com"));
    assert.equal(uploadCalls, 2, "WebP Cloudinary rejection should immediately fail over to Candidate 2 JPEG without retrying WebP");
    for (const p of seenPayloads) {
      assert.ok(!/[\[\]|=:]/.test(p.title), `Upload title must be sanitized for Cloudinary, got: ${p.title}`);
      assert.ok(/^[a-zA-Z0-9._-]+$/.test(p.fileName), `fileName must be pure ASCII, got: ${p.fileName}`);
    }
  });

  it("26. Falls back to multipart/form-data on Cloudinary JSON rejection and logs non-fatal failures as WARNING instead of ERROR", async () => {
    // A. Multipart FormData fallback succeeds when JSON /api/media/upload rejects with Cloudinary error
    const { db, env } = await setupEnv();
    const imgBytes = makeValidJpegBytes(1280, 720, 55);
    const seenModes: string[] = [];

    const extFetch = async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-mp-1",
                title: "Dental crown preparation clinical step",
                url: "https://cdn.example.org/mp-crown.jpg",
                width: 1280,
                height: 720,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      return new Response(toBody(imgBytes), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    };

    env.LOCAL_DENTALFY_FETCH = async (path, init) => {
      if (path === "/api/media/list") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path === "/api/media/upload") {
        if (init?.body instanceof FormData) {
          seenModes.push("multipart");
          const fileEntry = init.body.get("file");
          const titleEntry = String(init.body.get("title") || "");
          assert.ok(fileEntry instanceof Blob, "Expected multipart file field");
          assert.ok(/^[\x20-\x7E]+$/.test(titleEntry), `Expected pure ASCII multipart title, got: ${titleEntry}`);
          return new Response(
            JSON.stringify({
              success: true,
              _id: "media-mp-26",
              url: "https://res.cloudinary.com/dentalfy/image/upload/v1/mp-crown.jpg",
            }),
            { status: 201 }
          );
        }
        seenModes.push("json");
        return new Response(
          JSON.stringify({ error: "آپلود فایل در سرویس ابری Cloudinary ناموفق بود. لطفاً چند لحظه دیگر دوباره تلاش کنید." }),
          { status: 500 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const mpRes = await acquireAndUploadFeaturedImage({
      env,
      jobId: "job-mp-26a",
      title: "تراش دندان برای روکش سرامیکی و اصول قالب‌گیری",
      externalFetchFn: extFetch as typeof fetch,
    });
    assert.equal(mpRes.status, "uploaded");
    assert.equal(mpRes.dentalfyMediaId, "media-mp-26");
    assert.deepEqual(seenModes, ["json", "multipart"]);

    // B. When continue_without_image fails, activity_logs records WARNING (not ERROR)
    const { db: dbWarn, env: envWarn } = await setupEnv();
    await saveImageWorkflowSettings(envWarn, { enabled: true, failurePolicy: "continue_without_image" });
    envWarn.LOCAL_DENTALFY_FETCH = async (path) => {
      if (path === "/api/media/list") return new Response(JSON.stringify([]), { status: 200 });
      if (path === "/api/media/upload") {
        return new Response(JSON.stringify({ error: "Cloudinary down" }), { status: 500 });
      }
      return new Response("Not found", { status: 404 });
    };
    const failRes = await acquireAndUploadFeaturedImage({
      env: envWarn,
      jobId: "job-warn-26b",
      title: "ترمیم کامپوزیت دندان",
      externalFetchFn: extFetch as typeof fetch,
    });
    assert.equal(failRes.status, "failed");
    const logRow = await dbWarn
      .prepare("SELECT severity, status FROM activity_logs WHERE job_id = ? AND action = 'image_workflow_failed'")
      .bind("job-warn-26b")
      .first<{ severity: string; status: string }>();
    assert.equal(logRow?.severity, "WARNING");
    assert.equal(logRow?.status, "warning");
  });

  it("27. POST /api/v1/jobs/:id/retry-image uploads and attaches featured image to already-published posts and queued jobs without duplicating uploads", async () => {
    const { db, env } = await setupEnv();
    env.BOT_ADMIN_USERNAME = "admin";
    env.BOT_ADMIN_PASSWORD = "AdminPassword!2026";
    await syncEnvBootstrapAdmin(env);
    const adminUser = await db.prepare("SELECT id FROM bot_users WHERE username = 'admin'").first<any>();
    const session = await createBotSession(db, adminUser.id, "test-agent", 24);
    const sessionToken = session.sessionToken;

    const imgBytes = makeValidJpegBytes(1280, 720, 77);
    const extFetch = async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-retry-27",
                title: "Endodontic microscope clinical treatment",
                url: "https://cdn.example.org/endo-retry-27.jpg",
                width: 1280,
                height: 720,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      return new Response(toBody(imgBytes), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    };

    // Case A: Already completed & published post with missing coverImage
    const publishedJobId = await createArticleJob(db, { triggerType: "manual", enableImages: true });
    await seedStages1To10(db, publishedJobId);
    const publishedPayload = {
      title: "پروتکل‌های شستشوی کانال ریشه در درمان اندودنتیکس مولرها",
      slug: "root-canal-irrigation-protocols",
      summary: "بررسی علمی روش‌های شستشوی کانال ریشه.",
      coverImage: "",
      blocks: [{ id: "p-1", type: "text", value: validPersianBody(2) }],
      tags: ["درمان ریشه"],
    };
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'completed',
             current_stage = 'completed',
             dentalfy_post_id = 'post-pub-27',
             remote_post_status = 'published',
             article_payload_json = ?
         WHERE id = ?`
      )
      .bind(JSON.stringify(publishedPayload), publishedJobId)
      .run();
    await db
      .prepare(
        `UPDATE job_steps
         SET status = 'completed',
             output_json = ?
         WHERE job_id = ? AND step_name = 'dentalfy_submission'`
      )
      .bind(
        JSON.stringify({
          postId: "post-pub-27",
          remoteStatus: "published",
          imageWorkflow: {
            status: "failed",
            enabled: true,
            error: "آپلود فایل در سرویس ابری Cloudinary ناموفق بود.",
          },
        }),
        publishedJobId
      )
      .run();

    let uploadCount = 0;
    let patchCalls = 0;
    let shouldFailRemotePatch = true;
    const patchedBodies: any[] = [];

    env.LOCAL_DENTALFY_FETCH = async (path, init) => {
      if (path === "/api/media/list") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path === "/api/media/upload") {
        uploadCount++;
        return new Response(
          JSON.stringify({
            success: true,
            _id: "media-retry-27",
            url: "https://res.cloudinary.com/dentalfy/image/upload/v1/endo-retry-27.jpg",
          }),
          { status: 201 }
        );
      }
      if (path === "/api/posts/post-pub-27" && init?.method === "PATCH") {
        patchCalls++;
        patchedBodies.push(JSON.parse(String(init.body || "{}")));
        if (shouldFailRemotePatch) {
          return new Response(JSON.stringify({ error: "Temporary post update failure" }), { status: 500 });
        }
        return new Response(
          JSON.stringify({
            _id: "post-pub-27",
            status: "published",
            coverImage: "https://res.cloudinary.com/dentalfy/image/upload/v1/endo-retry-27.jpg",
          }),
          { status: 200 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    // 1) First call: image uploads cleanly, remote post PATCH fails -> error returned, coverImage NOT falsely marked on article_payload_json
    const failRetryRes = await handleWorkerRequest(
      new Request(`https://bot.example.com/api/v1/jobs/${publishedJobId}/retry-image`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({}),
      }),
      env,
      { externalImageFetch: extFetch as typeof fetch }
    );
    assert.ok(failRetryRes.status === 500 || failRetryRes.status === 502);
    const failRetryJson = (await failRetryRes.json()) as any;
    assert.equal(failRetryJson.success, false);
    assert.equal(failRetryJson.remotePostUpdated, false);
    assert.equal(uploadCount, 1);

    const afterFailJob = await db
      .prepare("SELECT article_payload_json FROM article_jobs WHERE id = ?")
      .bind(publishedJobId)
      .first<{ article_payload_json: string }>();
    assert.equal(JSON.parse(afterFailJob!.article_payload_json).coverImage, "");

    // 2) Second call: remote post PATCH succeeds -> reuses uploaded media without re-uploading duplicate
    shouldFailRemotePatch = false;
    const okRetryRes = await handleWorkerRequest(
      new Request(`https://bot.example.com/api/v1/jobs/${publishedJobId}/retry-image`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({}),
      }),
      env,
      { externalImageFetch: extFetch as typeof fetch }
    );
    assert.equal(okRetryRes.status, 200);
    const okRetryJson = (await okRetryRes.json()) as any;
    assert.equal(okRetryJson.success, true);
    assert.equal(okRetryJson.remotePostUpdated, true);
    assert.equal(okRetryJson.imageWorkflow.status, "reused_existing");
    assert.equal(
      okRetryJson.coverImage,
      "https://res.cloudinary.com/dentalfy/image/upload/v1/endo-retry-27.jpg"
    );
    assert.equal(uploadCount, 1, "Must reuse already uploaded same-job image without duplicate upload");
    assert.ok(patchCalls >= 2);
    const lastPatch = patchedBodies[patchedBodies.length - 1];
    assert.equal(
      lastPatch.coverImage,
      "https://res.cloudinary.com/dentalfy/image/upload/v1/endo-retry-27.jpg"
    );
    assert.ok(lastPatch.status === undefined || lastPatch.status === "published", "Must never downgrade published status");

    // Verify GET /api/v1/articles and GET /api/v1/jobs expose coverImage & imageStatus cleanly
    const articlesRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/articles", {
        method: "GET",
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    assert.equal(articlesRes.status, 200);
    const articlesJson = (await articlesRes.json()) as any;
    const matchedArticle = (articlesJson.articles || []).find((a: any) => a.id === publishedJobId);
    assert.ok(matchedArticle);
    assert.equal(
      matchedArticle.coverImage,
      "https://res.cloudinary.com/dentalfy/image/upload/v1/endo-retry-27.jpg"
    );
    assert.equal(matchedArticle.imageStatus, "uploaded");
    assert.equal(matchedArticle.imageWorkflow?.status, "reused_existing");

    const jobsListRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/jobs", {
        method: "GET",
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    assert.equal(jobsListRes.status, 200);
    const jobsListJson = (await jobsListRes.json()) as any;
    const matchedJob = (jobsListJson.jobs || []).find((j: any) => j.id === publishedJobId);
    assert.ok(matchedJob);
    assert.equal(
      matchedJob.coverImage,
      "https://res.cloudinary.com/dentalfy/image/upload/v1/endo-retry-27.jpg"
    );
    assert.equal(matchedJob.imageStatus, "uploaded");
    assert.equal(matchedJob.imageWorkflow?.status, "reused_existing");

    // Case B: Failed job without dentalfy_post_id gets coverImage populated locally for subsequent submission
    const failedJobId = await createArticleJob(db, { triggerType: "manual", enableImages: true });
    await seedStages1To10(db, failedJobId);
    await db
      .prepare(
        `UPDATE article_jobs
         SET status = 'failed',
             current_stage = 'dentalfy_submission',
             article_payload_json = ?
         WHERE id = ?`
      )
      .bind(JSON.stringify({ ...publishedPayload, coverImage: "" }), failedJobId)
      .run();

    const imgBytesB = makeValidJpegBytes(1280, 720, 99);
    const extFetchB = async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://api.openverse.org")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "ov-retry-27b",
                title: "Endodontic clinical ultrasonic irrigation",
                url: "https://cdn.example.org/endo-retry-27b.jpg",
                width: 1280,
                height: 720,
                license: "cc0",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://commons.wikimedia.org")) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
      }
      return new Response(toBody(imgBytesB), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    };

    const failedJobRetryRes = await handleWorkerRequest(
      new Request(`https://bot.example.com/api/v1/jobs/${failedJobId}/retry-image`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({}),
      }),
      env,
      { externalImageFetch: extFetchB as typeof fetch }
    );
    assert.equal(failedJobRetryRes.status, 200);
    const failedJobRetryJson = (await failedJobRetryRes.json()) as any;
    assert.equal(failedJobRetryJson.success, true);
    assert.equal(failedJobRetryJson.remotePostUpdated, false);
    assert.equal(
      failedJobRetryJson.coverImage,
      "https://res.cloudinary.com/dentalfy/image/upload/v1/endo-retry-27.jpg"
    );
  });
});


