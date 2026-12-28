import type { Firestore } from "firebase-admin/firestore";
import { FinopsException } from "../../modules/runtime/FinopsException";
import type { AuthenticatedUser } from "../../modules/workflow/approval/serverAuthMiddleware";
import { ServerAttendanceService } from "../attendance/ServerAttendanceService";
import {
  CanonicalAttendanceRole,
  TrustedAttendanceActor,
  extractCanonicalBranchId,
  extractCanonicalBusinessId,
  extractCanonicalDepartmentId,
  isEntityInactive,
  normalizeCanonicalAttendanceRole,
} from "../attendance/AttendanceAuthorizationService";
import {
  getActorAuthorizedBranchSet,
  getActorAuthorizedDepartmentSet,
  getActorAuthorizedTeamSet,
  isSelfAttendanceRecord,
  isSelfEmployeeDoc,
} from "../attendance/scopedAttendancePolicy";

export const LEAVES_DEFAULT_PAGE_LIMIT = 50;
export const LEAVES_MAX_PAGE_LIMIT = 100;
export const LEAVES_PER_EMPLOYEE_STRATEGY_MAX = 40;
export const LEAVES_PER_EMPLOYEE_DOC_CAP = 100;
export const LEAVES_TENANT_SCAN_CAP_PER_COLLECTION = 500;
export const LEAVES_EMPLOYEES_SCAN_CAP = 500;

export const TENANT_WIDE_LEAVE_ROLES = new Set<CanonicalAttendanceRole>([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "DIRECTOR",
  "HR_MANAGER",
  "PAYROLL_MANAGER",
  "HR_PAYROLL" as CanonicalAttendanceRole,
  "ACCOUNTANT",
  "AUDITOR",
]);

const BRANCH_SCOPED_LEAVE_ROLES = new Set<CanonicalAttendanceRole>([
  "MANAGER",
  "HEAD_TELLER",
]);

const ORG_SCOPED_LEAVE_ROLES = new Set<CanonicalAttendanceRole>([
  "SUPERVISOR",
  "TEAM_LEADER",
]);

const SELF_ONLY_LEAVE_ROLES = new Set<CanonicalAttendanceRole>([
  "EMPLOYEE",
  "JUNIOR_TELLER",
  "SENIOR_TELLER",
  "TELLER",
]);

export interface ScopedLeavesCursor {
  t: string;
  id: string;
}

export function encodeScopedLeavesCursor(cursor: ScopedLeavesCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.t, id: cursor.id }), "utf8").toString("base64url");
}

export function decodeScopedLeavesCursor(raw: unknown): ScopedLeavesCursor | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(trimmed, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const keys = Object.keys(parsed);
    if (keys.length !== 2 || !keys.includes("t") || !keys.includes("id")) return null;
    if (typeof parsed.t !== "string" || parsed.t.length > 64) return null;
    if (typeof parsed.id !== "string" || !parsed.id.trim() || parsed.id.length > 256) return null;
    return { t: parsed.t, id: parsed.id.trim() };
  } catch {
    return null;
  }
}

export function getLeaveSortKey(record: Record<string, any> | null | undefined): string {
  if (!record) return "";
  const rawCreated = record.createdAt ?? record.created_at ?? record.startDate ?? "";
  if (typeof rawCreated === "string") return rawCreated.trim();
  if (rawCreated && typeof rawCreated.toDate === "function") {
    try {
      return rawCreated.toDate().toISOString();
    } catch {
      return "";
    }
  }
  return "";
}

export function compareLeavesDesc(
  a: { t: string; id: string },
  b: { t: string; id: string }
): number {
  const tCmp = b.t.localeCompare(a.t);
  if (tCmp !== 0) return tCmp;
  return b.id.localeCompare(a.id);
}

function normalizeOptionalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hasConflictingPair(a: unknown, b: unknown): boolean {
  const sa = normalizeOptionalString(a);
  const sb = normalizeOptionalString(b);
  return Boolean(sa && sb && sa !== sb);
}

export function extractCanonicalTeamId(record: Record<string, any> | null | undefined): string {
  if (!record) return "";
  return normalizeOptionalString(record.teamId) || normalizeOptionalString(record.team_id);
}

export function hasConsistentLeaveDocument(record: Record<string, any> | null | undefined): boolean {
  if (!record) return false;
  if (hasConflictingPair(record.business_id, record.businessId)) return false;
  if (hasConflictingPair(record.business_id, record.tenant_id)) return false;
  if (hasConflictingPair(record.business_id, record.tenantId)) return false;
  if (hasConflictingPair(record.businessId, record.tenant_id)) return false;
  if (hasConflictingPair(record.businessId, record.tenantId)) return false;
  if (hasConflictingPair(record.branch_id, record.branchId)) return false;
  if (hasConflictingPair(record.employee_id, record.employeeId)) return false;
  if (hasConflictingPair(record.department_id, record.departmentId)) return false;
  if (hasConflictingPair(record.team_id, record.teamId)) return false;
  return true;
}

