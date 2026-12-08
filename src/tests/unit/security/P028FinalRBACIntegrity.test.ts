import { describe, it, expect, vi, beforeEach } from "vitest";
import { CashContainerAdminService } from "../../../domains/cash/services/CashContainerAdminService";

function createInMemoryAdminDb(opts?: { failForensicWrite?: boolean }) {
  const store = new Map<string, Record<string, any>>();
  const makeDocRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    _col: colName,
    _id: docId
  });

  const adminDb: any = {
    store,
    collection: (colName: string) => ({
      doc: (docId?: string) => makeDocRef(colName, docId || `auto_${store.size + 1}`)
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const staged: Array<{ path: string; data: Record<string, any>; merge: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          const data = store.get(ref.path);
          return { exists: !!data, id: ref.id, data: () => (data ? { ...data } : undefined) };
        },
        set: (ref: any, data: Record<string, any>, setOpts?: { merge?: boolean }) => {
          if (opts?.failForensicWrite && ref.path.startsWith("forensic_logs/")) {
            throw new Error("SIMULATED_AUDIT_WRITE_FAILURE");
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

const VALID_BODY = {
  id: "settle_p028_1",
  business_id: "biz_p028",
  branch_id: "branch_1",
  date: "2026-12-08",
  type: "CASH_IN",
  amount_cents: 12000,
  currency: "HTG",
  method: "CASH",
  reference: "REF-P028",
  category: "SALES_COLLECTION"
};

describe("P0-2.8 Final RBAC & Integrity Review", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "unit-test-hmac-secret-p028-32-chars-min";
  });

  it("1. Accepts canonical authorized roles (OWNER, ADMIN, MANAGER same-branch, ACCOUNTANT, SUPER_ADMIN)", async () => {
    const allowedActors = [
      { uid: "u_owner", role: "OWNER", business_id: "biz_p028", isSuperAdmin: false },
      { uid: "u_admin", role: "ADMIN", business_id: "biz_p028", isSuperAdmin: false },
      { uid: "u_mgr", role: "MANAGER", business_id: "biz_p028", branch_id: "branch_1", isSuperAdmin: false },
      { uid: "u_acc", role: "ACCOUNTANT", business_id: "biz_p028", isSuperAdmin: false },
      { uid: "u_sa", role: "SUPER_ADMIN", business_id: "biz_other", isSuperAdmin: true }
    ];

    for (const actor of allowedActors) {
      const adminDb = createInMemoryAdminDb();
      const res = await CashContainerAdminService.saveSettlement({
        adminDb,
        actor: actor as any,
        idempotencyKey: `idem_${actor.uid}`,
        body: { ...VALID_BODY, id: `settle_${actor.uid}` }
      });
      expect(res.replayed).toBe(false);
      expect(adminDb.store.has(`cash_settlements/settle_${actor.uid}`)).toBe(true);
    }
  });

  it("2. Rejects OWNER_ADMIN (non-canonical alias), unknown roles, tellers, and AUDITOR", async () => {
    const deniedRoles = [
      "OWNER_ADMIN",
      "AUDITOR",
      "JUNIOR_TELLER",
      "SENIOR_TELLER",
      "HEAD_TELLER",
      "MASTER_HEAD_TELLER",
      "TELLER",
      "EMPLOYEE",
      "SUPERVISOR",
      "UNKNOWN_CUSTOM_ROLE"
    ];

    for (const role of deniedRoles) {
      const adminDb = createInMemoryAdminDb();
      await expect(
        CashContainerAdminService.saveSettlement({
          adminDb,
          actor: { uid: `u_${role}`, role, business_id: "biz_p028", branch_id: "branch_1", isSuperAdmin: false } as any,
          idempotencyKey: `idem_${role}`,
          body: VALID_BODY
        })
      ).rejects.toThrow();
      expect(adminDb.store.size).toBe(0);
    }
  });

  it("3. Enforces cross-tenant, cross-branch (for MANAGER), and claimedRole privilege escalation blocks", async () => {
    const adminDb = createInMemoryAdminDb();

    // Cross-tenant
    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor: { uid: "u_other", role: "OWNER", business_id: "biz_other", isSuperAdmin: false } as any,
        idempotencyKey: "idem_cross_tenant",
        body: VALID_BODY
      })
    ).rejects.toThrow();

    // Cross-branch for MANAGER
    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor: { uid: "u_mgr_b2", role: "MANAGER", business_id: "biz_p028", branch_id: "branch_2", isSuperAdmin: false } as any,
        idempotencyKey: "idem_cross_branch",
        body: VALID_BODY // branch_1
      })
    ).rejects.toThrow();

    // Privilege escalation via claimedRole
    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor: { uid: "u_acc", role: "ACCOUNTANT", business_id: "biz_p028", isSuperAdmin: false } as any,
        idempotencyKey: "idem_escalate",
        body: { ...VALID_BODY, role: "SUPER_ADMIN" }
      })
    ).rejects.toThrow();
  });

  it("4. Validates amounts, currencies, dates, references, and rejects idempotency payload mismatch", async () => {
    const adminDb = createInMemoryAdminDb();
    const actor: any = { uid: "u_acc", role: "ACCOUNTANT", business_id: "biz_p028", isSuperAdmin: false };

    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor,
        idempotencyKey: "idem_bad_amt",
        body: { ...VALID_BODY, amount_cents: -500 }
      })
    ).rejects.toThrow();

    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor,
        idempotencyKey: "idem_bad_curr",
        body: { ...VALID_BODY, currency: "EUR" }
      })
    ).rejects.toThrow();

    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor,
        idempotencyKey: "idem_bad_date",
        body: { ...VALID_BODY, date: "12/08/2026" }
      })
    ).rejects.toThrow();

    // First valid write
    await CashContainerAdminService.saveSettlement({
      adminDb,
      actor,
      idempotencyKey: "idem_conflict",
      body: VALID_BODY
    });

    // Different payload with same idempotencyKey must fail
    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor,
        idempotencyKey: "idem_conflict",
        body: { ...VALID_BODY, amount_cents: 99999 }
      })
    ).rejects.toThrow();
  });

  it("5. Rolls back settlement atomically when forensic audit write fails", async () => {
    const adminDb = createInMemoryAdminDb({ failForensicWrite: true });
    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor: { uid: "u_owner", role: "OWNER", business_id: "biz_p028", isSuperAdmin: false } as any,
        idempotencyKey: "idem_audit_fail",
        body: VALID_BODY
      })
    ).rejects.toThrow("SIMULATED_AUDIT_WRITE_FAILURE");

    expect(adminDb.store.has("cash_settlements/settle_p028_1")).toBe(false);
    expect(adminDb.store.size).toBe(0);
  });
});
