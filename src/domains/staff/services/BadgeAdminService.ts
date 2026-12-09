import crypto from "crypto";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinancialTransactionContext } from "../../accounting/security/FinancialTransactionContext";
import { ExtendedEmployeeBadge } from "../../../repositories/BadgeRepository";

const BADGE_WRITE_ROLES = new Set(["OWNER", "ADMIN", "MANAGER", "SUPER_ADMIN"]);
const BADGE_READ_ROLES = new Set([
  "OWNER",
  "ADMIN",
  "MANAGER",
  "ACCOUNTANT",
  "AUDITOR",
  "SUPER_ADMIN",
  "HEAD_TELLER",
  "MASTER_HEAD_TELLER"
]);

function generateSecureToken(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(16).toString("hex")}`;
}

function extractBranchId(record: Record<string, any> | null | undefined): string {
  if (!record) return "";
  const val = record.branchId ?? record.branch_id ?? "";
  return typeof val === "string" ? val.trim() : "";
}

function extractBusinessId(record: Record<string, any> | null | undefined): string {
  if (!record) return "";
  const val = record.business_id ?? record.businessId ?? "";
  return typeof val === "string" ? val.trim() : "";
}

function isBadgeExpired(badge: Record<string, any>): boolean {
  if (!badge?.expiresAt) return false;
  const ts = new Date(badge.expiresAt).getTime();
  return Number.isFinite(ts) && ts < Date.now();
}

export class BadgeAdminService {
  /**
   * Emits or rotates an employee QR/NFC badge inside an atomic Admin SDK transaction.
   * Reuses the exact qrPayload & signature contract validated by useQRScanner and ServerAttendanceService.
   */
  public static async generateOrGetBadge(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
  }): Promise<{ replayed: boolean; reused: boolean; badge: ExtendedEmployeeBadge }> {
    const { adminDb, actor, idempotencyKey, body } = params;
    const employeeId = String(body?.employeeId || body?.employee_id || "").trim();
    const targetBusinessId = String(body?.businessId || body?.business_id || "").trim();
    const forceRegenerate = Boolean(body?.forceRegenerate);
    const badgeType: "QR" | "NFC" =
      String(body?.type || "QR").trim().toUpperCase() === "NFC" ? "NFC" : "QR";

    if (!employeeId) {
      throw new FinopsException("MISSING_EMPLOYEE_ID", "employeeId is required.");
    }
    if (!targetBusinessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }

    const { replayed, result } = await FinancialTransactionContext.execute({
      adminDb,
      authorization: {
        actor,
        operation: "LEDGER_WRITE",
        targetBusinessId,
        targetBranchId: body?.branchId ? String(body.branchId).trim() : undefined
      },
      operationName: "STAFF_BADGE_GENERATE",
      idempotencyKey,
      requestPayload: {
        employeeId,
        businessId: targetBusinessId,
        forceRegenerate,
        type: badgeType
      },
      prepareReads: async (transaction, auth) => {
        if (!BADGE_WRITE_ROLES.has(auth.role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Role '${auth.role}' is not authorized to issue or regenerate employee badges.`
          );
        }

        const empRef = adminDb.collection("employees").doc(employeeId);
        const empSnap = await transaction.get(empRef);

        const activeBadgesQuery = adminDb
          .collection("employee_badges")
          .where("business_id", "==", auth.businessId)
          .where("employeeId", "==", employeeId)
          .where("status", "==", "ACTIVE");
        const activeBadgesSnap = await transaction.get(activeBadgesQuery);

        return {
          empSnap,
          activeBadgeDocs: activeBadgesSnap?.docs || []
        };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        if (!reads.empSnap?.exists) {
          throw new FinopsException(
            "TARGET_EMPLOYEE_NOT_FOUND",
            `Employee '${employeeId}' does not exist.`
          );
        }

        const empData = reads.empSnap.data() || {};
        const empBusinessId = extractBusinessId(empData);
        if (!empBusinessId || empBusinessId !== auth.businessId) {
          throw new FinopsException(
            "TENANT_ISOLATION_VIOLATION",
            "Target employee belongs to a different business."
          );
        }

        const empBranchId = extractBranchId(empData) || "BRANCH_DEFAULT";
        const actorBranchId = actor?.branch_id ? String(actor.branch_id).trim() : "";
        if (auth.role === "MANAGER") {
          if (!actorBranchId) {
            throw new FinopsException(
              "MISSING_BRANCH_SCOPE",
              "Manager must have an assigned branch to manage employee badges."
            );
          }
          if (empBranchId !== "BRANCH_DEFAULT" && empBranchId !== actorBranchId) {
            throw new FinopsException(
              "FORBIDDEN_BRANCH_ACCESS",
              "Manager cannot issue or regenerate badges for an employee in another branch."
            );
          }
        }

        const activeDocs = reads.activeBadgeDocs.filter((d: any) => {
          const data = d.data() || {};
          return String(data.status || "").toUpperCase() === "ACTIVE";
        });

        // Return existing valid ACTIVE badge if regeneration is not explicitly requested
        if (!forceRegenerate && activeDocs.length === 1) {
          const existing = { id: activeDocs[0].id, ...activeDocs[0].data() } as ExtendedEmployeeBadge;
          if (!isBadgeExpired(existing)) {
            return {
              result: { reused: true, badge: existing },
              audit: {
                action: "STAFF_BADGE_READ_ACTIVE",
                referenceId: existing.id,
                status: "SUCCESS",
                details: `Returned existing active badge ${existing.id} for employee ${employeeId}`,
                metadata: { employeeId, badgeId: existing.id, reused: true }
              }
            };
          }
        }

        // Atomic revocation of any existing ACTIVE badges (guarantees at most 1 ACTIVE badge)
        for (const docSnap of activeDocs) {
          const oldRef = adminDb.collection("employee_badges").doc(docSnap.id);
          transaction.set(
            oldRef,
            {
              ...docSnap.data(),
              status: "REVOKED",
              revokedAt: serverIsoDate,
              revokedBy: auth.uid,
              updatedAt: serverIsoDate
            },
            { merge: true }
          );
        }

        const badgeId = generateSecureToken("bdg");
        const signature = generateSecureToken("sig");
        const empRole = String(empData.role || "EMPLOYEE").trim();
        const departmentId = String(empData.departmentId || empData.department_id || "DEP_DEFAULT").trim();

        const qrPayloadObj = {
          employee_id: employeeId,
          business_id: auth.businessId,
          branch_id: empBranchId,
          role: empRole,
          signature
        };

        const expiresDate = new Date(serverIsoDate);
        expiresDate.setFullYear(expiresDate.getFullYear() + 1);

        const newBadge: ExtendedEmployeeBadge = {
          id: badgeId,
          employeeId,
          business_id: auth.businessId,
          branchId: empBranchId,
          departmentId,
          role: empRole,
          issuedAt: serverIsoDate,
          signature,
          qrPayload: JSON.stringify(qrPayloadObj),
          type: badgeType,
          tokenHash: signature,
          status: "ACTIVE",
          createdAt: serverIsoDate,
          expiresAt: expiresDate.toISOString(),
          generatedBy: auth.uid,
          lastUsedAt: null,
          securityVersion: 1,
          ...(body?.hardwareId ? { hardwareId: String(body.hardwareId) } : {}),
          ...(body?.serialNumber ? { serialNumber: String(body.serialNumber) } : {})
        };

        const newBadgeRef = adminDb.collection("employee_badges").doc(badgeId);
        transaction.set(newBadgeRef, newBadge, { merge: false });

        return {
          result: { reused: false, badge: newBadge },
          audit: {
            action: activeDocs.length > 0 ? "STAFF_BADGE_ROTATED" : "STAFF_BADGE_ISSUED",
            referenceId: badgeId,
            status: "SUCCESS",
            details: `${activeDocs.length > 0 ? "Rotated" : "Issued"} badge ${badgeId} for employee ${employeeId} (revoked ${activeDocs.length} prior active badge(s))`,
            metadata: {
              employeeId,
              badgeId,
              branchId: empBranchId,
              revokedCount: activeDocs.length,
              type: badgeType
            }
          }
        };
      }
    });

    return {
      replayed,
      reused: result.reused,
      badge: result.badge
    };
  }

  /**
   * Retrieves the current ACTIVE non-expired badge for an employee within tenant & branch scope.
   */
  public static async getActiveBadgeByEmployee(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    employeeId: string;
    businessId?: string;
  }): Promise<ExtendedEmployeeBadge | null> {
    const { adminDb, actor, employeeId } = params;
    if (!actor?.uid) {
      throw new FinopsException("UNAUTHENTICATED", "Authentication is required.");
    }
    const roleUpper = String(actor.role || "").toUpperCase();
    const businessId = String(params.businessId || actor.business_id || "").trim();

    if (!employeeId) {
      throw new FinopsException("MISSING_EMPLOYEE_ID", "employeeId is required.");
    }
    if (!businessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }
    if (!actor.isSuperAdmin && actor.business_id && actor.business_id !== businessId) {
      throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Cross-tenant badge lookup is forbidden.");
    }

    const empSnap = await adminDb.collection("employees").doc(employeeId).get();
    if (!empSnap.exists) {
      throw new FinopsException("TARGET_EMPLOYEE_NOT_FOUND", `Employee '${employeeId}' not found.`);
    }
    const empData = empSnap.data() || {};
    if (extractBusinessId(empData) !== businessId) {
      throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Employee belongs to another business.");
    }

    const isSelf =
      actor.uid === employeeId ||
      actor.uid === empData.firebase_uid ||
      actor.uid === empData.uid;

    if (!isSelf && !actor.isSuperAdmin && !BADGE_READ_ROLES.has(roleUpper)) {
      throw new FinopsException("FORBIDDEN_ROLE", `Role '${roleUpper}' cannot view employee badges.`);
    }

    if (roleUpper === "MANAGER" && !isSelf) {
      const empBranchId = extractBranchId(empData);
      if (empBranchId && actor.branch_id && empBranchId !== actor.branch_id) {
        throw new FinopsException("FORBIDDEN_BRANCH_ACCESS", "Cannot access badge outside assigned branch.");
      }
    }

    const snap = await adminDb
      .collection("employee_badges")
      .where("business_id", "==", businessId)
      .where("employeeId", "==", employeeId)
      .where("status", "==", "ACTIVE")
      .get();

    if (snap.empty) return null;
    const valid = snap.docs
      .map((d: any) => ({ id: d.id, ...d.data() } as ExtendedEmployeeBadge))
      .find((b: ExtendedEmployeeBadge) => b.status === "ACTIVE" && !isBadgeExpired(b));

    return valid || null;
  }

  /**
   * Revokes a badge atomically on the backend so it is immediately unusable for attendance scans.
   */
  public static async revokeBadge(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    idempotencyKey: string;
    badgeId: string;
    body: Record<string, any>;
  }): Promise<{ replayed: boolean; badge: ExtendedEmployeeBadge }> {
    const { adminDb, actor, idempotencyKey, badgeId, body } = params;
    const targetBusinessId = String(body?.businessId || body?.business_id || actor?.business_id || "").trim();

    if (!badgeId) {
      throw new FinopsException("MISSING_BADGE_ID", "badgeId is required.");
    }
    if (!targetBusinessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }

    const { replayed, result } = await FinancialTransactionContext.execute({
      adminDb,
      authorization: {
        actor,
        operation: "LEDGER_WRITE",
        targetBusinessId
      },
      operationName: "STAFF_BADGE_REVOKE",
      idempotencyKey,
      requestPayload: {
        badgeId,
        businessId: targetBusinessId
      },
      prepareReads: async (transaction, auth) => {
        if (!BADGE_WRITE_ROLES.has(auth.role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Role '${auth.role}' is not authorized to revoke employee badges.`
          );
        }
        const badgeRef = adminDb.collection("employee_badges").doc(badgeId);
        const badgeSnap = await transaction.get(badgeRef);
        return { badgeRef, badgeSnap };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        if (!reads.badgeSnap?.exists) {
          throw new FinopsException("BADGE_NOT_FOUND", `Badge '${badgeId}' does not exist.`);
        }
        const existing = { id: reads.badgeSnap.id, ...reads.badgeSnap.data() } as ExtendedEmployeeBadge;
        if (extractBusinessId(existing) !== auth.businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Badge belongs to another business.");
        }
        if (
          auth.role === "MANAGER" &&
          existing.branchId &&
          existing.branchId !== "BRANCH_DEFAULT" &&
          actor?.branch_id &&
          existing.branchId !== actor.branch_id
        ) {
          throw new FinopsException(
            "FORBIDDEN_BRANCH_ACCESS",
            "Manager cannot revoke a badge outside their assigned branch."
          );
        }

        const updated: ExtendedEmployeeBadge = {
          ...existing,
          status: "REVOKED",
          ...(body?.reason ? { revocationReason: String(body.reason).trim() } : {}),
          updatedAt: serverIsoDate
        } as ExtendedEmployeeBadge & { revokedAt?: string; revokedBy?: string };

        (updated as any).revokedAt = serverIsoDate;
        (updated as any).revokedBy = auth.uid;

        transaction.set(reads.badgeRef, updated, { merge: false });

        return {
          result: { badge: updated },
          audit: {
            action: "STAFF_BADGE_REVOKED",
            referenceId: badgeId,
            status: "SUCCESS",
            details: `Badge ${badgeId} for employee ${existing.employeeId} revoked`,
            metadata: {
              badgeId,
              employeeId: existing.employeeId,
              branchId: existing.branchId
            }
          }
        };
      }
    });

    return {
      replayed,
      badge: result.badge
    };
  }
}
