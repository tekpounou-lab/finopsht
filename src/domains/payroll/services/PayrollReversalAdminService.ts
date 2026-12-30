import crypto from "crypto";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { BackendAuthorizationService } from "../../accounting/security/BackendAuthorizationService";
import { FinancialTransactionContext } from "../../accounting/security/FinancialTransactionContext";
import { AccountingEngine } from "../../../services/AccountingEngine";
import { EmployeeReceivableService } from "../../../services/payroll/EmployeeReceivableService";
import { PayrollCycle, PayrollRecord, LedgerTransaction, EmployeeReceivable } from "../../../types";
import {
  authorizePayrollAction,
  enumeratePeriodDays,
  buildPayrollPeriodDayLockId,
} from "./PayrollGovernanceEngine";
import { ServerAttendanceService } from "../../attendance/ServerAttendanceService";
import { FirestoreReadTelemetry } from "../../../services/observability/FirestoreReadTelemetry";
import { isQuotaExceededError } from "../../../utils/resilientFirestore";

export interface ReversePayrollCycleParams {
  adminDb: any;
  actor: AuthenticatedUser | null | undefined;
  actorStatus?: string;
  cycleId: string;
  idempotencyKey: string;
  body: Record<string, any>;
  nowMs?: number;
}

export interface ReversePayrollCycleResult {
  replayed: boolean;
  reversalCycle: PayrollCycle;
  reversalRecords: PayrollRecord[];
  reversalTransactions: LedgerTransaction[];
  recoveryProposals: EmployeeReceivable[];
}

