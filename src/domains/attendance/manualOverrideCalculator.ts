import { calculateAttendanceVariance } from "../../lib/attendanceSSOT";

export const DEFAULT_BUSINESS_TIMEZONE = "America/Port-au-Prince";

export type ManualOverrideStatus = "NORMAL" | "LATE" | "ABSENT" | "EXCUSED";

export const MANUAL_OVERRIDE_STATUSES: readonly ManualOverrideStatus[] = [
  "NORMAL",
  "LATE",
  "ABSENT",
  "EXCUSED"
] as const;

export interface TenantAttendanceRulesConfig {
  timezone?: string | null;
  standardHoursPerDay?: number | null;
  scheduledStartTime?: string | null;
  scheduledEndTime?: string | null;
  lateToleranceMinutes?: number | null;
  criticalLateMinutes?: number | null;
  breakMinutes?: number | null;
  unpaidBreakMinutes?: number | null;
  autoDeductBreakAfterHours?: number | null;
  nightShiftStart?: string | null;
  nightShiftEnd?: string | null;
}

export interface ManualOverrideCalculationInput {
  date: string;
  checkIn?: string | null;
  checkOut?: string | null;
  status?: string | null;
  plannedHours?: number | null;
  allowOvernight?: boolean;
  rules?: TenantAttendanceRulesConfig | null;
}

export interface ManualOverrideCalculationResult {
  valid: boolean;
  errorCode?:
    | "INVALID_ATTENDANCE_DATE"
    | "INVALID_TIME_FORMAT"
    | "INVALID_TIME_RANGE"
    | "INVALID_STATUS"
    | "INVALID_STATUS_TIME_COMBINATION";
  errorMessage?: string;
  normalizedDate: string;
  checkIn: string | null;
  checkOut: string | null;
  checkInHHMM: string | null;
  checkOutHHMM: string | null;
  checkOutDate: string | null;
  isOvernightShift: boolean;
  isIncomplete: boolean;
  incompleteReason: "MISSING_CHECK_OUT" | "MISSING_CHECK_IN" | null;
  grossMinutes: number;
  breakMinutesApplied: number;
  netMinutes: number;
  grossHours: number;
  realHours: number;
  plannedHours: number;
  variance: number;
  status: ManualOverrideStatus;
  suggestedStatus: ManualOverrideStatus | null;
  hasScheduleRule: boolean;
  lateMinutes: number;
  displayDuration: string;
}

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

export function resolveBusinessTimezone(tz?: string | null): string {
  const candidate = typeof tz === "string" && tz.trim() ? tz.trim() : DEFAULT_BUSINESS_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_BUSINESS_TIMEZONE;
  }
}

/**
 * Returns YYYY-MM-DD in the tenant's business timezone (default: America/Port-au-Prince).
 * Never relies on UTC toISOString().split("T")[0] which shifts evening punches to tomorrow.
 */
export function getTodayInBusinessTimezone(
  timezone?: string | null,
  now: Date = new Date()
): string {
  const safeTz = resolveBusinessTimezone(timezone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);

  const year = parts.find((p) => p.type === "year")?.value || "";
  const month = parts.find((p) => p.type === "month")?.value || "";
  const day = parts.find((p) => p.type === "day")?.value || "";
  return `${year}-${month}-${day}`;
}

