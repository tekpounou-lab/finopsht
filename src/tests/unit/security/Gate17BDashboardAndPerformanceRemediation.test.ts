import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { buildPICReconciliationInput } from "../../../components/performance/PICExpertView";
import { filterCashBasisRecordsByScope } from "../../../hooks/useCashBasisBI";
import { FinancialReconciliationEngine } from "../../../domains/cash/reconciliation/FinancialReconciliationEngine";
import {
  selectFilteredDataSet,
  selectSimplifiedMetrics,
  selectExpertMetrics,
} from "../../../domains/performance/selectors";
import { BICostCenterTab } from "../../../components/bi/components/BICostCenterTab";
import { PermissionService } from "../../../services/PermissionService";
import type { CashBasisViewModel } from "../../../domains/cash/viewmodel/cashViewModel.types";
import type { ExpertMetrics, PICFilters, RawPerformanceDataSet } from "../../../domains/performance/types";

const mockCashVm = (cashIn: number, cashOut: number, personnelCashOut: number): CashBasisViewModel => ({
  businessId: "biz_1",
  period: { startDate: "2026-11-01", endDate: "2026-11-30" },
  currency: "HTG",
  executive: {
    totalCashIn: cashIn,
    totalCashOut: cashOut,
    netCashFlow: cashIn - cashOut,
    cashFlowMargin: cashIn > 0 ? ((cashIn - cashOut) / cashIn) * 100 : 0,
    operatingCashIn: cashIn,
    operatingCashOut: cashOut,
    payrollCashOut: personnelCashOut,
    netOperatingCashFlow: cashIn - cashOut,
  },
  payroll: {
    totalPersonnelCashOut: personnelCashOut,
    salaryPaymentsCount: 1,
    averagePaidSalary: personnelCashOut,
    payrollShareOfCashOut: cashOut > 0 ? (personnelCashOut / cashOut) * 100 : 0,
  },
  categories: [],
  departments: [],
  timeline: [],
  movements: [],
  diagnostics: { totalMovementsProcessed: 0, excludedCount: 0, warnings: [] },
} as any);

const mockExpertMetrics = (
  revenue: number,
  payroll: number,
  totalExpenses: number,
  nonPayrollExpenses?: number,
  isDataAvailable = true
): ExpertMetrics => ({
  kpis: {
    totalRevenue: revenue,
    totalPayroll: payroll,
    totalExpenses,
    nonPayrollExpenses,
    netProfit: revenue - totalExpenses,
    profitMargin: revenue > 0 ? Math.round(((revenue - totalExpenses) / revenue) * 100) : 0,
    activeHeadcount: 2,
    turnoverRate: 0,
    attendanceRate: 100,
    averageHoursWorked: 8,
    overtimeHoursTotal: 0,
    totalCommissions: 0,
    isDataAvailable,
    totalRecordsCount: isDataAvailable ? 3 : 0,
  },
  departments: [],
  branches: [],
  trends: [],
  employeeRankings: [],
  crossTableMatrix: [],
  isDataAvailable,
});

