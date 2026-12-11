import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "net";
import http from "http";
import {
  BadgeAdminService,
  computeQrPayloadHash
} from "../../../domains/staff/services/BadgeAdminService";
import { BadgeRepository } from "../../../repositories/BadgeRepository";
import { verifyScannedBadgeSecurity } from "../../../domains/attendance/clientActorResolver";
import { ServerAttendanceService } from "../../../domains/attendance/ServerAttendanceService";
import type { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

const { mockAdminState, mockAuthUserRef, mockGetIdToken } = vi.hoisted(() => ({
  mockAdminState: { db: null as any },
  mockAuthUserRef: { current: null as AuthenticatedUser | null },
  mockGetIdToken: vi.fn(async () => "mock-firebase-id-token")
}));

vi.mock("../../../lib/firebase", () => ({
  auth: {
    currentUser: {
      uid: "owner-1",
      getIdToken: mockGetIdToken
    }
  },
  db: null
}));

vi.mock("../../../lib/firebaseAdmin", () => ({
  getAdminFirestore: () => mockAdminState.db
}));

vi.mock("../../../modules/workflow/approval/serverAuthMiddleware", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../modules/workflow/approval/serverAuthMiddleware")>();
  return {
    ...actual,
    authenticateToken: (req: any, res: any, next: any) => {
      if (!mockAuthUserRef.current) {
        return res.status(401).json({ success: false, error: "UNAUTHORIZED" });
      }
      req.user = mockAuthUserRef.current;
      return next();
    }
  };
});

import { attendanceRouter } from "../../../routes/attendanceRoutes";

function createInMemoryAdminDb(seed: Record<string, Record<string, any>> = {}) {
  const store = new Map<string, Record<string, any>>();
  Object.entries(seed).forEach(([k, v]) => store.set(k, JSON.parse(JSON.stringify(v))));

  const makeQuery = (colName: string, filters: Array<{ field: string; op: string; value: any }> = []) => ({
    where(field: string, op: string, value: any) {
      return makeQuery(colName, [...filters, { field, op, value }]);
    },
    limit(_n: number) {
      return makeQuery(colName, filters);
    },
    async get() {
      const docs: Array<{ id: string; exists: boolean; ref: any; data: () => any }> = [];
      for (const [path, data] of store.entries()) {
        if (!path.startsWith(`${colName}/`)) continue;
        const docId = path.slice(colName.length + 1);
        const matches = filters.every((f) => {
          if (f.op === "==") return data[f.field] === f.value;
          if (f.op === "in" && Array.isArray(f.value)) return f.value.includes(data[f.field]);
          return data[f.field] === f.value;
        });
        if (matches) {
          docs.push({
            id: docId,
            exists: true,
            ref: adminDb.collection(colName).doc(docId),
            data: () => JSON.parse(JSON.stringify(data))
          });
        }
      }
      return { docs, empty: docs.length === 0, size: docs.length };
    }
  });

  const adminDb: any = {
    collection(colName: string) {
      return {
        doc(docId: string) {
          const path = `${colName}/${docId}`;
          return {
            id: docId,
            path,
            async get() {
              const d = store.get(path);
              return {
                id: docId,
                exists: Boolean(d),
                ref: { id: docId, path },
                data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined)
              };
            },
            async set(data: any, options?: { merge?: boolean }) {
              const cloned = JSON.parse(JSON.stringify(data));
              if (options?.merge && store.has(path)) {
                store.set(path, { ...store.get(path), ...cloned });
              } else {
                store.set(path, cloned);
              }
            }
          };
        },
        where(field: string, op: string, value: any) {
          return makeQuery(colName, [{ field, op, value }]);
        }
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
      const tx = {
        async get(target: any) {
          return target.get();
        },
        set(ref: any, data: any, options?: { merge?: boolean }) {
          writes.push({
            path: ref.path,
            data: JSON.parse(JSON.stringify(data)),
            merge: options?.merge
          });
        },
        update(ref: any, data: any) {
          writes.push({
            path: ref.path,
            data: JSON.parse(JSON.stringify(data)),
            merge: true
          });
        }
      };
      const res = await fn(tx);
      for (const w of writes) {
        if (w.merge && store.has(w.path)) {
          store.set(w.path, { ...store.get(w.path), ...w.data });
        } else {
          store.set(w.path, w.data);
        }
      }
      return res;
    }
  };

  return { adminDb, store };
}

