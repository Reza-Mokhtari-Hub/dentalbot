import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { WorkerEnv } from "../src/types.ts";

const MIGRATION_SQL = fs.readFileSync(
  new URL("../migrations/0001_init.sql", import.meta.url),
  "utf8"
);
const MASTER_KEY = "test-master-encryption-key-32-bytes!!";

describe("Durable 11-Step Article Pipeline & Dentalfy Integration", () => {
  it("runs complete pipeline, resumes from failed step without re-running research, and submits as pending", async () => {
    const db = await createLocalNodeD1Database(":memory:", MIGRATION_SQL);
    await ensureAutomationSeedData(db);

    const enc = await encryptSecret("fake-gemini-key", MASTER_KEY);
    await db
      .prepare(
        `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
         VALUES ('p1', 'google-gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
      )
      .bind(enc.ciphertext, enc.iv)
      .run();

    await db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled)
         VALUES ('m1', 'p1', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen', 1, 1)`
      )
      .run();

    const taskTypes = [
      "topic_planning",
      "research_synthesis",
      "article_outlining",
      "article_writing",
      "article_editing",
      "medical_evidence_review",
    ];
    for (const t of taskTypes) {
      await db
        .prepare(
          `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
           VALUES (?, ?, 'p1', 'gemini-4-hydrogen', 1, 1)`
        )
        .bind(`rt-${t}`, t)
        .run();
    }

    const submittedPayloads: any[] = [];
    const persistedByKey = new Map<string, any>();
    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: MASTER_KEY,
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_test_token_123",
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/automation/categories") {
          return new Response(
            JSON.stringify({
              categories: [{ _id: "cat-1", name: "اندودنتیکس (درمان ریشه)", slug: "endodontics", parent: null }],
            }),
            { status: 200 }
          );
        }
        if (reqPath === "/api/automation/content-index") {
          return new Response(JSON.stringify({ articles: [] }), { status: 200 });
        }
        if (reqPath === "/api/automation/media") {
          return new Response(JSON.stringify({ assets: [] }), { status: 200 });
        }
        if (reqPath.startsWith("/api/automation/posts/status")) {
          const qs = reqPath.split("?")[1] || "";
          const key = new URLSearchParams(qs).get("idempotencyKey") || "";
          const hit = key ? persistedByKey.get(key) : null;
          return new Response(JSON.stringify(hit ? { exists: true, post: hit } : { exists: false }), { status: 200 });
        }
        if (reqPath === "/api/automation/posts" && init?.method === "POST") {
          const payload = JSON.parse(String(init.body || "{}"));
          submittedPayloads.push(payload);
          const post = { _id: "post-dfy-99", slug: payload.slug, status: payload.status, title: payload.title };
          if (payload.idempotencyKey) persistedByKey.set(String(payload.idempotencyKey), post);
          return new Response(
            JSON.stringify({
              success: true,
              post,
            }),
            { status: 201 }
          );
        }
        return new Response("Not found", { status: 404 });
      },
    };

    let researchCallCount = 0;
    let shouldFailDraftOnce = true;

    const mockAdapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: true, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 10, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_modelId, req) => {
        if (req.systemPrompt.includes("article_writing")) {
          if (shouldFailDraftOnce) {
            shouldFailDraftOnce = false;
            const { ProviderApiError } = await import("../src/providers/adapters.ts");
            throw new ProviderApiError(classifyHttpError(404, "Model temporarily unavailable"));
          }
          const persianParagraph =
            "شستشوی فعال کانال ریشه با استفاده از امواج اولتراسونیک غیرفعال (Passive Ultrasonic Irrigation) یکی از روش‌های کمکی مبتنی بر شواهد برای ارتقای ضدعفونی سیستم کانال ریشه در دندانپزشکی نوین است. " +
            "در این روش انرژی آکوستیک سبب ایجاد جریان آکوستیک و میکروکاویتاسیون در محلول هیپوکلریت سدیم و اتیلن‌دی‌آمین تترااستیک اسید می‌شود و نفوذ محلول به ایستموس‌ها، کانال‌های جانبی و توبول‌های عاجی را افزایش می‌دهد [1]. " +
            "بر اساس شواهد مطالعات مروری نظام‌مند و کارآزمایی‌های بالینی، رعایت فاصله دو تا سه میلی‌متری از طول کارکرد واقعی و پرهیز از فشار مستقیم به دیواره عاجی، خطر اکستروژن محلول به بافت پری‌اپیکال و ایجاد پله را به‌طور قابل توجهی کاهش می‌دهد [1]. " +
            "در بیماران با کانال‌های منحنی یا دیواره نازک ریشه، انتخاب فایل نرم غیربرنده با توان متوسط دستگاه و فعال‌سازی در چرخه‌های کوتاه بیست ثانیه‌ای توصیه می‌شود و همواره باید بر اساس قضاوت بالینی دندانپزشک اجرا گردد.";
          const md = [
            "## اهداف یادگیری و مقدمه بالینی",
            "",
            persianParagraph,
            "",
            "## مبانی علمی و شواهد پژوهشی",
            "",
            persianParagraph,
            "",
            "## چک‌لیست اجرای ایمن پروتکل",
            "",
            "- تایید طول کارکرد با اپکس‌لوکیتور",
            "- تنظیم استاپ ۲ میلی‌متر کوتاه‌تر از اپکس",
            "- اجتناب از تماس فایل اولتراسونیک با دیواره عاجی",
            "",
            persianParagraph,
          ].join("\n");
          return {
            text: md,
            promptTokens: 100,
            completionTokens: 200,
            totalTokens: 300,
            latencyMs: 25,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        return {
          text: "ok",
          promptTokens: 10,
          completionTokens: 10,
          totalTokens: 20,
          latencyMs: 10,
          estimatedCostUsd: 0,
          isCostEstimated: true,
        };
      },
      generateStructuredOutput: async (_modelId, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("topic_planning")) {
          data = {
            title: "پروتکل شستشوی فعال کانال ریشه با اولتراسونیک در درمان اندودنتیکس",
            englishQuery: "passive ultrasonic irrigation endodontics root canal disinfection",
            subcategory: "شستشو و ضدعفونی کانال",
            angle: "مقایسه شواهد کارآزمایی‌ها درباره PUI در حذف اسمیر لیر",
            educationalObjective: "آشنایی با پروتکل علمی شستشوی اولتراسونیک",
            searchIntent: "پروتکل شستشوی کانال ریشه اولتراسونیک",
            keywords: ["اندودنتیکس", "شستشوی کانال", "اولتراسونیک", "هیپوکلریت سدیم", "بایوفیلم"],
          };
        } else if (req.systemPrompt.includes("research_synthesis")) {
          data = {
            establishedFacts: ["هیپوکلریت سدیم حلال اصلی بافت نکروتیک است."],
            uncertainties: ["میزان برتری بالینی بلندمدت بر درد پس از درمان نیازمند مطالعات بیشتر است."],
            clinicalConsiderations: ["عدم تماس فایل اولتراسونیک با دیواره عاجی برای پیشگیری از لبه"],
            educationalGaps: ["تنظیم توان دستگاه و زمان فعال‌سازی"],
          };
        } else if (req.systemPrompt.includes("article_outlining")) {
          data = {
            title: "پروتکل شستشوی فعال کانال ریشه با اولتراسونیک در درمان اندودنتیکس",
            learningObjectives: ["درک مکانیسم کاویتاسیون"],
            sections: [{ heading: "مکانیسم علمی", subheadings: ["کاویتاسیون"], keyPoints: ["حذف بیوفیلم"] }],
            includeTableOrChecklist: true,
            keyTakeaways: ["رعایت فاصله ایمن از اپکس"],
          };
        } else if (req.systemPrompt.includes("article_writing")) {
          if (shouldFailDraftOnce) {
            shouldFailDraftOnce = false;
            const { ProviderApiError } = await import("../src/providers/adapters.ts");
            throw new ProviderApiError(classifyHttpError(404, "Model temporarily unavailable"));
          }
          const persianParagraph =
            "شستشوی فعال کانال ریشه با استفاده از امواج اولتراسونیک غیرفعال (Passive Ultrasonic Irrigation) یکی از روش‌های کمکی مبتنی بر شواهد برای ارتقای ضدعفونی سیستم کانال ریشه در دندانپزشکی نوین است. " +
            "در این روش انرژی آکوستیک سبب ایجاد جریان آکوستیک و میکروکاویتاسیون در محلول هیپوکلریت سدیم و اتیلن‌دی‌آمین تترااستیک اسید می‌شود و نفوذ محلول به ایستموس‌ها، کانال‌های جانبی و توبول‌های عاجی را افزایش می‌دهد. " +
            "بر اساس شواهد مطالعات مروری نظام‌مند و کارآزمایی‌های بالینی، رعایت فاصله دو تا سه میلی‌متری از طول کارکرد واقعی و پرهیز از فشار مستقیم به دیواره عاجی، خطر اکستروژن محلول به بافت پری‌اپیکال و ایجاد پله را به‌طور قابل توجهی کاهش می‌دهد. " +
            "در بیماران با کانال‌های منحنی یا دیواره نازک ریشه، انتخاب فایل نرم غیربرنده با توان متوسط دستگاه و فعال‌سازی در چرخه‌های کوتاه بیست ثانیه‌ای توصیه می‌شود و همواره باید بر اساس قضاوت بالینی دندانپزشک اجرا گردد. ";
          data = {
            title: "پروتکل شستشوی فعال کانال ریشه با اولتراسونیک در درمان اندودنتیکس",
            slug: "passive-ultrasonic-irrigation-endodontics",
            summary: "بررسی علمی، گام‌به‌گام و مبتنی بر شواهد شستشوی فعال کانال ریشه با اولتراسونیک و نکات ایمنی بالینی.",
            seoTitle: "شستشوی فعال کانال ریشه با اولتراسونیک (PUI) | آموزش اندودنتیکس",
            seoDescription: "راهنمای علمی و بالینی پروتکل شستشوی اولتراسونیک کانال ریشه بر اساس شواهد جدید اندودنتیکس.",
            seoKeywords: ["اندودنتیکس", "شستشوی اولتراسونیک", "درمان ریشه"],
            tags: ["اندودنتیکس", "PUI", "درمان ریشه"],
            blocks: [
              { id: "h1", type: "heading", value: { text: "اهداف یادگیری و مقدمه بالینی", level: 2 } },
              { id: "t1", type: "text", value: persianParagraph },
              { id: "h2", type: "heading", value: { text: "مبانی علمی و شواهد پژوهشی", level: 2 } },
              { id: "t2", type: "text", value: persianParagraph },
              { id: "h3", type: "heading", value: { text: "چک‌لیست اجرای ایمن پروتکل", level: 2 } },
              { id: "l1", type: "list", value: { items: ["تایید طول کارکرد", "تنظیم استاپ ۲ میلی‌متر کوتاه‌تر", "اجتناب از تماس دیواره"] } },
              { id: "t3", type: "text", value: persianParagraph },
            ],
            citedReferenceIndices: [1],
          };
        } else if (req.systemPrompt.includes("medical_evidence_review")) {
          data = {
            needsRevision: false,
            issues: [],
            unsupportedClaims: [],
            persianIssues: [],
            seoIssues: [],
            rubricScores: {
              scientificAccuracy: 92,
              practicalUsefulness: 90,
              originality: 90,
              completeness: 88,
              educationalClarity: 90,
              logicalStructure: 92,
              persianQuality: 92,
              seoQuality: 90,
            },
            summary: "Draft is accurate, well-structured, and aligned with verified citations.",
          };
        }
        return {
          data,
          raw: {
            text: JSON.stringify(data),
            promptTokens: 100,
            completionTokens: 200,
            totalTokens: 300,
            latencyMs: 25,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          },
        };
      },
    });

    const researchProviderOverride = {
      providers: {
        pubmed: async () => {
          researchCallCount++;
          return [
            {
              title: "Efficacy of passive ultrasonic irrigation on root canal disinfection: systematic review",
              authors: "Căpută PE et al.",
              journal: "Journal of Endodontics",
              year: "2019",
              doi: "10.1016/j.joen.2019.01.001",
              pmid: "30827765",
              url: "https://pubmed.ncbi.nlm.nih.gov/30827765/",
              sourceProvider: "pubmed" as const,
              studyType: "Systematic Review",
              evidenceRank: 90,
              verified: true,
            },
          ];
        },
        europePmc: async () => [],
        crossref: async () => [],
        openalex: async () => [],
      },
    };

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "اندودنتیکس (درمان ریشه)",
      requestedSubmissionStatus: "pending",
    });

    // 1st run hits ProviderApiError at writing stage -> preserves checkpoints as waiting_for_provider
    const firstAttempt = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: mockAdapterFactory,
      researchProviderOverride,
    });
    assert.equal(firstAttempt.status, "waiting_for_provider");
    assert.equal(researchCallCount, 1);

    // Clear provider cooldown and retry -> MUST NOT re-run research step, and completes!
    await db.prepare("UPDATE provider_health SET cooldown_until = NULL, status = 'healthy'").run();
    const retryAttempt = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory: mockAdapterFactory,
      researchProviderOverride,
    });
    assert.equal(retryAttempt.status, "completed");
    assert.equal(researchCallCount, 1); // Research checkpoint preserved!
    assert.equal(submittedPayloads.length, 1);
    assert.equal(submittedPayloads[0].status, "pending");
    assert.ok((retryAttempt.qualityScore || 0) >= 85);
  });
});
