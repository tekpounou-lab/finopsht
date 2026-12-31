import crypto from "crypto";
import { PayrollCycle, PayrollRecord } from "../../../types";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { authorizePayrollAction, validatePayrollPeriodRange } from "./PayrollGovernanceEngine";

export const AUTHORITATIVE_SNAPSHOT_COLLECTION = "payroll_authoritative_snapshots";
export const AUTHORITATIVE_SNAPSHOT_HASH_VERSION = "v2";
export const MAX_AUTHORITATIVE_SNAPSHOT_RECORDS = 150;

export interface AuthoritativePayrollSnapshot {
  id: string;
  business_id: string;
  businessId: string;
  payroll_cycle_id: string;
  cycleId: string;
  startDate: string;
  endDate: string;
  currency: "HTG" | "USD";
  recordsCount: number;
  recordIds: string[];
  hashVersion: "v2";
  integrityHash: string;
  authoritative: true;
  immutable: true;
  source: "SERVER_ADMIN_SDK";
  createdBy: string;
  createdAt: string;
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseStrictFiniteNumber(value: unknown, fieldName: string): number {
  if (value === undefined || value === null || value === "") {
    return 0;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new FinopsException(
        "INVALID_SNAPSHOT_NUMERIC",
        `Valeur numérique non finie détectée pour [${fieldName}].`
      );
    }
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      throw new FinopsException(
        "INVALID_SNAPSHOT_NUMERIC",
        `Chaîne numérique invalide pour [${fieldName}]: [${trimmed}].`
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new FinopsException(
        "INVALID_SNAPSHOT_NUMERIC",
        `Valeur numérique non finie détectée pour [${fieldName}].`
      );
    }
    return parsed;
  }
  throw new FinopsException(
    "INVALID_SNAPSHOT_NUMERIC",
    `Type numérique invalide pour [${fieldName}].`
  );
}

export function resolveCanonicalCents(
  centsVal: unknown,
  majorVal: unknown,
  fieldName: string,
  options?: { allowNegative?: boolean; required?: boolean }
): number {
  const hasCents = centsVal !== undefined && centsVal !== null && centsVal !== "";
  const hasMajor = majorVal !== undefined && majorVal !== null && majorVal !== "";

  if (!hasCents && !hasMajor) {
    if (options?.required) {
      throw new FinopsException(
        "MISSING_REQUIRED_AMOUNT",
        `Montant obligatoire manquant pour [${fieldName}].`
      );
    }
    return 0;
  }

  let resolvedFromCents: number | null = null;
  let resolvedFromMajor: number | null = null;

  if (hasCents) {
    resolvedFromCents = Math.round(parseStrictFiniteNumber(centsVal, `${fieldName}_cents`));
    if (!options?.allowNegative && resolvedFromCents < 0) {
      throw new FinopsException(
        "NEGATIVE_AMOUNT_FORBIDDEN",
        `Montant négatif interdit pour [${fieldName}_cents]: ${resolvedFromCents}.`
      );
    }
  }

  if (hasMajor) {
    resolvedFromMajor = Math.round(parseStrictFiniteNumber(majorVal, fieldName) * 100);
    if (!options?.allowNegative && resolvedFromMajor < 0) {
      throw new FinopsException(
        "NEGATIVE_AMOUNT_FORBIDDEN",
        `Montant négatif interdit pour [${fieldName}]: ${resolvedFromMajor}.`
      );
    }
  }

  if (resolvedFromCents !== null && resolvedFromMajor !== null && resolvedFromCents !== resolvedFromMajor) {
    throw new FinopsException(
      "CONFLICTING_AMOUNT_ALIASES",
      `Conflit de montant détecté pour [${fieldName}] : cents=${resolvedFromCents} vs major=${resolvedFromMajor}.`
    );
  }

  return resolvedFromCents !== null ? resolvedFromCents : (resolvedFromMajor as number);
}

export interface AuthoritativeTaxPolicySnapshot {
  policyId: string;
  version: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  enableSocialTaxes: boolean;
  onaEnabled: boolean;
  ofatmaEnabled: boolean;
  onaEmployeeRate: number;
  onaEmployerRate: number;
  ofatmaEmployeeRate: number;
  ofatmaEmployerRate: number;
  enableSurvivalFloor: boolean;
  survivalFloorHTG: number;
}

