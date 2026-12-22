import { Router, Response } from "express";
import {
  authenticateToken,
  AuthenticatedRequest
} from "../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../modules/runtime/FinopsException";
import { getAdminFirestore } from "../lib/firebaseAdmin";
import { classifyFirebaseBackendError } from "../lib/firebaseErrorClassifier";
import { ServerAttendanceService } from "../domains/attendance/ServerAttendanceService";
import { requireActiveUniqueSession } from "../domains/security/uniqueSessionMiddleware";
import {
  requireKioskOrTrustedDevice,
  requireTrustedOperationalDevice
} from "../domains/security/trustedDeviceMiddleware";

export const attendanceRouter = Router();

function mapAttendanceErrorStatus(code: string): number {
  if (code === "UNAUTHORIZED" || code === "UNAUTHENTICATED_ACTOR") {
    return 401;
  }
  if (
    code === "AUTH_VERIFICATION_UNAVAILABLE" ||
    code === "PAYROLL_LOCK_CHECK_FAILED" ||
    code === "PAYROLL_LOCK_TRUNCATED" ||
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
    code === "NETWORK_UNAVAILABLE" ||
    code === "ATTENDANCE_PERSISTENCE_FAILED" ||
    code === "BADGE_HMAC_SECRET_MISSING" ||
    code === "BADGE_HMAC_SECRET_INVALID"
  ) {
    return 503;
  }
  if (
    code === "CROSS_TENANT_ATTENDANCE_DENIED" ||
    code === "FORBIDDEN_TENANT_CLAIM" ||
    code === "MISSING_TENANT_CONTEXT" ||
    code === "IDENTITY_SPOOFING_DETECTED" ||
    code === "ROLE_SPOOFING_DETECTED" ||
    code === "INACTIVE_ACTOR" ||
    code === "INVALID_OR_MISSING_ROLE" ||
    code === "FORBIDDEN_ATTENDANCE_ROLE" ||
    code === "TELLER_SELF_ATTENDANCE_ONLY" ||
    code === "SELF_ATTENDANCE_ONLY" ||
    code === "BRANCH_SCOPE_VIOLATION" ||
    code === "MISSING_BRANCH_SCOPE" ||
    code === "SUPERVISOR_SCOPE_VIOLATION" ||
    code === "SUPERVISOR_SCOPE_MISSING" ||
    code === "CANNOT_RECORD_HIGHER_PRIVILEGE_TARGET" ||
    code === "OVERRIDE_FORBIDDEN_FOR_ROLE" ||
    code === "DELETE_FORBIDDEN_FOR_ROLE" ||
    code === "ADJUSTMENT_APPROVAL_FORBIDDEN" ||
    code === "MAKER_CHECKER_VIOLATION" ||
    code === "INVALID_BADGE_SIGNATURE" ||
    code === "INVALID_BADGE_HASH" ||
    code === "FORGED_BADGE_PAYLOAD" ||
    code === "BADGE_NOT_ACTIVE" ||
    code === "BADGE_EXPIRED"
  ) {
    return 403;
  }
  if (
    code === "TARGET_EMPLOYEE_NOT_FOUND" ||
    code === "SESSION_NOT_FOUND" ||
    code === "BADGE_NOT_FOUND" ||
    code === "ADJUSTMENT_NOT_FOUND" ||
    code === "ATTENDANCE_NOT_FOUND"
  ) {
    return 404;
  }
  if (
    code === "ALREADY_CHECKED_IN" ||
    code === "SESSION_ALREADY_COMPLETED" ||
    code === "AMBIGUOUS_ACTIVE_BADGES" ||
    code === "ADJUSTMENT_ALREADY_PROCESSED" ||
    code === "IDEMPOTENCY_KEY_CONFLICT" ||
    code === "DUPLICATE_ATTENDANCE_CONFLICT" ||
    code === "DUPLICATE_PENDING_JUSTIFICATION" ||
    code === "CONCURRENT_MODIFICATION_CONFLICT"
  ) {
    return 409;
  }
  if (code === "PAYROLL_PERIOD_LOCKED") {
    return 423;
  }
  if (
    code === "MISSING_TARGET_TENANT_CONTEXT" ||
    code === "TARGET_EMPLOYEE_INACTIVE" ||
    code === "INACTIVE_TARGET_EMPLOYEE" ||
    code === "INVALID_ATTENDANCE_DATE" ||
    code === "INVALID_ATTENDANCE_ID" ||
    code === "INVALID_JUSTIFICATION_NOTE" ||
    code === "INVALID_TIME_FORMAT" ||
    code === "INVALID_TIME_RANGE" ||
    code === "INVALID_STATUS" ||
    code === "INVALID_STATUS_TIME_COMBINATION" ||
    code === "INVALID_CHECKOUT_TIME" ||
    code === "INVALID_ADJUSTMENT_HOURS" ||
    code === "INVALID_BULK_IMPORT" ||
    code === "INVALID_RECORD_IDS" ||
    code === "REASON_REQUIRED" ||
    code === "TIMESTAMP_SPOOFING_REJECTED" ||
    code === "DATE_SPOOFING_REJECTED" ||
    code === "TIME_SPOOFING_REJECTED" ||
    code === "FUTURE_TIMESTAMP_REJECTED" ||
    code === "OFFLINE_WINDOW_EXCEEDED" ||
    code === "INVALID_OFFLINE_PAYLOAD"
  ) {
    return 422;
  }
  return 400;
}

