/**
 * FINOPS ERP — SINGLE SOURCE OF TRUTH (SSOT) ATTENDANCE CALCULATION ENGINE
 *
 * Shared deterministically across:
 * - Backend ServerAttendanceService (/api/attendance/check-in, /check-out, /override, /my-history)
 * - Manual Override Calculator
 * - Employee Workspace (MyAttendanceSection & MyWorkspace)
 * - AnalyticsEngine (workforce reliability / punctuality)
 * - PayrollService (paid hours, tardiness minutes, pre-payroll anomaly audit)
 *
 * Strict invariants:
 * - Never invents an arbitrary 8h fallback when plannedHours === 0 or checkOut is absent.
 * - Never credits worked/paid hours for IN_PROGRESS, INCOMPLETE, FLAGGED, ABSENT, or unpaid EXCUSED records.
 * - Handles overnight shifts (checkOut < checkIn) and caps aberrant shift durations (> maxShiftHours -> FLAGGED).
 * - Formats YYYY-MM-DD dates arithmetically without UTC day-shift bugs.
 */

import {
  DEFAULT_BUSINESS_TIMEZONE,
  TenantAttendanceRulesConfig,
  addDaysToDateOnly,
  formatMinutesAsDurationLabel,
  getTodayInBusinessTimezone,
  isValidDateOnly,
  normalizeTimeHHMM,
  normalizeTimeHHMMSS,
  parseTimeToMinutes,
  resolveBusinessTimezone
} from "./manualOverrideCalculator";

export type CanonicalAttendanceStatus =
  | "NORMAL"
  | "LATE"
  | "IN_PROGRESS"
  | "INCOMPLETE"
  | "ABSENT"
  | "EXCUSED"
  | "FLAGGED"
  | "OVERTIME"
  | "PENDING_REVIEW";

export const CANONICAL_ATTENDANCE_STATUSES: readonly CanonicalAttendanceStatus[] = [
  "NORMAL",
  "LATE",
  "IN_PROGRESS",
  "INCOMPLETE",
  "ABSENT",
  "EXCUSED",
  "FLAGGED",
  "OVERTIME",
  "PENDING_REVIEW"
] as const;

export const DEFAULT_MAX_SHIFT_HOURS = 16;

export interface AttendanceRulesExtended extends TenantAttendanceRulesConfig {
  overtimeDailyThreshold?: number | null;
  overtimeThresholdHours?: number | null;
  maxShiftHours?: number | null;
  excusedPaid?: boolean | null;
  webClockInEnabled?: boolean | null;
  allowSelfWebClockIn?: boolean | null;
  qrOnlyMode?: boolean | null;
}

export interface ShiftScheduleInput {
  id?: string | null;
  name?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  breakMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
  plannedHours?: number | null;
  isRestDay?: boolean | null;
}

export interface ResolvedScheduleContext {
  shiftId: string | null;
  shiftName: string | null;
  scheduledStartTime: string | null;
  scheduledEndTime: string | null;
  plannedHours: number | null;
  unpaidBreakMinutes: number;
  autoDeductBreakAfterHours: number;
  lateToleranceMinutes: number;
  overtimeDailyThreshold: number | null;
  maxShiftHours: number;
  excusedPaid: boolean;
  hasExplicitSchedule: boolean;
  timezone: string;
}

export interface CheckInMetricsResult {
  date: string;
  checkIn: string;
  checkOut: null;
  plannedHours: number | null;
  actualHours: number;
  realHours: number;
  paidHours: number;
  breakMinutes: number;
  unpaidBreakMinutes: number;
  lateMinutes: number;
  overtimeMinutes: number;
  earlyDepartureMinutes: number;
  variance: number | null;
  status: CanonicalAttendanceStatus;
  isInProgress: boolean;
  isIncomplete: boolean;
  scheduledStartTime: string | null;
  scheduledEndTime: string | null;
  shiftId: string | null;
  shiftName: string | null;
}

export interface CheckOutMetricsResult {
  date: string;
  checkIn: string;
  checkOut: string;
  checkOutDate: string;
  isOvernightShift: boolean;
  grossMinutes: number;
  breakMinutes: number;
  unpaidBreakMinutes: number;
  netMinutes: number;
  grossHours: number;
  actualHours: number;
  realHours: number;
  paidHours: number;
  plannedHours: number | null;
  lateMinutes: number;
  overtimeMinutes: number;
  earlyDepartureMinutes: number;
  variance: number | null;
  status: CanonicalAttendanceStatus;
  isIncomplete: boolean;
  isFlagged: boolean;
  flaggedReason: string | null;
  displayDuration: string;
}

export interface EvaluatedAttendanceRecord {
  effectiveStatus: CanonicalAttendanceStatus;
  plannedHours: number | null;
  actualHours: number;
  paidHours: number;
  grossHours: number | null;
  breakMinutes: number;
  lateMinutes: number;
  overtimeMinutes: number;
  earlyDepartureMinutes: number;
  variance: number | null;
  isInProgress: boolean;
  isIncomplete: boolean;
  isOvernightShift: boolean;
  isFlagged: boolean;
  isAnomaly: boolean;
  canJustify: boolean;
  countsAsWorkedDay: boolean;
  countsAsUnjustifiedAbsence: boolean;
  countsAsExcusedAbsence: boolean;
  displayDuration: string;
}

export interface PayrollAttendanceDayResolution {
  date: string;
  effectiveStatus: CanonicalAttendanceStatus;
  plannedHours: number;
  workedHours: number;
  paidHours: number;
  overtimeHours: number;
  lateMinutes: number;
  isUnjustifiedAbsence: boolean;
  isExcusedPaid: boolean;
  isExcusedUnpaid: boolean;
  hasBlockingAnomaly: boolean;
  anomalyReason: string | null;
}