/**
 * LOT R4-B1 (P1-R4A-1): Validates and extracts the authoritative tax policy snapshot EXCLUSIVELY
 * from `cycle.policySnapshot` (NEVER from `records[0]`).
 * Rejects missing/incomplete policy snapshots and contradictory record-level tax rates fail-closed.
 */
export function resolveCanonicalTaxPolicySnapshot(
  cycle: Partial<PayrollCycle> & Record<string, any>,
  records: PayrollRecord[] = []
): AuthoritativeTaxPolicySnapshot {
  const raw = (cycle as any)?.policySnapshot;
  if (!raw || typeof raw !== "object") {
    throw new FinopsException(
      "MISSING_OR_INCOMPLETE_POLICY_SNAPSHOT",
      `Scellement refusé (fail-closed) : cycle.policySnapshot est absent pour le cycle ${(cycle as any)?.id || ""}.`
    );
  }

  const requiredRates = [
    "onaEmployeeRate",
    "onaEmployerRate",
    "ofatmaEmployeeRate",
    "ofatmaEmployerRate",
  ] as const;

  const parsedRates: Record<string, number> = {};
  for (const key of requiredRates) {
    const val = raw[key];
    if (val === undefined || val === null || val === "") {
      throw new FinopsException(
        "MISSING_OR_INCOMPLETE_POLICY_SNAPSHOT",
        `Scellement refusé : taux fiscal obligatoire [${key}] manquant dans cycle.policySnapshot.`
      );
    }
    const num = parseStrictFiniteNumber(val, `cycle.policySnapshot.${key}`);
    if (num < 0 || num > 1) {
      throw new FinopsException(
        "INVALID_POLICY_RATE",
        `Taux fiscal invalide dans cycle.policySnapshot.${key}: ${num} (attendu entre 0 et 1).`
      );
    }
    parsedRates[key] = normalizeRateValue(num, `cycle.policySnapshot.${key}`);
  }

  // Fail closed if any record declares an explicit tax rate contradicting cycle.policySnapshot
  for (const rec of records) {
    const recAny = rec as any;
    for (const key of requiredRates) {
      if (recAny[key] !== undefined && recAny[key] !== null && recAny[key] !== "") {
        const recRate = normalizeRateValue(parseStrictFiniteNumber(recAny[key], `record[${rec.id}].${key}`), `record[${rec.id}].${key}`);
        if (Math.abs(recRate - parsedRates[key]) > 0.000001) {
          throw new FinopsException(
            "CONTRADICTORY_RECORD_TAX_RATE",
            `Taux fiscal contradictoire sur le bulletin ${rec.id} (${key}=${recRate} vs cycle.policySnapshot=${parsedRates[key]}).`
          );
        }
      }
    }
  }

  return {
    policyId: String(raw.policyId || (cycle as any)?.policyId || "statutory_baseline").trim(),
    version: parseStrictFiniteNumber(raw.version ?? (cycle as any)?.policyVersion ?? 1, "cycle.policySnapshot.version"),
    effectiveFrom: String(raw.effectiveFrom || cycle.startDate || "").trim(),
    effectiveTo: raw.effectiveTo ?? null,
    enableSocialTaxes:
      raw.enableSocialTaxes !== undefined
        ? Boolean(raw.enableSocialTaxes)
        : raw.enableTaxes !== undefined
          ? Boolean(raw.enableTaxes)
          : true,
    onaEnabled: raw.onaEnabled !== undefined ? Boolean(raw.onaEnabled) : true,
    ofatmaEnabled: raw.ofatmaEnabled !== undefined ? Boolean(raw.ofatmaEnabled) : true,
    onaEmployeeRate: parsedRates.onaEmployeeRate,
    onaEmployerRate: parsedRates.onaEmployerRate,
    ofatmaEmployeeRate: parsedRates.ofatmaEmployeeRate,
    ofatmaEmployerRate: parsedRates.ofatmaEmployerRate,
    enableSurvivalFloor: Boolean(raw.enableSurvivalFloor === true),
    survivalFloorHTG: parseStrictFiniteNumber(raw.survivalFloorHTG ?? 0, "cycle.policySnapshot.survivalFloorHTG"),
  };
}

