// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
} from "../../../domains/security/UniqueSessionService";
import {
  DEVICE_COOKIE_NAME,
  DEVICE_DELEGATIONS_COLLECTION,
  TENANT_DEVICE_BOOTSTRAP_COLLECTION,
  TRUSTED_DEVICES_COLLECTION,
  USER_DEVICE_BINDINGS_COLLECTION,
  USER_DEVICE_QUOTA_COLLECTION,
} from "../../../domains/security/TrustedDeviceService";
import {
  KIOSK_DEVICES_COLLECTION,
  KIOSK_HEADER_NAME,
} from "../../../domains/security/KioskDeviceService";

/**
 * FINOPS ERP — GATE 25E: OPERATIONAL PROTECTION EMULATOR SUITE
 *
 * Tests all 18 operational protection scenarios + shadow `/api/audit/*` closure
 * + revoked-session kiosk guard against the real `createApp()` Express server,
 * real Firebase Auth Emulator (127.0.0.1:9099), and real Firestore Emulator (127.0.0.1:8088).
 *
 * Verifies ACTUAL Firestore side-effects (no partial write on refusal, no duplicate write on replay).
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25e_alpha";
const BIZ_BETA = "biz_g25e_beta";
const BR_HQ = "br_g25e_hq";
const BR_NORTH = "br_g25e_north";
const BR_BETA = "br_g25e_beta";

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

function extractCookiePair(response: Response, cookieName: string): string {
  const headersObj: any = response.headers;
  const setCookies: string[] =
    typeof headersObj.getSetCookie === "function"
      ? headersObj.getSetCookie()
      : [response.headers.get("set-cookie") || ""];
  for (const sc of setCookies) {
    const match = sc.match(new RegExp(`${cookieName}=([^;\\s,]+)`));
    if (match) return `${cookieName}=${match[1]}`;
  }
  return "";
}

describe("Gate 25E — Operational Protection (Financial, Admin, Reauth, Kiosk, Report/Strict)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  const uidOwner = "g25e_owner";
  const uidMgrHq = "g25e_mgr_hq";
  const uidEmp = "g25e_emp";
  const uidBetaOwner = "g25e_beta_owner";

  const tokens: Record<string, string> = {};
  const sessions: Record<string, string> = {};
  const devices: Record<string, { bindingId: string; cookie: string }> = {};

  async function api(
    method: string,
    path: string,
    uid: string,
    body?: Record<string, any>,
    extraHeaders?: Record<string, string>
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${tokens[uid]}`,
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRF-Token": "g25e_csrf_token_val_0123456789abcdef",
      Cookie: [sessions[uid], devices[uid]?.cookie].filter(Boolean).join("; "),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(extraHeaders || {}),
    };
    return fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  async function claimSession(uid: string) {
    const res = await fetch(`${baseUrl}/api/security/session/claim`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens[uid]}`,
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRF-Token": "g25e_csrf_token_val_0123456789abcdef",
      },
      body: JSON.stringify({ deviceId: `dev_${uid}` }),
    });
    expect(res.status).toBe(201);
    sessions[uid] = extractCookiePair(res, UNIQUE_SESSION_COOKIE_NAME);
  }

  async function registerDevice(uid: string, scope: "OPERATIONAL" | "PERSONAL_ONLY" = "OPERATIONAL") {
    const res = await fetch(`${baseUrl}/api/security/devices/register`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens[uid]}`,
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRF-Token": "g25e_csrf_token_val_0123456789abcdef",
        Cookie: sessions[uid] || "",
      },
      body: JSON.stringify({ label: `Device ${uid}`, scope }),
    });
    expect([200, 201]).toContain(res.status);
    const json: any = await res.json();
    const cookie = extractCookiePair(res, DEVICE_COOKIE_NAME);
    devices[uid] = { bindingId: json.binding.bindingId, cookie };
    return devices[uid];
  }

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_only_forensic_hmac_secret_gate25e_32chars_min";
    process.env.BADGE_HMAC_SECRET = "test_only_badge_hmac_secret_gate25e_32chars_min";
    delete process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT;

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

    for (const [uid, email, claims] of [
      [uidOwner, "owner@g25e.test", { business_id: BIZ_ALPHA, role: "OWNER", branch_id: BR_HQ }],
      [uidMgrHq, "mgr@g25e.test", { business_id: BIZ_ALPHA, role: "MANAGER", branch_id: BR_HQ }],
      [uidEmp, "emp@g25e.test", { business_id: BIZ_ALPHA, role: "EMPLOYEE", branch_id: BR_HQ }],
      [uidBetaOwner, "beta@g25e.test", { business_id: BIZ_BETA, role: "OWNER", branch_id: BR_BETA }],
    ] as const) {
      await adminAuth.deleteUser(uid).catch(() => {});
      await adminAuth.createUser({ uid, email, emailVerified: true });
      await adminAuth.setCustomUserClaims(uid, claims);
      tokens[uid] = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uid));
    }
  }, 45000);

  afterAll(async () => {
    delete process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    for (const uid of [uidOwner, uidMgrHq, uidEmp, uidBetaOwner]) {
      await adminAuth?.deleteUser(uid).catch(() => {});
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    delete process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT;
    await rulesEnv.clearFirestore();
    for (const col of [
      TRUSTED_DEVICES_COLLECTION,
      USER_DEVICE_BINDINGS_COLLECTION,
      USER_DEVICE_QUOTA_COLLECTION,
      TENANT_DEVICE_BOOTSTRAP_COLLECTION,
      DEVICE_DELEGATIONS_COLLECTION,
      KIOSK_DEVICES_COLLECTION,
      AUTH_SESSIONS_COLLECTION,
      "forensic_logs",
      "workspace_sales",
      "sales",
      "ledger_transactions",
      "attendance_records",
      "attendance_logs",
      "employee_badges",
    ]) {
      const snap = await adminDb.collection(col).get();
      if (snap.docs.length > 0) {
        const b = adminDb.batch();
        for (const d of snap.docs) b.delete(d.ref);
        await b.commit();
      }
    }

    const b = adminDb.batch();
    for (const [bizId, ownerUid] of [
      [BIZ_ALPHA, uidOwner],
      [BIZ_BETA, uidBetaOwner],
    ] as const) {
      b.set(adminDb.collection("businesses").doc(bizId), {
        id: bizId,
        name: `Test ${bizId}`,
        status: "ACTIVE",
        ownerId: ownerUid,
        plan: "ENTERPRISE",
        currency: "HTG",
        timezone: "America/Port-au-Prince",
      });
      b.set(adminDb.collection("subscriptions").doc(bizId), {
        business_id: bizId,
        businessId: bizId,
        plan: "ENTERPRISE",
        status: "ACTIVE",
      });
    }
    for (const [id, biz, name] of [
      [BR_HQ, BIZ_ALPHA, "HQ"],
      [BR_NORTH, BIZ_ALPHA, "North"],
      [BR_BETA, BIZ_BETA, "Beta HQ"],
    ] as const) {
      b.set(adminDb.collection("branches").doc(id), {
        id,
        business_id: biz,
        businessId: biz,
        name,
        is_active: true,
      });
    }
    for (const [uid, biz, role, branch] of [
      [uidOwner, BIZ_ALPHA, "OWNER", BR_HQ],
      [uidMgrHq, BIZ_ALPHA, "MANAGER", BR_HQ],
      [uidEmp, BIZ_ALPHA, "EMPLOYEE", BR_HQ],
      [uidBetaOwner, BIZ_BETA, "OWNER", BR_BETA],
    ] as const) {
      b.set(adminDb.collection("users").doc(uid), {
        uid,
        role,
        business_id: biz,
        branch_id: branch,
        status: "ACTIVE",
      });
      b.set(adminDb.collection("memberships").doc(`${biz}_${uid}`), {
        uid,
        role,
        business_id: biz,
        branch_id: branch,
        status: "ACTIVE",
      });
      b.set(adminDb.collection("employees").doc(`emp_${uid}`), {
        id: `emp_${uid}`,
        uid,
        name: `Name ${uid}`,
        role,
        business_id: biz,
        branch_id: branch,
        status: "ACTIVE",
        salary: 40000,
        operational_profile: "vendeur",
        operationalProfile: "vendeur",
      });
    }
    await b.commit();

    for (const uid of [uidOwner, uidMgrHq, uidEmp, uidBetaOwner]) {
      await claimSession(uid);
      await registerDevice(uid, "OPERATIONAL");
    }
  }, 30000);

  it("1-6, 13, 18. enforces strict vs report mode on real financial sales with Firestore side-effect & idempotency checks", async () => {
    const saleBody = (key: string, amount = 2500) => ({
      businessId: BIZ_ALPHA,
      branchId: BR_HQ,
      transactionKind: "SALE",
      amount,
      currency: "HTG",
      paymentMethod: "CASH",
      description: `Vente G25E ${key}`,
    });

    // 18. REPORT mode (default): PENDING device is allowed through AND writes TRUSTED_DEVICE_REPORT_WOULD_BLOCK
    const reportRes = await api("POST", "/api/workspace/sales", uidEmp, saleBody("idem_g25e_report_01", 1000), {
      "X-Idempotency-Key": "idem_g25e_report_01",
    });
    const reportJson: any = await reportRes.json();
    expect([200, 201], JSON.stringify(reportJson)).toContain(reportRes.status);
    const logsReport = await adminDb
      .collection("forensic_logs")
      .where("business_id", "==", BIZ_ALPHA)
      .where("action", "==", "TRUSTED_DEVICE_REPORT_WOULD_BLOCK")
      .get();
    expect(logsReport.docs.length).toBeGreaterThanOrEqual(1);

    // Shadow alias /api/audit/intake MUST be closed (404), never bypassing FTDS
    const shadowBypass = await api("POST", "/api/audit/intake", uidEmp, { amount: 100 });
    expect(shadowBypass.status).toBe(404);
    expect(((await shadowBypass.json()) as any).code).toBe("AUDIT_ROUTE_NOT_FOUND");

    // Legitimate /api/audit/forensic-logs MUST remain accessible
    const forensicOk = await api("POST", "/api/audit/forensic-logs", uidEmp, {
      action: "TEST_AUDIT_EVENT",
      details: "Gate 25E audit path check",
      business_id: BIZ_ALPHA,
    });
    expect([200, 201]).toContain(forensicOk.status);

    // Switch to STRICT mode (local Emulator test only!)
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "strict";
    const beforeSalesCount = (await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length;

    // 2. PENDING refused in strict (zero Firestore write!)
    const pendingRes = await api("POST", "/api/workspace/sales", uidEmp, saleBody("idem_g25e_pending_01", 2000), {
      "X-Idempotency-Key": "idem_g25e_pending_01",
    });
    expect(pendingRes.status).toBe(403);
    expect(((await pendingRes.json()) as any).code).toBe("DEVICE_NOT_APPROVED");
    expect((await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length).toBe(beforeSalesCount);

    // 5. Missing device cookie refused in strict (zero Firestore write!)
    const noDevRes = await api("POST", "/api/workspace/sales", uidEmp, saleBody("idem_g25e_nodev_01", 2000), {
      Cookie: sessions[uidEmp],
      "X-Idempotency-Key": "idem_g25e_nodev_01",
    });
    expect(noDevRes.status).toBe(403);
    expect(((await noDevRes.json()) as any).code).toBe("DEVICE_REQUIRED");

    // 6. Invalid unique session refused immediately (zero Firestore write!)
    const badSessRes = await api("POST", "/api/workspace/sales", uidEmp, saleBody("idem_g25e_badsess_01", 2000), {
      Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=ftds_invalid_cookie_0123456789; ${devices[uidEmp].cookie}`,
      "X-Idempotency-Key": "idem_g25e_badsess_01",
    });
    expect(badSessRes.status).toBe(401);

    // 4. PERSONAL_ONLY refused in strict
    const approvePersonal = await api("POST", `/api/security/devices/${devices[uidEmp].bindingId}/approve`, uidOwner, {
      scope: "PERSONAL_ONLY",
    });
    expect(approvePersonal.status).toBe(200);
    const personalRes = await api("POST", "/api/workspace/sales", uidEmp, saleBody("idem_g25e_personal_01", 2000), {
      "X-Idempotency-Key": "idem_g25e_personal_01",
    });
    expect(personalRes.status).toBe(403);
    expect(((await personalRes.json()) as any).code).toBe("DEVICE_PERSONAL_ONLY");
    expect((await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length).toBe(beforeSalesCount);

    // 1. Register fresh device for EMP, approve as OPERATIONAL -> sale succeeds AND writes real Firestore doc!
    const empOpDev = await registerDevice(uidEmp, "OPERATIONAL");
    // Bootstrap OWNER so OWNER can approve (not needed in report, needed in strict for route-level checks if any)
    expect(
      (await api("POST", `/api/security/devices/${empOpDev.bindingId}/approve`, uidOwner, { scope: "OPERATIONAL" })).status
    ).toBe(200);

    const okSale = await api("POST", "/api/workspace/sales", uidEmp, saleBody("idem_g25e_ok_01", 3500), {
      "X-Idempotency-Key": "idem_g25e_ok_01",
    });
    const okSaleJson: any = await okSale.json();
    expect([200, 201], JSON.stringify(okSaleJson)).toContain(okSale.status);
    expect(okSaleJson.replayed).toBeFalsy();
    const afterOkCount = (await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length;
    expect(afterOkCount).toBe(beforeSalesCount + 1);

    // 13. Repeated financial operation with same idempotencyKey -> zero duplicate write!
    const replaySale = await api("POST", "/api/workspace/sales", uidEmp, saleBody("idem_g25e_ok_01", 3500), {
      "X-Idempotency-Key": "idem_g25e_ok_01",
    });
    expect(replaySale.status).toBe(200);
    const replayJson: any = await replaySale.json();
    expect(replayJson.replayed).toBe(true);
    expect((await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length).toBe(afterOkCount);

    // 3. REVOKED refused immediately in strict (zero Firestore write!)
    expect((await api("POST", `/api/security/devices/${empOpDev.bindingId}/revoke`, uidOwner, { reason: "Lost" })).status).toBe(200);
    const revokedRes = await api("POST", "/api/workspace/sales", uidEmp, saleBody("idem_g25e_rev_01", 4000), {
      "X-Idempotency-Key": "idem_g25e_rev_01",
    });
    expect(revokedRes.status).toBe(403);
    expect(((await revokedRes.json()) as any).code).toBe("DEVICE_REVOKED");
    expect((await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length).toBe(afterOkCount);
  }, 30000);

  it("7-12. enforces requireRecentReauth(300) against old/spoofed auth_time, tenant/branch isolation, and RBAC", async () => {
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "strict";
    // Bootstrap OWNER device cleanly
    const bootRes = await fetch(`${baseUrl}/api/security/devices/register`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens[uidOwner]}`,
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRF-Token": "g25e_csrf_token_val_0123456789abcdef",
        Cookie: `${sessions[uidOwner]}; ${devices[uidOwner].cookie}`,
      },
      body: JSON.stringify({ label: "Owner Boot", bootstrapOwnerDevice: true }),
    });
    expect(bootRes.status).toBe(201);

    // Approve MANAGER HQ device
    expect(
      (await api("POST", `/api/security/devices/${devices[uidMgrHq].bindingId}/approve`, uidOwner, { scope: "OPERATIONAL" })).status
    ).toBe(200);

    // 7 & 8. Direct test of requireRecentReauth(300) with old auth_time & spoofed client auth_time header/body
    const { requireRecentReauth } = await import("../../../domains/security/trustedDeviceMiddleware");
    const runReauth = (serverAuthTime: number | undefined) => {
      let status = 200;
      let body: any = null;
      let passed = false;
      const req: any = {
        user: { uid: uidOwner, authTime: serverAuthTime },
        headers: { "x-auth-time": String(Math.floor(Date.now() / 1000)) },
        body: { authTime: Math.floor(Date.now() / 1000), auth_time: Math.floor(Date.now() / 1000) },
      };
      const res: any = {
        status(code: number) {
          status = code;
          return this;
        },
        json(payload: any) {
          body = payload;
          return this;
        },
      };
      requireRecentReauth(300)(req, res, () => {
        passed = true;
      });
      return { status, body, passed };
    };

    const stale = runReauth(Math.floor(Date.now() / 1000) - 301);
    expect(stale.passed).toBe(false);
    expect(stale.status).toBe(401);
    expect(stale.body.code).toBe("REAUTH_REQUIRED");

    const futureSpoof = runReauth(Math.floor(Date.now() / 1000) + 120);
    expect(futureSpoof.passed).toBe(false);
    expect(futureSpoof.status).toBe(401);

    // 9. Fresh real Firebase auth_time passes critical route (`POST /api/governance/export`)
    const exportFresh = await api("POST", "/api/governance/export", uidOwner, {
      business_id: BIZ_ALPHA,
      category: "employees",
      format: "json",
    });
    const exportFreshJson: any = await exportFresh.json();
    expect([200, 201], JSON.stringify(exportFreshJson)).toContain(exportFresh.status);

    // 10. Wrong tenant denied on ledger write (strict)
    const crossTenantLedger = await api("POST", "/api/ledger/entries", uidBetaOwner, {
      business_id: BIZ_ALPHA,
      type: "INCOME",
      amount: 500,
      currency: "HTG",
      description: "Cross-tenant attack",
    });
    expect(crossTenantLedger.status).toBe(403);

    // 11. Wrong branch denied in strict mode for MANAGER HQ targeting North branch
    const crossBranchRes = await api("POST", "/api/workspace/sales", uidMgrHq, {
      businessId: BIZ_ALPHA,
      branchId: BR_NORTH,
      transactionKind: "SALE",
      amount: 500,
      currency: "HTG",
      paymentMethod: "CASH",
      description: "North sale",
    }, { "X-Idempotency-Key": "idem_g25e_cross_branch" });
    expect(crossBranchRes.status).toBe(403);
    expect(((await crossBranchRes.json()) as any).code).toBe("DEVICE_BRANCH_MISMATCH");

    // 12. Insufficient RBAC denied (EMPLOYEE calling governance export)
    const empExport = await api("POST", "/api/governance/export", uidEmp, {
      business_id: BIZ_ALPHA,
      category: "employees",
      format: "json",
    });
    expect(empExport.status).toBe(403);
  }, 30000);

  it("14-17. validates kiosk check-in (valid, revoked, forged badge, revoked session without device cookie) and personal reads", async () => {
    // 17. Personal consultation WITHOUT operational device (PENDING) MUST stay 200
    expect((await api("GET", "/api/workspace/context", uidEmp)).status).toBe(200);
    expect((await api("GET", "/api/attendance/my-history", uidEmp)).status).toBe(200);
    expect((await api("GET", "/api/security/devices/mine", uidEmp)).status).toBe(200);

    // Gate 25E fix: revoked session cookie WITHOUT device cookie MUST be rejected immediately even in REPORT mode
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidEmp).update({ status: "REVOKED" });
    const revSessNoDev = await fetch(`${baseUrl}/api/staff/badges/verify`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens[uidEmp]}`,
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRF-Token": "g25e_csrf_token_val_0123456789abcdef",
        Cookie: sessions[uidEmp],
      },
      body: JSON.stringify({ token: "any", branchId: BR_HQ }),
    });
    expect(revSessNoDev.status).toBe(401);

    // Re-claim emp session for remaining checks
    await claimSession(uidEmp);

    // Bootstrap OWNER and enroll kiosk for BR_HQ
    const bootRes = await fetch(`${baseUrl}/api/security/devices/register`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens[uidOwner]}`,
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRF-Token": "g25e_csrf_token_val_0123456789abcdef",
        Cookie: `${sessions[uidOwner]}; ${devices[uidOwner].cookie}`,
      },
      body: JSON.stringify({ label: "Owner Kiosk Boot", bootstrapOwnerDevice: true }),
    });
    expect(bootRes.status).toBe(201);

    const enrollRes = await api("POST", "/api/security/kiosks/enroll", uidOwner, {
      branchId: BR_HQ,
      label: "Borne G25E",
      issueCookie: false,
    });
    expect(enrollRes.status).toBe(201);
    const { kiosk, kioskSecret } = (await enrollRes.json()) as any;

    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "strict";

    // 14. Generate & activate a REAL badge via backend API (OWNER has operational device)
    const genBadgeRes = await api(
      "POST",
      "/api/staff/badges/generate",
      uidOwner,
      {
        employeeId: `emp_${uidEmp}`,
        businessId: BIZ_ALPHA,
      },
      { "X-Idempotency-Key": "idem_g25e_badge_gen_01" }
    );
    const genJson: any = await genBadgeRes.json();
    expect([200, 201], JSON.stringify(genJson)).toContain(genBadgeRes.status);
    const realBadge = genJson.badge;
    const badgeId = realBadge.id;
    const actBadgeRes = await api(
      "POST",
      `/api/staff/badges/${badgeId}/activate`,
      uidOwner,
      { businessId: BIZ_ALPHA },
      { "X-Idempotency-Key": "idem_g25e_badge_act_01" }
    );
    const actJson: any = await actBadgeRes.json();
    expect(actBadgeRes.status, JSON.stringify(actJson)).toBe(200);
    const activeBadge = actJson.badge || realBadge;
    const validPayload = {
      businessId: BIZ_ALPHA,
      badgeId,
      signature: activeBadge.signature || activeBadge.hmacSignature || "",
      qrPayload: activeBadge.qrPayload || activeBadge.qrCode || "",
      branchId: BR_HQ,
    };

    // Valid kiosk + real active badge -> verify passes (200)
    const verifyOk = await api(
      "POST",
      "/api/staff/badges/verify",
      uidEmp,
      validPayload,
      { Cookie: "", [KIOSK_HEADER_NAME]: kioskSecret }
    );
    expect(verifyOk.status).toBe(200);
    expect(((await verifyOk.json()) as any).valid).toBe(true);

    // 16. Forged badge on valid kiosk -> refused (403/422, valid=false)
    const forgedVerify = await api(
      "POST",
      "/api/staff/badges/verify",
      uidEmp,
      { businessId: BIZ_ALPHA, badgeId, signature: "0000forged_invalid", branchId: BR_HQ },
      { Cookie: "", [KIOSK_HEADER_NAME]: kioskSecret }
    );
    const forgedJson: any = await forgedVerify.json();
    expect(forgedVerify.status === 400 || forgedVerify.status === 403 || forgedVerify.status === 422 || forgedJson.valid === false).toBe(true);

    // 15. Revoke kiosk -> immediately refused (403 KIOSK_REVOKED)
    expect((await api("POST", `/api/security/kiosks/${kiosk.kioskId}/revoke`, uidOwner, { reason: "Replaced" })).status).toBe(200);
    const verifyRevoked = await api(
      "POST",
      "/api/staff/badges/verify",
      uidEmp,
      validPayload,
      { Cookie: "", [KIOSK_HEADER_NAME]: kioskSecret }
    );
    expect(verifyRevoked.status).toBe(403);
    expect(((await verifyRevoked.json()) as any).code).toBe("KIOSK_REVOKED");
  }, 30000);
});