export type AttendancePeriodPreset =
  | "TODAY"
  | "THIS_WEEK"
  | "THIS_MONTH"
  | "THIS_QUINZAINE"
  | "CUSTOM"
  | "ALL";

export interface PeriodRangeResult {
  preset: AttendancePeriodPreset;
  startDate: string | null;
  endDate: string | null;
  label: string;
  cycleName?: string | null;
}

export function roundHours(hours: number, precision: number = 2): number {
  if (!Number.isFinite(hours)) return 0;
  const factor = Math.pow(10, precision);
  return Math.round(hours * factor) / factor;
}

/**
 * Formats an instant as HH:mm:ss in the tenant's business timezone.
 */
export function formatTimeInBusinessTimezone(
  timezone?: string | null,
  now: Date = new Date()
): string {
  const safeTz = resolveBusinessTimezone(timezone);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: safeTz,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).formatToParts(now);

  const rawHour = parts.find((p) => p.type === "hour")?.value || "00";
  const hour = rawHour === "24" ? "00" : rawHour.padStart(2, "0");
  const minute = (parts.find((p) => p.type === "minute")?.value || "00").padStart(2, "0");
  const second = (parts.find((p) => p.type === "second")?.value || "00").padStart(2, "0");
  return `${hour}:${minute}:${second}`;
}

/**
 * Formats a YYYY-MM-DD date string to DD/MM/YYYY without ever constructing a UTC midnight Date
 * (which shifts dates -1 day in America/Port-au-Prince UTC-5).
 */
export function formatDateOnlyFR(dateStr?: string | null): string {
  if (!dateStr || typeof dateStr !== "string") return "Non disponible";
  const trimmed = dateStr.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (!match) return trimmed;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

const FR_WEEKDAYS_SHORT = ["dim.", "lun.", "mar.", "mer.", "jeu.", "ven.", "sam."];
const FR_MONTHS_SHORT = [
  "janv.", "févr.", "mars", "avr.", "mai", "juin",
  "juil.", "août", "sept.", "oct.", "nov.", "déc."
];

/**
 * Formats a YYYY-MM-DD date string into a readable French short label (e.g. "mar. 15 déc. 2026")
 * using pure UTC calendar math so timezone offsets NEVER shift the calendar day.
 */
export function formatDateShortFR(dateStr?: string | null): string {
  if (!dateStr || typeof dateStr !== "string") return "Non disponible";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim());
  if (!match) return dateStr;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  const wd = FR_WEEKDAYS_SHORT[dt.getUTCDay()] || "";
  const mo = FR_MONTHS_SHORT[month - 1] || "";
  return `${wd} ${String(day).padStart(2, "0")} ${mo} ${year}`;
}

/**
 * Normalizes any legacy or canonical status string into a CanonicalAttendanceStatus.
 */
export function normalizeCanonicalStatus(
  raw: unknown,
  fallback: CanonicalAttendanceStatus = "NORMAL"
): CanonicalAttendanceStatus {
  if (typeof raw !== "string") return fallback;
  const upper = raw.trim().toUpperCase().replace(/[\s-]+/g, "_");
  switch (upper) {
    case "NORMAL":
    case "PRESENT":
    case "PRÉSENT":
    case "ON_TIME":
      return "NORMAL";
    case "LATE":
    case "EN_RETARD":
      return "LATE";
    case "IN_PROGRESS":
    case "EN_COURS":
    case "OPEN":
    case "ACTIVE":
    case "CLOCKED_IN":
      return "IN_PROGRESS";
    case "INCOMPLETE":
    case "INCOMPLET":
    case "MISSING_CHECK_OUT":
    case "MISSING_CHECK_IN":
      return "INCOMPLETE";
    case "ABSENT":
    case "ABSENCE":
      return "ABSENT";
    case "EXCUSED":
    case "EXCUSE":
    case "EXCUSÉ":
    case "ABSENCE_EXCUSEE":
    case "LEAVE":
      return "EXCUSED";
    case "FLAGGED":
    case "SIGNALE":
    case "SIGNALÉ":
    case "ANOMALY":
    case "AUTO_CLOSED":
      return "FLAGGED";
    case "OVERTIME":
    case "HEURES_SUP":
      return "OVERTIME";
    case "PENDING_REVIEW":
    case "PENDING_VERIFICATION":
    case "EN_REVISION":
    case "EN_RÉVISION":
      return "PENDING_REVIEW";
    default:
      return fallback;
  }
}

function extractBreakMinutes(
  shift?: ShiftScheduleInput | null,
  rules?: AttendanceRulesExtended | null
): number {
  const candidates = [
    shift?.unpaidBreakMinutes,
    shift?.breakMinutes,
    rules?.unpaidBreakMinutes,
    rules?.breakMinutes
  ];
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return Math.min(Math.round(val), 240);
    }
  }
  return 0;
}

/**
 * Resolves the effective schedule context from an employee shift and tenant attendance_rules.
 * Crucially preserves plannedHours === 0 (never replaces 0 with 8).
 */
