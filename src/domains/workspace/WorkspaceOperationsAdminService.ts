import crypto from "crypto";
import { AuthenticatedUser } from "../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../modules/runtime/FinopsException";
import { BackendAuthorizationService } from "../accounting/security/BackendAuthorizationService";
import { AccountingValidator } from "../accounting/security/AccountingValidator";
import { FinancialTransactionContext } from "../accounting/security/FinancialTransactionContext";
import { buildReferenceLockDocId, LEDGER_REFERENCE_LOCKS_COLLECTION } from "../accounting/services/LedgerAdminService";
import {
  ACCOUNTING_PERIODS_COLLECTION,
  buildAccountingPeriodDocId,
  resolvePeriodKeyFromIsoDate
} from "../accounting/services/AccountingPeriodService";
import {
  extractRawOperationalProfileFromRecord,
  isExecutiveRbacRole,
  normalizeRole
} from "../rbac/operationalProfilePolicy";
import {
  canDecideExpenseClaimRole,
  canManageWorkspaceSettingsRole,
  evaluateWorkspaceCommercialAccess,
  extractWorkspaceControlsSettings,
  getHaitiLocalDate,
  resolveEffectiveWorkspaceControls
} from "./workspaceSettingsPolicy";
import {
  EffectiveWorkspaceControls,
  ExpenseClaim,
  ExpenseClaimStatus,
  WorkspaceControlsSettings,
  WorkspaceFeatureOverride,
  WorkspaceSettingsChangeLog
} from "../../types/workspace";
import { LedgerTransaction } from "../../types";
import { CommissionEngine } from "../../services/CommissionEngine";
import { toDateOnly } from "../../utils/dateNormalization";
import { TaxPolicyEngine } from "../../services/payroll/TaxPolicyEngine";
import {
  classifyFirebaseBackendError,
  sanitizeErrorMessageForLogs
} from "../../lib/firebaseErrorClassifier";

export const EXPENSE_CLAIMS_COLLECTION = "expense_claims";
export const WORKSPACE_SETTINGS_HISTORY_COLLECTION = "workspace_settings_history";

const ALLOWED_PAYMENT_METHODS = new Set(["CASH", "MONCASH", "NATCASH", "BANK", "CARD"]);
const CLOSED_PAYROLL_STATUSES = new Set([
  "CLOSED",
  "SEALED",
  "PAID",
  "FINALIZED",
  "LOCKED",
  "REVERSED"
]);

const FORBIDDEN_CLIENT_KEYS = [
  "status",
  "isImmutable",
  "isLocked",
  "signerId",
  "createdAt",
  "updatedAt",
  "created_at",
  "updated_at",
  "createdBy",
  "approvedBy",
  "postedAt",
  "actor_uid",
  "tenant_id",
  "date",
  "transaction_date",
  "role"
] as const;

export interface ResolvedActorContext {
  uid: string;
  email: string;
  role: string;
  displayName: string;
  businessId: string;
  branchId: string;
  departmentId: string;
  employee: Record<string, any> | null;
  operationalProfile: unknown;
  rawProfileConflict: boolean;
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(5).toString("hex")}`;
}

function requireExplicitIdempotencyKey(rawKey: unknown): string {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key) {
    throw new FinopsException(
      "MISSING_IDEMPOTENCY_KEY",
      "L'en-tête x-idempotency-key est obligatoire pour toute opération financière ou gouvernée."
    );
  }
  return key;
}

function resolveBranchScopeStrict(params: {
  role: string;
  actorBranchId: string;
  requestedBranchId?: unknown;
  allowCompanyWideManager?: boolean;
}): string {
  const roleUpper = String(params.role || "").trim().toUpperCase();
  const actorBranch = String(params.actorBranchId || "").trim();
  const requested = typeof params.requestedBranchId === "string" ? params.requestedBranchId.trim() : "";

  const isExecutiveTenantWide =
    roleUpper === "OWNER" ||
    roleUpper === "OWNER_ADMIN" ||
    roleUpper === "ADMIN" ||
    roleUpper === "SUPER_ADMIN" ||
    roleUpper === "ACCOUNTANT" ||
    roleUpper === "FINANCE" ||
    (params.allowCompanyWideManager !== false && roleUpper === "MANAGER" && !actorBranch);

  if (!isExecutiveTenantWide) {
    if (!actorBranch) {
      throw new FinopsException(
        "MISSING_BRANCH_SCOPE",
        `La succursale de rattachement est requise pour le rôle [${roleUpper}].`
      );
    }
    if (requested && requested !== actorBranch) {
      throw new FinopsException(
        "FORBIDDEN_BRANCH_ACCESS",
        `Accès refusé : la succursale [${requested}] est hors du périmètre de l'utilisateur.`
      );
    }
    return actorBranch;
  }

  const resolved = actorBranch || requested;
  if (!resolved) {
    throw new FinopsException(
      "MISSING_BRANCH_SCOPE",
      "Une succursale explicite (branchId) est requise pour imputer cette écriture."
    );
  }
  return resolved;
}

function applyBoundedLimitOnly(queryObj: any, maxLimit: number): any {
  if (queryObj && typeof queryObj.limit === "function") {
    return queryObj.limit(maxLimit);
  }
  return queryObj;
}

/**
 * Returns true strictly when Firestore rejects a query due to a missing or building composite index
 * (gRPC FAILED_PRECONDITION / code 9). Never matches PERMISSION_DENIED, UNAVAILABLE, or quota errors.
 */
export function isFirestoreIndexMissingError(err: unknown): boolean {
  const rawCode = (err as any)?.code;
  const codeStr =
    typeof rawCode === "string"
      ? rawCode.trim().toLowerCase()
      : typeof rawCode === "number"
        ? String(rawCode)
        : "";
  const msg = String((err as any)?.message || "").toLowerCase();
  if (msg.includes("requires an index") || msg.includes("query requires an index")) {
    return true;
  }
  if (codeStr === "9" || codeStr === "failed-precondition" || codeStr === "failed_precondition") {
    return (
      msg.includes("index") ||
      msg === "" ||
      msg.includes("failed_precondition") ||
      msg.includes("failed-precondition")
    );
  }
  return false;
}

/**
 * Classifies runtime errors thrown by /api/workspace/context into accurate HTTP statuses
 * and non-leaking French diagnostics without collapsing infra/Firestore errors to HTTP 400.
 */
export function classifyWorkspaceContextServerError(
  error: unknown,
  mapDomainStatus: (code: string) => number
): {
  httpStatus: number;
  code: string;
  category: string;
  message: string;
  sanitizedLogDetail: string;
} {
  const sanitizedLogDetail = sanitizeErrorMessageForLogs(error);
  if (isFirestoreIndexMissingError(error)) {
    return {
      httpStatus: 503,
      code: "FIRESTORE_INDEX_MISSING",
      category: "FIRESTORE_INDEX_MISSING",
      message:
        "Un index Firestore requis pour charger l'Espace Employé est manquant ou en cours de déploiement.",
      sanitizedLogDetail
    };
  }

  const classified = classifyFirebaseBackendError(error, {
    contextLabel: "Chargement du contexte Espace Employé"
  });
  if (classified.category === "BUSINESS_ERROR") {
    const httpStatus = mapDomainStatus(classified.code);
    return {
      httpStatus,
      code: classified.code,
      category: classified.category,
      message:
        classified.message ||
        "Impossible de charger le contexte de l'espace collaborateur.",
      sanitizedLogDetail
    };
  }

  return {
    httpStatus: classified.httpStatus,
    code: classified.code,
    category: classified.category,
    message: classified.isInfrastructureError
      ? classified.message
      : "Erreur serveur lors du chargement du contexte Espace Employé.",
    sanitizedLogDetail
  };
}

function applyBoundedOrderAndLimit(
  queryObj: any,
  orderField: string,
  direction: "asc" | "desc",
  maxLimit: number
): any {
  let q = queryObj;
  if (q && typeof q.orderBy === "function") {
    q = q.orderBy(orderField, direction);
  }
  if (q && typeof q.limit === "function") {
    q = q.limit(maxLimit);
  }
  return q;
}

function assertNoForbiddenClientKeys(body: Record<string, any>): void {
  if (!body || typeof body !== "object") return;
  for (const key of FORBIDDEN_CLIENT_KEYS) {
    if (key in body && body[key] !== undefined) {
      throw new FinopsException(
        "CLIENT_SYSTEM_FIELD_FORBIDDEN",
        `Le champ système [${key}] ne peut pas être fourni par le client.`
      );
    }
  }
}

function resolveBusinessIdFromActorAndBody(
  actor: AuthenticatedUser | null | undefined,
  bodyOrQuery?: Record<string, any>
): string {
  const claimed =
    typeof bodyOrQuery?.businessId === "string"
      ? bodyOrQuery.businessId.trim()
      : typeof bodyOrQuery?.business_id === "string"
        ? bodyOrQuery.business_id.trim()
        : "";
  if (actor?.isSuperAdmin && claimed) {
    return claimed;
  }
  const actorBiz = (actor?.business_id || "").trim();
  if (actorBiz && claimed && actorBiz !== claimed) {
    throw new FinopsException(
      "TENANT_ISOLATION_VIOLATION",
      "Incohérence de tenant entre le contexte authentifié et le paramètre demandé."
    );
  }
  return actorBiz || claimed;
}

function assertValidIsoDateOrHaitiToday(rawDate: unknown): string {
  if (rawDate === undefined || rawDate === null || String(rawDate).trim() === "") {
    return getHaitiLocalDate();
  }
  const trimmed = String(rawDate).trim();
  const normalized = toDateOnly(trimmed) || trimmed;
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(normalized);
  if (!match) {
    throw new FinopsException(
      "INVALID_ACCOUNTING_DATE",
      `Date invalide [${trimmed}]. Format YYYY-MM-DD attendu.`
    );
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw new FinopsException(
      "INVALID_ACCOUNTING_DATE",
      `Date calendaire invalide [${trimmed}].`
    );
  }
  return normalized;
}

function normalizeRateDecimal(val: unknown, fallback: number): number {
  if (val === undefined || val === null || val === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) {
    throw new FinopsException("INVALID_TAX_RATE", "Les taux de cotisation doivent être positifs ou nuls.");
  }
  const decimal = num > 1 ? num / 100 : num;
  if (decimal > 0.5) {
    throw new FinopsException(
      "INVALID_TAX_RATE",
      "Le taux de cotisation ne peut pas dépasser 50%."
    );
  }
  return Math.round(decimal * 10000) / 10000;
}

function matchesEmployeeRecord(
  record: Record<string, any>,
  actorUid: string,
  actorEmail: string,
  employeeIds: Set<string>
): boolean {
  const empId = String(record.employeeId || record.employee_id || "").trim();
  const empUid = String(record.employeeUid || record.employee_uid || "").trim();
  const empEmail = String(record.employeeEmail || record.employee_email || "")
    .trim()
    .toLowerCase();
  const createdBy = String(record.createdBy || record.signerId || "").trim();

  if (empId && employeeIds.has(empId)) return true;
  if (empUid && empUid === actorUid) return true;
  if (actorEmail && empEmail && empEmail === actorEmail) return true;
  if (!empId && createdBy === actorUid) return true;
  return false;
}

function isDateWithinClosedCycle(dateIso: string, cycle: Record<string, any>): boolean {
  const status = String(cycle?.status || "").trim().toUpperCase();
  if (!CLOSED_PAYROLL_STATUSES.has(status)) return false;

  const start = toDateOnly(cycle.period_start || cycle.periodStart || cycle.startDate);
  const end = toDateOnly(cycle.period_end || cycle.periodEnd || cycle.endDate);
  if (start && end) {
    return dateIso >= start && dateIso <= end;
  }

  const periodKey = String(cycle.periodKey || cycle.period_key || "").trim();
  if (periodKey && dateIso.startsWith(periodKey.slice(0, 7))) {
    return true;
  }
  return false;
}

