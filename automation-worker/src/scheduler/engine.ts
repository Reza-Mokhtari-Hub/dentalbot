import type { D1DatabaseLike, ScheduleMode } from "../types.ts";

export interface ScheduleSettingsRow {
  is_enabled: number;
  is_paused: number;
  free_only_mode: number;
  allow_paid_fallback: number;
  daily_article_limit: number;
  weekly_article_limit: number;
  monthly_article_limit: number;
  max_concurrent_jobs: number;
  min_hours_between_articles: number;
  schedule_mode: ScheduleMode;
  daily_count: number;
  interval_value: number;
  interval_unit: "hours" | "days";
  weekly_days_json: string;
  posting_times_json: string;
  custom_windows_json: string;
  timezone: string;
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  active_days_json: string;
  missed_job_policy: "skip" | "run_once" | "require_approval";
  skip_next_run: number;
  next_run_at: string | null;
  last_run_at: string | null;
}

export interface LocalZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sun .. 6 = Sat
  dateStr: string; // YYYY-MM-DD
  timeStr: string; // HH:MM
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Converts a UTC Date into exact local calendar parts for any IANA timezone (DST-aware).
 */
export function getZonedParts(date: Date, timeZone: string): LocalZonedParts {
  const safeTz = isValidIanaTimezone(timeZone) ? timeZone : "UTC";
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });

  const parts = fmt.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour === "24" ? "0" : map.hour);
  const minute = Number(map.minute);
  const weekday = WEEKDAY_MAP[map.weekday] ?? 0;

  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday,
    dateStr: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    timeStr: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

export function isValidIanaTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function isWithinQuietHours(timeStr: string, start: string | null, end: string | null): boolean {
  if (!start || !end) return false;
  const toMin = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const cur = toMin(timeStr);
  const s = toMin(start);
  const e = toMin(end);
  if (s === e) return false;
  if (s < e) {
    return cur >= s && cur < e;
  }
  // Overnight quiet window e.g. 23:00 -> 06:00
  return cur >= s || cur < e;
}

function parseJsonArray<T>(raw: string, fallback: T[]): T[] {
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p : fallback;
  } catch {
    return fallback;
  }
}

export interface ScheduleEvaluation {
  shouldDispatch: boolean;
  reason: string;
  missedDetected: boolean;
  nextRunAtIso: string | null;
  localTime: LocalZonedParts;
  dispatchSlotKey: string;
}

/**
 * Evaluates whether the automation scheduler should dispatch an article job right now.
 * Handles Daily, Interval, Weekly, and Custom window modes with IANA DST awareness,
 * quiet hours, active days, min interval, missed-job catch-up policy, and idempotent slot keys.
 */
