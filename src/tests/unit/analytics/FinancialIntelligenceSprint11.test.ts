import { beforeAll, describe, expect, it } from "vitest";
import { FinancialAnomalyAndForecastEngine } from "../../../domains/analytics/services/FinancialAnomalyAndForecastEngine";
import { FinancialAlertAdminService } from "../../../domains/analytics/services/FinancialAlertAdminService";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

function createMockAdminDb(seed: Record<string, Record<string, any>> = {}) {
  const store = new Map<string, Record<string, any>>();
  Object.entries(seed).forEach(([k, v]) => store.set(k, JSON.parse(JSON.stringify(v))));
  const adminDb = {
    collection(colName: string) {
      return {
        doc(docId: string) {
          const path = `${colName}/${docId}`;
          return {
            id: docId,
            path,
            async get() {
              const d = store.get(path);
              return {
                id: docId,
                exists: Boolean(d),
                data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined)
              };
            }
          };
        }
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const writes: Array<{ path: string; data: any }> = [];
      const tx = {
        async get(ref: any) {
          return ref.get();
        },
        set(ref: any, data: any) {
          writes.push({ path: ref.path, data: JSON.parse(JSON.stringify(data)) });
        },
        update(ref: any, data: any) {
          writes.push({ path: ref.path, data: JSON.parse(JSON.stringify(data)) });
        }
      };
      const res = await fn(tx);
      writes.forEach((w) => store.set(w.path, w.data));
      return res;
    }
  };
  return { adminDb, store };
}

const ownerActor: AuthenticatedUser = {
  uid: "owner-1",
  role: "OWNER",
  business_id: "biz-1",
  branch_id: "branch-a",
  isSuperAdmin: false
};

