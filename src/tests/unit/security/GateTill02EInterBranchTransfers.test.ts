import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

const { mockStore } = vi.hoisted(() => ({
  mockStore: new Map<string, any>()
}));

function buildDocSnapshot(store: Map<string, any>, docPath: string) {
  const data = store.get(docPath);
  return {
    exists: data !== undefined,
    id: docPath.split("/").pop(),
    data: () => (data ? structuredClone(data) : undefined)
  };
}

function queryCollection(
  store: Map<string, any>,
  colName: string,
  filters: Array<{ field: string; op: string; value: any }>
) {
  const docs: any[] = [];
  for (const [k, v] of store.entries()) {
    if (!k.startsWith(`${colName}/`) || k.slice(colName.length + 1).includes("/")) continue;
    let ok = true;
    for (const f of filters) {
      const actual = v?.[f.field];
      if (f.op === "==" && actual !== f.value) {
        ok = false;
        break;
      }
      if (f.op === "in" && (!Array.isArray(f.value) || !f.value.includes(actual))) {
        ok = false;
        break;
      }
    }
    if (ok) {
      docs.push({
        id: k.slice(colName.length + 1),
        exists: true,
        data: () => structuredClone(v)
      });
    }
  }
  return { empty: docs.length === 0, size: docs.length, docs };
}

function makeCollectionRef(
  colPath: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  store: Map<string, any> = mockStore
): any {
  return {
    where: (field: string, op: string, value: any) =>
      makeCollectionRef(colPath, [...filters, { field, op, value }], store),
    limit: () => makeCollectionRef(colPath, filters, store),
    get: async () => queryCollection(store, colPath, filters),
    doc: (docId?: string) => {
      const id = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
      const fullPath = `${colPath}/${id}`;
      return {
        id,
        path: fullPath,
        get: async () => buildDocSnapshot(store, fullPath),
        set: async (data: any, opts?: { merge?: boolean }) => {
          store.set(
            fullPath,
            opts?.merge ? { ...(store.get(fullPath) || {}), ...structuredClone(data) } : structuredClone(data)
          );
        },
        update: async (data: any) => {
          store.set(fullPath, { ...(store.get(fullPath) || {}), ...structuredClone(data) });
        }
      };
    }
  };
}

function makeAdminDb() {
  return {
    collection: (col: string) => makeCollectionRef(col),
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      const staged = new Map<string, any>();
      for (const [k, v] of mockStore.entries()) staged.set(k, structuredClone(v));
      const ops: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => (typeof ref.path === "string" ? buildDocSnapshot(staged, ref.path) : ref.get()),
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          ops.push(() => {
            staged.set(
              ref.path,
              opts?.merge ? { ...(staged.get(ref.path) || {}), ...structuredClone(data) } : structuredClone(data)
            );
          });
        },
        update: (ref: any, data: any) => {
          ops.push(() => {
            staged.set(ref.path, { ...(staged.get(ref.path) || {}), ...structuredClone(data) });
          });
        }
      };
      const result = await cb(tx);
      for (const op of ops) op();
      mockStore.clear();
      for (const [k, v] of staged.entries()) mockStore.set(k, v);
      return result;
    }
  };
}

vi.mock("../../../lib/firebaseAdmin", () => {
  const adminDb = makeAdminDb();
  return {
    getAdminFirestore: () => adminDb,
    getAdminApp: () => ({ name: "test-till02e" }),
    getAdminAuth: () => ({ verifyIdToken: vi.fn() })
  };
});

import { ServerInternalTransferEngine } from "../../../domains/cash/services/ServerInternalTransferEngine";
import { evaluateTillClosure } from "../../../domains/cash/services/TillSessionDomain";

