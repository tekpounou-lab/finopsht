import { Router, Response } from "express";
import {
  authenticateIdentityOnly,
  authenticateToken,
  AuthenticatedRequest,
  isInvalidTenantId
} from "../modules/workflow/approval/serverAuthMiddleware";
import {
  AUTHORIZED_CASH_OPERATOR_ROLES,
  ServerTransferIntakeEngine,
  computeServerHMACSignature
} from "../domains/cash/services/ServerTransferIntakeEngine";
import { ServerTransferPayoutEngine } from "../domains/cash/services/ServerTransferPayoutEngine";
import {
  ServerInternalTransferEngine,
  ServerActorContext
} from "../domains/cash/services/ServerInternalTransferEngine";
import { FinopsException } from "../modules/runtime/FinopsException";
import { getAdminFirestore } from "../lib/firebaseAdmin";
import { isBranchScopedTellerRole, ServerProfileVerificationError, verifyServerEmployeeOperationalProfile } from "../domains/rbac/serverEmployeeProfileVerifier";
import { canApproveInternalTransferRole } from "../domains/rbac/operationalProfilePolicy";

export const transferRouter = Router();

function mapFinopsExceptionStatus(code: string): number {
  if (code === "UNAUTHORIZED") {
    return 401;
  }
  if (code === "AUTH_VERIFICATION_UNAVAILABLE") {
    return 503;
  }
  if (
    code === "TENANT_ISOLATION_VIOLATION" ||
    code === "UNAUTHORIZED_SESSION_OPERATOR" ||
    code === "SESSION_TILL_MISMATCH" ||
    code === "FORBIDDEN_ROLE" ||
    code === "FORBIDDEN_TENANT_ACCESS" ||
    code === "MAKER_CHECKER_VIOLATION" ||
    code === "FORBIDDEN_OPERATIONAL_PROFILE" ||
    code === "CONFLICTING_OPERATIONAL_PROFILE_FIELDS" ||
    code === "RETIRED_OPERATIONAL_PROFILE" ||
    code === "MISSING_OPERATIONAL_PROFILE" ||
    code === "INVALID_OPERATIONAL_PROFILE" ||
    code === "FORBIDDEN_BARBER_ALIAS" ||
    code === "FORBIDDEN_ROLE_PROFILE_COMBINATION" ||
    code === "ROLE_SPOOFING_DETECTED" ||
    code === "OPERATIONAL_PROFILE_SPOOFING_DETECTED" ||
    code === "INACTIVE_ACTOR" ||
    code === "INVALID_OR_MISSING_ROLE" ||
    code === "OVERSIGHT_ROLE_OPERATIONAL_DENY" ||
    code === "FORBIDDEN_EMPLOYEE_CASH_ACCESS" ||
    code === "BRANCH_ISOLATION_VIOLATION" ||
    code === "MISSING_BRANCH_SCOPE" ||
    code === "NOT_DESTINATION_TELLER" ||
    code === "NOT_DESTINATION_RECEIVER" ||
    code === "NOT_AUTHORIZED_TO_CANCEL"
  ) {
    return 403;
  }
  if (
    code === "TRANSFER_NOT_FOUND" ||
    code === "TILL_NOT_FOUND" ||
    code === "ENTITY_NOT_FOUND" ||
    code === "SESSION_NOT_FOUND"
  ) {
    return 404;
  }
  if (
    code.includes("DUPLICATE") ||
    code === "TRANSFER_ALREADY_PAID" ||
    code === "TRANSFER_ALREADY_FINALIZED" ||
    code === "RECEIPT_ALREADY_CONFIRMED" ||
    code === "RECEIPT_ALREADY_FINALIZED" ||
    code === "INVALID_RECEIPT_STATUS" ||
    code === "USE_DESTINATION_DECISION_ENDPOINT" ||
    code === "TRANSFER_EXPIRED" ||
    code === "INVALID_TRANSFER_STATE"
  ) {
    return 409;
  }
  if (
    code === "INSUFFICIENT_FUNDS" ||
    code === "INSUFFICIENT_AVAILABLE_BALANCE" ||
    code === "SESSION_NOT_ACTIVE" ||
    code === "SAFE_NOT_ACTIVE" ||
    code === "BRANCH_MISMATCH" ||
    code === "CURRENCY_MISMATCH" ||
    code === "RECEIPT_NOT_APPLICABLE" ||
    code === "DESTINATION_TILL_UNASSIGNED" ||
    code === "CLOSURE_REMITTANCE_NON_CANCELLABLE"
  ) {
    return 422;
  }
  if (code === "CANCELLATION_REASON_REQUIRED" || code === "REJECTION_REASON_REQUIRED") {
    return 400;
  }
  return 400;
}

function resolveAuthorizedTenantForRoute(
  req: AuthenticatedRequest,
  res: Response
): string | null {
  const user = req.user!;
  const params = req.body || {};
  const requestedBizIdRaw =
    params.businessId ||
    params.business_id ||
    (req.query && ((req.query.businessId as string) || (req.query.business_id as string))) ||
    (req.params && (req.params.businessId || req.params.business_id)) ||
    "";
  const requestedBizId = typeof requestedBizIdRaw === "string" ? requestedBizIdRaw.trim() : "";
  const headerBizRaw = req.headers["x-business-id"];
  const headerBiz = typeof headerBizRaw === "string" ? headerBizRaw.trim() : "";

  if (user.isSuperAdmin) {
    const targetBiz = requestedBizId || headerBiz || user.business_id || "";
    if (!targetBiz || isInvalidTenantId(targetBiz)) {
      res.status(400).json({
        error: "MISSING_TENANT_CONTEXT",
        message: "SuperAdmin must specify a valid target businessId."
      });
      return null;
    }
    return targetBiz;
  }

  if (
    (requestedBizId && requestedBizId !== user.business_id) ||
    (headerBiz && headerBiz !== user.business_id)
  ) {
    res.status(403).json({
      error: "FORBIDDEN_TENANT_ACCESS",
      message: "Client is not authorized to operate on another tenant."
    });
    return null;
  }

  return user.business_id;
}

