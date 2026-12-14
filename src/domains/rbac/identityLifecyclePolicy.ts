/**
 * FINOPS ERP — SINGLE SOURCE OF TRUTH: IDENTITY, ROLE & INVITATION LIFECYCLE POLICY
 *
 * Pure domain module (zero Firebase runtime imports — usable on both server and client).
 *
 * Enforces:
 * 1. Exact FINOPS RBAC privilege hierarchy (OWNER: 100 .. AUDITOR: 20, SUPER_ADMIN platform-only).
 * 2. Strict role-vs-operational_profile separation (vendeur | polyvalent | teller only; fail-closed).
 * 3. Canonical permission recomputation on every role transition (no inherited ghost permissions).
 * 4. Explicit sync state machine (PENDING | SYNCING | SYNCED | FAILED | REQUIRES_RECONCILIATION).
 * 5. Multi-collection divergence detection across Auth, users, employees, memberships, invitations, and tills.
 */

import {
  CanonicalOperationalProfile,
  COMMERCIAL_EMPLOYEE_ROLES,
  TELLER_ROLES,
  extractRawOperationalProfileFromRecord,
  isTellerRole,
  normalizeRole,
  validateRoleOperationalProfileCompatibility
} from "./operationalProfilePolicy";
import { ASSIGNABLE_INVITE_ROLES } from "./invitationRolePolicy";

export type IdentitySyncState =
  | "PENDING"
  | "SYNCING"
  | "SYNCED"
  | "FAILED"
  | "REQUIRES_RECONCILIATION";

export type InvitationDeliveryStatus =
  | "CREATED_IN_FIRESTORE"
  | "QUEUED"
  | "SENT"
  | "SIMULATED"
  | "FAILED"
  | "NOT_REQUIRED";

/**
 * Exact FINOPS RBAC privilege hierarchy.
 * SUPER_ADMIN is platform-only and NEVER assignable through tenant profile/invitation flows.
 */
export const CANONICAL_ROLE_HIERARCHY: Readonly<Record<string, number>> = Object.freeze({
  SUPER_ADMIN: 1000,
  OWNER: 100,
  ADMIN: 90,
  MASTER_HEAD_TELLER: 85,
  HEAD_TELLER: 80,
  MANAGER: 70,
  ACCOUNTANT: 65,
  SENIOR_TELLER: 50,
  TELLER: 40,
  SUPERVISOR: 40,
  JUNIOR_TELLER: 30,
  AUDITOR: 20,
  EMPLOYEE: 10,
  GUEST: 5,
  UNASSIGNED: 0
});

export const IDENTITY_MANAGER_ROLES = new Set<string>([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MANAGER"
]);

/**
 * Roles that a MANAGER is strictly forbidden from modifying or assigning.
 */
export const MANAGER_FORBIDDEN_TARGET_ROLES = new Set<string>([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MASTER_HEAD_TELLER",
  "HEAD_TELLER"
]);

/**
 * Canonical static RBAC permissions per role.
 * Mirrors PermissionRepository.getRolePermissions defaults and guarantees:
 * - ACCOUNTANT & AUDITOR never inherit MANAGER/OWNER or physical cash write permissions.
 * - MASTER_HEAD_TELLER & HEAD_TELLER never receive transfer.approve.
 * - AUDITOR is strictly read-only.
 */
