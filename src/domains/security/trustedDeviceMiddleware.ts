import type { NextFunction, Response } from "express";
import { getAdminFirestore } from "../../lib/firebaseAdmin";
import type { AuthenticatedRequest } from "../../modules/workflow/approval/serverAuthMiddleware";
import { UniqueSessionService, readUniqueSessionCookies } from "./UniqueSessionService";
import {
  DEFAULT_REAUTH_MAX_AGE_SECONDS,
  TrustedDeviceService,
  TrustedDeviceSummary,
  readDeviceCookie
} from "./TrustedDeviceService";
import {
  KioskDeviceService,
  KioskDeviceSummary,
  readKioskCredential
} from "./KioskDeviceService";

export interface TrustedDeviceRequest extends AuthenticatedRequest {
  trustedDevice?: TrustedDeviceSummary;
  kioskDevice?: KioskDeviceSummary;
}

export type TrustedDeviceEnforcementMode = "report" | "strict";

/**
 * Authoritative server-side enforcement flag (`FTDS_TRUSTED_DEVICE_ENFORCEMENT`).
 * - Returns `"strict"` ONLY when explicitly configured as `strict`.
 * - Defaults to `"report"` (including Production when unset) so pilot rollout is safe.
 * - Never reads headers, query params, cookies, or body.
 */
export function resolveTrustedDeviceEnforcementMode(): TrustedDeviceEnforcementMode {
  const raw = String(process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT || "").trim().toLowerCase();
  return raw === "strict" ? "strict" : "report";
}

function extractRequestedBranchId(req: TrustedDeviceRequest): string | null {
  const b = req.body || {};
  if (typeof b.branchId === "string" && b.branchId.trim()) return b.branchId.trim();
  if (typeof b.branch_id === "string" && b.branch_id.trim()) return b.branch_id.trim();
  return null;
}

async function logReportModeEvent(
  req: TrustedDeviceRequest,
  action: string,
  code: string,
  details: string
): Promise<void> {
  try {
    const db = getAdminFirestore();
    await db.collection("forensic_logs").add({
      timestamp: new Date().toISOString(),
      actorId: req.user?.uid || "UNKNOWN",
      userId: req.user?.uid || "UNKNOWN",
      userRole: String(req.user?.role || "UNKNOWN"),
      business_id: req.user?.business_id || "global",
      action,
      errorCode: code,
      method: req.method,
      path: req.originalUrl || req.path || "",
      details,
      severity: "WARNING",
      enforcementMode: "report",
      source: "SERVER_ADMIN_SDK"
    });
  } catch (err: any) {
    console.warn("[TrustedDeviceMiddleware] Report-mode audit log skipped:", err?.message || "unknown");
  }
}

/**
 * FINOPS ERP — FTDS GATE 25C: `requireRecentReauth`
 *
 * Strictly verifies server-decoded Firebase `auth_time` (epoch seconds on `req.user.authTime`).
 * Never accepts any client-supplied timestamp.
 */
export function requireRecentReauth(maxAgeSeconds: number = DEFAULT_REAUTH_MAX_AGE_SECONDS) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const authTime = req.user?.authTime;
    if (typeof authTime !== "number" || !Number.isFinite(authTime)) {
      return res.status(401).json({
        error: "REAUTH_REQUIRED",
        code: "REAUTH_REQUIRED",
        message: "Réauthentification récente requise pour cette opération sensible."
      });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const ageSec = nowSec - authTime;
    if (ageSec < -60 || ageSec > maxAgeSeconds) {
      return res.status(401).json({
        error: "REAUTH_REQUIRED",
        code: "REAUTH_REQUIRED",
        message: "Votre authentification est trop ancienne. Veuillez vous réauthentifier."
      });
    }

    return next();
  };
}

/**
 * FINOPS ERP — FTDS GATE 25C-2: `requireTrustedOperationalDevice`
 *
 * Honors `FTDS_TRUSTED_DEVICE_ENFORCEMENT=report|strict`:
 * - `strict`: blocks (`403`) without ACTIVE device + APPROVED + OPERATIONAL binding (& branch scope).
 * - `report` (default): audits `TRUSTED_DEVICE_REPORT_WOULD_BLOCK` to `forensic_logs` without blocking.
 *
 * Must be placed AFTER `authenticateToken` and `requireActiveUniqueSession`.
 */
export async function requireTrustedOperationalDevice(
  req: TrustedDeviceRequest,
  res: Response,
  next: NextFunction
) {
  if (!req.user?.uid) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      code: "UNAUTHORIZED",
      message: "Authentification requise."
    });
  }

  const mode = resolveTrustedDeviceEnforcementMode();
  const secret = readDeviceCookie(req);
  if (!secret) {
    if (mode === "report") {
      await logReportModeEvent(
        req,
        "TRUSTED_DEVICE_REPORT_WOULD_BLOCK",
        "DEVICE_REQUIRED",
        "Opération autorisée en mode report : aucun cookie finops_device_token valide présenté."
      );
      return next();
    }
    return res.status(403).json({
      error: "DEVICE_REQUIRED",
      code: "DEVICE_REQUIRED",
      message: "Appareil de confiance requis pour cette opération."
    });
  }

  try {
    const result = await TrustedDeviceService.verifyOperationalDevice(req.user, secret, {
      expectedBranchId: extractRequestedBranchId(req)
    });
    if (!result.ok) {
      const failure = result as Extract<typeof result, { ok: false }>;
      if (mode === "report") {
        await logReportModeEvent(
          req,
          "TRUSTED_DEVICE_REPORT_WOULD_BLOCK",
          failure.code,
          `Opération autorisée en mode report : ${failure.message}`
        );
        return next();
      }
      return res.status(failure.httpStatus).json({
        error: failure.code,
        code: failure.code,
        message: failure.message
      });
    }

    req.trustedDevice = result.binding;
    return next();
  } catch (err: any) {
    console.error("[TrustedDeviceMiddleware] Verification error:", err?.message || "unknown");
    if (mode === "report") {
      return next();
    }
    return res.status(503).json({
      error: "DEVICE_STORE_UNAVAILABLE",
      code: "DEVICE_STORE_UNAVAILABLE",
      message: "Impossible de vérifier l'appareil de confiance."
    });
  }
}

