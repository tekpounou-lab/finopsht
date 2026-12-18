import type { Employee, LedgerTransaction, PayrollRecord } from "../../../types";
import type { CashBasisSnapshot } from "../../../types/cash-basis";
import type { AccrualBasisSnapshot } from "../../../types/accrual-basis";
import {
  NormalizedAmountResolver,
  type NormalizationContext,
} from "./NormalizedAmountResolver";
import { resolveAnalyticsTxDate } from "../../../utils/dateNormalization";
import { EmployeeEligibilityService } from "../../../services/workforce/EmployeeEligibilityService";

export type DashboardDisplayCurrency = "HTG" | "USD";

export interface DashboardCurrencyState {
  requestedCurrency: DashboardDisplayCurrency;
  effectiveCurrency: DashboardDisplayCurrency;
  canConvertToUsd: boolean;
  usdToHtgRate: number | null;
  isRateFallback: boolean;
  rateUnavailableWarning: string | null;
}

export interface CanonicalExecutiveFinancialKpis {
  accountingBasis: "CASH" | "ACCRUAL";
  source: "CASH_BASIS_ENGINE" | "ACCRUAL_BASIS_ENGINE" | "ANALYTICS_SNAPSHOT_FALLBACK";
  inflowsHtg: number | null;
  outflowsHtg: number | null;
  netResultHtg: number | null;
  payrollHtg: number | null;
  profitMarginPct: number | null;
}

export interface HeadcountBreakdown {
  totalActiveCount: number;
  attendanceEligibleCount: number;
  nonAttendanceActiveCount: number;
  byBranch: Record<string, number>;
  byDepartment: Record<string, number>;
}

export interface DepartmentExpenseLineItem {
  id: string;
  date: string;
  description: string;
  category: string;
  source: "LEDGER_EXPENSE" | "LEDGER_PAYROLL" | "PAYROLL_RECORD";
  status: string;
  amountHtg: number;
  displayAmount: number;
  originalCurrency: string;
  originalAmount: number;
  employeeName?: string;
}

export interface DepartmentExpenseBreakdown {
  departmentId: string;
  accountingBasis: "CASH" | "ACCRUAL";
  effectiveCurrency: DashboardDisplayCurrency;
  items: DepartmentExpenseLineItem[];
  ledgerExpenseTotalHtg: number;
  payrollTotalHtg: number;
  grandTotalHtg: number;
  ledgerExpenseTotalDisplay: number;
  payrollTotalDisplay: number;
  grandTotalDisplay: number;
  excludedCancelledCount: number;
  excludedDuplicatePayrollCount: number;
}

const EXCLUDED_TX_STATUSES = new Set(["REVERSED", "VOID", "CANCELLED", "CANCELED"]);
const PAID_PAYROLL_STATUSES = new Set(["PAID", "DISBURSED", "POSTED", "COMPLETED", "SETTLED"]);
const INACTIVE_EMPLOYEE_STATUSES = new Set([
  "SUSPENDED",
  "SUSPENDU",
  "INACTIVE",
  "INACTIF",
  "TERMINATED",
  "ARCHIVED",
]);

/**
 * Resolves the tenant's configured display currency without mutating tenant data.
 */
export function resolveTenantDisplayCurrency(
  business?: {
    currency?: string | null;
    settings?: { currency?: string | null; defaultCurrency?: string | null } | null;
  } | null
): DashboardDisplayCurrency {
  const raw =
    business?.currency ||
    business?.settings?.currency ||
    business?.settings?.defaultCurrency ||
    "HTG";
  return String(raw).trim().toUpperCase() === "USD" ? "USD" : "HTG";
}

/**
 * Resolves the active Dashboard display currency state.
 * Never performs a silent conversion with a hardcoded fallback rate (e.g. 135).
 * When USD is requested without a verified official FX rate, effectiveCurrency remains HTG
 * and an explicit warning is surfaced to the UI.
 */