export const CANONICAL_ROLE_PERMISSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  SUPER_ADMIN: ["all", "super_admin_panel", "system_health_read", "disaster_recovery_write"],
  OWNER: [
    "view_dashboard",
    "read_bi",
    "manage_settings",
    "manage_employees",
    "invite_employees",
    "manage_payroll",
    "lock_payroll",
    "view_ledger",
    "write_ledger",
    "view_documents",
    "manage_leaves",
    "override_attendance",
    "log_attendance",
    "attendance.record_self",
    "attendance.record_others",
    "use_aicfo",
    "view_audit_logs",
    "cash.view",
    "cash.operate",
    "cash.transfer",
    "cash.supervise",
    "transfer.approve"
  ],
  ADMIN: [
    "view_dashboard",
    "read_bi",
    "manage_settings",
    "manage_employees",
    "invite_employees",
    "manage_payroll",
    "view_ledger",
    "write_ledger",
    "view_documents",
    "manage_leaves",
    "override_attendance",
    "log_attendance",
    "attendance.record_self",
    "attendance.record_others",
    "use_aicfo",
    "view_audit_logs",
    "cash.view",
    "cash.operate",
    "cash.transfer",
    "cash.supervise",
    "transfer.approve"
  ],
  MANAGER: [
    "view_dashboard",
    "manage_employees",
    "invite_employees",
    "manage_payroll",
    "view_ledger",
    "view_documents",
    "manage_leaves",
    "view_employee_space",
    "override_attendance",
    "log_attendance",
    "attendance.record_self",
    "attendance.record_others",
    "use_aicfo",
    "cash.view",
    "cash.operate",
    "cash.transfer",
    "cash.supervise",
    "transfer.approve"
  ],
  MASTER_HEAD_TELLER: [
    "view_dashboard",
    "cash.view",
    "cash.operate",
    "cash.transfer",
    "cash.supervise",
    "view_documents",
    "view_employee_space",
    "log_attendance",
    "attendance.record_self"
  ],
  HEAD_TELLER: [
    "view_dashboard",
    "cash.view",
    "cash.operate",
    "cash.transfer",
    "cash.supervise",
    "view_documents",
    "view_employee_space",
    "log_attendance",
    "attendance.record_self"
  ],
  ACCOUNTANT: [
    "view_dashboard",
    "view_ledger",
    "write_ledger",
    "view_documents",
    "view_employee_space",
    "cash.view"
  ],
  SENIOR_TELLER: [
    "view_dashboard",
    "cash.view",
    "cash.operate",
    "cash.transfer",
    "view_documents",
    "view_employee_space",
    "log_attendance",
    "attendance.record_self"
  ],
  TELLER: [
    "view_dashboard",
    "cash.view",
    "cash.operate",
    "view_documents",
    "view_employee_space",
    "log_attendance",
    "attendance.record_self"
  ],
  SUPERVISOR: [
    "view_dashboard",
    "manage_employees",
    "view_documents",
    "manage_leaves",
    "view_employee_space",
    "log_attendance",
    "attendance.record_self",
    "attendance.record_others",
    "cash.view"
  ],
  JUNIOR_TELLER: [
    "view_dashboard",
    "cash.view",
    "cash.operate",
    "view_documents",
    "view_employee_space",
    "log_attendance",
    "attendance.record_self"
  ],
  AUDITOR: [
    "view_dashboard",
    "read_bi",
    "view_ledger",
    "view_documents",
    "view_audit_logs",
    "cash.view",
    "view_employee_space",
    "use_aicfo"
  ],
  EMPLOYEE: [
    "view_employee_space",
    "view_documents",
    "request_leaves",
    "log_attendance",
    "attendance.record_self"
  ],
  GUEST: ["view_employee_space"],
  UNASSIGNED: []
});

export function getCanonicalRoleRank(rawRole: unknown): number {
  const normalized = normalizeRole(rawRole);
  if (!normalized) return 0;
  return CANONICAL_ROLE_HIERARCHY[normalized] ?? 0;
}

export function getCanonicalRolePermissions(rawRole: unknown): string[] {
  const normalized = normalizeRole(rawRole);
  if (!normalized) return [];
  const perms = CANONICAL_ROLE_PERMISSIONS[normalized];
  return perms ? [...perms] : [];
}

export interface TargetIdentityAuthCheckInput {
  actorRole: unknown;
  actorIsSuperAdmin?: boolean;
  targetCurrentRole?: unknown;
  targetNewRole?: unknown;
  isEmailChange?: boolean;
}

export interface TargetIdentityAuthCheckResult {
  allowed: boolean;
  statusCode?: number;
  code?: string;
  message?: string;
}

