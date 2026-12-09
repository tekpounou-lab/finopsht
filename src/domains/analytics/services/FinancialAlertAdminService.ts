import { FinopsException } from "../../../modules/runtime/FinopsException";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinancialTransactionContext } from "../../accounting/security/FinancialTransactionContext";
import {
  AlertHistoryEntry,
  AlertStatus,
  FinancialAnomalyAlert
} from "./FinancialAnomalyAndForecastEngine";

const VALID_ALERT_STATUSES = new Set<AlertStatus>(["OPEN", "REVIEWED", "CONFIRMED", "DISMISSED"]);

export class FinancialAlertAdminService {
  /**
   * Persists the triage decision (REVIEWED / CONFIRMED / DISMISSED / OPEN) for a detected financial anomaly.
   * Enforces tenant & branch isolation, preserves full audit history, and never alters financial records.
   */
  public static async updateAlertStatus(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
  }): Promise<{ replayed: boolean; alert: FinancialAnomalyAlert }> {
    const { adminDb, actor, idempotencyKey, body } = params;
    const alertId = String(body?.alertId || body?.id || "").trim();
    const businessId = String(body?.businessId || body?.business_id || "").trim();
    const branchId = body?.branchId ? String(body.branchId).trim() : undefined;
    const status = String(body?.status || "").trim().toUpperCase() as AlertStatus;
    const note = typeof body?.note === "string" ? body.note.trim() : "";

    if (!alertId) {
      throw new FinopsException("MISSING_ALERT_ID", "alertId is required.");
    }
    if (!businessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }
    if (!VALID_ALERT_STATUSES.has(status)) {
      throw new FinopsException(
        "INVALID_ALERT_STATUS",
        `Unsupported alert status '${status}'.`
      );
    }

    const { replayed, result } = await FinancialTransactionContext.execute({
      adminDb,
      authorization: {
        actor,
        operation: "LEDGER_WRITE",
        targetBusinessId: businessId,
        targetBranchId: branchId
      },
      operationName: "FINANCIAL_ALERT_STATUS_UPDATE",
      idempotencyKey,
      requestPayload: {
        alertId,
        businessId,
        branchId: branchId || null,
        status,
        note
      },
      prepareReads: async (transaction) => {
        const alertRef = adminDb.collection("analytics_anomalies").doc(alertId);
        const alertSnap = await transaction.get(alertRef);
        return { alertRef, alertSnap };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const existing = reads.alertSnap?.exists ? (reads.alertSnap.data() as FinancialAnomalyAlert) : null;
        if (existing) {
          const existingBiz = existing.businessId || (existing as any).business_id;
          if (existingBiz && existingBiz !== auth.businessId) {
            throw new FinopsException(
              "TENANT_ISOLATION_VIOLATION",
              "Alert belongs to another business."
            );
          }
          if (
            auth.role === "MANAGER" &&
            existing.branchId &&
            actor?.branch_id &&
            existing.branchId !== actor.branch_id
          ) {
            throw new FinopsException(
              "FORBIDDEN_BRANCH_ACCESS",
              "Manager cannot triage an alert outside their assigned branch."
            );
          }
        }

        const prevHistory: AlertHistoryEntry[] = Array.isArray(existing?.history)
          ? existing!.history
          : [];
        const newEntry: AlertHistoryEntry = {
          status,
          actorUid: auth.uid,
          actorRole: auth.role,
          ...(note ? { note } : {}),
          timestamp: serverIsoDate
        };

        const snapshotAlert = body?.alertSnapshot || {};
        const persisted: FinancialAnomalyAlert = {
          id: alertId,
          businessId: auth.businessId,
          ...(branchId
            ? { branchId }
            : existing?.branchId
            ? { branchId: existing.branchId }
            : snapshotAlert?.branchId
            ? { branchId: String(snapshotAlert.branchId) }
            : {}),
          category: existing?.category || snapshotAlert?.category || "UNUSUAL_AMOUNT",
          severity: existing?.severity || snapshotAlert?.severity || "MEDIUM",
          status,
          title: existing?.title || String(snapshotAlert?.title || "Anomalie à examiner"),
          explanation:
            existing?.explanation || String(snapshotAlert?.explanation || "Alerte examinée"),
          ruleTriggered:
            existing?.ruleTriggered || String(snapshotAlert?.ruleTriggered || "Règle analytique"),
          date: existing?.date || String(snapshotAlert?.date || serverIsoDate.slice(0, 10)),
          currency: existing?.currency || String(snapshotAlert?.currency || "HTG"),
          amount: Number(existing?.amount ?? snapshotAlert?.amount ?? 0),
          sourceModule: existing?.sourceModule || snapshotAlert?.sourceModule || "LEDGER",
          sourceIds: Array.isArray(existing?.sourceIds)
            ? existing!.sourceIds
            : Array.isArray(snapshotAlert?.sourceIds)
            ? snapshotAlert.sourceIds
            : [],
          reviewedBy: auth.uid,
          reviewedAt: serverIsoDate,
          ...(note ? { reviewNote: note } : {}),
          history: [...prevHistory, newEntry]
        };

        transaction.set(reads.alertRef, persisted, { merge: false });

        return {
          result: { alert: persisted },
          audit: {
            action: "FINANCIAL_ALERT_STATUS_UPDATED",
            referenceId: alertId,
            status: "SUCCESS",
            details: `Financial alert ${alertId} marked as ${status}${note ? ` (${note})` : ""}`,
            metadata: {
              alertStatus: status,
              category: persisted.category,
              severity: persisted.severity,
              branchId: persisted.branchId || null
            }
          }
        };
      }
    });

    return {
      replayed,
      alert: result.alert
    };
  }
}
