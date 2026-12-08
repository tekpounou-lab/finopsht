import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { LedgerAdminService } from "../../../domains/accounting/services/LedgerAdminService";
import { LedgerRepository } from "../../../repositories/LedgerRepository";

const { mockAuthState } = vi.hoisted(() => ({
  mockAuthState: {
    currentUser: {
      uid: "uid_owner_p029",
      getIdToken: vi.fn(async () => "fake-jwt-p029")
    } as any
  }
}));

vi.mock("../../../lib/firebase", async () => {
  const actual = await vi.importActual<any>("../../../lib/firebase");
  return {
    ...actual,
    auth: mockAuthState
  };
});

function createInMemoryAdminDb() {
  const store = new Map<string, Record<string, any>>();
  const makeDocRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`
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
        set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          staged.push({ path: ref.path, data: { ...data }, merge: !!opts?.merge });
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

describe("P0-2.9 Removal of Remaining Ledger Client SDK Writes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "unit-test-hmac-secret-p029-32-chars-min";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. DataIntegrityDialog.tsx and DepartmentIntegrityService.ts have zero Client SDK writes to ledger_transactions", () => {
    const dialogSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/ledger/DataIntegrityDialog.tsx"),
      "utf-8"
    );
    expect(dialogSrc).not.toMatch(/\b(setDoc|addDoc|updateDoc|deleteDoc)\b/);
    expect(dialogSrc).toContain("LedgerRepository.repairAttribution");

    const deptSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/domains/organization/services/DepartmentIntegrityService.ts"),
      "utf-8"
    );
    expect(deptSrc).not.toMatch(/updateDoc\s*\(\s*doc\s*\(\s*db\s*,\s*["']ledger_transactions["']/);
    expect(deptSrc).toContain("LedgerRepository.repairAttribution");
  });

  it("2. FinanceLedger.tsx and SystemHealthConsole.tsx preserve DataIntegrityDialog and DepartmentIntegrityService integration", () => {
    const financeLedgerSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/FinanceLedger.tsx"),
      "utf-8"
    );
    expect(financeLedgerSrc).toContain("<DataIntegrityDialog");

    const sysHealthSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/SystemHealthConsole.tsx"),
      "utf-8"
    );
    expect(sysHealthSrc).toContain("DepartmentIntegrityService.autoHealIntegrity");
  });

  it("3. LedgerAdminService.repairAttribution repairs non-posted DRAFT entries atomically with HMAC V2 audit & idempotency", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("ledger_transactions/tx_draft_1", {
      id: "tx_draft_1",
      business_id: "biz_p029",
      branchId: "branch_1",
      departmentId: "",
      status: "DRAFT",
      amount: 5000
    });

    const actor: any = {
      uid: "uid_acc_1",
      role: "ACCOUNTANT",
      business_id: "biz_p029",
      isSuperAdmin: false
    };

    const res1 = await LedgerAdminService.repairAttribution({
      adminDb,
      actor,
      txId: "tx_draft_1",
      idempotencyKey: "idem_repair_1",
      body: { businessId: "biz_p029", branchId: "branch_1", departmentId: "dept_ops" }
    });
    expect(res1.replayed).toBe(false);
    expect(adminDb.store.get("ledger_transactions/tx_draft_1")?.departmentId).toBe("dept_ops");
    expect(adminDb.store.get("ledger_transactions/tx_draft_1")?.amount).toBe(5000);

    const forensic = Array.from(adminDb.store.entries()).filter(([k]) => k.startsWith("forensic_logs/"));
    expect(forensic.length).toBeGreaterThanOrEqual(1);
    expect(forensic[0][1].action).toBe("LEDGER_ATTRIBUTION_REPAIRED");

    // Idempotent replay
    const res2 = await LedgerAdminService.repairAttribution({
      adminDb,
      actor,
      txId: "tx_draft_1",
      idempotencyKey: "idem_repair_1",
      body: { businessId: "biz_p029", branchId: "branch_1", departmentId: "dept_ops" }
    });
    expect(res2.replayed).toBe(true);
  });

  it("4. Rejects direct modification of POSTED, LOCKED, and REVERSED entries (LEDGER_ENTRY_IMMUTABLE)", async () => {
    const adminDb = createInMemoryAdminDb();
    for (const st of ["POSTED", "LOCKED", "REVERSED"]) {
      adminDb.store.set(`ledger_transactions/tx_${st}`, {
        id: `tx_${st}`,
        business_id: "biz_p029",
        branchId: "branch_1",
        status: st
      });

      await expect(
        LedgerAdminService.repairAttribution({
          adminDb,
          actor: { uid: "uid_owner", role: "OWNER", business_id: "biz_p029", isSuperAdmin: false } as any,
          txId: `tx_${st}`,
          idempotencyKey: `idem_${st}`,
          body: { businessId: "biz_p029", departmentId: "dept_new" }
        })
      ).rejects.toThrow(/contrepassation|immuable|LEDGER_ENTRY_IMMUTABLE/i);
    }
  });

  it("5. Enforces tenant isolation, branch control for MANAGER, and AUDITOR/teller refusal", async () => {
    const adminDb = createInMemoryAdminDb();
    adminDb.store.set("ledger_transactions/tx_draft_sec", {
      id: "tx_draft_sec",
      business_id: "biz_p029",
      branchId: "branch_1",
      status: "DRAFT"
    });

    // Cross-tenant
    await expect(
      LedgerAdminService.repairAttribution({
        adminDb,
        actor: { uid: "u_other", role: "OWNER", business_id: "biz_other", isSuperAdmin: false } as any,
        txId: "tx_draft_sec",
        idempotencyKey: "idem_xt",
        body: { businessId: "biz_p029", departmentId: "dept_x" }
      })
    ).rejects.toThrow();

    // Cross-branch MANAGER
    await expect(
      LedgerAdminService.repairAttribution({
        adminDb,
        actor: { uid: "u_mgr2", role: "MANAGER", business_id: "biz_p029", branch_id: "branch_2", isSuperAdmin: false } as any,
        txId: "tx_draft_sec",
        idempotencyKey: "idem_xb",
        body: { businessId: "biz_p029", branchId: "branch_1", departmentId: "dept_x" }
      })
    ).rejects.toThrow();

    // AUDITOR & JUNIOR_TELLER
    for (const role of ["AUDITOR", "JUNIOR_TELLER"]) {
      await expect(
        LedgerAdminService.repairAttribution({
          adminDb,
          actor: { uid: `u_${role}`, role, business_id: "biz_p029", branch_id: "branch_1", isSuperAdmin: false } as any,
          txId: "tx_draft_sec",
          idempotencyKey: `idem_${role}`,
          body: { businessId: "biz_p029", branchId: "branch_1", departmentId: "dept_x" }
        })
      ).rejects.toThrow();
    }
  });

  it("6. LedgerRepository.repairAttribution fails closed on backend error without Client SDK fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 409,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ code: "LEDGER_ENTRY_IMMUTABLE", message: "LEDGER_ENTRY_IMMUTABLE" }),
        json: async () => ({ code: "LEDGER_ENTRY_IMMUTABLE", message: "LEDGER_ENTRY_IMMUTABLE" })
      }))
    );

    await expect(
      LedgerRepository.repairAttribution("tx_posted_1", {
        businessId: "biz_p029",
        departmentId: "dept_1"
      })
    ).rejects.toThrow(/LEDGER_ENTRY_IMMUTABLE/);
  });
});