/**
 * Enforces RBAC authority, privilege hierarchy, and anti-escalation rules
 * for identity, email, and role transitions.
 */
export function canActorManageTargetIdentity(
  input: TargetIdentityAuthCheckInput
): TargetIdentityAuthCheckResult {
  const actorRole = normalizeRole(input.actorRole) || "UNASSIGNED";
  const isSuperAdmin = Boolean(input.actorIsSuperAdmin) || actorRole === "SUPER_ADMIN";

  if (!isSuperAdmin && !IDENTITY_MANAGER_ROLES.has(actorRole)) {
    return {
      allowed: false,
      statusCode: 403,
      code: input.isEmailChange ? "FORBIDDEN_EMAIL_CHANGE_ROLE" : "FORBIDDEN_IDENTITY_CHANGE_ROLE",
      message: "Seuls un OWNER, ADMIN, MANAGER ou SUPER_ADMIN peuvent modifier l'identité ou le rôle d'un utilisateur."
    };
  }

  const currentRole = normalizeRole(input.targetCurrentRole) || "EMPLOYEE";
  const newRole = input.targetNewRole !== undefined ? normalizeRole(input.targetNewRole) : null;

  if (input.targetNewRole !== undefined) {
    if (!newRole || newRole === "SUPER_ADMIN" || !ASSIGNABLE_INVITE_ROLES.has(newRole)) {
      return {
        allowed: false,
        statusCode: 403,
        code: "FORBIDDEN_ROLE_ASSIGNMENT",
        message: `Le rôle cible "${String(input.targetNewRole || "")}" n'est pas autorisé ou ne peut pas être attribué.`
      };
    }
  }

  if (isSuperAdmin) {
    return { allowed: true };
  }

  const actorRank = getCanonicalRoleRank(actorRole);
  const currentRank = getCanonicalRoleRank(currentRole);

  // Never allow modifying SUPER_ADMIN from tenant scope
  if (currentRole === "SUPER_ADMIN") {
    return {
      allowed: false,
      statusCode: 403,
      code: "FORBIDDEN_TARGET_PRIVILEGE",
      message: "Un utilisateur tenant ne peut pas modifier un compte SUPER_ADMIN."
    };
  }

  // MANAGER strict scope: cannot touch higher-rank or restricted roles
  if (actorRole === "MANAGER") {
    if (MANAGER_FORBIDDEN_TARGET_ROLES.has(currentRole) || currentRank > actorRank) {
      return {
        allowed: false,
        statusCode: 403,
        code: "FORBIDDEN_TARGET_PRIVILEGE",
        message: `Un MANAGER ne peut pas modifier un utilisateur de rôle supérieur ou protégé (${currentRole}).`
      };
    }
    if (newRole && (MANAGER_FORBIDDEN_TARGET_ROLES.has(newRole) || getCanonicalRoleRank(newRole) > actorRank)) {
      return {
        allowed: false,
        statusCode: 403,
        code: "FORBIDDEN_ROLE_ESCALATION",
        message: `Un MANAGER ne peut pas attribuer ou promouvoir au rôle "${newRole}".`
      };
    }
  }

  // General anti-escalation check for ADMIN/OWNER
  if (currentRank > actorRank) {
    return {
      allowed: false,
      statusCode: 403,
      code: "FORBIDDEN_TARGET_PRIVILEGE",
      message: `Votre rôle (${actorRole}) ne permet pas de modifier un utilisateur de rang supérieur (${currentRole}).`
    };
  }

  if (newRole) {
    const newRank = getCanonicalRoleRank(newRole);
    if (newRank > actorRank) {
      return {
        allowed: false,
        statusCode: 403,
        code: "FORBIDDEN_ROLE_ESCALATION",
        message: `Votre rôle (${actorRole}) ne permet pas d'attribuer le rôle supérieur (${newRole}).`
      };
    }
  }

  return { allowed: true };
}

