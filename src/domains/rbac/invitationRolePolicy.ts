import {
  validateRoleOperationalProfileCompatibility,
  ProfileCompatibilityResult
} from "./operationalProfilePolicy";

/**
 * FINOPS ERP — SINGLE SOURCE OF TRUTH: INVITATION ROLE POLICY
 *
 * Explicit Business Decision on SUPERVISOR:
 * - SUPERVISOR is a valid internal oversight Role in `src/types.ts`, but is
 *   EXPLICITLY NON-ASSIGNABLE via ordinary invitation (reserved for direct
 *   internal promotion/role management by OWNER/ADMIN).
 * - SUPER_ADMIN is NEVER assignable via invitation.
 * - MANAGER may invite MANAGER and lower assignable roles, but may NEVER
 *   invite OWNER or ADMIN.
 */

export const ASSIGNABLE_INVITE_ROLES = new Set<string>([
  "EMPLOYEE",
  "JUNIOR_TELLER",
  "SENIOR_TELLER",
  "HEAD_TELLER",
  "MASTER_HEAD_TELLER",
  "TELLER",
  "ACCOUNTANT",
  "AUDITOR",
  "MANAGER",
  "ADMIN",
  "OWNER"
]);

export const INVITE_SENDER_ROLES = new Set<string>([
  "OWNER",
  "ADMIN",
  "MANAGER",
  "SUPER_ADMIN"
]);

export const MANAGER_RESTRICTED_TARGET_ROLES = new Set<string>([
  "OWNER",
  "ADMIN"
]);

export const NON_ASSIGNABLE_INVITE_ROLES_POLICY: Record<string, string> = {
  SUPER_ADMIN: "NEVER_ASSIGNABLE_VIA_INVITATION",
  SUPERVISOR: "RESERVED_INTERNAL_ROLE_PROMOTION_ONLY",
  DIRECTOR: "RESERVED_INTERNAL_ROLE_PROMOTION_ONLY",
  HR_MANAGER: "RESERVED_INTERNAL_ROLE_PROMOTION_ONLY",
  PAYROLL_MANAGER: "RESERVED_INTERNAL_ROLE_PROMOTION_ONLY",
  TEAM_LEADER: "RESERVED_INTERNAL_ROLE_PROMOTION_ONLY",
  CFO: "RESERVED_INTERNAL_ROLE_PROMOTION_ONLY",
  UNASSIGNED: "NOT_AN_ASSIGNABLE_ROLE",
  GUEST: "NOT_AN_ASSIGNABLE_ROLE"
};

export interface InviteRoleAssignmentValidationInput {
  senderRole?: unknown;
  senderIsSuperAdmin?: boolean;
  targetRole?: unknown;
  operationalProfile?: unknown;
  allowLegacyBarberAlias?: boolean;
  skipSenderCheck?: boolean;
}

export type InviteRoleAssignmentValidationResult =
  | {
      valid: true;
      targetRole: string;
      senderRole: string;
      normalizedProfile: ProfileCompatibilityResult["normalizedProfile"];
      code?:
        | "FORBIDDEN_ROLE"
        | "FORBIDDEN_ROLE_ASSIGNMENT"
        | NonNullable<ProfileCompatibilityResult["code"]>;
      reason?: string;
    }
  | {
      valid: false;
      targetRole?: string;
      senderRole?: string;
      normalizedProfile?: ProfileCompatibilityResult["normalizedProfile"];
      code:
        | "FORBIDDEN_ROLE"
        | "FORBIDDEN_ROLE_ASSIGNMENT"
        | NonNullable<ProfileCompatibilityResult["code"]>;
      reason: string;
    };

export function normalizeInviteRole(rawRole: unknown, fallback = ""): string {
  if (typeof rawRole !== "string") return fallback;
  const normalized = rawRole.trim().toUpperCase();
  return normalized || fallback;
}

export function validateInviteRoleAssignment(
  input: InviteRoleAssignmentValidationInput
): InviteRoleAssignmentValidationResult {
  const senderRole = normalizeInviteRole(input.senderRole, "");
  const senderIsSuperAdmin = Boolean(input.senderIsSuperAdmin);

  if (!input.skipSenderCheck) {
    if (!senderIsSuperAdmin && (!senderRole || !INVITE_SENDER_ROLES.has(senderRole))) {
      return {
        valid: false,
        code: "FORBIDDEN_ROLE",
        reason: "Your role is not authorized to send or authorize invitations."
      };
    }
  }

  const targetRole = normalizeInviteRole(input.targetRole, "EMPLOYEE");
  if (targetRole === "SUPER_ADMIN" || !ASSIGNABLE_INVITE_ROLES.has(targetRole)) {
    const policyReason = NON_ASSIGNABLE_INVITE_ROLES_POLICY[targetRole];
    return {
      valid: false,
      code: "FORBIDDEN_ROLE_ASSIGNMENT",
      reason: policyReason
        ? `Role "${targetRole}" cannot be assigned via invitation (${policyReason}).`
        : `Role "${targetRole}" is not in ASSIGNABLE_INVITE_ROLES.`
    };
  }

  if (
    !input.skipSenderCheck &&
    !senderIsSuperAdmin &&
    senderRole === "MANAGER" &&
    MANAGER_RESTRICTED_TARGET_ROLES.has(targetRole)
  ) {
    return {
      valid: false,
      code: "FORBIDDEN_ROLE_ASSIGNMENT",
      reason: "Managers cannot invite OWNER or ADMIN roles."
    };
  }

  const compat = validateRoleOperationalProfileCompatibility(targetRole, input.operationalProfile, {
    allowLegacyBarberAlias: Boolean(input.allowLegacyBarberAlias),
    allowMissingForExecutiveOrOversight: true
  });

  if (!compat.valid) {
    return {
      valid: false,
      code: compat.code,
      reason: compat.reason
    };
  }

  return {
    valid: true,
    targetRole,
    senderRole,
    normalizedProfile: compat.normalizedProfile
  };
}
