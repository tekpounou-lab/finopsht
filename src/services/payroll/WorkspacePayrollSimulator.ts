import {
  Employee,
  EmployeeContract,
  LedgerTransaction,
  PayrollBonus,
  PayrollCycle,
  PayrollDeduction,
  PayrollRecord,
  SalaryAdvance,
} from "../../types";
import {
  ExpenseClaim,
  PayrollSimulationCurrencyBreakdown,
  PayrollSimulationState,
} from "../../types/workspace";
import { CommissionEngine } from "../CommissionEngine";
import { TaxPolicyEngine } from "./TaxPolicyEngine";
import { resolveTaxRatesForDate } from "../../components/payroll/services/PayrollCalculationEngine";
import { getHaitiLocalDate } from "../../domains/workspace/workspaceSettingsPolicy";
import { toDateOnly } from "../../utils/dateNormalization";

export interface WorkspacePayrollSimulationInput {
  employee: Employee;
  contract?: EmployeeContract;
  transactions: LedgerTransaction[];
  expenseClaims?: ExpenseClaim[];
  payrollRecords?: PayrollRecord[];
  payrollCycles?: PayrollCycle[];
  salaryAdvances?: SalaryAdvance[];
  payrollBonuses?: PayrollBonus[];
  payrollDeductions?: PayrollDeduction[];
  businessSettings?: any;
  taxConfig?: any;
  payrollTaxHistory?: any[];
  selectedCycleId?: string | null;
  referenceDate?: string; // YYYY-MM-DD (defaults to Haiti today)
}

export interface WorkspacePayrollSimulationOutput {
  currencies: Array<"HTG" | "USD">;
  primaryCurrency: "HTG" | "USD";
  byCurrency: Partial<Record<"HTG" | "USD", PayrollSimulationCurrencyBreakdown>>;
  periodStart: string;
  periodEnd: string;
  periodLabel: string;
  cycleId?: string;
  state: PayrollSimulationState;
}

const EXCLUDED_TX_STATUSES = new Set([
  "REVERSED",
  "CANCELLED",
  "CANCELED",
  "VOID",
  "PENDING",
  "REJECTED",
  "DRAFT",
]);

const CLOSED_PAYROLL_STATUSES = new Set([
  "SEALED",
  "LOCKED",
  "PAID",
  "VALIDATED",
  "APPROVED",
  "POSTED",
  "CLOSED",
]);

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function getTxAmount(tx: any): number {
  if (typeof tx?.amount === "number" && Number.isFinite(tx.amount)) {
    return Math.abs(tx.amount);
  }
  if (typeof tx?.amount_cents === "number" && Number.isFinite(tx.amount_cents)) {
    return Math.abs(tx.amount_cents) / 100;
  }
  return 0;
}

function getTxDate(tx: any): string {
  return (
    toDateOnly(tx?.date || tx?.accountingDate || tx?.transactionDate || tx?.createdAt) || ""
  );
}

function matchesEmployee(record: any, employee: Employee): boolean {
  if (!record || !employee) return false;
  const ids = new Set(
    [employee.id, (employee as any).employee_id, employee.firebase_uid, (employee as any).uid]
      .filter(Boolean)
      .map((v) => String(v).trim())
  );
  const candidates = [
    record.employeeId,
    record.employee_id,
    record.createdBy,
    record.created_by,
    record.employeeUid,
    record.signerId,
    record.metadata?.employeeId,
    record.metadata?.employee_id,
  ]
    .filter(Boolean)
    .map((v) => String(v).trim());

  if (candidates.some((c) => ids.has(c))) {
    return true;
  }

  const empEmail = employee.email?.toLowerCase().trim();
  if (empEmail) {
    const recEmails = [
      record.employeeEmail,
      record.employee_email,
      record.createdBy,
      record.metadata?.employeeEmail,
    ]
      .filter((v) => typeof v === "string" && v.includes("@"))
      .map((v) => String(v).toLowerCase().trim());
    if (recEmails.includes(empEmail)) {
      return true;
    }
  }
  return false;
}

