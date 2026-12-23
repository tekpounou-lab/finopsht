// src/hooks/useAnalyticsSubscriptions.ts
import { useState, useEffect, useMemo } from "react";
import { collection, limit, orderBy } from "firebase/firestore";
import { db } from "../lib/firebase";
import { tenantQuery } from "../services/firestore/realtimeManager";
import { FirestoreRealtimeManager } from "../services/firestore/FirestoreRealtimeManager";
import { toDateOnly } from "../utils/dateNormalization";
import {
  Employee,
  LedgerTransaction,
  AttendanceRecord,
  PayrollRecord,
  Department,
  Branch,
  EmployeeContract,
  EmployeeDepartmentActivity,
  PayrollCycle,
} from "../types";

import { InvoiceRepository } from "../repositories/crm/InvoiceRepository";
import type { Invoice } from "../types/crm";
import { isFirestoreQuotaExhausted } from "../utils/resilientFirestore";

export interface AnalyticsSubscriptions {
  employees: Employee[];
  transactions: LedgerTransaction[];
  attendance: AttendanceRecord[];
  payrollRecords: PayrollRecord[];
  payrollCycles: PayrollCycle[];
  departments: Department[];
  branches: Branch[];
  departmentActivities: EmployeeDepartmentActivity[];
  contracts: EmployeeContract[];
  invoices: Invoice[];
  isLoading: boolean;
  error: string | null;
}

import { canMountGlobalLedgerListener } from "./useRealtimeEnterpriseSync";

export const ANALYTICS_LEDGER_LIMIT = 500;

/**
 * Deterministic normalization & descending business-date sort for Analytics ledger transactions (Gate 15A O-02).
 * Matches Firestore `orderBy("date", "desc")` without contradicting it; malformed/missing dates sort deterministically last.
 */
export function sortAnalyticsLedgerTransactions(
  items: LedgerTransaction[],
  maxItems: number = ANALYTICS_LEDGER_LIMIT
): LedgerTransaction[] {
  const normalizedKey = (tx: LedgerTransaction): string => {
    const raw =
      tx.date ||
      (tx as any).transaction_date ||
      (tx as any).transactionDate ||
      (tx as any).createdAt ||
      (tx as any).created_at ||
      "";
    const norm = toDateOnly(raw);
    return norm || "";
  };

  return [...items]
    .sort((a, b) => {
      const ka = normalizedKey(a);
      const kb = normalizedKey(b);
      if (ka && kb) return kb.localeCompare(ka);
      if (kb) return 1;
      if (ka) return -1;
      return String(b.id || "").localeCompare(String(a.id || ""));
    })
    .slice(0, maxItems);
}

export function buildAnalyticsLedgerQuery(businessId: string) {
  return tenantQuery(
    collection(db, "ledger_transactions"),
    businessId,
    orderBy("date", "desc"),
    limit(ANALYTICS_LEDGER_LIMIT)
  );
}

