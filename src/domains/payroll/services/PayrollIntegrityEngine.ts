import { FinopsException } from "../../../modules/runtime/FinopsException";
import { IRI_IMPLEMENTATION_BLOCKED_BY_POLICY_DATA, SURVIVAL_FLOOR_HTG } from "../../../constants/finance";
import { isValidDateOnly, addDaysToDateOnly } from "../../attendance/manualOverrideCalculator";
import { PayrollCycle, PayrollRecord } from "../../../types";

export type CanonicalPayRegime = "FIXED" | "HYBRID" | "COMMISSION";
export type CanonicalContractStatus = "ACTIVE" | "SUSPENDED" | "TERMINATED" | "EXPIRED";
export type CanonicalPaymentFrequency = "MONTHLY" | "BIWEEKLY" | "WEEKLY" | "HOURLY";

export interface CanonicalEmployeeContract {
  id: string;
  business_id: string;
  employee_id: string;
  contractType: "CDI" | "CDD" | "FREELANCE" | string;
  payRegime: CanonicalPayRegime;
  baseSalaryCents: number;
  currency: "HTG" | "USD";
  paymentFrequency: CanonicalPaymentFrequency;
  commissionRate?: number | null;
  hourlyRateCents?: number | null;
  effectiveFrom: string; // YYYY-MM-DD (inclusive)
  effectiveTo?: string | null; // YYYY-MM-DD (exclusive)
  status: CanonicalContractStatus;
  version: number;
  previousContractId?: string | null;
}

export interface ContractSubPeriod {
  contract: CanonicalEmployeeContract;
  startDate: string; // YYYY-MM-DD (inclusive)
  endDate: string; // YYYY-MM-DD (inclusive)
  activeWorkingDays: number;
}

export interface ContractResolutionResult {
  employeeId: string;
  subPeriods: ContractSubPeriod[];
  primaryContract: CanonicalEmployeeContract;
  warnings: string[];
  usedLegacyAdapter: boolean;
}

export interface UnifiedSurvivalFloorInput {
  grossCents: number;
  netAfterStatutoryCents: number;
  advancesCents: number;
  voluntaryDeductionsCents: number;
  currency: string;
  payRegime: string;
  hasValidContract: boolean;
  policyEnabled: boolean;
  /** Period floor in cents (e.g. 750000 for 7,500 HTG quinzaine or 1500000 for 15,000 HTG monthly). */
  periodFloorCents: number;
  /** Proration ratio in [0, 1] based on active working days / scheduled working days. */
  prorationRatio?: number;
  /** Eligible pay regimes (default: ["FIXED"]). */
  eligibleRegimes?: string[];
}

export interface UnifiedSurvivalFloorResult {
  eligible: boolean;
  applied: boolean;
  floorApplicableCents: number;
  floorSubsidyCents: number;
  netPayableCents: number;
  unrecoveredDeductionBalanceCents: number;
  reason: string;
}

export interface ProrationInput {
  cycleStartDate: string; // YYYY-MM-DD
  cycleEndDate: string; // YYYY-MM-DD
  activeStartDate?: string | null; // inclusive YYYY-MM-DD (max of hireDate, contract.effectiveFrom)
  activeEndDate?: string | null; // inclusive YYYY-MM-DD (min of terminationDate, contract.effectiveTo - 1 day)
  /** Working weekdays (0=Sun..6=Sat). Defaults to Mon-Fri [1,2,3,4,5]. */
  workingWeekdays?: number[];
  /** Unpaid absence or suspension dates (YYYY-MM-DD) within active range. */
  unpaidDates?: string[];
  /** Explicitly paid excused dates (YYYY-MM-DD) — preserved, never deducted. */
  paidExcusedDates?: string[];
}

export interface ProrationResult {
  scheduledWorkingDays: number;
  activeWorkingDays: number;
  unpaidExcludedDays: number;
  prorationRatio: number;
}

export const BLOCKING_ATTENDANCE_STATUSES = new Set([
  "INCOMPLETE",
  "FLAGGED",
  "IN_PROGRESS",
  "PENDING_REVIEW",
]);

function normalizePayRegime(raw: unknown): CanonicalPayRegime {
  const up = String(raw || "").trim().toUpperCase();
  if (up === "COMMISSION") return "COMMISSION";
  if (up === "HYBRID" || up === "HYBRIDE") return "HYBRID";
  return "FIXED";
}