export function resolveDashboardCurrencyState(
  requestedCurrency: string | null | undefined,
  usdToHtgRate: number | null | undefined,
  isRateFallback: boolean = false
): DashboardCurrencyState {
  const normalizedRequested: DashboardDisplayCurrency =
    String(requestedCurrency || "HTG").trim().toUpperCase() === "USD" ? "USD" : "HTG";

  const hasVerifiedRate =
    typeof usdToHtgRate === "number" &&
    Number.isFinite(usdToHtgRate) &&
    usdToHtgRate > 0 &&
    !isRateFallback;

  if (normalizedRequested === "USD" && !hasVerifiedRate) {
    return {
      requestedCurrency: "USD",
      effectiveCurrency: "HTG",
      canConvertToUsd: false,
      usdToHtgRate: null,
      isRateFallback: true,
      rateUnavailableWarning:
        "Taux USD/HTG officiel indisponible — affichage maintenu en HTG sans conversion estimative.",
    };
  }

  return {
    requestedCurrency: normalizedRequested,
    effectiveCurrency: normalizedRequested,
    canConvertToUsd: hasVerifiedRate,
    usdToHtgRate: hasVerifiedRate ? Number(usdToHtgRate) : null,
    isRateFallback: !hasVerifiedRate,
    rateUnavailableWarning: null,
  };
}

/**
 * Converts a canonical HTG amount to the effective display currency.
 */
export function convertHtgToDisplay(
  amountHtg: number | null | undefined,
  currencyState: DashboardCurrencyState
): number | null {
  if (amountHtg === null || amountHtg === undefined || !Number.isFinite(amountHtg)) {
    return null;
  }
  if (
    currencyState.effectiveCurrency === "USD" &&
    currencyState.canConvertToUsd &&
    currencyState.usdToHtgRate &&
    currencyState.usdToHtgRate > 0
  ) {
    return Number((amountHtg / currencyState.usdToHtgRate).toFixed(2));
  }
  return Number(amountHtg.toFixed(2));
}

/**
 * Formats a canonical HTG amount into the effective display currency string.
 */
export function formatDashboardMoney(
  amountHtg: number | null | undefined,
  currencyState: DashboardCurrencyState,
  options?: { prefix?: string; showSign?: boolean }
): string {
  const converted = convertHtgToDisplay(amountHtg, currencyState);
  if (converted === null) return "N/D";
  return formatAlreadyConvertedMoney(converted, currencyState.effectiveCurrency, options);
}

/**
 * Formats a value that has already been converted to the effective display currency.
 */
export function formatAlreadyConvertedMoney(
  value: number | null | undefined,
  effectiveCurrency: DashboardDisplayCurrency,
  options?: { prefix?: string; showSign?: boolean }
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "N/D";

  const signPrefix =
    options?.prefix !== undefined
      ? options.prefix
      : options?.showSign && value > 0
        ? "+"
        : "";

  if (effectiveCurrency === "USD") {
    return `${signPrefix}${value.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} USD`;
  }

  const rounded = Math.round(value);
  return `${signPrefix}${rounded.toLocaleString()} HTG`;
}

/**
 * Single Source of Truth for the 4 executive financial KPIs shared by
 * BIExecutiveKpis and ExecutiveIntelligenceCenter.
 *
 * - In CASH mode: strictly binds to CashBasisEngine so inflows - outflows === netResult.
 * - In ACCRUAL mode: strictly binds to AccrualBasisEngine (droits constatés).
 */
