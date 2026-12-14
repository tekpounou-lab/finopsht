import React, { createContext, useContext, useEffect, useState, useMemo, useDeferredValue } from "react";
import { db } from "../../../lib/firebase";
import { collection, query, where, limit, getDocs } from "firebase/firestore";
import { useAuth } from "../../../hooks/useAuth";
import { useBusinessContext } from "../../../contexts/BusinessContext";
import { useI18n } from "../../../i18n";
import { AnalyticsInitializer } from "../../../services/analytics/AnalyticsInitializer";
import { isFirestoreQuotaExhausted, isQuotaExceededError, markFirestoreQuotaExceeded } from "../../../utils/resilientFirestore";
import { FirestoreReadTelemetry } from "../../../services/observability/FirestoreReadTelemetry";
import {
  Employee,
  LedgerTransaction,
  AttendanceRecord,
  PayrollRecord,
  PayrollCycle,
  EmployeeContract,
  EmployeeDepartmentActivity,
} from "../../../types";
import { AnalyticsPeriod, AnalyticsSnapshot } from "../types";
import { AnalyticsEngine } from "../services/AnalyticsEngine";
import { AnalyticsRepository } from "../repositories/AnalyticsRepository";
import { AnalyticsEngine as SemanticAnalyticsEngine } from "../../../modules/analytics/core/AnalyticsEngine";
import { RuntimeEngine } from "../../../modules/runtime/RuntimeEngine";
import { useExecutiveFilters } from "./ExecutiveFilterContext";
import { useAnalyticsFilters } from "../../../contexts/AnalyticsFilterContext";
import { toDateOnly, matchesDateFilter, resolveAnalyticsPayrollDate } from "../../../utils/dateNormalization";
import { isOperationalEmployee } from "../../../services/workforce/EmployeeEligibilityService";

import { CurrencyRateRepository } from "../../../repositories/CurrencyRateRepository";
import { NormalizationContext } from "../utils/NormalizedAmountResolver";

export interface AnalyticsContextState {
  period: AnalyticsPeriod;
  setPeriod: (period: AnalyticsPeriod) => void;
  customRange: { startDate: string; endDate: string } | undefined;
  setCustomRange: (range: { startDate: string; endDate: string } | undefined) => void;
  snapshot: AnalyticsSnapshot | null;
  isLoading: boolean;
  
  // Under the hood actual collections
  employees: Employee[];
  transactions: LedgerTransaction[];
  attendanceLogs: AttendanceRecord[];
  payrollRecords: PayrollRecord[];
  contracts: EmployeeContract[];

  // Part 3 required fields for Enterprise Architecture compatibility
  loading: boolean;
  refresh: () => void;
  selectedPeriod: AnalyticsPeriod;
  setSelectedPeriod: (period: AnalyticsPeriod) => void;
  comparisonPeriod: AnalyticsPeriod;
  lastUpdated: string | null;
  status: "idle" | "loading" | "syncing" | "error";

  // Semantic V1.5 Analytics Engine fields
  semanticEngine: SemanticAnalyticsEngine;
  runSemanticAnalytics: (selectedMonth: number | string, selectedYear: number) => any;
  explainKPI: (kpiId: string, dimension: any, selectedMonth: number | string, selectedYear: number) => any;
  
  normalizationContext: NormalizationContext;
}

const AnalyticsContext = createContext<AnalyticsContextState | null>(null);

