// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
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
  TrustedDeviceService,
} from "../../../domains/security/TrustedDeviceService";
import {
  KIOSK_DEVICES_COLLECTION,
  KIOSK_HEADER_NAME,
  KioskDeviceService,
} from "../../../domains/security/KioskDeviceService";

/**
 * FINOPS ERP — GATE 25D: TRUSTED DEVICE GOVERNANCE EMULATOR SUITE
 *
 * Tests all 15 governance scenarios against the real `createApp()` Express server,
 * real Firebase Auth Emulator (127.0.0.1:9099), and real Firestore Emulator (127.0.0.1:8088).
 * FTDS_TRUSTED_DEVICE_ENFORCEMENT remains unset (`report` default).
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25d_alpha";
const BIZ_BETA = "biz_g25d_beta";
const BR_HQ = "br_g25d_hq";
const BR_NORTH = "br_g25d_north";
const BR_BETA = "br_g25d_beta";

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

function extractCookieValue(cookiePair: string): string {
  const idx = cookiePair.indexOf("=");
  return idx >= 0 ? decodeURIComponent(cookiePair.slice(idx + 1)) : "";
}

describe("Gate 25D — Trusted Device & Kiosk Governance (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  const uidOwnerAlpha = "g25d_owner_alpha";
  const uidOwnerBeta = "g25d_owner_beta";
  const uidMgrHq = "g25d_mgr_hq";
  const uidMgrNorth = "g25d_mgr_north";
  const uidDelegate = "g25d_delegate";
  const uidEmpHq = "g25d_emp_hq";
  const uidEmpNorth = "g25d_emp_north";
  const uidEmpBeta = "g25d_emp_beta";

  const tokens: Record<string, string> = {};
  const sessions: Record<string, string> = {};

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
      "X-CSRF-Token": "g25d_csrf_token_val_0123456789abcdef",
      Cookie: sessions[uid] || "",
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
        "X-CSRF-Token": "g25d_csrf_token_val_0123456789abcdef",
      },
      body: JSON.stringify({ deviceId: `dev_${uid}` }),
    });
    expect(res.status).toBe(201);
    sessions[uid] = extractCookiePair(res, UNIQUE_SESSION_COOKIE_NAME);
    expect(sessions[uid]).toContain(`${UNIQUE_SESSION_COOKIE_NAME}=`);
  }

  async function registerPendingDevice(uid: string, label: string, existingCookie?: string) {
    const cookieHeader = [sessions[uid], existingCookie].filter(Boolean).join("; ");
    const res = await api(
      "POST",
      "/api/security/devices/register",
      uid,
      { label, scope: "OPERATIONAL" },
      { Cookie: cookieHeader }
    );
    expect([200, 201]).toContain(res.status);
    const json: any = await res.json();
    const issued = extractCookiePair(res, DEVICE_COOKIE_NAME);
    return {
      bindingId: json.binding.bindingId as string,
      deviceId: json.binding.deviceId as string,
      cookiePair: issued || existingCookie || "",
      rawSecret: extractCookieValue(issued || existingCookie || ""),
    };
  }

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_only_forensic_hmac_secret_gate25d_32chars_min";
    process.env.BADGE_HMAC_SECRET = "test_only_badge_hmac_secret_gate25d_32chars_min";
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

    const users = [
      [uidOwnerAlpha, "owner.a@g25d.test", { business_id: BIZ_ALPHA, role: "OWNER", branch_id: BR_HQ }],
      [uidOwnerBeta, "owner.b@g25d.test", { business_id: BIZ_BETA, role: "OWNER", branch_id: BR_BETA }],
      [uidMgrHq, "mgr.hq@g25d.test", { business_id: BIZ_ALPHA, role: "MANAGER", branch_id: BR_HQ }],
      [uidMgrNorth, "mgr.north@g25d.test", { business_id: BIZ_ALPHA, role: "MANAGER", branch_id: BR_NORTH }],
      [uidDelegate, "delegate@g25d.test", { business_id: BIZ_ALPHA, role: "ACCOUNTANT", branch_id: BR_HQ }],
      [uidEmpHq, "emp.hq@g25d.test", { business_id: BIZ_ALPHA, role: "EMPLOYEE", branch_id: BR_HQ }],
      [uidEmpNorth, "emp.north@g25d.test", { business_id: BIZ_ALPHA, role: "EMPLOYEE", branch_id: BR_NORTH }],
      [uidEmpBeta, "emp.beta@g25d.test", { business_id: BIZ_BETA, role: "EMPLOYEE", branch_id: BR_BETA }],
    ] as const;

    for (const [uid, email, claims] of users) {
      await adminAuth.deleteUser(uid).catch(() => {});
      await adminAuth.createUser({ uid, email, emailVerified: true });
      await adminAuth.setCustomUserClaims(uid, claims);
      tokens[uid] = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uid));
    }
  }, 45000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    for (const uid of [
      uidOwnerAlpha,
      uidOwnerBeta,
      uidMgrHq,
      uidMgrNorth,
      uidDelegate,
      uidEmpHq,
      uidEmpNorth,
      uidEmpBeta,
    ]) {
      await adminAuth?.deleteUser(uid).catch(() => {});
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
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
    ]) {
      const snap = await adminDb.collection(col).get();
      if (snap.docs.length > 0) {
        const b = adminDb.batch();
        for (const d of snap.docs) b.delete(d.ref);
        await b.commit();
      }
    }

    const b = adminDb.batch();
    b.set(adminDb.collection("businesses").doc(BIZ_ALPHA), {
      id: BIZ_ALPHA,
      name: "Alpha G25D",
      status: "ACTIVE",
      ownerId: uidOwnerAlpha,
      plan: "ENTERPRISE",
    });
    b.set(adminDb.collection("businesses").doc(BIZ_BETA), {
      id: BIZ_BETA,
      name: "Beta G25D",
      status: "ACTIVE",
      ownerId: uidOwnerBeta,
      plan: "ENTERPRISE",
    });
    for (const [uid, biz, role, branch] of [
      [uidOwnerAlpha, BIZ_ALPHA, "OWNER", BR_HQ],
      [uidOwnerBeta, BIZ_BETA, "OWNER", BR_BETA],
      [uidMgrHq, BIZ_ALPHA, "MANAGER", BR_HQ],
      [uidMgrNorth, BIZ_ALPHA, "MANAGER", BR_NORTH],
      [uidDelegate, BIZ_ALPHA, "ACCOUNTANT", BR_HQ],
      [uidEmpHq, BIZ_ALPHA, "EMPLOYEE", BR_HQ],
      [uidEmpNorth, BIZ_ALPHA, "EMPLOYEE", BR_NORTH],
      [uidEmpBeta, BIZ_BETA, "EMPLOYEE", BR_BETA],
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
    }
    await b.commit();

    for (const uid of [
      uidOwnerAlpha,
      uidOwnerBeta,
      uidMgrHq,
      uidMgrNorth,
      uidDelegate,
      uidEmpHq,
      uidEmpNorth,
      uidEmpBeta,
    ]) {
      await claimSession(uid);
    }
  }, 30000);

  it("1-5. enforces OWNER tenant authority, cross-tenant denial, MANAGER branch scope, and OWNER-only restrictions", async () => {
    const empHqDev = await registerPendingDevice(uidEmpHq, "Emp HQ Phone");
    const empNorthDev = await registerPendingDevice(uidEmpNorth, "Emp North Laptop");

    // 2. OWNER Beta cannot approve Alpha device
    const crossApprove = await api("POST", `/api/security/devices/${empHqDev.bindingId}/approve`, uidOwnerBeta, {
      scope: "OPERATIONAL",
    });
    expect(crossApprove.status).toBe(403);
    expect(((await crossApprove.json()) as any).code).toBe("FORBIDDEN_TENANT_ACCESS");

    // 4. MANAGER HQ cannot approve North branch device
    const crossBranchApprove = await api("POST", `/api/security/devices/${empNorthDev.bindingId}/approve`, uidMgrHq, {
      scope: "OPERATIONAL",
    });
    expect(crossBranchApprove.status).toBe(403);
    expect(((await crossBranchApprove.json()) as any).code).toBe("FORBIDDEN_BRANCH_ACCESS");

    // 3. MANAGER HQ approves HQ branch device
    const mgrApproveOk = await api(
      "POST",
      `/api/security/devices/${empHqDev.bindingId}/approve`,
      uidMgrHq,
      { scope: "OPERATIONAL" },
      { "X-Correlation-Id": "corr_g25d_mgr_approve_01" }
    );
    expect(mgrApproveOk.status).toBe(200);
    expect(((await mgrApproveOk.json()) as any).binding.decidedByRole).toBe("MANAGER");

    // 1. OWNER Alpha approves North branch device (multi-branch)
    const ownerApproveNorth = await api(
      "POST",
      `/api/security/devices/${empNorthDev.bindingId}/approve`,
      uidOwnerAlpha,
      { scope: "OPERATIONAL" },
      { "X-Correlation-Id": "corr_g25d_owner_north_01" }
    );
    expect(ownerApproveNorth.status).toBe(200);
    expect(((await ownerApproveNorth.json()) as any).binding.decidedByRole).toBe("OWNER");

    // 5. MANAGER cannot perform OWNER-only operations (grant/revoke/list delegations, revoke physical device)
    const mgrGrantDel = await api("POST", "/api/security/devices/delegations", uidMgrHq, {
      delegateUid: uidEmpHq,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(mgrGrantDel.status).toBe(403);

    const mgrListDel = await api("GET", "/api/security/devices/delegations", uidMgrHq);
    expect(mgrListDel.status).toBe(403);

    const mgrRevokePhysical = await api(
      "POST",
      `/api/security/devices/physical/${empHqDev.deviceId}/revoke`,
      uidMgrHq,
      { reason: "Attempt" }
    );
    expect(mgrRevokePhysical.status).toBe(403);
  }, 30000);

  it("6-8. enforces active delegation scope/permissions, future startsAt, expiration, and immediate revocation", async () => {
    const empHqDev = await registerPendingDevice(uidEmpHq, "HQ Del Test");
    const empNorthDev = await registerPendingDevice(uidEmpNorth, "North Del Test");

    // Grant HQ-scoped delegation with ONLY LIST_PENDING + APPROVE_DEVICE (no REJECT_DEVICE!)
    const grantRes = await api("POST", "/api/security/devices/delegations", uidOwnerAlpha, {
      delegateUid: uidDelegate,
      branchId: BR_HQ,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      permissions: ["LIST_PENDING", "APPROVE_DEVICE"],
    });
    expect(grantRes.status).toBe(201);

    // 6a. Pending list is filtered strictly to HQ branch for delegate
    const pendRes = await api("GET", "/api/security/devices/pending", uidDelegate);
    expect(pendRes.status).toBe(200);
    const pendIds = ((await pendRes.json()) as any).devices.map((d: any) => d.bindingId);
    expect(pendIds).toContain(empHqDev.bindingId);
    expect(pendIds).not.toContain(empNorthDev.bindingId);

    // 6b. Delegate cannot reject when REJECT_DEVICE is not in permissions
    const rejectDenied = await api("POST", `/api/security/devices/${empHqDev.bindingId}/reject`, uidDelegate, {
      reason: "Unauthorized reject",
    });
    expect(rejectDenied.status).toBe(403);
    expect(((await rejectDenied.json()) as any).code).toBe("DELEGATION_PERMISSION_DENIED");

    // 6c. Delegate cannot approve outside granted branch
    const branchDenied = await api("POST", `/api/security/devices/${empNorthDev.bindingId}/approve`, uidDelegate, {
      scope: "OPERATIONAL",
    });
    expect(branchDenied.status).toBe(403);
    expect(((await branchDenied.json()) as any).code).toBe("FORBIDDEN_BRANCH_ACCESS");

    // 6d. Delegate approves inside HQ branch
    const approveOk = await api("POST", `/api/security/devices/${empHqDev.bindingId}/approve`, uidDelegate, {
      scope: "OPERATIONAL",
    });
    expect(approveOk.status).toBe(200);
    expect(((await approveOk.json()) as any).binding.decidedByRole).toBe("DELEGATE");

    // 6e. Scheduled delegation (startsAt in future) -> DELEGATION_NOT_YET_ACTIVE
    const futureRes = await TrustedDeviceService.grantDelegation(
      { uid: uidOwnerAlpha, business_id: BIZ_ALPHA, role: "OWNER" } as any,
      uidDelegate,
      Date.now() + 7_200_000,
      { startsAtMs: Date.now() + 3_600_000, branchId: BR_HQ }
    );
    expect(futureRes.ok).toBe(true);
    const empHqDev2 = await registerPendingDevice(uidEmpHq, "HQ Del Future");
    const notActiveRes = await api("POST", `/api/security/devices/${empHqDev2.bindingId}/approve`, uidDelegate, {
      scope: "OPERATIONAL",
    });
    expect(notActiveRes.status).toBe(403);
    expect(((await notActiveRes.json()) as any).code).toBe("DELEGATION_NOT_YET_ACTIVE");

    // 7. Expired delegation rejected
    await adminDb.collection(DEVICE_DELEGATIONS_COLLECTION).doc(`${BIZ_ALPHA}_${uidDelegate}`).set({
      id: `${BIZ_ALPHA}_${uidDelegate}`,
      business_id: BIZ_ALPHA,
      delegateUid: uidDelegate,
      grantedByUid: uidOwnerAlpha,
      grantedAt: new Date(Date.now() - 10_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      expiresAtMs: Date.now() - 1_000,
      status: "ACTIVE",
    });
    const expRes = await api("POST", `/api/security/devices/${empHqDev2.bindingId}/approve`, uidDelegate, {
      scope: "OPERATIONAL",
    });
    expect(expRes.status).toBe(403);
    expect(((await expRes.json()) as any).code).toBe("DELEGATION_EXPIRED");

    // 8. Re-grant then revoke immediately -> DELEGATION_REVOKED
    await api("POST", "/api/security/devices/delegations", uidOwnerAlpha, {
      delegateUid: uidDelegate,
      branchId: BR_HQ,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      permissions: ["APPROVE_DEVICE"],
    });
    const delRevoke = await api(
      "DELETE",
      `/api/security/devices/delegations/${uidDelegate}`,
      uidOwnerAlpha,
      { reason: "Fin de mission" }
    );
    expect(delRevoke.status).toBe(200);

    const revokedUse = await api("POST", `/api/security/devices/${empHqDev2.bindingId}/approve`, uidDelegate, {
      scope: "OPERATIONAL",
    });
    expect(revokedUse.status).toBe(403);
    expect(((await revokedUse.json()) as any).code).toBe("DELEGATION_REVOKED");
  }, 30000);

  it("9-10. enforces Maker-Checker and serializes two concurrent approvers atomically (single winner)", async () => {
    // 9a. Self-approval blocked
    const mgrDev = await registerPendingDevice(uidMgrHq, "Mgr Own Device");
    const selfApprove = await api("POST", `/api/security/devices/${mgrDev.bindingId}/approve`, uidMgrHq, {
      scope: "OPERATIONAL",
    });
    expect(selfApprove.status).toBe(403);
    expect(((await selfApprove.json()) as any).code).toBe("MAKER_CHECKER_VIOLATION");

    // 9b. Self-delegation blocked
    const selfDel = await api("POST", "/api/security/devices/delegations", uidOwnerAlpha, {
      delegateUid: uidOwnerAlpha,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(selfDel.status).toBe(400);
    expect(((await selfDel.json()) as any).code).toBe("SELF_DELEGATION_FORBIDDEN");

    // 10. Two concurrent approvers race on the SAME PENDING binding (OWNER approve vs MANAGER reject)
    const targetDev = await registerPendingDevice(uidEmpHq, "Contested Device");
    const [resA, resB] = await Promise.all([
      api("POST", `/api/security/devices/${targetDev.bindingId}/approve`, uidOwnerAlpha, { scope: "OPERATIONAL" }),
      api("POST", `/api/security/devices/${targetDev.bindingId}/reject`, uidMgrHq, { reason: "Concurrent reject" }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const loserJson: any = resA.status === 409 ? await resA.json() : await resB.json();
    expect(loserJson.code).toBe("DEVICE_ALREADY_DECIDED");

    // Subsequent approve on already-decided binding must also fail 409
    const lateApprove = await api("POST", `/api/security/devices/${targetDev.bindingId}/approve`, uidOwnerAlpha, {
      scope: "OPERATIONAL",
    });
    expect(lateApprove.status).toBe(409);
    expect(((await lateApprove.json()) as any).code).toBe("DEVICE_ALREADY_DECIDED");
  }, 30000);

  it("11-12. revokes bindings, shared physical devices safely across tenants, and kiosks immediately", async () => {
    // Shared physical device across Alpha & Beta tenants
    const alphaDev = await registerPendingDevice(uidEmpHq, "Shared Physical Device");
    const betaDev = await registerPendingDevice(uidEmpBeta, "Shared Physical Device", alphaDev.cookiePair);
    expect(betaDev.deviceId).toBe(alphaDev.deviceId);

    expect(
      (await api("POST", `/api/security/devices/${alphaDev.bindingId}/approve`, uidOwnerAlpha, { scope: "OPERATIONAL" }))
        .status
    ).toBe(200);
    expect(
      (await api("POST", `/api/security/devices/${betaDev.bindingId}/approve`, uidOwnerBeta, { scope: "OPERATIONAL" }))
        .status
    ).toBe(200);

    // 11. OWNER Alpha revokes physical device -> revokes Alpha binding ONLY, leaves Beta binding ACTIVE!
    const revPhysAlpha = await api(
      "POST",
      `/api/security/devices/physical/${alphaDev.deviceId}/revoke`,
      uidOwnerAlpha,
      { reason: "Vol suspecté chez Alpha" }
    );
    expect(revPhysAlpha.status).toBe(200);
    const revPhysJson: any = await revPhysAlpha.json();
    expect(revPhysJson.revokedBindings).toBe(1);
    expect(revPhysJson.physicalRevoked).toBe(false);

    const alphaCheck = await TrustedDeviceService.verifyOperationalDevice(
      { uid: uidEmpHq, business_id: BIZ_ALPHA, role: "EMPLOYEE", branch_id: BR_HQ } as any,
      alphaDev.rawSecret
    );
    expect(alphaCheck.ok).toBe(false);
    expect((alphaCheck as any).code).toBe("DEVICE_REVOKED");

    const betaCheck = await TrustedDeviceService.verifyOperationalDevice(
      { uid: uidEmpBeta, business_id: BIZ_BETA, role: "EMPLOYEE", branch_id: BR_BETA } as any,
      alphaDev.rawSecret
    );
    expect(betaCheck.ok).toBe(true);

    // 12. Kiosk enroll + immediate revoke + idempotent repeat
    const enrollRes = await api("POST", "/api/security/kiosks/enroll", uidOwnerAlpha, {
      branchId: BR_HQ,
      label: "Borne Entrée G25D",
      issueCookie: false,
    });
    expect(enrollRes.status).toBe(201);
    const enrollJson: any = await enrollRes.json();
    const kioskId = enrollJson.kiosk.kioskId;
    const kioskSecret = enrollJson.kioskSecret;
    expect(kioskSecret.startsWith("ftdk_")).toBe(true);

    const beforeRevoke = await KioskDeviceService.verifyKioskCredential(kioskSecret, {
      businessId: BIZ_ALPHA,
      branchId: BR_HQ,
    });
    expect(beforeRevoke.ok).toBe(true);

    const revKiosk = await api("POST", `/api/security/kiosks/${kioskId}/revoke`, uidOwnerAlpha, {
      reason: "Borne remplacée",
    });
    expect(revKiosk.status).toBe(200);
    const revKioskRepeat = await api("POST", `/api/security/kiosks/${kioskId}/revoke`, uidOwnerAlpha, {
      reason: "Idempotent",
    });
    expect(revKioskRepeat.status).toBe(200);

    const afterRevoke = await api(
      "GET",
      "/api/security/kiosks/current",
      uidOwnerAlpha,
      undefined,
      { [KIOSK_HEADER_NAME]: kioskSecret }
    );
    const afterJson: any = await afterRevoke.json();
    expect(afterJson.enrolled).toBe(false);
    expect(afterJson.code).toBe("KIOSK_REVOKED");
  }, 30000);

  it("13-15. blocks direct unauthorized calls, privilege escalation, cross-tenant reads, and audits with zero secrets", async () => {
    const empHqDev = await registerPendingDevice(uidEmpHq, "Emp Phone");

    // 13. EMPLOYEE direct API calls without permission
    expect((await api("GET", "/api/security/devices/pending", uidEmpHq)).status).toBe(403);
    expect((await api("POST", `/api/security/devices/${empHqDev.bindingId}/approve`, uidEmpHq, { scope: "OPERATIONAL" })).status).toBe(403);
    expect((await api("GET", "/api/security/devices/delegations", uidEmpHq)).status).toBe(403);
    expect((await api("GET", "/api/security/devices/history", uidEmpHq)).status).toBe(403);
    expect((await api("GET", "/api/security/kiosks", uidEmpHq)).status).toBe(403);
    expect((await api("POST", `/api/security/devices/physical/${empHqDev.deviceId}/revoke`, uidEmpHq)).status).toBe(403);

    // 14. Client privilege escalation attempts
    const badPerm = await api("POST", "/api/security/devices/delegations", uidOwnerAlpha, {
      delegateUid: uidDelegate,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      permissions: ["APPROVE_DEVICE", "MANAGE_DELEGATIONS"],
    });
    expect(badPerm.status).toBe(400);
    expect(((await badPerm.json()) as any).code).toBe("INVALID_DELEGATION_PERMISSIONS");

    const spoofBiz = await api("POST", "/api/security/devices/delegations", uidOwnerAlpha, {
      businessId: BIZ_BETA,
      delegateUid: uidDelegate,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(spoofBiz.status).toBe(403);
    expect(((await spoofBiz.json()) as any).code).toBe("FORBIDDEN_TENANT_ACCESS");

    // 15. Cross-tenant governance data isolation + forensic completeness + zero raw secrets
    await api(
      "POST",
      `/api/security/devices/${empHqDev.bindingId}/reject`,
      uidOwnerAlpha,
      { reason: "Motif audit G25D" },
      { "X-Correlation-Id": "corr_g25d_audit_01" }
    );

    const betaHist = await api("GET", `/api/security/devices/history?businessId=${BIZ_ALPHA}`, uidOwnerBeta);
    expect(betaHist.status).toBe(403);

    const betaDel = await api("GET", `/api/security/devices/delegations?businessId=${BIZ_ALPHA}`, uidOwnerBeta);
    expect(betaDel.status).toBe(403);

    const alphaHistRes = await api("GET", "/api/security/devices/history", uidOwnerAlpha);
    expect(alphaHistRes.status).toBe(200);
    const alphaHistJson: any = await alphaHistRes.json();
    const events: any[] = alphaHistJson.events || [];
    const rejectEvent = events.find((e) => e.action === "DEVICE_BINDING_REJECTED");
    expect(rejectEvent).toBeTruthy();
    expect(rejectEvent.actorId).toBe(uidOwnerAlpha);
    expect(rejectEvent.business_id).toBe(BIZ_ALPHA);
    expect(rejectEvent.branch_id).toBe(BR_HQ);
    expect(rejectEvent.targetId).toBe(empHqDev.bindingId);
    expect(rejectEvent.reason).toBe("Motif audit G25D");
    expect(rejectEvent.outcome).toBe("SUCCESS");
    expect(rejectEvent.correlationId).toBe("corr_g25d_audit_01");

    // MANAGER North cannot see HQ governance history events
    const northHistRes = await api("GET", "/api/security/devices/history", uidMgrNorth);
    expect(northHistRes.status).toBe(200);
    const northEvents: any[] = ((await northHistRes.json()) as any).events || [];
    expect(northEvents.some((e) => e.branch_id === BR_HQ)).toBe(false);

    // Zero raw secrets in history response or Firestore forensic_logs
    expect(JSON.stringify(alphaHistJson)).not.toMatch(/ftdd_|ftdk_/);
    const rawLogs = await adminDb.collection("forensic_logs").get();
    for (const d of rawLogs.docs) {
      expect(JSON.stringify(d.data())).not.toMatch(/ftdd_[a-zA-Z0-9_-]{8,}|ftdk_[a-zA-Z0-9_-]{8,}/);
    }
  }, 30000);
});
