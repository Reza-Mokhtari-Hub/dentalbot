import type { D1DatabaseLike } from "../types.ts";

export interface MigrationFileInput {
  name: string;
  sql: string;
}

export interface TableColumnSpec {
  name: string;
  definitionSql: string;
}

export interface CreateTableSpec {
  tableName: string;
  columns: TableColumnSpec[];
  statementSql: string;
}

export interface AlterAddColumnSpec {
  tableName: string;
  columnName: string;
  definitionSql: string;
  statementSql: string;
}

export interface CreateIndexSpec {
  indexName: string;
  tableName: string;
  statementSql: string;
}

export interface ParsedMigrationContract {
  name: string;
  createdTables: CreateTableSpec[];
  addedColumns: AlterAddColumnSpec[];
  createdIndexes: CreateIndexSpec[];
  dmlStatements?: string[];
}

export interface SchemaSnapshot {
  hasD1MigrationsTable: boolean;
  recordedMigrations: Array<{ name: string; applied_at?: string | null }>;
  tables: Record<string, string[]>;
  indexes: string[];
}

export type MigrationPreflightStatus =
  | "applied_and_verified"
  | "recorded_but_incomplete"
  | "pending_clean"
  | "unrecorded_fully_applied"
  | "partially_applied";

export interface MigrationPreflightItem {
  name: string;
  recordedInD1Migrations: boolean;
  status: MigrationPreflightStatus;
  missingTables: string[];
  missingTableColumns: Array<{ table: string; column: string; alterSql: string | null }>;
  missingAddedColumns: Array<{ table: string; column: string; alterSql: string }>;
  existingAddedColumns: Array<{ table: string; column: string }>;
  missingIndexes: string[];
  remediationStatements: string[];
  safeToRecordAfterVerification: boolean;
  notes: string[];
}

export interface MigrationPreflightReport {
  hasD1MigrationsTable: boolean;
  totalMigrations: number;
  summary: {
    appliedAndVerified: number;
    recordedButIncomplete: number;
    pendingClean: number;
    unrecordedFullyApplied: number;
    partiallyApplied: number;
    safeForDirectWranglerApply: boolean;
  };
  items: MigrationPreflightItem[];
}

export interface MigrationExecutionResult {
  before: MigrationPreflightReport;
  after: MigrationPreflightReport;
  executedStatements: Array<{ migration: string; sql: string }>;
  recordedMigrations: string[];
  foreignKeyErrors: unknown[];
}

/**
 * Splits a SQLite migration script into individual top-level statements while
 * respecting single-quoted string literals and `--` line comments.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        current += "\n";
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (!inSingleQuote) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
    }

    if (ch === "'") {
      current += ch;
      if (inSingleQuote && next === "'") {
        current += next;
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }

    if (ch === ";" && !inSingleQuote) {
      const trimmed = current.trim();
      if (trimmed) {
        statements.push(trimmed);
      }
      current = "";
      continue;
    }

    current += ch;
  }

  const trailing = current.trim();
  if (trailing) {
    statements.push(trailing);
  }
  return statements;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let inSingleQuote = false;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const next = body[i + 1];

    if (ch === "'") {
      current += ch;
      if (inSingleQuote && next === "'") {
        current += next;
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }

    if (!inSingleQuote) {
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === "," && depth === 0) {
        const trimmed = current.trim();
        if (trimmed) parts.push(trimmed);
        current = "";
        continue;
      }
    }

    current += ch;
  }

  const trailing = current.trim();
  if (trailing) parts.push(trailing);
  return parts;
}

function unquoteIdentifier(raw: string): string {
  return raw.replace(/^[`"\[]|[`"\]]$/g, "").trim();
}

/**
 * Extracts exact table, column, and index expectations from a D1 SQL migration file.
 */
