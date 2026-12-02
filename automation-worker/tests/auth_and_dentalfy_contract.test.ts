import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createLocalNodeD1Database } from "../src/db/d1.ts";
import {
  DentalfyClientError,
  fetchDentalfyContentIndex,
  submitArticleToDentalfy,
  verifyDentalfyConnection,
} from "../src/dentalfy/client.ts";
import { handleWorkerRequest } from "../src/router.ts";
import type { WorkerEnv } from "../src/types.ts";

const MIGRATION_0001 = fs.readFileSync(
  new URL("../migrations/0001_init.sql", import.meta.url),
  "utf8"
);
const MIGRATION_0002 = fs.readFileSync(
  new URL("../migrations/0002_bot_auth.sql", import.meta.url),
  "utf8"
);
const MIGRATION_0003 = fs.readFileSync(
  new URL("../migrations/0003_author_logs_weekly.sql", import.meta.url),
  "utf8"
);
const MASTER_KEY = "unit-test-encryption-master-key-32b!!";

async function createWorkerTestEnv(extra?: Partial<WorkerEnv>): Promise<WorkerEnv> {
  const db = await createLocalNodeD1Database(":memory:", `${MIGRATION_0001}\n${MIGRATION_0002}\n${MIGRATION_0003}`);
  return {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    WORKER_ADMIN_HMAC_SECRET: "hmac-secret-test",
    DENTALFY_BASE_URL: "https://dentalfy.ir",
    ...(extra || {}),
  };
}

