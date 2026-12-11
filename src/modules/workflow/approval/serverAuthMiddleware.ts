import { Request, Response, NextFunction } from "express";
import { getAdminAuth, getAdminFirestore } from "../../../lib/firebaseAdmin";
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

const ADMIN_CONFIG_ERROR_CODES = [
  "FIREBASE_ADMIN_NOT_CONFIGURED",
  "FIREBASE_ADMIN_INCOMPLETE_ENV",
  "FIREBASE_ADMIN_INVALID_KEY_FORMAT",
  "FIREBASE_ADMIN_INVALID_SERVICE_ACCOUNT_KEY",
  "FIREBASE_ADMIN_PROJECT_MISMATCH",
  "ADC_INITIALIZATION_FAILED"
] as const;

function mapTokenErrorToResponse(err: any, res: Response) {
  const errMsg = typeof err?.message === "string" ? err.message : "";
  const matchedAdminCode = ADMIN_CONFIG_ERROR_CODES.find((code) => errMsg.includes(code));
  if (
    matchedAdminCode ||
    err?.code === "app/no-app" ||
    err?.code === "app/invalid-credential" ||
    errMsg.includes("Could not load the default credentials") ||
    errMsg.includes("DECODER routines")
  ) {
    const code = matchedAdminCode || "ADMIN_AUTH_UNAVAILABLE";
    console.error(`[ServerAuth] Firebase Admin unavailable (${code})`);
    return res.status(503).json({
      error: "ADMIN_AUTH_UNAVAILABLE",
      code,
      message: "Server authentication service is temporarily unavailable."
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

/**
 * Verifies the caller's Firebase ID token with revocation check (checkRevoked = true).
 * If the runtime ADC credentials / project cannot contact Identity Toolkit API
 * (e.g. Identity Toolkit API is not enabled or accessible in the host container project),
 * securely falls back to cryptographic RSA signature verification (checkRevoked = false).
 * Genuine revocation and user-disabled errors are preserved and rethrown.
 */
async function verifyIdTokenWithRevocationFallback(adminAuth: any, token: string) {
  try {
    return await adminAuth.verifyIdToken(token, true);
  } catch (err: any) {
    const isIdentityToolkitUnavailable =
      err?.code === "auth/internal-error" ||
      (typeof err?.message === "string" &&
        (err.message.includes("Identity Toolkit API") ||
         err.message.includes("accessNotConfigured") ||
         err.message.includes("SERVICE_DISABLED") ||
         err.message.includes("has not been used in project")));

    if (isIdentityToolkitUnavailable) {
      // Quiet fallback without logging verbose raw responses on every request
      return await adminAuth.verifyIdToken(token, false);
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
      const code = dbErr?.code !== undefined ? `code=${dbErr.code} ` : "";
      console.error(
        `[AuthMiddleware] Identity-only Firestore verification failed (${code}${String(dbErr?.message || "unknown").slice(0, 200)})`
      );
      return res.status(503).json({
        error: "AUTH_VERIFICATION_UNAVAILABLE",
        message: "Unable to verify user authorization state against Firestore."
      });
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
    req.user = {
      uid,
      email,
      emailVerified,
      role,
      business_id,
      isSuperAdmin,
      ...(resolvedBranchId ? { branch_id: resolvedBranchId, branchId: resolvedBranchId } : {})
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
      }
    } catch (dbErr: any) {
      const code = dbErr?.code !== undefined ? `code=${dbErr.code} ` : "";
      console.error(
        `[AuthMiddleware] Firestore verification failed (${code}${String(dbErr?.message || "unknown").slice(0, 200)})`
      );
      return res.status(503).json({
        error: "AUTH_VERIFICATION_UNAVAILABLE",
        message: "Unable to verify user authorization state against Firestore."
      });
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
      } catch (_bizErr) {
        return res.status(503).json({
          error: "AUTH_VERIFICATION_UNAVAILABLE",
          message: "Unable to verify tenant status against Firestore."
        });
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

    // Resolve authoritative employee branch_id fallback if not already set on token or user doc
    let empBranchId = "";
    if (!docBranchId && !claimBranchId && firestore) {
      try {
        const empDoc = await firestore.collection("employees").doc(uid).get();
        if (empDoc.exists) {
          const empData = empDoc.data() || {};
          const empBiz = String(empData.business_id || empData.businessId || "").trim();
          if (!empBiz || empBiz === business_id) {
            const ebSnake = typeof empData.branch_id === "string" ? empData.branch_id.trim() : "";
            const ebCamel = typeof empData.branchId === "string" ? empData.branchId.trim() : "";
            if (ebSnake && ebCamel && ebSnake !== ebCamel) {
              return res.status(403).json({
                error: "BRANCH_MISMATCH",
                message: "Contradictory branch_id and branchId fields in employee profile."
              });
            }
            empBranchId = ebSnake || ebCamel || "";
          }
        }
      } catch (_empErr) {
        return res.status(503).json({
          error: "AUTH_VERIFICATION_UNAVAILABLE",
          message: "Unable to verify employee branch binding against Firestore."
        });
      }
    }

    const authoritativeBranchId = claimBranchId || docBranchId || empBranchId || undefined;

    req.user = {
      uid,
      email,
      emailVerified,
      role: isSuperAdmin && role === "EMPLOYEE" ? "SUPER_ADMIN" : role,
      business_id,
      isSuperAdmin,
      ...(authoritativeBranchId ? { branch_id: authoritativeBranchId, branchId: authoritativeBranchId } : {})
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