export function evaluateScheduleAt(
  settings: ScheduleSettingsRow,
  now: Date,
  counts: {
    todayCount: number;
    weekCount: number;
    monthCount: number;
    activeJobsCount: number;
  }
): ScheduleEvaluation {
  const local = getZonedParts(now, settings.timezone || "Asia/Tehran");
  const activeDays = parseJsonArray<number>(settings.active_days_json, [0, 1, 2, 3, 4, 5, 6]);
  const postingTimes = parseJsonArray<string>(settings.posting_times_json, ["09:00"]).sort();
  const weeklyDays = parseJsonArray<number>(settings.weekly_days_json, [1, 3, 5]);
  const customWindows = parseJsonArray<{ start: string; end: string }>(settings.custom_windows_json, []);

  const slotKey = `${local.dateStr}_${local.timeStr.slice(0, 4)}0`;

  if (!settings.is_enabled) {
    return { shouldDispatch: false, reason: "Automation disabled", missedDetected: false, nextRunAtIso: settings.next_run_at, localTime: local, dispatchSlotKey: slotKey };
  }
  if (settings.is_paused) {
    return { shouldDispatch: false, reason: "Automation paused", missedDetected: false, nextRunAtIso: settings.next_run_at, localTime: local, dispatchSlotKey: slotKey };
  }
  if (counts.activeJobsCount >= settings.max_concurrent_jobs) {
    return { shouldDispatch: false, reason: "Max concurrent jobs reached", missedDetected: false, nextRunAtIso: settings.next_run_at, localTime: local, dispatchSlotKey: slotKey };
  }
  if (counts.todayCount >= settings.daily_article_limit) {
    return { shouldDispatch: false, reason: "Daily article limit reached", missedDetected: false, nextRunAtIso: settings.next_run_at, localTime: local, dispatchSlotKey: slotKey };
  }
  if (counts.weekCount >= settings.weekly_article_limit) {
    return { shouldDispatch: false, reason: "Weekly article limit reached", missedDetected: false, nextRunAtIso: settings.next_run_at, localTime: local, dispatchSlotKey: slotKey };
  }
  if (counts.monthCount >= settings.monthly_article_limit) {
    return { shouldDispatch: false, reason: "Monthly article limit reached", missedDetected: false, nextRunAtIso: settings.next_run_at, localTime: local, dispatchSlotKey: slotKey };
  }
  if (!activeDays.includes(local.weekday)) {
    return { shouldDispatch: false, reason: "Inactive day of week", missedDetected: false, nextRunAtIso: settings.next_run_at, localTime: local, dispatchSlotKey: slotKey };
  }
  if (isWithinQuietHours(local.timeStr, settings.quiet_hours_start, settings.quiet_hours_end)) {
    return { shouldDispatch: false, reason: "Within quiet hours", missedDetected: false, nextRunAtIso: settings.next_run_at, localTime: local, dispatchSlotKey: slotKey };
  }

  // Enforce minimum hours between articles
  if (settings.last_run_at && settings.min_hours_between_articles > 0) {
    const elapsedHrs = (now.getTime() - Date.parse(settings.last_run_at)) / 3600_000;
    if (elapsedHrs >= 0 && elapsedHrs < settings.min_hours_between_articles) {
      return {
        shouldDispatch: false,
        reason: `Minimum ${settings.min_hours_between_articles}h interval between articles not yet elapsed`,
        missedDetected: false,
        nextRunAtIso: settings.next_run_at,
        localTime: local,
        dispatchSlotKey: slotKey,
      };
    }
  }

  // Missed job detection via next_run_at
  const missedDetected = Boolean(
    settings.next_run_at && now.getTime() - Date.parse(settings.next_run_at) > 35 * 60_000
  );
  if (missedDetected && settings.missed_job_policy === "require_approval") {
    return {
      shouldDispatch: false,
      reason: "Missed scheduled run requires administrator approval",
      missedDetected: true,
      nextRunAtIso: settings.next_run_at,
      localTime: local,
      dispatchSlotKey: slotKey,
    };
  }

  const nowMin = local.hour * 60 + local.minute;
  const toMin = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  };

  let dueByMode = false;
  let modeReason = "";

  if (settings.schedule_mode === "interval") {
    const stepMs =
      settings.interval_unit === "days"
        ? settings.interval_value * 86400_000
        : settings.interval_value * 3600_000;
    if (!settings.last_run_at || now.getTime() - Date.parse(settings.last_run_at) >= stepMs) {
      dueByMode = true;
      modeReason = `Interval ${settings.interval_value} ${settings.interval_unit} elapsed`;
    }
  } else if (settings.schedule_mode === "weekly") {
    if (weeklyDays.includes(local.weekday) && counts.todayCount < settings.daily_count) {
      const matchedTime = postingTimes.find((t) => Math.abs(nowMin - toMin(t)) <= 14);
      if (matchedTime) {
        dueByMode = true;
        modeReason = `Weekly posting window matched (${matchedTime})`;
      } else if (missedDetected && settings.missed_job_policy === "run_once") {
        dueByMode = true;
        modeReason = "Catch-up run_once for missed weekly slot";
      }
    }
  } else if (settings.schedule_mode === "custom") {
    if (counts.todayCount < settings.daily_count) {
      const inWindow = customWindows.some((w) => nowMin >= toMin(w.start) && nowMin <= toMin(w.end));
      if (inWindow) {
        dueByMode = true;
        modeReason = "Custom time window matched";
      }
    }
  } else {
    // Daily mode
    if (counts.todayCount < settings.daily_count) {
      const matchedTime = postingTimes.find((t) => Math.abs(nowMin - toMin(t)) <= 14);
      if (matchedTime) {
        dueByMode = true;
        modeReason = `Daily posting time matched (${matchedTime})`;
      } else if (missedDetected && settings.missed_job_policy === "run_once") {
        dueByMode = true;
        modeReason = "Catch-up run_once for missed daily slot";
      }
    }
  }

  if (!dueByMode) {
    return {
      shouldDispatch: false,
      reason: modeReason || "Outside scheduled execution window",
      missedDetected,
      nextRunAtIso: settings.next_run_at,
      localTime: local,
      dispatchSlotKey: slotKey,
    };
  }

  if (settings.skip_next_run) {
    return {
      shouldDispatch: false,
      reason: "Skipped next run by administrator flag",
      missedDetected,
      nextRunAtIso: computeNextScheduledRunIso(settings, new Date(now.getTime() + 16 * 60_000)),
      localTime: local,
      dispatchSlotKey: slotKey,
    };
  }

  return {
    shouldDispatch: true,
    reason: modeReason,
    missedDetected,
    nextRunAtIso: computeNextScheduledRunIso(settings, new Date(now.getTime() + 16 * 60_000)),
    localTime: local,
    dispatchSlotKey: slotKey,
  };
}

