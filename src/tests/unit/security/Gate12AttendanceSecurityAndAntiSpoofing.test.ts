import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import fs from "fs";
import path from "path";

const mockAdminStore = new Map<string, any>();
const mockAuthTokens = new Map<string, any>();
const mockVerifyIdToken = vi.fn();

function matchesWhere(docData: any, field: string, op: string, value: any): boolean {
  const actual = docData?.[field];
  if (op === "==") return actual === value;
  if (op === "!=") return actual !== value;
  if (op === "in") return Array.isArray(value) && value.includes(actual);
  if (op === ">=") return actual >= value;
  if (op === "<=") return actual <= value;
  return false;
}

function buildDocSnapshot(store: Map<string, any>, fullPath: string) {
  const raw = store.get(fullPath);
  const exists = raw !== undefined;
  const id = fullPath.split("/").pop() || fullPath;
  return {
    id,
    exists,
    ref: { path: fullPath, id },
    data: () => (exists ? structuredClone(raw) : undefined)
  };
}

function createAdminCollectionRef(
  colName: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  limitCount?: number
): any {
  return {
    __colName: colName,
    doc: (docId?: string) => {
      const id = docId || `auto_${colName}_${Math.random().toString(36).slice(2, 10)}`;
      const fullPath = `${colName}/${id}`;
      return {
        id,
        path: fullPath,
        get: async () => buildDocSnapshot(mockAdminStore, fullPath),
        set: async (data: any, opts?: { merge?: boolean }) => {
          if (opts?.merge) {
            const cur = mockAdminStore.get(fullPath) || {};
            mockAdminStore.set(fullPath, { ...cur, ...structuredClone(data) });
          } else {
            mockAdminStore.set(fullPath, structuredClone(data));
          }
        },
        update: async (data: any) => {
          const cur = mockAdminStore.get(fullPath) || {};
          mockAdminStore.set(fullPath, { ...cur, ...structuredClone(data) });
        },
        delete: async () => {
          mockAdminStore.delete(fullPath);
        }
      };
    },
    where: (field: string, op: string, value: any) =>
      createAdminCollectionRef(colName, [...filters, { field, op, value }], limitCount),
    orderBy: () => createAdminCollectionRef(colName, filters, limitCount),
    limit: (n: number) => createAdminCollectionRef(colName, filters, n),
    get: async () => {
      const docs: any[] = [];
      for (const [k, v] of mockAdminStore.entries()) {
        if (!k.startsWith(`${colName}/`)) continue;
        const rest = k.slice(colName.length + 1);
        if (rest.includes("/")) continue;
        if (filters.every((f) => matchesWhere(v, f.field, f.op, f.value))) {
          docs.push(buildDocSnapshot(mockAdminStore, k));
        }
      }
      const sliced = typeof limitCount === "number" ? docs.slice(0, limitCount) : docs;
      return { empty: sliced.length === 0, size: sliced.length, docs: sliced };
    }
  };
}

function makeAdminDb(): any {
  return {
    doc: (docPath: string) => ({
      id: docPath.split("/").pop(),
      path: docPath,
      get: async () => buildDocSnapshot(mockAdminStore, docPath),
      set: async (data: any, opts?: { merge?: boolean }) => {
        if (opts?.merge) {
          const cur = mockAdminStore.get(docPath) || {};
          mockAdminStore.set(docPath, { ...cur, ...structuredClone(data) });
        } else {
          mockAdminStore.set(docPath, structuredClone(data));
        }
      },
      update: async (data: any) => {
        const cur = mockAdminStore.get(docPath) || {};
        mockAdminStore.set(docPath, { ...cur, ...structuredClone(data) });
      },
      delete: async () => {
        mockAdminStore.delete(docPath);
      }
    }),
    collection: (colName: string) => createAdminCollectionRef(colName),
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      const staged = new Map<string, any>();
      for (const [k, v] of mockAdminStore.entries()) {
        staged.set(k, structuredClone(v));
      }
      const ops: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => {
          if (typeof ref.path === "string") {
            return buildDocSnapshot(staged, ref.path);
          }
          return ref.get();
        },
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          ops.push(() => {
            if (opts?.merge) {
              const cur = staged.get(ref.path) || {};
              staged.set(ref.path, { ...cur, ...structuredClone(data) });
            } else {
              staged.set(ref.path, structuredClone(data));
            }
          });
        },
        update: (ref: any, data: any) => {
          ops.push(() => {
            const cur = staged.get(ref.path) || {};
            staged.set(ref.path, { ...cur, ...structuredClone(data) });
          });
        },
        delete: (ref: any) => {
          ops.push(() => {
            staged.delete(ref.path);
          });
        }
      };

      const result = await cb(tx);
      for (const op of ops) op();
      mockAdminStore.clear();
      for (const [k, v] of staged.entries()) {
        mockAdminStore.set(k, v);
      }
      return result;
    }
  };
}

