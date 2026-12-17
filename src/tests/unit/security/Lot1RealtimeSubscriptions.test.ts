import { describe, it, expect, vi, beforeEach } from "vitest";

const mockRegistrySubscribe = vi.fn(() => vi.fn());
const mockRegistryPurgeAll = vi.fn();
const mockAuthState: { currentUser: { uid: string } | null } = {
  currentUser: { uid: "uid_actor_1" },
};

vi.mock("../../../lib/firebase", () => ({
  auth: {
    get currentUser() {
      return mockAuthState.currentUser;
    },
  },
  db: {},
}));

vi.mock("firebase/auth", () => ({
  onAuthStateChanged: vi.fn(() => () => {}),
}));

vi.mock("../../../services/firestore/subscriptionRegistry", () => ({
  subscriptionRegistry: {
    subscribe: (...args: any[]) => (mockRegistrySubscribe as any)(...args),
    purgeAll: () => mockRegistryPurgeAll(),
    getDiagnostics: vi.fn(),
    getStats: vi.fn(),
    cleanupUnusedListeners: vi.fn(),
    clearSnapshotCache: vi.fn(),
    invalidate: vi.fn(),
  },
}));

import { SubscriptionAccessControl } from "../../../services/security/SubscriptionAccessControl";
import { realtimeManager } from "../../../services/firestore/realtimeManager";
import { PermissionService } from "../../../services/PermissionService";

let activeRole: string = "OWNER";
let activeBizId: string = "biz_a";

