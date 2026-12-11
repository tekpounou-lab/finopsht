import React, { useMemo } from "react";
import { useOptionalAnalytics } from "../../domains/analytics/context/AnalyticsContext";
import { useExecutiveFilters } from "../../domains/analytics/context/ExecutiveFilterContext";
import { useOptionalBusinessContext } from "../../contexts/BusinessContext";
import { SmartKPICard } from "../../domains/analytics/components/SmartKPICard";
import { ExecutiveActionsChecklist } from "./ExecutiveActionsChecklist";
import { ExecutiveAlertCenter } from "./ExecutiveAlertCenter";
import { ExecutiveAIAdvisor } from "./ExecutiveAIAdvisor";
import { ExecutiveHealthGauge } from "./ExecutiveHealthGauge";
import { ExecutiveTreasury } from "./ExecutiveTreasury";
import { ExecutiveAttendance } from "./ExecutiveAttendance";
import { ExecutivePayroll } from "./ExecutivePayroll";
import { ExecutiveStaffLeaderboard } from "./ExecutiveStaffLeaderboard";
import { ExecutiveBranchRevenue } from "./ExecutiveBranchRevenue";
import { ExecutiveDepartmentExpenses } from "./ExecutiveDepartmentExpenses";
import { AreaChart, Area, CartesianGrid, XAxis, YAxis, Tooltip, Legend } from "recharts";
import { SafeChartContainer } from "../ui/SafeChartContainer";
import { RefreshCw } from "lucide-react";
import { TaxPolicyEngine } from "../../services/payroll/TaxPolicyEngine";
import { NormalizedAmountResolver } from "../../domains/analytics/utils/NormalizedAmountResolver";
import { AnalyticsSnapshot } from "../../domains/analytics/types";
import { Employee } from "../../types";

export interface ExecutiveIntelligenceCenterProps {
  usdToHtgRate?: number;
  snapshotOverride?: AnalyticsSnapshot | null;
  employeesOverride?: Employee[];
  accountingBasisOverride?: "CASH" | "ACCRUAL";
  cashSnapshot?: any;
  accrualSnapshot?: any;
  isLoadingOverride?: boolean;
}

