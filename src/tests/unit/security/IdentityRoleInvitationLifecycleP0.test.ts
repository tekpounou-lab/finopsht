import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import {
  CANONICAL_ROLE_HIERARCHY,
  CANONICAL_ROLE_PERMISSIONS,
  canActorManageTargetIdentity,
  detectIdentityDivergences,
  getAssignableRolesForActor,
  getCanonicalRolePermissions,
  getCanonicalRoleRank,
  resolveTargetOperationalProfile
} from "../../../domains/rbac/identityLifecyclePolicy";
import { IdentityLifecycleAdminService } from "../../../services/identity/IdentityLifecycleAdminService";
import { InvitationService } from "../../../services/business/InvitationService";

const activeMockEnvRef: { current: { adminDb: any; adminAuth: any } | null } = vi.hoisted(() => ({
  current: null
}));

vi.mock("../../../lib/firebaseAdmin", () => ({
  getAdminApp: () => ({ name: "test-lifecycle-p0-app" }),
  getAdminFirestore: () => activeMockEnvRef.current!.adminDb,
  getAdminAuth: () => activeMockEnvRef.current!.adminAuth
}));

/**
 * In-memory Firestore & Firebase Auth test harness for P0 Identity, Role & Invitation Lifecycle tests.
 * Supports multi-collection transactions, fail-closed error injection, and zero real network/email calls.
 */
function createMockEnvironment() {
  const store = new Map<string, any>();
  const authUsers = new Map<string, any>();
  const claimsSet = new Map<string, any>();
  const spies = {
    updateUser: vi.fn(),
    createUser: vi.fn(),
    revokeRefreshTokens: vi.fn(),
    setCustomUserClaims: vi.fn()
  };
  const flags = {
    failAuthUpdateOnce: false,
    failClaimsOnce: false,
    failFirestoreWithCode: null as string | null
  };

  const normalizePath = (p: string) => p.replace(/^\/+|\/+$/g, "");

  const maybeThrowFirestoreError = () => {
    if (flags.failFirestoreWithCode) {
      const code = flags.failFirestoreWithCode;
      const err: any = new Error(
        code === "resource-exhausted"
          ? "Quota limit exceeded (RESOURCE_EXHAUSTED)"
          : "Missing or insufficient permissions (PERMISSION_DENIED)"
      );
      err.code = code;
      throw err;
    }
  };

  const makeDocRef = (rawPath: string) => {
    const cleanPath = normalizePath(rawPath);
    const id = cleanPath.split("/").pop() || "";
    return {
      id,
      path: cleanPath,
      get: async () => {
        maybeThrowFirestoreError();
        const data = store.get(cleanPath);
        return {
          exists: Boolean(data),
          id,
          data: () => (data ? structuredClone(data) : undefined)
        };
      },
      set: async (fields: any, opts?: any) => {
        maybeThrowFirestoreError();
        if (opts?.merge) {
          const current = store.get(cleanPath) || {};
          store.set(cleanPath, { ...current, ...structuredClone(fields) });
        } else {
          store.set(cleanPath, structuredClone(fields));
        }
      },
      update: async (fields: any) => {
        maybeThrowFirestoreError();
        const current = store.get(cleanPath) || {};
        store.set(cleanPath, { ...current, ...structuredClone(fields) });
      }
    };
  };

  const makeQuery = (colName: string, filters: Array<{ field: string; op: string; val: any }>) => {
    const runQuery = async () => {
      maybeThrowFirestoreError();
      const matches: any[] = [];
      store.forEach((v, k) => {
        if (!k.startsWith(`${colName}/`)) return;
        const ok = filters.every((f) => {
          if (f.op === "==") return v?.[f.field] === f.val;
          if (f.op === "in" && Array.isArray(f.val)) return f.val.includes(v?.[f.field]);
          return false;
        });
        if (ok) {
          matches.push({
            id: k.split("/").pop(),
            exists: true,
            ref: makeDocRef(k),
            data: () => structuredClone(v)
          });
        }
      });
      return { empty: matches.length === 0, docs: matches };
    };
    return {
      where: (field: string, op: string, val: any) =>
        makeQuery(colName, [...filters, { field, op, val }]),
      limit: () => ({ get: runQuery }),
      get: runQuery
    };
  };

  const adminDb = {
    doc: (pathStr: string) => makeDocRef(pathStr),
    collection: (colName: string) => ({
      where: (field: string, op: string, val: any) =>
        makeQuery(colName, [{ field, op, val }]),
      doc: (docId?: string) => {
        const resolvedId = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
        return makeDocRef(`${colName}/${resolvedId}`);
      },
      add: async (data: any) => {
        maybeThrowFirestoreError();
        const id = `auto_${Math.random().toString(36).slice(2, 10)}`;
        const ref = makeDocRef(`${colName}/${id}`);
        await ref.set(data);
        return ref;
      }
    }),
    runTransaction: async (cb: any) => {
      maybeThrowFirestoreError();
      const staged = new Map<string, any>();
      store.forEach((v, k) => staged.set(k, structuredClone(v)));
      const tx = {
        get: async (refOrQuery: any) => {
          maybeThrowFirestoreError();
          if (typeof refOrQuery?.get === "function" && !refOrQuery.path) {
            return refOrQuery.get();
          }
          const cleanPath = normalizePath(refOrQuery.path);
          const data = staged.get(cleanPath);
          return {
            exists: Boolean(data),
            id: cleanPath.split("/").pop(),
            data: () => (data ? structuredClone(data) : undefined)
          };
        },
        set: (ref: any, data: any, opts?: any) => {
          const cleanPath = normalizePath(ref.path);
          if (opts?.merge && staged.has(cleanPath)) {
            staged.set(cleanPath, { ...staged.get(cleanPath), ...structuredClone(data) });
          } else {
            staged.set(cleanPath, structuredClone(data));
          }
        },
        update: (ref: any, data: any) => {
          const cleanPath = normalizePath(ref.path);
          const prev = staged.get(cleanPath) || {};
          staged.set(cleanPath, { ...prev, ...structuredClone(data) });
        }
      };
      const result = await cb(tx);
      store.clear();
      staged.forEach((v, k) => store.set(k, v));
      return result;
    }
  };

  const adminAuth = {
    getUser: async (uid: string) => {
      const found = authUsers.get(uid);
      if (!found) {
        const err: any = new Error("User not found");
        err.code = "auth/user-not-found";
        throw err;
      }
      return structuredClone(found);
    },
    getUserByEmail: async (email: string) => {
      const clean = email.trim().toLowerCase();
      for (const u of authUsers.values()) {
        if (String(u.email || "").trim().toLowerCase() === clean) {
          return structuredClone(u);
        }
      }
      const err: any = new Error("User not found");
      err.code = "auth/user-not-found";
      throw err;
    },
    updateUser: async (uid: string, props: any) => {
      spies.updateUser(uid, props);
      if (flags.failAuthUpdateOnce) {
        flags.failAuthUpdateOnce = false;
        throw new Error("AUTH_BACKEND_TEMPORARILY_UNAVAILABLE");
      }
      const current = authUsers.get(uid);
      if (!current) {
        const err: any = new Error("User not found");
        err.code = "auth/user-not-found";
        throw err;
      }
      const updated = { ...current, ...props };
      authUsers.set(uid, updated);
      return structuredClone(updated);
    },
    createUser: spies.createUser,
    revokeRefreshTokens: async (uid: string) => {
      spies.revokeRefreshTokens(uid);
    },
    setCustomUserClaims: async (uid: string, claims: any) => {
      spies.setCustomUserClaims(uid, claims);
      if (flags.failClaimsOnce) {
        flags.failClaimsOnce = false;
        throw new Error("CUSTOM_CLAIMS_UNAVAILABLE");
      }
      const current = authUsers.get(uid);
      if (current) {
        authUsers.set(uid, { ...current, customClaims: structuredClone(claims) });
      }
      claimsSet.set(uid, structuredClone(claims));
    }
  };

  const seedOwnerAndBusiness = (bizId = "biz_1", ownerUid = "uid_owner") => {
    store.set(`businesses/${bizId}`, {
      id: bizId,
      name: "FinOps Test Corp",
      owner_id: ownerUid
    });
    store.set(`users/${ownerUid}`, {
      uid: ownerUid,
      email: "owner@finops.test",
      role: "OWNER",
      business_id: bizId,
      account_status: "ACTIVE"
    });
    store.set(`memberships/${bizId}_${ownerUid}`, {
      uid: ownerUid,
      business_id: bizId,
      role: "OWNER",
      status: "ACTIVE"
    });
    authUsers.set(ownerUid, {
      uid: ownerUid,
      email: "owner@finops.test",
      customClaims: { role: "OWNER", business_id: bizId }
    });
  };

  const seedManager = (bizId = "biz_1", managerUid = "uid_manager") => {
    store.set(`users/${managerUid}`, {
      uid: managerUid,
      email: "manager@finops.test",
      role: "MANAGER",
      business_id: bizId,
      account_status: "ACTIVE"
    });
    store.set(`memberships/${bizId}_${managerUid}`, {
      uid: managerUid,
      business_id: bizId,
      role: "MANAGER",
      status: "ACTIVE"
    });
    authUsers.set(managerUid, {
      uid: managerUid,
      email: "manager@finops.test",
      customClaims: { role: "MANAGER", business_id: bizId }
    });
  };

  return {
    store,
    authUsers,
    claimsSet,
    spies,
    flags,
    adminDb,
    adminAuth,
    seedOwnerAndBusiness,
    seedManager
  };
}

