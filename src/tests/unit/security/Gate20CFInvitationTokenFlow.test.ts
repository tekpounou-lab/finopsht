import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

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

function makeDocRef(docPath: string) {
  return {
    path: docPath,
    id: docPath.split("/").pop() || docPath,
    async get() {
      const data = mockStore.get(docPath);
      return {
        exists: data !== undefined,
        id: docPath.split("/").pop() || docPath,
        data: () => (data !== undefined ? structuredClone(data) : undefined),
      };
    },
    async set(data: any, opts?: { merge?: boolean }) {
      if (opts?.merge && mockStore.has(docPath)) {
        mockStore.set(docPath, { ...mockStore.get(docPath), ...structuredClone(data) });
      } else {
        mockStore.set(docPath, structuredClone(data));
      }
    },
    async update(data: any) {
      const existing = mockStore.get(docPath);
      if (!existing) throw new Error(`Document not found: ${docPath}`);
      mockStore.set(docPath, { ...existing, ...structuredClone(data) });
    },
  };
}

let autoIdCounter = 0;

function makeMockDb() {
  return {
    doc: (docPath: string) => makeDocRef(docPath),
    collection: (name: string) => ({
      doc: (id?: string) => makeDocRef(`${name}/${id || `auto_${++autoIdCounter}`}`),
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

import { InvitationService } from "../../../services/business/InvitationService";
import {
  EmailNotificationService,
  escapeHtml,
  sanitizeEmailActionUrl,
} from "../../../services/email/EmailNotificationService";
import {
  PENDING_INVITE_RETURN_KEY,
  validateSafeInternalInviteReturn,
  savePendingInviteReturn,
  readPendingInviteReturn,
  clearPendingInviteReturn,
  consumePendingInviteReturn,
} from "../../../utils/invitationRedirect";

function installMockSessionStorage() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => {
      data.set(k, String(v));
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
    clear: () => data.clear(),
  };
  (globalThis as any).window = { sessionStorage: storage };
  return storage;
}

describe("Gate 20C-F — Invitation Token Flow, Safe Redirects & HTML Escaping", () => {
  const originalWindow = (globalThis as any).window;
  const originalEnv = { ...process.env };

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
    installMockSessionStorage();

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
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
  });

  // 1. Valid link opened before login (public metadata resolves without auth)
  it("1. resolves sanitized public metadata for a valid token before login", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      { sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_1" }) }
    );
    const token = mockStore.get(`invitations/${created.inviteId}`).token;

    const meta = await InvitationService.getInvitationPublicMetadata(token);
    expect(meta).not.toBeNull();
    expect(meta!.id).toBe(created.inviteId);
    expect(meta!.businessName).toBe("Alpha Services HT");
    expect(meta!.role).toBe("MANAGER");
    expect(meta!.status).toBe("PENDING");
    expect(meta!.isExpired).toBe(false);
    expect((meta as any).token).toBeUndefined();
    expect((meta as any).email).toBeUndefined();
  });

  // 2 & 3. Token preserved across login redirect & consumed on return
  it("2 & 3. preserves /accept-invitation?token=... across login redirect and clears after use", () => {
    const saved = savePendingInviteReturn("/accept-invitation", "?token=tok_valid_abc123&extra=ignored");
    expect(saved).toBe("/accept-invitation?token=tok_valid_abc123");
    expect(readPendingInviteReturn()).toBe("/accept-invitation?token=tok_valid_abc123");

    const consumed = consumePendingInviteReturn();
    expect(consumed).toBe("/accept-invitation?token=tok_valid_abc123");
    expect(readPendingInviteReturn()).toBeNull();
    expect((globalThis as any).window.sessionStorage.getItem(PENDING_INVITE_RETURN_KEY)).toBeNull();
  });

  // 4. Accept with matching verified email & valid token
  it("4. accepts invitation with matching verified email and exact valid token", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      { sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_2" }) }
    );
    const token = mockStore.get(`invitations/${created.inviteId}`).token;

    const accepted = await InvitationService.acceptInvitation(
      created.inviteId,
      {
        uid: "uid_ok_1",
        email: "invitee@alpha.test",
        name: "Invitee OK",
        emailVerified: true,
      },
      { token }
    );
    expect(accepted.success).toBe(true);
    expect(accepted.alreadyAccepted).toBe(false);
    expect(accepted.businessId).toBe("biz_alpha");
    expect(accepted.role).toBe("MANAGER");
  });

  // 5. Reject with different email even with valid token
  it("5. rejects valid token when authenticated email differs from recipient", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      { sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_3" }) }
    );
    const token = mockStore.get(`invitations/${created.inviteId}`).token;

    await expect(
      InvitationService.acceptInvitation(
        created.inviteId,
        {
          uid: "uid_wrong_email",
          email: "other@alpha.test",
          name: "Other User",
          emailVerified: true,
        },
        { token }
      )
    ).rejects.toThrow("INVITATION_RECIPIENT_MISMATCH");
  });

  // 6. Reject expired token
  it("6. rejects expired invitation token", async () => {
    mockStore.set("invitations/inv_exp_tok", {
      id: "inv_exp_tok",
      business_id: "biz_alpha",
      email: "invitee@alpha.test",
      normalizedEmail: "invitee@alpha.test",
      role: "MANAGER",
      status: "PENDING",
      token: "tok_expired_999",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    await expect(
      InvitationService.acceptInvitation(
        "inv_exp_tok",
        {
          uid: "uid_exp",
          email: "invitee@alpha.test",
          name: "Invitee",
          emailVerified: true,
        },
        { token: "tok_expired_999" }
      )
    ).rejects.toThrow("INVITATION_EXPIRED");
  });

  // 7. Reject revoked token
  it("7. rejects revoked invitation token", async () => {
    mockStore.set("invitations/inv_rev_tok", {
      id: "inv_rev_tok",
      business_id: "biz_alpha",
      email: "invitee@alpha.test",
      normalizedEmail: "invitee@alpha.test",
      role: "MANAGER",
      status: "REVOKED",
      token: "tok_revoked_999",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    await expect(
      InvitationService.acceptInvitation(
        "inv_rev_tok",
        {
          uid: "uid_rev",
          email: "invitee@alpha.test",
          name: "Invitee",
          emailVerified: true,
        },
        { token: "tok_revoked_999" }
      )
    ).rejects.toThrow("INVITATION_REVOKED");
  });

  // 8 & 9. Reject old token after rotation, accept new token after rotation
  it("8 & 9. rejects old token after resend rotation and accepts the new token", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      { sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_4" }) }
    );
    const oldToken = mockStore.get(`invitations/${created.inviteId}`).token;

    await InvitationService.resendInvitationWithEmail(created.inviteId, ownerAlpha, {
      sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_5" }),
    });
    const newToken = mockStore.get(`invitations/${created.inviteId}`).token;
    expect(newToken).not.toBe(oldToken);

    // Old token lookup returns null
    expect(await InvitationService.getInvitationPublicMetadata(oldToken)).toBeNull();

    // Old token accept MUST fail even when inviteId AND email match!
    await expect(
      InvitationService.acceptInvitation(
        created.inviteId,
        {
          uid: "uid_rot",
          email: "invitee@alpha.test",
          name: "Invitee",
          emailVerified: true,
        },
        { token: oldToken }
      )
    ).rejects.toThrow("INVITATION_TOKEN_INVALID");

    // New token accept succeeds
    const ok = await InvitationService.acceptInvitation(
      created.inviteId,
      {
        uid: "uid_rot",
        email: "invitee@alpha.test",
        name: "Invitee",
        emailVerified: true,
      },
      { token: newToken }
    );
    expect(ok.success).toBe(true);
    expect(ok.alreadyAccepted).toBe(false);
  });

  // 10. Invalid token rejected without email fallback
  it("10. rejects unknown/invalid token with no docId or email fallback", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      { sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_6" }) }
    );

    await expect(
      InvitationService.acceptInvitation(
        "",
        {
          uid: "uid_no_fallback",
          email: "invitee@alpha.test",
          name: "Invitee",
          emailVerified: true,
        },
        { token: "tok_does_not_exist" }
      )
    ).rejects.toThrow("INVITATION_TOKEN_INVALID");

    await expect(
      InvitationService.acceptInvitation(
        created.inviteId,
        {
          uid: "uid_no_fallback",
          email: "invitee@alpha.test",
          name: "Invitee",
          emailVerified: true,
        },
        { token: "tok_wrong_for_invite" }
      )
    ).rejects.toThrow("INVITATION_TOKEN_INVALID");
  });

  // 11. AcceptInvitation.tsx never returns null / blank page and handles all explicit states
  it("11. verifies AcceptInvitation.tsx never returns blank null and renders explicit token error states", () => {
    const filePath = path.resolve("src/pages/AcceptInvitation.tsx");
    const source = fs.readFileSync(filePath, "utf8");
    expect(source).not.toContain("if (!invitation) return null");
    expect(source).toContain("useSearchParams");
    expect(source).toContain("/api/invitations/lookup?token=");
    expect(source).toContain("{ token: urlToken }");
    expect(source).toContain("Lien invalide ou remplacé");
    expect(source).toContain("Invitation expirée");
    expect(source).toContain("Invitation révoquée");
    expect(source).toContain("Invitation déjà acceptée");
    expect(source).toContain("Adresse email différente");
    expect(source).toContain("Aucune invitation en attente");
    expect(source).toContain("clearPendingInviteReturn");
  });

  // 12. Legacy tokenless acceptance remains compatible & idempotent
  it("12. keeps legacy tokenless acceptance flow compatible and idempotent", async () => {
    const created = await InvitationService.sendInvitationWithDetails(
      "biz_alpha",
      "invitee@alpha.test",
      "MANAGER",
      ownerAlpha,
      undefined,
      { sendEmailFn: async () => ({ success: true, provider: "RESEND", messageId: "re_7" }) }
    );

    const first = await InvitationService.acceptInvitation(created.inviteId, {
      uid: "uid_legacy",
      email: "invitee@alpha.test",
      name: "Legacy Invitee",
      emailVerified: true,
    });
    expect(first.success).toBe(true);
    expect(first.alreadyAccepted).toBe(false);

    const second = await InvitationService.acceptInvitation(created.inviteId, {
      uid: "uid_legacy",
      email: "invitee@alpha.test",
      name: "Legacy Invitee",
      emailVerified: true,
    });
    expect(second.success).toBe(true);
    expect(second.alreadyAccepted).toBe(true);
  });

  // 13. Open-redirect / external URL prevention
  it("13. blocks external URLs, protocol-relative URLs, and malformed redirect targets", () => {
    const maliciousTargets = [
      "https://evil.com/accept-invitation?token=tok_1",
      "http://evil.com/accept-invitation?token=tok_1",
      "//evil.com/accept-invitation?token=tok_1",
      "javascript:alert(1)",
      "/accept-invitation\\@evil.com?token=tok_1",
      "/accept-invitation@evil.com?token=tok_1",
      "/dashboard?token=tok_1",
      "/accept-invitation",
      "/accept-invitation?token=tok_bad<script>",
      "/accept-invitation?token=",
    ];
    for (const target of maliciousTargets) {
      expect(validateSafeInternalInviteReturn(target)).toBeNull();
    }

    // Also ensure sessionStorage rejects tampered entries on read
    (globalThis as any).window.sessionStorage.setItem(
      PENDING_INVITE_RETURN_KEY,
      "https://evil.com/phish"
    );
    expect(readPendingInviteReturn()).toBeNull();
    clearPendingInviteReturn();
  });

  // 14. HTML escaping against injection
  it("14. escapes user-supplied HTML in email title, message, type, and action label", () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;"
    );

    const html = EmailNotificationService.buildNotificationHtml({
      to: "user@alpha.test",
      subject: "Subject",
      title: `Invite <img src=x onerror=alert(1)>`,
      message: `Hello <b>Bob</b> & "Team"`,
      notificationType: `<script>bad</script>`,
      actionLabel: `Click <a href="x">here</a>`,
      actionUrl: "https://finopsht.vercel.app/accept-invitation?token=tok_safe123",
    });

    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<b>Bob</b>");
    expect(html).toContain("&lt;b&gt;Bob&lt;/b&gt; &amp; &quot;Team&quot;");
    expect(html).not.toContain("<script>bad</script>");
    expect(html).toContain("&lt;script&gt;bad&lt;/script&gt;");
    expect(html).toContain("https://finopsht.vercel.app/accept-invitation?token=tok_safe123");
  });

  // 15. Invalid action URLs rejected from HTML email button
  it("15. rejects invalid or unsafe action URLs from HTML emails", () => {
    expect(sanitizeEmailActionUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeEmailActionUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeEmailActionUrl("http://evil.example.com/accept-invitation")).toBeNull();
    expect(sanitizeEmailActionUrl("https://user:pass@finopsht.vercel.app/x")).toBeNull();
    expect(sanitizeEmailActionUrl("not-a-url")).toBeNull();

    expect(sanitizeEmailActionUrl("https://finopsht.vercel.app/accept-invitation?token=tok_1")).toBe(
      "https://finopsht.vercel.app/accept-invitation?token=tok_1"
    );
    expect(sanitizeEmailActionUrl("http://localhost:3000/accept-invitation?token=tok_1")).toBe(
      "http://localhost:3000/accept-invitation?token=tok_1"
    );

    const html = EmailNotificationService.buildNotificationHtml({
      to: "user@alpha.test",
      subject: "Test",
      title: "Test",
      message: "Body",
      actionUrl: "javascript:alert(1)",
    });
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).not.toContain("<a href=");
  });
});
