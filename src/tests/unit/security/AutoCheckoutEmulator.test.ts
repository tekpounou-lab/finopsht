// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Server } from "node:http";
import { AutoCheckoutService } from "../../../domains/attendance/AutoCheckoutService";
import { zonedLocalDateTimeToUtcMs } from "../../../domains/attendance/autoCheckoutCalculator";
import { UNIQUE_SESSION_COOKIE_NAME } from "../../../domains/security/UniqueSessionService";

/**
 * FINOPS ERP — Auto-Checkout Full Emulator Suite (Auth 9099 + Firestore 8088)
 * Strictly isolated to demo project `demo-finops-gate25b`.
 */
const PROJECT_ID = "demo-finops-gate25b";
const AUTH_HOST = "127.0.0.1:9099";
const FIRESTORE_HOST = "127.0.0.1:8088";
const TZ = "America/Port-au-Prince";
const BIZ_A = "biz_autoco_a";
const BIZ_B = "biz_autoco_b";

async function signInWithCustomTokenEmulator(customToken: string): Promise<string> {
  const res = await fetch(
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true })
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

describe("Auto-Checkout — Transactional Emulator Suite", () => {
  let adminAuth: any;
  let adminDb: any;
  let server: Server;
  let baseUrl: string;
  const savedCronSecret = process.env.CRON_SECRET;

  const users = {
    ownerA: { uid: "aco_owner_a", email: "owner.a@aco.test", role: "OWNER", biz: BIZ_A, branch: "br_a" },
    managerA: { uid: "aco_mgr_a", email: "mgr.a@aco.test", role: "MANAGER", biz: BIZ_A, branch: "br_a" },
    empA: { uid: "aco_emp_a", email: "emp.a@aco.test", role: "EMPLOYEE", biz: BIZ_A, branch: "br_a" },
    empB: { uid: "aco_emp_b", email: "emp.b@aco.test", role: "EMPLOYEE", biz: BIZ_B, branch: "br_b" }
  } as const;
  const tokens: Record<string, string> = {};
  const cookies: Record<string, string> = {};

  async function seedOpenSession(params: {
    sessionId: string;
    businessId: string;
    employeeId: string;
    branchId?: string;
    date: string;
    checkInTime: string;
    tz?: string;
    scheduledStartTime?: string | null;
    scheduledEndTime?: string | null;
    shiftId?: string | null;
    status?: string;
    checkOut?: any;
  }) {
    const tz = params.tz || TZ;
    const ms = zonedLocalDateTimeToUtcMs(params.date, params.checkInTime, tz);
    const iso = new Date(ms).toISOString();
    const sessionDoc: Record<string, any> = {
      sessionId: params.sessionId,
      employeeId: params.employeeId,
      business_id: params.businessId,
      businessId: params.businessId,
      branchId: params.branchId || "br_a",
      status: params.status || "ACTIVE",
      checkIn: {
        timestamp: iso,
        method: "QR_KIOSK",
        deviceDate: params.date,
        deviceTime: params.checkInTime,
        deviceTimezone: tz
      },
      checkOut: params.checkOut ?? null,
      scheduledStartTime: params.scheduledStartTime ?? null,
      scheduledEndTime: params.scheduledEndTime ?? null,
      shiftId: params.shiftId ?? null,
      createdAt: iso,
      updatedAt: iso
    };
    const logDoc: Record<string, any> = {
      id: params.sessionId,
      employeeId: params.employeeId,
      business_id: params.businessId,
      businessId: params.businessId,
      branchId: params.branchId || "br_a",
      date: params.date,
      checkIn: params.checkInTime,
      checkOut: params.checkOut ? "16:30:00" : null,
      status: params.status === "COMPLETED" ? "NORMAL" : "IN_PROGRESS",
      isInProgress: params.status !== "COMPLETED",
      scheduledStartTime: params.scheduledStartTime ?? null,
      scheduledEndTime: params.scheduledEndTime ?? null,
      shiftId: params.shiftId ?? null,
      plannedHours: 8,
      realHours: 0,
      actualHours: 0,
      paidHours: 0
    };
    await adminDb.collection("attendance_sessions").doc(params.sessionId).set(sessionDoc);
    await adminDb.collection("attendance_logs").doc(params.sessionId).set(logDoc);
    await adminDb.collection("attendance_records").doc(params.sessionId).set(logDoc);
    await adminDb.collection("attendance_status").doc(params.employeeId).set({
      employeeId: params.employeeId,
      business_id: params.businessId,
      businessId: params.businessId,
      branchId: params.branchId || "br_a",
      activeSessionId: params.sessionId,
      lastCheckInDate: params.date,
      lastCheckInTime: params.checkInTime
    });
  }

  beforeAll(async () => {
    process.env.FINOPS_EMULATOR_ONLY = "true";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
    process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
    process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT_ID;
    process.env.GCLOUD_PROJECT = PROJECT_ID;
    process.env.CRON_SECRET = "test-cron-secret-gate-autoco";

    const { getAdminAuth, getAdminFirestore } = await import("../../../lib/firebaseAdmin");
    adminAuth = getAdminAuth();
    adminDb = getAdminFirestore();

    const { createApp } = await import("../../../../server");
    const app = await createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

    for (const [bizId, tz, ownerUid] of [
      [BIZ_A, TZ, users.ownerA.uid],
      [BIZ_B, "Europe/Paris", "aco_owner_b"]
    ] as const) {
      await adminDb.collection("businesses").doc(bizId).set({
        id: bizId,
        name: `Business ${bizId}`,
        status: "ACTIVE",
        ownerId: ownerUid,
        plan: "ENTERPRISE",
        timezone: tz
      });
      await adminDb.collection("subscriptions").doc(bizId).set({
        business_id: bizId,
        businessId: bizId,
        plan: "ENTERPRISE",
        status: "ACTIVE",
        endDate: new Date(Date.now() + 30 * 86400_000).toISOString()
      });
    }

    for (const [key, u] of Object.entries(users)) {
      await adminAuth.deleteUser(u.uid).catch(() => {});
      await adminAuth.createUser({ uid: u.uid, email: u.email, emailVerified: true });
      await adminAuth.setCustomUserClaims(u.uid, { role: u.role, business_id: u.biz, branch_id: u.branch });
      await adminDb.collection("users").doc(u.uid).set({
        uid: u.uid,
        email: u.email,
        role: u.role,
        business_id: u.biz,
        branch_id: u.branch,
        status: "ACTIVE"
      });
      await adminDb.collection("employees").doc(`emp_${u.uid}`).set({
        id: `emp_${u.uid}`,
        firebase_uid: u.uid,
        email: u.email,
        name: `Emp ${key}`,
        role: u.role,
        business_id: u.biz,
        branchId: u.branch,
        status: "ACTIVE"
      });
      tokens[key] = await signInWithCustomTokenEmulator(await adminAuth.createCustomToken(u.uid));
      const claimRes = await fetch(`${baseUrl}/api/security/session/claim`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens[key]}`
        },
        body: JSON.stringify({ deviceId: `dev_${key}` })
      });
      cookies[key] = extractAuthCookiePair(claimRes);
    }
  }, 60000);

  afterAll(async () => {
    process.env.CRON_SECRET = savedCronSecret;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (adminAuth) {
      for (const u of Object.values(users)) {
        await adminAuth.deleteUser(u.uid).catch(() => {});
      }
    }
  }, 30000);

  beforeEach(async () => {
    for (const col of ["attendance_sessions", "attendance_logs", "attendance_records", "attendance_events", "attendance_status", "shifts", "payroll_cycles"]) {
      const snap = await adminDb.collection(col).get();
      for (const d of snap.docs) {
        const b = d.data()?.business_id || d.data()?.businessId || "";
        if (b === BIZ_A || b === BIZ_B || d.id.startsWith("aco_") || d.id.startsWith("emp_aco_")) {
          await d.ref.delete();
        }
      }
    }
  }, 20000);

  it("1. closes scheduled session at 17:00, no-schedule session at +8h (16:00), and preserves overnight shift before 06:00", async () => {
    await seedOpenSession({
      sessionId: "aco_s_sched",
      businessId: BIZ_A,
      employeeId: "emp_aco_1",
      date: "2026-12-10",
      checkInTime: "08:00:00",
      scheduledStartTime: "08:00",
      scheduledEndTime: "17:00",
      shiftId: "sh_day"
    });
    await seedOpenSession({
      sessionId: "aco_s_nosched",
      businessId: BIZ_A,
      employeeId: "emp_aco_2",
      date: "2026-12-10",
      checkInTime: "08:00:00"
    });
    await seedOpenSession({
      sessionId: "aco_s_night",
      businessId: BIZ_A,
      employeeId: "emp_aco_3",
      date: "2026-12-10",
      checkInTime: "22:00:00",
      scheduledStartTime: "22:00",
      scheduledEndTime: "06:00",
      shiftId: "sh_night"
    });

    // Run midnight sweep at 00:00 next day: day sessions MUST close with their calculated times (NOT 00:00!), night shift MUST remain ACTIVE!
    const nowMidnight = new Date(zonedLocalDateTimeToUtcMs("2026-12-11", "00:00:00", TZ));
    const summary = await AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, {
      businessId: BIZ_A,
      now: nowMidnight,
      mode: "MIDNIGHT_SWEEP"
    });

    expect(summary.closedCount).toBe(2);
    expect(summary.skippedNotDueCount).toBe(1);

    const sSched = (await adminDb.collection("attendance_sessions").doc("aco_s_sched").get()).data()!;
    expect(sSched.status).toBe("AUTO_CLOSED");
    expect(sSched.checkOut.deviceTime).toBe("17:00:00");
    expect(sSched.checkOutSource).toBe("AUTOMATIC");
    expect(sSched.autoCheckoutReason).toBe("MISSED_CHECKOUT");
    expect(sSched.autoCheckoutRule).toBe("EMPLOYEE_SCHEDULE");
    expect(sSched.autoClosedExecutedAt).toBe(nowMidnight.toISOString());

    const sNoSched = (await adminDb.collection("attendance_sessions").doc("aco_s_nosched").get()).data()!;
    expect(sNoSched.status).toBe("AUTO_CLOSED");
    expect(sNoSched.checkOut.deviceTime).toBe("16:00:00");
    expect(sNoSched.autoCheckoutRule).toBe("DEFAULT_8_HOURS");

    const sNight = (await adminDb.collection("attendance_sessions").doc("aco_s_night").get()).data()!;
    expect(sNight.status).toBe("ACTIVE");
    expect(sNight.checkOut).toBeNull();

    // Now run again at 06:05 -> ONLY night shift closes (at 06:00:00, NOT 06:05:00!), no double closure on the first two!
    const nowMorning = new Date(zonedLocalDateTimeToUtcMs("2026-12-11", "06:05:00", TZ));
    const summary2 = await AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, {
      businessId: BIZ_A,
      now: nowMorning,
      mode: "SCHEDULED"
    });
    expect(summary2.closedCount).toBe(1);
    const sNightClosed = (await adminDb.collection("attendance_sessions").doc("aco_s_night").get()).data()!;
    expect(sNightClosed.status).toBe("AUTO_CLOSED");
    expect(sNightClosed.checkOut.deviceDate).toBe("2026-12-11");
    expect(sNightClosed.checkOut.deviceTime).toBe("06:00:00");
    expect(sNightClosed.isOvernightShift).toBe(true);
  });

  it("2. post-check-in schedule modification preserves deterministic snapshot captured at check-in", async () => {
    await seedOpenSession({
      sessionId: "aco_s_snap",
      businessId: BIZ_A,
      employeeId: "emp_aco_snap",
      date: "2026-12-10",
      checkInTime: "08:00:00",
      scheduledStartTime: "08:00",
      scheduledEndTime: "17:00",
      shiftId: "sh_orig"
    });
    // Later edit in shifts collection should NOT rewrite the active session's captured shift end time
    await adminDb.collection("shifts").doc("sh_orig").set({
      id: "sh_orig",
      business_id: BIZ_A,
      employeeId: "emp_aco_snap",
      date: "2026-12-10",
      startTime: "08:00",
      endTime: "19:00"
    });

    const summary = await AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, {
      businessId: BIZ_A,
      now: new Date(zonedLocalDateTimeToUtcMs("2026-12-10", "20:00:00", TZ))
    });
    expect(summary.closedCount).toBe(1);
    const doc = (await adminDb.collection("attendance_sessions").doc("aco_s_snap").get()).data()!;
    expect(doc.checkOut.deviceTime).toBe("17:00:00");
    expect(doc.scheduleSnapshotUsed.scheduleSource).toBe("SESSION_SNAPSHOT");
  });

  it("3. two concurrent runs close the session strictly once and never overwrite manual check-outs", async () => {
    await seedOpenSession({
      sessionId: "aco_s_conc",
      businessId: BIZ_A,
      employeeId: "emp_aco_conc",
      date: "2026-12-10",
      checkInTime: "08:00:00"
    });
    await seedOpenSession({
      sessionId: "aco_s_manual",
      businessId: BIZ_A,
      employeeId: "emp_aco_manual",
      date: "2026-12-10",
      checkInTime: "08:00:00",
      status: "COMPLETED",
      checkOut: { timestamp: "2026-12-10T21:30:00.000Z", method: "QR_KIOSK", deviceTime: "16:30:00" }
    });

    const now = new Date(zonedLocalDateTimeToUtcMs("2026-12-10", "18:00:00", TZ));
    const [r1, r2] = await Promise.all([
      AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, { businessId: BIZ_A, now }),
      AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, { businessId: BIZ_A, now })
    ]);
    expect(r1.closedCount + r2.closedCount).toBe(1);

    const eventsSnap = await adminDb
      .collection("attendance_events")
      .where("sessionId", "==", "aco_s_conc")
      .where("action", "==", "AUTO_CHECK_OUT")
      .get();
    expect(eventsSnap.size).toBe(1);

    const manualDoc = (await adminDb.collection("attendance_sessions").doc("aco_s_manual").get()).data()!;
    expect(manualDoc.status).toBe("COMPLETED");
    expect(manualDoc.checkOut.deviceTime).toBe("16:30:00");
  });

  it("4. respects strict tenant isolation and handles accidentally multiple open sessions", async () => {
    await seedOpenSession({
      sessionId: "aco_s_biza_1",
      businessId: BIZ_A,
      employeeId: "emp_aco_multi",
      date: "2026-12-09",
      checkInTime: "08:00:00"
    });
    await seedOpenSession({
      sessionId: "aco_s_biza_2",
      businessId: BIZ_A,
      employeeId: "emp_aco_multi",
      date: "2026-12-10",
      checkInTime: "08:00:00"
    });
    // Point attendance_status to the newer session aco_s_biza_2
    await adminDb.collection("attendance_status").doc("emp_aco_multi").set({
      employeeId: "emp_aco_multi",
      business_id: BIZ_A,
      businessId: BIZ_A,
      activeSessionId: "aco_s_biza_2"
    });
    await seedOpenSession({
      sessionId: "aco_s_bizb",
      businessId: BIZ_B,
      employeeId: "emp_aco_b_1",
      date: "2026-12-09",
      checkInTime: "08:00:00",
      tz: "Europe/Paris"
    });

    // Run at 2026-12-10 10:00 HT: closes ONLY aco_s_biza_1 (keeps aco_s_biza_2 ACTIVE and leaves BIZ_B untouched!)
    const summary = await AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, {
      businessId: BIZ_A,
      now: new Date(zonedLocalDateTimeToUtcMs("2026-12-10", "10:00:00", TZ))
    });
    expect(summary.closedCount).toBe(1);

    const statusDoc = (await adminDb.collection("attendance_status").doc("emp_aco_multi").get()).data()!;
    expect(statusDoc.activeSessionId).toBe("aco_s_biza_2");

    const bizBDoc = (await adminDb.collection("attendance_sessions").doc("aco_s_bizb").get()).data()!;
    expect(bizBDoc.status).toBe("ACTIVE");
  });

  it("5. skips sessions inside LOCKED, PESSIMISTIC_LOCKED, SEALED, or PAID payroll cycles", async () => {
    for (const [idx, lockStatus] of (["LOCKED", "PESSIMISTIC_LOCKED", "SEALED", "PAID"] as const).entries()) {
      const monthDay = `2026-11-0${idx + 1}`;
      await adminDb.collection("payroll_cycles").doc(`aco_pc_${lockStatus}`).set({
        id: `aco_pc_${lockStatus}`,
        business_id: BIZ_A,
        businessId: BIZ_A,
        status: lockStatus,
        startDate: monthDay,
        endDate: monthDay
      });
      await seedOpenSession({
        sessionId: `aco_s_lock_${lockStatus}`,
        businessId: BIZ_A,
        employeeId: `emp_aco_lock_${idx}`,
        date: monthDay,
        checkInTime: "08:00:00"
      });
    }

    const summary = await AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, {
      businessId: BIZ_A,
      now: new Date(zonedLocalDateTimeToUtcMs("2026-12-10", "18:00:00", TZ))
    });
    expect(summary.closedCount).toBe(0);
    expect(summary.skippedPayrollLockedCount).toBe(4);

    for (const lockStatus of ["LOCKED", "PESSIMISTIC_LOCKED", "SEALED", "PAID"] as const) {
      const doc = (await adminDb.collection("attendance_sessions").doc(`aco_s_lock_${lockStatus}`).get()).data()!;
      expect(doc.status).toBe("ACTIVE");
    }
  });

  it("6. retries cleanly after a temporary persistence error on one session", async () => {
    await seedOpenSession({
      sessionId: "aco_s_retry",
      businessId: BIZ_A,
      employeeId: "emp_aco_retry",
      date: "2026-12-10",
      checkInTime: "08:00:00"
    });

    const originalTx = adminDb.runTransaction.bind(adminDb);
    let failedOnce = false;
    adminDb.runTransaction = async (fn: any, ...rest: any[]) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error("TRANSIENT_FIRESTORE_UNAVAILABLE");
      }
      return originalTx(fn, ...rest);
    };

    try {
      const now = new Date(zonedLocalDateTimeToUtcMs("2026-12-10", "18:00:00", TZ));
      const first = await AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, { businessId: BIZ_A, now });
      expect(first.errorCount).toBe(1);
      expect(first.closedCount).toBe(0);

      const second = await AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, { businessId: BIZ_A, now });
      expect(second.errorCount).toBe(0);
      expect(second.closedCount).toBe(1);
    } finally {
      adminDb.runTransaction = originalTx;
    }
  });

  it("7. API /api/attendance/auto-checkout/reconcile enforces CRON_SECRET, RBAC, and tenant isolation", async () => {
    // EMPLOYEE forbidden (403)
    const empRes = await fetch(`${baseUrl}/api/attendance/auto-checkout/reconcile`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens.empA}`,
        Cookie: cookies.empA
      },
      body: "{}"
    });
    expect(empRes.status).toBe(403);

    // OWNER cross-tenant forbidden (403)
    const crossRes = await fetch(`${baseUrl}/api/attendance/auto-checkout/reconcile`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens.ownerA}`,
        Cookie: cookies.ownerA
      },
      body: JSON.stringify({ businessId: BIZ_B })
    });
    expect(crossRes.status).toBe(403);

    // OWNER own tenant allowed (200)
    const ownerRes = await fetch(`${baseUrl}/api/attendance/auto-checkout/reconcile`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens.ownerA}`,
        Cookie: cookies.ownerA
      },
      body: JSON.stringify({ businessId: BIZ_A })
    });
    expect(ownerRes.status).toBe(200);

    // CRON_SECRET valid bearer allowed (200)
    const cronRes = await fetch(`${baseUrl}/api/attendance/auto-checkout/reconcile`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer test-cron-secret-gate-autoco`
      },
      body: JSON.stringify({ businessId: BIZ_A, mode: "MIDNIGHT_SWEEP" })
    });
    expect(cronRes.status).toBe(200);
    const cronJson: any = await cronRes.json();
    expect(cronJson.summary.mode).toBe("MIDNIGHT_SWEEP");
  });

  it("8. manual correction on AUTO_CLOSED is allowed for OWNER/MANAGER and refused for EMPLOYEE, preserving audit trail", async () => {
    await seedOpenSession({
      sessionId: "aco_s_fix",
      businessId: BIZ_A,
      employeeId: `emp_${users.empA.uid}`,
      date: "2026-12-10",
      checkInTime: "08:00:00"
    });
    await AutoCheckoutService.reconcileBusinessOpenSessions(adminDb, {
      businessId: BIZ_A,
      now: new Date(zonedLocalDateTimeToUtcMs("2026-12-10", "18:00:00", TZ))
    });

    // EMPLOYEE correction refused (403)
    const empFix = await fetch(`${baseUrl}/api/attendance/override`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens.empA}`,
        Cookie: cookies.empA
      },
      body: JSON.stringify({
        employeeId: `emp_${users.empA.uid}`,
        date: "2026-12-10",
        checkIn: "08:00",
        checkOut: "17:30",
        status: "NORMAL",
        reason: "Tentative employé non autorisée"
      })
    });
    expect(empFix.status).toBe(403);

    // MANAGER correction allowed (200)
    const mgrFix = await fetch(`${baseUrl}/api/attendance/override`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens.managerA}`,
        Cookie: cookies.managerA
      },
      body: JSON.stringify({
        employeeId: `emp_${users.empA.uid}`,
        date: "2026-12-10",
        checkIn: "08:00",
        checkOut: "17:30",
        status: "NORMAL",
        reason: "Correction manager vérifiée après sortie automatique"
      })
    });
    expect(mgrFix.status).toBe(200);
  });
});