export interface TargetOperationalProfileResolution {
  valid: boolean;
  normalizedProfile: CanonicalOperationalProfile | null;
  shouldClearProfile: boolean;
  code?: string;
  reason?: string;
}

/**
 * Resolves the exact authoritative operational_profile for a target role transition.
 * - Teller roles -> always "teller" (rejects incompatible commercial/retired profiles).
 * - EMPLOYEE -> strictly requires "vendeur" or "polyvalent" (rejects "teller", missing, or retired).
 * - Executive / Oversight roles (OWNER, ADMIN, MANAGER, ACCOUNTANT, AUDITOR, SUPERVISOR) ->
 *   MUST NOT retain any operational_profile (returns null + shouldClearProfile: true;
 *   rejects explicit non-empty profile attempts).
 */
export function resolveTargetOperationalProfile(params: {
  targetRole: string;
  hasExplicitProfileInput: boolean;
  explicitRawProfile?: unknown;
  existingRecord?: any;
  roleChanged: boolean;
  allowLegacyBarberAlias?: boolean;
}): TargetOperationalProfileResolution {
  const role = normalizeRole(params.targetRole);
  if (!role) {
    return {
      valid: false,
      normalizedProfile: null,
      shouldClearProfile: false,
      code: "INVALID_ROLE",
      reason: "Rôle cible manquant ou invalide."
    };
  }

  const existingInfo = extractRawOperationalProfileFromRecord(params.existingRecord);
  const explicitStr =
    typeof params.explicitRawProfile === "string"
      ? params.explicitRawProfile.trim()
      : params.explicitRawProfile === null || params.explicitRawProfile === undefined
        ? ""
        : String(params.explicitRawProfile).trim();

  // Case 1: TELLER roles -> strictly "teller"
  if (TELLER_ROLES.has(role)) {
    const candidate =
      params.hasExplicitProfileInput && explicitStr
        ? params.explicitRawProfile
        : !params.roleChanged && existingInfo.hasValue
          ? existingInfo.rawValue
          : "teller";
    const compat = validateRoleOperationalProfileCompatibility(role, candidate, {
      allowLegacyBarberAlias: false,
      allowMissingForExecutiveOrOversight: true
    });
    if (!compat.valid) {
      return {
        valid: false,
        normalizedProfile: null,
        shouldClearProfile: false,
        code: compat.code,
        reason: compat.reason
      };
    }
    return {
      valid: true,
      normalizedProfile: "teller",
      shouldClearProfile: false
    };
  }

  // Case 2: EMPLOYEE -> strictly "vendeur" or "polyvalent"
  if (COMMERCIAL_EMPLOYEE_ROLES.has(role)) {
    const candidate = params.hasExplicitProfileInput
      ? params.explicitRawProfile
      : !params.roleChanged && existingInfo.hasValue
        ? existingInfo.rawValue
        : undefined;
    const compat = validateRoleOperationalProfileCompatibility(role, candidate, {
      allowLegacyBarberAlias: Boolean(params.allowLegacyBarberAlias),
      allowMissingForExecutiveOrOversight: true
    });
    if (!compat.valid) {
      return {
        valid: false,
        normalizedProfile: null,
        shouldClearProfile: false,
        code: compat.code,
        reason: compat.reason
      };
    }
    return {
      valid: true,
      normalizedProfile: compat.normalizedProfile,
      shouldClearProfile: false
    };
  }

  // Case 3: Executive / Oversight / Accounting / Audit roles -> NO operational_profile allowed
  if (params.hasExplicitProfileInput && explicitStr) {
    const compat = validateRoleOperationalProfileCompatibility(role, params.explicitRawProfile, {
      allowLegacyBarberAlias: false,
      allowMissingForExecutiveOrOversight: true
    });
    if (!compat.valid) {
      return {
        valid: false,
        normalizedProfile: null,
        shouldClearProfile: false,
        code: compat.code,
        reason: compat.reason
      };
    }
  }

  return {
    valid: true,
    normalizedProfile: null,
    shouldClearProfile: true
  };
}