function cycleEndsOnOrAfter(cycle: Record<string, any>, effectiveFrom: string): boolean {
  const status = String(cycle?.status || "").trim().toUpperCase();
  if (!CLOSED_PAYROLL_STATUSES.has(status)) return false;

  const end = toDateOnly(cycle.period_end || cycle.periodEnd || cycle.endDate);
  if (end) {
    return end >= effectiveFrom;
  }
  const periodKey = String(cycle.periodKey || cycle.period_key || "").trim();
  if (periodKey && periodKey.length >= 7) {
    return `${periodKey.slice(0, 7)}-28` >= effectiveFrom;
  }
  return false;
}

export class WorkspaceOperationsAdminService {
  /**
   * Resolves the caller's authoritative employee record & RBAC/operational profile strictly from Firestore.
   */
  public static async resolveActorContext(
    adminDb: any,
    actor: AuthenticatedUser | null | undefined,
    businessId: string
  ): Promise<ResolvedActorContext> {
    if (!actor || !actor.uid) {
      throw new FinopsException("UNAUTHENTICATED", "Authentification requise.");
    }
    const uid = actor.uid.trim();
    const role = actor.isSuperAdmin ? "SUPER_ADMIN" : normalizeRole(actor.role) || "";
    const email = String(actor.email || "").trim().toLowerCase();

    const empCol = adminDb.collection("employees");
    const [userSnap, employeesSnap] = await Promise.all([
      adminDb.collection("users").doc(uid).get(),
      empCol.where("business_id", "==", businessId).get()
    ]);

    const userData = userSnap?.exists ? (userSnap.data() || {}) : {};
    const authoritativeRole = actor.isSuperAdmin
      ? "SUPER_ADMIN"
      : normalizeRole(userData.role || role) || role;
    const docEmployeeId = String(userData.employee_id || userData.employeeId || "").trim();

    const matchesSameTenant = (rec: Record<string, any> | null | undefined, allowEmptyInTenantSubcol = false): boolean => {
      if (!rec) return false;
      const empBiz = String(rec.business_id || rec.businessId || "").trim();
      if (!empBiz) return allowEmptyInTenantSubcol;
      return empBiz === businessId;
    };

    const getBoundUids = (rec: Record<string, any>): string[] =>
      [rec.firebase_uid, rec.uid, rec.userId, rec.user_id]
        .filter((x) => typeof x === "string" && x.trim())
        .map((x) => x.trim());

    const isBoundToOtherUid = (rec: Record<string, any>): boolean => {
      const boundUids = getBoundUids(rec);
      return boundUids.length > 0 && !boundUids.includes(uid);
    };

    const pickEmployeeFromDocs = (docs: any[], allowEmptyTenant = false): Record<string, any> | null => {
      let emailCandidate: Record<string, any> | null = null;
      for (const d of docs) {
        const raw = typeof d?.data === "function" ? d.data() : d?.data;
        const data: Record<string, any> = { id: d.id, ...(raw || {}) };
        if (!matchesSameTenant(data, allowEmptyTenant)) continue;
        const candidateUids = [...getBoundUids(data), String(data.id || "").trim()].filter(Boolean);
        if (candidateUids.includes(uid) || (docEmployeeId && String(data.id || "").trim() === docEmployeeId && !isBoundToOtherUid(data))) {
          return data;
        }
        const candidateEmail = String(data.email || data.normalizedEmail || "").trim().toLowerCase();
        if (email && candidateEmail && candidateEmail === email && !isBoundToOtherUid(data) && !emailCandidate) {
          emailCandidate = data;
        }
      }
      return emailCandidate;
    };

    let matchedEmployee: Record<string, any> | null = null;

    // 1. Direct lookup employees/{uid}
    if (typeof empCol?.doc === "function") {
      const directEmpDoc = await empCol.doc(uid).get();
      if (directEmpDoc?.exists) {
        const data = { id: directEmpDoc.id || uid, ...(directEmpDoc.data() || {}) };
        if (matchesSameTenant(data)) {
          matchedEmployee = data;
        }
      }

      // 2. Direct lookup via users/{uid}.employee_id / employeeId
      if (!matchedEmployee && docEmployeeId && docEmployeeId !== uid) {
        const linkedSnap = await empCol.doc(docEmployeeId).get();
        if (linkedSnap?.exists) {
          const data = { id: linkedSnap.id || docEmployeeId, ...(linkedSnap.data() || {}) };
          if (matchesSameTenant(data) && !isBoundToOtherUid(data)) {
            matchedEmployee = data;
          }
        }
      }
    }

    // 3. Scan employees scoped by business_id
    if (!matchedEmployee && employeesSnap && Array.isArray(employeesSnap.docs)) {
      matchedEmployee = pickEmployeeFromDocs(employeesSnap.docs);
    }

    // 4. Tenant-scoped fallback for camelCase businessId documents (same tenant strictly verified)
    if (!matchedEmployee && typeof empCol?.where === "function") {
      const camelSnap = await empCol.where("businessId", "==", businessId).get();
      if (camelSnap && Array.isArray(camelSnap.docs)) {
        matchedEmployee = pickEmployeeFromDocs(camelSnap.docs);
      }
    }

    // 5. Tenant subcollection businesses/{businessId}/employees/{uid}
    if (!matchedEmployee && businessId && typeof adminDb.collection === "function") {
      const subCol = adminDb.collection(`businesses/${businessId}/employees`);
      if (subCol && typeof subCol.doc === "function") {
        const subEmpSnap = await subCol.doc(uid).get();
        if (subEmpSnap?.exists) {
          const data = { id: subEmpSnap.id || uid, ...(subEmpSnap.data() || {}) };
          if (matchesSameTenant(data, true) && !isBoundToOtherUid(data)) {
            matchedEmployee = data;
          }
        }
      }
    }

    const empProfile = extractRawOperationalProfileFromRecord(matchedEmployee);
    const usrProfile = extractRawOperationalProfileFromRecord(userData);
    const tokenProfile = extractRawOperationalProfileFromRecord(actor);

    const rawProfileConflict =
      empProfile.conflict ||
      usrProfile.conflict ||
      (empProfile.hasValue &&
        usrProfile.hasValue &&
        String(empProfile.rawValue).trim().toLowerCase() !==
          String(usrProfile.rawValue).trim().toLowerCase());

    const operationalProfile = empProfile.hasValue
      ? empProfile.rawValue
      : usrProfile.hasValue
        ? usrProfile.rawValue
        : tokenProfile.rawValue;

    const branchId = String(
      matchedEmployee?.branchId ||
        matchedEmployee?.branch_id ||
        userData.branchId ||
        userData.branch_id ||
        actor.branchId ||
        actor.branch_id ||
        ""
    ).trim();

    const departmentId = String(
      matchedEmployee?.departmentId ||
        matchedEmployee?.department_id ||
        userData.departmentId ||
        userData.department_id ||
        (actor as any)?.departmentId ||
        (actor as any)?.department_id ||
        ""
    ).trim();

    const displayName = String(
      matchedEmployee?.fullName ||
        matchedEmployee?.name ||
        userData.fullName ||
        userData.name ||
        actor.email ||
        uid
    ).trim();

    return {
      uid,
      email,
      role: authoritativeRole,
      displayName,
      businessId,
      branchId,
      departmentId,
      employee: matchedEmployee,
      operationalProfile,
      rawProfileConflict
    };
  }

  private static buildActorIdentifierSet(ctx: ResolvedActorContext): Set<string> {
    const ids = new Set<string>([ctx.uid]);
    if (ctx.employee?.id) ids.add(String(ctx.employee.id).trim());
    if (ctx.employee?.employeeId) ids.add(String(ctx.employee.employeeId).trim());
    if (ctx.employee?.firebase_uid) ids.add(String(ctx.employee.firebase_uid).trim());
    if (ctx.employee?.uid) ids.add(String(ctx.employee.uid).trim());
    return ids;
  }

  private static async readBusinessSettingsDoc(adminDb: any, businessId: string): Promise<any> {
    const [bsSnap, legacyPayrollSnap, legacyTaxSnap] = await Promise.all([
      adminDb.collection("business_settings").doc(businessId).get(),
      adminDb
        .collection("businesses")
        .doc(businessId)
        .collection("settings")
        .doc("payroll_policies")
        .get(),
      adminDb
        .collection("businesses")
        .doc(businessId)
        .collection("settings")
        .doc("tax_config")
        .get()
    ]);
    const bs = bsSnap?.exists ? bsSnap.data() || {} : {};
    const legPolicies = legacyPayrollSnap?.exists ? legacyPayrollSnap.data() || {} : null;
    const legTax = legacyTaxSnap?.exists ? legacyTaxSnap.data() || {} : null;
    return {
      ...bs,
      ...(legPolicies && !bs.payroll_policies ? { payroll_policies: legPolicies } : {}),
      ...(legTax && !bs.tax_config ? { tax_config: legTax } : {})
    };
  }

  private static async runIndexedQueryWithFallback(
    indexedQuery: any,
    fallbackQuery: any,
    label: string
  ): Promise<any> {
    try {
      return await indexedQuery.get();
    } catch (err) {
      if (!isFirestoreIndexMissingError(err)) {
        throw err;
      }
      console.warn(
        `[WorkspaceOperationsAdminService] Missing composite index for ${label}; retrying bounded unordered tenant-scoped query.`,
        { detail: sanitizeErrorMessageForLogs(err) }
      );
      return await fallbackQuery.get();
    }
  }

  private static async queryScopedLedgerTransactions(
    adminDb: any,
    targetBusinessId: string,
    ctx: ResolvedActorContext,
    actorIds: Set<string>
  ): Promise<LedgerTransaction[]> {
    const colRef = adminDb.collection("ledger_transactions");
    const queries: Promise<any>[] = [];

    for (const idVal of actorIds) {
      if (!idVal) continue;
      const byEmployeeId = colRef.where("business_id", "==", targetBusinessId).where("employeeId", "==", idVal);
      queries.push(
        this.runIndexedQueryWithFallback(
          applyBoundedOrderAndLimit(byEmployeeId, "date", "desc", 250),
          applyBoundedLimitOnly(byEmployeeId, 250),
          "ledger_transactions(business_id,employeeId,date)"
        )
      );
      const bySnakeEmployeeId = colRef.where("business_id", "==", targetBusinessId).where("employee_id", "==", idVal);
      queries.push(
        this.runIndexedQueryWithFallback(
          applyBoundedOrderAndLimit(bySnakeEmployeeId, "date", "desc", 250),
          applyBoundedLimitOnly(bySnakeEmployeeId, 250),
          "ledger_transactions(business_id,employee_id,date)"
        )
      );
    }

    const byEmployeeUid = colRef.where("business_id", "==", targetBusinessId).where("employeeUid", "==", ctx.uid);
    queries.push(
      this.runIndexedQueryWithFallback(
        applyBoundedOrderAndLimit(byEmployeeUid, "date", "desc", 250),
        applyBoundedLimitOnly(byEmployeeUid, 250),
        "ledger_transactions(business_id,employeeUid,date)"
      )
    );
    const byCreatedBy = colRef.where("business_id", "==", targetBusinessId).where("createdBy", "==", ctx.uid);
    queries.push(
      this.runIndexedQueryWithFallback(
        applyBoundedOrderAndLimit(byCreatedBy, "date", "desc", 250),
        applyBoundedLimitOnly(byCreatedBy, 250),
        "ledger_transactions(business_id,createdBy,date)"
      )
    );
    if (ctx.email) {
      const byEmployeeEmail = colRef.where("business_id", "==", targetBusinessId).where("employeeEmail", "==", ctx.email);
      queries.push(
        this.runIndexedQueryWithFallback(
          applyBoundedOrderAndLimit(byEmployeeEmail, "date", "desc", 250),
          applyBoundedLimitOnly(byEmployeeEmail, 250),
          "ledger_transactions(business_id,employeeEmail,date)"
        )
      );
    }

    const snaps = await Promise.all(queries);
    const dedup = new Map<string, LedgerTransaction>();
    for (const snap of snaps) {
      for (const d of snap?.docs || []) {
        if (!dedup.has(d.id)) {
          dedup.set(d.id, { id: d.id, ...(d.data() || {}) } as LedgerTransaction);
        }
      }
    }

    return Array.from(dedup.values())
      .filter((tx) => matchesEmployeeRecord(tx as any, ctx.uid, ctx.email, actorIds))
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  }