function handleAttendanceRouteError(res: Response, err: unknown): void {
  const classified = classifyFirebaseBackendError(err, { quotaHttpStatus: 503 });
  if (err instanceof FinopsException) {
    const status = mapAttendanceErrorStatus(err.code);
    if (status === 403) {
      console.warn(`[AttendanceRoute] 403 ${err.code}: ${err.message}`);
    } else if (status >= 500) {
      console.error(
        `[AttendanceRoute] ${status} category=${classified.category} code=${err.code} detail=${classified.sanitizedLogDetail}`
      );
    }
    res.status(status).json({
      success: false,
      error: err.code,
      code: err.code,
      category: classified.category,
      message: err.message
    });
    return;
  }

  if (classified.isInfrastructureError) {
    console.error(
      `[AttendanceRoute] 503 category=${classified.category} code=${classified.code} detail=${classified.sanitizedLogDetail}`
    );
    res.status(503).json({
      success: false,
      error: classified.code,
      code: classified.code,
      category: classified.category,
      message: classified.message
    });
    return;
  }

  console.error(`[AttendanceRoute] Unexpected error: ${classified.sanitizedLogDetail}`);
  res.status(500).json({
    success: false,
    error: "INTERNAL_SERVER_ERROR",
    category: classified.category,
    message: "Failed to process attendance request."
  });
}

