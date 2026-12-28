import {
  CanonicalAttendanceRole,
  TrustedAttendanceActor,
  extractCanonicalBranchId,
  extractCanonicalBusinessId,
  extractCanonicalDepartmentId,
  normalizeCanonicalAttendanceRole,
} from "./AttendanceAuthorizationService";

/**
 * Exact 1:1 mirror of firestore.rules `canReadTenantAttendance` (line 370).
 * Roles listed here may run a tenant-wide Firestore `list` query on
 * `attendance_logs` / `attendance_records` using the existing
 * `(business_id ASC, date DESC)` composite indexes.
 *
 * NOTE: ACCOUNTANT is kept here strictly to preserve existing Firestore Rules
 * behavior without broadening write/UI permissions (AttendanceLedger remains
 * restricted by its own allowedRoles).
 */
export const TENANT_WIDE_ATTENDANCE_READER_ROLES = new Set<string>([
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
 * Roles whose Firestore `canReadTenantAttendance` rules restrict reads by
 * branch/self (lines 371-372), making a tenant-wide client `list` query
 * incompatible with Firestore Rules (permission-denied -> silent []).
 * These roles MUST read via the server-authoritative `/api/attendance/scoped`.
 */
export const SCOPED_SUPERVISION_ATTENDANCE_ROLES = new Set<string>([
  "MANAGER",
  "SUPERVISOR",
  "TEAM_LEADER",
]);

export interface AttendanceReadError {
  code: string;
  message: string;
  status?: number;
  isPermissionError: boolean;
}

export function isTenantWideAttendanceReaderRole(role: string | null | undefined): boolean {
  const norm = String(role || "").trim().toUpperCase();
  return TENANT_WIDE_ATTENDANCE_READER_ROLES.has(norm);
}

export function isScopedSupervisionAttendanceRole(role: string | null | undefined): boolean {
  const norm = String(role || "").trim().toUpperCase();
  return SCOPED_SUPERVISION_ATTENDANCE_ROLES.has(norm);
}

export function classifyAttendanceReadError(err: unknown): AttendanceReadError {
  const raw = err as any;
  const rawCode = String(raw?.code || raw?.error || "").trim();
  const upperCode = rawCode.toUpperCase();
  const lowerCode = rawCode.toLowerCase();
  const status = typeof raw?.status === "number" ? raw.status : undefined;
  const rawMsg = String(raw?.message || "").trim();

  const isPermissionError =
    status === 401 ||
    status === 403 ||
    lowerCode === "permission-denied" ||
    upperCode === "PERMISSION_DENIED" ||
    upperCode === "UNAUTHENTICATED" ||
    upperCode === "UNAUTHORIZED" ||
    upperCode === "MISSING_TENANT_CONTEXT" ||
    upperCode === "CROSS_TENANT_ATTENDANCE_DENIED" ||
    upperCode === "MISSING_BRANCH_SCOPE" ||
    upperCode === "SUPERVISOR_SCOPE_MISSING" ||
    upperCode === "SUPERVISOR_SCOPE_VIOLATION" ||
    upperCode === "FORBIDDEN_ATTENDANCE_ROLE" ||
    upperCode === "MISSING_EMPLOYEE_LINK" ||
    upperCode === "INACTIVE_ACTOR" ||
    upperCode === "INVALID_OR_MISSING_ROLE" ||
    upperCode === "ROLE_SPOOFING_DETECTED" ||
    rawMsg.toLowerCase().includes("missing or insufficient permissions");

  if (isPermissionError) {
    return {
      code: rawCode || (status === 401 ? "UNAUTHORIZED" : "PERMISSION_DENIED"),
      message:
        rawMsg ||
        "Accès refusé aux présences pour votre rôle ou votre périmètre autorisé.",
      status,
      isPermissionError: true,
    };
  }

  return {
    code: rawCode || (status ? `HTTP_${status}` : "ATTENDANCE_READ_ERROR"),
    message: rawMsg || "Impossible de charger les données de présence.",
    status,
    isPermissionError: false,
  };
}

function collectNormalizedStrings(...values: unknown[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) {
      out.push(v.trim());
    }
  }
  return out;
}

export function getActorAuthorizedBranchSet(actor: TrustedAttendanceActor): Set<string> {
  const set = new Set<string>();
  const primary = extractCanonicalBranchId(actor);
  if (primary) set.add(primary);
  if (Array.isArray(actor.authorizedBranchIds)) {
    for (const b of actor.authorizedBranchIds) {
      if (typeof b === "string" && b.trim()) set.add(b.trim());
    }
  }
  return set;
}

export function getActorAuthorizedDepartmentSet(actor: TrustedAttendanceActor): Set<string> {
  const set = new Set<string>();
  const primary = extractCanonicalDepartmentId(actor);
  if (primary) set.add(primary);
  if (Array.isArray(actor.authorizedDepartmentIds)) {
    for (const d of actor.authorizedDepartmentIds) {
      if (typeof d === "string" && d.trim()) set.add(d.trim());
    }
  }
  return set;
}

export function getActorAuthorizedTeamSet(actor: TrustedAttendanceActor): Set<string> {
  const set = new Set<string>();
  if (Array.isArray(actor.authorizedTeamIds)) {
    for (const t of actor.authorizedTeamIds) {
      if (typeof t === "string" && t.trim()) set.add(t.trim());
    }
  }
  return set;
}

export function isSelfAttendanceRecord(
  actor: TrustedAttendanceActor,
  record: Record<string, any> | null | undefined
): boolean {
  if (!record || !actor) return false;
  const actorUid = typeof actor.uid === "string" ? actor.uid.trim() : "";
  const actorEmpId = typeof actor.employeeId === "string" ? actor.employeeId.trim() : "";
  const recordIds = collectNormalizedStrings(
    record.employeeId,
    record.employee_id,
    record.employeeUid,
    record.employee_uid,
    record.firebase_uid,
    record.uid,
    record.userId,
    record.user_uid
  );
  if (actorEmpId && (record.employeeId === actorEmpId || record.employee_id === actorEmpId)) {
    return true;
  }
  if (actorUid && recordIds.includes(actorUid)) {
    return true;
  }
  return false;
}

export function isSelfEmployeeDoc(
  actor: TrustedAttendanceActor,
  emp: Record<string, any> | null | undefined
): boolean {
  if (!emp || !actor) return false;
  const actorUid = typeof actor.uid === "string" ? actor.uid.trim() : "";
  const actorEmpId = typeof actor.employeeId === "string" ? actor.employeeId.trim() : "";
  if (actorEmpId && (emp.id === actorEmpId || emp.employee_id === actorEmpId)) {
    return true;
  }
  const empUids = collectNormalizedStrings(emp.firebase_uid, emp.uid, emp.userId, emp.id);
  return Boolean(actorUid && empUids.includes(actorUid));
}

export interface ScopedTeamResolution {
  allowed: boolean;
  code:
    | "ALLOWED"
    | "MISSING_TENANT_CONTEXT"
    | "FORBIDDEN_ATTENDANCE_ROLE"
    | "MISSING_BRANCH_SCOPE"
    | "SUPERVISOR_SCOPE_MISSING";
  reason: string;
  canonicalRole: CanonicalAttendanceRole | null;
  isFullTenant: boolean;
  branchIds: string[];
  departmentIds: string[];
  teamIds: string[];
  allowedEmployeeIds: Set<string>;
}

/**
 * Pure server-side policy resolving which employees an actor is authorized to
 * supervise/read on `GET /api/attendance/scoped`.
 *
 * Security guarantees:
 * - Strictly tenant-scoped (never includes employees from another business_id).
 * - Never allows non-supervision roles (EMPLOYEE, TELLER, HEAD_TELLER, MASTER_HEAD_TELLER,
 *   ACCOUNTANT, etc.) on the supervision endpoint — fail-closed 403.
 * - MANAGER without any branch scope fails closed (MISSING_BRANCH_SCOPE).
 * - SUPERVISOR / TEAM_LEADER without branch, department, team, or direct reports
 *   fails closed (SUPERVISOR_SCOPE_MISSING).
 * - SUPERVISOR / TEAM_LEADER ALWAYS includes self when linked to an employee record.
 * - Cross-branch leakage via departmentId is forbidden when actor has branch restrictions.
 * - OWNER / SUPER_ADMIN targets are excluded from non-self supervision views.
 */
export function resolveActorScopedTeam(
  actor: TrustedAttendanceActor,
  tenantEmployees: Array<Record<string, any>>
): ScopedTeamResolution {
  const actorBiz = extractCanonicalBusinessId(actor);
  if (!actorBiz) {
    return {
      allowed: false,
      code: "MISSING_TENANT_CONTEXT",
      reason: "Contexte entreprise introuvable.",
      canonicalRole: null,
      isFullTenant: false,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: new Set(),
    };
  }

  const canonicalRole = actor.isSuperAdmin
    ? "SUPER_ADMIN"
    : normalizeCanonicalAttendanceRole(actor.role);

  if (!canonicalRole) {
    return {
      allowed: false,
      code: "FORBIDDEN_ATTENDANCE_ROLE",
      reason: "Rôle utilisateur invalide ou manquant.",
      canonicalRole: null,
      isFullTenant: false,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: new Set(),
    };
  }

  const sameTenantEmps = tenantEmployees.filter(
    (e) => e && extractCanonicalBusinessId(e) === actorBiz
  );

  // Explicit allowlist: ONLY OWNER / SUPER_ADMIN (full tenant) or MANAGER / SUPERVISOR / TEAM_LEADER (scoped)
  // ACCOUNTANT, HEAD_TELLER, MASTER_HEAD_TELLER, SENIOR_TELLER, JUNIOR_TELLER, EMPLOYEE remain excluded here.
  if (canonicalRole === "OWNER" || canonicalRole === "SUPER_ADMIN") {
    const allowedIds = new Set<string>();
    for (const e of sameTenantEmps) {
      if (e.id) allowedIds.add(String(e.id));
    }
    if (actor.employeeId) allowedIds.add(actor.employeeId);
    return {
      allowed: true,
      code: "ALLOWED",
      reason: `${canonicalRole} autorisé sur le périmètre complet de son entreprise.`,
      canonicalRole,
      isFullTenant: true,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: allowedIds,
    };
  }

  if (!SCOPED_SUPERVISION_ATTENDANCE_ROLES.has(canonicalRole)) {
    return {
      allowed: false,
      code: "FORBIDDEN_ATTENDANCE_ROLE",
      reason: `Le rôle ${canonicalRole} n'est pas autorisé à utiliser la supervision d'équipe.`,
      canonicalRole,
      isFullTenant: false,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: new Set(),
    };
  }

  const actorBranches = getActorAuthorizedBranchSet(actor);
  const actorDepts = getActorAuthorizedDepartmentSet(actor);
  const actorTeams = getActorAuthorizedTeamSet(actor);
  const allowedIds = new Set<string>();

  if (canonicalRole === "MANAGER") {
    if (actorBranches.size === 0) {
      return {
        allowed: false,
        code: "MISSING_BRANCH_SCOPE",
        reason: "MANAGER sans succursale autorisée : accès supervision refusé (fail-closed).",
        canonicalRole,
        isFullTenant: false,
        branchIds: [],
        departmentIds: Array.from(actorDepts),
        teamIds: Array.from(actorTeams),
        allowedEmployeeIds: new Set(),
      };
    }

    for (const emp of sameTenantEmps) {
      const empId = emp.id ? String(emp.id) : "";
      if (!empId) continue;
      if (isSelfEmployeeDoc(actor, emp)) {
        allowedIds.add(empId);
        continue;
      }
      const empRole = normalizeCanonicalAttendanceRole(emp.role);
      if (empRole === "OWNER" || empRole === "SUPER_ADMIN") continue;
      const empBranch = extractCanonicalBranchId(emp);
      if (empBranch && actorBranches.has(empBranch)) {
        allowedIds.add(empId);
      } else if (!empBranch || empBranch === "BRANCH_DEFAULT") {
        // Mirror firestore.rules:371 strictly for legacy unassigned branch docs in same tenant
        allowedIds.add(empId);
      }
    }
    if (actor.employeeId) allowedIds.add(actor.employeeId);

    return {
      allowed: true,
      code: "ALLOWED",
      reason: "MANAGER autorisé sur ses succursales et ses propres présences.",
      canonicalRole,
      isFullTenant: false,
      branchIds: Array.from(actorBranches),
      departmentIds: Array.from(actorDepts),
      teamIds: Array.from(actorTeams),
      allowedEmployeeIds: allowedIds,
    };
  }

  // SUPERVISOR / TEAM_LEADER
  const isDirectReportDoc = (emp: Record<string, any>): boolean => {
    const managerId = typeof emp.managerId === "string" ? emp.managerId.trim() : "";
    const supervisorId = typeof emp.supervisorId === "string" ? emp.supervisorId.trim() : "";
    const managerSnake = typeof emp.manager_id === "string" ? emp.manager_id.trim() : "";
    const supervisorSnake = typeof emp.supervisor_id === "string" ? emp.supervisor_id.trim() : "";
    const candidates = [managerId, supervisorId, managerSnake, supervisorSnake].filter(Boolean);
    if (candidates.length === 0) return false;
    return candidates.some(
      (id) => id === actor.uid || Boolean(actor.employeeId && id === actor.employeeId)
    );
  };

  const hasAnyDirectReport = sameTenantEmps.some((emp) => !isSelfEmployeeDoc(actor, emp) && isDirectReportDoc(emp));

  if (
    actorBranches.size === 0 &&
    actorDepts.size === 0 &&
    actorTeams.size === 0 &&
    !hasAnyDirectReport
  ) {
    return {
      allowed: false,
      code: "SUPERVISOR_SCOPE_MISSING",
      reason: `${canonicalRole} sans succursale, département, équipe ni subordonné direct : accès supervision refusé (fail-closed).`,
      canonicalRole,
      isFullTenant: false,
      branchIds: [],
      departmentIds: [],
      teamIds: [],
      allowedEmployeeIds: new Set(),
    };
  }

  for (const emp of sameTenantEmps) {
    const empId = emp.id ? String(emp.id) : "";
    if (!empId) continue;

    // Supervisor ALWAYS includes their own employee record
    if (isSelfEmployeeDoc(actor, emp)) {
      allowedIds.add(empId);
      continue;
    }

    const empRole = normalizeCanonicalAttendanceRole(emp.role);
    if (empRole === "OWNER" || empRole === "SUPER_ADMIN") continue;

    const empBranch = extractCanonicalBranchId(emp);
    const empDept = extractCanonicalDepartmentId(emp);
    const empTeam =
      typeof emp.teamId === "string" && emp.teamId.trim()
        ? emp.teamId.trim()
        : typeof emp.team_id === "string" && emp.team_id.trim()
          ? emp.team_id.trim()
          : null;

    // Strict branch boundary when actor has branch scope configured (prevents cross-branch leak via departmentId)
    if (actorBranches.size > 0 && (!empBranch || !actorBranches.has(empBranch))) {
      continue;
    }

    const directReport = isDirectReportDoc(emp);
    const teamMatch = Boolean(empTeam && actorTeams.has(empTeam));
    const deptMatch = Boolean(empDept && actorDepts.has(empDept));
    const branchOnlyScope =
      actorDepts.size === 0 &&
      actorTeams.size === 0 &&
      Boolean(empBranch && actorBranches.has(empBranch));

    if (directReport || teamMatch || deptMatch || branchOnlyScope) {
      allowedIds.add(empId);
    }
  }

  if (actor.employeeId) allowedIds.add(actor.employeeId);

  return {
    allowed: true,
    code: "ALLOWED",
    reason: `${canonicalRole} autorisé sur son équipe, son périmètre autorisé et ses propres présences.`,
    canonicalRole,
    isFullTenant: false,
    branchIds: Array.from(actorBranches),
    departmentIds: Array.from(actorDepts),
    teamIds: Array.from(actorTeams),
    allowedEmployeeIds: allowedIds,
  };
}

/**
 * Pure per-record authorization check matching resolveActorScopedTeam +
 * strict tenant/branch/self verification (defense in depth for denormalized records).
 */
export function canActorReadAttendanceRecord(
  actor: TrustedAttendanceActor,
  scope: ScopedTeamResolution,
  record: Record<string, any> | null | undefined
): boolean {
  if (!scope.allowed || !record) return false;
  const actorBiz = extractCanonicalBusinessId(actor);
  const recBiz = extractCanonicalBusinessId(record);
  if (!actorBiz || !recBiz || recBiz !== actorBiz) return false;

  if (scope.isFullTenant) return true;
  if (isSelfAttendanceRecord(actor, record)) return true;

  const recEmpId = String(record.employeeId || record.employee_id || "").trim();
  if (!recEmpId || !scope.allowedEmployeeIds.has(recEmpId)) return false;

  // Defense-in-depth: verify denormalized branchId on the attendance record itself
  if (scope.branchIds.length > 0) {
    const recBranch = extractCanonicalBranchId(record);
    if (scope.canonicalRole === "MANAGER") {
      if (recBranch && recBranch !== "BRANCH_DEFAULT" && !scope.branchIds.includes(recBranch)) {
        return false;
      }
    } else if (scope.canonicalRole === "SUPERVISOR" || scope.canonicalRole === "TEAM_LEADER") {
      if (recBranch && !scope.branchIds.includes(recBranch)) {
        return false;
      }
    }
  }

  return true;
}

export interface ScopedAttendanceCursor {
  d: string;
  id: string;
}

const CURSOR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function encodeScopedAttendanceCursor(cursor: ScopedAttendanceCursor): string {
  return Buffer.from(JSON.stringify({ d: cursor.d, id: cursor.id }), "utf8").toString("base64url");
}

export function decodeScopedAttendanceCursor(raw: unknown): ScopedAttendanceCursor | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(trimmed, "base64url").toString("utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.d !== "string" ||
      !CURSOR_DATE_RE.test(parsed.d) ||
      typeof parsed.id !== "string" ||
      !parsed.id.trim() ||
      parsed.id.length > 256
    ) {
      return null;
    }
    return { d: parsed.d, id: parsed.id.trim() };
  } catch {
    return null;
  }
}