// Endpoint 1: Inbound Remittance Intake (Leg 1 - Credit Account 2400)
transferRouter.post("/intake", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }

    const businessId = resolveAuthorizedTenantForRoute(req, res);
    if (!businessId) return;

    const normalizedRole = (req.user.role || "").trim().toUpperCase();
    if (!req.user.isSuperAdmin && !AUTHORIZED_CASH_OPERATOR_ROLES.has(normalizedRole)) {
      return res.status(403).json({
        error: "FORBIDDEN_ROLE",
        message: `Role '${req.user.role}' is not authorized to perform cash intake operations.`
      });
    }

    const params = req.body || {};
    const verifiedActor = await verifyServerEmployeeOperationalProfile({
      adminDb: getAdminFirestore(),
      uid: req.user.uid,
      email: req.user.email,
      businessId,
      actorBranchId: req.user.branch_id,
      claimedBranchId: params.branchId ?? params.branch_id,
      requireBranchScope: true,
      actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
      isSuperAdmin: req.user.isSuperAdmin,
      claimedRole: params.operatorRole,
      claimedProfile: params.operational_profile ?? params.operationalProfile,
      capability: "cash"
    });
    const resolvedBranchId = isBranchScopedTellerRole(verifiedActor.role)
      ? verifiedActor.branchId
      : verifiedActor.branchId ||
        req.user.branch_id ||
        (typeof params.branchId === "string" ? params.branchId.trim() : undefined) ||
        (typeof params.branch_id === "string" ? params.branch_id.trim() : undefined);

    const operatorContext = {
      uid: req.user.uid,
      name: req.user.email || req.user.uid,
      role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
      email: req.user.email,
      business_id: businessId,
      branch_id: resolvedBranchId
    };

    const result = await ServerTransferIntakeEngine.recordInboundTransfer(
      {
        ...params,
        branchId: resolvedBranchId,
        businessId
      },
      operatorContext
    );

    return res.status(201).json({
      success: true,
      message: "Transfert entrant enregistré avec succès.",
      transfer: result.transfer,
      intakeGlTxId: result.intakeGlTxId
    });
  } catch (error: any) {
    console.error("[Server Transfer API] Intake Error:", error);
    if (error instanceof ServerProfileVerificationError) {
      return res.status(error.statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    if (error instanceof FinopsException) {
      const statusCode = mapFinopsExceptionStatus(error.code);
      return res.status(statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
      message: "Erreur interne lors de l'enregistrement du transfert."
    });
  }
});

// Endpoint 2: Transfer Payout Execution (Leg 2 - Debit Account 2400)
transferRouter.post("/payout", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }

    const businessId = resolveAuthorizedTenantForRoute(req, res);
    if (!businessId) return;

    const normalizedRole = (req.user.role || "").trim().toUpperCase();
    if (!req.user.isSuperAdmin && !AUTHORIZED_CASH_OPERATOR_ROLES.has(normalizedRole)) {
      return res.status(403).json({
        error: "FORBIDDEN_ROLE",
        message: `Role '${req.user.role}' is not authorized to perform cash payout operations.`
      });
    }

    const params = req.body || {};
    const verifiedActor = await verifyServerEmployeeOperationalProfile({
      adminDb: getAdminFirestore(),
      uid: req.user.uid,
      email: req.user.email,
      businessId,
      actorBranchId: req.user.branch_id,
      claimedBranchId: params.branchId ?? params.branch_id,
      requireBranchScope: true,
      actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
      isSuperAdmin: req.user.isSuperAdmin,
      claimedRole: params.operatorRole,
      claimedProfile: params.operational_profile ?? params.operationalProfile,
      capability: "cash"
    });
    const resolvedBranchId = isBranchScopedTellerRole(verifiedActor.role)
      ? verifiedActor.branchId
      : verifiedActor.branchId ||
        req.user.branch_id ||
        (typeof params.branchId === "string" ? params.branchId.trim() : undefined) ||
        (typeof params.branch_id === "string" ? params.branch_id.trim() : undefined);

    const operatorContext = {
      uid: req.user.uid,
      name: req.user.email || req.user.uid,
      role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
      email: req.user.email,
      business_id: businessId,
      branch_id: resolvedBranchId
    };

    const updatedTransfer = await ServerTransferPayoutEngine.executePayout(
      {
        ...params,
        branchId: resolvedBranchId,
        businessId
      },
      operatorContext
    );

    return res.status(200).json({
      success: true,
      message: "Paiement effectué avec succès.",
      transfer: updatedTransfer
    });
  } catch (error: any) {
    console.error("[Server Transfer API] Payout Error:", error);
    if (error instanceof ServerProfileVerificationError) {
      return res.status(error.statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    if (error instanceof FinopsException) {
      const statusCode = mapFinopsExceptionStatus(error.code);
      return res.status(statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
      message: "Erreur interne lors du paiement du transfert."
    });
  }
});

