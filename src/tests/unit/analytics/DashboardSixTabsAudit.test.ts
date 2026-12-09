import { describe, it, expect } from "vitest";
import {
  buildRealHistoricalAndForecastSeries,
  computeActualExpenditureByCategory,
} from "../../../domains/analytics/utils/predictiveForecastUtils";
import { resolveScopedBranchId } from "../../../components/bi/hooks/useBIUIState";
import { canExportDetailedPayroll, canExportExecutiveReports } from "../../../components/bi/hooks/useBIExport";
import { exportToExcel, generatePayrollPdfReport } from "../../../services/EnterpriseReportingEngine";

describe("Dashboard Final Functional Validation — RBAC, Isolation, Forecasts & Expenditure", () => {
  describe("1. RBAC Matrix for Executive & Detailed Payroll Exports", () => {
    const rolesMatrix: Array<{ role: any; execAllowed: boolean; payrollAllowed: boolean }> = [
      { role: "OWNER", execAllowed: true, payrollAllowed: true },
      { role: "MASTER_HEAD_TELLER", execAllowed: false, payrollAllowed: false },
      { role: "HEAD_TELLER", execAllowed: false, payrollAllowed: false },
      { role: "MANAGER", execAllowed: true, payrollAllowed: true },
      { role: "ACCOUNTANT", execAllowed: true, payrollAllowed: true },
      { role: "SENIOR_TELLER", execAllowed: false, payrollAllowed: false },
      { role: "JUNIOR_TELLER", execAllowed: false, payrollAllowed: false },
      { role: "AUDITOR", execAllowed: true, payrollAllowed: false },
    ];

    it.each(rolesMatrix)("enforces official RBAC export matrix for role $role", ({ role, execAllowed, payrollAllowed }) => {
      expect(canExportExecutiveReports(role)).toBe(execAllowed);
      expect(canExportDetailedPayroll(role)).toBe(payrollAllowed);
    });

    it("fails closed when role is undefined", () => {
      expect(canExportExecutiveReports(undefined)).toBe(false);
      expect(canExportDetailedPayroll(undefined)).toBe(false);
    });

    it("blocks direct calls to EnterpriseReportingEngine payroll exports for unauthorized roles", () => {
      expect(() => generatePayrollPdfReport([], "TestBiz", undefined, "AUDITOR")).toThrow(/EXPORT_UNAUTHORIZED/);
      expect(() => generatePayrollPdfReport([], "TestBiz", undefined, "JUNIOR_TELLER")).toThrow(/EXPORT_UNAUTHORIZED/);
      expect(() => exportToExcel("PAYROLL", [], "biz-1", "AUDITOR")).toThrow(/EXPORT_UNAUTHORIZED/);
      expect(() => exportToExcel("TRANSACTIONS", [], "biz-1", "HEAD_TELLER")).toThrow(/EXPORT_UNAUTHORIZED/);
    });
  });

  describe("2. MANAGER Branch Isolation", () => {
    it("locks MANAGER with assigned branch to their own branchId even when ALL or another branch is injected", () => {
      const managerBranch = { id: "branch-port-au-prince", name: "Port-au-Prince" } as any;
      expect(resolveScopedBranchId("ALL", "MANAGER", managerBranch)).toBe("branch-port-au-prince");
      expect(resolveScopedBranchId("branch-cap-haitien", "MANAGER", managerBranch)).toBe("branch-port-au-prince");
    });

    it("allows OWNER and SUPER_ADMIN to query ALL or any branch", () => {
      const branch = { id: "branch-port-au-prince", name: "Port-au-Prince" } as any;
      expect(resolveScopedBranchId("ALL", "OWNER", branch)).toBe("ALL");
      expect(resolveScopedBranchId("branch-cap-haitien", "SUPER_ADMIN" as any, branch)).toBe("branch-cap-haitien");
    });
  });

  describe("3. Predictive Forecasts (buildRealHistoricalAndForecastSeries)", () => {
    const baseSnapshot = (trends: any[], currentRev = 100000, currentExp = 40000) => ({
      revenue: { currentValue: currentRev },
      expenses: { currentValue: currentExp },
      historicalTrends: trends,
    });

    it("returns INSUFFICIENT_HISTORY for 0, 1, and 2 real periods without fabricating history or forecasts", () => {
      for (const count of [0, 1, 2]) {
        const trends = Array.from({ length: count }, (_, i) => ({
          label: `2026-0${i + 1}`,
          gross: 80000 + i * 5000,
          net: 30000 + i * 2000,
        }));
        const res = buildRealHistoricalAndForecastSeries({
          snapshot: baseSnapshot(trends),
          seasonMultiplier: 1.45,
          convertAmount: (v) => v,
          now: new Date(2026, 2, 15),
        });
        expect(res.status).toBe("INSUFFICIENT_HISTORY");
        expect(res.historyCount).toBe(count);
        expect(res.projections).toEqual({ f7: null, f15: null, f30: null });
        expect(res.data.every((p) => p.isForecast === false)).toBe(true);
        expect(res.data).toHaveLength(count + 1); // only real trends + current month
      }
    });

    it("deduplicates duplicate period labels so duplicates cannot artificially reach 3 periods", () => {
      const res = buildRealHistoricalAndForecastSeries({
        snapshot: baseSnapshot([
          { label: "Jan 2026", gross: 80000, net: 30000 },
          { label: "Jan 2026", gross: 85000, net: 32000 },
          { label: "Feb 2026", gross: 90000, net: 35000 },
        ]),
        seasonMultiplier: 1.0,
        convertAmount: (v) => v,
        now: new Date(2026, 2, 15),
      });
      expect(res.status).toBe("INSUFFICIENT_HISTORY");
      expect(res.historyCount).toBe(2);
    });

    it("excludes missing/null/NaN values and foreign currencies without rate instead of treating them as zeros", () => {
      const res = buildRealHistoricalAndForecastSeries({
        snapshot: baseSnapshot([
          { label: "Dec 2025", gross: 80000, net: 30000 },
          { label: "Jan 2026", gross: null, net: 35000 },
          { label: "Feb 2026", gross: 90000, net: Number.NaN },
          { label: "Mar 2026", gross: 1000, net: 400, currency: "EUR" }, // no exchange rate
        ]),
        seasonMultiplier: 1.0,
        convertAmount: (v) => v,
        now: new Date(2026, 3, 15),
      });
      expect(res.status).toBe("INSUFFICIENT_HISTORY");
      expect(res.historyCount).toBe(1);
    });

    it("sorts out-of-order chronological periods and normalizes multi-currency periods before projecting", () => {
      const res = buildRealHistoricalAndForecastSeries({
        snapshot: baseSnapshot(
          [
            { label: "Feb 2026", gross: 121000, net: 60500, currency: "HTG" },
            { label: "Dec 2025", gross: 100000, net: 50000, currency: "HTG" },
            { label: "Jan 2026", gross: 814.8148, net: 407.4074, currency: "USD", exchangeRate: 135 },
          ],
          135000,
          67500
        ),
        seasonMultiplier: 1.0,
        convertAmount: (htg) => htg,
        now: new Date(2026, 2, 15),
      });

      expect(res.status).toBe("READY");
      expect(res.historyCount).toBe(3);
      expect(res.data.slice(0, 3).map((d) => d.month)).toEqual(["Dec 2025", "Jan 2026", "Feb 2026"]);
      expect(res.projections.f7).toBeGreaterThan(135000);
      expect(res.projections.f30).toBeGreaterThan(res.projections.f7!);
    });

    it("handles negative historical values safely without NaN or negative revenue forecasts", () => {
      const res = buildRealHistoricalAndForecastSeries({
        snapshot: baseSnapshot(
          [
            { label: "Dec 2025", gross: -5000, net: 10000 },
            { label: "Jan 2026", gross: 0, net: 10000 },
            { label: "Feb 2026", gross: 20000, net: 10000 },
          ],
          30000,
          10000
        ),
        seasonMultiplier: 1.0,
        convertAmount: (v) => v,
        now: new Date(2026, 2, 15),
      });

      expect(res.status).toBe("READY");
      expect(Number.isFinite(res.projections.f7!)).toBe(true);
      expect(res.projections.f30!).toBeGreaterThanOrEqual(0);
    });
  });

  describe("4. Predictive Expenditure (computeActualExpenditureByCategory)", () => {
    it("excludes REVERSED, VOID, CANCELLED, REJECTED, PENDING, invalid/negative amounts, and currencies without exchange rate", () => {
      const txs = [
        { type: "EXPENSE", status: "POSTED", amount: 10000, currency: "HTG", description: "Salaire agent" },
        { type: "PAYROLL", status: "SETTLED", amount: 5000, currency: "HTG" }, // missing description -> salaries because type === PAYROLL
        { type: "EXPENSE", status: "POSTED", amount: 100, currency: "USD", exchange_rate: 135, description: "Logistique carburant" },
        { type: "EXPENSE", status: "POSTED", amount: 200, currency: "EUR", description: "Fournitures equipement" }, // no rate -> MUST NOT be treated as HTG
        { type: "EXPENSE", status: "REVERSED", amount: 99999, currency: "HTG", description: "Salaire annulé" },
        { type: "EXPENSE", status: "VOID", amount: 5000, currency: "HTG", description: "Equipement annulé" },
        { type: "EXPENSE", status: "CANCELLED", amount: 5000, currency: "HTG", description: "Equipement annulé" },
        { type: "EXPENSE", status: "REJECTED", amount: 8000, currency: "HTG", description: "Equipement rejeté" },
        { type: "EXPENSE", status: "PENDING", amount: 7000, currency: "HTG", description: "Equipement en attente" },
        { type: "EXPENSE", status: "POSTED", amount: -1500, currency: "HTG", description: "Montant négatif" },
        { type: "EXPENSE", status: "POSTED", amount: Number.NaN, currency: "HTG", description: "Montant NaN" },
        { type: "EXPENSE", status: "POSTED", amount: 2500, currency: "HTG" }, // missing category/description -> marketing
      ];

      const totals = computeActualExpenditureByCategory(txs, 0, 135);
      expect(totals.salaries).toBe(15000);
      expect(totals.operations).toBe(13500);
      expect(totals.supplies).toBe(0); // EUR without rate excluded
      expect(totals.marketing).toBe(2500);
    });
  });
});
