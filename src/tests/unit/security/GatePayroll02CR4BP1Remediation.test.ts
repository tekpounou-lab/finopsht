import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import http from "http";

// ---------------------------------------------------------------------------
// Minimal External-I/O Isolation for REAL approvalRouter + REAL Middlewares
// Only Firebase Admin I/O (`getAdminFirestore`, `getAdminAuth`), session/device/entitlement
// backing stores are isolated; ALL routes, Zod schemas, `authenticateToken`,
// `requireRecentReauth(300)`, `requirePayrollApprovalEntitlement`, `ServerApprovalGateway`,
// and `isSnapshotOrIntegrityConflict` execute REAL production code.
// ---------------------------------------------------------------------------
const mocks = vi.hoisted(() => ({
  adminDb: null as any,
  verifyIdToken: vi.fn(),
  validateUniqueSession: vi.fn(),
  validateTrustedDevice: vi.fn(),
  enforceEntitlement: vi.fn(),
}));

vi.mock("../../../lib/firebaseAdmin", () => ({
  getAdminFirestore: () => mocks.adminDb,
  getAdminAuth: () => ({ verifyIdToken: mocks.verifyIdToken }),
}));

vi.mock("../../../domains/security/uniqueSessionMiddleware", () => ({
  requireActiveUniqueSession: (req: any, res: any, next: any) =>
    mocks.validateUniqueSession(req, res, next),
}));

vi.mock("../../../domains/security/trustedDeviceMiddleware", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    // Keep REAL `requireRecentReauth` from production! Only isolate trusted device store lookup.
    requireTrustedOperationalDevice: (req: any, res: any, next: any) =>
      mocks.validateTrustedDevice(req, res, next),
  };
});

vi.mock("../../../services/billing/ServerEntitlementGuard", () => ({
  enforceServerModuleEntitlement: (...args: any[]) => mocks.enforceEntitlement(...args),
}));

import { approvalRouter } from "../../../modules/workflow/approval/serverApprovalRoutes";
import {
  AUTHORITATIVE_SNAPSHOT_COLLECTION,
  AUTHORITATIVE_SNAPSHOT_HASH_VERSION,
  buildAuthoritativeSnapshotId,
  computeAuthoritativeSnapshotHash,
  resolveCanonicalCents,
  resolveCanonicalTaxPolicySnapshot,
  PayrollSnapshotAdminService,
} from "../../../domains/payroll/services/PayrollSnapshotAdminService";
import { PayrollSealingAdminService } from "../../../domains/payroll/services/PayrollSealingAdminService";
import { PayrollReversalAdminService } from "../../../domains/payroll/services/PayrollReversalAdminService";
import { EmployeeReceivableAdminService } from "../../../domains/payroll/services/EmployeeReceivableAdminService";
import { resolveValidatedOperationalConfig } from "../../../services/payroll/PayrollPolicyResolver";

