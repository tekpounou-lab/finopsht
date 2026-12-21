import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockStore, mockSetCustomUserClaims, mockGetUser } = vi.hoisted(() => ({
  mockStore: new Map<string, any>(),
  mockSetCustomUserClaims: vi.fn(async () => undefined),
  mockGetUser: vi.fn(async (uid: string) => ({
    uid,
    email: "invitee@alpha.test",
    emailVerified: true,
    customClaims: {},
  })),
}));

function makeDocRef(path: string) {
  return {
    path,
    id: path.split("/").pop() || path,
    async get() {
      const data = mockStore.get(path);
      return {
        exists: data !== undefined,
        id: path.split("/").pop() || path,
        data: () => (data !== undefined ? structuredClone(data) : undefined),
      };
    },
    async set(data: any, opts?: { merge?: boolean }) {
      if (opts?.merge && mockStore.has(path)) {
        mockStore.set(path, { ...mockStore.get(path), ...structuredClone(data) });
      } else {
        mockStore.set(path, structuredClone(data));
      }
    },
    async update(data: any) {
      const existing = mockStore.get(path);
      if (!existing) throw new Error(`Document not found: ${path}`);
      mockStore.set(path, { ...existing, ...structuredClone(data) });
    },
  };
}

let autoIdCounter = 0;

function makeMockDb() {
  return {
    doc: (path: string) => makeDocRef(path),
    collection: (name: string) => ({
      doc: (id?: string) => {
        const docId = id || `auto_${++autoIdCounter}`;
        return makeDocRef(`${name}/${docId}`);
      },
      where: (field: string, op: string, value: any) => ({
        limit: (_n: number) => ({
          get: async () => {
            const docs: any[] = [];
            for (const [k, v] of mockStore.entries()) {
              if (!k.startsWith(`${name}/`)) continue;
              if (op === "==" && v?.[field] === value) {
                docs.push({
                  id: k.slice(name.length + 1),
                  ref: makeDocRef(k),
                  exists: true,
                  data: () => structuredClone(v),
                });
              }
            }
            return { empty: docs.length === 0, docs };
          },
        }),
        get: async () => {
          const docs: any[] = [];
          for (const [k, v] of mockStore.entries()) {
            if (!k.startsWith(`${name}/`)) continue;
            if (op === "==" && v?.[field] === value) {
              docs.push({
                id: k.slice(name.length + 1),
                ref: makeDocRef(k),
                exists: true,
                data: () => structuredClone(v),
              });
            }
          }
          return { empty: docs.length === 0, docs };
        },
      }),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const pendingOps: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          pendingOps.push(() => {
            if (opts?.merge && mockStore.has(ref.path)) {
              mockStore.set(ref.path, { ...mockStore.get(ref.path), ...structuredClone(data) });
            } else {
              mockStore.set(ref.path, structuredClone(data));
            }
          });
        },
        update: (ref: any, data: any) => {
          pendingOps.push(() => {
            const existing = mockStore.get(ref.path);
            if (!existing) throw new Error(`Document not found in tx: ${ref.path}`);
            mockStore.set(ref.path, { ...existing, ...structuredClone(data) });
          });
        },
      };
      const result = await fn(tx);
      for (const op of pendingOps) op();
      return result;
    },
  };
}

vi.mock("../../../lib/firebaseAdmin", () => ({
  getAdminFirestore: () => makeMockDb(),
  getAdminAuth: () => ({
    setCustomUserClaims: mockSetCustomUserClaims,
    getUser: mockGetUser,
  }),
}));

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: {
    serverTimestamp: () => "SERVER_TS",
  },
}));

import {
  InvitationService,
  buildInvitationAcceptUrl,
  dispatchInvitationEmail,
} from "../../../services/business/InvitationService";
import { EmailNotificationService } from "../../../services/email/EmailNotificationService";

