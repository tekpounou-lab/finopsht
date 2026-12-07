import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EnterpriseIdentityOrchestrator } from "../../../modules/identity/EnterpriseIdentityOrchestrator";
import { OptimizedResolver } from "../../../services/identity/OptimizedResolver";
import { resolveTargetRoute } from "../../../navigation/useTargetRoute";

describe("FINOPS — Post-Acceptance Profile Resolution & Modal Exit Suite", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    OptimizedResolver.clearAllCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    OptimizedResolver.clearAllCache();
  });

  function createMockUser(uid = "uid_emp_1", email = "emp@finops.test") {
    return {
      uid,
      email,
      displayName: "Employe Test",
      getIdToken: vi.fn().mockResolvedValue("mock_id_token")
    } as any;
  }

  it("1 & 8. Normal acceptance invalidates stale OptimizedResolver profile cache, refreshes token, and returns role/business", async () => {
    const user = createMockUser("uid_emp_1", "emp@finops.test");

    // Seed stale pre-acceptance profile in OptimizedResolver memory cache (2 min TTL)
    OptimizedResolver.setCachedProfile(user.uid, {
      id: user.uid,
      email: user.email,
      name: "Employe Test",
      accountStatus: "NEW_USER"
    } as any);
    const spyInvalidateProfile = vi.spyOn(OptimizedResolver, "invalidateProfileCache");
    const spyInvalidateTenant = vi.spyOn(OptimizedResolver, "invalidateTenantCache");

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        alreadyAccepted: false,
        inviteId: "inv_123",
        businessId: "biz_test_1",
        businessName: "Test Corp",
        role: "MANAGER",
        membershipId: "biz_test_1_uid_emp_1",
        employeeId: "emp_123"
      })
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await EnterpriseIdentityOrchestrator.acceptInvitation("inv_123", user);

    expect(result.success).toBe(true);
    expect(result.businessId).toBe("biz_test_1");
    expect(result.role).toBe("MANAGER");
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(spyInvalidateProfile).toHaveBeenCalledWith("uid_emp_1");
    expect(spyInvalidateTenant).toHaveBeenCalledWith("biz_test_1");
  });

  it("2. Throws explicit error on HTTP 503/500 acceptance failure without refreshing token or closing flow", async () => {
    const user = createMockUser("uid_emp_2", "emp2@finops.test");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({
        error: "AUTH_VERIFICATION_UNAVAILABLE",
        message: "Unable to verify user authorization state against Firestore."
      })
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      EnterpriseIdentityOrchestrator.acceptInvitation("inv_456", user)
    ).rejects.toThrow("Unable to verify user authorization state against Firestore.");

    // getIdToken called once for request auth, never with forceRefresh=true
    expect(user.getIdToken).toHaveBeenCalledTimes(1);
    expect(user.getIdToken).not.toHaveBeenCalledWith(true);
  });

  it("3. Handles already-accepted invitation for the same UID idempotently", async () => {
    const user = createMockUser("uid_emp_3", "emp3@finops.test");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        alreadyAccepted: true,
        inviteId: "inv_789",
        businessId: "biz_test_1",
        role: "SENIOR_TELLER",
        membershipId: "biz_test_1_uid_emp_3",
        employeeId: "emp_789"
      })
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await EnterpriseIdentityOrchestrator.acceptInvitation("inv_789", user);
    expect(result.success).toBe(true);
    expect(result.alreadyAccepted).toBe(true);
    expect(result.role).toBe("SENIOR_TELLER");
    expect(user.getIdToken).toHaveBeenCalledWith(true);
  });

  it("4. Throws explicit error when 502 CUSTOM_CLAIMS_SYNC_FAILED cannot be reconciled", async () => {
    const user = createMockUser("uid_emp_4", "emp4@finops.test");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: async () => ({
          error: "CUSTOM_CLAIMS_SYNC_FAILED",
          message: "Firestore profile created but Custom Claims sync failed. Reconciliation required."
        })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({
          error: "ADMIN_SERVICE_UNAVAILABLE",
          message: "Reconciliation failed."
        })
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      EnterpriseIdentityOrchestrator.acceptInvitation("inv_502", user)
    ).rejects.toThrow(/Custom Claims sync failed/i);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("/api/invitations/reconcile-claims");
    expect(user.getIdToken).not.toHaveBeenCalledWith(true);
  });

  it("5. Recovers automatically via /api/invitations/reconcile-claims after 502 CUSTOM_CLAIMS_SYNC_FAILED", async () => {
    const user = createMockUser("uid_emp_5", "emp5@finops.test");
    const spyInvalidateProfile = vi.spyOn(OptimizedResolver, "invalidateProfileCache");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: async () => ({
          error: "CUSTOM_CLAIMS_SYNC_FAILED",
          message: "Firestore profile created but Custom Claims sync failed."
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          businessId: "biz_test_1",
          role: "ACCOUNTANT"
        })
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await EnterpriseIdentityOrchestrator.acceptInvitation("inv_502_ok", user);

    expect(result.success).toBe(true);
    expect(result.alreadyAccepted).toBe(true);
    expect(result.businessId).toBe("biz_test_1");
    expect(result.role).toBe("ACCOUNTANT");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("/api/invitations/reconcile-claims");
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(spyInvalidateProfile).toHaveBeenCalledWith("uid_emp_5");
  });

  it("6 & 7. Routes active post-acceptance roles to their RBAC workspace and exits invitation state", () => {
    const invitedRoute = resolveTargetRoute({
      flowState: "INVITED_PENDING",
      identity: { invitation: { id: "inv_1", status: "PENDING" } } as any,
      role: null,
      user: { uid: "u1", email: "u1@finops.test" }
    });
    expect(invitedRoute.targetPath).toBe("/accept-invitation");

    const managerRoute = resolveTargetRoute({
      flowState: "MANAGER_ACTIVE",
      identity: {
        business: { id: "biz_1", status: "ACTIVE" },
        onboardingStatus: "COMPLETED",
        identityStatus: "ACTIVE",
        invitation: null
      } as any,
      role: "MANAGER",
      user: { uid: "u1", email: "u1@finops.test" }
    });
    expect(managerRoute.targetPath).toBe("/manager");
    expect(managerRoute.requiredRole).toBe("MANAGER");

    const tellerRoute = resolveTargetRoute({
      flowState: "EMPLOYEE_ACTIVE",
      identity: {
        business: { id: "biz_1", status: "ACTIVE" },
        onboardingStatus: "COMPLETED",
        identityStatus: "ACTIVE",
        invitation: null
      } as any,
      role: "SENIOR_TELLER",
      user: { uid: "u1", email: "u1@finops.test" }
    });
    expect(tellerRoute.targetPath).toBe("/dashboard");
    expect(tellerRoute.requiredRole).toBe("SENIOR_TELLER");
  });
});