export function resolveAttendanceScheduleContext(params: {
  shift?: ShiftScheduleInput | null;
  rules?: AttendanceRulesExtended | null;
  explicitPlannedHours?: number | null;
}): ResolvedScheduleContext {
  const { shift, rules, explicitPlannedHours } = params;
  const timezone = resolveBusinessTimezone(rules?.timezone);
  const unpaidBreakMinutes = extractBreakMinutes(shift, rules);
  const autoDeductBreakAfterHours =
    typeof rules?.autoDeductBreakAfterHours === "number" &&
    Number.isFinite(rules.autoDeductBreakAfterHours) &&
    rules.autoDeductBreakAfterHours > 0
      ? rules.autoDeductBreakAfterHours
      : 0;
  const lateToleranceMinutes =
    typeof rules?.lateToleranceMinutes === "number" &&
    Number.isFinite(rules.lateToleranceMinutes) &&
    rules.lateToleranceMinutes >= 0
      ? Math.round(rules.lateToleranceMinutes)
      : 0;
  const maxShiftHours =
    typeof rules?.maxShiftHours === "number" &&
    Number.isFinite(rules.maxShiftHours) &&
    rules.maxShiftHours > 0 &&
    rules.maxShiftHours <= 24
      ? rules.maxShiftHours
      : DEFAULT_MAX_SHIFT_HOURS;

  const scheduledStartTime =
    normalizeTimeHHMM(shift?.startTime) || normalizeTimeHHMM(rules?.scheduledStartTime) || null;
  const scheduledEndTime =
    normalizeTimeHHMM(shift?.endTime) || normalizeTimeHHMM(rules?.scheduledEndTime) || null;

  let plannedHours: number | null = null;
  if (shift?.isRestDay) {
    plannedHours = 0;
  } else if (
    typeof explicitPlannedHours === "number" &&
    Number.isFinite(explicitPlannedHours) &&
    explicitPlannedHours >= 0
  ) {
    plannedHours = roundHours(explicitPlannedHours);
  } else if (
    typeof shift?.plannedHours === "number" &&
    Number.isFinite(shift.plannedHours) &&
    shift.plannedHours >= 0
  ) {
    plannedHours = roundHours(shift.plannedHours);
  } else if (scheduledStartTime && scheduledEndTime) {
    const startMin = parseTimeToMinutes(scheduledStartTime);
    const endMin = parseTimeToMinutes(scheduledEndTime);
    if (startMin !== null && endMin !== null && Math.abs(endMin - startMin) >= 1) {
      const grossMin = endMin > startMin ? endMin - startMin : 1440 - startMin + endMin;
      const netMin = Math.max(0, grossMin - (grossMin > unpaidBreakMinutes ? unpaidBreakMinutes : 0));
      plannedHours = roundHours(netMin / 60);
    }
  } else if (
    typeof rules?.standardHoursPerDay === "number" &&
    Number.isFinite(rules.standardHoursPerDay) &&
    rules.standardHoursPerDay >= 0
  ) {
    plannedHours = roundHours(rules.standardHoursPerDay);
  }

  const rawOtThreshold =
    typeof rules?.overtimeDailyThreshold === "number" && Number.isFinite(rules.overtimeDailyThreshold) && rules.overtimeDailyThreshold > 0
      ? rules.overtimeDailyThreshold
      : typeof rules?.overtimeThresholdHours === "number" && Number.isFinite(rules.overtimeThresholdHours) && rules.overtimeThresholdHours > 0
        ? rules.overtimeThresholdHours
        : plannedHours;

  return {
    shiftId: shift?.id ? String(shift.id) : null,
    shiftName: shift?.name ? String(shift.name) : null,
    scheduledStartTime,
    scheduledEndTime,
    plannedHours,
    unpaidBreakMinutes,
    autoDeductBreakAfterHours,
    lateToleranceMinutes,
    overtimeDailyThreshold: rawOtThreshold !== null && rawOtThreshold !== undefined ? roundHours(rawOtThreshold) : null,
    maxShiftHours,
    excusedPaid: Boolean(rules?.excusedPaid),
    hasExplicitSchedule: Boolean(scheduledStartTime || scheduledEndTime || shift),
    timezone
  };
}

/**
 * Computes late minutes against scheduledStartTime with tolerance.
 * Returns 0 when no scheduledStartTime is configured or arrival is within tolerance.
 */
export function computeLateMinutes(
  checkInTime: string | null | undefined,
  scheduledStartTime: string | null | undefined,
  lateToleranceMinutes: number = 0
): number {
  const checkInMin = parseTimeToMinutes(checkInTime);
  const startMin = parseTimeToMinutes(scheduledStartTime);
  if (checkInMin === null || startMin === null) return 0;

  // Handle overnight shifts starting late evening (e.g. 22:00) where check-in is after midnight (00:15)
  let delta = checkInMin - startMin;
  if (delta < -720) {
    delta += 1440;
  }
  const roundedDelta = Math.round(delta);
  const safeTolerance = Math.max(0, Math.round(lateToleranceMinutes || 0));
  if (roundedDelta > safeTolerance) {
    return roundedDelta;
  }
  return 0;
}

/**
 * Computes early departure minutes against scheduledEndTime (handles overnight schedules).
 */
export function computeEarlyDepartureMinutes(params: {
  checkInTime: string | null | undefined;
  checkOutTime: string | null | undefined;
  scheduledStartTime: string | null | undefined;
  scheduledEndTime: string | null | undefined;
}): number {
  const startMin = parseTimeToMinutes(params.scheduledStartTime);
  const endMin = parseTimeToMinutes(params.scheduledEndTime);
  const outMin = parseTimeToMinutes(params.checkOutTime);
  const inMin = parseTimeToMinutes(params.checkInTime);
  if (endMin === null || outMin === null) return 0;

  let adjEnd = endMin;
  let adjOut = outMin;
  if (startMin !== null && endMin < startMin) {
    // Overnight schedule
    adjEnd = endMin + 1440;
    if (inMin !== null && outMin < inMin) {
      adjOut = outMin + 1440;
    } else if (outMin < startMin) {
      adjOut = outMin + 1440;
    }
  }
  const diff = Math.round(adjEnd - adjOut);
  return diff > 0 ? diff : 0;
}

