import React, { useState, useEffect, useMemo } from "react";
import { useI18n } from "../i18n";
import { useBusinessContext } from "../contexts/BusinessContext";
import {
  Employee,
  LedgerTransaction,
  AttendanceRecord,
  PayrollRecord,
  Business,
  Branch,
  Department,
  ForensicLog,
  ERPEvent,
  Role,
} from "../types";
import { AlertTriangle } from "lucide-react";
import { setDoc } from "firebase/firestore";
import { getDbDoc } from "../lib/firebase";
import { getLocalIP } from "../data";
import { useOptionalAuth } from "../hooks/useAuth";
import { ForensicLogRepository } from "../repositories/ForensicLogRepository";

import { AnalyticsHealth, ExecutiveIntelligenceCenter } from "../domains/analytics";
import { PredictiveIntelligenceCenter } from "../domains/analytics/components/PredictiveIntelligenceCenter";
import { WorkforceIntelligenceFramework } from "../domains/analytics/components/WorkforceIntelligenceFramework";
import { useExecutiveFilters } from "../domains/analytics/context/ExecutiveFilterContext";
import { convertHtgToDisplay } from "../domains/analytics/utils/dashboardFinancialIntegrity";

import { useCashBasisSnapshot } from "../hooks/useCashBasisSnapshot";
import { useAccrualBasisSnapshot } from "../hooks/useAccrualBasisSnapshot";
import { ReconciliationBridge } from "./analytics/ReconciliationBridge";

import { useBIUIState } from "./bi/hooks/useBIUIState";
import { useBIDataAggregation } from "./bi/hooks/useBIDataAggregation";
import { useBIExport } from "./bi/hooks/useBIExport";
import { useBIAiAdvisor } from "./bi/hooks/useBIAiAdvisor";
import { biTranslations } from "./bi/translations";

import { BIFiltersHeader } from "./bi/components/BIFiltersHeader";
import { BISimplifiedView } from "./bi/components/BISimplifiedView";
import { BIExecutiveKpis } from "./bi/components/BIExecutiveKpis";
import { BIBranchDepartmentSection } from "./bi/components/BIBranchDepartmentSection";
import { BIPayrollTab } from "./bi/components/BIPayrollTab";
import { BICostCenterTab } from "./bi/components/BICostCenterTab";
import { BIAiReportsTab } from "./bi/components/BIAiReportsTab";
import { BIDepartmentExpensesModal } from "./bi/components/BIDepartmentExpensesModal";
import { BIOwnerTelemetryPanel } from "./bi/components/BIOwnerTelemetryPanel";
import { BIDashboardEmbedView } from "./bi/components/BIDashboardEmbedView";
import { EnrichedDepartmentMetric } from "./bi/types";

export interface BusinessIntelligenceProps {
  currentRole: Role;
  currentBusiness?: Business;
  currentBranch: Branch | null;
  branches: Branch[];
  departments: Department[];
  employees: Employee[];
  ledgerTransactions: LedgerTransaction[];
  payrollRecords: PayrollRecord[];
  attendanceRecords: AttendanceRecord[];
  forensicLogs: ForensicLog[];
  onAddForensicLog: (log: ForensicLog) => void;
  onAddEvent: (ev: ERPEvent) => void;
  isDashboardEmbed?: boolean;
  isLoading?: boolean;
}