export function resolveCanonicalExecutiveFinancialKpis(params: {
  accountingBasis: "CASH" | "ACCRUAL";
  cashSnapshot?: CashBasisSnapshot | null;
  accrualSnapshot?: AccrualBasisSnapshot | null;
  biSnapshot?: any | null;
  fallbackRevenueHtg?: number | null;
  fallbackExpensesHtg?: number | null;
  fallbackNetResultHtg?: number | null;
  fallbackPayrollHtg?: number | null;
}): CanonicalExecutiveFinancialKpis {
  const {
    accountingBasis,
    cashSnapshot,
    accrualSnapshot,
    biSnapshot,
    fallbackRevenueHtg,
    fallbackExpensesHtg,
    fallbackNetResultHtg,
    fallbackPayrollHtg,
  } = params;

  if (accountingBasis === "CASH" && cashSnapshot) {
    const inflowsHtg = Number((cashSnapshot.cashIn?.total ?? 0).toFixed(2));
    const outflowsHtg = Number((cashSnapshot.cashOut?.total ?? 0).toFixed(2));
    const netResultHtg = Number((inflowsHtg - outflowsHtg).toFixed(2));
    const payrollHtg = Number((cashSnapshot.cashOut?.payrollPaid ?? 0).toFixed(2));
    const profitMarginPct =
      inflowsHtg > 0 ? Math.round((netResultHtg / inflowsHtg) * 100) : null;

    return {
      accountingBasis,
      source: "CASH_BASIS_ENGINE",
      inflowsHtg,
      outflowsHtg,
      netResultHtg,
      payrollHtg,
      profitMarginPct,
    };
  }

  if (accountingBasis === "ACCRUAL" && accrualSnapshot) {
    const inflowsHtg = Number((accrualSnapshot.revenueRecognized ?? 0).toFixed(2));
    const payrollHtg = Number((accrualSnapshot.payrollAccrued?.total ?? 0).toFixed(2));
    const nonPayrollExpensesHtg = Number((accrualSnapshot.expensesAccrued ?? 0).toFixed(2));
    const outflowsHtg = Number((nonPayrollExpensesHtg + payrollHtg).toFixed(2));
    const netResultHtg = Number((accrualSnapshot.netIncome ?? inflowsHtg - outflowsHtg).toFixed(2));
    const profitMarginPct =
      inflowsHtg > 0 ? Math.round((netResultHtg / inflowsHtg) * 100) : null;

    return {
      accountingBasis,
      source: "ACCRUAL_BASIS_ENGINE",
      inflowsHtg,
      outflowsHtg,
      netResultHtg,
      payrollHtg,
      profitMarginPct,
    };
  }

  const inflowsHtg =
    biSnapshot?.revenue?.currentValue !== undefined && biSnapshot?.revenue?.currentValue !== null
      ? Number(biSnapshot.revenue.currentValue)
      : fallbackRevenueHtg ?? null;
  const outflowsHtg =
    biSnapshot?.expenses?.currentValue !== undefined && biSnapshot?.expenses?.currentValue !== null
      ? Number(biSnapshot.expenses.currentValue)
      : fallbackExpensesHtg ?? null;

  let netResultHtg: number | null;
  if (accountingBasis === "CASH" && inflowsHtg !== null && outflowsHtg !== null) {
    netResultHtg = Number((inflowsHtg - outflowsHtg).toFixed(2));
  } else if (accountingBasis === "CASH") {
    netResultHtg =
      biSnapshot?.netCashFlow?.currentValue !== undefined && biSnapshot?.netCashFlow?.currentValue !== null
        ? Number(biSnapshot.netCashFlow.currentValue)
        : fallbackNetResultHtg ?? null;
  } else {
    netResultHtg =
      biSnapshot?.profit?.currentValue !== undefined && biSnapshot?.profit?.currentValue !== null
        ? Number(biSnapshot.profit.currentValue)
        : fallbackNetResultHtg ?? null;
  }

  const payrollHtg =
    biSnapshot?.payrollCost?.currentValue !== undefined && biSnapshot?.payrollCost?.currentValue !== null
      ? Number(biSnapshot.payrollCost.currentValue)
      : fallbackPayrollHtg ?? null;

  const profitMarginPct =
    inflowsHtg !== null && inflowsHtg > 0 && netResultHtg !== null
      ? Math.round((netResultHtg / inflowsHtg) * 100)
      : null;

  return {
    accountingBasis,
    source: "ANALYTICS_SNAPSHOT_FALLBACK",
    inflowsHtg,
    outflowsHtg,
    netResultHtg,
    payrollHtg,
    profitMarginPct,
  };
}

/**
 * Checks whether an employee is active and operational for headcount reporting.
 */
export function isActiveOperationalEmployee(emp: Employee): boolean {
  if (!emp) return false;
  if (!EmployeeEligibilityService.isOperationalEmployee(emp)) return false;
  const status = String(emp.status || "").trim().toUpperCase();
  if (INACTIVE_EMPLOYEE_STATUSES.has(status)) return false;
  if (emp.isActive === false || String((emp as any).isActive) === "false") return false;
  return true;
}

/**
 * Checks whether an active operational employee is eligible for attendance tracking
 * (i.e., not explicitly excluded from attendance and has operational/scheduled tracking).
 */
