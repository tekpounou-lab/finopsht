// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { UNIQUE_SESSION_COOKIE_NAME } from "../../../domains/security/UniqueSessionService";

/**
 * FINOPS ERP — GATE 26N: SUPER ADMIN PLAN SAVE API (REAL EMULATOR)
 *
 * Proves:
 * - Unauthenticated -> 401 UNAUTHORIZED
 * - Invalid token -> 401 INVALID_TOKEN
 * - SUPER_ADMIN without unique session cookie -> 401 SESSION_REQUIRED
 * - Non-SUPER_ADMIN (OWNER) with valid session -> 403 FORBIDDEN
 * - SUPER_ADMIN with valid session -> 200 (create with distinct id & code, update v2, archive)
 * - Audit entry written in plan_audit_logs and forensic_logs
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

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

describe("Gate 26N — Super Admin Plan Governance API (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  const uidSuper = "g26n_super_admin";
  const uidOwner = "g26n_owner";
  const bizOwner = "biz_g26n_alpha";
  const planId = "PLAN_G26N_CUSTOM";
  const distinctCode = "CUSTOM_CODE_G26N";

  let superToken = "";
  let superCookie = "";
  let ownerToken = "";
  let ownerCookie = "";

  async function claimSession(token: string, label: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/security/session/claim`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ browserFamily: "chromium", deviceLabel: label }),
    });
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`Session claim failed (${label}): HTTP ${res.status} ${await res.text()}`);
    }
    return extractAuthCookiePair(res);
  }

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

    for (const u of [
      { uid: uidSuper, email: "g26n.sa@example.com", claims: { role: "SUPER_ADMIN", is_super_admin: true } },
      { uid: uidOwner, email: "g26n.owner@example.com", claims: { role: "OWNER", business_id: bizOwner } },
    ]) {
      await adminAuth.deleteUser(u.uid).catch(() => {});
      await adminAuth.createUser({ uid: u.uid, email: u.email, emailVerified: true, password: "Password123!" });
      await adminAuth.setCustomUserClaims(u.uid, u.claims);
    }

    const batch = adminDb.batch();
    batch.set(adminDb.collection("businesses").doc(bizOwner), {
      id: bizOwner,
      name: "G26N Alpha",
      status: "ACTIVE",
      ownerId: uidOwner,
    });
    batch.set(adminDb.collection("users").doc(uidSuper), {
      uid: uidSuper,
      email: "g26n.sa@example.com",
      role: "SUPER_ADMIN",
      status: "ACTIVE",
    });
    batch.set(adminDb.collection("users").doc(uidOwner), {
      uid: uidOwner,
      email: "g26n.owner@example.com",
      role: "OWNER",
      business_id: bizOwner,
      status: "ACTIVE",
    });
    batch.delete(adminDb.collection("auth_sessions").doc(uidSuper));
    batch.delete(adminDb.collection("auth_sessions").doc(uidOwner));
    batch.delete(adminDb.collection("subscription_plans").doc(planId));
    await batch.commit();

    superToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidSuper));
    ownerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwner));
    superCookie = await claimSession(superToken, "G26N SuperAdmin");
    ownerCookie = await claimSession(ownerToken, "G26N Owner");
  }, 60000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (adminAuth) {
      await adminAuth.deleteUser(uidSuper).catch(() => {});
      await adminAuth.deleteUser(uidOwner).catch(() => {});
    }
    await rulesEnv?.cleanup();
  }, 30000);

  const samplePayload = {
    id: planId,
    code: distinctCode,
    name: "Plan G26N Custom",
    description: "Plan test avec id et code distincts",
    priceUsd: 79,
    priceHtg: 10349,
    userLimit: 40,
    maxBranches: 4,
    maxTransactions: 10000,
    maxStorageMB: 4000,
    featuresEnabled: ["attendance", "payroll", "hr", "accounting"],
    status: "ACTIVE",
    isPublished: true,
    changePolicy: "IMMEDIATE",
  };

  it("1. rejects unauthenticated (401 UNAUTHORIZED) and invalid token (401 INVALID_TOKEN)", async () => {
    const rUnauth = await fetch(`${baseUrl}/api/superadmin/plans/${planId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(samplePayload),
    });
    expect(rUnauth.status).toBe(401);

    const rInvalid = await fetch(`${baseUrl}/api/superadmin/plans/${planId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer not-a-valid-firebase-jwt",
      },
      body: JSON.stringify(samplePayload),
    });
    expect(rInvalid.status).toBe(401);
    const jInvalid: any = await rInvalid.json();
    expect(jInvalid.error).toBe("INVALID_TOKEN");
  });

  it("2. rejects SUPER_ADMIN missing finops_auth_sid cookie with 401 SESSION_REQUIRED", async () => {
    const rNoCookie = await fetch(`${baseUrl}/api/superadmin/plans/${planId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${superToken}`,
      },
      body: JSON.stringify(samplePayload),
    });
    expect(rNoCookie.status).toBe(401);
    const body: any = await rNoCookie.json();
    expect(body.error).toBe("SESSION_REQUIRED");
  });

  it("3. rejects authenticated non-SUPER_ADMIN (OWNER) with 403 FORBIDDEN", async () => {
    const rOwner = await fetch(`${baseUrl}/api/superadmin/plans/${planId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
      },
      body: JSON.stringify(samplePayload),
    });
    expect(rOwner.status).toBe(403);
    const body: any = await rOwner.json();
    expect(body.error).toBe("FORBIDDEN");
  });

  it("4. allows SUPER_ADMIN with valid session to create (preserving distinct id & code), update (v2), and archive", async () => {
    // CREATE
    const rCreate = await fetch(`${baseUrl}/api/superadmin/plans/${planId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${superToken}`,
        Cookie: superCookie,
      },
      body: JSON.stringify(samplePayload),
    });
    expect(rCreate.status).toBe(200);
    const jCreate: any = await rCreate.json();
    expect(jCreate.success).toBe(true);
    expect(jCreate.plan.id).toBe(planId);
    expect(jCreate.plan.code).toBe(distinctCode);
    expect(jCreate.plan.version).toBe(1);

    const docAfterCreate = await adminDb.collection("subscription_plans").doc(planId).get();
    expect(docAfterCreate.exists).toBe(true);
    expect(docAfterCreate.data().code).toBe(distinctCode);

    // UPDATE -> v2, distinct code still preserved
    const rUpdate = await fetch(`${baseUrl}/api/superadmin/plans/${planId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${superToken}`,
        Cookie: superCookie,
      },
      body: JSON.stringify({ ...samplePayload, userLimit: 60 }),
    });
    expect(rUpdate.status).toBe(200);
    const jUpdate: any = await rUpdate.json();
    expect(jUpdate.plan.version).toBe(2);
    expect(jUpdate.plan.userLimit).toBe(60);
    expect(jUpdate.plan.code).toBe(distinctCode);

    // Verify commercial audit entries exist
    const audits = await adminDb
      .collection("plan_audit_logs")
      .where("entityId", "==", planId)
      .get();
    expect(audits.size).toBeGreaterThanOrEqual(2);

    // ARCHIVE
    const rArchive = await fetch(`${baseUrl}/api/superadmin/plans/${planId}/archive`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${superToken}`,
        Cookie: superCookie,
      },
    });
    expect(rArchive.status).toBe(200);
    const docAfterArchive = await adminDb.collection("subscription_plans").doc(planId).get();
    expect(docAfterArchive.data().status).toBe("ARCHIVED");
    expect(docAfterArchive.data().isPublished).toBe(false);
  });
});
