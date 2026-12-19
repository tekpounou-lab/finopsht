import { useState, useEffect } from "react";
import { Branch, Role } from "../../../types";
import { useExecutiveFilters } from "../../../domains/analytics/context/ExecutiveFilterContext";
import {
  resolveScopedBranchIdStrict,
  isBranchRestrictedRole,
  parseAndValidateAnalyticsUrlParams,
  buildSyncedAnalyticsUrlSearch,
  VALID_BI_TABS,
} from "../../../domains/performance/utils/performanceFilterUtils";

export type RankMetricType = "hours" | "commissions" | "attendance" | "productivity";
export type ReportType = "payroll" | "attendance" | "profitability" | "employee" | "audit";
export type BITabType = "executive" | "workforce" | "payroll" | "cost_center" | "ai_reports" | "predictive";
export type RadarMetricType = "ALL" | "PRODUCTIVITY" | "ATTENDANCE";

interface UseBIUIStateParams {
  currentBranch?: Branch | null;
  currentRole?: Role;
}

export function resolveScopedBranchId(
  requestedBranchId: string,
  currentRole?: Role,
  currentBranch?: Branch | null
): string {
  return resolveScopedBranchIdStrict(requestedBranchId, currentRole, currentBranch);
}

export function useBIUIState(params?: UseBIUIStateParams) {
  const { filters, updateFilter, setAccountingBasis: setExecAccountingBasis, setPresentationMode: setExecPresentationMode } = useExecutiveFilters();

  // Enforce fail-closed branch scope lock for MANAGER and SUPERVISOR roles
  const isBranchLocked = isBranchRestrictedRole(params?.currentRole);
  const selectedBranchId = resolveScopedBranchId(filters.branchId, params?.currentRole, params?.currentBranch);
  const setSelectedBranchId = (id: string) => {
    const enforced = resolveScopedBranchId(id, params?.currentRole, params?.currentBranch);
    updateFilter("branchId", enforced);
  };

  const selectedDeptId = filters.departmentId;
  const setSelectedDeptId = (id: string) => updateFilter("departmentId", id);

  const selectedTxType = filters.transactionType;
  const setSelectedTxType = (type: string) => updateFilter("transactionType", type);

  const startDate = filters.startDate;
  const setStartDate = (date: string) => updateFilter("startDate", date);

  const endDate = filters.endDate;
  const setEndDate = (date: string) => updateFilter("endDate", date);

  const accountingBasis = filters.accountingBasis || filters.accountingMode || "CASH";
  const setAccountingBasis = (basis: "CASH" | "ACCRUAL") => {
    setExecAccountingBasis(basis);
  };

  const presentationMode = filters.presentationMode || "SIMPLIFIED";
  const setPresentationMode = (mode: "SIMPLIFIED" | "EXPERT") => setExecPresentationMode(mode);

  const isSimplifiedMode = presentationMode === "SIMPLIFIED";
  const setIsSimplifiedMode = (val: boolean) => setPresentationMode(val ? "SIMPLIFIED" : "EXPERT");

  const selectedEmployeeId = filters.employeeId;
  const setSelectedEmployeeId = (id: string) => updateFilter("employeeId", id);

  // Keep other visualization/local tab preferences inside local states
  const [selectedAttendanceStatus, setSelectedAttendanceStatus] = useState<string>("ALL");
  const [selectedPaymentModel, setSelectedPaymentModel] = useState<string>("ALL");
  const [rankBy, setRankBy] = useState<RankMetricType>("productivity");
  const [employeeRankMetric, setEmployeeRankMetric] = useState<RankMetricType>("productivity");

  // AI Query & Report UI State
  const [aiQuery, setAiQuery] = useState<string>("");
  const [aiReport, setAiReport] = useState<any | null>(null);
  const [aiLoading, setAiLoading] = useState<boolean>(false);

  // BI Tabs & Modals State (URL-synchronized across all 6 sub-tabs)
  const [reportType, setReportType] = useState<ReportType>("profitability");
  const [activeBiTab, setActiveBiTabState] = useState<BITabType>(() => {
    if (typeof window !== "undefined") {
      const parsed = parseAndValidateAnalyticsUrlParams(window.location.search);
      if (parsed.biTab && VALID_BI_TABS.has(parsed.biTab)) {
        return parsed.biTab as BITabType;
      }
    }
    return "executive";
  });

  const setActiveBiTab = (tab: BITabType) => {
    setActiveBiTabState(tab);
    if (typeof window !== "undefined") {
      try {
        const nextSearch = buildSyncedAnalyticsUrlSearch(window.location.search, {
          startDate: filters.startDate,
          endDate: filters.endDate,
          branchId: selectedBranchId,
          departmentId: filters.departmentId,
          accountingBasis,
          presentationMode,
          currency: filters.currency,
          biTab: tab,
        });
        const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash || ""}`;
        window.history.replaceState(window.history.state, "", nextUrl);
      } catch {
        // Ignore history restrictions in non-browser/sandboxed environments
      }
    }
  };

  useEffect(() => {
    if (isBranchLocked && filters.branchId !== selectedBranchId) {
      updateFilter("branchId", selectedBranchId);
    }
  }, [isBranchLocked, filters.branchId, selectedBranchId, updateFilter]);
  const [selectedDeptForExpenseModal, setSelectedDeptForExpenseModal] = useState<any | null>(null);
  const [radarActiveMetric, setRadarActiveMetric] = useState<RadarMetricType>("ALL");

  return {
    selectedBranchId,
    setSelectedBranchId,
    selectedDeptId,
    setSelectedDeptId,
    selectedTxType,
    setSelectedTxType,
    selectedAttendanceStatus,
    setSelectedAttendanceStatus,
    selectedPaymentModel,
    setSelectedPaymentModel,
    rankBy,
    setRankBy,
    employeeRankMetric,
    setEmployeeRankMetric,
    startDate,
    setStartDate,
    endDate,
    setEndDate,
    aiQuery,
    setAiQuery,
    aiReport,
    setAiReport,
    aiLoading,
    setAiLoading,
    reportType,
    setReportType,
    activeBiTab,
    setActiveBiTab,
    isSimplifiedMode,
    setIsSimplifiedMode,
    accountingBasis,
    setAccountingBasis,
    presentationMode,
    setPresentationMode,
    selectedDeptForExpenseModal,
    setSelectedDeptForExpenseModal,
    radarActiveMetric,
    setRadarActiveMetric,
    selectedEmployeeId,
    setSelectedEmployeeId,
  };
}