export function parseMigrationContract(name: string, sql: string): ParsedMigrationContract {
  const createdTables: CreateTableSpec[] = [];
  const addedColumns: AlterAddColumnSpec[] = [];
  const createdIndexes: CreateIndexSpec[] = [];
  const dmlStatements: string[] = [];

  for (const stmt of splitSqlStatements(sql)) {
    const normalized = stmt.replace(/\s+/g, " ").trim();

    const createTableMatch =
      /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\[]?[a-zA-Z_][a-zA-Z0-9_]*[`"\]]?)\s*\(([\s\S]*)\)$/i.exec(
        stmt.trim()
      );
    if (createTableMatch) {
      const tableName = unquoteIdentifier(createTableMatch[1]);
      const body = createTableMatch[2];
      const columns: TableColumnSpec[] = [];
      for (const entry of splitTopLevelCommas(body)) {
        if (/^(PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(entry)) {
          continue;
        }
        const colMatch = /^([`"\[]?[a-zA-Z_][a-zA-Z0-9_]*[`"\]]?)\s+([\s\S]+)$/i.exec(entry);
        if (colMatch) {
          columns.push({
            name: unquoteIdentifier(colMatch[1]),
            definitionSql: colMatch[2].replace(/\s+/g, " ").trim(),
          });
        }
      }
      createdTables.push({
        tableName,
        columns,
        statementSql: `${stmt.trim()};`,
      });
      continue;
    }

    const alterMatch =
      /^ALTER\s+TABLE\s+([`"\[]?[a-zA-Z_][a-zA-Z0-9_]*[`"\]]?)\s+ADD\s+(?:COLUMN\s+)?([`"\[]?[a-zA-Z_][a-zA-Z0-9_]*[`"\]]?)\s+([\s\S]+)$/i.exec(
        normalized
      );
    if (alterMatch) {
      const tableName = unquoteIdentifier(alterMatch[1]);
      const columnName = unquoteIdentifier(alterMatch[2]);
      const definitionSql = alterMatch[3].trim();
      addedColumns.push({
        tableName,
        columnName,
        definitionSql,
        statementSql: `${normalized};`,
      });
      continue;
    }

    const indexMatch =
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\[]?[a-zA-Z_][a-zA-Z0-9_]*[`"\]]?)\s+ON\s+([`"\[]?[a-zA-Z_][a-zA-Z0-9_]*[`"\]]?)\s*\(/i.exec(
        normalized
      );
    if (indexMatch) {
      createdIndexes.push({
        indexName: unquoteIdentifier(indexMatch[1]),
        tableName: unquoteIdentifier(indexMatch[2]),
        statementSql: `${normalized};`,
      });
      continue;
    }

    if (/^(INSERT|UPDATE)\b/i.test(normalized)) {
      dmlStatements.push(`${stmt.trim()};`);
    }
  }

  return { name, createdTables, addedColumns, createdIndexes, dmlStatements };
}

function buildMissingColumnAlterSql(tableName: string, col: TableColumnSpec): string | null {
  // SQLite allows ADD COLUMN only when the column has no PRIMARY KEY / UNIQUE inline
  // and either is nullable or defines a constant DEFAULT.
  const def = col.definitionSql;
  if (/\bPRIMARY\s+KEY\b/i.test(def) || /\bUNIQUE\b/i.test(def)) {
    return null;
  }
  if (/\bNOT\s+NULL\b/i.test(def) && !/\bDEFAULT\b/i.test(def)) {
    return null;
  }
  const cleanDef = def.replace(/\s+REFERENCES\s+[`"\[]?[a-zA-Z_][a-zA-Z0-9_]*[`"\]]?\s*\([^)]+\)(\s+ON\s+DELETE\s+(?:CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION))?/gi, "").trim();
  return `ALTER TABLE ${tableName} ADD COLUMN ${col.name} ${cleanDef};`;
}

/**
 * Pure deterministic analyzer: inspects a database snapshot against the exact
 * expected tables, columns, and indexes of migrations 0001..N.
 * Never assumes a migration is applied just because some tables exist.
 */