/**
 * Deterministic descending comparator on (date DESC, id DESC).
 * Returns < 0 if `a` comes before `b` in page order, > 0 if `a` comes after `b`.
 */
export function compareAttendanceDesc(
  a: { date?: unknown; id?: unknown },
  b: { date?: unknown; id?: unknown }
): number {
  const dateA = String(a?.date || "").slice(0, 10);
  const dateB = String(b?.date || "").slice(0, 10);
  const dateCmp = dateB.localeCompare(dateA);
  if (dateCmp !== 0) return dateCmp;
  return String(b?.id || "").localeCompare(String(a?.id || ""));
}

function hasConflictingStringFields(a: unknown, b: unknown): boolean {
  const sa = typeof a === "string" ? a.trim() : "";
  const sb = typeof b === "string" ? b.trim() : "";
  return Boolean(sa && sb && sa !== sb);
}

/**
 * P3-1 — Fail-closed per-document authorization for leaves returned by
 * `GET /api/attendance/scoped`.
 *
 * Guarantees:
 * - Rejects missing/conflicting tenant fields or cross-tenant documents.
 * - Rejects conflicting employeeId / employee_id or branchId / branch_id fields.
 * - Rejects explicit branchId/branch_id on the leave doc when incompatible with
 *   the actor's authorized branch scope (even if employeeId matches).
 * - Preserves legacy leaves without branch field ONLY when linked to a verified
 *   employee within `scope.allowedEmployeeIds` (or self via verified UID/employeeId).
 * - Excludes non-self OWNER / SUPER_ADMIN leaves for MANAGER / SUPERVISOR / TEAM_LEADER.
 */
