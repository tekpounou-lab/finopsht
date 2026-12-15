import {
  AuthenticatedUser,
  isInvalidTenantId
} from "../../../modules/workflow/approval/serverAuthMiddleware";
import {
  canApproveInternalTransferRole,
  canOperateCashTill,
  canRecordCommercialSales,
  canSuperviseTillLifecycleRole,
  isBranchScopedTellerRole,
  isKnownSystemRole,
  normalizeRole
} from "../../rbac/operationalProfilePolicy";
import {
  canDecideExpenseClaimRole,
  canManageWorkspaceSettingsRole,
  canSubmitExpenseClaimRole
} from "../../workspace/workspaceSettingsPolicy";
import { FinopsException } from "../../../modules/runtime/FinopsException";

export type FinancialOperationType =
  | "LEDGER_READ"
  | "LEDGER_WRITE"
  | "LEDGER_REVERSE"
  | "TRANSFER_REQUEST"
  | "TRANSFER_APPROVE"
  | "TRANSFER_REJECT"
  | "CASH_OPERATE"
  | "TILL_CLOSURE"
  | "TILL_REOPEN"
  | "WORKSPACE_COMMERCIAL_SALE"
  | "WORKSPACE_EXPENSE_CLAIM"
  | "WORKSPACE_EXPENSE_DECISION"
  | "WORKSPACE_SETTINGS_WRITE"
  | "PAYROLL_TAX_POLICY_WRITE";

export interface FinancialAuthorizationRequest {
  actor: AuthenticatedUser | null | undefined;
  actorStatus?: string;
  operation: FinancialOperationType;
  targetBusinessId: string;
  targetBranchId?: string;
  initiatorUid?: string;
  requireMakerChecker?: boolean;
  operationalProfile?: unknown;
  claimedRole?: unknown;
  claimedBusinessId?: unknown;
}

export interface FinancialAuthorizationResult {
  authorized: true;
  uid: string;
  role: string;
  businessId: string;
  isSuperAdmin: boolean;
}

const INACTIVE_ACTOR_STATUSES = new Set([
  "SUSPENDED",
  "DISABLED",
  "INACTIVE",
  "REVOKED",
  "BLOCKED",
  "TERMINATED"
]);

const LEDGER_WRITE_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "OWNER_ADMIN",
  "MANAGER",
  "ACCOUNTANT"
]);

const LEDGER_REVERSE_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "OWNER_ADMIN",
  "ACCOUNTANT"
]);

const TRANSFER_REQUEST_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "OWNER_ADMIN",
  "MANAGER",
  "MASTER_HEAD_TELLER",
  "HEAD_TELLER",
  "SENIOR_TELLER",
  "JUNIOR_TELLER",
  "TELLER"
]);

const CLOSURE_ALLOWED_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "OWNER_ADMIN",
  "MANAGER",
  "MASTER_HEAD_TELLER",
  "HEAD_TELLER",
  "SENIOR_TELLER",
  "JUNIOR_TELLER",
  "TELLER"
]);

const BRANCH_SCOPED_ROLES = new Set([
  "MANAGER",
  "SUPERVISOR",
  "HEAD_TELLER",
  "SENIOR_TELLER",
  "JUNIOR_TELLER",
  "TELLER"
]);

/**
 * FINOPS ERP — P0-1 Module A: Shared Backend Financial Authorization Service.
 * Reuses existing FINOPS RBAC policies (operationalProfilePolicy & serverAuthMiddleware)
 * without duplicating or weakening role matrices.
 */
