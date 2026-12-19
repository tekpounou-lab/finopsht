import { useState, useEffect, useMemo, useCallback } from "react";
import { Employee, LedgerTransaction, PayrollRecord, AttendanceRecord, Branch, Department, Business, ForensicLog, Role } from "../../../types";
import {
  toDateOnly,
  matchesDateFilter,
  resolveAnalyticsTxDate,
  resolveAnalyticsAttendanceDate,
  resolveAnalyticsPayrollDate,
} from "../../../utils/dateNormalization";
import { useBusinessContext } from "../../../contexts/BusinessContext";
import { CurrencyRateRepository } from "../../../repositories/CurrencyRateRepository";
import { useAnalytics } from "../../../domains/analytics/context/AnalyticsContext";
import { useExecutiveFilters } from "../../../domains/analytics/context/ExecutiveFilterContext";
import {
  resolveTenantDisplayCurrency,
  resolveDashboardCurrencyState,
  convertHtgToDisplay,
  formatDashboardMoney,
  formatAlreadyConvertedMoney,
  resolveHeadcountBreakdown,
} from "../../../domains/analytics/utils/dashboardFinancialIntegrity";
import { AnalyticsEngine, isTreasuryAccount, resolveEmployeeContractualHours } from "../../../domains/analytics/services/AnalyticsEngine";
import { RankMetricType, resolveScopedBranchId } from "./useBIUIState";
import { EnrichedDepartmentMetric, EnrichedBranchMetric, EmployeeScorecard, PayrollAggregates } from "../types";
import { MetricSemanticState } from "../../../domains/analytics/types";
import { filterOperationalEmployees } from "../../../services/workforce/EmployeeEligibilityService";
import { useDeepCompareMemo } from "../../../hooks/useDeepCompareMemo";
import { TaxPolicyEngine } from "../../../services/payroll/TaxPolicyEngine";
import { Shift } from "../../../components/planning/types";
import { Phase6CReconciliationEngine } from "../../../domains/analytics/services/Phase6CReconciliationEngine";
import { Phase6CKPIDataset } from "../../../domains/analytics/types/phase6c";
import { Phase6DForecastingEngine } from "../../../domains/analytics/services/Phase6DForecastingEngine";
import { Phase6DForecastDataset } from "../../../domains/analytics/types/phase6d";
import { Phase7LaborEconomicsEngine } from "../../../domains/analytics/services/Phase7LaborEconomicsEngine";
import { Phase7Dataset } from "../../../domains/analytics/types/phase7";
import { NormalizedAmountResolver, NormalizationContext } from "../../../domains/analytics/utils/NormalizedAmountResolver";
import { AnalyticsPeriod } from "../../../domains/analytics/types";

interface UseBIDataAggregationParams {
  currentBusiness?: Business;
  currentRole?: Role;
  currentBranch?: Branch | null;
  employees: Employee[];
  ledgerTransactions: LedgerTransaction[];
  payrollRecords: PayrollRecord[];
  attendanceRecords: AttendanceRecord[];
  shifts?: Shift[];
  branches: Branch[];
  departments: Department[];
  forensicLogs?: ForensicLog[];
  selectedBranchId: string;
  selectedDeptId: string;
  selectedEmployeeId?: string;
  selectedTxType?: string;
  selectedAttendanceStatus?: string;
  selectedPaymentModel?: string;
  startDate: string;
  endDate: string;
  rankBy?: RankMetricType;
  employeeRankMetric?: RankMetricType;
  language: "fr" | "ht" | "en";
  isSimplifiedMode?: boolean;
  accountingBasis?: "CASH" | "ACCRUAL";
}

