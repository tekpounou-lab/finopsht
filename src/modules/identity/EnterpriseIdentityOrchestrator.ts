import { db, auth } from "../../lib/firebase";
import { 
  doc, 
  setDoc, 
  collection, 
  query, 
  where, 
  getDocs, 
  limit, 
  runTransaction,
  writeBatch,
  updateDoc
} from "firebase/firestore";
import { User as FirebaseUser } from "firebase/auth";
import { resilientGetDoc, resilientGetDocs, invalidateResilientDoc, FirestoreNetworkError, isNetworkError, withTimeout, clearResilientCache } from "../../utils/resilientFirestore";
import { 
  IdentitySnapshot, 
  OrchestratorState, 
  TerminalErrorState,
  IdentityStatus,
  OnboardingStatus
} from "./types";
import { Employee, Business, Role, UserProfile, BusinessSnapshot, PendingBusiness } from "../../types";
import { WorkspaceProvisioningService } from "../../services/business/WorkspaceProvisioningService";
import { BusinessSnapshotService } from "../../services/business/BusinessSnapshotService";
import { SUPER_ADMIN_EMAIL, isSuperAdminEmail } from "../../config/superadmin";
import { PermissionRepository } from "../../repositories";
import { PendingBusinessRepository } from "../../repositories/PendingBusinessRepository";
import { OptimizedResolver } from "../../services/identity/OptimizedResolver";
import { BusinessResolver } from "../../services/business/BusinessResolver";
import { PermissionService } from "../../services/PermissionService";
import { SynchronizationEngine } from "../runtime/SynchronizationEngine";
import { realtimeManager } from "../../services/firestore/realtimeManager";
import { FirestoreRealtimeManager } from "../../services/firestore/FirestoreRealtimeManager";
import { FeatureResolver } from "../../services/FeatureResolver";
import { DashboardQueryService } from "../../services/query/DashboardQueryService";
import { EmployeeQueryService } from "../../services/query/EmployeeQueryService";
import { CentralizedCachePurgeManager } from "./CentralizedCachePurgeManager";
import { SecurityAuditLogger } from "../../services/security/SecurityAuditLogger";

function cleanPayload<T extends Record<string, any>>(obj: T): Partial<T> {
  const obsolete = new Set([
    'salary_base_htg', 'salaryBaseHtg', 'payment_model', 'commission_rate', 
    'total_gross_htg', 'total_net_htg', 'amount_paid', 'is_paid', 'customer_id', 
    'invoice_date', 'due_date', 'totalGrossHtg', 'totalNetHtg',
    'amount_cents', 'debit_account', 'credit_account', 'debit_cents', 'credit_cents'
  ]);
  const cleaned: Record<string, any> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (!obsolete.has(key) && val !== undefined) {
      cleaned[key] = val;
    }
  }
  return cleaned as Partial<T>;
}

export class EnterpriseIdentityOrchestrator {
  private static readonly SUPER_ADMIN_EMAIL = SUPER_ADMIN_EMAIL;
  private static inFlightOrchestration: Map<string, Promise<IdentitySnapshot>> = new Map();
  private static inFlightProfileBootstrap: Map<string, Promise<UserProfile | null>> = new Map();
  private static pendingRequestedRoles: Map<string, Role> = new Map();
  private static pendingDisplayNames: Map<string, string> = new Map();
  private static loggedHydrations: Set<string> = new Set();

  /**
   * Registers an optional display name hint (e.g. from email sign-up) so initial
   * profile bootstrap captures the user's name without a concurrent users/{uid} write.
   */
  static setPendingDisplayName(uid: string, displayName: string): void {
    const clean = (displayName || "").trim();
    if (uid && clean) {
      this.pendingDisplayNames.set(uid, clean);
    }
  }

  /**
   * Action: Set the requested role (Owner or Employee) for onboarding persistence
   */
  static async setRequestedRole(user: FirebaseUser, role: Role): Promise<void> {
    if (String(role || "").trim().toUpperCase() === "SUPER_ADMIN") {
      throw new Error("FORBIDDEN_REQUESTED_ROLE: SUPER_ADMIN cannot be self-requested.");
    }

    // Record in-memory pending role for zero-latency orchestration synchronization
    this.pendingRequestedRoles.set(user.uid, role);

    // Invalidate stale in-flight orchestration for this user so fresh state is resolved
    this.inFlightOrchestration.delete(user.uid);

    // Ensure initial base profile creation has settled before updating requested_role
    // so setRequestedRole never races with resolveUserProfile or writes partial creation docs.
    await this.resolveUserProfile(user, `req_role_${Date.now()}`).catch(() => null);

    const nowIso = new Date().toISOString();
    const userRef = doc(db, "users", user.uid);
    await setDoc(userRef, cleanPayload({
      requestedRole: role,
      requested_role: role,
      updatedAt: nowIso,
      updated_at: nowIso
    }), { merge: true });

    OptimizedResolver.invalidateProfileCache(user.uid);
    invalidateResilientDoc(`users/${user.uid}`);

    // Instantly update cache snapshot
    const cached = this.getCachedSnapshot(user.uid);
    if (cached) {
      this.cacheSnapshot(user.uid, {
        ...cached,
        requested_role: role
      });
    }
  }

  static invalidateCache(uid: string): void {
    if (!uid) return;
    try {
      this.loggedHydrations.delete(uid);
      this.inFlightOrchestration.delete(uid);
      this.inFlightProfileBootstrap.delete(uid);
      this.pendingRequestedRoles.delete(uid);
      this.pendingDisplayNames.delete(uid);
      OptimizedResolver.invalidateProfileCache(uid);

      if (typeof window !== "undefined") {
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.removeItem(`finops_identity_cache_${uid}`);
          sessionStorage.removeItem("finops_active_identity_snapshot");
          sessionStorage.removeItem("finops_active_session_uid");
        }
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(`finops_identity_cache_${uid}`);
          localStorage.removeItem("finops_active_identity_snapshot");
        }
      }

      clearResilientCache();
      OptimizedResolver.clearAllCache();
      BusinessResolver.clearAllCache();
      FeatureResolver.clearCacheLocal();
      DashboardQueryService.invalidateCache();
      EmployeeQueryService.invalidateCache();

