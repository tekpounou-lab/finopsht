import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { LedgerAdminService } from "../../../domains/accounting/services/LedgerAdminService";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { LedgerRepository } from "../../../repositories/LedgerRepository";
import * as safeFetchModule from "../../../utils/safeFetch";

const TEST_HMAC_SECRET_V2 = "test_forensic_hmac_secret_v2_32_chars_min_123456";

function makeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    uid: "uid_owner_p022",
    email: "owner@p022.test",
    emailVerified: true,
    role: "OWNER",
    business_id: "biz_p022_1",
    isSuperAdmin: false,
    branch_id: "br_1",
    ...overrides
  };
}

function createInMemoryFirestoreMock() {
  const store = new Map<string, Record<string, any>>();
  const makeDocRef = (path: string) => ({
    path,
    id: path.split("/").pop()!
  });

  return {
    collection: (col: string) => ({
      doc: (id: string) => makeDocRef(`${col}/${id}`)
    }),
    async runTransaction(fn: (tx: any) => Promise<void>) {
      const stagedWrites = new Map<string, Record<string, any>>();
      const stagedDeletes = new Set<string>();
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
          stagedDeletes.delete(ref.path);
        },
        update(ref: { path: string }, data: Record<string, any>) {
          const prev = stagedWrites.get(ref.path) || store.get(ref.path) || {};
          stagedWrites.set(ref.path, { ...prev, ...data });
        },
        delete(ref: { path: string }) {
          stagedDeletes.add(ref.path);
          stagedWrites.delete(ref.path);
        }
      };
      await fn(tx);
      for (const del of stagedDeletes) {
        store.delete(del);
      }
      for (const [k, v] of stagedWrites.entries()) {
        store.set(k, v);
      }
    },
    _store: store
  };
}

