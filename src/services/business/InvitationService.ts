import crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { getAdminFirestore, getAdminAuth } from "../../lib/firebaseAdmin";
import { isInvalidTenantId } from "../../modules/workflow/approval/serverAuthMiddleware";
import { extractRawOperationalProfileFromRecord } from "../../domains/rbac/operationalProfilePolicy";
import {
  ASSIGNABLE_INVITE_ROLES,
  INVITE_SENDER_ROLES,
  validateInviteRoleAssignment
} from "../../domains/rbac/invitationRolePolicy";
import { getCanonicalRolePermissions } from "../../domains/rbac/identityLifecyclePolicy";
import {
  EmailNotificationService,
  type EmailSendResult,
  type SendEmailOptions
} from "../email/EmailNotificationService";

export { ASSIGNABLE_INVITE_ROLES, INVITE_SENDER_ROLES };

export type InvitationDeliveryStatus = "CREATED_IN_FIRESTORE" | "SENT" | "FAILED";
export type InvitationDeliveryProvider = "RESEND" | "SENDGRID" | "SIMULATED" | "NONE" | "CUSTOM";

export interface InvitationEmailDispatchResult {
  deliveryStatus: InvitationDeliveryStatus;
  deliveryProvider: InvitationDeliveryProvider;
  deliveryError: string | null;
  messageId?: string;
}

export interface SendInvitationDetailedResult {
  inviteId: string;
  deliveryStatus: InvitationDeliveryStatus;
  deliveryProvider: InvitationDeliveryProvider;
  deliveryError: string | null;
  expiresAt: string;
  invitedAt: string;
}

export interface ResendInvitationDetailedResult {
  inviteId: string;
  email: string;
  deliveryStatus: InvitationDeliveryStatus;
  deliveryProvider: InvitationDeliveryProvider;
  deliveryError: string | null;
  expiresAt: string;
  invitedAt: string;
}

export interface InvitationShareableLinkResult {
  inviteId: string;
  acceptUrl: string;
  expiresAt?: string;
  status: string;
}

const DEFAULT_PUBLIC_APP_URL = "https://finopsht.vercel.app";

function resolvePublicAppBaseUrl(explicitBaseUrl?: string): string {
  const candidates = [
    explicitBaseUrl,
    process.env.APP_URL,
    process.env.PUBLIC_APP_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/^https?:\/\//i, "")}`
      : undefined,
    DEFAULT_PUBLIC_APP_URL
  ];

  for (const raw of candidates) {
    if (!raw || typeof raw !== "string") continue;
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
      }
    } catch {
      continue;
    }
  }
  return DEFAULT_PUBLIC_APP_URL;
}

export function buildInvitationAcceptUrl(tokenOrId: string, baseUrl?: string): string {
  const cleanToken = String(tokenOrId || "").trim();
  if (!cleanToken) {
    throw new Error("INVALID_INVITATION_TOKEN");
  }
  const base = resolvePublicAppBaseUrl(baseUrl);
  return `${base}/accept-invitation?token=${encodeURIComponent(cleanToken)}`;
}

function sanitizeDeliveryError(raw: unknown): string | null {
  if (!raw) return null;
  const text = (raw instanceof Error ? raw.message : String(raw))
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [REDACTED]")
    .replace(/tok_[A-Za-z0-9]+/gi, "[TOKEN_REDACTED]")
    .replace(/(?:re_|re\.|SG\.)[A-Za-z0-9._\-]{8,}/g, "[KEY_REDACTED]")
    .trim();
  return text ? text.slice(0, 240) : null;
}

function isExpiryPast(rawExpiry: unknown): { isExpired: boolean; expiresAtIso?: string } {
  if (!rawExpiry) return { isExpired: false };
  const expiryMs =
    typeof (rawExpiry as any)?.toMillis === "function"
      ? (rawExpiry as any).toMillis()
      : Date.parse(String(rawExpiry));
  if (Number.isNaN(expiryMs)) return { isExpired: false };
  return {
    isExpired: expiryMs < Date.now(),
    expiresAtIso: new Date(expiryMs).toISOString()
  };
}

export async function dispatchInvitationEmail(params: {
  to: string;
  name?: string;
  role: string;
  businessId: string;
  businessName: string;
  inviteId: string;
  acceptUrl: string;
  expiresAt?: string;
  isResend?: boolean;
  sendEmailFn?: (options: SendEmailOptions) => Promise<EmailSendResult>;
}): Promise<InvitationEmailDispatchResult> {
  const isCustomDispatcher = typeof params.sendEmailFn === "function";

  // Never trigger real external emails during automated tests unless a mock dispatcher is injected
  if (!isCustomDispatcher && (process.env.NODE_ENV === "test" || process.env.VITEST)) {
    return {
      deliveryStatus: "CREATED_IN_FIRESTORE",
      deliveryProvider: "NONE",
      deliveryError: "Envoi email désactivé en environnement de test."
    };
  }

  const displayName = params.name?.trim() || params.to;
  const expiryText = params.expiresAt
    ? new Date(params.expiresAt).toLocaleDateString("fr-FR", {
        day: "2-digit",
        month: "long",
        year: "numeric"
      })
    : "7 jours";
  const subjectPrefix = params.isResend ? "Rappel d'invitation" : "Invitation";
  const sendFn = params.sendEmailFn || EmailNotificationService.sendEmail.bind(EmailNotificationService);

  try {
    const res = await sendFn({
      to: params.to,
      subject: `${subjectPrefix} FINOPS ERP — ${params.businessName}`,
      title: `Rejoindre ${params.businessName} (${params.role})`,
      message: [
        `Bonjour ${displayName},`,
        "",
        `Vous êtes invité(e) à rejoindre ${params.businessName} sur FINOPS ERP avec le rôle ${params.role}.`,
        `Cette invitation expire le ${expiryText}.`,
        "",
        `Connectez-vous avec votre adresse vérifiée (${params.to}) puis cliquez sur le bouton ci-dessous pour accepter l'invitation.`
      ].join("\n"),
      notificationType: "INVITATION",
      severity: "INFO",
      actionUrl: params.acceptUrl,
      actionLabel: "Accepter l'invitation",
      businessId: params.businessId
    });

    if (!res || !res.success) {
      return {
        deliveryStatus: "FAILED",
        deliveryProvider: res?.provider && res.provider !== "SIMULATED" ? res.provider : "NONE",
        deliveryError: sanitizeDeliveryError(res?.error) || "Échec de l'envoi de l'email d'invitation."
      };
    }

    // CRITICAL: SIMULATED is NEVER treated as SENT
    if (res.provider === "SIMULATED") {
      return {
        deliveryStatus: "CREATED_IN_FIRESTORE",
        deliveryProvider: "SIMULATED",
        deliveryError: "Fournisseur email non configuré (mode simulation).",
        messageId: res.messageId
      };
    }

    return {
      deliveryStatus: "SENT",
      deliveryProvider: res.provider,
      deliveryError: null,
      messageId: res.messageId
    };
  } catch (err: any) {
    return {
      deliveryStatus: "FAILED",
      deliveryProvider: "NONE",
      deliveryError: sanitizeDeliveryError(err) || "Erreur lors de l'envoi de l'email d'invitation."
    };
  }
}

