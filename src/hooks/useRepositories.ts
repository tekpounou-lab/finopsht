import { useState, useEffect, useMemo } from "react";
import { collection, limit, orderBy, doc, DocumentReference, onSnapshot, where, query } from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "../lib/firebase";
import { useIdentity } from "../modules/identity/IdentityContext";
import { PlanningDomainService } from "../domains/planning/services/PlanningDomainService";
import { useRealtimeSubscription, QueryFilter } from "./useRealtimeSubscription";
import { 
  Employee, 
  LedgerTransaction, 
  AttendanceRecord, 
  PayrollRecord, 
  ERPEvent, 
  ForensicLog, 
  Invitation, 
  EmployeeContract, 
  LeaveRecord, 
  PayrollInputSnapshot, 
  OvertimeRequest, 
  AbsenceEvent, 
  SalaryStructure, 
  PayrollProfile, 
  SalaryAdvance, 
  PayrollBonus, 
  PayrollDeduction, 
  Payslip, 
  EmployeeBadge, 
  CompensationModelConfig, 
  PayrollPolicyConfig, 
  RoleProfile, 
  Branch, 
  Department 
} from "../types";
import { tenantQuery, realtimeManager } from "../services/firestore/realtimeManager";
import { SubscriptionAccessControl } from "../services/security/SubscriptionAccessControl";
import { InvoiceRepository } from "../repositories/crm/InvoiceRepository";
import type { Invoice } from "../types/crm";
import { logger } from "../services/observability/Logger";

export function useCompensationModels(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<CompensationModelConfig>(
    "compensation_models",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 100 }
  );
  return data;
}

export function usePayrollPolicies(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<PayrollPolicyConfig>(
    "payroll_policies",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 100 }
  );
  return data;
}

export function useRoleProfiles(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<RoleProfile>(
    "role_profiles",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 100 }
  );
  return data;
}

const TENANT_HR_PAYROLL_READER_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "MANAGER",
  "ACCOUNTANT",
  "AUDITOR",
  "HR_PAYROLL"
]);

function canReadAllEmployeesInTenant(role?: string): boolean {
  const upper = String(role || "").toUpperCase();
  return TENANT_HR_PAYROLL_READER_ROLES.has(upper) || upper === "SUPERVISOR";
}

function canReadAllHrPayrollInTenant(role?: string): boolean {
  return TENANT_HR_PAYROLL_READER_ROLES.has(String(role || "").toUpperCase());
}

export function useEmployees(business_id: string | undefined) {
  const { identity } = useIdentity();
  const role = identity?.role;
  const canSubscribeEmployees = Boolean(
    business_id &&
      role &&
      SubscriptionAccessControl.canSubscribeToCollection("employees", role)
  );
  const canReadAll = canReadAllEmployeesInTenant(role);
  const selfUid = identity?.user_uid;
  const filters = useMemo<QueryFilter[]>(() => {
    if (!business_id || !canSubscribeEmployees) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (!canReadAll && selfUid) {
      arr.push({ field: "firebase_uid", operator: "==", value: selfUid });
    }
    return arr;
  }, [business_id, canSubscribeEmployees, canReadAll, selfUid]);

  const { data } = useRealtimeSubscription<Employee>(
    "employees",
    filters,
    {
      enabled: canSubscribeEmployees && Boolean(canReadAll || selfUid),
      businessId: business_id,
      limitCount: canReadAll ? 500 : 10,
      deps: [role, selfUid]
    }
  );

  return useMemo(() => {
    if (canSubscribeEmployees && data && data.length > 0) return data;
    if (
      !canReadAll &&
      identity?.employee &&
      business_id &&
      identity.employee.business_id === business_id
    ) {
      return [identity.employee as Employee];
    }
    return canSubscribeEmployees ? data : [];
  }, [data, canSubscribeEmployees, canReadAll, identity?.employee, business_id]);
}

export { useLedgerTransactions } from "./useLedgerTransactions";

const TENANT_ATTENDANCE_READER_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "CFO",
  "DIRECTOR",
  "MANAGER",
  "SUPERVISOR",
  "TEAM_LEADER",
  "HR_MANAGER",
  "PAYROLL_MANAGER",
  "HR_PAYROLL",
  "ACCOUNTANT",
  "AUDITOR",
  "KIOSK",
  "KIOSK_OPERATOR"
]);