describe("Sprint 11 — Predictive Intelligence & Financial Anomaly Detection", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "test-secret-key-for-hmac-v2-at-least-32-chars";
  });

  it("detects unusual amount, duplicate operations, bank reconciliation gaps, and FX variations without accusing fraud", () => {
    const txs: any[] = [
      { id: "t1", business_id: "biz-1", branch_id: "branch-a", date: "2026-03-01", type: "EXPENSE", amount: 1000, currency: "HTG", description: "Fournitures" },
      { id: "t2", business_id: "biz-1", branch_id: "branch-a", date: "2026-03-02", type: "EXPENSE", amount: 1100, currency: "HTG", description: "Fournitures" },
      { id: "t3", business_id: "biz-1", branch_id: "branch-a", date: "2026-03-03", type: "EXPENSE", amount: 1050, currency: "HTG", description: "Fournitures" },
      { id: "t4", business_id: "biz-1", branch_id: "branch-a", date: "2026-03-04", type: "EXPENSE", amount: 1020, currency: "HTG", description: "Fournitures" },
      { id: "t5", business_id: "biz-1", branch_id: "branch-a", date: "2026-03-05", type: "EXPENSE", amount: 1030, currency: "HTG", description: "Fournitures" },
      { id: "t6", business_id: "biz-1", branch_id: "branch-a", date: "2026-03-06", type: "EXPENSE", amount: 85000, currency: "HTG", description: "Achat exceptionnel" },
      { id: "t7", business_id: "biz-1", branch_id: "branch-a", date: "2026-03-07", type: "INCOME", amount: 5000, currency: "HTG", description: "Vente 1" },
      { id: "t8", business_id: "biz-1", branch_id: "branch-a", date: "2026-03-07", type: "INCOME", amount: 5000, currency: "HTG", description: "Vente 2" }
    ];

    const recons: any[] = [
      {
        id: "recon-1",
        businessId: "biz-1",
        branchId: "branch-a",
        bankAccountCode: "1010_BANK_HTG",
        currency: "HTG",
        statementStartDate: "2026-03-01",
        statementEndDate: "2026-03-31",
        isBalanced: false,
        status: "IN_PROGRESS",
        breakdown: { unexplainedDifferenceCents: 15000, disputedItemsCents: 0 }
      }
    ];

    const fxRates: any[] = [
      { id: "fx1", businessId: "biz-1", fromCurrency: "USD", toCurrency: "HTG", rate: 130, effectiveDate: "2026-03-01", validFrom: "2026-03-01" },
      { id: "fx2", businessId: "biz-1", fromCurrency: "USD", toCurrency: "HTG", rate: 145, effectiveDate: "2026-03-10", validFrom: "2026-03-10" }
    ];

    const alerts = FinancialAnomalyAndForecastEngine.detectAnomalies({
      businessId: "biz-1",
      ledgerTransactions: txs,
      bankReconciliations: recons,
      exchangeRates: fxRates
    });

    const categories = new Set(alerts.map((a) => a.category));
    expect(categories.has("UNUSUAL_AMOUNT")).toBe(true);
    expect(categories.has("POTENTIAL_DUPLICATE")).toBe(true);
    expect(categories.has("BANK_RECONCILIATION_GAP")).toBe(true);
    expect(categories.has("FX_RATE_VARIATION")).toBe(true);

    // Non-accusatory wording
    alerts.forEach((a) => {
      expect(`${a.title} ${a.explanation}`.toLowerCase()).not.toContain("fraude");
    });
  });

  it("refuses to fabricate forecasts when historical periods < 3 months", () => {
    const report = FinancialAnomalyAndForecastEngine.generateFinancialForecast({
      businessId: "biz-1",
      ledgerTransactions: [
        { id: "t1", business_id: "biz-1", date: "2026-03-01", type: "INCOME", amount: 10000, currency: "HTG" } as any,
        { id: "t2", business_id: "biz-1", date: "2026-04-01", type: "INCOME", amount: 12000, currency: "HTG" } as any
      ]
    });

    expect(report.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.reliabilityLevel).toBe("INSUFFICIENT");
    expect(report.series.filter((p) => p.kind === "FORECAST")).toHaveLength(0);
  });

  it("computes 3-month projections and trend direction when >= 3 months of history exist", () => {
    const report = FinancialAnomalyAndForecastEngine.generateFinancialForecast({
      businessId: "biz-1",
      ledgerTransactions: [
        { id: "m1", business_id: "biz-1", date: "2026-01-10", type: "INCOME", amount: 10000, currency: "HTG" } as any,
        { id: "m2", business_id: "biz-1", date: "2026-02-10", type: "INCOME", amount: 15000, currency: "HTG" } as any,
        { id: "m3", business_id: "biz-1", date: "2026-03-10", type: "INCOME", amount: 22000, currency: "HTG" } as any,
        { id: "e1", business_id: "biz-1", date: "2026-01-15", type: "EXPENSE", amount: 5000, currency: "HTG" } as any,
        { id: "e2", business_id: "biz-1", date: "2026-02-15", type: "EXPENSE", amount: 5000, currency: "HTG" } as any,
        { id: "e3", business_id: "biz-1", date: "2026-03-15", type: "EXPENSE", amount: 5000, currency: "HTG" } as any
      ]
    });

    expect(report.status).toBe("READY");
    expect(report.trendDirection).toBe("IMPROVING");
    expect(report.series.filter((p) => p.kind === "FORECAST")).toHaveLength(3);
  });

  it("persists alert status triage with audit history, RBAC, and branch isolation", async () => {
    const { adminDb, store } = createMockAdminDb({
      "analytics_anomalies/anom_1": {
        id: "anom_1",
        businessId: "biz-1",
        branchId: "branch-a",
        category: "UNUSUAL_AMOUNT",
        severity: "HIGH",
        status: "OPEN",
        title: "Montant inhabituel",
        explanation: "A examiner",
        ruleTriggered: "Z-score",
        date: "2026-03-06",
        currency: "HTG",
        amount: 85000,
        sourceModule: "LEDGER",
        sourceIds: ["t6"],
        history: []
      }
    });

    const { alert } = await FinancialAlertAdminService.updateAlertStatus({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "alert-rev-1",
      body: {
        alertId: "anom_1",
        businessId: "biz-1",
        branchId: "branch-a",
        status: "REVIEWED",
        note: "Facture fournisseur vérifiée"
      }
    });

    expect(alert.status).toBe("REVIEWED");
    expect(alert.history).toHaveLength(1);
    expect(store.get("analytics_anomalies/anom_1")?.status).toBe("REVIEWED");

    // AUDITOR denied write
    await expect(
      FinancialAlertAdminService.updateAlertStatus({
        adminDb,
        actor: { uid: "aud-1", role: "AUDITOR", business_id: "biz-1", isSuperAdmin: false },
        idempotencyKey: "alert-aud",
        body: { alertId: "anom_1", businessId: "biz-1", status: "CONFIRMED" }
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

    // Manager from branch-b cannot triage branch-a alert
    await expect(
      FinancialAlertAdminService.updateAlertStatus({
        adminDb,
        actor: {
          uid: "mgr-b",
          role: "MANAGER",
          business_id: "biz-1",
          branch_id: "branch-b",
          isSuperAdmin: false
        },
        idempotencyKey: "alert-mgr-b",
        body: { alertId: "anom_1", businessId: "biz-1", branchId: "branch-a", status: "DISMISSED" }
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });
  });
});