export const INACTIVE_BUSINESS_STATUSES = new Set([
  "SUSPENDED",
  "DISABLED",
  "INACTIVE",
  "CANCELLED",
  "TERMINATED",
  "ARCHIVED",
  "DELETED"
]);

export interface AcceptInvitationResult {
  success: true;
  alreadyAccepted: boolean;
  inviteId: string;
  businessId: string;
  businessName: string;
  role: string;
  membershipId: string;
  employeeId: string;
}

function isValidFirestoreDocId(rawId: unknown): rawId is string {
  if (typeof rawId !== "string") return false;
  const trimmed = rawId.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (trimmed.includes("/") || trimmed.includes("\\")) return false;
  return true;
}

function tokensEqualConstantTime(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class InvitationService {
  /**
   * Helper to get Firestore instance with exact project & database binding.
   */
  private static getDb() {
    return getAdminFirestore();
  }

  /**
   * Resolves an invitation document ID strictly by its `token` field (no doc ID fallback).
   */
  private static async resolveInvitationDocIdByTokenOnly(
    db: FirebaseFirestore.Firestore,
    cleanToken: string
  ): Promise<string | null> {
    if (!isValidFirestoreDocId(cleanToken)) {
      return null;
    }
    const col = db.collection("invitations") as any;
    const baseQuery = col.where("token", "==", cleanToken);
    const snap = typeof baseQuery.limit === "function" ? await baseQuery.limit(1).get() : await baseQuery.get();
    if (snap && !snap.empty && Array.isArray(snap.docs) && snap.docs.length > 0) {
      return snap.docs[0].id;
    }
    return null;
  }

  /**
   * Resolves an invitation document ID safely from either an invitation doc ID or a token value.
   */
  private static async resolveInvitationDocId(db: FirebaseFirestore.Firestore, rawTokenOrId: string): Promise<string | null> {
    if (!isValidFirestoreDocId(rawTokenOrId)) {
      return null;
    }
    const cleanToken = rawTokenOrId.trim();
    const directDoc = await db.doc(`invitations/${cleanToken}`).get();
    if (directDoc.exists) {
      return directDoc.id;
    }

    const col = db.collection("invitations") as any;
    const baseQuery = col.where("token", "==", cleanToken);
    const snap = typeof baseQuery.limit === "function" ? await baseQuery.limit(1).get() : await baseQuery.get();
    if (snap && !snap.empty && Array.isArray(snap.docs) && snap.docs.length > 0) {
      return snap.docs[0].id;
    }
    return null;
  }

  /**
   * Sends an invitation to a colleague.
   */
  static async sendInvitation(
    businessId: string,
    email: string,
    role: string,
    sender: {
      uid: string;
      name: string;
      role?: string;
      business_id?: string;
      isSuperAdmin?: boolean;
    },
    operationalProfile?: string,
    options?: {
      employeeId?: string;
      branchId?: string;
      departmentId?: string;
      permissions?: string[];
      firebaseUid?: string;
      name?: string;
      baseUrl?: string;
      sendEmailFn?: (options: SendEmailOptions) => Promise<EmailSendResult>;
    }
  ): Promise<string> {
    const detailed = await this.sendInvitationWithDetails(
      businessId,
      email,
      role,
      sender,
      operationalProfile,
      options
    );
    return detailed.inviteId;
  }

  /**
   * Sends an invitation, persists it atomically, and honestly dispatches the invitation email.
   * The invitation is ALWAYS preserved in Firestore even if email delivery fails.
   */
  static async sendInvitationWithDetails(
    businessId: string,
    email: string,
    role: string,
    sender: {
      uid: string;
      name: string;
      role?: string;
      business_id?: string;
      isSuperAdmin?: boolean;
    },
    operationalProfile?: string,
    options?: {
      employeeId?: string;
      branchId?: string;
      departmentId?: string;
      permissions?: string[];
      firebaseUid?: string;
      name?: string;
      baseUrl?: string;
      sendEmailFn?: (options: SendEmailOptions) => Promise<EmailSendResult>;
    }
  ): Promise<SendInvitationDetailedResult> {
    if (!businessId || !email || !sender?.uid) {
      throw new Error("MISSING_INVITATION_DETAILS");
    }

    if (!sender.isSuperAdmin && (!sender.business_id || sender.business_id !== businessId)) {
      throw new Error("FORBIDDEN_TENANT_ACCESS");
    }

    const validation = validateInviteRoleAssignment({
      senderRole: sender.role,
      senderIsSuperAdmin: sender.isSuperAdmin,
      targetRole: role,
      operationalProfile,
      allowLegacyBarberAlias: false
    });
    if (!validation.valid) {
      throw new Error(validation.code);
    }
    const targetRole = validation.targetRole;
    const compat = { normalizedProfile: validation.normalizedProfile };

    const db = this.getDb();
    const inviteId = `inv_${crypto.randomBytes(8).toString("hex")}`;
    const secureToken = `tok_${crypto.randomBytes(24).toString("hex")}`;
    const now = FieldValue.serverTimestamp();
    const invitedAtIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const normalizedEmail = email.toLowerCase().trim();

    let resolvedBusinessName = "";
    try {
      const bizDoc = await db.doc(`businesses/${businessId}`).get();
      if (bizDoc.exists) {
        resolvedBusinessName = String(bizDoc.data()?.name || bizDoc.data()?.companyName || "").trim();
      }
    } catch {
      // Non-fatal: business name enrichment is best-effort
    }

    const cleanEmployeeId =
      options?.employeeId && isValidFirestoreDocId(options.employeeId)
        ? options.employeeId.trim()
        : undefined;
    const cleanBranchId = options?.branchId?.trim() || undefined;
    const cleanDepartmentId = options?.departmentId?.trim() || undefined;
    const cleanFirebaseUid =
      options?.firebaseUid && isValidFirestoreDocId(options.firebaseUid)
        ? options.firebaseUid.trim()
        : undefined;
    const cleanName = options?.name?.trim() || undefined;

    const invitation: Record<string, any> = {
      id: inviteId,
      token: secureToken,
      business_id: businessId,
      businessId: businessId,
      ...(resolvedBusinessName
        ? {
            business_name: resolvedBusinessName,
            businessName: resolvedBusinessName
          }
        : {}),
      email: normalizedEmail,
      normalizedEmail,
      ...(cleanName ? { name: cleanName } : {}),
      role: targetRole,
      ...(compat.normalizedProfile
        ? {
            operational_profile: compat.normalizedProfile,
            operationalProfile: compat.normalizedProfile
          }
        : {}),
      ...(cleanEmployeeId ? { employeeId: cleanEmployeeId, employee_id: cleanEmployeeId } : {}),
      ...(cleanBranchId ? { branchId: cleanBranchId, branch_id: cleanBranchId } : {}),
      ...(cleanDepartmentId ? { departmentId: cleanDepartmentId, department_id: cleanDepartmentId } : {}),
      permissions:
        Array.isArray(options?.permissions) && options.permissions.length > 0
          ? options.permissions
          : getCanonicalRolePermissions(targetRole),
      ...(cleanFirebaseUid ? { firebase_uid: cleanFirebaseUid } : {}),
      identityVersion: 1,
      invitationVersion: 1,
      deliveryStatus: "CREATED_IN_FIRESTORE",
      deliveryProvider: "NONE",
      deliveryError: null,
      status: "PENDING",
      senderId: sender.uid,
      senderName: sender.name,
      ...(sender.role ? { senderRole: String(sender.role).trim().toUpperCase() } : {}),
      invitedAt: invitedAtIso,
      expiresAt,
      createdAt: now,
      updatedAt: now
    };

    await db.runTransaction(async (transaction) => {
      const inviteRef = db.doc(`invitations/${inviteId}`);
      transaction.set(inviteRef, invitation);
      // Forensic log NEVER records plaintext invitation tokens
      transaction.set(db.collection("forensic_logs").doc(), {
        business_id: businessId,
        businessId: businessId,
        userId: sender.uid,
        userName: sender.name,
        action: "INVITATION_SENT",
        payload: {
          inviteId,
          invitedEmail: normalizedEmail,
          role: targetRole,
          operationalProfile: compat.normalizedProfile,
          branchId: cleanBranchId || null,
          departmentId: cleanDepartmentId || null,
          employeeId: cleanEmployeeId || null,
          expiresAt
        },
        timestamp: now,
        severity: "info"
      });
    });

    // Dispatch email AFTER persistence transaction commits so invitation is always preserved
    const acceptUrl = buildInvitationAcceptUrl(secureToken, options?.baseUrl);
    const dispatchResult = await dispatchInvitationEmail({
      to: normalizedEmail,
      name: cleanName,
      role: targetRole,
      businessId,
      businessName: resolvedBusinessName || "FINOPS Enterprise",
      inviteId,
      acceptUrl,
      expiresAt,
      sendEmailFn: options?.sendEmailFn
    });

    try {
      await db.doc(`invitations/${inviteId}`).update({
        deliveryStatus: dispatchResult.deliveryStatus,
        deliveryProvider: dispatchResult.deliveryProvider,
        deliveryError: dispatchResult.deliveryError,
        ...(dispatchResult.messageId ? { deliveryMessageId: dispatchResult.messageId } : {}),
        deliveryAttemptedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    } catch (updateErr) {
      console.warn(
        "[InvitationService] Failed to persist delivery status for invite",
        inviteId,
        sanitizeDeliveryError(updateErr)
      );
    }

    return {
      inviteId,
      deliveryStatus: dispatchResult.deliveryStatus,
      deliveryProvider: dispatchResult.deliveryProvider,
      deliveryError: dispatchResult.deliveryError,
      expiresAt,
      invitedAt: invitedAtIso
    };
  }

  /**
   * Returns a valid shareable acceptance link for an active, non-expired, non-revoked invitation.
   * Strictly restricted to authorized tenant admins (OWNER/MANAGER/ADMIN/SUPER_ADMIN).
   */
  static async getInvitationShareableLink(
    inviteId: string,
    actor: {
      uid: string;
      role?: string;
      business_id?: string;
      isSuperAdmin?: boolean;
    },
    baseUrl?: string
  ): Promise<InvitationShareableLinkResult> {
    if (!inviteId || !isValidFirestoreDocId(inviteId)) {
      throw new Error("INVALID_INVITATION_ID");
    }
    if (!actor?.uid) {
      throw new Error("FORBIDDEN_ROLE");
    }

    const actorRole = String(actor.role || "").trim().toUpperCase();
    if (!actor.isSuperAdmin && !INVITE_SENDER_ROLES.has(actorRole)) {
      throw new Error("FORBIDDEN_ROLE");
    }

    const db = this.getDb();
    const inviteRef = db.doc(`invitations/${inviteId.trim()}`);
    const inviteDoc = await inviteRef.get();
    if (!inviteDoc.exists) {
      throw new Error("INVITATION_NOT_FOUND");
    }

    const inviteData = inviteDoc.data() || {};
    const inviteBizId = String(inviteData.business_id || inviteData.businessId || "").trim();
    if (!actor.isSuperAdmin && (!actor.business_id || !inviteBizId || actor.business_id !== inviteBizId)) {
      throw new Error("FORBIDDEN_TENANT_ACCESS");
    }

    const rawStatus = String(inviteData.status || "").trim().toUpperCase();
    if (rawStatus === "REVOKED") {
      throw new Error("INVITATION_REVOKED");
    }
    if (rawStatus === "ACCEPTED") {
      throw new Error("INVITATION_ALREADY_ACCEPTED");
    }
    if (rawStatus === "EXPIRED") {
      throw new Error("INVITATION_EXPIRED");
    }
    if (rawStatus !== "PENDING" && rawStatus !== "SENT") {
      throw new Error("INVITATION_NOT_PENDING");
    }

    const expiryInfo = isExpiryPast(inviteData.expiresAt || inviteData.expires_at);
    if (expiryInfo.isExpired) {
      throw new Error("INVITATION_EXPIRED");
    }

    let token = typeof inviteData.token === "string" ? inviteData.token.trim() : "";
    if (!token) {
      token = `tok_${crypto.randomBytes(24).toString("hex")}`;
      await inviteRef.update({
        token,
        updatedAt: FieldValue.serverTimestamp()
      });
    }

    return {
      inviteId: inviteDoc.id,
      acceptUrl: buildInvitationAcceptUrl(token, baseUrl),
      expiresAt: expiryInfo.expiresAtIso,
      status: rawStatus
    };
  }

  /**
   * Resends an existing pending/expired invitation (rotating token and extending expiry by 7 days)
   * and honestly dispatches a fresh email containing the new acceptance link.
   */
  static async resendInvitationWithEmail(
    inviteId: string,
    actor: {
      uid: string;
      name: string;
      role?: string;
      business_id?: string;
      isSuperAdmin?: boolean;
    },
    options?: {
      baseUrl?: string;
      sendEmailFn?: (options: SendEmailOptions) => Promise<EmailSendResult>;
    }
  ): Promise<ResendInvitationDetailedResult> {
    if (!inviteId || !isValidFirestoreDocId(inviteId)) {
      throw new Error("INVALID_INVITATION_ID");
    }
    if (!actor?.uid) {
      throw new Error("FORBIDDEN_ROLE");
    }

    const actorRole = String(actor.role || "").trim().toUpperCase();
    if (!actor.isSuperAdmin && !INVITE_SENDER_ROLES.has(actorRole)) {
      throw new Error("FORBIDDEN_ROLE");
    }

    const db = this.getDb();
    const cleanInviteId = inviteId.trim();
    const inviteRef = db.doc(`invitations/${cleanInviteId}`);
    const newToken = `tok_${crypto.randomBytes(24).toString("hex")}`;
    const invitedAtIso = new Date().toISOString();
    const newExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const now = FieldValue.serverTimestamp();

    let inviteBusinessId = "";
    let inviteEmail = "";
    let inviteName = "";
    let inviteRole = "EMPLOYEE";
    let inviteBusinessName = "";

    await db.runTransaction(async (transaction) => {
      const inviteDoc = await transaction.get(inviteRef);
      if (!inviteDoc.exists) {
        throw new Error("INVITATION_NOT_FOUND");
      }

      const data = inviteDoc.data() || {};
      inviteBusinessId = String(data.business_id || data.businessId || "").trim();
      if (!actor.isSuperAdmin && (!actor.business_id || !inviteBusinessId || actor.business_id !== inviteBusinessId)) {
        throw new Error("FORBIDDEN_TENANT_ACCESS");
      }

      const rawStatus = String(data.status || "").trim().toUpperCase();
      if (rawStatus === "ACCEPTED") {
        throw new Error("INVITATION_ALREADY_ACCEPTED");
      }
      if (rawStatus === "REVOKED") {
        throw new Error("INVITATION_REVOKED");
      }
      if (rawStatus !== "PENDING" && rawStatus !== "SENT" && rawStatus !== "EXPIRED") {
        throw new Error("INVITATION_NOT_PENDING");
      }

      inviteEmail = String(data.email || data.normalizedEmail || "").toLowerCase().trim();
      inviteName = String(data.name || "").trim();
      inviteRole = String(data.role || "EMPLOYEE").trim().toUpperCase();
      inviteBusinessName = String(data.businessName || data.business_name || "").trim();

      transaction.update(inviteRef, {
        token: newToken,
        status: "PENDING",
        deliveryStatus: "CREATED_IN_FIRESTORE",
        deliveryProvider: "NONE",
        deliveryError: null,
        invitedAt: invitedAtIso,
        expiresAt: newExpiresAt,
        updatedAt: now
      });

      // Forensic log NEVER records plaintext invitation tokens
      transaction.set(db.collection("forensic_logs").doc(), {
        business_id: inviteBusinessId,
        businessId: inviteBusinessId,
        userId: actor.uid,
        userName: actor.name,
        action: "INVITATION_RESENT",
        payload: {
          inviteId: cleanInviteId,
          invitedEmail: inviteEmail,
          role: inviteRole,
          expiresAt: newExpiresAt
        },
        timestamp: now,
        severity: "info"
      });
    });

    if (!inviteBusinessName && inviteBusinessId && isValidFirestoreDocId(inviteBusinessId)) {
      try {
        const bizDoc = await db.doc(`businesses/${inviteBusinessId}`).get();
        if (bizDoc.exists) {
          inviteBusinessName = String(bizDoc.data()?.name || bizDoc.data()?.companyName || "").trim();
        }
      } catch {
        // Non-fatal
      }
    }

    const acceptUrl = buildInvitationAcceptUrl(newToken, options?.baseUrl);
    const dispatchResult = await dispatchInvitationEmail({
      to: inviteEmail,
      name: inviteName || undefined,
      role: inviteRole,
      businessId: inviteBusinessId,
      businessName: inviteBusinessName || "FINOPS Enterprise",
      inviteId: cleanInviteId,
      acceptUrl,
      expiresAt: newExpiresAt,
      isResend: true,
      sendEmailFn: options?.sendEmailFn
    });

    try {
      await inviteRef.update({
        deliveryStatus: dispatchResult.deliveryStatus,
        deliveryProvider: dispatchResult.deliveryProvider,
        deliveryError: dispatchResult.deliveryError,
        ...(dispatchResult.messageId ? { deliveryMessageId: dispatchResult.messageId } : {}),
        deliveryAttemptedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    } catch (updateErr) {
      console.warn(
        "[InvitationService] Failed to persist resend delivery status for invite",
        cleanInviteId,
        sanitizeDeliveryError(updateErr)
      );
    }

    return {
      inviteId: cleanInviteId,
      email: inviteEmail,
      deliveryStatus: dispatchResult.deliveryStatus,
      deliveryProvider: dispatchResult.deliveryProvider,
      deliveryError: dispatchResult.deliveryError,
      expiresAt: newExpiresAt,
      invitedAt: invitedAtIso
    };
  }

  /**
   * Retrieves public metadata for an invitation by ID or token.
   * Returns only sanitized public display fields (no secrets, UIDs, or internal PII).
   */
  static async getInvitationPublicMetadata(tokenOrId: string): Promise<{
    id: string;
    businessId: string;
    businessName: string;
    role: string;
    senderName: string;
    status: string;
    expiresAt?: string;
    isExpired: boolean;
  } | null> {
    if (!isValidFirestoreDocId(tokenOrId)) return null;
    const db = this.getDb();
    const cleanToken = String(tokenOrId).trim();

    let inviteDoc = await db.doc(`invitations/${cleanToken}`).get();
    if (!inviteDoc.exists) {
      const col = db.collection("invitations") as any;
      const baseQuery = col.where("token", "==", cleanToken);
      const snap = typeof baseQuery.limit === "function" ? await baseQuery.limit(1).get() : await baseQuery.get();
      if (snap && !snap.empty && Array.isArray(snap.docs) && snap.docs.length > 0) {
        inviteDoc = snap.docs[0];
      }
    }

    if (!inviteDoc.exists) {
      return null;
    }

    const data = inviteDoc.data() || {};
    const businessId = String(data.businessId || data.business_id || "");
    const rawExpiry = data.expiresAt || data.expires_at;
    let isExpired = false;
    let expiresAtIso: string | undefined = undefined;

    if (rawExpiry) {
      const expiryMs = typeof rawExpiry?.toMillis === "function" ? rawExpiry.toMillis() : Date.parse(String(rawExpiry));
      if (!Number.isNaN(expiryMs)) {
        expiresAtIso = new Date(expiryMs).toISOString();
        if (expiryMs < Date.now()) {
          isExpired = true;
        }
      }
    }

    let businessName = String(data.businessName || data.business_name || "").trim() || "FINOPS Enterprise";
    if (businessId && isValidFirestoreDocId(businessId)) {
      try {
        const bizDoc = await db.doc(`businesses/${businessId}`).get();
        if (bizDoc.exists) {
          businessName = bizDoc.data()?.name || bizDoc.data()?.companyName || businessName;
        }
      } catch {
        // Fallback to cached/default name safely
      }
    }

    return {
      id: inviteDoc.id,
      businessId,
      businessName,
      role: String(data.role || "EMPLOYEE").toUpperCase(),
      senderName: String(data.senderName || "Un administrateur"),
      status: String(data.status || "PENDING").toUpperCase(),
      expiresAt: expiresAtIso,
      isExpired
    };
  }

  /**
   * Accepts a pending (or idempotently already-accepted by the same user) invitation
   * and creates/activates employee, membership, and user records atomically.
   */
  static async acceptInvitation(
    inviteId: string,
    user: {
      uid: string;
      email: string;
      name: string;
      emailVerified?: boolean;
      existingBusinessId?: string;
      isSuperAdmin?: boolean;
    },
    options?: {
      token?: string;
    }
  ): Promise<AcceptInvitationResult> {
    const providedTokenRaw = options?.token;
    const hasExplicitToken = providedTokenRaw !== undefined;
    const cleanToken = typeof providedTokenRaw === "string" ? providedTokenRaw.trim() : "";

    if (hasExplicitToken && (!cleanToken || !isValidFirestoreDocId(cleanToken))) {
      throw new Error("INVALID_INVITATION_TOKEN");
    }

    const cleanInviteInput = typeof inviteId === "string" ? inviteId.trim() : "";
    if ((!cleanInviteInput && !cleanToken) || !user?.uid || !user?.email) {
      throw new Error("MISSING_ACCEPTANCE_DETAILS");
    }

    if (cleanInviteInput && !isValidFirestoreDocId(cleanInviteInput)) {
      throw new Error("INVALID_INVITATION_ID");
    }

    // Strict email verification enforcement: unverified emails must never activate invitations
    if (user.emailVerified !== true) {
      throw new Error("EMAIL_VERIFICATION_REQUIRED");
    }

    const db = this.getDb();
    let resolvedInviteId = "";
    if (cleanToken) {
      if (cleanInviteInput) {
        const directDoc = await db.doc(`invitations/${cleanInviteInput}`).get();
        if (directDoc.exists) {
          resolvedInviteId = directDoc.id;
        } else {
          const byToken = await this.resolveInvitationDocIdByTokenOnly(db, cleanToken);
          if (!byToken) {
            throw new Error("INVITATION_TOKEN_INVALID");
          }
          resolvedInviteId = byToken;
        }
      } else {
        const byToken = await this.resolveInvitationDocIdByTokenOnly(db, cleanToken);
        if (!byToken) {
          throw new Error("INVITATION_TOKEN_INVALID");
        }
        resolvedInviteId = byToken;
      }
    } else {
      resolvedInviteId = (await this.resolveInvitationDocId(db, cleanInviteInput)) || cleanInviteInput;
    }
    const now = FieldValue.serverTimestamp();
    const normalizedUserEmail = user.email.toLowerCase().trim();

    let acceptedBusinessId = "";
    let acceptedBusinessName = "";
    let acceptedRole = "";
    let acceptedBranchId = "";
    let acceptedOperationalProfile: string | null = null;
    let acceptedMembershipId = "";
    let acceptedEmployeeId = "";
    let alreadyAccepted = false;

    await db.runTransaction(async (transaction) => {
      const inviteRef = db.doc(`invitations/${resolvedInviteId}`);
      const userRef = db.doc(`users/${user.uid}`);

      const [inviteDoc, userDoc] = await Promise.all([
        transaction.get(inviteRef),
        transaction.get(userRef)
      ]);

      if (!inviteDoc.exists) throw new Error(cleanToken ? "INVITATION_TOKEN_INVALID" : "INVITATION_NOT_FOUND");

      const inviteData = inviteDoc.data()!;

      // Strict token verification when a token was explicitly provided:
      // Reject rotated/stale/mismatched tokens unconditionally (never fall back to email match).
      if (cleanToken) {
        const storedToken = typeof inviteData.token === "string" ? inviteData.token.trim() : "";
        if (!storedToken || !tokensEqualConstantTime(storedToken, cleanToken)) {
          throw new Error("INVITATION_TOKEN_INVALID");
        }
      }

      const rawStatus = String(inviteData.status || "").trim().toUpperCase();

      if (rawStatus === "REVOKED") {
        throw new Error("INVITATION_REVOKED");
      }

      const rawExpiry = inviteData.expiresAt || inviteData.expires_at;
      if (rawExpiry && rawStatus !== "ACCEPTED") {
        const expiryMs =
          typeof rawExpiry?.toMillis === "function"
            ? rawExpiry.toMillis()
            : Date.parse(String(rawExpiry));
        if (!Number.isNaN(expiryMs) && expiryMs < Date.now()) {
          throw new Error("INVITATION_EXPIRED");
        }
      }

      const invitedEmail = String(
        inviteData.email || inviteData.normalizedEmail || ""
      )
        .toLowerCase()
        .trim();
      if (!invitedEmail || invitedEmail !== normalizedUserEmail) {
        throw new Error("INVITATION_RECIPIENT_MISMATCH");
      }

      // If invitation is explicitly bound to an existing Firebase UID, reject any other UID
      const boundInviteUid = String(inviteData.firebase_uid || inviteData.targetUid || "").trim();
      if (boundInviteUid && boundInviteUid !== user.uid) {
        throw new Error("INVITATION_UID_MISMATCH");
      }

      const rawTargetRole = String(inviteData.role || "EMPLOYEE")
        .trim()
        .toUpperCase();
      const inviteProfileInfo = extractRawOperationalProfileFromRecord(inviteData);
      if (inviteProfileInfo.conflict) {
        throw new Error("CONFLICTING_OPERATIONAL_PROFILE_FIELDS");
      }

      const prePolicyCheck = validateInviteRoleAssignment({
        targetRole: rawTargetRole,
        operationalProfile: inviteProfileInfo.rawValue,
        allowLegacyBarberAlias: true,
        skipSenderCheck: true
      });
      if (!prePolicyCheck.valid) {
        throw new Error(prePolicyCheck.code);
      }
      const targetRole = prePolicyCheck.targetRole;

      const invBizSnake =
        typeof inviteData.business_id === "string" ? inviteData.business_id.trim() : "";
      const invBizCamel =
        typeof inviteData.businessId === "string" ? inviteData.businessId.trim() : "";
      if (invBizSnake && invBizCamel && invBizSnake !== invBizCamel) {
        throw new Error("INVALID_INVITATION_TENANT");
      }

      const businessId = invBizSnake || invBizCamel || "";
      if (!businessId || isInvalidTenantId(businessId) || !isValidFirestoreDocId(businessId)) {
        throw new Error("INVALID_INVITATION_TENANT");
      }

      const callerClaimBiz =
        typeof user.existingBusinessId === "string" ? user.existingBusinessId.trim() : "";
      if (
        callerClaimBiz &&
        !isInvalidTenantId(callerClaimBiz) &&
        callerClaimBiz !== businessId
      ) {
        throw new Error("TENANT_CONFLICT_EXISTING_MEMBERSHIP");
      }

      const existingUserData = userDoc.exists ? userDoc.data() || {} : {};
      if (userDoc.exists) {
        const uBiz1 =
          typeof existingUserData.business_id === "string" ? existingUserData.business_id.trim() : "";
        const uBiz2 =
          typeof existingUserData.businessId === "string" ? existingUserData.businessId.trim() : "";
        if (
          uBiz1 &&
          uBiz2 &&
          !isInvalidTenantId(uBiz1) &&
          !isInvalidTenantId(uBiz2) &&
          uBiz1 !== uBiz2
        ) {
          throw new Error("TENANT_CONFLICT_EXISTING_MEMBERSHIP");
        }
        const existingBizId = uBiz1 || uBiz2;
        const existingBizStatus = String(
          existingUserData.businessStatus || existingUserData.business_status || ""
        ).toUpperCase();
        if (
          existingBizId &&
          !isInvalidTenantId(existingBizId) &&
          existingBizId !== businessId &&
          existingBizStatus !== "CANCELLED"
        ) {
          throw new Error("TENANT_CONFLICT_EXISTING_MEMBERSHIP");
        }
      }

      const bizRef = db.doc(`businesses/${businessId}`);
      const membershipId = `${businessId}_${user.uid}`;
      const membershipRef = db.doc(`memberships/${membershipId}`);

      const preLinkedEmpIdRaw = String(
        inviteData.employeeId || inviteData.employee_id || ""
      ).trim();
      const hasValidPreLinkedEmpId = Boolean(preLinkedEmpIdRaw && isValidFirestoreDocId(preLinkedEmpIdRaw));
      if (preLinkedEmpIdRaw && !hasValidPreLinkedEmpId) {
        throw new Error("INVALID_INVITATION_TENANT");
      }
      const preEmpRef = hasValidPreLinkedEmpId ? db.doc(`employees/${preLinkedEmpIdRaw}`) : null;

      const rawSenderId = String(
        inviteData.senderId || inviteData.sender_id || inviteData.invitedBy || ""
      ).trim();
      const senderUserRef =
        rawSenderId && isValidFirestoreDocId(rawSenderId) ? db.doc(`users/${rawSenderId}`) : null;
      const senderMemRef =
        rawSenderId && isValidFirestoreDocId(rawSenderId)
          ? db.doc(`memberships/${businessId}_${rawSenderId}`)
          : null;

      const [bizDoc, memDoc, preEmpDoc, senderUserDoc, senderMemDoc] = await Promise.all([
        transaction.get(bizRef),
        transaction.get(membershipRef),
        preEmpRef ? transaction.get(preEmpRef) : Promise.resolve(null),
        senderUserRef ? transaction.get(senderUserRef) : Promise.resolve(null),
        senderMemRef ? transaction.get(senderMemRef) : Promise.resolve(null)
      ]);

      if (!bizDoc.exists) {
        throw new Error("BUSINESS_NOT_FOUND");
      }

      const bizData = bizDoc.data() || {};
      const bizStatus = String(bizData.status || "").trim().toUpperCase();
      if (INACTIVE_BUSINESS_STATUSES.has(bizStatus)) {
        throw new Error("BUSINESS_INACTIVE");
      }

      if (rawSenderId) {
        const bizOwnerUid = String(bizData.ownerId || bizData.owner_id || "").trim();
        const sUserData = senderUserDoc && senderUserDoc.exists ? senderUserDoc.data() || {} : null;
        const sMemData = senderMemDoc && senderMemDoc.exists ? senderMemDoc.data() || {} : null;

        const sAcctStatus = String(
          sUserData?.accountStatus || sUserData?.account_status || sUserData?.status || ""
        )
          .trim()
          .toUpperCase();
        if (
          sAcctStatus === "SUSPENDED" ||
          sAcctStatus === "DISABLED" ||
          sAcctStatus === "REVOKED" ||
          sAcctStatus === "TERMINATED"
        ) {
          throw new Error("FORBIDDEN_ROLE");
        }

        const sMemStatus = String(sMemData?.status || "").trim().toUpperCase();
        if (sMemData && (sMemStatus === "SUSPENDED" || sMemStatus === "REVOKED" || sMemStatus === "INACTIVE")) {
          throw new Error("FORBIDDEN_ROLE");
        }

        const sUserBiz = String(sUserData?.business_id || sUserData?.businessId || "").trim();
        const sMemBiz = String(sMemData?.business_id || sMemData?.businessId || "").trim();
        const sIsSuperAdmin = String(sUserData?.role || "").trim().toUpperCase() === "SUPER_ADMIN";
        const sBelongsToBiz =
          bizOwnerUid === rawSenderId ||
          sIsSuperAdmin ||
          sUserBiz === businessId ||
          sMemBiz === businessId;
        if (!sBelongsToBiz) {
          throw new Error("FORBIDDEN_ROLE");
        }

        const resolvedSenderRole =
          bizOwnerUid === rawSenderId
            ? "OWNER"
            : String(sMemData?.role || sUserData?.role || inviteData.senderRole || "")
                .trim()
                .toUpperCase();

        const senderPolicyCheck = validateInviteRoleAssignment({
          senderRole: resolvedSenderRole,
          senderIsSuperAdmin: sIsSuperAdmin,
          targetRole,
          operationalProfile: inviteProfileInfo.rawValue,
          allowLegacyBarberAlias: true
        });
        if (!senderPolicyCheck.valid) {
          throw new Error(senderPolicyCheck.code);
        }
      }

      const businessName =
        String(
          bizData.name ||
            bizData.companyName ||
            bizData.businessName ||
            inviteData.businessName ||
            inviteData.business_name ||
            businessId
        ).trim() || businessId;

      const profileCompat = { normalizedProfile: prePolicyCheck.normalizedProfile };

      // Explicitly clear obsolete operational_profile/operationalProfile when new role has none
      const profileFields = profileCompat.normalizedProfile
        ? {
            operational_profile: profileCompat.normalizedProfile,
            operationalProfile: profileCompat.normalizedProfile
          }
        : {
            operational_profile: null,
            operationalProfile: null
          };

      // Idempotency branch: already accepted by the SAME authenticated user
      if (rawStatus === "ACCEPTED") {
        const acceptedByUid = String(inviteData.acceptedByUid || inviteData.uid || "").trim();
        const memData = memDoc.exists ? memDoc.data() || {} : null;
        const memMatchesUser = Boolean(
          memData &&
            memData.uid === user.uid &&
            (memData.business_id === businessId || memData.businessId === businessId)
        );

        if (acceptedByUid && acceptedByUid !== user.uid) {
          throw new Error("INVITATION_NOT_PENDING");
        }
        if (!acceptedByUid && !memMatchesUser) {
          throw new Error("INVITATION_NOT_PENDING");
        }

        const existingEmpId =
          String(
            memData?.employee_id ||
              memData?.employeeId ||
              existingUserData.employee_id ||
              existingUserData.employeeId ||
              preLinkedEmpIdRaw ||
              `emp_${user.uid}`
          ).trim();

        alreadyAccepted = true;
        acceptedBusinessId = businessId;
        acceptedBusinessName = businessName;
        acceptedRole = targetRole;
        acceptedOperationalProfile = profileCompat.normalizedProfile ?? null;
        acceptedBranchId = String(
          memData?.branchId ||
            memData?.branch_id ||
            existingUserData.branchId ||
            existingUserData.branch_id ||
            inviteData.branchId ||
            inviteData.branch_id ||
            ""
        ).trim();
        acceptedMembershipId = membershipId;
        acceptedEmployeeId = existingEmpId;
        return;
      }

      if (rawStatus !== "PENDING" && rawStatus !== "SENT") {
        throw new Error("INVITATION_NOT_PENDING");
      }

      let preEmpData: Record<string, any> | null = null;
      if (preEmpDoc && preEmpDoc.exists) {
        preEmpData = preEmpDoc.data() || {};
        const preEmpBiz = String(preEmpData.business_id || preEmpData.businessId || "").trim();
        if (preEmpBiz && preEmpBiz !== businessId) {
          throw new Error("INVALID_INVITATION_TENANT");
        }
        const preEmpUid = String(preEmpData.uid || preEmpData.firebase_uid || "").trim();
        if (preEmpUid && preEmpUid !== user.uid) {
          throw new Error("TENANT_CONFLICT_EXISTING_MEMBERSHIP");
        }
      }

      const existingMemData = memDoc.exists ? memDoc.data() || {} : null;

      // Versioned invitation guard: reject superseded invitations whose identityVersion is older than target state
      const inviteVersion = Number(inviteData.identityVersion ?? inviteData.invitationVersion ?? 0);
      const currentTargetVersion = Math.max(
        Number(existingMemData?.identityVersion ?? 0),
        Number(preEmpData?.identityVersion ?? 0),
        Number(existingUserData?.identityVersion ?? 0)
      );
      if (inviteVersion > 0 && currentTargetVersion > inviteVersion) {
        throw new Error("INVITATION_SUPERSEDED");
      }
      const effectiveIdentityVersion = Math.max(inviteVersion, currentTargetVersion, 1);

      const employeeId =
        (existingMemData && String(existingMemData.employee_id || existingMemData.employeeId || "").trim()) ||
        (hasValidPreLinkedEmpId ? preLinkedEmpIdRaw : "") ||
        (typeof existingUserData.employee_id === "string" && existingUserData.employee_id.trim()) ||
        (typeof existingUserData.employeeId === "string" && existingUserData.employeeId.trim()) ||
        `emp_${crypto.randomBytes(6).toString("hex")}`;

      const effectiveBranchId = String(
        inviteData.branchId ||
          inviteData.branch_id ||
          preEmpData?.branchId ||
          preEmpData?.branch_id ||
          existingMemData?.branchId ||
          existingMemData?.branch_id ||
          existingUserData?.branchId ||
          existingUserData?.branch_id ||
          ""
      ).trim();
      const effectiveDepartmentId = String(
        inviteData.departmentId ||
          inviteData.department_id ||
          preEmpData?.departmentId ||
          preEmpData?.department_id ||
          existingMemData?.departmentId ||
          existingMemData?.department_id ||
          existingUserData?.departmentId ||
          existingUserData?.department_id ||
          ""
      ).trim();

      // Always recompute canonical role permissions (NEVER inherit stale permissions from an old role!)
      const effectivePermissions: string[] =
        Array.isArray(inviteData.permissions) && inviteData.permissions.length > 0
          ? inviteData.permissions
          : getCanonicalRolePermissions(targetRole);

      acceptedBusinessId = businessId;
      acceptedBusinessName = businessName;
      acceptedRole = targetRole;
      acceptedOperationalProfile = profileCompat.normalizedProfile ?? null;
      acceptedBranchId = effectiveBranchId;
      acceptedMembershipId = membershipId;
      acceptedEmployeeId = employeeId;

      // 1. Update Invitation
      transaction.update(inviteRef, {
        status: "ACCEPTED",
        acceptedAt: now,
        acceptedByUid: user.uid,
        firebase_uid: user.uid,
        businessName,
        business_name: businessName,
        employeeId,
        employee_id: employeeId,
        identityVersion: effectiveIdentityVersion,
        updatedAt: now
      });

      // 2. Create or Activate Employee (reusing pre-linked employee record if present)
      const employeeData = {
        ...(preEmpData || {}),
        id: employeeId,
        business_id: businessId,
        businessId: businessId,
        ...(effectiveBranchId ? { branchId: effectiveBranchId, branch_id: effectiveBranchId } : {}),
        ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId, department_id: effectiveDepartmentId } : {}),
        permissions: effectivePermissions,
        uid: user.uid,
        firebase_uid: user.uid,
        email: normalizedUserEmail,
        normalizedEmail: normalizedUserEmail,
        name: (preEmpData?.name && String(preEmpData.name).trim()) || user.name,
        displayName: (preEmpData?.displayName && String(preEmpData.displayName).trim()) || user.name,
        role: targetRole,
        ...profileFields,
        identityVersion: effectiveIdentityVersion,
        identitySyncState: "SYNCING",
        identitySyncError: null,
        status: "ACTIVE",
        isActive: true,
        onboardingComplete: true,
        createdAt: preEmpData?.createdAt || now,
        updatedAt: now
      };
      transaction.set(db.doc(`employees/${employeeId}`), employeeData, { merge: true });

      // 3. Create / Merge Membership (Authoritative SSOT)
      const membershipData = {
        id: membershipId,
        uid: user.uid,
        email: normalizedUserEmail,
        normalizedEmail: normalizedUserEmail,
        business_id: businessId,
        businessId: businessId,
        ...(effectiveBranchId ? { branchId: effectiveBranchId, branch_id: effectiveBranchId } : {}),
        ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId, department_id: effectiveDepartmentId } : {}),
        permissions: effectivePermissions,
        role: targetRole,
        ...profileFields,
        identityVersion: effectiveIdentityVersion,
        identitySyncState: "SYNCING",
        identitySyncError: null,
        status: "ACTIVE",
        joinedAt: existingMemData?.joinedAt || now,
        updatedAt: now,
        employee_id: employeeId,
        employeeId: employeeId,
        customClaimsSynced: false
      };
      transaction.set(membershipRef, membershipData, { merge: true });

      // 4. Update User Profile
      transaction.set(
        userRef,
        {
          id: user.uid,
          uid: user.uid,
          email: normalizedUserEmail,
          normalizedEmail: normalizedUserEmail,
          emailVerified: true,
          pendingEmailReconnect: false,
          name: existingUserData?.name || user.name,
          displayName: existingUserData?.displayName || user.name,
          business_id: businessId,
          businessId: businessId,
          ...(effectiveBranchId ? { branchId: effectiveBranchId, branch_id: effectiveBranchId } : {}),
          ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId, department_id: effectiveDepartmentId } : {}),
          permissions: effectivePermissions,
          employee_id: employeeId,
          employeeId: employeeId,
          role: targetRole,
          ...profileFields,
          identityVersion: effectiveIdentityVersion,
          identitySyncState: "SYNCING",
          identitySyncError: null,
          account_status: "ACTIVE",
          accountStatus: "ACTIVE",
          business_status: bizData.status || "ACTIVE",
          businessStatus: bizData.status || "ACTIVE",
          onboarding_completed: true,
          onboardingComplete: true,
          customClaimsSynced: false,
          updatedAt: now
        },
        { merge: true }
      );

      // 5. Audit Log (never logs plaintext token)
      transaction.set(db.collection("forensic_logs").doc(), {
        business_id: businessId,
        businessId: businessId,
        userId: user.uid,
        userName: user.name,
        action: "INVITATION_ACCEPTED",
        payload: {
          inviteId: resolvedInviteId,
          employeeId,
          role: targetRole,
          identityVersion: effectiveIdentityVersion,
          branchId: effectiveBranchId || null,
          departmentId: effectiveDepartmentId || null,
          operationalProfile: profileCompat.normalizedProfile
        },
        timestamp: now,
        severity: "success"
      });
    });

    // 6. Update Custom Claims with sync state recording (also reconciles on idempotent retry)
    try {
      const auth = getAdminAuth();
      const claimsPayload: Record<string, any> = {
        business_id: acceptedBusinessId,
        businessId: acceptedBusinessId,
        role: acceptedRole,
        ...(acceptedBranchId ? { branch_id: acceptedBranchId, branchId: acceptedBranchId } : {})
      };
      await auth.setCustomUserClaims(user.uid, claimsPayload);

      const syncNow = FieldValue.serverTimestamp();
      await Promise.all([
        db.doc(`users/${user.uid}`).update({
          customClaimsSynced: true,
          customClaimsSyncedAt: syncNow,
          customClaimsError: null,
          identitySyncState: "SYNCED",
          identitySyncError: null
        }),
        db.doc(`memberships/${acceptedMembershipId}`).update({
          customClaimsSynced: true,
          customClaimsSyncedAt: syncNow,
          customClaimsError: null,
          identitySyncState: "SYNCED",
          identitySyncError: null
        }),
        acceptedEmployeeId
          ? db.doc(`employees/${acceptedEmployeeId}`).update({
              identitySyncState: "SYNCED",
              identitySyncError: null
            }).catch(() => {})
          : Promise.resolve()
      ]);
    } catch (err: any) {
      console.error("[InvitationService] Custom Claims sync failed after Firestore write:", err?.message || err);
      const errMessage = err?.message || String(err);
      const syncNow = FieldValue.serverTimestamp();
      await Promise.all([
        db.doc(`users/${user.uid}`).update({
          customClaimsSynced: false,
          customClaimsError: errMessage,
          customClaimsFailedAt: syncNow,
          identitySyncState: "REQUIRES_RECONCILIATION",
          identitySyncError: errMessage
        }).catch(() => {}),
        db.doc(`memberships/${acceptedMembershipId}`).update({
          customClaimsSynced: false,
          customClaimsError: errMessage,
          customClaimsFailedAt: syncNow,
          identitySyncState: "REQUIRES_RECONCILIATION",
          identitySyncError: errMessage
        }).catch(() => {}),
        acceptedEmployeeId
          ? db.doc(`employees/${acceptedEmployeeId}`).update({
              identitySyncState: "REQUIRES_RECONCILIATION",
              identitySyncError: errMessage
            }).catch(() => {})
          : Promise.resolve()
      ]);
      throw new Error("CUSTOM_CLAIMS_SYNC_FAILED");
    }

    return {
      success: true,
      alreadyAccepted,
      inviteId: resolvedInviteId,
      businessId: acceptedBusinessId,
      businessName: acceptedBusinessName,
      role: acceptedRole,
      membershipId: acceptedMembershipId,
      employeeId: acceptedEmployeeId
    };
  }

  /**
   * Idempotent reconciliation of Firebase Auth Custom Claims with Firestore User Profile / Membership.
   */
  static async reconcileCustomClaims(
    targetUid: string,
    actor: { uid: string; isSuperAdmin?: boolean }
  ): Promise<{ success: boolean; businessId: string; role: string }> {
    if (!targetUid || !actor?.uid) {
      throw new Error("MISSING_RECONCILIATION_DETAILS");
    }

    if (!actor.isSuperAdmin && actor.uid !== targetUid) {
      throw new Error("UNAUTHORIZED_RECONCILIATION_ATTEMPT");
    }

    const db = this.getDb();
    const userDoc = await db.doc(`users/${targetUid}`).get();
    if (!userDoc.exists) {
      throw new Error("USER_PROFILE_NOT_FOUND");
    }

    const userData = userDoc.data() || {};
    const businessId = String(userData.business_id || userData.businessId || "").trim();

    if (!businessId || isInvalidTenantId(businessId)) {
      throw new Error("NO_VALID_TENANT_MEMBERSHIP");
    }

    const membershipId = `${businessId}_${targetUid}`;
    const memDoc = await db.doc(`memberships/${membershipId}`).get();
    if (!memDoc.exists) {
      throw new Error("MEMBERSHIP_RECORD_NOT_FOUND");
    }

    const memData = memDoc.data() || {};
    if (memData.uid !== targetUid || (memData.business_id !== businessId && memData.businessId !== businessId)) {
      throw new Error("TENANT_MEMBERSHIP_MISMATCH");
    }

    // Authoritative role comes from membership SSOT first (never stale users copy)
    const role = String(memData.role || userData.role || "").trim().toUpperCase();
    if (!role) {
      throw new Error("NO_VALID_TENANT_MEMBERSHIP");
    }

    const branchId = String(
      memData.branchId || memData.branch_id || userData.branchId || userData.branch_id || ""
    ).trim();
    const operationalProfile =
      memData.operational_profile !== undefined
        ? memData.operational_profile
        : memData.operationalProfile !== undefined
          ? memData.operationalProfile
          : userData.operational_profile ?? null;
    const identityVersion =
      Number(memData.identityVersion ?? userData.identityVersion ?? 0) || undefined;

    const auth = getAdminAuth();
    await auth.setCustomUserClaims(targetUid, {
      business_id: businessId,
      businessId: businessId,
      role: role,
      ...(branchId ? { branch_id: branchId, branchId } : {}),
      ...(operationalProfile ? { operational_profile: operationalProfile } : {}),
      ...(identityVersion ? { identityVersion } : {})
    });

    const now = FieldValue.serverTimestamp();
    await Promise.all([
      db.doc(`users/${targetUid}`).update({
        role,
        operational_profile: operationalProfile ?? null,
        operationalProfile: operationalProfile ?? null,
        customClaimsSynced: true,
        customClaimsSyncedAt: now,
        customClaimsError: null,
        emailSyncStatus: "SYNCED",
        identitySyncState: "SYNCED",
        identitySyncError: null
      }),
      db.doc(`memberships/${membershipId}`).update({
        customClaimsSynced: true,
        customClaimsSyncedAt: now,
        customClaimsError: null,
        identitySyncState: "SYNCED",
        identitySyncError: null
      })
    ]);

    return {
      success: true,
      businessId,
      role
    };
  }

  /**
   * Rejects an invitation after verifying status and recipient/admin authorization inside a transaction.
   */
  static async rejectInvitation(
    inviteId: string,
    actor:
      | string
      | {
          uid: string;
          email?: string;
          emailVerified?: boolean;
          role?: string;
          business_id?: string;
          isSuperAdmin?: boolean;
        }
  ): Promise<void> {
    if (!inviteId || !actor) {
      throw new Error("MISSING_REJECTION_DETAILS");
    }

    const actorObj = typeof actor === "string" ? { uid: actor } : actor;
    const db = this.getDb();
    const now = FieldValue.serverTimestamp();

    await db.runTransaction(async (transaction) => {
      const inviteRef = db.doc(`invitations/${inviteId}`);
      const inviteDoc = await transaction.get(inviteRef);
      if (!inviteDoc.exists) throw new Error("INVITATION_NOT_FOUND");

      const inviteData = inviteDoc.data()!;
      if (inviteData.status !== "PENDING") {
        throw new Error("INVITATION_NOT_PENDING");
      }

      const inviteEmail = String(
        inviteData.email || inviteData.normalizedEmail || ""
      )
        .toLowerCase()
        .trim();
      const inviteBizId = inviteData.business_id || inviteData.businessId || "";
      const actorEmail = (actorObj.email || "").toLowerCase().trim();
      const actorRole = (actorObj.role || "").trim().toUpperCase();

      const isAuthorizedTenantAdmin = Boolean(
        actorObj.isSuperAdmin ||
          (inviteBizId &&
            actorObj.business_id === inviteBizId &&
            INVITE_SENDER_ROLES.has(actorRole))
      );
      const isRecipient = Boolean(
        actorEmail &&
          inviteEmail &&
          actorEmail === inviteEmail &&
          actorObj.emailVerified !== false
      );

      if (!isRecipient && !isAuthorizedTenantAdmin) {
        if (actorEmail && inviteEmail && actorEmail === inviteEmail && actorObj.emailVerified === false) {
          throw new Error("EMAIL_VERIFICATION_REQUIRED");
        }
        throw new Error("UNAUTHORIZED_INVITATION_ACTION");
      }

      transaction.update(inviteRef, {
        status: "REJECTED",
        rejectedAt: now,
        rejectedByUid: actorObj.uid,
        updatedAt: now
      });
    });
  }
}