/**
 * Returns the tenant roles assignable by the given actor role for UI dropdowns.
 */
export function getAssignableRolesForActor(
  actorRole: unknown,
  actorIsSuperAdmin = false
): string[] {
  const norm = normalizeRole(actorRole) || "EMPLOYEE";
  const isSuper = actorIsSuperAdmin || norm === "SUPER_ADMIN";

  const orderedRoles = [
    "EMPLOYEE",
    "JUNIOR_TELLER",
    "SENIOR_TELLER",
    "HEAD_TELLER",
    "MASTER_HEAD_TELLER",
    "ACCOUNTANT",
    "AUDITOR",
    "SUPERVISOR",
    "MANAGER",
    "ADMIN",
    "OWNER"
  ];

  if (isSuper || norm === "OWNER") {
    return orderedRoles;
  }
  if (norm === "ADMIN") {
    return orderedRoles.filter((r) => r !== "OWNER");
  }
  if (norm === "MANAGER") {
    return orderedRoles.filter((r) => !MANAGER_FORBIDDEN_TARGET_ROLES.has(r));
  }
  return [];
}

export interface IdentityDivergence {
  code:
    | "EMAIL_MISMATCH"
    | "ROLE_MISMATCH"
    | "OPERATIONAL_PROFILE_MISMATCH"
    | "BRANCH_MISMATCH"
    | "DEPARTMENT_MISMATCH"
    | "CLAIMS_MISMATCH"
    | "IDENTITY_VERSION_DRIFT"
    | "STALE_PENDING_INVITATION"
    | "INELIGIBLE_TILL_ASSIGNMENT"
    | "PENDING_OR_FAILED_SYNC_STATE";
  severity: "HIGH" | "MEDIUM" | "CRITICAL";
  field: string;
  details: string;
  sources: Record<string, unknown>;
}

/**
 * Detects inconsistencies across Firebase Auth, users/{uid}, employees/{id},
 * memberships/{biz}_{uid}, active invitations, Custom Claims, and cash_tills.
 */
