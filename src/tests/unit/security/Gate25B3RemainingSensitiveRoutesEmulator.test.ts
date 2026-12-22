// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
} from "../../../domains/security/UniqueSessionService";

/**
 * FINOPS ERP — GATE 25B-3: REMAINING SENSITIVE ROUTES EMULATOR SUITE
 *
 * Tests the ACTUAL `createApp()` Express server against:
 * - Auth Emulator: 127.0.0.1:9099
 * - Firestore Emulator: 127.0.0.1:8088
 * - Project: `demo-finops-gate25b` (`FINOPS_EMULATOR_ONLY=true`)
 *
 * Verifies every newly protected family (maintenance, invitations admin, superadmin
 * governance, subscriptions/select-plan, kyc mutations, currency rates, analytics alerts,
 * staff badges lifecycle) AND confirms pre-tenant / read-only / CFO / verify endpoints
 * remain accessible without being blocked by FTDS.
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25b3_alpha";
const BIZ_FREE = "biz_g25b3_free";

async function signInWithCustomTokenEmulator(customToken: string): Promise<string> {
  const res = await fetch(
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  if (!res.ok) throw new Error(`Auth Emulator signIn failed: HTTP ${res.status}`);
  const data: any = await res.json();
  return data.idToken;
}

function extractAuthCookiePair(response: Response): string {
  const rawSetCookie = response.headers.get("set-cookie") || "";
  const match = rawSetCookie.match(new RegExp(`${UNIQUE_SESSION_COOKIE_NAME}=([^;\\s,]+)`));
  return match ? `${UNIQUE_SESSION_COOKIE_NAME}=${match[1]}` : "";
}

describe("Gate 25B-3 — Remaining Sensitive Routes FTDS Coverage (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  let ownerToken: string;
  let empToken: string;
  let freeOwnerToken: string;
  let superAdminToken: string;

  const uidOwner = "g25b3_owner";
  const uidEmp = "g25b3_emp";
  const uidFree = "g25b3_free_owner";
  const uidSuper = "g25b3_super";

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;

    rulesEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host: FIRESTORE_HOST, port: FIRESTORE_PORT },
    });

    const { getAdminAuth, getAdminFirestore } = await import("../../../lib/firebaseAdmin");
    adminAuth = getAdminAuth();
    adminDb = getAdminFirestore();

    const { createApp } = await import("../../../../server");
    const app = await createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

    const defs = [
      { uid: uidOwner, email: "owner@g25b3.test", claims: { business_id: BIZ_ALPHA, role: "OWNER" } },
      { uid: uidEmp, email: "emp@g25b3.test", claims: { business_id: BIZ_ALPHA, role: "EMPLOYEE" } },
      { uid: uidFree, email: "free@g25b3.test", claims: { business_id: BIZ_FREE, role: "OWNER" } },
      { uid: uidSuper, email: "super@g25b3.test", claims: { role: "SUPER_ADMIN", is_super_admin: true } },
    ];
    for (const d of defs) {
      await adminAuth.deleteUser(d.uid).catch(() => {});
      await adminAuth.createUser({ uid: d.uid, email: d.email, emailVerified: true });
      await adminAuth.setCustomUserClaims(d.uid, d.claims);
    }

    ownerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwner));
    empToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidEmp));
    freeOwnerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidFree));
    superAdminToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidSuper));
  }, 45000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (adminAuth) {
      for (const uid of [uidOwner, uidEmp, uidFree, uidSuper]) {
        await adminAuth.deleteUser(uid).catch(() => {});
      }
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    await rulesEnv.clearFirestore();
    const batch = adminDb.batch();
    for (const [bizId, ownerUid, plan] of [
      [BIZ_ALPHA, uidOwner, "ENTERPRISE"],
      [BIZ_FREE, uidFree, "FREE"],
    ] as const) {
      batch.set(adminDb.collection("businesses").doc(bizId), {
        id: bizId,
        name: `Test ${bizId}`,
        status: "ACTIVE",
        ownerId: ownerUid,
        plan,
      });
      batch.set(adminDb.collection("subscriptions").doc(bizId), {
        business_id: bizId,
        businessId: bizId,
        plan,
        status: "ACTIVE",
      });
    }
    for (const [uid, email, biz, role] of [
      [uidOwner, "owner@g25b3.test", BIZ_ALPHA, "OWNER"],
      [uidEmp, "emp@g25b3.test", BIZ_ALPHA, "EMPLOYEE"],
      [uidFree, "free@g25b3.test", BIZ_FREE, "OWNER"],
      [uidSuper, "super@g25b3.test", "", "SUPER_ADMIN"],
    ] as const) {
      batch.set(adminDb.collection("users").doc(uid), {
        uid,
        email,
        ...(biz ? { business_id: biz, businessId: biz } : {}),
        role,
        accountStatus: "ACTIVE",
      });
      if (biz) {
        batch.set(adminDb.collection("memberships").doc(`${biz}_${uid}`), {
          uid,
          business_id: biz,
          businessId: biz,
          role,
          status: "ACTIVE",
        });
      }
    }
    await batch.commit();
  }, 30000);

  async function claim(token: string, deviceId: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/security/session/claim`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ deviceId }),
    });
    expect(res.status).toBe(201);
    return extractAuthCookiePair(res);
  }

  const protectedTargets: Array<{
    family: string;
    method: string;
    path: string;
    body?: any;
    asSuperAdmin?: boolean;
  }> = [
    { family: "maintenance", method: "POST", path: "/api/maintenance/prune-snapshots", body: { businessId: BIZ_ALPHA } },
    { family: "maintenance", method: "POST", path: "/api/maintenance/ssot-cleanup", body: { businessId: BIZ_ALPHA } },
    { family: "invitations", method: "POST", path: "/api/invitations/send", body: { businessId: BIZ_ALPHA, email: "x@g25b3.test", role: "EMPLOYEE" } },
    { family: "invitations", method: "GET", path: "/api/invitations/inv_probe/link" },
    { family: "invitations", method: "POST", path: "/api/invitations/inv_probe/resend", body: {} },
    { family: "superadmin", method: "PUT", path: "/api/superadmin/plans/starter", body: {}, asSuperAdmin: true },
    { family: "superadmin", method: "POST", path: "/api/superadmin/plans/starter/archive", body: {}, asSuperAdmin: true },
    { family: "superadmin", method: "PUT", path: `/api/superadmin/tenants/${BIZ_ALPHA}/overrides`, body: {}, asSuperAdmin: true },
    { family: "subscriptions", method: "POST", path: "/api/subscriptions/select-plan", body: { businessId: BIZ_ALPHA, plan: "STARTER" } },
    { family: "kyc", method: "POST", path: "/api/kyc/submit", body: { businessId: BIZ_ALPHA } },
    { family: "kyc", method: "POST", path: `/api/kyc/${BIZ_ALPHA}/review`, body: { decision: "APPROVED" }, asSuperAdmin: true },
    { family: "kyc", method: "POST", path: "/api/kyc/upload", body: { businessId: BIZ_ALPHA } },
    { family: "currency", method: "POST", path: "/api/currency/rates", body: { businessId: BIZ_ALPHA } },
    { family: "currency", method: "POST", path: "/api/currency/daily-grid", body: { businessId: BIZ_ALPHA } },
    { family: "analytics", method: "POST", path: "/api/analytics/alerts/status", body: { businessId: BIZ_ALPHA } },
    { family: "badges", method: "POST", path: "/api/staff/badges/generate", body: { businessId: BIZ_ALPHA } },
    { family: "badges", method: "POST", path: "/api/staff/badges/b_1/activate", body: { businessId: BIZ_ALPHA } },
    { family: "badges", method: "POST", path: "/api/staff/badges/b_1/revoke", body: { businessId: BIZ_ALPHA } },
  ];

  it("1. rejects ALL 18 protected endpoints when FTDS session is missing or invalid", async () => {
    const invalidCookie = `${UNIQUE_SESSION_COOKIE_NAME}=ftds_${"a".repeat(64)}`;
    for (const t of protectedTargets) {
      const token = t.asSuperAdmin ? superAdminToken : ownerToken;
      const headersBase: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "XMLHttpRequest",
      };
      if (t.method !== "GET") headersBase["Content-Type"] = "application/json";

      // Missing cookie -> 401 SESSION_REQUIRED
      const rMissing = await fetch(`${baseUrl}${t.path}`, {
        method: t.method,
        headers: headersBase,
        body: t.method !== "GET" ? JSON.stringify(t.body || {}) : undefined,
      });
      expect(rMissing.status, `${t.family} ${t.method} ${t.path} missing`).toBe(401);
      expect((await rMissing.json()).code).toBe("SESSION_REQUIRED");

      // Invalid cookie -> 401 SESSION_REQUIRED or SESSION_INVALID (doc absent -> SESSION_REQUIRED)
      const rInvalid = await fetch(`${baseUrl}${t.path}`, {
        method: t.method,
        headers: { ...headersBase, Cookie: invalidCookie },
        body: t.method !== "GET" ? JSON.stringify(t.body || {}) : undefined,
      });
      expect(rInvalid.status, `${t.family} ${t.method} ${t.path} invalid`).toBe(401);
    }
  }, 45000);

  it("2. accepts valid sessions, rejects expired/revoked sessions, enforces RBAC & entitlement, and preserves read-only/pre-tenant/CFO/verify routes", async () => {
    const ownerCookie = await claim(ownerToken, "dev_owner");
    const superCookie = await claim(superAdminToken, "dev_super");
    const empCookie = await claim(empToken, "dev_emp");
    const freeCookie = await claim(freeOwnerToken, "dev_free");

    // Valid sessions clear requireActiveUniqueSession across families
    for (const [method, path, token, cookie, body] of [
      ["GET", "/api/invitations/inv_probe/link", ownerToken, ownerCookie, undefined],
      ["POST", "/api/currency/rates", ownerToken, ownerCookie, { businessId: BIZ_ALPHA }],
      ["POST", "/api/analytics/alerts/status", ownerToken, ownerCookie, { businessId: BIZ_ALPHA }],
      ["POST", "/api/staff/badges/generate", ownerToken, ownerCookie, { businessId: BIZ_ALPHA }],
      ["PUT", `/api/superadmin/tenants/${BIZ_ALPHA}/overrides`, superAdminToken, superCookie, {}],
    ] as const) {
      const r = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Cookie: cookie,
          "X-Requested-With": "XMLHttpRequest",
          ...(method !== "GET" ? { "Content-Type": "application/json" } : {}),
        },
        body: method !== "GET" ? JSON.stringify(body) : undefined,
      });
      const b: any = await r.json().catch(() => ({}));
      expect(
        ["SESSION_REQUIRED", "SESSION_INVALID", "SESSION_EXPIRED", "SESSION_REVOKED", "SESSION_RELEASED"],
        `${method} ${path} should pass FTDS middleware`
      ).not.toContain(b?.code);
    }

    // Expired session rejected on protected route
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidOwner).update({
      expiresAtMs: Date.now() - 60_000,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const rExpired = await fetch(`${baseUrl}/api/currency/rates`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA }),
    });
    expect(rExpired.status).toBe(401);
    expect((await rExpired.json()).code).toBe("SESSION_EXPIRED");

    // Revoked session rejected on protected route
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidOwner).update({
      status: "REVOKED",
      expiresAtMs: Date.now() + 600_000,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const rRevoked = await fetch(`${baseUrl}/api/invitations/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, email: "x@g25b3.test", role: "EMPLOYEE" }),
    });
    expect(rRevoked.status).toBe(401);
    expect((await rRevoked.json()).code).toBe("SESSION_REVOKED");

    // RBAC refusal: EMPLOYEE denied on superadmin plan route (403)
    const rRbacSuper = await fetch(`${baseUrl}/api/superadmin/plans/starter`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({}),
    });
    expect(rRbacSuper.status).toBe(403);

    // Entitlement refusal: FREE plan denied on /api/analytics/alerts/status (bi module)
    const rNoEnt = await fetch(`${baseUrl}/api/analytics/alerts/status`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeOwnerToken}`,
        Cookie: freeCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_FREE }),
    });
    expect(rNoEnt.status).toBe(403);

    // Non-blocked routes remain accessible WITHOUT FTDS cookie:
    // 1. Public catalog
    const rPlans = await fetch(`${baseUrl}/api/subscriptions/plans`);
    expect(rPlans.status).toBe(200);
    // 2. Pre-tenant lookup
    const rLookup = await fetch(`${baseUrl}/api/invitations/lookup?token=nonexistent_probe`);
    expect(rLookup.status).toBe(404);
    // 3. Read-only entitlements check
    const rEnt = await fetch(`${baseUrl}/api/subscriptions/entitlements`, {
      headers: { Authorization: `Bearer ${empToken}` },
    });
    expect(rEnt.status).toBe(200);
    // 4. Read-only KYC status
    const rKycStatus = await fetch(`${baseUrl}/api/kyc/status`, {
      headers: { Authorization: `Bearer ${empToken}` },
    });
    expect(rKycStatus.status).not.toBe(401);
    // 5. Kiosk badge verify (non-mutating)
    const rVerify = await fetch(`${baseUrl}/api/staff/badges/verify`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, badgeId: "b_none", signature: "sig" }),
    });
    expect(rVerify.status).not.toBe(401);
    // 6. AI CFO narrative (non-mutating, already auth + entitlement gated)
    const rCfo = await fetch(`${baseUrl}/api/cfo/narrative`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA }),
    });
    expect(rCfo.status).not.toBe(401);
    // 7. Forensic logs remain writable without FTDS cookie
    const rForensic = await fetch(`${baseUrl}/api/audit/forensic-logs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ business_id: BIZ_ALPHA, action: "G25B3_DENIAL_LOG", details: "ok" }),
    });
    expect([200, 201]).toContain(rForensic.status);
  }, 45000);
});
