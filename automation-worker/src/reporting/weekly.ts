import { parseDbUtc } from "../ai/health.ts";
import { cleanupExpiredLogs, formatDisplayTimestamp, recordActivityLog } from "../logging/logger.ts";
import { getZonedParts, isValidIanaTimezone } from "../scheduler/engine.ts";
import type { D1DatabaseLike, WeeklyReportSummary } from "../types.ts";

export interface WeeklyReportSettingsRow {
  id: string;
  enabled: number;
  report_day: number; // 0=Sun .. 6=Sat (5=Fri)
  report_time: string; // HH:MM
  timezone: string;
  retention_days: number;
  last_generated_at: string | null;
  next_run_at: string | null;
  updated_at: string;
}

export interface WeeklyReportRecord {
  id: string;
  period_start_utc: string;
  period_end_utc: string;
  period_label: string;
  timezone: string;
  generated_at_utc: string;
  trigger_type: "scheduled" | "manual";
  status: string;
  summary_json: string;
  markdown_report: string;
  created_at: string;
}

const WEEKDAY_FA = ["یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنج‌شنبه", "جمعه", "شنبه"];

/**
 * Converts a local wall-clock date/time (year, month, day, hour, minute) in an IANA timezone
 * into an exact UTC Date, correctly accounting for Daylight Saving Time transitions.
 */
export function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const safeTz = isValidIanaTimezone(timeZone) ? timeZone : "Asia/Tehran";
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = targetAsUtc;

  for (let i = 0; i < 4; i++) {
    const p = getZonedParts(new Date(guess), safeTz);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }

  return new Date(guess);
}

function parseReportTime(raw: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || "09:00").trim());
  const hour = Math.min(23, Math.max(0, Number(m?.[1] ?? 9)));
  const minute = Math.min(59, Math.max(0, Number(m?.[2] ?? 0)));
  return { hour, minute };
}