export function analyzeMigrationPreflight(
  snapshot: SchemaSnapshot,
  migrations: MigrationFileInput[]
): MigrationPreflightReport {
  const contracts = [...migrations]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((m) => parseMigrationContract(m.name, m.sql));

  const recordedSet = new Set(snapshot.recordedMigrations.map((r) => r.name));
  const indexSet = new Set(snapshot.indexes);

  // Track cumulative columns expected so far so later migrations don't mask earlier ones
  const items: MigrationPreflightItem[] = [];

  for (const contract of contracts) {
    const recorded = recordedSet.has(contract.name);
    const missingTables: string[] = [];
    const presentTables: string[] = [];
    const missingTableColumns: Array<{ table: string; column: string; alterSql: string | null }> = [];
    const missingAddedColumns: Array<{ table: string; column: string; alterSql: string }> = [];
    const existingAddedColumns: Array<{ table: string; column: string }> = [];
    const missingIndexes: string[] = [];
    const remediationStatements: string[] = [];
    const notes: string[] = [];

    for (const tbl of contract.createdTables) {
      const actualCols = snapshot.tables[tbl.tableName];
      if (!actualCols) {
        missingTables.push(tbl.tableName);
        remediationStatements.push(tbl.statementSql);
      } else {
        presentTables.push(tbl.tableName);
        const colSet = new Set(actualCols);
        for (const col of tbl.columns) {
          if (!colSet.has(col.name)) {
            const alterSql = buildMissingColumnAlterSql(tbl.tableName, col);
            missingTableColumns.push({ table: tbl.tableName, column: col.name, alterSql });
            if (alterSql) {
              remediationStatements.push(alterSql);
            } else {
              notes.push(
                `Existing table ${tbl.tableName} is missing column ${col.name} which cannot be auto-added with simple ALTER TABLE.`
              );
            }
          }
        }
      }
    }

    for (const col of contract.addedColumns) {
      const actualCols = snapshot.tables[col.tableName];
      if (actualCols && actualCols.includes(col.columnName)) {
        existingAddedColumns.push({ table: col.tableName, column: col.columnName });
      } else {
        missingAddedColumns.push({
          table: col.tableName,
          column: col.columnName,
          alterSql: col.statementSql,
        });
        remediationStatements.push(col.statementSql);
      }
    }

    for (const idx of contract.createdIndexes) {
      if (!indexSet.has(idx.indexName)) {
        missingIndexes.push(idx.indexName);
        remediationStatements.push(idx.statementSql);
      }
    }

    const hasAnyMissing =
      missingTables.length > 0 ||
      missingTableColumns.length > 0 ||
      missingAddedColumns.length > 0 ||
      missingIndexes.length > 0;

    const hasAnyExistingPiece =
      presentTables.length > 0 ||
      existingAddedColumns.length > 0 ||
      contract.createdIndexes.some((idx) => indexSet.has(idx.indexName));

    let status: MigrationPreflightStatus;
    if (recorded) {
      status = hasAnyMissing ? "recorded_but_incomplete" : "applied_and_verified";
    } else if (!hasAnyMissing) {
      status = "unrecorded_fully_applied";
      notes.push(
        "All expected tables, columns, and indexes exist in schema, though migration is missing from d1_migrations."
      );
    } else if (hasAnyExistingPiece) {
      status = "partially_applied";
      if (existingAddedColumns.length > 0) {
        notes.push(
          `Detected ${existingAddedColumns.length} already-existing ALTER column(s); direct wrangler migrations apply would fail with duplicate column name.`
        );
      }
      if (presentTables.length > 0 && missingTables.length > 0) {
        notes.push(
          `Detected ${presentTables.length} existing table(s) (${presentTables.join(", ")}) while ${missingTables.length} table(s) are still missing.`
        );
      }
    } else {
      status = "pending_clean";
    }

    const unfixableMissingCol = missingTableColumns.some((c) => !c.alterSql);
    const safeToRecordAfterVerification = !unfixableMissingCol;

    items.push({
      name: contract.name,
      recordedInD1Migrations: recorded,
      status,
      missingTables,
      missingTableColumns,
      missingAddedColumns,
      existingAddedColumns,
      missingIndexes,
      remediationStatements,
      safeToRecordAfterVerification,
      notes,
    });
  }

  const summary = {
    appliedAndVerified: items.filter((i) => i.status === "applied_and_verified").length,
    recordedButIncomplete: items.filter((i) => i.status === "recorded_but_incomplete").length,
    pendingClean: items.filter((i) => i.status === "pending_clean").length,
    unrecordedFullyApplied: items.filter((i) => i.status === "unrecorded_fully_applied").length,
    partiallyApplied: items.filter((i) => i.status === "partially_applied").length,
    safeForDirectWranglerApply: items.every(
      (i) =>
        i.status === "applied_and_verified" ||
        i.status === "pending_clean" ||
        // CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only (no existing ALTER columns)
        (i.status === "partially_applied" &&
          i.existingAddedColumns.length === 0 &&
          i.missingTableColumns.length === 0)
    ),
  };

  return {
    hasD1MigrationsTable: snapshot.hasD1MigrationsTable,
    totalMigrations: items.length,
    summary,
    items,
  };
}

/**
 * Reads live table/column/index/d1_migrations metadata from any D1DatabaseLike
 * in strict read-only mode.
 */