      console.log(`[Orchestrator] Cache explicitly invalidated for UID: ${uid}`);
    } catch (e) {
      console.warn(`[Orchestrator] Error invalidating cache for UID ${uid}:`, e);
    }
  }

  static clearSessionCache(): void {
    try {
      this.loggedHydrations.clear();
      this.inFlightOrchestration.clear();
      this.inFlightProfileBootstrap.clear();
      this.pendingRequestedRoles.clear();
      this.pendingDisplayNames.clear();

      CentralizedCachePurgeManager.purgeAllCaches({ reason: "ORCHESTRATOR_CLEAR_SESSION" });
      OptimizedResolver.clearAllCache();
      BusinessResolver.clearAllCache();
      PermissionService.reset();
      SynchronizationEngine.stopSync();
      realtimeManager.purgeAll();
      FirestoreRealtimeManager.clearAll();
      FeatureResolver.clearCacheLocal();
      DashboardQueryService.invalidateCache();
      EmployeeQueryService.invalidateCache();

      sessionStorage.removeItem("finops_active_session_uid");
      sessionStorage.removeItem("finops_active_identity_snapshot");
      localStorage.removeItem("finops_active_identity_snapshot");

      // Scan and remove all finops_ keys from storage
      const sessionKeysToClear: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith("finops_")) {
          sessionKeysToClear.push(k);
        }
      }
      sessionKeysToClear.forEach((k) => sessionStorage.removeItem(k));

      const localKeysToClear: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("finops_")) {
          localKeysToClear.push(k);
        }
      }
      localKeysToClear.forEach((k) => localStorage.removeItem(k));

      console.log("[Orchestrator] Session cache, global keys, and all realtime streams purged successfully");
    } catch (e) {
      console.warn("[Orchestrator] Error clearing session cache:", e);
    }
  }

  static getCachedSnapshot(uid: string): IdentitySnapshot | null {
    if (!uid) return null;
    try {
      const key = `finops_identity_cache_${uid}`;
      const raw = sessionStorage.getItem(key) || localStorage.getItem(key);
      if (raw) {
        const parsed: IdentitySnapshot = JSON.parse(raw);
        // Strict UID verification
        if (!parsed || parsed.user_uid !== uid) {
          console.warn(`[Orchestrator] Cache UID mismatch: expected ${uid}, found ${parsed?.user_uid}. Purging stale item.`);
          sessionStorage.removeItem(key);
          localStorage.removeItem(key);
          return null;
        }
        // Verify cache freshness (15 minutes)
        if (parsed.lastResolvedAt) {
          const age = Date.now() - new Date(parsed.lastResolvedAt).getTime();
          if (age < 15 * 60 * 1000) {
            if (!this.loggedHydrations.has(uid)) {
              this.loggedHydrations.add(uid);
              console.log(`[Orchestrator] HYDRATED_FROM_SESSION_STORAGE for user ${uid}`);
            }
            return parsed;
          }
        } else {
          if (!this.loggedHydrations.has(uid)) {
            this.loggedHydrations.add(uid);
            console.log(`[Orchestrator] HYDRATED_FROM_SESSION_STORAGE for user ${uid}`);
          }
          return parsed;
        }
      }
    } catch (e) {}
    return null;
  }

  static getHydratedSessionSnapshot(currentUid?: string): IdentitySnapshot | null {
    // Strictly require verified currentUid to prevent hydrating previous user's session
    if (!currentUid) {
      return null;
    }
    try {
      const activeUid = sessionStorage.getItem("finops_active_session_uid");
      if (activeUid && activeUid !== currentUid) {
        console.warn(`[Orchestrator] Active session UID mismatch (${activeUid} vs ${currentUid}). Purging cache.`);
        this.clearSessionCache();
        return null;
      }
      return this.getCachedSnapshot(currentUid);
    } catch (e) {}
    return null;
  }

  static cacheSnapshot(uid: string, snapshot: IdentitySnapshot): void {
    if (!uid || !snapshot) return;
    try {
      const key = `finops_identity_cache_${uid}`;
      const data = JSON.stringify({
        ...snapshot,
        lastResolvedAt: new Date().toISOString()
      });
      sessionStorage.setItem(key, data);
      localStorage.setItem(key, data);
      sessionStorage.setItem("finops_active_session_uid", uid);
    } catch (e) {}
  }

  static async orchestrate(user: FirebaseUser): Promise<IdentitySnapshot> {
    if (this.inFlightOrchestration.has(user.uid)) {
      console.log(`[Orchestrator] Deduplicating concurrent orchestration call for ${user.email}`);
      return this.inFlightOrchestration.get(user.uid)!;
    }

    // Global 20s timeout with resilient cache/fallback to guarantee UI never blocks indefinitely during network degradation
    const orchestrationPromise = withTimeout(
      this.executeOrchestration(user),
      20000,
      `EnterpriseIdentityOrchestrator.orchestrate(${user.email || user.uid})`
    ).catch((err: any) => {
      console.warn(`[Orchestrator] Global orchestration fallback activated:`, err?.message || err);
      const cached = this.getCachedSnapshot(user.uid);
      if (cached) {
        console.warn(`[Orchestrator] Returning cached snapshot due to timeout/fallback.`);
        return cached;
      }
      const isSuperAdmin = isSuperAdminEmail(user.email);
      const fallbackSnapshot: IdentitySnapshot = {
        user_uid: user.uid,
        email: user.email || "",
        displayName: user.displayName || "",
        photoURL: user.photoURL || "",
        employee: null,
        business: null,
        businessSnapshot: null,
        role: isSuperAdmin ? "SUPER_ADMIN" : "UNASSIGNED",
        identityStatus: isSuperAdmin ? "SUPER_ADMIN" : "NEW_USER",
        onboardingStatus: isSuperAdmin ? "COMPLETED" : "PENDING_IDENTITY",
        orchestratorState: "READY",
        terminalError: undefined,
        invitation: null,
        permissions: [],
        lastResolvedAt: new Date().toISOString()
      };
      return fallbackSnapshot;
    });

    this.inFlightOrchestration.set(user.uid, orchestrationPromise);

    try {
      return await orchestrationPromise;
    } finally {
      this.inFlightOrchestration.delete(user.uid);
    }
  }

  private static async executeOrchestration(user: FirebaseUser): Promise<IdentitySnapshot> {
    const correlationId = `track_${Math.random().toString(36).substring(2, 11)}`;

    let snapshot: IdentitySnapshot = {
      user_uid: user.uid,
      email: user.email || "",
      displayName: user.displayName || "",
      photoURL: user.photoURL || "",
      employee: null,
      business: null,
      businessSnapshot: null,
      role: "UNASSIGNED",
      identityStatus: "NEW_USER",
      onboardingStatus: "PENDING_IDENTITY",
      orchestratorState: "AUTHENTICATED",
      invitation: null,
      permissions: [],
      lastResolvedAt: new Date().toISOString()
    };

    if (!auth.currentUser || auth.currentUser.uid !== user.uid) {
      console.log(`[Orchestrator][${correlationId}] Aborting orchestration: User not authenticated or mismatch`);
      return snapshot;
    }

    console.log(`[Orchestrator][${correlationId}] Starting orchestration for ${user.email}`);

    const startTime = performance.now();

    try {
      // 1. PHASE 1: FULLY PARALLEL RESOLUTION (Profile + Employee + Owner Biz + Invitations)
      snapshot.orchestratorState = "IDENTITY_RESOLUTION";
      const isSuperAdmin = isSuperAdminEmail(user.email);

      const profilePromise = this.resolveUserProfile(user, correlationId).catch(err => {
        console.warn(`[Orchestrator][${correlationId}] User profile fetch warning:`, err);
        return null;
      });

      const initialEmployeePromise = !isSuperAdmin
        ? this.resolveEmployee(user, null, correlationId).catch(err => {
            console.warn(`[Orchestrator][${correlationId}] resolveEmployee non-fatal warning:`, err);
            return null;
          })
        : Promise.resolve(null);

      const ownerBizPromise = user.uid
        ? Promise.all([
            resilientGetDocs(
              query(collection(db, "businesses"), where("ownerId", "==", user.uid), limit(1)),
              undefined,
              { timeoutMs: 3000, maxRetries: 1, fallbackToCache: true, throwOnNetworkFailure: false }
            ).catch(() => null),
            resilientGetDocs(
              query(collection(db, "businesses"), where("owner_id", "==", user.uid), limit(1)),
              undefined,
              { timeoutMs: 3000, maxRetries: 1, fallbackToCache: true, throwOnNetworkFailure: false }
            ).catch(() => null),
          ]).then(([snapCamel, snapSnake]) => {
            if (snapCamel && !snapCamel.empty) return snapCamel;
            if (snapSnake && !snapSnake.empty) return snapSnake;
            return null;
          })
        : Promise.resolve(null);

      const invitationPromise = this.resolveInvitation(user, correlationId).catch(err => {
        console.warn(`[Orchestrator][${correlationId}] resolveInvitation non-fatal warning:`, err);
        return null;
      });

      const pendingBizPromise = PendingBusinessRepository.getByOwnerUid(user.uid).catch(err => {
        console.warn(`[Orchestrator][${correlationId}] pendingBiz lookup non-fatal warning:`, err);
        return null;
      });

      const [userProfile, initialEmployee, snapBiz, resolvedInvitation, pendingBusiness] = await Promise.all([
        profilePromise,
        initialEmployeePromise,
        ownerBizPromise,
        invitationPromise,
        pendingBizPromise
      ]);

      if (!snapshot.displayName && userProfile) {
        const profileName = ((userProfile as any).displayName || userProfile.name || "").trim();
        if (profileName && profileName !== "User") {
          snapshot.displayName = profileName;
        }
      }

      let employee = initialEmployee;
      // If employee wasn't found by direct queries but profile has employeeId/employee_id, secondary quick direct check
      const profileEmpId = userProfile?.employeeId || userProfile?.employee_id;
      if (!employee && profileEmpId && !isSuperAdmin) {
        try {
          const empRef = doc(db, "employees", profileEmpId);
          const empSnap = await resilientGetDoc(empRef, { timeoutMs: 2500, maxRetries: 1, fallbackToCache: true, throwOnNetworkFailure: false });
          if (empSnap && empSnap.exists()) {
            employee = { id: empSnap.id, ...empSnap.data() } as Employee;
          }
        } catch (e) {
          console.warn(`[Orchestrator][${correlationId}] Secondary employee lookup by ID failed:`, e);
        }
      }

      // Determine target business ID across all parallel signals (supporting both camelCase & snake_case)
      let targetBusinessId = 
        employee?.businessId || 
        employee?.business_id || 
        userProfile?.businessId || 
        userProfile?.business_id;

      if (!targetBusinessId && snapBiz && !snapBiz.empty) {
        targetBusinessId = snapBiz.docs[0].id;
        console.debug(`[Orchestrator][${correlationId}] Target business ID found via owner query:`, targetBusinessId);
      }

      if (!targetBusinessId && resolvedInvitation) {
        targetBusinessId = resolvedInvitation.businessId || resolvedInvitation.business_id || "";
        console.debug(`[Orchestrator][${correlationId}] Target business ID found via invitation:`, targetBusinessId);
      }

      // 1b. Resolve authoritative active tenant membership (SSOT for tenant role, profile, version)
      let activeMembership: Record<string, any> | null = null;
      if (targetBusinessId && !isSuperAdmin) {
        try {
          const memRef = doc(db, "memberships", `${targetBusinessId}_${user.uid}`);
          const memSnap = await resilientGetDoc(memRef, {
            timeoutMs: 2500,
            maxRetries: 1,
            fallbackToCache: true,
            throwOnNetworkFailure: false
          });
          if (memSnap && memSnap.exists()) {
            const mData = memSnap.data() || {};
            if (String(mData.status || "ACTIVE").toUpperCase() === "ACTIVE") {
              activeMembership = { id: memSnap.id, ...mData };
            }
          }
        } catch (e) {
          console.warn(`[Orchestrator][${correlationId}] Membership lookup skipped:`, e);
        }
      }

      const membershipRole =
        activeMembership?.role && activeMembership.role !== "SUPER_ADMIN" && activeMembership.role !== "UNASSIGNED"
          ? activeMembership.role
          : null;

      const initialRole = isSuperAdmin
        ? "SUPER_ADMIN"
        : (membershipRole || employee?.role || userProfile?.role || "UNASSIGNED");

      // 2. PHASE 2: TENANT CONTEXT RESOLUTION
      const tenantResult = targetBusinessId
        ? await OptimizedResolver.resolveTenantParallel(targetBusinessId, initialRole, correlationId).catch(err => {
            console.warn(`[Orchestrator][${correlationId}] Tenant parallel resolution warning:`, err);
            return null;
          })
        : null;

      snapshot.invitation = resolvedInvitation;
      snapshot.pendingBusiness = pendingBusiness;
      snapshot.orchestratorState = "USER_RESOLVED";
      // Merge authoritative membership role/profile/version onto employee view when active membership exists
      if (employee && activeMembership) {
        const memProf =
          activeMembership.operational_profile !== undefined
            ? activeMembership.operational_profile
            : activeMembership.operationalProfile;
        snapshot.employee = {
          ...employee,
          ...(membershipRole ? { role: membershipRole } : {}),
          ...(activeMembership.branchId || activeMembership.branch_id
            ? {
                branchId: activeMembership.branchId || activeMembership.branch_id,
                branch_id: activeMembership.branch_id || activeMembership.branchId
              }
            : {}),
          ...(activeMembership.departmentId || activeMembership.department_id
            ? {
                departmentId: activeMembership.departmentId || activeMembership.department_id,
                department_id: activeMembership.department_id || activeMembership.departmentId
              }
            : {}),
          ...(memProf !== undefined
            ? {
                operational_profile: memProf || undefined,
                operationalProfile: memProf || undefined
              }
            : {}),
          ...(typeof activeMembership.identityVersion === "number"
            ? { identityVersion: activeMembership.identityVersion }
            : {}),
          ...(activeMembership.identitySyncState
            ? { identitySyncState: activeMembership.identitySyncState }
            : {})
        } as Employee;
      } else {
        snapshot.employee = employee;
      }

      if (tenantResult) {
        if (tenantResult.isNetworkError && !tenantResult.business && targetBusinessId) {
          console.error(`[Orchestrator][${correlationId}] Network failure while fetching tenant ${targetBusinessId}`);
          snapshot.orchestratorState = "ERROR";
          snapshot.terminalError = "NETWORK_OFFLINE";
          return snapshot;
        }

        snapshot.business = tenantResult.business;
        snapshot.businessSnapshot = tenantResult.businessSnapshot;
        snapshot.subscription =
          tenantResult.subscription ||
          (tenantResult.businessSnapshot as any)?.subscription ||
          (tenantResult.business as any)?.subscription ||
          null;
        snapshot.featureFlags =
          tenantResult.featureFlags ||
          (tenantResult.businessSnapshot as any)?.featureFlags ||
          null;
        snapshot.permissions = tenantResult.permissions || [];

        // 3. Non-blocking background reconciliation
        if (employee) {
          this.reconcileIdentityDocs(user.uid, userProfile, employee, correlationId).catch(err => {
            console.warn(`[Orchestrator][${correlationId}] Background reconciliation failed:`, err);
          });
        }
      }

      // 4. ROLE & PERMISSION RESOLUTION
      snapshot.orchestratorState = "ROLE_RESOLVED";
      const isSuperUser = isSuperAdmin || isSuperAdminEmail(user.email);
      const isActualOwner = snapshot.business?.ownerId === user.uid || snapshot.business?.owner_id === user.uid || (snapshot.business as any)?.ownerId === user.uid || (snapshot.business as any)?.owner_id === user.uid;
      
      // CRITICAL INVARIANT: SuperAdmin platform sovereignty ALWAYS takes precedence over tenant ownership.
      // A SuperAdmin who provisions or owns a tenant business remains SUPER_ADMIN.
      // For tenant members, active membership is the authoritative SSOT over employee/user mirrors.
      const safeProfileRole = userProfile?.role === "SUPER_ADMIN" ? "UNASSIGNED" : userProfile?.role;
      snapshot.role = isSuperUser
        ? "SUPER_ADMIN"
        : isActualOwner
          ? "OWNER"
          : (membershipRole || employee?.role || safeProfileRole || "UNASSIGNED");
      snapshot.identityVersion =
        Number(
          activeMembership?.identityVersion ??
            employee?.identityVersion ??
            (userProfile as any)?.identityVersion ??
            0
        ) || undefined;
      snapshot.identitySyncState =
        activeMembership?.identitySyncState ||
        employee?.identitySyncState ||
        (userProfile as any)?.identitySyncState ||
        undefined;
      
      const pendingRole = this.pendingRequestedRoles.get(user.uid);
      const cachedSnapshot = this.getCachedSnapshot(user.uid);
      const effectiveRequestedRole =
        pendingRole ||
        cachedSnapshot?.requested_role ||
        (userProfile as any)?.requested_role ||
        (userProfile as any)?.requestedRole;
      snapshot.requested_role = effectiveRequestedRole || (isSuperUser ? "SUPER_ADMIN" : (isActualOwner ? "OWNER" : snapshot.role));
      
      // Always recompute canonical role permissions when role changed relative to initialRole or permissions missing
      if (!snapshot.permissions || snapshot.permissions.length === 0 || snapshot.role !== initialRole) {
        snapshot.permissions = await PermissionRepository.getRolePermissions(snapshot.role, snapshot.business?.id);
      }
      
      // 5. ONBOARDING & IDENTITY STATUS RESOLUTION
      snapshot.orchestratorState = "ONBOARDING_RESOLVED";
      snapshot.onboardingStatus = this.determineOnboardingStatus(userProfile, employee, snapshot.business, resolvedInvitation, pendingBusiness);
      snapshot.identityStatus = this.determineIdentityStatus(userProfile, employee, snapshot.business, pendingBusiness);

      // 6. FINAL VALIDATION
      if (snapshot.onboardingStatus === "COMPLETED" && !snapshot.business && !isSuperAdmin) {
        snapshot.orchestratorState = "ERROR";
        snapshot.terminalError = "NO_BUSINESS";
      } else {
        snapshot.orchestratorState = "READY";
      }

      this.cacheSnapshot(user.uid, snapshot);
      const totalDuration = Math.round(performance.now() - startTime);
      console.log(`[Orchestrator][${correlationId}] Orchestration complete in ${totalDuration}ms. Diagnostic:`, {
        uid: user.uid,
        email: user.email,
        role: snapshot.role,
        requested_role: snapshot.requested_role,
        onboardingStatus: snapshot.onboardingStatus,
        identityStatus: snapshot.identityStatus,
        businessId: snapshot.business?.id || null,
        hasEmployee: Boolean(snapshot.employee),
        hasInvitation: Boolean(snapshot.invitation)
      });
      return snapshot;

    } catch (error: any) {
      console.error(`[Orchestrator][${correlationId}] CRITICAL FAILURE:`, error);
      snapshot.orchestratorState = "ERROR";
      snapshot.terminalError = isNetworkError(error) ? "NETWORK_OFFLINE" : "DATA_INCONSISTENCY";
      return snapshot;
    }
  }

  /**
   * Action: Create a new Enterprise Workspace
   */
  static async createBusiness(user: FirebaseUser, businessName: string, options: any = {}): Promise<{ businessId: string; employeeId: string }> {
    const correlationId = `create_biz_${Date.now()}`;
    
    // Invalidate in-flight and cache before provisioning
    this.inFlightOrchestration.delete(user.uid);
    this.pendingRequestedRoles.set(user.uid, "OWNER");
    try {
      sessionStorage.removeItem(`finops_identity_cache_${user.uid}`);
      localStorage.removeItem(`finops_identity_cache_${user.uid}`);
    } catch (e) {}

    const resolvedOwnerName = (
      options.personalName ||
      options.ownerName ||
      options.name ||
      user.displayName ||
      (user.email ? user.email.split("@")[0] : "") ||
      "Propriétaire"
    ).trim();

    const result = await WorkspaceProvisioningService.provision({
      uid: user.uid,
      email: user.email || "",
      name: resolvedOwnerName
    }, businessName, { ...options, correlationId });

    // Invalidate cache again to force fresh fetch on next resolve
    this.inFlightOrchestration.delete(user.uid);
    try {
      sessionStorage.removeItem(`finops_identity_cache_${user.uid}`);
      localStorage.removeItem(`finops_identity_cache_${user.uid}`);
    } catch (e) {}

    return result;
  }

  /**
   * Action: Accept an Invitation via Backend API (Backend Authority Only)
   */
  static async acceptInvitation(
    invitationId: string,
    user: FirebaseUser,
    options?: { token?: string }
  ): Promise<{
    success: true;
    alreadyAccepted?: boolean;
    inviteId?: string;
    businessId?: string;
    businessName?: string;
    role?: string;
    membershipId?: string;
    employeeId?: string;
  }> {
    const cleanInviteId = typeof invitationId === "string" ? invitationId.trim() : "";
    const cleanToken = typeof options?.token === "string" ? options.token.trim() : "";
    if (!cleanInviteId && !cleanToken) {
      throw new Error("MISSING_INVITE_ID: Identifiant d'invitation manquant.");
    }

    const correlationId = `accept_inv_${Date.now()}`;
    const safeLabel = cleanInviteId && !cleanInviteId.startsWith("tok_") ? cleanInviteId : "[token]";
    console.log(`[Orchestrator][${correlationId}] Accepting invitation ${safeLabel} via backend API`);

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), 15000);

    try {
      const idToken = await user.getIdToken();
      const response = await fetch("/api/invitations/accept", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${idToken}`
        },
        body: JSON.stringify({
          ...(cleanInviteId ? { inviteId: cleanInviteId } : {}),
          ...(cleanToken ? { token: cleanToken } : {}),
          user: {
            uid: user.uid,
            email: user.email,
            name: user.displayName || (user.email ? user.email.split("@")[0] : "Collaborateur")
          }
        }),
        signal: controller.signal
      });

      let payload: any = null;
      if (typeof (response as any)?.json === "function") {
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
      }

      if (!response.ok) {
        if (response.status === 502 && payload?.error === "CUSTOM_CLAIMS_SYNC_FAILED") {
          const recRes = await fetch("/api/invitations/reconcile-claims", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${idToken}`
            },
            body: JSON.stringify({ targetUid: user.uid, uid: user.uid }),
            signal: controller.signal
          });
          const recPayload = typeof (recRes as any)?.json === "function"
            ? await recRes.json().catch(() => null)
            : null;
          if (recRes.ok && recPayload?.success === true) {
            await user.getIdToken(true);
            this.inFlightOrchestration.delete(user.uid);
            this.invalidateCache(user.uid);
            if (recPayload.businessId) {
              OptimizedResolver.invalidateTenantCache(recPayload.businessId);
            }
            clearResilientCache();
            return {
              success: true,
              alreadyAccepted: true,
              inviteId: cleanInviteId,
              businessId: recPayload.businessId,
              role: recPayload.role
            };
          }
        }
        const errMessage =
          payload?.message ||
          payload?.error ||
          `HTTP_${response.status}: Échec de l'acceptation de l'invitation.`;
        throw new Error(errMessage);
      }

      if (!payload || payload.success !== true) {
        throw new Error(
          "MALFORMED_API_RESPONSE: Réponse serveur invalide lors de l'acceptation de l'invitation."
        );
      }

      // Force refresh of ID token to pull newly assigned Custom Claims (business_id, role)
      await user.getIdToken(true);

      // Invalidate all identity and profile/tenant caches to force fresh orchestration
      this.inFlightOrchestration.delete(user.uid);
      this.invalidateCache(user.uid);
      if (payload.businessId) {
        OptimizedResolver.invalidateTenantCache(payload.businessId);
      }
      clearResilientCache();
      console.log(`[Orchestrator][${correlationId}] Invitation ${safeLabel} accepted successfully via backend API.`);
      return payload;
    } catch (e: any) {
      const normalizedError =
        e?.name === "AbortError"
          ? new Error("REQUEST_TIMEOUT: Délai d'attente dépassé lors de la validation de l'invitation. Veuillez réessayer.")
          : e;
      console.error(`[Orchestrator][${correlationId}] Accept failed:`, normalizedError?.message || "unknown");
      throw normalizedError;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /**
   * Action: Reject an Invitation via Backend API (Backend Authority Only)
   */
  static async rejectInvitation(invitationId: string, user: FirebaseUser): Promise<void> {
    const cleanInviteId = typeof invitationId === "string" ? invitationId.trim() : "";
    if (!cleanInviteId) {
      throw new Error("MISSING_INVITE_ID: Identifiant d'invitation manquant.");
    }

    const correlationId = `reject_inv_${Date.now()}`;
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), 15000);

    try {
      const idToken = await user.getIdToken();
      const response = await fetch("/api/invitations/reject", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${idToken}`
        },
        body: JSON.stringify({
          inviteId: cleanInviteId,
          userId: user.uid
        }),
        signal: controller.signal
      });

      let payload: any = null;
      if (typeof (response as any)?.json === "function") {
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
      }

      if (!response.ok) {
        throw new Error(
          payload?.message ||
            payload?.error ||
            `HTTP_${response.status}: Échec du refus de l'invitation.`
        );
      }

      if (!payload || payload.success !== true) {
        throw new Error("MALFORMED_API_RESPONSE: Réponse serveur invalide lors du refus de l'invitation.");
      }

      this.inFlightOrchestration.delete(user.uid);
      this.invalidateCache(user.uid);
      clearResilientCache();
    } catch (e: any) {
      if (e?.name === "AbortError") {
        throw new Error("REQUEST_TIMEOUT: Délai d'attente dépassé lors du refus de l'invitation.");
      }
      console.error(`[Orchestrator][${correlationId}] Reject failed:`, e?.message || "unknown");
      throw e;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  private static async resolveUserProfile(user: FirebaseUser, correlationId: string): Promise<UserProfile | null> {
    const existingBootstrap = this.inFlightProfileBootstrap.get(user.uid);
    if (existingBootstrap) {
      return existingBootstrap;
    }

    const bootstrapPromise = (async (): Promise<UserProfile | null> => {
      const res = await OptimizedResolver.resolveUserProfileWithRetry(user.uid, correlationId);

      if (res.status === "RESOLVED") {
        return res.data;
      }

      if (res.status === "ERROR") {
        throw new FirestoreNetworkError(`Failed to fetch user profile: ${res.error}`, null, `users/${user.uid}`);
      }

      // Genuine NOT_FOUND (exists === false confirmed by Firestore):
      // Auto-create base profile for newly registered users.
      // Security invariant: never write role: "UNASSIGNED" or any privileged role for non-SuperAdmin users;
      // firestore.rules allow create restricts role to absent, 'EMPLOYEE', or ''.
      const isSuperAdmin = isSuperAdminEmail(user.email);
      const pendingName = this.pendingDisplayNames.get(user.uid);
      const resolvedName = (user.displayName || pendingName || "").trim() || "User";
      const nowIso = new Date().toISOString();
      const baseProfileData = cleanPayload({
        id: user.uid,
        email: user.email || "",
        name: resolvedName,
        ...(isSuperAdmin ? { role: "SUPER_ADMIN" as Role } : {}),
        accountStatus: isSuperAdmin ? "ACTIVE" : "NEW_USER",
        account_status: isSuperAdmin ? "ACTIVE" : "NEW_USER",
        onboardingComplete: isSuperAdmin,
        onboarding_completed: isSuperAdmin,
        updatedAt: nowIso,
        updated_at: nowIso
      });

      try {
        const userRef = doc(db, "users", user.uid);
        await withTimeout(setDoc(userRef, baseProfileData, { merge: true }), 5000, `setDoc(users/${user.uid})`);
        OptimizedResolver.setCachedProfile(user.uid, baseProfileData as UserProfile);
        invalidateResilientDoc(`users/${user.uid}`);
        console.log(`[Orchestrator][${correlationId}] Base profile created for genuine new user.`);
      } catch (e) {
        OptimizedResolver.invalidateProfileCache(user.uid);
        invalidateResilientDoc(`users/${user.uid}`);
        console.warn(`[Orchestrator][${correlationId}] Failed to create base profile (Permission/Timeout?):`, e);
      }

      return baseProfileData as UserProfile;
    })().finally(() => {
      this.inFlightProfileBootstrap.delete(user.uid);
    });

    this.inFlightProfileBootstrap.set(user.uid, bootstrapPromise);
    return bootstrapPromise;
  }

  private static async resolveEmployee(user: FirebaseUser, profile: UserProfile | null, correlationId: string): Promise<Employee | null> {
    // 0. Try by profile's employee_id (Most direct, fast, and robust path!)
    if (profile?.employee_id) {
      try {
        const empRef = doc(db, "employees", profile.employee_id);
        const empSnap = await resilientGetDoc(empRef, { timeoutMs: 2000, maxRetries: 1, fallbackToCache: true, throwOnNetworkFailure: false });
        if (empSnap && empSnap.exists()) {
          return { id: empSnap.id, ...empSnap.data() } as Employee;
        }
      } catch (e) {
        console.warn(`[Orchestrator][${correlationId}] Direct lookup of employee by ID failed:`, e);
      }
    }

    const isValidUserMatch = (docSnap: any) => {
      if (!docSnap) return false;
      const data = typeof docSnap.data === "function" ? docSnap.data() : docSnap;
      if (data.firebase_uid && data.firebase_uid !== user.uid) return false;
      if (data.uid && data.uid !== user.uid) return false;
      return true;
    };

    const fetchOpts = { timeoutMs: 2000, maxRetries: 1, fallbackToCache: true, throwOnNetworkFailure: false };

    // Tier 1: Query by firebase_uid (primary index)
    try {
      if (user.uid) {
        const snapUid = await resilientGetDocs(query(collection(db, "employees"), where("firebase_uid", "==", user.uid), limit(1)), undefined, fetchOpts);
        if (snapUid && !snapUid.empty && isValidUserMatch(snapUid.docs[0])) {
          return { id: snapUid.docs[0].id, ...snapUid.docs[0].data() } as Employee;
        }
      }
    } catch (e) {
      console.warn(`[Orchestrator][${correlationId}] Employee search by UID failed:`, e);
    }

    // Tier 2 & 3: Query by email ONLY when the authenticated user's email is verified
    // (UID-based lookups in Tier 0/1 always take priority and work seamlessly even during email reconnection)
    const userEmailLower = user.email ? user.email.toLowerCase().trim() : "";
    const isEmailVerified = user.emailVerified === true;
    if (userEmailLower && isEmailVerified) {
      try {
        const snapEmail = await resilientGetDocs(query(collection(db, "employees"), where("email", "==", userEmailLower), limit(1)), undefined, fetchOpts);
        if (snapEmail && !snapEmail.empty && isValidUserMatch(snapEmail.docs[0])) {
          return { id: snapEmail.docs[0].id, ...snapEmail.docs[0].data() } as Employee;
        }
      } catch (e) {
        console.warn(`[Orchestrator][${correlationId}] Employee search by email failed:`, e);
      }

      // Tier 3: Secondary normalizedEmail / email_history variations (verified email only)
      try {
        const profileEmailLower = profile?.email ? profile.email.toLowerCase().trim() : "";
        const queries: Promise<any>[] = [
          resilientGetDocs(query(collection(db, "employees"), where("normalizedEmail", "==", userEmailLower), limit(1)), undefined, fetchOpts).catch(() => null),
          resilientGetDocs(query(collection(db, "employees"), where("email_history", "array-contains", userEmailLower), limit(1)), undefined, fetchOpts).catch(() => null)
        ];
        if (profileEmailLower && profileEmailLower !== userEmailLower) {
          queries.push(resilientGetDocs(query(collection(db, "employees"), where("email", "==", profileEmailLower), limit(1)), undefined, fetchOpts).catch(() => null));
        }

        const results = await Promise.all(queries);
        for (const snap of results) {
          if (snap && !snap.empty && isValidUserMatch(snap.docs[0])) {
            return { id: snap.docs[0].id, ...snap.docs[0].data() } as Employee;
          }
        }
      } catch (e) {
        console.warn(`[Orchestrator][${correlationId}] Employee fallback search queries failed:`, e);
      }
    }

    return null;
  }

  /**
   * Tiered Resolution for Employee Invitations:
   * Only returns active, non-expired PENDING/SENT invitations whose email & UID binding match the user.
   */
  private static async resolveInvitation(
    user: FirebaseUser, 
    correlationId: string, 
    resolvedEmployee?: Employee | null,
    userProfile?: UserProfile | null
  ): Promise<any | null> {
    if (!user.uid && !user.email) return null;

    // If the user already has an ACTIVE employee record bound to this UID, never re-enter invitation onboarding
    if (
      resolvedEmployee &&
      resolvedEmployee.status === "ACTIVE" &&
      (resolvedEmployee.firebase_uid === user.uid || (resolvedEmployee as any).uid === user.uid)
    ) {
      return null;
    }

    const userEmailLower = user.email ? user.email.toLowerCase().trim() : "";
    const targetEmpId = resolvedEmployee?.id || userProfile?.employee_id || null;
    const validStatuses = ["SENT", "PENDING"];
    const fetchOpts = { timeoutMs: 2000, maxRetries: 1, fallbackToCache: true, throwOnNetworkFailure: false };

    const isMatchingActiveInvite = (inv: any): boolean => {
      if (!inv) return false;
      const status = String(inv.status || "").trim().toUpperCase();
      if (!validStatuses.includes(status)) return false;
      if (inv.expiresAt) {
        const expMs = Date.parse(String(inv.expiresAt));
        if (!Number.isNaN(expMs) && expMs < Date.now()) return false;
      }
      if (inv.firebase_uid && user.uid && inv.firebase_uid !== user.uid) return false;
      const invEmail = String(inv.normalizedEmail || inv.email || "").trim().toLowerCase();
      if (userEmailLower && invEmail && invEmail !== userEmailLower) return false;
      return true;
    };

    try {
      // Tier 1: Check by firebase_uid (UID-first)
      if (user.uid) {
        const snap = await resilientGetDocs(query(collection(db, "invitations"), where("firebase_uid", "==", user.uid), limit(5)), undefined, fetchOpts).catch(() => null);
        if (snap && !snap.empty) {
          const match = snap.docs.map(d => ({ id: d.id, ...d.data() })).find(isMatchingActiveInvite);
          if (match) {
            this.migrateInvitationIfNeeded(match.id, match, user, targetEmpId || match.employee_id, correlationId);
            return match;
          }
        }
      }

      // Tier 2: Check by employee_id if known
      if (targetEmpId) {
        const snap = await resilientGetDocs(query(collection(db, "invitations"), where("employee_id", "==", targetEmpId), limit(5)), undefined, fetchOpts).catch(() => null);
        if (snap && !snap.empty) {
          const match = snap.docs.map(d => ({ id: d.id, ...d.data() })).find(isMatchingActiveInvite);
          if (match) {
            this.migrateInvitationIfNeeded(match.id, match, user, targetEmpId, correlationId);
            return match;
          }
        }
      }

      // Tier 3: Check by exact normalizedEmail / email (never stale email_history)
      if (userEmailLower) {
        const [snapNorm, snapEmail] = await Promise.all([
          resilientGetDocs(query(collection(db, "invitations"), where("normalizedEmail", "==", userEmailLower), limit(5)), undefined, fetchOpts).catch(() => null),
          resilientGetDocs(query(collection(db, "invitations"), where("email", "==", userEmailLower), limit(5)), undefined, fetchOpts).catch(() => null)
        ]);
        const candidates = [
          ...(snapNorm?.docs || []).map(d => ({ id: d.id, ...d.data() })),
          ...(snapEmail?.docs || []).map(d => ({ id: d.id, ...d.data() }))
        ];
        const match = candidates.find(isMatchingActiveInvite);
        if (match) {
          this.migrateInvitationIfNeeded(match.id, match, user, targetEmpId || match.employee_id, correlationId);
          return match;
        }
      }
    } catch (e) {
      console.warn(`[Orchestrator][${correlationId}] Invitation resolution non-fatal warning:`, e);
    }

    return null;
  }

  /**
   * Read-only diagnostic check for invitation linkage. Client SDK must not mutate invitation/employee privilege fields.
   */
  private static async migrateInvitationIfNeeded(
    _invitationId: string,
    _existingInv: any,
    _user: FirebaseUser,
    _employeeId: string | null,
    _correlationId: string
  ) {
    // Intentionally a no-op on the client SDK: invitation & employee linkage mutations are server-authoritative.
    return;
  }

  private static async reconcileIdentityDocs(
    uid: string, 
    profile: UserProfile | null, 
    employee: Employee | null, 
    correlationId: string
  ) {
    if (!employee) return;
    const targetBizId = employee.businessId || (employee as any).business_id || profile?.businessId || profile?.business_id || "";
    const profileBizId = profile?.businessId || profile?.business_id || "";
    if (!profileBizId && targetBizId && auth.currentUser?.uid === uid) {
      // Request server-authoritative claims & profile reconciliation rather than attempting unauthorized client privilege writes
      try {
        const idToken = await auth.currentUser.getIdToken();
        await fetch("/api/invitations/reconcile-claims", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${idToken}`
          }
        });
      } catch (err) {
        console.warn(`[Orchestrator][${correlationId}] Server claims reconciliation skipped/deferred:`, err);
      }
    }
  }

  private static async resolveBusiness(businessId: string, correlationId: string): Promise<Business | null> {
    const bizRef = doc(db, "businesses", businessId);
    const snap = await resilientGetDoc(bizRef);
    return snap.exists() ? snap.data() as Business : null;
  }

  private static determineOnboardingStatus(
    profile: UserProfile | null, 
    employee: Employee | null, 
    business: Business | null,
    invitation: any | null,
    pendingBusiness?: PendingBusiness | null
  ): OnboardingStatus {
    const bizStatus = business?.status || profile?.businessStatus || (profile as any)?.business_status;
    const bizId = business?.id || profile?.businessId || profile?.business_id || employee?.businessId || employee?.business_id;

    console.debug("[Orchestrator] determineOnboardingStatus diagnostic:", {
      bizId,
      bizStatus,
      profileRole: profile?.role,
      profileAccountStatus: profile?.accountStatus || (profile as any)?.account_status,
      profileOnboarding: profile?.onboardingComplete || profile?.onboarding_completed,
      pendingBusinessStatus: pendingBusiness?.status,
      employeeStatus: employee?.status,
      invitationStatus: invitation?.status
    });

    // 0. Super Admin override - Super Admins are always COMPLETED
    if (isSuperAdminEmail((profile as any)?.email)) {
      return "COMPLETED";
    }

    // 1. Business Activation / Approval Check (SSOT Phase 2)
    if (bizStatus === "ACTIVE" || bizStatus === "APPROVED") {
      return "COMPLETED";
    }

    // 2. User waiting room checks
    const accStatus = profile?.accountStatus || (profile as any)?.account_status;
    if (accStatus === "PENDING_MEMBER" || accStatus === "PENDING_OWNER" || accStatus === "REJECTED") {
      return "WAITING";
    }

    if (pendingBusiness && (pendingBusiness.status === "PENDING" || pendingBusiness.status === "REJECTED")) {
      return "WAITING";
    }

    if (bizStatus === "PENDING" || bizStatus === "PENDING_APPROVAL") {
      return "WAITING";
    }
    
    // 3. Invitation Acceptance Blocking
    if (invitation && (invitation.status === "PENDING" || invitation.status === "SENT")) {
      return "JOINING";
    }

    // 4. Active Workspace Completed
    if (business || bizId) {
      if (profile?.onboardingComplete || profile?.onboarding_completed || employee || bizId) {
        return "COMPLETED";
      }
    }

    if (invitation) return "PENDING_IDENTITY"; 
    if (!bizId) return "PENDING_WORKSPACE";
    return "PENDING_ONBOARDING";
  }

  private static determineIdentityStatus(
    profile: UserProfile | null, 
    employee: Employee | null,
    business?: Business | null,
    pendingBusiness?: PendingBusiness | null
  ): IdentityStatus {
    const accStatus = profile?.accountStatus || (profile as any)?.account_status;

    if (isSuperAdminEmail((profile as any)?.email)) {
      return "SUPER_ADMIN";
    }

    const inactiveStatuses = new Set(["SUSPENDED", "DISABLED", "INACTIVE", "REVOKED", "BLOCKED", "TERMINATED"]);
    const normalizedAccStatus = String(accStatus || "").trim().toUpperCase();
    const normalizedProfileStatus = String((profile as any)?.status || "").trim().toUpperCase();
    const normalizedEmpStatus = String(employee?.status || "").trim().toUpperCase();
    if (
      inactiveStatuses.has(normalizedAccStatus) ||
      inactiveStatuses.has(normalizedProfileStatus) ||
      inactiveStatuses.has(normalizedEmpStatus)
    ) {
      return "SUSPENDED";
    }

    if (employee?.status === "INVITED" || accStatus === "INVITED") {
      return "INVITED";
    }

    const isBizActive = business?.status === "ACTIVE" || business?.status === "APPROVED";
    const isEmployeeActive = employee?.status === "ACTIVE";
    const isAccountActive = accStatus === "ACTIVE" || (profile as any)?.status === "ACTIVE";

    // Active status requires active employee contract or active account with an active business workspace
    if (isEmployeeActive || (isAccountActive && isBizActive)) {
      return "ACTIVE";
    }

    // Pending owners, pending members, or pending businesses are in INITIAL_IDENTITY
    if (
      accStatus === "PENDING_OWNER" || 
      accStatus === "PENDING_MEMBER" || 
      pendingBusiness?.status === "PENDING" || 
      business?.status === "PENDING" ||
      business?.status === "PENDING_APPROVAL"
    ) {
      return "INITIAL_IDENTITY";
    }

    const hasBiz = profile?.businessId || profile?.business_id || employee?.businessId || employee?.business_id;
    if (profile?.id && (hasBiz || (profile?.role && profile?.role !== "UNASSIGNED"))) {
      return "PROFILE_ONLY";
    }

    return "NEW_USER";
  }

  static async reconcileEmployee(employeeId: string, correlationId: string): Promise<boolean> {
    console.log(`[Orchestrator][${correlationId}] Manual reconcile for employee: ${employeeId}`);
    try {
      const empRef = doc(db, "employees", employeeId);
      const empSnap = await resilientGetDoc(empRef);
      if (!empSnap.exists()) return false;

      const employee = { id: empSnap.id, ...empSnap.data() } as Employee;
      
      if (employee.firebase_uid) {
        const userRef = doc(db, "users", employee.firebase_uid);
        const userSnap = await resilientGetDoc(userRef);
        if (userSnap.exists()) {
          const userProfile = userSnap.data() as UserProfile;
          await this.reconcileIdentityDocs(employee.firebase_uid, userProfile, employee, correlationId);
          return true;
        }
      }
      return false;
    } catch (e) {
      console.error(`[Orchestrator][${correlationId}] Manual reconcile failed:`, e);
      return false;
    }
  }
}

