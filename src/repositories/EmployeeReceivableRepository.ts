import {
  collection,
  query,
  where,
  getDocs,
  doc,
  getDoc,
} from "firebase/firestore";
import { db, auth, handleFirestoreError, OperationType } from "../lib/firebase";
import { safeFetchJson } from "../utils/safeFetch";
import {
  EmployeeReceivable,
  EmployeeReceivableRepayment,
  LedgerTransaction,
} from "../types";
import {
  ApproveProposalParams,
  RecordRepaymentParams,
  resolveReceivableTenantId,
} from "../services/payroll/EmployeeReceivableService";
import { FinopsException } from "../modules/runtime/FinopsException";

const COLLECTION = "employee_receivables";

export const EmployeeReceivableRepository = {
  /**
   * Fetches all employee receivables for a business tenant from Firestore.
   * On the server (or when adminDb is provided), uses Firebase Admin SDK exclusively
   * and propagates errors instead of silently swallowing them into [].
   */
  async listReceivablesByBusiness(
    businessId: string,
    adminDb?: any
  ): Promise<EmployeeReceivable[]> {
    if (!businessId) return [];

    const isServerRuntime = Boolean(adminDb) || typeof window === "undefined";
    if (isServerRuntime) {
      let resolvedAdminDb = adminDb;
      if (!resolvedAdminDb) {
        const adminModulePath = "../lib/firebaseAdmin";
        const { getAdminFirestore } = await import(/* @vite-ignore */ adminModulePath);
        resolvedAdminDb = getAdminFirestore();
      }

      const [camelSnap, snakeSnap] = await Promise.all([
        resolvedAdminDb.collection(COLLECTION).where("businessId", "==", businessId).get(),
        resolvedAdminDb.collection(COLLECTION).where("business_id", "==", businessId).get(),
      ]);

      const byId = new Map<string, EmployeeReceivable>();
      const allDocs = [...(camelSnap?.docs || []), ...(snakeSnap?.docs || [])];
      for (const docSnap of allDocs) {
        const rawData = typeof docSnap.data === "function" ? docSnap.data() : docSnap;
        const docTenant = resolveReceivableTenantId({ ...rawData, id: docSnap.id });
        if (docTenant === businessId) {
          byId.set(docSnap.id, {
            ...rawData,
            id: docSnap.id,
            businessId,
          } as EmployeeReceivable);
        }
      }

      return Array.from(byId.values()).sort(
        (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
      );
    }

    try {
      const q = query(collection(db, COLLECTION), where("businessId", "==", businessId));
      const snapshot = await getDocs(q);
      const items: EmployeeReceivable[] = [];
      snapshot.forEach((docSnap) => {
        items.push({ id: docSnap.id, ...docSnap.data() } as EmployeeReceivable);
      });
      return items.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    } catch (err) {
      console.warn(`[EmployeeReceivableRepository] Error reading receivables for business ${businessId}:`, err);
      return [];
    }
  },

  /**
   * Fetches a single employee receivable by ID.
   */
  async getReceivableById(receivableId: string): Promise<EmployeeReceivable | null> {
    if (!receivableId) return null;
    try {
      const docRef = doc(db, COLLECTION, receivableId);
      const docSnap = await getDoc(docRef);
      if (!docSnap.exists()) return null;
      return { id: docSnap.id, ...docSnap.data() } as EmployeeReceivable;
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `${COLLECTION}/${receivableId}`);
      return null;
    }
  },

  /**
   * P0-A2 / P1-B2 / P1-B3: Approves an overpayment recovery proposal via server Admin SDK route
   * POST /api/payroll/receivables/approve using safeFetchJson (Bearer + CSRF + FTDS + idempotency).
   * Direct Client SDK writes (saveReceivable) have been removed.
   */
  async approveProposal(
    receivableId: string,
    params: ApproveProposalParams & { idempotencyKey?: string },
    _existingProposal?: EmployeeReceivable
  ): Promise<{
    approvedReceivable: EmployeeReceivable;
    ledgerTransactions: LedgerTransaction[];
  }> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new FinopsException(
        "UNAUTHENTICATED",
        "Authentification requise pour approuver une proposition de recouvrement."
      );
    }

    const idempotencyKey =
      params.idempotencyKey && params.idempotencyKey.trim().length >= 8
        ? params.idempotencyKey.trim()
        : `rec_approve_${receivableId}_${currentUser.uid}`;

    try {
      const data = await safeFetchJson<{
        approvedReceivable: EmployeeReceivable;
        ledgerTransactions?: LedgerTransaction[];
      }>("/api/payroll/receivables/approve", {
        method: "POST",
        credentials: "include",
        headers: {
          "x-idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          receivableId,
          businessId: params.businessId,
          approvalReason: params.approvalReason,
        }),
      });

      return {
        approvedReceivable: data.approvedReceivable,
        ledgerTransactions: data.ledgerTransactions || [],
      };
    } catch (err: any) {
      if (err instanceof FinopsException) throw err;
      throw new FinopsException(
        err?.code || "RECEIVABLE_APPROVAL_FAILED",
        err?.message || "Échec d'approbation de la créance."
      );
    }
  },

  /**
   * LOT R2-C1: Generates a unique per-user-operation idempotency key that callers MUST store
   * for the duration of a single submission attempt (reused on retries of the same attempt,
   * regenerated for a distinct subsequent partial repayment of the same amount).
   */
  createOperationIdempotencyKey(
    operation: "approve" | "repayment",
    receivableId: string
  ): string {
    const rand =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
        : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    return `rec_${operation}_${receivableId}_${rand}`;
  },

  /**
   * LOT R2-C1 / P0-A2 / P1-B2: Records an employee repayment via server Admin SDK route
   * POST /api/payroll/receivables/repayment using safeFetchJson (Bearer + CSRF + FTDS + idempotency).
   * Requires an explicit per-operation `idempotencyKey` (no deterministic amount-based fallback
   * that would block a legitimate second partial repayment of the same amount).
   */
  async recordRepayment(
    receivableId: string,
    params: RecordRepaymentParams & { idempotencyKey: string },
    _existingReceivable?: EmployeeReceivable
  ): Promise<{
    updatedReceivable: EmployeeReceivable;
    repayment: EmployeeReceivableRepayment;
  }> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new FinopsException(
        "UNAUTHENTICATED",
        "Authentification requise pour enregistrer un remboursement salarial."
      );
    }

    const idempotencyKey =
      typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim() : "";
    if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw new FinopsException(
        "MISSING_IDEMPOTENCY_KEY",
        "Une clé d'idempotence par opération (8 à 128 caractères) est obligatoire pour enregistrer un remboursement."
      );
    }

    try {
      const data = await safeFetchJson<{
        updatedReceivable: EmployeeReceivable;
        repayment: EmployeeReceivableRepayment;
      }>("/api/payroll/receivables/repayment", {
        method: "POST",
        credentials: "include",
        headers: {
          "x-idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          receivableId,
          businessId: params.businessId,
          amount: params.amount,
          paymentMethod: params.paymentMethod,
          notes: params.notes,
        }),
      });

      return {
        updatedReceivable: data.updatedReceivable,
        repayment: data.repayment,
      };
    } catch (err: any) {
      if (err instanceof FinopsException) throw err;
      throw new FinopsException(
        err?.code || "RECEIVABLE_REPAYMENT_FAILED",
        err?.message || "Échec d'enregistrement du remboursement."
      );
    }
  },
};
