import { Request, Response, NextFunction } from "express";
import { getAdminAuth, getAdminFirestore } from "../../../lib/firebaseAdmin";
import { classifyFirebaseBackendError } from "../../../lib/firebaseErrorClassifier";
import { isServerSuperAdminEmail as isSuperAdminEmail } from "../../../config/superadminConstants";

export interface AuthenticatedUser {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  role: string;
  business_id: string;
  isSuperAdmin: boolean;
  branch_id?: string;
  branchId?: string;
  authTime?: number;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

const INVALID_TENANT_IDS = new Set([
  "",
  "none",
  "null",
  "undefined",
  "default",
  "biz_default",
  "demo",
  "biz_demo",
  "pending",
  "unbound"
]);

const SUSPENDED_USER_STATUSES = new Set([
  "SUSPENDED",
  "DISABLED",
  "INACTIVE",
  "REVOKED",
  "BLOCKED",
  "TERMINATED"
]);

const INACTIVE_BUSINESS_STATUSES = new Set([
  "SUSPENDED",
  "DISABLED",
  "INACTIVE",
  "CANCELLED",
  "TERMINATED",
  "ARCHIVED",
  "DELETED"
]);

export function isInvalidTenantId(rawBizId: unknown): boolean {
  if (typeof rawBizId !== "string") return true;
  const normalized = rawBizId.trim().toLowerCase();
  return INVALID_TENANT_IDS.has(normalized);
}

function mapTokenErrorToResponse(err: any, res: Response) {
  if (err?.isRevocationCheckUnavailable || err?.code === "AUTH_REVOCATION_UNAVAILABLE") {
    return res.status(503).json({
      error: "AUTH_REVOCATION_UNAVAILABLE",
      code: "AUTH_REVOCATION_UNAVAILABLE",
      category: "NETWORK_ERROR",
      message: "Vérification de révocation du jeton momentanément indisponible."
    });
  }

  const errMsg = typeof err?.message === "string" ? err.message : "";
  const classified = classifyFirebaseBackendError(err);

  if (
    classified.isInfrastructureError &&
    (classified.category === "WIF_FAILURE" ||
      classified.category === "CREDENTIALS_UNAVAILABLE" ||
      classified.category === "FIREBASE_ADMIN_INIT_ERROR" ||
      classified.category === "NETWORK_ERROR" ||
      classified.category === "PERMISSION_DENIED" ||
      classified.category === "RESOURCE_EXHAUSTED")
  ) {
    console.error(
      `[ServerAuth] Firebase Admin unavailable category=${classified.category} code=${classified.code} detail=${classified.sanitizedLogDetail}`
    );
    return res.status(503).json({
      error: "ADMIN_AUTH_UNAVAILABLE",
      code: classified.code,
      category: classified.category,
      message: classified.message
    });
  }

  if (err?.code === "auth/id-token-revoked" || errMsg.includes("revoked")) {
    return res.status(401).json({
      error: "TOKEN_REVOKED",
      message: "Firebase ID token has been revoked."
    });
  }

  if (err?.code === "auth/user-disabled") {
    return res.status(401).json({
      error: "USER_DISABLED",
      message: "User account has been disabled."
    });
  }

  return res.status(401).json({
    error: "INVALID_TOKEN",
    message: "Firebase ID token verification failed."
  });
}

function respondAuthVerificationUnavailable(context: string, dbErr: unknown, res: Response) {
  const classified = classifyFirebaseBackendError(dbErr);
  const diagnosticCode =
    classified.category === "UNKNOWN_ERROR" ? "AUTH_VERIFICATION_UNAVAILABLE" : classified.code;
  console.error(
    `[AuthMiddleware] ${context} failed category=${classified.category} code=${diagnosticCode} detail=${classified.sanitizedLogDetail}`
  );
  return res.status(503).json({
    error: "AUTH_VERIFICATION_UNAVAILABLE",
    code: diagnosticCode,
    category: classified.category,
    message:
      classified.category === "UNKNOWN_ERROR"
        ? "Unable to verify user authorization state against Firestore."
        : classified.message
  });
}

const REVOCATION_DEGRADED_LOG_INTERVAL_MS = 60 * 1000;
let lastRevocationDegradedLogAtMs = 0;
let revocationDegradedCount = 0;
let revocationSuppressedCount = 0;

export function getRevocationDegradedStats() {
  return {
    totalDegraded: revocationDegradedCount,
    suppressedSinceLastLog: revocationSuppressedCount,
    lastLoggedAtMs: lastRevocationDegradedLogAtMs
  };
}

export function resetRevocationDegradedStatsForTests(): void {
  lastRevocationDegradedLogAtMs = 0;
  revocationDegradedCount = 0;
  revocationSuppressedCount = 0;
}

export function shouldAllowRevocationFallback(env: NodeJS.ProcessEnv = process.env): boolean {
  const isProd = env.NODE_ENV === "production" || env.VERCEL_ENV === "production";
  if (isProd) {
    return String(env.ALLOW_AUTH_REVOCATION_FALLBACK || "").trim().toLowerCase() === "true";
  }
  return true;
}

function logThrottledRevocationDegraded(err: any, fallbackAllowed: boolean): void {
  revocationDegradedCount += 1;
  const nowMs = Date.now();
  if (nowMs - lastRevocationDegradedLogAtMs >= REVOCATION_DEGRADED_LOG_INTERVAL_MS) {
    const suppressed = revocationSuppressedCount;
    revocationSuppressedCount = 0;
    lastRevocationDegradedLogAtMs = nowMs;
    console.error(
      JSON.stringify({
        alert: "AUTH_REVOCATION_CHECK_DEGRADED",
        severity: fallbackAllowed ? "WARNING" : "CRITICAL",
        fallbackAllowed,
        errorCode: String(err?.code || "UNKNOWN"),
        totalDegraded: revocationDegradedCount,
        suppressedSinceLastLog: suppressed,
        env: process.env.VERCEL_ENV || process.env.NODE_ENV || "unknown",
        timestamp: new Date(nowMs).toISOString()
      })
    );
  } else {
    revocationSuppressedCount += 1;
  }
}

/**
 * Verifies the caller's Firebase ID token with revocation check (checkRevoked = true).
 * Genuine revocation and user-disabled errors are ALWAYS rethrown and rejected.
 * When Identity Toolkit API is unavailable:
 * - Emits a throttled structured `AUTH_REVOCATION_CHECK_DEGRADED` alert (never silent).
 * - In Production (`NODE_ENV=production` or `VERCEL_ENV=production`), fails closed (503)
 *   unless explicitly opted in via `ALLOW_AUTH_REVOCATION_FALLBACK=true`.
 * - Outside Production, allows cryptographic RSA verification fallback while alerting.
 */
async function verifyIdTokenWithRevocationFallback(adminAuth: any, token: string) {
  try {
    return await adminAuth.verifyIdToken(token, true);
  } catch (err: any) {
    const errCode = typeof err?.code === "string" ? err.code : "";
    const errMsg = typeof err?.message === "string" ? err.message : "";

    // Never treat genuine token revocation or disabled user errors as unavailability.
    if (
      errCode === "auth/id-token-revoked" ||
      errCode === "auth/user-disabled" ||
      errMsg.toLowerCase().includes("revoked")
    ) {
      throw err;
    }

    // F4 (SECURITY-02B): Narrow detection to explicit Identity Toolkit / transport unavailability.
    // Bare `auth/internal-error` is NOT sufficient on its own.
    const hasExplicitToolkitOutageMessage =
      errMsg.includes("Identity Toolkit API") ||
      errMsg.includes("accessNotConfigured") ||
      errMsg.includes("SERVICE_DISABLED") ||
      errMsg.includes("has not been used in project") ||
      errMsg.includes("ENOTFOUND") ||
      errMsg.includes("ECONNREFUSED") ||
      errMsg.includes("ECONNRESET") ||
      errMsg.includes("ETIMEDOUT") ||
      errMsg.includes("Error while making request") ||
      errMsg.includes("Failed to fetch");

    const isIdentityToolkitUnavailable =
      errCode === "auth/network-request-failed" || hasExplicitToolkitOutageMessage;

    if (isIdentityToolkitUnavailable) {
      const allowFallback = shouldAllowRevocationFallback();
      logThrottledRevocationDegraded(err, allowFallback);
      if (allowFallback) {
        return await adminAuth.verifyIdToken(token, false);
      }
      const unavailableErr: any = new Error(
        "Token revocation check unavailable in production (fail-closed)."
      );
      unavailableErr.code = "AUTH_REVOCATION_UNAVAILABLE";
      unavailableErr.isRevocationCheckUnavailable = true;
      throw unavailableErr;
    }
    throw err;
  }
}

/**
 * Authenticates the caller's Firebase ID token (with revocation check) and verifies
 * account active status, without requiring an existing tenant binding.
 * Used strictly for pre-tenant onboarding routes (initial business creation, invitation accept/reject).
 */
export async function authenticateIdentityOnly(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Missing or malformed Authorization Bearer header."
    });
  }

  const token = authHeader.split("Bearer ")[1];
  try {
    const adminAuth = getAdminAuth();
    const decodedToken = await verifyIdTokenWithRevocationFallback(adminAuth, token);

    const uid = decodedToken.uid;
    const email = decodedToken.email;
    const emailVerified = decodedToken.email_verified === true;

    const isSuperAdmin =
      decodedToken.is_super_admin === true ||
      decodedToken.super_admin === true ||
      decodedToken.role === "SUPER_ADMIN" ||
      (emailVerified && isSuperAdminEmail(email));

    const claimBizSnake =
      typeof decodedToken.business_id === "string" ? decodedToken.business_id.trim() : "";
    const claimBizCamel =
      typeof decodedToken.businessId === "string" ? decodedToken.businessId.trim() : "";
    if (
      claimBizSnake &&
      claimBizCamel &&
      !isInvalidTenantId(claimBizSnake) &&
      !isInvalidTenantId(claimBizCamel) &&
      claimBizSnake !== claimBizCamel
    ) {
      return res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "Contradictory business_id and businessId claims in authentication token."
      });
    }

    const rawClaimBiz = claimBizSnake || claimBizCamel || "";
    const claimBizId = isInvalidTenantId(rawClaimBiz) ? "" : rawClaimBiz.trim();
    const claimRole =
      typeof decodedToken.role === "string" && decodedToken.role.trim()
        ? decodedToken.role.trim().toUpperCase()
        : "";
    const claimBranchSnake =
      typeof decodedToken.branch_id === "string" ? decodedToken.branch_id.trim() : "";
    const claimBranchCamel =
      typeof decodedToken.branchId === "string" ? decodedToken.branchId.trim() : "";
    if (claimBranchSnake && claimBranchCamel && claimBranchSnake !== claimBranchCamel) {
      return res.status(403).json({
        error: "BRANCH_MISMATCH",
        message: "Contradictory branch_id and branchId claims in authentication token."
      });
    }
    const claimBranchId = claimBranchSnake || claimBranchCamel || "";

    let docBizId = "";
    let docRole = "";
    let docBizStatus = "";
    let docBranchId = "";

    try {
      const firestore = getAdminFirestore();
      const userDoc = await firestore.collection("users").doc(uid).get();
      if (userDoc.exists) {
        const userData = userDoc.data() || {};
        const acctStatus = String(
          userData.accountStatus || userData.account_status || userData.status || ""
        )
          .trim()
          .toUpperCase();

        if (SUSPENDED_USER_STATUSES.has(acctStatus)) {
          return res.status(403).json({
            error: "ACCOUNT_SUSPENDED",
            message: "User account is suspended or disabled."
          });
        }

        docBizStatus = String(
          userData.businessStatus || userData.business_status || ""
        )
          .trim()
          .toUpperCase();

        const docBizSnake =
          typeof userData.business_id === "string" ? userData.business_id.trim() : "";
        const docBizCamel =
          typeof userData.businessId === "string" ? userData.businessId.trim() : "";
        if (
          docBizSnake &&
          docBizCamel &&
          !isInvalidTenantId(docBizSnake) &&
          !isInvalidTenantId(docBizCamel) &&
          docBizSnake !== docBizCamel
        ) {
          return res.status(403).json({
            error: "TENANT_MISMATCH",
            message: "Contradictory business_id and businessId fields in user profile."
          });
        }

        const rawDocBiz = docBizSnake || docBizCamel || "";
        docBizId = isInvalidTenantId(rawDocBiz) ? "" : rawDocBiz.trim();
        docRole =
          typeof userData.role === "string" && userData.role.trim()
            ? userData.role.trim().toUpperCase()
            : "";

        if (docRole === "SUPER_ADMIN" && !isSuperAdmin) {
          return res.status(403).json({
            error: "FORBIDDEN_ROLE_ESCALATION",
            message: "Unauthorized privileged role in user profile."
          });
        }

        const docBranchSnake =
          typeof userData.branch_id === "string" ? userData.branch_id.trim() : "";
        const docBranchCamel =
          typeof userData.branchId === "string" ? userData.branchId.trim() : "";
        if (docBranchSnake && docBranchCamel && docBranchSnake !== docBranchCamel) {
          return res.status(403).json({
            error: "BRANCH_MISMATCH",
            message: "Contradictory branch_id and branchId fields in user profile."
          });
        }
        docBranchId = docBranchSnake || docBranchCamel || "";
      }
    } catch (dbErr: any) {
      return respondAuthVerificationUnavailable("Identity-only Firestore verification", dbErr, res);
    }

    if (claimBranchId && docBranchId && claimBranchId !== docBranchId) {
      return res.status(403).json({
        error: "BRANCH_MISMATCH",
        message: "Conflicting branch bindings between token claims and user profile."
      });
    }

    if (claimBizId && docBizId && claimBizId !== docBizId && docBizStatus !== "CANCELLED") {
      console.warn(
        `[SecurityAlert] TENANT_MISMATCH for uid=${uid}: claimBizId=${claimBizId} vs docBizId=${docBizId}`
      );
      return res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "Conflicting tenant bindings between token claims and user profile."
      });
    }

    if (
      claimBizId &&
      !docBizId &&
      docRole &&
      docRole !== "EMPLOYEE" &&
      claimRole &&
      claimRole !== docRole
    ) {
      console.warn(
        `[SecurityAlert] HYBRID_ROLE_CONFLICT for uid=${uid}: claimBizId=${claimBizId}, claimRole=${claimRole}, docRole=${docRole}`
      );
      return res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "Inconsistent role and tenant sources between token claims and user profile."
      });
    }

    const business_id =
      docBizStatus === "CANCELLED" && !claimBizId ? "" : claimBizId || docBizId || "";
    const role = isSuperAdmin
      ? "SUPER_ADMIN"
      : claimBizId
        ? claimRole || (docBizId === claimBizId ? docRole : "") || "EMPLOYEE"
        : docBizId
          ? docRole || "EMPLOYEE"
          : claimRole || "EMPLOYEE";

    const resolvedBranchId = claimBranchId || docBranchId || undefined;
    const authTime =
      typeof decodedToken.auth_time === "number" && Number.isFinite(decodedToken.auth_time)
        ? decodedToken.auth_time
        : undefined;

    req.user = {
      uid,
      email,
      emailVerified,
      role,
      business_id,
      isSuperAdmin,
      ...(resolvedBranchId ? { branch_id: resolvedBranchId, branchId: resolvedBranchId } : {}),
      ...(authTime !== undefined ? { authTime } : {})
    };

    next();
  } catch (err: any) {
    return mapTokenErrorToResponse(err, res);
  }
}

