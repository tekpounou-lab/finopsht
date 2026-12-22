import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import express from "express";
import { AddressInfo } from "net";

const {
  mockAdminStore,
  mockAuthTokens,
  mockVerifyIdToken,
  faultInjection,
  txMetrics
} = vi.hoisted(() => ({
  mockAdminStore: new Map<string, any>(),
  mockAuthTokens: new Map<string, any>(),
  mockVerifyIdToken: vi.fn(),
  faultInjection: {
    failWriteOnCollection: null as string | null,
    failReadOnCollection: null as string | null,
    errorCode: "permission-denied" as "permission-denied" | "resource-exhausted",
    errorMessage: "Simulated Firestore failure"
  },
  txMetrics: {
    readAfterWriteViolations: 0,
    lastWriteCount: 0,
    maxDocBytes: 0,
    employeeQueryReads: 0
  }
}));

function buildDocSnapshot(store: Map<string, any>, docPath: string) {
  const data = store.get(docPath);
  const existsVal = data !== undefined;
  return {
    exists: existsVal,
    id: docPath.split("/").pop(),
    data: () => (data ? structuredClone(data) : undefined)
  };
}

function queryStoreCollection(
  store: Map<string, any>,
  colName: string,
  filters: Array<{ field: string; op: string; value: any }>,
  limitCount?: number,
  startAfterId?: string
) {
  if (
    faultInjection.failReadOnCollection &&
    (faultInjection.failReadOnCollection === "*" ||
      faultInjection.failReadOnCollection === colName)
  ) {
    const err: any = new Error(faultInjection.errorMessage);
    err.code = faultInjection.errorCode;
    throw err;
  }

  const docs: any[] = [];
  for (const [k, v] of store.entries()) {
    if (!k.startsWith(`${colName}/`) || k.slice(colName.length + 1).includes("/")) {
      continue;
    }
    let matched = true;
    for (const f of filters) {
      const actual = v?.[f.field];
      if (f.op === "==" && actual !== f.value) {
        matched = false;
        break;
      }
      if (f.op === "in" && (!Array.isArray(f.value) || !f.value.includes(actual))) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const id = k.slice(colName.length + 1);
      docs.push({
        id,
        exists: true,
        data: () => structuredClone(v)
      });
    }
  }

  // Mirror Firestore deterministic __name__ ordering for cursor pagination
  docs.sort((a, b) => a.id.localeCompare(b.id));

  let afterFiltered = docs;
  if (startAfterId) {
    const idx = docs.findIndex((d) => d.id === startAfterId);
    if (idx >= 0) {
      afterFiltered = docs.slice(idx + 1);
    } else {
      afterFiltered = docs.filter((d) => d.id.localeCompare(startAfterId) > 0);
    }
  }

  const sliced =
    typeof limitCount === "number" ? afterFiltered.slice(0, limitCount) : afterFiltered;

  if (colName === "employees") {
    txMetrics.employeeQueryReads += sliced.length;
  }

  return {
    empty: sliced.length === 0,
    size: sliced.length,
    docs: sliced
  };
}

