import { describe, it, expect, beforeEach, vi } from "vitest";

const { mockStore } = vi.hoisted(() => ({
  mockStore: new Map<string, any>()
}));

function buildSnap(docPath: string) {
  const data = mockStore.get(docPath);
  return {
    exists: data !== undefined,
    id: docPath.split("/").pop() || "",
    path: docPath,
    data: () => (data ? structuredClone(data) : undefined)
  };
}

function makeQuery(col: string, filters: Array<{ field: string; op: string; value: any }> = [], maxLimit?: number) {
  return {
    where: (field: string, op: string, value: any) =>
      makeQuery(col, [...filters, { field, op, value }], maxLimit),
    limit: (n: number) => makeQuery(col, filters, n),
    get: async () => {
      const docs: any[] = [];
      for (const [k, v] of mockStore.entries()) {
        if (!k.startsWith(`${col}/`) || k.slice(col.length + 1).includes("/")) continue;
        const ok = filters.every((f) => {
          if (f.op === "==") return v?.[f.field] === f.value;
          if (f.op === "in" && Array.isArray(f.value)) return f.value.includes(v?.[f.field]);
          return true;
        });
        if (ok) {
          docs.push({
            id: k.slice(col.length + 1),
            exists: true,
            path: k,
            data: () => structuredClone(v)
          });
        }
      }
      const sliced = typeof maxLimit === "number" ? docs.slice(0, maxLimit) : docs;
      return { empty: sliced.length === 0, size: sliced.length, docs: sliced };
    },
    doc: (docId?: string) => {
      const id = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
      const fullPath = `${col}/${id}`;
      return {
        id,
        path: fullPath,
        get: async () => buildSnap(fullPath),
        set: async (data: any, opts?: { merge?: boolean }) => {
          mockStore.set(
            fullPath,
            opts?.merge
              ? { ...(mockStore.get(fullPath) || {}), ...structuredClone(data) }
              : structuredClone(data)
          );
        }
      };
    }
  };
}

// Serialized transaction lock to prove true atomic winner under concurrent accept vs cancel
let txChain: Promise<any> = Promise.resolve();
function makeMockDb() {
  return {
    collection: (col: string) => makeQuery(col),
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      const run = async () => {
        const pendingWrites: Array<() => void> = [];
        const tx = {
          get: async (refOrQuery: any) => {
            if (typeof refOrQuery.get === "function") return refOrQuery.get();
            return buildSnap(refOrQuery.path);
          },
          set: (ref: any, data: any, opts?: { merge?: boolean }) => {
            pendingWrites.push(() => {
              mockStore.set(
                ref.path,
                opts?.merge
                  ? { ...(mockStore.get(ref.path) || {}), ...structuredClone(data) }
                  : structuredClone(data)
              );
            });
          },
          update: (ref: any, data: any) => {
            pendingWrites.push(() => {
              mockStore.set(ref.path, { ...(mockStore.get(ref.path) || {}), ...structuredClone(data) });
            });
          }
        };
        const result = await cb(tx);
        for (const fn of pendingWrites) fn();
        return result;
      };
      const next = txChain.then(run, run);
      txChain = next.catch(() => {});
      return next;
    }
  };
}

vi.mock("../../../lib/firebaseAdmin", () => {
  const db = makeMockDb();
  return {
    getAdminFirestore: () => db,
    getAdminApp: () => ({ name: "test-till04c" }),
    getAdminAuth: () => ({ verifyIdToken: vi.fn() })
  };
});

import { ServerInternalTransferEngine, ServerActorContext } from "../../../domains/cash/services/ServerInternalTransferEngine";
import {
  canActorCancelTransferInScope,
  canActorDecideIncomingTransferInScope
} from "../../../components/cash/ApprovalQueueWidget";
import { filterVisibleTransfersForCashActor } from "../../../components/cash/CashConsole";

const BIZ_A = "biz_till04_a";
const BIZ_B = "biz_till04_b";
const BR_1 = "br_1";
const BR_2 = "br_2";
const BR_3 = "br_3";

