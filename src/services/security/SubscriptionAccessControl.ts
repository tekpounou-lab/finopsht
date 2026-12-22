import { PermissionService } from "../PermissionService";
import { SecurityAuditLogger } from "./SecurityAuditLogger";
import { LogSanitizer } from "./LogSanitizer";
import { auth } from "../../lib/firebase";

export interface AccessCheckResult {
  allowed: boolean;
  reason?: string;
  enforcedTenantId?: string;
}

export type SubscriptionScopeType = "tenant" | "self_uid" | "doc_id";

export interface SubscriptionAccessContext {
  collectionPath: string;
  scopeType: SubscriptionScopeType;
  businessId?: string | null;
  documentId?: string | null;
  ownerUid?: string | null;
  actorUid?: string | null;
  selfScopedPayroll?: SelfScopedSubscriptionContext | null;
}

export interface SelfScopedSubscriptionContext {
  /** Must be explicitly true to evaluate self-scoped payroll_records access */
  selfScoped: true;
  /** Verified linked employee ID belonging to the authenticated actor */
  actorEmployeeId: string;
  /** The exact employeeId equality filter bound on the Firestore query */
  queryEmployeeIdFilter: string;
  /** The exact business_id equality filter bound on the Firestore query */
  queryBusinessIdFilter: string;
  /** Optional explicit auth status for deterministic verification (defaults to Boolean(auth.currentUser)) */
  isAuthenticated?: boolean;
}

const TELLER_ROLES = new Set([
  "JUNIOR_TELLER",
  "SENIOR_TELLER",
  "HEAD_TELLER",
  "MASTER_HEAD_TELLER",
  "TELLER",
]);

const INVALID_ROLE_VALUES = new Set([
  "",
  "UNKNOWN",
  "GUEST",
  "NONE",
  "NULL",
  "UNDEFINED",
]);

const INVALID_ID_VALUES = new Set([
  "",
  "undefined",
  "null",
  "none",
  "ALL",
  "GLOBAL",
  "emp_default",
]);

function isValidIdentifier(value?: string | null): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !INVALID_ID_VALUES.has(trimmed);
}

