import crypto from "crypto";
import {
  IdentityDivergence,
  IdentitySyncState,
  InvitationDeliveryStatus,
  canActorManageTargetIdentity,
  detectIdentityDivergences,
  getCanonicalRolePermissions,
  resolveTargetOperationalProfile
} from "../../domains/rbac/identityLifecyclePolicy";
import {
  extractRawOperationalProfileFromRecord,
  isTellerRole,
  normalizeRole
} from "../../domains/rbac/operationalProfilePolicy";
import { EmailNotificationService } from "../email/EmailNotificationService";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACTIVE_INVITATION_STATUSES = new Set(["PENDING", "SENT"]);

export interface IdentityLifecycleActor {
  uid: string;
  email?: string;
  role?: string;
  businessId?: string;
  isSuperAdmin?: boolean;
}

export interface InvitationEmailDispatchInput {
  to: string;
  name: string;
  role: string;
  businessId: string;
  businessName: string;
  invitationId: string;
  identityVersion: number;
}

export interface InvitationEmailDispatchResult {
  status: InvitationDeliveryStatus;
  provider?: string;
  messageId?: string;
  error?: string;
}

export interface ChangeUserIdentityAndRoleInput {
  adminDb: any;
  adminAuth: any;
  actor: IdentityLifecycleActor;
  targetUid?: string;
  employeeId?: string;
  businessId?: string;
  newEmail?: string;
  newRole?: string;
  newOperationalProfile?: string | null;
  hasOperationalProfileInput?: boolean;
  newBranchId?: string;
  newDepartmentId?: string;
  displayName?: string;
  position?: string;
  operationId?: string;
  skipEmailDelivery?: boolean;
  emailDispatcher?: (
    opts: InvitationEmailDispatchInput
  ) => Promise<InvitationEmailDispatchResult>;
}

export interface ChangeUserIdentityAndRoleResult {
  success: boolean;
  statusCode: number;
  error?: string;
  message: string;
  operationId: string;
  unchanged?: boolean;
  requiresRetry?: boolean;
  identityVersion?: number;
  identitySyncState?: IdentitySyncState;
  targetUid?: string | null;
  employeeId?: string | null;
  businessId?: string;
  oldEmail?: string;
  newEmail?: string;
  oldRole?: string;
  newRole?: string;
  oldOperationalProfile?: string | null;
  newOperationalProfile?: string | null;
  permissions?: string[];
  branchId?: string | null;
  departmentId?: string | null;
  authSyncStatus?: "UPDATED" | "UNCHANGED" | "NOT_APPLICABLE" | "FAILED";
  firestoreSyncStatus?: "UPDATED" | "UNCHANGED" | "FAILED";
  claimsSyncStatus?: "SYNCED" | "SKIPPED" | "FAILED";
  invitationSyncStatus?: "REPLACED" | "REVOKED_ONLY" | "NONE" | "FAILED";
  emailDeliveryStatus?: InvitationDeliveryStatus;
  emailDeliveryError?: string | null;
  revokedInvitationIds?: string[];
  newInvitationId?: string | null;
  deactivatedTillIds?: string[];
  openSessionWarnings?: string[];
  emailVerificationRequired?: boolean;
}

export interface ReconcileUserIdentityInput {
  adminDb: any;
  adminAuth: any;
  actor: IdentityLifecycleActor;
  targetUid?: string;
  employeeId?: string;
  businessId?: string;
}

export interface ReconcileUserIdentityResult {
  success: boolean;
  statusCode: number;
  error?: string;
  message: string;
  operationId: string;
  targetUid?: string | null;
  employeeId?: string | null;
  businessId?: string;
  identityVersion?: number;
  identitySyncState?: IdentitySyncState;
  detectedDivergences: IdentityDivergence[];
  repairedFields: string[];
  revokedInvitationIds: string[];
  deactivatedTillIds: string[];
  claimsSynced: boolean;
}

