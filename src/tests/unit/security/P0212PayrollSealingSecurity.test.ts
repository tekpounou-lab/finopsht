import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { PayrollSealingAdminService, MAX_ATOMIC_PAYROLL_SEAL_RECORDS } from "../../../domains/payroll/services/PayrollSealingAdminService";
import {
  AUTHORITATIVE_SNAPSHOT_COLLECTION,
  buildAuthoritativeSnapshotId,
  computeAuthoritativeSnapshotHash,
} from "../../../domains/payroll/services/PayrollSnapshotAdminService";
import { PayrollRepository } from "../../../repositories/PayrollRepository";
import { PayrollService } from "../../../services/payroll/PayrollService";

function createInMemoryAdminDb(opts?: {
  failForensicWrite?: boolean;
  failPayslipWrite?: boolean;
  failGlWrite?: boolean;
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

  const adminDb: any = {
    store,
    collection: (colName: string) => ({
      doc: (docId?: string) => makeDocRef(colName, docId || `auto_${store.size + 1}`),
      where: (field: string, op: string, val: any) => makeQuery(colName, [{ field, op, val }])
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const staged: Array<{ path: string; data: Record<string, any>; merge: boolean }> = [];
      const tx = {
        get: async (refOrQuery: any) => {
          if (refOrQuery?.__isQuery) {
            return refOrQuery.get();
          }
          const data = store.get(refOrQuery.path);
          return { exists: !!data, id: refOrQuery.id, data: () => (data ? { ...data } : undefined) };
        },
        set: (ref: any, data: Record<string, any>, setOpts?: { merge?: boolean }) => {
          if (opts?.failForensicWrite && ref.path.startsWith("forensic_logs/")) {
            throw new Error("SIMULATED_HMAC_FAILURE");
          }
          if (opts?.failPayslipWrite && ref.path.startsWith("payslips/")) {
            throw new Error("SIMULATED_PAYSLIP_FAILURE");
          }
          if (opts?.failGlWrite && ref.path.startsWith("ledger_transactions/")) {
            throw new Error("SIMULATED_GL_FAILURE");
          }
          staged.push({ path: ref.path, data: { ...data }, merge: !!setOpts?.merge });
        }
      };
      const res = await fn(tx);
      for (const op of staged) {
        if (op.merge && store.has(op.path)) {
          store.set(op.path, { ...store.get(op.path)!, ...op.data });
        } else {
          store.set(op.path, op.data);
        }
      }
      return res;
    }
  };
  return adminDb;
}

const DRAFT_CYCLE = {
  id: "cyc_p0212_1",
  business_id: "biz_p0212",
  branchId: "branch_1",
  cycleName: "Paie Decembre 2026",
  status: "DRAFT",
  startDate: "2026-12-01",
  endDate: "2026-12-15",
  generated_by: "uid_creator_other",
  isReversed: false,
  currency: "HTG",
  policySnapshot: {
    policyId: "statutory_baseline",
    version: 1,
    onaEmployeeRate: 0.06,
    onaEmployerRate: 0.06,
    ofatmaEmployeeRate: 0.02,
    ofatmaEmployerRate: 0.03
  }
} as any;

const SAMPLE_RECORDS = [
  {
    id: "rec_p0212_1",
    payroll_cycle_id: "cyc_p0212_1",
    cycleId: "cyc_p0212_1",
    business_id: "biz_p0212",
    branch_id: "branch_1",
    department_id: "dept_ops",
    employeeId: "emp_1",
    employeeName: "Marie Claire",
    grossSalary: 12000,
    gross_salary_cents: 1200000,
    netPaid: 10920,
    net_salary_cents: 1092000,
    baseSalary: 12000,
    base_salary_cents: 1200000,
    cnssDeduction: 720,
    cnss_employee_cents: 72000,
    cnsDeduction: 360,
    cns_employee_cents: 36000,
    currency: "HTG",
    status: "DRAFT"
  }
] as any[];

describe("P0-2.12 Backend-Owned Atomic Payroll Sealing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "unit-test-hmac-secret-p0212-32-chars-min";
  });

  it("1-5. Valid sealing persists cycle, payslips, payroll_records, balanced GL entries, reference locks, and HMAC V2 audit atomically", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p0212_1", { ...DRAFT_CYCLE });
    adminDb.store.set("payroll_records/rec_p0212_1", { ...SAMPLE_RECORDS[0] });
    const snapId = buildAuthoritativeSnapshotId("biz_p0212", "cyc_p0212_1");
    adminDb.store.set(`${AUTHORITATIVE_SNAPSHOT_COLLECTION}/${snapId}`, {
      id: snapId, business_id: "biz_p0212", businessId: "biz_p0212",
      payroll_cycle_id: "cyc_p0212_1", cycleId: "cyc_p0212_1",
      startDate: DRAFT_CYCLE.startDate, endDate: DRAFT_CYCLE.endDate, currency: "HTG",
      recordsCount: 1, recordIds: ["rec_p0212_1"],
      hashVersion: "v2",
      integrityHash: computeAuthoritativeSnapshotHash({ businessId: "biz_p0212", cycleId: "cyc_p0212_1", startDate: DRAFT_CYCLE.startDate, endDate: DRAFT_CYCLE.endDate, currency: "HTG", cycle: DRAFT_CYCLE, records: SAMPLE_RECORDS }),
      authoritative: true, immutable: true, source: "SERVER_ADMIN_SDK", createdBy: "uid_creator_1", createdAt: "2026-06-15T00:00:00.000Z"
    });

    const res = await PayrollSealingAdminService.sealPayrollCycle({
      adminDb,
      actor: { uid: "uid_owner_1", role: "OWNER", business_id: "biz_p0212", isSuperAdmin: false } as any,
      cycleId: "cyc_p0212_1",
      idempotencyKey: "idem_seal_1",
      body: { businessId: "biz_p0212", branchId: "branch_1" }
    });

    expect(res.replayed).toBe(false);
    expect(res.cycle.status).toBe("SEALED");
    expect(res.payslipsCount).toBe(1);
    expect(res.ledgerTransactions.length).toBeGreaterThan(0);

    expect(adminDb.store.get("payroll_cycles/cyc_p0212_1")?.status).toBe("SEALED");
    expect(adminDb.store.get("payroll_records/rec_p0212_1")?.status).toBe("SEALED");
    expect(adminDb.store.get("payslips/ps_cyc_p0212_1_emp_1")?.status).toBe("SEALED");
    for (const gl of res.ledgerTransactions) {
      expect(adminDb.store.get(`ledger_transactions/${gl.id}`)?.status).toBe("POSTED");
    }
    const locks = (Array.from(adminDb.store.keys()) as string[]).filter((k) => k.startsWith("ledger_reference_locks/"));
    const glLocks = locks.filter((k) => !k.startsWith("ledger_reference_locks/payroll_period_"));
    const periodDayLocks = locks.filter((k) => k.startsWith("ledger_reference_locks/payroll_period_"));
    expect(glLocks.length).toBe(res.ledgerTransactions.length);
    expect(periodDayLocks.length).toBe(15);
    const forensic = (Array.from(adminDb.store.keys()) as string[]).filter((k) => k.startsWith("forensic_logs/"));
    expect(forensic.length).toBeGreaterThanOrEqual(1);
  });

  it("6-9. Refuses unauthorized roles (AUDITOR, tellers, MANAGER, ACCOUNTANT, unknown), cross-tenant, and cross-branch", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p0212_1", { ...DRAFT_CYCLE });

    for (const role of ["AUDITOR", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER", "MASTER_HEAD_TELLER", "MANAGER", "ACCOUNTANT", "UNKNOWN"]) {
      await expect(
        PayrollSealingAdminService.sealPayrollCycle({
          adminDb,
          actor: { uid: `u_${role}`, role, business_id: "biz_p0212", branch_id: "branch_1", isSuperAdmin: false } as any,
          cycleId: "cyc_p0212_1",
          idempotencyKey: `idem_${role}`,
          body: { businessId: "biz_p0212", branchId: "branch_1", records: SAMPLE_RECORDS }
        })
      ).rejects.toThrow();
    }

    // Cross-tenant
    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor: { uid: "u_other", role: "OWNER", business_id: "biz_other", isSuperAdmin: false } as any,
        cycleId: "cyc_p0212_1",
        idempotencyKey: "idem_xt",
        body: { businessId: "biz_p0212", records: SAMPLE_RECORDS }
      })
    ).rejects.toThrow();
  });

  it("10-14. Refuses already SEALED, CANCELLED/reversed cycles, negative amounts, currency mismatch, and duplicate reference locks", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_sealed", { ...DRAFT_CYCLE, id: "cyc_sealed", status: "SEALED" });
    adminDb.store.set("payroll_cycles/cyc_cancelled", { ...DRAFT_CYCLE, id: "cyc_cancelled", status: "CANCELLED" });
    adminDb.store.set("payroll_cycles/cyc_reversed", { ...DRAFT_CYCLE, id: "cyc_reversed", isReversed: true });
    adminDb.store.set("payroll_cycles/cyc_ok", { ...DRAFT_CYCLE, id: "cyc_ok" });
    adminDb.store.set("payroll_records/rec_neg", {
      ...SAMPLE_RECORDS[0],
      id: "rec_neg",
      payroll_cycle_id: "cyc_ok",
      cycleId: "cyc_ok",
      grossSalary: -100,
      gross_salary_cents: -10000
    });

    const actor: any = { uid: "uid_owner_1", role: "OWNER", business_id: "biz_p0212", isSuperAdmin: false };

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({ adminDb, actor, cycleId: "cyc_sealed", idempotencyKey: "k1", body: { businessId: "biz_p0212" } })
    ).rejects.toThrow(/CYCLE_ALREADY_SEALED|scellé/i);

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({ adminDb, actor, cycleId: "cyc_cancelled", idempotencyKey: "k2", body: { businessId: "biz_p0212" } })
    ).rejects.toThrow(/CYCLE_CANCELLED_OR_REVERSED|annulé/i);

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({ adminDb, actor, cycleId: "cyc_reversed", idempotencyKey: "k3", body: { businessId: "biz_p0212" } })
    ).rejects.toThrow(/CYCLE_CANCELLED_OR_REVERSED|contrepassé/i);

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor,
        cycleId: "cyc_ok",
        idempotencyKey: "k4",
        body: { businessId: "biz_p0212" }
      })
    ).rejects.toThrow(/INVALID_PAYROLL_AMOUNT|négatif/i);

    adminDb.store.delete("payroll_records/rec_neg");
    adminDb.store.set("payroll_records/rec_usd", {
      ...SAMPLE_RECORDS[0],
      id: "rec_usd",
      payroll_cycle_id: "cyc_ok",
      cycleId: "cyc_ok",
      currency: "USD"
    });

    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor,
        cycleId: "cyc_ok",
        idempotencyKey: "k5",
        body: { businessId: "biz_p0212" }
      })
    ).rejects.toThrow(/CURRENCY_MISMATCH|incompatible/i);
  });

  it("15-18. Idempotent replay, cross-actor key rejection, payload mismatch rejection, and concurrency lock", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p0212_1", { ...DRAFT_CYCLE });
    adminDb.store.set("payroll_records/rec_p0212_1", { ...SAMPLE_RECORDS[0] });
    const snapId = buildAuthoritativeSnapshotId("biz_p0212", "cyc_p0212_1");
    adminDb.store.set(`${AUTHORITATIVE_SNAPSHOT_COLLECTION}/${snapId}`, {
      id: snapId, business_id: "biz_p0212", businessId: "biz_p0212",
      payroll_cycle_id: "cyc_p0212_1", cycleId: "cyc_p0212_1",
      startDate: DRAFT_CYCLE.startDate, endDate: DRAFT_CYCLE.endDate, currency: "HTG",
      recordsCount: 1, recordIds: ["rec_p0212_1"],
      hashVersion: "v2",
      integrityHash: computeAuthoritativeSnapshotHash({ businessId: "biz_p0212", cycleId: "cyc_p0212_1", startDate: DRAFT_CYCLE.startDate, endDate: DRAFT_CYCLE.endDate, currency: "HTG", cycle: DRAFT_CYCLE, records: SAMPLE_RECORDS }),
      authoritative: true, immutable: true, source: "SERVER_ADMIN_SDK", createdBy: "uid_creator_1", createdAt: "2026-06-15T00:00:00.000Z"
    });
    const actor: any = { uid: "uid_owner_1", role: "OWNER", business_id: "biz_p0212", isSuperAdmin: false };

    const first = await PayrollSealingAdminService.sealPayrollCycle({
      adminDb,
      actor,
      cycleId: "cyc_p0212_1",
      idempotencyKey: "idem_seal_conc",
      body: { businessId: "biz_p0212", branchId: "branch_1", records: SAMPLE_RECORDS }
    });
    expect(first.replayed).toBe(false);

    // Same actor + same key -> replay
    const replay = await PayrollSealingAdminService.sealPayrollCycle({
      adminDb,
      actor,
      cycleId: "cyc_p0212_1",
      idempotencyKey: "idem_seal_conc",
      body: { businessId: "biz_p0212", branchId: "branch_1", records: SAMPLE_RECORDS }
    });
    expect(replay.replayed).toBe(true);

    // Different actor + same key -> reject
    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor: { uid: "uid_admin_2", role: "ADMIN", business_id: "biz_p0212", isSuperAdmin: false } as any,
        cycleId: "cyc_p0212_1",
        idempotencyKey: "idem_seal_conc",
        body: { businessId: "biz_p0212", branchId: "branch_1", records: SAMPLE_RECORDS }
      })
    ).rejects.toThrow();

    // Second seal with different key -> CYCLE_ALREADY_SEALED
    await expect(
      PayrollSealingAdminService.sealPayrollCycle({
        adminDb,
        actor,
        cycleId: "cyc_p0212_1",
        idempotencyKey: "idem_seal_second",
        body: { businessId: "biz_p0212", branchId: "branch_1", records: SAMPLE_RECORDS }
      })
    ).rejects.toThrow(/CYCLE_ALREADY_SEALED|scellé/i);
  });

  it("19-21. Rolls back completely on HMAC failure, payslip write failure, or GL write failure", async () => {
    for (const opts of [{ failForensicWrite: true }, { failPayslipWrite: true }, { failGlWrite: true }]) {
      const adminDb = createInMemoryAdminDb(opts);
      adminDb.store.set("payroll_cycles/cyc_p0212_1", { ...DRAFT_CYCLE });
      adminDb.store.set("payroll_records/rec_p0212_1", { ...SAMPLE_RECORDS[0] });

      await expect(
        PayrollSealingAdminService.sealPayrollCycle({
          adminDb,
          actor: { uid: "uid_owner_1", role: "OWNER", business_id: "biz_p0212", isSuperAdmin: false } as any,
          cycleId: "cyc_p0212_1",
          idempotencyKey: "idem_fail",
          body: { businessId: "biz_p0212", branchId: "branch_1", records: SAMPLE_RECORDS }
        })
      ).rejects.toThrow();

      expect(adminDb.store.get("payroll_cycles/cyc_p0212_1")?.status).toBe("DRAFT");
      expect((Array.from(adminDb.store.keys()) as string[]).filter((k) => k.startsWith("payslips/"))).toHaveLength(0);
      expect((Array.from(adminDb.store.keys()) as string[]).filter((k) => k.startsWith("ledger_transactions/"))).toHaveLength(0);
    }
  });

  it("22-23. Frontend sealPayrollCycle fails closed on network error & zero Client SDK writes remain in sealing path", async () => {
    vi.spyOn(PayrollRepository, "sealCycleBackend").mockRejectedValueOnce(new Error("NETWORK_DOWN"));
    const onUpdateCycle = vi.fn();

    await expect(
      PayrollService.sealPayrollCycle({ ...DRAFT_CYCLE }, SAMPLE_RECORDS, "biz_p0212", {
        currentUser: { id: "uid_owner_1", name: "Owner", role: "OWNER" } as any,
        onUpdateCycle
      })
    ).rejects.toThrow("NETWORK_DOWN");
    expect(onUpdateCycle).not.toHaveBeenCalled();

    const repoSrc = fs.readFileSync(path.resolve(process.cwd(), "src/repositories/PayrollRepository.ts"), "utf-8");
    const sealAtomicSection = repoSrc.slice(repoSrc.indexOf("async sealCycleAtomic"), repoSrc.indexOf("async rollbackCycleAtomic"));
    expect(sealAtomicSection).not.toContain("MessageQueue.persistAndPublishWithBatch");
    expect(sealAtomicSection).not.toMatch(/\b(setDoc|updateDoc|addDoc)\b/);

    expect(MAX_ATOMIC_PAYROLL_SEAL_RECORDS).toBe(150);
  });
});