/**
 * Calculates check-in metrics authoritatively (day in progress -> actualHours = 0, variance = null).
 */
export function calculateCheckInMetrics(params: {
  date: string;
  checkInTime: string;
  shift?: ShiftScheduleInput | null;
  rules?: AttendanceRulesExtended | null;
  explicitPlannedHours?: number | null;
  requiresSupervisorReview?: boolean;
}): CheckInMetricsResult {
  const ctx = resolveAttendanceScheduleContext({
    shift: params.shift,
    rules: params.rules,
    explicitPlannedHours: params.explicitPlannedHours
  });
  const checkInNorm = normalizeTimeHHMMSS(params.checkInTime) || params.checkInTime;
  const lateMinutes = computeLateMinutes(
    checkInNorm,
    ctx.scheduledStartTime,
    ctx.lateToleranceMinutes
  );

  let status: CanonicalAttendanceStatus = "IN_PROGRESS";
  if (params.requiresSupervisorReview) {
    status = "PENDING_REVIEW";
  } else if (lateMinutes > 0) {
    status = "LATE";
  }

  return {
    date: params.date,
    checkIn: checkInNorm,
    checkOut: null,
    plannedHours: ctx.plannedHours,
    actualHours: 0,
    realHours: 0,
    paidHours: 0,
    breakMinutes: 0,
    unpaidBreakMinutes: ctx.unpaidBreakMinutes,
    lateMinutes,
    overtimeMinutes: 0,
    earlyDepartureMinutes: 0,
    variance: null,
    status,
    isInProgress: true,
    isIncomplete: false,
    scheduledStartTime: ctx.scheduledStartTime,
    scheduledEndTime: ctx.scheduledEndTime,
    shiftId: ctx.shiftId,
    shiftName: ctx.shiftName
  };
}

/**
 * Calculates check-out metrics authoritatively:
 * - Supports overnight shifts (via explicit timestamps or HH:mm:ss rollover).
 * - Deducts configured unpaid break minutes cleanly (never invents a break).
 * - Guards against excessive shift durations (> maxShiftHours -> FLAGGED with actualHours = 0).
 * - Preserves plannedHours === 0 (never substitutes 8).
 */
export function calculateCheckOutMetrics(params: {
  date: string;
  checkInTime: string;
  checkOutTime: string;
  checkInIso?: string | null;
  checkOutIso?: string | null;
  shift?: ShiftScheduleInput | null;
  rules?: AttendanceRulesExtended | null;
  explicitPlannedHours?: number | null;
  existingLateMinutes?: number | null;
  requiresSupervisorReview?: boolean;
}): CheckOutMetricsResult {
  const ctx = resolveAttendanceScheduleContext({
    shift: params.shift,
    rules: params.rules,
    explicitPlannedHours: params.explicitPlannedHours
  });

  const checkInNorm = normalizeTimeHHMMSS(params.checkInTime) || params.checkInTime;
  const checkOutNorm = normalizeTimeHHMMSS(params.checkOutTime) || params.checkOutTime;

  let grossMinutes = 0;
  let isOvernightShift = false;
  let checkOutDate = params.date;

  const inTs = params.checkInIso ? Date.parse(params.checkInIso) : NaN;
  const outTs = params.checkOutIso ? Date.parse(params.checkOutIso) : NaN;

  if (Number.isFinite(inTs) && Number.isFinite(outTs) && outTs >= inTs) {
    grossMinutes = (outTs - inTs) / 60000;
    const outDateInTz = getTodayInBusinessTimezone(ctx.timezone, new Date(outTs));
    if (isValidDateOnly(outDateInTz) && outDateInTz > params.date) {
      isOvernightShift = true;
      checkOutDate = outDateInTz;
    }
  } else {
    const startMin = parseTimeToMinutes(checkInNorm);
    const endMin = parseTimeToMinutes(checkOutNorm);
    if (startMin !== null && endMin !== null) {
      if (endMin < startMin) {
        isOvernightShift = true;
        grossMinutes = 1440 - startMin + endMin;
        checkOutDate = addDaysToDateOnly(params.date, 1);
      } else {
        grossMinutes = endMin - startMin;
      }
    }
  }

  const maxMinutes = ctx.maxShiftHours * 60;
  const lateMinutes =
    typeof params.existingLateMinutes === "number" && Number.isFinite(params.existingLateMinutes) && params.existingLateMinutes > 0
      ? Math.round(params.existingLateMinutes)
      : computeLateMinutes(checkInNorm, ctx.scheduledStartTime, ctx.lateToleranceMinutes);

  // Guard against aberrant duration (e.g. forgotten check-out closed 48h later)
  if (grossMinutes > maxMinutes) {
    return {
      date: params.date,
      checkIn: checkInNorm,
      checkOut: checkOutNorm,
      checkOutDate,
      isOvernightShift,
      grossMinutes: Math.round(grossMinutes),
      breakMinutes: 0,
      unpaidBreakMinutes: 0,
      netMinutes: 0,
      grossHours: roundHours(grossMinutes / 60),
      actualHours: 0,
      realHours: 0,
      paidHours: 0,
      plannedHours: ctx.plannedHours,
      lateMinutes,
      overtimeMinutes: 0,
      earlyDepartureMinutes: 0,
      variance: ctx.plannedHours !== null ? roundHours(0 - ctx.plannedHours) : null,
      status: "FLAGGED",
      isIncomplete: true,
      isFlagged: true,
      flaggedReason: `EXCESSIVE_SHIFT_DURATION_${Math.round(grossMinutes / 60)}H_EXCEEDS_${ctx.maxShiftHours}H`,
      displayDuration: "À vérifier"
    };
  }

  const breakMinutesApplied =
    ctx.unpaidBreakMinutes > 0 &&
    grossMinutes > ctx.unpaidBreakMinutes &&
    (ctx.autoDeductBreakAfterHours === 0 || grossMinutes >= ctx.autoDeductBreakAfterHours * 60)
      ? ctx.unpaidBreakMinutes
      : 0;

  const netMinutes = Math.max(0, grossMinutes - breakMinutesApplied);
  const grossHours = roundHours(grossMinutes / 60);
  const actualHours = roundHours(netMinutes / 60);
  const paidHours = actualHours;

  const otThreshold = ctx.overtimeDailyThreshold;
  const overtimeMinutes =
    otThreshold !== null && actualHours > otThreshold
      ? Math.round((actualHours - otThreshold) * 60)
      : 0;

  const earlyDepartureMinutes = computeEarlyDepartureMinutes({
    checkInTime: checkInNorm,
    checkOutTime: checkOutNorm,
    scheduledStartTime: ctx.scheduledStartTime,
    scheduledEndTime: ctx.scheduledEndTime
  });

  const variance =
    ctx.plannedHours !== null ? roundHours(actualHours - ctx.plannedHours) : null;

  let status: CanonicalAttendanceStatus = "NORMAL";
  if (params.requiresSupervisorReview) {
    status = "PENDING_REVIEW";
  } else if (lateMinutes > 0) {
    status = "LATE";
  } else if (overtimeMinutes > 0) {
    status = "OVERTIME";
  }

  return {
    date: params.date,
    checkIn: checkInNorm,
    checkOut: checkOutNorm,
    checkOutDate,
    isOvernightShift,
    grossMinutes: Math.round(grossMinutes),
    breakMinutes: breakMinutesApplied,
    unpaidBreakMinutes: breakMinutesApplied,
    netMinutes: Math.round(netMinutes),
    grossHours,
    actualHours,
    realHours: actualHours,
    paidHours,
    plannedHours: ctx.plannedHours,
    lateMinutes,
    overtimeMinutes,
    earlyDepartureMinutes,
    variance,
    status,
    isIncomplete: false,
    isFlagged: false,
    flaggedReason: null,
    displayDuration: formatMinutesAsDurationLabel(netMinutes)
  };
}

