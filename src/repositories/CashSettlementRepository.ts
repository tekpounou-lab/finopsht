import { db, auth } from "../lib/firebase";
import { 
  collection, 
  getDocs, 
  query, 
  where 
} from "firebase/firestore";
import { CashSettlement } from "../types/cash-basis";

export class CashSettlementRepository {
  static async getByBusiness(
    businessId: string,
    options?: { branchId?: string; branchIds?: string[] }
  ): Promise<CashSettlement[]> {
    if (!db || !businessId) {
      return [];
    }
    try {
      const cleanBranch = typeof options?.branchId === "string" ? options.branchId.trim() : "";
      const multi = Array.isArray(options?.branchIds)
        ? Array.from(new Set(options!.branchIds.map((b) => String(b || "").trim()).filter(Boolean))).slice(0, 30)
        : [];
      const q = cleanBranch
        ? query(collection(db, "cash_settlements"), where("business_id", "==", businessId), where("branch_id", "==", cleanBranch))
        : multi.length === 1
        ? query(collection(db, "cash_settlements"), where("business_id", "==", businessId), where("branch_id", "==", multi[0]))
        : multi.length > 1
        ? query(collection(db, "cash_settlements"), where("business_id", "==", businessId), where("branch_id", "in", multi))
        : query(collection(db, "cash_settlements"), where("business_id", "==", businessId));
      const snap = await getDocs(q);
      if (snap.empty) {
        return [];
      }
      return snap.docs.map(d => ({ id: d.id, ...d.data() } as CashSettlement));
    } catch (err) {
      console.error("Firestore cash_settlements read error:", err);
      return [];
    }
  }

  /**
   * P0-2.7: Persists official CashSettlement via authenticated backend API (no Client SDK write).
   */
  static async save(settlement: CashSettlement): Promise<void> {
    if (!settlement?.id) {
      throw new Error("settlement.id is required.");
    }
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentication required to save cash settlement.");
    }
    const token = await currentUser.getIdToken();
    const idempotencyKey = `settlement_${settlement.id}_${settlement.reference || "v1"}`;
    const response = await fetch("/api/cash/settlements", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
        "X-Idempotency-Key": idempotencyKey
      },
      body: JSON.stringify(settlement)
    });

    if (!response.ok) {
      const errBody = await response.json().catch(() => ({}));
      throw new Error(errBody?.message || `Cash settlement save failed (${response.status})`);
    }
  }
}
