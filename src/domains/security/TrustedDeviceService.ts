import crypto from "crypto";
import type { Request } from "express";
import { getAdminFirestore } from "../../lib/firebaseAdmin";
import type { AuthenticatedUser } from "../../modules/workflow/approval/serverAuthMiddleware";
import { parseCookieHeader } from "./UniqueSessionService";

/**
 * FINOPS ERP — FTDS GATE 25C-1: TRUSTED DEVICE SERVICE
 *
 * Admin-SDK-only authoritative device identity, user-device bindings,
 * max-2 operational quota enforcement (serialized via quota sentinel doc),
 * atomic single-use first-OWNER bootstrap, Maker-Checker approval workflow,
 * time-bounded revocable delegations, and forensic audit logging.
 *
 * - Raw `ftdd_` secrets are NEVER persisted in Firestore, logs, or localStorage.
 * - Only SHA-256 hex digests are stored and compared via `crypto.timingSafeEqual`.
 * - Shared physical devices share ONE `trusted_devices/{deviceId}` document while
 *   each user keeps an independent `user_device_bindings/{businessId}_{uid}_{deviceId}`.
 */

export const TRUSTED_DEVICES_COLLECTION = "trusted_devices";
export const USER_DEVICE_BINDINGS_COLLECTION = "user_device_bindings";
export const USER_DEVICE_QUOTA_COLLECTION = "user_device_quota";
export const DEVICE_DELEGATIONS_COLLECTION = "device_delegations";
export const TENANT_DEVICE_BOOTSTRAP_COLLECTION = "tenant_device_bootstrap";

export const DEVICE_COOKIE_NAME = "finops_device_token";
export const DEVICE_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60; // 1 year
export const MAX_OPERATIONAL_DEVICES_PER_USER = 2;
export const DEFAULT_REAUTH_MAX_AGE_SECONDS = 300; // 5 minutes
export const DEFAULT_DELEGATION_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days max

export type TrustedDeviceStatus = "ACTIVE" | "REVOKED";
export type DeviceBindingStatus = "PENDING" | "APPROVED" | "REJECTED" | "REVOKED";
export type DeviceBindingScope = "PERSONAL_ONLY" | "OPERATIONAL";

export interface TrustedDeviceDocument {
  deviceId: string;
  tokenHash: string;
  label: string;
  userAgentHint: string | null;
  status: TrustedDeviceStatus;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string | null;
  revokedByUid?: string | null;
}

export interface UserDeviceBindingDocument {
  bindingId: string;
  business_id: string;
  uid: string;
  deviceId: string;
  branchId: string | null;
  roleAtRequest: string;
  label: string;
  status: DeviceBindingStatus;
  scope: DeviceBindingScope;
  bootstrap?: boolean;
  requestedAt: string;
  decidedByUid?: string | null;
  decidedByRole?: string | null;
  decidedAt?: string | null;
  rejectReason?: string | null;
  version: number;
}

export const DELEGATION_ALLOWED_PERMISSIONS = [
  "LIST_PENDING",
  "APPROVE_DEVICE",
  "REJECT_DEVICE",
  "REVOKE_DEVICE"
] as const;

export type DeviceDelegationPermission = (typeof DELEGATION_ALLOWED_PERMISSIONS)[number];

export const GOVERNANCE_FORENSIC_ACTIONS = [
  "DEVICE_BINDING_REQUESTED",
  "DEVICE_OWNER_BOOTSTRAP_APPROVED",
  "DEVICE_BINDING_APPROVED",
  "DEVICE_BINDING_REJECTED",
  "DEVICE_BINDING_REVOKED",
  "PHYSICAL_DEVICE_REVOKED",
  "DEVICE_DELEGATION_GRANTED",
  "DEVICE_DELEGATION_REVOKED",
  "KIOSK_DEVICE_ENROLLED",
  "KIOSK_DEVICE_REVOKED"
] as const;

export interface DeviceDelegationDocument {
  id: string;
  business_id: string;
  delegateUid: string;
  grantedByUid: string;
  grantedAt: string;
  startsAt?: string;
  startsAtMs?: number;
  expiresAt: string;
  expiresAtMs: number;
  branchId?: string | null;
  permissions?: DeviceDelegationPermission[];
  status: "ACTIVE" | "REVOKED";
  revokedByUid?: string | null;
  revokedAt?: string | null;
  revokeReason?: string | null;
}

export interface DeviceDelegationSummary extends DeviceDelegationDocument {
  effectiveStatus: "ACTIVE" | "SCHEDULED" | "EXPIRED" | "REVOKED";
}

export interface GovernanceHistoryEntry {
  id: string;
  timestamp: string;
  action: string;
  actorId: string;
  actorRole: string;
  business_id: string;
  branch_id: string | null;
  targetId: string;
  reason: string | null;
  outcome: "SUCCESS" | "DENIED";
  correlationId: string | null;
  details: string;
}

export interface TrustedDeviceSummary {
  bindingId: string;
  business_id: string;
  uid: string;
  deviceId: string;
  branchId: string | null;
  label: string;
  status: DeviceBindingStatus;
  scope: DeviceBindingScope;
  bootstrap: boolean;
  requestedAt: string;
  decidedByUid: string | null;
  decidedByRole: string | null;
  decidedAt: string | null;
  rejectReason: string | null;
  version: number;
}

export type ServiceFailure = {
  ok: false;
  httpStatus: number;
  code: string;
  message: string;
};

export function hashDeviceSecret(rawSecret: string): string {
  return crypto.createHash("sha256").update(rawSecret, "utf8").digest("hex");
}

export function generateOpaqueDeviceSecret(): string {
  return `ftdd_${crypto.randomBytes(32).toString("hex")}`;
}

export function generateDeviceId(): string {
  return `dev_${crypto.randomBytes(12).toString("hex")}`;
}

export function safeCompareHexHash(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== 64 || b.length !== 64) return false;
  try {
    const bufA = Buffer.from(a, "hex");
    const bufB = Buffer.from(b, "hex");
    if (bufA.length !== 32 || bufB.length !== 32) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function readDeviceCookie(req: Pick<Request, "headers">): string | null {
  const cookies = parseCookieHeader(req.headers?.cookie);
  const value = cookies[DEVICE_COOKIE_NAME];
  if (!value || !value.startsWith("ftdd_") || value.length < 20) return null;
  return value.trim();
}

export function buildDeviceCookieHeader(
  rawSecret: string,
  options?: { secure?: boolean; maxAgeSeconds?: number }
): string {
  const maxAge = Math.max(0, Math.floor(options?.maxAgeSeconds ?? DEVICE_COOKIE_MAX_AGE_SECONDS));
  const attrs = [
    `${DEVICE_COOKIE_NAME}=${encodeURIComponent(rawSecret)}`,
    "Path=/api",
    "HttpOnly",
    options?.secure ? "SameSite=None" : "SameSite=Lax",
    `Max-Age=${maxAge}`
  ];
  if (options?.secure) {
    attrs.push("Secure", "Partitioned");
  }
  return attrs.join("; ");
}

function sanitizeLabel(raw: unknown, fallback = "Appareil"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\r\n\t<>]/g, " ").trim().slice(0, 80);
  return cleaned || fallback;
}

function sanitizeUserAgentHint(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\r\n\t]/g, " ").trim().slice(0, 160);
  return cleaned || null;
}

function sanitizeReason(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\r\n\t]/g, " ").trim().slice(0, 240);
  return cleaned || null;
}

function bindingDocId(businessId: string, uid: string, deviceId: string): string {
  return `${businessId}_${uid}_${deviceId}`;
}

function quotaDocId(businessId: string, uid: string): string {
  return `${businessId}_${uid}`;
}

function delegationDocId(businessId: string, delegateUid: string): string {
  return `${businessId}_${delegateUid}`;
}

