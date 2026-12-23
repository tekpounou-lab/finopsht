import crypto from "crypto";
import type { Request } from "express";
import { getAdminFirestore } from "../../lib/firebaseAdmin";
import type { AuthenticatedUser } from "../../modules/workflow/approval/serverAuthMiddleware";
import { parseCookieHeader } from "./UniqueSessionService";
import {
  hashDeviceSecret,
  safeCompareHexHash,
  type ServiceFailure
} from "./TrustedDeviceService";

/**
 * FINOPS ERP — FTDS GATE 25C-1: KIOSK DEVICE SERVICE
 *
 * Dedicated Admin-SDK-only enrollment, SHA-256 credential verification,
 * tenant + branch scoping, immediate revocation, and forensic logging for
 * shared physical attendance/badge kiosks.
 *
 * - Raw `ftdk_` secret is returned ONCE at enrollment and NEVER stored in Firestore or logs.
 * - Direct Client SDK access is denied by the catch-all rule in `firestore.rules`.
 */

export const KIOSK_DEVICES_COLLECTION = "kiosk_devices";
export const KIOSK_COOKIE_NAME = "finops_kiosk_token";
export const KIOSK_HEADER_NAME = "x-kiosk-token";
export const KIOSK_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export type KioskDeviceStatus = "ACTIVE" | "REVOKED";

export interface KioskDeviceDocument {
  kioskId: string;
  business_id: string;
  branch_id: string;
  label: string;
  tokenHash: string;
  status: KioskDeviceStatus;
  enrolledByUid: string;
  enrolledByRole: string;
  enrolledAt: string;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
  revokedByUid?: string | null;
}

export interface KioskDeviceSummary {
  kioskId: string;
  business_id: string;
  branch_id: string;
  label: string;
  status: KioskDeviceStatus;
  enrolledByUid: string;
  enrolledByRole: string;
  enrolledAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

function generateKioskId(): string {
  return `kiosk_${crypto.randomBytes(10).toString("hex")}`;
}

function generateOpaqueKioskSecret(): string {
  return `ftdk_${crypto.randomBytes(32).toString("hex")}`;
}

function sanitizeLabel(raw: unknown, fallback = "Borne pointage"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\r\n\t<>]/g, " ").trim().slice(0, 80);
  return cleaned || fallback;
}

function toSummary(doc: KioskDeviceDocument): KioskDeviceSummary {
  return {
    kioskId: doc.kioskId,
    business_id: doc.business_id,
    branch_id: doc.branch_id,
    label: doc.label,
    status: doc.status,
    enrolledByUid: doc.enrolledByUid,
    enrolledByRole: doc.enrolledByRole,
    enrolledAt: doc.enrolledAt,
    lastUsedAt: doc.lastUsedAt ?? null,
    revokedAt: doc.revokedAt ?? null
  };
}

export function readKioskCredential(req: Pick<Request, "headers">): string | null {
  const headerVal = req.headers?.[KIOSK_HEADER_NAME];
  if (typeof headerVal === "string" && headerVal.trim().startsWith("ftdk_")) {
    return headerVal.trim();
  }
  const cookies = parseCookieHeader(req.headers?.cookie);
  const cookieVal = cookies[KIOSK_COOKIE_NAME];
  if (cookieVal && cookieVal.startsWith("ftdk_") && cookieVal.length >= 20) {
    return cookieVal.trim();
  }
  return null;
}

export function buildKioskCookieHeader(
  rawSecret: string,
  options?: { secure?: boolean; maxAgeSeconds?: number }
): string {
  const maxAge = Math.max(0, Math.floor(options?.maxAgeSeconds ?? KIOSK_COOKIE_MAX_AGE_SECONDS));
  const attrs = [
    `${KIOSK_COOKIE_NAME}=${encodeURIComponent(rawSecret)}`,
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

function resolveDb(injected?: FirebaseFirestore.Firestore): FirebaseFirestore.Firestore {
  return injected || getAdminFirestore();
}

function checkKioskAdminAuthority(
  actor: AuthenticatedUser,
  targetBusinessId: string,
  targetBranchId?: string | null
): { allowed: true; effectiveRole: string } | { allowed: false; code: string; message: string } {
  const role = String(actor.role || "").trim().toUpperCase();
  if (actor.isSuperAdmin) return { allowed: true, effectiveRole: "SUPER_ADMIN" };
  if (!actor.business_id || actor.business_id !== targetBusinessId) {
    return { allowed: false, code: "FORBIDDEN_TENANT_ACCESS", message: "Accès inter-entreprise interdit sur les bornes kiosque." };
  }
  if (role === "OWNER") return { allowed: true, effectiveRole: "OWNER" };
  if (role === "MANAGER") {
    const actorBranch = String(actor.branch_id || actor.branchId || "").trim();
    if (!actorBranch || (targetBranchId && actorBranch !== targetBranchId)) {
      return { allowed: false, code: "FORBIDDEN_BRANCH_ACCESS", message: "Un MANAGER ne peut gérer que les bornes de sa succursale." };
    }
    return { allowed: true, effectiveRole: "MANAGER" };
  }
  return { allowed: false, code: "FORBIDDEN_ROLE", message: "Seuls OWNER, MANAGER ou SUPER_ADMIN peuvent gérer les bornes kiosque." };
}

function sanitizeCorrelationId(raw?: unknown): string {
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[^a-zA-Z0-9._:-]/g, "").trim().slice(0, 80);
    if (cleaned.length >= 6) return cleaned;
  }
  return `corr_${crypto.randomBytes(8).toString("hex")}`;
}