export function isValidDateOnly(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  const match = DATE_ONLY_REGEX.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function addDaysToDateOnly(dateStr: string, deltaDays: number): string {
  const match = DATE_ONLY_REGEX.exec(dateStr.trim());
  if (!match) return dateStr;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseTimeToMinutes(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = TIME_REGEX.exec(trimmed);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;
  return hours * 60 + minutes + seconds / 60;
}

export function normalizeTimeHHMM(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = TIME_REGEX.exec(trimmed);
  if (!match) return null;
  return `${match[1]}:${match[2]}`;
}

export function normalizeTimeHHMMSS(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = TIME_REGEX.exec(trimmed);
  if (!match) return null;
  const sec = match[3] ?? "00";
  return `${match[1]}:${match[2]}:${sec}`;
}

export function formatMinutesAsDurationLabel(totalMinutes: number): string {
  const safe = Math.max(0, Math.round(totalMinutes));
  const hours = Math.floor(safe / 60);
  const mins = safe % 60;
  if (mins === 0) return `${hours}h 00min`;
  return `${hours}h ${String(mins).padStart(2, "0")}min`;
}

export function normalizeManualOverrideStatus(raw: unknown): ManualOverrideStatus | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (upper === "NORMAL" || upper === "PRESENT" || upper === "PRÉSENT") return "NORMAL";
  if (upper === "LATE" || upper === "EN_RETARD") return "LATE";
  if (upper === "ABSENT") return "ABSENT";
  if (upper === "EXCUSED" || upper === "EXCUSE" || upper === "ABSENCE_EXCUSEE") return "EXCUSED";
  return null;
}

/**
 * Evaluates a coherent status suggestion ONLY when a tenant/employee scheduledStartTime is explicitly configured.
 * Never hardcodes 08:00 as a global threshold.
 */
export function evaluateSuggestedStatus(params: {
  checkInMinutes: number | null;
  rules?: TenantAttendanceRulesConfig | null;
}): {
  suggestedStatus: ManualOverrideStatus;
  hasScheduleRule: boolean;
  lateMinutes: number;
} {
  const { checkInMinutes, rules } = params;
  if (checkInMinutes === null) {
    return { suggestedStatus: "NORMAL", hasScheduleRule: false, lateMinutes: 0 };
  }

  const scheduledStartMinutes = parseTimeToMinutes(rules?.scheduledStartTime);
  if (scheduledStartMinutes === null) {
    return { suggestedStatus: "NORMAL", hasScheduleRule: false, lateMinutes: 0 };
  }

  const tolerance =
    typeof rules?.lateToleranceMinutes === "number" &&
    Number.isFinite(rules.lateToleranceMinutes) &&
    rules.lateToleranceMinutes >= 0
      ? rules.lateToleranceMinutes
      : 0;

  const delta = Math.round(checkInMinutes - scheduledStartMinutes);
  if (delta > tolerance) {
    return {
      suggestedStatus: "LATE",
      hasScheduleRule: true,
      lateMinutes: delta
    };
  }

  return {
    suggestedStatus: "NORMAL",
    hasScheduleRule: true,
    lateMinutes: 0
  };
}

export function validateOverrideJustification(raw: unknown): {
  valid: boolean;
  trimmed: string;
  errorMessage?: string;
} {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return {
      valid: false,
      trimmed: "",
      errorMessage: "Une justification est obligatoire pour toute dérogation de pointage."
    };
  }
  if (trimmed.length < 3) {
    return {
      valid: false,
      trimmed,
      errorMessage: "La justification doit contenir au moins 3 caractères."
    };
  }
  return { valid: true, trimmed };
}

function roundHours(hours: number): number {
  return Math.round(hours * 100) / 100;
}

function extractConfiguredBreakMinutes(rules?: TenantAttendanceRulesConfig | null): number {
  if (!rules) return 0;
  const raw =
    typeof rules.unpaidBreakMinutes === "number"
      ? rules.unpaidBreakMinutes
      : typeof rules.breakMinutes === "number"
        ? rules.breakMinutes
        : 0;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Math.round(raw), 240);
}

/**
 * Pure, deterministic SSOT calculation for manual attendance overrides.
 * Shared identically between frontend preview and backend ServerAttendanceService validation/persistence.
 */