function toSummary(doc: UserDeviceBindingDocument): TrustedDeviceSummary {
  return {
    bindingId: doc.bindingId,
    business_id: doc.business_id,
    uid: doc.uid,
    deviceId: doc.deviceId,
    branchId: doc.branchId ?? null,
    label: doc.label,
    status: doc.status,
    scope: doc.scope,
    bootstrap: Boolean(doc.bootstrap),
    requestedAt: doc.requestedAt,
    decidedByUid: doc.decidedByUid ?? null,
    decidedByRole: doc.decidedByRole ?? null,
    decidedAt: doc.decidedAt ?? null,
    rejectReason: doc.rejectReason ?? null,
    version: doc.version
  };
}

function resolveDb(injected?: FirebaseFirestore.Firestore): FirebaseFirestore.Firestore {
  return injected || getAdminFirestore();
}

function isFreshReauth(actor: AuthenticatedUser, maxAgeSeconds: number, nowMs: number): boolean {
  if (typeof actor.authTime !== "number" || !Number.isFinite(actor.authTime)) return false;
  const nowSec = Math.floor(nowMs / 1000);
  const ageSec = nowSec - actor.authTime;
  return ageSec >= -60 && ageSec <= maxAgeSeconds;
}

function sanitizeCorrelationId(raw?: unknown): string {
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[^a-zA-Z0-9._:-]/g, "").trim().slice(0, 80);
    if (cleaned.length >= 6) return cleaned;
  }
  return `corr_${crypto.randomBytes(8).toString("hex")}`;
}

function computeDelegationEffectiveStatus(
  doc: DeviceDelegationDocument,
  nowMs: number
): "ACTIVE" | "SCHEDULED" | "EXPIRED" | "REVOKED" {
  if (doc.status === "REVOKED") return "REVOKED";
  if (typeof doc.startsAtMs === "number" && doc.startsAtMs > nowMs) return "SCHEDULED";
  if (typeof doc.expiresAtMs !== "number" || doc.expiresAtMs <= nowMs) return "EXPIRED";
  return "ACTIVE";
}

function writeForensicTx(
  tx: FirebaseFirestore.Transaction,
  db: FirebaseFirestore.Firestore,
  entry: {
    business_id: string;
    branch_id?: string | null;
    actorUid: string;
    actorRole: string;
    action: string;
    targetId: string;
    details: string;
    reason?: string | null;
    outcome?: "SUCCESS" | "DENIED";
    correlationId?: string;
    nowIso: string;
    afterState?: Record<string, any>;
  }
) {
  const ref = db.collection("forensic_logs").doc();
  const correlationId = sanitizeCorrelationId(entry.correlationId);
  tx.set(ref, {
    timestamp: entry.nowIso,
    actorId: entry.actorUid,
    userId: entry.actorUid,
    userRole: entry.actorRole,
    business_id: entry.business_id,
    branch_id: entry.branch_id ?? null,
    action: entry.action,
    targetId: entry.targetId,
    reason: entry.reason ?? null,
    outcome: entry.outcome ?? "SUCCESS",
    correlationId,
    details: entry.details,
    afterState: JSON.stringify(entry.afterState || {}),
    severity: "AUDIT_GRADE",
    source: "SERVER_ADMIN_SDK"
  });
}

async function resolveApproverAuthority(
  tx: FirebaseFirestore.Transaction,
  db: FirebaseFirestore.Firestore,
  actor: AuthenticatedUser,
  targetBusinessId: string,
  targetBranchId: string | null,
  nowMs: number,
  requiredPermission?: DeviceDelegationPermission
): Promise<
  | { authorized: true; effectiveRole: string; branchScope: string | null }
  | { authorized: false; code: string; message: string }
> {
  const role = String(actor.role || "").trim().toUpperCase();

  if (actor.isSuperAdmin) {
    return { authorized: true, effectiveRole: "SUPER_ADMIN", branchScope: null };
  }

  if (!actor.business_id || actor.business_id !== targetBusinessId) {
    return {
      authorized: false,
      code: "FORBIDDEN_TENANT_ACCESS",
      message: "Accès inter-entreprise interdit pour la gestion des appareils."
    };
  }

  if (role === "OWNER") {
    return { authorized: true, effectiveRole: "OWNER", branchScope: null };
  }

  if (role === "MANAGER") {
    const actorBranch = String(actor.branch_id || actor.branchId || "").trim();
    if (!actorBranch || (targetBranchId && actorBranch !== targetBranchId)) {
      return {
        authorized: false,
        code: "FORBIDDEN_BRANCH_ACCESS",
        message: "Un MANAGER ne peut gérer que les appareils de sa propre succursale."
      };
    }
    return { authorized: true, effectiveRole: "MANAGER", branchScope: actorBranch };
  }

  // Explicit time-bounded revocable delegation
  const delRef = db.collection(DEVICE_DELEGATIONS_COLLECTION).doc(delegationDocId(targetBusinessId, actor.uid));
  const delSnap = await tx.get(delRef);
  if (delSnap.exists) {
    const del = delSnap.data() as DeviceDelegationDocument;
    if (del.status === "REVOKED") {
      return {
        authorized: false,
        code: "DELEGATION_REVOKED",
        message: "Votre délégation d'approbation d'appareils a été révoquée."
      };
    }
    if (typeof del.startsAtMs === "number" && del.startsAtMs > nowMs) {
      return {
        authorized: false,
        code: "DELEGATION_NOT_YET_ACTIVE",
        message: "Votre délégation d'approbation n'est pas encore active."
      };
    }
    if (typeof del.expiresAtMs !== "number" || del.expiresAtMs <= nowMs) {
      return {
        authorized: false,
        code: "DELEGATION_EXPIRED",
        message: "Votre délégation d'approbation d'appareils a expiré."
      };
    }
    const delBranch = del.branchId ? String(del.branchId).trim() : null;
    if (delBranch && targetBranchId && delBranch !== targetBranchId) {
      return {
        authorized: false,
        code: "FORBIDDEN_BRANCH_ACCESS",
        message: "Votre délégation ne couvre pas la succursale de cet appareil."
      };
    }
    if (requiredPermission && Array.isArray(del.permissions) && !del.permissions.includes(requiredPermission)) {
      return {
        authorized: false,
        code: "DELEGATION_PERMISSION_DENIED",
        message: `Votre délégation n'autorise pas l'action ${requiredPermission}.`
      };
    }
    return { authorized: true, effectiveRole: "DELEGATE", branchScope: delBranch };
  }

  return {
    authorized: false,
    code: "FORBIDDEN_ROLE",
    message: "Seuls OWNER, MANAGER (même succursale), délégataire autorisé ou SUPER_ADMIN peuvent gérer les appareils."
  };
}

