import { FinopsException } from "../../../modules/runtime/FinopsException";
import { IRI_IMPLEMENTATION_BLOCKED_BY_POLICY_DATA } from "../../../constants/finance";
import { isValidDateOnly, addDaysToDateOnly } from "../../attendance/manualOverrideCalculator";
import { normalizeRole } from "../../rbac/operationalProfilePolicy";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { PayrollCycle } from "../../../types";

export const CANONICAL_PAYROLL_TIMEZONE = "America/Port-au-Prince";

// ============================================================================
// LOT 02B2-A — CANONICAL DATE-ONLY NORMALIZATION (YYYY-MM-DD, America/Port-au-Prince)
// ============================================================================

/**
 * Strictly validates a YYYY-MM-DD calendar date (including leap year validation:
 * 2028-02-29 is valid, 2026-02-29 is rejected). Zero local timezone conversion.
 */
export function validateCanonicalDateOnly(dateStr: unknown, fieldName: string = "date"): string {
  if (typeof dateStr !== "string") {
    throw new FinopsException(
      "INVALID_DATE_FORMAT",
      `Le champ ${fieldName} doit être une chaîne au format canonique YYYY-MM-DD.`
    );
  }
  const trimmed = dateStr.trim();
  if (!isValidDateOnly(trimmed)) {
    throw new FinopsException(
      "INVALID_DATE_FORMAT",
      `Date invalide pour ${fieldName} ("${trimmed}"). Format YYYY-MM-DD et date calendaire réelle requis.`
    );
  }
  const [y, m, d] = trimmed.split("-").map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw new FinopsException(
      "INVALID_CALENDAR_DATE",
      `Date calendaire inexistante pour ${fieldName} ("${trimmed}").`
    );
  }
  return trimmed;
}

/**
 * Arithmetic year extraction from YYYY-MM-DD (immune to UTC-5 day-shift on Jan 1).
 */
export function extractCanonicalYear(dateStr: unknown): number | null {
  if (typeof dateStr !== "string") return null;
  const trimmed = dateStr.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const year = Number(trimmed.slice(0, 4));
  return Number.isInteger(year) ? year : null;
}

/**
 * Validates inclusive payroll period [startDate, endDate] where startDate <= endDate.
 */
export function validatePayrollPeriodRange(
  startDate: unknown,
  endDate: unknown
): { startDate: string; endDate: string } {
  const s = validateCanonicalDateOnly(startDate, "startDate");
  const e = validateCanonicalDateOnly(endDate, "endDate");
  if (s > e) {
    throw new FinopsException(
      "INVALID_PAYROLL_PERIOD",
      `La date de début (${s}) ne peut pas être postérieure à la date de fin (${e}).`
    );
  }
  return { startDate: s, endDate: e };
}

/**
 * Inclusive interval overlap check: A.startDate <= B.endDate && B.startDate <= A.endDate
 */
export function periodsOverlapInclusive(
  aStart: string,
  aEnd: string,
  bStart: string,
  bEnd: string
): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

/**
 * Unified effective date range check: effectiveFrom INCLUSIVE, effectiveTo EXCLUSIVE.
 */
export function isDateInEffectiveRange(
  targetDate: string,
  effectiveFrom: string,
  effectiveTo?: string | null
): boolean {
  const t = targetDate.trim().slice(0, 10);
  const f = effectiveFrom.trim().slice(0, 10);
  if (t < f) return false;
  if (effectiveTo && effectiveTo.trim()) {
    const to = effectiveTo.trim().slice(0, 10);
    if (t >= to) return false; // Strictly exclusive!
  }
  return true;
}

// ============================================================================
// LOT 02B2-B — TRANSACTIONAL PERIOD OVERLAP & CONCURRENCY LOCKS (Firestore)
// ============================================================================

/**
 * Reuses existing `ledger_reference_locks` collection (no new collection introduced).
 * Deterministic per-day key scoped by business_id + currency + YYYY-MM-DD.
 */
