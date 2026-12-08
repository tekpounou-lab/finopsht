import {
  BackendAuthorizationService,
  FinancialAuthorizationRequest,
  FinancialAuthorizationResult
} from "./BackendAuthorizationService";
import {
  IdempotencyRecord,
  PersistentIdempotencyService
} from "./PersistentIdempotencyService";
import {
  FinancialAuditEventInput,
  FinancialAuditService
} from "./FinancialAuditService";
import { AccountingValidator } from "./AccountingValidator";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { LedgerTransaction } from "../../../types";

export interface AtomicFinancialOperationSpec<TReads, TResult extends Record<string, any>> {
  adminDb: any;
  authorization: FinancialAuthorizationRequest;
  operationName: string;
  idempotencyKey: string;
  requestPayload: unknown;
  nowMs?: number;
  prepareReads: (transaction: any, auth: FinancialAuthorizationResult) => Promise<TReads>;
  validateAndWrite: (ctx: {
    transaction: any;
    auth: FinancialAuthorizationResult;
    reads: TReads;
    serverIsoDate: string;
  }) => {
    result: TResult;
    audit: Omit<
      FinancialAuditEventInput,
      "actorUid" | "actorRole" | "businessId" | "requestFingerprint" | "timestampUtc"
    >;
  };
  afterCommit?: (result: TResult) => Promise<void> | void;
}

/**
 * FINOPS ERP — P0-1 Module D: Financial Transaction Context.
 * Guarantees strict Firestore read-before-write ordering, atomic idempotency completion,
 * HMAC audit persistence inside the transaction, and side-effect isolation after commit.
 */
export class FinancialTransactionContext {
  public static async execute<TReads, TResult extends Record<string, any>>(
    spec: AtomicFinancialOperationSpec<TReads, TResult>
  ): Promise<{ replayed: boolean; result: TResult }> {
    const auth = BackendAuthorizationService.authorize(spec.authorization);
    const nowMs = spec.nowMs ?? Date.now();
    const serverIsoDate = new Date(nowMs).toISOString();

    let replayed = false;
    let finalResult: TResult | null = null;

    await spec.adminDb.runTransaction(async (transaction: any) => {
      // Phase 1: ALL READS BEFORE ANY WRITES
      const idem = await PersistentIdempotencyService.evaluateInTransaction({
        adminDb: spec.adminDb,
        transaction,
        businessId: auth.businessId,
        operation: spec.operationName,
        actorUid: auth.uid,
        idempotencyKey: spec.idempotencyKey,
        payload: spec.requestPayload,
        nowMs
      });

      if (idem.outcome.action === "REPLAY_COMPLETED") {
        replayed = true;
        finalResult = (idem.outcome.cachedResult || {}) as TResult;
        return;
      }

      const reads = await spec.prepareReads(transaction, auth);

      // Phase 2: PURE VALIDATION & ATOMIC WRITES
      const { result, audit } = spec.validateAndWrite({
        transaction,
        auth,
        reads,
        serverIsoDate
      });

      const auditEntry = await FinancialAuditService.buildSignedRecord({
        ...audit,
        businessId: auth.businessId,
        actorUid: auth.uid,
        actorRole: auth.role,
        requestFingerprint: idem.outcome.fingerprint,
        timestampUtc: serverIsoDate
      });

      const auditRef = spec.adminDb.collection("forensic_logs").doc(auditEntry.id);
      transaction.set(auditRef, auditEntry);

      PersistentIdempotencyService.markCompletedInTransaction(
        transaction,
        idem.docRef,
        idem.nextRecord as IdempotencyRecord,
        result,
        nowMs
      );

      replayed = false;
      finalResult = result;
    });

    // Phase 3: POST-COMMIT SIDE EFFECTS ONLY (never executed on replay or transaction rollback)
    if (!replayed && finalResult && spec.afterCommit) {
      await spec.afterCommit(finalResult);
    }

    return {
      replayed,
      result: finalResult as TResult
    };
  }

