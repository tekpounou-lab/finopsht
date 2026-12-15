import { ExecutiveScoreEngine } from "./ExecutiveScoreEngine";
import {
  toDateOnly,
  matchesDateFilter,
  resolveAnalyticsTxDate,
  resolveAnalyticsAttendanceDate,
  resolveAnalyticsPayrollDate,
} from "../../../utils/dateNormalization";
import { ReferenceResolver } from "../../../services/ReferenceResolver";
import { evaluateAttendanceRecordForDisplay } from "../../attendance/attendanceCalculator";
import { getTodayInBusinessTimezone } from "../../attendance/manualOverrideCalculator";
import {
  Employee,
  LedgerTransaction,
  AttendanceRecord,
  PayrollRecord,
  Branch,
  Department,
  EmployeeContract,
  EmployeeDepartmentActivity,
  PayrollCycle,
} from "../../../types";
import type { Invoice } from "../../../types/crm";
import type { CashSettlement } from "../../../types/cash-basis";
import { isEffectiveCashMovement } from "../../cash/types/NormalizedCashMovement";
import { filterOperationalEmployees, isOperationalEmployee } from "../../../services/workforce/EmployeeEligibilityService";
import { WorkforceProfitabilityEngine } from "./WorkforceProfitabilityEngine";
import { TaxPolicyEngine } from "../../../services/payroll/TaxPolicyEngine";
import { CashBasisEngine as CanonicalCashEngine } from "../../cash/engine/CashBasisEngine";
import { CHART_OF_ACCOUNTS } from "../../../constants/finance";
import { TreasuryClassification } from "../../cash/classification/TreasuryClassification";
import { NormalizationContext, NormalizedAmountResolver } from "../utils/NormalizedAmountResolver";
import {
  AnalyticsPeriod,
  AnalyticsSnapshot,
  KPIComparison,
  BranchPerformance,
  DepartmentPerformance,
  EmployeeScorecard,
  TrendPoint,
  Anomaly,
  ShortTermForecast,
} from "../types";

export interface DateRange {
  startDate: string;
  endDate: string;
}

export interface EmployeeContractualHoursResolution {
  dailyHours: number | null;
  weeklyHours: number | null;
  workingDaysPerWeek: number;
  isIncompleteConfig: boolean;
  resolutionSource: "CONTRACT_DAILY" | "CONTRACT_WEEKLY" | "TENANT_ATTENDANCE_RULES" | "INCOMPLETE_CONFIG";
}

export function resolveEmployeeContractualHours(
  employee: Employee,
  contract?: EmployeeContract,
  businessSettings?: any
): EmployeeContractualHoursResolution {
  const configuredWorkingDays =
    (Array.isArray(businessSettings?.workingDays) && businessSettings.workingDays.length > 0
      ? businessSettings.workingDays
      : null) ||
    (Array.isArray(businessSettings?.attendanceRules?.workingDays) && businessSettings.attendanceRules.workingDays.length > 0
      ? businessSettings.attendanceRules.workingDays
      : null);
  const tenantWorkingDays = configuredWorkingDays ? configuredWorkingDays.length : 6;

  const contractDaily = (contract as any)?.dailyHours ?? (employee as any)?.dailyHours ?? (employee as any)?.daily_hours ?? (contract as any)?.daily_hours;
  if (typeof contractDaily === "number" && !isNaN(contractDaily) && contractDaily > 0) {
    const empDays = (contract as any)?.workingDaysPerWeek || (employee as any)?.workingDaysPerWeek || tenantWorkingDays;
    return {
      dailyHours: contractDaily,
      weeklyHours: contractDaily * empDays,
      workingDaysPerWeek: empDays,
      isIncompleteConfig: false,
      resolutionSource: "CONTRACT_DAILY",
    };
  }

  const contractWeekly = (contract as any)?.weeklyHours ?? (employee as any)?.weeklyHours ?? (employee as any)?.weekly_hours ?? (contract as any)?.weekly_hours ?? (employee as any)?.contractualHoursPerWeek ?? (contract as any)?.contractualHoursPerWeek;
  if (typeof contractWeekly === "number" && !isNaN(contractWeekly) && contractWeekly > 0) {
    const empDays = (contract as any)?.workingDaysPerWeek || (employee as any)?.workingDaysPerWeek || tenantWorkingDays;
    const derivedDaily = Number((contractWeekly / Math.max(1, empDays)).toFixed(2));
    return {
      dailyHours: derivedDaily,
      weeklyHours: contractWeekly,
      workingDaysPerWeek: empDays,
      isIncompleteConfig: false,
      resolutionSource: "CONTRACT_WEEKLY",
    };
  }

  const rulesDaily =
    businessSettings?.standardHoursPerDay ??
    businessSettings?.standard_hours_per_day ??
    businessSettings?.attendanceRules?.standardHoursPerDay ??
    businessSettings?.attendance_rules?.standardHoursPerDay ??
    businessSettings?.dailyHours ??
    businessSettings?.daily_hours;
  if (typeof rulesDaily === "number" && !isNaN(rulesDaily) && rulesDaily > 0) {
    const empDays = (contract as any)?.workingDaysPerWeek || (employee as any)?.workingDaysPerWeek || tenantWorkingDays;
    return {
      dailyHours: rulesDaily,
      weeklyHours: rulesDaily * empDays,
      workingDaysPerWeek: empDays,
      isIncompleteConfig: false,
      resolutionSource: "TENANT_ATTENDANCE_RULES",
    };
  }

  return {
    dailyHours: null,
    weeklyHours: null,
    workingDaysPerWeek: tenantWorkingDays,
    isIncompleteConfig: true,
    resolutionSource: "INCOMPLETE_CONFIG",
  };
}

/**
 * Canonical helper to determine if an account code represents a balance sheet liability (Class 2).
 */
export function isLiabilityAccount(accountCode?: string): boolean {
  if (!accountCode) return false;
  const normalized = accountCode.trim().toUpperCase();
  if (normalized.startsWith("2")) return true;
  const canonicalLiabilities = Object.values(CHART_OF_ACCOUNTS.LIABILITIES) as string[];
  if (canonicalLiabilities.some((ac) => normalized === ac.toUpperCase() || normalized.startsWith(ac.toUpperCase()))) {
    return true;
  }
  if (
    normalized.includes("PAYABLE") ||
    normalized.includes("TAXES_PAYABLE") ||
    normalized.includes("COTISATION") ||
    normalized.includes("DETTE") ||
    normalized.includes("PASSIF")
  ) {
    return true;
  }
  return false;
}

/**
 * Canonical helper to determine if an account code represents a treasury asset account (Class 10).
 */
export function isTreasuryAccount(accountCode?: string): boolean {
  if (!accountCode) return false;
  const normalized = accountCode.trim().toUpperCase();
  if (normalized.startsWith("10") || normalized === "1000_CASH" || normalized === "1010_BANK") {
    return true;
  }
  try {
    return TreasuryClassification.classify({ accountCode: normalized }).isTreasury;
  } catch {
    return (
      normalized.includes("CASH") ||
      normalized.includes("BANK") ||
      normalized.includes("BANQUE") ||
      normalized.includes("CAISSE") ||
      normalized.includes("SAFE") ||
      normalized.includes("COFFRE") ||
      normalized.includes("TILL")
    );
  }
}

/**
 * Canonical helper to determine if an account code represents an expense account (Class 5).
 */
export function isExpenseAccount(accountCode?: string): boolean {
  if (!accountCode) return false;
  const normalized = accountCode.trim().toUpperCase();
  if (normalized.startsWith("5") || normalized.startsWith("6")) return true;
  const canonicalExpenses = Object.values(CHART_OF_ACCOUNTS.EXPENSES) as string[];
  if (canonicalExpenses.some((ac) => normalized === ac.toUpperCase() || normalized.startsWith(ac.toUpperCase()))) {
    return true;
  }
  if (normalized === "5110_EMPLOYER_TAX_EXPENSE") return true;
  if (
    normalized.includes("EXPENSE") ||
    normalized.includes("CHARGE") ||
    normalized.includes("DEPENSE") ||
    normalized.includes("DÉPENSE")
  ) {
    return true;
  }
  return false;
}

/**
 * Canonical helper to determine if an account code represents a payroll expense account (Class 5 payroll).
 */
export function isPayrollExpenseAccount(accountCode?: string): boolean {
  if (!accountCode) return false;
  const normalized = accountCode.trim().toUpperCase();
  if (
    normalized === "5100_PAYROLL_EXPENSE" ||
    normalized === "5110_EMPLOYER_TAX_EXPENSE" ||
    normalized === "5000_PAYROLL_EXPENSE" ||
    normalized === "5050_COMMISSIONS_EXPENSE" ||
    normalized === CHART_OF_ACCOUNTS.EXPENSES.PAYROLL ||
    normalized === CHART_OF_ACCOUNTS.EXPENSES.PAYROLL_TOTAL_MASS ||
    normalized === CHART_OF_ACCOUNTS.EXPENSES.COMMISSIONS
  ) {
    return true;
  }
  if (
    normalized.startsWith("5") &&
    (normalized.includes("PAYROLL") ||
      normalized.includes("SALAIRE") ||
      normalized.includes("PAIE") ||
      normalized.includes("EMPLOYER_TAX") ||
      normalized.includes("TAX_EXPENSE"))
  ) {
    return true;
  }
  return false;
}

/**
 * Determines whether a transaction is a balance sheet liability settlement.
 * (e.g. DEBIT 2100_ONA_TAXES_PAYABLE / CREDIT 1010_BANK).
 * These transactions reduce liability and cash, but do NOT create P&L expense.
 */
export function isLiabilitySettlementTransaction(tx: LedgerTransaction | any): boolean {
  if (!tx) return false;
  const debitAcc = (tx.debit_account || tx.debitAccount || "").toString().trim().toUpperCase();
  if (debitAcc && isLiabilityAccount(debitAcc)) {
    return true;
  }
  return false;
}

/**
 * Determines whether a transaction is an internal treasury movement.
 * (e.g. DEBIT 1010_BANK / CREDIT 1000_CASH, or EXCHANGE between bank accounts).
 */
export function isTreasuryTransferTransaction(tx: LedgerTransaction | any): boolean {
  if (!tx) return false;
  const debitAcc = (tx.debit_account || tx.debitAccount || "").toString().trim().toUpperCase();
  const creditAcc = (tx.credit_account || tx.creditAccount || "").toString().trim().toUpperCase();
  if (debitAcc && isTreasuryAccount(debitAcc) && creditAcc && isTreasuryAccount(creditAcc)) {
    return true;
  }
  const typeUpper = (tx.type || "").toUpperCase();
  if ((typeUpper === "TRANSFER" || typeUpper === "EXCHANGE") && !isExpenseAccount(debitAcc) && !isLiabilityAccount(debitAcc)) {
    return true;
  }
  return false;
}

/**
 * Determines whether a transaction represents genuine GL payroll expense recognition.
 * Strictly separates economic expense recognition from liability settlements and treasury transfers (DEF-15.1-01).
 */
export function isPayrollExpenseTransaction(tx: LedgerTransaction | any): boolean {
  if (!tx) return false;
  const statusUpper = (tx.status || "").toUpperCase();
  if (statusUpper === "REVERSED" || statusUpper === "VOID" || statusUpper === "CANCELLED" || tx.is_reversed) {
    return false;
  }

  const debitAcc = (tx.debit_account || tx.debitAccount || "").toString().trim().toUpperCase();

  // 1. A transaction debiting a liability account (Class 2) settles a liability, NEVER recognizes expense!
  if (debitAcc && isLiabilityAccount(debitAcc)) {
    return false;
  }

  // 2. A transaction debiting a treasury account (Class 10) is a treasury movement, NEVER recognizes expense!
  if (debitAcc && isTreasuryAccount(debitAcc)) {
    return false;
  }

  // 3. A transaction debiting employee advances (Class 13) is an advance receivable asset, not an expense!
  if (
    debitAcc &&
    (debitAcc.startsWith("13") ||
      debitAcc === "1300_EMPLOYEE_ADVANCES" ||
      debitAcc === CHART_OF_ACCOUNTS.ASSETS.ADVANCES)
  ) {
    return false;
  }

  // 4. If an explicit debit account is provided:
  if (debitAcc) {
    if (isPayrollExpenseAccount(debitAcc)) {
      return true;
    }
    // If it debits an expense account (Class 5) and has payroll metadata / keywords / type
    if (isExpenseAccount(debitAcc)) {
      const typeUpper = (tx.type || "").toUpperCase();
      if (typeUpper === "PAYROLL" || typeUpper === "BONUS" || typeUpper === "COMPENSATION") {
        return true;
      }
      if (
        tx.metadata?.payrollCycleId ||
        tx.metadata?.payroll_cycle_id ||
        (tx as any).payrollCycleId ||
        (tx as any).payroll_cycle_id
      ) {
        return true;
      }
      const cat = (tx.category || "").toLowerCase();
      const desc = (tx.description || "").toLowerCase();
      const memo = (tx.memo || "").toLowerCase();
      const payrollKeywords = [
        "paie",
        "payroll",
        "salaire",
        "salaires",
        "virement salaires",
        "remuneration",
        "rémunération",
        "appointement",
        "net pay",
        "gross pay",
        "masse salariale",
      ];
      if (payrollKeywords.some((kw) => cat.includes(kw) || desc.includes(kw) || memo.includes(kw))) {
        return true;
      }
    }
    // Debit account is present, but not a payroll expense account
    return false;
  }

  // 5. If debit_account is NOT specified (legacy or unmapped transactions):
  const typeUpper = (tx.type || "").toUpperCase();

  // Pure transfers or exchanges without debit account are NOT payroll expenses
  if (typeUpper === "TRANSFER" || typeUpper === "EXCHANGE") {
    return false;
  }

  // Advances are asset loans, not P&L payroll expenses
  if (typeUpper === "ADVANCE") {
    return false;
  }

  // PAYROLL type defaults to 5000_PAYROLL_EXPENSE via double entry rules
  if (typeUpper === "PAYROLL") {
    return true;
  }

  if (
    tx.metadata?.payrollCycleId ||
    tx.metadata?.payroll_cycle_id ||
    (tx as any).payrollCycleId ||
    (tx as any).payroll_cycle_id
  ) {
    if (typeUpper === "EXPENSE" || typeUpper === "BONUS" || typeUpper === "COMPENSATION" || !typeUpper) {
      return true;
    }
    return false;
  }

  const cat = (tx.category || "").toLowerCase();
  const desc = (tx.description || "").toLowerCase();
  const memo = (tx.memo || "").toLowerCase();

  const payrollKeywords = [
    "paie",
    "payroll",
    "salaire",
    "salaires",
    "virement salaires",
    "remuneration",
    "rémunération",
    "appointement",
    "net pay",
    "gross pay",
    "masse salariale",
  ];

  if (payrollKeywords.some((kw) => cat.includes(kw) || desc.includes(kw) || memo.includes(kw))) {
    if (typeUpper === "EXPENSE" || typeUpper === "BONUS" || typeUpper === "COMPENSATION" || !typeUpper) {
      return true;
    }
  }

  return false;
}

/**
 * Determines whether a transaction represents payroll expense recognition
 * (used to prevent double-counting in operational expenses and to calculate GL payroll expenses).
 * Strictly excludes liability settlements (e.g. ONA/OFATMA remittance) and treasury transfers.
 */
export function isPayrollRelatedTransaction(tx: LedgerTransaction | any): boolean {
  return isPayrollExpenseTransaction(tx);
}

/**
 * Pure calculation helpers for the FinOps Analytics Engine.
 */
export class AnalyticsEngine {
  /**
   * Computes current and previous date boundaries for a given AnalyticsPeriod.
   */
  static getPeriodRanges(
    period: AnalyticsPeriod,
    customRange?: { startDate: string; endDate: string },
    referenceDate: Date = new Date() // Anchored to system local date
  ): { current: DateRange; previous: DateRange } {
    const formatDate = (d: Date) => {
      if (!d || isNaN(d.getTime())) {
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, "0");
        const day = String(now.getDate()).padStart(2, "0");
        return `${year}-${month}-${day}`;
      }
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    };

    const currentStart = new Date(referenceDate);
    const currentEnd = new Date(referenceDate);
    const prevStart = new Date(referenceDate);
    const prevEnd = new Date(referenceDate);