export function canActorReadScopedLeave(
  actor: TrustedAttendanceActor,
  scope: ScopedTeamResolution,
  leave: Record<string, any> | null | undefined,
  employeeById: Map<string, Record<string, any>>
): boolean {
  if (!scope.allowed || !leave) return false;

  const actorBiz = extractCanonicalBusinessId(actor);
  const leaveBiz = extractCanonicalBusinessId(leave);
  if (!actorBiz || !leaveBiz || leaveBiz !== actorBiz) return false;
  if (hasConflictingStringFields(leave.business_id, leave.businessId)) return false;
  if (hasConflictingStringFields(leave.employeeId, leave.employee_id)) return false;
  if (hasConflictingStringFields(leave.branchId, leave.branch_id)) return false;

  if (scope.isFullTenant) return true;

  const isSelf = isSelfAttendanceRecord(actor, leave);
  const leaveEmpId = String(leave.employeeId || leave.employee_id || "").trim();
  const leaveBranch = extractCanonicalBranchId(leave);

  // Explicit incompatible branch on leave document ALWAYS denied for non-self scoped actors
  if (!isSelf && leaveBranch && scope.branchIds.length > 0) {
    if (scope.canonicalRole === "MANAGER") {
      if (leaveBranch !== "BRANCH_DEFAULT" && !scope.branchIds.includes(leaveBranch)) {
        return false;
      }
    } else if (scope.canonicalRole === "SUPERVISOR" || scope.canonicalRole === "TEAM_LEADER") {
      if (!scope.branchIds.includes(leaveBranch)) {
        return false;
      }
    }
  }

  if (isSelf) return true;

  // Non-self leaves require a verified employeeId within actor's authorized team
  if (!leaveEmpId || !scope.allowedEmployeeIds.has(leaveEmpId)) {
    return false;
  }

  const empDoc = employeeById.get(leaveEmpId);
  if (!empDoc) {
    // Ambiguous / unverified employee target: fail-closed
    return false;
  }
  const empBiz = extractCanonicalBusinessId(empDoc);
  if (!empBiz || empBiz !== actorBiz) return false;

  const empRole = normalizeCanonicalAttendanceRole(empDoc.role);
  if (empRole === "OWNER" || empRole === "SUPER_ADMIN") return false;

  // Legacy leave without branchId is allowed ONLY because the verified employee doc
  // belongs to the same tenant and passed resolveActorScopedTeam.
  if (!leaveBranch && scope.branchIds.length > 0) {
    const empBranch = extractCanonicalBranchId(empDoc);
    if (scope.canonicalRole === "MANAGER") {
      if (empBranch && empBranch !== "BRANCH_DEFAULT" && !scope.branchIds.includes(empBranch)) {
        return false;
      }
    } else if (scope.canonicalRole === "SUPERVISOR" || scope.canonicalRole === "TEAM_LEADER") {
      if (!empBranch || !scope.branchIds.includes(empBranch)) {
        return false;
      }
    }
  }

  return true;
}