function stripUndefined<T>(val: T): T {
  if (Array.isArray(val)) {
    return val.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (val && typeof val === "object" && Object.getPrototypeOf(val) === Object.prototype) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return val;
}

export class PayrollReversalAdminService {
  /**
   * P0-2.11: Atomic backend-owned reversal of a SEALED payroll cycle.
   * Executes all reads before all writes inside a single Firestore transaction:
   * - payroll_cycles (new DRAFT reversal cycle + mark original cycle reversed)
   * - payroll_records (inverse payslip records)
   * - ledger_transactions (balanced double-entry reversal GL entries)
   * - employee_receivables (recovery proposals if Case B settlement preserved)
   * - idempotency_keys + forensic_logs (HMAC V2 signed via FinancialTransactionContext)
   */
  public static async reversePayrollCycle(
    params: ReversePayrollCycleParams
  ): Promise<ReversePayrollCycleResult> {
    const cycleId = typeof params.cycleId === "string" ? params.cycleId.trim() : "";
    if (!cycleId) {
      throw new FinopsException("MISSING_CYCLE_ID", "L'identifiant du cycle de paie est requis.");
    }

    const body = params.body || {};
    const targetBusinessId =
      typeof body.businessId === "string" && body.businessId.trim()
        ? body.businessId.trim()
        : typeof body.business_id === "string" && body.business_id.trim()
          ? body.business_id.trim()
          : (params.actor?.business_id || "").trim();

    const targetBranchId =
      typeof body.branchId === "string" && body.branchId.trim()
        ? body.branchId.trim()
        : typeof body.branch_id === "string" && body.branch_id.trim()
          ? body.branch_id.trim()
          : (params.actor?.branch_id || params.actor?.branchId || "").trim() || undefined;

    const reason =
      typeof body.reason === "string" && body.reason.trim()
        ? body.reason.trim()
        : "Contre-passation et annulation comptable du cycle scellé";

    const preAuth = BackendAuthorizationService.authorize({
      actor: params.actor,
      actorStatus: params.actorStatus,
      operation: "LEDGER_REVERSE",
      targetBusinessId,
      targetBranchId,
      claimedRole: body.role,
      claimedBusinessId: body.business_id ?? body.businessId
    });

    const emergencyOverrideReason =
      typeof body.emergencyOverrideReason === "string" ? body.emergencyOverrideReason.trim() : "";

    // P0-A3: Enforce PAYROLL_RBAC_MATRIX (blocks SUPER_ADMIN ordinary reversal without explicit emergencyOverrideReason >= 15 chars)
    if (preAuth.uid !== "SYSTEM") {
      authorizePayrollAction({
        actor: {
          uid: preAuth.uid,
          role: preAuth.role,
          business_id: preAuth.businessId,
          isSuperAdmin: preAuth.isSuperAdmin,
        } as any,
        action: "REVERSE",
        targetBusinessId: preAuth.businessId,
        cycleInitiatorIds: ["__PRE_AUTH_PLACEHOLDER__"],
        payloadRole: body.role,
        payloadBusinessId: body.business_id ?? body.businessId,
        emergencyOverrideReason,
      });
    }

    const started = Date.now();
    let execRes: any;
    try {
      execRes = await FinancialTransactionContext.execute<
      {
        cycleRef: any;
        cycle: PayrollCycle;
        records: PayrollRecord[];
        ledgerTransactions: LedgerTransaction[];
        periodDayLocksToRelease: Array<{ lockId: string; ref: any }>;
      },
      Omit<ReversePayrollCycleResult, "replayed">
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        actorStatus: params.actorStatus,
        operation: "LEDGER_REVERSE",
        targetBusinessId: preAuth.businessId,
        targetBranchId,
        claimedRole: body.role,
        claimedBusinessId: body.business_id ?? body.businessId
      },
      operationName: "PAYROLL_CYCLE_REVERSE",
      idempotencyKey: params.idempotencyKey || `payroll_rev_${cycleId}`,
      requestPayload: { cycleId, businessId: preAuth.businessId, reason },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const cycleRef = params.adminDb.collection("payroll_cycles").doc(cycleId);
        const cycleSnap = await transaction.get(cycleRef);
        if (!cycleSnap || !cycleSnap.exists) {
          throw new FinopsException("PAYROLL_CYCLE_NOT_FOUND", `Cycle de paie [${cycleId}] introuvable.`);
        }

        const cycle = { id: cycleId, ...cycleSnap.data() } as PayrollCycle;
        const docBiz = String(cycle.business_id || (cycle as any).businessId || "").trim();
        if (!docBiz || docBiz !== auth.businessId) {
          throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit sur ce cycle de paie.");
        }

        const docBranch = String((cycle as any).branchId || (cycle as any).branch_id || "").trim();
        if (docBranch) {
          BackendAuthorizationService.authorize({
            actor: params.actor,
            actorStatus: params.actorStatus,
            operation: "LEDGER_REVERSE",
            targetBusinessId: auth.businessId,
            targetBranchId: docBranch
          });
        }

        if (cycle.status !== "SEALED") {
          throw new FinopsException(
            "CYCLE_NOT_SEALED",
            `Seul un cycle scellé (SEALED) peut faire l'objet d'une contre-passation. Statut actuel: ${cycle.status}`
          );
        }

        if (cycle.isReversed || (cycle as any).reversalCycleId) {
          throw new FinopsException(
            "CYCLE_ALREADY_REVERSED",
            `[IdempotencyViolation] Le cycle de paie ${cycle.id} a déjà fait l'objet d'une contre-passation.`
          );
        }

        // P0-C: Strict Maker-Checker / Segregation of Duties check for ALL roles (no implicit OWNER/ADMIN exemption)
        const initiatorIds = Array.from(
          new Set(
            [
              (cycle as any).createdBy,
              cycle.generated_by,
              (cycle as any).calculatedBy,
              (cycle as any).sealedByUid,
              (cycle as any).sealedBy,
              (cycle as any).sealed_by
            ]
              .map((v) => (typeof v === "string" ? v.trim() : ""))
              .filter(Boolean)
          )
        );
        const emergencyOverrideReason =
          typeof body.emergencyOverrideReason === "string" ? body.emergencyOverrideReason.trim() : "";
        const isAuditedSuperAdminEmergency =
          Boolean(auth.isSuperAdmin) && emergencyOverrideReason.length >= 15;

        if (auth.uid !== "SYSTEM") {
          if (initiatorIds.length === 0 && !isAuditedSuperAdminEmergency) {
            throw new FinopsException(
              "MISSING_CYCLE_INITIATOR",
              `Contre-passation refusée (fail-closed) : le cycle de paie ${cycle.id} ne possède aucune identité d'initiateur fiable.`
            );
          }
          if (initiatorIds.includes(auth.uid) && !isAuditedSuperAdminEmergency) {
            throw new FinopsException(
              "SEGREGATION_OF_DUTIES_VIOLATION",
              `[SegregationOfDutiesViolation] L'utilisateur '${auth.uid}' (${auth.role}) ayant initié, calculé ou scellé le cycle ${cycle.id} ne peut pas exécuter lui-même la contre-passation (Règle Maker-Checker).`
            );
          }
        }

        // Read payroll_records & ledger_transactions for this cycle inside the same transaction (before any writes).
        // P0-C: Always read from authoritative server Firestore; never accept client-supplied body.records or body.ledgerTransactions.
        const MAX_REVERSAL_SCAN = 500;
        let records: PayrollRecord[] = [];
        try {
          const recCol = params.adminDb.collection("payroll_records");
          if (!recCol || typeof recCol.where !== "function") {
            throw new FinopsException(
              "PAYROLL_LOCK_CHECK_FAILED",
              "Contre-passation de paie refusée (fail-closed) : impossible d'interroger la collection serveur payroll_records."
            );
          }
          let recQuery: any = recCol.where("payroll_cycle_id", "==", cycleId);
          if (typeof recQuery.limit === "function") recQuery = recQuery.limit(MAX_REVERSAL_SCAN + 1);
          const recSnap = await transaction.get(recQuery);
          if (!recSnap || !Array.isArray(recSnap.docs)) {
            throw new FinopsException(
              "PAYROLL_LOCK_CHECK_FAILED",
              "Contre-passation de paie refusée (fail-closed) : réponse serveur invalide lors de la lecture des bulletins."
            );
          }
          if (recSnap.docs.length > MAX_REVERSAL_SCAN) {
            throw new FinopsException(
              "PAYROLL_REVERSAL_TRUNCATED",
              `Contre-passation refusée (fail-closed): plus de ${MAX_REVERSAL_SCAN} bulletins détectés pour ce cycle, complétude non démontrable.`
            );
          }
          records = recSnap.docs.map((d: any) => ({ id: d.id, ...d.data() } as PayrollRecord));
        } catch (recErr: any) {
          if (recErr instanceof FinopsException) throw recErr;
          throw new FinopsException(
            "PAYROLL_LOCK_CHECK_FAILED",
            `Contre-passation de paie refusée (fail-closed) lors de la lecture des bulletins: ${recErr?.message || "Erreur Firestore"}`
          );
        }

        for (const rec of records) {
          const recBiz = String(rec.business_id || (rec as any).businessId || "").trim();
          if (!recBiz || recBiz !== auth.businessId) {
            throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Bulletin d'un autre tenant détecté lors de la contre-passation.");
          }
        }

        // LOT R4-B7 (P1-9): Strictly query GL entries for THIS tenant & cycle only (never scan all tenant GLs)
        let ledgerTransactions: LedgerTransaction[] = [];
        try {
          const txCol = params.adminDb.collection("ledger_transactions");
          if (!txCol || typeof txCol.where !== "function") {
            throw new FinopsException(
              "PAYROLL_LOCK_CHECK_FAILED",
              "Contre-passation de paie refusée (fail-closed) : impossible d'interroger la collection serveur ledger_transactions."
            );
          }
          const byId = new Map<string, LedgerTransaction>();

          // 1) Deterministic payroll GL document IDs emitted by PayrollJournalBuilder (`tx_pay_${cycleId}_*`)
          // LOT R4-D (P1-3A): Exact 10 suffixes aligned 1:1 with PayrollJournalBuilder.ts
          const deterministicGlSuffixes = [
            "net",
            "ona",
            "ofatma",
            "other_taxes",
            "adv",
            "manual_deductions",
            "ona_employer",
            "ofatma_employer",
            "other_employer_taxes",
            "floor_subsidy",
          ];
          if (typeof txCol.doc === "function") {
            for (const suffix of deterministicGlSuffixes) {
              const docId = `tx_pay_${cycleId}_${suffix}`;
              const snap = await transaction.get(txCol.doc(docId));
              if (snap?.exists) {
                const data = { id: snap.id, ...(snap.data() || {}) } as any;
                const txBiz = String(data.business_id || data.businessId || "").trim();
                if (!txBiz || txBiz !== auth.businessId) {
                  throw new FinopsException(
                    "FORBIDDEN_TENANT_ACCESS",
                    `Écriture GL ${docId} hors périmètre tenant détectée lors de la contre-passation.`
                  );
                }
                byId.set(data.id, data as LedgerTransaction);
              }
            }
          }

          // 2) Scoped query by business_id + payroll_cycle_id (catches any non-standard cycle GL entries without scanning unrelated cycles)
          let cycleTxQuery: any = txCol
            .where("business_id", "==", auth.businessId)
            .where("payroll_cycle_id", "==", cycleId);
          if (typeof cycleTxQuery.limit === "function") cycleTxQuery = cycleTxQuery.limit(MAX_REVERSAL_SCAN + 1);
          const cycleTxSnap = await transaction.get(cycleTxQuery);
          if (cycleTxSnap && Array.isArray(cycleTxSnap.docs)) {
            if (cycleTxSnap.docs.length > MAX_REVERSAL_SCAN) {
              throw new FinopsException(
                "PAYROLL_REVERSAL_TRUNCATED",
                `Contre-passation refusée (fail-closed): plus de ${MAX_REVERSAL_SCAN} écritures GL détectées pour le cycle ${cycleId}.`
              );
            }
            for (const d of cycleTxSnap.docs) {
              const data = { id: d.id, ...(d.data() || {}) } as any;
              const txBiz = String(data.business_id || data.businessId || "").trim();
              if (!txBiz || txBiz !== auth.businessId) {
                throw new FinopsException("FORBIDDEN_TENANT_ACCESS", `Écriture GL ${data.id} hors tenant.`);
              }
              byId.set(data.id, data as LedgerTransaction);
            }
          }

          // 3) Scoped metadata.cycleId query for legacy GL docs lacking top-level payroll_cycle_id
          let metaTxQuery: any = txCol
            .where("business_id", "==", auth.businessId)
            .where("metadata.cycleId", "==", cycleId);
          if (typeof metaTxQuery.limit === "function") metaTxQuery = metaTxQuery.limit(MAX_REVERSAL_SCAN + 1);
          const metaTxSnap = await transaction.get(metaTxQuery);
          if (metaTxSnap && Array.isArray(metaTxSnap.docs)) {
            if (metaTxSnap.docs.length > MAX_REVERSAL_SCAN) {
              throw new FinopsException(
                "PAYROLL_REVERSAL_TRUNCATED",
                `Contre-passation refusée (fail-closed): plus de ${MAX_REVERSAL_SCAN} écritures GL metadata détectées pour le cycle ${cycleId}.`
              );
            }
            for (const d of metaTxSnap.docs) {
              const data = { id: d.id, ...(d.data() || {}) } as any;
              const txBiz = String(data.business_id || data.businessId || "").trim();
              if (!txBiz || txBiz !== auth.businessId) {
                throw new FinopsException("FORBIDDEN_TENANT_ACCESS", `Écriture GL ${data.id} hors tenant.`);
              }
              byId.set(data.id, data as LedgerTransaction);
            }
          }

          ledgerTransactions = Array.from(byId.values()).filter(
            (t: any) =>
              t.payrollCycleId === cycleId ||
              t.payroll_cycle_id === cycleId ||
              t.metadata?.cycleId === cycleId ||
              String(t.id || "").startsWith(`tx_pay_${cycleId}_`)
          );
        } catch (txErr: any) {
          if (txErr instanceof FinopsException) throw txErr;
          throw new FinopsException(
            "PAYROLL_LOCK_CHECK_FAILED",
            `Contre-passation de paie refusée (fail-closed) lors de la lecture GL: ${txErr?.message || "Erreur Firestore"}`
          );
        }

        // LOT R2-A3: Read active per-day period locks BEFORE any write so reversal releases them atomically
        const periodDayLocksToRelease: Array<{ lockId: string; ref: any }> = [];
        if (cycle.startDate && cycle.endDate) {
          const cycleCurrency = String((cycle as any).currency || "HTG").trim().toUpperCase();
          try {
            const days = enumeratePeriodDays(cycle.startDate, cycle.endDate);
            for (const day of days) {
              const lockId = buildPayrollPeriodDayLockId(auth.businessId, cycleCurrency, day);
              const lockRef = params.adminDb.collection("ledger_reference_locks").doc(lockId);
              const lockSnap = await transaction.get(lockRef);
              if (lockSnap?.exists) {
                const lockData = lockSnap.data() || {};
                if (lockData.status === "ACTIVE" && lockData.cycleId === cycle.id) {
                  periodDayLocksToRelease.push({ lockId, ref: lockRef });
                }
              }
            }
          } catch {
            // Legacy cycles with non-canonical dates have no canonical period day locks
          }
        }

        // LOT R4-B7 / R4-D (P1-3B): Strict pre-write Firestore 500-write transaction capacity guard (plafond sûr: 480)
        // Accurately detect disbursed/settled SEALED cycles (aligned with AccountingEngine.createPayrollReversalJournalEntry)
        // so Case B `SETTLEMENT_PRESERVED_PENDING_RECOVERY` counts `records.length` employee_receivables writes,
        // without treating an undisbursed SEALED cycle as disbursed or double-counting any write.
        const MAX_FIRESTORE_ATOMIC_REVERSAL_WRITES = 480;
        const hasSettlementGlTx = ledgerTransactions.some(
          (tx: any) =>
            !tx.isReversal &&
            !tx.is_reversal &&
            tx.type !== "REVERSAL" &&
            (tx.metadata?.component === "SALARY_SETTLEMENT" ||
              tx.category === "SETTLEMENT" ||
              tx.credit_account === "1010_BANK" ||
              tx.credit_account === "1000_CASH" ||
              tx.debit_account === "1010_BANK" ||
              tx.debit_account === "1000_CASH" ||
              tx.debitAccount === "1010_BANK" ||
              tx.creditAccount === "1010_BANK")
        );
        const isDisbursedOrSettled = Boolean(
          hasSettlementGlTx ||
            String((cycle as any).paymentStatus || "").trim().toUpperCase() === "PAID" ||
            String((cycle as any).settlementStatus || "").trim().toUpperCase() === "SETTLEMENT_PRESERVED_PENDING_RECOVERY" ||
            String((cycle as any).disbursementStatus || "").trim().toUpperCase() === "DISBURSED"
        );
        const estimatedTotalWrites =
          2 +
          records.length +
          ledgerTransactions.length +
          (isDisbursedOrSettled ? records.length : 0) +
          periodDayLocksToRelease.length +
          2;
        if (estimatedTotalWrites > MAX_FIRESTORE_ATOMIC_REVERSAL_WRITES) {
          throw new FinopsException(
            "PAYROLL_REVERSAL_TX_LIMIT_EXCEEDED",
            `La contre-passation atomique nécessite ${estimatedTotalWrites} écritures Firestore (plafond sûr: ${MAX_FIRESTORE_ATOMIC_REVERSAL_WRITES}, limite Firestore: 500).`
          );
        }

        return { cycleRef, cycle, records, ledgerTransactions, periodDayLocksToRelease };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const { cycleRef, cycle, records, ledgerTransactions, periodDayLocksToRelease } = reads;
        const actorName = (params.actor as any)?.name || params.actor?.email || auth.uid;
        const suffix = crypto.randomBytes(4).toString("hex");
        const reversalCycleId = `cyc_rev_${cycle.id.replace(/^cyc_/, "")}_${suffix}`;
        const reversalCycleName = `[CONTRE-PASSATION] ${cycle.cycleName || cycle.label || cycle.id}`;

        const reversalCycle: PayrollCycle = stripUndefined({
          ...cycle,
          id: reversalCycleId,
          business_id: auth.businessId,
          cycleName: reversalCycleName,
          label: reversalCycleName,
          status: "DRAFT",
          startDate: cycle.startDate,
          endDate: cycle.endDate,
          start_date: cycle.start_date || cycle.startDate,
          end_date: cycle.end_date || cycle.endDate,
          effectiveAccountingDate: serverIsoDate.split("T")[0],
          employeeIds: cycle.employeeIds || [],
          excludedEmployeeIds: cycle.excludedEmployeeIds || [],
          enableTaxes: (cycle as any).enableTaxes !== false,
          reversalOfCycleId: cycle.id,
          isReversed: false,
          created_at: serverIsoDate,
          updated_at: serverIsoDate,
          createdBy: auth.uid,
          generated_by: auth.uid,
          recordsCount: records.length
        } as any);

        const reversalRecords: PayrollRecord[] = records.map((r) => {
          const grossAmt = r.grossSalary || (r.gross_salary_cents ? r.gross_salary_cents / 100 : 0);
          const grossC = r.gross_salary_cents ?? Math.round(grossAmt * 100);
          const netAmt = r.netPaid || (r.net_salary_cents ? r.net_salary_cents / 100 : 0);
          const netC = r.net_salary_cents ?? Math.round(netAmt * 100);
          const baseAmt = r.baseSalary || (r.base_salary_cents ? r.base_salary_cents / 100 : 0);
          const baseC = r.base_salary_cents ?? Math.round(baseAmt * 100);
          const theoBaseC = r.theoretical_quincena_base_cents ?? baseC;
          const cnssAmt = r.cnssDeduction || (r.cnss_employee_cents ? r.cnss_employee_cents / 100 : 0);
          const cnssC = r.cnss_employee_cents ?? Math.round(cnssAmt * 100);
          const cnsAmt = r.cnsDeduction || (r.cns_employee_cents ? r.cns_employee_cents / 100 : 0);
          const cnsC = r.cns_employee_cents ?? Math.round(cnsAmt * 100);
          const taxAmt = (r as any).taxDeduction || ((r as any).tax_employee_cents ? (r as any).tax_employee_cents / 100 : 0);
          const taxC = (r as any).tax_employee_cents ?? Math.round(taxAmt * 100);
          const onaEmprAmt = (r as any).onaEmployer || (r.cnss_employer_cents ? r.cnss_employer_cents / 100 : 0);
          const onaEmprC = r.cnss_employer_cents ?? Math.round(onaEmprAmt * 100);
          const ofatmaEmprAmt = (r as any).ofatmaEmployer || (r.cns_employer_cents ? r.cns_employer_cents / 100 : 0);
          const ofatmaEmprC = r.cns_employer_cents ?? Math.round(ofatmaEmprAmt * 100);
          const empContribTot =
            r.employeeContributionsTotal ??
            ((r as any).employee_contributions_cents
              ? (r as any).employee_contributions_cents / 100
              : cnssAmt + cnsAmt + taxAmt);
          const emprContribTot =
            r.employerContributionsTotal ??
            ((r as any).employer_contributions_cents
              ? (r as any).employer_contributions_cents / 100
              : onaEmprAmt + ofatmaEmprAmt);
          const emprCostTot = r.employerPayrollCostTotal ?? grossAmt + emprContribTot;
          const advAmt = r.advancesTreated || r.advances || (r.debts_deduction_cents ? r.debts_deduction_cents / 100 : 0);
          const advC = r.debts_deduction_cents ?? Math.round(advAmt * 100);
          const penAmt = r.penalties || r.penalty || r.absencePenalties || (r.penalties_cents ? r.penalties_cents / 100 : 0);
          const penC = r.penalties_cents ?? Math.round(penAmt * 100);
          const primesAmt = r.primes || r.bonuses || r.bonusesAddition || (r.bonuses_cents ? r.bonuses_cents / 100 : 0);
          const primesC = r.bonuses_cents ?? Math.round(primesAmt * 100);
          const commAmt = r.commissions || (r.commission_cents ? r.commission_cents / 100 : 0);
          const commC = r.commission_cents ?? Math.round(commAmt * 100);
          const otAmt = r.overtimePayout || (r.overtime_cents ? r.overtime_cents / 100 : 0);
          const otC = r.overtime_cents ?? Math.round(otAmt * 100);
          const salesAmt = r.salesHtg || (r.sales_cents ? r.sales_cents / 100 : 0);
          const salesC = r.sales_cents ?? Math.round(salesAmt * 100);

          return {
            ...r,
            id: `rec_rev_${r.id}_${suffix}`,
            cycleId: reversalCycleId,
            payroll_cycle_id: reversalCycleId,
            business_id: auth.businessId,
            reversalOfPayrollRecordId: r.id,
            reversalOfRecordId: r.id,
            isReversal: true,
            grossSalary: -grossAmt,
            gross_salary_cents: -grossC,
            netPaid: -netAmt,
            net_salary_cents: -netC,
            baseSalary: -baseAmt,
            base_salary_cents: -baseC,
            theoretical_quincena_base_cents: -theoBaseC,
            cnssDeduction: -cnssAmt,
            cnss_employee_cents: -cnssC,
            cnsDeduction: -cnsAmt,
            cns_employee_cents: -cnsC,
            taxDeduction: -taxAmt,
            tax_employee_cents: -taxC,
            onaEmployer: -onaEmprAmt,
            cnss_employer_cents: -onaEmprC,
            ofatmaEmployer: -ofatmaEmprAmt,
            cns_employer_cents: -ofatmaEmprC,
            employer_tax_cents: -(onaEmprC + ofatmaEmprC),
            employer_deductions_cents: -Math.round(emprContribTot * 100),
            employer_contributions_cents: -Math.round(emprContribTot * 100),
            employeeContributionsTotal: -empContribTot,
            employerContributionsTotal: -emprContribTot,
            employerPayrollCostTotal: -emprCostTot,
            advancesTreated: -advAmt,
            advances: -advAmt,
            debts_deduction_cents: -advC,
            penalties: -penAmt,
            penalty: -penAmt,
            absencePenalties: -penAmt,
            penalties_cents: -penC,
            primes: -primesAmt,
            bonuses: -primesAmt,
            bonusesAddition: -primesAmt,
            bonuses_cents: -primesC,
            prime_cents: -primesC,
            commissions: -commAmt,
            commission_cents: -commC,
            overtimePayout: -otAmt,
            overtime_cents: -otC,
            salesHtg: -salesAmt,
            sales_cents: -salesC,
            workedHours: r.workedHours,
            worked_minutes: r.worked_minutes,
            overtimeHours: r.overtimeHours,
            commission_rate_used: r.commission_rate_used,
            status: "DRAFT" as any,
            notes: `Contre-passation du bulletin ${r.id} (Cycle scellé: ${cycle.id}). ${reason}`,
            created_at: serverIsoDate,
            updated_at: serverIsoDate
          };
        });

        const { transactions: reversalTransactions, journalEntry: reversalJournalEntry, settlementStatus } =
          AccountingEngine.createPayrollReversalJournalEntry(
            cycle,
            records,
            auth.businessId,
            { uid: auth.uid, name: actorName },
            reason,
            ledgerTransactions
          );

        if (reversalJournalEntry && reversalJournalEntry.isBalanced === false) {
          throw new FinopsException(
            "UNBALANCED_JOURNAL_ENTRY",
            `L'écriture de contre-passation paie ${reversalJournalEntry.id} est déséquilibrée.`
          );
        }

        const recoveryProposals: EmployeeReceivable[] = [];
        if (settlementStatus === "SETTLEMENT_PRESERVED_PENDING_RECOVERY") {
          for (const origRec of records) {
            const netAmt = origRec.netPaid || (origRec.net_salary_cents ? origRec.net_salary_cents / 100 : 0);
            if (netAmt > 0) {
              const revRec = reversalRecords.find(
                (r) => r.reversalOfPayrollRecordId === origRec.id || r.employeeId === origRec.employeeId
              );
              const proposal = EmployeeReceivableService.createProposal({
                businessId: auth.businessId,
                originalPayrollCycleId: cycle.id,
                originalPayrollRecordId: origRec.id,
                reversalCycleId,
                reversalPayrollRecordId: revRec?.id,
                employeeId: origRec.employeeId,
                employeeName: origRec.employeeName,
                recoverableAmount: netAmt,
                currency: (cycle.currency as any) === "USD" ? "USD" : "HTG",
                creator: { id: auth.uid, name: actorName, role: auth.role },
                notes: `Trop-perçu salarial suite à la contre-passation du cycle scellé ${cycle.id} (${cycle.cycleName || cycle.label}).`
              });
              recoveryProposals.push(proposal);
            }
          }
        }

        // Atomic writes inside single Firestore transaction
        const newCycleRef = params.adminDb.collection("payroll_cycles").doc(reversalCycleId);
        transaction.set(newCycleRef, stripUndefined({ ...reversalCycle, updated_at: serverIsoDate }), { merge: true });

        transaction.set(
          cycleRef,
          {
            isReversed: true,
            reversalCycleId,
            reversedAt: serverIsoDate,
            reversedBy: actorName,
            reversedByUid: auth.uid,
            reversalReason: reason,
            updated_at: serverIsoDate
          },
          { merge: true }
        );

        for (const rec of reversalRecords) {
          const recRef = params.adminDb.collection("payroll_records").doc(rec.id);
          transaction.set(recRef, stripUndefined({ ...rec, updated_at: serverIsoDate }), { merge: true });
        }

        const persistedGlTxs: LedgerTransaction[] = [];
        for (const tx of reversalTransactions) {
          const glPayload: LedgerTransaction = stripUndefined({
            ...tx,
            business_id: auth.businessId,
            businessId: auth.businessId,
            created_at: (tx as any).created_at || serverIsoDate,
            updated_at: serverIsoDate,
            created_by: auth.uid
          } as any);
          const txRef = params.adminDb.collection("ledger_transactions").doc(tx.id);
          transaction.set(txRef, glPayload, { merge: true });
          persistedGlTxs.push(glPayload);
        }

        for (const prop of recoveryProposals) {
          const propRef = params.adminDb.collection("employee_receivables").doc(prop.id);
          transaction.set(propRef, stripUndefined({ ...prop, updatedAt: serverIsoDate }), { merge: true });
        }

        // LOT R2-A3: Atomically release per-day period locks ONLY inside the committed reversal transaction
        for (const lock of periodDayLocksToRelease) {
          transaction.set(
            lock.ref,
            {
              status: "RELEASED",
              releasedBy: auth.uid,
              releasedAt: serverIsoDate,
              releaseReason: reason,
              reversalCycleId,
              updatedAt: serverIsoDate,
            },
            { merge: true }
          );
        }

        return {
          result: stripUndefined({
            reversalCycle,
            reversalRecords,
            reversalTransactions: persistedGlTxs,
            recoveryProposals
          }),
          audit: {
            action: "PAYROLL_CYCLE_REVERSED",
            referenceId: cycle.id,
            status: "SUCCESS",
            details: `Contre-passation atomique du cycle ${cycle.id} -> ${reversalCycleId} (${persistedGlTxs.length} écritures GL, ${recoveryProposals.length} propositions recouvrement)`,
            beforeState: { cycleId: cycle.id, status: "SEALED", isReversed: false },
            afterState: {
              originalCycleId: cycle.id,
              reversalCycleId,
              reversalRecordsCount: reversalRecords.length,
              reversalTransactionsCount: persistedGlTxs.length,
              recoveryProposalsCount: recoveryProposals.length
            }
          }
        };
      }
    });
    } catch (err: any) {
      const isQuota = isQuotaExceededError(err);
      FirestoreReadTelemetry.record({
        operation: "payroll.reverseCycleAdmin",
        endpoint: "/api/payroll/cycles/:cycleId/reverse",
        collection: "payroll_cycles",
        outcome: isQuota ? "QUOTA_ERROR" : "ERROR",
        firestoreQueries: 1,
        docsRead: 0,
        durationMs: Date.now() - started,
        isPayrollLock: true,
      });
      throw err;
    }

    ServerAttendanceService.invalidateServerPayrollLockCache(preAuth.businessId);
    FirestoreReadTelemetry.record({
      operation: "payroll.reverseCycleAdmin",
      endpoint: "/api/payroll/cycles/:cycleId/reverse",
      collection: "payroll_cycles",
      outcome: "FIRESTORE_READ",
      firestoreQueries: 1,
      docsRead: 1 + (execRes.result.reversalRecords?.length || 0),
      durationMs: Date.now() - started,
      isPayrollLock: true,
    });

    return {
      replayed: execRes.replayed,
      reversalCycle: execRes.result.reversalCycle,
      reversalRecords: execRes.result.reversalRecords,
      reversalTransactions: execRes.result.reversalTransactions,
      recoveryProposals: execRes.result.recoveryProposals
    };
  }
}