describe("Lot 1 — Realtime Subscriptions Explicit Context & RBAC Isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthState.currentUser = { uid: "uid_actor_1" };
    activeRole = "OWNER";
    activeBizId = "biz_a";
    vi.spyOn(PermissionService, "getRole").mockImplementation(() => activeRole);
    vi.spyOn(PermissionService, "getBusinessId").mockImplementation(() => activeBizId);
  });

  const ROLES = ["OWNER", "MANAGER", "EMPLOYEE", "AUDITOR", "SUPER_ADMIN"] as const;

  it("1. removes Vitest bypass: SubscriptionAccessControl actively denies cross-tenant access in test env", () => {
    const res = SubscriptionAccessControl.evaluateSubscription(
      "notifications",
      "biz_b",
      "biz_a",
      "OWNER"
    );
    expect(res.allowed).toBe(false);
    expect(res.reason).toMatch(/Cross-tenant subscription blocked/i);
  });

  it("2. allows all 7 legitimate Phase-6 subscription keys across OWNER, MANAGER, EMPLOYEE, AUDITOR, SUPER_ADMIN without false Cross-tenant blocks", () => {
    for (const role of ROLES) {
      activeRole = role;
      activeBizId = "biz_a";
      mockRegistrySubscribe.mockClear();

      const fakeQuery = { __mockQuery: true } as any;
      const onNext = vi.fn();
      const onError = vi.fn();

      // 1. employee_doc:${employeeId}
      const u1 = realtimeManager.subscribe("employee_doc:emp_1", fakeQuery, onNext, onError, {
        collectionPath: "employees",
        scopeType: "doc_id",
        businessId: "biz_a",
        documentId: "emp_1",
        actorUid: "uid_actor_1",
      });

      // 2. membership_doc:${businessId}_${uid}
      const u2 = realtimeManager.subscribe("membership_doc:biz_a_uid_actor_1", fakeQuery, onNext, onError, {
        collectionPath: "memberships",
        scopeType: "doc_id",
        businessId: "biz_a",
        documentId: "biz_a_uid_actor_1",
        ownerUid: "uid_actor_1",
        actorUid: "uid_actor_1",
      });

      // 3. user_invitations_norm:${uid}
      const u3 = realtimeManager.subscribe("user_invitations_norm:uid_actor_1", fakeQuery, onNext, onError, {
        collectionPath: "invitations",
        scopeType: "self_uid",
        ownerUid: "uid_actor_1",
        actorUid: "uid_actor_1",
      });

      // 4. user_preferences:${uid}
      const u4 = realtimeManager.subscribe("user_preferences:uid_actor_1", fakeQuery, onNext, onError, {
        collectionPath: "user_preferences",
        scopeType: "self_uid",
        ownerUid: "uid_actor_1",
        actorUid: "uid_actor_1",
      });

      // 5. notif_personal:notifications:${businessId}:...
      const u5 = realtimeManager.subscribe("notif_personal:notifications:biz_a:targetUserId_==_uid_actor_1", fakeQuery, onNext, onError, {
        collectionPath: "notifications",
        scopeType: "tenant",
        businessId: "biz_a",
      });

      // 6. notif_role:notifications:${businessId}:...
      const u6 = realtimeManager.subscribe("notif_role:notifications:biz_a:targetRoles_array-contains_OWNER", fakeQuery, onNext, onError, {
        collectionPath: "notifications",
        scopeType: "tenant",
        businessId: "biz_a",
      });

      // 7. notif_broadcast:notifications:${businessId}:...
      const u7 = realtimeManager.subscribe("notif_broadcast:notifications:biz_a:isBroadcast_==_true", fakeQuery, onNext, onError, {
        collectionPath: "notifications",
        scopeType: "tenant",
        businessId: "biz_a",
      });

      expect(onError).not.toHaveBeenCalled();
      expect(mockRegistrySubscribe).toHaveBeenCalledTimes(7);

      // Cleanup unsubscribes
      [u1, u2, u3, u4, u5, u6, u7].forEach((u) => u());
    }
  });

  it("3. denies different UID on self_uid subscriptions (user_preferences & user_invitations_norm) for non-SUPER_ADMIN", () => {
    for (const role of ["OWNER", "MANAGER", "EMPLOYEE", "AUDITOR"] as const) {
      const prefRes = SubscriptionAccessControl.evaluateSubscriptionWithContext(
        {
          collectionPath: "user_preferences",
          scopeType: "self_uid",
          ownerUid: "uid_other_user",
          actorUid: "uid_actor_1",
        },
        "biz_a",
        role
      );
      expect(prefRes.allowed).toBe(false);

      const invRes = SubscriptionAccessControl.evaluateSubscriptionWithContext(
        {
          collectionPath: "invitations",
          scopeType: "self_uid",
          ownerUid: "uid_other_user",
          actorUid: "uid_actor_1",
        },
        "biz_a",
        role
      );
      expect(invRes.allowed).toBe(false);
    }
  });

  it("4. denies cross-tenant doc_id and tenant subscriptions for OWNER/MANAGER/EMPLOYEE/AUDITOR, while allowing SUPER_ADMIN", () => {
    for (const role of ["OWNER", "MANAGER", "EMPLOYEE", "AUDITOR"] as const) {
      const empCross = SubscriptionAccessControl.evaluateSubscriptionWithContext(
        {
          collectionPath: "employees",
          scopeType: "doc_id",
          businessId: "biz_b",
          documentId: "emp_99",
          actorUid: "uid_actor_1",
        },
        "biz_a",
        role
      );
      expect(empCross.allowed).toBe(false);

      const notifCross = SubscriptionAccessControl.evaluateSubscriptionWithContext(
        {
          collectionPath: "notifications",
          scopeType: "tenant",
          businessId: "biz_b",
        },
        "biz_a",
        role
      );
      expect(notifCross.allowed).toBe(false);
    }

    // SUPER_ADMIN allowed across tenants
    const saRes = SubscriptionAccessControl.evaluateSubscriptionWithContext(
      {
        collectionPath: "notifications",
        scopeType: "tenant",
        businessId: "biz_b",
      },
      "biz_a",
      "SUPER_ADMIN"
    );
    expect(saRes.allowed).toBe(true);
  });

  it("5. fails closed when context is missing/invalid or composite docId does not match membership owner", () => {
    const missingBiz = SubscriptionAccessControl.evaluateSubscriptionWithContext(
      {
        collectionPath: "employees",
        scopeType: "doc_id",
        businessId: null,
        documentId: "emp_1",
        actorUid: "uid_actor_1",
      },
      "biz_a",
      "OWNER"
    );
    expect(missingBiz.allowed).toBe(false);

    const mismatchedMembership = SubscriptionAccessControl.evaluateSubscriptionWithContext(
      {
        collectionPath: "memberships",
        scopeType: "doc_id",
        businessId: "biz_a",
        documentId: "biz_a_uid_other",
        ownerUid: "uid_actor_1",
        actorUid: "uid_actor_1",
      },
      "biz_a",
      "OWNER"
    );
    expect(mismatchedMembership.allowed).toBe(false);

    // Legacy employee_doc without explicit context must fail closed for OWNER
    activeRole = "OWNER";
    activeBizId = "biz_a";
    const onError = vi.fn();
    realtimeManager.subscribe("employee_doc:emp_1", { __q: true } as any, vi.fn(), onError);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(mockRegistrySubscribe).not.toHaveBeenCalled();
  });

  it("6. supports tenant switch purgeAll and cleanly re-subscribes under new tenant", () => {
    const unsubMock = vi.fn();
    mockRegistrySubscribe.mockReturnValue(unsubMock);

    activeRole = "OWNER";
    activeBizId = "biz_a";
    const uA = realtimeManager.subscribe("notif_broadcast:notifications:biz_a:isBroadcast_==_true", { __q: 1 } as any, vi.fn(), vi.fn(), {
      collectionPath: "notifications",
      scopeType: "tenant",
      businessId: "biz_a",
    });
    expect(mockRegistrySubscribe).toHaveBeenCalledTimes(1);

    // Tenant transition cleanup
    uA();
    expect(unsubMock).toHaveBeenCalledTimes(1);
    realtimeManager.purgeAll();
    expect(mockRegistryPurgeAll).toHaveBeenCalledTimes(1);

    // Switch to biz_b and subscribe cleanly
    activeRole = "OWNER";
    activeBizId = "biz_b";
    const onErrorB = vi.fn();
    realtimeManager.subscribe("notif_broadcast:notifications:biz_b:isBroadcast_==_true", { __q: 2 } as any, vi.fn(), onErrorB, {
      collectionPath: "notifications",
      scopeType: "tenant",
      businessId: "biz_b",
    });
    expect(onErrorB).not.toHaveBeenCalled();
    expect(mockRegistrySubscribe).toHaveBeenCalledTimes(2);
  });

  it("7. REV-P1-01: user_profile_doc allows own UID for OWNER/EMPLOYEE & SUPER_ADMIN, rejects foreign UID and incomplete context", () => {
    const fakeQuery = { __q: "users" } as any;

    // 1. OWNER can listen to own user_profile_doc (explicit context and legacy key derivation)
    activeRole = "OWNER";
    activeBizId = "biz_a";
    const onErrOwner = vi.fn();
    realtimeManager.subscribe("user_profile_doc:uid_actor_1", fakeQuery, vi.fn(), onErrOwner, {
      collectionPath: "users",
      scopeType: "self_uid",
      ownerUid: "uid_actor_1",
      actorUid: "uid_actor_1",
    });
    expect(onErrOwner).not.toHaveBeenCalled();

    const onErrOwnerLegacy = vi.fn();
    realtimeManager.subscribe("user_profile_doc:uid_actor_1", fakeQuery, vi.fn(), onErrOwnerLegacy);
    expect(onErrOwnerLegacy).not.toHaveBeenCalled();

    // 2. EMPLOYEE can listen to own user_profile_doc
    activeRole = "EMPLOYEE";
    const onErrEmp = vi.fn();
    realtimeManager.subscribe("user_profile_doc:uid_actor_1", fakeQuery, vi.fn(), onErrEmp, {
      collectionPath: "users",
      scopeType: "self_uid",
      ownerUid: "uid_actor_1",
      actorUid: "uid_actor_1",
    });
    expect(onErrEmp).not.toHaveBeenCalled();

    // 3. Different UID is rejected for OWNER & EMPLOYEE
    for (const role of ["OWNER", "EMPLOYEE"] as const) {
      activeRole = role;
      const onErrForeign = vi.fn();
      realtimeManager.subscribe("user_profile_doc:uid_other_999", fakeQuery, vi.fn(), onErrForeign, {
        collectionPath: "users",
        scopeType: "self_uid",
        ownerUid: "uid_other_999",
        actorUid: "uid_actor_1",
      });
      expect(onErrForeign).toHaveBeenCalledTimes(1);
    }

    // 4. Incomplete context (missing ownerUid) fails closed
    const incompleteRes = SubscriptionAccessControl.evaluateSubscriptionWithContext(
      {
        collectionPath: "users",
        scopeType: "self_uid",
        ownerUid: "",
        actorUid: "uid_actor_1",
      },
      "biz_a",
      "OWNER"
    );
    expect(incompleteRes.allowed).toBe(false);

    // 5. SUPER_ADMIN remains compatible
    activeRole = "SUPER_ADMIN";
    const onErrSa = vi.fn();
    realtimeManager.subscribe("user_profile_doc:uid_other_999", fakeQuery, vi.fn(), onErrSa, {
      collectionPath: "users",
      scopeType: "self_uid",
      ownerUid: "uid_other_999",
      actorUid: "uid_actor_1",
    });
    expect(onErrSa).not.toHaveBeenCalled();
  });
});
