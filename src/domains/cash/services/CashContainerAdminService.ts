import crypto from "crypto";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { BackendAuthorizationService } from "../../accounting/security/BackendAuthorizationService";
import { AccountingValidator } from "../../accounting/security/AccountingValidator";
import { FinancialTransactionContext } from "../../accounting/security/FinancialTransactionContext";
import { CashAccountMapping } from "../validation/cashAccountMapping";
import {
  canOperateCashTill,
  isBranchScopedTellerRole,
  normalizeRole
} from "../../rbac/operationalProfilePolicy";
import { CashTill, BranchSafe, TillSession } from "../../../types/cashManagement";
import { Employee } from "../../../types";
import { EmployeeCashEligibilityService } from "./EmployeeCashEligibilityService";
import { ALLOWED_CLOSURE_ROLES, MAX_CLOSING_AMOUNT_CENTS } from "./TillSessionDomain";

const CONTAINER_ADMIN_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "OWNER_ADMIN",
  "MANAGER",
  "MASTER_HEAD_TELLER",
  "HEAD_TELLER"
]);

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

async function validateTellerAssignmentInTx(params: {
  adminDb: any;
  transaction: any;
  businessId: string;
  branchId: string;
  currency: "HTG" | "USD";
  tellerId: string;
  tillId: string;
}): Promise<Employee> {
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
  return employee;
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
      { existing: CashTill | null; tillRef: any; validatedEmployee?: Employee | null },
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
        const requestedTellerId =
          typeof body.assigned_teller_id === "string" && body.assigned_teller_id.trim()
            ? body.assigned_teller_id.trim()
            : "";
        let validatedEmployee: Employee | null = null;
        if (requestedTellerId && requestedTellerId !== existing?.assigned_teller_id) {
          validatedEmployee = await validateTellerAssignmentInTx({
            adminDb: params.adminDb,
            transaction,
            businessId: auth.businessId,
            branchId: effectiveBranchId,
            currency: existing?.currency || currency,
            tellerId: requestedTellerId,
            tillId
          });
        }
        return { existing, tillRef, validatedEmployee };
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

        const nextStatus = existing
          ? (body.status === "LOCKED" || body.status === "CLOSED" ? body.status : existing.status)
          : "CLOSED";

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
          ...(typeof body.assigned_teller_id === "string" && body.assigned_teller_id.trim()
            ? { assigned_teller_id: body.assigned_teller_id.trim() }
            : existing?.assigned_teller_id
            ? { assigned_teller_id: existing.assigned_teller_id }
            : {}),
          ...(typeof body.assigned_teller_name === "string" && body.assigned_teller_name.trim()
            ? { assigned_teller_name: body.assigned_teller_name.trim() }
            : existing?.assigned_teller_name
            ? { assigned_teller_name: existing.assigned_teller_name }
            : {}),
          balance_cents: existing ? (existing.balance_cents ?? 0) : 0,
          status: nextStatus,
          created_at: existing?.created_at || serverIsoDate,
          updated_at: serverIsoDate
        };

        transaction.set(reads.tillRef, tillDoc, { merge: true });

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
      { existing: CashTill; tillRef: any; validatedEmployee: Employee },
      { tillId: string; tellerId: string }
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
        const validatedEmployee = await validateTellerAssignmentInTx({
          adminDb: params.adminDb,
          transaction,
          businessId: auth.businessId,
          branchId: existing.branch_id,
          currency: existing.currency,
          tellerId,
          tillId
        });
        return { existing, tillRef, validatedEmployee };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const resolvedName =
          tellerName || reads.validatedEmployee.name || (reads.validatedEmployee as any).displayName || tellerId;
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
        return {
          result: { tillId, tellerId },
          audit: {
            action: "CASH_TILL_TELLER_ASSIGNED",
            referenceId: tillId,
            status: "SUCCESS",
            details: `Affectation de la caisse ${tillId} à ${resolvedName}`,
            beforeState: { assigned_teller_id: reads.existing.assigned_teller_id || null },
            afterState: { assigned_teller_id: tellerId, assigned_by: auth.uid }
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
   * P0-2.3: Server-owned create/update of BranchSafe (never allows client balance_cents mutation).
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
    const preAuth = assertContainerAdminRole(params.actor, targetBusinessId, branchId, body.role, body.business_id ?? body.businessId);

    const currency = (String(body.currency || "HTG").trim().toUpperCase()) as "HTG" | "USD";
    const resolvedAccount = CashAccountMapping.resolveSafeAccount(currency);
    const linkedCode = typeof body.linked_account_code === "string" && body.linked_account_code.trim()
      ? body.linked_account_code.trim()
      : resolvedAccount.accountCode;
    CashAccountMapping.validateCashLocationMapping("SAFE", currency, linkedCode);

    const execRes = await FinancialTransactionContext.execute<
      { existing: BranchSafe | null; safeRef: any },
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
          assertContainerAdminRole(params.actor, auth.businessId, existing.branch_id);
        }
        return { existing, safeRef };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const existing = reads.existing;
        if (body.balance_cents !== undefined) {
          const expectedBalance = existing ? (existing.balance_cents ?? 0) : 0;
          if (body.balance_cents !== expectedBalance) {
            throw new FinopsException(
              "CLIENT_BALANCE_MUTATION_FORBIDDEN",
              "La modification directe de balance_cents sur un coffre depuis le client est interdite."
            );
          }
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
          currency: existing?.currency || currency,
          linked_account_code: existing?.linked_account_code || linkedCode,
          linked_account_name: existing?.linked_account_name || resolvedAccount.accountName,
          ...(typeof body.manager_name === "string" && body.manager_name.trim()
            ? { manager_name: body.manager_name.trim() }
            : existing?.manager_name
            ? { manager_name: existing.manager_name }
            : {}),
          balance_cents: existing ? (existing.balance_cents ?? 0) : 0,
          min_limit_cents:
            typeof body.min_limit_cents === "number"
              ? body.min_limit_cents
              : existing?.min_limit_cents ?? 0,
          max_limit_cents:
            typeof body.max_limit_cents === "number"
              ? body.max_limit_cents
              : existing?.max_limit_cents ?? 0,
          status: body.status === "LOCKED" || body.status === "SUSPENDED" ? body.status : "ACTIVE",
          created_at: existing?.created_at || serverIsoDate,
          updated_at: serverIsoDate
        };

        transaction.set(reads.safeRef, safeDoc, { merge: true });

        return {
          result: { safe: safeDoc },
          audit: {
            action: existing ? "BRANCH_SAFE_UPDATED" : "BRANCH_SAFE_CREATED",
            referenceId: safeId,
            status: "SUCCESS",
            details: `${existing ? "Mise à jour" : "Création"} coffre ${safeDoc.name} (${safeDoc.currency})`,
            beforeState: existing ? { status: existing.status, balance_cents: existing.balance_cents } : null,
            afterState: { status: safeDoc.status, balance_cents: safeDoc.balance_cents }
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
    if (roleNorm === "AUDITOR" || (!baseAuth.isSuperAdmin && !ALLOWED_CLOSURE_ROLES.has(roleNorm))) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${roleNorm || "AUCUN"}] n'est pas autorisé à ouvrir une session de caisse.`
      );
    }
    const openDecision = canOperateCashTill(roleNorm, body.operatorProfile, {
      allowExecutiveRoleBypass: true
    });
    if (!baseAuth.isSuperAdmin && !openDecision.allowed) {
      throw new FinopsException(openDecision.code || "FORBIDDEN_OPERATIONAL_PROFILE", openDecision.reason);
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
        if (!auth.isSuperAdmin && (isBranchScopedTellerRole(auth.role) || auth.role === "MANAGER" || auth.role === "SUPERVISOR")) {
          const actorBranch = (params.actor?.branch_id || params.actor?.branchId || "").trim();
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
        if (
          !auth.isSuperAdmin &&
          ["JUNIOR_TELLER", "SENIOR_TELLER", "TELLER"].includes(auth.role) &&
          till.assigned_teller_id &&
          till.assigned_teller_id !== auth.uid
        ) {
          const empSnap = await transaction.get(
            params.adminDb.collection("employees").doc(till.assigned_teller_id)
          );
          const empData = empSnap?.exists ? empSnap.data() : null;
          const linkedUid = empData?.firebase_uid || empData?.uid || empData?.userId || "";
          if (linkedUid !== auth.uid) {
            throw new FinopsException(
              "TILL_ASSIGNED_TO_ANOTHER_TELLER",
              `Cette caisse est affectée à un autre caissier (${till.assigned_teller_name || till.assigned_teller_id}).`
            );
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
          : serverIsoDate.slice(0, 10);
        const operatorName = typeof body.operatorName === "string" && body.operatorName.trim()
          ? body.operatorName.trim()
          : params.actor?.email || auth.uid;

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

        const updatedTill: CashTill = {
          ...till,
          status: "OPEN",
          assigned_teller_id: till.assigned_teller_id || auth.uid,
          assigned_teller_name: till.assigned_teller_name || operatorName,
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
   * P0-2.3: Atomic Teller Cash Operation (WP-B16) — writes GL + teller_transactions + updates till balance_cents in ONE transaction.
   */
  public static async postTellerCashOperation(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ replayed: boolean; transactionId: string; ledgerTransactionId: string; newBalanceCents: number }> {
    const body = params.body || {};
    const tillId = typeof body.tillId === "string" ? body.tillId.trim() : "";
    const flowBehavior = body.flowBehavior === -1 ? -1 : 1;
    const amountCents = body.amountCents;
    if (!tillId) {
      throw new FinopsException("MISSING_TILL_ID", "L'identifiant de la caisse est requis.");
    }
    if (typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new FinopsException("INVALID_AMOUNT_CENTS", "Montant en centimes invalide.");
    }

    const targetBusinessId = resolveTargetBusinessId(params.actor, body);
    const authPre = BackendAuthorizationService.authorize({
      actor: params.actor,
      operation: "CASH_OPERATE",
      targetBusinessId,
      targetBranchId: typeof body.branchId === "string" ? body.branchId.trim() : (params.actor?.branch_id || "").trim(),
      operationalProfile: body.operatorProfile,
      claimedRole: body.role,
      claimedBusinessId: body.businessId ?? body.business_id
    });

    const execRes = await FinancialTransactionContext.execute<
      { till: CashTill; tillRef: any },
      { transactionId: string; ledgerTransactionId: string; newBalanceCents: number }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        operation: "CASH_OPERATE",
        targetBusinessId: authPre.businessId,
        targetBranchId: typeof body.branchId === "string" ? body.branchId.trim() : (params.actor?.branch_id || "").trim(),
        operationalProfile: body.operatorProfile
      },
      operationName: "POST_TELLER_CASH_OPERATION",
      idempotencyKey: params.idempotencyKey,
      requestPayload: {
        tillId,
        amountCents,
        flowBehavior,
        currency: body.currency,
        debitAccountCode: body.debitAccountCode,
        creditAccountCode: body.creditAccountCode,
        businessReference: body.businessReference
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
        if (till.status !== "OPEN" || !till.active_session_id) {
          throw new FinopsException("TILL_NOT_OPEN", "La caisse doit être ouverte pour cette opération.");
        }
        if (
          !auth.isSuperAdmin &&
          ["JUNIOR_TELLER", "SENIOR_TELLER", "TELLER"].includes(auth.role) &&
          till.assigned_teller_id &&
          till.assigned_teller_id !== auth.uid
        ) {
          const empSnap = await transaction.get(
            params.adminDb.collection("employees").doc(till.assigned_teller_id)
          );
          const empData = empSnap?.exists ? empSnap.data() : null;
          const linkedUid = empData?.firebase_uid || empData?.uid || empData?.userId || "";
          if (linkedUid !== auth.uid) {
            throw new FinopsException(
              "TILL_ASSIGNED_TO_ANOTHER_TELLER",
              `Opération refusée : cette caisse est affectée à un autre caissier.`
            );
          }
        }
        return { till, tillRef };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const till = reads.till;
        const currentBalance = till.balance_cents ?? 0;
        const delta = flowBehavior === 1 ? amountCents : -amountCents;
        const newBalanceCents = currentBalance + delta;
        if (newBalanceCents < 0) {
          throw new FinopsException(
            "INSUFFICIENT_TILL_BALANCE",
            `Solde caisse insuffisant (${currentBalance}c < ${amountCents}c).`
          );
        }

        const blueprint = AccountingValidator.validateLedgerIntent({
          rawClientPayload: body,
          businessId: auth.businessId,
          branchId: till.branch_id,
          currency: body.currency || till.currency,
          expectedCurrency: till.currency,
          amountCents,
          debitAccountCode: body.debitAccountCode || (flowBehavior === 1 ? till.linked_account_code : "2010"),
          creditAccountCode: body.creditAccountCode || (flowBehavior === 1 ? "4010" : till.linked_account_code),
          businessReference: body.businessReference || `TTX_${till.id}_${Date.now()}`,
          type: flowBehavior === 1 ? "INCOME" : "EXPENSE",
          description: typeof body.description === "string" && body.description.trim() ? body.description.trim() : "Opération guichet",
          category: typeof body.category === "string" ? body.category : "CASH_OPERATION",
          source: "SYSTEM",
          tillId: till.id,
          tillSessionId: till.active_session_id
        });

        const glId = `tx_ttx_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
        const glEntry = AccountingValidator.buildOfficialLedgerEntry({
          id: glId,
          blueprint,
          signerId: auth.uid,
          serverIsoDate
        });
        const ttxId = `ttx_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

        transaction.set(params.adminDb.collection("ledger_transactions").doc(glId), glEntry);
        transaction.set(params.adminDb.collection("teller_transactions").doc(ttxId), {
          id: ttxId,
          business_id: auth.businessId,
          branch_id: till.branch_id,
          till_id: till.id,
          session_id: till.active_session_id,
          operator_id: auth.uid,
          amount_cents: amountCents,
          currency: blueprint.currency,
          flow_behavior: flowBehavior,
          ledger_transaction_id: glId,
          status: "POSTED",
          created_at: serverIsoDate
        });
        transaction.set(
          reads.tillRef,
          { balance_cents: newBalanceCents, updated_at: serverIsoDate },
          { merge: true }
        );

        return {
          result: { transactionId: ttxId, ledgerTransactionId: glId, newBalanceCents },
          audit: {
            action: "TELLER_CASH_OPERATION_POSTED",
            referenceId: ttxId,
            status: "SUCCESS",
            details: `Opération guichet ${ttxId} (${flowBehavior === 1 ? "+" : "-"}${amountCents}c ${blueprint.currency})`,
            beforeState: { balance_cents: currentBalance },
            afterState: { balance_cents: newBalanceCents, ledgerTransactionId: glId }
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
}
