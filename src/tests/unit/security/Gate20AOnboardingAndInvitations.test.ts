import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const mockGetDocs = vi.fn(async (..._args: any[]) => ({ empty: true, docs: [] }));
const mockBatchSet = vi.fn();
const mockBatchCommit = vi.fn(async () => undefined);
const mockWriteBatch = vi.fn((..._args: any[]) => ({
  set: mockBatchSet,
  commit: mockBatchCommit,
}));

vi.mock("../../../lib/firebase", () => ({
  db: {},
  auth: {
    currentUser: {
      uid: "founder_1",
      email: "owner@example.com",
      getIdToken: vi.fn(async () => "mock_token"),
    },
  },
}));

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    collection: vi.fn((_db, name) => ({ __col: name })),
    doc: vi.fn((_db, name, id) => ({ __doc: `${name}/${id}` })),
    query: vi.fn((...args) => ({ __query: args })),
    where: vi.fn((...args) => ({ __where: args })),
    getDocs: (...args: any[]) => mockGetDocs(...args),
    writeBatch: (...args: any[]) => mockWriteBatch(...args),
    serverTimestamp: vi.fn(() => "SERVER_TS"),
  };
});

vi.mock("../../../repositories/ForensicLogRepository", () => ({
  ForensicLogRepository: {
    createAndSignLog: vi.fn(async (payload) => payload),
    writeForensicLog: vi.fn(async () => undefined),
  },
}));

vi.mock("../../finopsEventOrchestrator", () => ({
  finopsEventOrchestrator: {
    emit: vi.fn(async () => undefined),
  },
}));

vi.mock("../../../services/finopsEventOrchestrator", () => ({
  finopsEventOrchestrator: {
    emit: vi.fn(async () => undefined),
  },
}));

import {
  DEFAULT_BUSINESS_CURRENCY,
  DEFAULT_BUSINESS_TIMEZONE,
  resolveBusinessSettingsDefaults,
  isNonRetryableProvisioningStatus,
  buildProvisioningErrorFromResponse,
} from "../../../services/business/provisioningDefaults";
import { WorkspaceProvisioningService } from "../../../services/business/WorkspaceProvisioningService";
import { EnterpriseIdentityOrchestrator } from "../../../modules/identity/EnterpriseIdentityOrchestrator";

