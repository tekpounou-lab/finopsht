import {
  CanonicalOperationalProfile,
  EXECUTIVE_RBAC_ROLES,
  OVERSIGHT_NON_OPERATIONAL_ROLES,
  TELLER_ROLES,
  COMMERCIAL_EMPLOYEE_ROLES,
  canApproveInternalTransferRole,
  canSuperviseTillLifecycleRole,
  evaluateOperationalProfileAccess,
  extractRawOperationalProfileFromRecord,
  isBranchScopedTellerRole,
  normalizeOperationalProfile,
  normalizeRole,
  validateRoleOperationalProfileCompatibility
} from "./operationalProfilePolicy";

export { isBranchScopedTellerRole };

const INACTIVE_STATUSES = new Set<string>([
  "INACTIVE",
  "SUSPENDED",
  "TERMINATED",
  "DISABLED",
  "REVOKED",
  "ARCHIVED"
]);

export type ServerProfileCapability =
  | "cash"
  | "till_supervise"
  | "transfer_initiate"
  | "transfer_approve"
  | "commercial_sales"
  | "commercial_services";

export interface VerifiedServerOperationalActor {
  uid: string;
  employeeId?: string;
  businessId: string;
  branchId?: string;
  role: string;
  operationalProfile: CanonicalOperationalProfile | null;
  status: string;
}

function extractBranchFromRecord(
  record: any,
  sourceLabel: string
): { branchId?: string } {
  if (!record || typeof record !== "object") return {};
  const snake = typeof record.branch_id === "string" ? record.branch_id.trim() : "";
  const camel = typeof record.branchId === "string" ? record.branchId.trim() : "";
  if (snake && camel && snake !== camel) {
    throw new ServerProfileVerificationError(
      "BRANCH_MISMATCH",
      `Incohérence de succursale (branch_id='${snake}' vs branchId='${camel}') sur le profil ${sourceLabel}.`,
      403
    );
  }
  const resolved = snake || camel;
  return resolved ? { branchId: resolved } : {};
}

