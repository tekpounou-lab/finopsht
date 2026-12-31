import crypto from "crypto";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import {
  EmployeeReceivableService,
  RECEIVABLE_APPROVE_ROLES,
  RECEIVABLE_REPAYMENT_ROLES,
  resolveReceivableTenantId,
} from "../../../services/payroll/EmployeeReceivableService";

const IDEMPOTENCY_COLLECTION = "idempotency_keys";
const RECEIVABLES_COLLECTION = "employee_receivables";

export interface ReceivableActorContext {
  uid: string;
  email?: string;
  role: string;
  isSuperAdmin?: boolean;
  business_id?: string;
}

export function validateReceivableIdempotencyKey(rawKey: unknown): string {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key || key.length < 8 || key.length > 128) {
    throw new FinopsException(
      "MISSING_IDEMPOTENCY_KEY",
      "Un header x-idempotency-key valide (8 à 128 caractères) est obligatoire pour cette opération financière."
    );
  }
  return key;
}

function buildIdempotencyDocId(
  operation: "RECEIVABLE_APPROVE" | "RECEIVABLE_REPAYMENT",
  businessId: string,
  actorUid: string,
  idempotencyKey: string
): string {
  return crypto
    .createHash("sha256")
    .update(`${operation}|${businessId}|${actorUid}|${idempotencyKey}`)
    .digest("hex");
}

