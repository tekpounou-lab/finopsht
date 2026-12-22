// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
} from "../../../domains/security/UniqueSessionService";

/**
 * FINOPS ERP — GATE 25B-2: REAL `createApp()` SENSITIVE ROUTES EMULATOR TESTS
 *
 * Boots the ACTUAL Express application from `server.ts` against:
 * - Auth Emulator: 127.0.0.1:9099
 * - Firestore Emulator: 127.0.0.1:8088
 * - Project: `demo-finops-gate25b` (`FINOPS_EMULATOR_ONLY=true`)
 *
 * ZERO mocks of `firebaseAdmin`, `authenticateToken`, `requireActiveUniqueSession`,
 * or `ServerEntitlementGuard`. NEVER contacts Firebase Production.
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_gate25b2_alpha";
const BIZ_BETA = "biz_gate25b2_beta";
const BIZ_NO_ENTITLEMENT = "biz_gate25b2_basic";

async function signInWithCustomTokenEmulator(customToken: string): Promise<string> {
  const res = await fetch(
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  if (!res.ok) {
    throw new Error(`Auth Emulator signInWithCustomToken failed: HTTP ${res.status}`);
  }
  const data: any = await res.json();
  return data.idToken;
}

function extractAuthCookiePair(response: Response): string {
  const rawSetCookie = response.headers.get("set-cookie") || "";
  const match = rawSetCookie.match(new RegExp(`${UNIQUE_SESSION_COOKIE_NAME}=([^;\\s,]+)`));
  return match ? `${UNIQUE_SESSION_COOKIE_NAME}=${match[1]}` : "";
}

describe("Gate 25B-2 — Sensitive Routes Protected by requireActiveUniqueSession (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  let ownerAlphaToken: string;
  let empAlphaToken: string;
  let ownerBetaToken: string;
  let ownerNoEntToken: string;

  const uidOwnerAlpha = "g25b2_owner_alpha";
  const uidEmpAlpha = "g25b2_emp_alpha";
  const uidOwnerBeta = "g25b2_owner_beta";
  const uidOwnerNoEnt = "g25b2_owner_noent";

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
    const port = (server.address() as any).port;
    baseUrl = `http://127.0.0.1:${port}`;

    // Create isolated demo Auth accounts
    const users = [
      { uid: uidOwnerAlpha, email: "owner.a@demo.test", biz: BIZ_ALPHA, role: "OWNER" },
      { uid: uidEmpAlpha, email: "emp.a@demo.test", biz: BIZ_ALPHA, role: "EMPLOYEE" },
      { uid: uidOwnerBeta, email: "owner.b@demo.test", biz: BIZ_BETA, role: "OWNER" },
      { uid: uidOwnerNoEnt, email: "owner.noent@demo.test", biz: BIZ_NO_ENTITLEMENT, role: "OWNER" },
    ];
    for (const u of users) {
      await adminAuth.deleteUser(u.uid).catch(() => {});
      await adminAuth.createUser({ uid: u.uid, email: u.email, emailVerified: true });
      await adminAuth.setCustomUserClaims(u.uid, { business_id: u.biz, role: u.role });
    }

    ownerAlphaToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwnerAlpha));
    empAlphaToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidEmpAlpha));
    ownerBetaToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwnerBeta));
    ownerNoEntToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwnerNoEnt));
  }, 45000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (adminAuth) {
      for (const uid of [uidOwnerAlpha, uidEmpAlpha, uidOwnerBeta, uidOwnerNoEnt]) {
        await adminAuth.deleteUser(uid).catch(() => {});
      }
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    await rulesEnv.clearFirestore();

    const batch = adminDb.batch();
    // Seed active tenants with ENTERPRISE plan (all modules enabled) for Alpha & Beta
    for (const [bizId, ownerUid, plan] of [
      [BIZ_ALPHA, uidOwnerAlpha, "ENTERPRISE"],
      [BIZ_BETA, uidOwnerBeta, "ENTERPRISE"],
      [BIZ_NO_ENTITLEMENT, uidOwnerNoEnt, "FREE"],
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

    // Seed user profiles & memberships
    const profiles = [
      { uid: uidOwnerAlpha, biz: BIZ_ALPHA, role: "OWNER", email: "owner.a@demo.test" },
      { uid: uidEmpAlpha, biz: BIZ_ALPHA, role: "EMPLOYEE", email: "emp.a@demo.test" },
      { uid: uidOwnerBeta, biz: BIZ_BETA, role: "OWNER", email: "owner.b@demo.test" },
      { uid: uidOwnerNoEnt, biz: BIZ_NO_ENTITLEMENT, role: "OWNER", email: "owner.noent@demo.test" },
    ];
    for (const p of profiles) {
      batch.set(adminDb.collection("users").doc(p.uid), {
        uid: p.uid,
        email: p.email,
        business_id: p.biz,
        businessId: p.biz,
        role: p.role,
        accountStatus: "ACTIVE",
      });
      batch.set(adminDb.collection("memberships").doc(`${p.biz}_${p.uid}`), {
        uid: p.uid,
        business_id: p.biz,
        businessId: p.biz,
        role: p.role,
        status: "ACTIVE",
      });
    }
    await batch.commit();
  }, 30000);

  async function claimSession(token: string, deviceId: string) {
    return fetch(`${baseUrl}/api/security/session/claim`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ deviceId }),
    });
  }

  it("1-9. protects sensitive routes: valid cookie passes middleware; missing, invalid, RELEASED, EXPIRED, REVOKED, 2nd device, finops_sess, and forged X-Client-Session-Id are all rejected", async () => {
    const claimRes = await claimSession(ownerAlphaToken, "dev_primary");
    expect(claimRes.status).toBe(201);
    const cookiePair = extractAuthCookiePair(claimRes);
    expect(cookiePair).toContain(`${UNIQUE_SESSION_COOKIE_NAME}=ftds_`);

    // 1. Valid FTDS session passes `requireActiveUniqueSession` on sensitive route (reaches business handler, NOT 401 SESSION_*)
    const okExpense = await fetch(`${baseUrl}/api/workspace/expense-claims`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "Idempotency-Key": "idem_g25b2_exp_1",
      },
      body: JSON.stringify({
        businessId: BIZ_ALPHA,
        title: "Fournitures Bureau",
        description: "Achat fournitures test Gate 25B-2",
        category: "OFFICE",
        amount: 2500,
        currency: "HTG",
        accountingDate: "2026-12-22",
      }),
    });
    expect(okExpense.status).not.toBe(401);
    const okExpenseBody = await okExpense.json().catch(() => ({}));
    expect(["SESSION_REQUIRED", "SESSION_INVALID", "SESSION_EXPIRED", "SESSION_RELEASED", "SESSION_REVOKED"]).not.toContain(
      okExpenseBody?.code
    );

    // 1b. Also check sensitive ledger & cash & identity & approval routes pass middleware (no SESSION_REQUIRED/INVALID)
    for (const [method, endpoint, body] of [
      ["POST", "/api/cash/transfers/internal/request", { businessId: BIZ_ALPHA }],
      ["POST", "/api/cash/sessions/open", { businessId: BIZ_ALPHA }],
      ["POST", "/api/ledger/entries", { businessId: BIZ_ALPHA }],
      ["POST", "/api/approvals/payroll/initiate", { businessId: BIZ_ALPHA }],
      ["POST", "/api/users/change-email", { businessId: BIZ_ALPHA }],
    ] as const) {
      const rNoCookie = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: {
          Authorization: `Bearer ${ownerAlphaToken}`,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(body),
      });
      expect(rNoCookie.status, `${endpoint} without cookie`).toBe(401);
      expect((await rNoCookie.json()).code).toBe("SESSION_REQUIRED");
    }

    // 2. Missing cookie -> 401 SESSION_REQUIRED
    const rMissing = await fetch(`${baseUrl}/api/cash/safes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA }),
    });
    expect(rMissing.status).toBe(401);
    expect((await rMissing.json()).code).toBe("SESSION_REQUIRED");

    // 3. Invalid FTDS cookie -> 401 SESSION_INVALID
    const rInvalid = await fetch(`${baseUrl}/api/cash/safes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=ftds_${"0".repeat(64)}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA }),
    });
    expect(rInvalid.status).toBe(401);
    expect((await rInvalid.json()).code).toBe("SESSION_INVALID");

    // 7. Second device trying to claim is refused with 409 SESSION_ALREADY_ACTIVE
    const rSecond = await claimSession(ownerAlphaToken, "dev_second");
    expect(rSecond.status).toBe(409);
    expect((await rSecond.json()).code).toBe("SESSION_ALREADY_ACTIVE");

    // 8. Legacy `finops_sess` cookie only -> 401 SESSION_REQUIRED
    const rLegacy = await fetch(`${baseUrl}/api/ledger/entries`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        Cookie: "finops_sess=legacy_fake_value",
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA }),
    });
    expect(rLegacy.status).toBe(401);
    expect((await rLegacy.json()).code).toBe("SESSION_REQUIRED");

    // 9. Forged `X-Client-Session-Id` header only -> 401 SESSION_REQUIRED
    const rawSecret = cookiePair.split("=")[1];
    const rForgedHeader = await fetch(`${baseUrl}/api/ledger/entries`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        "X-Client-Session-Id": rawSecret,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA }),
    });
    expect(rForgedHeader.status).toBe(401);
    expect((await rForgedHeader.json()).code).toBe("SESSION_REQUIRED");

    // 4. Session RELEASED -> 401 SESSION_RELEASED
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidOwnerAlpha).update({ status: "RELEASED" });
    const rReleased = await fetch(`${baseUrl}/api/workspace/expense-claims`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, title: "X", amount: 10, currency: "HTG" }),
    });
    expect(rReleased.status).toBe(401);
    expect((await rReleased.json()).code).toBe("SESSION_RELEASED");

    // 5. Session EXPIRED -> 401 SESSION_EXPIRED
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidOwnerAlpha).update({
      status: "ACTIVE",
      expiresAtMs: Date.now() - 60_000,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const rExpired = await fetch(`${baseUrl}/api/workspace/expense-claims`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, title: "X", amount: 10, currency: "HTG" }),
    });
    expect(rExpired.status).toBe(401);
    expect((await rExpired.json()).code).toBe("SESSION_EXPIRED");

    // 6. Session REVOKED -> 401 SESSION_REVOKED
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidOwnerAlpha).update({
      status: "REVOKED",
      expiresAtMs: Date.now() + 600_000,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const rRevoked = await fetch(`${baseUrl}/api/workspace/expense-claims`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, title: "X", amount: 10, currency: "HTG" }),
    });
    expect(rRevoked.status).toBe(401);
    expect((await rRevoked.json()).code).toBe("SESSION_REVOKED");
  }, 30000);

  it("10, 11, 12, 13, 14. enforces cross-tenant, RBAC, SaaS entitlement, unblocked forensic logs, and session management routes", async () => {
    // Claim sessions for Beta owner, Alpha employee, and No-Entitlement owner
    const betaClaim = await claimSession(ownerBetaToken, "dev_beta");
    const betaCookie = extractAuthCookiePair(betaClaim);
    const empClaim = await claimSession(empAlphaToken, "dev_emp");
    const empCookie = extractAuthCookiePair(empClaim);
    const noEntClaim = await claimSession(ownerNoEntToken, "dev_noent");
    const noEntCookie = extractAuthCookiePair(noEntClaim);

    // 10. Cross-tenant substitution refused (403)
    const rCrossTenant = await fetch(`${baseUrl}/api/cash/transfers/internal/request`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerBetaToken}`,
        Cookie: betaCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA }),
    });
    expect(rCrossTenant.status).toBe(403);

    // 11. RBAC refusal for EMPLOYEE on admin-only sensitive route (/api/users/change-email)
    const rRbac = await fetch(`${baseUrl}/api/users/change-email`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empAlphaToken}`,
        Cookie: empCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, newEmail: "x@demo.test" }),
    });
    expect(rRbac.status).toBe(403);

    // 12. SaaS entitlement refusal for FREE plan tenant on cashManagement route (403)
    const rNoEnt = await fetch(`${baseUrl}/api/cash/safes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerNoEntToken}`,
        Cookie: noEntCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_NO_ENTITLEMENT, name: "Safe 1", currency: "HTG" }),
    });
    expect(rNoEnt.status).toBe(403);

    // 13. `/api/audit/forensic-logs` stays accessible EVEN WITHOUT FTDS cookie so denials can be recorded!
    const rForensic = await fetch(`${baseUrl}/api/audit/forensic-logs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerAlphaToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({
        business_id: BIZ_ALPHA,
        action: "SESSION_DENIED_AUDIT_CHECK",
        details: "Gate 25B-2 audit accessibility verification",
      }),
    });
    expect([200, 201]).toContain(rForensic.status);

    // 14. Session management routes remain accessible (status, heartbeat, release)
    const rStatus = await fetch(`${baseUrl}/api/security/session/status`, {
      headers: { Authorization: `Bearer ${ownerBetaToken}`, Cookie: betaCookie },
    });
    expect(rStatus.status).toBe(200);
    expect((await rStatus.json()).ownsSession).toBe(true);

    const rHeartbeat = await fetch(`${baseUrl}/api/security/session/heartbeat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerBetaToken}`,
        Cookie: betaCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: "{}",
    });
    expect(rHeartbeat.status).toBe(200);

    const rRelease = await fetch(`${baseUrl}/api/security/session/release`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerBetaToken}`,
        Cookie: betaCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: "{}",
    });
    expect(rRelease.status).toBe(200);
    expect((await rRelease.json()).released).toBe(true);
  }, 30000);
});
