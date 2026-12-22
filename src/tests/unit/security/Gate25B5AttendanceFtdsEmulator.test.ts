// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  AUTH_SESSIONS_COLLECTION,
  UNIQUE_SESSION_COOKIE_NAME,
} from "../../../domains/security/UniqueSessionService";

/**
 * FINOPS ERP — GATE 25B-5: ATTENDANCE BACK-OFFICE FTDS EMULATOR SUITE
 *
 * Tests the ACTUAL `createApp()` Express server against:
 * - Auth Emulator: 127.0.0.1:9099
 * - Firestore Emulator: 127.0.0.1:8088
 * - Project: `demo-finops-gate25b` (`FINOPS_EMULATOR_ONLY=true`)
 *
 * Verifies:
 * 1. All 7 back-office mutations enforce `requireActiveUniqueSession`
 *    (missing / invalid / expired / revoked -> 401; active valid -> reaches RBAC/domain).
 * 2. RBAC denials and cross-tenant isolation stay intact.
 * 3. Shared kiosk provisional exceptions (`/check-in`, `/check-out`) remain unblocked
 *    by FTDS while preserving `authenticateToken`, anti-spoofing, and tenant isolation.
 * 4. All 4 GET routes remain unchanged and accessible without FTDS cookie.
 */

const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;

const BIZ_ALPHA = "biz_g25b5_alpha";
const BIZ_BETA = "biz_g25b5_beta";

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