/**
 * Evaluates any stored attendance record (legacy or v2) into consistent SSOT display, analytics, and payroll metrics.
 * Crucially distinguishes today's IN_PROGRESS shift from a past day's INCOMPLETE shift.
 */
export function evaluateAttendanceRecordForDisplay(
  record: Record<string, any>,
  todayDateStr: string,
  rules?: AttendanceRulesExtended | null
): EvaluatedAttendanceRecord {
  const dateStr = typeof record?.date === "string" ? record.date.trim().slice(0, 10) : "";
  const rawStatus = normalizeCanonicalStatus(record?.status, "NORMAL");
  const hasCheckIn = typeof record?.checkIn === "string" && record.checkIn.trim() !== "";
  const hasCheckOut = typeof record?.checkOut === "string" && record.checkOut.trim() !== "";

  const plannedHours: number | null =
    typeof record?.plannedHours === "number" && Number.isFinite(record.plannedHours) && record.plannedHours >= 0
      ? roundHours(record.plannedHours)
      : typeof rules?.standardHoursPerDay === "number" &&
          Number.isFinite(rules.standardHoursPerDay) &&
          rules.standardHoursPerDay >= 0
        ? roundHours(rules.standardHoursPerDay)
        : null;

  const breakMinutes =
    typeof record?.unpaidBreakMinutes === "number" && Number.isFinite(record.unpaidBreakMinutes) && record.unpaidBreakMinutes >= 0
      ? Math.round(record.unpaidBreakMinutes)
      : typeof record?.breakMinutesApplied === "number" && Number.isFinite(record.breakMinutesApplied) && record.breakMinutesApplied >= 0
        ? Math.round(record.breakMinutesApplied)
        : typeof record?.breakMinutes === "number" && Number.isFinite(record.breakMinutes) && record.breakMinutes >= 0
          ? Math.round(record.breakMinutes)
          : 0;

  const rawActual =
    typeof record?.actualHours === "number" && Number.isFinite(record.actualHours)
      ? record.actualHours
      : typeof record?.realHours === "number" && Number.isFinite(record.realHours)
        ? record.realHours
        : 0;

  const lateMinutes =
    typeof record?.lateMinutes === "number" && Number.isFinite(record.lateMinutes) && record.lateMinutes > 0
      ? Math.round(record.lateMinutes)
      : 0;

  const earlyDepartureMinutes =
    typeof record?.earlyDepartureMinutes === "number" &&
    Number.isFinite(record.earlyDepartureMinutes) &&
    record.earlyDepartureMinutes > 0
      ? Math.round(record.earlyDepartureMinutes)
      : 0;

  const isOvernightShift = Boolean(record?.isOvernightShift);

  // ABSENT or EXCUSED
  if (rawStatus === "ABSENT" || rawStatus === "EXCUSED") {
    const excusedPaid = rawStatus === "EXCUSED" && Boolean(record?.excusedPaid ?? rules?.excusedPaid);
    const paidHours = excusedPaid && plannedHours !== null ? plannedHours : 0;
    return {
      effectiveStatus: rawStatus,
      plannedHours,
      actualHours: 0,
      paidHours,
      grossHours: 0,
      breakMinutes: 0,
      lateMinutes: 0,
      overtimeMinutes: 0,
      earlyDepartureMinutes: 0,
      variance: plannedHours !== null ? roundHours(0 - plannedHours) : null,
      isInProgress: false,
      isIncomplete: false,
      isOvernightShift: false,
      isFlagged: false,
      isAnomaly: rawStatus === "ABSENT",
      canJustify: rawStatus === "ABSENT",
      countsAsWorkedDay: false,
      countsAsUnjustifiedAbsence: rawStatus === "ABSENT",
      countsAsExcusedAbsence: rawStatus === "EXCUSED",
      displayDuration: "0h 00min"
    };
  }

  const isAutoClosed =
    String(record?.status || "").trim().toUpperCase() === "AUTO_CLOSED" ||
    String(record?.checkOutSource || "").trim().toUpperCase() === "AUTOMATIC" ||
    record?.autoCheckout === true;

  // AUTO_CLOSED retains calculated effective hours for payroll transparency while flagged for review
  if (isAutoClosed) {
    const grossHours =
      typeof record?.grossHours === "number" && Number.isFinite(record.grossHours)
        ? roundHours(record.grossHours)
        : null;
    const actualHours = roundHours(rawActual);
    const paidHours =
      typeof record?.paidHours === "number" && Number.isFinite(record.paidHours)
        ? roundHours(record.paidHours)
        : actualHours;
    return {
      effectiveStatus: "FLAGGED",
      plannedHours,
      actualHours,
      paidHours,
      grossHours,
      breakMinutes,
      lateMinutes,
      overtimeMinutes:
        typeof record?.overtimeMinutes === "number" && Number.isFinite(record.overtimeMinutes)
          ? Math.max(0, Math.round(record.overtimeMinutes))
          : 0,
      earlyDepartureMinutes,
      variance:
        typeof record?.variance === "number" && Number.isFinite(record.variance)
          ? roundHours(record.variance)
          : plannedHours !== null
            ? roundHours(actualHours - plannedHours)
            : null,
      isInProgress: false,
      isIncomplete: true,
      isOvernightShift,
      isFlagged: true,
      isAnomaly: true,
      canJustify: true,
      countsAsWorkedDay: true,
      countsAsUnjustifiedAbsence: false,
      countsAsExcusedAbsence: false,
      displayDuration: formatMinutesAsDurationLabel(Math.round(actualHours * 60))
    };
  }

  // FLAGGED (auto-flagged stale session or excessive duration)
  if (rawStatus === "FLAGGED" || record?.autoFlagged === true) {
    return {
      effectiveStatus: "FLAGGED",
      plannedHours,
      actualHours: 0,
      paidHours: 0,
      grossHours: typeof record?.grossHours === "number" ? roundHours(record.grossHours) : null,
      breakMinutes,
      lateMinutes,
      overtimeMinutes: 0,
      earlyDepartureMinutes,
      variance: null,
      isInProgress: false,
      isIncomplete: true,
      isOvernightShift,
      isFlagged: true,
      isAnomaly: true,
      canJustify: true,
      countsAsWorkedDay: false,
      countsAsUnjustifiedAbsence: false,
      countsAsExcusedAbsence: false,
      displayDuration: "À vérifier"
    };
  }

  // Open shift (checkIn present, checkOut missing)
  if (hasCheckIn && !hasCheckOut) {
    const isTodayOrFuture = !dateStr || dateStr >= todayDateStr;
    if (isTodayOrFuture && rawStatus !== "INCOMPLETE") {
      // Currently working today — NOT an anomaly, NOT incomplete, variance is null
      const effectiveStatus: CanonicalAttendanceStatus =
        rawStatus === "PENDING_REVIEW" ? "PENDING_REVIEW" : "IN_PROGRESS";
      return {
        effectiveStatus,
        plannedHours,
        actualHours: 0,
        paidHours: 0,
        grossHours: null,
        breakMinutes: 0,
        lateMinutes,
        overtimeMinutes: 0,
        earlyDepartureMinutes: 0,
        variance: null,
        isInProgress: true,
        isIncomplete: false,
        isOvernightShift: false,
        isFlagged: false,
        isAnomaly: false,
        canJustify: rawStatus === "PENDING_REVIEW" || lateMinutes > 0,
        countsAsWorkedDay: true,
        countsAsUnjustifiedAbsence: false,
        countsAsExcusedAbsence: false,
        displayDuration: "En cours"
      };
    }

    // Past day with missing check-out -> INCOMPLETE (anomaly, 0 paid hours until resolved)
    return {
      effectiveStatus: "INCOMPLETE",
      plannedHours,
      actualHours: 0,
      paidHours: 0,
      grossHours: null,
      breakMinutes: 0,
      lateMinutes,
      overtimeMinutes: 0,
      earlyDepartureMinutes: 0,
      variance: null,
      isInProgress: false,
      isIncomplete: true,
      isOvernightShift: false,
      isFlagged: false,
      isAnomaly: true,
      canJustify: true,
      countsAsWorkedDay: false,
      countsAsUnjustifiedAbsence: false,
      countsAsExcusedAbsence: false,
      displayDuration: "Incomplet"
    };
  }

  // Missing check-in with check-out only -> INCOMPLETE
  if (!hasCheckIn && hasCheckOut) {
    return {
      effectiveStatus: "INCOMPLETE",
      plannedHours,
      actualHours: 0,
      paidHours: 0,
      grossHours: null,
      breakMinutes: 0,
      lateMinutes: 0,
      overtimeMinutes: 0,
      earlyDepartureMinutes: 0,
      variance: null,
      isInProgress: false,
      isIncomplete: true,
      isOvernightShift: false,
      isFlagged: false,
      isAnomaly: true,
      canJustify: true,
      countsAsWorkedDay: false,
      countsAsUnjustifiedAbsence: false,
      countsAsExcusedAbsence: false,
      displayDuration: "Incomplet"
    };
  }

  // Completed day with check-in and check-out
  const actualHours = roundHours(Math.max(0, rawActual));
  const paidHours =
    typeof record?.paidHours === "number" && Number.isFinite(record.paidHours) && record.paidHours >= 0
      ? roundHours(record.paidHours)
      : actualHours;

  const grossHours =
    typeof record?.grossHours === "number" && Number.isFinite(record.grossHours)
      ? roundHours(record.grossHours)
      : roundHours(actualHours + breakMinutes / 60);

  const otThreshold =
    typeof rules?.overtimeDailyThreshold === "number" && Number.isFinite(rules.overtimeDailyThreshold) && rules.overtimeDailyThreshold > 0
      ? rules.overtimeDailyThreshold
      : typeof rules?.overtimeThresholdHours === "number" && Number.isFinite(rules.overtimeThresholdHours) && rules.overtimeThresholdHours > 0
        ? rules.overtimeThresholdHours
        : plannedHours;

  const overtimeMinutes =
    typeof record?.overtimeMinutes === "number" && Number.isFinite(record.overtimeMinutes) && record.overtimeMinutes >= 0
      ? Math.round(record.overtimeMinutes)
      : otThreshold !== null && actualHours > otThreshold
        ? Math.round((actualHours - otThreshold) * 60)
        : 0;

  const variance = plannedHours !== null ? roundHours(actualHours - plannedHours) : null;

  let effectiveStatus: CanonicalAttendanceStatus = rawStatus;
  if (effectiveStatus === "IN_PROGRESS" || effectiveStatus === "INCOMPLETE") {
    effectiveStatus = lateMinutes > 0 ? "LATE" : overtimeMinutes > 0 ? "OVERTIME" : "NORMAL";
  } else if (effectiveStatus === "NORMAL" && overtimeMinutes > 0) {
    effectiveStatus = "OVERTIME";
  }

  const isAnomaly =
    effectiveStatus === "LATE" ||
    effectiveStatus === "PENDING_REVIEW" ||
    (variance !== null && variance < -0.5);

  return {
    effectiveStatus,
    plannedHours,
    actualHours,
    paidHours,
    grossHours,
    breakMinutes,
    lateMinutes,
    overtimeMinutes,
    earlyDepartureMinutes,
    variance,
    isInProgress: false,
    isIncomplete: false,
    isOvernightShift,
    isFlagged: false,
    isAnomaly,
    canJustify: isAnomaly,
    countsAsWorkedDay: actualHours > 0 || (hasCheckIn && hasCheckOut),
    countsAsUnjustifiedAbsence: false,
    countsAsExcusedAbsence: false,
    displayDuration: formatMinutesAsDurationLabel(Math.round(actualHours * 60))
  };
}

