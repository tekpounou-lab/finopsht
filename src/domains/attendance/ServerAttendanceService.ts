import type { Firestore } from "firebase-admin/firestore";
import crypto from "crypto";
import { FinopsException } from "../../modules/runtime/FinopsException";
import { AuthenticatedUser } from "../../modules/workflow/approval/serverAuthMiddleware";
import {
  AttendanceActionKind,
  AttendanceAuthorizationDecision,
  TrustedAttendanceActor,
  TrustedAttendanceTarget,
  authorizeAttendanceAction,
  extractCanonicalBranchId,
  extractCanonicalBusinessId,
  extractCanonicalDepartmentId,
  isEntityInactive,
  isInvalidAttendanceTenantId,
  normalizeCanonicalAttendanceRole
} from "./AttendanceAuthorizationService";
import { toDateOnly } from "../../utils/dateNormalization";
import { FirestoreReadTelemetry } from "../../services/observability/FirestoreReadTelemetry";
import { isQuotaExceededError } from "../../utils/resilientFirestore";
import {
  classifyFirebaseBackendError,
  isInfrastructureBackendError
} from "../../lib/firebaseErrorClassifier";
import {
  DEFAULT_BUSINESS_TIMEZONE,
  TenantAttendanceRulesConfig,
  computeManualOverrideMetrics,
  getTodayInBusinessTimezone,
  isValidDateOnly,
  parseTimeToMinutes,
  resolveBusinessTimezone,
  validateOverrideJustification
} from "./manualOverrideCalculator";
import {
  AttendanceRulesExtended,
  ShiftScheduleInput,
  calculateCheckInMetrics,
  calculateCheckOutMetrics,
  evaluateAttendanceRecordForDisplay,
  formatTimeInBusinessTimezone
} from "./attendanceCalculator";
import {
  canActorReadAttendanceRecord,
  canActorReadScopedLeave,
  compareAttendanceDesc,
  decodeScopedAttendanceCursor,
  encodeScopedAttendanceCursor,
  resolveActorScopedTeam
} from "./scopedAttendancePolicy";
import { verifyBadgeHmacSignature } from "../staff/services/BadgeAdminService";

const STANDARD_CLOCK_TOLERANCE_MINUTES = 15;
const OFFLINE_MAX_FUTURE_SKEW_SECONDS = 300; // 5 minutes
const OFFLINE_MAX_WINDOW_SECONDS = 72 * 3600; // 72 hours
const OFFLINE_SUPERVISOR_REVIEW_DRIFT_SECONDS = 15 * 60; // 15 minutes

export interface AuthoritativeClockResolution {
  effectiveIso: string;
  effectiveDate: string;
  effectiveTime: string;
  serverReceivedAt: string;
  offlineCaptured: boolean;
  offlineEventId: string | null;
  localCapturedAt: string | null;
  clockDriftSeconds: number;
  requiresSupervisorReview: boolean;
  timezone: string;
}

export function resolveAuthoritativePunchTimestamp(params: {
  timezone: string;
  deviceDate?: string;
  deviceTime?: string;
  overrideTimestamp?: string | Date;
  offlineCaptured?: boolean;
  offlineEventId?: string;
  localCapturedAt?: string;
  serverNow?: Date;
}): AuthoritativeClockResolution {
  const safeTz = resolveBusinessTimezone(params.timezone);
  const serverNow = params.serverNow ?? new Date();
  const serverReceivedAt = serverNow.toISOString();
  const serverDate = getTodayInBusinessTimezone(safeTz, serverNow);
  const serverTime = formatTimeInBusinessTimezone(safeTz, serverNow);

  // Explicit offline punch contract: requires offlineCaptured === true + offlineEventId + localCapturedAt
  if (params.offlineCaptured === true) {
    if (
      params.overrideTimestamp !== undefined &&
      params.overrideTimestamp !== null &&
      String(params.overrideTimestamp).trim() !== ""
    ) {
      throw new FinopsException(
        "TIMESTAMP_SPOOFING_REJECTED",
        "overrideTimestamp is forbidden; use localCapturedAt with offlineCaptured=true."
      );
    }

    const offlineEventId =
      typeof params.offlineEventId === "string" ? params.offlineEventId.trim() : "";
    const localCapturedRaw =
      typeof params.localCapturedAt === "string" ? params.localCapturedAt.trim() : "";

    if (!offlineEventId || !localCapturedRaw) {
      throw new FinopsException(
        "INVALID_OFFLINE_PAYLOAD",
        "Un pointage hors-ligne exige offlineEventId et localCapturedAt (ISO 8601)."
      );
    }

    const capturedDate = new Date(localCapturedRaw);
    if (Number.isNaN(capturedDate.getTime())) {
      throw new FinopsException(
        "INVALID_OFFLINE_PAYLOAD",
        "localCapturedAt est invalide (format ISO 8601 requis)."
      );
    }

    const driftSeconds = Math.round((serverNow.getTime() - capturedDate.getTime()) / 1000);
    if (driftSeconds < -OFFLINE_MAX_FUTURE_SKEW_SECONDS) {
      throw new FinopsException(
        "FUTURE_TIMESTAMP_REJECTED",
        "Impossible d'enregistrer un pointage hors-ligne dans le futur."
      );
    }
    if (driftSeconds > OFFLINE_MAX_WINDOW_SECONDS) {
      throw new FinopsException(
        "OFFLINE_WINDOW_EXCEEDED",
        "Ce pointage hors-ligne dépasse la fenêtre maximale autorisée de 72 heures et nécessite une régularisation manager."
      );
    }

    const effectiveDate = getTodayInBusinessTimezone(safeTz, capturedDate);
    const effectiveTime = formatTimeInBusinessTimezone(safeTz, capturedDate);
    const requiresSupervisorReview =
      Math.abs(driftSeconds) > OFFLINE_SUPERVISOR_REVIEW_DRIFT_SECONDS;

    return {
      effectiveIso: capturedDate.toISOString(),
      effectiveDate,
      effectiveTime,
      serverReceivedAt,
      offlineCaptured: true,
      offlineEventId,
      localCapturedAt: capturedDate.toISOString(),
      clockDriftSeconds: driftSeconds,
      requiresSupervisorReview,
      timezone: safeTz
    };
  }

  // Standard online punch: strictly server-authoritative clock; reject spoofed timestamps/dates/times
  if (
    params.overrideTimestamp !== undefined &&
    params.overrideTimestamp !== null &&
    String(params.overrideTimestamp).trim() !== ""
  ) {
    throw new FinopsException(
      "TIMESTAMP_SPOOFING_REJECTED",
      "Les horodatages fournis par le client (overrideTimestamp) sont interdits sur les pointages standard."
    );
  }

  if (typeof params.deviceDate === "string" && params.deviceDate.trim() !== "") {
    const normalizedClientDate = toDateOnly(params.deviceDate.trim());
    if (!isValidDateOnly(normalizedClientDate)) {
      throw new FinopsException(
        "INVALID_ATTENDANCE_DATE",
        "Format de date client invalide (YYYY-MM-DD attendu)."
      );
    }
    if (normalizedClientDate > serverDate) {
      throw new FinopsException(
        "FUTURE_TIMESTAMP_REJECTED",
        "Une date de pointage future est interdite."
      );
    }
    if (normalizedClientDate !== serverDate) {
      throw new FinopsException(
        "DATE_SPOOFING_REJECTED",
        "La date fournie par l'appareil ne correspond pas à la date serveur autoritaire."
      );
    }
  }

  if (typeof params.deviceTime === "string" && params.deviceTime.trim() !== "") {
    const clientMin = parseTimeToMinutes(params.deviceTime.trim());
    const serverMin = parseTimeToMinutes(serverTime);
    if (clientMin === null) {
      throw new FinopsException(
        "INVALID_TIME_FORMAT",
        "Format d'heure client invalide (HH:mm:ss attendu)."
      );
    }
    if (serverMin !== null) {
      const rawDiff = Math.abs(clientMin - serverMin);
      const circularDiff = Math.min(rawDiff, 1440 - rawDiff);
      if (circularDiff > STANDARD_CLOCK_TOLERANCE_MINUTES) {
        throw new FinopsException(
          "TIME_SPOOFING_REJECTED",
          "L'heure fournie par l'appareil s'écarte excessivement de l'horloge serveur autoritaire."
        );
      }
    }
  }

  return {
    effectiveIso: serverReceivedAt,
    effectiveDate: serverDate,
    effectiveTime: serverTime,
    serverReceivedAt,
    offlineCaptured: false,
    offlineEventId: null,
    localCapturedAt: null,
    clockDriftSeconds: 0,
    requiresSupervisorReview: false,
    timezone: safeTz
  };
}

export interface ServerAttendanceCheckInInput {
  employeeId: string;
  businessId?: string;
  business_id?: string;
  branchId?: string;
  branch_id?: string;
  method?: "QR" | "NFC" | "MANUAL" | "BIOMETRIC";
  deviceId?: string;
  location?: string;
  locationGeo?: { latitude: number; longitude: number; accuracy?: number } | null;
  deviceDate?: string;
  deviceTime?: string;
  deviceTimezone?: string;
  deviceInfo?: string;
  actorId?: string;
  actor?: { id?: string; name?: string; role?: string } | null;
  recordedBy?: string;
  badgeId?: string;
  qrSignature?: string;
  badgePayload?: string | Record<string, unknown> | null;
  qrPayloadHash?: string;
  overrideTimestamp?: string | Date;
  idempotencyKey?: string;
  offlineCaptured?: boolean;
  offlineEventId?: string;
  localCapturedAt?: string;
}

export interface ServerAttendanceCheckOutInput {
  sessionId?: string;
  employeeId?: string;
  businessId?: string;
  business_id?: string;
  method?: "QR" | "NFC" | "MANUAL" | "BIOMETRIC";
  deviceId?: string;
  locationGeo?: { latitude: number; longitude: number; accuracy?: number } | null;
  deviceDate?: string;
  deviceTime?: string;
  deviceTimezone?: string;
  deviceInfo?: string;
  actorId?: string;
  actor?: { id?: string; name?: string; role?: string } | null;
  recordedBy?: string;
  badgeId?: string;
  qrSignature?: string;
  badgePayload?: string | Record<string, unknown> | null;
  qrPayloadHash?: string;
  overrideTimestamp?: string | Date;
  idempotencyKey?: string;
  offlineCaptured?: boolean;
  offlineEventId?: string;
  localCapturedAt?: string;
}

export interface ServerAttendanceOverrideInput {
  recordId?: string;
  employeeId: string;
  businessId?: string;
  business_id?: string;
  branchId?: string;
  departmentId?: string;
  date: string;
  checkIn?: string | null;
  checkOut?: string | null;
  status?: string;
  plannedHours?: number;
  realHours?: number;
  variance?: number;
  allowOvernight?: boolean;
  timezone?: string;
  idempotencyKey?: string;
  expectedUpdatedAt?: string | null;
  reason: string;
  actorId?: string;
  actor?: { id?: string; name?: string; role?: string } | null;
}

export interface ServerAttendanceEmployeeSearchItem {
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
}

export interface ServerAttendanceBulkImportInput {
  businessId?: string;
  business_id?: string;
  records: Array<{
    id?: string;
    employeeId: string;
    date: string;
    checkIn?: string | null;
    checkOut?: string | null;
    plannedHours?: number;
    realHours?: number;
    variance?: number;
    status?: string;
    overrideReason?: string;
    branchId?: string;
    departmentId?: string;
  }>;
  actorId?: string;
  actor?: { id?: string; name?: string; role?: string } | null;
}

export interface ServerAttendanceDeleteInput {
  recordIds: string[];
  businessId?: string;
  business_id?: string;
  reason?: string;
  actorId?: string;
  actor?: { id?: string; name?: string; role?: string } | null;
}

export interface ServerAttendanceCreateAdjustmentInput {
  sessionId: string;
  employeeId: string;
  businessId?: string;
  business_id?: string;
  requestedHours: number;
  reason: string;
  actorId?: string;
  actor?: { id?: string; name?: string; role?: string } | null;
}

export interface ServerAttendanceApproveAdjustmentInput {
  requestId: string;
  decision?: "APPROVED" | "REJECTED";
  rejectionReason?: string;
  businessId?: string;
  business_id?: string;
  actorId?: string;
  actor?: { id?: string; name?: string; role?: string } | null;
}

const LOCKED_PAYROLL_STATUSES = new Set<string>([
  "LOCKED",
  "PESSIMISTIC_LOCKED",
  "SEALED",
  "PAID"
]);

const LOCKED_PAYROLL_STATUS_LIST = Array.from(LOCKED_PAYROLL_STATUSES);
export const SERVER_PAYROLL_LOCK_MAX_COMPLETE = 100;
const SERVER_PAYROLL_LOCK_SENTINEL_LIMIT = SERVER_PAYROLL_LOCK_MAX_COMPLETE + 1;
const SERVER_PAYROLL_LOCK_CACHE_TTL_MS = 15_000;
const PAYROLL_LOCK_PROJECTION_FIELDS = [
  "business_id",
  "businessId",
  "status",
  "startDate",
  "endDate",
  "periodStart",
  "periodEnd",
  "period_start",
  "period_end",
  "cycleName",
  "label",
  "deleted"
];

interface ServerPayrollLockDoc {
  id?: string;
  data: () => Record<string, any>;
}

interface ServerPayrollLockFetchResult {
  docs: ServerPayrollLockDoc[];
  truncated: boolean;
}

const serverPayrollLockCache = new Map<string, { expiresAt: number; docs: ServerPayrollLockDoc[] }>();
const serverPayrollLockInFlight = new Map<string, Promise<ServerPayrollLockFetchResult>>();

function buildLockedPayrollCyclesQuery(
  adminDb: Firestore,
  tenantField: "business_id" | "businessId",
  canonicalBusinessId: string,
  includeStatusFilter = true
): any {
  let q: any = adminDb
    .collection("payroll_cycles")
    .where(tenantField, "==", canonicalBusinessId);
  if (includeStatusFilter) {
    q = q.where("status", "in", LOCKED_PAYROLL_STATUS_LIST);
  }
  if (typeof q.select === "function") {
    q = q.select(...PAYROLL_LOCK_PROJECTION_FIELDS);
  }
  if (typeof q.limit === "function") {
    q = q.limit(SERVER_PAYROLL_LOCK_SENTINEL_LIMIT);
  }
  return q;
}

function isMissingIndexError(err: any): boolean {
  const code = String(err?.code || "").toLowerCase();
  const msg = String(err?.message || "").toLowerCase();
  return (
    code === "failed-precondition" ||
    code === "9" ||
    msg.includes("requires an index") ||
    msg.includes("failed_precondition")
  );
}

function createServerTruncationException(): FinopsException {
  return new FinopsException(
    "PAYROLL_LOCK_TRUNCATED",
    `Vérification du verrouillage de paie impossible (fail-closed): résultat tronqué (> ${SERVER_PAYROLL_LOCK_MAX_COMPLETE} cycles), complétude non démontrable.`
  );
}

function formatUtcDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatUtcTime(d: Date): string {
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function normalizeStringArray(val: unknown): string[] | null {
  if (!Array.isArray(val)) return null;
  const cleaned = val
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  return cleaned.length > 0 ? cleaned : null;
}

function toRecordData(snap: any): Record<string, any> | null {
  if (!snap || !snap.exists) return null;
  const data = typeof snap.data === "function" ? snap.data() : null;
  return data ? { id: snap.id, ...data } : null;
}

function buildAuditDoc(params: {
  businessId: string;
  actorId: string;
  actorName: string;
  actorRole: string;
  action: string;
  targetEmployeeId?: string;
  result: "SUCCESS" | "REFUSED";
  errorCode?: string;
  details: string;
  metadata?: Record<string, unknown>;
}): { auditId: string; payload: Record<string, unknown> } {
  const nowIso = new Date().toISOString();
  const auditId = `aud_att_${crypto.randomUUID()}`;
  return {
    auditId,
    payload: {
      id: auditId,
      business_id: params.businessId || "global",
      businessId: params.businessId || "global",
      module: "ATTENDANCE",
      action: params.action,
      result: params.result,
      errorCode: params.errorCode || null,
      actorId: params.actorId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      targetEmployeeId: params.targetEmployeeId || null,
      details: params.details,
      metadata: params.metadata || null,
      timestamp: nowIso,
      createdAt: nowIso
    }
  };
}

function sanitizeIdempotencyKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 32);
}

function isPermissionDeniedError(err: any): boolean {
  const code = String(err?.code ?? "").toLowerCase();
  const msg = String(err?.message ?? "").toLowerCase();
  return (
    code === "permission-denied" ||
    code === "permission_denied" ||
    code === "7" ||
    msg.includes("permission_denied") ||
    msg.includes("permission-denied") ||
    msg.includes("missing or insufficient permissions")
  );
}

function mapFirestoreRuntimeError(err: any, contextMessage: string): FinopsException {
  if (err instanceof FinopsException) return err;
  const classified = classifyFirebaseBackendError(err, { quotaHttpStatus: 503 });
  if (classified.isInfrastructureError) {
    return new FinopsException(
      classified.code,
      `${contextMessage} : ${classified.message}`
    );
  }
  return new FinopsException(
    "ATTENDANCE_PERSISTENCE_FAILED",
    `${contextMessage} : ${err?.message || "Erreur Firestore inattendue."}`
  );
}

