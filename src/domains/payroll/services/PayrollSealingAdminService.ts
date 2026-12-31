import crypto from "crypto";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { BackendAuthorizationService } from "../../accounting/security/BackendAuthorizationService";
import { FinancialTransactionContext } from "../../accounting/security/FinancialTransactionContext";
import { buildReferenceLockDocId } from "../../accounting/services/LedgerAdminService";
import { createPayrollJournalEntry } from "../../../services/accounting/PayrollJournalBuilder";
import { verifyRecordSealIntegrity } from "./PayrollIntegrityEngine";
import {
  AUTHORITATIVE_SNAPSHOT_COLLECTION,
  AuthoritativePayrollSnapshot,
  AuthoritativeTaxPolicySnapshot,
  buildAuthoritativeSnapshotId,
  resolveCanonicalCents,
  resolveCanonicalTaxPolicySnapshot,
  verifyAuthoritativeSnapshotForSealing,
} from "./PayrollSnapshotAdminService";
import {
  authorizePayrollAction,
  canRolePerformPayrollAction,
  validatePayrollPeriodRange,
  createImmutablePolicySnapshot,
  enumeratePeriodDays,
  buildPayrollPeriodDayLockId,
} from "./PayrollGovernanceEngine";
import { STATUTORY_TAX_RATES } from "../../../constants/finance";
import { hasPermission } from "../../../permissions/role.permissions";
import { PayrollCycle, PayrollRecord, LedgerTransaction } from "../../../types";
import { ServerAttendanceService } from "../../attendance/ServerAttendanceService";
import { FirestoreReadTelemetry } from "../../../services/observability/FirestoreReadTelemetry";
import { isQuotaExceededError } from "../../../utils/resilientFirestore";

// LOT R2-A4: Firestore hard limit = 500 writes/transaction.
// Worst-case atomic seal writes: 1 (cycle) + 2*N (records+payslips) + 2*G (GL+refLocks, ~20) + D (period day locks, <=95) + 2 (idem+audit).
// 1 + 300 + 20 + 95 + 2 = 418 <= 480 < 500 -> MAX_ATOMIC_PAYROLL_SEAL_RECORDS = 150 guarantees atomic safety.
export const MAX_ATOMIC_PAYROLL_SEAL_RECORDS = 150;
export const MAX_FIRESTORE_ATOMIC_SEAL_WRITES = 480;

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

export interface SealPayrollCycleParams {
  adminDb: any;
  actor: AuthenticatedUser | null | undefined;
  actorStatus?: string;
  cycleId: string;
  idempotencyKey: string;
  body: Record<string, any>;
  nowMs?: number;
}

export interface SealPayrollCycleResult {
  replayed: boolean;
  cycle: PayrollCycle;
  payslipsCount: number;
  ledgerTransactions: LedgerTransaction[];
  sealSignature: string;
}

