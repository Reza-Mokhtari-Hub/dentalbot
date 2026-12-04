import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import {
  cancelCleanupExecution,
  CLEANUP_CATEGORY_KEYS,
  ensureCleanupSettings,
  evaluateScheduledCleanupCron,
  getCleanupStatusAndHistory,
  getStorageOverview,
  getStorageTrends,
  pauseCleanupExecution,
  previewDatabaseCleanup,
  resumeCleanupExecution,
  startDatabaseCleanup,
  updateCleanupSettings,
} from "../src/db/cleanup.ts";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import { handleWorkerRequest } from "../src/router.ts";
import { createBotSession, hashBotPassword } from "../src/security/auth.ts";
import type { WorkerEnv } from "../src/types.ts";

const MIGRATION_FILES = [
  "0001_init.sql",
  "0002_bot_auth.sql",
  "0003_author_logs_weekly.sql",
  "0004_ai_orchestration.sql",
  "0005_step_execution_visibility.sql",
  "0006_model_modalities.sql",
  "0007_workflow_continuation_reliability.sql",
  "0008_submission_verification_and_quality_gate.sql",
  "0009_quality_explainability.sql",
  "0010_database_storage_cleanup.sql",
];

const ALL_MIGRATIONS = MIGRATION_FILES.map((file) =>
  fs.readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8")
).join("\n\n");

async function setupMigratedDb() {
  const db = await createLocalNodeD1Database(":memory:", ALL_MIGRATIONS);
  await ensureAutomationSeedData(db);
  return db;
}

function isoDaysAgo(days: number, now = new Date()): string {
  return new Date(now.getTime() - days * 86400_000).toISOString();
}