export interface ScopedLeavesResolution {
  allowed: boolean;
  code:
    | "ALLOWED"
    | "MISSING_TENANT_CONTEXT"
    | "FORBIDDEN_LEAVES_ROLE";
  reason: string;
  canonicalRole: CanonicalAttendanceRole | "HR_PAYROLL" | null;
  targetBusinessId: string | null;
  isFullTenant: boolean;
  isSelfOnly: boolean;
  branchIds: string[];
  departmentIds: string[];
  teamIds: string[];
  allowedEmployeeIds: Set<string>;
}

/**
 * Pure server-side leaves scope resolver aligned with Gate 03C-R `firestore.rules`
 * and Gate 03D API contract.
 *
 * Key guarantees:
 * - MASTER_HEAD_TELLER uses `authorizedBranchIds` EXCLUSIVELY (no `branchId` fallback).
 *   When allowlist is empty, scope degrades safely to self-only.
 * - MANAGER / HEAD_TELLER without any branch scope degrade safely to self-only.
 * - SUPERVISOR / TEAM_LEADER require branch + (department OR team OR direct report),
 *   plus self. Without any org scope, scope degrades safely to self-only.
 * - EMPLOYEE / JUNIOR_TELLER / SENIOR_TELLER / TELLER are strictly self-only.
 * - Unknown / GUEST / UNASSIGNED roles fail closed (FORBIDDEN_LEAVES_ROLE).
 */