// Mapping of collection names to fine-grained permission capabilities and fallback allowed roles
const COLLECTION_PERMISSIONS: Record<string, { capability: string; allowedRoles: string[] }> = {
  payroll_runs: { capability: "payroll.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] },
  payroll_records: { capability: "payroll.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] },
  emp_payroll_records: { capability: "payroll.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] },
  payroll_tax_brackets: { capability: "payroll.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] },
  ledger_transactions: { capability: "accounting.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "OWNER_ADMIN", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT", "AUDITOR"] },
  workspace_ledger_tx: { capability: "accounting.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] },
  emp_ledger_transactions: { capability: "accounting.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] },
  chart_of_accounts: { capability: "accounting.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] },
  fiscal_years: { capability: "accounting.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"] },
  security_audit_logs: { capability: "security.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO"] },
  forensic_audit_vault: { capability: "security.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO"] },
  system_snapshots: { capability: "observability.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "CFO"] },
  employees: { capability: "staff.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "EMPLOYEE"] },
  departments: { capability: "staff.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "EMPLOYEE"] },
  branches: { capability: "staff.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "EMPLOYEE"] },
  attendance_records: { capability: "attendance.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "ACCOUNTANT", "AUDITOR", "EMPLOYEE", "TELLER", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER"] },
  attendance_logs: { capability: "attendance.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "ACCOUNTANT", "AUDITOR", "EMPLOYEE", "TELLER", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER"] },
  attendance_justifications: { capability: "attendance.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "ACCOUNTANT", "AUDITOR", "EMPLOYEE", "TELLER", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER"] },
  employee_badges: { capability: "attendance.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "ACCOUNTANT", "AUDITOR", "EMPLOYEE", "TELLER", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER"] },
  attendance_shifts: { capability: "attendance.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "ACCOUNTANT", "AUDITOR", "EMPLOYEE", "TELLER", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER"] },
  work_shifts: { capability: "attendance.view", allowedRoles: ["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "SUPERVISOR", "ACCOUNTANT", "AUDITOR", "EMPLOYEE", "TELLER", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER"] },
};

export class SubscriptionAccessControl {
  /**
   * Pure, side-effect-free collection RBAC check used by React hooks before opening
   * Firestore listeners. Mirrors COLLECTION_PERMISSIONS without emitting false
   * ROLE_ESCALATION_BLOCKED audit events for roles intentionally lacking capability.
   */
  public static canSubscribeToCollection(
    collectionPath: string,
    userRole?: string | null
  ): boolean {
    const activeRole = userRole !== undefined ? userRole : PermissionService.getRole();
    const effectiveRole = String(activeRole || "").trim().toUpperCase();
    if (INVALID_ROLE_VALUES.has(effectiveRole)) {
      return false;
    }
    if (effectiveRole === "SUPER_ADMIN") {
      return true;
    }

    const primaryCollection = collectionPath.split("/")[0].split(":")[0];
    const rule = COLLECTION_PERMISSIONS[primaryCollection];
    if (!rule) {
      return true;
    }

    const serviceRole = String(PermissionService.getRole() || "").trim().toUpperCase();
    const hasCapability =
      serviceRole === effectiveRole && PermissionService.can(rule.capability);
    const isRoleAllowed = rule.allowedRoles.includes(effectiveRole);
    const hasModuleAccess =
      PermissionService.hasRoleModuleAccess(effectiveRole, primaryCollection) ||
      (primaryCollection === "ledger_transactions" &&
        (PermissionService.hasRoleModuleAccess(effectiveRole, "accounting") ||
          PermissionService.hasRoleModuleAccess(effectiveRole, "ledger"))) ||
      (primaryCollection === "payroll_records" &&
        PermissionService.hasRoleModuleAccess(effectiveRole, "payroll"));

    return hasCapability || isRoleAllowed || hasModuleAccess;
  }

  /**
   * Evaluates a typed, explicit subscription access context without guessing tenant IDs from composite keys.
   */
  public static evaluateSubscriptionWithContext(
    context: SubscriptionAccessContext,
    activeUserBusinessId?: string | null,
    userRole?: string | null
  ): AccessCheckResult {
    const activeRole = userRole !== undefined ? userRole : PermissionService.getRole();
    const isRoleUnresolved = userRole === undefined && !activeRole && Boolean(auth.currentUser);

    if (isRoleUnresolved) {
      return {
        allowed: true,
        enforcedTenantId: context.businessId || activeUserBusinessId || "GLOBAL"
      };
    }

    const effectiveRole = String(activeRole || "").trim().toUpperCase();
    const isSuperAdmin = effectiveRole === "SUPER_ADMIN";

    if (INVALID_ROLE_VALUES.has(effectiveRole)) {
      const denialMsg = `Access denied to collection "${context.collectionPath}": missing or invalid role.`;
      return {
        allowed: false,
        reason: denialMsg,
        enforcedTenantId: activeUserBusinessId || context.businessId || "GLOBAL"
      };
    }

    const effectiveActorUid = context.actorUid !== undefined ? context.actorUid : auth.currentUser?.uid || null;

    // 1. Self-UID scoped subscriptions (user_preferences, user_invitations_norm): validate UID, NEVER compare UID to businessId
    if (context.scopeType === "self_uid") {
      if (!isValidIdentifier(context.ownerUid)) {
        return {
          allowed: false,
          reason: `Access denied to self-scoped collection "${context.collectionPath}": missing or invalid ownerUid.`,
          enforcedTenantId: activeUserBusinessId || "GLOBAL"
        };
      }
      if (!isSuperAdmin && (!isValidIdentifier(effectiveActorUid) || context.ownerUid !== effectiveActorUid)) {
        const violationMsg = `Cross-user self-scoped subscription blocked on "${context.collectionPath}": actor "${LogSanitizer.maskUid(effectiveActorUid)}" attempted accessing UID "${LogSanitizer.maskUid(context.ownerUid)}".`;
        SecurityAuditLogger.log({
          eventType: "ISOLATION_VIOLATION_BLOCKED",
          business_id: activeUserBusinessId || "GLOBAL",
          collection_name: context.collectionPath,
          actor_uid: effectiveActorUid,
          actor_role: effectiveRole,
          status: "BLOCKED",
          reason: violationMsg
        }).catch(() => {});
        return {
          allowed: false,
          reason: violationMsg,
          enforcedTenantId: activeUserBusinessId || "GLOBAL"
        };
      }
      return {
        allowed: true,
        enforcedTenantId: activeUserBusinessId || "GLOBAL"
      };
    }

    // 2. Document-ID scoped subscriptions (employee_doc, membership_doc): validate documentId, tenant businessId, and ownerUid separately
    if (context.scopeType === "doc_id") {
      if (!isValidIdentifier(context.documentId)) {
        return {
          allowed: false,
          reason: `Access denied to document subscription "${context.collectionPath}": missing or invalid documentId.`,
          enforcedTenantId: activeUserBusinessId || "GLOBAL"
        };
      }
      if (!isSuperAdmin) {
        if (!isValidIdentifier(context.businessId) || !isValidIdentifier(activeUserBusinessId)) {
          return {
            allowed: false,
            reason: `Access denied to document subscription "${context.collectionPath}": missing tenant context.`,
            enforcedTenantId: activeUserBusinessId || "GLOBAL"
          };
        }
        if (context.businessId !== activeUserBusinessId) {
          const violationMsg = `Cross-tenant document subscription blocked: user in tenant "${LogSanitizer.maskBusinessId(activeUserBusinessId)}" attempted subscribing to tenant "${LogSanitizer.maskBusinessId(context.businessId)}" on "${context.collectionPath}/${LogSanitizer.sanitizeString(String(context.documentId))}".`;
          SecurityAuditLogger.log({
            eventType: "ISOLATION_VIOLATION_BLOCKED",
            business_id: activeUserBusinessId,
            target_business_id: context.businessId,
            collection_name: context.collectionPath,
            actor_uid: effectiveActorUid,
            actor_role: effectiveRole,
            status: "BLOCKED",
            reason: violationMsg
          }).catch(() => {});
          return {
            allowed: false,
            reason: violationMsg,
            enforcedTenantId: activeUserBusinessId
          };
        }
        if (context.ownerUid !== undefined && context.ownerUid !== null) {
          if (!isValidIdentifier(effectiveActorUid) || context.ownerUid !== effectiveActorUid) {
            const violationMsg = `Cross-user membership/document subscription blocked on "${context.collectionPath}": actor "${LogSanitizer.maskUid(effectiveActorUid)}" attempted accessing UID "${LogSanitizer.maskUid(context.ownerUid)}".`;
            SecurityAuditLogger.log({
              eventType: "ISOLATION_VIOLATION_BLOCKED",
              business_id: activeUserBusinessId,
              collection_name: context.collectionPath,
              actor_uid: effectiveActorUid,
              actor_role: effectiveRole,
              status: "BLOCKED",
              reason: violationMsg
            }).catch(() => {});
            return {
              allowed: false,
              reason: violationMsg,
              enforcedTenantId: activeUserBusinessId
            };
          }
          if (
            context.collectionPath === "memberships" &&
            context.documentId !== `${context.businessId}_${context.ownerUid}`
          ) {
            return {
              allowed: false,
              reason: `Invalid membership documentId "${LogSanitizer.sanitizeString(String(context.documentId))}" for actor tenant/uid.`,
              enforcedTenantId: activeUserBusinessId
            };
          }
        }
      }
      return {
        allowed: true,
        enforcedTenantId: context.businessId || activeUserBusinessId || "GLOBAL"
      };
    }

    // 3. Standard tenant-scoped collection subscription
    return this.evaluateSubscription(
      context.collectionPath,
      context.businessId,
      activeUserBusinessId,
      userRole,
      context.selfScopedPayroll
    );
  }

  /**
   * Evaluates if the current user has permission to subscribe to a collection
   * and enforces strict multi-tenant isolation.
   */
  public static evaluateSubscription(
    collectionPath: string,
    requestedBusinessId?: string | null,
    activeUserBusinessId?: string | null,
    userRole?: string | null,
    scopeContext?: SelfScopedSubscriptionContext | null
  ): AccessCheckResult {
    const activeRole = userRole !== undefined ? userRole : PermissionService.getRole();
    const isRoleUnresolved = userRole === undefined && !activeRole && Boolean(auth.currentUser);

    // If role is still resolving during application bootstrap and user is authenticated, allow subscription
    if (isRoleUnresolved) {
      return {
        allowed: true,
        enforcedTenantId: requestedBusinessId || activeUserBusinessId || "GLOBAL"
      };
    }

    const effectiveRole = String(activeRole || "").trim().toUpperCase();
    const isSuperAdmin = effectiveRole === "SUPER_ADMIN";

    // Fail closed if role is missing, unknown, or invalid
    if (INVALID_ROLE_VALUES.has(effectiveRole)) {
      const denialMsg = `Access denied to collection "${collectionPath}": missing or invalid role.`;
      return {
        allowed: false,
        reason: denialMsg,
        enforcedTenantId: activeUserBusinessId || requestedBusinessId || "GLOBAL"
      };
    }

    // 1. Cross-tenant isolation validation
    if (requestedBusinessId && activeUserBusinessId && !isSuperAdmin) {
      if (
        requestedBusinessId !== "ALL" &&
        requestedBusinessId !== "GLOBAL" &&
        requestedBusinessId !== activeUserBusinessId
      ) {
        const violationMsg = `Cross-tenant subscription blocked: user in tenant "${LogSanitizer.maskBusinessId(activeUserBusinessId)}" attempted subscribing to tenant "${LogSanitizer.maskBusinessId(requestedBusinessId)}" on collection "${collectionPath}".`;
        
        SecurityAuditLogger.log({
          eventType: "ISOLATION_VIOLATION_BLOCKED",
          business_id: activeUserBusinessId,
          target_business_id: requestedBusinessId,
          collection_name: collectionPath,
          actor_uid: auth.currentUser?.uid,
          actor_role: effectiveRole,
          status: "BLOCKED",
          reason: violationMsg
        }).catch(() => {});

        return {
          allowed: false,
          reason: violationMsg,
          enforcedTenantId: activeUserBusinessId
        };
      }
    }

    // 2. Collection-level RBAC capability validation
    const primaryCollection = collectionPath.split("/")[0].split(":")[0];
    const rule = COLLECTION_PERMISSIONS[primaryCollection];

    if (rule && !isSuperAdmin) {
      const hasCapability = PermissionService.can(rule.capability);
      const isRoleAllowed = rule.allowedRoles.includes(effectiveRole);
      const hasModuleAccess = PermissionService.hasRoleModuleAccess(effectiveRole, primaryCollection) ||
        (primaryCollection === "ledger_transactions" && (PermissionService.hasRoleModuleAccess(effectiveRole, "accounting") || PermissionService.hasRoleModuleAccess(effectiveRole, "ledger"))) ||
        (primaryCollection === "payroll_records" && PermissionService.hasRoleModuleAccess(effectiveRole, "payroll"));

      if (!hasCapability && !isRoleAllowed && !hasModuleAccess) {
        // Explicit self-scoped personal payroll check (never trusts subscription key prefix alone)
        if (primaryCollection === "payroll_records" && scopeContext?.selfScoped === true) {
          const isAuth =
            scopeContext.isAuthenticated !== undefined
              ? scopeContext.isAuthenticated
              : Boolean(auth.currentUser);
          const hasOwnCapability =
            !TELLER_ROLES.has(effectiveRole) &&
            (PermissionService.can("payroll.view_own") ||
              (effectiveRole === "EMPLOYEE" && userRole !== undefined && PermissionService.getRole() === null));
          const hasValidActorEmp = isValidIdentifier(scopeContext.actorEmployeeId);
          const hasValidQueryEmp = isValidIdentifier(scopeContext.queryEmployeeIdFilter);
          const hasValidQueryBiz = isValidIdentifier(scopeContext.queryBusinessIdFilter);
          const empMatches =
            hasValidActorEmp &&
            hasValidQueryEmp &&
            scopeContext.queryEmployeeIdFilter.trim() === scopeContext.actorEmployeeId.trim();
          const bizMatchesRequested =
            hasValidQueryBiz &&
            isValidIdentifier(requestedBusinessId) &&
            scopeContext.queryBusinessIdFilter.trim() === String(requestedBusinessId).trim();
          const bizMatchesActive =
            !activeUserBusinessId ||
            scopeContext.queryBusinessIdFilter.trim() === String(activeUserBusinessId).trim();

          if (isAuth && hasOwnCapability && empMatches && bizMatchesRequested && bizMatchesActive) {
            return {
              allowed: true,
              enforcedTenantId: scopeContext.queryBusinessIdFilter.trim()
            };
          }
        }

        const denialMsg = `Access denied to collection "${primaryCollection}" for role "${effectiveRole}". Missing capability "${rule.capability}".`;
        
        SecurityAuditLogger.log({
          eventType: "ROLE_ESCALATION_BLOCKED",
          business_id: activeUserBusinessId || requestedBusinessId || "GLOBAL",
          collection_name: primaryCollection,
          actor_uid: auth.currentUser?.uid,
          actor_role: effectiveRole,
          status: "BLOCKED",
          reason: denialMsg
        }).catch(() => {});

        return {
          allowed: false,
          reason: denialMsg,
          enforcedTenantId: activeUserBusinessId || requestedBusinessId || "GLOBAL"
        };
      }
    }

    return {
      allowed: true,
      enforcedTenantId: isSuperAdmin ? requestedBusinessId || activeUserBusinessId || "GLOBAL" : activeUserBusinessId || requestedBusinessId || "GLOBAL"
    };
  }
}