describe("FINOPS ERP — P0 Identity, Role & Invitation Lifecycle Consistency", () => {
  let env: ReturnType<typeof createMockEnvironment>;

  beforeEach(() => {
    env = createMockEnvironment();
    activeMockEnvRef.current = { adminDb: env.adminDb, adminAuth: env.adminAuth };
    env.seedOwnerAndBusiness("biz_1", "uid_owner");
    env.seedManager("biz_1", "uid_manager");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // GROUP A — EMAIL CHANGE LIFECYCLE
  // =========================================================================
  describe("Group A — Email Change", () => {
    it("A1: Pending user email change revokes old invitation, creates versioned v2 invitation with new email & current role, invalidates old token", async () => {
      env.store.set("employees/emp_1", {
        id: "emp_1",
        business_id: "biz_1",
        name: "Alice Teller",
        email: "old.alice@finops.test",
        normalizedEmail: "old.alice@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        operationalProfile: "teller",
        branchId: "br_1",
        departmentId: "dep_1",
        status: "INVITED",
        identityVersion: 1
      });
      env.store.set("invitations/inv_v1", {
        id: "inv_v1",
        business_id: "biz_1",
        employeeId: "emp_1",
        email: "old.alice@finops.test",
        normalizedEmail: "old.alice@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        branchId: "br_1",
        departmentId: "dep_1",
        status: "PENDING",
        token: "tok_old_secret_value",
        secure_token: "tok_old_secret_value",
        identityVersion: 1,
        invitationVersion: 1
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_1",
        businessId: "biz_1",
        newEmail: "new.alice@finops.test"
      });

      expect(res.success).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res.identityVersion).toBe(2);
      expect(res.identitySyncState).toBe("SYNCED");
      expect(res.revokedInvitationIds).toContain("inv_v1");
      expect(res.newInvitationId).toBeTruthy();
      expect(env.spies.createUser).not.toHaveBeenCalled();

      const oldInvite = env.store.get("invitations/inv_v1");
      expect(oldInvite.status).toBe("REVOKED");
      expect(oldInvite.token).toBeNull();
      expect(oldInvite.secure_token).toBeNull();
      expect(oldInvite.replacedByInvitationId).toBe(res.newInvitationId);

      const newInvite = env.store.get(`invitations/${res.newInvitationId}`);
      expect(newInvite.status).toBe("PENDING");
      expect(newInvite.email).toBe("new.alice@finops.test");
      expect(newInvite.role).toBe("JUNIOR_TELLER");
      expect(newInvite.operational_profile).toBe("teller");
      expect(newInvite.identityVersion).toBe(2);
      expect(newInvite.invitationVersion).toBe(2);
      expect(newInvite.replacesInvitationId).toBe("inv_v1");
      expect(newInvite.deliveryStatus).toBe("CREATED_IN_FIRESTORE");

      const updatedEmp = env.store.get("employees/emp_1");
      expect(updatedEmp.email).toBe("new.alice@finops.test");
      expect(updatedEmp.identityVersion).toBe(2);
      expect(updatedEmp.email_history).toEqual(
        expect.arrayContaining(["old.alice@finops.test", "new.alice@finops.test"])
      );
    });

    it("A2: Active user email change updates Firebase Auth preserving UID, revokes refresh tokens, and creates NO duplicate invitation", async () => {
      env.authUsers.set("uid_active_1", {
        uid: "uid_active_1",
        email: "active.old@finops.test",
        emailVerified: true,
        customClaims: { role: "MANAGER", business_id: "biz_1" }
      });
      env.store.set("users/uid_active_1", {
        uid: "uid_active_1",
        email: "active.old@finops.test",
        role: "MANAGER",
        business_id: "biz_1",
        employee_id: "emp_active_1",
        account_status: "ACTIVE",
        identityVersion: 1
      });
      env.store.set("memberships/biz_1_uid_active_1", {
        uid: "uid_active_1",
        business_id: "biz_1",
        email: "active.old@finops.test",
        role: "MANAGER",
        status: "ACTIVE",
        identityVersion: 1
      });
      env.store.set("employees/emp_active_1", {
        id: "emp_active_1",
        firebase_uid: "uid_active_1",
        business_id: "biz_1",
        email: "active.old@finops.test",
        role: "MANAGER",
        status: "ACTIVE",
        identityVersion: 1
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        targetUid: "uid_active_1",
        employeeId: "emp_active_1",
        businessId: "biz_1",
        newEmail: "active.new@finops.test"
      });

      expect(res.success).toBe(true);
      expect(res.targetUid).toBe("uid_active_1");
      expect(res.authSyncStatus).toBe("UPDATED");
      expect(res.newInvitationId).toBeNull();
      expect(res.invitationSyncStatus).toBe("NONE");
      expect(env.spies.createUser).not.toHaveBeenCalled();
      expect(env.spies.updateUser).toHaveBeenCalledWith("uid_active_1", {
        email: "active.new@finops.test",
        emailVerified: false
      });
      expect(env.spies.revokeRefreshTokens).toHaveBeenCalledWith("uid_active_1");
      expect(env.authUsers.get("uid_active_1").email).toBe("active.new@finops.test");
      expect(env.store.get("memberships/biz_1_uid_active_1").email).toBe("active.new@finops.test");
      expect(env.store.get("users/uid_active_1").email).toBe("active.new@finops.test");
      expect(env.store.get("employees/emp_active_1").email).toBe("active.new@finops.test");
    });

    it("A3: Rejects invalid email format (400) and duplicate email collision (409) without mutations", async () => {
      env.store.set("employees/emp_1", {
        id: "emp_1",
        business_id: "biz_1",
        email: "emp1@finops.test",
        role: "ACCOUNTANT",
        status: "ACTIVE"
      });
      env.store.set("employees/emp_2", {
        id: "emp_2",
        business_id: "biz_1",
        email: "taken@finops.test",
        role: "AUDITOR",
        status: "ACTIVE"
      });

      const invalidRes = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_1",
        businessId: "biz_1",
        newEmail: "not-an-email"
      });
      expect(invalidRes.success).toBe(false);
      expect(invalidRes.statusCode).toBe(400);
      expect(invalidRes.error).toBe("INVALID_EMAIL_FORMAT");

      const dupRes = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_1",
        businessId: "biz_1",
        newEmail: "taken@finops.test"
      });
      expect(dupRes.success).toBe(false);
      expect(dupRes.statusCode).toBe(409);
      expect(dupRes.error).toBe("EMAIL_ALREADY_IN_USE");
      expect(env.store.get("employees/emp_1").email).toBe("emp1@finops.test");
    });
  });

  // =========================================================================
  // GROUP B — ROLE CHANGE, OPERATIONAL PROFILE & TILL CLEANUP
  // =========================================================================
  describe("Group B — Role Change & Operational Profile / Till Cleanup", () => {
    it("B1: Pending user role change revokes old invitation and generates versioned invitation with new role & cleared profile", async () => {
      env.store.set("employees/emp_pending_role", {
        id: "emp_pending_role",
        business_id: "biz_1",
        name: "Bob Candidate",
        email: "bob@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "INVITED",
        identityVersion: 1
      });
      env.store.set("invitations/inv_bob_v1", {
        id: "inv_bob_v1",
        business_id: "biz_1",
        employeeId: "emp_pending_role",
        email: "bob@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "PENDING",
        token: "tok_bob_v1",
        identityVersion: 1
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_pending_role",
        businessId: "biz_1",
        newRole: "ACCOUNTANT"
      });

      expect(res.success).toBe(true);
      expect(res.newRole).toBe("ACCOUNTANT");
      expect(res.newOperationalProfile).toBeNull();
      expect(res.revokedInvitationIds).toContain("inv_bob_v1");
      expect(res.newInvitationId).toBeTruthy();

      const newInvite = env.store.get(`invitations/${res.newInvitationId}`);
      expect(newInvite.role).toBe("ACCOUNTANT");
      expect(newInvite.operational_profile).toBeNull();
      expect(newInvite.identityVersion).toBe(2);
      expect(newInvite.permissions).toEqual(getCanonicalRolePermissions("ACCOUNTANT"));
      expect(newInvite.permissions).not.toContain("cash.operate");
    });

    it("B2: Active TELLER -> ACCOUNTANT updates membership/users/employees/Claims, removes teller profile & cash.operate, deactivates cash_tills & locks preserving balance/history", async () => {
      env.authUsers.set("uid_teller", {
        uid: "uid_teller",
        email: "teller@finops.test",
        customClaims: {
          role: "JUNIOR_TELLER",
          operational_profile: "teller",
          business_id: "biz_1",
          identityVersion: 1
        }
      });
      env.store.set("users/uid_teller", {
        uid: "uid_teller",
        email: "teller@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        operationalProfile: "teller",
        business_id: "biz_1",
        employee_id: "emp_teller",
        account_status: "ACTIVE",
        permissions: getCanonicalRolePermissions("JUNIOR_TELLER"),
        identityVersion: 1
      });
      env.store.set("memberships/biz_1_uid_teller", {
        uid: "uid_teller",
        business_id: "biz_1",
        email: "teller@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        operationalProfile: "teller",
        status: "ACTIVE",
        permissions: getCanonicalRolePermissions("JUNIOR_TELLER"),
        identityVersion: 1
      });
      env.store.set("employees/emp_teller", {
        id: "emp_teller",
        firebase_uid: "uid_teller",
        business_id: "biz_1",
        email: "teller@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        operationalProfile: "teller",
        status: "ACTIVE",
        identityVersion: 1
      });
      env.store.set("cash_tills/till_1", {
        id: "till_1",
        name: "Guichet Principal 01",
        business_id: "biz_1",
        assigned_teller_id: "uid_teller",
        assigned_teller_name: "Teller One",
        status: "OPEN",
        balances: { HTG: 125000, USD: 500 }
      });
      env.store.set("till_assignment_locks/biz_1_uid_teller", {
        business_id: "biz_1",
        teller_id: "uid_teller",
        till_id: "till_1",
        active: true
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        targetUid: "uid_teller",
        employeeId: "emp_teller",
        businessId: "biz_1",
        newRole: "ACCOUNTANT"
      });

      expect(res.success).toBe(true);
      expect(res.newRole).toBe("ACCOUNTANT");
      expect(res.newOperationalProfile).toBeNull();
      expect(res.deactivatedTillIds).toContain("till_1");
      expect(res.openSessionWarnings?.length).toBeGreaterThan(0);

      // SSOT membership, user, employee, and claims all aligned with zero ghost teller profile or cash.operate permission
      const mem = env.store.get("memberships/biz_1_uid_teller");
      const user = env.store.get("users/uid_teller");
      const emp = env.store.get("employees/emp_teller");
      const claims = env.claimsSet.get("uid_teller");

      expect(mem.role).toBe("ACCOUNTANT");
      expect(mem.operational_profile).toBeNull();
      expect(mem.permissions).toEqual(getCanonicalRolePermissions("ACCOUNTANT"));
      expect(mem.permissions).not.toContain("cash.operate");
      expect(user.role).toBe("ACCOUNTANT");
      expect(user.operational_profile).toBeNull();
      expect(emp.role).toBe("ACCOUNTANT");
      expect(emp.operational_profile).toBeNull();
      expect(claims.role).toBe("ACCOUNTANT");
      expect(claims.operational_profile).toBeNull();
      expect(claims.identityVersion).toBe(2);

      // Till unassigned cleanly while preserving balances and audit history
      const till = env.store.get("cash_tills/till_1");
      expect(till.assigned_teller_id).toBeNull();
      expect(till.previous_teller_id).toBe("uid_teller");
      expect(till.deactivatedAssignmentReason).toBe("ROLE_CHANGED");
      expect(till.balances).toEqual({ HTG: 125000, USD: 500 });

      // Till assignment lock released
      const lock = env.store.get("till_assignment_locks/biz_1_uid_teller");
      expect(lock.till_id).toBeNull();
      expect(lock.active).toBe(false);
    });

    it("B3: Active EMPLOYEE(vendeur) -> JUNIOR_TELLER sets operational_profile='teller' and recomputes teller permissions", async () => {
      env.authUsers.set("uid_emp_comm", {
        uid: "uid_emp_comm",
        email: "vendeur@finops.test",
        customClaims: { role: "EMPLOYEE", operational_profile: "vendeur", business_id: "biz_1" }
      });
      env.store.set("users/uid_emp_comm", {
        uid: "uid_emp_comm",
        email: "vendeur@finops.test",
        role: "EMPLOYEE",
        operational_profile: "vendeur",
        business_id: "biz_1",
        employee_id: "emp_comm",
        account_status: "ACTIVE",
        identityVersion: 1
      });
      env.store.set("memberships/biz_1_uid_emp_comm", {
        uid: "uid_emp_comm",
        business_id: "biz_1",
        email: "vendeur@finops.test",
        role: "EMPLOYEE",
        operational_profile: "vendeur",
        status: "ACTIVE",
        identityVersion: 1
      });
      env.store.set("employees/emp_comm", {
        id: "emp_comm",
        firebase_uid: "uid_emp_comm",
        business_id: "biz_1",
        email: "vendeur@finops.test",
        role: "EMPLOYEE",
        operational_profile: "vendeur",
        status: "ACTIVE",
        identityVersion: 1
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_manager", role: "MANAGER", businessId: "biz_1" },
        targetUid: "uid_emp_comm",
        employeeId: "emp_comm",
        businessId: "biz_1",
        newRole: "JUNIOR_TELLER"
      });

      expect(res.success).toBe(true);
      expect(res.newRole).toBe("JUNIOR_TELLER");
      expect(res.newOperationalProfile).toBe("teller");
      expect(env.store.get("memberships/biz_1_uid_emp_comm").operational_profile).toBe("teller");
      expect(env.store.get("memberships/biz_1_uid_emp_comm").permissions).toContain("cash.operate");
      expect(env.claimsSet.get("uid_emp_comm").operational_profile).toBe("teller");
    });

    it("B4: OWNER can promote MANAGER -> OWNER cleanly", async () => {
      env.store.set("employees/emp_mgr", {
        id: "emp_mgr",
        firebase_uid: "uid_manager",
        business_id: "biz_1",
        email: "manager@finops.test",
        role: "MANAGER",
        status: "ACTIVE",
        identityVersion: 1
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        targetUid: "uid_manager",
        employeeId: "emp_mgr",
        businessId: "biz_1",
        newRole: "OWNER"
      });

      expect(res.success).toBe(true);
      expect(res.newRole).toBe("OWNER");
      expect(env.store.get("memberships/biz_1_uid_manager").role).toBe("OWNER");
      expect(env.store.get("memberships/biz_1_uid_manager").permissions).toContain("lock_payroll");
    });
  });

  // =========================================================================
  // GROUP C — SIMULTANEOUS EMAIL + ROLE CHANGE & IDEMPOTENT RETRY
  // =========================================================================
  describe("Group C — Simultaneous Email + Role Change", () => {
    it("C1: Single logical operation produces ONE versioned v2 invitation with BOTH new email AND new role", async () => {
      env.store.set("employees/emp_combo", {
        id: "emp_combo",
        business_id: "biz_1",
        name: "Claire Combo",
        email: "claire.v1@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        branchId: "br_1",
        departmentId: "dep_1",
        status: "INVITED",
        identityVersion: 1
      });
      env.store.set("invitations/inv_combo_v1", {
        id: "inv_combo_v1",
        business_id: "biz_1",
        employeeId: "emp_combo",
        email: "claire.v1@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        branchId: "br_1",
        departmentId: "dep_1",
        status: "PENDING",
        token: "tok_combo_v1",
        identityVersion: 1
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_combo",
        businessId: "biz_1",
        newEmail: "claire.manager@finops.test",
        newRole: "MANAGER",
        newBranchId: "br_2"
      });

      expect(res.success).toBe(true);
      expect(res.identityVersion).toBe(2);
      expect(res.oldEmail).toBe("claire.v1@finops.test");
      expect(res.newEmail).toBe("claire.manager@finops.test");
      expect(res.oldRole).toBe("JUNIOR_TELLER");
      expect(res.newRole).toBe("MANAGER");
      expect(res.newOperationalProfile).toBeNull();
      expect(res.branchId).toBe("br_2");
      expect(res.revokedInvitationIds).toEqual(["inv_combo_v1"]);
      expect(res.newInvitationId).toBeTruthy();

      // Verify exactly ONE active invitation exists for this employee
      const activeInvites = Array.from(env.store.entries())
        .filter(([k, v]) => k.startsWith("invitations/") && v.status === "PENDING")
        .map(([, v]) => v);
      expect(activeInvites).toHaveLength(1);
      expect(activeInvites[0].email).toBe("claire.manager@finops.test");
      expect(activeInvites[0].role).toBe("MANAGER");
      expect(activeInvites[0].operational_profile).toBeNull();
      expect(activeInvites[0].branchId).toBe("br_2");
      expect(activeInvites[0].identityVersion).toBe(2);
    });

    it("C2: Partial failure (Auth+Firestore ok, Custom Claims fail) marks REQUIRES_RECONCILIATION and idempotent retry recovers with zero duplicate invitations", async () => {
      env.authUsers.set("uid_partial", {
        uid: "uid_partial",
        email: "partial.old@finops.test",
        customClaims: { role: "JUNIOR_TELLER", business_id: "biz_1" }
      });
      env.store.set("users/uid_partial", {
        uid: "uid_partial",
        email: "partial.old@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        business_id: "biz_1",
        employee_id: "emp_partial",
        account_status: "PENDING",
        identityVersion: 1
      });
      env.store.set("memberships/biz_1_uid_partial", {
        uid: "uid_partial",
        business_id: "biz_1",
        email: "partial.old@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "PENDING",
        identityVersion: 1
      });
      env.store.set("employees/emp_partial", {
        id: "emp_partial",
        firebase_uid: "uid_partial",
        business_id: "biz_1",
        email: "partial.old@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "INVITED",
        identityVersion: 1
      });
      env.store.set("invitations/inv_partial_v1", {
        id: "inv_partial_v1",
        business_id: "biz_1",
        employeeId: "emp_partial",
        email: "partial.old@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "PENDING",
        token: "tok_partial_v1",
        identityVersion: 1
      });

      env.flags.failClaimsOnce = true;
      const firstAttempt = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        targetUid: "uid_partial",
        employeeId: "emp_partial",
        businessId: "biz_1",
        newEmail: "partial.new@finops.test",
        newRole: "ACCOUNTANT",
        operationId: "op_idempotent_123"
      });

      expect(firstAttempt.success).toBe(false);
      expect(firstAttempt.statusCode).toBe(502);
      expect(firstAttempt.error).toBe("PARTIAL_SYNC_FAILURE");
      expect(firstAttempt.requiresRetry).toBe(true);
      expect(firstAttempt.identitySyncState).toBe("REQUIRES_RECONCILIATION");
      expect(env.store.get("memberships/biz_1_uid_partial").identitySyncState).toBe(
        "REQUIRES_RECONCILIATION"
      );

      // Retry with same operationId -> succeeds without creating duplicate invitations!
      const retryAttempt = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        targetUid: "uid_partial",
        employeeId: "emp_partial",
        businessId: "biz_1",
        newEmail: "partial.new@finops.test",
        newRole: "ACCOUNTANT",
        operationId: "op_idempotent_123"
      });

      expect(retryAttempt.success).toBe(true);
      expect(retryAttempt.identitySyncState).toBe("SYNCED");
      expect(retryAttempt.claimsSyncStatus).toBe("SYNCED");
      expect(env.store.get("memberships/biz_1_uid_partial").identitySyncState).toBe("SYNCED");

      // Only 1 active PENDING invitation exists (no duplicate created on retry)
      const pendingInvites = Array.from(env.store.entries())
        .filter(([k, v]) => k.startsWith("invitations/") && v.status === "PENDING")
        .map(([, v]) => v);
      expect(pendingInvites).toHaveLength(1);
      expect(pendingInvites[0].email).toBe("partial.new@finops.test");
      expect(pendingInvites[0].role).toBe("ACCOUNTANT");
    });
  });

  // =========================================================================
  // GROUP D — VERSIONED INVITATIONS, ACCEPTANCE & HONEST DELIVERY STATUS
  // =========================================================================
  describe("Group D — Versioned Invitations & Honest Delivery", () => {
    it("D1: InvitationService.acceptInvitation rejects superseded invitation (409 INVITATION_SUPERSEDED) and revoked invitation (409 INVITATION_REVOKED)", async () => {
      env.store.set("employees/emp_ver", {
        id: "emp_ver",
        business_id: "biz_1",
        email: "user.ver@finops.test",
        role: "MANAGER",
        identityVersion: 3
      });
      env.store.set("invitations/inv_stale_v1", {
        id: "inv_stale_v1",
        business_id: "biz_1",
        employeeId: "emp_ver",
        email: "user.ver@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "PENDING",
        token: "tok_stale_v1",
        identityVersion: 1,
        expiresAt: new Date(Date.now() + 86400000).toISOString()
      });
      env.store.set("invitations/inv_revoked_v1", {
        id: "inv_revoked_v1",
        business_id: "biz_1",
        employeeId: "emp_ver",
        email: "user.ver@finops.test",
        role: "JUNIOR_TELLER",
        status: "REVOKED",
        token: "tok_revoked_v1",
        identityVersion: 1,
        expiresAt: new Date(Date.now() + 86400000).toISOString()
      });

      await expect(
        InvitationService.acceptInvitation("inv_stale_v1", {
          uid: "uid_ver",
          email: "user.ver@finops.test",
          name: "Version User",
          emailVerified: true
        })
      ).rejects.toThrow("INVITATION_SUPERSEDED");

      await expect(
        InvitationService.acceptInvitation("inv_revoked_v1", {
          uid: "uid_ver",
          email: "user.ver@finops.test",
          name: "Version User",
          emailVerified: true
        })
      ).rejects.toThrow("INVITATION_REVOKED");
    });

    it("D2: Valid versioned invitation acceptance applies new role, clears obsolete operational_profile, recomputes canonical permissions, never assigns UNASSIGNED, and is idempotent on double acceptance", async () => {
      env.authUsers.set("uid_accept_1", {
        uid: "uid_accept_1",
        email: "new.acc@finops.test"
      });
      env.store.set("users/uid_accept_1", {
        uid: "uid_accept_1",
        email: "new.acc@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        permissions: getCanonicalRolePermissions("JUNIOR_TELLER")
      });
      env.store.set("employees/emp_accept_1", {
        id: "emp_accept_1",
        business_id: "biz_1",
        email: "new.acc@finops.test",
        role: "ACCOUNTANT",
        operational_profile: null,
        identityVersion: 2
      });
      env.store.set("invitations/inv_acc_v2", {
        id: "inv_acc_v2",
        business_id: "biz_1",
        employeeId: "emp_accept_1",
        email: "new.acc@finops.test",
        role: "ACCOUNTANT",
        operational_profile: null,
        status: "PENDING",
        token: "tok_acc_v2",
        identityVersion: 2,
        expiresAt: new Date(Date.now() + 86400000).toISOString()
      });

      const first = await InvitationService.acceptInvitation("inv_acc_v2", {
        uid: "uid_accept_1",
        email: "new.acc@finops.test",
        name: "Accountant User",
        emailVerified: true
      });
      expect(first.success).toBe(true);
      expect(first.alreadyAccepted).toBe(false);
      expect(first.role).toBe("ACCOUNTANT");
      expect(first.role).not.toBe("UNASSIGNED");
      expect(env.store.get("memberships/biz_1_uid_accept_1").operational_profile).toBeNull();
      expect(env.store.get("memberships/biz_1_uid_accept_1").permissions).toEqual(
        getCanonicalRolePermissions("ACCOUNTANT")
      );
      expect(env.store.get("memberships/biz_1_uid_accept_1").permissions).not.toContain("cash.operate");
      expect(env.store.get("users/uid_accept_1").operational_profile).toBeNull();
      expect(env.store.get("users/uid_accept_1").identityVersion).toBe(2);
      expect(env.store.get("users/uid_accept_1").identitySyncState).toBe("SYNCED");

      // Double acceptance is idempotent
      const second = await InvitationService.acceptInvitation("inv_acc_v2", {
        uid: "uid_accept_1",
        email: "new.acc@finops.test",
        name: "Accountant User",
        emailVerified: true
      });
      expect(second.success).toBe(true);
      expect(second.alreadyAccepted).toBe(true);
    });

    it("D3: Honest deliveryStatus distinguishes CREATED_IN_FIRESTORE, SENT, and FAILED without losing persisted invitation", async () => {
      env.store.set("employees/emp_deliv", {
        id: "emp_deliv",
        business_id: "biz_1",
        name: "Delivery User",
        email: "deliv1@finops.test",
        role: "ACCOUNTANT",
        status: "INVITED",
        identityVersion: 1
      });
      env.store.set("invitations/inv_deliv_1", {
        id: "inv_deliv_1",
        business_id: "biz_1",
        employeeId: "emp_deliv",
        email: "deliv1@finops.test",
        role: "ACCOUNTANT",
        status: "PENDING",
        token: "tok_d1",
        identityVersion: 1
      });

      // Case 1: Real dispatcher reports SENT
      const sentRes = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_deliv",
        businessId: "biz_1",
        newEmail: "deliv2@finops.test",
        emailDispatcher: async () => ({ status: "SENT", provider: "resend", messageId: "msg_1" })
      });
      expect(sentRes.success).toBe(true);
      expect(sentRes.emailDeliveryStatus).toBe("SENT");
      expect(env.store.get(`invitations/${sentRes.newInvitationId}`).deliveryStatus).toBe("SENT");

      // Case 2: Dispatcher throws -> persisted invitation marked FAILED, never falsely SENT
      const failedMailRes = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_deliv",
        businessId: "biz_1",
        newEmail: "deliv3@finops.test",
        emailDispatcher: async () => {
          throw new Error("SMTP_PROVIDER_DOWN");
        }
      });
      expect(failedMailRes.success).toBe(true);
      expect(failedMailRes.emailDeliveryStatus).toBe("FAILED");
      expect(failedMailRes.emailDeliveryError).toContain("SMTP_PROVIDER_DOWN");
      const persistedFailedInvite = env.store.get(`invitations/${failedMailRes.newInvitationId}`);
      expect(persistedFailedInvite.status).toBe("PENDING");
      expect(persistedFailedInvite.deliveryStatus).toBe("FAILED");
    });
  });

  // =========================================================================
  // GROUP E — ACTIVE USER SSOT & AUTOMATIC RECONCILIATION
  // =========================================================================
  describe("Group E — Active User SSOT & Automatic Reconciliation", () => {
    it("E1: InvitationService.reconcileCustomClaims reads authoritative role/profile from memberships SSOT over stale users doc", async () => {
      env.authUsers.set("uid_ssot", {
        uid: "uid_ssot",
        email: "ssot@finops.test",
        customClaims: { role: "JUNIOR_TELLER", operational_profile: "teller", business_id: "biz_1" }
      });
      // Stale users doc still says JUNIOR_TELLER + teller
      env.store.set("users/uid_ssot", {
        uid: "uid_ssot",
        email: "ssot@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        business_id: "biz_1"
      });
      // Authoritative membership SSOT says MANAGER + null operational_profile
      env.store.set("memberships/biz_1_uid_ssot", {
        uid: "uid_ssot",
        business_id: "biz_1",
        email: "ssot@finops.test",
        role: "MANAGER",
        operational_profile: null,
        status: "ACTIVE",
        identityVersion: 4
      });

      const res = await InvitationService.reconcileCustomClaims("uid_ssot", {
        uid: "uid_ssot",
        isSuperAdmin: false
      });

      expect(res.success).toBe(true);
      expect(res.role).toBe("MANAGER");
      const updatedClaims = env.claimsSet.get("uid_ssot");
      expect(updatedClaims.role).toBe("MANAGER");
      expect(updatedClaims.operational_profile).toBeUndefined();
      expect(updatedClaims.identityVersion).toBe(4);
      expect(env.store.get("users/uid_ssot").role).toBe("MANAGER");
      expect(env.store.get("users/uid_ssot").operational_profile).toBeNull();
    });

    it("E2: reconcileUserIdentity detects and repairs multi-collection drift (email, role, operational_profile, stale invitation, ineligible till, claims)", async () => {
      env.authUsers.set("uid_drift", {
        uid: "uid_drift",
        email: "old.drift@finops.test",
        customClaims: { role: "JUNIOR_TELLER", operational_profile: "teller", business_id: "biz_1" }
      });
      // Authoritative membership SSOT: MANAGER, new.drift@finops.test, v3
      env.store.set("memberships/biz_1_uid_drift", {
        uid: "uid_drift",
        business_id: "biz_1",
        email: "new.drift@finops.test",
        normalizedEmail: "new.drift@finops.test",
        role: "MANAGER",
        operational_profile: null,
        branchId: "br_main",
        departmentId: "dep_ops",
        status: "ACTIVE",
        identityVersion: 3,
        identitySyncState: "REQUIRES_RECONCILIATION"
      });
      // Drifted users & employees docs + stale invitation + ineligible cash till
      env.store.set("users/uid_drift", {
        uid: "uid_drift",
        business_id: "biz_1",
        employee_id: "emp_drift",
        email: "old.drift@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        identityVersion: 1
      });
      env.store.set("employees/emp_drift", {
        id: "emp_drift",
        firebase_uid: "uid_drift",
        business_id: "biz_1",
        email: "old.drift@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        identityVersion: 1
      });
      env.store.set("invitations/inv_drift_stale", {
        id: "inv_drift_stale",
        business_id: "biz_1",
        employeeId: "emp_drift",
        email: "old.drift@finops.test",
        role: "JUNIOR_TELLER",
        status: "PENDING",
        token: "tok_drift_stale",
        identityVersion: 1
      });
      env.store.set("cash_tills/till_drift", {
        id: "till_drift",
        business_id: "biz_1",
        assigned_teller_id: "uid_drift",
        status: "CLOSED",
        balances: { HTG: 5000 }
      });

      const res = await IdentityLifecycleAdminService.reconcileUserIdentity({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        targetUid: "uid_drift",
        employeeId: "emp_drift",
        businessId: "biz_1"
      });

      expect(res.success).toBe(true);
      expect(res.identitySyncState).toBe("SYNCED");
      expect(res.detectedDivergences.length).toBeGreaterThanOrEqual(4);
      expect(res.revokedInvitationIds).toContain("inv_drift_stale");
      expect(res.deactivatedTillIds).toContain("till_drift");
      expect(res.claimsSynced).toBe(true);

      // Verify post-reconciliation state has ZERO remaining divergences
      const remaining = detectIdentityDivergences({
        authEmail: env.authUsers.get("uid_drift").email,
        authClaims: env.claimsSet.get("uid_drift"),
        userDoc: env.store.get("users/uid_drift"),
        employeeDoc: env.store.get("employees/emp_drift"),
        membershipDoc: env.store.get("memberships/biz_1_uid_drift"),
        pendingInvitations: [],
        assignedTills: []
      });
      expect(remaining).toHaveLength(0);
    });
  });

  // =========================================================================
  // GROUP F — RBAC SECURITY, HIERARCHY, OPERATIONAL PROFILES & TENANCY
  // =========================================================================
  describe("Group F — RBAC Security, Operational Profiles & Multi-Tenancy", () => {
    it("F1: Enforces exact FINOPS RBAC role hierarchy and canonical permission boundaries", () => {
      expect(getCanonicalRoleRank("OWNER")).toBeGreaterThan(getCanonicalRoleRank("MASTER_HEAD_TELLER"));
      expect(getCanonicalRoleRank("MASTER_HEAD_TELLER")).toBeGreaterThan(getCanonicalRoleRank("HEAD_TELLER"));
      expect(getCanonicalRoleRank("HEAD_TELLER")).toBeGreaterThan(getCanonicalRoleRank("MANAGER"));
      expect(getCanonicalRoleRank("MANAGER")).toBeGreaterThan(getCanonicalRoleRank("ACCOUNTANT"));
      expect(getCanonicalRoleRank("ACCOUNTANT")).toBeGreaterThan(getCanonicalRoleRank("SENIOR_TELLER"));
      expect(getCanonicalRoleRank("SENIOR_TELLER")).toBeGreaterThan(getCanonicalRoleRank("JUNIOR_TELLER"));
      expect(getCanonicalRoleRank("JUNIOR_TELLER")).toBeGreaterThan(getCanonicalRoleRank("AUDITOR"));

      // ACCOUNTANT & AUDITOR have ZERO cash write / admin permissions
      for (const role of ["ACCOUNTANT", "AUDITOR"] as const) {
        const perms = CANONICAL_ROLE_PERMISSIONS[role];
        expect(perms).not.toContain("cash.operate");
        expect(perms).not.toContain("cash.transfer");
        expect(perms).not.toContain("transfer.approve");
        expect(perms).not.toContain("manage_employees");
        expect(perms).not.toContain("manage_settings");
      }

      // MASTER_HEAD_TELLER & HEAD_TELLER NEVER receive transfer.approve
      expect(CANONICAL_ROLE_PERMISSIONS.MASTER_HEAD_TELLER).not.toContain("transfer.approve");
      expect(CANONICAL_ROLE_PERMISSIONS.HEAD_TELLER).not.toContain("transfer.approve");

      // Assignable roles for MANAGER exclude OWNER, ADMIN, MASTER_HEAD_TELLER, HEAD_TELLER, SUPER_ADMIN
      const managerRoles = getAssignableRolesForActor("MANAGER");
      expect(managerRoles).not.toContain("OWNER");
      expect(managerRoles).not.toContain("ADMIN");
      expect(managerRoles).not.toContain("MASTER_HEAD_TELLER");
      expect(managerRoles).not.toContain("HEAD_TELLER");
      expect(managerRoles).not.toContain("SUPER_ADMIN");
      expect(CANONICAL_ROLE_HIERARCHY.SUPER_ADMIN).toBeGreaterThan(CANONICAL_ROLE_HIERARCHY.OWNER);
    });

    it("F2: MANAGER is blocked from modifying or promoting to OWNER, ADMIN, MASTER_HEAD_TELLER, HEAD_TELLER, or SUPER_ADMIN", async () => {
      env.store.set("employees/emp_low", {
        id: "emp_low",
        business_id: "biz_1",
        email: "low@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "ACTIVE"
      });

      for (const forbiddenRole of ["OWNER", "ADMIN", "MASTER_HEAD_TELLER", "HEAD_TELLER", "SUPER_ADMIN"]) {
        const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
          adminDb: env.adminDb,
          adminAuth: env.adminAuth,
          actor: { uid: "uid_manager", role: "MANAGER", businessId: "biz_1" },
          employeeId: "emp_low",
          businessId: "biz_1",
          newRole: forbiddenRole
        });
        expect(res.success).toBe(false);
        expect(res.statusCode).toBe(403);
      }

      // MANAGER cannot touch an OWNER target
      const touchOwner = canActorManageTargetIdentity({
        actorRole: "MANAGER",
        targetCurrentRole: "OWNER",
        isEmailChange: true
      });
      expect(touchOwner.allowed).toBe(false);
      expect(touchOwner.statusCode).toBe(403);
    });

    it("F3: Operational profile strict policy rejects EMPLOYEE+teller, EMPLOYEE+missing, EMPLOYEE+retired, and OWNER/MANAGER/ACCOUNTANT+profile", () => {
      expect(
        resolveTargetOperationalProfile({
          targetRole: "EMPLOYEE",
          hasExplicitProfileInput: true,
          explicitRawProfile: "teller",
          roleChanged: true
        }).valid
      ).toBe(false);

      expect(
        resolveTargetOperationalProfile({
          targetRole: "EMPLOYEE",
          hasExplicitProfileInput: true,
          explicitRawProfile: "",
          roleChanged: true
        }).valid
      ).toBe(false);

      expect(
        resolveTargetOperationalProfile({
          targetRole: "EMPLOYEE",
          hasExplicitProfileInput: true,
          explicitRawProfile: "barber_only",
          roleChanged: true
        }).valid
      ).toBe(false);

      expect(
        resolveTargetOperationalProfile({
          targetRole: "ACCOUNTANT",
          hasExplicitProfileInput: true,
          explicitRawProfile: "teller",
          roleChanged: true
        }).valid
      ).toBe(false);

      const validVendeur = resolveTargetOperationalProfile({
        targetRole: "EMPLOYEE",
        hasExplicitProfileInput: true,
        explicitRawProfile: "vendeur",
        roleChanged: true
      });
      expect(validVendeur.valid).toBe(true);
      expect(validVendeur.normalizedProfile).toBe("vendeur");
    });

    it("F4: Cross-tenant identity modification is strictly blocked (403 FORBIDDEN_CROSS_TENANT_ACCESS)", async () => {
      env.store.set("businesses/biz_2", { id: "biz_2", name: "Other Tenant", owner_id: "uid_other_owner" });
      env.store.set("employees/emp_other_tenant", {
        id: "emp_other_tenant",
        business_id: "biz_2",
        email: "victim@other.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "ACTIVE"
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_other_tenant",
        businessId: "biz_2",
        newRole: "ACCOUNTANT"
      });

      expect(res.success).toBe(false);
      expect(res.statusCode).toBe(403);
      expect(res.error).toBe("FORBIDDEN_CROSS_TENANT_ACCESS");
      expect(env.store.get("employees/emp_other_tenant").role).toBe("JUNIOR_TELLER");
    });
  });

  // =========================================================================
  // GROUP G — RESILIENCE, FAIL-CLOSED ERRORS & FORENSIC TOKEN HYGIENE
  // =========================================================================
  describe("Group G — Resilience, Fail-Closed & Security Hygiene", () => {
    it("G1: Firestore quota exhaustion (resource-exhausted) and permission-denied fail closed (503) without corrupting data", async () => {
      env.store.set("employees/emp_resil", {
        id: "emp_resil",
        business_id: "biz_1",
        email: "resil@finops.test",
        role: "ACCOUNTANT",
        status: "ACTIVE"
      });

      env.flags.failFirestoreWithCode = "resource-exhausted";
      const quotaRes = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_resil",
        businessId: "biz_1",
        newEmail: "resil2@finops.test"
      });
      expect(quotaRes.success).toBe(false);
      expect(quotaRes.statusCode).toBe(503);
      expect(quotaRes.error).toBe("FIRESTORE_QUOTA_EXCEEDED");

      env.flags.failFirestoreWithCode = "permission-denied";
      const permRes = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_resil",
        businessId: "biz_1",
        newEmail: "resil2@finops.test"
      });
      expect(permRes.success).toBe(false);
      expect(permRes.statusCode).toBe(503);
      expect(permRes.error).toBe("FIRESTORE_PERMISSION_DENIED");
    });

    it("G2: Firebase Auth failure aborts BEFORE any Firestore writes (502 FIREBASE_AUTH_SYNC_FAILED)", async () => {
      env.authUsers.set("uid_auth_fail", {
        uid: "uid_auth_fail",
        email: "authfail.old@finops.test"
      });
      env.store.set("users/uid_auth_fail", {
        uid: "uid_auth_fail",
        email: "authfail.old@finops.test",
        role: "ACCOUNTANT",
        business_id: "biz_1",
        employee_id: "emp_auth_fail",
        account_status: "ACTIVE"
      });
      env.store.set("memberships/biz_1_uid_auth_fail", {
        uid: "uid_auth_fail",
        business_id: "biz_1",
        email: "authfail.old@finops.test",
        role: "ACCOUNTANT",
        status: "ACTIVE"
      });
      env.store.set("employees/emp_auth_fail", {
        id: "emp_auth_fail",
        firebase_uid: "uid_auth_fail",
        business_id: "biz_1",
        email: "authfail.old@finops.test",
        role: "ACCOUNTANT",
        status: "ACTIVE"
      });

      env.flags.failAuthUpdateOnce = true;
      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        targetUid: "uid_auth_fail",
        employeeId: "emp_auth_fail",
        businessId: "biz_1",
        newEmail: "authfail.new@finops.test",
        newRole: "MANAGER"
      });

      expect(res.success).toBe(false);
      expect(res.statusCode).toBe(502);
      expect(res.error).toBe("FIREBASE_AUTH_SYNC_FAILED");
      expect(res.firestoreSyncStatus).toBe("UNCHANGED");
      // Firestore untouched
      expect(env.store.get("memberships/biz_1_uid_auth_fail").email).toBe("authfail.old@finops.test");
      expect(env.store.get("memberships/biz_1_uid_auth_fail").role).toBe("ACCOUNTANT");
    });

    it("G3: Audit logs never leak plaintext invitation tokens and frontend routes role/identity changes through server endpoints", async () => {
      env.store.set("employees/emp_audit", {
        id: "emp_audit",
        business_id: "biz_1",
        email: "audit.old@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "INVITED",
        identityVersion: 1
      });
      env.store.set("invitations/inv_audit_1", {
        id: "inv_audit_1",
        business_id: "biz_1",
        employeeId: "emp_audit",
        email: "audit.old@finops.test",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "PENDING",
        token: "tok_super_secret_plaintext_12345",
        identityVersion: 1
      });

      const res = await IdentityLifecycleAdminService.changeUserIdentityAndRole({
        adminDb: env.adminDb,
        adminAuth: env.adminAuth,
        actor: { uid: "uid_owner", role: "OWNER", businessId: "biz_1" },
        employeeId: "emp_audit",
        businessId: "biz_1",
        newEmail: "audit.new@finops.test",
        newRole: "MANAGER"
      });
      expect(res.success).toBe(true);

      const newInviteToken = env.store.get(`invitations/${res.newInvitationId}`)?.token;
      expect(newInviteToken).toBeTruthy();

      const auditEntries = Array.from(env.store.entries())
        .filter(([k]) => k.startsWith("audit_logs/") || k.startsWith("forensic_logs/"))
        .map(([, v]) => JSON.stringify(v));
      expect(auditEntries.length).toBeGreaterThan(0);
      for (const serialized of auditEntries) {
        expect(serialized).not.toContain("tok_super_secret_plaintext_12345");
        expect(serialized).not.toContain(newInviteToken);
      }

      // Static wiring guards on frontend/repository entrypoints
      const root = process.cwd();
      const empRepoSrc = fs.readFileSync(
        path.join(root, "src/repositories/EmployeeRepository.ts"),
        "utf8"
      );
      const resolverSrc = fs.readFileSync(
        path.join(root, "src/services/auth/IdentityResolver.ts"),
        "utf8"
      );
      const sheetSrc = fs.readFileSync(
        path.join(root, "src/components/EmployeeTechnicalSheet.tsx"),
        "utf8"
      );
      expect(empRepoSrc).toContain("UserEmailSyncClient.changeUserIdentityAndRole");
      expect(resolverSrc).toContain("UserEmailSyncClient.changeUserIdentityAndRole");
      expect(sheetSrc).toContain("UserEmailSyncClient.reconcileUserIdentity");
    });
  });
});