export function resolveActorLeavesScope(
  actor: TrustedAttendanceActor,
  tenantEmployees: Array<Record<string, any>>,
  targetBusinessIdOverride?: string | null
): ScopedLeavesResolution {
  const rawRole = String(actor.role || "").trim().toUpperCase();
  const isHrPayroll = rawRole === "HR_PAYROLL";
  const canonicalRole: CanonicalAttendanceRole | "HR_PAYROLL" | null = actor.isSuperAdmin
    ? "SUPER_ADMIN"
    : isHrPayroll
      ? "HR_PAYROLL"
      : normalizeCanonicalAttendanceRole(rawRole);

  const actorBiz = extractCanonicalBusinessId(actor);
  const targetBiz = actor.isSuperAdmin
    ? (normalizeOptionalString(targetBusinessIdOverride) || actorBiz || null)
    : actorBiz;

  if (!targetBiz) {
    return {
      allowed: false,
      code: "MISSING_TENANT_CONTEXT",
      reason: "Contexte entreprise introuvable.",
      canonicalRole: null,
      targetBusinessId: null,
      isFullTenant: false,
      isSelfOnly: false,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: new Set(),
    };
  }

  if (!canonicalRole || canonicalRole === "GUEST" || canonicalRole === "UNASSIGNED") {
    return {
      allowed: false,
      code: "FORBIDDEN_LEAVES_ROLE",
      reason: "Votre rôle ne dispose d'aucun accès autorisé aux congés.",
      canonicalRole: null,
      targetBusinessId: targetBiz,
      isFullTenant: false,
      isSelfOnly: false,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: new Set(),
    };
  }

  if (canonicalRole === "HR_PAYROLL" || TENANT_WIDE_LEAVE_ROLES.has(canonicalRole)) {
    return {
      allowed: true,
      code: "ALLOWED",
      reason: `${canonicalRole} autorisé sur le périmètre complet de l'entreprise.`,
      canonicalRole,
      targetBusinessId: targetBiz,
      isFullTenant: true,
      isSelfOnly: false,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: new Set(),
    };
  }

  const selfIds = new Set<string>();
  if (actor.employeeId && actor.employeeId.trim()) selfIds.add(actor.employeeId.trim());
  for (const emp of tenantEmployees) {
    if (extractCanonicalBusinessId(emp) === targetBiz && isSelfEmployeeDoc(actor, emp) && emp.id) {
      selfIds.add(String(emp.id));
    }
  }

  if (SELF_ONLY_LEAVE_ROLES.has(canonicalRole)) {
    return {
      allowed: true,
      code: "ALLOWED",
      reason: `${canonicalRole} restreint à ses propres demandes de congé.`,
      canonicalRole,
      targetBusinessId: targetBiz,
      isFullTenant: false,
      isSelfOnly: true,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: selfIds,
    };
  }

  // MASTER_HEAD_TELLER: strictly authorizedBranchIds allowlist ONLY (no branchId fallback)
  if (canonicalRole === "MASTER_HEAD_TELLER") {
    const allowlist = new Set<string>(
      Array.isArray(actor.authorizedBranchIds)
        ? actor.authorizedBranchIds
            .filter((b): b is string => typeof b === "string" && b.trim().length > 0)
            .map((b) => b.trim())
        : []
    );

    const allowedIds = new Set<string>(selfIds);
    if (allowlist.size > 0) {
      for (const emp of tenantEmployees) {
        const empId = normalizeOptionalString(emp.id);
        if (!empId || extractCanonicalBusinessId(emp) !== targetBiz) continue;
        const empRole = normalizeCanonicalAttendanceRole(emp.role);
        if (empRole === "OWNER" || empRole === "SUPER_ADMIN") continue;
        const empBranch = extractCanonicalBranchId(emp);
        if (empBranch && allowlist.has(empBranch)) {
          allowedIds.add(empId);
        }
      }
    }

    return {
      allowed: true,
      code: "ALLOWED",
      reason:
        allowlist.size > 0
          ? "MASTER_HEAD_TELLER autorisé sur ses succursales allowlistées et ses propres congés."
          : "MASTER_HEAD_TELLER sans allowlist de succursales : restreint à ses propres congés.",
      canonicalRole,
      targetBusinessId: targetBiz,
      isFullTenant: false,
      isSelfOnly: allowlist.size === 0,
      branchIds: Array.from(allowlist),
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: allowedIds,
    };
  }

  // MANAGER / HEAD_TELLER: branch-scoped + self
  if (BRANCH_SCOPED_LEAVE_ROLES.has(canonicalRole)) {
    const branchSet = getActorAuthorizedBranchSet(actor);
    const allowedIds = new Set<string>(selfIds);
    if (branchSet.size > 0) {
      for (const emp of tenantEmployees) {
        const empId = normalizeOptionalString(emp.id);
        if (!empId || extractCanonicalBusinessId(emp) !== targetBiz) continue;
        const empRole = normalizeCanonicalAttendanceRole(emp.role);
        if (empRole === "OWNER" || empRole === "SUPER_ADMIN") continue;
        const empBranch = extractCanonicalBranchId(emp);
        if (empBranch && branchSet.has(empBranch)) {
          allowedIds.add(empId);
        }
      }
    }

    return {
      allowed: true,
      code: "ALLOWED",
      reason:
        branchSet.size > 0
          ? `${canonicalRole} autorisé sur ses succursales autorisées et ses propres congés.`
          : `${canonicalRole} sans succursale assignée : restreint à ses propres congés.`,
      canonicalRole,
      targetBusinessId: targetBiz,
      isFullTenant: false,
      isSelfOnly: branchSet.size === 0,
      branchIds: Array.from(branchSet),
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: allowedIds,
    };
  }

  // SUPERVISOR / TEAM_LEADER: branch + (department OR team OR direct report) + self
  if (ORG_SCOPED_LEAVE_ROLES.has(canonicalRole)) {
    const branchSet = getActorAuthorizedBranchSet(actor);
    const deptSet = getActorAuthorizedDepartmentSet(actor);
    const teamSet = getActorAuthorizedTeamSet(actor);
    const allowedIds = new Set<string>(selfIds);

    for (const emp of tenantEmployees) {
      const empId = normalizeOptionalString(emp.id);
      if (!empId || extractCanonicalBusinessId(emp) !== targetBiz) continue;
      const empRole = normalizeCanonicalAttendanceRole(emp.role);
      if (empRole === "OWNER" || empRole === "SUPER_ADMIN") continue;

      const empBranch = extractCanonicalBranchId(emp);
      const empDept = extractCanonicalDepartmentId(emp);
      const empTeam = extractCanonicalTeamId(emp);
      const isDirectReport =
        emp.managerId === actor.uid ||
        emp.supervisorId === actor.uid ||
        (Boolean(actor.employeeId) &&
          (emp.managerId === actor.employeeId || emp.supervisorId === actor.employeeId));

      // Strict branch boundary when actor has branch scope configured
      if (branchSet.size > 0 && (!empBranch || !branchSet.has(empBranch))) {
        continue;
      }

      const deptMatch = Boolean(empDept && deptSet.has(empDept));
      const teamMatch = Boolean(empTeam && teamSet.has(empTeam));
      const orgAuthorized = isDirectReport || deptMatch || teamMatch;

      if (orgAuthorized) {
        allowedIds.add(empId);
      }
    }

    return {
      allowed: true,
      code: "ALLOWED",
      reason: `${canonicalRole} autorisé sur son périmètre branche/département/équipe et ses propres congés.`,
      canonicalRole,
      targetBusinessId: targetBiz,
      isFullTenant: false,
      isSelfOnly: allowedIds.size === selfIds.size,
      branchIds: Array.from(branchSet),
      departmentIds: Array.from(deptSet),
      teamIds: Array.from(teamSet),
      allowedEmployeeIds: allowedIds,
    };
  }

  return {
    allowed: false,
    code: "FORBIDDEN_LEAVES_ROLE",
    reason: "Rôle non autorisé pour la lecture des congés.",
    canonicalRole: null,
    targetBusinessId: targetBiz,
    isFullTenant: false,
    isSelfOnly: false,
    branchIds: [],
    departmentIds: [],
    teamIds: [],
    allowedEmployeeIds: new Set(),
  };
}