// Endpoint 3: Server-Side Forensic Log Signature Verification
transferRouter.post("/verify-log", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }

    const { log } = req.body || {};
    if (!log || !log.signature) {
      return res.status(400).json({ verified: false, reason: "MISSING_LOG_OR_SIGNATURE" });
    }

    const logBizId = typeof log.business_id === "string" ? log.business_id.trim() : "";
    if (!logBizId || isInvalidTenantId(logBizId) || logBizId.toUpperCase() === "DEFAULT") {
      return res.status(400).json({
        verified: false,
        error: "MISSING_TENANT_CONTEXT",
        reason: "MISSING_LOG_BUSINESS_ID",
        message: "log.business_id is required and must be a valid tenant identifier."
      });
    }

    // Verify tenant scoping for non-SuperAdmin before computing any HMAC
    if (!req.user.isSuperAdmin && logBizId !== req.user.business_id) {
      return res.status(403).json({
        verified: false,
        error: "FORBIDDEN_TENANT_ACCESS",
        message: "Client is not authorized to verify forensic logs for another tenant."
      });
    }

    const signaturePayload = {
      id: log.id,
      business_id: logBizId,
      action: log.action,
      actorId: log.actorId,
      timestamp: log.timestamp,
      details: log.details,
      beforeState: log.beforeState || null,
      afterState: log.afterState || null,
      keyVersion: log.keyVersion || "v1_legacy"
    };

    if (log.keyVersion === "v2_server") {
      const expectedSignature = computeServerHMACSignature(signaturePayload);
      const isMatch = log.signature === expectedSignature;
      return res.json({
        verified: isMatch,
        trustStatus: isMatch ? "VERIFIED_SECURE_SERVER" : "VERIFICATION_FAILED",
        keyVersion: "v2_server"
      });
    }

    // Historical v1_legacy check (strictly bound to explicit logBizId, no DEFAULT fallback)
    const legacyKey = `FINOPS_FORENSIC_SEAL_V1_${logBizId}`;
    const expectedLegacySig = computeServerHMACSignature(signaturePayload, legacyKey);
    const isLegacyMatch = log.signature === expectedLegacySig;

    return res.json({
      verified: isLegacyMatch,
      trustStatus: isLegacyMatch ? "HISTORICAL_VERIFIED_EXPOSED_KEY" : "VERIFICATION_FAILED",
      keyVersion: log.keyVersion || "v1_legacy",
      warning: isLegacyMatch ? "Log signé avant l'isolation de clé serveur Phase 3." : undefined
    });
  } catch (error: any) {
    console.error("[Server Transfer API] Verify Log Error:", error);
    return res.status(500).json({
      verified: false,
      error: "INTERNAL_SERVER_ERROR",
      message: "Erreur interne lors de la vérification du journal forensique."
    });
  }
});

// Endpoint 3b: Server-Authoritative Forensic Log Persistence
const SELF_SCOPED_GLOBAL_AUDIT_PREFIXES = [
  "USER_",
  "PENDING_BUSINESS_",
  "INVITATION_",
  "AUTH_",
  "WORKSPACE_AUDIT_INITIALIZED",
  "STATUTORY_TAX_POLICIES_CONFIRMED",
  "RBAC_TENANT_ISOLATION_VERIFIED",
  "SECURITY_ALERT"
];

function stripUndefinedProps<T extends Record<string, any>>(obj: T): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

