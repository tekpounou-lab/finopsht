import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EmployeeReceivableAdminService } from "../../../domains/payroll/services/EmployeeReceivableAdminService";
import { EmployeeReceivableRepository } from "../../../repositories/EmployeeReceivableRepository";
import { PayrollCycleAdminService } from "../../../domains/payroll/services/PayrollCycleAdminService";
import { PayrollSnapshotAdminService } from "../../../domains/payroll/services/PayrollSnapshotAdminService";
import { PayrollSealingAdminService, MAX_ATOMIC_PAYROLL_SEAL_RECORDS } from "../../../domains/payroll/services/PayrollSealingAdminService";
import { PayrollReversalAdminService } from "../../../domains/payroll/services/PayrollReversalAdminService";
import { PayrollRepository } from "../../../repositories/PayrollRepository";
import { sealPayrollCycleWithAdmin } from "../../../services/payroll/PayrollAdminSealer";
import { PayrollPolicyRepository } from "../../../repositories/PayrollPolicyRepository";
import { PayrollPolicySchema } from "../../../types/payrollPolicy";
import { PayrollPolicyResolver } from "../../../services/payroll/PayrollPolicyResolver";
import { calculateEmployeePayrollItem } from "../../../components/payroll/services/PayrollCalculationEngine";
import { buildPayrollPeriodDayLockId } from "../../../domains/payroll/services/PayrollGovernanceEngine";
import { auth } from "../../../lib/firebase";
import { CSRFService } from "../../../services/security/CSRFService";