const ownerActor: AuthenticatedUser = {
  uid: "owner-1",
  email: "owner@finops.test",
  role: "OWNER",
  business_id: "biz-1",
  branch_id: "branch-a",
  isSuperAdmin: false
};

const baseSeed = () => ({
  "users/owner-1": {
    uid: "owner-1",
    email: "owner@finops.test",
    role: "OWNER",
    business_id: "biz-1",
    branch_id: "branch-a",
    status: "ACTIVE"
  },
  "users/emp-1-uid": {
    uid: "emp-1-uid",
    email: "jeanmarc@finops.test",
    role: "SENIOR_TELLER",
    business_id: "biz-1",
    branch_id: "branch-a",
    status: "ACTIVE"
  },
  "users/vendeur-1": {
    uid: "vendeur-1",
    email: "vendeur@finops.test",
    role: "VENDEUR",
    business_id: "biz-1",
    branch_id: "branch-a",
    status: "ACTIVE"
  },
  "users/polyvalent-1": {
    uid: "polyvalent-1",
    email: "polyvalent@finops.test",
    role: "POLYVALENT",
    business_id: "biz-1",
    branch_id: "branch-a",
    status: "ACTIVE"
  },
  "users/teller-1": {
    uid: "teller-1",
    email: "teller@finops.test",
    role: "TELLER",
    business_id: "biz-1",
    branch_id: "branch-a",
    status: "ACTIVE"
  },
  "employees/emp-1": {
    id: "emp-1",
    uid: "emp-1-uid",
    firebase_uid: "emp-1-uid",
    name: "Jean Marc",
    email: "jeanmarc@finops.test",
    business_id: "biz-1",
    branchId: "branch-a",
    departmentId: "dep-1",
    role: "SENIOR_TELLER",
    status: "ACTIVE",
    isActive: true
  },
  "employees/emp-2": {
    id: "emp-2",
    uid: "emp-2-uid",
    name: "Claire Joseph",
    email: "claire@finops.test",
    business_id: "biz-1",
    branchId: "branch-a",
    departmentId: "dep-1",
    role: "EMPLOYEE",
    status: "ACTIVE",
    isActive: true
  },
  "employees/emp-inactive": {
    id: "emp-inactive",
    name: "Inactive User",
    email: "inactive@finops.test",
    business_id: "biz-1",
    branchId: "branch-a",
    departmentId: "dep-1",
    role: "EMPLOYEE",
    status: "INACTIVE",
    isActive: false
  },
  "employees/emp-other-biz": {
    id: "emp-other-biz",
    name: "Tenant B Staff",
    email: "staff@biz2.test",
    business_id: "biz-2",
    branchId: "branch-x",
    departmentId: "dep-x",
    role: "EMPLOYEE",
    status: "ACTIVE",
    isActive: true
  }
});

