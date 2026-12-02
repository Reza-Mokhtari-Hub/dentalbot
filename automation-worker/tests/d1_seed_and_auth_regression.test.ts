import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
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
const MIGRATION_0004 = fs.readFileSync(
  new URL("../migrations/0004_ai_orchestration.sql", import.meta.url),
  "utf8"
);

describe("D1 Seed and Operator Auth Regression Suite", () => {
  it("applies all four SQL migrations, runs ensureAutomationSeedData without DDL errors, handles setup, login, 401 on invalid password, and preserves admin records", async () => {
    // 1. Apply actual four SQL migrations to a test D1 database
    const combinedMigrations = `${MIGRATION_0001}\n${MIGRATION_0002}\n${MIGRATION_0003}\n${MIGRATION_0004}`;
    const db = await createLocalNodeD1Database(":memory:", combinedMigrations);

    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: "unit-test-encryption-master-key-32b!!",
    };

    // Spy on db.exec to verify ensureAutomationSeedData never executes CREATE TABLE runtime DDL
    let execCreateTableCalled = false;
    const originalExec = db.exec;
    db.exec = async (query: string) => {
      if (query.toUpperCase().includes("CREATE TABLE")) {
        execCreateTableCalled = true;
      }
      return originalExec.call(db, query);
    };

    // 2 & 3. Call ensureAutomationSeedData() and verify no malformed DDL execution
    await assert.doesNotReject(async () => {
      await ensureAutomationSeedData(db);
    }, "ensureAutomationSeedData should execute successfully without DDL statements");

    assert.equal(execCreateTableCalled, false, "ensureAutomationSeedData must NEVER execute CREATE TABLE statements");

    // 2. Call Worker authentication status endpoint (/api/v1/auth/status)
    const statusReq = new Request("http://localhost/api/v1/auth/status", { method: "GET" });
    const statusRes = await handleWorkerRequest(statusReq, env);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json() as any;
    assert.equal(statusBody.success, true);
    assert.equal(statusBody.setupRequired, true);

    // 4. Complete first-run administrator setup (/api/v1/auth/setup)
    const setupReq = new Request("http://localhost/api/v1/auth/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "SecureAdminPassword!2026", displayName: "مدیر کل" }),
    });
    const setupRes = await handleWorkerRequest(setupReq, env);
    assert.equal(setupRes.status, 201);
    const setupBody = await setupRes.json() as any;
    assert.equal(setupBody.success, true);
    assert.ok(setupBody.sessionToken);

    // 5. Successfully log in (/api/v1/auth/login)
    const loginReq = new Request("http://localhost/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "SecureAdminPassword!2026" }),
    });
    const loginRes = await handleWorkerRequest(loginReq, env);
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json() as any;
    assert.equal(loginBody.success, true);
    assert.ok(loginBody.sessionToken);

    // 5b. Legacy /api/auth/login compatibility and trailing slash normalization
    const legacyLoginReq = new Request("http://localhost/api/auth/login/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "SecureAdminPassword!2026" }),
    });
    const legacyLoginRes = await handleWorkerRequest(legacyLoginReq, env);
    assert.equal(legacyLoginRes.status, 200);

    // 5c. OPTIONS preflight
    const optionsReq = new Request("http://localhost/api/v1/auth/login", {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:3000" },
    });
    const optionsRes = await handleWorkerRequest(optionsReq, env);
    assert.equal(optionsRes.status, 204);
    assert.ok(optionsRes.headers.get("Access-Control-Allow-Methods"));

    // 5d. Missing fields return 400
    const missingReq = new Request("http://localhost/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin" }),
    });
    const missingRes = await handleWorkerRequest(missingReq, env);
    assert.equal(missingRes.status, 400);

    // 6. Verify an invalid password returns HTTP 401 rather than HTTP 500
    const badLoginReq = new Request("http://localhost/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "WrongPassword123" }),
    });
    const badLoginRes = await handleWorkerRequest(badLoginReq, env);
    assert.equal(badLoginRes.status, 401);
    const badLoginBody = await badLoginRes.json() as any;
    assert.equal(badLoginBody.success, false);

    // 6b. Protected endpoints require auth (401)
    const protReq = new Request("http://localhost/api/v1/overview", { method: "GET" });
    const protRes = await handleWorkerRequest(protReq, env);
    assert.equal(protRes.status, 401);

    // 7. Verify that existing administrator records remain intact
    const adminRow = await db.prepare("SELECT username, role FROM bot_users WHERE username = 'admin'").first<{ username: string; role: string }>();
    assert.ok(adminRow);
    assert.equal(adminRow.username, "admin");
    assert.equal(adminRow.role, "admin");
  });
});
