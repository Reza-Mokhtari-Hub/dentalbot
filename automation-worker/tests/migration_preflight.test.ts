import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "../src/db/d1.ts";
import {
  analyzeMigrationPreflight,
  applyVerifiedMigrationPlan,
  parseMigrationContract,
  runSchemaPreflight,
  type MigrationFileInput,
} from "../src/db/migrationPreflight.ts";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);

function loadAllMigrations(): MigrationFileInput[] {
  const dirPath = MIGRATIONS_DIR.pathname;
  return fs
    .readdirSync(dirPath)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({
      name,
      sql: fs.readFileSync(path.join(dirPath, name), "utf8"),
    }));
}

async function createSeeded0001To0003Db(): Promise<{
  db: Awaited<ReturnType<typeof createLocalNodeD1Database>>;
  migrations: MigrationFileInput[];
}> {
  const migrations = loadAllMigrations();
  const baseSql = migrations
    .slice(0, 3)
    .map((m) => m.sql)
    .join("\n");
  const db = await createLocalNodeD1Database(":memory:", baseSql);

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS d1_migrations (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         name TEXT UNIQUE,
         applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
       )`
    )
    .run();
  for (const m of migrations.slice(0, 3)) {
    await db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(m.name).run();
  }

  // Representative existing production rows (including quality_threshold=50, encrypted secrets, jobs, steps, reports)
  await db
    .prepare(
      `INSERT INTO automation_settings (id, is_enabled, quality_threshold, dentalfy_base_url)
       VALUES ('default', 1, 50, 'https://dentalfy.ir')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO providers (id, slug, name, category, protocol, base_url, encrypted_api_key, key_iv, key_mask)
       VALUES ('prov-1', 'openrouter', 'OpenRouter', 'built_in', 'openai_compatible', 'https://openrouter.ai/api/v1', 'enc-secret', 'iv-1', 'sk***')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name)
       VALUES ('pm-1', 'prov-1', 'google/gemini-2.5-flash', 'Gemini 2.5 Flash')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO bot_users (id, username, password_hash, role)
       VALUES ('user-1', 'admin', 'hashed-pw', 'admin')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO author_connections (id, email, encrypted_password, password_iv, connection_status)
       VALUES ('default', 'editor@dentalfy.ir', 'enc-author-pw', 'iv-author', 'connected')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO article_jobs (id, idempotency_key, status, current_stage, title, quality_score)
       VALUES ('job-prod-1', 'idem-prod-1', 'completed', 'dentalfy_submission', 'مقاله تولیدی قبلی', 84.2)`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO job_steps (id, job_id, step_name, step_order, status, input_json, output_json)
       VALUES ('step-prod-1', 'job-prod-1', 'drafting', 5, 'completed', '{"topic":"orthodontics"}', '{"ok":true}')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO quality_reports (id, job_id, overall_score, passed, threshold_used, dimensions_json)
       VALUES ('qr-prod-1', 'job-prod-1', 84.2, 1, 50, '{"scientificAccuracy":88}')`
    )
    .run();

  return { db, migrations };
}