function createAdminCollectionRef(
  colPath: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  limitCount?: number,
  startAfterId?: string
): any {
  return {
    where: (field: string, op: string, value: any) =>
      createAdminCollectionRef(
        colPath,
        [...filters, { field, op, value }],
        limitCount,
        startAfterId
      ),
    select: () => createAdminCollectionRef(colPath, filters, limitCount, startAfterId),
    limit: (n: number) => createAdminCollectionRef(colPath, filters, n, startAfterId),
    startAfter: (cursorDoc: any) =>
      createAdminCollectionRef(
        colPath,
        filters,
        limitCount,
        typeof cursorDoc === "string" ? cursorDoc : cursorDoc?.id
      ),
    get: async () =>
      queryStoreCollection(mockAdminStore, colPath, filters, limitCount, startAfterId),
    doc: (docId?: string) => {
      const id = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
      const fullPath = `${colPath}/${id}`;
      return {
        id,
        path: fullPath,
        colPath,
        collection: (subCol: string) => createAdminCollectionRef(`${fullPath}/${subCol}`),
        get: async () => {
          if (
            faultInjection.failReadOnCollection &&
            (faultInjection.failReadOnCollection === "*" ||
              faultInjection.failReadOnCollection === colPath)
          ) {
            const err: any = new Error(faultInjection.errorMessage);
            err.code = faultInjection.errorCode;
            throw err;
          }
          if (colPath === "employees") {
            txMetrics.employeeQueryReads += 1;
          }
          return buildDocSnapshot(mockAdminStore, fullPath);
        },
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
    }
  };
}

vi.mock("../../../lib/firebaseAdmin", () => {
  const adminDb = {
    collection: (colName: string) => createAdminCollectionRef(colName),
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      const stagedWrites: Array<{ path: string; colPath: string; data: any; merge?: boolean }> = [];
      let writeStarted = false;

      const tx = {
        get: async (ref: any) => {
          // Strict Firestore rule: ALL reads MUST precede ALL writes inside a transaction
          if (writeStarted) {
            txMetrics.readAfterWriteViolations += 1;
            throw new Error("FIRESTORE_TX_RULE_VIOLATION: Transaction read executed after write!");
          }
          return ref.get();
        },
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          writeStarted = true;
          const cloned = structuredClone(data);
          const bytes = Buffer.byteLength(JSON.stringify(cloned), "utf8");
          if (bytes > txMetrics.maxDocBytes) {
            txMetrics.maxDocBytes = bytes;
          }
          stagedWrites.push({
            path: ref.path,
            colPath: ref.colPath || String(ref.path || "").split("/")[0],
            data: cloned,
            merge: opts?.merge
          });
        },
        update: (ref: any, data: any) => {
          writeStarted = true;
          const cloned = structuredClone(data);
          const bytes = Buffer.byteLength(JSON.stringify(cloned), "utf8");
          if (bytes > txMetrics.maxDocBytes) {
            txMetrics.maxDocBytes = bytes;
          }
          stagedWrites.push({
            path: ref.path,
            colPath: ref.colPath || String(ref.path || "").split("/")[0],
            data: cloned,
            merge: true
          });
        },
        delete: (ref: any) => {
          writeStarted = true;
          mockAdminStore.delete(ref.path);
        }
      };

      const result = await cb(tx);

      if (faultInjection.failWriteOnCollection) {
        const hit = stagedWrites.find(
          (w) =>
            faultInjection.failWriteOnCollection === "*" ||
            w.colPath === faultInjection.failWriteOnCollection
        );
        if (hit) {
          const err: any = new Error(faultInjection.errorMessage);
          err.code = faultInjection.errorCode;
          throw err;
        }
      }

      txMetrics.lastWriteCount = stagedWrites.length;

      for (const w of stagedWrites) {
        if (w.merge) {
          const cur = mockAdminStore.get(w.path) || {};
          mockAdminStore.set(w.path, { ...cur, ...w.data });
        } else {
          mockAdminStore.set(w.path, w.data);
        }
      }

      return result;
    }
  };

  return {
    getAdminApp: () => ({ name: "test-final-gate-app" }),
    getAdminFirestore: () => adminDb,
    getAdminAuth: () => ({
      verifyIdToken: mockVerifyIdToken
    })
  };
});

import { attendanceRouter } from "../../../routes/attendanceRoutes";
import { ServerAttendanceService } from "../../../domains/attendance/ServerAttendanceService";
import { getAdminFirestore } from "../../../lib/firebaseAdmin";
import {
  UNIQUE_SESSION_COOKIE_NAME,
  UniqueSessionService
} from "../../../domains/security/UniqueSessionService";

const mockSessionCookies = new Map<string, string>();

const BIZ_ALPHA = "biz_alpha_gate";
const BIZ_BETA = "biz_beta_gate";