export class TrustedDeviceService {
  /**
   * Registers or reuses a physical browser device identity and creates/returns
   * an independent binding for `(actor.business_id, actor.uid, deviceId)`.
   *
   * Supports atomic single-use first-OWNER bootstrap when `bootstrapOwnerDevice: true`,
   * strictly enforcing:
   * - server-verified role === "OWNER" and business ownership,
   * - fresh `auth_time` <= 300s (never client-supplied),
   * - sentinel `tenant_device_bootstrap/{businessId}` not yet consumed,
   * - 0 existing operational approved devices for this OWNER.
   */
  static async registerDevice(
    actor: AuthenticatedUser,
    presentedDeviceSecret: string | null,
    options?: {
      label?: unknown;
      userAgent?: unknown;
      requestedScope?: unknown;
      bootstrapOwnerDevice?: boolean;
      db?: FirebaseFirestore.Firestore;
      nowMs?: number;
      reauthMaxAgeSeconds?: number;
      correlationId?: string;
    }
  ): Promise<
    | {
        ok: true;
        httpStatus: 201 | 200;
        binding: TrustedDeviceSummary;
        deviceCookieSecret: string | null;
        reusedDevice: boolean;
        bootstrapped: boolean;
      }
    | ServiceFailure
  > {
    if (!actor?.uid || !actor.business_id) {
      return {
        ok: false,
        httpStatus: 400,
        code: "MISSING_TENANT_CONTEXT",
        message: "Identité authentifiée et entreprise requises pour enregistrer un appareil."
      };
    }

    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const label = sanitizeLabel(options?.label);
    const userAgentHint = sanitizeUserAgentHint(options?.userAgent);
    const requestedScope: DeviceBindingScope =
      String(options?.requestedScope || "OPERATIONAL").trim().toUpperCase() === "PERSONAL_ONLY"
        ? "PERSONAL_ONLY"
        : "OPERATIONAL";
    const wantBootstrap = Boolean(options?.bootstrapOwnerDevice);
    const reauthMaxAgeSec = options?.reauthMaxAgeSeconds ?? DEFAULT_REAUTH_MAX_AGE_SECONDS;

    if (wantBootstrap) {
      const role = String(actor.role || "").trim().toUpperCase();
      if (role !== "OWNER") {
        return {
          ok: false,
          httpStatus: 403,
          code: "FORBIDDEN_BOOTSTRAP_ROLE",
          message: "Seul le premier OWNER du tenant peut activer le premier appareil en bootstrap."
        };
      }
      if (!isFreshReauth(actor, reauthMaxAgeSec, nowMs)) {
        return {
          ok: false,
          httpStatus: 401,
          code: "REAUTH_REQUIRED",
          message: "Réauthentification récente requise pour activer le premier appareil OWNER."
        };
      }
    }

    // Check if client already presented a valid existing physical device cookie
    let matchedExistingDevice: TrustedDeviceDocument | null = null;
    if (presentedDeviceSecret && presentedDeviceSecret.startsWith("ftdd_")) {
      const presentedHash = hashDeviceSecret(presentedDeviceSecret);
      const devQuery = await db
        .collection(TRUSTED_DEVICES_COLLECTION)
        .where("tokenHash", "==", presentedHash)
        .limit(1)
        .get();
      if (devQuery.docs.length > 0) {
        const candidate = devQuery.docs[0].data() as TrustedDeviceDocument;
        if (safeCompareHexHash(candidate.tokenHash, presentedHash) && candidate.status === "ACTIVE") {
          matchedExistingDevice = candidate;
        }
      }
    }

    const reusedDevice = matchedExistingDevice !== null;
    const deviceId = matchedExistingDevice ? matchedExistingDevice.deviceId : generateDeviceId();
    const newSecret = reusedDevice ? null : generateOpaqueDeviceSecret();
    const newTokenHash = newSecret ? hashDeviceSecret(newSecret) : null;
    const bId = bindingDocId(actor.business_id, actor.uid, deviceId);
    const actorBranchId = String(actor.branch_id || actor.branchId || "").trim() || null;

    return db.runTransaction(async (tx) => {
      const devRef = db.collection(TRUSTED_DEVICES_COLLECTION).doc(deviceId);
      const bindRef = db.collection(USER_DEVICE_BINDINGS_COLLECTION).doc(bId);
      const qRef = db.collection(USER_DEVICE_QUOTA_COLLECTION).doc(quotaDocId(actor.business_id, actor.uid));
      const bootstrapRef = db.collection(TENANT_DEVICE_BOOTSTRAP_COLLECTION).doc(actor.business_id);
      const bizRef = db.collection("businesses").doc(actor.business_id);

      // All reads BEFORE writes
      const [devSnap, bindSnap, qSnap, bootstrapSnap, bizSnap] = await Promise.all([
        tx.get(devRef),
        tx.get(bindRef),
        tx.get(qRef),
        wantBootstrap ? tx.get(bootstrapRef) : Promise.resolve(null),
        wantBootstrap ? tx.get(bizRef) : Promise.resolve(null)
      ]);

      if (wantBootstrap) {
        const bizData = bizSnap?.exists ? (bizSnap.data() as Record<string, any>) : null;
        const ownerUid = String(bizData?.ownerId || bizData?.owner_id || "").trim();
        if (!bizData || (ownerUid && ownerUid !== actor.uid)) {
          return {
            ok: false as const,
            httpStatus: 403,
            code: "FORBIDDEN_BOOTSTRAP_OWNER",
            message: "Identité non confirmée comme propriétaire principal du tenant."
          };
        }
        if (bootstrapSnap?.exists) {
          return {
            ok: false as const,
            httpStatus: 409,
            code: "BOOTSTRAP_ALREADY_CONSUMED",
            message: "L'activation bootstrap du premier appareil OWNER a déjà été utilisée."
          };
        }
        const existingQuotaCount = qSnap.exists
          ? Number((qSnap.data() as any)?.approvedOperationalCount || 0)
          : 0;
        if (existingQuotaCount > 0) {
          return {
            ok: false as const,
            httpStatus: 409,
            code: "BOOTSTRAP_ALREADY_CONSUMED",
            message: "Un appareil opérationnel existe déjà pour cet OWNER."
          };
        }
      }

      // Persist physical device record (if new) or refresh lastSeenAt
      if (!devSnap.exists) {
        const devDoc: TrustedDeviceDocument = {
          deviceId,
          tokenHash: newTokenHash!,
          label,
          userAgentHint,
          status: "ACTIVE",
          createdAt: nowIso,
          lastSeenAt: nowIso
        };
        tx.set(devRef, devDoc);
      } else {
        tx.update(devRef, { lastSeenAt: nowIso });
      }

      // Existing binding? Return without downgrading or silently approving
      if (bindSnap.exists && !wantBootstrap) {
        const existingBinding = bindSnap.data() as UserDeviceBindingDocument;
        return {
          ok: true as const,
          httpStatus: 200 as const,
          binding: toSummary(existingBinding),
          deviceCookieSecret: newSecret,
          reusedDevice,
          bootstrapped: false
        };
      }

      if (wantBootstrap) {
        const bindingDoc: UserDeviceBindingDocument = {
          bindingId: bId,
          business_id: actor.business_id,
          uid: actor.uid,
          deviceId,
          branchId: actorBranchId,
          roleAtRequest: String(actor.role || "OWNER").toUpperCase(),
          label,
          status: "APPROVED",
          scope: "OPERATIONAL",
          bootstrap: true,
          requestedAt: nowIso,
          decidedByUid: actor.uid,
          decidedByRole: "OWNER_BOOTSTRAP",
          decidedAt: nowIso,
          rejectReason: null,
          version: bindSnap.exists ? Number((bindSnap.data() as any)?.version || 1) + 1 : 1
        };
        tx.set(bindRef, bindingDoc);
        tx.set(bootstrapRef, {
          business_id: actor.business_id,
          consumed: true,
          ownerUid: actor.uid,
          deviceId,
          bindingId: bId,
          activatedAt: nowIso
        });
        tx.set(qRef, {
          business_id: actor.business_id,
          uid: actor.uid,
          approvedOperationalCount: 1,
          updatedAt: nowIso
        });
        writeForensicTx(tx, db, {
          business_id: actor.business_id,
          branch_id: actorBranchId,
          actorUid: actor.uid,
          actorRole: "OWNER",
          action: "DEVICE_OWNER_BOOTSTRAP_APPROVED",
          targetId: bId,
          correlationId: options?.correlationId,
          details: `Premier appareil opérationnel OWNER activé via bootstrap (${deviceId}).`,
          nowIso,
          afterState: { bindingId: bId, deviceId, status: "APPROVED", scope: "OPERATIONAL", bootstrap: true }
        });
        return {
          ok: true as const,
          httpStatus: 201 as const,
          binding: toSummary(bindingDoc),
          deviceCookieSecret: newSecret,
          reusedDevice,
          bootstrapped: true
        };
      }

      // Standard non-bootstrap registration -> PENDING (or PERSONAL_ONLY pending)
      const bindingDoc: UserDeviceBindingDocument = {
        bindingId: bId,
        business_id: actor.business_id,
        uid: actor.uid,
        deviceId,
        branchId: actorBranchId,
        roleAtRequest: String(actor.role || "EMPLOYEE").toUpperCase(),
        label,
        status: "PENDING",
        scope: requestedScope,
        bootstrap: false,
        requestedAt: nowIso,
        decidedByUid: null,
        decidedByRole: null,
        decidedAt: null,
        rejectReason: null,
        version: 1
      };
      tx.set(bindRef, bindingDoc);
      writeForensicTx(tx, db, {
        business_id: actor.business_id,
        branch_id: actorBranchId,
        actorUid: actor.uid,
        actorRole: String(actor.role || "EMPLOYEE").toUpperCase(),
        action: "DEVICE_BINDING_REQUESTED",
        targetId: bId,
        correlationId: options?.correlationId,
        details: `Enregistrement d'appareil en attente d'approbation (${deviceId}, scope=${requestedScope}).`,
        nowIso,
        afterState: { bindingId: bId, deviceId, status: "PENDING", scope: requestedScope }
      });

      return {
        ok: true as const,
        httpStatus: 201 as const,
        binding: toSummary(bindingDoc),
        deviceCookieSecret: newSecret,
        reusedDevice,
        bootstrapped: false
      };
    });
  }