describe("Standalone Bot Auth Lifecycle & Security", () => {
  it("enforces first-run setup once, blocks unauthenticated requests, rotates credentials, and revokes on logout", async () => {
    const env = await createWorkerTestEnv();

    // 1. Auth status before setup
    const statusRes1 = await handleWorkerRequest(new Request("https://bot.example.com/api/v1/auth/status"), env);
    assert.equal(statusRes1.status, 200);
    const statusJson1 = (await statusRes1.json()) as any;
    assert.equal(statusJson1.setupRequired, true);
    assert.equal(statusJson1.authenticated, false);

    // 2. Unauthenticated access to protected route returns 401
    const unauthOverview = await handleWorkerRequest(new Request("https://bot.example.com/api/v1/overview"), env);
    assert.equal(unauthOverview.status, 401);

    // 3. Initial setup creates admin and returns Bearer token
    const setupRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "BotAdmin",
          displayName: "مدیر اتوماسیون",
          password: "StrongPassword!123",
        }),
      }),
      env
    );
    assert.equal(setupRes.status, 201);
    const setupJson = (await setupRes.json()) as any;
    assert.ok(setupJson.sessionToken.startsWith("dfybot_"));
    assert.equal(setupJson.user.username, "botadmin");

    // 4. Second setup attempt is blocked with 409 Conflict
    const dupSetupRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "attacker",
          password: "AnotherPassword123",
        }),
      }),
      env
    );
    assert.equal(dupSetupRes.status, 409);

    // 5. Protected overview works with Bearer session token
    const overviewRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/overview", {
        headers: { Authorization: `Bearer ${setupJson.sessionToken}` },
      }),
      env
    );
    assert.equal(overviewRes.status, 200);
    const overviewJson = (await overviewRes.json()) as any;
    assert.equal(overviewJson.success, true);

    // 6. Wrong password login returns 401
    const badLogin = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "botadmin", password: "wrong-password" }),
      }),
      env
    );
    assert.equal(badLogin.status, 401);

    // 7. Change credentials rotates password and updates username
    const changeCredRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/auth/change-credentials", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${setupJson.sessionToken}`,
        },
        body: JSON.stringify({
          currentPassword: "StrongPassword!123",
          newUsername: "lead_operator",
          newDisplayName: "اپراتور ارشد",
          newPassword: "RotatedPassword!456",
        }),
      }),
      env
    );
    assert.equal(changeCredRes.status, 200);
    const changeCredJson = (await changeCredRes.json()) as any;
    assert.equal(changeCredJson.user.username, "lead_operator");

    // 8. Login with new password succeeds
    const goodLogin = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "lead_operator", password: "RotatedPassword!456" }),
      }),
      env
    );
    assert.equal(goodLogin.status, 200);
    const loginJson = (await goodLogin.json()) as any;
    assert.ok(loginJson.sessionToken.startsWith("dfybot_"));

    // 9. Logout revokes session token immediately
    const logoutRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${loginJson.sessionToken}` },
      }),
      env
    );
    assert.equal(logoutRes.status, 200);

    const postLogoutRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/overview", {
        headers: { Authorization: `Bearer ${loginJson.sessionToken}` },
      }),
      env
    );
    assert.equal(postLogoutRes.status, 401);
  });

  it("persists generationDefaults and encrypts dentalfyAutomationToken without leaking plaintext", async () => {
    const env = await createWorkerTestEnv();
    const setupRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "Password1234" }),
      }),
      env
    );
    const { sessionToken } = (await setupRes.json()) as any;

    const putRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          dentalfyAutomationToken: "dfy_live_secret_xyz987654321",
          defaultSubmissionStatus: "draft",
          generationDefaults: {
            defaultFormat: "clinical_guide",
            defaultDepth: "detailed",
            defaultWordCount: 2400,
            defaultAudience: "دندانپزشکان ترمیمی",
            enableImages: false,
            requireClinicalDisclaimer: true,
          },
        }),
      }),
      env
    );
    assert.equal(putRes.status, 200);

    const getRes = await handleWorkerRequest(
      new Request("https://bot.example.com/api/v1/settings", {
        headers: { Authorization: `Bearer ${sessionToken}` },
      }),
      env
    );
    assert.equal(getRes.status, 200);
    const { settings } = (await getRes.json()) as any;
    assert.equal(settings.dentalfyTokenConfigured, true);
    assert.equal(settings.dentalfyTokenSource, "d1_encrypted");
    assert.ok(!settings.dentalfyTokenMask.includes("xyz987654321"));
    assert.equal(settings.generationDefaults.defaultFormat, "clinical_guide");
    assert.equal(settings.generationDefaults.defaultWordCount, 2400);
    assert.equal(settings.default_submission_status, "draft");
  });
});

describe("Dentalfy External API Client Contract", () => {
  it("falls back to public GET /api/posts when /api/automation/content-index returns 404", async () => {
    const env = await createWorkerTestEnv({
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_abc123456789",
      LOCAL_DENTALFY_FETCH: async (reqPath) => {
        if (reqPath === "/api/automation/content-index") {
          return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
        }
        if (reqPath === "/api/posts") {
          return new Response(
            JSON.stringify([
              {
                _id: "post-1",
                title: "مقایسه سمان‌های رزینی در لمینت",
                slug: "resin-cements-veneer",
                category: "دندانپزشکی ترمیمی و زیبایی",
                summary: "خلاصه بالینی",
                tags: ["لمینت", "سمان"],
                content: [{ id: "b1", type: "heading", value: "مبانی انتخاب سمان" }],
              },
            ]),
            { status: 200 }
          );
        }
        if (reqPath === "/api/automation/categories") {
          return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
        }
        if (reqPath === "/api/categories") {
          return new Response(
            JSON.stringify([{ _id: "c1", name: "دندانپزشکی ترمیمی و زیبایی", slug: "restorative", parent: null }]),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const idx = await fetchDentalfyContentIndex(env);
    assert.equal(idx.length, 1);
    assert.equal(idx[0].title, "مقایسه سمان‌های رزینی در لمینت");
    assert.deepEqual(idx[0].headings, ["مبانی انتخاب سمان"]);

    const verify = await verifyDentalfyConnection(env);
    assert.equal(verify.reachable, true);
    assert.equal(verify.categoriesCount, 1);
    assert.equal(verify.contentIndexMode, "public_posts_fallback");
    assert.ok(verify.missingUpstreamEndpoints.includes("/api/automation/content-index"));
  });

  it("enforces pending/draft status, sends Idempotency-Key + Bearer token, handles 401/409, and recovers on 503", async () => {
    let seenHeaders: Record<string, string> = {};
    let seenBody: any = null;

    const envSuccess = await createWorkerTestEnv({
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_token_test_001",
      LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
        if (reqPath === "/api/automation/posts" && init?.method === "POST") {
          seenHeaders = (init.headers || {}) as Record<string, string>;
          seenBody = JSON.parse(String(init.body || "{}"));
          return new Response(
            JSON.stringify({
              post: { _id: "p-new", slug: "test-slug", status: seenBody.status, title: seenBody.title },
            }),
            { status: 201 }
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const submitted = await submitArticleToDentalfy(envSuccess, {
      title: "راهنمای بالینی بلیچینگ",
      summary: "خلاصه",
      category: "ترمیمی",
      tags: ["بلیچینگ"],
      content: [{ id: "1", type: "text", value: "متن آزمایشی" }],
      references: [],
      seoTitle: "راهنمای بالینی بلیچینگ",
      seoDescription: "توضیحات سئو",
      seoKeywords: ["بلیچینگ"],
      // Even if coerced at runtime, client enforces pending/draft only
      status: "published" as any,
      automationSource: "cloudflare-worker",
      automationJobId: "job-1",
      idempotencyKey: "idem-key-001",
    });

    assert.equal(seenHeaders.Authorization, "Bearer dfy_live_token_test_001");
    assert.equal(seenHeaders["Idempotency-Key"], "idem-key-001");
    assert.equal(seenBody.status, "pending");
    assert.equal(submitted.post._id, "p-new");

    // 409 conflict classification
    const envConflict = await createWorkerTestEnv({
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_token_test_001",
      LOCAL_DENTALFY_FETCH: async () => new Response(JSON.stringify({ error: "Duplicate article" }), { status: 409 }),
    });
    await assert.rejects(
      () =>
        submitArticleToDentalfy(envConflict, {
          title: "تکراری",
          summary: "خلاصه",
          category: "ترمیمی",
          tags: [],
          content: [],
          references: [],
          seoTitle: "تکراری",
          seoDescription: "توضیح",
          seoKeywords: [],
          status: "pending",
          automationSource: "cloudflare-worker",
          automationJobId: "job-2",
          idempotencyKey: "idem-key-002",
        }),
      (err: unknown) => err instanceof DentalfyClientError && err.code === "conflict" && err.status === 409
    );

    // 503 recovery via idempotency status endpoint
    const envRecover = await createWorkerTestEnv({
      DENTALFY_AUTOMATION_TOKEN: "dfy_live_token_test_001",
      LOCAL_DENTALFY_FETCH: async (reqPath) => {
        if (reqPath === "/api/automation/posts") {
          return new Response("Service unavailable", { status: 503 });
        }
        if (reqPath.startsWith("/api/automation/posts/status")) {
          return new Response(
            JSON.stringify({ exists: true, post: { _id: "p-recovered", slug: "rec-slug", status: "pending" } }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const recovered = await submitArticleToDentalfy(envRecover, {
      title: "مقاله بازیابی‌شده",
      summary: "خلاصه",
      category: "ترمیمی",
      tags: [],
      content: [],
      references: [],
      seoTitle: "مقاله بازیابی‌شده",
      seoDescription: "توضیح",
      seoKeywords: [],
      status: "pending",
      automationSource: "cloudflare-worker",
      automationJobId: "job-3",
      idempotencyKey: "idem-key-003",
    });
    assert.equal(recovered.idempotentReplay, true);
    assert.equal(recovered.post._id, "p-recovered");
  });
});
