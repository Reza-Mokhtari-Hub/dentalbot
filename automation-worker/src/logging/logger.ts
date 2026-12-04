import { isValidIanaTimezone } from "../scheduler/engine.ts";
import type {
  ActivityCategory,
  ActivityLogRecord,
  D1DatabaseLike,
  ErrorLogRecord,
  LogSeverity,
} from "../types.ts";

const SENSITIVE_KEY_RE =
  /(password|passwd|pwd|secret|token|cookie|set-cookie|authorization|api[-_]?key|credential|master[-_]?key|private[-_]?key|encrypted|cipher|session[-_]?id)/i;

export function redactSensitiveString(input: string): string {
  if (!input) return "";
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
    .replace(/\b(dfy_live_|dfybot_|sk-(?:proj-|or-v1-|ant-|live-|test-)?|AIza|gsk_|nvapi-)[A-Za-z0-9._-]{4,}\b/g, "$1[REDACTED]")
    .replace(/\b((?:dentalfy_sid|session|session_id|sid|connect\.sid|auth_token|access_token|refresh_token|token|secret|password)\s*[=:]\s*)[^;\s,"']+/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?\b/g, "[REDACTED_JWT]")
    .replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_TOKEN]");
}

export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 5) return "[TRUNCATED]";
  if (typeof value === "string") {
    return redactSensitiveString(value).slice(0, 1500);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function formatDisplayTimestamp(date: Date, timeZone: string): string {
  const safeTz = isValidIanaTimezone(timeZone) ? timeZone : "Asia/Tehran";
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: safeTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
      .format(date)
      .replace(", ", " ");
  } catch {
    return date.toISOString();
  }
}

export interface RecordActivityParams {
  severity: LogSeverity;
  category: ActivityCategory;
  action: string;
  description: string;
  status?: "success" | "failed" | "info" | "warning";
  timezone?: string;
  timestamp?: Date;
  jobId?: string | null;
  articleId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  durationMs?: number | null;
  errorCode?: string | null;
  details?: unknown;
  stackOrDetails?: string | null;
}

