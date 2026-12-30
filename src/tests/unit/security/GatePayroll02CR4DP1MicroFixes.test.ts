import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  createPayrollJournalEntry,
  resolveJournalCanonicalCents,
} from "../../../services/accounting/PayrollJournalBuilder";
import { createPayrollReversalJournalEntry } from "../../../services/AccountingEngine";
import {
  buildHydratedPayrollPolicyFormValues,
  resolveInitialPayrollPoliciesFormValues,
  buildPostSaveMergedSettings,
} from "../../../components/admin/settings/sections/PayrollPoliciesSection";
import { PayrollReversalAdminService } from "../../../domains/payroll/services/PayrollReversalAdminService";

function createReversalDb(seed: Record<string, Record<string, any>> = {}) {
  const store: Record<string, Record<string, any>> = {};
  for (const [col, docs] of Object.entries(seed)) {
    store[col] = {};
    for (const [id, data] of Object.entries(docs)) {
      store[col][id] = JSON.parse(JSON.stringify(data));
    }
  }
  const getField = (obj: any, field: string) =>
    field.includes(".") ? field.split(".").reduce((a, p) => (a ? a[p] : undefined), obj) : obj?.[field];

  const makeDocRef = (col: string, id: string) => ({
    id,
    path: `${col}/${id}`,
    __col: col,
    __id: id,
    async get() {
      const data = store[col]?.[id];
      return { exists: Boolean(data), id, data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined) };
    },
  });

  const makeQuery = (col: string, filters: Array<{ field: string; val: any }> = [], maxLimit?: number) => ({
    __isQuery: true,
    where(field: string, _op: string, val: any) {
      return makeQuery(col, [...filters, { field, val }], maxLimit);
    },
    limit(n: number) {
      return makeQuery(col, filters, n);
    },
    async get() {
      let entries = Object.entries(store[col] || {}).filter(([, data]) =>
        filters.every((f) => getField(data, f.field) === f.val)
      );
      if (typeof maxLimit === "number") entries = entries.slice(0, maxLimit);
      return {
        docs: entries.map(([id, data]) => ({
          id,
          ref: makeDocRef(col, id),
          data: () => JSON.parse(JSON.stringify(data)),
        })),
        empty: entries.length === 0,
        size: entries.length,
      };
    },
  });

  return {
    store,
    collection(col: string) {
      return {
        doc: (id: string) => makeDocRef(col, id),
        where: (field: string, _op: string, val: any) => makeQuery(col, [{ field, val }]),
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const staged: Array<{ col: string; id: string; data: any; merge?: boolean }> = [];
      const tx = {
        get: async (target: any) => target.get(),
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          staged.push({ col: ref.__col, id: ref.__id, data: JSON.parse(JSON.stringify(data)), merge: opts?.merge });
        },
        update: (ref: any, patch: any) => {
          staged.push({ col: ref.__col, id: ref.__id, data: JSON.parse(JSON.stringify(patch)), merge: true });
        },
      };
      const res = await fn(tx);
      for (const op of staged) {
        if (!store[op.col]) store[op.col] = {};
        store[op.col][op.id] = op.merge
          ? { ...(store[op.col][op.id] || {}), ...op.data }
          : op.data;
      }
      return res;
    },
  };
}

const BIZ = "biz_r4d";
const CYCLE_ID = "cyc_r4d_01";

function makeCycle(overrides: Record<string, any> = {}): any {
  return {
    id: CYCLE_ID,
    business_id: BIZ,
    businessId: BIZ,
    branchId: "br_pap",
    cycleName: "Paie R4-D",
    label: "Paie R4-D",
    startDate: "2026-10-01",
    endDate: "2026-10-15",
    effectiveAccountingDate: "2026-10-15",
    currency: "HTG",
    status: "SEALED",
    createdBy: "uid_maker_1",
    generated_by: "uid_maker_1",
    sealedByUid: "uid_sealer_1",
    ...overrides,
  };
}