  private static async queryScopedExpenseClaims(
    adminDb: any,
    targetBusinessId: string,
    ctx: ResolvedActorContext,
    actorIds: Set<string>,
    canSeeAllClaims: boolean
  ): Promise<ExpenseClaim[]> {
    const colRef = adminDb.collection(EXPENSE_CLAIMS_COLLECTION);
    if (canSeeAllClaims) {
      const allClaimsBase = colRef.where("business_id", "==", targetBusinessId);
      const snap = await this.runIndexedQueryWithFallback(
        applyBoundedOrderAndLimit(allClaimsBase, "createdAt", "desc", 200),
        applyBoundedLimitOnly(allClaimsBase, 200),
        "expense_claims(business_id,createdAt)"
      );
      return (snap?.docs || [])
        .map((d: any) => ({ id: d.id, ...(d.data() || {}) } as ExpenseClaim))
        .sort((a: ExpenseClaim, b: ExpenseClaim) =>
          String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
        );
    }

    const queries: Promise<any>[] = [];
    for (const idVal of actorIds) {
      if (!idVal) continue;
      const byEmployeeId = colRef.where("business_id", "==", targetBusinessId).where("employeeId", "==", idVal);
      queries.push(
        this.runIndexedQueryWithFallback(
          applyBoundedOrderAndLimit(byEmployeeId, "createdAt", "desc", 200),
          applyBoundedLimitOnly(byEmployeeId, 200),
          "expense_claims(business_id,employeeId,createdAt)"
        )
      );
    }
    const byEmployeeUid = colRef.where("business_id", "==", targetBusinessId).where("employeeUid", "==", ctx.uid);
    queries.push(
      this.runIndexedQueryWithFallback(
        applyBoundedOrderAndLimit(byEmployeeUid, "createdAt", "desc", 200),
        applyBoundedLimitOnly(byEmployeeUid, 200),
        "expense_claims(business_id,employeeUid,createdAt)"
      )
    );

    const snaps = await Promise.all(queries);
    const dedup = new Map<string, ExpenseClaim>();
    for (const snap of snaps) {
      for (const d of snap?.docs || []) {
        if (!dedup.has(d.id)) {
          dedup.set(d.id, { id: d.id, ...(d.data() || {}) } as ExpenseClaim);
        }
      }
    }

    return Array.from(dedup.values())
      .filter((c) => matchesEmployeeRecord(c as any, ctx.uid, ctx.email, actorIds))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  }