function buildPayloadHash(payload: Record<string, unknown>): string {
  const sortedKeys = Object.keys(payload).sort();
  const canonical: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    canonical[k] = payload[k];
  }
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export class EmployeeReceivableAdminService {
  /**
   * P0-A2: Atomic, idempotent approval of an employee overpayment recovery proposal.
   * Uses a single Firestore transaction locking `idempotency_keys/{hash}` + `employee_receivables/{id}`.
   */
  public static async approveProposalWithAdmin(params: {
    adminDb: any;
    actor: ReceivableActorContext;
    businessId: string;
    receivableId: string;
    idempotencyKey: unknown;
    approverClaimedId?: string;
    approvalReason?: string;
  }): Promise<{
    replayed: boolean;
    approvedReceivable: any;
    journalEntry: any;
    ledgerTransactions: any[];
  }> {
    const idempotencyKey = validateReceivableIdempotencyKey(params.idempotencyKey);
    const receivableId = typeof params.receivableId === "string" ? params.receivableId.trim() : "";
    if (!receivableId) {
      throw new FinopsException("MISSING_RECEIVABLE_ID", "Missing receivableId.");
    }

    const userRole = String(params.actor.role || "").trim().toUpperCase();
    if (!params.actor.isSuperAdmin && !(RECEIVABLE_APPROVE_ROLES as readonly string[]).includes(userRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Role '${params.actor.role}' is not authorized to approve employee receivable proposals.`
      );
    }

    if (params.approverClaimedId && params.approverClaimedId !== params.actor.uid) {
      throw new FinopsException(
        "IDENTITY_SPOOFING_DETECTED",
        "approver.id must match the authenticated user."
      );
    }

    const verifiedApprover = {
      id: params.actor.uid,
      name: params.actor.email || params.actor.uid,
      role: params.actor.isSuperAdmin ? "SUPER_ADMIN" : userRole,
    };

    const approvalReason = typeof params.approvalReason === "string" ? params.approvalReason.trim() : "";
    const idemDocId = buildIdempotencyDocId(
      "RECEIVABLE_APPROVE",
      params.businessId,
      params.actor.uid,
      idempotencyKey
    );
    const payloadHash = buildPayloadHash({
      operation: "RECEIVABLE_APPROVE",
      businessId: params.businessId,
      receivableId,
      approvalReason,
    });

    return params.adminDb.runTransaction(async (transaction: any) => {
      const idemRef = params.adminDb.collection(IDEMPOTENCY_COLLECTION).doc(idemDocId);
      const recRef = params.adminDb.collection(RECEIVABLES_COLLECTION).doc(receivableId);
      const [idemSnap, recSnap] = await Promise.all([
        transaction.get(idemRef),
        transaction.get(recRef),
      ]);

      if (idemSnap?.exists) {
        const existingIdem = idemSnap.data() || {};
        if (existingIdem.payloadHash !== payloadHash) {
          throw new FinopsException(
            "IDEMPOTENCY_KEY_CONFLICT",
            "Cette clé d'idempotence a déjà été utilisée avec un payload différent."
          );
        }
        return {
          replayed: true,
          ...(existingIdem.response || {}),
        };
      }

      if (!recSnap?.exists) {
        throw new FinopsException(
          "RECEIVABLE_NOT_FOUND",
          `Proposition de recouvrement ${receivableId} introuvable.`
        );
      }

      const proposal = { id: recSnap.id, ...(recSnap.data() || {}) } as any;
      const proposalBizId = resolveReceivableTenantId(proposal);
      if (!proposalBizId || proposalBizId !== params.businessId) {
        throw new FinopsException(
          "TENANT_ISOLATION_VIOLATION",
          `La créance (${receivableId}) n'appartient pas à l'entreprise (${params.businessId}).`
        );
      }

      const approved = EmployeeReceivableService.approveProposal(proposal, {
        receivableId,
        businessId: params.businessId,
        approver: verifiedApprover,
        approvalReason: approvalReason || undefined,
      });

      transaction.set(recRef, approved.approvedReceivable, { merge: true });
      if (approved.journalEntry) {
        transaction.set(
          params.adminDb.collection("journal_entries").doc(approved.journalEntry.id),
          approved.journalEntry,
          { merge: true }
        );
      }
      for (const tx of approved.ledgerTransactions) {
        transaction.set(
          params.adminDb.collection("ledger_transactions").doc(tx.id),
          tx,
          { merge: true }
        );
      }

      const responsePayload = {
        approvedReceivable: approved.approvedReceivable,
        journalEntry: approved.journalEntry,
        ledgerTransactions: approved.ledgerTransactions,
      };
      transaction.set(idemRef, {
        key: idempotencyKey,
        operation: "RECEIVABLE_APPROVE",
        business_id: params.businessId,
        businessId: params.businessId,
        actorUid: params.actor.uid,
        receivableId,
        payloadHash,
        status: "COMPLETED",
        response: responsePayload,
        createdAt: new Date().toISOString(),
      });

      return {
        replayed: false,
        ...responsePayload,
      };
    });
  }

  /**
   * P0-A2: Atomic, idempotent recording of an employee receivable repayment.
   * Guarantees zero duplicate repayments and zero duplicate GL postings on retries or concurrent calls.
   */
  public static async recordRepaymentWithAdmin(params: {
    adminDb: any;
    actor: ReceivableActorContext;
    businessId: string;
    receivableId: string;
    amount: number;
    paymentMethod?: string;
    notes?: string;
    recordedByClaimedId?: string;
    idempotencyKey: unknown;
  }): Promise<{
    replayed: boolean;
    updatedReceivable: any;
    repayment: any;
    journalEntry: any;
    ledgerTransaction: any;
  }> {
    const idempotencyKey = validateReceivableIdempotencyKey(params.idempotencyKey);
    const receivableId = typeof params.receivableId === "string" ? params.receivableId.trim() : "";
    if (!receivableId || !Number.isFinite(params.amount) || params.amount <= 0) {
      throw new FinopsException(
        "MISSING_REPAYMENT_PARAMS",
        "Valid receivableId and positive amount are required."
      );
    }

    const userRole = String(params.actor.role || "").trim().toUpperCase();
    if (!params.actor.isSuperAdmin && !(RECEIVABLE_REPAYMENT_ROLES as readonly string[]).includes(userRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Role '${params.actor.role}' is not authorized to record employee receivable repayments.`
      );
    }

    if (params.recordedByClaimedId && params.recordedByClaimedId !== params.actor.uid) {
      throw new FinopsException(
        "IDENTITY_SPOOFING_DETECTED",
        "recordedBy.id must match the authenticated user."
      );
    }

    const verifiedRecorder = {
      id: params.actor.uid,
      name: params.actor.email || params.actor.uid,
      role: params.actor.isSuperAdmin ? "SUPER_ADMIN" : userRole,
    };

    const normalizedMethod = String(params.paymentMethod || "BANK").trim().toUpperCase();
    const amountCents = Math.round(params.amount * 100);
    const normalizedNotes = typeof params.notes === "string" ? params.notes.trim() : "";

    const idemDocId = buildIdempotencyDocId(
      "RECEIVABLE_REPAYMENT",
      params.businessId,
      params.actor.uid,
      idempotencyKey
    );
    const payloadHash = buildPayloadHash({
      operation: "RECEIVABLE_REPAYMENT",
      businessId: params.businessId,
      receivableId,
      amountCents,
      paymentMethod: normalizedMethod,
      notes: normalizedNotes,
    });

    return params.adminDb.runTransaction(async (transaction: any) => {
      const idemRef = params.adminDb.collection(IDEMPOTENCY_COLLECTION).doc(idemDocId);
      const recRef = params.adminDb.collection(RECEIVABLES_COLLECTION).doc(receivableId);
      const [idemSnap, recSnap] = await Promise.all([
        transaction.get(idemRef),
        transaction.get(recRef),
      ]);

      if (idemSnap?.exists) {
        const existingIdem = idemSnap.data() || {};
        if (existingIdem.payloadHash !== payloadHash) {
          throw new FinopsException(
            "IDEMPOTENCY_KEY_CONFLICT",
            "Cette clé d'idempotence a déjà été utilisée avec un montant, une créance ou une méthode différente."
          );
        }
        return {
          replayed: true,
          ...(existingIdem.response || {}),
        };
      }

      if (!recSnap?.exists) {
        throw new FinopsException(
          "RECEIVABLE_NOT_FOUND",
          `Créance employé ${receivableId} introuvable.`
        );
      }

      const existingReceivable = { id: recSnap.id, ...(recSnap.data() || {}) } as any;
      const recBizId = resolveReceivableTenantId(existingReceivable);
      if (!recBizId || recBizId !== params.businessId) {
        throw new FinopsException(
          "TENANT_ISOLATION_VIOLATION",
          `La créance (${receivableId}) n'appartient pas à l'entreprise (${params.businessId}).`
        );
      }

      const operationNonce = crypto
        .createHash("sha256")
        .update(`${params.businessId}:${receivableId}:${idempotencyKey}`)
        .digest("hex")
        .slice(0, 16);

      const reconciled = EmployeeReceivableService.recordRepayment(existingReceivable, {
        receivableId,
        businessId: params.businessId,
        amount: params.amount,
        paymentMethod: normalizedMethod as any,
        recordedBy: verifiedRecorder,
        notes: normalizedNotes || undefined,
        operationNonce,
      } as any);

      transaction.set(recRef, reconciled.updatedReceivable, { merge: true });
      if (reconciled.journalEntry) {
        transaction.set(
          params.adminDb.collection("journal_entries").doc(reconciled.journalEntry.id),
          reconciled.journalEntry,
          { merge: true }
        );
      }
      if (reconciled.ledgerTransaction) {
        transaction.set(
          params.adminDb.collection("ledger_transactions").doc(reconciled.ledgerTransaction.id),
          reconciled.ledgerTransaction,
          { merge: true }
        );
      }

      const responsePayload = {
        updatedReceivable: reconciled.updatedReceivable,
        repayment: reconciled.repayment,
        journalEntry: reconciled.journalEntry,
        ledgerTransaction: reconciled.ledgerTransaction,
      };
      transaction.set(idemRef, {
        key: idempotencyKey,
        operation: "RECEIVABLE_REPAYMENT",
        business_id: params.businessId,
        businessId: params.businessId,
        actorUid: params.actor.uid,
        receivableId,
        amountCents,
        payloadHash,
        status: "COMPLETED",
        response: responsePayload,
        createdAt: new Date().toISOString(),
      });

      return {
        replayed: false,
        ...responsePayload,
      };
    });
  }
}
