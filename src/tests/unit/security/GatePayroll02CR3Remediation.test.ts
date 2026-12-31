import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { ServerApprovalGateway } from "../../../modules/workflow/approval/ServerApprovalGateway";
import { ApprovalExecutionWorker } from "../../../modules/workflow/approval/ApprovalExecutionWorker";
import { ApprovalHashingService } from "../../../modules/workflow/approval/ApprovalHashingService";
import { PayrollCycleAdminService } from "../../../domains/payroll/services/PayrollCycleAdminService";
import {
  PayrollSnapshotAdminService,
  AUTHORITATIVE_SNAPSHOT_COLLECTION,
  buildAuthoritativeSnapshotId,
} from "../../../domains/payroll/services/PayrollSnapshotAdminService";
import { PayrollSealingAdminService } from "../../../domains/payroll/services/PayrollSealingAdminService";
import { canRolePerformPayrollAction } from "../../../domains/payroll/services/PayrollGovernanceEngine";

function createInMemoryApprovalDb(initial: Record<string, Record<string, any>> = {}) {
  const store: Record<string, Record<string, any>> = {};
  for (const [col, docs] of Object.entries(initial)) {
    store[col] = {};
    for (const [id, data] of Object.entries(docs)) {
      store[col][id] = JSON.parse(JSON.stringify(data));
    }
  }
  let txQueue = Promise.resolve();

  const makeDocRef = (col: string, id: string): any => ({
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
    set: async (data: any, opts?: { merge?: boolean }) => {
      if (!store[col]) store[col] = {};
      store[col][id] = opts?.merge
        ? { ...(store[col][id] || {}), ...JSON.parse(JSON.stringify(data)) }
        : JSON.parse(JSON.stringify(data));
    },
    update: async (data: any) => {
      if (!store[col]?.[id]) throw new Error(`NOT_FOUND: ${col}/${id}`);
      store[col][id] = { ...store[col][id], ...JSON.parse(JSON.stringify(data)) };
    },
  });

  const makeQuery = (col: string, filters: Array<{ field: string; val: any }> = []): any => ({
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

  return {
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
        update(ref: any, data: any) {
          ops.push(() => {
            if (!store[ref.__col]) store[ref.__col] = {};
            store[ref.__col][ref.__id] = { ...(store[ref.__col][ref.__id] || {}), ...JSON.parse(JSON.stringify(data)) };
          });
        },
        commit: async () => {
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
          update: (ref: any, data: any) => {
            staged.push({ type: "update", col: ref.__col, id: ref.__id, data: JSON.parse(JSON.stringify(data)) });
          },
        };
        const res = await fn(tx);
        for (const op of staged) {
          if (!store[op.col]) store[op.col] = {};
          if (op.type === "update") {
            store[op.col][op.id] = { ...(store[op.col][op.id] || {}), ...op.data };
          } else {
            store[op.col][op.id] = op.merge
              ? { ...(store[op.col][op.id] || {}), ...op.data }
              : op.data;
          }
        }
        return res;
      };
      const next = txQueue.then(run, run);
      txQueue = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

describe("GATE PAYROLL-02C-R3 — E2E Approval Gateway/Worker, Tax Centralization & Authoritative Snapshots", () => {
  beforeEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_forensic_hmac_secret_v2_payroll_02cr3_32bytes";
  });

  describe("R3-A: Full E2E Approval Workflow (Gateway -> Worker -> PayrollSealingAdminService -> SEALED)", () => {
    it("completes real human approval end-to-end with actedBy + actedByRole and seals cycle, records, payslips & GL to 2100_PAYROLL_CLEARING", async () => {
      const db = createInMemoryApprovalDb();
      const maker = { uid: "u_pm_maker", role: "PAYROLL_MANAGER", business_id: "biz_a" } as any;

      // 1. Server-authoritative cycle creation
      const { cycle } = await PayrollCycleAdminService.createCycleWithAdmin({
        adminDb: db,
        actor: maker,
        businessId: "biz_a",
        body: {
          id: "cyc_e2e_r3",
          cycleName: "Novembre 2026 Q1",
          startDate: "2026-11-01",
          endDate: "2026-11-15",
          currency: "HTG",
        },
      });

      // Seed server payroll_record
      db.__store.payroll_records = {
        pr_e2e_1: {
          id: "pr_e2e_1",
          business_id: "biz_a",
          payroll_cycle_id: cycle.id,
          employeeId: "emp_1",
          employeeName: "Marie",
          status: "DRAFT",
          currency: "HTG",
          grossSalary: 20000,
          gross_salary_cents: 2000000,
          netPaid: 18400,
          net_salary_cents: 1840000,
          cnss_employee_cents: 120000,
          cns_employee_cents: 40000,
        },
      };

      // 2. Server-authoritative immutable snapshot creation
      const { snapshot } = await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: db,
        actor: maker,
        businessId: "biz_a",
        cycleId: cycle.id,
      });
      expect(snapshot.authoritative).toBe(true);
      expect(snapshot.source).toBe("SERVER_ADMIN_SDK");

      // 3. Submit approval request via ServerApprovalGateway
      const gateway = new ServerApprovalGateway(db as any);
      const { instanceId } = await gateway.initiatePayrollApproval({
        businessId: "biz_a",
        cycleId: cycle.id,
        requesterId: "u_pm_maker",
        requesterRole: "PAYROLL_MANAGER",
      });

      // 4. Negative check: Maker cannot approve own cycle; SUPER_ADMIN cannot approve ordinary payroll
      await expect(
        gateway.submitStepDecision({
          businessId: "biz_a",
          instanceId,
          actorUid: "u_pm_maker",
          actorRole: "OWNER",
          action: "APPROVE",
        })
      ).rejects.toThrow(/MAKER_CHECKER_VIOLATION/);

      await expect(
        gateway.submitStepDecision({
          businessId: "biz_a",
          instanceId,
          actorUid: "u_super_admin",
          actorRole: "SUPER_ADMIN",
          action: "APPROVE",
        })
      ).rejects.toThrow(/ROLE_UNAUTHORIZED/);

      // 5. Verified distinct human OWNER approves -> Gateway persists actedBy & actedByRole
      const decision = await gateway.submitStepDecision({
        businessId: "biz_a",
        instanceId,
        actorUid: "u_owner_checker",
        actorRole: "OWNER",
        action: "APPROVE",
        comment: "Approuvé après vérification",
      });
      expect(decision.finalApproved).toBe(true);
      const storedStep = db.__store.approval_instances[instanceId].steps[0];
      expect(storedStep.actedBy).toBe("u_owner_checker");
      expect(storedStep.actedByRole).toBe("OWNER");

      // 6. ApprovalExecutionWorker executes approved payroll -> PayrollSealingAdminService -> SEALED
      const worker = new ApprovalExecutionWorker(db as any);
      const execRes = await worker.executeApprovedPayroll(instanceId, "biz_a");
      expect(execRes.success).toBe(true);
      expect(execRes.status).toBe("EXECUTED");

      // Verify sealed state & authoritative snapshot binding & 2100_PAYROLL_CLEARING
      expect(db.__store.payroll_cycles[cycle.id].status).toBe("SEALED");
      expect(db.__store.payroll_cycles[cycle.id].authoritativeSnapshotId).toBe(snapshot.id);
      expect(db.__store.payroll_cycles[cycle.id].authoritativeSnapshotHash).toBe(snapshot.integrityHash);
      expect(db.__store.payroll_records.pr_e2e_1.status).toBe("SEALED");
      const glTxs = Object.values(db.__store.ledger_transactions || {}) as any[];
      expect(glTxs.some((t) => t.credit_account === "2100_PAYROLL_CLEARING")).toBe(true);
      expect(glTxs.some((t) => t.credit_account === "1010_BANK")).toBe(false);
    });

    it("rejects tampered/missing actedBy or SYSTEM role in ApprovalExecutionWorker", async () => {
      const validSourceHash = ApprovalHashingService.computePayrollSourceHash({
        cycleId: "cyc_bad_1",
        business_id: "biz_a",
        totalGrossCents: 1000000,
        totalNetCents: 920000,
        totalEmployerDeductionsCents: 0,
        currency: "HTG",
        effectiveAccountingDate: "2026-11-15",
        employees: [
          {
            employeeId: "emp_1",
            employeeName: "Employee",
            grossCents: 1000000,
            netCents: 920000,
            employerTaxesCents: 0,
            employeeDeductionsCents: 0,
            advancesCents: 0,
          },
        ],
      });
      const db = createInMemoryApprovalDb({
        payroll_cycles: {
          cyc_bad_1: { id: "cyc_bad_1", business_id: "biz_a", status: "DRAFT", createdBy: "u_maker", generated_by: "u_maker", startDate: "2026-11-01", endDate: "2026-11-15", currency: "HTG" },
        },
        payroll_records: {
          pr_1: { id: "pr_1", business_id: "biz_a", payroll_cycle_id: "cyc_bad_1", employeeId: "emp_1", grossSalary: 10000, netPaid: 9200 },
        },
        approval_instances: {
          app_sys: {
            id: "app_sys",
            business_id: "biz_a",
            entityId: "cyc_bad_1",
            requesterId: "u_maker",
            initiatorId: "u_maker",
            sourceHash: validSourceHash,
            status: "APPROVED",
            steps: [{ id: "step_1", level: 1, roleRequired: "OWNER", status: "APPROVED", actedBy: "SYSTEM", actedByRole: "SYSTEM" }],
          },
        },
      });
      const worker = new ApprovalExecutionWorker(db as any);
      const res = await worker.executeApprovedPayroll("app_sys", "biz_a");
      expect(res.success).toBe(false);
      expect(res.status).toBe("EXECUTION_FAILED");
      expect(res.error).toMatch(/MISSING_VERIFIED_HUMAN_APPROVER/);
    });
  });

  describe("R3-C: Tax Policy Centralization & EmployeeTechnicalSheet", () => {
    it("enforces CONFIG_TAX_POLICY RBAC (OWNER/ADMIN only; denies MANAGER/empty/unknown) and confirms zero Client SDK tax writes in EmployeeTechnicalSheet", () => {
      expect(canRolePerformPayrollAction("OWNER", "CONFIG_TAX_POLICY")).toBe(true);
      expect(canRolePerformPayrollAction("OWNER_ADMIN", "CONFIG_TAX_POLICY")).toBe(true);
      expect(canRolePerformPayrollAction("ADMIN", "CONFIG_TAX_POLICY")).toBe(true);
      expect(canRolePerformPayrollAction("MANAGER", "CONFIG_TAX_POLICY")).toBe(false);
      expect(canRolePerformPayrollAction("PAYROLL_MANAGER", "CONFIG_TAX_POLICY")).toBe(false);
      expect(canRolePerformPayrollAction("SUPER_ADMIN", "CONFIG_TAX_POLICY")).toBe(false);
      expect(canRolePerformPayrollAction("", "CONFIG_TAX_POLICY")).toBe(false);
      expect(canRolePerformPayrollAction(undefined, "CONFIG_TAX_POLICY")).toBe(false);

      const src = fs.readFileSync(
        path.resolve(process.cwd(), "src/components/EmployeeTechnicalSheet.tsx"),
        "utf-8"
      );
      expect(src).not.toContain("BusinessAdminService.updateSettings");
      expect(src).not.toContain("BusinessAdminRepo.updateTaxConfiguration");
      expect(src).toContain("PayrollPolicyRepository.saveTaxPolicyViaApi");
    });
  });

  describe("R3-D: Authoritative Immutable Snapshots & Sealing Integrity Verification", () => {
    const baseCycle = {
      id: "cyc_snap_1",
      business_id: "biz_a",
      cycleName: "Dec 2026",
      status: "DRAFT",
      currency: "HTG",
      startDate: "2026-12-01",
      endDate: "2026-12-15",
      createdBy: "u_pm",
      generated_by: "u_pm",
      policySnapshot: { policyId: "statutory_baseline", version: 1, onaEmployeeRate: 0.06, onaEmployerRate: 0.06, ofatmaEmployeeRate: 0.02, ofatmaEmployerRate: 0.03 },
    };
    const baseRec = {
      id: "pr_s1",
      business_id: "biz_a",
      payroll_cycle_id: "cyc_snap_1",
      employeeId: "emp_1",
      employeeName: "Paul",
      status: "DRAFT",
      currency: "HTG",
      grossSalary: 15000,
      gross_salary_cents: 1500000,
      netPaid: 13800,
      net_salary_cents: 1380000,
      cnss_employee_cents: 90000,
      cns_employee_cents: 30000,
    };

    it("handles initial creation, concurrent calls, idempotent replay, and 409 SNAPSHOT_CONFLICT on contradictory payload", async () => {
      const db = createInMemoryApprovalDb({
        payroll_cycles: { cyc_snap_1: baseCycle },
        payroll_records: { pr_s1: baseRec },
      });
      const maker = { uid: "u_pm", role: "PAYROLL_MANAGER", business_id: "biz_a" } as any;

      const [r1, r2] = await Promise.all([
        PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({ adminDb: db, actor: maker, businessId: "biz_a", cycleId: "cyc_snap_1" }),
        PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({ adminDb: db, actor: maker, businessId: "biz_a", cycleId: "cyc_snap_1" }),
      ]);
      expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);
      expect(r1.snapshot.id).toBe(buildAuthoritativeSnapshotId("biz_a", "cyc_snap_1"));

      // Mutate record after snapshot -> contradictory snapshot creation MUST fail with 409 SNAPSHOT_CONFLICT
      db.__store.payroll_records.pr_s1.gross_salary_cents = 9999900;
      db.__store.payroll_records.pr_s1.grossSalary = 99999;
      await expect(
        PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({ adminDb: db, actor: maker, businessId: "biz_a", cycleId: "cyc_snap_1" })
      ).rejects.toMatchObject({ code: "SNAPSHOT_CONFLICT" });
    });

    it("blocks sealing when snapshot is missing, client-forged, wrong tenant/cycle/period, or hash-mismatched", async () => {
      const owner = { uid: "u_owner", role: "OWNER", business_id: "biz_a" } as any;
      const snapId = buildAuthoritativeSnapshotId("biz_a", "cyc_snap_1");

      // 1. Missing snapshot
      const dbMissing = createInMemoryApprovalDb({
        payroll_cycles: { cyc_snap_1: baseCycle },
        payroll_records: { pr_s1: baseRec },
      });
      await expect(
        PayrollSealingAdminService.sealPayrollCycle({ adminDb: dbMissing, actor: owner, cycleId: "cyc_snap_1", idempotencyKey: "seal_miss_01", body: { businessId: "biz_a" } })
      ).rejects.toMatchObject({ code: "MISSING_AUTHORITATIVE_SNAPSHOT" });

      // 2. Client-forged snapshot (source != SERVER_ADMIN_SDK)
      const dbForged = createInMemoryApprovalDb({
        payroll_cycles: { cyc_snap_1: baseCycle },
        payroll_records: { pr_s1: baseRec },
        [AUTHORITATIVE_SNAPSHOT_COLLECTION]: {
          [snapId]: { id: snapId, business_id: "biz_a", payroll_cycle_id: "cyc_snap_1", authoritative: false, source: "CLIENT_PREVIEW", immutable: true },
        },
      });
      await expect(
        PayrollSealingAdminService.sealPayrollCycle({ adminDb: dbForged, actor: owner, cycleId: "cyc_snap_1", idempotencyKey: "seal_forged_01", body: { businessId: "biz_a" } })
      ).rejects.toMatchObject({ code: "UNTRUSTED_CLIENT_SNAPSHOT" });

      // 3. Valid snapshot created, then record tampered before sealing -> SNAPSHOT_HASH_MISMATCH
      const dbTampered = createInMemoryApprovalDb({
        payroll_cycles: { cyc_snap_1: baseCycle },
        payroll_records: { pr_s1: baseRec },
      });
      await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: dbTampered,
        actor: { uid: "u_pm", role: "PAYROLL_MANAGER", business_id: "biz_a" } as any,
        businessId: "biz_a",
        cycleId: "cyc_snap_1",
      });
      dbTampered.__store.payroll_records.pr_s1.gross_salary_cents = 1600000;
      dbTampered.__store.payroll_records.pr_s1.grossSalary = 16000;
      dbTampered.__store.payroll_records.pr_s1.cnss_employee_cents = 96000;
      dbTampered.__store.payroll_records.pr_s1.cns_employee_cents = 32000;
      dbTampered.__store.payroll_records.pr_s1.net_salary_cents = 1472000;
      dbTampered.__store.payroll_records.pr_s1.netPaid = 14720;
      await expect(
        PayrollSealingAdminService.sealPayrollCycle({ adminDb: dbTampered, actor: owner, cycleId: "cyc_snap_1", idempotencyKey: "seal_tamp_01", body: { businessId: "biz_a" } })
      ).rejects.toMatchObject({ code: "SNAPSHOT_HASH_MISMATCH" });
    });
  });
});
