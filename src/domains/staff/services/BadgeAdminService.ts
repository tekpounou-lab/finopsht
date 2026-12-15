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

const INACTIVE_EMPLOYEE_STATUSES = new Set([
  "INACTIVE",
  "SUSPENDED",
  "TERMINATED",
  "ARCHIVED",
  "DISABLED",
  "REVOKED"
]);

export function computeQrPayloadHash(qrPayload: string): string {
  return crypto.createHash("sha256").update(qrPayload.trim(), "utf8").digest("hex");
}

const MIN_BADGE_HMAC_SECRET_BYTES = 32;
const MIN_BADGE_HMAC_HEX_CHARS = 64;
const MIN_BADGE_HMAC_DISTINCT_CHARS = 8;
const BADGE_NONCE_PATTERN = /^[0-9a-f]{32,64}$/i;
const PLACEHOLDER_SECRET_PATTERN =
  /^(changeme|placeholder|replace[_-]?me|default[_-]?secret|your[_-]?secret|dummy|example)/i;

/**
 * Resolves and validates the dedicated server-side BADGE_HMAC_SECRET.
 *
 * Security policy (Gate 13B):
 * - Dedicated variable only: NEVER falls back to SESSION_SECRET, CSRF_SECRET, or FORENSIC_HMAC_SECRET_V2.
 * - Fail-closed: NEVER generates an ephemeral in-memory secret.
 * - Cryptographic format: UTF-8 string passed directly to crypto.createHmac("sha256", secret).
 * - Entropy floor: at least 32 bytes of real cryptographic entropy
 *   (>= 32 UTF-8 bytes, >= 64 chars if pure hex, >= 32 decoded bytes if padded base64,
 *    >= 8 distinct characters, no whitespace, no placeholder patterns).
 * - Never logs or exposes any secret value in error messages.
 */
export function getBadgeHmacSecret(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}
): string {
  const raw = typeof env.BADGE_HMAC_SECRET === "string" ? env.BADGE_HMAC_SECRET.trim() : "";

  if (!raw) {
    throw new FinopsException(
      "BADGE_HMAC_SECRET_MISSING",
      "Configuration de sécurité badge manquante : BADGE_HMAC_SECRET requis côté serveur."
    );
  }

  if (/\s/.test(raw) || PLACEHOLDER_SECRET_PATTERN.test(raw)) {
    throw new FinopsException(
      "BADGE_HMAC_SECRET_INVALID",
      "Configuration de sécurité badge invalide : BADGE_HMAC_SECRET ne respecte pas les exigences cryptographiques."
    );
  }

  const utf8Bytes = Buffer.byteLength(raw, "utf8");
  if (utf8Bytes < MIN_BADGE_HMAC_SECRET_BYTES) {
    throw new FinopsException(
      "BADGE_HMAC_SECRET_INVALID",
      "Configuration de sécurité badge invalide : BADGE_HMAC_SECRET doit contenir au moins 32 octets d'entropie."
    );
  }

  if (/^[0-9a-fA-F]+$/.test(raw) && raw.length < MIN_BADGE_HMAC_HEX_CHARS) {
    throw new FinopsException(
      "BADGE_HMAC_SECRET_INVALID",
      "Configuration de sécurité badge invalide : une clé hexadécimale BADGE_HMAC_SECRET doit contenir au moins 64 caractères (32 octets)."
    );
  }

  if (/^[A-Za-z0-9+/]+={1,2}$/.test(raw)) {
    const decodedLen = Buffer.from(raw, "base64").length;
    if (decodedLen < MIN_BADGE_HMAC_SECRET_BYTES) {
      throw new FinopsException(
        "BADGE_HMAC_SECRET_INVALID",
        "Configuration de sécurité badge invalide : une clé Base64 BADGE_HMAC_SECRET doit décoder au moins 32 octets."
      );
    }
  }

  if (new Set(raw).size < MIN_BADGE_HMAC_DISTINCT_CHARS) {
    throw new FinopsException(
      "BADGE_HMAC_SECRET_INVALID",
      "Configuration de sécurité badge invalide : entropie insuffisante pour BADGE_HMAC_SECRET."
    );
  }

  return raw;
}

export function isValidBadgeNonce(nonce: unknown): boolean {
  return typeof nonce === "string" && BADGE_NONCE_PATTERN.test(nonce.trim());
}

export interface BadgeHmacInput {
  badgeId: string;
  employeeId: string;
  businessId: string;
  branchId: string;
  role: string;
  nonce: string;
  issuedAt: string;
}