  /** Lists all device bindings belonging strictly to `actor`. */
  static async listMyDevices(
    actor: AuthenticatedUser,
    options?: { db?: FirebaseFirestore.Firestore }
  ): Promise<TrustedDeviceSummary[]> {
    const db = resolveDb(options?.db);
    const snap = await db
      .collection(USER_DEVICE_BINDINGS_COLLECTION)
      .where("business_id", "==", actor.business_id)
      .where("uid", "==", actor.uid)
      .get();
    return snap.docs.map((d) => toSummary(d.data() as UserDeviceBindingDocument));
  }

  /** Lists pending device binding requests scoped to the approver's authority. */
  static async listPendingDevices(
    actor: AuthenticatedUser,
    options?: { businessId?: string; db?: FirebaseFirestore.Firestore; nowMs?: number }
  ): Promise<{ ok: true; devices: TrustedDeviceSummary[] } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const targetBusinessId = actor.isSuperAdmin
      ? String(options?.businessId || actor.business_id || "").trim()
      : actor.business_id;

    if (!targetBusinessId) {
      return { ok: false, httpStatus: 400, code: "MISSING_TENANT_CONTEXT", message: "businessId requis." };
    }

    const authCheck = await db.runTransaction(async (tx) =>
      resolveApproverAuthority(tx, db, actor, targetBusinessId, null, nowMs, "LIST_PENDING")
    );
    if (!authCheck.authorized) {
      const f = authCheck as Extract<typeof authCheck, { authorized: false }>;
      return { ok: false, httpStatus: 403, code: f.code, message: f.message };
    }

    const snap = await db
      .collection(USER_DEVICE_BINDINGS_COLLECTION)
      .where("business_id", "==", targetBusinessId)
      .where("status", "==", "PENDING")
      .get();

    const devices = snap.docs
      .map((d) => d.data() as UserDeviceBindingDocument)
      .filter((doc) => {
        if (authCheck.branchScope) {
          return doc.branchId === authCheck.branchScope;
        }
        return true;
      })
      .map(toSummary);

