import type { Branch, Role } from "../../../types";
import type { PICFilters, PICPeriod } from "../types";
import { isValidIsoDateStr } from "../../../utils/dateNormalization";

export const UNASSIGNED_BRANCH_SENTINEL = "__UNASSIGNED_BRANCH__";

export const BRANCH_RESTRICTED_ROLES = new Set([
  "MANAGER",
  "SUPERVISOR",
  "BRANCH_MANAGER",
]);

export const VALID_BI_TABS = new Set([
  "executive",
  "workforce",
  "payroll",
  "cost_center",
  "ai_reports",
  "predictive",
]);

export const PERFORMANCE_QUERY_LIMITS = {
  transactions: 2500,
  payrollRecords: 2000,
  attendanceRecords: 2500,
  attendanceLogs: 2500,
  employees: 1000,
  branches: 200,
  departments: 300,
  snapshots: 200,
  invoices: 2000,
  payrollCycles: 300,
  contracts: 1000,
} as const;

export interface PreviousPeriodRange {
  startDate: string;
  endDate: string;
  label: string;
  daysCount: number;
}

export interface PerformanceQueryBounds {
  isBounded: boolean;
  currentStartDate: string;
  currentEndDate: string;
  previousPeriod: PreviousPeriodRange | null;
  queryStartDate: string;
  queryEndDate: string;
  limits: typeof PERFORMANCE_QUERY_LIMITS;
}

/**
 * Formats a Date into local calendar YYYY-MM-DD without UTC drift.
 */
export function formatLocalCalendarDate(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseIsoCalendarParts(iso: string): { year: number; month: number; day: number } | null {
  if (!isValidIsoDateStr(iso)) return null;
  const [year, month, day] = iso.split("-").map(Number);
  return { year, month, day };
}

function addCalendarDays(iso: string, deltaDays: number): string {
  const parts = parseIsoCalendarParts(iso);
  if (!parts) return "";
  const d = new Date(parts.year, parts.month - 1, parts.day);
  d.setDate(d.getDate() + deltaDays);
  return formatLocalCalendarDate(d);
}

function diffCalendarDaysInclusive(startIso: string, endIso: string): number {
  const s = parseIsoCalendarParts(startIso);
  const e = parseIsoCalendarParts(endIso);
  if (!s || !e) return 0;
  const startUtc = Date.UTC(s.year, s.month - 1, s.day);
  const endUtc = Date.UTC(e.year, e.month - 1, e.day);
  return Math.floor((endUtc - startUtc) / (24 * 60 * 60 * 1000)) + 1;
}

/**
 * Calculates local calendar start/end dates for a preset period (zero UTC shift).
 */
export function calculateLocalDateRangeForPeriod(
  period: PICPeriod,
  refDate: Date = new Date()
): { startDate: string; endDate: string } {
  const today = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
  const endIso = formatLocalCalendarDate(today);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());

  switch (period) {
    case "all":
      return { startDate: "", endDate: "" };
    case "7d":
      start.setDate(today.getDate() - 7);
      return { startDate: formatLocalCalendarDate(start), endDate: endIso };
    case "30d":
      start.setDate(today.getDate() - 30);
      return { startDate: formatLocalCalendarDate(start), endDate: endIso };
    case "this_month": {
      const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
      const endOfMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0);
      return {
        startDate: formatLocalCalendarDate(startOfMonth),
        endDate: formatLocalCalendarDate(endOfMonth),
      };
    }
    case "last_month": {
      const firstOfLastMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const lastOfLastMonth = new Date(today.getFullYear(), today.getMonth(), 0);
      return {
        startDate: formatLocalCalendarDate(firstOfLastMonth),
        endDate: formatLocalCalendarDate(lastOfLastMonth),
      };
    }
    case "quarter":
      start.setDate(today.getDate() - 90);
      return { startDate: formatLocalCalendarDate(start), endDate: endIso };
    case "year":
      start.setDate(today.getDate() - 365);
      return { startDate: formatLocalCalendarDate(start), endDate: endIso };
    case "custom":
    default:
      return { startDate: "", endDate: "" };
  }
}

/**
 * Computes the exact N-1 comparative period matching period N.
 * - Full calendar month -> exact previous calendar month.
 * - Full calendar year (Jan 1..Dec 31) -> exact previous calendar year.
 * - Quarter / rolling / custom -> contiguous preceding window of identical inclusive day count.
 * - Unbounded ("all" or invalid bounds) -> null (no comparative period).
 */
