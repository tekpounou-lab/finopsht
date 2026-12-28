import { useState, useEffect, useMemo, useCallback } from "react";
import { safeFetchJson } from "../utils/safeFetch";
import { CacheInvalidationService } from "../services/performance/CacheInvalidationService";
import {
  AttendanceReadError,
  classifyAttendanceReadError,
  isScopedSupervisionAttendanceRole,
  isTenantWideAttendanceReaderRole,
} from "../domains/attendance/scopedAttendancePolicy";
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

export interface AttendanceRecordsState {
  data: AttendanceRecord[];
  loading: boolean;
  error: AttendanceReadError | null;
  retry: () => void;
  scopedLeaves: LeaveRecord[] | null;
  allowedTeamEmployeeIds: string[] | null;
  timezone: string | null;
}

/**
 * GATE ATTENDANCE-PLANNING-02A — Rules-compatible, fail-closed attendance hook.
 *
 * - Group A (TENANT_WIDE_ATTENDANCE_READER_ROLES — exact mirror of firestore.rules:370):
 *   Firestore realtime subscription using existing `(business_id ASC, date DESC)` index.
 * - Group B (MANAGER, SUPERVISOR, TEAM_LEADER):
 *   NEVER emits a tenant-wide Firestore `list` query (rejected by Rules -> silent []).
 *   Uses server-authoritative `GET /api/attendance/scoped` instead, also returning
 *   server-scoped team leaves and business timezone.
 * - Group C (self-only roles: HEAD_TELLER, MASTER_HEAD_TELLER, SENIOR_TELLER,
 *   JUNIOR_TELLER, EMPLOYEE, unknown):
 *   Self-scoped Firestore query using existing `(business_id ASC, employeeId ASC, date DESC)`
 *   composite index; fails closed if no reliable self employeeId exists.
 *
 * Authorization/network errors are ALWAYS surfaced via `error` — never disguised as `[]`.
 */
