import { collection, getDocs, limit, query, where } from "firebase/firestore";
import { auth, db, handleFirestoreError, OperationType } from "../../lib/firebase";
import {
  AlertStatus,
  FinancialAnomalyAlert
} from "../../domains/analytics/services/FinancialAnomalyAndForecastEngine";

export const FinancialAlertRepository = {
  async listByBusiness(businessId: string, limitCount: number = 150): Promise<FinancialAnomalyAlert[]> {
    if (!db || !businessId) return [];
    const path = "analytics_anomalies";
    try {
      const q = query(
        collection(db, path),
        where("businessId", "==", businessId),
        limit(limitCount)
      );
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...d.data() } as FinancialAnomalyAlert));
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
      return [];
    }
  },

  async updateStatus(params: {
    alert: FinancialAnomalyAlert;
    status: AlertStatus;
    note?: string;
  }): Promise<FinancialAnomalyAlert> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error("Authentification requise pour traiter une alerte financière.");
    }
    const token = await currentUser.getIdToken();
    const response = await fetch("/api/analytics/alerts/status", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Idempotency-Key": `alert_status_${params.alert.id}_${params.status}_${Date.now()}`
      },
      body: JSON.stringify({
        alertId: params.alert.id,
        businessId: params.alert.businessId,
        ...(params.alert.branchId ? { branchId: params.alert.branchId } : {}),
        status: params.status,
        note: params.note || "",
        alertSnapshot: params.alert
      })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err: any = new Error(data?.message || `Échec mise à jour alerte (${response.status})`);
      err.code = data?.code || "ALERT_STATUS_UPDATE_FAILED";
      throw err;
    }

    return data.alert as FinancialAnomalyAlert;
  }
};