transferRouter.post("/forensic-logs", authenticateIdentityOnly, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }

    const rawBody = req.body || {};
    const incomingLog = rawBody.log && typeof rawBody.log === "object" ? rawBody.log : rawBody;
    const action = typeof incomingLog?.action === "string" ? incomingLog.action.trim() : "";

    if (!action) {
      return res.status(400).json({
        success: false,
        error: "INVALID_LOG_PAYLOAD",
        message: "log.action is required."
      });
    }

    const rawBizSnake = typeof incomingLog.business_id === "string" ? incomingLog.business_id.trim() : "";
    const rawBizCamel = typeof incomingLog.businessId === "string" ? incomingLog.businessId.trim() : "";
    const rawBizId = rawBizSnake || rawBizCamel;
    const isGlobalScope = rawBizId === "" || rawBizId.toLowerCase() === "global";

    let canonicalBusinessId = "";
    if (isGlobalScope) {
      const isAllowedGlobalAction =
        req.user.isSuperAdmin ||
        incomingLog.audit_type === "AUTH_AUDIT_LOGS" ||
        SELF_SCOPED_GLOBAL_AUDIT_PREFIXES.some((prefix) => action.toUpperCase().startsWith(prefix));
      if (!isAllowedGlobalAction) {
        return res.status(400).json({
          success: false,
          error: "MISSING_TENANT_CONTEXT",
          message: "log.business_id is required for tenant-scoped forensic logs."
        });
      }
      canonicalBusinessId = req.user.isSuperAdmin && rawBizId ? rawBizId : req.user.business_id || "global";
    } else {
      if (isInvalidTenantId(rawBizId) || rawBizId.toUpperCase() === "DEFAULT") {
        return res.status(400).json({
          success: false,
          error: "MISSING_TENANT_CONTEXT",
          message: "log.business_id must be a valid tenant identifier."
        });
      }
      if (!req.user.isSuperAdmin && rawBizId !== req.user.business_id) {
        return res.status(403).json({
          success: false,
          error: "FORBIDDEN_TENANT_ACCESS",
          message: "Client is not authorized to record forensic logs for another tenant."
        });
      }
      canonicalBusinessId = rawBizId;
    }

    const logId =
      typeof incomingLog.id === "string" && incomingLog.id.trim()
        ? incomingLog.id.trim()
        : `flog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const timestamp =
      typeof incomingLog.timestamp === "string" && incomingLog.timestamp.trim()
        ? incomingLog.timestamp.trim()
        : new Date().toISOString();

    const requestedActorId =
      typeof incomingLog.actorId === "string" && incomingLog.actorId.trim()
        ? incomingLog.actorId.trim()
        : typeof incomingLog.userId === "string" && incomingLog.userId.trim()
          ? incomingLog.userId.trim()
          : "";

    const signaturePayload = {
      id: logId,
      business_id: canonicalBusinessId,
      action,
      actorId: req.user.uid,
      timestamp,
      details: incomingLog.details ?? "",
      beforeState: incomingLog.beforeState ?? null,
      afterState: incomingLog.afterState ?? null,
      keyVersion: "v2_server"
    };
    const serverSignature = computeServerHMACSignature(signaturePayload);

    const sealedRecord = stripUndefinedProps({
      ...incomingLog,
      id: logId,
      business_id: canonicalBusinessId,
      action,
      actorId: req.user.uid,
      userId: req.user.uid,
      ...(requestedActorId && requestedActorId !== req.user.uid ? { sourceActorId: requestedActorId } : {}),
      userName: incomingLog.userName || req.user.email || "USER",
      userRole: incomingLog.userRole || req.user.role || "EMPLOYEE",
      timestamp,
      details: incomingLog.details ?? "",
      beforeState: incomingLog.beforeState ?? null,
      afterState: incomingLog.afterState ?? null,
      keyVersion: "v2_server",
      signature: serverSignature,
      verifiedByServer: true,
      _server_timestamp: new Date().toISOString()
    });
    delete sealedRecord.businessId;
    delete sealedRecord.tenantId;
    delete sealedRecord.tenant_id;

    const adminDb = getAdminFirestore();
    await adminDb.collection("forensic_logs").doc(logId).set(sealedRecord);

    return res.status(201).json({
      success: true,
      id: logId,
      signature: serverSignature,
      keyVersion: "v2_server"
    });
  } catch (error: any) {
    const errMsg = String(error?.message || error || "");
    const isAdminUnavailable =
      errMsg.includes("PERMISSION_DENIED") ||
      errMsg.includes("Could not load the default credentials") ||
      errMsg.includes("UNAVAILABLE") ||
      errMsg.includes("Identity Toolkit");
    if (isAdminUnavailable) {
      return res.status(503).json({
        success: false,
        error: "ADMIN_FIRESTORE_UNAVAILABLE",
        message: "Server Admin Firestore access is unavailable in this environment."
      });
    }
    console.error("[Server Audit API] Forensic Log Write Error:", error);
    return res.status(500).json({
      success: false,
      error: "INTERNAL_SERVER_ERROR",
      message: "Failed to persist server forensic log."
    });
  }
});

// Endpoint 4: Internal Transfer Request (Phase D4-B-2.2 - Policy B / PENDING_APPROVAL)
transferRouter.post("/internal/request", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }

    const businessId = resolveAuthorizedTenantForRoute(req, res);
    if (!businessId) return;

    const normalizedRole = (req.user.role || "").trim().toUpperCase();
    const verifiedActor = await verifyServerEmployeeOperationalProfile({
      adminDb: getAdminFirestore(),
      uid: req.user.uid,
      email: req.user.email,
      businessId,
      actorBranchId: req.user.branch_id,
      claimedBranchId: req.body?.branchId ?? req.body?.branch_id,
      requireBranchScope: true,
      actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
      isSuperAdmin: req.user.isSuperAdmin,
      claimedRole: req.body?.initiatorRole ?? req.body?.operatorRole,
      claimedProfile: req.body?.operational_profile ?? req.body?.operationalProfile,
      capability: "transfer_initiate"
    });

    const resolvedBranchId = isBranchScopedTellerRole(verifiedActor.role)
      ? verifiedActor.branchId
      : verifiedActor.branchId ||
        req.user.branch_id ||
        (typeof req.body?.branchId === "string" ? req.body.branchId.trim() : undefined) ||
        (typeof req.body?.branch_id === "string" ? req.body.branch_id.trim() : undefined);

    const actor: ServerActorContext = {
      uid: req.user.uid,
      business_id: businessId,
      role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
      name: req.user.email || req.user.uid,
      email: req.user.email,
      branch_id: resolvedBranchId
    };

    const idempotencyKey = (req.headers["idempotency-key"] as string) || req.body?.idempotencyKey || undefined;

    const result = await ServerInternalTransferEngine.requestTransfer(
      {
        ...req.body,
        branchId: resolvedBranchId,
        businessId,
        idempotencyKey
      },
      actor
    );

    return res.status(201).json({
      success: true,
      message:
        result.status === "PENDING_RECEIPT"
          ? "Demande de transfert créée en attente d'acceptation explicite du destinataire. La balance destination reste inchangée jusqu'à acceptation."
          : "Demande de transfert interne enregistrée avec succès.",
      transfer: result,
      transferId: result.id,
      status: result.status
    });
  } catch (error: any) {
    console.error("[Server Internal Transfer API] Request Error:", error);
    if (error instanceof ServerProfileVerificationError) {
      return res.status(error.statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    if (error instanceof FinopsException) {
      const statusCode = mapFinopsExceptionStatus(error.code);
      return res.status(statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
      message: "Erreur interne lors de la création de la demande de transfert."
    });
  }
});

// Endpoint 5: Internal Transfer Approval & Atomic Execution (Phase D4-B-2.2)
transferRouter.post("/internal/:transferId/approve", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }

    const businessId = resolveAuthorizedTenantForRoute(req, res);
    if (!businessId) return;

    const transferId = req.params.transferId;
    if (!transferId || !transferId.trim()) {
      return res.status(400).json({ error: "INVALID_TRANSFER_ID", message: "L'identifiant du transfert est obligatoire." });
    }

    const normalizedRole = (req.user.role || "").trim().toUpperCase();
    if (!req.user.isSuperAdmin && !canApproveInternalTransferRole(normalizedRole)) {
      return res.status(403).json({
        error: "FORBIDDEN_ROLE",
        message: `Role '${req.user.role}' is not authorized to approve internal transfers.`
      });
    }

    const verifiedActor = await verifyServerEmployeeOperationalProfile({
      adminDb: getAdminFirestore(),
      uid: req.user.uid,
      email: req.user.email,
      businessId,
      actorBranchId: req.user.branch_id,
      actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
      isSuperAdmin: req.user.isSuperAdmin,
      claimedRole: req.body?.approverRole,
      claimedProfile: req.body?.operational_profile ?? req.body?.operationalProfile,
      capability: "transfer_approve"
    });

    const actor: ServerActorContext = {
      uid: req.user.uid,
      business_id: businessId,
      role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
      name: req.user.email || req.user.uid,
      email: req.user.email,
      branch_id: verifiedActor.branchId || req.user.branch_id
    };

    const idempotencyKey = (req.headers["idempotency-key"] as string) || req.body?.idempotencyKey || undefined;

    const result = await ServerInternalTransferEngine.approveTransfer(
      transferId.trim(),
      {
        ...req.body,
        businessId,
        idempotencyKey
      },
      actor
    );

    return res.status(200).json({
      success: true,
      message: "Transfert interne approuvé et exécuté avec succès.",
      transfer: result,
      transferId: result.id,
      status: result.status
    });
  } catch (error: any) {
    console.error("[Server Internal Transfer API] Approve Error:", error);
    if (error instanceof ServerProfileVerificationError) {
      return res.status(error.statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    if (error instanceof FinopsException) {
      const statusCode = mapFinopsExceptionStatus(error.code);
      return res.status(statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
      message: "Erreur interne lors de l'approbation du transfert."
    });
  }
});

// Endpoint 6: Internal Transfer Rejection (Phase D4-B-2.2)
transferRouter.post("/internal/:transferId/reject", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }

    const businessId = resolveAuthorizedTenantForRoute(req, res);
    if (!businessId) return;

    const transferId = req.params.transferId;
    if (!transferId || !transferId.trim()) {
      return res.status(400).json({ error: "INVALID_TRANSFER_ID", message: "L'identifiant du transfert est obligatoire." });
    }

    const rejectionReason = req.body?.rejectionReason || req.body?.reason || "";
    if (!rejectionReason || typeof rejectionReason !== "string" || rejectionReason.trim().length < 5) {
      return res.status(400).json({
        error: "REJECTION_REASON_REQUIRED",
        message: "Un motif de rejet d'au moins 5 caractères est obligatoire pour refuser un transfert."
      });
    }

    const normalizedRole = (req.user.role || "").trim().toUpperCase();
    if (!req.user.isSuperAdmin && !canApproveInternalTransferRole(normalizedRole)) {
      return res.status(403).json({
        error: "FORBIDDEN_ROLE",
        message: `Role '${req.user.role}' is not authorized to reject internal transfers.`
      });
    }

    const verifiedActor = await verifyServerEmployeeOperationalProfile({
      adminDb: getAdminFirestore(),
      uid: req.user.uid,
      email: req.user.email,
      businessId,
      actorBranchId: req.user.branch_id,
      actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
      isSuperAdmin: req.user.isSuperAdmin,
      claimedRole: req.body?.approverRole,
      claimedProfile: req.body?.operational_profile ?? req.body?.operationalProfile,
      capability: "transfer_approve"
    });

    const actor: ServerActorContext = {
      uid: req.user.uid,
      business_id: businessId,
      role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
      name: req.user.email || req.user.uid,
      email: req.user.email,
      branch_id: verifiedActor.branchId || req.user.branch_id
    };

    const idempotencyKey = (req.headers["idempotency-key"] as string) || req.body?.idempotencyKey || undefined;

    const result = await ServerInternalTransferEngine.rejectTransfer(
      transferId.trim(),
      {
        ...req.body,
        businessId,
        rejectionReason: rejectionReason.trim(),
        idempotencyKey
      },
      actor
    );

    return res.status(200).json({
      success: true,
      message: "Transfert interne rejeté avec succès.",
      transfer: result,
      transferId: result.id,
      status: result.status
    });
  } catch (error: any) {
    console.error("[Server Internal Transfer API] Reject Error:", error);
    if (error instanceof ServerProfileVerificationError) {
      return res.status(error.statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    if (error instanceof FinopsException) {
      const statusCode = mapFinopsExceptionStatus(error.code);
      return res.status(statusCode).json({
        error: error.code,
        message: error.message
      });
    }
    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
      message: "Erreur interne lors du rejet du transfert."
    });
  }
});

// Endpoint 7: Internal Transfer Safe Funding (P0-2.4)
transferRouter.post("/internal/fund-safe", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }

    const businessId = resolveAuthorizedTenantForRoute(req, res);
    if (!businessId) return;

    const normalizedRole = (req.user.role || "").trim().toUpperCase();
    const verifiedActor = await verifyServerEmployeeOperationalProfile({
      adminDb: getAdminFirestore(),
      uid: req.user.uid,
      email: req.user.email,
      businessId,
      actorBranchId: req.user.branch_id,
      claimedBranchId: req.body?.branchId ?? req.body?.branch_id,
      requireBranchScope: false,
      actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
      isSuperAdmin: req.user.isSuperAdmin,
      claimedRole: req.body?.initiatorRole ?? req.body?.operatorRole,
      claimedProfile: req.body?.operational_profile ?? req.body?.operationalProfile,
      capability: "transfer_initiate"
    });

    const actor: ServerActorContext = {
      uid: req.user.uid,
      business_id: businessId,
      role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
      name: req.user.email || req.user.uid,
      email: req.user.email,
      branch_id:
        verifiedActor.branchId ||
        req.user.branch_id ||
        (typeof req.body?.branchId === "string" ? req.body.branchId.trim() : undefined)
    };

    const idempotencyKey = (req.headers["idempotency-key"] as string) || req.body?.idempotencyKey || undefined;
    const result = await ServerInternalTransferEngine.fundSafe(
      {
        ...req.body,
        businessId,
        idempotencyKey
      },
      actor
    );

    return res.status(201).json({
      success: true,
      message: "Demande d'alimentation de coffre enregistrée avec succès.",
      transfer: result,
      transferId: result.id,
      status: result.status
    });
  } catch (error: any) {
    if (error instanceof ServerProfileVerificationError) {
      return res.status(error.statusCode).json({ error: error.code, message: error.message });
    }
    if (error instanceof FinopsException) {
      return res.status(mapFinopsExceptionStatus(error.code)).json({ error: error.code, message: error.message });
    }
    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
      message: "Erreur interne lors de la création de l'alimentation de coffre."
    });
  }
});

// Endpoint 8: Destination Teller Physical Receipt Confirmation (SAFE -> TILL, Gate 21A Phase 3)
transferRouter.post(
  "/internal/:transferId/confirm-receipt",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const businessId = resolveAuthorizedTenantForRoute(req, res);
      if (!businessId) return;

      const transferId = req.params.transferId;
      if (!transferId || !transferId.trim()) {
        return res.status(400).json({
          error: "INVALID_TRANSFER_ID",
          message: "L'identifiant du transfert est obligatoire."
        });
      }

      const normalizedRole = (req.user.role || "").trim().toUpperCase();
      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: getAdminFirestore(),
        uid: req.user.uid,
        email: req.user.email,
        businessId,
        actorBranchId: req.user.branch_id,
        requireBranchScope: isBranchScopedTellerRole(normalizedRole),
        actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
        isSuperAdmin: req.user.isSuperAdmin,
        capability: "cash"
      });

      const actor: ServerActorContext = {
        uid: req.user.uid,
        business_id: businessId,
        role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
        name: req.user.email || req.user.uid,
        email: req.user.email,
        emailVerified: req.user.emailVerified,
        branch_id: verifiedActor.branchId || req.user.branch_id
      };

      const idempotencyKey =
        (req.headers["idempotency-key"] as string) ||
        (req.headers["x-idempotency-key"] as string) ||
        req.body?.idempotencyKey ||
        undefined;

      const result = await ServerInternalTransferEngine.confirmReceipt(
        transferId.trim(),
        {
          businessId,
          notes: typeof req.body?.notes === "string" ? req.body.notes : undefined,
          idempotencyKey
        },
        actor
      );

      return res.status(200).json({
        success: true,
        message: "Réception physique des fonds confirmée avec succès.",
        transfer: result,
        transferId: result.id,
        status: result.status,
        receipt_status: result.receipt_status
      });
    } catch (error: any) {
      console.error("[Server Internal Transfer API] Confirm Receipt Error:", error);
      if (error instanceof ServerProfileVerificationError) {
        return res.status(error.statusCode).json({ error: error.code, message: error.message });
      }
      if (error instanceof FinopsException) {
        return res.status(mapFinopsExceptionStatus(error.code)).json({
          error: error.code,
          message: error.message
        });
      }
      return res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Erreur interne lors de la confirmation de réception physique."
      });
    }
  }
);

// Endpoint 9: Destination Teller Physical Receipt Refusal with Mandatory Reason (SAFE -> TILL, Gate 21A Phase 3)
transferRouter.post(
  "/internal/:transferId/refuse-receipt",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const businessId = resolveAuthorizedTenantForRoute(req, res);
      if (!businessId) return;

      const transferId = req.params.transferId;
      if (!transferId || !transferId.trim()) {
        return res.status(400).json({
          error: "INVALID_TRANSFER_ID",
          message: "L'identifiant du transfert est obligatoire."
        });
      }

      const reason = req.body?.reason || req.body?.refusalReason || "";
      if (!reason || typeof reason !== "string" || reason.trim().length < 5) {
        return res.status(400).json({
          error: "RECEIPT_REFUSAL_REASON_REQUIRED",
          message: "Un motif d'au moins 5 caractères est obligatoire pour signaler un refus de réception."
        });
      }

      const normalizedRole = (req.user.role || "").trim().toUpperCase();
      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: getAdminFirestore(),
        uid: req.user.uid,
        email: req.user.email,
        businessId,
        actorBranchId: req.user.branch_id,
        requireBranchScope: isBranchScopedTellerRole(normalizedRole),
        actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
        isSuperAdmin: req.user.isSuperAdmin,
        capability: "cash"
      });

      const actor: ServerActorContext = {
        uid: req.user.uid,
        business_id: businessId,
        role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
        name: req.user.email || req.user.uid,
        email: req.user.email,
        emailVerified: req.user.emailVerified,
        branch_id: verifiedActor.branchId || req.user.branch_id
      };

      const idempotencyKey =
        (req.headers["idempotency-key"] as string) ||
        (req.headers["x-idempotency-key"] as string) ||
        req.body?.idempotencyKey ||
        undefined;

      const result = await ServerInternalTransferEngine.refuseReceipt(
        transferId.trim(),
        {
          businessId,
          reason: reason.trim(),
          idempotencyKey
        },
        actor
      );

      return res.status(200).json({
        success: true,
        message: "Refus de réception physique signalé et journalisé pour traitement superviseur.",
        transfer: result,
        transferId: result.id,
        status: result.status,
        receipt_status: result.receipt_status
      });
    } catch (error: any) {
      console.error("[Server Internal Transfer API] Refuse Receipt Error:", error);
      if (error instanceof ServerProfileVerificationError) {
        return res.status(error.statusCode).json({ error: error.code, message: error.message });
      }
      if (error instanceof FinopsException) {
        return res.status(mapFinopsExceptionStatus(error.code)).json({
          error: error.code,
          message: error.message
        });
      }
      return res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Erreur interne lors du signalement de refus de réception."
      });
    }
  }
);

// Endpoint 10: Supervisor Resolution of a Refused Physical Receipt before Till Closure (Gate 21A Phase 3)
transferRouter.post(
  "/internal/:transferId/resolve-refusal",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const businessId = resolveAuthorizedTenantForRoute(req, res);
      if (!businessId) return;

      const transferId = req.params.transferId;
      if (!transferId || !transferId.trim()) {
        return res.status(400).json({
          error: "INVALID_TRANSFER_ID",
          message: "L'identifiant du transfert est obligatoire."
        });
      }

      const normalizedRole = (req.user.role || "").trim().toUpperCase();
      if (!req.user.isSuperAdmin && !canApproveInternalTransferRole(normalizedRole)) {
        return res.status(403).json({
          error: "FORBIDDEN_ROLE",
          message: `Role '${req.user.role}' is not authorized to resolve refused physical receipts.`
        });
      }

      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: getAdminFirestore(),
        uid: req.user.uid,
        email: req.user.email,
        businessId,
        actorBranchId: req.user.branch_id,
        actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
        isSuperAdmin: req.user.isSuperAdmin,
        capability: "transfer_approve"
      });

      const actor: ServerActorContext = {
        uid: req.user.uid,
        business_id: businessId,
        role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
        name: req.user.email || req.user.uid,
        email: req.user.email,
        emailVerified: req.user.emailVerified,
        branch_id: verifiedActor.branchId || req.user.branch_id
      };

      const idempotencyKey =
        (req.headers["idempotency-key"] as string) ||
        (req.headers["x-idempotency-key"] as string) ||
        req.body?.idempotencyKey ||
        undefined;

      const result = await ServerInternalTransferEngine.resolveRefusedReceipt(
        transferId.trim(),
        {
          businessId,
          resolutionAction: req.body?.resolutionAction,
          resolutionNotes: req.body?.resolutionNotes || req.body?.notes || "",
          resolutionReference: req.body?.resolutionReference,
          idempotencyKey
        },
        actor
      );

      return res.status(200).json({
        success: true,
        message: "Incident de réception physique résolu et journalisé avec succès.",
        transfer: result,
        transferId: result.id,
        status: result.status,
        receipt_status: result.receipt_status
      });
    } catch (error: any) {
      console.error("[Server Internal Transfer API] Resolve Refusal Error:", error);
      if (error instanceof ServerProfileVerificationError) {
        return res.status(error.statusCode).json({ error: error.code, message: error.message });
      }
      if (error instanceof FinopsException) {
        return res.status(mapFinopsExceptionStatus(error.code)).json({
          error: error.code,
          message: error.message
        });
      }
      return res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Erreur interne lors de la résolution du refus de réception."
      });
    }
  }
);

// Endpoint 11: Gate 23 — Authorized Destination Receiver Acceptance (All 4 directions)
// Debits source once, credits destination once, posts 1 balanced GL entry atomically.
transferRouter.post(
  "/internal/:transferId/accept",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const businessId = resolveAuthorizedTenantForRoute(req, res);
      if (!businessId) return;

      const transferId = req.params.transferId;
      if (!transferId || !transferId.trim()) {
        return res.status(400).json({
          error: "INVALID_TRANSFER_ID",
          message: "L'identifiant du transfert est obligatoire."
        });
      }

      const normalizedRole = (req.user.role || "").trim().toUpperCase();
      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: getAdminFirestore(),
        uid: req.user.uid,
        email: req.user.email,
        businessId,
        actorBranchId: req.user.branch_id,
        requireBranchScope: isBranchScopedTellerRole(normalizedRole) && normalizedRole !== "MASTER_HEAD_TELLER",
        actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
        isSuperAdmin: req.user.isSuperAdmin,
        claimedRole: req.body?.receiverRole ?? req.body?.approverRole,
        claimedProfile: req.body?.operational_profile ?? req.body?.operationalProfile,
        capability: "cash"
      });

      const actor: ServerActorContext = {
        uid: req.user.uid,
        business_id: businessId,
        role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
        name: req.user.email || req.user.uid,
        email: req.user.email,
        emailVerified: req.user.emailVerified,
        branch_id: verifiedActor.branchId || req.user.branch_id
      };

      const idempotencyKey =
        (req.headers["idempotency-key"] as string) ||
        (req.headers["x-idempotency-key"] as string) ||
        req.body?.idempotencyKey ||
        undefined;

      const result = await ServerInternalTransferEngine.acceptIncomingTransfer(
        transferId.trim(),
        {
          businessId,
          notes: typeof req.body?.notes === "string" ? req.body.notes : undefined,
          idempotencyKey
        },
        actor
      );

      return res.status(200).json({
        success: true,
        message: "Transfert accepté avec succès. La source a été débitée et la destination créditée de manière atomique.",
        transfer: result,
        transferId: result.id,
        status: result.status
      });
    } catch (error: any) {
      console.error("[Server Internal Transfer API] Accept Incoming Error:", error);
      if (error instanceof ServerProfileVerificationError) {
        return res.status(error.statusCode).json({ error: error.code, message: error.message });
      }
      if (error instanceof FinopsException) {
        return res.status(mapFinopsExceptionStatus(error.code)).json({
          error: error.code,
          message: error.message
        });
      }
      return res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Erreur interne lors de l'acceptation du transfert entrant."
      });
    }
  }
);

// Endpoint 12: Gate 23 — Authorized Destination Receiver Rejection (All 4 directions)
// Releases source reservation with zero balance or GL changes; preserves transfer history permanently.
transferRouter.post(
  "/internal/:transferId/reject-incoming",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const businessId = resolveAuthorizedTenantForRoute(req, res);
      if (!businessId) return;

      const transferId = req.params.transferId;
      if (!transferId || !transferId.trim()) {
        return res.status(400).json({
          error: "INVALID_TRANSFER_ID",
          message: "L'identifiant du transfert est obligatoire."
        });
      }

      const rejectionReason = req.body?.rejectionReason ?? req.body?.reason ?? "";
      if (typeof rejectionReason !== "string" || rejectionReason.trim().length < 5) {
        return res.status(400).json({
          error: "REJECTION_REASON_REQUIRED",
          message: "Un motif de rejet d'au moins 5 caractères est obligatoire pour refuser un transfert entrant."
        });
      }

      const normalizedRole = (req.user.role || "").trim().toUpperCase();
      const verifiedActor = await verifyServerEmployeeOperationalProfile({
        adminDb: getAdminFirestore(),
        uid: req.user.uid,
        email: req.user.email,
        businessId,
        actorBranchId: req.user.branch_id,
        requireBranchScope: isBranchScopedTellerRole(normalizedRole) && normalizedRole !== "MASTER_HEAD_TELLER",
        actorRole: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
        isSuperAdmin: req.user.isSuperAdmin,
        claimedRole: req.body?.receiverRole ?? req.body?.approverRole,
        claimedProfile: req.body?.operational_profile ?? req.body?.operationalProfile,
        capability: "cash"
      });

      const actor: ServerActorContext = {
        uid: req.user.uid,
        business_id: businessId,
        role: req.user.isSuperAdmin ? "SUPER_ADMIN" : verifiedActor.role,
        name: req.user.email || req.user.uid,
        email: req.user.email,
        emailVerified: req.user.emailVerified,
        branch_id: verifiedActor.branchId || req.user.branch_id
      };

      const idempotencyKey =
        (req.headers["idempotency-key"] as string) ||
        (req.headers["x-idempotency-key"] as string) ||
        req.body?.idempotencyKey ||
        undefined;

      const result = await ServerInternalTransferEngine.rejectIncomingTransfer(
        transferId.trim(),
        {
          businessId,
          rejectionReason: rejectionReason.trim(),
          idempotencyKey
        },
        actor
      );

      return res.status(200).json({
        success: true,
        message: "Transfert entrant rejeté. La destination n'a subi aucune modification et les fonds réservés à la source ont été libérés.",
        transfer: result,
        transferId: result.id,
        status: result.status
      });
    } catch (error: any) {
      console.error("[Server Internal Transfer API] Reject Incoming Error:", error);
      if (error instanceof ServerProfileVerificationError) {
        return res.status(error.statusCode).json({ error: error.code, message: error.message });
      }
      if (error instanceof FinopsException) {
        return res.status(mapFinopsExceptionStatus(error.code)).json({
          error: error.code,
          message: error.message
        });
      }
      return res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Erreur interne lors du rejet du transfert entrant."
      });
    }
  }
);

// Endpoint 13: GATE TILL-04C — Server-filtered visible internal transfers (zero inter-teller leakage)
transferRouter.get(
  "/internal/visible",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const businessId = resolveAuthorizedTenantForRoute(req, res);
      if (!businessId) return;

      const normalizedRole = (req.user.role || "").trim().toUpperCase();
      const actor: ServerActorContext = {
        uid: req.user.uid,
        business_id: businessId,
        role: req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole,
        name: req.user.email || req.user.uid,
        email: req.user.email,
        emailVerified: req.user.emailVerified,
        branch_id: req.user.branch_id
      };

      const rawStatus = typeof req.query?.status === "string" ? req.query.status : undefined;
      const rawLimit = typeof req.query?.limit === "string" ? Number(req.query.limit) : undefined;
      const transfers = await ServerInternalTransferEngine.listVisibleTransfers(
        {
          businessId,
          status: rawStatus,
          limit: Number.isFinite(rawLimit) ? rawLimit : undefined
        },
        actor
      );

      return res.status(200).json({
        success: true,
        transfers,
        count: transfers.length
      });
    } catch (error: any) {
      console.error("[Server Internal Transfer API] List Visible Error:", error);
      if (error instanceof ServerProfileVerificationError) {
        return res.status(error.statusCode).json({ error: error.code, message: error.message });
      }
      if (error instanceof FinopsException) {
        return res.status(mapFinopsExceptionStatus(error.code)).json({
          error: error.code,
          message: error.message
        });
      }
      return res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Erreur interne lors de la lecture des transferts visibles."
      });
    }
  }
);

// Endpoint 14: GATE TILL-04C — Cancel pending internal transfer (initiator or scoped supervisor; TTS closure blocked)
transferRouter.post(
  "/internal/:transferId/cancel",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      }

      const businessId = resolveAuthorizedTenantForRoute(req, res);
      if (!businessId) return;

      const transferId = req.params.transferId;
      if (!transferId || !transferId.trim()) {
        return res.status(400).json({
          error: "INVALID_TRANSFER_ID",
          message: "L'identifiant du transfert est obligatoire."
        });
      }

      const cancellationReason = req.body?.cancellationReason ?? req.body?.reason ?? "";
      if (typeof cancellationReason !== "string" || cancellationReason.trim().length < 5) {
        return res.status(400).json({
          error: "CANCELLATION_REASON_REQUIRED",
          message: "Un motif d'annulation d'au moins 5 caractères est obligatoire."
        });
      }

      const normalizedRole = (req.user.role || "").trim().toUpperCase();
      let resolvedBranchId = req.user.branch_id;
      let resolvedRole = req.user.isSuperAdmin ? "SUPER_ADMIN" : normalizedRole;

      // Verify operational profile for non-executive roles; allow MASTER_HEAD_TELLER allowlist resolution
      if (!req.user.isSuperAdmin && !["OWNER", "ADMIN", "SUPER_ADMIN"].includes(normalizedRole)) {
        const verifiedActor = await verifyServerEmployeeOperationalProfile({
          adminDb: getAdminFirestore(),
          uid: req.user.uid,
          email: req.user.email,
          businessId,
          actorBranchId: req.user.branch_id,
          requireBranchScope: isBranchScopedTellerRole(normalizedRole) && normalizedRole !== "MASTER_HEAD_TELLER",
          actorRole: normalizedRole,
          isSuperAdmin: false,
          claimedRole: req.body?.actorRole ?? req.body?.approverRole,
          claimedProfile: req.body?.operational_profile ?? req.body?.operationalProfile,
          capability: "cash"
        });
        resolvedRole = verifiedActor.role;
        resolvedBranchId = verifiedActor.branchId || req.user.branch_id;
      }

      const actor: ServerActorContext = {
        uid: req.user.uid,
        business_id: businessId,
        role: resolvedRole,
        name: req.user.email || req.user.uid,
        email: req.user.email,
        emailVerified: req.user.emailVerified,
        branch_id: resolvedBranchId
      };

      const idempotencyKey =
        (req.headers["idempotency-key"] as string) ||
        (req.headers["x-idempotency-key"] as string) ||
        req.body?.idempotencyKey ||
        undefined;

      const result = await ServerInternalTransferEngine.cancelTransfer(
        transferId.trim(),
        {
          businessId,
          cancellationReason: cancellationReason.trim(),
          idempotencyKey
        },
        actor
      );

      return res.status(200).json({
        success: true,
        message: "Transfert annulé. La réservation source a été libérée sans écriture comptable.",
        transfer: result,
        transferId: result.id,
        status: result.status
      });
    } catch (error: any) {
      console.error("[Server Internal Transfer API] Cancel Transfer Error:", error);
      if (error instanceof ServerProfileVerificationError) {
        return res.status(error.statusCode).json({ error: error.code, message: error.message });
      }
      if (error instanceof FinopsException) {
        return res.status(mapFinopsExceptionStatus(error.code)).json({
          error: error.code,
          message: error.message
        });
      }
      return res.status(500).json({
        error: "INTERNAL_SERVER_ERROR",
        message: "Erreur interne lors de l'annulation du transfert."
      });
    }
  }
);

