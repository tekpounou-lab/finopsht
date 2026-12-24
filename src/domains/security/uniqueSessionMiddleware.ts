import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../../modules/workflow/approval/serverAuthMiddleware";
import {
  UniqueSessionService,
  UniqueSessionStoreError,
  UniqueSessionSummary,
  readUniqueSessionCookies
} from "./UniqueSessionService";

export interface UniqueSessionRequest extends AuthenticatedRequest {
  uniqueSession?: UniqueSessionSummary;
}

/**
 * FINOPS ERP — FTDS GATE 25B-1: `requireActiveUniqueSession`
 *
 * Enforces that the authenticated caller holds the single active server-side session
 * (`auth_sessions/{uid}`) matching their server-issued HttpOnly `finops_auth_sid` cookie.
 *
 * Intentionally does NOT include `requireTrustedDevice` or `requireRecentReauth`
 * (deferred to subsequent FTDS gates).
 *
 * Must be placed AFTER `authenticateToken` or `authenticateIdentityOnly`.
 * Never mount on `/api/audit/forensic-logs` so security denials remain auditable.
 */
export async function requireActiveUniqueSession(
  req: UniqueSessionRequest,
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

  const candidateCookies = readUniqueSessionCookies(req);
  if (candidateCookies.length === 0) {
    return res.status(401).json({
      error: "SESSION_REQUIRED",
      code: "SESSION_REQUIRED",
      message: "Session active requise sur ce navigateur."
    });
  }

  try {
    const result = await UniqueSessionService.verifyActiveUniqueSession(req.user, candidateCookies);
    if (!result.ok) {
      const failure = result as Extract<typeof result, { ok: false }>;
      return res.status(failure.httpStatus).json({
        error: failure.code,
        code: failure.code,
        message: failure.message
      });
    }

    req.uniqueSession = result.session;
    return next();
  } catch (err: any) {
    if (err instanceof UniqueSessionStoreError) {
      console.error("[UniqueSessionMiddleware] Store unavailable:", err.message);
      return res.status(503).json({
        error: "SESSION_STORE_UNAVAILABLE",
        code: "SESSION_STORE_UNAVAILABLE",
        message: "Service de session momentanément indisponible."
      });
    }
    console.error("[UniqueSessionMiddleware] Verification error:", err?.message || "unknown");
    return res.status(503).json({
      error: "SESSION_STORE_UNAVAILABLE",
      code: "SESSION_STORE_UNAVAILABLE",
      message: "Impossible de vérifier la session active."
    });
  }
}