export function buildPayrollPeriodDayLockId(
  businessId: string,
  currency: string,
  dateStr: string
): string {
  const safeBiz = businessId.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeCur = currency.trim().toUpperCase();
  const safeDate = validateCanonicalDateOnly(dateStr, "lockDate");
  return `payroll_period_${safeBiz}_${safeCur}_${safeDate}`;
}

export function enumeratePeriodDays(startDate: string, endDate: string): string[] {
  const { startDate: s, endDate: e } = validatePayrollPeriodRange(startDate, endDate);
  const days: string[] = [];
  let cursor = s;
  let guard = 0;
  while (cursor <= e && guard < 95) {
    days.push(cursor);
    cursor = addDaysToDateOnly(cursor, 1);
    guard++;
  }
  if (cursor <= e) {
    throw new FinopsException(
      "PAYROLL_PERIOD_TOO_LONG",
      `La période de paie (${s}..${e}) dépasse la durée maximale autorisée (95 jours).`
    );
  }
  return days;
}

export function isCycleActiveForOverlap(cycle: Partial<PayrollCycle> | null | undefined): boolean {
  if (!cycle) return false;
  const st = String(cycle.status || "").trim().toUpperCase();
  if (st === "CANCELLED" || st === "DELETED") return false;
  if (cycle.isReversed || (cycle as any).reversalCycleId || (cycle as any).reversalOfCycleId) {
    return false;
  }
  return true;
}

/**
 * Transactionally reserves all per-day period locks in `ledger_reference_locks` for a new/active cycle.
 * Prevents concurrent overlapping creations for the same (business_id, currency) regardless of cycleName.
 */