export function useBIDataAggregation({
  currentBusiness,
  currentRole,
  currentBranch,
  employees,
  ledgerTransactions,
  payrollRecords,
  attendanceRecords,
  shifts = [],
  branches = [],
  departments = [],
  selectedBranchId: rawSelectedBranchId,
  selectedDeptId,
  selectedEmployeeId = "ALL",
  selectedTxType = "ALL",
  selectedAttendanceStatus = "ALL",
  selectedPaymentModel = "ALL",
  startDate,
  endDate,
  rankBy,
  employeeRankMetric,
  language,
  isSimplifiedMode = false,
  accountingBasis,
}: UseBIDataAggregationParams) {
  const selectedBranchId = resolveScopedBranchId(rawSelectedBranchId, currentRole, currentBranch);
  const effectiveAccountingBasis: "CASH" | "ACCRUAL" = accountingBasis || (isSimplifiedMode ? "CASH" : "ACCRUAL");
  const isCashBasis = effectiveAccountingBasis === "CASH";
  const { snapshot, loading, status, contracts: ctxContracts } = useAnalytics();
  const { filters: execFilters, syncTenantCurrency } = useExecutiveFilters();
  const { businessSettings, attendanceRules, employeeContracts, payrollCycles, departmentActivities, invoices } = useBusinessContext() as any;
  const [usdToHtgRate, setUsdToHtgRate] = useState<number | null>(null);
  const [isExchangeRateFallback, setIsExchangeRateFallback] = useState<boolean>(true);
  const [normalizationContext, setNormalizationContext] = useState<NormalizationContext>({});

  // Sync default display currency from tenant configuration once per tenant (without mutating tenant data)
  useEffect(() => {
    if (!currentBusiness?.id) return;
    syncTenantCurrency(currentBusiness.id, resolveTenantDisplayCurrency(currentBusiness));
  }, [currentBusiness?.id, currentBusiness?.currency, currentBusiness?.settings?.currency, syncTenantCurrency]);

  const currencyState = useMemo(
    () => resolveDashboardCurrencyState(execFilters.currency, usdToHtgRate, isExchangeRateFallback),
    [execFilters.currency, usdToHtgRate, isExchangeRateFallback]
  );
  const selectedCurrency = currencyState.effectiveCurrency;

  const normalizationStartDate = useMemo(() => {
    if (!startDate) return "";
    // Fetch rates from one month before current period to cover previous period comparison
    const s = new Date(startDate);
    s.setMonth(s.getMonth() - 1);
    return s.toISOString().split("T")[0];
  }, [startDate]);

  const isSocialTaxEnabled = useMemo(() => {
    return TaxPolicyEngine.isSocialTaxEnabled({ ...businessSettings, ...currentBusiness?.settings });
  }, [businessSettings, currentBusiness]);

  useEffect(() => {
    let active = true;
    const fetchRate = async () => {
      if (!currentBusiness?.id) return;
      try {
        const rate = await CurrencyRateRepository.getLatestRate(currentBusiness.id, "USD", "HTG");
        if (active && rate && Number.isFinite(rate) && rate > 0) {
          setUsdToHtgRate(rate);
          setIsExchangeRateFallback(false);
        } else if (active) {
          setUsdToHtgRate(null);
          setIsExchangeRateFallback(true);
        }
      } catch (err) {
        if (active) {
          setUsdToHtgRate(null);
          setIsExchangeRateFallback(true);
        }
        console.warn("Failed to fetch latest exchange rate:", err);
      }
    };
    fetchRate();
    return () => {
      active = false;
    };
  }, [currentBusiness?.id]);

  useEffect(() => {
    let active = true;
    setNormalizationContext({});
    const fetchGrids = async () => {
      if (!currentBusiness?.id) return;
      try {
        const normStart = normalizationStartDate || "2020-01-01";
        const normEnd = endDate || new Date().toISOString().split("T")[0];
        const grids = await CurrencyRateRepository.getRatesForPeriod(currentBusiness.id, normStart, normEnd);
        if (active) {
          setNormalizationContext(grids);
        }
      } catch (err) {
        console.warn("Failed to fetch historical rate grids:", err);
      }
    };
    fetchGrids();
    return () => {
      active = false;
    };
  }, [currentBusiness?.id, normalizationStartDate, endDate]);

  // Operational Employees Filtering
  const operationalEmployees = useMemo(() => {
    return filterOperationalEmployees(employees || [], currentBusiness?.id);
  }, [employees, currentBusiness?.id]);

  const mergedBusinessSettings = useMemo(() => {
    const resolvedWorkingDays =
      (Array.isArray(currentBusiness?.settings?.workingDays) && currentBusiness.settings.workingDays.length > 0
        ? currentBusiness.settings.workingDays
        : Array.isArray(businessSettings?.workingDays) && businessSettings.workingDays.length > 0
          ? businessSettings.workingDays
          : Array.isArray(attendanceRules?.workingDays) && attendanceRules.workingDays.length > 0
            ? attendanceRules.workingDays
            : undefined);

    const resolvedStandardHoursPerDay =
      currentBusiness?.settings?.standardHoursPerDay ??
      businessSettings?.standardHoursPerDay ??
      attendanceRules?.standardHoursPerDay;

    return {
      ...businessSettings,
      ...currentBusiness?.settings,
      ...(attendanceRules ? { attendanceRules } : {}),
      ...(resolvedWorkingDays ? { workingDays: resolvedWorkingDays } : {}),
      ...(typeof resolvedStandardHoursPerDay === "number" && resolvedStandardHoursPerDay > 0
        ? { standardHoursPerDay: resolvedStandardHoursPerDay }
        : {}),
    };
  }, [attendanceRules, businessSettings, currentBusiness?.settings]);

  const empBranchMap = useMemo(() => {
    const map = new Map<string, string>();
    (employees || []).forEach((e) => {
      const branchVal = e.branchId || (e as any).branch_id || "";
      if (e.id) map.set(e.id, branchVal);
      if ((e as any).firebase_uid) map.set(String((e as any).firebase_uid), branchVal);
      if ((e as any).uid) map.set(String((e as any).uid), branchVal);
    });
    return map;
  }, [employees]);

  const empDeptMap = useMemo(() => {
    const map = new Map<string, string>();
    (employees || []).forEach((e) => {
      const deptVal = e.departmentId || (e as any).department_id || "";
      if (e.id) map.set(e.id, deptVal);
      if ((e as any).firebase_uid) map.set(String((e as any).firebase_uid), deptVal);
      if ((e as any).uid) map.set(String((e as any).uid), deptVal);
    });
    return map;
  }, [employees]);

  const scopedTx = useMemo(() => {
    if (!currentBusiness?.id) return [];
    return ledgerTransactions.filter((tx) => {
      const txBizId = tx.business_id || (tx as any).businessId;
      if (txBizId && txBizId !== currentBusiness.id) return false;
      const txStatus = String(tx.status || "").toUpperCase();
      if (txStatus === "REVERSED" || txStatus === "VOID" || txStatus === "CANCELLED") return false;

      // ANO-BI-01: In Cash-Basis (accountingBasis === "CASH"), strictly require effective settled cash movements.
      // Pure accounting accruals (status POSTED without treasury leg or cash settlement) are strictly excluded.
      if (isCashBasis) {
        if (["PENDING", "DRAFT", "REOPENED", "VOID", "VOIDED", "CANCELLED", "REVERSED"].includes(txStatus)) {
          return false;
        }

        const isExplicitlySettled =
          tx.isSettled === true ||
          (tx as any).is_settled === true ||
          ["PAID", "SETTLED", "CLEARED", "SUCCESS", "CONFIRMED", "EXECUTED"].includes(txStatus);

        const isTillOrCashPhysical = Boolean(tx.till_id || tx.till_session_id || (tx as any).tillSessionId);

        const debitAcc = tx.debit_account || (tx as any).debitAccount;
        const creditAcc = tx.credit_account || (tx as any).creditAccount;
        const touchesTreasury = isTreasuryAccount(debitAcc) || isTreasuryAccount(creditAcc);

        const pMethod = ((tx.paymentMethod || (tx as any).payment_method || "") as string).trim().toUpperCase();
        const isNonCashMethod = pMethod === "NON_CASH" || (tx as any).isNonCash === true;
        const isCashMethod = ["CASH", "BANK", "BANK_TRANSFER", "MONCASH", "NATCASH", "CARD", "WIRE", "CHECK"].includes(pMethod);

        if (isNonCashMethod) {
          return false;
        }

        const isCashMovement =
          isExplicitlySettled ||
          isTillOrCashPhysical ||
          (touchesTreasury && isCashMethod) ||
          (touchesTreasury && !debitAcc?.startsWith("12") && !creditAcc?.startsWith("20"));

        if (!isCashMovement) {
          return false;
        }
      }

      const txEmpId = tx.employeeId || (tx as any).employee_id;
      const txBranch = tx.branchId || (tx as any).branch_id || (tx as any).cost_center_id || (txEmpId ? empBranchMap.get(txEmpId) : undefined);
      const txBranchName = (tx as any).branchName || (tx as any).branch_name || (tx as any).branch;

      // ANO-BI-02: Strict branch filtering - exclude untagged records when a specific branch is selected
      if (selectedBranchId !== "ALL") {
        if (!txBranch && !txBranchName) {
          return false;
        }
        const selectedBranchObj = (branches || []).find((b) => b.id === selectedBranchId || b.name === selectedBranchId);
        const matchesBranch = txBranch === selectedBranchId || 
          (selectedBranchObj && (txBranch === selectedBranchObj.id || txBranchName === selectedBranchObj.name || txBranchName === selectedBranchObj.code));
        if (!matchesBranch) return false;
      }

      const txDept = tx.departmentId || (tx as any).department_id || (tx as any).department || (txEmpId ? empDeptMap.get(txEmpId) : undefined);
      const txDeptName = (tx as any).departmentName || (tx as any).department_name;

      // ANO-BI-02: Strict department filtering - exclude untagged records when a specific department is selected
      if (selectedDeptId !== "ALL") {
        if (!txDept && !txDeptName) {
          return false;
        }
        const selectedDeptObj = (departments || []).find((d) => d.id === selectedDeptId || d.name === selectedDeptId);
        const matchesDept = txDept === selectedDeptId || 
          (selectedDeptObj && (txDept === selectedDeptObj.id || txDeptName === selectedDeptObj.name || txDeptName === selectedDeptObj.code));
        if (!matchesDept) return false;
      }

      if (selectedEmployeeId !== "ALL" && txEmpId !== selectedEmployeeId) return false;
      if (selectedTxType !== "ALL" && tx.type !== selectedTxType && (tx as any).category !== selectedTxType) return false;
      return true;
    });
  }, [ledgerTransactions, currentBusiness?.id, selectedBranchId, selectedDeptId, selectedEmployeeId, selectedTxType, isCashBasis, empBranchMap, empDeptMap, branches, departments]);

  const filteredTx = useMemo(() => {
    return scopedTx.filter((tx) => {
      const txDate = resolveAnalyticsTxDate(tx, isCashBasis);
      return matchesDateFilter(txDate, startDate, endDate);
    });
  }, [scopedTx, startDate, endDate, isCashBasis]);

  const normalizeDateStr = (rawDate: any): string => {
    if (!rawDate) return "";
    let str = "";
    if (typeof rawDate === "string") {
      str = rawDate.trim().split("T")[0];
    } else if (typeof rawDate === "number") {
      str = new Date(rawDate).toISOString().split("T")[0];
    } else if (rawDate instanceof Date) {
      str = rawDate.toISOString().split("T")[0];
    } else if (rawDate?.toDate && typeof rawDate.toDate === "function") {
      str = rawDate.toDate().toISOString().split("T")[0];
    } else if (rawDate?.seconds) {
      str = new Date(rawDate.seconds * 1000).toISOString().split("T")[0];
    } else {
      str = String(rawDate).split("T")[0];
    }

    if (!str) return "";

    if (str.includes("/")) {
      const parts = str.split("/");
      if (parts.length === 3) {
        if (parts[0].length === 4) {
          return `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
        } else {
          return `${parts[2]}-${parts[1].padStart(2, "0")}-${parts[0].padStart(2, "0")}`;
        }
      }
    } else if (str.includes("-")) {
      const parts = str.split("-");
      if (parts.length === 3) {
        if (parts[0].length !== 4 && parts[2].length === 4) {
          return `${parts[2]}-${parts[1].padStart(2, "0")}-${parts[0].padStart(2, "0")}`;
        }
      }
    }
    return str;
  };

  const getAttendanceDate = (a: any): string => {
    if (!a) return "";
    const raw =
      a.date ||
      a.date_str ||
      a.dateStr ||
      a.work_date ||
      a.workDate ||
      a.checkInDate ||
      a.checkIn?.deviceDate ||
      a.created_at ||
      a.createdAt ||
      a.timestamp ||
      a.checkIn?.timestamp ||
      a.checkIn ||
      a.check_in ||
      a.checkInTime ||
      a.check_in_time;
    return normalizeDateStr(raw);
  };

  const getHours = (a: any): number => {
    if (!a) return 0;
    const st = String(a.status || "").toUpperCase();
    if (st === "ABSENT" || st === "CANCELLED" || st === "VOID" || st === "REJECTED") {
      return 0;
    }
    if (typeof a.realHours === "number" && !isNaN(a.realHours) && a.realHours > 0) return a.realHours;
    if (typeof a.hoursWorked === "number" && !isNaN(a.hoursWorked) && a.hoursWorked > 0) return a.hoursWorked;
    if (typeof a.hours_worked === "number" && !isNaN(a.hours_worked) && a.hours_worked > 0) return a.hours_worked;
    if (typeof a.totalHours === "number" && !isNaN(a.totalHours) && a.totalHours > 0) return a.totalHours;
    if (typeof a.workedHours === "number" && !isNaN(a.workedHours) && a.workedHours > 0) return a.workedHours;
    if (typeof a.totalMinutes === "number" && !isNaN(a.totalMinutes) && a.totalMinutes > 0) return Number((a.totalMinutes / 60).toFixed(2));
    
    const rawIn = a.checkIn || a.check_in || a.checkInTime || a.check_in_time;
    const rawOut = a.checkOut || a.check_out || a.checkOutTime || a.check_out_time;

    if (rawIn && rawOut) {
      const dIn = new Date(rawIn);
      const dOut = new Date(rawOut);
      if (!isNaN(dIn.getTime()) && !isNaN(dOut.getTime()) && dOut > dIn) {
        const diffMs = dOut.getTime() - dIn.getTime();
        const hrs = diffMs / 3600000;
        if (hrs > 0 && hrs <= 24) return Number(hrs.toFixed(2));
      }

      const strIn = typeof rawIn === "string" ? rawIn.split("T").pop() || "" : "";
      const strOut = typeof rawOut === "string" ? rawOut.split("T").pop() || "" : "";
      if (strIn.includes(":") && strOut.includes(":")) {
        const [h1, m1] = strIn.split(":").map(Number);
        const [h2, m2] = strOut.split(":").map(Number);
        if (!isNaN(h1) && !isNaN(h2)) {
          const mins1 = h1 * 60 + (m1 || 0);
          const mins2 = h2 * 60 + (m2 || 0);
          if (mins2 > mins1) return Number(((mins2 - mins1) / 60).toFixed(2));
        }
      }
    }

    if (typeof a.plannedHours === "number" && a.plannedHours > 0) return a.plannedHours;
    const emp = (employees || []).find(
      (e) =>
        e.id === a.employeeId ||
        e.id === (a as any).employee_id ||
        ((a as any).employeeUid && ((e as any).firebase_uid === (a as any).employeeUid || (e as any).uid === (a as any).employeeUid))
    );
    if (emp) {
      const res = resolveEmployeeContractualHours(emp, undefined, mergedBusinessSettings);
      if (res.dailyHours && res.dailyHours > 0) return res.dailyHours;
    }

    return 0;
  };

  const scopedAttendance = useMemo(() => {
    if (!currentBusiness?.id) return [];
    const selectedBranchObj =
      selectedBranchId !== "ALL"
        ? (branches || []).find((b) => b.id === selectedBranchId || b.name === selectedBranchId)
        : undefined;
    const selectedDeptObj =
      selectedDeptId !== "ALL"
        ? (departments || []).find((d) => d.id === selectedDeptId || d.name === selectedDeptId)
        : undefined;

    return attendanceRecords.filter((rec) => {
      const recBizId = rec.business_id || (rec as any).businessId;
      if (recBizId && recBizId !== currentBusiness.id) return false;

      const rEmp = rec.employeeId || (rec as any).employee_id || (rec as any).employeeUid || (rec as any).employee_uid;
      const rBranch = rec.branchId || (rec as any).branch_id || (rEmp ? empBranchMap.get(String(rEmp)) : undefined);
      if (selectedBranchId !== "ALL") {
        const matchesBranch =
          rBranch === selectedBranchId ||
          (selectedBranchObj &&
            (rBranch === selectedBranchObj.id || rBranch === selectedBranchObj.name || rBranch === selectedBranchObj.code));
        if (!matchesBranch) return false;
      }

      const rDept = rec.departmentId || (rec as any).department_id || (rEmp ? empDeptMap.get(String(rEmp)) : undefined);
      if (selectedDeptId !== "ALL") {
        const matchesDept =
          rDept === selectedDeptId ||
          (selectedDeptObj &&
            (rDept === selectedDeptObj.id || rDept === selectedDeptObj.name || rDept === selectedDeptObj.code));
        if (!matchesDept) return false;
      }

      if (selectedEmployeeId !== "ALL") {
        const selectedEmpObj = (employees || []).find((e) => e.id === selectedEmployeeId);
        const matchesEmp =
          rEmp === selectedEmployeeId ||
          (selectedEmpObj &&
            (rEmp === (selectedEmpObj as any).firebase_uid || rEmp === (selectedEmpObj as any).uid));
        if (!matchesEmp) return false;
      }

      if (selectedAttendanceStatus !== "ALL" && rec.status !== selectedAttendanceStatus) return false;
      return true;
    });
  }, [attendanceRecords, currentBusiness?.id, selectedBranchId, selectedDeptId, selectedEmployeeId, empDeptMap, empBranchMap, selectedAttendanceStatus, branches, departments, employees]);

  const filteredAttendance = useMemo(() => {
    return scopedAttendance.filter((rec) => {
      const dateStr = resolveAnalyticsAttendanceDate(rec);
      return matchesDateFilter(dateStr, startDate, endDate);
    });
  }, [scopedAttendance, startDate, endDate]);

  const cycleMap = useMemo(() => {
    const map = new Map<string, any>();
    (payrollCycles || []).forEach((c: any) => {
      if (c?.id) map.set(c.id, c);
    });
    return map;
  }, [payrollCycles]);

  const scopedPayrolls = useMemo(() => {
    if (!currentBusiness?.id) return [];
    return (payrollRecords || []).filter((rec) => {
      const recBizId = rec.business_id || (rec as any).businessId;
      if (recBizId && recBizId !== currentBusiness.id) return false;
      if (rec.isExcluded) return false;

      const pStatus = String(rec.status || "").toUpperCase();
      if (pStatus === "CANCELLED" || pStatus === "VOID" || pStatus === "REJECTED") return false;
      if (isCashBasis && !AnalyticsEngine.isPayrollCashDisbursed(rec, cycleMap)) return false;

      const rEmpId = rec.employeeId || rec.employee_id;
      const emp = (employees || []).find((e) => String(e.id) === String(rEmpId));
      const rBranch = rec.branch_id || (rec as any).branchId || emp?.branchId || (emp as any)?.branch_id || (rEmpId ? empBranchMap.get(rEmpId) : undefined);
      const rDept = rec.department_id || (rec as any).departmentId || emp?.departmentId || (emp as any)?.department_id || (rEmpId ? empDeptMap.get(rEmpId) : undefined);

      if (selectedBranchId !== "ALL" && (!rBranch || rBranch !== selectedBranchId)) return false;
      if (selectedDeptId !== "ALL" && (!rDept || rDept !== selectedDeptId)) return false;
      if (selectedEmployeeId !== "ALL" && rEmpId !== selectedEmployeeId) return false;

      return true;
    });
  }, [payrollRecords, employees, currentBusiness?.id, selectedBranchId, selectedDeptId, selectedEmployeeId, isCashBasis, cycleMap, empBranchMap, empDeptMap]);

  const scopedInvoices = useMemo(() => {
    if (!currentBusiness?.id) return [];
    return (invoices || []).filter((inv: any) => {
      const iBizId = inv.business_id || inv.businessId;
      if (iBizId && iBizId !== currentBusiness.id) return false;
      const iEmpId = inv.employeeId || inv.employee_id || inv.assignedTo;
      const iBranch = inv.branchId || inv.branch_id || inv.cost_center_id || (iEmpId ? empBranchMap.get(iEmpId) : undefined);
      const iDept = inv.departmentId || inv.department_id || (iEmpId ? empDeptMap.get(iEmpId) : undefined);

      if (selectedBranchId !== "ALL" && (!iBranch || iBranch !== selectedBranchId)) return false;
      if (selectedDeptId !== "ALL" && (!iDept || iDept !== selectedDeptId)) return false;
      if (selectedEmployeeId !== "ALL" && (!iEmpId || iEmpId !== selectedEmployeeId)) return false;
      if (selectedTxType && selectedTxType !== "ALL" && selectedTxType !== "INCOME") return false;
      return true;
    });
  }, [invoices, currentBusiness?.id, selectedBranchId, selectedDeptId, selectedEmployeeId, selectedTxType, empBranchMap, empDeptMap]);

  const filteredPayrolls = useMemo(() => {
    return scopedPayrolls.filter((rec) => {
      const pDate = resolveAnalyticsPayrollDate(rec, isCashBasis);
      return matchesDateFilter(pDate, startDate, endDate);
    });
  }, [scopedPayrolls, startDate, endDate, isCashBasis]);

  const filteredEmployees = useMemo(() => {
    return operationalEmployees.filter((emp) => {
      // 1. Check suspended or inactive status
      const status = (emp.status || "").toString().toUpperCase();
      if (status === "SUSPENDED" || status === "SUSPENDU" || status === "INACTIVE" || status === "INACTIF" || emp.isActive === false || (emp as any).isActive === "false") {
        return false;
      }

      const empBranch = emp.branchId || (emp as any).branch_id;
      const empDept = emp.departmentId || (emp as any).department_id;

      if (selectedBranchId !== "ALL" && (!empBranch || empBranch !== selectedBranchId)) return false;
      if (selectedDeptId !== "ALL" && (!empDept || empDept !== selectedDeptId)) return false;
      if (selectedEmployeeId !== "ALL" && emp.id !== selectedEmployeeId) return false;
      if (selectedPaymentModel !== "ALL" && emp.paymentModel !== selectedPaymentModel) return false;

      return true;
    });
  }, [
    operationalEmployees,
    selectedBranchId,
    selectedDeptId,
    selectedEmployeeId,
    selectedPaymentModel,
  ]);

  const formatCurrencyValue = useCallback(
    (valInHtg: number) => formatDashboardMoney(valInHtg, currencyState),
    [currencyState]
  );

  const formatValueDirectly = useCallback(
    (val: number) => formatAlreadyConvertedMoney(val, currencyState.effectiveCurrency),
    [currencyState.effectiveCurrency]
  );

  // Centralized Snapshot Data with dynamic filter evaluation
  const biSnapshot = snapshot;
  const isFiltered = useDeepCompareMemo(() => Boolean(
    (selectedBranchId && selectedBranchId !== "ALL") ||
    (selectedDeptId && selectedDeptId !== "ALL") ||
    startDate ||
    endDate ||
    (selectedTxType && selectedTxType !== "ALL") ||
    (selectedPaymentModel && selectedPaymentModel !== "ALL") ||
    (selectedAttendanceStatus && selectedAttendanceStatus !== "ALL")
  ), [selectedBranchId, selectedDeptId, startDate, endDate, selectedTxType, selectedPaymentModel, selectedAttendanceStatus]);

  // Canonical SSOT Snapshot Calculation for Filtered State (uses non-date-clipped scoped collections so trends, cumulative cashOnHand & proration match AnalyticsContext)
  const resolvedContracts = (ctxContracts && ctxContracts.length > 0) ? ctxContracts : (employeeContracts || []);
  const computedSnapshot = useMemo(() => {
    if (!currentBusiness?.id) return null;
    return AnalyticsEngine.generateSnapshot({
      period: "CUSTOM",
      customRange: { startDate: startDate ?? "", endDate: endDate ?? "" },
      employees: filteredEmployees,
      transactions: scopedTx,
      attendanceLogs: scopedAttendance,
      payrollRecords: scopedPayrolls,
      branches,
      departments,
      contracts: resolvedContracts,
      payrollCycles: payrollCycles || [],
      activities: departmentActivities || [],
      invoices: scopedInvoices,
      businessId: currentBusiness.id,
      language: language as "fr" | "ht" | "en",
      businessSettings: mergedBusinessSettings,
      accountingMode: effectiveAccountingBasis,
      normalizationContext
    });
  }, [
    currentBusiness?.id,
    mergedBusinessSettings,
    startDate,
    endDate,
    language,
    filteredEmployees,
    scopedTx,
    scopedAttendance,
    scopedPayrolls,
    scopedInvoices,
    branches,
    departments,
    resolvedContracts,
    payrollCycles,
    departmentActivities,
    effectiveAccountingBasis,
    normalizationContext
  ]);

  const effectiveSnapshot = computedSnapshot || biSnapshot;

  console.debug(`[PIC] [useBIDataAggregation] Aggregating dataset (isFiltered: ${isFiltered}):`, {
    selectedBranchId,
    selectedDeptId,
    startDate,
    endDate,
    filteredEmployeesCount: filteredEmployees.length,
    filteredTxCount: filteredTx.length,
    filteredAttendanceCount: filteredAttendance.length,
    filteredPayrollsCount: filteredPayrolls.length,
  });

  const getTxAmount = (t: any): number => {
    if (!t) return 0;
    let rawAmt = 0;
    let isAlreadyHtg = false;
    if (typeof t.amount === "number" && !isNaN(t.amount) && t.amount !== 0) rawAmt = Math.abs(t.amount);
    else if (typeof t.amount_htg === "number" && !isNaN(t.amount_htg) && t.amount_htg !== 0) {
      rawAmt = Math.abs(t.amount_htg);
      isAlreadyHtg = true;
    } else if (typeof t.amountHtg === "number" && !isNaN(t.amountHtg) && t.amountHtg !== 0) {
      rawAmt = Math.abs(t.amountHtg);
      isAlreadyHtg = true;
    } else if (typeof t.amount_cents === "number" && !isNaN(t.amount_cents) && t.amount_cents !== 0) rawAmt = Math.abs(t.amount_cents) / 100;
    else if (typeof t.amountCents === "number" && !isNaN(t.amountCents) && t.amountCents !== 0) rawAmt = Math.abs(t.amountCents) / 100;
    else if (typeof t.total === "number" && !isNaN(t.total) && t.total !== 0) rawAmt = Math.abs(t.total);
    else if (typeof t.credit === "number" && t.credit > 0) rawAmt = t.credit;
    else if (typeof t.debit === "number" && t.debit > 0) rawAmt = t.debit;
    else if (typeof t.credit_cents === "number" && t.credit_cents > 0) rawAmt = t.credit_cents / 100;
    else if (typeof t.debit_cents === "number" && t.debit_cents > 0) rawAmt = t.debit_cents / 100;

    if (rawAmt > 0 && !isAlreadyHtg) {
      const txCurrency = String(t.currency || t.currency_code || t.currencyCode || "HTG").toUpperCase();
      if (txCurrency !== "HTG") {
        const txDate = resolveAnalyticsTxDate(t, isCashBasis);
        const explicitRate = t.exchange_rate ?? t.exchangeRate;
        return NormalizedAmountResolver.resolveToHTG(rawAmt, txCurrency, txDate, normalizationContext, "BRH", explicitRate);
      }
    }
    return rawAmt;
  };

  // Payroll Aggregates calculated early as a source of truth
  const payrollAggregates: PayrollAggregates = useMemo(() => {
    if (effectiveSnapshot?.payrollAggregates) {
      return effectiveSnapshot.payrollAggregates;
    }
    const records = filteredPayrolls;
    const totalGross = records.reduce((sum, p: any) => sum + (p.grossSalary || (p.gross_salary_cents ? p.gross_salary_cents / 100 : 0) || p.gross || (p.baseSalary || 0)), 0);
    const totalNet = records.reduce((sum, p: any) => sum + (p.netPay || (p.net_salary_cents ? p.net_salary_cents / 100 : 0) || p.finalPayout || 0), 0);
    const totalCommissions = records.reduce((sum, p: any) => sum + (p.commissions || (p.commission_cents ? p.commission_cents / 100 : 0) || p.commissionsHTG || 0), 0);
    const totalOvertime = records.reduce((sum, p: any) => sum + (p.overtimePay || (p.overtime_cents ? p.overtime_cents / 100 : 0) || p.overtime || 0), 0);
    const totalLate = records.reduce((sum, p: any) => sum + (p.latePenalty || (p.late_penalties_cents ? p.late_penalties_cents / 100 : 0) || (p.latePenaltiesHtg || 0) || 0), 0);
    const totalAbsence = records.reduce((sum, p: any) => sum + (p.absencePenalty || (p.absence_penalty_cents ? p.absence_penalty_cents / 100 : 0) || 0), 0);
    
    let totalCnss = 0;
    let totalCns = 0;
    let employerCharges = 0;
    let employeeCharges = 0;

    if (isSocialTaxEnabled) {
      const recordedCnss = records.reduce((sum, p: any) => {
        const emp = (p.cnss_employee_cents ? p.cnss_employee_cents / 100 : 0) || (p.cnssDeduction || 0) || (p.onaEmployee || 0);
        const er = (p.cnss_employer_cents ? p.cnss_employer_cents / 100 : 0) || (p.onaEmployer || 0);
        return sum + emp + er;
      }, 0);

      const recordedCns = records.reduce((sum, p: any) => {
        const emp = (p.cns_employee_cents ? p.cns_employee_cents / 100 : 0) || (p.cnsDeduction || 0) || (p.ofatmaEmployee || 0);
        const er = (p.ofatma_employer_cents ? p.ofatma_employer_cents / 100 : 0) || (p.cns_employer_cents ? p.cns_employer_cents / 100 : 0) || (p.ofatmaEmployer || 0);
        return sum + emp + er;
      }, 0);

      const recordedEmployerCharges = records.reduce((sum, p: any) => {
        const erCnss = (p.cnss_employer_cents ? p.cnss_employer_cents / 100 : 0) || (p.onaEmployer || 0);
        const erCns = (p.ofatma_employer_cents ? p.ofatma_employer_cents / 100 : 0) || (p.cns_employer_cents ? p.cns_employer_cents / 100 : 0) || (p.ofatmaEmployer || 0);
        return sum + erCnss + erCns;
      }, 0);

      const recordedEmployeeCharges = records.reduce((sum, p: any) => {
        const empCnss = (p.cnss_employee_cents ? p.cnss_employee_cents / 100 : 0) || (p.cnssDeduction || 0) || (p.onaEmployee || 0);
        const empCns = (p.cns_employee_cents ? p.cns_employee_cents / 100 : 0) || (p.cnsDeduction || 0) || (p.ofatmaEmployee || 0);
        return sum + empCnss + empCns;
      }, 0);

      totalCnss = recordedCnss;
      totalCns = recordedCns;
      employerCharges = recordedEmployerCharges;
      employeeCharges = recordedEmployeeCharges;
    }

    const totalCost = totalGross + employerCharges;

    return {
      payrollPaid: Math.round(totalGross),
      grossPayroll: Math.round(totalGross),
      netPayroll: Math.round(totalNet),
      commissionsPaid: Math.round(totalCommissions),
      cnssContributions: Math.round(totalCnss),
      cnsContributions: Math.round(totalCns),
      employerChargesSocials: Math.round(employerCharges),
      employerTaxes: Math.round(employerCharges),
      employeeTaxes: Math.round(employeeCharges),
      overtimeCost: Math.round(totalOvertime),
      latePenalties: Math.round(totalLate),
      absencePenalties: Math.round(totalAbsence),
      totalEmploymentCost: Math.round(totalCost),
      activeEmployeesCount: records.length,
    };
  }, [effectiveSnapshot?.payrollAggregates, filteredPayrolls, isSocialTaxEnabled]);

  const revenueState: MetricSemanticState = effectiveSnapshot?.revenue?.currentValue !== undefined
    ? (effectiveSnapshot.revenue.currentValue === 0 ? "VALID_ZERO" : "VALID_VALUE")
    : (loading ? "LOADING" : (status === "error" ? "ERROR" : "NO_DATA"));

  const totalRevenue = useMemo(() => {
    if (effectiveSnapshot?.revenue?.currentValue !== undefined) {
      return effectiveSnapshot.revenue.currentValue;
    }
    return null;
  }, [effectiveSnapshot?.revenue?.currentValue]);

  const expenseState: MetricSemanticState = effectiveSnapshot?.expenses?.currentValue !== undefined
    ? (effectiveSnapshot.expenses.currentValue === 0 ? "VALID_ZERO" : "VALID_VALUE")
    : (loading ? "LOADING" : (status === "error" ? "ERROR" : "NO_DATA"));

  const totalExpenses = useMemo(() => {
    if (effectiveSnapshot?.expenses?.currentValue !== undefined) {
      return effectiveSnapshot.expenses.currentValue;
    }
    return null;
  }, [effectiveSnapshot?.expenses?.currentValue]);

  const profitState: MetricSemanticState = effectiveSnapshot?.profit?.currentValue !== undefined
    ? (effectiveSnapshot.profit.currentValue === 0 ? "VALID_ZERO" : "VALID_VALUE")
    : (loading ? "LOADING" : (status === "error" ? "ERROR" : "NO_DATA"));

  const netProfit = useMemo(() => {
    if (effectiveSnapshot?.profit?.currentValue !== undefined) {
      return effectiveSnapshot.profit.currentValue;
    }
    return null;
  }, [effectiveSnapshot?.profit?.currentValue]);
    
  const profitMarginPercentage = useMemo(() => {
    if (effectiveSnapshot?.profitMargin !== undefined) {
      return typeof effectiveSnapshot.profitMargin === "number" ? Math.round(effectiveSnapshot.profitMargin) : null;
    }
    if (totalRevenue !== null && totalRevenue > 0 && netProfit !== null) {
      return Math.round((netProfit / totalRevenue) * 100);
    }
    return null;
  }, [effectiveSnapshot?.profitMargin, totalRevenue, netProfit]);
    
  const financialStressScore = totalRevenue !== null && totalRevenue > 0 && totalExpenses !== null ? Math.min(100, Math.max(0, Math.round((totalExpenses / totalRevenue) * 100))) : 100;
  
  const totalAdvancesPending = useMemo(() => {
    if (effectiveSnapshot?.advanceExposure?.currentValue !== undefined) {
      return effectiveSnapshot.advanceExposure.currentValue;
    }
    return null;
  }, [effectiveSnapshot?.advanceExposure?.currentValue]);

  const headcountBreakdown = useMemo(
    () =>
      resolveHeadcountBreakdown(employees, {
        branchId: selectedBranchId,
        departmentId: selectedDeptId,
        employeeId: selectedEmployeeId,
        paymentModel: selectedPaymentModel,
        attendanceEligibleOverride: effectiveSnapshot?.activeStaff?.currentValue ?? null,
      }),
    [
      employees,
      selectedBranchId,
      selectedDeptId,
      selectedEmployeeId,
      selectedPaymentModel,
      effectiveSnapshot?.activeStaff?.currentValue,
    ]
  );

  const activeEmployeesCount = headcountBreakdown.totalActiveCount;

  const attendanceAggregates = useMemo(() => {
    const realOverridesCount = (filteredAttendance || []).filter((a: any) =>
      Boolean(
        a?.isManualOverride ||
        a?.isOverride ||
        a?.overrideReason ||
        a?.overriddenBy ||
        String(a?.source || "").toUpperCase().includes("OVERRIDE") ||
        String(a?.status || "").toUpperCase() === "OVERRIDE"
      )
    ).length;

    if (effectiveSnapshot?.attendanceRate && effectiveSnapshot.attendanceRate.currentValue !== undefined) {
      const val = effectiveSnapshot.attendanceRate.currentValue;
      const resolvedState: MetricSemanticState =
        effectiveSnapshot.attendanceRate.state ??
        (val === null ? "NO_DATA" : val === 0 ? "VALID_ZERO" : "VALID_VALUE");
      console.debug("[useBIDataAggregation] Using effectiveSnapshot attendanceRate SSOT:", val, resolvedState);
      return {
        attendanceRate: val,
        attendanceFrequency: effectiveSnapshot.attendanceFrequency?.currentValue ?? null,
        latenessRate: effectiveSnapshot.latenessRate?.currentValue ?? null,
        absenceRate: effectiveSnapshot.absenceRate?.currentValue ?? null,
        avgHours: effectiveSnapshot.avgHoursWorked?.currentValue ?? null,
        overrides: realOverridesCount,
        state: resolvedState,
      };
    }
    const state: MetricSemanticState = loading ? "LOADING" : (status === "error" ? "ERROR" : "NO_DATA");
    return {
      attendanceRate: null,
      attendanceFrequency: null,
      latenessRate: null,
      absenceRate: null,
      avgHours: null,
      overrides: realOverridesCount,
      state,
    };
  }, [effectiveSnapshot, filteredAttendance, loading, status]);

  // Branch Performance Details
  const branchMetrics: EnrichedBranchMetric[] = useMemo(() => {
    if (effectiveSnapshot?.branchPerformance && effectiveSnapshot.branchPerformance.length > 0) {
      return effectiveSnapshot.branchPerformance.map((b) => ({
        branchId: b.branchId,
        branchName: b.branchName,
        employeeCount: b.employeeCount,
        revenue: b.revenue,
        expenses: b.expenses,
        profit: b.profit,
        margin: b.margin,
        attendanceRate: b.attendanceRate,
        attendanceFrequency: b.attendanceFrequency !== undefined ? b.attendanceFrequency : b.attendanceRate,
        efficiencyScore: b.efficiencyScore,
      }));
    }

    const targetBranches = branches.filter((b) => !currentBusiness?.id || b.business_id === currentBusiness.id);
    return targetBranches.map((br) => {
      const bEmps = filteredEmployees.filter((e) => e.branchId === br.id || (e as any).branch_id === br.id);
      const bTxs = filteredTx.filter((t) => t.branchId === br.id || (t as any).branch_id === br.id);
      const bAtt = filteredAttendance.filter((a) => a.branchId === br.id || (a as any).branch_id === br.id);

      const rev = bTxs
        .filter((t) => (t.type === "INCOME" || (t.type as any) === "REVENUE") && t.status !== "REVERSED" && (t.status as any) !== "VOID")
        .reduce((sum, t) => sum + getTxAmount(t), 0);

      const directExp = bTxs
        .filter((t) => {
          if (t.status === "REVERSED" || (t.status as any) === "VOID" || (t.status as any) === "CANCELLED") return false;
          if (t.type === "PAYROLL") return true;
          if (t.type === "EXPENSE") {
            if (t.metadata?.payrollCycleId || (t as any).metadata?.payroll_cycle_id) return false;
            return true;
          }
          return false;
        })
        .reduce((sum, t) => sum + getTxAmount(t), 0);

      const hasBPayrollTx = bTxs.some(t => t.type === "PAYROLL" && t.status !== "REVERSED" && (t.status as any) !== "VOID" && (t.status as any) !== "CANCELLED");
      const bPayrolls = filteredPayrolls.filter((p) => {
        const emp = (employees || []).find((e) => e.id === (p.employeeId || p.employee_id));
        return (p.branch_id || (p as any).branchId || emp?.branchId || (emp as any)?.branch_id) === br.id;
      });
      const bPayrollCost = bPayrolls.reduce(
        (sum, p: any) => sum + (p.grossSalary || (p.gross_salary_cents ? p.gross_salary_cents / 100 : 0) || (p.baseSalary || 0)),
        0
      );
      const exp = directExp + (hasBPayrollTx ? 0 : bPayrollCost);

      const profit = rev - exp;
      const margin = rev > 0 ? Math.round((profit / rev) * 100) : 0;
      const presentCount = bAtt.filter((a) => a.status !== "ABSENT").length;
      const attendanceRate: number | null = bAtt.length > 0 ? Math.round((presentCount / bAtt.length) * 100) : null;

      return {
        branchId: br.id,
        branchName: br.name,
        employeeCount: bEmps.length,
        revenue: rev,
        expenses: exp,
        profit,
        margin,
        attendanceRate,
        efficiencyScore: margin > 15 ? 90 : 75,
      };
    });
  }, [effectiveSnapshot?.branchPerformance, branches, currentBusiness?.id, filteredEmployees, filteredTx, filteredAttendance, filteredPayrolls, employees]);

  const chartBranchData = useMemo(() => {
    return branchMetrics.map((bm) => ({
      ...bm,
      revenue: convertHtgToDisplay(bm.revenue, currencyState) ?? 0,
      expenses: convertHtgToDisplay(bm.expenses, currencyState) ?? 0,
      netProfit: convertHtgToDisplay(bm.profit, currencyState) ?? 0,
    }));
  }, [branchMetrics, currencyState]);

  // Employee Scorecards with filter propagation
  const employeeScorecards: EmployeeScorecard[] = (effectiveSnapshot?.employeeScorecards || [])
    .filter((sc: any) => {
      if (selectedBranchId !== "ALL" && sc.branchId !== selectedBranchId) return false;
      if (selectedDeptId !== "ALL" && sc.departmentId !== selectedDeptId) return false;
      return true;
    })
    .map((sc: any, idx: number) => ({
      employeeId: sc.employeeId,
      employeeName: sc.employeeName,
      branchId: sc.branchId,
      departmentId: sc.departmentId,
      totalHours: sc.totalHours,
      plannedHours: sc.plannedHours || sc.totalHours || 0,
      hoursVariance: sc.hoursVariance || 0,
      baseSalary: sc.baseSalary || 0,
      commissions: sc.commissions || 0,
      attendanceConsistencyScore: sc.attendanceConsistencyScore !== undefined ? sc.attendanceConsistencyScore : null,
      latenessScore: sc.latenessScore || 0,
      productivityIndex: sc.productivityIndex || 0,
      hourlyEfficiencyRatio: sc.hourlyEfficiencyRatio || 0,
      rank: idx + 1,
    }));

  // Department Performance details
  const departmentMetrics = effectiveSnapshot?.departmentPerformance || [];

  const enrichedDepartmentMetrics: EnrichedDepartmentMetric[] = useMemo(() => {
    if (effectiveSnapshot?.departmentPerformance && effectiveSnapshot.departmentPerformance.length > 0) {
      return effectiveSnapshot.departmentPerformance.map((dm: any) => {
        const rev = dm.revenue || 0;
        const exp = dm.expenses || 0;
        const margin = dm.margin !== undefined ? dm.margin : (rev > 0 ? Math.round(((rev - exp) / rev) * 100) : 0);
        return {
          departmentId: dm.departmentId,
          departmentName: dm.departmentName,
          name: dm.departmentName,
          employeeCount: dm.employeeCount,
          totalStaff: dm.employeeCount,
          averageHours: dm.averageHours || 0,
          avgHours: dm.averageHours || 0,
          attendanceRate: dm.attendanceRate !== undefined ? dm.attendanceRate : null,
          attendanceFrequency: dm.attendanceFrequency !== undefined ? dm.attendanceFrequency : (dm.attendanceRate ?? null),
          productivityScore: typeof dm.attendanceRate === "number" && dm.attendanceRate > 0 ? Math.round(dm.attendanceRate * 0.8 + (margin > 10 ? 20 : 10)) : 0,
          revenue: rev,
          expenses: exp,
          margin: margin,
          formattedRevenue: formatCurrencyValue(rev),
          formattedExpenses: formatCurrencyValue(exp),
        };
      });
    }

    if (!currentBusiness?.id) return [];
    const targetDepts = departments.filter((d) => !currentBusiness?.id || d.business_id === currentBusiness.id);

    return targetDepts.map((dm: any) => {
      const deptEmployees = filteredEmployees.filter(
        (e) => e.departmentId === dm.id || (e as any).department_id === dm.id
      );
      const deptEmpIds = new Set(deptEmployees.map((e) => e.id));

      const deptTxs = filteredTx.filter((t) => {
        return (
          t.departmentId === dm.id ||
          (t as any).department_id === dm.id ||
          (t.employeeId && deptEmpIds.has(t.employeeId)) ||
          ((t as any).employee_id && deptEmpIds.has((t as any).employee_id))
        );
      });

      const revenue = deptTxs
        .filter((t) => (t.type === "INCOME" || (t.type as any) === "REVENUE") && t.status !== "REVERSED" && (t.status as any) !== "VOID")
        .reduce((s, t) => s + getTxAmount(t), 0);

      const directExp = deptTxs
        .filter((t) => {
          if (t.status === "REVERSED" || (t.status as any) === "VOID" || (t.status as any) === "CANCELLED") return false;
          if (t.type === "PAYROLL") return true;
          if (t.type === "EXPENSE") {
            if (t.metadata?.payrollCycleId || (t as any).metadata?.payroll_cycle_id) return false;
            return true;
          }
          return false;
        })
        .reduce((s, t) => s + getTxAmount(t), 0);

      const hasDeptPayrollTx = deptTxs.some(t => t.type === "PAYROLL" && t.status !== "REVERSED" && (t.status as any) !== "VOID" && (t.status as any) !== "CANCELLED");
      const deptPayrolls = filteredPayrolls.filter((p) => {
        const emp = (employees || []).find((e) => e.id === (p.employeeId || p.employee_id));
        return (
          (p.department_id || (p as any).departmentId || emp?.departmentId || (emp as any)?.department_id) === dm.id ||
          (p.employee_id && deptEmpIds.has(p.employee_id)) ||
          (p.employeeId && deptEmpIds.has(p.employeeId))
        );
      });
      const deptPayrollCost = deptPayrolls.reduce(
        (sum, p: any) => sum + (p.grossSalary || (p.gross_salary_cents ? p.gross_salary_cents / 100 : 0) || (p.baseSalary || 0)),
        0
      );
      const expenses = directExp + (hasDeptPayrollTx ? 0 : deptPayrollCost);
      const margin = revenue > 0 ? Math.round(((revenue - expenses) / revenue) * 100) : 0;

      const deptAtt = filteredAttendance.filter((a) => {
        const emp = (employees || []).find((e) => e.id === (a.employeeId || (a as any).employee_id));
        return (
          (a.departmentId || (a as any).department_id || emp?.departmentId || (emp as any)?.department_id) === dm.id ||
          (a.employeeId && deptEmpIds.has(a.employeeId)) ||
          ((a as any).employee_id && deptEmpIds.has((a as any).employee_id))
        );
      });
      const deptHours = deptAtt.reduce((sum, a) => {
        if (typeof a.realHours === "number" && !isNaN(a.realHours) && a.realHours >= 0) return sum + a.realHours;
        if (typeof (a as any).hoursWorked === "number" && !isNaN((a as any).hoursWorked) && (a as any).hoursWorked >= 0) return sum + (a as any).hoursWorked;
        return sum;
      }, 0);
      const avgHours = deptAtt.length > 0 ? Math.round((deptHours / deptAtt.length) * 10) / 10 : 0;
      const deptPresent = deptAtt.filter((a) => a.status !== "ABSENT").length;
      const attendanceRate: number | null = deptAtt.length > 0 ? Math.round((deptPresent / deptAtt.length) * 100) : null;
      const productivityScore = attendanceRate !== null && attendanceRate > 0 ? Math.round(attendanceRate * 0.8 + (margin > 10 ? 20 : 10)) : 0;

      return {
        departmentId: dm.id,
        departmentName: dm.name,
        name: dm.name,
        employeeCount: deptEmployees.length,
        totalStaff: deptEmployees.length,
        averageHours: avgHours,
        avgHours: avgHours,
        attendanceRate: attendanceRate,
        productivityScore: productivityScore,
        revenue,
        expenses,
        margin,
        formattedRevenue: formatCurrencyValue(revenue),
        formattedExpenses: formatCurrencyValue(expenses),
      };
    });
  }, [effectiveSnapshot?.departmentPerformance, departments, filteredEmployees, filteredTx, filteredPayrolls, employees, currentBusiness?.id, formatCurrencyValue]);

  // Ranked Employees
  const effectiveRankMetric = rankBy || employeeRankMetric || "productivity";
  const rankedEmployees = useMemo(() => {
    return [...employeeScorecards].sort((a, b) => {
      if (effectiveRankMetric === "hours") return b.totalHours - a.totalHours;
      if (effectiveRankMetric === "commissions") return b.commissions - a.commissions;
      if (effectiveRankMetric === "attendance") return (b.attendanceConsistencyScore ?? -1) - (a.attendanceConsistencyScore ?? -1);
      return b.productivityIndex - a.productivityIndex;
    });
  }, [employeeScorecards, effectiveRankMetric]);

  // Cashflow Timeline (normalized to effective display currency for BICostCenterTab)
  const cashflowTimeline = useMemo(() => {
    const convertForChart = (valHtg: number) => convertHtgToDisplay(valHtg, currencyState) ?? 0;

    let runningBalance = 0;
    if (effectiveSnapshot?.historicalTrends && effectiveSnapshot.historicalTrends.length > 0) {
      return effectiveSnapshot.historicalTrends.map((t) => {
        const netHtg = t.net !== undefined ? t.net : (t.gross - ((t as any).expenses || 0));
        const expHtg = t.gross - netHtg;
        runningBalance += netHtg;
        return {
          date: t.label || t.key,
          Revenus: convertForChart(t.gross),
          Dépenses: convertForChart(expHtg),
          Net: convertForChart(netHtg),
          Balance: convertForChart(runningBalance),
        };
      });
    }

    const dateMap: Record<string, { date: string; Revenus: number; Dépenses: number; Net: number }> = {};
    filteredTx.forEach((tx) => {
      const d = tx.date ? tx.date.split("T")[0] : "";
      if (!d) return;
      if (!dateMap[d]) {
        dateMap[d] = { date: d, Revenus: 0, Dépenses: 0, Net: 0 };
      }
      const amt = getTxAmount(tx);
      if ((tx.type === "INCOME" || (tx.type as any) === "REVENUE") && tx.status !== "REVERSED" && (tx.status as any) !== "VOID") {
        dateMap[d].Revenus += amt;
      } else if (
        tx.status !== "REVERSED" &&
        (tx.status as any) !== "VOID" &&
        (tx.status as any) !== "CANCELLED"
      ) {
        if (tx.type === "PAYROLL") {
          dateMap[d].Dépenses += amt;
        } else if (tx.type === "EXPENSE" && !tx.metadata?.payrollCycleId && !(tx as any).metadata?.payroll_cycle_id) {
          dateMap[d].Dépenses += amt;
        }
      }
    });

    const items = Object.values(dateMap)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((item) => {
        const netHtg = item.Revenus - item.Dépenses;
        runningBalance += netHtg;
        return {
          date: item.date,
          Revenus: convertForChart(item.Revenus),
          Dépenses: convertForChart(item.Dépenses),
          Net: convertForChart(netHtg),
          Balance: convertForChart(runningBalance),
        };
      });

    return items;
  }, [effectiveSnapshot?.historicalTrends, filteredTx, isFiltered, selectedCurrency, usdToHtgRate]);

  // Expense Categories (normalized to effective display currency for BICostCenterTab)
  const expenseCategoryChartData = useMemo(() => {
    const convertForChart = (valHtg: number) => {
      const converted = convertHtgToDisplay(valHtg, currencyState) ?? 0;
      return currencyState.effectiveCurrency === "USD" ? converted : Math.round(converted);
    };

    if (effectiveSnapshot?.expenseBreakdown && effectiveSnapshot.expenseBreakdown.length > 0) {
      return effectiveSnapshot.expenseBreakdown.map((item) => ({
        ...item,
        value: convertForChart(item.value),
      }));
    }

    const catMap: Record<string, number> = {};
    filteredTx.forEach((tx) => {
      if (tx.status === "REVERSED" || (tx.status as any) === "VOID" || (tx.status as any) === "CANCELLED") return;
      if (tx.type === "PAYROLL") {
        catMap["Salaires & Masse Salariale"] = (catMap["Salaires & Masse Salariale"] || 0) + getTxAmount(tx);
      } else if (tx.type === "EXPENSE") {
        if (tx.metadata?.payrollCycleId || (tx as any).metadata?.payroll_cycle_id) return;
        const cat = tx.category || tx.description || "Autres Dépenses";
        catMap[cat] = (catMap[cat] || 0) + getTxAmount(tx);
      }
    });

    if (payrollAggregates.totalEmploymentCost > 0 && !catMap["Salaires & Masse Salariale"]) {
      catMap["Salaires & Masse Salariale"] = payrollAggregates.totalEmploymentCost;
    }

    const entries = Object.entries(catMap).map(([name, value]) => ({
      name,
      value: convertForChart(value),
    }));

    return entries;
  }, [effectiveSnapshot?.expenseBreakdown, filteredTx, payrollAggregates.totalEmploymentCost, selectedCurrency, usdToHtgRate]);

  // Dashboard Chart Data
  const dashboardChartData = useMemo(() => {
    if (!currentBusiness?.id) return [];
    const sourceTxs = isFiltered ? filteredTx : ledgerTransactions;
    const txs = sourceTxs.filter(
      (tx) => (tx.business_id === currentBusiness.id || (tx as any).businessId === currentBusiness.id) && tx.status !== "REVERSED"
    );

    const sortedTxs = [...txs].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const dateMap: Record<string, { date: string; revenue: number; expenses: number; net: number }> = {};

    sortedTxs.forEach((tx) => {
      const dateStr = tx.date || "";
      if (!dateStr) return;
      let formattedDate = dateStr;
      try {
        const d = new Date(dateStr);
        if (!isNaN(d.getTime())) {
          formattedDate = d.toLocaleDateString(language === "fr" ? "fr-FR" : "en-US", {
            day: "numeric",
            month: "short",
          });
        }
      } catch (e) {}

      if (!dateMap[dateStr]) {
        dateMap[dateStr] = {
          date: formattedDate,
          revenue: 0,
          expenses: 0,
          net: 0,
        };
      }

      const amount = getTxAmount(tx);

      if (tx.type === "INCOME") {
        dateMap[dateStr].revenue += amount;
      } else if (tx.type === "PAYROLL") {
        dateMap[dateStr].expenses += amount;
      } else if (tx.type === "EXPENSE") {
        if (!tx.metadata?.payrollCycleId) {
          dateMap[dateStr].expenses += amount;
        }
      }
    });

    const list = Object.keys(dateMap)
      .sort()
      .map((key) => {
        const item = dateMap[key];
        item.net = item.revenue - item.expenses;
        return item;
      });

    return list.slice(-10);
  }, [ledgerTransactions, filteredTx, isFiltered, currentBusiness?.id, language]);

  // Phase 6C Attendance Costing, Reconciliation & Capacity Dataset (fail-closed tenant/branch/dept scoping)
  const phase6cDataset: Phase6CKPIDataset = useMemo(() => {
    const scopedShifts = (shifts || []).filter((s: any) => {
      const sBiz = s?.business_id || s?.businessId;
      if (currentBusiness?.id && sBiz && sBiz !== currentBusiness.id) return false;
      const empId = s?.employeeId || s?.employee_id;
      const sBranch = s?.branchId || s?.branch_id || (empId ? empBranchMap.get(empId) : undefined);
      const sDept = s?.departmentId || s?.department_id || (empId ? empDeptMap.get(empId) : undefined);
      if (selectedBranchId !== "ALL" && (!sBranch || sBranch !== selectedBranchId)) return false;
      if (selectedDeptId !== "ALL" && (!sDept || sDept !== selectedDeptId)) return false;
      return true;
    });

    return Phase6CReconciliationEngine.calculate({
      businessId: currentBusiness?.id || "",
      shifts: scopedShifts,
      attendanceRecords: filteredAttendance || [],
      payrollRecords: filteredPayrolls || [],
      ledgerTransactions: filteredTx || [],
      employees: filteredEmployees || [],
      branches: branches || [],
      departments: departments || [],
      startDate,
      endDate,
      branchId: selectedBranchId,
      departmentId: selectedDeptId,
      currency: selectedCurrency || "HTG",
      accountingMode: effectiveAccountingBasis,
    });
  }, [
    currentBusiness?.id,
    shifts,
    filteredAttendance,
    filteredPayrolls,
    filteredTx,
    filteredEmployees,
    branches,
    departments,
    startDate,
    endDate,
    selectedBranchId,
    selectedDeptId,
    empBranchMap,
    empDeptMap,
    selectedCurrency,
    effectiveAccountingBasis,
  ]);

  // Phase 6D Workforce Planning, Forecasting & Labor Capacity Intelligence Dataset
  const phase6dDataset: Phase6DForecastDataset = useMemo(() => {
    // Map employees to contract inputs
    const contractInputs = (filteredEmployees || []).map((emp) => ({
      id: emp.id,
      employeeId: emp.id,
      departmentId: emp.departmentId,
      branchId: emp.branchId,
      salaryBaseHtg: emp.salaryBaseHtg ?? emp.baseSalary,
      salaryBaseUsd: emp.salaryBaseUsd,
      currency: emp.currency || "HTG",
      payRegime: ((emp.payRegime as any) || "FIXED") as "FIXED" | "COMMISSION" | "HYBRID",
      status: ((emp.status as any) || "ACTIVE") as "ACTIVE" | "TERMINATED" | "SUSPENDED",
      hireDate: emp.hireDate || "2020-01-01",
      terminationDate: emp.terminationDate || null,
      business_id: currentBusiness?.id || "",
    }));

    // Map shifts with fail-closed branch/department scoping (Gate 17B G17A2-P2-06)
    const shiftInputs = (shifts || [])
      .filter((s: any) => {
        if (selectedBranchId !== "ALL") {
          const sBranch = s.branchId || s.branch_id;
          if (!sBranch || sBranch !== selectedBranchId) return false;
        }
        if (selectedDeptId !== "ALL") {
          const sDept = s.departmentId || s.department_id;
          if (!sDept || sDept !== selectedDeptId) return false;
        }
        return true;
      })
      .map((s) => ({
        id: s.id,
        employeeId: s.employeeId,
        departmentId: s.departmentId,
        branchId: s.branchId,
        date: s.date,
        plannedHours: s.plannedHours,
        status: s.status,
        void: (s as any).void,
        business_id: currentBusiness?.id || "",
      }));

    const actualCyclesCount = Array.isArray(payrollCycles) ? payrollCycles.length : 0;

    // Historical labor rate certified from phase6c costing if available
    const certifiedLaborRate = phase6cDataset.costing?.analyticalLaborRate?.value
      ? {
          globalRate: phase6cDataset.costing.analyticalLaborRate.value,
          cyclesCount: actualCyclesCount,
          currency: selectedCurrency || "HTG",
        }
      : null;

    const standardHours = businessSettings?.payrollPolicy?.standardHoursPerCycle ?? null;
    const businessTz = currentBusiness?.settings?.timezone || businessSettings?.timezone || "America/Port-au-Prince";
    const targetCurr = currencyState.effectiveCurrency;
    const historicalIncomeInTargetCurrency =
      convertHtgToDisplay(totalRevenue, currencyState) ?? 0;

    return Phase6DForecastingEngine.execute({
      businessId: currentBusiness?.id || "",
      businessTimezone: businessTz,
      horizonStart: startDate,
      horizonEnd: endDate,
      targetCurrency: targetCurr,
      shifts: shiftInputs,
      contracts: contractInputs,
      policy: {
        standardHoursPerCycle: standardHours !== null ? standardHours : undefined,
      },
      historicalRevenue: {
        totalCertifiedIncome: historicalIncomeInTargetCurrency,
        currency: targetCurr,
        cyclesCount: actualCyclesCount,
      },
      certifiedHistoricalLaborRate: certifiedLaborRate,
    });
  }, [
    currentBusiness?.id,
    currentBusiness?.settings?.timezone,
    businessSettings,
    shifts,
    payrollCycles,
    selectedBranchId,
    selectedDeptId,
    filteredEmployees,
    phase6cDataset,
    totalRevenue,
    usdToHtgRate,
    startDate,
    endDate,
    selectedCurrency,
  ]);

  // Phase 7 Workforce Operational Productivity & Labor Unit Economics Intelligence Dataset
  const phase7Dataset: Phase7Dataset = useMemo(() => {
    const businessTz = currentBusiness?.settings?.timezone || businessSettings?.timezone || "America/Port-au-Prince";

    return Phase7LaborEconomicsEngine.execute({
      businessId: currentBusiness?.id || "",
      businessTimezone: businessTz,
      startDate,
      endDate,
      targetCurrency: (selectedCurrency as "HTG" | "USD") || "HTG",
      transactions: filteredTx || [],
      payrollRecords: filteredPayrolls || [],
      employees: filteredEmployees || [],
      departments: departments || [],
      branches: branches || [],
      totalWorkedHours: phase6cDataset?.reconciliation?.workedHours?.value ?? undefined,
      historicalCertifiedFxRate: usdToHtgRate || null,
    });
  }, [
    currentBusiness?.id,
    currentBusiness?.settings?.timezone,
    businessSettings?.timezone,
    startDate,
    endDate,
    selectedCurrency,
    filteredTx,
    filteredPayrolls,
    filteredEmployees,
    departments,
    branches,
    phase6cDataset,
    usdToHtgRate,
  ]);

  return {
    phase6cDataset,
    phase6dDataset,
    phase7Dataset,
    biSnapshot: effectiveSnapshot,
    snapshot: effectiveSnapshot,
    usdToHtgRate: currencyState.usdToHtgRate,
    isExchangeRateFallback: currencyState.isRateFallback,
    currencyState,
    normalizationContext,
    headcountBreakdown,
    isSocialTaxEnabled,
    selectedCurrency,
    formatCurrencyValue,
    formatValueDirectly,
    totalRevenue,
    totalExpenses,
    netProfit,
    profitMarginPercentage,
    financialStressScore,
    totalAdvancesPending,
    activeEmployeesCount,
    attendanceAggregates,
    attendanceConsistencyPct: attendanceAggregates.attendanceRate,
    attendanceFrequencyPct: attendanceAggregates.attendanceFrequency,
    payrollAggregates,
    payrollTaxesTotal: payrollAggregates.cnssContributions,
    totalPayrollMass: payrollAggregates.totalEmploymentCost,
    totalCommissionPaid: payrollAggregates.commissionsPaid,
    totalAdvancesIssued: totalAdvancesPending,
    avgHoursClocked: attendanceAggregates.avgHours,
    unplannedAbsenteeismRate: attendanceAggregates.absenceRate,
    burnRatePercentage: totalRevenue !== null && totalRevenue > 0 && totalExpenses !== null ? Math.round((totalExpenses / totalRevenue) * 100) : 0,
    metricStates: {
      revenue: revenueState,
      expenses: expenseState,
      profit: profitState,
      attendance: attendanceAggregates.state,
    },
    cnsTaxesAmount: payrollAggregates.cnsContributions,
    cnssTaxesAmount: payrollAggregates.cnssContributions,
    branchMetrics,
    chartBranchData,
    employeeScorecards,
    departmentMetrics,
    enrichedDepartmentMetrics,
    rankedEmployees,
    cashflowTimeline,
    expenseCategoryChartData,
    dashboardChartData,
    filteredEmployees,
    filteredPayrolls,
    filteredTx,
    filteredAttendance,
  };
}
