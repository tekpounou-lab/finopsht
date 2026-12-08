import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { CashContainerAdminService } from "../../../domains/cash/services/CashContainerAdminService";
import { CashSettlementRepository } from "../../../repositories/CashSettlementRepository";
import { ForensicLogRepository } from "../../../repositories/ForensicLogRepository";

const { mockAuthState } = vi.hoisted(() => ({
  mockAuthState: {
    currentUser: {
      uid: "uid_owner_p027",
      getIdToken: vi.fn(async () => "fake-jwt-p027")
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

describe("P0-2.7 Residual Collections Hardening", () => {
  const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf-8");

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "unit-test-hmac-secret-p027-32-chars-min";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. Locks cash_registers and cash_settlements in firestore.rules to backend-owned writes", () => {
    for (const col of ["cash_registers", "cash_settlements"]) {
      const match = rules.match(new RegExp(`match\\s+\\/${col}\\/\\{id\\}\\s*\\{([^}]+)\\}`, "s"));
      expect(match, `Missing ${col} block`).not.toBeNull();
      const block = match![1];
      expect(block).toContain("isTenantScoped");
      expect(block).toMatch(/allow\s+create,\s*update,\s*delete:\s*if\s+false;/);
    }
  });

  it("2. CashSettlementRepository.ts contains zero direct Client SDK write imports (setDoc/addDoc/updateDoc/deleteDoc)", () => {
    const repoSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/repositories/CashSettlementRepository.ts"),
      "utf-8"
    );
    expect(repoSource).not.toMatch(/\b(setDoc|addDoc|updateDoc|deleteDoc)\b/);
    expect(repoSource).toContain("/api/cash/settlements");
  });

  it("3. CashSettlementRepository.save routes via /api/cash/settlements with Bearer token and X-Idempotency-Key", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 201,
      json: async () => ({ success: true, replayed: false })
    }));
    vi.stubGlobal("fetch", fetchMock);

    await CashSettlementRepository.save({
      id: "settle_1",
      business_id: "biz_p027",
      date: "2026-12-08",
      type: "CASH_IN",
      amount_cents: 15000,
      currency: "HTG",
      method: "CASH",
      reference: "INV-001",
      category: "SALES_COLLECTION",
      created_at: "2026-12-08T00:00:00Z",
      created_by: "spoofed_client"
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/cash/settlements");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer fake-jwt-p027");
    expect((init.headers as Record<string, string>)["X-Idempotency-Key"]).toContain("settle_1");
  });

  it("4. CashContainerAdminService.saveSettlement persists transactionally with idempotency & HMAC V2 forensic log", async () => {
    const adminDb = createInMemoryAdminDb();
    const actor: any = {
      uid: "uid_acc_1",
      email: "acc@biz.test",
      role: "ACCOUNTANT",
      business_id: "biz_p027",
      accountStatus: "ACTIVE",
      isSuperAdmin: false
    };

    const payload = {
      id: "settle_tx_1",
      business_id: "biz_p027",
      date: "2026-12-08",
      type: "CASH_OUT",
      amount_cents: 25000,
      currency: "HTG",
      method: "BANK_TRANSFER",
      reference: "SUP-99",
      category: "SUPPLIER_PAYMENT",
      created_by: "attacker_spoof"
    };

    const first = await CashContainerAdminService.saveSettlement({
      adminDb,
      actor,
      idempotencyKey: "idem_settle_tx_1",
      body: payload,
      nowMs: 1765200000000
    });

    expect(first.replayed).toBe(false);
    expect(first.settlement.created_by).toBe("uid_acc_1");
    expect(first.settlement.business_id).toBe("biz_p027");
    expect(adminDb.store.has("cash_settlements/settle_tx_1")).toBe(true);

    // Check forensic log written with HMAC V2
    const forensicEntries = Array.from(adminDb.store.entries()).filter(([k]) => k.startsWith("forensic_logs/"));
    expect(forensicEntries.length).toBeGreaterThanOrEqual(1);
    expect(forensicEntries[0][1].action).toBe("CASH_SETTLEMENT_SAVED");

    // Idempotent replay
    const second = await CashContainerAdminService.saveSettlement({
      adminDb,
      actor,
      idempotencyKey: "idem_settle_tx_1",
      body: payload,
      nowMs: 1765200001000
    });
    expect(second.replayed).toBe(true);
  });

  it("5. CashContainerAdminService.saveSettlement denies AUDITOR, tellers, unknown roles, and cross-tenant access", async () => {
    const adminDb = createInMemoryAdminDb();
    const basePayload = {
      id: "settle_deny",
      business_id: "biz_p027",
      date: "2026-12-08",
      type: "CASH_IN",
      amount_cents: 1000,
      currency: "HTG",
      method: "CASH",
      reference: "REF-1",
      category: "OTHER"
    };

    for (const role of ["AUDITOR", "JUNIOR_TELLER", "SENIOR_TELLER", "UNKNOWN_ROLE"]) {
      await expect(
        CashContainerAdminService.saveSettlement({
          adminDb,
          actor: { uid: `uid_${role}`, role, business_id: "biz_p027", accountStatus: "ACTIVE", isSuperAdmin: false } as any,
          idempotencyKey: `idem_${role}`,
          body: basePayload
        })
      ).rejects.toThrow();
    }

    // Cross-tenant
    await expect(
      CashContainerAdminService.saveSettlement({
        adminDb,
        actor: { uid: "uid_other", role: "OWNER", business_id: "biz_other", accountStatus: "ACTIVE", isSuperAdmin: false } as any,
        idempotencyKey: "idem_cross",
        body: { ...basePayload, business_id: "biz_p027" }
      })
    ).rejects.toThrow();
  });

  it("6. ForensicLogRepository.ts contains zero Client SDK audit_logs fallback writes", () => {
    const repoSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/repositories/ForensicLogRepository.ts"),
      "utf-8"
    );
    expect(repoSource).not.toMatch(/setDoc\s*\(/);
    expect(repoSource).not.toMatch(/addDoc\s*\(/);
    expect(ForensicLogRepository.writeForensicLog).toBeDefined();
  });
});