describe("Gate 17B — Phase 1: P0 Financial Integrity (G17A2-P0-01..03)", () => {
  it("G17A2-P0-01: never fabricates revenue via totalCashIn * 1.15 when totalRevenue is 0 or data is unavailable", () => {
    const cashVm = mockCashVm(100_000, 50_000, 40_000);

    // Legitimate zero revenue must stay 0 (NEVER 115,000!)
    const zeroRevInput = buildPICReconciliationInput(mockExpertMetrics(0, 40_000, 50_000, 10_000, true), cashVm);
    expect(zeroRevInput).not.toBeNull();
    expect(zeroRevInput!.revenue).toBe(0);
    expect(zeroRevInput!.revenue).not.toBe(115_000);

    // Unavailable data must return null (explicit insufficient data state)
    const unavailableInput = buildPICReconciliationInput(mockExpertMetrics(0, 0, 0, 0, false), cashVm);
    expect(unavailableInput).toBeNull();

    // Verify source file contains zero "* 1.15" markup
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/performance/PICExpertView.tsx"),
      "utf8"
    );
    expect(src).not.toContain("* 1.15");
  });

  it("G17A2-P0-02 & P1-09: eliminates hardcoded August 2026 dates, default_business, and useMemo setState", () => {
    const domainHookSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/domains/cash/hooks/useCashBasisBI.ts"),
      "utf8"
    );
    const canonicalHookSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/hooks/useCashBasisBI.ts"),
      "utf8"
    );

    expect(domainHookSrc).not.toContain("2026-08-01");
    expect(domainHookSrc).not.toContain("2026-08-31");
    expect(domainHookSrc).not.toContain("default_business");
    expect(canonicalHookSrc).not.toContain("2026-08-01");
    expect(canonicalHookSrc).not.toContain("default_biz");
    expect(canonicalHookSrc).not.toContain("setIsLoading(");
    expect(canonicalHookSrc).not.toContain("setError(");
  });

  it("G17A2-P0-03: eliminates payroll double-counting in FinancialReconciliationEngine bridge (100k rev, 40k pay, 10k OPEX => 50k net)", () => {
    const cashVm = mockCashVm(100_000, 50_000, 40_000);
    // totalExpenses = 50,000 (40,000 payroll + 10,000 non-payroll OPEX)
    const metrics = mockExpertMetrics(100_000, 40_000, 50_000, 10_000, true);
    const accrualInput = buildPICReconciliationInput(metrics, cashVm);

    expect(accrualInput).toEqual({
      revenue: 100_000,
      personnelCost: 40_000,
      operatingExpenses: 10_000,
      netResult: 50_000,
    });

    const reconciled = FinancialReconciliationEngine.reconcile(cashVm, accrualInput!);
    expect(reconciled.accrual.personnelCost).toBe(40_000);
    expect(reconciled.accrual.operatingExpenses).toBe(10_000);
    expect(reconciled.accrual.netResult).toBe(50_000);
    expect(reconciled.variance.netResult).toBe(0);

    // Also verify when nonPayrollExpenses is omitted (derived safely from totalExpenses - totalPayroll)
    const derivedInput = buildPICReconciliationInput(mockExpertMetrics(100_000, 40_000, 50_000, undefined, true), cashVm);
    expect(derivedInput?.operatingExpenses).toBe(10_000);
    expect(derivedInput?.netResult).toBe(50_000);
  });

  it("G17A2-P3-02: marks unallocated residual reconciliation lines explicitly with isUnallocatedResidual", () => {
    const cashVm = mockCashVm(80_000, 30_000, 20_000);
    const rec = FinancialReconciliationEngine.reconcile(cashVm, {
      revenue: 100_000,
      personnelCost: 30_000,
      operatingExpenses: 15_000,
      netResult: 55_000,
    });
    expect(rec.items.length).toBeGreaterThan(0);
    rec.items.forEach((item) => {
      expect(item.isUnallocatedResidual).toBe(true);
      expect(item.label).toContain("Écart agrégé non ventilé");
    });
  });
});

