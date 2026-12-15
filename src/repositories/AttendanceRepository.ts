import { auth, db } from "../lib/firebase";
import { 
  doc, 
  getDoc, 
  setDoc, 
  collection, 
  query, 
  where, 
  getDocs, 
  serverTimestamp,
  orderBy,
  QueryConstraint
} from "firebase/firestore";
import { AttendanceRecord, Employee } from "../types";
import { PaginatedRepository, PaginatedResult } from "./PaginatedRepository";
import { getDeviceLocalDate, getDeviceLocalTime, getDeviceMetadata } from "../lib/attendanceSSOT";
import { EventBus } from "../modules/runtime/EventBus";
import { tenantQuery } from "../services/firestore/realtimeManager";
import { mapAttendanceRecord } from "../utils/caseConverter";
import { safeFetchJson } from "../utils/safeFetch";
import { extractCanonicalBusinessId } from "../domains/attendance/AttendanceAuthorizationService";
import { PayrollLockService } from "../services/payroll/PayrollLockService";

export interface AttendanceSession {
  sessionId: string;
  employeeId: string;
  businessId: string;
  branchId: string;
  checkIn: {
    timestamp: any;
    method: "QR" | "NFC" | "MANUAL" | "BIOMETRIC";
    deviceId: string;
    location: string;
    locationGeo?: { latitude: number; longitude: number; accuracy?: number } | null;
    deviceDate?: string;
    deviceTime?: string;
    deviceTimezone?: string;
    deviceInfo?: string;
  };
  checkOut: {
    timestamp: any;
    method: "QR" | "NFC" | "MANUAL" | "BIOMETRIC";
    locationGeo?: { latitude: number; longitude: number; accuracy?: number } | null;
    deviceDate?: string;
    deviceTime?: string;
    deviceTimezone?: string;
    deviceInfo?: string;
  } | null;
  status: "ACTIVE" | "COMPLETED" | "FLAGGED" | "CANCELLED";
  totalMinutes: number;
  overtimeMinutes: number;
  void?: boolean;
  voidedBy?: string;
  voidedAt?: any;
  createdAt: any;
}

export interface AttendanceEvent {
  eventId: string;
  action: "CHECK_IN" | "CHECK_OUT" | "MANUAL_ADJUSTMENT" | "BULK_IMPORT" | "RECORD_VOIDED";
  employeeId: string;
  performedBy: string;
  timestamp: any;
  previousState: string | null;
  newState: string;
  deviceInfo: string;
  auditHash: string;
}

export interface AttendanceAdjustmentRequest {
  requestId: string;
  sessionId: string;
  employeeId: string;
  businessId: string;
  requestedHours: number;
  status: "REQUESTED" | "APPROVED" | "APPLIED" | "AUDITED" | "REJECTED";
  reason: string;
  requestedBy: string;
  approvedBy?: string;
  createdAt: any;
}

// Short-lived in-memory cache for employee active checks during rapid QR scanning
const employeeActiveCache = new Map<string, { timestamp: number; emp: Employee }>();