function normalizeEmail(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function normalizeString(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function generateSecureInvitationToken(): string {
  return `tok_${crypto.randomBytes(24).toString("hex")}`;
}

function hashTokenForAudit(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function buildEmailHistory(existing: unknown, oldEmail: string, newEmail: string): string[] {
  const list = Array.isArray(existing)
    ? existing.map((e) => normalizeEmail(e)).filter(Boolean)
    : [];
  const next = [...list];
  if (oldEmail && !next.includes(oldEmail)) next.push(oldEmail);
  if (newEmail && !next.includes(newEmail)) next.push(newEmail);
  return next;
}

function extractErrorStatusCode(err: any): { statusCode: number; code: string; message: string } {
  const rawCode = String(err?.code || "").toLowerCase();
  const rawMsg = String(err?.message || "");
  if (
    rawCode === "resource-exhausted" ||
    rawCode === "8" ||
    /quota\s+limit\s+exceeded|resource_exhausted/i.test(rawMsg)
  ) {
    return {
      statusCode: 503,
      code: "FIRESTORE_QUOTA_EXCEEDED",
      message: "Le quota Firestore est momentanément atteint. Réessayez ultérieurement sans duplication."
    };
  }
  if (
    rawCode === "permission-denied" ||
    rawCode === "7" ||
    /permission_denied|missing or insufficient permissions/i.test(rawMsg)
  ) {
    return {
      statusCode: 503,
      code: "FIRESTORE_PERMISSION_DENIED",
      message: "Accès Firestore refusé lors de la synchronisation serveur. Opération interrompue (fail-closed)."
    };
  }
  return {
    statusCode: 500,
    code: "INTERNAL_SYNC_ERROR",
    message: rawMsg || "Erreur interne lors de la synchronisation d'identité."
  };
}

/**
 * Fail-closed Firestore single-field query helper.
 * NEVER silently swallows Firestore errors (unlike legacy catch -> []).
 */
async function queryDocsByFieldStrict(
  adminDb: any,
  collectionName: string,
  field: string,
  value: string
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  if (!value) return [];
  const col = adminDb.collection(collectionName);
  if (!col || typeof col.where !== "function") return [];
  const snap = await col.where(field, "==", value).get();
  if (!snap || snap.empty) return [];
  return snap.docs.map((d: any) => ({
    id: d.id,
    data: typeof d.data === "function" ? d.data() || {} : {}
  }));
}

function dedupeDocs(
  lists: Array<Array<{ id: string; data: Record<string, any> }>>
): Array<{ id: string; data: Record<string, any> }> {
  const map = new Map<string, { id: string; data: Record<string, any> }>();
  for (const list of lists) {
    for (const item of list) {
      if (item?.id && !map.has(item.id)) {
        map.set(item.id, item);
      }
    }
  }
  return Array.from(map.values());
}

function resolveDocBusinessId(data: Record<string, any> | null | undefined): string {
  if (!data || typeof data !== "object") return "";
  return normalizeString(data.business_id || data.businessId || data.tenant_id || data.tenantId);
}

function resolveDocBranchId(data: Record<string, any> | null | undefined): string {
  if (!data || typeof data !== "object") return "";
  return normalizeString(data.branchId || data.branch_id);
}

function resolveDocDepartmentId(data: Record<string, any> | null | undefined): string {
  if (!data || typeof data !== "object") return "";
  return normalizeString(data.departmentId || data.department_id);
}

function resolveIdentityVersion(...docs: Array<Record<string, any> | null | undefined>): number {
  let maxV = 0;
  for (const doc of docs) {
    if (!doc) continue;
    const v = Number(doc.identityVersion ?? doc.invitationVersion ?? 0);
    if (Number.isFinite(v) && v > maxV) {
      maxV = Math.floor(v);
    }
  }
  return maxV;
}

/**
 * Resolves authoritative actor role & businessId from Firestore (never trusting client claims alone).
 */
async function resolveAuthoritativeActor(
  adminDb: any,
  actor: IdentityLifecycleActor
): Promise<{
  uid: string;
  role: string;
  businessId: string;
  isSuperAdmin: boolean;
}> {
  const actorUserSnap = await adminDb.collection("users").doc(actor.uid).get();
  const actorUserData = actorUserSnap.exists ? actorUserSnap.data() || {} : {};
  const actorBiz =
    resolveDocBusinessId(actorUserData) || normalizeString(actor.businessId);

  let membershipRole = "";
  if (actorBiz) {
    const actorMemSnap = await adminDb
      .collection("memberships")
      .doc(`${actorBiz}_${actor.uid}`)
      .get();
    if (actorMemSnap.exists) {
      const mData = actorMemSnap.data() || {};
      if (normalizeString(mData.status).toUpperCase() === "ACTIVE" || !mData.status) {
        membershipRole = normalizeRole(mData.role) || "";
      }
    }
  }

  let isBusinessOwner = false;
  if (actorBiz) {
    const bizSnap = await adminDb.collection("businesses").doc(actorBiz).get();
    if (bizSnap.exists) {
      const bData = bizSnap.data() || {};
      const ownerIds = [bData.owner_id, bData.ownerId, bData.ownerUid, bData.owner_uid]
        .map((v) => normalizeString(v))
        .filter(Boolean);
      if (ownerIds.includes(actor.uid)) {
        isBusinessOwner = true;
      }
    }
  }

  const userRole = normalizeRole(actorUserData.role) || "";
  const tokenRole = normalizeRole(actor.role) || "";
  const isSuperAdmin =
    Boolean(actor.isSuperAdmin) ||
    userRole === "SUPER_ADMIN" ||
    tokenRole === "SUPER_ADMIN";

  const effectiveRole = isSuperAdmin
    ? "SUPER_ADMIN"
    : isBusinessOwner
      ? "OWNER"
      : membershipRole || userRole || tokenRole || "UNASSIGNED";

  return {
    uid: actor.uid,
    role: effectiveRole,
    businessId: actorBiz,
    isSuperAdmin
  };
}

/**
 * Resolves the single existing user/employee/membership/auth identity without creating duplicates.
 */
async function resolveTargetRecords(params: {
  adminDb: any;
  adminAuth: any;
  requestedUid?: string;
  requestedEmployeeId?: string;
  preferredBusinessId?: string;
}): Promise<{
  resolvedUid: string | null;
  resolvedEmployeeId: string | null;
  resolvedBusinessId: string;
  userDoc: Record<string, any> | null;
  employeeDoc: Record<string, any> | null;
  membershipDoc: Record<string, any> | null;
  authUser: any | null;
  authMissingError: boolean;
}> {
  const { adminDb, adminAuth } = params;
  let resolvedUid = normalizeString(params.requestedUid) || null;
  let resolvedEmployeeId = normalizeString(params.requestedEmployeeId) || null;
  let employeeDoc: Record<string, any> | null = null;
  let userDoc: Record<string, any> | null = null;

  if (resolvedEmployeeId) {
    const empSnap = await adminDb.collection("employees").doc(resolvedEmployeeId).get();
    if (empSnap.exists) {
      employeeDoc = { id: empSnap.id, ...(empSnap.data() || {}) };
      if (!resolvedUid) {
        resolvedUid =
          normalizeString(
            employeeDoc.firebase_uid || employeeDoc.uid || employeeDoc.userId
          ) || null;
      }
    }
  }

  if (resolvedUid) {
    const userSnap = await adminDb.collection("users").doc(resolvedUid).get();
    if (userSnap.exists) {
      userDoc = { id: userSnap.id, ...(userSnap.data() || {}) };
      if (!resolvedEmployeeId) {
        resolvedEmployeeId =
          normalizeString(userDoc.employee_id || userDoc.employeeId) || null;
      }
    }
  }

  if (resolvedEmployeeId && !employeeDoc) {
    const empSnap = await adminDb.collection("employees").doc(resolvedEmployeeId).get();
    if (empSnap.exists) {
      employeeDoc = { id: empSnap.id, ...(empSnap.data() || {}) };
    }
  }

  // Fallback employee lookup by firebase_uid / uid if still missing
  if (!employeeDoc && resolvedUid) {
    const byUid = dedupeDocs([
      await queryDocsByFieldStrict(adminDb, "employees", "firebase_uid", resolvedUid),
      await queryDocsByFieldStrict(adminDb, "employees", "uid", resolvedUid)
    ]);
    const preferredBiz = normalizeString(params.preferredBusinessId);
    const picked =
      (preferredBiz
        ? byUid.find((d) => resolveDocBusinessId(d.data) === preferredBiz)
        : null) || byUid[0];
    if (picked) {
      resolvedEmployeeId = picked.id;
      employeeDoc = { id: picked.id, ...picked.data };
    }
  }

  const resolvedBusinessId =
    resolveDocBusinessId(employeeDoc) ||
    resolveDocBusinessId(userDoc) ||
    normalizeString(params.preferredBusinessId);

  let membershipDoc: Record<string, any> | null = null;
  if (resolvedUid && resolvedBusinessId) {
    const memSnap = await adminDb
      .collection("memberships")
      .doc(`${resolvedBusinessId}_${resolvedUid}`)
      .get();
    if (memSnap.exists) {
      membershipDoc = { id: memSnap.id, ...(memSnap.data() || {}) };
    }
  }

  let authUser: any | null = null;
  let authMissingError = false;
  if (resolvedUid && adminAuth && typeof adminAuth.getUser === "function") {
    try {
      authUser = await adminAuth.getUser(resolvedUid);
    } catch (err: any) {
      if (err?.code === "auth/user-not-found") {
        authMissingError = true;
      } else {
        throw err;
      }
    }
  }

  return {
    resolvedUid,
    resolvedEmployeeId,
    resolvedBusinessId,
    userDoc,
    employeeDoc,
    membershipDoc,
    authUser,
    authMissingError
  };
}

/**
 * Fetches all active PENDING/SENT invitations belonging to a target user/employee/oldEmail in a tenant.
 * Strictly fail-closed on Firestore errors.
 */
async function findActiveTargetInvitationsStrict(params: {
  adminDb: any;
  businessId: string;
  employeeId?: string | null;
  targetUid?: string | null;
  oldEmail?: string;
}): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const { adminDb, businessId, employeeId, targetUid, oldEmail } = params;
  const queries: Array<Promise<Array<{ id: string; data: Record<string, any> }>>> = [];
  if (employeeId) {
    queries.push(queryDocsByFieldStrict(adminDb, "invitations", "employeeId", employeeId));
    queries.push(queryDocsByFieldStrict(adminDb, "invitations", "employee_id", employeeId));
  }
  if (targetUid) {
    queries.push(queryDocsByFieldStrict(adminDb, "invitations", "firebase_uid", targetUid));
  }
  if (oldEmail) {
    queries.push(queryDocsByFieldStrict(adminDb, "invitations", "normalizedEmail", oldEmail));
    queries.push(queryDocsByFieldStrict(adminDb, "invitations", "email", oldEmail));
  }

  const results = await Promise.all(queries);
  const all = dedupeDocs(results);
  return all.filter((inv) => {
    const status = normalizeString(inv.data.status).toUpperCase();
    if (!ACTIVE_INVITATION_STATUSES.has(status)) return false;
    const invBiz = resolveDocBusinessId(inv.data);
    return !invBiz || invBiz === businessId;
  });
}

/**
 * Finds cash_tills currently assigned to this employee or UID within the tenant.
 */
async function findAssignedTillsStrict(params: {
  adminDb: any;
  businessId: string;
  employeeId?: string | null;
  targetUid?: string | null;
}): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const { adminDb, businessId, employeeId, targetUid } = params;
  const candidateIds = new Set<string>(
    [employeeId, targetUid].filter((x): x is string => Boolean(x && x.trim()))
  );
  if (candidateIds.size === 0 || !businessId) return [];

  const tills = await queryDocsByFieldStrict(adminDb, "cash_tills", "business_id", businessId);
  return tills.filter((t) => {
    const assigned = normalizeString(t.data.assigned_teller_id || t.data.assignedTellerId);
    const status = normalizeString(t.data.status).toUpperCase();
    if (status === "ARCHIVED" || status === "DELETED") return false;
    return Boolean(assigned && candidateIds.has(assigned));
  });
}

/**
 * Checks email uniqueness across Auth, users, employees, and active invitations (fail-closed).
 */
async function assertEmailNotInUseStrict(params: {
  adminDb: any;
  adminAuth: any;
  newEmail: string;
  targetUid: string | null;
  employeeId: string | null;
  businessId: string;
}): Promise<{ conflict: boolean; reason?: string }> {
  const { adminDb, adminAuth, newEmail, targetUid, employeeId, businessId } = params;

  // 1. Firebase Auth collision check
  if (adminAuth && typeof adminAuth.getUserByEmail === "function") {
    try {
      const existingAuth = await adminAuth.getUserByEmail(newEmail);
      if (existingAuth && existingAuth.uid !== targetUid) {
        return {
          conflict: true,
          reason: "Cette adresse email est déjà associée à un autre compte Firebase Auth."
        };
      }
    } catch (err: any) {
      if (err?.code !== "auth/user-not-found") {
        throw err;
      }
    }
  }

  // 2. Firestore users collision check
  const matchingUsers = dedupeDocs([
    await queryDocsByFieldStrict(adminDb, "users", "normalizedEmail", newEmail),
    await queryDocsByFieldStrict(adminDb, "users", "email", newEmail)
  ]);
  for (const u of matchingUsers) {
    if (u.id !== targetUid) {
      return {
        conflict: true,
        reason: "Cette adresse email est déjà utilisée par un autre profil utilisateur."
      };
    }
  }

  // 3. Firestore employees collision check (within same tenant)
  const matchingEmps = dedupeDocs([
    await queryDocsByFieldStrict(adminDb, "employees", "normalizedEmail", newEmail),
    await queryDocsByFieldStrict(adminDb, "employees", "email", newEmail)
  ]);
  for (const emp of matchingEmps) {
    const empBiz = resolveDocBusinessId(emp.data);
    const empUid = normalizeString(emp.data.firebase_uid || emp.data.uid);
    const isSame =
      emp.id === employeeId || (targetUid !== null && empUid === targetUid);
    if (!isSame && (!empBiz || empBiz === businessId)) {
      return {
        conflict: true,
        reason: "Cette adresse email est déjà attribuée à un autre collaborateur de l'entreprise."
      };
    }
  }

  // 4. Active pending invitations collision check
  const matchingInvs = dedupeDocs([
    await queryDocsByFieldStrict(adminDb, "invitations", "normalizedEmail", newEmail),
    await queryDocsByFieldStrict(adminDb, "invitations", "email", newEmail)
  ]);
  for (const inv of matchingInvs) {
    const st = normalizeString(inv.data.status).toUpperCase();
    if (!ACTIVE_INVITATION_STATUSES.has(st)) continue;
    const invUid = normalizeString(inv.data.firebase_uid);
    const invEmpId = normalizeString(inv.data.employeeId || inv.data.employee_id);
    const isSame =
      (employeeId !== null && invEmpId === employeeId) ||
      (targetUid !== null && invUid === targetUid);
    if (!isSame) {
      return {
        conflict: true,
        reason: "Une invitation active existe déjà pour cette adresse email."
      };
    }
  }

  return { conflict: false };
}

async function writeLifecycleAuditLog(
  adminDb: any,
  entry: Record<string, any>
): Promise<void> {
  // Never persist raw tokens or secrets in any audit log
  const sanitized = { ...entry };
  delete sanitized.token;
  delete sanitized.secure_token;

  const logId = `idlog_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const payload = {
    id: logId,
    timestamp: new Date().toISOString(),
    ...sanitized
  };

  await Promise.allSettled([
    adminDb.collection("audit_logs").doc(logId).set(payload),
    adminDb.collection("forensic_logs").doc(logId).set({
      ...payload,
      entityType: "USER_IDENTITY",
      entityId: sanitized.targetUid || sanitized.employeeId || logId,
      details:
        typeof sanitized.details === "string"
          ? sanitized.details
          : JSON.stringify(sanitized.details || {})
    })
  ]);
}

async function dispatchInvitationEmailHonestly(params: {
  to: string;
  name: string;
  role: string;
  businessId: string;
  businessName: string;
  invitationId: string;
  identityVersion: number;
  skipEmailDelivery?: boolean;
  emailDispatcher?: (
    opts: InvitationEmailDispatchInput
  ) => Promise<InvitationEmailDispatchResult>;
}): Promise<InvitationEmailDispatchResult> {
  if (params.skipEmailDelivery) {
    return { status: "CREATED_IN_FIRESTORE" };
  }

  if (typeof params.emailDispatcher === "function") {
    try {
      return await params.emailDispatcher({
        to: params.to,
        name: params.name,
        role: params.role,
        businessId: params.businessId,
        businessName: params.businessName,
        invitationId: params.invitationId,
        identityVersion: params.identityVersion
      });
    } catch (err: any) {
      return {
        status: "FAILED",
        error: err?.message || "Échec de l'envoi de l'email d'invitation."
      };
    }
  }

  // Never send real external emails during automated tests or when no real email provider is configured
  const hasRealProvider = Boolean(
    process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY
  );
  if (process.env.NODE_ENV === "test" || process.env.VITEST || !hasRealProvider) {
    return { status: "CREATED_IN_FIRESTORE" };
  }

  try {
    const res = await EmailNotificationService.sendEmail({
      to: params.to,
      subject: `Invitation FINOPS ERP — ${params.businessName}`,
      title: `Votre invitation ${params.businessName} (${params.role})`,
      message: `Bonjour ${params.name},\n\nVotre invitation pour rejoindre ${params.businessName} avec le rôle ${params.role} (version ${params.identityVersion}) est prête. Connectez-vous à FINOPS ERP avec votre adresse ${params.to} pour l'accepter.`,
      notificationType: "INVITATION",
      severity: "INFO",
      businessId: params.businessId
    });
    if (!res.success) {
      return {
        status: "FAILED",
        provider: res.provider,
        error: res.error || "Échec de livraison email."
      };
    }
    return {
      status: res.provider === "SIMULATED" ? "CREATED_IN_FIRESTORE" : "SENT",
      provider: res.provider,
      messageId: res.messageId
    };
  } catch (err: any) {
    return {
      status: "FAILED",
      error: err?.message || "Erreur réseau lors de la livraison email."
    };
  }
}

