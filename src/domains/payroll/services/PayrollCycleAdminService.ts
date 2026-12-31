import crypto from "crypto";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { PayrollCycle } from "../../../types";
import {
  authorizePayrollAction,
  validatePayrollPeriodRange,
  enumeratePeriodDays,
  buildPayrollPeriodDayLockId,
  createImmutablePolicySnapshot,
} from "./PayrollGovernanceEngine";
import { STATUTORY_TAX_RATES } from "../../../constants/finance";

const IDEMPOTENCY_COLLECTION = "idempotency_keys";
const MAX_PERIOD_CREATION_WRITES = 480;

function buildCycleCreateIdemDocId(businessId: string, actorUid: string, key: string): string {
  return crypto
    .createHash("sha256")
    .update(`PAYROLL_CYCLE_CREATE|${businessId}|${actorUid}|${key}`)
    .digest("hex");
}

function buildCyclePayloadHash(payload: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(payload).sort()) {
    sorted[k] = payload[k];
  }
  return crypto.createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

export class PayrollCycleAdminService {
  /**
   * LOT R2-A2: Server-authoritative atomic creation of a DRAFT payroll cycle with transactional
   * per-day period locks (`ledger_reference_locks/payroll_period_{biz}_{cur}_{date}`).
   */
  public static async createCycleWithAdmin(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    businessId: string;
    idempotencyKey?: string;
    body: Record<string, any>;
    nowIso?: string;
  }): Promise<{ replayed: boolean; cycle: PayrollCycle; lockIds: string[] }> {
    const body = params.body || {};
    const targetBusinessId = String(params.businessId || "").trim();
    if (!targetBusinessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId est requis pour créer un cycle de paie.");
    }

    const auth = authorizePayrollAction({
      actor: params.actor,
      action: "CREATE_CYCLE",
      targetBusinessId,
      payloadRole: body.role,
      payloadBusinessId: body.businessId ?? body.business_id,
    });

    const { startDate, endDate } = validatePayrollPeriodRange(body.startDate, body.endDate);
    const currency = String(body.currency || "HTG").trim().toUpperCase();
    if (currency !== "HTG" && currency !== "USD") {
      throw new FinopsException("INVALID_CURRENCY", `Devise de paie non supportée [${currency}].`);
    }

    const cycleName = String(body.cycleName || body.label || `Cycle ${startDate} - ${endDate}`).trim();
    const cycleId =
      typeof body.id === "string" && body.id.trim()
        ? body.id.trim()
        : `cyc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;

    const days = enumeratePeriodDays(startDate, endDate);
    if (days.length + 2 > MAX_PERIOD_CREATION_WRITES) {
      throw new FinopsException(
        "PAYROLL_TX_LIMIT_EXCEEDED",
        `Nombre d'écritures de verrous (${days.length + 2}) supérieur à la limite transactionnelle.`
      );
    }

    const rawIdemKey = typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim() : "";
    const hasIdemKey = rawIdemKey.length >= 8 && rawIdemKey.length <= 128;
    const idemDocId = hasIdemKey ? buildCycleCreateIdemDocId(auth.businessId, auth.uid, rawIdemKey) : "";
    const payloadHash = buildCyclePayloadHash({
      businessId: auth.businessId,
      startDate,
      endDate,
      currency,
      cycleName,
    });
    const nowIso = params.nowIso || new Date().toISOString();

    return params.adminDb.runTransaction(async (transaction: any) => {
      // 1. All reads before writes
      let idemRef: any = null;
      if (hasIdemKey) {
        idemRef = params.adminDb.collection(IDEMPOTENCY_COLLECTION).doc(idemDocId);
        const idemSnap = await transaction.get(idemRef);
        if (idemSnap?.exists) {
          const existing = idemSnap.data() || {};
          if (existing.payloadHash !== payloadHash) {
            throw new FinopsException(
              "IDEMPOTENCY_KEY_CONFLICT",
              "Clé d'idempotence déjà utilisée pour une création de cycle avec un payload différent."
            );
          }
          return {
            replayed: true,
            cycle: existing.response?.cycle,
            lockIds: existing.response?.lockIds || [],
          };
        }
      }

      const cycleRef = params.adminDb.collection("payroll_cycles").doc(cycleId);
      const existingCycleSnap = await transaction.get(cycleRef);
      if (existingCycleSnap?.exists) {
        throw new FinopsException(
          "DUPLICATE_CYCLE_ID",
          `Un cycle avec l'identifiant ${cycleId} existe déjà.`
        );
      }

      const lockEntries: Array<{ lockId: string; ref: any; date: string }> = [];
      for (const day of days) {
        const lockId = buildPayrollPeriodDayLockId(auth.businessId, currency, day);
        const ref = params.adminDb.collection("ledger_reference_locks").doc(lockId);
        const snap = await transaction.get(ref);
        if (snap?.exists) {
          const data = snap.data() || {};
          if (data.status === "ACTIVE" && data.cycleId && data.cycleId !== cycleId) {
            throw new FinopsException(
              "PAYROLL_PERIOD_OVERLAP",
              `Chevauchement de période détecté le ${day} (${currency}) avec le cycle actif ${data.cycleId}.`
            );
          }
        }
        lockEntries.push({ lockId, ref, date: day });
      }

      // 2. Atomic writes: cycle + per-day locks + idempotency key
      const rawPolicy = body.policySnapshot && typeof body.policySnapshot === "object" ? body.policySnapshot : {};
      const policySnapshot = createImmutablePolicySnapshot(
        {
          policyId: String(rawPolicy.policyId || body.policyId || "statutory_baseline").trim(),
          version: Number.isFinite(Number(rawPolicy.version ?? body.policyVersion)) ? Number(rawPolicy.version ?? body.policyVersion) : 1,
          effectiveFrom: String(rawPolicy.effectiveFrom || startDate).trim(),
          effectiveTo: rawPolicy.effectiveTo ?? null,
          onaEmployeeRate: typeof rawPolicy.onaEmployeeRate === "number" ? rawPolicy.onaEmployeeRate : STATUTORY_TAX_RATES.ONA.EMPLOYEE_RATE,
          onaEmployerRate: typeof rawPolicy.onaEmployerRate === "number" ? rawPolicy.onaEmployerRate : STATUTORY_TAX_RATES.ONA.EMPLOYER_RATE,
          ofatmaEmployeeRate: typeof rawPolicy.ofatmaEmployeeRate === "number" ? rawPolicy.ofatmaEmployeeRate : STATUTORY_TAX_RATES.OFATMA.EMPLOYEE_RATE,
          ofatmaEmployerRate: typeof rawPolicy.ofatmaEmployerRate === "number" ? rawPolicy.ofatmaEmployerRate : STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT,
        },
        nowIso
      );

      const newCycle: PayrollCycle = {
        id: cycleId,
        business_id: auth.businessId,
        cycleName,
        label: cycleName,
        startDate,
        endDate,
        currency: currency as any,
        status: "DRAFT",
        createdBy: auth.uid,
        generated_by: auth.uid,
        policySnapshot,
        ...(body.branchId ? { branchId: String(body.branchId).trim() } : {}),
        ...(body.frequency ? { frequency: body.frequency } : {}),
        created_at: nowIso,
        updated_at: nowIso,
      } as any;

      transaction.set(cycleRef, newCycle);

      for (const entry of lockEntries) {
        transaction.set(
          entry.ref,
          {
            id: entry.lockId,
            lockType: "PAYROLL_PERIOD_DAY",
            business_id: auth.businessId,
            currency,
            date: entry.date,
            cycleId,
            status: "ACTIVE",
            acquiredBy: auth.uid,
            acquiredAt: nowIso,
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      const lockIds = lockEntries.map((e) => e.lockId);
      if (idemRef) {
        transaction.set(idemRef, {
          key: rawIdemKey,
          operation: "PAYROLL_CYCLE_CREATE",
          business_id: auth.businessId,
          businessId: auth.businessId,
          actorUid: auth.uid,
          cycleId,
          payloadHash,
          status: "COMPLETED",
          response: { cycle: newCycle, lockIds },
          createdAt: nowIso,
        });
      }

      return { replayed: false, cycle: newCycle, lockIds };
    });
  }
}
