import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BankReconciliationAdminService } from "../../../domains/accounting/services/BankReconciliationAdminService";
import { BankReconciliationRepository } from "../../../repositories/accounting/BankReconciliationRepository";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

const { mockGetIdToken } = vi.hoisted(() => ({
  mockGetIdToken: vi.fn(async () => "mock-firebase-id-token")
}));

vi.mock("../../../lib/firebase", () => ({
  auth: {
    currentUser: {
      uid: "user-owner-1",
      getIdToken: mockGetIdToken
    }
  },
  db: null,
  handleFirestoreError: vi.fn(),
  OperationType: { LIST: "LIST", WRITE: "WRITE" }
}));

type StoreMap = Map<string, Record<string, any>>;

function createMockAdminDb(seed: Record<string, Record<string, any>> = {}) {
  const store: StoreMap = new Map();
  Object.entries(seed).forEach(([path, data]) => {
    store.set(path, JSON.parse(JSON.stringify(data)));
  });

  const makeQuery = (colName: string, filters: Array<{ field: string; value: any }> = []) => ({
    where(field: string, _op: string, value: any) {
      return makeQuery(colName, [...filters, { field, value }]);
    },
    async get() {
      const docs: Array<{ id: string; exists: boolean; data: () => any }> = [];
      for (const [path, data] of store.entries()) {
        if (!path.startsWith(`${colName}/`)) continue;
        const docId = path.slice(colName.length + 1);
        const matches = filters.every((f) => data[f.field] === f.value);
        if (matches) {
          docs.push({
            id: docId,
            exists: true,
            data: () => JSON.parse(JSON.stringify(data))
          });
        }
      }
      return { docs, empty: docs.length === 0 };
    }
  });

  const adminDb = {
    collection(colName: string) {
      return {
        doc(docId: string) {
          const path = `${colName}/${docId}`;
          return {
            id: docId,
            path,
            async get() {
              const data = store.get(path);
              return {
                id: docId,
                exists: Boolean(data),
                data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined)
              };
            }
          };
        },
        where(field: string, op: string, value: any) {
          return makeQuery(colName, [{ field, value }]);
        }
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const pendingWrites: Array<{ path: string; data: any; merge?: boolean }> = [];
      const tx = {
        async get(target: any) {
          if (typeof target?.where === "function" || typeof target?.get === "function") {
            return target.get();
          }
          return { exists: false, data: () => undefined };
        },
        set(ref: any, data: any, options?: { merge?: boolean }) {
          pendingWrites.push({
            path: ref.path,
            data: JSON.parse(JSON.stringify(data)),
            merge: options?.merge
          });
        },
        update(ref: any, data: any) {
          pendingWrites.push({
            path: ref.path,
            data: JSON.parse(JSON.stringify(data)),
            merge: true
          });
        }
      };

      const res = await fn(tx);
      for (const w of pendingWrites) {
        if (w.merge && store.has(w.path)) {
          store.set(w.path, { ...store.get(w.path), ...w.data });
        } else {
          store.set(w.path, w.data);
        }
      }
      return res;
    }
  };

  return { adminDb, store };
}

const ownerActor: AuthenticatedUser = {
  uid: "user-owner-1",
  role: "OWNER",
  business_id: "biz-1",
  branch_id: "branch-main",
  isSuperAdmin: false
};

function makeBaseBody(overrides: Record<string, any> = {}) {
  return {
    id: "recon_biz-1_1010_BANK_HTG_2026-03-01_2026-03-31",
    businessId: "biz-1",
    branchId: "branch-main",
    bankAccountCode: "1010_BANK_HTG",
    currency: "HTG",
    statementStartDate: "2026-03-01",
    statementEndDate: "2026-03-31",
    statementOpeningBalanceCents: 0,
    statementClosingBalanceCents: 100000,
    ledgerOpeningBalanceCents: 0,
    ledgerClosingBalanceCents: 100000,
    discrepancyDeltaCents: 0,
    isBalanced: true,
    statementLines: [
      {
        id: "line_1",
        date: "2026-03-05",
        description: "Depot Ventes",
        amountCents: 150000,
        matchedTransactionId: "tx-htg-1",
        reconciliationStatus: "MANUAL_MATCH"
      },
      {
        id: "line_2",
        date: "2026-03-10",
        description: "Paiement Fournisseur",
        amountCents: -50000,
        matchedSettlementId: "set-htg-1",
        reconciliationStatus: "MANUAL_MATCH"
      }
    ],
    breakdown: {
      depositsInTransitCents: 0,
      outstandingChecksCents: 0,
      unrecordedBankFeesCents: 0,
      disputedItemsCents: 0,
      unexplainedDifferenceCents: 0
    },
    ...overrides
  };
}

