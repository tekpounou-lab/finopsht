import { LedgerTransaction, PayrollCycle, PayrollRecord } from "../../types";
import { JournalEntry } from "../../types/accounting";

// LOT R4-D (P1-1): Pure browser-safe canonical money normalizer (zero Node crypto dependency).
// Enforces *_cents priority, explicit legacy fallback only when *_cents is absent,
// and fail-closed rejection of NaN, Infinity, malformed strings, disallowed negatives, and diverging aliases.
function parseStrictJournalNumber(value: unknown, fieldName: string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`INVALID_PAYROLL_AMOUNT: Valeur numérique non finie pour [${fieldName}].`);
    }
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      throw new Error(`INVALID_PAYROLL_AMOUNT: Chaîne numérique invalide pour [${fieldName}]: [${trimmed}].`);
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new Error(`INVALID_PAYROLL_AMOUNT: Valeur numérique non finie pour [${fieldName}].`);
    }
    return parsed;
  }
  throw new Error(`INVALID_PAYROLL_AMOUNT: Type numérique invalide pour [${fieldName}].`);
}

export function resolveJournalCanonicalCents(
  centsVal: unknown,
  majorVal: unknown,
  fieldName: string,
  options?: { allowNegative?: boolean }
): number {
  const hasCents = centsVal !== undefined && centsVal !== null && centsVal !== "";
  const hasMajor = majorVal !== undefined && majorVal !== null && majorVal !== "";
  if (!hasCents && !hasMajor) return 0;

  let fromCents: number | null = null;
  let fromMajor: number | null = null;

  if (hasCents) {
    fromCents = Math.round(parseStrictJournalNumber(centsVal, `${fieldName}_cents`));
    if (!options?.allowNegative && fromCents < 0) {
      throw new Error(`INVALID_PAYROLL_AMOUNT: Montant négatif interdit pour [${fieldName}_cents]: ${fromCents}.`);
    }
  }
  if (hasMajor) {
    fromMajor = Math.round(parseStrictJournalNumber(majorVal, fieldName) * 100);
    if (!options?.allowNegative && fromMajor < 0) {
      throw new Error(`INVALID_PAYROLL_AMOUNT: Montant négatif interdit pour [${fieldName}]: ${fromMajor}.`);
    }
  }
  if (fromCents !== null && fromMajor !== null && fromCents !== fromMajor) {
    throw new Error(
      `CONFLICTING_AMOUNT_ALIASES: Conflit entre [${fieldName}_cents=${fromCents}] et [${fieldName}=${fromMajor}].`
    );
  }
  return fromCents !== null ? fromCents : (fromMajor as number);
}

export interface CreatePayrollJournalOptions {
  settlementAccount?: string;
  isAccrualOnly?: boolean;
}