export async function captureSchemaSnapshot(db: D1DatabaseLike): Promise<SchemaSnapshot> {
  const tableRows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all<{ name: string }>();

  const tableNames = (tableRows.results || []).map((r) => String(r.name));
  const hasD1MigrationsTable = tableNames.includes("d1_migrations");

  let recordedMigrations: Array<{ name: string; applied_at?: string | null }> = [];
  if (hasD1MigrationsTable) {
    const migRows = await db
      .prepare("SELECT name, applied_at FROM d1_migrations ORDER BY id")
      .all<{ name: string; applied_at?: string | null }>();
    recordedMigrations = migRows.results || [];
  }

  const tables: Record<string, string[]> = {};
  for (const tableName of tableNames) {
    if (tableName === "d1_migrations" || tableName.startsWith("_cf_")) continue;
    const safeName = tableName.replace(/'/g, "''");
    const colRows = await db
      .prepare(`PRAGMA table_info('${safeName}')`)
      .all<{ name: string }>();
    tables[tableName] = (colRows.results || []).map((r) => String(r.name));
  }

  const indexRows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all<{ name: string }>();
  const indexes = (indexRows.results || []).map((r) => String(r.name));

  return {
    hasD1MigrationsTable,
    recordedMigrations,
    tables,
    indexes,
  };
}

export async function runSchemaPreflight(
  db: D1DatabaseLike,
  migrations: MigrationFileInput[]
): Promise<MigrationPreflightReport> {
  const snapshot = await captureSchemaSnapshot(db);
  return analyzeMigrationPreflight(snapshot, migrations);
}

/**
 * Safely reconciles pending, unrecorded, or partially-applied additive migrations
 * against an existing D1/SQLite database without dropping, resetting, or deleting
 * any data or existing migration history.
 *
 * Only records a migration in `d1_migrations` AFTER verifying 100% of its
 * expected tables, columns, and indexes exist.
 */
export async function applyVerifiedMigrationPlan(
  db: D1DatabaseLike,
  migrations: MigrationFileInput[],
  options?: { repairRecordedIncomplete?: boolean }
): Promise<MigrationExecutionResult> {
  const sorted = [...migrations].sort((a, b) => a.name.localeCompare(b.name));
  const before = await runSchemaPreflight(db, sorted);

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS d1_migrations (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         name TEXT UNIQUE,
         applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
       )`
    )
    .run();

  const executedStatements: Array<{ migration: string; sql: string }> = [];
  const recordedMigrations: string[] = [];

  for (const item of before.items) {
    if (item.status === "applied_and_verified") {
      continue;
    }

    if (item.status === "recorded_but_incomplete" && !options?.repairRecordedIncomplete) {
      throw new Error(
        `Migration ${item.name} is recorded in d1_migrations but missing schema objects: ` +
          `tables=[${item.missingTables.join(",")}], cols=[${item.missingAddedColumns
            .map((c) => `${c.table}.${c.column}`)
            .concat(item.missingTableColumns.map((c) => `${c.table}.${c.column}`))
            .join(",")}]`
      );
    }

    if (!item.safeToRecordAfterVerification) {
      throw new Error(
        `Migration ${item.name} cannot be safely auto-remediated: ${item.notes.join(" | ")}`
      );
    }

    for (const stmt of item.remediationStatements) {
      await db.exec(stmt);
      executedStatements.push({ migration: item.name, sql: stmt });
    }

    const matchedInput = sorted.find((m) => m.name === item.name);
    if (matchedInput && (item.status === "pending_clean" || item.status === "partially_applied")) {
      const contract = parseMigrationContract(matchedInput.name, matchedInput.sql);
      for (const dml of contract.dmlStatements || []) {
        await db.exec(dml);
        executedStatements.push({ migration: item.name, sql: dml });
      }
    }

    // Re-verify 100% of this migration's schema before recording in d1_migrations
    const verifyReport = await runSchemaPreflight(db, sorted);
    const verifiedItem = verifyReport.items.find((v) => v.name === item.name);
    if (
      !verifiedItem ||
      verifiedItem.missingTables.length > 0 ||
      verifiedItem.missingTableColumns.length > 0 ||
      verifiedItem.missingAddedColumns.length > 0 ||
      verifiedItem.missingIndexes.length > 0
    ) {
      throw new Error(
        `Post-apply schema verification failed for ${item.name}; refusing to mark it applied in d1_migrations.`
      );
    }

    if (!verifiedItem.recordedInD1Migrations) {
      await db
        .prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)")
        .bind(item.name)
        .run();
      recordedMigrations.push(item.name);
    }
  }

  const after = await runSchemaPreflight(db, sorted);
  const fkRes = await db.prepare("PRAGMA foreign_key_check").all();

  return {
    before,
    after,
    executedStatements,
    recordedMigrations,
    foreignKeyErrors: fkRes.results || [],
  };
}
