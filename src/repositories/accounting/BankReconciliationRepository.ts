import { collection, query, where, getDocs, limit } from "firebase/firestore";
import { auth, db, handleFirestoreError, OperationType } from "../../lib/firebase";
import { BankReconciliation } from "../../types/accounting";

function generateIdempotencyKey(prefix: string, id: string): string {
  return `${prefix}_${id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export const BankReconciliationRepository = {
  /**
   * Saves a draft (IN_PROGRESS) bank reconciliation session via the backend API.
   * Rejects direct client writes; enforces server RBAC, duplicate period lock,
   * and ledger/settlement reference integrity.
   */
  async save(reconciliation: BankReconciliation): Promise<BankReconciliation> {
    if (!reconciliation?.businessId) {
      throw new Error("businessId est requis pour enregistrer le rapprochement bancaire.");
    }
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentification requise pour enregistrer un rapprochement bancaire.");
    }

    const token = await currentUser.getIdToken();
    const response = await fetch("/api/accounting/bank-reconciliations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Idempotency-Key": generateIdempotencyKey("recon_save", reconciliation.id || "new")
      },
      body: JSON.stringify(reconciliation)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err: any = new Error(data?.message || `Échec sauvegarde rapprochement (${response.status})`);
      err.code = data?.code || "BANK_RECONCILIATION_SAVE_FAILED";
      throw err;
    }

    return (data.reconciliation || reconciliation) as BankReconciliation;
  },

  /**
   * Finalizes (COMPLETED / LOCKED) a saved bank reconciliation via the backend API.
   * Once finalized, the reconciliation becomes immutable.
   */
  async finalize(
    reconciliationId: string,
    businessId: string,
    options?: { branchId?: string; notes?: string; lock?: boolean; lockReason?: string }
  ): Promise<BankReconciliation> {
    if (!reconciliationId || !businessId) {
      throw new Error("reconciliationId et businessId sont requis pour finaliser le rapprochement.");
    }
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentification requise pour finaliser un rapprochement bancaire.");
    }

    const token = await currentUser.getIdToken();
    const response = await fetch(
      `/api/accounting/bank-reconciliations/${encodeURIComponent(reconciliationId)}/finalize`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-Idempotency-Key": generateIdempotencyKey("recon_finalize", reconciliationId)
        },
        body: JSON.stringify({
          businessId,
          ...(options?.branchId ? { branchId: options.branchId } : {}),
          ...(options?.notes !== undefined ? { notes: options.notes } : {}),
          ...(options?.lock !== undefined ? { lock: options.lock } : {}),
          ...(options?.lockReason ? { lockReason: options.lockReason } : {})
        })
      }
    );

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err: any = new Error(data?.message || `Échec finalisation rapprochement (${response.status})`);
      err.code = data?.code || "BANK_RECONCILIATION_FINALIZE_FAILED";
      throw err;
    }

    return data.reconciliation as BankReconciliation;
  },

  /**
   * Retrieves bank reconciliations for a business, sorted newest first.
   */
  async listByBusiness(businessId: string, limitCount: number = 50): Promise<BankReconciliation[]> {
    if (!businessId || !db) return [];
    const path = "bank_reconciliations";
    try {
      const q = query(
        collection(db, "bank_reconciliations"),
        where("businessId", "==", businessId),
        limit(limitCount)
      );
      const snap = await getDocs(q);
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() } as BankReconciliation));
      return rows.sort((a, b) => {
        const dateA = a.finalizedAt || a.updatedAt || a.reconciledAt || a.statementEndDate || "";
        const dateB = b.finalizedAt || b.updatedAt || b.reconciledAt || b.statementEndDate || "";
        return dateB.localeCompare(dateA);
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
      return [];
    }
  }
};