  /**
   * Returns scoped workspace data (controls, employee-only ledger transactions, expense claims, settings/tax history).
   */
  public static async getWorkspaceContext(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    businessId?: string;
  }): Promise<{
    businessId: string;
    controls: EffectiveWorkspaceControls;
    settings: WorkspaceControlsSettings;
    settingsHistory: WorkspaceSettingsChangeLog[];
    employee: Record<string, any> | null;
    transactions: LedgerTransaction[];
    expenseClaims: ExpenseClaim[];
    payrollTaxPolicy: Record<string, any>;
    payrollTaxHistory: Record<string, any>[];
  }> {
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, {
      businessId: params.businessId
    });
    BackendAuthorizationService.authorize({
      actor: params.actor,
      actorStatus: (params.actor as any)?.status,
      operation: "LEDGER_READ",
      targetBusinessId
    });

    const ctx = await this.resolveActorContext(params.adminDb, params.actor, targetBusinessId);
    const actorIds = this.buildActorIdentifierSet(ctx);
    const settingsDoc = await this.readBusinessSettingsDoc(params.adminDb, targetBusinessId);

    const settings = extractWorkspaceControlsSettings(settingsDoc);
    const controls = resolveEffectiveWorkspaceControls(settingsDoc, {
      branchId: ctx.branchId,
      employeeId: ctx.employee?.id || ctx.uid
    });

    const canSeeAllClaims =
      canDecideExpenseClaimRole(ctx.role) || ctx.role === "AUDITOR" || ctx.role === "SUPER_ADMIN";

    const [transactions, expenseClaims, settingsHistorySnap, taxPolicyGov] = await Promise.all([
      this.queryScopedLedgerTransactions(params.adminDb, targetBusinessId, ctx, actorIds),
      this.queryScopedExpenseClaims(
        params.adminDb,
        targetBusinessId,
        ctx,
        actorIds,
        canSeeAllClaims
      ),
      canManageWorkspaceSettingsRole(ctx.role)
        ? this.runIndexedQueryWithFallback(
            applyBoundedOrderAndLimit(
              params.adminDb
                .collection(WORKSPACE_SETTINGS_HISTORY_COLLECTION)
                .where("business_id", "==", targetBusinessId),
              "changedAt",
              "desc",
              50
            ),
            applyBoundedLimitOnly(
              params.adminDb
                .collection(WORKSPACE_SETTINGS_HISTORY_COLLECTION)
                .where("business_id", "==", targetBusinessId),
              50
            ),
            "workspace_settings_history(business_id,changedAt)"
          )
        : Promise.resolve({ docs: [] }),
      this.getPayrollTaxGovernance(params.adminDb, targetBusinessId, params.actor)
    ]);

    const settingsHistory: WorkspaceSettingsChangeLog[] = (settingsHistorySnap?.docs || [])
      .map((d: any) => ({ id: d.id, ...(d.data() || {}) }))
      .sort((a: any, b: any) => String(b.changedAt || "").localeCompare(String(a.changedAt || "")))
      .slice(0, 50);

    return {
      businessId: targetBusinessId,
      controls,
      settings,
      settingsHistory,
      employee: ctx.employee,
      transactions,
      expenseClaims,
      payrollTaxPolicy: taxPolicyGov.currentPolicy,
      payrollTaxHistory: taxPolicyGov.history
    };
  }

  /**
   * Lists strictly employee-scoped ledger transactions (never exposing colleague sales).
   */
  public static async getScopedWorkspaceTransactions(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    businessId?: string;
  }): Promise<{ businessId: string; transactions: LedgerTransaction[] }> {
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, {
      businessId: params.businessId
    });
    BackendAuthorizationService.authorize({
      actor: params.actor,
      operation: "LEDGER_READ",
      targetBusinessId
    });

    const ctx = await this.resolveActorContext(params.adminDb, params.actor, targetBusinessId);
    const actorIds = this.buildActorIdentifierSet(ctx);
    const transactions = await this.queryScopedLedgerTransactions(
      params.adminDb,
      targetBusinessId,
      ctx,
      actorIds
    );

    return { businessId: targetBusinessId, transactions };
  }

  /**
   * Phase 1: Admin settings update for workspace toggles & branch/employee overrides with immutable change log.
   */
  public static async updateWorkspaceSettings(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{
    settings: WorkspaceControlsSettings;
    historyEntry: WorkspaceSettingsChangeLog;
  }> {
    const body = params.body || {};
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const effectiveIdemKey = requireExplicitIdempotencyKey(params.idempotencyKey);

    const scope = String(body.scope || "GLOBAL").trim().toUpperCase() as
      | "GLOBAL"
      | "BRANCH"
      | "EMPLOYEE";
    const rawTargetId = typeof body.targetId === "string" ? body.targetId.trim() : "";

    if ((scope === "BRANCH" || scope === "EMPLOYEE") && !rawTargetId) {
      throw new FinopsException(
        "MISSING_OVERRIDE_TARGET",
        `Un identifiant cible (${scope}) est requis pour configurer une exception.`
      );
    }

    const ctx = await this.resolveActorContext(params.adminDb, params.actor, targetBusinessId);
    const isBranchScopedManager = ctx.role === "MANAGER" && Boolean(ctx.branchId);

    if (scope === "GLOBAL" && isBranchScopedManager) {
      throw new FinopsException(
        "FORBIDDEN_BRANCH_ACCESS",
        "Un manager rattaché à une succursale ne peut pas modifier la configuration globale de l'entreprise."
      );
    }

    let resolvedTargetBranchId: string | undefined;
    if (scope === "BRANCH") {
      resolvedTargetBranchId = rawTargetId;
    } else if (scope === "EMPLOYEE") {
      const empSnap = await params.adminDb.collection("employees").doc(rawTargetId).get();
      const empData = empSnap?.exists ? empSnap.data() || {} : null;
      if (empData) {
        const empBiz = String(empData.business_id || empData.businessId || "").trim();
        if (empBiz && empBiz !== targetBusinessId) {
          throw new FinopsException(
            "TENANT_ISOLATION_VIOLATION",
            "Le collaborateur ciblé n'appartient pas à cette entreprise."
          );
        }
        resolvedTargetBranchId = String(empData.branchId || empData.branch_id || "").trim() || undefined;
      }
      if (isBranchScopedManager && !resolvedTargetBranchId) {
        throw new FinopsException(
          "FORBIDDEN_BRANCH_ACCESS",
          "Impossible de vérifier la succursale du collaborateur ciblé dans le périmètre du manager."
        );
      }
    }

    const { result } = await FinancialTransactionContext.execute<
      { existingSettingsDoc: any; actorName: string; actorRole: string },
      { settings: WorkspaceControlsSettings; historyEntry: WorkspaceSettingsChangeLog }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: {
          ...params.actor!,
          role: ctx.role,
          branch_id: ctx.branchId || params.actor?.branch_id || params.actor?.branchId
        },
        operation: "WORKSPACE_SETTINGS_WRITE",
        targetBusinessId,
        targetBranchId: resolvedTargetBranchId,
        claimedRole: body.role,
        claimedBusinessId: body.businessId ?? body.business_id
      },
      operationName: "WORKSPACE_SETTINGS_WRITE",
      idempotencyKey: effectiveIdemKey,
      requestPayload: body,
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const bsRef = params.adminDb.collection("business_settings").doc(auth.businessId);
        const userRef = params.adminDb.collection("users").doc(auth.uid);
        const [bsSnap, userSnap] = await Promise.all([
          transaction.get(bsRef),
          transaction.get(userRef)
        ]);
        const userData = userSnap?.exists ? userSnap.data() || {} : {};
        const actorName = String(
          userData.fullName || userData.name || params.actor?.email || auth.uid
        ).trim();
        return {
          existingSettingsDoc: bsSnap?.exists ? bsSnap.data() || {} : {},
          actorName,
          actorRole: auth.role
        };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const current = extractWorkspaceControlsSettings(reads.existingSettingsDoc);
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";

        const next: WorkspaceControlsSettings = {
          sales_enabled: current.sales_enabled,
          services_enabled: current.services_enabled,
          expense_claims_enabled: current.expense_claims_enabled,
          branchOverrides: { ...(current.branchOverrides || {}) },
          employeeOverrides: { ...(current.employeeOverrides || {}) },
          updatedAt: serverIsoDate,
          updatedBy: auth.uid,
          updatedByName: reads.actorName,
          updatedByRole: auth.role
        };

        let oldValue: Record<string, any> = {};
        let newValue: Record<string, any> = {};
        let targetId: string | undefined;
        let targetLabel: string | undefined;

        if (scope === "GLOBAL") {
          oldValue = {
            sales_enabled: current.sales_enabled,
            services_enabled: current.services_enabled,
            expense_claims_enabled: current.expense_claims_enabled
          };
          if (typeof body.sales_enabled === "boolean") next.sales_enabled = body.sales_enabled;
          if (typeof body.services_enabled === "boolean") next.services_enabled = body.services_enabled;
          if (typeof body.expense_claims_enabled === "boolean") {
            next.expense_claims_enabled = body.expense_claims_enabled;
          }
          newValue = {
            sales_enabled: next.sales_enabled,
            services_enabled: next.services_enabled,
            expense_claims_enabled: next.expense_claims_enabled
          };
        } else if (scope === "BRANCH" || scope === "EMPLOYEE") {
          targetId = rawTargetId;
          targetLabel = typeof body.targetLabel === "string" ? body.targetLabel.trim() : targetId;
          if (!targetId) {
            throw new FinopsException(
              "MISSING_OVERRIDE_TARGET",
              `Un identifiant cible (${scope}) est requis pour configurer une exception.`
            );
          }

          const map = scope === "BRANCH" ? next.branchOverrides : next.employeeOverrides;
          oldValue = map[targetId] ? { ...map[targetId] } : { inherited: true };

          if (body.removeOverride === true) {
            delete map[targetId];
            newValue = { removed: true, inherited: true };
          } else {
            const ovr: WorkspaceFeatureOverride = {
              ...(typeof body.sales_enabled === "boolean" ? { sales_enabled: body.sales_enabled } : {}),
              ...(typeof body.services_enabled === "boolean"
                ? { services_enabled: body.services_enabled }
                : {}),
              ...(typeof body.expense_claims_enabled === "boolean"
                ? { expense_claims_enabled: body.expense_claims_enabled }
                : {}),
              updatedAt: serverIsoDate,
              updatedBy: auth.uid,
              updatedByName: reads.actorName,
              ...(reason ? { reason } : {})
            };
            if (
              ovr.sales_enabled === undefined &&
              ovr.services_enabled === undefined &&
              ovr.expense_claims_enabled === undefined
            ) {
              throw new FinopsException(
                "EMPTY_OVERRIDE_PAYLOAD",
                "Au moins un paramètre explicite doit être défini pour l'exception."
              );
            }
            map[targetId] = ovr;
            newValue = { ...ovr };
          }
        } else {
          throw new FinopsException(
            "INVALID_SETTINGS_SCOPE",
            "Portée de configuration invalide (GLOBAL, BRANCH ou EMPLOYEE)."
          );
        }

        const historyId = generateId("wsc_log");
        const historyEntry: WorkspaceSettingsChangeLog = {
          id: historyId,
          business_id: auth.businessId,
          scope,
          ...(targetId ? { targetId } : {}),
          ...(targetLabel ? { targetLabel } : {}),
          actorUid: auth.uid,
          actorName: reads.actorName,
          actorRole: auth.role,
          changedAt: serverIsoDate,
          oldValue,
          newValue,
          ...(reason ? { reason } : {})
        };

        const bsRef = params.adminDb.collection("business_settings").doc(auth.businessId);
        const historyRef = params.adminDb
          .collection(WORKSPACE_SETTINGS_HISTORY_COLLECTION)
          .doc(historyId);

        transaction.set(
          bsRef,
          {
            business_id: auth.businessId,
            businessId: auth.businessId,
            workspace_controls: next,
            updatedAt: serverIsoDate
          },
          { merge: true }
        );
        transaction.set(historyRef, historyEntry);

        return {
          result: { settings: next, historyEntry },
          audit: {
            action: "WORKSPACE_CONTROLS_UPDATED",
            referenceId: historyId,
            status: "SUCCESS",
            details: `Workspace controls updated (${scope}${targetId ? `:${targetId}` : ""})`,
            beforeState: oldValue,
            afterState: newValue
          }
        };
      }
    });

    return result;
  }

  /**
   * Phase 2 & 4: Authenticated backend endpoint for workspace commercial SALES & SERVICES.
   * Strictly enforces RBAC + operationalProfilePolicy + admin toggles + anti-impersonation + double-entry ledger.
   */
  public static async createWorkspaceCommercialTransaction(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{
    replayed: boolean;
    entry: LedgerTransaction;
    transactionId: string;
    businessReference: string;
  }> {
    const body = params.body || {};
    assertNoForbiddenClientKeys(body);
    const effectiveIdemKey = requireExplicitIdempotencyKey(params.idempotencyKey);
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);

    const ctx = await this.resolveActorContext(params.adminDb, params.actor, targetBusinessId);
    const actorIds = this.buildActorIdentifierSet(ctx);

    // Explicit anti-spoofing guard: client cannot specify another employeeId
    const claimedEmpId =
      typeof body.employeeId === "string"
        ? body.employeeId.trim()
        : typeof body.employee_id === "string"
          ? body.employee_id.trim()
          : "";
    if (claimedEmpId && !actorIds.has(claimedEmpId)) {
      throw new FinopsException(
        "EMPLOYEE_IMPERSONATION_FORBIDDEN",
        "Impossible d'enregistrer une vente ou prestation au nom d'un autre collaborateur."
      );
    }

    const claimedEmpUid =
      typeof body.employeeUid === "string"
        ? body.employeeUid.trim()
        : typeof body.employee_uid === "string"
          ? body.employee_uid.trim()
          : "";
    if (claimedEmpUid && claimedEmpUid !== ctx.uid) {
      throw new FinopsException(
        "EMPLOYEE_IMPERSONATION_FORBIDDEN",
        "Usurpation d'identifiant collaborateur interdite."
      );
    }

    const rawKind = String(body.transactionKind || body.kind || "").trim().toUpperCase();
    const rawCategory = String(body.category || "").trim().toUpperCase();
    const mode: "SALE" | "SERVICE" =
      rawKind === "SERVICE" ||
      (!rawKind && (rawCategory.includes("SERVICE") || rawCategory.includes("PRESTATION")))
        ? "SERVICE"
        : "SALE";

    const settingsDoc = await this.readBusinessSettingsDoc(params.adminDb, targetBusinessId);
    const resolvedEmployeeId = String(ctx.employee?.id || ctx.uid).trim();
    const effectiveBranchId = resolveBranchScopeStrict({
      role: ctx.role,
      actorBranchId: ctx.branchId,
      requestedBranchId: body.branchId ?? body.branch_id
    });
    const controls = resolveEffectiveWorkspaceControls(settingsDoc, {
      branchId: effectiveBranchId,
      employeeId: resolvedEmployeeId
    });

    const access = evaluateWorkspaceCommercialAccess({
      role: ctx.role,
      operationalProfile: ctx.operationalProfile,
      rawProfileConflict: ctx.rawProfileConflict,
      controls,
      mode,
      allowExecutiveRoleBypass: isExecutiveRbacRole(ctx.role)
    });

    if (!access.allowed) {
      throw new FinopsException(access.code, access.reason);
    }

    const amountCents =
      typeof body.amountCents === "number" && Number.isFinite(body.amountCents)
        ? Math.round(body.amountCents)
        : typeof body.amount_cents === "number" && Number.isFinite(body.amount_cents)
          ? Math.round(body.amount_cents)
          : typeof body.amount === "number" && Number.isFinite(body.amount)
            ? Math.round(body.amount * 100)
            : NaN;

    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      throw new FinopsException(
        "INVALID_AMOUNT",
        "Le montant de l'opération doit être strictement supérieur à zéro."
      );
    }

    const currency = String(body.currency || "HTG").trim().toUpperCase();
    if (currency !== "HTG" && currency !== "USD") {
      throw new FinopsException("INVALID_CURRENCY", "Seules les devises HTG et USD sont acceptées.");
    }

    const paymentMethod = String(body.paymentMethod || body.payment_method || "CASH")
      .trim()
      .toUpperCase();
    if (!ALLOWED_PAYMENT_METHODS.has(paymentMethod)) {
      throw new FinopsException(
        "INVALID_PAYMENT_METHOD",
        `Mode de paiement invalide [${paymentMethod}].`
      );
    }

    const accountingDate = assertValidIsoDateOrHaitiToday(
      body.accountingDate ?? body.accounting_date
    );
    const periodKey = resolvePeriodKeyFromIsoDate(accountingDate);
    const description = String(body.description || "").trim();
    if (!description) {
      throw new FinopsException("MISSING_DESCRIPTION", "Une description est obligatoire.");
    }

    const category =
      String(body.category || "").trim() || (mode === "SERVICE" ? "SERVICES" : "RETAIL_SALES");

    const businessReference =
      typeof body.businessReference === "string" && body.businessReference.trim()
        ? body.businessReference.trim()
        : `WS_${mode}_${effectiveIdemKey}`;

    const debitAccountCode = paymentMethod === "CASH" ? "1000" : "1010";
    const creditAccountCode = mode === "SERVICE" ? "4000" : "4100";

    const blueprint = AccountingValidator.validateLedgerIntent({
      businessId: targetBusinessId,
      branchId: effectiveBranchId,
      currency,
      amountCents,
      debitAccountCode,
      creditAccountCode,
      businessReference,
      type: "INCOME",
      description,
      category,
      source: "WORKSPACE",
      accountingDate,
      allowClientAccountingDate: true
    });

    // Calculate commission metadata using official CommissionEngine
    let commissionMeta: { commissionAmount: number; effectiveRate: number; planIdApplied?: string } | null = null;
    try {
      const plansSnap = await params.adminDb
        .collection("commission_plans")
        .where("business_id", "==", targetBusinessId)
        .get();
      const activePlans = (plansSnap?.docs || []).map((d: any) => ({ id: d.id, ...(d.data() || {}) }));
      const empDefaultRate = Number(ctx.employee?.commission_rate ?? ctx.employee?.commissionRate ?? 0) || 0;
      const comm = CommissionEngine.calculateTransactionCommission(
        amountCents / 100,
        category,
        ctx.departmentId || "GENERAL",
        activePlans,
        ctx.employee?.commission_plan_id,
        empDefaultRate
      );
      commissionMeta = {
        commissionAmount: comm.commissionAmount,
        effectiveRate: comm.effectiveRate,
        ...(comm.planIdApplied ? { planIdApplied: comm.planIdApplied } : {})
      };
    } catch {
      commissionMeta = null;
    }

    const txId = generateId("tx_ws");
    const refLockId = buildReferenceLockDocId(targetBusinessId, `WORKSPACE_${mode}`, businessReference);

    const execResult = await FinancialTransactionContext.execute<
      { refLockSnap: any; periodSnap: any; closedCycles: Record<string, any>[] },
      { entry: LedgerTransaction; transactionId: string; businessReference: string }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: { ...params.actor!, role: ctx.role },
        operation: "WORKSPACE_COMMERCIAL_SALE",
        targetBusinessId,
        targetBranchId: effectiveBranchId,
        operationalProfile: ctx.operationalProfile,
        claimedBusinessId: body.businessId ?? body.business_id
      },
      operationName: `WORKSPACE_${mode}`,
      idempotencyKey: effectiveIdemKey,
      requestPayload: {
        businessId: targetBusinessId,
        employeeId: resolvedEmployeeId,
        mode,
        amountCents,
        currency,
        paymentMethod,
        accountingDate,
        category,
        description,
        businessReference
      },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const refLockRef = params.adminDb
          .collection(LEDGER_REFERENCE_LOCKS_COLLECTION)
          .doc(refLockId);
        const periodDocId = buildAccountingPeriodDocId(auth.businessId, periodKey);
        const periodRef = params.adminDb.collection(ACCOUNTING_PERIODS_COLLECTION).doc(periodDocId);
        const cyclesQuery = params.adminDb
          .collection("payroll_cycles")
          .where("business_id", "==", auth.businessId);

        const [refLockSnap, periodSnap, cyclesSnap] = await Promise.all([
          transaction.get(refLockRef),
          transaction.get(periodRef),
          transaction.get(cyclesQuery)
        ]);
        const closedCycles = (cyclesSnap?.docs || []).map((d: any) => ({
          id: d.id,
          ...(d.data() || {})
        }));
        return { refLockSnap, periodSnap, closedCycles };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        if (reads.refLockSnap?.exists) {
          throw new FinopsException(
            "DUPLICATE_BUSINESS_REFERENCE",
            `Une écriture avec la référence [${businessReference}] existe déjà.`
          );
        }

        if (reads.periodSnap?.exists) {
          const periodData = reads.periodSnap.data() || {};
          if (String(periodData.status || "").toUpperCase() === "CLOSED") {
            throw new FinopsException(
              "ACCOUNTING_PERIOD_CLOSED",
              `La période comptable [${periodKey}] est clôturée.`
            );
          }
        }

        const blockedCycle = reads.closedCycles.find((c) => isDateWithinClosedCycle(accountingDate, c));
        if (blockedCycle) {
          throw new FinopsException(
            "PAYROLL_PERIOD_CLOSED",
            `Impossible d'imputer à la date [${accountingDate}] : la période de paie [${blockedCycle.periodKey || blockedCycle.id}] est déjà clôturée.`
          );
        }

        const officialEntry = AccountingValidator.buildOfficialLedgerEntry({
          id: txId,
          blueprint,
          signerId: auth.uid,
          serverIsoDate
        });

        const enrichedEntry: LedgerTransaction = {
          ...officialEntry,
          employeeId: resolvedEmployeeId,
          employee_id: resolvedEmployeeId,
          employeeUid: ctx.uid,
          employeeEmail: ctx.email,
          employee_email: ctx.email,
          employeeName: ctx.displayName,
          ...(ctx.departmentId ? { departmentId: ctx.departmentId, department_id: ctx.departmentId } : {}),
          payment_method: paymentMethod as any,
          paymentMethod: paymentMethod as any,
          transactionKind: mode,
          ...(commissionMeta
            ? {
                commission_rate_applied: commissionMeta.effectiveRate,
                commission_amount: commissionMeta.commissionAmount,
                ...(typeof commissionMeta.planIdApplied === "string" &&
                commissionMeta.planIdApplied.trim()
                  ? { commission_plan_id: commissionMeta.planIdApplied.trim() }
                  : {})
              }
            : {}),
          metadata: {
            ...(officialEntry.metadata || {}),
            businessReference,
            transactionKind: mode,
            paymentMethod,
            employeeId: resolvedEmployeeId,
            employeeUid: ctx.uid,
            ...(commissionMeta ? { commissionSnapshot: commissionMeta } : {})
          }
        } as LedgerTransaction;

        const txRef = params.adminDb.collection("ledger_transactions").doc(txId);
        const refLockRef = params.adminDb
          .collection(LEDGER_REFERENCE_LOCKS_COLLECTION)
          .doc(refLockId);

        transaction.set(txRef, enrichedEntry);
        transaction.set(refLockRef, {
          id: refLockId,
          business_id: auth.businessId,
          operationType: `WORKSPACE_${mode}`,
          businessReference,
          transactionId: txId,
          createdAt: serverIsoDate,
          createdBy: auth.uid
        });

        return {
          result: {
            entry: enrichedEntry,
            transactionId: txId,
            businessReference
          },
          audit: {
            action: `WORKSPACE_${mode}_CREATED`,
            referenceId: txId,
            status: "SUCCESS",
            details: `${mode} ${amountCents / 100} ${currency} (${paymentMethod}) by ${resolvedEmployeeId}`,
            afterState: {
              transactionId: txId,
              mode,
              amountCents,
              currency,
              paymentMethod,
              employeeId: resolvedEmployeeId,
              accountingDate
            }
          }
        };
      }
    });

    return {
      replayed: execResult.replayed,
      ...execResult.result
    };
  }

  /**
   * Phase 3: Create / save draft or directly submit an expense claim (never touches ledger_transactions).
   */
  public static async createExpenseClaim(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ claim: ExpenseClaim; replayed: boolean }> {
    const body = params.body || {};
    assertNoForbiddenClientKeys(body);
    const effectiveIdemKey = requireExplicitIdempotencyKey(params.idempotencyKey);
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const ctx = await this.resolveActorContext(params.adminDb, params.actor, targetBusinessId);
    const actorIds = this.buildActorIdentifierSet(ctx);

    const claimedEmpId =
      typeof body.employeeId === "string"
        ? body.employeeId.trim()
        : typeof body.employee_id === "string"
          ? body.employee_id.trim()
          : "";
    if (claimedEmpId && !actorIds.has(claimedEmpId)) {
      throw new FinopsException(
        "EMPLOYEE_IMPERSONATION_FORBIDDEN",
        "Impossible de créer une note de frais au nom d'un autre collaborateur."
      );
    }

    const settingsDoc = await this.readBusinessSettingsDoc(params.adminDb, targetBusinessId);
    const resolvedEmployeeId = String(ctx.employee?.id || ctx.uid).trim();
    const effectiveBranchId = resolveBranchScopeStrict({
      role: ctx.role,
      actorBranchId: ctx.branchId,
      requestedBranchId: body.branchId ?? body.branch_id
    });
    const controls = resolveEffectiveWorkspaceControls(settingsDoc, {
      branchId: effectiveBranchId,
      employeeId: resolvedEmployeeId
    });

    const access = evaluateWorkspaceCommercialAccess({
      role: ctx.role,
      operationalProfile: ctx.operationalProfile,
      rawProfileConflict: ctx.rawProfileConflict,
      controls,
      mode: "EXPENSE_CLAIM",
      allowExecutiveRoleBypass: isExecutiveRbacRole(ctx.role)
    });
    if (!access.allowed) {
      throw new FinopsException(access.code, access.reason);
    }

    const amountCents =
      typeof body.amountCents === "number" && Number.isFinite(body.amountCents)
        ? Math.round(body.amountCents)
        : typeof body.amount === "number" && Number.isFinite(body.amount)
          ? Math.round(body.amount * 100)
          : NaN;
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      throw new FinopsException(
        "INVALID_AMOUNT",
        "Le montant de la note de frais doit être strictement supérieur à zéro."
      );
    }

    const currency = String(body.currency || "HTG").trim().toUpperCase();
    if (currency !== "HTG" && currency !== "USD") {
      throw new FinopsException("INVALID_CURRENCY", "Seules les devises HTG et USD sont acceptées.");
    }

    const expenseDate = assertValidIsoDateOrHaitiToday(body.expenseDate ?? body.accountingDate);
    const description = String(body.description || "").trim();
    if (!description) {
      throw new FinopsException("MISSING_DESCRIPTION", "Le motif de la dépense est obligatoire.");
    }

    const category = String(body.category || "EXPENSE_REIMBURSEMENT").trim();
    const receiptRef = typeof body.receiptRef === "string" ? body.receiptRef.trim() : "";
    const submitImmediately = body.submitImmediately === true;
    const claimId = generateId("exp_claim");

    const { replayed, result } = await FinancialTransactionContext.execute<
      Record<string, never>,
      { claim: ExpenseClaim }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: { ...params.actor!, role: ctx.role },
        operation: "WORKSPACE_EXPENSE_CLAIM",
        targetBusinessId,
        targetBranchId: effectiveBranchId,
        claimedBusinessId: body.businessId ?? body.business_id
      },
      operationName: "WORKSPACE_EXPENSE_CLAIM_CREATE",
      idempotencyKey: effectiveIdemKey,
      requestPayload: {
        businessId: targetBusinessId,
        employeeId: resolvedEmployeeId,
        amountCents,
        currency,
        expenseDate,
        category,
        description,
        receiptRef,
        submitImmediately
      },
      nowMs: params.nowMs,
      prepareReads: async () => ({}),
      validateAndWrite: ({ transaction, auth, serverIsoDate }) => {
        const status: ExpenseClaimStatus = submitImmediately ? "PENDING" : "DRAFT";
        const claim: ExpenseClaim = {
          id: claimId,
          business_id: auth.businessId,
          branchId: effectiveBranchId,
          ...(ctx.departmentId ? { departmentId: ctx.departmentId } : {}),
          employeeId: resolvedEmployeeId,
          employeeUid: ctx.uid,
          employeeEmail: ctx.email,
          employeeName: ctx.displayName,
          ...(typeof body.title === "string" && body.title.trim() ? { title: body.title.trim() } : {}),
          description,
          category,
          amount: Math.round(amountCents) / 100,
          amount_cents: amountCents,
          currency: currency as "HTG" | "USD",
          expenseDate,
          ...(receiptRef ? { receiptRef } : {}),
          status,
          ...(submitImmediately ? { submittedAt: serverIsoDate } : {}),
          createdAt: serverIsoDate,
          updatedAt: serverIsoDate,
          createdByUid: auth.uid
        };

        const claimRef = params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claimId);
        transaction.set(claimRef, claim);

        return {
          result: { claim },
          audit: {
            action: submitImmediately ? "EXPENSE_CLAIM_SUBMITTED" : "EXPENSE_CLAIM_DRAFT_CREATED",
            referenceId: claimId,
            status: "SUCCESS",
            details: `Expense claim ${claimId} (${status}) ${claim.amount} ${claim.currency}`,
            afterState: { claimId, status, amountCents, currency }
          }
        };
      }
    });

    return { claim: result.claim, replayed };
  }

  /**
   * Phase 3: Submit a DRAFT expense claim for approval (DRAFT -> PENDING).
   */
  public static async submitExpenseClaim(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    claimId: string;
    idempotencyKey: string;
    body?: Record<string, any>;
    nowMs?: number;
  }): Promise<{ claim: ExpenseClaim; replayed: boolean }> {
    const body = params.body || {};
    const effectiveIdemKey = requireExplicitIdempotencyKey(params.idempotencyKey);
    const claimId = String(params.claimId || "").trim();
    if (!claimId) {
      throw new FinopsException("MISSING_CLAIM_ID", "Identifiant de note de frais requis.");
    }
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const ctx = await this.resolveActorContext(params.adminDb, params.actor, targetBusinessId);
    const settingsDoc = await this.readBusinessSettingsDoc(params.adminDb, targetBusinessId);
    const controls = resolveEffectiveWorkspaceControls(settingsDoc, {
      branchId: ctx.branchId,
      employeeId: ctx.employee?.id || ctx.uid
    });
    const access = evaluateWorkspaceCommercialAccess({
      role: ctx.role,
      operationalProfile: ctx.operationalProfile,
      rawProfileConflict: ctx.rawProfileConflict,
      controls,
      mode: "EXPENSE_CLAIM",
      allowExecutiveRoleBypass: isExecutiveRbacRole(ctx.role)
    });
    if (!access.allowed) {
      throw new FinopsException(access.code, access.reason);
    }

    const effectiveSubmitBranchId = resolveBranchScopeStrict({
      role: ctx.role,
      actorBranchId: ctx.branchId,
      requestedBranchId: body.branchId ?? body.branch_id
    });

    const { replayed, result } = await FinancialTransactionContext.execute<
      { existing: ExpenseClaim },
      { claim: ExpenseClaim }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: { ...params.actor!, role: ctx.role },
        operation: "WORKSPACE_EXPENSE_CLAIM",
        targetBusinessId,
        targetBranchId: effectiveSubmitBranchId,
        claimedBusinessId: body.businessId ?? body.business_id
      },
      operationName: "WORKSPACE_EXPENSE_CLAIM_SUBMIT",
      idempotencyKey: effectiveIdemKey,
      requestPayload: { claimId, businessId: targetBusinessId },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const ref = params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claimId);
        const snap = await transaction.get(ref);
        if (!snap?.exists) {
          throw new FinopsException("EXPENSE_CLAIM_NOT_FOUND", "Note de frais introuvable.");
        }
        const existing = { id: snap.id, ...(snap.data() || {}) } as ExpenseClaim;
        if (existing.business_id !== auth.businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Accès inter-tenant interdit.");
        }
        if (existing.createdByUid !== auth.uid && existing.employeeUid !== auth.uid) {
          throw new FinopsException(
            "FORBIDDEN_CLAIM_OWNER",
            "Seul l'auteur de la note de frais peut la soumettre."
          );
        }
        return { existing };
      },
      validateAndWrite: ({ transaction, reads, serverIsoDate }) => {
        if (reads.existing.status !== "DRAFT") {
          throw new FinopsException(
            "INVALID_EXPENSE_CLAIM_TRANSITION",
            `Impossible de soumettre une note de frais au statut [${reads.existing.status}].`
          );
        }
        const updated: ExpenseClaim = {
          ...reads.existing,
          status: "PENDING",
          submittedAt: serverIsoDate,
          updatedAt: serverIsoDate
        };
        const ref = params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claimId);
        transaction.set(ref, updated, { merge: true });
        return {
          result: { claim: updated },
          audit: {
            action: "EXPENSE_CLAIM_SUBMITTED",
            referenceId: claimId,
            status: "SUCCESS",
            details: `Expense claim ${claimId} submitted`,
            beforeState: { status: "DRAFT" },
            afterState: { status: "PENDING" }
          }
        };
      }
    });

    return { claim: result.claim, replayed };
  }

  /**
   * Phase 3: Approve or reject a PENDING expense claim (Maker-Checker enforced!).
   */
  public static async decideExpenseClaim(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    claimId: string;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ claim: ExpenseClaim; replayed: boolean }> {
    const body = params.body || {};
    const effectiveIdemKey = requireExplicitIdempotencyKey(params.idempotencyKey);
    const claimId = String(params.claimId || "").trim();
    if (!claimId) {
      throw new FinopsException("MISSING_CLAIM_ID", "Identifiant de note de frais requis.");
    }
    const decision = String(body.decision || "").trim().toUpperCase();
    if (decision !== "APPROVED" && decision !== "REJECTED") {
      throw new FinopsException(
        "INVALID_DECISION",
        "La décision doit être APPROVED ou REJECTED."
      );
    }
    const rejectionReason =
      typeof body.rejectionReason === "string"
        ? body.rejectionReason.trim()
        : typeof body.reason === "string"
          ? body.reason.trim()
          : "";
    if (decision === "REJECTED" && !rejectionReason) {
      throw new FinopsException(
        "MISSING_REJECTION_REASON",
        "Un motif explicite est obligatoire pour rejeter une note de frais."
      );
    }

    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const ctx = await this.resolveActorContext(params.adminDb, params.actor, targetBusinessId);

    const claimPreSnap = await params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claimId).get();
    if (!claimPreSnap?.exists) {
      throw new FinopsException("EXPENSE_CLAIM_NOT_FOUND", "Note de frais introuvable.");
    }
    const preClaim = { id: claimPreSnap.id, ...(claimPreSnap.data() || {}) } as ExpenseClaim;
    if (preClaim.business_id !== targetBusinessId) {
      throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Accès inter-tenant interdit.");
    }

    const initiatorUid = preClaim.createdByUid || preClaim.employeeUid || "";
    const decisionBranchId = String(preClaim.branchId || ctx.branchId || "").trim();
    if (!decisionBranchId) {
      throw new FinopsException(
        "MISSING_BRANCH_SCOPE",
        "La note de frais ne contient pas d'identifiant de succursale valide."
      );
    }

    const { replayed, result } = await FinancialTransactionContext.execute<
      { existing: ExpenseClaim },
      { claim: ExpenseClaim }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: { ...params.actor!, role: ctx.role },
        operation: "WORKSPACE_EXPENSE_DECISION",
        targetBusinessId,
        targetBranchId: decisionBranchId,
        initiatorUid,
        requireMakerChecker: true,
        claimedBusinessId: body.businessId ?? body.business_id
      },
      operationName: "WORKSPACE_EXPENSE_CLAIM_DECIDE",
      idempotencyKey: effectiveIdemKey,
      requestPayload: { claimId, decision, rejectionReason },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const ref = params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claimId);
        const snap = await transaction.get(ref);
        if (!snap?.exists) {
          throw new FinopsException("EXPENSE_CLAIM_NOT_FOUND", "Note de frais introuvable.");
        }
        const existing = { id: snap.id, ...(snap.data() || {}) } as ExpenseClaim;
        if (existing.business_id !== auth.businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Accès inter-tenant interdit.");
        }
        return { existing };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        if (reads.existing.status !== "PENDING") {
          throw new FinopsException(
            "INVALID_EXPENSE_CLAIM_TRANSITION",
            `La note de frais doit être en attente (statut actuel: ${reads.existing.status}).`
          );
        }

        const updated: ExpenseClaim = {
          ...reads.existing,
          status: decision as ExpenseClaimStatus,
          reviewedAt: serverIsoDate,
          reviewedByUid: auth.uid,
          reviewedByName: ctx.displayName,
          reviewedByRole: auth.role,
          ...(decision === "REJECTED" ? { rejectionReason } : {}),
          updatedAt: serverIsoDate
        };

        const ref = params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claimId);
        transaction.set(ref, updated, { merge: true });

        return {
          result: { claim: updated },
          audit: {
            action: `EXPENSE_CLAIM_${decision}`,
            referenceId: claimId,
            status: "SUCCESS",
            details: `Expense claim ${claimId} ${decision} by ${auth.uid}`,
            beforeState: { status: reads.existing.status },
            afterState: { status: decision, ...(rejectionReason ? { rejectionReason } : {}) }
          }
        };
      }
    });

    return { claim: result.claim, replayed };
  }

  /**
   * Phase 3: Final accounting posting of an APPROVED expense claim into ledger_transactions.
   * Maker-Checker enforced + idempotent + atomic.
   */
  public static async postExpenseClaimToLedger(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    claimId: string;
    idempotencyKey: string;
    body?: Record<string, any>;
    nowMs?: number;
  }): Promise<{
    claim: ExpenseClaim;
    ledgerEntry: LedgerTransaction;
    replayed: boolean;
  }> {
    const body = params.body || {};
    const effectiveIdemKey = requireExplicitIdempotencyKey(params.idempotencyKey);
    const claimId = String(params.claimId || "").trim();
    if (!claimId) {
      throw new FinopsException("MISSING_CLAIM_ID", "Identifiant de note de frais requis.");
    }
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const ctx = await this.resolveActorContext(params.adminDb, params.actor, targetBusinessId);

    const claimPreSnap = await params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claimId).get();
    if (!claimPreSnap?.exists) {
      throw new FinopsException("EXPENSE_CLAIM_NOT_FOUND", "Note de frais introuvable.");
    }
    const preClaim = { id: claimPreSnap.id, ...(claimPreSnap.data() || {}) } as ExpenseClaim;
    if (preClaim.business_id !== targetBusinessId) {
      throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Accès inter-tenant interdit.");
    }

    const initiatorUid = preClaim.createdByUid || preClaim.employeeUid || "";
    if (preClaim.reviewedByUid && preClaim.reviewedByUid === ctx.uid) {
      throw new FinopsException(
        "MAKER_CHECKER_VIOLATION",
        "Séparation des pouvoirs : l'approbateur d'une note de frais ne peut pas la comptabiliser lui-même au Grand Livre."
      );
    }

    const ledgerTxId = generateId("tx_exp_claim");
    const businessReference = `EXP_CLAIM:${claimId}`;
    const refLockId = buildReferenceLockDocId(targetBusinessId, "EXPENSE_CLAIM_POST", businessReference);
    const postBranchId = String(preClaim.branchId || ctx.branchId || "").trim();
    if (!postBranchId) {
      throw new FinopsException(
        "MISSING_BRANCH_SCOPE",
        "La note de frais ne contient pas d'identifiant de succursale valide pour la comptabilisation."
      );
    }

    const { replayed, result } = await FinancialTransactionContext.execute<
      { existing: ExpenseClaim; refLockSnap: any; periodSnap: any },
      { claim: ExpenseClaim; ledgerEntry: LedgerTransaction }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: { ...params.actor!, role: ctx.role },
        operation: "WORKSPACE_EXPENSE_DECISION",
        targetBusinessId,
        targetBranchId: postBranchId,
        initiatorUid,
        requireMakerChecker: true,
        claimedBusinessId: body.businessId ?? body.business_id
      },
      operationName: "WORKSPACE_EXPENSE_CLAIM_POST",
      idempotencyKey: effectiveIdemKey,
      requestPayload: { claimId, businessId: targetBusinessId },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const claimRef = params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claimId);
        const refLockRef = params.adminDb
          .collection(LEDGER_REFERENCE_LOCKS_COLLECTION)
          .doc(refLockId);
        const accountingDate = assertValidIsoDateOrHaitiToday(preClaim.expenseDate);
        const periodKey = resolvePeriodKeyFromIsoDate(accountingDate);
        const periodRef = params.adminDb
          .collection(ACCOUNTING_PERIODS_COLLECTION)
          .doc(buildAccountingPeriodDocId(auth.businessId, periodKey));

        const [claimSnap, refLockSnap, periodSnap] = await Promise.all([
          transaction.get(claimRef),
          transaction.get(refLockRef),
          transaction.get(periodRef)
        ]);
        if (!claimSnap?.exists) {
          throw new FinopsException("EXPENSE_CLAIM_NOT_FOUND", "Note de frais introuvable.");
        }
        const existing = { id: claimSnap.id, ...(claimSnap.data() || {}) } as ExpenseClaim;
        return { existing, refLockSnap, periodSnap };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const claim = reads.existing;
        if (claim.reviewedByUid && claim.reviewedByUid === auth.uid) {
          throw new FinopsException(
            "MAKER_CHECKER_VIOLATION",
            "Séparation des pouvoirs : l'approbateur d'une note de frais ne peut pas la comptabiliser lui-même au Grand Livre."
          );
        }
        if (claim.status === "POSTED" || claim.ledgerTransactionId || reads.refLockSnap?.exists) {
          throw new FinopsException(
            "EXPENSE_CLAIM_ALREADY_POSTED",
            "Cette note de frais a déjà été comptabilisée au Grand Livre."
          );
        }
        if (claim.status !== "APPROVED") {
          throw new FinopsException(
            "INVALID_EXPENSE_CLAIM_TRANSITION",
            `Seule une note de frais APPROVED peut être comptabilisée (statut actuel: ${claim.status}).`
          );
        }
        if (reads.periodSnap?.exists) {
          const periodData = reads.periodSnap.data() || {};
          if (String(periodData.status || "").toUpperCase() === "CLOSED") {
            throw new FinopsException(
              "ACCOUNTING_PERIOD_CLOSED",
              "La période comptable correspondant à cette note de frais est clôturée."
            );
          }
        }

        const settlementMode = String(body.settlementMode || "PAYABLE").trim().toUpperCase();
        const creditAccountCode =
          settlementMode === "CASH" ? "1000" : settlementMode === "BANK" ? "1010" : "2100";

        const claimEffectiveBranchId = String(claim.branchId || postBranchId).trim();
        const blueprint = AccountingValidator.validateLedgerIntent({
          businessId: auth.businessId,
          branchId: claimEffectiveBranchId,
          currency: claim.currency,
          amountCents: claim.amount_cents || Math.round(claim.amount * 100),
          debitAccountCode: "6000",
          creditAccountCode,
          businessReference,
          type: "EXPENSE",
          description: `[NOTE DE FRAIS] ${claim.description}`,
          category: claim.category || "EXPENSE_REIMBURSEMENT",
          source: "EXPENSE_CLAIM",
          accountingDate: assertValidIsoDateOrHaitiToday(claim.expenseDate),
          allowClientAccountingDate: true
        });

        const baseEntry = AccountingValidator.buildOfficialLedgerEntry({
          id: ledgerTxId,
          blueprint,
          signerId: auth.uid,
          serverIsoDate
        });

        const ledgerEntry: LedgerTransaction = {
          ...baseEntry,
          employeeId: claim.employeeId,
          employee_id: claim.employeeId,
          employeeUid: claim.employeeUid,
          employeeEmail: claim.employeeEmail,
          employee_email: claim.employeeEmail,
          employeeName: claim.employeeName,
          ...(claim.departmentId ? { departmentId: claim.departmentId } : {}),
          payment_method: (settlementMode === "CASH" ? "CASH" : "BANK") as any,
          paymentMethod: (settlementMode === "CASH" ? "CASH" : "BANK") as any,
          metadata: {
            ...(baseEntry.metadata || {}),
            expenseClaimId: claim.id,
            approvedByUid: claim.reviewedByUid,
            settlementMode
          }
        } as LedgerTransaction;

        const postedClaim: ExpenseClaim = {
          ...claim,
          status: "POSTED",
          postedAt: serverIsoDate,
          postedByUid: auth.uid,
          postedByName: ctx.displayName,
          ledgerTransactionId: ledgerTxId,
          updatedAt: serverIsoDate
        };

        const claimRef = params.adminDb.collection(EXPENSE_CLAIMS_COLLECTION).doc(claim.id);
        const txRef = params.adminDb.collection("ledger_transactions").doc(ledgerTxId);
        const refLockRef = params.adminDb
          .collection(LEDGER_REFERENCE_LOCKS_COLLECTION)
          .doc(refLockId);

        transaction.set(txRef, ledgerEntry);
        transaction.set(claimRef, postedClaim, { merge: true });
        transaction.set(refLockRef, {
          id: refLockId,
          business_id: auth.businessId,
          operationType: "EXPENSE_CLAIM_POST",
          businessReference,
          transactionId: ledgerTxId,
          createdAt: serverIsoDate,
          createdBy: auth.uid
        });

        return {
          result: { claim: postedClaim, ledgerEntry },
          audit: {
            action: "EXPENSE_CLAIM_POSTED_TO_LEDGER",
            referenceId: claim.id,
            status: "SUCCESS",
            details: `Expense claim ${claim.id} posted to ledger ${ledgerTxId}`,
            beforeState: { status: "APPROVED" },
            afterState: { status: "POSTED", ledgerTransactionId: ledgerTxId }
          }
        };
      }
    });

    return {
      claim: result.claim,
      ledgerEntry: result.ledgerEntry,
      replayed
    };
  }

  /**
   * Phase 6: Read active statutory payroll tax policy and immutable historical versions.
   */
  public static async getPayrollTaxGovernance(
    adminDb: any,
    businessId: string,
    actor: AuthenticatedUser | null | undefined
  ): Promise<{
    currentPolicy: Record<string, any>;
    history: Record<string, any>[];
  }> {
    BackendAuthorizationService.authorize({
      actor,
      operation: "LEDGER_READ",
      targetBusinessId: businessId
    });

    const [settingsDoc, policiesSnap] = await Promise.all([
      this.readBusinessSettingsDoc(adminDb, businessId),
      adminDb
        .collection("businesses")
        .doc(businessId)
        .collection("payrollPolicies")
        .get()
    ]);

    const rates = TaxPolicyEngine.getTaxRates(settingsDoc);
    const masterEnabled = TaxPolicyEngine.isSocialTaxEnabled(settingsDoc);
    const fallbackFloor = TaxPolicyEngine.getSurvivalFloorAmount(settingsDoc);

    const normalizePolicyHistoryEntry = (raw: Record<string, any>): Record<string, any> => {
      const onaEmp = Number(raw.cnssRateEmployee ?? raw.onaEmployeeRate ?? raw.socialContributions?.cnssOna?.employeeRate ?? rates.onaEmployee);
      const onaEmpr = Number(raw.cnssRateEmployer ?? raw.onaEmployerRate ?? raw.socialContributions?.cnssOna?.employerRate ?? rates.onaEmployer);
      const ofatmaEmp = Number(raw.cnsRateEmployee ?? raw.ofatmaEmployeeRate ?? raw.socialContributions?.ofatmaCns?.employeeRate ?? rates.ofatmaEmployee);
      const ofatmaEmpr = Number(raw.cnsRateEmployer ?? raw.ofatmaEmployerRate ?? raw.socialContributions?.ofatmaCns?.employerRate ?? rates.ofatmaEmployer);
      const floor = Number(raw.survivalFloorHTG ?? fallbackFloor);
      const mEnabled =
        raw.masterEnabled !== undefined
          ? Boolean(raw.masterEnabled)
          : raw.enableTaxes !== undefined
            ? Boolean(raw.enableTaxes)
            : raw.socialContributions?.enabled !== undefined
              ? Boolean(raw.socialContributions.enabled)
              : masterEnabled;
      const oEnabled =
        raw.onaEnabled !== undefined
          ? Boolean(raw.onaEnabled)
          : raw.socialContributions?.cnssOna?.enabled !== undefined
            ? Boolean(raw.socialContributions.cnssOna.enabled)
            : true;
      const fEnabled =
        raw.ofatmaEnabled !== undefined
          ? Boolean(raw.ofatmaEnabled)
          : raw.socialContributions?.ofatmaCns?.enabled !== undefined
            ? Boolean(raw.socialContributions.ofatmaCns.enabled)
            : true;

      return {
        ...raw,
        masterEnabled: mEnabled,
        enableTaxes: mEnabled,
        enable_social_taxes: mEnabled,
        onaEnabled: oEnabled,
        ofatmaEnabled: fEnabled,
        onaEmployeeRate: Number.isFinite(onaEmp) ? onaEmp : 0.06,
        onaEmployerRate: Number.isFinite(onaEmpr) ? onaEmpr : 0.06,
        ofatmaEmployeeRate: Number.isFinite(ofatmaEmp) ? ofatmaEmp : 0.02,
        ofatmaEmployerRate: Number.isFinite(ofatmaEmpr) ? ofatmaEmpr : 0.03,
        cnssRateEmployee: Number.isFinite(onaEmp) ? onaEmp : 0.06,
        cnssRateEmployer: Number.isFinite(onaEmpr) ? onaEmpr : 0.06,
        cnsRateEmployee: Number.isFinite(ofatmaEmp) ? ofatmaEmp : 0.02,
        cnsRateEmployer: Number.isFinite(ofatmaEmpr) ? ofatmaEmpr : 0.03,
        survivalFloorHTG: Number.isFinite(floor) ? floor : 15000,
        policyVersion: Number(raw.policyVersion ?? raw.version ?? 1)
      };
    };

    const subHistory: Record<string, any>[] = (policiesSnap?.docs || []).map((d: any) =>
      normalizePolicyHistoryEntry({ id: d.id, ...(d.data() || {}) })
    );
    const legacyHistory: Record<string, any>[] = Array.isArray(settingsDoc?.tax_config?.history)
      ? settingsDoc.tax_config.history.map((h: any) => normalizePolicyHistoryEntry(h || {}))
      : [];

    const history = (subHistory.length > 0 ? subHistory : legacyHistory).sort(
      (a: any, b: any) =>
        String(b.effectiveFrom || "").localeCompare(String(a.effectiveFrom || "")) ||
        Number(b.version || b.policyVersion || 0) - Number(a.version || a.policyVersion || 0)
    );

    const activeDoc = history.find((h) => h.status === "ACTIVE") || history[0] || null;
    const rawPolicies = settingsDoc?.payroll_policies || settingsDoc?.payrollPolicies || {};

    const currentPolicy = {
      masterEnabled: activeDoc?.masterEnabled ?? masterEnabled,
      onaEnabled: activeDoc?.onaEnabled ?? rates.onaEnabled ?? true,
      ofatmaEnabled: activeDoc?.ofatmaEnabled ?? rates.ofatmaEnabled ?? true,
      onaEmployeeRate: activeDoc?.onaEmployeeRate ?? rates.onaEmployee,
      onaEmployerRate: activeDoc?.onaEmployerRate ?? rates.onaEmployer,
      ofatmaEmployeeRate: activeDoc?.ofatmaEmployeeRate ?? rates.ofatmaEmployee,
      ofatmaEmployerRate: activeDoc?.ofatmaEmployerRate ?? rates.ofatmaEmployer,
      cnssRateEmployee: activeDoc?.cnssRateEmployee ?? rates.onaEmployee,
      cnssRateEmployer: activeDoc?.cnssRateEmployer ?? rates.onaEmployer,
      cnsRateEmployee: activeDoc?.cnsRateEmployee ?? rates.ofatmaEmployee,
      cnsRateEmployer: activeDoc?.cnsRateEmployer ?? rates.ofatmaEmployer,
      survivalFloorHTG: activeDoc?.survivalFloorHTG ?? fallbackFloor,
      effectiveFrom:
        activeDoc?.effectiveFrom ||
        settingsDoc?.tax_config?.effectiveFrom ||
        rawPolicies?.effectiveFrom ||
        getHaitiLocalDate(),
      version: activeDoc?.version || 1,
      updatedAt: activeDoc?.updatedAt || settingsDoc?.tax_config?.updatedAt || null,
      updatedByName: activeDoc?.updatedByName || settingsDoc?.tax_config?.updatedByName || null,
      reason: activeDoc?.reason || settingsDoc?.tax_config?.reason || ""
    };

    return { currentPolicy, history };
  }

  /**
   * Phase 6: Update ONA / OFATMA independent enablement and rates with versioned history.
   * Rejects retroactive alterations touching already closed/sealed/paid payroll cycles or records.
   */
  public static async updatePayrollTaxGovernance(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{
    currentPolicy: Record<string, any>;
    history: Record<string, any>[];
  }> {
    const body = params.body || {};
    const effectiveIdemKey = requireExplicitIdempotencyKey(params.idempotencyKey);
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const effectiveFrom = assertValidIsoDateOrHaitiToday(body.effectiveFrom);
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    const masterEnabled =
      body.masterEnabled !== undefined ? Boolean(body.masterEnabled) : true;
    const onaEnabled = body.onaEnabled !== undefined ? Boolean(body.onaEnabled) : true;
    const ofatmaEnabled = body.ofatmaEnabled !== undefined ? Boolean(body.ofatmaEnabled) : true;

    const onaEmployeeRate = normalizeRateDecimal(body.onaEmployeeRate, 0.06);
    const onaEmployerRate = normalizeRateDecimal(body.onaEmployerRate, 0.06);
    const ofatmaEmployeeRate = normalizeRateDecimal(body.ofatmaEmployeeRate, 0.02);
    const ofatmaEmployerRate = normalizeRateDecimal(body.ofatmaEmployerRate, 0.03);

    const { result } = await FinancialTransactionContext.execute<
      {
        bsData: any;
        existingPolicies: Record<string, any>[];
        cycles: Record<string, any>[];
        closedRecords: Record<string, any>[];
        actorName: string;
      },
      { policyDoc: Record<string, any> }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        operation: "PAYROLL_TAX_POLICY_WRITE",
        targetBusinessId,
        claimedRole: body.role,
        claimedBusinessId: body.businessId ?? body.business_id
      },
      operationName: "PAYROLL_TAX_POLICY_WRITE",
      idempotencyKey: effectiveIdemKey,
      requestPayload: {
        businessId: targetBusinessId,
        masterEnabled,
        onaEnabled,
        ofatmaEnabled,
        onaEmployeeRate,
        onaEmployerRate,
        ofatmaEmployeeRate,
        ofatmaEmployerRate,
        effectiveFrom,
        reason
      },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const bsRef = params.adminDb.collection("business_settings").doc(auth.businessId);
        const userRef = params.adminDb.collection("users").doc(auth.uid);
        const policiesQuery = params.adminDb
          .collection("businesses")
          .doc(auth.businessId)
          .collection("payrollPolicies");
        const cyclesQuery = params.adminDb
          .collection("payroll_cycles")
          .where("business_id", "==", auth.businessId);
        const recordsQuery = params.adminDb
          .collection("payroll_records")
          .where("business_id", "==", auth.businessId);

        const [bsSnap, userSnap, policiesSnap, cyclesSnap, recordsSnap] = await Promise.all([
          transaction.get(bsRef),
          transaction.get(userRef),
          transaction.get(policiesQuery),
          transaction.get(cyclesQuery),
          transaction.get(recordsQuery)
        ]);
        const userData = userSnap?.exists ? userSnap.data() || {} : {};
        return {
          bsData: bsSnap?.exists ? bsSnap.data() || {} : {},
          existingPolicies: (policiesSnap?.docs || []).map((d: any) => ({
            id: d.id,
            ...(d.data() || {})
          })),
          cycles: (cyclesSnap?.docs || []).map((d: any) => ({
            id: d.id,
            ...(d.data() || {})
          })),
          closedRecords: (recordsSnap?.docs || []).map((d: any) => ({
            id: d.id,
            ...(d.data() || {})
          })),
          actorName: String(userData.fullName || userData.name || params.actor?.email || auth.uid).trim()
        };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const overlappingClosedCycle = reads.cycles.find((c) => cycleEndsOnOrAfter(c, effectiveFrom));
        if (overlappingClosedCycle) {
          throw new FinopsException(
            "CLOSED_PAYROLL_HISTORY_IMMUTABLE",
            `La date d'entrée en vigueur [${effectiveFrom}] recoupe un cycle de paie déjà clôturé (${overlappingClosedCycle.periodKey || overlappingClosedCycle.id}). Choisissez une date postérieure.`
          );
        }
        const overlappingClosedRecord = reads.closedRecords.find((r) => cycleEndsOnOrAfter(r, effectiveFrom));
        if (overlappingClosedRecord) {
          throw new FinopsException(
            "CLOSED_PAYROLL_HISTORY_IMMUTABLE",
            `La date d'entrée en vigueur [${effectiveFrom}] recoupe une fiche de paie déjà clôturée (${overlappingClosedRecord.periodKey || overlappingClosedRecord.cycleId || overlappingClosedRecord.id}).`
          );
        }

        const maxVersion = reads.existingPolicies.reduce(
          (max, p) => Math.max(max, Number(p.version || 0)),
          0
        );
        const nextVersion = maxVersion + 1;
        const newPolicyId = `pol_${nextVersion}_${Date.now()}`;
        const survivalFloorHTG = TaxPolicyEngine.getSurvivalFloorAmount(reads.bsData);

        const additionalTaxes: any[] = [
          {
            id: "tax_cnss",
            name: "ONA (Retraite & Pension)",
            category: "STATUTORY_TAX",
            employeeRate: Math.round(onaEmployeeRate * 10000) / 100,
            employerRate: Math.round(onaEmployerRate * 10000) / 100,
            calculationBase: "GROSS_PAY",
            enabled: masterEnabled && onaEnabled,
            status: masterEnabled && onaEnabled ? "ACTIVE" : "INACTIVE"
          },
          {
            id: "tax_ofatma",
            name: "OFATMA (Assurance Travail / Maladie)",
            category: "INSURANCE",
            employeeRate: Math.round(ofatmaEmployeeRate * 10000) / 100,
            employerRate: Math.round(ofatmaEmployerRate * 10000) / 100,
            calculationBase: "GROSS_PAY",
            enabled: masterEnabled && ofatmaEnabled,
            status: masterEnabled && ofatmaEnabled ? "ACTIVE" : "INACTIVE"
          }
        ];

        const existingAdditional =
          reads.bsData?.payroll?.taxes?.additionalTaxes ||
          reads.bsData?.tax_config?.additionalTaxes ||
          [];
        if (Array.isArray(existingAdditional)) {
          for (const item of existingAdditional) {
            if (item && item.id !== "tax_cnss" && item.id !== "tax_ofatma" && item.id !== "tax_cns") {
              additionalTaxes.push(item);
            }
          }
        }

        const existingPoliciesObj = reads.bsData?.payroll_policies || {};
        const newPolicyDoc = {
          id: newPolicyId,
          business_id: auth.businessId,
          scopeType: "GLOBAL",
          version: nextVersion,
          policyVersion: nextVersion,
          status: "ACTIVE",
          effectiveFrom,
          effectiveTo: null,
          masterEnabled,
          enableTaxes: masterEnabled,
          enable_social_taxes: masterEnabled,
          socialContributions: {
            enabled: masterEnabled,
            cnssOna: {
              enabled: onaEnabled,
              employeeRate: onaEmployeeRate,
              employerRate: onaEmployerRate
            },
            ofatmaCns: {
              enabled: ofatmaEnabled,
              employeeRate: ofatmaEmployeeRate,
              employerRate: ofatmaEmployerRate
            },
            applyStatutoryTaxes: masterEnabled && (onaEnabled || ofatmaEnabled)
          },
          onaEnabled,
          ofatmaEnabled,
          onaEmployeeRate,
          onaEmployerRate,
          ofatmaEmployeeRate,
          ofatmaEmployerRate,
          cnssRateEmployee: onaEmployeeRate,
          cnssRateEmployer: onaEmployerRate,
          cnsRateEmployee: ofatmaEmployeeRate,
          cnsRateEmployer: ofatmaEmployerRate,
          survivalFloorHTG,
          reason,
          updatedAt: serverIsoDate,
          updatedBy: auth.uid,
          updatedByName: reads.actorName,
          updatedByRole: auth.role
        };

        // Mark previously ACTIVE policy docs as SUPERSEDED without deleting history
        for (const oldPol of reads.existingPolicies) {
          if (oldPol.status === "ACTIVE" || !oldPol.status) {
            const oldRef = params.adminDb
              .collection("businesses")
              .doc(auth.businessId)
              .collection("payrollPolicies")
              .doc(oldPol.id);
            transaction.set(
              oldRef,
              {
                status: "SUPERSEDED",
                effectiveTo: effectiveFrom,
                supersededAt: serverIsoDate,
                supersededBy: auth.uid
              },
              { merge: true }
            );
          }
        }

        const newPolRef = params.adminDb
          .collection("businesses")
          .doc(auth.businessId)
          .collection("payrollPolicies")
          .doc(newPolicyId);
        transaction.set(newPolRef, newPolicyDoc);

        const prevTaxHistory = (Array.isArray(reads.bsData?.tax_config?.history)
          ? reads.bsData.tax_config.history
          : []
        ).map((entry: any, idx: number) =>
          idx === 0 && entry && !entry.effectiveTo
            ? { ...entry, status: "SUPERSEDED", effectiveTo: effectiveFrom }
            : entry
        );

        const canonicalHistoryEntry = {
          id: newPolicyId,
          version: nextVersion,
          policyVersion: nextVersion,
          status: "ACTIVE",
          effectiveFrom,
          effectiveTo: null,
          masterEnabled,
          enableTaxes: masterEnabled,
          enable_social_taxes: masterEnabled,
          onaEnabled,
          ofatmaEnabled,
          onaEmployeeRate,
          onaEmployerRate,
          ofatmaEmployeeRate,
          ofatmaEmployerRate,
          cnssRateEmployee: onaEmployeeRate,
          cnssRateEmployer: onaEmployerRate,
          cnsRateEmployee: ofatmaEmployeeRate,
          cnsRateEmployer: ofatmaEmployerRate,
          survivalFloorHTG,
          updatedAt: serverIsoDate,
          updatedBy: auth.uid,
          updatedByName: reads.actorName,
          reason
        };

        const taxConfigObj = {
          effectiveFrom,
          masterEnabled,
          enableTaxes: masterEnabled,
          onaEnabled,
          ofatmaEnabled,
          onaEmployeeRate,
          onaEmployerRate,
          ofatmaEmployeeRate,
          ofatmaEmployerRate,
          cnssRateEmployee: onaEmployeeRate,
          cnssRateEmployer: onaEmployerRate,
          cnsRateEmployee: ofatmaEmployeeRate,
          cnsRateEmployer: ofatmaEmployerRate,
          survivalFloorHTG,
          additionalTaxes,
          updatedAt: serverIsoDate,
          updatedBy: auth.uid,
          updatedByName: reads.actorName,
          reason,
          history: [canonicalHistoryEntry, ...prevTaxHistory.slice(0, 49)]
        };

        const updatedPayrollPolicies = {
          ...existingPoliciesObj,
          effectiveFrom,
          masterEnabled,
          enableTaxes: masterEnabled,
          enable_social_taxes: masterEnabled,
          onaEnabled,
          ofatmaEnabled,
          socialContributions: newPolicyDoc.socialContributions,
          tax_cnss_employee: onaEmployeeRate,
          tax_cnss_employer: onaEmployerRate,
          tax_cns_employee: ofatmaEmployeeRate,
          tax_cns_employer: ofatmaEmployerRate,
          survivalFloorHTG,
          updatedAt: serverIsoDate
        };

        const bsRef = params.adminDb.collection("business_settings").doc(auth.businessId);
        transaction.set(
          bsRef,
          {
            business_id: auth.businessId,
            businessId: auth.businessId,
            payroll: {
              ...(reads.bsData?.payroll || {}),
              enable_social_taxes: masterEnabled,
              taxes: {
                ...(reads.bsData?.payroll?.taxes || {}),
                additionalTaxes
              }
            },
            payroll_policies: updatedPayrollPolicies,
            tax_config: taxConfigObj,
            updatedAt: serverIsoDate
          },
          { merge: true }
        );

        const legacyPolicyRef = params.adminDb
          .collection("businesses")
          .doc(auth.businessId)
          .collection("settings")
          .doc("payroll_policies");
        transaction.set(legacyPolicyRef, updatedPayrollPolicies, { merge: true });

        const legacyTaxRef = params.adminDb
          .collection("businesses")
          .doc(auth.businessId)
          .collection("settings")
          .doc("tax_config");
        transaction.set(legacyTaxRef, taxConfigObj, { merge: true });

        return {
          result: { policyDoc: newPolicyDoc },
          audit: {
            action: "PAYROLL_TAX_POLICY_UPDATED",
            referenceId: newPolicyId,
            status: "SUCCESS",
            details: `Payroll tax policy v${nextVersion} effective ${effectiveFrom} (master=${masterEnabled}, ONA=${onaEnabled}, OFATMA=${ofatmaEnabled})`,
            afterState: {
              version: nextVersion,
              effectiveFrom,
              masterEnabled,
              onaEnabled,
              ofatmaEnabled,
              onaEmployeeRate,
              onaEmployerRate,
              ofatmaEmployeeRate,
              ofatmaEmployerRate
            }
          }
        };
      }
    });

    const refreshed = await this.getPayrollTaxGovernance(
      params.adminDb,
      targetBusinessId,
      params.actor
    );
    return {
      currentPolicy: { ...refreshed.currentPolicy, latestPolicyDocId: result.policyDoc.id },
      history: refreshed.history
    };
  }
}