describe("Cloudflare D1 Migration Preflight & Safe Production Reconciliation", () => {
  it("1. All migrations 0001-0018 parse cleanly and execute against raw SQLite with zero duplicate columns or FK errors", () => {
    const migrations = loadAllMigrations();
    assert.equal(migrations.length, 18);

    const m0007Contract = parseMigrationContract(migrations[6].name, migrations[6].sql);
    assert.equal(
      m0007Contract.addedColumns.some((c) => c.tableName === "job_steps" && c.columnName === "input_json"),
      false,
      "Migration 0007 must not re-add job_steps.input_json"
    );
    assert.equal(
      m0007Contract.addedColumns.some((c) => c.tableName === "job_steps" && c.columnName === "recovery_metadata_json"),
      true
    );
    assert.equal(
      m0007Contract.createdTables.some((t) => t.tableName === "job_continuation_queue"),
      true
    );

    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON;");
    for (const m of migrations) {
      raw.exec(m.sql);
      const fk = raw.prepare("PRAGMA foreign_key_check").all();
      assert.equal(fk.length, 0, `Foreign key violation after ${m.name}`);
    }
    raw.close();
  });

  it("2. Production shape A (0001-0003 applied, 0004-0010 unapplied): preflight reports pending_clean and preserves all existing data", async () => {
    const { db, migrations } = await createSeeded0001To0003Db();

    const preflight = await runSchemaPreflight(db, migrations);
    assert.equal(preflight.summary.appliedAndVerified, 3);
    assert.equal(preflight.summary.pendingClean, migrations.length - 3);
    assert.equal(preflight.summary.partiallyApplied, 0);
    assert.equal(preflight.summary.safeForDirectWranglerApply, true);

    const execRes = await applyVerifiedMigrationPlan(db, migrations);
    assert.equal(execRes.foreignKeyErrors.length, 0);
    assert.deepEqual(
      execRes.recordedMigrations,
      migrations.slice(3).map((m) => m.name)
    );
    assert.equal(execRes.after.summary.appliedAndVerified, migrations.length);

    await ensureAutomationSeedData(db);
    const settings = await db.prepare("SELECT quality_threshold, is_enabled FROM automation_settings WHERE id = 'default'").first<any>();
    assert.equal(settings.quality_threshold, 50);
    const step = await db.prepare("SELECT input_json, recovery_metadata_json FROM job_steps WHERE id = 'step-prod-1'").first<any>();
    assert.equal(step.input_json, '{"topic":"orthodontics"}');
    assert.equal(step.recovery_metadata_json, null);
    const job = await db.prepare("SELECT title, pause_reason, continuation_hop, submission_verification_status FROM article_jobs WHERE id = 'job-prod-1'").first<any>();
    assert.equal(job.title, "مقاله تولیدی قبلی");
    assert.equal(job.continuation_hop, 0);
    const auth = await db.prepare("SELECT encrypted_password FROM author_connections WHERE id = 'default'").first<any>();
    assert.equal(auth.encrypted_password, "enc-author-pw");
    const backfilledKey = await db.prepare("SELECT provider_id, key_mask, priority_order, is_enabled FROM provider_api_keys WHERE provider_id = 'prov-1'").first<any>();
    assert.equal(backfilledKey?.provider_id, "prov-1");
    assert.equal(backfilledKey?.key_mask, "sk***");
    assert.equal(backfilledKey?.priority_order, 1);
    assert.equal(backfilledKey?.is_enabled, 1);
  });

  it("3. Production shape B (partial 0004-0006 present without d1_migrations rows): detects partially_applied, never blindly inserts d1_migrations, repairs only missing columns/tables", async () => {
    const { db, migrations } = await createSeeded0001To0003Db();

    // Simulate partial/unrecorded 0004-0006 artifacts in production:
    // - Only 2 of 8 tables from 0004 exist
    await db.exec(`
      CREATE TABLE model_health (
        provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        audit_classification TEXT NOT NULL DEFAULT 'UNKNOWN',
        health_status TEXT NOT NULL DEFAULT 'unknown',
        circuit_state TEXT NOT NULL DEFAULT 'closed',
        health_score REAL NOT NULL DEFAULT 50,
        quota_state TEXT NOT NULL DEFAULT 'UNKNOWN',
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        avg_latency_ms REAL,
        cooldown_until TEXT,
        retry_after_seconds INTEGER,
        reset_at TEXT,
        priority_override INTEGER NOT NULL DEFAULT 100,
        is_preferred INTEGER NOT NULL DEFAULT 0,
        is_archived INTEGER NOT NULL DEFAULT 0,
        is_deprecated INTEGER NOT NULL DEFAULT 0,
        duplicate_of TEXT,
        recommended_action TEXT DEFAULT '',
        last_tested_at TEXT,
        last_success_at TEXT,
        last_failure_at TEXT,
        last_error_code INTEGER,
        last_error_category TEXT,
        last_error_message TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (provider_id, model_id)
      );
      CREATE TABLE ai_task_configs (
        task_key TEXT PRIMARY KEY,
        preferred_provider_id TEXT,
        preferred_model_id TEXT,
        min_quality_threshold INTEGER NOT NULL DEFAULT 70,
        fallback_policy TEXT NOT NULL DEFAULT 'auto_multi_provider',
        max_retries INTEGER NOT NULL DEFAULT 2,
        allow_auto_selection INTEGER NOT NULL DEFAULT 1,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    // - Only 2 of 18 columns from 0005 exist
    await db.exec("ALTER TABLE job_steps ADD COLUMN last_heartbeat_at TEXT;");
    await db.exec("ALTER TABLE article_jobs ADD COLUMN last_heartbeat_at TEXT;");
    // - Only 1 of 4 columns from 0006 exists
    await db.exec("ALTER TABLE provider_models ADD COLUMN supports_text_output INTEGER DEFAULT 1;");

    const preflight = await runSchemaPreflight(db, migrations);
    const m4 = preflight.items.find((i) => i.name.startsWith("0004_"))!;
    const m5 = preflight.items.find((i) => i.name.startsWith("0005_"))!;
    const m6 = preflight.items.find((i) => i.name.startsWith("0006_"))!;

    assert.equal(m4.status, "partially_applied");
    assert.equal(m4.missingTables.length, 6);
    assert.equal(m5.status, "partially_applied");
    assert.equal(m5.existingAddedColumns.length, 2);
    assert.equal(m5.missingAddedColumns.length, 16);
    assert.equal(m6.status, "partially_applied");
    assert.equal(m6.existingAddedColumns.length, 1);
    assert.equal(m6.missingAddedColumns.length, 3);
    assert.equal(preflight.summary.safeForDirectWranglerApply, false);

    // Execute verified additive plan — must NOT fail on already-existing columns
    const execRes = await applyVerifiedMigrationPlan(db, migrations);
    assert.equal(execRes.foreignKeyErrors.length, 0);
    assert.equal(execRes.after.summary.appliedAndVerified, migrations.length);
    assert.equal(
      execRes.executedStatements.some((s) => s.sql.includes("supports_text_output")),
      false,
      "Already-existing column supports_text_output must not be re-added"
    );

    const migRows = await db.prepare("SELECT name FROM d1_migrations ORDER BY name").all<{ name: string }>();
    assert.deepEqual(
      migRows.results.map((r) => r.name),
      migrations.map((m) => m.name)
    );
    const settings = await db.prepare("SELECT quality_threshold FROM automation_settings WHERE id = 'default'").first<any>();
    assert.equal(settings.quality_threshold, 50);
  });

  it("4. Incomplete existing 0004 table missing a required column is caught and repaired before marking 0004 applied", async () => {
    const { db, migrations } = await createSeeded0001To0003Db();

    // model_health exists, but is missing `quota_state` and `recommended_action`
    await db.exec(`
      CREATE TABLE model_health (
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        health_status TEXT NOT NULL DEFAULT 'unknown',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (provider_id, model_id)
      );
    `);

    const preflight = await runSchemaPreflight(db, migrations);
    const m4 = preflight.items.find((i) => i.name.startsWith("0004_"))!;
    assert.equal(m4.status, "partially_applied");
    assert.ok(m4.missingTableColumns.some((c) => c.table === "model_health" && c.column === "quota_state"));
    assert.equal(preflight.summary.safeForDirectWranglerApply, false);

    const execRes = await applyVerifiedMigrationPlan(db, migrations);
    assert.equal(execRes.after.summary.appliedAndVerified, migrations.length);
    const cols = await db.prepare("PRAGMA table_info('model_health')").all<{ name: string }>();
    assert.ok(cols.results.some((c) => c.name === "quota_state"));
  });

  it("5. Unrecorded but 100%-complete 0004-0006 is detected as unrecorded_fully_applied and reconciled safely with 0007-0009", async () => {
    const { db, migrations } = await createSeeded0001To0003Db();

    // Manually run 0004, 0005, 0006 SQL without inserting into d1_migrations
    for (const m of migrations.slice(3, 6)) {
      await db.exec(m.sql);
    }

    const preflight = await runSchemaPreflight(db, migrations);
    for (const prefix of ["0004_", "0005_", "0006_"]) {
      const item = preflight.items.find((i) => i.name.startsWith(prefix))!;
      assert.equal(item.status, "unrecorded_fully_applied");
      assert.equal(item.remediationStatements.length, 0);
    }
    for (const prefix of ["0007_", "0008_", "0009_", "0010_", "0011_", "0012_", "0013_", "0014_", "0015_", "0016_", "0017_", "0018_"]) {
      const item = preflight.items.find((i) => i.name.startsWith(prefix))!;
      assert.equal(item.status, "pending_clean");
    }

    const execRes = await applyVerifiedMigrationPlan(db, migrations);
    assert.equal(execRes.after.summary.appliedAndVerified, migrations.length);
    assert.equal(execRes.foreignKeyErrors.length, 0);
  });

  it("6. Pure snapshot analyzer refuses to mark a migration unrecorded_fully_applied if any single column or index is missing", () => {
    const migrations = loadAllMigrations();
    const report = analyzeMigrationPreflight(
      {
        hasD1MigrationsTable: true,
        recordedMigrations: migrations.slice(0, 3).map((m) => ({ name: m.name })),
        tables: {
          automation_settings: ["id"],
          providers: ["id"],
          provider_models: ["id", "supports_text_output", "supports_audio_output", "supports_image_output"], // missing model_purpose
          job_steps: ["id", "input_json"],
          article_jobs: ["id"],
          quality_reports: ["id"],
        },
        indexes: [],
      },
      migrations
    );

    const m6 = report.items.find((i) => i.name.startsWith("0006_"))!;
    assert.equal(m6.status, "partially_applied");
    assert.deepEqual(
      m6.missingAddedColumns.map((c) => c.column),
      ["model_purpose"]
    );
  });
});
