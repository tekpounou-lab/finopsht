import {
  formatTimeInBusinessTimezone,
} from "./attendanceCalculator";
import {
  DEFAULT_BUSINESS_TIMEZONE,
  getTodayInBusinessTimezone,
  resolveBusinessTimezone,
} from "./manualOverrideCalculator";

/**
 * FINOPS ERP — Auto-Checkout Pure Calculation Rules
 *
 * Priority:
 * 1. If the employee has a complete applicable schedule (startTime + endTime):
 *    effectiveCheckOut = scheduled end time (handling overnight shifts cleanly).
 * 2. Otherwise (no schedule, incomplete schedule, or invalid elapsed range):
 *    effectiveCheckOut = real check-in timestamp + 8 hours.
 *
 * Never uses the job execution time as effective check-out unless it actually
 * equals the calculated check-out time.
 */

export const AUTO_CHECKOUT_STATUS = "AUTO_CLOSED" as const;
export const AUTO_CHECKOUT_SOURCE = "AUTOMATIC" as const;
export const AUTO_CHECKOUT_REASON = "MISSED_CHECKOUT" as const;
export const AUTO_CHECKOUT_RULE_SCHEDULE = "EMPLOYEE_SCHEDULE" as const;
export const AUTO_CHECKOUT_RULE_DEFAULT_8H = "DEFAULT_8_HOURS" as const;
export const DEFAULT_AUTO_CHECKOUT_HOURS = 8;
export const DEFAULT_AUTO_CHECKOUT_MS = DEFAULT_AUTO_CHECKOUT_HOURS * 60 * 60 * 1000;

export type AutoCheckoutRuleApplied =
  | typeof AUTO_CHECKOUT_RULE_SCHEDULE
  | typeof AUTO_CHECKOUT_RULE_DEFAULT_8H;

export type AutoCheckoutScheduleSource =
  | "SESSION_SNAPSHOT"
  | "SHIFT_LOOKUP"
  | "NONE";

export interface AutoCheckoutScheduleSnapshot {
  id?: string | null;
  name?: string | null;
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  breakMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
  plannedHours?: number | null;
  source?: AutoCheckoutScheduleSource;
}

export interface AutoCheckoutTargetInput {
  checkInTimestampMs: number;
  checkInDate: string;
  checkInTime?: string | null;
  timezone?: string | null;
  scheduleSnapshot?: AutoCheckoutScheduleSnapshot | null;
}

export interface AutoCheckoutTargetResult {
  timezone: string;
  effectiveCheckOutMs: number;
  effectiveCheckOutIso: string;
  effectiveCheckOutDate: string;
  effectiveCheckOutTime: string;
  ruleApplied: AutoCheckoutRuleApplied;
  isOvernightShift: boolean;
  scheduleSnapshotUsed: {
    shiftId: string | null;
    shiftName: string | null;
    scheduledStartTime: string | null;
    scheduledEndTime: string | null;
    scheduledEndDate: string | null;
    scheduleSource: AutoCheckoutScheduleSource;
    fallbackReason: string | null;
  };
}

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

export function parseTimeToComponents(
  raw?: string | null
): { hour: number; minute: number; second: number; normalized: string } | null {
  if (typeof raw !== "string") return null;
  const match = TIME_REGEX.exec(raw.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] !== undefined ? Number(match[3]) : 0;
  const normalized = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
  return { hour, minute, second, normalized };
}

/**
 * Pure UTC calendar day addition on YYYY-MM-DD (never affected by host timezone).
 */
export function addCalendarDays(dateStr: string, days: number): string {
  const match = DATE_ONLY_REGEX.exec(dateStr.trim());
  if (!match) {
    throw new Error(`INVALID_DATE_FORMAT: "${dateStr}"`);
  }
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days, 12, 0, 0));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getTimezoneOffsetMs(utcMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));

  const y = Number(parts.find((p) => p.type === "year")?.value || "1970");
  const mo = Number(parts.find((p) => p.type === "month")?.value || "01");
  const d = Number(parts.find((p) => p.type === "day")?.value || "01");
  let h = Number(parts.find((p) => p.type === "hour")?.value || "00");
  if (h === 24) h = 0;
  const mi = Number(parts.find((p) => p.type === "minute")?.value || "00");
  const s = Number(parts.find((p) => p.type === "second")?.value || "00");

  const asUtcMs = Date.UTC(y, mo - 1, d, h, mi, s);
  return asUtcMs - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Converts a local wall-clock date/time in an IANA timezone to an accurate UTC epoch ms.
 * Iterative refinement guarantees correctness across DST transitions without extra libraries.
 */
export function zonedLocalDateTimeToUtcMs(
  dateStr: string,
  timeStr: string,
  timezone?: string | null
): number {
  const safeTz = resolveBusinessTimezone(timezone || DEFAULT_BUSINESS_TIMEZONE);
  const dMatch = DATE_ONLY_REGEX.exec(dateStr.trim());
  if (!dMatch) {
    throw new Error(`INVALID_DATE_FORMAT: "${dateStr}"`);
  }
  const t = parseTimeToComponents(timeStr);
  if (!t) {
    throw new Error(`INVALID_TIME_FORMAT: "${timeStr}"`);
  }
  const targetAsUtc = Date.UTC(
    Number(dMatch[1]),
    Number(dMatch[2]) - 1,
    Number(dMatch[3]),
    t.hour,
    t.minute,
    t.second
  );
  // First estimate using offset at naive UTC timestamp
  let offset = getTimezoneOffsetMs(targetAsUtc, safeTz);
  let candidate = targetAsUtc - offset;
  // Refine once for DST boundary precision
  const refinedOffset = getTimezoneOffsetMs(candidate, safeTz);
  if (refinedOffset !== offset) {
    candidate = targetAsUtc - refinedOffset;
  }
  return candidate;
}

