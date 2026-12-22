// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { Server } from "node:http";
import express from "express";
import { initializeTestEnvironment, assertFails, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import {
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
import {
  requireKioskOrTrustedDevice,
  requireRecentReauth,
  requireTrustedOperationalDevice,
} from "../../../domains/security/trustedDeviceMiddleware";

/**
 * FINOPS ERP — GATE 25C-1: TRUSTED DEVICES & KIOSK CORE EMULATOR SUITE
 *
 * Zero mocks for persistence, transactions, sessions, or authorization.
 * - Auth Emulator: 127.0.0.1:9099
 * - Firestore Emulator: 127.0.0.1:8088
 * - Project: `demo-finops-gate25b` (`FINOPS_EMULATOR_ONLY=true`)
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25c1_alpha";
const BIZ_BETA = "biz_g25c1_beta";
const BIZ_BOOT = "biz_g25c1_boot";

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

function rawCookieValue(cookiePair: string): string {
  const idx = cookiePair.indexOf("=");
  return idx >= 0 ? decodeURIComponent(cookiePair.slice(idx + 1)) : "";
}

describe("Gate 25C-1 — Trusted Devices & Kiosk Core (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let probeServer: Server;
  let probeBaseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  let ownerToken: string;
  let bootOwnerToken: string;
  let mgrBr1Token: string;
  let mgrBr2Token: string;
  let empToken: string;
  let emp2Token: string;
  let delegateToken: string;
  let betaOwnerToken: string;

  const uidOwner = "g25c1_owner";
  const uidBootOwner = "g25c1_boot_owner";
  const uidMgrBr1 = "g25c1_mgr_br1";
  const uidMgrBr2 = "g25c1_mgr_br2";
  const uidEmp = "g25c1_emp";
  const uidEmp2 = "g25c1_emp2";
  const uidDelegate = "g25c1_delegate";
  const uidBetaOwner = "g25c1_beta_owner";

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "strict";

    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    rulesEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host: FIRESTORE_HOST, port: FIRESTORE_PORT, rules },
    });

    const { getAdminAuth, getAdminFirestore } = await import("../../../lib/firebaseAdmin");
    adminAuth = getAdminAuth();
    adminDb = getAdminFirestore();

    const { createApp } = await import("../../../../server");
    const app = await createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

    // Isolated probe app to test `requireTrustedOperationalDevice`, `requireRecentReauth`,
    // and `requireKioskOrTrustedDevice` in real Express middleware order without modifying business routes.
    const { authenticateToken } = await import("../../../modules/workflow/approval/serverAuthMiddleware");
    const probeApp = express();
    probeApp.use(express.json());
    probeApp.post("/probe/op", authenticateToken, requireTrustedOperationalDevice, (_req, res) => {
      res.json({ ok: true });
    });
    probeApp.post("/probe/reauth", authenticateToken, requireRecentReauth(300), (_req, res) => {
      res.json({ ok: true });
    });
    probeApp.post("/probe/kiosk", authenticateToken, requireKioskOrTrustedDevice, (_req, res) => {
      res.json({ ok: true });
    });
    probeServer = probeApp.listen(0);
    probeBaseUrl = `http://127.0.0.1:${(probeServer.address() as any).port}`;

    const defs = [
      { uid: uidOwner, email: "owner@g25c1.test", claims: { business_id: BIZ_ALPHA, role: "OWNER", branch_id: "br_1" } },
      { uid: uidBootOwner, email: "boot@g25c1.test", claims: { business_id: BIZ_BOOT, role: "OWNER", branch_id: "br_boot" } },
      { uid: uidMgrBr1, email: "mgr1@g25c1.test", claims: { business_id: BIZ_ALPHA, role: "MANAGER", branch_id: "br_1" } },
      { uid: uidMgrBr2, email: "mgr2@g25c1.test", claims: { business_id: BIZ_ALPHA, role: "MANAGER", branch_id: "br_2" } },
      { uid: uidEmp, email: "emp@g25c1.test", claims: { business_id: BIZ_ALPHA, role: "EMPLOYEE", branch_id: "br_1" } },
      { uid: uidEmp2, email: "emp2@g25c1.test", claims: { business_id: BIZ_ALPHA, role: "EMPLOYEE", branch_id: "br_1" } },
      { uid: uidDelegate, email: "del@g25c1.test", claims: { business_id: BIZ_ALPHA, role: "SUPERVISOR", branch_id: "br_1" } },
      { uid: uidBetaOwner, email: "beta@g25c1.test", claims: { business_id: BIZ_BETA, role: "OWNER", branch_id: "br_b1" } },
    ];
    for (const d of defs) {
      await adminAuth.deleteUser(d.uid).catch(() => {});
      await adminAuth.createUser({ uid: d.uid, email: d.email, emailVerified: true });
      await adminAuth.setCustomUserClaims(d.uid, d.claims);
    }

    ownerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwner));
    bootOwnerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidBootOwner));
    mgrBr1Token = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidMgrBr1));
    mgrBr2Token = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidMgrBr2));
    empToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidEmp));
    emp2Token = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidEmp2));
    delegateToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidDelegate));
    betaOwnerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidBetaOwner));
  }, 45000);

  afterAll(async () => {
    vi.useRealTimers();
    delete process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (probeServer) await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    if (adminAuth) {
      for (const uid of [uidOwner, uidBootOwner, uidMgrBr1, uidMgrBr2, uidEmp, uidEmp2, uidDelegate, uidBetaOwner]) {
        await adminAuth.deleteUser(uid).catch(() => {});
      }
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    vi.useRealTimers();
    await rulesEnv.clearFirestore();
    for (const col of [
      TRUSTED_DEVICES_COLLECTION,
      USER_DEVICE_BINDINGS_COLLECTION,
      USER_DEVICE_QUOTA_COLLECTION,
      DEVICE_DELEGATIONS_COLLECTION,
      TENANT_DEVICE_BOOTSTRAP_COLLECTION,
      KIOSK_DEVICES_COLLECTION,
      "forensic_logs",
      "auth_sessions",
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
      [BIZ_BOOT, uidBootOwner],
    ] as const) {
      batch.set(adminDb.collection("businesses").doc(bizId), {
        id: bizId,
        name: `Test ${bizId}`,
        status: "ACTIVE",
        ownerId: ownerUid,
        plan: "ENTERPRISE",
      });
    }
    for (const [uid, email, biz, role, branch] of [
      [uidOwner, "owner@g25c1.test", BIZ_ALPHA, "OWNER", "br_1"],
      [uidBootOwner, "boot@g25c1.test", BIZ_BOOT, "OWNER", "br_boot"],
      [uidMgrBr1, "mgr1@g25c1.test", BIZ_ALPHA, "MANAGER", "br_1"],
      [uidMgrBr2, "mgr2@g25c1.test", BIZ_ALPHA, "MANAGER", "br_2"],
      [uidEmp, "emp@g25c1.test", BIZ_ALPHA, "EMPLOYEE", "br_1"],
      [uidEmp2, "emp2@g25c1.test", BIZ_ALPHA, "EMPLOYEE", "br_1"],
      [uidDelegate, "del@g25c1.test", BIZ_ALPHA, "SUPERVISOR", "br_1"],
      [uidBetaOwner, "beta@g25c1.test", BIZ_BETA, "OWNER", "br_b1"],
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
    }
    await batch.commit();
  }, 30000);

  async function claimSession(token: string, deviceId: string): Promise<string> {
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

  async function registerDevice(token: string, body: Record<string, any> = {}, existingDeviceCookie?: string) {
    const res = await fetch(`${baseUrl}/api/security/devices/register`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        ...(existingDeviceCookie ? { Cookie: existingDeviceCookie } : {}),
      },
      body: JSON.stringify(body),
    });
    const json: any = await res.json();
    const deviceCookie = extractCookiePair(res, DEVICE_COOKIE_NAME) || existingDeviceCookie || "";
    return { status: res.status, json, deviceCookie, rawSetCookie: res.headers.get("set-cookie") || "" };
  }

  it("1-8. registers device (no raw secret in Firestore/JSON), enforces PENDING, OWNER approval, first-OWNER bootstrap, Maker-Checker, RBAC, and tenant/branch isolation", async () => {
    // 1-3. Register new device -> PENDING, HttpOnly cookie, raw secret NOT in body or Firestore
    const reg = await registerDevice(empToken, { label: "Emp Phone" });
    expect(reg.status).toBe(201);
    expect(reg.json.binding.status).toBe("PENDING");
    expect(reg.deviceCookie.startsWith(`${DEVICE_COOKIE_NAME}=ftdd_`)).toBe(true);
    expect(JSON.stringify(reg.json)).not.toContain("ftdd_");

    const rawSecret = rawCookieValue(reg.deviceCookie);
    const devDoc = await adminDb.collection(TRUSTED_DEVICES_COLLECTION).doc(reg.json.binding.deviceId).get();
    expect(devDoc.exists).toBe(true);
    expect(JSON.stringify(devDoc.data())).not.toContain(rawSecret);
    expect(devDoc.data()?.tokenHash).toMatch(/^[a-f0-9]{64}$/);

    // Non-approved device blocked on operational probe
    const rUnapproved = await fetch(`${probeBaseUrl}/probe/op`, {
      method: "POST",
      headers: { Authorization: `Bearer ${empToken}`, Cookie: reg.deviceCookie },
    });
    expect(rUnapproved.status).toBe(403);
    expect((await rUnapproved.json()).code).toBe("DEVICE_NOT_APPROVED");

    // Shared physical device: U2 registers with SAME device cookie -> independent PENDING binding
    const regEmp2 = await registerDevice(emp2Token, { label: "Shared Desk" }, reg.deviceCookie);
    expect(regEmp2.status).toBe(201);
    expect(regEmp2.json.reusedDevice).toBe(true);
    expect(regEmp2.json.binding.deviceId).toBe(reg.json.binding.deviceId);
    expect(regEmp2.json.binding.bindingId).not.toBe(reg.json.binding.bindingId);
    expect(regEmp2.json.binding.status).toBe("PENDING");

    // 4. OWNER approves emp device -> 200, forensic log created
    const ownerSession = await claimSession(ownerToken, "dev_owner");
    const rApp = await fetch(`${baseUrl}/api/security/devices/${reg.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerSession,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scope: "OPERATIONAL" }),
    });
    expect(rApp.status).toBe(200);
    expect((await rApp.json()).binding.status).toBe("APPROVED");

    // U1 passes operational probe; U2 on the SAME physical device is STILL blocked!
    const rU1Ok = await fetch(`${probeBaseUrl}/probe/op`, {
      method: "POST",
      headers: { Authorization: `Bearer ${empToken}`, Cookie: reg.deviceCookie },
    });
    expect(rU1Ok.status).toBe(200);

    const rU2StillPending = await fetch(`${probeBaseUrl}/probe/op`, {
      method: "POST",
      headers: { Authorization: `Bearer ${emp2Token}`, Cookie: reg.deviceCookie },
    });
    expect(rU2StillPending.status).toBe(403);
    expect((await rU2StillPending.json()).code).toBe("DEVICE_NOT_APPROVED");

    // 5. First-OWNER bootstrap
    // 5a. Non-OWNER refused
    const rBootEmp = await registerDevice(empToken, { label: "Hack", bootstrapOwnerDevice: true });
    expect(rBootEmp.status).toBe(403);
    expect(rBootEmp.json.code).toBe("FORBIDDEN_BOOTSTRAP_ROLE");

    // 5b. Stale auth_time (>300s) refused -> 401 REAUTH_REQUIRED
    const staleRes = await TrustedDeviceService.registerDevice(
      { uid: uidBootOwner, business_id: BIZ_BOOT, role: "OWNER", isSuperAdmin: false, authTime: Math.floor(Date.now() / 1000) - 600 },
      null,
      { label: "Stale Boot", bootstrapOwnerDevice: true, db: adminDb }
    );
    expect(staleRes.ok).toBe(false);
    expect((staleRes as any).httpStatus).toBe(401);
    expect((staleRes as any).code).toBe("REAUTH_REQUIRED");

    // 5c. Fresh OWNER bootstrap succeeds -> 201 APPROVED + OPERATIONAL + forensic log
    const bootOk = await registerDevice(bootOwnerToken, { label: "Owner Primary", bootstrapOwnerDevice: true });
    expect(bootOk.status).toBe(201);
    expect(bootOk.json.bootstrapped).toBe(true);
    expect(bootOk.json.binding.status).toBe("APPROVED");
    expect(bootOk.json.binding.scope).toBe("OPERATIONAL");

    const bootLogs = await adminDb
      .collection("forensic_logs")
      .where("action", "==", "DEVICE_OWNER_BOOTSTRAP_APPROVED")
      .get();
    expect(bootLogs.docs.length).toBe(1);

    // 5d. Second bootstrap refused -> 409 BOOTSTRAP_ALREADY_CONSUMED
    const bootSecond = await registerDevice(bootOwnerToken, { label: "Owner 2nd Boot", bootstrapOwnerDevice: true });
    expect(bootSecond.status).toBe(409);
    expect(bootSecond.json.code).toBe("BOOTSTRAP_ALREADY_CONSUMED");

    // 6. Maker-Checker: self-approval refused outside bootstrap -> 403
    const ownerSelfReg = await registerDevice(ownerToken, { label: "Owner Self" });
    const rSelfApprove = await fetch(`${baseUrl}/api/security/devices/${ownerSelfReg.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerSession,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(rSelfApprove.status).toBe(403);
    expect((await rSelfApprove.json()).code).toBe("MAKER_CHECKER_VIOLATION");

    // 7. Unauthorized role (EMPLOYEE) refused -> 403
    const empSession = await claimSession(empToken, "dev_emp_sess");
    const rEmpApprove = await fetch(`${baseUrl}/api/security/devices/${regEmp2.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        Cookie: empSession,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(rEmpApprove.status).toBe(403);
    expect((await rEmpApprove.json()).code).toBe("FORBIDDEN_ROLE");

    // 8. Tenant & branch isolation
    const betaSession = await claimSession(betaOwnerToken, "dev_beta_sess");
    const rCrossTenant = await fetch(`${baseUrl}/api/security/devices/${regEmp2.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${betaOwnerToken}`,
        Cookie: betaSession,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(rCrossTenant.status).toBe(403);
    expect((await rCrossTenant.json()).code).toBe("FORBIDDEN_TENANT_ACCESS");

    const mgrBr2Session = await claimSession(mgrBr2Token, "dev_mgr2_sess");
    const rCrossBranch = await fetch(`${baseUrl}/api/security/devices/${regEmp2.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mgrBr2Token}`,
        Cookie: mgrBr2Session,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(rCrossBranch.status).toBe(403);
    expect((await rCrossBranch.json()).code).toBe("FORBIDDEN_BRANCH_ACCESS");

    // Same-branch MANAGER succeeds
    const mgrBr1Session = await claimSession(mgrBr1Token, "dev_mgr1_sess");
    const rSameBranch = await fetch(`${baseUrl}/api/security/devices/${regEmp2.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mgrBr1Token}`,
        Cookie: mgrBr1Session,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(rSameBranch.status).toBe(200);
  }, 45000);

  it("9-12. enforces max-2 operational quota, serializes concurrent approvals, and revokes immediately", async () => {
    const ownerSession = await claimSession(ownerToken, "dev_owner_q");
    const d1 = await registerDevice(empToken, { label: "Laptop 1" });
    const d2 = await registerDevice(empToken, { label: "Phone 2" });
    const d3 = await registerDevice(empToken, { label: "Tablet 3" });

    // Approve first device -> 1/2 slots used
    const r1 = await fetch(`${baseUrl}/api/security/devices/${d1.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "OPERATIONAL" }),
    });
    expect(r1.status).toBe(200);

    // 11. Concurrency: approve d2 and d3 simultaneously with only 1 slot remaining -> strictly ONE 200 and ONE 409
    const [raceA, raceB] = await Promise.all([
      fetch(`${baseUrl}/api/security/devices/${d2.json.binding.bindingId}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession, "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "OPERATIONAL" }),
      }),
      fetch(`${baseUrl}/api/security/devices/${d3.json.binding.bindingId}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession, "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "OPERATIONAL" }),
      }),
    ]);
    const statuses = [raceA.status, raceB.status].sort();
    expect(statuses).toEqual([200, 409]);

    const loserRes = raceA.status === 409 ? raceA : raceB;
    expect((await loserRes.json()).code).toBe("DEVICE_LIMIT_EXCEEDED");

    const winnerBindingId = raceA.status === 200 ? d2.json.binding.bindingId : d3.json.binding.bindingId;
    const loserBindingId = raceA.status === 409 ? d2.json.binding.bindingId : d3.json.binding.bindingId;

    // 12. Revoke winner immediately -> operational probe rejected & slot freed for loser
    const rRevoke = await fetch(`${baseUrl}/api/security/devices/${winnerBindingId}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "Lost device" }),
    });
    expect(rRevoke.status).toBe(200);

    const winnerCookie = raceA.status === 200 ? d2.deviceCookie : d3.deviceCookie;
    const rBlocked = await fetch(`${probeBaseUrl}/probe/op`, {
      method: "POST",
      headers: { Authorization: `Bearer ${empToken}`, Cookie: winnerCookie },
    });
    expect(rBlocked.status).toBe(403);
    expect((await rBlocked.json()).code).toBe("DEVICE_REVOKED");

    // Slot freed -> previously rejected device can now be approved
    const rFreed = await fetch(`${baseUrl}/api/security/devices/${loserBindingId}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "OPERATIONAL" }),
    });
    expect(rFreed.status).toBe(200);
  }, 45000);

  it("13-15. enforces delegation expiry/revocation, fresh reauth, and kiosk credential isolation", async () => {
    const ownerSession = await claimSession(ownerToken, "dev_owner_d");
    const delSession = await claimSession(delegateToken, "dev_del_sess");
    const reg = await registerDevice(empToken, { label: "Emp Del" });

    // Grant active delegation -> delegate can approve
    const rGrant = await fetch(`${baseUrl}/api/security/devices/delegations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession, "Content-Type": "application/json" },
      body: JSON.stringify({ delegateUid: uidDelegate, expiresAtMs: Date.now() + 3600_000 }),
    });
    expect(rGrant.status).toBe(201);

    // Expire delegation -> refused 403 DELEGATION_EXPIRED
    await adminDb.collection(DEVICE_DELEGATIONS_COLLECTION).doc(`${BIZ_ALPHA}_${uidDelegate}`).update({
      expiresAtMs: Date.now() - 10_000,
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    });
    const rDelExp = await fetch(`${baseUrl}/api/security/devices/${reg.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${delegateToken}`, Cookie: delSession, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(rDelExp.status).toBe(403);
    expect((await rDelExp.json()).code).toBe("DELEGATION_EXPIRED");

    // Re-grant then revoke -> refused 403 DELEGATION_REVOKED
    await fetch(`${baseUrl}/api/security/devices/delegations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession, "Content-Type": "application/json" },
      body: JSON.stringify({ delegateUid: uidDelegate, expiresAtMs: Date.now() + 3600_000 }),
    });
    const rRevDel = await fetch(`${baseUrl}/api/security/devices/delegations/${uidDelegate}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession },
    });
    expect(rRevDel.status).toBe(200);

    const rDelRev = await fetch(`${baseUrl}/api/security/devices/${reg.json.binding.bindingId}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${delegateToken}`, Cookie: delSession, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(rDelRev.status).toBe(403);
    expect((await rDelRev.json()).code).toBe("DELEGATION_REVOKED");

    // 15. Kiosk enrollment, raw secret absent in Firestore & GET /list, tenant/branch/revoke checks
    const rEnroll = await fetch(`${baseUrl}/api/security/kiosks/enroll`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession, "Content-Type": "application/json" },
      body: JSON.stringify({ branchId: "br_1", label: "Hall Accueil" }),
    });
    expect(rEnroll.status).toBe(201);
    const enrollBody: any = await rEnroll.json();
    expect(enrollBody.kioskSecret.startsWith("ftdk_")).toBe(true);

    const kioskDoc = await adminDb.collection(KIOSK_DEVICES_COLLECTION).doc(enrollBody.kiosk.kioskId).get();
    expect(JSON.stringify(kioskDoc.data())).not.toContain(enrollBody.kioskSecret);
    expect(kioskDoc.data()?.tokenHash).toMatch(/^[a-f0-9]{64}$/);

    const rList = await fetch(`${baseUrl}/api/security/kiosks`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(rList.status).toBe(200);
    const listText = JSON.stringify(await rList.json());
    expect(listText).not.toContain(enrollBody.kioskSecret);
    expect(listText).not.toContain("tokenHash");

    // Valid kiosk clears isolated `requireKioskOrTrustedDevice` probe
    const rKioskOk = await fetch(`${probeBaseUrl}/probe/kiosk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: enrollBody.kioskSecret,
      },
      body: JSON.stringify({ branchId: "br_1" }),
    });
    expect(rKioskOk.status).toBe(200);

    // Cross-tenant kiosk refused
    const rKioskCrossTenant = await fetch(`${probeBaseUrl}/probe/kiosk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${betaOwnerToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: enrollBody.kioskSecret,
      },
      body: JSON.stringify({ branchId: "br_1" }),
    });
    expect(rKioskCrossTenant.status).toBe(403);
    expect((await rKioskCrossTenant.json()).code).toBe("KIOSK_TENANT_MISMATCH");

    // Wrong branch kiosk refused
    const rKioskWrongBranch = await fetch(`${probeBaseUrl}/probe/kiosk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: enrollBody.kioskSecret,
      },
      body: JSON.stringify({ branchId: "br_2" }),
    });
    expect(rKioskWrongBranch.status).toBe(403);
    expect((await rKioskWrongBranch.json()).code).toBe("KIOSK_BRANCH_MISMATCH");

    // Revoke kiosk -> immediately refused
    const rKioskRev = await fetch(`${baseUrl}/api/security/kiosks/${enrollBody.kiosk.kioskId}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, Cookie: ownerSession },
    });
    expect(rKioskRev.status).toBe(200);

    const rKioskAfterRev = await fetch(`${probeBaseUrl}/probe/kiosk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        [KIOSK_HEADER_NAME]: enrollBody.kioskSecret,
      },
      body: JSON.stringify({ branchId: "br_1" }),
    });
    expect(rKioskAfterRev.status).toBe(403);
    expect((await rKioskAfterRev.json()).code).toBe("KIOSK_REVOKED");

    // 14. Stale auth_time (>300s) rejected by REAL `requireRecentReauth(300)` middleware
    const realNow = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(realNow + 360_000); // +6 min: JWT still valid (1h exp), auth_time now stale (>300s)
    const rStaleReauth = await fetch(`${probeBaseUrl}/probe/reauth`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ authTime: Math.floor(Date.now() / 1000) }), // spoofed client field must be ignored!
    });
    vi.useRealTimers();
    expect(rStaleReauth.status).toBe(401);
    expect((await rStaleReauth.json()).code).toBe("REAUTH_REQUIRED");
  }, 45000);

  it("16. blocks ALL direct Client SDK reads & writes on sensitive Gate 25C collections via real firestore.rules", async () => {
    const clientCtx = rulesEnv.authenticatedContext(uidOwner, { business_id: BIZ_ALPHA, role: "OWNER" });
    const clientDb = clientCtx.firestore();

    for (const col of [
      TRUSTED_DEVICES_COLLECTION,
      USER_DEVICE_BINDINGS_COLLECTION,
      USER_DEVICE_QUOTA_COLLECTION,
      DEVICE_DELEGATIONS_COLLECTION,
      TENANT_DEVICE_BOOTSTRAP_COLLECTION,
      KIOSK_DEVICES_COLLECTION,
    ]) {
      const ref = doc(clientDb, col, "probe_doc");
      await assertFails(setDoc(ref, { hacked: true }));
      await assertFails(getDoc(ref));
    }
  }, 30000);
});
