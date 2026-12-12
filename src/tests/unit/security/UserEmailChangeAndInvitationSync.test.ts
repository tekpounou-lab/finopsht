import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { AddressInfo } from "net";

const {
  mockFirestoreStore,
  mockAuthUsers,
  mockClaimsSet,
  verifyIdTokenSpy,
  updateUserSpy,
  createUserSpy,
  revokeRefreshTokensSpy,
  setCustomUserClaimsSpy,
  controlFlags
} = vi.hoisted(() => ({
  mockFirestoreStore: new Map<string, any>(),
  mockAuthUsers: new Map<string, any>(),
  mockClaimsSet: new Map<string, any>(),
  verifyIdTokenSpy: vi.fn(),
  updateUserSpy: vi.fn(),
  createUserSpy: vi.fn(),
  revokeRefreshTokensSpy: vi.fn(),
  setCustomUserClaimsSpy: vi.fn(),
  controlFlags: {
    failUpdateUserOnce: false,
    failClaimsOnce: false
  }
}));

vi.mock("../../../lib/firebaseAdmin", () => {
  const normalizePath = (p: string) => p.replace(/^\/+|\/+$/g, "");

  const makeDocRef = (rawPath: string) => {
    const cleanPath = normalizePath(rawPath);
    const id = cleanPath.split("/").pop() || "";
    return {
      id,
      path: cleanPath,
      get: async () => {
        const data = mockFirestoreStore.get(cleanPath);
        return {
          exists: Boolean(data),
          id,
          data: () => (data ? structuredClone(data) : undefined)
        };
      },
      set: async (fields: any, opts?: any) => {
        if (opts?.merge) {
          const current = mockFirestoreStore.get(cleanPath) || {};
          mockFirestoreStore.set(cleanPath, { ...current, ...structuredClone(fields) });
        } else {
          mockFirestoreStore.set(cleanPath, structuredClone(fields));
        }
      },
      update: async (fields: any) => {
        const current = mockFirestoreStore.get(cleanPath) || {};
        mockFirestoreStore.set(cleanPath, { ...current, ...structuredClone(fields) });
      }
    };
  };

  return {
    getAdminApp: () => ({ name: "test-email-sync-app" }),
    getAdminAuth: () => ({
      verifyIdToken: verifyIdTokenSpy,
      getUser: async (uid: string) => {
        const found = mockAuthUsers.get(uid);
        if (!found) {
          const err: any = new Error("There is no user record corresponding to the provided identifier.");
          err.code = "auth/user-not-found";
          throw err;
        }
        return structuredClone(found);
      },
      getUserByEmail: async (email: string) => {
        const clean = email.trim().toLowerCase();
        for (const u of mockAuthUsers.values()) {
          if (String(u.email || "").trim().toLowerCase() === clean) {
            return structuredClone(u);
          }
        }
        const err: any = new Error("No user record found for the provided email.");
        err.code = "auth/user-not-found";
        throw err;
      },
      updateUser: async (uid: string, props: any) => {
        updateUserSpy(uid, props);
        if (controlFlags.failUpdateUserOnce) {
          controlFlags.failUpdateUserOnce = false;
          throw new Error("AUTH_BACKEND_TRANSIENT_ERROR");
        }
        const current = mockAuthUsers.get(uid);
        if (!current) {
          const err: any = new Error("User not found");
          err.code = "auth/user-not-found";
          throw err;
        }
        const updated = { ...current, ...props };
        mockAuthUsers.set(uid, updated);
        return structuredClone(updated);
      },
      createUser: createUserSpy,
      revokeRefreshTokens: async (uid: string) => {
        revokeRefreshTokensSpy(uid);
      },
      setCustomUserClaims: async (uid: string, claims: any) => {
        setCustomUserClaimsSpy(uid, claims);
        if (controlFlags.failClaimsOnce) {
          controlFlags.failClaimsOnce = false;
          throw new Error("CLAIMS_BACKEND_UNAVAILABLE");
        }
        mockClaimsSet.set(uid, structuredClone(claims));
      }
    }),
    getAdminFirestore: () => ({
      doc: (pathStr: string) => makeDocRef(pathStr),
      collection: (colName: string) => ({
        where: (field: string, _op: string, val: any) => {
          const runQuery = async () => {
            const matches: any[] = [];
            mockFirestoreStore.forEach((v, k) => {
              if (k.startsWith(`${colName}/`) && v?.[field] === val) {
                matches.push({
                  id: k.split("/").pop(),
                  exists: true,
                  data: () => structuredClone(v)
                });
              }
            });
            return { empty: matches.length === 0, docs: matches };
          };
          return {
            get: runQuery,
            limit: () => ({ get: runQuery })
          };
        },
        doc: (docId?: string) => {
          const resolvedId = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
          return makeDocRef(`${colName}/${resolvedId}`);
        }
      }),
      runTransaction: async (cb: any) => {
        const staged = new Map<string, any>();
        mockFirestoreStore.forEach((v, k) => staged.set(k, structuredClone(v)));
        const tx = {
          get: async (ref: any) => {
            const cleanPath = normalizePath(ref.path);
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
        mockFirestoreStore.clear();
        staged.forEach((v, k) => mockFirestoreStore.set(k, v));
        return result;
      }
    })
  };
});

import { createApp } from "../../../../server";

const ROOT = process.cwd();

describe("FINOPS — EXISTING USER EMAIL CHANGE & INVITATION SYNC SUITE (16 Scenarios)", () => {
  let server: any;
  let port: number;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockFirestoreStore.clear();
    mockAuthUsers.clear();
    mockClaimsSet.clear();
    controlFlags.failUpdateUserOnce = false;
    controlFlags.failClaimsOnce = false;

    // Seed tokens for actors & recipients
    verifyIdTokenSpy.mockImplementation(async (token: string) => {
      switch (token) {
        case "tok_owner_acme":
          return {
            uid: "uid_owner_acme",
            email: "owner@acme.ht",
            email_verified: true,
            role: "OWNER",
            business_id: "biz_acme"
          };
        case "tok_manager_acme":
          return {
            uid: "uid_manager_acme",
            email: "manager@acme.ht",
            email_verified: true,
            role: "MANAGER",
            business_id: "biz_acme"
          };
        case "tok_employee_acme":
          return {
            uid: "uid_employee_acme",
            email: "junior@acme.ht",
            email_verified: true,
            role: "EMPLOYEE",
            business_id: "biz_acme"
          };
        case "tok_owner_beta":
          return {
            uid: "uid_owner_beta",
            email: "owner@beta.ht",
            email_verified: true,
            role: "OWNER",
            business_id: "biz_beta"
          };
        case "tok_legacy_new_verified":
          return {
            uid: "uid_legacy_1",
            email: "jean.nouveau@acme.ht",
            email_verified: true
          };
        case "tok_legacy_new_unverified":
          return {
            uid: "uid_legacy_1",
            email: "jean.nouveau@acme.ht",
            email_verified: false
          };
        case "tok_legacy_old_verified":
          return {
            uid: "uid_legacy_1",
            email: "jean.ancien@acme.ht",
            email_verified: true
          };
        case "tok_other_uid_same_email":
          return {
            uid: "uid_attacker_dup",
            email: "jean.nouveau@acme.ht",
            email_verified: true
          };
        default:
          throw new Error("Invalid token");
      }
    });

    // Seed businesses
    mockFirestoreStore.set("businesses/biz_acme", {
      id: "biz_acme",
      name: "Acme FinOps Haïti",
      owner_id: "uid_owner_acme",
      ownerId: "uid_owner_acme",
      status: "ACTIVE"
    });
    mockFirestoreStore.set("businesses/biz_beta", {
      id: "biz_beta",
      name: "Beta Corp",
      owner_id: "uid_owner_beta",
      ownerId: "uid_owner_beta",
      status: "ACTIVE"
    });

    // Seed actor profiles (required by authenticateToken strict Firestore check)
    mockFirestoreStore.set("users/uid_owner_acme", {
      id: "uid_owner_acme",
      uid: "uid_owner_acme",
      email: "owner@acme.ht",
      normalizedEmail: "owner@acme.ht",
      role: "OWNER",
      business_id: "biz_acme",
      businessId: "biz_acme",
      account_status: "ACTIVE"
    });
    mockFirestoreStore.set("users/uid_manager_acme", {
      id: "uid_manager_acme",
      uid: "uid_manager_acme",
      email: "manager@acme.ht",
      normalizedEmail: "manager@acme.ht",
      role: "MANAGER",
      business_id: "biz_acme",
      businessId: "biz_acme",
      account_status: "ACTIVE"
    });
    mockFirestoreStore.set("users/uid_employee_acme", {
      id: "uid_employee_acme",
      uid: "uid_employee_acme",
      email: "junior@acme.ht",
      normalizedEmail: "junior@acme.ht",
      role: "EMPLOYEE",
      business_id: "biz_acme",
      businessId: "biz_acme",
      account_status: "ACTIVE"
    });
    mockFirestoreStore.set("users/uid_owner_beta", {
      id: "uid_owner_beta",
      uid: "uid_owner_beta",
      email: "owner@beta.ht",
      normalizedEmail: "owner@beta.ht",
      role: "OWNER",
      business_id: "biz_beta",
      businessId: "biz_beta",
      account_status: "ACTIVE"
    });

    // Seed existing user uid_legacy_1 with PENDING invitation (not yet active)
    mockAuthUsers.set("uid_legacy_1", {
      uid: "uid_legacy_1",
      email: "jean.ancien@acme.ht",
      emailVerified: true,
      displayName: "Jean Ancien"
    });
    mockFirestoreStore.set("users/uid_legacy_1", {
      id: "uid_legacy_1",
      uid: "uid_legacy_1",
      email: "jean.ancien@acme.ht",
      normalizedEmail: "jean.ancien@acme.ht",
      name: "Jean Ancien",
      business_id: "biz_acme",
      businessId: "biz_acme",
      branchId: "branch_pap_01",
      branch_id: "branch_pap_01",
      departmentId: "dept_caisse_01",
      department_id: "dept_caisse_01",
      employee_id: "emp_legacy_1",
      employeeId: "emp_legacy_1",
      role: "SENIOR_TELLER",
      operational_profile: "teller",
      operationalProfile: "teller",
      permissions: ["CASH_OPEN", "CASH_TRANSFER"],
      account_status: "INVITED"
    });
    mockFirestoreStore.set("employees/emp_legacy_1", {
      id: "emp_legacy_1",
      firebase_uid: "uid_legacy_1",
      uid: "uid_legacy_1",
      business_id: "biz_acme",
      businessId: "biz_acme",
      branchId: "branch_pap_01",
      branch_id: "branch_pap_01",
      departmentId: "dept_caisse_01",
      department_id: "dept_caisse_01",
      email: "jean.ancien@acme.ht",
      normalizedEmail: "jean.ancien@acme.ht",
      name: "Jean Ancien",
      role: "SENIOR_TELLER",
      operational_profile: "teller",
      operationalProfile: "teller",
      permissions: ["CASH_OPEN", "CASH_TRANSFER"],
      status: "INVITED",
      isActive: false
    });
    mockFirestoreStore.set("invitations/inv_pending_old_1", {
      id: "inv_pending_old_1",
      token: "tok_old_secret_123456",
      business_id: "biz_acme",
      businessId: "biz_acme",
      businessName: "Acme FinOps Haïti",
      employeeId: "emp_legacy_1",
      employee_id: "emp_legacy_1",
      firebase_uid: "uid_legacy_1",
      email: "jean.ancien@acme.ht",
      normalizedEmail: "jean.ancien@acme.ht",
      name: "Jean Ancien",
      role: "SENIOR_TELLER",
      operational_profile: "teller",
      operationalProfile: "teller",
      branchId: "branch_pap_01",
      departmentId: "dept_caisse_01",
      permissions: ["CASH_OPEN", "CASH_TRANSFER"],
      senderId: "uid_owner_acme",
      senderName: "Owner Acme",
      senderRole: "OWNER",
      status: "PENDING",
      expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString()
    });

    // Seed another existing user uid_other_1 to test email uniqueness collision
    mockAuthUsers.set("uid_other_1", {
      uid: "uid_other_1",
      email: "deja.pris@acme.ht",
      emailVerified: true
    });
    mockFirestoreStore.set("users/uid_other_1", {
      id: "uid_other_1",
      uid: "uid_other_1",
      email: "deja.pris@acme.ht",
      normalizedEmail: "deja.pris@acme.ht",
      business_id: "biz_acme",
      role: "ACCOUNTANT"
    });

    // Seed ACTIVE existing user uid_active_1 with historical ACCEPTED + EXPIRED + REVOKED invitations
    mockAuthUsers.set("uid_active_1", {
      uid: "uid_active_1",
      email: "marie.active@acme.ht",
      emailVerified: true
    });
    mockFirestoreStore.set("users/uid_active_1", {
      id: "uid_active_1",
      uid: "uid_active_1",
      email: "marie.active@acme.ht",
      normalizedEmail: "marie.active@acme.ht",
      name: "Marie Active",
      business_id: "biz_acme",
      businessId: "biz_acme",
      branchId: "branch_cap_02",
      branch_id: "branch_cap_02",
      departmentId: "dept_compta_02",
      department_id: "dept_compta_02",
      employee_id: "emp_active_1",
      employeeId: "emp_active_1",
      role: "ACCOUNTANT",
      permissions: ["LEDGER_READ", "LEDGER_POST"],
      account_status: "ACTIVE",
      onboarding_completed: true
    });
    mockFirestoreStore.set("employees/emp_active_1", {
      id: "emp_active_1",
      firebase_uid: "uid_active_1",
      uid: "uid_active_1",
      business_id: "biz_acme",
      businessId: "biz_acme",
      branchId: "branch_cap_02",
      branch_id: "branch_cap_02",
      departmentId: "dept_compta_02",
      department_id: "dept_compta_02",
      email: "marie.active@acme.ht",
      normalizedEmail: "marie.active@acme.ht",
      name: "Marie Active",
      role: "ACCOUNTANT",
      permissions: ["LEDGER_READ", "LEDGER_POST"],
      status: "ACTIVE",
      isActive: true
    });
    mockFirestoreStore.set("memberships/biz_acme_uid_active_1", {
      id: "biz_acme_uid_active_1",
      uid: "uid_active_1",
      email: "marie.active@acme.ht",
      normalizedEmail: "marie.active@acme.ht",
      business_id: "biz_acme",
      businessId: "biz_acme",
      branchId: "branch_cap_02",
      branch_id: "branch_cap_02",
      departmentId: "dept_compta_02",
      department_id: "dept_compta_02",
      employee_id: "emp_active_1",
      employeeId: "emp_active_1",
      role: "ACCOUNTANT",
      permissions: ["LEDGER_READ", "LEDGER_POST"],
      status: "ACTIVE"
    });
    mockFirestoreStore.set("invitations/inv_accepted_hist_1", {
      id: "inv_accepted_hist_1",
      token: "tok_hist_accepted_secret",
      business_id: "biz_acme",
      businessId: "biz_acme",
      employeeId: "emp_active_1",
      firebase_uid: "uid_active_1",
      email: "marie.active@acme.ht",
      normalizedEmail: "marie.active@acme.ht",
      role: "ACCOUNTANT",
      status: "ACCEPTED",
      acceptedByUid: "uid_active_1",
      acceptedAt: "2026-01-15T10:00:00.000Z"
    });
    mockFirestoreStore.set("invitations/inv_expired_hist_1", {
      id: "inv_expired_hist_1",
      token: "tok_hist_expired_secret",
      business_id: "biz_acme",
      businessId: "biz_acme",
      employeeId: "emp_active_1",
      email: "marie.active@acme.ht",
      normalizedEmail: "marie.active@acme.ht",
      role: "ACCOUNTANT",
      status: "EXPIRED",
      expiresAt: "2025-12-01T00:00:00.000Z"
    });
    mockFirestoreStore.set("invitations/inv_revoked_hist_1", {
      id: "inv_revoked_hist_1",
      token: "tok_hist_revoked_secret",
      business_id: "biz_acme",
      businessId: "biz_acme",
      employeeId: "emp_active_1",
      email: "marie.active@acme.ht",
      normalizedEmail: "marie.active@acme.ht",
      role: "ACCOUNTANT",
      status: "REVOKED"
    });

    const app = await createApp();
    server = app.listen(0);
    port = (server.address() as AddressInfo).port;
  });

  afterEach(() => {
    if (server) {
      server.close();
      server = null;
    }
  });

  it("1 & 3. OWNER email change normalizes email, updates Firebase Auth (emailVerified: false), preserves UID & accesses, invalidates old PENDING invite and creates replacement invite with new secure token", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        employeeId: "emp_legacy_1",
        newEmail: "  Jean.Nouveau@ACME.HT  "
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.targetUid).toBe("uid_legacy_1");
    expect(body.oldEmail).toBe("jean.ancien@acme.ht");
    expect(body.newEmail).toBe("jean.nouveau@acme.ht");
    expect(body.authSyncStatus).toBe("SYNCED");
    expect(body.firestoreSyncStatus).toBe("SYNCED");
    expect(body.claimsSyncStatus).toBe("SYNCED");
    expect(body.invitationSyncAction).toBe("REPLACED_PENDING_INVITATIONS");
    expect(body.revokedInvitationIds).toEqual(["inv_pending_old_1"]);
    expect(body.createdInvitationId).toMatch(/^inv_[a-f0-9]{16}$/);
    expect(body.requiresEmailVerification).toBe(true);

    // Firebase Auth updated in-place with emailVerified: false (NEVER arbitrarily true, NEVER createUser)
    expect(createUserSpy).not.toHaveBeenCalled();
    expect(updateUserSpy).toHaveBeenCalledWith("uid_legacy_1", {
      email: "jean.nouveau@acme.ht",
      emailVerified: false
    });
    expect(revokeRefreshTokensSpy).toHaveBeenCalledWith("uid_legacy_1");
    expect(mockAuthUsers.get("uid_legacy_1").email).toBe("jean.nouveau@acme.ht");
    expect(mockAuthUsers.get("uid_legacy_1").emailVerified).toBe(false);

    // Firestore user & employee preserved UID, branch, department, role, operational_profile, permissions
    const updatedUser = mockFirestoreStore.get("users/uid_legacy_1");
    expect(updatedUser.uid).toBe("uid_legacy_1");
    expect(updatedUser.email).toBe("jean.nouveau@acme.ht");
    expect(updatedUser.normalizedEmail).toBe("jean.nouveau@acme.ht");
    expect(updatedUser.emailVerified).toBe(false);
    expect(updatedUser.branchId).toBe("branch_pap_01");
    expect(updatedUser.departmentId).toBe("dept_caisse_01");
    expect(updatedUser.role).toBe("SENIOR_TELLER");
    expect(updatedUser.operational_profile).toBe("teller");
    expect(updatedUser.permissions).toEqual(["CASH_OPEN", "CASH_TRANSFER"]);

    const updatedEmp = mockFirestoreStore.get("employees/emp_legacy_1");
    expect(updatedEmp.firebase_uid).toBe("uid_legacy_1");
    expect(updatedEmp.email).toBe("jean.nouveau@acme.ht");
    expect(updatedEmp.email_history).toEqual(
      expect.arrayContaining(["jean.ancien@acme.ht", "jean.nouveau@acme.ht"])
    );

    // Old PENDING invitation revoked and linked to replacement
    const oldInv = mockFirestoreStore.get("invitations/inv_pending_old_1");
    expect(oldInv.status).toBe("REVOKED");
    expect(oldInv.revokedReason).toBe("EMAIL_CHANGED");
    expect(oldInv.supersededByInvitationId).toBe(body.createdInvitationId);

    // New replacement invitation has fresh cryptographic token and preserves full organizational scope
    const newInv = mockFirestoreStore.get(`invitations/${body.createdInvitationId}`);
    expect(newInv.status).toBe("PENDING");
    expect(newInv.email).toBe("jean.nouveau@acme.ht");
    expect(newInv.normalizedEmail).toBe("jean.nouveau@acme.ht");
    expect(newInv.token).toMatch(/^tok_[a-f0-9]{48}$/);
    expect(newInv.token).not.toBe("tok_old_secret_123456");
    expect(newInv.business_id).toBe("biz_acme");
    expect(newInv.role).toBe("SENIOR_TELLER");
    expect(newInv.branchId).toBe("branch_pap_01");
    expect(newInv.departmentId).toBe("dept_caisse_01");
    expect(newInv.operational_profile).toBe("teller");
    expect(newInv.permissions).toEqual(["CASH_OPEN", "CASH_TRANSFER"]);
    expect(newInv.firebase_uid).toBe("uid_legacy_1");
    expect(newInv.employeeId).toBe("emp_legacy_1");
  });

  it("2. Rejects invalid email format (400) and email collision with another UID (409) with zero mutations", async () => {
    const invalidRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "not-an-email"
      })
    });
    expect(invalidRes.status).toBe(400);
    expect((await invalidRes.json()).error).toBe("INVALID_EMAIL_FORMAT");

    const collisionRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "DEJA.PRIS@ACME.HT"
      })
    });
    expect(collisionRes.status).toBe(409);
    expect((await collisionRes.json()).error).toBe("EMAIL_ALREADY_IN_USE");
    expect(updateUserSpy).not.toHaveBeenCalled();
    expect(mockFirestoreStore.get("invitations/inv_pending_old_1").status).toBe("PENDING");
  });

  it("4 & 5 & 11. Old invalidated invitation link is rejected (409 INVITATION_REVOKED), while new invitation accepts cleanly with verified email, same UID, claims, and non-UNASSIGNED role", async () => {
    const changeRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.nouveau@acme.ht"
      })
    });
    const changeBody = await changeRes.json();
    const newInviteDoc = mockFirestoreStore.get(`invitations/${changeBody.createdInvitationId}`);

    // Old token lookup -> 409 INVITATION_ALREADY_CONSUMED
    const oldLookup = await fetch(`http://127.0.0.1:${port}/api/invitations/lookup?token=tok_old_secret_123456`);
    expect(oldLookup.status).toBe(409);

    // Old token acceptance -> 409 INVITATION_REVOKED
    const oldAccept = await fetch(`http://127.0.0.1:${port}/api/invitations/accept`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_legacy_old_verified"
      },
      body: JSON.stringify({ inviteId: "tok_old_secret_123456" })
    });
    expect(oldAccept.status).toBe(409);
    expect((await oldAccept.json()).error).toBe("INVITATION_REVOKED");

    // New token acceptance with verified email & same UID -> 200 OK
    const newAccept = await fetch(`http://127.0.0.1:${port}/api/invitations/accept`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_legacy_new_verified"
      },
      body: JSON.stringify({ inviteId: newInviteDoc.token })
    });
    expect(newAccept.status).toBe(200);
    const acceptBody = await newAccept.json();
    expect(acceptBody.success).toBe(true);
    expect(acceptBody.role).toBe("SENIOR_TELLER");
    expect(acceptBody.role).not.toBe("UNASSIGNED");
    expect(acceptBody.employeeId).toBe("emp_legacy_1");
    expect(acceptBody.membershipId).toBe("biz_acme_uid_legacy_1");

    // Verify membership, user, employee & custom claims all preserved branch/dept/permissions/UID
    const mem = mockFirestoreStore.get("memberships/biz_acme_uid_legacy_1");
    expect(mem.status).toBe("ACTIVE");
    expect(mem.uid).toBe("uid_legacy_1");
    expect(mem.email).toBe("jean.nouveau@acme.ht");
    expect(mem.branchId).toBe("branch_pap_01");
    expect(mem.departmentId).toBe("dept_caisse_01");
    expect(mem.permissions).toEqual(["CASH_OPEN", "CASH_TRANSFER"]);

    const user = mockFirestoreStore.get("users/uid_legacy_1");
    expect(user.role).toBe("SENIOR_TELLER");
    expect(user.account_status).toBe("ACTIVE");
    expect(user.onboarding_completed).toBe(true);
    expect(user.emailVerified).toBe(true);
    expect(user.pendingEmailReconnect).toBe(false);

    expect(mockClaimsSet.get("uid_legacy_1")).toEqual({
      business_id: "biz_acme",
      businessId: "biz_acme",
      role: "SENIOR_TELLER",
      branch_id: "branch_pap_01",
      branchId: "branch_pap_01"
    });
  });

  it("6 & 7. Preserves historical ACCEPTED, EXPIRED, and REVOKED invitations untouched and does NOT create an unnecessary new invitation for an already ACTIVE user", async () => {
    const beforeAccepted = structuredClone(mockFirestoreStore.get("invitations/inv_accepted_hist_1"));
    const beforeExpired = structuredClone(mockFirestoreStore.get("invitations/inv_expired_hist_1"));
    const beforeRevoked = structuredClone(mockFirestoreStore.get("invitations/inv_revoked_hist_1"));

    const res = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_active_1",
        newEmail: "marie.nouvelle@acme.ht"
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.invitationSyncAction).toBe("ACTIVE_ACCESS_PRESERVED_NO_NEW_INVITE");
    expect(body.createdInvitationId).toBeNull();
    expect(body.revokedInvitationIds).toEqual([]);
    expect(body.preservedAcceptedInvitationCount).toBe(1);
    expect(body.untouchedHistoricalInvitationCount).toBe(2);
    expect(body.reconnectionRequired).toBe(true);
    expect(body.requiresEmailVerification).toBe(true);

    // Historical invitations 100% untouched (never rewritten, never auto-reactivated)
    expect(mockFirestoreStore.get("invitations/inv_accepted_hist_1")).toEqual(beforeAccepted);
    expect(mockFirestoreStore.get("invitations/inv_expired_hist_1")).toEqual(beforeExpired);
    expect(mockFirestoreStore.get("invitations/inv_revoked_hist_1")).toEqual(beforeRevoked);

    // Active membership, UID, branch, department, role & permissions preserved
    const mem = mockFirestoreStore.get("memberships/biz_acme_uid_active_1");
    expect(mem.status).toBe("ACTIVE");
    expect(mem.uid).toBe("uid_active_1");
    expect(mem.email).toBe("marie.nouvelle@acme.ht");
    expect(mem.role).toBe("ACCOUNTANT");
    expect(mem.branchId).toBe("branch_cap_02");
    expect(mem.departmentId).toBe("dept_compta_02");
    expect(mem.permissions).toEqual(["LEDGER_READ", "LEDGER_POST"]);
  });

  it("8. Rejects invitation acceptance when email is unverified (403 EMAIL_VERIFICATION_REQUIRED), mismatched email (403), or mismatched bound UID (403 INVITATION_UID_MISMATCH)", async () => {
    const changeRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.nouveau@acme.ht"
      })
    });
    const { createdInvitationId } = await changeRes.json();

    // Unverified email rejected
    const unverifiedRes = await fetch(`http://127.0.0.1:${port}/api/invitations/accept`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_legacy_new_unverified"
      },
      body: JSON.stringify({ inviteId: createdInvitationId })
    });
    expect(unverifiedRes.status).toBe(403);
    expect((await unverifiedRes.json()).error).toBe("EMAIL_VERIFICATION_REQUIRED");

    // Different email rejected
    const wrongEmailRes = await fetch(`http://127.0.0.1:${port}/api/invitations/accept`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_legacy_old_verified"
      },
      body: JSON.stringify({ inviteId: createdInvitationId })
    });
    expect(wrongEmailRes.status).toBe(403);
    expect((await wrongEmailRes.json()).error).toBe("INVITATION_RECIPIENT_MISMATCH");

    // Different UID attempting to hijack a UID-bound replacement invitation rejected
    const wrongUidRes = await fetch(`http://127.0.0.1:${port}/api/invitations/accept`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_other_uid_same_email"
      },
      body: JSON.stringify({ inviteId: createdInvitationId })
    });
    expect(wrongUidRes.status).toBe(403);
    expect((await wrongUidRes.json()).error).toBe("INVITATION_UID_MISMATCH");
  });

  it("9. Handles repeated invitation acceptance by same verified UID idempotently without duplicate records", async () => {
    const changeRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.nouveau@acme.ht"
      })
    });
    const { createdInvitationId } = await changeRes.json();

    const first = await fetch(`http://127.0.0.1:${port}/api/invitations/accept`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_legacy_new_verified"
      },
      body: JSON.stringify({ inviteId: createdInvitationId })
    });
    expect(first.status).toBe(200);
    expect((await first.json()).alreadyAccepted).toBe(false);

    const second = await fetch(`http://127.0.0.1:${port}/api/invitations/accept`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_legacy_new_verified"
      },
      body: JSON.stringify({ inviteId: createdInvitationId })
    });
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.alreadyAccepted).toBe(true);
    expect(secondBody.employeeId).toBe("emp_legacy_1");

    const membershipsForLegacy = Array.from(mockFirestoreStore.keys()).filter((k) =>
      k.includes("uid_legacy_1") && k.startsWith("memberships/")
    );
    expect(membershipsForLegacy).toEqual(["memberships/biz_acme_uid_legacy_1"]);
  });

  it("10. Never creates duplicate Firebase Auth accounts even when UID is missing in Auth (returns 404 AUTH_USER_NOT_FOUND)", async () => {
    mockAuthUsers.delete("uid_legacy_1");

    const res = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.ghost@acme.ht"
      })
    });

    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("AUTH_USER_NOT_FOUND");
    expect(createUserSpy).not.toHaveBeenCalled();
    expect(mockFirestoreStore.get("users/uid_legacy_1").email).toBe("jean.ancien@acme.ht");
  });

  it("12. Enforces RBAC, role hierarchy, and tenant isolation (blocks EMPLOYEE, cross-tenant OWNER, and MANAGER modifying OWNER)", async () => {
    // Unprivileged EMPLOYEE blocked
    const empRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_employee_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "hacked@acme.ht"
      })
    });
    expect(empRes.status).toBe(403);
    expect((await empRes.json()).error).toBe("FORBIDDEN_EMAIL_CHANGE_ROLE");

    // Cross-tenant OWNER (biz_beta targeting biz_acme user) blocked
    const crossTenantRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_beta"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "stolen@beta.ht"
      })
    });
    expect(crossTenantRes.status).toBe(403);
    expect((await crossTenantRes.json()).error).toBe("CROSS_TENANT_ACCESS_DENIED");

    // MANAGER cannot modify OWNER email
    const hierarchyRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_manager_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_owner_acme",
        newEmail: "hijack-owner@acme.ht"
      })
    });
    expect(hierarchyRes.status).toBe(403);
    expect((await hierarchyRes.json()).error).toBe("FORBIDDEN_TARGET_PRIVILEGE");
  });

  it("13. Fails explicitly (502 FIREBASE_AUTH_SYNC_FAILED, requiresRetry: true) with zero Firestore mutations when Firebase Auth fails, and succeeds cleanly on retry", async () => {
    controlFlags.failUpdateUserOnce = true;

    const failRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.retry@acme.ht"
      })
    });

    expect(failRes.status).toBe(502);
    const failBody = await failRes.json();
    expect(failBody.success).toBe(false);
    expect(failBody.error).toBe("FIREBASE_AUTH_SYNC_FAILED");
    expect(failBody.authSyncStatus).toBe("FAILED");
    expect(failBody.firestoreSyncStatus).toBe("SKIPPED");
    expect(failBody.requiresRetry).toBe(true);

    // Zero Firestore corruption on Auth failure
    expect(mockFirestoreStore.get("users/uid_legacy_1").email).toBe("jean.ancien@acme.ht");
    expect(mockFirestoreStore.get("invitations/inv_pending_old_1").status).toBe("PENDING");

    // Safe retry succeeds cleanly
    const retryRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.retry@acme.ht"
      })
    });
    expect(retryRes.status).toBe(200);
    const retryBody = await retryRes.json();
    expect(retryBody.success).toBe(true);
    expect(retryBody.newEmail).toBe("jean.retry@acme.ht");
  });

  it("14. Surfaces explicit PARTIAL_SYNC_FAILURE when Custom Claims sync fails and recovers idempotently on safe retry without duplicate invitations", async () => {
    controlFlags.failClaimsOnce = true;

    const partialRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.partial@acme.ht"
      })
    });

    expect(partialRes.status).toBe(502);
    const partialBody = await partialRes.json();
    expect(partialBody.success).toBe(false);
    expect(partialBody.error).toBe("PARTIAL_SYNC_FAILURE");
    expect(partialBody.partialFailure).toBe(true);
    expect(partialBody.requiresRetry).toBe(true);
    expect(partialBody.authSyncStatus).toBe("SYNCED");
    expect(partialBody.firestoreSyncStatus).toBe("SYNCED");
    expect(partialBody.claimsSyncStatus).toBe("FAILED");
    expect(mockFirestoreStore.get("users/uid_legacy_1").customClaimsSynced).toBe(false);
    expect(mockFirestoreStore.get("users/uid_legacy_1").emailSyncStatus).toBe("PARTIAL_FAILURE");

    // Safe retry reconciles Custom Claims cleanly
    const retryRes = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.partial@acme.ht"
      })
    });
    expect(retryRes.status).toBe(200);
    const retryBody = await retryRes.json();
    expect(retryBody.success).toBe(true);
    expect(retryBody.claimsSyncStatus).toBe("SYNCED");
    expect(mockFirestoreStore.get("users/uid_legacy_1").customClaimsSynced).toBe(true);
    expect(mockFirestoreStore.get("users/uid_legacy_1").emailSyncStatus).toBe("SYNCED");
  });

  it("15. Logs complete forensic audit trail for email change & invitation replacement WITHOUT ever logging plaintext invitation tokens", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/users/change-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_owner_acme"
      },
      body: JSON.stringify({
        targetUid: "uid_legacy_1",
        newEmail: "jean.audit@acme.ht"
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const newInviteDoc = mockFirestoreStore.get(`invitations/${body.createdInvitationId}`);
    expect(newInviteDoc.token).toBeTruthy();

    const forensicEntries = Array.from(mockFirestoreStore.entries())
      .filter(([k]) => k.startsWith("forensic_logs/"))
      .map(([, v]) => v);

    const emailChangeLog = forensicEntries.find((e) => e.action === "USER_EMAIL_CHANGED");
    expect(emailChangeLog).toBeDefined();
    expect(emailChangeLog.actorId).toBe("uid_owner_acme");
    expect(emailChangeLog.payload.targetUid).toBe("uid_legacy_1");
    expect(emailChangeLog.payload.oldEmail).toBe("jean.ancien@acme.ht");
    expect(emailChangeLog.payload.newEmail).toBe("jean.audit@acme.ht");
    expect(emailChangeLog.payload.revokedInvitationIds).toEqual(["inv_pending_old_1"]);
    expect(emailChangeLog.payload.createdInvitationId).toBe(body.createdInvitationId);

    // Strictly verify NO plaintext token appears in ANY forensic log
    const serializedLogs = JSON.stringify(forensicEntries);
    expect(serializedLogs).not.toContain(newInviteDoc.token);
    expect(serializedLogs).not.toContain("tok_old_secret_123456");
  });

  it("16. Verifies frontend persistence wiring removes blocked client-side invitation email mutations and masks tokens in audit UI", () => {
    const empRepoSrc = fs.readFileSync(path.join(ROOT, "src/repositories/EmployeeRepository.ts"), "utf-8");
    expect(empRepoSrc).toContain("UserEmailSyncClient.changeUserEmail");
    expect(empRepoSrc).not.toContain('collection(db, "invitations")');

    const identityResolverSrc = fs.readFileSync(path.join(ROOT, "src/services/auth/IdentityResolver.ts"), "utf-8");
    expect(identityResolverSrc).toContain("UserEmailSyncClient.changeUserEmail");
    expect(identityResolverSrc).not.toContain('collection(db, "invitations")');

    const empDirectorySrc = fs.readFileSync(path.join(ROOT, "src/components/staff/EmployeeDirectory.tsx"), "utf-8");
    expect(empDirectorySrc).toContain("EmployeeRepository.updateEmployeeWithEmailSync");

    const invMgmtSrc = fs.readFileSync(
      path.join(ROOT, "src/components/organization/InvitationManagement.tsx"),
      "utf-8"
    );
    expect(invMgmtSrc).not.toContain("{auditLogModalInvite.token ||");
    expect(invMgmtSrc).toContain("•••••••• (Protégé)");

    const lifecycleSrc = fs.readFileSync(
      path.join(ROOT, "src/services/auth/InvitationLifecycleService.ts"),
      "utf-8"
    );
    expect(lifecycleSrc).toContain("redactInvitationToken");
    expect(lifecycleSrc).not.toContain("metadata: { invitationId, token }");
  });
});