describe("Gate 25B-5 — Attendance Back-Office FTDS & Kiosk Exceptions (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  let ownerToken: string;
  let empToken: string;

  const uidOwner = "g25b5_owner";
  const uidEmp = "g25b5_emp";
  const empAlphaId = "emp_g25b5_emp";
  const empOwnerId = "emp_g25b5_owner";
  const empBetaId = "emp_g25b5_beta";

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

    const defs = [
      { uid: uidOwner, email: "owner@g25b5.test", claims: { business_id: BIZ_ALPHA, role: "OWNER" } },
      { uid: uidEmp, email: "emp@g25b5.test", claims: { business_id: BIZ_ALPHA, role: "EMPLOYEE" } },
    ];
    for (const d of defs) {
      await adminAuth.deleteUser(d.uid).catch(() => {});
      await adminAuth.createUser({ uid: d.uid, email: d.email, emailVerified: true });
      await adminAuth.setCustomUserClaims(d.uid, d.claims);
    }

    ownerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwner));
    empToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidEmp));
  }, 45000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (adminAuth) {
      for (const uid of [uidOwner, uidEmp]) {
        await adminAuth.deleteUser(uid).catch(() => {});
      }
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    await rulesEnv.clearFirestore();
    const batch = adminDb.batch();

    for (const [bizId, ownerUid] of [
      [BIZ_ALPHA, uidOwner],
      [BIZ_BETA, "other_beta_owner"],
    ] as const) {
      batch.set(adminDb.collection("businesses").doc(bizId), {
        id: bizId,
        name: `Test ${bizId}`,
        status: "ACTIVE",
        ownerId: ownerUid,
        plan: "ENTERPRISE",
        timezone: "America/Port-au-Prince",
      });
      batch.set(adminDb.collection("subscriptions").doc(bizId), {
        business_id: bizId,
        businessId: bizId,
        plan: "ENTERPRISE",
        status: "ACTIVE",
      });
    }

    batch.set(adminDb.collection("users").doc(uidOwner), {
      uid: uidOwner,
      email: "owner@g25b5.test",
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      role: "OWNER",
      accountStatus: "ACTIVE",
    });
    batch.set(adminDb.collection("users").doc(uidEmp), {
      uid: uidEmp,
      email: "emp@g25b5.test",
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      role: "EMPLOYEE",
      accountStatus: "ACTIVE",
    });

    batch.set(adminDb.collection("memberships").doc(`${BIZ_ALPHA}_${uidOwner}`), {
      uid: uidOwner,
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      role: "OWNER",
      status: "ACTIVE",
    });
    batch.set(adminDb.collection("memberships").doc(`${BIZ_ALPHA}_${uidEmp}`), {
      uid: uidEmp,
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      role: "EMPLOYEE",
      status: "ACTIVE",
    });

    batch.set(adminDb.collection("employees").doc(empOwnerId), {
      id: empOwnerId,
      uid: uidOwner,
      userId: uidOwner,
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      branchId: "br_alpha_1",
      branch_id: "br_alpha_1",
      name: "Owner Alpha",
      email: "owner@g25b5.test",
      role: "OWNER",
      status: "ACTIVE",
    });
    batch.set(adminDb.collection("employees").doc(empAlphaId), {
      id: empAlphaId,
      uid: uidEmp,
      userId: uidEmp,
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      branchId: "br_alpha_1",
      branch_id: "br_alpha_1",
      name: "Employee Alpha",
      email: "emp@g25b5.test",
      role: "EMPLOYEE",
      operational_profile: "vendeur",
      operationalProfile: "vendeur",
      status: "ACTIVE",
    });
    batch.set(adminDb.collection("employees").doc(empBetaId), {
      id: empBetaId,
      uid: "beta_uid",
      userId: "beta_uid",
      business_id: BIZ_BETA,
      businessId: BIZ_BETA,
      branchId: "br_beta_1",
      branch_id: "br_beta_1",
      name: "Employee Beta",
      email: "beta@g25b5.test",
      role: "EMPLOYEE",
      status: "ACTIVE",
    });

    batch.set(adminDb.collection("attendance_adjustment_requests").doc("req_missing"), {
      id: "req_missing",
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      employeeId: empAlphaId,
      sessionId: "sess_probe",
      status: "REQUESTED",
      requestedBy: uidOwner,
      requestedHours: 8,
      reason: "Seeded for RBAC test",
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

  const protectedMutations: Array<{
    path: string;
    body: Record<string, any>;
    asEmployee?: boolean;
  }> = [
    { path: "/api/attendance/override", body: { employeeId: empAlphaId, date: "2026-12-22", status: "PRESENT", reason: "RBAC override test reason" } },
    { path: "/api/attendance/bulk-import", body: { businessId: BIZ_ALPHA, records: [] } },
    { path: "/api/attendance/delete", body: { recordIds: ["att_missing"], businessId: BIZ_ALPHA } },
    { path: "/api/attendance/adjustments", body: { employeeId: empAlphaId, date: "2026-12-22", reason: "Probe" } },
    { path: "/api/attendance/adjustments/approve", body: { requestId: "req_missing", businessId: BIZ_ALPHA } },
    { path: "/api/attendance/justifications", body: { attendanceId: "att_missing", note: "Probe note" }, asEmployee: true },
    { path: "/api/attendance/justifications/just_missing/review", body: { decision: "APPROVED", reviewNote: "Probe" } },
  ];

  it("1. rejects all 7 back-office attendance mutations when FTDS session is missing, invalid, expired, or revoked", async () => {
    const invalidCookie = `${UNIQUE_SESSION_COOKIE_NAME}=ftds_${"c".repeat(64)}`;

    for (const m of protectedMutations) {
      const token = m.asEmployee ? empToken : ownerToken;
      const headersBase = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      };

      const rMissing = await fetch(`${baseUrl}${m.path}`, {
        method: "POST",
        headers: headersBase,
        body: JSON.stringify(m.body),
      });
      expect(rMissing.status, `${m.path} missing`).toBe(401);
      expect((await rMissing.json()).code).toBe("SESSION_REQUIRED");

      const rInvalid = await fetch(`${baseUrl}${m.path}`, {
        method: "POST",
        headers: { ...headersBase, Cookie: invalidCookie },
        body: JSON.stringify(m.body),
      });
      expect(rInvalid.status, `${m.path} invalid`).toBe(401);
    }

    const ownerCookie = await claim(ownerToken, "dev_owner_att");
    const empCookie = await claim(empToken, "dev_emp_att");

    // Expired
    for (const uid of [uidOwner, uidEmp]) {
      await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uid).update({
        expiresAtMs: Date.now() - 60_000,
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
    }
    for (const m of protectedMutations) {
      const rExp = await fetch(`${baseUrl}${m.path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${m.asEmployee ? empToken : ownerToken}`,
          Cookie: m.asEmployee ? empCookie : ownerCookie,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(m.body),
      });
      expect(rExp.status, `${m.path} expired`).toBe(401);
      expect((await rExp.json()).code).toBe("SESSION_EXPIRED");
    }

    // Revoked
    for (const uid of [uidOwner, uidEmp]) {
      await adminDb.collection(AUTH_SESSIONS_COLLECTION).doc(uid).update({
        status: "REVOKED",
        expiresAtMs: Date.now() + 600_000,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    }
    for (const m of protectedMutations) {
      const rRev = await fetch(`${baseUrl}${m.path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${m.asEmployee ? empToken : ownerToken}`,
          Cookie: m.asEmployee ? empCookie : ownerCookie,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(m.body),
      });
      expect(rRev.status, `${m.path} revoked`).toBe(401);
      expect((await rRev.json()).code).toBe("SESSION_REVOKED");
    }
  }, 45000);

  it("2. passes valid FTDS sessions to RBAC, enforces denials & tenant isolation, preserves kiosk check-in/out exceptions and GET routes", async () => {
    const ownerCookie = await claim(ownerToken, "dev_owner_ok");
    const empCookie = await claim(empToken, "dev_emp_ok");
    const ftdsCodes = ["SESSION_REQUIRED", "SESSION_INVALID", "SESSION_EXPIRED", "SESSION_REVOKED", "SESSION_RELEASED"];

    // Valid FTDS sessions clear middleware on all 7 back-office mutations
    for (const m of protectedMutations) {
      const r = await fetch(`${baseUrl}${m.path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${m.asEmployee ? empToken : ownerToken}`,
          Cookie: m.asEmployee ? empCookie : ownerCookie,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(m.body),
      });
      const b: any = await r.json().catch(() => ({}));
      expect(ftdsCodes, `${m.path} should pass FTDS`).not.toContain(b?.code);
      expect(ftdsCodes, `${m.path} should pass FTDS`).not.toContain(b?.error);
    }

    // RBAC refusals: EMPLOYEE denied on privileged back-office mutations
    for (const m of [
      { path: "/api/attendance/override", body: { employeeId: empAlphaId, date: "2026-12-22", status: "PRESENT", reason: "RBAC override test reason" } },
      { path: "/api/attendance/bulk-import", body: { businessId: BIZ_ALPHA, records: [{ employeeId: empAlphaId, date: "2026-12-22" }] } },
      { path: "/api/attendance/delete", body: { recordIds: ["att_missing"], businessId: BIZ_ALPHA } },
      { path: "/api/attendance/adjustments/approve", body: { requestId: "req_missing", businessId: BIZ_ALPHA } },
      { path: "/api/attendance/justifications/just_missing/review", body: { decision: "APPROVED", reviewNote: "Attempt" } },
    ]) {
      const rDeny = await fetch(`${baseUrl}${m.path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${empToken}`,
          Cookie: empCookie,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(m.body),
      });
      expect(rDeny.status, `EMPLOYEE denied on ${m.path}`).toBe(403);
    }

    // Cross-tenant isolation on /override
    const rCrossOverride = await fetch(`${baseUrl}/api/attendance/override`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ employeeId: empBetaId, date: "2026-12-22", status: "PRESENT", businessId: BIZ_ALPHA, reason: "Cross-tenant override attempt" }),
    });
    expect(rCrossOverride.status).toBe(403);

    // --- Provisional kiosk exceptions: /check-in & /check-out ---
    // 1. Unauthenticated still rejected with 401 (no auth bypass)
    const rNoAuthIn = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ employeeId: empAlphaId }),
    });
    expect(rNoAuthIn.status).toBe(401);

    const rNoAuthOut = await fetch(`${baseUrl}/api/attendance/check-out`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ employeeId: empAlphaId }),
    });
    expect(rNoAuthOut.status).toBe(401);

    // 2. Legitimate check-in WITHOUT FTDS cookie works
    const rCheckIn = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ employeeId: empAlphaId, method: "MANUAL" }),
    });
    const checkInBody: any = await rCheckIn.json();
    expect(rCheckIn.status, JSON.stringify(checkInBody)).toBe(200);
    expect(checkInBody.success).toBe(true);
    const sessionId = checkInBody.sessionId || checkInBody.session?.id || checkInBody.id;

    // 3. Cross-tenant check-in spoofed businessId denied
    const rCrossIn = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ employeeId: empBetaId, businessId: BIZ_ALPHA, method: "MANUAL" }),
    });
    expect(rCrossIn.status).toBe(403);

    // 4. Spoofed employeeId on check-out denied with 403 IDENTITY_SPOOFING_DETECTED
    if (sessionId) {
      const rSpoofOut = await fetch(`${baseUrl}/api/attendance/check-out`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify({ sessionId, employeeId: empOwnerId, method: "MANUAL" }),
      });
      expect(rSpoofOut.status).toBe(403);
      expect((await rSpoofOut.json()).error).toBe("IDENTITY_SPOOFING_DETECTED");
    }

    // 5. Legitimate check-out WITHOUT FTDS cookie works
    const rCheckOut = await fetch(`${baseUrl}/api/attendance/check-out`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${empToken}`,
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({
        ...(sessionId ? { sessionId } : {}),
        employeeId: empAlphaId,
        method: "MANUAL",
      }),
    });
    const checkOutBody: any = await rCheckOut.json();
    expect(rCheckOut.status, JSON.stringify(checkOutBody)).toBe(200);
    expect(checkOutBody.success).toBe(true);

    // --- All 4 GET routes remain unchanged & accessible WITHOUT FTDS cookie ---
    for (const url of [
      `/api/attendance/employees/search?q=Alpha`,
      `/api/attendance/record?employeeId=${empAlphaId}&date=2026-12-22`,
      `/api/attendance/my-justifications`,
      `/api/attendance/my-history`,
    ]) {
      const rGet = await fetch(`${baseUrl}${url}`, {
        headers: { Authorization: `Bearer ${url.includes("/my-") ? empToken : ownerToken}` },
      });
      const gBody: any = await rGet.json().catch(() => ({}));
      expect(rGet.status, `${url} should stay accessible without FTDS`).toBe(200);
      expect(ftdsCodes).not.toContain(gBody?.code);
    }
  }, 45000);
});