function normalizeCurrency(raw: unknown): "HTG" | "USD" | "" {
  const up = String(raw || "").trim().toUpperCase();
  if (up === "HTG" || up === "USD") return up;
  return "";
}

function normalizeContractStatus(raw: unknown): CanonicalContractStatus {
  const up = String(raw || "").trim().toUpperCase();
  if (up === "SUSPENDED") return "SUSPENDED";
  if (up === "TERMINATED") return "TERMINATED";
  if (up === "EXPIRED") return "EXPIRED";
  return "ACTIVE";
}

function dayOfWeekUtc(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function enumerateDatesInclusive(startDate: string, endDate: string): string[] {
  if (!isValidDateOnly(startDate) || !isValidDateOnly(endDate) || startDate > endDate) {
    return [];
  }
  const dates: string[] = [];
  let cursor = startDate;
  let guard = 0;
  while (cursor <= endDate && guard < 400) {
    dates.push(cursor);
    cursor = addDaysToDateOnly(cursor, 1);
    guard++;
  }
  return dates;
}

/**
 * LOT 02B1-D: Pure deterministic working-day proration using arithmetic YYYY-MM-DD dates.
 * Never invents missing dates or hours.
 */
export function computeCycleProration(input: ProrationInput): ProrationResult {
  if (!isValidDateOnly(input.cycleStartDate) || !isValidDateOnly(input.cycleEndDate)) {
    throw new FinopsException(
      "INVALID_PRORATION_DATES",
      "Dates de cycle invalides pour la proratisation (format YYYY-MM-DD requis)."
    );
  }
  if (input.cycleStartDate > input.cycleEndDate) {
    throw new FinopsException(
      "INVALID_PRORATION_DATES",
      `Date de début (${input.cycleStartDate}) postérieure à la date de fin (${input.cycleEndDate}).`
    );
  }

  const workingSet = new Set(input.workingWeekdays && input.workingWeekdays.length > 0 ? input.workingWeekdays : [1, 2, 3, 4, 5]);
  const unpaidSet = new Set((input.unpaidDates || []).filter(isValidDateOnly));
  const paidExcusedSet = new Set((input.paidExcusedDates || []).filter(isValidDateOnly));

  const cycleDates = enumerateDatesInclusive(input.cycleStartDate, input.cycleEndDate);
  const scheduledDates = cycleDates.filter((d) => workingSet.has(dayOfWeekUtc(d)));
  const scheduledWorkingDays = scheduledDates.length;

  if (scheduledWorkingDays === 0) {
    return {
      scheduledWorkingDays: 0,
      activeWorkingDays: 0,
      unpaidExcludedDays: 0,
      prorationRatio: 0,
    };
  }

  const effStart =
    input.activeStartDate && isValidDateOnly(input.activeStartDate) && input.activeStartDate > input.cycleStartDate
      ? input.activeStartDate
      : input.cycleStartDate;
  const effEnd =
    input.activeEndDate && isValidDateOnly(input.activeEndDate) && input.activeEndDate < input.cycleEndDate
      ? input.activeEndDate
      : input.cycleEndDate;

  if (effStart > effEnd) {
    return {
      scheduledWorkingDays,
      activeWorkingDays: 0,
      unpaidExcludedDays: 0,
      prorationRatio: 0,
    };
  }

  let activeWorkingDays = 0;
  let unpaidExcludedDays = 0;
  for (const d of scheduledDates) {
    if (d < effStart || d > effEnd) continue;
    if (unpaidSet.has(d) && !paidExcusedSet.has(d)) {
      unpaidExcludedDays++;
      continue;
    }
    activeWorkingDays++;
  }

  const prorationRatio = Math.max(0, Math.min(1, activeWorkingDays / scheduledWorkingDays));
  return {
    scheduledWorkingDays,
    activeWorkingDays,
    unpaidExcludedDays,
    prorationRatio,
  };
}

/**
 * LOT 02B1-B: Single Source of Truth contract resolver for a payroll cycle.
 * - Enforces [effectiveFrom, effectiveTo) (inclusive start, exclusive end)
 * - Detects overlapping active contracts (AMBIGUOUS_ACTIVE_CONTRACTS)
 * - Enforces integer baseSalaryCents > 0 for FIXED/HYBRID
 * - Enforces contract currency === cycle currency (CURRENCY_MISMATCH)
 * - Never invents a 5% commission rate or 10,000 HTG base salary
 * - Fails closed when no active contract exists (unless explicit opt-in legacy adapter is enabled)
 */
export function resolveEmployeeContractForCycle(params: {
  employee: { id: string; business_id?: string; name?: string; status?: string; baseSalary?: number; salaryBaseHtg?: number; paymentModel?: string; currency?: string; hireDate?: string; terminationDate?: string };
  contracts: CanonicalEmployeeContract[];
  cycle: { id: string; business_id: string; startDate: string; endDate: string; currency?: string; frequency?: string };
  workingWeekdays?: number[];
  allowLegacyEmployeeFallback?: boolean;
}): ContractResolutionResult {
  const { employee, contracts, cycle } = params;
  const cycleCurrency = normalizeCurrency(cycle.currency || "HTG");
  if (!cycleCurrency) {
    throw new FinopsException("INVALID_CURRENCY", `Devise de cycle invalide: ${cycle.currency}`);
  }
  if (!isValidDateOnly(cycle.startDate) || !isValidDateOnly(cycle.endDate) || cycle.startDate > cycle.endDate) {
    throw new FinopsException("INVALID_PAYROLL_PERIOD", `Période de cycle invalide (${cycle.startDate} -> ${cycle.endDate}).`);
  }

  const warnings: string[] = [];
  const empContracts = (contracts || []).filter(
    (c) => c && c.employee_id === employee.id && (!c.business_id || c.business_id === cycle.business_id)
  );

  // Filter contracts overlapping [cycle.startDate, cycle.endDate] with [effectiveFrom, effectiveTo)
  // Note: effectiveTo is EXCLUSIVE, so a contract overlaps if effectiveFrom <= cycle.endDate AND (!effectiveTo || effectiveTo > cycle.startDate)
  const overlapping = empContracts.filter((c) => {
    const status = normalizeContractStatus(c.status);
    if (status === "EXPIRED" || status === "SUSPENDED") return false;
    if (!isValidDateOnly(c.effectiveFrom)) return false;
    if (c.effectiveTo && !isValidDateOnly(c.effectiveTo)) return false;
    if (c.effectiveFrom > cycle.endDate) return false; // Future contract
    if (c.effectiveTo && c.effectiveTo <= cycle.startDate) return false; // Expired before cycle
    // Terminated contracts are only eligible if they were still active during part of the cycle (effectiveTo > cycle.startDate)
    if (status === "TERMINATED" && !c.effectiveTo) return false;
    return true;
  });

  if (overlapping.length === 0) {
    // Explicit opt-in legacy adapter ONLY (disabled by default — fail-closed!)
    if (params.allowLegacyEmployeeFallback === true) {
      const legacyBase = employee.salaryBaseHtg ?? employee.baseSalary;
      const regime = normalizePayRegime(employee.paymentModel);
      const empCurrency = normalizeCurrency(employee.currency || cycleCurrency);
      if (empCurrency !== cycleCurrency) {
        throw new FinopsException(
          "CURRENCY_MISMATCH",
          `Devise incompatible pour l'employé ${employee.id} (${empCurrency} vs cycle ${cycleCurrency}).`
        );
      }
      if (regime !== "COMMISSION" && (typeof legacyBase !== "number" || !Number.isFinite(legacyBase) || legacyBase <= 0)) {
        throw new FinopsException(
          "INVALID_CONTRACT_SALARY",
          `Salaire manquant ou invalide (${legacyBase}) pour l'employé ${employee.id} (${regime}).`
        );
      }
      const syntheticAdapterContract: CanonicalEmployeeContract = {
        id: `legacy_adapter_${employee.id}`,
        business_id: cycle.business_id,
        employee_id: employee.id,
        contractType: "LEGACY_PROJECTION",
        payRegime: regime,
        baseSalaryCents: regime === "COMMISSION" ? 0 : Math.round((legacyBase || 0) * 100),
        currency: cycleCurrency,
        paymentFrequency: "MONTHLY",
        commissionRate: 0,
        effectiveFrom: employee.hireDate && isValidDateOnly(employee.hireDate) ? employee.hireDate : cycle.startDate,
        effectiveTo: employee.terminationDate && isValidDateOnly(employee.terminationDate) ? addDaysToDateOnly(employee.terminationDate, 1) : null,
        status: "ACTIVE",
        version: 0,
      };
      warnings.push(`LEGACY_ADAPTER_USED: Employé ${employee.id} évalué via projection historique sans contrat formel.`);
      const proration = computeCycleProration({
        cycleStartDate: cycle.startDate,
        cycleEndDate: cycle.endDate,
        activeStartDate: syntheticAdapterContract.effectiveFrom,
        activeEndDate: syntheticAdapterContract.effectiveTo ? addDaysToDateOnly(syntheticAdapterContract.effectiveTo, -1) : cycle.endDate,
        workingWeekdays: params.workingWeekdays,
      });
      return {
        employeeId: employee.id,
        subPeriods: [{
          contract: syntheticAdapterContract,
          startDate: cycle.startDate,
          endDate: cycle.endDate,
          activeWorkingDays: proration.activeWorkingDays,
        }],
        primaryContract: syntheticAdapterContract,
        warnings,
        usedLegacyAdapter: true,
      };
    }

    throw new FinopsException(
      "MISSING_ACTIVE_CONTRACT",
      `Aucun contrat actif applicable à l'employé ${employee.id} pour la période ${cycle.startDate}..${cycle.endDate}.`
    );
  }

  // Sort by effectiveFrom ascending and detect any overlapping active contracts on the same day
  const sorted = [...overlapping].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  for (let i = 0; i < sorted.length - 1; i++) {
    const curr = sorted[i];
    const next = sorted[i + 1];
    // curr covers [curr.effectiveFrom, curr.effectiveTo), next starts at next.effectiveFrom
    if (!curr.effectiveTo || curr.effectiveTo > next.effectiveFrom) {
      throw new FinopsException(
        "AMBIGUOUS_ACTIVE_CONTRACTS",
        `Plusieurs contrats actifs se chevauchent pour l'employé ${employee.id} (${curr.id} et ${next.id}).`
      );
    }
  }

  const subPeriods: ContractSubPeriod[] = [];
  for (const contract of sorted) {
    const cCurrency = normalizeCurrency(contract.currency);
    if (!cCurrency || cCurrency !== cycleCurrency) {
      throw new FinopsException(
        "CURRENCY_MISMATCH",
        `Devise du contrat ${contract.id} (${contract.currency || "NON_DEFINIE"}) incompatible avec la devise du cycle (${cycleCurrency}).`
      );
    }
    const regime = normalizePayRegime(contract.payRegime);
    if (!Number.isInteger(contract.baseSalaryCents) || contract.baseSalaryCents < 0) {
      throw new FinopsException(
        "INVALID_CONTRACT_SALARY",
        `Le salaire contractuel (baseSalaryCents) du contrat ${contract.id} doit être un entier positif ou nul en unités mineures.`
      );
    }
    if ((regime === "FIXED" || regime === "HYBRID") && contract.baseSalaryCents <= 0) {
      throw new FinopsException(
        "INVALID_CONTRACT_SALARY",
        `Le contrat ${contract.id} (${regime}) exige un salaire de base strictement positif.`
      );
    }
    if (regime === "COMMISSION" && (contract.commissionRate === undefined || contract.commissionRate === null || !Number.isFinite(contract.commissionRate) || contract.commissionRate <= 0)) {
      warnings.push(`NO_CONTRACT_COMMISSION_RATE: Contrat ${contract.id} sans taux de commission valide — taux appliqué = 0%.`);
    }

    const subStart = contract.effectiveFrom > cycle.startDate ? contract.effectiveFrom : cycle.startDate;
    const contractInclusiveEnd = contract.effectiveTo ? addDaysToDateOnly(contract.effectiveTo, -1) : cycle.endDate;
    const subEnd = contractInclusiveEnd < cycle.endDate ? contractInclusiveEnd : cycle.endDate;

    const proration = computeCycleProration({
      cycleStartDate: cycle.startDate,
      cycleEndDate: cycle.endDate,
      activeStartDate: subStart,
      activeEndDate: subEnd,
      workingWeekdays: params.workingWeekdays,
    });

    subPeriods.push({
      contract: { ...contract, payRegime: regime, currency: cCurrency },
      startDate: subStart,
      endDate: subEnd,
      activeWorkingDays: proration.activeWorkingDays,
    });
  }

  return {
    employeeId: employee.id,
    subPeriods,
    primaryContract: subPeriods[subPeriods.length - 1].contract,
    warnings,
    usedLegacyAdapter: false,
  };
}

/**
 * LOT 02B1-C: Unified Survival Floor engine (single source of truth across all payroll services).
 *
 * Working specification:
 * - Monthly floor = 15,000 HTG (1,500,000 cents), Biweekly (quinzaine) = 7,500 HTG (750,000 cents)
 * - Currency: HTG ONLY (never applied to USD)
 * - Eligible regime: FIXED only by default (configurable via policy)
 * - Prorated by working days: floorApplicable = min(periodFloorCents, round(periodFloorCents * prorationRatio))
 * - Applied AFTER statutory deductions and BEFORE advances & voluntary deductions
 * - NEVER applied when gross < floorApplicable or without a valid contract
 */
export function resolveDefaultPeriodFloorCents(
  frequency: string = "BIWEEKLY",
  monthlyFloorHtg: number = SURVIVAL_FLOOR_HTG
): number {
  const safeMonthly = Number.isFinite(monthlyFloorHtg) && monthlyFloorHtg > 0 ? monthlyFloorHtg : SURVIVAL_FLOOR_HTG;
  const freq = String(frequency || "BIWEEKLY").trim().toUpperCase();
  const divisor = freq === "MONTHLY" ? 1 : freq === "WEEKLY" ? 4 : 2;
  return Math.round((safeMonthly / divisor) * 100);
}

export function calculateUnifiedSurvivalFloor(
  input: UnifiedSurvivalFloorInput
): UnifiedSurvivalFloorResult {
  const grossCents = Math.max(0, Math.round(input.grossCents || 0));
  const netAfterStatutoryCents = Math.max(0, Math.round(input.netAfterStatutoryCents || 0));
  const advancesCents = Math.max(0, Math.round(input.advancesCents || 0));
  const voluntaryCents = Math.max(0, Math.round(input.voluntaryDeductionsCents || 0));
  const currency = String(input.currency || "").trim().toUpperCase();
  const regime = normalizePayRegime(input.payRegime);
  const eligibleRegimes = (input.eligibleRegimes && input.eligibleRegimes.length > 0 ? input.eligibleRegimes : ["FIXED"]).map((r) =>
    r.trim().toUpperCase()
  );
  const ratio =
    typeof input.prorationRatio === "number" && Number.isFinite(input.prorationRatio)
      ? Math.max(0, Math.min(1, input.prorationRatio))
      : 1;
  const periodFloorCents = Math.max(0, Math.round(input.periodFloorCents || 0));

  const finalize = (applied: boolean, eligible: boolean, floorApplicableCents: number, floorSubsidyCents: number, reason: string): UnifiedSurvivalFloorResult => {
    const rawNet = netAfterStatutoryCents + floorSubsidyCents - advancesCents - voluntaryCents;
    const netPayableCents = Math.max(0, rawNet);
    const unrecoveredDeductionBalanceCents = rawNet < 0 ? Math.abs(rawNet) : 0;
    return {
      eligible,
      applied,
      floorApplicableCents,
      floorSubsidyCents,
      netPayableCents,
      unrecoveredDeductionBalanceCents,
      reason,
    };
  };

  if (!input.policyEnabled || periodFloorCents <= 0) {
    return finalize(false, false, 0, 0, "POLICY_DISABLED");
  }
  if (!input.hasValidContract) {
    return finalize(false, false, 0, 0, "NO_VALID_CONTRACT");
  }
  if (currency !== "HTG") {
    return finalize(false, false, 0, 0, "CURRENCY_NOT_HTG");
  }
  if (!eligibleRegimes.includes(regime)) {
    return finalize(false, false, 0, 0, `REGIME_${regime}_NOT_ELIGIBLE`);
  }

  const proratedFloorCents = Math.round(periodFloorCents * ratio);
  const floorApplicableCents = Math.min(periodFloorCents, proratedFloorCents);

  if (floorApplicableCents <= 0 || grossCents < floorApplicableCents) {
    return finalize(false, true, floorApplicableCents, 0, "GROSS_BELOW_FLOOR");
  }

  if (netAfterStatutoryCents >= floorApplicableCents) {
    return finalize(false, true, floorApplicableCents, 0, "NET_ALREADY_MEETS_FLOOR");
  }

  const floorSubsidyCents = Math.max(0, floorApplicableCents - netAfterStatutoryCents);
  return finalize(true, true, floorApplicableCents, floorSubsidyCents, "SURVIVAL_FLOOR_APPLIED");
}

/**
 * LOT 02B1-C: Server-side seal integrity check preventing client tampering of net_salary_cents or floorSubsidyCents.
 * Verifies exact integer-cent balance:
 *   gross + authorizedFloorSubsidy === net + ona + ofatma + otherTaxes + advances + manualDeductions
 */
export function verifyRecordSealIntegrity(record: PayrollRecord, cycle: PayrollCycle): void {
  const cycleCurrency = String((cycle as any).currency || "HTG").trim().toUpperCase();
  const grossC = record.gross_salary_cents ?? Math.round((record.grossSalary || 0) * 100);
  const netC = record.net_salary_cents ?? Math.round((record.netPaid || 0) * 100);
  const onaC = record.cnss_employee_cents ?? Math.round((record.cnssDeduction || 0) * 100);
  const ofatmaC = record.cns_employee_cents ?? Math.round((record.cnsDeduction || 0) * 100);
  const addEmpC = Array.isArray((record as any).additionalContributions)
    ? Math.round(
        (record as any).additionalContributions.reduce(
          (sum: number, c: any) => sum + Number(c?.employeeAmount || 0),
          0
        ) * 100
      )
    : 0;
  const explicitTaxEmpC =
    (record as any).other_tax_employee_cents ??
    (record as any).tax_employee_cents ??
    Math.round(((record as any).taxDeduction || 0) * 100);
  const otherTaxC = explicitTaxEmpC > 0 ? explicitTaxEmpC : addEmpC;
  const advC = record.debts_deduction_cents ?? Math.round((record.advancesTreated || 0) * 100);
  const manualDedC =
    (record as any).manual_deductions_cents ??
    Math.round(((record as any).manualDeductions || 0) * 100);
  const declaredFloorSubsidyC = Number((record as any).survival_floor_subsidy_cents ?? 0);

  if (!Number.isInteger(declaredFloorSubsidyC) || declaredFloorSubsidyC < 0) {
    throw new FinopsException(
      "SURVIVAL_FLOOR_INTEGRITY_VIOLATION",
      `Montant de subvention Survival Floor invalide (${declaredFloorSubsidyC}) sur le bulletin ${record.id}.`
    );
  }

  if (declaredFloorSubsidyC > 0) {
    if (cycleCurrency !== "HTG") {
      throw new FinopsException(
        "SURVIVAL_FLOOR_CURRENCY_VIOLATION",
        `Subvention Survival Floor interdite sur un cycle en devise ${cycleCurrency} (bulletin ${record.id}).`
      );
    }
    if (!(record as any).protectionRuleEnforced) {
      throw new FinopsException(
        "SURVIVAL_FLOOR_INTEGRITY_VIOLATION",
        `Subvention Survival Floor déclarée (${declaredFloorSubsidyC} cts) sans flag protectionRuleEnforced sur le bulletin ${record.id}.`
      );
    }
    const maxStatutorySubsidyC = onaC + ofatmaC + otherTaxC;
    if (declaredFloorSubsidyC > maxStatutorySubsidyC) {
      throw new FinopsException(
        "SURVIVAL_FLOOR_INTEGRITY_VIOLATION",
        `Subvention Survival Floor (${declaredFloorSubsidyC} cts) supérieure aux retenues légales (${maxStatutorySubsidyC} cts) sur le bulletin ${record.id}.`
      );
    }
  }

  const totalDeductionsC = onaC + ofatmaC + otherTaxC + advC + manualDedC;
  const expectedNetC = Math.max(0, grossC - totalDeductionsC + declaredFloorSubsidyC);

  // Strict exact-cent verification: reject any client inflation of net_salary_cents (tolerance 0 cents!)
  if (netC > expectedNetC) {
    throw new FinopsException(
      "SURVIVAL_FLOOR_INTEGRITY_VIOLATION",
      `Divergence détectée au scellement sur le bulletin ${record.id} : net déclaré (${netC} cts) supérieur au net autorisé (${expectedNetC} cts).`
    );
  }
}

export function getIriGovernanceStatus() {
  return {
    ...IRI_IMPLEMENTATION_BLOCKED_BY_POLICY_DATA,
    taxComplete: false,
  };
}