export interface LeaveEvaluationResult {
  allowed: boolean;
  reason?: string;
  unresolvedLegacy?: boolean;
}

/**
 * Fail-closed per-document authorization for leaves returned by `GET /api/leaves/scoped`.
 *
 * Guarantees:
 * - Rejects missing/conflicting tenant, branch, employee, department, or team fields.
 * - Rejects cross-tenant documents.
 * - Resolves legacy docs missing branch/dept/team ONLY via a verified employee document
 *   belonging to the exact same tenant (`employeeById`).
 * - Refuses unresolvable legacy docs for non-self scoped actors and flags `unresolvedLegacy`.
 * - Never permits incompatible explicit branchId/departmentId/teamId on the leave doc.
 */
export function evaluateScopedLeaveAccess(
  actor: TrustedAttendanceActor,
  scope: ScopedLeavesResolution,
  leave: Record<string, any> | null | undefined,
  employeeById: Map<string, Record<string, any>>
): LeaveEvaluationResult {
  if (!scope.allowed || !scope.targetBusinessId || !leave) {
    return { allowed: false, reason: "SCOPE_NOT_ALLOWED" };
  }

  if (!hasConsistentLeaveDocument(leave)) {
    return { allowed: false, reason: "CONFLICTING_DOCUMENT_FIELDS" };
  }

  const leaveBiz = extractCanonicalBusinessId(leave);
  if (!leaveBiz || leaveBiz !== scope.targetBusinessId) {
    return { allowed: false, reason: "TENANT_MISMATCH" };
  }

  if (scope.isFullTenant) {
    return { allowed: true };
  }

  const isSelf = isSelfAttendanceRecord(actor, leave);
  if (isSelf) {
    return { allowed: true };
  }

  if (scope.isSelfOnly) {
    return { allowed: false, reason: "SELF_ONLY_ROLE" };
  }

  const leaveEmpId =
    normalizeOptionalString(leave.employeeId) || normalizeOptionalString(leave.employee_id);
  if (!leaveEmpId) {
    return { allowed: false, reason: "MISSING_EMPLOYEE_ID", unresolvedLegacy: true };
  }

  const empDoc = employeeById.get(leaveEmpId);
  if (!empDoc) {
    return { allowed: false, reason: "UNRESOLVABLE_EMPLOYEE_LINK", unresolvedLegacy: true };
  }

  if (!hasConsistentLeaveDocument(empDoc)) {
    return { allowed: false, reason: "CONFLICTING_EMPLOYEE_FIELDS", unresolvedLegacy: true };
  }

  const empBiz = extractCanonicalBusinessId(empDoc);
  if (!empBiz || empBiz !== scope.targetBusinessId) {
    return { allowed: false, reason: "EMPLOYEE_TENANT_MISMATCH", unresolvedLegacy: true };
  }

  const empRole = normalizeCanonicalAttendanceRole(empDoc.role);
  if (empRole === "OWNER" || empRole === "SUPER_ADMIN") {
    return { allowed: false, reason: "HIGHER_PRIVILEGE_TARGET" };
  }

  const leaveBranch = extractCanonicalBranchId(leave);
  const empBranch = extractCanonicalBranchId(empDoc);
  const effectiveBranch = leaveBranch || empBranch;

  // Branch validation: explicit doc branch must NEVER conflict with actor's authorized branches
  if (scope.branchIds.length > 0) {
    if (!effectiveBranch) {
      return { allowed: false, reason: "UNRESOLVABLE_LEGACY_BRANCH", unresolvedLegacy: true };
    }
    if (leaveBranch && !scope.branchIds.includes(leaveBranch)) {
      return { allowed: false, reason: "BRANCH_OUT_OF_SCOPE" };
    }
    if (!leaveBranch && (!empBranch || !scope.branchIds.includes(empBranch))) {
      return { allowed: false, reason: "EMPLOYEE_BRANCH_OUT_OF_SCOPE" };
    }
  }

  if (scope.canonicalRole === "MANAGER" || scope.canonicalRole === "HEAD_TELLER" || scope.canonicalRole === "MASTER_HEAD_TELLER") {
    if (scope.branchIds.length === 0) {
      return { allowed: false, reason: "NO_AUTHORIZED_BRANCHES" };
    }
    if (!scope.allowedEmployeeIds.has(leaveEmpId) && (!leaveBranch || !scope.branchIds.includes(leaveBranch))) {
      return { allowed: false, reason: "EMPLOYEE_OUT_OF_SCOPE" };
    }
    return { allowed: true };
  }

  // SUPERVISOR / TEAM_LEADER: require org match (direct report, dept, or team) + branch match
  if (scope.canonicalRole === "SUPERVISOR" || scope.canonicalRole === "TEAM_LEADER") {
    const leaveDept = extractCanonicalDepartmentId(leave);
    const leaveTeam = extractCanonicalTeamId(leave);
    const empDept = extractCanonicalDepartmentId(empDoc);
    const empTeam = extractCanonicalTeamId(empDoc);

    const isDirectReport =
      empDoc.managerId === actor.uid ||
      empDoc.supervisorId === actor.uid ||
      (Boolean(actor.employeeId) &&
        (empDoc.managerId === actor.employeeId || empDoc.supervisorId === actor.employeeId));

    // If the leave doc itself carries an explicit dept/team that contradicts actor's dept/team scope
    // (and actor is not the direct manager), fail closed.
    const effectiveDept = leaveDept || empDept;
    const effectiveTeam = leaveTeam || empTeam;
    const deptAllowed = Boolean(effectiveDept && scope.departmentIds.includes(effectiveDept));
    const teamAllowed = Boolean(effectiveTeam && scope.teamIds.includes(effectiveTeam));

    if (leaveDept && scope.departmentIds.length > 0 && !deptAllowed && !teamAllowed && !isDirectReport) {
      return { allowed: false, reason: "DEPARTMENT_OUT_OF_SCOPE" };
    }
    if (leaveTeam && scope.teamIds.length > 0 && !teamAllowed && !deptAllowed && !isDirectReport) {
      return { allowed: false, reason: "TEAM_OUT_OF_SCOPE" };
    }
    if (!isDirectReport && !deptAllowed && !teamAllowed) {
      return {
        allowed: false,
        reason: !effectiveDept && !effectiveTeam ? "UNRESOLVABLE_LEGACY_ORG" : "ORG_OUT_OF_SCOPE",
        unresolvedLegacy: !effectiveDept && !effectiveTeam,
      };
    }
    return { allowed: true };
  }

  return { allowed: false, reason: "DEFAULT_DENY" };
}

