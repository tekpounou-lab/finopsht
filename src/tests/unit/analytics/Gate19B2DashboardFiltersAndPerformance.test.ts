import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  PerformanceRepository,
  detectTruncatedCollections,
} from "../../../repositories/PerformanceRepository";
import {
  formatLocalCalendarDate,
  calculateLocalDateRangeForPeriod,
  computePreviousPeriodRange,
  buildPerformanceQueryBounds,
  resolveScopedBranchIdStrict,
  buildScopedFilterStorageKey,
  parseAndValidateAnalyticsUrlParams,
  buildSyncedAnalyticsUrlSearch,
  UNASSIGNED_BRANCH_SENTINEL,
  VALID_BI_TABS,
} from "../../../domains/performance/utils/performanceFilterUtils";
import {
  selectFilteredDataSet,
  selectCashBasisExpertMetrics,
  selectPeriodComparisonMetrics,
} from "../../../domains/performance/selectors";
import {
  loadPersistedExecutiveFilters,
  clearScopedExecutiveFilterStorage,
  resolveFiltersForScopeChange,
} from "../../../domains/analytics/context/ExecutiveFilterContext";
import { Phase6CReconciliationEngine } from "../../../domains/analytics/services/Phase6CReconciliationEngine";
import { resolveDashboardCurrencyState } from "../../../domains/analytics/utils/dashboardFinancialIntegrity";
import type { PICFilters, RawPerformanceDataSet } from "../../../domains/performance/types";