function sanitizeReason(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\r\n\t]/g, " ").trim().slice(0, 240);
  return cleaned || null;
}

export class KioskDeviceService {
  /** Enrolls a new physical kiosk terminal and returns its opaque `ftdk_` secret ONCE. */
  static async enrollKiosk(
    actor: AuthenticatedUser,
    input: { businessId?: string; branchId: string; label?: unknown },
    options?: { db?: FirebaseFirestore.Firestore; nowMs?: number; correlationId?: string }
  ): Promise<{ ok: true; kiosk: KioskDeviceSummary; kioskSecret: string } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();
    const correlationId = sanitizeCorrelationId(options?.correlationId);
    const targetBusinessId = actor.isSuperAdmin
      ? String(input.businessId || actor.business_id || "").trim()
      : actor.business_id;
    const branchId = String(input.branchId || "").trim();

    if (!targetBusinessId || !branchId) {
      return { ok: false, httpStatus: 400, code: "INVALID_KIOSK_PARAMS", message: "businessId et branchId sont requis." };
    }

    const auth = checkKioskAdminAuthority(actor, targetBusinessId, branchId);
    if (!auth.allowed) {
      const f = auth as Extract<typeof auth, { allowed: false }>;
      return { ok: false, httpStatus: 403, code: f.code, message: f.message };
    }

    const kioskId = generateKioskId();
    const kioskSecret = generateOpaqueKioskSecret();
    const tokenHash = hashDeviceSecret(kioskSecret);
    const label = sanitizeLabel(input.label);

    await db.runTransaction(async (tx) => {
      const doc: KioskDeviceDocument = {
        kioskId,
        business_id: targetBusinessId,
        branch_id: branchId,
        label,
        tokenHash,
        status: "ACTIVE",
        enrolledByUid: actor.uid,
        enrolledByRole: auth.effectiveRole,
        enrolledAt: nowIso,
        lastUsedAt: null,
        revokedAt: null,
        revokedByUid: null
      };
      tx.set(db.collection(KIOSK_DEVICES_COLLECTION).doc(kioskId), doc);
      tx.set(db.collection("forensic_logs").doc(), {
        timestamp: nowIso,
        actorId: actor.uid,
        userId: actor.uid,
        userRole: auth.effectiveRole,
        business_id: targetBusinessId,
        branch_id: branchId,
        action: "KIOSK_DEVICE_ENROLLED",
        targetId: kioskId,
        reason: null,
        outcome: "SUCCESS",
        correlationId,
        details: `Borne kiosque ${kioskId} enrôlée pour la succursale ${branchId}.`,
        afterState: JSON.stringify({ kioskId, branch_id: branchId, label, status: "ACTIVE" }),
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK"
      });
    });