export function detectIdentityDivergences(input: {
  authEmail?: string | null;
  authClaims?: Record<string, any> | null;
  userDoc?: Record<string, any> | null;
  employeeDoc?: Record<string, any> | null;
  membershipDoc?: Record<string, any> | null;
  pendingInvitations?: Array<Record<string, any>>;
  assignedTills?: Array<Record<string, any>>;
}): IdentityDivergence[] {
  const divergences: IdentityDivergence[] = [];
  const normEmail = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim().toLowerCase() : null;
  const normStr = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim() : null;

  const emails = {
    auth: normEmail(input.authEmail),
    user: normEmail(input.userDoc?.normalizedEmail || input.userDoc?.email),
    employee: normEmail(input.employeeDoc?.normalizedEmail || input.employeeDoc?.email),
    membership: normEmail(input.membershipDoc?.normalizedEmail || input.membershipDoc?.email)
  };
  const presentEmails = Array.from(
    new Set(Object.values(emails).filter((e): e is string => Boolean(e)))
  );
  if (presentEmails.length > 1) {
    divergences.push({
      code: "EMAIL_MISMATCH",
      severity: "CRITICAL",
      field: "email",
      details: `Divergence d'adresse email détectée entre les sources (${presentEmails.join(" vs ")}).`,
      sources: emails
    });
  }

  const roles = {
    membership: normalizeRole(input.membershipDoc?.role),
    user: normalizeRole(input.userDoc?.role),
    employee: normalizeRole(input.employeeDoc?.role),
    claims: normalizeRole(input.authClaims?.role)
  };
  const nonEmptyRoles = Array.from(
    new Set(
      [roles.membership, roles.user, roles.employee].filter(
        (r): r is string => Boolean(r) && r !== "UNASSIGNED"
      )
    )
  );
  if (nonEmptyRoles.length > 1) {
    divergences.push({
      code: "ROLE_MISMATCH",
      severity: "CRITICAL",
      field: "role",
      details: `Divergence de rôle entre membership/users/employees (${nonEmptyRoles.join(" vs ")}).`,
      sources: roles
    });
  }

  const authoritativeRole = roles.membership || roles.employee || roles.user;
  if (
    authoritativeRole &&
    authoritativeRole !== "UNASSIGNED" &&
    input.authClaims &&
    roles.claims &&
    roles.claims !== authoritativeRole &&
    roles.claims !== "SUPER_ADMIN"
  ) {
    divergences.push({
      code: "CLAIMS_MISMATCH",
      severity: "HIGH",
      field: "customClaims.role",
      details: `Custom Claim role (${roles.claims}) différent du rôle autoritaire (${authoritativeRole}).`,
      sources: { claims: roles.claims, authoritativeRole }
    });
  }

  // Operational profile consistency
  const profiles = {
    membership: extractRawOperationalProfileFromRecord(input.membershipDoc).rawValue ?? null,
    user: extractRawOperationalProfileFromRecord(input.userDoc).rawValue ?? null,
    employee: extractRawOperationalProfileFromRecord(input.employeeDoc).rawValue ?? null
  };
  const profileSet = new Set(
    Object.values(profiles).map((v) => (v ? String(v).trim().toLowerCase() : ""))
  );
  if (
    (input.membershipDoc || input.userDoc) &&
    input.employeeDoc &&
    profileSet.size > 1
  ) {
    divergences.push({
      code: "OPERATIONAL_PROFILE_MISMATCH",
      severity: "HIGH",
      field: "operational_profile",
      details: "Profil opérationnel incohérent entre membership, users et employees.",
      sources: profiles
    });
  }

  // Check if non-teller role still holds a residual operational_profile
  if (
    authoritativeRole &&
    !TELLER_ROLES.has(authoritativeRole) &&
    !COMMERCIAL_EMPLOYEE_ROLES.has(authoritativeRole)
  ) {
    const residual = [profiles.membership, profiles.user, profiles.employee].find(Boolean);
    if (residual) {
      divergences.push({
        code: "OPERATIONAL_PROFILE_MISMATCH",
        severity: "HIGH",
        field: "operational_profile",
        details: `Le rôle ${authoritativeRole} ne doit pas conserver un profil opérationnel résiduel (${String(residual)}).`,
        sources: { authoritativeRole, ...profiles }
      });
    }
  }

  // Branch & Department consistency
  const branches = {
    membership: normStr(input.membershipDoc?.branchId || input.membershipDoc?.branch_id),
    user: normStr(input.userDoc?.branchId || input.userDoc?.branch_id),
    employee: normStr(input.employeeDoc?.branchId || input.employeeDoc?.branch_id)
  };
  const branchSet = Array.from(
    new Set(Object.values(branches).filter((b): b is string => Boolean(b)))
  );
  if (branchSet.length > 1) {
    divergences.push({
      code: "BRANCH_MISMATCH",
      severity: "MEDIUM",
      field: "branchId",
      details: `Succursale incohérente entre les collections (${branchSet.join(" vs ")}).`,
      sources: branches
    });
  }

  const depts = {
    membership: normStr(input.membershipDoc?.departmentId || input.membershipDoc?.department_id),
    user: normStr(input.userDoc?.departmentId || input.userDoc?.department_id),
    employee: normStr(input.employeeDoc?.departmentId || input.employeeDoc?.department_id)
  };
  const deptSet = Array.from(
    new Set(Object.values(depts).filter((d): d is string => Boolean(d)))
  );
  if (deptSet.length > 1) {
    divergences.push({
      code: "DEPARTMENT_MISMATCH",
      severity: "MEDIUM",
      field: "departmentId",
      details: `Département incohérent entre les collections (${deptSet.join(" vs ")}).`,
      sources: depts
    });
  }

  // IdentityVersion drift
  const versions = [
    input.membershipDoc?.identityVersion,
    input.userDoc?.identityVersion,
    input.employeeDoc?.identityVersion
  ].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const maxVersion = versions.length > 0 ? Math.max(...versions) : 0;
  if (versions.length > 1 && new Set(versions).size > 1) {
    divergences.push({
      code: "IDENTITY_VERSION_DRIFT",
      severity: "MEDIUM",
      field: "identityVersion",
      details: `Versions d'identité désynchronisées (${versions.join(" vs ")}).`,
      sources: {
        membership: input.membershipDoc?.identityVersion ?? null,
        user: input.userDoc?.identityVersion ?? null,
        employee: input.employeeDoc?.identityVersion ?? null
      }
    });
  }

  // Stale pending invitations (wrong email, wrong role, older version, or lingering on active user)
  const isUserActive =
    String(input.membershipDoc?.status || "").toUpperCase() === "ACTIVE" ||
    String(input.userDoc?.account_status || input.userDoc?.accountStatus || "").toUpperCase() === "ACTIVE";
  const authoritativeEmail = emails.membership || emails.user || emails.employee || emails.auth;

  for (const inv of input.pendingInvitations || []) {
    const invEmail = normEmail(inv.normalizedEmail || inv.email);
    const invRole = normalizeRole(inv.role);
    const invVersion = typeof inv.identityVersion === "number" ? inv.identityVersion : 0;
    const invProfile = extractRawOperationalProfileFromRecord(inv).rawValue ?? null;
    const expectedProfile = profiles.membership || profiles.employee || profiles.user || null;

    if (
      (authoritativeEmail && invEmail && invEmail !== authoritativeEmail) ||
      (authoritativeRole && invRole && invRole !== authoritativeRole) ||
      (maxVersion > 0 && invVersion > 0 && invVersion < maxVersion) ||
      (String(invProfile || "").toLowerCase() !== String(expectedProfile || "").toLowerCase()) ||
      (isUserActive && String(inv.status || "").toUpperCase() === "PENDING" && !inv.replacesInvitationId)
    ) {
      divergences.push({
        code: "STALE_PENDING_INVITATION",
        severity: "CRITICAL",
        field: `invitations/${inv.id || "unknown"}`,
        details: `Invitation en attente [${inv.id}] obsolète ou incohérente (email=${invEmail}, role=${invRole}, v=${invVersion}).`,
        sources: {
          invitationId: inv.id,
          invEmail,
          invRole,
          invVersion,
          authoritativeEmail,
          authoritativeRole,
          maxVersion
        }
      });
    }
  }

  // Ineligible till assignments when user is no longer a TELLER
  if (authoritativeRole && !isTellerRole(authoritativeRole) && (input.assignedTills || []).length > 0) {
    divergences.push({
      code: "INELIGIBLE_TILL_ASSIGNMENT",
      severity: "CRITICAL",
      field: "cash_tills",
      details: `${input.assignedTills!.length} caisse(s) encore affectée(s) à un rôle non-caissier (${authoritativeRole}).`,
      sources: {
        authoritativeRole,
        tillIds: input.assignedTills!.map((t) => t.id)
      }
    });
  }

  // Explicit sync state flags
  const syncStates = [
    input.membershipDoc?.identitySyncState,
    input.userDoc?.identitySyncState,
    input.employeeDoc?.identitySyncState
  ].filter(Boolean);
  if (
    syncStates.some((s) => s === "FAILED" || s === "REQUIRES_RECONCILIATION" || s === "SYNCING")
  ) {
    divergences.push({
      code: "PENDING_OR_FAILED_SYNC_STATE",
      severity: "HIGH",
      field: "identitySyncState",
      details: `État de synchronisation non finalisé détecté (${syncStates.join(", ")}).`,
      sources: {
        membership: input.membershipDoc?.identitySyncState ?? null,
        user: input.userDoc?.identitySyncState ?? null,
        employee: input.employeeDoc?.identitySyncState ?? null
      }
    });
  }

  return divergences;
}