export async function recordActivityLog(
  db: D1DatabaseLike,
  params: RecordActivityParams
): Promise<{ activityId: string; errorId?: string }> {
  const now = params.timestamp || new Date();
  const tsUtc = now.toISOString();
  let tz = params.timezone || "";
  if (!tz) {
    const row = await db
      .prepare("SELECT timezone FROM automation_settings WHERE id = 'default'")
      .first<{ timezone: string }>()
      .catch(() => null);
    tz = row?.timezone || "Asia/Tehran";
  }
  if (!isValidIanaTimezone(tz)) tz = "Asia/Tehran";

  const displayTs = formatDisplayTimestamp(now, tz);
  const safeAction = redactSensitiveString(params.action).slice(0, 120);
  const safeDesc = redactSensitiveString(params.description).slice(0, 1000);
  const derivedStatus =
    params.status ||
    (params.severity === "SUCCESS"
      ? "success"
      : params.severity === "ERROR" || params.severity === "CRITICAL"
      ? "failed"
      : params.severity === "WARNING"
      ? "warning"
      : "info");

  const sanitizedDetails =
    params.details !== undefined ? JSON.stringify(sanitizeLogValue(params.details)) : null;

  const activityId = `act-${now.getTime()}-${crypto.randomUUID().slice(0, 8)}`;

  await db
    .prepare(
      `INSERT INTO activity_logs (
         id, timestamp_utc, display_timestamp, timezone, severity, category,
         action, description, status, job_id, article_id, provider_id, model_id,
         duration_ms, error_code, details_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      activityId,
      tsUtc,
      displayTs,
      tz,
      params.severity,
      params.category,
      safeAction,
      safeDesc,
      derivedStatus,
      params.jobId || null,
      params.articleId || null,
      params.providerId || null,
      params.modelId || null,
      typeof params.durationMs === "number" ? Math.round(params.durationMs) : null,
      params.errorCode ? redactSensitiveString(params.errorCode).slice(0, 80) : null,
      sanitizedDetails,
      tsUtc
    )
    .run();

  let errorId: string | undefined;
  if (params.severity === "ERROR" || params.severity === "CRITICAL" || derivedStatus === "failed") {
    errorId = `err-${now.getTime()}-${crypto.randomUUID().slice(0, 8)}`;
    const safeStack = params.stackOrDetails
      ? redactSensitiveString(params.stackOrDetails).slice(0, 2000)
      : sanitizedDetails;
    await db
      .prepare(
        `INSERT INTO error_logs (
           id, activity_log_id, timestamp_utc, display_timestamp, timezone,
           severity, category, action, message, error_code, stack_or_details,
           job_id, article_id, is_resolved, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .bind(
        errorId,
        activityId,
        tsUtc,
        displayTs,
        tz,
        params.severity === "CRITICAL" ? "CRITICAL" : "ERROR",
        params.category,
        safeAction,
        safeDesc,
        params.errorCode ? redactSensitiveString(params.errorCode).slice(0, 80) : null,
        safeStack,
        params.jobId || null,
        params.articleId || null,
        tsUtc
      )
      .run();
  }

  return { activityId, errorId };
}

export interface ActivityQueryFilters {
  search?: string;
  from?: string;
  to?: string;
  severity?: string;
  category?: string;
  jobId?: string;
  status?: string;
  limit?: number;
  offset?: number;
}

function buildFilterWhere(filters: ActivityQueryFilters): { whereSql: string; bindings: unknown[] } {
  const conds: string[] = [];
  const bindings: unknown[] = [];

  if (filters.from) {
    conds.push("timestamp_utc >= ?");
    bindings.push(filters.from);
  }
  if (filters.to) {
    conds.push("timestamp_utc <= ?");
    bindings.push(filters.to);
  }
  if (filters.severity) {
    conds.push("severity = ?");
    bindings.push(filters.severity.toUpperCase());
  }
  if (filters.category) {
    conds.push("category = ?");
    bindings.push(filters.category);
  }
  if (filters.jobId) {
    conds.push("job_id = ?");
    bindings.push(filters.jobId);
  }
  if (filters.status) {
    conds.push("status = ?");
    bindings.push(filters.status);
  }
  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim()}%`;
    conds.push("(action LIKE ? OR description LIKE ? OR error_code LIKE ? OR job_id LIKE ? OR details_json LIKE ?)");
    bindings.push(q, q, q, q, q);
  }

  return {
    whereSql: conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "",
    bindings,
  };
}

export async function queryActivityLogs(
  db: D1DatabaseLike,
  filters: ActivityQueryFilters = {}
): Promise<{ logs: ActivityLogRecord[]; total: number }> {
  const { whereSql, bindings } = buildFilterWhere(filters);
  const limit = Math.min(500, Math.max(1, Number(filters.limit || 100)));
  const offset = Math.max(0, Number(filters.offset || 0));

  const [countRow, listRows] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) as cnt FROM activity_logs ${whereSql}`)
      .bind(...bindings)
      .first<{ cnt: number }>(),
    db
      .prepare(`SELECT * FROM activity_logs ${whereSql} ORDER BY timestamp_utc DESC LIMIT ? OFFSET ?`)
      .bind(...bindings, limit, offset)
      .all<ActivityLogRecord>(),
  ]);

  return {
    logs: listRows.results,
    total: Number(countRow?.cnt || 0),
  };
}