    switch (period) {
      case "TODAY":
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setHours(23, 59, 59, 999);
        prevStart.setDate(prevStart.getDate() - 1);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setDate(prevEnd.getDate() - 1);
        prevEnd.setHours(23, 59, 59, 999);
        break;

      case "YESTERDAY":
        currentStart.setDate(currentStart.getDate() - 1);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setDate(currentEnd.getDate() - 1);
        currentEnd.setHours(23, 59, 59, 999);
        prevStart.setDate(prevStart.getDate() - 2);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setDate(prevEnd.getDate() - 2);
        prevEnd.setHours(23, 59, 59, 999);
        break;

      case "THIS_WEEK": {
        const day = currentStart.getDay();
        const diff = currentStart.getDate() - day + (day === 0 ? -6 : 1); // Monday
        currentStart.setDate(diff);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setHours(23, 59, 59, 999);

        prevStart.setDate(currentStart.getDate() - 7);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setDate(currentStart.getDate() - 1);
        prevEnd.setHours(23, 59, 59, 999);
        break;
      }

      case "LAST_WEEK": {
        const day = currentStart.getDay();
        const diff = currentStart.getDate() - day + (day === 0 ? -6 : 1) - 7;
        currentStart.setDate(diff);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setDate(currentStart.getDate() + 6);
        currentEnd.setHours(23, 59, 59, 999);

        prevStart.setDate(currentStart.getDate() - 7);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setDate(currentStart.getDate() - 1);
        prevEnd.setHours(23, 59, 59, 999);
        break;
      }

      case "FORTNIGHT":
        currentStart.setDate(currentStart.getDate() - 13);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setHours(23, 59, 59, 999);

        prevStart.setDate(currentStart.getDate() - 14);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setDate(currentStart.getDate() - 1);
        prevEnd.setHours(23, 59, 59, 999);
        break;

      case "PREVIOUS_FORTNIGHT":
        currentStart.setDate(currentStart.getDate() - 27);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setDate(currentStart.getDate() - 14);
        currentEnd.setHours(23, 59, 59, 999);

        prevStart.setDate(currentStart.getDate() - 14);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setDate(currentStart.getDate() - 1);
        prevEnd.setHours(23, 59, 59, 999);
        break;

      case "MONTH":
      default:
        currentStart.setDate(1);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setMonth(currentEnd.getMonth() + 1, 0);
        currentEnd.setHours(23, 59, 59, 999);
        prevStart.setMonth(prevStart.getMonth() - 1, 1);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setMonth(prevEnd.getMonth(), 0); // last day
        prevEnd.setHours(23, 59, 59, 999);
        break;
      case "PREVIOUS_MONTH":
        currentStart.setMonth(currentStart.getMonth() - 1, 1);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setMonth(currentEnd.getMonth(), 0);
        currentEnd.setHours(23, 59, 59, 999);
        prevStart.setMonth(prevStart.getMonth() - 2, 1);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setMonth(prevEnd.getMonth() - 1, 0);
        prevEnd.setHours(23, 59, 59, 999);
        break;

      case "QUARTER": {
        const q = Math.floor(currentStart.getMonth() / 3);
        currentStart.setMonth(q * 3, 1);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setMonth(q * 3 + 3, 0);
        currentEnd.setHours(23, 59, 59, 999);
        prevStart.setMonth(currentStart.getMonth() - 3, 1);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setMonth(currentStart.getMonth(), 0);
        prevEnd.setHours(23, 59, 59, 999);
        break;
      }

      case "PREVIOUS_QUARTER": {
        const q = Math.floor(currentStart.getMonth() / 3) - 1;
        currentStart.setMonth(q * 3, 1);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setMonth(currentStart.getMonth() + 3, 0);
        currentEnd.setHours(23, 59, 59, 999);

        prevStart.setMonth(currentStart.getMonth() - 3, 1);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setMonth(currentStart.getMonth(), 0);
        prevEnd.setHours(23, 59, 59, 999);
        break;
      }

      case "YEAR":
        currentStart.setMonth(0, 1);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setHours(23, 59, 59, 999);

        prevStart.setFullYear(prevStart.getFullYear() - 1, 0, 1);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setFullYear(prevEnd.getFullYear() - 1, 11, 31);
        prevEnd.setHours(23, 59, 59, 999);
        break;

      case "PREVIOUS_YEAR":
        currentStart.setFullYear(currentStart.getFullYear() - 1, 0, 1);
        currentStart.setHours(0, 0, 0, 0);
        currentEnd.setFullYear(currentEnd.getFullYear() - 1, 11, 31);
        currentEnd.setHours(23, 59, 59, 999);

        prevStart.setFullYear(currentStart.getFullYear() - 2, 0, 1);
        prevStart.setHours(0, 0, 0, 0);
        prevEnd.setFullYear(prevEnd.getFullYear() - 2, 11, 31);
        prevEnd.setHours(23, 59, 59, 999);
        break;

      case "ALL":
      case "CUSTOM": {
        const cleanStart =
          period === "ALL"
            ? ""
            : (customRange?.startDate ? String(customRange.startDate).split("T")[0].trim() : "");
        const cleanEnd =
          period === "ALL"
            ? ""
            : (customRange?.endDate ? String(customRange.endDate).split("T")[0].trim() : "");

        if (cleanStart && cleanEnd) {
          const s = AnalyticsEngine.parseLocalYMD(cleanStart) || new Date(cleanStart + "T00:00:00");
          const e = AnalyticsEngine.parseLocalYMD(cleanEnd) || new Date(cleanEnd + "T23:59:59");
          e.setHours(23, 59, 59, 999);
          const duration = Math.max(86400000, (isNaN(e.getTime()) ? 0 : e.getTime()) - (isNaN(s.getTime()) ? 0 : s.getTime()));
          const prevE = new Date((isNaN(s.getTime()) ? Date.now() : s.getTime()) - 86400000);
          const prevS = new Date(prevE.getTime() - duration + 86400000);

          return {
            current: { startDate: cleanStart, endDate: cleanEnd },
            previous: {
              startDate: formatDate(prevS),
              endDate: formatDate(prevE),
            },
          };
        }

        // DEF-TF-01: Never silently fall back to current calendar month when CUSTOM/ALL range is unbounded or partial.
        // Return exact bounded/open boundaries and empty previous range so no prior period is fabricated.
        return {
          current: { startDate: cleanStart, endDate: cleanEnd },
          previous: { startDate: "", endDate: "" },
        };
      }
    }

