import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeMigrationPreflight,
  applyVerifiedMigrationPlan,
  captureSchemaSnapshot,
  runSchemaPreflight,
  type MigrationFileInput,
  type SchemaSnapshot,
} from "../src/db/migrationPreflight.ts";
import { createLocalNodeD1Database } from "../src/db/d1.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(WORKER_ROOT, "migrations");

function loadMigrationFiles(): MigrationFileInput[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({
      name,
      sql: fs.readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"),
    }));
}

function runWranglerD1ReadOnlyJson<T = Record<string, unknown>>(dbName: string, sql: string): T[] {
  const out = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", dbName, "--remote", "--json", "--command", sql],
    { cwd: WORKER_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  const parsed = JSON.parse(out);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  return (first?.results || []) as T[];
}

async function captureRemoteSnapshot(dbName: string): Promise<SchemaSnapshot> {
  const masterRows = runWranglerD1ReadOnlyJson<{ name: string; type: string }>(
    dbName,
    "SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name;"
  );
  const tablesList = masterRows.filter((r) => r.type === "table").map((r) => r.name);
  const indexes = masterRows.filter((r) => r.type === "index").map((r) => r.name);
  const hasD1MigrationsTable = tablesList.includes("d1_migrations");

  const recordedMigrations = hasD1MigrationsTable
    ? runWranglerD1ReadOnlyJson<{ name: string; applied_at?: string }>(
        dbName,
        "SELECT name, applied_at FROM d1_migrations ORDER BY id;"
      )
    : [];

  const tables: Record<string, string[]> = {};
  for (const tableName of tablesList) {
    if (tableName === "d1_migrations" || tableName.startsWith("_cf_")) continue;
    const safe = tableName.replace(/'/g, "''");
    const cols = runWranglerD1ReadOnlyJson<{ name: string }>(
      dbName,
      `PRAGMA table_info('${safe}');`
    );
    tables[tableName] = cols.map((c) => String(c.name));
  }

  return {
    hasD1MigrationsTable,
    recordedMigrations,
    tables,
    indexes,
  };
}

function printReport(report: ReturnType<typeof analyzeMigrationPreflight>, printSql: boolean): void {
  console.log("=== Dentalfy D1 Migration Preflight Report ===");
  console.log(`d1_migrations table present: ${report.hasD1MigrationsTable}`);
  console.log(
    `Summary: applied=${report.summary.appliedAndVerified}, pending_clean=${report.summary.pendingClean}, ` +
      `unrecorded_full=${report.summary.unrecordedFullyApplied}, partial=${report.summary.partiallyApplied}, ` +
      `recorded_incomplete=${report.summary.recordedButIncomplete}`
  );
  console.log(`Safe for direct 'wrangler d1 migrations apply': ${report.summary.safeForDirectWranglerApply}`);
  console.log("");

  for (const item of report.items) {
    console.log(`- ${item.name}: ${item.status} (recorded=${item.recordedInD1Migrations})`);
    if (item.missingTables.length > 0) {
      console.log(`    missing tables: ${item.missingTables.join(", ")}`);
    }
    if (item.missingTableColumns.length > 0) {
      console.log(
        `    missing table cols: ${item.missingTableColumns.map((c) => `${c.table}.${c.column}`).join(", ")}`
      );
    }
    if (item.existingAddedColumns.length > 0) {
      console.log(
        `    already-existing ALTER cols: ${item.existingAddedColumns.map((c) => `${c.table}.${c.column}`).join(", ")}`
      );
    }
    if (item.missingAddedColumns.length > 0) {
      console.log(
        `    missing ALTER cols: ${item.missingAddedColumns.map((c) => `${c.table}.${c.column}`).join(", ")}`
      );
    }
    if (item.missingIndexes.length > 0) {
      console.log(`    missing indexes: ${item.missingIndexes.join(", ")}`);
    }
    for (const note of item.notes) {
      console.log(`    note: ${note}`);
    }
    if (printSql && item.status !== "applied_and_verified") {
      if (item.remediationStatements.length > 0) {
        console.log("    remediation SQL:");
        for (const s of item.remediationStatements) {
          console.log(`      ${s}`);
        }
      }
      if (!item.recordedInD1Migrations && item.safeToRecordAfterVerification) {
        console.log(`    verify-then-record SQL:`);
        console.log(`      INSERT INTO d1_migrations (name) VALUES ('${item.name}');`);
      }
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const isRemote = args.includes("--remote");
  const printSql = args.includes("--print-sql");
  const applyLocal = args.includes("--apply-local");
  const dbIdx = args.indexOf("--db");
  const dbTarget =
    dbIdx >= 0 && args[dbIdx + 1]
      ? args[dbIdx + 1]
      : isRemote
      ? "dentalfy-automation-db"
      : "/tmp/dentalfy-bot-d1.sqlite";

  const migrations = loadMigrationFiles();

  if (isRemote) {
    if (applyLocal) {
      throw new Error("--apply-local cannot be combined with --remote. Remote inspection is strictly read-only.");
    }
    const snapshot = await captureRemoteSnapshot(dbTarget);
    const report = analyzeMigrationPreflight(snapshot, migrations);
    printReport(report, printSql);
    process.exit(report.summary.recordedButIncomplete > 0 ? 2 : 0);
  }

  const db = await createLocalNodeD1Database(dbTarget, "");
  if (applyLocal) {
    const result = await applyVerifiedMigrationPlan(db, migrations);
    printReport(result.after, printSql);
    console.log(
      `Applied ${result.executedStatements.length} statement(s), recorded ${result.recordedMigrations.length} migration(s), FK errors=${result.foreignKeyErrors.length}.`
    );
    process.exit(result.foreignKeyErrors.length > 0 ? 2 : 0);
  } else {
    const snap = await captureSchemaSnapshot(db);
    const report = analyzeMigrationPreflight(snap, migrations);
    printReport(report, printSql);
    const check = await runSchemaPreflight(db, migrations);
    process.exit(check.summary.recordedButIncomplete > 0 ? 2 : 0);
  }
}

main().catch((err) => {
  console.error("Migration preflight error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