export class ServerProfileVerificationError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(code: string, message: string, statusCode = 403) {
    super(`${code}: ${message}`);
    this.name = "ServerProfileVerificationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

async function safeGetDoc(adminDb: any, collectionPath: string, docId: string): Promise<any | null> {
  if (!adminDb || !docId) return null;
  try {
    if (typeof adminDb.doc === "function") {
      const snap = await adminDb.doc(`${collectionPath}/${docId}`).get();
      if (snap && snap.exists) {
        return { id: snap.id || docId, ...(typeof snap.data === "function" ? snap.data() : snap.data) };
      }
      return null;
    }
    if (typeof adminDb.collection === "function") {
      const snap = await adminDb.collection(collectionPath).doc(docId).get();
      if (snap && snap.exists) {
        return { id: snap.id || docId, ...(typeof snap.data === "function" ? snap.data() : snap.data) };
      }
      return null;
    }
  } catch (err: any) {
    throw new ServerProfileVerificationError(
      "AUTH_VERIFICATION_UNAVAILABLE",
      `Impossible de vérifier le profil (${collectionPath}/${docId}) auprès de Firestore.`,
      503
    );
  }
  return null;
}

async function safeFindEmployeeRecord(
  adminDb: any,
  uid: string,
  businessId?: string,
  email?: string
): Promise<any | null> {
  if (!adminDb || !uid) return null;

  const matchesTenant = (docData: any): boolean => {
    if (!docData) return false;
    if (!businessId) return true;
    const docBiz = String(docData.business_id || docData.businessId || "").trim();
    return !docBiz || docBiz === businessId;
  };

  // 1. Direct employees/{uid}
  const direct = await safeGetDoc(adminDb, "employees", uid);
  if (direct && matchesTenant(direct)) {
    return direct;
  }

  // 2. Subcollection businesses/{businessId}/employees/{uid}
  if (businessId) {
    const subDirect = await safeGetDoc(adminDb, `businesses/${businessId}/employees`, uid);
    if (subDirect) {
      return subDirect;
    }
  }

  // 3. Query by firebase_uid / uid / email if `.where` is supported by AdminDb / mock
  if (typeof adminDb.collection === "function") {
    const empCol = adminDb.collection("employees");
    if (empCol && typeof empCol.where === "function") {
      for (const field of ["firebase_uid", "uid", "userId", "user_id"]) {
        try {
          const snap = await empCol.where(field, "==", uid).get();
          const docs = snap?.docs || [];
          for (const d of docs) {
            const data = typeof d.data === "function" ? d.data() : d.data;
            if (data && matchesTenant(data)) {
              return { id: d.id, ...data };
            }
          }
        } catch (err: any) {
          throw new ServerProfileVerificationError(
            "AUTH_VERIFICATION_UNAVAILABLE",
            `Erreur lors de la vérification du profil employé (${field}).`,
            503
          );
        }
      }
      if (email) {
        const cleanEmail = email.trim().toLowerCase();
        for (const field of ["email", "normalizedEmail"]) {
          try {
            const snap = await empCol.where(field, "==", cleanEmail).get();
            const docs = snap?.docs || [];
            for (const d of docs) {
              const data = typeof d.data === "function" ? d.data() : d.data;
              if (data && matchesTenant(data)) {
                return { id: d.id, ...data };
              }
            }
          } catch (err: any) {
            throw new ServerProfileVerificationError(
              "AUTH_VERIFICATION_UNAVAILABLE",
              `Erreur lors de la vérification du profil employé (${field}).`,
              503
            );
          }
        }
      }
    }
  }

  return null;
}

function assertRecordActive(record: any, sourceLabel: string): string {
  if (!record) return "ACTIVE";
  const rawStatus = String(record.status || record.employmentStatus || "ACTIVE")
    .trim()
    .toUpperCase();
  if (
    INACTIVE_STATUSES.has(rawStatus) ||
    record.isActive === false ||
    record.is_active === false ||
    record.disabled === true ||
    record.suspendedAt != null
  ) {
    throw new ServerProfileVerificationError(
      "INACTIVE_ACTOR",
      `Le profil ${sourceLabel} est inactif ou suspendu (${rawStatus}).`,
      403
    );
  }
  return rawStatus;
}

/**
 * Authoritative Server-Side Enforcement of RBAC Role × operational_profile.
 * Always resolves persisted `users/{uid}` and `employees` state from Admin Firestore
 * when available, prevents client role/profile spoofing, and fails closed.
 */
export async function verifyServerEmployeeOperationalProfile(args: {
  adminDb: any;
  uid: string;
  email?: string;
  businessId?: string;
  actorBranchId?: string;
  claimedBranchId?: unknown;
  requireBranchScope?: boolean;
  actorRole?: string;
  isSuperAdmin?: boolean;
  claimedRole?: unknown;
  claimedProfile?: unknown;
  capability: ServerProfileCapability;
  allowLegacyBarberAlias?: boolean;
}): Promise<VerifiedServerOperationalActor> {
  const uid = String(args.uid || "").trim();
  if (!uid) {
    throw new ServerProfileVerificationError("UNAUTHORIZED", "Acteur non authentifié.", 401);
  }

  const businessId = String(args.businessId || "").trim();
  const userDoc = await safeGetDoc(args.adminDb, "users", uid);
  const employeeDoc = await safeFindEmployeeRecord(args.adminDb, uid, businessId || undefined, args.email);

  if (userDoc) {
    assertRecordActive(userDoc, "utilisateur");
    if (businessId && !args.isSuperAdmin) {
      const userBiz = String(userDoc.business_id || userDoc.businessId || "").trim();
      if (userBiz && userBiz !== businessId) {
        throw new ServerProfileVerificationError(
          "FORBIDDEN_TENANT_ACCESS",
          "Violation d'isolation multi-tenant sur le compte utilisateur.",
          403
        );
      }
    }
  }

  if (employeeDoc) {
    assertRecordActive(employeeDoc, "employé");
    if (businessId && !args.isSuperAdmin) {
      const empBiz = String(employeeDoc.business_id || employeeDoc.businessId || "").trim();
      if (!empBiz || empBiz !== businessId) {
        throw new ServerProfileVerificationError(
          "FORBIDDEN_TENANT_ACCESS",
          "Violation d'isolation multi-tenant sur la fiche employé.",
          403
        );
      }
    }
  }

  // Authoritative role resolution: persisted employee/user role takes precedence if present, then middleware verified actorRole
  const persistedRole = normalizeRole(employeeDoc?.role) || normalizeRole(userDoc?.role);
  const resolvedRole = persistedRole || normalizeRole(args.actorRole);

  if (!resolvedRole) {
    throw new ServerProfileVerificationError(
      "FORBIDDEN_ROLE",
      "Rôle RBAC introuvable ou non vérifié (fail-closed).",
      403
    );
  }

  // Role escalation anti-spoofing if middleware role and persisted role conflict
  const actorMiddlewareRole = normalizeRole(args.actorRole);
  if (
    !args.isSuperAdmin &&
    actorMiddlewareRole &&
    persistedRole &&
    actorMiddlewareRole !== persistedRole
  ) {
    throw new ServerProfileVerificationError(
      "FORBIDDEN_ROLE",
      `Conflit entre le rôle authentifié (${actorMiddlewareRole}) et le rôle persisté (${persistedRole}).`,
      403
    );
  }

  // Reject client-supplied claimedRole spoofing
  if (args.claimedRole !== undefined && args.claimedRole !== null && String(args.claimedRole).trim() !== "") {
    const claimed = normalizeRole(args.claimedRole);
    if (!claimed || claimed !== resolvedRole) {
      throw new ServerProfileVerificationError(
        "ROLE_SPOOFING_DETECTED",
        `Tentative de substitution de rôle rejetée : '${String(args.claimedRole)}' vs '${resolvedRole}'.`,
        403
      );
    }
  }

  // Extract authoritative operational_profile (employees takes precedence over users, detect conflicts)
  const empProfileInfo = extractRawOperationalProfileFromRecord(employeeDoc);
  const userProfileInfo = extractRawOperationalProfileFromRecord(userDoc);

  if (empProfileInfo.conflict || userProfileInfo.conflict) {
    throw new ServerProfileVerificationError(
      "CONFLICTING_OPERATIONAL_PROFILE_FIELDS",
      "Incohérence détectée entre 'operational_profile' et 'operationalProfile'.",
      403
    );
  }

  let authoritativeRawProfile: unknown = undefined;
  if (empProfileInfo.hasValue && userProfileInfo.hasValue) {
    const eNorm = normalizeOperationalProfile(empProfileInfo.rawValue, {
      role: resolvedRole,
      allowLegacyBarberAlias: args.allowLegacyBarberAlias !== false
    });
    const uNorm = normalizeOperationalProfile(userProfileInfo.rawValue, {
      role: resolvedRole,
      allowLegacyBarberAlias: args.allowLegacyBarberAlias !== false
    });
    if (!eNorm || !uNorm || eNorm !== uNorm) {
      throw new ServerProfileVerificationError(
        "FORBIDDEN_OPERATIONAL_PROFILE",
        "Conflit ou profil opérationnel invalide entre l'utilisateur et sa fiche employé.",
        403
      );
    }
    authoritativeRawProfile = empProfileInfo.rawValue;
  } else if (empProfileInfo.hasValue) {
    authoritativeRawProfile = empProfileInfo.rawValue;
  } else if (userProfileInfo.hasValue) {
    authoritativeRawProfile = userProfileInfo.rawValue;
  }

  // Validate compatibility of resolvedRole x authoritativeRawProfile
  const compat = validateRoleOperationalProfileCompatibility(resolvedRole, authoritativeRawProfile, {
    allowLegacyBarberAlias: args.allowLegacyBarberAlias !== false,
    allowMissingForExecutiveOrOversight: true
  });

  if (!compat.valid) {
    throw new ServerProfileVerificationError(compat.code, compat.reason, 403);
  }

  // Reject client-supplied claimedProfile spoofing
  if (
    args.claimedProfile !== undefined &&
    args.claimedProfile !== null &&
    String(args.claimedProfile).trim() !== ""
  ) {
    const claimedNorm = normalizeOperationalProfile(args.claimedProfile, {
      role: resolvedRole,
      allowLegacyBarberAlias: false
    });
    if (!claimedNorm || claimedNorm !== compat.normalizedProfile) {
      throw new ServerProfileVerificationError(
        "OPERATIONAL_PROFILE_SPOOFING_DETECTED",
        `Tentative de substitution de profil opérationnel rejetée ('${String(args.claimedProfile)}').`,
        403
      );
    }
  }

  // Extract and validate authoritative branchId across employees / users / token
  const userBranchInfo = extractBranchFromRecord(userDoc, "utilisateur");
  const empBranchInfo = extractBranchFromRecord(employeeDoc, "employé");
  const middlewareBranchId =
    typeof args.actorBranchId === "string" && args.actorBranchId.trim()
      ? args.actorBranchId.trim()
      : undefined;

  if (userBranchInfo.branchId && empBranchInfo.branchId && userBranchInfo.branchId !== empBranchInfo.branchId) {
    throw new ServerProfileVerificationError(
      "BRANCH_MISMATCH",
      `Conflit de succursale entre utilisateur (${userBranchInfo.branchId}) et employé (${empBranchInfo.branchId}).`,
      403
    );
  }
  const dbBranchId = empBranchInfo.branchId || userBranchInfo.branchId;
  if (middlewareBranchId && dbBranchId && middlewareBranchId !== dbBranchId) {
    throw new ServerProfileVerificationError(
      "BRANCH_MISMATCH",
      `Conflit de succursale entre le jeton authentifié (${middlewareBranchId}) et le profil persisté (${dbBranchId}).`,
      403
    );
  }
  const resolvedBranchId = dbBranchId || middlewareBranchId;

  // Enforce branch scope for branch-scoped tellers when requested (or if claimedBranchId conflicts)
  const claimedBranchId =
    typeof args.claimedBranchId === "string" && args.claimedBranchId.trim()
      ? args.claimedBranchId.trim()
      : undefined;

  if (!args.isSuperAdmin && isBranchScopedTellerRole(resolvedRole)) {
    if (args.requireBranchScope && !resolvedBranchId) {
      throw new ServerProfileVerificationError(
        "MISSING_BRANCH_SCOPE",
        `Aucune succursale (branch_id) assignée au profil guichetier [${resolvedRole}].`,
        403
      );
    }
    if (resolvedBranchId && claimedBranchId && claimedBranchId !== resolvedBranchId) {
      throw new ServerProfileVerificationError(
        "BRANCH_ISOLATION_VIOLATION",
        `Accès inter-succursale refusé : acteur rattaché à '${resolvedBranchId}', cible '${claimedBranchId}'.`,
        403
      );
    }
  }

  // Capability enforcement
  if (args.isSuperAdmin || resolvedRole === "SUPER_ADMIN") {
    return {
      uid,
      employeeId: employeeDoc?.id,
      businessId,
      branchId: resolvedBranchId,
      role: resolvedRole,
      operationalProfile: compat.normalizedProfile,
      status: "ACTIVE"
    };
  }

  // Strict P2 Security Guard: NO teller role (including HEAD_TELLER & MASTER_HEAD_TELLER) may approve or reject internal transfers
  if (args.capability === "transfer_approve") {
    if (TELLER_ROLES.has(resolvedRole) || !canApproveInternalTransferRole(resolvedRole)) {
      throw new ServerProfileVerificationError(
        "FORBIDDEN_ROLE",
        `Le rôle [${resolvedRole}] n'est pas autorisé à approuver ou rejeter les transferts internes.`,
        403
      );
    }
    return {
      uid,
      employeeId: employeeDoc?.id,
      businessId,
      branchId: resolvedBranchId,
      role: resolvedRole,
      operationalProfile: compat.normalizedProfile,
      status: "ACTIVE"
    };
  }

  if (args.capability === "till_supervise") {
    if (!canSuperviseTillLifecycleRole(resolvedRole)) {
      throw new ServerProfileVerificationError(
        "FORBIDDEN_ROLE",
        `Le rôle [${resolvedRole}] n'est pas autorisé à superviser ou provisionner les caisses.`,
        403
      );
    }
    if (TELLER_ROLES.has(resolvedRole) && compat.normalizedProfile !== "teller") {
      throw new ServerProfileVerificationError(
        "FORBIDDEN_OPERATIONAL_PROFILE",
        `Le rôle [${resolvedRole}] exige le profil opérationnel 'teller' pour superviser une caisse.`,
        403
      );
    }
    return {
      uid,
      employeeId: employeeDoc?.id,
      businessId,
      branchId: resolvedBranchId,
      role: resolvedRole,
      operationalProfile: compat.normalizedProfile,
      status: "ACTIVE"
    };
  }

  if (args.capability === "transfer_initiate") {
    if (resolvedRole === "JUNIOR_TELLER") {
      throw new ServerProfileVerificationError(
        "FORBIDDEN_ROLE",
        "Un guichetier JUNIOR_TELLER ne peut pas initier un transfert interne (cash.transfer requis).",
        403
      );
    }
    if (OVERSIGHT_NON_OPERATIONAL_ROLES.has(resolvedRole) || COMMERCIAL_EMPLOYEE_ROLES.has(resolvedRole)) {
      throw new ServerProfileVerificationError(
        "FORBIDDEN_ROLE",
        `Le rôle [${resolvedRole}] n'est pas habilité à initier un transfert de caisse.`,
        403
      );
    }
    if (EXECUTIVE_RBAC_ROLES.has(resolvedRole)) {
      return {
        uid,
        employeeId: employeeDoc?.id,
        businessId,
        branchId: resolvedBranchId,
        role: resolvedRole,
        operationalProfile: null,
        status: "ACTIVE"
      };
    }
    if (TELLER_ROLES.has(resolvedRole) && compat.normalizedProfile === "teller") {
      return {
        uid,
        employeeId: employeeDoc?.id,
        businessId,
        branchId: resolvedBranchId,
        role: resolvedRole,
        operationalProfile: "teller",
        status: "ACTIVE"
      };
    }
    throw new ServerProfileVerificationError(
      "FORBIDDEN_OPERATIONAL_PROFILE",
      "Profil opérationnel 'teller' requis pour initier un transfert de caisse.",
      403
    );
  }

  const mappedCap =
    args.capability === "commercial_sales"
      ? "sales"
      : args.capability === "commercial_services"
      ? "services"
      : "cash";

  const decision = evaluateOperationalProfileAccess(resolvedRole, authoritativeRawProfile, mappedCap, {
    allowLegacyBarberAlias: args.allowLegacyBarberAlias !== false,
    allowExecutiveRoleBypass: true
  });

  if (!decision.allowed) {
    const errCode =
      COMMERCIAL_EMPLOYEE_ROLES.has(resolvedRole) || OVERSIGHT_NON_OPERATIONAL_ROLES.has(resolvedRole)
        ? mappedCap === "cash"
          ? "FORBIDDEN_ROLE"
          : decision.code
        : "FORBIDDEN_OPERATIONAL_PROFILE";
    throw new ServerProfileVerificationError(errCode, decision.reason, 403);
  }

  return {
    uid,
    employeeId: employeeDoc?.id,
    businessId,
    branchId: resolvedBranchId,
    role: resolvedRole,
    operationalProfile: decision.normalizedProfile,
    status: "ACTIVE"
  };
}

/**
 * FINOPS ERP — GATE TILL-04C / TILL-03G / SECURITY-02B
 * Shared fail-closed server-side resolver for `authorizedBranchIds` (e.g. MASTER_HEAD_TELLER).
 * - Strictly requires a persisted `users/{uid}` profile matching `businessId` (`profileBiz === businessId`).
 * - Normalizes, trims, and deduplicates `authorizedBranchIds`, `authorized_branch_ids`,
 *   `authorizedBranches`, `authorized_branches`, and `branch_id` / `branchId`.
 * - Never trusts client-supplied allowlists or boolean bypass flags.
 * - Returns `[]` (fail-closed) when profile is missing, mismatched, or has no valid branch scope.
 */
export async function resolveVerifiedAuthorizedBranchIds(args: {
  adminDb: any;
  uid: string;
  businessId: string;
}): Promise<string[]> {
  const uid = String(args.uid || "").trim();
  const businessId = String(args.businessId || "").trim();
  if (!uid || !businessId || !args.adminDb || typeof args.adminDb.collection !== "function") {
    return [];
  }

  const usersCol = args.adminDb.collection("users");
  if (!usersCol || typeof usersCol.doc !== "function") {
    return [];
  }

  const userSnap = await usersCol.doc(uid).get();
  if (!userSnap?.exists) {
    return [];
  }

  const userData = (typeof userSnap.data === "function" ? userSnap.data() : userSnap.data) || {};
  const profileBiz = String(
    userData.business_id || userData.businessId || userData.tenant_id || userData.tenantId || ""
  ).trim();
  if (!profileBiz || profileBiz !== businessId) {
    return [];
  }

  const allowed = new Set<string>();
  const collect = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      const clean = String(item || "").trim();
      if (clean) allowed.add(clean);
    }
  };
  collect(userData.authorizedBranchIds);
  collect(userData.authorized_branch_ids);
  collect(userData.authorizedBranches);
  collect(userData.authorized_branches);

  const primaryBranch = String(userData.branch_id || userData.branchId || "").trim();
  if (primaryBranch) allowed.add(primaryBranch);

  return Array.from(allowed);
}
