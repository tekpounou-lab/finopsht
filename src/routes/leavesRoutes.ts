import { Router, Response } from "express";
import {
  authenticateToken,
  AuthenticatedRequest,
} from "../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../modules/runtime/FinopsException";
import { getAdminFirestore } from "../lib/firebaseAdmin";
import { classifyFirebaseBackendError } from "../lib/firebaseErrorClassifier";
import { ServerLeavesService } from "../domains/leaves/ServerLeavesService";

export const leavesRouter = Router();

function mapLeavesErrorStatus(code: string): number {
  if (code === "UNAUTHORIZED" || code === "UNAUTHENTICATED_ACTOR") {
    return 401;
  }
  if (code === "INVALID_CURSOR" || code === "INVALID_LIMIT") {
    return 400;
  }
  if (
    code === "CROSS_TENANT_LEAVES_DENIED" ||
    code === "CROSS_TENANT_ATTENDANCE_DENIED" ||
    code === "FORBIDDEN_LEAVES_ROLE" ||
    code === "BRANCH_SCOPE_VIOLATION" ||
    code === "MISSING_TENANT_CONTEXT" ||
    code === "IDENTITY_SPOOFING_DETECTED" ||
    code === "INVALID_EMPLOYEE_LINK" ||
    code === "ROLE_SPOOFING_DETECTED" ||
    code === "INACTIVE_ACTOR" ||
    code === "INVALID_OR_MISSING_ROLE"
  ) {
    return 403;
  }
  if (
    code === "AUTH_VERIFICATION_UNAVAILABLE" ||
    code === "FIRESTORE_QUOTA_EXCEEDED" ||
    code === "FIRESTORE_PERMISSION_DENIED" ||
    code === "WIF_AUTH_FAILED" ||
    code === "VERCEL_WIF_OIDC_UNAVAILABLE" ||
    code === "VERCEL_WIF_TOKEN_EXCHANGE_FAILED" ||
    code === "VERCEL_WIF_TOKEN_ERROR" ||
    code === "FIREBASE_ADMIN_INVALID_WIF_CONFIG" ||
    code === "FIREBASE_ADMIN_CREDENTIALS_UNAVAILABLE" ||
    code === "FIREBASE_ADMIN_INCOMPLETE_ENV" ||
    code === "FIREBASE_ADMIN_INIT_ERROR" ||
    code === "FIREBASE_ADMIN_INVALID_KEY_FORMAT" ||
    code === "FIREBASE_ADMIN_INVALID_SERVICE_ACCOUNT_KEY" ||
    code === "FIREBASE_ADMIN_PROJECT_MISMATCH" ||
    code === "ADC_INITIALIZATION_FAILED" ||
    code === "FIRESTORE_DATABASE_ID_REQUIRED" ||
    code === "NETWORK_UNAVAILABLE"
  ) {
    return 503;
  }
  return 500;
}

function handleLeavesRouteError(res: Response, err: unknown): void {
  const classified = classifyFirebaseBackendError(err);

  if (err instanceof FinopsException) {
    const status = mapLeavesErrorStatus(err.code);
    if (status === 403) {
      console.warn(`[LeavesRoute] 403 ${err.code}: ${err.message}`);
    } else if (status >= 500) {
      console.error(
        `[LeavesRoute] ${status} category=${classified.category} code=${err.code} detail=${classified.sanitizedLogDetail}`
      );
    }
    res.status(status).json({
      success: false,
      error: err.code,
      code: err.code,
      category: classified.category,
      message: err.message,
    });
    return;
  }

  if (classified.isInfrastructureError) {
    console.error(
      `[LeavesRoute] 503 category=${classified.category} code=${classified.code} detail=${classified.sanitizedLogDetail}`
    );
    res.status(503).json({
      success: false,
      error: classified.code,
      code: classified.code,
      category: classified.category,
      message: classified.message,
    });
    return;
  }

  console.error(`[LeavesRoute] Unexpected error: ${classified.sanitizedLogDetail}`);
  res.status(500).json({
    success: false,
    error: "INTERNAL_SERVER_ERROR",
    category: classified.category,
    message: "Failed to process leaves request.",
  });
}

leavesRouter.get(
  "/scoped",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required.",
        });
      }

      const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
      const rawBiz =
        typeof req.query.businessId === "string"
          ? req.query.businessId
          : typeof req.query.business_id === "string"
            ? req.query.business_id
            : undefined;

      const adminDb = getAdminFirestore();
      const result = await ServerLeavesService.getScopedLeavesWithAdmin(
        adminDb,
        req.user,
        {
          businessId: rawBiz,
          branchId: typeof req.query.branchId === "string" ? req.query.branchId : undefined,
          status: typeof req.query.status === "string" ? req.query.status : undefined,
          limit: rawLimit,
          cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
        }
      );

      return res.status(200).json({
        success: true,
        ...result,
      });
    } catch (err) {
      handleLeavesRouteError(res, err);
    }
  }
);