export function computeManualOverrideMetrics(
  input: ManualOverrideCalculationInput
): ManualOverrideCalculationResult {
  const rawDate = typeof input.date === "string" ? input.date.trim() : "";
  const defaultPlanned =
    typeof input.plannedHours === "number" && Number.isFinite(input.plannedHours) && input.plannedHours >= 0
      ? roundHours(input.plannedHours)
      : typeof input.rules?.standardHoursPerDay === "number" &&
          Number.isFinite(input.rules.standardHoursPerDay) &&
          input.rules.standardHoursPerDay >= 0
        ? roundHours(input.rules.standardHoursPerDay)
        : 8;

  const baseError = (
    errorCode: NonNullable<ManualOverrideCalculationResult["errorCode"]>,
    errorMessage: string
  ): ManualOverrideCalculationResult => ({
    valid: false,
    errorCode,
    errorMessage,
    normalizedDate: rawDate,
    checkIn: null,
    checkOut: null,
    checkInHHMM: null,
    checkOutHHMM: null,
    checkOutDate: null,
    isOvernightShift: false,
    isIncomplete: false,
    incompleteReason: null,
    grossMinutes: 0,
    breakMinutesApplied: 0,
    netMinutes: 0,
    grossHours: 0,
    realHours: 0,
    plannedHours: defaultPlanned,
    variance: calculateAttendanceVariance(0, defaultPlanned, 2),
    status: "NORMAL",
    suggestedStatus: null,
    hasScheduleRule: false,
    lateMinutes: 0,
    displayDuration: "—"
  });

  if (!isValidDateOnly(rawDate)) {
    return baseError("INVALID_ATTENDANCE_DATE", "Date de pointage invalide (format attendu YYYY-MM-DD).");
  }

  const rawCheckIn = typeof input.checkIn === "string" ? input.checkIn.trim() : "";
  const rawCheckOut = typeof input.checkOut === "string" ? input.checkOut.trim() : "";

  if (rawCheckIn && parseTimeToMinutes(rawCheckIn) === null) {
    return baseError("INVALID_TIME_FORMAT", "Format d'heure d'entrée invalide (HH:mm attendu).");
  }
  if (rawCheckOut && parseTimeToMinutes(rawCheckOut) === null) {
    return baseError("INVALID_TIME_FORMAT", "Format d'heure de sortie invalide (HH:mm attendu).");
  }

  const checkInMinutes = parseTimeToMinutes(rawCheckIn);
  const checkOutMinutes = parseTimeToMinutes(rawCheckOut);
  const checkInNorm = normalizeTimeHHMMSS(rawCheckIn);
  const checkOutNorm = normalizeTimeHHMMSS(rawCheckOut);
  const checkInHHMM = normalizeTimeHHMM(rawCheckIn);
  const checkOutHHMM = normalizeTimeHHMM(rawCheckOut);

  let resolvedStatus: ManualOverrideStatus;
  if (input.status !== undefined && input.status !== null && String(input.status).trim() !== "") {
    const parsed = normalizeManualOverrideStatus(input.status);
    if (!parsed) {
      return baseError(
        "INVALID_STATUS",
        "Statut de présence invalide. Valeurs autorisées : NORMAL, LATE, ABSENT, EXCUSED."
      );
    }
    resolvedStatus = parsed;
  } else {
    resolvedStatus = evaluateSuggestedStatus({
      checkInMinutes,
      rules: input.rules
    }).suggestedStatus;
  }

  const scheduleEval = evaluateSuggestedStatus({
    checkInMinutes,
    rules: input.rules
  });

  // Explicit ABSENT / EXCUSED rules: cannot carry contradictory punch times
  if (resolvedStatus === "ABSENT" || resolvedStatus === "EXCUSED") {
    if (checkInMinutes !== null || checkOutMinutes !== null) {
      return baseError(
        "INVALID_STATUS_TIME_COMBINATION",
        `Le statut ${resolvedStatus === "ABSENT" ? "ABSENT" : "EXCUSED"} ne doit pas contenir d'heures d'entrée ou de sortie. Effacez les heures ou choisissez un statut de présence.`
      );
    }

    return {
      valid: true,
      normalizedDate: rawDate,
      checkIn: null,
      checkOut: null,
      checkInHHMM: null,
      checkOutHHMM: null,
      checkOutDate: null,
      isOvernightShift: false,
      isIncomplete: false,
      incompleteReason: null,
      grossMinutes: 0,
      breakMinutesApplied: 0,
      netMinutes: 0,
      grossHours: 0,
      realHours: 0,
      plannedHours: defaultPlanned,
      variance: calculateAttendanceVariance(0, defaultPlanned, 2),
      status: resolvedStatus,
      suggestedStatus: resolvedStatus,
      hasScheduleRule: scheduleEval.hasScheduleRule,
      lateMinutes: 0,
      displayDuration: "0h 00min"
    };
  }

  // Present statuses (NORMAL / LATE) with neither punch -> incomplete punch (never invent 08:00/16:00!)
  if (checkInMinutes === null && checkOutMinutes === null) {
    return baseError(
      "INVALID_STATUS_TIME_COMBINATION",
      "Veuillez saisir au moins une heure d'entrée ou sélectionner le statut ABSENT / EXCUSED."
    );
  }

  // Incomplete punch: only check-in OR only check-out
  if (checkInMinutes !== null && checkOutMinutes === null) {
    return {
      valid: true,
      normalizedDate: rawDate,
      checkIn: checkInNorm,
      checkOut: null,
      checkInHHMM,
      checkOutHHMM: null,
      checkOutDate: null,
      isOvernightShift: false,
      isIncomplete: true,
      incompleteReason: "MISSING_CHECK_OUT",
      grossMinutes: 0,
      breakMinutesApplied: 0,
      netMinutes: 0,
      grossHours: 0,
      realHours: 0,
      plannedHours: defaultPlanned,
      variance: calculateAttendanceVariance(0, defaultPlanned, 2),
      status: resolvedStatus,
      suggestedStatus: scheduleEval.suggestedStatus,
      hasScheduleRule: scheduleEval.hasScheduleRule,
      lateMinutes: scheduleEval.lateMinutes,
      displayDuration: "Pointage incomplet"
    };
  }

  if (checkInMinutes === null && checkOutMinutes !== null) {
    return {
      valid: true,
      normalizedDate: rawDate,
      checkIn: null,
      checkOut: checkOutNorm,
      checkInHHMM: null,
      checkOutHHMM,
      checkOutDate: rawDate,
      isOvernightShift: false,
      isIncomplete: true,
      incompleteReason: "MISSING_CHECK_IN",
      grossMinutes: 0,
      breakMinutesApplied: 0,
      netMinutes: 0,
      grossHours: 0,
      realHours: 0,
      plannedHours: defaultPlanned,
      variance: calculateAttendanceVariance(0, defaultPlanned, 2),
      status: resolvedStatus,
      suggestedStatus: scheduleEval.suggestedStatus,
      hasScheduleRule: scheduleEval.hasScheduleRule,
      lateMinutes: 0,
      displayDuration: "Pointage incomplet"
    };
  }

  // Both check-in and check-out provided
  const startMin = checkInMinutes!;
  const endMin = checkOutMinutes!;

  if (Math.abs(endMin - startMin) < 0.001) {
    return baseError(
      "INVALID_TIME_RANGE",
      "L'heure de sortie ne peut pas être identique à l'heure d'entrée."
    );
  }

  let isOvernightShift = false;
  let grossMinutes: number;
  let checkOutDate = rawDate;

  if (endMin < startMin) {
    if (input.allowOvernight === false) {
      return baseError(
        "INVALID_TIME_RANGE",
        "L'heure de sortie est antérieure à l'heure d'entrée."
      );
    }
    isOvernightShift = true;
    grossMinutes = 1440 - startMin + endMin;
    checkOutDate = addDaysToDateOnly(rawDate, 1);
  } else {
    grossMinutes = endMin - startMin;
  }

  if (grossMinutes <= 0 || grossMinutes >= 1440) {
    return baseError(
      "INVALID_TIME_RANGE",
      "La durée de présence calculée est hors plage valide (doit être comprise entre 1 minute et 24 heures)."
    );
  }

  // Only deduct break when explicitly configured in tenant rules (never invent a default break)
  const configuredBreak = extractConfiguredBreakMinutes(input.rules);
  const minThresholdHours =
    typeof input.rules?.autoDeductBreakAfterHours === "number" &&
    Number.isFinite(input.rules.autoDeductBreakAfterHours) &&
    input.rules.autoDeductBreakAfterHours > 0
      ? input.rules.autoDeductBreakAfterHours
      : 0;
  const breakMinutesApplied =
    configuredBreak > 0 &&
    grossMinutes > configuredBreak &&
    (minThresholdHours === 0 || grossMinutes >= minThresholdHours * 60)
      ? configuredBreak
      : 0;

  const netMinutes = Math.max(0, grossMinutes - breakMinutesApplied);
  const grossHours = roundHours(grossMinutes / 60);
  const realHours = roundHours(netMinutes / 60);
  const variance = calculateAttendanceVariance(realHours, defaultPlanned, 2);

  return {
    valid: true,
    normalizedDate: rawDate,
    checkIn: checkInNorm,
    checkOut: checkOutNorm,
    checkInHHMM,
    checkOutHHMM,
    checkOutDate,
    isOvernightShift,
    isIncomplete: false,
    incompleteReason: null,
    grossMinutes: Math.round(grossMinutes),
    breakMinutesApplied,
    netMinutes: Math.round(netMinutes),
    grossHours,
    realHours,
    plannedHours: defaultPlanned,
    variance,
    status: resolvedStatus,
    suggestedStatus: scheduleEval.suggestedStatus,
    hasScheduleRule: scheduleEval.hasScheduleRule,
    lateMinutes: scheduleEval.lateMinutes,
    displayDuration: formatMinutesAsDurationLabel(netMinutes)
  };
}
