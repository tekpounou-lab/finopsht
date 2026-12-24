import crypto from "crypto";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { classifyFirebaseBackendError } from "../../../lib/firebaseErrorClassifier";
import { BackendAuthorizationService } from "../../accounting/security/BackendAuthorizationService";
import { AccountingValidator } from "../../accounting/security/AccountingValidator";
import { FinancialTransactionContext } from "../../accounting/security/FinancialTransactionContext";
import { CashAccountMapping } from "../validation/cashAccountMapping";
import {
  TELLER_ROLES,
  canApproveInternalTransferRole,
  canSuperviseTillLifecycleRole,
  isBranchScopedTellerRole,
  normalizeRole
} from "../../rbac/operationalProfilePolicy";
import {
  ServerProfileVerificationError,
  verifyServerEmployeeOperationalProfile
} from "../../rbac/serverEmployeeProfileVerifier";
import {
  CashTill,
  BranchSafe,
  TillSession,
  InternalTransfer,
  TellerTransaction,
  TillStatement,
  TillStatementSourceFilter,
  CashierAllowedOperation,
  TillOperationalContext,
  TillOperationalContextRecentTx,
  UnifiedCashierTransactionResult
} from "../../../types/cashManagement";
import { Employee, LedgerTransaction } from "../../../types";
import { TransactionTypeItem } from "../../../types/transactionTypes";
import {
  DEFAULT_SYSTEM_TRANSACTION_TYPES,
  TransactionMappingEngine
} from "../../../services/cash/transactionMappingEngine";
import {
  ACCOUNTING_PERIODS_COLLECTION,
  buildAccountingPeriodDocId,
  resolvePeriodKeyFromIsoDate
} from "../../accounting/services/AccountingPeriodService";
import { EmployeeCashEligibilityService } from "./EmployeeCashEligibilityService";
import { MAX_CLOSING_AMOUNT_CENTS } from "./TillSessionDomain";
import { getHaitiDateString } from "../../../utils/dateUtils";
import { computeTillLedgerBalance } from "./TillBalanceCalculator";
import { buildTillStatement, HAITI_TIMEZONE } from "./TillStatementService";

const CONTAINER_ADMIN_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "OWNER_ADMIN",
  "MANAGER",
  "MASTER_HEAD_TELLER",
  "HEAD_TELLER"
]);

/**
 * Authoritative server-side RBAC policy for Branch Safe administration (P0-1 / Gate TILL-02A).
 * Strictly limited to SUPER_ADMIN, OWNER, ADMIN, and branch-scoped MANAGER.
 * Explicitly excludes HEAD_TELLER, MASTER_HEAD_TELLER, and all other roles.
 */
export const SAFE_ADMIN_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MANAGER"
]);

const SAFE_BLOCKING_TRANSFER_STATUSES = new Set([
  "PENDING_APPROVAL",
  "PENDING",
  "PENDING_RECEIPT",
  "APPROVED",
  "IN_TRANSIT"
]);

const SAFE_MANAGER_INACTIVE_STATUSES = new Set([
  "INACTIVE",
  "SUSPENDED",
  "TERMINATED",
  "ARCHIVED",
  "DISABLED",
  "REVOKED"
]);

function assertSafeAdminRole(
  actor: AuthenticatedUser | null | undefined,
  targetBusinessId: string,
  targetBranchId?: string,
  claimedRole?: unknown,
  claimedBusinessId?: unknown
) {
  const auth = BackendAuthorizationService.authorize({
    actor,
    operation: "LEDGER_READ", // base auth + tenant + active + role + spoofing checks
    targetBusinessId,
    claimedRole,
    claimedBusinessId
  });
  if (auth.role === "AUDITOR") {
    throw new FinopsException("FORBIDDEN_ROLE", "Le rôle AUDITOR est strictement en lecture seule.");
  }
  if (TELLER_ROLES.has(auth.role) || (!auth.isSuperAdmin && !SAFE_ADMIN_ROLES.has(auth.role))) {
    throw new FinopsException(
      "FORBIDDEN_ROLE",
      `Le rôle [${auth.role}] n'est pas autorisé à gérer les coffres-forts.`
    );
  }
  if (!auth.isSuperAdmin && auth.role === "MANAGER") {
    if (!targetBranchId || !targetBranchId.trim()) {
      throw new FinopsException(
        "MISSING_BRANCH_SCOPE",
        "L'identifiant de succursale cible est obligatoire pour le rôle [MANAGER]."
      );
    }
    const actorBranch = (actor?.branch_id || actor?.branchId || "").trim();
    if (!actorBranch || actorBranch !== targetBranchId.trim()) {
      throw new FinopsException(
        "FORBIDDEN_BRANCH_ACCESS",
        `Accès refusé : la succursale [${targetBranchId}] est hors du périmètre du Manager.`
      );
    }
  }
  return auth;
}

async function validateSafeManagerInTx(params: {
  adminDb: any;
  transaction: any;
  businessId: string;
  branchId: string;
  managerId: string;
  actor: AuthenticatedUser | null | undefined;
  actorRole: string;
  isSuperAdmin: boolean;
}): Promise<{ id: string; name: string }> {
  const { adminDb, transaction, businessId, branchId, managerId, actor, actorRole, isSuperAdmin } = params;
  const empRef = adminDb.collection("employees").doc(managerId);
  const empSnap = await transaction.get(empRef);
  if (!empSnap || !empSnap.exists) {
    throw new FinopsException(
      "SAFE_MANAGER_NOT_FOUND",
      `Le responsable de coffre [${managerId}] est introuvable.`
    );
  }
  const employee = { id: managerId, ...empSnap.data() } as Employee & Record<string, any>;
  const empBiz = String(employee.business_id || employee.businessId || "").trim();
  if (!empBiz || empBiz !== businessId) {
    throw new FinopsException(
      "FORBIDDEN_TENANT_ACCESS",
      "Affectation refusée : le responsable de coffre appartient à une autre entreprise."
    );
  }
  const empStatus = String(employee.status || "ACTIVE").trim().toUpperCase();
  if (
    SAFE_MANAGER_INACTIVE_STATUSES.has(empStatus) ||
    employee.isActive === false ||
    employee.is_active === false ||
    employee.active === false ||
    employee.suspendedAt != null
  ) {
    throw new FinopsException(
      "SAFE_MANAGER_INACTIVE",
      `Affectation refusée : l'employé [${managerId}] est inactif (${empStatus}).`
    );
  }
  const empBranch = String(employee.branchId || employee.branch_id || "").trim();
  if (!empBranch) {
    throw new FinopsException(
      "MISSING_BRANCH_SCOPE",
      `Affectation refusée : le responsable [${managerId}] n'est rattaché à aucune succursale.`
    );
  }
  if (branchId && empBranch !== branchId) {
    throw new FinopsException(
      "FORBIDDEN_BRANCH_ACCESS",
      `Affectation refusée : le responsable [${managerId}] appartient à la succursale [${empBranch}] et non [${branchId}].`
    );
  }
  if (!isSuperAdmin && actorRole === "MANAGER") {
    const actorBranch = String(actor?.branch_id || actor?.branchId || "").trim();
    if (!actorBranch || empBranch !== actorBranch) {
      throw new FinopsException(
        "FORBIDDEN_BRANCH_ACCESS",
        `Affectation refusée : le responsable [${managerId}] est hors de la succursale du Manager.`
      );
    }
  }
  const resolvedName = String(employee.name || employee.displayName || managerId).trim();
  return { id: managerId, name: resolvedName };
}

function assertContainerAdminRole(actor: AuthenticatedUser | null | undefined, targetBusinessId: string, targetBranchId?: string, claimedRole?: unknown, claimedBusinessId?: unknown) {
  const auth = BackendAuthorizationService.authorize({
    actor,
    operation: "LEDGER_READ", // base auth + tenant + active + role + spoofing checks
    targetBusinessId,
    claimedRole,
    claimedBusinessId
  });
  if (auth.role === "AUDITOR") {
    throw new FinopsException("FORBIDDEN_ROLE", "Le rôle AUDITOR est strictement en lecture seule.");
  }
  if (!auth.isSuperAdmin && !CONTAINER_ADMIN_ROLES.has(auth.role)) {
    throw new FinopsException(
      "FORBIDDEN_ROLE",
      `Le rôle [${auth.role}] n'est pas autorisé à gérer les caisses ou coffres.`
    );
  }
  if (!auth.isSuperAdmin && (isBranchScopedTellerRole(auth.role) || auth.role === "MANAGER" || auth.role === "SUPERVISOR")) {
    if (!targetBranchId || !targetBranchId.trim()) {
      throw new FinopsException(
        "MISSING_BRANCH_SCOPE",
        `L'identifiant de succursale cible est obligatoire pour le rôle [${auth.role}].`
      );
    }
    const actorBranch = (actor?.branch_id || actor?.branchId || "").trim();
    if (!actorBranch || actorBranch !== targetBranchId.trim()) {
      throw new FinopsException(
        "FORBIDDEN_BRANCH_ACCESS",
        `Accès refusé : la succursale [${targetBranchId}] est hors du périmètre de l'utilisateur.`
      );
    }
  }
  return auth;
}

const TILL_READ_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "OWNER_ADMIN",
  "MANAGER",
  "ACCOUNTANT",
  "AUDITOR",
  "MASTER_HEAD_TELLER",
  "HEAD_TELLER",
  "SENIOR_TELLER",
  "JUNIOR_TELLER",
  "TELLER"
]);

function resolveCanonicalTellerKey(emp: Partial<Employee> & Record<string, any>, fallbackId: string): string {
  const candidates = [emp?.firebase_uid, emp?.uid, emp?.userId, emp?.id, fallbackId];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return fallbackId.trim();
}

function buildAssignmentLockId(
  businessId: string,
  canonicalTellerKey: string,
  currency: "HTG" | "USD"
): string {
  const cleanBiz = String(businessId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  const cleanTeller = String(canonicalTellerKey || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${cleanBiz}_${cleanTeller}_${currency}`;
}

interface ValidatedTellerAssignment {
  employee: Employee;
  canonicalTellerKey: string;
  lockRef: any;
}

async function validateTellerAssignmentInTx(params: {
  adminDb: any;
  transaction: any;
  businessId: string;
  branchId: string;
  currency: "HTG" | "USD";
  tellerId: string;
  tillId: string;
}): Promise<ValidatedTellerAssignment> {
  const { adminDb, transaction, businessId, branchId, currency, tellerId, tillId } = params;
  const empRef = adminDb.collection("employees").doc(tellerId);
  const empSnap = await transaction.get(empRef);
  if (!empSnap || !empSnap.exists) {
    throw new FinopsException(
      "TARGET_EMPLOYEE_NOT_FOUND",
      `L'employé [${tellerId}] est introuvable pour l'affectation de caisse.`
    );
  }
  const employee = { id: tellerId, ...empSnap.data() } as Employee;
  const empBiz = (employee.business_id || (employee as any).businessId || "").trim();
  if (!empBiz || empBiz !== businessId) {
    throw new FinopsException(
      "FORBIDDEN_TENANT_ACCESS",
      "Affectation refusée : cet employé appartient à une autre entreprise."
    );
  }

  const empBranch = (employee.branchId || (employee as any).branch_id || "").trim();
  if (branchId && empBranch && empBranch !== branchId) {
    throw new FinopsException(
      "FORBIDDEN_BRANCH_ACCESS",
      `Affectation refusée : l'employé appartient à la succursale [${empBranch}] et non [${branchId}].`
    );
  }

  const canonicalTellerKey = resolveCanonicalTellerKey(employee as any, tellerId);
  const lockId = buildAssignmentLockId(businessId, canonicalTellerKey, currency);
  const lockRef = adminDb.collection("till_assignment_locks").doc(lockId);
  const lockSnap = await transaction.get(lockRef);

  let existingTills: CashTill[] = [];
  const tillsCol = adminDb.collection("cash_tills");
  if (typeof tillsCol?.where === "function") {
    const q = tillsCol.where("business_id", "==", businessId);
    const snap = await transaction.get(q);
    if (snap && !snap.empty) {
      existingTills = snap.docs
        .map((d: any) => ({ id: d.id, ...d.data() } as CashTill))
        .filter((t: CashTill) => t.id !== tillId);
    }
  }

  // Atomic deterministic lock check (closes concurrent race window between two simultaneous assign requests)
  if (lockSnap?.exists) {
    const lockData = typeof lockSnap.data === "function" ? lockSnap.data() : lockSnap.data;
    const lockedTillId = String(lockData?.till_id || "").trim();
    if (lockedTillId && lockedTillId !== tillId) {
      let lockedTillStillActive = true;
      const fromQuery = existingTills.find((t) => t.id === lockedTillId);
      if (fromQuery) {
        const st = String(fromQuery.status || "").toUpperCase();
        lockedTillStillActive = st !== "ARCHIVED" && st !== "DELETED";
      } else {
        const lockedTillSnap = await transaction.get(adminDb.collection("cash_tills").doc(lockedTillId));
        if (lockedTillSnap?.exists) {
          const lt = lockedTillSnap.data() as CashTill;
          const st = String(lt?.status || "").toUpperCase();
          lockedTillStillActive =
            lt?.business_id === businessId &&
            st !== "ARCHIVED" &&
            st !== "DELETED" &&
            Boolean(lt?.assigned_teller_id);
        } else {
          lockedTillStillActive = false;
        }
      }
      if (lockedTillStillActive) {
        throw new FinopsException(
          "DUPLICATE_CURRENCY_ASSIGNMENT",
          `Affectation concurrente bloquée : cet employé détient déjà une caisse active en ${currency} ([${lockedTillId}]).`
        );
      }
    }
  }

  const eligibility = EmployeeCashEligibilityService.isEligibleForTillAssignment({
    employee,
    businessId,
    currency,
    existingTills
  });
  if (!eligibility.isEligible) {
    throw new FinopsException(
      eligibility.code || "UNAUTHORIZED_TILL_ASSIGNMENT",
      eligibility.reason || "Employé non éligible pour l'affectation d'une caisse."
    );
  }
  return { employee, canonicalTellerKey, lockRef };
}

function resolveTargetBusinessId(actor: AuthenticatedUser | null | undefined, body: Record<string, any>): string {
  const claimed =
    typeof body.businessId === "string"
      ? body.businessId.trim()
      : typeof body.business_id === "string"
      ? body.business_id.trim()
      : "";
  if (actor?.isSuperAdmin && claimed) return claimed;
  return (actor?.business_id || "").trim() || claimed;
}

export class CashContainerAdminService {
  /**
   * P0-2.3: Server-owned create/update of CashTill (never allows client balance_cents mutation).
   */
  public static async upsertTill(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ replayed: boolean; till: CashTill }> {
    const body = params.body || {};
    const tillId = typeof body.id === "string" ? body.id.trim() : "";
    if (!tillId) {
      throw new FinopsException("MISSING_TILL_ID", "L'identifiant de la caisse est requis.");
    }
    const targetBusinessId = resolveTargetBusinessId(params.actor, body);
    const branchId = typeof body.branch_id === "string" ? body.branch_id.trim() : typeof body.branchId === "string" ? body.branchId.trim() : "";
    const preAuth = assertContainerAdminRole(params.actor, targetBusinessId, branchId, body.role, body.business_id ?? body.businessId);

    const currency = (String(body.currency || "HTG").trim().toUpperCase()) as "HTG" | "USD";
    const resolvedAccount = CashAccountMapping.resolveTillAccount(currency);
    const linkedCode = typeof body.linked_account_code === "string" && body.linked_account_code.trim()
      ? body.linked_account_code.trim()
      : resolvedAccount.accountCode;
    CashAccountMapping.validateCashLocationMapping("TILL", currency, linkedCode);

    const execRes = await FinancialTransactionContext.execute<
      {
        existing: CashTill | null;
        tillRef: any;
        validatedAssignment?: ValidatedTellerAssignment | null;
        previousLockRef?: any;
      },
      { till: CashTill }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        operation: "LEDGER_READ",
        targetBusinessId: preAuth.businessId
      },
      operationName: "UPSERT_CASH_TILL",
      idempotencyKey: params.idempotencyKey,
      requestPayload: {
        id: tillId,
        branch_id: branchId,
        name: body.name,
        currency,
        status: body.status,
        assigned_teller_id: body.assigned_teller_id,
        balance_cents: body.balance_cents
      },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const tillRef = params.adminDb.collection("cash_tills").doc(tillId);
        const snap = await transaction.get(tillRef);
        const existing = snap?.exists ? ({ id: tillId, ...snap.data() } as CashTill) : null;
        if (existing) {
          if (existing.business_id !== auth.businessId) {
            throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit sur cette caisse.");
          }
          assertContainerAdminRole(params.actor, auth.businessId, existing.branch_id);
        } else if (!branchId) {
          throw new FinopsException(
            "MISSING_BRANCH_SCOPE",
            "Toute nouvelle caisse doit être rattachée à une succursale (branch_id)."
          );
        }