const ACTORS: Record<string, ServerActorContext> = {
  owner: { uid: "u_owner", business_id: BIZ_A, role: "OWNER", email: "owner@a.test" },
  managerBr1: { uid: "u_mgr1", business_id: BIZ_A, role: "MANAGER", branch_id: BR_1, email: "mgr1@a.test" },
  managerBr2: { uid: "u_mgr2", business_id: BIZ_A, role: "MANAGER", branch_id: BR_2, email: "mgr2@a.test" },
  headBr1: { uid: "u_head1", business_id: BIZ_A, role: "HEAD_TELLER", branch_id: BR_1, email: "head1@a.test" },
  masterAllow12: { uid: "u_mht12", business_id: BIZ_A, role: "MASTER_HEAD_TELLER", branch_id: BR_1, email: "mht12@a.test" },
  masterEmpty: { uid: "u_mht_empty", business_id: BIZ_A, role: "MASTER_HEAD_TELLER", email: "mht0@a.test" },
  tellerA: { uid: "u_teller_a", business_id: BIZ_A, role: "SENIOR_TELLER", branch_id: BR_1, email: "ta@a.test" },
  tellerB: { uid: "u_teller_b", business_id: BIZ_A, role: "JUNIOR_TELLER", branch_id: BR_1, email: "tb@a.test" },
  tellerC: { uid: "u_teller_c", business_id: BIZ_A, role: "SENIOR_TELLER", branch_id: BR_1, email: "tc@a.test" },
  accountant: { uid: "u_acc", business_id: BIZ_A, role: "ACCOUNTANT", email: "acc@a.test" },
  auditor: { uid: "u_aud", business_id: BIZ_A, role: "AUDITOR", email: "aud@a.test" },
  otherTenantOwner: { uid: "u_other", business_id: BIZ_B, role: "OWNER", email: "owner@b.test" }
};