function canReadAllAttendanceInTenant(role?: string): boolean {
  return TENANT_ATTENDANCE_READER_ROLES.has(String(role || "").toUpperCase());
}

export function useAttendanceRecords(business_id: string | undefined) {
  const { identity } = useIdentity();
  const canReadAll = canReadAllAttendanceInTenant(identity?.role);
  const selfEmpId = identity?.employee?.id || identity?.user_uid;

  const filters = useMemo<QueryFilter[]>(() => {
    if (!business_id) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (!canReadAll && selfEmpId) {
      arr.push({ field: "employeeId", operator: "==", value: selfEmpId });
    }
    return arr;
  }, [business_id, canReadAll, selfEmpId]);

  const queryEnabled = Boolean(business_id && (canReadAll || selfEmpId));

  const { data: logsData } = useRealtimeSubscription<AttendanceRecord>(
    "attendance_logs",
    filters,
    {
      enabled: queryEnabled,
      businessId: business_id,
      orderByField: "date",
      orderDirection: "desc",
      limitCount: canReadAll ? 500 : 250,
      deps: [identity?.role, selfEmpId]
    }
  );

  const { data: recordsData } = useRealtimeSubscription<AttendanceRecord>(
    "attendance_records",
    filters,
    {
      enabled: queryEnabled,
      businessId: business_id,
      orderByField: "date",
      orderDirection: "desc",
      limitCount: canReadAll ? 500 : 250,
      deps: [identity?.role, selfEmpId]
    }
  );

  return useMemo(() => {
    const map = new Map<string, AttendanceRecord>();

    if (recordsData && recordsData.length > 0) {
      for (const item of recordsData) {
        if (item.id) map.set(item.id, item);
      }
    }

    if (logsData && logsData.length > 0) {
      for (const item of logsData) {
        if (!item.id) continue;
        const existing = map.get(item.id);
        if (!existing) {
          map.set(item.id, item);
        } else {
          const isFlaggedOrIncomplete =
            item.status === "FLAGGED" ||
            item.status === "INCOMPLETE" ||
            existing.status === "FLAGGED" ||
            existing.status === "INCOMPLETE" ||
            Boolean(item.isIncomplete || existing.isIncomplete);

          const mergedHours = isFlaggedOrIncomplete
            ? 0
            : (typeof item.realHours === "number" && item.realHours > 0
                ? item.realHours
                : (typeof existing.realHours === "number" ? existing.realHours : 0));

          map.set(item.id, {
            ...existing,
            ...item,
            checkIn: item.checkIn || existing.checkIn,
            checkOut: item.checkOut || existing.checkOut,
            realHours: mergedHours,
            actualHours: isFlaggedOrIncomplete ? 0 : (item.actualHours ?? existing.actualHours ?? mergedHours),
            paidHours: isFlaggedOrIncomplete ? 0 : (item.paidHours ?? existing.paidHours),
            status: isFlaggedOrIncomplete
              ? (item.status === "FLAGGED" || existing.status === "FLAGGED" ? "FLAGGED" : "INCOMPLETE")
              : (item.checkOut ? (item.status || existing.status) : (existing.status || item.status))
          });
        }
      }
    }

    return Array.from(map.values()).sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  }, [logsData, recordsData]);
}