function normalizeSearchToken(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export const ServerAttendanceService = {
  recordAuditEventInTransaction(
    transaction: any,
    adminDb: Firestore,
    params: {
      businessId: string;
      actorId: string;
      actorName: string;
      actorRole: string;
      action: string;
      targetEmployeeId?: string;
      result: "SUCCESS" | "REFUSED";
      errorCode?: string;
      details: string;
      metadata?: Record<string, unknown>;
    }
  ): string {
    const { auditId, payload } = buildAuditDoc(params);
    // Mandatory transactional audit: NO try/catch swallowing so failure aborts transaction
    transaction.set(adminDb.collection("audit_logs").doc(auditId), payload);
    return auditId;
  },

  async recordAuditEvent(
    adminDb: Firestore,
    params: {
      businessId: string;
      actorId: string;
      actorName: string;
      actorRole: string;
      action: string;
      targetEmployeeId?: string;
      result: "SUCCESS" | "REFUSED";
      errorCode?: string;
      details: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<void> {
    try {
      const { auditId, payload } = buildAuditDoc(params);
      await adminDb.collection("audit_logs").doc(auditId).set(payload);
    } catch (err) {
      console.warn("[ServerAttendanceService] Audit log write warning:", err);
    }
  },

  async resolveTrustedActor(
    adminDb: Firestore,
    reqUser: AuthenticatedUser
  ): Promise<TrustedAttendanceActor> {
    const uid = typeof reqUser.uid === "string" ? reqUser.uid.trim() : "";
    if (!uid) {
      throw new FinopsException("UNAUTHORIZED", "Authenticated actor UID is missing.");
    }

    const userSnap = await adminDb.collection("users").doc(uid).get();
    const userData = toRecordData(userSnap);

    if (userData && isEntityInactive(userData)) {
      throw new FinopsException("INACTIVE_ACTOR", "Actor user profile is inactive or suspended.");
    }

    const tokenBiz = !isInvalidAttendanceTenantId(reqUser.business_id)
      ? reqUser.business_id.trim()
      : null;
    const docBiz = extractCanonicalBusinessId(userData);

    // Reject tenant conflicts across trusted sources (SUPER_ADMIN may intentionally target another tenant via x-business-id)
    if (!reqUser.isSuperAdmin && tokenBiz && docBiz && tokenBiz !== docBiz) {
      throw new FinopsException(
        "CROSS_TENANT_ATTENDANCE_DENIED",
        "Actor token business_id conflicts with user profile business_id."
      );
    }

    // Canonical verified tenant before resolving employee links (never trust empData to override tenant)
    const verifiedActorBiz = tokenBiz || docBiz || null;
    const empIdHint =
      (typeof userData?.employeeId === "string" && userData.employeeId.trim()) ||
      (typeof userData?.employee_id === "string" && userData.employee_id.trim()) ||
      null;

    // Attempt to locate actor's employee record for branch/department/team scoping
    let empData: Record<string, any> | null = null;
    const directEmpSnap = await adminDb.collection("employees").doc(uid).get();
    const directEmpData = toRecordData(directEmpSnap);
    if (directEmpData) {
      const directEmpBiz = extractCanonicalBusinessId(directEmpData);
      if (!reqUser.isSuperAdmin && verifiedActorBiz && directEmpBiz && directEmpBiz !== verifiedActorBiz) {
        throw new FinopsException(
          "CROSS_TENANT_ATTENDANCE_DENIED",
          "Direct employee record belongs to a different tenant."
        );
      }
      if (!reqUser.isSuperAdmin && verifiedActorBiz && !directEmpBiz) {
        throw new FinopsException(
          "MISSING_TENANT_CONTEXT",
          "Direct employee record lacks a canonical business_id."
        );
      }
      if (!reqUser.isSuperAdmin && empIdHint && empIdHint !== directEmpData.id) {
        throw new FinopsException(
          "IDENTITY_SPOOFING_DETECTED",
          "User profile employeeId conflicts with UID-linked employee record."
        );
      }
      empData = directEmpData;
    }

    if (!empData && empIdHint) {
      // P2-1: Strictly validate empIdHint against verifiedActorBiz (fail-closed)
      if (!reqUser.isSuperAdmin && !verifiedActorBiz) {
        throw new FinopsException(
          "MISSING_TENANT_CONTEXT",
          "Cannot resolve employeeId link without a verified user/token business_id."
        );
      }
      const hintSnap = await adminDb.collection("employees").doc(empIdHint).get();
      const hintData = toRecordData(hintSnap);
      if (!hintData) {
        throw new FinopsException(
          "INVALID_EMPLOYEE_LINK",
          "User profile references a non-existent employee record."
        );
      }
      const hintBiz = extractCanonicalBusinessId(hintData);
      if (!hintBiz) {
        throw new FinopsException(
          "MISSING_TENANT_CONTEXT",
          "Linked employee record lacks a canonical business_id."
        );
      }
      if (!reqUser.isSuperAdmin && hintBiz !== verifiedActorBiz) {
        throw new FinopsException(
          "CROSS_TENANT_ATTENDANCE_DENIED",
          "Linked employee record belongs to a different tenant."
        );
      }
      const hintBoundUids = [hintData.firebase_uid, hintData.uid, hintData.userId]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim());
      if (hintBoundUids.length > 0 && !hintBoundUids.includes(uid)) {
        throw new FinopsException(
          "IDENTITY_SPOOFING_DETECTED",
          "Linked employee record is bound to a different Firebase UID."
        );
      }
      empData = hintData;
    }

    if (!empData) {
      try {
        const byFirebaseUidSnap = await adminDb
          .collection("employees")
          .where("firebase_uid", "==", uid)
          .limit(1)
          .get();
        if (!byFirebaseUidSnap.empty) {
          const uidEmp = toRecordData(byFirebaseUidSnap.docs[0]);
          if (uidEmp) {
            const uidEmpBiz = extractCanonicalBusinessId(uidEmp);
            if (!reqUser.isSuperAdmin && verifiedActorBiz && uidEmpBiz && uidEmpBiz !== verifiedActorBiz) {
              throw new FinopsException(
                "CROSS_TENANT_ATTENDANCE_DENIED",
                "Employee record matched by firebase_uid belongs to a different tenant."
              );
            }
            if (!reqUser.isSuperAdmin && verifiedActorBiz && !uidEmpBiz) {
              throw new FinopsException(
                "MISSING_TENANT_CONTEXT",
                "Employee record matched by firebase_uid lacks a canonical business_id."
              );
            }
            empData = uidEmp;
          }
        }
      } catch (err) {
        if (err instanceof FinopsException) throw err;
        // Fallback index tolerance
      }
    }

    let empBiz = extractCanonicalBusinessId(empData);
    const preliminaryActorBiz = verifiedActorBiz || empBiz || null;

    // Verified-email self-binding fallback (same tenant, no conflicting firebase_uid/uid/userId)
    if (!empData && reqUser.emailVerified === true && typeof reqUser.email === "string" && reqUser.email.trim() && preliminaryActorBiz) {
      const trimmedEmail = reqUser.email.trim();
      const normalizedEmail = trimmedEmail.toLowerCase();
      try {
        let byEmailSnap = await adminDb
          .collection("employees")
          .where("email", "==", trimmedEmail)
          .limit(5)
          .get();
        if (byEmailSnap.empty && normalizedEmail !== trimmedEmail) {
          byEmailSnap = await adminDb
            .collection("employees")
            .where("email", "==", normalizedEmail)
            .limit(5)
            .get();
        }
        const candidateDocs = byEmailSnap.empty
          ? []
          : byEmailSnap.docs.map((d) => toRecordData(d)).filter((d): d is Record<string, any> => Boolean(d));
        const safeMatch = candidateDocs.find((cand) => {
          const candBiz = extractCanonicalBusinessId(cand);
          if (!candBiz || candBiz !== preliminaryActorBiz) return false;
          const candEmail = typeof cand.email === "string" ? cand.email.trim().toLowerCase() : "";
          if (candEmail !== normalizedEmail) return false;
          const boundUids = [cand.firebase_uid, cand.uid, cand.userId]
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .map((v) => v.trim());
          // Never bind to an employee record explicitly linked to a different UID
          return boundUids.length === 0 || boundUids.includes(uid);
        });
        if (safeMatch) {
          empData = safeMatch;
          empBiz = extractCanonicalBusinessId(empData);
        }
      } catch {
        // Fallback index tolerance
      }
    }

    const canonicalActorBiz = tokenBiz || docBiz || empBiz || null;
    const tokenRole = normalizeCanonicalAttendanceRole(reqUser.role);
    const docRole = normalizeCanonicalAttendanceRole(userData?.role);

    if (!reqUser.isSuperAdmin && tokenRole && docRole && tokenRole !== docRole) {
      throw new FinopsException(
        "ROLE_SPOOFING_DETECTED",
        "Actor role claim conflicts with persisted user role."
      );
    }

    const effectiveRole = reqUser.isSuperAdmin
      ? "SUPER_ADMIN"
      : docRole || tokenRole || normalizeCanonicalAttendanceRole(empData?.role);

    if (!effectiveRole) {
      throw new FinopsException("INVALID_OR_MISSING_ROLE", "Actor lacks a valid canonical role.");
    }

    if (empData && isEntityInactive(empData)) {
      throw new FinopsException("INACTIVE_ACTOR", "Actor employee record is inactive or suspended.");
    }

    const actorBranch =
      extractCanonicalBranchId(empData) ||
      extractCanonicalBranchId(userData) ||
      (typeof reqUser.branch_id === "string" && reqUser.branch_id.trim() ? reqUser.branch_id.trim() : null);

    const actorDept =
      extractCanonicalDepartmentId(empData) || extractCanonicalDepartmentId(userData);

    // GAP-ATT-01: Read delegation and multi-branch/team scope EXCLUSIVELY from server-protected users/{uid}
    // (Never trust mutable self-profile employee fields for authorization expansion)
    const explicitAttendanceDelegation =
      userData?.explicitAttendanceDelegation === true ||
      userData?.attendanceDelegated === true ||
      (Array.isArray(userData?.permissions) &&
        userData.permissions.includes("attendance.delegate_others"));

    return {
      uid,
      email: reqUser.email || userData?.email || null,
      displayName: userData?.displayName || userData?.name || empData?.name || reqUser.email || uid,
      role: effectiveRole,
      business_id: canonicalActorBiz,
      businessId: canonicalActorBiz,
      isSuperAdmin: Boolean(reqUser.isSuperAdmin),
      employeeId: empData?.id || userData?.employeeId || null,
      branchId: actorBranch,
      departmentId: actorDept,
      authorizedBranchIds:
        normalizeStringArray(userData?.authorizedBranchIds) ||
        normalizeStringArray(userData?.authorizedBranches) ||
        null,
      authorizedDepartmentIds:
        normalizeStringArray(userData?.authorizedDepartmentIds) || null,
      authorizedTeamIds:
        normalizeStringArray(userData?.authorizedTeamIds) || null,
      delegatedEmployeeIds:
        normalizeStringArray(userData?.delegatedEmployeeIds) || null,
      delegatedBranchIds:
        normalizeStringArray(userData?.delegatedBranchIds) || null,
      explicitAttendanceDelegation,
      status: userData?.status || empData?.status || "ACTIVE"
    };
  },

  async resolveTrustedTargetEmployee(
    adminDb: Firestore,
    employeeId: string,
    actor: TrustedAttendanceActor
  ): Promise<TrustedAttendanceTarget> {
    const cleanEmpId = typeof employeeId === "string" ? employeeId.trim() : "";
    if (!cleanEmpId) {
      throw new FinopsException("TARGET_EMPLOYEE_NOT_FOUND", "Target employeeId is required.");
    }

    let empData: Record<string, any> | null = null;

    // 1. Canonical root employees/{employeeId}
    const rootEmpSnap = await adminDb.collection("employees").doc(cleanEmpId).get();
    empData = toRecordData(rootEmpSnap);

    // 2. Legacy business subcollection businesses/{bizId}/employees/{employeeId}
    if (!empData && actor.business_id) {
      const subEmpSnap = await adminDb
        .collection("businesses")
        .doc(actor.business_id)
        .collection("employees")
        .doc(cleanEmpId)
        .get();
      empData = toRecordData(subEmpSnap);
    }

    // 3. Query employees where firebase_uid == cleanEmpId or uid == cleanEmpId
    if (!empData) {
      try {
        const q = await adminDb
          .collection("employees")
          .where("firebase_uid", "==", cleanEmpId)
          .limit(1)
          .get();
        if (!q.empty) {
          empData = toRecordData(q.docs[0]);
        }
      } catch {
        // Ignore query fallback errors
      }
    }

    // 4. Self-service fallback ONLY when target is actor's own UID and user profile exists with canonical business_id
    if (!empData && cleanEmpId === actor.uid) {
      const selfUserSnap = await adminDb.collection("users").doc(actor.uid).get();
      const selfUserData = toRecordData(selfUserSnap);
      if (selfUserData) {
        empData = {
          ...selfUserData,
          id: actor.uid,
          uid: actor.uid,
          firebase_uid: actor.uid,
          name: selfUserData.displayName || selfUserData.name || actor.displayName || actor.email || actor.uid
        };
      }
    }

    if (!empData) {
      throw new FinopsException(
        "TARGET_EMPLOYEE_NOT_FOUND",
        `Trusted employee record for '${cleanEmpId}' was not found.`
      );
    }

    // Fail closed if trusted employee record lacks canonical business_id (NO silent fallback!)
    const canonicalBizId = extractCanonicalBusinessId(empData);
    if (!canonicalBizId) {
      throw new FinopsException(
        "MISSING_TARGET_TENANT_CONTEXT",
        "Target employee record is missing a valid canonical business_id."
      );
    }

    return {
      id: empData.id || cleanEmpId,
      uid: empData.uid || null,
      firebase_uid: empData.firebase_uid || null,
      userId: empData.userId || null,
      email: empData.email || null,
      name: empData.name || empData.displayName || empData.fullName || cleanEmpId,
      role: empData.role || null,
      business_id: canonicalBizId,
      businessId: canonicalBizId,
      branchId: extractCanonicalBranchId(empData),
      departmentId: extractCanonicalDepartmentId(empData),
      managerId: typeof empData.managerId === "string" ? empData.managerId.trim() : null,
      supervisorId: typeof empData.supervisorId === "string" ? empData.supervisorId.trim() : null,
      status: empData.status || "ACTIVE",
      active: empData.active
    };
  },

  async verifyBadgeIfProvided(
    adminDb: Firestore,
    canonicalBusinessId: string,
    targetEmployeeId: string,
    params: {
      method?: string;
      badgeId?: string;
      qrSignature?: string;
      badgePayload?: string | Record<string, unknown> | null;
      qrPayloadHash?: string;
    }
  ): Promise<void> {
    const normalizedMethod = String(params.method || "QR").trim().toUpperCase();
    const isBadgeMethod = normalizedMethod === "QR" || normalizedMethod === "NFC";
    const hasBadgeData = Boolean(
      params.badgeId || params.qrSignature || params.badgePayload || params.qrPayloadHash
    );

    // GAP-ATT-07: QR and NFC methods MUST NEVER skip cryptographic verification when badge fields are omitted
    if (!isBadgeMethod && !hasBadgeData) return;

    let parsedPayload: Record<string, unknown> | null = null;
    let rawPayloadString = "";
    let decodedPayloadString = "";
    if (typeof params.badgePayload === "string" && params.badgePayload.trim()) {
      const trimmedPayload = params.badgePayload.trim();
      rawPayloadString = trimmedPayload;
      let rawToParse = trimmedPayload;
      if (rawToParse.startsWith("ey") && rawToParse.length > 20) {
        try {
          rawToParse = Buffer.from(rawToParse, "base64").toString("utf8");
          decodedPayloadString = rawToParse.trim();
        } catch {
          // Keep original string for downstream validation
        }
      }
      try {
        const jsonVal = JSON.parse(rawToParse);
        if (!jsonVal || typeof jsonVal !== "object" || Array.isArray(jsonVal)) {
          throw new FinopsException("FORGED_BADGE_PAYLOAD", "Malformed badge QR payload.");
        }
        parsedPayload = jsonVal as Record<string, unknown>;
      } catch (parseErr) {
        if (parseErr instanceof FinopsException) throw parseErr;
        if (trimmedPayload.includes("::")) {
          const parts = trimmedPayload.split("::");
          if ((parts[0] === "FINOPS" || parts[0] === "BADGE") && parts.length >= 4) {
            parsedPayload = {
              employee_id: (parts[1] || "").trim(),
              business_id: (parts[2] || "").trim(),
              signature: (parts[3] || "").trim()
            };
          } else {
            throw new FinopsException("FORGED_BADGE_PAYLOAD", "Malformed badge QR payload.");
          }
        } else {
          throw new FinopsException("FORGED_BADGE_PAYLOAD", "Malformed badge QR payload.");
        }
      }
    } else if (params.badgePayload && typeof params.badgePayload === "object") {
      parsedPayload = params.badgePayload;
    }

    const payloadEmpId =
      typeof parsedPayload?.employee_id === "string"
        ? parsedPayload.employee_id.trim()
        : typeof parsedPayload?.employeeId === "string"
          ? parsedPayload.employeeId.trim()
          : "";
    if (payloadEmpId && payloadEmpId !== targetEmployeeId) {
      throw new FinopsException(
        "FORGED_BADGE_PAYLOAD",
        "Badge payload employee_id does not match target employee."
      );
    }

    const payloadBizId =
      typeof parsedPayload?.business_id === "string"
        ? parsedPayload.business_id.trim()
        : typeof parsedPayload?.businessId === "string"
          ? parsedPayload.businessId.trim()
          : "";
    if (payloadBizId && payloadBizId !== canonicalBusinessId) {
      throw new FinopsException(
        "FORBIDDEN_TENANT_CLAIM",
        "Badge payload business_id does not match canonical target business_id."
      );
    }

    const payloadBadgeId =
      typeof parsedPayload?.badge_id === "string"
        ? parsedPayload.badge_id.trim()
        : typeof parsedPayload?.badgeId === "string"
          ? parsedPayload.badgeId.trim()
          : "";

    const providedSig =
      (typeof params.qrSignature === "string" && params.qrSignature.trim()) ||
      (typeof parsedPayload?.signature === "string" && parsedPayload.signature.trim()) ||
      "";

    if (!providedSig) {
      throw new FinopsException(
        "INVALID_BADGE_SIGNATURE",
        "Cryptographic badge signature is required for QR/NFC attendance."
      );
    }

    const matchesBadgeSignature = (doc: Record<string, any> | null, sig: string): boolean => {
      if (!doc || !sig) return false;
      return verifyBadgeHmacSignature(doc, sig);
    };

    // Check for ambiguous duplicate ACTIVE badges across employee_badges
    const empBadgesSnap = await adminDb
      .collection("employee_badges")
      .where("employeeId", "==", targetEmployeeId)
      .get();
    const empBadges = empBadgesSnap.empty
      ? []
      : (empBadgesSnap.docs.map((d) => ({ id: d.id, ...d.data() })) as Record<string, any>[]);
    const activeEmpBadges = empBadges.filter(
      (b) => String(b.status || "").trim().toUpperCase() === "ACTIVE"
    );

    if (activeEmpBadges.length > 1) {
      throw new FinopsException(
        "AMBIGUOUS_ACTIVE_BADGES",
        "Multiple active badges exist for target employee; cryptographic check rejected."
      );
    }

    const requestedBadgeId =
      typeof params.badgeId === "string" && params.badgeId.trim() ? params.badgeId.trim() : "";

    let badgeDoc: Record<string, any> | null = null;
    if (requestedBadgeId) {
      const snap = await adminDb.collection("employee_badges").doc(requestedBadgeId).get();
      const paramBadgeDoc = toRecordData(snap);
      if (paramBadgeDoc) {
        const paramBiz = extractCanonicalBusinessId(paramBadgeDoc);
        const paramIsForeign =
          !paramBiz ||
          paramBiz !== canonicalBusinessId ||
          paramBadgeDoc.employeeId !== targetEmployeeId;

        if (paramIsForeign || matchesBadgeSignature(paramBadgeDoc, providedSig)) {
          badgeDoc = paramBadgeDoc;
        } else {
          // Client supplied a stale badgeId that does not match the scanned QR signature.
          // Resolve the actual badge referenced by the scanned QR (payloadBadgeId or signature match)
          // so scanning a newly rotated ACTIVE badge succeeds and scanning an old REVOKED badge fails as BADGE_NOT_ACTIVE.
          if (payloadBadgeId && payloadBadgeId !== requestedBadgeId) {
            const payloadSnap = await adminDb.collection("employee_badges").doc(payloadBadgeId).get();
            const payloadBadgeDoc = toRecordData(payloadSnap);
            if (payloadBadgeDoc && matchesBadgeSignature(payloadBadgeDoc, providedSig)) {
              badgeDoc = payloadBadgeDoc;
            }
          }
          if (!badgeDoc) {
            const sigMatchedDoc = empBadges.find((b) => matchesBadgeSignature(b, providedSig));
            badgeDoc = sigMatchedDoc || paramBadgeDoc;
          }
        }
      }
    }

    if (!badgeDoc && payloadBadgeId) {
      const payloadSnap = await adminDb.collection("employee_badges").doc(payloadBadgeId).get();
      badgeDoc = toRecordData(payloadSnap);
    }

    if (!badgeDoc) {
      const sigMatchedDoc = empBadges.find((b) => matchesBadgeSignature(b, providedSig));
      if (sigMatchedDoc) {
        badgeDoc = sigMatchedDoc;
      } else if (activeEmpBadges.length === 1) {
        badgeDoc = activeEmpBadges[0];
      } else if (empBadges.length > 0) {
        badgeDoc = empBadges[0];
      }
    }

    if (!badgeDoc) {
      throw new FinopsException("BADGE_NOT_FOUND", "No issued badge exists for this employee.");
    }

    const badgeBiz = extractCanonicalBusinessId(badgeDoc);
    if (!badgeBiz || badgeBiz !== canonicalBusinessId) {
      throw new FinopsException("CROSS_TENANT_ATTENDANCE_DENIED", "Badge belongs to another business.");
    }

    if (badgeDoc.employeeId !== targetEmployeeId) {
      throw new FinopsException("FORGED_BADGE_PAYLOAD", "Badge does not belong to target employee.");
    }

    const badgeStatus = String(badgeDoc.status || "").trim().toUpperCase();
    if (badgeStatus !== "ACTIVE") {
      throw new FinopsException(
        "BADGE_NOT_ACTIVE",
        `Badge cannot be used because status is ${badgeStatus || "UNKNOWN"}.`
      );
    }

    if (badgeDoc.expiresAt && new Date(badgeDoc.expiresAt).getTime() < Date.now()) {
      throw new FinopsException("BADGE_EXPIRED", "Employee badge has expired.");
    }

    if (!matchesBadgeSignature(badgeDoc, providedSig)) {
      throw new FinopsException("INVALID_BADGE_SIGNATURE", "Badge cryptographic signature verification failed.");
    }

    // Verify SHA-256 qrPayloadHash integrity when persisted on the badge or explicitly supplied
    const storedQrPayloadHash =
      typeof badgeDoc.qrPayloadHash === "string" ? badgeDoc.qrPayloadHash.trim().toLowerCase() : "";
    const providedQrPayloadHash =
      typeof params.qrPayloadHash === "string" ? params.qrPayloadHash.trim().toLowerCase() : "";

    const safeHashEqual = (a: string, b: string): boolean => {
      if (!a || !b || a.length !== b.length) return false;
      return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
    };

    if (storedQrPayloadHash) {
      if (providedQrPayloadHash && !safeHashEqual(providedQrPayloadHash, storedQrPayloadHash)) {
        throw new FinopsException(
          "INVALID_BADGE_HASH",
          "Badge QR payload hash verification failed."
        );
      }

      if (rawPayloadString) {
        const computedRawHash = crypto
          .createHash("sha256")
          .update(rawPayloadString, "utf8")
          .digest("hex")
          .toLowerCase();
        const computedDecodedHash =
          decodedPayloadString && decodedPayloadString !== rawPayloadString
            ? crypto
                .createHash("sha256")
                .update(decodedPayloadString, "utf8")
                .digest("hex")
                .toLowerCase()
            : "";
        const hashMatches =
          safeHashEqual(computedRawHash, storedQrPayloadHash) ||
          (computedDecodedHash !== "" && safeHashEqual(computedDecodedHash, storedQrPayloadHash));
        if (!hashMatches) {
          throw new FinopsException(
            "INVALID_BADGE_HASH",
            "Badge QR payload hash verification failed."
          );
        }
      } else if (parsedPayload) {
        const computedObjHash = crypto
          .createHash("sha256")
          .update(JSON.stringify(parsedPayload), "utf8")
          .digest("hex")
          .toLowerCase();
        if (!safeHashEqual(computedObjHash, storedQrPayloadHash)) {
          throw new FinopsException(
            "INVALID_BADGE_HASH",
            "Badge QR payload hash verification failed."
          );
        }
      }
    } else if (providedQrPayloadHash && rawPayloadString) {
      const computedRawHash = crypto
        .createHash("sha256")
        .update(rawPayloadString, "utf8")
        .digest("hex")
        .toLowerCase();
      if (!safeHashEqual(providedQrPayloadHash, computedRawHash)) {
        throw new FinopsException(
          "INVALID_BADGE_HASH",
          "Badge QR payload hash verification failed."
        );
      }
    }
  },

  invalidateServerPayrollLockCache(businessId?: string): void {
    if (businessId && typeof businessId === "string" && businessId.trim()) {
      const biz = businessId.trim();
      serverPayrollLockCache.delete(biz);
      serverPayrollLockInFlight.delete(biz);
      FirestoreReadTelemetry.recordPayrollLockInvalidation(1);
    } else {
      const count = Math.max(1, serverPayrollLockCache.size);
      serverPayrollLockCache.clear();
      serverPayrollLockInFlight.clear();
      FirestoreReadTelemetry.recordPayrollLockInvalidation(count);
    }
  },

  evaluateLockedPayrollCycles(
    cycleDocs: Array<{ id?: string; data: () => Record<string, any> }>,
    normalizedDate: string,
    expectedBusinessId?: string
  ): void {
    const seen = new Set<string>();
    for (const cycleDoc of cycleDocs) {
      const docId = cycleDoc.id || "";
      if (docId && seen.has(docId)) continue;
      if (docId) seen.add(docId);

      const cycle = cycleDoc.data() || {};
      if (cycle.deleted === true || cycle.deleted === "true") {
        continue;
      }
      if (expectedBusinessId) {
        const docBiz = String(cycle.business_id || cycle.businessId || "").trim();
        if (docBiz && docBiz !== expectedBusinessId) {
          continue;
        }
      }
      const status = String(cycle.status || "").trim().toUpperCase();
      if (!LOCKED_PAYROLL_STATUSES.has(status)) {
        continue;
      }
      const start = toDateOnly(cycle.startDate || cycle.periodStart || cycle.period_start);
      const end = toDateOnly(cycle.endDate || cycle.periodEnd || cycle.period_end);
      if (!start || !end) {
        throw new FinopsException(
          "PAYROLL_LOCK_CHECK_FAILED",
          `Cycle de paie verrouillé (${docId || status}) avec bornes de dates manquantes.`
        );
      }
      if (normalizedDate >= start && normalizedDate <= end) {
        FirestoreReadTelemetry.recordPayrollLockRejection(1);
        throw new FinopsException(
          "PAYROLL_PERIOD_LOCKED",
          `La période de paie (${start} - ${end}) est verrouillée (${status}). Pointage refusé.`
        );
      }
    }
  },

  async verifyPayrollPeriodsUnlockedInTransaction(
    transaction: any,
    adminDb: Firestore,
    canonicalBusinessId: string,
    dates: string[],
    endpointLabel = "/api/attendance/tx"
  ): Promise<void> {
    const normalizedDates: string[] = [];
    const seenDates = new Set<string>();
    for (const raw of dates) {
      const norm = toDateOnly(raw);
      if (!norm) {
        throw new FinopsException("INVALID_ATTENDANCE_DATE", "Invalid attendance date.");
      }
      if (!seenDates.has(norm)) {
        seenDates.add(norm);
        normalizedDates.push(norm);
      }
    }
    if (normalizedDates.length === 0) return;

    const started = Date.now();
    let queriesExecuted = 0;
    let docsRead = 0;

    const combinedDocs: ServerPayrollLockDoc[] = [];
    let truncated = false;
    try {
      const runTxTenantLockQuery = async (
        tenantField: "business_id" | "businessId"
      ): Promise<{ docs: ServerPayrollLockDoc[]; truncated: boolean }> => {
        const filteredQ = buildLockedPayrollCyclesQuery(adminDb, tenantField, canonicalBusinessId, true);
        try {
          queriesExecuted += 1;
          const snap = await transaction.get(filteredQ);
          const docs: ServerPayrollLockDoc[] = snap?.docs || [];
          docsRead += docs.length;
          return { docs, truncated: docs.length > SERVER_PAYROLL_LOCK_MAX_COMPLETE };
        } catch (err) {
          if (!isMissingIndexError(err)) throw err;
          const fallbackQ = buildLockedPayrollCyclesQuery(adminDb, tenantField, canonicalBusinessId, false);
          queriesExecuted += 1;
          const fallbackSnap = await transaction.get(fallbackQ);
          const docs: ServerPayrollLockDoc[] = fallbackSnap?.docs || [];
          docsRead += docs.length;
          return { docs, truncated: docs.length > SERVER_PAYROLL_LOCK_MAX_COMPLETE };
        }
      };

      // Query BOTH canonical `business_id` and legacy `businessId` in parallel to eliminate mixed-schema blind spots
      const [snakeRes, camelRes] = await Promise.all([
        runTxTenantLockQuery("business_id"),
        runTxTenantLockQuery("businessId"),
      ]);
      truncated = snakeRes.truncated || camelRes.truncated;

      const seenDocIds = new Set<string>();
      for (const d of [...snakeRes.docs, ...camelRes.docs]) {
        const key = d?.id;
        if (key && seenDocIds.has(key)) continue;
        if (key) seenDocIds.add(key);
        combinedDocs.push(d);
      }

      FirestoreReadTelemetry.record({
        operation: "server_attendance.verifyPayrollLockInTx",
        endpoint: endpointLabel,
        collection: "payroll_cycles",
        outcome: truncated ? "ERROR" : "FIRESTORE_READ",
        firestoreQueries: queriesExecuted,
        docsRead,
        durationMs: Date.now() - started,
        isPayrollLock: true,
      });

      if (normalizedDates.length > 1) {
        FirestoreReadTelemetry.recordRedundantQueriesPrevented(normalizedDates.length - 1, true);
      }
    } catch (err: any) {
      const isQuota = isQuotaExceededError(err);
      FirestoreReadTelemetry.record({
        operation: "server_attendance.verifyPayrollLockInTx",
        endpoint: endpointLabel,
        collection: "payroll_cycles",
        outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
        firestoreQueries: queriesExecuted,
        docsRead,
        durationMs: Date.now() - started,
        isPayrollLock: true,
      });
      throw new FinopsException(
        "PAYROLL_LOCK_CHECK_FAILED",
        `Unable to verify transactional payroll lock status safely: ${err?.message || "DB error"}`
      );
    }

    for (const dt of normalizedDates) {
      this.evaluateLockedPayrollCycles(combinedDocs, dt, canonicalBusinessId);
    }
    if (truncated) {
      FirestoreReadTelemetry.recordPayrollLockRejection(1);
      throw createServerTruncationException();
    }
  },

  async verifyPayrollPeriodUnlockedInTransaction(
    transaction: any,
    adminDb: Firestore,
    canonicalBusinessId: string,
    dateStr: string
  ): Promise<void> {
    await this.verifyPayrollPeriodsUnlockedInTransaction(
      transaction,
      adminDb,
      canonicalBusinessId,
      [dateStr]
    );
  },

  async verifyPayrollPeriodUnlocked(
    adminDb: Firestore,
    canonicalBusinessId: string,
    dateStr: string,
    options: { bypassCache?: boolean; ttlMs?: number; endpoint?: string } = {}
  ): Promise<void> {
    const normalizedDate = toDateOnly(dateStr);
    if (!normalizedDate) {
      throw new FinopsException("INVALID_ATTENDANCE_DATE", "Invalid attendance date.");
    }

    const biz = String(canonicalBusinessId || "").trim();
    const started = Date.now();
    const ttlMs =
      typeof options.ttlMs === "number" && options.ttlMs >= 0
        ? options.ttlMs
        : SERVER_PAYROLL_LOCK_CACHE_TTL_MS;
    const endpoint = options.endpoint || "/api/attendance/check-lock";

    // 1. Fresh tenant-scoped cache hit (only complete, non-truncated non-transactional checks are cached)
    if (!options.bypassCache && ttlMs > 0) {
      const cached = serverPayrollLockCache.get(biz);
      if (cached && Date.now() < cached.expiresAt) {
        FirestoreReadTelemetry.record({
          operation: "server_attendance.verifyPayrollLock",
          endpoint,
          collection: "payroll_cycles",
          outcome: "FRESH_CACHE_HIT",
          firestoreQueries: 0,
          docsRead: 0,
          durationMs: Date.now() - started,
          isPayrollLock: true,
        });
        this.evaluateLockedPayrollCycles(cached.docs, normalizedDate, biz);
        return;
      }
    }

    // 2. Coalesce concurrent identical in-flight checks per tenant
    if (!options.bypassCache) {
      const inFlight = serverPayrollLockInFlight.get(biz);
      if (inFlight) {
        try {
          const res = await inFlight;
          FirestoreReadTelemetry.record({
            operation: "server_attendance.verifyPayrollLock",
            endpoint,
            collection: "payroll_cycles",
            outcome: "IN_FLIGHT_COALESCED",
            firestoreQueries: 0,
            docsRead: 0,
            durationMs: Date.now() - started,
            isPayrollLock: true,
          });
          this.evaluateLockedPayrollCycles(res.docs, normalizedDate, biz);
          if (res.truncated) {
            FirestoreReadTelemetry.recordPayrollLockRejection(1);
            throw createServerTruncationException();
          }
          return;
        } catch (err) {
          FirestoreReadTelemetry.record({
            operation: "server_attendance.verifyPayrollLock",
            endpoint,
            collection: "payroll_cycles",
            outcome: isQuotaExceededError(err) ? "QUOTA_ERROR" : "ERROR",
            firestoreQueries: 0,
            docsRead: 0,
            durationMs: Date.now() - started,
            isPayrollLock: true,
          });
          throw err;
        }
      }
    }

    // 3. Authoritative completeness-checked query against Firestore Admin SDK (fail-closed)
    const fetchPromise = (async (): Promise<ServerPayrollLockFetchResult> => {
      let queriesExecuted = 0;
      let docsRead = 0;
      const combinedDocs: ServerPayrollLockDoc[] = [];
      try {
        const runTenantLockQuery = async (
          tenantField: "business_id" | "businessId"
        ): Promise<{ docs: ServerPayrollLockDoc[]; truncated: boolean }> => {
          try {
            queriesExecuted += 1;
            const snap = await buildLockedPayrollCyclesQuery(adminDb, tenantField, biz, true).get();
            const docs: ServerPayrollLockDoc[] = snap?.docs || [];
            docsRead += docs.length;
            return { docs, truncated: docs.length > SERVER_PAYROLL_LOCK_MAX_COMPLETE };
          } catch (err) {
            if (!isMissingIndexError(err)) throw err;
            queriesExecuted += 1;
            const fallbackSnap = await buildLockedPayrollCyclesQuery(adminDb, tenantField, biz, false).get();
            const docs: ServerPayrollLockDoc[] = fallbackSnap?.docs || [];
            docsRead += docs.length;
            return { docs, truncated: docs.length > SERVER_PAYROLL_LOCK_MAX_COMPLETE };
          }
        };

        const [snakeRes, camelRes] = await Promise.all([
          runTenantLockQuery("business_id"),
          runTenantLockQuery("businessId"),
        ]);
        const truncated = snakeRes.truncated || camelRes.truncated;

        const seenDocIds = new Set<string>();
        for (const d of [...snakeRes.docs, ...camelRes.docs]) {
          const key = d?.id;
          if (key && seenDocIds.has(key)) continue;
          if (key) seenDocIds.add(key);
          combinedDocs.push(d);
        }

        if (truncated) {
          // NEVER cache truncated results
          serverPayrollLockCache.delete(biz);
        } else if (ttlMs > 0) {
          serverPayrollLockCache.set(biz, {
            expiresAt: Date.now() + ttlMs,
            docs: combinedDocs,
          });
        }

        FirestoreReadTelemetry.record({
          operation: "server_attendance.verifyPayrollLock",
          endpoint,
          collection: "payroll_cycles",
          outcome: truncated ? "ERROR" : "FIRESTORE_READ",
          firestoreQueries: queriesExecuted,
          docsRead,
          durationMs: Date.now() - started,
          isPayrollLock: true,
        });
        return { docs: combinedDocs, truncated };
      } catch (err: any) {
        serverPayrollLockCache.delete(biz);
        const isQuota = isQuotaExceededError(err);
        FirestoreReadTelemetry.record({
          operation: "server_attendance.verifyPayrollLock",
          endpoint,
          collection: "payroll_cycles",
          outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
          firestoreQueries: queriesExecuted,
          docsRead,
          durationMs: Date.now() - started,
          isPayrollLock: true,
        });
        throw new FinopsException(
          "PAYROLL_LOCK_CHECK_FAILED",
          `Unable to verify payroll lock status safely: ${err?.message || "DB error"}`
        );
      }
    })();

    if (!options.bypassCache) {
      serverPayrollLockInFlight.set(biz, fetchPromise);
    }

    let result: ServerPayrollLockFetchResult;
    try {
      result = await fetchPromise;
    } finally {
      if (serverPayrollLockInFlight.get(biz) === fetchPromise) {
        serverPayrollLockInFlight.delete(biz);
      }
    }

    this.evaluateLockedPayrollCycles(result.docs, normalizedDate, biz);
    if (result.truncated) {
      FirestoreReadTelemetry.recordPayrollLockRejection(1);
      throw createServerTruncationException();
    }
  },

  async authorizeAndResolveContext(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    action: AttendanceActionKind,
    input: {
      employeeId: string;
      claimedBusinessId?: string | null;
      claimedActorId?: string | null;
      claimedActorRole?: string | null;
      claimedTargetUid?: string | null;
    }
  ): Promise<{
    actor: TrustedAttendanceActor;
    target: TrustedAttendanceTarget;
    decision: AttendanceAuthorizationDecision;
  }> {
    const actor = await this.resolveTrustedActor(adminDb, reqUser);
    const target = await this.resolveTrustedTargetEmployee(adminDb, input.employeeId, actor);

    const decision = authorizeAttendanceAction({
      action,
      actor,
      targetEmployee: target,
      claimedBusinessId: input.claimedBusinessId,
      claimedActorId: input.claimedActorId,
      claimedActorRole: input.claimedActorRole,
      claimedTargetUid: input.claimedTargetUid
    });

    if (!decision.allowed) {
      await this.recordAuditEvent(adminDb, {
        businessId: decision.canonicalBusinessId || actor.business_id || "global",
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(decision.canonicalRole || actor.role || "UNKNOWN"),
        action: `ATTENDANCE_${action.toUpperCase()}_DENIED`,
        targetEmployeeId: target.id,
        result: "REFUSED",
        errorCode: decision.code,
        details: decision.reason
      });

      throw new FinopsException(decision.code, decision.reason);
    }

    return { actor, target, decision };
  },

  async checkInWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: ServerAttendanceCheckInInput
  ): Promise<any> {
    const claimedBusinessId =
      typeof input.businessId === "string" && input.businessId.trim()
        ? input.businessId.trim()
        : typeof input.business_id === "string" && input.business_id.trim()
          ? input.business_id.trim()
          : null;

    const claimedActorId =
      (typeof input.actorId === "string" && input.actorId.trim()) ||
      (typeof input.recordedBy === "string" && input.recordedBy.trim()) ||
      (typeof input.actor?.id === "string" && input.actor.id.trim()) ||
      null;

    const claimedActorRole =
      typeof input.actor?.role === "string" && input.actor.role.trim()
        ? input.actor.role.trim()
        : null;

    const { actor, target, decision } = await this.authorizeAndResolveContext(
      adminDb,
      reqUser,
      "check_in",
      {
        employeeId: input.employeeId,
        claimedBusinessId,
        claimedActorId,
        claimedActorRole
      }
    );

    const canonicalBusinessId = decision.canonicalBusinessId!;
    const canonicalBranchId =
      decision.canonicalBranchId ||
      (typeof input.branchId === "string" && input.branchId.trim()) ||
      (typeof input.branch_id === "string" && input.branch_id.trim()) ||
      "BRANCH_DEFAULT";

    const method = input.method || "QR";
    await this.verifyBadgeIfProvided(adminDb, canonicalBusinessId, target.id, {
      method,
      badgeId: input.badgeId,
      qrSignature: input.qrSignature,
      badgePayload: input.badgePayload,
      qrPayloadHash: input.qrPayloadHash
    });

    const { rules: tenantRules, timezone: businessTimezone } =
      await this.loadTenantAttendanceRulesAndTimezone(adminDb, canonicalBusinessId);

    const resolvedClock = resolveAuthoritativePunchTimestamp({
      timezone: businessTimezone,
      deviceDate: input.deviceDate,
      deviceTime: input.deviceTime,
      overrideTimestamp: input.overrideTimestamp,
      offlineCaptured: input.offlineCaptured,
      offlineEventId: input.offlineEventId,
      localCapturedAt: input.localCapturedAt
    });

    const localIso = resolvedClock.effectiveIso;
    const dateStr = resolvedClock.effectiveDate;
    const timeStr = resolvedClock.effectiveTime;
    const tzStr = resolvedClock.timezone;
    const infoStr = input.deviceInfo || "FINOPS-SERVER-API";
    const deviceId = input.deviceId || "KIOSK-API";
    const location = input.location || "Kiosk Terminal";

    let isUnplanned = false;
    let matchedShift: ShiftScheduleInput | null = null;
    try {
      const shiftSnap = await adminDb
        .collection("shifts")
        .where("business_id", "==", canonicalBusinessId)
        .where("employeeId", "==", target.id)
        .where("date", "==", dateStr)
        .limit(1)
        .get();
      if (shiftSnap.empty) {
        isUnplanned = true;
      } else {
        const sData = toRecordData(shiftSnap.docs[0]);
        if (sData) {
          matchedShift = {
            id: sData.id,
            name: sData.name || sData.title || sData.shiftName || null,
            startTime: sData.startTime || sData.start_time || null,
            endTime: sData.endTime || sData.end_time || null,
            breakMinutes:
              typeof sData.breakMinutes === "number" ? sData.breakMinutes : null,
            unpaidBreakMinutes:
              typeof sData.unpaidBreakMinutes === "number" ? sData.unpaidBreakMinutes : null,
            plannedHours:
              typeof sData.plannedHours === "number" ? sData.plannedHours : null
          };
        }
      }
    } catch {
      isUnplanned = true;
    }

    const checkInMetrics = calculateCheckInMetrics({
      date: dateStr,
      checkInTime: timeStr,
      shift: matchedShift,
      rules: tenantRules as AttendanceRulesExtended,
      explicitPlannedHours: isUnplanned && !matchedShift ? (tenantRules.standardHoursPerDay ?? 0) : undefined,
      requiresSupervisorReview: resolvedClock.requiresSupervisorReview
    });

    const idemHash = sanitizeIdempotencyKey(
      (input as any).idempotencyKey || resolvedClock.offlineEventId
    );
    const idemDocId = idemHash ? `ci_${canonicalBusinessId}_${idemHash}` : null;

    const sessionId = `sess_${crypto.randomBytes(6).toString("hex")}`;
    const eventId = `ev_${crypto.randomBytes(6).toString("hex")}`;
    const auditHash = crypto
      .createHash("sha256")
      .update(`${sessionId}|${canonicalBusinessId}|${target.id}|${actor.uid}|${localIso}`)
      .digest("hex");

    const formattedGeo =
      input.locationGeo &&
      typeof input.locationGeo.latitude === "number" &&
      typeof input.locationGeo.longitude === "number" &&
      !isNaN(input.locationGeo.latitude) &&
      !isNaN(input.locationGeo.longitude)
        ? {
            latitude: input.locationGeo.latitude,
            longitude: input.locationGeo.longitude,
            accuracy: input.locationGeo.accuracy || 0
          }
        : null;

    const newSession: Record<string, any> = {
      sessionId,
      employeeId: target.id,
      employeeUid: target.firebase_uid || target.uid || null,
      businessId: canonicalBusinessId,
      business_id: canonicalBusinessId,
      branchId: canonicalBranchId,
      departmentId: target.departmentId || null,
      recordedBy: actor.uid,
      recordedByRole: decision.canonicalRole,
      actorId: actor.uid,
      checkIn: {
        timestamp: localIso,
        method,
        deviceId,
        location,
        locationGeo: formattedGeo,
        deviceDate: dateStr,
        deviceTime: timeStr,
        deviceTimezone: tzStr,
        deviceInfo: infoStr
      },
      checkOut: null,
      status: "ACTIVE",
      totalMinutes: 0,
      overtimeMinutes: 0,
      lateMinutes: checkInMetrics.lateMinutes,
      scheduledStartTime: checkInMetrics.scheduledStartTime,
      scheduledEndTime: checkInMetrics.scheduledEndTime,
      shiftId: checkInMetrics.shiftId,
      shiftName: checkInMetrics.shiftName,
      offlineCaptured: resolvedClock.offlineCaptured,
      offlineEventId: resolvedClock.offlineEventId,
      localCapturedAt: resolvedClock.localCapturedAt,
      serverReceivedAt: resolvedClock.serverReceivedAt,
      clockDriftSeconds: resolvedClock.clockDriftSeconds,
      requiresSupervisorReview: resolvedClock.requiresSupervisorReview,
      createdAt: localIso,
      unplanned: isUnplanned
    };

    const legacyRecord: Record<string, any> = {
      id: sessionId,
      employeeId: target.id,
      employeeUid: target.firebase_uid || target.uid || null,
      employeeName: target.name || target.id,
      business_id: canonicalBusinessId,
      businessId: canonicalBusinessId,
      branchId: canonicalBranchId,
      departmentId: target.departmentId || "DEPT_DEFAULT",
      date: dateStr,
      checkIn: checkInMetrics.checkIn,
      checkOut: null,
      plannedHours: checkInMetrics.plannedHours,
      realHours: 0,
      actualHours: 0,
      paidHours: 0,
      breakMinutes: 0,
      unpaidBreakMinutes: checkInMetrics.unpaidBreakMinutes,
      lateMinutes: checkInMetrics.lateMinutes,
      overtimeMinutes: 0,
      earlyDepartureMinutes: 0,
      variance: checkInMetrics.variance,
      status: checkInMetrics.status,
      isInProgress: true,
      isIncomplete: false,
      scheduledStartTime: checkInMetrics.scheduledStartTime,
      scheduledEndTime: checkInMetrics.scheduledEndTime,
      shiftId: checkInMetrics.shiftId,
      shiftName: checkInMetrics.shiftName,
      method,
      timezone: tzStr,
      unplanned: isUnplanned,
      offlineCaptured: resolvedClock.offlineCaptured,
      offlineEventId: resolvedClock.offlineEventId,
      localCapturedAt: resolvedClock.localCapturedAt,
      serverReceivedAt: resolvedClock.serverReceivedAt,
      clockDriftSeconds: resolvedClock.clockDriftSeconds,
      requiresSupervisorReview: resolvedClock.requiresSupervisorReview,
      deviceId,
      deviceTimezone: tzStr,
      recordedBy: actor.uid,
      recordedByRole: decision.canonicalRole,
      actorId: actor.uid,
      updatedAt: resolvedClock.serverReceivedAt
    };

    const statusDoc: Record<string, any> = {
      employeeId: target.id,
      business_id: canonicalBusinessId,
      businessId: canonicalBusinessId,
      branchId: canonicalBranchId,
      departmentId: target.departmentId || null,
      activeSessionId: sessionId,
      lastCheckIn: localIso,
      lastCheckInDate: dateStr,
      lastCheckInTime: timeStr,
      deviceId,
      recordedBy: actor.uid,
      recordedByRole: decision.canonicalRole,
      actorId: actor.uid,
      updatedAt: resolvedClock.serverReceivedAt
    };

    const eventDoc: Record<string, any> = {
      eventId,
      action: "CHECK_IN",
      employeeId: target.id,
      business_id: canonicalBusinessId,
      businessId: canonicalBusinessId,
      branchId: canonicalBranchId,
      performedBy: actor.uid,
      performedByRole: decision.canonicalRole,
      actorId: actor.uid,
      timestamp: localIso,
      serverReceivedAt: resolvedClock.serverReceivedAt,
      offlineCaptured: resolvedClock.offlineCaptured,
      clockDriftSeconds: resolvedClock.clockDriftSeconds,
      previousState: null,
      newState: JSON.stringify({
        sessionId,
        employeeId: target.id,
        business_id: canonicalBusinessId,
        branchId: canonicalBranchId,
        date: dateStr,
        checkIn: timeStr,
        status: checkInMetrics.status,
        method,
        offlineCaptured: resolvedClock.offlineCaptured
      }),
      deviceInfo: infoStr,
      auditHash
    };

    let idempotentResult: any = null;

    await adminDb.runTransaction(async (transaction: any) => {
      // 1. ALL transactional reads BEFORE any writes
      const idemRef = idemDocId ? adminDb.collection("attendance_idempotency").doc(idemDocId) : null;
      const idemSnap = idemRef ? await transaction.get(idemRef) : null;
      if (idemSnap?.exists) {
        const stored = idemSnap.data();
        if (stored?.employeeId !== target.id || stored?.action !== "CHECK_IN") {
          throw new FinopsException(
            "IDEMPOTENCY_KEY_CONFLICT",
            "Idempotency key already used for a different attendance operation."
          );
        }
        idempotentResult = stored.response;
        return;
      }

      await this.verifyPayrollPeriodUnlockedInTransaction(
        transaction,
        adminDb,
        canonicalBusinessId,
        dateStr
      );

      const statusRef = adminDb.collection("attendance_status").doc(target.id);
      const statusSnap = await transaction.get(statusRef);
      const existingStatus = statusSnap?.exists ? statusSnap.data() : null;

      let stalePriorSessionRef: any = null;
      let stalePriorSessionData: Record<string, any> | null = null;
      let stalePriorLogRef: any = null;
      let stalePriorLogData: Record<string, any> | null = null;

      if (existingStatus?.activeSessionId) {
        const prevDate =
          existingStatus.lastCheckInDate ||
          (existingStatus.lastCheckIn ? String(existingStatus.lastCheckIn).split("T")[0] : "");
        if (prevDate === dateStr) {
          throw new FinopsException(
            "ALREADY_CHECKED_IN",
            "L'employé a déjà une session de pointage active pour aujourd'hui."
          );
        }

        // GAP-ATT-11: Reconcile and flag unclosed prior-day session instead of stranding ACTIVE
        const prevSessionId = String(existingStatus.activeSessionId).trim();
        if (prevSessionId) {
          stalePriorSessionRef = adminDb.collection("attendance_sessions").doc(prevSessionId);
          stalePriorLogRef = adminDb.collection("attendance_logs").doc(prevSessionId);
          const [prevSessSnap, prevLogSnap] = await Promise.all([
            transaction.get(stalePriorSessionRef),
            transaction.get(stalePriorLogRef)
          ]);
          stalePriorSessionData = toRecordData(prevSessSnap);
          stalePriorLogData = toRecordData(prevLogSnap);
        }
      }

      // 2. Atomic writes (including mandatory audit_logs inside transaction)
      if (stalePriorSessionRef && stalePriorSessionData && stalePriorSessionData.status === "ACTIVE") {
        const flaggedPayload = {
          status: "FLAGGED",
          isIncomplete: true,
          isInProgress: false,
          realHours: 0,
          actualHours: 0,
          paidHours: 0,
          variance: null,
          autoFlagged: true,
          unclosedPriorSession: true,
          flaggedReason: "AUTO_FLAGGED_UNCLOSED_PRIOR_DAY_SESSION",
          supersededBySessionId: sessionId,
          flaggedAt: resolvedClock.serverReceivedAt,
          updatedAt: resolvedClock.serverReceivedAt
        };
        transaction.set(stalePriorSessionRef, flaggedPayload, { merge: true });
        if (stalePriorLogRef && stalePriorLogData) {
          transaction.set(stalePriorLogRef, flaggedPayload, { merge: true });
          transaction.set(
            adminDb.collection("attendance_records").doc(stalePriorSessionData.sessionId || stalePriorLogData.id),
            flaggedPayload,
            { merge: true }
          );
        } else if (stalePriorSessionData.sessionId) {
          transaction.set(
            adminDb.collection("attendance_records").doc(stalePriorSessionData.sessionId),
            flaggedPayload,
            { merge: true }
          );
        }
        const flagEvId = `ev_flag_${crypto.randomBytes(5).toString("hex")}`;
        transaction.set(adminDb.collection("attendance_events").doc(flagEvId), {
          eventId: flagEvId,
          action: "PRIOR_SESSION_FLAGGED",
          employeeId: target.id,
          business_id: canonicalBusinessId,
          businessId: canonicalBusinessId,
          branchId: canonicalBranchId,
          performedBy: actor.uid,
          actorId: actor.uid,
          timestamp: resolvedClock.serverReceivedAt,
          previousState: JSON.stringify({ activeSessionId: existingStatus.activeSessionId, status: "ACTIVE" }),
          newState: JSON.stringify({ flaggedSessionId: existingStatus.activeSessionId, status: "FLAGGED", supersededBySessionId: sessionId }),
          deviceInfo: infoStr,
          auditHash
        });
      }

      transaction.set(statusRef, statusDoc, { merge: true });
      transaction.set(adminDb.collection("attendance_sessions").doc(sessionId), newSession);
      transaction.set(adminDb.collection("attendance_logs").doc(sessionId), legacyRecord);
      transaction.set(adminDb.collection("attendance_records").doc(sessionId), legacyRecord);
      transaction.set(adminDb.collection("attendance_events").doc(eventId), eventDoc);

      const auditId = this.recordAuditEventInTransaction(transaction, adminDb, {
        businessId: canonicalBusinessId,
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(decision.canonicalRole),
        action: "ATTENDANCE_CHECK_IN",
        targetEmployeeId: target.id,
        result: "SUCCESS",
        details: `Check-in recorded for ${target.id} (${dateStr} ${timeStr}) via ${method}.`,
        metadata: {
          sessionId,
          branchId: canonicalBranchId,
          isSelfTarget: decision.isSelfTarget,
          flaggedPriorSessionId: stalePriorSessionData?.status === "ACTIVE" ? existingStatus?.activeSessionId : null
        }
      });

      const responsePayload = {
        session: newSession,
        record: legacyRecord,
        status: statusDoc,
        auditEventId: eventId,
        auditLogId: auditId
      };

      if (idemRef) {
        transaction.set(idemRef, {
          idempotencyKey: idemDocId,
          action: "CHECK_IN",
          business_id: canonicalBusinessId,
          employeeId: target.id,
          actorId: actor.uid,
          createdAt: localIso,
          response: responsePayload
        });
      }
    });

    if (idempotentResult) {
      return { ...idempotentResult, idempotentReplay: true };
    }

    return {
      session: newSession,
      record: legacyRecord,
      status: statusDoc,
      auditEventId: eventId
    };
  },

  async checkOutWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: ServerAttendanceCheckOutInput
  ): Promise<any> {
    const claimedBusinessId =
      typeof input.businessId === "string" && input.businessId.trim()
        ? input.businessId.trim()
        : typeof input.business_id === "string" && input.business_id.trim()
          ? input.business_id.trim()
          : null;

    const claimedActorId =
      (typeof input.actorId === "string" && input.actorId.trim()) ||
      (typeof input.recordedBy === "string" && input.recordedBy.trim()) ||
      (typeof input.actor?.id === "string" && input.actor.id.trim()) ||
      null;

    const claimedActorRole =
      typeof input.actor?.role === "string" && input.actor.role.trim()
        ? input.actor.role.trim()
        : null;

    let initialSessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    let preSessionData: Record<string, any> | null = null;
    let preLegacyData: Record<string, any> | null = null;

    if (!initialSessionId && input.employeeId) {
      const statusSnap = await adminDb.collection("attendance_status").doc(input.employeeId.trim()).get();
      const statusData = toRecordData(statusSnap);
      if (statusData?.activeSessionId) {
        initialSessionId = String(statusData.activeSessionId).trim();
      }
    }

    if (!initialSessionId) {
      throw new FinopsException("SESSION_NOT_FOUND", "Session de pointage active introuvable.");
    }

    const preSessSnap = await adminDb.collection("attendance_sessions").doc(initialSessionId).get();
    const preLegacySnap = await adminDb.collection("attendance_logs").doc(initialSessionId).get();
    preSessionData = toRecordData(preSessSnap);
    preLegacyData = toRecordData(preLegacySnap);

    if (!preSessionData && !preLegacyData) {
      throw new FinopsException("SESSION_NOT_FOUND", "Session ou journal de pointage introuvable.");
    }

    const targetEmployeeId =
      (preSessionData?.employeeId as string) ||
      (preLegacyData?.employeeId as string) ||
      (typeof input.employeeId === "string" ? input.employeeId.trim() : "");

    if (input.employeeId && input.employeeId.trim() !== targetEmployeeId) {
      throw new FinopsException(
        "IDENTITY_SPOOFING_DETECTED",
        "Requested employeeId does not match the active attendance session owner."
      );
    }

    const { actor, target, decision } = await this.authorizeAndResolveContext(
      adminDb,
      reqUser,
      "check_out",
      {
        employeeId: targetEmployeeId,
        claimedBusinessId,
        claimedActorId,
        claimedActorRole
      }
    );

    const canonicalBusinessId = decision.canonicalBusinessId!;
    const sessionBiz =
      extractCanonicalBusinessId(preSessionData) || extractCanonicalBusinessId(preLegacyData);
    if (sessionBiz && sessionBiz !== canonicalBusinessId) {
      throw new FinopsException(
        "CROSS_TENANT_ATTENDANCE_DENIED",
        "Session business_id does not match canonical target employee business_id."
      );
    }

    const method = input.method || "QR";
    await this.verifyBadgeIfProvided(adminDb, canonicalBusinessId, target.id, {
      method,
      badgeId: input.badgeId,
      qrSignature: input.qrSignature,
      badgePayload: input.badgePayload,
      qrPayloadHash: input.qrPayloadHash
    });

    const { rules: tenantRules, timezone: businessTimezone } =
      await this.loadTenantAttendanceRulesAndTimezone(adminDb, canonicalBusinessId);

    const resolvedClock = resolveAuthoritativePunchTimestamp({
      timezone: businessTimezone,
      deviceDate: input.deviceDate,
      deviceTime: input.deviceTime,
      overrideTimestamp: input.overrideTimestamp,
      offlineCaptured: input.offlineCaptured,
      offlineEventId: input.offlineEventId,
      localCapturedAt: input.localCapturedAt
    });

    const localNow = new Date(resolvedClock.effectiveIso);
    const localIso = resolvedClock.effectiveIso;
    const dateStrToday = resolvedClock.effectiveDate;
    const timeStrToday = resolvedClock.effectiveTime;
    const tzStr = resolvedClock.timezone;
    const infoStr = input.deviceInfo || "FINOPS-SERVER-API";
    const deviceId = input.deviceId || preSessionData?.checkIn?.deviceId || "KIOSK-API";

    const formattedGeo =
      input.locationGeo &&
      typeof input.locationGeo.latitude === "number" &&
      typeof input.locationGeo.longitude === "number" &&
      !isNaN(input.locationGeo.latitude) &&
      !isNaN(input.locationGeo.longitude)
        ? {
            latitude: input.locationGeo.latitude,
            longitude: input.locationGeo.longitude,
            accuracy: input.locationGeo.accuracy || 0
          }
        : null;

    const idemHash = sanitizeIdempotencyKey(
      (input as any).idempotencyKey || resolvedClock.offlineEventId
    );
    const idemDocId = idemHash ? `co_${canonicalBusinessId}_${idemHash}` : null;

    let updatedSession: Record<string, any> | null = null;
    let idempotentResult: any = null;
    const eventId = `ev_${crypto.randomBytes(6).toString("hex")}`;

    await adminDb.runTransaction(async (transaction: any) => {
      const idemRef = idemDocId ? adminDb.collection("attendance_idempotency").doc(idemDocId) : null;
      const idemSnap = idemRef ? await transaction.get(idemRef) : null;
      if (idemSnap?.exists) {
        const stored = idemSnap.data();
        if (stored?.employeeId !== target.id || stored?.action !== "CHECK_OUT") {
          throw new FinopsException(
            "IDEMPOTENCY_KEY_CONFLICT",
            "Idempotency key already used for a different attendance operation."
          );
        }
        idempotentResult = stored.response;
        return;
      }

      const sessRef = adminDb.collection("attendance_sessions").doc(initialSessionId);
      const legacyRef = adminDb.collection("attendance_logs").doc(initialSessionId);
      const statusRef = adminDb.collection("attendance_status").doc(target.id);

      const [curSessSnap, curLegacySnap, curStatusSnap] = await Promise.all([
        transaction.get(sessRef),
        transaction.get(legacyRef),
        transaction.get(statusRef)
      ]);

      const sessionData = toRecordData(curSessSnap);
      const legacyData = toRecordData(curLegacySnap);
      const existingStatus = toRecordData(curStatusSnap);

      if (!sessionData && !legacyData) {
        throw new FinopsException("SESSION_NOT_FOUND", "Session de pointage introuvable.");
      }
      if (
        sessionData?.status === "COMPLETED" ||
        sessionData?.status === "AUTO_CLOSED" ||
        (legacyData?.checkOut && !sessionData)
      ) {
        throw new FinopsException("SESSION_ALREADY_COMPLETED", "Cette session est déjà clôturée.");
      }

      let checkInTs: Date;
      if (sessionData?.checkIn?.timestamp?.toDate) {
        checkInTs = sessionData.checkIn.timestamp.toDate();
      } else if (sessionData?.checkIn?.timestamp) {
        checkInTs = new Date(sessionData.checkIn.timestamp);
      } else if (legacyData?.date && legacyData?.checkIn) {
        checkInTs = new Date(`${legacyData.date}T${legacyData.checkIn}`);
      } else {
        checkInTs = new Date(localNow.getTime() - 60000);
      }

      if (resolvedClock.offlineCaptured && localNow.getTime() <= checkInTs.getTime()) {
        throw new FinopsException(
          "INVALID_CHECKOUT_TIME",
          "L'heure de sortie ne peut pas être antérieure ou égale à l'heure d'entrée."
        );
      }

      const dateStr =
        sessionData?.checkIn?.deviceDate ||
        legacyData?.date ||
        getTodayInBusinessTimezone(tzStr, checkInTs);

      // Transactional payroll lock check (GAP-ATT-10)
      await this.verifyPayrollPeriodUnlockedInTransaction(
        transaction,
        adminDb,
        canonicalBusinessId,
        dateStr
      );

      const checkInTimeStr =
        legacyData?.checkIn ||
        sessionData?.checkIn?.deviceTime ||
        formatTimeInBusinessTimezone(tzStr, checkInTs);

      const explicitPlanned =
        typeof legacyData?.plannedHours === "number" && Number.isFinite(legacyData.plannedHours)
          ? legacyData.plannedHours
          : undefined;

      const shiftHint: ShiftScheduleInput | null =
        legacyData?.scheduledStartTime || legacyData?.scheduledEndTime || legacyData?.shiftId
          ? {
              id: legacyData?.shiftId || sessionData?.shiftId || null,
              name: legacyData?.shiftName || sessionData?.shiftName || null,
              startTime: legacyData?.scheduledStartTime || sessionData?.scheduledStartTime || null,
              endTime: legacyData?.scheduledEndTime || sessionData?.scheduledEndTime || null,
              unpaidBreakMinutes:
                typeof legacyData?.unpaidBreakMinutes === "number"
                  ? legacyData.unpaidBreakMinutes
                  : null,
              plannedHours: explicitPlanned ?? null
            }
          : null;

      const checkOutMetrics = calculateCheckOutMetrics({
        date: dateStr,
        checkInTime: checkInTimeStr,
        checkOutTime: timeStrToday,
        checkInIso: checkInTs.toISOString(),
        checkOutIso: localIso,
        shift: shiftHint,
        rules: tenantRules as AttendanceRulesExtended,
        explicitPlannedHours: explicitPlanned,
        existingLateMinutes:
          typeof legacyData?.lateMinutes === "number"
            ? legacyData.lateMinutes
            : typeof sessionData?.lateMinutes === "number"
              ? sessionData.lateMinutes
              : null,
        requiresSupervisorReview:
          resolvedClock.requiresSupervisorReview || Boolean(sessionData?.requiresSupervisorReview)
      });

      const canonicalBranchId =
        decision.canonicalBranchId ||
        sessionData?.branchId ||
        legacyData?.branchId ||
        "BRANCH_DEFAULT";

      updatedSession = {
        sessionId: initialSessionId,
        employeeId: target.id,
        employeeUid: target.firebase_uid || target.uid || null,
        businessId: canonicalBusinessId,
        business_id: canonicalBusinessId,
        branchId: canonicalBranchId,
        recordedBy: actor.uid,
        recordedByRole: decision.canonicalRole,
        actorId: actor.uid,
        checkIn: sessionData?.checkIn || {
          timestamp: checkInTs.toISOString(),
          method,
          deviceId,
          location: "Kiosk Terminal",
          deviceDate: dateStr,
          deviceTime: checkInTimeStr,
          deviceTimezone: tzStr,
          deviceInfo: infoStr
        },
        checkOut: {
          timestamp: localIso,
          method,
          locationGeo: formattedGeo,
          deviceDate: dateStrToday,
          deviceTime: timeStrToday,
          deviceTimezone: tzStr,
          deviceInfo: infoStr
        },
        status: checkOutMetrics.isFlagged ? "FLAGGED" : "COMPLETED",
        totalMinutes: checkOutMetrics.netMinutes,
        grossMinutes: checkOutMetrics.grossMinutes,
        breakMinutes: checkOutMetrics.breakMinutes,
        lateMinutes: checkOutMetrics.lateMinutes,
        overtimeMinutes: checkOutMetrics.overtimeMinutes,
        earlyDepartureMinutes: checkOutMetrics.earlyDepartureMinutes,
        isOvernightShift: checkOutMetrics.isOvernightShift,
        flaggedReason: checkOutMetrics.flaggedReason,
        offlineCaptured: resolvedClock.offlineCaptured || Boolean(sessionData?.offlineCaptured),
        offlineEventId: resolvedClock.offlineEventId || sessionData?.offlineEventId || null,
        localCapturedAt: resolvedClock.localCapturedAt || sessionData?.localCapturedAt || null,
        serverReceivedAt: resolvedClock.serverReceivedAt,
        clockDriftSeconds: resolvedClock.clockDriftSeconds,
        requiresSupervisorReview:
          resolvedClock.requiresSupervisorReview || Boolean(sessionData?.requiresSupervisorReview),
        updatedAt: resolvedClock.serverReceivedAt
      };

      const updatedLegacy = {
        id: initialSessionId,
        employeeId: target.id,
        employeeUid: target.firebase_uid || target.uid || null,
        employeeName: legacyData?.employeeName || target.name || target.id,
        business_id: canonicalBusinessId,
        businessId: canonicalBusinessId,
        branchId: canonicalBranchId,
        departmentId: target.departmentId || legacyData?.departmentId || "DEPT_DEFAULT",
        date: dateStr,
        checkIn: checkInTimeStr,
        checkOut: checkOutMetrics.checkOut,
        checkOutDate: checkOutMetrics.checkOutDate,
        isOvernightShift: checkOutMetrics.isOvernightShift,
        isIncomplete: checkOutMetrics.isIncomplete,
        isInProgress: false,
        plannedHours: checkOutMetrics.plannedHours,
        grossHours: checkOutMetrics.grossHours,
        realHours: checkOutMetrics.realHours,
        actualHours: checkOutMetrics.actualHours,
        paidHours: checkOutMetrics.paidHours,
        breakMinutes: checkOutMetrics.breakMinutes,
        unpaidBreakMinutes: checkOutMetrics.unpaidBreakMinutes,
        lateMinutes: checkOutMetrics.lateMinutes,
        overtimeMinutes: checkOutMetrics.overtimeMinutes,
        earlyDepartureMinutes: checkOutMetrics.earlyDepartureMinutes,
        variance: checkOutMetrics.variance,
        status: checkOutMetrics.status,
        autoFlagged: checkOutMetrics.isFlagged,
        flaggedReason: checkOutMetrics.flaggedReason,
        scheduledStartTime: legacyData?.scheduledStartTime || sessionData?.scheduledStartTime || null,
        scheduledEndTime: legacyData?.scheduledEndTime || sessionData?.scheduledEndTime || null,
        shiftId: legacyData?.shiftId || sessionData?.shiftId || null,
        shiftName: legacyData?.shiftName || sessionData?.shiftName || null,
        method,
        timezone: tzStr,
        unplanned: Boolean(legacyData?.unplanned),
        offlineCaptured: resolvedClock.offlineCaptured || Boolean(legacyData?.offlineCaptured),
        offlineEventId: resolvedClock.offlineEventId || legacyData?.offlineEventId || null,
        localCapturedAt: resolvedClock.localCapturedAt || legacyData?.localCapturedAt || null,
        serverReceivedAt: resolvedClock.serverReceivedAt,
        clockDriftSeconds: resolvedClock.clockDriftSeconds,
        requiresSupervisorReview:
          resolvedClock.requiresSupervisorReview || Boolean(legacyData?.requiresSupervisorReview),
        deviceId,
        deviceTimezone: tzStr,
        recordedBy: actor.uid,
        recordedByRole: decision.canonicalRole,
        actorId: actor.uid,
        updatedAt: resolvedClock.serverReceivedAt
      };

      // GAP-ATT-11: Only clear activeSessionId if attendance_status still points to THIS sessionId
      const shouldClearActiveSession = existingStatus?.activeSessionId === initialSessionId;
      const statusDoc: Record<string, any> = {
        employeeId: target.id,
        business_id: canonicalBusinessId,
        businessId: canonicalBusinessId,
        branchId: canonicalBranchId,
        ...(shouldClearActiveSession ? { activeSessionId: null } : {}),
        lastCheckOut: localIso,
        lastCheckOutDate: dateStrToday,
        lastCheckOutTime: timeStrToday,
        recordedBy: actor.uid,
        recordedByRole: decision.canonicalRole,
        actorId: actor.uid,
        updatedAt: localIso
      };

      const auditHash = crypto
        .createHash("sha256")
        .update(`${initialSessionId}|CHECK_OUT|${canonicalBusinessId}|${target.id}|${actor.uid}|${localIso}`)
        .digest("hex");

      const eventDoc = {
        eventId,
        action: "CHECK_OUT",
        employeeId: target.id,
        business_id: canonicalBusinessId,
        businessId: canonicalBusinessId,
        branchId: canonicalBranchId,
        performedBy: actor.uid,
        performedByRole: decision.canonicalRole,
        actorId: actor.uid,
        timestamp: localIso,
        previousState: JSON.stringify(sessionData || legacyData),
        newState: JSON.stringify(updatedSession),
        deviceInfo: infoStr,
        auditHash
      };

      transaction.set(sessRef, updatedSession, { merge: true });
      transaction.set(legacyRef, updatedLegacy, { merge: true });
      transaction.set(
        adminDb.collection("attendance_records").doc(initialSessionId),
        updatedLegacy,
        { merge: true }
      );
      transaction.set(statusRef, statusDoc, { merge: true });
      transaction.set(adminDb.collection("attendance_events").doc(eventId), eventDoc);

      const auditId = this.recordAuditEventInTransaction(transaction, adminDb, {
        businessId: canonicalBusinessId,
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(decision.canonicalRole),
        action: "ATTENDANCE_CHECK_OUT",
        targetEmployeeId: target.id,
        result: "SUCCESS",
        details: `Check-out recorded for ${target.id} (${dateStrToday} ${timeStrToday}).`,
        metadata: {
          sessionId: initialSessionId,
          isSelfTarget: decision.isSelfTarget,
          clearedActiveSession: shouldClearActiveSession
        }
      });

      const responsePayload = {
        session: updatedSession,
        auditEventId: eventId,
        auditLogId: auditId
      };

      if (idemRef) {
        transaction.set(idemRef, {
          idempotencyKey: idemDocId,
          action: "CHECK_OUT",
          business_id: canonicalBusinessId,
          employeeId: target.id,
          actorId: actor.uid,
          createdAt: localIso,
          response: responsePayload
        });
      }
    });

    if (idempotentResult) {
      return { ...idempotentResult, idempotentReplay: true };
    }

    return {
      session: updatedSession,
      auditEventId: eventId
    };
  },

  async loadTenantAttendanceRulesAndTimezone(
    adminDb: Firestore,
    canonicalBusinessId: string,
    employeeScheduleHint?: { scheduledStartTime?: string | null; standardHoursPerDay?: number | null } | null
  ): Promise<{ rules: TenantAttendanceRulesConfig; timezone: string }> {
    let rulesDoc: Record<string, any> | null = null;
    let businessDoc: Record<string, any> | null = null;

    try {
      const [rulesSnap, bizSnap] = await Promise.all([
        adminDb.collection("attendance_rules").doc(canonicalBusinessId).get(),
        adminDb.collection("businesses").doc(canonicalBusinessId).get()
      ]);
      rulesDoc = toRecordData(rulesSnap);
      businessDoc = toRecordData(bizSnap);
    } catch (err) {
      if (isQuotaExceededError(err) || isPermissionDeniedError(err)) {
        throw mapFirestoreRuntimeError(err, "Chargement des règles de pointage impossible");
      }
    }

    const rawTz =
      rulesDoc?.timezone ||
      businessDoc?.settings?.timezone ||
      businessDoc?.timezone ||
      DEFAULT_BUSINESS_TIMEZONE;
    const timezone = resolveBusinessTimezone(rawTz);

    const rules: TenantAttendanceRulesConfig = {
      timezone,
      standardHoursPerDay:
        typeof employeeScheduleHint?.standardHoursPerDay === "number" &&
        employeeScheduleHint.standardHoursPerDay > 0
          ? employeeScheduleHint.standardHoursPerDay
          : typeof rulesDoc?.standardHoursPerDay === "number" && rulesDoc.standardHoursPerDay > 0
            ? rulesDoc.standardHoursPerDay
            : 8,
      scheduledStartTime:
        (typeof employeeScheduleHint?.scheduledStartTime === "string" &&
          employeeScheduleHint.scheduledStartTime.trim()) ||
        (typeof rulesDoc?.scheduledStartTime === "string" && rulesDoc.scheduledStartTime.trim()) ||
        (typeof rulesDoc?.workdayStart === "string" && rulesDoc.workdayStart.trim()) ||
        (typeof rulesDoc?.defaultStartTime === "string" && rulesDoc.defaultStartTime.trim()) ||
        null,
      scheduledEndTime:
        (typeof rulesDoc?.scheduledEndTime === "string" && rulesDoc.scheduledEndTime.trim()) ||
        (typeof rulesDoc?.workdayEnd === "string" && rulesDoc.workdayEnd.trim()) ||
        null,
      lateToleranceMinutes:
        typeof rulesDoc?.lateToleranceMinutes === "number" &&
        Number.isFinite(rulesDoc.lateToleranceMinutes) &&
        rulesDoc.lateToleranceMinutes >= 0
          ? rulesDoc.lateToleranceMinutes
          : null,
      criticalLateMinutes:
        typeof rulesDoc?.criticalLateMinutes === "number" &&
        Number.isFinite(rulesDoc.criticalLateMinutes) &&
        rulesDoc.criticalLateMinutes >= 0
          ? rulesDoc.criticalLateMinutes
          : null,
      breakMinutes:
        typeof rulesDoc?.breakMinutes === "number" &&
        Number.isFinite(rulesDoc.breakMinutes) &&
        rulesDoc.breakMinutes > 0
          ? rulesDoc.breakMinutes
          : null,
      unpaidBreakMinutes:
        typeof rulesDoc?.unpaidBreakMinutes === "number" &&
        Number.isFinite(rulesDoc.unpaidBreakMinutes) &&
        rulesDoc.unpaidBreakMinutes > 0
          ? rulesDoc.unpaidBreakMinutes
          : null,
      autoDeductBreakAfterHours:
        typeof rulesDoc?.autoDeductBreakAfterHours === "number" &&
        Number.isFinite(rulesDoc.autoDeductBreakAfterHours) &&
        rulesDoc.autoDeductBreakAfterHours > 0
          ? rulesDoc.autoDeductBreakAfterHours
          : null,
      nightShiftStart:
        typeof rulesDoc?.nightShiftStart === "string" ? rulesDoc.nightShiftStart.trim() : null,
      nightShiftEnd:
        typeof rulesDoc?.nightShiftEnd === "string" ? rulesDoc.nightShiftEnd.trim() : null
    };

    return { rules, timezone };
  },

  async findAllAttendanceRecordsForDate(
    adminDb: Firestore,
    canonicalBusinessId: string,
    employeeId: string,
    normalizedDate: string
  ): Promise<{
    records: Record<string, any>[];
    openSession: Record<string, any> | null;
  }> {
    const byId = new Map<string, Record<string, any>>();
    const deterministicId = `att_${employeeId}_${normalizedDate}`;

    const addIfValid = (raw: Record<string, any> | null) => {
      if (!raw || !raw.id || raw.deleted === true) return;
      const docBiz = extractCanonicalBusinessId(raw);
      if (docBiz && docBiz !== canonicalBusinessId) return;
      if (raw.employeeId && raw.employeeId !== employeeId) return;
      if (raw.date && toDateOnly(raw.date) !== normalizedDate) return;
      if (!byId.has(raw.id)) {
        byId.set(raw.id, raw);
      }
    };

    const [detRecSnap, detLogSnap] = await Promise.all([
      adminDb.collection("attendance_records").doc(deterministicId).get(),
      adminDb.collection("attendance_logs").doc(deterministicId).get()
    ]);
    addIfValid(toRecordData(detRecSnap));
    addIfValid(toRecordData(detLogSnap));

    const scanCollection = async (colName: "attendance_records" | "attendance_logs") => {
      try {
        const snap = await adminDb
          .collection(colName)
          .where("business_id", "==", canonicalBusinessId)
          .where("employeeId", "==", employeeId)
          .where("date", "==", normalizedDate)
          .limit(10)
          .get();
        for (const d of snap.docs || []) {
          addIfValid(toRecordData(d));
        }
      } catch (err) {
        if (isQuotaExceededError(err) || isPermissionDeniedError(err)) {
          throw err;
        }
        try {
          const fallbackSnap = await adminDb
            .collection(colName)
            .where("employeeId", "==", employeeId)
            .limit(100)
            .get();
          for (const d of fallbackSnap.docs || []) {
            addIfValid(toRecordData(d));
          }
        } catch (fallbackErr) {
          if (isQuotaExceededError(fallbackErr) || isPermissionDeniedError(fallbackErr)) {
            throw fallbackErr;
          }
        }
      }
    };

    await Promise.all([scanCollection("attendance_records"), scanCollection("attendance_logs")]);

    // Check active attendance_status / open attendance_sessions for this employee on normalizedDate
    let openSession: Record<string, any> | null = null;
    try {
      const statusSnap = await adminDb.collection("attendance_status").doc(employeeId).get();
      const statusDoc = toRecordData(statusSnap);
      if (
        statusDoc &&
        statusDoc.isClockedIn === true &&
        typeof statusDoc.activeSessionId === "string" &&
        statusDoc.activeSessionId.trim()
      ) {
        const activeSessId = statusDoc.activeSessionId.trim();
        const sessSnap = await adminDb.collection("attendance_sessions").doc(activeSessId).get();
        const sessData = toRecordData(sessSnap);
        const sessBiz = extractCanonicalBusinessId(sessData);
        const sessDate = toDateOnly(sessData?.checkIn?.deviceDate || sessData?.date || sessData?.createdAt);
        if (
          sessData &&
          (!sessBiz || sessBiz === canonicalBusinessId) &&
          sessDate === normalizedDate
        ) {
          openSession = sessData;
          // If the active session has a corresponding attendance_records/logs doc not yet collected, collect it
          if (!byId.has(activeSessId)) {
            const [sRec, sLog] = await Promise.all([
              adminDb.collection("attendance_records").doc(activeSessId).get(),
              adminDb.collection("attendance_logs").doc(activeSessId).get()
            ]);
            addIfValid(toRecordData(sRec));
            addIfValid(toRecordData(sLog));
            if (!byId.has(activeSessId)) {
              // Synthesize view from open session so operator edits the real sessionId rather than creating a duplicate
              byId.set(activeSessId, {
                id: activeSessId,
                employeeId,
                business_id: canonicalBusinessId,
                branchId: sessData.branchId || "BRANCH_DEFAULT",
                departmentId: sessData.departmentId || "DEPT_DEFAULT",
                date: normalizedDate,
                checkIn: sessData.checkIn?.deviceTime || null,
                checkOut: sessData.checkOut?.deviceTime || null,
                plannedHours: 8,
                realHours: 0,
                variance: -8,
                status: "NORMAL",
                isIncomplete: !sessData.checkOut,
                updatedAt: sessData.updatedAt || sessData.createdAt || null
              });
            }
          }
        }
      }
    } catch (err) {
      if (isQuotaExceededError(err) || isPermissionDeniedError(err)) {
        throw err;
      }
    }

    const records = Array.from(byId.values()).sort((a, b) =>
      String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
    );
    return { records, openSession };
  },

  async findExistingAttendanceRecordForDate(
    adminDb: Firestore,
    canonicalBusinessId: string,
    employeeId: string,
    normalizedDate: string
  ): Promise<Record<string, any> | null> {
    const { records } = await this.findAllAttendanceRecordsForDate(
      adminDb,
      canonicalBusinessId,
      employeeId,
      normalizedDate
    );
    return records[0] || null;
  },

  async searchEmployeesForOverrideWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: { query?: string; businessId?: string; limit?: number; cursor?: string | null }
  ): Promise<{
    employees: ServerAttendanceEmployeeSearchItem[];
    totalMatched: number;
    timezone: string;
    hasMore: boolean;
    nextCursor: string | null;
    truncated: boolean;
  }> {
    try {
      const actor = await this.resolveTrustedActor(adminDb, reqUser);
      const canonicalRole = normalizeCanonicalAttendanceRole(actor.role);
      const allowedOverrideRoles = new Set(["OWNER", "ADMIN", "OWNER_ADMIN", "MANAGER", "SUPER_ADMIN"]);
      if (!canonicalRole || (!actor.isSuperAdmin && !allowedOverrideRoles.has(canonicalRole))) {
        throw new FinopsException(
          "OVERRIDE_FORBIDDEN_FOR_ROLE",
          `Le rôle '${canonicalRole || actor.role || "UNKNOWN"}' n'est pas autorisé à rechercher des employés pour une dérogation de pointage.`
        );
      }

      const claimedBusinessId =
        typeof input.businessId === "string" && input.businessId.trim()
          ? input.businessId.trim()
          : null;

      if (
        !actor.isSuperAdmin &&
        claimedBusinessId &&
        actor.business_id &&
        claimedBusinessId !== actor.business_id
      ) {
        throw new FinopsException(
          "CROSS_TENANT_ATTENDANCE_DENIED",
          "Accès inter-entreprise refusé pour la recherche d'employés."
        );
      }

      const canonicalBusinessId = actor.isSuperAdmin
        ? claimedBusinessId || actor.business_id
        : actor.business_id;

      if (!canonicalBusinessId || isInvalidAttendanceTenantId(canonicalBusinessId)) {
        throw new FinopsException(
          "MISSING_TENANT_CONTEXT",
          "Contexte d'entreprise valide requis pour rechercher les employés."
        );
      }

      const maxResults = Math.min(Math.max(Number(input.limit) || 20, 1), 50);
      const rawQuery = typeof input.query === "string" ? input.query.trim() : "";
      const queryNorm = normalizeSearchToken(rawQuery);
      const cursorId = typeof input.cursor === "string" && input.cursor.trim() ? input.cursor.trim() : null;

      const deduped = new Map<string, Record<string, any>>();
      const scored: Array<{ score: number; item: ServerAttendanceEmployeeSearchItem }> = [];
      const seenScoredIds = new Set<string>();

      const evaluateCandidate = (emp: Record<string, any>) => {
        if (!emp || !emp.id || seenScoredIds.has(emp.id)) return;
        if (emp.deleted === true) return;
        const empBiz = extractCanonicalBusinessId(emp);
        if (!empBiz || empBiz !== canonicalBusinessId) return;

        const target: TrustedAttendanceTarget = {
          id: emp.id,
          uid: emp.uid || null,
          firebase_uid: emp.firebase_uid || null,
          userId: emp.userId || null,
          email: emp.email || null,
          name:
            emp.name ||
            emp.displayName ||
            emp.fullName ||
            [emp.firstName, emp.lastName].filter(Boolean).join(" ").trim() ||
            emp.id,
          role: emp.role || null,
          business_id: empBiz,
          businessId: empBiz,
          branchId: extractCanonicalBranchId(emp),
          departmentId: extractCanonicalDepartmentId(emp),
          managerId: typeof emp.managerId === "string" ? emp.managerId.trim() : null,
          supervisorId: typeof emp.supervisorId === "string" ? emp.supervisorId.trim() : null,
          status: emp.status || "ACTIVE",
          active: emp.active
        };

        const isActive = !isEntityInactive(emp);
        const scopeDecision = authorizeAttendanceAction({
          action: "override",
          actor,
          targetEmployee: { ...target, status: "ACTIVE", active: true },
          claimedBusinessId: canonicalBusinessId
        });
        if (!scopeDecision.allowed) {
          return;
        }

        const realDecision = isActive
          ? scopeDecision
          : authorizeAttendanceAction({
              action: "override",
              actor,
              targetEmployee: target,
              claimedBusinessId: canonicalBusinessId
            });

        const firstName =
          typeof emp.firstName === "string" && emp.firstName.trim()
            ? emp.firstName.trim()
            : typeof emp.first_name === "string" && emp.first_name.trim()
              ? emp.first_name.trim()
              : null;
        const lastName =
          typeof emp.lastName === "string" && emp.lastName.trim()
            ? emp.lastName.trim()
            : typeof emp.last_name === "string" && emp.last_name.trim()
              ? emp.last_name.trim()
              : null;
        const fullName =
          target.name ||
          [firstName, lastName].filter(Boolean).join(" ").trim() ||
          emp.id;
        const matricule =
          (typeof emp.matricule === "string" && emp.matricule.trim()) ||
          (typeof emp.registrationNumber === "string" && emp.registrationNumber.trim()) ||
          (typeof emp.registration_number === "string" && emp.registration_number.trim()) ||
          (typeof emp.badgeNumber === "string" && emp.badgeNumber.trim()) ||
          null;
        const employeeCode =
          (typeof emp.employeeCode === "string" && emp.employeeCode.trim()) ||
          (typeof emp.code === "string" && emp.code.trim()) ||
          (typeof emp.employee_number === "string" && emp.employee_number.trim()) ||
          null;

        const searchableFields = [
          normalizeSearchToken(fullName),
          normalizeSearchToken(firstName),
          normalizeSearchToken(lastName),
          normalizeSearchToken([firstName, lastName].filter(Boolean).join(" ")),
          normalizeSearchToken([lastName, firstName].filter(Boolean).join(" ")),
          normalizeSearchToken(emp.email),
          normalizeSearchToken(matricule),
          normalizeSearchToken(employeeCode),
          normalizeSearchToken(emp.id)
        ].filter(Boolean);

        let score = 10;
        if (queryNorm) {
          const tokens = queryNorm.split(/\s+/).filter(Boolean);
          const allTokensMatch = tokens.every((tok) =>
            searchableFields.some((field) => field.includes(tok))
          );
          if (!allTokensMatch) return;

          if (searchableFields.some((field) => field === queryNorm)) {
            score = 100;
          } else if (searchableFields.some((field) => field.startsWith(queryNorm))) {
            score = 70;
          } else {
            score = 40;
          }
        }
        if (isActive) score += 5;

        seenScoredIds.add(target.id);
        scored.push({
          score,
          item: {
            id: target.id,
            name: fullName,
            firstName,
            lastName,
            email: target.email || null,
            matricule,
            employeeCode,
            branchId: target.branchId || null,
            departmentId: target.departmentId || null,
            role: target.role || null,
            status: String(target.status || (isActive ? "ACTIVE" : "INACTIVE")),
            isActive,
            canOverride: realDecision.allowed,
            disabledReason: realDecision.allowed ? null : realDecision.reason,
            scheduledStartTime:
              typeof emp.scheduledStartTime === "string" && emp.scheduledStartTime.trim()
                ? emp.scheduledStartTime.trim()
                : null,
            standardHoursPerDay:
              typeof emp.standardHoursPerDay === "number" && emp.standardHoursPerDay > 0
                ? emp.standardHoursPerDay
                : null
          }
        });
      };

      // Phase 1: Targeted direct/exact lookups for non-empty query (O(1) reads even for tenants with > 250 or > 2000 employees)
      if (rawQuery && !cursorId) {
        const directLookups: Promise<void>[] = [];

        // Exact document ID lookup (safe only when query has no slashes)
        if (!rawQuery.includes("/")) {
          directLookups.push(
            adminDb
              .collection("employees")
              .doc(rawQuery)
              .get()
              .then((snap) => {
                const d = toRecordData(snap);
                if (d && extractCanonicalBusinessId(d) === canonicalBusinessId) {
                  deduped.set(d.id, d);
                  evaluateCandidate(d);
                }
              })
              .catch((err) => {
                if (isInfrastructureBackendError(err)) throw err;
              })
          );
        }

        // Exact email lookup
        if (rawQuery.includes("@")) {
          const emailCandidates = Array.from(new Set([rawQuery, rawQuery.toLowerCase()]));
          for (const em of emailCandidates) {
            directLookups.push(
              adminDb
                .collection("employees")
                .where("business_id", "==", canonicalBusinessId)
                .where("email", "==", em)
                .limit(5)
                .get()
                .then((snap) => {
                  for (const docSnap of snap.docs || []) {
                    const d = toRecordData(docSnap);
                    if (d && d.id) {
                      deduped.set(d.id, d);
                      evaluateCandidate(d);
                    }
                  }
                })
                .catch((err) => {
                  if (isInfrastructureBackendError(err)) throw err;
                })
            );
          }
        }

        // Exact matricule / employeeCode lookup (useful for large tenants where employee is past page cap)
        if (!rawQuery.includes(" ") && rawQuery.length >= 3) {
          for (const field of ["matricule", "employeeCode", "registrationNumber"] as const) {
            directLookups.push(
              adminDb
                .collection("employees")
                .where("business_id", "==", canonicalBusinessId)
                .where(field, "==", rawQuery)
                .limit(5)
                .get()
                .then((snap) => {
                  for (const docSnap of snap.docs || []) {
                    const d = toRecordData(docSnap);
                    if (d && d.id) {
                      deduped.set(d.id, d);
                      evaluateCandidate(d);
                    }
                  }
                })
                .catch((err) => {
                  if (isInfrastructureBackendError(err)) throw err;
                })
            );
          }
        }

        await Promise.all(directLookups);
      }

      // Phase 2: Bounded cursor-paginated tenant-scoped scan
      // - Empty query: reads only 1 page (50 docs) to avoid wasting Firestore quota when opening modal
      // - Non-empty query: paginates with startAfter in chunks of 100 up to MAX_SCAN_DOCS (2000),
      //   stopping early as soon as enough matches are found or the tenant collection ends.
      const PAGE_SIZE = queryNorm ? 100 : Math.max(maxResults + 10, 50);
      const MAX_PAGES = queryNorm ? 20 : 1; // Up to 2,000 employees reachable via paginated search
      let lastScannedDocSnap: any = null;
      let totalScanned = 0;
      let hasMore = false;
      let truncated = false;
      let nextCursor: string | null = null;

      if (cursorId) {
        const cursorSnap = await adminDb.collection("employees").doc(cursorId).get();
        const cursorData = toRecordData(cursorSnap);
        if (cursorSnap?.exists && cursorData && extractCanonicalBusinessId(cursorData) === canonicalBusinessId) {
          lastScannedDocSnap = cursorSnap;
        }
      }

      const runPaginatedCollectionScan = async (
        buildBaseQuery: () => any
      ): Promise<boolean> => {
        let foundAnyInSource = false;
        let currentCursor = lastScannedDocSnap;
        let pagesRun = 0;

        while (pagesRun < MAX_PAGES) {
          let q = buildBaseQuery();
          if (currentCursor && typeof q.startAfter === "function") {
            q = q.startAfter(currentCursor);
          }
          q = q.limit(PAGE_SIZE);

          const snap = await q.get();
          const docs = snap?.docs || [];
          pagesRun += 1;
          totalScanned += docs.length;

          if (docs.length === 0) {
            hasMore = false;
            nextCursor = null;
            break;
          }

          foundAnyInSource = true;
          for (const docSnap of docs) {
            const data = toRecordData(docSnap);
            if (data && data.id && !deduped.has(data.id)) {
              deduped.set(data.id, data);
              evaluateCandidate(data);
            }
          }

          const lastDoc = docs[docs.length - 1];
          currentCursor = lastDoc;
          nextCursor = lastDoc?.id || null;

          // If fewer than PAGE_SIZE docs were returned, we reached the end of this tenant's employees
          if (docs.length < PAGE_SIZE) {
            hasMore = false;
            nextCursor = null;
            break;
          }

          // Stop early if we already gathered enough matches (plus buffer) or if cursor pagination isn't supported by runtime
          if (scored.length >= maxResults) {
            hasMore = true;
            break;
          }

          if (typeof buildBaseQuery().startAfter !== "function") {
            hasMore = true;
            truncated = true;
            break;
          }

          if (pagesRun >= MAX_PAGES) {
            hasMore = true;
            truncated = true;
            break;
          }
        }

        return foundAnyInSource;
      };

      // Only run scan if direct lookups haven't already returned an exact unique match OR if we want broader substring results
      const hasExactDirectHit =
        Boolean(queryNorm) &&
        scored.length > 0 &&
        scored.some((s) => s.score >= 100) &&
        (rawQuery.includes("@") || deduped.has(rawQuery));

      if (!hasExactDirectHit) {
        const primaryFound = await runPaginatedCollectionScan(() =>
          adminDb.collection("employees").where("business_id", "==", canonicalBusinessId)
        );

        // Fallback to legacy camelCase businessId or subcollection ONLY if primary tenant query had zero docs
        if (!primaryFound && deduped.size === 0) {
          try {
            const camelFound = await runPaginatedCollectionScan(() =>
              adminDb.collection("employees").where("businessId", "==", canonicalBusinessId)
            );
            if (!camelFound && deduped.size === 0) {
              await runPaginatedCollectionScan(() =>
                adminDb.collection("businesses").doc(canonicalBusinessId).collection("employees")
              );
            }
          } catch (err) {
            if (isInfrastructureBackendError(err)) throw err;
          }
        }
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.item.name.localeCompare(b.item.name, "fr");
      });

      const { timezone } = await this.loadTenantAttendanceRulesAndTimezone(
        adminDb,
        canonicalBusinessId
      );

      return {
        employees: scored.slice(0, maxResults).map((s) => s.item),
        totalMatched: scored.length,
        timezone,
        hasMore: hasMore || scored.length > maxResults,
        nextCursor,
        truncated: truncated && totalScanned >= PAGE_SIZE * MAX_PAGES
      };
    } catch (err) {
      throw mapFirestoreRuntimeError(err, "Recherche d'employés impossible");
    }
  },

  async getAttendanceRecordForDateWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: { employeeId: string; date: string; businessId?: string }
  ): Promise<{
    exists: boolean;
    record: Record<string, any> | null;
    duplicateConflict: boolean;
    conflictingRecordIds: string[];
    conflictMessage: string | null;
    hasOpenSession: boolean;
    rules: TenantAttendanceRulesConfig;
    timezone: string;
    payrollLocked: boolean;
    payrollLockReason: string | null;
    employee: {
      id: string;
      name: string;
      email: string | null;
      branchId: string | null;
      departmentId: string | null;
      status: string;
      isActive: boolean;
    };
  }> {
    try {
      const normalizedDate = toDateOnly(input.date);
      if (!normalizedDate || !isValidDateOnly(normalizedDate)) {
        throw new FinopsException(
          "INVALID_ATTENDANCE_DATE",
          "Date de pointage valide requise (format YYYY-MM-DD)."
        );
      }

      const claimedBusinessId =
        typeof input.businessId === "string" && input.businessId.trim()
          ? input.businessId.trim()
          : null;

      const { target, decision } = await this.authorizeAndResolveContext(
        adminDb,
        reqUser,
        "override",
        {
          employeeId: input.employeeId,
          claimedBusinessId
        }
      );

      const canonicalBusinessId = decision.canonicalBusinessId!;
      const [foundBundle, rulesBundle] = await Promise.all([
        this.findAllAttendanceRecordsForDate(
          adminDb,
          canonicalBusinessId,
          target.id,
          normalizedDate
        ),
        this.loadTenantAttendanceRulesAndTimezone(adminDb, canonicalBusinessId)
      ]);

      const existingRecord = foundBundle.records[0] || null;
      const duplicateConflict = foundBundle.records.length > 1;
      const conflictingRecordIds = duplicateConflict
        ? foundBundle.records.map((r) => String(r.id))
        : [];
      const conflictMessage = duplicateConflict
        ? `Conflit détecté : ${foundBundle.records.length} pointages existent pour cet employé le ${normalizedDate} (${conflictingRecordIds.join(", ")}). Sélectionnez la ligne exacte dans le registre pour corriger ou supprimez le doublon.`
        : null;

      let payrollLocked = false;
      let payrollLockReason: string | null = null;
      try {
        await this.verifyPayrollPeriodUnlocked(adminDb, canonicalBusinessId, normalizedDate, {
          endpoint: "/api/attendance/record"
        });
      } catch (lockErr: any) {
        if (isQuotaExceededError(lockErr) || isPermissionDeniedError(lockErr)) {
          throw lockErr;
        }
        if (
          lockErr instanceof FinopsException &&
          (lockErr.code === "PAYROLL_PERIOD_LOCKED" ||
            lockErr.code === "PAYROLL_LOCK_TRUNCATED" ||
            lockErr.code === "PAYROLL_LOCK_CHECK_FAILED")
        ) {
          payrollLocked = true;
          payrollLockReason = lockErr.message;
        }
      }

      return {
        exists: Boolean(existingRecord),
        record: existingRecord,
        duplicateConflict,
        conflictingRecordIds,
        conflictMessage,
        hasOpenSession: Boolean(foundBundle.openSession),
        rules: rulesBundle.rules,
        timezone: rulesBundle.timezone,
        payrollLocked,
        payrollLockReason,
        employee: {
          id: target.id,
          name: target.name || target.id,
          email: target.email || null,
          branchId: target.branchId || null,
          departmentId: target.departmentId || null,
          status: String(target.status || "ACTIVE"),
          isActive: !isEntityInactive(target)
        }
      };
    } catch (err) {
      throw mapFirestoreRuntimeError(err, "Chargement du pointage existant impossible");
    }
  },

  async overrideAttendanceWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: ServerAttendanceOverrideInput
  ): Promise<any> {
    const justificationCheck = validateOverrideJustification(input.reason);
    if (!justificationCheck.valid) {
      throw new FinopsException(
        "REASON_REQUIRED",
        justificationCheck.errorMessage || "Override reason is required."
      );
    }
    const cleanReason = justificationCheck.trimmed;

    const claimedBusinessId =
      typeof input.businessId === "string" && input.businessId.trim()
        ? input.businessId.trim()
        : typeof input.business_id === "string" && input.business_id.trim()
          ? input.business_id.trim()
          : null;

    const claimedActorId =
      (typeof input.actorId === "string" && input.actorId.trim()) ||
      (typeof input.actor?.id === "string" && input.actor.id.trim()) ||
      null;

    const { actor, target, decision } = await this.authorizeAndResolveContext(
      adminDb,
      reqUser,
      "override",
      {
        employeeId: input.employeeId,
        claimedBusinessId,
        claimedActorId,
        claimedActorRole: input.actor?.role || null
      }
    );

    const canonicalBusinessId = decision.canonicalBusinessId!;
    const normalizedDate = toDateOnly(input.date);
    if (!normalizedDate || !isValidDateOnly(normalizedDate)) {
      throw new FinopsException(
        "INVALID_ATTENDANCE_DATE",
        "Valid YYYY-MM-DD attendance date is required."
      );
    }

    let rulesBundle: { rules: TenantAttendanceRulesConfig; timezone: string };
    let foundBundle: { records: Record<string, any>[]; openSession: Record<string, any> | null };
    try {
      [rulesBundle, foundBundle] = await Promise.all([
        this.loadTenantAttendanceRulesAndTimezone(adminDb, canonicalBusinessId),
        this.findAllAttendanceRecordsForDate(
          adminDb,
          canonicalBusinessId,
          target.id,
          normalizedDate
        )
      ]);
    } catch (err) {
      throw mapFirestoreRuntimeError(err, "Préparation de la dérogation de pointage impossible");
    }

    const explicitRecordId =
      typeof input.recordId === "string" && input.recordId.trim() ? input.recordId.trim() : null;

    // Duplicate detection: block ambiguous multi-record dates unless the exact recordId was explicitly targeted
    if (!explicitRecordId && foundBundle.records.length > 1) {
      const conflictIds = foundBundle.records.map((r) => String(r.id)).join(", ");
      throw new FinopsException(
        "DUPLICATE_ATTENDANCE_CONFLICT",
        `Conflit d'unicité : ${foundBundle.records.length} pointages existent déjà pour ${target.id} le ${normalizedDate} (${conflictIds}). Ciblez l'enregistrement exact ou nettoyez le doublon.`
      );
    }

    const discoveredExisting = foundBundle.records[0] || null;
    const recordId =
      explicitRecordId ||
      (discoveredExisting?.id ? String(discoveredExisting.id) : null) ||
      `att_${target.id}_${normalizedDate}`;
    const nowIso = new Date().toISOString();
    const eventId = `ev_${crypto.randomBytes(6).toString("hex")}`;
    const forensicId = `f_att_ov_${crypto.randomUUID()}`;
    const effectiveTimezone = resolveBusinessTimezone(input.timezone || rulesBundle.timezone);

    const idemHash = sanitizeIdempotencyKey(input.idempotencyKey);
    const idemDocId = idemHash ? `ov_${canonicalBusinessId}_${idemHash}` : null;

    let finalRecord: Record<string, any> | null = null;
    let operationType: "MANUAL_ATTENDANCE_CREATE" | "MANUAL_ATTENDANCE_OVERRIDE" =
      "MANUAL_ATTENDANCE_OVERRIDE";
    let wasCreated = false;
    let auditLogId = "";
    let idempotentResult: any = null;

    try {
      await adminDb.runTransaction(async (transaction: any) => {
        // PHASE A — ALL TRANSACTION READS FIRST (strict Firestore compliance)
        const idemRef = idemDocId
          ? adminDb.collection("attendance_idempotency").doc(idemDocId)
          : null;
        if (idemRef) {
          const idemSnap = await transaction.get(idemRef);
          const idemData = toRecordData(idemSnap);
          if (idemData?.response) {
            if (idemData.employeeId && idemData.employeeId !== target.id) {
              throw new FinopsException(
                "IDEMPOTENCY_KEY_CONFLICT",
                "Clé d'idempotence déjà utilisée pour un autre employé."
              );
            }
            idempotentResult = idemData.response;
            return;
          }
        }

        const logRef = adminDb.collection("attendance_logs").doc(recordId);
        const recRef = adminDb.collection("attendance_records").doc(recordId);
        const sessRef = adminDb.collection("attendance_sessions").doc(recordId);
        const statusRef = adminDb.collection("attendance_status").doc(target.id);

        const [logSnap, recSnap, sessSnap, statusSnap] = await Promise.all([
          transaction.get(logRef),
          transaction.get(recRef),
          transaction.get(sessRef),
          transaction.get(statusRef)
        ]);
        const existingRec = toRecordData(recSnap);
        const existingLogDoc = toRecordData(logSnap);
        const existingSess = toRecordData(sessSnap);
        const existingStatusDoc = toRecordData(statusSnap);
        const existingRecord = existingRec || existingLogDoc || null;
        const isNewRecord = !existingRecord;
        wasCreated = isNewRecord;
        operationType = isNewRecord ? "MANUAL_ATTENDANCE_CREATE" : "MANUAL_ATTENDANCE_OVERRIDE";

        if (
          existingRecord?.business_id &&
          existingRecord.business_id !== canonicalBusinessId
        ) {
          throw new FinopsException(
            "CROSS_TENANT_ATTENDANCE_DENIED",
            "Record belongs to another business."
          );
        }

        // Optimistic concurrency guard: detect concurrent admin edits or simultaneous creation
        if (input.expectedUpdatedAt !== undefined) {
          if (input.expectedUpdatedAt === null && existingRecord) {
            throw new FinopsException(
              "CONCURRENT_MODIFICATION_CONFLICT",
              "Un pointage a été créé entre-temps pour cet employé à cette date par un autre utilisateur. Rechargez les données avant de valider."
            );
          }
          if (
            typeof input.expectedUpdatedAt === "string" &&
            input.expectedUpdatedAt.trim() !== ""
          ) {
            if (!existingRecord) {
              throw new FinopsException(
                "CONCURRENT_MODIFICATION_CONFLICT",
                "Ce pointage a été supprimé entre-temps par un autre utilisateur. Rechargez avant de réessayer."
              );
            }
            const currentUpdatedAt =
              typeof existingRecord.updatedAt === "string" ? existingRecord.updatedAt : null;
            if (
              input.expectedUpdatedAt !== "__EXISTS__" &&
              currentUpdatedAt &&
              currentUpdatedAt !== input.expectedUpdatedAt
            ) {
              throw new FinopsException(
                "CONCURRENT_MODIFICATION_CONFLICT",
                "Ce pointage a été modifié entre-temps par un autre administrateur. Rechargez pour vérifier les valeurs actuelles."
              );
            }
          }
        }

        // Single batched transactional payroll lock check covering both target date and previous record date
        const datesToVerify = [normalizedDate];
        if (existingRecord?.date && toDateOnly(existingRecord.date) !== normalizedDate) {
          datesToVerify.push(String(existingRecord.date));
        }
        await this.verifyPayrollPeriodsUnlockedInTransaction(
          transaction,
          adminDb,
          canonicalBusinessId,
          datesToVerify,
          "/api/attendance/override"
        );

        // Determine effective inputs: explicit null/"" clears, undefined falls back to existing record
        const effectiveStatusInput =
          input.status !== undefined && input.status !== null && String(input.status).trim() !== ""
            ? String(input.status).trim().toUpperCase()
            : existingRecord?.status || undefined;

        const isAbsenceTarget =
          effectiveStatusInput === "ABSENT" || effectiveStatusInput === "EXCUSED";

        const rawCheckIn =
          input.checkIn !== undefined
            ? input.checkIn
            : isAbsenceTarget
              ? null
              : (existingRecord?.checkIn ?? existingSess?.checkIn?.deviceTime ?? null);
        const rawCheckOut =
          input.checkOut !== undefined
            ? input.checkOut
            : isAbsenceTarget
              ? null
              : (existingRecord?.checkOut ?? existingSess?.checkOut?.deviceTime ?? null);

        const plannedHoursInput =
          typeof input.plannedHours === "number" && input.plannedHours > 0
            ? input.plannedHours
            : typeof existingRecord?.plannedHours === "number" && existingRecord.plannedHours > 0
              ? existingRecord.plannedHours
              : rulesBundle.rules.standardHoursPerDay || 8;

        const calc = computeManualOverrideMetrics({
          date: normalizedDate,
          checkIn: rawCheckIn,
          checkOut: rawCheckOut,
          status: effectiveStatusInput,
          plannedHours: plannedHoursInput,
          allowOvernight: input.allowOvernight !== false,
          rules: rulesBundle.rules
        });

        if (!calc.valid) {
          throw new FinopsException(
            calc.errorCode || "INVALID_TIME_RANGE",
            calc.errorMessage || "Paramètres de pointage invalides."
          );
        }

        finalRecord = {
          id: recordId,
          employeeId: target.id,
          employeeName: target.name || existingRecord?.employeeName || target.id,
          business_id: canonicalBusinessId,
          businessId: canonicalBusinessId,
          branchId:
            decision.canonicalBranchId ||
            existingRecord?.branchId ||
            input.branchId ||
            "BRANCH_DEFAULT",
          departmentId:
            target.departmentId ||
            existingRecord?.departmentId ||
            input.departmentId ||
            "DEPT_DEFAULT",
          date: calc.normalizedDate,
          checkIn: calc.checkIn,
          checkOut: calc.checkOut,
          checkOutDate: calc.checkOutDate,
          isOvernightShift: calc.isOvernightShift,
          isIncomplete: calc.isIncomplete,
          grossHours: calc.grossHours,
          breakMinutes: calc.breakMinutesApplied,
          plannedHours: calc.plannedHours,
          realHours: calc.realHours,
          variance: calc.variance,
          status: calc.status,
          timezone: effectiveTimezone,
          overrideReason: cleanReason,
          overrideBy: decision.canonicalRole,
          overriddenBy: actor.uid,
          overriddenByRole: decision.canonicalRole,
          recordedBy: actor.uid,
          actorId: actor.uid,
          createdAt: existingRecord?.createdAt || nowIso,
          updatedAt: nowIso
        };

        // PHASE B — ALL TRANSACTION WRITES (5 to 8 docs, strictly < Firestore 500 write limit)
        transaction.set(logRef, finalRecord, { merge: true });
        transaction.set(recRef, finalRecord, { merge: true });

        if (sessSnap?.exists) {
          const totalMinutes = calc.netMinutes;
          const overtimeMinutes = Math.max(
            0,
            Math.round((calc.realHours - calc.plannedHours) * 60)
          );
          const sessionStatus = calc.isIncomplete ? "ACTIVE" : "COMPLETED";
          const sessionUpdate: Record<string, any> = {
            business_id: canonicalBusinessId,
            businessId: canonicalBusinessId,
            totalMinutes,
            overtimeMinutes,
            status: sessionStatus,
            overriddenBy: actor.uid,
            overrideReason: cleanReason,
            recordedBy: actor.uid,
            actorId: actor.uid,
            updatedAt: nowIso
          };
          if (calc.checkIn) {
            sessionUpdate.checkIn = {
              ...(existingSess?.checkIn || {}),
              deviceDate: calc.normalizedDate,
              deviceTime: calc.checkIn,
              deviceTimezone: effectiveTimezone
            };
          }
          if (calc.checkOut) {
            sessionUpdate.checkOut = {
              ...(existingSess?.checkOut || {}),
              timestamp: nowIso,
              method: "MANUAL",
              deviceDate: calc.checkOutDate || calc.normalizedDate,
              deviceTime: calc.checkOut,
              deviceTimezone: effectiveTimezone
            };
          } else {
            sessionUpdate.checkOut = null;
          }
          transaction.set(sessRef, sessionUpdate, { merge: true });
        }

        // If employee currently has an open session pointing to this recordId and override closes it, clear active clock-in state atomically
        if (
          existingStatusDoc &&
          existingStatusDoc.activeSessionId === recordId &&
          !calc.isIncomplete
        ) {
          transaction.set(
            statusRef,
            {
              business_id: canonicalBusinessId,
              businessId: canonicalBusinessId,
              isClockedIn: false,
              activeSessionId: null,
              lastCheckOutAt: nowIso,
              updatedAt: nowIso
            },
            { merge: true }
          );
        }

        const beforeSummary = existingRecord
          ? {
              checkIn: existingRecord.checkIn ?? null,
              checkOut: existingRecord.checkOut ?? null,
              status: existingRecord.status ?? null,
              realHours:
                typeof existingRecord.realHours === "number" ? existingRecord.realHours : null,
              plannedHours:
                typeof existingRecord.plannedHours === "number"
                  ? existingRecord.plannedHours
                  : null
            }
          : null;

        const afterSummary = {
          checkIn: finalRecord.checkIn,
          checkOut: finalRecord.checkOut,
          checkOutDate: finalRecord.checkOutDate,
          status: finalRecord.status,
          realHours: finalRecord.realHours,
          grossHours: finalRecord.grossHours,
          breakMinutes: finalRecord.breakMinutes,
          plannedHours: finalRecord.plannedHours,
          isOvernightShift: finalRecord.isOvernightShift,
          isIncomplete: finalRecord.isIncomplete
        };

        // SHA-256 tamper-evident signature covering full before/after state + justification + identity
        const auditHash = crypto
          .createHash("sha256")
          .update(
            `${recordId}|${operationType}|${canonicalBusinessId}|${target.id}|${actor.uid}|${nowIso}|${cleanReason}|${JSON.stringify(beforeSummary)}|${JSON.stringify(afterSummary)}`
          )
          .digest("hex");

        transaction.set(adminDb.collection("attendance_events").doc(eventId), {
          eventId,
          action: "MANUAL_ADJUSTMENT",
          operationType,
          employeeId: target.id,
          business_id: canonicalBusinessId,
          businessId: canonicalBusinessId,
          branchId: finalRecord.branchId,
          performedBy: actor.uid,
          performedByRole: decision.canonicalRole,
          actorId: actor.uid,
          timestamp: nowIso,
          previousState: JSON.stringify(beforeSummary),
          newState: JSON.stringify(afterSummary),
          justification: cleanReason,
          deviceInfo: "FINOPS-SERVER-API",
          auditHash
        });

        // Immutable forensic audit log written inside the SAME Firestore transaction (fail-closed)
        transaction.set(adminDb.collection("forensic_logs").doc(forensicId), {
          id: forensicId,
          business_id: canonicalBusinessId,
          businessId: canonicalBusinessId,
          module: "ATTENDANCE",
          operationType,
          action: isNewRecord ? "ATTENDANCE_MANUAL_CREATE" : "ATTENDANCE_OVERRIDE",
          result: "SUCCESS",
          actorUid: actor.uid,
          actorId: actor.uid,
          userId: actor.uid,
          userName: actor.displayName || actor.email || actor.uid,
          actorRole: String(decision.canonicalRole),
          userRole: String(decision.canonicalRole),
          employeeId: target.id,
          employeeName: finalRecord.employeeName,
          attendanceRecordId: recordId,
          date: calc.normalizedDate,
          oldCheckIn: existingRecord?.checkIn ?? null,
          newCheckIn: finalRecord.checkIn,
          oldCheckOut: existingRecord?.checkOut ?? null,
          newCheckOut: finalRecord.checkOut,
          oldStatus: existingRecord?.status ?? null,
          newStatus: finalRecord.status,
          oldDurationHours:
            typeof existingRecord?.realHours === "number" ? existingRecord.realHours : null,
          newDurationHours: finalRecord.realHours,
          isOvernightShift: finalRecord.isOvernightShift,
          isIncomplete: finalRecord.isIncomplete,
          breakMinutesApplied: finalRecord.breakMinutes,
          timezone: effectiveTimezone,
          justification: cleanReason,
          beforeState: JSON.stringify(beforeSummary),
          afterState: JSON.stringify(afterSummary),
          ipAddress: "server-api",
          userAgent: "FINOPS-SERVER-API",
          timestamp: nowIso,
          createdAt: nowIso,
          signature: auditHash
        });

        auditLogId = this.recordAuditEventInTransaction(transaction, adminDb, {
          businessId: canonicalBusinessId,
          actorId: actor.uid,
          actorName: actor.displayName || actor.email || actor.uid,
          actorRole: String(decision.canonicalRole),
          action: isNewRecord ? "ATTENDANCE_MANUAL_CREATE" : "ATTENDANCE_OVERRIDE",
          targetEmployeeId: target.id,
          result: "SUCCESS",
          details: `${operationType} for ${target.id} on ${calc.normalizedDate}: ${cleanReason}`,
          metadata: {
            recordId,
            eventId,
            forensicId,
            operationType,
            date: calc.normalizedDate,
            oldCheckIn: existingRecord?.checkIn ?? null,
            newCheckIn: finalRecord.checkIn,
            oldCheckOut: existingRecord?.checkOut ?? null,
            newCheckOut: finalRecord.checkOut,
            oldStatus: existingRecord?.status ?? null,
            newStatus: finalRecord.status,
            oldDurationHours:
              typeof existingRecord?.realHours === "number" ? existingRecord.realHours : null,
            newDurationHours: finalRecord.realHours,
            justification: cleanReason
          }
        });

        if (idemRef) {
          transaction.set(idemRef, {
            idempotencyKey: idemDocId,
            action: operationType,
            business_id: canonicalBusinessId,
            employeeId: target.id,
            attendanceRecordId: recordId,
            actorId: actor.uid,
            createdAt: nowIso,
            response: {
              record: finalRecord,
              auditEventId: eventId,
              auditLogId,
              forensicLogId: forensicId,
              operationType,
              created: isNewRecord
            }
          });
        }
      });
    } catch (err) {
      throw mapFirestoreRuntimeError(err, "Enregistrement de la dérogation de pointage impossible");
    }

    if (idempotentResult) {
      return { ...idempotentResult, idempotentReplay: true };
    }

    return {
      record: finalRecord,
      auditEventId: eventId,
      auditLogId,
      forensicLogId: forensicId,
      operationType,
      created: wasCreated
    };
  },

  async bulkImportAttendanceWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: ServerAttendanceBulkImportInput
  ): Promise<{ importedCount: number; recordIds: string[] }> {
    const records = Array.isArray(input.records) ? input.records : [];
    if (records.length === 0) {
      throw new FinopsException("INVALID_BULK_IMPORT", "At least one attendance record is required.");
    }

    const claimedBusinessId =
      typeof input.businessId === "string" && input.businessId.trim()
        ? input.businessId.trim()
        : typeof input.business_id === "string" && input.business_id.trim()
          ? input.business_id.trim()
          : null;

    const claimedActorId =
      (typeof input.actorId === "string" && input.actorId.trim()) ||
      (typeof input.actor?.id === "string" && input.actor.id.trim()) ||
      null;

    const actor = await this.resolveTrustedActor(adminDb, reqUser);
    const prepared: Array<{
      recordId: string;
      normalizedDate: string;
      docData: Record<string, any>;
      target: TrustedAttendanceTarget;
      canonicalBusinessId: string;
    }> = [];
    const uniqueDates = new Set<string>();
    let firstBusinessId = actor.business_id || claimedBusinessId || "";

    for (const raw of records) {
      const target = await this.resolveTrustedTargetEmployee(adminDb, raw.employeeId, actor);
      const decision = authorizeAttendanceAction({
        action: "bulk_import",
        actor,
        targetEmployee: target,
        claimedBusinessId,
        claimedActorId,
        claimedActorRole: input.actor?.role || null
      });
      if (!decision.allowed) {
        await this.recordAuditEvent(adminDb, {
          businessId: decision.canonicalBusinessId || actor.business_id || "global",
          actorId: actor.uid,
          actorName: actor.displayName || actor.email || actor.uid,
          actorRole: String(decision.canonicalRole || actor.role || "UNKNOWN"),
          action: "ATTENDANCE_BULK_IMPORT_DENIED",
          targetEmployeeId: target.id,
          result: "REFUSED",
          errorCode: decision.code,
          details: decision.reason
        });
        throw new FinopsException(decision.code, decision.reason);
      }

      const normalizedDate = toDateOnly(raw.date);
      if (!normalizedDate) {
        throw new FinopsException("INVALID_ATTENDANCE_DATE", `Invalid attendance date for ${target.id}.`);
      }

      const canonicalBusinessId = decision.canonicalBusinessId!;
      firstBusinessId = canonicalBusinessId;
      uniqueDates.add(normalizedDate);

      const recordId =
        (typeof raw.id === "string" && raw.id.trim()) ||
        `att_bulk_${target.id}_${normalizedDate.replace(/-/g, "")}`;
      const plannedHours = typeof raw.plannedHours === "number" ? raw.plannedHours : 8;
      const realHours = typeof raw.realHours === "number" ? raw.realHours : 0;
      const variance =
        typeof raw.variance === "number"
          ? raw.variance
          : Number((realHours - plannedHours).toFixed(2));
      const nowIso = new Date().toISOString();

      prepared.push({
        recordId,
        normalizedDate,
        target,
        canonicalBusinessId,
        docData: {
          id: recordId,
          employeeId: target.id,
          employeeName: target.name || target.id,
          business_id: canonicalBusinessId,
          businessId: canonicalBusinessId,
          branchId: decision.canonicalBranchId || raw.branchId || "BRANCH_DEFAULT",
          departmentId: target.departmentId || raw.departmentId || "DEPT_DEFAULT",
          date: normalizedDate,
          checkIn: raw.checkIn ?? null,
          checkOut: raw.checkOut ?? null,
          plannedHours,
          realHours,
          variance,
          status: raw.status || "NORMAL",
          overrideReason: raw.overrideReason || "Bulk imported via Enterprise Server API",
          overrideBy: decision.canonicalRole,
          recordedBy: actor.uid,
          recordedByRole: decision.canonicalRole,
          actorId: actor.uid,
          updatedBy: actor.uid,
          updatedAt: nowIso
        }
      });
    }

    // Chunk in groups of 100 records (<= 202 writes + audit per transaction)
    const CHUNK_SIZE = 100;
    for (let i = 0; i < prepared.length; i += CHUNK_SIZE) {
      const chunk = prepared.slice(i, i + CHUNK_SIZE);
      const datesByBusiness = new Map<string, string[]>();
      for (const item of chunk) {
        const list = datesByBusiness.get(item.canonicalBusinessId) || [];
        list.push(item.normalizedDate);
        datesByBusiness.set(item.canonicalBusinessId, list);
      }
      await adminDb.runTransaction(async (transaction: any) => {
        // Authoritative transactional payroll lock verification per tenant in this chunk
        for (const [bizId, bizDates] of datesByBusiness.entries()) {
          await this.verifyPayrollPeriodsUnlockedInTransaction(
            transaction,
            adminDb,
            bizId,
            bizDates,
            "/api/attendance/bulk-import"
          );
        }
        for (const item of chunk) {
          transaction.set(adminDb.collection("attendance_logs").doc(item.recordId), item.docData, { merge: true });
          transaction.set(adminDb.collection("attendance_records").doc(item.recordId), item.docData, { merge: true });
        }
        this.recordAuditEventInTransaction(transaction, adminDb, {
          businessId: firstBusinessId,
          actorId: actor.uid,
          actorName: actor.displayName || actor.email || actor.uid,
          actorRole: String(actor.role || "UNKNOWN"),
          action: "ATTENDANCE_BULK_IMPORT",
          result: "SUCCESS",
          details: `Bulk imported ${chunk.length} attendance record(s).`,
          metadata: { recordIds: chunk.map((c) => c.recordId), dates: Array.from(uniqueDates) }
        });
      });
    }

    return {
      importedCount: prepared.length,
      recordIds: prepared.map((p) => p.recordId)
    };
  },

  async deleteAttendanceWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: ServerAttendanceDeleteInput
  ): Promise<{ deletedCount: number; recordIds: string[] }> {
    const recordIds = Array.isArray(input.recordIds)
      ? input.recordIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim())
      : [];
    if (recordIds.length === 0) {
      throw new FinopsException("INVALID_RECORD_IDS", "At least one attendance recordId is required.");
    }

    const claimedBusinessId =
      typeof input.businessId === "string" && input.businessId.trim()
        ? input.businessId.trim()
        : typeof input.business_id === "string" && input.business_id.trim()
          ? input.business_id.trim()
          : null;

    const actor = await this.resolveTrustedActor(adminDb, reqUser);
    const canonicalRole = normalizeCanonicalAttendanceRole(actor.role);
    if (!canonicalRole || (!actor.isSuperAdmin && !["OWNER", "ADMIN", "OWNER_ADMIN", "SUPER_ADMIN"].includes(canonicalRole))) {
      await this.recordAuditEvent(adminDb, {
        businessId: actor.business_id || "global",
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(canonicalRole || actor.role || "UNKNOWN"),
        action: "ATTENDANCE_DELETE_DENIED",
        result: "REFUSED",
        errorCode: "DELETE_FORBIDDEN_FOR_ROLE",
        details: `Role ${actor.role} cannot delete attendance records.`
      });
      throw new FinopsException("DELETE_FORBIDDEN_FOR_ROLE", `Role ${actor.role} cannot delete attendance records.`);
    }

    if (claimedBusinessId && actor.business_id && !actor.isSuperAdmin && claimedBusinessId !== actor.business_id) {
      throw new FinopsException("FORBIDDEN_TENANT_CLAIM", "Claimed businessId conflicts with actor business_id.");
    }

    const nowIso = new Date().toISOString();

    await adminDb.runTransaction(async (transaction: any) => {
      const loadedRecords: Array<{
        id: string;
        data: Record<string, any>;
        hasLog: boolean;
        hasRec: boolean;
        hasSess: boolean;
        statusDoc: Record<string, any> | null;
      }> = [];

      const datesToCheck = new Set<string>();
      const businessIdsChecked = new Set<string>();

      for (const id of recordIds) {
        const logRef = adminDb.collection("attendance_logs").doc(id);
        const recRef = adminDb.collection("attendance_records").doc(id);
        const sessRef = adminDb.collection("attendance_sessions").doc(id);

        const [logSnap, recSnap, sessSnap] = await Promise.all([
          transaction.get(logRef),
          transaction.get(recRef),
          transaction.get(sessRef)
        ]);
        const logData = toRecordData(logSnap);
        const recData = toRecordData(recSnap);
        const sessData = toRecordData(sessSnap);
        const combined = logData || recData || sessData;
        if (!combined) {
          throw new FinopsException("SESSION_NOT_FOUND", `Attendance record '${id}' not found.`);
        }

        const targetBiz = extractCanonicalBusinessId(combined);
        if (!targetBiz || (!actor.isSuperAdmin && actor.business_id && targetBiz !== actor.business_id)) {
          throw new FinopsException("CROSS_TENANT_ATTENDANCE_DENIED", "Cannot delete attendance record belonging to another tenant.");
        }
        businessIdsChecked.add(targetBiz);

        const recDate = toDateOnly(combined.date || combined.checkIn?.deviceDate);
        if (!recDate) {
          throw new FinopsException("INVALID_ATTENDANCE_DATE", `Record '${id}' lacks a valid date for payroll lock verification.`);
        }
        datesToCheck.add(`${targetBiz}::${recDate}`);

        let statusDoc: Record<string, any> | null = null;
        if (combined.employeeId) {
          const stSnap = await transaction.get(adminDb.collection("attendance_status").doc(combined.employeeId));
          statusDoc = toRecordData(stSnap);
        }

        loadedRecords.push({
          id,
          data: combined,
          hasLog: Boolean(logData),
          hasRec: Boolean(recData),
          hasSess: Boolean(sessData),
          statusDoc
        });
      }

      // Group dates by tenant and verify payroll lock ONCE per business in the transaction
      const datesByBusiness = new Map<string, string[]>();
      for (const item of datesToCheck) {
        const [biz, dt] = item.split("::");
        const list = datesByBusiness.get(biz) || [];
        list.push(dt);
        datesByBusiness.set(biz, list);
      }
      for (const [biz, dates] of datesByBusiness.entries()) {
        await this.verifyPayrollPeriodsUnlockedInTransaction(
          transaction,
          adminDb,
          biz,
          dates,
          "/api/attendance/delete"
        );
      }

      for (const item of loadedRecords) {
        if (item.hasLog) {
          transaction.delete(adminDb.collection("attendance_logs").doc(item.id));
        }
        if (item.hasRec) {
          transaction.delete(adminDb.collection("attendance_records").doc(item.id));
        }
        if (item.hasSess) {
          transaction.delete(adminDb.collection("attendance_sessions").doc(item.id));
        }
        if (item.statusDoc?.activeSessionId === item.id && item.data.employeeId) {
          transaction.set(
            adminDb.collection("attendance_status").doc(item.data.employeeId),
            { activeSessionId: null, updatedAt: nowIso, recordedBy: actor.uid },
            { merge: true }
          );
        }
      }

      const auditBiz = Array.from(businessIdsChecked)[0] || actor.business_id || "global";
      const eventId = `ev_del_${crypto.randomBytes(5).toString("hex")}`;
      transaction.set(adminDb.collection("attendance_events").doc(eventId), {
        eventId,
        action: "RECORD_VOIDED",
        employeeId: loadedRecords[0]?.data.employeeId || null,
        business_id: auditBiz,
        businessId: auditBiz,
        performedBy: actor.uid,
        performedByRole: canonicalRole,
        actorId: actor.uid,
        timestamp: nowIso,
        previousState: JSON.stringify({ recordIds }),
        newState: JSON.stringify({ deleted: true, recordIds }),
        deviceInfo: "FINOPS-SERVER-API",
        auditHash: crypto.createHash("sha256").update(`DELETE|${auditBiz}|${recordIds.join(",")}|${nowIso}`).digest("hex")
      });

      this.recordAuditEventInTransaction(transaction, adminDb, {
        businessId: auditBiz,
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(canonicalRole),
        action: "ATTENDANCE_BATCH_DELETED",
        result: "SUCCESS",
        details: `Deleted ${loadedRecords.length} attendance record(s).`,
        metadata: { recordIds, reason: input.reason || null }
      });
    });

    return {
      deletedCount: recordIds.length,
      recordIds
    };
  },

  async createAdjustmentRequestWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: ServerAttendanceCreateAdjustmentInput
  ): Promise<{ request: Record<string, any> }> {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) {
      throw new FinopsException("SESSION_NOT_FOUND", "sessionId is required.");
    }
    if (typeof input.requestedHours !== "number" || isNaN(input.requestedHours) || input.requestedHours < 0 || input.requestedHours > 24) {
      throw new FinopsException("INVALID_ADJUSTMENT_HOURS", "requestedHours must be between 0 and 24.");
    }
    if (!input.reason || !input.reason.trim()) {
      throw new FinopsException("REASON_REQUIRED", "Adjustment reason is required.");
    }

    const claimedBusinessId =
      typeof input.businessId === "string" && input.businessId.trim()
        ? input.businessId.trim()
        : typeof input.business_id === "string" && input.business_id.trim()
          ? input.business_id.trim()
          : null;

    const claimedActorId =
      (typeof input.actorId === "string" && input.actorId.trim()) ||
      (typeof input.actor?.id === "string" && input.actor.id.trim()) ||
      null;

    // Authorize requester: self or authorized operational supervisor/manager/owner
    const { actor, target, decision } = await this.authorizeAndResolveContext(
      adminDb,
      reqUser,
      "check_in",
      {
        employeeId: input.employeeId,
        claimedBusinessId,
        claimedActorId,
        claimedActorRole: input.actor?.role || null
      }
    );

    const canonicalBusinessId = decision.canonicalBusinessId!;
    const requestId = `adj_${crypto.randomBytes(6).toString("hex")}`;
    const nowIso = new Date().toISOString();
    let createdRequest: Record<string, any> = {};

    await adminDb.runTransaction(async (transaction: any) => {
      const sessRef = adminDb.collection("attendance_sessions").doc(sessionId);
      const logRef = adminDb.collection("attendance_logs").doc(sessionId);
      const [sessSnap, logSnap] = await Promise.all([
        transaction.get(sessRef),
        transaction.get(logRef)
      ]);
      const sessionData = toRecordData(sessSnap);
      const legacyData = toRecordData(logSnap);
      const baseDoc = sessionData || legacyData;

      if (!baseDoc) {
        throw new FinopsException("SESSION_NOT_FOUND", "Target attendance session or log not found.");
      }

      const sessBiz = extractCanonicalBusinessId(baseDoc);
      if (!sessBiz || sessBiz !== canonicalBusinessId) {
        throw new FinopsException("CROSS_TENANT_ATTENDANCE_DENIED", "Session belongs to another business.");
      }
      if (baseDoc.employeeId && baseDoc.employeeId !== target.id) {
        throw new FinopsException("IDENTITY_SPOOFING_DETECTED", "Session does not belong to target employee.");
      }

      const dateStr =
        toDateOnly(baseDoc.checkIn?.deviceDate || baseDoc.date || baseDoc.checkIn?.timestamp);
      if (!dateStr) {
        throw new FinopsException("INVALID_ATTENDANCE_DATE", "Target session lacks a valid date.");
      }

      await this.verifyPayrollPeriodUnlockedInTransaction(transaction, adminDb, canonicalBusinessId, dateStr);

      createdRequest = {
        requestId,
        id: requestId,
        sessionId,
        employeeId: target.id,
        business_id: canonicalBusinessId,
        businessId: canonicalBusinessId,
        branchId: decision.canonicalBranchId || baseDoc.branchId || "BRANCH_DEFAULT",
        date: dateStr,
        requestedHours: Number(input.requestedHours),
        status: "REQUESTED",
        reason: input.reason.trim(),
        requestedBy: actor.uid,
        requestedByRole: decision.canonicalRole,
        recordedBy: actor.uid,
        actorId: actor.uid,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      transaction.set(adminDb.collection("attendance_adjustment_requests").doc(requestId), createdRequest);
      this.recordAuditEventInTransaction(transaction, adminDb, {
        businessId: canonicalBusinessId,
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(decision.canonicalRole),
        action: "ATTENDANCE_ADJUSTMENT_REQUESTED",
        targetEmployeeId: target.id,
        result: "SUCCESS",
        details: `Adjustment requested (${requestId}) for session ${sessionId}: ${input.requestedHours}h`,
        metadata: { requestId, sessionId, date: dateStr }
      });
    });

    return { request: createdRequest };
  },

  async approveAdjustmentRequestWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: ServerAttendanceApproveAdjustmentInput
  ): Promise<{ request: Record<string, any> }> {
    const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
    if (!requestId) {
      throw new FinopsException("ADJUSTMENT_NOT_FOUND", "requestId is required.");
    }

    const decisionKind = input.decision === "REJECTED" ? "REJECTED" : "APPROVED";

    const reqSnap = await adminDb.collection("attendance_adjustment_requests").doc(requestId).get();
    const preRequest = toRecordData(reqSnap);
    if (!preRequest) {
      throw new FinopsException("ADJUSTMENT_NOT_FOUND", "Demande d'ajustement introuvable.");
    }

    const targetEmployeeId = String(preRequest.employeeId || "").trim();
    const claimedBusinessId =
      typeof input.businessId === "string" && input.businessId.trim()
        ? input.businessId.trim()
        : typeof input.business_id === "string" && input.business_id.trim()
          ? input.business_id.trim()
          : null;

    const claimedActorId =
      (typeof input.actorId === "string" && input.actorId.trim()) ||
      (typeof input.actor?.id === "string" && input.actor.id.trim()) ||
      null;

    // Role & branch scope authorization via canonical policy (OWNER/ADMIN/OWNER_ADMIN/MANAGER only; SUPERVISOR & TELLER denied)
    const { actor, target, decision } = await this.authorizeAndResolveContext(
      adminDb,
      reqUser,
      "approve_adjustment",
      {
        employeeId: targetEmployeeId,
        claimedBusinessId,
        claimedActorId,
        claimedActorRole: input.actor?.role || null
      }
    );

    const canonicalBusinessId = decision.canonicalBusinessId!;
    const reqBiz = extractCanonicalBusinessId(preRequest);
    if (!reqBiz || reqBiz !== canonicalBusinessId) {
      throw new FinopsException(
        "CROSS_TENANT_ATTENDANCE_DENIED",
        "Adjustment request belongs to another business."
      );
    }

    const nowIso = new Date().toISOString();
    let finalRequest: Record<string, any> = {};

    await adminDb.runTransaction(async (transaction: any) => {
      const adjRef = adminDb.collection("attendance_adjustment_requests").doc(requestId);
      const tReqSnap = await transaction.get(adjRef);
      const tRequest = toRecordData(tReqSnap);
      if (!tRequest) {
        throw new FinopsException("ADJUSTMENT_NOT_FOUND", "Demande d'ajustement introuvable.");
      }

      const tBiz = extractCanonicalBusinessId(tRequest);
      if (!tBiz || tBiz !== canonicalBusinessId) {
        throw new FinopsException("CROSS_TENANT_ATTENDANCE_DENIED", "Adjustment request belongs to another business.");
      }

      if (tRequest.status !== "REQUESTED") {
        throw new FinopsException(
          "ADJUSTMENT_ALREADY_PROCESSED",
          `Cette demande a déjà été traitée (statut: ${tRequest.status}).`
        );
      }

      // GAP-ATT-08: Strict Maker-Checker separation (requester CANNOT approve own adjustment)
      if (String(tRequest.requestedBy || "").trim() === actor.uid) {
        throw new FinopsException(
          "MAKER_CHECKER_VIOLATION",
          "Violation Maker-Checker : l'initiateur de la demande ne peut pas l'approuver."
        );
      }

      const sessRef = adminDb.collection("attendance_sessions").doc(tRequest.sessionId);
      const legacyRef = adminDb.collection("attendance_logs").doc(tRequest.sessionId);
      const recRef = adminDb.collection("attendance_records").doc(tRequest.sessionId);

      const [tSessSnap, tLegacySnap, tRecSnap] = await Promise.all([
        transaction.get(sessRef),
        transaction.get(legacyRef),
        transaction.get(recRef)
      ]);
      const tSession = toRecordData(tSessSnap);
      const tLegacy = toRecordData(tLegacySnap);
      const tRec = toRecordData(tRecSnap);

      const dateStr = toDateOnly(
        tRequest.date ||
          tSession?.checkIn?.deviceDate ||
          tLegacy?.date ||
          tSession?.checkIn?.timestamp
      );
      if (!dateStr) {
        throw new FinopsException(
          "INVALID_ATTENDANCE_DATE",
          "Impossible de vérifier la période de paie : date manquante sur la demande."
        );
      }

      await this.verifyPayrollPeriodUnlockedInTransaction(
        transaction,
        adminDb,
        canonicalBusinessId,
        dateStr
      );

      if (decisionKind === "APPROVED") {
        if (!tSession && !tLegacy && !tRec) {
          throw new FinopsException("SESSION_NOT_FOUND", "Session de pointage cible introuvable pour ajustement.");
        }

        const requestedHours = Number(tRequest.requestedHours || 0);
        const plannedHours =
          typeof tLegacy?.plannedHours === "number"
            ? tLegacy.plannedHours
            : typeof tRec?.plannedHours === "number"
              ? tRec.plannedHours
              : 8;
        const totalMinutes = Math.round(requestedHours * 60);
        const variance = Number((requestedHours - plannedHours).toFixed(2));
        const overtimeMinutes = Math.max(0, Math.round(variance * 60));

        if (tSession) {
          transaction.set(
            sessRef,
            {
              business_id: canonicalBusinessId,
              businessId: canonicalBusinessId,
              totalMinutes,
              overtimeMinutes,
              status: "COMPLETED",
              approvedBy: actor.uid,
              recordedBy: actor.uid,
              actorId: actor.uid,
              updatedAt: nowIso
            },
            { merge: true }
          );
        }

        const syncedRecordUpdate = {
          business_id: canonicalBusinessId,
          businessId: canonicalBusinessId,
          realHours: requestedHours,
          variance,
          status: "NORMAL",
          overrideBy: decision.canonicalRole,
          overrideReason: tRequest.reason,
          approvedBy: actor.uid,
          recordedBy: actor.uid,
          actorId: actor.uid,
          updatedAt: nowIso
        };

        if (tLegacy) {
          transaction.set(legacyRef, syncedRecordUpdate, { merge: true });
        }
        // Always update/create attendance_records so SSOT never diverges from attendance_logs
        transaction.set(
          recRef,
          {
            id: tRequest.sessionId,
            employeeId: target.id,
            employeeName: tLegacy?.employeeName || tRec?.employeeName || target.name || target.id,
            branchId: decision.canonicalBranchId || tLegacy?.branchId || tSession?.branchId || "BRANCH_DEFAULT",
            date: dateStr,
            plannedHours,
            ...syncedRecordUpdate
          },
          { merge: true }
        );

        const eventId = `ev_adj_${crypto.randomBytes(5).toString("hex")}`;
        transaction.set(adminDb.collection("attendance_events").doc(eventId), {
          eventId,
          action: "MANUAL_ADJUSTMENT",
          employeeId: target.id,
          business_id: canonicalBusinessId,
          businessId: canonicalBusinessId,
          branchId: decision.canonicalBranchId || "BRANCH_DEFAULT",
          performedBy: actor.uid,
          performedByRole: decision.canonicalRole,
          actorId: actor.uid,
          timestamp: nowIso,
          previousState: JSON.stringify({ requestId, status: tRequest.status }),
          newState: JSON.stringify({ requestId, status: "APPROVED", requestedHours, variance }),
          deviceInfo: "FINOPS-SERVER-API",
          auditHash: crypto.createHash("sha256").update(`${requestId}|APPROVE|${actor.uid}|${nowIso}`).digest("hex")
        });
      }

      finalRequest = {
        ...tRequest,
        business_id: canonicalBusinessId,
        businessId: canonicalBusinessId,
        status: decisionKind,
        approvedBy: actor.uid,
        approvedByRole: decision.canonicalRole,
        ...(decisionKind === "REJECTED" && input.rejectionReason ? { rejectionReason: input.rejectionReason.trim() } : {}),
        updatedAt: nowIso
      };

      transaction.set(adjRef, finalRequest, { merge: true });

      this.recordAuditEventInTransaction(transaction, adminDb, {
        businessId: canonicalBusinessId,
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(decision.canonicalRole),
        action: `ATTENDANCE_ADJUSTMENT_${decisionKind}`,
        targetEmployeeId: target.id,
        result: "SUCCESS",
        details: `Adjustment request ${requestId} ${decisionKind} by ${actor.uid} (requestedBy=${tRequest.requestedBy}).`,
        metadata: { requestId, sessionId: tRequest.sessionId, date: dateStr }
      });
    });

    return { request: finalRequest };
  },

  /**
   * GATE 12 — Employee-scoped justification submission (Admin SDK, server-authoritative).
   * Enforces canonical employee identity, record ownership, tenant isolation, non-empty note,
   * idempotency key, duplicate PENDING guard, and mandatory audit_logs entry.
   */
  async submitJustificationWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: {
      attendanceId?: string;
      note?: string;
      idempotencyKey?: string;
      businessId?: string;
      business_id?: string;
    }
  ): Promise<{ justification: Record<string, any>; idempotentReplay?: boolean }> {
    const actor = await this.resolveTrustedActor(adminDb, reqUser);
    const canonicalRole = normalizeCanonicalAttendanceRole(actor.role);
    if (!canonicalRole || canonicalRole === "AUDITOR" || canonicalRole === "GUEST" || canonicalRole === "UNASSIGNED") {
      throw new FinopsException(
        "FORBIDDEN_ATTENDANCE_ROLE",
        `Role ${canonicalRole || "UNKNOWN"} is not permitted to submit attendance justifications.`
      );
    }

    const attendanceId = typeof input?.attendanceId === "string" ? input.attendanceId.trim() : "";
    if (!attendanceId) {
      throw new FinopsException(
        "INVALID_ATTENDANCE_ID",
        "L'identifiant de la journée de pointage (attendanceId) est obligatoire."
      );
    }

    const trimmedNote = typeof input?.note === "string" ? input.note.trim() : "";
    if (trimmedNote.length < 3) {
      throw new FinopsException(
        "REASON_REQUIRED",
        "Veuillez saisir un motif de justification d'au moins 3 caractères."
      );
    }
    if (trimmedNote.length > 1000) {
      throw new FinopsException(
        "INVALID_JUSTIFICATION_NOTE",
        "Le motif de justification ne peut pas dépasser 1000 caractères."
      );
    }

    const canonicalBusinessId = actor.business_id;
    if (!canonicalBusinessId) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "Contexte entreprise manquant.");
    }

    const claimedBusinessId =
      (typeof input?.businessId === "string" && input.businessId.trim()) ||
      (typeof input?.business_id === "string" && input.business_id.trim()) ||
      null;
    if (claimedBusinessId && !actor.isSuperAdmin && claimedBusinessId !== canonicalBusinessId) {
      throw new FinopsException(
        "CROSS_TENANT_ATTENDANCE_DENIED",
        "Tentative d'accès inter-entreprise refusée."
      );
    }

    // Resolve attendance document from attendance_records or attendance_logs
    const [recSnap, logSnap] = await Promise.all([
      adminDb.collection("attendance_records").doc(attendanceId).get(),
      adminDb.collection("attendance_logs").doc(attendanceId).get()
    ]);
    const attDoc = toRecordData(recSnap) || toRecordData(logSnap);
    if (!attDoc) {
      throw new FinopsException(
        "ATTENDANCE_NOT_FOUND",
        "Enregistrement de pointage introuvable."
      );
    }

    const attBiz = extractCanonicalBusinessId(attDoc);
    if (!attBiz || (!actor.isSuperAdmin && attBiz !== canonicalBusinessId)) {
      throw new FinopsException(
        "CROSS_TENANT_ATTENDANCE_DENIED",
        "Ce pointage appartient à une autre entreprise."
      );
    }

    const attEmpId = String(attDoc.employeeId || "").trim();
    const attEmpUid = String(attDoc.employeeUid || attDoc.firebase_uid || "").trim();
    const actorSelfIds = new Set(
      [actor.uid, actor.employeeId].filter((v): v is string => typeof v === "string" && v.trim() !== "")
    );
    const isOwnerOfRecord =
      (attEmpId && actorSelfIds.has(attEmpId)) ||
      (attEmpUid && attEmpUid === actor.uid);

    if (!isOwnerOfRecord) {
      throw new FinopsException(
        "SELF_ATTENDANCE_ONLY",
        "Vous ne pouvez soumettre un justificatif que pour vos propres journées de pointage."
      );
    }

    const effectiveEmployeeId = attEmpId || actor.employeeId || actor.uid;
    const effectiveBranchId =
      extractCanonicalBranchId(attDoc) || actor.branchId || "BRANCH_DEFAULT";
    const attDate = typeof attDoc.date === "string" ? attDoc.date.trim() : "";

    const idemHash = sanitizeIdempotencyKey(input?.idempotencyKey);
    const idemDocId = idemHash ? `just_${attBiz}_${idemHash}` : null;
    const nowIso = new Date().toISOString();
    const justificationId = `just_${crypto.randomBytes(6).toString("hex")}`;

    let createdJustification: Record<string, any> | null = null;
    let idempotentResult: any = null;

    await adminDb.runTransaction(async (transaction: any) => {
      const idemRef = idemDocId ? adminDb.collection("attendance_idempotency").doc(idemDocId) : null;
      const idemSnap = idemRef ? await transaction.get(idemRef) : null;
      if (idemSnap?.exists) {
        const stored = idemSnap.data();
        if (stored?.employeeId !== effectiveEmployeeId || stored?.action !== "SUBMIT_JUSTIFICATION") {
          throw new FinopsException(
            "IDEMPOTENCY_KEY_CONFLICT",
            "Clé d'idempotence déjà utilisée pour une autre opération."
          );
        }
        idempotentResult = stored.response;
        return;
      }

      // Guard against duplicate PENDING justifications for the same attendance record
      const existingPendingQuery = adminDb
        .collection("attendance_justifications")
        .where("business_id", "==", attBiz)
        .where("attendanceId", "==", attendanceId)
        .where("status", "==", "PENDING");
      const existingPendingSnap = await transaction.get(existingPendingQuery);
      if (!existingPendingSnap.empty) {
        throw new FinopsException(
          "DUPLICATE_PENDING_JUSTIFICATION",
          "Un justificatif est déjà en attente de validation pour cette journée."
        );
      }

      createdJustification = {
        id: justificationId,
        attendanceId,
        employeeId: effectiveEmployeeId,
        employeeUid: actor.uid,
        employeeName: attDoc.employeeName || actor.displayName || actor.email || effectiveEmployeeId,
        business_id: attBiz,
        businessId: attBiz,
        branchId: effectiveBranchId,
        date: attDate,
        note: trimmedNote,
        status: "PENDING",
        submittedBy: actor.uid,
        submittedByRole: canonicalRole,
        recordedBy: actor.uid,
        actorId: actor.uid,
        reviewedBy: null,
        reviewedByRole: null,
        reviewedAt: null,
        reviewNote: null,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      transaction.set(
        adminDb.collection("attendance_justifications").doc(justificationId),
        createdJustification
      );

      this.recordAuditEventInTransaction(transaction, adminDb, {
        businessId: attBiz,
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(canonicalRole),
        action: "ATTENDANCE_JUSTIFICATION_SUBMITTED",
        targetEmployeeId: effectiveEmployeeId,
        result: "SUCCESS",
        details: `Justification ${justificationId} submitted for attendance ${attendanceId} (${attDate}).`,
        metadata: { justificationId, attendanceId, date: attDate }
      });

      const responsePayload = { justification: createdJustification };
      if (idemRef) {
        transaction.set(idemRef, {
          idempotencyKey: idemDocId,
          action: "SUBMIT_JUSTIFICATION",
          business_id: attBiz,
          employeeId: effectiveEmployeeId,
          actorId: actor.uid,
          createdAt: nowIso,
          response: responsePayload
        });
      }
    });

    if (idempotentResult) {
      return { ...idempotentResult, idempotentReplay: true };
    }
    return { justification: createdJustification! };
  },

  /**
   * GATE 12 — Employee-scoped justification list sorted newest-first.
   */
  async getMyJustificationsWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser
  ): Promise<{ justifications: Record<string, any>[] }> {
    const actor = await this.resolveTrustedActor(adminDb, reqUser);
    const canonicalBusinessId = actor.business_id;
    if (!canonicalBusinessId) {
      return { justifications: [] };
    }

    const candidateEmpIds = Array.from(
      new Set([actor.employeeId, actor.uid].filter((v): v is string => typeof v === "string" && v.trim() !== ""))
    );

    const byId = new Map<string, Record<string, any>>();
    for (const empId of candidateEmpIds) {
      try {
        const snap = await adminDb
          .collection("attendance_justifications")
          .where("business_id", "==", canonicalBusinessId)
          .where("employeeId", "==", empId)
          .get();
        snap.docs.forEach((doc) => {
          const data = toRecordData(doc);
          if (data) byId.set(doc.id, data);
        });
      } catch {
        // Ignore query error for secondary alias
      }
    }

    const justifications = Array.from(byId.values()).sort((a, b) => {
      const ta = new Date(a.createdAt || a.updatedAt || 0).getTime();
      const tb = new Date(b.createdAt || b.updatedAt || 0).getTime();
      return tb - ta;
    });

    return { justifications };
  },

  /**
   * GATE 12 — Manager/Owner justification review with strict RBAC, branch scope, and Maker-Checker enforcement.
   */
  async reviewJustificationWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    input: {
      justificationId: string;
      decision: "APPROVED" | "REJECTED";
      reviewNote?: string;
    }
  ): Promise<{ justification: Record<string, any> }> {
    const actor = await this.resolveTrustedActor(adminDb, reqUser);
    const canonicalRole = normalizeCanonicalAttendanceRole(actor.role);
    const allowedReviewRoles = new Set(["SUPER_ADMIN", "OWNER", "ADMIN", "OWNER_ADMIN", "MANAGER"]);
    if (!canonicalRole || !allowedReviewRoles.has(canonicalRole)) {
      throw new FinopsException(
        "ADJUSTMENT_APPROVAL_FORBIDDEN",
        `Role ${canonicalRole || "UNKNOWN"} cannot review attendance justifications.`
      );
    }

    const justificationId = typeof input?.justificationId === "string" ? input.justificationId.trim() : "";
    if (!justificationId) {
      throw new FinopsException("INVALID_REQUEST_ID", "justificationId is required.");
    }

    const decision = String(input?.decision || "").trim().toUpperCase();
    if (decision !== "APPROVED" && decision !== "REJECTED") {
      throw new FinopsException("INVALID_STATUS", "decision must be APPROVED or REJECTED.");
    }

    const reviewNote = typeof input?.reviewNote === "string" ? input.reviewNote.trim() : "";
    if (decision === "REJECTED" && reviewNote.length < 3) {
      throw new FinopsException(
        "REASON_REQUIRED",
        "Un motif de refus (minimum 3 caractères) est obligatoire."
      );
    }

    const nowIso = new Date().toISOString();
    let updatedJustification: Record<string, any> | null = null;

    await adminDb.runTransaction(async (transaction: any) => {
      const justRef = adminDb.collection("attendance_justifications").doc(justificationId);
      const justSnap = await transaction.get(justRef);
      const existing = toRecordData(justSnap);
      if (!existing) {
        throw new FinopsException("ADJUSTMENT_NOT_FOUND", "Justificatif introuvable.");
      }

      const docBiz = extractCanonicalBusinessId(existing);
      if (!docBiz || (!actor.isSuperAdmin && docBiz !== actor.business_id)) {
        throw new FinopsException(
          "CROSS_TENANT_ATTENDANCE_DENIED",
          "Ce justificatif appartient à une autre entreprise."
        );
      }

      if (canonicalRole === "MANAGER") {
        const docBranch = extractCanonicalBranchId(existing);
        const actorBranches = new Set([
          ...(actor.branchId ? [actor.branchId] : []),
          ...(actor.authorizedBranchIds || [])
        ]);
        if (docBranch && docBranch !== "BRANCH_DEFAULT" && !actorBranches.has(docBranch)) {
          throw new FinopsException(
            "BRANCH_SCOPE_VIOLATION",
            "Manager cannot review a justification outside assigned branch."
          );
        }
      }

      // Strict Maker-Checker: submitter cannot approve/reject their own justification
      if (
        existing.submittedBy === actor.uid ||
        existing.employeeUid === actor.uid ||
        (actor.employeeId && existing.employeeId === actor.employeeId)
      ) {
        throw new FinopsException(
          "MAKER_CHECKER_VIOLATION",
          "Séparation des tâches (Maker-Checker) : vous ne pouvez pas valider votre propre justificatif."
        );
      }

      if (String(existing.status || "").toUpperCase() !== "PENDING") {
        throw new FinopsException(
          "ADJUSTMENT_ALREADY_PROCESSED",
          `Ce justificatif a déjà été traité (statut: ${existing.status}).`
        );
      }

      updatedJustification = {
        ...existing,
        status: decision,
        reviewedBy: actor.uid,
        reviewedByName: actor.displayName || actor.email || actor.uid,
        reviewedByRole: canonicalRole,
        reviewedAt: nowIso,
        reviewNote: reviewNote || null,
        updatedAt: nowIso
      };

      transaction.set(justRef, updatedJustification, { merge: true });

      this.recordAuditEventInTransaction(transaction, adminDb, {
        businessId: docBiz,
        actorId: actor.uid,
        actorName: actor.displayName || actor.email || actor.uid,
        actorRole: String(canonicalRole),
        action: `ATTENDANCE_JUSTIFICATION_${decision}`,
        targetEmployeeId: String(existing.employeeId || ""),
        result: "SUCCESS",
        details: `Justification ${justificationId} ${decision} by ${actor.uid}.`,
        metadata: { justificationId, attendanceId: existing.attendanceId, decision }
      });
    });

    return { justification: updatedJustification! };
  },

  /**
   * GATE 12 — Employee-scoped paginated attendance history endpoint (/api/attendance/my-history).
   * Guarantees strict self-isolation, merges attendance_records + attendance_logs cleanly,
   * returns justifications, tenant rules, timezone, and payroll cycles for full period transparency.
   */
  async getMyAttendanceHistoryWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    params: {
      startDate?: string;
      endDate?: string;
      status?: string;
      limit?: number;
      cursor?: number;
    } = {}
  ): Promise<{
    employeeLinked: boolean;
    employeeId: string | null;
    timezone: string;
    rules: TenantAttendanceRulesConfig;
    records: Record<string, any>[];
    total: number;
    hasMore: boolean;
    nextCursor: number | null;
    justifications: Record<string, any>[];
    payrollCycles: Record<string, any>[];
    shifts: Record<string, any>[];
  }> {
    const actor = await this.resolveTrustedActor(adminDb, reqUser);
    const canonicalBusinessId = actor.business_id;
    if (!canonicalBusinessId) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "Contexte entreprise introuvable.");
    }

    const { rules, timezone } = await this.loadTenantAttendanceRulesAndTimezone(
      adminDb,
      canonicalBusinessId
    );
    const todayStr = getTodayInBusinessTimezone(timezone);
    const canonicalEmpId = actor.employeeId || null;
    const candidateIds = Array.from(
      new Set([canonicalEmpId, actor.uid].filter((v): v is string => typeof v === "string" && v.trim() !== ""))
    );

    const mergedById = new Map<string, Record<string, any>>();
    const ingestSnapshot = (snap: any) => {
      if (!snap?.docs) return;
      for (const d of snap.docs) {
        const data = toRecordData(d);
        if (!data) continue;
        const existing = mergedById.get(d.id);
        if (!existing) {
          mergedById.set(d.id, data);
        } else {
          const prevTs = new Date(existing.updatedAt || 0).getTime();
          const nextTs = new Date(data.updatedAt || 0).getTime();
          if (nextTs >= prevTs) {
            mergedById.set(d.id, { ...existing, ...data });
          }
        }
      }
    };

    for (const empId of candidateIds) {
      const [recSnap, logSnap] = await Promise.all([
        adminDb
          .collection("attendance_records")
          .where("business_id", "==", canonicalBusinessId)
          .where("employeeId", "==", empId)
          .get()
          .catch(() => null),
        adminDb
          .collection("attendance_logs")
          .where("business_id", "==", canonicalBusinessId)
          .where("employeeId", "==", empId)
          .get()
          .catch(() => null)
      ]);
      ingestSnapshot(recSnap);
      ingestSnapshot(logSnap);
    }

    const startDate = params.startDate && isValidDateOnly(params.startDate) ? params.startDate : null;
    const endDate = params.endDate && isValidDateOnly(params.endDate) ? params.endDate : null;
    const statusFilter =
      typeof params.status === "string" && params.status.trim() && params.status.toUpperCase() !== "ALL"
        ? params.status.trim().toUpperCase()
        : null;

    let allRecords: Array<Record<string, any>> = Array.from(mergedById.values())
      .map((rec): Record<string, any> => {
        const evalResult = evaluateAttendanceRecordForDisplay(rec, todayStr, rules as AttendanceRulesExtended);
        return {
          ...rec,
          effectiveStatus: evalResult.effectiveStatus,
          plannedHours: evalResult.plannedHours,
          actualHours: evalResult.actualHours,
          paidHours: evalResult.paidHours,
          variance: evalResult.variance,
          lateMinutes: evalResult.lateMinutes,
          overtimeMinutes: evalResult.overtimeMinutes,
          earlyDepartureMinutes: evalResult.earlyDepartureMinutes,
          isInProgress: evalResult.isInProgress,
          isIncomplete: evalResult.isIncomplete
        };
      })
      .filter((rec) => {
        const d = String(rec.date || "").slice(0, 10);
        if (startDate && d < startDate) return false;
        if (endDate && d > endDate) return false;
        if (statusFilter && String(rec.effectiveStatus || rec.status || "").toUpperCase() !== statusFilter) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const dateCmp = String(b.date || "").localeCompare(String(a.date || ""));
        if (dateCmp !== 0) return dateCmp;
        return String(b.checkIn || "").localeCompare(String(a.checkIn || ""));
      });

    const total = allRecords.length;
    const safeLimit = Math.min(Math.max(Number(params.limit) || 50, 1), 200);
    const safeOffset = Math.max(Number(params.cursor) || 0, 0);
    const pageRecords = allRecords.slice(safeOffset, safeOffset + safeLimit);
    const hasMore = safeOffset + safeLimit < total;

    const [{ justifications }, cyclesSnap, shiftsSnap] = await Promise.all([
      this.getMyJustificationsWithAdmin(adminDb, reqUser),
      adminDb
        .collection("payroll_cycles")
        .where("business_id", "==", canonicalBusinessId)
        .get()
        .catch(() => null),
      canonicalEmpId
        ? adminDb
            .collection("shifts")
            .where("business_id", "==", canonicalBusinessId)
            .where("employeeId", "==", canonicalEmpId)
            .get()
            .catch(() => null)
        : Promise.resolve(null)
    ]);

    const payrollCycles = (cyclesSnap?.docs || [])
      .map((d: any) => toRecordData(d))
      .filter((c: any): c is Record<string, any> => Boolean(c) && !c.deleted)
      .map((c: any) => ({
        id: c.id,
        cycleName: c.cycleName || c.label || c.id,
        startDate: c.startDate || c.start_date || "",
        endDate: c.endDate || c.end_date || "",
        status: c.status || "DRAFT"
      }));

    const shifts = (shiftsSnap?.docs || [])
      .map((d: any) => toRecordData(d))
      .filter((s: any): s is Record<string, any> => Boolean(s));

    return {
      employeeLinked: Boolean(canonicalEmpId),
      employeeId: canonicalEmpId,
      timezone,
      rules,
      records: pageRecords,
      total,
      hasMore,
      nextCursor: hasMore ? safeOffset + safeLimit : null,
      justifications,
      payrollCycles,
      shifts
    };
  },

  /**
   * GATE ATTENDANCE-PLANNING-02A / 02C — Server-authoritative, strictly scoped
   * attendance & team-leaves read endpoint (GET /api/attendance/scoped).
   *
   * P2-2: Eliminates full-collection Admin SDK reads by pushing `business_id`,
   * optional `date` range, `orderBy("date", "desc")`, and (for scoped teams <= 40)
   * `employeeId` constraints using ONLY existing Production-READY composite indexes:
   *   - attendance_logs / attendance_records: (business_id ASC, employeeId ASC, date DESC)
   *   - attendance_logs / attendance_records: (business_id ASC, date DESC)
   *   - leaves: (business_id ASC, employeeId ASC)
   *
   * Cursor pagination uses deterministic `(date DESC, id DESC)` ordering with zero
   * duplicates between `attendance_records` and `attendance_logs` and zero lost rows.
   *
   * P3-1: Leaves are re-validated per document with `canActorReadScopedLeave`.
   */
  async getScopedAttendanceWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    params: {
      startDate?: string;
      endDate?: string;
      limit?: number;
      cursor?: string;
    } = {}
  ): Promise<{
    records: Record<string, any>[];
    leaves: Record<string, any>[];
    allowedTeamEmployeeIds: string[];
    timezone: string;
    total: number;
    hasMore: boolean;
    nextCursor: string | null;
    truncated: boolean;
    leavesTruncated: boolean;
    metrics: {
      attendanceRecordsRead: number;
      attendanceLogsRead: number;
      leavesRead: number;
      strategy: "PER_EMPLOYEE_INDEX" | "BOUNDED_DATE_CURSOR";
    };
    scope: {
      role: string;
      businessId: string;
      branchIds: string[];
      departmentIds: string[];
      teamIds: string[];
      employeeId: string | null;
      isFullTenant: boolean;
    };
  }> {
    const PER_EMPLOYEE_STRATEGY_MAX = 40;
    const MAX_LEAVES_PER_EMPLOYEE = 100;
    const MAX_LEAVES_TENANT_SCAN = 500;
    const MAX_BOUNDED_SCAN_PER_COLLECTION = 2000;
    const MAX_PER_EMP_SAME_DATE_CAP = 500;

    const actor = await this.resolveTrustedActor(adminDb, reqUser);
    const canonicalBusinessId = actor.business_id;
    if (!canonicalBusinessId) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "Contexte entreprise introuvable.");
    }

    let decodedCursor: { d: string; id: string } | null = null;
    if (typeof params.cursor === "string" && params.cursor.trim()) {
      decodedCursor = decodeScopedAttendanceCursor(params.cursor);
      if (!decodedCursor) {
        throw new FinopsException("INVALID_CURSOR", "Curseur de pagination invalide.");
      }
    }

    const [{ rules, timezone }, employeesSnap] = await Promise.all([
      this.loadTenantAttendanceRulesAndTimezone(adminDb, canonicalBusinessId),
      adminDb
        .collection("employees")
        .where("business_id", "==", canonicalBusinessId)
        .get()
    ]);

    const tenantEmployees = (employeesSnap?.docs || [])
      .map((d: any) => toRecordData(d))
      .filter((e: any): e is Record<string, any> => Boolean(e));

    const employeeById = new Map<string, Record<string, any>>();
    for (const emp of tenantEmployees) {
      if (emp.id) employeeById.set(String(emp.id), emp);
    }

    const scope = resolveActorScopedTeam(actor, tenantEmployees);
    if (!scope.allowed || !scope.canonicalRole) {
      throw new FinopsException(scope.code === "ALLOWED" ? "FORBIDDEN_ATTENDANCE_ROLE" : scope.code, scope.reason);
    }

    const safeLimit = Math.min(Math.max(Number(params.limit) || 50, 1), 200);
    const startDate = params.startDate && isValidDateOnly(params.startDate) ? params.startDate : null;
    const endDate = params.endDate && isValidDateOnly(params.endDate) ? params.endDate : null;
    const effectiveEndDate =
      decodedCursor && endDate
        ? decodedCursor.d < endDate
          ? decodedCursor.d
          : endDate
        : decodedCursor
          ? decodedCursor.d
          : endDate;
    const decodedCursorKey = decodedCursor ? { date: decodedCursor.d, id: decodedCursor.id } : null;
    const todayStr = getTodayInBusinessTimezone(timezone);

    let attendanceRecordsRead = 0;
    let attendanceLogsRead = 0;
    let leavesRead = 0;
    let truncated = false;
    let leavesTruncated = false;

    const mergedById = new Map<string, Record<string, any>>();
    const ingestDoc = (d: any) => {
      const data = toRecordData(d);
      if (!data) return;
      if (!canActorReadAttendanceRecord(actor, scope, data)) return;

      const existing = mergedById.get(d.id);
      if (!existing) {
        mergedById.set(d.id, data);
      } else {
        const prevTs = new Date(existing.updatedAt || 0).getTime();
        const nextTs = new Date(data.updatedAt || 0).getTime();
        const winner = nextTs >= prevTs ? { ...existing, ...data } : { ...data, ...existing };
        winner.checkIn = data.checkIn || existing.checkIn;
        winner.checkOut = data.checkOut || existing.checkOut;
        mergedById.set(d.id, winner);
      }
    };

    const allowedEmpIdList = Array.from(scope.allowedEmployeeIds);
    const usePerEmployeeStrategy =
      !scope.isFullTenant &&
      allowedEmpIdList.length > 0 &&
      allowedEmpIdList.length <= PER_EMPLOYEE_STRATEGY_MAX;

    const buildDateOrderedQuery = (colName: string, extraEmployeeId?: string) => {
      let q: any = adminDb
        .collection(colName)
        .where("business_id", "==", canonicalBusinessId);
      if (extraEmployeeId) {
        q = q.where("employeeId", "==", extraEmployeeId);
      }
      if (startDate) {
        q = q.where("date", ">=", startDate);
      }
      if (effectiveEndDate) {
        q = q.where("date", "<=", effectiveEndDate);
      }
      return q.orderBy("date", "desc");
    };

    if (usePerEmployeeStrategy) {
      // Exact existing index: (business_id ASC, employeeId ASC, date DESC)
      const perEmpFetchBase = Math.min(safeLimit + 2, 100);
      await Promise.all(
        allowedEmpIdList.map(async (empId) => {
          const fetchCollectionForEmp = async (
            colName: "attendance_records" | "attendance_logs"
          ) => {
            let curLimit = perEmpFetchBase;
            while (true) {
              const snap = await buildDateOrderedQuery(colName, empId).limit(curLimit).get();
              const docs = snap?.docs || [];
              if (colName === "attendance_records") attendanceRecordsRead += docs.length;
              else attendanceLogsRead += docs.length;

              for (const d of docs) ingestDoc(d);

              // If cursor is active and every returned doc is still on cursor.d (rare same-day burst),
              // expand ONLY this employee up to MAX_PER_EMP_SAME_DATE_CAP so we never skip rows.
              const allOnCursorDate =
                decodedCursor &&
                docs.length === curLimit &&
                docs.every((d: any) => String(d.data?.()?.date || "").slice(0, 10) === decodedCursor!.d);
              if (allOnCursorDate && curLimit < MAX_PER_EMP_SAME_DATE_CAP) {
                curLimit = Math.min(curLimit * 2, MAX_PER_EMP_SAME_DATE_CAP);
                continue;
              }
              if (allOnCursorDate && curLimit >= MAX_PER_EMP_SAME_DATE_CAP) {
                truncated = true;
              }
              break;
            }
          };
          await Promise.all([
            fetchCollectionForEmp("attendance_records"),
            fetchCollectionForEmp("attendance_logs"),
          ]);
        })
      );
    } else {
      // Exact existing index: (business_id ASC, date DESC) — bounded date-slice cursor loop
      const batchSize = Math.min(Math.max(safeLimit * 2, 50), 250);
      let cursorDateUpper = effectiveEndDate;
      let scannedRec = 0;
      let scannedLog = 0;

      while (true) {
        const buildBatchQuery = (colName: string) => {
          let q: any = adminDb
            .collection(colName)
            .where("business_id", "==", canonicalBusinessId);
          if (startDate) q = q.where("date", ">=", startDate);
          if (cursorDateUpper) q = q.where("date", "<=", cursorDateUpper);
          return q.orderBy("date", "desc").limit(batchSize);
        };

        const [recSnap, logSnap] = await Promise.all([
          buildBatchQuery("attendance_records").get(),
          buildBatchQuery("attendance_logs").get(),
        ]);

        const recDocs = recSnap?.docs || [];
        const logDocs = logSnap?.docs || [];
        attendanceRecordsRead += recDocs.length;
        attendanceLogsRead += logDocs.length;
        scannedRec += recDocs.length;
        scannedLog += logDocs.length;

        for (const d of recDocs) ingestDoc(d);
        for (const d of logDocs) ingestDoc(d);

        // Count authorized records strictly AFTER cursor
        const eligibleCount = Array.from(mergedById.values()).filter((rec) => {
          const d = String(rec.date || "").slice(0, 10);
          if (startDate && d < startDate) return false;
          if (endDate && d > endDate) return false;
          if (decodedCursorKey && compareAttendanceDesc(rec, decodedCursorKey) <= 0) return false;
          return true;
        }).length;

        if (eligibleCount > safeLimit) break;

        const exhaustedBoth = recDocs.length < batchSize && logDocs.length < batchSize;
        if (exhaustedBoth) break;

        if (
          scannedRec >= MAX_BOUNDED_SCAN_PER_COLLECTION ||
          scannedLog >= MAX_BOUNDED_SCAN_PER_COLLECTION
        ) {
          truncated = true;
          break;
        }

        // Advance cursorDateUpper strictly earlier than the oldest date seen in full batch(es)
        const candidateDates: string[] = [];
        for (const d of recDocs) {
          const dt = String(d.data?.()?.date || "").slice(0, 10);
          if (dt) candidateDates.push(dt);
        }
        for (const d of logDocs) {
          const dt = String(d.data?.()?.date || "").slice(0, 10);
          if (dt) candidateDates.push(dt);
        }
        candidateDates.sort();
        const oldestDate = candidateDates[0];
        if (!oldestDate) break;
        if (cursorDateUpper && oldestDate >= cursorDateUpper) {
          // Entire batch fell on a single day; cannot safely advance strictly past that day without skipping rows
          truncated = true;
          break;
        }
        // Step back 1 calendar day to avoid infinite loop on boundary date while merging whole days cleanly
        const parsed = new Date(`${oldestDate}T00:00:00.000Z`);
        parsed.setUTCDate(parsed.getUTCDate() - 1);
        cursorDateUpper = parsed.toISOString().slice(0, 10);
        if (startDate && cursorDateUpper < startDate) break;
      }
    }

    const allEligible: Array<Record<string, any>> = Array.from(mergedById.values())
      .filter((rec) => {
        const d = String(rec.date || "").slice(0, 10);
        if (startDate && d < startDate) return false;
        if (endDate && d > endDate) return false;
        if (decodedCursorKey && compareAttendanceDesc(rec, decodedCursorKey) <= 0) return false;
        return true;
      })
      .sort(compareAttendanceDesc)
      .map((rec): Record<string, any> => {
        const evalResult = evaluateAttendanceRecordForDisplay(
          rec,
          todayStr,
          rules as AttendanceRulesExtended
        );
        return {
          ...rec,
          effectiveStatus: evalResult.effectiveStatus,
          isInProgress: evalResult.isInProgress,
          isIncomplete: evalResult.isIncomplete,
        };
      });

    const hasMore = allEligible.length > safeLimit;
    const records = hasMore ? allEligible.slice(0, safeLimit) : allEligible;
    const lastRec = records.length > 0 ? records[records.length - 1] : null;
    const nextCursor =
      hasMore && lastRec && lastRec.date && lastRec.id
        ? encodeScopedAttendanceCursor({
            d: String(lastRec.date).slice(0, 10),
            id: String(lastRec.id),
          })
        : null;

    // P2-2 + P3-1: Scoped leaves read using existing (business_id ASC, employeeId ASC) index
    // for scoped teams, or bounded limit for full-tenant/large branches, validated per doc.
    const leavesById = new Map<string, Record<string, any>>();
    if (usePerEmployeeStrategy) {
      await Promise.all(
        allowedEmpIdList.map(async (empId) => {
          const snap = await adminDb
            .collection("leaves")
            .where("business_id", "==", canonicalBusinessId)
            .where("employeeId", "==", empId)
            .limit(MAX_LEAVES_PER_EMPLOYEE)
            .get();
          const docs = snap?.docs || [];
          leavesRead += docs.length;
          if (docs.length >= MAX_LEAVES_PER_EMPLOYEE) leavesTruncated = true;
          for (const d of docs) {
            const data = toRecordData(d);
            if (!data) continue;
            if (canActorReadScopedLeave(actor, scope, data, employeeById)) {
              leavesById.set(d.id, data);
            }
          }
        })
      );
    } else {
      const snap = await adminDb
        .collection("leaves")
        .where("business_id", "==", canonicalBusinessId)
        .limit(MAX_LEAVES_TENANT_SCAN)
        .get();
      const docs = snap?.docs || [];
      leavesRead += docs.length;
      if (docs.length >= MAX_LEAVES_TENANT_SCAN) leavesTruncated = true;
      for (const d of docs) {
        const data = toRecordData(d);
        if (!data) continue;
        if (canActorReadScopedLeave(actor, scope, data, employeeById)) {
          leavesById.set(d.id, data);
        }
      }
    }

    const leaves = Array.from(leavesById.values());

    return {
      records,
      leaves,
      allowedTeamEmployeeIds: allowedEmpIdList,
      timezone,
      total: records.length,
      hasMore,
      nextCursor,
      truncated,
      leavesTruncated,
      metrics: {
        attendanceRecordsRead,
        attendanceLogsRead,
        leavesRead,
        strategy: usePerEmployeeStrategy ? "PER_EMPLOYEE_INDEX" : "BOUNDED_DATE_CURSOR",
      },
      scope: {
        role: scope.canonicalRole,
        businessId: canonicalBusinessId,
        branchIds: scope.branchIds,
        departmentIds: scope.departmentIds,
        teamIds: scope.teamIds,
        employeeId: actor.employeeId || null,
        isFullTenant: scope.isFullTenant,
      },
    };
  }
};