function makeRecord(idx = 1, overrides: Record<string, any> = {}): any {
  return {
    id: `rec_r4d_${idx}`,
    payroll_cycle_id: CYCLE_ID,
    cycleId: CYCLE_ID,
    business_id: BIZ,
    businessId: BIZ,
    branch_id: "br_pap",
    employeeId: `emp_r4d_${idx}`,
    employeeName: `Employe ${idx}`,
    currency: "HTG",
    gross_salary_cents: 2000000,
    grossSalary: 20000,
    cnss_employee_cents: 120000,
    cnssDeduction: 1200,
    cns_employee_cents: 40000,
    cnsDeduction: 400,
    cnss_employer_cents: 120000,
    cns_employer_cents: 60000,
    employer_contributions_cents: 180000,
    debts_deduction_cents: 0,
    manual_deductions_cents: 0,
    net_salary_cents: 1840000,
    netPaid: 18400,
    status: "SEALED",
    ...overrides,
  };
}

describe("PAYROLL-02C-R4-D — Three P1 Micro-Fixes", () => {
  const originalHmac = process.env.FORENSIC_HMAC_SECRET_V2;

  beforeEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_r4d_forensic_hmac_secret_v2_min_32_bytes";
  });

  afterEach(() => {
    if (originalHmac === undefined) delete process.env.FORENSIC_HMAC_SECRET_V2;
    else process.env.FORENSIC_HMAC_SECRET_V2 = originalHmac;
  });

  // =========================================================================
  // P1-1 — PayrollJournalBuilder strict canonical cents normalization
  // =========================================================================
  describe("P1-1: PayrollJournalBuilder canonical cents normalization & reversal fallback integrity", () => {
    it("accepts valid _cents, valid legacy fallback, equal aliases, and zero when both absent", () => {
      expect(resolveJournalCanonicalCents(150000, undefined, "gross")).toBe(150000);
      expect(resolveJournalCanonicalCents(undefined, 1500, "gross")).toBe(150000);
      expect(resolveJournalCanonicalCents(150000, 1500, "gross")).toBe(150000);
      expect(resolveJournalCanonicalCents(undefined, undefined, "gross")).toBe(0);
    });

    it("rejects diverging aliases, NaN, Infinity, -Infinity, malformed strings, and disallowed negatives", () => {
      expect(() => resolveJournalCanonicalCents(2000000, 19000, "gross")).toThrow("CONFLICTING_AMOUNT_ALIASES");
      expect(() => resolveJournalCanonicalCents(Number.NaN, 20000, "gross")).toThrow("INVALID_PAYROLL_AMOUNT");
      expect(() => resolveJournalCanonicalCents(Number.POSITIVE_INFINITY, undefined, "gross")).toThrow("INVALID_PAYROLL_AMOUNT");
      expect(() => resolveJournalCanonicalCents(Number.NEGATIVE_INFINITY, undefined, "gross")).toThrow("INVALID_PAYROLL_AMOUNT");
      expect(() => resolveJournalCanonicalCents("12abc", undefined, "gross")).toThrow("INVALID_PAYROLL_AMOUNT");
      expect(() => resolveJournalCanonicalCents(-500, undefined, "gross")).toThrow("INVALID_PAYROLL_AMOUNT");
    });

    it("propagates strict validation to AccountingEngine.createPayrollReversalJournalEntry fallback when no original GL exists", () => {
      const cycle = makeCycle();
      // Valid record -> balanced journal & reversal
      const validJournal = createPayrollJournalEntry(cycle, [makeRecord(1)], BIZ, { uid: "u_1" }, { isAccrualOnly: true });
      expect(validJournal.journalEntry.isBalanced).toBe(true);

      const validRev = createPayrollReversalJournalEntry(cycle, [makeRecord(1)], BIZ, { uid: "u_owner" }, "Test", []);
      expect(validRev.transactions.length).toBeGreaterThan(0);

      // Diverging alias in record -> fallback reversal MUST fail closed (never silently coerce)
      const badRec = makeRecord(1, { gross_salary_cents: 2000000, grossSalary: 15000 });
      expect(() =>
        createPayrollReversalJournalEntry(cycle, [badRec], BIZ, { uid: "u_owner" }, "Test", [])
      ).toThrow("CONFLICTING_AMOUNT_ALIASES");

      // NaN in record -> fallback reversal MUST fail closed
      const nanRec = makeRecord(1, { cnss_employee_cents: Number.NaN });
      expect(() =>
        createPayrollReversalJournalEntry(cycle, [nanRec], BIZ, { uid: "u_owner" }, "Test", [])
      ).toThrow("INVALID_PAYROLL_AMOUNT");
    });

    it("R4-F (P1-1): validates additionalContributions.employeeAmount & employerAmount (positive/zero allowed, negative/NaN/Infinity/malformed rejected)", () => {
      const cycle = makeCycle();

      // 1 & 2. Positive & zero employeeAmount and employerAmount accepted
      const recPositive = makeRecord(1, {
        gross_salary_cents: 2000000,
        grossSalary: 20000,
        cnss_employee_cents: 120000,
        cnssDeduction: 1200,
        cns_employee_cents: 40000,
        cnsDeduction: 400,
        net_salary_cents: 1825000,
        netPaid: 18250,
        employer_contributions_cents: undefined,
        additionalContributions: [
          { label: "Tax A", employeeAmount: 150, employerAmount: 250 },
          { label: "Tax Zero", employeeAmount: 0, employerAmount: 0 },
        ],
      });
      const jPos = createPayrollJournalEntry(cycle, [recPositive], BIZ, { uid: "u_1" }, { isAccrualOnly: true });
      expect(jPos.journalEntry.isBalanced).toBe(true);
      const otherEmpTx = jPos.transactions.find((t) => t.id.endsWith("_other_taxes"));
      const otherEmprTx = jPos.transactions.find((t) => t.id.endsWith("_other_employer_taxes"));
      expect(otherEmpTx?.amount_cents).toBe(15000);
      expect(otherEmprTx?.amount_cents).toBe(25000);

      // 3. Negative employeeAmount rejected (never silently coerced to 0)
      expect(() =>
        createPayrollJournalEntry(
          cycle,
          [makeRecord(1, { additionalContributions: [{ label: "NegEmp", employeeAmount: -50, employerAmount: 0 }] })],
          BIZ,
          { uid: "u_1" },
          { isAccrualOnly: true }
        )
      ).toThrow("INVALID_PAYROLL_AMOUNT");

      // 4. Negative employerAmount rejected
      expect(() =>
        createPayrollJournalEntry(
          cycle,
          [makeRecord(1, { additionalContributions: [{ label: "NegEmpr", employeeAmount: 0, employerAmount: -10 }] })],
          BIZ,
          { uid: "u_1" },
          { isAccrualOnly: true }
        )
      ).toThrow("INVALID_PAYROLL_AMOUNT");

      // 5. NaN, Infinity, -Infinity, malformed string rejected on both fields
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "42xyz"]) {
        expect(() =>
          createPayrollJournalEntry(
            cycle,
            [makeRecord(1, { additionalContributions: [{ label: "BadEmp", employeeAmount: bad, employerAmount: 0 }] })],
            BIZ,
            { uid: "u_1" },
            { isAccrualOnly: true }
          )
        ).toThrow("INVALID_PAYROLL_AMOUNT");

        expect(() =>
          createPayrollJournalEntry(
            cycle,
            [makeRecord(1, { additionalContributions: [{ label: "BadEmpr", employeeAmount: 0, employerAmount: bad }] })],
            BIZ,
            { uid: "u_1" },
            { isAccrualOnly: true }
          )
        ).toThrow("INVALID_PAYROLL_AMOUNT");
      }
    });
  });

  // =========================================================================
  // P1-2 — PayrollPoliciesSection operational config reload hydration
  // =========================================================================
  describe("P1-2: PayrollPoliciesSection buildHydratedPayrollPolicyFormValues preserves validated operational config", () => {
    const serverTaxPolicy = {
      frequency: "BIWEEKLY",
      currency: "HTG",
      standardHoursPerCycle: 96,
      overtime: { normalRate: 1.5, holidayRate: 2.0 },
      penalties: { lateFixedCents: 0, absencePerDayCents: 0 },
      attendance: { excludeWithoutRecords: true },
      socialContributions: {
        enabled: true,
        cnssOna: { employeeRate: 0.06, employerRate: 0.06 },
        ofatmaCns: { employeeRate: 0.02, employerRate: 0.03 },
      },
    };

    it("preserves all 7 validated operational settings on initial load & post-save reload without affecting tax policy", () => {
      const settingsWithOp = {
        business_id: BIZ,
        payroll_operational_config: {
          frequency: "MONTHLY",
          standard_hours: 173,
          ot_rate_normal: 1.75,
          ot_rate_holiday: 2.5,
          late_penalty_cents: 25000,
          absence_penalty_cents: 50000,
          require_attendance_for_payroll: false,
          // Injected tax key MUST NOT override serverTaxPolicy
          enable_social_taxes: false,
        },
      };

      const hydrated = buildHydratedPayrollPolicyFormValues(serverTaxPolicy, settingsWithOp, BIZ);
      expect(hydrated.frequency).toBe("MONTHLY");
      expect(hydrated.standard_hours).toBe(173);
      expect(hydrated.ot_rate_normal).toBe(1.75);
      expect(hydrated.ot_rate_holiday).toBe(2.5);
      expect(hydrated.late_penalty_cents).toBe(25000);
      expect(hydrated.absence_penalty_cents).toBe(50000);
      expect(hydrated.require_attendance_for_payroll).toBe(false);
      // Tax policy remains strictly authoritative from serverTaxPolicy
      expect(hydrated.enable_social_taxes).toBe(true);
      expect(hydrated.tax_cnss_employee).toBe(6);
      expect(hydrated.tax_cns_employer).toBe(3);
    });

    it("handles absent config, incomplete config, and invalid operational config (falls back safely to policy defaults)", () => {
      // Absent operational config -> policy defaults
      const absent = buildHydratedPayrollPolicyFormValues(serverTaxPolicy, { business_id: BIZ }, BIZ);
      expect(absent.frequency).toBe("BIWEEKLY");
      expect(absent.standard_hours).toBe(96);
      expect(absent.require_attendance_for_payroll).toBe(true);

      // Incomplete operational config (only 2 fields set) -> merges cleanly with defaults
      const partial = buildHydratedPayrollPolicyFormValues(
        serverTaxPolicy,
        { business_id: BIZ, payroll_operational_config: { frequency: "WEEKLY", standard_hours: 40 } },
        BIZ
      );
      expect(partial.frequency).toBe("WEEKLY");
      expect(partial.standard_hours).toBe(40);
      expect(partial.ot_rate_normal).toBe(1.5);
      expect(partial.require_attendance_for_payroll).toBe(true);

      // Invalid operational config (negative standard_hours) -> rejected by resolveValidatedOperationalConfig -> safe defaults
      const invalid = buildHydratedPayrollPolicyFormValues(
        serverTaxPolicy,
        { business_id: BIZ, payroll_operational_config: { standard_hours: -50, frequency: "MONTHLY" } },
        BIZ
      );
      expect(invalid.standard_hours).toBe(96);
      expect(invalid.frequency).toBe("BIWEEKLY");

      // Wrong tenant operational config -> rejected -> safe defaults
      const wrongTenant = buildHydratedPayrollPolicyFormValues(
        serverTaxPolicy,
        { business_id: "biz_foreign", payroll_operational_config: { frequency: "MONTHLY", standard_hours: 160 } },
        BIZ
      );
      expect(wrongTenant.frequency).toBe("BIWEEKLY");
      expect(wrongTenant.standard_hours).toBe(96);
    });

    it("R4-F (P1-2): preserves all 7 operational settings through initial hydration (with/without localStorage cache), immediate post-save merge, and reload", () => {
      const staleCachedPolicy = {
        businessId: BIZ,
        frequency: "BIWEEKLY",
        standardHoursPerCycle: 96,
        overtime: { normalRate: 1.5, holidayRate: 2.0 },
        penalties: { lateFixedCents: 0, absencePerDayCents: 0 },
        attendance: { excludeWithoutRecords: true },
        socialContributions: {
          enabled: true,
          cnssOna: { employeeRate: 0.06, employerRate: 0.06 },
          ofatmaCns: { employeeRate: 0.02, employerRate: 0.03 },
        },
      };

      const fakeStorage = {
        map: new Map<string, string>([[`finops_payroll_policy_${BIZ}`, JSON.stringify(staleCachedPolicy)]]),
        getItem(k: string) {
          return this.map.get(k) ?? null;
        },
      };

      const oldSettings = {
        business_id: BIZ,
        payroll_operational_config: {
          frequency: "WEEKLY",
          standard_hours: 44,
          ot_rate_normal: 1.6,
          ot_rate_holiday: 2.25,
          late_penalty_cents: 10000,
          absence_penalty_cents: 20000,
          require_attendance_for_payroll: false,
        },
      };

      // 1. Initial hydration WITH cached policy in localStorage: valid payroll_operational_config wins over stale cache
      const initWithCache = resolveInitialPayrollPoliciesFormValues(BIZ, oldSettings, fakeStorage);
      expect(initWithCache.frequency).toBe("WEEKLY");
      expect(initWithCache.standard_hours).toBe(44);
      expect(initWithCache.ot_rate_normal).toBe(1.6);
      expect(initWithCache.ot_rate_holiday).toBe(2.25);
      expect(initWithCache.late_penalty_cents).toBe(10000);
      expect(initWithCache.absence_penalty_cents).toBe(20000);
      expect(initWithCache.require_attendance_for_payroll).toBe(false);

      // 2. Initial hydration WITHOUT cached policy in localStorage: still validates & preserves all 7 params
      const emptyStorage = { getItem: () => null };
      const initNoCache = resolveInitialPayrollPoliciesFormValues(BIZ, oldSettings, emptyStorage);
      expect(initNoCache.frequency).toBe("WEEKLY");
      expect(initNoCache.standard_hours).toBe(44);
      expect(initNoCache.require_attendance_for_payroll).toBe(false);

      // 3. Initial hydration with foreign-tenant or invalid operational config: rejected fail-safe
      const initForeign = resolveInitialPayrollPoliciesFormValues(
        BIZ,
        { business_id: "biz_other_tenant", payroll_operational_config: { frequency: "MONTHLY", standard_hours: 180 } },
        emptyStorage
      );
      expect(initForeign.frequency).toBe("BIWEEKLY");
      expect(initForeign.standard_hours).toBe(96);

      // 4. Post-save merge (onSubmit -> buildPostSaveMergedSettings -> applyPolicyToForm):
      //    Immediately reflects the 7 newly saved settings (does NOT snap back to stale oldSettings!)
      const newlySavedOpConfig = {
        frequency: "MONTHLY",
        standard_hours: 173,
        ot_rate_normal: 1.8,
        ot_rate_holiday: 2.5,
        late_penalty_cents: 30000,
        absence_penalty_cents: 60000,
        require_attendance_for_payroll: true,
      };
      const mergedAfterSave = buildPostSaveMergedSettings(oldSettings, BIZ, newlySavedOpConfig, {
        require_attendance_for_payroll: true,
      });
      const immediateForm = buildHydratedPayrollPolicyFormValues(serverTaxPolicy, mergedAfterSave, BIZ);
      expect(immediateForm.frequency).toBe("MONTHLY");
      expect(immediateForm.standard_hours).toBe(173);
      expect(immediateForm.ot_rate_normal).toBe(1.8);
      expect(immediateForm.ot_rate_holiday).toBe(2.5);
      expect(immediateForm.late_penalty_cents).toBe(30000);
      expect(immediateForm.absence_penalty_cents).toBe(60000);
      expect(immediateForm.require_attendance_for_payroll).toBe(true);

      // 5. Reload after save (even with stale localStorage cache): preserves all 7 newly saved settings
      const reloadedForm = resolveInitialPayrollPoliciesFormValues(BIZ, mergedAfterSave, fakeStorage);
      expect(reloadedForm.frequency).toBe("MONTHLY");
      expect(reloadedForm.standard_hours).toBe(173);
      expect(reloadedForm.ot_rate_normal).toBe(1.8);
      expect(reloadedForm.ot_rate_holiday).toBe(2.5);
      expect(reloadedForm.late_penalty_cents).toBe(30000);
      expect(reloadedForm.absence_penalty_cents).toBe(60000);
      expect(reloadedForm.require_attendance_for_payroll).toBe(true);
    });
  });

  // =========================================================================
  // P1-3 — PayrollReversalAdminService GL suffixes & accurate <= 480 guard
  // =========================================================================
  describe("P1-3: PayrollReversalAdminService aligned GL suffixes & disbursed SEALED <= 480 capacity guard", () => {
    it("discovers all 5 corrected GL suffixes (other_taxes, adv, ona_employer, ofatma_employer, other_employer_taxes) via deterministic doc lookup", async () => {
      // Seed GL docs WITHOUT top-level payroll_cycle_id and WITHOUT metadata.cycleId
      // so they are ONLY found if deterministicGlSuffixes matches PayrollJournalBuilder 1:1!
      const suffixesAndAccounts: Array<[string, string, string]> = [
        ["other_taxes", "5100_PAYROLL_EXPENSE", "2120_OTHER_TAXES_PAYABLE"],
        ["adv", "5100_PAYROLL_EXPENSE", "1200_EMPLOYEE_ADVANCES"],
        ["ona_employer", "5110_EMPLOYER_TAX_EXPENSE", "2100_ONA_TAXES_PAYABLE"],
        ["ofatma_employer", "5110_EMPLOYER_TAX_EXPENSE", "2110_OFATMA_TAXES_PAYABLE"],
        ["other_employer_taxes", "5110_EMPLOYER_TAX_EXPENSE", "2120_OTHER_TAXES_PAYABLE"],
      ];
      const glSeed: Record<string, any> = {};
      for (const [suf, dr, cr] of suffixesAndAccounts) {
        glSeed[`tx_pay_${CYCLE_ID}_${suf}`] = {
          id: `tx_pay_${CYCLE_ID}_${suf}`,
          business_id: BIZ,
          amount: 500,
          amount_cents: 50000,
          debit_account: dr,
          credit_account: cr,
          currency: "HTG",
          date: "2026-10-15",
          type: "PAYROLL",
          status: "POSTED",
        };
      }

      const db = createReversalDb({
        payroll_cycles: { [CYCLE_ID]: makeCycle() },
        payroll_records: { rec_r4d_1: makeRecord(1) },
        ledger_transactions: glSeed,
      });

      const res = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: db,
        actor: { uid: "uid_owner_reverser", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
        cycleId: CYCLE_ID,
        idempotencyKey: "idem_r4d_suffixes_1",
        body: { businessId: BIZ, reason: "Vérification des 5 suffixes GL corrigés" },
      });

      const revByOrigId = new Map(
        res.reversalTransactions.map((t: any) => [t.metadata?.reversalOfTxId, t])
      );
      for (const [suf, dr, cr] of suffixesAndAccounts) {
        const revTx = revByOrigId.get(`tx_pay_${CYCLE_ID}_${suf}`);
        expect(revTx, `Missing deterministic GL suffix: ${suf}`).toBeDefined();
        expect(revTx.debit_account).toBe(cr);
        expect(revTx.credit_account).toBe(dr);
      }
    });

    it("distinguishes undisbursed SEALED vs disbursed SEALED at exact 480 boundary and fails closed at 481+", async () => {
      const actor: any = { uid: "uid_owner_reverser", role: "OWNER", business_id: BIZ, isSuperAdmin: false };

      // 1. Undisbursed SEALED cycle with 250 records: writes = 2 + 250 + 0 + 0 + 0 + 2 = 254 <= 480 -> ALLOWED
      const rec250: Record<string, any> = {};
      for (let i = 1; i <= 250; i++) rec250[`rec_${i}`] = makeRecord(i);
      const dbUndisbursed = createReversalDb({
        payroll_cycles: { [CYCLE_ID]: makeCycle({ startDate: "", endDate: "" }) },
        payroll_records: rec250,
      });
      const resUndisb = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: dbUndisbursed,
        actor,
        cycleId: CYCLE_ID,
        idempotencyKey: "idem_r4d_undisb_250",
        body: { businessId: BIZ, reason: "Cycle SEALED non décaissé 250 bulletins" },
      });
      expect(resUndisb.reversalRecords).toHaveLength(250);

      // 2. Disbursed SEALED cycle (disbursementStatus: DISBURSED) with 238 records:
      //    writes = 2 + 238 + 0 + 238 (recovery proposals) + 0 + 2 = 480 (exact boundary) -> ALLOWED
      const rec238: Record<string, any> = {};
      for (let i = 1; i <= 238; i++) rec238[`rec_${i}`] = makeRecord(i);
      const dbExact480 = createReversalDb({
        payroll_cycles: { [CYCLE_ID]: makeCycle({ startDate: "", endDate: "", disbursementStatus: "DISBURSED" }) },
        payroll_records: rec238,
      });
      const res480 = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: dbExact480,
        actor,
        cycleId: CYCLE_ID,
        idempotencyKey: "idem_r4d_exact_480",
        body: { businessId: BIZ, reason: "Cycle SEALED décaissé exactement 480 écritures" },
      });
      expect(res480.reversalRecords).toHaveLength(238);

      // 3. Disbursed SEALED cycle with existing 1010_BANK settlement GL tx + 238 records:
      //    writes = 2 + 238 + 1 (settlement GL) + 238 (recovery proposals) + 0 + 2 = 481 > 480 -> REJECTED fail-closed
      const dbOver480Settlement = createReversalDb({
        payroll_cycles: { [CYCLE_ID]: makeCycle({ startDate: "", endDate: "" }) },
        payroll_records: rec238,
        ledger_transactions: {
          [`tx_pay_${CYCLE_ID}_net`]: {
            id: `tx_pay_${CYCLE_ID}_net`,
            business_id: BIZ,
            payroll_cycle_id: CYCLE_ID,
            amount: 18400,
            amount_cents: 1840000,
            debit_account: "2100_PAYROLL_CLEARING",
            credit_account: "1010_BANK",
            category: "SETTLEMENT",
            metadata: { cycleId: CYCLE_ID, component: "SALARY_SETTLEMENT" },
          },
        },
      });
      let errSettlement: any = null;
      try {
        await PayrollReversalAdminService.reversePayrollCycle({
          adminDb: dbOver480Settlement,
          actor,
          cycleId: CYCLE_ID,
          idempotencyKey: "idem_r4d_over_480_settle",
          body: { businessId: BIZ, reason: "Test dépassement 481 écritures avec settlement" },
        });
      } catch (e) {
        errSettlement = e;
      }
      expect(errSettlement?.code).toBe("PAYROLL_REVERSAL_TX_LIMIT_EXCEEDED");
      expect(dbOver480Settlement.store.payroll_cycles[CYCLE_ID].isReversed).toBeUndefined();
    });
  });
});
