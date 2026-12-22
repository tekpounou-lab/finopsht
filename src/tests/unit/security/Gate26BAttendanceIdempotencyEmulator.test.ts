// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Server } from "node:http";
import { initializeTestEnvironment, RulesTestEnvironment } from "@firebase/rules-unit-testing";

/**
 * FINOPS ERP — GATE 26B: ATTENDANCE CHECK-IN IDEMPOTENCY & CONCURRENCY (REAL EMULATOR)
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

const BIZ_ALPHA = "biz_g26b_alpha";
const BIZ_BETA = "biz_g26b_beta";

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

describe("Gate 26B — Attendance Check-In Idempotency & Concurrency (Real Emulator)", () => {
  let server: Server;
  let baseUrl: string;
  let adminAuth: any;
  let adminDb: any;
  let rulesEnv: RulesTestEnvironment;

  let ownerToken: string;

  const uidOwner = "g26b_owner";
  const empRetryId = "emp_g26b_retry";
  const empConcurrentId = "emp_g26b_concurrent";
  const empConflict1Id = "emp_g26b_conflict_1";
  const empConflict2Id = "emp_g26b_conflict_2";
  const empIndependentId = "emp_g26b_independent";
  const empBetaId = "emp_g26b_beta";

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

    await adminAuth.deleteUser(uidOwner).catch(() => {});
    await adminAuth.createUser({ uid: uidOwner, email: "g26b.owner@example.com", emailVerified: true, password: "Password123!" });
    await adminAuth.setCustomUserClaims(uidOwner, { role: "OWNER", business_id: BIZ_ALPHA });
    ownerToken = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(uidOwner));

    // Seed once via batch on the real Admin Firestore database (including named DB support)
    const batch = adminDb.batch();
    batch.set(adminDb.collection("businesses").doc(BIZ_ALPHA), {
      id: BIZ_ALPHA,
      name: "Gate 26B Alpha",
      status: "ACTIVE",
      ownerId: uidOwner,
      plan: "ENTERPRISE",
      timezone: "America/Port-au-Prince",
    });
    batch.set(adminDb.collection("businesses").doc(BIZ_BETA), {
      id: BIZ_BETA,
      name: "Gate 26B Beta",
      status: "ACTIVE",
      plan: "ENTERPRISE",
      timezone: "America/Port-au-Prince",
    });
    batch.set(adminDb.collection("subscriptions").doc(BIZ_ALPHA), {
      business_id: BIZ_ALPHA,
      businessId: BIZ_ALPHA,
      plan: "ENTERPRISE",
      status: "ACTIVE",
    });
    batch.set(adminDb.collection("users").doc(uidOwner), {
      uid: uidOwner,
      email: "g26b.owner@example.com",
      role: "OWNER",
      business_id: BIZ_ALPHA,
      status: "ACTIVE",
    });
    for (const empId of [empRetryId, empConcurrentId, empConflict1Id, empConflict2Id, empIndependentId]) {
      batch.set(adminDb.collection("employees").doc(empId), {
        id: empId,
        business_id: BIZ_ALPHA,
        branchId: "br_alpha",
        name: `Employee ${empId}`,
        role: empId === empRetryId ? "JUNIOR_TELLER" : "EMPLOYEE",
        status: "ACTIVE",
      });
      batch.delete(adminDb.collection("attendance_status").doc(empId));
    }
    batch.set(adminDb.collection("employees").doc(empBetaId), {
      id: empBetaId,
      business_id: BIZ_BETA,
      branchId: "br_beta",
      name: "Emp Beta",
      role: "EMPLOYEE",
      status: "ACTIVE",
    });
    await batch.commit();
  }, 60000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (adminAuth) {
      await adminAuth.deleteUser(uidOwner).catch(() => {});
    }
    await rulesEnv?.cleanup();
  }, 30000);

  beforeEach(async () => {
    // Each test uses a dedicated employeeId & unique idempotencyKey to guarantee strict isolation
  });

  const postCheckIn = (body: Record<string, any>, token = ownerToken) =>
    fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  it("creates one session on normal check-in and replays cleanly on retry with the same idempotencyKey", async () => {
    const key = `qr_in_${empRetryId}_${Date.now()}`;

    const r1 = await postCheckIn({
      employeeId: empRetryId,
      businessId: BIZ_ALPHA,
      branchId: "br_alpha",
      method: "MANUAL",
      deviceId: "dev_kiosk_1",
      idempotencyKey: key,
    });
    expect(r1.status).toBe(200);
    const j1: any = await r1.json();
    expect(j1.success).toBe(true);
    expect(j1.session?.sessionId).toBeTruthy();

    // Retry simulating uncertain client timeout with the EXACT SAME idempotencyKey
    const r2 = await postCheckIn({
      employeeId: empRetryId,
      businessId: BIZ_ALPHA,
      branchId: "br_alpha",
      method: "MANUAL",
      deviceId: "dev_kiosk_1",
      idempotencyKey: key,
    });
    expect(r2.status).toBe(200);
    const j2: any = await r2.json();
    expect(j2.success).toBe(true);
    expect(j2.idempotentReplay).toBe(true);
    expect(j2.session?.sessionId).toBe(j1.session.sessionId);

    const sessions = await adminDb
      .collection("attendance_sessions")
      .where("business_id", "==", BIZ_ALPHA)
      .where("employeeId", "==", empRetryId)
      .get();
    expect(sessions.size).toBe(1);
  });

  it("handles 2 concurrent check-in requests with the same idempotencyKey with exactly 1 business write", async () => {
    const key = `qr_in_${empConcurrentId}_${Date.now()}`;
    const payload = {
      employeeId: empConcurrentId,
      businessId: BIZ_ALPHA,
      branchId: "br_alpha",
      method: "MANUAL",
      deviceId: "dev_kiosk_1",
      idempotencyKey: key,
    };

    const [r1, r2] = await Promise.all([postCheckIn(payload), postCheckIn(payload)]);
    const bodies = await Promise.all([r1.json(), r2.json()]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect((bodies[0] as any).session.sessionId).toBe((bodies[1] as any).session.sessionId);
    const replayCount = bodies.filter((b: any) => b.idempotentReplay === true).length;
    expect(replayCount).toBe(1);

    const sessions = await adminDb
      .collection("attendance_sessions")
      .where("business_id", "==", BIZ_ALPHA)
      .where("employeeId", "==", empConcurrentId)
      .get();
    expect(sessions.size).toBe(1);
  });

  it("rejects reusing an idempotencyKey for a different employee (IDEMPOTENCY_KEY_CONFLICT)", async () => {
    const sharedKey = `qr_in_conflict_${Date.now()}`;

    const r1 = await postCheckIn({
      employeeId: empConflict1Id,
      businessId: BIZ_ALPHA,
      branchId: "br_alpha",
      method: "MANUAL",
      deviceId: "dev_kiosk_1",
      idempotencyKey: sharedKey,
    });
    expect(r1.status).toBe(200);

    const r2 = await postCheckIn({
      employeeId: empConflict2Id,
      businessId: BIZ_ALPHA,
      branchId: "br_alpha",
      method: "MANUAL",
      deviceId: "dev_kiosk_1",
      idempotencyKey: sharedKey,
    });
    expect(r2.status).toBeGreaterThanOrEqual(400);
    const j2: any = await r2.json();
    expect(JSON.stringify(j2)).toContain("IDEMPOTENCY_KEY_CONFLICT");

    const emp2Sessions = await adminDb
      .collection("attendance_sessions")
      .where("business_id", "==", BIZ_ALPHA)
      .where("employeeId", "==", empConflict2Id)
      .get();
    expect(emp2Sessions.size).toBe(0);
  });

  it("allows an independent attempt with a new key for another employee and preserves unauth/cross-tenant denials", async () => {
    const rEmp2 = await postCheckIn({
      employeeId: empIndependentId,
      businessId: BIZ_ALPHA,
      branchId: "br_alpha",
      method: "MANUAL",
      deviceId: "dev_kiosk_1",
      idempotencyKey: `qr_in_${empIndependentId}_${Date.now()}`,
    });
    expect(rEmp2.status).toBe(200);

    const rUnauth = await postCheckIn(
      { employeeId: empIndependentId, businessId: BIZ_ALPHA, method: "MANUAL", deviceId: "d1" },
      ""
    );
    expect(rUnauth.status).toBe(401);

    const rCrossTenant = await postCheckIn({
      employeeId: empBetaId,
      businessId: BIZ_BETA,
      branchId: "br_beta",
      method: "MANUAL",
      deviceId: "d1",
      idempotencyKey: `qr_in_cross_${Date.now()}`,
    });
    expect([403, 404]).toContain(rCrossTenant.status);
  });
});