    return { ok: true, devices };
  }

  /**
   * Atomically approves a binding as `OPERATIONAL` (or `PERSONAL_ONLY`), enforcing:
   * - Maker-Checker (no self-approval outside first-OWNER bootstrap)
   * - Strict `PENDING`-only transition (concurrent approvers cannot produce contradictory decisions)
   * - Approver RBAC / branch / tenant / active delegation with `APPROVE_DEVICE` permission
   * - Strict max-2 APPROVED + OPERATIONAL quota serialized via `user_device_quota/{biz}_{uid}`
   */
  static async approveBinding(
    actor: AuthenticatedUser,
    bindingId: string,
    options?: { scope?: unknown; reason?: unknown; db?: FirebaseFirestore.Firestore; nowMs?: number; correlationId?: string }
  ): Promise<{ ok: true; binding: TrustedDeviceSummary } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanId = String(bindingId || "").trim();
    const reason = sanitizeReason(options?.reason);
    if (!cleanId) {
      return { ok: false, httpStatus: 400, code: "INVALID_BINDING_ID", message: "bindingId requis." };
    }
    const desiredScope: DeviceBindingScope =
      String(options?.scope || "OPERATIONAL").trim().toUpperCase() === "PERSONAL_ONLY"
        ? "PERSONAL_ONLY"
        : "OPERATIONAL";

    return db.runTransaction(async (tx) => {
      const bindRef = db.collection(USER_DEVICE_BINDINGS_COLLECTION).doc(cleanId);
      const bindSnap = await tx.get(bindRef);
      if (!bindSnap.exists) {
        return { ok: false as const, httpStatus: 404, code: "DEVICE_BINDING_NOT_FOUND", message: "Association d'appareil introuvable." };
      }

      const binding = bindSnap.data() as UserDeviceBindingDocument;

      // Maker-Checker: NO self-approval outside atomic first-OWNER bootstrap
      if (binding.uid === actor.uid) {
        return {
          ok: false as const,
          httpStatus: 403,
          code: "MAKER_CHECKER_VIOLATION",
          message: "Auto-approbation interdite : un autre approbateur autorisé doit valider cet appareil."
        };
      }

      const authCheck = await resolveApproverAuthority(
        tx,
        db,
        actor,
        binding.business_id,
        binding.branchId,
        nowMs,
        "APPROVE_DEVICE"
      );
      if (!authCheck.authorized) {
        const f = authCheck as Extract<typeof authCheck, { authorized: false }>;
        return { ok: false as const, httpStatus: 403, code: f.code, message: f.message };
      }

      if (binding.status === "REVOKED") {
        return {
          ok: false as const,
          httpStatus: 409,
          code: "DEVICE_REVOKED",
          message: "Un appareil révoqué ne peut pas être réapprouvé."
        };
      }

      // Gate 25D: Atomic single-decision guard (prevents concurrent contradictory approve/reject)
      if (binding.status !== "PENDING") {
        return {
          ok: false as const,
          httpStatus: 409,
          code: "DEVICE_ALREADY_DECIDED",
          message: `Cette demande a déjà fait l'objet d'une décision (${binding.status}).`
        };
      }

      const willCount = desiredScope === "OPERATIONAL";

      const qRef = db.collection(USER_DEVICE_QUOTA_COLLECTION).doc(quotaDocId(binding.business_id, binding.uid));
      const qSnap = await tx.get(qRef);
      const currentCount = qSnap.exists ? Number((qSnap.data() as any)?.approvedOperationalCount || 0) : 0;

      if (willCount && currentCount >= MAX_OPERATIONAL_DEVICES_PER_USER) {
        return {
          ok: false as const,
          httpStatus: 409,
          code: "DEVICE_LIMIT_EXCEEDED",
          message: `Quota atteint : maximum ${MAX_OPERATIONAL_DEVICES_PER_USER} appareils opérationnels approuvés par utilisateur.`
        };
      }

      const updated: UserDeviceBindingDocument = {
        ...binding,
        status: "APPROVED",
        scope: desiredScope,
        decidedByUid: actor.uid,
        decidedByRole: authCheck.effectiveRole,
        decidedAt: nowIso,
        rejectReason: null,
        version: Number(binding.version || 1) + 1
      };
      tx.set(bindRef, updated);

      const nextCount = currentCount + (willCount ? 1 : 0);
      tx.set(qRef, {
        business_id: binding.business_id,
        uid: binding.uid,
        approvedOperationalCount: Math.max(0, nextCount),
        updatedAt: nowIso
      });

      writeForensicTx(tx, db, {
        business_id: binding.business_id,
        branch_id: binding.branchId,
        actorUid: actor.uid,
        actorRole: authCheck.effectiveRole,
        action: "DEVICE_BINDING_APPROVED",
        targetId: cleanId,
        reason,
        outcome: "SUCCESS",
        correlationId: options?.correlationId,
        details: `Appareil ${binding.deviceId} approuvé pour ${binding.uid} (scope=${desiredScope}).`,
        nowIso,
        afterState: { bindingId: cleanId, targetUid: binding.uid, deviceId: binding.deviceId, scope: desiredScope, approvedOperationalCount: Math.max(0, nextCount) }
      });

      return { ok: true as const, binding: toSummary(updated) };
    });
  }

  /** Rejects a pending binding with Maker-Checker, atomic PENDING-only transition, and approver authority checks. */
  static async rejectBinding(
    actor: AuthenticatedUser,
    bindingId: string,
    options?: { reason?: unknown; db?: FirebaseFirestore.Firestore; nowMs?: number; correlationId?: string }
  ): Promise<{ ok: true; binding: TrustedDeviceSummary } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanId = String(bindingId || "").trim();
    const reason = sanitizeReason(options?.reason);

    return db.runTransaction(async (tx) => {
      const bindRef = db.collection(USER_DEVICE_BINDINGS_COLLECTION).doc(cleanId);
      const bindSnap = await tx.get(bindRef);
      if (!bindSnap.exists) {
        return { ok: false as const, httpStatus: 404, code: "DEVICE_BINDING_NOT_FOUND", message: "Association d'appareil introuvable." };
      }
      const binding = bindSnap.data() as UserDeviceBindingDocument;

      if (binding.uid === actor.uid) {
        return {
          ok: false as const,
          httpStatus: 403,
          code: "MAKER_CHECKER_VIOLATION",
          message: "Auto-décision interdite sur sa propre demande d'appareil."
        };
      }

      const authCheck = await resolveApproverAuthority(
        tx,
        db,
        actor,
        binding.business_id,
        binding.branchId,
        nowMs,
        "REJECT_DEVICE"
      );
      if (!authCheck.authorized) {
        const f = authCheck as Extract<typeof authCheck, { authorized: false }>;
        return { ok: false as const, httpStatus: 403, code: f.code, message: f.message };
      }

      if (binding.status === "REVOKED") {
        return {
          ok: false as const,
          httpStatus: 409,
          code: "DEVICE_REVOKED",
          message: "Un appareil révoqué ne peut pas être refusé a posteriori."
        };
      }

      if (binding.status !== "PENDING") {
        return {
          ok: false as const,
          httpStatus: 409,
          code: "DEVICE_ALREADY_DECIDED",
          message: `Cette demande a déjà fait l'objet d'une décision (${binding.status}).`
        };
      }

      const updated: UserDeviceBindingDocument = {
        ...binding,
        status: "REJECTED",
        decidedByUid: actor.uid,
        decidedByRole: authCheck.effectiveRole,
        decidedAt: nowIso,
        rejectReason: reason,
        version: Number(binding.version || 1) + 1
      };
      tx.set(bindRef, updated);

      writeForensicTx(tx, db, {
        business_id: binding.business_id,
        branch_id: binding.branchId,
        actorUid: actor.uid,
        actorRole: authCheck.effectiveRole,
        action: "DEVICE_BINDING_REJECTED",
        targetId: cleanId,
        reason,
        outcome: "SUCCESS",
        correlationId: options?.correlationId,
        details: `Demande d'appareil ${binding.deviceId} refusée pour ${binding.uid}.`,
        nowIso,
        afterState: { bindingId: cleanId, status: "REJECTED", reason }
      });

      return { ok: true as const, binding: toSummary(updated) };
    });
  }

  /** Immediately revokes a binding (frees an operational slot if previously approved). */
  static async revokeBinding(
    actor: AuthenticatedUser,
    bindingId: string,
    options?: { reason?: unknown; db?: FirebaseFirestore.Firestore; nowMs?: number; correlationId?: string }
  ): Promise<{ ok: true; binding: TrustedDeviceSummary } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanId = String(bindingId || "").trim();
    const reason = sanitizeReason(options?.reason);

    return db.runTransaction(async (tx) => {
      const bindRef = db.collection(USER_DEVICE_BINDINGS_COLLECTION).doc(cleanId);
      const bindSnap = await tx.get(bindRef);
      if (!bindSnap.exists) {
        return { ok: false as const, httpStatus: 404, code: "DEVICE_BINDING_NOT_FOUND", message: "Association d'appareil introuvable." };
      }
      const binding = bindSnap.data() as UserDeviceBindingDocument;

      // Owner of the device may revoke their own lost device; otherwise require approver authority.
      let effectiveRole = String(actor.role || "").toUpperCase();
      if (binding.uid !== actor.uid || binding.business_id !== actor.business_id) {
        const authCheck = await resolveApproverAuthority(
          tx,
          db,
          actor,
          binding.business_id,
          binding.branchId,
          nowMs,
          "REVOKE_DEVICE"
        );
        if (!authCheck.authorized) {
          const f = authCheck as Extract<typeof authCheck, { authorized: false }>;
          return { ok: false as const, httpStatus: 403, code: f.code, message: f.message };
        }
        effectiveRole = authCheck.effectiveRole;
      }

      if (binding.status === "REVOKED") {
        return { ok: true as const, binding: toSummary(binding) };
      }

      const wasCounted = binding.status === "APPROVED" && binding.scope === "OPERATIONAL";
      const qRef = db.collection(USER_DEVICE_QUOTA_COLLECTION).doc(quotaDocId(binding.business_id, binding.uid));
      const qSnap = await tx.get(qRef);
      const currentCount = qSnap.exists ? Number((qSnap.data() as any)?.approvedOperationalCount || 0) : 0;

      const updated: UserDeviceBindingDocument = {
        ...binding,
        status: "REVOKED",
        decidedByUid: actor.uid,
        decidedByRole: effectiveRole,
        decidedAt: nowIso,
        rejectReason: reason,
        version: Number(binding.version || 1) + 1
      };
      tx.set(bindRef, updated);

      if (wasCounted) {
        tx.set(qRef, {
          business_id: binding.business_id,
          uid: binding.uid,
          approvedOperationalCount: Math.max(0, currentCount - 1),
          updatedAt: nowIso
        });
      }

      writeForensicTx(tx, db, {
        business_id: binding.business_id,
        branch_id: binding.branchId,
        actorUid: actor.uid,
        actorRole: effectiveRole,
        action: "DEVICE_BINDING_REVOKED",
        targetId: cleanId,
        reason,
        outcome: "SUCCESS",
        correlationId: options?.correlationId,
        details: `Appareil ${binding.deviceId} révoqué immédiatement pour ${binding.uid}.`,
        nowIso,
        afterState: { bindingId: cleanId, status: "REVOKED", reason }
      });

      return { ok: true as const, binding: toSummary(updated) };
    });
  }

  /**
   * Revokes all bindings for a physical device inside the caller's tenant (`OWNER` / `SUPER_ADMIN` only).
   * Marks `trusted_devices/{deviceId}.status = "REVOKED"` ONLY if no other tenant holds a binding on it,
   * preserving multi-tenant isolation for shared physical devices.
   */
  static async revokePhysicalDevice(
    actor: AuthenticatedUser,
    deviceId: string,
    options?: { businessId?: string; reason?: unknown; db?: FirebaseFirestore.Firestore; nowMs?: number; correlationId?: string }
  ): Promise<{ ok: true; deviceId: string; revokedBindings: number; physicalRevoked: boolean } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const role = String(actor.role || "").trim().toUpperCase();
    const requestedBiz = String(options?.businessId || "").trim();

    if (!actor.isSuperAdmin && role !== "OWNER") {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_ROLE",
        message: "Seul OWNER ou SUPER_ADMIN peut révoquer un appareil physique entier."
      };
    }
    if (!actor.isSuperAdmin && requestedBiz && requestedBiz !== actor.business_id) {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_TENANT_ACCESS",
        message: "Accès inter-entreprise interdit."
      };
    }

    const targetBusinessId = actor.isSuperAdmin ? requestedBiz || actor.business_id : actor.business_id;
    const cleanDeviceId = String(deviceId || "").trim();
    const reason = sanitizeReason(options?.reason);
    if (!targetBusinessId || !cleanDeviceId) {
      return { ok: false, httpStatus: 400, code: "INVALID_DEVICE_ID", message: "deviceId et businessId requis." };
    }

    return db.runTransaction(async (tx) => {
      const devRef = db.collection(TRUSTED_DEVICES_COLLECTION).doc(cleanDeviceId);
      const devSnap = await tx.get(devRef);
      const allBindingsSnap = await tx.get(
        db.collection(USER_DEVICE_BINDINGS_COLLECTION).where("deviceId", "==", cleanDeviceId)
      );

      const tenantBindings = allBindingsSnap.docs.filter(
        (d) => (d.data() as UserDeviceBindingDocument).business_id === targetBusinessId
      );
      if (tenantBindings.length === 0) {
        return { ok: false as const, httpStatus: 404, code: "DEVICE_NOT_FOUND", message: "Appareil introuvable dans cette entreprise." };
      }

      const otherTenantBindings = allBindingsSnap.docs.filter(
        (d) => (d.data() as UserDeviceBindingDocument).business_id !== targetBusinessId
      );

      // Read quota docs for all counted tenant bindings BEFORE any writes
      const countedByUid = new Map<string, number>();
      for (const snap of tenantBindings) {
        const b = snap.data() as UserDeviceBindingDocument;
        if (b.status === "APPROVED" && b.scope === "OPERATIONAL") {
          countedByUid.set(b.uid, (countedByUid.get(b.uid) || 0) + 1);
        }
      }
      const quotaSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
      for (const uid of countedByUid.keys()) {
        quotaSnaps.set(uid, await tx.get(db.collection(USER_DEVICE_QUOTA_COLLECTION).doc(quotaDocId(targetBusinessId, uid))));
      }

      let revokedBindings = 0;
      const effectiveRole = actor.isSuperAdmin ? "SUPER_ADMIN" : "OWNER";
      for (const snap of tenantBindings) {
        const b = snap.data() as UserDeviceBindingDocument;
        if (b.status === "REVOKED") continue;
        revokedBindings += 1;
        tx.set(snap.ref, {
          ...b,
          status: "REVOKED",
          decidedByUid: actor.uid,
          decidedByRole: effectiveRole,
          decidedAt: nowIso,
          rejectReason: reason,
          version: Number(b.version || 1) + 1
        });
      }

      for (const [uid, decrement] of countedByUid.entries()) {
        const qSnap = quotaSnaps.get(uid);
        const currentCount = qSnap?.exists ? Number((qSnap.data() as any)?.approvedOperationalCount || 0) : 0;
        tx.set(db.collection(USER_DEVICE_QUOTA_COLLECTION).doc(quotaDocId(targetBusinessId, uid)), {
          business_id: targetBusinessId,
          uid,
          approvedOperationalCount: Math.max(0, currentCount - decrement),
          updatedAt: nowIso
        });
      }

      const physicalRevoked = otherTenantBindings.length === 0 && devSnap.exists;
      if (physicalRevoked) {
        tx.update(devRef, {
          status: "REVOKED",
          revokedAt: nowIso,
          revokedByUid: actor.uid,
          lastSeenAt: nowIso
        });
      }

      writeForensicTx(tx, db, {
        business_id: targetBusinessId,
        actorUid: actor.uid,
        actorRole: effectiveRole,
        action: "PHYSICAL_DEVICE_REVOKED",
        targetId: cleanDeviceId,
        reason,
        outcome: "SUCCESS",
        correlationId: options?.correlationId,
        details: `Appareil physique ${cleanDeviceId} révoqué (${revokedBindings} association(s) du tenant, physicalRevoked=${physicalRevoked}).`,
        nowIso,
        afterState: { deviceId: cleanDeviceId, revokedBindings, physicalRevoked }
      });

      return { ok: true as const, deviceId: cleanDeviceId, revokedBindings, physicalRevoked };
    });
  }

  /** Grants a time-bounded revocable delegation (OWNER or SUPER_ADMIN only). */
  static async grantDelegation(
    actor: AuthenticatedUser,
    delegateUid: string,
    expiresAtMs: number,
    options?: {
      businessId?: string;
      branchId?: string | null;
      startsAtMs?: number;
      permissions?: unknown;
      db?: FirebaseFirestore.Firestore;
      nowMs?: number;
      correlationId?: string;
    }
  ): Promise<{ ok: true; delegation: DeviceDelegationSummary } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const role = String(actor.role || "").trim().toUpperCase();
    const requestedBiz = String(options?.businessId || "").trim();

    if (!actor.isSuperAdmin && role !== "OWNER") {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_ROLE",
        message: "Seul OWNER ou SUPER_ADMIN peut accorder une délégation d'approbation."
      };
    }
    if (!actor.isSuperAdmin && requestedBiz && requestedBiz !== actor.business_id) {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_TENANT_ACCESS",
        message: "Impossible d'accorder une délégation pour une autre entreprise."
      };
    }
    const targetBusinessId = actor.isSuperAdmin ? requestedBiz || actor.business_id : actor.business_id;

    const cleanDelegate = String(delegateUid || "").trim();
    if (!targetBusinessId || !cleanDelegate) {
      return { ok: false, httpStatus: 400, code: "INVALID_DELEGATION_PARAMS", message: "delegateUid et businessId requis." };
    }
    if (cleanDelegate === actor.uid) {
      return { ok: false, httpStatus: 400, code: "SELF_DELEGATION_FORBIDDEN", message: "Auto-délégation interdite." };
    }

    const startsAtMs =
      typeof options?.startsAtMs === "number" && Number.isFinite(options.startsAtMs)
        ? options.startsAtMs
        : nowMs;

    if (typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      return { ok: false, httpStatus: 400, code: "INVALID_EXPIRATION", message: "expiresAtMs doit être dans le futur." };
    }
    if (startsAtMs >= expiresAtMs) {
      return { ok: false, httpStatus: 400, code: "INVALID_DELEGATION_WINDOW", message: "La date de début doit précéder la date d'expiration." };
    }

    // Strict permission allowlist (prevents escalation to OWNER / MANAGE_DELEGATIONS / MANAGE_KIOSKS)
    let permissions: DeviceDelegationPermission[] = [...DELEGATION_ALLOWED_PERMISSIONS];
    if (options?.permissions !== undefined) {
      if (!Array.isArray(options.permissions) || options.permissions.length === 0) {
        return {
          ok: false,
          httpStatus: 400,
          code: "INVALID_DELEGATION_PERMISSIONS",
          message: "Sélectionnez au moins une permission de délégation valide."
        };
      }
      const allowedSet = new Set<string>(DELEGATION_ALLOWED_PERMISSIONS);
      const unique: DeviceDelegationPermission[] = [];
      for (const rawPerm of options.permissions) {
        const perm = String(rawPerm || "").trim().toUpperCase();
        if (!allowedSet.has(perm)) {
          return {
            ok: false,
            httpStatus: 400,
            code: "INVALID_DELEGATION_PERMISSIONS",
            message: `Permission de délégation non autorisée : ${perm || "(vide)"}.`
          };
        }
        if (!unique.includes(perm as DeviceDelegationPermission)) {
          unique.push(perm as DeviceDelegationPermission);
        }
      }
      permissions = unique;
    }

    const cleanBranch =
      typeof options?.branchId === "string" && options.branchId.trim()
        ? options.branchId.trim()
        : null;
    const cappedExpiresAtMs = Math.min(expiresAtMs, nowMs + DEFAULT_DELEGATION_MAX_TTL_MS);

    return db.runTransaction(async (tx) => {
      const id = delegationDocId(targetBusinessId, cleanDelegate);
      const ref = db.collection(DEVICE_DELEGATIONS_COLLECTION).doc(id);
      const doc: DeviceDelegationDocument = {
        id,
        business_id: targetBusinessId,
        delegateUid: cleanDelegate,
        grantedByUid: actor.uid,
        grantedAt: nowIso,
        startsAt: new Date(startsAtMs).toISOString(),
        startsAtMs,
        expiresAt: new Date(cappedExpiresAtMs).toISOString(),
        expiresAtMs: cappedExpiresAtMs,
        branchId: cleanBranch,
        permissions,
        status: "ACTIVE",
        revokedAt: null,
        revokedByUid: null,
        revokeReason: null
      };
      tx.set(ref, doc);
      writeForensicTx(tx, db, {
        business_id: targetBusinessId,
        branch_id: cleanBranch,
        actorUid: actor.uid,
        actorRole: actor.isSuperAdmin ? "SUPER_ADMIN" : "OWNER",
        action: "DEVICE_DELEGATION_GRANTED",
        targetId: id,
        outcome: "SUCCESS",
        correlationId: options?.correlationId,
        details: `Délégation d'approbation accordée à ${cleanDelegate} (branche=${cleanBranch || "TOUTES"}, permissions=${permissions.join(",")}) jusqu'à ${doc.expiresAt}.`,
        nowIso,
        afterState: { delegateUid: cleanDelegate, branchId: cleanBranch, permissions, startsAt: doc.startsAt, expiresAt: doc.expiresAt, status: "ACTIVE" }
      });
      return {
        ok: true as const,
        delegation: { ...doc, effectiveStatus: computeDelegationEffectiveStatus(doc, nowMs) }
      };
    });
  }

  /** Lists delegations strictly scoped to tenant (OWNER, AUDITOR, or SUPER_ADMIN only). */
  static async listDelegations(
    actor: AuthenticatedUser,
    options?: { businessId?: string; db?: FirebaseFirestore.Firestore; nowMs?: number }
  ): Promise<{ ok: true; delegations: DeviceDelegationSummary[] } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const role = String(actor.role || "").trim().toUpperCase();
    const requestedBiz = String(options?.businessId || "").trim();

    if (!actor.isSuperAdmin && role !== "OWNER" && role !== "AUDITOR") {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_ROLE",
        message: "Seuls OWNER, AUDITOR ou SUPER_ADMIN peuvent consulter les délégations."
      };
    }
    if (!actor.isSuperAdmin && requestedBiz && requestedBiz !== actor.business_id) {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_TENANT_ACCESS",
        message: "Accès inter-entreprise interdit."
      };
    }
    const targetBusinessId = actor.isSuperAdmin ? requestedBiz || actor.business_id : actor.business_id;
    if (!targetBusinessId) {
      return { ok: false, httpStatus: 400, code: "MISSING_TENANT_CONTEXT", message: "businessId requis." };
    }

    const snap = await db
      .collection(DEVICE_DELEGATIONS_COLLECTION)
      .where("business_id", "==", targetBusinessId)
      .get();

    const delegations = snap.docs
      .map((d) => d.data() as DeviceDelegationDocument)
      .map((doc) => ({ ...doc, effectiveStatus: computeDelegationEffectiveStatus(doc, nowMs) }))
      .sort((a, b) => b.grantedAt.localeCompare(a.grantedAt));

    return { ok: true, delegations };
  }

  /** Revokes a delegation immediately (OWNER or SUPER_ADMIN only). */
  static async revokeDelegation(
    actor: AuthenticatedUser,
    delegateUid: string,
    options?: { businessId?: string; reason?: unknown; db?: FirebaseFirestore.Firestore; nowMs?: number; correlationId?: string }
  ): Promise<{ ok: true; delegation: DeviceDelegationSummary } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const role = String(actor.role || "").trim().toUpperCase();
    const requestedBiz = String(options?.businessId || "").trim();

    if (!actor.isSuperAdmin && role !== "OWNER") {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_ROLE",
        message: "Seul OWNER ou SUPER_ADMIN peut révoquer une délégation."
      };
    }
    if (!actor.isSuperAdmin && requestedBiz && requestedBiz !== actor.business_id) {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_TENANT_ACCESS",
        message: "Impossible de révoquer une délégation d'une autre entreprise."
      };
    }
    const targetBusinessId = actor.isSuperAdmin ? requestedBiz || actor.business_id : actor.business_id;
    const cleanDelegate = String(delegateUid || "").trim();
    const reason = sanitizeReason(options?.reason);
    const id = delegationDocId(targetBusinessId, cleanDelegate);

    return db.runTransaction(async (tx) => {
      const ref = db.collection(DEVICE_DELEGATIONS_COLLECTION).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return { ok: false as const, httpStatus: 404, code: "DELEGATION_NOT_FOUND", message: "Délégation introuvable." };
      }
      const existing = snap.data() as DeviceDelegationDocument;
      if (existing.status === "REVOKED") {
        return { ok: true as const, delegation: { ...existing, effectiveStatus: "REVOKED" as const } };
      }
      const updated: DeviceDelegationDocument = {
        ...existing,
        status: "REVOKED",
        revokedAt: nowIso,
        revokedByUid: actor.uid,
        revokeReason: reason
      };
      tx.set(ref, updated);
      writeForensicTx(tx, db, {
        business_id: targetBusinessId,
        branch_id: existing.branchId ?? null,
        actorUid: actor.uid,
        actorRole: actor.isSuperAdmin ? "SUPER_ADMIN" : "OWNER",
        action: "DEVICE_DELEGATION_REVOKED",
        targetId: id,
        reason,
        outcome: "SUCCESS",
        correlationId: options?.correlationId,
        details: `Délégation d'approbation révoquée pour ${cleanDelegate}.`,
        nowIso,
        afterState: { delegateUid: cleanDelegate, status: "REVOKED", reason }
      });
      return { ok: true as const, delegation: { ...updated, effectiveStatus: "REVOKED" as const } };
    });
  }

  /** Lists device & kiosk governance forensic events strictly scoped to tenant (and branch for MANAGER). */
  static async listGovernanceHistory(
    actor: AuthenticatedUser,
    options?: { businessId?: string; limit?: number; db?: FirebaseFirestore.Firestore }
  ): Promise<{ ok: true; events: GovernanceHistoryEntry[] } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const role = String(actor.role || "").trim().toUpperCase();
    const requestedBiz = String(options?.businessId || "").trim();

    if (!actor.isSuperAdmin && role !== "OWNER" && role !== "AUDITOR" && role !== "MANAGER") {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_ROLE",
        message: "Accès refusé à l'historique de gouvernance des appareils."
      };
    }
    if (!actor.isSuperAdmin && requestedBiz && requestedBiz !== actor.business_id) {
      return {
        ok: false,
        httpStatus: 403,
        code: "FORBIDDEN_TENANT_ACCESS",
        message: "Accès inter-entreprise interdit."
      };
    }
    const targetBusinessId = actor.isSuperAdmin ? requestedBiz || actor.business_id : actor.business_id;
    if (!targetBusinessId) {
      return { ok: false, httpStatus: 400, code: "MISSING_TENANT_CONTEXT", message: "businessId requis." };
    }

    const allowedActions = new Set<string>(GOVERNANCE_FORENSIC_ACTIONS);
    const actorBranch = String(actor.branch_id || actor.branchId || "").trim();
    const maxItems = Math.min(Math.max(1, Number(options?.limit || 50)), 100);

    const snap = await db
      .collection("forensic_logs")
      .where("business_id", "==", targetBusinessId)
      .get();

    const secretMask = /ftdd_[a-zA-Z0-9_-]{8,}|ftdk_[a-zA-Z0-9_-]{8,}/g;
    const events: GovernanceHistoryEntry[] = snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Record<string, any>) }))
      .filter((row: any) => allowedActions.has(String(row.action || "")))
      .filter((row: any) => {
        if (!actor.isSuperAdmin && role === "MANAGER") {
          return Boolean(actorBranch && row.branch_id === actorBranch);
        }
        return true;
      })
      .map((row: any) => ({
        id: row.id,
        timestamp: String(row.timestamp || ""),
        action: String(row.action || ""),
        actorId: String(row.actorId || row.userId || ""),
        actorRole: String(row.userRole || ""),
        business_id: String(row.business_id || targetBusinessId),
        branch_id: row.branch_id ?? null,
        targetId: String(row.targetId || ""),
        reason: typeof row.reason === "string" ? row.reason.replace(secretMask, "[REDACTED]") : null,
        outcome: (row.outcome === "DENIED" ? "DENIED" : "SUCCESS") as "DENIED" | "SUCCESS",
        correlationId: typeof row.correlationId === "string" ? row.correlationId : null,
        details: String(row.details || "").replace(secretMask, "[REDACTED]")
      }))
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, maxItems);

    return { ok: true, events };
  }

  /** Verifies that `presentedDeviceSecret` belongs to an ACTIVE physical device AND an APPROVED + OPERATIONAL binding for `actor`. */
  static async verifyOperationalDevice(
    actor: AuthenticatedUser,
    presentedDeviceSecret: string | null,
    options?: { db?: FirebaseFirestore.Firestore; expectedBranchId?: string | null }
  ): Promise<{ ok: true; binding: TrustedDeviceSummary } | ServiceFailure> {
    if (!presentedDeviceSecret || !presentedDeviceSecret.startsWith("ftdd_")) {
      return {
        ok: false,
        httpStatus: 403,
        code: "DEVICE_REQUIRED",
        message: "Appareil de confiance requis pour cette opération."
      };
    }
    if (!actor?.uid || !actor.business_id) {
      return {
        ok: false,
        httpStatus: 403,
        code: "MISSING_TENANT_CONTEXT",
        message: "Contexte entreprise requis."
      };
    }

    const db = resolveDb(options?.db);
    const hash = hashDeviceSecret(presentedDeviceSecret);
    const devSnap = await db
      .collection(TRUSTED_DEVICES_COLLECTION)
      .where("tokenHash", "==", hash)
      .limit(1)
      .get();

    if (devSnap.docs.length === 0) {
      return {
        ok: false,
        httpStatus: 403,
        code: "DEVICE_INVALID",
        message: "Identifiant d'appareil invalide ou inconnu."
      };
    }

    const dev = devSnap.docs[0].data() as TrustedDeviceDocument;
    if (!safeCompareHexHash(dev.tokenHash, hash)) {
      return {
        ok: false,
        httpStatus: 403,
        code: "DEVICE_INVALID",
        message: "Empreinte d'appareil invalide."
      };
    }
    if (dev.status !== "ACTIVE") {
      return {
        ok: false,
        httpStatus: 403,
        code: "DEVICE_REVOKED",
        message: "Cet appareil physique a été révoqué."
      };
    }

    const bindSnap = await db
      .collection(USER_DEVICE_BINDINGS_COLLECTION)
      .doc(bindingDocId(actor.business_id, actor.uid, dev.deviceId))
      .get();

    if (!bindSnap.exists) {
      return {
        ok: false,
        httpStatus: 403,
        code: "DEVICE_NOT_APPROVED",
        message: "Cet appareil n'est pas associé à votre compte dans cette entreprise."
      };
    }

    const binding = bindSnap.data() as UserDeviceBindingDocument;
    if (binding.status === "REVOKED") {
      return { ok: false, httpStatus: 403, code: "DEVICE_REVOKED", message: "Votre association d'appareil a été révoquée." };
    }
    if (binding.status !== "APPROVED") {
      return { ok: false, httpStatus: 403, code: "DEVICE_NOT_APPROVED", message: "Cet appareil est en attente d'approbation ou refusé." };
    }
    if (binding.scope !== "OPERATIONAL") {
      return { ok: false, httpStatus: 403, code: "DEVICE_PERSONAL_ONLY", message: "Appareil limité à la consultation personnelle." };
    }

    // Branch-scope enforcement for non-executive roles when a branch perimeter applies.
    // Gate SECURITY-02 / F7 (aligned with TILL-03G): MASTER_HEAD_TELLER is NEVER granted implicit
    // multi-branch authority from role alone; it requires a server-verified allowlist on users/{uid}.
    const role = String(actor.role || "").trim().toUpperCase();
    const isExecutiveMultiBranchRole = actor.isSuperAdmin || role === "OWNER" || role === "ADMIN";
    const expectedBranch = String(options?.expectedBranchId || "").trim();
    const actorBranch = String(actor.branch_id || actor.branchId || "").trim();
    if (!isExecutiveMultiBranchRole) {
      if (role === "MASTER_HEAD_TELLER") {
        // F7 (SECURITY-02B): Strictly require a tenant-matched users/{uid} profile with explicit allowlist.
        const userSnap = await db.collection("users").doc(actor.uid).get();
        if (!userSnap.exists) {
          return {
            ok: false,
            httpStatus: 403,
            code: "DEVICE_BRANCH_SCOPE_REQUIRED",
            message: "Profil utilisateur vérifié requis pour cet appareil MASTER_HEAD_TELLER."
          };
        }
        const userData = (userSnap.data() || {}) as Record<string, unknown>;
        const profileBiz = String(
          userData.business_id || userData.businessId || userData.tenant_id || userData.tenantId || ""
        ).trim();
        if (!profileBiz || profileBiz !== actor.business_id) {
          return {
            ok: false,
            httpStatus: 403,
            code: profileBiz ? "DEVICE_TENANT_MISMATCH" : "DEVICE_BRANCH_SCOPE_REQUIRED",
            message: "Le profil MASTER_HEAD_TELLER doit être explicitement rattaché à l'entreprise courante."
          };
        }

        const allowedBranches = new Set<string>();
        const collect = (raw: unknown) => {
          if (Array.isArray(raw)) {
            for (const item of raw) {
              const clean = String(item || "").trim();
              if (clean) allowedBranches.add(clean);
            }
          }
        };
        collect(userData.authorizedBranchIds);
        collect(userData.authorized_branch_ids);
        collect(userData.authorizedBranches);
        collect(userData.authorized_branches);
        const profBr = String(userData.branch_id || userData.branchId || "").trim();
        if (profBr) allowedBranches.add(profBr);

        if (allowedBranches.size === 0) {
          return {
            ok: false,
            httpStatus: 403,
            code: "DEVICE_BRANCH_SCOPE_REQUIRED",
            message: "Périmètre de succursale vérifié requis pour cet appareil MASTER_HEAD_TELLER."
          };
        }
        if (expectedBranch && !binding.branchId) {
          return {
            ok: false,
            httpStatus: 403,
            code: "DEVICE_BRANCH_SCOPE_REQUIRED",
            message: "Cet appareil doit être rattaché à une succursale explicite pour cette opération."
          };
        }
        if (binding.branchId && !allowedBranches.has(binding.branchId)) {
          return {
            ok: false,
            httpStatus: 403,
            code: "DEVICE_BRANCH_MISMATCH",
            message: "Cet appareil n'appartient pas aux succursales autorisées de ce MASTER_HEAD_TELLER."
          };
        }
        if (expectedBranch && !allowedBranches.has(expectedBranch)) {
          return {
            ok: false,
            httpStatus: 403,
            code: "DEVICE_BRANCH_MISMATCH",
            message: "La succursale ciblée n'est pas autorisée pour ce MASTER_HEAD_TELLER."
          };
        }
      } else {
        if (binding.branchId && actorBranch && binding.branchId !== actorBranch) {
          return {
            ok: false,
            httpStatus: 403,
            code: "DEVICE_BRANCH_MISMATCH",
            message: "Cet appareil est rattaché à une autre succursale que votre périmètre actuel."
          };
        }
        if (binding.branchId && expectedBranch && binding.branchId !== expectedBranch) {
          return {
            ok: false,
            httpStatus: 403,
            code: "DEVICE_BRANCH_MISMATCH",
            message: "Cet appareil n'est pas autorisé pour la succursale ciblée."
          };
        }
      }
    }

    return { ok: true, binding: toSummary(binding) };
  }
}