export class IdentityLifecycleAdminService {
  /**
   * Centralized, versioned, idempotent server orchestration for modifying a user's
   * email, role, operational_profile, branchId, and/or departmentId.
   *
   * Enforces:
   * - Single UID identity (never duplicates Auth accounts)
   * - Authoritative membership SSOT -> synced to users + employees + Custom Claims
   * - Operational profile strict cleanup & till assignment deactivation when leaving TELLER roles
   * - Versioned invitation replacement (Scenario A) vs no duplicate invite (Scenario B)
   * - Explicit sync state machine (PENDING | SYNCING | SYNCED | FAILED | REQUIRES_RECONCILIATION)
   * - Complete forensic audit log without plaintext tokens
   */
  static async changeUserIdentityAndRole(
    input: ChangeUserIdentityAndRoleInput
  ): Promise<ChangeUserIdentityAndRoleResult> {
    const { adminDb, adminAuth, actor } = input;
    const operationId =
      normalizeString(input.operationId) ||
      `op_id_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const nowIso = new Date().toISOString();

    if (!actor?.uid) {
      return {
        success: false,
        statusCode: 401,
        error: "UNAUTHENTICATED",
        message: "Authentification requise.",
        operationId
      };
    }

    // 1. Validate email format early if provided
    const hasEmailInput = input.newEmail !== undefined && input.newEmail !== null && String(input.newEmail).trim() !== "";
    const normalizedNewEmail = hasEmailInput ? normalizeEmail(input.newEmail) : "";
    if (hasEmailInput && !EMAIL_REGEX.test(normalizedNewEmail)) {
      return {
        success: false,
        statusCode: 400,
        error: "INVALID_EMAIL_FORMAT",
        message: "Le format de la nouvelle adresse email est invalide.",
        operationId
      };
    }

    if (!normalizeString(input.targetUid) && !normalizeString(input.employeeId)) {
      return {
        success: false,
        statusCode: 400,
        error: "MISSING_TARGET_USER",
        message: "Un identifiant targetUid ou employeeId est requis.",
        operationId
      };
    }

    // 2. Resolve authoritative actor from Firestore (fail-closed)
    let authActor: { uid: string; role: string; businessId: string; isSuperAdmin: boolean };
    try {
      authActor = await resolveAuthoritativeActor(adminDb, actor);
    } catch (err: any) {
      const mapped = extractErrorStatusCode(err);
      return {
        success: false,
        statusCode: mapped.statusCode,
        error: mapped.code,
        message: mapped.message,
        operationId,
        requiresRetry: true
      };
    }

    // Early actor role check
    const baseActorCheck = canActorManageTargetIdentity({
      actorRole: authActor.role,
      actorIsSuperAdmin: authActor.isSuperAdmin,
      targetCurrentRole: "EMPLOYEE",
      isEmailChange: hasEmailInput && input.newRole === undefined
    });
    if (!baseActorCheck.allowed) {
      return {
        success: false,
        statusCode: baseActorCheck.statusCode || 403,
        error: baseActorCheck.code || "FORBIDDEN_IDENTITY_CHANGE_ROLE",
        message: baseActorCheck.message || "Action non autorisée.",
        operationId
      };
    }

    // 3. Resolve single target identity (fail-closed)
    let target: Awaited<ReturnType<typeof resolveTargetRecords>>;
    try {
      target = await resolveTargetRecords({
        adminDb,
        adminAuth,
        requestedUid: input.targetUid,
        requestedEmployeeId: input.employeeId,
        preferredBusinessId: input.businessId || authActor.businessId
      });
    } catch (err: any) {
      const mapped = extractErrorStatusCode(err);
      return {
        success: false,
        statusCode: mapped.statusCode,
        error: mapped.code,
        message: mapped.message,
        operationId,
        requiresRetry: true
      };
    }

    if (!target.userDoc && !target.employeeDoc && !target.membershipDoc && !target.authUser) {
      return {
        success: false,
        statusCode: 404,
        error: "TARGET_USER_NOT_FOUND",
        message: "Utilisateur ou collaborateur cible introuvable.",
        operationId
      };
    }

    const resolvedBusinessId = target.resolvedBusinessId;
    if (!resolvedBusinessId) {
      return {
        success: false,
        statusCode: 400,
        error: "MISSING_TENANT_CONTEXT",
        message: "Impossible de déterminer le tenant (business_id) de cet utilisateur.",
        operationId
      };
    }

    // 4. Strict Tenant Isolation Check
    if (!authActor.isSuperAdmin && authActor.businessId !== resolvedBusinessId) {
      return {
        success: false,
        statusCode: 403,
        error: "FORBIDDEN_CROSS_TENANT_ACCESS",
        message: "Accès refusé : cet utilisateur appartient à une autre entreprise.",
        operationId
      };
    }

    // 5. Determine current authoritative state
    const currentEmail =
      normalizeEmail(target.authUser?.email) ||
      normalizeEmail(target.membershipDoc?.normalizedEmail || target.membershipDoc?.email) ||
      normalizeEmail(target.userDoc?.normalizedEmail || target.userDoc?.email) ||
      normalizeEmail(target.employeeDoc?.normalizedEmail || target.employeeDoc?.email);

    const currentRole =
      normalizeRole(target.membershipDoc?.role) ||
      normalizeRole(target.employeeDoc?.role) ||
      normalizeRole(target.userDoc?.role) ||
      "EMPLOYEE";

    const currentProfileInfo = extractRawOperationalProfileFromRecord(
      target.membershipDoc || target.employeeDoc || target.userDoc
    );
    const currentOperationalProfile = currentProfileInfo.hasValue
      ? String(currentProfileInfo.rawValue).trim().toLowerCase()
      : null;

    const currentBranchId =
      resolveDocBranchId(target.membershipDoc) ||
      resolveDocBranchId(target.employeeDoc) ||
      resolveDocBranchId(target.userDoc) ||
      null;

    const currentDepartmentId =
      resolveDocDepartmentId(target.membershipDoc) ||
      resolveDocDepartmentId(target.employeeDoc) ||
      resolveDocDepartmentId(target.userDoc) ||
      null;

    const effectiveEmail = hasEmailInput ? normalizedNewEmail : currentEmail;
    const emailChanged = Boolean(hasEmailInput && normalizedNewEmail !== currentEmail);

    const hasRoleInput = input.newRole !== undefined && input.newRole !== null && String(input.newRole).trim() !== "";
    const effectiveRole = hasRoleInput ? normalizeRole(input.newRole) || "" : currentRole;
    const roleChanged = Boolean(hasRoleInput && effectiveRole !== currentRole);

    // 6. RBAC Hierarchy & Anti-Escalation Check
    const rbacCheck = canActorManageTargetIdentity({
      actorRole: authActor.role,
      actorIsSuperAdmin: authActor.isSuperAdmin,
      targetCurrentRole: currentRole,
      targetNewRole: hasRoleInput ? input.newRole : undefined,
      isEmailChange: emailChanged && !roleChanged
    });
    if (!rbacCheck.allowed) {
      return {
        success: false,
        statusCode: rbacCheck.statusCode || 403,
        error: rbacCheck.code || "FORBIDDEN_TARGET_PRIVILEGE",
        message: rbacCheck.message || "Privilèges insuffisants pour cette modification.",
        operationId
      };
    }

    // 7. Strict Operational Profile Validation & Resolution
    const hasExplicitProfile =
      Boolean(input.hasOperationalProfileInput) ||
      input.newOperationalProfile !== undefined;

    const profileResolution = resolveTargetOperationalProfile({
      targetRole: effectiveRole,
      hasExplicitProfileInput: hasExplicitProfile,
      explicitRawProfile: input.newOperationalProfile,
      existingRecord: target.membershipDoc || target.employeeDoc || target.userDoc,
      roleChanged,
      allowLegacyBarberAlias: false
    });

    if (!profileResolution.valid) {
      return {
        success: false,
        statusCode: 400,
        error: profileResolution.code || "INVALID_OPERATIONAL_PROFILE",
        message:
          profileResolution.reason ||
          "Combinaison rôle / profil opérationnel invalide.",
        operationId
      };
    }

    const effectiveOperationalProfile = profileResolution.normalizedProfile;
    const profileChanged =
      (effectiveOperationalProfile || null) !== (currentOperationalProfile || null);

    const effectiveBranchId =
      input.newBranchId !== undefined
        ? normalizeString(input.newBranchId) || null
        : currentBranchId;
    const branchChanged =
      input.newBranchId !== undefined && effectiveBranchId !== currentBranchId;

    const effectiveDepartmentId =
      input.newDepartmentId !== undefined
        ? normalizeString(input.newDepartmentId) || null
        : currentDepartmentId;
    const departmentChanged =
      input.newDepartmentId !== undefined && effectiveDepartmentId !== currentDepartmentId;

    // 8. Protect against missing Firebase Auth record when UID is bound and email is changing (NEVER createUser!)
    if (emailChanged && target.resolvedUid && target.authMissingError) {
      return {
        success: false,
        statusCode: 404,
        error: "AUTH_USER_NOT_FOUND",
        message: `Compte Firebase Auth introuvable pour l'UID ${target.resolvedUid}. Aucun compte dupliqué n'a été créé.`,
        operationId
      };
    }

    // 9. Fail-closed Email Collision Check
    if (emailChanged) {
      try {
        const collision = await assertEmailNotInUseStrict({
          adminDb,
          adminAuth,
          newEmail: effectiveEmail,
          targetUid: target.resolvedUid,
          employeeId: target.resolvedEmployeeId,
          businessId: resolvedBusinessId
        });
        if (collision.conflict) {
          return {
            success: false,
            statusCode: 409,
            error: "EMAIL_ALREADY_IN_USE",
            message: collision.reason || "Cette adresse email est déjà utilisée.",
            operationId
          };
        }
      } catch (err: any) {
        const mapped = extractErrorStatusCode(err);
        return {
          success: false,
          statusCode: mapped.statusCode,
          error: mapped.code,
          message: mapped.message,
          operationId,
          requiresRetry: true
        };
      }
    }

    // 10. Fetch active invitations & assigned tills (fail-closed)
    let activeInvitations: Array<{ id: string; data: Record<string, any> }> = [];
    let assignedTills: Array<{ id: string; data: Record<string, any> }> = [];
    let businessName = resolvedBusinessId;
    try {
      const [invList, tillList, bizSnap] = await Promise.all([
        findActiveTargetInvitationsStrict({
          adminDb,
          businessId: resolvedBusinessId,
          employeeId: target.resolvedEmployeeId,
          targetUid: target.resolvedUid,
          oldEmail: currentEmail
        }),
        findAssignedTillsStrict({
          adminDb,
          businessId: resolvedBusinessId,
          employeeId: target.resolvedEmployeeId,
          targetUid: target.resolvedUid
        }),
        adminDb.collection("businesses").doc(resolvedBusinessId).get()
      ]);
      activeInvitations = invList;
      assignedTills = tillList;
      if (bizSnap.exists) {
        businessName = normalizeString(bizSnap.data()?.name) || resolvedBusinessId;
      }
    } catch (err: any) {
      const mapped = extractErrorStatusCode(err);
      return {
        success: false,
        statusCode: mapped.statusCode,
        error: mapped.code,
        message: mapped.message,
        operationId,
        requiresRetry: true
      };
    }

    // 11. Detect no-op vs recovery of prior incomplete sync
    const existingDivergences = detectIdentityDivergences({
      authEmail: target.authUser?.email || null,
      authClaims: target.authUser?.customClaims || null,
      userDoc: target.userDoc,
      employeeDoc: target.employeeDoc,
      membershipDoc: target.membershipDoc,
      pendingInvitations: activeInvitations.map((i) => ({ id: i.id, ...i.data })),
      assignedTills: assignedTills.map((t) => ({ id: t.id, ...t.data }))
    });

    const hasProfileMetaInput =
      (input.displayName !== undefined &&
        normalizeString(input.displayName) !== normalizeString(target.employeeDoc?.name)) ||
      (input.position !== undefined &&
        normalizeString(input.position) !== normalizeString(target.employeeDoc?.position));

    const hasAnyRequestedMutation =
      emailChanged ||
      roleChanged ||
      profileChanged ||
      branchChanged ||
      departmentChanged ||
      hasProfileMetaInput;

    const currentMaxVersion = resolveIdentityVersion(
      target.membershipDoc,
      target.userDoc,
      target.employeeDoc,
      ...activeInvitations.map((i) => i.data)
    );

    if (!hasAnyRequestedMutation && existingDivergences.length === 0) {
      return {
        success: true,
        statusCode: 200,
        unchanged: true,
        message: "Aucune modification d'identité ou de rôle requise (déjà synchronisé).",
        operationId,
        identityVersion: currentMaxVersion || 1,
        identitySyncState: "SYNCED",
        targetUid: target.resolvedUid,
        employeeId: target.resolvedEmployeeId,
        businessId: resolvedBusinessId,
        oldEmail: currentEmail,
        newEmail: effectiveEmail,
        oldRole: currentRole,
        newRole: effectiveRole,
        oldOperationalProfile: currentOperationalProfile,
        newOperationalProfile: effectiveOperationalProfile,
        permissions: getCanonicalRolePermissions(effectiveRole),
        branchId: effectiveBranchId,
        departmentId: effectiveDepartmentId,
        authSyncStatus: "UNCHANGED",
        firestoreSyncStatus: "UNCHANGED",
        claimsSyncStatus: "SKIPPED",
        invitationSyncStatus: "NONE",
        emailDeliveryStatus: "NOT_REQUIRED",
        revokedInvitationIds: [],
        newInvitationId: null,
        deactivatedTillIds: [],
        openSessionWarnings: []
      };
    }

    const nextIdentityVersion = hasAnyRequestedMutation
      ? currentMaxVersion + 1
      : Math.max(currentMaxVersion, 1);

    const canonicalPermissions = getCanonicalRolePermissions(effectiveRole);

    // Determine Scenario A (Pending Invitation) vs Scenario B (Active User)
    const isActiveUser =
      normalizeString(target.membershipDoc?.status).toUpperCase() === "ACTIVE" ||
      (normalizeString(target.userDoc?.account_status || target.userDoc?.accountStatus).toUpperCase() === "ACTIVE" &&
        activeInvitations.length === 0);

    const shouldCreateReplacementInvitation =
      activeInvitations.length > 0 ||
      (!isActiveUser &&
        ["INVITED", "DRAFT", "PENDING_ACCEPTANCE", "PENDING"].includes(
          normalizeString(target.employeeDoc?.status).toUpperCase()
        ) &&
        Boolean(effectiveEmail));

    // 12. Phase 1 — Firebase Auth Email Update (strictly BEFORE Firestore when email changes; never createUser!)
    let authSyncStatus: "UPDATED" | "UNCHANGED" | "NOT_APPLICABLE" | "FAILED" =
      target.resolvedUid ? "UNCHANGED" : "NOT_APPLICABLE";

    const authEmailAlreadyMatches =
      normalizeEmail(target.authUser?.email) === effectiveEmail;

    if (target.resolvedUid && emailChanged && !authEmailAlreadyMatches) {
      try {
        await adminAuth.updateUser(target.resolvedUid, {
          email: effectiveEmail,
          emailVerified: false
        });
        if (typeof adminAuth.revokeRefreshTokens === "function") {
          await adminAuth.revokeRefreshTokens(target.resolvedUid);
        }
        authSyncStatus = "UPDATED";
      } catch (err: any) {
        const errMsg = err?.message || "Erreur Firebase Auth lors de la mise à jour de l'email.";
        await writeLifecycleAuditLog(adminDb, {
          business_id: resolvedBusinessId,
          action: "USER_IDENTITY_SYNC_FAILED",
          operationId,
          actorUid: authActor.uid,
          actorRole: authActor.role,
          targetUid: target.resolvedUid,
          employeeId: target.resolvedEmployeeId,
          severity: "error",
          details: {
            phase: "FIREBASE_AUTH_UPDATE",
            oldEmail: currentEmail,
            newEmail: effectiveEmail,
            error: errMsg
          }
        });
        return {
          success: false,
          statusCode: 502,
          error: "FIREBASE_AUTH_SYNC_FAILED",
          message: `Échec de mise à jour Firebase Auth (${errMsg}). Aucune modification Firestore appliquée — réessayez.`,
          operationId,
          requiresRetry: true,
          identitySyncState: "FAILED",
          targetUid: target.resolvedUid,
          employeeId: target.resolvedEmployeeId,
          businessId: resolvedBusinessId,
          oldEmail: currentEmail,
          newEmail: effectiveEmail,
          oldRole: currentRole,
          newRole: effectiveRole,
          authSyncStatus: "FAILED",
          firestoreSyncStatus: "UNCHANGED"
        };
      }
    }

    // 13. Determine tills to deactivate if target role is NOT a TELLER role
    const shouldDeactivateTills = !isTellerRole(effectiveRole) && assignedTills.length > 0;
    const deactivatedTillIds: string[] = [];
    const openSessionWarnings: string[] = [];

    // 14. Phase 2 — Atomic Firestore Transaction (Membership SSOT + Users + Employees + Versioned Invitations + Till Cleanup)
    const revokedInvitationIds: string[] = [];
    let newInvitationId: string | null = null;
    let newInvitationTokenHash: string | null = null;

    const emailHistory = buildEmailHistory(
      target.membershipDoc?.email_history ||
        target.userDoc?.email_history ||
        target.employeeDoc?.email_history,
      currentEmail,
      effectiveEmail
    );

    const targetDisplayName =
      normalizeString(input.displayName) ||
      normalizeString(target.employeeDoc?.name) ||
      normalizeString(target.userDoc?.name || target.userDoc?.displayName) ||
      effectiveEmail;

    const targetPosition =
      input.position !== undefined
        ? normalizeString(input.position)
        : normalizeString(target.employeeDoc?.position);

    // Check if an identical versioned replacement invitation already exists (idempotent retry protection)
    const existingMatchingPendingInvite = activeInvitations.find((inv) => {
      const invEmail = normalizeEmail(inv.data.normalizedEmail || inv.data.email);
      const invRole = normalizeRole(inv.data.role);
      const invProf = extractRawOperationalProfileFromRecord(inv.data).rawValue ?? null;
      const invBranch = resolveDocBranchId(inv.data) || null;
      const invDept = resolveDocDepartmentId(inv.data) || null;
      const invOpId = normalizeString(inv.data.operationId);
      return (
        invEmail === effectiveEmail &&
        invRole === effectiveRole &&
        String(invProf || "").toLowerCase() === String(effectiveOperationalProfile || "").toLowerCase() &&
        invBranch === effectiveBranchId &&
        invDept === effectiveDepartmentId &&
        (invOpId === operationId || !hasAnyRequestedMutation)
      );
    });

    try {
      await adminDb.runTransaction(async (tx: any) => {
        const memRef =
          target.resolvedUid
            ? adminDb.collection("memberships").doc(`${resolvedBusinessId}_${target.resolvedUid}`)
            : null;
        const userRef =
          target.resolvedUid ? adminDb.collection("users").doc(target.resolvedUid) : null;
        const empRef =
          target.resolvedEmployeeId
            ? adminDb.collection("employees").doc(target.resolvedEmployeeId)
            : null;

        // Read all docs BEFORE writes (Firestore transaction requirement)
        const [memSnap, userSnap, empSnap] = await Promise.all([
          memRef ? tx.get(memRef) : Promise.resolve(null),
          userRef ? tx.get(userRef) : Promise.resolve(null),
          empRef ? tx.get(empRef) : Promise.resolve(null)
        ]);

        const invRefsAndSnaps: Array<{ id: string; ref: any; snap: any }> = [];
        for (const inv of activeInvitations) {
          const ref = adminDb.collection("invitations").doc(inv.id);
          const snap = await tx.get(ref);
          invRefsAndSnaps.push({ id: inv.id, ref, snap });
        }

        const tillRefsAndSnaps: Array<{ id: string; ref: any; snap: any }> = [];
        if (shouldDeactivateTills) {
          for (const till of assignedTills) {
            const ref = adminDb.collection("cash_tills").doc(till.id);
            const snap = await tx.get(ref);
            tillRefsAndSnaps.push({ id: till.id, ref, snap });
          }
        }

        // Common authoritative identity payload (strictly clearing operational_profile to null when role has none)
        const sharedIdentityFields: Record<string, any> = {
          email: effectiveEmail,
          normalizedEmail: effectiveEmail,
          email_history: emailHistory,
          emailHistory,
          role: effectiveRole,
          permissions: canonicalPermissions,
          operational_profile: effectiveOperationalProfile,
          operationalProfile: effectiveOperationalProfile,
          branchId: effectiveBranchId,
          branch_id: effectiveBranchId,
          departmentId: effectiveDepartmentId,
          department_id: effectiveDepartmentId,
          identityVersion: nextIdentityVersion,
          identitySyncState: target.resolvedUid ? "SYNCING" : "SYNCED",
          identitySyncError: null,
          lastIdentitySyncAt: nowIso,
          lastOperationId: operationId,
          updatedAt: nowIso,
          updated_at: nowIso
        };

        // 1. Update Membership (Authoritative SSOT for active tenant members)
        if (memRef && memSnap?.exists) {
          tx.set(memRef, sharedIdentityFields, { merge: true });
        }

        // 2. Sync users/{uid}
        if (userRef && userSnap?.exists) {
          tx.set(
            userRef,
            {
              ...sharedIdentityFields,
              ...(input.displayName !== undefined
                ? { name: targetDisplayName, displayName: targetDisplayName }
                : {})
            },
            { merge: true }
          );
        }

        // 3. Sync employees/{employeeId}
        if (empRef && empSnap?.exists) {
          tx.set(
            empRef,
            {
              ...sharedIdentityFields,
              ...(input.displayName !== undefined ? { name: targetDisplayName } : {}),
              ...(input.position !== undefined ? { position: targetPosition } : {})
            },
            { merge: true }
          );
        }

        // 4. Revoke stale pending invitations & create versioned replacement if Scenario A
        const revokedReason =
          emailChanged && roleChanged
            ? "EMAIL_AND_ROLE_CHANGED"
            : emailChanged
              ? "EMAIL_CHANGED"
              : roleChanged
                ? "ROLE_CHANGED"
                : "IDENTITY_UPDATED";

        const plannedReplacementId =
          shouldCreateReplacementInvitation && !existingMatchingPendingInvite
            ? `inv_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`
            : null;

        let templateInviteData: Record<string, any> | null = null;
        for (const item of invRefsAndSnaps) {
          if (!item.snap?.exists) continue;
          const data = item.snap.data() || {};
          if (!templateInviteData) templateInviteData = data;

          // If idempotent retry and this invite already matches exact target version/config, keep it
          if (existingMatchingPendingInvite && item.id === existingMatchingPendingInvite.id) {
            newInvitationId = item.id;
            continue;
          }

          const st = normalizeString(data.status).toUpperCase();
          if (ACTIVE_INVITATION_STATUSES.has(st)) {
            tx.set(
              item.ref,
              {
                status: "REVOKED",
                revokedReason,
                revokedAt: nowIso,
                revokedBy: authActor.uid,
                supersededByVersion: nextIdentityVersion,
                ...(plannedReplacementId ? { replacedByInvitationId: plannedReplacementId } : {}),
                token: null,
                secure_token: null,
                tokenInvalidatedAt: nowIso,
                updatedAt: nowIso
              },
              { merge: true }
            );
            revokedInvitationIds.push(item.id);
          }
        }

        if (plannedReplacementId) {
          const generatedId = plannedReplacementId;
          const secureToken = generateSecureInvitationToken();
          newInvitationTokenHash = hashTokenForAudit(secureToken);
          const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

          const invDocRef = adminDb.collection("invitations").doc(generatedId);
          tx.set(invDocRef, {
            id: generatedId,
            business_id: resolvedBusinessId,
            businessId: resolvedBusinessId,
            business_name: businessName,
            businessName,
            employeeId: target.resolvedEmployeeId || null,
            employee_id: target.resolvedEmployeeId || null,
            firebase_uid: target.resolvedUid || null,
            email: effectiveEmail,
            normalizedEmail: effectiveEmail,
            email_history: emailHistory,
            name: targetDisplayName,
            position: targetPosition || templateInviteData?.position || "",
            role: effectiveRole,
            permissions: canonicalPermissions,
            operational_profile: effectiveOperationalProfile,
            operationalProfile: effectiveOperationalProfile,
            branchId: effectiveBranchId || "",
            branch_id: effectiveBranchId || "",
            departmentId: effectiveDepartmentId || "",
            department_id: effectiveDepartmentId || "",
            status: "PENDING",
            identityVersion: nextIdentityVersion,
            invitationVersion: nextIdentityVersion,
            token: secureToken,
            tokenHash: newInvitationTokenHash,
            replacesInvitationId: revokedInvitationIds[0] || null,
            operationId,
            deliveryStatus: "CREATED_IN_FIRESTORE",
            deliveryError: null,
            senderId: authActor.uid,
            senderName: actor.email || authActor.uid,
            senderRole: authActor.role,
            invitedBy: authActor.uid,
            invitedAt: nowIso,
            expiresAt,
            createdAt: nowIso,
            updatedAt: nowIso
          });
          newInvitationId = generatedId;
        }

        // 5. Deactivate incompatible till assignments & locks when moving away from TELLER roles
        if (shouldDeactivateTills) {
          for (const item of tillRefsAndSnaps) {
            if (!item.snap?.exists) continue;
            const tillData = item.snap.data() || {};
            const tillStatus = normalizeString(tillData.status).toUpperCase();
            if (tillStatus === "OPEN") {
              openSessionWarnings.push(
                `La caisse "${tillData.name || item.id}" était OPEN lors du changement de rôle ; affectation retirée et clôture superviseur requise.`
              );
            }
            tx.set(
              item.ref,
              {
                previous_teller_id: tillData.assigned_teller_id || null,
                previous_teller_name: tillData.assigned_teller_name || null,
                assigned_teller_id: null,
                assigned_teller_name: null,
                deactivatedAssignmentAt: nowIso,
                deactivatedAssignmentReason: "ROLE_CHANGED",
                deactivatedBy: authActor.uid,
                updated_at: nowIso
              },
              { merge: true }
            );
            deactivatedTillIds.push(item.id);
          }
        }
      });
    } catch (err: any) {
      const mapped = extractErrorStatusCode(err);
      const isPartialAfterAuth = authSyncStatus === "UPDATED";
      await writeLifecycleAuditLog(adminDb, {
        business_id: resolvedBusinessId,
        action: isPartialAfterAuth
          ? "USER_IDENTITY_PARTIAL_SYNC_FAILURE"
          : "USER_IDENTITY_SYNC_FAILED",
        operationId,
        actorUid: authActor.uid,
        actorRole: authActor.role,
        targetUid: target.resolvedUid,
        employeeId: target.resolvedEmployeeId,
        severity: "error",
        details: {
          phase: "FIRESTORE_TRANSACTION",
          authSyncStatus,
          oldEmail: currentEmail,
          newEmail: effectiveEmail,
          oldRole: currentRole,
          newRole: effectiveRole,
          error: mapped.message
        }
      });
      return {
        success: false,
        statusCode: isPartialAfterAuth ? 502 : mapped.statusCode,
        error: isPartialAfterAuth ? "PARTIAL_SYNC_FAILURE" : mapped.code,
        message: isPartialAfterAuth
          ? `Firebase Auth a été mis à jour mais Firestore a échoué (${mapped.message}). Réconciliation ou nouvelle tentative requise.`
          : mapped.message,
        operationId,
        requiresRetry: true,
        identitySyncState: isPartialAfterAuth ? "REQUIRES_RECONCILIATION" : "FAILED",
        targetUid: target.resolvedUid,
        employeeId: target.resolvedEmployeeId,
        businessId: resolvedBusinessId,
        oldEmail: currentEmail,
        newEmail: effectiveEmail,
        oldRole: currentRole,
        newRole: effectiveRole,
        authSyncStatus,
        firestoreSyncStatus: "FAILED"
      };
    }

    // Release till_assignment_locks outside transaction (best-effort cleanup for non-teller transition)
    if (shouldDeactivateTills && deactivatedTillIds.length > 0) {
      try {
        const locks = await queryDocsByFieldStrict(
          adminDb,
          "till_assignment_locks",
          "business_id",
          resolvedBusinessId
        );
        for (const lock of locks) {
          const lockTillId = normalizeString(lock.data.till_id);
          if (deactivatedTillIds.includes(lockTillId)) {
            await adminDb
              .collection("till_assignment_locks")
              .doc(lock.id)
              .set(
                {
                  till_id: null,
                  active: false,
                  releasedAt: nowIso,
                  releasedReason: "ROLE_CHANGED"
                },
                { merge: true }
              );
          }
        }
      } catch (lockErr) {
        console.warn("[IdentityLifecycleAdminService] Non-blocking till lock release warning:", lockErr);
      }
    }

    // 15. Phase 3 — Refresh Firebase Custom Claims & Revoke Stale Refresh Tokens
    let claimsSyncStatus: "SYNCED" | "SKIPPED" | "FAILED" = "SKIPPED";
    let finalSyncState: IdentitySyncState = "SYNCED";
    let claimsErrorMsg: string | null = null;

    if (target.resolvedUid && adminAuth && typeof adminAuth.setCustomUserClaims === "function") {
      try {
        const existingClaims = target.authUser?.customClaims || {};
        const nextClaims: Record<string, any> = {
          ...existingClaims,
          role: effectiveRole,
          business_id: resolvedBusinessId,
          businessId: resolvedBusinessId,
          branch_id: effectiveBranchId,
          branchId: effectiveBranchId,
          operational_profile: effectiveOperationalProfile,
          identityVersion: nextIdentityVersion
        };
        await adminAuth.setCustomUserClaims(target.resolvedUid, nextClaims);

        // Revoke refresh tokens on role/profile/email changes so active sessions pick up new permissions immediately
        if (
          (emailChanged || roleChanged || profileChanged) &&
          authSyncStatus !== "UPDATED" &&
          typeof adminAuth.revokeRefreshTokens === "function"
        ) {
          await adminAuth.revokeRefreshTokens(target.resolvedUid);
        }
        claimsSyncStatus = "SYNCED";
      } catch (err: any) {
        claimsSyncStatus = "FAILED";
        finalSyncState = "REQUIRES_RECONCILIATION";
        claimsErrorMsg = err?.message || "Échec de synchronisation des Custom Claims Firebase.";
      }
    }

    // Persist terminal sync state (SYNCED vs REQUIRES_RECONCILIATION) on Firestore records
    const syncStatePatch = {
      identitySyncState: finalSyncState,
      identitySyncError: claimsErrorMsg,
      lastIdentitySyncAt: nowIso
    };
    const stateUpdates: Promise<any>[] = [];
    if (target.resolvedUid && target.membershipDoc) {
      stateUpdates.push(
        adminDb
          .collection("memberships")
          .doc(`${resolvedBusinessId}_${target.resolvedUid}`)
          .set(syncStatePatch, { merge: true })
          .catch(() => {})
      );
    }
    if (target.resolvedUid && target.userDoc) {
      stateUpdates.push(
        adminDb
          .collection("users")
          .doc(target.resolvedUid)
          .set(syncStatePatch, { merge: true })
          .catch(() => {})
      );
    }
    if (target.resolvedEmployeeId && target.employeeDoc) {
      stateUpdates.push(
        adminDb
          .collection("employees")
          .doc(target.resolvedEmployeeId)
          .set(syncStatePatch, { merge: true })
          .catch(() => {})
      );
    }
    await Promise.all(stateUpdates);

    // 16. Phase 4 — Honest Invitation Email Delivery Status (never lies about email sending)
    let emailDeliveryStatus: InvitationDeliveryStatus = "NOT_REQUIRED";
    let emailDeliveryError: string | null = null;
    if (newInvitationId && !existingMatchingPendingInvite) {
      const dispatchResult = await dispatchInvitationEmailHonestly({
        to: effectiveEmail,
        name: targetDisplayName,
        role: effectiveRole,
        businessId: resolvedBusinessId,
        businessName,
        invitationId: newInvitationId,
        identityVersion: nextIdentityVersion,
        skipEmailDelivery: input.skipEmailDelivery,
        emailDispatcher: input.emailDispatcher
      });
      emailDeliveryStatus = dispatchResult.status;
      emailDeliveryError = dispatchResult.error || null;

      await adminDb
        .collection("invitations")
        .doc(newInvitationId)
        .set(
          {
            deliveryStatus: emailDeliveryStatus,
            deliveryError: emailDeliveryError,
            deliveryProvider: dispatchResult.provider || null,
            deliveryUpdatedAt: nowIso
          },
          { merge: true }
        )
        .catch(() => {});
    }

    const invitationSyncStatus: "REPLACED" | "REVOKED_ONLY" | "NONE" = newInvitationId
      ? "REPLACED"
      : revokedInvitationIds.length > 0
        ? "REVOKED_ONLY"
        : "NONE";

    // 17. Phase 5 — Immutable Forensic Audit Log (zero plaintext tokens!)
    const auditAction =
      emailChanged && roleChanged
        ? "USER_EMAIL_AND_ROLE_CHANGED"
        : emailChanged
          ? "USER_EMAIL_CHANGED"
          : roleChanged
            ? "USER_ROLE_CHANGED"
            : "USER_IDENTITY_UPDATED";

    await writeLifecycleAuditLog(adminDb, {
      business_id: resolvedBusinessId,
      action: claimsSyncStatus === "FAILED" ? "USER_IDENTITY_PARTIAL_SYNC_FAILURE" : auditAction,
      operationId,
      actorUid: authActor.uid,
      actorRole: authActor.role,
      targetUid: target.resolvedUid,
      employeeId: target.resolvedEmployeeId,
      identityVersion: nextIdentityVersion,
      severity: claimsSyncStatus === "FAILED" || emailDeliveryStatus === "FAILED" ? "warning" : "info",
      beforeState: {
        email: currentEmail,
        role: currentRole,
        operational_profile: currentOperationalProfile,
        branchId: currentBranchId,
        departmentId: currentDepartmentId
      },
      afterState: {
        email: effectiveEmail,
        role: effectiveRole,
        operational_profile: effectiveOperationalProfile,
        branchId: effectiveBranchId,
        departmentId: effectiveDepartmentId,
        permissions: canonicalPermissions
      },
      details: {
        operationId,
        identityVersion: nextIdentityVersion,
        authSyncStatus,
        firestoreSyncStatus: "UPDATED",
        claimsSyncStatus,
        invitationSyncStatus,
        emailDeliveryStatus,
        emailDeliveryError,
        revokedInvitationIds,
        newInvitationId,
        newInvitationTokenHash,
        deactivatedTillIds,
        openSessionWarnings,
        identitySyncState: finalSyncState
      }
    });

    if (claimsSyncStatus === "FAILED") {
      return {
        success: false,
        statusCode: 502,
        error: "PARTIAL_SYNC_FAILURE",
        message: `Firestore mis à jour (v${nextIdentityVersion}) mais la synchronisation des Custom Claims a échoué (${claimsErrorMsg}). Une réconciliation est requise.`,
        operationId,
        requiresRetry: true,
        identityVersion: nextIdentityVersion,
        identitySyncState: "REQUIRES_RECONCILIATION",
        targetUid: target.resolvedUid,
        employeeId: target.resolvedEmployeeId,
        businessId: resolvedBusinessId,
        oldEmail: currentEmail,
        newEmail: effectiveEmail,
        oldRole: currentRole,
        newRole: effectiveRole,
        oldOperationalProfile: currentOperationalProfile,
        newOperationalProfile: effectiveOperationalProfile,
        permissions: canonicalPermissions,
        branchId: effectiveBranchId,
        departmentId: effectiveDepartmentId,
        authSyncStatus,
        firestoreSyncStatus: "UPDATED",
        claimsSyncStatus: "FAILED",
        invitationSyncStatus,
        emailDeliveryStatus,
        emailDeliveryError,
        revokedInvitationIds,
        newInvitationId,
        deactivatedTillIds,
        openSessionWarnings,
        emailVerificationRequired: emailChanged
      };
    }

    const summaryParts: string[] = [];
    if (emailChanged) summaryParts.push(`email mis à jour (${effectiveEmail})`);
    if (roleChanged) summaryParts.push(`rôle mis à jour (${currentRole} → ${effectiveRole})`);
    if (profileChanged && !roleChanged) {
      summaryParts.push(`profil opérationnel mis à jour (${effectiveOperationalProfile || "aucun"})`);
    }
    if (newInvitationId) {
      summaryParts.push(
        emailDeliveryStatus === "SENT"
          ? `nouvelle invitation v${nextIdentityVersion} envoyée`
          : emailDeliveryStatus === "FAILED"
            ? `invitation v${nextIdentityVersion} créée (échec livraison email)`
            : `invitation v${nextIdentityVersion} créée dans Firestore`
      );
    }
    if (deactivatedTillIds.length > 0) {
      summaryParts.push(`${deactivatedTillIds.length} caisse(s) désaffectée(s)`);
    }

    return {
      success: true,
      statusCode: 200,
      unchanged: false,
      message:
        summaryParts.length > 0
          ? `Identité synchronisée (v${nextIdentityVersion}) : ${summaryParts.join(" · ")}.`
          : `Identité synchronisée (v${nextIdentityVersion}).`,
      operationId,
      identityVersion: nextIdentityVersion,
      identitySyncState: "SYNCED",
      targetUid: target.resolvedUid,
      employeeId: target.resolvedEmployeeId,
      businessId: resolvedBusinessId,
      oldEmail: currentEmail,
      newEmail: effectiveEmail,
      oldRole: currentRole,
      newRole: effectiveRole,
      oldOperationalProfile: currentOperationalProfile,
      newOperationalProfile: effectiveOperationalProfile,
      permissions: canonicalPermissions,
      branchId: effectiveBranchId,
      departmentId: effectiveDepartmentId,
      authSyncStatus,
      firestoreSyncStatus: "UPDATED",
      claimsSyncStatus,
      invitationSyncStatus,
      emailDeliveryStatus,
      emailDeliveryError,
      revokedInvitationIds,
      newInvitationId,
      deactivatedTillIds,
      openSessionWarnings,
      emailVerificationRequired: emailChanged
    };
  }

  /**
   * Automatically detects and repairs divergences across Firebase Auth,
   * memberships/{biz}_{uid}, users/{uid}, employees/{id}, invitations, Custom Claims, and cash_tills.
   */
  static async reconcileUserIdentity(
    input: ReconcileUserIdentityInput
  ): Promise<ReconcileUserIdentityResult> {
    const { adminDb, adminAuth, actor } = input;
    const operationId = `op_rec_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const nowIso = new Date().toISOString();

    if (!actor?.uid) {
      return {
        success: false,
        statusCode: 401,
        error: "UNAUTHENTICATED",
        message: "Authentification requise.",
        operationId,
        detectedDivergences: [],
        repairedFields: [],
        revokedInvitationIds: [],
        deactivatedTillIds: [],
        claimsSynced: false
      };
    }

    let authActor: { uid: string; role: string; businessId: string; isSuperAdmin: boolean };
    let target: Awaited<ReturnType<typeof resolveTargetRecords>>;
    try {
      authActor = await resolveAuthoritativeActor(adminDb, actor);
      const isSelf =
        Boolean(input.targetUid && input.targetUid === actor.uid) &&
        !input.employeeId;

      if (!isSelf) {
        const perm = canActorManageTargetIdentity({
          actorRole: authActor.role,
          actorIsSuperAdmin: authActor.isSuperAdmin,
          targetCurrentRole: "EMPLOYEE"
        });
        if (!perm.allowed) {
          return {
            success: false,
            statusCode: 403,
            error: perm.code || "FORBIDDEN_RECONCILE_ROLE",
            message: perm.message || "Permission refusée pour réconcilier cet utilisateur.",
            operationId,
            detectedDivergences: [],
            repairedFields: [],
            revokedInvitationIds: [],
            deactivatedTillIds: [],
            claimsSynced: false
          };
        }
      }

      target = await resolveTargetRecords({
        adminDb,
        adminAuth,
        requestedUid: input.targetUid || (isSelf ? actor.uid : undefined),
        requestedEmployeeId: input.employeeId,
        preferredBusinessId: input.businessId || authActor.businessId
      });
    } catch (err: any) {
      const mapped = extractErrorStatusCode(err);
      return {
        success: false,
        statusCode: mapped.statusCode,
        error: mapped.code,
        message: mapped.message,
        operationId,
        detectedDivergences: [],
        repairedFields: [],
        revokedInvitationIds: [],
        deactivatedTillIds: [],
        claimsSynced: false
      };
    }

    if (!target.userDoc && !target.employeeDoc && !target.membershipDoc) {
      return {
        success: false,
        statusCode: 404,
        error: "TARGET_USER_NOT_FOUND",
        message: "Utilisateur cible introuvable.",
        operationId,
        detectedDivergences: [],
        repairedFields: [],
        revokedInvitationIds: [],
        deactivatedTillIds: [],
        claimsSynced: false
      };
    }

    const resolvedBusinessId = target.resolvedBusinessId;
    if (!authActor.isSuperAdmin && authActor.businessId && resolvedBusinessId && authActor.businessId !== resolvedBusinessId) {
      return {
        success: false,
        statusCode: 403,
        error: "FORBIDDEN_CROSS_TENANT_ACCESS",
        message: "Réconciliation cross-tenant interdite.",
        operationId,
        detectedDivergences: [],
        repairedFields: [],
        revokedInvitationIds: [],
        deactivatedTillIds: [],
        claimsSynced: false
      };
    }

    const authoritativeEmail =
      normalizeEmail(target.authUser?.email) ||
      normalizeEmail(target.membershipDoc?.normalizedEmail || target.membershipDoc?.email) ||
      normalizeEmail(target.userDoc?.normalizedEmail || target.userDoc?.email) ||
      normalizeEmail(target.employeeDoc?.normalizedEmail || target.employeeDoc?.email);

    // Authoritative role: membership SSOT takes precedence over employee/users
    const authoritativeRole =
      normalizeRole(target.membershipDoc?.role) ||
      normalizeRole(target.employeeDoc?.role) ||
      normalizeRole(target.userDoc?.role) ||
      "EMPLOYEE";

    const authoritativeBranchId =
      resolveDocBranchId(target.membershipDoc) ||
      resolveDocBranchId(target.employeeDoc) ||
      resolveDocBranchId(target.userDoc) ||
      null;

    const authoritativeDeptId =
      resolveDocDepartmentId(target.membershipDoc) ||
      resolveDocDepartmentId(target.employeeDoc) ||
      resolveDocDepartmentId(target.userDoc) ||
      null;

    const profRes = resolveTargetOperationalProfile({
      targetRole: authoritativeRole,
      hasExplicitProfileInput: false,
      existingRecord: target.membershipDoc || target.employeeDoc || target.userDoc,
      roleChanged: false,
      allowLegacyBarberAlias: true
    });
    const authoritativeProfile = profRes.valid ? profRes.normalizedProfile : null;
    const canonicalPermissions = getCanonicalRolePermissions(authoritativeRole);

    const [activeInvitations, assignedTills] = await Promise.all([
      findActiveTargetInvitationsStrict({
        adminDb,
        businessId: resolvedBusinessId,
        employeeId: target.resolvedEmployeeId,
        targetUid: target.resolvedUid,
        oldEmail: authoritativeEmail
      }),
      findAssignedTillsStrict({
        adminDb,
        businessId: resolvedBusinessId,
        employeeId: target.resolvedEmployeeId,
        targetUid: target.resolvedUid
      })
    ]);

    const detectedDivergences = detectIdentityDivergences({
      authEmail: target.authUser?.email || null,
      authClaims: target.authUser?.customClaims || null,
      userDoc: target.userDoc,
      employeeDoc: target.employeeDoc,
      membershipDoc: target.membershipDoc,
      pendingInvitations: activeInvitations.map((i) => ({ id: i.id, ...i.data })),
      assignedTills: assignedTills.map((t) => ({ id: t.id, ...t.data }))
    });

    const nextVersion = Math.max(
      resolveIdentityVersion(target.membershipDoc, target.userDoc, target.employeeDoc),
      1
    );
    const repairedFields = Array.from(new Set(detectedDivergences.map((d) => d.field)));
    const revokedInvitationIds: string[] = [];
    const deactivatedTillIds: string[] = [];

    const canonicalPatch = {
      email: authoritativeEmail,
      normalizedEmail: authoritativeEmail,
      role: authoritativeRole,
      permissions: canonicalPermissions,
      operational_profile: authoritativeProfile,
      operationalProfile: authoritativeProfile,
      branchId: authoritativeBranchId,
      branch_id: authoritativeBranchId,
      departmentId: authoritativeDeptId,
      department_id: authoritativeDeptId,
      identityVersion: nextVersion,
      identitySyncState: "SYNCED" as IdentitySyncState,
      identitySyncError: null,
      lastIdentitySyncAt: nowIso,
      lastOperationId: operationId,
      updatedAt: nowIso,
      updated_at: nowIso
    };

    try {
      await adminDb.runTransaction(async (tx: any) => {
        const memRef = target.resolvedUid
          ? adminDb.collection("memberships").doc(`${resolvedBusinessId}_${target.resolvedUid}`)
          : null;
        const userRef = target.resolvedUid
          ? adminDb.collection("users").doc(target.resolvedUid)
          : null;
        const empRef = target.resolvedEmployeeId
          ? adminDb.collection("employees").doc(target.resolvedEmployeeId)
          : null;

        const [memSnap, userSnap, empSnap] = await Promise.all([
          memRef ? tx.get(memRef) : Promise.resolve(null),
          userRef ? tx.get(userRef) : Promise.resolve(null),
          empRef ? tx.get(empRef) : Promise.resolve(null)
        ]);

        const staleInvItems: Array<{ id: string; ref: any; snap: any }> = [];
        const isUserActive =
          normalizeString(memSnap?.data()?.status).toUpperCase() === "ACTIVE";
        for (const inv of activeInvitations) {
          const invEmail = normalizeEmail(inv.data.normalizedEmail || inv.data.email);
          const invRole = normalizeRole(inv.data.role);
          const invProf = extractRawOperationalProfileFromRecord(inv.data).rawValue ?? null;
          const isStale =
            isUserActive ||
            invEmail !== authoritativeEmail ||
            invRole !== authoritativeRole ||
            String(invProf || "").toLowerCase() !== String(authoritativeProfile || "").toLowerCase();
          if (isStale) {
            const ref = adminDb.collection("invitations").doc(inv.id);
            const snap = await tx.get(ref);
            staleInvItems.push({ id: inv.id, ref, snap });
          }
        }

        const tillItems: Array<{ id: string; ref: any; snap: any }> = [];
        if (!isTellerRole(authoritativeRole)) {
          for (const t of assignedTills) {
            const ref = adminDb.collection("cash_tills").doc(t.id);
            const snap = await tx.get(ref);
            tillItems.push({ id: t.id, ref, snap });
          }
        }

        if (memRef && memSnap?.exists) tx.set(memRef, canonicalPatch, { merge: true });
        if (userRef && userSnap?.exists) tx.set(userRef, canonicalPatch, { merge: true });
        if (empRef && empSnap?.exists) tx.set(empRef, canonicalPatch, { merge: true });

        for (const item of staleInvItems) {
          if (!item.snap?.exists) continue;
          tx.set(
            item.ref,
            {
              status: "REVOKED",
              revokedReason: "RECONCILIATION_STALE_INVITATION",
              revokedAt: nowIso,
              revokedBy: authActor.uid,
              supersededByVersion: nextVersion,
              token: null,
              secure_token: null,
              tokenInvalidatedAt: nowIso,
              updatedAt: nowIso
            },
            { merge: true }
          );
          revokedInvitationIds.push(item.id);
        }

        for (const tItem of tillItems) {
          if (!tItem.snap?.exists) continue;
          const td = tItem.snap.data() || {};
          tx.set(
            tItem.ref,
            {
              previous_teller_id: td.assigned_teller_id || null,
              previous_teller_name: td.assigned_teller_name || null,
              assigned_teller_id: null,
              assigned_teller_name: null,
              deactivatedAssignmentAt: nowIso,
              deactivatedAssignmentReason: "RECONCILIATION_ROLE_INELIGIBLE",
              updated_at: nowIso
            },
            { merge: true }
          );
          deactivatedTillIds.push(tItem.id);
        }
      });
    } catch (err: any) {
      const mapped = extractErrorStatusCode(err);
      return {
        success: false,
        statusCode: mapped.statusCode,
        error: mapped.code,
        message: mapped.message,
        operationId,
        detectedDivergences,
        repairedFields: [],
        revokedInvitationIds: [],
        deactivatedTillIds: [],
        claimsSynced: false
      };
    }

    let claimsSynced = false;
    let finalSyncState: IdentitySyncState = "SYNCED";
    if (target.resolvedUid && adminAuth && typeof adminAuth.setCustomUserClaims === "function") {
      try {
        const existingClaims = target.authUser?.customClaims || {};
        await adminAuth.setCustomUserClaims(target.resolvedUid, {
          ...existingClaims,
          role: authoritativeRole,
          business_id: resolvedBusinessId,
          businessId: resolvedBusinessId,
          branch_id: authoritativeBranchId,
          branchId: authoritativeBranchId,
          operational_profile: authoritativeProfile,
          identityVersion: nextVersion
        });
        claimsSynced = true;
      } catch (err: any) {
        finalSyncState = "REQUIRES_RECONCILIATION";
        await writeLifecycleAuditLog(adminDb, {
          business_id: resolvedBusinessId,
          action: "USER_IDENTITY_RECONCILIATION_PARTIAL",
          operationId,
          actorUid: authActor.uid,
          actorRole: authActor.role,
          targetUid: target.resolvedUid,
          employeeId: target.resolvedEmployeeId,
          severity: "warning",
          details: { error: err?.message, detectedDivergences }
        });
        return {
          success: false,
          statusCode: 502,
          error: "CUSTOM_CLAIMS_SYNC_FAILED",
          message: `Firestore réconcilié mais la synchronisation Custom Claims a échoué (${err?.message}).`,
          operationId,
          targetUid: target.resolvedUid,
          employeeId: target.resolvedEmployeeId,
          businessId: resolvedBusinessId,
          identityVersion: nextVersion,
          identitySyncState: "REQUIRES_RECONCILIATION",
          detectedDivergences,
          repairedFields,
          revokedInvitationIds,
          deactivatedTillIds,
          claimsSynced: false
        };
      }
    }

    await writeLifecycleAuditLog(adminDb, {
      business_id: resolvedBusinessId,
      action: "USER_IDENTITY_RECONCILED",
      operationId,
      actorUid: authActor.uid,
      actorRole: authActor.role,
      targetUid: target.resolvedUid,
      employeeId: target.resolvedEmployeeId,
      identityVersion: nextVersion,
      severity: "info",
      details: {
        detectedDivergencesCount: detectedDivergences.length,
        repairedFields,
        revokedInvitationIds,
        deactivatedTillIds,
        claimsSynced
      }
    });

    return {
      success: true,
      statusCode: 200,
      message:
        detectedDivergences.length > 0
          ? `Identité réconciliée (${detectedDivergences.length} divergence(s) corrigée(s)).`
          : "Identité vérifiée et synchronisée (aucune divergence détectée).",
      operationId,
      targetUid: target.resolvedUid,
      employeeId: target.resolvedEmployeeId,
      businessId: resolvedBusinessId,
      identityVersion: nextVersion,
      identitySyncState: finalSyncState,
      detectedDivergences,
      repairedFields,
      revokedInvitationIds,
      deactivatedTillIds,
      claimsSynced
    };
  }
}