describe("FINOPS ERP — FINAL VALIDATION GATE: Manual Attendance Override", () => {
  let server: any;
  let baseUrl: string;

  async function apiGet(pathUrl: string, token: string) {
    const res = await fetch(`${baseUrl}${pathUrl}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` }
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  async function apiPost(pathUrl: string, token: string, body: Record<string, any>) {
    const cookie = mockSessionCookies.get(token);
    const res = await fetch(`${baseUrl}${pathUrl}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(cookie ? { Cookie: cookie } : {})
      },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  function seedBaseFixtures() {
    mockAdminStore.clear();
    mockAuthTokens.clear();
    mockSessionCookies.clear();
    faultInjection.failWriteOnCollection = null;
    faultInjection.failReadOnCollection = null;
    faultInjection.errorCode = "permission-denied";
    faultInjection.errorMessage = "Simulated Firestore failure";
    txMetrics.readAfterWriteViolations = 0;
    txMetrics.lastWriteCount = 0;
    txMetrics.maxDocBytes = 0;
    txMetrics.employeeQueryReads = 0;
    ServerAttendanceService.invalidateServerPayrollLockCache();

    // Businesses
    mockAdminStore.set(`businesses/${BIZ_ALPHA}`, {
      id: BIZ_ALPHA,
      name: "Alpha Gate Corp",
      timezone: "America/Port-au-Prince"
    });
    mockAdminStore.set(`businesses/${BIZ_BETA}`, {
      id: BIZ_BETA,
      name: "Beta Rival Corp",
      timezone: "America/Port-au-Prince"
    });

    // Users covering full RBAC matrix
    const users = [
      {
        token: "tok_owner",
        uid: "uid_owner",
        email: "owner@alpha.ht",
        role: "OWNER",
        business_id: BIZ_ALPHA,
        branchId: null
      },
      {
        token: "tok_mgr_a",
        uid: "uid_mgr_a",
        email: "mgr.a@alpha.ht",
        role: "MANAGER",
        business_id: BIZ_ALPHA,
        branchId: "BR_A"
      },
      {
        token: "tok_emp",
        uid: "uid_emp",
        email: "emp@alpha.ht",
        role: "EMPLOYEE",
        business_id: BIZ_ALPHA,
        branchId: "BR_A"
      },
      {
        token: "tok_accountant",
        uid: "uid_accountant",
        email: "acc@alpha.ht",
        role: "ACCOUNTANT",
        business_id: BIZ_ALPHA,
        branchId: "BR_A"
      },
      {
        token: "tok_auditor",
        uid: "uid_auditor",
        email: "aud@alpha.ht",
        role: "AUDITOR",
        business_id: BIZ_ALPHA,
        branchId: null
      },
      {
        token: "tok_super",
        uid: "uid_super",
        email: "super@finops.io",
        role: "SUPER_ADMIN",
        isSuperAdmin: true,
        business_id: null,
        branchId: null
      }
    ];

    for (const u of users) {
      mockAuthTokens.set(u.token, {
        uid: u.uid,
        email: u.email,
        role: u.role,
        business_id: u.business_id
      });
      mockAdminStore.set(`users/${u.uid}`, {
        id: u.uid,
        uid: u.uid,
        email: u.email,
        displayName: `${u.role} User`,
        role: u.role,
        isSuperAdmin: Boolean((u as any).isSuperAdmin),
        business_id: u.business_id,
        branchId: u.branchId,
        status: "ACTIVE"
      });
    }

    // Standard test employees (including sensitive fields that must NEVER leak into forensic/events)
    mockAdminStore.set("employees/emp_br_a", {
      id: "emp_br_a",
      name: "Claire Dupont",
      firstName: "Claire",
      lastName: "Dupont",
      email: "claire.dupont@alpha.ht",
      matricule: "MAT-A01",
      business_id: BIZ_ALPHA,
      branchId: "BR_A",
      departmentId: "DEPT_OPS",
      role: "EMPLOYEE",
      status: "ACTIVE",
      nif: "001-999-888-7",
      baseSalary: 95000,
      bankAccount: "HT-SECRET-9988"
    });
    mockAdminStore.set("employees/emp_br_b", {
      id: "emp_br_b",
      name: "Marc Valbrun",
      firstName: "Marc",
      lastName: "Valbrun",
      email: "marc.valbrun@alpha.ht",
      matricule: "MAT-B01",
      business_id: BIZ_ALPHA,
      branchId: "BR_B",
      departmentId: "DEPT_SALES",
      role: "EMPLOYEE",
      status: "ACTIVE"
    });
    mockAdminStore.set("employees/emp_beta", {
      id: "emp_beta",
      name: "Claire Beta",
      firstName: "Claire",
      lastName: "Beta",
      email: "claire.beta@beta.ht",
      matricule: "MAT-BETA",
      business_id: BIZ_BETA,
      branchId: "BR_BETA",
      role: "EMPLOYEE",
      status: "ACTIVE"
    });
  }

  beforeEach(async () => {
    seedBaseFixtures();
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
    txMetrics.readAfterWriteViolations = 0;
    txMetrics.lastWriteCount = 0;
    txMetrics.maxDocBytes = 0;
    txMetrics.employeeQueryReads = 0;
    mockVerifyIdToken.mockImplementation(async (token: string) => {
      const claims = mockAuthTokens.get(token);
      if (!claims) throw new Error("Invalid test token");
      return claims;
    });

    const app = express();
    app.use(express.json());
    app.use("/api/attendance", attendanceRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server = null;
    }
  });

  // =========================================================================
  // 1. EMPLOYEE SEARCH BEYOND 250 EMPLOYEES + PAGINATION + TENANT ISOLATION
  // =========================================================================
  describe("1. Employee Search (>250 employees, cursor pagination & tenant isolation)", () => {
    function seedLargeTenant320() {
      for (let i = 1; i <= 320; i++) {
        const padded = String(i).padStart(4, "0");
        const branchId = i % 2 === 0 ? "BR_A" : "BR_B";
        mockAdminStore.set(`employees/emp_large_${padded}`, {
          id: `emp_large_${padded}`,
          name: `Employe Large${padded}`,
          firstName: "Employe",
          lastName: `Large${padded}`,
          email: `large${padded}@alpha.ht`,
          matricule: `MAT-${padded}`,
          business_id: BIZ_ALPHA,
          branchId,
          departmentId: "DEPT_OPS",
          role: "EMPLOYEE",
          status: "ACTIVE"
        });
      }
      // Cross-tenant decoys with matching names/emails
      for (let i = 300; i <= 320; i++) {
        const padded = String(i).padStart(4, "0");
        mockAdminStore.set(`employees/emp_rival_${padded}`, {
          id: `emp_rival_${padded}`,
          name: `Employe Large${padded} Rival`,
          email: `rival${padded}@beta.ht`,
          matricule: `MAT-RIVAL-${padded}`,
          business_id: BIZ_BETA,
          branchId: "BR_BETA",
          role: "EMPLOYEE",
          status: "ACTIVE"
        });
      }
    }

    it("1.1 finds employee #305 (beyond the old 250 cap) by name via bounded cursor pagination without tenant leaks", async () => {
      seedLargeTenant320();

      const res = await apiGet("/api/attendance/employees/search?q=Large0305&limit=20", "tok_owner");
      expect(res.status).toBe(200);
      expect(res.json.employees.map((e: any) => e.id)).toEqual(["emp_large_0305"]);
      // Never leaks emp_rival_0305 from BIZ_BETA
      expect(res.json.employees.some((e: any) => String(e.id).includes("rival"))).toBe(false);
    });

    it("1.2 finds employee #318 (beyond 250) by exact email and by exact matricule via O(1) direct lookup", async () => {
      seedLargeTenant320();
      txMetrics.employeeQueryReads = 0;

      const byEmail = await apiGet(
        "/api/attendance/employees/search?q=large0318@alpha.ht&limit=10",
        "tok_owner"
      );
      expect(byEmail.status).toBe(200);
      expect(byEmail.json.employees.map((e: any) => e.id)).toEqual(["emp_large_0318"]);
      // Exact email hit skips full collection scan -> very low reads (< 10)
      expect(txMetrics.employeeQueryReads).toBeLessThan(15);

      const byMat = await apiGet(
        "/api/attendance/employees/search?q=MAT-0318&limit=10",
        "tok_owner"
      );
      expect(byMat.status).toBe(200);
      expect(byMat.json.employees.map((e: any) => e.id)).toEqual(["emp_large_0318"]);
    });

    it("1.3 empty query loads only 1 bounded page (<= 50 docs) and supports cursor pagination with zero duplicates", async () => {
      seedLargeTenant320();
      txMetrics.employeeQueryReads = 0;

      const page1 = await apiGet("/api/attendance/employees/search?q=&limit=25", "tok_owner");
      expect(page1.status).toBe(200);
      expect(page1.json.employees.length).toBe(25);
      expect(page1.json.hasMore).toBe(true);
      expect(typeof page1.json.nextCursor).toBe("string");
      expect(txMetrics.employeeQueryReads).toBeLessThanOrEqual(55);

      const page2 = await apiGet(
        `/api/attendance/employees/search?q=&limit=25&cursor=${encodeURIComponent(page1.json.nextCursor)}`,
        "tok_owner"
      );
      expect(page2.status).toBe(200);
      expect(page2.json.employees.length).toBe(25);

      const ids1 = new Set(page1.json.employees.map((e: any) => e.id));
      const ids2 = new Set(page2.json.employees.map((e: any) => e.id));
      for (const id of ids2) {
        expect(ids1.has(id)).toBe(false);
      }
    });

    it("1.4 ignores forged cross-tenant cursor and enforces branch scoping for MANAGER", async () => {
      seedLargeTenant320();

      // Cross-tenant cursor attempt pointing to BIZ_BETA employee
      const res = await apiGet(
        "/api/attendance/employees/search?q=Large0306&cursor=emp_rival_0305",
        "tok_mgr_a"
      );
      expect(res.status).toBe(200);
      // emp_large_0306 is even -> BR_A -> visible to tok_mgr_a
      expect(res.json.employees.map((e: any) => e.id)).toEqual(["emp_large_0306"]);

      // emp_large_0305 is odd -> BR_B -> MUST NOT be visible to BR_A manager
      const outOfBranch = await apiGet(
        "/api/attendance/employees/search?q=Large0305",
        "tok_mgr_a"
      );
      expect(outOfBranch.status).toBe(200);
      expect(outOfBranch.json.employees).toEqual([]);
    });
  });

  // =========================================================================
  // 2. UNIQUENESS, QR SESSIONS, CONFLICTS, RETRIES & CONCURRENT ADMINS
  // =========================================================================
  describe("2. Uniqueness, Open QR Sessions, Duplicate Blocking, Retries & Concurrency", () => {
    it("2.1 updates existing open QR session in place (no duplicate att_ doc) and closes attendance_status atomically", async () => {
      mockAdminStore.set("attendance_sessions/sess_qr_open_1", {
        sessionId: "sess_qr_open_1",
        employeeId: "emp_br_a",
        business_id: BIZ_ALPHA,
        branchId: "BR_A",
        status: "ACTIVE",
        checkIn: {
          timestamp: "2026-04-10T12:15:00.000Z",
          deviceDate: "2026-04-10",
          deviceTime: "08:15",
          method: "QR"
        },
        checkOut: null,
        totalMinutes: 0
      });
      mockAdminStore.set("attendance_logs/sess_qr_open_1", {
        id: "sess_qr_open_1",
        employeeId: "emp_br_a",
        business_id: BIZ_ALPHA,
        branchId: "BR_A",
        date: "2026-04-10",
        checkIn: "08:15",
        checkOut: null,
        status: "NORMAL",
        realHours: 0,
        plannedHours: 8,
        updatedAt: "2026-04-10T12:15:00.000Z"
      });
      mockAdminStore.set("attendance_status/emp_br_a", {
        employeeId: "emp_br_a",
        business_id: BIZ_ALPHA,
        isClockedIn: true,
        activeSessionId: "sess_qr_open_1",
        lastCheckInDate: "2026-04-10",
        lastCheckInTime: "08:15"
      });

      const loadRes = await apiGet(
        "/api/attendance/record?employeeId=emp_br_a&date=2026-04-10",
        "tok_owner"
      );
      expect(loadRes.status).toBe(200);
      expect(loadRes.json.exists).toBe(true);
      expect(loadRes.json.hasOpenSession).toBe(true);
      expect(loadRes.json.duplicateConflict).toBe(false);
      expect(loadRes.json.record.id).toBe("sess_qr_open_1");

      const saveRes = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-10",
        checkIn: "08:15",
        checkOut: "17:15",
        reason: "Clôture manuelle après oubli de sortie QR en fin de journée",
        expectedUpdatedAt: "2026-04-10T12:15:00.000Z",
        idempotencyKey: "gate-close-qr-1"
      });
      expect(saveRes.status).toBe(200);
      expect(saveRes.json.record.id).toBe("sess_qr_open_1");
      expect(saveRes.json.created).toBe(false);
      // No duplicate att_emp_br_a_2026-04-10 document created
      expect(mockAdminStore.has("attendance_records/att_emp_br_a_2026-04-10")).toBe(false);
      expect(mockAdminStore.has("attendance_logs/att_emp_br_a_2026-04-10")).toBe(false);

      // Session synchronized & completed
      const sess = mockAdminStore.get("attendance_sessions/sess_qr_open_1");
      expect(sess.status).toBe("COMPLETED");
      expect(sess.checkOut.deviceTime).toBe("17:15:00");
      expect(sess.totalMinutes).toBeGreaterThan(0);

      // Active clock-in status atomically cleared
      const statusDoc = mockAdminStore.get("attendance_status/emp_br_a");
      expect(statusDoc.isClockedIn).toBe(false);
      expect(statusDoc.activeSessionId).toBeNull();
    });

    it("2.2 preserves incomplete open session when only check-in is modified (no check-out)", async () => {
      mockAdminStore.set("attendance_sessions/sess_qr_open_2", {
        sessionId: "sess_qr_open_2",
        employeeId: "emp_br_a",
        business_id: BIZ_ALPHA,
        status: "ACTIVE",
        checkIn: { deviceDate: "2026-04-11", deviceTime: "08:40" },
        checkOut: null
      });
      mockAdminStore.set("attendance_records/sess_qr_open_2", {
        id: "sess_qr_open_2",
        employeeId: "emp_br_a",
        business_id: BIZ_ALPHA,
        date: "2026-04-11",
        checkIn: "08:40",
        checkOut: null,
        status: "LATE",
        realHours: 0,
        plannedHours: 8,
        updatedAt: "2026-04-11T12:40:00.000Z"
      });
      mockAdminStore.set("attendance_status/emp_br_a", {
        employeeId: "emp_br_a",
        business_id: BIZ_ALPHA,
        isClockedIn: true,
        activeSessionId: "sess_qr_open_2"
      });

      const res = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-11",
        checkIn: "08:00",
        checkOut: null,
        reason: "Correction de l'heure d'entrée uniquement — session encore en cours",
        expectedUpdatedAt: "2026-04-11T12:40:00.000Z"
      });
      expect(res.status).toBe(200);
      expect(res.json.record.isIncomplete).toBe(true);
      expect(mockAdminStore.get("attendance_sessions/sess_qr_open_2").status).toBe("ACTIVE");
      // Employee remains clocked in because session is still open
      expect(mockAdminStore.get("attendance_status/emp_br_a").isClockedIn).toBe(true);
      expect(mockAdminStore.get("attendance_status/emp_br_a").activeSessionId).toBe(
        "sess_qr_open_2"
      );
    });

    it("2.3 detects duplicate records for same (employeeId, date), blocks ambiguous save with 409, allows explicit recordId", async () => {
      mockAdminStore.set("attendance_records/sess_dup_1", {
        id: "sess_dup_1",
        employeeId: "emp_br_a",
        business_id: BIZ_ALPHA,
        date: "2026-04-12",
        checkIn: "08:00",
        checkOut: "12:00",
        realHours: 4,
        status: "NORMAL",
        updatedAt: "2026-04-12T16:00:00.000Z"
      });
      mockAdminStore.set("attendance_logs/att_emp_br_a_2026-04-12", {
        id: "att_emp_br_a_2026-04-12",
        employeeId: "emp_br_a",
        business_id: BIZ_ALPHA,
        date: "2026-04-12",
        checkIn: "08:05",
        checkOut: "17:00",
        realHours: 8,
        status: "NORMAL",
        updatedAt: "2026-04-12T21:00:00.000Z"
      });

      const loadRes = await apiGet(
        "/api/attendance/record?employeeId=emp_br_a&date=2026-04-12",
        "tok_owner"
      );
      expect(loadRes.status).toBe(200);
      expect(loadRes.json.duplicateConflict).toBe(true);
      expect(loadRes.json.conflictingRecordIds).toHaveLength(2);
      expect(loadRes.json.conflictingRecordIds).toContain("sess_dup_1");
      expect(loadRes.json.conflictingRecordIds).toContain("att_emp_br_a_2026-04-12");

      // Ambiguous override without explicit recordId MUST be blocked with 409
      const blocked = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-12",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Tentative sans cibler une ligne précise en cas de doublon"
      });
      expect(blocked.status).toBe(409);
      expect(blocked.json.code).toBe("DUPLICATE_ATTENDANCE_CONFLICT");

      // Explicit recordId override succeeds on the targeted document
      const targeted = await apiPost("/api/attendance/override", "tok_owner", {
        recordId: "sess_dup_1",
        employeeId: "emp_br_a",
        date: "2026-04-12",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Correction ciblée explicitement sur la ligne sess_dup_1",
        expectedUpdatedAt: "2026-04-12T16:00:00.000Z"
      });
      expect(targeted.status).toBe(200);
      expect(targeted.json.record.id).toBe("sess_dup_1");
      expect(targeted.json.record.checkOut).toBe("17:00:00");
    });

    it("2.4 supports repeated sequential corrections with chained forensic before/after trail", async () => {
      const edit1 = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-13",
        checkIn: "08:00",
        checkOut: "16:00",
        reason: "Première saisie manuelle après coupure réseau",
        expectedUpdatedAt: null,
        idempotencyKey: "seq-edit-1"
      });
      expect(edit1.status).toBe(200);
      const t1 = edit1.json.record.updatedAt;

      const edit2 = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-13",
        checkIn: "08:00",
        checkOut: "17:30",
        reason: "Seconde correction après validation d'heures supplémentaires",
        expectedUpdatedAt: t1,
        idempotencyKey: "seq-edit-2"
      });
      expect(edit2.status).toBe(200);
      expect(edit2.json.created).toBe(false);
      expect(edit2.json.record.checkOut).toBe("17:30:00");

      const f2 = mockAdminStore.get(`forensic_logs/${edit2.json.forensicLogId}`);
      expect(f2.oldCheckOut).toBe("16:00:00");
      expect(f2.newCheckOut).toBe("17:30:00");
    });

    it("2.5 handles retry after timeout cleanly (idempotent replay even with original expectedUpdatedAt) & blocks cross-employee key reuse", async () => {
      const first = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-14",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Correction initiale sujette à un timeout réseau simulé",
        expectedUpdatedAt: null,
        idempotencyKey: "timeout-retry-key-42"
      });
      expect(first.status).toBe(200);

      const forensicCountBefore = Array.from(mockAdminStore.keys()).filter((k) =>
        k.startsWith("forensic_logs/")
      ).length;

      // Client never received response -> retries exact same payload (including expectedUpdatedAt: null!)
      const retry = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-14",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Correction initiale sujette à un timeout réseau simulé",
        expectedUpdatedAt: null,
        idempotencyKey: "timeout-retry-key-42"
      });
      expect(retry.status).toBe(200);
      expect(retry.json.idempotentReplay).toBe(true);
      expect(retry.json.forensicLogId).toBe(first.json.forensicLogId);

      const forensicCountAfter = Array.from(mockAdminStore.keys()).filter((k) =>
        k.startsWith("forensic_logs/")
      ).length;
      expect(forensicCountAfter).toBe(forensicCountBefore);

      // Reusing same idempotencyKey for a DIFFERENT employee MUST fail with 409
      const crossEmp = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_b",
        date: "2026-04-14",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Réutilisation illégale de la même clé sur un autre employé",
        idempotencyKey: "timeout-retry-key-42"
      });
      expect(crossEmp.status).toBe(409);
      expect(crossEmp.json.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    });

    it("2.6 blocks two admins editing or creating concurrently with 409 CONCURRENT_MODIFICATION_CONFLICT (no silent lost update)", async () => {
      // Case A: Simultaneous creation (both opened modal when no record existed -> expectedUpdatedAt: null)
      const adminACreate = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-15",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Admin A crée le pointage manquant en premier",
        expectedUpdatedAt: null,
        idempotencyKey: "concurrent-create-a"
      });
      expect(adminACreate.status).toBe(200);

      const adminBCreate = await apiPost("/api/attendance/override", "tok_mgr_a", {
        employeeId: "emp_br_a",
        date: "2026-04-15",
        checkIn: "09:00",
        checkOut: "18:00",
        reason: "Admin B tente de créer le même pointage sans rafraîchir",
        expectedUpdatedAt: null,
        idempotencyKey: "concurrent-create-b"
      });
      expect(adminBCreate.status).toBe(409);
      expect(adminBCreate.json.code).toBe("CONCURRENT_MODIFICATION_CONFLICT");
      // Admin A's data must remain intact
      expect(mockAdminStore.get("attendance_records/att_emp_br_a_2026-04-15").checkIn).toBe("08:00:00");

      // Case B: Simultaneous edit on existing record (both read updatedAt = T1)
      const t1 = adminACreate.json.record.updatedAt;
      const adminAEdit = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-15",
        checkIn: "08:00",
        checkOut: "17:30",
        reason: "Admin A ajuste la sortie à 17h30 en premier",
        expectedUpdatedAt: t1,
        idempotencyKey: "concurrent-edit-a"
      });
      expect(adminAEdit.status).toBe(200);

      const adminBEdit = await apiPost("/api/attendance/override", "tok_mgr_a", {
        employeeId: "emp_br_a",
        date: "2026-04-15",
        checkIn: "08:00",
        checkOut: "16:30",
        reason: "Admin B soumet avec l'ancien updatedAt T1 périmé",
        expectedUpdatedAt: t1,
        idempotencyKey: "concurrent-edit-b"
      });
      expect(adminBEdit.status).toBe(409);
      expect(adminBEdit.json.code).toBe("CONCURRENT_MODIFICATION_CONFLICT");
      expect(mockAdminStore.get("attendance_records/att_emp_br_a_2026-04-15").checkOut).toBe(
        "17:30:00"
      );
    });
  });

  // =========================================================================
  // 3. FIRESTORE TRANSACTION ORDERING, LIMITS, SHA-256 INTEGRITY & PRIVACY
  // =========================================================================
  describe("3. Firestore Transaction Compliance, SHA-256 Signature & Minimal Audit Logs", () => {
    it("3.1 enforces strict read-before-write ordering, respects Firestore write/size limits, and produces verifiable SHA-256 signature including justification", async () => {
      const reason = "Rectification horaire approuvée par la direction RH";
      const res = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-16",
        checkIn: "08:00",
        checkOut: "17:00",
        reason,
        expectedUpdatedAt: null,
        idempotencyKey: "tx-audit-check-1"
      });
      expect(res.status).toBe(200);

      // Strict Firestore transaction rule: ZERO reads after writes
      expect(txMetrics.readAfterWriteViolations).toBe(0);
      // Well under Firestore 500 writes/transaction limit & 1 MiB document size limit
      expect(txMetrics.lastWriteCount).toBeGreaterThanOrEqual(5);
      expect(txMetrics.lastWriteCount).toBeLessThanOrEqual(8);
      expect(txMetrics.maxDocBytes).toBeLessThan(10_000);

      const forensic = mockAdminStore.get(`forensic_logs/${res.json.forensicLogId}`);
      const eventDoc = mockAdminStore.get(`attendance_events/${res.json.auditEventId}`);
      expect(forensic).toBeTruthy();
      expect(eventDoc).toBeTruthy();

      // Independently recompute SHA-256 preimage from persisted forensic record
      const expectedHash = crypto
        .createHash("sha256")
        .update(
          `${forensic.attendanceRecordId}|${forensic.operationType}|${forensic.business_id}|${forensic.employeeId}|${forensic.actorUid}|${forensic.timestamp}|${forensic.justification}|${forensic.beforeState}|${forensic.afterState}`
        )
        .digest("hex");
      expect(forensic.signature).toBe(expectedHash);
      expect(eventDoc.auditHash).toBe(expectedHash);

      // Tampering with justification MUST break signature verification
      const tamperedHash = crypto
        .createHash("sha256")
        .update(
          `${forensic.attendanceRecordId}|${forensic.operationType}|${forensic.business_id}|${forensic.employeeId}|${forensic.actorUid}|${forensic.timestamp}|Justification falsifiée|${forensic.beforeState}|${forensic.afterState}`
        )
        .digest("hex");
      expect(forensic.signature).not.toBe(tamperedHash);

      // Verify zero sensitive employee fields leak into forensic_logs or attendance_events
      const serializedLogs = JSON.stringify({ forensic, eventDoc });
      for (const forbidden of [
        "001-999-888-7",
        "HT-SECRET-9988",
        "95000",
        "baseSalary",
        "bankAccount",
        "password"
      ]) {
        expect(serializedLogs).not.toContain(forbidden);
      }
    });

    it("3.2 guarantees atomic rollback (zero partial writes) if forensic_logs write fails mid-transaction", async () => {
      faultInjection.failWriteOnCollection = "forensic_logs";
      faultInjection.errorCode = "permission-denied";

      const res = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-17",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Test d'atomicité lors d'une panne d'écriture forensic_logs"
      });
      expect(res.status).toBe(503);
      expect(res.json.code).toBe("FIRESTORE_PERMISSION_DENIED");
      expect(mockAdminStore.has("attendance_records/att_emp_br_a_2026-04-17")).toBe(false);
      expect(mockAdminStore.has("attendance_logs/att_emp_br_a_2026-04-17")).toBe(false);
    });
  });

  // =========================================================================
  // 4. FULL RBAC MATRIX, PAYROLL LOCK, QUOTA EXCEEDED & PERMISSION DENIED
  // =========================================================================
  describe("4. Security RBAC Matrix, Payroll Lock & Firestore Runtime Failures", () => {
    it("4.1 enforces exact RBAC matrix: OWNER, MANAGER (in/out branch), EMPLOYEE, ACCOUNTANT, AUDITOR, SUPER_ADMIN", async () => {
      const basePayload = {
        date: "2026-04-18",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Test de contrôle d'accès par rôle"
      };

      // OWNER -> 200
      const ownerRes = await apiPost("/api/attendance/override", "tok_owner", {
        ...basePayload,
        employeeId: "emp_br_b"
      });
      expect(ownerRes.status).toBe(200);

      // MANAGER same branch (BR_A -> emp_br_a) -> 200
      const mgrInRes = await apiPost("/api/attendance/override", "tok_mgr_a", {
        ...basePayload,
        employeeId: "emp_br_a"
      });
      expect(mgrInRes.status).toBe(200);

      // MANAGER out of branch (BR_A -> emp_br_b) -> 403 BRANCH_SCOPE_VIOLATION
      const mgrOutRes = await apiPost("/api/attendance/override", "tok_mgr_a", {
        ...basePayload,
        employeeId: "emp_br_b"
      });
      expect(mgrOutRes.status).toBe(403);
      expect(mgrOutRes.json.code).toBe("BRANCH_SCOPE_VIOLATION");

      // EMPLOYEE -> 403
      const empRes = await apiPost("/api/attendance/override", "tok_emp", {
        ...basePayload,
        employeeId: "emp_br_a"
      });
      expect(empRes.status).toBe(403);

      // ACCOUNTANT -> 403
      const accRes = await apiPost("/api/attendance/override", "tok_accountant", {
        ...basePayload,
        employeeId: "emp_br_a"
      });
      expect(accRes.status).toBe(403);

      // AUDITOR -> 403
      const audRes = await apiPost("/api/attendance/override", "tok_auditor", {
        ...basePayload,
        employeeId: "emp_br_a"
      });
      expect(audRes.status).toBe(403);

      // SUPER_ADMIN targeting BIZ_ALPHA -> 200
      const superRes = await apiPost("/api/attendance/override", "tok_super", {
        ...basePayload,
        date: "2026-04-19",
        employeeId: "emp_br_b",
        businessId: BIZ_ALPHA
      });
      expect(superRes.status).toBe(200);
    });

    it("4.2 blocks both preview and save on locked payroll period", async () => {
      mockAdminStore.set("payroll_cycles/cycle_locked_apr", {
        id: "cycle_locked_apr",
        business_id: BIZ_ALPHA,
        status: "LOCKED",
        startDate: "2026-04-01",
        endDate: "2026-04-30"
      });

      const preview = await apiGet(
        "/api/attendance/record?employeeId=emp_br_a&date=2026-04-20",
        "tok_owner"
      );
      expect(preview.status).toBe(200);
      expect(preview.json.payrollLocked).toBe(true);

      const save = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-20",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Tentative sur une période de paie clôturée"
      });
      expect(save.status).toBe(423);
      expect(save.json.code).toBe("PAYROLL_PERIOD_LOCKED");
      expect(mockAdminStore.has("attendance_records/att_emp_br_a_2026-04-20")).toBe(false);
    });

    it("4.3 fails closed cleanly on Firestore quota exceeded (resource-exhausted) with HTTP 503", async () => {
      faultInjection.failWriteOnCollection = "*";
      faultInjection.errorCode = "resource-exhausted";
      faultInjection.errorMessage = "Quota limit exceeded";

      const res = await apiPost("/api/attendance/override", "tok_owner", {
        employeeId: "emp_br_a",
        date: "2026-04-21",
        checkIn: "08:00",
        checkOut: "17:00",
        reason: "Simulation de dépassement de quota Firestore"
      });
      expect(res.status).toBe(503);
      expect(res.json.code).toBe("FIRESTORE_QUOTA_EXCEEDED");
      expect(mockAdminStore.has("attendance_records/att_emp_br_a_2026-04-21")).toBe(false);
    });
  });

  // =========================================================================
  // 5. UI ENTRY POINTS & REACT EFFECT REGRESSION VERIFICATION
  // =========================================================================
  describe("5. UI Entry Points & AttendanceOverrideDialog Structural Integrity", () => {
    it("5.1 confirms both AttendanceLedger entry points use AttendanceOverrideDialog and legacy inline override UI is removed", () => {
      const ledgerSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/pages/AttendanceLedger.tsx"),
        "utf8"
      );
      expect(ledgerSrc).toContain("<AttendanceOverrideDialog");
      expect(ledgerSrc).toContain("onManualOverride={() =>");
      expect(ledgerSrc).toContain("onOverrideClick={(rec) =>");
      expect(ledgerSrc).not.toContain("handleOverrideSubmit");
      expect(ledgerSrc).not.toContain("window.alert");
    });

    it("5.2 confirms AttendanceOverrideDialog wires expectedUpdatedAt, duplicateConflict, idempotencyKey, zero window.alert, and safe useEffect deps", () => {
      const dialogSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/components/attendance/AttendanceOverrideDialog.tsx"),
        "utf8"
      );
      expect(dialogSrc).toContain("expectedUpdatedAt");
      expect(dialogSrc).toContain("duplicateConflict");
      expect(dialogSrc).toContain("idempotencyKey");
      expect(dialogSrc).not.toContain("window.alert");
      // Guard against the defect where parent employees/businessTimezone updates wiped in-progress edits
      expect(dialogSrc).toContain("}, [isOpen, initialRecordId, resetForm]);");
    });
  });
});
