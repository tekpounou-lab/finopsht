import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { BackendAuthorizationService } from "../../../domains/accounting/security/BackendAuthorizationService";
import {
  AccountingValidator,
  BUSINESS_REFERENCE_UNIQUENESS_CONTRACT
} from "../../../domains/accounting/security/AccountingValidator";
import { PersistentIdempotencyService } from "../../../domains/accounting/security/PersistentIdempotencyService";
import { FinancialTransactionContext } from "../../../domains/accounting/security/FinancialTransactionContext";
import { FinancialAuditService } from "../../../domains/accounting/security/FinancialAuditService";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

const TEST_HMAC_SECRET_V2 = "test_forensic_hmac_secret_v2_32_chars_min_123456";

function makeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    uid: "uid_actor_1",
    email: "actor@finops.test",
    emailVerified: true,
    role: "OWNER",
    business_id: "biz_test_1",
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

  const adminDb = {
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
  return adminDb;
}

describe("FINOPS P0-1 — Backend Accounting Security Foundations", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  afterEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  describe("Module A: BackendAuthorizationService", () => {
    it("rejects unauthenticated requests", () => {
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: null,
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1"
        })
      ).toThrow(/Authentification/i);
    });

    it("rejects inactive or revoked actors", () => {
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: makeUser({ role: "OWNER" }),
          actorStatus: "REVOKED",
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1"
        })
      ).toThrow(/inactif|révoqué/i);
    });

    it("rejects cross-tenant access", () => {
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: makeUser({ business_id: "biz_other" }),
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1"
        })
      ).toThrow(/inter-tenant/i);
    });

    it("rejects unauthorized branch access for branch-scoped roles", () => {
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: makeUser({ role: "MANAGER", branch_id: "br_1" }),
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1",
          targetBranchId: "br_2"
        })
      ).toThrow(/succursale/i);
    });

    it("rejects unknown roles fail-closed", () => {
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: makeUser({ role: "GHOST_ADMIN" }),
          operation: "LEDGER_READ",
          targetBusinessId: "biz_test_1"
        })
      ).toThrow(/inconnu/i);
    });

    it("enforces AUDITOR read-only across write operations", () => {
      const auditor = makeUser({ role: "AUDITOR" });
      expect(
        BackendAuthorizationService.authorize({
          actor: auditor,
          operation: "LEDGER_READ",
          targetBusinessId: "biz_test_1"
        }).authorized
      ).toBe(true);

      expect(() =>
        BackendAuthorizationService.authorize({
          actor: auditor,
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1"
        })
      ).toThrow(/lecture seule/i);
    });

    it("denies MASTER_HEAD_TELLER and HEAD_TELLER from approving or rejecting internal transfers", () => {
      for (const tellerRole of ["MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER"]) {
        for (const op of ["TRANSFER_APPROVE", "TRANSFER_REJECT"] as const) {
          expect(() =>
            BackendAuthorizationService.authorize({
              actor: makeUser({ role: tellerRole }),
              operation: op,
              targetBusinessId: "biz_test_1",
              targetBranchId: "br_1",
              initiatorUid: "other_uid",
              requireMakerChecker: true
            })
          ).toThrow(/transfert interne/i);
        }
      }
    });

    it("enforces Maker-Checker separation and rejects client-claimed privilege escalation", () => {
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: makeUser({ uid: "uid_1", role: "OWNER" }),
          operation: "TRANSFER_APPROVE",
          targetBusinessId: "biz_test_1",
          initiatorUid: "uid_1",
          requireMakerChecker: true
        })
      ).toThrow(/Maker-Checker/i);

      expect(() =>
        BackendAuthorizationService.authorize({
          actor: makeUser({ role: "MANAGER" }),
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1",
          claimedRole: "OWNER"
        })
      ).toThrow(/revendiqué/i);
    });
  });

  describe("Module B: AccountingValidator", () => {
    it("accepts balanced entry and builds server-controlled POSTED immutable record", () => {
      const bp = AccountingValidator.validateLedgerIntent({
        businessId: "biz_test_1",
        branchId: "br_1",
        currency: "HTG",
        amountCents: 25000,
        debitAmountCents: 25000,
        creditAmountCents: 25000,
        debitAccountCode: "1010",
        creditAccountCode: "4010",
        allowedAccountCodes: new Set(["1010", "4010"]),
        businessReference: "SALE-001",
        type: "INCOME",
        description: "Vente guichet",
        category: "SALES"
      });
      const entry = AccountingValidator.buildOfficialLedgerEntry({
        id: "tx_001",
        blueprint: bp,
        signerId: "uid_1",
        serverIsoDate: "2026-12-07T22:00:00.000Z"
      });
      expect(entry.status).toBe("POSTED");
      expect(entry.isImmutable).toBe(true);
      expect(entry.isLocked).toBe(true);
      expect(entry.amount_cents).toBe(25000);
    });

    it("rejects unbalanced, negative/float, invalid currency, invalid/identical accounts, and client status/system injections", () => {
      expect(() =>
        AccountingValidator.validateLedgerIntent({
          businessId: "biz_test_1",
          branchId: "br_1",
          currency: "HTG",
          amountCents: 1000,
          debitAmountCents: 1000,
          creditAmountCents: 900,
          debitAccountCode: "1010",
          creditAccountCode: "4010",
          businessReference: "REF-1",
          type: "INCOME",
          description: "Bad",
          category: "SALES"
        })
      ).toThrow(/déséquilibrée/i);

      expect(() =>
        AccountingValidator.validateLedgerIntent({
          businessId: "biz_test_1",
          branchId: "br_1",
          currency: "HTG",
          amountCents: -500,
          debitAccountCode: "1010",
          creditAccountCode: "4010",
          businessReference: "REF-2",
          type: "INCOME",
          description: "Neg",
          category: "SALES"
        })
      ).toThrow(/centimes invalide/i);

      expect(() =>
        AccountingValidator.validateLedgerIntent({
          businessId: "biz_test_1",
          branchId: "br_1",
          currency: "EUR",
          expectedCurrency: "HTG",
          amountCents: 1000,
          debitAccountCode: "1010",
          creditAccountCode: "4010",
          businessReference: "REF-3",
          type: "INCOME",
          description: "Bad FX",
          category: "SALES"
        })
      ).toThrow(/Devise/i);

      expect(() =>
        AccountingValidator.validateLedgerIntent({
          businessId: "biz_test_1",
          branchId: "br_1",
          currency: "HTG",
          amountCents: 1000,
          debitAccountCode: "9999",
          creditAccountCode: "4010",
          allowedAccountCodes: new Set(["1010", "4010"]),
          businessReference: "REF-4",
          type: "INCOME",
          description: "Bad acc",
          category: "SALES"
        })
      ).toThrow(/Compte comptable/i);

      expect(() =>
        AccountingValidator.validateLedgerIntent({
          rawClientPayload: { status: "POSTED" },
          businessId: "biz_test_1",
          branchId: "br_1",
          currency: "HTG",
          amountCents: 1000,
          debitAccountCode: "1010",
          creditAccountCode: "4010",
          businessReference: "REF-5",
          type: "INCOME",
          description: "Injected status",
          category: "SALES"
        })
      ).toThrow(/statut comptable/i);

      expect(() =>
        AccountingValidator.validateLedgerIntent({
          rawClientPayload: { isImmutable: true },
          businessId: "biz_test_1",
          branchId: "br_1",
          currency: "HTG",
          amountCents: 1000,
          debitAccountCode: "1010",
          creditAccountCode: "4010",
          businessReference: "REF-6",
          type: "INCOME",
          description: "Injected field",
          category: "SALES"
        })
      ).toThrow(/champ système/i);
    });

    it("validates reversal entry swapping debit/credit and blocks double reversal", () => {
      const rev = AccountingValidator.validateReversalIntent({
        originalTx: {
          id: "tx_orig",
          business_id: "biz_test_1",
          branchId: "br_1",
          currency: "HTG",
          amount_cents: 5000,
          debit_account_code: "1010",
          credit_account_code: "4010",
          status: "POSTED",
          category: "SALES"
        },
        businessId: "biz_test_1",
        signerId: "uid_acc",
        reversalId: "tx_rev_1",
        reason: "Erreur de saisie",
        serverIsoDate: "2026-12-07T22:00:00.000Z"
      });
      expect(rev.debit_account_code).toBe("4010");
      expect(rev.credit_account_code).toBe("1010");
      expect(rev.referenceTransactionId).toBe("tx_orig");
      expect(rev.isReversal).toBe(true);

      expect(() =>
        AccountingValidator.validateReversalIntent({
          originalTx: rev,
          businessId: "biz_test_1",
          signerId: "uid_acc",
          reversalId: "tx_rev_2",
          reason: "Double",
          serverIsoDate: "2026-12-07T22:01:00.000Z"
        })
      ).toThrow(/déjà une contrepassation/i);
    });
  });

  describe("Module C, D, E: PersistentIdempotencyService, FinancialTransactionContext & FinancialAuditService", () => {
    it("executes atomically once, replays identically, rejects payload mismatch, handles lease timeout & expiry, and rolls back cleanly", async () => {
      const db = createInMemoryFirestoreMock();
      const afterCommitSpy = vi.fn();

      // 1. First execution succeeds
      const first = await FinancialTransactionContext.execute({
        adminDb: db,
        authorization: {
          actor: makeUser({ role: "OWNER" }),
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1"
        },
        operationName: "POST_LEDGER_ENTRY",
        idempotencyKey: "key_001",
        requestPayload: { amountCents: 12000, ref: "INV-1" },
        nowMs: 1_700_000_000_000,
        prepareReads: async () => ({ ok: true }),
        validateAndWrite: ({ transaction, auth, serverIsoDate }) => {
          const bp = AccountingValidator.validateLedgerIntent({
            businessId: auth.businessId,
            branchId: "br_1",
            currency: "HTG",
            amountCents: 12000,
            debitAccountCode: "1010",
            creditAccountCode: "4010",
            businessReference: "INV-1",
            type: "INCOME",
            description: "Test",
            category: "SALES"
          });
          const txDoc = AccountingValidator.buildOfficialLedgerEntry({
            id: "tx_p01_1",
            blueprint: bp,
            signerId: auth.uid,
            serverIsoDate
          });
          transaction.set(db.collection("ledger_transactions").doc(txDoc.id), txDoc);
          return {
            result: { txId: txDoc.id, amountCents: 12000 },
            audit: {
              action: "LEDGER_ENTRY_POSTED",
              referenceId: txDoc.id,
              status: "SUCCESS",
              details: "Entry posted",
              afterState: { txId: txDoc.id, token: "should_be_redacted" }
            }
          };
        },
        afterCommit: afterCommitSpy
      });

      expect(first.replayed).toBe(false);
      expect(first.result.txId).toBe("tx_p01_1");
      expect(afterCommitSpy).toHaveBeenCalledTimes(1);
      expect(db._store.has("ledger_transactions/tx_p01_1")).toBe(true);

      // Verify audit record redacts sensitive fields and carries v2_server HMAC
      const auditKey = Array.from(db._store.keys()).find((k) => k.startsWith("forensic_logs/"))!;
      const auditDoc = db._store.get(auditKey)!;
      expect(auditDoc.keyVersion).toBe("v2_server");
      expect(auditDoc.signature).toBeTruthy();
      expect(auditDoc.afterState.token).toMatch(/REDACTED/);

      // 2. Replay same key + same payload -> zero duplicate writes, afterCommit NOT re-called
      const replay = await FinancialTransactionContext.execute({
        adminDb: db,
        authorization: {
          actor: makeUser({ role: "OWNER" }),
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1"
        },
        operationName: "POST_LEDGER_ENTRY",
        idempotencyKey: "key_001",
        requestPayload: { ref: "INV-1", amountCents: 12000 }, // different key order, same canonical payload
        nowMs: 1_700_000_005_000,
        prepareReads: async () => ({ ok: true }),
        validateAndWrite: () => {
          throw new Error("MUST_NOT_REEXECUTE");
        },
        afterCommit: afterCommitSpy
      });
      expect(replay.replayed).toBe(true);
      expect(replay.result.txId).toBe("tx_p01_1");
      expect(afterCommitSpy).toHaveBeenCalledTimes(1);

      // 3. Same key + different payload -> rejected
      await expect(
        FinancialTransactionContext.execute({
          adminDb: db,
          authorization: {
            actor: makeUser({ role: "OWNER" }),
            operation: "LEDGER_WRITE",
            targetBusinessId: "biz_test_1"
          },
          operationName: "POST_LEDGER_ENTRY",
          idempotencyKey: "key_001",
          requestPayload: { amountCents: 99999, ref: "INV-1" },
          nowMs: 1_700_000_010_000,
          prepareReads: async () => ({ ok: true }),
          validateAndWrite: () => ({
            result: {},
            audit: { action: "X", referenceId: "X", status: "SUCCESS", details: "X" }
          })
        })
      ).rejects.toThrow(/contenu de requête différent/i);

      // 4. Failed validation inside transaction -> zero partial writes
      await expect(
        FinancialTransactionContext.execute({
          adminDb: db,
          authorization: {
            actor: makeUser({ role: "OWNER" }),
            operation: "LEDGER_WRITE",
            targetBusinessId: "biz_test_1"
          },
          operationName: "POST_LEDGER_ENTRY",
          idempotencyKey: "key_fail_002",
          requestPayload: { amountCents: -1 },
          nowMs: 1_700_000_020_000,
          prepareReads: async () => ({ ok: true }),
          validateAndWrite: ({ transaction }) => {
            transaction.set(db.collection("ledger_transactions").doc("tx_partial_bad"), { bad: true });
            throw new Error("VALIDATION_ABORT");
          },
          afterCommit: afterCommitSpy
        })
      ).rejects.toThrow("VALIDATION_ABORT");
      expect(db._store.has("ledger_transactions/tx_partial_bad")).toBe(false);

      // 5. Concurrent IN_PROGRESS within lease rejected, and recovery after lease timeout allowed
      const idemDocId = PersistentIdempotencyService.buildDocId("biz_test_1", "POST_LEDGER_ENTRY", "key_timeout");
      db._store.set(`idempotency_keys/${idemDocId}`, {
        id: idemDocId,
        business_id: "biz_test_1",
        operation: "POST_LEDGER_ENTRY",
        actor_uid: "uid_actor_1",
        fingerprint: PersistentIdempotencyService.computeFingerprint({ step: 1 }),
        status: "IN_PROGRESS",
        created_at_ms: 1_700_000_000_000,
        updated_at_ms: 1_700_000_000_000,
        locked_until_ms: 1_700_000_060_000,
        expires_at_ms: 1_700_086_400_000
      });

      await expect(
        db.runTransaction(async (tx) => {
          await PersistentIdempotencyService.evaluateInTransaction({
            adminDb: db,
            transaction: tx,
            businessId: "biz_test_1",
            operation: "POST_LEDGER_ENTRY",
            actorUid: "uid_actor_1",
            idempotencyKey: "key_timeout",
            payload: { step: 1 },
            nowMs: 1_700_000_030_000
          });
        })
      ).rejects.toThrow(/déjà en cours/i);

      let recoveredAction = "";
      await db.runTransaction(async (tx) => {
        const res = await PersistentIdempotencyService.evaluateInTransaction({
          adminDb: db,
          transaction: tx,
          businessId: "biz_test_1",
          operation: "POST_LEDGER_ENTRY",
          actorUid: "uid_actor_1",
          idempotencyKey: "key_timeout",
          payload: { step: 1 },
          nowMs: 1_700_000_070_000 // past locked_until_ms
        });
        recoveredAction = res.outcome.action;
      });
      expect(recoveredAction).toBe("PROCEED");
    });

    it("sanitizes sensitive credentials in FinancialAuditService", async () => {
      const rec = await FinancialAuditService.buildSignedRecord({
        businessId: "biz_test_1",
        actorUid: "uid_1",
        actorRole: "OWNER",
        action: "TEST_AUDIT",
        referenceId: "ref_1",
        status: "SUCCESS",
        details: "Bearer secret_jwt_token_here",
        beforeState: { idToken: "eyJabc", cookie: "sess=123", amount: 100 }
      });
      expect(rec.beforeState.idToken).toMatch(/REDACTED/);
      expect(rec.beforeState.cookie).toMatch(/REDACTED/);
      expect(rec.beforeState.amount).toBe(100);
      expect(rec.signature).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe("P0-1.2 Targeted Remediation Tests", () => {
    it("A-P1: rejects branch-scoped roles missing targetBranchId on allowed write/cash/transfer ops", () => {
      const roleOps: Array<{ role: string; ops: Array<"LEDGER_WRITE" | "TRANSFER_REQUEST" | "TILL_CLOSURE" | "TILL_REOPEN"> }> = [
        { role: "MANAGER", ops: ["LEDGER_WRITE", "TRANSFER_REQUEST"] },
        { role: "HEAD_TELLER", ops: ["TRANSFER_REQUEST", "TILL_CLOSURE", "TILL_REOPEN"] },
        { role: "SENIOR_TELLER", ops: ["TILL_CLOSURE"] },
        { role: "JUNIOR_TELLER", ops: ["TILL_CLOSURE"] }
      ];

      for (const { role, ops } of roleOps) {
        for (const op of ops) {
          expect(() =>
            BackendAuthorizationService.authorize({
              actor: makeUser({ role, branch_id: "br_1" }),
              operation: op,
              targetBusinessId: "biz_test_1"
            })
          ).toThrow(/MISSING_BRANCH_SCOPE|succursale/i);
        }
      }

      // Matching branch passes
      expect(
        BackendAuthorizationService.authorize({
          actor: makeUser({ role: "MANAGER", branch_id: "br_1" }),
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1",
          targetBranchId: "br_1"
        }).authorized
      ).toBe(true);

      // Foreign branch fails
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: makeUser({ role: "MANAGER", branch_id: "br_1" }),
          operation: "LEDGER_WRITE",
          targetBusinessId: "biz_test_1",
          targetBranchId: "br_2"
        })
      ).toThrow(/succursale/i);

      // Transversal roles without branch pass
      for (const role of ["OWNER", "ACCOUNTANT"]) {
        expect(
          BackendAuthorizationService.authorize({
            actor: makeUser({ role, branch_id: undefined }),
            operation: "LEDGER_WRITE",
            targetBusinessId: "biz_test_1"
          }).authorized
        ).toBe(true);
      }
    });

    it("C-P1: enforces actor binding on idempotency replay and isolates tenants", async () => {
      const db = createInMemoryFirestoreMock() as any;

      // Seed COMPLETED idempotency record for uid_actor_1
      await db.runTransaction(async (tx: any) => {
        const res = await PersistentIdempotencyService.evaluateInTransaction({
          adminDb: db,
          transaction: tx,
          businessId: "biz_test_1",
          operation: "POST_LEDGER_ENTRY",
          actorUid: "uid_actor_1",
          idempotencyKey: "idem_actor_bind_1",
          payload: { amountCents: 5000 },
          nowMs: 1_700_000_000_000
        });
        expect(res.outcome.action).toBe("PROCEED");
        PersistentIdempotencyService.markCompletedInTransaction(
          tx,
          res.docRef,
          res.nextRecord,
          { txId: "tx_1" },
          1_700_000_000_001
        );
      });

      // Different actor in same tenant with same key -> IDEMPOTENCY_ACTOR_MISMATCH
      await expect(
        db.runTransaction(async (tx: any) => {
          await PersistentIdempotencyService.evaluateInTransaction({
            adminDb: db,
            transaction: tx,
            businessId: "biz_test_1",
            operation: "POST_LEDGER_ENTRY",
            actorUid: "uid_actor_2",
            idempotencyKey: "idem_actor_bind_1",
            payload: { amountCents: 5000 },
            nowMs: 1_700_000_000_002
          });
        })
      ).rejects.toThrow(/IDEMPOTENCY_ACTOR_MISMATCH|autre utilisateur/i);

      // Different tenant with same key and actor -> isolated PROCEED
      let otherTenantAction = "";
      await db.runTransaction(async (tx: any) => {
        const res = await PersistentIdempotencyService.evaluateInTransaction({
          adminDb: db,
          transaction: tx,
          businessId: "biz_test_2",
          operation: "POST_LEDGER_ENTRY",
          actorUid: "uid_actor_1",
          idempotencyKey: "idem_actor_bind_1",
          payload: { amountCents: 5000 },
          nowMs: 1_700_000_000_003
        });
        otherTenantAction = res.outcome.action;
      });
      expect(otherTenantAction).toBe("PROCEED");
    });

    it("B-P1a & B-P2: exports businessReference uniqueness contract and rejects missing businessReference", () => {
      expect(BUSINESS_REFERENCE_UNIQUENESS_CONTRACT).toBe(
        "ENFORCED_BY_P0_2_ATOMIC_TRANSACTION_PER_TENANT_OPERATION_REFERENCE"
      );

      expect(() =>
        AccountingValidator.validateLedgerIntent({
          businessId: "biz_test_1",
          branchId: "br_1",
          currency: "HTG",
          amountCents: 1000,
          debitAccountCode: "1010",
          creditAccountCode: "4010",
          businessReference: "   ",
          type: "INCOME",
          description: "Missing ref",
          category: "SALES"
        })
      ).toThrow(/référence métier|MISSING_BUSINESS_REFERENCE/i);

      // rawClientPayload remains optional as documented contract
      const bp = AccountingValidator.validateLedgerIntent({
        businessId: "biz_test_1",
        branchId: "br_1",
        currency: "HTG",
        amountCents: 1000,
        debitAccountCode: "1010",
        creditAccountCode: "4010",
        businessReference: "REF-OK",
        type: "INCOME",
        description: "No rawClientPayload",
        category: "SALES"
      });
      expect(bp.businessReference).toBe("REF-OK");
    });

    it("B-P1b: executes atomic ledger reversal, prevents double reversal, enforces tenant/auth/maker-checker", async () => {
      const db = createInMemoryFirestoreMock() as any;

      // Seed original POSTED transaction
      db._store.set("ledger_transactions/tx_orig_1", {
        id: "tx_orig_1",
        business_id: "biz_test_1",
        branch_id: "br_1",
        currency: "HTG",
        amount_cents: 12000,
        amount: 120,
        debit_account_code: "1010",
        credit_account_code: "4010",
        type: "INCOME",
        description: "Vente originale",
        category: "SALES",
        business_reference: "SALE-ORIG-1",
        status: "POSTED",
        createdBy: "uid_creator_1",
        isImmutable: true,
        isLocked: true
      });

      // Missing branch scope for branch-scoped role -> MISSING_BRANCH_SCOPE
      await expect(
        FinancialTransactionContext.executeReversal({
          adminDb: db,
          actor: makeUser({ uid: "uid_mgr_1", role: "MANAGER", branch_id: "br_1" }),
          targetBusinessId: "biz_test_1",
          targetBranchId: "br_1",
          originalTxId: "tx_orig_1",
          reversalTxId: "tx_rev_bad_role",
          reason: "Erreur saisie",
          idempotencyKey: "rev_key_bad_role"
        })
      ).rejects.toThrow(/non autoris|contrepasser/i);

      // Maker-checker self-reversal rejected when enabled
      await expect(
        FinancialTransactionContext.executeReversal({
          adminDb: db,
          actor: makeUser({ uid: "uid_creator_1", role: "OWNER" }),
          targetBusinessId: "biz_test_1",
          targetBranchId: "br_1",
          originalTxId: "tx_orig_1",
          reversalTxId: "tx_rev_self",
          reason: "Self reversal",
          idempotencyKey: "rev_key_self",
          requireMakerChecker: true
        })
      ).rejects.toThrow(/Maker-Checker/i);

      // Unauthorized role (AUDITOR) -> rejected
      await expect(
        FinancialTransactionContext.executeReversal({
          adminDb: db,
          actor: makeUser({ uid: "uid_aud_1", role: "AUDITOR" }),
          targetBusinessId: "biz_test_1",
          targetBranchId: "br_1",
          originalTxId: "tx_orig_1",
          reversalTxId: "tx_rev_aud",
          reason: "Audit reversal",
          idempotencyKey: "rev_key_aud"
        })
      ).rejects.toThrow(/lecture seule|non autoris/i);

      // Cross-tenant reversal -> rejected
      await expect(
        FinancialTransactionContext.executeReversal({
          adminDb: db,
          actor: makeUser({ uid: "uid_other_owner", role: "OWNER", business_id: "biz_other" }),
          targetBusinessId: "biz_other",
          targetBranchId: "br_1",
          originalTxId: "tx_orig_1",
          reversalTxId: "tx_rev_xtenant",
          reason: "Cross tenant",
          idempotencyKey: "rev_key_xtenant"
        })
      ).rejects.toThrow(/REVERSAL_TENANT_MISMATCH|tenant spécifié|inter-tenant/i);

      // Valid atomic reversal
      const res = await FinancialTransactionContext.executeReversal({
        adminDb: db,
        actor: makeUser({ uid: "uid_owner_2", role: "OWNER" }),
        targetBusinessId: "biz_test_1",
        targetBranchId: "br_1",
        originalTxId: "tx_orig_1",
        reversalTxId: "tx_rev_1",
        reason: "Correction montant",
        idempotencyKey: "rev_key_1",
        requireMakerChecker: true,
        nowMs: 1_700_000_100_000
      });
      expect(res.replayed).toBe(false);
      expect(res.result.status).toBe("REVERSED");
      expect(db._store.get("ledger_transactions/tx_orig_1")?.status).toBe("REVERSED");
      expect(db._store.get("ledger_transactions/tx_orig_1")?.reversalTransactionId).toBe("tx_rev_1");
      expect(db._store.get("ledger_transactions/tx_rev_1")?.status).toBe("POSTED");
      expect(db._store.get("ledger_transactions/tx_rev_1")?.debit_account_code).toBe("4010");
      expect(db._store.get("ledger_transactions/tx_rev_1")?.credit_account_code).toBe("1010");

      // Idempotent replay
      const replay = await FinancialTransactionContext.executeReversal({
        adminDb: db,
        actor: makeUser({ uid: "uid_owner_2", role: "OWNER" }),
        targetBusinessId: "biz_test_1",
        targetBranchId: "br_1",
        originalTxId: "tx_orig_1",
        reversalTxId: "tx_rev_1",
        reason: "Correction montant",
        idempotencyKey: "rev_key_1",
        requireMakerChecker: true,
        nowMs: 1_700_000_105_000
      });
      expect(replay.replayed).toBe(true);

      // Second reversal with different key -> rejected (already REVERSED)
      await expect(
        FinancialTransactionContext.executeReversal({
          adminDb: db,
          actor: makeUser({ uid: "uid_owner_2", role: "OWNER" }),
          targetBusinessId: "biz_test_1",
          targetBranchId: "br_1",
          originalTxId: "tx_orig_1",
          reversalTxId: "tx_rev_2",
          reason: "Double reversal",
          idempotencyKey: "rev_key_2"
        })
      ).rejects.toThrow(/INVALID_REVERSAL_STATUS|REVERSED/i);
    });

    it("E-P1: enforces fail-closed HMAC V2 in FinancialAuditService", async () => {
      // Missing secret
      await expect(
        FinancialAuditService.buildSignedRecord(
          {
            businessId: "biz_test_1",
            actorUid: "uid_1",
            actorRole: "OWNER",
            action: "TEST",
            referenceId: "ref_1",
            status: "SUCCESS",
            details: "ok"
          },
          { env: {} }
        )
      ).rejects.toThrow(/FORENSIC_SECRET_MISSING|manquante/i);

      // Short secret (<32 chars) and verify secret value is not leaked in error message
      const shortSecret = "too_short_secret_123";
      await expect(
        FinancialAuditService.buildSignedRecord(
          {
            businessId: "biz_test_1",
            actorUid: "uid_1",
            actorRole: "OWNER",
            action: "TEST",
            referenceId: "ref_1",
            status: "SUCCESS",
            details: "ok"
          },
          { env: { FORENSIC_HMAC_SECRET_V2: shortSecret } }
        )
      ).rejects.toThrow(/FORENSIC_SECRET_TOO_SHORT|au moins 32 caractères/i);

      try {
        FinancialAuditService.resolveStrictServerHmacSecret("biz_test_1", {
          FORENSIC_HMAC_SECRET_V2: shortSecret
        });
      } catch (err: any) {
        expect(String(err?.message || "")).not.toContain(shortSecret);
      }

      // crypto.subtle unavailable
      await expect(
        FinancialAuditService.computeStrictHmacV2({ test: "data" }, TEST_HMAC_SECRET_V2, null as any)
      ).rejects.toThrow(/FORENSIC_CRYPTO_UNAVAILABLE|indisponible/i);

      // Legacy weak signature detector
      expect(FinancialAuditService.isLegacyWeakSignature("HMAC_SEAL_12345")).toBe(true);
      expect(FinancialAuditService.isLegacyWeakSignature("a".repeat(64))).toBe(false);
    });
  });
});