describe("Gate 19B-2 — Dashboard Filters, Bounded Queries & PIC Integrity (T19B2-01 .. T19B2-12)", () => {
  let memStorage: Record<string, string> = {};

  beforeEach(() => {
    memStorage = {};
    (globalThis as any).localStorage = {
      getItem: (k: string) => (k in memStorage ? memStorage[k] : null),
      setItem: (k: string, v: string) => {
        memStorage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete memStorage[k];
      },
      clear: () => {
        memStorage = {};
      },
    };
  });

  it("T19B2-01: PerformanceRepository bounds queries by date range (including N-1 window) and enforces limits", () => {
    const bounds = PerformanceRepository.getQueryBounds(
      { period: "this_month", startDate: "2026-08-01", endDate: "2026-08-31" },
      { includePreviousPeriod: true }
    );

    expect(bounds.isBounded).toBe(true);
    expect(bounds.currentStartDate).toBe("2026-08-01");
    expect(bounds.currentEndDate).toBe("2026-08-31");
    expect(bounds.previousPeriod).toEqual({
      startDate: "2026-07-01",
      endDate: "2026-07-31",
      label: "Mois précédent",
      daysCount: 31,
    });
    expect(bounds.queryStartDate).toBe("2026-07-01");
    expect(bounds.queryEndDate).toBe("2026-08-31");
    expect(bounds.limits.transactions).toBeGreaterThan(0);
    expect(bounds.limits.transactions).toBeLessThanOrEqual(5000);

    // Static verification that PerformanceRepository applies date where() + limit() and usePerformanceData passes filters
    const repoSrc = fs.readFileSync(
      path.join(process.cwd(), "src/repositories/PerformanceRepository.ts"),
      "utf8"
    );
    expect(repoSrc).toContain('where("date", ">=", bounds.queryStartDate)');
    expect(repoSrc).toContain('where("date", "<=", bounds.queryEndDate)');
    expect(repoSrc).toContain("limit(bounds.limits.transactions)");
    expect(repoSrc).toContain("limit(bounds.limits.attendanceLogs)");

    const hookSrc = fs.readFileSync(
      path.join(process.cwd(), "src/hooks/usePerformanceData.ts"),
      "utf8"
    );
    expect(hookSrc).toContain("PerformanceRepository.getPerformanceData(");
    expect(hookSrc).toContain("includePreviousPeriod: true");
  });

  it("T19B2-02: enforces strict businessId and branchId isolation in selectFilteredDataSet", () => {
    const raw: RawPerformanceDataSet = {
      employees: [
        { id: "e1", business_id: "biz-A", branchId: "b1", departmentId: "d1", name: "Alice" },
        { id: "e2", business_id: "biz-B", branchId: "b1", departmentId: "d1", name: "Mallory" },
        { id: "e3", business_id: "biz-A", branchId: "b2", departmentId: "d1", name: "Bob" },
      ],
      transactions: [
        { id: "t1", business_id: "biz-A", branchId: "b1", type: "INCOME", status: "POSTED", amount: 5000, date: "2026-08-10" },
        { id: "t2", business_id: "biz-B", branchId: "b1", type: "INCOME", status: "POSTED", amount: 9000, date: "2026-08-10" },
        { id: "t3", business_id: "biz-A", branchId: "b2", type: "INCOME", status: "POSTED", amount: 4000, date: "2026-08-10" },
        { id: "t4", business_id: "biz-A", type: "INCOME", status: "POSTED", amount: 3000, date: "2026-08-10" }, // untagged branch -> excluded
      ],
      payrollRecords: [
        { id: "p1", business_id: "biz-A", branchId: "b1", employeeId: "e1", grossSalary: 1000, paymentDate: "2026-08-15", status: "PAID" },
        { id: "p2", business_id: "biz-B", branchId: "b1", employeeId: "e2", grossSalary: 2000, paymentDate: "2026-08-15", status: "PAID" },
      ],
      attendanceRecords: [
        { id: "a1", business_id: "biz-A", branchId: "b1", employeeId: "e1", date: "2026-08-10", status: "PRESENT" },
        { id: "a2", business_id: "biz-B", branchId: "b1", employeeId: "e2", date: "2026-08-10", status: "PRESENT" },
      ],
      branches: [{ id: "b1", name: "Branch 1", business_id: "biz-A" }],
      departments: [{ id: "d1", name: "Ops", business_id: "biz-A" }],
      snapshots: [],
    };

    const filters: PICFilters & { businessId: string } = {
      businessId: "biz-A",
      period: "custom",
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      branchId: "b1",
      departmentId: "ALL",
      metricType: "all",
      searchQuery: "",
      accountingBasis: "CASH",
    };

    const filtered = selectFilteredDataSet(raw, filters);
    expect(filtered.employees.map((e) => e.id)).toEqual(["e1"]);
    expect(filtered.transactions.map((t) => t.id)).toEqual(["t1"]);
    expect(filtered.payrollRecords.map((p) => p.id)).toEqual(["p1"]);
    expect(filtered.attendanceRecords.map((a) => a.id)).toEqual(["a1"]);
  });

  it("T19B2-03: computes independent N and N-1 periods for month, quarter, year, and custom ranges", () => {
    // Month vs previous month
    expect(computePreviousPeriodRange("this_month", "2026-08-01", "2026-08-31")).toEqual({
      startDate: "2026-07-01",
      endDate: "2026-07-31",
      label: "Mois précédent",
      daysCount: 31,
    });
    // Full year vs previous year
    expect(computePreviousPeriodRange("year", "2026-01-01", "2026-12-31")).toEqual({
      startDate: "2025-01-01",
      endDate: "2025-12-31",
      label: "Année précédente",
      daysCount: 365,
    });
    // Quarter (90d window) vs contiguous previous 90d window
    const qPrev = computePreviousPeriodRange("quarter", "2026-04-01", "2026-06-30");
    expect(qPrev?.label).toBe("Trimestre précédent");
    expect(qPrev?.endDate).toBe("2026-03-31");
    expect(qPrev?.daysCount).toBe(91);

    // Custom 10-day range
    const cPrev = computePreviousPeriodRange("custom", "2026-08-11", "2026-08-20");
    expect(cPrev).toEqual({
      startDate: "2026-08-01",
      endDate: "2026-08-10",
      label: "Période précédente",
      daysCount: 10,
    });

    // End-to-end independent N vs N-1 financial comparison
    const raw: RawPerformanceDataSet = {
      employees: [{ id: "e1", business_id: "biz-1", branchId: "b1", departmentId: "d1", status: "ACTIVE" }],
      transactions: [
        // N-1 (July): 100,000 HTG cash revenue
        {
          id: "tx-jul",
          business_id: "biz-1",
          branchId: "b1",
          type: "INCOME",
          status: "POSTED",
          amount: 100000,
          currency: "HTG",
          date: "2026-07-15",
          debit_account: "1010",
          credit_account: "4010",
          paymentMethod: "CASH",
        },
        // N (August): 150,000 HTG cash revenue
        {
          id: "tx-aug",
          business_id: "biz-1",
          branchId: "b1",
          type: "INCOME",
          status: "POSTED",
          amount: 150000,
          currency: "HTG",
          date: "2026-08-15",
          debit_account: "1010",
          credit_account: "4010",
          paymentMethod: "CASH",
        },
      ],
      payrollRecords: [],
      attendanceRecords: [],
      branches: [{ id: "b1", name: "Main", business_id: "biz-1" }],
      departments: [{ id: "d1", name: "Ops", business_id: "biz-1" }],
      snapshots: [],
    };

    const comparison = selectPeriodComparisonMetrics(raw, {
      period: "this_month",
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      branchId: "ALL",
      departmentId: "ALL",
      metricType: "all",
      searchQuery: "",
      accountingBasis: "CASH",
    });

    expect(comparison.hasCurrentData).toBe(true);
    expect(comparison.hasPreviousData).toBe(true);
    expect(comparison.revenue.current).toBe(150000);
    expect(comparison.revenue.previous).toBe(100000);
    expect(comparison.revenue.difference).toBe(50000);
    expect(comparison.revenue.percentage).toBe(50);
  });

  it("T19B2-04: MANAGER and SUPERVISOR cannot reset or widen branchId to ALL (fail-closed)", () => {
    expect(resolveScopedBranchIdStrict("ALL", "MANAGER", { id: "branch-north" })).toBe("branch-north");
    expect(resolveScopedBranchIdStrict("branch-south", "MANAGER", { id: "branch-north" })).toBe("branch-north");
    expect(resolveScopedBranchIdStrict("ALL", "SUPERVISOR", { id: "branch-west" })).toBe("branch-west");
    expect(resolveScopedBranchIdStrict("ALL", "MANAGER", null)).toBe(UNASSIGNED_BRANCH_SENTINEL);
    expect(resolveScopedBranchIdStrict("ALL", "SUPERVISOR", null)).toBe(UNASSIGNED_BRANCH_SENTINEL);

    // OWNER retains legitimate ALL scope
    expect(resolveScopedBranchIdStrict("ALL", "OWNER", { id: "branch-north" })).toBe("ALL");
    expect(resolveScopedBranchIdStrict("branch-south", "OWNER", { id: "branch-north" })).toBe("branch-south");

    // Verify usePerformanceData.resetFilters uses resolveScopedBranchIdStrict (never hardcoded "ALL")
    const hookSrc = fs.readFileSync(
      path.join(process.cwd(), "src/hooks/usePerformanceData.ts"),
      "utf8"
    );
    expect(hookSrc).toContain('resolveScopedBranchIdStrict("ALL", currentRole, effectiveCurrentBranch)');
  });

  it("T19B2-05: invoices without branchId are excluded from branch-scoped cash-basis metrics (fail-closed)", () => {
    const raw: RawPerformanceDataSet = {
      employees: [{ id: "e1", business_id: "biz-1", branchId: "b1", departmentId: "d1", status: "ACTIVE" }],
      transactions: [],
      payrollRecords: [],
      attendanceRecords: [],
      branches: [{ id: "b1", name: "Branch 1", business_id: "biz-1" }],
      departments: [{ id: "d1", name: "Ops", business_id: "biz-1" }],
      snapshots: [],
      invoices: [
        // Tagged b1 -> INCLUDED
        { id: "inv-b1", business_id: "biz-1", branchId: "b1", status: "PAID", total: 40000, paidAmount: 40000, paidAt: "2026-08-12", currency: "HTG" },
        // Untagged (no branchId) -> MUST BE EXCLUDED when branchId = "b1"
        { id: "inv-untagged", business_id: "biz-1", status: "PAID", total: 95000, paidAmount: 95000, paidAt: "2026-08-12", currency: "HTG" },
        // Other branch b2 -> MUST BE EXCLUDED
        { id: "inv-b2", business_id: "biz-1", branchId: "b2", status: "PAID", total: 30000, paidAmount: 30000, paidAt: "2026-08-12", currency: "HTG" },
      ],
    };

    const cashMetrics = selectCashBasisExpertMetrics(raw, {
      period: "custom",
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      branchId: "b1",
      departmentId: "ALL",
      metricType: "all",
      searchQuery: "",
      accountingBasis: "CASH",
    });

    expect(cashMetrics.kpis.totalRevenue).toBe(40000);
  });

  it("T19B2-06: restores valid URL filters on reload, rejects invalid params, and never widens restricted roles", () => {
    const validSearch =
      "?tab=dashboard&startDate=2026-08-01&endDate=2026-08-31&branchId=b2&departmentId=d1&accountingBasis=ACCRUAL&presentationMode=EXPERT&currency=USD&biTab=payroll";

    const restoredOwner = loadPersistedExecutiveFilters(new Date(2026, 7, 15), "test_key_owner", {
      urlSearch: validSearch,
      role: "OWNER",
    });
    expect(restoredOwner.startDate).toBe("2026-08-01");
    expect(restoredOwner.endDate).toBe("2026-08-31");
    expect(restoredOwner.branchId).toBe("b2");
    expect(restoredOwner.departmentId).toBe("d1");
    expect(restoredOwner.accountingBasis).toBe("ACCRUAL");
    expect(restoredOwner.presentationMode).toBe("EXPERT");
    expect(restoredOwner.currency).toBe("USD");

    // Restricted MANAGER attempting URL branch escalation (?branchId=ALL or ?branchId=b2) stays locked to b1
    const restoredManager = loadPersistedExecutiveFilters(new Date(2026, 7, 15), "test_key_mgr", {
      urlSearch: "?branchId=ALL&startDate=2026-08-31&endDate=2026-08-01&currency=INVALID",
      role: "MANAGER",
      branch: { id: "b1" },
    });
    expect(restoredManager.branchId).toBe("b1");
    expect(restoredManager.currency).toBe("HTG");
    // Reversed invalid dates rejected (falls back to valid defaults where startDate <= endDate)
    expect(restoredManager.startDate <= restoredManager.endDate).toBe(true);

    // URL sync preserves route tab and strips PII
    const synced = buildSyncedAnalyticsUrlSearch("?tab=dashboard&employeeId=secret_emp&email=a@b.com", {
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      branchId: "b2",
      departmentId: "ALL",
      accountingBasis: "ACCRUAL",
      presentationMode: "EXPERT",
      currency: "USD",
      biTab: "workforce",
    });
    expect(synced).toContain("tab=dashboard");
    expect(synced).toContain("biTab=workforce");
    expect(synced).toContain("currency=USD");
    expect(synced).not.toContain("employeeId");
    expect(synced).not.toContain("email");
  });

  it("T19B2-07: isolates localStorage filter keys per tenant and user", () => {
    const keyA = buildScopedFilterStorageKey("biz-A", "uid-1");
    const keyB = buildScopedFilterStorageKey("biz-B", "uid-1");
    const keyAUser2 = buildScopedFilterStorageKey("biz-A", "uid-2");

    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyAUser2);

    const refDate = new Date(2026, 7, 15, 12, 0, 0);
    const todayStr = formatLocalCalendarDate(refDate);

    // Persist custom filter under tenant A
    localStorage.setItem(
      keyA,
      JSON.stringify({
        startDate: "2026-08-01",
        endDate: "2026-08-15",
        branchId: "branch-A1",
        departmentId: "dept-A1",
        accountingBasis: "ACCRUAL",
        presentationMode: "EXPERT",
        currency: "USD",
        _persistedAt: refDate.getTime(),
        _persistedDate: todayStr,
      })
    );

    const loadedA = loadPersistedExecutiveFilters(refDate, keyA, { urlSearch: "" });
    const loadedB = loadPersistedExecutiveFilters(refDate, keyB, { urlSearch: "" });

    expect(loadedA.branchId).toBe("branch-A1");
    expect(loadedA.accountingBasis).toBe("ACCRUAL");
    // Tenant B MUST NOT inherit Tenant A's branchId/departmentId/basis
    expect(loadedB.branchId).toBe("ALL");
    expect(loadedB.departmentId).toBe("ALL");
    expect(loadedB.accountingBasis).toBe("CASH");
  });

  it("T19B2-08: preset dates use local calendar components with zero UTC drift", () => {
    // Late evening local time (23:30) where UTC is already the next day in negative offsets (e.g. Haiti UTC-5)
    const lateEvening = new Date(2026, 7, 15, 23, 30, 0);
    expect(formatLocalCalendarDate(lateEvening)).toBe("2026-08-15");

    const thisMonth = calculateLocalDateRangeForPeriod("this_month", lateEvening);
    expect(thisMonth).toEqual({ startDate: "2026-08-01", endDate: "2026-08-31" });

    const lastMonth = calculateLocalDateRangeForPeriod("last_month", lateEvening);
    expect(lastMonth).toEqual({ startDate: "2026-07-01", endDate: "2026-07-31" });

    const last7d = calculateLocalDateRangeForPeriod("7d", lateEvening);
    expect(last7d).toEqual({ startDate: "2026-08-08", endDate: "2026-08-15" });
  });

  it("T19B2-09: validates and synchronizes all 6 BI sub-tabs consistently with URL filters", () => {
    const sixTabs = ["executive", "workforce", "payroll", "cost_center", "ai_reports", "predictive"];
    for (const tab of sixTabs) {
      expect(VALID_BI_TABS.has(tab)).toBe(true);
      const parsed = parseAndValidateAnalyticsUrlParams(`?biTab=${tab}`);
      expect(parsed.biTab).toBe(tab);
    }
    expect(parseAndValidateAnalyticsUrlParams("?biTab=unknown_tab").biTab).toBeUndefined();
  });

  it("T19B2-10: Phase6CReconciliationEngine enforces businessId, branchId, and departmentId scoping on shifts and records", () => {
    const employees: any[] = [
      { id: "e1", business_id: "biz-1", branchId: "b1", departmentId: "d1", name: "Emp B1D1", status: "ACTIVE" },
      { id: "e2", business_id: "biz-1", branchId: "b2", departmentId: "d1", name: "Emp B2D1", status: "ACTIVE" },
      { id: "e3", business_id: "biz-1", branchId: "b1", departmentId: "d2", name: "Emp B1D2", status: "ACTIVE" },
    ];
    const shifts: any[] = [
      { id: "s1", business_id: "biz-1", branchId: "b1", departmentId: "d1", employeeId: "e1", date: "2026-08-10", plannedHours: 8, status: "SCHEDULED" },
      { id: "s2", business_id: "biz-1", branchId: "b2", departmentId: "d1", employeeId: "e2", date: "2026-08-10", plannedHours: 10, status: "SCHEDULED" },
      { id: "s3", business_id: "biz-1", branchId: "b1", departmentId: "d2", employeeId: "e3", date: "2026-08-10", plannedHours: 6, status: "SCHEDULED" },
      { id: "s4", business_id: "biz-other", branchId: "b1", departmentId: "d1", employeeId: "e1", date: "2026-08-10", plannedHours: 12, status: "SCHEDULED" },
    ];
    const attendance: any[] = [
      { id: "a1", business_id: "biz-1", branchId: "b1", departmentId: "d1", employeeId: "e1", date: "2026-08-10", realHours: 8, plannedHours: 8, status: "PRESENT" },
      { id: "a2", business_id: "biz-1", branchId: "b2", departmentId: "d1", employeeId: "e2", date: "2026-08-10", realHours: 10, plannedHours: 10, status: "PRESENT" },
    ];

    const scopedB1D1 = Phase6CReconciliationEngine.calculate({
      businessId: "biz-1",
      shifts,
      attendanceRecords: attendance,
      payrollRecords: [],
      ledgerTransactions: [],
      employees,
      branches: [
        { id: "b1", name: "B1", business_id: "biz-1" } as any,
        { id: "b2", name: "B2", business_id: "biz-1" } as any,
      ],
      departments: [
        { id: "d1", name: "D1", business_id: "biz-1" } as any,
        { id: "d2", name: "D2", business_id: "biz-1" } as any,
      ],
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      branchId: "b1",
      departmentId: "d1",
      currency: "HTG",
      accountingMode: "CASH",
    });

    // Only s1 (8h) and a1 (8h) belong to biz-1 + b1 + d1
    expect(scopedB1D1.reconciliation.scheduledHours.value).toBe(8);
    expect(scopedB1D1.reconciliation.workedHours.value).toBe(8);
  });

  it("T19B2-11: handles missing N-1 data and empty N & N-1 datasets without fabricating variations", () => {
    const onlyCurrentRaw: RawPerformanceDataSet = {
      employees: [{ id: "e1", business_id: "biz-1", branchId: "b1", departmentId: "d1", status: "ACTIVE" }],
      transactions: [
        { id: "tx-aug", business_id: "biz-1", branchId: "b1", type: "INCOME", status: "POSTED", amount: 80000, currency: "HTG", date: "2026-08-15" },
      ],
      payrollRecords: [],
      attendanceRecords: [],
      branches: [{ id: "b1", name: "Main", business_id: "biz-1" }],
      departments: [{ id: "d1", name: "Ops", business_id: "biz-1" }],
      snapshots: [],
    };

    const onlyCurrentComp = selectPeriodComparisonMetrics(onlyCurrentRaw, {
      period: "this_month",
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      branchId: "ALL",
      departmentId: "ALL",
      metricType: "all",
      searchQuery: "",
      accountingBasis: "CASH",
    });

    expect(onlyCurrentComp.hasCurrentData).toBe(true);
    expect(onlyCurrentComp.hasPreviousData).toBe(false);
    expect(onlyCurrentComp.revenue.previous).toBeNull();
    expect(onlyCurrentComp.revenue.difference).toBeNull();
    expect(onlyCurrentComp.revenue.percentage).toBeNull();

    const bothEmptyRaw: RawPerformanceDataSet = {
      employees: [],
      transactions: [],
      payrollRecords: [],
      attendanceRecords: [],
      branches: [],
      departments: [],
      snapshots: [],
    };
    const bothEmptyComp = selectPeriodComparisonMetrics(bothEmptyRaw, {
      period: "this_month",
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      branchId: "ALL",
      departmentId: "ALL",
      metricType: "all",
      searchQuery: "",
      accountingBasis: "CASH",
    });
    expect(bothEmptyComp.hasCurrentData).toBe(false);
    expect(bothEmptyComp.hasPreviousData).toBe(false);
    expect(bothEmptyComp.revenue.percentage).toBeNull();
  });

  it("T19B2-12: preserves Gate 19B-1 currency and accountingBasis coherence across URL restoration and FX guard", () => {
    const restored = loadPersistedExecutiveFilters(new Date(2026, 7, 15), "test_key_19b1", {
      urlSearch: "?currency=USD&accountingBasis=ACCRUAL",
      role: "OWNER",
    });
    expect(restored.currency).toBe("USD");
    expect(restored.accountingBasis).toBe("ACCRUAL");

    // Gate 19B-1 FX guard remains intact: USD without official rate stays HTG with warning
    const noRateState = resolveDashboardCurrencyState(restored.currency, null, true);
    expect(noRateState.effectiveCurrency).toBe("HTG");
    expect(noRateState.rateUnavailableWarning).toBeTruthy();

    const verifiedState = resolveDashboardCurrencyState(restored.currency, 132.5, false);
    expect(verifiedState.effectiveCurrency).toBe("USD");
    expect(verifiedState.rateUnavailableWarning).toBeNull();
  });

  // --- Gate 19B-2S targeted micro-fix acceptance tests ---

  it("19B2S-01: clearScopedExecutiveFilterStorage removes only the active scoped key and enforces branch restrictions", () => {
    const keyA = buildScopedFilterStorageKey("biz-A", "uid-1");
    const keyB = buildScopedFilterStorageKey("biz-B", "uid-1");
    localStorage.setItem(keyA, JSON.stringify({ branchId: "bA" }));
    localStorage.setItem(keyB, JSON.stringify({ branchId: "bB" }));
    localStorage.setItem("finops_executive_filters_v3", JSON.stringify({ branchId: "legacy" }));

    const clearedMgr = clearScopedExecutiveFilterStorage(keyA, "MANAGER", { id: "branch-north" });
    expect(localStorage.getItem(keyA)).toBeNull();
    // Other tenant and legacy global key MUST remain untouched
    expect(localStorage.getItem(keyB)).not.toBeNull();
    expect(localStorage.getItem("finops_executive_filters_v3")).not.toBeNull();
    // Manager cannot revert to ALL
    expect(clearedMgr.branchId).toBe("branch-north");

    const clearedSupNoBranch = clearScopedExecutiveFilterStorage(keyA, "SUPERVISOR", null);
    expect(clearedSupNoBranch.branchId).toBe(UNASSIGNED_BRANCH_SENTINEL);

    const clearedBmNoBranch = clearScopedExecutiveFilterStorage(keyA, "BRANCH_MANAGER", null);
    expect(clearedBmNoBranch.branchId).toBe(UNASSIGNED_BRANCH_SENTINEL);
  });

  it("19B2S-02: switching tenant ignores stale branchId/departmentId from the previous tenant URL", () => {
    const keyB = buildScopedFilterStorageKey("biz-B", "uid-1");
    const staleOldTenantUrl = "?tab=dashboard&branchId=old-bizA-branch&departmentId=old-bizA-dept&currency=USD";

    const ownerNext = resolveFiltersForScopeChange({
      nextStorageKey: keyB,
      isTenantOrUserSwitch: true,
      urlSearch: staleOldTenantUrl,
      role: "OWNER",
    });
    expect(ownerNext.branchId).toBe("ALL");
    expect(ownerNext.departmentId).toBe("ALL");

    const mgrAssignedNext = resolveFiltersForScopeChange({
      nextStorageKey: keyB,
      isTenantOrUserSwitch: true,
      urlSearch: staleOldTenantUrl,
      role: "BRANCH_MANAGER",
      branch: { id: "bizB-branch-1" },
    });
    expect(mgrAssignedNext.branchId).toBe("bizB-branch-1");
    expect(mgrAssignedNext.departmentId).toBe("ALL");

    const mgrUnassignedNext = resolveFiltersForScopeChange({
      nextStorageKey: keyB,
      isTenantOrUserSwitch: true,
      urlSearch: staleOldTenantUrl,
      role: "SUPERVISOR",
      branch: null,
    });
    expect(mgrUnassignedNext.branchId).toBe(UNASSIGNED_BRANCH_SENTINEL);
  });

  it("19B2S-03: detectTruncatedCollections flags exact limit hits and avoids false positives below limit", () => {
    const limits = { transactions: 2500, payrollRecords: 2000, invoices: 2000 };

    expect(
      detectTruncatedCollections(
        { transactions: 2499, payrollRecords: 1999, invoices: 0 },
        limits
      )
    ).toEqual([]);

    expect(
      detectTruncatedCollections(
        { transactions: 2500, payrollRecords: 120, invoices: 2000 },
        limits
      )
    ).toEqual(["transactions", "invoices"]);
  });

  it("19B2S-04: out-of-period and invalid-date invoices do NOT trigger hasPreviousData; in-period inclusive-bound invoices DO", () => {
    const makeRaw = (invoices: any[]): RawPerformanceDataSet => ({
      employees: [{ id: "e1", business_id: "biz-1", branchId: "b1", departmentId: "d1", status: "ACTIVE" }],
      transactions: [
        {
          id: "tx-aug",
          business_id: "biz-1",
          branchId: "b1",
          type: "INCOME",
          status: "POSTED",
          amount: 50000,
          currency: "HTG",
          date: "2026-08-15",
          debit_account: "1010",
          credit_account: "4010",
          paymentMethod: "CASH",
        },
      ],
      payrollRecords: [],
      attendanceRecords: [],
      branches: [{ id: "b1", name: "Main", business_id: "biz-1" }],
      departments: [{ id: "d1", name: "Ops", business_id: "biz-1" }],
      snapshots: [],
      invoices,
    });

    const filters: PICFilters = {
      period: "this_month",
      startDate: "2026-08-01",
      endDate: "2026-08-31",
      branchId: "ALL",
      departmentId: "ALL",
      metricType: "all",
      searchQuery: "",
      accountingBasis: "CASH",
    };

    // Invoice outside N-1 (June) and invalid calendar date -> MUST NOT trigger hasPreviousData
    const outOfPeriod = selectPeriodComparisonMetrics(
      makeRaw([
        { id: "inv-june", business_id: "biz-1", paidAt: "2026-06-15", status: "PAID", total: 10000 },
        { id: "inv-bad", business_id: "biz-1", paidAt: "2026-02-31", status: "PAID", total: 10000 },
      ]),
      filters
    );
    expect(outOfPeriod.hasPreviousData).toBe(false);
    expect(outOfPeriod.revenue.percentage).toBeNull();

    // Invoice on exact inclusive lower bound of N-1 (2026-07-01) -> MUST trigger hasPreviousData
    const inPeriodStart = selectPeriodComparisonMetrics(
      makeRaw([
        { id: "inv-jul-start", business_id: "biz-1", paidAt: "2026-07-01", status: "PAID", total: 25000 },
      ]),
      filters
    );
    expect(inPeriodStart.hasPreviousData).toBe(true);

    // Invoice on exact inclusive upper bound of N-1 (2026-07-31) -> MUST trigger hasPreviousData
    const inPeriodEnd = selectPeriodComparisonMetrics(
      makeRaw([
        { id: "inv-jul-end", business_id: "biz-1", paidAt: "2026-07-31", status: "PAID", total: 25000 },
      ]),
      filters
    );
    expect(inPeriodEnd.hasPreviousData).toBe(true);
  });
});
