import crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { getAdminAuth, getAdminFirestore } from "../../lib/firebaseAdmin";
import { isInvalidTenantId } from "../../modules/workflow/approval/serverAuthMiddleware";

import {
  CANONICAL_ROLE_HIERARCHY,
  getCanonicalRolePermissions
} from "../../domains/rbac/identityLifecyclePolicy";

export const EMAIL_CHANGE_ALLOWED_ACTOR_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MANAGER"
]);

const ROLE_PRIVILEGE_RANK: Record<string, number> = {
  ...CANONICAL_ROLE_HIERARCHY
};

export type SyncPhaseStatus = "SYNCED" | "SKIPPED" | "NOT_APPLICABLE" | "FAILED";

export type InvitationSyncAction =
  | "REPLACED_PENDING_INVITATIONS"
  | "REVOKED_STALE_PENDING_ACTIVE_ACCESS_PRESERVED"
  | "ACTIVE_ACCESS_PRESERVED_NO_NEW_INVITE"
  | "CREATED_NEW_INVITATION"
  | "NO_PENDING_INVITATIONS_UNCHANGED";

export interface ChangeUserEmailActor {
  uid: string;
  email?: string;
  name?: string;
  role: string;
  business_id?: string;
  isSuperAdmin?: boolean;
}

export interface ChangeUserEmailInput {
  targetUid?: string;
  employeeId?: string;
  businessId?: string;
  newEmail: string;
  issueNewInvitationIfNonePending?: boolean;
  actor: ChangeUserEmailActor;
}

export interface ChangeUserEmailResult {
  success: boolean;
  unchanged: boolean;
  partialFailure: boolean;
  requiresRetry: boolean;
  targetUid: string | null;
  employeeId: string | null;
  businessId: string;
  oldEmail: string;
  newEmail: string;
  preservedRole: string | null;
  preservedBranchId: string | null;
  preservedDepartmentId: string | null;
  preservedOperationalProfile: string | null;
  authSyncStatus: SyncPhaseStatus;
  firestoreSyncStatus: SyncPhaseStatus;
  claimsSyncStatus: SyncPhaseStatus;
  invitationSyncStatus: SyncPhaseStatus;
  invitationSyncAction: InvitationSyncAction;
  revokedInvitationIds: string[];
  createdInvitationId: string | null;
  preservedAcceptedInvitationCount: number;
  untouchedHistoricalInvitationCount: number;
  requiresEmailVerification: boolean;
  reconnectionRequired: boolean;
  message: string;
}

export class UserEmailSyncError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly details?: Record<string, any>;

  constructor(
    code: string,
    statusCode: number,
    message: string,
    details?: Record<string, any>
  ) {
    super(message);
    this.name = "UserEmailSyncError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function normalizeEmailAddress(raw: unknown): string {
  return String(raw || "").trim().toLowerCase();
}