export async function authenticateToken(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Missing or malformed Authorization Bearer header."
    });
  }

  const token = authHeader.split("Bearer ")[1];
  try {
    const adminAuth = getAdminAuth();
    const decodedToken = await verifyIdTokenWithRevocationFallback(adminAuth, token);

    const uid = decodedToken.uid;
    const email = decodedToken.email;
    const emailVerified = decodedToken.email_verified === true;

    // SuperAdmin status via Admin-minted claims or verified SSOT SuperAdmin email
    const isSuperAdmin =
      decodedToken.is_super_admin === true ||
      decodedToken.super_admin === true ||
      decodedToken.role === "SUPER_ADMIN" ||
      (emailVerified && isSuperAdminEmail(email));

    const claimBizSnake =
      typeof decodedToken.business_id === "string" ? decodedToken.business_id.trim() : "";
    const claimBizCamel =
      typeof decodedToken.businessId === "string" ? decodedToken.businessId.trim() : "";
    if (
      claimBizSnake &&
      claimBizCamel &&
      !isInvalidTenantId(claimBizSnake) &&
      !isInvalidTenantId(claimBizCamel) &&
      claimBizSnake !== claimBizCamel
    ) {
      return res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "Contradictory business_id and businessId claims in authentication token."
      });
    }

    const rawClaimBiz = claimBizSnake || claimBizCamel || "";
    const claimBizId = isInvalidTenantId(rawClaimBiz) ? "" : rawClaimBiz.trim();
    const claimRole =
      typeof decodedToken.role === "string" && decodedToken.role.trim()
        ? decodedToken.role.trim().toUpperCase()
        : "";
    const claimBranchSnake =
      typeof decodedToken.branch_id === "string" ? decodedToken.branch_id.trim() : "";
    const claimBranchCamel =
      typeof decodedToken.branchId === "string" ? decodedToken.branchId.trim() : "";
    if (claimBranchSnake && claimBranchCamel && claimBranchSnake !== claimBranchCamel) {
      return res.status(403).json({
        error: "BRANCH_MISMATCH",
        message: "Contradictory branch_id and branchId claims in authentication token."
      });
    }
    const claimBranchId = claimBranchSnake || claimBranchCamel || "";

    let docBizId = "";
    let docRole = "";
    let docBranchId = "";
    let docEmployeeId = "";
    let firestore: ReturnType<typeof getAdminFirestore> | null = null;

    try {
      firestore = getAdminFirestore();
      const userDoc = await firestore.collection("users").doc(uid).get();
      if (userDoc.exists) {
        const userData = userDoc.data() || {};
        const acctStatus = String(
          userData.accountStatus || userData.account_status || userData.status || ""
        )
          .trim()
          .toUpperCase();

        if (SUSPENDED_USER_STATUSES.has(acctStatus)) {
          return res.status(403).json({
            error: "ACCOUNT_SUSPENDED",
            message: "User account is suspended or disabled."
          });
        }

        const userBizStatus = String(
          userData.businessStatus || userData.business_status || ""
        )
          .trim()
          .toUpperCase();
        if (INACTIVE_BUSINESS_STATUSES.has(userBizStatus) && !isSuperAdmin) {
          return res.status(403).json({
            error: "TENANT_INACTIVE",
            message: "The associated business tenant is suspended or inactive."
          });
        }

        const docBizSnake =
          typeof userData.business_id === "string" ? userData.business_id.trim() : "";
        const docBizCamel =
          typeof userData.businessId === "string" ? userData.businessId.trim() : "";
        if (
          docBizSnake &&
          docBizCamel &&
          !isInvalidTenantId(docBizSnake) &&
          !isInvalidTenantId(docBizCamel) &&
          docBizSnake !== docBizCamel
        ) {
          return res.status(403).json({
            error: "TENANT_MISMATCH",
            message: "Contradictory business_id and businessId fields in user profile."
          });
        }

        const rawDocBiz = docBizSnake || docBizCamel || "";
        docBizId = isInvalidTenantId(rawDocBiz) ? "" : rawDocBiz.trim();
        docRole =
          typeof userData.role === "string" && userData.role.trim()
            ? userData.role.trim().toUpperCase()
            : "";

        if (docRole === "SUPER_ADMIN" && !isSuperAdmin) {
          return res.status(403).json({
            error: "FORBIDDEN_ROLE_ESCALATION",
            message: "Unauthorized privileged role in user profile."
          });
        }

        const docBranchSnake =
          typeof userData.branch_id === "string" ? userData.branch_id.trim() : "";
        const docBranchCamel =
          typeof userData.branchId === "string" ? userData.branchId.trim() : "";
        if (docBranchSnake && docBranchCamel && docBranchSnake !== docBranchCamel) {
          return res.status(403).json({
            error: "BRANCH_MISMATCH",
            message: "Contradictory branch_id and branchId fields in user profile."
          });
        }
        docBranchId = docBranchSnake || docBranchCamel || "";
        docEmployeeId = String(userData.employee_id || userData.employeeId || "").trim();
      }
    } catch (dbErr: any) {
      return respondAuthVerificationUnavailable("Firestore user verification", dbErr, res);
    }

    if (claimBranchId && docBranchId && claimBranchId !== docBranchId) {
      return res.status(403).json({
        error: "BRANCH_MISMATCH",
        message: "Conflicting branch bindings between token claims and user profile."
      });
    }

    // Prevent hybrid attribution when custom claims and Firestore profile disagree on tenant
    if (claimBizId && docBizId && claimBizId !== docBizId) {
      console.warn(
        `[SecurityAlert] TENANT_MISMATCH for uid=${uid}: claimBizId=${claimBizId} vs docBizId=${docBizId}`
      );
      return res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "Conflicting tenant bindings between token claims and user profile."
      });
    }

    // Prevent hybrid attribution when one source has a tenant and the other has a conflicting role without matching tenant
    if (
      claimBizId &&
      !docBizId &&
      docRole &&
      docRole !== "EMPLOYEE" &&
      claimRole &&
      claimRole !== docRole
    ) {
      console.warn(
        `[SecurityAlert] HYBRID_ROLE_CONFLICT for uid=${uid}: claimBizId=${claimBizId}, claimRole=${claimRole}, docRole=${docRole}`
      );
      return res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "Inconsistent role and tenant sources between token claims and user profile."
      });
    }

    let business_id = "";
    let role = "EMPLOYEE";

    if (claimBizId) {
      business_id = claimBizId;
      if (claimRole && claimRole !== "EMPLOYEE") {
        role = claimRole;
      } else if (docBizId === claimBizId && docRole) {
        role = docRole;
      } else {
        role = claimRole || (isSuperAdmin ? "SUPER_ADMIN" : "EMPLOYEE");
      }
    } else if (docBizId) {
      business_id = docBizId;
      // Strict co-sourced attribution: when tenant comes from Firestore profile, role must come from Firestore profile
      role = docRole || (isSuperAdmin ? "SUPER_ADMIN" : "EMPLOYEE");
    } else {
      business_id = "";
      role = isSuperAdmin ? "SUPER_ADMIN" : claimRole || "EMPLOYEE";
    }

    // Verify business document existence for synthetic biz_${uid} and check business active status
    if (business_id && firestore) {
      try {
        const bizDoc = await firestore.collection("businesses").doc(business_id).get();
        if (bizDoc.exists) {
          const bizData = bizDoc.data() || {};
          const bizStatus = String(bizData.status || "").trim().toUpperCase();
          if (INACTIVE_BUSINESS_STATUSES.has(bizStatus) && !isSuperAdmin) {
            return res.status(403).json({
              error: "TENANT_INACTIVE",
              message: "The associated business tenant is suspended or inactive."
            });
          }
        } else if (business_id === `biz_${uid}` && !isSuperAdmin) {
          return res.status(403).json({
            error: "TENANT_BINDING_REQUIRED",
            message: "Unprovisioned synthetic tenant identifier rejected."
          });
        }
      } catch (bizErr) {
        return respondAuthVerificationUnavailable("Tenant status verification", bizErr, res);
      }
    }

    const rawHeaderBiz = req.headers["x-business-id"];
    const headerBiz = typeof rawHeaderBiz === "string" ? rawHeaderBiz.trim() : "";

    if (!isSuperAdmin) {
      if (headerBiz && headerBiz !== business_id) {
        return res.status(403).json({
          error: "FORBIDDEN_TENANT_ACCESS",
          message: "Client is not authorized to operate on another tenant via x-business-id header."
        });
      }

      if (!business_id) {
        return res.status(403).json({
          error: "TENANT_BINDING_REQUIRED",
          message: "No verified business/tenant association found for this user."
        });
      }
    } else if (headerBiz) {
      if (isInvalidTenantId(headerBiz)) {
        return res.status(400).json({
          error: "INVALID_TENANT_CONTEXT",
          message: "Invalid x-business-id header value."
        });
      }
      business_id = headerBiz;
    }

    // Resolve authoritative employee branch_id fallback if not already set on token or user doc.
    // Supports employee documents whose ID differs from Firebase UID, strictly from trusted
    // server-side Firestore records (never from client headers/body) and fail-closed on ambiguity.
    let empBranchId = "";
    if (!docBranchId && !claimBranchId && firestore) {
      try {
        const extractValidatedBranch = (
          empData: Record<string, any> | null | undefined
        ): { branch: string; conflict: boolean } => {
          if (!empData) return { branch: "", conflict: false };
          const ebSnake = typeof empData.branch_id === "string" ? empData.branch_id.trim() : "";
          const ebCamel = typeof empData.branchId === "string" ? empData.branchId.trim() : "";
          if (ebSnake && ebCamel && ebSnake !== ebCamel) {
            return { branch: "", conflict: true };
          }
          return { branch: ebSnake || ebCamel || "", conflict: false };
        };

        const matchesSameTenant = (empData: Record<string, any> | null | undefined): boolean => {
          if (!empData) return false;
          const empBiz = String(empData.business_id || empData.businessId || "").trim();
          if (!business_id) return true;
          return !empBiz || empBiz === business_id;
        };

        const matchedEmployeeRecords: Array<{ id: string; data: Record<string, any> }> = [];
        const seenEmployeeIds = new Set<string>();
        const pushEmployeeMatch = (id: string, data: Record<string, any> | undefined) => {
          if (!data || seenEmployeeIds.has(id) || !matchesSameTenant(data)) return;
          seenEmployeeIds.add(id);
          matchedEmployeeRecords.push({ id, data });
        };

        // 1. Direct lookup employees/{uid}
        const directEmpDoc = await firestore.collection("employees").doc(uid).get();
        if (directEmpDoc?.exists) {
          pushEmployeeMatch(directEmpDoc.id || uid, directEmpDoc.data() || {});
        }

        // 2. Direct lookup via userDoc.employee_id / employeeId if stored on users/{uid}
        if (matchedEmployeeRecords.length === 0 && docEmployeeId && docEmployeeId !== uid) {
          const linkedSnap = await firestore.collection("employees").doc(docEmployeeId).get();
          if (linkedSnap?.exists) {
            pushEmployeeMatch(linkedSnap.id || docEmployeeId, linkedSnap.data() || {});
          }
        }

        // 3. Subcollection businesses/{business_id}/employees/{uid}
        if (matchedEmployeeRecords.length === 0 && business_id) {
          const subEmpSnap = await firestore
            .collection(`businesses/${business_id}/employees`)
            .doc(uid)
            .get();
          if (subEmpSnap?.exists) {
            pushEmployeeMatch(subEmpSnap.id || uid, subEmpSnap.data() || {});
          }
        }

        // 4. Query employees by firebase_uid / uid / userId / user_id when doc ID differs from UID
        const empCol = firestore.collection("employees");
        if (matchedEmployeeRecords.length === 0 && typeof empCol?.where === "function") {
          for (const uidField of ["firebase_uid", "uid", "userId", "user_id"]) {
            const snap = await empCol.where(uidField, "==", uid).get();
            for (const d of snap?.docs || []) {
              const data = typeof d.data === "function" ? d.data() : d.data;
              pushEmployeeMatch(d.id, data);
            }
          }
        }

        // 5. Verified-email fallback ONLY when emailVerified === true, same tenant, and doc has no conflicting UID
        if (
          matchedEmployeeRecords.length === 0 &&
          emailVerified === true &&
          email &&
          business_id &&
          typeof empCol?.where === "function"
        ) {
          const cleanEmail = email.trim().toLowerCase();
          for (const emailField of ["email", "normalizedEmail"]) {
            const snap = await empCol.where(emailField, "==", cleanEmail).get();
            for (const d of snap?.docs || []) {
              const data: any = typeof d.data === "function" ? d.data() : d.data;
              if (!data) continue;
              const empBiz = String(data.business_id || data.businessId || "").trim();
              // Strict tenant match required for email fallback
              if (!empBiz || empBiz !== business_id) continue;
              const boundUids = [data.firebase_uid, data.uid, data.userId, data.user_id]
                .map((v) => String(v || "").trim())
                .filter(Boolean);
              // Never bind via email if the employee doc is already bound to a different UID
              if (boundUids.length > 0 && !boundUids.includes(uid)) continue;
              pushEmployeeMatch(d.id, data);
            }
          }
        }

        // Evaluate matched employee records fail-closed on any branch contradiction or ambiguity
        const resolvedBranches = new Set<string>();
        for (const rec of matchedEmployeeRecords) {
          const parsed = extractValidatedBranch(rec.data);
          if (parsed.conflict) {
            return res.status(403).json({
              error: "BRANCH_MISMATCH",
              message: "Contradictory branch_id and branchId fields in employee profile."
            });
          }
          if (parsed.branch) {
            resolvedBranches.add(parsed.branch);
          }
        }

        if (resolvedBranches.size > 1) {
          return res.status(403).json({
            error: "BRANCH_MISMATCH",
            message: "Ambiguous branch binding across multiple employee profiles."
          });
        }

        if (resolvedBranches.size === 1) {
          empBranchId = Array.from(resolvedBranches)[0];
        }
      } catch (empErr) {
        return respondAuthVerificationUnavailable("Employee branch binding verification", empErr, res);
      }
    }

    const authoritativeBranchId = claimBranchId || docBranchId || empBranchId || undefined;

    const authTime =
      typeof decodedToken.auth_time === "number" && Number.isFinite(decodedToken.auth_time)
        ? decodedToken.auth_time
        : undefined;

    req.user = {
      uid,
      email,
      emailVerified,
      role: isSuperAdmin && role === "EMPLOYEE" ? "SUPER_ADMIN" : role,
      business_id,
      isSuperAdmin,
      ...(authoritativeBranchId ? { branch_id: authoritativeBranchId, branchId: authoritativeBranchId } : {}),
      ...(authTime !== undefined ? { authTime } : {})
    };

    next();
  } catch (err: any) {
    return mapTokenErrorToResponse(err, res);
  }
}

export function requireSuperAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  if (!req.user) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Authentication required."
    });
  }

  if (!req.user.isSuperAdmin) {
    return res.status(403).json({
      error: "FORBIDDEN",
      message: "SuperAdmin privilege required."
    });
  }

  next();
}