export function isAttendanceEligibleEmployee(emp: Employee): boolean {
  if (!isActiveOperationalEmployee(emp)) return false;
  const raw = emp as any;
  if (raw.attendanceExempt === true || raw.exemptFromAttendance === true) return false;
  if (raw.trackAttendance === false || raw.attendance_tracking === false) return false;
  if (raw.requiresAttendance === false) return false;
  const paymentModel = String(emp.paymentModel || "").toUpperCase();
  if (paymentModel === "COMMISSION_ONLY" && raw.trackAttendance !== true) return false;
  return true;
}

/**
 * Computes a single coherent headcount breakdown distinguishing:
 * - totalActiveCount (e.g., 22 active collaborators across branches/departments)
 * - attendanceEligibleCount (e.g., 12 collaborators tracked for attendance)
 *
 * Guarantees sum(byBranch) === totalActiveCount and sum(byDepartment) === totalActiveCount.
 */
export function resolveHeadcountBreakdown(
  employees: Employee[],
  options?: {
    branchId?: string;
    departmentId?: string;
    employeeId?: string;
    paymentModel?: string;
    attendanceEligibleOverride?: number | null;
  }
): HeadcountBreakdown {
  const scopedActive = (employees || []).filter((emp) => {
    if (!isActiveOperationalEmployee(emp)) return false;
    const empBranch = emp.branchId || (emp as any).branch_id;
    const empDept = emp.departmentId || (emp as any).department_id;
    if (options?.branchId && options.branchId !== "ALL" && empBranch !== options.branchId) {
      return false;
    }
    if (options?.departmentId && options.departmentId !== "ALL" && empDept !== options.departmentId) {
      return false;
    }
    if (options?.employeeId && options.employeeId !== "ALL" && emp.id !== options.employeeId) {
      return false;
    }
    if (options?.paymentModel && options.paymentModel !== "ALL" && emp.paymentModel !== options.paymentModel) {
      return false;
    }
    return true;
  });

  const byBranch: Record<string, number> = {};
  const byDepartment: Record<string, number> = {};
  let computedAttendanceEligible = 0;

  for (const emp of scopedActive) {
    const branchKey = emp.branchId || (emp as any).branch_id || "UNASSIGNED";
    const deptKey = emp.departmentId || (emp as any).department_id || "UNASSIGNED";
    byBranch[branchKey] = (byBranch[branchKey] || 0) + 1;
    byDepartment[deptKey] = (byDepartment[deptKey] || 0) + 1;
    if (isAttendanceEligibleEmployee(emp)) {
      computedAttendanceEligible += 1;
    }
  }

  const totalActiveCount = scopedActive.length;
  const override = options?.attendanceEligibleOverride;
  const attendanceEligibleCount =
    typeof override === "number" && Number.isFinite(override) && override >= 0
      ? Math.min(totalActiveCount, Math.round(override))
      : computedAttendanceEligible;

  return {
    totalActiveCount,
    attendanceEligibleCount,
    nonAttendanceActiveCount: Math.max(0, totalActiveCount - attendanceEligibleCount),
    byBranch,
    byDepartment,
  };
}

function resolveRawLedgerAmountHtg(
  tx: any,
  isCashBasis: boolean,
  normalizationContext?: NormalizationContext
): { amountHtg: number; originalCurrency: string; originalAmount: number } {
  if (!tx) return { amountHtg: 0, originalCurrency: "HTG", originalAmount: 0 };

  let rawAmt = 0;
  let isAlreadyHtg = false;

  if (typeof tx.amount === "number" && !Number.isNaN(tx.amount) && tx.amount !== 0) {
    rawAmt = Math.abs(tx.amount);
  } else if (typeof tx.amount_htg === "number" && !Number.isNaN(tx.amount_htg) && tx.amount_htg !== 0) {
    rawAmt = Math.abs(tx.amount_htg);
    isAlreadyHtg = true;
  } else if (typeof tx.amountHtg === "number" && !Number.isNaN(tx.amountHtg) && tx.amountHtg !== 0) {
    rawAmt = Math.abs(tx.amountHtg);
    isAlreadyHtg = true;
  } else if (typeof tx.amount_cents === "number" && !Number.isNaN(tx.amount_cents) && tx.amount_cents !== 0) {
    rawAmt = Math.abs(tx.amount_cents) / 100;
  } else if (typeof tx.amountCents === "number" && !Number.isNaN(tx.amountCents) && tx.amountCents !== 0) {
    rawAmt = Math.abs(tx.amountCents) / 100;
  } else if (typeof tx.total === "number" && !Number.isNaN(tx.total) && tx.total !== 0) {
    rawAmt = Math.abs(tx.total);
  } else if (typeof tx.debit === "number" && tx.debit > 0) {
    rawAmt = tx.debit;
  } else if (typeof tx.credit === "number" && tx.credit > 0) {
    rawAmt = tx.credit;
  } else if (typeof tx.debit_cents === "number" && tx.debit_cents > 0) {
    rawAmt = tx.debit_cents / 100;
  } else if (typeof tx.credit_cents === "number" && tx.credit_cents > 0) {
    rawAmt = tx.credit_cents / 100;
  }

  const txCurrency = String(tx.currency || tx.currency_code || tx.currencyCode || "HTG").toUpperCase();
  if (rawAmt > 0 && !isAlreadyHtg && txCurrency !== "HTG" && normalizationContext) {
    const txDate = resolveAnalyticsTxDate(tx, isCashBasis);
    const explicitRate = tx.exchange_rate ?? tx.exchangeRate;
    const resolvedHtg = NormalizedAmountResolver.resolveToHTG(
      rawAmt,
      txCurrency,
      txDate,
      normalizationContext,
      "BRH",
      explicitRate
    );
    return { amountHtg: resolvedHtg, originalCurrency: txCurrency, originalAmount: rawAmt };
  }

  return {
    amountHtg: rawAmt,
    originalCurrency: isAlreadyHtg ? "HTG" : txCurrency,
    originalAmount: rawAmt,
  };
}

