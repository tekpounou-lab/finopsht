/**
 * FINOPS ERP — Payroll Accounting Date & Posting Policy Utility
 * 
 * Deterministic accounting posting rules:
 * - First Pay Period (Q1 / REGULAR_FIRST_HALF): Day 1 -> Day 15 => Posting Date = 15th of the payroll month
 * - Second Pay Period (Q2 / REGULAR_SECOND_HALF): Day 16 -> End of Month => Posting Date = Last calendar day of the payroll month (dynamic leap year handling)
 * - Bonus Payroll (BONUS): Follows Q1 (15th) or Q2 (Last Day) based on target period.
 */

export type PayrollType = "REGULAR_FIRST_HALF" | "REGULAR_SECOND_HALF" | "BONUS";

export interface PayrollPostingDateInput {
  label?: "Q1" | "Q2" | string;
  cycleType?: PayrollType | string;
  startDate?: string;
  start_date?: string;
  endDate?: string;
  end_date?: string;
  month?: number;
  year?: number;
  effectiveAccountingDate?: string;
}

/**
 * Calculates the deterministic accounting posting date for a payroll cycle.
 * Never hardcodes month lengths; handles leap years dynamically via JavaScript Date engine.
 */
export function calculatePayrollPostingDate(input: PayrollPostingDateInput): string {
  if (input.effectiveAccountingDate && /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveAccountingDate)) {
    return input.effectiveAccountingDate;
  }

  let year: number;
  let month: number; // 1-12

  const startStr = input.startDate || input.start_date;
  if (startStr && startStr.length >= 7) {
    const parts = startStr.split("-");
    year = parseInt(parts[0], 10);
    month = parseInt(parts[1], 10);
  } else if (input.year && input.month) {
    year = input.year;
    month = input.month;
  } else {
    const now = new Date();
    year = now.getFullYear();
    month = now.getMonth() + 1;
  }

  const endStr = input.endDate || input.end_date;
  const normalizedCycleType = String(input.cycleType || "").trim().toUpperCase();
  const normalizedLabel = String(input.label || "").trim().toUpperCase();

  // Explicit MONTHLY cycles always post on the last calendar day of the payroll month
  if (normalizedCycleType === "MONTHLY" || normalizedLabel === "MONTHLY") {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  }

  // Explicit Q2 / REGULAR_SECOND_HALF always posts on the last calendar day of the payroll month
  if (normalizedLabel === "Q2" || normalizedCycleType === "REGULAR_SECOND_HALF") {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  }

  // Explicit Q1 / REGULAR_FIRST_HALF always posts on the 15th
  if (normalizedLabel === "Q1" || normalizedCycleType === "REGULAR_FIRST_HALF") {
    return `${year}-${String(month).padStart(2, "0")}-15`;
  }

  // Infer from start/end date bounds when cycleType/label is omitted:
  // If the cycle spans past the 15th (e.g. 1..30/31 full month or 16..31 Q2), post on end of month.
  const startDay = startStr ? parseInt(startStr.split("-")[2] || "1", 10) : 1;
  const endDay = endStr ? parseInt(endStr.split("-")[2] || "0", 10) : 0;
  const isFirstHalf = endDay > 0 ? (startDay <= 15 && endDay <= 15) : startDay <= 15;

  if (isFirstHalf) {
    // 15th day of the payroll month
    return `${year}-${String(month).padStart(2, "0")}-15`;
  } else {
    // Last calendar day of the payroll month (UTC-safe, leap-year-aware)
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  }
}

/**
 * Utility to format ISO execution timestamp for audit logs alongside effective accounting date
 */
export function formatPayrollAuditDates(input: PayrollPostingDateInput, executionTimestamp?: string) {
  const executionDate = executionTimestamp || new Date().toISOString();
  const effectiveAccountingDate = calculatePayrollPostingDate(input);
  return {
    executionDate,
    effectiveAccountingDate,
  };
}
