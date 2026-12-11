import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { CashContainerAdminService } from "../../../domains/cash/services/CashContainerAdminService";
import { CashManagementRepository } from "../../../repositories/CashManagementRepository";
import { TillSessionEngine } from "../../../domains/cash/services/TillSessionEngine";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import * as safeFetchModule from "../../../utils/safeFetch";

const TEST_HMAC_SECRET_V2 = "test_forensic_hmac_secret_v2_32_chars_min_123456";

function makeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    uid: "uid_owner_p023",
    email: "owner@p023.test",
    emailVerified: true,
    role: "OWNER",
    business_id: "biz_p023_1",
    isSuperAdmin: false,
    branch_id: "br_1",
    ...overrides
  };
}

function createInMemoryFirestoreMock() {
  const store = new Map<string, Record<string, any>>();
  const makeDocRef = (path: string) => ({
    path,
    id: path.split("/").pop()!,
    async get() {
      const data = store.get(path);
      return {
        exists: Boolean(data),
        id: path.split("/").pop()!,
        data: () => (data ? { ...data } : undefined)
      };
    }
  });

  return {
    collection: (col: string) => ({
      doc: (id: string) => makeDocRef(`${col}/${id}`)
    }),
    async runTransaction(fn: (tx: any) => Promise<void>) {
      const stagedWrites = new Map<string, Record<string, any>>();
      const tx = {
        async get(ref: { path: string }) {
          const data = store.get(ref.path);
          return {
            exists: Boolean(data),
            data: () => (data ? { ...data } : undefined)
          };
        },
        set(ref: { path: string }, data: Record<string, any>, opts?: { merge?: boolean }) {
          const prev = opts?.merge ? stagedWrites.get(ref.path) || store.get(ref.path) || {} : {};
          stagedWrites.set(ref.path, { ...prev, ...data });
        },
        update(ref: { path: string }, data: Record<string, any>) {
          const prev = stagedWrites.get(ref.path) || store.get(ref.path) || {};
          stagedWrites.set(ref.path, { ...prev, ...data });
        }
      };
      await fn(tx);
      for (const [k, v] of stagedWrites.entries()) {
        store.set(k, v);
      }
    },
    _store: store
  };
}

