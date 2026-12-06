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

const PERSIAN_ARABIC_DIGITS: Record<string, string> = {
  "۰": "0",
  "۱": "1",
  "۲": "2",
  "۳": "3",
  "۴": "4",
  "۵": "5",
  "۶": "6",
  "۷": "7",
  "۸": "8",
  "۹": "9",
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
};

export function toAsciiDigits(raw: string): string {
  return String(raw || "").replace(/[۰-۹٠-٩]/g, (ch) => PERSIAN_ARABIC_DIGITS[ch] ?? ch);
}

export function timeToMinutes(t: string): number {
  const norm = normalizeTimeStr(t);
  if (!norm) return 0;
  const [h, m] = norm.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Normalizes any time string (including Persian/Arabic digits, single-digit hours like "9:00")
 * into strict 24h "HH:MM" format, or returns null if invalid.
 */
export function normalizeTimeStr(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const ascii = toAsciiDigits(String(raw)).trim();
  if (!ascii) return null;
  const match = /^(\d{1,2})\s*[:：.]\s*(\d{1,2})$/.exec(ascii);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * Normalizes, deduplicates, and chronologically sorts posting times.
 */
export function normalizePostingTimes(input: unknown, fallback: string[] = []): string[] {
  const rawList: unknown[] = Array.isArray(input)
    ? input
    : typeof input === "string"
    ? toAsciiDigits(input)
        .split(/[,،؛;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const unique = new Set<string>();
  for (const item of rawList) {
    const norm = normalizeTimeStr(item);
    if (norm) unique.add(norm);
  }
  if (unique.size === 0) {
    return [...fallback];
  }
  return Array.from(unique).sort((a, b) => timeToMinutes(a) - timeToMinutes(b));
}

export function normalizeCustomWindows(
  input: unknown,
  fallback: Array<{ start: string; end: string }> = []
): Array<{ start: string; end: string }> {
  if (!Array.isArray(input)) return [...fallback];
  const out: Array<{ start: string; end: string }> = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const start = normalizeTimeStr(rec.start);
    const end = normalizeTimeStr(rec.end);
    if (!start || !end || start === end) continue;
    const key = `${start}-${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ start, end });
  }
  if (out.length === 0) return [...fallback];
  return out.sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
}

export function normalizeWeekdayArray(input: unknown, fallback: number[]): number[] {
  if (!Array.isArray(input)) return [...fallback];
  const unique = new Set<number>();
  for (const item of input) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 0 && n <= 6) {
      unique.add(n);
    }
  }
  if (unique.size === 0) return [...fallback];
  return Array.from(unique).sort((a, b) => a - b);
}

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

function addCalendarDays(year: number, month: number, day: number, deltaDays: number): {
  year: number;
  month: number;
  day: number;
} {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0, 0));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

/**
 * Converts an exact local calendar date + wall-clock (hour:minute:00.000) in any IANA timezone
 * into the exact UTC Date instant (DST-aware and accurate for half-hour offsets like Asia/Tehran).
 */
export function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const safeTz = isValidIanaTimezone(timeZone) ? timeZone : "UTC";
  const targetUtcEquivalent = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetUtcEquivalent;

  for (let i = 0; i < 3; i++) {
    const parts = getZonedParts(new Date(guess), safeTz);
    const actualUtcEquivalent = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
    const diff = targetUtcEquivalent - actualUtcEquivalent;
    if (diff === 0) break;
    guess += diff;
  }

  return new Date(guess);
}

export function isWithinQuietHours(timeStr: string, start: string | null, end: string | null): boolean {
  const normStart = normalizeTimeStr(start);
  const normEnd = normalizeTimeStr(end);
  const normCur = normalizeTimeStr(timeStr);
  if (!normStart || !normEnd || !normCur) return false;
  const cur = timeToMinutes(normCur);
  const s = timeToMinutes(normStart);
  const e = timeToMinutes(normEnd);
  if (s === e) return false;
  if (s < e) {
    return cur >= s && cur < e;
  }
  // Overnight quiet window e.g. 23:00 -> 06:00
  return cur >= s || cur < e;
}

function isMinuteWithinCustomWindow(minOfDay: number, startStr: string, endStr: string): boolean {
  const s = timeToMinutes(startStr);
  const e = timeToMinutes(endStr);
  if (s === e) return false;
  if (s < e) {
    return minOfDay >= s && minOfDay <= e;
  }
  // Overnight custom window
  return minOfDay >= s || minOfDay <= e;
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

const MATCH_WINDOW_MS = 15 * 60_000;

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
    dispatchedSlotKeys?: Set<string> | string[];
  }
): ScheduleEvaluation {
  const tz = isValidIanaTimezone(settings.timezone || "Asia/Tehran") ? settings.timezone || "Asia/Tehran" : "UTC";
  const local = getZonedParts(now, tz);
  const activeDays = normalizeWeekdayArray(parseJsonArray<number>(settings.active_days_json, [0, 1, 2, 3, 4, 5, 6]), [
    0, 1, 2, 3, 4, 5, 6,
  ]);
  const postingTimes = normalizePostingTimes(parseJsonArray<string>(settings.posting_times_json, ["09:00"]), ["09:00"]);
  const weeklyDays = normalizeWeekdayArray(parseJsonArray<number>(settings.weekly_days_json, [1, 3, 5]), [1, 3, 5]);
  const customWindows = normalizeCustomWindows(
    parseJsonArray<{ start: string; end: string }>(settings.custom_windows_json, []),
    []
  );

  const dispatchedSet = new Set<string>();
  if (counts.dispatchedSlotKeys) {
    for (const rawKey of counts.dispatchedSlotKeys) {
      const k = String(rawKey).replace(/^cron:/, "");
      dispatchedSet.add(k);
    }
  }

  const defaultSlotKey = `${local.dateStr}_${local.timeStr.slice(0, 4)}0`;
  const parsedNextRun = settings.next_run_at ? Date.parse(settings.next_run_at) : NaN;
  const staleNextRun = !settings.next_run_at || Number.isNaN(parsedNextRun) || parsedNextRun < now.getTime() - MATCH_WINDOW_MS;
  const refreshedNextRunIso = () =>
    computeNextScheduledRunIso(settings, now, {
      skipToday: counts.todayCount >= settings.daily_article_limit,
    });

  if (!settings.is_enabled) {
    return {
      shouldDispatch: false,
      reason: "Automation disabled",
      missedDetected: false,
      nextRunAtIso: settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }
  if (settings.is_paused) {
    return {
      shouldDispatch: false,
      reason: "Automation paused",
      missedDetected: false,
      nextRunAtIso: settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }
  if (counts.activeJobsCount >= settings.max_concurrent_jobs) {
    return {
      shouldDispatch: false,
      reason: "Max concurrent jobs reached",
      missedDetected: false,
      nextRunAtIso: staleNextRun ? refreshedNextRunIso() : settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }
  if (counts.todayCount >= settings.daily_article_limit) {
    return {
      shouldDispatch: false,
      reason: "Daily article limit reached",
      missedDetected: false,
      nextRunAtIso: staleNextRun ? refreshedNextRunIso() : settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }
  if (counts.weekCount >= settings.weekly_article_limit) {
    return {
      shouldDispatch: false,
      reason: "Weekly article limit reached",
      missedDetected: false,
      nextRunAtIso: staleNextRun ? refreshedNextRunIso() : settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }
  if (counts.monthCount >= settings.monthly_article_limit) {
    return {
      shouldDispatch: false,
      reason: "Monthly article limit reached",
      missedDetected: false,
      nextRunAtIso: staleNextRun ? refreshedNextRunIso() : settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }
  if (!activeDays.includes(local.weekday)) {
    return {
      shouldDispatch: false,
      reason: "Inactive day of week",
      missedDetected: false,
      nextRunAtIso: staleNextRun ? refreshedNextRunIso() : settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }
  if (isWithinQuietHours(local.timeStr, settings.quiet_hours_start, settings.quiet_hours_end)) {
    return {
      shouldDispatch: false,
      reason: "Within quiet hours",
      missedDetected: false,
      nextRunAtIso: staleNextRun ? refreshedNextRunIso() : settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }

  // Enforce minimum hours between articles
  if (settings.last_run_at && settings.min_hours_between_articles > 0) {
    const lastMs = Date.parse(settings.last_run_at);
    const elapsedHrs = Number.isNaN(lastMs) ? Infinity : (now.getTime() - lastMs) / 3600_000;
    if (elapsedHrs >= 0 && elapsedHrs < settings.min_hours_between_articles) {
      return {
        shouldDispatch: false,
        reason: `Minimum ${settings.min_hours_between_articles}h interval between articles not yet elapsed`,
        missedDetected: false,
        nextRunAtIso: staleNextRun ? refreshedNextRunIso() : settings.next_run_at,
        localTime: local,
        dispatchSlotKey: defaultSlotKey,
      };
    }
  }

  // Missed job detection via next_run_at
  const missedDetected = Boolean(
    settings.next_run_at && !Number.isNaN(parsedNextRun) && now.getTime() - parsedNextRun > 35 * 60_000
  );
  if (missedDetected && settings.missed_job_policy === "require_approval") {
    return {
      shouldDispatch: false,
      reason: "Missed scheduled run requires administrator approval",
      missedDetected: true,
      nextRunAtIso: settings.next_run_at,
      localTime: local,
      dispatchSlotKey: defaultSlotKey,
    };
  }

  const nowMin = local.hour * 60 + local.minute;
  const effectiveDailyTarget =
    settings.schedule_mode === "custom"
      ? Math.max(1, Number(settings.daily_count || 1))
      : Math.max(Number(settings.daily_count || 1), postingTimes.length);

  const canCatchUpToday = (() => {
    if (!missedDetected || settings.missed_job_policy !== "run_once" || Number.isNaN(parsedNextRun)) return false;
    const ageMs = now.getTime() - parsedNextRun;
    if (ageMs <= 35 * 60_000 || ageMs > 4 * 3600_000) return false;
    const missedLocal = getZonedParts(new Date(parsedNextRun), tz);
    if (missedLocal.dateStr !== local.dateStr) return false;
    const nextUpcomingMs = Date.parse(computeNextScheduledRunIso(settings, now));
    const minProtectedMs = Math.max(60 * 60_000, Math.max(0, Number(settings.min_hours_between_articles || 0)) * 3600_000);
    if (!Number.isNaN(nextUpcomingMs) && nextUpcomingMs - now.getTime() <= minProtectedMs) {
      return false;
    }
    return true;
  })();

  let dueByMode = false;
  let modeReason = "";
  let resolvedSlotKey = defaultSlotKey;

  const findDuePostingSlot = (requireWeeklyMatch: boolean): { time: string; slotKey: string; diffMs: number } | null => {
    const candidates: Array<{ time: string; slotKey: string; diffMs: number }> = [];
    const dayOffsets = nowMin < 15 ? [-1, 0] : [0];

    for (const dayOffset of dayOffsets) {
      const cal = addCalendarDays(local.year, local.month, local.day, dayOffset);
      const dayNoonParts = getZonedParts(zonedDateTimeToUtc(cal.year, cal.month, cal.day, 12, 0, tz), tz);
      if (!activeDays.includes(dayNoonParts.weekday)) continue;
      if (requireWeeklyMatch && !weeklyDays.includes(dayNoonParts.weekday)) continue;

      for (const pt of postingTimes) {
        if (isWithinQuietHours(pt, settings.quiet_hours_start, settings.quiet_hours_end)) continue;
        const [ph, pm] = pt.split(":").map(Number);
        const slotUtc = zonedDateTimeToUtc(cal.year, cal.month, cal.day, ph, pm, tz);
        const diffMs = now.getTime() - slotUtc.getTime();
        // Fire strictly AT or AFTER the scheduled minute within a 15-minute execution window
        if (diffMs >= 0 && diffMs < MATCH_WINDOW_MS) {
          const slotKey = `${dayNoonParts.dateStr}_${pt}`;
          if (!dispatchedSet.has(slotKey)) {
            candidates.push({ time: pt, slotKey, diffMs });
          }
        }
      }
    }

    if (candidates.length === 0) return null;
    // Prefer the most recently started un-dispatched slot
    candidates.sort((a, b) => a.diffMs - b.diffMs);
    return candidates[0];
  };

  if (settings.schedule_mode === "interval") {
    const stepMs =
      settings.interval_unit === "days"
        ? Math.max(1, settings.interval_value) * 86400_000
        : Math.max(1, settings.interval_value) * 3600_000;
    const lastMs = settings.last_run_at ? Date.parse(settings.last_run_at) : NaN;
    if (!settings.last_run_at || Number.isNaN(lastMs) || now.getTime() - lastMs >= stepMs) {
      dueByMode = true;
      modeReason = `Interval ${settings.interval_value} ${settings.interval_unit} elapsed`;
      resolvedSlotKey = `${local.dateStr}_interval_${local.timeStr}`;
    }
  } else if (settings.schedule_mode === "weekly") {
    if (weeklyDays.includes(local.weekday) && counts.todayCount < effectiveDailyTarget) {
      const matched = findDuePostingSlot(true);
      if (matched) {
        dueByMode = true;
        modeReason = `Weekly posting window matched (${matched.time})`;
        resolvedSlotKey = matched.slotKey;
      } else if (canCatchUpToday) {
        const catchupKey = `${local.dateStr}_catchup_${settings.next_run_at || local.timeStr}`;
        if (!dispatchedSet.has(catchupKey)) {
          dueByMode = true;
          modeReason = "Catch-up run_once for missed weekly slot";
          resolvedSlotKey = catchupKey;
        }
      }
    }
  } else if (settings.schedule_mode === "custom") {
    if (counts.todayCount < effectiveDailyTarget) {
      const matchedWin = customWindows.find((w) => isMinuteWithinCustomWindow(nowMin, w.start, w.end));
      if (matchedWin) {
        const slotKey = `${local.dateStr}_custom_${matchedWin.start}_${counts.todayCount + 1}`;
        if (!dispatchedSet.has(slotKey)) {
          dueByMode = true;
          modeReason = `Custom time window matched (${matchedWin.start}-${matchedWin.end})`;
          resolvedSlotKey = slotKey;
        }
      }
    }
  } else {
    // Daily mode
    if (counts.todayCount < effectiveDailyTarget) {
      const matched = findDuePostingSlot(false);
      if (matched) {
        dueByMode = true;
        modeReason = `Daily posting time matched (${matched.time})`;
        resolvedSlotKey = matched.slotKey;
      } else if (canCatchUpToday) {
        const catchupKey = `${local.dateStr}_catchup_${settings.next_run_at || local.timeStr}`;
        if (!dispatchedSet.has(catchupKey)) {
          dueByMode = true;
          modeReason = "Catch-up run_once for missed daily slot";
          resolvedSlotKey = catchupKey;
        }
      }
    }
  }

  if (!dueByMode) {
    return {
      shouldDispatch: false,
      reason: modeReason || "Outside scheduled execution window",
      missedDetected,
      nextRunAtIso: staleNextRun ? refreshedNextRunIso() : settings.next_run_at,
      localTime: local,
      dispatchSlotKey: resolvedSlotKey,
    };
  }

  const simulatedAfterRun: ScheduleSettingsRow = {
    ...settings,
    last_run_at: now.toISOString(),
  };
  const nextAfterNow = computeNextScheduledRunIso(simulatedAfterRun, new Date(now.getTime() + 60_000), {
    skipToday: counts.todayCount + 1 >= settings.daily_article_limit,
  });

  if (settings.skip_next_run) {
    return {
      shouldDispatch: false,
      reason: "Skipped next run by administrator flag",
      missedDetected,
      nextRunAtIso: computeNextScheduledRunIso(settings, new Date(now.getTime() + MATCH_WINDOW_MS)),
      localTime: local,
      dispatchSlotKey: resolvedSlotKey,
    };
  }

  return {
    shouldDispatch: true,
    reason: modeReason,
    missedDetected,
    nextRunAtIso: nextAfterNow,
    localTime: local,
    dispatchSlotKey: resolvedSlotKey,
  };
}

function advanceOutOfBlockedPeriod(candidate: Date, settings: ScheduleSettingsRow, tz: string): Date {
  const activeDays = normalizeWeekdayArray(parseJsonArray<number>(settings.active_days_json, [0, 1, 2, 3, 4, 5, 6]), [
    0, 1, 2, 3, 4, 5, 6,
  ]);
  let probe = new Date(candidate.getTime());
  for (let i = 0; i < 7 * 24 * 4; i++) {
    const z = getZonedParts(probe, tz);
    if (activeDays.includes(z.weekday) && !isWithinQuietHours(z.timeStr, settings.quiet_hours_start, settings.quiet_hours_end)) {
      return probe;
    }
    probe = new Date(probe.getTime() + 15 * 60_000);
  }
  return candidate;
}

export function computeNextScheduledRunIso(
  settings: ScheduleSettingsRow,
  fromDate = new Date(),
  options?: { skipToday?: boolean }
): string {
  const tz = isValidIanaTimezone(settings.timezone || "Asia/Tehran") ? settings.timezone || "Asia/Tehran" : "UTC";

  if (settings.schedule_mode === "interval") {
    const stepMs =
      settings.interval_unit === "days"
        ? Math.max(1, settings.interval_value) * 86400_000
        : Math.max(1, settings.interval_value) * 3600_000;
    const minGapMs = Math.max(0, Number(settings.min_hours_between_articles || 0)) * 3600_000;
    const effectiveStepMs = Math.max(stepMs, minGapMs);
    const lastMs = settings.last_run_at ? Date.parse(settings.last_run_at) : NaN;
    const baseMs =
      settings.last_run_at && !Number.isNaN(lastMs)
        ? Math.max(fromDate.getTime(), lastMs + effectiveStepMs)
        : fromDate.getTime() + stepMs;
    return advanceOutOfBlockedPeriod(new Date(baseMs), settings, tz).toISOString();
  }

  const activeDays = normalizeWeekdayArray(parseJsonArray<number>(settings.active_days_json, [0, 1, 2, 3, 4, 5, 6]), [
    0, 1, 2, 3, 4, 5, 6,
  ]);
  const weeklyDays = normalizeWeekdayArray(parseJsonArray<number>(settings.weekly_days_json, [1, 3, 5]), [1, 3, 5]);
  const minGapMs = Math.max(0, Number(settings.min_hours_between_articles || 0)) * 3600_000;
  const lastRunMs = settings.last_run_at ? Date.parse(settings.last_run_at) : NaN;
  const minAllowedMs = settings.last_run_at && !Number.isNaN(lastRunMs) && minGapMs > 0 ? lastRunMs + minGapMs : 0;

  const fromLocal = getZonedParts(fromDate, tz);
  const startDayOffset = options?.skipToday ? 1 : 0;

  if (settings.schedule_mode === "custom") {
    const customWindows = normalizeCustomWindows(
      parseJsonArray<{ start: string; end: string }>(settings.custom_windows_json, []),
      []
    );
    if (customWindows.length > 0) {
      for (let dayOffset = startDayOffset; dayOffset <= 14; dayOffset++) {
        const cal = addCalendarDays(fromLocal.year, fromLocal.month, fromLocal.day, dayOffset);
        const noonParts = getZonedParts(zonedDateTimeToUtc(cal.year, cal.month, cal.day, 12, 0, tz), tz);
        if (!activeDays.includes(noonParts.weekday)) continue;

        for (const win of customWindows) {
          if (isWithinQuietHours(win.start, settings.quiet_hours_start, settings.quiet_hours_end)) continue;
          const [sh, sm] = win.start.split(":").map(Number);
          const startUtc = zonedDateTimeToUtc(cal.year, cal.month, cal.day, sh, sm, tz);
          if (
            startUtc.getTime() > fromDate.getTime() &&
            (!minAllowedMs || startUtc.getTime() + (MATCH_WINDOW_MS - 60_000) >= minAllowedMs)
          ) {
            return startUtc.toISOString();
          }
        }
      }
      return new Date(fromDate.getTime() + 86400_000).toISOString();
    }
  }

  const postingTimes = normalizePostingTimes(parseJsonArray<string>(settings.posting_times_json, ["09:00"]), ["09:00"]);

  for (let dayOffset = startDayOffset; dayOffset <= 14; dayOffset++) {
    const cal = addCalendarDays(fromLocal.year, fromLocal.month, fromLocal.day, dayOffset);
    const noonParts = getZonedParts(zonedDateTimeToUtc(cal.year, cal.month, cal.day, 12, 0, tz), tz);
    if (!activeDays.includes(noonParts.weekday)) continue;
    if (settings.schedule_mode === "weekly" && !weeklyDays.includes(noonParts.weekday)) continue;

    for (const pt of postingTimes) {
      if (isWithinQuietHours(pt, settings.quiet_hours_start, settings.quiet_hours_end)) continue;
      const [ph, pm] = pt.split(":").map(Number);
      const slotUtc = zonedDateTimeToUtc(cal.year, cal.month, cal.day, ph, pm, tz);
      if (
        slotUtc.getTime() > fromDate.getTime() &&
        (!minAllowedMs || slotUtc.getTime() + (MATCH_WINDOW_MS - 60_000) >= minAllowedMs)
      ) {
        return slotUtc.toISOString();
      }
    }
  }

  return new Date(fromDate.getTime() + 86400_000).toISOString();
}

/**
 * Computes the next N upcoming scheduled run ISO timestamps for UI preview and verification.
 */
export function computeUpcomingScheduledRuns(
  settings: ScheduleSettingsRow,
  count = 5,
  fromDate = new Date()
): string[] {
  const results: string[] = [];
  let cursor = new Date(fromDate.getTime());
  let simSettings: ScheduleSettingsRow = { ...settings };

  for (let i = 0; i < Math.max(1, Math.min(20, count)); i++) {
    const nextIso = computeNextScheduledRunIso(simSettings, cursor);
    results.push(nextIso);
    const nextMs = Date.parse(nextIso);
    if (Number.isNaN(nextMs)) break;
    cursor = new Date(nextMs + 60_000);
    simSettings = { ...simSettings, last_run_at: nextIso };
  }
  return results;
}

export async function getScheduleCounts(db: D1DatabaseLike, now = new Date(), timeZone = "Asia/Tehran") {
  const tz = isValidIanaTimezone(timeZone) ? timeZone : "UTC";
  const local = getZonedParts(now, tz);
  const dayStart = zonedDateTimeToUtc(local.year, local.month, local.day, 0, 0, tz).toISOString();
  const weekCal = addCalendarDays(local.year, local.month, local.day, -6);
  const weekStart = zonedDateTimeToUtc(weekCal.year, weekCal.month, weekCal.day, 0, 0, tz).toISOString();
  const monthCal = addCalendarDays(local.year, local.month, local.day, -29);
  const monthStart = zonedDateTimeToUtc(monthCal.year, monthCal.month, monthCal.day, 0, 0, tz).toISOString();

  const [dRow, wRow, mRow, activeRow] = await Promise.all([
    db
      .prepare(
        "SELECT COUNT(*) as cnt FROM article_jobs WHERE datetime(created_at) >= datetime(?) AND status NOT IN ('cancelled','failed','failed_quality_threshold','submission_failed','submission_verification_failed')"
      )
      .bind(dayStart)
      .first<{ cnt: number }>(),
    db
      .prepare(
        "SELECT COUNT(*) as cnt FROM article_jobs WHERE datetime(created_at) >= datetime(?) AND status NOT IN ('cancelled','failed','failed_quality_threshold','submission_failed','submission_verification_failed')"
      )
      .bind(weekStart)
      .first<{ cnt: number }>(),
    db
      .prepare(
        "SELECT COUNT(*) as cnt FROM article_jobs WHERE datetime(created_at) >= datetime(?) AND status NOT IN ('cancelled','failed','failed_quality_threshold','submission_failed','submission_verification_failed')"
      )
      .bind(monthStart)
      .first<{ cnt: number }>(),
    db
      .prepare(
        "SELECT COUNT(*) as cnt FROM article_jobs WHERE status IN ('starting','planning','researching','outlining','writing','reviewing','revising','checking_references','checking_duplicates','evaluating_quality','submitting')"
      )
      .first<{ cnt: number }>(),
  ]);

  return {
    todayCount: Number(dRow?.cnt || 0),
    weekCount: Number(wRow?.cnt || 0),
    monthCount: Number(mRow?.cnt || 0),
    activeJobsCount: Number(activeRow?.cnt || 0),
  };
}