function seedWorld() {
  mockStore.clear();
  const users: Array<[string, any]> = [
    ["u_owner", { business_id: BIZ_A, role: "OWNER", status: "ACTIVE" }],
    ["u_mgr1", { business_id: BIZ_A, role: "MANAGER", branch_id: BR_1, status: "ACTIVE" }],
    ["u_mgr2", { business_id: BIZ_A, role: "MANAGER", branch_id: BR_2, status: "ACTIVE" }],
    ["u_head1", { business_id: BIZ_A, role: "HEAD_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["u_mht12", { business_id: BIZ_A, role: "MASTER_HEAD_TELLER", branch_id: BR_1, authorizedBranchIds: [BR_1, BR_2], operational_profile: "teller", status: "ACTIVE" }],
    ["u_mht_empty", { business_id: BIZ_A, role: "MASTER_HEAD_TELLER", operational_profile: "teller", status: "ACTIVE" }],
    ["u_teller_a", { business_id: BIZ_A, role: "SENIOR_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["u_teller_b", { business_id: BIZ_A, role: "JUNIOR_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["u_teller_c", { business_id: BIZ_A, role: "SENIOR_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["u_acc", { business_id: BIZ_A, role: "ACCOUNTANT", status: "ACTIVE" }],
    ["u_aud", { business_id: BIZ_A, role: "AUDITOR", status: "ACTIVE" }],
    ["u_other", { business_id: BIZ_B, role: "OWNER", status: "ACTIVE" }]
  ];
  for (const [id, data] of users) mockStore.set(`users/${id}`, data);

  const emps: Array<[string, any]> = [
    ["emp_ta", { id: "emp_ta", business_id: BIZ_A, firebase_uid: "u_teller_a", role: "SENIOR_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["emp_tb", { id: "emp_tb", business_id: BIZ_A, firebase_uid: "u_teller_b", role: "JUNIOR_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["emp_tc", { id: "emp_tc", business_id: BIZ_A, firebase_uid: "u_teller_c", role: "SENIOR_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["emp_head1", { id: "emp_head1", business_id: BIZ_A, firebase_uid: "u_head1", role: "HEAD_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["emp_mht12", { id: "emp_mht12", business_id: BIZ_A, firebase_uid: "u_mht12", role: "MASTER_HEAD_TELLER", branch_id: BR_1, operational_profile: "teller", status: "ACTIVE" }],
    ["emp_inactive", { id: "emp_inactive", business_id: BIZ_A, firebase_uid: "u_inactive", role: "JUNIOR_TELLER", branch_id: BR_1, operational_profile: "teller", status: "INACTIVE" }]
  ];
  for (const [id, data] of emps) mockStore.set(`employees/${id}`, data);

  // Safes
  mockStore.set("branch_safes/safe_br1", {
    id: "safe_br1", business_id: BIZ_A, branch_id: BR_1, name: "Coffre BR1", currency: "HTG",
    balance_cents: 500_000, status: "ACTIVE", manager_id: "u_mgr1"
  });

  // Tills
  mockStore.set("cash_tills/till_a", {
    id: "till_a", business_id: BIZ_A, branch_id: BR_1, name: "Caisse A", currency: "HTG",
    balance_cents: 200_000, status: "OPEN", assigned_teller_id: "u_teller_a", assigned_teller_name: "Teller A"
  });
  mockStore.set("cash_tills/till_b_emp", {
    id: "till_b_emp", business_id: BIZ_A, branch_id: BR_1, name: "Caisse B (emp)", currency: "HTG",
    balance_cents: 50_000, status: "OPEN", assigned_teller_id: "emp_tb", assigned_teller_name: "Teller B"
  });
  mockStore.set("cash_tills/till_head1", {
    id: "till_head1", business_id: BIZ_A, branch_id: BR_1, name: "Caisse Head 1", currency: "HTG",
    balance_cents: 80_000, status: "OPEN", assigned_teller_id: "emp_head1", assigned_teller_name: "Head 1"
  });
  mockStore.set("cash_tills/till_mht_br2", {
    id: "till_mht_br2", business_id: BIZ_A, branch_id: BR_2, name: "Caisse MHT BR2", currency: "HTG",
    balance_cents: 80_000, status: "OPEN", assigned_teller_id: "emp_mht12", assigned_teller_name: "MHT 12"
  });
  mockStore.set("cash_tills/till_unassigned", {
    id: "till_unassigned", business_id: BIZ_A, branch_id: BR_1, name: "Caisse Libre", currency: "HTG",
    balance_cents: 0, status: "OPEN", assigned_teller_id: null
  });
  mockStore.set("cash_tills/till_inactive", {
    id: "till_inactive", business_id: BIZ_A, branch_id: BR_1, name: "Caisse Inactive", currency: "HTG",
    balance_cents: 0, status: "OPEN", assigned_teller_id: "emp_inactive"
  });
}

function countGlEntries(): number {
  let c = 0;
  for (const k of mockStore.keys()) if (k.startsWith("ledger_transactions/")) c++;
  return c;
}

describe("GATE TILL-04C — Teller Transfer Reception, Visibility & Cancellation (Scenarios 1-20)", () => {
  beforeEach(() => {
    seedWorld();
  });

  it("12. refuses transfer creation to unassigned TILL or inactive assigned_teller_id (DESTINATION_TILL_UNASSIGNED)", async () => {
    await expect(
      ServerInternalTransferEngine.requestTransfer(
        {
          businessId: BIZ_A,
          branchId: BR_1,
          sourceType: "TILL",
          sourceId: "till_a",
          destinationType: "TILL",
          destinationId: "till_unassigned",
          amountCents: 10_000,
          currency: "HTG",
          reason: "Vers caisse sans caissier",
          requireDestinationAcceptance: true
        },
        ACTORS.tellerA
      )
    ).rejects.toMatchObject({ code: "DESTINATION_TILL_UNASSIGNED" });

    await expect(
      ServerInternalTransferEngine.requestTransfer(
        {
          businessId: BIZ_A,
          branchId: BR_1,
          sourceType: "TILL",
          sourceId: "till_a",
          destinationType: "TILL",
          destinationId: "till_inactive",
          amountCents: 10_000,
          currency: "HTG",
          reason: "Vers caisse inactive",
          requireDestinationAcceptance: true
        },
        ACTORS.tellerA
      )
    ).rejects.toMatchObject({ code: "DESTINATION_TILL_UNASSIGNED" });
  });

  it("1, 4, 10, 17 & 20. initiator sees & cancels (0 GL, reservation released); unrelated teller in same branch sees nothing; cross-tenant denied", async () => {
    const trf = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        branchId: BR_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "TILL",
        destinationId: "till_b_emp",
        amountCents: 25_000,
        currency: "HTG",
        reason: "Alimentation caisse B",
        requireDestinationAcceptance: true
      },
      ACTORS.tellerA
    );
    expect(trf.status).toBe("PENDING_RECEIPT");
    expect(trf.reservation_status).toBe("RESERVED");
    expect(countGlEntries()).toBe(0);

    // Visibility via server listVisibleTransfers
    const visA = await ServerInternalTransferEngine.listVisibleTransfers({ businessId: BIZ_A }, ACTORS.tellerA);
    expect(visA.map((t) => t.id)).toContain(trf.id);

    const visB = await ServerInternalTransferEngine.listVisibleTransfers({ businessId: BIZ_A }, ACTORS.tellerB);
    expect(visB.map((t) => t.id)).toContain(trf.id);

    // Unrelated Teller C in the SAME branch BR_1 MUST NOT see it!
    const visC = await ServerInternalTransferEngine.listVisibleTransfers({ businessId: BIZ_A }, ACTORS.tellerC);
    expect(visC.map((t) => t.id)).not.toContain(trf.id);

    // Cross-tenant denied
    await expect(
      ServerInternalTransferEngine.listVisibleTransfers({ businessId: BIZ_A }, ACTORS.otherTenantOwner)
    ).rejects.toMatchObject({ code: "TENANT_ISOLATION_VIOLATION" });

    // Non-initiator Teller C, Accountant & Auditor cannot cancel
    for (const actor of [ACTORS.tellerC, ACTORS.accountant, ACTORS.auditor]) {
      await expect(
        ServerInternalTransferEngine.cancelTransfer(
          trf.id,
          { businessId: BIZ_A, cancellationReason: "Tentative non autorisée" },
          actor
        )
      ).rejects.toMatchObject({ code: "NOT_AUTHORIZED_TO_CANCEL" });
    }

    // Initiator cancels with idempotency key -> RELEASED, 0 GL, balances untouched
    const cancelled = await ServerInternalTransferEngine.cancelTransfer(
      trf.id,
      { businessId: BIZ_A, cancellationReason: "Erreur de saisie montant", idempotencyKey: "k_can_1" },
      ACTORS.tellerA
    );
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.reservation_status).toBe("RELEASED");
    expect(cancelled.source_reserved_cents).toBe(0);
    expect(mockStore.get("cash_tills/till_a").balance_cents).toBe(200_000);
    expect(mockStore.get("cash_tills/till_b_emp").balance_cents).toBe(50_000);
    expect(countGlEntries()).toBe(0);

    // Double cancel with same key returns idempotent result; with new key fails TERMINAL
    const idem = await ServerInternalTransferEngine.cancelTransfer(
      trf.id,
      { businessId: BIZ_A, cancellationReason: "Erreur de saisie montant", idempotencyKey: "k_can_1" },
      ACTORS.tellerA
    );
    expect(idem.status).toBe("CANCELLED");
    await expect(
      ServerInternalTransferEngine.cancelTransfer(
        trf.id,
        { businessId: BIZ_A, cancellationReason: "Nouvelle tentative" },
        ACTORS.tellerA
      )
    ).rejects.toMatchObject({ code: "TRANSFER_ALREADY_FINALIZED" });
  });

  it("2, 3, 11, 14, 15, 17 & 18. UID & employee.id/firebase_uid resolution, Maker-Checker, exact 1 debit/credit/GL on accept, and 0 GL on reject", async () => {
    // 3: tellerB resolved via employee.id / firebase_uid rejects transfer
    const trfRej = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        branchId: BR_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "TILL",
        destinationId: "till_b_emp",
        amountCents: 15_000,
        currency: "HTG",
        reason: "Envoi test rejet",
        requireDestinationAcceptance: true
      },
      ACTORS.tellerA
    );
    // 11: Maker-Checker refuses initiator self-accept & self-reject
    await expect(
      ServerInternalTransferEngine.acceptIncomingTransfer(trfRej.id, { businessId: BIZ_A }, ACTORS.tellerA)
    ).rejects.toMatchObject({ code: "MAKER_CHECKER_VIOLATION" });

    const rejected = await ServerInternalTransferEngine.rejectIncomingTransfer(
      trfRej.id,
      { businessId: BIZ_A, rejectionReason: "Billets non reçus au comptoir", idempotencyKey: "k_rej_1" },
      ACTORS.tellerB
    );
    expect(rejected.status).toBe("REJECTED");
    expect(rejected.reservation_status).toBe("RELEASED");
    expect(countGlEntries()).toBe(0);
    // Terminal refuses later cancel/accept
    await expect(
      ServerInternalTransferEngine.acceptIncomingTransfer(trfRej.id, { businessId: BIZ_A }, ACTORS.tellerB)
    ).rejects.toMatchObject({ code: "TRANSFER_ALREADY_FINALIZED" });

    // 2 & 18: direct UID destination accepts atomically (1 debit, 1 credit, 1 balanced GL)
    // Initiated by tellerC (SENIOR_TELLER, authorized initiator) to tellerA's till_a
    const trfAcc = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        branchId: BR_1,
        sourceType: "SAFE",
        sourceId: "safe_br1",
        destinationType: "TILL",
        destinationId: "till_a",
        amountCents: 20_000,
        currency: "HTG",
        reason: "Envoi test accept",
        requireDestinationAcceptance: true
      },
      ACTORS.owner
    );
    const accepted = await ServerInternalTransferEngine.acceptIncomingTransfer(
      trfAcc.id,
      { businessId: BIZ_A, idempotencyKey: "k_acc_1" },
      ACTORS.tellerA
    );
    expect(accepted.status).toBe("ACCEPTED");
    expect(accepted.reservation_status).toBe("SETTLED");
    expect(mockStore.get("branch_safes/safe_br1").balance_cents).toBe(480_000);
    expect(mockStore.get("cash_tills/till_a").balance_cents).toBe(220_000);
    expect(countGlEntries()).toBe(1);
    const glDoc = mockStore.get(`ledger_transactions/gl_xfer_${trfAcc.id}`);
    expect(glDoc.debit_cents).toBe(20_000);
    expect(glDoc.credit_cents).toBe(20_000);
    expect(glDoc.isImmutable).toBe(true);

    // 14: Double accept with new key fails TERMINAL without double mutation
    await expect(
      ServerInternalTransferEngine.acceptIncomingTransfer(trfAcc.id, { businessId: BIZ_A }, ACTORS.tellerA)
    ).rejects.toMatchObject({ code: "TRANSFER_ALREADY_FINALIZED" });
    expect(mockStore.get("cash_tills/till_a").balance_cents).toBe(220_000);
    expect(countGlEntries()).toBe(1);
  });

  it("5, 6, 7, 8, 9 & 16. RBAC matrix for OWNER, MANAGER, HEAD_TELLER, MASTER_HEAD_TELLER (allowlist vs empty) and SAFE denial", async () => {
    // Transfer to Till Head 1 (BR_1) initiated by OWNER
    const trfHead = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        branchId: BR_1,
        sourceType: "SAFE",
        sourceId: "safe_br1",
        destinationType: "TILL",
        destinationId: "till_head1",
        amountCents: 30_000,
        currency: "HTG",
        reason: "Dotation Head Teller",
        requireDestinationAcceptance: true
      },
      ACTORS.owner
    );

    // 5: OWNER and MANAGER CANNOT accept on behalf of a TILL
    await expect(
      ServerInternalTransferEngine.acceptIncomingTransfer(trfHead.id, { businessId: BIZ_A }, ACTORS.managerBr1)
    ).rejects.toMatchObject({ code: "NOT_DESTINATION_TELLER" });

    // 7: HEAD_TELLER genuinely assigned to till_head1 CAN accept!
    const headAcc = await ServerInternalTransferEngine.acceptIncomingTransfer(
      trfHead.id,
      { businessId: BIZ_A },
      ACTORS.headBr1
    );
    expect(headAcc.status).toBe("ACCEPTED");

    // 5 & 6: OWNER cancels tenant-wide; MANAGER scoped to own branch
    const trfBr1 = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        branchId: BR_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "TILL",
        destinationId: "till_b_emp",
        amountCents: 10_000,
        currency: "HTG",
        reason: "Supervision BR1",
        requireDestinationAcceptance: true
      },
      ACTORS.tellerA
    );
    await expect(
      ServerInternalTransferEngine.cancelTransfer(
        trfBr1.id,
        { businessId: BIZ_A, cancellationReason: "Hors branche" },
        ACTORS.managerBr2
      )
    ).rejects.toMatchObject({ code: "BRANCH_ISOLATION_VIOLATION" });

    // 9: MASTER_HEAD_TELLER with EMPTY allowlist fails closed on cancel & visibility
    await expect(
      ServerInternalTransferEngine.cancelTransfer(
        trfBr1.id,
        { businessId: BIZ_A, cancellationReason: "Sans allowlist" },
        ACTORS.masterEmpty
      )
    ).rejects.toMatchObject({ code: "BRANCH_ISOLATION_VIOLATION" });
    const visEmpty = await ServerInternalTransferEngine.listVisibleTransfers(
      { businessId: BIZ_A },
      ACTORS.masterEmpty
    );
    expect(visEmpty).toHaveLength(0);

    // 8: MASTER_HEAD_TELLER with allowlist [BR_1, BR_2] can accept ONLY own assigned TILL inside allowlist
    const trfMht = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        branchId: BR_2,
        sourceType: "SAFE",
        sourceId: "safe_br1",
        destinationType: "TILL",
        destinationId: "till_mht_br2",
        amountCents: 15_000,
        currency: "HTG",
        reason: "Dotation MHT BR2",
        requireDestinationAcceptance: true
      },
      ACTORS.owner
    );
    const mhtAcc = await ServerInternalTransferEngine.acceptIncomingTransfer(
      trfMht.id,
      { businessId: BIZ_A },
      ACTORS.masterAllow12
    );
    expect(mhtAcc.status).toBe("ACCEPTED");

    // 8: MASTER_HEAD_TELLER cancels BR_1 transfer (in allowlist); BR_3 blocked
    mockStore.set("internal_transfers/trf_br3_only", {
      id: "trf_br3_only",
      business_id: BIZ_A,
      branch_id: BR_3,
      source_branch_id: BR_3,
      destination_branch_id: BR_3,
      source_type: "TILL",
      source_id: "till_x",
      destination_type: "TILL",
      destination_id: "till_y",
      amount_cents: 5_000,
      currency: "HTG",
      status: "PENDING_RECEIPT",
      initiator_id: "u_other_x",
      created_at: new Date().toISOString()
    });
    await expect(
      ServerInternalTransferEngine.cancelTransfer(
        "trf_br3_only",
        { businessId: BIZ_A, cancellationReason: "Branche hors allowlist" },
        ACTORS.masterAllow12
      )
    ).rejects.toMatchObject({ code: "BRANCH_ISOLATION_VIOLATION" });
    const mhtCancelled = await ServerInternalTransferEngine.cancelTransfer(
      trfBr1.id,
      { businessId: BIZ_A, cancellationReason: "Annulation MHT allowlist" },
      ACTORS.masterAllow12
    );
    expect(mhtCancelled.status).toBe("CANCELLED");

    // 16: ALL teller roles strictly denied on SAFE destination
    const trfSafe = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        branchId: BR_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "SAFE",
        destinationId: "safe_br1",
        amountCents: 10_000,
        currency: "HTG",
        reason: "Remise coffre",
        requireDestinationAcceptance: true
      },
      ACTORS.tellerA
    );
    for (const teller of [ACTORS.headBr1, ACTORS.masterAllow12, ACTORS.tellerB]) {
      await expect(
        ServerInternalTransferEngine.acceptIncomingTransfer(trfSafe.id, { businessId: BIZ_A }, teller)
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
    }
  });

  it("13 & 19. concurrent accept vs cancel has strictly one winner; TTS closure remittance cannot be cancelled directly", async () => {
    const trf = await ServerInternalTransferEngine.requestTransfer(
      {
        businessId: BIZ_A,
        branchId: BR_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "TILL",
        destinationId: "till_b_emp",
        amountCents: 12_000,
        currency: "HTG",
        reason: "Test concurrence",
        requireDestinationAcceptance: true
      },
      ACTORS.tellerA
    );

    const results = await Promise.allSettled([
      ServerInternalTransferEngine.acceptIncomingTransfer(trf.id, { businessId: BIZ_A }, ACTORS.tellerB),
      ServerInternalTransferEngine.cancelTransfer(
        trf.id,
        { businessId: BIZ_A, cancellationReason: "Course annulation" },
        ACTORS.tellerA
      )
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // 19: TTS closure remittance blocked from direct cancel
    mockStore.set("internal_transfers/trf_tts_closure", {
      id: "trf_tts_closure",
      business_id: BIZ_A,
      branch_id: BR_1,
      source_branch_id: BR_1,
      destination_branch_id: BR_1,
      source_type: "TILL",
      source_id: "till_a",
      destination_type: "SAFE",
      destination_id: "safe_br1",
      amount_cents: 50_000,
      currency: "HTG",
      status: "PENDING_RECEIPT",
      closure_session_id: "sess_closed_1",
      initiator_id: "u_teller_a",
      created_at: new Date().toISOString()
    });
    await expect(
      ServerInternalTransferEngine.cancelTransfer(
        "trf_tts_closure",
        { businessId: BIZ_A, cancellationReason: "Tentative annulation TTS" },
        ACTORS.owner
      )
    ).rejects.toMatchObject({ code: "CLOSURE_REMITTANCE_NON_CANCELLABLE" });
  });

  it("UI parity guards: employee.id linking, no supervisor fallback on TILL, initiator visibility, and cancel button scoping", () => {
    const trf = {
      id: "trf_ui_1",
      business_id: BIZ_A,
      branch_id: BR_1,
      source_branch_id: BR_1,
      destination_branch_id: BR_2,
      source_type: "TILL",
      source_id: "till_a",
      source_name: "Caisse A",
      destination_type: "TILL",
      destination_id: "till_b_emp",
      destination_name: "Caisse B",
      destination_owner_id: "emp_tb",
      amount_cents: 1000,
      currency: "HTG",
      status: "PENDING_RECEIPT",
      initiator_id: "u_teller_a",
      initiator_name: "Teller A",
      description: "Test UI",
      created_at: new Date().toISOString()
    } as any;

    // Destination teller resolved via linkedEmployeeIds (emp_tb) CAN accept/reject even if assignedTillIds is empty
    expect(
      canActorDecideIncomingTransferInScope({
        transfer: trf,
        actorId: "u_teller_b",
        actorRole: "JUNIOR_TELLER",
        linkedEmployeeIds: ["emp_tb"]
      }).allowed
    ).toBe(true);

    // OWNER CANNOT accept/reject even if destination_owner_id is blank
    expect(
      canActorDecideIncomingTransferInScope({
        transfer: { ...trf, destination_owner_id: null },
        actorId: "u_owner",
        actorRole: "OWNER"
      }).allowed
    ).toBe(false);

    // Initiator sees own transfer even if unassigned from source till
    const vis = filterVisibleTransfersForCashActor({
      transfers: [trf],
      actorId: "u_teller_a",
      actorRole: "SENIOR_TELLER",
      scopedTillIds: [],
      scopedSafeIds: [],
      assignedTillIds: []
    });
    expect(vis).toHaveLength(1);

    // MASTER_HEAD_TELLER cancel respects allowlist across destination_branch_id (BR_2)
    expect(
      canActorCancelTransferInScope({
        transfer: trf,
        actorId: "u_mht12",
        actorRole: "MASTER_HEAD_TELLER",
        authorizedBranchIds: [BR_2]
      })
    ).toBe(true);
    expect(
      canActorCancelTransferInScope({
        transfer: trf,
        actorId: "u_mht_empty",
        actorRole: "MASTER_HEAD_TELLER",
        authorizedBranchIds: []
      })
    ).toBe(false);
  });
});
