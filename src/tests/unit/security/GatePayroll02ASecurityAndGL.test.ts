import { describe, it, expect, beforeEach } from "vitest";
import { PayrollSealingAdminService } from "../../../domains/payroll/services/PayrollSealingAdminService";
import {
  AUTHORITATIVE_SNAPSHOT_COLLECTION,
  buildAuthoritativeSnapshotId,
  computeAuthoritativeSnapshotHash,
} from "../../../domains/payroll/services/PayrollSnapshotAdminService";
import { PayrollReversalAdminService } from "../../../domains/payroll/services/PayrollReversalAdminService";
import { createPayrollJournalEntry } from "../../../services/accounting/PayrollJournalBuilder";
import { AccountingEngine } from "../../../services/AccountingEngine";
import { PayrollCashAdapter } from "../../../domains/cash/adapters/PayrollCashAdapter";
import { PayrollCycle, PayrollRecord } from "../../../types";

function createStrictInMemoryAdminDb(opts?: {
  failForensicWrite?: boolean;
  failGlWrite?: boolean;
  disableWhere?: boolean;
}) {
  const store = new Map<string, Record<string, any>>();
  const makeDocRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`
  });

  const makeQuery = (colName: string, filters: Array<{ field: string; op: string; val: any }> = [], maxDocs?: number) => {
    const q: any = {
      __isQuery: true,
      colName,
      filters,
      maxDocs,
      where: (field: string, op: string, val: any) =>
        makeQuery(colName, [...filters, { field, op, val }], maxDocs),
      limit: (n: number) => makeQuery(colName, filters, n),
      get: async () => {
        const docs: any[] = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(`${colName}/`)) continue;
          const id = k.slice(colName.length + 1);
          const match = filters.every((f) => f.op === "==" && v?.[f.field] === f.val);
          if (match) {
            docs.push({ id, data: () => ({ ...v }) });
          }
        }
        return { docs: typeof maxDocs === "number" ? docs.slice(0, maxDocs) : docs };
      }
    };
    return q;
  };

  return {
    store,
    collection: (colName: string) => {
      const col: any = {
        doc: (docId?: string) => makeDocRef(colName, docId || `auto_${store.size + 1}`)
      };
      if (!opts?.disableWhere) {
        col.where = (field: string, op: string, val: any) => makeQuery(colName, [{ field, op, val }]);
      }
      return col;
    },
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const staged: Array<{ path: string; data: Record<string, any>; merge: boolean }> = [];
      const tx = {
        get: async (refOrQuery: any) => {
          if (refOrQuery?.__isQuery) return refOrQuery.get();
          const data = store.get(refOrQuery.path);
          return { exists: !!data, id: refOrQuery.id, data: () => (data ? { ...data } : undefined) };
        },
        set: (ref: any, data: Record<string, any>, setOpts?: { merge?: boolean }) => {
          if (opts?.failForensicWrite && ref.path.startsWith("forensic_logs/")) {
            throw new Error("SIMULATED_FORENSIC_ABORT");
          }
          if (opts?.failGlWrite && ref.path.startsWith("ledger_transactions/")) {
            throw new Error("SIMULATED_GL_ABORT");
          }
          staged.push({ path: ref.path, data: { ...data }, merge: !!setOpts?.merge });
        }
      };
      const res = await fn(tx);
      for (const op of staged) {
        store.set(op.path, op.merge && store.has(op.path) ? { ...store.get(op.path)!, ...op.data } : op.data);
      }
      return res;
    }
  };
}

const BIZ = "biz_p02a";
const BASE_CYCLE: PayrollCycle = {
  id: "cyc_p02a_01",
  business_id: BIZ,
  branchId: "br_pap",
  departmentId: "dept_sales",
  cycleName: "Quinzaine 01/12/2026 - 15/12/2026",
  label: "Quinzaine 01/12/2026 - 15/12/2026",
  startDate: "2026-12-01",
  endDate: "2026-12-15",
  status: "CALCULATED",
  currency: "HTG",
  createdBy: "uid_maker_1",
  generated_by: "uid_maker_1",
  calculatedBy: "uid_maker_1",
  policySnapshot: {
    policyId: "statutory_baseline",
    version: 1,
    onaEmployeeRate: 0.06,
    onaEmployerRate: 0.06,
    ofatmaEmployeeRate: 0.02,
    ofatmaEmployerRate: 0.03
  }
} as any;

const BASE_RECORD: PayrollRecord = {
  id: "rec_p02a_01",
  payroll_cycle_id: "cyc_p02a_01",
  cycleId: "cyc_p02a_01",
  business_id: BIZ,
  branch_id: "br_pap",
  department_id: "dept_sales",
  employeeId: "emp_01",
  employeeName: "Collaborateur A",
  grossSalary: 20000,
  gross_salary_cents: 2000000,
  cnssDeduction: 1200,
  cnss_employee_cents: 120000,
  cnsDeduction: 400,
  cns_employee_cents: 40000,
  onaEmployer: 1200,
  cnss_employer_cents: 120000,
  ofatmaEmployer: 600,
  cns_employer_cents: 60000,
  employer_contributions_cents: 180000,
  employer_deductions_cents: 180000,
  advancesTreated: 0,
  debts_deduction_cents: 0,
  netPaid: 18400,
  net_salary_cents: 1840000,
  currency: "HTG",
  status: "CALCULATED"
} as any;

describe("GATE PAYROLL-02A — Security Hardening, Maker-Checker & Critical GL Integrity", () => {
  beforeEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "unit-test-hmac-secret-p02a-32-chars-min";
  });

  it("1. skipMakerChecker: true sent by client NEVER bypasses Maker-Checker", async () => {
    const adminDb = createStrictInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p02a_01", { ...BASE_CYCLE });
    adminDb.store.set("payroll_records/rec_p02a_01", { ...BASE_RECORD });

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor: { uid: "uid_maker_1", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
        cycleId: "cyc_p02a_01",
        idempotencyKey: "idem_skip_mc",
        body: { businessId: BIZ, skipMakerChecker: true }
      })
    ).rejects.toThrow(/MAKER_CHECKER_VIOLATION|Séparation des pouvoirs/i);
  });

  it("2. Cycle without reliable initiator (createdBy / generated_by / calculatedBy) cannot be sealed", async () => {
    const adminDb = createStrictInMemoryAdminDb();
    const orphanCycle = { ...BASE_CYCLE };
    delete (orphanCycle as any).createdBy;
    delete (orphanCycle as any).generated_by;
    delete (orphanCycle as any).calculatedBy;
    adminDb.store.set("payroll_cycles/cyc_p02a_01", orphanCycle);
    adminDb.store.set("payroll_records/rec_p02a_01", { ...BASE_RECORD });

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
        cycleId: "cyc_p02a_01",
        idempotencyKey: "idem_no_init",
        body: { businessId: BIZ }
      })
    ).rejects.toThrow(/MISSING_CYCLE_INITIATOR|initiateur fiable/i);
  });

  it("3. Client-forged body.records is strictly ignored/rejected when server records are absent", async () => {
    const adminDb = createStrictInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p02a_01", { ...BASE_CYCLE });
    // Note: NO payroll_records seeded in server Firestore!

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
        cycleId: "cyc_p02a_01",
        idempotencyKey: "idem_forged_records",
        body: {
          businessId: BIZ,
          records: [{ ...BASE_RECORD, grossSalary: 999999, gross_salary_cents: 99999900, netPaid: 999999, net_salary_cents: 99999900 }]
        }
      })
    ).rejects.toThrow(/EMPTY_PAYROLL_RECORDS|Aucun bulletin/i);
  });

  it("4. Actor who calculated the cycle (calculatedBy) cannot seal it even if createdBy was someone else", async () => {
    const adminDb = createStrictInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p02a_01", {
      ...BASE_CYCLE,
      createdBy: "uid_other_creator",
      generated_by: "uid_other_creator",
      calculatedBy: "uid_calc_owner"
    });
    adminDb.store.set("payroll_records/rec_p02a_01", { ...BASE_RECORD });

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor: { uid: "uid_calc_owner", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
        cycleId: "cyc_p02a_01",
        idempotencyKey: "idem_calc_self_seal",
        body: { businessId: BIZ }
      })
    ).rejects.toThrow(/MAKER_CHECKER_VIOLATION|Séparation des pouvoirs/i);
  });

  it("5. OWNER and ADMIN do NOT have implicit self-reversal exemption (P0-C)", async () => {
    for (const role of ["OWNER", "ADMIN"] as const) {
      const adminDb = createStrictInMemoryAdminDb();
      adminDb.store.set("payroll_cycles/cyc_p02a_01", {
        ...BASE_CYCLE,
        status: "SEALED",
        createdBy: "uid_maker_1",
        generated_by: "uid_maker_1",
        sealedByUid: `uid_self_${role}`
      });
      adminDb.store.set("payroll_records/rec_p02a_01", { ...BASE_RECORD, status: "SEALED" });

      await expect(
        PayrollReversalAdminService.reversePayrollCycle({
          adminDb,
          actor: { uid: `uid_self_${role}`, role, business_id: BIZ, isSuperAdmin: false } as any,
          cycleId: "cyc_p02a_01",
          idempotencyKey: `idem_self_rev_${role}`,
          body: { businessId: BIZ, reason: "Tentative auto-renversement" }
        })
      ).rejects.toThrow(/SEGREGATION_OF_DUTIES_VIOLATION|Maker-Checker/i);
    }
  });

  it("6. floor_subsidy generates a balanced double-entry with ZERO double debit on 5100_PAYROLL_EXPENSE", () => {
    const floorRecord: PayrollRecord = {
      ...BASE_RECORD,
      grossSalary: 15500,
      gross_salary_cents: 1550000,
      cnssDeduction: 930,
      cnss_employee_cents: 93000,
      cnsDeduction: 310,
      cns_employee_cents: 31000,
      onaEmployer: 930,
      cnss_employer_cents: 93000,
      ofatmaEmployer: 465,
      cns_employer_cents: 46500,
      employer_contributions_cents: 139500,
      netPaid: 15000, // Lifted from 14,260 to 15,000 -> 740 HTG survival floor subsidy
      net_salary_cents: 1500000,
      protectionRuleEnforced: true
    } as any;

    const { transactions, journalEntry } = createPayrollJournalEntry(
      BASE_CYCLE,
      [floorRecord],
      BIZ,
      { uid: "uid_checker" },
      { isAccrualOnly: true }
    );

    expect(journalEntry.isBalanced).toBe(true);
    expect(journalEntry.totalDebitCents).toBe(journalEntry.totalCreditCents);

    const floorTx = transactions.find((t) => t.id.endsWith("_floor_subsidy"));
    expect(floorTx).toBeDefined();
    expect(floorTx!.debit_cents).toBe(74000);
    expect(floorTx!.credit_cents).toBe(74000); // Balanced! Never 0!
    expect(floorTx!.credit_account).toBe("2100_PAYROLL_CLEARING");

    // Sum of all 5100_PAYROLL_EXPENSE debits across transactions MUST equal gross + floorSubsidy (15500 + 740 = 16240)
    const total5100DebitsCents = transactions
      .filter((t) => t.debit_account === "5100_PAYROLL_EXPENSE")
      .reduce((sum, t) => sum + (t.debit_cents || 0), 0);
    expect(total5100DebitsCents).toBe(1550000 + 74000);
  });

  it("7 & 8. Manual deductions, additional taxes, and employer contributions (employer_deductions_cents) produce a balanced GL with real org dimensions", () => {
    const complexRecord: PayrollRecord = {
      ...BASE_RECORD,
      grossSalary: 100000,
      gross_salary_cents: 10000000,
      cnssDeduction: 6000,
      cnss_employee_cents: 600000,
      cnsDeduction: 2000,
      cns_employee_cents: 200000,
      other_tax_employee_cents: 150000, // 1,500 HTG custom insurance employee
      manual_deductions_cents: 250000, // 2,500 HTG manual deduction
      advancesTreated: 3000,
      debts_deduction_cents: 300000,
      netPaid: 85000, // 100,000 - 6,000 - 2,000 - 1,500 - 2,500 - 3,000
      net_salary_cents: 8500000,
      onaEmployer: 6000,
      cnss_employer_cents: 600000,
      ofatmaEmployer: 3000,
      cns_employer_cents: 300000,
      // Only employer_deductions_cents set (legacy field alignment) including 2,500 HTG extra employer insurance
      employer_contributions_cents: undefined,
      employer_deductions_cents: 1150000
    } as any;

    const { transactions, journalEntry } = createPayrollJournalEntry(
      BASE_CYCLE,
      [complexRecord],
      BIZ,
      { uid: "uid_checker" },
      { isAccrualOnly: true }
    );

    expect(journalEntry.isBalanced).toBe(true);
    expect(journalEntry.totalDebitCents).toBe(10000000 + 1150000);
    expect(journalEntry.totalCreditCents).toBe(10000000 + 1150000);

    // Verify dedicated balanced legs exist
    expect(transactions.find((t) => t.id.endsWith("_other_taxes"))?.amount_cents).toBe(150000);
    expect(transactions.find((t) => t.id.endsWith("_manual_deductions"))?.amount_cents).toBe(250000);
    expect(transactions.find((t) => t.id.endsWith("_other_employer_taxes"))?.amount_cents).toBe(250000);

    // Verify real branch/department used (no hardcoded MAIN/operations)
    for (const tx of transactions) {
      expect(tx.branchId).toBe("br_pap");
      expect(tx.departmentId).toBe("dept_sales");
      expect(tx.branchId).not.toBe("MAIN");
      expect(tx.departmentId).not.toBe("operations");
    }
  });

  it("9. Reversal JournalEntry emits BOTH debit AND credit lines for every reversed transaction", () => {
    const { transactions: origTxs } = createPayrollJournalEntry(
      BASE_CYCLE,
      [BASE_RECORD],
      BIZ,
      { uid: "uid_checker" },
      { isAccrualOnly: true }
    );
    const { transactions: revTxs, journalEntry: revJe } = AccountingEngine.createPayrollReversalJournalEntry(
      { ...BASE_CYCLE, status: "SEALED" },
      [{ ...BASE_RECORD, status: "SEALED" }],
      BIZ,
      { uid: "uid_reverser" },
      "Correction comptable",
      origTxs
    );

    expect(revJe.isBalanced).toBe(true);
    expect(revJe.lines.length).toBe(revTxs.length * 2);
    const debitLines = revJe.lines.filter((l) => l.debitCents > 0);
    const creditLines = revJe.lines.filter((l) => l.creditCents > 0);
    expect(debitLines.length).toBe(revTxs.length);
    expect(creditLines.length).toBe(revTxs.length);
    expect(debitLines.reduce((s, l) => s + l.debitCents, 0)).toBe(creditLines.reduce((s, l) => s + l.creditCents, 0));
  });

  it("10. SEALED is NEVER treated as PAID: sealing credits 2100_PAYROLL_CLEARING (never 1010_BANK) and PayrollCashAdapter ignores SEALED", async () => {
    const adminDb = createStrictInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p02a_01", { ...BASE_CYCLE });
    adminDb.store.set("payroll_records/rec_p02a_01", { ...BASE_RECORD });
    const snapId = buildAuthoritativeSnapshotId(BIZ, "cyc_p02a_01");
    adminDb.store.set(`${AUTHORITATIVE_SNAPSHOT_COLLECTION}/${snapId}`, {
      id: snapId, business_id: BIZ, businessId: BIZ,
      payroll_cycle_id: "cyc_p02a_01", cycleId: "cyc_p02a_01",
      startDate: BASE_CYCLE.startDate, endDate: BASE_CYCLE.endDate, currency: "HTG",
      recordsCount: 1, recordIds: ["rec_p02a_01"],
      hashVersion: "v2",
      integrityHash: computeAuthoritativeSnapshotHash({ businessId: BIZ, cycleId: "cyc_p02a_01", startDate: BASE_CYCLE.startDate, endDate: BASE_CYCLE.endDate, currency: "HTG", cycle: BASE_CYCLE, records: [BASE_RECORD] }),
      authoritative: true, immutable: true, source: "SERVER_ADMIN_SDK", createdBy: "uid_maker_1", createdAt: "2026-12-15T00:00:00.000Z"
    });

    const sealRes = await PayrollSealingAdminService.sealPayrollCycle({
      adminDb,
      actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
      cycleId: "cyc_p02a_01",
      idempotencyKey: "idem_sealed_accrual",
      body: { businessId: BIZ }
    });

    const netTx = sealRes.ledgerTransactions.find((t) => t.id.endsWith("_net"));
    expect(netTx).toBeDefined();
    expect(netTx!.credit_account).toBe("2100_PAYROLL_CLEARING");
    expect(sealRes.ledgerTransactions.some((t) => t.credit_account === "1010_BANK")).toBe(false);

    // PayrollCashAdapter MUST ignore SEALED cycle/record
    const sealedCashRes = PayrollCashAdapter.adaptRecord(
      { ...BASE_RECORD, status: "SEALED" },
      { cycle: { ...sealRes.cycle, status: "SEALED", effectiveAccountingDate: "2026-12-15" } }
    );
    expect(sealedCashRes.status).toBe("IGNORED");

    // PayrollCashAdapter accepts ONLY explicitly PAID record/cycle with disbursement date
    const paidCashRes = PayrollCashAdapter.adaptRecord(
      { ...BASE_RECORD, status: "PAID", paidAt: "2026-12-16T10:00:00Z" } as any,
      { cycle: { ...sealRes.cycle, status: "PAID", disbursedAt: "2026-12-16T10:00:00Z" } }
    );
    expect(paidCashRes.status).toBe("VALID");
    expect(paidCashRes.movement?.amountCents).toBe(1840000);
  });

  it("11 & 12. Idempotent sealing replay creates zero duplicate writes and transaction abort leaves zero partial writes", async () => {
    const adminDb = createStrictInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p02a_01", { ...BASE_CYCLE });
    adminDb.store.set("payroll_records/rec_p02a_01", { ...BASE_RECORD });
    const snapId = buildAuthoritativeSnapshotId(BIZ, "cyc_p02a_01");
    adminDb.store.set(`${AUTHORITATIVE_SNAPSHOT_COLLECTION}/${snapId}`, {
      id: snapId, business_id: BIZ, businessId: BIZ,
      payroll_cycle_id: "cyc_p02a_01", cycleId: "cyc_p02a_01",
      startDate: BASE_CYCLE.startDate, endDate: BASE_CYCLE.endDate, currency: "HTG",
      recordsCount: 1, recordIds: ["rec_p02a_01"],
      hashVersion: "v2",
      integrityHash: computeAuthoritativeSnapshotHash({ businessId: BIZ, cycleId: "cyc_p02a_01", startDate: BASE_CYCLE.startDate, endDate: BASE_CYCLE.endDate, currency: "HTG", cycle: BASE_CYCLE, records: [BASE_RECORD] }),
      authoritative: true, immutable: true, source: "SERVER_ADMIN_SDK", createdBy: "uid_maker_1", createdAt: "2026-12-15T00:00:00.000Z"
    });

    const first = await PayrollSealingAdminService.sealPayrollCycle({
      adminDb,
      actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
      cycleId: "cyc_p02a_01",
      idempotencyKey: "idem_replay_01",
      body: { businessId: BIZ }
    });
    const keysAfterFirst = adminDb.store.size;

    const second = await PayrollSealingAdminService.sealPayrollCycle({
      adminDb,
      actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
      cycleId: "cyc_p02a_01",
      idempotencyKey: "idem_replay_01",
      body: { businessId: BIZ }
    });
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(adminDb.store.size).toBe(keysAfterFirst);

    // Partial failure rollback check
    const failDb = createStrictInMemoryAdminDb({ failGlWrite: true });
    failDb.store.set("payroll_cycles/cyc_p02a_01", { ...BASE_CYCLE });
    failDb.store.set("payroll_records/rec_p02a_01", { ...BASE_RECORD });
    failDb.store.set(`${AUTHORITATIVE_SNAPSHOT_COLLECTION}/${snapId}`, {
      id: snapId, business_id: BIZ, businessId: BIZ,
      payroll_cycle_id: "cyc_p02a_01", cycleId: "cyc_p02a_01",
      startDate: BASE_CYCLE.startDate, endDate: BASE_CYCLE.endDate, currency: "HTG",
      recordsCount: 1, recordIds: ["rec_p02a_01"],
      hashVersion: "v2",
      integrityHash: computeAuthoritativeSnapshotHash({ businessId: BIZ, cycleId: "cyc_p02a_01", startDate: BASE_CYCLE.startDate, endDate: BASE_CYCLE.endDate, currency: "HTG", cycle: BASE_CYCLE, records: [BASE_RECORD] }),
      authoritative: true, immutable: true, source: "SERVER_ADMIN_SDK", createdBy: "uid_maker_1", createdAt: "2026-12-15T00:00:00.000Z"
    });

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb: failDb,
        actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
        cycleId: "cyc_p02a_01",
        idempotencyKey: "idem_abort_01",
        body: { businessId: BIZ }
      })
    ).rejects.toThrow("SIMULATED_GL_ABORT");

    expect(failDb.store.get("payroll_cycles/cyc_p02a_01")?.status).toBe("CALCULATED");
    expect(Array.from(failDb.store.keys()).filter((k) => k.startsWith("ledger_transactions/"))).toHaveLength(0);
    expect(Array.from(failDb.store.keys()).filter((k) => k.startsWith("payslips/"))).toHaveLength(0);
  });
});