export function isValidEmailAddress(email: string): boolean {
  if (!email || email.length > 254) return false;
  if (email.includes("..")) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function isValidFirestoreDocId(rawId: unknown): rawId is string {
  if (typeof rawId !== "string") return false;
  const trimmed = rawId.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (trimmed.includes("/") || trimmed.includes("\\")) return false;
  return true;
}

function generateSecureInviteId(): string {
  return `inv_${crypto.randomBytes(8).toString("hex")}`;
}

export function generateSecureInvitationToken(): string {
  return `tok_${crypto.randomBytes(24).toString("hex")}`;
}

function dedupeEmailHistory(existing: unknown, ...emails: Array<string | null | undefined>): string[] {
  const set = new Set<string>();
  if (Array.isArray(existing)) {
    for (const item of existing) {
      const clean = normalizeEmailAddress(item);
      if (clean) set.add(clean);
    }
  }
  for (const email of emails) {
    const clean = normalizeEmailAddress(email);
    if (clean) set.add(clean);
  }
  return Array.from(set);
}

async function queryCollectionByField(
  db: FirebaseFirestore.Firestore,
  collectionName: string,
  field: string,
  value: string
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  if (!value) return [];
  const snap = await db.collection(collectionName).where(field, "==", value).get();
  if (!snap || snap.empty || !Array.isArray(snap.docs)) return [];
  return snap.docs.map((d: any) => ({
    id: d.id,
    data: (typeof d.data === "function" ? d.data() : d.data) || {}
  }));
}

function resolveDocBusinessId(data: Record<string, any> | null | undefined): string {
  if (!data) return "";
  return String(data.business_id || data.businessId || "").trim();
}

function resolveDocUid(data: Record<string, any> | null | undefined): string {
  if (!data) return "";
  return String(data.firebase_uid || data.uid || "").trim();
}

function canActorModifyTargetRole(
  actorRoleRaw: string,
  actorIsSuperAdmin: boolean,
  targetRoleRaw: string,
  isSelf: boolean
): boolean {
  if (actorIsSuperAdmin || actorRoleRaw === "SUPER_ADMIN") return true;
  const actorRole = actorRoleRaw.trim().toUpperCase();
  const targetRole = (targetRoleRaw || "EMPLOYEE").trim().toUpperCase();

  if (targetRole === "SUPER_ADMIN") return false;
  if (actorRole === "OWNER") return true;
  if (isSelf && EMAIL_CHANGE_ALLOWED_ACTOR_ROLES.has(actorRole)) return true;

  const actorRank = ROLE_PRIVILEGE_RANK[actorRole] ?? 0;
  const targetRank = ROLE_PRIVILEGE_RANK[targetRole] ?? 0;
  if (actorRole === "ADMIN") {
    return targetRole !== "OWNER" && actorRank >= targetRank;
  }
  if (actorRole === "MANAGER") {
    return targetRank < ROLE_PRIVILEGE_RANK.MANAGER;
  }
  return false;
}

export class UserEmailSyncAdminService {
  /**
   * Server-authoritative user email change with Firebase Auth synchronization,
   * Firestore identity/employee/membership synchronization, and invitation lifecycle sync.
   *
   * Security guarantees:
   * - Identifies existing accounts by Firebase UID (never solely by old email).
   * - Never creates duplicate Firebase Auth users.
   * - Always sets emailVerified: false on Firebase Auth email change (respects verification).
   * - Preserves UID, business_id, branchId, departmentId, role, operational_profile, permissions.
   * - Revokes old PENDING/SENT invitations and issues a fresh secure token when replacement is required.
   * - Never mutates historical ACCEPTED, EXPIRED, REVOKED, or REJECTED invitations.
   * - Never logs invitation tokens in plaintext.
   */
  static async changeUserEmail(input: ChangeUserEmailInput): Promise<ChangeUserEmailResult> {
    const actor = input.actor;
    if (!actor?.uid) {
      throw new UserEmailSyncError("UNAUTHORIZED", 401, "Authentication required.");
    }

    const actorRole = String(actor.role || "").trim().toUpperCase();
    const isSuperAdmin = Boolean(actor.isSuperAdmin || actorRole === "SUPER_ADMIN");
    if (!isSuperAdmin && !EMAIL_CHANGE_ALLOWED_ACTOR_ROLES.has(actorRole)) {
      throw new UserEmailSyncError(
        "FORBIDDEN_EMAIL_CHANGE_ROLE",
        403,
        "Seul un administrateur autorisé (OWNER, ADMIN, MANAGER ou SUPER_ADMIN) peut modifier l'email d'un utilisateur."
      );
    }

    const normalizedNewEmail = normalizeEmailAddress(input.newEmail);
    if (!isValidEmailAddress(normalizedNewEmail)) {
      throw new UserEmailSyncError(
        "INVALID_EMAIL_FORMAT",
        400,
        "L'adresse email fournie n'est pas valide."
      );
    }

    const rawTargetUid = typeof input.targetUid === "string" ? input.targetUid.trim() : "";
    const rawEmployeeId = typeof input.employeeId === "string" ? input.employeeId.trim() : "";

    if (!rawTargetUid && !rawEmployeeId) {
      throw new UserEmailSyncError(
        "MISSING_TARGET_IDENTITY",
        400,
        "Un identifiant UID Firebase ou employeeId est requis pour identifier le compte."
      );
    }
    if (rawTargetUid && !isValidFirestoreDocId(rawTargetUid)) {
      throw new UserEmailSyncError("INVALID_TARGET_IDENTIFIER", 400, "Identifiant UID invalide.");
    }
    if (rawEmployeeId && !isValidFirestoreDocId(rawEmployeeId)) {
      throw new UserEmailSyncError("INVALID_TARGET_IDENTIFIER", 400, "Identifiant employé invalide.");
    }

    const actorBusinessId = String(actor.business_id || "").trim();
    const requestedBusinessId = String(input.businessId || "").trim();
    if (!isSuperAdmin) {
      if (!actorBusinessId || isInvalidTenantId(actorBusinessId)) {
        throw new UserEmailSyncError(
          "FORBIDDEN_TENANT_ACCESS",
          403,
          "Aucun contexte entreprise valide pour cet administrateur."
        );
      }
      if (requestedBusinessId && requestedBusinessId !== actorBusinessId) {
        throw new UserEmailSyncError(
          "CROSS_TENANT_ACCESS_DENIED",
          403,
          "Modification inter-entreprise strictement interdite."
        );
      }
    }

    const db = getAdminFirestore();
    const adminAuth = getAdminAuth();

    // 1. Resolve target user & employee records (UID-first)
    let resolvedUid: string | null = rawTargetUid || null;
    let resolvedEmployeeId: string | null = rawEmployeeId || null;
    let userData: Record<string, any> | null = null;
    let empData: Record<string, any> | null = null;

    if (resolvedUid) {
      const userSnap = await db.doc(`users/${resolvedUid}`).get();
      if (userSnap.exists) {
        userData = userSnap.data() || {};
        if (!resolvedEmployeeId) {
          const linkedEmpId = String(userData.employee_id || userData.employeeId || "").trim();
          if (linkedEmpId && isValidFirestoreDocId(linkedEmpId)) {
            resolvedEmployeeId = linkedEmpId;
          }
        }
      }
    }

    if (resolvedEmployeeId) {
      const empSnap = await db.doc(`employees/${resolvedEmployeeId}`).get();
      if (empSnap.exists) {
        empData = empSnap.data() || {};
        const empBoundUid = resolveDocUid(empData);
        if (empBoundUid) {
          if (resolvedUid && empBoundUid !== resolvedUid) {
            throw new UserEmailSyncError(
              "IDENTITY_UID_MISMATCH",
              409,
              "L'employé ciblé est déjà lié à un autre UID Firebase."
            );
          }
          if (!resolvedUid) {
            resolvedUid = empBoundUid;
            const userSnap = await db.doc(`users/${resolvedUid}`).get();
            if (userSnap.exists) {
              userData = userSnap.data() || {};
            }
          }
        }
      }
    }

    // If UID was provided without an employeeId, locate employee by firebase_uid/uid
    if (resolvedUid && !empData) {
      const [byFbUid, byUid] = await Promise.all([
        queryCollectionByField(db, "employees", "firebase_uid", resolvedUid),
        queryCollectionByField(db, "employees", "uid", resolvedUid)
      ]);
      const candidates = [...byFbUid, ...byUid];
      const scopedCandidate =
        candidates.find((c) => {
          const biz = resolveDocBusinessId(c.data);
          return !isSuperAdmin ? biz === actorBusinessId : (!requestedBusinessId || biz === requestedBusinessId);
        }) || candidates[0];
      if (scopedCandidate) {
        resolvedEmployeeId = scopedCandidate.id;
        empData = scopedCandidate.data;
      }
    }

    if (!userData && !empData) {
      throw new UserEmailSyncError(
        "TARGET_USER_NOT_FOUND",
        404,
        "Utilisateur ou fiche employé introuvable."
      );
    }

    // 2. Enforce tenant isolation & role hierarchy
    const userBizId = resolveDocBusinessId(userData);
    const empBizId = resolveDocBusinessId(empData);
    if (userBizId && empBizId && userBizId !== empBizId) {
      throw new UserEmailSyncError(
        "CROSS_TENANT_ACCESS_DENIED",
        403,
        "Incohérence d'entreprise détectée entre le profil utilisateur et la fiche employé."
      );
    }

    const resolvedBusinessId = userBizId || empBizId || requestedBusinessId || actorBusinessId;
    if (!resolvedBusinessId || isInvalidTenantId(resolvedBusinessId)) {
      throw new UserEmailSyncError(
        "INVALID_TENANT_CONTEXT",
        400,
        "Impossible de déterminer le tenant (business_id) du compte ciblé."
      );
    }

    if (!isSuperAdmin && resolvedBusinessId !== actorBusinessId) {
      throw new UserEmailSyncError(
        "CROSS_TENANT_ACCESS_DENIED",
        403,
        "Accès refusé : cet utilisateur appartient à une autre entreprise."
      );
    }

    const membershipId = resolvedUid ? `${resolvedBusinessId}_${resolvedUid}` : null;
    const memSnap = membershipId ? await db.doc(`memberships/${membershipId}`).get() : null;
    const memData: Record<string, any> | null = memSnap && memSnap.exists ? memSnap.data() || {} : null;

    const preservedRole =
      String(memData?.role || empData?.role || userData?.role || "").trim().toUpperCase() || null;
    const preservedBranchId =
      String(
        empData?.branchId ||
          empData?.branch_id ||
          userData?.branchId ||
          userData?.branch_id ||
          memData?.branchId ||
          memData?.branch_id ||
          ""
      ).trim() || null;
    const preservedDepartmentId =
      String(
        empData?.departmentId ||
          empData?.department_id ||
          userData?.departmentId ||
          userData?.department_id ||
          memData?.departmentId ||
          memData?.department_id ||
          ""
      ).trim() || null;
    const preservedOperationalProfile =
      String(
        empData?.operational_profile ||
          empData?.operationalProfile ||
          userData?.operational_profile ||
          userData?.operationalProfile ||
          memData?.operational_profile ||
          memData?.operationalProfile ||
          ""
      ).trim() || null;
    const preservedPermissions: string[] | undefined = Array.isArray(memData?.permissions)
      ? memData.permissions
      : Array.isArray(userData?.permissions)
        ? userData.permissions
        : Array.isArray(empData?.permissions)
          ? empData.permissions
          : undefined;

    if (
      !canActorModifyTargetRole(
        actorRole,
        isSuperAdmin,
        preservedRole || "EMPLOYEE",
        Boolean(resolvedUid && resolvedUid === actor.uid)
      )
    ) {
      throw new UserEmailSyncError(
        "FORBIDDEN_TARGET_PRIVILEGE",
        403,
        "Votre rôle ne permet pas de modifier l'email d'un compte de niveau supérieur ou protégé."
      );
    }

    // 3. Check Firebase Auth existing account (if UID is known) & Email Uniqueness across all stores
    let existingAuthUser: any = null;
    if (resolvedUid) {
      try {
        existingAuthUser = await adminAuth.getUser(resolvedUid);
      } catch (authErr: any) {
        const errCode = String(authErr?.code || authErr?.message || "");
        if (errCode.includes("user-not-found")) {
          // Never auto-create a duplicate Firebase Auth user!
          throw new UserEmailSyncError(
            "AUTH_USER_NOT_FOUND",
            404,
            "Le compte Firebase Authentication associé à cet UID est introuvable. Aucun nouveau compte n'a été créé."
          );
        }
        throw new UserEmailSyncError(
          "FIREBASE_AUTH_SYNC_FAILED",
          502,
          "Impossible de joindre Firebase Authentication pour vérifier le compte existant.",
          {
            authSyncStatus: "FAILED",
            firestoreSyncStatus: "SKIPPED",
            invitationSyncStatus: "SKIPPED",
            claimsSyncStatus: "SKIPPED",
            requiresRetry: true
          }
        );
      }
    }

    // Check email collision in Firebase Auth
    if (typeof (adminAuth as any).getUserByEmail === "function") {
      try {
        const authByNewEmail = await (adminAuth as any).getUserByEmail(normalizedNewEmail);
        if (authByNewEmail && authByNewEmail.uid && authByNewEmail.uid !== resolvedUid) {
          throw new UserEmailSyncError(
            "EMAIL_ALREADY_IN_USE",
            409,
            "Cette adresse email est déjà associée à un autre compte Firebase Authentication."
          );
        }
      } catch (err: any) {
        if (err instanceof UserEmailSyncError) throw err;
        const code = String(err?.code || err?.message || "");
        if (!code.includes("user-not-found") && !code.includes("USER_NOT_FOUND")) {
          throw new UserEmailSyncError(
            "FIREBASE_AUTH_SYNC_FAILED",
            502,
            "Échec de vérification d'unicité de l'email sur Firebase Authentication.",
            {
              authSyncStatus: "FAILED",
              firestoreSyncStatus: "SKIPPED",
              invitationSyncStatus: "SKIPPED",
              claimsSyncStatus: "SKIPPED",
              requiresRetry: true
            }
          );
        }
      }
    }

    // Check email collision in Firestore users & employees
    const [usersByNorm, usersByEmail, empsByNorm, empsByEmail] = await Promise.all([
      queryCollectionByField(db, "users", "normalizedEmail", normalizedNewEmail),
      queryCollectionByField(db, "users", "email", normalizedNewEmail),
      queryCollectionByField(db, "employees", "normalizedEmail", normalizedNewEmail),
      queryCollectionByField(db, "employees", "email", normalizedNewEmail)
    ]);

    for (const u of [...usersByNorm, ...usersByEmail]) {
      if (!resolvedUid || u.id !== resolvedUid) {
        throw new UserEmailSyncError(
          "EMAIL_ALREADY_IN_USE",
          409,
          "Cette adresse email est déjà utilisée par un autre profil utilisateur FINOPS."
        );
      }
    }

    for (const e of [...empsByNorm, ...empsByEmail]) {
      const eBiz = resolveDocBusinessId(e.data);
      const eUid = resolveDocUid(e.data);
      const isSameEmployee = Boolean(resolvedEmployeeId && e.id === resolvedEmployeeId);
      const isSameUid = Boolean(resolvedUid && eUid && eUid === resolvedUid);
      if (!isSameEmployee && !isSameUid && (eBiz === resolvedBusinessId || Boolean(eUid))) {
        throw new UserEmailSyncError(
          "EMAIL_ALREADY_IN_USE",
          409,
          "Cette adresse email est déjà associée à une autre fiche employé."
        );
      }
    }

    const oldEmail = normalizeEmailAddress(
      existingAuthUser?.email ||
        empData?.email ||
        empData?.normalizedEmail ||
        userData?.email ||
        userData?.normalizedEmail ||
        ""
    );

    // 4. Discover all tenant-scoped invitations linked to oldEmail, employeeId, or UID
    const [
      invByOldNorm,
      invByOldEmail,
      invByEmpCamel,
      invByEmpSnake,
      invByUid
    ] = await Promise.all([
      oldEmail ? queryCollectionByField(db, "invitations", "normalizedEmail", oldEmail) : Promise.resolve([]),
      oldEmail ? queryCollectionByField(db, "invitations", "email", oldEmail) : Promise.resolve([]),
      resolvedEmployeeId
        ? queryCollectionByField(db, "invitations", "employeeId", resolvedEmployeeId)
        : Promise.resolve([]),
      resolvedEmployeeId
        ? queryCollectionByField(db, "invitations", "employee_id", resolvedEmployeeId)
        : Promise.resolve([]),
      resolvedUid
        ? queryCollectionByField(db, "invitations", "firebase_uid", resolvedUid)
        : Promise.resolve([])
    ]);

    const matchedInvitationsMap = new Map<string, Record<string, any>>();
    for (const inv of [
      ...invByOldNorm,
      ...invByOldEmail,
      ...invByEmpCamel,
      ...invByEmpSnake,
      ...invByUid
    ]) {
      const invBiz = resolveDocBusinessId(inv.data);
      if (invBiz === resolvedBusinessId) {
        matchedInvitationsMap.set(inv.id, inv.data);
      }
    }

    const pendingInvitations: Array<{ id: string; data: Record<string, any> }> = [];
    let preservedAcceptedInvitationCount = 0;
    let untouchedHistoricalInvitationCount = 0;

    matchedInvitationsMap.forEach((data, id) => {
      const status = String(data.status || "").trim().toUpperCase();
      if (status === "PENDING" || status === "SENT") {
        pendingInvitations.push({ id, data });
      } else if (status === "ACCEPTED") {
        preservedAcceptedInvitationCount += 1;
      } else if (status === "EXPIRED" || status === "REVOKED" || status === "REJECTED") {
        untouchedHistoricalInvitationCount += 1;
      }
    });

    const hasActiveMembership = Boolean(
      memData &&
        String(memData.status || "").trim().toUpperCase() === "ACTIVE" &&
        (String(empData?.status || "").trim().toUpperCase() === "ACTIVE" ||
          String(userData?.account_status || userData?.accountStatus || "").trim().toUpperCase() === "ACTIVE")
    );

    const hasPendingWithDifferentEmail = pendingInvitations.some(
      (p) => normalizeEmailAddress(p.data.email || p.data.normalizedEmail) !== normalizedNewEmail
    );
    const authNeedsUpdate = Boolean(
      resolvedUid && normalizeEmailAddress(existingAuthUser?.email) !== normalizedNewEmail
    );
    const userDocNeedsUpdate = Boolean(
      resolvedUid &&
        userData &&
        (normalizeEmailAddress(userData.email) !== normalizedNewEmail ||
          normalizeEmailAddress(userData.normalizedEmail) !== normalizedNewEmail ||
          userData.emailSyncStatus === "PARTIAL_FAILURE" ||
          userData.customClaimsSynced === false)
    );
    const empDocNeedsUpdate = Boolean(
      resolvedEmployeeId &&
        empData &&
        (normalizeEmailAddress(empData.email) !== normalizedNewEmail ||
          normalizeEmailAddress(empData.normalizedEmail) !== normalizedNewEmail ||
          empData.emailSyncStatus === "PARTIAL_FAILURE")
    );
    const memDocNeedsUpdate = Boolean(
      membershipId &&
        memData &&
        (normalizeEmailAddress(memData.email) !== normalizedNewEmail ||
          normalizeEmailAddress(memData.normalizedEmail) !== normalizedNewEmail ||
          memData.customClaimsSynced === false)
    );

    if (
      oldEmail === normalizedNewEmail &&
      !authNeedsUpdate &&
      !userDocNeedsUpdate &&
      !empDocNeedsUpdate &&
      !memDocNeedsUpdate &&
      !hasPendingWithDifferentEmail &&
      !input.issueNewInvitationIfNonePending
    ) {
      return {
        success: true,
        unchanged: true,
        partialFailure: false,
        requiresRetry: false,
        targetUid: resolvedUid,
        employeeId: resolvedEmployeeId,
        businessId: resolvedBusinessId,
        oldEmail,
        newEmail: normalizedNewEmail,
        preservedRole,
        preservedBranchId,
        preservedDepartmentId,
        preservedOperationalProfile,
        authSyncStatus: resolvedUid ? "SYNCED" : "NOT_APPLICABLE",
        firestoreSyncStatus: "SYNCED",
        claimsSyncStatus: resolvedUid ? "SYNCED" : "NOT_APPLICABLE",
        invitationSyncStatus: "SYNCED",
        invitationSyncAction: hasActiveMembership
          ? "ACTIVE_ACCESS_PRESERVED_NO_NEW_INVITE"
          : "NO_PENDING_INVITATIONS_UNCHANGED",
        revokedInvitationIds: [],
        createdInvitationId: null,
        preservedAcceptedInvitationCount,
        untouchedHistoricalInvitationCount,
        requiresEmailVerification: Boolean(resolvedUid && existingAuthUser?.emailVerified !== true),
        reconnectionRequired: false,
        message: "L'adresse email est déjà synchronisée sur tous les services."
      };
    }

    // 5. Synchronize Firebase Authentication FIRST (fail-closed before mutating Firestore)
    let authSyncStatus: SyncPhaseStatus = "NOT_APPLICABLE";
    if (resolvedUid) {
      if (authNeedsUpdate) {
        try {
          await adminAuth.updateUser(resolvedUid, {
            email: normalizedNewEmail,
            emailVerified: false
          });
          if (typeof (adminAuth as any).revokeRefreshTokens === "function") {
            await (adminAuth as any).revokeRefreshTokens(resolvedUid).catch(() => {});
          }
          authSyncStatus = "SYNCED";
        } catch (authUpdateErr: any) {
          const errMessage = String(authUpdateErr?.message || "AUTH_UPDATE_FAILED");
          // Audit the failed attempt without modifying Firestore user/invitations
          await db
            .collection("forensic_logs")
            .doc()
            .set({
              business_id: resolvedBusinessId,
              businessId: resolvedBusinessId,
              actorId: actor.uid,
              userId: actor.uid,
              userName: actor.name || actor.email || actor.uid,
              actorRole,
              action: "USER_EMAIL_CHANGE_FAILED",
              payload: {
                targetUid: resolvedUid,
                employeeId: resolvedEmployeeId,
                oldEmail,
                newEmail: normalizedNewEmail,
                authSyncStatus: "FAILED",
                firestoreSyncStatus: "SKIPPED",
                reason: errMessage
              },
              timestamp: FieldValue.serverTimestamp(),
              severity: "error"
            })
            .catch(() => {});

          throw new UserEmailSyncError(
            "FIREBASE_AUTH_SYNC_FAILED",
            502,
            "Échec de la synchronisation avec Firebase Authentication. Aucune donnée Firestore n'a été altérée ; vous pouvez réessayer en toute sécurité.",
            {
              targetUid: resolvedUid,
              employeeId: resolvedEmployeeId,
              oldEmail,
              newEmail: normalizedNewEmail,
              authSyncStatus: "FAILED",
              firestoreSyncStatus: "SKIPPED",
              invitationSyncStatus: "SKIPPED",
              claimsSyncStatus: "SKIPPED",
              requiresRetry: true
            }
          );
        }
      } else {
        authSyncStatus = "SYNCED";
      }
    }

    // Resolve business name for replacement invitations (best-effort)
    let resolvedBusinessName = "";
    try {
      const bizSnap = await db.doc(`businesses/${resolvedBusinessId}`).get();
      if (bizSnap.exists) {
        resolvedBusinessName = String(bizSnap.data()?.name || bizSnap.data()?.companyName || "").trim();
      }
    } catch {
      // Non-fatal
    }

    // 6. Atomic Firestore transaction for users, employees, memberships, invitations, and audit log
    const nowTs = FieldValue.serverTimestamp();
    const nowIso = new Date().toISOString();
    const revokedInvitationIds: string[] = [];
    let createdInvitationId: string | null = null;
    let invitationSyncAction: InvitationSyncAction = "NO_PENDING_INVITATIONS_UNCHANGED";

    const shouldReplacePending = pendingInvitations.length > 0 && !hasActiveMembership;
    const shouldCreateExplicitNewInvite =
      !shouldReplacePending && !hasActiveMembership && Boolean(input.issueNewInvitationIfNonePending);

    try {
      await db.runTransaction(async (transaction) => {
        const userRef = resolvedUid ? db.doc(`users/${resolvedUid}`) : null;
        const empRef = resolvedEmployeeId ? db.doc(`employees/${resolvedEmployeeId}`) : null;
        const memRef = membershipId ? db.doc(`memberships/${membershipId}`) : null;

        const pendingRefs = pendingInvitations.map((p) => db.doc(`invitations/${p.id}`));

        const [txUserSnap, txEmpSnap, txMemSnap, ...txPendingSnaps] = await Promise.all([
          userRef ? transaction.get(userRef) : Promise.resolve(null),
          empRef ? transaction.get(empRef) : Promise.resolve(null),
          memRef ? transaction.get(memRef) : Promise.resolve(null),
          ...pendingRefs.map((ref) => transaction.get(ref))
        ]);

        const txUserData = txUserSnap && txUserSnap.exists ? txUserSnap.data() || {} : null;
        const txEmpData = txEmpSnap && txEmpSnap.exists ? txEmpSnap.data() || {} : null;
        const txMemData = txMemSnap && txMemSnap.exists ? txMemSnap.data() || {} : null;

        // Re-evaluate active pending invitations inside transaction
        const livePending: Array<{ id: string; ref: FirebaseFirestore.DocumentReference; data: Record<string, any> }> = [];
        txPendingSnaps.forEach((snap, idx) => {
          if (snap && snap.exists) {
            const d = snap.data() || {};
            const st = String(d.status || "").trim().toUpperCase();
            if (st === "PENDING" || st === "SENT") {
              livePending.push({ id: pendingInvitations[idx].id, ref: pendingRefs[idx], data: d });
            }
          }
        });

        const txHasActiveAccess = Boolean(
          txMemData &&
            String(txMemData.status || "").trim().toUpperCase() === "ACTIVE" &&
            (String(txEmpData?.status || "").trim().toUpperCase() === "ACTIVE" ||
              String(txUserData?.account_status || txUserData?.accountStatus || "").trim().toUpperCase() === "ACTIVE")
        );

        const emailHistory = dedupeEmailHistory(
          txEmpData?.email_history || txUserData?.email_history,
          oldEmail,
          normalizedNewEmail
        );

        // 6a. Update users/{uid} preserving UID, role, tenant, branch, department, operational_profile, permissions
        if (userRef && txUserData) {
          transaction.update(userRef, {
            email: normalizedNewEmail,
            normalizedEmail: normalizedNewEmail,
            email_history: emailHistory,
            emailVerified: false,
            emailSyncStatus: "SYNCED",
            emailChangedAt: nowIso,
            emailChangedByUid: actor.uid,
            pendingEmailReconnect: true,
            updatedAt: nowTs
          });
        }

        // 6b. Update employees/{employeeId} preserving UID, role, tenant, branch, department, operational_profile, status
        if (empRef && txEmpData) {
          transaction.update(empRef, {
            email: normalizedNewEmail,
            normalizedEmail: normalizedNewEmail,
            email_history: emailHistory,
            emailSyncStatus: "SYNCED",
            emailChangedAt: nowIso,
            emailChangedByUid: actor.uid,
            updatedAt: nowIso
          });
        }

        // 6c. Update memberships/{businessId}_{uid} preserving UID, role, tenant, branch, department, permissions, status
        if (memRef && txMemData) {
          transaction.update(memRef, {
            email: normalizedNewEmail,
            normalizedEmail: normalizedNewEmail,
            updatedAt: nowTs
          });
        }

        // 6d. Synchronize invitations
        // Prepare replacement invitation metadata if replacing live pending invites (and user isn't already active)
        // OR if admin explicitly requested a fresh invite for a non-active employee
        const createReplacement = (livePending.length > 0 && !txHasActiveAccess) || shouldCreateExplicitNewInvite;

        let replacementId: string | null = null;
        if (createReplacement) {
          replacementId = generateSecureInviteId();
          const newSecureToken = generateSecureInvitationToken();
          const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

          const templateInvite = livePending[0]?.data || {};
          const inviteRole =
            String(preservedRole || templateInvite.role || "EMPLOYEE").trim().toUpperCase();
          const inviteBranchId =
            String(preservedBranchId || templateInvite.branchId || templateInvite.branch_id || "").trim() ||
            undefined;
          const inviteDeptId =
            String(
              preservedDepartmentId || templateInvite.departmentId || templateInvite.department_id || ""
            ).trim() || undefined;
          const inviteProfile =
            String(
              preservedOperationalProfile ||
                templateInvite.operational_profile ||
                templateInvite.operationalProfile ||
                ""
            ).trim() || undefined;
          const invitePermissions =
            Array.isArray(preservedPermissions) && preservedPermissions.length > 0
              ? preservedPermissions
              : getCanonicalRolePermissions(inviteRole);
          const inviteName = String(
            txEmpData?.name || txUserData?.name || txUserData?.displayName || templateInvite.name || ""
          ).trim();
          const inviteBusinessName =
            resolvedBusinessName ||
            String(templateInvite.businessName || templateInvite.business_name || "").trim();
          const nextInviteVersion =
            Math.max(
              Number(txMemData?.identityVersion || 0),
              Number(txEmpData?.identityVersion || 0),
              Number(txUserData?.identityVersion || 0),
              Number(templateInvite.identityVersion || templateInvite.invitationVersion || 0)
            ) + 1;

          const newInviteDoc: Record<string, any> = {
            id: replacementId,
            token: newSecureToken,
            business_id: resolvedBusinessId,
            businessId: resolvedBusinessId,
            ...(inviteBusinessName
              ? { businessName: inviteBusinessName, business_name: inviteBusinessName }
              : {}),
            email: normalizedNewEmail,
            normalizedEmail: normalizedNewEmail,
            ...(inviteName ? { name: inviteName } : {}),
            role: inviteRole,
            ...(inviteProfile
              ? { operational_profile: inviteProfile, operationalProfile: inviteProfile }
              : { operational_profile: null, operationalProfile: null }),
            ...(inviteBranchId ? { branchId: inviteBranchId, branch_id: inviteBranchId } : {}),
            ...(inviteDeptId ? { departmentId: inviteDeptId, department_id: inviteDeptId } : {}),
            ...(invitePermissions ? { permissions: invitePermissions } : {}),
            ...(resolvedEmployeeId ? { employeeId: resolvedEmployeeId, employee_id: resolvedEmployeeId } : {}),
            ...(resolvedUid ? { firebase_uid: resolvedUid } : {}),
            ...(livePending[0]?.id ? { previousInvitationId: livePending[0].id } : {}),
            identityVersion: nextInviteVersion,
            invitationVersion: nextInviteVersion,
            deliveryStatus: "CREATED_IN_FIRESTORE",
            deliveryError: null,
            status: "PENDING",
            senderId: actor.uid,
            senderName: actor.name || actor.email || actor.uid,
            senderRole: actorRole,
            invitedAt: nowIso,
            expiresAt,
            createdAt: nowTs,
            updatedAt: nowTs
          };

          transaction.set(db.doc(`invitations/${replacementId}`), newInviteDoc);
          createdInvitationId = replacementId;
        }

        // Revoke all old PENDING/SENT invitations so old links/tokens can NEVER be reused
        for (const oldInv of livePending) {
          transaction.update(oldInv.ref, {
            status: "REVOKED",
            revokedReason: "EMAIL_CHANGED",
            revokedAt: nowTs,
            revokedByUid: actor.uid,
            tokenInvalidatedAt: nowIso,
            ...(replacementId ? { supersededByInvitationId: replacementId } : {}),
            updatedAt: nowTs
          });
          revokedInvitationIds.push(oldInv.id);
        }

        if (livePending.length > 0 && !txHasActiveAccess) {
          invitationSyncAction = "REPLACED_PENDING_INVITATIONS";
        } else if (livePending.length > 0 && txHasActiveAccess) {
          invitationSyncAction = "REVOKED_STALE_PENDING_ACTIVE_ACCESS_PRESERVED";
        } else if (txHasActiveAccess) {
          invitationSyncAction = "ACTIVE_ACCESS_PRESERVED_NO_NEW_INVITE";
        } else if (createdInvitationId) {
          invitationSyncAction = "CREATED_NEW_INVITATION";
        } else {
          invitationSyncAction = "NO_PENDING_INVITATIONS_UNCHANGED";
        }

        // 6e. Forensic audit log (STRICTLY NO plaintext invitation tokens!)
        transaction.set(db.collection("forensic_logs").doc(), {
          business_id: resolvedBusinessId,
          businessId: resolvedBusinessId,
          actorId: actor.uid,
          userId: actor.uid,
          userName: actor.name || actor.email || actor.uid,
          actorRole,
          action: "USER_EMAIL_CHANGED",
          payload: {
            targetUid: resolvedUid,
            employeeId: resolvedEmployeeId,
            oldEmail,
            newEmail: normalizedNewEmail,
            authSyncStatus,
            firestoreSyncStatus: "SYNCED",
            invitationSyncAction,
            revokedInvitationIds,
            createdInvitationId,
            preservedAcceptedInvitationCount,
            untouchedHistoricalInvitationCount,
            preservedRole,
            preservedBranchId,
            preservedDepartmentId
          },
          timestamp: nowTs,
          severity: "info"
        });
      });
    } catch (txErr: any) {
      if (txErr instanceof UserEmailSyncError) throw txErr;
      // Auth may have already updated while Firestore transaction failed -> explicit partial failure for safe retry!
      await db
        .collection("forensic_logs")
        .doc()
        .set({
          business_id: resolvedBusinessId,
          businessId: resolvedBusinessId,
          actorId: actor.uid,
          userId: actor.uid,
          actorRole,
          action: "USER_EMAIL_CHANGE_PARTIAL_FAILURE",
          payload: {
            targetUid: resolvedUid,
            employeeId: resolvedEmployeeId,
            oldEmail,
            newEmail: normalizedNewEmail,
            authSyncStatus,
            firestoreSyncStatus: "FAILED",
            reason: String(txErr?.message || "FIRESTORE_TX_FAILED")
          },
          timestamp: FieldValue.serverTimestamp(),
          severity: "error"
        })
        .catch(() => {});

      throw new UserEmailSyncError(
        "PARTIAL_SYNC_FAILURE",
        502,
        "Firebase Authentication a été mis à jour mais la synchronisation Firestore a échoué. Réessayez l'opération pour finaliser la synchronisation.",
        {
          targetUid: resolvedUid,
          employeeId: resolvedEmployeeId,
          businessId: resolvedBusinessId,
          oldEmail,
          newEmail: normalizedNewEmail,
          authSyncStatus,
          firestoreSyncStatus: "FAILED",
          invitationSyncStatus: "FAILED",
          claimsSyncStatus: "SKIPPED",
          partialFailure: true,
          requiresRetry: true
        }
      );
    }

    // 7. Re-sync Custom Claims for existing UID with valid tenant & role
    let claimsSyncStatus: SyncPhaseStatus = "NOT_APPLICABLE";
    if (resolvedUid && preservedRole && preservedRole !== "UNASSIGNED") {
      try {
        const claimsPayload: Record<string, any> = {
          business_id: resolvedBusinessId,
          businessId: resolvedBusinessId,
          role: preservedRole,
          ...(preservedBranchId ? { branch_id: preservedBranchId, branchId: preservedBranchId } : {})
        };
        await adminAuth.setCustomUserClaims(resolvedUid, claimsPayload);
        claimsSyncStatus = "SYNCED";

        const syncNow = FieldValue.serverTimestamp();
        const updates: Promise<any>[] = [];
        if (userData) {
          updates.push(
            db.doc(`users/${resolvedUid}`).update({
              customClaimsSynced: true,
              customClaimsSyncedAt: syncNow,
              customClaimsError: null,
              emailSyncStatus: "SYNCED"
            }).catch(() => {})
          );
        }
        if (membershipId && memData) {
          updates.push(
            db.doc(`memberships/${membershipId}`).update({
              customClaimsSynced: true,
              customClaimsSyncedAt: syncNow,
              customClaimsError: null
            }).catch(() => {})
          );
        }
        await Promise.all(updates);
      } catch (claimsErr: any) {
        const claimsErrMsg = String(claimsErr?.message || "CLAIMS_SYNC_FAILED");
        const syncNow = FieldValue.serverTimestamp();
        await Promise.all([
          userData
            ? db
                .doc(`users/${resolvedUid}`)
                .update({
                  customClaimsSynced: false,
                  customClaimsError: claimsErrMsg,
                  emailSyncStatus: "PARTIAL_FAILURE"
                })
                .catch(() => {})
            : Promise.resolve(),
          membershipId && memData
            ? db
                .doc(`memberships/${membershipId}`)
                .update({
                  customClaimsSynced: false,
                  customClaimsError: claimsErrMsg
                })
                .catch(() => {})
            : Promise.resolve(),
          db
            .collection("forensic_logs")
            .doc()
            .set({
              business_id: resolvedBusinessId,
              businessId: resolvedBusinessId,
              actorId: actor.uid,
              userId: actor.uid,
              actorRole,
              action: "USER_EMAIL_CHANGE_PARTIAL_FAILURE",
              payload: {
                targetUid: resolvedUid,
                employeeId: resolvedEmployeeId,
                oldEmail,
                newEmail: normalizedNewEmail,
                authSyncStatus,
                firestoreSyncStatus: "SYNCED",
                claimsSyncStatus: "FAILED",
                createdInvitationId,
                revokedInvitationIds,
                reason: claimsErrMsg
              },
              timestamp: syncNow,
              severity: "warning"
            })
            .catch(() => {})
        ]);

        throw new UserEmailSyncError(
          "PARTIAL_SYNC_FAILURE",
          502,
          "Email mis à jour dans Firebase Auth et Firestore, mais la synchronisation des Custom Claims a échoué. Une reprise sécurisée est requise.",
          {
            targetUid: resolvedUid,
            employeeId: resolvedEmployeeId,
            businessId: resolvedBusinessId,
            oldEmail,
            newEmail: normalizedNewEmail,
            authSyncStatus,
            firestoreSyncStatus: "SYNCED",
            invitationSyncStatus: "SYNCED",
            claimsSyncStatus: "FAILED",
            invitationSyncAction,
            revokedInvitationIds,
            createdInvitationId,
            partialFailure: true,
            requiresRetry: true
          }
        );
      }
    }

    const finalInvitationSyncAction = invitationSyncAction as InvitationSyncAction;
    const message = (() => {
      switch (finalInvitationSyncAction) {
        case "REPLACED_PENDING_INVITATIONS":
          return `Email mis à jour vers ${normalizedNewEmail}. Ancienne(s) invitation(s) invalidée(s) et nouvelle invitation sécurisée générée.`;
        case "ACTIVE_ACCESS_PRESERVED_NO_NEW_INVITE":
        case "REVOKED_STALE_PENDING_ACTIVE_ACCESS_PRESERVED":
          return `Email mis à jour vers ${normalizedNewEmail}. L'accès actif et le UID existant sont préservés (vérification email & reconnexion requises).`;
        default:
          return `Email mis à jour et synchronisé vers ${normalizedNewEmail}.`;
      }
    })();

    return {
      success: true,
      unchanged: false,
      partialFailure: false,
      requiresRetry: false,
      targetUid: resolvedUid,
      employeeId: resolvedEmployeeId,
      businessId: resolvedBusinessId,
      oldEmail,
      newEmail: normalizedNewEmail,
      preservedRole,
      preservedBranchId,
      preservedDepartmentId,
      preservedOperationalProfile,
      authSyncStatus,
      firestoreSyncStatus: "SYNCED",
      claimsSyncStatus,
      invitationSyncStatus: "SYNCED",
      invitationSyncAction,
      revokedInvitationIds,
      createdInvitationId,
      preservedAcceptedInvitationCount,
      untouchedHistoricalInvitationCount,
      requiresEmailVerification: Boolean(resolvedUid),
      reconnectionRequired: Boolean(resolvedUid),
      message
    };
  }
}