/**
 * SSOT resolution of an attendance day for PayrollService.
 * Strictly forbids crediting 8h on missing checkOut, FLAGGED, INCOMPLETE, IN_PROGRESS, ABSENT, or unpaid EXCUSED.
 */
export function resolvePayrollAttendanceDay(
  record: Record<string, any>,
  todayDateStr: string,
  rules?: AttendanceRulesExtended | null
): PayrollAttendanceDayResolution {
  const evaluated = evaluateAttendanceRecordForDisplay(record, todayDateStr, rules);
  const date = typeof record?.date === "string" ? record.date.trim().slice(0, 10) : "";
  const plannedHours = evaluated.plannedHours ?? 0;

  if (evaluated.effectiveStatus === "ABSENT") {
    return {
      date,
      effectiveStatus: "ABSENT",
      plannedHours,
      workedHours: 0,
      paidHours: 0,
      overtimeHours: 0,
      lateMinutes: 0,
      isUnjustifiedAbsence: true,
      isExcusedPaid: false,
      isExcusedUnpaid: false,
      hasBlockingAnomaly: false,
      anomalyReason: null
    };
  }

  if (evaluated.effectiveStatus === "EXCUSED") {
    const isPaid = evaluated.paidHours > 0;
    return {
      date,
      effectiveStatus: "EXCUSED",
      plannedHours,
      workedHours: 0,
      paidHours: evaluated.paidHours,
      overtimeHours: 0,
      lateMinutes: 0,
      isUnjustifiedAbsence: false,
      isExcusedPaid: isPaid,
      isExcusedUnpaid: !isPaid,
      hasBlockingAnomaly: false,
      anomalyReason: null
    };
  }

  if (
    evaluated.effectiveStatus === "FLAGGED" ||
    evaluated.effectiveStatus === "INCOMPLETE" ||
    evaluated.effectiveStatus === "IN_PROGRESS" ||
    evaluated.effectiveStatus === "PENDING_REVIEW"
  ) {
    return {
      date,
      effectiveStatus: evaluated.effectiveStatus,
      plannedHours,
      workedHours: 0,
      paidHours: 0,
      overtimeHours: 0,
      lateMinutes: evaluated.lateMinutes,
      isUnjustifiedAbsence: false,
      isExcusedPaid: false,
      isExcusedUnpaid: false,
      hasBlockingAnomaly: true,
      anomalyReason:
        evaluated.effectiveStatus === "FLAGGED"
          ? "SESSION_FLAGGED_FOR_SUPERVISOR_REVIEW"
          : evaluated.effectiveStatus === "INCOMPLETE"
            ? "MISSING_CHECK_OUT_OR_CHECK_IN"
            : evaluated.effectiveStatus === "PENDING_REVIEW"
              ? "OFFLINE_OR_CLOCK_DRIFT_PENDING_REVIEW"
              : "OPEN_SHIFT_IN_PROGRESS"
    };
  }

  return {
    date,
    effectiveStatus: evaluated.effectiveStatus,
    plannedHours,
    workedHours: evaluated.actualHours,
    paidHours: evaluated.paidHours,
    overtimeHours: roundHours(evaluated.overtimeMinutes / 60),
    lateMinutes: evaluated.lateMinutes,
    isUnjustifiedAbsence: false,
    isExcusedPaid: false,
    isExcusedUnpaid: false,
    hasBlockingAnomaly: false,
    anomalyReason: null
  };
}