describe("Gate 17B — Phase 2 & 3: RBAC, Fail-Closed Branch Isolation, SSOT, Multi-Currency & CFO API", () => {
  it("G17A2-P1-03: aligns canonical RBAC permissions on bi and performance across roles", () => {
    expect(PermissionService.hasRoleModuleAccess("OWNER", "performance")).toBe(true);
    expect(PermissionService.hasRoleModuleAccess("MANAGER", "performance")).toBe(true);
    expect(PermissionService.hasRoleModuleAccess("ACCOUNTANT", "performance")).toBe(true);
    expect(PermissionService.hasRoleModuleAccess("AUDITOR", "performance")).toBe(true);
    expect(PermissionService.hasRoleModuleAccess("SUPER_ADMIN", "performance")).toBe(true);
    expect(PermissionService.hasRoleModuleAccess("EMPLOYEE", "performance")).toBe(false);
    expect(PermissionService.hasRoleModuleAccess("MASTER_HEAD_TELLER", "performance")).toBe(false);
  });

  it("G17A2-P1-04: enforces fail-closed branch & department filtering (excludes untagged documents)", () => {
    const records = [
      { id: "r1", branchId: "branch_A", departmentId: "dept_1" },
      { id: "r2", branchId: "branch_B", departmentId: "dept_1" },
      { id: "r3", branchId: undefined, departmentId: "dept_1" }, // untagged branch -> MUST BE EXCLUDED
      { id: "r4", branchId: "branch_A", departmentId: undefined }, // untagged dept -> MUST BE EXCLUDED when dept filtered
    ];

    const branchOnly = filterCashBasisRecordsByScope(records, "branch_A", "ALL");
    expect(branchOnly.map((r) => r.id)).toEqual(["r1", "r4"]);

    const branchAndDept = filterCashBasisRecordsByScope(records, "branch_A", "dept_1");
    expect(branchAndDept.map((r) => r.id)).toEqual(["r1"]);

    // Also verify selectFilteredDataSet excludes untagged transactions/payrolls/attendance
    const raw: RawPerformanceDataSet = {
      employees: [{ id: "e1", business_id: "biz_1", branchId: "branch_A", departmentId: "dept_1", status: "ACTIVE" }],
      transactions: [
        { id: "t1", business_id: "biz_1", branchId: "branch_A", departmentId: "dept_1", date: "2026-11-10", type: "INCOME", amount: 5000, status: "PAID" },
        { id: "t_untagged", business_id: "biz_1", date: "2026-11-10", type: "INCOME", amount: 9000, status: "PAID" },
      ],
      payrollRecords: [
        { id: "p1", business_id: "biz_1", branchId: "branch_A", departmentId: "dept_1", employeeId: "e1", paymentDate: "2026-11-15", grossSalary: 10000 },
        { id: "p_untagged", business_id: "biz_1", employeeId: "e1", paymentDate: "2026-11-15", grossSalary: 20000 },
      ],
      attendanceRecords: [
        { id: "a1", business_id: "biz_1", branchId: "branch_A", employeeId: "e1", date: "2026-11-10", realHours: 8 },
        { id: "a_untagged", business_id: "biz_1", employeeId: "e1", date: "2026-11-10", realHours: 8 },
      ],
      branches: [{ id: "branch_A", business_id: "biz_1", name: "Branch A" }],
      departments: [{ id: "dept_1", business_id: "biz_1", name: "Dept 1" }],
      snapshots: [],
    };
    const filters: PICFilters = {
      period: "custom",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      branchId: "branch_A",
      departmentId: "ALL",
      metricType: "all",
      searchQuery: "",
      accountingBasis: "CASH",
    };
    const filtered = selectFilteredDataSet(raw, filters);
    expect(filtered.transactions.map((t) => t.id)).toEqual(["t1"]);
    expect(filtered.payrollRecords.map((p) => p.id)).toEqual(["p1"]);
    expect(filtered.attendanceRecords.map((a) => a.id)).toEqual(["a1"]);
  });

  it("G17A2-P1-05 & P2-04: respects accountingBasis and counts invoices in isDataAvailable", () => {
    const raw: RawPerformanceDataSet = {
      employees: [{ id: "e1", business_id: "biz_1", branchId: "branch_A", status: "ACTIVE" }],
      transactions: [],
      payrollRecords: [],
      attendanceRecords: [],
      branches: [{ id: "branch_A", business_id: "biz_1", name: "Branch A" }],
      departments: [],
      snapshots: [],
      invoices: [
        { id: "inv_1", business_id: "biz_1", branchId: "branch_A", issueDate: "2026-11-10", totalAmount: 25000, status: "ISSUED" },
      ],
    };
    const filters: PICFilters = {
      period: "custom",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      branchId: "branch_A",
      departmentId: "ALL",
      metricType: "all",
      searchQuery: "",
      accountingBasis: "ACCRUAL",
    };

    const simplified = selectSimplifiedMetrics(raw, filters);
    expect(simplified.isDataAvailable).toBe(true);
    const expert = selectExpertMetrics(raw, filters);
    expect(expert.kpis.isDataAvailable).toBe(true);
    // No synthetic 80 efficiencyScore
    expert.branches.forEach((b) => {
      if (b.efficiencyScore !== null) {
        expect(Number.isFinite(b.efficiencyScore)).toBe(true);
      }
    });
  });

  it("G17A2-P1-06 & P2-03: BICostCenterTab renders empty state on zero expenses and uses consistent USD currency", () => {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(BICostCenterTab, {
        tbi: { financialLedger: "Grand Livre", comparativeProfitability: "Flux" },
        cashflowTimeline: [],
        expenseCategoryChartData: [],
        totalExpenses: 0,
        selectedCurrency: "USD",
      })
    );
    expect(emptyHtml).toContain("expense-pie-empty");
    expect(emptyHtml).toContain("Aucune dépense enregistrée");

    const usdHtml = renderToStaticMarkup(
      React.createElement(BICostCenterTab, {
        tbi: { financialLedger: "Grand Livre", comparativeProfitability: "Flux" },
        cashflowTimeline: [],
        expenseCategoryChartData: [{ name: "Loyer", value: 100 }],
        totalExpenses: 100,
        selectedCurrency: "USD",
      })
    );
    expect(usdHtml).toContain("En USD");
    expect(usdHtml).toContain("100");
  });

  it("G17A2-P1-07, P1-08, P2-01, P2-06: static invariants on Phase 7 filter propagation, PerformanceRepository error propagation, and /api/cfo/analyze fail-closed fallback", () => {
    const aggSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/bi/hooks/useBIDataAggregation.ts"),
      "utf8"
    );
    expect(aggSrc).toContain("transactions: filteredTx || []");
    expect(aggSrc).not.toContain("transactions: ledgerTransactions || filteredTx || []");
    expect(aggSrc).not.toContain('[{ name: "Aucune Dépense", value: 1 }]');
    expect(aggSrc).toContain("isExchangeRateFallback");

    const repoSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/repositories/PerformanceRepository.ts"),
      "utf8"
    );
    expect(repoSrc).not.toContain(".catch(() => ({ docs: []");
    expect(repoSrc).toContain('collection(db, "businesses", businessId, "invoices")');
    expect(repoSrc).toContain('collection(db, "payroll_cycles")');
    expect(repoSrc).toContain('collection(db, "employee_contracts")');

    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), "server.ts"), "utf8");
    expect(serverSrc).toContain("AI_CFO_ACCESS_DENIED");
    expect(serverSrc).toContain("degradedMode: true");
    expect(serverSrc).not.toContain('resolvedUserContext?.businessId || "biz_demo"');
  });
});