export function usePayrollRecords(business_id: string | undefined) {
  const { identity } = useIdentity();
  const canReadAll = canReadAllHrPayrollInTenant(identity?.role);
  const rawLinkedEmpId = String(
    identity?.employee?.id ||
      (identity as any)?.employee_id ||
      (identity as any)?.employeeId ||
      ""
  ).trim();
  const hasReliableEmployeeLink =
    rawLinkedEmpId.length > 0 &&
    rawLinkedEmpId !== "emp_default" &&
    rawLinkedEmpId !== "undefined" &&
    rawLinkedEmpId !== "null";
  const selfEmpId = hasReliableEmployeeLink ? rawLinkedEmpId : "";

  useEffect(() => {
    if (business_id && !canReadAll && identity?.role === "EMPLOYEE" && !hasReliableEmployeeLink) {
      logger.warn(
        "[usePayrollRecords] Fail-closed: authenticated EMPLOYEE has no reliable linked employeeId; payroll_records subscription disabled."
      );
    }
  }, [business_id, canReadAll, identity?.role, hasReliableEmployeeLink]);

  const filters: QueryFilter[] = useMemo(() => {
    if (!business_id) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (!canReadAll) {
      if (!selfEmpId) return [];
      arr.push({ field: "employeeId", operator: "==", value: selfEmpId });
    }
    return arr;
  }, [business_id, canReadAll, selfEmpId]);

  const { data } = useRealtimeSubscription<PayrollRecord>(
    "payroll_records",
    filters,
    { 
      enabled: Boolean(business_id && (canReadAll || (identity?.role === "EMPLOYEE" && hasReliableEmployeeLink))),
      businessId: business_id,
      limitCount: 500,
      deps: [identity?.role, selfEmpId],
      selfScopedPayroll:
        !canReadAll && business_id && selfEmpId
          ? { actorEmployeeId: selfEmpId, expectedBusinessId: business_id }
          : undefined,
    }
  );

  return useMemo(() => {
    const rawList = (data || []).filter((r) => !(r as any).deleted && (r as any).deleted !== "true");
    
    // RBAC Scope Check for EMPLOYEE role (defense-in-depth alongside Firestore Rules)
    if (identity?.role === "EMPLOYEE") {
      if (!selfEmpId) return [];
      const userEmail = (identity.employee?.email || identity.email || "").toLowerCase().trim();
      
      return rawList.filter((r) =>
        r.employeeId === selfEmpId ||
        r.employee_id === selfEmpId ||
        (r as any).user_uid === identity.user_uid ||
        (userEmail && (r as any).employee_email && (r as any).employee_email.toLowerCase().trim() === userEmail)
      );
    }

    return rawList;
  }, [data, identity?.role, selfEmpId, identity?.employee?.email, identity?.user_uid, identity?.email]);
}

export function useEvents(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<ERPEvent>(
    "events",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { 
      enabled: Boolean(business_id), 
      businessId: business_id,
      orderByField: "timestamp",
      orderDirection: "desc",
      limitCount: 100
    }
  );
  return data;
}

export function useForensicLogs(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<ForensicLog>(
    "forensic_logs",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { 
      enabled: Boolean(business_id), 
      businessId: business_id,
      orderByField: "timestamp",
      orderDirection: "desc",
      limitCount: 200
    }
  );
  return data;
}

export function useInvitations(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<Invitation>(
    "invitations",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 300 }
  );
  return data;
}

export function useReadNotifications(userId: string | undefined) {
  const [readIds, setReadIds] = useState<string[]>([]);
  useEffect(() => {
    if (!userId) {
      setReadIds([]);
      return;
    }
    const q = doc(db, "user_preferences", userId);
    const key = `user_preferences:${userId}`;

    const unsubscribe = realtimeManager.subscribe(key, q, (docSnap) => {
      if (docSnap.exists()) {
        setReadIds(docSnap.data().readNotificationIds || []);
      } else {
        setReadIds([]);
      }
    }, (error) => {
      console.warn("[Read Notifications Sync] Error fetching user preferences:", error);
    }, {
      collectionPath: "user_preferences",
      scopeType: "self_uid",
      ownerUid: userId,
    });
    return () => unsubscribe();
  }, [userId]);

  const updateReadIds = (updateFn: string[] | ((prev: string[]) => string[])) => {
    setReadIds((prev) => {
      const rawNext = typeof updateFn === "function" ? updateFn(prev) : updateFn;
      const deduped = Array.from(
        new Set((rawNext || []).filter((id): id is string => typeof id === "string" && id.trim().length > 0))
      );
      const nextIds = deduped.length > 500 ? deduped.slice(deduped.length - 500) : deduped;
      if (userId) {
        import("firebase/firestore").then(({ setDoc, doc }) => {
          setDoc(doc(db, "user_preferences", userId), { readNotificationIds: nextIds }, { merge: true }).catch(console.error);
        });
      }
      return nextIds;
    });
  };

  return [readIds, updateReadIds] as const;
}