  /**
   * P0-1.2 Fix (B-P1b): Atomic Ledger Reversal inside a single Firestore transaction.
   * Reads and validates originalTx, creates the balanced mirror reversal entry,
   * updates originalTx.status = "REVERSED" atomically, records HMAC V2 audit, and marks idempotency.
   */
  public static async executeReversal(params: {
    adminDb: any;
    actor: FinancialAuthorizationRequest["actor"];
    actorStatus?: string;
    targetBusinessId: string;
    targetBranchId?: string;
    originalTxId: string;
    reversalTxId: string;
    reason: string;
    idempotencyKey: string;
    requireMakerChecker?: boolean;
    nowMs?: number;
    auditEnv?: Record<string, string | undefined>;
    cryptoProvider?: { subtle?: SubtleCrypto };
  }): Promise<{
    replayed: boolean;
    result: { originalTxId: string; reversalTxId: string; status: "REVERSED" };
  }> {
    if (!params.originalTxId || !params.originalTxId.trim()) {
      throw new FinopsException("MISSING_ORIGINAL_TX_ID", "L'identifiant de l'écriture d'origine est requis.");
    }
    if (!params.reversalTxId || !params.reversalTxId.trim()) {
      throw new FinopsException("MISSING_REVERSAL_TX_ID", "L'identifiant de l'écriture de contrepassation est requis.");
    }

    const nowMs = params.nowMs ?? Date.now();
    const serverIsoDate = new Date(nowMs).toISOString();

    // Pre-authorize basic role/tenant/branch (Maker-Checker checked once originalTx.signerId is read)
    const auth = BackendAuthorizationService.authorize({
      actor: params.actor,
      actorStatus: params.actorStatus,
      operation: "LEDGER_REVERSE",
      targetBusinessId: params.targetBusinessId,
      targetBranchId: params.targetBranchId,
      requireMakerChecker: false
    });

    let replayed = false;
    let finalResult: { originalTxId: string; reversalTxId: string; status: "REVERSED" } | null = null;

    await params.adminDb.runTransaction(async (transaction: any) => {
      // Phase 1: ALL READS BEFORE ANY WRITES
      const idem = await PersistentIdempotencyService.evaluateInTransaction({
        adminDb: params.adminDb,
        transaction,
        businessId: auth.businessId,
        operation: "LEDGER_REVERSE",
        actorUid: auth.uid,
        idempotencyKey: params.idempotencyKey,
        payload: {
          originalTxId: params.originalTxId.trim(),
          reason: params.reason.trim()
        },
        nowMs
      });

      if (idem.outcome.action === "REPLAY_COMPLETED") {
        replayed = true;
        finalResult = (idem.outcome.cachedResult || {}) as {
          originalTxId: string;
          reversalTxId: string;
          status: "REVERSED";
        };
        return;
      }

      const originalRef = params.adminDb
        .collection("ledger_transactions")
        .doc(params.originalTxId.trim());
      const origSnap = await transaction.get(originalRef);
      if (!origSnap || !origSnap.exists) {
        throw new FinopsException(
          "LEDGER_TX_NOT_FOUND",
          `Écriture comptable [${params.originalTxId}] introuvable.`
        );
      }

      const originalTx = (origSnap.data() || {}) as Partial<LedgerTransaction>;

      // Enforce branch scope if originalTx carries a branchId and actor is branch-scoped
      const origBranch = (originalTx.branchId || originalTx.branch_id || "").trim();
      if (origBranch) {
        BackendAuthorizationService.authorize({
          actor: params.actor,
          actorStatus: params.actorStatus,
          operation: "LEDGER_REVERSE",
          targetBusinessId: auth.businessId,
          targetBranchId: origBranch,
          initiatorUid: originalTx.signerId || originalTx.createdBy,
          requireMakerChecker: params.requireMakerChecker === true
        });
      } else if (params.requireMakerChecker === true) {
        BackendAuthorizationService.authorize({
          actor: params.actor,
          actorStatus: params.actorStatus,
          operation: "LEDGER_REVERSE",
          targetBusinessId: auth.businessId,
          initiatorUid: originalTx.signerId || originalTx.createdBy,
          requireMakerChecker: true
        });
      }

      const reversalEntry = AccountingValidator.validateReversalIntent({
        originalTx: { ...originalTx, id: params.originalTxId.trim() },
        businessId: auth.businessId,
        signerId: auth.uid,
        reversalId: params.reversalTxId.trim(),
        reason: params.reason,
        serverIsoDate
      });

      const reversalRef = params.adminDb
        .collection("ledger_transactions")
        .doc(reversalEntry.id);

      const resultSummary = {
        originalTxId: params.originalTxId.trim(),
        reversalTxId: reversalEntry.id,
        status: "REVERSED" as const
      };

      const auditEntry = await FinancialAuditService.buildSignedRecord(
        {
          businessId: auth.businessId,
          actorUid: auth.uid,
          actorRole: auth.role,
          action: "LEDGER_TRANSACTION_REVERSED",
          referenceId: params.originalTxId.trim(),
          status: "SUCCESS",
          details: `Atomic reversal ${reversalEntry.id} of ${params.originalTxId.trim()}`,
          requestFingerprint: idem.outcome.fingerprint,
          timestampUtc: serverIsoDate,
          beforeState: { status: originalTx.status, amount_cents: originalTx.amount_cents },
          afterState: resultSummary
        },
        { env: params.auditEnv, cryptoProvider: params.cryptoProvider }
      );
      const auditRef = params.adminDb.collection("forensic_logs").doc(auditEntry.id);

      // Phase 2: ATOMIC WRITES (reversal entry + original status REVERSED + audit + idempotency)
      transaction.set(reversalRef, reversalEntry);
      transaction.update(originalRef, {
        status: "REVERSED",
        reversedAt: serverIsoDate,
        reversedBy: auth.uid,
        reversalTransactionId: reversalEntry.id,
        updatedAt: serverIsoDate
      });
      transaction.set(auditRef, auditEntry);
      PersistentIdempotencyService.markCompletedInTransaction(
        transaction,
        idem.docRef,
        idem.nextRecord,
        resultSummary,
        nowMs
      );

      replayed = false;
      finalResult = resultSummary;
    });

    return {
      replayed,
      result: finalResult!
    };
  }
}
