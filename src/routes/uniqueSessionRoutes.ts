import { Router, Response } from "express";
import {
  authenticateIdentityOnly,
  AuthenticatedRequest
} from "../modules/workflow/approval/serverAuthMiddleware";
import {
  UniqueSessionService,
  UniqueSessionStoreError,
  buildAllClearSessionCookieHeaders,
  buildSessionCookieHeader,
  readUniqueSessionCookies,
  shouldUseSecureCookie
} from "../domains/security/UniqueSessionService";

/**
 * FINOPS ERP — FTDS GATE 25B-1: Unique Session API Routes
 * Mounted at `/api/security/session`.
 *
 * All routes authenticate with `authenticateIdentityOnly` so pre-tenant onboarding users
 * AND active enterprise members share one consistent UID-global session model.
 * Switching active business never creates a second session.
 */
export const uniqueSessionRouter = Router();

function handleStoreError(res: Response, context: string, err: unknown) {
  const msg = err instanceof Error ? err.message : "unknown";
  console.error(`[UniqueSessionAPI] ${context} failed:`, msg);
  if (err instanceof UniqueSessionStoreError) {
    return res.status(503).json({
      error: "SESSION_STORE_UNAVAILABLE",
      code: "SESSION_STORE_UNAVAILABLE",
      message: "Service de session temporairement indisponible. Réessayez dans un instant."
    });
  }
  return res.status(500).json({
    error: "SESSION_INTERNAL_ERROR",
    code: "SESSION_INTERNAL_ERROR",
    message: "Erreur interne lors de la gestion de session."
  });
}

// POST /api/security/session/claim
uniqueSessionRouter.post("/claim", authenticateIdentityOnly, async (req: AuthenticatedRequest, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.user?.uid) {
    return res.status(401).json({ error: "UNAUTHORIZED", code: "UNAUTHORIZED" });
  }

  try {
    const candidateCookies = readUniqueSessionCookies(req);
    const result = await UniqueSessionService.claimSession(
      req.user,
      candidateCookies.length > 0 ? candidateCookies : null,
      {
        deviceId: req.body?.deviceId
      }
    );

    if (!result.ok) {
      const failure = result as Extract<typeof result, { ok: false }>;
      return res.status(failure.httpStatus).json({
        error: failure.code,
        code: failure.code,
        message: failure.message
      });
    }

    if (result.cookieSecret) {
      res.append(
        "Set-Cookie",
        buildSessionCookieHeader(result.cookieSecret, {
          secure: shouldUseSecureCookie(req)
        })
      );
    }

    return res.status(result.httpStatus).json({
      success: true,
      action: result.action,
      session: result.session
    });
  } catch (err) {
    return handleStoreError(res, "claim", err);
  }
});

// POST /api/security/session/release
uniqueSessionRouter.post("/release", authenticateIdentityOnly, async (req: AuthenticatedRequest, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.user?.uid) {
    return res.status(401).json({ error: "UNAUTHORIZED", code: "UNAUTHORIZED" });
  }

  try {
    const candidateCookies = readUniqueSessionCookies(req);
    const result = await UniqueSessionService.releaseSession(
      req.user,
      candidateCookies.length > 0 ? candidateCookies : null
    );

    if (!result.ok) {
      const failure = result as Extract<typeof result, { ok: false }>;
      return res.status(failure.httpStatus).json({
        error: failure.code,
        code: failure.code,
        message: failure.message
      });
    }

    if (result.clearCookie) {
      for (const header of buildAllClearSessionCookieHeaders({
        secure: shouldUseSecureCookie(req)
      })) {
        res.append("Set-Cookie", header);
      }
    }

    return res.status(result.httpStatus).json({
      success: true,
      released: result.released,
      status: result.status
    });
  } catch (err) {
    return handleStoreError(res, "release", err);
  }
});

// POST /api/security/session/heartbeat
uniqueSessionRouter.post("/heartbeat", authenticateIdentityOnly, async (req: AuthenticatedRequest, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.user?.uid) {
    return res.status(401).json({ error: "UNAUTHORIZED", code: "UNAUTHORIZED" });
  }

  try {
    const candidateCookies = readUniqueSessionCookies(req);
    const result = await UniqueSessionService.heartbeatSession(
      req.user,
      candidateCookies.length > 0 ? candidateCookies : null
    );

    if (!result.ok) {
      const failure = result as Extract<typeof result, { ok: false }>;
      return res.status(failure.httpStatus).json({
        error: failure.code,
        code: failure.code,
        message: failure.message
      });
    }

    return res.status(result.httpStatus).json({
      success: true,
      renewed: result.renewed,
      session: result.session
    });
  } catch (err) {
    return handleStoreError(res, "heartbeat", err);
  }
});

// GET /api/security/session/status
uniqueSessionRouter.get("/status", authenticateIdentityOnly, async (req: AuthenticatedRequest, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.user?.uid) {
    return res.status(401).json({ error: "UNAUTHORIZED", code: "UNAUTHORIZED" });
  }

  try {
    const candidateCookies = readUniqueSessionCookies(req);
    const result = await UniqueSessionService.getSessionStatus(
      req.user,
      candidateCookies.length > 0 ? candidateCookies : null
    );
    return res.status(200).json({
      success: true,
      ...result
    });
  } catch (err) {
    return handleStoreError(res, "status", err);
  }
});