export function useAnalyticsSubscriptions(
  businessId: string,
  role?: string | null
): AnalyticsSubscriptions {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [transactions, setTransactions] = useState<LedgerTransaction[]>([]);
  const [attendance, setAttendance] = useState<AttendanceRecord[]>([]);
  const [payrollRecords, setPayrollRecords] = useState<PayrollRecord[]>([]);
  const [payrollCycles, setPayrollCycles] = useState<PayrollCycle[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [departmentActivities, setDepartmentActivities] = useState<EmployeeDepartmentActivity[]>([]);
  const [contracts, setContracts] = useState<EmployeeContract[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);

  const [loadingStates, setLoadingStates] = useState({
    emp: true,
    tx: true,
    att: true,
    pay: true,
    cycle: true,
    dept: true,
    branch: true,
    activity: true,
    contract: true,
  });

  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!businessId || isFirestoreQuotaExhausted()) {
      setEmployees([]);
      setTransactions([]);
      setAttendance([]);
      setPayrollRecords([]);
      setPayrollCycles([]);
      setDepartments([]);
      setBranches([]);
      setDepartmentActivities([]);
      setContracts([]);
      setInvoices([]);
      setLoadingStates({
        emp: false,
        tx: false,
        att: false,
        pay: false,
        cycle: false,
        dept: false,
        branch: false,
        activity: false,
        contract: false,
      });
      return;
    }

    setLoadingStates({
      emp: true,
      tx: true,
      att: true,
      pay: true,
      cycle: true,
      dept: true,
      branch: true,
      activity: true,
      contract: true,
    });
    setError(null);

    console.debug(`[useAnalyticsSubscriptions] Initializing subscriptions for businessId: ${businessId}`);

    // 1. Employees query (avoid unindexed composite orderBy; sort in memory)
    const qEmp = tenantQuery(collection(db, "employees"), businessId, limit(500));
    const unsubEmp = FirestoreRealtimeManager.registerListener(
      `employees:${businessId}`,
      "employees",
      qEmp,
      (data) => {
        const sorted = [...(data as Employee[])].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
        console.debug(`[useAnalyticsSubscriptions] Loaded ${sorted.length} employees`);
        setEmployees(sorted);
        setLoadingStates((prev) => ({ ...prev, emp: false }));
      }
    );

    // 2. Transactions query (Gate 15A O-02 + Gate TILL-02C: skip tenant-wide listener for roles without global ledger access)
    const allowGlobalLedger = role === undefined || role === null ? true : canMountGlobalLedgerListener(role);
    let unsubTx = () => {};
    if (allowGlobalLedger) {
      const qTx = buildAnalyticsLedgerQuery(businessId);
      unsubTx = FirestoreRealtimeManager.registerListener(
        `transactions:${businessId}:date:desc:${ANALYTICS_LEDGER_LIMIT}`,
        "transactions",
        qTx,
        (data) => {
          const sorted = sortAnalyticsLedgerTransactions(data as LedgerTransaction[], ANALYTICS_LEDGER_LIMIT);
          console.debug(`[useAnalyticsSubscriptions] Loaded ${sorted.length} transactions`);
          setTransactions(sorted);
          setLoadingStates((prev) => ({ ...prev, tx: false }));
        }
      );
    } else {
      setTransactions([]);
      setLoadingStates((prev) => ({ ...prev, tx: false }));
    }

    // 3. Attendance queries (combining attendance_logs and attendance_records)
    let logsDataArr: AttendanceRecord[] = [];
    let recordsDataArr: AttendanceRecord[] = [];

    const updateCombinedAttendance = () => {
      const combinedMap = new Map<string, AttendanceRecord>();
      recordsDataArr.forEach((item) => {
        if (item.id) combinedMap.set(item.id, item);
      });
      logsDataArr.forEach((item) => {
        if (!item.id) return;
        const existing = combinedMap.get(item.id);
        if (!existing) {
          combinedMap.set(item.id, item);
        } else {
          combinedMap.set(item.id, {
            ...existing,
            ...item,
            checkIn: item.checkIn || existing.checkIn,
            checkOut: item.checkOut || existing.checkOut,
            realHours: item.realHours || existing.realHours || 0,
            status: item.checkOut ? (item.status || existing.status) : existing.status,
          });
        }
      });
      const merged = Array.from(combinedMap.values());
      console.debug(`[useAnalyticsSubscriptions] Combined ${merged.length} attendance records`);
      setAttendance(merged);
      setLoadingStates((prev) => ({ ...prev, att: false }));
    };

    const qAttLogs = tenantQuery(collection(db, "attendance_logs"), businessId, limit(500));
    const unsubAttLogs = FirestoreRealtimeManager.registerListener(
      `attendance_logs:${businessId}`,
      "attendance_logs",
      qAttLogs,
      (data) => {
        logsDataArr = data as AttendanceRecord[];
        updateCombinedAttendance();
      }
    );

    const qAttRecords = tenantQuery(collection(db, "attendance_records"), businessId, limit(500));
    const unsubAttRecords = FirestoreRealtimeManager.registerListener(
      `attendance_records:${businessId}`,
      "attendance_records",
      qAttRecords,
      (data) => {
        recordsDataArr = data as AttendanceRecord[];
        updateCombinedAttendance();
      }
    );

    // 4. Payroll Records query
    const qPay = tenantQuery(collection(db, "payroll_records"), businessId, limit(500));
    const unsubPay = FirestoreRealtimeManager.registerListener(
      `payroll_records:${businessId}`,
      "payroll_records",
      qPay,
      (data) => {
        console.debug(`[useAnalyticsSubscriptions] Loaded ${data.length} payroll records`);
        setPayrollRecords(data as PayrollRecord[]);
        setLoadingStates((prev) => ({ ...prev, pay: false }));
      }
    );

    // 4b. Payroll Cycles query
    const qCycle = tenantQuery(collection(db, "payroll_cycles"), businessId, limit(100));
    const unsubCycle = FirestoreRealtimeManager.registerListener(
      `payroll_cycles:${businessId}`,
      "payroll_cycles",
      qCycle,
      (data) => {
        console.debug(`[useAnalyticsSubscriptions] Loaded ${data.length} payroll cycles`);
        setPayrollCycles(data as PayrollCycle[]);
        setLoadingStates((prev) => ({ ...prev, cycle: false }));
      }
    );

    // 5. Departments query (avoid unindexed composite orderBy; sort in memory)
    const qDept = tenantQuery(collection(db, "departments"), businessId, limit(200));
    const unsubDept = FirestoreRealtimeManager.registerListener(
      `departments:${businessId}`,
      "departments",
      qDept,
      (data) => {
        const sorted = [...(data as Department[])].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
        setDepartments(sorted);
        setLoadingStates((prev) => ({ ...prev, dept: false }));
      }
    );

    // 6. Branches query
    const qBranch = tenantQuery(collection(db, "branches"), businessId, limit(100));
    const unsubBranch = FirestoreRealtimeManager.registerListener(
      `branches:${businessId}`,
      "branches",
      qBranch,
      (data) => {
        setBranches(data as Branch[]);
        setLoadingStates((prev) => ({ ...prev, branch: false }));
      }
    );

    // 7. Employee Department Activity query
    const qAct = tenantQuery(collection(db, "employee_department_activity"), businessId, limit(500));
    const unsubAct = FirestoreRealtimeManager.registerListener(
      `employee_department_activity:${businessId}`,
      "employee_department_activity",
      qAct,
      (data) => {
        setDepartmentActivities(data as EmployeeDepartmentActivity[]);
        setLoadingStates((prev) => ({ ...prev, activity: false }));
      }
    );

    // 8. Employee Contracts query
    const qCont = tenantQuery(collection(db, "employee_contracts"), businessId, limit(500));
    const unsubCont = FirestoreRealtimeManager.registerListener(
      `employee_contracts:${businessId}`,
      "employee_contracts",
      qCont,
      (data) => {
        setContracts(data as EmployeeContract[]);
        setLoadingStates((prev) => ({ ...prev, contract: false }));
      }
    );

    // 9. CRM Invoices subcollection
    const unsubInvoices = InvoiceRepository.subscribeToInvoices(
      businessId,
      (data) => {
        setInvoices(data);
      },
      (err) => {
        console.warn("[useAnalyticsSubscriptions] Invoice subscription notice:", err);
      }
    );

    return () => {
      unsubEmp();
      unsubTx();
      unsubAttLogs();
      unsubAttRecords();
      unsubPay();
      unsubCycle();
      unsubDept();
      unsubBranch();
      unsubAct();
      unsubCont();
      unsubInvoices();
    };
  }, [businessId, role]);

  const isLoading = useMemo(() => {
    return Object.values(loadingStates).some((loading) => loading);
  }, [loadingStates]);

  return {
    employees,
    transactions,
    attendance,
    payrollRecords,
    payrollCycles,
    departments,
    branches,
    departmentActivities,
    contracts,
    invoices,
    isLoading,
    error,
  };
}