export class PayrollSealingAdminService {
  /**
   * P0-2.12: Backend-owned atomic sealing of a payroll cycle inside a single Firestore transaction.
   * Covers: payroll_cycles, payslips, payroll_records, ledger_transactions, ledger_reference_locks,
   * idempotency_keys, and forensic_logs (HMAC V2).
   */
  public static async sealPayrollCycle(
    params: SealPayrollCycleParams
  ): Promise<SealPayrollCycleResult> {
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

    const preAuth = BackendAuthorizationService.authorize({
      actor: params.actor,
      actorStatus: params.actorStatus,
      operation: "LEDGER_WRITE",
      targetBusinessId,
      targetBranchId,
      claimedRole: body.role,
      claimedBusinessId: body.business_id ?? body.businessId
    });

    // P0-A3: Authoritative server-side RBAC check via PAYROLL_RBAC_MATRIX (no implicit SUPER_ADMIN ordinary seal)
    if (preAuth.uid !== "SYSTEM" && !canRolePerformPayrollAction(preAuth.role, "SEAL")) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle [${preAuth.role}] n'est pas autorisé à sceller un cycle de paie (matrice PAYROLL_RBAC_MATRIX).`
      );
    }

    const started = Date.now();
    let execRes: any;
    try {
      execRes = await FinancialTransactionContext.execute<
      {
        cycleRef: any;
        cycle: PayrollCycle;
        records: PayrollRecord[];
        glTransactions: LedgerTransaction[];
        lockDocs: Array<{ lockId: string; ref: any }>;
        periodDayLocks: Array<{ lockId: string; ref: any; date: string; currency: string }>;
        authoritativeSnapshot: AuthoritativePayrollSnapshot;
        verifiedTaxPolicy: AuthoritativeTaxPolicySnapshot;
        deterministicPayslipIds: Map<string, string>;
        totalGross: number;
        totalNet: number;
      },
      Omit<SealPayrollCycleResult, "replayed">
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        actorStatus: params.actorStatus,
        operation: "LEDGER_WRITE",
        targetBusinessId: preAuth.businessId,
        targetBranchId,
        claimedRole: body.role,
        claimedBusinessId: body.business_id ?? body.businessId
      },
      operationName: "PAYROLL_CYCLE_SEAL",
      idempotencyKey: params.idempotencyKey || `payroll_seal_${cycleId}`,
      requestPayload: { cycleId, businessId: preAuth.businessId },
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
            operation: "LEDGER_WRITE",
            targetBusinessId: auth.businessId,
            targetBranchId: docBranch
          });
        }

        const statusUpper = String(cycle.status || "").trim().toUpperCase();
        if (statusUpper === "SEALED" || statusUpper === "PAID") {
          throw new FinopsException(
            "CYCLE_ALREADY_SEALED",
            `Le cycle de paie "${cycle.cycleName || cycle.label || cycle.id}" est déjà scellé (${statusUpper}) et immuable.`
          );
        }
        if (statusUpper === "CANCELLED" || cycle.isReversed || (cycle as any).reversalCycleId) {
          throw new FinopsException(
            "CYCLE_CANCELLED_OR_REVERSED",
            `Le cycle de paie ${cycle.id} est annulé ou contrepassé et ne peut pas être scellé.`
          );
        }

        if (!cycle.startDate || !cycle.endDate) {
          throw new FinopsException(
            "INVALID_PAYROLL_PERIOD",
            "La période de paie (startDate / endDate) du cycle est invalide ou manquante."
          );
        }
        validatePayrollPeriodRange(cycle.startDate, cycle.endDate);

        const cycleCurrency = String((cycle as any).currency || "HTG").trim().toUpperCase();
        if (cycleCurrency !== "HTG" && cycleCurrency !== "USD") {
          throw new FinopsException(
            "INVALID_CURRENCY",
            `Devise de paie non supportée [${cycleCurrency}]. Seules HTG et USD sont acceptées.`
          );
        }

        // P0-A / P0-B / P0-A3: Authoritative server-side RBAC + Maker-Checker via PayrollGovernanceEngine
        const initiatorIds = Array.from(
          new Set(
            [
              (cycle as any).createdBy,
              cycle.generated_by,
              (cycle as any).calculatedBy
            ]
              .map((v) => (typeof v === "string" ? v.trim() : ""))
              .filter(Boolean)
          )
        );
        if (auth.uid !== "SYSTEM") {
          authorizePayrollAction({
            actor: {
              uid: auth.uid,
              role: auth.role,
              business_id: auth.businessId,
              isSuperAdmin: auth.isSuperAdmin,
            } as any,
            action: "SEAL",
            targetBusinessId: auth.businessId,
            cycleInitiatorIds: initiatorIds,
            payloadRole: body.role,
            payloadBusinessId: body.business_id ?? body.businessId,
            emergencyOverrideReason: body.emergencyOverrideReason,
          });
        }

        // P0-A: Always load payroll_records from authoritative server Firestore inside the same transaction.
        // Never trust or fall back to client-supplied body.records.
        let records: PayrollRecord[] = [];
        try {
          const recCol = params.adminDb.collection("payroll_records");
          if (!recCol || typeof recCol.where !== "function") {
            throw new FinopsException(
              "PAYROLL_LOCK_CHECK_FAILED",
              "Scellement de paie refusé (fail-closed) : impossible d'interroger la collection serveur payroll_records."
            );
          }
          let recQuery: any = recCol.where("payroll_cycle_id", "==", cycleId);
          if (typeof recQuery.limit === "function") {
            recQuery = recQuery.limit(MAX_ATOMIC_PAYROLL_SEAL_RECORDS + 1);
          }
          const recSnap = await transaction.get(recQuery);
          if (!recSnap || !Array.isArray(recSnap.docs)) {
            throw new FinopsException(
              "PAYROLL_LOCK_CHECK_FAILED",
              "Scellement de paie refusé (fail-closed) : réponse serveur invalide lors de la lecture des bulletins."
            );
          }
          records = recSnap.docs.map((d: any) => ({ id: d.id, ...d.data() } as PayrollRecord));
        } catch (recErr: any) {
          if (recErr instanceof FinopsException) throw recErr;
          throw new FinopsException(
            "PAYROLL_LOCK_CHECK_FAILED",
            `Scellement de paie refusé (fail-closed) lors de la lecture des bulletins: ${recErr?.message || "Erreur Firestore"}`
          );
        }

        if (records.length === 0) {
          throw new FinopsException(
            "EMPTY_PAYROLL_RECORDS",
            "Aucun bulletin de paie valide associé à ce cycle en base serveur pour le scellement."
          );
        }

        if (records.length > MAX_ATOMIC_PAYROLL_SEAL_RECORDS) {
          throw new FinopsException(
            "PAYROLL_TX_LIMIT_EXCEEDED",
            `Ce cycle contient ${records.length} bulletins, dépassant la limite atomique Firestore (${MAX_ATOMIC_PAYROLL_SEAL_RECORDS}).`
          );
        }

        let totalGrossCents = 0;
        let totalNetCents = 0;
        const seenEmployeeIds = new Set<string>();
        const deterministicPayslipIds = new Map<string, string>();
        for (const r of records) {
          const recBiz = String(r.business_id || (r as any).businessId || "").trim();
          if (!recBiz || recBiz !== auth.businessId) {
            throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Bulletin d'un autre tenant ou sans business_id détecté.");
          }
          const recCycleId = String((r as any).payroll_cycle_id || r.cycleId || "").trim();
          if (!recCycleId || recCycleId !== cycleId) {
            throw new FinopsException(
              "INVALID_PAYROLL_RECORD_CYCLE",
              `Le bulletin ${r.id} n'est pas rattaché au cycle ${cycleId}.`
            );
          }
          // LOT R4-B3 (P1-R4A-3): Strictly validate employeeId & build deterministic payslip ID (never trust rec.payslipId)
          const empId = String(r.employeeId || (r as any).employee_id || "").trim();
          if (!empId || empId.includes("/") || empId.includes("..")) {
            throw new FinopsException(
              "INVALID_EMPLOYEE_ID",
              `Identifiant employé invalide sur le bulletin ${r.id}.`
            );
          }
          if (seenEmployeeIds.has(empId)) {
            throw new FinopsException(
              "DUPLICATE_PAYSLIP_EMPLOYEE",
              `Doublon de bulletin détecté pour l'employé ${empId} dans le cycle ${cycleId}.`
            );
          }
          seenEmployeeIds.add(empId);
          const deterministicPsId = `ps_${cycle.id}_${empId}`;
          deterministicPayslipIds.set(r.id, deterministicPsId);

          const recStatus = String(r.status || "").trim().toUpperCase();
          if (recStatus === "SEALED" || recStatus === "PAID" || recStatus === "CANCELLED") {
            throw new FinopsException(
              "INVALID_RECORD_STATUS",
              `Le bulletin ${r.id} possède un statut incompatible avec le scellement (${recStatus}).`
            );
          }
          const recCurrency = String((r as any).currency || cycleCurrency).trim().toUpperCase();
          if (recCurrency !== cycleCurrency) {
            throw new FinopsException(
              "CURRENCY_MISMATCH",
              `Devise incompatible sur le bulletin ${r.id} (${recCurrency} vs ${cycleCurrency}).`
            );
          }
          // LOT R4-B2 (P1-R4A-2): Unified canonical cents-first normalization with alias conflict rejection
          const grossCents = resolveCanonicalCents(
            r.gross_salary_cents,
            r.grossSalary,
            `record[${r.id}].gross`,
            { allowNegative: false }
          );
          const netCents = resolveCanonicalCents(
            r.net_salary_cents,
            r.netPaid,
            `record[${r.id}].net`,
            { allowNegative: false }
          );
          // LOT 02B1-C: Server-side anti-tampering verification (blocks inflated net_salary_cents / forged floorSubsidyCents)
          verifyRecordSealIntegrity(r, cycle);
          totalGrossCents += grossCents;
          totalNetCents += netCents;
        }
        const totalGross = totalGrossCents / 100;
        const totalNet = totalNetCents / 100;

        // LOT R4-B1 (P1-R4A-1): Validate authoritative cycle.policySnapshot BEFORE GL & sealing (never infer from records[0])
        const verifiedTaxPolicy = resolveCanonicalTaxPolicySnapshot(cycle as any, records);

        // LOT R4-B3: Pre-read deterministic payslip targets to prevent cross-tenant/cross-cycle overwrites
        for (const r of records) {
          const psId = deterministicPayslipIds.get(r.id)!;
          const psRef = params.adminDb.collection("payslips").doc(psId);
          const psSnap = await transaction.get(psRef);
          if (psSnap && psSnap.exists) {
            const existingPs = psSnap.data() || {};
            const existingBiz = String(existingPs.business_id || existingPs.businessId || "").trim();
            const existingCycle = String(existingPs.payroll_cycle_id || existingPs.cycleId || "").trim();
            const existingEmp = String(existingPs.employeeId || existingPs.employee_id || "").trim();
            const empId = String(r.employeeId || (r as any).employee_id || "").trim();
            if (
              (existingBiz && existingBiz !== auth.businessId) ||
              (existingCycle && existingCycle !== cycle.id) ||
              (existingEmp && existingEmp !== empId)
            ) {
              throw new FinopsException(
                "PAYSLIP_TENANT_OR_CYCLE_CONFLICT",
                `Conflit d'appartenance sur le bulletin déterministe ${psId}.`
              );
            }
          }
        }

        const actorName = (params.actor as any)?.name || params.actor?.email || auth.uid;
        // P0-E: SEALED is accrual recognition ONLY (credits 2100_PAYROLL_CLEARING, never 1010_BANK).
        const { transactions: glTransactions, journalEntry } = createPayrollJournalEntry(
          cycle,
          records,
          auth.businessId,
          { uid: auth.uid, name: actorName },
          { isAccrualOnly: true, settlementAccount: "2100_PAYROLL_CLEARING" }
        );

        if (journalEntry && journalEntry.isBalanced === false) {
          throw new FinopsException(
            "UNBALANCED_JOURNAL_ENTRY",
            `L'écriture comptable de paie ${journalEntry.id} est déséquilibrée.`
          );
        }

        for (const tx of glTransactions) {
          const amt = Number(tx.amount ?? 0);
          if (!Number.isFinite(amt) || amt <= 0) {
            throw new FinopsException("INVALID_GL_AMOUNT", `Montant GL invalide sur ${tx.id}.`);
          }
          if (!tx.debit_account || !tx.credit_account) {
            throw new FinopsException("INVALID_GL_ACCOUNTS", `Comptes débit/crédit manquants sur ${tx.id}.`);
          }
        }

        // Check unique reference locks BEFORE any write
        const lockDocs: Array<{ lockId: string; ref: any }> = [];
        for (const tx of glTransactions) {
          const refKey = String((tx as any).businessReference || tx.id).trim();
          const lockId = buildReferenceLockDocId(auth.businessId, "PAYROLL_SEAL", refKey);
          const lockRef = params.adminDb.collection("ledger_reference_locks").doc(lockId);
          const lockSnap = await transaction.get(lockRef);
          if (lockSnap && lockSnap.exists) {
            throw new FinopsException(
              "DUPLICATE_BUSINESS_REFERENCE",
              `Référence comptable de paie déjà scellée [${refKey}].`
            );
          }
          lockDocs.push({ lockId, ref: lockRef });
        }

        // P0-A3: Transactional per-day period overlap lock check BEFORE any write
        const periodDays = enumeratePeriodDays(cycle.startDate, cycle.endDate);
        const periodDayLocks: Array<{ lockId: string; ref: any; date: string; currency: string }> = [];
        for (const day of periodDays) {
          const dayLockId = buildPayrollPeriodDayLockId(auth.businessId, cycleCurrency, day);
          const dayLockRef = params.adminDb.collection("ledger_reference_locks").doc(dayLockId);
          const dayLockSnap = await transaction.get(dayLockRef);
          if (dayLockSnap && dayLockSnap.exists) {
            const lockData = dayLockSnap.data() || {};
            if (lockData.status === "ACTIVE" && lockData.cycleId && lockData.cycleId !== cycle.id) {
              throw new FinopsException(
                "PAYROLL_PERIOD_OVERLAP",
                `Chevauchement de période détecté le ${day} (${cycleCurrency}) avec le cycle actif ${lockData.cycleId}.`
              );
            }
          }
          periodDayLocks.push({ lockId: dayLockId, ref: dayLockRef, date: day, currency: cycleCurrency });
        }

        // LOT R3-D / R4-A3 / R4-A4: Read and verify server-authoritative immutable snapshot
        // exclusively from `payroll_authoritative_snapshots` BEFORE any write (fail-closed)
        const expectedSnapId = buildAuthoritativeSnapshotId(auth.businessId, cycle.id);
        const snapRef = params.adminDb.collection(AUTHORITATIVE_SNAPSHOT_COLLECTION).doc(expectedSnapId);
        const snapDoc = await transaction.get(snapRef);
        const authoritativeSnapshot = verifyAuthoritativeSnapshotForSealing({
          snapshot: snapDoc?.exists ? { id: snapDoc.id, ...(snapDoc.data() || {}) } : null,
          businessId: auth.businessId,
          cycle,
          records,
          expectedSnapshotId: params.body?.expectedAuthoritativeSnapshotId,
          expectedSnapshotHash: params.body?.expectedAuthoritativeSnapshotHash,
        });

        // LOT R2-A4: Dynamic Firestore 500-write transaction guard (fail-closed, never split atomically)
        const estimatedTotalWrites =
          1 + records.length * 2 + glTransactions.length * 2 + periodDayLocks.length + 2;
        if (estimatedTotalWrites > MAX_FIRESTORE_ATOMIC_SEAL_WRITES) {
          throw new FinopsException(
            "PAYROLL_TX_LIMIT_EXCEEDED",
            `Le scellement atomique nécessite ${estimatedTotalWrites} écritures Firestore (plafond sûr: ${MAX_FIRESTORE_ATOMIC_SEAL_WRITES}, limite Firestore: 500). Réduisez la taille du cycle ou la durée de période.`
          );
        }

        return {
          cycleRef,
          cycle,
          records,
          glTransactions,
          lockDocs,
          periodDayLocks,
          authoritativeSnapshot,
          verifiedTaxPolicy,
          deterministicPayslipIds,
          totalGross,
          totalNet
        };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const {
          cycleRef,
          cycle,
          records,
          glTransactions,
          lockDocs,
          periodDayLocks,
          authoritativeSnapshot,
          verifiedTaxPolicy,
          deterministicPayslipIds,
          totalGross,
          totalNet
        } = reads;
        const actorName = (params.actor as any)?.name || params.actor?.email || auth.uid;
        const sealSignature = crypto
          .createHash("sha256")
          .update(`${auth.businessId}:${cycle.id}:${records.length}:${totalGross}:${totalNet}:${serverIsoDate}`)
          .digest("hex");

        // LOT R4-B1 (P1-R4A-1): Authoritative immutable policySnapshot built strictly from verified cycle.policySnapshot
        const policySnapshot = createImmutablePolicySnapshot(
          {
            policyId: verifiedTaxPolicy.policyId,
            version: verifiedTaxPolicy.version,
            effectiveFrom: verifiedTaxPolicy.effectiveFrom || cycle.startDate,
            effectiveTo: verifiedTaxPolicy.effectiveTo,
            onaEmployeeRate: verifiedTaxPolicy.onaEmployeeRate,
            onaEmployerRate: verifiedTaxPolicy.onaEmployerRate,
            ofatmaEmployeeRate: verifiedTaxPolicy.ofatmaEmployeeRate,
            ofatmaEmployerRate: verifiedTaxPolicy.ofatmaEmployerRate,
          },
          serverIsoDate
        );

        const sealedCycle: PayrollCycle = stripUndefined({
          ...cycle,
          business_id: auth.businessId,
          status: "SEALED",
          sealSignature,
          sealedAt: serverIsoDate,
          sealedBy: actorName,
          sealedByUid: auth.uid,
          authoritativeSnapshotId: authoritativeSnapshot.id,
          authoritativeSnapshotHash: authoritativeSnapshot.integrityHash,
          policySnapshot,
          updated_at: serverIsoDate
        } as any);

        // 1. Update payroll_cycles
        transaction.set(cycleRef, sealedCycle, { merge: true });

        // 2. Persist payslips & payroll_records as SEALED (LOT R4-B3: deterministic psId, full controlled write without merge:true)
        for (const rec of records) {
          const psId = deterministicPayslipIds.get(rec.id)!;
          const sealedRec = stripUndefined({
            ...rec,
            business_id: auth.businessId,
            businessId: auth.businessId,
            payroll_cycle_id: cycle.id,
            cycleId: cycle.id,
            payslipId: psId,
            status: "SEALED",
            hashSignature: rec.hashSignature || sealSignature,
            updated_at: serverIsoDate
          });
          const recRef = params.adminDb.collection("payroll_records").doc(rec.id);
          transaction.set(recRef, sealedRec, { merge: true });

          const payslipRef = params.adminDb.collection("payslips").doc(psId);
          transaction.set(payslipRef, { ...sealedRec, id: psId });
        }

        // 3. Persist balanced GL entries & reference locks
        const persistedGlTxs: LedgerTransaction[] = [];
        for (let i = 0; i < glTransactions.length; i++) {
          const tx = glTransactions[i];
          const glPayload: LedgerTransaction = stripUndefined({
            ...tx,
            business_id: auth.businessId,
            businessId: auth.businessId,
            payroll_cycle_id: cycle.id,
            payrollCycleId: cycle.id,
            date: cycle.effectiveAccountingDate || cycle.endDate || tx.date,
            status: "POSTED",
            isImmutable: true,
            created_at: (tx as any).created_at || serverIsoDate,
            created_by: auth.uid,
            updatedAt: serverIsoDate
          } as any);
          const txRef = params.adminDb.collection("ledger_transactions").doc(tx.id);
          transaction.set(txRef, glPayload, { merge: true });
          persistedGlTxs.push(glPayload);

          const lock = lockDocs[i];
          transaction.set(lock.ref, {
            id: lock.lockId,
            business_id: auth.businessId,
            cycle_id: cycle.id,
            ledger_transaction_id: tx.id,
            created_at: serverIsoDate,
            created_by: auth.uid
          });
        }

        // 4. Persist transactional per-day period locks (P0-A3)
        for (const dayLock of periodDayLocks) {
          transaction.set(
            dayLock.ref,
            {
              id: dayLock.lockId,
              lockType: "PAYROLL_PERIOD_DAY",
              business_id: auth.businessId,
              currency: dayLock.currency,
              date: dayLock.date,
              cycleId: cycle.id,
              status: "ACTIVE",
              acquiredBy: auth.uid,
              acquiredAt: serverIsoDate,
              updatedAt: serverIsoDate,
            },
            { merge: true }
          );
        }

        return {
          result: stripUndefined({
            cycle: sealedCycle,
            payslipsCount: records.length,
            ledgerTransactions: persistedGlTxs,
            sealSignature
          }),
          audit: {
            action: "PAYROLL_CYCLE_SEALED",
            referenceId: cycle.id,
            status: "SUCCESS",
            details: `Scellement atomique du cycle ${cycle.id} (${records.length} bulletins, ${persistedGlTxs.length} écritures GL, Brut=${totalGross}, Net=${totalNet})`,
            beforeState: { status: cycle.status },
            afterState: {
              status: "SEALED",
              sealSignature,
              payslipsCount: records.length,
              glTransactionIds: persistedGlTxs.map((t) => t.id),
              totalGross,
              totalNet
            }
          }
        };
      }
    });
    } catch (err: any) {
      const isQuota = isQuotaExceededError(err);
      FirestoreReadTelemetry.record({
        operation: "payroll.sealCycleAdmin",
        endpoint: "/api/payroll/cycles/:cycleId/seal",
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
      operation: "payroll.sealCycleAdmin",
      endpoint: "/api/payroll/cycles/:cycleId/seal",
      collection: "payroll_cycles",
      outcome: "FIRESTORE_READ",
      firestoreQueries: 1,
      docsRead: 1 + (execRes.result.payslipsCount || 0),
      durationMs: Date.now() - started,
      isPayrollLock: true,
    });

    return {
      replayed: execRes.replayed,
      cycle: execRes.result.cycle,
      payslipsCount: execRes.result.payslipsCount,
      ledgerTransactions: execRes.result.ledgerTransactions,
      sealSignature: execRes.result.sealSignature
    };
  }
}