function createTransactionalMockDb(initial: Record<string, Record<string, any>> = {}, options?: { failFirstTx?: boolean }) {
  const store: Record<string, Record<string, any>> = {};
  for (const [col, docs] of Object.entries(initial)) {
    store[col] = {};
    for (const [id, data] of Object.entries(docs)) {
      store[col][id] = JSON.parse(JSON.stringify(data));
    }
  }
  let txQueue = Promise.resolve();
  let failOnce = Boolean(options?.failFirstTx);

  const makeDocRef = (col: string, id: string) => ({
    __col: col,
    __id: id,
    id,
    get: async () => {
      const data = store[col]?.[id];
      return {
        id,
        exists: data !== undefined,
        data: () => (data !== undefined ? JSON.parse(JSON.stringify(data)) : undefined),
      };
    },
  });

  const makeQuery = (col: string, filters: Array<{ field: string; val: any }> = []) => ({
    __col: col,
    __filters: filters,
    where(field: string, _op: string, val: any) {
      return makeQuery(col, [...filters, { field, val }]);
    },
    limit(_n: number) {
      return makeQuery(col, filters);
    },
    get: async () => {
      const docs = Object.entries(store[col] || {})
        .filter(([, data]) => filters.every((f) => data?.[f.field] === f.val))
        .map(([id, data]) => ({
          id,
          exists: true,
          data: () => JSON.parse(JSON.stringify(data)),
        }));
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  const db: any = {
    __store: store,
    collection(col: string) {
      if (!store[col]) store[col] = {};
      return {
        doc: (id: string) => makeDocRef(col, id),
        where: (field: string, op: string, val: any) => makeQuery(col, [{ field, val }]),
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
        commit: async () => {
          ops.forEach((fn) => fn());
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const run = async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("TRANSIENT_FIRESTORE_ABORT");
        }
        const staged: Array<{ col: string; id: string; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (target: any) => target.get(),
          set: (ref: any, data: any, opts?: { merge?: boolean }) => {
            staged.push({ col: ref.__col, id: ref.__id, data: JSON.parse(JSON.stringify(data)), merge: opts?.merge });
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
      };
      const next = txQueue.then(run, run);
      txQueue = next.then(() => undefined, () => undefined);
      return next;
    },
  };
  return db;
}

describe("GATE PAYROLL-02C-R — P0/P1 Backend Security, Idempotency & Governance", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_forensic_hmac_secret_v2_payroll_02cr2_32bytes";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("P0-A1: PayrollPolicyRepository.saveTaxPolicyViaApi()", () => {
    it("sends x-idempotency-key, backend-aligned masterEnabled/onaEnabled/ofatmaEnabled, credentials:include, and extracts currentPolicy", async () => {
      vi.spyOn(CSRFService, "ensureCsrfToken").mockResolvedValue("csrf_token_test_123");
      vi.spyOn(CSRFService, "getSessionId").mockReturnValue("sid_test_123");
      Object.defineProperty(auth, "currentUser", {
        configurable: true,
        value: { uid: "u_owner", getIdToken: vi.fn().mockResolvedValue("firebase_jwt_token") },
      });

      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            currentPolicy: { id: "pol_v2", version: 2, masterEnabled: false },
            history: [{ id: "pol_v1" }, { id: "pol_v2" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
      globalThis.fetch = fetchMock as any;

      const result = await PayrollPolicyRepository.saveTaxPolicyViaApi({
        businessId: "biz_a",
        effectiveFrom: "2026-07-01",
        masterEnabled: false,
        onaEnabled: false,
        ofatmaEnabled: false,
        onaEmployeeRate: 0.06,
        onaEmployerRate: 0.06,
        ofatmaEmployeeRate: 0.02,
        ofatmaEmployerRate: 0.03,
        reason: "Mise à jour test",
      });

      expect(result).toEqual({ id: "pol_v2", version: 2, masterEnabled: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("/api/payroll/tax-policy");
      expect(init.method).toBe("PUT");
      expect(init.credentials).toBe("include");
      expect(init.headers["x-idempotency-key"]).toMatch(/^tax_pol_biz_a_2026-07-01_/);
      expect(init.headers["Authorization"]).toBe("Bearer firebase_jwt_token");
      expect(init.headers["X-CSRF-Token"]).toBe("csrf_token_test_123");

      const body = JSON.parse(init.body);
      expect(body.masterEnabled).toBe(false);
      expect(body.onaEnabled).toBe(false);
      expect(body.ofatmaEnabled).toBe(false);
      expect(body.enableSocialTaxes).toBeUndefined();
      expect(body.enableTaxes).toBeUndefined();
      expect(body.survivalFloorHTG).toBeUndefined();
    });

    it.each([400, 401, 403, 500])("rejects cleanly on HTTP %i without corrupting local state", async (status) => {
      vi.spyOn(CSRFService, "ensureCsrfToken").mockResolvedValue("csrf_token_test_123");
      Object.defineProperty(auth, "currentUser", {
        configurable: true,
        value: { uid: "u_owner", getIdToken: vi.fn().mockResolvedValue("jwt") },
      });
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: `ERR_${status}`, message: `Server rejected ${status}` }), {
          status,
          headers: { "Content-Type": "application/json" },
        })
      ) as any;

      await expect(
        PayrollPolicyRepository.saveTaxPolicyViaApi({
          businessId: "biz_a",
          effectiveFrom: "2026-07-01",
          masterEnabled: true,
          onaEmployeeRate: 0.06,
          onaEmployerRate: 0.06,
          ofatmaEmployeeRate: 0.02,
          ofatmaEmployerRate: 0.03,
        })
      ).rejects.toThrow();
    });
  });

  describe("P0-A2: Atomic Server-Side Idempotency for Receivables Approve & Repayment", () => {
    const baseReceivable = {
      id: "rec_1",
      businessId: "biz_a",
      employeeId: "emp_1",
      employeeName: "Jean",
      originalPayrollCycleId: "cyc_1",
      originalPayrollRecordId: "pr_1",
      reversalCycleId: "rev_1",
      reversalPayrollRecordId: "rpr_1",
      currency: "HTG",
      approvedRecoverableAmount: 10000,
      approvedRecoverableCents: 1000000,
      recoveredAmount: 0,
      recoveredCents: 0,
      outstandingAmount: 10000,
      outstandingCents: 1000000,
      status: "APPROVED_PENDING_RECOVERY",
      createdById: "u_maker",
      createdByName: "Maker",
      createdAt: "2026-06-01T00:00:00.000Z",
      repayments: [],
      receivableAccount: "1310_EMPLOYEE_RECEIVABLES",
    };

    const actor = { uid: "u_owner", email: "owner@biz.ht", role: "OWNER", business_id: "biz_a" };

    it("1 & 2. Records first repayment once and replays identically on retry with 0 duplicate GL/repayment", async () => {
      const db = createTransactionalMockDb({ employee_receivables: { rec_1: baseReceivable } });

      const first = await EmployeeReceivableAdminService.recordRepaymentWithAdmin({
        adminDb: db,
        actor,
        businessId: "biz_a",
        receivableId: "rec_1",
        amount: 4000,
        paymentMethod: "BANK",
        idempotencyKey: "repay_key_0001",
      });
      expect(first.replayed).toBe(false);
      expect(first.updatedReceivable.outstandingAmount).toBe(6000);
      expect(first.updatedReceivable.repayments).toHaveLength(1);

      const retry = await EmployeeReceivableAdminService.recordRepaymentWithAdmin({
        adminDb: db,
        actor,
        businessId: "biz_a",
        receivableId: "rec_1",
        amount: 4000,
        paymentMethod: "BANK",
        idempotencyKey: "repay_key_0001",
      });
      expect(retry.replayed).toBe(true);
      expect(retry.updatedReceivable.outstandingAmount).toBe(6000);
      expect(db.__store.employee_receivables.rec_1.repayments).toHaveLength(1);
      expect(Object.keys(db.__store.ledger_transactions || {})).toHaveLength(1);
    });

    it("3. Serializes two concurrent requests with same key — creates exactly 1 repayment & 1 GL movement", async () => {
      const db = createTransactionalMockDb({ employee_receivables: { rec_1: baseReceivable } });

      const [r1, r2] = await Promise.all([
        EmployeeReceivableAdminService.recordRepaymentWithAdmin({
          adminDb: db,
          actor,
          businessId: "biz_a",
          receivableId: "rec_1",
          amount: 2500,
          paymentMethod: "CASH",
          idempotencyKey: "concurrent_key_01",
        }),
        EmployeeReceivableAdminService.recordRepaymentWithAdmin({
          adminDb: db,
          actor,
          businessId: "biz_a",
          receivableId: "rec_1",
          amount: 2500,
          paymentMethod: "CASH",
          idempotencyKey: "concurrent_key_01",
        }),
      ]);

      expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);
      expect(db.__store.employee_receivables.rec_1.repayments).toHaveLength(1);
      expect(db.__store.employee_receivables.rec_1.outstandingAmount).toBe(7500);
      expect(Object.keys(db.__store.ledger_transactions || {})).toHaveLength(1);
    });

    it("4. Rejects same idempotency key reused with a different amount (IDEMPOTENCY_KEY_CONFLICT)", async () => {
      const db = createTransactionalMockDb({ employee_receivables: { rec_1: baseReceivable } });

      await EmployeeReceivableAdminService.recordRepaymentWithAdmin({
        adminDb: db,
        actor,
        businessId: "biz_a",
        receivableId: "rec_1",
        amount: 2000,
        paymentMethod: "BANK",
        idempotencyKey: "conflict_key_001",
      });

      await expect(
        EmployeeReceivableAdminService.recordRepaymentWithAdmin({
          adminDb: db,
          actor,
          businessId: "biz_a",
          receivableId: "rec_1",
          amount: 3000,
          paymentMethod: "BANK",
          idempotencyKey: "conflict_key_001",
        })
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    });

    it("5. Rejects missing or invalid x-idempotency-key (MISSING_IDEMPOTENCY_KEY)", async () => {
      const db = createTransactionalMockDb({ employee_receivables: { rec_1: baseReceivable } });

      await expect(
        EmployeeReceivableAdminService.recordRepaymentWithAdmin({
          adminDb: db,
          actor,
          businessId: "biz_a",
          receivableId: "rec_1",
          amount: 1000,
          idempotencyKey: "",
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

      await expect(
        EmployeeReceivableAdminService.recordRepaymentWithAdmin({
          adminDb: db,
          actor,
          businessId: "biz_a",
          receivableId: "rec_1",
          amount: 1000,
          idempotencyKey: "short",
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });
    });

    it("6. Recovers cleanly on retry after transient transactional failure", async () => {
      const db = createTransactionalMockDb(
        { employee_receivables: { rec_1: baseReceivable } },
        { failFirstTx: true }
      );

      await expect(
        EmployeeReceivableAdminService.recordRepaymentWithAdmin({
          adminDb: db,
          actor,
          businessId: "biz_a",
          receivableId: "rec_1",
          amount: 1500,
          idempotencyKey: "retry_after_fail_01",
        })
      ).rejects.toThrow("TRANSIENT_FIRESTORE_ABORT");

      const recovered = await EmployeeReceivableAdminService.recordRepaymentWithAdmin({
        adminDb: db,
        actor,
        businessId: "biz_a",
        receivableId: "rec_1",
        amount: 1500,
        idempotencyKey: "retry_after_fail_01",
      });
      expect(recovered.replayed).toBe(false);
      expect(recovered.updatedReceivable.outstandingAmount).toBe(8500);
      expect(Object.keys(db.__store.ledger_transactions || {})).toHaveLength(1);
    });

    it("7. Blocks SUPER_ADMIN from self-approving own receivable proposal (Maker-Checker)", async () => {
      const pendingProposal = {
        ...baseReceivable,
        id: "rec_prop_1",
        status: "PENDING_HUMAN_APPROVAL",
        createdById: "u_super",
      };
      const db = createTransactionalMockDb({ employee_receivables: { rec_prop_1: pendingProposal } });

      await expect(
        EmployeeReceivableAdminService.approveProposalWithAdmin({
          adminDb: db,
          actor: { uid: "u_super", role: "SUPER_ADMIN", isSuperAdmin: true, business_id: "biz_a" },
          businessId: "biz_a",
          receivableId: "rec_prop_1",
          idempotencyKey: "approve_super_01",
        })
      ).rejects.toMatchObject({ code: "SEGREGATION_OF_DUTIES_VIOLATION" });
    });
  });

  describe("P0-A3: PayrollGovernanceEngine Wired into Sealing & Reversal", () => {
    it("blocks SUPER_ADMIN from ordinary sealing and ordinary reversal without emergencyOverrideReason", async () => {
      const db = createTransactionalMockDb();
      const superAdmin = { uid: "u_super", role: "SUPER_ADMIN", isSuperAdmin: true, business_id: "biz_a" } as any;

      await expect(
        PayrollSealingAdminService.sealPayrollCycle({
          adminDb: db,
          actor: superAdmin,
          cycleId: "cyc_1",
          idempotencyKey: "seal_super_001",
          body: { businessId: "biz_a" },
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      await expect(
        PayrollReversalAdminService.reversePayrollCycle({
          adminDb: db,
          actor: superAdmin,
          cycleId: "cyc_1",
          idempotencyKey: "rev_super_001",
          body: { businessId: "biz_a", reason: "Ordinary reversal attempt" },
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
    });

    it("blocks sealing a second cycle with overlapping dates via transactional ledger_reference_locks", async () => {
      const db = createTransactionalMockDb({
        payroll_cycles: {
          cyc_overlap: {
            id: "cyc_overlap",
            business_id: "biz_a",
            status: "DRAFT",
            currency: "HTG",
            startDate: "2026-06-10",
            endDate: "2026-06-20",
            createdBy: "u_maker",
            generated_by: "u_maker",
            policySnapshot: { policyId: "statutory_baseline", version: 1, onaEmployeeRate: 0.06, onaEmployerRate: 0.06, ofatmaEmployeeRate: 0.02, ofatmaEmployerRate: 0.03 },
          },
        },
        payroll_records: {
          pr_1: {
            id: "pr_1",
            business_id: "biz_a",
            payroll_cycle_id: "cyc_overlap",
            employeeId: "emp_1",
            status: "DRAFT",
            currency: "HTG",
            grossSalary: 10000,
            gross_salary_cents: 1000000,
            netPaid: 9200,
            net_salary_cents: 920000,
            cnss_employee_cents: 60000,
            cns_employee_cents: 20000,
          },
        },
        ledger_reference_locks: {
          [buildPayrollPeriodDayLockId("biz_a", "HTG", "2026-06-15")]: {
            id: buildPayrollPeriodDayLockId("biz_a", "HTG", "2026-06-15"),
            lockType: "PAYROLL_PERIOD_DAY",
            business_id: "biz_a",
            currency: "HTG",
            date: "2026-06-15",
            cycleId: "cyc_existing_sealed",
            status: "ACTIVE",
          },
        },
      });

      await expect(
        PayrollSealingAdminService.sealPayrollCycle({
          adminDb: db,
          actor: { uid: "u_owner", role: "OWNER", business_id: "biz_a" } as any,
          cycleId: "cyc_overlap",
          idempotencyKey: "seal_overlap_001",
          body: { businessId: "biz_a" },
        })
      ).rejects.toMatchObject({ code: "PAYROLL_PERIOD_OVERLAP" });
    });
  });

  describe("P0-A4: PayrollAdminSealer Hardening (No skipMakerChecker, Server Records, 2100_PAYROLL_CLEARING)", () => {
    it("blocks Maker-Checker bypass and credits 2100_PAYROLL_CLEARING (never 1010_BANK) on SEALED", async () => {
      const cycle = {
        id: "cyc_worker_1",
        business_id: "biz_a",
        cycleName: "Juin 2026",
        status: "DRAFT",
        currency: "HTG",
        startDate: "2026-06-01",
        endDate: "2026-06-15",
        createdBy: "u_maker",
        generated_by: "u_maker",
        policySnapshot: { policyId: "statutory_baseline", version: 1, onaEmployeeRate: 0.06, onaEmployerRate: 0.06, ofatmaEmployeeRate: 0.02, ofatmaEmployerRate: 0.03 },
      } as any;

      const serverRecord = {
        id: "pr_w1",
        business_id: "biz_a",
        payroll_cycle_id: "cyc_worker_1",
        employeeId: "emp_1",
        employeeName: "Marie",
        status: "DRAFT",
        currency: "HTG",
        grossSalary: 10000,
        gross_salary_cents: 1000000,
        netPaid: 9200,
        net_salary_cents: 920000,
        cnss_employee_cents: 60000,
        cns_employee_cents: 20000,
      } as any;

      const db = createTransactionalMockDb({
        payroll_cycles: { cyc_worker_1: cycle },
        payroll_records: { pr_w1: serverRecord },
      });

      // Maker attempting to seal own cycle (even if caller passes extra fields) is strictly blocked
      await expect(
        sealPayrollCycleWithAdmin(cycle, [serverRecord], "biz_a", {
          currentUser: { id: "u_maker", name: "Maker", role: "OWNER" },
          firestoreAdmin: db,
          ...({ skipMakerChecker: true } as any),
        })
      ).rejects.toMatchObject({ code: "MAKER_CHECKER_VIOLATION" });

      // Authorized distinct OWNER seals cleanly and credits 2100_PAYROLL_CLEARING (never 1010_BANK)
      await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: db,
        actor: { uid: "u_maker", role: "PAYROLL_MANAGER", business_id: "biz_a" } as any,
        businessId: "biz_a",
        cycleId: cycle.id,
      });
      await sealPayrollCycleWithAdmin(cycle, [], "biz_a", {
        currentUser: { id: "u_checker", name: "Checker", role: "OWNER" },
        firestoreAdmin: db,
      });

      const glTxs = Object.values(db.__store.ledger_transactions || {}) as any[];
      expect(glTxs.length).toBeGreaterThan(0);
      expect(glTxs.some((tx) => tx.credit_account === "1010_BANK")).toBe(false);
      expect(glTxs.some((tx) => tx.credit_account === "2100_PAYROLL_CLEARING")).toBe(true);
    });
  });

  describe("P1-B1: Survival Floor Disabled by Default", () => {
    it("defaults survivalFloor.enabled to false and computes zero subsidy unless explicitly enabled", () => {
      const parsed = PayrollPolicySchema.parse({
        businessId: "biz_a",
        effectiveFrom: "2026-01-01",
      });
      expect(parsed.survivalFloor.enabled).toBe(false);
      expect((PayrollPolicyResolver as any).getGlobalStatutoryDefault("enable_survival_floor")).toBe(false);
      expect((PayrollPolicyResolver as any).getGlobalStatutoryDefault("enableSurvivalFloor")).toBe(false);

      const lineItem = {
        baseSalaryHTG: 16000,
        overtimeHours150: 0,
        overtimeHours200: 0,
        hourlyRateHTG: 0,
        bonusesHTG: 0,
        commissionsHTG: 0,
        advancesHTG: 0,
      };

      const defaultCalc = calculateEmployeePayrollItem(
        lineItem,
        "biz_a",
        "emp_low",
        "2026-06",
        { enableTaxes: true, survivalFloorHTG: 15000 } as any
      );
      expect(defaultCalc.survivalFloorApplied).toBe(false);

      const explicitCalc = calculateEmployeePayrollItem(
        lineItem,
        "biz_a",
        "emp_low",
        "2026-06",
        { enableTaxes: true, enableSurvivalFloor: true, survivalFloorHTG: 15000 } as any
      );
      expect(explicitCalc.survivalFloorApplied).toBe(true);
    });
  });

  describe("LOT R2-A / R2-B / R2-C: Cycle Creation Locks, Reversal Lock Release, Unified Sealer & Partial Repayments", () => {
    it("R2-A2: PayrollCycleAdminService creates cycle with atomic per-day locks, blocks overlaps & unauthorized roles, and enforces idempotency", async () => {
      const db = createTransactionalMockDb();
      const pm = { uid: "u_pm", role: "PAYROLL_MANAGER", business_id: "biz_a" } as any;
      const mgr = { uid: "u_mgr", role: "MANAGER", business_id: "biz_a" } as any;

      // MANAGER is denied CREATE_CYCLE per PAYROLL_RBAC_MATRIX
      await expect(
        PayrollCycleAdminService.createCycleWithAdmin({
          adminDb: db,
          actor: mgr,
          businessId: "biz_a",
          body: { startDate: "2026-08-01", endDate: "2026-08-15", currency: "HTG" },
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      // PAYROLL_MANAGER creates cycle with idempotency key
      const created = await PayrollCycleAdminService.createCycleWithAdmin({
        adminDb: db,
        actor: pm,
        businessId: "biz_a",
        idempotencyKey: "cyc_create_key_01",
        body: { id: "cyc_aug_1", cycleName: "Aout Q1", startDate: "2026-08-01", endDate: "2026-08-15", currency: "HTG" },
      });
      expect(created.replayed).toBe(false);
      expect(created.lockIds).toHaveLength(15);

      // Identical retry replays without error
      const replayed = await PayrollCycleAdminService.createCycleWithAdmin({
        adminDb: db,
        actor: pm,
        businessId: "biz_a",
        idempotencyKey: "cyc_create_key_01",
        body: { id: "cyc_aug_1", cycleName: "Aout Q1", startDate: "2026-08-01", endDate: "2026-08-15", currency: "HTG" },
      });
      expect(replayed.replayed).toBe(true);

      // Overlapping cycle with different duration (weekly overlapping Aug 10-17) is rejected
      await expect(
        PayrollCycleAdminService.createCycleWithAdmin({
          adminDb: db,
          actor: pm,
          businessId: "biz_a",
          body: { id: "cyc_aug_overlap", startDate: "2026-08-10", endDate: "2026-08-17", currency: "HTG" },
        })
      ).rejects.toMatchObject({ code: "PAYROLL_PERIOD_OVERLAP" });

      // Different currency (USD) on same dates is allowed
      const usdCycle = await PayrollCycleAdminService.createCycleWithAdmin({
        adminDb: db,
        actor: pm,
        businessId: "biz_a",
        body: { id: "cyc_aug_usd", startDate: "2026-08-01", endDate: "2026-08-15", currency: "USD" },
      });
      expect(usdCycle.replayed).toBe(false);
    });

    it("R2-A3: Reversal atomically releases payroll_period_* locks so a replacement cycle can be created & sealed", async () => {
      const lockId = buildPayrollPeriodDayLockId("biz_a", "HTG", "2026-09-01");
      const db = createTransactionalMockDb({
        payroll_cycles: {
          cyc_sep_1: {
            id: "cyc_sep_1",
            business_id: "biz_a",
            cycleName: "Sept 1",
            status: "SEALED",
            currency: "HTG",
            startDate: "2026-09-01",
            endDate: "2026-09-01",
            createdBy: "u_pm",
            generated_by: "u_pm",
            sealedByUid: "u_owner_1",
          },
        },
        payroll_records: {
          pr_sep_1: {
            id: "pr_sep_1",
            business_id: "biz_a",
            payroll_cycle_id: "cyc_sep_1",
            employeeId: "emp_1",
            employeeName: "Jean",
            status: "SEALED",
            currency: "HTG",
            grossSalary: 10000,
            netPaid: 9200,
          },
        },
        ledger_transactions: {},
        ledger_reference_locks: {
          [lockId]: {
            id: lockId,
            lockType: "PAYROLL_PERIOD_DAY",
            business_id: "biz_a",
            currency: "HTG",
            date: "2026-09-01",
            cycleId: "cyc_sep_1",
            status: "ACTIVE",
          },
        },
      });

      const rev = await PayrollReversalAdminService.reversePayrollCycle({
        adminDb: db,
        actor: { uid: "u_acc", role: "ACCOUNTANT", business_id: "biz_a" } as any,
        cycleId: "cyc_sep_1",
        idempotencyKey: "rev_sep_lock_01",
        body: { businessId: "biz_a", reason: "Erreur de saisie" },
      });
      expect(rev.replayed).toBe(false);
      expect(db.__store.ledger_reference_locks[lockId].status).toBe("RELEASED");

      // Replacement cycle on the same date now succeeds!
      const replacement = await PayrollCycleAdminService.createCycleWithAdmin({
        adminDb: db,
        actor: { uid: "u_pm", role: "PAYROLL_MANAGER", business_id: "biz_a" } as any,
        businessId: "biz_a",
        body: { id: "cyc_sep_replacement", startDate: "2026-09-01", endDate: "2026-09-01", currency: "HTG" },
      });
      expect(replacement.cycle.id).toBe("cyc_sep_replacement");
      expect(db.__store.ledger_reference_locks[lockId].status).toBe("ACTIVE");
      expect(db.__store.ledger_reference_locks[lockId].cycleId).toBe("cyc_sep_replacement");
    });

    it("R2-A4 & R2-B1/B2/B3: Enforces MAX_ATOMIC_PAYROLL_SEAL_RECORDS=150, blocks SYSTEM worker bypass, and updates payroll_records to SEALED", async () => {
      expect(MAX_ATOMIC_PAYROLL_SEAL_RECORDS).toBe(150);

      const cycle = {
        id: "cyc_unif_1",
        business_id: "biz_a",
        cycleName: "Oct 2026",
        status: "DRAFT",
        currency: "HTG",
        startDate: "2026-10-01",
        endDate: "2026-10-02",
        createdBy: "u_pm",
        generated_by: "u_pm",
        policySnapshot: { policyId: "statutory_baseline", version: 1, onaEmployeeRate: 0.06, onaEmployerRate: 0.06, ofatmaEmployeeRate: 0.02, ofatmaEmployerRate: 0.03 },
      } as any;
      const serverRecord = {
        id: "pr_u1",
        business_id: "biz_a",
        payroll_cycle_id: "cyc_unif_1",
        employeeId: "emp_1",
        employeeName: "Marie",
        status: "DRAFT",
        currency: "HTG",
        grossSalary: 10000,
        gross_salary_cents: 1000000,
        netPaid: 9200,
        net_salary_cents: 920000,
        cnss_employee_cents: 60000,
        cns_employee_cents: 20000,
      } as any;

      const db = createTransactionalMockDb({
        payroll_cycles: { cyc_unif_1: cycle },
        payroll_records: { pr_u1: serverRecord },
      });

      // SYSTEM role is strictly forbidden in PayrollAdminSealer
      await expect(
        sealPayrollCycleWithAdmin(cycle, [], "biz_a", {
          currentUser: { id: "worker_1", name: "Worker", role: "SYSTEM" },
          firestoreAdmin: db,
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_SYSTEM_SEAL_BYPASS" });

      // Direct firestoreAdmin batch sealing in PayrollRepository is disabled
      await expect(
        PayrollRepository.sealCycleAtomic({
          cycle,
          payslips: [],
          ledgerTransactions: [],
          forensicLog: { id: "f1" } as any,
          firestoreAdmin: db,
        } as any)
      ).rejects.toThrow(/DIRECT_BATCH_SEAL_DISABLED/);

      // Verified distinct human OWNER seals cleanly via unified PayrollSealingAdminService -> updates payroll_records to SEALED + writes period locks!
      await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: db,
        actor: { uid: "u_pm", role: "PAYROLL_MANAGER", business_id: "biz_a" } as any,
        businessId: "biz_a",
        cycleId: cycle.id,
      });
      await sealPayrollCycleWithAdmin(cycle, [], "biz_a", {
        currentUser: { id: "u_owner_checker", name: "Owner Checker", role: "OWNER" },
        firestoreAdmin: db,
      });
      expect(db.__store.payroll_cycles.cyc_unif_1.status).toBe("SEALED");
      expect(db.__store.payroll_records.pr_u1.status).toBe("SEALED");
      expect(db.__store.ledger_reference_locks[buildPayrollPeriodDayLockId("biz_a", "HTG", "2026-10-01")].status).toBe("ACTIVE");
    });

    it("R2-C1: Allows two distinct partial repayments of the exact same amount with distinct per-operation keys, while rejecting missing key", async () => {
      const db = createTransactionalMockDb({
        employee_receivables: {
          rec_partial: {
            id: "rec_partial",
            businessId: "biz_a",
            employeeId: "emp_1",
            employeeName: "Jean",
            originalPayrollCycleId: "cyc_1",
            originalPayrollRecordId: "pr_1",
            reversalCycleId: "rev_1",
            reversalPayrollRecordId: "rpr_1",
            currency: "HTG",
            approvedRecoverableAmount: 10000,
            approvedRecoverableCents: 1000000,
            recoveredAmount: 0,
            recoveredCents: 0,
            outstandingAmount: 10000,
            outstandingCents: 1000000,
            status: "APPROVED_PENDING_RECOVERY",
            createdById: "u_maker",
            createdByName: "Maker",
            createdAt: "2026-06-01T00:00:00.000Z",
            repayments: [],
            receivableAccount: "1310_EMPLOYEE_RECEIVABLES",
          },
        },
      });
      const actor = { uid: "u_owner", email: "owner@biz.ht", role: "OWNER", business_id: "biz_a" };

      const key1 = EmployeeReceivableRepository.createOperationIdempotencyKey("repayment", "rec_partial");
      const key2 = EmployeeReceivableRepository.createOperationIdempotencyKey("repayment", "rec_partial");
      expect(key1).not.toBe(key2);

      const pay1 = await EmployeeReceivableAdminService.recordRepaymentWithAdmin({
        adminDb: db,
        actor,
        businessId: "biz_a",
        receivableId: "rec_partial",
        amount: 4000,
        paymentMethod: "BANK",
        idempotencyKey: key1,
      });
      expect(pay1.replayed).toBe(false);
      expect(pay1.updatedReceivable.outstandingAmount).toBe(6000);

      // Second legitimate partial repayment of the EXACT SAME 4000 HTG succeeds with key2!
      const pay2 = await EmployeeReceivableAdminService.recordRepaymentWithAdmin({
        adminDb: db,
        actor,
        businessId: "biz_a",
        receivableId: "rec_partial",
        amount: 4000,
        paymentMethod: "BANK",
        idempotencyKey: key2,
      });
      expect(pay2.replayed).toBe(false);
      expect(pay2.updatedReceivable.outstandingAmount).toBe(2000);
      expect(db.__store.employee_receivables.rec_partial.repayments).toHaveLength(2);
      expect(Object.keys(db.__store.ledger_transactions || {})).toHaveLength(2);

      // Client repository rejects missing idempotencyKey fail-closed
      Object.defineProperty(auth, "currentUser", {
        configurable: true,
        value: { uid: "u_owner", getIdToken: vi.fn().mockResolvedValue("jwt") },
      });
      await expect(
        EmployeeReceivableRepository.recordRepayment("rec_partial", {
          businessId: "biz_a",
          amount: 1000,
          paymentMethod: "BANK",
          recordedBy: { id: "u_owner", name: "Owner", role: "OWNER" },
          idempotencyKey: "",
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });
    });
  });
});