export function useEmployeeContracts(business_id: string | undefined) {
  const { identity } = useIdentity();
  const canReadAll = canReadAllHrPayrollInTenant(identity?.role);
  const selfEmpId = identity?.employee?.id || identity?.user_uid;
  const filters: QueryFilter[] = useMemo(() => {
    if (!business_id) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (!canReadAll && selfEmpId) {
      arr.push({ field: "employeeId", operator: "==", value: selfEmpId });
    }
    return arr;
  }, [business_id, canReadAll, selfEmpId]);

  const { data } = useRealtimeSubscription<EmployeeContract>(
    "employee_contracts",
    filters,
    {
      enabled: Boolean(business_id && (canReadAll || selfEmpId)),
      businessId: business_id,
      limitCount: 500,
      deps: [identity?.role, selfEmpId]
    }
  );
  return data;
}

export function useLeaves(business_id: string | undefined) {
  const { identity } = useIdentity();
  const filters = useMemo(() => {
    if (!business_id) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (identity?.role === "EMPLOYEE") {
      const empId = identity.employee?.id || identity.user_uid;
      if (empId) {
        arr.push({ field: "employeeId", operator: "==", value: empId });
      }
    }
    return arr;
  }, [business_id, identity?.role, identity?.employee?.id, identity?.user_uid]);

  const { data } = useRealtimeSubscription<LeaveRecord>(
    "leaves",
    filters,
    { 
      enabled: Boolean(business_id), 
      businessId: business_id,
      limitCount: 300,
      deps: [identity?.user_uid]
    }
  );
  return data;
}

export function useShifts(business_id: string | undefined) {
  const { identity } = useIdentity();
  const employees = useEmployees(business_id);
  const { data: rawShifts } = useRealtimeSubscription<any>(
    "shifts",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 500 }
  );

  const shifts = useMemo(() => {
    if (!identity) return [];
    const actor = identity.employee || {
      id: identity.user_uid,
      role: identity.role || "EMPLOYEE",
    };
    return PlanningDomainService.filterVisibleShifts(rawShifts, actor as any, employees);
  }, [rawShifts, employees, identity]);

  return shifts;
}

export function useShiftTemplates(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<any>(
    "shift_templates",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 200 }
  );
  return data;
}

export function useEmployeeAssignments(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<any>(
    "employee_assignments",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 500 }
  );
  return data;
}

export function usePayrollInputsSnapshots(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<PayrollInputSnapshot>(
    "payroll_inputs_snapshots",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 100 }
  );
  return data;
}

export function useOvertimeRequests(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<OvertimeRequest>(
    "overtime_requests",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 300 }
  );
  return data;
}

export function useAbsenceEvents(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<AbsenceEvent>(
    "absence_events",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 300 }
  );
  return data;
}

export function useSalaryStructures(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<SalaryStructure>(
    "salary_structures",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 200 }
  );
  return data;
}

export function usePayrollProfiles(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<PayrollProfile>(
    "payroll_profiles",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 500 }
  );
  return data;
}

export function useSalaryAdvances(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<SalaryAdvance>(
    "salary_advances",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 300 }
  );
  return data;
}

export function usePayrollBonuses(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<PayrollBonus>(
    "payroll_bonuses",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 300 }
  );
  return data;
}

export function usePayrollDeductions(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<PayrollDeduction>(
    "payroll_deductions",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 300 }
  );
  return data;
}

export function usePayslips(business_id: string | undefined) {
  const { identity } = useIdentity();
  const canReadAll = canReadAllHrPayrollInTenant(identity?.role);
  const selfEmpId = identity?.employee?.id || identity?.user_uid;
  const filters: QueryFilter[] = useMemo(() => {
    if (!business_id) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (!canReadAll && selfEmpId) {
      arr.push({ field: "employeeId", operator: "==", value: selfEmpId });
    }
    return arr;
  }, [business_id, canReadAll, selfEmpId]);

  const { data } = useRealtimeSubscription<Payslip>(
    "payslips",
    filters,
    {
      enabled: Boolean(business_id && (canReadAll || selfEmpId)),
      businessId: business_id,
      limitCount: 500,
      deps: [identity?.role, selfEmpId]
    }
  );
  return data;
}