function sqliteDaysAgo(days: number, now = new Date()): string {
  return new Date(now.getTime() - days * 86400_000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
}

async function seedAdminAndEditorSessions(db: Awaited<ReturnType<typeof setupMigratedDb>>) {
  const pwHash = await hashBotPassword("StrongPass123!");
  await db
    .prepare(
      `INSERT INTO bot_users (id, username, display_name, password_hash, role, is_active)
       VALUES ('u-admin', 'admin1', 'مدیر کل', ?, 'admin', 1)`
    )
    .bind(pwHash)
    .run();
  await db
    .prepare(
      `INSERT INTO bot_users (id, username, display_name, password_hash, role, is_active)
       VALUES ('u-editor', 'editor1', 'سردبیر عادی', ?, 'editor', 1)`
    )
    .bind(pwHash)
    .run();

  const adminSess = await createBotSession(db, "u-admin", "test-suite");
  const editorSess = await createBotSession(db, "u-editor", "test-suite");
  return { adminToken: adminSess.sessionToken, editorToken: editorSess.sessionToken };
}

describe("Database Storage, Retention & Cleanup Management System", () => {
  it("protects active, queued, paused, unverified draft, duplicate-prevention, and security audit data across all cleanup modes", async () => {
    const db = await setupMigratedDb();
    const now = new Date("2026-12-04T10:00:00.000Z");

    // 1. Seed protected jobs (even if 120 days old!)
    const oldTs = isoDaysAgo(120, now);
    const oldSqliteTs = sqliteDaysAgo(120, now);

    await db
      .prepare(
        `INSERT INTO article_jobs (
           id, idempotency_key, status, current_stage, requested_submission_status,
           title, created_at, updated_at, completed_at, submission_verification_status, dentalfy_post_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind("job-active-running", "idem-active", "writing", "drafting", "pending", "مقاله در حال نگارش", oldTs, oldTs, null, null, null)
      .run();

    await db
      .prepare(
        `INSERT INTO article_jobs (
           id, idempotency_key, status, current_stage, requested_submission_status,
           title, created_at, updated_at, lease_owner, lease_expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind("job-paused", "idem-paused", "paused", "revision", "pending", "مقاله متوقف‌شده", oldTs, oldTs, null, null)
      .run();

    await db
      .prepare(
        `INSERT INTO article_jobs (
           id, idempotency_key, status, current_stage, requested_submission_status,
           title, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind("job-waiting", "idem-waiting", "waiting_for_provider", "research_synthesis", "pending", "مقاله منتظر مدل", oldTs, oldTs)
      .run();

    await db
      .prepare(
        `INSERT INTO article_jobs (
           id, idempotency_key, status, current_stage, requested_submission_status,
           title, created_at, updated_at, completed_at, submission_verification_status, dentalfy_post_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind("job-draft-unverified", "idem-draft-unv", "completed", "dentalfy_submission", "draft", "پیش‌نویس تاییدنشده", oldTs, oldTs, oldTs, "submission_pending_verification", null)
      .run();

    // 2. Seed genuinely eligible old completed & failed verified jobs
    await db
      .prepare(
        `INSERT INTO article_jobs (
           id, idempotency_key, status, current_stage, requested_submission_status,
           title, created_at, updated_at, completed_at, submission_verification_status, dentalfy_post_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind("job-old-verified-done", "idem-old-done", "completed", "dentalfy_submission", "published", "مقاله قدیمی تاییدشده", oldSqliteTs, oldSqliteTs, oldSqliteTs, "verified", "post-900")
      .run();

    await db
      .prepare(
        `INSERT INTO article_jobs (
           id, idempotency_key, status, current_stage, requested_submission_status,
           title, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind("job-old-failed", "idem-old-fail", "failed", "drafting", "pending", "مقاله قدیمی ناموفق", oldTs, oldTs)
      .run();

    // 3. Seed job_steps & job_logs for both active and old jobs
    await db
      .prepare("INSERT INTO job_steps (id, job_id, step_name, step_order, status, started_at, completed_at) VALUES (?, ?, 'drafting', 5, 'completed', ?, ?)")
      .bind("step-active-keep", "job-paused", oldTs, oldTs)
      .run();
    await db
      .prepare("INSERT INTO job_steps (id, job_id, step_name, step_order, status, started_at, completed_at) VALUES (?, ?, 'drafting', 5, 'completed', ?, ?)")
      .bind("step-old-clean", "job-old-verified-done", oldTs, oldTs)
      .run();

    await db
      .prepare("INSERT INTO job_logs (id, job_id, level, message, created_at) VALUES (?, ?, 'info', 'active log keep', ?)")
      .bind("jlog-keep", "job-active-running", oldTs)
      .run();
    await db
      .prepare("INSERT INTO job_logs (id, job_id, level, message, created_at) VALUES (?, ?, 'info', 'old orphan log clean', ?)")
      .bind("jlog-clean", null, oldTs)
      .run();

    // 4. Seed critical unresolved error vs old resolved error
    await db
      .prepare("INSERT INTO error_logs (id, timestamp_utc, display_timestamp, severity, category, action, message, is_resolved) VALUES (?, ?, ?, 'CRITICAL', 'system', 'critical_err', 'critical unresolved', 0)")
      .bind("err-crit-keep", oldTs, oldTs)
      .run();
    await db
      .prepare("INSERT INTO error_logs (id, timestamp_utc, display_timestamp, severity, category, action, message, is_resolved) VALUES (?, ?, ?, 'ERROR', 'generation', 'gen_err', 'old resolved', 1)")
      .bind("err-old-clean", oldTs, oldTs)
      .run();

    // 5. Seed article_index, content_fingerprints, weekly_reports (must ALWAYS survive!)
    await db
      .prepare("INSERT INTO article_index (post_id, title, normalized_title, status, synced_at) VALUES ('post-900', 'مقاله قدیمی تاییدشده', 'مقاله قدیمی تاییدشده', 'published', ?)")
      .bind(oldTs)
      .run();
    await db
      .prepare("INSERT INTO content_fingerprints (id, source_type, source_id, title, normalized_title, shingle_hash, created_at) VALUES ('fp-1', 'dentalfy_post', 'post-900', 'مقاله قدیمی تاییدشده', 'مقاله قدیمی تاییدشده', 'abc', ?)")
      .bind(oldTs)
      .run();
    await db
      .prepare("INSERT INTO weekly_reports (id, period_start_utc, period_end_utc, period_label, generated_at_utc, summary_json, markdown_report, created_at) VALUES ('wk-1', ?, ?, 'week1', ?, '{}', '# report', ?)")
      .bind(oldTs, oldTs, oldTs, oldTs)
      .run();

    // 6. Seed security-sensitive vs non-security audit_events
    await db
      .prepare("INSERT INTO audit_events (id, actor, action, target, details, created_at) VALUES ('aud-sec-keep', 'admin1', 'bot_login_success', 'u-admin', 'login', ?)")
      .bind(oldTs)
      .run();
    await db
      .prepare("INSERT INTO audit_events (id, actor, action, target, details, created_at) VALUES ('aud-nonsec-clean', 'system', 'category_view', 'cat-1', 'viewed', ?)")
      .bind(oldTs)
      .run();

    // 7. Seed expired vs active service_tokens & bot_sessions
    await db
      .prepare("INSERT INTO service_tokens (id, token_type, value_hash, expires_at, created_at) VALUES ('tok-exp', 'hmac_nonce', 'hash-exp', ?, ?)")
      .bind(oldTs, oldTs)
      .run();
    await db
      .prepare("INSERT INTO service_tokens (id, token_type, value_hash, expires_at, created_at) VALUES ('tok-valid', 'cron_slot', 'hash-valid', ?, ?)")
      .bind(isoDaysAgo(-7, now), oldTs)
      .run();

    // Run DRY-RUN Preview first — MUST NOT DELETE ANYTHING
    const preview = await previewDatabaseCleanup(db, { now });
    assert.ok(preview.totalEligibleRecords >= 5);
    assert.ok(preview.totalProtectedRecords >= 5);

    const jobCountBefore = await db.prepare("SELECT COUNT(*) as cnt FROM article_jobs").first<{ cnt: number }>();
    assert.equal(jobCountBefore?.cnt, 6);

    // Execute full manual cleanup across all 10 categories
    const res = await startDatabaseCleanup(db, {
      executionType: "manual",
      categories: [...CLEANUP_CATEGORY_KEYS],
      actorUsername: "admin1",
      now,
    });
    assert.equal(res.ok, true);
    assert.equal(res.execution?.status, "completed");

    // Verify protected jobs SURVIVED, only eligible old jobs deleted
    const survivingJobs = (await db.prepare("SELECT id FROM article_jobs ORDER BY id").all<{ id: string }>()).results.map((r) => r.id);
    assert.deepEqual(survivingJobs, [
      "job-active-running",
      "job-draft-unverified",
      "job-paused",
      "job-waiting",
    ]);

    // Verify active step kept, old job step cleaned (by completed_task_records / job cascade)
    assert.ok(await db.prepare("SELECT id FROM job_steps WHERE id = 'step-active-keep'").first());
    assert.equal(await db.prepare("SELECT id FROM job_steps WHERE id = 'step-old-clean'").first(), null);

    // Verify active job log kept, orphan old log deleted
    assert.ok(await db.prepare("SELECT id FROM job_logs WHERE id = 'jlog-keep'").first());
    assert.equal(await db.prepare("SELECT id FROM job_logs WHERE id = 'jlog-clean'").first(), null);

    // Verify unresolved CRITICAL error kept, old resolved error deleted
    assert.ok(await db.prepare("SELECT id FROM error_logs WHERE id = 'err-crit-keep'").first());
    assert.equal(await db.prepare("SELECT id FROM error_logs WHERE id = 'err-old-clean'").first(), null);

    // Verify duplicate-prevention & weekly report tables survived intact
    assert.ok(await db.prepare("SELECT post_id FROM article_index WHERE post_id = 'post-900'").first());
    assert.ok(await db.prepare("SELECT id FROM content_fingerprints WHERE id = 'fp-1'").first());
    assert.ok(await db.prepare("SELECT id FROM weekly_reports WHERE id = 'wk-1'").first());

    // Verify security-sensitive audit event survived while non-sensitive old audit deleted
    assert.ok(await db.prepare("SELECT id FROM audit_events WHERE id = 'aud-sec-keep'").first());
    assert.equal(await db.prepare("SELECT id FROM audit_events WHERE id = 'aud-nonsec-clean'").first(), null);

    // Verify expired token deleted while valid token survived
    assert.equal(await db.prepare("SELECT id FROM service_tokens WHERE id = 'tok-exp'").first(), null);
    assert.ok(await db.prepare("SELECT id FROM service_tokens WHERE id = 'tok-valid'").first());
  });

  it("supports batch limits, pause/resume from checkpoint, cancel, idempotency, distributed locking, and expired lock recovery", async () => {
    const db = await setupMigratedDb();
    const now = new Date("2026-12-04T12:00:00.000Z");
    const oldTs = isoDaysAgo(45, now);

    // Seed 25 old job_logs (eligible for execution_logs)
    for (let i = 1; i <= 25; i++) {
      await db
        .prepare("INSERT INTO job_logs (id, job_id, level, message, created_at) VALUES (?, NULL, 'info', ?, ?)")
        .bind(`log-batch-${i}`, `old message ${i}`, oldTs)
        .run();
    }

    // 1. Run bounded execution with maxBatchesPerRun: 1 & batchSize: 10 -> partially_completed
    const partial = await startDatabaseCleanup(db, {
      executionType: "manual",
      categories: ["execution_logs"],
      batchSize: 10,
      maxBatchesPerRun: 1,
      idempotencyKey: "batch-run-1",
      actorUsername: "admin1",
      now,
    });
    assert.equal(partial.ok, true);
    assert.equal(partial.execution?.status, "partially_completed");
    assert.equal(partial.execution?.recordsDeleted, 10);
    assert.equal(partial.execution?.batchesExecuted, 1);

    // Duplicate idempotencyKey MUST NOT delete additional rows
    const dedup = await startDatabaseCleanup(db, {
      executionType: "manual",
      categories: ["execution_logs"],
      idempotencyKey: "batch-run-1",
      actorUsername: "admin1",
      now,
    });
    assert.equal(dedup.ok, true);
    assert.equal(dedup.deduplicated, true);

    const remainingAfterPartial = await db.prepare("SELECT COUNT(*) as cnt FROM job_logs").first<{ cnt: number }>();
    assert.equal(remainingAfterPartial?.cnt, 15);

    // 2. Resume with maxBatchesPerRun: 1 -> deletes 10 more (total 20)
    const resumedMid = await resumeCleanupExecution(db, partial.execution!.id, "admin1", {
      maxBatchesPerRun: 1,
      now,
    });
    assert.equal(resumedMid.ok, true);
    assert.equal(resumedMid.execution?.status, "partially_completed");
    assert.equal(resumedMid.execution?.recordsDeleted, 20);

    // 3. Resume remaining 5 -> completes cleanly!
    const resumedDone = await resumeCleanupExecution(db, partial.execution!.id, "admin1", {
      maxBatchesPerRun: 5,
      now,
    });
    assert.equal(resumedDone.ok, true);
    assert.equal(resumedDone.execution?.status, "completed");
    assert.equal(resumedDone.execution?.recordsDeleted, 25);

    // 4. Test active distributed lock blocks concurrent cleanup (409)
    await db
      .prepare(
        `INSERT INTO cleanup_locks (
           lock_name, execution_id, owner_id, started_at, expires_at, status, last_heartbeat_at, last_progress_at
         ) VALUES ('global_cleanup', 'exec-other', 'owner-other', ?, ?, 'active', ?, ?)
         ON CONFLICT(lock_name) DO UPDATE SET
           execution_id = excluded.execution_id,
           expires_at = excluded.expires_at,
           status = 'active'`
      )
      .bind(now.toISOString(), new Date(now.getTime() + 120_000).toISOString(), now.toISOString(), now.toISOString())
      .run();

    const blocked = await startDatabaseCleanup(db, {
      executionType: "manual",
      categories: ["execution_logs"],
      actorUsername: "admin1",
      now,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.statusCode, 409);

    // 5. Test expired lock recovery + pause/cancel on detached execution
    await db
      .prepare(
        `INSERT INTO cleanup_executions (id, execution_type, triggered_by_username, started_at, status, selected_categories_json)
         VALUES ('exec-stale', 'manual', 'admin1', ?, 'running', '["execution_logs"]')`
      )
      .bind(oldTs)
      .run();
    await db
      .prepare("UPDATE cleanup_locks SET execution_id = 'exec-stale', expires_at = ? WHERE lock_name = 'global_cleanup'")
      .bind(new Date(now.getTime() - 10_000).toISOString())
      .run();

    const recoveredRun = await startDatabaseCleanup(db, {
      executionType: "manual",
      categories: ["execution_logs"],
      actorUsername: "admin1",
      now,
    });
    assert.equal(recoveredRun.ok, true);

    const staleExec = await db.prepare("SELECT status, error_code FROM cleanup_executions WHERE id = 'exec-stale'").first<any>();
    assert.equal(staleExec.status, "partially_completed");
    assert.equal(staleExec.error_code, "LOCK_EXPIRED");

    // Test pause & cancel flow on a running detached execution
    await db
      .prepare(
        `INSERT INTO cleanup_executions (id, execution_type, triggered_by_username, started_at, status, selected_categories_json)
         VALUES ('exec-ctrl', 'manual', 'admin1', ?, 'running', '["execution_logs"]')`
      )
      .bind(now.toISOString())
      .run();

    const paused = await pauseCleanupExecution(db, "exec-ctrl", "admin1");
    assert.equal(paused.ok, true);
    assert.equal(paused.execution?.status, "paused");

    const cancelled = await cancelCleanupExecution(db, "exec-ctrl", "admin1");
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.execution?.status, "cancelled");
  });

  it("executes scheduled automatic cleanup strictly when enabled and within preferred window without touching autoAllowed=false categories", async () => {
    const db = await setupMigratedDb();
    const nowInWindow = new Date("2026-12-04T03:30:00.000Z");
    const nowOutsideWindow = new Date("2026-12-04T15:00:00.000Z");
    const oldTs = isoDaysAgo(100, nowInWindow);

    await db
      .prepare("INSERT INTO activity_logs (id, timestamp_utc, display_timestamp, timezone, severity, category, action, description, status) VALUES ('act-old', ?, ?, 'UTC', 'INFO', 'system', 'old_ev', 'old', 'info')")
      .bind(oldTs, oldTs)
      .run();
    await db
      .prepare("INSERT INTO audit_events (id, actor, action, target, details, created_at) VALUES ('aud-nonsec', 'system', 'non_security_action', 't1', 'd1', ?)")
      .bind(oldTs)
      .run();

    // 1. Default autoCleanupEnabled = false -> must NOT run
    const tickDisabled = await evaluateScheduledCleanupCron(db, nowInWindow);
    assert.equal(tickDisabled.executed, false);
    assert.ok(tickDisabled.reason.includes("disabled"));

    // 2. Enable auto cleanup in UTC 03:00-05:00 window
    const upd = await updateCleanupSettings(
      db,
      {
        autoCleanupEnabled: true,
        scheduleFrequency: "daily",
        preferredWindowStart: "03:00",
        preferredWindowEnd: "05:00",
        timezone: "UTC",
      },
      "admin1"
    );
    assert.equal(upd.ok, true);

    // Outside window -> must NOT run
    const tickOut = await evaluateScheduledCleanupCron(db, nowOutsideWindow);
    assert.equal(tickOut.executed, false);
    assert.ok(tickOut.reason.includes("window"));

    // Inside window -> MUST run once, clean act-old, but preserve audit_events (autoAllowed: false)
    const tickIn = await evaluateScheduledCleanupCron(db, nowInWindow);
    assert.equal(tickIn.executed, true);
    assert.ok(tickIn.executionId);
    assert.equal(tickIn.deletedRecords, 1);

    assert.equal(await db.prepare("SELECT id FROM activity_logs WHERE id = 'act-old'").first(), null);
    assert.ok(await db.prepare("SELECT id FROM audit_events WHERE id = 'aud-nonsec'").first());

    // Second cron tick 10 minutes later on the same day -> must NOT duplicate
    const tickDup = await evaluateScheduledCleanupCron(db, new Date("2026-12-04T03:40:00.000Z"));
    assert.equal(tickDup.executed, false);
  });

  it("enforces authentication, admin role authorization, category allowlisting, and full-cleanup confirmation over HTTP routes", async () => {
    const db = await setupMigratedDb();
    const { adminToken, editorToken } = await seedAdminAndEditorSessions(db);
    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_MASTER_KEY: "test-master-encryption-key-32-bytes!!",
    };

    const callApi = (path: string, method: string, token?: string, body?: unknown) => {
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      return handleWorkerRequest(
        new Request(`https://bot.example.com${path}`, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        env
      );
    };

    // 1. Unauthenticated -> 401
    const unauth = await callApi("/api/v1/storage/overview", "GET");
    assert.equal(unauth.status, 401);

    // 2. Non-admin role -> 403
    const nonAdmin = await callApi("/api/v1/storage/overview", "GET", editorToken);
    assert.equal(nonAdmin.status, 403);

    // 3. Admin storage overview + trends work and return logical size metrics
    const ovRes = await callApi("/api/v1/storage/overview", "GET", adminToken);
    assert.equal(ovRes.status, 200);
    const ovJson = (await ovRes.json()) as any;
    assert.equal(ovJson.success, true);
    assert.ok(ovJson.overview.sizeMeasurement.estimatedLogicalBytes > 0);
    assert.equal(ovJson.overview.sizeMeasurement.actualDatabaseBytes, null);

    // 4. Reject invalid / SQL-injection category identifier -> 400
    const sqliRes = await callApi("/api/v1/storage/cleanup/start", "POST", adminToken, {
      confirmed: true,
      categories: ["execution_logs; DROP TABLE article_jobs;--"],
    });
    assert.equal(sqliRes.status, 400);

    // 5. Reject setting retention below server minAgeDays -> 400
    const badSetting = await callApi("/api/v1/storage/cleanup/settings", "PUT", adminToken, {
      categories: { completed_jobs: { retentionDays: 1 } },
    });
    assert.equal(badSetting.status, 400);

    // 6. Full cleanup requires confirmed: true AND confirmationPhrase === "CLEANUP"
    const missingPhrase = await callApi("/api/v1/storage/cleanup/start", "POST", adminToken, {
      confirmed: true,
      mode: "all",
      confirmationPhrase: "wrong",
    });
    assert.equal(missingPhrase.status, 400);

    const validFull = await callApi("/api/v1/storage/cleanup/start", "POST", adminToken, {
      confirmed: true,
      mode: "all",
      confirmationPhrase: "CLEANUP",
      idempotencyKey: "http-full-1",
    });
    assert.equal(validFull.status, 200);
    const validJson = (await validFull.json()) as any;
    assert.equal(validJson.execution.status, "completed");

    // 7. History & Trends endpoints succeed for admin
    const [histRes, trendRes] = await Promise.all([
      callApi("/api/v1/storage/cleanup/history", "GET", adminToken),
      callApi("/api/v1/storage/trends?days=30", "GET", adminToken),
    ]);
    assert.equal(histRes.status, 200);
    assert.equal(trendRes.status, 200);
    const histJson = (await histRes.json()) as any;
    assert.ok(histJson.executions.length >= 1);

    const statusObj = await getCleanupStatusAndHistory(db);
    assert.ok((statusObj.executions || []).length >= 1);
    const settingsObj = await ensureCleanupSettings(db);
    assert.equal(settingsObj.categories.completed_jobs.retentionDays, 30);
    assert.equal(settingsObj.categories.audit_events.autoAllowed, false);
    const trendData = await getStorageTrends(db, 30);
    assert.ok(trendData.snapshots.length >= 1);
  });
});