export const AttendanceRepository = {
  /**
   * Invalidates cached payroll lock state for a business tenant.
   */
  invalidatePeriodLockCache(businessId?: string): void {
    if (businessId) {
      PayrollLockService.invalidateBusiness(businessId);
    } else {
      PayrollLockService.invalidateAll();
    }
  },

  /**
   * Checks if a target date is inside a LOCKED, PESSIMISTIC_LOCKED, SEALED, or PAID payroll cycle.
   * Delegates to centralized fail-closed PayrollLockService (30s tenant-scoped TTL + in-flight deduplication
   * + automatic invalidation on payroll lifecycle events).
   */
  async verifyPeriodLock(businessId: string, dateStr: string, options?: { bypassCache?: boolean }): Promise<void> {
    await PayrollLockService.verifyDateUnlocked(businessId, dateStr, {
      bypassCache: options?.bypassCache,
      operation: "attendance.verifyPeriodLock",
    });
  },

  /**
   * Verifies that the employee exists, belongs to the verified businessId, and is ACTIVE before allowing clock-in.
   */
  async verifyEmployeeActive(businessId: string, employeeId: string): Promise<Employee> {
    if (!businessId || !employeeId) {
      throw new Error("Pointage refusé: Identifiant employé ou entreprise manquant.");
    }

    const now = Date.now();
    const cacheKey = `${businessId}_${employeeId}`;
    const cached = employeeActiveCache.get(cacheKey);

    if (cached && now - cached.timestamp < 60000) {
      return cached.emp;
    }

    let empRef = doc(db, "employees", employeeId);
    let empSnap = await getDoc(empRef);

    if (!empSnap.exists()) {
      empRef = doc(db, `businesses/${businessId}/employees`, employeeId);
      empSnap = await getDoc(empRef);
    }

    if (!empSnap.exists()) {
      const userSnap = await getDoc(doc(db, "users", employeeId));
      if (!userSnap.exists()) {
        throw new Error(`Pointage refusé: Employé introuvable (ID: ${employeeId}).`);
      }
      const uData = userSnap.data() || {};
      const userBiz = extractCanonicalBusinessId(uData);
      if (!userBiz) {
        throw new Error(`Pointage refusé: Le profil employé (${employeeId}) ne possède aucun business_id canonique.`);
      }
      if (userBiz !== businessId) {
        throw new Error(`Pointage refusé: Violation d'isolation multi-tenant pour l'employé ${employeeId}.`);
      }
      const uStatus = uData.status ? String(uData.status).toUpperCase() : "ACTIVE";
      if (["INACTIVE", "SUSPENDED", "TERMINATED", "DELETED", "DISABLED", "ARCHIVED"].includes(uStatus) || uData.active === false) {
        throw new Error(`Pointage refusé: L'employé ${uData.name || employeeId} est inactif ou suspendu (${uStatus}).`);
      }
      const activeEmp = { id: employeeId, name: uData.name || "Employé", ...uData, business_id: userBiz } as Employee;
      employeeActiveCache.set(cacheKey, { timestamp: now, emp: activeEmp });
      return activeEmp;
    }

    const rawEmp = { id: empSnap.id, ...(empSnap.data() as any) };
    const canonicalEmpBiz = extractCanonicalBusinessId(rawEmp);
    if (!canonicalEmpBiz) {
      throw new Error(`Pointage refusé: L'employé ${rawEmp.name || employeeId} ne possède aucun business_id canonique.`);
    }
    if (canonicalEmpBiz !== businessId) {
      throw new Error(`Pointage refusé: L'employé ${rawEmp.name || employeeId} appartient à une autre entreprise.`);
    }

    const empData = { ...rawEmp, business_id: canonicalEmpBiz } as Employee;
    const status = empData.status ? String(empData.status).toUpperCase() : "ACTIVE";

    if (["INACTIVE", "SUSPENDED", "TERMINATED", "DELETED", "DISABLED", "ARCHIVED"].includes(status) || empData.isActive === false || (empData as any).active === false) {
      throw new Error(`Pointage refusé: L'employé ${empData.name} est suspendu ou inactif (Statut: ${status}).`);
    }

    employeeActiveCache.set(cacheKey, { timestamp: now, emp: empData });
    return empData;
  },

  async checkIn(params: {
    employeeId: string;
    businessId: string;
    branchId: string;
    method: "QR" | "NFC" | "MANUAL" | "BIOMETRIC";
    deviceId: string;
    location: string;
    locationGeo?: { latitude: number; longitude: number; accuracy?: number } | null;
    actor: {
      id: string;
      name: string;
      role: string;
      businessId?: string;
      branchId?: string;
      departmentId?: string;
      employeeId?: string;
      authorizedBranchIds?: string[];
      authorizedDepartmentIds?: string[];
      authorizedTeamIds?: string[];
      explicitAttendanceDelegation?: boolean;
      isSuperAdmin?: boolean;
    };
    overrideTimestamp?: Date;
    deviceDate?: string;
    deviceTime?: string;
    deviceTimezone?: string;
    deviceInfo?: string;
    badgeId?: string;
    qrSignature?: string;
    badgePayload?: string;
    idempotencyKey?: string;
    offlineCaptured?: boolean;
    offlineEventId?: string;
    localCapturedAt?: string;
    preferDirectFirestore?: boolean;
  }): Promise<any> {
    if (params.preferDirectFirestore) {
      throw new Error(
        "MUTATION_BYPASS_DENIED: Les mutations directes de pointage côté client sont désactivées. Utilisez l'API serveur /api/attendance/check-in."
      );
    }

    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour enregistrer une arrivée.");
    }

    const {
      employeeId,
      businessId,
      branchId,
      method,
      deviceId,
      location,
      locationGeo,
      deviceTimezone,
      deviceInfo,
      badgeId,
      qrSignature,
      badgePayload,
      idempotencyKey,
      offlineCaptured,
      offlineEventId,
      localCapturedAt
    } = params;

    const devMeta = getDeviceMetadata();
    const tzStr = deviceTimezone || devMeta.deviceTimezone;
    const infoStr = deviceInfo || devMeta.userAgent;

    const payload: Record<string, any> = {
      employeeId,
      businessId,
      branchId,
      method,
      deviceId: deviceId || devMeta.deviceId,
      location,
      locationGeo,
      deviceTimezone: tzStr,
      deviceInfo: infoStr,
      badgeId,
      qrSignature,
      badgePayload,
      idempotencyKey
    };

    if (offlineCaptured === true) {
      payload.offlineCaptured = true;
      payload.offlineEventId = offlineEventId || idempotencyKey;
      payload.localCapturedAt = localCapturedAt;
    }

    const apiResp = await safeFetchJson<{ success: boolean; session: any; record?: any; idempotentReplay?: boolean }>("/api/attendance/check-in", {
      method: "POST",
      body: JSON.stringify(payload)
    });

    if (!apiResp?.session) {
      throw new Error("Échec de l'enregistrement d'arrivée: réponse serveur invalide (fail-closed).");
    }

    return apiResp.session;
  },

  /**
   * Server-authoritative check-out via /api/attendance/check-out
   */
  async checkOut(params: {
    sessionId: string;
    employeeId?: string;
    businessId?: string;
    method: "QR" | "NFC" | "MANUAL" | "BIOMETRIC";
    locationGeo?: { latitude: number; longitude: number; accuracy?: number } | null;
    actor: {
      id: string;
      name: string;
      role: string;
      businessId?: string;
      branchId?: string;
      departmentId?: string;
      employeeId?: string;
      authorizedBranchIds?: string[];
      authorizedDepartmentIds?: string[];
      authorizedTeamIds?: string[];
      explicitAttendanceDelegation?: boolean;
      isSuperAdmin?: boolean;
    };
    overrideTimestamp?: Date;
    deviceId?: string;
    deviceDate?: string;
    deviceTime?: string;
    deviceTimezone?: string;
    deviceInfo?: string;
    badgeId?: string;
    qrSignature?: string;
    badgePayload?: string;
    idempotencyKey?: string;
    offlineCaptured?: boolean;
    offlineEventId?: string;
    localCapturedAt?: string;
    preferDirectFirestore?: boolean;
  }): Promise<any> {
    if (params.preferDirectFirestore) {
      throw new Error(
        "MUTATION_BYPASS_DENIED: Les mutations directes de pointage côté client sont désactivées. Utilisez l'API serveur /api/attendance/check-out."
      );
    }

    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour enregistrer une sortie.");
    }

    const {
      sessionId,
      employeeId,
      businessId,
      method,
      locationGeo,
      deviceId,
      deviceTimezone,
      deviceInfo,
      badgeId,
      qrSignature,
      badgePayload,
      idempotencyKey,
      offlineCaptured,
      offlineEventId,
      localCapturedAt
    } = params;

    const devMeta = getDeviceMetadata();
    const tzStr = deviceTimezone || devMeta.deviceTimezone;
    const infoStr = deviceInfo || devMeta.userAgent;

    const payload: Record<string, any> = {
      sessionId,
      employeeId,
      businessId,
      method,
      locationGeo,
      deviceId: deviceId || devMeta.deviceId,
      deviceTimezone: tzStr,
      deviceInfo: infoStr,
      badgeId,
      qrSignature,
      badgePayload,
      idempotencyKey
    };

    if (offlineCaptured === true) {
      payload.offlineCaptured = true;
      payload.offlineEventId = offlineEventId || idempotencyKey;
      payload.localCapturedAt = localCapturedAt;
    }

    const apiResp = await safeFetchJson<{ success: boolean; session: any; idempotentReplay?: boolean }>("/api/attendance/check-out", {
      method: "POST",
      body: JSON.stringify(payload)
    });

    if (!apiResp?.session) {
      throw new Error("Échec de l'enregistrement de sortie: réponse serveur invalide (fail-closed).");
    }

    return apiResp.session;
  },

  async getActiveSession(employeeId: string): Promise<string | null> {
    const snap = await getDoc(doc(db, "attendance_status", employeeId));
    if (snap.exists() && snap.data().activeSessionId) {
      return snap.data().activeSessionId;
    }
    return null;
  },

  /**
   * Queries attendance logs for a specific employee and date range.
   * Uses composite index (business_id + employeeId + date DESC) when available on `attendance_logs`,
   * with a deterministic fallback to the Production-READY (business_id + date DESC) index
   * (`CICAgJim14AK`) if the employeeId composite index is not yet deployed.
   */
  async listByEmployeeAndDate(
    businessId: string,
    employeeId: string,
    startDate: string,
    endDate: string
  ): Promise<AttendanceRecord[]> {
    const isMissingIndex = (err: any): boolean => {
      const msg = `${err?.code || ""} ${err?.message || ""}`.toLowerCase();
      return msg.includes("failed-precondition") || msg.includes("requires an index");
    };

    try {
      const q = tenantQuery(
        collection(db, "attendance_logs"),
        businessId,
        where("employeeId", "==", employeeId),
        where("date", ">=", startDate),
        where("date", "<=", endDate),
        orderBy("date", "desc")
      );

      const snapshot = await getDocs(q);
      return snapshot.docs.map(docSnap => mapAttendanceRecord<AttendanceRecord>({ id: docSnap.id, ...docSnap.data() }));
    } catch (err) {
      if (!isMissingIndex(err)) {
        throw err;
      }
      // Fallback using Production-READY composite index (business_id ASC, date DESC) on attendance_logs
      const fallbackQ = tenantQuery(
        collection(db, "attendance_logs"),
        businessId,
        where("date", ">=", startDate),
        where("date", "<=", endDate),
        orderBy("date", "desc")
      );
      const fallbackSnap = await getDocs(fallbackQ);
      return fallbackSnap.docs
        .map(docSnap => mapAttendanceRecord<AttendanceRecord>({ id: docSnap.id, ...docSnap.data() }))
        .filter((rec: any) => rec.employeeId === employeeId || rec.employee_id === employeeId);
    }
  },

  /**
   * Fetches attendance logs using Firestore cursor-based pagination.
   * Preserves deterministic ordering by `date DESC` and falls back cleanly to the
   * Production-READY (business_id + date DESC) index when filtering by `employeeId`
   * if the 3-field index on `attendance_logs` is not yet deployed.
   */
  async listByBusinessPaginated(
    businessId: string,
    options: { pageSize?: number; lastDoc?: any; employeeId?: string; startDate?: string; endDate?: string } = {}
  ): Promise<PaginatedResult<AttendanceRecord>> {
    if (!businessId) {
      return { items: [], lastDoc: null, hasMore: false, totalFetched: 0 };
    }

    const hasEmployeeFilter = Boolean(options.employeeId && options.employeeId !== "ALL");
    const baseConstraints: QueryConstraint[] = [where("business_id", "==", businessId)];
    if (options.startDate) {
      baseConstraints.push(where("date", ">=", options.startDate));
    }
    if (options.endDate) {
      baseConstraints.push(where("date", "<=", options.endDate));
    }

    const constraints: QueryConstraint[] = hasEmployeeFilter
      ? [where("business_id", "==", businessId), where("employeeId", "==", options.employeeId!), ...baseConstraints.slice(1)]
      : baseConstraints;

    try {
      return await PaginatedRepository.getPaginated<AttendanceRecord>({
        collectionPath: "attendance_logs",
        constraints,
        pageSize: options.pageSize || 50,
        lastDoc: options.lastDoc,
        orderByField: "date",
        orderDirection: "desc",
        transform: (d) => mapAttendanceRecord<AttendanceRecord>({ id: d.id, ...d.data() })
      });
    } catch (err: any) {
      const msg = `${err?.code || ""} ${err?.message || ""}`.toLowerCase();
      if (!hasEmployeeFilter || !(msg.includes("failed-precondition") || msg.includes("requires an index"))) {
        throw err;
      }
      const fallbackResult = await PaginatedRepository.getPaginated<AttendanceRecord>({
        collectionPath: "attendance_logs",
        constraints: baseConstraints,
        pageSize: options.pageSize || 50,
        lastDoc: options.lastDoc,
        orderByField: "date",
        orderDirection: "desc",
        transform: (d) => mapAttendanceRecord<AttendanceRecord>({ id: d.id, ...d.data() })
      });
      const filteredItems = fallbackResult.items.filter(
        (rec: any) => rec.employeeId === options.employeeId || rec.employee_id === options.employeeId
      );
      return {
        ...fallbackResult,
        items: filteredItems,
        totalFetched: filteredItems.length,
      };
    }
  },

  /**
   * Request manual adjustment via server API
   */
  async createAdjustmentRequest(params: {
    sessionId: string;
    employeeId: string;
    businessId: string;
    requestedHours: number;
    reason: string;
    actor: { id: string; name: string; role: string };
  }): Promise<AttendanceAdjustmentRequest> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour soumettre une demande d'ajustement.");
    }

    const { sessionId, employeeId, businessId, requestedHours, reason } = params;
    const apiResp = await safeFetchJson<{ success: boolean; request: AttendanceAdjustmentRequest }>("/api/attendance/adjustments", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        employeeId,
        businessId,
        requestedHours,
        reason
      })
    });

    if (!apiResp?.request) {
      throw new Error("Échec de la création de demande d'ajustement (fail-closed).");
    }

    return apiResp.request;
  },

  /**
   * Approve and apply adjustment request transactionally via server API (enforces Maker-Checker + RBAC + payroll lock)
   */
  async approveAdjustmentRequest(params: {
    requestId: string;
    businessId?: string;
    actor: { id: string; name: string; role: string };
  }): Promise<void> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour approuver une demande d'ajustement.");
    }

    const { requestId, businessId } = params;
    const apiResp = await safeFetchJson<{ success: boolean; request: AttendanceAdjustmentRequest }>("/api/attendance/adjustments/approve", {
      method: "POST",
      body: JSON.stringify({
        requestId,
        businessId
      })
    });

    if (!apiResp?.success) {
      throw new Error("Échec de l'approbation d'ajustement (fail-closed).");
    }

  },

  /**
   * Rules management
   */
  async getRules(businessId: string): Promise<any> {
    const defaultRules = {
      business_id: businessId,
      timezone: "America/Port-au-Prince",
      workingDays: [1, 2, 3, 4, 5],
      standardHoursPerDay: 8,
      lateToleranceMinutes: 15,
      criticalLateMinutes: 60,
      nightShiftStart: "18:00",
      nightShiftEnd: "06:00",
      overtimeRate: 1.5
    };

    try {
      const docRef = doc(db, "attendance_rules", businessId);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        return { ...defaultRules, ...snap.data() };
      }
    } catch (err) {
      console.warn("[AttendanceRepository] getRules read fallback:", err);
    }

    // Pure read-only fallback — NEVER execute setDoc from client reader (employees lack write permission)
    return defaultRules;
  },

  async saveRules(businessId: string, rules: any): Promise<void> {
    const docRef = doc(db, "attendance_rules", businessId);
    await setDoc(docRef, {
      business_id: businessId,
      ...rules,
      updatedAt: serverTimestamp()
    }, { merge: true });
  },

  /**
   * Saves or updates an attendance record via server /api/attendance/override
   */
  async updateRecord(id: string, data: Partial<AttendanceRecord>, actor: any): Promise<void> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour modifier un pointage.");
    }

    const businessId = data.business_id || (data as any).businessId || actor?.business_id || actor?.businessId;
    const apiResp = await safeFetchJson<{ success: boolean; record: AttendanceRecord }>("/api/attendance/override", {
      method: "POST",
      body: JSON.stringify({
        recordId: id,
        employeeId: data.employeeId,
        businessId,
        branchId: data.branchId,
        departmentId: data.departmentId,
        date: data.date,
        checkIn: data.checkIn,
        checkOut: data.checkOut,
        plannedHours: data.plannedHours,
        realHours: data.realHours,
        status: data.status,
        reason: (data as any).overrideReason || (data as any).reason || "Mise à jour du registre de présence"
      })
    });

    if (!apiResp?.success) {
      throw new Error("Échec de la mise à jour du pointage côté serveur (fail-closed).");
    }

  },

  async batchSaveRecords(businessId: string, records: AttendanceRecord[], _actor: any): Promise<void> {
    if (!records || records.length === 0) return;

    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour l'importation en masse.");
    }

    const apiResp = await safeFetchJson<{ success: boolean; count: number }>("/api/attendance/bulk-import", {
      method: "POST",
      body: JSON.stringify({
        businessId,
        records
      })
    });

    if (!apiResp?.success) {
      throw new Error("Échec de l'importation massive côté serveur (fail-closed).");
    }
  },

  async saveRecord(record: AttendanceRecord, actor?: { uid: string; name?: string; role?: string }): Promise<void> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour enregistrer un pointage.");
    }

    const bizId = record.business_id || (record as any).businessId;
    const apiResp = await safeFetchJson<{ success: boolean; record: AttendanceRecord }>("/api/attendance/override", {
      method: "POST",
      body: JSON.stringify({
        recordId: record.id,
        employeeId: record.employeeId,
        businessId: bizId,
        branchId: record.branchId,
        departmentId: record.departmentId,
        date: record.date,
        checkIn: record.checkIn,
        checkOut: record.checkOut,
        plannedHours: record.plannedHours,
        realHours: record.realHours,
        status: record.status,
        reason: record.overrideReason || "Enregistrement de pointage"
      })
    });

    if (!apiResp?.success) {
      throw new Error("Échec de l'enregistrement du pointage côté serveur (fail-closed).");
    }

    EventBus.publish(EventBus.createEvent({
      correlationId: `att_save_${record.id}_${Date.now()}`,
      actorId: actor?.uid || auth.currentUser.uid,
      businessId: bizId,
      module: "ATTENDANCE",
      aggregate: "ATTENDANCE_RECORD",
      type: "AttendanceRecordSaved",
      payload: { recordId: record.id, employeeId: record.employeeId, date: record.date }
    }));
  },

  /**
   * Submits an attendance justification via server-authoritative API (/api/attendance/justifications).
   */
  async submitJustification(params: {
    businessId: string;
    employeeId?: string;
    employeeName?: string;
    attendanceId: string;
    date?: string;
    note: string;
    idempotencyKey?: string;
  }): Promise<any> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour soumettre une justification.");
    }

    const idempotencyKey =
      params.idempotencyKey ||
      `just_${params.businessId}_${params.attendanceId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const apiResp = await safeFetchJson<{ success: boolean; justification: any; idempotentReplay?: boolean }>(
      "/api/attendance/justifications",
      {
        method: "POST",
        headers: {
          "X-Idempotency-Key": idempotencyKey
        },
        body: JSON.stringify({
          businessId: params.businessId,
          attendanceId: params.attendanceId,
          note: params.note,
          idempotencyKey
        })
      }
    );

    if (!apiResp?.success || !apiResp?.justification) {
      throw new Error("Échec de l'envoi du justificatif côté serveur.");
    }

    EventBus.publish(EventBus.createEvent({
      correlationId: `justif_${apiResp.justification.id}`,
      actorId: auth.currentUser.uid,
      businessId: params.businessId,
      module: "ATTENDANCE",
      aggregate: "ATTENDANCE_JUSTIFICATION",
      type: "AttendanceJustificationSubmitted",
      payload: {
        id: apiResp.justification.id,
        employeeId: apiResp.justification.employeeId,
        attendanceId: params.attendanceId
      }
    }));

    return apiResp.justification;
  },

  /**
   * Loads the authenticated employee's own justifications via /api/attendance/my-justifications.
   */
  async getMyJustifications(): Promise<any[]> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      return [];
    }
    const apiResp = await safeFetchJson<{ success: boolean; justifications: any[] }>(
      "/api/attendance/my-justifications",
      { method: "GET" }
    );
    return Array.isArray(apiResp?.justifications) ? apiResp.justifications : [];
  },

  /**
   * Loads the authenticated employee's own paginated attendance history, justifications, rules, and cycles
   * via server-authoritative /api/attendance/my-history.
   */
  async getMyAttendanceHistory(params: {
    startDate?: string;
    endDate?: string;
    status?: string;
    limit?: number;
    cursor?: number;
  } = {}): Promise<{
    employeeLinked: boolean;
    employeeId: string | null;
    timezone: string;
    rules: Record<string, any>;
    records: AttendanceRecord[];
    total: number;
    hasMore: boolean;
    nextCursor: number | null;
    justifications: any[];
    payrollCycles: any[];
    shifts: any[];
  }> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour consulter votre présence.");
    }
    const qs = new URLSearchParams();
    if (params.startDate) qs.set("startDate", params.startDate);
    if (params.endDate) qs.set("endDate", params.endDate);
    if (params.status && params.status !== "ALL") qs.set("status", params.status);
    if (typeof params.limit === "number") qs.set("limit", String(params.limit));
    if (typeof params.cursor === "number") qs.set("cursor", String(params.cursor));

    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const apiResp = await safeFetchJson<any>(`/api/attendance/my-history${suffix}`, {
      method: "GET"
    });
    if (!apiResp?.success) {
      throw new Error(apiResp?.message || "Impossible de charger votre historique de présence.");
    }
    return {
      employeeLinked: Boolean(apiResp.employeeLinked),
      employeeId: apiResp.employeeId || null,
      timezone: apiResp.timezone || "America/Port-au-Prince",
      rules: apiResp.rules || {},
      records: Array.isArray(apiResp.records) ? apiResp.records : [],
      total: Number(apiResp.total || 0),
      hasMore: Boolean(apiResp.hasMore),
      nextCursor: typeof apiResp.nextCursor === "number" ? apiResp.nextCursor : null,
      justifications: Array.isArray(apiResp.justifications) ? apiResp.justifications : [],
      payrollCycles: Array.isArray(apiResp.payrollCycles) ? apiResp.payrollCycles : [],
      shifts: Array.isArray(apiResp.shifts) ? apiResp.shifts : []
    };
  },
  
  /**
   * Server-backed tenant-scoped employee search for manual attendance override modal.
   */
  async searchEmployeesForOverride(params: {
    query: string;
    businessId?: string;
    limit?: number;
    cursor?: string | null;
  }): Promise<{
    employees: Array<{
      id: string;
      name: string;
      firstName: string | null;
      lastName: string | null;
      email: string | null;
      matricule: string | null;
      employeeCode: string | null;
      branchId: string | null;
      departmentId: string | null;
      role: string | null;
      status: string;
      isActive: boolean;
      canOverride: boolean;
      disabledReason: string | null;
      scheduledStartTime: string | null;
      standardHoursPerDay: number | null;
    }>;
    totalMatched: number;
    timezone: string;
    hasMore: boolean;
    nextCursor: string | null;
    truncated: boolean;
  }> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour rechercher un employé.");
    }

    const qs = new URLSearchParams();
    if (params.query) qs.set("q", params.query);
    if (params.businessId) qs.set("businessId", params.businessId);
    if (typeof params.limit === "number") qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);

    const apiResp = await safeFetchJson<{
      success: boolean;
      employees: any[];
      totalMatched: number;
      timezone: string;
      hasMore?: boolean;
      nextCursor?: string | null;
      truncated?: boolean;
    }>(`/api/attendance/employees/search?${qs.toString()}`, {
      method: "GET"
    });

    if (!apiResp?.success) {
      throw new Error("Impossible de rechercher les employés côté serveur.");
    }

    return {
      employees: Array.isArray(apiResp.employees) ? apiResp.employees : [],
      totalMatched: Number(apiResp.totalMatched || 0),
      timezone: apiResp.timezone || "America/Port-au-Prince",
      hasMore: Boolean(apiResp.hasMore),
      nextCursor: apiResp.nextCursor || null,
      truncated: Boolean(apiResp.truncated)
    };
  },

  /**
   * Loads existing attendance record + tenant rules + duplicate conflict + payroll lock preview for (employeeId, date).
   */
  async getAttendanceForEmployeeDate(params: {
    employeeId: string;
    date: string;
    businessId?: string;
  }): Promise<{
    exists: boolean;
    record: AttendanceRecord | null;
    duplicateConflict: boolean;
    conflictingRecordIds: string[];
    conflictMessage: string | null;
    hasOpenSession: boolean;
    rules: {
      timezone?: string | null;
      standardHoursPerDay?: number | null;
      scheduledStartTime?: string | null;
      scheduledEndTime?: string | null;
      lateToleranceMinutes?: number | null;
      breakMinutes?: number | null;
      unpaidBreakMinutes?: number | null;
      autoDeductBreakAfterHours?: number | null;
    };
    timezone: string;
    payrollLocked: boolean;
    payrollLockReason: string | null;
  }> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour consulter un pointage.");
    }

    const qs = new URLSearchParams({
      employeeId: params.employeeId,
      date: params.date
    });
    if (params.businessId) qs.set("businessId", params.businessId);

    const apiResp = await safeFetchJson<any>(`/api/attendance/record?${qs.toString()}`, {
      method: "GET"
    });

    if (!apiResp?.success) {
      throw new Error("Impossible de charger le pointage existant côté serveur.");
    }

    return {
      exists: Boolean(apiResp.exists),
      record: apiResp.record || null,
      duplicateConflict: Boolean(apiResp.duplicateConflict),
      conflictingRecordIds: Array.isArray(apiResp.conflictingRecordIds)
        ? apiResp.conflictingRecordIds
        : [],
      conflictMessage: apiResp.conflictMessage || null,
      hasOpenSession: Boolean(apiResp.hasOpenSession),
      rules: apiResp.rules || {},
      timezone: apiResp.timezone || "America/Port-au-Prince",
      payrollLocked: Boolean(apiResp.payrollLocked),
      payrollLockReason: apiResp.payrollLockReason || null
    };
  },

  /**
   * Submits a server-authoritative, audited, idempotent manual attendance override.
   */
  async submitManualOverride(payload: {
    recordId?: string;
    employeeId: string;
    businessId?: string;
    branchId?: string;
    departmentId?: string;
    date: string;
    checkIn: string | null;
    checkOut: string | null;
    status: "NORMAL" | "LATE" | "ABSENT" | "EXCUSED";
    plannedHours?: number;
    allowOvernight?: boolean;
    timezone?: string;
    idempotencyKey?: string;
    expectedUpdatedAt?: string | null;
    reason: string;
  }): Promise<{
    record: AttendanceRecord;
    auditEventId: string;
    auditLogId: string;
    forensicLogId: string;
    operationType: "MANUAL_ATTENDANCE_CREATE" | "MANUAL_ATTENDANCE_OVERRIDE";
    created: boolean;
    idempotentReplay?: boolean;
  }> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour enregistrer une dérogation de pointage.");
    }

    const apiResp = await safeFetchJson<any>("/api/attendance/override", {
      method: "POST",
      body: JSON.stringify(payload)
    });

    if (!apiResp?.success || !apiResp?.record) {
      throw new Error(
        apiResp?.message || "Échec de l'enregistrement de la dérogation côté serveur (fail-closed)."
      );
    }

    EventBus.publish(EventBus.createEvent({
      correlationId: apiResp.forensicLogId || `att_override_${apiResp.record.id}_${Date.now()}`,
      actorId: auth.currentUser.uid,
      businessId: apiResp.record.business_id || payload.businessId || "UNKNOWN",
      module: "ATTENDANCE",
      aggregate: "ATTENDANCE_RECORD",
      type: "AttendanceRecordOverridden",
      payload: {
        recordId: apiResp.record.id,
        employeeId: apiResp.record.employeeId,
        date: apiResp.record.date,
        operationType: apiResp.operationType
      }
    }));

    return {
      record: apiResp.record,
      auditEventId: apiResp.auditEventId,
      auditLogId: apiResp.auditLogId,
      forensicLogId: apiResp.forensicLogId,
      operationType: apiResp.operationType,
      created: Boolean(apiResp.created),
      idempotentReplay: Boolean(apiResp.idempotentReplay)
    };
  },

  async batchDeleteRecords(recordIds: string[], actor: any, businessId?: string): Promise<void> {
    if (!recordIds.length) return;

    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification Firebase requise pour supprimer des pointages.");
    }

    const resolvedBizId = businessId || actor?.business_id || actor?.businessId;
    const apiResp = await safeFetchJson<{ success: boolean; deletedCount: number }>("/api/attendance/delete", {
      method: "POST",
      body: JSON.stringify({
        recordIds,
        businessId: resolvedBizId
      })
    });

    if (!apiResp?.success) {
      throw new Error("Échec de la suppression côté serveur (fail-closed).");
    }

    EventBus.publish(EventBus.createEvent({
      correlationId: `bulk_del_${Math.random().toString(36).substr(2, 9)}`,
      actorId: auth.currentUser.uid,
      businessId: resolvedBizId || "UNKNOWN",
      module: "ATTENDANCE",
      aggregate: "ATTENDANCE_LEDGER",
      type: "AttendanceRecordsDeleted",
      payload: { deletedCount: apiResp.deletedCount ?? recordIds.length, recordIds }
    }));
  }
};