function resolveCurrentPeriodBounds(
  frequency: "WEEKLY" | "BIWEEKLY" | "MONTHLY",
  refDate: string
): { start: string; end: string; label: string } {
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(refDate) ? refDate : getHaitiLocalDate();
  const [yStr, mStr, dStr] = safeDate.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  if (frequency === "MONTHLY") {
    return {
      start: `${yStr}-${mStr}-01`,
      end: `${yStr}-${mStr}-${String(lastDayOfMonth).padStart(2, "0")}`,
      label: `Mois ${mStr}/${yStr}`,
    };
  }

  if (frequency === "WEEKLY") {
    const dt = new Date(Date.UTC(year, month - 1, day));
    const dow = dt.getUTCDay(); // 0=Sun..6=Sat
    const diffToMonday = dow === 0 ? -6 : 1 - dow;
    const monday = new Date(dt.getTime() + diffToMonday * 86400000);
    const sunday = new Date(monday.getTime() + 6 * 86400000);
    const fmt = (x: Date) => x.toISOString().slice(0, 10);
    return {
      start: fmt(monday),
      end: fmt(sunday),
      label: `Semaine du ${fmt(monday)} au ${fmt(sunday)}`,
    };
  }

  // BIWEEKLY (Quinzaine standard Haïti: 1-15 / 16-fin du mois)
  if (day <= 15) {
    return {
      start: `${yStr}-${mStr}-01`,
      end: `${yStr}-${mStr}-15`,
      label: `1ère Quinzaine (${mStr}/${yStr})`,
    };
  }
  return {
    start: `${yStr}-${mStr}-16`,
    end: `${yStr}-${mStr}-${String(lastDayOfMonth).padStart(2, "0")}`,
    label: `2ème Quinzaine (${mStr}/${yStr})`,
  };
}

function resolvePayRegime(
  employee: Employee,
  contract?: EmployeeContract
): "FIXED" | "COMMISSION" | "HYBRID" {
  const empUpdated = employee.updatedAt ? new Date(employee.updatedAt).getTime() : 0;
  const conUpdated = (contract as any)?.updatedAt
    ? new Date((contract as any).updatedAt).getTime()
    : (contract as any)?.generatedAt
    ? new Date((contract as any).generatedAt).getTime()
    : 0;

  const conActive =
    contract && !["terminated", "expired", "cancelled", "archived"].includes(String(contract.status || "").toLowerCase());

  const raw =
    conActive && conUpdated >= empUpdated && contract?.payRegime
      ? contract.payRegime
      : employee.payRegime || employee.paymentModel || contract?.payRegime || "FIXED";

  const upper = String(raw).trim().toUpperCase();
  if (upper === "COMMISSION" || upper === "COMMISSIONS") return "COMMISSION";
  if (upper === "HYBRID" || upper === "HYBRIDE" || upper === "MIXTE") return "HYBRID";
  return "FIXED";
}

function resolveMonthlyBaseSalary(employee: Employee, contract?: EmployeeContract): number {
  const empUpdated = employee.updatedAt ? new Date(employee.updatedAt).getTime() : 0;
  const conUpdated = (contract as any)?.updatedAt
    ? new Date((contract as any).updatedAt).getTime()
    : (contract as any)?.generatedAt
    ? new Date((contract as any).generatedAt).getTime()
    : 0;
  const conActive =
    contract && !["terminated", "expired", "cancelled", "archived"].includes(String(contract.status || "").toLowerCase());

  if (conActive && conUpdated >= empUpdated && typeof contract?.salaryBaseHtg === "number") {
    return Math.max(0, contract.salaryBaseHtg);
  }
  if (typeof employee.baseSalary === "number" && Number.isFinite(employee.baseSalary)) {
    return Math.max(0, employee.baseSalary);
  }
  if (conActive && typeof contract?.salaryBaseHtg === "number") {
    return Math.max(0, contract.salaryBaseHtg);
  }
  return 0;
}