function toRecordData(snap: any): Record<string, any> | null {
  if (!snap) return null;
  if (typeof snap.exists === "boolean" && !snap.exists) return null;
  const raw = typeof snap.data === "function" ? snap.data() : snap;
  if (!raw || typeof raw !== "object") return null;
  return { id: snap.id ?? raw.id, ...raw };
}

export interface ScopedLeavesQueryParams {
  businessId?: string;
  branchId?: string;
  status?: string;
  limit?: number;
  cursor?: string;
}

export interface ScopedLeavesResponse {
  leaves: Record<string, any>[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
  truncated: boolean;
  metrics: {
    leaveRequestsRead: number;
    leavesRead: number;
    employeesRead: number;
    unresolvedLegacyCount: number;
    strategy: "PER_EMPLOYEE_INDEX" | "BOUNDED_TENANT_SCAN";
  };
  scope: {
    role: string;
    businessId: string;
    branchIds: string[];
    departmentIds: string[];
    teamIds: string[];
    employeeId: string | null;
    isFullTenant: boolean;
    isSelfOnly: boolean;
  };
}

/**
 * GATE 03E — Leaves-specific actor resolver.
 *
 * Keeps `AttendanceAuthorizationService` and `ServerAttendanceService` completely
 * untouched so Attendance permissions are NEVER broadened.
 *
 * For verified `HR_PAYROLL` users (a real tenant-wide read-only role in
 * `firestore.rules` `canReadLeaveDoc` and `useRepositories.ts`
 * `TENANT_WIDE_LEAVE_READER_ROLES`, but absent from `VALID_CANONICAL_ATTENDANCE_ROLES`),
 * validates active status, token/profile tenant consistency, token/profile role
 * consistency, and optional employee link directly against Firestore before
 * granting read-only access on `GET /api/leaves/scoped`.
 * All other roles delegate directly to `ServerAttendanceService.resolveTrustedActor`.
 */
export async function resolveTrustedLeavesActor(
  adminDb: Firestore,
  reqUser: AuthenticatedUser
): Promise<TrustedAttendanceActor> {
  const uid = typeof reqUser.uid === "string" ? reqUser.uid.trim() : "";
  if (!uid) {
    throw new FinopsException("UNAUTHORIZED", "Authenticated actor UID is missing.");
  }

  const normalizeRawRole = (raw: unknown): string =>
    typeof raw === "string" ? raw.trim().toUpperCase().replace(/[\s-]+/g, "_") : "";

  const tokenRoleNorm = normalizeRawRole(reqUser.role);
  const userSnap = await adminDb.collection("users").doc(uid).get();
  const userData = toRecordData(userSnap);
  const docRoleNorm = normalizeRawRole(userData?.role);

  // Only handle HR_PAYROLL here; delegate every other role to the canonical attendance resolver.
  if (reqUser.isSuperAdmin || (tokenRoleNorm !== "HR_PAYROLL" && docRoleNorm !== "HR_PAYROLL")) {
    return ServerAttendanceService.resolveTrustedActor(adminDb, reqUser);
  }

  if (userData && isEntityInactive(userData)) {
    throw new FinopsException("INACTIVE_ACTOR", "Actor user profile is inactive or suspended.");
  }

  if (tokenRoleNorm && docRoleNorm && tokenRoleNorm !== docRoleNorm) {
    throw new FinopsException(
      "ROLE_SPOOFING_DETECTED",
      "Actor role claim conflicts with persisted user role."
    );
  }

  const tokenBizRaw = normalizeOptionalString(reqUser.business_id);
  const tokenBiz =
    tokenBizRaw && tokenBizRaw.toLowerCase() !== "none" ? tokenBizRaw : null;
  const docBiz = extractCanonicalBusinessId(userData);

  if (tokenBiz && docBiz && tokenBiz !== docBiz) {
    throw new FinopsException(
      "CROSS_TENANT_LEAVES_DENIED",
      "Actor token business_id conflicts with user profile business_id."
    );
  }

  const verifiedBiz = tokenBiz || docBiz || null;
  const empIdHint =
    normalizeOptionalString(userData?.employeeId) ||
    normalizeOptionalString(userData?.employee_id) ||
    null;

  let empData: Record<string, any> | null = null;
  const directEmpSnap = await adminDb.collection("employees").doc(uid).get();
  const directEmp = toRecordData(directEmpSnap);
  if (directEmp) {
    const directBiz = extractCanonicalBusinessId(directEmp);
    if (verifiedBiz && directBiz && directBiz !== verifiedBiz) {
      throw new FinopsException(
        "CROSS_TENANT_LEAVES_DENIED",
        "Direct employee record belongs to a different tenant."
      );
    }
    if (empIdHint && empIdHint !== directEmp.id) {
      throw new FinopsException(
        "IDENTITY_SPOOFING_DETECTED",
        "User profile employeeId conflicts with UID-linked employee record."
      );
    }
    empData = directEmp;
  }

  if (!empData && empIdHint) {
    if (!verifiedBiz) {
      throw new FinopsException(
        "MISSING_TENANT_CONTEXT",
        "Cannot resolve employeeId link without a verified business_id."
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
    if (!hintBiz || hintBiz !== verifiedBiz) {
      throw new FinopsException(
        "CROSS_TENANT_LEAVES_DENIED",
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

  if (empData && isEntityInactive(empData)) {
    throw new FinopsException("INACTIVE_ACTOR", "Actor employee record is inactive or suspended.");
  }

  const canonicalBiz = tokenBiz || docBiz || extractCanonicalBusinessId(empData) || null;
  if (!canonicalBiz) {
    throw new FinopsException("MISSING_TENANT_CONTEXT", "Contexte entreprise introuvable.");
  }

  return {
    uid,
    email: reqUser.email || userData?.email || null,
    displayName: userData?.displayName || userData?.name || empData?.name || reqUser.email || uid,
    role: "HR_PAYROLL" as CanonicalAttendanceRole,
    business_id: canonicalBiz,
    businessId: canonicalBiz,
    isSuperAdmin: false,
    employeeId: empData?.id || empIdHint || null,
    branchId: extractCanonicalBranchId(empData) || extractCanonicalBranchId(userData) || null,
    departmentId:
      extractCanonicalDepartmentId(empData) || extractCanonicalDepartmentId(userData) || null,
    authorizedBranchIds: null,
    authorizedDepartmentIds: null,
    authorizedTeamIds: null,
    delegatedEmployeeIds: null,
    delegatedBranchIds: null,
    explicitAttendanceDelegation: false,
    status: userData?.status || empData?.status || "ACTIVE",
  };
}

export const ServerLeavesService = {
  async getScopedLeavesWithAdmin(
    adminDb: Firestore,
    reqUser: AuthenticatedUser,
    params: ScopedLeavesQueryParams = {}
  ): Promise<ScopedLeavesResponse> {
    const actor = await resolveTrustedLeavesActor(adminDb, reqUser);
    const actorBiz = extractCanonicalBusinessId(actor);
    const requestedBiz = normalizeOptionalString(params.businessId);

    // Non-super-admin may NEVER read another tenant via query param
    if (!actor.isSuperAdmin && requestedBiz && actorBiz && requestedBiz !== actorBiz) {
      throw new FinopsException(
        "CROSS_TENANT_LEAVES_DENIED",
        "Impossible de consulter les congés d'une autre entreprise."
      );
    }

    let decodedCursor: ScopedLeavesCursor | null = null;
    if (params.cursor !== undefined && params.cursor !== "") {
      decodedCursor = decodeScopedLeavesCursor(params.cursor);
      if (!decodedCursor) {
        throw new FinopsException("INVALID_CURSOR", "Curseur de pagination invalide.");
      }
    }

    let safeLimit = LEAVES_DEFAULT_PAGE_LIMIT;
    if (params.limit !== undefined) {
      if (!Number.isFinite(params.limit) || params.limit < 1) {
        throw new FinopsException("INVALID_LIMIT", "La limite de pagination est invalide.");
      }
      safeLimit = Math.min(Math.floor(params.limit), LEAVES_MAX_PAGE_LIMIT);
    }

    const targetBiz = actor.isSuperAdmin ? requestedBiz || actorBiz : actorBiz;
    if (!targetBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "Contexte entreprise introuvable.");
    }

    const employeesSnap = await adminDb
      .collection("employees")
      .where("business_id", "==", targetBiz)
      .limit(LEAVES_EMPLOYEES_SCAN_CAP)
      .get();

    const employeeDocs = (employeesSnap?.docs || [])
      .map((d: any) => toRecordData(d))
      .filter((e: any): e is Record<string, any> => Boolean(e));
    const employeesRead = employeeDocs.length;
    let truncated = employeesRead >= LEAVES_EMPLOYEES_SCAN_CAP;

    const employeeById = new Map<string, Record<string, any>>();
    for (const emp of employeeDocs) {
      if (emp.id) employeeById.set(String(emp.id), emp);
    }

    const scope = resolveActorLeavesScope(actor, employeeDocs, targetBiz);
    if (!scope.allowed || !scope.canonicalRole || !scope.targetBusinessId) {
      throw new FinopsException(
        scope.code === "ALLOWED" ? "FORBIDDEN_LEAVES_ROLE" : scope.code,
        scope.reason
      );
    }

    // Explicit branchId filter validation (never expands scope)
    const requestedBranchId = normalizeOptionalString(params.branchId);
    if (requestedBranchId && !scope.isFullTenant) {
      if (scope.isSelfOnly || !scope.branchIds.includes(requestedBranchId)) {
        throw new FinopsException(
          "BRANCH_SCOPE_VIOLATION",
          "Succursale demandée hors de votre périmètre autorisé."
        );
      }
    }

    const statusFilter = normalizeOptionalString(params.status).toUpperCase();
    const allowedEmpIds = Array.from(scope.allowedEmployeeIds);
    const usePerEmployeeStrategy =
      !scope.isFullTenant &&
      allowedEmpIds.length > 0 &&
      allowedEmpIds.length <= LEAVES_PER_EMPLOYEE_STRATEGY_MAX;

    let leaveRequestsRead = 0;
    let leavesRead = 0;
    let unresolvedLegacyCount = 0;
    const mergedById = new Map<string, Record<string, any>>();

    const ingestLeave = (rawDoc: Record<string, any>, sourceCol: "leave_requests" | "leaves") => {
      if (!rawDoc?.id) return;
      const evaluation = evaluateScopedLeaveAccess(actor, scope, rawDoc, employeeById);
      if (!evaluation.allowed) {
        if (evaluation.unresolvedLegacy) unresolvedLegacyCount += 1;
        return;
      }

      if (requestedBranchId) {
        const leaveEmpId =
          normalizeOptionalString(rawDoc.employeeId) || normalizeOptionalString(rawDoc.employee_id);
        const empDoc = leaveEmpId ? employeeById.get(leaveEmpId) : null;
        const effectiveBranch =
          extractCanonicalBranchId(rawDoc) || extractCanonicalBranchId(empDoc);
        if (effectiveBranch !== requestedBranchId) return;
      }

      const id = String(rawDoc.id);
      const existing = mergedById.get(id);
      if (!existing) {
        mergedById.set(id, { ...rawDoc, _source: sourceCol });
      } else {
        const prevTs = String(existing.updatedAt || existing.createdAt || "");
        const nextTs = String(rawDoc.updatedAt || rawDoc.createdAt || "");
        const prevIsReq = existing._source === "leave_requests";
        const shouldReplace =
          (nextTs && prevTs && nextTs > prevTs) ||
          (sourceCol === "leave_requests" && !prevIsReq && (!nextTs || !prevTs || nextTs >= prevTs));
        if (shouldReplace) {
          mergedById.set(id, { ...existing, ...rawDoc, _source: sourceCol });
        }
      }
    };

    const scanCollection = async (colName: "leave_requests" | "leaves") => {
      if (scope.isSelfOnly && allowedEmpIds.length === 0) {
        return;
      }

      if (usePerEmployeeStrategy) {
        await Promise.all(
          allowedEmpIds.map(async (empId) => {
            const snap = await adminDb
              .collection(colName)
              .where("business_id", "==", targetBiz)
              .where("employeeId", "==", empId)
              .limit(LEAVES_PER_EMPLOYEE_DOC_CAP)
              .get();
            const docs = snap?.docs || [];
            if (colName === "leave_requests") leaveRequestsRead += docs.length;
            else leavesRead += docs.length;
            if (docs.length >= LEAVES_PER_EMPLOYEE_DOC_CAP) truncated = true;
            for (const d of docs) {
              const rec = toRecordData(d);
              if (rec) ingestLeave(rec, colName);
            }
          })
        );
      } else if (scope.isFullTenant || allowedEmpIds.length > LEAVES_PER_EMPLOYEE_STRATEGY_MAX) {
        const snap = await adminDb
          .collection(colName)
          .where("business_id", "==", targetBiz)
          .limit(LEAVES_TENANT_SCAN_CAP_PER_COLLECTION)
          .get();
        const docs = snap?.docs || [];
        if (colName === "leave_requests") leaveRequestsRead += docs.length;
        else leavesRead += docs.length;
        if (docs.length >= LEAVES_TENANT_SCAN_CAP_PER_COLLECTION) truncated = true;
        for (const d of docs) {
          const rec = toRecordData(d);
          if (rec) ingestLeave(rec, colName);
        }
      }
    };

    await Promise.all([scanCollection("leave_requests"), scanCollection("leaves")]);

    const sorted = Array.from(mergedById.values())
      .filter((rec) => {
        if (!statusFilter || statusFilter === "ALL") return true;
        return String(rec.status || "").trim().toUpperCase() === statusFilter;
      })
      .map((rec) => {
        const { _source, ...clean } = rec;
        return { clean, key: { t: getLeaveSortKey(clean), id: String(clean.id || "") } };
      })
      .sort((a, b) => compareLeavesDesc(a.key, b.key));

    const afterCursor = decodedCursor
      ? sorted.filter((item) => compareLeavesDesc(item.key, decodedCursor!) > 0)
      : sorted;

    const hasMore = afterCursor.length > safeLimit;
    const pageItems = hasMore ? afterCursor.slice(0, safeLimit) : afterCursor;
    const lastItem = pageItems.length > 0 ? pageItems[pageItems.length - 1] : null;
    const nextCursor =
      hasMore && lastItem ? encodeScopedLeavesCursor(lastItem.key) : null;

    return {
      leaves: pageItems.map((item) => item.clean),
      total: pageItems.length,
      hasMore,
      nextCursor,
      truncated,
      metrics: {
        leaveRequestsRead,
        leavesRead,
        employeesRead,
        unresolvedLegacyCount,
        strategy: usePerEmployeeStrategy ? "PER_EMPLOYEE_INDEX" : "BOUNDED_TENANT_SCAN",
      },
      scope: {
        role: scope.canonicalRole,
        businessId: scope.targetBusinessId,
        branchIds: scope.branchIds,
        departmentIds: scope.departmentIds,
        teamIds: scope.teamIds,
        employeeId: actor.employeeId || null,
        isFullTenant: scope.isFullTenant,
        isSelfOnly: scope.isSelfOnly,
      },
    };
  },
};
