// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
} from "../../../domains/security/UniqueSessionService";
import {
  DEVICE_COOKIE_NAME,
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
 * FINOPS ERP — GATE 25C-2: ROUTE ENFORCEMENT (REPORT / STRICT / REAUTH / KIOSK)
 *
 * Tests the ACTUAL `createApp()` Express server against:
 * - Auth Emulator: 127.0.0.1:9099
 * - Firestore Emulator: 127.0.0.1:8088
 * - Project: `demo-finops-gate25b` (`FINOPS_EMULATOR_ONLY=true`)
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25c2_alpha";
const BIZ_BETA = "biz_g25c2_beta";
const BRANCH_1 = "br_g25c2_1";
const BRANCH_2 = "br_g25c2_2";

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

describe("Gate 25C-2 — FTDS Route Enforcement (report/strict, reauth, kiosk)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  let ownerToken: string;
  let empToken: string;
  let mgrBr1Token: string;
  let betaOwnerToken: string;

  const uidOwner = "g25c2_owner";
  const uidEmp = "g25c2_emp";
  const uidMgr = "g25c2_mgr_br1";
  const uidBetaOwner = "g25c2_beta_owner";

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_only_forensic_hmac_secret_gate25c2_32chars_min";
    process.env.BADGE_HMAC_SECRET = "test_only_badge_hmac_secret_gate25c2_32chars_min";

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
      [uidOwner, "owner@g25c2.test", { business_id: BIZ_ALPHA, role: "OWNER", branch_id: BRANCH_1 }],
      [uidEmp, "emp@g25c2.test", { business_id: BIZ_ALPHA, role: "EMPLOYEE", branch_id: BRANCH_1 }],
      [uidMgr, "mgr@g25c2.test", { business_id: BIZ_ALPHA, role: "MANAGER", branch_id: BRANCH_1 }],
      [uidBetaOwner, "beta@g25c2.test", { business_id: BIZ_BETA, role: "OWNER", branch_id: "br_beta_1" }],
    ] as const) {
      await adminAuth.deleteUser(uid).catch(() => {});
      await adminAuth.createUser({ uid, email, emailVerified: true });
      await adminAuth.setCustomUserClaims(uid, claims);
    }

    ownerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwner));
    empToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidEmp));
    mgrBr1Token = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidMgr));
    betaOwnerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidBetaOwner));
  }, 45000);

  afterAll(async () => {
    vi.useRealTimers();
    delete process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (adminAuth) {
      for (const uid of [uidOwner, uidEmp, uidMgr, uidBetaOwner]) {
        await adminAuth.deleteUser(uid).catch(() => {});
      }
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    vi.useRealTimers();
    delete process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT;
    await rulesEnv.clearFirestore();
    for (const col of [
      TRUSTED_DEVICES_COLLECTION,
      USER_DEVICE_BINDINGS_COLLECTION,
      USER_DEVICE_QUOTA_COLLECTION,
      TENANT_DEVICE_BOOTSTRAP_COLLECTION,
      KIOSK_DEVICES_COLLECTION,
      AUTH_SESSIONS_COLLECTION,
      "forensic_logs",
      "ledger_transactions",
      "attendance_sessions",
      "attendance_records",
      "attendance_status",
      "attendance_logs",
      "employee_badges",
    ]) {
      const snap = await adminDb.collection(col).get();
      if (snap.docs.length > 0) {
        const cb = adminDb.batch();
        for (const d of snap.docs) cb.delete(d.ref);
        await cb.commit();
      }
    }

    const batch = adminDb.batch();
    for (const [bizId, ownerUid] of [
      [BIZ_ALPHA, uidOwner],
      [BIZ_BETA, uidBetaOwner],
    ] as const) {
      batch.set(adminDb.collection("businesses").doc(bizId), {
        id: bizId,
        name: `Test ${bizId}`,
        status: "ACTIVE",
        ownerId: ownerUid,
        plan: "ENTERPRISE",
        currency: "HTG",
        timezone: "America/Port-au-Prince",
      });
      batch.set(adminDb.collection("subscriptions").doc(bizId), {
        business_id: bizId,
        businessId: bizId,
        plan: "ENTERPRISE",
        status: "ACTIVE",
      });
    }
    for (const brId of [BRANCH_1, BRANCH_2]) {
      batch.set(adminDb.collection("branches").doc(brId), {
        id: brId,
        business_id: BIZ_ALPHA,
        businessId: BIZ_ALPHA,
        name: `Branch ${brId}`,
        is_active: true,
      });
    }
    for (const [uid, email, biz, role, branch, opProfile] of [
      [uidOwner, "owner@g25c2.test", BIZ_ALPHA, "OWNER", BRANCH_1, ""],
      [uidEmp, "emp@g25c2.test", BIZ_ALPHA, "EMPLOYEE", BRANCH_1, "vendeur"],
      [uidMgr, "mgr@g25c2.test", BIZ_ALPHA, "MANAGER", BRANCH_1, ""],
      [uidBetaOwner, "beta@g25c2.test", BIZ_BETA, "OWNER", "br_beta_1", ""],
    ] as const) {
      batch.set(adminDb.collection("users").doc(uid), {
        uid,
        email,
        business_id: biz,
        businessId: biz,
        role,
        branch_id: branch,
        branchId: branch,
        accountStatus: "ACTIVE",
      });
      batch.set(adminDb.collection("memberships").doc(`${biz}_${uid}`), {
        uid,
        business_id: biz,
        businessId: biz,
        role,
        branch_id: branch,
        status: "ACTIVE",
      });
      batch.set(adminDb.collection("employees").doc(`emp_${uid}`), {
        id: `emp_${uid}`,
        uid,
        userId: uid,
        business_id: biz,
        businessId: biz,
        branchId: branch,
        branch_id: branch,
        name: `User ${uid}`,
        email,
        role,
        ...(opProfile ? { operational_profile: opProfile, operationalProfile: opProfile } : {}),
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
    return extractCookiePair(res, UNIQUE_SESSION_COOKIE_NAME);
  }

  async function registerDev(token: string, body: Record<string, any> = {}, existingCookie?: string) {
    const res = await fetch(`${baseUrl}/api/security/devices/register`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        ...(existingCookie ? { Cookie: existingCookie } : {}),
      },
      body: JSON.stringify(body),
    });
    const json: any = await res.json();
    const deviceCookie = extractCookiePair(res, DEVICE_COOKIE_NAME) || existingCookie || "";
    return { status: res.status, json, deviceCookie };
  }

  async function approveDev(approverToken: string, approverSession: string, bindingId: string, scope = "OPERATIONAL") {
    const res = await fetch(`${baseUrl}/api/security/devices/${bindingId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${approverToken}`,
        Cookie: approverSession,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scope }),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  it("1-8, 17-18. enforces report vs strict mode, device states, tenant/branch isolation, personal reads, RBAC & Maker-Checker", async () => {
    const ownerSession = await claim(ownerToken, "dev_owner_25c2");
    const empSession = await claim(empToken, "dev_emp_25c2");
    const mgrSession = await claim(mgrBr1Token, "dev_mgr_25c2");
    const betaSession = await claim(betaOwnerToken, "dev_beta_25c2");

    const ownerDev = await registerDev(ownerToken, { label: "Owner PC", bootstrapOwnerDevice: true });
    expect(ownerDev.status).toBe(201);

    const empPendingDev = await registerDev(empToken, { label: "Emp Pending" });
    const empOpDev = await registerDev(empToken, { label: "Emp Op" });
    await approveDev(ownerToken, ownerSession, empOpDev.json.binding.bindingId, "OPERATIONAL");

    const empPersonalDev = await registerDev(empToken, { label: "Emp Personal", scope: "PERSONAL_ONLY" });
    await approveDev(ownerToken, ownerSession, empPersonalDev.json.binding.bindingId, "PERSONAL_ONLY");

    const mgrDev = await registerDev(mgrBr1Token, { label: "Mgr Br1" });
    await approveDev(ownerToken, ownerSession, mgrDev.json.binding.bindingId, "OPERATIONAL");

    const betaDev = await registerDev(betaOwnerToken, { label: "Beta PC", bootstrapOwnerDevice: true });
    expect(betaDev.status).toBe(201);

    const saleBody = (desc: string, branchId = BRANCH_1) => ({
      businessId: BIZ_ALPHA,
      branchId,
      transactionKind: "SALE",
      amount: 250,
      currency: "HTG",
      paymentMethod: "CASH",
      description: desc,
    });

    // --- 7. REPORT MODE (default when unset) ---
    delete process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT;
    const rReportOk = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empSession,
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem_25c2_report_1",
      },
      body: JSON.stringify(saleBody("Sale in report mode without device")),
    });
    expect(rReportOk.status).toBe(201);
    const reportLogs = await adminDb
      .collection("forensic_logs")
      .where("action", "==", "TRUSTED_DEVICE_REPORT_WOULD_BLOCK")
      .get();
    expect(reportLogs.docs.length).toBeGreaterThanOrEqual(1);

    // --- STRICT MODE ---
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "strict";

    // 8. Missing device cookie -> 403 DEVICE_REQUIRED
    const rMissing = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empSession,
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem_25c2_strict_miss",
      },
      body: JSON.stringify(saleBody("Blocked missing device")),
    });
    expect(rMissing.status).toBe(403);
    expect((await rMissing.json()).code).toBe("DEVICE_REQUIRED");

    // 1. APPROVED + OPERATIONAL -> 201
    const rApproved = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: `${empSession}; ${empOpDev.deviceCookie}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem_25c2_strict_ok",
      },
      body: JSON.stringify(saleBody("Allowed approved operational device")),
    });
    expect(rApproved.status).toBe(201);

    // 2. PENDING -> 403 DEVICE_NOT_APPROVED
    const rPending = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: `${empSession}; ${empPendingDev.deviceCookie}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem_25c2_strict_pending",
      },
      body: JSON.stringify(saleBody("Blocked pending device")),
    });
    expect(rPending.status).toBe(403);
    expect((await rPending.json()).code).toBe("DEVICE_NOT_APPROVED");

    // 4. PERSONAL_ONLY -> personal reads ALLOWED, mutation REFUSED
    const rPersonalSale = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: `${empSession}; ${empPersonalDev.deviceCookie}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem_25c2_strict_personal",
      },
      body: JSON.stringify(saleBody("Blocked personal-only device")),
    });
    expect(rPersonalSale.status).toBe(403);
    expect((await rPersonalSale.json()).code).toBe("DEVICE_PERSONAL_ONLY");

    // 17. Personal consultations work in STRICT mode (both PERSONAL_ONLY & NO device cookie!)
    for (const [url, cookie] of [
      ["/api/attendance/my-history", `${empSession}; ${empPersonalDev.deviceCookie}`],
      ["/api/attendance/my-justifications", empSession],
      ["/api/workspace/context", empSession],
      [`/api/staff/badges/employee/emp_${uidEmp}`, empSession],
      ["/api/security/devices/mine", empSession],
    ] as const) {
      const rRead = await fetch(`${baseUrl}${url}`, {
        headers: { Authorization: `Bearer ${empToken}`, Cookie: cookie },
      });
      expect(rRead.status, `${url} should stay accessible in strict mode`).not.toBe(403);
      expect(rRead.status, `${url} should stay accessible in strict mode`).not.toBe(401);
    }

    // 5. Device of another tenant (betaDev used by alpha emp) -> 403 DEVICE_NOT_APPROVED
    const rOtherTenantDev = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: `${empSession}; ${betaDev.deviceCookie}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem_25c2_strict_other_tenant",
      },
      body: JSON.stringify(saleBody("Blocked cross-tenant device")),
    });
    expect(rOtherTenantDev.status).toBe(403);
    expect((await rOtherTenantDev.json()).code).toBe("DEVICE_NOT_APPROVED");

    // 6. Branch-scoped MANAGER device bound to BRANCH_1 targeting BRANCH_2 -> 403 DEVICE_BRANCH_MISMATCH
    const rBranchMismatch = await fetch(`${baseUrl}/api/attendance/override`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mgrBr1Token}`,
        Cookie: `${mgrSession}; ${mgrDev.deviceCookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        employeeId: `emp_${uidEmp}`,
        branchId: BRANCH_2,
        date: "2026-12-22",
        status: "PRESENT",
        reason: "Cross branch device probe",
      }),
    });
    expect(rBranchMismatch.status).toBe(403);
    expect((await rBranchMismatch.json()).code).toBe("DEVICE_BRANCH_MISMATCH");

    // 3. Revoked device -> immediately refused 403 DEVICE_REVOKED
    const rRev = await fetch(`${baseUrl}/api/security/devices/${empOpDev.json.binding.bindingId}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession },
    });
    expect(rRev.status).toBe(200);

    const rAfterRev = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: `${empSession}; ${empOpDev.deviceCookie}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem_25c2_strict_revoked",
      },
      body: JSON.stringify(saleBody("Blocked revoked device")),
    });
    expect(rAfterRev.status).toBe(403);
    expect((await rAfterRev.json()).code).toBe("DEVICE_REVOKED");

    // 18. RBAC still enforced even with an APPROVED + OPERATIONAL device
    const empOp2 = await registerDev(empToken, { label: "Emp Op 2" });
    await approveDev(ownerToken, ownerSession, empOp2.json.binding.bindingId, "OPERATIONAL");
    const rRbacDeny = await fetch(`${baseUrl}/api/governance/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: `${empSession}; ${empOp2.deviceCookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, category: "ledger", format: "csv" }),
    });
    expect(rRbacDeny.status).toBe(403);
    void betaSession;
  }, 60000);

  it("9-16. enforces fresh reauth, Gate 25B session validity, and all 3 kiosk routes (valid, revoked, wrong tenant/branch, forged badge, no credential)", async () => {
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "strict";
    const ownerSession = await claim(ownerToken, "dev_owner_k");
    const empSession = await claim(empToken, "dev_emp_k");
    const ownerDev = await registerDev(ownerToken, { label: "Owner K", bootstrapOwnerDevice: true });
    expect(ownerDev.status).toBe(201);

    // 9. Fresh reauth -> critical action (governance export) succeeds 200
    const rExportOk = await fetch(`${baseUrl}/api/governance/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: `${ownerSession}; ${ownerDev.deviceCookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, category: "ledger", format: "csv" }),
    });
    expect(rExportOk.status).toBe(200);

    // Enroll kiosk BEFORE advancing fake clock
    const rEnroll = await fetch(`${baseUrl}/api/security/kiosks/enroll`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: `${ownerSession}; ${ownerDev.deviceCookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ branchId: BRANCH_1, label: "Borne Principale" }),
    });
    expect(rEnroll.status).toBe(201);
    const { kiosk, kioskSecret } = (await rEnroll.json()) as any;

    // 16. Call without kiosk credential nor approved device -> 403 KIOSK_OR_TRUSTED_DEVICE_REQUIRED
    const rNoCredIn = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: { Authorization: `Bearer ${empToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ employeeId: `emp_${uidEmp}`, branchId: BRANCH_1, method: "MANUAL" }),
    });
    expect(rNoCredIn.status).toBe(403);
    expect((await rNoCredIn.json()).code).toBe("KIOSK_OR_TRUSTED_DEVICE_REQUIRED");

    const rNoCredVerify = await fetch(`${baseUrl}/api/staff/badges/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${empToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ businessId: BIZ_ALPHA, badgeId: "b_1", signature: "bad" }),
    });
    expect(rNoCredVerify.status).toBe(403);
    expect((await rNoCredVerify.json()).code).toBe("KIOSK_OR_TRUSTED_DEVICE_REQUIRED");

    // 12. Valid kiosk -> check-in & check-out succeed (200)
    const rKioskIn = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: kioskSecret,
      },
      body: JSON.stringify({ employeeId: `emp_${uidEmp}`, branchId: BRANCH_1, method: "MANUAL" }),
    });
    const inBody: any = await rKioskIn.json();
    expect(rKioskIn.status, JSON.stringify(inBody)).toBe(200);
    const sessionId = inBody.sessionId || inBody.session?.id || inBody.id;

    const rKioskOut = await fetch(`${baseUrl}/api/attendance/check-out`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: kioskSecret,
      },
      body: JSON.stringify({ ...(sessionId ? { sessionId } : {}), employeeId: `emp_${uidEmp}`, branchId: BRANCH_1, method: "MANUAL" }),
    });
    expect(rKioskOut.status).toBe(200);

    // 15. Forged badge HMAC signature on valid kiosk -> refused (403/422, never 200)
    const rForgedBadge = await fetch(`${baseUrl}/api/staff/badges/verify`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: kioskSecret,
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, badgeId: "b_forged", signature: "0000forged" }),
    });
    expect([403, 404, 422]).toContain(rForgedBadge.status);

    // 14. Kiosk wrong tenant & wrong branch -> refused
    const rKioskWrongTenant = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${betaOwnerToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: kioskSecret,
      },
      body: JSON.stringify({ employeeId: `emp_${uidBetaOwner}`, branchId: BRANCH_1, method: "MANUAL" }),
    });
    expect(rKioskWrongTenant.status).toBe(403);
    expect((await rKioskWrongTenant.json()).code).toBe("KIOSK_TENANT_MISMATCH");

    const rKioskWrongBranch = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: kioskSecret,
      },
      body: JSON.stringify({ employeeId: `emp_${uidEmp}`, branchId: BRANCH_2, method: "MANUAL" }),
    });
    expect(rKioskWrongBranch.status).toBe(403);
    expect((await rKioskWrongBranch.json()).code).toBe("KIOSK_BRANCH_MISMATCH");

    // 13. Revoked kiosk -> refused immediately (EVEN IN REPORT MODE!)
    // Gate 25C-3: verify GET /api/security/kiosks/current reports exact server-verified state without leaking secrets
    const rCurNone = await fetch(`${baseUrl}/api/security/kiosks/current`, {
      headers: { Authorization: `Bearer ${empToken}` },
    });
    expect(rCurNone.status).toBe(200);
    expect(await rCurNone.json()).toMatchObject({ enrolled: false, code: "KIOSK_CREDENTIAL_REQUIRED" });

    const rCurActive = await fetch(`${baseUrl}/api/security/kiosks/current?branchId=${BRANCH_1}`, {
      headers: { Authorization: `Bearer ${empToken}`, [KIOSK_HEADER_NAME]: kioskSecret },
    });
    expect(rCurActive.status).toBe(200);
    const curActiveText = JSON.stringify(await rCurActive.json());
    expect(curActiveText).toContain('"enrolled":true');
    expect(curActiveText).not.toContain(kioskSecret);
    expect(curActiveText).not.toContain("tokenHash");

    const rCurWrongBranch = await fetch(`${baseUrl}/api/security/kiosks/current?branchId=${BRANCH_2}`, {
      headers: { Authorization: `Bearer ${empToken}`, [KIOSK_HEADER_NAME]: kioskSecret },
    });
    expect(await rCurWrongBranch.json()).toMatchObject({ enrolled: false, code: "KIOSK_BRANCH_MISMATCH" });

    const rCurWrongTenant = await fetch(`${baseUrl}/api/security/kiosks/current`, {
      headers: { Authorization: `Bearer ${betaOwnerToken}`, [KIOSK_HEADER_NAME]: kioskSecret },
    });
    expect(await rCurWrongTenant.json()).toMatchObject({ enrolled: false, code: "KIOSK_TENANT_MISMATCH" });

    const rRevKiosk = await fetch(`${baseUrl}/api/security/kiosks/${kiosk.kioskId}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: `${ownerSession}; ${ownerDev.deviceCookie}` },
    });
    expect(rRevKiosk.status).toBe(200);

    const rCurRev = await fetch(`${baseUrl}/api/security/kiosks/current`, {
      headers: { Authorization: `Bearer ${empToken}`, [KIOSK_HEADER_NAME]: kioskSecret },
    });
    expect(await rCurRev.json()).toMatchObject({ enrolled: false, code: "KIOSK_REVOKED" });

    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "report";
    const rRevKioskUse = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: kioskSecret,
      },
      body: JSON.stringify({ employeeId: `emp_${uidEmp}`, branchId: BRANCH_1, method: "MANUAL" }),
    });
    expect(rRevKioskUse.status).toBe(403);
    expect((await rRevKioskUse.json()).code).toBe("KIOSK_REVOKED");

    // 10. Stale reauth (+6 min) -> 401 REAUTH_REQUIRED on critical action (even in report mode!)
    const realNow = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(realNow + 360_000);
    const rStaleExport = await fetch(`${baseUrl}/api/governance/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: `${ownerSession}; ${ownerDev.deviceCookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ businessId: BIZ_ALPHA, category: "ledger", format: "csv" }),
    });
    vi.useRealTimers();
    expect(rStaleExport.status).toBe(401);
    expect((await rStaleExport.json()).code).toBe("REAUTH_REQUIRED");

    // 11. Gate 25B revoked session -> 401 SESSION_REVOKED maintained (even in report mode!)
    await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uidEmp).update({
      status: "REVOKED",
      expiresAtMs: Date.now() + 600_000,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const rRevSession = await fetch(`${baseUrl}/api/workspace/sales`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empSession,
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem_25c2_rev_sess",
      },
      body: JSON.stringify({
        businessId: BIZ_ALPHA,
        branchId: BRANCH_1,
        transactionKind: "SALE",
        amount: 100,
        currency: "HTG",
        paymentMethod: "CASH",
        description: "Blocked revoked session",
      }),
    });
    expect(rRevSession.status).toBe(401);
    expect((await rRevSession.json()).code).toBe("SESSION_REVOKED");
  }, 60000);
});
