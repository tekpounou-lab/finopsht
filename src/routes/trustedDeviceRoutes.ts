import crypto from "crypto";
import { Router, Response } from "express";
import {
  authenticateIdentityOnly,
  authenticateToken,
  AuthenticatedRequest
} from "../modules/workflow/approval/serverAuthMiddleware";
import { shouldUseSecureCookie } from "../domains/security/UniqueSessionService";
import { requireActiveUniqueSession } from "../domains/security/uniqueSessionMiddleware";
import {
  DEFAULT_REAUTH_MAX_AGE_SECONDS,
  TrustedDeviceService,
  buildDeviceCookieHeader,
  readDeviceCookie
} from "../domains/security/TrustedDeviceService";
import {
  KioskDeviceService,
  buildKioskCookieHeader,
  readKioskCredential
} from "../domains/security/KioskDeviceService";
import { requireRecentReauth } from "../domains/security/trustedDeviceMiddleware";

/**
 * FINOPS ERP — FTDS GATE 25C-1: Trusted Devices & Kiosk Devices Routes
 *
 * Mounted at:
 * - `/api/security/devices` -> `trustedDeviceRouter`
 * - `/api/security/kiosks`  -> `kioskDeviceRouter`
 *
 * All privileged mutations enforce `authenticateToken`, `requireActiveUniqueSession`,
 * and `requireRecentReauth(300)`. Raw device secrets (`ftdd_`) are ONLY issued via
 * HttpOnly cookie (never in JSON body or localStorage).
 */

export const trustedDeviceRouter = Router();
export const kioskDeviceRouter = Router();

function sendFailure(res: Response, failure: { httpStatus: number; code: string; message: string }) {
  return res.status(failure.httpStatus).json({
    success: false,
    error: failure.code,
    code: failure.code,
    message: failure.message
  });
}

function resolveCorrelationId(req: AuthenticatedRequest): string {
  const raw = req.headers?.["x-correlation-id"];
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[^a-zA-Z0-9._:-]/g, "").trim().slice(0, 80);
    if (cleaned.length >= 6) return cleaned;
  }
  return `corr_${crypto.randomBytes(8).toString("hex")}`;
}

// POST /api/security/devices/register
trustedDeviceRouter.post(
  "/register",
  authenticateIdentityOnly,
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (!req.user?.uid) {
      return sendFailure(res, { httpStatus: 401, code: "UNAUTHORIZED", message: "Authentification requise." });
    }

    try {
      const existingCookieSecret = readDeviceCookie(req);
      const result = await TrustedDeviceService.registerDevice(req.user, existingCookieSecret, {
        label: req.body?.label,
        userAgent: req.headers["user-agent"],
        requestedScope: req.body?.scope,
        bootstrapOwnerDevice: req.body?.bootstrapOwnerDevice === true,
        reauthMaxAgeSeconds: DEFAULT_REAUTH_MAX_AGE_SECONDS,
        correlationId: resolveCorrelationId(req)
      });

      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }

      if (result.deviceCookieSecret) {
        res.append(
          "Set-Cookie",
          buildDeviceCookieHeader(result.deviceCookieSecret, {
            secure: shouldUseSecureCookie(req)
          })
        );
      }

      return res.status(result.httpStatus).json({
        success: true,
        binding: result.binding,
        reusedDevice: result.reusedDevice,
        bootstrapped: result.bootstrapped
      });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] register failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Erreur interne lors de l'enregistrement de l'appareil."
      });
    }
  }
);

// GET /api/security/devices/mine
trustedDeviceRouter.get(
  "/mine",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const devices = await TrustedDeviceService.listMyDevices(req.user!);
      return res.status(200).json({ success: true, devices });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] mine failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Impossible de charger vos appareils."
      });
    }
  }
);

// GET /api/security/devices/pending
trustedDeviceRouter.get(
  "/pending",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const bizOverride = typeof req.query?.businessId === "string" ? req.query.businessId.trim() : undefined;
      const result = await TrustedDeviceService.listPendingDevices(req.user!, {
        businessId: bizOverride
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, devices: result.devices });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] pending failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Impossible de charger les appareils en attente."
      });
    }
  }
);

// POST /api/security/devices/:bindingId/approve
trustedDeviceRouter.post(
  "/:bindingId/approve",
  authenticateToken,
  requireActiveUniqueSession,
  requireRecentReauth(DEFAULT_REAUTH_MAX_AGE_SECONDS),
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await TrustedDeviceService.approveBinding(req.user!, req.params.bindingId, {
        scope: req.body?.scope,
        reason: req.body?.reason,
        correlationId: resolveCorrelationId(req)
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, binding: result.binding });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] approve failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Erreur interne lors de l'approbation de l'appareil."
      });
    }
  }
);