export function useEmployeeBadges(business_id: string | undefined) {
  const { identity } = useIdentity();
  const canReadAll = canReadAllAttendanceInTenant(identity?.role);
  const selfEmpId = identity?.employee?.id || identity?.user_uid;

  const filters = useMemo<QueryFilter[]>(() => {
    if (!business_id) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (!canReadAll && selfEmpId) {
      arr.push({ field: "employeeId", operator: "==", value: selfEmpId });
    }
    return arr;
  }, [business_id, canReadAll, selfEmpId]);

  const { data } = useRealtimeSubscription<EmployeeBadge>(
    "employee_badges",
    filters,
    {
      enabled: Boolean(business_id && (canReadAll || selfEmpId)),
      businessId: business_id,
      limitCount: canReadAll ? 500 : 20,
      deps: [identity?.role, selfEmpId]
    }
  );
  return data;
}

export function useAttendanceRules(business_id: string | undefined) {
  const [rules, setRules] = useState<any | null>(null);
  useEffect(() => {
    if (!business_id) return;
    const docRef = doc(db, "attendance_rules", business_id);
    const key = `attendance_rules:${business_id}`;
    
    const unsubscribe = realtimeManager.subscribe(key, docRef, (snap) => {
      if (snap.exists()) {
        setRules(snap.data());
      } else {
        setRules({
          business_id,
          timezone: "America/Port-au-Prince",
          workingDays: [1, 2, 3, 4, 5],
          standardHoursPerDay: 8,
          lateToleranceMinutes: 15,
          criticalLateMinutes: 60,
          nightShiftStart: "18:00",
          nightShiftEnd: "06:00",
          overtimeRate: 1.5,
          updatedAt: new Date().toISOString()
        });
      }
    }, (error) => {
      console.warn("Firestore rules fetch error:", error);
    });
    return () => unsubscribe();
  }, [business_id]);
  return rules;
}

export function useBranchDepartmentLinks(business_id: string | undefined) {
  const { data } = useRealtimeSubscription<any>(
    "branch_department_links",
    business_id ? [{ field: "business_id", operator: "==", value: business_id }] : [],
    { enabled: Boolean(business_id), businessId: business_id, limitCount: 200 }
  );
  return data;
}

export function useBranches(business_id: string | undefined) {
  const { identity } = useIdentity();
  const role = identity?.role;
  const canSubscribeBranches = Boolean(
    business_id &&
      role &&
      SubscriptionAccessControl.canSubscribeToCollection("branches", role)
  );
  const { data } = useRealtimeSubscription<Branch>(
    "branches",
    canSubscribeBranches && business_id
      ? [{ field: "business_id", operator: "==", value: business_id }]
      : [],
    {
      enabled: canSubscribeBranches,
      businessId: business_id,
      limitCount: 100,
      deps: [role],
    }
  );
  return canSubscribeBranches ? data : [];
}

export function useDepartments(business_id: string | undefined) {
  const { identity } = useIdentity();
  const role = identity?.role;
  const canSubscribeDepartments = Boolean(
    business_id &&
      role &&
      SubscriptionAccessControl.canSubscribeToCollection("departments", role)
  );
  const { data } = useRealtimeSubscription<Department>(
    "departments",
    canSubscribeDepartments && business_id
      ? [{ field: "business_id", operator: "==", value: business_id }]
      : [],
    {
      enabled: canSubscribeDepartments,
      businessId: business_id,
      limitCount: 200,
      deps: [role],
    }
  );
  return canSubscribeDepartments ? data : [];
}

export function useInvoices(business_id: string | undefined) {
  const [invoices, setInvoices] = useState<Invoice[]>([]);

  useEffect(() => {
    if (!business_id) {
      setInvoices([]);
      return;
    }

    const unsubscribe = InvoiceRepository.subscribeToInvoices(
      business_id,
      (data) => setInvoices(data),
      (err) => console.warn("[useInvoices] Invoice subscription notice:", err)
    );

    return () => unsubscribe();
  }, [business_id]);

  return invoices;
}
