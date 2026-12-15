import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BadgeAdminService, computeBadgeHmacSignature } from "../../../domains/staff/services/BadgeAdminService";
import { BadgeRepository } from "../../../repositories/BadgeRepository";
import { verifyScannedBadgeSecurity } from "../../../domains/attendance/clientActorResolver";
import { ServerAttendanceService } from "../../../domains/attendance/ServerAttendanceService";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

const { mockGetIdToken } = vi.hoisted(() => ({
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

function createMockAdminDb(seed: Record<string, Record<string, any>> = {}) {
  const store = new Map<string, Record<string, any>>();
  Object.entries(seed).forEach(([k, v]) => store.set(k, JSON.parse(JSON.stringify(v))));

  const makeQuery = (colName: string, filters: Array<{ field: string; value: any }> = []) => ({
    where(field: string, _op: string, value: any) {
      return makeQuery(colName, [...filters, { field, value }]);
    },
    async get() {
      const docs: Array<{ id: string; exists: boolean; data: () => any }> = [];
      for (const [path, data] of store.entries()) {
        if (!path.startsWith(`${colName}/`)) continue;
        const docId = path.slice(colName.length + 1);
        const matches = filters.every((f) => data[f.field] === f.value);
        if (matches) {
          docs.push({
            id: docId,
            exists: true,
            data: () => JSON.parse(JSON.stringify(data))
          });
        }
      }
      return { docs, empty: docs.length === 0 };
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
                data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined)
              };
            }
          };
        },
        where(field: string, op: string, value: any) {
          return makeQuery(colName, [{ field, value }]);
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
  role: "OWNER",
  business_id: "biz-1",
  branch_id: "branch-a",
  isSuperAdmin: false
};

const defaultSeed = {
  "employees/emp-1": {
    id: "emp-1",
    name: "Jean Marc",
    business_id: "biz-1",
    branchId: "branch-a",
    departmentId: "dep-1",
    role: "SENIOR_TELLER",
    status: "ACTIVE"
  },
  "employees/emp-other-biz": {
    id: "emp-other-biz",
    name: "Other Tenant",
    business_id: "biz-2",
    branchId: "branch-x",
    role: "EMPLOYEE",
    status: "ACTIVE"
  }
};

describe("BADGE-01..05 — Employee Badge Lifecycle & Scanner Compatibility", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "test-secret-key-for-hmac-v2-at-least-32-chars";
    process.env.BADGE_HMAC_SECRET = "a3f5c9e1b2d40618293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f91";
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("issues a persisted badge, reuses it when active, and rotates atomically on forceRegenerate", async () => {
    const { adminDb, store } = createMockAdminDb(defaultSeed);

    const first = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "bdg-1",
      body: { employeeId: "emp-1", businessId: "biz-1", type: "QR" }
    });
    expect(first.reused).toBe(false);
    expect(first.badge.status).toBe("ACTIVE");
    expect(first.badge.employeeId).toBe("emp-1");

    const parsed = JSON.parse(first.badge.qrPayload);
    expect(parsed).toMatchObject({
      employee_id: "emp-1",
      business_id: "biz-1",
      branch_id: "branch-a",
      role: "SENIOR_TELLER",
      signature: first.badge.signature
    });

    // Calling again without forceRegenerate returns the exact same active badge
    const reused = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "bdg-2",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });
    expect(reused.reused).toBe(true);
    expect(reused.badge.id).toBe(first.badge.id);

    // Force regeneration revokes the old badge and guarantees only 1 ACTIVE badge
    const rotated = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "bdg-3",
      body: { employeeId: "emp-1", businessId: "biz-1", forceRegenerate: true }
    });
    expect(rotated.reused).toBe(false);
    expect(rotated.badge.id).not.toBe(first.badge.id);

    const oldDoc = store.get(`employee_badges/${first.badge.id}`);
    const newDoc = store.get(`employee_badges/${rotated.badge.id}`);
    expect(oldDoc?.status).toBe("REVOKED");
    expect(newDoc?.status).toBe("ACTIVE");

    const activeCount = Array.from(store.entries()).filter(
      ([k, v]) => k.startsWith("employee_badges/") && v.employeeId === "emp-1" && v.status === "ACTIVE"
    ).length;
    expect(activeCount).toBe(1);
  });

  it("validates generated QR payload end-to-end with verifyScannedBadgeSecurity and ServerAttendanceService", async () => {
    const { adminDb, store } = createMockAdminDb(defaultSeed);
    const { badge } = await BadgeAdminService.generateOrGetBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "bdg-scan-1",
      body: { employeeId: "emp-1", businessId: "biz-1" }
    });

    const emp: any = { ...defaultSeed["employees/emp-1"] };
    const parsed = JSON.parse(badge.qrPayload);

    // 1. Client scanner security verification passes
    const clientSec = verifyScannedBadgeSecurity({
      emp,
      activeBadge: badge,
      allEmployeeBadges: [badge],
      signature: parsed.signature,
      payloadBusinessId: parsed.business_id,
      currentBusinessId: "biz-1",
      requireSignature: true
    });
    expect(clientSec.valid).toBe(true);

    // 2. Backend ServerAttendanceService verification passes
    await expect(
      ServerAttendanceService.verifyBadgeIfProvided(adminDb, "biz-1", "emp-1", {
        method: "QR",
        badgeId: badge.id,
        qrSignature: parsed.signature,
        badgePayload: badge.qrPayload
      })
    ).resolves.toBeUndefined();

    // 3. Forged signature is rejected
    await expect(
      ServerAttendanceService.verifyBadgeIfProvided(adminDb, "biz-1", "emp-1", {
        method: "QR",
        badgeId: badge.id,
        qrSignature: "forged_sig",
        badgePayload: JSON.stringify({ ...parsed, signature: "forged_sig" })
      })
    ).rejects.toMatchObject({ code: "INVALID_BADGE_SIGNATURE" });

    // 4. Revoked badge is rejected immediately
    await BadgeAdminService.revokeBadge({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "bdg-rev-1",
      badgeId: badge.id,
      body: { businessId: "biz-1", reason: "Lost badge" }
    });
    await expect(
      ServerAttendanceService.verifyBadgeIfProvided(adminDb, "biz-1", "emp-1", {
        method: "QR",
        badgeId: badge.id,
        qrSignature: parsed.signature,
        badgePayload: badge.qrPayload
      })
    ).rejects.toMatchObject({ code: "BADGE_NOT_ACTIVE" });

    // 5. Expired badge is rejected
    const expiredId = "bdg_expired";
    const expiredSignature = computeBadgeHmacSignature({
      badgeId: expiredId,
      employeeId: badge.employeeId,
      businessId: badge.business_id,
      branchId: String(badge.branchId || "BRANCH_DEFAULT"),
      role: String(badge.role || "EMPLOYEE"),
      nonce: String((badge as any).nonce),
      issuedAt: badge.issuedAt
    });
    const expiredQrPayload = JSON.stringify({
      ...parsed,
      badge_id: expiredId,
      signature: expiredSignature
    });
    store.set(`employee_badges/${expiredId}`, {
      ...badge,
      id: expiredId,
      signature: expiredSignature,
      qrPayload: expiredQrPayload,
      status: "ACTIVE",
      expiresAt: "2020-01-01T00:00:00.000Z"
    });
    await expect(
      ServerAttendanceService.verifyBadgeIfProvided(adminDb, "biz-1", "emp-1", {
        method: "QR",
        badgeId: expiredId,
        qrSignature: expiredSignature,
        badgePayload: expiredQrPayload
      })
    ).rejects.toMatchObject({ code: "BADGE_EXPIRED" });
  });

  it("enforces RBAC, tenant isolation, and branch scope on badge operations", async () => {
    const { adminDb } = createMockAdminDb(defaultSeed);

    // AUDITOR denied
    await expect(
      BadgeAdminService.generateOrGetBadge({
        adminDb,
        actor: { uid: "aud-1", role: "AUDITOR", business_id: "biz-1", isSuperAdmin: false },
        idempotencyKey: "bdg-aud",
        body: { employeeId: "emp-1", businessId: "biz-1" }
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

    // Cross-tenant employee denied
    await expect(
      BadgeAdminService.generateOrGetBadge({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "bdg-tenant",
        body: { employeeId: "emp-other-biz", businessId: "biz-1" }
      })
    ).rejects.toMatchObject({ code: "TENANT_ISOLATION_VIOLATION" });

    // Manager from branch-b denied for branch-a employee
    await expect(
      BadgeAdminService.generateOrGetBadge({
        adminDb,
        actor: {
          uid: "mgr-b",
          role: "MANAGER",
          business_id: "biz-1",
          branch_id: "branch-b",
          isSuperAdmin: false
        },
        idempotencyKey: "bdg-mgr-b",
        body: { employeeId: "emp-1", businessId: "biz-1", branchId: "branch-a" }
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });
  });

  it("BadgeRepository.generateBadge and revokeBadge delegate to backend API with Bearer token", async () => {
    const mockBadge = {
      id: "bdg_api_1",
      employeeId: "emp-1",
      business_id: "biz-1",
      branchId: "branch-a",
      departmentId: "dep-1",
      role: "SENIOR_TELLER",
      issuedAt: "2026-12-08T00:00:00.000Z",
      signature: "sig_api_1",
      qrPayload: JSON.stringify({
        employee_id: "emp-1",
        business_id: "biz-1",
        branch_id: "branch-a",
        role: "SENIOR_TELLER",
        signature: "sig_api_1"
      }),
      type: "QR",
      tokenHash: "sig_api_1",
      status: "ACTIVE",
      createdAt: "2026-12-08T00:00:00.000Z",
      expiresAt: "2027-12-08T00:00:00.000Z",
      generatedBy: "owner-1",
      lastUsedAt: null,
      securityVersion: 1
    };

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 201,
      json: async () => ({ success: true, badge: mockBadge })
    }));
    vi.stubGlobal("fetch", fetchMock);

    const badge = await BadgeRepository.generateBadge({
      employeeId: "emp-1",
      businessId: "biz-1",
      branchId: "branch-a",
      departmentId: "dep-1",
      role: "SENIOR_TELLER",
      type: "QR",
      actor: { id: "owner-1", name: "Owner", role: "OWNER" }
    });
    expect(badge.id).toBe("bdg_api_1");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/staff/badges/generate",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer mock-firebase-id-token"
        })
      })
    );

    await BadgeRepository.revokeBadge("bdg_api_1", { id: "owner-1", name: "Owner", role: "OWNER" }, "biz-1");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/staff/badges/bdg_api_1/revoke",
      expect.objectContaining({ method: "POST" })
    );
  });
});