// Gate 25C-2: shared kiosk check-in/check-out require either an enrolled ACTIVE kiosk
// credential (tenant + branch matched) OR an active unique session + approved operational device.
attendanceRouter.post(
  "/check-in",
  authenticateToken,
  requireKioskOrTrustedDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      if (typeof body.employeeId !== "string" || !body.employeeId.trim()) {
        return res.status(400).json({
          success: false,
          error: "INVALID_EMPLOYEE_ID",
          message: "employeeId is required."
        });
      }

      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.checkInWithAdmin(adminDb, req.user, body);
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

// Gate 25C-2: see /check-in above.
attendanceRouter.post(
  "/check-out",
  authenticateToken,
  requireKioskOrTrustedDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      if (
        (typeof body.sessionId !== "string" || !body.sessionId.trim()) &&
        (typeof body.employeeId !== "string" || !body.employeeId.trim())
      ) {
        return res.status(400).json({
          success: false,
          error: "INVALID_SESSION_OR_EMPLOYEE",
          message: "sessionId or employeeId is required."
        });
      }

      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.checkOutWithAdmin(adminDb, req.user, body);
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.get(
  "/employees/search",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const query = typeof req.query.q === "string" ? req.query.q : "";
      const businessId =
        typeof req.query.businessId === "string"
          ? req.query.businessId
          : typeof req.query.business_id === "string"
            ? req.query.business_id
            : undefined;
      const limit =
        typeof req.query.limit === "string" && !Number.isNaN(Number(req.query.limit))
          ? Number(req.query.limit)
          : 20;
      const cursor = typeof req.query.cursor === "string" ? req.query.cursor.trim() : undefined;

      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.searchEmployeesForOverrideWithAdmin(
        adminDb,
        req.user,
        { query, businessId, limit, cursor }
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.get(
  "/record",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const employeeId = typeof req.query.employeeId === "string" ? req.query.employeeId.trim() : "";
      const date = typeof req.query.date === "string" ? req.query.date.trim() : "";
      const businessId =
        typeof req.query.businessId === "string"
          ? req.query.businessId
          : typeof req.query.business_id === "string"
            ? req.query.business_id
            : undefined;

      if (!employeeId) {
        return res.status(400).json({
          success: false,
          error: "INVALID_EMPLOYEE_ID",
          message: "employeeId query parameter is required."
        });
      }
      if (!date) {
        return res.status(400).json({
          success: false,
          error: "INVALID_ATTENDANCE_DATE",
          message: "date query parameter (YYYY-MM-DD) is required."
        });
      }

      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.getAttendanceRecordForDateWithAdmin(
        adminDb,
        req.user,
        { employeeId, date, businessId }
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.post(
  "/override",
  authenticateToken,
  requireActiveUniqueSession,
  requireTrustedOperationalDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      if (typeof body.employeeId !== "string" || !body.employeeId.trim()) {
        return res.status(400).json({
          success: false,
          error: "INVALID_EMPLOYEE_ID",
          message: "employeeId is required."
        });
      }

      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.overrideAttendanceWithAdmin(
        adminDb,
        req.user,
        body
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.post(
  "/bulk-import",
  authenticateToken,
  requireActiveUniqueSession,
  requireTrustedOperationalDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.bulkImportAttendanceWithAdmin(
        adminDb,
        req.user,
        body
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.post(
  "/delete",
  authenticateToken,
  requireActiveUniqueSession,
  requireTrustedOperationalDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.deleteAttendanceWithAdmin(
        adminDb,
        req.user,
        body
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.post(
  "/adjustments",
  authenticateToken,
  requireActiveUniqueSession,
  requireTrustedOperationalDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      if (typeof body.employeeId !== "string" || !body.employeeId.trim()) {
        return res.status(400).json({
          success: false,
          error: "INVALID_EMPLOYEE_ID",
          message: "employeeId is required."
        });
      }

      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.createAdjustmentRequestWithAdmin(
        adminDb,
        req.user,
        body
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.post(
  "/adjustments/approve",
  authenticateToken,
  requireActiveUniqueSession,
  requireTrustedOperationalDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      if (typeof body.requestId !== "string" || !body.requestId.trim()) {
        return res.status(400).json({
          success: false,
          error: "INVALID_REQUEST_ID",
          message: "requestId is required."
        });
      }

      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.approveAdjustmentRequestWithAdmin(
        adminDb,
        req.user,
        body
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.post(
  "/justifications",
  authenticateToken,
  requireActiveUniqueSession,
  requireTrustedOperationalDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }

      const body = req.body || {};
      const headerIdem =
        typeof req.headers["x-idempotency-key"] === "string"
          ? req.headers["x-idempotency-key"].trim()
          : undefined;
      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.submitJustificationWithAdmin(
        adminDb,
        req.user,
        {
          attendanceId: body.attendanceId,
          note: body.note,
          idempotencyKey: body.idempotencyKey || headerIdem,
          businessId: body.businessId,
          business_id: body.business_id
        }
      );
      return res.status(result.idempotentReplay ? 200 : 201).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.get(
  "/my-justifications",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }
      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.getMyJustificationsWithAdmin(
        adminDb,
        req.user
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.post(
  "/justifications/:id/review",
  authenticateToken,
  requireActiveUniqueSession,
  requireTrustedOperationalDevice,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }
      const body = req.body || {};
      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.reviewJustificationWithAdmin(
        adminDb,
        req.user,
        {
          justificationId: req.params.id,
          decision: body.decision,
          reviewNote: body.reviewNote || body.reason
        }
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);

attendanceRouter.get(
  "/my-history",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: "UNAUTHORIZED",
          message: "Authentication required."
        });
      }
      const adminDb = getAdminFirestore();
      const result = await ServerAttendanceService.getMyAttendanceHistoryWithAdmin(
        adminDb,
        req.user,
        {
          startDate: typeof req.query.startDate === "string" ? req.query.startDate : undefined,
          endDate: typeof req.query.endDate === "string" ? req.query.endDate : undefined,
          status: typeof req.query.status === "string" ? req.query.status : undefined,
          limit: typeof req.query.limit === "string" ? Number(req.query.limit) : undefined,
          cursor: typeof req.query.cursor === "string" ? Number(req.query.cursor) : undefined
        }
      );
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      handleAttendanceRouteError(res, err);
    }
  }
);
