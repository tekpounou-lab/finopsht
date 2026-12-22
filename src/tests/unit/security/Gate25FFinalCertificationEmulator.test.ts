// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
  SESSION_IDLE_TTL_MS,
  SESSION_ABSOLUTE_MAX_MS,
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
 * FINOPS ERP — GATE 25F: FINAL INTEGRATED FTDS CERTIFICATION SUITE
 *
 * Tests cross-gate interactions between Gate 25B (unique sessions),
 * Gate 25C (trusted devices & kiosks), Gate 25D (governance, delegations,
 * AUDITOR read-only, Maker-Checker, concurrency), and Gate 25E (operational
 * protection, idempotency, real Firestore side-effects, /api/audit/* closure)
 * against the REAL `createApp()` server + Auth & Firestore Emulators.
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25f_alpha";
const BIZ_BETA = "biz_g25f_beta";
const BR_HQ = "br_g25f_hq";
const BR_NORTH = "br_g25f_north";
const BR_BETA = "br_g25f_beta";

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

describe("Gate 25F — Final Integrated FTDS Certification (Gates 25B + 25C + 25D + 25E)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  const uidOwner = "g25f_owner";
  const uidMgrHq = "g25f_mgr_hq";
  const uidDelegate = "g25f_delegate";
  const uidAuditor = "g25f_auditor";
  const uidEmp = "g25f_emp";
  const uidBetaOwner = "g25f_beta_owner";

  const tokens: Record<string, string> = {};
  const sessions: Record<string, string> = {};
  const devices: Record<string, { bindingId: string; deviceId: string; cookie: string }> = {};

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
      "X-CSRF-Token": "g25f_csrf_token_val_0123456789abcdef",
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

  async function claimSession(uid: string, deviceLabel = `dev_${uid}`, existingSessionCookie?: string) {
    return fetch(`${baseUrl}/api/security/session/claim`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens[uid]}`,
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRF-Token": "g25f_csrf_token_val_0123456789abcdef",
        ...(existingSessionCookie ? { Cookie: existingSessionCookie } : {}),
      },
      body: JSON.stringify({ deviceId: deviceLabel }),
    });
  }

  async function registerDevice(
    uid: string,
    label: string,
    options?: { scope?: "OPERATIONAL" | "PERSONAL_ONLY"; bootstrap?: boolean; existingDeviceCookie?: string }
  ) {
    const res = await fetch(`${baseUrl}/api/security/devices/register`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens[uid]}`,
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRF-Token": "g25f_csrf_token_val_0123456789abcdef",
        Cookie: [sessions[uid], options?.existingDeviceCookie].filter(Boolean).join("; "),
      },
      body: JSON.stringify({
        label,
        scope: options?.scope || "OPERATIONAL",
        bootstrapOwnerDevice: options?.bootstrap === true,
      }),
    });
    const json: any = await res.json();
    const cookie = extractCookiePair(res, DEVICE_COOKIE_NAME) || options?.existingDeviceCookie || "";
    return { status: res.status, json, cookie };
  }

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_only_forensic_hmac_secret_gate25f_32chars_min";
    process.env.BADGE_HMAC_SECRET = "test_only_badge_hmac_secret_gate25f_32chars_min";
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "strict";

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

    const users = [
      [uidOwner, "owner@g25f.test", { business_id: BIZ_ALPHA, role: "OWNER", branch_id: BR_HQ }],
      [uidMgrHq, "mgr@g25f.test", { business_id: BIZ_ALPHA, role: "MANAGER", branch_id: BR_HQ }],
      [uidDelegate, "del@g25f.test", { business_id: BIZ_ALPHA, role: "ACCOUNTANT", branch_id: BR_HQ }],
      [uidAuditor, "aud@g25f.test", { business_id: BIZ_ALPHA, role: "AUDITOR", branch_id: BR_HQ }],
      [uidEmp, "emp@g25f.test", { business_id: BIZ_ALPHA, role: "EMPLOYEE", branch_id: BR_HQ }],
      [uidBetaOwner, "beta@g25f.test", { business_id: BIZ_BETA, role: "OWNER", branch_id: BR_BETA }],
    ] as const;

    for (const [uid, email, claims] of users) {
      await adminAuth.deleteUser(uid).catch(() => {});
      await adminAuth.createUser({ uid, email, emailVerified: true });
      await adminAuth.setCustomUserClaims(uid, claims);
      tokens[uid] = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uid));
    }
  }, 45000);

  afterAll(async () => {
    delete process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    for (const uid of [uidOwner, uidMgrHq, uidDelegate, uidAuditor, uidEmp, uidBetaOwner]) {
      await adminAuth?.deleteUser(uid).catch(() => {});
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "strict";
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
      "ledger_transactions",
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
        name: `Cert ${bizId}`,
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
      b.set(adminDb.collection("branches").doc(id), { id, business_id: biz, businessId: biz, name, is_active: true });
    }
    for (const [uid, biz, role, branch] of [
      [uidOwner, BIZ_ALPHA, "OWNER", BR_HQ],
      [uidMgrHq, BIZ_ALPHA, "MANAGER", BR_HQ],
      [uidDelegate, BIZ_ALPHA, "ACCOUNTANT", BR_HQ],
      [uidAuditor, BIZ_ALPHA, "AUDITOR", BR_HQ],
      [uidEmp, BIZ_ALPHA, "EMPLOYEE", BR_HQ],
      [uidBetaOwner, BIZ_BETA, "OWNER", BR_BETA],
    ] as const) {
      b.set(adminDb.collection("users").doc(uid), { uid, role, business_id: biz, branch_id: branch, status: "ACTIVE" });
      b.set(adminDb.collection("memberships").doc(`${biz}_${uid}`), { uid, role, business_id: biz, branch_id: branch, status: "ACTIVE" });
      b.set(adminDb.collection("employees").doc(`emp_${uid}`), {
        id: `emp_${uid}`,
        uid,
        name: `User ${uid}`,
        role,
        business_id: biz,
        branch_id: branch,
        status: "ACTIVE",
        salary: 45000,
        operational_profile: "vendeur",
        operationalProfile: "vendeur",
      });
    }
    await b.commit();

    for (const uid of [uidOwner, uidMgrHq, uidDelegate, uidAuditor, uidEmp, uidBetaOwner]) {
      const sRes = await claimSession(uid);
      expect(sRes.status).toBe(201);
      sessions[uid] = extractCookiePair(sRes, UNIQUE_SESSION_COOKIE_NAME);
      delete devices[uid];
    }
  }, 30000);

  it("A. certifies unique sessions lifecycle (multi-tab reuse, 2nd browser 409, heartbeat, idle/absolute expiry, revoke, recovery)", async () => {
    // 2nd browser without existing session cookie -> 409 SESSION_ALREADY_ACTIVE
    const secondBrowser = await claimSession(uidEmp, "other_browser");
    expect(secondBrowser.status).toBe(409);
    expect(((await secondBrowser.json()) as any).code).toBe("SESSION_ALREADY_ACTIVE");

    // Multi-tab same browser WITH existing cookie -> 200 REUSED
    const secondTab = await claimSession(uidEmp, "tab_2", sessions[uidEmp]);
    expect(secondTab.status).toBe(200);
    expect(((await secondTab.json()) as any).action).toBe("REUSED");

    // Heartbeat renews active session
    const hb = await api("POST", "/api/security/session/heartbeat", uidEmp, {});
    expect(hb.status).toBe(200);

    // Register & approve device for EMP so strict mode passes when session is valid
    const ownerBoot = await registerDevice(uidOwner, "Owner Boot", { bootstrap: true });
    expect(ownerBoot.status).toBe(201);
    devices[uidOwner] = { bindingId: ownerBoot.json.binding.bindingId, deviceId: ownerBoot.json.binding.deviceId, cookie: ownerBoot.cookie };
    const empDev = await registerDevice(uidEmp, "Emp Dev");
    devices[uidEmp] = { bindingId: empDev.json.binding.bindingId, deviceId: empDev.json.binding.deviceId, cookie: empDev.cookie };
    expect((await api("POST", `/api/security/devices/${empDev.json.binding.bindingId}/approve`, uidOwner, { scope: "OPERATIONAL" })).status).toBe(200);

    // Idle expiration -> immediate refusal + recovery via new claim
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidEmp).update({
      lastSeenAtMs: Date.now() - SESSION_IDLE_TTL_MS - 5_000,
      expiresAtMs: Date.now() - 5_000,
      expiresAt: new Date(Date.now() - 5_000).toISOString(),
    });
    const idleFail = await api("POST", "/api/workspace/sales", uidEmp, {
      businessId: BIZ_ALPHA,
      branchId: BR_HQ,
      transactionKind: "SALE",
      amount: 100,
      currency: "HTG",
      paymentMethod: "CASH",
      description: "Idle test",
    });
    expect(idleFail.status).toBe(401);

    const recoveredAfterIdle = await claimSession(uidEmp, "recovered_browser");
    expect(recoveredAfterIdle.status).toBe(201);
    sessions[uidEmp] = extractCookiePair(recoveredAfterIdle, UNIQUE_SESSION_COOKIE_NAME);

    // Absolute expiration -> immediate refusal + recovery
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidEmp).update({
      createdAtMs: Date.now() - SESSION_ABSOLUTE_MAX_MS - 5_000,
      expiresAtMs: Date.now() - 1_000,
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    const absFail = await api("POST", "/api/workspace/sales", uidEmp, {
      businessId: BIZ_ALPHA,
      branchId: BR_HQ,
      transactionKind: "SALE",
      amount: 100,
      currency: "HTG",
      paymentMethod: "CASH",
      description: "Abs test",
    });
    expect(absFail.status).toBe(401);

    const recoveredAfterAbs = await claimSession(uidEmp, "recovered_abs");
    expect(recoveredAfterAbs.status).toBe(201);
    sessions[uidEmp] = extractCookiePair(recoveredAfterAbs, UNIQUE_SESSION_COOKIE_NAME);

    // Revoked session -> immediate refusal even with approved device
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidEmp).update({ status: "REVOKED" });
    const revFail = await api("POST", "/api/workspace/sales", uidEmp, {
      businessId: BIZ_ALPHA,
      branchId: BR_HQ,
      transactionKind: "SALE",
      amount: 100,
      currency: "HTG",
      paymentMethod: "CASH",
      description: "Revoked test",
    });
    expect(revFail.status).toBe(401);

    // Missing / forged cookie -> refusal
    const noCookie = await api("POST", "/api/workspace/sales", uidEmp, {}, { Cookie: devices[uidEmp].cookie });
    expect(noCookie.status).toBe(401);
    const forgedCookie = await api("POST", "/api/workspace/sales", uidEmp, {}, { Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=ftds_forged_cookie_123456; ${devices[uidEmp].cookie}` });
    expect(forgedCookie.status).toBe(401);

    // Confirm zero sales written during all rejected calls
    expect((await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length).toBe(0);
  }, 30000);

  it("B-C-D. certifies cross-gate devices, quota release, shared device, AUDITOR read-only, delegations, concurrency & real financial integrity", async () => {
    // 1. OWNER bootstrap + shared physical device with EMP (independent bindings)
    const ownerBoot = await registerDevice(uidOwner, "Shared PC", { bootstrap: true });
    expect(ownerBoot.status).toBe(201);
    devices[uidOwner] = { bindingId: ownerBoot.json.binding.bindingId, deviceId: ownerBoot.json.binding.deviceId, cookie: ownerBoot.cookie };

    const empShared = await registerDevice(uidEmp, "Shared PC", { existingDeviceCookie: ownerBoot.cookie });
    expect(empShared.status).toBe(201);
    expect(empShared.json.binding.deviceId).toBe(ownerBoot.json.binding.deviceId);
    expect(empShared.json.binding.status).toBe("PENDING");
    devices[uidEmp] = { bindingId: empShared.json.binding.bindingId, deviceId: empShared.json.binding.deviceId, cookie: empShared.cookie };

    // Sale while PENDING -> 403, zero Firestore write
    const salePending = await api("POST", "/api/workspace/sales", uidEmp, {
      businessId: BIZ_ALPHA, branchId: BR_HQ, transactionKind: "SALE", amount: 500, currency: "HTG", paymentMethod: "CASH", description: "Pending",
    }, { "X-Idempotency-Key": "g25f_pend_1" });
    expect(salePending.status).toBe(403);
    expect((await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length).toBe(0);

    // Grant active delegation to uidDelegate (HQ only, APPROVE_DEVICE + LIST_PENDING)
    expect((await api("POST", "/api/security/devices/delegations", uidOwner, {
      delegateUid: uidDelegate,
      branchId: BR_HQ,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      permissions: ["LIST_PENDING", "APPROVE_DEVICE"],
    })).status).toBe(201);

    // Concurrent approval race: MANAGER HQ vs DELEGATE -> strictly 1 wins (200) and 1 gets 409 DEVICE_ALREADY_DECIDED
    const [r1, r2] = await Promise.all([
      api("POST", `/api/security/devices/${empShared.json.binding.bindingId}/approve`, uidMgrHq, { scope: "OPERATIONAL" }),
      api("POST", `/api/security/devices/${empShared.json.binding.bindingId}/approve`, uidDelegate, { scope: "OPERATIONAL" }),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 409]);

    // Real sale with approved device -> 201, +1 doc; replay -> 200 replayed:true, zero duplicate!
    const saleOk = await api("POST", "/api/workspace/sales", uidEmp, {
      businessId: BIZ_ALPHA, branchId: BR_HQ, transactionKind: "SALE", amount: 1500, currency: "HTG", paymentMethod: "CASH", description: "Valid G25F",
    }, { "X-Idempotency-Key": "g25f_sale_ok_1" });
    expect(saleOk.status).toBe(201);
    const saleReplay = await api("POST", "/api/workspace/sales", uidEmp, {
      businessId: BIZ_ALPHA, branchId: BR_HQ, transactionKind: "SALE", amount: 1500, currency: "HTG", paymentMethod: "CASH", description: "Valid G25F",
    }, { "X-Idempotency-Key": "g25f_sale_ok_1" });
    expect(saleReplay.status).toBe(200);
    expect(((await saleReplay.json()) as any).replayed).toBe(true);
    expect((await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length).toBe(1);

    // Quota 2/2 and 3rd device DEVICE_LIMIT_EXCEEDED + revoke releases slot
    const empDev2 = await registerDevice(uidEmp, "Emp Dev 2");
    const empDev3 = await registerDevice(uidEmp, "Emp Dev 3");
    expect((await api("POST", `/api/security/devices/${empDev2.json.binding.bindingId}/approve`, uidOwner, { scope: "OPERATIONAL" })).status).toBe(200);
    const thirdRes = await api("POST", `/api/security/devices/${empDev3.json.binding.bindingId}/approve`, uidOwner, { scope: "OPERATIONAL" });
    expect(thirdRes.status).toBe(409);
    expect(((await thirdRes.json()) as any).code).toBe("DEVICE_LIMIT_EXCEEDED");

    // Revoke dev2 -> frees quota slot -> dev3 can now be approved!
    expect((await api("POST", `/api/security/devices/${empDev2.json.binding.bindingId}/revoke`, uidOwner, { reason: "Replaced" })).status).toBe(200);
    expect((await api("POST", `/api/security/devices/${empDev3.json.binding.bindingId}/approve`, uidOwner, { scope: "OPERATIONAL" })).status).toBe(200);

    // AUDITOR read-only: CAN read delegations & history, CANNOT mutate anything!
    expect((await api("GET", "/api/security/devices/delegations", uidAuditor)).status).toBe(200);
    expect((await api("GET", "/api/security/devices/history", uidAuditor)).status).toBe(200);
    expect((await api("POST", `/api/security/devices/${empDev3.json.binding.bindingId}/revoke`, uidAuditor)).status).toBe(403);
    expect((await api("POST", "/api/security/devices/delegations", uidAuditor, {
      delegateUid: uidEmp, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })).status).toBe(403);
    expect((await api("POST", "/api/security/kiosks/enroll", uidAuditor, { branchId: BR_HQ, label: "Nope" })).status).toBe(403);

    // Shadow alias /api/audit/intake closed (404) & invalid kiosk cookie rejected (403)
    expect((await api("POST", "/api/audit/intake", uidEmp, { amount: 100 })).status).toBe(404);
    expect((await api("POST", "/api/staff/badges/verify", uidEmp, { qrPayload: "bad" }, { Cookie: "", [KIOSK_HEADER_NAME]: "ftdk_invalid_secret_000000000000" })).status).toBe(403);

    // Personal consultation without operational device stays 200 (use uidAuditor which is still PENDING)
    expect((await api("GET", "/api/workspace/context", uidAuditor)).status).toBe(200);
    expect((await api("GET", "/api/attendance/my-history", uidAuditor)).status).toBe(200);
    expect((await api("GET", "/api/security/devices/mine", uidAuditor)).status).toBe(200);

    // Revoke EMP's shared binding -> immediate 403 DEVICE_REVOKED (zero new write), OWNER binding stays intact!
    expect((await api("POST", `/api/security/devices/${empShared.json.binding.bindingId}/revoke`, uidOwner, { reason: "Revoked shared" })).status).toBe(200);
    const saleAfterRev = await api("POST", "/api/workspace/sales", uidEmp, {
      businessId: BIZ_ALPHA, branchId: BR_HQ, transactionKind: "SALE", amount: 250, currency: "HTG", paymentMethod: "CASH", description: "After revoke",
    }, { "X-Idempotency-Key": "g25f_sale_rev_1" });
    expect(saleAfterRev.status).toBe(403);
    expect(((await saleAfterRev.json()) as any).code).toBe("DEVICE_REVOKED");
    expect((await adminDb.collection("ledger_transactions").where("business_id", "==", BIZ_ALPHA).get()).docs.length).toBe(1);

    // Forensic completeness + zero raw secrets anywhere in Firestore
    const histRes = await api("GET", "/api/security/devices/history", uidOwner);
    expect(histRes.status).toBe(200);
    const histJson: any = await histRes.json();
    expect((histJson.events || []).length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(histJson)).not.toMatch(/ftdd_|ftdk_/);
    for (const col of [TRUSTED_DEVICES_COLLECTION, USER_DEVICE_BINDINGS_COLLECTION, KIOSK_DEVICES_COLLECTION, "forensic_logs"]) {
      const snap = await adminDb.collection(col).get();
      for (const d of snap.docs) {
        expect(JSON.stringify(d.data())).not.toMatch(/ftdd_[a-zA-Z0-9_-]{8,}|ftdk_[a-zA-Z0-9_-]{8,}/);
      }
    }
  }, 45000);
});