/**
 * Computes consistent inclusive [startDate, endDate] period ranges aligned with business timezone & payrollCycles.
 */
export function computeAttendancePeriodRange(params: {
  preset: AttendancePeriodPreset;
  todayDateStr: string;
  payrollCycles?: Array<{
    id?: string;
    cycleName?: string;
    label?: string;
    startDate?: string;
    endDate?: string;
    start_date?: string;
    end_date?: string;
  }>;
  customStart?: string | null;
  customEnd?: string | null;
}): PeriodRangeResult {
  const { preset, todayDateStr, payrollCycles = [], customStart, customEnd } = params;
  const safeToday = isValidDateOnly(todayDateStr)
    ? todayDateStr
    : getTodayInBusinessTimezone(DEFAULT_BUSINESS_TIMEZONE);

  if (preset === "TODAY") {
    return {
      preset,
      startDate: safeToday,
      endDate: safeToday,
      label: `Aujourd'hui (${formatDateOnlyFR(safeToday)})`
    };
  }

  if (preset === "THIS_WEEK") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(safeToday)!;
    const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0));
    const dayOfWeek = dt.getUTCDay(); // 0=Sun..6=Sat
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = addDaysToDateOnly(safeToday, diffToMonday);
    const sunday = addDaysToDateOnly(monday, 6);
    return {
      preset,
      startDate: monday,
      endDate: sunday,
      label: `Cette semaine (${formatDateOnlyFR(monday)} – ${formatDateOnlyFR(sunday)})`
    };
  }

  if (preset === "THIS_MONTH") {
    const [yStr, mStr] = safeToday.split("-");
    const y = Number(yStr);
    const m = Number(mStr);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const startDate = `${yStr}-${mStr}-01`;
    const endDate = `${yStr}-${mStr}-${String(lastDay).padStart(2, "0")}`;
    const moLabel = FR_MONTHS_SHORT[m - 1] || mStr;
    return {
      preset,
      startDate,
      endDate,
      label: `Ce mois (${moLabel} ${yStr})`
    };
  }

  if (preset === "THIS_QUINZAINE") {
    // Align with tenant payrollCycles if one covers today
    const matchingCycle = payrollCycles.find((c) => {
      const s = String(c.startDate || c.start_date || "").slice(0, 10);
      const e = String(c.endDate || c.end_date || "").slice(0, 10);
      return isValidDateOnly(s) && isValidDateOnly(e) && safeToday >= s && safeToday <= e;
    });
    if (matchingCycle) {
      const s = String(matchingCycle.startDate || matchingCycle.start_date).slice(0, 10);
      const e = String(matchingCycle.endDate || matchingCycle.end_date).slice(0, 10);
      const cycleName = matchingCycle.cycleName || matchingCycle.label || "Quinzaine active";
      return {
        preset,
        startDate: s,
        endDate: e,
        label: `${cycleName} (${formatDateOnlyFR(s)} – ${formatDateOnlyFR(e)})`,
        cycleName
      };
    }

    // Fallback to canonical semi-monthly quinzaine (1–15 or 16–end of month)
    const [yStr, mStr, dStr] = safeToday.split("-");
    const y = Number(yStr);
    const m = Number(mStr);
    const d = Number(dStr);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const startDate = d <= 15 ? `${yStr}-${mStr}-01` : `${yStr}-${mStr}-16`;
    const endDate =
      d <= 15
        ? `${yStr}-${mStr}-15`
        : `${yStr}-${mStr}-${String(lastDay).padStart(2, "0")}`;
    return {
      preset,
      startDate,
      endDate,
      label: `Cette quinzaine (${formatDateOnlyFR(startDate)} – ${formatDateOnlyFR(endDate)})`
    };
  }

  if (preset === "CUSTOM") {
    const s = customStart && isValidDateOnly(customStart) ? customStart : null;
    const e = customEnd && isValidDateOnly(customEnd) ? customEnd : null;
    const orderedStart = s && e && s > e ? e : s;
    const orderedEnd = s && e && s > e ? s : e;
    return {
      preset,
      startDate: orderedStart,
      endDate: orderedEnd,
      label:
        orderedStart && orderedEnd
          ? `Du ${formatDateOnlyFR(orderedStart)} au ${formatDateOnlyFR(orderedEnd)}`
          : "Période personnalisée"
    };
  }

  return {
    preset: "ALL",
    startDate: null,
    endDate: null,
    label: "Tout l'historique"
  };
}