describe("GATE TILL-02E — Inter-Branch Internal Transfers Persistence & Isolation", () => {
  const BIZ_A = "biz_till02e_a";
  const BIZ_B = "biz_till02e_b";
  const TEST_HMAC = "test_forensic_hmac_secret_v2_32_chars_min_till02e";

  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC;
  });

  beforeEach(() => {
    mockStore.clear();
    mockStore.set(`businesses/${BIZ_A}`, { id: BIZ_A, name: "Alpha", ownerId: "uid_owner_a" });
    mockStore.set(`users/uid_owner_a`, {
      uid: "uid_owner_a",
      role: "OWNER",
      business_id: BIZ_A,
      businessId: BIZ_A,
      status: "ACTIVE"
    });
    mockStore.set(`employees/uid_owner_a`, {
      id: "uid_owner_a",
      firebase_uid: "uid_owner_a",
      role: "OWNER",
      business_id: BIZ_A,
      status: "ACTIVE"
    });
    mockStore.set("branch_safes/safe_br_a", {
      id: "safe_br_a",
      business_id: BIZ_A,
      branch_id: "br_a",
      name: "Coffre A",
      currency: "HTG",
      balance_cents: 500_000,
      min_limit_cents: 0,
      max_limit_cents: 5_000_000,
      status: "ACTIVE",
      manager_id: "uid_mgr_a",
      manager_name: "Manager A",
      updated_at: "2026-12-23T08:00:00.000Z"
    });
    mockStore.set("branch_safes/safe_br_b", {
      id: "safe_br_b",
      business_id: BIZ_A,
      branch_id: "br_b",
      name: "Coffre B",
      currency: "HTG",
      balance_cents: 200_000,
      min_limit_cents: 0,
      max_limit_cents: 5_000_000,
      status: "ACTIVE",
      manager_id: "uid_mgr_b",
      manager_name: "Manager B",
      updated_at: "2026-12-23T08:00:00.000Z"
    });
    mockStore.set("branch_safes/safe_foreign_biz_b", {
      id: "safe_foreign_biz_b",
      business_id: BIZ_B,
      branch_id: "br_b",
      name: "Coffre Foreign",
      currency: "HTG",
      balance_cents: 900_000,
      min_limit_cents: 0,
      max_limit_cents: 5_000_000,
      status: "ACTIVE",
      updated_at: "2026-12-23T08:00:00.000Z"
    });
  });

  const ownerActor = {
    uid: "uid_owner_a",
    business_id: BIZ_A,
    role: "OWNER",
    name: "Owner A",
    email: "owner@alpha.test"
  };

  it("1: persists server-resolved source_branch_id and destination_branch_id for cross-branch transfer and ignores forged client branchId", async () => {
    const trf = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        sourceType: "SAFE",
        sourceId: "safe_br_a",
        destinationType: "SAFE",
        destinationId: "safe_br_b",
        amountCents: 100_000,
        currency: "HTG",
        reason: "Réapprovisionnement inter-succursales",
        branchId: "br_forged_by_client",
        requireDestinationAcceptance: true,
        idempotencyKey: "ik_cross_br_001"
      },
      ownerActor
    );

    expect(trf.source_branch_id).toBe("br_a");
    expect(trf.destination_branch_id).toBe("br_b");
    expect(trf.branch_id).toBe("br_a");

    const stored = mockStore.get(`internal_transfers/${trf.id}`);
    expect(stored.source_branch_id).toBe("br_a");
    expect(stored.destination_branch_id).toBe("br_b");
    expect(stored.branch_id).toBe("br_a");
  });

  it("5: rejects cross-branch transfer when destination belongs to another tenant", async () => {
    await expect(
      ServerInternalTransferEngine.requestTransfer(
        {
          businessId: BIZ_A,
          sourceType: "SAFE",
          sourceId: "safe_br_a",
          destinationType: "SAFE",
          destinationId: "safe_foreign_biz_b",
          amountCents: 50_000,
          currency: "HTG",
          reason: "Tentative inter-tenant"
        },
        ownerActor
      )
    ).rejects.toThrow(/autre tenant/i);

    const transfers = Array.from(mockStore.keys()).filter((k) => k.startsWith("internal_transfers/"));
    expect(transfers.length).toBe(0);
  });

  it("6: TTS closure remittance writes identical source_branch_id, destination_branch_id, and branch_id and blocks implicit cross-branch remittance", () => {
    const baseTill: any = {
      id: "till_br_a",
      business_id: BIZ_A,
      branch_id: "br_a",
      name: "Caisse A1",
      currency: "HTG",
      balance_cents: 100_000,
      linked_account_code: "1010",
      status: "OPEN",
      active_session_id: "sess_1",
      assigned_teller_id: "uid_teller_a",
      created_at: "2026-12-23T08:00:00.000Z",
      updated_at: "2026-12-23T08:00:00.000Z"
    };
    const baseSession: any = {
      id: "sess_1",
      business_id: BIZ_A,
      branch_id: "br_a",
      till_id: "till_br_a",
      teller_id: "uid_teller_a",
      operator_id: "uid_teller_a",
      currency: "HTG",
      opened_at: "2026-12-23T08:00:00.000Z",
      opening_balance_cents: 100_000,
      status: "ACTIVE"
    };
    const safeA: any = mockStore.get("branch_safes/safe_br_a");
    const safeB: any = mockStore.get("branch_safes/safe_br_b");

    const okResult = evaluateTillClosure({
      params: {
        sessionId: "sess_1",
        tillId: "till_br_a",
        businessId: BIZ_A,
        currency: "HTG",
        actualClosingCents: 100_000,
        denominationBreakdown: { "1000": 1 },
        operatorId: "uid_teller_a",
        operatorName: "Teller A",
        operatorRole: "SENIOR_TELLER",
        operatorProfile: "teller",
        operatorBranchId: "br_a",
        remitToSafeId: "safe_br_a"
      },
      currentSession: baseSession,
      till: baseTill,
      tellerTxs: [],
      internalTransfers: [],
      customerTransfers: [],
      existingVarianceGlExists: false,
      remitSafe: safeA,
      now: "2026-12-23T17:00:00.000Z"
    });

    expect(okResult.remittanceTransfer?.branch_id).toBe("br_a");
    expect(okResult.remittanceTransfer?.source_branch_id).toBe("br_a");
    expect(okResult.remittanceTransfer?.destination_branch_id).toBe("br_a");

    expect(() =>
      evaluateTillClosure({
        params: {
          sessionId: "sess_1",
          tillId: "till_br_a",
          businessId: BIZ_A,
          currency: "HTG",
          actualClosingCents: 100_000,
          denominationBreakdown: { "1000": 1 },
          operatorId: "uid_teller_a",
          operatorName: "Teller A",
          operatorRole: "SENIOR_TELLER",
          operatorProfile: "teller",
          operatorBranchId: "br_a",
          remitToSafeId: "safe_br_b"
        },
        currentSession: baseSession,
        till: baseTill,
        tellerTxs: [],
        internalTransfers: [],
        customerTransfers: [],
        existingVarianceGlExists: false,
        remitSafe: safeB,
        now: "2026-12-23T17:00:00.000Z"
      })
    ).toThrow(/autre succursale/i);
  });

  it("7: repeating requestTransfer with the same idempotencyKey returns the same transfer with zero duplicate documents", async () => {
    const req = {
      businessId: BIZ_A,
      sourceType: "SAFE" as const,
      sourceId: "safe_br_a",
      destinationType: "SAFE" as const,
      destinationId: "safe_br_b",
      amountCents: 75_000,
      currency: "HTG" as const,
      reason: "Test idempotence inter-succursales",
      requireDestinationAcceptance: true,
      idempotencyKey: "ik_cross_br_idem_01"
    };

    const first = await ServerInternalTransferEngine.requestTransfer(req, ownerActor);
    const second = await ServerInternalTransferEngine.requestTransfer(req, ownerActor);

    expect(second.id).toBe(first.id);
    expect(second.source_branch_id).toBe("br_a");
    expect(second.destination_branch_id).toBe("br_b");

    const transfers = Array.from(mockStore.keys()).filter((k) => k.startsWith("internal_transfers/"));
    expect(transfers.length).toBe(1);
    expect(mockStore.get("branch_safes/safe_br_a")?.balance_cents).toBe(500_000);
    expect(mockStore.get("branch_safes/safe_br_b")?.balance_cents).toBe(200_000);
  });
});