function createTransactionalDb(seed: Record<string, Record<string, any>> = {}) {
  const store: Record<string, Record<string, any>> = {};
  for (const [col, docs] of Object.entries(seed)) {
    store[col] = {};
    for (const [id, data] of Object.entries(docs)) {
      store[col][id] = JSON.parse(JSON.stringify(data));
    }
  }

  const getField = (obj: any, field: string) => {
    if (!field.includes(".")) return obj?.[field];
    return field.split(".").reduce((acc, part) => (acc ? acc[part] : undefined), obj);
  };

  const makeDocRef = (col: string, id: string) => ({
    id,
    path: `${col}/${id}`,
    __col: col,
    __id: id,
    async get() {
      const data = store[col]?.[id];
      return { exists: Boolean(data), id, data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined) };
    },
    async update(patch: Record<string, any>) {
      if (!store[col]) store[col] = {};
      store[col][id] = { ...(store[col][id] || {}), ...JSON.parse(JSON.stringify(patch)) };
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
      const docs = entries.map(([id, data]) => ({
        id,
        ref: makeDocRef(col, id),
        data: () => JSON.parse(JSON.stringify(data)),
      }));
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  let queue: Promise<any> = Promise.resolve();
  return {
    store,
    collection(col: string) {
      return {
        doc: (id: string) => makeDocRef(col, id),
        where: (field: string, _op: string, val: any) => makeQuery(col, [{ field, val }]),
      };
    },
    batch() {
      const ops: Array<() => void> = [];
      return {
        set(ref: any, data: any, opts?: { merge?: boolean }) {
          ops.push(() => {
            if (!store[ref.__col]) store[ref.__col] = {};
            store[ref.__col][ref.__id] = opts?.merge
              ? { ...(store[ref.__col][ref.__id] || {}), ...JSON.parse(JSON.stringify(data)) }
              : JSON.parse(JSON.stringify(data));
          });
        },
        update(ref: any, patch: any) {
          ops.push(() => {
            if (!store[ref.__col]) store[ref.__col] = {};
            store[ref.__col][ref.__id] = { ...(store[ref.__col][ref.__id] || {}), ...JSON.parse(JSON.stringify(patch)) };
          });
        },
        async commit() {
          ops.forEach((fn) => fn());
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const run = async () => {
        const staged: Array<{ type: "set" | "update"; col: string; id: string; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (target: any) => target.get(),
          set: (ref: any, data: any, opts?: { merge?: boolean }) => {
            staged.push({ type: "set", col: ref.__col, id: ref.__id, data: JSON.parse(JSON.stringify(data)), merge: opts?.merge });
          },
          update: (ref: any, patch: any) => {
            staged.push({ type: "update", col: ref.__col, id: ref.__id, data: JSON.parse(JSON.stringify(patch)) });
          },
        };
        const res = await fn(tx);
        for (const op of staged) {
          if (!store[op.col]) store[op.col] = {};
          if (op.type === "update" || op.merge) {
            store[op.col][op.id] = { ...(store[op.col][op.id] || {}), ...op.data };
          } else {
            store[op.col][op.id] = op.data;
          }
        }
        return res;
      };
      const next = queue.then(run, run);
      queue = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

const BIZ = "biz_r4b";
const CYCLE_ID = "cyc_r4b_01";

function makeBaseCycle(overrides: Record<string, any> = {}): any {
  return {
    id: CYCLE_ID,
    business_id: BIZ,
    businessId: BIZ,
    branchId: "br_pap",
    departmentId: "dept_ops",
    cycleName: "Paie R4-B",
    label: "Paie R4-B",
    startDate: "2026-10-01",
    endDate: "2026-10-15",
    effectiveAccountingDate: "2026-10-15",
    currency: "HTG",
    status: "CALCULATED",
    createdBy: "uid_maker_1",
    generated_by: "uid_maker_1",
    calculatedBy: "uid_maker_1",
    policyId: "pol_r4b",
    policyVersion: 3,
    policySnapshot: {
      policyId: "pol_r4b",
      version: 3,
      effectiveFrom: "2026-10-01",
      effectiveTo: null,
      enableSocialTaxes: true,
      onaEnabled: true,
      ofatmaEnabled: true,
      onaEmployeeRate: 0.06,
      onaEmployerRate: 0.06,
      ofatmaEmployeeRate: 0.02,
      ofatmaEmployerRate: 0.03,
      enableSurvivalFloor: false,
      survivalFloorHTG: 0,
    },
    ...overrides,
  };
}

function makeBaseRecord(overrides: Record<string, any> = {}): any {
  return {
    id: "rec_r4b_01",
    payroll_cycle_id: CYCLE_ID,
    cycleId: CYCLE_ID,
    business_id: BIZ,
    businessId: BIZ,
    branch_id: "br_pap",
    department_id: "dept_ops",
    employeeId: "emp_r4b_1",
    employeeName: "Marc Louis",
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
    status: "CALCULATED",
    ...overrides,
  };
}

function expectCode(fn: () => any, expectedCode: string) {
  let caught: any = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught?.code, `Expected FinopsException code ${expectedCode}, got ${caught?.code || caught?.message}`).toBe(expectedCode);
}

async function expectAsyncCode(fn: () => Promise<any>, expectedCode: string) {
  let caught: any = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught?.code, `Expected FinopsException code ${expectedCode}, got ${caught?.code || caught?.message}`).toBe(expectedCode);
}

describe("GATE PAYROLL-02C-R4-B — P1 Remediation & Real Express Middleware Hardening", () => {
  const originalHmac = process.env.FORENSIC_HMAC_SECRET_V2;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_r4b_forensic_hmac_secret_v2_min_32_bytes";
    mocks.validateUniqueSession.mockImplementation((_req: any, _res: any, next: any) => next());
    mocks.validateTrustedDevice.mockImplementation((_req: any, _res: any, next: any) => next());
    mocks.enforceEntitlement.mockResolvedValue({ allowed: true, httpStatus: 200 });
  });

  afterEach(() => {
    if (originalHmac === undefined) delete process.env.FORENSIC_HMAC_SECRET_V2;
    else process.env.FORENSIC_HMAC_SECRET_V2 = originalHmac;
  });

  // =========================================================================
  // R4-B1 (P1-R4A-1): Authoritative cycle.policySnapshot (NEVER records[0])
  // =========================================================================
  describe("R4-B1 (P1-R4A-1): Authoritative cycle.policySnapshot at sealing", () => {
    it("rejects missing/incomplete cycle.policySnapshot and contradictory record-level tax rates", () => {
      const validCycle = makeBaseCycle();
      const validRec = makeBaseRecord();
      const resolved = resolveCanonicalTaxPolicySnapshot(validCycle, [validRec]);
      expect(resolved.onaEmployeeRate).toBe(0.06);
      expect(resolved.ofatmaEmployerRate).toBe(0.03);

      // Missing policySnapshot
      expectCode(() => resolveCanonicalTaxPolicySnapshot(makeBaseCycle({ policySnapshot: undefined }), [validRec]), "MISSING_OR_INCOMPLETE_POLICY_SNAPSHOT");
      // Incomplete policySnapshot
      expectCode(
        () => resolveCanonicalTaxPolicySnapshot(makeBaseCycle({ policySnapshot: { onaEmployeeRate: 0.06 } }), [validRec]),
        "MISSING_OR_INCOMPLETE_POLICY_SNAPSHOT"
      );
      // Contradictory record rate vs cycle.policySnapshot
      expectCode(
        () => resolveCanonicalTaxPolicySnapshot(validCycle, [makeBaseRecord({ onaEmployeeRate: 0.01 })]),
        "CONTRADICTORY_RECORD_TAX_RATE"
      );
    });

    it("persists cycle.policySnapshot identically regardless of record ordering", async () => {
      const cycle = makeBaseCycle();
      const r1 = makeBaseRecord({ id: "rec_b", employeeId: "emp_b" });
      const r2 = makeBaseRecord({ id: "rec_a", employeeId: "emp_a" });

      const h1 = computeAuthoritativeSnapshotHash({
        businessId: BIZ, cycleId: CYCLE_ID, startDate: cycle.startDate, endDate: cycle.endDate, currency: "HTG", cycle, records: [r1, r2],
      });
      const h2 = computeAuthoritativeSnapshotHash({
        businessId: BIZ, cycleId: CYCLE_ID, startDate: cycle.startDate, endDate: cycle.endDate, currency: "HTG", cycle, records: [r2, r1],
      });
      expect(h1).toBe(h2);
    });
  });

  // =========================================================================
  // R4-B2 (P1-R4A-2): Unified Canonical Amount Normalization
  // =========================================================================
  describe("R4-B2 (P1-R4A-2): resolveCanonicalCents compatibility & fail-closed conflict rejection", () => {
    it("handles cents-only, major-only, equal aliases, and rejects conflicting/invalid/negative/missing amounts", () => {
      expect(resolveCanonicalCents(2000000, undefined, "gross")).toBe(2000000);
      expect(resolveCanonicalCents(undefined, 20000, "gross")).toBe(2000000);
      expect(resolveCanonicalCents(2000000, 20000, "gross")).toBe(2000000);

      expectCode(() => resolveCanonicalCents(2000000, 19500, "gross"), "CONFLICTING_AMOUNT_ALIASES");
      expectCode(() => resolveCanonicalCents(Number.NaN, 20000, "gross"), "INVALID_SNAPSHOT_NUMERIC");
      expectCode(() => resolveCanonicalCents(-100, undefined, "gross"), "NEGATIVE_AMOUNT_FORBIDDEN");
      expectCode(() => resolveCanonicalCents(undefined, undefined, "gross", { required: true }), "MISSING_REQUIRED_AMOUNT");
    });

    it("fixes P2-1 other_tax_employee_cents: null fallback to tax_employee_cents", () => {
      const cycle = makeBaseCycle();
      const recNull = makeBaseRecord({ other_tax_employee_cents: null, tax_employee_cents: 5000 });
      const recZero = makeBaseRecord({ other_tax_employee_cents: 0, tax_employee_cents: 0 });
      const hNull = computeAuthoritativeSnapshotHash({
        businessId: BIZ, cycleId: CYCLE_ID, startDate: cycle.startDate, endDate: cycle.endDate, currency: "HTG", cycle, records: [recNull],
      });
      const hZero = computeAuthoritativeSnapshotHash({
        businessId: BIZ, cycleId: CYCLE_ID, startDate: cycle.startDate, endDate: cycle.endDate, currency: "HTG", cycle, records: [recZero],
      });
      expect(hNull).not.toBe(hZero);
    });
  });

  // =========================================================================
  // R4-B3 (P1-R4A-3): Deterministic Payslip IDs & Tenant Conflict Protection
  // =========================================================================
  describe("R4-B3 (P1-R4A-3): Deterministic payslip IDs (never trust rec.payslipId)", () => {
    it("ignores forged rec.payslipId, writes cleanly to ps_{cycleId}_{employeeId} without merge:true, and blocks cross-tenant collision", async () => {
      const cycle = makeBaseCycle();
      const forgedRec = makeBaseRecord({ payslipId: "ps_OTHER_TENANT_HIJACK" });
      const db = createTransactionalDb({
        payroll_cycles: { [CYCLE_ID]: cycle },
        payroll_records: { [forgedRec.id]: forgedRec },
        payslips: {
          [`ps_${CYCLE_ID}_emp_r4b_1`]: {
            id: `ps_${CYCLE_ID}_emp_r4b_1`,
            business_id: BIZ,
            payroll_cycle_id: CYCLE_ID,
            employeeId: "emp_r4b_1",
            staleLegacyField: "SHOULD_BE_REMOVED_WITHOUT_MERGE",
          },
        },
      });

      await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: db,
        actor: { uid: "uid_maker_1", role: "PAYROLL_MANAGER", business_id: BIZ, isSuperAdmin: false } as any,
        businessId: BIZ,
        cycleId: CYCLE_ID,
      });

      await PayrollSealingAdminService.sealPayrollCycle({
        adminDb: db,
        actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
        cycleId: CYCLE_ID,
        idempotencyKey: "idem_ps_det_1",
        body: { businessId: BIZ },
      });

      // Forged payslipId MUST NOT be created
      expect(db.store.payslips["ps_OTHER_TENANT_HIJACK"]).toBeUndefined();
      // Deterministic payslip written without stale merged fields
      const writtenPs = db.store.payslips[`ps_${CYCLE_ID}_emp_r4b_1`];
      expect(writtenPs).toBeDefined();
      expect(writtenPs.status).toBe("SEALED");
      expect(writtenPs.staleLegacyField).toBeUndefined();

      // Cross-tenant pre-existing payslip collision MUST fail closed
      const dbConflict = createTransactionalDb({
        payroll_cycles: { [CYCLE_ID]: cycle },
        payroll_records: { [forgedRec.id]: forgedRec },
        payslips: {
          [`ps_${CYCLE_ID}_emp_r4b_1`]: {
            id: `ps_${CYCLE_ID}_emp_r4b_1`,
            business_id: "biz_foreign_other",
            payroll_cycle_id: CYCLE_ID,
            employeeId: "emp_r4b_1",
          },
        },
      });
      await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: dbConflict,
        actor: { uid: "uid_maker_1", role: "PAYROLL_MANAGER", business_id: BIZ, isSuperAdmin: false } as any,
        businessId: BIZ,
        cycleId: CYCLE_ID,
      });
      await expectAsyncCode(
        () =>
          PayrollSealingAdminService.sealPayrollCycle({
            adminDb: dbConflict,
            actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
            cycleId: CYCLE_ID,
            idempotencyKey: "idem_ps_conflict",
            body: { businessId: BIZ },
          }),
        "PAYSLIP_TENANT_OR_CYCLE_CONFLICT"
      );
    });
  });

  // =========================================================================
  // R4-B6 (P1-4): Validated Operational Config Reader
  // =========================================================================
  describe("R4-B6 (P1-4): resolveValidatedOperationalConfig", () => {
    it("reads valid non-tax operational config, rejects invalid ranges/wrong tenant, and ignores tax keys", () => {
      const valid = resolveValidatedOperationalConfig(
        {
          business_id: BIZ,
          payroll_operational_config: {
            frequency: "MONTHLY",
            standard_hours: 160,
            ot_rate_normal: 1.5,
            ot_rate_holiday: 2.0,
            late_penalty_cents: 500,
            absence_penalty_cents: 0,
            require_attendance_for_payroll: true,
            enable_social_taxes: false, // MUST be ignored
          },
        },
        BIZ
      );
      expect(valid).toEqual({
        frequency: "MONTHLY",
        standard_hours: 160,
        ot_rate_normal: 1.5,
        ot_rate_holiday: 2.0,
        late_penalty_cents: 500,
        absence_penalty_cents: 0,
        require_attendance_for_payroll: true,
      });
      expect((valid as any).enable_social_taxes).toBeUndefined();
      expect(resolveValidatedOperationalConfig(null, BIZ)).toBeNull();

      expect(() =>
        resolveValidatedOperationalConfig({ business_id: "biz_other", payroll_operational_config: { frequency: "MONTHLY" } }, BIZ)
      ).toThrow("OPERATIONAL_CONFIG_TENANT_MISMATCH");
      expect(() =>
        resolveValidatedOperationalConfig({ business_id: BIZ, payroll_operational_config: { standard_hours: -10 } }, BIZ)
      ).toThrow("INVALID_OPERATIONAL_CONFIG");
      expect(() =>
        resolveValidatedOperationalConfig({ business_id: BIZ, payroll_operational_config: { late_penalty_cents: -5 } }, BIZ)
      ).toThrow("INVALID_OPERATIONAL_CONFIG");
    });
  });

  // =========================================================================
  // R4-B7 (P1-9): Reversal Scoped GL Query & 480-Write Guard
  // =========================================================================
  describe("R4-B7 (P1-9): PayrollReversalAdminService strict cycle GL scan & 480-write capacity guard", () => {
    it("reverses ONLY this cycle's GL entries even when >500 unrelated tenant GL entries exist, and blocks >480 atomic writes", async () => {
      const ledgerSeed: Record<string, any> = {
        [`tx_pay_${CYCLE_ID}_net`]: {
          id: `tx_pay_${CYCLE_ID}_net`,
          business_id: BIZ,
          payroll_cycle_id: CYCLE_ID,
          amount: 18400,
          amount_cents: 1840000,
          debit_account: "5100_PAYROLL_EXPENSE",
          credit_account: "2100_PAYROLL_CLEARING",
          currency: "HTG",
          date: "2026-10-15",
          metadata: { cycleId: CYCLE_ID },
        },
      };
      // Seed 520 unrelated tenant GL transactions from other modules/cycles
      for (let i = 0; i < 520; i++) {
        ledgerSeed[`tx_unrelated_${i}`] = {
          id: `tx_unrelated_${i}`,
          business_id: BIZ,
          payroll_cycle_id: "cyc_other",
          amount: 100,
          debit_account: "1000_CASH",
          credit_account: "4000_SALES",
        };
      }

      const db = createTransactionalDb({
        payroll_cycles: {
          [CYCLE_ID]: makeBaseCycle({ status: "SEALED", sealedByUid: "uid_sealer_1" }),
        },
        payroll_records: {
          rec_1: makeBaseRecord({ id: "rec_1", status: "SEALED" }),
        },
        ledger_transactions: ledgerSeed,
      });

      const rev = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: db,
        actor: { uid: "uid_owner_reverser", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
        cycleId: CYCLE_ID,
        idempotencyKey: "idem_rev_scoped_1",
        body: { businessId: BIZ, reason: "Correction erreur de saisie paie R4-B" },
      });
      expect(rev.replayed).toBe(false);
      expect(rev.reversalTransactions.length).toBeGreaterThanOrEqual(1);
      expect(
        rev.reversalTransactions.every(
          (t: any) => !String(t.reversalOfTransactionId || t.id || "").includes("unrelated")
        )
      ).toBe(true);

      // >480 writes guard: SEALED cycle with 480 records -> 2 + 480 + 2 = 484 > 480 -> fail-closed
      const bigRecords: Record<string, any> = {};
      for (let i = 0; i < 480; i++) {
        bigRecords[`rec_big_${i}`] = makeBaseRecord({ id: `rec_big_${i}`, employeeId: `emp_${i}`, status: "SEALED" });
      }
      const bigDb = createTransactionalDb({
        payroll_cycles: {
          [CYCLE_ID]: makeBaseCycle({ status: "SEALED", sealedByUid: "uid_sealer_1" }),
        },
        payroll_records: bigRecords,
      });

      await expectAsyncCode(
        () =>
          PayrollReversalAdminService.reversePayrollCycle({
            adminDb: bigDb,
            actor: { uid: "uid_owner_reverser", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
            cycleId: CYCLE_ID,
            idempotencyKey: "idem_rev_limit_1",
            body: { businessId: BIZ, reason: "Test capacité transactionnelle 480" },
          }),
        "PAYROLL_REVERSAL_TX_LIMIT_EXCEEDED"
      );
    });
  });

  // =========================================================================
  // R4-B9A: Collision-Free Same-Millisecond Partial Repayments
  // =========================================================================
  describe("R4-B9A: Collision-free concurrent/same-millisecond receivable repayments", () => {
    it("produces distinct repaymentId and ledgerTransaction.id for 5 concurrent partial repayments in the same millisecond", async () => {
      const db = createTransactionalDb({
        employee_receivables: {
          rec_conc: {
            id: "rec_conc",
            business_id: BIZ,
            businessId: BIZ,
            employeeId: "emp_1",
            employeeName: "Jean",
            currency: "HTG",
            status: "APPROVED_PENDING_RECOVERY",
            approvedRecoverableAmount: 5000,
            approvedRecoverableCents: 500000,
            recoveredAmount: 0,
            recoveredCents: 0,
            outstandingAmount: 5000,
            outstandingCents: 500000,
            receivableAccount: "1310_EMPLOYEE_RECEIVABLES",
            repayments: [],
          },
        },
      });

      const actor = { uid: "uid_owner_1", email: "owner@test.ht", role: "OWNER", businessId: BIZ, isSuperAdmin: false };
      const results = await Promise.all(
        [1, 2, 3, 4, 5].map((i) =>
          EmployeeReceivableAdminService.recordRepaymentWithAdmin({
            adminDb: db,
            actor,
            businessId: BIZ,
            receivableId: "rec_conc",
            amount: 1000,
            paymentMethod: "CASH",
            idempotencyKey: `idem_same_ms_repay_${i}`,
          })
        )
      );

      const txIds = new Set(results.map((r) => r.ledgerTransaction.id));
      const repIds = new Set(results.map((r) => r.repayment.id));
      expect(txIds.size).toBe(5);
      expect(repIds.size).toBe(5);
      expect(Object.keys(db.store.ledger_transactions || {})).toHaveLength(5);
      expect(db.store.employee_receivables.rec_conc.outstandingAmount).toBe(0);
    });
  });

  // =========================================================================
  // R4-B4 + R4-B9B + R4-B9C: REAL Express approvalRouter + REAL Middlewares
  // =========================================================================
  describe("R4-B4 / R4-B9B / R4-B9C: REAL approvalRouter with REAL authenticateToken, requireRecentReauth(300) & requirePayrollApprovalEntitlement", () => {
    it("enforces 401 unauthenticated, 403 expired reauth, 403 missing entitlement, 409 missing/tampered snapshot, 403 Maker-Checker, and 200 valid decision", async () => {
      const cycle = makeBaseCycle();
      const rec = makeBaseRecord();
      const db = createTransactionalDb({
        users: {
          uid_maker_1: { uid: "uid_maker_1", role: "PAYROLL_MANAGER", business_id: BIZ, accountStatus: "ACTIVE" },
          uid_owner_checker: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, accountStatus: "ACTIVE" },
        },
        payroll_cycles: { [CYCLE_ID]: cycle },
        payroll_records: { [rec.id]: rec },
      });
      mocks.adminDb = db;

      const nowSec = Math.floor(Date.now() / 1000);
      mocks.verifyIdToken.mockImplementation(async (token: string) => {
        if (token === "tok_maker_fresh") {
          return { uid: "uid_maker_1", email: "maker@finops.ht", email_verified: true, role: "PAYROLL_MANAGER", business_id: BIZ, auth_time: nowSec - 10 };
        }
        if (token === "tok_owner_stale") {
          return { uid: "uid_owner_checker", email: "owner@finops.ht", email_verified: true, role: "OWNER", business_id: BIZ, auth_time: nowSec - 900 };
        }
        if (token === "tok_owner_fresh") {
          return { uid: "uid_owner_checker", email: "owner@finops.ht", email_verified: true, role: "OWNER", business_id: BIZ, auth_time: nowSec - 15 };
        }
        throw new Error("INVALID_TOKEN");
      });

      const app = express();
      app.use(express.json());
      app.use("/api/approvals", approvalRouter);

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const { port } = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        // 1. Unauthenticated -> 401
        const r401 = await fetch(`${baseUrl}/api/approvals/payroll/initiate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cycleId: CYCLE_ID }),
        });
        expect(r401.status).toBe(401);

        // 2. Missing Payroll entitlement -> 403 MODULE_NOT_ENTITLED
        mocks.enforceEntitlement.mockResolvedValueOnce({ allowed: false, httpStatus: 403, error: "MODULE_NOT_ENTITLED", message: "No payroll" });
        const rNoEnt = await fetch(`${baseUrl}/api/approvals/payroll/initiate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok_maker_fresh" },
          body: JSON.stringify({ cycleId: CYCLE_ID }),
        });
        expect(rNoEnt.status).toBe(403);

        // 3. Missing authoritative snapshot -> 409 MISSING_AUTHORITATIVE_SNAPSHOT
        const rNoSnap = await fetch(`${baseUrl}/api/approvals/payroll/initiate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok_maker_fresh" },
          body: JSON.stringify({ cycleId: CYCLE_ID }),
        });
        expect(rNoSnap.status).toBe(409);
        const noSnapBody = await rNoSnap.json();
        expect(noSnapBody.error).toBe("MISSING_AUTHORITATIVE_SNAPSHOT");

        // 4. Create authoritative snapshot, then initiate -> 201
        await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
          adminDb: db,
          actor: { uid: "uid_maker_1", role: "PAYROLL_MANAGER", business_id: BIZ, isSuperAdmin: false } as any,
          businessId: BIZ,
          cycleId: CYCLE_ID,
        });
        const rInit = await fetch(`${baseUrl}/api/approvals/payroll/initiate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok_maker_fresh" },
          body: JSON.stringify({ cycleId: CYCLE_ID }),
        });
        expect(rInit.status).toBe(201);
        const { instanceId } = await rInit.json();

        // 5. Expired reauth (auth_time 15 min ago > 300s) on /decide -> 401 REAUTH_REQUIRED (REAL requireRecentReauth(300)!)
        const rStale = await fetch(`${baseUrl}/api/approvals/${instanceId}/decide`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok_owner_stale" },
          body: JSON.stringify({ action: "APPROVE" }),
        });
        expect(rStale.status).toBe(401);

        // 6. Maker self-approval on /decide -> 403 MAKER_CHECKER_VIOLATION
        const rMaker = await fetch(`${baseUrl}/api/approvals/${instanceId}/decide`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok_maker_fresh" },
          body: JSON.stringify({ action: "APPROVE" }),
        });
        expect(rMaker.status).toBe(403);
        expect((await rMaker.json()).error).toBe("MAKER_CHECKER_VIOLATION");

        // 7. Post-initiation record tampering on /decide -> 409 SNAPSHOT_HASH_MISMATCH (NEVER 500!)
        db.store.payroll_records[rec.id].cnss_employer_cents = 999999;
        const rTampered = await fetch(`${baseUrl}/api/approvals/${instanceId}/decide`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok_owner_fresh" },
          body: JSON.stringify({ action: "APPROVE" }),
        });
        expect(rTampered.status).toBe(409);
        expect((await rTampered.json()).error).toBe("SNAPSHOT_HASH_MISMATCH");

        // Restore valid record -> 8. Valid fresh OWNER Checker decision -> 200
        db.store.payroll_records[rec.id].cnss_employer_cents = 120000;
        const rOk = await fetch(`${baseUrl}/api/approvals/${instanceId}/decide`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok_owner_fresh" },
          body: JSON.stringify({ action: "APPROVE", comment: "Certified via real approvalRouter" }),
        });
        expect(rOk.status).toBe(200);
        const okBody = await rOk.json();
        expect(okBody.finalApproved).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
