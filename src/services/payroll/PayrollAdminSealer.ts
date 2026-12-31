import type { Firestore } from "firebase-admin/firestore";
import { PayrollCycle, PayrollRecord } from "../../types";
import { FinopsException } from "../../modules/runtime/FinopsException";
import { PayrollSealingAdminService } from "../../domains/payroll/services/PayrollSealingAdminService";

/**
 * LOT R2-B1 / R2-B2: Unified authoritative payroll sealing entry point.
 * Eliminates the legacy duplicate `db.batch()` path and delegates 100% to
 * `PayrollSealingAdminService.sealPayrollCycle` (single Firestore transaction,
 * PAYROLL_RBAC_MATRIX, Maker-Checker, server records reload, verifyRecordSealIntegrity,
 * per-day period locks, GL reference locks, payroll_records -> SEALED, 2100_PAYROLL_CLEARING).
 * Technical `SYSTEM` workers are strictly forbidden from bypassing human approver identity.
 */
export async function sealPayrollCycleWithAdmin(
  cycle: PayrollCycle,
  _records: PayrollRecord[],
  businessId: string,
  options: {
    currentUser?: { name: string; id: string; role?: string; email?: string };
    firestoreAdmin: Firestore;
    idempotencyKey?: string;
    expectedAuthoritativeSnapshotId?: string;
    expectedAuthoritativeSnapshotHash?: string;
  }
): Promise<void> {
  if (!businessId) {
    throw new FinopsException(
      "MISSING_BUSINESS_ID",
      "Multi-Tenancy Violation: business_id is required for sealing payroll cycle."
    );
  }

  const actorId = typeof options.currentUser?.id === "string" ? options.currentUser.id.trim() : "";
  const actorRole = typeof options.currentUser?.role === "string" ? options.currentUser.role.trim().toUpperCase() : "";
  if (!actorId || !actorRole || actorId === "SYSTEM" || actorRole === "SYSTEM") {
    throw new FinopsException(
      "FORBIDDEN_SYSTEM_SEAL_BYPASS",
      "Le scellement de paie requiert une identité d'approbateur humain vérifiée (le rôle technique SYSTEM est interdit)."
    );
  }

  await PayrollSealingAdminService.sealPayrollCycle({
    adminDb: options.firestoreAdmin,
    actor: {
      uid: actorId,
      email: options.currentUser?.email || "",
      name: options.currentUser?.name || actorId,
      role: actorRole,
      business_id: businessId,
      branch_id: (cycle as any).branchId || (cycle as any).branch_id,
      accountStatus: "ACTIVE",
      isSuperAdmin: actorRole === "SUPER_ADMIN",
    } as any,
    cycleId: cycle.id,
    idempotencyKey: options.idempotencyKey || `payroll_seal_admin_${cycle.id}_${actorId}`,
    body: {
      businessId,
      branchId: (cycle as any).branchId || (cycle as any).branch_id,
      ...(options.expectedAuthoritativeSnapshotId
        ? { expectedAuthoritativeSnapshotId: options.expectedAuthoritativeSnapshotId }
        : {}),
      ...(options.expectedAuthoritativeSnapshotHash
        ? { expectedAuthoritativeSnapshotHash: options.expectedAuthoritativeSnapshotHash }
        : {}),
    },
  });
}
