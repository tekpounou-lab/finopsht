// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import { UNIQUE_SESSION_COOKIE_NAME } from "../../../domains/security/UniqueSessionService";
import { DEFAULT_SUBSCRIPTION_PLANS } from "../../../constants/subscriptionPlans";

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

describe("Gate 26I-F — Standard Plans Sync via Gate 26N Backend (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;

  const uidSuper = "g26if_super_admin";
  const uidOwner = "g26if_owner";
  const bizOwner = "biz_g26if_alpha";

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

  async function clearPlanDocs() {
    for (const plan of DEFAULT_SUBSCRIPTION_PLANS) {
      await adminDb.collection("subscription_plans").doc(plan.id).delete().catch(() => {});
    }
    const audits = await adminDb
      .collection("plan_audit_logs")
      .where("actorUid", "==", uidSuper)
      .get();
    if (!audits.empty) {
      const batch = adminDb.batch();
      audits.docs.forEach((d: any) => batch.delete(d.ref));
      await batch.commit();
    }
  }

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;

    const { getAdminAuth, getAdminFirestore } = await import("../../../lib/firebaseAdmin");
    adminAuth = getAdminAuth();
    adminDb = getAdminFirestore();

    const { createApp } = await import("../../../../server");
    const app = await createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

    for (const u of [
      { uid: uidSuper, email: "g26if.sa@example.com", claims: { role: "SUPER_ADMIN", is_super_admin: true } },
      { uid: uidOwner, email: "g26if.owner@example.com", claims: { role: "OWNER", business_id: bizOwner } },
    ]) {
      await adminAuth.deleteUser(u.uid).catch(() => {});
      await adminAuth.createUser({ uid: u.uid, email: u.email, emailVerified: true, password: "Password123!" });
      await adminAuth.setCustomUserClaims(u.uid, u.claims);
    }

    const batch = adminDb.batch();
    batch.set(adminDb.collection("businesses").doc(bizOwner), {
      id: bizOwner,
      name: "G26IF Alpha",
      status: "ACTIVE",
      ownerId: uidOwner,
    });
    batch.set(adminDb.collection("users").doc(uidSuper), {
      uid: uidSuper,
      email: "g26if.sa@example.com",
      role: "SUPER_ADMIN",
      status: "ACTIVE",
    });
    batch.set(adminDb.collection("users").doc(uidOwner), {
      uid: uidOwner,
      email: "g26if.owner@example.com",
      role: "OWNER",
      business_id: bizOwner,
      status: "ACTIVE",
    });
    await batch.commit();
    await clearPlanDocs();

    superToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidSuper));
    superCookie = await claimSession(superToken, "G26IF SA Browser");

    ownerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwner));
    ownerCookie = await claimSession(ownerToken, "G26IF Owner Browser");
  }, 60_000);

  afterAll(async () => {
    await clearPlanDocs().catch(() => {});
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("denies non-SUPER_ADMIN (OWNER) with 403 and writes zero plan or audit documents", async () => {
    const plan = DEFAULT_SUBSCRIPTION_PLANS[0];
    const res = await fetch(`${baseUrl}/api/superadmin/plans/${encodeURIComponent(plan.id)}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
      },
      body: JSON.stringify(plan),
    });

    expect(res.status).toBe(403);
    const snap = await adminDb.collection("subscription_plans").doc(plan.id).get();
    expect(snap.exists).toBe(false);
    const audits = await adminDb
      .collection("plan_audit_logs")
      .where("actorUid", "==", uidOwner)
      .get();
    expect(audits.size).toBe(0);
  });

  it("syncs all 6 standard plans for SUPER_ADMIN, persists audit logs and lastModifiedBy, preserves id/code, and stays idempotent on repeat", async () => {
    const expectedIds = DEFAULT_SUBSCRIPTION_PLANS.map((p) => p.id).sort();

    // First sync
    for (const plan of DEFAULT_SUBSCRIPTION_PLANS) {
      const res = await fetch(`${baseUrl}/api/superadmin/plans/${encodeURIComponent(plan.id)}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${superToken}`,
          Cookie: superCookie,
        },
        body: JSON.stringify(plan),
      });
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.success).toBe(true);
      expect(body.plan.id).toBe(plan.id);
      expect(body.plan.code).toBe(plan.code || plan.id);
      expect(body.plan.version).toBe(1);
      expect(body.plan.lastModifiedBy?.uid).toBe(uidSuper);
    }

    // Re-read directly from Firestore Emulator
    const afterFirst = await Promise.all(
      expectedIds.map((id) => adminDb.collection("subscription_plans").doc(id).get())
    );
    expect(afterFirst.every((d: any) => d.exists)).toBe(true);
    for (const docSnap of afterFirst) {
      const data = docSnap.data();
      expect(data.lastModifiedBy?.uid).toBe(uidSuper);
      expect(data.version).toBe(1);
    }

    const auditsAfterFirst = await adminDb
      .collection("plan_audit_logs")
      .where("actorUid", "==", uidSuper)
      .get();
    expect(auditsAfterFirst.size).toBe(6);

    // Second sync (idempotency: still exactly 6 docs, backend bumps version to 2, adds audit entries)
    for (const plan of DEFAULT_SUBSCRIPTION_PLANS) {
      const res = await fetch(`${baseUrl}/api/superadmin/plans/${encodeURIComponent(plan.id)}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${superToken}`,
          Cookie: superCookie,
        },
        body: JSON.stringify(plan),
      });
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.plan.id).toBe(plan.id);
      expect(body.plan.code).toBe(plan.code || plan.id);
      expect(body.plan.version).toBe(2);
    }

    const allPlansSnap = await adminDb.collection("subscription_plans").get();
    const g26ifIds = allPlansSnap.docs
      .map((d: any) => d.id)
      .filter((id: string) => expectedIds.includes(id))
      .sort();
    expect(g26ifIds).toEqual(expectedIds);
    expect(g26ifIds).toHaveLength(6);

    const auditsAfterSecond = await adminDb
      .collection("plan_audit_logs")
      .where("actorUid", "==", uidSuper)
      .get();
    expect(auditsAfterSecond.size).toBe(12);
  });
});