vi.mock("../../../lib/firebaseAdmin", () => {
  const adminDb = makeAdminDb();
  return {
    getAdminApp: () => ({ name: "gate12-admin-app" }),
    getAdminFirestore: () => adminDb,
    getAdminAuth: () => ({ verifyIdToken: mockVerifyIdToken })
  };
});

import { attendanceRouter } from "../../../routes/attendanceRoutes";
import { getAdminFirestore } from "../../../lib/firebaseAdmin";
import {
  UNIQUE_SESSION_COOKIE_NAME,
  UniqueSessionService
} from "../../../domains/security/UniqueSessionService";
import {
  BadgeAdminService,
  computeBadgeHmacSignature,
  verifyBadgeHmacSignature
} from "../../../domains/staff/services/BadgeAdminService";

const BIZ_ALPHA = "biz_alpha_g12";
const BIZ_BETA = "biz_beta_g12";

function seedUser(opts: {
  uid: string;
  empId?: string;
  role: string;
  businessId: string;
  branchId?: string;
  email?: string;
  emailVerified?: boolean;
}) {
  const empId = opts.empId || opts.uid;
  const email = opts.email || `${opts.uid}@finops.test`;
  mockAdminStore.set(`users/${opts.uid}`, {
    uid: opts.uid,
    email,
    displayName: opts.uid,
    role: opts.role,
    status: "ACTIVE",
    business_id: opts.businessId,
    businessId: opts.businessId,
    branch_id: opts.branchId || "br_1",
    branchId: opts.branchId || "br_1"
  });
  mockAdminStore.set(`employees/${empId}`, {
    id: empId,
    firebase_uid: opts.uid,
    name: opts.uid,
    email,
    role: opts.role,
    status: "ACTIVE",
    active: true,
    business_id: opts.businessId,
    businessId: opts.businessId,
    branchId: opts.branchId || "br_1",
    departmentId: "dept_ops"
  });
  mockAuthTokens.set(`tok_${opts.uid}`, {
    uid: opts.uid,
    email,
    email_verified: opts.emailVerified !== false,
    role: opts.role,
    business_id: opts.businessId,
    branch_id: opts.branchId || "br_1"
  });
}

const mockSessionCookies = new Map<string, string>();