export function computePreviousPeriodRange(
  period: PICPeriod | string | undefined,
  startDate?: string,
  endDate?: string
): PreviousPeriodRange | null {
  if (period === "all" || !startDate || !endDate) return null;
  if (!isValidIsoDateStr(startDate) || !isValidIsoDateStr(endDate)) return null;
  if (startDate > endDate) return null;

  const s = parseIsoCalendarParts(startDate)!;
  const e = parseIsoCalendarParts(endDate)!;
  const lastDayOfStartMonth = new Date(s.year, s.month, 0).getDate();
  const isFullCalendarMonth =
    s.year === e.year &&
    s.month === e.month &&
    s.day === 1 &&
    e.day === lastDayOfStartMonth;

  if (period === "this_month" || period === "last_month" || isFullCalendarMonth) {
    const prevFirst = new Date(s.year, s.month - 2, 1);
    const prevLast = new Date(s.year, s.month - 1, 0);
    const prevStart = formatLocalCalendarDate(prevFirst);
    const prevEnd = formatLocalCalendarDate(prevLast);
    return {
      startDate: prevStart,
      endDate: prevEnd,
      label: "Mois précédent",
      daysCount: diffCalendarDaysInclusive(prevStart, prevEnd),
    };
  }

  const isFullCalendarYear =
    s.year === e.year && s.month === 1 && s.day === 1 && e.month === 12 && e.day === 31;
  if (isFullCalendarYear) {
    const prevStart = `${s.year - 1}-01-01`;
    const prevEnd = `${s.year - 1}-12-31`;
    return {
      startDate: prevStart,
      endDate: prevEnd,
      label: "Année précédente",
      daysCount: diffCalendarDaysInclusive(prevStart, prevEnd),
    };
  }

  const daysCount = diffCalendarDaysInclusive(startDate, endDate);
  const prevEnd = addCalendarDays(startDate, -1);
  const prevStart = addCalendarDays(prevEnd, -(daysCount - 1));
  const label =
    period === "quarter"
      ? "Trimestre précédent"
      : period === "year"
        ? "Année précédente"
        : "Période précédente";

  return {
    startDate: prevStart,
    endDate: prevEnd,
    label,
    daysCount,
  };
}

/**
 * Computes bounded query date window for PerformanceRepository (covering N and optionally N-1).
 */
export function buildPerformanceQueryBounds(
  filters?: Partial<PICFilters>,
  includePreviousPeriod: boolean = true
): PerformanceQueryBounds {
  const startDate = filters?.startDate && isValidIsoDateStr(filters.startDate) ? filters.startDate : "";
  const endDate = filters?.endDate && isValidIsoDateStr(filters.endDate) ? filters.endDate : "";
  const hasValidRange = Boolean(startDate && endDate && startDate <= endDate);

  const previousPeriod =
    hasValidRange && includePreviousPeriod
      ? computePreviousPeriodRange(filters?.period, startDate, endDate)
      : null;

  const queryStartDate = previousPeriod?.startDate || startDate;
  const queryEndDate = endDate;

  return {
    isBounded: Boolean(queryStartDate || queryEndDate),
    currentStartDate: startDate,
    currentEndDate: endDate,
    previousPeriod,
    queryStartDate,
    queryEndDate,
    limits: PERFORMANCE_QUERY_LIMITS,
  };
}

/**
 * Fail-closed branch scope enforcement for MANAGER and SUPERVISOR roles.
 * Never allows a branch-restricted role to widen scope to "ALL" or another branch.
 */
export function resolveScopedBranchIdStrict(
  requestedBranchId: string,
  currentRole?: Role | string,
  currentBranch?: Pick<Branch, "id"> | null
): string {
  const roleUpper = String(currentRole || "").trim().toUpperCase();
  if (BRANCH_RESTRICTED_ROLES.has(roleUpper)) {
    if (currentBranch?.id) {
      return currentBranch.id;
    }
    return UNASSIGNED_BRANCH_SENTINEL;
  }
  return requestedBranchId || "ALL";
}

/**
 * Checks whether a role is restricted to an assigned branch.
 */
export function isBranchRestrictedRole(currentRole?: Role | string): boolean {
  return BRANCH_RESTRICTED_ROLES.has(String(currentRole || "").trim().toUpperCase());
}

/**
 * Builds a tenant- and user-isolated localStorage key for analytics filters.
 */
export function buildScopedFilterStorageKey(
  businessId?: string | null,
  userId?: string | null
): string {
  const safeBiz = String(businessId || "default").trim() || "default";
  const safeUser = String(userId || "anon").trim() || "anon";
  return `finops_executive_filters_v3:${safeBiz}:${safeUser}`;
}