/**
 * Computes the deterministic auto-checkout effective timestamp & metadata for an open session.
 */
export function resolveAutoCheckoutTarget(
  input: AutoCheckoutTargetInput
): AutoCheckoutTargetResult {
  const safeTz = resolveBusinessTimezone(input.timezone || DEFAULT_BUSINESS_TIMEZONE);
  if (!Number.isFinite(input.checkInTimestampMs) || input.checkInTimestampMs <= 0) {
    throw new Error("INVALID_CHECKIN_TIMESTAMP");
  }

  const checkInDateObj = new Date(input.checkInTimestampMs);
  const normalizedCheckInDate = DATE_ONLY_REGEX.test((input.checkInDate || "").trim())
    ? input.checkInDate.trim()
    : getTodayInBusinessTimezone(safeTz, checkInDateObj);

  const sched = input.scheduleSnapshot || null;
  const parsedStart = parseTimeToComponents(sched?.startTime);
  const parsedEnd = parseTimeToComponents(sched?.endTime);
  const scheduleSource: AutoCheckoutScheduleSource = sched?.source || (sched ? "SESSION_SNAPSHOT" : "NONE");

  let fallbackReason: string | null = null;

  if (parsedStart && parsedEnd) {
    const startMinutes = parsedStart.hour * 60 + parsedStart.minute;
    const endMinutes = parsedEnd.hour * 60 + parsedEnd.minute;
    const isOvernightShift = endMinutes <= startMinutes;
    const baseDate =
      sched?.date && DATE_ONLY_REGEX.test(sched.date.trim())
        ? sched.date.trim()
        : normalizedCheckInDate;
    const scheduledEndDate = isOvernightShift ? addCalendarDays(baseDate, 1) : baseDate;
    const scheduledEndMs = zonedLocalDateTimeToUtcMs(
      scheduledEndDate,
      parsedEnd.normalized,
      safeTz
    );

    if (scheduledEndMs > input.checkInTimestampMs) {
      return {
        timezone: safeTz,
        effectiveCheckOutMs: scheduledEndMs,
        effectiveCheckOutIso: new Date(scheduledEndMs).toISOString(),
        effectiveCheckOutDate: scheduledEndDate,
        effectiveCheckOutTime: parsedEnd.normalized,
        ruleApplied: AUTO_CHECKOUT_RULE_SCHEDULE,
        isOvernightShift,
        scheduleSnapshotUsed: {
          shiftId: sched?.id || null,
          shiftName: sched?.name || null,
          scheduledStartTime: parsedStart.normalized,
          scheduledEndTime: parsedEnd.normalized,
          scheduledEndDate,
          scheduleSource,
          fallbackReason: null,
        },
      };
    }

    fallbackReason = "SCHEDULE_END_NOT_AFTER_CHECKIN";
  } else if (sched && (sched.startTime || sched.endTime || sched.id)) {
    fallbackReason = "INCOMPLETE_SCHEDULE";
  } else {
    fallbackReason = "NO_APPLICABLE_SCHEDULE";
  }

  // Priority 2: deterministic fallback check-in + 8 hours
  const defaultOutMs = input.checkInTimestampMs + DEFAULT_AUTO_CHECKOUT_MS;
  const defaultOutDateObj = new Date(defaultOutMs);
  const defaultOutDate = getTodayInBusinessTimezone(safeTz, defaultOutDateObj);
  const defaultOutTime = formatTimeInBusinessTimezone(safeTz, defaultOutDateObj);
  const isOvernightShift = defaultOutDate !== normalizedCheckInDate;

  return {
    timezone: safeTz,
    effectiveCheckOutMs: defaultOutMs,
    effectiveCheckOutIso: defaultOutDateObj.toISOString(),
    effectiveCheckOutDate: defaultOutDate,
    effectiveCheckOutTime: defaultOutTime,
    ruleApplied: AUTO_CHECKOUT_RULE_DEFAULT_8H,
    isOvernightShift,
    scheduleSnapshotUsed: {
      shiftId: sched?.id || null,
      shiftName: sched?.name || null,
      scheduledStartTime: parsedStart?.normalized || null,
      scheduledEndTime: parsedEnd?.normalized || null,
      scheduledEndDate: null,
      scheduleSource,
      fallbackReason,
    },
  };
}

/**
 * A session may ONLY be auto-closed once the server clock reaches or passes its calculated
 * effective check-out instant. Never records a future check-out as already completed.
 */
export function isAutoCheckoutDue(
  target: Pick<AutoCheckoutTargetResult, "effectiveCheckOutMs">,
  nowMs: number
): boolean {
  return Number.isFinite(nowMs) && nowMs >= target.effectiveCheckOutMs;
}
