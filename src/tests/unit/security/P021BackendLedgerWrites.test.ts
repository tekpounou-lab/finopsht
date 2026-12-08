import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import {
  LedgerAdminService,
  LEDGER_REFERENCE_LOCKS_COLLECTION,
  buildReferenceLockDocId
} from "../../../domains/accounting/services/LedgerAdminService";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { LedgerRepository } from "../../../repositories/LedgerRepository";
import * as safeFetchModule from "../../../utils/safeFetch";

const TEST_HMAC_SECRET_V2 = "test_forensic_hmac_secret_v2_32_chars_min_123456";

function makeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    uid: "uid_owner_1",
    email: "owner@finops.test",
    emailVerified: true,
    role: "OWNER",
    business_id: "biz_p021_1",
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

const VALID_BODY = {
  branchId: "br_1",
  currency: "HTG",
  amountCents: 15000,
  debitAccountCode: "1010",
  creditAccountCode: "4010",
  businessReference: "INV-2026-001",
  type: "INCOME",
  description: "Vente comptoir",
  category: "SALES"
};

describe("FINOPS P0-2.1 — Backend-Owned Ledger Writes", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  afterEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
    vi.restoreAllMocks();
  });

  it("1-10: validates auth, RBAC, branch scope, tenant, amounts, double-entry, system fields, and businessReference", async () => {
    const db = createInMemoryFirestoreMock() as any;

    // 1. Valid creation -> POSTED official entry + lock + audit + idempotency
    const ok = await LedgerAdminService.createLedgerEntry({
      adminDb: db,
      actor: makeUser(),
      idempotencyKey: "k_ok_1",
      body: VALID_BODY
    });
    expect(ok.replayed).toBe(false);
    expect(ok.entry.status).toBe("POSTED");
    expect(ok.entry.isImmutable).toBe(true);
    expect(ok.entry.signerId).toBe("uid_owner_1");
    expect(db._store.has(`ledger_transactions/${ok.transactionId}`)).toBe(true);
    const lockId = buildReferenceLockDocId("biz_p021_1", "INCOME", "INV-2026-001");
    expect(db._store.has(`${LEDGER_REFERENCE_LOCKS_COLLECTION}/${lockId}`)).toBe(true);

    // 2. Unauthenticated -> UNAUTHENTICATED
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: null,
        idempotencyKey: "k_unauth",
        body: VALID_BODY
      })
    ).rejects.toThrow(/Authentification/i);

    // 3. AUDITOR -> FORBIDDEN_ROLE
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser({ role: "AUDITOR" }),
        idempotencyKey: "k_aud",
        body: { ...VALID_BODY, businessReference: "INV-AUD" }
      })
    ).rejects.toThrow(/lecture seule/i);

    // 4. Inactive user -> USER_INACTIVE
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        actorStatus: "SUSPENDED",
        idempotencyKey: "k_susp",
        body: { ...VALID_BODY, businessReference: "INV-SUSP" }
      })
    ).rejects.toThrow(/inactif|révoqué/i);

    // 5. Foreign tenant -> TENANT_ISOLATION_VIOLATION
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser({ business_id: "biz_p021_1" }),
        idempotencyKey: "k_xtenant",
        body: { ...VALID_BODY, businessId: "biz_foreign", businessReference: "INV-XT" }
      })
    ).rejects.toThrow(/tenant/i);

    // 6. Branch-scoped role missing branchId -> MISSING_BRANCH_SCOPE
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser({ role: "MANAGER", branch_id: "br_1" }),
        idempotencyKey: "k_nobr",
        body: { ...VALID_BODY, branchId: undefined, businessReference: "INV-NOBR" }
      })
    ).rejects.toThrow(/succursale/i);

    // 7. Invalid amount -> INVALID_AMOUNT_CENTS
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_badamt",
        body: { ...VALID_BODY, amountCents: -50, businessReference: "INV-BADAMT" }
      })
    ).rejects.toThrow(/Montant/i);

    // 8. Unbalanced debit/credit -> UNBALANCED_LEDGER_ENTRY
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_unbal",
        body: {
          ...VALID_BODY,
          debitAmountCents: 15000,
          creditAmountCents: 14000,
          businessReference: "INV-UNBAL"
        }
      })
    ).rejects.toThrow(/déséquilibrée/i);

    // 9. Client injecting status: POSTED or postedAt -> CLIENT_STATUS_INJECTION_FORBIDDEN / CLIENT_SYSTEM_FIELD_FORBIDDEN
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_inj_status",
        body: { ...VALID_BODY, status: "POSTED", businessReference: "INV-INJ1" }
      })
    ).rejects.toThrow(/statut comptable/i);

    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_inj_posted",
        body: { ...VALID_BODY, postedAt: "2026-01-01T00:00:00Z", businessReference: "INV-INJ2" }
      })
    ).rejects.toThrow(/postedAt/i);

    // 10. Missing businessReference -> MISSING_BUSINESS_REFERENCE
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_noref",
        body: { ...VALID_BODY, businessReference: "  " }
      })
    ).rejects.toThrow(/référence métier/i);
  });

  it("11-16: enforces idempotency replay/mismatch and atomic businessReference uniqueness + tenant isolation", async () => {
    const db = createInMemoryFirestoreMock() as any;

    const first = await LedgerAdminService.createLedgerEntry({
      adminDb: db,
      actor: makeUser(),
      idempotencyKey: "k_idem_1",
      body: { ...VALID_BODY, businessReference: "REF-UNIQUE-1" }
    });

    // 11. Same actor + same key + same payload -> replay
    const replay = await LedgerAdminService.createLedgerEntry({
      adminDb: db,
      actor: makeUser(),
      idempotencyKey: "k_idem_1",
      body: { ...VALID_BODY, businessReference: "REF-UNIQUE-1" }
    });
    expect(replay.replayed).toBe(true);
    expect(replay.transactionId).toBe(first.transactionId);

    // 12. Same key + different payload -> reject
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_idem_1",
        body: { ...VALID_BODY, amountCents: 99999, businessReference: "REF-UNIQUE-1" }
      })
    ).rejects.toThrow(/contenu de requête différent/i);

    // 13. Different actor + same key -> reject
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser({ uid: "uid_owner_2" }),
        idempotencyKey: "k_idem_1",
        body: { ...VALID_BODY, businessReference: "REF-UNIQUE-1" }
      })
    ).rejects.toThrow(/autre utilisateur/i);

    // 14. Same businessReference + different HTTP key -> DUPLICATE_BUSINESS_REFERENCE
    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_idem_2",
        body: { ...VALID_BODY, businessReference: "REF-UNIQUE-1" }
      })
    ).rejects.toThrow(/existe déjà/i);

    // 16. Same businessReference in distinct tenant -> allowed
    const otherTenant = await LedgerAdminService.createLedgerEntry({
      adminDb: db,
      actor: makeUser({ uid: "uid_other_biz", business_id: "biz_p021_2" }),
      idempotencyKey: "k_idem_1",
      body: { ...VALID_BODY, businessReference: "REF-UNIQUE-1" }
    });
    expect(otherTenant.replayed).toBe(false);
    expect(otherTenant.transactionId).not.toBe(first.transactionId);
  });

  it("17-19: rolls back atomically with zero orphan writes when audit fails", async () => {
    const db = createInMemoryFirestoreMock() as any;
    delete process.env.FORENSIC_HMAC_SECRET_V2;
    delete process.env.FORENSIC_HMAC_SECRET;

    await expect(
      LedgerAdminService.createLedgerEntry({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_fail_audit",
        body: { ...VALID_BODY, businessReference: "REF-ROLLBACK-1" }
      })
    ).rejects.toThrow(/FORENSIC_HMAC_SECRET_V2/i);

    expect(db._store.size).toBe(0);
  });

  it("21-24: handles bulk-import atomic batches, intra-batch duplicates, persisted collisions, and >200 chunked mode", async () => {
    const db = createInMemoryFirestoreMock() as any;

    // 21. Valid atomic batch
    const batchRes = await LedgerAdminService.bulkImportLedgerEntries({
      adminDb: db,
      actor: makeUser(),
      idempotencyKey: "k_bulk_1",
      body: {
        branchId: "br_1",
        entries: [
          { ...VALID_BODY, businessReference: "BULK-1" },
          { ...VALID_BODY, businessReference: "BULK-2" }
        ]
      }
    });
    expect(batchRes.mode).toBe("SINGLE_ATOMIC_TRANSACTION");
    expect(batchRes.globalAtomic).toBe(true);
    expect(batchRes.succeededCount).toBe(2);

    // 22. Duplicate in batch -> DUPLICATE_BUSINESS_REFERENCE_IN_BATCH
    await expect(
      LedgerAdminService.bulkImportLedgerEntries({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_bulk_dup_in",
        body: {
          branchId: "br_1",
          entries: [
            { ...VALID_BODY, businessReference: "BULK-DUP" },
            { ...VALID_BODY, businessReference: "BULK-DUP" }
          ]
        }
      })
    ).rejects.toThrow(/dupliquée dans le lot/i);

    // 23. Collision with persisted reference -> DUPLICATE_BUSINESS_REFERENCE
    await expect(
      LedgerAdminService.bulkImportLedgerEntries({
        adminDb: db,
        actor: makeUser(),
        idempotencyKey: "k_bulk_collide",
        body: {
          branchId: "br_1",
          entries: [{ ...VALID_BODY, businessReference: "BULK-1" }]
        }
      })
    ).rejects.toThrow(/Collision avec une référence métier/i);

    // 24. > 200 entries -> CHUNKED_PARTIAL_ATOMICITY (globalAtomic: false)
    const largeEntries = Array.from({ length: 205 }, (_, i) => ({
      ...VALID_BODY,
      businessReference: `BULK-BIG-${i}`
    }));
    const largeRes = await LedgerAdminService.bulkImportLedgerEntries({
      adminDb: db,
      actor: makeUser(),
      idempotencyKey: "k_bulk_large",
      body: { branchId: "br_1", entries: largeEntries }
    });
    expect(largeRes.mode).toBe("CHUNKED_PARTIAL_ATOMICITY");
    expect(largeRes.globalAtomic).toBe(false);
    expect(largeRes.succeededCount).toBe(205);
    expect(largeRes.chunkResults.length).toBe(2);
  });

  it("26: LedgerRepository.save & batchSave call backend API without sending client status/createdAt", async () => {
    const fetchSpy = vi
      .spyOn(safeFetchModule, "safeFetchJson")
      .mockResolvedValue({ success: true, succeededCount: 1, failedCount: 0 } as any);

    await LedgerRepository.save({
      id: "tx_client_1",
      business_id: "biz_p021_1",
      branchId: "br_1",
      departmentId: "dept_1",
      costCenterId: "cc_1",
      date: "2026-12-07",
      description: "Test save",
      amount: 100,
      amount_cents: 10000,
      currency: "HTG",
      type: "INCOME",
      category: "SALES",
      status: "POSTED",
      debit_account: "1010",
      credit_account: "4010",
      isImmutable: true,
      createdAt: "2026-12-07T00:00:00Z"
    } as any);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/ledger/entries");
    const sentBody = JSON.parse(String(opts?.body || "{}"));
    expect(sentBody.status).toBeUndefined();
    expect(sentBody.createdAt).toBeUndefined();
    expect(sentBody.isImmutable).toBeUndefined();
    expect(sentBody.businessReference).toBe("tx_client_1");
  });
});