export const createPayrollJournalEntry = (
  cycle: PayrollCycle,
  records: PayrollRecord[],
  businessId: string,
  actor?: { uid?: string; id?: string; email?: string; name?: string },
  options?: CreatePayrollJournalOptions
): { transactions: LedgerTransaction[]; journalEntry: JournalEntry } => {
  if (!businessId || !businessId.trim()) {
    throw new Error("INSUFFICIENT_ACCOUNTING_DATA: businessId est requis pour la comptabilisation de la paie.");
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("INSUFFICIENT_ACCOUNTING_DATA: aucun bulletin de paie fourni pour la comptabilisation.");
  }

  const now = new Date().toISOString();
  const txDate = cycle.effectiveAccountingDate || cycle.endDate || now.split("T")[0];
  const cycleLabel = cycle.cycleName || cycle.label || cycle.id;
  const cycleCurrency: "HTG" | "USD" = (cycle.currency as any) === "USD" ? "USD" : "HTG";
  const txIdBase = `tx_pay_${cycle.id}`;

  // P0-D: Resolve real organizational dimensions from cycle/records (never fabricate "MAIN" / "operations")
  const cycleBranch = String((cycle as any).branchId || (cycle as any).branch_id || "").trim();
  const recordBranches = Array.from(
    new Set(
      records
        .map((r) => String((r as any).branchId || r.branch_id || "").trim())
        .filter(Boolean)
    )
  );
  const resolvedBranchId: string | undefined =
    cycleBranch ||
    (recordBranches.length === 1 ? recordBranches[0] : recordBranches.length > 1 ? "MULTI_BRANCH" : undefined);

  const cycleDept = String((cycle as any).departmentId || (cycle as any).department_id || "").trim();
  const recordDepts = Array.from(
    new Set(
      records
        .map((r) => String((r as any).departmentId || r.department_id || "").trim())
        .filter(Boolean)
    )
  );
  const resolvedDepartmentId: string | undefined =
    cycleDept ||
    (recordDepts.length === 1 ? recordDepts[0] : recordDepts.length > 1 ? "MULTI_DEPARTMENT" : undefined);

  const orgDimensions: Pick<LedgerTransaction, "branchId"> & Partial<LedgerTransaction> = {
    branchId: resolvedBranchId as any,
    ...(resolvedBranchId
      ? {
          branch_id: resolvedBranchId,
          cost_center_id: resolvedBranchId,
          costCenterId: resolvedBranchId
        }
      : {}),
    ...(resolvedDepartmentId
      ? {
          departmentId: resolvedDepartmentId,
          department_id: resolvedDepartmentId
        }
      : {})
  };

  // P0-E: Default to accrual clearing (2100_PAYROLL_CLEARING) when isAccrualOnly is true;
  // callers explicitly passing isAccrualOnly: false or a disbursement account settle against bank.
  const netCreditAccount = options?.isAccrualOnly
    ? (options.settlementAccount || "2100_PAYROLL_CLEARING")
    : (options?.settlementAccount || "1010_BANK");
  const netDescription = options?.isAccrualOnly
    ? `Paie ${cycleLabel} - Salaires Nets Dûs aux Collaborateurs (Dette Salariale Constatée)`
    : `Paie ${cycleLabel} - Virement Salaires Nets (Banque)`;
  const netComponent = options?.isAccrualOnly ? "ACCRUED_NET_SALARIES" : "NET_PAYOUT";

  let totalGrossCents = 0;
  let totalOnaCents = 0;
  let totalOfatmaCents = 0;
  let totalOtherTaxEmployeeCents = 0;
  let totalAdvancesCents = 0;
  let totalManualDeductionsCents = 0;
  let totalNetCents = 0;
  let totalOnaEmployerCents = 0;
  let totalOfatmaEmployerCents = 0;
  let totalOtherEmployerContribCents = 0;
  let totalEmployerContribCents = 0;
  let totalDeclaredFloorSubsidyCents = 0;

  records.forEach((r) => {
    const recId = String(r.id || r.employeeId || "unknown");
    const grossC = resolveJournalCanonicalCents(r.gross_salary_cents, r.grossSalary, `record[${recId}].gross`);
    const onaC = resolveJournalCanonicalCents(r.cnss_employee_cents, r.cnssDeduction, `record[${recId}].onaEmp`);
    const ofatmaC = resolveJournalCanonicalCents(r.cns_employee_cents, r.cnsDeduction, `record[${recId}].ofatmaEmp`);
    const addEmpC = Array.isArray((r as any).additionalContributions)
      ? (r as any).additionalContributions.reduce(
          (sum: number, c: any, idx: number) =>
            sum +
            resolveJournalCanonicalCents(
              undefined,
              c?.employeeAmount,
              `record[${recId}].additionalContributions[${idx}].employeeAmount`,
              { allowNegative: false }
            ),
          0
        )
      : 0;
    const explicitTaxEmpC = resolveJournalCanonicalCents(
      (r as any).other_tax_employee_cents ?? (r as any).tax_employee_cents,
      (r as any).taxDeduction,
      `record[${recId}].otherTaxEmp`
    );
    const otherTaxEmpC = explicitTaxEmpC > 0 ? explicitTaxEmpC : addEmpC;

    const advC = resolveJournalCanonicalCents(r.debts_deduction_cents, r.advancesTreated, `record[${recId}].debtsDeduction`);
    const manualDedC = resolveJournalCanonicalCents(
      (r as any).manual_deductions_cents,
      (r as any).manualDeductions,
      `record[${recId}].manualDeductions`
    );
    const netC = resolveJournalCanonicalCents(r.net_salary_cents, r.netPaid, `record[${recId}].net`);

    const onaEmprC = resolveJournalCanonicalCents(r.cnss_employer_cents, (r as any).onaEmployer, `record[${recId}].onaEmployer`);
    const ofatmaEmprC = resolveJournalCanonicalCents((r as any).cns_employer_cents, (r as any).ofatmaEmployer, `record[${recId}].ofatmaEmployer`);
    const addEmprC = Array.isArray((r as any).additionalContributions)
      ? (r as any).additionalContributions.reduce(
          (sum: number, c: any, idx: number) =>
            sum +
            resolveJournalCanonicalCents(
              undefined,
              c?.employerAmount,
              `record[${recId}].additionalContributions[${idx}].employerAmount`,
              { allowNegative: false }
            ),
          0
        )
      : 0;
    const hasExplicitEmployerContrib =
      ((r as any).employer_contributions_cents !== undefined && (r as any).employer_contributions_cents !== null && (r as any).employer_contributions_cents !== "") ||
      ((r as any).employer_deductions_cents !== undefined && (r as any).employer_deductions_cents !== null && (r as any).employer_deductions_cents !== "") ||
      (r.employerContributionsTotal !== undefined && r.employerContributionsTotal !== null && (r.employerContributionsTotal as any) !== "");
    const rawEmpContribC = hasExplicitEmployerContrib
      ? resolveJournalCanonicalCents(
          (r as any).employer_contributions_cents ?? (r as any).employer_deductions_cents,
          r.employerContributionsTotal,
          `record[${recId}].employerContributions`
        )
      : onaEmprC + ofatmaEmprC + addEmprC;
    const otherEmprC = Math.max(0, rawEmpContribC - onaEmprC - ofatmaEmprC);

    totalGrossCents += grossC;
    totalOnaCents += onaC;
    totalOfatmaCents += ofatmaC;
    totalOtherTaxEmployeeCents += otherTaxEmpC;
    totalAdvancesCents += advC;
    totalManualDeductionsCents += manualDedC;
    totalNetCents += netC;

    totalOnaEmployerCents += onaEmprC;
    totalOfatmaEmployerCents += ofatmaEmprC;
    totalOtherEmployerContribCents += otherEmprC;
    totalEmployerContribCents += rawEmpContribC;

    // LOT 02B1-C / R4-D: Read explicit survival_floor_subsidy_cents with strict numeric validation
    const floorSubC = resolveJournalCanonicalCents(
      (r as any).survival_floor_subsidy_cents,
      undefined,
      `record[${recId}].survivalFloorSubsidy`
    );
    if (floorSubC > 0) {
      if (cycleCurrency !== "HTG") {
        throw new Error(`INVALID_SURVIVAL_FLOOR_CURRENCY: Subvention Survival Floor interdite en devise ${cycleCurrency}.`);
      }
      totalDeclaredFloorSubsidyCents += floorSubC;
    } else if ((r as any).protectionRuleEnforced === true && cycleCurrency === "HTG") {
      // Legacy compatibility ONLY when protectionRuleEnforced is explicitly true on an HTG record
      const recCredits = netC + onaC + ofatmaC + otherTaxEmpC + advC + manualDedC;
      const inferredLegacy = Math.max(0, recCredits - grossC);
      const maxStatutory = onaC + ofatmaC + otherTaxEmpC;
      if (inferredLegacy > 0 && inferredLegacy <= maxStatutory) {
        totalDeclaredFloorSubsidyCents += inferredLegacy;
      }
    }
  });

  // LOT 02B1-C: Floor subsidy MUST come from explicit/verified survival floor calculation, never free delta inference.
  // If rawCredits != rawDebits + floorSubsidyCents, journalEntry.isBalanced becomes false and sealing fails closed!
  const floorSubsidyCents = totalDeclaredFloorSubsidyCents;
  const regularNetCents = Math.max(0, totalNetCents - floorSubsidyCents);

  const transactions: LedgerTransaction[] = [];
  const actorId = actor?.uid || actor?.id || "SYSTEM";

  if (regularNetCents > 0) {
    const regularNetHtg = regularNetCents / 100;
    transactions.push({
      id: `${txIdBase}_net`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: regularNetHtg,
      amount_cents: regularNetCents,
      date: txDate,
      description: netDescription,
      category: "PAYROLL",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5100_PAYROLL_EXPENSE",
      credit_account: netCreditAccount,
      debit: regularNetHtg,
      credit: regularNetHtg,
      debit_cents: regularNetCents,
      credit_cents: regularNetCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: netComponent,
        accountDebit: "5100 - Payroll Expense",
        accountCredit: netCreditAccount
      },
      created_at: now,
      updated_at: now
    });
  }

  if (totalOnaCents > 0) {
    const onaHtg = totalOnaCents / 100;
    transactions.push({
      id: `${txIdBase}_ona`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: onaHtg,
      amount_cents: totalOnaCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Retenues Sociales ONA Salariés à Décaisser`,
      category: "TAX",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5100_PAYROLL_EXPENSE",
      credit_account: "2100_ONA_TAXES_PAYABLE",
      debit: onaHtg,
      credit: onaHtg,
      debit_cents: totalOnaCents,
      credit_cents: totalOnaCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "ONA_TAX",
        accountDebit: "5100 - Payroll Expense",
        accountCredit: "2100 - ONA Payable"
      },
      created_at: now,
      updated_at: now
    });
  }

  if (totalOfatmaCents > 0) {
    const ofatmaHtg = totalOfatmaCents / 100;
    transactions.push({
      id: `${txIdBase}_ofatma`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: ofatmaHtg,
      amount_cents: totalOfatmaCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Retenues Risques OFATMA Salariés à Décaisser`,
      category: "TAX",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5100_PAYROLL_EXPENSE",
      credit_account: "2110_OFATMA_TAXES_PAYABLE",
      debit: ofatmaHtg,
      credit: ofatmaHtg,
      debit_cents: totalOfatmaCents,
      credit_cents: totalOfatmaCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "OFATMA_TAX",
        accountDebit: "5100 - Payroll Expense",
        accountCredit: "2110 - OFATMA Payable"
      },
      created_at: now,
      updated_at: now
    });
  }

  if (totalOtherTaxEmployeeCents > 0) {
    const otherTaxHtg = totalOtherTaxEmployeeCents / 100;
    transactions.push({
      id: `${txIdBase}_other_taxes`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: otherTaxHtg,
      amount_cents: totalOtherTaxEmployeeCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Autres Retenues Fiscales & Cotisations Salariés`,
      category: "TAX",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5100_PAYROLL_EXPENSE",
      credit_account: "2120_OTHER_PAYROLL_TAXES_PAYABLE",
      debit: otherTaxHtg,
      credit: otherTaxHtg,
      debit_cents: totalOtherTaxEmployeeCents,
      credit_cents: totalOtherTaxEmployeeCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "OTHER_EMPLOYEE_TAXES",
        accountDebit: "5100 - Payroll Expense",
        accountCredit: "2120 - Other Payroll Taxes Payable"
      },
      created_at: now,
      updated_at: now
    });
  }

  if (totalAdvancesCents > 0) {
    const advHtg = totalAdvancesCents / 100;
    transactions.push({
      id: `${txIdBase}_adv`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: advHtg,
      amount_cents: totalAdvancesCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Recouvrement Avances sur Salaires`,
      category: "ADVANCE",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5100_PAYROLL_EXPENSE",
      credit_account: "1300_EMPLOYEE_ADVANCES",
      debit: advHtg,
      credit: advHtg,
      debit_cents: totalAdvancesCents,
      credit_cents: totalAdvancesCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "ADVANCE_RECOVERY",
        accountDebit: "5100 - Payroll Expense",
        accountCredit: "1300 - Employee Advances"
      },
      created_at: now,
      updated_at: now
    });
  }

  if (totalManualDeductionsCents > 0) {
    const manualDedHtg = totalManualDeductionsCents / 100;
    transactions.push({
      id: `${txIdBase}_manual_deductions`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: manualDedHtg,
      amount_cents: totalManualDeductionsCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Retenues Manuelles & Déductions Salariales`,
      category: "PAYROLL",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5100_PAYROLL_EXPENSE",
      credit_account: "2130_PAYROLL_DEDUCTIONS_PAYABLE",
      debit: manualDedHtg,
      credit: manualDedHtg,
      debit_cents: totalManualDeductionsCents,
      credit_cents: totalManualDeductionsCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "MANUAL_DEDUCTIONS",
        accountDebit: "5100 - Payroll Expense",
        accountCredit: "2130 - Payroll Deductions Payable"
      },
      created_at: now,
      updated_at: now
    });
  }

  if (totalOnaEmployerCents > 0) {
    const onaEmprHtg = totalOnaEmployerCents / 100;
    transactions.push({
      id: `${txIdBase}_ona_employer`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: onaEmprHtg,
      amount_cents: totalOnaEmployerCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Charges Sociales Patronales ONA à Décaisser`,
      category: "TAX",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5110_EMPLOYER_TAX_EXPENSE",
      credit_account: "2100_ONA_TAXES_PAYABLE",
      debit: onaEmprHtg,
      credit: onaEmprHtg,
      debit_cents: totalOnaEmployerCents,
      credit_cents: totalOnaEmployerCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "EMPLOYER_ONA_TAX",
        accountDebit: "5110 - Employer Tax Expense",
        accountCredit: "2100 - ONA Payable"
      },
      created_at: now,
      updated_at: now
    });
  }

  if (totalOfatmaEmployerCents > 0) {
    const ofatmaEmprHtg = totalOfatmaEmployerCents / 100;
    transactions.push({
      id: `${txIdBase}_ofatma_employer`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: ofatmaEmprHtg,
      amount_cents: totalOfatmaEmployerCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Charges Risques Patronales OFATMA à Décaisser`,
      category: "TAX",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5110_EMPLOYER_TAX_EXPENSE",
      credit_account: "2110_OFATMA_TAXES_PAYABLE",
      debit: ofatmaEmprHtg,
      credit: ofatmaEmprHtg,
      debit_cents: totalOfatmaEmployerCents,
      credit_cents: totalOfatmaEmployerCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "EMPLOYER_OFATMA_TAX",
        accountDebit: "5110 - Employer Tax Expense",
        accountCredit: "2110 - OFATMA Payable"
      },
      created_at: now,
      updated_at: now
    });
  }

  if (totalOtherEmployerContribCents > 0) {
    const otherEmprHtg = totalOtherEmployerContribCents / 100;
    transactions.push({
      id: `${txIdBase}_other_employer_taxes`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: otherEmprHtg,
      amount_cents: totalOtherEmployerContribCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Autres Charges Patronales & Assurances à Décaisser`,
      category: "TAX",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5110_EMPLOYER_TAX_EXPENSE",
      credit_account: "2120_OTHER_PAYROLL_TAXES_PAYABLE",
      debit: otherEmprHtg,
      credit: otherEmprHtg,
      debit_cents: totalOtherEmployerContribCents,
      credit_cents: totalOtherEmployerContribCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "OTHER_EMPLOYER_CONTRIBUTIONS",
        accountDebit: "5110 - Employer Tax Expense",
        accountCredit: "2120 - Other Payroll Taxes Payable"
      },
      created_at: now,
      updated_at: now
    });
  }

  // P0-D: Balanced double-entry for survival floor subsidy (no unilateral debit, no double debit of 5100)
  if (floorSubsidyCents > 0) {
    const subsidyHtg = floorSubsidyCents / 100;
    transactions.push({
      id: `${txIdBase}_floor_subsidy`,
      business_id: businessId,
      businessId: businessId,
      ...orgDimensions,
      type: "PAYROLL",
      amount: subsidyHtg,
      amount_cents: floorSubsidyCents,
      date: txDate,
      description: `Paie ${cycleLabel} - Complément Plancher de Survie Employeur`,
      category: "PAYROLL",
      signerId: actorId,
      currency: cycleCurrency,
      source: "PAYROLL_ENGINE",
      status: "POSTED",
      isImmutable: true,
      debit_account: "5100_PAYROLL_EXPENSE",
      credit_account: netCreditAccount,
      debit: subsidyHtg,
      credit: subsidyHtg,
      debit_cents: floorSubsidyCents,
      credit_cents: floorSubsidyCents,
      metadata: {
        cycleId: cycle.id,
        cycleName: cycleLabel,
        recordsCount: records.length,
        component: "SURVIVAL_FLOOR_SUBSIDY",
        accountDebit: "5100 - Payroll Expense",
        accountCredit: netCreditAccount
      },
      created_at: now,
      updated_at: now
    });
  }

  const journalLines: any[] = [
    {
      accountId: "5100_PAYROLL_EXPENSE",
      accountCode: "5100",
      accountName: "5100 - Payroll Expense",
      debitCents: totalGrossCents + floorSubsidyCents,
      creditCents: 0,
      description: `Masse Salariale Brute - ${cycleLabel}`
    },
    ...(totalEmployerContribCents > 0
      ? [
          {
            accountId: "5110_EMPLOYER_TAX_EXPENSE",
            accountCode: "5110",
            accountName: "5110 - Employer Tax Expense",
            debitCents: totalEmployerContribCents,
            creditCents: 0,
            description: `Charges Sociales Patronales - ${cycleLabel}`
          }
        ]
      : []),
    ...((totalOnaCents + totalOnaEmployerCents) > 0
      ? [
          {
            accountId: "2100_ONA_TAXES_PAYABLE",
            accountCode: "2100",
            accountName: "2100 - ONA Payable",
            debitCents: 0,
            creditCents: totalOnaCents + totalOnaEmployerCents,
            description: `Cotisations ONA (Salariés + Patronales) - ${cycleLabel}`
          }
        ]
      : []),
    ...((totalOfatmaCents + totalOfatmaEmployerCents) > 0
      ? [
          {
            accountId: "2110_OFATMA_TAXES_PAYABLE",
            accountCode: "2110",
            accountName: "2110 - OFATMA Payable",
            debitCents: 0,
            creditCents: totalOfatmaCents + totalOfatmaEmployerCents,
            description: `Cotisations OFATMA (Salariés + Patronales) - ${cycleLabel}`
          }
        ]
      : []),
    ...((totalOtherTaxEmployeeCents + totalOtherEmployerContribCents) > 0
      ? [
          {
            accountId: "2120_OTHER_PAYROLL_TAXES_PAYABLE",
            accountCode: "2120",
            accountName: "2120 - Other Payroll Taxes Payable",
            debitCents: 0,
            creditCents: totalOtherTaxEmployeeCents + totalOtherEmployerContribCents,
            description: `Autres Retenues & Cotisations - ${cycleLabel}`
          }
        ]
      : []),
    ...(totalAdvancesCents > 0
      ? [
          {
            accountId: "1300_EMPLOYEE_ADVANCES",
            accountCode: "1300",
            accountName: "1300 - Employee Advances",
            debitCents: 0,
            creditCents: totalAdvancesCents,
            description: `Recouvrement Avances sur Salaires - ${cycleLabel}`
          }
        ]
      : []),
    ...(totalManualDeductionsCents > 0
      ? [
          {
            accountId: "2130_PAYROLL_DEDUCTIONS_PAYABLE",
            accountCode: "2130",
            accountName: "2130 - Payroll Deductions Payable",
            debitCents: 0,
            creditCents: totalManualDeductionsCents,
            description: `Retenues Manuelles Salariales - ${cycleLabel}`
          }
        ]
      : []),
    ...(totalNetCents > 0
      ? [
          {
            accountId: netCreditAccount,
            accountCode: netCreditAccount.split("_")[0],
            accountName: netCreditAccount === "2100_PAYROLL_CLEARING" ? "2100 - Payroll Clearing / Net Salaries Payable" : "1010 - Bank",
            debitCents: 0,
            creditCents: totalNetCents,
            description: netDescription
          }
        ]
      : [])
  ];

  const totalDebitSumCents = journalLines.reduce((sum, l) => sum + (l.debitCents || 0), 0);
  const totalCreditSumCents = journalLines.reduce((sum, l) => sum + (l.creditCents || 0), 0);

  const journalEntry: JournalEntry = {
    id: `je_pay_${cycle.id}`,
    businessId,
    date: txDate,
    reference: cycleLabel,
    source: "PAYROLL",
    sourceId: cycle.id,
    description: `Écriture Comptable de Clôture Paie (SEALED) - ${cycleLabel}`,
    currency: cycleCurrency,
    lines: journalLines,
    totalDebitCents: totalDebitSumCents,
    totalCreditCents: totalCreditSumCents,
    isBalanced: totalDebitSumCents === totalCreditSumCents,
    isLocked: true,
    createdBy: actorId,
    createdAt: now
  };

  return { transactions, journalEntry };
};