describe("FINOPS P0-2.2 — Remaining Ledger Producers Migration", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  afterEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
    vi.restoreAllMocks();
  });

  it("1-9: reverseLedgerEntry enforces auth, AUDITOR, tenant, status, idempotency, and rollback", async () => {
    const db = createInMemoryFirestoreMock() as any;

    // Seed official POSTED entry
    db._store.set("ledger_transactions/tx_posted_1", {
      id: "tx_posted_1",
      business_id: "biz_p022_1",
      branch_id: "br_1",
      currency: "HTG",
      amount_cents: 10000,
      amount: 100,
      debit_account_code: "1010",
      credit_account_code: "4010",
      type: "INCOME",
      description: "Vente 1",
      category: "SALES",
      status: "POSTED",
      createdBy: "uid_creator",
      isImmutable: true,
      isLocked: true
    });

    // 2. Unauthorized role (MANAGER)
    await expect(
      LedgerAdminService.reverseLedgerEntry({
        adminDb: db,
        actor: makeUser({ role: "MANAGER" }),
        txId: "tx_posted_1",
        idempotencyKey: "rev_mgr",
        body: { branchId: "br_1", reason: "Test" }
      })
    ).rejects.toThrow(/non autoris|contrepasser/i);

    // 3. AUDITOR
    await expect(
      LedgerAdminService.reverseLedgerEntry({
        adminDb: db,
        actor: makeUser({ role: "AUDITOR" }),
        txId: "tx_posted_1",
        idempotencyKey: "rev_aud",
        body: { branchId: "br_1", reason: "Test" }
      })
    ).rejects.toThrow(/lecture seule/i);

    // 4. Non-existent tx
    await expect(
      LedgerAdminService.reverseLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        txId: "tx_missing",
        idempotencyKey: "rev_miss",
        body: { branchId: "br_1", reason: "Test" }
      })
    ).rejects.toThrow(/introuvable/i);

    // 5. Foreign tenant
    await expect(
      LedgerAdminService.reverseLedgerEntry({
        adminDb: db,
        actor: makeUser({ business_id: "biz_foreign" }),
        txId: "tx_posted_1",
        idempotencyKey: "rev_xt",
        body: { branchId: "br_1", reason: "Test" }
      })
    ).rejects.toThrow(/tenant/i);

    // 9. Audit failure rollback -> tx_posted_1 remains POSTED
    delete process.env.FORENSIC_HMAC_SECRET_V2;
    delete process.env.FORENSIC_HMAC_SECRET;
    await expect(
      LedgerAdminService.reverseLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        txId: "tx_posted_1",
        idempotencyKey: "rev_rb",
        body: { branchId: "br_1", reason: "Rollback test" }
      })
    ).rejects.toThrow(/FORENSIC_HMAC_SECRET_V2/i);
    expect(db._store.get("ledger_transactions/tx_posted_1")?.status).toBe("POSTED");

    // 1. Valid reversal
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
    const rev = await LedgerAdminService.reverseLedgerEntry({
      adminDb: db,
      actor: makeUser(),
      txId: "tx_posted_1",
      idempotencyKey: "rev_ok_1",
      body: { branchId: "br_1", reason: "Erreur saisie" }
    });
    expect(rev.replayed).toBe(false);
    expect(rev.result.status).toBe("REVERSED");
    expect(db._store.get("ledger_transactions/tx_posted_1")?.status).toBe("REVERSED");

    // 8. Idempotent retry
    const replay = await LedgerAdminService.reverseLedgerEntry({
      adminDb: db,
      actor: makeUser(),
      txId: "tx_posted_1",
      idempotencyKey: "rev_ok_1",
      body: { branchId: "br_1", reason: "Erreur saisie" }
    });
    expect(replay.replayed).toBe(true);

    // 6. Already reversed -> refused
    await expect(
      LedgerAdminService.reverseLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        txId: "tx_posted_1",
        idempotencyKey: "rev_ok_2",
        body: { branchId: "br_1", reason: "Second reversal" }
      })
    ).rejects.toThrow(/INVALID_REVERSAL_STATUS|REVERSED/i);
  });

  it("10-14: deleteDraftTransactions blocks POSTED/LOCKED/ambiguous/foreign docs and allows DRAFT only; cleanOrphanTransactions is fail-closed", async () => {
    const db = createInMemoryFirestoreMock() as any;
    db._store.set("ledger_transactions/tx_p", { id: "tx_p", business_id: "biz_p022_1", branchId: "br_1", status: "POSTED", isImmutable: true });
    db._store.set("ledger_transactions/tx_l", { id: "tx_l", business_id: "biz_p022_1", branchId: "br_1", status: "LOCKED", isLocked: true });
    db._store.set("ledger_transactions/tx_amb", { id: "tx_amb", business_id: "biz_p022_1", branchId: "br_1" }); // ambiguous missing status
    db._store.set("ledger_transactions/tx_xt", { id: "tx_xt", business_id: "biz_other", branchId: "br_1", status: "DRAFT" });
    db._store.set("ledger_transactions/tx_draft", { id: "tx_draft", business_id: "biz_p022_1", branchId: "br_1", status: "DRAFT" });

    // 10. POSTED refused
    await expect(
      LedgerAdminService.deleteDraftTransactions({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "del_p",
        body: { transactionIds: ["tx_p"] }
      })
    ).rejects.toThrow(/Suppression physique interdite|OFFICIAL_LEDGER_DELETE_FORBIDDEN/i);

    // 11. LOCKED refused
    await expect(
      LedgerAdminService.deleteDraftTransactions({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "del_l",
        body: { transactionIds: ["tx_l"] }
      })
    ).rejects.toThrow(/Suppression physique interdite|OFFICIAL_LEDGER_DELETE_FORBIDDEN/i);

    // 12. Ambiguous status refused
    await expect(
      LedgerAdminService.deleteDraftTransactions({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "del_amb",
        body: { transactionIds: ["tx_amb"] }
      })
    ).rejects.toThrow(/Suppression physique interdite/i);

    // 13. Foreign tenant refused
    await expect(
      LedgerAdminService.deleteDraftTransactions({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "del_xt",
        body: { transactionIds: ["tx_xt"] }
      })
    ).rejects.toThrow(/inter-tenant/i);

    // Valid DRAFT deletion
    const delRes = await LedgerAdminService.deleteDraftTransactions({
      adminDb: db,
      actor: makeUser(),
      idempotencyKey: "del_draft",
      body: { transactionIds: ["tx_draft"] }
    });
    expect(delRes.deletedCount).toBe(1);
    expect(db._store.has("ledger_transactions/tx_draft")).toBe(false);
    expect(db._store.has("ledger_transactions/tx_p")).toBe(true);
    expect(db._store.has("ledger_transactions/tx_l")).toBe(true);

    // 14. cleanOrphanTransactions is fail-closed
    await expect(LedgerRepository.cleanOrphanTransactions("biz_p022_1")).rejects.toThrow(
      /ORPHAN_CLEANUP_DISABLED/i
    );
  });

  it("15-18: LedgerRepository.reverseTransaction and batchDeleteTransactions route exclusively via backend APIs", async () => {
    const fetchSpy = vi.spyOn(safeFetchModule, "safeFetchJson").mockResolvedValue({
      success: true,
      replayed: false,
      result: { originalTxId: "tx_orig_99", reversalTxId: "tx_rev_server_99", status: "REVERSED" },
      deletedCount: 1,
      deletedIds: ["tx_draft_1"]
    } as any);

    const rev = await LedgerRepository.reverseTransaction(
      {
        id: "tx_orig_99",
        business_id: "biz_p022_1",
        branchId: "br_1",
        date: "2026-12-07",
        amount: 50,
        amount_cents: 5000,
        debit_account: "1010",
        credit_account: "4010",
        description: "Test",
        type: "INCOME",
        category: "SALES",
        status: "POSTED"
      } as any,
      "uid_1",
      "Owner",
      "OWNER",
      "Correction"
    );
    expect(rev.id).toBe("tx_rev_server_99");
    expect(fetchSpy.mock.calls[0][0]).toBe("/api/ledger/entries/tx_orig_99/reverse");

    await LedgerRepository.batchDeleteTransactions(["tx_draft_1"], {
      uid: "uid_1",
      business_id: "biz_p022_1",
      branch_id: "br_1"
    });
    expect(fetchSpy.mock.calls[1][0]).toBe("/api/ledger/entries/batch-delete");
  });
});
