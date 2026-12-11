import crypto from "crypto";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { BackendAuthorizationService } from "../../accounting/security/BackendAuthorizationService";
import { AccountingValidator } from "../../accounting/security/AccountingValidator";
import { FinancialTransactionContext } from "../../accounting/security/FinancialTransactionContext";
import { CashAccountMapping } from "../validation/cashAccountMapping";
import {
  TELLER_ROLES,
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
  TillStatementSourceFilter
} from "../../../types/cashManagement";
import { Employee, LedgerTransaction } from "../../../types";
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
        } else if (!branchId) {
          throw new FinopsException(
            "MISSING_BRANCH_SCOPE",
            "Tout nouveau coffre-fort doit être rattaché à une succursale (branch_id)."
          );
        }
        return { existing, safeRef };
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
    let verifiedOperationalProfile: string | undefined;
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

    const execRes = await FinancialTransactionContext.execute<
      { till: CashTill; tillRef: any; pendingReservedCents: number },
      { transactionId: string; ledgerTransactionId: string; newBalanceCents: number }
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

        // Compute pending_reserved from outgoing PENDING_APPROVAL internal_transfers so reserved funds cannot be double-spent
        let pendingReservedCents = 0;
        if (flowBehavior === -1) {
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
              if (st === "PENDING_APPROVAL" || st === "PENDING") {
                pendingReservedCents += Math.round(Number(tr.amount_cents || 0));
              }
            }
          }
        }

        return { till, tillRef, pendingReservedCents };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const till = reads.till;
        const currentBalance = till.balance_cents ?? 0;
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

    const tillSnap = await params.adminDb.collection("cash_tills").doc(cleanTillId).get();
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
      const actorBranch = String(params.actor?.branch_id || params.actor?.branchId || "").trim();
      const tillBranch = String(till.branch_id || "").trim();
      if (!actorBranch || (tillBranch && actorBranch !== tillBranch)) {
        throw new FinopsException(
          "FORBIDDEN_BRANCH_ACCESS",
          `Accès inter-succursale refusé : la caisse [${cleanTillId}] est hors de votre succursale.`
        );
      }
    }

    if (!auth.isSuperAdmin && ["JUNIOR_TELLER", "SENIOR_TELLER", "TELLER"].includes(auth.role)) {
      const assignedId = String(till.assigned_teller_id || "").trim();
      let ownsTill = assignedId !== "" && assignedId === auth.uid;
      if (!ownsTill && assignedId) {
        const empSnap = await params.adminDb.collection("employees").doc(assignedId).get();
        if (empSnap?.exists) {
          const emp = empSnap.data() || {};
          const linkedUid = String(emp.firebase_uid || emp.uid || emp.userId || "").trim();
          if (linkedUid && linkedUid === auth.uid) {
            ownsTill = true;
          }
        }
      }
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
   * and available_balance without ever silently returning 0 on error.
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
    pending_reserved: number;
    available_balance: number;
    cached_balance: number;
    gl_sync_delta: number;
    gl_matched_entries_count: number;
    timezone: string;
    business_date: string;
    calculated_at: string;
  }> {
    const { auth, till } = await this.authorizeTillRead(params);

    try {
      const [glSnap, trfSnap] = await Promise.all([
        params.adminDb
          .collection("ledger_transactions")
          .where("business_id", "==", till.business_id || auth.businessId)
          .get(),
        params.adminDb
          .collection("internal_transfers")
          .where("business_id", "==", till.business_id || auth.businessId)
          .get()
      ]);

      const ledgerTxs: LedgerTransaction[] = (glSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as LedgerTransaction)
      );
      const transfers: InternalTransfer[] = (trfSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(typeof d.data === "function" ? d.data() : d.data) } as InternalTransfer)
      );

      const summary = computeTillLedgerBalance(till, ledgerTxs, transfers);
      const now = new Date();
      return {
        tillId: till.id,
        tillName: till.name,
        branchId: till.branch_id,
        currency: summary.currency,
        status: till.status,
        ledger_balance: summary.ledger_balance,
        pending_reserved: summary.pending_reserved,
        available_balance: summary.available_balance,
        cached_balance: summary.cachedBalanceCents,
        gl_sync_delta: summary.glSyncDeltaCents,
        gl_matched_entries_count: summary.glMatchedEntriesCount,
        timezone: HAITI_TIMEZONE,
        business_date: getHaitiDateString(now),
        calculated_at: now.toISOString()
      };
    } catch (err: any) {
      if (err instanceof FinopsException) throw err;
      throw new FinopsException(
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
      if (err instanceof FinopsException) throw err;
      throw new FinopsException(
        "TILL_STATEMENT_CALCULATION_FAILED",
        `Impossible de générer le relevé autoritaire de la caisse [${till.id}] : ${err?.message || "erreur interne"}`
      );
    }
  }
}