export class BackendAuthorizationService {
  public static authorize(
    req: FinancialAuthorizationRequest
  ): FinancialAuthorizationResult {
    const actor = req.actor;
    if (!actor || !actor.uid || typeof actor.uid !== "string" || !actor.uid.trim()) {
      throw new FinopsException("UNAUTHENTICATED", "Authentification serveur requise.");
    }

    const normalizedActorStatus = String(req.actorStatus || "ACTIVE")
      .trim()
      .toUpperCase();
    if (INACTIVE_ACTOR_STATUSES.has(normalizedActorStatus)) {
      throw new FinopsException(
        "USER_INACTIVE",
        `Le compte utilisateur [${actor.uid}] est inactif ou révoqué (${normalizedActorStatus}).`
      );
    }

    const role = actor.isSuperAdmin
      ? "SUPER_ADMIN"
      : normalizeRole(actor.role) || "";
    if (!role || (!actor.isSuperAdmin && !isKnownSystemRole(role))) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Rôle système inconnu ou non autorisé [${String(actor.role || "")}].`
      );
    }

    // Reject client-supplied privilege escalation attempts
    if (req.claimedRole !== undefined && req.claimedRole !== null && String(req.claimedRole).trim() !== "") {
      const claimed = normalizeRole(req.claimedRole);
      if (claimed && claimed !== role) {
        throw new FinopsException(
          "PRIVILEGE_ESCALATION_DETECTED",
          "Le rôle revendiqué par le client ne correspond pas au rôle vérifié côté serveur."
        );
      }
    }

    if (isInvalidTenantId(req.targetBusinessId)) {
      throw new FinopsException(
        "INVALID_TENANT",
        "Identifiant d'entreprise cible invalide."
      );
    }

    if (
      req.claimedBusinessId !== undefined &&
      req.claimedBusinessId !== null &&
      String(req.claimedBusinessId).trim() !== "" &&
      String(req.claimedBusinessId).trim() !== req.targetBusinessId
    ) {
      throw new FinopsException(
        "TENANT_ISOLATION_VIOLATION",
        "Incohérence de tenant entre le contexte client et la cible."
      );
    }

    if (!actor.isSuperAdmin) {
      if (
        isInvalidTenantId(actor.business_id) ||
        actor.business_id.trim() !== req.targetBusinessId.trim()
      ) {
        throw new FinopsException(
          "FORBIDDEN_TENANT_ACCESS",
          "Accès inter-tenant strictement interdit."
        );
      }
    }

    // AUDITOR is strictly read-only across all financial operations
    if (role === "AUDITOR" && req.operation !== "LEDGER_READ") {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        "Le rôle AUDITOR est strictement en lecture seule."
      );
    }

    // Operation-specific RBAC enforcement
    if (!actor.isSuperAdmin) {
      this.assertOperationAllowed(role, req.operation, req.operationalProfile);
      this.assertBranchScope(actor, role, req.operation, req.targetBranchId);
    }

    // Maker-Checker separation (cannot self-approve even if role is privileged)
    if (req.requireMakerChecker) {
      if (!req.initiatorUid || !req.initiatorUid.trim()) {
        throw new FinopsException(
          "MAKER_CHECKER_MISSING_INITIATOR",
          "L'identifiant de l'initiateur est requis pour la séparation Maker-Checker."
        );
      }
      if (req.initiatorUid.trim() === actor.uid.trim()) {
        throw new FinopsException(
          "MAKER_CHECKER_VIOLATION",
          "Séparation Maker-Checker : l'initiateur ne peut pas approuver ou valider sa propre opération."
        );
      }
    }

    return {
      authorized: true,
      uid: actor.uid.trim(),
      role,
      businessId: req.targetBusinessId.trim(),
      isSuperAdmin: Boolean(actor.isSuperAdmin)
    };
  }

  private static assertOperationAllowed(
    role: string,
    operation: FinancialOperationType,
    operationalProfile?: unknown
  ): void {
    switch (operation) {
      case "LEDGER_READ":
        return;
      case "LEDGER_WRITE":
        if (!LEDGER_WRITE_ROLES.has(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à créer une écriture comptable.`
          );
        }
        return;
      case "LEDGER_REVERSE":
        if (!LEDGER_REVERSE_ROLES.has(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à contrepasser une écriture comptable.`
          );
        }
        return;
      case "TRANSFER_REQUEST":
        if (!TRANSFER_REQUEST_ROLES.has(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à initier un transfert interne.`
          );
        }
        return;
      case "TRANSFER_APPROVE":
      case "TRANSFER_REJECT":
        // Enforces FINOPS P2 Policy: MASTER_HEAD_TELLER, HEAD_TELLER & all tellers DENIED
        if (!canApproveInternalTransferRole(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à approuver ou rejeter un transfert interne.`
          );
        }
        return;
      case "CASH_OPERATE":
        if (!canOperateCashTill(role, operationalProfile).allowed) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à opérer une caisse.`
          );
        }
        return;
      case "TILL_CLOSURE":
        if (!CLOSURE_ALLOWED_ROLES.has(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à clôturer une caisse.`
          );
        }
        return;
      case "TILL_REOPEN":
        if (!canSuperviseTillLifecycleRole(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à réouvrir une caisse.`
          );
        }
        return;
      case "WORKSPACE_COMMERCIAL_SALE": {
        const decision = canRecordCommercialSales(role, operationalProfile, {
          allowLegacyBarberAlias: true,
          allowExecutiveRoleBypass: true
        });
        if (!decision.allowed) {
          throw new FinopsException(
            decision.code || "FORBIDDEN_ROLE",
            decision.reason || `Le rôle [${role}] n'est pas autorisé à saisir une opération commerciale.`
          );
        }
        return;
      }
      case "WORKSPACE_EXPENSE_CLAIM":
        if (!canSubmitExpenseClaimRole(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à déclarer une note de frais.`
          );
        }
        return;
      case "WORKSPACE_EXPENSE_DECISION":
        if (!canDecideExpenseClaimRole(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à approuver, rejeter ou comptabiliser une note de frais.`
          );
        }
        return;
      case "WORKSPACE_SETTINGS_WRITE":
        if (!canManageWorkspaceSettingsRole(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à modifier les paramètres de l'espace collaborateur.`
          );
        }
        return;
      case "PAYROLL_TAX_POLICY_WRITE":
        if (!["OWNER", "OWNER_ADMIN", "ADMIN"].includes(role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Le rôle [${role}] n'est pas autorisé à modifier la politique fiscale de paie.`
          );
        }
        return;
    }
  }

  private static assertBranchScope(
    actor: AuthenticatedUser,
    role: string,
    operation: FinancialOperationType,
    targetBranchId?: string
  ): void {
    const businessLevelOps = new Set<FinancialOperationType>([
      "LEDGER_READ",
      "PAYROLL_TAX_POLICY_WRITE"
    ]);
    const requiresBranch =
      !businessLevelOps.has(operation) &&
      (BRANCH_SCOPED_ROLES.has(role) || isBranchScopedTellerRole(role));
    if (!requiresBranch) {
      return;
    }
    // Company-wide MANAGER without assigned branch_id on workspace settings/expenses can manage tenant-wide scope
    if (
      (operation === "WORKSPACE_EXPENSE_DECISION" ||
        operation === "WORKSPACE_EXPENSE_CLAIM" ||
        operation === "WORKSPACE_SETTINGS_WRITE") &&
      role === "MANAGER" &&
      !(actor.branch_id || actor.branchId || "").trim()
    ) {
      return;
    }
    if (!targetBranchId || !targetBranchId.trim()) {
      throw new FinopsException(
        "MISSING_BRANCH_SCOPE",
        `L'identifiant de succursale cible est obligatoire pour le rôle [${role}].`
      );
    }
    const actorBranch = (actor.branch_id || actor.branchId || "").trim();
    if (!actorBranch || actorBranch !== targetBranchId.trim()) {
      throw new FinopsException(
        "FORBIDDEN_BRANCH_ACCESS",
        `Accès refusé : la succursale [${targetBranchId}] est hors du périmètre de l'utilisateur.`
      );
    }
  }
}