export function computeBadgeHmacSignature(input: BadgeHmacInput): string {
  const canonical = [
    "FINOPS_BADGE_V2",
    input.badgeId.trim(),
    input.employeeId.trim(),
    input.businessId.trim(),
    input.branchId.trim(),
    input.role.trim().toUpperCase(),
    input.nonce.trim(),
    input.issuedAt.trim()
  ].join("|");
  const digest = crypto
    .createHmac("sha256", getBadgeHmacSecret())
    .update(canonical, "utf8")
    .digest("hex");
  return `hmac_${digest}`;
}

export function verifyBadgeHmacSignature(
  badge: Record<string, any>,
  candidateSignature: string
): boolean {
  const trimmed = String(candidateSignature || "").trim();
  if (!trimmed) return false;

  const storedSig = String(badge.signature || "").trim();
  const storedTokenHash = String(badge.tokenHash || "").trim();
  const secVersion = Number(badge.securityVersion || 1);

  if (secVersion >= 2) {
    if (!isValidBadgeNonce(badge.nonce)) {
      return false;
    }
    const issuedAt = typeof badge.issuedAt === "string" ? badge.issuedAt.trim() : "";
    if (!issuedAt || !Number.isFinite(new Date(issuedAt).getTime())) {
      return false;
    }

    const expected = computeBadgeHmacSignature({
      badgeId: String(badge.id || badge.badge_id || ""),
      employeeId: String(badge.employeeId || badge.employee_id || ""),
      businessId: extractBusinessId(badge),
      branchId: String(badge.branchId || badge.branch_id || "BRANCH_DEFAULT"),
      role: String(badge.role || "EMPLOYEE"),
      nonce: String(badge.nonce).trim(),
      issuedAt
    });
    const a = Buffer.from(trimmed, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Legacy securityVersion 1 compatibility (timing-safe comparison against stored signature/tokenHash)
  const candidates = [storedSig, storedTokenHash].filter(Boolean);
  for (const ref of candidates) {
    const a = Buffer.from(trimmed, "utf8");
    const b = Buffer.from(ref, "utf8");
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }
  return false;
}

function isEmployeeInactive(empData: Record<string, any> | null | undefined): boolean {
  if (!empData) return true;
  if (empData.active === false || empData.isActive === false) return true;
  const status = String(empData.status || "").trim().toUpperCase();
  return Boolean(status && INACTIVE_EMPLOYEE_STATUSES.has(status));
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
   * Lifecycle:
   * - Default (`initialStatus = "ACTIVE"`): atomically generates and activates a cryptographically signed badge
   *   with SHA-256 `qrPayloadHash` and revokes any prior active, pending, or legacy status-less badges.
   * - Explicit (`initialStatus = "PENDING"`): creates a pending badge that cannot be used for attendance
   *   until explicitly activated via `activateBadge()` (`PENDING -> ACTIVE -> REVOKED`).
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
    const rawInitialStatus = String(body?.initialStatus || "ACTIVE").trim().toUpperCase();
    const initialStatus: "PENDING" | "ACTIVE" =
      rawInitialStatus === "PENDING" ? "PENDING" : "ACTIVE";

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
        type: badgeType,
        initialStatus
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

        // Read ALL badges for this employee in this tenant so legacy status-less and PENDING badges
        // are deterministically cleaned up / revoked on rotation.
        const allBadgesQuery = adminDb
          .collection("employee_badges")
          .where("business_id", "==", auth.businessId)
          .where("employeeId", "==", employeeId);
        const allBadgesSnap = await transaction.get(allBadgesQuery);

        return {
          empRef,
          empSnap,
          allBadgeDocs: allBadgesSnap?.docs || []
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

        if (isEmployeeInactive(empData)) {
          throw new FinopsException(
            "TARGET_EMPLOYEE_INACTIVE",
            `Employee '${employeeId}' is inactive and cannot receive a badge.`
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

        const nonRevokedDocs = reads.allBadgeDocs.filter((d: any) => {
          const data = d.data() || {};
          return String(data.status || "").trim().toUpperCase() !== "REVOKED";
        });

        const activeDocs = nonRevokedDocs.filter((d: any) => {
          const data = d.data() || {};
          return String(data.status || "").trim().toUpperCase() === "ACTIVE";
        });

        // Return existing valid ACTIVE badge if regeneration is not explicitly requested
        // and there are no stale/legacy non-revoked duplicates.
        if (
          !forceRegenerate &&
          initialStatus === "ACTIVE" &&
          activeDocs.length === 1 &&
          nonRevokedDocs.length === 1
        ) {
          const existing = { id: activeDocs[0].id, ...activeDocs[0].data() } as ExtendedEmployeeBadge;
          if (!isBadgeExpired(existing) && existing.signature && existing.qrPayload) {
            const ensuredHash = existing.qrPayloadHash || computeQrPayloadHash(existing.qrPayload);
            const normalizedExisting: ExtendedEmployeeBadge = {
              ...existing,
              qrPayloadHash: ensuredHash
            };
            if (!existing.qrPayloadHash) {
              const existingRef = adminDb.collection("employee_badges").doc(existing.id);
              transaction.set(
                existingRef,
                { qrPayloadHash: ensuredHash, updatedAt: serverIsoDate },
                { merge: true }
              );
            }
            if (empData.badgeId !== existing.id || empData.qr_status !== "ACTIVE") {
              transaction.set(
                reads.empRef,
                { badgeId: existing.id, qr_status: "ACTIVE", updatedAt: serverIsoDate },
                { merge: true }
              );
            }
            return {
              result: { reused: true, badge: normalizedExisting },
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

        // Atomic revocation of any existing non-revoked badges (ACTIVE, PENDING, or legacy status-less)
        // Guarantees at most 1 non-revoked badge per employee.
        for (const docSnap of nonRevokedDocs) {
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
        const nonce = crypto.randomBytes(16).toString("hex");
        const empRole = String(empData.role || "EMPLOYEE").trim();
        const departmentId = String(empData.departmentId || empData.department_id || "DEP_DEFAULT").trim();
        const empFirebaseUid = String(empData.firebase_uid || empData.uid || empData.userId || "").trim();
        const empEmail = String(empData.email || "").trim().toLowerCase();

        const signature = computeBadgeHmacSignature({
          badgeId,
          employeeId,
          businessId: auth.businessId,
          branchId: empBranchId,
          role: empRole,
          nonce,
          issuedAt: serverIsoDate
        });

        const qrPayloadObj = {
          badge_id: badgeId,
          employee_id: employeeId,
          business_id: auth.businessId,
          branch_id: empBranchId,
          role: empRole,
          nonce,
          v: 2,
          signature
        };
        const qrPayload = JSON.stringify(qrPayloadObj);
        const qrPayloadHash = computeQrPayloadHash(qrPayload);
        const tokenHash = crypto.createHash("sha256").update(signature, "utf8").digest("hex");

        const expiresDate = new Date(serverIsoDate);
        expiresDate.setFullYear(expiresDate.getFullYear() + 1);

        const newBadge: ExtendedEmployeeBadge = {
          id: badgeId,
          employeeId,
          business_id: auth.businessId,
          branchId: empBranchId,
          departmentId,
          role: empRole,
          ...(empFirebaseUid ? { firebase_uid: empFirebaseUid, employee_uid: empFirebaseUid } : {}),
          ...(empEmail ? { employee_email: empEmail } : {}),
          issuedAt: serverIsoDate,
          nonce,
          signatureAlgorithm: "HMAC-SHA256",
          signature,
          qrPayload,
          qrPayloadHash,
          type: badgeType,
          tokenHash,
          status: initialStatus,
          createdAt: serverIsoDate,
          expiresAt: expiresDate.toISOString(),
          generatedBy: auth.uid,
          activatedAt: initialStatus === "ACTIVE" ? serverIsoDate : null,
          activatedBy: initialStatus === "ACTIVE" ? auth.uid : null,
          lastUsedAt: null,
          securityVersion: 2,
          ...(body?.hardwareId ? { hardwareId: String(body.hardwareId) } : {}),
          ...(body?.serialNumber ? { serialNumber: String(body.serialNumber) } : {})
        };

        const newBadgeRef = adminDb.collection("employee_badges").doc(badgeId);
        transaction.set(newBadgeRef, newBadge, { merge: false });

        // Keep employee badge pointer and qr_status consistent in the same atomic transaction
        transaction.set(
          reads.empRef,
          {
            badgeId,
            qr_status: initialStatus,
            updatedAt: serverIsoDate
          },
          { merge: true }
        );

        return {
          result: { reused: false, badge: newBadge },
          audit: {
            action: nonRevokedDocs.length > 0 ? "STAFF_BADGE_ROTATED" : "STAFF_BADGE_ISSUED",
            referenceId: badgeId,
            status: "SUCCESS",
            details: `${nonRevokedDocs.length > 0 ? "Rotated" : "Issued"} ${initialStatus} badge ${badgeId} for employee ${employeeId} (revoked ${nonRevokedDocs.length} prior badge(s))`,
            metadata: {
              employeeId,
              badgeId,
              branchId: empBranchId,
              status: initialStatus,
              revokedCount: nonRevokedDocs.length,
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
   * Explicitly activates a PENDING employee badge (`PENDING -> ACTIVE`).
   * Enforces RBAC, tenant/branch scope, active employee status, and rejects REVOKED or EXPIRED badges.
   */
  public static async activateBadge(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    idempotencyKey: string;
    badgeId: string;
    body?: Record<string, any>;
  }): Promise<{ replayed: boolean; activated: boolean; badge: ExtendedEmployeeBadge }> {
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
      operationName: "STAFF_BADGE_ACTIVATE",
      idempotencyKey,
      requestPayload: {
        badgeId,
        businessId: targetBusinessId
      },
      prepareReads: async (transaction, auth) => {
        if (!BADGE_WRITE_ROLES.has(auth.role)) {
          throw new FinopsException(
            "FORBIDDEN_ROLE",
            `Role '${auth.role}' is not authorized to activate employee badges.`
          );
        }

        const badgeRef = adminDb.collection("employee_badges").doc(badgeId);
        const badgeSnap = await transaction.get(badgeRef);
        if (!badgeSnap?.exists) {
          return { badgeRef, badgeSnap, empRef: null, empSnap: null, siblingBadgeDocs: [] };
        }

        const badgeData = badgeSnap.data() || {};
        const empId = String(badgeData.employeeId || "").trim();
        let empRef: any = null;
        let empSnap: any = null;
        let siblingBadgeDocs: any[] = [];

        if (empId) {
          empRef = adminDb.collection("employees").doc(empId);
          empSnap = await transaction.get(empRef);
          const siblingQuery = adminDb
            .collection("employee_badges")
            .where("business_id", "==", auth.businessId)
            .where("employeeId", "==", empId);
          const siblingSnap = await transaction.get(siblingQuery);
          siblingBadgeDocs = siblingSnap?.docs || [];
        }

        return { badgeRef, badgeSnap, empRef, empSnap, siblingBadgeDocs };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        if (!reads.badgeSnap?.exists) {
          throw new FinopsException("BADGE_NOT_FOUND", `Badge '${badgeId}' does not exist.`);
        }

        const existing = { id: reads.badgeSnap.id, ...reads.badgeSnap.data() } as ExtendedEmployeeBadge;
        if (extractBusinessId(existing) !== auth.businessId) {
          throw new FinopsException("TENANT_ISOLATION_VIOLATION", "Badge belongs to another business.");
        }

        if (!reads.empSnap?.exists) {
          throw new FinopsException(
            "TARGET_EMPLOYEE_NOT_FOUND",
            `Employee '${existing.employeeId}' does not exist.`
          );
        }

        const empData = reads.empSnap.data() || {};
        if (extractBusinessId(empData) !== auth.businessId) {
          throw new FinopsException(
            "TENANT_ISOLATION_VIOLATION",
            "Target employee belongs to a different business."
          );
        }

        if (isEmployeeInactive(empData)) {
          throw new FinopsException(
            "TARGET_EMPLOYEE_INACTIVE",
            `Employee '${existing.employeeId}' is inactive and cannot have an active badge.`
          );
        }

        const empBranchId = extractBranchId(empData) || existing.branchId || "BRANCH_DEFAULT";
        const actorBranchId = actor?.branch_id ? String(actor.branch_id).trim() : "";
        if (auth.role === "MANAGER") {
          if (!actorBranchId) {
            throw new FinopsException(
              "MISSING_BRANCH_SCOPE",
              "Manager must have an assigned branch to activate employee badges."
            );
          }
          if (empBranchId !== "BRANCH_DEFAULT" && empBranchId !== actorBranchId) {
            throw new FinopsException(
              "FORBIDDEN_BRANCH_ACCESS",
              "Manager cannot activate a badge outside their assigned branch."
            );
          }
        }

        const currentStatus = String(existing.status || "").trim().toUpperCase();
        if (currentStatus === "REVOKED") {
          throw new FinopsException(
            "BADGE_REVOKED_IMMUTABLE",
            "A revoked badge cannot be reactivated. Issue a new badge instead."
          );
        }

        if (isBadgeExpired(existing)) {
          throw new FinopsException(
            "BADGE_EXPIRED",
            "An expired badge cannot be activated. Issue a new badge instead."
          );
        }

        if (!existing.signature || !existing.qrPayload) {
          throw new FinopsException(
            "BADGE_INVALID_STATE_TRANSITION",
            "Badge lacks valid cryptographic signature or QR payload and must be regenerated."
          );
        }

        const qrPayloadHash = existing.qrPayloadHash || computeQrPayloadHash(existing.qrPayload);

        if (currentStatus === "ACTIVE") {
          const normalizedExisting: ExtendedEmployeeBadge = {
            ...existing,
            qrPayloadHash
          };
          return {
            result: { activated: false, badge: normalizedExisting },
            audit: {
              action: "STAFF_BADGE_ACTIVATE_NOOP",
              referenceId: badgeId,
              status: "SUCCESS",
              details: `Badge ${badgeId} for employee ${existing.employeeId} is already ACTIVE`,
              metadata: { badgeId, employeeId: existing.employeeId }
            }
          };
        }

        if (currentStatus !== "PENDING") {
          throw new FinopsException(
            "BADGE_INVALID_STATE_TRANSITION",
            `Badge '${badgeId}' cannot be activated from status '${currentStatus || "UNKNOWN"}'.`
          );
        }

        // Revoke any other non-revoked badges for this employee to guarantee single active badge
        let revokedSiblings = 0;
        for (const docSnap of reads.siblingBadgeDocs) {
          if (docSnap.id === badgeId) continue;
          const siblingData = docSnap.data() || {};
          if (String(siblingData.status || "").trim().toUpperCase() === "REVOKED") continue;
          const siblingRef = adminDb.collection("employee_badges").doc(docSnap.id);
          transaction.set(
            siblingRef,
            {
              ...siblingData,
              status: "REVOKED",
              revokedAt: serverIsoDate,
              revokedBy: auth.uid,
              updatedAt: serverIsoDate
            },
            { merge: true }
          );
          revokedSiblings += 1;
        }

        const updated: ExtendedEmployeeBadge = {
          ...existing,
          status: "ACTIVE",
          qrPayloadHash,
          activatedAt: serverIsoDate,
          activatedBy: auth.uid,
          updatedAt: serverIsoDate
        };

        transaction.set(reads.badgeRef, updated, { merge: false });
        if (reads.empRef) {
          transaction.set(
            reads.empRef,
            {
              badgeId,
              qr_status: "ACTIVE",
              updatedAt: serverIsoDate
            },
            { merge: true }
          );
        }

        return {
          result: { activated: true, badge: updated },
          audit: {
            action: "STAFF_BADGE_ACTIVATED",
            referenceId: badgeId,
            status: "SUCCESS",
            details: `Activated badge ${badgeId} for employee ${existing.employeeId} (revoked ${revokedSiblings} sibling badge(s))`,
            metadata: {
              badgeId,
              employeeId: existing.employeeId,
              branchId: empBranchId,
              revokedSiblings
            }
          }
        };
      }
    });

    return {
      replayed,
      activated: result.activated,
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
   * Retrieves both the active badge (if any) and the latest badge record (including PENDING / REVOKED / EXPIRED)
   * so the employee workspace can display accurate badge lifecycle status without exposing colleagues' badges.
   */
  public static async getBadgeStatusByEmployee(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    employeeId: string;
    businessId?: string;
  }): Promise<{ badge: ExtendedEmployeeBadge | null; latestBadge: ExtendedEmployeeBadge | null; effectiveStatus: "ACTIVE" | "PENDING" | "REVOKED" | "EXPIRED" | "NONE" }> {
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
      .get();

    if (snap.empty) {
      return { badge: null, latestBadge: null, effectiveStatus: "NONE" };
    }

    const allBadges = snap.docs
      .map((d: any) => ({ id: d.id, ...d.data() } as ExtendedEmployeeBadge))
      .sort((a: ExtendedEmployeeBadge, b: ExtendedEmployeeBadge) => {
        const ta = new Date(a.updatedAt || a.createdAt || a.issuedAt || 0).getTime();
        const tb = new Date(b.updatedAt || b.createdAt || b.issuedAt || 0).getTime();
        return tb - ta;
      });

    const active = allBadges.find(
      (b: ExtendedEmployeeBadge) =>
        String(b.status || "").toUpperCase() === "ACTIVE" && !isBadgeExpired(b)
    ) || null;

    if (active) {
      return { badge: active, latestBadge: active, effectiveStatus: "ACTIVE" };
    }

    const latest = allBadges[0] || null;
    if (!latest) {
      return { badge: null, latestBadge: null, effectiveStatus: "NONE" };
    }
    const statusUpper = String(latest.status || "").toUpperCase();
    if (statusUpper === "PENDING") {
      return { badge: null, latestBadge: latest, effectiveStatus: "PENDING" };
    }
    if (statusUpper === "REVOKED" || statusUpper === "SUSPENDED") {
      return { badge: null, latestBadge: latest, effectiveStatus: "REVOKED" };
    }
    if (isBadgeExpired(latest)) {
      return { badge: null, latestBadge: latest, effectiveStatus: "EXPIRED" };
    }
    return { badge: null, latestBadge: latest, effectiveStatus: "NONE" };
  }

  /**
   * Server-side cryptographic verification of a scanned badge payload (for kiosk/attendance validation)
   * without requiring client downloads of colleagues' badges.
   */
  public static async verifyBadgePayload(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    badgeId: string;
    signature: string;
    businessId?: string;
    qrPayload?: string;
  }): Promise<{
    valid: boolean;
    reason?: string;
    badgeId?: string;
    employeeId?: string;
    branchId?: string;
    status?: string;
    securityVersion?: number;
  }> {
    const { adminDb, actor, badgeId, signature, qrPayload } = params;
    if (!actor?.uid) {
      throw new FinopsException("UNAUTHENTICATED", "Authentication is required.");
    }
    const businessId = String(params.businessId || actor.business_id || "").trim();
    if (!businessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }
    if (!actor.isSuperAdmin && actor.business_id && actor.business_id !== businessId) {
      throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Cross-tenant badge verification is forbidden.");
    }

    const trimmedBadgeId = String(badgeId || "").trim();
    const trimmedSig = String(signature || "").trim();
    if (!trimmedBadgeId || !trimmedSig) {
      return { valid: false, reason: "BADGE_CREDENTIALS_MISSING" };
    }

    const badgeSnap = await adminDb.collection("employee_badges").doc(trimmedBadgeId).get();
    if (!badgeSnap.exists) {
      return { valid: false, reason: "BADGE_NOT_FOUND" };
    }
    const badgeData = { id: badgeSnap.id, ...badgeSnap.data() } as Record<string, any>;
    if (extractBusinessId(badgeData) !== businessId) {
      return { valid: false, reason: "BADGE_TENANT_MISMATCH" };
    }
    const statusUpper = String(badgeData.status || "").trim().toUpperCase();
    if (statusUpper !== "ACTIVE") {
      return { valid: false, reason: `BADGE_${statusUpper || "INACTIVE"}`, status: statusUpper };
    }
    if (isBadgeExpired(badgeData)) {
      return { valid: false, reason: "BADGE_EXPIRED", status: "EXPIRED" };
    }
    if (!verifyBadgeHmacSignature(badgeData, trimmedSig)) {
      return { valid: false, reason: "BADGE_SIGNATURE_INVALID" };
    }
    if (qrPayload && badgeData.qrPayloadHash) {
      const candidateHash = computeQrPayloadHash(qrPayload);
      if (candidateHash !== badgeData.qrPayloadHash) {
        return { valid: false, reason: "BADGE_PAYLOAD_HASH_MISMATCH" };
      }
    }
    return {
      valid: true,
      badgeId: badgeSnap.id,
      employeeId: String(badgeData.employeeId || ""),
      branchId: String(badgeData.branchId || ""),
      status: "ACTIVE",
      securityVersion: Number(badgeData.securityVersion || 1)
    };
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
        let empRef: any = null;
        let empSnap: any = null;
        if (badgeSnap?.exists && badgeSnap.data()?.employeeId) {
          empRef = adminDb.collection("employees").doc(String(badgeSnap.data().employeeId));
          empSnap = await transaction.get(empRef);
        }
        return { badgeRef, badgeSnap, empRef, empSnap };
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
          revokedAt: serverIsoDate,
          revokedBy: auth.uid,
          updatedAt: serverIsoDate
        };

        transaction.set(reads.badgeRef, updated, { merge: false });

        if (reads.empRef && reads.empSnap?.exists && reads.empSnap.data()?.badgeId === badgeId) {
          transaction.set(
            reads.empRef,
            {
              qr_status: "REVOKED",
              updatedAt: serverIsoDate
            },
            { merge: true }
          );
        }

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