function resolvePayrollRecordDate(record: any, isCashBasis: boolean): string {
  const candidates = isCashBasis
    ? [record.paidAt, record.paid_at, record.disbursedAt, record.paymentDate, record.payDate, record.date, record.createdAt]
    : [record.periodEnd, record.period_end, record.payDate, record.date, record.periodStart, record.createdAt];

  for (const raw of candidates) {
    if (!raw) continue;
    if (typeof raw === "string") {
      const iso = raw.split("T")[0];
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
    } else if (typeof raw === "object" && typeof raw.seconds === "number") {
      return new Date(raw.seconds * 1000).toISOString().split("T")[0];
    }
  }
  return "";
}

function resolvePayrollRecordAmountHtg(
  record: any,
  isSocialTaxEnabled: boolean,
  normalizationContext?: NormalizationContext
): { amountHtg: number; originalCurrency: string; originalAmount: number } {
  const gross =
    Number(
      record.grossSalary ??
        (record.gross_salary_cents ? record.gross_salary_cents / 100 : undefined) ??
        record.gross ??
        record.baseSalary ??
        0
    ) || 0;

  let employerCharges = 0;
  if (isSocialTaxEnabled) {
    const erCnss =
      Number(
        (record.cnss_employer_cents ? record.cnss_employer_cents / 100 : undefined) ??
          record.onaEmployer ??
          0
      ) || 0;
    const erCns =
      Number(
        (record.ofatma_employer_cents ? record.ofatma_employer_cents / 100 : undefined) ??
          (record.cns_employer_cents ? record.cns_employer_cents / 100 : undefined) ??
          record.ofatmaEmployer ??
          0
      ) || 0;
    employerCharges = erCnss + erCns;
  }

  const rawTotal = Math.max(0, gross + employerCharges);
  const currency = String(record.currency || record.currency_code || "HTG").toUpperCase();
  if (rawTotal > 0 && currency !== "HTG" && normalizationContext) {
    const dateStr = resolvePayrollRecordDate(record, false);
    const resolvedHtg = NormalizedAmountResolver.resolveToHTG(
      rawTotal,
      currency,
      dateStr,
      normalizationContext,
      "BRH",
      record.exchange_rate ?? record.exchangeRate
    );
    return { amountHtg: resolvedHtg, originalCurrency: currency, originalAmount: rawTotal };
  }

  return { amountHtg: rawTotal, originalCurrency: currency, originalAmount: rawTotal };
}

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoCalendarDate(dateStr: string): boolean {
  if (!ISO_DATE_REGEX.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

function matchesInclusivePeriod(
  dateStr: string,
  startDate?: string,
  endDate?: string
): boolean {
  const hasPeriodBound = Boolean(startDate || endDate);
  if (!hasPeriodBound) return true;
  if (!dateStr || !isValidIsoCalendarDate(dateStr)) return false;
  if (startDate && dateStr < startDate) return false;
  if (endDate && dateStr > endDate) return false;
  return true;
}

/**
 * SSOT Department Expense Breakdown used by both department cards and BIDepartmentExpensesModal.
 *
 * Guarantees:
 * - Excludes REVERSED / VOID / CANCELLED ledger transactions.
 * - Includes EXPENSE (excluding payroll-linked EXPENSE with metadata.payrollCycleId to prevent double counting).
 * - Includes PAYROLL ledger transactions, or falls back to payroll_records when no PAYROLL ledger tx exists.
 * - Respects businessId, branchId, departmentId, startDate/endDate, accountingBasis, and active display currency.
 * - Sum of line items === grandTotalHtg / grandTotalDisplay.
 */
export function computeDepartmentExpenseBreakdown(params: {
  departmentId: string;
  employees: Employee[];
  ledgerTransactions: LedgerTransaction[];
  payrollRecords?: PayrollRecord[];
  businessId?: string;
  selectedBranchId?: string;
  startDate?: string;
  endDate?: string;
  accountingBasis: "CASH" | "ACCRUAL";
  currencyState: DashboardCurrencyState;
  normalizationContext?: NormalizationContext;
  isSocialTaxEnabled?: boolean;
}): DepartmentExpenseBreakdown {
  const {
    departmentId,
    employees,
    ledgerTransactions,
    payrollRecords = [],
    businessId,
    selectedBranchId = "ALL",
    startDate,
    endDate,
    accountingBasis,
    currencyState,
    normalizationContext,
    isSocialTaxEnabled = false,
  } = params;

  const isCashBasis = accountingBasis === "CASH";

  const scopedEmployees = (employees || []).filter((e) => {
    if (businessId && e.business_id && e.business_id !== businessId) return false;
    const empBranch = e.branchId || (e as any).branch_id;
    if (selectedBranchId !== "ALL" && empBranch !== selectedBranchId) return false;
    return true;
  });

  const employeeById = new Map<string, Employee>();
  const deptEmpIds = new Set<string>();
  for (const e of scopedEmployees) {
    employeeById.set(e.id, e);
    const empDept = e.departmentId || (e as any).department_id;
    if (empDept === departmentId) {
      deptEmpIds.add(e.id);
    }
  }

  const items: DepartmentExpenseLineItem[] = [];
  let ledgerExpenseTotalHtg = 0;
  let ledgerPayrollTotalHtg = 0;
  let hasDeptPayrollTx = false;
  let excludedCancelledCount = 0;
  let excludedDuplicatePayrollCount = 0;

  for (const tx of ledgerTransactions || []) {
    if (businessId && tx.business_id && tx.business_id !== businessId) continue;

    const txBranch = tx.branchId || (tx as any).branch_id;
    if (selectedBranchId !== "ALL" && txBranch !== selectedBranchId) continue;

    const txDept = tx.departmentId || (tx as any).department_id;
    const txEmpId = tx.employeeId || (tx as any).employee_id;
    const belongsToDept =
      txDept === departmentId || (txEmpId !== undefined && deptEmpIds.has(txEmpId));
    if (!belongsToDept) continue;

    const txDate = resolveAnalyticsTxDate(tx, isCashBasis);
    if (!matchesInclusivePeriod(txDate, startDate, endDate)) continue;

    const txStatus = String(tx.status || "POSTED").toUpperCase();
    if (EXCLUDED_TX_STATUSES.has(txStatus)) {
      excludedCancelledCount += 1;
      continue;
    }

    const txType = String(tx.type || "").toUpperCase();
    if (txType !== "EXPENSE" && txType !== "PAYROLL") continue;

    if (
      txType === "EXPENSE" &&
      (tx.metadata?.payrollCycleId || (tx as any).metadata?.payroll_cycle_id)
    ) {
      excludedDuplicatePayrollCount += 1;
      continue;
    }

    const { amountHtg, originalCurrency, originalAmount } = resolveRawLedgerAmountHtg(
      tx,
      isCashBasis,
      normalizationContext
    );
    const displayAmount = convertHtgToDisplay(amountHtg, currencyState) ?? 0;
    const emp = txEmpId ? employeeById.get(txEmpId) : undefined;

    if (txType === "PAYROLL") {
      hasDeptPayrollTx = true;
      ledgerPayrollTotalHtg += amountHtg;
      items.push({
        id: tx.id || `tx-payroll-${items.length}`,
        date: txDate || "N/D",
        description: tx.description || "Décaissement Paie",
        category: tx.category || "Masse Salariale",
        source: "LEDGER_PAYROLL",
        status: txStatus,
        amountHtg: Number(amountHtg.toFixed(2)),
        displayAmount,
        originalCurrency,
        originalAmount,
        employeeName: emp?.name,
      });
    } else {
      ledgerExpenseTotalHtg += amountHtg;
      items.push({
        id: tx.id || `tx-exp-${items.length}`,
        date: txDate || "N/D",
        description: tx.description || tx.category || "Dépense d'exploitation",
        category: tx.category || "Dépense",
        source: "LEDGER_EXPENSE",
        status: txStatus,
        amountHtg: Number(amountHtg.toFixed(2)),
        displayAmount,
        originalCurrency,
        originalAmount,
        employeeName: emp?.name,
      });
    }
  }

  let subledgerPayrollTotalHtg = 0;
  if (!hasDeptPayrollTx) {
    for (const rec of payrollRecords || []) {
      const recAny = rec as any;
      if (businessId && recAny.business_id && recAny.business_id !== businessId) continue;

      const empId = rec.employeeId || recAny.employee_id;
      const emp = empId ? employeeById.get(empId) : undefined;
      const recBranch = recAny.branch_id || recAny.branchId || emp?.branchId || (emp as any)?.branch_id;
      if (selectedBranchId !== "ALL" && recBranch !== selectedBranchId) continue;

      const recDept = recAny.department_id || recAny.departmentId || emp?.departmentId || (emp as any)?.department_id;
      const belongsToDept =
        recDept === departmentId || (empId !== undefined && deptEmpIds.has(empId));
      if (!belongsToDept) continue;

      const recStatus = String(recAny.status || "POSTED").toUpperCase();
      if (EXCLUDED_TX_STATUSES.has(recStatus)) {
        excludedCancelledCount += 1;
        continue;
      }
      if (isCashBasis && !PAID_PAYROLL_STATUSES.has(recStatus)) {
        continue;
      }

      const recDate = resolvePayrollRecordDate(recAny, isCashBasis);
      if (!matchesInclusivePeriod(recDate, startDate, endDate)) continue;

      const { amountHtg, originalCurrency, originalAmount } = resolvePayrollRecordAmountHtg(
        recAny,
        isSocialTaxEnabled,
        normalizationContext
      );
      if (amountHtg <= 0) continue;

      const displayAmount = convertHtgToDisplay(amountHtg, currencyState) ?? 0;
      subledgerPayrollTotalHtg += amountHtg;

      items.push({
        id: rec.id || `payroll-${items.length}`,
        date: recDate || "N/D",
        description: `Fiche de paie — ${emp?.name || empId || "Employé"}`,
        category: isCashBasis ? "Salaires payés" : "Salaires engagés",
        source: "PAYROLL_RECORD",
        status: recStatus,
        amountHtg: Number(amountHtg.toFixed(2)),
        displayAmount,
        originalCurrency,
        originalAmount,
        employeeName: emp?.name,
      });
    }
  }

  items.sort((a, b) => b.date.localeCompare(a.date));

  const payrollTotalHtg = Number((ledgerPayrollTotalHtg + subledgerPayrollTotalHtg).toFixed(2));
  const roundedLedgerExpHtg = Number(ledgerExpenseTotalHtg.toFixed(2));
  const grandTotalHtg = Number((roundedLedgerExpHtg + payrollTotalHtg).toFixed(2));

  return {
    departmentId,
    accountingBasis,
    effectiveCurrency: currencyState.effectiveCurrency,
    items,
    ledgerExpenseTotalHtg: roundedLedgerExpHtg,
    payrollTotalHtg,
    grandTotalHtg,
    ledgerExpenseTotalDisplay: convertHtgToDisplay(roundedLedgerExpHtg, currencyState) ?? 0,
    payrollTotalDisplay: convertHtgToDisplay(payrollTotalHtg, currencyState) ?? 0,
    grandTotalDisplay: convertHtgToDisplay(grandTotalHtg, currencyState) ?? 0,
    excludedCancelledCount,
    excludedDuplicatePayrollCount,
  };
}