describe("FINOPS P0-2.3 — Backend-Owned Cash & Safe Writes", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  afterEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
    vi.restoreAllMocks();
  });

  it("1-5, 12-15: enforces auth, AUDITOR read-only, tenant, branch scope, balance_cents protection, and assignment", async () => {
    const db = createInMemoryFirestoreMock() as any;

    // Create till with balance_cents = 0
    const created = await CashContainerAdminService.upsertTill({
      adminDb: db,
      actor: makeUser(),
      idempotencyKey: "k_till_create_1",
      body: { id: "till_1", branch_id: "br_1", name: "Guichet 1", currency: "HTG" }
    });
    expect(created.till.balance_cents).toBe(0);
    expect(created.till.status).toBe("CLOSED");

    // 13. Reject direct client balance_cents mutation
    await expect(
      CashContainerAdminService.upsertTill({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_till_bad_bal",
        body: { id: "till_1", branch_id: "br_1", currency: "HTG", balance_cents: 999999 }
      })
    ).rejects.toThrow(/CLIENT_BALANCE_MUTATION_FORBIDDEN|balance_cents/i);

    // 12. Reject client forcing status: OPEN via upsertTill
    await expect(
      CashContainerAdminService.upsertTill({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_till_bad_status",
        body: { id: "till_1", branch_id: "br_1", currency: "HTG", status: "OPEN" }
      })
    ).rejects.toThrow(/INVALID_TILL_STATUS_MUTATION|sessions\/open/i);

    // 14. AUDITOR read-only
    await expect(
      CashContainerAdminService.upsertTill({
        adminDb: db,
        actor: makeUser({ role: "AUDITOR" }),
        idempotencyKey: "k_till_aud",
        body: { id: "till_2", branch_id: "br_1", currency: "HTG" }
      })
    ).rejects.toThrow(/lecture seule/i);

    // 3. Cross-tenant access refused
    await expect(
      CashContainerAdminService.upsertTill({
        adminDb: db,
        actor: makeUser({ business_id: "biz_foreign" }),
        idempotencyKey: "k_till_xt",
        body: { id: "till_1", branch_id: "br_1", currency: "HTG" }
      })
    ).rejects.toThrow(/inter-tenant/i);

    // 4. Cross-branch access refused for branch-scoped HEAD_TELLER
    db._store.set("employees/emp_1", {
      id: "emp_1",
      name: "Jean",
      business_id: "biz_p023_1",
      branchId: "br_1",
      role: "SENIOR_TELLER",
      operational_profile: "teller",
      status: "ACTIVE"
    });
    await expect(
      CashContainerAdminService.assignTillTeller({
        adminDb: db,
        actor: makeUser({ role: "HEAD_TELLER", branch_id: "br_2" }),
        tillId: "till_1",
        idempotencyKey: "k_assign_xbr",
        body: { tellerId: "emp_1", tellerName: "Jean", branchId: "br_2" }
      })
    ).rejects.toThrow(/hors du périmètre|autre succursale/i);

    // 5. Valid assignment by HEAD_TELLER of same branch
    const assigned = await CashContainerAdminService.assignTillTeller({
      adminDb: db,
      actor: makeUser({ role: "HEAD_TELLER", branch_id: "br_1" }),
      tillId: "till_1",
      idempotencyKey: "k_assign_ok",
      body: { tellerId: "emp_1", tellerName: "Jean", branchId: "br_1" }
    });
    expect(assigned.tellerId).toBe("emp_1");
    expect(db._store.get("cash_tills/till_1")?.assigned_teller_id).toBe("emp_1");

    // 1. Valid session open
    const opened = await CashContainerAdminService.openTillSession({
      adminDb: db,
      actor: makeUser({ uid: "emp_1", role: "SENIOR_TELLER", branch_id: "br_1" }),
      idempotencyKey: "k_open_ok",
      body: {
        tillId: "till_1",
        openingBalanceCents: 0,
        operatorProfile: "teller"
      }
    });
    expect(opened.till.status).toBe("OPEN");
    expect(opened.session.status).toBe("ACTIVE");

    // 2. Unauthorized role (EMPLOYEE) cannot open till
    await expect(
      CashContainerAdminService.openTillSession({
        adminDb: db,
        actor: makeUser({ role: "EMPLOYEE", branch_id: "br_1" }),
        idempotencyKey: "k_open_unauth",
        body: { tillId: "till_1", openingBalanceCents: 0 }
      })
    ).rejects.toThrow(/autoris|FORBIDDEN/i);
  });

  it("8-11: enforces idempotency, rollback on audit failure, and atomic teller cash projection balance_cents", async () => {
    const db = createInMemoryFirestoreMock() as any;

    // Seed persisted Teller employee + assigned OPEN till
    db._store.set("employees/teller_1", {
      id: "teller_1",
      name: "Teller One",
      business_id: "biz_p023_1",
      branchId: "br_1",
      role: "SENIOR_TELLER",
      operational_profile: "teller",
      status: "ACTIVE"
    });
    db._store.set("cash_tills/till_open_1", {
      id: "till_open_1",
      business_id: "biz_p023_1",
      branch_id: "br_1",
      name: "Guichet A",
      type: "TILL",
      currency: "HTG",
      linked_account_code: "1010",
      balance_cents: 10000,
      status: "OPEN",
      assigned_teller_id: "teller_1",
      assigned_teller_name: "Teller One",
      active_session_id: "sess_active_1"
    });

    // 11. Atomic teller cash inflow (+5000c) -> GL + teller_transactions + balance_cents=15000
    const op1 = await CashContainerAdminService.postTellerCashOperation({
      adminDb: db,
      actor: makeUser({ uid: "teller_1", role: "SENIOR_TELLER", branch_id: "br_1" }),
      idempotencyKey: "k_ttx_1",
      body: {
        tillId: "till_open_1",
        branchId: "br_1",
        currency: "HTG",
        amountCents: 5000,
        flowBehavior: 1,
        businessReference: "TTX-REF-1",
        operatorProfile: "teller"
      }
    });
    expect(op1.newBalanceCents).toBe(15000);
    expect(db._store.get("cash_tills/till_open_1")?.balance_cents).toBe(15000);
    expect(db._store.get(`ledger_transactions/${op1.ledgerTransactionId}`)?.amount_cents).toBe(5000);

    // 9. Idempotent replay -> no double increment
    const replay = await CashContainerAdminService.postTellerCashOperation({
      adminDb: db,
      actor: makeUser({ uid: "teller_1", role: "SENIOR_TELLER", branch_id: "br_1" }),
      idempotencyKey: "k_ttx_1",
      body: {
        tillId: "till_open_1",
        branchId: "br_1",
        currency: "HTG",
        amountCents: 5000,
        flowBehavior: 1,
        businessReference: "TTX-REF-1",
        operatorProfile: "teller"
      }
    });
    expect(replay.replayed).toBe(true);
    expect(db._store.get("cash_tills/till_open_1")?.balance_cents).toBe(15000);

    // 9b. Different payload with same key -> IDEMPOTENCY_PAYLOAD_MISMATCH
    await expect(
      CashContainerAdminService.postTellerCashOperation({
        adminDb: db,
        actor: makeUser({ uid: "teller_1", role: "SENIOR_TELLER", branch_id: "br_1" }),
        idempotencyKey: "k_ttx_1",
        body: {
          tillId: "till_open_1",
          branchId: "br_1",
          currency: "HTG",
          amountCents: 9000,
          flowBehavior: 1,
          businessReference: "TTX-REF-1",
          operatorProfile: "teller"
        }
      })
    ).rejects.toThrow(/contenu de requête différent/i);

    // 10. Audit failure -> atomic rollback (balance_cents stays 15000)
    delete process.env.FORENSIC_HMAC_SECRET_V2;
    delete process.env.FORENSIC_HMAC_SECRET;
    await expect(
      CashContainerAdminService.postTellerCashOperation({
        adminDb: db,
        actor: makeUser({ uid: "teller_1", role: "SENIOR_TELLER", branch_id: "br_1" }),
        idempotencyKey: "k_ttx_rb",
        body: {
          tillId: "till_open_1",
          branchId: "br_1",
          currency: "HTG",
          amountCents: 2000,
          flowBehavior: 1,
          businessReference: "TTX-REF-RB",
          operatorProfile: "teller"
        }
      })
    ).rejects.toThrow(/FORENSIC_HMAC_SECRET_V2/i);
    expect(db._store.get("cash_tills/till_open_1")?.balance_cents).toBe(15000);
  });

  it("Client SDK repositories route via backend APIs and block direct deleteTill/deleteSafe/saveSession", async () => {
    const fetchSpy = vi.spyOn(safeFetchModule, "safeFetchJson").mockResolvedValue({
      success: true,
      till: { id: "t1" },
      session: { id: "s1" }
    } as any);

    await CashManagementRepository.saveTill({
      id: "t1",
      business_id: "biz_p023_1",
      branch_id: "br_1",
      name: "T1",
      currency: "HTG",
      balance_cents: 50000, // must be stripped before sending!
      status: "CLOSED"
    } as any);
    expect(fetchSpy.mock.calls[0][0]).toBe("/api/cash/tills");
    const sent = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body || "{}"));
    expect(sent.balance_cents).toBeUndefined();

    await TillSessionEngine.openSession({
      tillId: "t1",
      operatorId: "u1",
      operatorName: "Teller",
      openingBalanceCents: 0
    });
    expect(fetchSpy.mock.calls[1][0]).toBe("/api/cash/sessions/open");

    await expect(CashManagementRepository.deleteTill("t1")).rejects.toThrow(/CASH_CLIENT_DELETE_DISABLED/);
    await expect(CashManagementRepository.deleteSafe("s1")).rejects.toThrow(/CASH_CLIENT_DELETE_DISABLED/);
    await expect(CashManagementRepository.saveSession({ id: "sess1" } as any)).rejects.toThrow(
      /TILL_SESSION_CLIENT_WRITE_DISABLED/
    );
  });
});
