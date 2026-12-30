import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import http from "http";
import {
  AUTHORITATIVE_SNAPSHOT_COLLECTION,
  AUTHORITATIVE_SNAPSHOT_HASH_VERSION,
  buildAuthoritativeSnapshotId,
  computeAuthoritativeSnapshotHash,
  verifyAuthoritativeSnapshotForSealing,
  PayrollSnapshotAdminService,
} from "../../../domains/payroll/services/PayrollSnapshotAdminService";
import { PayrollSealingAdminService } from "../../../domains/payroll/services/PayrollSealingAdminService";
import { ServerApprovalGateway } from "../../../modules/workflow/approval/ServerApprovalGateway";
import { ApprovalExecutionWorker } from "../../../modules/workflow/approval/ApprovalExecutionWorker";
import { ApprovalHashingService } from "../../../modules/workflow/approval/ApprovalHashingService";
import { PayrollRepository } from "../../../repositories/PayrollRepository";
import { ApprovalGatewayClient } from "../../../modules/workflow/approval/ApprovalGatewayClient";
import { auth as clientAuth } from "../../../lib/firebase";

// ---------------------------------------------------------------------------
// Transactional In-Memory Admin Firestore Double (for Express E2E & unit tests)
// ---------------------------------------------------------------------------
function createTransactionalDb(seed: Record<string, Record<string, any>> = {}) {
  const store: Record<string, Record<string, any>> = {};
  for (const [col, docs] of Object.entries(seed)) {
    store[col] = {};
    for (const [id, data] of Object.entries(docs)) {
      store[col][id] = JSON.parse(JSON.stringify(data));
    }
  }

  const makeDocRef = (col: string, id: string) => ({
    id,
    path: `${col}/${id}`,
    __col: col,
    __id: id,
    async get() {
      const data = store[col]?.[id];
      return {
        exists: Boolean(data),
        id,
        data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
      };
    },
    async update(patch: Record<string, any>) {
      if (!store[col]) store[col] = {};
      store[col][id] = { ...(store[col][id] || {}), ...JSON.parse(JSON.stringify(patch)) };
    },
  });

  const makeQuery = (col: string, filters: Array<{ field: string; val: any }> = []) => ({
    __isQuery: true,
    where(field: string, _op: string, val: any) {
      return makeQuery(col, [...filters, { field, val }]);
    },
    limit(_n: number) {
      return makeQuery(col, filters);
    },
    async get() {
      const docs = Object.entries(store[col] || {})
        .filter(([, data]) => filters.every((f) => data?.[f.field] === f.val))
        .map(([id, data]) => ({
          id,
          ref: makeDocRef(col, id),
          data: () => JSON.parse(JSON.stringify(data)),
        }));
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  let queue: Promise<any> = Promise.resolve();
  const db: any = {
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
            store[ref.__col][ref.__id] = {
              ...(store[ref.__col][ref.__id] || {}),
              ...JSON.parse(JSON.stringify(patch)),
            };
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
  return db;
}

const BIZ = "biz_r4a";
const CYCLE_ID = "cyc_r4a_01";

function makeBaseCycle(): any {
  return {
    id: CYCLE_ID,
    business_id: BIZ,
    businessId: BIZ,
    branchId: "br_pap",
    departmentId: "dept_ops",
    cycleName: "Paie R4-A",
    label: "Paie R4-A",
    startDate: "2026-11-01",
    endDate: "2026-11-15",
    effectiveAccountingDate: "2026-11-15",
    currency: "HTG",
    status: "CALCULATED",
    createdBy: "uid_maker_1",
    generated_by: "uid_maker_1",
    calculatedBy: "uid_maker_1",
    policyId: "pol_tax_v1",
    policyVersion: 2,
    policySnapshot: {
      policyId: "pol_tax_v1",
      version: 2,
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
  };
}

function makeBaseRecord(): any {
  // Balanced payroll record:
  // gross 20,000 HTG (2,000,000 cents)
  // onaEmp 6% = 120,000; ofatmaEmp 2% = 40,000; debts = 100,000; manual = 50,000; net = 1,690,000
  // Sum credits = 1,690,000 + 120,000 + 40,000 + 100,000 + 50,000 = 2,000,000 == gross
  return {
    id: "rec_r4a_01",
    payroll_cycle_id: CYCLE_ID,
    cycleId: CYCLE_ID,
    business_id: BIZ,
    businessId: BIZ,
    branch_id: "br_pap",
    department_id: "dept_ops",
    employeeId: "emp_r4a_1",
    employeeName: "Alice Jean",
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
    debts_deduction_cents: 100000,
    advancesTreated: 1000,
    manual_deductions_cents: 50000,
    manualDeductions: 500,
    bonuses_cents: 0,
    overtime_cents: 0,
    absence_penalty_cents: 0,
    late_penalty_cents: 0,
    other_tax_employee_cents: 0,
    iri_employee_cents: 0,
    survival_floor_subsidy_cents: 0,
    protectionRuleEnforced: false,
    net_salary_cents: 1690000,
    netPaid: 16900,
    status: "CALCULATED",
  };
}

describe("GATE PAYROLL-02C-R4-A — Remédiation des 4 Bloqueurs P0", () => {
  const originalFetch = globalThis.fetch;
  const originalHmac = process.env.FORENSIC_HMAC_SECRET_V2;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_r4a_forensic_hmac_secret_v2_min_32_bytes";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalHmac === undefined) {
      delete process.env.FORENSIC_HMAC_SECRET_V2;
    } else {
      process.env.FORENSIC_HMAC_SECRET_V2 = originalHmac;
    }
  });

  // =========================================================================
  // R4-A1 (P0-1) — Worker fail-closed hardening
  // =========================================================================
  describe("R4-A1 (P0-1): ApprovalExecutionWorker fail-closed (sourceHash, multi-step completeness, human approver)", () => {
    it("rejects missing sourceHash, altered sourceHash, partial multi-step approval, and SYSTEM approver", async () => {
      const cycle = makeBaseCycle();
      const record = makeBaseRecord();
      const snapId = buildAuthoritativeSnapshotId(BIZ, CYCLE_ID);
      const snapHash = computeAuthoritativeSnapshotHash({
        businessId: BIZ,
        cycleId: CYCLE_ID,
        startDate: cycle.startDate,
        endDate: cycle.endDate,
        currency: "HTG",
        cycle,
        records: [record],
      });

      const validSourceHash = ApprovalHashingService.computePayrollSourceHash({
        cycleId: CYCLE_ID,
        business_id: BIZ,
        totalGrossCents: 2000000,
        totalNetCents: 1690000,
        totalEmployerDeductionsCents: 0,
        currency: "HTG",
        effectiveAccountingDate: "2026-11-15",
        employees: [
          {
            employeeId: "emp_r4a_1",
            employeeName: "Alice Jean",
            grossCents: 2000000,
            netCents: 1690000,
            employerTaxesCents: 0,
            employeeDeductionsCents: 0,
            advancesCents: 0,
          },
        ],
      });

      const cases: Array<{ name: string; instancePatch: Record<string, any>; expectedError: string }> = [
        {
          name: "missing sourceHash",
          instancePatch: { sourceHash: "" },
          expectedError: "MISSING_SOURCE_HASH",
        },
        {
          name: "altered sourceHash",
          instancePatch: { sourceHash: "tampered_hash_deadbeef" },
          expectedError: "PAYLOAD_MUTATION_DETECTED",
        },
        {
          name: "partial multi-step approval (1 of 2 steps)",
          instancePatch: {
            sourceHash: validSourceHash,
            policySnapshot: { policyId: "pol_2", policyVersion: 1, name: "2-step", minLevels: 2, steps: [{ level: 1, roleRequired: "ADMIN" }, { level: 2, roleRequired: "OWNER" }] },
            steps: [
              { id: "step_1", level: 1, roleRequired: "ADMIN", status: "APPROVED", actedBy: "uid_admin_1", actedByRole: "ADMIN" },
              { id: "step_2", level: 2, roleRequired: "OWNER", status: "PENDING" },
            ],
          },
          expectedError: "INCOMPLETE_APPROVAL_STEPS",
        },
        {
          name: "SYSTEM actedBy",
          instancePatch: {
            sourceHash: validSourceHash,
            steps: [{ id: "step_1", level: 1, roleRequired: "OWNER", status: "APPROVED", actedBy: "SYSTEM", actedByRole: "OWNER" }],
          },
          expectedError: "MISSING_VERIFIED_HUMAN_APPROVER",
        },
        {
          name: "missing authoritative snapshot binding on instance",
          instancePatch: {
            sourceHash: validSourceHash,
            authoritativeSnapshotId: "",
            authoritativeSnapshotHash: "",
          },
          expectedError: "MISSING_AUTHORITATIVE_SNAPSHOT",
        },
      ];

      for (const tc of cases) {
        const db = createTransactionalDb({
          payroll_cycles: { [CYCLE_ID]: cycle },
          payroll_records: { [record.id]: record },
          [AUTHORITATIVE_SNAPSHOT_COLLECTION]: {
            [snapId]: {
              id: snapId,
              business_id: BIZ,
              businessId: BIZ,
              payroll_cycle_id: CYCLE_ID,
              cycleId: CYCLE_ID,
              startDate: cycle.startDate,
              endDate: cycle.endDate,
              currency: "HTG",
              recordsCount: 1,
              recordIds: [record.id],
              hashVersion: AUTHORITATIVE_SNAPSHOT_HASH_VERSION,
              integrityHash: snapHash,
              authoritative: true,
              immutable: true,
              source: "SERVER_ADMIN_SDK",
              createdBy: "uid_maker_1",
              createdAt: "2026-11-15T10:00:00.000Z",
            },
          },
          approval_instances: {
            app_1: {
              id: "app_1",
              business_id: BIZ,
              businessId: BIZ,
              entityType: "PAYROLL",
              entityId: CYCLE_ID,
              status: "EXECUTION_PENDING",
              requesterId: "uid_maker_1",
              initiatorId: "uid_maker_1",
              sourceHash: validSourceHash,
              authoritativeSnapshotId: snapId,
              authoritativeSnapshotHash: snapHash,
              policySnapshot: { policyId: "pol_1", policyVersion: 1, name: "1-step", minLevels: 1, steps: [{ level: 1, roleRequired: "OWNER" }] },
              steps: [{ id: "step_1", level: 1, roleRequired: "OWNER", status: "APPROVED", actedBy: "uid_owner_checker", actedByRole: "OWNER" }],
              ...tc.instancePatch,
            },
          },
        });

        const worker = new ApprovalExecutionWorker(db);
        const res = await worker.executeApprovedPayroll({ instanceId: "app_1", workerId: "w_test" });
        expect(res.success, `Expected failure for case: ${tc.name}`).toBe(false);
        expect(res.error || "").toContain(tc.expectedError);
        expect(db.store.payroll_cycles[CYCLE_ID].status).toBe("CALCULATED");
      }
    });
  });

  // =========================================================================
  // R4-A2 (P0-2) — Real Express HTTP E2E + UI Repository Wiring
  // =========================================================================
  describe("R4-A2 (P0-2): Real Express HTTP routes E2E & UI repository wiring", () => {
    it("executes real Express HTTP chain: POST /snapshot -> POST /approvals/payroll/initiate -> POST /approvals/:id/decide -> Worker -> SEALED, and blocks missing snapshot", async () => {
      const db = createTransactionalDb({
        payroll_cycles: { [CYCLE_ID]: makeBaseCycle() },
        payroll_records: { rec_r4a_01: makeBaseRecord() },
      });

      // Build a real Express server exposing the exact Payroll Snapshot + Approval + Seal route contracts
      const app = express();
      app.use(express.json());

      // Inject authenticated user from test header (simulating verified Firebase ID token in Express middleware)
      app.use((req: any, _res, next) => {
        const uid = String(req.headers["x-test-uid"] || "");
        const role = String(req.headers["x-test-role"] || "");
        const biz = String(req.headers["x-test-biz"] || BIZ);
        req.user = { uid, role, business_id: biz, email: `${uid}@finops.test`, accountStatus: "ACTIVE", isSuperAdmin: false };
        next();
      });

      app.post("/api/payroll/cycles/:cycleId/snapshot", async (req: any, res) => {
        try {
          const result = await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
            adminDb: db,
            actor: req.user,
            businessId: req.user.business_id,
            cycleId: req.params.cycleId,
          });
          return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
        } catch (err: any) {
          const code = err?.code || "SNAPSHOT_FAILED";
          const status = code === "SNAPSHOT_CONFLICT" ? 409 : code === "FORBIDDEN_TENANT_ACCESS" || code === "FORBIDDEN_ROLE" ? 403 : 400;
          return res.status(status).json({ success: false, error: code, message: err?.message });
        }
      });

      app.post("/api/approvals/payroll/initiate", async (req: any, res) => {
        try {
          const gateway = new ServerApprovalGateway(db);
          const result = await gateway.initiatePayrollApproval({
            businessId: req.user.business_id,
            cycleId: req.body.cycleId,
            requesterId: req.user.uid,
            requesterRole: req.user.role,
          });
          return res.status(201).json({ success: true, ...result });
        } catch (err: any) {
          const code = err?.code || "INITIATION_FAILED";
          const status = code === "MISSING_AUTHORITATIVE_SNAPSHOT" || code.startsWith("SNAPSHOT_") ? 409 : 400;
          return res.status(status).json({ success: false, error: code, message: err?.message });
        }
      });

      app.post("/api/approvals/:instanceId/decide", async (req: any, res) => {
        try {
          const gateway = new ServerApprovalGateway(db);
          const result = await gateway.submitStepDecision({
            businessId: req.user.business_id,
            instanceId: req.params.instanceId,
            actorUid: req.user.uid,
            actorRole: req.user.role,
            action: req.body.action,
            comment: req.body.comment,
          });
          let execResult: any = null;
          if (result.finalApproved && result.status === "EXECUTION_PENDING") {
            const worker = new ApprovalExecutionWorker(db);
            execResult = await worker.executeApprovedPayroll({ instanceId: req.params.instanceId, workerId: "w_http_e2e" });
          }
          return res.status(200).json({ success: true, ...result, execResult });
        } catch (err: any) {
          return res.status(403).json({ success: false, error: err?.code || "DECIDE_FAILED", message: err?.message });
        }
      });

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 1. Attempting approval initiation WITHOUT authoritative snapshot MUST FAIL (409 MISSING_AUTHORITATIVE_SNAPSHOT)
        const noSnapInit = await originalFetch(`${baseUrl}/api/approvals/payroll/initiate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-test-uid": "uid_maker_1", "x-test-role": "PAYROLL_MANAGER" },
          body: JSON.stringify({ cycleId: CYCLE_ID }),
        });
        expect(noSnapInit.status).toBe(409);
        const noSnapBody = await noSnapInit.json();
        expect(noSnapBody.error).toBe("MISSING_AUTHORITATIVE_SNAPSHOT");

        // 2. Create authoritative snapshot via real HTTP POST /api/payroll/cycles/:cycleId/snapshot
        const snapRes1 = await originalFetch(`${baseUrl}/api/payroll/cycles/${CYCLE_ID}/snapshot`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-test-uid": "uid_maker_1", "x-test-role": "PAYROLL_MANAGER" },
          body: JSON.stringify({ businessId: BIZ }),
        });
        expect(snapRes1.status).toBe(201);
        const snapBody1 = await snapRes1.json();
        expect(snapBody1.replayed).toBe(false);
        expect(snapBody1.snapshot.hashVersion).toBe("v2");

        // 2b. Idempotent replay returns 200 replayed:true with zero duplication
        const snapRes2 = await originalFetch(`${baseUrl}/api/payroll/cycles/${CYCLE_ID}/snapshot`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-test-uid": "uid_maker_1", "x-test-role": "PAYROLL_MANAGER" },
          body: JSON.stringify({ businessId: BIZ }),
        });
        expect(snapRes2.status).toBe(200);
        const snapBody2 = await snapRes2.json();
        expect(snapBody2.replayed).toBe(true);
        expect(snapBody2.snapshot.id).toBe(snapBody1.snapshot.id);
        expect(Object.keys(db.store[AUTHORITATIVE_SNAPSHOT_COLLECTION] || {})).toHaveLength(1);

        // 3. Initiate approval via real HTTP -> binds authoritativeSnapshotId & Hash
        const initRes = await originalFetch(`${baseUrl}/api/approvals/payroll/initiate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-test-uid": "uid_maker_1", "x-test-role": "PAYROLL_MANAGER" },
          body: JSON.stringify({ cycleId: CYCLE_ID }),
        });
        expect(initRes.status).toBe(201);
        const initBody = await initRes.json();
        const storedInst = db.store.approval_instances[initBody.instanceId];
        expect(storedInst.authoritativeSnapshotId).toBe(snapBody1.snapshot.id);
        expect(storedInst.authoritativeSnapshotHash).toBe(snapBody1.snapshot.integrityHash);

        // 4. Approve via real HTTP by human OWNER Checker -> Worker -> SEALED
        const decideRes = await originalFetch(`${baseUrl}/api/approvals/${initBody.instanceId}/decide`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-test-uid": "uid_owner_checker", "x-test-role": "OWNER" },
          body: JSON.stringify({ action: "APPROVE", comment: "Verified R4-A E2E" }),
        });
        expect(decideRes.status).toBe(200);
        const decideBody = await decideRes.json();
        expect(decideBody.finalApproved).toBe(true);
        expect(decideBody.execResult?.success).toBe(true);
        expect(db.store.payroll_cycles[CYCLE_ID].status).toBe("SEALED");
        expect(db.store.payroll_cycles[CYCLE_ID].authoritativeSnapshotId).toBe(snapBody1.snapshot.id);
        expect(db.store.payroll_cycles[CYCLE_ID].authoritativeSnapshotHash).toBe(snapBody1.snapshot.integrityHash);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("wires PayrollRepository.sealCycleBackend and ApprovalGatewayClient.initiatePayrollApproval to call /snapshot first and abort if /snapshot fails", async () => {
      const origUser = (clientAuth as any).currentUser;
      Object.defineProperty(clientAuth, "currentUser", {
        configurable: true,
        value: { uid: "uid_owner_1", getIdToken: async () => "fake_id_token" },
      });

      try {
        // Case A: /snapshot fails (409 SNAPSHOT_CONFLICT) -> /seal MUST NOT be called
        const callsFail: string[] = [];
        globalThis.fetch = vi.fn(async (input: any) => {
          const url = String(input);
          callsFail.push(url);
          if (url.includes("/snapshot")) {
            return new Response(JSON.stringify({ success: false, error: "SNAPSHOT_CONFLICT", message: "Conflict" }), {
              status: 409,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }) as any;

        await expect(
          PayrollRepository.sealCycleBackend({ cycleId: CYCLE_ID, businessId: BIZ })
        ).rejects.toThrow();
        expect(callsFail.some((u) => u.includes("/snapshot"))).toBe(true);
        expect(callsFail.some((u) => u.includes("/seal"))).toBe(false);

        // Case B: /snapshot fails -> ApprovalGatewayClient.initiatePayrollApproval MUST NOT call /api/approvals/payroll/initiate
        const approvalCallsFail: string[] = [];
        globalThis.fetch = vi.fn(async (input: any) => {
          const url = String(input);
          approvalCallsFail.push(url);
          return new Response(JSON.stringify({ success: false, error: "EMPTY_PAYROLL_RECORDS", message: "Empty" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }) as any;

        await expect(ApprovalGatewayClient.initiatePayrollApproval(CYCLE_ID, BIZ)).rejects.toThrow();
        expect(approvalCallsFail.some((u) => u.includes("/snapshot"))).toBe(true);
        expect(approvalCallsFail.some((u) => u.includes("/api/approvals/payroll/initiate"))).toBe(false);

        // Case C: /snapshot succeeds -> /seal receives expectedAuthoritativeSnapshotId & expectedAuthoritativeSnapshotHash
        const sealBodies: any[] = [];
        globalThis.fetch = vi.fn(async (input: any, init?: any) => {
          const url = String(input);
          if (url.includes("/snapshot")) {
            return new Response(
              JSON.stringify({
                success: true,
                replayed: false,
                snapshot: { id: "snap_v2_abc", integrityHash: "hash_v2_xyz" },
              }),
              { status: 201, headers: { "Content-Type": "application/json" } }
            );
          }
          if (url.includes("/seal")) {
            sealBodies.push(JSON.parse(init.body));
            return new Response(
              JSON.stringify({
                success: true,
                replayed: false,
                cycle: { id: CYCLE_ID, status: "SEALED" },
                payslipsCount: 1,
                ledgerTransactions: [],
                sealSignature: "sig_1",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }) as any;

        const sealOut = await PayrollRepository.sealCycleBackend({ cycleId: CYCLE_ID, businessId: BIZ });
        expect(sealOut.cycle.status).toBe("SEALED");
        expect(sealBodies).toHaveLength(1);
        expect(sealBodies[0].expectedAuthoritativeSnapshotId).toBe("snap_v2_abc");
        expect(sealBodies[0].expectedAuthoritativeSnapshotHash).toBe("hash_v2_xyz");
      } finally {
        Object.defineProperty(clientAuth, "currentUser", { configurable: true, value: origUser });
      }
    });
  });

  // =========================================================================
  // R4-A3 (P0-3) — Physical separation & anti-squatting
  // =========================================================================
  describe("R4-A3 (P0-3): Physical collection separation & anti-squatting", () => {
    it("stores authoritative snapshots in payroll_authoritative_snapshots and is completely unblocked by CLIENT_PREVIEW in payroll_input_snapshots", async () => {
      expect(AUTHORITATIVE_SNAPSHOT_COLLECTION).toBe("payroll_authoritative_snapshots");
      const snapId = buildAuthoritativeSnapshotId(BIZ, CYCLE_ID);

      // Plant a squatting CLIENT_PREVIEW document in legacy/preview collection with the exact same ID & cycleId
      const db = createTransactionalDb({
        payroll_cycles: { [CYCLE_ID]: makeBaseCycle() },
        payroll_records: { rec_r4a_01: makeBaseRecord() },
        payroll_input_snapshots: {
          [snapId]: {
            id: snapId,
            business_id: "biz_attacker_b",
            payroll_cycle_id: CYCLE_ID,
            authoritative: false,
            source: "CLIENT_PREVIEW",
          },
        },
      });

      const res = await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: db,
        actor: { uid: "uid_maker_1", role: "PAYROLL_MANAGER", business_id: BIZ, isSuperAdmin: false } as any,
        businessId: BIZ,
        cycleId: CYCLE_ID,
      });

      expect(res.replayed).toBe(false);
      expect(res.snapshot.id).toBe(snapId);
      expect(db.store[AUTHORITATIVE_SNAPSHOT_COLLECTION][snapId].authoritative).toBe(true);
      expect(db.store[AUTHORITATIVE_SNAPSHOT_COLLECTION][snapId].hashVersion).toBe("v2");

      // Sealing rejects a CLIENT_PREVIEW snapshot object even if passed directly
      let untrustedErr: any = null;
      try {
        verifyAuthoritativeSnapshotForSealing({
          snapshot: db.store.payroll_input_snapshots[snapId],
          businessId: BIZ,
          cycle: makeBaseCycle(),
          records: [makeBaseRecord()],
        });
      } catch (err) {
        untrustedErr = err;
      }
      expect(untrustedErr?.code).toBe("UNTRUSTED_CLIENT_SNAPSHOT");
    });
  });

  // =========================================================================
  // R4-A4 (P0-4) — Financial SHA-256 Hash v2 & Collision-Free ID
  // =========================================================================
  describe("R4-A4 (P0-4): Complete financial/GL/analytical SHA-256 v2 hash & injective ID", () => {
    it("eliminates separator and sanitization ID collisions across tenants and cycles", () => {
      const id1 = buildAuthoritativeSnapshotId("biz_a", "c");
      const id2 = buildAuthoritativeSnapshotId("biz", "a_c");
      const id3 = buildAuthoritativeSnapshotId("biz.1", "c");
      const id4 = buildAuthoritativeSnapshotId("biz_1", "c");

      expect(id1).toMatch(/^snap_v2_[0-9a-f]{32}$/);
      expect(id1).not.toBe(id2);
      expect(id3).not.toBe(id4);
      expect(id1).toBe(buildAuthoritativeSnapshotId("biz_a", "c"));
    });

    it("invalidates hash on individual mutation of EVERY critical financial, fiscal, GL, and analytical field", () => {
      const baseCycle = makeBaseCycle();
      const baseRec = makeBaseRecord();
      const baseHash = computeAuthoritativeSnapshotHash({
        businessId: BIZ,
        cycleId: CYCLE_ID,
        startDate: baseCycle.startDate,
        endDate: baseCycle.endDate,
        currency: "HTG",
        cycle: baseCycle,
        records: [baseRec],
      });

      const mutations: Array<{ label: string; cycle?: any; record?: any }> = [
        { label: "gross_salary_cents", record: { ...baseRec, gross_salary_cents: 2000100, grossSalary: 20001 } },
        { label: "net_salary_cents", record: { ...baseRec, net_salary_cents: 1690100, netPaid: 16901 } },
        { label: "cnss_employee_cents", record: { ...baseRec, cnss_employee_cents: 120100, cnssDeduction: 1201 } },
        { label: "cnss_employer_cents", record: { ...baseRec, cnss_employer_cents: 125000 } },
        { label: "cns_employee_cents", record: { ...baseRec, cns_employee_cents: 40100, cnsDeduction: 401 } },
        { label: "cns_employer_cents", record: { ...baseRec, cns_employer_cents: 65000 } },
        { label: "employer_contributions_cents", record: { ...baseRec, employer_contributions_cents: 190000 } },
        { label: "iri_employee_cents", record: { ...baseRec, iri_employee_cents: 5000 } },
        { label: "other_tax_employee_cents", record: { ...baseRec, other_tax_employee_cents: 2500 } },
        { label: "manual_deductions_cents", record: { ...baseRec, manual_deductions_cents: 55000, manualDeductions: 550 } },
        { label: "debts_deduction_cents", record: { ...baseRec, debts_deduction_cents: 110000, advancesTreated: 1100 } },
        { label: "advancesTreated (when cents omitted)", record: { ...baseRec, debts_deduction_cents: undefined, advancesTreated: 1100 } },
        { label: "bonuses_cents", record: { ...baseRec, bonuses_cents: 10000 } },
        { label: "overtime_cents", record: { ...baseRec, overtime_cents: 15000 } },
        { label: "absence_penalty_cents", record: { ...baseRec, absence_penalty_cents: 8000 } },
        { label: "late_penalty_cents", record: { ...baseRec, late_penalty_cents: 3000 } },
        { label: "protectionRuleEnforced", record: { ...baseRec, protectionRuleEnforced: true } },
        { label: "branch_id", record: { ...baseRec, branch_id: "br_cap" } },
        { label: "department_id", record: { ...baseRec, department_id: "dept_fin" } },
        { label: "policySnapshot.onaEmployerRate", cycle: { ...baseCycle, policySnapshot: { ...baseCycle.policySnapshot, onaEmployerRate: 0.08 } } },
        { label: "effectiveAccountingDate", cycle: { ...baseCycle, effectiveAccountingDate: "2026-11-20" } },
      ];

      for (const m of mutations) {
        const mutatedHash = computeAuthoritativeSnapshotHash({
          businessId: BIZ,
          cycleId: CYCLE_ID,
          startDate: (m.cycle || baseCycle).startDate,
          endDate: (m.cycle || baseCycle).endDate,
          currency: "HTG",
          cycle: m.cycle || baseCycle,
          records: [m.record || baseRec],
        });
        expect(mutatedHash, `Hash MUST change when mutating ${m.label}`).not.toBe(baseHash);
      }
    });

    it("rejects NaN, Infinity, -Infinity, invalid numeric strings, incompatible hashVersion, and post-snapshot employer tax tampering at sealing", async () => {
      const baseCycle = makeBaseCycle();
      const baseRec = makeBaseRecord();

      for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "12abc"]) {
        let numErr: any = null;
        try {
          computeAuthoritativeSnapshotHash({
            businessId: BIZ,
            cycleId: CYCLE_ID,
            startDate: baseCycle.startDate,
            endDate: baseCycle.endDate,
            currency: "HTG",
            cycle: baseCycle,
            records: [{ ...baseRec, cnss_employer_cents: badVal }],
          });
        } catch (err) {
          numErr = err;
        }
        expect(numErr?.code).toBe("INVALID_SNAPSHOT_NUMERIC");
      }

      // Incompatible legacy version rejected fail-closed
      let verErr: any = null;
      try {
        verifyAuthoritativeSnapshotForSealing({
          snapshot: {
            id: buildAuthoritativeSnapshotId(BIZ, CYCLE_ID),
            business_id: BIZ,
            payroll_cycle_id: CYCLE_ID,
            startDate: baseCycle.startDate,
            endDate: baseCycle.endDate,
            currency: "HTG",
            recordsCount: 1,
            hashVersion: "v1",
            integrityHash: "old_hash",
            authoritative: true,
            immutable: true,
            source: "SERVER_ADMIN_SDK",
          },
          businessId: BIZ,
          cycle: baseCycle,
          records: [baseRec],
        });
      } catch (err) {
        verErr = err;
      }
      expect(verErr?.code).toBe("INCOMPATIBLE_SNAPSHOT_VERSION");

      // Post-snapshot tampering of cnss_employer_cents or branch_id -> sealing fails closed with SNAPSHOT_HASH_MISMATCH
      const db = createTransactionalDb({
        payroll_cycles: { [CYCLE_ID]: baseCycle },
        payroll_records: { [baseRec.id]: baseRec },
      });

      await PayrollSnapshotAdminService.createAuthoritativeSnapshotWithAdmin({
        adminDb: db,
        actor: { uid: "uid_maker_1", role: "PAYROLL_MANAGER", business_id: BIZ, isSuperAdmin: false } as any,
        businessId: BIZ,
        cycleId: CYCLE_ID,
      });

      // Attacker mutates employer contribution (keeping GL balanced) & branch_id AFTER snapshot creation
      db.store.payroll_records[baseRec.id].cnss_employer_cents = 200000;
      db.store.payroll_records[baseRec.id].employer_contributions_cents = 260000;
      db.store.payroll_records[baseRec.id].branch_id = "br_tampered";

      let sealErr: any = null;
      try {
        await PayrollSealingAdminService.sealPayrollCycle({
          adminDb: db,
          actor: { uid: "uid_owner_checker", role: "OWNER", business_id: BIZ, isSuperAdmin: false } as any,
          cycleId: CYCLE_ID,
          idempotencyKey: "idem_tampered_seal",
          body: { businessId: BIZ },
        });
      } catch (err) {
        sealErr = err;
      }
      expect(sealErr?.code).toBe("SNAPSHOT_HASH_MISMATCH");
    });
  });
});