/**
 * FINOPS ERP — FTDS GATE 25C-2: `requireKioskOrTrustedDevice`
 *
 * Wired on the 3 shared-kiosk endpoints (`/api/attendance/check-in`,
 * `/api/attendance/check-out`, `/api/staff/badges/verify`):
 * - Path A (Registered Kiosk): valid `ftdk_` credential matching `ACTIVE` kiosk for tenant (& branch if provided).
 *   A presented invalid/revoked/cross-tenant/wrong-branch kiosk credential is ALWAYS rejected (even in report mode).
 * - Path B (Trusted Back-office/Mobile): active unique session (`finops_auth_sid`) + approved operational device (`finops_device_token`).
 * - Neither credential presented:
 *   - `strict`: 403 `KIOSK_OR_TRUSTED_DEVICE_REQUIRED`.
 *   - `report`: logs `KIOSK_OR_TRUSTED_DEVICE_REPORT_WOULD_BLOCK` and allows through without weakening auth/HMAC/tenant checks.
 */
export async function requireKioskOrTrustedDevice(
  req: TrustedDeviceRequest,
  res: Response,
  next: NextFunction
) {
  if (!req.user?.uid || !req.user.business_id) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      code: "UNAUTHORIZED",
      message: "Authentification requise."
    });
  }

  const mode = resolveTrustedDeviceEnforcementMode();
  const requestedBranch = extractRequestedBranchId(req);

  const kioskSecret = readKioskCredential(req);
  if (kioskSecret) {
    try {
      const kRes = await KioskDeviceService.verifyKioskCredential(kioskSecret, {
        businessId: req.user.business_id,
        branchId: requestedBranch
      });
      if (!kRes.ok) {
        const failure = kRes as Extract<typeof kRes, { ok: false }>;
        return res.status(failure.httpStatus).json({
          error: failure.code,
          code: failure.code,
          message: failure.message
        });
      }
      req.kioskDevice = kRes.kiosk;
      return next();
    } catch (err: any) {
      console.error("[KioskOrDeviceMiddleware] Kiosk check error:", err?.message || "unknown");
      return res.status(503).json({
        error: "KIOSK_STORE_UNAVAILABLE",
        code: "KIOSK_STORE_UNAVAILABLE",
        message: "Impossible de vérifier la borne kiosque."
      });
    }
  }

  const sessionCookies = readUniqueSessionCookies(req);
  const deviceSecret = readDeviceCookie(req);

  // Gate 25E: If any session cookie IS presented, ALWAYS verify candidates immediately (even if device cookie is absent or in report mode).
  if (sessionCookies.length > 0) {
    try {
      const sessRes = await UniqueSessionService.verifyActiveUniqueSession(req.user, sessionCookies);
      if (!sessRes.ok) {
        const f = sessRes as Extract<typeof sessRes, { ok: false }>;
        return res.status(f.httpStatus).json({ error: f.code, code: f.code, message: f.message });
      }
    } catch (err: any) {
      console.error("[KioskOrDeviceMiddleware] Session check error:", err?.message || "unknown");
      return res.status(503).json({
        error: "SESSION_STORE_UNAVAILABLE",
        code: "SESSION_STORE_UNAVAILABLE",
        message: "Service de session momentanément indisponible."
      });
    }
  }

  if (sessionCookies.length === 0 || !deviceSecret) {
    if (mode === "report") {
      await logReportModeEvent(
        req,
        "KIOSK_OR_TRUSTED_DEVICE_REPORT_WOULD_BLOCK",
        "KIOSK_OR_TRUSTED_DEVICE_REQUIRED",
        "Pointage/scan autorisé en mode report : ni borne kiosque ni appareil de confiance présenté."
      );
      return next();
    }
    return res.status(403).json({
      error: "KIOSK_OR_TRUSTED_DEVICE_REQUIRED",
      code: "KIOSK_OR_TRUSTED_DEVICE_REQUIRED",
      message: "Borne kiosque enrôlée ou appareil de confiance avec session active requis."
    });
  }

  try {
    const devRes = await TrustedDeviceService.verifyOperationalDevice(req.user, deviceSecret, {
      expectedBranchId: requestedBranch
    });
    if (!devRes.ok) {
      const f = devRes as Extract<typeof devRes, { ok: false }>;
      if (mode === "report") {
        await logReportModeEvent(
          req,
          "KIOSK_OR_TRUSTED_DEVICE_REPORT_WOULD_BLOCK",
          f.code,
          `Pointage/scan autorisé en mode report : ${f.message}`
        );
        return next();
      }
      return res.status(f.httpStatus).json({ error: f.code, code: f.code, message: f.message });
    }
    req.trustedDevice = devRes.binding;
    return next();
  } catch (err: any) {
    console.error("[KioskOrDeviceMiddleware] Device/session check error:", err?.message || "unknown");
    if (mode === "report") {
      return next();
    }
    return res.status(503).json({
      error: "DEVICE_STORE_UNAVAILABLE",
      code: "DEVICE_STORE_UNAVAILABLE",
      message: "Service de sécurité momentanément indisponible."
    });
  }
}