describe("Gate 20C — Invitation Email Dispatch & Secure Copyable Link", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  const ownerAlpha = {
    uid: "owner_alpha_1",
    name: "Owner Alpha",
    role: "OWNER",
    business_id: "biz_alpha",
    isSuperAdmin: false,
  };

  beforeEach(() => {
    mockStore.clear();
    autoIdCounter = 0;
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.RESEND_API_KEY;
    delete process.env.SENDGRID_API_KEY;
    delete process.env.EMAIL_SERVICE_PROVIDER;
    delete process.env.APP_URL;

    mockStore.set("businesses/biz_alpha", {
      id: "biz_alpha",
      name: "Alpha Services HT",
      status: "ACTIVE",
    });
    mockStore.set("users/owner_alpha_1", {
      uid: "owner_alpha_1",
      business_id: "biz_alpha",
      role: "OWNER",
      status: "ACTIVE",
    });
    mockStore.set("memberships/biz_alpha_owner_alpha_1", {
      business_id: "biz_alpha",
      user_id: "owner_alpha_1",
      role: "OWNER",
      status: "ACTIVE",
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });

  // 1. Confirmed send by provider -> deliveryStatus = SENT
  it("1. marks deliveryStatus as SENT when email provider confirms dispatch (Resend)", async () => {
    process.env.RESEND_API_KEY = "re_test_key_1234567890";
    process.env.EMAIL_SERVICE_PROVIDER = "RESEND";
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: "msg_resend_001" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ) as any;

    const result = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "colleague@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      {
        name: "Marie Jean",
        baseUrl: "https://finopsht.vercel.app",
        sendEmailFn: (opts) => EmailNotificationService.sendEmail(opts),
      }
    );

    expect(result.deliveryStatus).toBe("SENT");
    expect(result.deliveryProvider).toBe("RESEND");
    expect(result.deliveryError).toBeNull();

    const stored = mockStore.get(`invitations/${result.inviteId}`);
    expect(stored).toBeDefined();
    expect(stored.deliveryStatus).toBe("SENT");
    expect(stored.deliveryProvider).toBe("RESEND");
    expect(stored.deliveryError).toBeNull();
    expect(stored.status).toBe("PENDING");

    // Ensure forensic log does not leak plaintext token
    const forensicEntries = [...mockStore.entries()].filter(([k]) => k.startsWith("forensic_logs/"));
    expect(forensicEntries.length).toBe(1);
    expect(JSON.stringify(forensicEntries[0][1])).not.toContain(stored.token);
  });

  // 2. Provider failure / HTTP error -> FAILED, never fake success
  it("2. returns FAILED and never falls back to SIMULATED when configured provider errors or throws", async () => {
    process.env.RESEND_API_KEY = "re_test_key_1234567890";
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ message: "Invalid API key re_test_key_1234567890" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })
    ) as any;

    const emailRes = await EmailNotificationService.sendEmail({
      to: "colleague@alpha.test",
      subject: "Test",
      title: "Test Invite",
      message: "Hello",
      notificationType: "INVITATION",
    });

    expect(emailRes.success).toBe(false);
    expect(emailRes.provider).toBe("RESEND");
    expect(emailRes.error).toBeDefined();
    expect(emailRes.error).not.toContain("re_test_key_1234567890");

    // Also verify thrown exception yields FAILED
    globalThis.fetch = vi.fn(async () => {
      throw new Error("Network unreachable");
    }) as any;

    const invRes = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "fail@alpha.test",
      "EMPLOYEE",
      ownerAlpha,
      "vendeur",
      {
        sendEmailFn: (opts) => EmailNotificationService.sendEmail(opts),
      }
    );

    expect(invRes.deliveryStatus).toBe("FAILED");
    expect(invRes.deliveryProvider).toBe("RESEND");
    expect(invRes.deliveryError).toContain("Network unreachable");

    // Also verify SendGrid 202 confirmation with explicit EMAIL_SERVICE_PROVIDER
    delete process.env.RESEND_API_KEY;
    process.env.SENDGRID_API_KEY = "SG.test_key_1234567890";
    process.env.EMAIL_SERVICE_PROVIDER = "SENDGRID";
    globalThis.fetch = vi.fn(async () =>
      new Response("", {
        status: 202,
        headers: { "x-message-id": "sg_msg_001" },
      })
    ) as any;

    const sgRes = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "sg@alpha.test",
      "EMPLOYEE",
      ownerAlpha,
      "polyvalent",
      {
        sendEmailFn: (opts) => EmailNotificationService.sendEmail(opts),
      }
    );
    expect(sgRes.deliveryStatus).toBe("SENT");
    expect(sgRes.deliveryProvider).toBe("SENDGRID");
    expect(sgRes.deliveryError).toBeNull();
  });

  // 3. SIMULATED response -> NEVER marked SENT
  it("3. never marks SIMULATED delivery as SENT", async () => {
    const dispatchRes = await dispatchInvitationEmail({
      to: "sim@alpha.test",
      role: "EMPLOYEE",
      businessId: "biz_alpha",
      businessName: "Alpha Services HT",
      inviteId: "inv_sim_1",
      acceptUrl: buildInvitationAcceptUrl("tok_sim_abc"),
      sendEmailFn: async () => ({
        success: true,
        provider: "SIMULATED",
        messageId: "sim_123",
      }),
    });

    expect(dispatchRes.deliveryStatus).not.toBe("SENT");
    expect(dispatchRes.deliveryStatus).toBe("CREATED_IN_FIRESTORE");
    expect(dispatchRes.deliveryProvider).toBe("SIMULATED");
    expect(dispatchRes.deliveryError).toBeTruthy();
  });

  // 4. Invitation remains valid in Firestore when email sending fails
  it("4. preserves valid invitation in Firestore when email dispatch fails", async () => {
    const res = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "persist@alpha.test",
      "ACCOUNTANT",
      ownerAlpha,
      undefined,
      {
        name: "Jean Paul",
        sendEmailFn: async () => ({
          success: false,
          provider: "SENDGRID",
          error: "SendGrid 503 service unavailable",
        }),
      }
    );

    expect(res.deliveryStatus).toBe("FAILED");
    const stored = mockStore.get(`invitations/${res.inviteId}`);
    expect(stored).toBeDefined();
    expect(stored.status).toBe("PENDING");
    expect(stored.email).toBe("persist@alpha.test");
    expect(stored.token).toMatch(/^tok_/);
    expect(stored.deliveryStatus).toBe("FAILED");
    expect(stored.deliveryError).toContain("SendGrid 503");

    // Link retrieval still works for the preserved valid invitation
    const link = await InvitationService.getInvitationShareableLink(res.inviteId, ownerAlpha);
    expect(link.acceptUrl).toBe(
      `https://finopsht.vercel.app/accept-invitation?token=${encodeURIComponent(stored.token)}`
    );
  });

  // 5. Valid copyable link tied to official /accept-invitation route and exact token
  it("5. returns a valid copyable link targeting /accept-invitation with the exact invitation token", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "link@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      {
        baseUrl: "https://finopsht.vercel.app",
        sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_ok" }),
      }
    );

    const stored = mockStore.get(`invitations/${created.inviteId}`);
    const link = await InvitationService.getInvitationShareableLink(
      created.inviteId,
      ownerAlpha,
      "https://finopsht.vercel.app"
    );

    expect(link.inviteId).toBe(created.inviteId);
    expect(link.acceptUrl).toContain("https://finopsht.vercel.app/accept-invitation?token=");
    const parsed = new URL(link.acceptUrl);
    expect(parsed.pathname).toBe("/accept-invitation");
    expect(parsed.searchParams.get("token")).toBe(stored.token);
  });

  // 6. Expired or revoked invitation cannot yield a usable link
  it("6. refuses shareable link generation for expired, revoked, or accepted invitations", async () => {
    mockStore.set("invitations/inv_expired", {
      id: "inv_expired",
      business_id: "biz_alpha",
      status: "PENDING",
      token: "tok_expired_123",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    mockStore.set("invitations/inv_revoked", {
      id: "inv_revoked",
      business_id: "biz_alpha",
      status: "REVOKED",
      token: "tok_revoked_123",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    mockStore.set("invitations/inv_accepted", {
      id: "inv_accepted",
      business_id: "biz_alpha",
      status: "ACCEPTED",
      token: "tok_accepted_123",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    await expect(
      InvitationService.getInvitationShareableLink("inv_expired", ownerAlpha)
    ).rejects.toThrow("INVITATION_EXPIRED");

    await expect(
      InvitationService.getInvitationShareableLink("inv_revoked", ownerAlpha)
    ).rejects.toThrow("INVITATION_REVOKED");

    await expect(
      InvitationService.getInvitationShareableLink("inv_accepted", ownerAlpha)
    ).rejects.toThrow("INVITATION_ALREADY_ACCEPTED");
  });

  // 7. Unauthorized role or cross-tenant user refused link retrieval
  it("7. rejects link retrieval for unauthorized roles and cross-tenant admins", async () => {
    mockStore.set("invitations/inv_alpha_1", {
      id: "inv_alpha_1",
      business_id: "biz_alpha",
      status: "PENDING",
      token: "tok_alpha_secret",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    for (const forbiddenRole of ["EMPLOYEE", "JUNIOR_TELLER", "SENIOR_TELLER", "AUDITOR", "ACCOUNTANT"]) {
      await expect(
        InvitationService.getInvitationShareableLink("inv_alpha_1", {
          uid: `user_${forbiddenRole}`,
          role: forbiddenRole,
          business_id: "biz_alpha",
        })
      ).rejects.toThrow("FORBIDDEN_ROLE");
    }

    await expect(
      InvitationService.getInvitationShareableLink("inv_alpha_1", {
        uid: "owner_beta",
        role: "OWNER",
        business_id: "biz_beta",
      })
    ).rejects.toThrow("FORBIDDEN_TENANT_ACCESS");
  });

  // 8. Unverified email still rejected on accept
  it("8. still rejects acceptance when emailVerified is false", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      {
        sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_1" }),
      }
    );

    await expect(
      InvitationService.acceptInvitation(created.inviteId, {
        uid: "uid_invitee_1",
        email: "invitee@alpha.test",
        name: "Invitee",
        emailVerified: false,
      })
    ).rejects.toThrow("EMAIL_VERIFICATION_REQUIRED");
  });

  // 9. Wrong email or wrong UID still rejected on accept
  it("9. still rejects acceptance for wrong email or mismatched bound firebase_uid", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      {
        firebaseUid: "expected_uid_999",
        sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_2" }),
      }
    );

    // Wrong email
    await expect(
      InvitationService.acceptInvitation(created.inviteId, {
        uid: "expected_uid_999",
        email: "attacker@evil.test",
        name: "Attacker",
        emailVerified: true,
      })
    ).rejects.toThrow("INVITATION_RECIPIENT_MISMATCH");

    // Wrong UID for bound invitation
    await expect(
      InvitationService.acceptInvitation(created.inviteId, {
        uid: "different_uid_000",
        email: "invitee@alpha.test",
        name: "Wrong UID",
        emailVerified: true,
      })
    ).rejects.toThrow("INVITATION_UID_MISMATCH");
  });

  // 10. Repeated acceptance remains idempotent
  it("10. remains idempotent on repeated acceptance by the same verified user", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      {
        sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_3" }),
      }
    );

    const first = await InvitationService.acceptInvitation(created.inviteId, {
      uid: "uid_invitee_idem",
      email: "invitee@alpha.test",
      name: "Invitee Idem",
      emailVerified: true,
    });
    expect(first.success).toBe(true);
    expect(first.alreadyAccepted).toBe(false);
    expect(first.businessId).toBe("biz_alpha");
    expect(first.role).toBe("MANAGER");

    const second = await InvitationService.acceptInvitation(created.inviteId, {
      uid: "uid_invitee_idem",
      email: "invitee@alpha.test",
      name: "Invitee Idem",
      emailVerified: true,
    });
    expect(second.success).toBe(true);
    expect(second.alreadyAccepted).toBe(true);
    expect(second.businessId).toBe("biz_alpha");
    expect(second.role).toBe("MANAGER");
    expect(second.membershipId).toBe(first.membershipId);
    expect(second.employeeId).toBe(first.employeeId);
  });
});