export interface SanitizedAnalyticsUrlFilters {
  startDate?: string;
  endDate?: string;
  branchId?: string;
  departmentId?: string;
  accountingBasis?: "CASH" | "ACCRUAL";
  presentationMode?: "SIMPLIFIED" | "EXPERT";
  currency?: "HTG" | "USD";
  biTab?: string;
}

/**
 * Parses and strictly validates analytics filter parameters from URL search string.
 * Rejects invalid dates/enums and enforces role branch restrictions (fail-closed).
 */
export function parseAndValidateAnalyticsUrlParams(
  search: string,
  currentRole?: Role | string,
  currentBranch?: Pick<Branch, "id"> | null
): SanitizedAnalyticsUrlFilters {
  const result: SanitizedAnalyticsUrlFilters = {};
  if (!search) return result;

  const params = new URLSearchParams(search);
  const rawStart = params.get("startDate")?.trim();
  const rawEnd = params.get("endDate")?.trim();
  if (rawStart && rawEnd && isValidIsoDateStr(rawStart) && isValidIsoDateStr(rawEnd) && rawStart <= rawEnd) {
    result.startDate = rawStart;
    result.endDate = rawEnd;
  }

  const rawBranch = params.get("branchId")?.trim();
  if (rawBranch && /^[a-zA-Z0-9_-]{1,80}$/.test(rawBranch)) {
    result.branchId = resolveScopedBranchIdStrict(rawBranch, currentRole, currentBranch);
  } else if (isBranchRestrictedRole(currentRole)) {
    result.branchId = resolveScopedBranchIdStrict("ALL", currentRole, currentBranch);
  }

  const rawDept = params.get("departmentId")?.trim();
  if (rawDept && /^[a-zA-Z0-9_-]{1,80}$/.test(rawDept)) {
    result.departmentId = rawDept;
  }

  const rawBasis = params.get("accountingBasis")?.trim().toUpperCase();
  if (rawBasis === "CASH" || rawBasis === "ACCRUAL") {
    result.accountingBasis = rawBasis;
  }

  const rawMode = params.get("presentationMode")?.trim().toUpperCase();
  if (rawMode === "SIMPLIFIED" || rawMode === "EXPERT") {
    result.presentationMode = rawMode;
  }

  const rawCurrency = params.get("currency")?.trim().toUpperCase();
  if (rawCurrency === "HTG" || rawCurrency === "USD") {
    result.currency = rawCurrency;
  }

  const rawBiTab = params.get("biTab")?.trim();
  if (rawBiTab && VALID_BI_TABS.has(rawBiTab)) {
    result.biTab = rawBiTab;
  }

  return result;
}

/**
 * Builds an updated URL search string preserving unrelated route params (e.g. tab=dashboard)
 * while syncing non-PII analytics filter parameters (never exposes employeeId/email/etc.).
 */
export function buildSyncedAnalyticsUrlSearch(
  currentSearch: string,
  filters: {
    startDate?: string;
    endDate?: string;
    branchId?: string;
    departmentId?: string;
    accountingBasis?: "CASH" | "ACCRUAL";
    presentationMode?: "SIMPLIFIED" | "EXPERT";
    currency?: string;
    biTab?: string;
  }
): string {
  const params = new URLSearchParams(currentSearch);

  const setOrDelete = (key: string, val?: string, omitIf?: string) => {
    if (!val || (omitIf !== undefined && val === omitIf)) {
      params.delete(key);
    } else {
      params.set(key, val);
    }
  };

  setOrDelete("startDate", filters.startDate && isValidIsoDateStr(filters.startDate) ? filters.startDate : undefined);
  setOrDelete("endDate", filters.endDate && isValidIsoDateStr(filters.endDate) ? filters.endDate : undefined);
  setOrDelete(
    "branchId",
    filters.branchId && filters.branchId !== UNASSIGNED_BRANCH_SENTINEL ? filters.branchId : undefined,
    "ALL"
  );
  setOrDelete("departmentId", filters.departmentId, "ALL");
  setOrDelete("accountingBasis", filters.accountingBasis);
  setOrDelete("presentationMode", filters.presentationMode);
  setOrDelete(
    "currency",
    filters.currency === "USD" || filters.currency === "HTG" ? filters.currency : undefined
  );
  setOrDelete("biTab", filters.biTab && VALID_BI_TABS.has(filters.biTab) ? filters.biTab : undefined);

  // Never expose PII in URL
  params.delete("employeeId");
  params.delete("email");

  const qs = params.toString();
  return qs ? `?${qs}` : "";
}
