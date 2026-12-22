// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
} from "../../../domains/security/UniqueSessionService";

/**
 * FINOPS ERP — GATE 25B-6B: COMMISSION_PLAN_ID OMISSION & INTEGRITY (REAL EMULATOR)
 *
 * Tests the ACTUAL `createApp()` Express server against:
 * - Auth Emulator: 127.0.0.1:9099
 * - Firestore Emulator: 127.0.0.1:8088
 * - Project: `demo-finops-gate25b` (`FINOPS_EMULATOR_ONLY=true`)
 * - NO `ignoreUndefinedProperties` enabled (mirrors production firebaseAdmin.ts)
 *
 * Verifies:
 * 1. Vendeur WITHOUT applicable commission plan: 201, `commission_plan_id` omitted in Firestore.
 * 2. Vendeur WITH applicable commission plan (5% RETAIL_SALES): 201, `commission_plan_id` preserved.
 * 3. Amount & commission calculation integrity (`amount=1000`, `rate=0.05`, `commission=50`).
 * 4. Idempotent replay (same `X-Idempotency-Key` -> 200 `replayed: true`, same `transactionId`, no duplicate).
 * 5. Negative FTDS session enforcement (missing / expired / revoked -> 401).
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25b6b_alpha";
const BRANCH_ID = "br_g25b6b_1";
const PLAN_ID = "plan_g25b6b_5pct";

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

describe("Gate 25B-6B — Workspace Sales commission_plan_id Fix (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  let noPlanToken: string;
  let withPlanToken: string;

  const uidNoPlan = "g25b6b_vendeur_noplan";
  const uidWithPlan = "g25b6b_vendeur_withplan";

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_only_forensic_hmac_secret_gate25b6b_32chars_min";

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

    for (const [uid, email] of [
      [uidNoPlan, "noplan@g25b6b.test"],
      [uidWithPlan, "withplan@g25b6b.test"],
    ] as const) {
      await adminAuth.deleteUser(uid).catch(() => {});
      await adminAuth.createUser({ uid, email, emailVerified: true });
      await adminAuth.setCustomUserClaims(uid, { business_id: BIZ_ALPHA, role: "EMPLOYEE" });
    }

    noPlanToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidNoPlan));
    withPlanToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidWithPlan));
  }, 45000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (adminAuth) {
      for (const uid of [uidNoPlan, uidWithPlan]) {
        await adminAuth.deleteUser(uid).catch(() => {});
      }
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    await rulesEnv.clearFirestore();
    // Clean named Firestore database collections via adminDb (rulesEnv.clearFirestore targets default DB)
    const oldTx = await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get();
    if (oldTx.docs.length > 0) {
      const cleanupBatch = adminDb.batch();
      for (const d of oldTx.docs) cleanupBatch.delete(d.ref);
      await cleanupBatch.commit();
    }
    const batch = adminDb.batch();

    batch.set(adminDb.collection("businesses").doc(BIZ_ALPHA), {
      id: BIZ_ALPHA,
      name: "Gate 25B-6B Commerce",
      status: "ACTIVE",
      plan: "ENTERPRISE",
      currency: "HTG",
      timezone: "America/Port-au-Prince",
    });
    batch.set(adminDb.collection("subscriptions").doc(BIZ_ALPHA), {
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      plan: "ENTERPRISE",
      status: "ACTIVE",
    });
    batch.set(adminDb.collection("branches").doc(BRANCH_ID), {
      id: BRANCH_ID,
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      name: "Boutique Principale",
      is_active: true,
    });
    batch.set(adminDb.collection("commission_plans").doc(PLAN_ID), {
      id: PLAN_ID,
      business_id: BIZ_ALPHA,
      name: "Commission Retail 5%",
      isActive: true,
      is_active: true,
      status: "ACTIVE",
      rules: [
        {
          id: "rule_retail_5pct",
          commission_type: "PERCENTAGE",
          product_category: "RETAIL_SALES",
          rate_value: 5,
        },
      ],
    });

    for (const [uid, email, planId] of [
      [uidNoPlan, "noplan@g25b6b.test", null],
      [uidWithPlan, "withplan@g25b6b.test", PLAN_ID],
    ] as const) {
      batch.set(adminDb.collection("users").doc(uid), {
        uid,
        email,
        business_id: BIZ_ALPHA,
        businessId: BIZ_ALPHA,
        role: "EMPLOYEE",
        accountStatus: "ACTIVE",
      });
      batch.set(adminDb.collection("memberships").doc(`${BIZ_ALPHA}_${uid}`), {
        uid,
        business_id: BIZ_ALPHA,
        businessId: BIZ_ALPHA,
        role: "EMPLOYEE",
        status: "ACTIVE",
      });
      batch.set(adminDb.collection("employees").doc(`emp_${uid}`), {
        id: `emp_${uid}`,
        uid,
        userId: uid,
        business_id: BIZ_ALPHA,
        businessId: BIZ_ALPHA,
        branchId: BRANCH_ID,
        branch_id: BRANCH_ID,
        name: `Vendeur ${uid}`,
        email,
        role: "EMPLOYEE",
        operational_profile: "vendeur",
        operationalProfile: "vendeur",
        ...(planId ? { commission_plan_id: planId } : {}),
        status: "ACTIVE",
      });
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

  it("1. creates sale cleanly WITHOUT commission_plan_id when no plan applies, and replays idempotently", async () => {
    const cookie = await claim(noPlanToken, "dev_noplan");
    const payload = {
      businessId: BIZ_ALPHA,
      branchId: BRANCH_ID,
      transactionKind: "SALE",
      amount: 800,
      currency: "HTG",
      paymentMethod: "CASH",
      description: "Vente sans plan de commission",
    };

    const r1 = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${noPlanToken}`,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b6b_noplan_1",
      },
      body: JSON.stringify(payload),
    });
    const b1: any = await r1.json();
    expect(r1.status, JSON.stringify(b1)).toBe(201);
    expect(b1.replayed).toBe(false);
    expect(b1.transactionId).toBeTruthy();

    const snap = await adminDb.collection("ledger_transactions").doc(b1.transactionId).get();
    expect(snap.exists).toBe(true);
    const doc = snap.data()!;
    expect(Object.prototype.hasOwnProperty.call(doc, "commission_plan_id")).toBe(false);
    expect(doc.commission_plan_id).toBeUndefined();
    expect(doc.amount).toBe(800);
    expect(doc.amountCents ?? doc.amount_cents).toBe(80000);
    expect(doc.commission_rate_applied).toBe(0);
    expect(doc.commission_amount).toBe(0);
    expect(doc.currency).toBe("HTG");

    // Idempotent replay -> 200, same transactionId, no duplicate doc
    const r2 = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${noPlanToken}`,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b6b_noplan_1",
      },
      body: JSON.stringify(payload),
    });
    const b2: any = await r2.json();
    expect(r2.status, JSON.stringify(b2)).toBe(200);
    expect(b2.replayed).toBe(true);
    expect(b2.transactionId).toBe(b1.transactionId);

    const allTx = await adminDb
      .collection("ledger_transactions")
      .where("business_id", "==", BIZ_ALPHA)
      .get();
    expect(allTx.docs.length).toBe(1);
  }, 30000);

  it("2. preserves commission_plan_id and accurate 5% commission when plan applies, replays idempotently, and enforces FTDS", async () => {
    const cookie = await claim(withPlanToken, "dev_withplan");
    const payload = {
      businessId: BIZ_ALPHA,
      branchId: BRANCH_ID,
      transactionKind: "SALE",
      amount: 1000,
      currency: "HTG",
      paymentMethod: "CASH",
      description: "Vente avec plan 5%",
    };

    const r1 = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${withPlanToken}`,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b6b_withplan_1",
      },
      body: JSON.stringify(payload),
    });
    const b1: any = await r1.json();
    expect(r1.status, JSON.stringify(b1)).toBe(201);
    expect(b1.replayed).toBe(false);

    const snap = await adminDb.collection("ledger_transactions").doc(b1.transactionId).get();
    expect(snap.exists).toBe(true);
    const doc = snap.data()!;
    expect(doc.commission_plan_id).toBe(PLAN_ID);
    expect(doc.amount).toBe(1000);
    expect(doc.amountCents ?? doc.amount_cents).toBe(100000);
    expect(doc.commission_rate_applied).toBe(0.05);
    expect(doc.commission_amount).toBe(50);
    expect(doc.currency).toBe("HTG");

    // Idempotent replay
    const r2 = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${withPlanToken}`,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b6b_withplan_1",
      },
      body: JSON.stringify(payload),
    });
    const b2: any = await r2.json();
    expect(r2.status).toBe(200);
    expect(b2.replayed).toBe(true);
    expect(b2.transactionId).toBe(b1.transactionId);

    const allTx = await adminDb
      .collection("ledger_transactions")
      .where("business_id", "==", BIZ_ALPHA)
      .get();
    expect(allTx.docs.length).toBe(1);

    // Negative FTDS checks (missing, expired, revoked) still reject with 401
    const rMissing = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${withPlanToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b6b_missing_cookie",
      },
      body: JSON.stringify(payload),
    });
    expect(rMissing.status).toBe(401);

    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidWithPlan).update({
      expiresAtMs: Date.now() - 60_000,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const rExpired = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${withPlanToken}`,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b6b_expired_cookie",
      },
      body: JSON.stringify(payload),
    });
    expect(rExpired.status).toBe(401);
    expect((await rExpired.json()).code).toBe("SESSION_EXPIRED");

    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidWithPlan).update({
      status: "REVOKED",
      expiresAtMs: Date.now() + 600_000,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const rRevoked = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${withPlanToken}`,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b6b_revoked_cookie",
      },
      body: JSON.stringify(payload),
    });
    expect(rRevoked.status).toBe(401);
    expect((await rRevoked.json()).code).toBe("SESSION_REVOKED");
  }, 30000);
});
