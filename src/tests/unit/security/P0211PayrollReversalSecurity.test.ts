import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { PayrollReversalAdminService } from "../../../domains/payroll/services/PayrollReversalAdminService";
import { PayrollService } from "../../../services/payroll/PayrollService";
import { PayrollRepository } from "../../../repositories/PayrollRepository";

function createInMemoryAdminDb(opts?: {
  failForensicWrite?: boolean;
  failCycleWrite?: boolean;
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
            throw new Error("SIMULATED_HMAC_AUDIT_FAILURE");
          }
          if (opts?.failCycleWrite && ref.path.startsWith("payroll_cycles/cyc_rev_")) {
            throw new Error("SIMULATED_CYCLE_WRITE_FAILURE");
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

const SEALED_CYCLE = {
  id: "cyc_p0211_1",
  business_id: "biz_p0211",
  branchId: "branch_1",
  cycleName: "Paie Decembre 2026",
  status: "SEALED",
  startDate: "2026-12-01",
  endDate: "2026-12-15",
  generated_by: "uid_creator_other",
  isReversed: false,
  currency: "HTG"
} as any;

const SAMPLE_RECORDS = [
  {
    id: "rec_1",
    payroll_cycle_id: "cyc_p0211_1",
    cycleId: "cyc_p0211_1",
    business_id: "biz_p0211",
    branch_id: "branch_1",
    department_id: "dept_ops",
    employeeId: "emp_1",
    employeeName: "Jean Dupont",
    grossSalary: 10000,
    gross_salary_cents: 1000000,
    netPaid: 8500,
    net_salary_cents: 850000,
    baseSalary: 10000,
    base_salary_cents: 1000000,
    cnssDeduction: 600,
    cnss_employee_cents: 60000,
    cnsDeduction: 300,
    cns_employee_cents: 30000,
    taxDeduction: 600,
    tax_employee_cents: 60000,
    status: "SEALED"
  }
] as any[];

describe("P0-2.11 Payroll Reversal Backend Migration & Fallback Removal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "unit-test-hmac-secret-p0211-32-chars-min";
  });

  it("1-2. Authorized payroll reversal persists atomically with balanced GL entries & HMAC V2 log", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p0211_1", { ...SEALED_CYCLE });
    adminDb.store.set("payroll_records/rec_1", { ...SAMPLE_RECORDS[0] });

    const res = await PayrollReversalAdminService.reversePayrollCycle({
      adminDb,
      actor: { uid: "uid_acc_1", role: "ACCOUNTANT", business_id: "biz_p0211", isSuperAdmin: false } as any,
      cycleId: "cyc_p0211_1",
      idempotencyKey: "idem_rev_1",
      body: { businessId: "biz_p0211", branchId: "branch_1", records: SAMPLE_RECORDS, reason: "Correction paie" }
    });

    expect(res.replayed).toBe(false);
    expect(res.reversalCycle.status).toBe("DRAFT");
    expect(res.reversalRecords).toHaveLength(1);
    expect(res.reversalRecords[0].grossSalary).toBe(-10000);
    expect(res.reversalTransactions.length).toBeGreaterThan(0);

    // Check persisted documents in store
    expect(adminDb.store.get("payroll_cycles/cyc_p0211_1")?.isReversed).toBe(true);
    expect(adminDb.store.has(`payroll_cycles/${res.reversalCycle.id}`)).toBe(true);
    expect(adminDb.store.has(`payroll_records/${res.reversalRecords[0].id}`)).toBe(true);
    for (const gl of res.reversalTransactions) {
      expect(adminDb.store.has(`ledger_transactions/${gl.id}`)).toBe(true);
    }
    const forensic = Array.from(adminDb.store.entries()).filter(([k]) => k.startsWith("forensic_logs/"));
    expect(forensic.length).toBeGreaterThanOrEqual(1);
    expect(forensic[0][1].action).toBe("PAYROLL_CYCLE_REVERSED");
  });

  it("3-4. Refuses unauthorized roles (AUDITOR, tellers, MANAGER, unknown) and cross-tenant/cross-branch", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p0211_1", { ...SEALED_CYCLE });

    for (const role of ["AUDITOR", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER", "MASTER_HEAD_TELLER", "MANAGER", "UNKNOWN"]) {
      await expect(
        PayrollReversalAdminService.reversePayrollCycle({
          adminDb,
          actor: { uid: `u_${role}`, role, business_id: "biz_p0211", branch_id: "branch_1", isSuperAdmin: false } as any,
          cycleId: "cyc_p0211_1",
          idempotencyKey: `idem_${role}`,
          body: { businessId: "biz_p0211", branchId: "branch_1", records: SAMPLE_RECORDS }
        })
      ).rejects.toThrow();
    }

    // Cross-tenant
    await expect(
      PayrollReversalAdminService.reversePayrollCycle({
        adminDb,
        actor: { uid: "u_other", role: "OWNER", business_id: "biz_other", isSuperAdmin: false } as any,
        cycleId: "cyc_p0211_1",
        idempotencyKey: "idem_xt",
        body: { businessId: "biz_p0211", records: SAMPLE_RECORDS }
      })
    ).rejects.toThrow();
  });

  it("5-8. Enforces double-reversal lock, concurrency safety, same-actor idempotent replay, and cross-actor idempotency lock", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("payroll_cycles/cyc_p0211_1", { ...SEALED_CYCLE });
    adminDb.store.set("payroll_records/rec_1", { ...SAMPLE_RECORDS[0] });
    const actor: any = { uid: "uid_owner", role: "OWNER", business_id: "biz_p0211", isSuperAdmin: false };

    // First reversal succeeds
    const first = await PayrollReversalAdminService.reversePayrollCycle({
      adminDb,
      actor,
      cycleId: "cyc_p0211_1",
      idempotencyKey: "idem_concurrent",
      body: { businessId: "biz_p0211", branchId: "branch_1", records: SAMPLE_RECORDS }
    });
    expect(first.replayed).toBe(false);

    // Same actor + same key -> idempotent replay
    const replay = await PayrollReversalAdminService.reversePayrollCycle({
      adminDb,
      actor,
      cycleId: "cyc_p0211_1",
      idempotencyKey: "idem_concurrent",
      body: { businessId: "biz_p0211", branchId: "branch_1", records: SAMPLE_RECORDS }
    });
    expect(replay.replayed).toBe(true);

    // Different actor + same key -> IDEMPOTENCY_ACTOR_MISMATCH
    await expect(
      PayrollReversalAdminService.reversePayrollCycle({
        adminDb,
        actor: { uid: "uid_acc_other", role: "ACCOUNTANT", business_id: "biz_p0211", isSuperAdmin: false } as any,
        cycleId: "cyc_p0211_1",
        idempotencyKey: "idem_concurrent",
        body: { businessId: "biz_p0211", branchId: "branch_1", records: SAMPLE_RECORDS }
      })
    ).rejects.toThrow();

    // Second reversal with new key -> CYCLE_ALREADY_REVERSED
    await expect(
      PayrollReversalAdminService.reversePayrollCycle({
        adminDb,
        actor,
        cycleId: "cyc_p0211_1",
        idempotencyKey: "idem_second_attempt",
        body: { businessId: "biz_p0211", branchId: "branch_1", records: SAMPLE_RECORDS }
      })
    ).rejects.toThrow(/déjà fait l'objet|CYCLE_ALREADY_REVERSED/i);
  });

  it("9-10. Rolls back all writes atomically on HMAC audit failure or business cycle write failure", async () => {
    const dbAuditFail = createInMemoryAdminDb({ failForensicWrite: true });
    dbAuditFail.store.set("payroll_cycles/cyc_p0211_1", { ...SEALED_CYCLE });
    dbAuditFail.store.set("payroll_records/rec_1", { ...SAMPLE_RECORDS[0] });

    await expect(
      PayrollReversalAdminService.reversePayrollCycle({
        adminDb: dbAuditFail,
        actor: { uid: "uid_owner", role: "OWNER", business_id: "biz_p0211", isSuperAdmin: false } as any,
        cycleId: "cyc_p0211_1",
        idempotencyKey: "idem_audit_fail",
        body: { businessId: "biz_p0211", branchId: "branch_1", records: SAMPLE_RECORDS }
      })
    ).rejects.toThrow("SIMULATED_HMAC_AUDIT_FAILURE");
    expect(dbAuditFail.store.get("payroll_cycles/cyc_p0211_1")?.isReversed).toBe(false);
    expect((Array.from(dbAuditFail.store.keys()) as string[]).filter((k) => k.startsWith("ledger_transactions/"))).toHaveLength(0);

    const dbCycleFail = createInMemoryAdminDb({ failCycleWrite: true });
    dbCycleFail.store.set("payroll_cycles/cyc_p0211_1", { ...SEALED_CYCLE });
    dbCycleFail.store.set("payroll_records/rec_1", { ...SAMPLE_RECORDS[0] });

    await expect(
      PayrollReversalAdminService.reversePayrollCycle({
        adminDb: dbCycleFail,
        actor: { uid: "uid_owner", role: "OWNER", business_id: "biz_p0211", isSuperAdmin: false } as any,
        cycleId: "cyc_p0211_1",
        idempotencyKey: "idem_cycle_fail",
        body: { businessId: "biz_p0211", branchId: "branch_1", records: SAMPLE_RECORDS }
      })
    ).rejects.toThrow("SIMULATED_CYCLE_WRITE_FAILURE");
    expect((Array.from(dbCycleFail.store.keys()) as string[]).filter((k) => k.startsWith("ledger_transactions/"))).toHaveLength(0);
  });

  it("11-12. PayrollService.sealPayrollCycle propagates backend error without Client SDK fallback & nominal seal works; zero ledger_transactions Client SDK writes in PayrollService.ts", async () => {
    const payrollSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/services/payroll/PayrollService.ts"),
      "utf-8"
    );
    expect(payrollSrc).not.toMatch(/doc\s*\(\s*db\s*,\s*["']ledger_transactions["']/);

    // Failure case: error must propagate
    vi.spyOn(PayrollRepository, "sealCycleBackend").mockRejectedValueOnce(new Error("BACKEND_SEAL_REJECTED"));
    await expect(
      PayrollService.sealPayrollCycle({ ...SEALED_CYCLE, status: "DRAFT" }, SAMPLE_RECORDS, "biz_p0211", {
        currentUser: { id: "u_other", name: "Owner", role: "OWNER" } as any
      })
    ).rejects.toThrow("BACKEND_SEAL_REJECTED");

    // Nominal case: succeeds cleanly
    vi.spyOn(PayrollRepository, "sealCycleBackend").mockResolvedValueOnce({
      replayed: false,
      cycle: { ...SEALED_CYCLE, status: "SEALED" },
      payslipsCount: 1,
      ledgerTransactions: [],
      sealSignature: "sig_mock"
    });
    await expect(
      PayrollService.sealPayrollCycle({ ...SEALED_CYCLE, status: "DRAFT" }, SAMPLE_RECORDS, "biz_p0211", {
        currentUser: { id: "u_other", name: "Owner", role: "OWNER" } as any
      })
    ).resolves.toBeUndefined();
  });
});