    return {
      current: { startDate: formatDate(currentStart), endDate: formatDate(currentEnd) },
      previous: { startDate: formatDate(prevStart), endDate: formatDate(prevEnd) },
    };
  }

  /**
   * Helper to compute expected work hours for a specific date range.
   * Reads standardQuinzaineHours from business_settings (default: 96h).
   */
  static getExpectedWorkingHours(
    startDateStr: string,
    endDateStr: string,
    baseDailyHours = 8,
    standardQuinzaineHours = 96
  ): number {
    try {
      const start = new Date(startDateStr);
      const end = new Date(endDateStr);
      if (isNaN(start.getTime()) || isNaN(end.getTime())) return standardQuinzaineHours;

      const diffTime = Math.abs(end.getTime() - start.getTime());
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;

      // Quinzaine (13 to 17 days) -> exact standardQuinzaineHours (e.g. 96h)
      if (diffDays >= 13 && diffDays <= 17) {
        return standardQuinzaineHours;
      }
      // Month (28 to 32 days) -> 2 * standardQuinzaineHours (e.g. 192h)
      if (diffDays >= 28 && diffDays <= 32) {
        return standardQuinzaineHours * 2;
      }

      // Proportional by working days (Mon-Sat typical in Haiti operational calendar)
      let workingDays = 0;
      const cur = new Date(start);
      let guard = 0;
      while (cur <= end && guard < 1000) {
        guard++;
        const dayOfWeek = cur.getDay();
        if (dayOfWeek !== 0) { // Mon-Sat
          workingDays++;
        }
        cur.setDate(cur.getDate() + 1);
      }
      const standardWorkingDaysInQuinzaine = 12;
      return Number(((workingDays / standardWorkingDaysInQuinzaine) * standardQuinzaineHours).toFixed(1));
    } catch {
      return standardQuinzaineHours;
    }
  }

  /**
   * Parses YYYY-MM-DD strings in local calendar coordinates to prevent UTC timezone shifts.
   */
  static parseLocalYMD(raw: string): Date | null {
    if (!raw || typeof raw !== "string") return null;
    const clean = raw.split("T")[0].trim();
    const match = clean.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (match) {
      const y = parseInt(match[1], 10);
      const m = parseInt(match[2], 10) - 1;
      const d = parseInt(match[3], 10);
      const dt = new Date(y, m, d, 0, 0, 0, 0);
      return isNaN(dt.getTime()) ? null : dt;
    }
    const fallback = new Date(raw);
    if (isNaN(fallback.getTime())) return null;
    fallback.setHours(0, 0, 0, 0);
    return fallback;
  }

  /**
   * Helper to compute expected working days for an employee over a date range.
   * Respects workingDaysPerWeek or specific workingDays list, and explicitly configured business holidays.
   * Does NOT inject hardcoded holidays.
   */
  static getEmployeeExpectedWorkingDays(
    startDateStr: string,
    endDateStr: string,
    workingDaysPerWeek = 6,
    holidays?: any[],
    specificWorkingDays?: any[]
  ): number {
    if (!startDateStr || !endDateStr) return 0;
    const start = AnalyticsEngine.parseLocalYMD(startDateStr);
    const end = AnalyticsEngine.parseLocalYMD(endDateStr);
    if (!start || !end || start > end) return 0;

    // Build holiday lookup set (YYYY-MM-DD)
    const holidaySet = new Set<string>();
    if (Array.isArray(holidays)) {
      holidays.forEach((h: any) => {
        if (!h) return;
        const dStr = typeof h === "string" ? h.split("T")[0] : (h?.date ? String(h.date).split("T")[0] : "");
        if (dStr) holidaySet.add(dStr);
      });
    }

    // Normalized specific working days (0=Sunday, 1=Monday, ..., 6=Saturday)
    let allowedDaysSet: Set<number> | null = null;
    if (Array.isArray(specificWorkingDays) && specificWorkingDays.length > 0) {
      allowedDaysSet = new Set<number>();
      specificWorkingDays.forEach((item) => {
        if (typeof item === "number" && !isNaN(item) && item >= 0 && item <= 6) {
          allowedDaysSet!.add(item);
        } else if (typeof item === "string") {
          const s = item.trim().toLowerCase();
          if (s.startsWith("dim") || s.startsWith("sun")) allowedDaysSet!.add(0);
          else if (s.startsWith("lun") || s.startsWith("mon")) allowedDaysSet!.add(1);
          else if (s.startsWith("mar") || s.startsWith("tue")) allowedDaysSet!.add(2);
          else if (s.startsWith("mer") || s.startsWith("wed")) allowedDaysSet!.add(3);
          else if (s.startsWith("jeu") || s.startsWith("thu")) allowedDaysSet!.add(4);
          else if (s.startsWith("ven") || s.startsWith("fri")) allowedDaysSet!.add(5);
          else if (s.startsWith("sam") || s.startsWith("sat")) allowedDaysSet!.add(6);
        }
      });
    }

    let workingDays = 0;
    const cur = new Date(start);
    let guard = 0;
    while (cur <= end && guard < 1000) {
      guard++;
      const y = cur.getFullYear();
      const m = String(cur.getMonth() + 1).padStart(2, "0");
      const d = String(cur.getDate()).padStart(2, "0");
      const dateKey = `${y}-${m}-${d}`;

      // Check holidays
      if (!holidaySet.has(dateKey)) {
        const dow = cur.getDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
        if (allowedDaysSet) {
          if (allowedDaysSet.has(dow)) {
            workingDays++;
          }
        } else {
          // Standard weekly schedule based on workingDaysPerWeek
          if (workingDaysPerWeek === 5) {
            // Monday through Friday
            if (dow >= 1 && dow <= 5) workingDays++;
          } else if (workingDaysPerWeek === 7) {
            workingDays++;
          } else if (workingDaysPerWeek >= 6) {
            // Monday through Saturday
            if (dow >= 1 && dow <= 6) workingDays++;
          } else if (workingDaysPerWeek > 0) {
            // 1 to 4 days: Mon to workingDaysPerWeek
            if (dow >= 1 && dow <= workingDaysPerWeek) workingDays++;
          }
        }
      }
      cur.setDate(cur.getDate() + 1);
    }

    return workingDays;
  }

  /**
   * Helper to calculate cycle proration factor for sub-period custom date ranges.
   */
  static getRecordProrationFactor(
    pr: any,
    range: DateRange,
    cycleMap?: Map<string, PayrollCycle>
  ): number {
    if (!range || !range.startDate || !range.endDate) return 1;

    const cycleId = pr.cycleId || pr.payroll_cycle_id;
    const cycle = cycleId && cycleMap ? cycleMap.get(cycleId) : undefined;

    let pStart = pr.period_start || (pr as any).periodStart || (pr as any).startDate || cycle?.startDate || (cycle as any)?.start_date;
    let pEnd = pr.period_end || (pr as any).periodEnd || (pr as any).endDate || cycle?.endDate || (cycle as any)?.end_date;

    if (!pStart && !pEnd && cycleId) {
      const dateMatch = cycleId.match(/(\d{4})[-_](\d{2})[-_](\d{2})/);
      if (dateMatch) {
        pStart = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
        const dt = new Date(pStart);
        const endDt = new Date(dt.getFullYear(), dt.getMonth() + 1, 0);
        pEnd = endDt.toISOString().split("T")[0];
      }
    }

    if (!pStart && !pEnd) return 1;

    const recStartStr = toDateOnly(pStart);
    const recEndStr = toDateOnly(pEnd);
    if (!recStartStr || !recEndStr) return 1;

    const dStart = new Date(recStartStr).getTime();
    const dEnd = new Date(recEndStr).getTime();
    const rStart = new Date(range.startDate).getTime();
    const rEnd = new Date(range.endDate).getTime();

    if (isNaN(dStart) || isNaN(dEnd) || isNaN(rStart) || isNaN(rEnd)) return 1;

    const totalCycleDays = Math.max(1, Math.round((dEnd - dStart) / 86400000) + 1);
    const overlapStart = rStart > dStart ? rStart : dStart;
    const overlapEnd = rEnd < dEnd ? rEnd : dEnd;

    if (overlapStart > overlapEnd) return 0;
    const overlapDays = Math.max(1, Math.round((overlapEnd - overlapStart) / 86400000) + 1);

    if (overlapDays >= totalCycleDays) return 1;
    return overlapDays / totalCycleDays;
  }

  static isPayrollRelatedTransaction = isPayrollRelatedTransaction;
  static isPayrollExpenseTransaction = isPayrollExpenseTransaction;
  static isLiabilitySettlementTransaction = isLiabilitySettlementTransaction;
  static isTreasuryTransferTransaction = isTreasuryTransferTransaction;
  static isLiabilityAccount = isLiabilityAccount;
  static isTreasuryAccount = isTreasuryAccount;
  static isExpenseAccount = isExpenseAccount;
  static isPayrollExpenseAccount = isPayrollExpenseAccount;

  /**
   * Computes operational expenses from General Ledger transactions.
   * If includePayrollTransactions is true (default), includes all GL expense and payroll transactions.
   * Formula: EXPENSE + PAYROLL/SALARY + BONUS + COMPENSATION - PENALTY.
   */
  static computeOperationalExpenses(
    txs: LedgerTransaction[],
    range?: DateRange,
    businessId?: string,
    includePayrollTransactions: boolean = false,
    normalizationContext?: NormalizationContext
  ): number {
    const validTxs = (txs || []).filter((t) => {
      if (businessId && t.business_id && t.business_id !== businessId && (t as any).businessId !== businessId) {
        return false;
      }
      const statusUpper = (t.status || "").toUpperCase();
      if (statusUpper === "REVERSED" || statusUpper === "VOID" || statusUpper === "CANCELLED") {
        return false;
      }
      if (range && (range.startDate || range.endDate)) {
        const rawDate =
          t.date ||
          (t as any).transaction_date ||
          (t as any).transactionDate ||
          (t as any).effectiveAccountingDate ||
          (t as any).effective_date ||
          (t as any).date_str ||
          (t as any).dateStr ||
          (t as any).created_at ||
          (t as any).createdAt;
        const txDate = toDateOnly(rawDate);
        if (!txDate) {
          return false;
        }
        if (range.startDate && txDate < range.startDate) {
          return false;
        }
        if (range.endDate && txDate > range.endDate) {
          return false;
        }
      }

      const typeUpper = (t.type || "").toUpperCase();
      if (
        typeUpper === "INCOME" ||
        typeUpper === "TRANSFER" ||
        typeUpper === "EXCHANGE" ||
        typeUpper === "ADVANCE" ||
        typeUpper === "REVENUE" ||
        typeUpper === "SALES" ||
        typeUpper === "VENTE" ||
        typeUpper === "VENTES" ||
        typeUpper === "CREDIT" ||
        typeUpper === "REFUND" ||
        typeUpper === "CORRECTION" ||
        typeUpper === "ADJUSTMENT"
      ) {
        return false;
      }

      // Exclude till closure operational risk discrepancies and revenue credit classifications (ACC-01)
      const catUpper = (t.category || (t as any).category_name || "").toString().toUpperCase();
      const descUpper = (t.description || (t as any).memo || "").toString().toUpperCase();
      const creditAcc = ((t as any).credit_account || (t as any).creditAccount || "").toString().trim().toUpperCase();
      if (
        creditAcc &&
        /^(40\d*|410\d*|41[2-9]\d*|7\d*)/.test(creditAcc)
      ) {
        return false;
      }
      if (
        !catUpper.includes("COST") &&
        !catUpper.includes("COMMISSION") &&
        !catUpper.includes("EXPENSE") &&
        !catUpper.includes("TAX") &&
        (catUpper.includes("INCOME") ||
          catUpper.includes("REVENUE") ||
          catUpper.includes("VENTE") ||
          catUpper.includes("RECETTE") ||
          catUpper === "SALES" ||
          catUpper === "PRODUCT_SALES" ||
          catUpper === "SERVICE_REVENUE")
      ) {
        return false;
      }
      if (
        typeUpper.includes("TILL_DISCREPANCY") ||
        catUpper.includes("TILL_DISCREPANCY") ||
        catUpper.includes("CASH_SHORTAGE") ||
        catUpper.includes("FLOAT_VARIANCE") ||
        catUpper.includes("CASH_VARIANCE") ||
        descUpper.includes("ÉCART DE CAISSE") ||
        descUpper.includes("ECART DE CAISSE")
      ) {
        return false;
      }

      // Exclude balance sheet liability settlements (Class 2 debits) and treasury transfers (Class 10 debits)
      const debitAcc = (t.debit_account || (t as any).debitAccount || "").toString().trim().toUpperCase();
      if (debitAcc && (isLiabilityAccount(debitAcc) || isTreasuryAccount(debitAcc))) {
        return false;
      }

      // Anti-doublon: Exclude payroll-related transactions ONLY IF explicitly requested
      if (!includePayrollTransactions && isPayrollRelatedTransaction(t)) {
        return false;
      }

      return true;
    });

    const getAmount = (t: LedgerTransaction | any): number => {
      if (!t) return 0;
      const rawDate = t.date || t.transactionDate || t.effectiveAccountingDate || t.dateStr;
      const txDate = toDateOnly(rawDate);
      
      let amt = 0;
      let isAlreadyHtg = false;
      if (t.amount !== undefined && t.amount !== null && !isNaN(t.amount) && t.amount !== 0) {
        amt = t.amount;
      } else if (t.amount_htg !== undefined && t.amount_htg !== null && !isNaN(t.amount_htg) && t.amount_htg !== 0) {
        amt = t.amount_htg;
        isAlreadyHtg = true;
      } else if (t.amountHtg !== undefined && t.amountHtg !== null && !isNaN(t.amountHtg) && t.amountHtg !== 0) {
        amt = t.amountHtg;
        isAlreadyHtg = true;
      } else if (t.amount_cents !== undefined && t.amount_cents !== null && !isNaN(t.amount_cents) && t.amount_cents !== 0) {
        amt = t.amount_cents / 100;
      } else if (t.amountCents !== undefined && t.amountCents !== null && !isNaN(t.amountCents) && t.amountCents !== 0) {
        amt = t.amountCents / 100;
      } else if (t.total !== undefined && t.total !== null && !isNaN(t.total) && t.total !== 0) {
        amt = t.total;
      } else if (t.debit !== undefined && t.debit !== null && !isNaN(t.debit) && t.debit !== 0) {
        amt = t.debit;
      } else if (t.credit !== undefined && t.credit !== null && !isNaN(t.credit) && t.credit !== 0) {
        amt = t.credit;
      } else if (t.debit_cents !== undefined && t.debit_cents !== null && !isNaN(t.debit_cents) && t.debit_cents !== 0) {
        amt = t.debit_cents / 100;
      } else if (t.credit_cents !== undefined && t.credit_cents !== null && !isNaN(t.credit_cents) && t.credit_cents !== 0) {
        amt = t.credit_cents / 100;
      }

      if (amt !== 0) {
        const currency = isAlreadyHtg ? "HTG" : (t.currency || t.currency_code || t.currencyCode || "HTG");
        const explicitRate = t.exchange_rate ?? t.exchangeRate;
        if (currency.toUpperCase() !== "HTG") {
          return NormalizedAmountResolver.resolveToHTG(amt, currency, txDate, normalizationContext, "BRH", explicitRate);
        }
      }
      return amt;
    };

    return validTxs.reduce((sum, t) => {
      const typeUpper = (t.type || "").toUpperCase();
      const amt = getAmount(t);
      if (typeUpper === "PENALTY") {
        return sum - amt;
      }
      return sum + amt;
    }, 0);
  }

  static isPayrollCashDisbursed(pr: any, cycleMap?: Map<string, PayrollCycle>): boolean {
    if (!pr) return false;
    const statusUpper = String(pr.status || "").toUpperCase();
    if (statusUpper === "PAID" || statusUpper === "SETTLED" || statusUpper === "DISBURSED" || statusUpper === "COMPLETED") {
      return true;
    }
    const cycleId = pr.cycleId || pr.payroll_cycle_id;
    const cycle = cycleId && cycleMap ? cycleMap.get(cycleId) : undefined;
    const cStatusUpper = String(cycle?.status || "").toUpperCase();
    if (statusUpper === "SEALED" && (pr.paidAt || pr.paymentDate || cycle?.disbursedAt || cStatusUpper === "PAID" || cStatusUpper === "SEALED")) {
      return true;
    }
    if (cStatusUpper === "PAID" || Boolean(cycle?.disbursedAt)) {
      return true;
    }
    return false;
  }

  /**
   * Computes total payroll cost exclusively from sealed / validated payroll_records with proration.
   * Total Employment Cost = Prorated Gross Salary + Prorated Employer Contributions.
   * NEVER falls back to General Ledger transactions.
   */
  static computePayrollCost(
    payrolls: PayrollRecord[],
    range: DateRange,
    isSocialTaxEnabled: boolean = true,
    cycleMap?: Map<string, PayrollCycle>,
    normalizationContext?: NormalizationContext,
    cashOnly: boolean = false
  ): number {
    return (payrolls || []).reduce((sum, pr: any) => {
      const statusUpper = (pr.status || "").toUpperCase();
      if (statusUpper === "CANCELLED" || statusUpper === "VOID" || statusUpper === "REJECTED" || pr.isExcluded) {
        return sum;
      }
      if (cashOnly && !AnalyticsEngine.isPayrollCashDisbursed(pr, cycleMap)) {
        return sum;
      }

      const factor = AnalyticsEngine.getRecordProrationFactor(pr, range, cycleMap);
      if (factor <= 0) return sum;

      const isAlreadyHtg = pr.grossSalaryHtg !== undefined && pr.grossSalaryHtg !== null;
      const rawGross =
        pr.grossSalaryHtg ??
        (pr.gross_salary_cents !== undefined && pr.gross_salary_cents !== null ? pr.gross_salary_cents / 100 : undefined) ??
        pr.grossSalary ??
        pr.gross ??
        pr.baseSalary ??
        0;

      const currency = isAlreadyHtg ? "HTG" : (pr.currency || pr.currency_code || pr.currencyCode || "HTG");
      const paymentDate = pr.paidAt || pr.paymentDate || pr.effectiveAccountingDate || pr.created_at || pr.createdAt;
      const normDate = toDateOnly(paymentDate);
      const explicitRate = pr.exchange_rate ?? pr.exchangeRate;

      const normalizedGross = rawGross !== 0 && currency.toUpperCase() !== "HTG"
        ? NormalizedAmountResolver.resolveToHTG(rawGross, currency, normDate, normalizationContext, "BRH", explicitRate)
        : rawGross;

      // Employer taxes (ONA / OFATMA)
      let employerTaxes = 0;
      if (isSocialTaxEnabled) {
        if (pr.employer_contributions_cents !== undefined && pr.employer_contributions_cents !== null) {
          employerTaxes = pr.employer_contributions_cents / 100;
        } else {
          const erCnss = (pr.cnss_employer_cents ? pr.cnss_employer_cents / 100 : 0) || pr.onaEmployer || (pr.cnssDeduction || 0) || 0;
          const erOfatma = (pr.ofatma_employer_cents ? pr.ofatma_employer_cents / 100 : 0) || (pr.cns_employer_cents ? pr.cns_employer_cents / 100 : 0) || pr.ofatmaEmployer || (pr.cnsDeduction || 0) || 0;
          employerTaxes = erCnss + erOfatma;
        }
      }

      const taxCurrency = pr.employerContributionsHtg !== undefined ? "HTG" : (pr.currency || pr.currency_code || pr.currencyCode || "HTG");
      const normalizedEmployerTaxes = employerTaxes !== 0 && taxCurrency.toUpperCase() !== "HTG"
        ? NormalizedAmountResolver.resolveToHTG(employerTaxes, taxCurrency, normDate, normalizationContext, "BRH", explicitRate)
        : employerTaxes;

      return sum + (normalizedGross + normalizedEmployerTaxes) * factor;
    }, 0);
  }

  /**
   * Computes the Payroll Ratio (Masse salariale / Chiffre d'affaires).
   * @param totalPayrollCost Total employment cost
   * @param totalRevenue Total revenue
   * @returns Percentage (e.g. 42.4)
   */
  static computePayrollRatio(totalPayrollCost: number, totalRevenue: number): number {
    if (!totalRevenue || totalRevenue <= 0) return 0;
    return Number(((totalPayrollCost / totalRevenue) * 100).toFixed(1));
  }

  /**
   * Computes the HR ROI (Chiffre d'affaires / Coût total de l'emploi).
   * @param totalRevenue Total revenue
   * @param totalEmploymentCost Total employment cost
   * @returns Multiplier ratio (e.g. 2.2)
   */
  static computeHRROI(totalRevenue: number, totalEmploymentCost: number): number {
    if (!totalEmploymentCost || totalEmploymentCost <= 0) return 0;
    return Number((totalRevenue / totalEmploymentCost).toFixed(2));
  }

  /**
   * Helper to build structured KPI comparisons.
   */
  static compareValues(
    current: number,
    previous: number,
    directionInverted: boolean = false
  ): KPIComparison {
    const difference = current - previous;
    const differencePercentage =
      previous !== 0 ? parseFloat(((difference / Math.abs(previous)) * 100).toFixed(1)) : 0;

    let trend: "UP" | "DOWN" | "STABLE" = "STABLE";
    if (difference > 0.01) trend = "UP";
    else if (difference < -0.01) trend = "DOWN";

    let direction: "UP" | "DOWN" | "NEUTRAL" = "NEUTRAL";
    if (trend === "UP") {
      direction = directionInverted ? "DOWN" : "UP";
    } else if (trend === "DOWN") {
      direction = directionInverted ? "UP" : "DOWN";
    }

    const state = current === 0 ? ("VALID_ZERO" as const) : ("VALID_VALUE" as const);

    return {
      currentValue: parseFloat(current.toFixed(1)),
      previousValue: parseFloat(previous.toFixed(1)),
      difference: parseFloat(difference.toFixed(1)),
      differencePercentage,
      trend,
      direction,
      state,
    };
  }

  /**
   * Helper to build structured KPI comparisons for nullable metrics where
   * non-computable cases (null) map to NO_DATA rather than VALID_ZERO (0).
   */
  static compareNullableValues(
    current: number | null,
    previous: number | null,
    directionInverted: boolean = false
  ): KPIComparison<number | null> {
    if (current === null) {
      return {
        currentValue: null,
        previousValue: previous !== null ? parseFloat(previous.toFixed(1)) : null,
        difference: null,
        differencePercentage: null,
        trend: "STABLE",
        direction: "NEUTRAL",
        state: "NO_DATA",
      };
    }

    const difference = previous !== null ? current - previous : null;
    const differencePercentage =
      previous !== null && previous !== 0 && difference !== null
        ? parseFloat(((difference / Math.abs(previous)) * 100).toFixed(1))
        : 0;

    let trend: "UP" | "DOWN" | "STABLE" = "STABLE";
    if (difference !== null) {
      if (difference > 0.01) trend = "UP";
      else if (difference < -0.01) trend = "DOWN";
    }

    let direction: "UP" | "DOWN" | "NEUTRAL" = "NEUTRAL";
    if (trend === "UP") {
      direction = directionInverted ? "DOWN" : "UP";
    } else if (trend === "DOWN") {
      direction = directionInverted ? "UP" : "DOWN";
    }

    const state = current === 0 ? ("VALID_ZERO" as const) : ("VALID_VALUE" as const);

    return {
      currentValue: parseFloat(current.toFixed(1)),
      previousValue: previous !== null ? parseFloat(previous.toFixed(1)) : null,
      difference: difference !== null ? parseFloat(difference.toFixed(1)) : null,
      differencePercentage,
      trend,
      direction,
      state,
    };
  }

  /**
   * Generates a fully calculated, immutable AnalyticsSnapshot.
   * Supports options object or positional arguments.
   */
  static generateSnapshot(
    periodOrOptions: AnalyticsPeriod | {
      period: AnalyticsPeriod;
      customRange?: { startDate: string; endDate: string };
      employees?: Employee[];
      transactions?: LedgerTransaction[];
      attendanceLogs?: AttendanceRecord[];
      payrollRecords?: PayrollRecord[];
      branches?: Branch[];
      departments?: Department[];
      contracts?: EmployeeContract[];
      businessId: string;
      language?: "fr" | "ht" | "en";
      activities?: EmployeeDepartmentActivity[];
      businessSettings?: any;
      payrollCycles?: PayrollCycle[];
      referenceDate?: Date;
      accountingMode?: "CASH" | "ACCRUAL";
      normalizationContext?: NormalizationContext;
      invoices?: Invoice[];
      cashSettlements?: CashSettlement[];
      includeNonOperationalForPersonalScorecard?: boolean;
    },
    customRange?: { startDate: string; endDate: string } | undefined,
    employees?: Employee[],
    transactions?: LedgerTransaction[],
    attendanceLogs?: AttendanceRecord[],
    payrollRecords?: PayrollRecord[],
    branches?: Branch[],
    departments?: Department[],
    contracts?: EmployeeContract[],
    businessId?: string,
    language: "fr" | "ht" | "en" = "fr",
    activities?: EmployeeDepartmentActivity[],
    businessSettings?: any,
    payrollCycles?: PayrollCycle[],
    referenceDate?: Date,
    normalizationContext?: NormalizationContext
  ): AnalyticsSnapshot {
    let period: AnalyticsPeriod;
    let actualCustomRange = customRange;
    let actualEmployees = employees || [];
    let actualTxs = transactions || [];
    let actualAttendance = attendanceLogs || [];
    let actualPayroll = payrollRecords || [];
    let actualBranches = branches || [];
    let actualDepts = departments || [];
    let actualContracts = contracts || [];
    let actualBizId = businessId || "";
    let actualLang = language;
    let actualActivities = activities;
    let actualSettings = businessSettings;
    let actualCycles = payrollCycles;
    let actualRefDate = referenceDate;
    let actualAccountingMode: "CASH" | "ACCRUAL" = "ACCRUAL";
    let actualInvoices: Invoice[] = [];
    let actualCashSettlements: CashSettlement[] = [];
    let includeNonOperationalForPersonalScorecard = false;

    if (typeof periodOrOptions === "object" && periodOrOptions !== null) {
      const opts = periodOrOptions;
      period = opts.period;
      actualCustomRange = opts.customRange;
      actualEmployees = opts.employees || [];
      actualTxs = opts.transactions || [];
      actualAttendance = opts.attendanceLogs || [];
      actualPayroll = opts.payrollRecords || [];
      actualBranches = opts.branches || [];
      actualDepts = opts.departments || [];
      actualContracts = opts.contracts || [];
      actualBizId = opts.businessId || "";
      actualLang = opts.language || "fr";
      actualActivities = opts.activities;
      actualSettings = opts.businessSettings;
      actualCycles = opts.payrollCycles;
      actualRefDate = opts.referenceDate;
      actualAccountingMode = opts.accountingMode || "ACCRUAL";
      normalizationContext = opts.normalizationContext;
      actualInvoices = opts.invoices || [];
      actualCashSettlements = opts.cashSettlements || [];
      includeNonOperationalForPersonalScorecard = Boolean(opts.includeNonOperationalForPersonalScorecard);
    } else {
      period = periodOrOptions as AnalyticsPeriod;
    }

    console.debug("[AnalyticsEngine.generateSnapshot] Starting SSOT snapshot calculation with parameters:", {
      period,
      customRange: actualCustomRange,
      businessId: actualBizId,
      language: actualLang,
      referenceDate: actualRefDate,
      counts: {
        rawEmployees: actualEmployees?.length || 0,
        rawTransactions: actualTxs?.length || 0,
        rawAttendance: actualAttendance?.length || 0,
        rawPayroll: actualPayroll?.length || 0,
        branches: actualBranches?.length || 0,
        departments: actualDepts?.length || 0,
      }
    });

    const isSocialTaxEnabled = TaxPolicyEngine.isSocialTaxEnabled(actualSettings);

    // 1. Resolve date boundaries deterministically using anchored referenceDate
    const { current, previous } = this.getPeriodRanges(period, actualCustomRange, actualRefDate);
    const hasPreviousPeriod = Boolean(previous.startDate || previous.endDate);

    const normalizeDateStr = (rawDate: any): string => toDateOnly(rawDate);

    const getTxDate = (t: any): string => {
      return resolveAnalyticsTxDate(t, actualAccountingMode === "CASH");
    };

    const getAttendanceDate = (a: any): string => {
      return resolveAnalyticsAttendanceDate(a);
    };

    const isInPeriod = (rawDate: any, range: DateRange) => {
      if (!range.startDate && !range.endDate) return true;
      const dateOnly = normalizeDateStr(rawDate);
      if (!dateOnly) return false;
      if (range.startDate && dateOnly < range.startDate) return false;
      if (range.endDate && dateOnly > range.endDate) return false;
      return true;
    };

    const matchesBusiness = (item: any) => {
      if (!actualBizId) return true;
      const bId = item?.business_id || item?.businessId;
      return !bId || bId === actualBizId;
    };

    // Build cycle map for accurate cycle-to-period matching
    const cycleMap = new Map<string, PayrollCycle>();
    if (actualCycles) {
      actualCycles.forEach((c) => {
        if (c.id) cycleMap.set(c.id, c);
      });
    }

    const isPayrollInPeriod = (p: PayrollRecord, range: DateRange): boolean => {
      if (!range.startDate && !range.endDate) return true;

      const cycleId = p.cycleId || p.payroll_cycle_id;
      const cycle = cycleId ? cycleMap.get(cycleId) : undefined;

      // 1. Check if explicit payment date falls in range
      const paymentDate =
        actualAccountingMode === "CASH"
          ? ((p as any).paidAt || (p as any).paymentDate || (p as any).effectiveAccountingDate || cycle?.disbursedAt)
          : ((p as any).paymentDate || (p as any).effectiveAccountingDate);
      if (paymentDate) {
        const normPayment = normalizeDateStr(paymentDate);
        if (
          normPayment &&
          (!range.startDate || normPayment >= range.startDate) &&
          (!range.endDate || normPayment <= range.endDate)
        ) {
          return true;
        }
      }

      // 2. Check work period overlap
      let pStart = p.period_start || (p as any).periodStart || (p as any).startDate || cycle?.startDate || (cycle as any)?.start_date;
      let pEnd = p.period_end || (p as any).periodEnd || (p as any).endDate || cycle?.endDate || (cycle as any)?.end_date;

      if (!pStart && !pEnd && cycleId) {
        const dateMatch = cycleId.match(/(\d{4})[-_](\d{2})[-_](\d{2})/);
        if (dateMatch) {
          pStart = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
          pEnd = pStart;
        }
      }

      if (!pStart && !pEnd) {
        pStart = (p as any).generated_at || (p as any).createdAt || p.created_at;
        pEnd = pStart;
      }

      if (pStart || pEnd) {
        const startStr = normalizeDateStr(pStart || pEnd);
        const endStr = normalizeDateStr(pEnd || pStart);
        if (startStr && endStr) {
          // Range overlap: recStart <= range.endDate && recEnd >= range.startDate
          if (range.startDate && endStr < range.startDate) return false;
          if (range.endDate && startStr > range.endDate) return false;
          return true;
        }
      }

      return false;
    };

    // 2. Filter collections for current and previous period
    const curTxs = actualTxs.filter(
      (t) => matchesBusiness(t) && t.status !== "REVERSED" && isInPeriod(getTxDate(t), current)
    );
    const prevTxs = hasPreviousPeriod
      ? actualTxs.filter(
          (t) => matchesBusiness(t) && t.status !== "REVERSED" && isInPeriod(getTxDate(t), previous)
        )
      : [];

    const curAttendance = actualAttendance.filter(
      (a) => matchesBusiness(a) && isInPeriod(getAttendanceDate(a), current)
    );
    const prevAttendance = hasPreviousPeriod
      ? actualAttendance.filter(
          (a) => matchesBusiness(a) && isInPeriod(getAttendanceDate(a), previous)
        )
      : [];

    // Filter payroll records with cycle-aware date matching
    const curPayroll = actualPayroll.filter(
      (p) => matchesBusiness(p) && isPayrollInPeriod(p, current)
    );
    const prevPayroll = hasPreviousPeriod
      ? actualPayroll.filter(
          (p) => matchesBusiness(p) && isPayrollInPeriod(p, previous)
        )
      : [];

    // Compute dataset-derived date bounds when current period is unbounded or open-ended
    let minActivityDate = "";
    let maxActivityDate = "";
    const recordActivityDate = (raw: any) => {
      const d = normalizeDateStr(raw);
      if (!d) return;
      if (!minActivityDate || d < minActivityDate) minActivityDate = d;
      if (!maxActivityDate || d > maxActivityDate) maxActivityDate = d;
    };
    if (!current.startDate || !current.endDate) {
      curTxs.forEach((t) => recordActivityDate(getTxDate(t)));
      curAttendance.forEach((a) => recordActivityDate(getAttendanceDate(a)));
      curPayroll.forEach((p: any) => {
        const cycleId = p.cycleId || p.payroll_cycle_id;
        const cycle = cycleId ? cycleMap.get(cycleId) : undefined;
        recordActivityDate(p.paymentDate || p.effectiveAccountingDate);
        recordActivityDate(p.period_start || p.periodStart || p.startDate || cycle?.startDate || (cycle as any)?.start_date);
        recordActivityDate(p.period_end || p.periodEnd || p.endDate || cycle?.endDate || (cycle as any)?.end_date);
        recordActivityDate(p.generated_at || p.createdAt || p.created_at);
      });
    }

    const effectiveCashRange: DateRange = (() => {
      const s = current.startDate || minActivityDate || "1900-01-01";
      const e = current.endDate || maxActivityDate || "2099-12-31";
      return s > e ? { startDate: s, endDate: s } : { startDate: s, endDate: e };
    })();

    const refDateForFallback = actualRefDate || new Date();
    const fallbackTodayStr = `${refDateForFallback.getFullYear()}-${String(refDateForFallback.getMonth() + 1).padStart(2, "0")}-${String(refDateForFallback.getDate()).padStart(2, "0")}`;

    const effectiveAttendanceRange: DateRange = (() => {
      if (current.startDate && current.endDate) return current;
      if (!minActivityDate && !maxActivityDate) return { startDate: "", endDate: "" };
      const s = current.startDate || minActivityDate || fallbackTodayStr;
      const e = current.endDate || maxActivityDate || fallbackTodayStr;
      return s > e ? { startDate: s, endDate: s } : { startDate: s, endDate: e };
    })();

    const effectiveTrendRange: DateRange = (() => {
      if (current.startDate && current.endDate) return current;
      const s = current.startDate || minActivityDate || fallbackTodayStr;
      const e = current.endDate || maxActivityDate || fallbackTodayStr;
      return s > e ? { startDate: s, endDate: s } : { startDate: s, endDate: e };
    })();

    // Business scope active operational staff (excludes OWNER / SUPER_ADMIN unless explicitly requested for personal workspace scorecard)
    const scopedEmployees = actualEmployees.filter((e) => matchesBusiness(e));
    const baseEmployees = scopedEmployees.length > 0 ? scopedEmployees : actualEmployees;
    const matchedEmployees = includeNonOperationalForPersonalScorecard
      ? baseEmployees
      : filterOperationalEmployees(baseEmployees);
    const activeEmployees =
      matchedEmployees.length > 0
        ? matchedEmployees
        : includeNonOperationalForPersonalScorecard
          ? actualEmployees
          : filterOperationalEmployees(actualEmployees);

    console.debug("[AnalyticsEngine.generateSnapshot] Filtered collections breakdown:", {
      currentRange: current,
      previousRange: previous,
      transactions: {
        rawTotal: actualTxs?.length || 0,
        currentInPeriod: curTxs.length,
        previousInPeriod: prevTxs.length,
      },
      attendance: {
        rawTotal: actualAttendance?.length || 0,
        currentInPeriod: curAttendance.length,
        previousInPeriod: prevAttendance.length,
      },
      payroll: {
        rawTotal: actualPayroll?.length || 0,
        currentInPeriod: curPayroll.length,
        previousInPeriod: prevPayroll.length,
      },
      activeOperationalEmployees: activeEmployees.length,
    });

    // 3. Financial KPI Calculations
    const getTxAmount = (t: LedgerTransaction): number => {
      if (!t) return 0;
      let amt = 0;
      let isAlreadyHtg = false;
      if (typeof t.amount === "number" && !isNaN(t.amount) && t.amount !== 0) amt = Math.abs(t.amount);
      else if (typeof (t as any).amount_htg === "number" && !isNaN((t as any).amount_htg) && (t as any).amount_htg !== 0) {
        amt = Math.abs((t as any).amount_htg);
        isAlreadyHtg = true;
      } else if (typeof (t as any).amountHtg === "number" && !isNaN((t as any).amountHtg) && (t as any).amountHtg !== 0) {
        amt = Math.abs((t as any).amountHtg);
        isAlreadyHtg = true;
      } else if (typeof (t as any).amount_cents === "number" && !isNaN((t as any).amount_cents) && (t as any).amount_cents !== 0) amt = Math.abs((t as any).amount_cents) / 100;
      else if (typeof (t as any).amountCents === "number" && !isNaN((t as any).amountCents) && (t as any).amountCents !== 0) amt = Math.abs((t as any).amountCents) / 100;
      else if (typeof (t as any).total === "number" && !isNaN((t as any).total) && (t as any).total !== 0) amt = Math.abs((t as any).total);
      else if (typeof (t as any).credit === "number" && (t as any).credit > 0) amt = (t as any).credit;
      else if (typeof (t as any).debit === "number" && (t as any).debit > 0) amt = (t as any).debit;
      else if (typeof (t as any).credit_cents === "number" && (t as any).credit_cents > 0) amt = (t as any).credit_cents / 100;
      else if (typeof (t as any).debit_cents === "number" && (t as any).debit_cents > 0) amt = (t as any).debit_cents / 100;

      if (amt > 0) {
        const currency = isAlreadyHtg ? "HTG" : (t.currency || (t as any).currency_code || (t as any).currencyCode || "HTG");
        if (currency.toUpperCase() !== "HTG") {
          const date = resolveAnalyticsTxDate(t, actualAccountingMode === "CASH");
          const explicitRate = (t as any).exchange_rate ?? (t as any).exchangeRate;
          return NormalizedAmountResolver.resolveToHTG(amt, currency, date, normalizationContext, "BRH", explicitRate);
        }
      }
      return amt;
    };

    const isIncomeTx = (t: LedgerTransaction): boolean => {
      if (!t) return false;
      const statusUpper = (t.status || "").toUpperCase();
      if (
        statusUpper === "REVERSED" ||
        statusUpper === "VOID" ||
        statusUpper === "VOIDED" ||
        statusUpper === "CANCELLED" ||
        (t as any).is_reversed
      ) {
        return false;
      }
      const catUpper = (t.category || (t as any).category_name || (t as any).categoryName || "").toUpperCase();
      const isEmployeeRepayment =
        catUpper === "PAYROLL_RECOVERY" ||
        catUpper === "REPAYMENT" ||
        catUpper === "RECOUVREMENT";
      if (AnalyticsEngine.isPayrollRelatedTransaction(t) && !isEmployeeRepayment) {
        return false;
      }

      const typeUpper = (t.type || "").toUpperCase();
      if (
        typeUpper === "EXPENSE" ||
        typeUpper === "PAYROLL" ||
        typeUpper === "TRANSFER" ||
        typeUpper === "EXCHANGE" ||
        typeUpper === "ADVANCE" ||
        typeUpper === "PENALTY" ||
        typeUpper === "BONUS" ||
        typeUpper === "COMPENSATION" ||
        typeUpper === "CORRECTION" ||
        typeUpper === "ADJUSTMENT" ||
        typeUpper === "REFUND"
      ) {
        return false;
      }

      const creditAcc = ((t as any).credit_account || (t as any).creditAccount || "").toString().trim().toUpperCase();
      if (
        creditAcc &&
        (/^[256]\d*/.test(creditAcc) ||
          /^411\d*/.test(creditAcc) ||
          /^4[2-9]\d*/.test(creditAcc) ||
          creditAcc.includes("PAYROLL") ||
          creditAcc.includes("SALAIRE") ||
          creditAcc.includes("ONA") ||
          creditAcc.includes("OFATMA") ||
          creditAcc.includes("CLEARING") ||
          creditAcc.includes("PAYABLE") ||
          creditAcc.includes("TAX") ||
          creditAcc.includes("CLIENT"))
      ) {
        return false;
      }

      if (typeUpper === "INCOME" || typeUpper === "REVENUE" || typeUpper === "SALES" || typeUpper === "VENTE" || typeUpper === "VENTES" || typeUpper === "CREDIT") return true;
      if (catUpper.includes("INCOME") || catUpper.includes("REVENUE") || catUpper.includes("VENTE") || catUpper.includes("RECETTE") || catUpper.includes("SALES")) return true;
      if (creditAcc && (/^(40\d*|410\d*|41[2-9]\d*|7\d*)/.test(creditAcc))) return true;
      if (typeof (t as any).credit === "number" && (t as any).credit > 0 && !(t as any).debit) return true;
      return false;
    };

    // Helper to calculate cycle proration factor for sub-period custom date ranges
    const getRecordProrationFactor = (pr: any, range: DateRange): number => {
      if (!range || !range.startDate || !range.endDate) return 1;

      const cycleId = pr.cycleId || pr.payroll_cycle_id;
      const cycle = cycleId ? cycleMap.get(cycleId) : undefined;

      let pStart = pr.period_start || (pr as any).periodStart || (pr as any).startDate || cycle?.startDate || (cycle as any)?.start_date;
      let pEnd = pr.period_end || (pr as any).periodEnd || (pr as any).endDate || cycle?.endDate || (cycle as any)?.end_date;

      if (!pStart && !pEnd && cycleId) {
        const dateMatch = cycleId.match(/(\d{4})[-_](\d{2})[-_](\d{2})/);
        if (dateMatch) {
          pStart = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
          const dt = new Date(pStart);
          const endDt = new Date(dt.getFullYear(), dt.getMonth() + 1, 0);
          pEnd = endDt.toISOString().split("T")[0];
        }
      }

      if (!pStart || !pEnd) return 1;

      const recStartStr = normalizeDateStr(pStart);
      const recEndStr = normalizeDateStr(pEnd);
      if (!recStartStr || !recEndStr) return 1;

      const dStart = new Date(recStartStr).getTime();
      const dEnd = new Date(recEndStr).getTime();
      const rStart = new Date(range.startDate).getTime();
      const rEnd = new Date(range.endDate).getTime();

      if (isNaN(dStart) || isNaN(dEnd) || isNaN(rStart) || isNaN(rEnd)) return 1;

      const totalCycleDays = Math.max(1, Math.round((dEnd - dStart) / 86400000) + 1);
      const overlapStart = rStart > dStart ? rStart : dStart;
      const overlapEnd = rEnd < dEnd ? rEnd : dEnd;

      if (overlapStart > overlapEnd) return 0;
      const overlapDays = Math.max(1, Math.round((overlapEnd - overlapStart) / 86400000) + 1);

      if (overlapDays >= totalCycleDays) return 1;
      return overlapDays / totalCycleDays;
    };

    const scopedInvoices = (actualInvoices || []).filter((inv) => matchesBusiness(inv));

    const executeNormalizedCashPipeline = (
      payrolls: PayrollRecord[],
      txs: LedgerTransaction[],
      invs: Invoice[],
      range: DateRange,
      settlements: CashSettlement[] = []
    ) => {
      const startStr = range.startDate || "1900-01-01";
      const endStr = range.endDate || "2099-12-31";
      const mc = CanonicalCashEngine.executeMultiCurrencyPipeline(
        {
          payrollRecords: payrolls,
          payrollCycles: actualCycles,
          invoices: invs,
          ledgerTransactions: txs,
          cashSettlements: settlements,
        },
        {
          businessId: actualBizId,
          startDate: startStr,
          endDate: endStr,
        }
      );

      let totalInflowHtg = 0;
      let totalOutflowHtg = 0;

      for (const curr of mc.currencies) {
        const stmt = mc.byCurrency[curr];
        if (!stmt) continue;
        for (const m of stmt.periodMovements) {
          if (!isEffectiveCashMovement(m)) continue;
          const mCurrency = (m.currency || curr || "HTG").toUpperCase();
          const explicitRate = m.metadata?.exchange_rate ?? m.metadata?.exchangeRate;
          const amtHtg = mCurrency !== "HTG"
            ? NormalizedAmountResolver.resolveToHTG(m.amount, mCurrency, m.movementDate, normalizationContext, "BRH", explicitRate)
            : m.amount;
          if (m.direction === "INFLOW") {
            totalInflowHtg += amtHtg;
          } else if (m.direction === "OUTFLOW") {
            totalOutflowHtg += amtHtg;
          }
        }
      }

      return {
        mc,
        totalInflow: totalInflowHtg,
        totalOutflow: totalOutflowHtg,
        netCashFlow: totalInflowHtg - totalOutflowHtg,
      };
    };

    const curCashResult = executeNormalizedCashPipeline(
      curPayroll,
      curTxs,
      scopedInvoices,
      effectiveCashRange,
      actualCashSettlements
    );

    const prevCashResult = hasPreviousPeriod
      ? executeNormalizedCashPipeline(
          prevPayroll,
          prevTxs,
          scopedInvoices,
          previous,
          actualCashSettlements
        )
      : {
          mc: null,
          totalInflow: 0,
          totalOutflow: 0,
          netCashFlow: 0,
        };

    // Revenue Calculation & Instrumentation (Mode-Aware SSOT)
    const calculateTotalRevenue = (
      _payrolls: PayrollRecord[],
      txs: LedgerTransaction[],
      _range: DateRange,
      cashInflowVal: number
    ) => {
      if (actualAccountingMode === "CASH") {
        return cashInflowVal;
      }

      const glIncomeSum = txs
        .filter((t) => isIncomeTx(t))
        .reduce((sum, t) => sum + getTxAmount(t), 0);

      // DEF-9B-05: Strict Revenue Semantics.
      return glIncomeSum;
    };

    const sumQuickBooksRevenue = (txs: LedgerTransaction[]) =>
      txs
        .filter(
          (t) =>
            t.type === "INCOME" &&
            (t.source === "CSV_IMPORT" || (t as any).importedFrom === "QUICKBOOKS") &&
            t.status !== "REVERSED" &&
            (t.status as any) !== "VOID"
        )
        .reduce((sum, t) => sum + getTxAmount(t), 0);

    const rawIncomeTxs = curTxs.filter((t) => t.type === "INCOME");
    const totalIncomeBeforeStatusFilter = rawIncomeTxs.reduce((sum, t) => sum + getTxAmount(t), 0);

    const curRevVal = calculateTotalRevenue(curPayroll, curTxs, effectiveCashRange, curCashResult.totalInflow);
    const prevRevVal = hasPreviousPeriod
      ? calculateTotalRevenue(prevPayroll, prevTxs, previous, prevCashResult.totalInflow)
      : 0;
    const revenue = this.compareValues(curRevVal, prevRevVal);

    console.debug("[KPI:Revenue] Pipeline step breakdown:", {
      filterParameters: {
        business_id: actualBizId,
        startDate: current.startDate,
        endDate: current.endDate,
        branchesCount: actualBranches?.length || 0,
        departmentsCount: actualDepts?.length || 0,
      },
      incomeTransactionsRecovered: rawIncomeTxs.length,
      totalSumBeforeStatusExclusion: totalIncomeBeforeStatusFilter,
      finalValidTransactionsCount: curTxs.filter((t) => t.type === "INCOME" && t.status !== "REVERSED" && (t.status as any) !== "VOID" && (t.status as any) !== "CANCELLED").length,
      finalRevenueSum: curRevVal,
    });
    
    const curQbVal = sumQuickBooksRevenue(curTxs);
    const prevQbVal = sumQuickBooksRevenue(prevTxs);
    const quickbooksSalesRevenue = this.compareValues(curQbVal, prevQbVal);

    const standardQuinzaineHours =
      actualSettings?.standardQuinzaineHours ||
      actualSettings?.standardHours ||
      actualSettings?.payroll_policies?.standardQuinzaineHours ||
      actualSettings?.payrollPolicies?.standardQuinzaineHours ||
      96;

    // GL Expenses: includes ALL expense and payroll transactions in General Ledger (GL)
    const curGlExpenses = AnalyticsEngine.computeOperationalExpenses(curTxs, current, actualBizId, true, normalizationContext);
    const prevGlExpenses = AnalyticsEngine.computeOperationalExpenses(prevTxs, previous, actualBizId, true, normalizationContext);

    const curNonPayrollExp = AnalyticsEngine.computeOperationalExpenses(curTxs, current, actualBizId, false, normalizationContext);
    const prevNonPayrollExp = AnalyticsEngine.computeOperationalExpenses(prevTxs, previous, actualBizId, false, normalizationContext);

    const sumExpenses = (txs: LedgerTransaction[]) => AnalyticsEngine.computeOperationalExpenses(txs, current, actualBizId, true, normalizationContext);
    const sumNonPayrollExpenses = (txs: LedgerTransaction[]) => AnalyticsEngine.computeOperationalExpenses(txs, current, actualBizId, false, normalizationContext);

    // Payroll cost: EXCLUSIVELY from sealed / validated payroll_records with proration (SSOT)
    // In CASH mode, unpaid DRAFT/APPROVED/PENDING payroll records must not leak into CASH payrollCost.
    const isCashMode = actualAccountingMode === "CASH";
    const curPayrollCost = AnalyticsEngine.computePayrollCost(curPayroll, effectiveTrendRange, isSocialTaxEnabled, cycleMap, normalizationContext, isCashMode);
    const prevPayrollCost = hasPreviousPeriod
      ? AnalyticsEngine.computePayrollCost(prevPayroll, previous, isSocialTaxEnabled, cycleMap, normalizationContext, isCashMode)
      : 0;
    const payrollCost = this.compareValues(curPayrollCost, prevPayrollCost, true);

    const sumPayrollDetails = (payrolls: PayrollRecord[], _txs: LedgerTransaction[], range: DateRange, cashOnlyOverride?: boolean) =>
      AnalyticsEngine.computePayrollCost(
        payrolls,
        range,
        isSocialTaxEnabled,
        cycleMap,
        normalizationContext,
        cashOnlyOverride !== undefined ? cashOnlyOverride : isCashMode
      );

    // Detailed instrumentation for Expenses & Payroll
    const cycleLogDetails: any[] = [];
    let grossBeforeProration = 0;
    let grossAfterProration = 0;
    let totalTaxesAmount = 0;

    curPayroll.forEach((pr: any) => {
      if (isCashMode && !AnalyticsEngine.isPayrollCashDisbursed(pr, cycleMap)) return;
      const factor = AnalyticsEngine.getRecordProrationFactor(pr, effectiveTrendRange, cycleMap);
      const cycleId = pr.cycleId || pr.payroll_cycle_id;
      const cycle = cycleId ? cycleMap.get(cycleId) : undefined;
      let pStart = pr.period_start || (pr as any).periodStart || (pr as any).startDate || cycle?.startDate || (cycle as any)?.start_date;
      let pEnd = pr.period_end || (pr as any).periodEnd || (pr as any).endDate || cycle?.endDate || (cycle as any)?.end_date;

      const rawGross =
        (pr.gross_salary_cents !== undefined && pr.gross_salary_cents !== null ? pr.gross_salary_cents / 100 : undefined) ??
        pr.grossSalary ??
        pr.grossSalaryHtg ??
        pr.gross ??
        pr.baseSalary ??
        0;
      const proratedGross = rawGross * factor;

      const erCnss = isSocialTaxEnabled ? (((pr.cnss_employer_cents ? pr.cnss_employer_cents / 100 : 0) || pr.onaEmployer || (pr.cnssDeduction || 0)) * factor) : 0;
      const erOfatma = isSocialTaxEnabled ? (((pr.ofatma_employer_cents ? pr.ofatma_employer_cents / 100 : 0) || (pr.cns_employer_cents ? pr.cns_employer_cents / 100 : 0) || pr.ofatmaEmployer || (pr.cnsDeduction || 0)) * factor) : 0;
      const taxSum = erCnss + erOfatma;

      grossBeforeProration += rawGross;
      grossAfterProration += proratedGross;
      totalTaxesAmount += taxSum;

      cycleLogDetails.push({
        recordId: pr.id,
        cycleId,
        startDate: pStart,
        endDate: pEnd,
        prorationFactor: factor,
        rawGross,
        proratedGross,
        taxes: isSocialTaxEnabled ? taxSum : 0,
      });
    });

    // Explicit GL vs Payroll Subledger Reconciliation
    const curGlPayrollExp = curTxs
      .filter((t) => isPayrollRelatedTransaction(t) && t.status !== "REVERSED" && (t.status as any) !== "VOID")
      .reduce((sum, t) => sum + getTxAmount(t), 0);
    const prevGlPayrollExp = prevTxs
      .filter((t) => isPayrollRelatedTransaction(t) && t.status !== "REVERSED" && (t.status as any) !== "VOID")
      .reduce((sum, t) => sum + getTxAmount(t), 0);

    const curPayrollVariance = Math.abs(curGlPayrollExp - curPayrollCost);
    const curPayrollReconciliationStatus = (curGlPayrollExp === 0 && curPayrollCost === 0)
      ? "NO_PAYROLL"
      : (curPayrollVariance < 0.01 ? "RECONCILED" : "UNRECONCILED");

    // ACC-05: Prefer Payroll Subledger SSOT whenever payroll records exist in scope so top-level totalExpenses
    // matches payrollCost + branchPerformance + departmentPerformance without intra-snapshot discrepancy;
    // fall back to GL payroll only when no subledger payroll records exist in period.
    const accrualCurExpenses = curNonPayrollExp + (curPayroll.length > 0 ? curPayrollCost : curGlPayrollExp);
    const accrualPrevExpenses = prevNonPayrollExp + (prevPayroll.length > 0 ? prevPayrollCost : prevGlPayrollExp);

    const curCashStatement = curCashResult;
    const prevCashStatement = prevCashResult;

    const totalCurExpenses = actualAccountingMode === "CASH" ? curCashStatement.totalOutflow : accrualCurExpenses;
    const totalPrevExpenses = actualAccountingMode === "CASH" ? prevCashStatement.totalOutflow : accrualPrevExpenses;

    console.debug("[KPI:Expenses] Pipeline step breakdown:", {
      expenseTransactionsCount: curTxs.filter((t) => t.type !== "INCOME" && t.status !== "REVERSED" && (t.status as any) !== "VOID" && (t.status as any) !== "CANCELLED").length,
      glExpensesSum: curGlExpenses,
      nonPayrollGlExpensesSum: curNonPayrollExp,
      payrollCyclesOverlappingCount: cycleLogDetails.length,
      cyclesBreakdown: cycleLogDetails,
      grossPayrollBeforeProration: grossBeforeProration,
      proratedGrossPayroll: grossAfterProration,
      enableTaxes: isSocialTaxEnabled,
      socialTaxesAmount: isSocialTaxEnabled ? totalTaxesAmount : 0,
      totalPayrollCostProrated: curPayrollCost,
      finalExpensesSum: totalCurExpenses,
    });

    const expenses = this.compareValues(totalCurExpenses, totalPrevExpenses, true);
    const operationalExpenses = expenses;
    const totalExpenses = expenses;
    
    // Profit Calculation & Instrumentation (Revenue GL - Total Expenses GL/Payroll)
    const curProfitVal = curRevVal - totalCurExpenses;
    const prevProfitVal = prevRevVal - totalPrevExpenses;
    const profit = this.compareValues(curProfitVal, prevProfitVal);

    console.debug("[KPI:Profit] Final Profit Calculation:", {
      revenue: curRevVal,
      expenses: totalCurExpenses,
      profitResult: curProfitVal,
    });

    // DEF-9B-06: CashOnHand Lineage & Limitation.
    const allTxsUpToCurrent = actualTxs.filter((t) => {
      if (t.status === "REVERSED" || (t.status as any) === "VOID" || (t.status as any) === "CANCELLED") return false;
      if (actualBizId && t.business_id !== actualBizId && (t as any).businessId !== actualBizId) return false;
      const txDate = getTxDate(t);
      if (!txDate) return false; // Undated transactions MUST NEVER leak into historical running balance
      return !current.endDate || txDate <= current.endDate;
    });

    const allTxsUpToPrevious = hasPreviousPeriod
      ? actualTxs.filter((t) => {
          if (t.status === "REVERSED" || (t.status as any) === "VOID" || (t.status as any) === "CANCELLED") return false;
          if (actualBizId && t.business_id !== actualBizId && (t as any).businessId !== actualBizId) return false;
          const txDate = getTxDate(t);
          if (!txDate) return false; // Undated transactions MUST NEVER leak into historical running balance
          return !previous.endDate || txDate <= previous.endDate;
        })
      : [];

    const calculateTotalCash = (txs: LedgerTransaction[], cutoffEndDate?: string) => {
      let rev = 0;
      let exp = 0;
      let adv = 0;
      const linkedInvoiceIds = new Set<string>();
      txs.forEach((t) => {
        if (t.status === "REVERSED" || (t.status as any) === "VOID" || (t.status as any) === "CANCELLED") return;
        // Only count actual cash movements
        if (t.payment_method === "NON_CASH" || (t as any).paymentMethod === "NON_CASH") return;
        if (isTreasuryTransferTransaction(t)) return;
        const txSource = String((t as any).source || "").toUpperCase();
        const linkedInv = (t as any).metadata?.linkedInvoiceId || (t as any).metadata?.invoiceId || (t as any).invoiceId || (txSource === "INVOICE" || txSource === "CRM_INVOICE" ? (t as any).referenceId : undefined);
        if (linkedInv) linkedInvoiceIds.add(String(linkedInv));

        const amt = getTxAmount(t);
        if (isIncomeTx(t)) rev += amt;
        else if (t.type === "EXPENSE" || t.type === "PAYROLL") exp += amt;
        else if (t.type === "ADVANCE") adv += amt;
      });

      // Include cash-settled CRM invoices up to cutoffEndDate if not already represented in GL txs
      if (scopedInvoices.length > 0) {
        const invCashRes = executeNormalizedCashPipeline(
          [],
          [],
          scopedInvoices.filter((inv) => !linkedInvoiceIds.has(String(inv.id))),
          { startDate: "1900-01-01", endDate: cutoffEndDate || "2099-12-31" }
        );
        rev += invCashRes.totalInflow;
      }

      return rev - exp - adv;
    };

    const cashOnHand = this.compareValues(
      calculateTotalCash(allTxsUpToCurrent, current.endDate),
      calculateTotalCash(allTxsUpToPrevious, previous.endDate)
    );

    // DEF-9B-02: Canonical Net Cash Flow (Variation de Trésorerie)
    // Derived canonically from CashBasisEngine: Total Settled Inflows - Total Settled Outflows
    const netCashFlow = this.compareValues(
      curCashStatement.netCashFlow,
      prevCashStatement.netCashFlow
    );

    // Burn Rate (expenses per day)
    const getDays = (range: DateRange) => {
      if (!range.startDate || !range.endDate) return 1;
      const d1 = new Date(range.startDate);
      const d2 = new Date(range.endDate);
      if (isNaN(d1.getTime()) || isNaN(d2.getTime())) return 1;
      const diff = Math.max(1, Math.round((d2.getTime() - d1.getTime()) / 86400000) + 1);
      return diff;
    };
    const curDays = getDays(effectiveTrendRange);
    const prevDays = hasPreviousPeriod ? getDays(previous) : 1;
    const burnRate = this.compareValues(totalCurExpenses / curDays, totalPrevExpenses / prevDays, true);

    // 4. Workforce, Payroll & Attendance KPIs
    const extractTimestampDate = (raw: any): Date | null => {
      if (!raw) return null;
      if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
      if (typeof raw === "number") {
        const d = new Date(raw);
        return isNaN(d.getTime()) ? null : d;
      }
      if (typeof raw === "string") {
        const d = new Date(raw);
        return isNaN(d.getTime()) ? null : d;
      }
      if (typeof raw === "object") {
        if (typeof raw.toDate === "function") {
          const d = raw.toDate();
          return d instanceof Date && !isNaN(d.getTime()) ? d : null;
        }
        if (typeof raw.seconds === "number") {
          const d = new Date(raw.seconds * 1000);
          return isNaN(d.getTime()) ? null : d;
        }
        const nested = raw.timestamp ?? raw.deviceTime ?? raw.iso ?? raw.time ?? raw.at;
        if (nested && nested !== raw) return extractTimestampDate(nested);
      }
      return null;
    };

    const extractTimeOnlyStr = (raw: any): string => {
      if (!raw) return "";
      if (typeof raw === "string") return raw.includes("T") ? raw.split("T").pop() || "" : raw;
      if (typeof raw === "object") {
        const nested = raw.deviceTime ?? raw.time ?? raw.timestamp;
        if (typeof nested === "string") return nested.includes("T") ? nested.split("T").pop() || "" : nested;
      }
      return "";
    };

    const getAttendanceHours = (r: AttendanceRecord | any): number => {
      if (!r) return 0;
      const st = String(r.status || "").toUpperCase();
      if (st === "ABSENT" || st === "CANCELLED" || st === "VOID" || st === "REJECTED") {
        return 0;
      }
      const directHours = [r.realHours, r.hoursWorked, r.hours_worked, r.totalHours, r.workedHours];
      for (const h of directHours) {
        const num = typeof h === "number" ? h : (typeof h === "string" && h.trim() !== "" ? Number(h) : NaN);
        if (!isNaN(num) && num > 0) return Number(num.toFixed(2));
      }
      const directMinutes = [r.totalMinutes, r.worked_minutes, r.workedMinutes, r.durationMinutes, r.duration_minutes];
      for (const m of directMinutes) {
        const num = typeof m === "number" ? m : (typeof m === "string" && m.trim() !== "" ? Number(m) : NaN);
        if (!isNaN(num) && num > 0) return Number((num / 60).toFixed(2));
      }

      const rawIn = r.checkIn || r.check_in || r.checkInTime || r.check_in_time;
      const rawOut = r.checkOut || r.check_out || r.checkOutTime || r.check_out_time;

      if (rawIn && rawOut) {
        const dIn = extractTimestampDate(rawIn);
        const dOut = extractTimestampDate(rawOut);
        if (dIn && dOut && dOut > dIn) {
          const hrs = (dOut.getTime() - dIn.getTime()) / 3600000;
          if (hrs > 0 && hrs <= 24) return Number(hrs.toFixed(2));
        }

        const strIn = extractTimeOnlyStr(rawIn);
        const strOut = extractTimeOnlyStr(rawOut);
        if (strIn.includes(":") && strOut.includes(":")) {
          const [h1, m1] = strIn.split(":").map(Number);
          const [h2, m2] = strOut.split(":").map(Number);
          if (!isNaN(h1) && !isNaN(h2)) {
            const mins1 = h1 * 60 + (m1 || 0);
            const mins2 = h2 * 60 + (m2 || 0);
            if (mins2 > mins1) return Number(((mins2 - mins1) / 60).toFixed(2));
          }
        }
      }

      if (typeof r.plannedHours === "number" && r.plannedHours > 0) return r.plannedHours;

      return 0;
    };

    // Active staff: distinct employees who have worked and have at least ONE day of presence in attendance logs for the period
    const curActiveEmpIds = new Set(
      curAttendance
        .filter((a) => {
          const st = String(a.status || "").toUpperCase();
          return st !== "ABSENT" && st !== "CANCELLED" && st !== "VOID" && st !== "REJECTED";
        })
        .map((a) => a.employeeId || (a as any).employee_id || (a as any).employeeUid || (a as any).employee_uid || (a as any).userId)
        .filter(Boolean)
    );
    const prevActiveEmpIds = new Set(
      prevAttendance
        .filter((a) => {
          const st = String(a.status || "").toUpperCase();
          return st !== "ABSENT" && st !== "CANCELLED" && st !== "VOID" && st !== "REJECTED";
        })
        .map((a) => a.employeeId || (a as any).employee_id || (a as any).employeeUid || (a as any).employee_uid || (a as any).userId)
        .filter(Boolean)
    );

    const curActiveStaffCount = curActiveEmpIds.size;
    const prevActiveStaffCount = prevActiveEmpIds.size;
    const activeStaff = this.compareValues(curActiveStaffCount, prevActiveStaffCount);

    // Attendance calculations (Dynamic SSOT: Worked Hours / Expected Hours)
    let globalIncompleteConfigCount = 0;

    const computeAttendanceKPIs = (
      attendance: AttendanceRecord[],
      staffCount: number = curActiveStaffCount || activeEmployees.length,
      payrolls: PayrollRecord[] = curPayroll,
      range: DateRange = effectiveAttendanceRange,
      scopedEmployees: Employee[] = activeEmployees
    ) => {
      let expectedTotalHours = 0;
      let expectedWorkingDaysTotal = 0;
      let localIncompleteCount = 0;
      let eligibleDaysPresentTotal = 0;
      let eligibleAttendanceHoursSum = 0;

      const holidaysList = actualSettings?.holidays || actualSettings?.business_settings?.holidays;

      // Filter eligible employees in scope
      const eligibleEmployees: { emp: Employee; contract?: EmployeeContract; res: EmployeeContractualHoursResolution }[] = [];

      (scopedEmployees || []).forEach((emp) => {
        const stEmp = String(emp.status || "").toUpperCase();
        if (
          stEmp === "TERMINATED" ||
          stEmp === "INACTIVE" ||
          stEmp === "INACTIF" ||
          stEmp === "SUSPENDED" ||
          stEmp === "SUSPENDU" ||
          emp.isActive === false ||
          (emp as any).isActive === "false"
        ) {
          return;
        }
        const empContract = (actualContracts || []).find((c) => c.employeeId === emp.id || (c as any).employee_id === emp.id);
        const res = resolveEmployeeContractualHours(emp, empContract, actualSettings);
        if (res.isIncompleteConfig) {
          localIncompleteCount++;
        } else if (res.dailyHours && res.dailyHours > 0) {
          eligibleEmployees.push({ emp, contract: empContract, res });
          const specificDays =
            (empContract as any)?.workingDays ||
            (emp as any)?.workingDays ||
            ((empContract as any)?.workingDaysPerWeek || (emp as any)?.workingDaysPerWeek
              ? undefined
              : (actualSettings?.workingDays || actualSettings?.attendanceRules?.workingDays));
          const wDays = AnalyticsEngine.getEmployeeExpectedWorkingDays(
            range.startDate,
            range.endDate,
            res.workingDaysPerWeek,
            holidaysList,
            specificDays
          );
          expectedWorkingDaysTotal += wDays;
          expectedTotalHours += wDays * res.dailyHours;
        }
      });

      globalIncompleteConfigCount = Math.max(globalIncompleteConfigCount, localIncompleteCount);

      // Strict enforcement of Zero-Fallback Rule:
      // If expectedTotalHours <= 0 or expectedWorkingDaysTotal <= 0, no synthetic fallback is injected.

      // Calculate attendance for eligible employees
      eligibleEmployees.forEach(({ emp }) => {
        const empIdCandidates = new Set(
          [emp.id, (emp as any).employee_id, (emp as any).firebase_uid, (emp as any).uid, (emp as any).user_uid].filter(Boolean).map(String)
        );
        const empEmail = (emp.email || "").toLowerCase().trim();

        const empAtt = attendance.filter((a) => {
          const attIds = [
            a.employeeId,
            (a as any).employee_id,
            (a as any).employeeUid,
            (a as any).employee_uid,
            (a as any).userId,
          ]
            .filter(Boolean)
            .map(String);
          if (attIds.some((id) => empIdCandidates.has(id))) return true;
          const aEmail = ((a as any).employee_email || (a as any).email || "").toLowerCase().trim();
          return Boolean(aEmail && empEmail && empEmail === aEmail);
        });

        // Distinct present days in range for this eligible employee
        const presentDates = new Set<string>();
        empAtt.forEach((a) => {
          const st = String(a.status || "").toUpperCase();
          const hrs = getAttendanceHours(a);
          const isPresent = st !== "ABSENT" && st !== "CANCELLED" && st !== "VOID" && st !== "REJECTED";
          if (isPresent || hrs > 0) {
            const d = resolveAnalyticsAttendanceDate(a);
            if (d && (!range.startDate || d >= range.startDate) && (!range.endDate || d <= range.endDate)) {
              presentDates.add(d);
            }
            if (hrs > 0) {
              eligibleAttendanceHoursSum += hrs;
            }
          }
        });
        eligibleDaysPresentTotal += presentDates.size;
      });

      // Also calculate payroll hours for eligible employees if attendance hours are missing
      let eligiblePayrollWorkedHours = 0;
      if (eligibleAttendanceHoursSum === 0 && payrolls && payrolls.length > 0) {
        const eligibleEmpIds = new Set(eligibleEmployees.map((e) => e.emp.id));
        const validPayrolls = (payrolls || []).filter((p: any) => {
          const pEmpId = p.employeeId || p.employee_id;
          return eligibleEmpIds.has(pEmpId) && !p.isExcluded && p.status !== "CANCELLED" && p.status !== "VOID" && p.status !== "REJECTED";
        });
        eligiblePayrollWorkedHours = validPayrolls.reduce((sum, pr: any) => {
          const factor = AnalyticsEngine.getRecordProrationFactor(pr, range, cycleMap);
          const hrs = pr.workedHours ?? pr.worked_hours ?? (pr.worked_minutes ? pr.worked_minutes / 60 : 0);
          return sum + (hrs * factor);
        }, 0);
      }

      const workedHoursSum = eligibleAttendanceHoursSum > 0 ? eligibleAttendanceHoursSum : eligiblePayrollWorkedHours;

      // Pure ratio: Eligible Worked Hours / Eligible Expected Contractual Hours (capped at 100%)
      // Non-computable when expectedTotalHours <= 0 -> null (NO_DATA); 0 when expectedTotalHours > 0 && workedHoursSum === 0 -> 0 (VALID_ZERO).
      let attRate: number | null = null;
      if (expectedTotalHours > 0) {
        attRate = workedHoursSum > 0
          ? Math.min(100, Math.max(0, parseFloat(((workedHoursSum / expectedTotalHours) * 100).toFixed(1))))
          : 0;
      }

      // Attendance Frequency: Eligible Days Present / Eligible Expected Working Days (capped at 100%)
      // Non-computable when expectedWorkingDaysTotal <= 0 -> null (NO_DATA); 0 when expectedWorkingDaysTotal > 0 && eligibleDaysPresentTotal === 0 -> 0 (VALID_ZERO).
      let attFreq: number | null = null;
      if (expectedWorkingDaysTotal > 0) {
        attFreq = eligibleDaysPresentTotal > 0
          ? Math.min(100, Math.max(0, parseFloat(((eligibleDaysPresentTotal / expectedWorkingDaysTotal) * 100).toFixed(1))))
          : 0;
      }

      // Lateness and Absence rates across recorded logs
      const total = attendance.length;
      const lates = attendance.filter((a) => String(a.status || "").toUpperCase() === "LATE").length;
      const absents = attendance.filter((a) => String(a.status || "").toUpperCase() === "ABSENT").length;
      const explicitAbsenceRate = total > 0 ? Math.round((absents / total) * 100) : 0;
      const hoursDeficitAbsenceRate = (expectedTotalHours > 0 && attRate !== null && workedHoursSum > 0)
        ? Math.max(0, 100 - attRate)
        : 0;
      const computedAbsenceRate = (total > 0 || workedHoursSum > 0)
        ? Math.max(0, Math.min(100, Math.max(explicitAbsenceRate, hoursDeficitAbsenceRate)))
        : 0;

      // Operational total worked hours across ALL employees (for avgHours reporting)
      const allPresentRecords = attendance.filter((a) => {
        const st = String(a.status || "").toUpperCase();
        return st !== "ABSENT" && st !== "CANCELLED" && st !== "VOID" && st !== "REJECTED";
      });
      const allAttendanceWorkedHours = allPresentRecords.reduce((sum, r) => sum + getAttendanceHours(r), 0);
      const totalReportedWorkedHours = allAttendanceWorkedHours > 0 ? allAttendanceWorkedHours : workedHoursSum;
      const avgDenominator = allPresentRecords.length > 0 ? allPresentRecords.length : total;

      console.debug("[KPI:Attendance] Pipeline step breakdown:", {
        filterParameters: {
          business_id: actualBizId,
          startDate: range.startDate,
          endDate: range.endDate,
          branchesCount: actualBranches?.length || 0,
          departmentsCount: actualDepts?.length || 0,
          standardQuinzaineHours,
        },
        activeOperationalEmployeesCount: staffCount,
        eligibleEmployeesCount: eligibleEmployees.length,
        incompleteConfigCount: localIncompleteCount,
        actualWorkedHoursSum: workedHoursSum,
        expectedHoursPerEmployee: eligibleEmployees.length > 0 ? Number((expectedTotalHours / eligibleEmployees.length).toFixed(1)) : 0,
        expectedTotalHours,
        expectedWorkingDaysTotal,
        eligibleDaysPresentTotal,
        computedAttendanceRate: attRate,
        computedAttendanceFrequency: attFreq,
      });

      return {
        attendanceRate: attRate,
        attendanceFrequency: attFreq,
        latenessRate: total > 0 ? Math.max(0, Math.min(100, Math.round((lates / total) * 100))) : 0,
        absenceRate: computedAbsenceRate,
        avgHours: avgDenominator > 0 ? Number((totalReportedWorkedHours / avgDenominator).toFixed(1)) : 0.0,
      };
    };

    const curAttStats = computeAttendanceKPIs(curAttendance, curActiveStaffCount || activeEmployees.length, curPayroll, effectiveAttendanceRange);
    const prevAttStats = computeAttendanceKPIs(prevAttendance, prevActiveStaffCount || activeEmployees.length, prevPayroll, previous);

    const attendanceRate = this.compareNullableValues(curAttStats.attendanceRate, prevAttStats.attendanceRate);
    const attendanceFrequency = this.compareNullableValues(curAttStats.attendanceFrequency, prevAttStats.attendanceFrequency);
    const latenessRate = this.compareValues(curAttStats.latenessRate, prevAttStats.latenessRate, true);
    const absenceRate = this.compareValues(curAttStats.absenceRate, prevAttStats.absenceRate, true);
    const avgHoursWorked = this.compareValues(curAttStats.avgHours, prevAttStats.avgHours);

    // Advances exposure (pending advances in period)
    const curAdvances = curTxs
      .filter((t) => t.type === "ADVANCE" && t.status !== "REVERSED" && (t.status as any) !== "VOID" && (t.status as any) !== "CANCELLED")
      .reduce((sum, t) => sum + getTxAmount(t), 0);
    const prevAdvances = prevTxs
      .filter((t) => t.type === "ADVANCE" && t.status !== "REVERSED" && (t.status as any) !== "VOID" && (t.status as any) !== "CANCELLED")
      .reduce((sum, t) => sum + getTxAmount(t), 0);
    const advanceExposure = this.compareValues(curAdvances, prevAdvances, true);

    // Helper to evaluate commissions for a payroll record exclusively from payroll_records (SSOT)
    // NEVER recalculates from GL transactions or sales volume
    const getRecordCommissions = (p: PayrollRecord) => {
      if (p.commission_cents !== undefined && p.commission_cents !== null) {
        return p.commission_cents / 100;
      }
      return p.commissions || (p as any).commissionsHtg || (p as any).commissionAmount || (p as any).commission || 0;
    };

    // Commissions paid across period exclusively from sealed / validated payroll records
    const getCommissionsSum = (payrolls: PayrollRecord[], range: DateRange) => {
      return (payrolls || []).reduce((sum, p: any) => {
        if (p.isExcluded || p.status === "CANCELLED" || p.status === "VOID" || p.status === "REJECTED") return sum;
        const factor = AnalyticsEngine.getRecordProrationFactor(p, range, cycleMap);
        return sum + (getRecordCommissions(p) * factor);
      }, 0);
    };

    const curComms = getCommissionsSum(curPayroll, current);
    const prevComms = getCommissionsSum(prevPayroll, previous);
    const commissionsPaid = this.compareValues(curComms, prevComms);

    // 5. Segment breakdown (Branches)
    const empBranchById = new Map<string, string>();
    const empBranchByEmail = new Map<string, string>();
    activeEmployees.forEach((e) => {
      const bId = e.branchId || (e as any).branch_id;
      if (bId) {
        if (e.id) empBranchById.set(e.id, bId);
        if (e.email) empBranchByEmail.set(e.email.toLowerCase().trim(), bId);
      }
    });

    const branchPerformance: BranchPerformance[] = (actualBranches || [])
      .filter((b) => !actualBizId || !b.business_id || b.business_id === actualBizId || (b as any).businessId === actualBizId)
      .map((br) => {
        const brEmployees = activeEmployees.filter((e) => (e.branchId || (e as any).branch_id) === br.id);
        const brAttendance = curAttendance.filter((a) => {
          const aEmpId = a.employeeId || (a as any).employee_id;
          const aEmail = ((a as any).employee_email || (a as any).email || "").toLowerCase().trim();
          const resolvedBranch =
            a.branchId ||
            (a as any).branch_id ||
            (aEmpId ? empBranchById.get(aEmpId) : undefined) ||
            (aEmail ? empBranchByEmail.get(aEmail) : undefined);
          return resolvedBranch === br.id;
        });
        const brTxs = curTxs.filter((t) => {
          const tEmpId = t.employeeId || (t as any).employee_id;
          const tEmail = (t.employee_email || (t as any).employeeEmail || (t as any).email || "").toLowerCase().trim();
          const resolvedBranch =
            t.branchId ||
            (t as any).branch_id ||
            (t as any).cost_center_id ||
            (tEmpId ? empBranchById.get(tEmpId) : undefined) ||
            (tEmail ? empBranchByEmail.get(tEmail) : undefined);
          return resolvedBranch === br.id;
        });
        const brPayrolls = curPayroll.filter((p) => {
          const pEmpId = p.employeeId || p.employee_id;
          const pEmail = ((p as any).employee_email || (p as any).employeeEmail || (p as any).email || "").toLowerCase().trim();
          const resolvedBranch =
            p.branch_id ||
            (p as any).branchId ||
            (pEmpId ? empBranchById.get(pEmpId) : undefined) ||
            (pEmail ? empBranchByEmail.get(pEmail) : undefined);
          return resolvedBranch === br.id;
        });

        const brInvoices = scopedInvoices.filter((inv: any) => {
          const invEmpId = inv.employeeId || inv.employee_id || inv.assignedTo;
          const invBranch = inv.branchId || inv.branch_id || inv.cost_center_id || (invEmpId ? empBranchById.get(invEmpId) : undefined);
          return invBranch === br.id;
        });

        let brRev = 0;
        let brPayrollCost = 0;
        let brNonPayrollExp = 0;
        let brExpenses = 0;

        if (actualAccountingMode === "CASH") {
          const cashRes = executeNormalizedCashPipeline(brPayrolls, brTxs, brInvoices, effectiveCashRange);
          brRev = cashRes.totalInflow;
          brPayrollCost = sumPayrollDetails(brPayrolls, brTxs, effectiveTrendRange, true);
          brExpenses = cashRes.totalOutflow;
          brNonPayrollExp = Math.max(0, brExpenses - brPayrollCost);
        } else {
          brRev = brTxs
            .filter((t) => isIncomeTx(t))
            .reduce((sum, t) => sum + getTxAmount(t), 0);
          brPayrollCost = sumPayrollDetails(brPayrolls, brTxs, effectiveTrendRange, false);
          brNonPayrollExp = sumNonPayrollExpenses(brTxs);
          brExpenses = brPayrollCost + brNonPayrollExp;
        }
        const brProfit = brRev - brExpenses;
        const brMargin = brRev > 0 ? (brProfit / brRev) * 100 : 0;

        const attStats = computeAttendanceKPIs(brAttendance, brEmployees.length, brPayrolls, effectiveAttendanceRange, brEmployees);
        const attRate = attStats.attendanceRate;

        const efficiencyScore = Math.max(
          10,
          Math.min(
            100,
            (attRate !== null ? attRate * 0.4 : 0) + (brMargin > 0 ? Math.min(60, brMargin) : 10) + brEmployees.length * 2
          )
        );

        return {
          branchId: br.id,
          branchName: br.name,
          revenue: parseFloat(brRev.toFixed(2)),
          expenses: parseFloat(brExpenses.toFixed(2)),
          payrollCost: parseFloat(brPayrollCost.toFixed(2)),
          nonPayrollExpenses: parseFloat(brNonPayrollExp.toFixed(2)),
          profit: parseFloat(brProfit.toFixed(2)),
          margin: parseFloat(brMargin.toFixed(2)),
          attendanceRate: attRate,
          attendanceFrequency: attStats.attendanceFrequency,
          employeeCount: brEmployees.length,
          efficiencyScore: Math.round(efficiencyScore),
        };
      });

    // 6. Segment breakdown (Departments & Cost Centers)
    // DEF-REV-01: Department accounting revenue originates strictly from posted GL Income (or Cash inflows in CASH mode),
    // NEVER from payroll_records commercial sales attribution (sales_cents / salesHtg).
    const deptMap = new Map<string, { 
      name: string; 
      payrollCost: number; 
      nonPayrollExp: number; 
      glIncome: number;
      txs: LedgerTransaction[];
      payrolls: PayrollRecord[];
      empCount: number; 
      employees: Employee[];
      attList: AttendanceRecord[];
    }>();
    
    // Helper to resolve department using ReferenceResolver / DepartmentAliasEngine SSOT
    const resolveDeptObj = (query: string | undefined | null): Department | undefined => {
      if (!query) return undefined;
      return ReferenceResolver.resolveDepartment(actualDepts || [], query);
    };

    // Initialize with registered departments
    (actualDepts || [])
      .filter((d) => !actualBizId || !d.business_id || d.business_id === actualBizId || (d as any).businessId === actualBizId)
      .forEach((dept) => {
        const deptEmployees = activeEmployees.filter((e) => {
          const empDeptRaw = e.departmentId || (e as any).department_id || (e as any).department_name;
          if (!empDeptRaw) return false;
          const resolved = resolveDeptObj(empDeptRaw);
          return resolved ? resolved.id === dept.id : empDeptRaw === dept.id;
        });

        deptMap.set(dept.id, {
          name: dept.name,
          payrollCost: 0,
          nonPayrollExp: 0,
          glIncome: 0,
          txs: [],
          payrolls: [],
          empCount: deptEmployees.length,
          employees: deptEmployees,
          attList: [],
        });
      });

    // Attribute payroll expenses to departments
    curPayroll.forEach((p: any) => {
      const statusUpper = (p.status || "").toUpperCase();
      if (statusUpper === "CANCELLED" || statusUpper === "VOID" || statusUpper === "REJECTED" || p.isExcluded) {
        return;
      }

      const pEmail = (p.employee_email || p.employeeEmail || p.email || "").toLowerCase().trim();
      const emp = activeEmployees.find(
        (e) => e.id === (p.employeeId || p.employee_id) || (pEmail && e.email && e.email.toLowerCase().trim() === pEmail)
      );
      const rawDeptStr = p.department_id || (p as any).departmentId || p.department_name || emp?.departmentId || (emp as any)?.department_id;
      const resolvedDept = resolveDeptObj(rawDeptStr);
      const deptId = resolvedDept ? resolvedDept.id : (rawDeptStr || "general");

      if (!deptMap.has(deptId)) {
        deptMap.set(deptId, {
          name: resolvedDept?.name || (deptId === "general" ? "Administration Générale" : deptId),
          payrollCost: 0,
          nonPayrollExp: 0,
          glIncome: 0,
          txs: [],
          payrolls: [],
          empCount: 0,
          employees: [],
          attList: [],
        });
      }
      const entry = deptMap.get(deptId)!;
      entry.payrolls.push(p);

      if (isCashMode && !AnalyticsEngine.isPayrollCashDisbursed(p, cycleMap)) {
        return;
      }

      const factor = AnalyticsEngine.getRecordProrationFactor(p, effectiveTrendRange, cycleMap);
      if (factor <= 0) return;

      const isGrossHtg = p.grossSalaryHtg !== undefined && p.grossSalaryHtg !== null;
      const rawGross = p.grossSalaryHtg ?? (p.gross_salary_cents !== undefined && p.gross_salary_cents !== null ? p.gross_salary_cents / 100 : undefined) ?? p.grossSalary ?? p.gross ?? p.baseSalary ?? 0;
      const pCurrency = isGrossHtg ? "HTG" : (p.currency || p.currency_code || p.currencyCode || "HTG");
      const pDate = toDateOnly(p.paidAt || p.paymentDate || p.effectiveAccountingDate || p.created_at || p.createdAt);
      const pExplicitRate = p.exchange_rate ?? p.exchangeRate;
      const normGross = pCurrency.toUpperCase() !== "HTG" && rawGross !== 0
        ? NormalizedAmountResolver.resolveToHTG(rawGross, pCurrency, pDate, normalizationContext, "BRH", pExplicitRate)
        : rawGross;

      let erTaxes = 0;
      if (isSocialTaxEnabled) {
        if (p.employer_contributions_cents !== undefined && p.employer_contributions_cents !== null) {
          erTaxes = p.employer_contributions_cents / 100;
        } else {
          const erCnss = (p.cnss_employer_cents ? p.cnss_employer_cents / 100 : 0) || p.onaEmployer || (p.cnssDeduction || 0) || 0;
          const erOfatma = (p.ofatma_employer_cents ? p.ofatma_employer_cents / 100 : 0) || (p.cns_employer_cents ? p.cns_employer_cents / 100 : 0) || p.ofatmaEmployer || (p.cnsDeduction || 0) || 0;
          erTaxes = erCnss + erOfatma;
        }
      }
      const taxCurr = p.employerContributionsHtg !== undefined ? "HTG" : (p.currency || p.currency_code || p.currencyCode || "HTG");
      const normTaxes = taxCurr.toUpperCase() !== "HTG" && erTaxes !== 0
        ? NormalizedAmountResolver.resolveToHTG(erTaxes, taxCurr, pDate, normalizationContext, "BRH", pExplicitRate)
        : erTaxes;

      const pCost = (normGross + normTaxes) * factor;
      entry.payrollCost += pCost;
    });

    // Attribute transaction expenses & income to departments
    curTxs
      .filter((t) => {
        const st = (t.status || "").toUpperCase();
        return st !== "REVERSED" && st !== "VOID" && st !== "VOIDED" && st !== "CANCELLED";
      })
      .forEach((t) => {
        const tEmail = (t.employee_email || (t as any).employeeEmail || (t as any).email || "").toLowerCase().trim();
        const emp = activeEmployees.find(
          (e) =>
            (t.employeeId && e.id === t.employeeId) ||
            ((t as any).employee_id && e.id === (t as any).employee_id) ||
            (tEmail && e.email && e.email.toLowerCase().trim() === tEmail)
        );

        const rawDeptStr = t.departmentId || (t as any).department_id || (t as any).department_name || (t as any).department_code || emp?.departmentId || (emp as any)?.department_id;
        const resolvedDept = resolveDeptObj(rawDeptStr);
        const deptId = resolvedDept ? resolvedDept.id : (rawDeptStr || (t.category ? t.category : "general"));
        const deptName = resolvedDept?.name || (deptId === "general" ? "Frais Généraux" : deptId);
        const tAmount = getTxAmount(t);

        if (!deptMap.has(deptId)) {
          deptMap.set(deptId, {
            name: deptName,
            payrollCost: 0,
            nonPayrollExp: 0,
            glIncome: 0,
            txs: [],
            payrolls: [],
            empCount: 0,
            employees: [],
            attList: [],
          });
        }
        const entry = deptMap.get(deptId)!;
        entry.txs.push(t);

        if (isIncomeTx(t)) {
          entry.glIncome += tAmount;
        } else if (!AnalyticsEngine.isPayrollRelatedTransaction(t)) {
          const debitAcc = ((t as any).debit_account || (t as any).debitAccount || "").toString().trim().toUpperCase();
          const creditAcc = ((t as any).credit_account || (t as any).creditAccount || "").toString().trim().toUpperCase();
          const isBalanceSheetSettlement = debitAcc && (isLiabilityAccount(debitAcc) || isTreasuryAccount(debitAcc));
          const isRevCredit = creditAcc && /^(40\d*|410\d*|41[2-9]\d*|7\d*)/.test(creditAcc);
          if (!isBalanceSheetSettlement && !isRevCredit) {
            const typeUpper = (t.type || "").toUpperCase();
            if (typeUpper === "EXPENSE" || typeUpper === "BONUS" || typeUpper === "COMPENSATION") {
              entry.nonPayrollExp += tAmount;
            } else if (typeUpper === "PENALTY") {
              entry.nonPayrollExp -= tAmount;
            }
          }
        }
      });

    // Attribute attendance
    curAttendance.forEach((a) => {
      const aEmail = ((a as any).employee_email || (a as any).email || "").toLowerCase().trim();
      const emp = activeEmployees.find(
        (e) => e.id === (a.employeeId || (a as any).employee_id) || (aEmail && e.email && e.email.toLowerCase().trim() === aEmail)
      );
      const rawDeptStr = a.departmentId || (a as any).department_id || emp?.departmentId || (emp as any)?.department_id;
      const resolvedDept = resolveDeptObj(rawDeptStr);
      const deptId = resolvedDept ? resolvedDept.id : rawDeptStr;
      if (deptId && deptMap.has(deptId)) {
        deptMap.get(deptId)!.attList.push(a);
      }
    });

    const departmentPerformance: DepartmentPerformance[] = Array.from(deptMap.entries()).map(([deptId, data]) => {
      const attStats = computeAttendanceKPIs(data.attList, data.empCount || 1, curPayroll, effectiveAttendanceRange, data.employees);
      let rev = 0;
      let exp = 0;
      let deptPayrollCost = 0;
      let deptNonPayrollExp = 0;

      if (actualAccountingMode === "CASH") {
        const deptInvoices = scopedInvoices.filter((inv: any) => {
          const invDept = inv.departmentId || inv.department_id;
          return invDept === deptId || (!invDept && deptId === "general");
        });
        const cashRes = executeNormalizedCashPipeline(data.payrolls, data.txs, deptInvoices, effectiveCashRange);
        rev = cashRes.totalInflow;
        deptPayrollCost = sumPayrollDetails(data.payrolls, data.txs, effectiveTrendRange, true);
        exp = cashRes.totalOutflow;
        deptNonPayrollExp = Math.max(0, exp - deptPayrollCost);
      } else {
        rev = data.glIncome;
        deptPayrollCost = data.payrollCost;
        deptNonPayrollExp = data.nonPayrollExp;
        exp = deptPayrollCost + deptNonPayrollExp;
      }
      const margin = rev > 0 ? Math.round(((rev - exp) / rev) * 100) : 0;

      return {
        departmentId: deptId,
        departmentName: data.name,
        expenses: parseFloat(exp.toFixed(2)),
        payrollCost: parseFloat(deptPayrollCost.toFixed(2)),
        nonPayrollExpenses: parseFloat(deptNonPayrollExp.toFixed(2)),
        revenue: parseFloat(rev.toFixed(2)),
        margin,
        employeeCount: data.empCount,
        attendanceRate: attStats.attendanceRate,
        attendanceFrequency: attStats.attendanceFrequency,
        averageHours: attStats.avgHours,
      };
    }).sort((a, b) => b.expenses - a.expenses);

    // 7. Individual scorecards (Employees)
    const employeeScorecards: EmployeeScorecard[] = activeEmployees.map((emp) => {
      const empEmail = emp.email ? emp.email.toLowerCase().trim() : "";
      const empIdCandidates = new Set(
        [emp.id, (emp as any).employee_id, (emp as any).firebase_uid, (emp as any).uid, (emp as any).user_uid]
          .filter(Boolean)
          .map(String)
      );

      const empAttendance = curAttendance.filter((a) => {
        const attIds = [
          a.employeeId,
          (a as any).employee_id,
          (a as any).employeeUid,
          (a as any).employee_uid,
          (a as any).userId,
        ]
          .filter(Boolean)
          .map(String);
        if (attIds.some((id) => empIdCandidates.has(id))) return true;
        const aEmail = ((a as any).employee_email || (a as any).email || "").toLowerCase().trim();
        return Boolean(aEmail && empEmail && empEmail === aEmail);
      });

      const empCurPayrolls = curPayroll.filter((p) => {
        const pIds = [p.employeeId, p.employee_id, (p as any).user_uid, (p as any).firebase_uid]
          .filter(Boolean)
          .map(String);
        if (pIds.some((id) => empIdCandidates.has(id))) return true;
        const pEmail = ((p as any).employee_email || (p as any).email || "").toLowerCase().trim();
        return Boolean(pEmail && empEmail && empEmail === pEmail);
      });
      const relevantPayrolls = empCurPayrolls;

      const empTxs = curTxs.filter(
        (t) =>
          empIdCandidates.has(String(t.employeeId || "")) ||
          empIdCandidates.has(String((t as any).employee_id || "")) ||
          (empEmail &&
            (((t as any).employee_email && (t as any).employee_email.toLowerCase().trim() === empEmail) ||
              ((t as any).employeeEmail && (t as any).employeeEmail.toLowerCase().trim() === empEmail) ||
              ((t as any).email && (t as any).email.toLowerCase().trim() === empEmail)))
      );

      let commissions = 0;
      if (relevantPayrolls.length > 0) {
        commissions = relevantPayrolls.reduce((sum, p: any) => {
          const factor = AnalyticsEngine.getRecordProrationFactor(p, current, cycleMap);
          const rawComm = getRecordCommissions(p);
          const commCurr = p.commissionsHtg !== undefined ? "HTG" : (p.currency || p.currency_code || p.currencyCode || "HTG");
          const pDate = toDateOnly(p.paidAt || p.paymentDate || p.effectiveAccountingDate || p.created_at);
          const normComm = commCurr.toUpperCase() !== "HTG" && rawComm !== 0
            ? NormalizedAmountResolver.resolveToHTG(rawComm, commCurr, pDate, normalizationContext, "BRH", p.exchange_rate ?? p.exchangeRate)
            : rawComm;
          return sum + (normComm * factor);
        }, 0);
      }

      let empSalesVolume = 0;
      if (relevantPayrolls.length > 0) {
        empSalesVolume = relevantPayrolls.reduce((sum: number, p: any) => {
          const factor = AnalyticsEngine.getRecordProrationFactor(p, current, cycleMap);
          const isSalesHtg = p.salesHtg !== undefined && p.salesHtg !== null;
          const rawSales = (p.sales_cents ? p.sales_cents / 100 : (p.salesHtg || p.salesVolume || p.sales_gl || 0));
          const sCurr = isSalesHtg ? "HTG" : (p.currency || p.currency_code || p.currencyCode || "HTG");
          const pDate = toDateOnly(p.paidAt || p.paymentDate || p.effectiveAccountingDate || p.created_at);
          const normSales = sCurr.toUpperCase() !== "HTG" && rawSales !== 0
            ? NormalizedAmountResolver.resolveToHTG(rawSales, sCurr, pDate, normalizationContext, "BRH", p.exchange_rate ?? p.exchangeRate)
            : rawSales;
          return sum + (normSales * factor);
        }, 0);
      }
      if (empSalesVolume === 0 && empTxs.length > 0) {
        empSalesVolume = empTxs
          .filter((t) => isIncomeTx(t))
          .reduce((sum, t) => sum + getTxAmount(t), 0);
      }

      const latestPayroll = relevantPayrolls[0];
      const analyticsTodayStr = getTodayInBusinessTimezone(actualSettings?.timezone);
      const evaluatedEmpAttendance = empAttendance.map((a) => ({
        raw: a,
        eval: evaluateAttendanceRecordForDisplay(a, analyticsTodayStr, {
          timezone: actualSettings?.timezone,
          excusedPaid: Boolean(actualSettings?.excusedPaid)
        })
      }));
      const completedOrCountableDays = evaluatedEmpAttendance.filter(
        (x) => !x.eval.isInProgress
      );
      const totalDays = completedOrCountableDays.length;
      const lates = evaluatedEmpAttendance.filter(
        (x) => x.eval.effectiveStatus === "LATE" || x.eval.lateMinutes > 0
      ).length;
      const absents = evaluatedEmpAttendance.filter(
        (x) => x.eval.countsAsUnjustifiedAbsence
      ).length;
      const presentRecords = evaluatedEmpAttendance.filter(
        (x) => x.eval.countsAsWorkedDay || x.eval.actualHours > 0
      );

      const matchingContracts = (actualContracts || []).filter((c) => {
        const cIds = [c.employeeId, (c as any).employee_id, (c as any).firebase_uid, (c as any).uid]
          .filter(Boolean)
          .map(String);
        if (cIds.some((id) => empIdCandidates.has(id))) return true;
        const cEmail = ((c as any).employee_email || (c as any).email || "").toLowerCase().trim();
        return Boolean(cEmail && empEmail && empEmail === cEmail);
      });
      const empContract =
        matchingContracts
          .slice()
          .sort((a: any, b: any) => {
            const aActive = String(a?.status || "active").toLowerCase() !== "terminated" ? 1 : 0;
            const bActive = String(b?.status || "active").toLowerCase() !== "terminated" ? 1 : 0;
            if (aActive !== bActive) return bActive - aActive;
            const aTs = Date.parse(a?.updatedAt || a?.updated_at || a?.generatedAt || a?.createdAt || "") || 0;
            const bTs = Date.parse(b?.updatedAt || b?.updated_at || b?.generatedAt || b?.createdAt || "") || 0;
            return bTs - aTs;
          })[0] || undefined;
      const res = resolveEmployeeContractualHours(emp, empContract, actualSettings);
      const holidaysList = actualSettings?.holidays || actualSettings?.business_settings?.holidays;
      const specificDays =
        (empContract as any)?.workingDays ||
        (emp as any)?.workingDays ||
        ((empContract as any)?.workingDaysPerWeek || (emp as any)?.workingDaysPerWeek
          ? undefined
          : actualSettings?.workingDays);

      const overtimeHours = evaluatedEmpAttendance.reduce((sum, x) => {
        if (x.eval.overtimeMinutes > 0) {
          return sum + x.eval.overtimeMinutes / 60;
        }
        if (x.eval.effectiveStatus === "OVERTIME") {
          const planned =
            x.eval.plannedHours !== null && x.eval.plannedHours >= 0
              ? x.eval.plannedHours
              : (res.dailyHours || 0);
          return sum + Math.max(0, x.eval.actualHours - planned);
        }
        return sum;
      }, 0);
      let totalHours = presentRecords.reduce((sum, x) => sum + (x.eval.actualHours > 0 ? x.eval.actualHours : getAttendanceHours(x.raw)), 0);
      if (totalHours === 0 && relevantPayrolls.length > 0) {
        totalHours = relevantPayrolls.reduce((sum, p: any) => {
          const factor = AnalyticsEngine.getRecordProrationFactor(p, current, cycleMap);
          const hrs = (p.workedHours ?? (p.worked_minutes ? p.worked_minutes / 60 : (p.hours || 0)));
          return sum + (hrs * factor);
        }, 0);
      }
      
      const empWDays = (res.dailyHours && res.dailyHours > 0)
        ? AnalyticsEngine.getEmployeeExpectedWorkingDays(effectiveAttendanceRange.startDate, effectiveAttendanceRange.endDate, res.workingDaysPerWeek, holidaysList, specificDays)
        : 0;
      const mustWorkHours = (res.dailyHours && res.dailyHours > 0) ? empWDays * res.dailyHours : 0;

      const hasWorked = (presentRecords.length > 0 && totalHours > 0) || totalHours > 0 || commissions > 0 || empSalesVolume > 0;

      const latenessScore = totalDays > 0 ? (lates / totalDays) * 100 : 0;
      const attendanceConsistencyScore: number | null = mustWorkHours > 0 ? Math.min(100, Math.round((totalHours / mustWorkHours) * 100)) : null;

      const commissionBonus = Math.min(20, (commissions / (emp.baseSalary || 1)) * 100);
      const productivityIndex = hasWorked
        ? Math.max(0, Math.min(100, Math.round((attendanceConsistencyScore ?? 0) + commissionBonus)))
        : 0;

      const empBaseSalaryRaw = emp.baseSalary 
        ?? (emp as any).base_salary 
        ?? ((emp as any).base_salary_cents ? (emp as any).base_salary_cents / 100 : 0)
        ?? ((emp as any).monthly_salary_cents ? (emp as any).monthly_salary_cents / 200 : 0)
        ?? (relevantPayrolls[0]?.baseSalary || (relevantPayrolls[0]?.base_salary_cents ? relevantPayrolls[0].base_salary_cents / 100 : 0));
      const empSalaryCurr = (emp as any).currency || "HTG";
      const empBaseSalary = empSalaryCurr.toUpperCase() !== "HTG" && empBaseSalaryRaw !== 0
        ? NormalizedAmountResolver.resolveToHTG(empBaseSalaryRaw, empSalaryCurr, effectiveTrendRange.endDate || undefined, normalizationContext)
        : empBaseSalaryRaw;

      const totalBaseSalary = relevantPayrolls.length > 0
        ? relevantPayrolls.reduce((sum, p: any) => {
            const rawBase = p.baseSalary || (p.base_salary_cents ? p.base_salary_cents / 100 : empBaseSalaryRaw);
            const pCurr = p.currency || p.currency_code || p.currencyCode || empSalaryCurr || "HTG";
            const pDate = toDateOnly(p.paidAt || p.paymentDate || p.effectiveAccountingDate || p.created_at);
            return sum + (pCurr.toUpperCase() !== "HTG" && rawBase !== 0
              ? NormalizedAmountResolver.resolveToHTG(rawBase, pCurr, pDate, normalizationContext, "BRH", p.exchange_rate ?? p.exchangeRate)
              : rawBase);
          }, 0)
        : (hasWorked ? empBaseSalary : 0);

      const totalNetPaid = relevantPayrolls.length > 0
        ? relevantPayrolls.reduce((sum, p: any) => {
            const rawNet = p.netPaid || (p.net_salary_cents ? p.net_salary_cents / 100 : 0);
            const pCurr = p.currency || p.currency_code || p.currencyCode || "HTG";
            const pDate = toDateOnly(p.paidAt || p.paymentDate || p.effectiveAccountingDate || p.created_at);
            return sum + (pCurr.toUpperCase() !== "HTG" && rawNet !== 0
              ? NormalizedAmountResolver.resolveToHTG(rawNet, pCurr, pDate, normalizationContext, "BRH", p.exchange_rate ?? p.exchangeRate)
              : rawNet);
          }, 0)
        : (hasWorked ? (empBaseSalary + commissions) : 0);

      const empPayrollCost = sumPayrollDetails(relevantPayrolls, empTxs, current);
      const underperformanceSignal = hasWorked && (latenessScore > 20 || (attendanceConsistencyScore !== null && attendanceConsistencyScore < 80));

      const resolvedDeptObj = resolveDeptObj(emp.departmentId || (emp as any).department_id);

      return {
        employeeId: emp.id,
        employeeName: emp.name,
        branchId: emp.branchId || (emp as any).branch_id,
        departmentId: resolvedDeptObj ? resolvedDeptObj.id : (emp.departmentId || (emp as any).department_id),
        attendanceConsistencyScore: attendanceConsistencyScore !== null ? Math.round(attendanceConsistencyScore) : null,
        latenessScore: Math.round(latenessScore),
        productivityIndex: Math.round(productivityIndex),
        overtimeHours: parseFloat(overtimeHours.toFixed(1)),
        totalHours: parseFloat(totalHours.toFixed(1)),
        baseSalary: totalBaseSalary,
        commissions,
        netPaid: totalNetPaid,
        payrollCost: parseFloat(empPayrollCost.toFixed(2)),
        underperformanceSignal,
        salesVolume: empSalesVolume,
      };
    });

    // Sort employeeScorecards: Active/Worked personnel first, ranked by productivity & hours worked
    employeeScorecards.sort((a, b) => {
      const aWorked = a.totalHours > 0 || a.commissions > 0;
      const bWorked = b.totalHours > 0 || b.commissions > 0;
      if (aWorked !== bWorked) return aWorked ? -1 : 1;
      if (b.productivityIndex !== a.productivityIndex) {
        return b.productivityIndex - a.productivityIndex;
      }
      return b.totalHours - a.totalHours;
    });

    // 8. Forecast Engine
    const forecast: ShortTermForecast = {
      forecast7Days: profit.currentValue - burnRate.currentValue * 7,
      forecast15Days: profit.currentValue - burnRate.currentValue * 15,
      forecast30Days: profit.currentValue - burnRate.currentValue * 30,
    };

    // 9. Static or dynamic trends mapping
    const getLabelFr = (key: string): string => {
      const labels: Record<string, string> = {
        Jan: "Janvier",
        Feb: "Février",
        Mar: "Mars",
        Apr: "Avril",
        May: "Mai",
        Jun: "Juin",
        Jul: "Juillet",
      };
      return labels[key] || key;
    };

    const getLabelHt = (key: string): string => {
      const labels: Record<string, string> = {
        Jan: "Janvye",
        Feb: "Fevriye",
        Mar: "Mas",
        Apr: "Avril",
        May: "Me",
        Jun: "Jen",
        Jul: "Jiyè",
      };
      return labels[key] || key;
    };

    const monthNamesFr = ["Jan", "Fév", "Mar", "Avr", "Mai", "Jun", "Jul", "Aoû", "Sep", "Oct", "Nov", "Déc"];
    const monthNamesHt = ["Janv", "Fevr", "Mas", "Avr", "Me", "Jen", "Jiyè", "Out", "Sept", "Okt", "Nov", "Des"];

    const expenseBreakdown = Object.entries(
      curTxs
        .filter(t => t.type === 'EXPENSE' && t.status !== "REVERSED" && (t.status as any) !== "VOID")
        .reduce((acc, t) => {
          const cat = t.category || 'Autres';
          acc[cat] = (acc[cat] || 0) + getTxAmount(t);
          return acc;
        }, {} as Record<string, number>)
    ).map(([name, value]) => ({ name, value }));

    // Generate period-scoped buckets strictly matching current.startDate and current.endDate
    interface TrendBucket {
      key: string;
      label: string;
      startDate: string;
      endDate: string;
    }

    const sParts = effectiveTrendRange.startDate.split("-").map(p => parseInt(p, 10));
    const eParts = effectiveTrendRange.endDate.split("-").map(p => parseInt(p, 10));
    const sDate = new Date(sParts[0], (sParts[1] || 1) - 1, sParts[2] || 1);
    const eDate = new Date(eParts[0], (eParts[1] || 1) - 1, eParts[2] || 1);
    const diffDays = Math.max(1, Math.round((eDate.getTime() - sDate.getTime()) / (1000 * 60 * 60 * 24)) + 1);

    const buckets: TrendBucket[] = [];

    if (diffDays <= 31) {
      // Granularity: Day by day across the selected range (e.g. 1 Juil - 15 Juil)
      const cur = new Date(sDate);
      while (cur <= eDate) {
        const y = cur.getFullYear();
        const m = String(cur.getMonth() + 1).padStart(2, "0");
        const d = String(cur.getDate()).padStart(2, "0");
        const dateStr = `${y}-${m}-${d}`;
        const dayNum = cur.getDate();
        const mIdx = cur.getMonth();
        const mShort = language === "ht" ? (monthNamesHt[mIdx] || "Janv") : (monthNamesFr[mIdx] || "Jan");
        buckets.push({
          key: dateStr,
          label: `${dayNum} ${mShort}`,
          startDate: dateStr,
          endDate: dateStr,
        });
        cur.setDate(cur.getDate() + 1);
      }
    } else if (diffDays <= 92) {
      // Granularity: Week by week intervals
      let cur = new Date(sDate);
      let weekNum = 1;
      while (cur <= eDate) {
        const wStart = new Date(cur);
        const wEnd = new Date(cur);
        wEnd.setDate(wEnd.getDate() + 6);
        if (wEnd > eDate) {
          wEnd.setTime(eDate.getTime());
        }
        const sY = wStart.getFullYear();
        const sM = String(wStart.getMonth() + 1).padStart(2, "0");
        const sD = String(wStart.getDate()).padStart(2, "0");
        const eY = wEnd.getFullYear();
        const eM = String(wEnd.getMonth() + 1).padStart(2, "0");
        const eD = String(wEnd.getDate()).padStart(2, "0");
        buckets.push({
          key: `week_${weekNum}`,
          label: `Sem ${weekNum} (${sD}/${sM}-${eD}/${eM})`,
          startDate: `${sY}-${sM}-${sD}`,
          endDate: `${eY}-${eM}-${eD}`,
        });
        weekNum++;
        cur.setDate(cur.getDate() + 7);
      }
    } else {
      // Granularity: Month by month intervals
      let cur = new Date(sDate.getFullYear(), sDate.getMonth(), 1);
      while (cur <= eDate) {
        const y = cur.getFullYear();
        const mIdx = cur.getMonth();
        const mStr = String(mIdx + 1).padStart(2, "0");
        const lastDay = new Date(y, mIdx + 1, 0).getDate();
        const startStr = `${y}-${mStr}-01`;
        const endStr = `${y}-${mStr}-${String(lastDay).padStart(2, "0")}`;
        const label = language === "ht" ? `${monthNamesHt[mIdx]} ${y}` : `${monthNamesFr[mIdx]} ${y}`;
        buckets.push({
          key: `${y}-${mStr}`,
          label,
          startDate: startStr,
          endDate: endStr,
        });
        cur.setMonth(cur.getMonth() + 1);
      }
    }

    const historicalTrends: TrendPoint[] = buckets.map((b) => {
      const bucketRange: DateRange = { startDate: b.startDate, endDate: b.endDate };

      const matchPayrolls = (actualPayroll || []).filter((p) => {
        return matchesBusiness(p) && (p.status as any) !== "REJECTED" && (p.status as any) !== "VOID" && isPayrollInPeriod(p, bucketRange);
      });

      const matchAttendance = (actualAttendance || []).filter((a) => {
        const aDate = getAttendanceDate(a);
        if (!aDate) return false;
        return aDate >= b.startDate && aDate <= b.endDate;
      });

      const matchTransactions = (actualTxs || []).filter((tx) => {
        if (tx.status === "REVERSED" || (tx.status as any) === "VOID" || (tx.status as any) === "CANCELLED") return false;
        if (actualBizId && tx.business_id !== actualBizId && (tx as any).businessId !== actualBizId) return false;
        const txDate = getTxDate(tx);
        if (!txDate) return false;
        return txDate >= b.startDate && txDate <= b.endDate;
      });

      let gross = 0;
      let net = 0;

      if (actualAccountingMode === "CASH") {
        const cashRes = executeNormalizedCashPipeline(matchPayrolls, matchTransactions, scopedInvoices, bucketRange);
        gross = cashRes.totalInflow;
        net = cashRes.totalInflow - cashRes.totalOutflow;
      } else {
        const grossValResolved = matchTransactions
          .filter((t) => isIncomeTx(t))
          .reduce((sum, t) => sum + getTxAmount(t), 0);

        // True Operational Expenses strictly in bucket (normalized, respecting ACC-01 & liability exclusion)
        const opExpenses = AnalyticsEngine.computeOperationalExpenses(
          matchTransactions,
          bucketRange,
          actualBizId,
          false,
          normalizationContext
        );

        // Prorated or exact payroll in bucket (prefers subledger over GL consistent with ACC-05)
        let payrollInBucket = 0;
        if (matchPayrolls.length > 0) {
          payrollInBucket = AnalyticsEngine.computePayrollCost(
            matchPayrolls,
            bucketRange,
            isSocialTaxEnabled,
            cycleMap,
            normalizationContext,
            false
          );
        } else {
          payrollInBucket = matchTransactions
            .filter((t) => isPayrollRelatedTransaction(t) && t.status !== "REVERSED" && (t.status as any) !== "VOID")
            .reduce((sum, t) => sum + getTxAmount(t), 0);
        }

        const totalCosts = opExpenses + payrollInBucket;
        gross = grossValResolved;
        net = grossValResolved - totalCosts;
      }

      let staff = new Set([
        ...matchPayrolls.map((p) => p.employeeId || p.employee_id),
        ...matchAttendance.map((a) => a.employeeId || (a as any).employee_id)
      ]).size;

      if (staff === 0) {
        staff = (actualEmployees || []).filter(e => e.status !== "TERMINATED").length;
      }

      const scans = matchAttendance.length;
      const sumHrs = matchAttendance.reduce((sum, a) => sum + getAttendanceHours(a), 0);
      const hours = matchAttendance.length > 0 ? parseFloat((sumHrs / matchAttendance.length).toFixed(1)) : 0.0;

      return {
        key: b.key,
        label: b.label,
        gross,
        net,
        staff,
        scans,
        hours,
      };
    });

    // 10. Risk & Anomalies Check (Forensic Auditing)
    const anomalies: Anomaly[] = [];

    // Basic expense anomaly
    const avgExpense =
      curTxs.filter((t) => t.type === "EXPENSE").reduce((sum, t, _, arr) => sum + getTxAmount(t) / (arr.length || 1), 0) || 0;
    curTxs.forEach((tx) => {
      const txAmtHtg = getTxAmount(tx);
      if (tx.type === "EXPENSE" && txAmtHtg > avgExpense * 3.5) {
        anomalies.push({
          txId: tx.id,
          description: `Unusually high expense detected: ${Math.round(txAmtHtg).toLocaleString()} HTG (Expected average ~${Math.round(
            avgExpense
          ).toLocaleString()})`,
          severity: "HIGH",
        });
      }
    });

    // Attendance anomaly (extreme lateness or absent ratios)
    employeeScorecards.forEach((score) => {
      if (score.latenessScore > 25) {
        anomalies.push({
          employeeId: score.employeeId,
          description: `Anomalie d'assiduité détectée pour ${score.employeeName} (${score.latenessScore}% de retards).`,
          severity: "LOW",
        });
      }
    });

    // 11. Compute Workforce Profitability Intelligence Snapshot
    const workforceProfitability = WorkforceProfitabilityEngine.generateWorkforceProfitabilitySnapshot(
      actualBizId,
      period,
      actualEmployees,
      curTxs,
      curAttendance,
      curPayroll,
      actualDepts,
      actualBranches,
      actualActivities,
      effectiveAttendanceRange.startDate,
      effectiveAttendanceRange.endDate,
      actualSettings,
      normalizationContext,
      actualContracts,
      actualCycles,
      actualAccountingMode
    );

    const profitMargin = revenue.currentValue > 0 ? (profit.currentValue / revenue.currentValue) * 100 : 0;
    const payrollCostRatio = expenses.currentValue > 0 ? (payrollCost.currentValue / expenses.currentValue) * 100 : 0;

    let totalGross = 0;
    let totalCommissions = commissionsPaid.currentValue || 0;

    let totalCnss = 0;
    let totalCns = 0;
    let employerCharges = 0;

    curPayroll.forEach((p: any) => {
      if (isCashMode && !AnalyticsEngine.isPayrollCashDisbursed(p, cycleMap)) return;
      const factor = AnalyticsEngine.getRecordProrationFactor(p, effectiveTrendRange, cycleMap);
      if (factor <= 0) return;

      const pCurr = p.grossSalaryHtg !== undefined ? "HTG" : (p.currency || p.currency_code || p.currencyCode || "HTG");
      const pDate = toDateOnly(p.paidAt || p.paymentDate || p.effectiveAccountingDate || p.created_at);
      const pRate = p.exchange_rate ?? p.exchangeRate;
      const normPrVal = (v: number, forceHtg = false) =>
        !forceHtg && pCurr.toUpperCase() !== "HTG" && v !== 0
          ? NormalizedAmountResolver.resolveToHTG(v, pCurr, pDate, normalizationContext, "BRH", pRate)
          : v;

      const rawGross = ((p.gross_salary_cents !== undefined && p.gross_salary_cents !== null ? p.gross_salary_cents / 100 : undefined) ?? p.grossSalary ?? p.grossSalaryHtg ?? p.gross ?? p.baseSalary ?? 0);
      totalGross += normPrVal(rawGross, p.grossSalaryHtg !== undefined) * factor;

      if (isSocialTaxEnabled) {
        const empCnss = normPrVal((p.cnss_employee_cents ? p.cnss_employee_cents / 100 : 0) || (p.cnssDeduction || 0) || (p.onaEmployee || 0)) * factor;
        const erCnss = normPrVal((p.cnss_employer_cents ? p.cnss_employer_cents / 100 : 0) || (p.onaEmployer || 0)) * factor;
        totalCnss += (empCnss + erCnss);

        const empCns = normPrVal((p.cns_employee_cents ? p.cns_employee_cents / 100 : 0) || (p.cnsDeduction || 0) || (p.ofatmaEmployee || 0)) * factor;
        const erCns = normPrVal((p.ofatma_employer_cents ? p.ofatma_employer_cents / 100 : 0) || (p.cns_employer_cents ? p.cns_employer_cents / 100 : 0) || (p.ofatmaEmployer || 0)) * factor;
        totalCns += (empCns + erCns);

        employerCharges += (erCnss + erCns);
      }
    });

    const payrollAggregates = {
      payrollPaid: Math.round(totalGross),
      commissionsPaid: Math.round(totalCommissions),
      cnssContributions: Math.round(totalCnss),
      cnsContributions: Math.round(totalCns),
      employerChargesSocials: Math.round(employerCharges),
      totalEmploymentCost: Math.round(payrollCost.currentValue || (totalGross + employerCharges)),
    };

    const hrROI = AnalyticsEngine.computeHRROI(revenue.currentValue, payrollCost.currentValue);
    const payrollCostRatioCalculated = AnalyticsEngine.computePayrollRatio(payrollCost.currentValue, revenue.currentValue);

    const snapshotBase = {
      period,
      customRange: actualCustomRange,
      generatedAt: new Date().toISOString(),
      revenue,
      quickbooksSalesRevenue,
      expenses,
      operationalExpenses,
      totalExpenses,
      profit,
      netProfit: profit,
      netCashFlow,
      cashOnHand,
      burnRate,
      payrollCost,
      activeStaff,
      attendanceRate,
      attendanceFrequency,
      latenessRate,
      absenceRate,
      avgHoursWorked,
      advanceExposure,
      commissionsPaid,
      branchPerformance,
      departmentPerformance,
      employeeScorecards,
      historicalTrends,
      expenseBreakdown,
      forecast,
      anomalies,
      workforceProfitability,
      payrollAggregates,
      incompleteConfigCount: globalIncompleteConfigCount,
      isSocialTaxEnabled,
      hrROI,
      payrollReconciliation: {
        status: curPayrollReconciliationStatus,
        variance: curPayrollVariance,
        glPayrollCost: curGlPayrollExp,
        subledgerPayrollCost: curPayrollCost
      }
    };

    const hasPeriodData = curTxs.length > 0 || curAttendance.length > 0 || curPayroll.length > 0;
    const scores = ExecutiveScoreEngine.calculateScorecards(snapshotBase as any);
    const businessHealthScore = hasPeriodData && scores.length > 0
      ? Math.round(scores.reduce((sum, s) => sum + s.score, 0) / scores.length)
      : 0;

    return {
      ...snapshotBase,
      businessHealthScore,
      profitMargin,
      payrollCostRatio: payrollCostRatioCalculated
    };
  }
}