export class WorkspacePayrollSimulator {
  public static simulate(
    input: WorkspacePayrollSimulationInput
  ): WorkspacePayrollSimulationOutput {
    const {
      employee,
      contract,
      transactions = [],
      expenseClaims = [],
      payrollRecords = [],
      payrollCycles = [],
      salaryAdvances = [],
      payrollBonuses = [],
      payrollDeductions = [],
      businessSettings = {},
      taxConfig,
      payrollTaxHistory = [],
      selectedCycleId,
    } = input;

    const refDate = input.referenceDate || getHaitiLocalDate();
    const policySource = {
      ...(businessSettings || {}),
      ...(businessSettings?.payroll ? { payroll: businessSettings.payroll } : {}),
      ...(businessSettings?.payroll_policies
        ? { payroll_policies: businessSettings.payroll_policies }
        : {}),
      ...(businessSettings?.tax_config ? { tax_config: businessSettings.tax_config } : {}),
      ...(taxConfig || {}),
      ...(Array.isArray(payrollTaxHistory) && payrollTaxHistory.length > 0 && !(taxConfig as any)?.history?.length
        ? { history: payrollTaxHistory }
        : {}),
    };

    const rawFrequency = String(
      businessSettings?.payroll_policies?.frequency ||
        businessSettings?.payroll?.frequency ||
        (contract as any)?.paymentFrequency ||
        "BIWEEKLY"
    )
      .trim()
      .toUpperCase();
    const frequency: "WEEKLY" | "BIWEEKLY" | "MONTHLY" =
      rawFrequency === "WEEKLY"
        ? "WEEKLY"
        : rawFrequency === "MONTHLY"
        ? "MONTHLY"
        : "BIWEEKLY";

    // Resolve target PayrollCycle (explicit selection -> active open cycle matching refDate -> default calendar bounds)
    let matchedCycle: PayrollCycle | undefined;
    if (selectedCycleId) {
      matchedCycle = payrollCycles.find((c) => c.id === selectedCycleId);
    }
    if (!matchedCycle && payrollCycles.length > 0) {
      matchedCycle =
        payrollCycles.find((c) => {
          const s = toDateOnly(c.startDate || c.start_date);
          const e = toDateOnly(c.endDate || c.end_date);
          return Boolean(s && e && refDate >= s && refDate <= e);
        }) ||
        payrollCycles.find(
          (c) => !CLOSED_PAYROLL_STATUSES.has(String(c.status || "").toUpperCase())
        ) ||
        payrollCycles[0];
    }

    const defaultBounds = resolveCurrentPeriodBounds(frequency, refDate);
    const periodStart =
      toDateOnly(matchedCycle?.startDate || matchedCycle?.start_date) || defaultBounds.start;
    const periodEnd =
      toDateOnly(matchedCycle?.endDate || matchedCycle?.end_date) || defaultBounds.end;
    const cycleId = matchedCycle?.id;
    const periodLabel =
      (matchedCycle as any)?.name ||
      (matchedCycle as any)?.label ||
      (matchedCycle?.id ? `${matchedCycle.id} (${periodStart} → ${periodEnd})` : defaultBounds.label);

    const effectiveFrequency: "WEEKLY" | "BIWEEKLY" | "MONTHLY" =
      ((matchedCycle as any)?.frequency || frequency).toUpperCase() === "WEEKLY"
        ? "WEEKLY"
        : ((matchedCycle as any)?.frequency || frequency).toUpperCase() === "MONTHLY"
        ? "MONTHLY"
        : "BIWEEKLY";

    // Find matching PayrollRecord for this cycle/period
    const empPayrollRecords = payrollRecords.filter((p) => matchesEmployee(p, employee));
    const matchedRecord = empPayrollRecords.find((p) => {
      if (cycleId && (p.cycleId === cycleId || (p as any).payroll_cycle_id === cycleId)) {
        return true;
      }
      const pStart = toDateOnly((p as any).period_start || (p as any).periodStart);
      const pEnd = toDateOnly((p as any).period_end || (p as any).periodEnd);
      if (pStart && pEnd && periodStart === pStart && periodEnd === pEnd) {
        return true;
      }
      return false;
    });

    const recordStatusUpper = String(matchedRecord?.status || "").toUpperCase();
    const cycleStatusUpper = String(matchedCycle?.status || "").toUpperCase();

    let overallState: PayrollSimulationState = "ESTIMATION_EN_COURS";
    if (
      (matchedRecord && CLOSED_PAYROLL_STATUSES.has(recordStatusUpper)) ||
      CLOSED_PAYROLL_STATUSES.has(cycleStatusUpper)
    ) {
      overallState = "PAIE_CLOTUREE";
    } else if (matchedRecord && (recordStatusUpper === "CALCULATED" || recordStatusUpper === "DRAFT")) {
      overallState = "CALCULE_MOTEUR_PAIE";
    }

    const primaryCurrency: "HTG" | "USD" =
      String(
        (contract as any)?.currency ||
          (employee as any)?.currency ||
          businessSettings?.payroll_policies?.currency ||
          "HTG"
      ).toUpperCase() === "USD"
        ? "USD"
        : "HTG";

    const payRegime = resolvePayRegime(employee, contract);
    const monthlyBase = resolveMonthlyBaseSalary(employee, contract);

    // Filter employee transactions within period
    const empTxs = transactions.filter((t) => matchesEmployee(t, employee));
    const empClaims = expenseClaims.filter((c) => matchesEmployee(c, employee));

    const detectedCurrencies = new Set<"HTG" | "USD">([primaryCurrency]);
    for (const tx of empTxs) {
      const txDate = getTxDate(tx);
      if (txDate && (txDate < periodStart || txDate > periodEnd)) continue;
      const cur = String(tx.currency || "HTG").toUpperCase();
      if (cur === "USD" || cur === "HTG") detectedCurrencies.add(cur);
    }
    for (const cl of empClaims) {
      const clDate = toDateOnly(cl.expenseDate || cl.createdAt);
      if (clDate && (clDate < periodStart || clDate > periodEnd)) continue;
      const cur = String(cl.currency || "HTG").toUpperCase();
      if (cur === "USD" || cur === "HTG") detectedCurrencies.add(cur);
    }

    const currencies = Array.from(detectedCurrencies).sort((a, b) =>
      a === primaryCurrency ? -1 : b === primaryCurrency ? 1 : a.localeCompare(b)
    );

    const byCurrency: Partial<Record<"HTG" | "USD", PayrollSimulationCurrencyBreakdown>> = {};

    for (const cur of currencies) {
      const isPrimaryCur = cur === primaryCurrency;

      // If closed/immutable PayrollRecord exists for this currency, honor sealed values strictly
      const recCurrency = String((matchedRecord as any)?.currency || primaryCurrency).toUpperCase();
      if (overallState === "PAIE_CLOTUREE" && matchedRecord && recCurrency === cur) {
        const sealedBase = Number(
          matchedRecord.baseSalary ??
            ((matchedRecord as any).base_salary_cents
              ? (matchedRecord as any).base_salary_cents / 100
              : 0)
        );
        const sealedSales = Number(
          (matchedRecord as any).salesHtg ??
            ((matchedRecord as any).sales_cents ? (matchedRecord as any).sales_cents / 100 : 0)
        );
        const sealedComm = Number(
          matchedRecord.commissions ??
            ((matchedRecord as any).commission_cents
              ? (matchedRecord as any).commission_cents / 100
              : 0)
        );
        const sealedBonuses = Number(
          (matchedRecord as any).bonuses ??
            ((matchedRecord as any).bonuses_cents ? (matchedRecord as any).bonuses_cents / 100 : 0)
        );
        const sealedOvertime = Number(
          (matchedRecord as any).overtimePayout ??
            ((matchedRecord as any).overtime_cents
              ? (matchedRecord as any).overtime_cents / 100
              : 0)
        );
        const sealedPenalties = Number(
          (matchedRecord as any).penalties ??
            ((matchedRecord as any).penalties_cents
              ? (matchedRecord as any).penalties_cents / 100
              : 0)
        );
        const sealedGross = Number(
          (matchedRecord as any).grossSalary ??
            ((matchedRecord as any).gross_salary_cents
              ? (matchedRecord as any).gross_salary_cents / 100
              : sealedBase + sealedComm + sealedBonuses + sealedOvertime - sealedPenalties)
        );
        const sealedOnaEmp = Number(
          (matchedRecord as any).cnss_employee_cents
            ? (matchedRecord as any).cnss_employee_cents / 100
            : (matchedRecord as any).onaEmployee ?? 0
        );
        const sealedOfatmaEmp = Number(
          (matchedRecord as any).cns_employee_cents
            ? (matchedRecord as any).cns_employee_cents / 100
            : (matchedRecord as any).ofatmaEmployee ?? 0
        );
        const sealedOnaEmpr = Number(
          (matchedRecord as any).cnss_employer_cents
            ? (matchedRecord as any).cnss_employer_cents / 100
            : (matchedRecord as any).onaEmployer ?? 0
        );
        const sealedOfatmaEmpr = Number(
          (matchedRecord as any).cns_employer_cents
            ? (matchedRecord as any).cns_employer_cents / 100
            : (matchedRecord as any).ofatmaEmployer ?? 0
        );
        const sealedAdvances = Number(
          (matchedRecord as any).advancesDeducted ??
            (matchedRecord as any).advances ??
            ((matchedRecord as any).advances_cents
              ? (matchedRecord as any).advances_cents / 100
              : 0)
        );
        const sealedManualDed = Number(
          (matchedRecord as any).manualDeductions ??
            ((matchedRecord as any).deductions_cents
              ? (matchedRecord as any).deductions_cents / 100
              : 0)
        );
        const sealedNet = Number(
          (matchedRecord as any).netPaid ??
            (matchedRecord as any).netPay ??
            ((matchedRecord as any).net_salary_cents
              ? (matchedRecord as any).net_salary_cents / 100
              : Math.max(0, sealedGross - sealedOnaEmp - sealedOfatmaEmp - sealedAdvances - sealedManualDed))
        );

        const curClaims = empClaims.filter((c) => {
          const cDate = toDateOnly(c.expenseDate || c.createdAt);
          if (cDate && (cDate < periodStart || cDate > periodEnd)) return false;
          return String(c.currency || "HTG").toUpperCase() === cur;
        });
        const approvedExp = round2(
          curClaims
            .filter((c) => c.status === "APPROVED")
            .reduce((s, c) => s + (Number(c.amount) || 0), 0)
        );
        const postedExp = round2(
          curClaims
            .filter((c) => c.status === "POSTED")
            .reduce((s, c) => s + (Number(c.amount) || 0), 0)
        );

        byCurrency[cur] = {
          currency: cur,
          payRegime,
          frequency: effectiveFrequency,
          state: "PAIE_CLOTUREE",
          periodStart,
          periodEnd,
          periodLabel,
          cycleId,
          baseSalary: round2(sealedBase),
          attributedSalesTotal: round2(sealedSales),
          commissionEligibleSalesTotal: round2(sealedSales),
          excludedSalesCount: 0,
          commissionsEarned: round2(sealedComm),
          effectiveCommissionRateDisplay:
            (matchedRecord as any).rate ||
            CommissionEngine.formatCommissionRateDisplay(
              CommissionEngine.resolveCommissionRate(employee, contract, periodEnd)
            ),
          bonusesAndPrimes: round2(sealedBonuses),
          overtimePay: round2(sealedOvertime),
          penalties: round2(sealedPenalties),
          grossPay: round2(sealedGross),
          approvedExpensesReimbursement: approvedExp,
          postedExpensesReimbursement: postedExp,
          pendingExpensesCount: curClaims.filter((c) => c.status === "PENDING").length,
          advancesDeducted: round2(sealedAdvances),
          manualDeductions: round2(sealedManualDed),
          statutoryDeductions: {
            taxesEnabled:
              (matchedRecord as any).enableTaxes !== undefined
                ? Boolean((matchedRecord as any).enableTaxes)
                : sealedOnaEmp + sealedOfatmaEmp + sealedOnaEmpr + sealedOfatmaEmpr > 0,
            onaEnabled:
              (matchedRecord as any).onaEnabled !== undefined
                ? Boolean((matchedRecord as any).onaEnabled)
                : sealedOnaEmp + sealedOnaEmpr > 0,
            ofatmaEnabled:
              (matchedRecord as any).ofatmaEnabled !== undefined
                ? Boolean((matchedRecord as any).ofatmaEnabled)
                : sealedOfatmaEmp + sealedOfatmaEmpr > 0,
            onaEmployeeRate:
              (matchedRecord as any).onaEmployeeRate ??
              (matchedRecord as any).cnssRateEmployee ??
              resolveTaxRatesForDate(policySource, periodStart).cnssRateEmployee,
            onaEmployerRate:
              (matchedRecord as any).onaEmployerRate ??
              (matchedRecord as any).cnssRateEmployer ??
              resolveTaxRatesForDate(policySource, periodStart).cnssRateEmployer,
            ofatmaEmployeeRate:
              (matchedRecord as any).ofatmaEmployeeRate ??
              (matchedRecord as any).cnsRateEmployee ??
              resolveTaxRatesForDate(policySource, periodStart).cnsRateEmployee,
            ofatmaEmployerRate:
              (matchedRecord as any).ofatmaEmployerRate ??
              (matchedRecord as any).cnsRateEmployer ??
              resolveTaxRatesForDate(policySource, periodStart).cnsRateEmployer,
            onaEmployee: round2(sealedOnaEmp),
            ofatmaEmployee: round2(sealedOfatmaEmp),
            totalEmployeeDeductions: round2(sealedOnaEmp + sealedOfatmaEmp),
            onaEmployer: round2(sealedOnaEmpr),
            ofatmaEmployer: round2(sealedOfatmaEmpr),
            totalEmployerContributions: round2(sealedOnaEmpr + sealedOfatmaEmpr),
          },
          survivalFloorApplied: Boolean((matchedRecord as any).survivalFloorApplied),
          survivalFloorAmount: TaxPolicyEngine.getSurvivalFloorAmount(policySource),
          netPayEstimate: round2(sealedNet),
          totalWithApprovedExpenses: round2(sealedNet + approvedExp),
        };
        continue;
      }

      // Live / Engine-Calculated calculation for currency `cur`
      const periodTxs = empTxs.filter((tx) => {
        const txCur = String(tx.currency || "HTG").toUpperCase();
        if (txCur !== cur) return false;
        const txDate = getTxDate(tx);
        if (txDate && (txDate < periodStart || txDate > periodEnd)) return false;
        return true;
      });

      const allSalesTxs = periodTxs.filter((tx) => {
        const typeU = String(tx.type || "").toUpperCase();
        const catU = String(tx.category || "").toUpperCase();
        return (
          typeU === "INCOME" ||
          typeU === "SALES" ||
          typeU === "REVENUE" ||
          catU === "SALES" ||
          catU === "REVENUE" ||
          catU === "VENTES"
        );
      });

      let attributedSalesTotal = 0;
      let commissionEligibleSalesTotal = 0;
      let excludedSalesCount = 0;
      let commissionsEarned = 0;

      for (const tx of allSalesTxs) {
        const st = String(tx.status || "").toUpperCase();
        if (EXCLUDED_TX_STATUSES.has(st)) {
          excludedSalesCount += 1;
          continue;
        }
        const amt = getTxAmount(tx);
        attributedSalesTotal += amt;

        // Check if transaction is already claimed by ANOTHER frozen summary
        const claimedElsewhere =
          tx.commission_claimed === true &&
          (!cycleId ||
            (tx.commission_summary_id &&
              !String(tx.commission_summary_id).includes(`_${cycleId}_`)));

        const txDate = getTxDate(tx) || periodStart;
        const txRate =
          payRegime === "FIXED"
            ? 0
            : CommissionEngine.resolveCommissionRate(employee, contract, txDate);

        if (!claimedElsewhere && (payRegime === "COMMISSION" || payRegime === "HYBRID")) {
          commissionEligibleSalesTotal += amt;
          const explicitComm =
            (tx as any).commission_amount ??
            (tx as any).commission ??
            (tx as any).metadata?.commissionSnapshot?.commissionAmount;
          const txComm =
            explicitComm !== undefined && explicitComm !== null && Number.isFinite(Number(explicitComm))
              ? Number(explicitComm)
              : amt * txRate;
          commissionsEarned += txComm;
        }
      }

      attributedSalesTotal = round2(attributedSalesTotal);
      commissionEligibleSalesTotal = round2(commissionEligibleSalesTotal);
      commissionsEarned = round2(commissionsEarned);

      // Period Base Salary (only in primary employee salary currency and non-COMMISSION regimes)
      let baseSalary = 0;
      if (isPrimaryCur && payRegime !== "COMMISSION") {
        if (effectiveFrequency === "MONTHLY") baseSalary = round2(monthlyBase);
        else if (effectiveFrequency === "WEEKLY") baseSalary = round2(monthlyBase / 4);
        else baseSalary = round2(monthlyBase / 2);
      }

      // Bonuses in currency & period
      const bonusesAndPrimes = round2(
        payrollBonuses
          .filter((b) => {
            if (!matchesEmployee(b, employee)) return false;
            if (String(b.status || "").toUpperCase() === "REJECTED") return false;
            const bCur = String((b as any).currency || primaryCurrency).toUpperCase();
            if (bCur !== cur) return false;
            if (cycleId && (b as any).cycleId && (b as any).cycleId !== cycleId) return false;
            return true;
          })
          .reduce(
            (s, b) =>
              s +
              (b.amountCents
                ? b.amountCents / 100
                : b.bonus_amount_cents
                ? b.bonus_amount_cents / 100
                : Number((b as any).amount || 0)),
            0
          )
      );

      // Expense claims (kept strictly separated from taxable gross pay)
      const curClaims = empClaims.filter((c) => {
        const cDate = toDateOnly(c.expenseDate || c.createdAt);
        if (cDate && (cDate < periodStart || cDate > periodEnd)) return false;
        return String(c.currency || "HTG").toUpperCase() === cur;
      });
      const approvedExpensesFromClaims = curClaims
        .filter((c) => c.status === "APPROVED")
        .reduce((s, c) => s + (Number(c.amount) || 0), 0);
      const postedExpensesFromClaims = curClaims
        .filter((c) => c.status === "POSTED")
        .reduce((s, c) => s + (Number(c.amount) || 0), 0);

      // Also include direct posted EXPENSE ledger transactions not linked to a claim
      const linkedLedgerIds = new Set(
        curClaims.map((c) => c.ledgerTransactionId).filter(Boolean)
      );
      const legacyPostedExpenses = periodTxs
        .filter((tx) => {
          if (linkedLedgerIds.has(tx.id)) return false;
          const typeU = String(tx.type || "").toUpperCase();
          const st = String(tx.status || "").toUpperCase();
          return typeU === "EXPENSE" && !EXCLUDED_TX_STATUSES.has(st);
        })
        .reduce((s, tx) => s + getTxAmount(tx), 0);

      const approvedExpensesReimbursement = round2(approvedExpensesFromClaims);
      const postedExpensesReimbursement = round2(
        postedExpensesFromClaims + legacyPostedExpenses
      );
      const pendingExpensesCount = curClaims.filter((c) => c.status === "PENDING").length;

      // Advances & Deductions (matching PayrollService logic without double counting)
      let advancesDeducted = 0;
      if (isPrimaryCur) {
        const empAdvList = salaryAdvances.filter(
          (adv) =>
            matchesEmployee(adv, employee) &&
            (!((adv as any).currency) ||
              String((adv as any).currency).toUpperCase() === cur) &&
            ["APPROVED", "ACTIVE", "PENDING", ""].includes(
              String(adv.status || "").toUpperCase()
            )
        );
        for (const adv of empAdvList) {
          const installment = adv.installmentAmountCents
            ? adv.installmentAmountCents / 100
            : adv.recovery_installment_cents
            ? adv.recovery_installment_cents / 100
            : (adv as any).installment_amount !== undefined
            ? Number((adv as any).installment_amount)
            : adv.amountCents
            ? (adv.amountCents / 100) / (adv.installments || 1)
            : Number((adv as any).amount || 0);
          const remaining =
            adv.remainingCents !== undefined
              ? adv.remainingCents / 100
              : adv.balance_cents !== undefined
              ? adv.balance_cents / 100
              : (adv as any).remainingAmount !== undefined
              ? Number((adv as any).remainingAmount)
              : (adv as any).balance !== undefined
              ? Number((adv as any).balance)
              : adv.amountCents
              ? adv.amountCents / 100
              : Number((adv as any).amount || 0);
          advancesDeducted += Math.min(Math.max(0, installment), Math.max(0, remaining));
        }
      }
      // Always include explicit ADVANCE ledger transactions in period if no salaryAdvances records matched
      if (advancesDeducted === 0) {
        advancesDeducted = periodTxs
          .filter((tx) => {
            const st = String(tx.status || "").toUpperCase();
            if (EXCLUDED_TX_STATUSES.has(st)) return false;
            return (
              String(tx.type || "").toUpperCase() === "ADVANCE" ||
              String(tx.category || "").toUpperCase() === "ADVANCE"
            );
          })
          .reduce((s, tx) => s + getTxAmount(tx), 0);
      }
      advancesDeducted = round2(advancesDeducted);

      const manualDeductions = round2(
        payrollDeductions
          .filter((d) => {
            if (!matchesEmployee(d, employee)) return false;
            if (String(d.status || "").toUpperCase() === "REJECTED") return false;
            const dCur = String((d as any).currency || primaryCurrency).toUpperCase();
            if (dCur !== cur) return false;
            if (cycleId && (d as any).cycleId && (d as any).cycleId !== cycleId) return false;
            return true;
          })
          .reduce(
            (s, d) =>
              s + (d.amountCents ? d.amountCents / 100 : Number((d as any).amount || 0)),
            0
          )
      );

      const overtimePay =
        matchedRecord && overallState === "CALCULE_MOTEUR_PAIE" && recCurrency === cur
          ? round2(Number((matchedRecord as any).overtimePayout || 0))
          : 0;
      const penalties =
        matchedRecord && overallState === "CALCULE_MOTEUR_PAIE" && recCurrency === cur
          ? round2(Number((matchedRecord as any).penalties || 0))
          : 0;

      const grossPay = Math.max(
        0,
        round2(baseSalary + overtimePay + commissionsEarned + bonusesAndPrimes - penalties)
      );

      // Historical / effective tax rates for periodStart
      const datedRates = resolveTaxRatesForDate(policySource, periodStart);
      const datedMasterEnabled =
        (datedRates as any).masterEnabled !== undefined
          ? Boolean((datedRates as any).masterEnabled)
          : TaxPolicyEngine.isSocialTaxEnabled(policySource);
      const applyTaxesToCommission = Boolean(
        businessSettings?.payroll_policies?.applyTaxesToCommission ??
          businessSettings?.payroll?.applyTaxesToCommission
      );
      const cycleTaxesActive = (matchedCycle as any)?.enableTaxes !== false;
      const shouldApplyStatutoryTaxes =
        cycleTaxesActive &&
        datedMasterEnabled &&
        !(employee as any).taxExempt &&
        (payRegime !== "COMMISSION" || applyTaxesToCommission);

      const datedTaxSource = {
        ...policySource,
        enable_social_taxes: shouldApplyStatutoryTaxes,
        enableTaxes: shouldApplyStatutoryTaxes,
        onaEnabled: (datedRates as any).onaEnabled ?? TaxPolicyEngine.isOnaEnabled(policySource),
        ofatmaEnabled:
          (datedRates as any).ofatmaEnabled ?? TaxPolicyEngine.isOfatmaEnabled(policySource),
        cnssRateEmployee: datedRates.cnssRateEmployee,
        cnssRateEmployer: datedRates.cnssRateEmployer,
        cnsRateEmployee: datedRates.cnsRateEmployee,
        cnsRateEmployer: datedRates.cnsRateEmployer,
      };

      const dualTax =
        shouldApplyStatutoryTaxes && grossPay > 0
          ? TaxPolicyEngine.calculateDualSideContributions(grossPay, datedTaxSource, baseSalary)
          : {
              isTaxesEnabled: false,
              grossPay,
              onaEmployee: 0,
              onaEmployer: 0,
              ofatmaEmployee: 0,
              ofatmaEmployer: 0,
              additionalContributions: [],
              totalEmployeeDeductions: 0,
              totalEmployerContributions: 0,
              netPayBeforeAdvances: grossPay,
              totalEmployerPayrollCost: grossPay,
            };

      let netPayBeforeAdvances = Math.max(
        0,
        round2(grossPay - dualTax.totalEmployeeDeductions)
      );
      let survivalFloorApplied = false;
      const survivalFloorAmount =
        cur === "HTG" ? TaxPolicyEngine.getSurvivalFloorAmount(policySource) : 0;
      const survivalFloorEnabled =
        cur === "HTG" && TaxPolicyEngine.isSurvivalFloorEnabled(policySource);

      if (
        survivalFloorEnabled &&
        survivalFloorAmount > 0 &&
        netPayBeforeAdvances < survivalFloorAmount &&
        grossPay >= survivalFloorAmount
      ) {
        netPayBeforeAdvances = survivalFloorAmount;
        survivalFloorApplied = true;
      }

      const netPayEstimate = Math.max(
        0,
        round2(netPayBeforeAdvances - advancesDeducted - manualDeductions)
      );
      const totalWithApprovedExpenses = round2(
        netPayEstimate + approvedExpensesReimbursement
      );

      const currentCommRate = CommissionEngine.resolveCommissionRate(
        employee,
        contract,
        periodEnd
      );

      byCurrency[cur] = {
        currency: cur,
        payRegime,
        frequency: effectiveFrequency,
        state: overallState,
        periodStart,
        periodEnd,
        periodLabel,
        cycleId,
        baseSalary,
        attributedSalesTotal,
        commissionEligibleSalesTotal,
        excludedSalesCount,
        commissionsEarned,
        effectiveCommissionRateDisplay:
          payRegime === "FIXED"
            ? "0% (Régime Fixe)"
            : CommissionEngine.formatCommissionRateDisplay(currentCommRate),
        bonusesAndPrimes,
        overtimePay,
        penalties,
        grossPay,
        approvedExpensesReimbursement,
        postedExpensesReimbursement,
        pendingExpensesCount,
        advancesDeducted,
        manualDeductions,
        statutoryDeductions: {
          taxesEnabled: shouldApplyStatutoryTaxes && Boolean(dualTax.isTaxesEnabled),
          onaEnabled:
            shouldApplyStatutoryTaxes && Boolean((datedTaxSource as any).onaEnabled),
          ofatmaEnabled:
            shouldApplyStatutoryTaxes && Boolean((datedTaxSource as any).ofatmaEnabled),
          onaEmployeeRate: datedRates.cnssRateEmployee,
          onaEmployerRate: datedRates.cnssRateEmployer,
          ofatmaEmployeeRate: datedRates.cnsRateEmployee,
          ofatmaEmployerRate: datedRates.cnsRateEmployer,
          onaEmployee: dualTax.onaEmployee,
          ofatmaEmployee: dualTax.ofatmaEmployee,
          totalEmployeeDeductions: dualTax.totalEmployeeDeductions,
          onaEmployer: dualTax.onaEmployer,
          ofatmaEmployer: dualTax.ofatmaEmployer,
          totalEmployerContributions: dualTax.totalEmployerContributions,
        },
        survivalFloorApplied,
        survivalFloorAmount,
        netPayEstimate,
        totalWithApprovedExpenses,
      };
    }

    return {
      currencies,
      primaryCurrency,
      byCurrency,
      periodStart,
      periodEnd,
      periodLabel,
      cycleId,
      state: overallState,
    };
  }
}