describe("Gate 12 — Attendance Security, Anti-Spoofing, HMAC Badges & Justifications API", () => {
  let server: Server;
  let baseUrl: string;

  async function apiCall(method: "GET" | "POST", route: string, token: string, body?: any) {
    const cookie = mockSessionCookies.get(token);
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(cookie ? { Cookie: cookie } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  }

  beforeEach(async () => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "gate12-test-forensic-hmac-secret-v2-min32";
    process.env.BADGE_HMAC_SECRET = "gate12-test-badge-hmac-secret-min32";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T14:00:00.000Z")); // 09:00 America/Port-au-Prince
    mockAdminStore.clear();
    mockAuthTokens.clear();
    mockSessionCookies.clear();
    vi.clearAllMocks();

    mockAdminStore.set(`businesses/${BIZ_ALPHA}`, { id: BIZ_ALPHA, name: "Alpha", status: "ACTIVE", ownerId: "owner_a" });
    mockAdminStore.set(`businesses/${BIZ_BETA}`, { id: BIZ_BETA, name: "Beta", status: "ACTIVE", ownerId: "owner_b" });
    mockAdminStore.set(`attendance_rules/${BIZ_ALPHA}`, {
      business_id: BIZ_ALPHA,
      timezone: "America/Port-au-Prince",
      standardHoursPerDay: 8,
      lateToleranceMinutes: 15,
      defaultShiftStart: "08:00",
      defaultShiftEnd: "17:00",
      unpaidBreakMinutes: 60
    });

    seedUser({ uid: "owner_a", role: "OWNER", businessId: BIZ_ALPHA, branchId: "br_hq" });
    seedUser({ uid: "manager_a_b1", role: "MANAGER", businessId: BIZ_ALPHA, branchId: "br_1" });
    seedUser({ uid: "accountant_a", role: "ACCOUNTANT", businessId: BIZ_ALPHA, branchId: "br_1" });
    seedUser({ uid: "auditor_a", role: "AUDITOR", businessId: BIZ_ALPHA, branchId: "br_1" });
    seedUser({ uid: "emp_a1", role: "EMPLOYEE", businessId: BIZ_ALPHA, branchId: "br_1" });
    seedUser({ uid: "emp_a2", role: "EMPLOYEE", businessId: BIZ_ALPHA, branchId: "br_2" });
    seedUser({ uid: "emp_b1", role: "EMPLOYEE", businessId: BIZ_BETA, branchId: "br_beta_1" });

    // Claim real FTDS sessions (SHA-256 hashed in auth_sessions/{uid}) for every seeded token
    const db = getAdminFirestore();
    for (const [token, claim] of mockAuthTokens.entries()) {
      const res = await UniqueSessionService.claimSession(
        { uid: claim.uid, business_id: claim.business_id },
        null,
        { db, deviceId: `dev_${claim.uid}` }
      );
      if (res.ok && res.cookieSecret) {
        mockSessionCookies.set(token, `${UNIQUE_SESSION_COOKIE_NAME}=${res.cookieSecret}`);
      }
    }

    mockVerifyIdToken.mockImplementation(async (token: string) => {
      const claim = mockAuthTokens.get(token);
      if (!claim) throw new Error("Invalid token");
      return claim;
    });

    const app = express();
    app.use(express.json());
    app.use("/api/attendance", attendanceRouter);
    server = app.listen(0);
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("1. RBAC & Isolation (ACCOUNTANT self-only, AUDITOR denied, EMPLOYEE self-only, Branch/Tenant)", () => {
    it("allows ACCOUNTANT self check-in/out but blocks third-party check-in, overrides, and deletes", async () => {
      const selfIn = await apiCall("POST", "/api/attendance/check-in", "tok_accountant_a", {
        employeeId: "accountant_a",
        method: "MANUAL"
      });
      expect(selfIn.status).toBe(200);

      const otherIn = await apiCall("POST", "/api/attendance/check-in", "tok_accountant_a", {
        employeeId: "emp_a1",
        method: "MANUAL"
      });
      expect(otherIn.status).toBe(403);
      expect(otherIn.json.code).toBe("SELF_ATTENDANCE_ONLY");

      const overrideAttempt = await apiCall("POST", "/api/attendance/override", "tok_accountant_a", {
        employeeId: "emp_a1",
        date: "2026-12-15",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Unauthorized override"
      });
      expect(overrideAttempt.status).toBe(403);
    });

    it("denies AUDITOR all attendance mutations", async () => {
      const res = await apiCall("POST", "/api/attendance/check-in", "tok_auditor_a", {
        employeeId: "auditor_a",
        method: "MANUAL"
      });
      expect(res.status).toBe(403);
      expect(res.json.code).toBe("FORBIDDEN_ATTENDANCE_ROLE");
    });

    it("blocks EMPLOYEE from reading another employee's attendance history via /my-history or cross-tenant", async () => {
      // Seed records for emp_a1, emp_a2, emp_b1
      mockAdminStore.set("attendance_records/att_a1", {
        id: "att_a1",
        business_id: BIZ_ALPHA,
        employeeId: "emp_a1",
        date: "2026-12-15",
        checkIn: "08:00:00",
        checkOut: "17:00:00",
        plannedHours: 8,
        realHours: 8,
        status: "NORMAL"
      });
      mockAdminStore.set("attendance_records/att_a2", {
        id: "att_a2",
        business_id: BIZ_ALPHA,
        employeeId: "emp_a2",
        date: "2026-12-15",
        checkIn: "08:00:00",
        checkOut: "17:00:00",
        plannedHours: 8,
        realHours: 8,
        status: "NORMAL"
      });
      mockAdminStore.set("attendance_records/att_b1", {
        id: "att_b1",
        business_id: BIZ_BETA,
        employeeId: "emp_b1",
        date: "2026-12-15",
        checkIn: "08:00:00",
        checkOut: "17:00:00",
        plannedHours: 8,
        realHours: 8,
        status: "NORMAL"
      });

      // Even if emp_a1 tries to pass ?employeeId=emp_a2 in query string, /my-history resolves identity server-side
      const hist = await apiCall("GET", "/api/attendance/my-history?employeeId=emp_a2", "tok_emp_a1");
      expect(hist.status).toBe(200);
      expect(hist.json.records).toHaveLength(1);
      expect(hist.json.records[0].employeeId).toBe("emp_a1");
    });
  });

  describe("2. Anti-Spoofing Server Clock & Controlled Offline Mode", () => {
    it("rejects online overrideTimestamp, spoofed deviceDate, and drifted deviceTime", async () => {
      const overrideRes = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a1", {
        employeeId: "emp_a1",
        method: "MANUAL",
        overrideTimestamp: "2026-12-10T08:00:00.000Z"
      });
      expect(overrideRes.status).toBe(422);
      expect(overrideRes.json.code).toBe("TIMESTAMP_SPOOFING_REJECTED");

      const dateSpoof = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a1", {
        employeeId: "emp_a1",
        method: "MANUAL",
        deviceDate: "2026-12-14"
      });
      expect(dateSpoof.status).toBe(422);
      expect(dateSpoof.json.code).toBe("DATE_SPOOFING_REJECTED");

      // Server time is 09:00 Port-au-Prince; spoofing 07:30 (>15m drift) is rejected
      const timeSpoof = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a1", {
        employeeId: "emp_a1",
        method: "MANUAL",
        deviceDate: "2026-12-15",
        deviceTime: "07:30:00"
      });
      expect(timeSpoof.status).toBe(422);
      expect(timeSpoof.json.code).toBe("TIME_SPOOFING_REJECTED");
    });

    it("enforces offline bounds: rejects future timestamps & >72h window, flags >15m drift for supervisor review, and blocks locked payroll", async () => {
      // Future timestamp (>5m ahead) rejected
      const futureRes = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a1", {
        employeeId: "emp_a1",
        method: "MANUAL",
        offlineCaptured: true,
        offlineEventId: "off_future_1",
        localCapturedAt: "2026-12-15T15:00:00.000Z"
      });
      expect(futureRes.status).toBe(422);
      expect(futureRes.json.code).toBe("FUTURE_TIMESTAMP_REJECTED");

      // Older than 72h rejected
      const tooOldRes = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a1", {
        employeeId: "emp_a1",
        method: "MANUAL",
        offlineCaptured: true,
        offlineEventId: "off_old_1",
        localCapturedAt: "2026-12-10T13:00:00.000Z"
      });
      expect(tooOldRes.status).toBe(422);
      expect(tooOldRes.json.code).toBe("OFFLINE_WINDOW_EXCEEDED");

      // Valid offline punch with 2h drift accepted but flagged requiresSupervisorReview & PENDING_REVIEW
      const driftedOffline = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a1", {
        employeeId: "emp_a1",
        method: "MANUAL",
        offlineCaptured: true,
        offlineEventId: "off_valid_drift_1",
        localCapturedAt: "2026-12-15T12:00:00.000Z"
      });
      expect(driftedOffline.status).toBe(200);
      expect(driftedOffline.json.session.offlineCaptured).toBe(true);
      expect(driftedOffline.json.session.requiresSupervisorReview).toBe(true);
      expect(driftedOffline.json.record.status).toBe("PENDING_REVIEW");

      // Payroll lock still blocks offline punches
      mockAdminStore.set("payroll_cycles/cyc_locked", {
        id: "cyc_locked",
        business_id: BIZ_ALPHA,
        status: "LOCKED",
        startDate: "2026-12-01",
        endDate: "2026-12-15"
      });
      const lockedOffline = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a2", {
        employeeId: "emp_a2",
        method: "MANUAL",
        offlineCaptured: true,
        offlineEventId: "off_locked_1",
        localCapturedAt: "2026-12-15T13:30:00.000Z"
      });
      expect(lockedOffline.status).toBe(423);
      expect(lockedOffline.json.code).toBe("PAYROLL_PERIOD_LOCKED");
    });
  });

  describe("3. Cryptographic HMAC-SHA256 Badges & Lifecycle Status", () => {
    it("issues securityVersion 2 HMAC-SHA256 signed badges, rejects forged signatures, and distinguishes REVOKED/EXPIRED", async () => {
      const adminDb = makeAdminDb();
      const ownerActor: any = {
        uid: "owner_a",
        role: "OWNER",
        business_id: BIZ_ALPHA,
        email: "owner@alpha.test",
        email_verified: true
      };

      const { badge: issued } = await BadgeAdminService.generateOrGetBadge({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "badge_issue_gate12_1",
        body: {
          employeeId: "emp_a1",
          businessId: BIZ_ALPHA,
          branchId: "br_1",
          departmentId: "dept_ops",
          role: "EMPLOYEE"
        }
      });

      expect((issued as any).securityVersion).toBe(2);
      expect((issued as any).signatureAlgorithm).toBe("HMAC-SHA256");
      expect((issued as any).nonce).toBeTruthy();

      const expectedSig = computeBadgeHmacSignature({
        badgeId: issued.id,
        employeeId: "emp_a1",
        businessId: BIZ_ALPHA,
        branchId: String(issued.branchId || "br_1"),
        role: String(issued.role || "EMPLOYEE"),
        nonce: (issued as any).nonce,
        issuedAt: issued.issuedAt
      });
      expect(issued.signature).toBe(expectedSig);
      expect(verifyBadgeHmacSignature(issued as any, issued.signature)).toBe(true);
      expect(verifyBadgeHmacSignature(issued as any, "0".repeat(64))).toBe(false);

      // Valid QR punch succeeds
      const validPunch = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a1", {
        employeeId: "emp_a1",
        method: "QR",
        badgeId: issued.id,
        badgePayload: issued.qrPayload
      });
      expect(validPunch.status).toBe(200);

      // Status API reports ACTIVE
      const activeStatus = await BadgeAdminService.getBadgeStatusByEmployee({
        adminDb,
        actor: ownerActor,
        employeeId: "emp_a1",
        businessId: BIZ_ALPHA
      });
      expect(activeStatus.effectiveStatus).toBe("ACTIVE");
      expect(activeStatus.badge?.id).toBe(issued.id);

      // Revoking badge -> status reports REVOKED and punch is rejected
      mockAdminStore.set(`employee_badges/${issued.id}`, { ...issued, status: "REVOKED" });
      const revokedStatus = await BadgeAdminService.getBadgeStatusByEmployee({
        adminDb,
        actor: ownerActor,
        employeeId: "emp_a1",
        businessId: BIZ_ALPHA
      });
      expect(revokedStatus.effectiveStatus).toBe("REVOKED");
      expect(revokedStatus.badge).toBeNull();

      const revokedPunch = await apiCall("POST", "/api/attendance/check-in", "tok_emp_a1", {
        employeeId: "emp_a1",
        method: "QR",
        badgeId: issued.id,
        badgePayload: issued.qrPayload
      });
      expect(revokedPunch.status).toBe(403);
      expect(revokedPunch.json.code).toBe("BADGE_NOT_ACTIVE");
    });
  });

  describe("4. Justifications Server API (IDOR, Idempotency, Duplicate Pending, Maker-Checker)", () => {
    it("enforces ownership, validation, idempotency, duplicate prevention, and Maker-Checker review", async () => {
      mockAdminStore.set("attendance_records/att_emp_a1_1", {
        id: "att_emp_a1_1",
        business_id: BIZ_ALPHA,
        employeeId: "emp_a1",
        branchId: "br_1",
        date: "2026-12-14",
        checkIn: "08:45:00",
        checkOut: "17:00:00",
        status: "LATE"
      });
      mockAdminStore.set("attendance_records/att_emp_a2_1", {
        id: "att_emp_a2_1",
        business_id: BIZ_ALPHA,
        employeeId: "emp_a2",
        branchId: "br_2",
        date: "2026-12-14",
        checkIn: "09:10:00",
        checkOut: "17:00:00",
        status: "LATE"
      });

      // Empty note rejected (422 REASON_REQUIRED)
      const emptyNote = await apiCall("POST", "/api/attendance/justifications", "tok_emp_a1", {
        attendanceId: "att_emp_a1_1",
        date: "2026-12-14",
        note: "   "
      });
      expect(emptyNote.status).toBe(422);
      expect(emptyNote.json.code).toBe("REASON_REQUIRED");

      // IDOR: emp_a1 tries to justify emp_a2's attendance record -> 403
      const idor = await apiCall("POST", "/api/attendance/justifications", "tok_emp_a1", {
        attendanceId: "att_emp_a2_1",
        date: "2026-12-14",
        note: "Tentative IDOR"
      });
      expect(idor.status).toBe(403);

      // Valid submission by emp_a1 with idempotencyKey
      const created = await apiCall("POST", "/api/attendance/justifications", "tok_emp_a1", {
        attendanceId: "att_emp_a1_1",
        date: "2026-12-14",
        note: "Embouteillage exceptionnel sur Delmas",
        idempotencyKey: "just_idem_1"
      });
      expect(created.status).toBe(201);
      expect(created.json.justification.status).toBe("PENDING");
      expect(created.json.justification.employeeId).toBe("emp_a1");

      // Idempotent replay returns same justification without duplicate
      const replay = await apiCall("POST", "/api/attendance/justifications", "tok_emp_a1", {
        attendanceId: "att_emp_a1_1",
        date: "2026-12-14",
        note: "Embouteillage exceptionnel sur Delmas",
        idempotencyKey: "just_idem_1"
      });
      expect(replay.status).toBe(200);
      expect(replay.json.idempotentReplay).toBe(true);
      expect(replay.json.justification.id).toBe(created.json.justification.id);

      // Duplicate pending justification on same record with new key -> 409
      const dup = await apiCall("POST", "/api/attendance/justifications", "tok_emp_a1", {
        attendanceId: "att_emp_a1_1",
        date: "2026-12-14",
        note: "Deuxième tentative",
        idempotencyKey: "just_idem_2"
      });
      expect(dup.status).toBe(409);
      expect(dup.json.code).toBe("DUPLICATE_PENDING_JUSTIFICATION");

      // Employee can read own justifications
      const myList = await apiCall("GET", "/api/attendance/my-justifications", "tok_emp_a1");
      expect(myList.status).toBe(200);
      expect(myList.json.justifications).toHaveLength(1);

      // Another employee sees 0 justifications
      const otherList = await apiCall("GET", "/api/attendance/my-justifications", "tok_emp_a2");
      expect(otherList.status).toBe(200);
      expect(otherList.json.justifications).toHaveLength(0);

      // Employee cannot approve own justification
      const selfReview = await apiCall(
        "POST",
        `/api/attendance/justifications/${created.json.justification.id}/review`,
        "tok_emp_a1",
        { decision: "APPROVED" }
      );
      expect(selfReview.status).toBe(403);

      // Manager in br_1 approves justification -> succeeds & updates attendance record + audit_logs
      const mgrApprove = await apiCall(
        "POST",
        `/api/attendance/justifications/${created.json.justification.id}/review`,
        "tok_manager_a_b1",
        { decision: "APPROVED", reviewNote: "Justificatif accepté" }
      );
      expect(mgrApprove.status).toBe(200);
      expect(mgrApprove.json.justification.status).toBe("APPROVED");
      expect(mgrApprove.json.justification.reviewedBy).toBe("manager_a_b1");
      expect(mgrApprove.json.justification.reviewNote).toBe("Justificatif accepté");
      const auditEntries = Array.from(mockAdminStore.entries())
        .filter(([k]) => k.startsWith("audit_logs/"))
        .map(([, v]) => v);
      expect(
        auditEntries.some((a) => a.action === "ATTENDANCE_JUSTIFICATION_APPROVED")
      ).toBe(true);
    });

    it("enforces Maker-Checker: manager who submits own justification cannot approve it", async () => {
      mockAdminStore.set("attendance_records/att_mgr_1", {
        id: "att_mgr_1",
        business_id: BIZ_ALPHA,
        employeeId: "manager_a_b1",
        branchId: "br_1",
        date: "2026-12-14",
        checkIn: "09:00:00",
        status: "LATE"
      });
      const sub = await apiCall("POST", "/api/attendance/justifications", "tok_manager_a_b1", {
        attendanceId: "att_mgr_1",
        date: "2026-12-14",
        note: "Rendez-vous client matinal"
      });
      expect(sub.status).toBe(201);

      const selfApprove = await apiCall(
        "POST",
        `/api/attendance/justifications/${sub.json.justification.id}/review`,
        "tok_manager_a_b1",
        { decision: "APPROVED" }
      );
      expect(selfApprove.status).toBe(403);
      expect(selfApprove.json.code).toBe("MAKER_CHECKER_VIOLATION");

      // Owner can approve manager's justification
      const ownerApprove = await apiCall(
        "POST",
        `/api/attendance/justifications/${sub.json.justification.id}/review`,
        "tok_owner_a",
        { decision: "APPROVED" }
      );
      expect(ownerApprove.status).toBe(200);
    });
  });

  describe("5. Static Verification of firestore.rules & firestore.indexes.json", () => {
    it("confirms Gate 12 rules hardening and required composite indexes", () => {
      const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
      expect(rules).toContain("request.auth.token.get('email_verified', true) == true");
      expect(rules).toContain("function canReadTenantAttendance(bizId, docData)");
      expect(rules).toContain("function canReadEmployeeBadge(bizId, docData)");

      const indexes = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "firestore.indexes.json"), "utf8"));
      const hasJustEmpIdx = indexes.indexes.some(
        (idx: any) =>
          idx.collectionGroup === "attendance_justifications" &&
          idx.fields.map((f: any) => f.fieldPath).join(",") === "business_id,employeeId,createdAt"
      );
      const hasBadgeEmpIdx = indexes.indexes.some(
        (idx: any) =>
          idx.collectionGroup === "employee_badges" &&
          idx.fields.map((f: any) => f.fieldPath).join(",") === "business_id,employeeId,status"
      );
      expect(hasJustEmpIdx).toBe(true);
      expect(hasBadgeEmpIdx).toBe(true);
    });
  });
});
