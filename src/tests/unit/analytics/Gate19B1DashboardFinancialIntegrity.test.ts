import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  resolveTenantDisplayCurrency,
  resolveDashboardCurrencyState,
  convertHtgToDisplay,
  formatDashboardMoney,
  resolveCanonicalExecutiveFinancialKpis,
  resolveHeadcountBreakdown,
  computeDepartmentExpenseBreakdown,
} from "../../../domains/analytics/utils/dashboardFinancialIntegrity";
import { computeActualExpenditureByCategory } from "../../../domains/analytics/utils/predictiveForecastUtils";
import type { Employee, LedgerTransaction, PayrollRecord } from "../../../types";

describe("Gate 19B-1 — Dashboard Financial Integrity (T19B-01, T19B-02, T19B-03, T19B-07)", () => {
  describe("T19B-01 — Multi-Currency Coherence & FX Integrity (G19A-P0-01, G19A-P1-09)", () => {
    it("initializes display currency from tenant currency without mutating tenant data", () => {
      const htgTenant = { currency: "HTG" };
      const usdTenant = { currency: "USD" };
      const settingsTenant = { settings: { currency: "USD" } };
      const defaultTenant = {};

      expect(resolveTenantDisplayCurrency(htgTenant)).toBe("HTG");
      expect(resolveTenantDisplayCurrency(usdTenant)).toBe("USD");
      expect(resolveTenantDisplayCurrency(settingsTenant)).toBe("USD");
      expect(resolveTenantDisplayCurrency(defaultTenant)).toBe("HTG");
      // Tenant object remains untouched
      expect(htgTenant.currency).toBe("HTG");
    });

    it("converts HTG to USD strictly with a verified official FX rate", () => {
      const state = resolveDashboardCurrencyState("USD", 132.5, false);

      expect(state.requestedCurrency).toBe("USD");
      expect(state.effectiveCurrency).toBe("USD");
      expect(state.canConvertToUsd).toBe(true);
      expect(state.usdToHtgRate).toBe(132.5);
      expect(state.isRateFallback).toBe(false);
      expect(state.rateUnavailableWarning).toBeNull();

      expect(convertHtgToDisplay(132500, state)).toBe(1000);
      expect(formatDashboardMoney(132500, state)).toContain("USD");
    });

    it("NEVER converts silently with hardcoded 135 or mislabels HTG as USD when official rate is unavailable", () => {
      const noRateState = resolveDashboardCurrencyState("USD", null, true);
      expect(noRateState.requestedCurrency).toBe("USD");
      expect(noRateState.effectiveCurrency).toBe("HTG");
      expect(noRateState.canConvertToUsd).toBe(false);
      expect(noRateState.usdToHtgRate).toBeNull();
      expect(noRateState.rateUnavailableWarning).toBeTruthy();

      // Amount stays unconverted in HTG and labeled HTG (never "135000 USD" or "1000 USD")
      expect(convertHtgToDisplay(135000, noRateState)).toBe(135000);
      expect(formatDashboardMoney(135000, noRateState)).toContain("HTG");
      expect(formatDashboardMoney(135000, noRateState)).not.toContain("USD");

      // Even if a fallback flag is true with a non-zero number, refuse silent conversion
      const fallbackRateState = resolveDashboardCurrencyState("USD", 135, true);
      expect(fallbackRateState.effectiveCurrency).toBe("HTG");
      expect(fallbackRateState.canConvertToUsd).toBe(false);
      expect(fallbackRateState.rateUnavailableWarning).toBeTruthy();
    });

    it("confirms hardcoded 135 FX fallbacks are eliminated from target analytics components", () => {
      const root = process.cwd();
      const targets = [
        "src/components/bi/hooks/useBIDataAggregation.ts",
        "src/domains/analytics/components/PredictiveIntelligenceCenter.tsx",
        "src/domains/analytics/components/WorkforceIntelligenceFramework.tsx",
        "src/components/analytics/ReconciliationBridge.tsx",
      ];

      for (const relPath of targets) {
        const content = fs.readFileSync(path.join(root, relPath), "utf8");
        expect(content).not.toMatch(/\/\s*135\b/);
        expect(content).not.toMatch(/useState<number>\(\s*135(\.0)?\s*\)/);
        expect(content).not.toMatch(/:\s*135\s*;/);
      }

      const bridgeSrc = fs.readFileSync(
        path.join(root, "src/components/analytics/ReconciliationBridge.tsx"),
        "utf8"
      );
      expect(bridgeSrc).not.toContain('requestedCurrency === "USD" ? "USD" : "HTG"');

      const predictiveSrc = fs.readFileSync(
        path.join(root, "src/domains/analytics/components/PredictiveIntelligenceCenter.tsx"),
        "utf8"
      );
      expect(predictiveSrc).toContain("currencyState.usdToHtgRate ?? 0");
      expect(predictiveSrc).not.toContain("currencyState.usdToHtgRate ?? undefined");
    });

    it("G19B1R-P1-01: does NOT trigger default 135 rate in computeActualExpenditureByCategory when official FX rate is unavailable", () => {
      const noRateState = resolveDashboardCurrencyState("USD", null, true);
      const usdTxs = [
        {
          id: "tx-usd-ops",
          type: "EXPENSE",
          status: "POSTED",
          amount: 100,
          currency: "USD",
          description: "Carburant operations",
        },
      ];

      // Passing `usdToHtgRate ?? 0` must NOT fall back to default 135
      const resultNoRate = computeActualExpenditureByCategory(
        usdTxs,
        0,
        noRateState.usdToHtgRate ?? 0
      );
      expect(resultNoRate.operations).toBe(0);

      // With a verified official rate (132.5), conversion uses 132.5
      const verifiedState = resolveDashboardCurrencyState("USD", 132.5, false);
      const resultWithRate = computeActualExpenditureByCategory(
        usdTxs,
        0,
        verifiedState.usdToHtgRate ?? 0
      );
      expect(resultWithRate.operations).toBe(13250);
    });
  });

  describe("T19B-02 — Headcount Coherence: Total Active (22) vs Attendance-Eligible (12) (G19A-P1-01)", () => {
    it("distinguishes total active employees (22) from attendance-eligible employees (12) with exact branch/department partition", () => {
      const employees: Employee[] = [
        // 12 attendance-eligible operational employees across 2 branches and 2 departments
        ...Array.from({ length: 7 }, (_, i) => ({
          id: `emp-b1-d1-${i}`,
          name: `Agent Ops ${i}`,
          role: "EMPLOYEE",
          status: "ACTIVE",
          isActive: true,
          branchId: "branch-1",
          departmentId: "dept-ops",
          paymentModel: "MONTHLY",
        }) as any),
        ...Array.from({ length: 5 }, (_, i) => ({
          id: `emp-b2-d2-${i}`,
          name: `Agent Sales ${i}`,
          role: "EMPLOYEE",
          status: "ACTIVE",
          isActive: true,
          branchId: "branch-2",
          departmentId: "dept-sales",
          paymentModel: "MONTHLY",
        }) as any),
        // 10 active operational employees exempt from attendance tracking (e.g., commission-only)
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `emp-b1-comm-${i}`,
          name: `Commission B1 ${i}`,
          role: "EMPLOYEE",
          status: "ACTIVE",
          isActive: true,
          branchId: "branch-1",
          departmentId: "dept-sales",
          paymentModel: "COMMISSION_ONLY",
        }) as any),
        ...Array.from({ length: 4 }, (_, i) => ({
          id: `emp-b2-comm-${i}`,
          name: `Commission B2 ${i}`,
          role: "EMPLOYEE",
          status: "ACTIVE",
          isActive: true,
          branchId: "branch-2",
          departmentId: "dept-ops",
          paymentModel: "COMMISSION_ONLY",
        }) as any),
        // 2 inactive employees + 1 suspended employee (must be excluded)
        {
          id: "emp-inactive-1",
          name: "Inactive",
          role: "EMPLOYEE",
          status: "INACTIVE",
          isActive: false,
          branchId: "branch-1",
          departmentId: "dept-ops",
        } as any,
        {
          id: "emp-suspended-1",
          name: "Suspended",
          role: "EMPLOYEE",
          status: "SUSPENDED",
          isActive: true,
          branchId: "branch-2",
          departmentId: "dept-sales",
        } as any,
      ];

      const breakdown = resolveHeadcountBreakdown(employees);

      expect(breakdown.totalActiveCount).toBe(22);
      expect(breakdown.attendanceEligibleCount).toBe(12);
      expect(breakdown.nonAttendanceActiveCount).toBe(10);

      const branchSum = Object.values(breakdown.byBranch).reduce((a, b) => a + b, 0);
      const deptSum = Object.values(breakdown.byDepartment).reduce((a, b) => a + b, 0);

      expect(branchSum).toBe(breakdown.totalActiveCount);
      expect(deptSum).toBe(breakdown.totalActiveCount);
      expect(breakdown.byBranch["branch-1"]).toBe(13);
      expect(breakdown.byBranch["branch-2"]).toBe(9);
      expect(breakdown.byDepartment["dept-ops"]).toBe(11);
      expect(breakdown.byDepartment["dept-sales"]).toBe(11);
    });

    it("respects branch scoping consistently for both total active and attendance-eligible counts", () => {
      const employees: Employee[] = [
        { id: "e1", name: "A", status: "ACTIVE", isActive: true, branchId: "b1", departmentId: "d1", paymentModel: "MONTHLY" } as any,
        { id: "e2", name: "B", status: "ACTIVE", isActive: true, branchId: "b1", departmentId: "d1", paymentModel: "COMMISSION_ONLY" } as any,
        { id: "e3", name: "C", status: "ACTIVE", isActive: true, branchId: "b2", departmentId: "d1", paymentModel: "MONTHLY" } as any,
      ];

      const b1 = resolveHeadcountBreakdown(employees, { branchId: "b1" });
      expect(b1.totalActiveCount).toBe(2);
      expect(b1.attendanceEligibleCount).toBe(1);
      expect(b1.byBranch).toEqual({ b1: 2 });
    });
  });

  describe("T19B-03 — Unified Financial KPI Engine per Accounting Basis (G19A-P1-02)", () => {
    it("in CASH mode, strictly binds all 4 KPIs to CashBasisEngine so inflows - outflows === netResult", () => {
      const cashSnapshot: any = {
        cashIn: { total: 500000 },
        cashOut: { total: 320000, payrollPaid: 180000 },
        netCashFlow: 180000,
      };
      // Deliberately divergent legacy biSnapshot to verify it is NOT mixed with CashBasisEngine
      const divergentBiSnapshot: any = {
        revenue: { currentValue: 999999 },
        expenses: { currentValue: 111111 },
        profit: { currentValue: 888888 },
        payrollCost: { currentValue: 777777 },
      };

      const kpis = resolveCanonicalExecutiveFinancialKpis({
        accountingBasis: "CASH",
        cashSnapshot,
        biSnapshot: divergentBiSnapshot,
      });

      expect(kpis.source).toBe("CASH_BASIS_ENGINE");
      expect(kpis.inflowsHtg).toBe(500000);
      expect(kpis.outflowsHtg).toBe(320000);
      expect(kpis.netResultHtg).toBe(180000);
      expect(kpis.inflowsHtg! - kpis.outflowsHtg!).toBe(kpis.netResultHtg);
      expect(kpis.payrollHtg).toBe(180000);
    });

    it("in ACCRUAL mode, strictly binds to AccrualBasisEngine without forcing CASH equation or double-counting payroll", () => {
      const accrualSnapshot: any = {
        revenueRecognized: 650000,
        expensesAccrued: 150000,
        payrollAccrued: { total: 250000 },
        netIncome: 250000,
      };

      const kpis = resolveCanonicalExecutiveFinancialKpis({
        accountingBasis: "ACCRUAL",
        accrualSnapshot,
      });

      expect(kpis.source).toBe("ACCRUAL_BASIS_ENGINE");
      expect(kpis.inflowsHtg).toBe(650000);
      expect(kpis.outflowsHtg).toBe(400000); // 150k non-payroll + 250k payroll (no double counting)
      expect(kpis.netResultHtg).toBe(250000);
      expect(kpis.payrollHtg).toBe(250000);
    });
  });

  describe("T19B-07 — Department Expenses Modal SSOT Alignment (G19A-P1-08)", () => {
    const employees: Employee[] = [
      { id: "emp-1", name: "Jean Pierre", business_id: "biz-1", branchId: "b1", departmentId: "dept-ops", status: "ACTIVE" } as any,
      { id: "emp-2", name: "Marie Joseph", business_id: "biz-1", branchId: "b2", departmentId: "dept-ops", status: "ACTIVE" } as any,
    ];

    const ledgerTransactions: LedgerTransaction[] = [
      // Valid direct expense
      {
        id: "tx-1",
        business_id: "biz-1",
        branchId: "b1",
        departmentId: "dept-ops",
        type: "EXPENSE",
        status: "POSTED",
        amount: 25000,
        currency: "HTG",
        date: "2026-08-10",
        category: "Fournitures",
        description: "Achat fournitures",
      } as any,
      // REVERSED expense -> MUST BE EXCLUDED
      {
        id: "tx-rev",
        business_id: "biz-1",
        branchId: "b1",
        departmentId: "dept-ops",
        type: "EXPENSE",
        status: "REVERSED",
        amount: 90000,
        currency: "HTG",
        date: "2026-08-11",
        category: "Erreur",
        description: "Extournée",
      } as any,
      // CANCELLED expense -> MUST BE EXCLUDED
      {
        id: "tx-can",
        business_id: "biz-1",
        branchId: "b1",
        departmentId: "dept-ops",
        type: "EXPENSE",
        status: "CANCELLED",
        amount: 40000,
        currency: "HTG",
        date: "2026-08-12",
        category: "Annulée",
        description: "Annulée",
      } as any,
      // EXPENSE linked to payrollCycleId -> MUST BE EXCLUDED to prevent double counting
      {
        id: "tx-dup-payroll",
        business_id: "biz-1",
        branchId: "b1",
        departmentId: "dept-ops",
        type: "EXPENSE",
        status: "POSTED",
        amount: 75000,
        currency: "HTG",
        date: "2026-08-15",
        category: "Paie",
        description: "Doublon cycle paie",
        metadata: { payrollCycleId: "cycle-2026-08" },
      } as any,
      // Another branch expense -> excluded when branchId = b1
      {
        id: "tx-b2",
        business_id: "biz-1",
        branchId: "b2",
        departmentId: "dept-ops",
        type: "EXPENSE",
        status: "POSTED",
        amount: 10000,
        currency: "HTG",
        date: "2026-08-14",
        category: "Transport",
        description: "Dépense succursale 2",
      } as any,
    ];

    const payrollRecords: PayrollRecord[] = [
      // Paid payroll record (included in both CASH and ACCRUAL)
      {
        id: "pr-paid",
        business_id: "biz-1",
        branch_id: "b1",
        department_id: "dept-ops",
        employeeId: "emp-1",
        grossSalary: 75000,
        status: "PAID",
        paidAt: "2026-08-15",
        periodEnd: "2026-08-15",
      } as any,
      // Unpaid DRAFT payroll record (excluded in CASH, included in ACCRUAL)
      {
        id: "pr-draft",
        business_id: "biz-1",
        branch_id: "b1",
        department_id: "dept-ops",
        employeeId: "emp-1",
        grossSalary: 30000,
        status: "DRAFT",
        periodEnd: "2026-08-20",
      } as any,
    ];

    it("excludes REVERSED/CANCELLED and duplicate payrollCycleId expenses, respects CASH vs ACCRUAL, and guarantees row sum === total", () => {
      const htgState = resolveDashboardCurrencyState("HTG", 132.5, false);

      const cashBreakdown = computeDepartmentExpenseBreakdown({
        departmentId: "dept-ops",
        employees,
        ledgerTransactions,
        payrollRecords,
        businessId: "biz-1",
        selectedBranchId: "b1",
        startDate: "2026-08-01",
        endDate: "2026-08-31",
        accountingBasis: "CASH",
        currencyState: htgState,
      });

      expect(cashBreakdown.excludedCancelledCount).toBe(2);
      expect(cashBreakdown.excludedDuplicatePayrollCount).toBe(1);
      expect(cashBreakdown.ledgerExpenseTotalHtg).toBe(25000);
      expect(cashBreakdown.payrollTotalHtg).toBe(75000); // Only PAID payroll in CASH
      expect(cashBreakdown.grandTotalHtg).toBe(100000);

      const cashRowSum = cashBreakdown.items.reduce((s, item) => s + item.amountHtg, 0);
      expect(cashRowSum).toBe(cashBreakdown.grandTotalHtg);

      const accrualBreakdown = computeDepartmentExpenseBreakdown({
        departmentId: "dept-ops",
        employees,
        ledgerTransactions,
        payrollRecords,
        businessId: "biz-1",
        selectedBranchId: "b1",
        startDate: "2026-08-01",
        endDate: "2026-08-31",
        accountingBasis: "ACCRUAL",
        currencyState: htgState,
      });

      expect(accrualBreakdown.ledgerExpenseTotalHtg).toBe(25000);
      expect(accrualBreakdown.payrollTotalHtg).toBe(105000); // PAID + DRAFT in ACCRUAL
      expect(accrualBreakdown.grandTotalHtg).toBe(130000);
      expect(accrualBreakdown.items.reduce((s, i) => s + i.amountHtg, 0)).toBe(accrualBreakdown.grandTotalHtg);
    });

    it("converts modal items and totals consistently when display currency is USD with official rate", () => {
      const usdState = resolveDashboardCurrencyState("USD", 125, false);
      const breakdown = computeDepartmentExpenseBreakdown({
        departmentId: "dept-ops",
        employees,
        ledgerTransactions,
        payrollRecords,
        businessId: "biz-1",
        selectedBranchId: "b1",
        startDate: "2026-08-01",
        endDate: "2026-08-31",
        accountingBasis: "CASH",
        currencyState: usdState,
      });

      expect(breakdown.effectiveCurrency).toBe("USD");
      expect(breakdown.ledgerExpenseTotalDisplay).toBe(200); // 25000 / 125
      expect(breakdown.payrollTotalDisplay).toBe(600); // 75000 / 125
      expect(breakdown.grandTotalDisplay).toBe(800); // 100000 / 125
      expect(breakdown.items.reduce((s, i) => s + i.displayAmount, 0)).toBe(800);
    });

    it("removes stale synthetic 'Salaire Mensuel RH / 2' copy from BIDepartmentExpensesModal", () => {
      const modalSrc = fs.readFileSync(
        path.join(process.cwd(), "src/components/bi/components/BIDepartmentExpensesModal.tsx"),
        "utf8"
      );
      expect(modalSrc).not.toContain("Salaire Mensuel RH / 2");
      expect(modalSrc).not.toContain("staticFallbackAllowance");
    });

    it("G19B1R-P2-02: excludes missing/invalid dates when period is active, keeps inclusive bounds, and allows undated tx when no period is set", () => {
      const htgState = resolveDashboardCurrencyState("HTG", 132.5, false);
      const dateEdgeTxs: LedgerTransaction[] = [
        // Missing date
        {
          id: "tx-missing-date",
          business_id: "biz-1",
          branchId: "b1",
          departmentId: "dept-ops",
          type: "EXPENSE",
          status: "POSTED",
          amount: 1000,
          currency: "HTG",
          description: "Sans date",
        } as any,
        // Invalid date string & impossible calendar date
        {
          id: "tx-invalid-str",
          business_id: "biz-1",
          branchId: "b1",
          departmentId: "dept-ops",
          type: "EXPENSE",
          status: "POSTED",
          amount: 2000,
          currency: "HTG",
          date: "not-a-date",
          description: "Date texte invalide",
        } as any,
        {
          id: "tx-invalid-cal",
          business_id: "biz-1",
          branchId: "b1",
          departmentId: "dept-ops",
          type: "EXPENSE",
          status: "POSTED",
          amount: 3000,
          currency: "HTG",
          date: "2026-02-31",
          description: "Date calendrier impossible",
        } as any,
        // Exact startDate (inclusive)
        {
          id: "tx-start",
          business_id: "biz-1",
          branchId: "b1",
          departmentId: "dept-ops",
          type: "EXPENSE",
          status: "POSTED",
          amount: 5000,
          currency: "HTG",
          date: "2026-08-01",
          description: "Borne startDate",
        } as any,
        // Exact endDate (inclusive)
        {
          id: "tx-end",
          business_id: "biz-1",
          branchId: "b1",
          departmentId: "dept-ops",
          type: "EXPENSE",
          status: "POSTED",
          amount: 7000,
          currency: "HTG",
          date: "2026-08-31",
          description: "Borne endDate",
        } as any,
      ];

      // Active period: missing & invalid dates excluded; startDate & endDate included
      const withPeriod = computeDepartmentExpenseBreakdown({
        departmentId: "dept-ops",
        employees,
        ledgerTransactions: dateEdgeTxs,
        payrollRecords: [],
        businessId: "biz-1",
        selectedBranchId: "b1",
        startDate: "2026-08-01",
        endDate: "2026-08-31",
        accountingBasis: "CASH",
        currencyState: htgState,
      });

      const includedIds = withPeriod.items.map((i) => i.id).sort();
      expect(includedIds).toEqual(["tx-end", "tx-start"]);
      expect(withPeriod.grandTotalHtg).toBe(12000);

      // No period active: all transactions (including undated) pass through
      const withoutPeriod = computeDepartmentExpenseBreakdown({
        departmentId: "dept-ops",
        employees,
        ledgerTransactions: dateEdgeTxs,
        payrollRecords: [],
        businessId: "biz-1",
        selectedBranchId: "b1",
        startDate: "",
        endDate: "",
        accountingBasis: "CASH",
        currencyState: htgState,
      });

      expect(withoutPeriod.items.length).toBe(5);
      expect(withoutPeriod.grandTotalHtg).toBe(18000);
    });
  });
});