function resolveStrictCents(centsVal: unknown, majorVal: unknown, fieldName: string): number {
  return resolveCanonicalCents(centsVal, majorVal, fieldName, { allowNegative: false });
}

function normalizeRateValue(value: unknown, fieldName: string): number {
  if (value === undefined || value === null || value === "") return 0;
  const n = parseStrictFiniteNumber(value, fieldName);
  return Math.round(n * 1_000_000) / 1_000_000;
}

/**
 * LOT R4-A3 / R4-A4: Injective, collision-free deterministic ID computed over a versioned
 * canonical tuple JSON array — eliminates separator (`_`) and sanitization collisions.
 */
export function buildAuthoritativeSnapshotId(businessId: string, cycleId: string): string {
  const biz = String(businessId || "").trim();
  const cyc = String(cycleId || "").trim();
  if (!biz || !cyc) {
    throw new FinopsException(
      "MISSING_SNAPSHOT_PARAMS",
      "businessId et cycleId sont requis pour construire l'identifiant du snapshot."
    );
  }
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(["finops_payroll_auth_snap_id_v2", biz, cyc]))
    .digest("hex")
    .slice(0, 32);
  return `snap_v2_${digest}`;
}

/**
 * LOT R4-A4 (P0-4): Deterministic, locale-independent, versioned SHA-256 hash covering ALL
 * financial, fiscal, accounting, and analytical fields consumed by PayrollJournalBuilder,
 * PayrollIntegrityEngine, and PayrollSealingAdminService.
 */