export function computeNextScheduledRunIso(settings: ScheduleSettingsRow, fromDate = new Date()): string {
  if (settings.schedule_mode === "interval") {
    const stepMs =
      settings.interval_unit === "days"
        ? Math.max(1, settings.interval_value) * 86400_000
        : Math.max(1, settings.interval_value) * 3600_000;
    const base = settings.last_run_at ? Math.max(fromDate.getTime(), Date.parse(settings.last_run_at) + stepMs) : fromDate.getTime() + stepMs;
    return new Date(base).toISOString();
  }

  const postingTimes = parseJsonArray<string>(settings.posting_times_json, ["09:00"]).sort();
  const targetTime = postingTimes[0] || "09:00";
  const [targetH, targetM] = targetTime.split(":").map(Number);

  // Scan forward in 15-minute increments up to 8 days to respect DST and active/weekly days
  const weeklyDays = parseJsonArray<number>(settings.weekly_days_json, [1, 3, 5]);
  const activeDays = parseJsonArray<number>(settings.active_days_json, [0, 1, 2, 3, 4, 5, 6]);

  for (let mins = 15; mins <= 8 * 24 * 60; mins += 15) {
    const probe = new Date(fromDate.getTime() + mins * 60_000);
    const z = getZonedParts(probe, settings.timezone || "Asia/Tehran");
    if (!activeDays.includes(z.weekday)) continue;
    if (settings.schedule_mode === "weekly" && !weeklyDays.includes(z.weekday)) continue;
    if (isWithinQuietHours(z.timeStr, settings.quiet_hours_start, settings.quiet_hours_end)) continue;

    for (const pt of postingTimes) {
      const [ph, pm] = pt.split(":").map(Number);
      if (z.hour === (ph ?? targetH) && Math.abs(z.minute - (pm ?? targetM)) <= 14) {
        return probe.toISOString();
      }
    }
  }
  return new Date(fromDate.getTime() + 86400_000).toISOString();
}

export async function getScheduleCounts(db: D1DatabaseLike, now = new Date()) {
  const dayStart = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const weekStart = new Date(now.getTime() - 7 * 86400_000).toISOString();
  const monthStart = new Date(now.getTime() - 30 * 86400_000).toISOString();

  const [dRow, wRow, mRow, activeRow] = await Promise.all([
    db.prepare("SELECT COUNT(*) as cnt FROM article_jobs WHERE created_at >= ? AND status NOT IN ('cancelled','failed','failed_quality_threshold','submission_failed','submission_verification_failed')").bind(dayStart).first<{ cnt: number }>(),
    db.prepare("SELECT COUNT(*) as cnt FROM article_jobs WHERE created_at >= ? AND status NOT IN ('cancelled','failed','failed_quality_threshold','submission_failed','submission_verification_failed')").bind(weekStart).first<{ cnt: number }>(),
    db.prepare("SELECT COUNT(*) as cnt FROM article_jobs WHERE created_at >= ? AND status NOT IN ('cancelled','failed','failed_quality_threshold','submission_failed','submission_verification_failed')").bind(monthStart).first<{ cnt: number }>(),
    db.prepare("SELECT COUNT(*) as cnt FROM article_jobs WHERE status IN ('starting','planning','researching','outlining','writing','reviewing','revising','checking_references','checking_duplicates','evaluating_quality','submitting')").first<{ cnt: number }>(),
  ]);

  return {
    todayCount: Number(dRow?.cnt || 0),
    weekCount: Number(wRow?.cnt || 0),
    monthCount: Number(mRow?.cnt || 0),
    activeJobsCount: Number(activeRow?.cnt || 0),
  };
}