export const AnalyticsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { filters: executiveFilters } = useExecutiveFilters();
  const { filters: analyticsFilters } = useAnalyticsFilters();

  const filters = useMemo(() => {
    const activeBranch = (executiveFilters.branchId && executiveFilters.branchId !== "ALL")
      ? executiveFilters.branchId
      : (analyticsFilters.branchId || "ALL");

    const activeDept = (executiveFilters.departmentId && executiveFilters.departmentId !== "ALL")
      ? executiveFilters.departmentId
      : (analyticsFilters.departmentId || "ALL");

    const activeEmp = (executiveFilters.employeeId && executiveFilters.employeeId !== "ALL")
      ? executiveFilters.employeeId
      : (analyticsFilters.employeeId || "ALL");

    return {
      startDate: executiveFilters.startDate ?? analyticsFilters.dateRange.startDate,
      endDate: executiveFilters.endDate ?? analyticsFilters.dateRange.endDate,
      branchId: activeBranch,
      departmentId: activeDept,
      employeeId: activeEmp,
      contractType: executiveFilters.contractType,
      transactionType: executiveFilters.transactionType,
      status: executiveFilters.status,
      currency: executiveFilters.currency,
      businessUnit: executiveFilters.businessUnit,
      accountingMode: executiveFilters.accountingBasis || executiveFilters.accountingMode || "CASH",
    };
  }, [executiveFilters, analyticsFilters]);

  const { dbUser } = useAuth();
  const {
    business,
    branches,
    departments,
    employees: contextEmployees,
    ledgerTransactions: contextTxs,
    attendanceRecords: contextAtt,
    payrollRecords: contextPay,
    payrollCycles: contextCycles,
    employeeContracts: contextContracts,
    invoices: contextInvoices,
    businessSettings,
    attendanceRules,
    state,
  } = useBusinessContext() as any;
  const { language } = useI18n();

  // 0. Register with Runtime
  useEffect(() => {
    RuntimeEngine.registerModule({
      name: "ANALYTICS",
      version: "1.5.0",
      onInitialize: async () => console.log("[AnalyticsModule] Initializing...")
    });
  }, []);

  const businessId = business?.id || dbUser?.business_id;

  // Selected Period & Date bounds
  const [period, setPeriod] = useState<AnalyticsPeriod>("MONTH");
  const [customRange, setCustomRange] = useState<{ startDate: string; endDate: string } | undefined>(() => {
    const now = new Date();
    const firstDay = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
    const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split('T')[0];
    return {
      startDate: firstDay,
      endDate: lastDay,
    };
  });

  const [normalizationContext, setNormalizationContext] = useState<NormalizationContext>({});

  // Refresh trigger state
  const [refreshTrigger, setRefreshTrigger] = useState<number>(0);
  const [errorOccurred, setErrorOccurred] = useState<boolean>(false);

  // Analytics Runtime Stabilization states
  const [isInitialized, setIsInitialized] = useState<boolean>(false);
  const [initializationGuard, setInitializationGuard] = useState<boolean>(false);
  const [retryCount, setRetryCount] = useState<number>(0);
  const [initPromise, setInitPromise] = useState<Promise<any> | null>(null);
  const MAX_RETRIES = 3;

  useEffect(() => {
    if (!businessId) return;
    const runInit = async () => {
      setInitializationGuard(true);
      try {
        const resultPromise = AnalyticsInitializer.initializeAnalytics(businessId);
        setInitPromise(resultPromise);
        const result = await resultPromise;
        if (result.success) {
          setIsInitialized(true);
        } else {
          console.error("[AnalyticsContext] Initialization failed:", result.error);
          setErrorOccurred(true);
        }
      } catch (err) {
        console.error("[AnalyticsContext] Unhandled error during initialization:", err);
        setErrorOccurred(true);
      } finally {
        setInitializationGuard(false);
      }
    };
    runInit();
  }, [businessId, refreshTrigger]);

  // Reuse BusinessContext SSOT collections directly instead of opening 10 duplicate live onSnapshot listeners.
  // Only lazily fetch employee_department_activity once per business for analytical roles (bounded to 200 docs).
  const [activities, setActivities] = useState<EmployeeDepartmentActivity[]>([]);
  const [isActivityLoading, setIsActivityLoading] = useState<boolean>(false);

  const normalizedRole = String(dbUser?.role || "").toUpperCase();
  const isAnalyticsEligibleRole =
    normalizedRole !== "EMPLOYEE" &&
    normalizedRole !== "JUNIOR_TELLER" &&
    normalizedRole !== "SENIOR_TELLER";

  useEffect(() => {
    let active = true;
    if (!businessId || !isInitialized || !isAnalyticsEligibleRole || isFirestoreQuotaExhausted()) {
      setActivities([]);
      setIsActivityLoading(false);
      return;
    }

    const loadActivities = async () => {
      setIsActivityLoading(true);
      const started = Date.now();
      try {
        const snap = await getDocs(
          query(
            collection(db, "employee_department_activity"),
            where("business_id", "==", businessId),
            limit(200)
          )
        );
        FirestoreReadTelemetry.record({
          operation: "analytics.loadDepartmentActivities",
          collection: "employee_department_activity",
          outcome: "FIRESTORE_READ",
          firestoreQueries: 1,
          docsRead: snap.docs.length,
          durationMs: Date.now() - started,
        });
        if (active) {
          setActivities(snap.docs.map((d) => ({ id: d.id, ...d.data() } as EmployeeDepartmentActivity)));
        }
      } catch (err) {
        if (isQuotaExceededError(err)) {
          markFirestoreQuotaExceeded();
        }
        FirestoreReadTelemetry.record({
          operation: "analytics.loadDepartmentActivities",
          collection: "employee_department_activity",
          outcome: isQuotaExceededError(err) ? "QUOTA_ERROR" : "ERROR",
          firestoreQueries: 1,
          docsRead: 0,
          durationMs: Date.now() - started,
        });
      } finally {
        if (active) setIsActivityLoading(false);
      }
    };

    loadActivities();
    return () => {
      active = false;
    };
  }, [businessId, isInitialized, isAnalyticsEligibleRole, refreshTrigger]);

  const isSubscribedLoading = isActivityLoading;
  const [isCalculating, setIsCalculating] = useState<boolean>(false);

  // DEFERRED VALUES: React 18 stabilization mechanism to prevent UI freezing on rapid Firestore updates
  const deferredEmployees = useDeferredValue<Employee[]>(contextEmployees || []);
  const deferredTransactions = useDeferredValue<LedgerTransaction[]>(contextTxs || []);
  const deferredAttendance = useDeferredValue<AttendanceRecord[]>(contextAtt || []);
  const deferredPayrolls = useDeferredValue<PayrollRecord[]>(contextPay || []);
  const deferredCycles = useDeferredValue<PayrollCycle[]>(contextCycles || []);
  const deferredContracts = useDeferredValue<EmployeeContract[]>(contextContracts || []);
  const deferredActivities = useDeferredValue<EmployeeDepartmentActivity[]>(activities);
  const deferredInvoices = useDeferredValue<any[]>(contextInvoices || []);

  const effectiveEmployees = deferredEmployees;
  const effectiveTransactions = deferredTransactions;
  const effectiveAttendance = deferredAttendance;
  const effectivePayrolls = deferredPayrolls;
  const effectiveCycles = deferredCycles;
  const effectiveContracts = deferredContracts;
  const effectiveActivities = deferredActivities;
  const effectiveInvoices = deferredInvoices;

  const cycleMap = useMemo(() => {
    const map = new Map<string, PayrollCycle>();
    effectiveCycles.forEach((c) => {
      if (c.id) map.set(c.id, c);
    });
    return map;
  }, [effectiveCycles]);

  // Employee department and branch lookup maps for Personnel SSOT resolution
  const empDeptMap = useMemo(() => {
    const map = new Map<string, string>();
    effectiveEmployees.forEach((e) => {
      const dept = e.departmentId || (e as any).department_id;
      if (!dept) return;
      if (e.id) map.set(String(e.id), dept);
      if ((e as any).employee_id) map.set(String((e as any).employee_id), dept);
      if ((e as any).firebase_uid) map.set(String((e as any).firebase_uid), dept);
      if ((e as any).uid) map.set(String((e as any).uid), dept);
      if ((e as any).user_uid) map.set(String((e as any).user_uid), dept);
    });
    return map;
  }, [effectiveEmployees]);

  const empBranchMap = useMemo(() => {
    const map = new Map<string, string>();
    effectiveEmployees.forEach((e) => {
      const br = e.branchId || (e as any).branch_id;
      if (!br) return;
      if (e.id) map.set(String(e.id), br);
      if ((e as any).employee_id) map.set(String((e as any).employee_id), br);
      if ((e as any).firebase_uid) map.set(String((e as any).firebase_uid), br);
      if ((e as any).uid) map.set(String((e as any).uid), br);
      if ((e as any).user_uid) map.set(String((e as any).user_uid), br);
    });
    return map;
  }, [effectiveEmployees]);

  const selectedBranchObj = useMemo(
    () =>
      filters.branchId !== "ALL"
        ? (branches || []).find(
            (b) => b.id === filters.branchId || b.name === filters.branchId || b.code === filters.branchId
          )
        : undefined,
    [branches, filters.branchId]
  );

  const selectedDeptObj = useMemo(
    () =>
      filters.departmentId !== "ALL"
        ? (departments || []).find(
            (d) => d.id === filters.departmentId || d.name === filters.departmentId || d.code === filters.departmentId
          )
        : undefined,
    [departments, filters.departmentId]
  );

  const selectedEmpObj = useMemo(
    () =>
      filters.employeeId && filters.employeeId !== "ALL"
        ? effectiveEmployees.find(
            (e) =>
              e.id === filters.employeeId ||
              (e as any).employee_id === filters.employeeId ||
              (e as any).firebase_uid === filters.employeeId ||
              (e as any).uid === filters.employeeId
          )
        : undefined,
    [effectiveEmployees, filters.employeeId]
  );

  const matchesScopedBranch = (branchVal: any): boolean => {
    if (filters.branchId === "ALL") return true;
    if (!branchVal) return false;
    const val = String(branchVal);
    if (val === filters.branchId) return true;
    if (selectedBranchObj) {
      return val === selectedBranchObj.id || val === selectedBranchObj.name || val === selectedBranchObj.code;
    }
    return false;
  };

  const matchesScopedDept = (deptVal: any): boolean => {
    if (filters.departmentId === "ALL") return true;
    if (!deptVal) return false;
    const val = String(deptVal);
    if (val === filters.departmentId) return true;
    if (selectedDeptObj) {
      return val === selectedDeptObj.id || val === selectedDeptObj.name || val === selectedDeptObj.code;
    }
    return false;
  };

  const matchesScopedEmp = (empVal: any): boolean => {
    if (!filters.employeeId || filters.employeeId === "ALL") return true;
    if (!empVal) return false;
    const val = String(empVal);
    if (val === filters.employeeId) return true;
    if (selectedEmpObj) {
      return (
        val === selectedEmpObj.id ||
        val === String((selectedEmpObj as any).employee_id || "") ||
        val === String((selectedEmpObj as any).firebase_uid || "") ||
        val === String((selectedEmpObj as any).uid || "") ||
        val === String((selectedEmpObj as any).user_uid || "")
      );
    }
    return false;
  };

  const activeCustomRange = useMemo(() => {
    if (filters.startDate !== undefined && filters.endDate !== undefined) {
      return { startDate: filters.startDate, endDate: filters.endDate };
    }
    return customRange;
  }, [filters.startDate, filters.endDate, customRange]);

  // Fetch normalization grids for the active period (including unbounded all-dates selections)
  useEffect(() => {
    let active = true;
    const fetchGrids = async () => {
      if (!businessId || isFirestoreQuotaExhausted()) return;
      try {
        let normStartDate = "2020-01-01";
        if (activeCustomRange?.startDate) {
          const s = new Date(activeCustomRange.startDate);
          if (!isNaN(s.getTime())) {
            s.setMonth(s.getMonth() - 1);
            normStartDate = s.toISOString().split("T")[0];
          }
        }
        const normEndDate = activeCustomRange?.endDate || new Date().toISOString().split("T")[0];

        const grids = await CurrencyRateRepository.getRatesForPeriod(businessId, normStartDate, normEndDate);
        if (active) {
          setNormalizationContext(grids);
        }
      } catch (err) {
        console.warn("[AnalyticsContext] Failed to fetch historical rate grids:", err);
      }
    };
    fetchGrids();
    return () => {
      active = false;
    };
  }, [businessId, activeCustomRange?.startDate, activeCustomRange?.endDate]);

  // Standardized Date Normalization Helpers
  const normalizeDateStr = (rawDate: any): string => toDateOnly(rawDate);

  const getAttendanceDate = (a: any): string => {
    if (!a) return "";
    const raw = a.date || a.date_str || a.dateStr || a.work_date || a.checkInDate || a.checkIn?.deviceDate || a.created_at || a.timestamp || a.checkIn?.timestamp;
    return normalizeDateStr(raw);
  };

  // Scope-filtered collections (filtered by business, branch, department, employee, status, currency WITHOUT stripping dates)
  // These allow AnalyticsEngine to calculate both CURRENT and PREVIOUS period trends.
  const scopedTransactions = useMemo(() => {
    return effectiveTransactions.filter((tx) => {
      const empId =
        tx.employeeId ||
        (tx as any).employee_id ||
        (tx as any).employeeUid ||
        (tx as any).employee_uid ||
        (tx as any).tellerId ||
        (tx as any).cashierId ||
        (tx as any).sellerId;
      const txBranch = tx.branchId || (tx as any).branch_id || (tx as any).cost_center_id || (empId ? empBranchMap.get(String(empId)) : undefined);
      const txDept = tx.departmentId || (tx as any).department_id || (empId ? empDeptMap.get(String(empId)) : undefined);

      if (!matchesScopedBranch(txBranch)) return false;
      if (!matchesScopedDept(txDept)) return false;
      if (!matchesScopedEmp(empId)) return false;
      if (filters.transactionType !== "ALL" && tx.type !== filters.transactionType) return false;
      if (filters.status !== "ALL" && tx.status !== filters.status) return false;

      return true;
    });
  }, [effectiveTransactions, filters.branchId, filters.departmentId, filters.employeeId, filters.transactionType, filters.status, empDeptMap, empBranchMap, selectedBranchObj, selectedDeptObj, selectedEmpObj]);

  const scopedInvoices = useMemo(() => {
    return (effectiveInvoices || []).filter((inv: any) => {
      const empId = inv.employeeId || inv.employee_id || inv.employeeUid || inv.employee_uid || inv.assignedTo;
      const invBranch = inv.branchId || inv.branch_id || inv.cost_center_id || (empId ? empBranchMap.get(String(empId)) : undefined);
      const invDept = inv.departmentId || inv.department_id || (empId ? empDeptMap.get(String(empId)) : undefined);

      if (!matchesScopedBranch(invBranch)) return false;
      if (!matchesScopedDept(invDept)) return false;
      if (!matchesScopedEmp(empId)) return false;
      if (filters.transactionType && filters.transactionType !== "ALL" && filters.transactionType !== "INCOME") return false;

      return true;
    });
  }, [effectiveInvoices, filters.branchId, filters.departmentId, filters.employeeId, filters.transactionType, empDeptMap, empBranchMap, selectedBranchObj, selectedDeptObj, selectedEmpObj]);

  const scopedAttendance = useMemo(() => {
    return effectiveAttendance.filter((rec) => {
      const rEmp = rec.employeeId || (rec as any).employee_id || (rec as any).employeeUid || (rec as any).employee_uid;
      const rBranch = rec.branchId || (rec as any).branch_id || (rEmp ? empBranchMap.get(String(rEmp)) : undefined);
      const rDept = rec.departmentId || (rec as any).department_id || (rEmp ? empDeptMap.get(String(rEmp)) : undefined);
      if (!matchesScopedBranch(rBranch)) return false;
      if (!matchesScopedDept(rDept)) return false;
      if (!matchesScopedEmp(rEmp)) return false;

      return true;
    });
  }, [effectiveAttendance, filters.branchId, filters.departmentId, filters.employeeId, empBranchMap, empDeptMap, selectedBranchObj, selectedDeptObj, selectedEmpObj]);

  const scopedPayrolls = useMemo(() => {
    return effectivePayrolls.filter((rec) => {
      const rEmpId = rec.employeeId || rec.employee_id || (rec as any).employeeUid || (rec as any).employee_uid;
      const rBranchId = rec.branch_id || (rec as any).branchId || (rEmpId ? empBranchMap.get(String(rEmpId)) : undefined);
      const rDeptId = rec.department_id || (rec as any).departmentId || (rEmpId ? empDeptMap.get(String(rEmpId)) : undefined);

      if (!matchesScopedBranch(rBranchId)) return false;
      if (!matchesScopedDept(rDeptId)) return false;
      if (!matchesScopedEmp(rEmpId)) return false;
      if (filters.status !== "ALL" && rec.status && rec.status !== filters.status) return false;

      return true;
    });
  }, [effectivePayrolls, filters.branchId, filters.departmentId, filters.employeeId, filters.status, empBranchMap, empDeptMap, selectedBranchObj, selectedDeptObj, selectedEmpObj]);

  const filteredTransactions = useMemo(() => {
    return scopedTransactions.filter((tx) => {
      const rawDate =
        tx.date ||
        (tx as any).transaction_date ||
        (tx as any).transactionDate ||
        (tx as any).effectiveAccountingDate ||
        (tx as any).effective_date ||
        (tx as any).date_str ||
        (tx as any).dateStr ||
        (tx as any).created_at ||
        (tx as any).createdAt ||
        (tx as any).timestamp;
      const txDate = normalizeDateStr(rawDate);
      return matchesDateFilter(txDate, filters.startDate, filters.endDate);
    });
  }, [scopedTransactions, filters.startDate, filters.endDate]);

  const filteredAttendance = useMemo(() => {
    return scopedAttendance.filter((rec) => {
      const attDate = getAttendanceDate(rec);
      return matchesDateFilter(attDate, filters.startDate, filters.endDate);
    });
  }, [scopedAttendance, filters.startDate, filters.endDate]);

  const filteredPayrolls = useMemo(() => {
    return scopedPayrolls.filter((rec) => {
      const pDate = resolveAnalyticsPayrollDate(rec, filters.accountingMode === "CASH");
      return matchesDateFilter(pDate, filters.startDate, filters.endDate);
    });
  }, [scopedPayrolls, filters.startDate, filters.endDate, filters.accountingMode]);

  // Filtered collections reflecting ExecutiveFilters for SSOT alignment (preserving active operational staff for attendance denominators)
  const filteredEmployees = useMemo(() => {
    return effectiveEmployees.filter((e) => {
      // 1. Exclude suspended, inactive or non-operational employees
      const status = (e.status || "").toString().toUpperCase();
      if (status === "SUSPENDED" || status === "SUSPENDU" || status === "INACTIVE" || status === "INACTIF" || e.isActive === false || (e as any).isActive === "false") {
        return false;
      }
      if (!isOperationalEmployee(e)) {
        return false;
      }

      const eBranch = e.branchId || (e as any).branch_id || (e as any).branchName;
      const eDept = e.departmentId || (e as any).department_id || (e as any).departmentName;
      if (!matchesScopedBranch(eBranch)) return false;
      if (!matchesScopedDept(eDept)) return false;
      if (!matchesScopedEmp(e.id)) return false;

      return true;
    });
  }, [
    effectiveEmployees,
    filters.branchId,
    filters.departmentId,
    filters.employeeId,
    selectedBranchObj,
    selectedDeptObj,
    selectedEmpObj,
  ]);

  const [snapshot, setSnapshot] = useState<AnalyticsSnapshot | null>(null);

  // Unified snapshot calculation (Asynchronous to prevent freezing the UI thread)
  useEffect(() => {
    if (!businessId) {
      setSnapshot(null);
      setIsCalculating(false);
      return;
    }

    console.debug("[AnalyticsContext] Triggering AnalyticsEngine.generateSnapshot recalculation:", {
      businessId,
      activeCustomRange,
      filters: {
        startDate: filters.startDate,
        endDate: filters.endDate,
        branchId: filters.branchId,
        departmentId: filters.departmentId,
      },
      scopedCounts: {
        employees: filteredEmployees.length,
        transactions: scopedTransactions.length,
        attendance: scopedAttendance.length,
        payrolls: scopedPayrolls.length,
      }
    });

    setIsCalculating(true);

    const timer = setTimeout(() => {
      try {
        const snap = AnalyticsEngine.generateSnapshot({
          period: "CUSTOM",
          customRange: activeCustomRange,
          employees: filteredEmployees,
          transactions: scopedTransactions,
          attendanceLogs: scopedAttendance,
          payrollRecords: scopedPayrolls,
          branches,
          departments,
          contracts: effectiveContracts,
          businessId: businessId || "",
          language: (language as "fr" | "ht" | "en") || "fr",
          activities: effectiveActivities,
          businessSettings: {
            ...businessSettings,
            ...business?.settings,
            ...(attendanceRules ? { attendanceRules } : {}),
            ...(attendanceRules?.workingDays && !business?.settings?.workingDays && !businessSettings?.workingDays
              ? { workingDays: attendanceRules.workingDays }
              : {}),
            ...(typeof (business?.settings?.standardHoursPerDay ?? businessSettings?.standardHoursPerDay ?? attendanceRules?.standardHoursPerDay) === "number"
              ? { standardHoursPerDay: business?.settings?.standardHoursPerDay ?? businessSettings?.standardHoursPerDay ?? attendanceRules?.standardHoursPerDay }
              : {}),
          },
          payrollCycles: effectiveCycles,
          invoices: scopedInvoices,
          accountingMode: filters.accountingMode || "CASH",
          normalizationContext,
        });
        console.debug("[AnalyticsContext] Snapshot recalculated successfully:", {
          generatedAt: snap.generatedAt,
          revenue: snap.revenue.currentValue,
          expenses: snap.expenses.currentValue,
          profit: snap.profit.currentValue,
          payrollCost: snap.payrollCost.currentValue,
          attendanceRate: snap.attendanceRate.currentValue,
        });
        setSnapshot(snap);
      } catch (err) {
        console.error("[ANALYTICS_CONTEXT] Failed to calculate asynchronous snapshot:", err);
      } finally {
        setIsCalculating(false);
      }
    }, 150);

    return () => clearTimeout(timer);
  }, [
    activeCustomRange,
    filteredEmployees,
    scopedTransactions,
    scopedAttendance,
    scopedPayrolls,
    scopedInvoices,
    branches,
    departments,
    effectiveContracts,
    businessId,
    language,
    effectiveActivities,
    businessSettings,
    business?.settings,
    attendanceRules,
    effectiveCycles,
    filters.accountingMode,
    normalizationContext,
  ]);

  useEffect(() => {
    const handleRebuilt = () => {
      AnalyticsRepository.invalidateCache();
      setRefreshTrigger((prev) => prev + 1);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("finops:snapshots_rebuilt", handleRebuilt);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("finops:snapshots_rebuilt", handleRebuilt);
      }
    };
  }, []);

  const refresh = () => {
    setRefreshTrigger(prev => prev + 1);
  };

  const status = useMemo(() => {
    if (errorOccurred) return "error";
    if (isSubscribedLoading) return "loading";
    if (isCalculating) return "syncing";
    return "syncing";
  }, [errorOccurred, isSubscribedLoading, isCalculating]);

  const comparisonPeriod = useMemo<AnalyticsPeriod>(() => {
    // For now, mapping same period or previous representation for comparison
    return period;
  }, [period]);

  const lastUpdated = useMemo<string | null>(() => {
    return snapshot ? snapshot.generatedAt : null;
  }, [snapshot]);

  const semanticEngine = useMemo(() => new SemanticAnalyticsEngine(), []);

  const runSemanticAnalytics = (selectedMonth: number | string, selectedYear: number) => {
    if (!businessId || state !== 'READY') return null;
    return semanticEngine.runAnalytics(
      businessId,
      selectedMonth,
      selectedYear,
      effectiveTransactions,
      effectivePayrolls,
      effectiveAttendance,
      effectiveEmployees,
      departments
    );
  };

  const explainKPI = (kpiId: string, dimension: any, selectedMonth: number | string, selectedYear: number) => {
    if (!businessId) return null;
    return semanticEngine.explainKPI(
      businessId,
      selectedMonth,
      selectedYear,
      kpiId,
      dimension,
      effectiveTransactions,
      effectivePayrolls,
      effectiveAttendance,
      effectiveEmployees,
      departments,
      branches
    );
  };

  return (
    <AnalyticsContext.Provider
      value={{
        period,
        setPeriod,
        customRange,
        setCustomRange,
        snapshot,
        isLoading: isSubscribedLoading || isCalculating,
        employees: filteredEmployees,
        transactions: filteredTransactions,
        attendanceLogs: filteredAttendance,
        payrollRecords: filteredPayrolls,
        contracts: effectiveContracts,
        // Part 3 compliant aliases & values
        loading: isSubscribedLoading || isCalculating,
        refresh,
        selectedPeriod: period,
        setSelectedPeriod: setPeriod,
        comparisonPeriod,
        lastUpdated,
        status,
        // Semantic V1.5 engine fields
        semanticEngine,
        runSemanticAnalytics,
        explainKPI,
        normalizationContext,
      }}
    >
      {children}
    </AnalyticsContext.Provider>
  );
};

export const useAnalytics = () => {
  const ctx = useContext(AnalyticsContext);
  if (!ctx) {
    throw new Error("useAnalytics must be inside an AnalyticsProvider");
  }
  return ctx;
};

export const useOptionalAnalytics = () => {
  return useContext(AnalyticsContext);
};