        const effectiveBranchId = existing?.branch_id || branchId;
        const effectiveCurrency = existing?.currency || currency;
        const requestedTellerId =
          typeof body.assigned_teller_id === "string" && body.assigned_teller_id.trim()
            ? body.assigned_teller_id.trim()
            : "";
        let validatedAssignment: ValidatedTellerAssignment | null = null;
        let previousLockRef: any = null;
        if (requestedTellerId && requestedTellerId !== existing?.assigned_teller_id) {
          validatedAssignment = await validateTellerAssignmentInTx({
            adminDb: params.adminDb,
            transaction,
            businessId: auth.businessId,
            branchId: effectiveBranchId,
            currency: effectiveCurrency,
            tellerId: requestedTellerId,
            tillId
          });
          if (existing?.assigned_teller_id) {
            const prevEmpSnap = await transaction.get(
              params.adminDb.collection("employees").doc(existing.assigned_teller_id)
            );
            const prevEmpData = prevEmpSnap?.exists ? prevEmpSnap.data() : {};
            const prevCanonical = resolveCanonicalTellerKey(prevEmpData as any, existing.assigned_teller_id);
            const prevRef = params.adminDb
              .collection("till_assignment_locks")
              .doc(buildAssignmentLockId(auth.businessId, prevCanonical, effectiveCurrency));
            const prevLockSnap = await transaction.get(prevRef);
            if (prevLockSnap?.exists && prevLockSnap.data()?.till_id === tillId) {
              previousLockRef = prevRef;
            }
          }
        }
        return { existing, tillRef, validatedAssignment, previousLockRef };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const existing = reads.existing;
        if (body.balance_cents !== undefined) {
          const expectedBalance = existing ? (existing.balance_cents ?? 0) : 0;
          if (body.balance_cents !== expectedBalance) {
            throw new FinopsException(
              "CLIENT_BALANCE_MUTATION_FORBIDDEN",
              "La modification directe de balance_cents depuis le client est strictement interdite."
            );
          }
        }
        if (body.status === "OPEN" && (!existing || existing.status !== "OPEN")) {
          throw new FinopsException(
            "INVALID_TILL_STATUS_MUTATION",
            "L'ouverture d'une caisse doit passer par /api/cash/sessions/open."
          );
        }
        if (existing && existing.status === "OPEN" && (body.status === "CLOSED" || body.status === "LOCKED")) {
          throw new FinopsException(
            "CANNOT_CLOSE_OPEN_TILL_DIRECTLY",
            "Impossible de fermer ou verrouiller directement une caisse ouverte : passez par la clôture officielle (/api/cash/sessions/close)."
          );
        }
        if (existing && body.currency && String(body.currency).trim().toUpperCase() !== existing.currency) {
          throw new FinopsException(
            "TILL_CURRENCY_IMMUTABLE",
            `La devise d'une caisse existante (${existing.currency}) ne peut pas être modifiée.`
          );
        }
        if (existing && existing.status === "OPEN" && branchId && branchId !== existing.branch_id) {
          throw new FinopsException(
            "TILL_OPEN_BRANCH_MUTATION_FORBIDDEN",
            "Impossible de changer la succursale d'une caisse ayant une session ouverte."
          );
        }

        const nextStatus = existing
          ? (body.status === "LOCKED" || body.status === "CLOSED" ? body.status : existing.status)
          : "CLOSED";

        const validatedEmployee = reads.validatedAssignment?.employee || null;
        const resolvedTellerName = validatedEmployee
          ? (validatedEmployee.name || (validatedEmployee as any).displayName || validatedEmployee.id)
          : existing?.assigned_teller_name;

        const tillDoc: CashTill = {
          ...(existing || {}),
          id: tillId,
          business_id: auth.businessId,
          branch_id: existing?.branch_id || branchId,
          ...(typeof body.branch_name === "string" ? { branch_name: body.branch_name.trim() } : {}),
          ...(typeof body.department_id === "string" ? { department_id: body.department_id.trim() } : {}),
          ...(typeof body.department_name === "string" ? { department_name: body.department_name.trim() } : {}),
          name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : existing?.name || tillId,
          type: "TILL",
          currency: existing?.currency || currency,
          linked_account_code: existing?.linked_account_code || linkedCode,
          linked_account_name: existing?.linked_account_name || resolvedAccount.accountName,
          ...(validatedEmployee
            ? { assigned_teller_id: validatedEmployee.id }
            : existing?.assigned_teller_id
            ? { assigned_teller_id: existing.assigned_teller_id }
            : {}),
          ...(resolvedTellerName ? { assigned_teller_name: resolvedTellerName } : {}),
          balance_cents: existing ? (existing.balance_cents ?? 0) : 0,
          status: nextStatus,
          created_at: existing?.created_at || serverIsoDate,
          updated_at: serverIsoDate
        };

        transaction.set(reads.tillRef, tillDoc, { merge: true });
        if (reads.validatedAssignment?.lockRef) {
          transaction.set(reads.validatedAssignment.lockRef, {
            business_id: auth.businessId,
            teller_id: reads.validatedAssignment.employee.id,
            canonical_teller_key: reads.validatedAssignment.canonicalTellerKey,
            currency: tillDoc.currency,
            till_id: tillId,
            updated_at: serverIsoDate
          });
        }
        if (reads.previousLockRef && reads.previousLockRef !== reads.validatedAssignment?.lockRef) {
          if (typeof transaction.delete === "function") {
            transaction.delete(reads.previousLockRef);
          } else {
            transaction.set(reads.previousLockRef, {
              business_id: auth.businessId,
              till_id: null,
              released_at: serverIsoDate
            });
          }
        }