export function useAttendanceRecordsState(business_id: string | undefined): AttendanceRecordsState {
  const { identity } = useIdentity();
  const role = String(identity?.role || "").trim().toUpperCase();
  const isTenantWide = isTenantWideAttendanceReaderRole(role);
  const isScopedSupervision = isScopedSupervisionAttendanceRole(role);
  const isSelfOnly = Boolean(role) && !isTenantWide && !isScopedSupervision;

  const rawEmpId = String(
    identity?.employee?.id ||
      (identity as any)?.employee_id ||
      (identity as any)?.employeeId ||
      ""
  ).trim();
  const hasReliableEmpId =
    rawEmpId.length > 0 &&
    rawEmpId !== "emp_default" &&
    rawEmpId !== "emp_owner_self" &&
    rawEmpId !== "undefined" &&
    rawEmpId !== "null";
  const selfEmpId = hasReliableEmpId ? rawEmpId : String(identity?.user_uid || "").trim();

  const filters = useMemo<QueryFilter[]>(() => {
    if (!business_id) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (isSelfOnly && selfEmpId) {
      arr.push({ field: "employeeId", operator: "==", value: selfEmpId });
    }
    return arr;
  }, [business_id, isSelfOnly, selfEmpId]);

  const firestoreEnabled = Boolean(
    business_id && !isScopedSupervision && (isTenantWide || (isSelfOnly && selfEmpId))
  );

  const {
    data: logsData,
    loading: logsLoading,
    error: logsError,
    refresh: refreshLogs,
  } = useRealtimeSubscription<AttendanceRecord>(
    "attendance_logs",
    filters,
    {
      enabled: firestoreEnabled,
      businessId: business_id,
      orderByField: "date",
      orderDirection: "desc",
      limitCount: isTenantWide ? 500 : 250,
      deps: [role, selfEmpId, isScopedSupervision],
    }
  );

  const {
    data: recordsData,
    loading: recordsLoading,
    error: recordsError,
    refresh: refreshRecords,
  } = useRealtimeSubscription<AttendanceRecord>(
    "attendance_records",
    filters,
    {
      enabled: firestoreEnabled,
      businessId: business_id,
      orderByField: "date",
      orderDirection: "desc",
      limitCount: isTenantWide ? 500 : 250,
      deps: [role, selfEmpId, isScopedSupervision],
    }
  );

  // Server-authoritative scoped fetch for MANAGER / SUPERVISOR / TEAM_LEADER
  const [scopedData, setScopedData] = useState<AttendanceRecord[]>([]);
  const [scopedLeaves, setScopedLeaves] = useState<LeaveRecord[] | null>(null);
  const [allowedTeamEmployeeIds, setAllowedTeamEmployeeIds] = useState<string[] | null>(null);
  const [scopedTimezone, setScopedTimezone] = useState<string | null>(null);
  const [scopedLoading, setScopedLoading] = useState<boolean>(false);
  const [scopedError, setScopedError] = useState<AttendanceReadError | null>(null);
  const [scopedRefreshIdx, setScopedRefreshIdx] = useState<number>(0);

  useEffect(() => {
    if (!business_id || !isScopedSupervision) {
      setScopedData([]);
      setScopedLeaves(null);
      setAllowedTeamEmployeeIds(null);
      setScopedTimezone(null);
      setScopedLoading(false);
      setScopedError(null);
      return;
    }

    let cancelled = false;
    setScopedLoading(true);
    setScopedError(null);

    safeFetchJson<{
      success: boolean;
      records?: AttendanceRecord[];
      leaves?: LeaveRecord[];
      allowedTeamEmployeeIds?: string[];
      timezone?: string;
    }>(`/api/attendance/scoped?limit=500`)
      .then((resp) => {
        if (cancelled) return;
        setScopedData(Array.isArray(resp?.records) ? resp.records : []);
        setScopedLeaves(Array.isArray(resp?.leaves) ? resp.leaves : []);
        setAllowedTeamEmployeeIds(
          Array.isArray(resp?.allowedTeamEmployeeIds) ? resp.allowedTeamEmployeeIds : []
        );
        setScopedTimezone(typeof resp?.timezone === "string" ? resp.timezone : null);
        setScopedError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        const classified = classifyAttendanceReadError(err);
        logger.warn("[useAttendanceRecordsState] Scoped attendance fetch failed:", classified.code);
        setScopedData([]);
        setScopedLeaves([]);
        setAllowedTeamEmployeeIds([]);
        setScopedError(classified);
      })
      .finally(() => {
        if (!cancelled) setScopedLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [business_id, isScopedSupervision, role, identity?.user_uid, scopedRefreshIdx]);

  // Refresh scoped supervision data on global CacheInvalidationService signals
  useEffect(() => {
    if (!isScopedSupervision || !business_id) return;
    const unsub = CacheInvalidationService.subscribeToRefresh((payload) => {
      if (!payload.businessId || payload.businessId === business_id) {
        setScopedRefreshIdx((v) => v + 1);
      }
    });
    return () => {
      unsub();
    };
  }, [isScopedSupervision, business_id]);

  const retry = useCallback(() => {
    if (isScopedSupervision) {
      setScopedRefreshIdx((v) => v + 1);
    } else {
      refreshLogs();
      refreshRecords();
    }
  }, [isScopedSupervision, refreshLogs, refreshRecords]);

  const firestoreMerged = useMemo(() => {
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

  const firestoreError = useMemo<AttendanceReadError | null>(() => {
    if (isScopedSupervision) return null;
    if (isSelfOnly && business_id && !selfEmpId) {
      return {
        code: "MISSING_EMPLOYEE_LINK",
        message: "Votre compte n'est rattaché à aucune fiche employé. Impossible de charger vos présences.",
        isPermissionError: true,
      };
    }
    const rawErr = logsError || recordsError;
    return rawErr ? classifyAttendanceReadError(rawErr) : null;
  }, [isScopedSupervision, isSelfOnly, business_id, selfEmpId, logsError, recordsError]);

  if (isScopedSupervision) {
    return {
      data: scopedData,
      loading: scopedLoading,
      error: scopedError,
      retry,
      scopedLeaves,
      allowedTeamEmployeeIds,
      timezone: scopedTimezone,
    };
  }

  return {
    data: firestoreMerged,
    loading: firestoreEnabled ? (logsLoading || recordsLoading) : false,
    error: firestoreError,
    retry,
    scopedLeaves: null,
    allowedTeamEmployeeIds: null,
    timezone: null,
  };
}

export function useAttendanceRecords(business_id: string | undefined): AttendanceRecord[] {
  return useAttendanceRecordsState(business_id).data;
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

/**
 * GATE ATTENDANCE-PLANNING-03B — Exact 1:1 mirror of `canReadLeaveDoc` in firestore.rules.
 * Non-tenant-wide roles NEVER emit a tenant-wide Firestore `list` query on `leaves`.
 */
export const TENANT_WIDE_LEAVE_READER_ROLES = new Set<string>([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "DIRECTOR",
  "HR_MANAGER",
  "PAYROLL_MANAGER",
  "HR_PAYROLL",
  "ACCOUNTANT",
  "AUDITOR",
]);

/**
 * GATE ATTENDANCE-PLANNING-03D — Roles whose direct Firestore leave reads are
 * restricted by branch/org scope and therefore consume `GET /api/leaves/scoped`.
 */
export const SCOPED_LEAVE_API_ROLES = new Set<string>([
  "MANAGER",
  "SUPERVISOR",
  "TEAM_LEADER",
  "HEAD_TELLER",
  "MASTER_HEAD_TELLER",
]);

export interface LeavesState {
  data: LeaveRecord[];
  loading: boolean;
  error: Error | null;
  retry: () => void;
  isSelfScopedOnly: boolean;
  hasMore?: boolean;
  truncated?: boolean;
}

export function useLeavesState(business_id: string | undefined): LeavesState {
  const { identity } = useIdentity();
  const role = String(identity?.role || "").trim().toUpperCase();
  const isTenantWide = TENANT_WIDE_LEAVE_READER_ROLES.has(role);
  const isScopedApi = SCOPED_LEAVE_API_ROLES.has(role);
  const isSelfOnly = !isTenantWide && !isScopedApi;

  const rawEmpId = String(
    identity?.employee?.id ||
      (identity as any)?.employee_id ||
      (identity as any)?.employeeId ||
      ""
  ).trim();
  const hasReliableEmpId =
    rawEmpId.length > 0 &&
    rawEmpId !== "emp_default" &&
    rawEmpId !== "emp_owner_self" &&
    rawEmpId !== "undefined" &&
    rawEmpId !== "null";
  const selfEmpId = hasReliableEmpId ? rawEmpId : String(identity?.user_uid || "").trim();

  const filters = useMemo<QueryFilter[]>(() => {
    if (!business_id) return [];
    const arr: QueryFilter[] = [{ field: "business_id", operator: "==", value: business_id }];
    if (isSelfOnly && selfEmpId) {
      arr.push({ field: "employeeId", operator: "==", value: selfEmpId });
    }
    return arr;
  }, [business_id, isSelfOnly, selfEmpId]);

  const queryEnabled = Boolean(business_id && !isScopedApi && (isTenantWide || selfEmpId));

  const { data, loading, error, refresh } = useRealtimeSubscription<LeaveRecord>(
    "leaves",
    filters,
    {
      enabled: queryEnabled,
      businessId: business_id,
      limitCount: isTenantWide ? 300 : 100,
      deps: [identity?.user_uid, role, selfEmpId, isTenantWide, isScopedApi],
    }
  );

  // Server-authoritative scoped leaves fetch for MANAGER / SUPERVISOR / TEAM_LEADER / HEAD_TELLER / MASTER_HEAD_TELLER
  const [scopedData, setScopedData] = useState<LeaveRecord[]>([]);
  const [scopedLoading, setScopedLoading] = useState<boolean>(false);
  const [scopedError, setScopedError] = useState<Error | null>(null);
  const [scopedHasMore, setScopedHasMore] = useState<boolean>(false);
  const [scopedTruncated, setScopedTruncated] = useState<boolean>(false);
  const [scopedRefreshIdx, setScopedRefreshIdx] = useState<number>(0);

  useEffect(() => {
    if (!business_id || !isScopedApi) {
      setScopedData([]);
      setScopedLoading(false);
      setScopedError(null);
      setScopedHasMore(false);
      setScopedTruncated(false);
      return;
    }

    let cancelled = false;
    setScopedLoading(true);
    setScopedError(null);

    safeFetchJson<{
      success: boolean;
      leaves?: LeaveRecord[];
      hasMore?: boolean;
      truncated?: boolean;
    }>(`/api/leaves/scoped?limit=100`)
      .then((resp) => {
        if (cancelled) return;
        setScopedData(Array.isArray(resp?.leaves) ? resp.leaves : []);
        setScopedHasMore(Boolean(resp?.hasMore));
        setScopedTruncated(Boolean(resp?.truncated));
        setScopedError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg =
          (err as any)?.message ||
          "Impossible de charger les demandes de congé pour votre périmètre autorisé.";
        logger.warn("[useLeavesState] Scoped leaves fetch failed:", (err as any)?.code || msg);
        setScopedData([]);
        setScopedHasMore(false);
        setScopedTruncated(false);
        setScopedError(err instanceof Error ? err : new Error(msg));
      })
      .finally(() => {
        if (!cancelled) setScopedLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [business_id, isScopedApi, role, identity?.user_uid, scopedRefreshIdx]);

  useEffect(() => {
    if (!isScopedApi || !business_id) return;
    const unsub = CacheInvalidationService.subscribeToRefresh((payload) => {
      if (!payload.businessId || payload.businessId === business_id) {
        setScopedRefreshIdx((v) => v + 1);
      }
    });
    return () => {
      unsub();
    };
  }, [isScopedApi, business_id]);

  const retry = useCallback(() => {
    if (isScopedApi) {
      setScopedRefreshIdx((v) => v + 1);
    } else {
      refresh();
    }
  }, [isScopedApi, refresh]);

  const effectiveError = useMemo<Error | null>(() => {
    if (isScopedApi) return scopedError;
    if (error) return error;
    if (business_id && isSelfOnly && !selfEmpId) {
      return new Error("MISSING_EMPLOYEE_LINK: Impossible de déterminer votre fiche employé pour charger vos congés.");
    }
    return null;
  }, [isScopedApi, scopedError, error, business_id, isSelfOnly, selfEmpId]);

  if (isScopedApi) {
    return {
      data: scopedData,
      loading: scopedLoading,
      error: effectiveError,
      retry,
      isSelfScopedOnly: false,
      hasMore: scopedHasMore,
      truncated: scopedTruncated,
    };
  }

  return {
    data,
    loading: queryEnabled ? loading : false,
    error: effectiveError,
    retry,
    isSelfScopedOnly: isSelfOnly,
    hasMore: false,
    truncated: false,
  };
}

export function useLeaves(business_id: string | undefined): LeaveRecord[] {
  return useLeavesState(business_id).data;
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
  const canReadAll = isTenantWideAttendanceReaderRole(identity?.role);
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