// POST /api/security/devices/:bindingId/reject
trustedDeviceRouter.post(
  "/:bindingId/reject",
  authenticateToken,
  requireActiveUniqueSession,
  requireRecentReauth(DEFAULT_REAUTH_MAX_AGE_SECONDS),
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await TrustedDeviceService.rejectBinding(req.user!, req.params.bindingId, {
        reason: req.body?.reason,
        correlationId: resolveCorrelationId(req)
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, binding: result.binding });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] reject failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Erreur interne lors du refus de l'appareil."
      });
    }
  }
);

// POST /api/security/devices/:bindingId/revoke
trustedDeviceRouter.post(
  "/:bindingId/revoke",
  authenticateToken,
  requireActiveUniqueSession,
  requireRecentReauth(DEFAULT_REAUTH_MAX_AGE_SECONDS),
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await TrustedDeviceService.revokeBinding(req.user!, req.params.bindingId, {
        reason: req.body?.reason,
        correlationId: resolveCorrelationId(req)
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, binding: result.binding });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] revoke failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Erreur interne lors de la révocation de l'appareil."
      });
    }
  }
);

// POST /api/security/devices/physical/:deviceId/revoke
trustedDeviceRouter.post(
  "/physical/:deviceId/revoke",
  authenticateToken,
  requireActiveUniqueSession,
  requireRecentReauth(DEFAULT_REAUTH_MAX_AGE_SECONDS),
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const bizOverride = typeof req.body?.businessId === "string" ? req.body.businessId.trim() : undefined;
      const result = await TrustedDeviceService.revokePhysicalDevice(req.user!, req.params.deviceId, {
        businessId: bizOverride,
        reason: req.body?.reason,
        correlationId: resolveCorrelationId(req)
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({
        success: true,
        deviceId: result.deviceId,
        revokedBindings: result.revokedBindings,
        physicalRevoked: result.physicalRevoked
      });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] revokePhysicalDevice failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Erreur interne lors de la révocation de l'appareil physique."
      });
    }
  }
);

// GET /api/security/devices/delegations
trustedDeviceRouter.get(
  "/delegations",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const bizOverride = typeof req.query?.businessId === "string" ? req.query.businessId.trim() : undefined;
      const result = await TrustedDeviceService.listDelegations(req.user!, {
        businessId: bizOverride
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, delegations: result.delegations });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] listDelegations failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Impossible de charger les délégations."
      });
    }
  }
);

// GET /api/security/devices/history
trustedDeviceRouter.get(
  "/history",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const bizOverride = typeof req.query?.businessId === "string" ? req.query.businessId.trim() : undefined;
      const rawLimit = Number(req.query?.limit);
      const result = await TrustedDeviceService.listGovernanceHistory(req.user!, {
        businessId: bizOverride,
        limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, events: result.events });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] history failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Impossible de charger l'historique de gouvernance."
      });
    }
  }
);

// POST /api/security/devices/delegations
trustedDeviceRouter.post(
  "/delegations",
  authenticateToken,
  requireActiveUniqueSession,
  requireRecentReauth(DEFAULT_REAUTH_MAX_AGE_SECONDS),
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const rawExp = req.body?.expiresAtMs;
      const expiresAtMs =
        typeof rawExp === "number"
          ? rawExp
          : typeof req.body?.expiresAt === "string"
            ? Date.parse(req.body.expiresAt)
            : NaN;

      const rawStart = req.body?.startsAtMs;
      const startsAtMs =
        typeof rawStart === "number"
          ? rawStart
          : typeof req.body?.startsAt === "string" && req.body.startsAt.trim()
            ? Date.parse(req.body.startsAt)
            : undefined;

      const result = await TrustedDeviceService.grantDelegation(
        req.user!,
        String(req.body?.delegateUid || ""),
        expiresAtMs,
        {
          businessId: typeof req.body?.businessId === "string" ? req.body.businessId.trim() : undefined,
          branchId: typeof req.body?.branchId === "string" ? req.body.branchId.trim() : null,
          startsAtMs: typeof startsAtMs === "number" && Number.isFinite(startsAtMs) ? startsAtMs : undefined,
          permissions: req.body?.permissions,
          correlationId: resolveCorrelationId(req)
        }
      );
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(201).json({ success: true, delegation: result.delegation });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] grantDelegation failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Erreur interne lors de la création de délégation."
      });
    }
  }
);