export async function acquirePayrollPeriodLocksTransactional(params: {
  adminDb: any;
  businessId: string;
  currency: string;
  cycleId: string;
  startDate: string;
  endDate: string;
  actorUid: string;
  nowIso?: string;
}): Promise<{ lockIds: string[] }> {
  const { adminDb, businessId, cycleId, actorUid } = params;
  const biz = businessId.trim();
  const cur = String(params.currency || "HTG").trim().toUpperCase();
  if (!biz) {
    throw new FinopsException("MISSING_BUSINESS_ID", "business_id requis pour le verrou de période paie.");
  }
  if (cur !== "HTG" && cur !== "USD") {
    throw new FinopsException("INVALID_CURRENCY", `Devise invalide pour verrou de période: ${cur}`);
  }
  const days = enumeratePeriodDays(params.startDate, params.endDate);
  const nowIso = params.nowIso || new Date().toISOString();

  return adminDb.runTransaction(async (transaction: any) => {
    // 1. Read ALL day locks before any write (Firestore transaction invariant)
    const lockEntries: Array<{ lockId: string; ref: any; date: string }> = [];
    for (const d of days) {
      const lockId = buildPayrollPeriodDayLockId(biz, cur, d);
      const ref = adminDb.collection("ledger_reference_locks").doc(lockId);
      const snap = await transaction.get(ref);
      if (snap && snap.exists) {
        const data = snap.data() || {};
        if (data.status === "ACTIVE" && data.cycleId && data.cycleId !== cycleId) {
          throw new FinopsException(
            "PAYROLL_PERIOD_OVERLAP",
            `Chevauchement de période détecté le ${d} (${cur}) avec le cycle actif ${data.cycleId}.`
          );
        }
      }
      lockEntries.push({ lockId, ref, date: d });
    }

    // 2. Acquire all day locks atomically
    for (const entry of lockEntries) {
      transaction.set(
        entry.ref,
        {
          id: entry.lockId,
          lockType: "PAYROLL_PERIOD_DAY",
          business_id: biz,
          currency: cur,
          date: entry.date,
          cycleId,
          status: "ACTIVE",
          acquiredBy: actorUid,
          acquiredAt: nowIso,
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    return { lockIds: lockEntries.map((e) => e.lockId) };
  });
}

/**
 * Releases per-day period locks transactionally upon cycle cancellation or reversal.
 */
export async function releasePayrollPeriodLocksTransactional(params: {
  adminDb: any;
  businessId: string;
  currency: string;
  cycleId: string;
  startDate: string;
  endDate: string;
  actorUid: string;
  reason: string;
  nowIso?: string;
}): Promise<{ releasedLockIds: string[] }> {
  const { adminDb, businessId, cycleId, actorUid, reason } = params;
  const biz = businessId.trim();
  const cur = String(params.currency || "HTG").trim().toUpperCase();
  const days = enumeratePeriodDays(params.startDate, params.endDate);
  const nowIso = params.nowIso || new Date().toISOString();

  return adminDb.runTransaction(async (transaction: any) => {
    const toRelease: Array<{ lockId: string; ref: any }> = [];
    for (const d of days) {
      const lockId = buildPayrollPeriodDayLockId(biz, cur, d);
      const ref = adminDb.collection("ledger_reference_locks").doc(lockId);
      const snap = await transaction.get(ref);
      if (snap && snap.exists) {
        const data = snap.data() || {};
        if (data.cycleId === cycleId && data.status === "ACTIVE") {
          toRelease.push({ lockId, ref });
        }
      }
    }

    for (const item of toRelease) {
      transaction.set(
        item.ref,
        {
          status: "RELEASED",
          releasedBy: actorUid,
          releasedAt: nowIso,
          releaseReason: reason,
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    return { releasedLockIds: toRelease.map((i) => i.lockId) };
  });
}

// ============================================================================
// LOT 02B2-C — STRICT DECIMAL TAX RATE NORMALIZATION & POLICY IMMUTABILITY
// ============================================================================

/**
 * Strict decimal tax rate validator: accepts finite numbers in [0, 1] ONLY.
 * Zero ambiguous guessing (e.g. rejects 1.5, 6, -0.01, NaN, Infinity).
 * UI converts percentage <-> decimal explicitly at display/input boundary.
 */
export function validateDecimalTaxRate(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new FinopsException(
      "INVALID_TAX_RATE",
      `Le taux fiscal ${fieldName} doit être un nombre décimal fini dans [0, 1].`
    );
  }
  if (value < 0 || value > 1) {
    throw new FinopsException(
      "TAX_RATE_OUT_OF_RANGE",
      `Le taux fiscal ${fieldName} (${value}) est hors bornes autorisées [0, 1] (stockage décimal strict).`
    );
  }
  return value;
}

/**
 * Refuses any tax policy update whose effectiveFrom would retroactively affect a SEALED or PAID cycle.
 */
export function assertPolicyDoesNotAffectClosedCycles(
  effectiveFrom: string,
  cycles: Array<Partial<PayrollCycle>>
): void {
  const eff = validateCanonicalDateOnly(effectiveFrom, "effectiveFrom");
  for (const cycle of cycles || []) {
    const st = String(cycle.status || "").trim().toUpperCase();
    if (st !== "SEALED" && st !== "PAID") continue;
    const cEnd = String(cycle.endDate || (cycle as any).end_date || "").trim().slice(0, 10);
    if (cEnd && eff <= cEnd) {
      throw new FinopsException(
        "CLOSED_PAYROLL_HISTORY_IMMUTABLE",
        `Modification fiscale refusée : la date d'effet (${eff}) affecterait le cycle clôturé ${cycle.id || cycle.cycleName} (${st}, fin ${cEnd}).`
      );
    }
  }
}

export interface ImmutablePayrollPolicySnapshot {
  policyId: string;
  version: number | string;
  effectiveFrom: string;
  effectiveTo: string | null;
  onaEmployeeRate: number;
  onaEmployerRate: number;
  ofatmaEmployeeRate: number;
  ofatmaEmployerRate: number;
  iriStatus: typeof IRI_IMPLEMENTATION_BLOCKED_BY_POLICY_DATA.STATUS;
  taxComplete: false;
  capturedAt: string;
}

export function createImmutablePolicySnapshot(
  params: {
    policyId?: string;
    version?: number | string;
    effectiveFrom?: string;
    effectiveTo?: string | null;
    onaEmployeeRate: number;
    onaEmployerRate: number;
    ofatmaEmployeeRate: number;
    ofatmaEmployerRate: number;
  },
  capturedAt?: string
): ImmutablePayrollPolicySnapshot {
  return Object.freeze({
    policyId: params.policyId || "statutory_baseline",
    version: params.version ?? 1,
    effectiveFrom: params.effectiveFrom || "1970-01-01",
    effectiveTo: params.effectiveTo ?? null,
    onaEmployeeRate: validateDecimalTaxRate(params.onaEmployeeRate, "onaEmployeeRate"),
    onaEmployerRate: validateDecimalTaxRate(params.onaEmployerRate, "onaEmployerRate"),
    ofatmaEmployeeRate: validateDecimalTaxRate(params.ofatmaEmployeeRate, "ofatmaEmployeeRate"),
    ofatmaEmployerRate: validateDecimalTaxRate(params.ofatmaEmployerRate, "ofatmaEmployerRate"),
    iriStatus: IRI_IMPLEMENTATION_BLOCKED_BY_POLICY_DATA.STATUS,
    taxComplete: false as const,
    capturedAt: capturedAt || new Date().toISOString(),
  });
}

// ============================================================================
// LOT 02B2-D — UNIFIED AUTHORITATIVE PAYROLL RBAC MATRIX
// ============================================================================

export type PayrollAction =
  | "VIEW"
  | "CREATE_CYCLE"
  | "EDIT_DRAFT"
  | "CALCULATE"
  | "VALIDATE"
  | "SEAL"
  | "PAY"
  | "REVERSE"
  | "CONFIG_TAX_POLICY"
  | "EXPORT";

/**
 * Single authoritative RBAC matrix (deny-by-default).
 * - PAYROLL_MANAGER & HR_PAYROLL: Makers only (no implicit SEAL/PAY/REVERSE/CONFIG_TAX_POLICY)
 * - MANAGER: branch-scoped VIEW & EXPORT only (no implicit SEAL/PAY/REVERSE)
 * - ACCOUNTANT: VIEW, EXPORT, REVERSE (no implicit SEAL unless explicitly approved by governance)
 * - SUPER_ADMIN: NO ordinary tenant business approval (SEAL/PAY require explicit audited emergency override)
 * - AUDITOR: read-only VIEW & EXPORT
 * - EMPLOYEE / SUPERVISOR: own payslip only (denied tenant-wide payroll actions)
 */
export const PAYROLL_RBAC_MATRIX: Record<string, ReadonlySet<PayrollAction>> = {
  OWNER: new Set<PayrollAction>(["VIEW", "CREATE_CYCLE", "EDIT_DRAFT", "CALCULATE", "VALIDATE", "SEAL", "PAY", "REVERSE", "CONFIG_TAX_POLICY", "EXPORT"]),
  OWNER_ADMIN: new Set<PayrollAction>(["VIEW", "CREATE_CYCLE", "EDIT_DRAFT", "CALCULATE", "VALIDATE", "SEAL", "PAY", "REVERSE", "CONFIG_TAX_POLICY", "EXPORT"]),
  ADMIN: new Set<PayrollAction>(["VIEW", "CREATE_CYCLE", "EDIT_DRAFT", "CALCULATE", "VALIDATE", "SEAL", "PAY", "REVERSE", "CONFIG_TAX_POLICY", "EXPORT"]),
  PAYROLL_MANAGER: new Set<PayrollAction>(["VIEW", "CREATE_CYCLE", "EDIT_DRAFT", "CALCULATE", "EXPORT"]),
  HR_PAYROLL: new Set<PayrollAction>(["VIEW", "CREATE_CYCLE", "EDIT_DRAFT", "CALCULATE", "EXPORT"]),
  MANAGER: new Set<PayrollAction>(["VIEW", "EXPORT"]),
  ACCOUNTANT: new Set<PayrollAction>(["VIEW", "REVERSE", "EXPORT"]),
  AUDITOR: new Set<PayrollAction>(["VIEW", "EXPORT"]),
  SUPER_ADMIN: new Set<PayrollAction>(["VIEW", "EXPORT"]), // No ordinary tenant business approval!
  SUPERVISOR: new Set<PayrollAction>([]),
  EMPLOYEE: new Set<PayrollAction>([]),
};

export function canRolePerformPayrollAction(role: unknown, action: PayrollAction): boolean {
  const norm = normalizeRole(role);
  if (!norm) return false;
  const allowed = PAYROLL_RBAC_MATRIX[norm];
  return Boolean(allowed && allowed.has(action));
}

export function authorizePayrollAction(params: {
  actor: AuthenticatedUser | null | undefined;
  action: PayrollAction;
  targetBusinessId: string;
  cycleInitiatorIds?: string[];
  payloadRole?: unknown;
  payloadBusinessId?: unknown;
  emergencyOverrideReason?: string;
}): { authorized: true; role: string; uid: string; businessId: string; isEmergencyOverride: boolean } {
  const { actor, action, targetBusinessId } = params;
  if (!actor || !actor.uid) {
    throw new FinopsException("UNAUTHENTICATED", "Authentification requise pour cette opération de paie.");
  }

  const actorRole = normalizeRole(actor.role);
  const actorBiz = String(actor.business_id || "").trim();
  const targetBiz = String(targetBusinessId || "").trim();

  // Reject client payload spoofing of role or businessId
  if (params.payloadRole !== undefined && params.payloadRole !== null && String(params.payloadRole).trim() !== "") {
    const claimed = normalizeRole(params.payloadRole);
    if (claimed !== actorRole) {
      throw new FinopsException("ROLE_SPOOFING_DETECTED", "Tentative de substitution de rôle dans le payload refusée.");
    }
  }
  if (params.payloadBusinessId !== undefined && params.payloadBusinessId !== null && String(params.payloadBusinessId).trim() !== "") {
    if (String(params.payloadBusinessId).trim() !== actorBiz && actorRole !== "SUPER_ADMIN") {
      throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Tentative d'accès inter-tenant dans le payload refusée.");
    }
  }

  // Tenant isolation (fail-closed)
  if (actorRole !== "SUPER_ADMIN" && (!actorBiz || !targetBiz || actorBiz !== targetBiz)) {
    throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit sur le module de paie.");
  }

  // SUPER_ADMIN audited emergency override ONLY for REVERSE/CONFIG_TAX_POLICY with explicit reason >= 15 chars
  const overrideReason = typeof params.emergencyOverrideReason === "string" ? params.emergencyOverrideReason.trim() : "";
  const isEmergencyOverride =
    actorRole === "SUPER_ADMIN" &&
    (action === "REVERSE" || action === "CONFIG_TAX_POLICY") &&
    overrideReason.length >= 15;

  if (!canRolePerformPayrollAction(actorRole, action) && !isEmergencyOverride) {
    throw new FinopsException(
      "FORBIDDEN_ROLE",
      `Le rôle [${actorRole || "UNKNOWN"}] n'est pas autorisé à exécuter l'action de paie [${action}].`
    );
  }

  // Maker-Checker enforcement for SEAL, VALIDATE, PAY, REVERSE
  if (["VALIDATE", "SEAL", "PAY", "REVERSE"].includes(action) && !isEmergencyOverride) {
    const initiators = (params.cycleInitiatorIds || []).map((s) => String(s || "").trim()).filter(Boolean);
    if (initiators.length === 0) {
      throw new FinopsException(
        "MISSING_CYCLE_INITIATOR",
        `Action [${action}] refusée (fail-closed) : aucun initiateur fiable identifié sur le cycle.`
      );
    }
    if (initiators.includes(actor.uid)) {
      throw new FinopsException(
        "MAKER_CHECKER_VIOLATION",
        `Séparation des pouvoirs : l'acteur ${actor.uid} (${actorRole}) ne peut pas exécuter [${action}] sur son propre cycle.`
      );
    }
  }

  return {
    authorized: true,
    role: actorRole,
    uid: actor.uid,
    businessId: targetBiz || actorBiz,
    isEmergencyOverride,
  };
}