describe("FINOPS Production Fix — QR Badge Lifecycle & POST /api/attendance/check-in", () => {
  let server: http.Server;
  let baseUrl = "";

  beforeAll(async () => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "test-secret-key-for-hmac-v2-at-least-32-chars";
    const app = express();
    app.use(express.json());
    app.use("/api/attendance", attendanceRouter);

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    mockAuthUserRef.current = ownerActor;
  });

  async function postCheckIn(body: Record<string, any>) {
    const res = await fetch(`${baseUrl}/api/attendance/check-in`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  it("1 & 2. Newly generated and activated badge passes POST /api/attendance/check-in with 200 OK (including PENDING -> ACTIVE transition)", async () => {
    const { adminDb, store } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    // 1a. Generate badge in PENDING state
    const createdPending = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-pending-1",
      body: { employeeId: "emp-1", businessId: "biz-1", initialStatus: "PENDING" }
    });
    expect(createdPending.badge.status).toBe("PENDING");
    expect(createdPending.badge.qrPayloadHash).toBe(computeQrPayloadHash(createdPending.badge.qrPayload));
    expect(JSON.parse(createdPending.badge.qrPayload).badge_id).toBe(createdPending.badge.id);
    expect(store.get("employees/emp-1")?.qr_status).toBe("PENDING");

    // 1b. Explicitly activate PENDING -> ACTIVE
    const activated = await BadgeAdminService.activateBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "act-pending-1",
      badgeId: createdPending.badge.id,
      body: { businessId: "biz-1" }
    });
    expect(activated.activated).toBe(true);
    expect(activated.badge.status).toBe("ACTIVE");
    expect(activated.badge.activatedBy).toBe("owner-1");
    expect(store.get("employees/emp-1")?.qr_status).toBe("ACTIVE");

    // 2. Scan active signed badge on POST /api/attendance/check-in -> 200 OK
    const { status, json } = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: activated.badge.id,
      qrSignature: activated.badge.signature,
      badgePayload: activated.badge.qrPayload,
      qrPayloadHash: activated.badge.qrPayloadHash,
      deviceDate: "2026-12-10",
      deviceTime: "08:30:00"
    });
    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.session?.employeeId).toBe("emp-1");
  });

  it("3. PENDING badge is strictly rejected with HTTP 403 BADGE_NOT_ACTIVE on backend and client scanner", async () => {
    const { adminDb } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const { badge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-pending-only",
      body: { employeeId: "emp-1", businessId: "biz-1", initialStatus: "PENDING" }
    });

    // Client scanner rejects PENDING badge
    const clientCheck = verifyScannedBadgeSecurity({
      emp: baseSeed()["employees/emp-1"] as any,
      activeBadge: badge,
      allEmployeeBadges: [badge],
      signature: badge.signature,
      payloadBusinessId: "biz-1",
      currentBusinessId: "biz-1",
      requireSignature: true
    });
    expect(clientCheck.valid).toBe(false);
    expect(clientCheck.reasonCode).toBe("BADGE_NOT_ACTIVE");

    // Backend check-in rejects PENDING badge with 403 BADGE_NOT_ACTIVE
    const { status, json } = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: badge.id,
      qrSignature: badge.signature,
      badgePayload: badge.qrPayload,
      deviceDate: "2026-12-10"
    });
    expect(status).toBe(403);
    expect(json.code).toBe("BADGE_NOT_ACTIVE");
  });

  it("4. REVOKED badge is rejected with 403 BADGE_NOT_ACTIVE and cannot be reactivated", async () => {
    const { adminDb, store } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const { badge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-active-rev",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });

    await BadgeAdminService.revokeBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "rev-badge-1",
      badgeId: badge.id,
      body: { businessId: "biz-1", reason: "Lost card" }
    });
    expect(store.get("employees/emp-1")?.qr_status).toBe("REVOKED");

    // Cannot check in with revoked badge
    const { status, json } = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: badge.id,
      qrSignature: badge.signature,
      badgePayload: badge.qrPayload,
      deviceDate: "2026-12-10"
    });
    expect(status).toBe(403);
    expect(json.code).toBe("BADGE_NOT_ACTIVE");

    // Cannot reactivate revoked badge
    await expect(
      BadgeAdminService.activateBadge({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "reactivate-revoked",
        badgeId: badge.id,
        body: { businessId: "biz-1" }
      })
    ).rejects.toMatchObject({ code: "BADGE_REVOKED_IMMUTABLE" });
  });

  it("5. Invalid cryptographic signature is rejected with 403 INVALID_BADGE_SIGNATURE", async () => {
    const { adminDb } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const { badge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-sig-test",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });
    const parsed = JSON.parse(badge.qrPayload);

    const { status, json } = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: badge.id,
      qrSignature: "sig_tampered_invalid",
      badgePayload: JSON.stringify({ ...parsed, signature: "sig_tampered_invalid" }),
      deviceDate: "2026-12-10"
    });
    expect(status).toBe(403);
    expect(json.code).toBe("INVALID_BADGE_SIGNATURE");
  });

  it("6. Tampered QR payload or mismatched qrPayloadHash is rejected with 403 INVALID_BADGE_HASH", async () => {
    const { adminDb } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const { badge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-hash-test",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });
    const parsed = JSON.parse(badge.qrPayload);

    // 6a. Payload modified (role tampered) even though signature still matches
    const tamperedPayload = JSON.stringify({ ...parsed, role: "OWNER" });
    const resTampered = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: badge.id,
      qrSignature: badge.signature,
      badgePayload: tamperedPayload,
      deviceDate: "2026-12-10"
    });
    expect(resTampered.status).toBe(403);
    expect(resTampered.json.code).toBe("INVALID_BADGE_HASH");

    // 6b. Wrong qrPayloadHash explicitly passed
    const resWrongHash = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: badge.id,
      qrSignature: badge.signature,
      badgePayload: badge.qrPayload,
      qrPayloadHash: "0000000000000000000000000000000000000000000000000000000000000000",
      deviceDate: "2026-12-10"
    });
    expect(resWrongHash.status).toBe(403);
    expect(resWrongHash.json.code).toBe("INVALID_BADGE_HASH");
  });

  it("7. Wrong employeeId in check-in request or badge payload is rejected with 403 FORGED_BADGE_PAYLOAD", async () => {
    const { adminDb } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const { badge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-emp-mismatch",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });

    const { status, json } = await postCheckIn({
      employeeId: "emp-2",
      businessId: "biz-1",
      method: "QR",
      badgeId: badge.id,
      qrSignature: badge.signature,
      badgePayload: badge.qrPayload,
      deviceDate: "2026-12-10"
    });
    expect(status).toBe(403);
    expect(json.code).toBe("FORGED_BADGE_PAYLOAD");
  });

  it("8. Wrong businessId in badge payload is rejected with 403 FORBIDDEN_TENANT_CLAIM", async () => {
    const { adminDb } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const { badge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-biz-mismatch",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });
    const parsed = JSON.parse(badge.qrPayload);

    const { status, json } = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: badge.id,
      qrSignature: badge.signature,
      badgePayload: JSON.stringify({ ...parsed, business_id: "biz-2" }),
      deviceDate: "2026-12-10"
    });
    expect(status).toBe(403);
    expect(json.code).toBe("FORBIDDEN_TENANT_CLAIM");
  });

  it("9. Inactive/disabled employee is refused on badge generation, badge activation, and check-in", async () => {
    const { adminDb, store } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    // 9a. Badge generation refused for inactive employee
    await expect(
      BadgeAdminService.generateOrGetBadge({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "gen-inactive-emp",
        body: { employeeId: "emp-inactive", businessId: "biz-1" }
      })
    ).rejects.toMatchObject({ code: "TARGET_EMPLOYEE_INACTIVE" });

    // 9b. Badge activation refused if employee became inactive after PENDING issuance
    const { badge: pendingForEmp1 } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-then-disable",
      body: { employeeId: "emp-1", businessId: "biz-1", initialStatus: "PENDING" }
    });
    store.set("employees/emp-1", { ...store.get("employees/emp-1"), status: "TERMINATED", isActive: false });

    await expect(
      BadgeAdminService.activateBadge({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "act-inactive-emp",
        badgeId: pendingForEmp1.id,
        body: { businessId: "biz-1" }
      })
    ).rejects.toMatchObject({ code: "TARGET_EMPLOYEE_INACTIVE" });

    // 9c. Check-in refused for inactive employee even with an active badge in DB
    store.set(`employee_badges/${pendingForEmp1.id}`, { ...pendingForEmp1, status: "ACTIVE" });
    const { status, json } = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: pendingForEmp1.id,
      qrSignature: pendingForEmp1.signature,
      badgePayload: pendingForEmp1.qrPayload,
      deviceDate: "2026-12-10"
    });
    expect(status).toBe(422);
    expect(json.code).toBe("TARGET_EMPLOYEE_INACTIVE");
  });

  it("10. Unauthorized roles (VENDEUR, POLYVALENT, TELLER, JUNIOR_TELLER, SENIOR_TELLER, EMPLOYEE, AUDITOR) are denied badge admin and third-party check-in", async () => {
    const { adminDb } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const { badge: pendingBadge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-rbac-target",
      body: { employeeId: "emp-1", businessId: "biz-1", initialStatus: "PENDING" }
    });

    const restrictedRoles = [
      "VENDEUR",
      "POLYVALENT",
      "TELLER",
      "JUNIOR_TELLER",
      "SENIOR_TELLER",
      "EMPLOYEE",
      "AUDITOR"
    ];

    for (const role of restrictedRoles) {
      const restrictedActor: AuthenticatedUser = {
        uid: `${role.toLowerCase()}-uid`,
        role,
        business_id: "biz-1",
        branch_id: "branch-a",
        isSuperAdmin: false
      };

      await expect(
        BadgeAdminService.generateOrGetBadge({
          adminDb,
          actor: restrictedActor,
          idempotencyKey: `gen-denied-${role}`,
          body: { employeeId: "emp-1", businessId: "biz-1" }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      await expect(
        BadgeAdminService.activateBadge({
          adminDb,
          actor: restrictedActor,
          idempotencyKey: `act-denied-${role}`,
          badgeId: pendingBadge.id,
          body: { businessId: "biz-1" }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      await expect(
        BadgeAdminService.revokeBadge({
          adminDb,
          actor: restrictedActor,
          idempotencyKey: `rev-denied-${role}`,
          badgeId: pendingBadge.id,
          body: { businessId: "biz-1" }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
    }

    // Activate badge properly, then test VENDEUR attempting third-party check-in for emp-1 -> 403
    const { badge: activeBadge } = await BadgeAdminService.activateBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "act-rbac-target",
      badgeId: pendingBadge.id,
      body: { businessId: "biz-1" }
    });

    mockAuthUserRef.current = {
      uid: "vendeur-1",
      email: "vendeur@finops.test",
      role: "VENDEUR",
      business_id: "biz-1",
      branch_id: "branch-a",
      isSuperAdmin: false
    };

    const { status } = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: activeBadge.id,
      qrSignature: activeBadge.signature,
      badgePayload: activeBadge.qrPayload,
      deviceDate: "2026-12-10"
    });
    expect(status).toBe(403);
  });

  it("11. Active badge from another tenant is strictly rejected with 403", async () => {
    const { adminDb } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const biz2Owner: AuthenticatedUser = {
      uid: "owner-biz-2",
      role: "OWNER",
      business_id: "biz-2",
      branch_id: "branch-x",
      isSuperAdmin: false
    };
    const { badge: foreignBadge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: biz2Owner,
      idempotencyKey: "gen-biz-2",
      body: { employeeId: "emp-other-biz", businessId: "biz-2" }
    });
    expect(foreignBadge.status).toBe("ACTIVE");

    // Attempt to use Tenant B's active badge inside Tenant A for emp-1
    const { status, json } = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: foreignBadge.id,
      qrSignature: foreignBadge.signature,
      deviceDate: "2026-12-10"
    });
    expect(status).toBe(403);
    expect(["CROSS_TENANT_ATTENDANCE_DENIED", "FORBIDDEN_TENANT_CLAIM"]).toContain(json.code);
  });

  it("12. Double scan / duplicate check-in on the same shift returns 409 ALREADY_CHECKED_IN", async () => {
    const { adminDb } = createInMemoryAdminDb(baseSeed());
    mockAdminState.db = adminDb;

    const { badge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-double-scan",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });

    const payload = {
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: badge.id,
      qrSignature: badge.signature,
      badgePayload: badge.qrPayload,
      deviceDate: "2026-12-10",
      deviceTime: "08:00:00"
    };

    const first = await postCheckIn(payload);
    expect(first.status).toBe(200);

    const second = await postCheckIn(payload);
    expect(second.status).toBe(409);
    expect(second.json.code).toBe("ALREADY_CHECKED_IN");
  });

  it("13. Badge replacement revokes old & legacy status-less badges; old badge fails with 403 BADGE_NOT_ACTIVE while new badge passes even with stale client badgeId", async () => {
    const seed = {
      ...baseSeed(),
      // Simulate legacy status-less badge created by old client code (root cause of production BADGE_NOT_ACTIVE!)
      "employee_badges/bdg_emp-1": {
        id: "bdg_emp-1",
        employeeId: "emp-1",
        business_id: "biz-1",
        branchId: "branch-a",
        role: "SENIOR_TELLER",
        issuedAt: "2026-01-01T00:00:00.000Z",
        signature: "HMAC::LEGACYUNSIGNED",
        qrPayload: JSON.stringify({
          employee_id: "emp-1",
          business_id: "biz-1",
          signature: "HMAC::LEGACYUNSIGNED"
        })
        // Deliberately NO `status` field!
      }
    };
    const { adminDb, store } = createInMemoryAdminDb(seed);
    mockAdminState.db = adminDb;

    // Verify scanning the legacy status-less badge fails with BADGE_NOT_ACTIVE
    const legacyScan = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: "bdg_emp-1",
      qrSignature: "HMAC::LEGACYUNSIGNED",
      badgePayload: seed["employee_badges/bdg_emp-1"].qrPayload,
      deviceDate: "2026-12-10"
    });
    expect(legacyScan.status).toBe(403);
    expect(legacyScan.json.code).toBe("BADGE_NOT_ACTIVE");

    // Generate official badge -> MUST revoke the legacy status-less badge automatically
    const firstIssued = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-clean-legacy",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });
    expect(store.get("employee_badges/bdg_emp-1")?.status).toBe("REVOKED");
    expect(firstIssued.badge.status).toBe("ACTIVE");

    // Rotate to a second badge -> firstIssued MUST become REVOKED
    const rotated = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "gen-rotate-2",
      body: { employeeId: "emp-1", businessId: "biz-1", forceRegenerate: true }
    });
    expect(store.get(`employee_badges/${firstIssued.badge.id}`)?.status).toBe("REVOKED");
    expect(rotated.badge.status).toBe("ACTIVE");

    // Scanning the OLD replaced badge MUST be refused with 403 BADGE_NOT_ACTIVE (even if client passes new badgeId!)
    const oldScan = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: rotated.badge.id,
      qrSignature: firstIssued.badge.signature,
      badgePayload: firstIssued.badge.qrPayload,
      deviceDate: "2026-12-10"
    });
    expect(oldScan.status).toBe(403);
    expect(oldScan.json.code).toBe("BADGE_NOT_ACTIVE");

    // Scanning the NEW active badge MUST succeed with 200 OK even if client cache passed stale old badgeId!
    const newScanWithStaleClientId = await postCheckIn({
      employeeId: "emp-1",
      businessId: "biz-1",
      method: "QR",
      badgeId: firstIssued.badge.id,
      qrSignature: rotated.badge.signature,
      badgePayload: rotated.badge.qrPayload,
      deviceDate: "2026-12-10",
      deviceTime: "09:00:00"
    });
    expect(newScanWithStaleClientId.status).toBe(200);
    expect(newScanWithStaleClientId.json.success).toBe(true);
  });

  it("BadgeRepository.activateBadge calls POST /api/staff/badges/:badgeId/activate with Bearer token", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        badge: {
          id: "bdg_pending_1",
          employeeId: "emp-1",
          business_id: "biz-1",
          status: "ACTIVE",
          signature: "sig_1",
          qrPayload: "{}"
        }
      })
    }));
    vi.stubGlobal("fetch", fetchMock);

    const activated = await BadgeRepository.activateBadge(
      "bdg_pending_1",
      { id: "owner-1", name: "Owner", role: "OWNER" },
      "biz-1"
    );
    expect(activated.status).toBe("ACTIVE");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/staff/badges/bdg_pending_1/activate",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: expect.objectContaining({
          Authorization: "Bearer mock-firebase-id-token",
          Accept: "application/json"
        })
      })
    );
  });
});