const defaultSeed = {
  "ledger_transactions/tx-htg-1": {
    id: "tx-htg-1",
    business_id: "biz-1",
    currency: "HTG",
    amount: 1500,
    description: "Vente comptant"
  },
  "cash_settlements/set-htg-1": {
    id: "set-htg-1",
    business_id: "biz-1",
    currency: "HTG",
    amount_cents: 50000,
    reference: "CHQ-892"
  },
  "cash_settlements/set-usd-1": {
    id: "set-usd-1",
    business_id: "biz-1",
    currency: "USD",
    amount_cents: 10000,
    reference: "USD-WIRE-1"
  },
  "cash_settlements/set-other-biz": {
    id: "set-other-biz",
    business_id: "biz-2",
    currency: "HTG",
    amount_cents: 50000,
    reference: "OTHER-1"
  }
};

describe("BankReconciliationPersistence", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "test-secret-key-for-hmac-v2-at-least-32-chars";
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("persists draft reconciliation linked to both ledger_transactions and cash_settlements with lock and audit trail", async () => {
    const { adminDb, store } = createMockAdminDb(defaultSeed);
    const { reconciliation, replayed } = await BankReconciliationAdminService.saveReconciliation({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "idem-save-1",
      body: makeBaseBody()
    });

    expect(replayed).toBe(false);
    expect(reconciliation.status).toBe("IN_PROGRESS");
    expect(reconciliation.reconciledCount).toBe(2);
    expect(reconciliation.unreconciledCount).toBe(0);
    expect(reconciliation.matchedTransactionIds).toEqual(["tx-htg-1"]);
    expect(reconciliation.matchedSettlementIds).toEqual(["set-htg-1"]);

    const savedDoc = store.get(`bank_reconciliations/${reconciliation.id}`);
    expect(savedDoc).toBeDefined();
    expect(savedDoc?.status).toBe("IN_PROGRESS");
    expect(
      store.get("bank_reconciliation_locks/biz-1__1010_BANK_HTG__2026-03-01__2026-03-31")
    ).toBeDefined();
  });

  it("prevents duplicate reconciliations for the same account and period", async () => {
    const { adminDb } = createMockAdminDb(defaultSeed);
    await BankReconciliationAdminService.saveReconciliation({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "idem-save-1",
      body: makeBaseBody({ id: "recon_first" })
    });

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "idem-save-2",
        body: makeBaseBody({ id: "recon_duplicate" })
      })
    ).rejects.toMatchObject({ code: "DUPLICATE_RECONCILIATION" });
  });

  it("rejects currency mismatch, missing settlement, cross-tenant reference, and duplicate line matches", async () => {
    const { adminDb } = createMockAdminDb(defaultSeed);

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "idem-curr",
        body: makeBaseBody({
          statementLines: [
            {
              id: "line_usd",
              date: "2026-03-10",
              description: "Wrong currency",
              amountCents: -10000,
              matchedSettlementId: "set-usd-1",
              reconciliationStatus: "MANUAL_MATCH"
            }
          ]
        })
      })
    ).rejects.toMatchObject({ code: "CURRENCY_MISMATCH" });

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "idem-missing",
        body: makeBaseBody({
          statementLines: [
            {
              id: "line_missing",
              date: "2026-03-10",
              description: "Ghost settlement",
              amountCents: -10000,
              matchedSettlementId: "non-existent",
              reconciliationStatus: "MANUAL_MATCH"
            }
          ]
        })
      })
    ).rejects.toMatchObject({ code: "REFERENCED_SETTLEMENT_NOT_FOUND" });

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "idem-tenant",
        body: makeBaseBody({
          statementLines: [
            {
              id: "line_tenant",
              date: "2026-03-10",
              description: "Cross tenant",
              amountCents: -50000,
              matchedSettlementId: "set-other-biz",
              reconciliationStatus: "MANUAL_MATCH"
            }
          ]
        })
      })
    ).rejects.toMatchObject({ code: "TENANT_ISOLATION_VIOLATION" });

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "idem-dup-match",
        body: makeBaseBody({
          statementLines: [
            {
              id: "line_a",
              date: "2026-03-10",
              description: "Match 1",
              amountCents: -50000,
              matchedSettlementId: "set-htg-1",
              reconciliationStatus: "MANUAL_MATCH"
            },
            {
              id: "line_b",
              date: "2026-03-11",
              description: "Match 2 same settlement",
              amountCents: -50000,
              matchedSettlementId: "set-htg-1",
              reconciliationStatus: "MANUAL_MATCH"
            }
          ]
        })
      })
    ).rejects.toMatchObject({ code: "DUPLICATE_MATCH_REFERENCE" });
  });

  it("enforces RBAC: AUDITOR and tellers cannot save, MANAGER is branch-scoped", async () => {
    const { adminDb } = createMockAdminDb(defaultSeed);

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: { uid: "aud-1", role: "AUDITOR", business_id: "biz-1", isSuperAdmin: false },
        idempotencyKey: "idem-aud",
        body: makeBaseBody()
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: { uid: "teller-1", role: "JUNIOR_TELLER", business_id: "biz-1", isSuperAdmin: false },
        idempotencyKey: "idem-teller",
        body: makeBaseBody()
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: {
          uid: "mgr-2",
          role: "MANAGER",
          business_id: "biz-1",
          branch_id: "branch-other",
          isSuperAdmin: false
        },
        idempotencyKey: "idem-mgr",
        body: makeBaseBody({ branchId: "branch-main" })
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });
  });

  it("finalizes and locks reconciliation, requiring notes if unbalanced and blocking subsequent edits", async () => {
    const { adminDb } = createMockAdminDb(defaultSeed);

    const unbalancedBody = makeBaseBody({
      isBalanced: false,
      breakdown: {
        depositsInTransitCents: 0,
        outstandingChecksCents: 0,
        unrecordedBankFeesCents: 0,
        disputedItemsCents: 0,
        unexplainedDifferenceCents: 5000
      }
    });

    const { reconciliation: saved } = await BankReconciliationAdminService.saveReconciliation({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "idem-save-unbal",
      body: unbalancedBody
    });

    await expect(
      BankReconciliationAdminService.finalizeReconciliation({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "idem-fin-no-notes",
        reconciliationId: saved.id,
        body: { businessId: "biz-1", lock: true }
      })
    ).rejects.toMatchObject({ code: "UNBALANCED_RECONCILIATION_NOTES_REQUIRED" });

    const { reconciliation: locked } = await BankReconciliationAdminService.finalizeReconciliation({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "idem-fin-with-notes",
      reconciliationId: saved.id,
      body: {
        businessId: "biz-1",
        lock: true,
        notes: "Écart expliqué par frais bancaires de fin de mois."
      }
    });

    expect(locked.status).toBe("LOCKED");
    expect(locked.finalizedBy).toBe("user-owner-1");
    expect(locked.finalizedAt).toBeTruthy();

    await expect(
      BankReconciliationAdminService.saveReconciliation({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "idem-edit-locked",
        body: makeBaseBody({ id: saved.id })
      })
    ).rejects.toMatchObject({ code: "RECONCILIATION_LOCKED" });
  });

  it("BankReconciliationRepository.save and finalize delegate to backend API with Bearer token", async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        reconciliation: makeBaseBody({
          status: url.endsWith("/finalize") ? "LOCKED" : "IN_PROGRESS"
        })
      })
    }));
    vi.stubGlobal("fetch", fetchMock);

    const saved = await BankReconciliationRepository.save(makeBaseBody() as any);
    expect(saved.status).toBe("IN_PROGRESS");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/accounting/bank-reconciliations",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer mock-firebase-id-token"
        })
      })
    );

    const finalized = await BankReconciliationRepository.finalize(
      "recon_biz-1_1010_BANK_HTG_2026-03-01_2026-03-31",
      "biz-1",
      { lock: true, notes: "Clôture mensuelle OK" }
    );
    expect(finalized.status).toBe("LOCKED");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/accounting/bank-reconciliations/recon_biz-1_1010_BANK_HTG_2026-03-01_2026-03-31/finalize",
      expect.objectContaining({ method: "POST" })
    );
  });
});