    return {
      ok: true,
      kiosk: {
        kioskId,
        business_id: targetBusinessId,
        branch_id: branchId,
        label,
        status: "ACTIVE",
        enrolledByUid: actor.uid,
        enrolledByRole: auth.effectiveRole,
        enrolledAt: nowIso,
        lastUsedAt: null,
        revokedAt: null
      },
      kioskSecret
    };
  }

  /** Lists enrolled kiosks strictly within caller authority (never includes `tokenHash`). */
  static async listKiosks(
    actor: AuthenticatedUser,
    options?: { businessId?: string; db?: FirebaseFirestore.Firestore }
  ): Promise<{ ok: true; kiosks: KioskDeviceSummary[] } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const targetBusinessId = actor.isSuperAdmin
      ? String(options?.businessId || actor.business_id || "").trim()
      : actor.business_id;

    if (!targetBusinessId) {
      return { ok: false, httpStatus: 400, code: "MISSING_TENANT_CONTEXT", message: "businessId requis." };
    }

    const auth = checkKioskAdminAuthority(actor, targetBusinessId, null);
    if (!auth.allowed) {
      const f = auth as Extract<typeof auth, { allowed: false }>;
      return { ok: false, httpStatus: 403, code: f.code, message: f.message };
    }

    const snap = await db
      .collection(KIOSK_DEVICES_COLLECTION)
      .where("business_id", "==", targetBusinessId)
      .get();

    const actorBranch = String(actor.branch_id || actor.branchId || "").trim();
    const kiosks = snap.docs
      .map((d) => d.data() as KioskDeviceDocument)
      .filter((k) => (auth.effectiveRole === "MANAGER" ? k.branch_id === actorBranch : true))
      .map(toSummary);

    return { ok: true, kiosks };
  }

  /** Immediately revokes a kiosk credential. */
  static async revokeKiosk(
    actor: AuthenticatedUser,
    kioskId: string,
    options?: { db?: FirebaseFirestore.Firestore; nowMs?: number; reason?: unknown; correlationId?: string }
  ): Promise<{ ok: true; kiosk: KioskDeviceSummary } | ServiceFailure> {
    const db = resolveDb(options?.db);
    const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();
    const cleanId = String(kioskId || "").trim();
    const reason = sanitizeReason(options?.reason);
    const correlationId = sanitizeCorrelationId(options?.correlationId);

    return db.runTransaction(async (tx) => {
      const ref = db.collection(KIOSK_DEVICES_COLLECTION).doc(cleanId);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return { ok: false as const, httpStatus: 404, code: "KIOSK_NOT_FOUND", message: "Borne kiosque introuvable." };
      }
      const existing = snap.data() as KioskDeviceDocument;
      const auth = checkKioskAdminAuthority(actor, existing.business_id, existing.branch_id);
      if (!auth.allowed) {
        const f = auth as Extract<typeof auth, { allowed: false }>;
        return { ok: false as const, httpStatus: 403, code: f.code, message: f.message };
      }

      if (existing.status === "REVOKED") {
        return { ok: true as const, kiosk: toSummary(existing) };
      }

      const updated: KioskDeviceDocument = {
        ...existing,
        status: "REVOKED",
        revokedAt: nowIso,
        revokedByUid: actor.uid
      };
      tx.set(ref, updated);
      tx.set(db.collection("forensic_logs").doc(), {
        timestamp: nowIso,
        actorId: actor.uid,
        userId: actor.uid,
        userRole: auth.effectiveRole,
        business_id: existing.business_id,
        branch_id: existing.branch_id,
        action: "KIOSK_DEVICE_REVOKED",
        targetId: cleanId,
        reason,
        outcome: "SUCCESS",
        correlationId,
        details: `Borne kiosque ${cleanId} révoquée immédiatement.`,
        afterState: JSON.stringify({ kioskId: cleanId, status: "REVOKED", reason }),
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK"
      });
      return { ok: true as const, kiosk: toSummary(updated) };
    });
  }

  /** Verifies a presented `ftdk_` credential against status, tenant, and optional branch. */
  static async verifyKioskCredential(
    presentedSecret: string | null,
    expected: { businessId: string; branchId?: string | null },
    options?: { db?: FirebaseFirestore.Firestore; nowMs?: number }
  ): Promise<{ ok: true; kiosk: KioskDeviceSummary } | ServiceFailure> {
    if (!presentedSecret || !presentedSecret.startsWith("ftdk_")) {
      return { ok: false, httpStatus: 403, code: "KIOSK_CREDENTIAL_REQUIRED", message: "Credential de borne kiosque requis." };
    }
    const db = resolveDb(options?.db);
    const hash = hashDeviceSecret(presentedSecret);
    const snap = await db
      .collection(KIOSK_DEVICES_COLLECTION)
      .where("tokenHash", "==", hash)
      .limit(1)
      .get();

    if (snap.docs.length === 0) {
      return { ok: false, httpStatus: 403, code: "KIOSK_CREDENTIAL_INVALID", message: "Credential de borne inconnu." };
    }
    const kiosk = snap.docs[0].data() as KioskDeviceDocument;
    if (!safeCompareHexHash(kiosk.tokenHash, hash)) {
      return { ok: false, httpStatus: 403, code: "KIOSK_CREDENTIAL_INVALID", message: "Empreinte de borne invalide." };
    }
    if (kiosk.status !== "ACTIVE") {
      return { ok: false, httpStatus: 403, code: "KIOSK_REVOKED", message: "Cette borne kiosque a été révoquée." };
    }
    if (!expected.businessId || kiosk.business_id !== expected.businessId) {
      return { ok: false, httpStatus: 403, code: "KIOSK_TENANT_MISMATCH", message: "Borne kiosque associée à une autre entreprise." };
    }
    if (expected.branchId && kiosk.branch_id !== expected.branchId) {
      return { ok: false, httpStatus: 403, code: "KIOSK_BRANCH_MISMATCH", message: "Borne kiosque associée à une autre succursale." };
    }

    return { ok: true, kiosk: toSummary(kiosk) };
  }
}