export default function BusinessIntelligence({
  currentRole,
  currentBusiness: propBusiness,
  currentBranch,
  branches = [],
  departments = [],
  employees = [],
  ledgerTransactions = [],
  payrollRecords = [],
  attendanceRecords = [],
  forensicLogs = [],
  onAddForensicLog,
  onAddEvent: _onAddEvent,
  isDashboardEmbed = false,
  isLoading = false,
}: BusinessIntelligenceProps) {
  const { language } = useI18n();
  const { business: ctxBusiness, shifts: ctxShifts = [] } = useBusinessContext();
  const currentBusiness = propBusiness || ctxBusiness;
  const authState = useOptionalAuth();
  const authUser = authState?.user || null;
  const authIdentity = authState?.identity || null;
  const authDbUser = authState?.dbUser || null;
  const authDbEmployee = authState?.dbEmployee || null;

  const tbi = biTranslations[language as keyof typeof biTranslations] || biTranslations.fr;
  const normalizedRole = String(currentRole || "").toUpperCase();
  const isAuthorized = ["OWNER", "MANAGER", "ACCOUNTANT", "AUDITOR", "SUPER_ADMIN", "ADMIN", "DIRECTOR"].includes(normalizedRole);

  // State management from custom hook
  const uiState = useBIUIState({
    currentBranch,
    currentRole,
  });

  const {
    filters: execFilters,
    setFilters: setExecutiveFilters,
    setCurrency: setExecCurrency,
    syncScopeContext,
  } = useExecutiveFilters();

  // Bind tenant/user localStorage isolation, URL restoration, and fail-closed branch scope
  useEffect(() => {
    if (!currentBusiness?.id) return;
    syncScopeContext({
      businessId: currentBusiness.id,
      userId: authUser?.uid || null,
      role: currentRole,
      branch: currentBranch,
    });
  }, [currentBusiness?.id, authUser?.uid, currentRole, currentBranch?.id, syncScopeContext]);

  // Synchronize local BI UI filters to ExecutiveFilterContext to align all sub-components (SSOT)
  useEffect(() => {
    setExecutiveFilters((prev) => {
      if (
        prev.startDate === uiState.startDate &&
        prev.endDate === uiState.endDate &&
        prev.branchId === uiState.selectedBranchId &&
        prev.departmentId === uiState.selectedDeptId &&
        prev.employeeId === uiState.selectedEmployeeId &&
        prev.transactionType === uiState.selectedTxType
      ) {
        return prev;
      }
      return {
        ...prev,
        startDate: uiState.startDate,
        endDate: uiState.endDate,
        branchId: uiState.selectedBranchId,
        departmentId: uiState.selectedDeptId,
        employeeId: uiState.selectedEmployeeId,
        transactionType: uiState.selectedTxType,
      };
    });
  }, [
    uiState.startDate,
    uiState.endDate,
    uiState.selectedBranchId,
    uiState.selectedDeptId,
    uiState.selectedEmployeeId,
    uiState.selectedTxType,
    setExecutiveFilters,
  ]);

  const [selectedDeptForExpenseModal, setSelectedDeptForExpenseModal] = useState<EnrichedDepartmentMetric | null>(null);

  const filters = useMemo(() => ({
    startDate: uiState.startDate,
    endDate: uiState.endDate,
    branchId: uiState.selectedBranchId,
    departmentId: uiState.selectedDeptId,
    employeeId: uiState.selectedEmployeeId,
    transactionType: uiState.selectedTxType,
  }), [uiState.startDate, uiState.endDate, uiState.selectedBranchId, uiState.selectedDeptId, uiState.selectedEmployeeId, uiState.selectedTxType]);
  const { snapshot: cashSnapshot } = useCashBasisSnapshot(filters);
  const { snapshot: accrualSnapshot } = useAccrualBasisSnapshot(filters);

  // Data Aggregation & Business Analytics Engine
  const dataAgg = useBIDataAggregation({
    currentBusiness,
    currentRole,
    currentBranch,
    branches,
    departments,
    employees,
    ledgerTransactions,
    payrollRecords,
    attendanceRecords,
    shifts: ctxShifts,
    forensicLogs,
    selectedBranchId: uiState.selectedBranchId,
    selectedDeptId: uiState.selectedDeptId,
    selectedEmployeeId: uiState.selectedEmployeeId,
    selectedTxType: uiState.selectedTxType,
    selectedAttendanceStatus: uiState.selectedAttendanceStatus,
    selectedPaymentModel: uiState.selectedPaymentModel,
    startDate: uiState.startDate,
    endDate: uiState.endDate,
    rankBy: uiState.rankBy,
    language: language as "fr" | "ht" | "en",
    isSimplifiedMode: uiState.isSimplifiedMode,
    accountingBasis: uiState.accountingBasis,
  });

  // AI CFO Advisor
  const aiAdvisor = useBIAiAdvisor({
    currentBusiness,
    currentBranch,
    selectedBranchId: uiState.selectedBranchId,
    selectedDeptId: uiState.selectedDeptId,
    branches,
    filteredEmployees: dataAgg.filteredEmployees,
    filteredTx: dataAgg.filteredTx,
    filteredAttendance: dataAgg.filteredAttendance,
    payrollRecords: dataAgg.filteredPayrolls,
    snapshot: dataAgg.snapshot,
    currentRole,
    onAddForensicLog,
    isAuthorized,
  });

  // Export handlers
  const { handleExportData } = useBIExport({
    currentBusiness,
    currentRole,
    selectedCurrency: dataAgg.selectedCurrency,
    reportType: uiState.reportType,
    employees,
    ledgerTransactions,
    filteredAttendance: dataAgg.filteredAttendance,
    branchMetrics: dataAgg.branchMetrics,
    employeeScorecards: dataAgg.employeeScorecards,
    filteredPayrolls: dataAgg.filteredPayrolls,
    forensicLogs,
    totalRevenue: dataAgg.totalRevenue,
    totalExpenses: dataAgg.totalExpenses,
    netProfit: dataAgg.netProfit,
    profitMarginPercentage: dataAgg.profitMarginPercentage,
    financialStressScore: dataAgg.financialStressScore,
    attendanceConsistencyPct: dataAgg.attendanceConsistencyPct,
    payrollTaxesTotal: dataAgg.payrollTaxesTotal,
    totalPayrollMass: dataAgg.totalPayrollMass,
    totalCommissionPaid: dataAgg.totalCommissionPaid,
    startDate: uiState.startDate,
    endDate: uiState.endDate,
  });

  const handleSaveSnapshot = async () => {
    if (!currentBusiness) return;

    // Strict Authentication Guard: Snapshot actions must be attributed to a verified authenticated actor
    if (!authUser || !authUser.uid) {
      console.error("[BI] [handleSaveSnapshot] Rejected: Authenticated user required to save analytics snapshot.");
      throw new Error("AUTHENTICATION_REQUIRED: Un utilisateur authentifié est requis pour enregistrer un instantané.");
    }

    try {
      const snapId = "snap_" + Math.random().toString(36).substring(2, 9);
      const payload = {
        id: snapId,
        business_id: currentBusiness.id,
        snapshotDate: new Date().toISOString().split("T")[0],
        employeeCount: dataAgg.activeEmployeesCount,
        attendanceRate: dataAgg.attendanceAggregates.attendanceRate,
        payrollCost: dataAgg.payrollAggregates.totalEmploymentCost,
        turnoverRate: 0,
        cashFlow:
          dataAgg.biSnapshot?.netCashFlow?.currentValue ??
          (dataAgg.totalRevenue !== null && dataAgg.totalExpenses !== null
            ? dataAgg.totalRevenue - dataAgg.totalExpenses
            : null),
        netProfit: dataAgg.netProfit,
        timestamp: new Date().toISOString(),
      };
      await setDoc(getDbDoc("analytics_snapshots", snapId), payload);

      // Resolve factual authenticated user name (never fabricate dummy personas)
      const resolvedUserName =
        authIdentity?.displayName ||
        authIdentity?.userProfile?.name ||
        authIdentity?.employee?.name ||
        authDbEmployee?.name ||
        authDbUser?.name ||
        authUser.displayName ||
        authUser.email ||
        authUser.uid;

      const forecastLog = await ForensicLogRepository.createAndSignLog({
        timestamp: new Date().toISOString(),
        actorId: authUser.uid,
        userId: authUser.uid,
        userName: resolvedUserName,
        userRole: currentRole,
        userEmail: authUser.email || undefined,
        business_id: currentBusiness.id,
        action: "SAVE_ANALYTICS_SNAPSHOT",
        beforeState: "{}",
        afterState: JSON.stringify(payload),
        details: `Saved analytics snapshot ${snapId} for date ${payload.snapshotDate}`,
        ipAddress: getLocalIP(),
        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "UNKNOWN",
        severity: "AUDIT_GRADE",
      });

      onAddForensicLog(forecastLog);
    } catch (e: any) {
      console.error("[BI] [handleSaveSnapshot] Error saving analytics snapshot:", e);
      throw e;
    }
  };

  // Dashboard Embedded View
  if (isDashboardEmbed) {
    return (
      <BIDashboardEmbedView
        isLoading={isLoading}
        dashboardChartData={dataAgg.dashboardChartData}
        language={language}
      />
    );
  }

  // Block unauthorized view
  if (!isAuthorized) {
    return (
      <div className="bg-slate-950 border border-slate-900 rounded-2xl p-10 flex flex-col items-center justify-center text-center gap-4 max-w-2xl mx-auto my-12" id="unauthorized-bi-pane">
        <AlertTriangle className="w-16 h-16 text-rose-500 animate-pulse" />
        <h3 className="text-xl font-bold text-slate-100">{tbi.accessDenied}</h3>
        <p className="text-sm text-slate-400 max-w-md leading-relaxed">{tbi.accessDeniedDesc}</p>
      </div>
    );
  }



  return (
    <div className="flex flex-col gap-6" id="performance-intelligence-module">
      {/* Header and structural filters */}
      <BIFiltersHeader
        title={tbi.title}
        subtitle={tbi.subtitle}
        language={language}
        isSimplifiedMode={uiState.isSimplifiedMode}
        setIsSimplifiedMode={uiState.setIsSimplifiedMode}
        accountingBasis={uiState.accountingBasis}
        setAccountingBasis={uiState.setAccountingBasis}
        presentationMode={uiState.presentationMode}
        setPresentationMode={uiState.setPresentationMode}
        currentRole={currentRole}
        currentBusiness={currentBusiness}
        branches={branches}
        departments={departments}
        selectedBranchId={uiState.selectedBranchId}
        setSelectedBranchId={uiState.setSelectedBranchId}
        selectedDeptId={uiState.selectedDeptId}
        setSelectedDeptId={uiState.setSelectedDeptId}
        selectedTxType={uiState.selectedTxType}
        setSelectedTxType={uiState.setSelectedTxType}
        startDate={uiState.startDate}
        setStartDate={uiState.setStartDate}
        endDate={uiState.endDate}
        setEndDate={uiState.setEndDate}
        allBranchesLabel={tbi.allBranches}
        allDepartmentsLabel={tbi.allDepartments}
        transactionTypeLabel={tbi.transactionType}
        displayCurrency={dataAgg.currencyState.effectiveCurrency}
        requestedCurrency={dataAgg.currencyState.requestedCurrency}
        onDisplayCurrencyChange={setExecCurrency}
        rateUnavailableWarning={dataAgg.currencyState.rateUnavailableWarning}
        usdToHtgRate={dataAgg.usdToHtgRate}
      />

      {/* Observability Panel powered by Sprint BI Core v4 */}
      {currentRole === "SUPER_ADMIN" && <AnalyticsHealth />}

      {/* Mode Status Banner */}
      <div className="flex items-center justify-between bg-slate-900/60 border border-slate-800/80 px-4 py-2.5 rounded-xl text-xs font-mono text-slate-300">
        <div className="flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
          <span>
            Mode Actif : <strong className="text-cyan-300 font-bold">{uiState.isSimplifiedMode ? "Vue Simplifiée" : "Vue Expert"}</strong> | Base Comptable :{" "}
            <strong className={uiState.accountingBasis === "CASH" ? "text-emerald-300 font-bold" : "text-indigo-300 font-bold"}>
              {uiState.accountingBasis === "CASH" ? "Trésorerie (CASH)" : "Engagement (ACCRUAL)"}
            </strong>
          </span>
        </div>
        <span className="text-[11px] text-slate-400">
          {uiState.accountingBasis === "CASH"
            ? "Comptabilité de caisse (Encaissements & décaissements effectifs sur les 6 onglets)"
            : "Comptabilité d'engagement (Droits constatés, exercices & salaires engagés sur les 6 onglets)"}
        </span>
      </div>

      {/* BI TABS */}
      <div className="flex border-b border-slate-800 overflow-x-auto no-scrollbar gap-6 font-mono text-xs font-bold px-2">
        {[
          { id: "executive", label: "1. Executive" },
          { id: "workforce", label: "2. Workforce & Attendance" },
          { id: "payroll", label: "3. Payroll Analytics" },
          { id: "cost_center", label: "4. Cost Centers & Profitability" },
          { id: "ai_reports", label: "5. Reports & AI CFO" },
          { id: "predictive", label: "6. Predictive Intelligence (V3)" },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => uiState.setActiveBiTab(tab.id as any)}
            className={`py-3 uppercase tracking-widest border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
              uiState.activeBiTab === tab.id
                ? "border-cyan-400 text-cyan-400"
                : "border-transparent text-slate-500 hover:text-slate-300"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: EXECUTIVE */}
      {uiState.activeBiTab === "executive" && (
        <React.Fragment>
          <BIExecutiveKpis
            tbi={tbi}
            isLoading={isLoading}
            totalRevenue={dataAgg.totalRevenue}
            totalExpenses={dataAgg.totalExpenses}
            netProfit={dataAgg.netProfit}
            profitMarginPercentage={dataAgg.profitMarginPercentage}
            payrollAggregates={dataAgg.payrollAggregates}
            isSocialTaxEnabled={dataAgg.isSocialTaxEnabled}
            activeEmployeesCount={dataAgg.activeEmployeesCount}
            selectedBranchId={uiState.selectedBranchId}
            attendanceAggregates={dataAgg.attendanceAggregates}
            totalAdvancesPending={dataAgg.totalAdvancesPending}
            biSnapshot={dataAgg.biSnapshot}
            handleSaveSnapshot={handleSaveSnapshot}
            isSimplifiedMode={uiState.isSimplifiedMode}
            accountingBasis={uiState.accountingBasis}
            cashSnapshot={cashSnapshot}
            accrualSnapshot={accrualSnapshot}
            usdToHtgRate={dataAgg.usdToHtgRate}
            isExchangeRateFallback={dataAgg.isExchangeRateFallback}
            headcountBreakdown={dataAgg.headcountBreakdown}
          />

          <div className="mb-8 mt-8">
            <ExecutiveIntelligenceCenter
              usdToHtgRate={dataAgg.usdToHtgRate}
              isExchangeRateFallback={dataAgg.isExchangeRateFallback}
              snapshotOverride={dataAgg.biSnapshot}
              employeesOverride={dataAgg.filteredEmployees}
              accountingBasisOverride={uiState.accountingBasis}
              cashSnapshot={cashSnapshot}
              accrualSnapshot={accrualSnapshot}
              isLoadingOverride={isLoading}
              hideDuplicateFinancialKpis={true}
            />
          </div>

          {uiState.accountingBasis === "ACCRUAL" && (
            <div className="mt-8">
              <ReconciliationBridge
                snapshot={accrualSnapshot}
                currency={dataAgg.currencyState.requestedCurrency}
                usdToHtgRate={dataAgg.usdToHtgRate}
                isExchangeRateFallback={dataAgg.isExchangeRateFallback}
              />
            </div>
          )}

          <BIBranchDepartmentSection
            tbi={tbi}
            branchMetrics={dataAgg.branchMetrics}
            chartBranchData={dataAgg.chartBranchData}
            enrichedDepartmentMetrics={dataAgg.enrichedDepartmentMetrics}
            selectedCurrency={dataAgg.selectedCurrency}
            selectedDeptId={uiState.selectedDeptId}
            radarActiveMetric={uiState.radarActiveMetric}
            setRadarActiveMetric={uiState.setRadarActiveMetric}
            formatCurrencyValue={dataAgg.formatCurrencyValue}
            formatValueDirectly={dataAgg.formatValueDirectly}
            setSelectedDeptForExpenseModal={(dept) => setSelectedDeptForExpenseModal(dept)}
          />
        </React.Fragment>
      )}

      {/* TAB 2: WORKFORCE */}
      {uiState.activeBiTab === "workforce" && (
        <React.Fragment>
          <WorkforceIntelligenceFramework
            snapshotOverride={dataAgg.biSnapshot}
            usdToHtgRate={dataAgg.usdToHtgRate}
            isExchangeRateFallback={dataAgg.isExchangeRateFallback}
          />
        </React.Fragment>
      )}

      {/* TAB 3: PAYROLL */}
      {uiState.activeBiTab === "payroll" && (
        <React.Fragment>
          <BIPayrollTab
            payrollAggregates={dataAgg.payrollAggregates}
            isSocialTaxEnabled={dataAgg.isSocialTaxEnabled}
            filteredPayrolls={dataAgg.filteredPayrolls}
            filteredEmployees={dataAgg.filteredEmployees}
            branches={branches}
            departments={departments}
            totalRevenue={dataAgg.totalRevenue}
            totalExpenses={dataAgg.totalExpenses}
            selectedCurrency={dataAgg.selectedCurrency}
            formatCurrencyValue={dataAgg.formatCurrencyValue}
            formatValueDirectly={dataAgg.formatValueDirectly}
            ledgerTransactions={dataAgg.filteredTx}
            isSimplifiedMode={uiState.isSimplifiedMode}
            accountingBasis={uiState.accountingBasis}
            phase6cDataset={dataAgg.phase6cDataset}
            phase6dDataset={dataAgg.phase6dDataset}
            phase7Dataset={dataAgg.phase7Dataset}
          />
        </React.Fragment>
      )}

      {/* TAB 4: COST CENTERS */}
      {uiState.activeBiTab === "cost_center" && (
        <React.Fragment>
          <BICostCenterTab
            tbi={tbi}
            cashflowTimeline={dataAgg.cashflowTimeline}
            expenseCategoryChartData={dataAgg.expenseCategoryChartData}
            totalExpenses={convertHtgToDisplay(dataAgg.totalExpenses, dataAgg.currencyState) ?? 0}
            selectedCurrency={dataAgg.selectedCurrency}
          />
        </React.Fragment>
      )}

      {/* TAB 5: AI REPORTS */}
      {uiState.activeBiTab === "ai_reports" && (
        <React.Fragment>
          <BIAiReportsTab
            tbi={tbi}
            aiQuery={aiAdvisor.aiQuery}
            setAiQuery={aiAdvisor.setAiQuery}
            aiLoading={aiAdvisor.aiLoading}
            aiReport={aiAdvisor.aiReport}
            profitMarginPercentage={dataAgg.profitMarginPercentage}
            financialStressScore={dataAgg.financialStressScore}
            reportType={uiState.reportType}
            setReportType={uiState.setReportType}
            handleGenerateAiReport={aiAdvisor.handleGenerateAiReport}
            handleExportData={handleExportData}
          />
        </React.Fragment>
      )}

      {/* TAB 6: PREDICTIVE */}
      {uiState.activeBiTab === "predictive" && (
        <React.Fragment>
          <div className="mb-8 mt-2">
            <PredictiveIntelligenceCenter
              usdToHtgRate={dataAgg.usdToHtgRate}
              isExchangeRateFallback={dataAgg.isExchangeRateFallback}
            />
          </div>
        </React.Fragment>
      )}

      {/* Department Expenses Detail Modal */}
      <BIDepartmentExpensesModal
        selectedDept={selectedDeptForExpenseModal}
        onClose={() => setSelectedDeptForExpenseModal(null)}
        employees={employees}
        ledgerTransactions={ledgerTransactions}
        payrollRecords={payrollRecords}
        currentBusiness={currentBusiness}
        selectedBranchId={uiState.selectedBranchId}
        startDate={uiState.startDate}
        endDate={uiState.endDate}
        accountingBasis={uiState.accountingBasis}
        currencyState={dataAgg.currencyState}
        normalizationContext={dataAgg.normalizationContext}
        isSocialTaxEnabled={dataAgg.isSocialTaxEnabled}
      />

      {/* Owner-Only Telemetry Panel */}
      <BIOwnerTelemetryPanel
        currentRole={currentRole}
        selectedBranchId={uiState.selectedBranchId}
        selectedDeptId={uiState.selectedDeptId}
        startDate={uiState.startDate}
        endDate={uiState.endDate}
      />
    </div>
  );
}

export { BusinessIntelligence };