export function computeAuthoritativeSnapshotHash(params: {
  businessId: string;
  cycleId: string;
  startDate: string;
  endDate: string;
  currency: string;
  cycle?: Partial<PayrollCycle> & Record<string, any>;
  records: PayrollRecord[];
}): string {
  const cycleAny = (params.cycle || {}) as Record<string, any>;
  const policySnap = (cycleAny.policySnapshot || cycleAny.taxPolicySnapshot || {}) as Record<string, any>;

  const normalizedRecords = [...(params.records || [])]
    .map((r) => {
      const recAny = r as any;
      const recId = String(r.id || "").trim();

      const grossCents = resolveStrictCents(r.gross_salary_cents, r.grossSalary, `record[${recId}].gross`);
      const netCents = resolveStrictCents(
        r.net_salary_cents,
        r.netPaid !== undefined ? r.netPaid : recAny.netSalary,
        `record[${recId}].net`
      );
      const onaEmpCents = resolveStrictCents(r.cnss_employee_cents, r.cnssDeduction, `record[${recId}].onaEmp`);
      const ofatmaEmpCents = resolveStrictCents(r.cns_employee_cents, r.cnsDeduction, `record[${recId}].ofatmaEmp`);
      const iriCents = resolveStrictCents(recAny.iri_employee_cents, recAny.iriDeduction, `record[${recId}].iri`);

      const addEmpCents = Array.isArray(recAny.additionalContributions)
        ? Math.round(
            recAny.additionalContributions.reduce(
              (sum: number, c: any, idx: number) =>
                sum + parseStrictFiniteNumber(c?.employeeAmount ?? 0, `record[${recId}].additionalContributions[${idx}].employeeAmount`),
              0
            ) * 100
          )
        : 0;
      const explicitOtherTaxEmpCents = resolveStrictCents(
        recAny.other_tax_employee_cents ?? recAny.tax_employee_cents,
        recAny.taxDeduction,
        `record[${recId}].otherTaxEmp`
      );
      const otherTaxEmpCents = explicitOtherTaxEmpCents > 0 ? explicitOtherTaxEmpCents : addEmpCents;

      const onaEmployerCents = resolveStrictCents(r.cnss_employer_cents, recAny.onaEmployer, `record[${recId}].onaEmployer`);
      const ofatmaEmployerCents = resolveStrictCents(
        recAny.cns_employer_cents,
        recAny.ofatmaEmployer,
        `record[${recId}].ofatmaEmployer`
      );
      const addEmprCents = Array.isArray(recAny.additionalContributions)
        ? Math.round(
            recAny.additionalContributions.reduce(
              (sum: number, c: any, idx: number) =>
                sum + parseStrictFiniteNumber(c?.employerAmount ?? 0, `record[${recId}].additionalContributions[${idx}].employerAmount`),
              0
            ) * 100
          )
        : 0;
      const employerContributionsCents =
        recAny.employer_contributions_cents !== undefined && recAny.employer_contributions_cents !== null
          ? Math.round(parseStrictFiniteNumber(recAny.employer_contributions_cents, `record[${recId}].employer_contributions_cents`))
          : recAny.employer_deductions_cents !== undefined && recAny.employer_deductions_cents !== null
            ? Math.round(parseStrictFiniteNumber(recAny.employer_deductions_cents, `record[${recId}].employer_deductions_cents`))
            : r.employerContributionsTotal !== undefined && r.employerContributionsTotal !== null
              ? Math.round(parseStrictFiniteNumber(r.employerContributionsTotal, `record[${recId}].employerContributionsTotal`) * 100)
              : onaEmployerCents + ofatmaEmployerCents + addEmprCents;

      // LOT R4-A4: Cover BOTH debts_deduction_cents/advancesTreated (used by PayrollJournalBuilder & PayrollIntegrityEngine)
      // AND legacy advances_cents/advances.
      const debtsDeductionCents = resolveStrictCents(
        r.debts_deduction_cents,
        r.advancesTreated,
        `record[${recId}].debtsDeduction`
      );
      const advancesCents = resolveStrictCents(recAny.advances_cents, recAny.advances, `record[${recId}].advances`);
      const manualDeductionsCents = resolveStrictCents(
        recAny.manual_deductions_cents,
        recAny.manualDeductions,
        `record[${recId}].manualDeductions`
      );
      const bonusesCents = resolveStrictCents(
        recAny.bonuses_cents,
        recAny.bonuses !== undefined ? recAny.bonuses : recAny.bonusAmount,
        `record[${recId}].bonuses`
      );
      const overtimeCents = resolveStrictCents(
        recAny.overtime_cents,
        recAny.overtimePay,
        `record[${recId}].overtime`
      );
      const absencePenaltyCents = resolveStrictCents(
        recAny.absence_penalty_cents,
        recAny.absencePenalty,
        `record[${recId}].absencePenalty`
      );
      const latePenaltyCents = resolveStrictCents(
        recAny.late_penalty_cents,
        recAny.latePenalty,
        `record[${recId}].latePenalty`
      );
      const floorSubsidyCents = resolveStrictCents(
        recAny.survival_floor_subsidy_cents,
        undefined,
        `record[${recId}].floorSubsidy`
      );

      return {
        id: recId,
        employeeId: String(r.employeeId || recAny.employee_id || "").trim(),
        branchId: String(recAny.branchId || r.branch_id || "").trim(),
        departmentId: String(recAny.departmentId || r.department_id || "").trim(),
        currency: String(recAny.currency || params.currency || "HTG").trim().toUpperCase(),
        grossCents,
        netCents,
        onaEmpCents,
        ofatmaEmpCents,
        iriCents,
        otherTaxEmpCents,
        onaEmployerCents,
        ofatmaEmployerCents,
        employerContributionsCents,
        debtsDeductionCents,
        advancesCents,
        manualDeductionsCents,
        bonusesCents,
        overtimeCents,
        absencePenaltyCents,
        latePenaltyCents,
        floorSubsidyCents,
        protectionRuleEnforced: Boolean(recAny.protectionRuleEnforced === true),
      };
    })
    .sort((a, b) => compareCodePoint(a.id, b.id));

  const canonical = JSON.stringify({
    hashVersion: AUTHORITATIVE_SNAPSHOT_HASH_VERSION,
    businessId: String(params.businessId || "").trim(),
    cycleId: String(params.cycleId || "").trim(),
    startDate: String(params.startDate || "").trim(),
    endDate: String(params.endDate || "").trim(),
    currency: String(params.currency || "HTG").trim().toUpperCase(),
    effectiveAccountingDate: String(cycleAny.effectiveAccountingDate || params.endDate || "").trim(),
    cycleBranchId: String(cycleAny.branchId || cycleAny.branch_id || "").trim(),
    cycleDepartmentId: String(cycleAny.departmentId || cycleAny.department_id || "").trim(),
    policyId: String(cycleAny.policyId || policySnap.policyId || "").trim(),
    policyVersion: parseStrictFiniteNumber(cycleAny.policyVersion ?? policySnap.version ?? 0, "cycle.policyVersion"),
    taxPolicy: {
      enableSocialTaxes:
        policySnap.enableSocialTaxes !== undefined
          ? Boolean(policySnap.enableSocialTaxes)
          : policySnap.enableTaxes !== undefined
            ? Boolean(policySnap.enableTaxes)
            : null,
      onaEnabled: policySnap.onaEnabled !== undefined ? Boolean(policySnap.onaEnabled) : null,
      ofatmaEnabled: policySnap.ofatmaEnabled !== undefined ? Boolean(policySnap.ofatmaEnabled) : null,
      onaEmployeeRate: normalizeRateValue(policySnap.onaEmployeeRate, "taxPolicy.onaEmployeeRate"),
      onaEmployerRate: normalizeRateValue(policySnap.onaEmployerRate, "taxPolicy.onaEmployerRate"),
      ofatmaEmployeeRate: normalizeRateValue(policySnap.ofatmaEmployeeRate, "taxPolicy.ofatmaEmployeeRate"),
      ofatmaEmployerRate: normalizeRateValue(policySnap.ofatmaEmployerRate, "taxPolicy.ofatmaEmployerRate"),
      enableSurvivalFloor:
        policySnap.enableSurvivalFloor !== undefined ? Boolean(policySnap.enableSurvivalFloor) : null,
      survivalFloorHTG: parseStrictFiniteNumber(policySnap.survivalFloorHTG ?? 0, "taxPolicy.survivalFloorHTG"),
    },
    records: normalizedRecords,
  });

  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function verifyAuthoritativeSnapshotForSealing(params: {
  snapshot: any;
  businessId: string;
  cycle: PayrollCycle;
  records: PayrollRecord[];
  expectedSnapshotId?: string;
  expectedSnapshotHash?: string;
}): AuthoritativePayrollSnapshot {
  const { snapshot, businessId, cycle, records, expectedSnapshotId, expectedSnapshotHash } = params;
  if (!snapshot || typeof snapshot !== "object") {
    throw new FinopsException(
      "MISSING_AUTHORITATIVE_SNAPSHOT",
      `Scellement refusé (fail-closed) : aucun snapshot autoritaire trouvé pour le cycle ${cycle.id}.`
    );
  }

  if (snapshot.authoritative !== true || snapshot.source !== "SERVER_ADMIN_SDK" || snapshot.immutable !== true) {
    throw new FinopsException(
      "UNTRUSTED_CLIENT_SNAPSHOT",
      `Scellement refusé : le snapshot ${snapshot.id || ""} n'est pas un snapshot immuable émis par le serveur (SERVER_ADMIN_SDK).`
    );
  }

  if (snapshot.hashVersion !== AUTHORITATIVE_SNAPSHOT_HASH_VERSION) {
    throw new FinopsException(
      "INCOMPATIBLE_SNAPSHOT_VERSION",
      `Scellement refusé : version de hash snapshot incompatible (${String(snapshot.hashVersion || "NONE")}, attendu ${AUTHORITATIVE_SNAPSHOT_HASH_VERSION}).`
    );
  }

  const snapBiz = String(snapshot.business_id || snapshot.businessId || "").trim();
  if (!snapBiz || snapBiz !== businessId) {
    throw new FinopsException(
      "SNAPSHOT_TENANT_MISMATCH",
      `Scellement refusé : le snapshot appartient au tenant [${snapBiz}] et non [${businessId}].`
    );
  }

  const snapCycleId = String(snapshot.payroll_cycle_id || snapshot.cycleId || "").trim();
  if (!snapCycleId || snapCycleId !== cycle.id) {
    throw new FinopsException(
      "SNAPSHOT_CYCLE_MISMATCH",
      `Scellement refusé : le snapshot est lié au cycle [${snapCycleId}] et non [${cycle.id}].`
    );
  }

  if (expectedSnapshotId && String(snapshot.id || "").trim() !== String(expectedSnapshotId).trim()) {
    throw new FinopsException(
      "SNAPSHOT_BINDING_MISMATCH",
      `Scellement refusé : l'ID de snapshot [${snapshot.id}] ne correspond pas à celui lié à l'approbation [${expectedSnapshotId}].`
    );
  }

  const cycleCurrency = String((cycle as any).currency || "HTG").trim().toUpperCase();
  if (
    String(snapshot.startDate || "").trim() !== String(cycle.startDate || "").trim() ||
    String(snapshot.endDate || "").trim() !== String(cycle.endDate || "").trim() ||
    String(snapshot.currency || "").trim().toUpperCase() !== cycleCurrency
  ) {
    throw new FinopsException(
      "SNAPSHOT_PERIOD_MISMATCH",
      `Scellement refusé : la période ou devise du snapshot (${snapshot.startDate}..${snapshot.endDate} ${snapshot.currency}) ne correspond pas au cycle (${cycle.startDate}..${cycle.endDate} ${cycleCurrency}).`
    );
  }

  if (Number(snapshot.recordsCount) !== records.length) {
    throw new FinopsException(
      "SNAPSHOT_INCOMPLETE",
      `Scellement refusé : le snapshot couvre ${snapshot.recordsCount} bulletins contre ${records.length} en base serveur.`
    );
  }

  const expectedHash = computeAuthoritativeSnapshotHash({
    businessId,
    cycleId: cycle.id,
    startDate: cycle.startDate,
    endDate: cycle.endDate,
    currency: cycleCurrency,
    cycle,
    records,
  });

  if (!snapshot.integrityHash || snapshot.integrityHash !== expectedHash) {
    throw new FinopsException(
      "SNAPSHOT_HASH_MISMATCH",
      `Scellement refusé : l'empreinte SHA-256 du snapshot ne correspond plus aux bulletins serveur (données modifiées après capture).`
    );
  }

  if (expectedSnapshotHash && snapshot.integrityHash !== String(expectedSnapshotHash).trim()) {
    throw new FinopsException(
      "SNAPSHOT_BINDING_MISMATCH",
      `Scellement refusé : l'empreinte du snapshot ne correspond plus à celle approuvée dans le workflow d'approbation.`
    );
  }

  return snapshot as AuthoritativePayrollSnapshot;
}

const ALLOWED_SNAPSHOT_CYCLE_STATUSES = new Set(["DRAFT", "CALCULATED", "LOCKED"]);

export class PayrollSnapshotAdminService {
  /**
   * LOT R3-D / R4-A3 / R4-A4: Transactionally creates the single authoritative immutable snapshot
   * in the dedicated server-only `payroll_authoritative_snapshots` collection.
   * - Collision-free injective ID: `snap_v2_<sha256([domain, businessId, cycleId])>`.
   * - Versioned SHA-256 financial/GL/analytical hash (`v2`).
   * - Idempotent replay if existing snapshot has identical `v2` integrityHash.
   * - Rejects contradictory payloads with 409 SNAPSHOT_CONFLICT (never overwrites).
   */
  public static async createAuthoritativeSnapshotWithAdmin(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    businessId: string;
    cycleId: string;
    nowIso?: string;
  }): Promise<{ replayed: boolean; snapshot: AuthoritativePayrollSnapshot }> {
    const businessId = String(params.businessId || "").trim();
    const cycleId = String(params.cycleId || "").trim();
    if (!businessId || !cycleId) {
      throw new FinopsException("MISSING_SNAPSHOT_PARAMS", "businessId et cycleId sont requis.");
    }

    const auth = authorizePayrollAction({
      actor: params.actor,
      action: "CALCULATE",
      targetBusinessId: businessId,
    });

    const snapId = buildAuthoritativeSnapshotId(auth.businessId, cycleId);
    const nowIso = params.nowIso || new Date().toISOString();

    return params.adminDb.runTransaction(async (transaction: any) => {
      const cycleRef = params.adminDb.collection("payroll_cycles").doc(cycleId);
      const snapRef = params.adminDb.collection(AUTHORITATIVE_SNAPSHOT_COLLECTION).doc(snapId);
      const recQuery = params.adminDb
        .collection("payroll_records")
        .where("business_id", "==", auth.businessId)
        .where("payroll_cycle_id", "==", cycleId);

      const [cycleSnap, existingSnap, recSnap] = await Promise.all([
        transaction.get(cycleRef),
        transaction.get(snapRef),
        transaction.get(recQuery),
      ]);

      if (!cycleSnap?.exists) {
        throw new FinopsException("PAYROLL_CYCLE_NOT_FOUND", `Cycle de paie ${cycleId} introuvable.`);
      }
      const cycle = { id: cycleSnap.id, ...(cycleSnap.data() || {}) } as PayrollCycle;
      const cycleBiz = String((cycle as any).business_id || (cycle as any).businessId || "").trim();
      if (!cycleBiz || cycleBiz !== auth.businessId) {
        throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Cycle hors périmètre tenant.");
      }

      const cycleStatus = String(cycle.status || "").trim().toUpperCase();
      if ((cycle as any).isReversed === true || !ALLOWED_SNAPSHOT_CYCLE_STATUSES.has(cycleStatus)) {
        throw new FinopsException(
          "INVALID_CYCLE_STATUS",
          `Impossible de créer un snapshot autoritaire sur un cycle au statut [${cycleStatus || "UNKNOWN"}].`
        );
      }

      const { startDate, endDate } = validatePayrollPeriodRange(cycle.startDate, cycle.endDate);
      const currency = String((cycle as any).currency || "HTG").trim().toUpperCase();
      if (currency !== "HTG" && currency !== "USD") {
        throw new FinopsException("INVALID_CURRENCY", `Devise invalide [${currency}].`);
      }

      const records: PayrollRecord[] = (recSnap?.docs || []).map(
        (d: any) => ({ id: d.id, ...(d.data() || {}) }) as PayrollRecord
      );
      if (records.length === 0) {
        throw new FinopsException(
          "EMPTY_PAYROLL_RECORDS",
          `Impossible de créer un snapshot autoritaire : aucun bulletin trouvé pour le cycle ${cycleId}.`
        );
      }
      if (records.length > MAX_AUTHORITATIVE_SNAPSHOT_RECORDS) {
        throw new FinopsException(
          "PAYROLL_TX_LIMIT_EXCEEDED",
          `Le cycle dépasse le plafond atomique de ${MAX_AUTHORITATIVE_SNAPSHOT_RECORDS} bulletins (${records.length}).`
        );
      }

      for (const r of records) {
        const recBiz = String((r as any).business_id || (r as any).businessId || "").trim();
        if (!recBiz || recBiz !== auth.businessId) {
          throw new FinopsException("FORBIDDEN_TENANT_ACCESS", `Bulletin ${r.id} hors tenant.`);
        }
      }

      const integrityHash = computeAuthoritativeSnapshotHash({
        businessId: auth.businessId,
        cycleId,
        startDate,
        endDate,
        currency,
        cycle,
        records,
      });

      if (existingSnap?.exists) {
        const existingData = existingSnap.data() as AuthoritativePayrollSnapshot;
        if (
          existingData.authoritative === true &&
          existingData.source === "SERVER_ADMIN_SDK" &&
          existingData.hashVersion === AUTHORITATIVE_SNAPSHOT_HASH_VERSION &&
          existingData.integrityHash === integrityHash
        ) {
          return { replayed: true, snapshot: existingData };
        }
        throw new FinopsException(
          "SNAPSHOT_CONFLICT",
          `Un snapshot autoritaire immuable (${snapId}) existe déjà avec une empreinte différente.`
        );
      }

      const snapshot: AuthoritativePayrollSnapshot = {
        id: snapId,
        business_id: auth.businessId,
        businessId: auth.businessId,
        payroll_cycle_id: cycleId,
        cycleId,
        startDate,
        endDate,
        currency: currency as "HTG" | "USD",
        recordsCount: records.length,
        recordIds: records.map((r) => String(r.id || "")).sort(compareCodePoint),
        hashVersion: AUTHORITATIVE_SNAPSHOT_HASH_VERSION,
        integrityHash,
        authoritative: true,
        immutable: true,
        source: "SERVER_ADMIN_SDK",
        createdBy: auth.uid,
        createdAt: nowIso,
      };

      // Create-only write (never merge: true)
      transaction.set(snapRef, snapshot);
      return { replayed: false, snapshot };
    });
  }
}