export async function queryErrorLogs(
  db: D1DatabaseLike,
  filters: {
    search?: string;
    from?: string;
    to?: string;
    severity?: string;
    category?: string;
    jobId?: string;
    unresolvedOnly?: boolean;
    limit?: number;
  } = {}
): Promise<ErrorLogRecord[]> {
  const conds: string[] = [];
  const bindings: unknown[] = [];

  if (filters.from) {
    conds.push("timestamp_utc >= ?");
    bindings.push(filters.from);
  }
  if (filters.to) {
    conds.push("timestamp_utc <= ?");
    bindings.push(filters.to);
  }
  if (filters.severity) {
    conds.push("severity = ?");
    bindings.push(filters.severity.toUpperCase());
  }
  if (filters.category) {
    conds.push("category = ?");
    bindings.push(filters.category);
  }
  if (filters.jobId) {
    conds.push("job_id = ?");
    bindings.push(filters.jobId);
  }
  if (filters.unresolvedOnly) {
    conds.push("is_resolved = 0");
  }
  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim()}%`;
    conds.push("(action LIKE ? OR message LIKE ? OR error_code LIKE ? OR stack_or_details LIKE ?)");
    bindings.push(q, q, q, q);
  }

  const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
  const limit = Math.min(500, Math.max(1, Number(filters.limit || 100)));
  const rows = await db
    .prepare(`SELECT * FROM error_logs ${whereSql} ORDER BY timestamp_utc DESC LIMIT ?`)
    .bind(...bindings, limit)
    .all<ErrorLogRecord>();
  return rows.results;
}

export async function getActivitySummaryCounters(
  db: D1DatabaseLike,
  fromIso?: string,
  toIso?: string
): Promise<{
  totalEvents: number;
  successfulRuns: number;
  failedRuns: number;
  articlesGenerated: number;
  articlesSubmitted: number;
  articlesPublished: number;
  authFailures: number;
  aiFailures: number;
  duplicatesPrevented: number;
  avgDurationMs: number;
}> {
  const conds: string[] = [];
  const bindings: unknown[] = [];
  if (fromIso) {
    conds.push("timestamp_utc >= ?");
    bindings.push(fromIso);
  }
  if (toIso) {
    conds.push("timestamp_utc <= ?");
    bindings.push(toIso);
  }
  const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";

  const row = await db
    .prepare(
      `SELECT
         COUNT(*) as totalEvents,
         SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as successfulRuns,
         SUM(CASE WHEN status = 'failed' OR severity IN ('ERROR', 'CRITICAL') THEN 1 ELSE 0 END) as failedRuns,
         SUM(CASE WHEN category = 'generation' AND action = 'generation_completed' THEN 1 ELSE 0 END) as articlesGenerated,
         SUM(CASE WHEN category = 'dentalfy_submit' AND status = 'success' THEN 1 ELSE 0 END) as articlesSubmitted,
         SUM(CASE WHEN category = 'dentalfy_submit' AND action = 'article_published' AND status = 'success' THEN 1 ELSE 0 END) as articlesPublished,
         SUM(CASE WHEN category = 'auth' AND (status = 'failed' OR severity IN ('ERROR', 'CRITICAL')) THEN 1 ELSE 0 END) as authFailures,
         SUM(CASE WHEN category = 'ai_provider' AND (status = 'failed' OR severity IN ('ERROR', 'CRITICAL')) THEN 1 ELSE 0 END) as aiFailures,
         SUM(CASE WHEN category = 'duplicate' AND (action = 'duplicate_rejected' OR action = 'topic_duplicate_skipped') THEN 1 ELSE 0 END) as duplicatesPrevented,
         AVG(CASE WHEN duration_ms IS NOT NULL AND duration_ms > 0 AND category = 'generation' AND action = 'generation_completed' THEN duration_ms ELSE NULL END) as avgDurationMs
       FROM activity_logs ${whereSql}`
    )
    .bind(...bindings)
    .first<Record<string, number | null>>();

  return {
    totalEvents: Number(row?.totalEvents || 0),
    successfulRuns: Number(row?.successfulRuns || 0),
    failedRuns: Number(row?.failedRuns || 0),
    articlesGenerated: Number(row?.articlesGenerated || 0),
    articlesSubmitted: Number(row?.articlesSubmitted || 0),
    articlesPublished: Number(row?.articlesPublished || 0),
    authFailures: Number(row?.authFailures || 0),
    aiFailures: Number(row?.aiFailures || 0),
    duplicatesPrevented: Number(row?.duplicatesPrevented || 0),
    avgDurationMs: Math.round(Number(row?.avgDurationMs || 0)),
  };
}

function escapeCsvCell(val: unknown): string {
  const s = val === null || val === undefined ? "" : String(val);
  const safe = redactSensitiveString(s).replace(/"/g, '""');
  return `"${safe}"`;
}

export function exportActivityLogsToCsv(rows: ActivityLogRecord[]): string {
  const headers = [
    "id",
    "timestamp_utc",
    "display_timestamp",
    "timezone",
    "severity",
    "category",
    "action",
    "status",
    "description",
    "job_id",
    "article_id",
    "provider_id",
    "model_id",
    "duration_ms",
    "error_code",
  ];
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.id,
        r.timestamp_utc,
        r.display_timestamp,
        r.timezone,
        r.severity,
        r.category,
        r.action,
        r.status,
        r.description,
        r.job_id,
        r.article_id,
        r.provider_id,
        r.model_id,
        r.duration_ms,
        r.error_code,
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  return `\uFEFF${lines.join("\n")}`;
}

export function exportActivityLogsToJson(rows: ActivityLogRecord[]): string {
  const sanitized = rows.map((r) => ({
    ...r,
    description: redactSensitiveString(r.description),
    details: r.details_json
      ? (() => {
          try {
            return sanitizeLogValue(JSON.parse(r.details_json));
          } catch {
            return redactSensitiveString(r.details_json);
          }
        })()
      : null,
  }));
  return JSON.stringify({ exportedAtUtc: new Date().toISOString(), count: sanitized.length, logs: sanitized }, null, 2);
}

/**
 * Deletes operational logs older than `retentionDays` WITHOUT EVER deleting `weekly_reports`,
 * active/paused job logs, or security-sensitive `audit_events`.
 */
export async function cleanupExpiredLogs(
  db: D1DatabaseLike,
  retentionDays: number,
  now = new Date()
): Promise<{
  cutoffUtc: string;
  deletedActivityLogs: number;
  deletedErrorLogs: number;
  deletedJobLogs: number;
  deletedAuditEvents: number;
}> {
  const safeDays = Math.min(3650, Math.max(1, Math.round(retentionDays)));
  const cutoffUtc = new Date(now.getTime() - safeDays * 86400_000).toISOString();
  const activeJobsSubquery = `SELECT id FROM article_jobs WHERE status NOT IN ('completed','submitted','failed','cancelled','failed_quality_threshold','submission_failed','submission_verification_failed')`;

  const [r1, r2, r3, r4] = await Promise.all([
    db
      .prepare(
        `DELETE FROM activity_logs
         WHERE datetime(timestamp_utc) < datetime(?)
           AND (job_id IS NULL OR job_id NOT IN (${activeJobsSubquery}))`
      )
      .bind(cutoffUtc)
      .run(),
    db
      .prepare(
        `DELETE FROM error_logs
         WHERE datetime(timestamp_utc) < datetime(?)
           AND NOT (severity = 'CRITICAL' AND is_resolved = 0)
           AND (job_id IS NULL OR job_id NOT IN (${activeJobsSubquery}))`
      )
      .bind(cutoffUtc)
      .run(),
    db
      .prepare(
        `DELETE FROM job_logs
         WHERE datetime(created_at) < datetime(?)
           AND (job_id IS NULL OR job_id NOT IN (${activeJobsSubquery}))`
      )
      .bind(cutoffUtc)
      .run(),
    db
      .prepare(
        `DELETE FROM audit_events
         WHERE datetime(created_at) < datetime(?)
           AND NOT (
             LOWER(action) LIKE 'bot_%'
             OR LOWER(action) LIKE 'auth_%'
             OR LOWER(action) LIKE 'author_%'
             OR LOWER(action) LIKE '%password%'
             OR LOWER(action) LIKE '%credential%'
             OR LOWER(action) LIKE '%token%'
             OR LOWER(action) LIKE '%secret%'
             OR LOWER(action) LIKE '%security%'
             OR LOWER(action) LIKE '%admin%'
             OR LOWER(action) LIKE 'cleanup_%'
           )`
      )
      .bind(cutoffUtc)
      .run(),
  ]);

  return {
    cutoffUtc,
    deletedActivityLogs: Number(r1.meta?.changes || 0),
    deletedErrorLogs: Number(r2.meta?.changes || 0),
    deletedJobLogs: Number(r3.meta?.changes || 0),
    deletedAuditEvents: Number(r4.meta?.changes || 0),
  };
}

