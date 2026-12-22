// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
} from "../../../domains/security/UniqueSessionService";

/**
 * FINOPS ERP — GATE 25B-4: FINAL ROUTES & ARBITRAGES EMULATOR SUITE
 *
 * Tests the ACTUAL `createApp()` Express server against:
 * - Auth Emulator: 127.0.0.1:9099
 * - Firestore Emulator: 127.0.0.1:8088
 * - Project: `demo-finops-gate25b` (`FINOPS_EMULATOR_ONLY=true`)
 *
 * Covers the 6 Gate 25B-4 decisions:
 * - A: GET  /api/kyc/:businessId/documents/:docId/download  (PROTECTED)
 * - B: POST /api/staff/badges/verify                        (EXCEPTION — kiosk QR)
 * - C: POST /api/governance/export                          (PROTECTED)
 * - D: POST /api/provisioning/activate-business             (PROTECTED — Phase 2 SuperAdmin)
 *      + Phase 1 POST /api/provisioning/create-business     (PRE-SESSION — must stay open)
 * - E: PUT  /api/workspace/settings                         (PROTECTED)
 * - F: POST /api/workspace/sales                            (PROTECTED)
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25b4_alpha";
const BIZ_BETA = "biz_g25b4_beta";
const BIZ_FREE = "biz_g25b4_free";
const BIZ_PENDING = "biz_g25b4_pending";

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

describe("Gate 25B-4 — Final Routes FTDS Coverage & Arbitrages (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  let ownerToken: string;
  let empToken: string;
  let freeOwnerToken: string;
  let superAdminToken: string;
  let newUserToken: string;

  const uidOwner = "g25b4_owner";
  const uidEmp = "g25b4_emp";
  const uidFree = "g25b4_free_owner";
  const uidSuper = "g25b4_super";
  const uidNewUser = "g25b4_new_user";

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_only_forensic_hmac_secret_gate25b4_32chars_min";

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
      { uid: uidOwner, email: "owner@g25b4.test", claims: { business_id: BIZ_ALPHA, role: "OWNER" } },
      { uid: uidEmp, email: "emp@g25b4.test", claims: { business_id: BIZ_ALPHA, role: "EMPLOYEE" } },
      { uid: uidFree, email: "free@g25b4.test", claims: { business_id: BIZ_FREE, role: "OWNER" } },
      { uid: uidSuper, email: "super@g25b4.test", claims: { role: "SUPER_ADMIN", is_super_admin: true } },
      { uid: uidNewUser, email: "newuser@g25b4.test", claims: {} },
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
    newUserToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidNewUser));
  }, 45000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (adminAuth) {
      for (const uid of [uidOwner, uidEmp, uidFree, uidSuper, uidNewUser]) {
        await adminAuth.deleteUser(uid).catch(() => {});
      }
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    await rulesEnv.clearFirestore();
    const batch = adminDb.batch();

    for (const [bizId, ownerUid, plan, status] of [
      [BIZ_ALPHA, uidOwner, "ENTERPRISE", "ACTIVE"],
      [BIZ_BETA, "other_owner", "ENTERPRISE", "ACTIVE"],
      [BIZ_FREE, uidFree, "FREE", "ACTIVE"],
      [BIZ_PENDING, uidNewUser, "STARTER", "PENDING"],
    ] as const) {
      batch.set(adminDb.collection("businesses").doc(bizId), {
        id: bizId,
        name: `Test ${bizId}`,
        status,
        ownerId: ownerUid,
        owner_id: ownerUid,
        ownerEmployeeId: `emp_${ownerUid}`,
        owner_employee_id: `emp_${ownerUid}`,
        plan,
        currency: "HTG",
        timezone: "America/Port-au-Prince",
      });
      batch.set(adminDb.collection("subscriptions").doc(bizId), {
        business_id: bizId,
        businessId: bizId,
        plan,
        status: "ACTIVE",
      });
    }

    batch.set(adminDb.collection("branches").doc("br_alpha_1"), {
      id: "br_alpha_1",
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      name: "Siège Alpha",
      is_active: true,
    });

    // Seed an active commission plan so WorkspaceOperationsAdminService resolves planIdApplied
    // (avoids pre-existing undefined commission_plan_id defect in WorkspaceOperationsAdminService.ts:1373)
    batch.set(adminDb.collection("commission_plans").doc("plan_g25b4_alpha"), {
      id: "plan_g25b4_alpha",
      business_id: BIZ_ALPHA,
      name: "Standard Retail 5%",
      isActive: true,
      is_active: true,
      status: "ACTIVE",
      rules: [
        {
          id: "rule_std_retail",
          commission_type: "PERCENTAGE",
          product_category: "RETAIL_SALES",
          rate_value: 5,
        },
      ],
    });

    for (const [uid, email, biz, role, opProfile] of [
      [uidOwner, "owner@g25b4.test", BIZ_ALPHA, "OWNER", ""],
      [uidEmp, "emp@g25b4.test", BIZ_ALPHA, "EMPLOYEE", "teller"],
      [uidFree, "free@g25b4.test", BIZ_FREE, "OWNER", ""],
      [uidSuper, "super@g25b4.test", "", "SUPER_ADMIN", ""],
      [uidNewUser, "newuser@g25b4.test", "", "", ""],
    ] as const) {
      batch.set(adminDb.collection("users").doc(uid), {
        uid,
        email,
        ...(biz ? { business_id: biz, businessId: biz } : {}),
        ...(role ? { role } : {}),
        accountStatus: "ACTIVE",
      });
      if (biz && role) {
        batch.set(adminDb.collection("memberships").doc(`${biz}_${uid}`), {
          uid,
          business_id: biz,
          businessId: biz,
          role,
          status: "ACTIVE",
        });
        batch.set(adminDb.collection("employees").doc(`emp_${uid}`), {
          id: `emp_${uid}`,
          uid,
          userId: uid,
          business_id: biz,
          businessId: biz,
          branchId: biz === BIZ_ALPHA ? "br_alpha_1" : "br_free_1",
          branch_id: biz === BIZ_ALPHA ? "br_alpha_1" : "br_free_1",
          name: `User ${uid}`,
          email,
          role,
          ...(opProfile ? { operational_profile: opProfile, operationalProfile: opProfile } : {}),
          commission_plan_id: "plan_g25b4_alpha",
          status: "ACTIVE",
        });
      }
    }

    // Minimal employee + membership docs for pending business owner (Phase 2 activation updates both)
    batch.set(adminDb.collection("employees").doc(`emp_${uidNewUser}`), {
      id: `emp_${uidNewUser}`,
      uid: uidNewUser,
      business_id: BIZ_PENDING,
      name: "Pending Owner",
      email: "newuser@g25b4.test",
      role: "OWNER",
      status: "PENDING",
    });
    batch.set(adminDb.collection("memberships").doc(`${BIZ_PENDING}_${uidNewUser}`), {
      uid: uidNewUser,
      business_id: BIZ_PENDING,
      businessId: BIZ_PENDING,
      role: "OWNER",
      status: "PENDING",
    });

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
    name: string;
    method: string;
    path: string;
    body?: any;
    asSuperAdmin?: boolean;
    extraHeaders?: Record<string, string>;
  }> = [
    {
      name: "A: kyc download",
      method: "GET",
      path: `/api/kyc/${BIZ_ALPHA}/documents/doc_missing/download`,
    },
    {
      name: "C: governance export",
      method: "POST",
      path: "/api/governance/export",
      body: { businessId: BIZ_ALPHA, category: "ledger", format: "csv" },
    },
    {
      name: "D: provisioning activate-business",
      method: "POST",
      path: "/api/provisioning/activate-business",
      body: { businessId: BIZ_PENDING },
      asSuperAdmin: true,
    },
    {
      name: "E: workspace settings",
      method: "PUT",
      path: "/api/workspace/settings",
      body: { businessId: BIZ_ALPHA, scope: "GLOBAL", allowEmployeeSales: false },
      extraHeaders: { "X-Idempotency-Key": "idem_g25b4_settings_probe" },
    },
    {
      name: "F: workspace sales",
      method: "POST",
      path: "/api/workspace/sales",
      body: {
        businessId: BIZ_ALPHA,
        transactionKind: "SALE",
        amount: 100,
        currency: "HTG",
        paymentMethod: "CASH",
        description: "Probe sale",
      },
      extraHeaders: { "X-Idempotency-Key": "idem_g25b4_sale_probe" },
    },
  ];

  it("1. rejects all 5 newly protected endpoints when FTDS session is missing, invalid, expired, or revoked", async () => {
    const invalidCookie = `${UNIQUE_SESSION_COOKIE_NAME}=ftds_${"b".repeat(64)}`;

    // Missing & invalid cookie
    for (const t of protectedTargets) {
      const token = t.asSuperAdmin ? superAdminToken : ownerToken;
      const headersBase: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "XMLHttpRequest",
        ...(t.extraHeaders || {}),
      };
      if (t.method !== "GET") headersBase["Content-Type"] = "application/json";

      const rMissing = await fetch(`${baseUrl}${t.path}`, {
        method: t.method,
        headers: headersBase,
        body: t.method !== "GET" ? JSON.stringify(t.body) : undefined,
      });
      expect(rMissing.status, `${t.name} missing`).toBe(401);
      expect((await rMissing.json()).code).toBe("SESSION_REQUIRED");

      const rInvalid = await fetch(`${baseUrl}${t.path}`, {
        method: t.method,
        headers: { ...headersBase, Cookie: invalidCookie },
        body: t.method !== "GET" ? JSON.stringify(t.body) : undefined,
      });
      expect(rInvalid.status, `${t.name} invalid`).toBe(401);
    }

    // Expired session
    const ownerCookie = await claim(ownerToken, "dev_owner_exp");
    const superCookie = await claim(superAdminToken, "dev_super_exp");
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidOwner).update({
      expiresAtMs: Date.now() - 60_000,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidSuper).update({
      expiresAtMs: Date.now() - 60_000,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    for (const t of protectedTargets) {
      const token = t.asSuperAdmin ? superAdminToken : ownerToken;
      const cookie = t.asSuperAdmin ? superCookie : ownerCookie;
      const rExp = await fetch(`${baseUrl}${t.path}`, {
        method: t.method,
        headers: {
          Authorization: `Bearer ${token}`,
          Cookie: cookie,
          "X-Requested-With": "XMLHttpRequest",
          ...(t.extraHeaders || {}),
          ...(t.method !== "GET" ? { "Content-Type": "application/json" } : {}),
        },
        body: t.method !== "GET" ? JSON.stringify(t.body) : undefined,
      });
      expect(rExp.status, `${t.name} expired`).toBe(401);
      expect((await rExp.json()).code).toBe("SESSION_EXPIRED");
    }

    // Revoked session
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidOwner).update({
      status: "REVOKED",
      expiresAtMs: Date.now() + 600_000,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidSuper).update({
      status: "REVOKED",
      expiresAtMs: Date.now() + 600_000,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    for (const t of protectedTargets) {
      const token = t.asSuperAdmin ? superAdminToken : ownerToken;
      const cookie = t.asSuperAdmin ? superCookie : ownerCookie;
      const rRev = await fetch(`${baseUrl}${t.path}`, {
        method: t.method,
        headers: {
          Authorization: `Bearer ${token}`,
          Cookie: cookie,
          "X-Requested-With": "XMLHttpRequest",
          ...(t.extraHeaders || {}),
          ...(t.method !== "GET" ? { "Content-Type": "application/json" } : {}),
        },
        body: t.method !== "GET" ? JSON.stringify(t.body) : undefined,
      });
      expect(rRev.status, `${t.name} revoked`).toBe(401);
      expect((await rRev.json()).code).toBe("SESSION_REVOKED");
    }
  }, 45000);

  it("2. enforces RBAC, tenant isolation, entitlement, and preserves business logic on valid sessions + exceptions", async () => {
    const ownerCookie = await claim(ownerToken, "dev_owner_ok");
    const empCookie = await claim(empToken, "dev_emp_ok");
    const freeCookie = await claim(freeOwnerToken, "dev_free_ok");
    const superCookie = await claim(superAdminToken, "dev_super_ok");

    // --- A: KYC Document Download ---
    const rKycCross = await fetch(`${baseUrl}/api/kyc/${BIZ_BETA}/documents/doc_1/download`, {
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerCookie },
    });
    expect(rKycCross.status).toBe(403);

    const rKycEmp = await fetch(`${baseUrl}/api/kyc/${BIZ_ALPHA}/documents/doc_1/download`, {
      headers: { Authorization: `Bearer ${empToken}`, Cookie: empCookie },
    });
    expect(rKycEmp.status).toBe(403);

    const rKycOwner = await fetch(`${baseUrl}/api/kyc/${BIZ_ALPHA}/documents/doc_missing/download`, {
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerCookie },
    });
    expect(rKycOwner.status).toBe(404);
    expect((await rKycOwner.json()).code).toBe("KYC_DOCUMENT_NOT_FOUND");

    // --- B: Badge verify (DECISION B: kiosk exception — works WITHOUT FTDS cookie) ---
    const rVerify = await fetch(`${baseUrl}/api/staff/badges/verify`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, badgeId: "b_kiosk_probe", signature: "sig" }),
    });
    expect(rVerify.status).not.toBe(401);
    const verifyBody: any = await rVerify.json().catch(() => ({}));
    expect(["SESSION_REQUIRED", "SESSION_INVALID", "SESSION_EXPIRED", "SESSION_REVOKED"]).not.toContain(verifyBody?.code);

    // --- C: Governance Export ---
    const rGovFree = await fetch(`${baseUrl}/api/governance/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeOwnerToken}`,
        Cookie: freeCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_FREE, category: "ledger", format: "csv" }),
    });
    expect(rGovFree.status).toBe(403);

    const rGovEmp = await fetch(`${baseUrl}/api/governance/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, category: "ledger", format: "csv" }),
    });
    expect(rGovEmp.status).toBe(403);

    const rGovCross = await fetch(`${baseUrl}/api/governance/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_BETA, category: "ledger", format: "csv" }),
    });
    expect(rGovCross.status).toBe(403);

    const rGovOk = await fetch(`${baseUrl}/api/governance/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, category: "ledger", format: "csv" }),
    });
    expect(rGovOk.status).toBe(200);
    const govData: any = await rGovOk.json();
    expect(govData.auditLogId).toBeTruthy();

    // --- D: Provisioning Phase 2 (activate-business — PROTECTED) + Phase 1 (create-business — PRE-SESSION) ---
    const rActOwner = await fetch(`${baseUrl}/api/provisioning/activate-business`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_PENDING }),
    });
    expect(rActOwner.status).toBe(403);

    const rActSuper = await fetch(`${baseUrl}/api/provisioning/activate-business`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${superAdminToken}`,
        Cookie: superCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ businessId: BIZ_PENDING }),
    });
    expect(rActSuper.status).toBe(200);
    const pendingAfter = await adminDb.collection("businesses").doc(BIZ_PENDING).get();
    expect(pendingAfter.data()?.status).toBe("ACTIVE");

    // Pre-session Phase 1 create-business stays open WITHOUT FTDS cookie
    const rCreateBiz = await fetch(`${baseUrl}/api/provisioning/create-business`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${newUserToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({
        businessName: "Fresh Pre-Session Corp",
        sector: "SERVICES",
        currency: "HTG",
        timezone: "America/Port-au-Prince",
      }),
    });
    expect(rCreateBiz.status).not.toBe(401);
    const createBizBody: any = await rCreateBiz.json().catch(() => ({}));
    expect(["SESSION_REQUIRED", "SESSION_INVALID", "SESSION_EXPIRED", "SESSION_REVOKED"]).not.toContain(createBizBody?.code);

    // --- E: Workspace Settings ---
    const rWsEmp = await fetch(`${baseUrl}/api/workspace/settings`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b4_ws_emp",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, scope: "GLOBAL", sales_enabled: true }),
    });
    expect(rWsEmp.status).toBe(403);

    const rWsCross = await fetch(`${baseUrl}/api/workspace/settings`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b4_ws_cross",
      },
      body: JSON.stringify({ businessId: BIZ_BETA, scope: "GLOBAL", sales_enabled: true }),
    });
    expect(rWsCross.status).toBe(403);

    const rWsOk = await fetch(`${baseUrl}/api/workspace/settings`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b4_ws_ok",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, scope: "GLOBAL", sales_enabled: true }),
    });
    expect(rWsOk.status).toBe(200);
    expect((await rWsOk.json()).success).toBe(true);

    // --- F: Workspace Sales ---
    const rSaleCross = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b4_sale_cross",
      },
      body: JSON.stringify({
        businessId: BIZ_BETA,
        transactionKind: "SALE",
        amount: 250,
        currency: "HTG",
        paymentMethod: "CASH",
        description: "Cross-tenant blocked sale",
      }),
    });
    expect(rSaleCross.status).toBe(403);

    const rSaleFree = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeOwnerToken}`,
        Cookie: freeCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b4_sale_free",
      },
      body: JSON.stringify({
        businessId: BIZ_FREE,
        transactionKind: "SALE",
        amount: 250,
        currency: "HTG",
        paymentMethod: "CASH",
        description: "No entitlement sale",
      }),
    });
    expect(rSaleFree.status).toBe(403);

    const rSaleEmpDenied = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b4_sale_emp",
      },
      body: JSON.stringify({
        businessId: BIZ_ALPHA,
        branchId: "br_alpha_1",
        transactionKind: "SALE",
        amount: 250,
        currency: "HTG",
        paymentMethod: "CASH",
        description: "Unauthorized SECURITY profile sale",
      }),
    });
    expect(rSaleEmpDenied.status).toBe(403);

    const rSaleOk = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b4_sale_ok",
      },
      body: JSON.stringify({
        businessId: BIZ_ALPHA,
        branchId: "br_alpha_1",
        transactionKind: "SALE",
        amount: 500,
        currency: "HTG",
        paymentMethod: "CASH",
        description: "Valid OWNER sale Gate 25B-4",
      }),
    });
    const saleBody: any = await rSaleOk.json();
    expect(rSaleOk.status, JSON.stringify(saleBody)).toBe(201);
    expect(saleBody.transactionId).toBeTruthy();

    // Verify incompatible operational profile (EMPLOYEE + "teller") was denied above, while vendeur is allowed
    await adminDb.collection("employees").doc(`emp_${uidEmp}`).update({
      operational_profile: "vendeur",
      operationalProfile: "vendeur",
    });
    const rSaleVendeur = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "X-Idempotency-Key": "idem_g25b4_sale_vendeur",
      },
      body: JSON.stringify({
        businessId: BIZ_ALPHA,
        branchId: "br_alpha_1",
        transactionKind: "SALE",
        amount: 300,
        currency: "HTG",
        paymentMethod: "CASH",
        description: "Authorized vendeur sale Gate 25B-4",
      }),
    });
    const vendeurBody: any = await rSaleVendeur.json();
    expect(rSaleVendeur.status, JSON.stringify(vendeurBody)).toBe(201);
    expect(vendeurBody.transactionId).toBeTruthy();
  }, 45000);
});