        return {
          result: { till: tillDoc },
          audit: {
            action: existing ? "CASH_TILL_UPDATED" : "CASH_TILL_CREATED",
            referenceId: tillId,
            status: "SUCCESS",
            details: `${existing ? "Mise à jour" : "Création"} caisse ${tillDoc.name} (${tillDoc.currency})`,
            beforeState: existing ? { status: existing.status, balance_cents: existing.balance_cents } : null,
            afterState: { status: tillDoc.status, balance_cents: tillDoc.balance_cents }
          }
        };
      }
    });

    return { replayed: execRes.replayed, till: execRes.result.till };
  }

  /**
   * P0-2.3: Server-owned teller assignment on an existing till.
   */
  public static async assignTillTeller(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    tillId: string;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ replayed: boolean; tillId: string; tellerId: string }> {
    const body = params.body || {};
    const tillId = (params.tillId || "").trim();
    const tellerId = typeof body.tellerId === "string" ? body.tellerId.trim() : "";
    const tellerName = typeof body.tellerName === "string" ? body.tellerName.trim() : "";
    if (!tillId || !tellerId) {
      throw new FinopsException("MISSING_ASSIGNMENT_PARAMS", "tillId et tellerId sont requis.");
    }

    const targetBusinessId = resolveTargetBusinessId(params.actor, body);
    const branchHint = typeof body.branchId === "string" ? body.branchId.trim() : (params.actor?.branch_id || "").trim();
    const preAuth = assertContainerAdminRole(params.actor, targetBusinessId, branchHint);

    const execRes = await FinancialTransactionContext.execute<
      {
        existing: CashTill;
        tillRef: any;
        validatedAssignment: ValidatedTellerAssignment;
        previousLockRef?: any;
      },
      { tillId: string; tellerId: string; notificationId: string }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        operation: "LEDGER_READ",
        targetBusinessId: preAuth.businessId
      },
      operationName: "ASSIGN_TILL_TELLER",
      idempotencyKey: params.idempotencyKey,
      requestPayload: { tillId, tellerId, tellerName },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const tillRef = params.adminDb.collection("cash_tills").doc(tillId);
        const snap = await transaction.get(tillRef);
        if (!snap || !snap.exists) {
          throw new FinopsException("TILL_NOT_FOUND", `La caisse [${tillId}] est introuvable.`);
        }
        const existing = { id: tillId, ...snap.data() } as CashTill;
        if (existing.business_id !== auth.businessId) {
          throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit sur cette caisse.");
        }
        assertContainerAdminRole(params.actor, auth.businessId, existing.branch_id);
        if (existing.status === "OPEN" || existing.active_session_id) {
          throw new FinopsException(
            "TILL_OPEN_REASSIGN_FORBIDDEN",
            "Impossible de réaffecter une caisse ouverte : clôturez d'abord la session active."
          );
        }
        const validatedAssignment = await validateTellerAssignmentInTx({
          adminDb: params.adminDb,
          transaction,
          businessId: auth.businessId,
          branchId: existing.branch_id,
          currency: existing.currency,
          tellerId,
          tillId
        });

        let previousLockRef: any = null;
        if (existing.assigned_teller_id && existing.assigned_teller_id !== tellerId) {
          const prevEmpSnap = await transaction.get(
            params.adminDb.collection("employees").doc(existing.assigned_teller_id)
          );
          const prevEmpData = prevEmpSnap?.exists ? prevEmpSnap.data() : {};
          const prevCanonical = resolveCanonicalTellerKey(prevEmpData as any, existing.assigned_teller_id);
          const prevRef = params.adminDb
            .collection("till_assignment_locks")
            .doc(buildAssignmentLockId(auth.businessId, prevCanonical, existing.currency));
          const prevLockSnap = await transaction.get(prevRef);
          if (prevLockSnap?.exists && prevLockSnap.data()?.till_id === tillId) {
            previousLockRef = prevRef;
          }
        }

        return { existing, tillRef, validatedAssignment, previousLockRef };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const emp = reads.validatedAssignment.employee;
        const resolvedName =
          tellerName || emp.name || (emp as any).displayName || tellerId;
        const prevHistory = Array.isArray((reads.existing as any).assignment_history)
          ? (reads.existing as any).assignment_history
          : [];
        const newHistoryEntry = {
          teller_id: tellerId,
          teller_name: resolvedName,
          previous_teller_id: reads.existing.assigned_teller_id || null,
          assigned_at: serverIsoDate,
          assigned_by: auth.uid
        };
        transaction.set(
          reads.tillRef,
          {
            assigned_teller_id: tellerId,
            assigned_teller_name: resolvedName,
            assigned_at: serverIsoDate,
            assigned_by: auth.uid,
            assignment_history: [...prevHistory, newHistoryEntry],
            updated_at: serverIsoDate
          },
          { merge: true }
        );

        // Atomic uniqueness lock write (guarantees zero duplicate active currency assignments under concurrency)
        transaction.set(reads.validatedAssignment.lockRef, {
          business_id: auth.businessId,
          teller_id: tellerId,
          canonical_teller_key: reads.validatedAssignment.canonicalTellerKey,
          currency: reads.existing.currency,
          till_id: tillId,
          updated_at: serverIsoDate
        });

        if (reads.previousLockRef && reads.previousLockRef !== reads.validatedAssignment.lockRef) {
          if (typeof transaction.delete === "function") {
            transaction.delete(reads.previousLockRef);
          } else {
            transaction.set(reads.previousLockRef, {
              business_id: auth.businessId,
              till_id: null,
              released_at: serverIsoDate
            });
          }
        }

        // Emit confirmed assignment notification inside the same atomic transaction (with priority & severity)
        const targetUid = reads.validatedAssignment.canonicalTellerKey || tellerId;
        const notificationId = `notif_till_assign_${tillId}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
        const notifRef = params.adminDb.collection("notifications").doc(notificationId);
        transaction.set(notifRef, {
          id: notificationId,
          businessId: auth.businessId,
          business_id: auth.businessId,
          targetUserId: targetUid,
          target_user_id: targetUid,
          type: "FINANCE",
          severity: "INFO",
          priority: "MEDIUM",
          title: `Caisse affectée : ${reads.existing.name}`,
          message: `La caisse ${reads.existing.name} (${reads.existing.currency}) vous a été officiellement affectée.`,
          sourceId: tillId,
          source_id: tillId,
          read: false,
          createdAt: serverIsoDate,
          created_at: serverIsoDate,
          metadata: {
            tillId,
            currency: reads.existing.currency,
            assignedBy: auth.uid
          }
        });

        return {
          result: { tillId, tellerId, notificationId },
          audit: {
            action: "CASH_TILL_TELLER_ASSIGNED",
            referenceId: tillId,
            status: "SUCCESS",
            details: `Affectation de la caisse ${tillId} à ${resolvedName}`,
            beforeState: { assigned_teller_id: reads.existing.assigned_teller_id || null },
            afterState: { assigned_teller_id: tellerId, assigned_by: auth.uid, notificationId }
          }
        };
      }
    });

    return {
      replayed: execRes.replayed,
      tillId: execRes.result.tillId,
      tellerId: execRes.result.tellerId
    };
  }

  /**
   * P0-2.3 + Gate TILL-02A (P0-1): Server-owned create/update of BranchSafe.
   * - Restricted to SAFE_ADMIN_ROLES (SUPER_ADMIN, OWNER, ADMIN, branch-scoped MANAGER).
   * - Explicitly rejects HEAD_TELLER, MASTER_HEAD_TELLER, and all other roles.
   * - Validates manager_id server-side (exists, active, same tenant & authorized branch).
   * - Blocks locking/suspending a safe while active pending transfers reference it.
   * - Never allows client balance_cents mutation.
   */
  public static async upsertSafe(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ replayed: boolean; safe: BranchSafe }> {
    const body = params.body || {};
    const safeId = typeof body.id === "string" ? body.id.trim() : "";
    if (!safeId) {
      throw new FinopsException("MISSING_SAFE_ID", "L'identifiant du coffre-fort est requis.");
    }
    const targetBusinessId = resolveTargetBusinessId(params.actor, body);
    const branchId = typeof body.branch_id === "string" ? body.branch_id.trim() : typeof body.branchId === "string" ? body.branchId.trim() : "";
    const preAuth = assertSafeAdminRole(params.actor, targetBusinessId, branchId, body.role, body.business_id ?? body.businessId);

    const hasManagerIdField = body.manager_id !== undefined || body.managerId !== undefined;
    const rawManagerId = body.manager_id !== undefined ? body.manager_id : body.managerId;
    let requestedManagerId: string | null | undefined = undefined;
    if (hasManagerIdField) {
      if (rawManagerId === null || rawManagerId === "") {
        requestedManagerId = null;
      } else if (typeof rawManagerId === "string" && rawManagerId.trim()) {
        requestedManagerId = rawManagerId.trim();
      } else {
        throw new FinopsException(
          "INVALID_SAFE_MANAGER",
          "L'identifiant manager_id doit être une chaîne non vide valide."
        );
      }
    }

    const currency = (String(body.currency || "HTG").trim().toUpperCase()) as "HTG" | "USD";
    const resolvedAccount = CashAccountMapping.resolveSafeAccount(currency);
    const linkedCode = typeof body.linked_account_code === "string" && body.linked_account_code.trim()
      ? body.linked_account_code.trim()
      : resolvedAccount.accountCode;
    CashAccountMapping.validateCashLocationMapping("SAFE", currency, linkedCode);

    const execRes = await FinancialTransactionContext.execute<
      {
        existing: BranchSafe | null;
        safeRef: any;
        validatedManager?: { id: string; name: string } | null;
        hasBlockingTransfers: boolean;
        blockingTransferCount: number;
      },
      { safe: BranchSafe }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        operation: "LEDGER_READ",
        targetBusinessId: preAuth.businessId
      },
      operationName: "UPSERT_BRANCH_SAFE",
      idempotencyKey: params.idempotencyKey,
      requestPayload: {
        id: safeId,
        branch_id: branchId,
        name: body.name,
        currency,
        status: body.status,
        manager_id: requestedManagerId,
        balance_cents: body.balance_cents
      },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const safeRef = params.adminDb.collection("branch_safes").doc(safeId);
        const snap = await transaction.get(safeRef);
        const existing = snap?.exists ? ({ id: safeId, ...snap.data() } as BranchSafe) : null;
        if (existing) {
          if (existing.business_id !== auth.businessId) {
            throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit sur ce coffre.");
          }
          assertSafeAdminRole(params.actor, auth.businessId, existing.branch_id);
        } else if (!branchId) {
          throw new FinopsException(
            "MISSING_BRANCH_SCOPE",
            "Tout nouveau coffre-fort doit être rattaché à une succursale (branch_id)."
          );
        }

        const effectiveBranchId = existing?.branch_id || branchId;
        let validatedManager: { id: string; name: string } | null = null;
        if (typeof requestedManagerId === "string") {
          validatedManager = await validateSafeManagerInTx({
            adminDb: params.adminDb,
            transaction,
            businessId: auth.businessId,
            branchId: effectiveBranchId,
            managerId: requestedManagerId,
            actor: params.actor,
            actorRole: auth.role,
            isSuperAdmin: auth.isSuperAdmin
          });
        }

        // Check active pending transfers referencing this safe when requesting LOCKED or SUSPENDED
        const requestedStatus =
          body.status === "LOCKED" || body.status === "SUSPENDED" ? body.status : null;
        let hasBlockingTransfers = false;
        let blockingTransferCount = 0;
        if (existing && requestedStatus && existing.status !== requestedStatus) {
          const transfersCol = params.adminDb.collection("internal_transfers");
          if (typeof transfersCol?.where === "function") {
            const trSnap = await transaction.get(
              transfersCol.where("business_id", "==", auth.businessId)
            );
            const docs = trSnap?.docs || [];
            for (const d of docs) {
              const tr = typeof d.data === "function" ? d.data() : d.data;
              if (!tr) continue;
              const srcType = String(tr.source_type || "").trim().toUpperCase();
              const dstType = String(tr.destination_type || "").trim().toUpperCase();
              const touchesSafe =
                (srcType === "SAFE" && String(tr.source_id || "").trim() === safeId) ||
                (dstType === "SAFE" && String(tr.destination_id || "").trim() === safeId);
              if (!touchesSafe) continue;
              const st = String(tr.status || "").trim().toUpperCase();
              const receiptSt = String(tr.receipt_status || "").trim().toUpperCase();
              if (SAFE_BLOCKING_TRANSFER_STATUSES.has(st) || receiptSt === "REFUSED") {
                hasBlockingTransfers = true;
                blockingTransferCount++;
              }
            }
          }
        }

        return { existing, safeRef, validatedManager, hasBlockingTransfers, blockingTransferCount };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const existing = reads.existing;
        if (existing && body.currency && String(body.currency).trim().toUpperCase() !== existing.currency) {
          throw new FinopsException(
            "SAFE_CURRENCY_IMMUTABLE",
            `La devise d'un coffre existant (${existing.currency}) ne peut pas être modifiée.`
          );
        }
        if (body.balance_cents !== undefined) {
          const expectedBalance = existing ? (existing.balance_cents ?? 0) : 0;
          if (body.balance_cents !== expectedBalance) {
            throw new FinopsException(
              "CLIENT_BALANCE_MUTATION_FORBIDDEN",
              "La modification directe de balance_cents sur un coffre depuis le client est interdite."
            );
          }
        }

        const nextStatus =
          body.status === "LOCKED" || body.status === "SUSPENDED"
            ? body.status
            : body.status === "ACTIVE"
            ? "ACTIVE"
            : existing?.status || "ACTIVE";

        if (
          existing &&
          (nextStatus === "LOCKED" || nextStatus === "SUSPENDED") &&
          existing.status !== nextStatus &&
          reads.hasBlockingTransfers
        ) {
          throw new FinopsException(
            "SAFE_PENDING_TRANSFERS_BLOCKADE",
            `Impossible de ${nextStatus === "LOCKED" ? "verrouiller" : "suspendre"} le coffre [${safeId}] : ${reads.blockingTransferCount} transfert(s) actif(s) ou incident(s) de réception en attente.`
          );
        }

        const safeDoc: BranchSafe = {
          ...(existing || {}),
          id: safeId,
          business_id: auth.businessId,
          branch_id: existing?.branch_id || branchId,
          ...(typeof body.branch_name === "string" ? { branch_name: body.branch_name.trim() } : {}),
          ...(typeof body.department_id === "string" ? { department_id: body.department_id.trim() } : {}),
          ...(typeof body.department_name === "string" ? { department_name: body.department_name.trim() } : {}),
          name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : existing?.name || safeId,
          type: "SAFE",
          safe_level:
            String(body.safe_level || "").toUpperCase() === "MAIN_SAFE"
              ? "MAIN_SAFE"
              : existing?.safe_level || "BRANCH_SAFE",
          currency: existing?.currency || currency,
          linked_account_code: existing?.linked_account_code || linkedCode,
          linked_account_name: existing?.linked_account_name || resolvedAccount.accountName,
          balance_cents: existing ? (existing.balance_cents ?? 0) : 0,
          min_limit_cents:
            typeof body.min_limit_cents === "number"
              ? body.min_limit_cents
              : existing?.min_limit_cents ?? 0,
          max_limit_cents:
            typeof body.max_limit_cents === "number"
              ? body.max_limit_cents
              : existing?.max_limit_cents ?? 0,
          status: nextStatus,
          created_at: existing?.created_at || serverIsoDate,
          updated_at: serverIsoDate
        };

        if (reads.validatedManager) {
          safeDoc.manager_id = reads.validatedManager.id;
          safeDoc.manager_name = reads.validatedManager.name;
        } else if (requestedManagerId === null) {
          delete safeDoc.manager_id;
          delete safeDoc.manager_name;
        }

        transaction.set(reads.safeRef, safeDoc);

        return {
          result: { safe: safeDoc },
          audit: {
            action: existing ? "BRANCH_SAFE_UPDATED" : "BRANCH_SAFE_CREATED",
            referenceId: safeId,
            status: "SUCCESS",
            details: `${existing ? "Mise à jour" : "Création"} coffre ${safeDoc.name} (${safeDoc.currency})`,
            beforeState: existing
              ? {
                  status: existing.status,
                  balance_cents: existing.balance_cents,
                  manager_id: existing.manager_id || null
                }
              : null,
            afterState: {
              status: safeDoc.status,
              balance_cents: safeDoc.balance_cents,
              manager_id: safeDoc.manager_id || null
            }
          }
        };
      }
    });

    return { replayed: execRes.replayed, safe: execRes.result.safe };
  }

  /**
   * P0-2.3: Server-owned Till Session Opening (atomic till + session + audit + idempotency).
   */
  public static async openTillSession(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ replayed: boolean; till: CashTill; session: TillSession }> {
    const body = params.body || {};
    const tillId = typeof body.tillId === "string" ? body.tillId.trim() : "";
    if (!tillId) {
      throw new FinopsException("MISSING_TILL_ID", "L'identifiant de la caisse est requis.");
    }
    const targetBusinessId = resolveTargetBusinessId(params.actor, body);
    const branchHint = typeof body.branchId === "string" ? body.branchId.trim() : (params.actor?.branch_id || "").trim();

    const baseAuth = BackendAuthorizationService.authorize({
      actor: params.actor,
      operation: "LEDGER_READ",
      targetBusinessId,
      claimedRole: body.role,
      claimedBusinessId: body.businessId ?? body.business_id
    });

    const roleNorm = normalizeRole(baseAuth.role) || "";
    // Strict OWNER / Executive vs TELLER separation:
    // ONLY dedicated TELLER roles carrying server-verified operational_profile === "teller"
    // and explicitly assigned to this till may open an individual till session.
    // OWNER, MANAGER, ACCOUNTANT, AUDITOR, and EMPLOYEE are strictly blocked from opening individual tills.
    if (roleNorm === "AUDITOR" || (!baseAuth.isSuperAdmin && !TELLER_ROLES.has(roleNorm))) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${roleNorm || "AUCUN"}] n'est pas autorisé à ouvrir une session de caisse individuelle (réservé au caissier affecté).`
      );
    }

    let verifiedActorEmployeeId: string | undefined;
    let verifiedActorBranchId: string | undefined;
    try {
      const verified = await verifyServerEmployeeOperationalProfile({
        adminDb: params.adminDb,
        uid: baseAuth.uid,
        email: params.actor?.email,
        businessId: baseAuth.businessId,
        actorBranchId: (params.actor?.branch_id || params.actor?.branchId || "").trim() || undefined,
        claimedBranchId: branchHint || undefined,
        actorRole: roleNorm,
        isSuperAdmin: baseAuth.isSuperAdmin,
        claimedRole: body.role,
        claimedProfile: body.operatorProfile,
        capability: "cash"
      });
      verifiedActorEmployeeId = verified.employeeId;
      verifiedActorBranchId = verified.branchId;
    } catch (err: any) {
      if (err instanceof ServerProfileVerificationError) {
        throw new FinopsException(err.code, err.message);
      }
      throw err;
    }

    const openingBalanceCents = body.openingBalanceCents;
    if (
      openingBalanceCents !== undefined &&
      (typeof openingBalanceCents !== "number" ||
        !Number.isSafeInteger(openingBalanceCents) ||
        openingBalanceCents < 0 ||
        openingBalanceCents > MAX_CLOSING_AMOUNT_CENTS)
    ) {
      throw new FinopsException(
        "INVALID_OPENING_BALANCE",
        "Le solde d'ouverture doit être un entier positif ou nul en centimes."
      );
    }

    const execRes = await FinancialTransactionContext.execute<
      { till: CashTill; tillRef: any },
      { till: CashTill; session: TillSession }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        operation: "LEDGER_READ",
        targetBusinessId: baseAuth.businessId
      },
      operationName: "OPEN_TILL_SESSION",
      idempotencyKey: params.idempotencyKey,
      requestPayload: { tillId, openingBalanceCents },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const tillRef = params.adminDb.collection("cash_tills").doc(tillId);
        const snap = await transaction.get(tillRef);
        if (!snap || !snap.exists) {
          throw new FinopsException("TILL_NOT_FOUND", `La caisse [${tillId}] est introuvable.`);
        }
        const till = { id: tillId, ...snap.data() } as CashTill;
        if (till.business_id !== auth.businessId) {
          throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit sur cette caisse.");
        }
        if (!auth.isSuperAdmin && isBranchScopedTellerRole(auth.role)) {
          const actorBranch = (verifiedActorBranchId || params.actor?.branch_id || params.actor?.branchId || "").trim();
          if (!actorBranch || actorBranch !== (till.branch_id || "").trim()) {
            throw new FinopsException(
              "FORBIDDEN_BRANCH_ACCESS",
              `Accès refusé : la caisse [${tillId}] appartient à une autre succursale.`
            );
          }
        }
        if (till.status === "OPEN") {
          throw new FinopsException(
            "TILL_ALREADY_OPEN",
            `La caisse "${till.name}" a déjà une session active ouverte.`
          );
        }
        if (till.status === "LOCKED") {
          throw new FinopsException("TILL_LOCKED", `La caisse "${till.name}" est verrouillée.`);
        }

        // Strict Assignment Enforcement:
        // An unassigned till CANNOT be opened and opening NEVER auto-assigns an actor as Teller.
        const assignedTellerId = String(till.assigned_teller_id || "").trim();
        if (!assignedTellerId) {
          throw new FinopsException(
            "TILL_UNASSIGNED",
            `La caisse "${till.name}" n'est affectée à aucun caissier. Affectez un caissier éligible avant l'ouverture.`
          );
        }

        if (!auth.isSuperAdmin) {
          const directMatch =
            assignedTellerId === auth.uid ||
            (verifiedActorEmployeeId !== undefined && assignedTellerId === verifiedActorEmployeeId);
          if (!directMatch) {
            const empSnap = await transaction.get(
              params.adminDb.collection("employees").doc(assignedTellerId)
            );
            const empData = empSnap?.exists ? empSnap.data() : null;
            const linkedUid = String(empData?.firebase_uid || empData?.uid || empData?.userId || "").trim();
            if (!linkedUid || linkedUid !== auth.uid) {
              throw new FinopsException(
                "TILL_ASSIGNED_TO_ANOTHER_TELLER",
                `Cette caisse est affectée à un autre caissier (${till.assigned_teller_name || assignedTellerId}).`
              );
            }
          }
        }
        return { till, tillRef };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const till = reads.till;
        const authoritativeBalance = till.balance_cents ?? 0;
        if (openingBalanceCents !== undefined && openingBalanceCents !== authoritativeBalance) {
          throw new FinopsException(
            "OPENING_BALANCE_MISMATCH",
            `Le solde d'ouverture client (${openingBalanceCents}) ne correspond pas au solde autorisé de la caisse (${authoritativeBalance}).`
          );
        }

        const sessionId = `sess_${auth.businessId}_${till.id}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
        const businessDate = typeof body.businessDate === "string" && body.businessDate.trim()
          ? body.businessDate.trim()
          : getHaitiDateString(new Date(serverIsoDate));
        const operatorName =
          till.assigned_teller_name ||
          (typeof body.operatorName === "string" && body.operatorName.trim()
            ? body.operatorName.trim()
            : params.actor?.email || auth.uid);

        const session: TillSession = {
          id: sessionId,
          business_id: auth.businessId,
          branch_id: till.branch_id,
          till_id: till.id,
          till_name: till.name,
          teller_id: auth.uid,
          teller_name: operatorName,
          currency: till.currency,
          business_date: businessDate,
          opened_at: serverIsoDate,
          opening_balance_cents: authoritativeBalance,
          total_inflows_cents: 0,
          total_outflows_cents: 0,
          expected_closing_cents: authoritativeBalance,
          status: "ACTIVE"
        };

        // Preserve assigned_teller_id / assigned_teller_name strictly unchanged (never auto-assign!)
        const updatedTill: CashTill = {
          ...till,
          status: "OPEN",
          balance_cents: authoritativeBalance,
          active_session_id: sessionId,
          updated_at: serverIsoDate
        };

        const sessionRef = params.adminDb.collection("till_sessions").doc(sessionId);
        transaction.set(sessionRef, session);
        transaction.set(reads.tillRef, updatedTill, { merge: true });

        return {
          result: { till: updatedTill, session },
          audit: {
            action: "TILL_SESSION_OPENED",
            referenceId: sessionId,
            status: "SUCCESS",
            details: `Ouverture officielle de la caisse ${till.name} (solde=${authoritativeBalance}c ${till.currency})`,
            beforeState: { status: till.status, balance_cents: till.balance_cents },
            afterState: { status: "OPEN", sessionId, balance_cents: authoritativeBalance }
          }
        };
      }
    });

    return {
      replayed: execRes.replayed,
      till: execRes.result.till,
      session: execRes.result.session
    };
  }

  /**
   * Loads tenant transaction_types from Admin Firestore merged with missing system defaults
   * (single source of truth shared with TransactionTypeRepository & TransactionMappingEngine).
   */
  private static async loadTenantTransactionTypes(
    adminDb: any,
    businessId: string
  ): Promise<TransactionTypeItem[]> {
    const byCode = new Map<string, TransactionTypeItem>();

    if (adminDb && typeof adminDb.collection === "function" && businessId) {
      try {
        const col = adminDb.collection("transaction_types");
        if (col && typeof col.where === "function") {
          const snap = await col.where("business_id", "==", businessId).get();
          const docs = snap?.docs || [];
          for (const d of docs) {
            const raw = typeof d.data === "function" ? d.data() : d.data;
            if (!raw || typeof raw.code !== "string" || !raw.code.trim()) continue;
            byCode.set(raw.code.trim(), { id: d.id, ...raw } as TransactionTypeItem);
          }
        }
      } catch (err) {
        // Fallback safely to DEFAULT_SYSTEM_TRANSACTION_TYPES if collection is not indexed/present in mock
        console.warn("[CashContainerAdminService] transaction_types query fallback:", (err as any)?.message);
      }
    }

    for (const def of DEFAULT_SYSTEM_TRANSACTION_TYPES) {
      if (!byCode.has(def.code)) {
        byCode.set(def.code, {
          ...def,
          business_id: businessId,
          id: `tt_${businessId}_${def.code}`
        });
      }
    }

    return Array.from(byCode.values()).sort((a, b) => a.code.localeCompare(b.code));
  }

  private static isInternalTransferOrClearingType(op: Partial<TransactionTypeItem>): boolean {
    const code = String(op.code || "").trim();
    const cat = String(op.category || "").trim().toLowerCase();
    return (
      code === "1910" ||
      code === "2910" ||
      cat === "internal transfers" ||
      cat === "clearing"
    );
  }

  private static isPhysicalCashAccountCode(code: string, tillCashAccount: string): boolean {
    const c = (code || "").trim();
    return (
      c === tillCashAccount ||
      c === "1111" ||
      c === "1121" ||
      c === "1010" ||
      c === "1020" ||
      c === "1100"
    );
  }

  /**
   * Authoritatively resolves double-entry debit/credit accounts & cash flow behavior for a
   * catalog operation on a specific mono-currency physical till using TransactionMappingEngine
   * and CashAccountMapping (single source of truth).
   */
  private static resolveTillOperationAccounting(
    op: TransactionTypeItem,
    till: CashTill
  ): {
    valid: boolean;
    errorCode?: string;
    error?: string;
    debitAccountCode: string;
    debitAccountName: string;
    creditAccountCode: string;
    creditAccountName: string;
    flowBehavior: 1 | -1;
    requiresExchangeRate: boolean;
  } {
    const tillCurrency = (String(till.currency || "HTG").trim().toUpperCase() === "USD" ? "USD" : "HTG") as "HTG" | "USD";
    const fallbackCash = CashAccountMapping.resolveTillAccount(tillCurrency);
    const tillCashCode = (till.linked_account_code || "").trim() || fallbackCash.accountCode;
    const tillCashName = `${fallbackCash.accountName} (${till.name || till.id})`;

    const dynamic = TransactionMappingEngine.resolveDynamicCashAccounts({
      debitAccountCode: String(op.debit_account_code || "").trim(),
      creditAccountCode: String(op.credit_account_code || "").trim(),
      tillCurrency,
      tillId: till.id
    });

    const isFx =
      String(op.category || "").trim() === "Currency Exchange" ||
      String(op.code || "").trim() === "80001";

    let resolvedDebit = dynamic.debitAccountCode;
    let resolvedCredit = dynamic.creditAccountCode;
    let resolvedDebitName = op.debit_account_name || resolvedDebit;
    let resolvedCreditName = op.credit_account_name || resolvedCredit;

    if (isFx) {
      // Mono-currency till leg of an FX exchange settles against FX Clearing (1920)
      if (op.behavior === -1) {
        resolvedDebit = CashAccountMapping.ACCOUNTS.FX_CLEARING.code;
        resolvedDebitName = CashAccountMapping.ACCOUNTS.FX_CLEARING.name;
        resolvedCredit = tillCashCode;
        resolvedCreditName = tillCashName;
      } else {
        resolvedDebit = tillCashCode;
        resolvedDebitName = tillCashName;
        resolvedCredit = CashAccountMapping.ACCOUNTS.FX_CLEARING.code;
        resolvedCreditName = CashAccountMapping.ACCOUNTS.FX_CLEARING.name;
      }
    } else {
      const debitTouchesCash = this.isPhysicalCashAccountCode(resolvedDebit, tillCashCode);
      const creditTouchesCash = this.isPhysicalCashAccountCode(resolvedCredit, tillCashCode);
      if (debitTouchesCash && !creditTouchesCash) {
        resolvedDebit = tillCashCode;
        resolvedDebitName = tillCashName;
      } else if (!debitTouchesCash && creditTouchesCash) {
        resolvedCredit = tillCashCode;
        resolvedCreditName = tillCashName;
      }
    }

    if (!resolvedDebit || !resolvedCredit || resolvedDebit === resolvedCredit) {
      return {
        valid: false,
        errorCode: "INVALID_CASH_OPERATION_MAPPING",
        error: `Le mapping comptable de l'opération [${op.code}] est invalide (Débit=${resolvedDebit}, Crédit=${resolvedCredit}).`,
        debitAccountCode: resolvedDebit,
        debitAccountName: resolvedDebitName,
        creditAccountCode: resolvedCredit,
        creditAccountName: resolvedCreditName,
        flowBehavior: 1,
        requiresExchangeRate: isFx
      };
    }

    const debitIsTill = resolvedDebit === tillCashCode;
    const creditIsTill = resolvedCredit === tillCashCode;
    if (debitIsTill === creditIsTill) {
      return {
        valid: false,
        errorCode: "INVALID_CASH_OPERATION_MAPPING",
        error: `L'opération [${op.code} - ${op.name}] doit impacter exactement un côté du compte caisse [${tillCashCode}].`,
        debitAccountCode: resolvedDebit,
        debitAccountName: resolvedDebitName,
        creditAccountCode: resolvedCredit,
        creditAccountName: resolvedCreditName,
        flowBehavior: 1,
        requiresExchangeRate: isFx
      };
    }

    return {
      valid: true,
      debitAccountCode: resolvedDebit,
      debitAccountName: resolvedDebitName,
      creditAccountCode: resolvedCredit,
      creditAccountName: resolvedCreditName,
      flowBehavior: debitIsTill ? 1 : -1,
      requiresExchangeRate: isFx
    };
  }

  /**
   * Builds the server-authoritative operational context for a physical till so the unified
   * CreateTransactionDialog can operate directly from the cashier workspace without duplicating
   * business rules, catalog filtering, or accounting mappings on the client.
   */
  public static async getTillOperationalContext(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    tillId: string;
    businessId?: string;
  }): Promise<TillOperationalContext> {
    const { auth, till } = await this.authorizeTillRead(params);
    const scopedBizId = till.business_id || auth.businessId;
    const roleNorm = normalizeRole(auth.role) || "";
    const tillCurrency = (String(till.currency || "HTG").trim().toUpperCase() === "USD" ? "USD" : "HTG") as "HTG" | "USD";
    const linkedAccountCode =
      (till.linked_account_code || "").trim() || CashAccountMapping.resolveTillAccount(tillCurrency).accountCode;

    let verifiedEmployeeId: string | null = null;
    let verifiedOperationalProfile: "teller" | "vendeur" | "polyvalent" | null = null;
    let profileBlockCode: string | null = null;
    let profileBlockReason: string | null = null;

    const isTeller = TELLER_ROLES.has(roleNorm);
    if (isTeller && !auth.isSuperAdmin) {
      try {
        const verified = await verifyServerEmployeeOperationalProfile({
          adminDb: params.adminDb,
          uid: auth.uid,
          email: params.actor?.email,
          businessId: scopedBizId,
          actorBranchId: (params.actor?.branch_id || params.actor?.branchId || "").trim() || undefined,
          actorRole: roleNorm,
          isSuperAdmin: auth.isSuperAdmin,
          capability: "cash"
        });
        verifiedEmployeeId = verified.employeeId || null;
        verifiedOperationalProfile = verified.operationalProfile;
      } catch (err: any) {
        if (err instanceof ServerProfileVerificationError) {
          profileBlockCode = err.code;
          profileBlockReason = err.message;
        } else {
          throw err;
        }
      }
    }

    // Check active session, pending outgoing transfers, recent teller transactions, and tenant catalog
    let activeSession: TillSession | null = null;
    if (till.active_session_id && params.adminDb && typeof params.adminDb.collection === "function") {
      try {
        const sessSnap = await params.adminDb.collection("till_sessions").doc(till.active_session_id).get();
        if (sessSnap && sessSnap.exists) {
          const sessData = { id: sessSnap.id || till.active_session_id, ...sessSnap.data() } as TillSession;
          if (sessData.business_id === scopedBizId && sessData.till_id === till.id) {
            activeSession = sessData;
          }
        }
      } catch {
        activeSession = null;
      }
    }

    let pendingReservedCents = 0;
    let pendingTransfersCount = 0;
    if (params.adminDb && typeof params.adminDb.collection === "function") {
      try {
        const trfCol = params.adminDb.collection("internal_transfers");
        if (trfCol && typeof trfCol.where === "function") {
          const trfSnap = await trfCol.where("business_id", "==", scopedBizId).get();
          for (const d of trfSnap?.docs || []) {
            const tr = typeof d.data === "function" ? d.data() : d.data;
            if (!tr) continue;
            const st = String(tr.status || "").toUpperCase();
            if (st !== "PENDING_APPROVAL" && st !== "PENDING" && st !== "PENDING_RECEIPT") continue;
            const isOutSrc =
              (!tr.source_type || String(tr.source_type).toUpperCase() === "TILL") &&
              tr.source_id === till.id;
            const isInDest =
              String(tr.destination_type || "").toUpperCase() === "TILL" &&
              tr.destination_id === till.id;
            if (isOutSrc || isInDest) {
              pendingTransfersCount += 1;
            }
            if (isOutSrc && String(tr.currency || "").toUpperCase() === tillCurrency) {
              pendingReservedCents += Math.round(Number(tr.amount_cents || 0));
            }
          }
        }
      } catch {
        // Non-fatal for read context; transaction endpoint re-verifies inside atomic tx
      }
    }

    const recentTransactions: TillOperationalContextRecentTx[] = [];
    if (params.adminDb && typeof params.adminDb.collection === "function") {
      try {
        const ttxCol = params.adminDb.collection("teller_transactions");
        if (ttxCol && typeof ttxCol.where === "function") {
          const ttxSnap = await ttxCol
            .where("business_id", "==", scopedBizId)
            .where("till_id", "==", till.id)
            .get();
          const rows = (ttxSnap?.docs || [])
            .map((d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) }))
            .filter((r: any) => String(r.status || "").toUpperCase() === "POSTED")
            .sort((a: any, b: any) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
            .slice(0, 5);
          for (const r of rows) {
            recentTransactions.push({
              id: r.id,
              createdAt: r.created_at || "",
              businessDate: r.business_date || getHaitiDateString(),
              transactionTypeCode: r.transaction_type_code,
              transactionTypeName: r.transaction_type_name,
              description: r.description || r.transaction_type_name || "Opération guichet",
              amountCents: Math.round(Number(r.amount_cents || 0)),
              currency: (String(r.currency || tillCurrency).toUpperCase() === "USD" ? "USD" : "HTG") as "HTG" | "USD",
              flowBehavior: r.flow_behavior === -1 ? -1 : 1,
              ledgerTransactionId: r.ledger_transaction_id
            });
          }
        }
      } catch {
        // Best-effort recent history preview
      }
    }

    // Verify individual till assignment ownership (same strict logic as postTellerCashOperation)
    const assignedTellerId = String(till.assigned_teller_id || "").trim();
    let actorOwnsTill = false;
    if (auth.isSuperAdmin) {
      actorOwnsTill = true;
    } else if (assignedTellerId) {
      if (assignedTellerId === auth.uid || (verifiedEmployeeId && assignedTellerId === verifiedEmployeeId)) {
        actorOwnsTill = true;
      } else if (params.adminDb && typeof params.adminDb.collection === "function") {
        try {
          const empSnap = await params.adminDb.collection("employees").doc(assignedTellerId).get();
          if (empSnap && empSnap.exists) {
            const empData = empSnap.data() || {};
            const linkedUid = String(empData.firebase_uid || empData.uid || empData.userId || "").trim();
            const empEmail = String(empData.email || "").trim().toLowerCase();
            const actorEmail = String(params.actor?.email || "").trim().toLowerCase();
            if ((linkedUid && linkedUid === auth.uid) || (actorEmail && empEmail && actorEmail === empEmail)) {
              actorOwnsTill = true;
              if (!verifiedEmployeeId) verifiedEmployeeId = assignedTellerId;
            }
          }
        } catch {
          actorOwnsTill = false;
        }
      }
    }

    // Load & filter operational catalog server-side via TransactionMappingEngine (Single Source of Truth)
    const allCatalog = await this.loadTenantTransactionTypes(params.adminDb, scopedBizId);
    const allowedOperations: CashierAllowedOperation[] = [];
    const effectiveProfileForCatalog = verifiedOperationalProfile || (isTeller ? "teller" : null);

    if (effectiveProfileForCatalog === "teller" && !profileBlockCode) {
      for (const op of allCatalog) {
        if (op.isActive === false) continue;
        if (this.isInternalTransferOrClearingType(op)) continue;
        const opCurr = String(op.currency || "ALL").trim().toUpperCase();
        if (opCurr !== "ALL" && opCurr !== tillCurrency) continue;

        const profileCheck = TransactionMappingEngine.isOperationAllowedForProfile(
          op,
          "teller",
          roleNorm
        );
        if (!profileCheck.isAllowed) continue;

        const accounting = this.resolveTillOperationAccounting(op, till);
        if (!accounting.valid) continue;

        allowedOperations.push({
          id: op.id,
          code: op.code,
          name: op.name,
          category: op.category,
          behavior: accounting.flowBehavior,
          currency: (opCurr === "HTG" || opCurr === "USD" ? opCurr : "ALL") as "HTG" | "USD" | "ALL",
          description: op.description || "",
          resolvedDebitAccountCode: accounting.debitAccountCode,
          resolvedDebitAccountName: accounting.debitAccountName,
          resolvedCreditAccountCode: accounting.creditAccountCode,
          resolvedCreditAccountName: accounting.creditAccountName,
          requiresExchangeRate: accounting.requiresExchangeRate
        });
      }
    }

    // Determine authoritative canCreateTransaction & blockReason
    let canCreateTransaction = true;
    let blockCode: string | null = null;
    let blockReason: string | null = null;

    if (!auth.isSuperAdmin && !isTeller) {
      canCreateTransaction = false;
      blockCode = "FORBIDDEN_ROLE";
      blockReason = `Le rôle [${roleNorm}] dispose de droits de supervision/administration mais n'est pas autorisé à exécuter des opérations de guichet individuel (réservé au caissier affecté).`;
    } else if (profileBlockCode) {
      canCreateTransaction = false;
      blockCode = profileBlockCode;
      blockReason = profileBlockReason || "Profil opérationnel 'teller' requis pour opérer une caisse.";
    } else if (till.status === "LOCKED") {
      canCreateTransaction = false;
      blockCode = "TILL_LOCKED";
      blockReason = `La caisse "${till.name}" est actuellement suspendue ou verrouillée.`;
    } else if (!assignedTellerId) {
      canCreateTransaction = false;
      blockCode = "TILL_UNASSIGNED";
      blockReason = `La caisse "${till.name}" n'est affectée à aucun caissier.`;
    } else if (!actorOwnsTill) {
      canCreateTransaction = false;
      blockCode = "TILL_ASSIGNED_TO_ANOTHER_TELLER";
      blockReason = `Cette caisse est affectée à un autre caissier (${till.assigned_teller_name || assignedTellerId}).`;
    } else if (till.status !== "OPEN" || !till.active_session_id) {
      canCreateTransaction = false;
      blockCode = "TILL_NOT_OPEN";
      blockReason = `Aucune session active n'est ouverte sur la caisse "${till.name}". Ouvrez d'abord une session de caisse.`;
    } else if (activeSession && activeSession.status !== "ACTIVE") {
      canCreateTransaction = false;
      blockCode = "TILL_SESSION_INACTIVE";
      blockReason = `La session [${activeSession.id}] n'est pas active (statut: ${activeSession.status}).`;
    } else if (allowedOperations.length === 0) {
      canCreateTransaction = false;
      blockCode = "NO_ALLOWED_OPERATIONS";
      blockReason = `Aucune opération du catalogue n'est autorisée pour votre profil sur cette caisse ${tillCurrency}.`;
    }

    const balanceCents = Math.round(Number(till.balance_cents || 0));
    const availableBalanceCents = Math.max(0, balanceCents - pendingReservedCents);
    const employeeName =
      till.assigned_teller_name ||
      params.actor?.email ||
      auth.uid;

    return {
      businessId: scopedBizId,
      actorUid: auth.uid,
      employeeId: verifiedEmployeeId,
      employeeName,
      effectiveRole: roleNorm,
      operationalProfile: verifiedOperationalProfile,
      businessDate: getHaitiDateString(),
      till: {
        id: till.id,
        name: till.name,
        currency: tillCurrency,
        branchId: till.branch_id,
        departmentId: (till as any).department_id || (till as any).departmentId || null,
        status: till.status,
        linkedAccountCode,
        balanceCents,
        pendingReservedCents,
        availableBalanceCents,
        assignedTellerId: assignedTellerId || null,
        assignedTellerName: till.assigned_teller_name || null
      },
      session: activeSession
        ? {
            id: activeSession.id,
            status: activeSession.status,
            openedAt: activeSession.opened_at,
            businessDate: activeSession.business_date,
            openingBalanceCents: Math.round(Number(activeSession.opening_balance_cents || 0)),
            totalInflowsCents: Math.round(Number(activeSession.total_inflows_cents || 0)),
            totalOutflowsCents: Math.round(Number(activeSession.total_outflows_cents || 0)),
            expectedClosingCents: Math.round(Number(activeSession.expected_closing_cents || balanceCents))
          }
        : null,
      canCreateTransaction,
      blockCode,
      blockReason,
      allowedOperations,
      permissions: {
        canSwitchProfile: false,
        canEditAccounts: false,
        canSelectTill: false,
        canSelectCurrency: false,
        canInitiateTransfers:
          auth.isSuperAdmin ||
          ["OWNER", "ADMIN", "MANAGER", "MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER"].includes(roleNorm),
        canApproveTransfers: auth.isSuperAdmin || canApproveInternalTransferRole(roleNorm),
        canSuperviseTill: auth.isSuperAdmin || canSuperviseTillLifecycleRole(roleNorm),
        isReadOnly: roleNorm === "AUDITOR" || !canCreateTransaction
      },
      recentTransactions,
      pendingTransfersCount
    };
  }

  /**
   * P0-2.3 + Unified Operational Cashier Engine:
   * Atomic Teller Cash Operation — resolves catalog & double-entry mapping server-side,
   * validates active till session & open accounting period, enforces available liquidity,
   * and writes ONE balanced GL entry + teller_transactions + cash_tills balance + till_sessions totals
   * + forensic audit log + idempotency key in a SINGLE Firestore transaction.
   */
  public static async postTellerCashOperation(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<UnifiedCashierTransactionResult> {
    const body = params.body || {};
    const tillId = typeof body.tillId === "string" ? body.tillId.trim() : "";
    const amountCents = body.amountCents;
    if (!tillId) {
      throw new FinopsException("MISSING_TILL_ID", "L'identifiant de la caisse est requis.");
    }
    if (typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new FinopsException("INVALID_AMOUNT_CENTS", "Montant en centimes invalide.");
    }

    const targetBusinessId = resolveTargetBusinessId(params.actor, body);
    const branchHint = typeof body.branchId === "string" ? body.branchId.trim() : (params.actor?.branch_id || params.actor?.branchId || "").trim();
    const baseAuth = BackendAuthorizationService.authorize({
      actor: params.actor,
      operation: "LEDGER_READ",
      targetBusinessId,
      claimedRole: body.role,
      claimedBusinessId: body.businessId ?? body.business_id
    });

    const roleNorm = normalizeRole(baseAuth.role) || "";
    if (!baseAuth.isSuperAdmin && !TELLER_ROLES.has(roleNorm)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${roleNorm || "AUCUN"}] n'est pas autorisé à exécuter des opérations de guichet sur une caisse individuelle.`
      );
    }

    let verifiedActorEmployeeId: string | undefined;
    let verifiedActorBranchId: string | undefined;
    let verifiedOperationalProfile: "teller" | "vendeur" | "polyvalent" | undefined;
    try {
      const verified = await verifyServerEmployeeOperationalProfile({
        adminDb: params.adminDb,
        uid: baseAuth.uid,
        email: params.actor?.email,
        businessId: baseAuth.businessId,
        actorBranchId: (params.actor?.branch_id || params.actor?.branchId || "").trim() || undefined,
        claimedBranchId: branchHint || undefined,
        actorRole: roleNorm,
        isSuperAdmin: baseAuth.isSuperAdmin,
        claimedRole: body.role,
        claimedProfile: body.operatorProfile,
        capability: "cash"
      });
      verifiedActorEmployeeId = verified.employeeId;
      verifiedActorBranchId = verified.branchId;
      verifiedOperationalProfile = verified.operationalProfile || undefined;
    } catch (err: any) {
      if (err instanceof ServerProfileVerificationError) {
        throw new FinopsException(err.code, err.message);
      }
      throw err;
    }

    const authPre = BackendAuthorizationService.authorize({
      actor: params.actor,
      operation: "CASH_OPERATE",
      targetBusinessId: baseAuth.businessId,
      targetBranchId: verifiedActorBranchId || branchHint,
      operationalProfile: verifiedOperationalProfile,
      claimedRole: body.role,
      claimedBusinessId: body.businessId ?? body.business_id
    });

    // Detect Unified Catalog Mode (when transactionTypeCode or transactionTypeId is provided)
    const requestedTypeCode =
      typeof body.transactionTypeCode === "string" && body.transactionTypeCode.trim()
        ? body.transactionTypeCode.trim()
        : typeof body.transaction_type_code === "string" && body.transaction_type_code.trim()
        ? body.transaction_type_code.trim()
        : "";
    const requestedTypeId =
      typeof body.transactionTypeId === "string" && body.transactionTypeId.trim()
        ? body.transactionTypeId.trim()
        : typeof body.transaction_type_id === "string" && body.transaction_type_id.trim()
        ? body.transaction_type_id.trim()
        : "";
    const isUnifiedCatalogMode = Boolean(requestedTypeCode || requestedTypeId);

    // Pre-resolve catalog operation server-side before starting transaction
    let resolvedCatalogOp: TransactionTypeItem | null = null;
    if (isUnifiedCatalogMode) {
      const catalog = await this.loadTenantTransactionTypes(params.adminDb, authPre.businessId);
      resolvedCatalogOp =
        catalog.find(
          (item) =>
            (requestedTypeId && item.id === requestedTypeId) ||
            (requestedTypeCode && item.code === requestedTypeCode)
        ) || null;

      if (!resolvedCatalogOp) {
        throw new FinopsException(
          "TRANSACTION_TYPE_NOT_FOUND",
          `Type de transaction introuvable dans le catalogue entreprise (${requestedTypeCode || requestedTypeId}).`
        );
      }
      if (resolvedCatalogOp.isActive === false) {
        throw new FinopsException(
          "TRANSACTION_TYPE_INACTIVE",
          `Le type de transaction [${resolvedCatalogOp.code} - ${resolvedCatalogOp.name}] est désactivé.`
        );
      }
      if (this.isInternalTransferOrClearingType(resolvedCatalogOp)) {
        throw new FinopsException(
          "INTERNAL_TRANSFER_WORKFLOW_REQUIRED",
          `Les transferts internes et comptes de compensation (${resolvedCatalogOp.code}) doivent impérativement passer par le workflow Transfert Interne avec approbation Maker-Checker.`
        );
      }
      const profileCheck = TransactionMappingEngine.isOperationAllowedForProfile(
        resolvedCatalogOp,
        verifiedOperationalProfile || "teller",
        roleNorm
      );
      if (!profileCheck.isAllowed) {
        throw new FinopsException(
          "OPERATION_FORBIDDEN_FOR_PROFILE",
          profileCheck.reason || `L'opération [${resolvedCatalogOp.code}] n'est pas autorisée pour votre profil opérationnel.`
        );
      }

      // Reject client attempt to supply custom/forged debit or credit account codes in unified cashier mode
      const clientDebit = typeof body.debitAccountCode === "string" ? body.debitAccountCode.trim() : typeof body.debit_account_code === "string" ? body.debit_account_code.trim() : "";
      const clientCredit = typeof body.creditAccountCode === "string" ? body.creditAccountCode.trim() : typeof body.credit_account_code === "string" ? body.credit_account_code.trim() : "";
      if ((clientDebit || clientCredit) && !authPre.isSuperAdmin) {
        throw new FinopsException(
          "CLIENT_ACCOUNT_OVERRIDE_FORBIDDEN",
          "Les comptes comptables Débit/Crédit sont déterminés automatiquement par le serveur et ne peuvent pas être modifiés par le caissier."
        );
      }
    } else if (
      (typeof body.category === "string" && body.category.trim().toLowerCase() === "internal transfers") ||
      String(body.debitAccountCode || "").trim() === "1910" ||
      String(body.creditAccountCode || "").trim() === "1910"
    ) {
      throw new FinopsException(
        "INTERNAL_TRANSFER_WORKFLOW_REQUIRED",
        "Les transferts internes (compte 1910) doivent passer par le module Transfert Interne avec approbation Maker-Checker."
      );
    }

    // Validate optional exchange rate strictly for FX operations (never accept <= 0 or NaN)
    const rawExchangeRate = body.exchangeRate ?? body.exchange_rate;
    let validatedExchangeRate: number | undefined;
    if (rawExchangeRate !== undefined && rawExchangeRate !== null && rawExchangeRate !== "") {
      const parsedRate = Number(rawExchangeRate);
      if (!Number.isFinite(parsedRate) || parsedRate <= 0) {
        throw new FinopsException(
          "INVALID_EXCHANGE_RATE",
          "Le taux de change appliqué doit être un nombre strictement positif."
        );
      }
      validatedExchangeRate = parsedRate;
    }

    const legacyFlowBehavior: 1 | -1 = body.flowBehavior === -1 ? -1 : 1;
    const requestedSessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : typeof body.session_id === "string" && body.session_id.trim()
        ? body.session_id.trim()
        : "";
    const periodKey = resolvePeriodKeyFromIsoDate(undefined, params.nowMs);

    const execRes = await FinancialTransactionContext.execute<
      {
        till: CashTill;
        tillRef: any;
        session: TillSession | null;
        sessionRef: any | null;
        pendingReservedCents: number;
        periodClosed: boolean;
        periodKey: string;
        accounting: {
          debitAccountCode: string;
          debitAccountName: string;
          creditAccountCode: string;
          creditAccountName: string;
          flowBehavior: 1 | -1;
          requiresExchangeRate: boolean;
        };
      },
      Omit<UnifiedCashierTransactionResult, "replayed">
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        operation: "CASH_OPERATE",
        targetBusinessId: authPre.businessId,
        targetBranchId: verifiedActorBranchId || branchHint,
        operationalProfile: verifiedOperationalProfile
      },
      operationName: "POST_TELLER_CASH_OPERATION",
      idempotencyKey: params.idempotencyKey,
      requestPayload: {
        tillId,
        sessionId: requestedSessionId || undefined,
        amountCents,
        flowBehavior: isUnifiedCatalogMode ? resolvedCatalogOp?.behavior : legacyFlowBehavior,
        transactionTypeCode: resolvedCatalogOp?.code,
        transactionTypeId: resolvedCatalogOp?.id,
        currency: body.currency,
        debitAccountCode: isUnifiedCatalogMode ? undefined : body.debitAccountCode,
        creditAccountCode: isUnifiedCatalogMode ? undefined : body.creditAccountCode,
        businessReference: body.businessReference,
        description: typeof body.description === "string" ? body.description.trim() : undefined,
        exchangeRate: validatedExchangeRate
      },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const tillRef = params.adminDb.collection("cash_tills").doc(tillId);
        const snap = await transaction.get(tillRef);
        if (!snap || !snap.exists) {
          throw new FinopsException("TILL_NOT_FOUND", `Caisse [${tillId}] introuvable.`);
        }
        const till = { id: tillId, ...snap.data() } as CashTill;
        if (till.business_id !== auth.businessId) {
          throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit.");
        }
        if (till.status === "LOCKED") {
          throw new FinopsException("TILL_LOCKED", `La caisse "${till.name}" est suspendue ou verrouillée.`);
        }
        if (till.status !== "OPEN" || !till.active_session_id) {
          throw new FinopsException("TILL_NOT_OPEN", "La caisse doit être ouverte avec une session active pour cette opération.");
        }
        if (requestedSessionId && requestedSessionId !== till.active_session_id) {
          throw new FinopsException(
            "TILL_SESSION_CONFLICT",
            `Conflit de session de caisse : la session demandée [${requestedSessionId}] ne correspond plus à la session active [${till.active_session_id}].`
          );
        }

        if (!auth.isSuperAdmin && isBranchScopedTellerRole(auth.role)) {
          const actorBranch = (verifiedActorBranchId || params.actor?.branch_id || params.actor?.branchId || "").trim();
          if (!actorBranch || actorBranch !== (till.branch_id || "").trim()) {
            throw new FinopsException(
              "FORBIDDEN_BRANCH_ACCESS",
              `Opération refusée : la caisse [${tillId}] appartient à une autre succursale.`
            );
          }
        }

        const assignedTellerId = String(till.assigned_teller_id || "").trim();
        if (!assignedTellerId) {
          throw new FinopsException(
            "TILL_UNASSIGNED",
            "Opération refusée : cette caisse n'est affectée à aucun caissier."
          );
        }

        if (!auth.isSuperAdmin) {
          const directMatch =
            assignedTellerId === auth.uid ||
            (verifiedActorEmployeeId !== undefined && assignedTellerId === verifiedActorEmployeeId);
          if (!directMatch) {
            const empSnap = await transaction.get(
              params.adminDb.collection("employees").doc(assignedTellerId)
            );
            const empData = empSnap?.exists ? empSnap.data() : null;
            const linkedUid = String(empData?.firebase_uid || empData?.uid || empData?.userId || "").trim();
            if (!linkedUid || linkedUid !== auth.uid) {
              throw new FinopsException(
                "TILL_ASSIGNED_TO_ANOTHER_TELLER",
                `Opération refusée : cette caisse est affectée à un autre caissier.`
              );
            }
          }
        }

        // Verify till_sessions/{active_session_id} inside the atomic transaction
        const sessionRef = params.adminDb.collection("till_sessions").doc(till.active_session_id);
        const sessionSnap = await transaction.get(sessionRef);
        let session: TillSession | null = null;
        if (sessionSnap && sessionSnap.exists) {
          session = { id: till.active_session_id, ...sessionSnap.data() } as TillSession;
          if (session.business_id !== auth.businessId || session.till_id !== till.id) {
            throw new FinopsException(
              "TILL_SESSION_CONFLICT",
              `Incohérence sur la session active [${till.active_session_id}] de la caisse.`
            );
          }
          if (String(session.status || "").toUpperCase() !== "ACTIVE") {
            throw new FinopsException(
              "TILL_SESSION_INACTIVE",
              `La session de caisse [${till.active_session_id}] n'est plus active (statut: ${session.status}).`
            );
          }
          if (session.currency && String(session.currency).toUpperCase() !== String(till.currency).toUpperCase()) {
            throw new FinopsException(
              "CURRENCY_MISMATCH",
              `Incohérence de devise entre la session (${session.currency}) et la caisse (${till.currency}).`
            );
          }
        } else if (isUnifiedCatalogMode || requestedSessionId) {
          throw new FinopsException(
            "TILL_SESSION_NOT_FOUND",
            `Session de caisse active [${till.active_session_id}] introuvable. Veuillez rouvrir une session valide.`
          );
        }

        // Verify accounting period is open (fail-closed against closed periods)
        const periodRef = params.adminDb
          .collection(ACCOUNTING_PERIODS_COLLECTION)
          .doc(buildAccountingPeriodDocId(auth.businessId, periodKey));
        const periodSnap = await transaction.get(periodRef);
        const periodClosed = Boolean(
          periodSnap && periodSnap.exists && String(periodSnap.data()?.status || "").toUpperCase() === "CLOSED"
        );

        // Authoritative accounting resolution
        const tillCurrency = (String(till.currency || "HTG").trim().toUpperCase() === "USD" ? "USD" : "HTG") as "HTG" | "USD";
        const tillCashAccount =
          (till.linked_account_code || "").trim() || CashAccountMapping.resolveTillAccount(tillCurrency).accountCode;

        let accounting: {
          debitAccountCode: string;
          debitAccountName: string;
          creditAccountCode: string;
          creditAccountName: string;
          flowBehavior: 1 | -1;
          requiresExchangeRate: boolean;
        };

        if (isUnifiedCatalogMode && resolvedCatalogOp) {
          const opCurr = String(resolvedCatalogOp.currency || "ALL").trim().toUpperCase();
          if (opCurr !== "ALL" && opCurr !== tillCurrency) {
            throw new FinopsException(
              "CURRENCY_MISMATCH",
              `L'opération [${resolvedCatalogOp.code}] est restreinte à la devise ${opCurr} et ne peut pas être exécutée sur une caisse ${tillCurrency}.`
            );
          }
          const resolved = this.resolveTillOperationAccounting(resolvedCatalogOp, till);
          if (!resolved.valid) {
            throw new FinopsException(
              resolved.errorCode || "INVALID_CASH_OPERATION_MAPPING",
              resolved.error || "Mapping comptable invalide pour cette opération."
            );
          }
          accounting = {
            debitAccountCode: resolved.debitAccountCode,
            debitAccountName: resolved.debitAccountName,
            creditAccountCode: resolved.creditAccountCode,
            creditAccountName: resolved.creditAccountName,
            flowBehavior: resolved.flowBehavior,
            requiresExchangeRate: resolved.requiresExchangeRate
          };
        } else {
          const debitCode =
            typeof body.debitAccountCode === "string" && body.debitAccountCode.trim()
              ? body.debitAccountCode.trim()
              : legacyFlowBehavior === 1
              ? tillCashAccount
              : "2010";
          const creditCode =
            typeof body.creditAccountCode === "string" && body.creditAccountCode.trim()
              ? body.creditAccountCode.trim()
              : legacyFlowBehavior === 1
              ? "4010"
              : tillCashAccount;
          accounting = {
            debitAccountCode: debitCode,
            debitAccountName: debitCode,
            creditAccountCode: creditCode,
            creditAccountName: creditCode,
            flowBehavior: legacyFlowBehavior,
            requiresExchangeRate: false
          };
        }

        // Compute pending_reserved from outgoing PENDING_APPROVAL internal_transfers so reserved funds cannot be double-spent
        let pendingReservedCents = 0;
        if (accounting.flowBehavior === -1) {
          const transfersCol = params.adminDb.collection("internal_transfers");
          if (typeof transfersCol?.where === "function") {
            const q = transfersCol
              .where("business_id", "==", auth.businessId)
              .where("source_id", "==", till.id);
            const trSnap = await transaction.get(q);
            const docs = trSnap?.docs || [];
            for (const d of docs) {
              const tr = typeof d.data === "function" ? d.data() : d.data;
              if (!tr) continue;
              if (tr.source_type && String(tr.source_type).toUpperCase() !== "TILL") continue;
              if (String(tr.currency || "").toUpperCase() !== String(till.currency || "").toUpperCase()) continue;
              const st = String(tr.status || "").toUpperCase();
              if (st === "PENDING_APPROVAL" || st === "PENDING" || st === "PENDING_RECEIPT") {
                pendingReservedCents += Math.round(Number(tr.amount_cents || 0));
              }
            }
          }
        }

        return {
          till,
          tillRef,
          session,
          sessionRef: session ? sessionRef : null,
          pendingReservedCents,
          periodClosed,
          periodKey,
          accounting
        };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        if (reads.periodClosed) {
          throw new FinopsException(
            "ACCOUNTING_PERIOD_CLOSED",
            `Opération refusée : la période comptable [${reads.periodKey}] est clôturée.`
          );
        }

        const till = reads.till;
        const { debitAccountCode, creditAccountCode, flowBehavior } = reads.accounting;
        const currentBalance = Math.round(Number(till.balance_cents ?? 0));
        const delta = flowBehavior === 1 ? amountCents : -amountCents;
        const newBalanceCents = currentBalance + delta;

        if (flowBehavior === -1) {
          const availableBalanceCents = Math.max(0, currentBalance - (reads.pendingReservedCents || 0));
          if (amountCents > availableBalanceCents) {
            throw new FinopsException(
              "INSUFFICIENT_AVAILABLE_BALANCE",
              `Solde disponible insuffisant (${availableBalanceCents}c disponible après ${reads.pendingReservedCents || 0}c réservés, ${amountCents}c requis).`
            );
          }
        }
        if (newBalanceCents < 0) {
          throw new FinopsException(
            "INSUFFICIENT_TILL_BALANCE",
            `Solde caisse insuffisant (${currentBalance}c < ${amountCents}c).`
          );
        }

        const effectiveDescription =
          typeof body.description === "string" && body.description.trim()
            ? body.description.trim()
            : resolvedCatalogOp?.name || "Opération guichet";
        const effectiveCategory = resolvedCatalogOp?.category || (typeof body.category === "string" ? body.category : "CASH_OPERATION");
        const businessReference =
          typeof body.businessReference === "string" && body.businessReference.trim()
            ? body.businessReference.trim()
            : `TTX_${till.id}_${Date.now()}`;

        const blueprint = AccountingValidator.validateLedgerIntent({
          rawClientPayload: body,
          businessId: auth.businessId,
          branchId: till.branch_id,
          currency: body.currency || till.currency,
          expectedCurrency: till.currency,
          amountCents,
          debitAccountCode,
          creditAccountCode,
          businessReference,
          type: flowBehavior === 1 ? "INCOME" : "EXPENSE",
          description: effectiveDescription,
          category: effectiveCategory,
          source: "SYSTEM",
          tillId: till.id,
          tillSessionId: till.active_session_id
        });

        const glId = `tx_ttx_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
        const ttxId = `ttx_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
        const businessDate = getHaitiDateString(new Date(serverIsoDate));
        const operatorName =
          till.assigned_teller_name ||
          (typeof body.operatorName === "string" && body.operatorName.trim() ? body.operatorName.trim() : "") ||
          params.actor?.email ||
          auth.uid;
        const departmentId =
          typeof body.departmentId === "string" && body.departmentId.trim()
            ? body.departmentId.trim()
            : typeof body.department_id === "string" && body.department_id.trim()
            ? body.department_id.trim()
            : undefined;
        const customerName =
          typeof body.customerName === "string" && body.customerName.trim()
            ? body.customerName.trim()
            : typeof body.customer_name === "string" && body.customer_name.trim()
            ? body.customer_name.trim()
            : undefined;

        const baseGlEntry = AccountingValidator.buildOfficialLedgerEntry({
          id: glId,
          blueprint,
          signerId: auth.uid,
          serverIsoDate
        });

        const enrichedGlEntry: Record<string, any> = {
          ...baseGlEntry,
          postedAt: serverIsoDate,
          teller_transaction_id: ttxId,
          ...(resolvedCatalogOp
            ? {
                transaction_type_id: resolvedCatalogOp.id,
                transaction_type_code: resolvedCatalogOp.code,
                transaction_type_name: resolvedCatalogOp.name
              }
            : {}),
          ...(verifiedActorEmployeeId ? { employeeId: verifiedActorEmployeeId } : {}),
          employeeName: operatorName,
          ...(departmentId ? { departmentId, department_id: departmentId } : {}),
          ...(verifiedOperationalProfile ? { operational_profile: verifiedOperationalProfile } : {}),
          ...(validatedExchangeRate !== undefined ? { exchange_rate: validatedExchangeRate } : {}),
          metadata: {
            ...(baseGlEntry.metadata || {}),
            tellerTransactionId: ttxId,
            tillId: till.id,
            tillName: till.name,
            sessionId: till.active_session_id,
            ...(resolvedCatalogOp ? { transactionTypeCode: resolvedCatalogOp.code } : {}),
            ...(customerName ? { customerName } : {}),
            ...(validatedExchangeRate !== undefined ? { exchangeRate: validatedExchangeRate } : {})
          }
        };

        const tellerTxRecord: Record<string, any> = {
          id: ttxId,
          business_id: auth.businessId,
          branch_id: till.branch_id,
          till_id: till.id,
          session_id: till.active_session_id,
          operator_id: auth.uid,
          operator_name: operatorName,
          ...(verifiedActorEmployeeId ? { employee_id: verifiedActorEmployeeId } : {}),
          ...(departmentId ? { department_id: departmentId } : {}),
          ...(resolvedCatalogOp
            ? {
                transaction_type_id: resolvedCatalogOp.id,
                transaction_type_code: resolvedCatalogOp.code,
                transaction_type_name: resolvedCatalogOp.name
              }
            : {}),
          category: effectiveCategory,
          description: effectiveDescription,
          amount_cents: amountCents,
          currency: blueprint.currency,
          flow_behavior: flowBehavior,
          debit_account_code: debitAccountCode,
          credit_account_code: creditAccountCode,
          ledger_transaction_id: glId,
          business_date: businessDate,
          business_reference: blueprint.businessReference,
          ...(customerName ? { customer_name: customerName } : {}),
          ...(validatedExchangeRate !== undefined ? { exchange_rate: validatedExchangeRate } : {}),
          status: "POSTED",
          created_at: serverIsoDate
        };

        transaction.set(params.adminDb.collection("ledger_transactions").doc(glId), enrichedGlEntry);
        transaction.set(params.adminDb.collection("teller_transactions").doc(ttxId), tellerTxRecord);
        transaction.set(
          reads.tillRef,
          { balance_cents: newBalanceCents, updated_at: serverIsoDate },
          { merge: true }
        );

        // Keep active till_sessions running totals atomically synchronized with till movements
        if (reads.session && reads.sessionRef) {
          const prevIn = Math.round(Number(reads.session.total_inflows_cents || 0));
          const prevOut = Math.round(Number(reads.session.total_outflows_cents || 0));
          const nextIn = flowBehavior === 1 ? prevIn + amountCents : prevIn;
          const nextOut = flowBehavior === -1 ? prevOut + amountCents : prevOut;
          const openingBal = Math.round(Number(reads.session.opening_balance_cents || 0));
          transaction.set(
            reads.sessionRef,
            {
              total_inflows_cents: nextIn,
              total_outflows_cents: nextOut,
              expected_closing_cents: openingBal + nextIn - nextOut,
              updated_at: serverIsoDate
            },
            { merge: true }
          );
        }

        const newAvailableBalanceCents = Math.max(0, newBalanceCents - (reads.pendingReservedCents || 0));

        return {
          result: {
            transactionId: ttxId,
            ledgerTransactionId: glId,
            newBalanceCents,
            availableBalanceCents: newAvailableBalanceCents,
            debitAccountCode,
            creditAccountCode,
            flowBehavior,
            currency: blueprint.currency,
            sessionId: till.active_session_id,
            transactionTypeCode: resolvedCatalogOp?.code,
            transactionTypeName: resolvedCatalogOp?.name,
            businessReference: blueprint.businessReference,
            postedAt: serverIsoDate
          },
          audit: {
            action: "TELLER_CASH_OPERATION_POSTED",
            referenceId: ttxId,
            status: "SUCCESS",
            details: `Opération guichet ${ttxId} [${resolvedCatalogOp?.code || "CASH"}] (${flowBehavior === 1 ? "+" : "-"}${amountCents}c ${blueprint.currency}, D:${debitAccountCode}/C:${creditAccountCode})`,
            beforeState: { balance_cents: currentBalance },
            afterState: {
              balance_cents: newBalanceCents,
              ledgerTransactionId: glId,
              sessionId: till.active_session_id,
              transactionTypeCode: resolvedCatalogOp?.code || null,
              debitAccountCode,
              creditAccountCode
            }
          }
        };
      }
    });

    return {
      replayed: execRes.replayed,
      ...execRes.result
    };
  }

  /**
   * P0-2.7: Backend-owned CashSettlement upsert (replaces direct Client SDK writes).
   */
  public static async saveSettlement(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ replayed: boolean; settlement: Record<string, any> }> {
    const body = params.body || {};
    const settlementId = typeof body.id === "string" ? body.id.trim() : "";
    if (!settlementId) {
      throw new FinopsException("MISSING_SETTLEMENT_ID", "L'identifiant du règlement (settlement.id) est requis.");
    }

    const targetBusinessId = resolveTargetBusinessId(params.actor, body);
    const targetBranchId =
      typeof body.branch_id === "string" && body.branch_id.trim()
        ? body.branch_id.trim()
        : typeof body.branchId === "string" && body.branchId.trim()
          ? body.branchId.trim()
          : (params.actor?.branch_id || params.actor?.branchId || "").trim();

    const preAuth = BackendAuthorizationService.authorize({
      actor: params.actor,
      operation: "LEDGER_WRITE",
      targetBusinessId,
      targetBranchId,
      claimedRole: body.role,
      claimedBusinessId: body.business_id ?? body.businessId
    });

    const type = typeof body.type === "string" ? body.type.trim().toUpperCase() : "";
    if (type !== "CASH_IN" && type !== "CASH_OUT") {
      throw new FinopsException("INVALID_SETTLEMENT_TYPE", "Le type de règlement doit être CASH_IN ou CASH_OUT.");
    }

    const amountCents = Number(body.amount_cents);
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      throw new FinopsException("INVALID_AMOUNT", "Le montant amount_cents doit être un entier positif.");
    }

    const currency = typeof body.currency === "string" ? body.currency.trim().toUpperCase() : "";
    if (currency !== "HTG" && currency !== "USD") {
      throw new FinopsException("INVALID_CURRENCY", "La devise doit être HTG ou USD.");
    }

    const method = typeof body.method === "string" ? body.method.trim().toUpperCase() : "";
    if (!["BANK_TRANSFER", "CASH", "CHECK", "MOBILE_MONEY"].includes(method)) {
      throw new FinopsException("INVALID_METHOD", "Méthode de règlement invalide.");
    }

    const category = typeof body.category === "string" ? body.category.trim().toUpperCase() : "";
    if (
      ![
        "SALES_COLLECTION",
        "SUPPLIER_PAYMENT",
        "PAYROLL_PAYMENT",
        "ADVANCE_PAYMENT",
        "RENT",
        "TRANSFER",
        "OTHER"
      ].includes(category)
    ) {
      throw new FinopsException("INVALID_CATEGORY", "Catégorie de règlement invalide.");
    }

    const date = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date.trim())
      ? body.date.trim()
      : "";
    if (!date) {
      throw new FinopsException("INVALID_DATE", "La date doit être au format YYYY-MM-DD.");
    }

    const reference = typeof body.reference === "string" ? body.reference.trim() : "";
    if (!reference) {
      throw new FinopsException("INVALID_REFERENCE", "La référence du règlement est obligatoire.");
    }

    const execRes = await FinancialTransactionContext.execute<
      { ref: any; existing: Record<string, any> | null },
      { settlement: Record<string, any> }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        operation: "LEDGER_WRITE",
        targetBusinessId: preAuth.businessId,
        targetBranchId,
        claimedRole: body.role,
        claimedBusinessId: body.business_id ?? body.businessId
      },
      operationName: "CASH_SETTLEMENT_UPSERT",
      idempotencyKey: params.idempotencyKey || `settlement_${settlementId}`,
      requestPayload: {
        id: settlementId,
        business_id: preAuth.businessId,
        date,
        type,
        amount_cents: amountCents,
        currency,
        method,
        reference,
        category
      },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const ref = params.adminDb.collection("cash_settlements").doc(settlementId);
        const snap = await transaction.get(ref);
        const existing = snap && snap.exists ? (snap.data() as Record<string, any>) : null;
        if (existing && existing.business_id && existing.business_id !== auth.businessId) {
          throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit.");
        }
        return { ref, existing };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const record: Record<string, any> = {
          id: settlementId,
          business_id: auth.businessId,
          date,
          type,
          amount_cents: amountCents,
          currency,
          method,
          reference,
          category,
          created_at: reads.existing?.created_at || serverIsoDate,
          created_by: reads.existing?.created_by || auth.uid,
          updated_at: serverIsoDate,
          updated_by: auth.uid
        };

        for (const optKey of [
          "linked_invoice_id",
          "linked_bill_id",
          "linked_payroll_cycle_id",
          "linked_advance_id",
          "employee_id",
          "department_id",
          "metadata"
        ]) {
          if (body[optKey] !== undefined) {
            record[optKey] = body[optKey];
          }
        }

        transaction.set(reads.ref, record, { merge: true });

        return {
          result: { settlement: record },
          audit: {
            action: "CASH_SETTLEMENT_SAVED",
            referenceId: settlementId,
            status: "SUCCESS",
            details: `Règlement ${settlementId} (${type} ${amountCents}c ${currency}) enregistré par backend`,
            beforeState: reads.existing || null,
            afterState: record
          }
        };
      }
    });

    return {
      replayed: execRes.replayed,
      settlement: execRes.result.settlement
    };
  }

  private static mapCashInfrastructureError(
    err: any,
    fallbackCode: string,
    fallbackMessage: string
  ): FinopsException {
    if (err instanceof FinopsException) return err;
    const classified = classifyFirebaseBackendError(err, { quotaHttpStatus: 429 });
    if (classified.isInfrastructureError) {
      return new FinopsException(classified.code, classified.message);
    }
    return new FinopsException(fallbackCode, fallbackMessage);
  }

  /**
   * Authoritative server-side verification that an actor is the real assigned teller for a till.
   * Supports direct UID assignment, employee doc IDs via firebase_uid / uid / userId / user_id,
   * users/{uid}.employee_id binding, and strictly verified email (emailVerified === true)
   * within the same tenant when the employee record is not already bound to another UID.
   * Never grants access on an unverified email or inactive/cross-tenant employee record.
   */
  public static async verifyActorAssignedToTill(params: {
    adminDb: any;
    actor: {
      uid: string;
      email?: string;
      emailVerified?: boolean;
      business_id?: string;
    };
    till: Pick<CashTill, "id" | "business_id" | "assigned_teller_id">;
  }): Promise<boolean> {
    const actorUid = String(params.actor?.uid || "").trim();
    const assignedId = String(params.till?.assigned_teller_id || "").trim();
    const tillBizId = String(params.till?.business_id || "").trim();

    if (!actorUid || !assignedId) {
      return false;
    }

    // 1. Direct UID match
    if (assignedId === actorUid) {
      return true;
    }

    const inactiveStatuses = new Set([
      "INACTIVE",
      "SUSPENDED",
      "TERMINATED",
      "DISABLED",
      "REVOKED",
      "ARCHIVED"
    ]);

    const readDocSafe = async (collPath: string, docId: string): Promise<Record<string, any> | null> => {
      if (!params.adminDb || !docId) return null;
      const col = typeof params.adminDb.collection === "function" ? params.adminDb.collection(collPath) : null;
      if (!col || typeof col.doc !== "function") return null;
      try {
        const snap = await col.doc(docId).get();
        if (!snap?.exists) return null;
        return typeof snap.data === "function" ? snap.data() || {} : snap.data || {};
      } catch (err: any) {
        throw this.mapCashInfrastructureError(
          err,
          "TILL_AUTHORIZATION_UNAVAILABLE",
          `Impossible de vérifier l'affectation du guichetier (${collPath}) auprès de Firestore : ${err?.message || "service indisponible"}`
        );
      }
    };

    const isEmployeeActiveAndSameTenant = (emp: Record<string, any>): boolean => {
      const empBiz = String(emp.business_id || emp.businessId || "").trim();
      if (empBiz && tillBizId && empBiz !== tillBizId) return false;
      const empStatus = String(emp.status || emp.employmentStatus || "ACTIVE").trim().toUpperCase();
      if (
        inactiveStatuses.has(empStatus) ||
        emp.isActive === false ||
        emp.is_active === false ||
        emp.disabled === true ||
        emp.suspendedAt != null
      ) {
        return false;
      }
      return true;
    };

    const extractEmployeeBoundUids = (emp: Record<string, any>): string[] =>
      [emp.firebase_uid, emp.uid, emp.userId, emp.user_id]
        .map((v) => String(v || "").trim())
        .filter(Boolean);

    // 2. Lookup employees/{assignedId} (and tenant subcollection fallback)
    let emp = await readDocSafe("employees", assignedId);
    if (!emp && tillBizId) {
      emp = await readDocSafe(`businesses/${tillBizId}/employees`, assignedId);
    }

    if (emp) {
      if (!isEmployeeActiveAndSameTenant(emp)) {
        return false;
      }

      const boundUids = extractEmployeeBoundUids(emp);
      if (boundUids.includes(actorUid)) {
        return true;
      }

      // If the employee document is explicitly bound to another UID, never allow email fallback
      if (boundUids.length > 0) {
        return false;
      }

      // Strictly verified email fallback ONLY when emailVerified === true AND same tenant
      const actorEmail = String(params.actor?.email || "").trim().toLowerCase();
      const empEmail = String(emp.email || emp.normalizedEmail || "").trim().toLowerCase();
      const empBiz = String(emp.business_id || emp.businessId || "").trim();
      if (
        params.actor?.emailVerified === true &&
        actorEmail &&
        empEmail &&
        actorEmail === empEmail &&
        (!tillBizId || empBiz === tillBizId)
      ) {
        return true;
      }

      return false;
    }

    // 3. Fallback: check users/{actorUid}.employee_id / employeeId matches assignedId
    const userDoc = await readDocSafe("users", actorUid);
    if (userDoc) {
      const userBiz = String(userDoc.business_id || userDoc.businessId || "").trim();
      const userEmpId = String(userDoc.employee_id || userDoc.employeeId || "").trim();
      if (userEmpId && userEmpId === assignedId && (!userBiz || !tillBizId || userBiz === tillBizId)) {
        return true;
      }
    }

    return false;
  }

  /**
   * GATE TILL-04C: Verifies that a till's `assigned_teller_id` resolves to an active,
   * same-tenant employee or user record (never trusts empty/stale/cross-tenant assignments).
   */
  public static async verifyActiveAssignedTellerRecord(params: {
    adminDb: any;
    businessId: string;
    assignedTellerId: unknown;
  }): Promise<boolean> {
    const assignedId = String(params.assignedTellerId || "").trim();
    const businessId = String(params.businessId || "").trim();
    if (!assignedId || !businessId || !params.adminDb || typeof params.adminDb.collection !== "function") {
      return false;
    }

    const inactiveStatuses = new Set([
      "INACTIVE",
      "SUSPENDED",
      "TERMINATED",
      "DISABLED",
      "REVOKED",
      "ARCHIVED"
    ]);

    const readDocSafe = async (collPath: string, docId: string): Promise<Record<string, any> | null> => {
      const col = params.adminDb.collection(collPath);
      if (!col || typeof col.doc !== "function") return null;
      const snap = await col.doc(docId).get();
      if (!snap?.exists) return null;
      return typeof snap.data === "function" ? snap.data() || {} : snap.data || {};
    };

    const isActiveSameTenant = (rec: Record<string, any>): boolean => {
      const recBiz = String(rec.business_id || rec.businessId || rec.tenant_id || rec.tenantId || "").trim();
      if (recBiz && recBiz !== businessId) return false;
      const status = String(rec.status || rec.employmentStatus || "ACTIVE").trim().toUpperCase();
      if (
        inactiveStatuses.has(status) ||
        rec.isActive === false ||
        rec.is_active === false ||
        rec.disabled === true ||
        rec.suspendedAt != null
      ) {
        return false;
      }
      return true;
    };

    // Check employees/{assignedId} then businesses/{businessId}/employees/{assignedId}
    let emp = await readDocSafe("employees", assignedId);
    if (!emp) {
      emp = await readDocSafe(`businesses/${businessId}/employees`, assignedId);
    }
    if (emp) {
      return isActiveSameTenant(emp);
    }

    // Direct UID assignment fallback: require persisted users/{assignedId} doc matching tenant
    const userDoc = await readDocSafe("users", assignedId);
    if (userDoc) {
      const userBiz = String(userDoc.business_id || userDoc.businessId || userDoc.tenant_id || userDoc.tenantId || "").trim();
      if (!userBiz || userBiz !== businessId) return false;
      return isActiveSameTenant(userDoc);
    }

    return false;
  }

  /**
   * Resolves the authoritative branch_id for an actor from server-side Firestore records
   * when not already attached to the verified auth token/user context.
   * Never trusts client-provided branch headers/body and fails closed on conflicting branches.
   */
  private static async resolveAuthoritativeActorBranch(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    businessId: string;
  }): Promise<string> {
    const directBranch = String(params.actor?.branch_id || params.actor?.branchId || "").trim();
    if (directBranch) {
      return directBranch;
    }

    const actorUid = String(params.actor?.uid || "").trim();
    const businessId = String(params.businessId || "").trim();
    if (!actorUid || !params.adminDb || typeof params.adminDb.collection !== "function") {
      return "";
    }

    const matched: Record<string, any>[] = [];
    const seenIds = new Set<string>();
    const addMatch = (id: string, data: Record<string, any> | undefined) => {
      if (!data || seenIds.has(id)) return;
      const empBiz = String(data.business_id || data.businessId || "").trim();
      if (businessId && empBiz && empBiz !== businessId) return;
      seenIds.add(id);
      matched.push(data);
    };

    try {
      const empCol = params.adminDb.collection("employees");
      if (empCol && typeof empCol.doc === "function") {
        const directSnap = await empCol.doc(actorUid).get();
        if (directSnap?.exists) {
          addMatch(directSnap.id || actorUid, typeof directSnap.data === "function" ? directSnap.data() : directSnap.data);
        }
      }

      if (matched.length === 0 && typeof params.adminDb.collection === "function") {
        const usersCol = params.adminDb.collection("users");
        if (usersCol && typeof usersCol.doc === "function") {
          const userSnap = await usersCol.doc(actorUid).get();
          if (userSnap?.exists) {
            const uData = (typeof userSnap.data === "function" ? userSnap.data() : userSnap.data) || {};
            const uBranchSnake = typeof uData.branch_id === "string" ? uData.branch_id.trim() : "";
            const uBranchCamel = typeof uData.branchId === "string" ? uData.branchId.trim() : "";
            if (uBranchSnake && uBranchCamel && uBranchSnake !== uBranchCamel) {
              throw new FinopsException(
                "BRANCH_MISMATCH",
                "Incohérence de succursale (branch_id vs branchId) sur le profil utilisateur."
              );
            }
            if (uBranchSnake || uBranchCamel) {
              return uBranchSnake || uBranchCamel;
            }
            const linkedEmpId = String(uData.employee_id || uData.employeeId || "").trim();
            if (linkedEmpId && empCol && typeof empCol.doc === "function") {
              const linkedSnap = await empCol.doc(linkedEmpId).get();
              if (linkedSnap?.exists) {
                addMatch(
                  linkedSnap.id || linkedEmpId,
                  typeof linkedSnap.data === "function" ? linkedSnap.data() : linkedSnap.data
                );
              }
            }
          }
        }
      }

      if (matched.length === 0 && empCol && typeof empCol.where === "function") {
        for (const field of ["firebase_uid", "uid", "userId", "user_id"]) {
          const snap = await empCol.where(field, "==", actorUid).get();
          for (const d of snap?.docs || []) {
            addMatch(d.id, typeof d.data === "function" ? d.data() : d.data);
          }
        }
      }

      if (
        matched.length === 0 &&
        params.actor?.emailVerified === true &&
        params.actor?.email &&
        businessId &&
        empCol &&
        typeof empCol.where === "function"
      ) {
        const cleanEmail = String(params.actor.email).trim().toLowerCase();
        for (const emailField of ["email", "normalizedEmail"]) {
          const snap = await empCol.where(emailField, "==", cleanEmail).get();
          for (const d of snap?.docs || []) {
            const data = typeof d.data === "function" ? d.data() : d.data;
            if (!data) continue;
            const empBiz = String(data.business_id || data.businessId || "").trim();
            if (empBiz !== businessId) continue;
            const boundUids = [data.firebase_uid, data.uid, data.userId, data.user_id]
              .map((v) => String(v || "").trim())
              .filter(Boolean);
            if (boundUids.length > 0 && !boundUids.includes(actorUid)) continue;
            addMatch(d.id, data);
          }
        }
      }
    } catch (err: any) {
      if (err instanceof FinopsException) throw err;
      throw this.mapCashInfrastructureError(
        err,
        "TILL_AUTHORIZATION_UNAVAILABLE",
        `Impossible de résoudre la succursale de l'opérateur auprès de Firestore : ${err?.message || "service indisponible"}`
      );
    }

    const branches = new Set<string>();
    for (const emp of matched) {
      const snake = typeof emp.branch_id === "string" ? emp.branch_id.trim() : "";
      const camel = typeof emp.branchId === "string" ? emp.branchId.trim() : "";
      if (snake && camel && snake !== camel) {
        throw new FinopsException(
          "BRANCH_MISMATCH",
          "Incohérence de succursale (branch_id vs branchId) sur la fiche employé."
        );
      }
      if (snake || camel) {
        branches.add(snake || camel);
      }
    }

    if (branches.size > 1) {
      throw new FinopsException(
        "BRANCH_MISMATCH",
        "Affectation de succursale ambiguë sur plusieurs fiches employé."
      );
    }

    return branches.size === 1 ? Array.from(branches)[0] : "";
  }

  /**
   * Shared strict read-authorization guard for Till Balance & Till Statement endpoints.
   * Enforces authentication, active membership, tenant isolation, role whitelist,
   * branch isolation (for branch-scoped tellers and managers), and individual till ownership.
   */
  private static async authorizeTillRead(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    tillId: string;
    businessId?: string;
  }): Promise<{ auth: ReturnType<typeof BackendAuthorizationService.authorize>; till: CashTill }> {
    const cleanTillId = String(params.tillId || "").trim();
    if (!cleanTillId) {
      throw new FinopsException("MISSING_TILL_ID", "L'identifiant de la caisse est requis.");
    }

    let tillSnap: any;
    try {
      tillSnap = await params.adminDb.collection("cash_tills").doc(cleanTillId).get();
    } catch (err: any) {
      throw this.mapCashInfrastructureError(
        err,
        "TILL_AUTHORIZATION_UNAVAILABLE",
        `Impossible de vérifier la caisse [${cleanTillId}] auprès de Firestore : ${err?.message || "service indisponible"}`
      );
    }
    if (!tillSnap || !tillSnap.exists) {
      throw new FinopsException("TILL_NOT_FOUND", `La caisse [${cleanTillId}] est introuvable.`);
    }
    const till = { id: cleanTillId, ...tillSnap.data() } as CashTill;
    const requestedBizId = String(params.businessId || "").trim();
    const targetBusinessId = params.actor?.isSuperAdmin
      ? requestedBizId || till.business_id
      : String(params.actor?.business_id || "").trim() || requestedBizId;

    const actorStatus = String((params.actor as any)?.status || "").trim().toUpperCase();
    if (actorStatus && actorStatus !== "ACTIVE") {
      throw new FinopsException(
        "ACCOUNT_INACTIVE",
        `Accès refusé : le compte utilisateur n'est pas actif (statut=${actorStatus}).`
      );
    }

    const auth = BackendAuthorizationService.authorize({
      actor: params.actor,
      operation: "LEDGER_READ",
      targetBusinessId,
      claimedBusinessId: requestedBizId || undefined
    });

    if (!auth.isSuperAdmin && !TILL_READ_ROLES.has(auth.role)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${auth.role || "AUCUN"}] n'est pas autorisé à consulter le solde ou le relevé de cette caisse.`
      );
    }

    if (!auth.isSuperAdmin && till.business_id !== auth.businessId) {
      throw new FinopsException(
        "FORBIDDEN_TENANT_ACCESS",
        "Accès inter-tenant interdit : cette caisse appartient à une autre entreprise."
      );
    }

    if (!auth.isSuperAdmin && (isBranchScopedTellerRole(auth.role) || auth.role === "MANAGER")) {
      const actorBranch = await this.resolveAuthoritativeActorBranch({
        adminDb: params.adminDb,
        actor: params.actor,
        businessId: auth.businessId
      });
      const tillBranch = String(till.branch_id || "").trim();
      if (!actorBranch || (tillBranch && actorBranch !== tillBranch)) {
        throw new FinopsException(
          "FORBIDDEN_BRANCH_ACCESS",
          `Accès inter-succursale refusé : la caisse [${cleanTillId}] est hors de votre succursale.`
        );
      }
    }

    if (!auth.isSuperAdmin && ["JUNIOR_TELLER", "SENIOR_TELLER", "TELLER"].includes(auth.role)) {
      const ownsTill = await this.verifyActorAssignedToTill({
        adminDb: params.adminDb,
        actor: {
          uid: auth.uid,
          email: params.actor?.email,
          emailVerified: params.actor?.emailVerified,
          business_id: auth.businessId
        },
        till
      });
      if (!ownsTill) {
        throw new FinopsException(
          "TILL_ASSIGNED_TO_ANOTHER_TELLER",
          "Accès refusé : un guichetier individuel ne peut consulter que sa propre caisse affectée."
        );
      }
    }

    return { auth, till };
  }

  /**
   * V2 Authoritative Server Balance Endpoint (equivalent of secure get_till_balance).
   * Strictly computes ledger_balance (POSTED GL), pending_reserved (outgoing PENDING_APPROVAL),
   * available_balance, and active session expected closing balance without ever silently
   * returning 0 on missing data or Firestore failure.
   */
  public static async getTillBalance(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    tillId: string;
    businessId?: string;
  }): Promise<{
    tillId: string;
    tillName: string;
    branchId: string;
    currency: "HTG" | "USD";
    status: CashTill["status"];
    ledger_balance: number;
    effective_balance: number;
    pending_reserved: number;
    available_balance: number;
    cached_balance: number;
    gl_sync_delta: number;
    gl_matched_entries_count: number;
    active_session_id?: string | null;
    session_reconciled_from_query?: boolean;
    session_diagnostic?: string | null;
    session_summary?: {
      session_id: string;
      status: TillSession["status"];
      opened_at: string;
      teller_id: string;
      teller_name: string;
      opening_balance_cents: number;
      total_inflows_cents: number;
      total_outflows_cents: number;
      expected_closing_cents: number;
    } | null;
    pending_blocking_count: number;
    pending_blocking_reasons: string[];
    has_balance_divergence: boolean;
    timezone: string;
    business_date: string;
    calculated_at: string;
  }> {
    const { auth, till } = await this.authorizeTillRead(params);
    const scopedBizId = till.business_id || auth.businessId;
    const logStageError = (stage: string, err: any) => {
      console.error("[CashContainerAdminService.getTillBalance] Firestore read failure", {
        stage,
        tillId: till.id,
        businessId: scopedBizId,
        errorCode: err?.code || err?.name || "UNKNOWN_ERROR"
      });
    };

    try {
      let glSnap: any;
      let trfSnap: any;
      try {
        [glSnap, trfSnap] = await Promise.all([
          params.adminDb
            .collection("ledger_transactions")
            .where("business_id", "==", scopedBizId)
            .get(),
          params.adminDb
            .collection("internal_transfers")
            .where("business_id", "==", scopedBizId)
            .get()
        ]);
      } catch (err: any) {
        logStageError("ledger_and_internal_transfers", err);
        throw err;
      }

      const ledgerTxs: LedgerTransaction[] = (glSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as LedgerTransaction)
      );
      const transfers: InternalTransfer[] = (trfSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as InternalTransfer)
      );

      const hasValidCachedBalance =
        typeof till.balance_cents === "number" &&
        Number.isFinite(till.balance_cents) &&
        Number.isSafeInteger(till.balance_cents) &&
        till.balance_cents >= 0;

      const summary = computeTillLedgerBalance(till, ledgerTxs, transfers);
      if (summary.glMatchedEntriesCount === 0 && !hasValidCachedBalance) {
        throw new FinopsException(
          "TILL_BALANCE_CALCULATION_FAILED",
          `Impossible de déterminer un solde théorique fiable pour la caisse [${till.id}] : aucune écriture Grand Livre et solde enregistré absent ou invalide.`
        );
      }

      const effectiveBalance =
        summary.glMatchedEntriesCount > 0 ? summary.ledger_balance : summary.cachedBalanceCents;

      // Collect blocking pending operations matching evaluateTillClosure rules
      const pendingBlockingReasons: string[] = [];
      const terminalTrfStatuses = new Set(["EXECUTED", "ACCEPTED", "REJECTED", "CANCELLED", "FAILED", "EXPIRED"]);
      for (const trf of transfers) {
        if (!trf) continue;
        const isTillSrc =
          (!trf.source_type || String(trf.source_type).toUpperCase() === "TILL") &&
          trf.source_id === till.id;
        const isTillDest =
          (!trf.destination_type || String(trf.destination_type).toUpperCase() === "TILL") &&
          trf.destination_id === till.id;
        if (!isTillSrc && !isTillDest) continue;

        const st = String(trf.status || "").trim().toUpperCase();
        if (!terminalTrfStatuses.has(st)) {
          const dir = isTillSrc ? "sortant" : "entrant";
          const ref = (trf as any).reference || trf.id;
          pendingBlockingReasons.push(
            `Transfert interne ${dir} [${ref}] de ${((trf.amount_cents || 0) / 100).toLocaleString("fr-FR", {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2
            })} ${trf.currency || summary.currency} en attente (${trf.status}).`
          );
          continue;
        }

        // Physical receipt check for executed SAFE -> TILL transfers
        if (st === "EXECUTED" && isTillDest && String(trf.source_type || "").toUpperCase() === "SAFE") {
          const receiptStatus = String(trf.receipt_status || "").trim().toUpperCase();
          if (receiptStatus === "PENDING_RECEIPT") {
            pendingBlockingReasons.push(
              `Réception physique en attente de confirmation pour l'approvisionnement [${trf.id}] de ${((trf.amount_cents || 0) / 100).toLocaleString("fr-FR", {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2
              })} ${trf.currency || summary.currency}.`
            );
          } else if (receiptStatus === "REFUSED") {
            pendingBlockingReasons.push(
              `Réception physique refusée sur le transfert [${trf.id}] — résolution superviseur requise avant clôture.`
            );
          }
        }
      }

      // Compute active session closure breakdown using the exact same formula as evaluateTillClosure
      let sessionSummary: {
        session_id: string;
        status: TillSession["status"];
        opened_at: string;
        teller_id: string;
        teller_name: string;
        opening_balance_cents: number;
        total_inflows_cents: number;
        total_outflows_cents: number;
        expected_closing_cents: number;
      } | null = null;

      const openSessionStatuses = new Set(["ACTIVE", "CLOSURE_REQUESTED", "PENDING_APPROVAL"]);
      let resolvedActiveSessionId: string | null =
        typeof till.active_session_id === "string" && till.active_session_id.trim()
          ? till.active_session_id.trim()
          : null;
      let sessionReconciledFromQuery = false;
      let sessionDiagnostic: string | null = null;

      if (till.status === "OPEN") {
        const sessCol =
          typeof params.adminDb.collection === "function"
            ? params.adminDb.collection("till_sessions")
            : null;

        let activeSession: TillSession | null = null;

        // 1. Try direct doc lookup via till.active_session_id
        if (resolvedActiveSessionId && sessCol && typeof sessCol.doc === "function") {
          try {
            const sessSnap = await sessCol.doc(resolvedActiveSessionId).get();
            if (sessSnap?.exists) {
              const candidate = {
                id: sessSnap.id || resolvedActiveSessionId,
                ...(typeof sessSnap.data === "function" ? sessSnap.data() : sessSnap.data)
              } as TillSession;
              const candBiz = String(candidate.business_id || "").trim();
              const candStatus = String(candidate.status || "").trim().toUpperCase();
              if (
                (!candBiz || candBiz === scopedBizId) &&
                candidate.till_id === till.id &&
                openSessionStatuses.has(candStatus)
              ) {
                activeSession = candidate;
              }
            }
          } catch (err: any) {
            logStageError("till_session_direct_read", err);
            throw err;
          }
        }

        // 2. Fallback query by till_id when active_session_id is absent, missing, or desynchronized
        if (!activeSession && sessCol && typeof sessCol.where === "function") {
          let sessQuerySnap: any;
          try {
            sessQuerySnap = await sessCol.where("business_id", "==", scopedBizId).get();
          } catch (err: any) {
            logStageError("till_sessions_query", err);
            throw err;
          }

          const matchingOpenSessions: TillSession[] = (sessQuerySnap?.docs || [])
            .map(
              (d: any) =>
                ({
                  id: d.id,
                  ...(typeof d.data === "function" ? d.data() : d.data)
                } as TillSession)
            )
            .filter((s: TillSession) => {
              const st = String(s.status || "").trim().toUpperCase();
              return s.till_id === till.id && openSessionStatuses.has(st);
            });

          if (matchingOpenSessions.length > 1) {
            throw new FinopsException(
              "TILL_SESSION_CONFLICT",
              `Plusieurs sessions ouvertes détectées simultanément pour la caisse [${till.id}]. Intervention superviseur requise.`
            );
          }

          if (matchingOpenSessions.length === 1) {
            activeSession = matchingOpenSessions[0];
            resolvedActiveSessionId = activeSession.id;
            sessionReconciledFromQuery = true;
          } else {
            resolvedActiveSessionId = null;
            sessionDiagnostic = "OPEN_TILL_MISSING_ACTIVE_SESSION";
            pendingBlockingReasons.push(
              `Aucune session active retrouvée pour cette caisse ouverte [${till.id}]. Demandez à un superviseur de resynchroniser la session avant clôture.`
            );
          }
        }

        if (activeSession) {
          let sessionTellerTxs: TellerTransaction[] = [];
          const ttxCol =
            typeof params.adminDb.collection === "function"
              ? params.adminDb.collection("teller_transactions")
              : null;
          if (ttxCol && typeof ttxCol.where === "function") {
            try {
              const ttxSnap = await ttxCol.where("business_id", "==", scopedBizId).get();
              // Strict session isolation: never mix transactions from other sessions or tills
              sessionTellerTxs = (ttxSnap?.docs || [])
                .map(
                  (d: any) =>
                    ({
                      id: d.id,
                      ...(typeof d.data === "function" ? d.data() : d.data)
                    } as TellerTransaction)
                )
                .filter(
                  (t: TellerTransaction) =>
                    t.session_id === activeSession!.id && (!t.till_id || t.till_id === till.id)
                );
            } catch (err: any) {
              logStageError("teller_transactions_query", err);
              throw err;
            }
          }

          const custCol =
            typeof params.adminDb.collection === "function"
              ? params.adminDb.collection("customer_transfers")
              : null;
          if (custCol && typeof custCol.where === "function") {
            try {
              const custSnap = await custCol.where("business_id", "==", scopedBizId).get();
              const pendingCustStatuses = new Set([
                "PENDING_APPROVAL",
                "PENDING",
                "PROCESSING",
                "IN_PROGRESS",
                "IN_TRANSIT",
                "ON_HOLD"
              ]);
              for (const d of custSnap?.docs || []) {
                const ct: any = { id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) };
                const linked =
                  ct.till_id === till.id ||
                  ct.session_id === activeSession.id ||
                  ct.paid_at_till_id === till.id ||
                  ct.paid_at_session_id === activeSession.id ||
                  ct.intake_till_id === till.id ||
                  ct.intake_session_id === activeSession.id ||
                  ct.payout_till_id === till.id ||
                  ct.payout_session_id === activeSession.id;
                const ctStatus = String(ct.status || "").trim().toUpperCase();
                if (linked && pendingCustStatuses.has(ctStatus)) {
                  pendingBlockingReasons.push(
                    `Transfert client [${ct.reference || ct.id}] encore en statut ${ct.status}.`
                  );
                }
              }
            } catch (err: any) {
              logStageError("customer_transfers_query", err);
              throw err;
            }
          }

          let totalInflowsCents = 0;
          let totalOutflowsCents = 0;

          for (const tx of sessionTellerTxs) {
            const txStatus = String(tx.status || "").trim().toUpperCase();
            if (txStatus !== "POSTED" && txStatus !== "REVERSED" && txStatus !== "CANCELLED") {
              pendingBlockingReasons.push(
                `Transaction guichet [${tx.id}] encore en statut ${tx.status}.`
              );
              continue;
            }
            if (txStatus === "POSTED" && tx.currency === summary.currency && typeof tx.amount_cents === "number") {
              if (tx.flow_behavior === 1) totalInflowsCents += tx.amount_cents;
              else if (tx.flow_behavior === -1) totalOutflowsCents += tx.amount_cents;
            }
          }

          const sessionOpenedTime = new Date(activeSession.opened_at).getTime();
          for (const trf of transfers) {
            if (!trf || trf.status !== "EXECUTED" || trf.currency !== summary.currency) continue;
            const isTillSrc =
              (!trf.source_type || String(trf.source_type).toUpperCase() === "TILL") &&
              trf.source_id === till.id;
            const isTillDest =
              (!trf.destination_type || String(trf.destination_type).toUpperCase() === "TILL") &&
              trf.destination_id === till.id;
            if ((!isTillSrc && !isTillDest) || (isTillSrc && isTillDest)) continue;
            const effectiveTs = new Date(trf.executed_at || trf.approved_at || trf.created_at).getTime();
            if (!Number.isFinite(effectiveTs) || effectiveTs < sessionOpenedTime) continue;
            if (isTillDest) totalInflowsCents += Math.round(Number(trf.amount_cents || 0));
            else if (isTillSrc) totalOutflowsCents += Math.round(Number(trf.amount_cents || 0));
          }

          const openingCents = Math.round(Number(activeSession.opening_balance_cents || 0));
          const expectedClosingCents = openingCents + totalInflowsCents - totalOutflowsCents;

          sessionSummary = {
            session_id: activeSession.id,
            status: activeSession.status,
            opened_at: activeSession.opened_at,
            teller_id: activeSession.teller_id || "",
            teller_name: activeSession.teller_name || "",
            opening_balance_cents: openingCents,
            total_inflows_cents: totalInflowsCents,
            total_outflows_cents: totalOutflowsCents,
            expected_closing_cents: expectedClosingCents
          };
        }
      }

      const hasSessionDivergence =
        sessionSummary !== null && sessionSummary.expected_closing_cents !== summary.cachedBalanceCents;
      const hasBalanceDivergence = hasSessionDivergence || summary.glSyncDeltaCents !== 0;

      const now = new Date();
      return {
        tillId: till.id,
        tillName: till.name,
        branchId: till.branch_id,
        currency: summary.currency,
        status: till.status,
        ledger_balance: summary.ledger_balance,
        effective_balance: effectiveBalance,
        pending_reserved: summary.pending_reserved,
        available_balance: summary.available_balance,
        cached_balance: summary.cachedBalanceCents,
        gl_sync_delta: summary.glSyncDeltaCents,
        gl_matched_entries_count: summary.glMatchedEntriesCount,
        active_session_id: resolvedActiveSessionId,
        session_reconciled_from_query: sessionReconciledFromQuery,
        session_diagnostic: sessionDiagnostic,
        session_summary: sessionSummary,
        pending_blocking_count: pendingBlockingReasons.length,
        pending_blocking_reasons: pendingBlockingReasons,
        has_balance_divergence: hasBalanceDivergence,
        timezone: HAITI_TIMEZONE,
        business_date: getHaitiDateString(now),
        calculated_at: now.toISOString()
      };
    } catch (err: any) {
      throw this.mapCashInfrastructureError(
        err,
        "TILL_BALANCE_CALCULATION_FAILED",
        `Impossible de calculer le solde comptable autoritaire de la caisse [${till.id}] : ${err?.message || "erreur interne"}`
      );
    }
  }

  /**
   * V2 Authoritative Server Till Statement Endpoint with pagination (>1,000 rows),
   * independent display source filtering, America/Port-au-Prince dates, and period comparison.
   */
  public static async getTillStatement(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    tillId: string;
    businessId?: string;
    startDate?: string;
    endDate?: string;
    sourceFilter?: TillStatementSourceFilter;
    page?: number;
    pageSize?: number;
    cursor?: string | null;
    includePeriodComparison?: boolean;
  }): Promise<TillStatement> {
    const { auth, till } = await this.authorizeTillRead(params);
    const scopedBizId = till.business_id || auth.businessId;

    try {
      const [glSnap, ttxSnap, trfSnap, sessSnap] = await Promise.all([
        params.adminDb.collection("ledger_transactions").where("business_id", "==", scopedBizId).get(),
        params.adminDb.collection("teller_transactions").where("business_id", "==", scopedBizId).get(),
        params.adminDb.collection("internal_transfers").where("business_id", "==", scopedBizId).get(),
        params.adminDb.collection("till_sessions").where("business_id", "==", scopedBizId).get()
      ]);

      const ledgerTransactions: LedgerTransaction[] = (glSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as LedgerTransaction)
      );
      const tellerTransactions: TellerTransaction[] = (ttxSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as TellerTransaction)
      );
      const internalTransfers: InternalTransfer[] = (trfSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as InternalTransfer)
      );
      const sessions: TillSession[] = (sessSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as TillSession)
      );

      return buildTillStatement({
        till,
        ledgerTransactions,
        tellerTransactions,
        internalTransfers,
        sessions,
        startDate: params.startDate,
        endDate: params.endDate,
        sourceFilter: params.sourceFilter,
        page: params.page,
        pageSize: params.pageSize,
        cursor: params.cursor,
        includePeriodComparison: params.includePeriodComparison
      });
    } catch (err: any) {
      throw this.mapCashInfrastructureError(
        err,
        "TILL_STATEMENT_CALCULATION_FAILED",
        `Impossible de générer le relevé autoritaire de la caisse [${till.id}] : ${err?.message || "erreur interne"}`
      );
    }
  }
}