function addCalendarDays(year: number, month: number, day: number, deltaDays: number): {
  year: number;
  month: number;
  day: number;
} {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

/**
 * Computes the exact 7-local-calendar-day reporting window ending at `nowUtc` (or at the scheduled anchor).
 * Preserves local wall-clock time across DST shifts (e.g. 167h or 169h UTC span when DST shifts).
 */
export function computeWeeklyPeriodWindow(
  anchorUtc: Date,
  timeZone: string,
  opts?: { alignToLocalTime?: string }
): {
  periodStartUtc: string;
  periodEndUtc: string;
  periodLabel: string;
  timezone: string;
} {
  const safeTz = isValidIanaTimezone(timeZone) ? timeZone : "Asia/Tehran";
  const endParts = getZonedParts(anchorUtc, safeTz);

  let endUtcDate = anchorUtc;
  let endHour = endParts.hour;
  let endMinute = endParts.minute;

  if (opts?.alignToLocalTime) {
    const t = parseReportTime(opts.alignToLocalTime);
    endHour = t.hour;
    endMinute = t.minute;
    endUtcDate = zonedDateTimeToUtc(endParts.year, endParts.month, endParts.day, endHour, endMinute, safeTz);
  }

  const startCal = addCalendarDays(endParts.year, endParts.month, endParts.day, -7);
  const startUtcDate = zonedDateTimeToUtc(startCal.year, startCal.month, startCal.day, endHour, endMinute, safeTz);

  const startDisplay = formatDisplayTimestamp(startUtcDate, safeTz);
  const endDisplay = formatDisplayTimestamp(endUtcDate, safeTz);

  return {
    periodStartUtc: startUtcDate.toISOString(),
    periodEndUtc: endUtcDate.toISOString(),
    periodLabel: `${startDisplay} تا ${endDisplay} (${safeTz})`,
    timezone: safeTz,
  };
}

export function computeNextWeeklyReportRunIso(
  settings: Pick<WeeklyReportSettingsRow, "report_day" | "report_time" | "timezone">,
  fromUtc = new Date()
): string {
  const safeTz = isValidIanaTimezone(settings.timezone) ? settings.timezone : "Asia/Tehran";
  const { hour, minute } = parseReportTime(settings.report_time);
  const targetDay = Math.min(6, Math.max(0, Number(settings.report_day ?? 5)));
  const startParts = getZonedParts(fromUtc, safeTz);

  for (let offset = 0; offset <= 8; offset++) {
    const cal = addCalendarDays(startParts.year, startParts.month, startParts.day, offset);
    const candidateUtc = zonedDateTimeToUtc(cal.year, cal.month, cal.day, hour, minute, safeTz);
    const candidateParts = getZonedParts(candidateUtc, safeTz);
    if (candidateParts.weekday === targetDay && candidateUtc.getTime() > fromUtc.getTime() + 60_000) {
      return candidateUtc.toISOString();
    }
  }
  return new Date(fromUtc.getTime() + 7 * 86400_000).toISOString();
}

export function shouldRunWeeklyReportAt(
  settings: WeeklyReportSettingsRow,
  nowUtc = new Date()
): { due: boolean; reason: string; scheduledAnchorUtc?: Date } {
  if (!settings.enabled) {
    return { due: false, reason: "Weekly reporting is disabled" };
  }
  const safeTz = isValidIanaTimezone(settings.timezone) ? settings.timezone : "Asia/Tehran";
  const { hour, minute } = parseReportTime(settings.report_time);
  const targetDay = Math.min(6, Math.max(0, Number(settings.report_day ?? 5)));
  const local = getZonedParts(nowUtc, safeTz);

  if (local.weekday !== targetDay) {
    return {
      due: false,
      reason: `Today (${WEEKDAY_FA[local.weekday]}) is not configured report day (${WEEKDAY_FA[targetDay]})`,
    };
  }

  const nowMin = local.hour * 60 + local.minute;
  const targetMin = hour * 60 + minute;
  const diffMin = nowMin - targetMin;

  // Scheduled cron ticks every 15 minutes; accept [-14, +120] min window on the target day if not yet generated
  if (diffMin < -14) {
    return { due: false, reason: `Scheduled weekly report time (${settings.report_time}) not yet reached` };
  }
  if (diffMin > 180) {
    return { due: false, reason: "Outside scheduled weekly report window for today" };
  }

  const anchorUtc = zonedDateTimeToUtc(local.year, local.month, local.day, hour, minute, safeTz);
  if (settings.last_generated_at) {
    const lastGenMs = parseDbUtc(settings.last_generated_at);
    // Already generated for today's scheduled anchor (or within last 12 hours)
    if (lastGenMs !== null && lastGenMs >= anchorUtc.getTime() - 12 * 3600_000) {
      return { due: false, reason: "Weekly report already generated for this period" };
    }
  }

  return {
    due: true,
    reason: `Weekly report window matched (${WEEKDAY_FA[targetDay]} ${settings.report_time} ${safeTz})`,
    scheduledAnchorUtc: anchorUtc,
  };
}

export async function getWeeklyReportSettings(
  db: D1DatabaseLike,
  fallbackTimezone = "Asia/Tehran"
): Promise<WeeklyReportSettingsRow> {
  const row = await db
    .prepare("SELECT * FROM weekly_report_settings WHERE id = 'default'")
    .first<WeeklyReportSettingsRow>();
  if (row) return row;

  const tz = isValidIanaTimezone(fallbackTimezone) ? fallbackTimezone : "Asia/Tehran";
  const nextRun = computeNextWeeklyReportRunIso({ report_day: 5, report_time: "09:00", timezone: tz });
  await db
    .prepare(
      `INSERT OR IGNORE INTO weekly_report_settings (id, enabled, report_day, report_time, timezone, retention_days, next_run_at)
       VALUES ('default', 1, 5, '09:00', ?, 90, ?)`
    )
    .bind(tz, nextRun)
    .run();

  return (await db
    .prepare("SELECT * FROM weekly_report_settings WHERE id = 'default'")
    .first<WeeklyReportSettingsRow>())!;
}

function renderWeeklyMarkdown(summary: WeeklyReportSummary, triggerType: "scheduled" | "manual"): string {
  const lines: string[] = [];
  lines.push(`# گزارش هفتگی عملکرد ربات تحریریه دنتالفای`);
  lines.push("");
  lines.push(`- **بازه گزارش:** ${summary.periodLabel}`);
  lines.push(`- **نوع تولید:** ${triggerType === "scheduled" ? "خودکار (Cron هفتگی)" : "دستی توسط مدیر"}`);
  lines.push(`- **بازه UTC:** \`${summary.periodStartUtc}\` تا \`${summary.periodEndUtc}\``);
  lines.push("");

  lines.push(`## ۱. خلاصه اجرا و مقالات`);
  lines.push(`| شاخص | مقدار |`);
  lines.push(`| --- | --- |`);
  lines.push(`| کل اجراهای ربات | ${summary.totalBotExecutions} |`);
  lines.push(`| مقالات تولیدشده | ${summary.articlesGeneratedCount} |`);
  lines.push(`| مقالات ارسال‌شده به دنتالفای | ${summary.articlesSubmittedCount} |`);
  lines.push(`| مقالات منتشرشده مستقیم | ${summary.articlesPublishedCount} |`);
  lines.push(`| پیش‌نویس‌های ذخیره‌شده (Draft) | ${summary.draftsSavedCount} |`);
  lines.push(`| ارسالی به صف بازبینی (Pending) | ${summary.pendingReviewCount} |`);
  lines.push(`| اجراهای ناموفق | ${summary.failedRunsCount} |`);
  lines.push(`| تکراری‌های شناسایی و ردشده | ${summary.duplicatesDetectedAndSkipped} |`);
  lines.push("");

  lines.push(`## ۲. وضعیت جاب‌های زمان‌بندی‌شده و دستی`);
  lines.push(`- جاب‌های زمان‌بندی‌شده: ${summary.scheduledJobsSummary.totalScheduledDispatched}`);
  lines.push(`- جاب‌های دستی: ${summary.scheduledJobsSummary.manualJobsDispatched}`);
  lines.push(`- تکمیل‌شده: ${summary.scheduledJobsSummary.completedJobs}`);
  lines.push(`- ناموفق: ${summary.scheduledJobsSummary.failedJobs}`);
  lines.push(`- منتظر مدل/سهمیه: ${summary.scheduledJobsSummary.waitingForProviderJobs}`);
  lines.push(`- میانگین مدت تولید مقاله: ${summary.scheduledJobsSummary.avgGenerationDurationMs} ms`);
  lines.push("");

  lines.push(`## ۳. مصرف ارائه‌دهندگان هوش مصنوعی`);
  if (summary.aiProviderUsage.length === 0) {
    lines.push(`- در این بازه درخواستی به ارائه‌دهندگان هوش مصنوعی ثبت نشده است.`);
  } else {
    lines.push(`| ارائه‌دهنده | درخواست‌ها | توکن کل | هزینه برآوردی (USD) | خطاها |`);
    lines.push(`| --- | --- | --- | --- | --- |`);
    for (const p of summary.aiProviderUsage) {
      lines.push(
        `| ${p.providerName} | ${p.requests} | ${p.totalTokens} | $${p.estimatedCostUsd.toFixed(4)} | ${p.failures} |`
      );
    }
  }
  lines.push("");

  lines.push(`## ۴. جابه‌جایی مدل (Failover) و خطاهای احراز هویت`);
  lines.push(`- کل رویدادهای Failover مدل: ${summary.modelFallbacksAndFailures.totalFailoverEvents}`);
  lines.push(
    `- خطاهای ورود نویسنده: ${summary.authFailuresAndExpirations.loginFailures} | انقضای نشست: ${summary.authFailuresAndExpirations.sessionExpirations}`
  );
  lines.push("");

  lines.push(`## ۵. پرتکرارترین خطاها`);
  if (summary.mostFrequentErrors.length === 0) {
    lines.push(`- خطای ثبت‌شده‌ای در این بازه وجود ندارد.`);
  } else {
    for (const err of summary.mostFrequentErrors) {
      lines.push(`- **[${err.errorCode}]** (${err.category}) — ${err.count} بار — آخرین مورد: ${err.lastOccurredAt} — ${err.messageSample}`);
    }
  }
  lines.push("");

  lines.push(`## ۶. مشکلات بحرانی نیازمند توجه`);
  if (summary.criticalProblemsRequiringAttention.length === 0) {
    lines.push(`- مشکل بحرانی ثبت نشده است.`);
  } else {
    for (const item of summary.criticalProblemsRequiringAttention) {
      lines.push(`- ${item}`);
    }
  }
  lines.push("");

  lines.push(`## ۷. اقدامات اصلاحی پیشنهادی`);
  for (const act of summary.recommendedCorrectiveActions) {
    lines.push(`- ${act}`);
  }
  lines.push("");

  return lines.join("\n");
}

/**
 * Generates and persists a complete Weekly Performance Review purely from logged database facts.
 * Also safely executes operational log retention cleanup AFTER persisting the report (weekly_reports is never pruned).
 */
export async function generateWeeklyReport(
  db: D1DatabaseLike,
  opts: {
    triggerType: "scheduled" | "manual";
    now?: Date;
    periodStartUtc?: string;
    periodEndUtc?: string;
    runLogCleanup?: boolean;
  }
): Promise<{ report: WeeklyReportRecord; summary: WeeklyReportSummary }> {
  const now = opts.now || new Date();
  const settings = await getWeeklyReportSettings(db);
  const tz = isValidIanaTimezone(settings.timezone) ? settings.timezone : "Asia/Tehran";

  const period =
    opts.periodStartUtc && opts.periodEndUtc
      ? {
          periodStartUtc: opts.periodStartUtc,
          periodEndUtc: opts.periodEndUtc,
          periodLabel: `${formatDisplayTimestamp(
            new Date(parseDbUtc(opts.periodStartUtc) ?? Date.now()),
            tz
          )} تا ${formatDisplayTimestamp(
            new Date(parseDbUtc(opts.periodEndUtc) ?? Date.now()),
            tz
          )} (${tz})`,
          timezone: tz,
        }
      : computeWeeklyPeriodWindow(now, tz);

  const startIso = period.periodStartUtc;
  const endIso = period.periodEndUtc;
  // SQLite `datetime('now')` uses 'YYYY-MM-DD HH:MM:SS' while JS ISO uses 'YYYY-MM-DDTHH:MM:SS.sssZ'.
  // Convert bounds for tables using `created_at` with SQLite format vs `timestamp_utc` ISO format.
  const sqliteStart = startIso.replace("T", " ").slice(0, 19);
  const sqliteEnd = endIso.replace("T", " ").slice(0, 19);

  const [
    activitySevRows,
    activityMetrics,
    jobsStats,
    usageRows,
    quotaRows,
    frequentErrRows,
    unresolvedCriticalRow,
    authConnRow,
    dupTopicRow,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT severity, COUNT(*) as cnt
         FROM activity_logs
         WHERE timestamp_utc >= ? AND timestamp_utc <= ?
         GROUP BY severity`
      )
      .bind(startIso, endIso)
      .all<{ severity: string; cnt: number }>(),

    db
      .prepare(
        `SELECT
           SUM(CASE WHEN category = 'generation' AND action = 'generation_completed' THEN 1 ELSE 0 END) as generatedCnt,
           SUM(CASE WHEN category = 'dentalfy_submit' AND status = 'success' THEN 1 ELSE 0 END) as submittedCnt,
           SUM(CASE WHEN category = 'dentalfy_submit' AND action = 'article_published' AND status = 'success' THEN 1 ELSE 0 END) as publishedCnt,
           SUM(CASE WHEN category = 'dentalfy_submit' AND action = 'article_draft_saved' AND status = 'success' THEN 1 ELSE 0 END) as draftCnt,
           SUM(CASE WHEN category = 'dentalfy_submit' AND action = 'article_submitted' AND status = 'success' THEN 1 ELSE 0 END) as pendingCnt,
           SUM(CASE WHEN category = 'duplicate' AND action IN ('duplicate_rejected','topic_duplicate_skipped') THEN 1 ELSE 0 END) as dupLogsCnt,
           SUM(CASE WHEN category = 'auth' AND action IN ('author_login_failed','author_reconnect_failed','author_permission_denied') THEN 1 ELSE 0 END) as authLoginFails,
           SUM(CASE WHEN category = 'auth' AND action IN ('author_session_expired','author_session_expired_during_submit') THEN 1 ELSE 0 END) as authExpirations,
           SUM(CASE WHEN category = 'auth' AND (status = 'failed' OR severity IN ('ERROR','CRITICAL')) THEN 1 ELSE 0 END) as authTotalErrs,
           SUM(CASE WHEN category IN ('generation','scheduler','dentalfy_submit') AND status = 'failed' THEN 1 ELSE 0 END) as activityFailedRuns,
           AVG(CASE WHEN duration_ms IS NOT NULL AND duration_ms > 0 AND category = 'generation' AND action = 'generation_completed' THEN duration_ms ELSE NULL END) as avgGenMs
         FROM activity_logs
         WHERE timestamp_utc >= ? AND timestamp_utc <= ?`
      )
      .bind(startIso, endIso)
      .first<Record<string, number | null>>(),

    db
      .prepare(
        `SELECT
           COUNT(*) as totalJobs,
           SUM(CASE WHEN trigger_type = 'scheduled' THEN 1 ELSE 0 END) as scheduledJobs,
           SUM(CASE WHEN trigger_type = 'manual' THEN 1 ELSE 0 END) as manualJobs,
           SUM(CASE WHEN status IN ('completed','submitted') THEN 1 ELSE 0 END) as completedJobs,
           SUM(CASE WHEN status IN ('failed','submission_failed','submission_verification_failed','failed_quality_threshold') THEN 1 ELSE 0 END) as failedJobs,
           SUM(CASE WHEN status IN ('waiting_for_provider','submission_pending_verification') THEN 1 ELSE 0 END) as waitingJobs,
           SUM(CASE WHEN status IN ('completed','submitted') AND requested_submission_status = 'draft' THEN 1 ELSE 0 END) as completedDrafts,
           SUM(CASE WHEN status IN ('completed','submitted') AND requested_submission_status = 'pending' THEN 1 ELSE 0 END) as completedPending
         FROM article_jobs
         WHERE (created_at >= ? AND created_at <= ?) OR (created_at >= ? AND created_at <= ?)`
      )
      .bind(sqliteStart, sqliteEnd, startIso, endIso)
      .first<Record<string, number | null>>(),

    db
      .prepare(
        `SELECT u.provider_id as providerId, COALESCE(p.name, u.provider_id) as providerName,
                COUNT(*) as requests, COALESCE(SUM(u.total_tokens), 0) as totalTokens,
                COALESCE(SUM(u.estimated_cost_usd), 0) as estimatedCostUsd,
                SUM(CASE WHEN u.success = 0 THEN 1 ELSE 0 END) as failures
         FROM model_usage u
         LEFT JOIN providers p ON p.id = u.provider_id
         WHERE (u.created_at >= ? AND u.created_at <= ?) OR (u.created_at >= ? AND u.created_at <= ?)
         GROUP BY u.provider_id`
      )
      .bind(sqliteStart, sqliteEnd, startIso, endIso)
      .all<{
        providerId: string;
        providerName: string;
        requests: number;
        totalTokens: number;
        estimatedCostUsd: number;
        failures: number;
      }>(),

    db
      .prepare(
        `SELECT original_provider_id as providerId, original_model_id as modelId,
                failure_category as failureCategory, fallback_provider_id as fallbackProviderId,
                fallback_model_id as fallbackModelId, MAX(eventually_succeeded) as eventuallySucceeded,
                COUNT(*) as cnt
         FROM quota_events
         WHERE (created_at >= ? AND created_at <= ?) OR (created_at >= ? AND created_at <= ?)
         GROUP BY original_provider_id, original_model_id, failure_category, fallback_provider_id, fallback_model_id`
      )
      .bind(sqliteStart, sqliteEnd, startIso, endIso)
      .all<{
        providerId: string;
        modelId: string;
        failureCategory: string;
        fallbackProviderId: string | null;
        fallbackModelId: string | null;
        eventuallySucceeded: number;
        cnt: number;
      }>(),

    db
      .prepare(
        `SELECT COALESCE(error_code, action) as errorCode, category,
                MAX(message) as messageSample, COUNT(*) as cnt, MAX(timestamp_utc) as lastOccurredAt
         FROM error_logs
         WHERE timestamp_utc >= ? AND timestamp_utc <= ?
         GROUP BY COALESCE(error_code, action), category
         ORDER BY cnt DESC, lastOccurredAt DESC
         LIMIT 10`
      )
      .bind(startIso, endIso)
      .all<{
        errorCode: string;
        category: string;
        messageSample: string;
        cnt: number;
        lastOccurredAt: string;
      }>(),

    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM error_logs
         WHERE timestamp_utc >= ? AND timestamp_utc <= ? AND severity = 'CRITICAL' AND is_resolved = 0`
      )
      .bind(startIso, endIso)
      .first<{ cnt: number }>(),

    db
      .prepare("SELECT auth_mode, connection_status, last_error_message FROM author_connections WHERE id = 'default'")
      .first<{ auth_mode: string; connection_status: string; last_error_message: string | null }>()
      .catch(() => null),

    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM topic_candidates
         WHERE status = 'rejected' AND ((created_at >= ? AND created_at <= ?) OR (created_at >= ? AND created_at <= ?))`
      )
      .bind(sqliteStart, sqliteEnd, startIso, endIso)
      .first<{ cnt: number }>(),
  ]);

  const activityTotalsBySeverity: Record<string, number> = {
    INFO: 0,
    SUCCESS: 0,
    WARNING: 0,
    ERROR: 0,
    CRITICAL: 0,
  };
  for (const row of activitySevRows.results) {
    activityTotalsBySeverity[row.severity] = Number(row.cnt || 0);
  }

  const failoverByCategory: Record<string, number> = {};
  let totalFailoverEvents = 0;
  for (const q of quotaRows.results) {
    const c = Number(q.cnt || 0);
    totalFailoverEvents += c;
    failoverByCategory[q.failureCategory] = (failoverByCategory[q.failureCategory] || 0) + c;
  }

  const totalJobs = Number(jobsStats?.totalJobs || 0);
  const completedJobs = Number(jobsStats?.completedJobs || 0);
  const failedJobs = Number(jobsStats?.failedJobs || 0);

  const articlesGeneratedCount = Math.max(Number(activityMetrics?.generatedCnt || 0), completedJobs);
  const articlesSubmittedCount = Math.max(Number(activityMetrics?.submittedCnt || 0), completedJobs);
  const articlesPublishedCount = Number(activityMetrics?.publishedCnt || 0);
  const draftsSavedCount = Math.max(
    Number(activityMetrics?.draftCnt || 0),
    Number(jobsStats?.completedDrafts || 0)
  );
  const pendingReviewCount = Math.max(
    Number(activityMetrics?.pendingCnt || 0),
    Number(jobsStats?.completedPending || 0)
  );
  const failedRunsCount = Math.max(failedJobs, Number(activityMetrics?.activityFailedRuns || 0));
  const duplicatesDetectedAndSkipped = Math.max(
    Number(activityMetrics?.dupLogsCnt || 0),
    Number(dupTopicRow?.cnt || 0)
  );

  const loginFailures = Number(activityMetrics?.authLoginFails || 0);
  const sessionExpirations = Number(activityMetrics?.authExpirations || 0);
  const totalAuthErrors = Number(activityMetrics?.authTotalErrs || 0);

  const criticalProblems: string[] = [];
  const recommendedActions: string[] = [];

  if (Number(unresolvedCriticalRow?.cnt || 0) > 0) {
    criticalProblems.push(
      `${Number(unresolvedCriticalRow?.cnt)} خطای بحرانی (CRITICAL) حل‌نشده در این بازه ثبت شده است.`
    );
    recommendedActions.push("لاگ‌های با سطح CRITICAL را در بخش «گزارش فعالیت و لاگ سیستم» بررسی و وضعیت حل‌شده ثبت کنید.");
  }

  if (authConnRow?.auth_mode === "author_session" && ["expired", "failed", "unavailable"].includes(authConnRow.connection_status)) {
    criticalProblems.push(
      `وضعیت اتصال حساب نویسنده دنتالفای در حالت «${authConnRow.connection_status}» قرار دارد${authConnRow.last_error_message ? `: ${authConnRow.last_error_message}` : ""}.`
    );
    recommendedActions.push("به بخش «اتصال حساب نویسنده» مراجعه کرده و اتصال مجدد (Reconnect) یا بروزرسانی رمز عبور را انجام دهید.");
  }

  if (loginFailures > 0 || sessionExpirations > 0) {
    if (loginFailures >= 2) {
      criticalProblems.push(`تعداد ${loginFailures} خطای ناموفق ورود نویسنده در هفته اخیر رخ داده است.`);
    }
    recommendedActions.push("صحت ایمیل و رمز عبور حساب نویسنده در dentalfy.ir و دسترسی نقش author/editor/admin را بررسی کنید.");
  }

  if (failedRunsCount > 0 && totalJobs > 0 && failedRunsCount / totalJobs >= 0.3) {
    criticalProblems.push(`نرخ خطای اجراهای ربات بالا است (${failedRunsCount} از ${totalJobs} اجرا ناموفق).`);
    recommendedActions.push("در بخش «مدیریت صف و خطاهای ناموفق» جاب‌های متوقف را از آخرین Checkpoint دوباره اجرا کنید.");
  }

  if (totalFailoverEvents >= 3) {
    criticalProblems.push(`تعداد ${totalFailoverEvents} رویداد خطای سهمیه/تغییر مدل (Failover) ثبت شده است.`);
    recommendedActions.push("مدل‌های پشتیبان رایگان بیشتری (مانند Groq، OpenRouter یا Cerebras) به زنجیره اولویت مدل‌ها اضافه کنید.");
  }

  if (recommendedActions.length === 0) {
    recommendedActions.push("عملکرد ربات در این بازه پایدار بوده و خطای ساختاری نیازمند مداخله فوری مشاهده نشده است.");
  }

  const summary: WeeklyReportSummary = {
    periodStartUtc: startIso,
    periodEndUtc: endIso,
    periodLabel: period.periodLabel,
    timezone: period.timezone,
    totalBotExecutions: totalJobs,
    articlesGeneratedCount,
    articlesSubmittedCount,
    articlesPublishedCount,
    draftsSavedCount,
    pendingReviewCount,
    failedRunsCount,
    aiProviderUsage: usageRows.results.map((r) => ({
      providerId: r.providerId,
      providerName: r.providerName,
      requests: Number(r.requests || 0),
      totalTokens: Number(r.totalTokens || 0),
      estimatedCostUsd: Number(r.estimatedCostUsd || 0),
      failures: Number(r.failures || 0),
    })),
    modelFallbacksAndFailures: {
      totalFailoverEvents,
      byCategory: failoverByCategory,
      details: quotaRows.results.map((q) => ({
        providerId: q.providerId,
        modelId: q.modelId,
        failureCategory: q.failureCategory,
        fallbackProviderId: q.fallbackProviderId,
        fallbackModelId: q.fallbackModelId,
        eventuallySucceeded: Boolean(q.eventuallySucceeded),
        count: Number(q.cnt || 0),
      })),
    },
    duplicatesDetectedAndSkipped,
    authFailuresAndExpirations: {
      loginFailures,
      sessionExpirations,
      totalAuthErrors,
    },
    scheduledJobsSummary: {
      totalScheduledDispatched: Number(jobsStats?.scheduledJobs || 0),
      manualJobsDispatched: Number(jobsStats?.manualJobs || 0),
      completedJobs,
      failedJobs,
      waitingForProviderJobs: Number(jobsStats?.waitingJobs || 0),
      avgGenerationDurationMs: Math.round(Number(activityMetrics?.avgGenMs || 0)),
    },
    mostFrequentErrors: frequentErrRows.results.map((e) => ({
      errorCode: e.errorCode,
      category: e.category,
      messageSample: e.messageSample,
      count: Number(e.cnt || 0),
      lastOccurredAt: e.lastOccurredAt,
    })),
    criticalProblemsRequiringAttention: criticalProblems,
    recommendedCorrectiveActions: recommendedActions,
    activityTotalsBySeverity,
  };

  const markdownReport = renderWeeklyMarkdown(summary, opts.triggerType);
  const reportId = `wrep-${now.getTime()}-${crypto.randomUUID().slice(0, 8)}`;
  const generatedAtUtc = now.toISOString();

  await db
    .prepare(
      `INSERT INTO weekly_reports (
         id, period_start_utc, period_end_utc, period_label, timezone,
         generated_at_utc, trigger_type, status, summary_json, markdown_report
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)
       ON CONFLICT(period_start_utc, period_end_utc) DO UPDATE SET
         generated_at_utc = excluded.generated_at_utc,
         trigger_type = excluded.trigger_type,
         summary_json = excluded.summary_json,
         markdown_report = excluded.markdown_report`
    )
    .bind(
      reportId,
      startIso,
      endIso,
      period.periodLabel,
      period.timezone,
      generatedAtUtc,
      opts.triggerType,
      JSON.stringify(summary),
      markdownReport
    )
    .run();

  const savedRow = (await db
    .prepare("SELECT * FROM weekly_reports WHERE period_start_utc = ? AND period_end_utc = ? LIMIT 1")
    .bind(startIso, endIso)
    .first<WeeklyReportRecord>())!;

  const nextRunIso = computeNextWeeklyReportRunIso(settings, now);
  await db
    .prepare(
      `UPDATE weekly_report_settings
       SET last_generated_at = ?, next_run_at = ?, updated_at = datetime('now')
       WHERE id = 'default'`
    )
    .bind(generatedAtUtc, nextRunIso)
    .run();

  await recordActivityLog(db, {
    severity: "SUCCESS",
    category: "reporting",
    action: "weekly_report_generated",
    description: `گزارش هفتگی عملکرد ربات برای بازه «${period.periodLabel}» تولید و ذخیره شد.`,
    status: "success",
    timezone: period.timezone,
    details: {
      reportId: savedRow.id,
      triggerType: opts.triggerType,
      totalExecutions: summary.totalBotExecutions,
      failedRuns: summary.failedRunsCount,
    },
  });

  if (opts.runLogCleanup) {
    const cleanup = await cleanupExpiredLogs(db, settings.retention_days, now);
    const totalDeleted =
      cleanup.deletedActivityLogs +
      cleanup.deletedErrorLogs +
      cleanup.deletedJobLogs +
      cleanup.deletedAuditEvents;
    if (totalDeleted > 0) {
      await recordActivityLog(db, {
        severity: "INFO",
        category: "system",
        action: "log_retention_cleanup",
        description: `پاکسازی خودکار لاگ‌های قدیمی‌تر از ${settings.retention_days} روز انجام شد (گزارش‌های هفتگی حفظ شدند).`,
        status: "success",
        details: cleanup,
      });
    }
  }

  return { report: savedRow, summary };
}

export async function evaluateWeeklyReportCron(
  db: D1DatabaseLike,
  nowUtc = new Date()
): Promise<{ generated: boolean; reason: string; reportId?: string }> {
  const settings = await getWeeklyReportSettings(db);
  const check = shouldRunWeeklyReportAt(settings, nowUtc);
  if (!check.due || !check.scheduledAnchorUtc) {
    return { generated: false, reason: check.reason };
  }

  const period = computeWeeklyPeriodWindow(check.scheduledAnchorUtc, settings.timezone, {
    alignToLocalTime: settings.report_time,
  });

  const existing = await db
    .prepare("SELECT id FROM weekly_reports WHERE period_start_utc = ? AND period_end_utc = ?")
    .bind(period.periodStartUtc, period.periodEndUtc)
    .first<{ id: string }>();

  if (existing) {
    return { generated: false, reason: "Weekly report for this period already exists", reportId: existing.id };
  }

  const { report } = await generateWeeklyReport(db, {
    triggerType: "scheduled",
    now: nowUtc,
    periodStartUtc: period.periodStartUtc,
    periodEndUtc: period.periodEndUtc,
    runLogCleanup: true,
  });

  return { generated: true, reason: check.reason, reportId: report.id };
}