export const ExecutiveIntelligenceCenter: React.FC<ExecutiveIntelligenceCenterProps> = ({
  usdToHtgRate,
  snapshotOverride,
  employeesOverride,
  accountingBasisOverride,
  cashSnapshot,
  accrualSnapshot,
  isLoadingOverride,
}) => {
  const analyticsCtx = useOptionalAnalytics();
  const { filters } = useExecutiveFilters();
  const businessCtx = useOptionalBusinessContext();

  const businessSettings = businessCtx?.businessSettings;
  const branches = businessCtx?.branches || [];
  const currentBusiness = businessCtx?.business || null;

  const snapshot = snapshotOverride !== undefined ? snapshotOverride : (analyticsCtx?.snapshot ?? null);
  const employees = employeesOverride !== undefined ? employeesOverride : (analyticsCtx?.employees ?? []);
  const loading = isLoadingOverride !== undefined ? isLoadingOverride : (analyticsCtx?.loading ?? false);

  const requestedCurrency = filters.currency || "HTG";
  const canConvertUsd =
    requestedCurrency === "USD" &&
    typeof usdToHtgRate === "number" &&
    Number.isFinite(usdToHtgRate) &&
    usdToHtgRate > 0;
  const activeCurrency = canConvertUsd ? "USD" : "HTG";
  const accountingBasis: "CASH" | "ACCRUAL" =
    accountingBasisOverride || filters.accountingBasis || filters.accountingMode || "CASH";
  const isCashBasis = accountingBasis === "CASH";

  const toDisplay = (val: number | null | undefined): number | null | undefined => {
    if (val === null || val === undefined) return val;
    return canConvertUsd ? NormalizedAmountResolver.convertFromHTG(val, "USD", usdToHtgRate!) : val;
  };

  const convertKpi = (kpi?: any) => {
    if (!kpi) return kpi;
    const curr = toDisplay(kpi.currentValue);
    const prev = toDisplay(kpi.previousValue);
    const diff = curr !== null && prev !== null && curr !== undefined && prev !== undefined
      ? Number((curr - prev).toFixed(2))
      : toDisplay(kpi.difference);
    return {
      ...kpi,
      currentValue: curr,
      previousValue: prev,
      difference: diff,
    };
  };

  const displaySnapshot = useMemo(() => {
    if (!snapshot || !canConvertUsd) return snapshot;

    return {
      ...snapshot,
      revenue: convertKpi(snapshot.revenue),
      quickbooksSalesRevenue: convertKpi(snapshot.quickbooksSalesRevenue),
      expenses: convertKpi(snapshot.expenses),
      operationalExpenses: convertKpi(snapshot.operationalExpenses),
      totalExpenses: convertKpi(snapshot.totalExpenses),
      profit: convertKpi(snapshot.profit),
      netCashFlow: convertKpi(snapshot.netCashFlow),
      cashOnHand: convertKpi(snapshot.cashOnHand),
      burnRate: convertKpi(snapshot.burnRate),
      payrollCost: convertKpi(snapshot.payrollCost),
      advanceExposure: convertKpi(snapshot.advanceExposure),
      commissionsPaid: convertKpi(snapshot.commissionsPaid),
      forecast: snapshot.forecast
        ? {
            forecast7Days: toDisplay(snapshot.forecast.forecast7Days) ?? 0,
            forecast15Days: toDisplay(snapshot.forecast.forecast15Days) ?? 0,
            forecast30Days: toDisplay(snapshot.forecast.forecast30Days) ?? 0,
          }
        : undefined,
      branchPerformance: (snapshot.branchPerformance || []).map((b) => ({
        ...b,
        revenue: toDisplay(b.revenue) ?? 0,
        expenses: toDisplay(b.expenses) ?? 0,
        payrollCost: toDisplay(b.payrollCost) ?? 0,
        nonPayrollExpenses: toDisplay(b.nonPayrollExpenses) ?? 0,
      })),
      departmentPerformance: (snapshot.departmentPerformance || []).map((d) => ({
        ...d,
        revenue: toDisplay(d.revenue) ?? 0,
        expenses: toDisplay(d.expenses) ?? 0,
        payrollCost: toDisplay(d.payrollCost) ?? 0,
        nonPayrollExpenses: toDisplay(d.nonPayrollExpenses) ?? 0,
      })),
      employeeScorecards: (snapshot.employeeScorecards || []).map((s: any) => ({
        ...s,
        baseSalary: toDisplay(s.baseSalary) ?? 0,
        commissions: toDisplay(s.commissions) ?? 0,
      })),
      historicalTrends: (snapshot.historicalTrends || []).map((t) => ({
        ...t,
        gross: toDisplay(t.gross) ?? 0,
        net: toDisplay(t.net) ?? 0,
      })),
      expenseBreakdown: (snapshot.expenseBreakdown || []).map((e) => ({
        ...e,
        value: toDisplay(e.value) ?? 0,
      })),
      payrollAggregates: snapshot.payrollAggregates
        ? {
            payrollPaid: toDisplay(snapshot.payrollAggregates.payrollPaid) ?? 0,
            commissionsPaid: toDisplay(snapshot.payrollAggregates.commissionsPaid) ?? 0,
            cnssContributions: toDisplay(snapshot.payrollAggregates.cnssContributions) ?? 0,
            cnsContributions: toDisplay(snapshot.payrollAggregates.cnsContributions) ?? 0,
            employerChargesSocials: toDisplay(snapshot.payrollAggregates.employerChargesSocials) ?? 0,
            totalEmploymentCost: toDisplay(snapshot.payrollAggregates.totalEmploymentCost) ?? 0,
          }
        : undefined,
    };
  }, [snapshot, canConvertUsd, usdToHtgRate]);

  const activeSnapshot = displaySnapshot;

  const expensesMetric = activeSnapshot?.totalExpenses || activeSnapshot?.expenses || activeSnapshot?.operationalExpenses;
  const netResultMetric = isCashBasis ? activeSnapshot?.netCashFlow : activeSnapshot?.profit;

  const resolveCanonicalCard = (
    overrideRawHtg: number | null | undefined,
    baseMetric?: any
  ) => {
    const baseCurrent = baseMetric?.currentValue ?? null;
    const currentValue =
      overrideRawHtg !== undefined && overrideRawHtg !== null
        ? (toDisplay(overrideRawHtg) ?? null)
        : baseCurrent;
    const previousValue: number | null = baseMetric?.previousValue ?? null;

    if (currentValue === null) {
      return {
        currentValue: null,
        previousValue,
        difference: null,
        percentage: null,
        trend: "STABLE" as const,
        direction: "NEUTRAL" as const,
        state: baseMetric?.state || ("NO_DATA" as const),
      };
    }

    const useBaseComparison =
      baseMetric &&
      typeof baseCurrent === "number" &&
      Math.abs(currentValue - baseCurrent) < 0.01;

    if (useBaseComparison) {
      return {
        currentValue,
        previousValue,
        difference: baseMetric.difference ?? null,
        percentage: baseMetric.differencePercentage ?? null,
        trend: baseMetric.trend || ("STABLE" as const),
        direction: baseMetric.direction || ("NEUTRAL" as const),
        state: baseMetric.state || (currentValue === 0 ? "VALID_ZERO" : "VALID_VALUE"),
      };
    }

    const difference =
      previousValue !== null ? Number((currentValue - previousValue).toFixed(2)) : null;
    const percentage =
      previousValue !== null
        ? previousValue !== 0
          ? Number((((currentValue - previousValue) / Math.abs(previousValue)) * 100).toFixed(1))
          : currentValue !== 0
            ? (currentValue > 0 ? 100 : -100)
            : 0
        : null;
    const trend =
      difference === null || Math.abs(difference) <= 0.01
        ? ("STABLE" as const)
        : difference > 0
          ? ("UP" as const)
          : ("DOWN" as const);
    const direction =
      trend === "UP" ? ("UP" as const) : trend === "DOWN" ? ("DOWN" as const) : ("NEUTRAL" as const);

    return {
      currentValue,
      previousValue,
      difference,
      percentage,
      trend,
      direction,
      state: currentValue === 0 ? ("VALID_ZERO" as const) : ("VALID_VALUE" as const),
    };
  };

  const revenueCard = useMemo(() => {
    const canonicalRaw = isCashBasis
      ? cashSnapshot?.cashIn?.total
      : accrualSnapshot?.revenueRecognized;
    return resolveCanonicalCard(canonicalRaw, activeSnapshot?.revenue);
  }, [isCashBasis, cashSnapshot?.cashIn?.total, accrualSnapshot?.revenueRecognized, activeSnapshot?.revenue, canConvertUsd, usdToHtgRate]);

  const expensesCard = useMemo(() => {
    const canonicalRaw = isCashBasis
      ? cashSnapshot?.cashOut?.total
      : accrualSnapshot?.expensesAccrued !== undefined
        ? (accrualSnapshot.expensesAccrued || 0) + (accrualSnapshot.payrollAccrued?.total || 0)
        : undefined;
    return resolveCanonicalCard(canonicalRaw, expensesMetric);
  }, [isCashBasis, cashSnapshot?.cashOut?.total, accrualSnapshot?.expensesAccrued, accrualSnapshot?.payrollAccrued?.total, expensesMetric, canConvertUsd, usdToHtgRate]);

  const netResultCard = useMemo(() => {
    // DEF-9B-02: In Cash basis, "Résultat de Trésorerie" strictly binds to canonical netCashFlow (never profit)
    const canonicalRaw = isCashBasis
      ? cashSnapshot?.netCashFlow
      : accrualSnapshot?.netIncome;
    return resolveCanonicalCard(canonicalRaw, netResultMetric);
  }, [isCashBasis, cashSnapshot?.netCashFlow, accrualSnapshot?.netIncome, netResultMetric, canConvertUsd, usdToHtgRate]);

  const effectiveRevenue = revenueCard.currentValue;
  const effectiveExpenses = expensesCard.currentValue;
  const effectiveNetResult = netResultCard.currentValue;
  const effectiveAttendanceRate = activeSnapshot?.attendanceRate?.currentValue ?? null;

  const revenueSparkline = useMemo(
    () => (activeSnapshot?.historicalTrends || []).map((t) => ({ value: t.gross })),
    [activeSnapshot?.historicalTrends]
  );
  const expensesSparkline = useMemo(
    () => (activeSnapshot?.historicalTrends || []).map((t) => ({ value: Math.max(0, Number((t.gross - t.net).toFixed(2))) })),
    [activeSnapshot?.historicalTrends]
  );
  const netSparkline = useMemo(
    () => (activeSnapshot?.historicalTrends || []).map((t) => ({ value: t.net })),
    [activeSnapshot?.historicalTrends]
  );
  const attendanceSparkline = useMemo(() => {
    const pts = (activeSnapshot?.historicalTrends || []).map((t) => ({ value: t.hours || 0 }));
    return pts.some((p) => p.value > 0) ? pts : [];
  }, [activeSnapshot?.historicalTrends]);

  const expenseStatus: "Healthy" | "Warning" | "Critical" = useMemo(() => {
    if (effectiveExpenses === null) return "Warning";
    if (effectiveRevenue !== null && effectiveRevenue > 0 && effectiveExpenses > effectiveRevenue) return "Critical";
    if (effectiveRevenue !== null && effectiveRevenue > 0 && effectiveExpenses > effectiveRevenue * 0.85) return "Warning";
    if (effectiveRevenue === 0 && effectiveExpenses > 0) return "Critical";
    return "Healthy";
  }, [effectiveExpenses, effectiveRevenue]);

  React.useEffect(() => {
    if (activeSnapshot) {
      console.debug("[ExecutiveIntelligenceCenter] Rendered snapshot metrics:", {
        generatedAt: activeSnapshot.generatedAt,
        period: activeSnapshot.period,
        accountingBasis,
        customRange: activeSnapshot.customRange,
        revenue: effectiveRevenue,
        expenses: effectiveExpenses,
        netResult: effectiveNetResult,
        payrollCost: activeSnapshot.payrollCost.currentValue,
        attendanceRate: effectiveAttendanceRate,
        activeStaff: activeSnapshot.activeStaff.currentValue,
      });
    }
  }, [activeSnapshot, accountingBasis, effectiveRevenue, effectiveExpenses, effectiveNetResult, effectiveAttendanceRate]);

  const isSocialTaxEnabled = useMemo(() => {
    return TaxPolicyEngine.isSocialTaxEnabled({ ...businessSettings, ...currentBusiness?.settings });
  }, [businessSettings, currentBusiness?.settings]);

  if (loading && !activeSnapshot) {
    return (
      <div className="flex flex-col items-center justify-center py-20 gap-3 text-slate-400">
        <RefreshCw className="w-8 h-8 text-emerald-400 animate-spin" />
        <span className="text-xs font-mono tracking-wider uppercase">Chargement des données exécutives SSOT...</span>
      </div>
    );
  }

  return (
    <div className="space-y-6 bg-slate-950/40 p-6 rounded-2xl border border-slate-800/80 shadow-2xl backdrop-blur-sm" id="executive-intelligence-center">
      {/* HEADER KPI GRID */}
      {activeSnapshot && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <SmartKPICard
            title={isCashBasis ? "Encaissements (Cash)" : "Chiffre d'Affaires Brut"}
            currentValue={revenueCard.currentValue}
            previousValue={revenueCard.previousValue}
            difference={revenueCard.difference}
            percentage={revenueCard.percentage}
            trend={revenueCard.trend}
            direction={revenueCard.direction}
            unit={activeCurrency}
            state={revenueCard.state}
            sparklineData={revenueSparkline}
            status={effectiveRevenue !== null && effectiveRevenue > 0 ? "Healthy" : "Warning"}
          />
          <SmartKPICard
            title={isCashBasis ? "Décaissements Totaux" : "Dépenses Totales"}
            currentValue={expensesCard.currentValue}
            previousValue={expensesCard.previousValue}
            difference={expensesCard.difference}
            percentage={expensesCard.percentage}
            trend={expensesCard.trend}
            direction={expensesCard.direction}
            unit={activeCurrency}
            state={expensesCard.state}
            sparklineData={expensesSparkline}
            status={expenseStatus}
          />
          <SmartKPICard
            title={isCashBasis ? "Résultat de Trésorerie" : "Bénéfice Net"}
            currentValue={netResultCard.currentValue}
            previousValue={netResultCard.previousValue}
            difference={netResultCard.difference}
            percentage={netResultCard.percentage}
            trend={netResultCard.trend}
            direction={netResultCard.direction}
            unit={activeCurrency}
            state={netResultCard.state}
            forecastValue={activeSnapshot.forecast?.forecast7Days ?? null}
            sparklineData={netSparkline}
            status={effectiveNetResult === null ? "Warning" : effectiveNetResult >= 0 ? "Healthy" : "Critical"}
          />
          <SmartKPICard
            title="Taux d'Assiduité"
            currentValue={effectiveAttendanceRate}
            previousValue={activeSnapshot.attendanceRate.previousValue}
            difference={activeSnapshot.attendanceRate.difference}
            percentage={activeSnapshot.attendanceRate.differencePercentage}
            trend={activeSnapshot.attendanceRate.trend}
            direction={activeSnapshot.attendanceRate.direction}
            unit="%"
            state={activeSnapshot.attendanceRate.state}
            sparklineData={attendanceSparkline}
            status={effectiveAttendanceRate !== null && effectiveAttendanceRate >= 75 ? "Healthy" : "Warning"}
          />
        </div>
      )}

      {/* ACTIONS & ALERTS GRID */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <ExecutiveActionsChecklist snapshot={activeSnapshot} currency={activeCurrency} />
        <ExecutiveAlertCenter snapshot={activeSnapshot} currency={activeCurrency} />
      </div>

      {/* AI CFO & HEALTH GAUGE */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6" id="executive-summary-bento-grid">
        <div className="lg:col-span-8">
          <ExecutiveAIAdvisor snapshot={activeSnapshot} currency={activeCurrency} accountingBasis={accountingBasis} />
        </div>
        <div className="lg:col-span-4">
          <ExecutiveHealthGauge snapshot={activeSnapshot} currency={activeCurrency} />
        </div>
      </div>

      {/* TREASURY, ATTENDANCE, PAYROLL */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <ExecutiveTreasury snapshot={activeSnapshot} currency={activeCurrency} accountingBasis={accountingBasis} />
        <ExecutiveAttendance snapshot={activeSnapshot} />
        <ExecutivePayroll
          snapshot={activeSnapshot}
          isSocialTaxEnabled={isSocialTaxEnabled}
          currency={activeCurrency}
          accountingBasis={accountingBasis}
        />
      </div>

      {/* CHARTS & LEADERBOARDS */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Financial Trajectory Chart */}
        <div className="lg:col-span-7 bg-slate-900/70 border border-slate-800/80 p-6 rounded-2xl flex flex-col justify-between shadow-lg">
          <div>
            <div className="flex justify-between items-center mb-1">
              <span className="text-xs font-bold uppercase text-slate-200 tracking-wider block font-mono">
                Trajectoire Financière & Rentabilité (SSOT)
              </span>
              <span className="text-[10px] font-mono text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
                {isCashBasis ? "Encaissements vs Résultat Net" : "Chiffre d'Affaires vs Profit Net"}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mb-4">
              Évolution chronologique des revenus réels et des marges nettes déduites des coûts d'exploitation ({accountingBasis}).
            </p>

            <div className="h-64 w-full">
              <SafeChartContainer height="100%" minHeight={256}>
                <AreaChart
                  data={activeSnapshot?.historicalTrends || []}
                  margin={{ top: 10, right: 15, left: -5, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="colorGross" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#10b981" stopOpacity={0.35} />
                      <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="colorNet" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#06b6d4" stopOpacity={0.35} />
                      <stop offset="95%" stopColor="#06b6d4" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                  <XAxis dataKey="label" stroke="#64748b" style={{ fontSize: "10px" }} />
                  <YAxis
                    stroke="#64748b"
                    style={{ fontSize: "10px" }}
                    tickFormatter={(val) => `${(val / 1000).toFixed(0)}k`}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "#0f172a",
                      borderColor: "#334155",
                      borderRadius: "8px",
                      fontSize: "11px",
                    }}
                    formatter={(value: any, name: any) => [
                      `${Number(value).toLocaleString()} ${activeCurrency}`,
                      name === "gross" || name === "Gross Revenue"
                        ? (isCashBasis ? "Encaissements" : "Chiffre d'Affaires")
                        : (isCashBasis ? "Résultat de Trésorerie" : "Bénéfice Net"),
                    ]}
                  />
                  <Legend
                    wrapperStyle={{ fontSize: "11px", paddingTop: "8px" }}
                    formatter={(value) =>
                      value === "gross" || value === "Gross Revenue"
                        ? (isCashBasis ? "Encaissements (Cash)" : "Chiffre d'Affaires Brut")
                        : (isCashBasis ? "Résultat Net (Cash)" : "Bénéfice Net")
                    }
                  />
                  <Area
                    type="monotone"
                    dataKey="gross"
                    name="Gross Revenue"
                    stroke="#10b981"
                    fillOpacity={1}
                    fill="url(#colorGross)"
                    strokeWidth={2.5}
                  />
                  <Area
                    type="monotone"
                    dataKey="net"
                    name="Net Profit"
                    stroke="#06b6d4"
                    fillOpacity={1}
                    fill="url(#colorNet)"
                    strokeWidth={2.5}
                  />
                </AreaChart>
              </SafeChartContainer>
            </div>
          </div>
        </div>

        {/* Staff Leaderboard */}
        <div className="lg:col-span-5">
          <ExecutiveStaffLeaderboard
            snapshot={activeSnapshot}
            employees={employees}
            branches={branches}
            currency={activeCurrency}
          />
        </div>
      </div>

      {/* BRANCH REVENUE & DEPARTMENT EXPENSES */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <ExecutiveBranchRevenue snapshot={activeSnapshot} currency={activeCurrency} />
        <ExecutiveDepartmentExpenses
          snapshot={activeSnapshot}
          currency={activeCurrency}
          accountingBasis={accountingBasis}
        />
      </div>
    </div>
  );
};