describe("Gate 20A — Onboarding, Business Provisioning & Invitations", () => {
  const founder = {
    uid: "founder_1",
    email: "owner@example.com",
    name: "Owner Test",
  };

  let originalFetch: any;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.clearAllMocks();
    mockGetDocs.mockResolvedValue({ empty: true, docs: [] });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("Lots 1 & 2 — WorkspaceProvisioningService & Haiti canonical defaults", () => {
    it("defaults business_settings to HTG and America/Port-au-Prince", () => {
      const defaults = resolveBusinessSettingsDefaults({});
      expect(defaults.currency).toBe(DEFAULT_BUSINESS_CURRENCY);
      expect(defaults.currency).toBe("HTG");
      expect(defaults.timezone).toBe(DEFAULT_BUSINESS_TIMEZONE);
      expect(defaults.timezone).toBe("America/Port-au-Prince");
    });

    it("preserves explicit valid currency and timezone overrides", () => {
      const explicit = resolveBusinessSettingsDefaults({
        currency: "usd",
        timezone: "America/New_York",
      });
      expect(explicit).toEqual({
        currency: "USD",
        timezone: "America/New_York",
      });

      // Invalid currency falls back to canonical HTG (never USD)
      const invalidCurr = resolveBusinessSettingsDefaults({
        currency: "INVALID",
        timezone: "",
      });
      expect(invalidCurr).toEqual({
        currency: "HTG",
        timezone: "America/Port-au-Prince",
      });
    });

    it.each([
      [400, "INVALID_REQUEST", "INVALID_REQUEST"],
      [401, "UNAUTHORIZED", "UNAUTHORIZED"],
      [403, "USER_ALREADY_BOUND_TO_TENANT", "USER_ALREADY_BOUND_TO_TENANT"],
      [409, "BUSINESS_ALREADY_EXISTS", "BUSINESS_ALREADY_EXISTS"],
    ])("HTTP %i from /api/provisioning/create-business NEVER triggers client-side batch fallback", async (status, code, expectedSubstring) => {
      expect(isNonRetryableProvisioningStatus(status)).toBe(true);

      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status,
        text: async () => JSON.stringify({ error: code, code }),
      })) as any;

      await expect(
        WorkspaceProvisioningService.provision(founder, "Entreprise Test", {})
      ).rejects.toThrow(expectedSubstring);

      // Client batch MUST NOT run on authoritative server refusal
      expect(mockWriteBatch).not.toHaveBeenCalled();
      expect(mockBatchCommit).not.toHaveBeenCalled();
    });

    it("preserves canonical error code and exact BUSINESS_ALREADY_EXISTS message for idempotency", () => {
      const err409 = buildProvisioningErrorFromResponse(
        409,
        JSON.stringify({ code: "BUSINESS_ALREADY_EXISTS" })
      );
      expect(err409.message).toBe("BUSINESS_ALREADY_EXISTS");
      expect((err409 as any).status).toBe(409);
    });

    it("on genuine 503 unavailability, client fallback writes HTG / America/Port-au-Prince and PENDING status", async () => {
      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ error: "SERVICE_UNAVAILABLE" }),
      })) as any;

      const result = await WorkspaceProvisioningService.provision(
        founder,
        "Chiloo Test SA",
        {}
      );

      expect(result.businessId).toBe("biz_founder_1");
      expect(mockBatchCommit).toHaveBeenCalledTimes(1);

      const bizCall = mockBatchSet.mock.calls.find(
        (c) => c[0]?.__doc === "businesses/biz_founder_1"
      );
      expect(bizCall?.[1]?.status).toBe("PENDING");
      expect(bizCall?.[1]?.currency).toBe("HTG");
      expect(bizCall?.[1]?.timezone).toBe("America/Port-au-Prince");

      const settingsCall = mockBatchSet.mock.calls.find(
        (c) => c[0]?.__doc === "business_settings/biz_founder_1"
      );
      expect(settingsCall?.[1]?.currency).toBe("HTG");
      expect(settingsCall?.[1]?.timezone).toBe("America/Port-au-Prince");
    });

    it("forwards explicit currency and timezone overrides to /api/provisioning/create-business", async () => {
      const fetchMock = vi.fn(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        expect(body.options.currency).toBe("USD");
        expect(body.options.timezone).toBe("America/New_York");
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, businessId: "biz_founder_1", employeeId: "emp_founder_1" }),
        };
      });
      globalThis.fetch = fetchMock as any;

      const res = await WorkspaceProvisioningService.provision(founder, "Global Corp", {
        currency: "USD",
        timezone: "America/New_York",
      });
      expect(res.businessId).toBe("biz_founder_1");
      expect(mockWriteBatch).not.toHaveBeenCalled();
    });

    it("confirms ServerProvisioningService uses resolveBusinessSettingsDefaults (no hardcoded USD/UTC) and PENDING status", () => {
      const src = fs.readFileSync(
        path.join(process.cwd(), "src/services/business/ServerProvisioningService.ts"),
        "utf8"
      );
      expect(src).toContain("resolveBusinessSettingsDefaults(options)");
      expect(src).not.toMatch(/currency:\s*"USD"/);
      expect(src).not.toMatch(/timezone:\s*"UTC"/);
      expect(src).toContain('status: "PENDING"');
    });
  });

  describe("Lot 3 — Invitation Acceptance, Email Verification, Reconcile-Claims & Token Refresh", () => {
    it("rejects unverified email and recipient mismatch in InvitationService (static contract check)", () => {
      const invSrc = fs.readFileSync(
        path.join(process.cwd(), "src/services/business/InvitationService.ts"),
        "utf8"
      );
      expect(invSrc).toContain("if (user.emailVerified !== true)");
      expect(invSrc).toContain('throw new Error("EMAIL_VERIFICATION_REQUIRED")');
      expect(invSrc).toContain('throw new Error("INVITATION_RECIPIENT_MISMATCH")');
      expect(invSrc).toContain("auth.setCustomUserClaims(user.uid, claimsPayload)");
    });

    it("refreshes Firebase ID token via getIdToken(true) after successful invitation acceptance", async () => {
      const getIdTokenMock = vi.fn(async (force?: boolean) => (force ? "fresh_tok" : "init_tok"));
      const mockUser: any = {
        uid: "invitee_1",
        email: "invitee@example.com",
        displayName: "Invitee User",
        getIdToken: getIdTokenMock,
      };

      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          inviteId: "inv_123",
          businessId: "biz_server_assigned",
          role: "MANAGER",
        }),
      })) as any;

      const res = await EnterpriseIdentityOrchestrator.acceptInvitation("inv_123", mockUser);
      expect(res.businessId).toBe("biz_server_assigned");
      expect(res.role).toBe("MANAGER");
      expect(getIdTokenMock).toHaveBeenCalledWith(true);
    });

    it("invokes /api/invitations/reconcile-claims with targetUid and refreshes token on 502 CUSTOM_CLAIMS_SYNC_FAILED", async () => {
      const getIdTokenMock = vi.fn(async (force?: boolean) => (force ? "fresh_tok" : "init_tok"));
      const mockUser: any = {
        uid: "invitee_2",
        email: "invitee2@example.com",
        displayName: "Invitee Two",
        getIdToken: getIdTokenMock,
      };

      const fetchMock = vi.fn(async (url: string, init: any) => {
        if (url === "/api/invitations/accept") {
          return {
            ok: false,
            status: 502,
            json: async () => ({ error: "CUSTOM_CLAIMS_SYNC_FAILED" }),
          };
        }
        if (url === "/api/invitations/reconcile-claims") {
          const body = JSON.parse(init.body);
          expect(body.targetUid).toBe("invitee_2");
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, businessId: "biz_reconciled", role: "EMPLOYEE" }),
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      globalThis.fetch = fetchMock as any;

      const res = await EnterpriseIdentityOrchestrator.acceptInvitation("inv_456", mockUser);
      expect(res.success).toBe(true);
      expect(res.alreadyAccepted).toBe(true);
      expect(res.businessId).toBe("biz_reconciled");
      expect(res.role).toBe("EMPLOYEE");
      expect(fetchMock).toHaveBeenCalledWith("/api/invitations/reconcile-claims", expect.anything());
      expect(getIdTokenMock).toHaveBeenCalledWith(true);
    });

    it("throws on failed invitation acceptance so AcceptInvitation never redirects prematurely", async () => {
      const mockUser: any = {
        uid: "invitee_3",
        email: "wrong@example.com",
        displayName: "Wrong User",
        getIdToken: vi.fn(async () => "tok"),
      };

      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status: 403,
        json: async () => ({ error: "INVITATION_RECIPIENT_MISMATCH" }),
      })) as any;

      await expect(
        EnterpriseIdentityOrchestrator.acceptInvitation("inv_789", mockUser)
      ).rejects.toThrow("INVITATION_RECIPIENT_MISMATCH");

      // Static check: AcceptInvitation.tsx calls navigate("/dashboard") strictly after await acceptInvitation()
      const pageSrc = fs.readFileSync(
        path.join(process.cwd(), "src/pages/AcceptInvitation.tsx"),
        "utf8"
      );
      const acceptIdx = pageSrc.indexOf("await acceptInvitation(invitation.id)");
      const navIdx = pageSrc.indexOf('navigate("/dashboard")');
      expect(acceptIdx).toBeGreaterThan(-1);
      expect(navIdx).toBeGreaterThan(acceptIdx);
    });

    it("rejects idempotent duplicate business creation when another active/pending business exists", async () => {
      mockGetDocs.mockResolvedValue({
        empty: false,
        docs: [
          {
            id: "biz_existing_other",
            data: () => ({ status: "PENDING", ownerId: "founder_1" }),
          },
        ],
      });

      await expect(
        WorkspaceProvisioningService.provision(founder, "Duplicate Corp", {})
      ).rejects.toThrow("BUSINESS_ALREADY_EXISTS");
      expect(mockWriteBatch).not.toHaveBeenCalled();
    });
  });
});