// DELETE /api/security/devices/delegations/:delegateUid
trustedDeviceRouter.delete(
  "/delegations/:delegateUid",
  authenticateToken,
  requireActiveUniqueSession,
  requireRecentReauth(DEFAULT_REAUTH_MAX_AGE_SECONDS),
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const bizOverride =
        typeof req.query?.businessId === "string"
          ? req.query.businessId.trim()
          : typeof req.body?.businessId === "string"
            ? req.body.businessId.trim()
            : undefined;
      const result = await TrustedDeviceService.revokeDelegation(req.user!, req.params.delegateUid, {
        businessId: bizOverride,
        reason: req.body?.reason,
        correlationId: resolveCorrelationId(req)
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, delegation: result.delegation });
    } catch (err: any) {
      console.error("[TrustedDeviceAPI] revokeDelegation failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "DEVICE_INTERNAL_ERROR",
        message: "Erreur interne lors de la révocation de délégation."
      });
    }
  }
);

// POST /api/security/kiosks/enroll
kioskDeviceRouter.post(
  "/enroll",
  authenticateToken,
  requireActiveUniqueSession,
  requireRecentReauth(DEFAULT_REAUTH_MAX_AGE_SECONDS),
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await KioskDeviceService.enrollKiosk(req.user!, {
        businessId: typeof req.body?.businessId === "string" ? req.body.businessId.trim() : undefined,
        branchId: String(req.body?.branchId || req.body?.branch_id || ""),
        label: req.body?.label
      }, { correlationId: resolveCorrelationId(req) });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }

      if (req.body?.issueCookie !== false) {
        res.append(
          "Set-Cookie",
          buildKioskCookieHeader(result.kioskSecret, {
            secure: shouldUseSecureCookie(req)
          })
        );
      }

      return res.status(201).json({
        success: true,
        kiosk: result.kiosk,
        // Returned ONCE for headless/dedicated kiosk provisioning; NEVER stored in Firestore or logged.
        kioskSecret: result.kioskSecret
      });
    } catch (err: any) {
      console.error("[KioskDeviceAPI] enroll failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "KIOSK_INTERNAL_ERROR",
        message: "Erreur interne lors de l'enrôlement de la borne."
      });
    }
  }
);

// GET /api/security/kiosks
kioskDeviceRouter.get(
  "/",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const bizOverride = typeof req.query?.businessId === "string" ? req.query.businessId.trim() : undefined;
      const result = await KioskDeviceService.listKiosks(req.user!, { businessId: bizOverride });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, kiosks: result.kiosks });
    } catch (err: any) {
      console.error("[KioskDeviceAPI] list failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "KIOSK_INTERNAL_ERROR",
        message: "Impossible de charger les bornes kiosque."
      });
    }
  }
);

// GET /api/security/kiosks/current (read-only server verification of the browser's HttpOnly kiosk credential)
kioskDeviceRouter.get(
  "/current",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const secret = readKioskCredential(req);
      const requestedBranch =
        typeof req.query?.branchId === "string" && req.query.branchId.trim()
          ? req.query.branchId.trim()
          : null;
      const result = await KioskDeviceService.verifyKioskCredential(secret, {
        businessId: req.user!.business_id,
        branchId: requestedBranch
      });
      if (!result.ok) {
        const f = result as Extract<typeof result, { ok: false }>;
        return res.status(200).json({
          success: true,
          enrolled: false,
          code: f.code,
          message: f.message
        });
      }
      return res.status(200).json({
        success: true,
        enrolled: true,
        kiosk: result.kiosk
      });
    } catch (err: any) {
      console.error("[KioskDeviceAPI] current status failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "KIOSK_INTERNAL_ERROR",
        message: "Impossible de vérifier l'état de cette borne."
      });
    }
  }
);

// POST /api/security/kiosks/:kioskId/revoke
kioskDeviceRouter.post(
  "/:kioskId/revoke",
  authenticateToken,
  requireActiveUniqueSession,
  requireRecentReauth(DEFAULT_REAUTH_MAX_AGE_SECONDS),
  async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await KioskDeviceService.revokeKiosk(req.user!, req.params.kioskId, {
        reason: req.body?.reason,
        correlationId: resolveCorrelationId(req)
      });
      if (!result.ok) {
        return sendFailure(res, result as Extract<typeof result, { ok: false }>);
      }
      return res.status(200).json({ success: true, kiosk: result.kiosk });
    } catch (err: any) {
      console.error("[KioskDeviceAPI] revoke failed:", err?.message || "unknown");
      return sendFailure(res, {
        httpStatus: 500,
        code: "KIOSK_INTERNAL_ERROR",
        message: "Erreur interne lors de la révocation de la borne."
      });
    }
  }
);
