import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { AddressInfo } from "net";

const {
  mockAdminStore,
  mockAuthTokens,
  mockVerifyIdToken
} = vi.hoisted(() => ({
  mockAdminStore: new Map<string, any>(),
  mockAuthTokens: new Map<string, any>(),
  mockVerifyIdToken: vi.fn()
}));

function buildDocSnapshot(docPath: string) {
  const data = mockAdminStore.get(docPath);
  const exists = data !== undefined;
  return {
    exists,
    id: docPath.split("/").pop(),
    data: () => (data ? structuredClone(data) : undefined)
  };
}

function queryStoreCollection(
  colName: string,
  filters: Array<{ field: string; op: string; value: any }>,
  limitCount?: number
) {
  const docs: any[] = [];
  for (const [k, v] of mockAdminStore.entries()) {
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
  const sliced = typeof limitCount === "number" ? docs.slice(0, limitCount) : docs;
  return {
    empty: sliced.length === 0,
    size: sliced.length,
    docs: sliced
  };
}

function createAdminCollectionRef(
  colPath: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  limitCount?: number
): any {
  return {
    where: (field: string, op: string, value: any) =>
      createAdminCollectionRef(colPath, [...filters, { field, op, value }], limitCount),
    limit: (n: number) => createAdminCollectionRef(colPath, filters, n),
    orderBy: () => createAdminCollectionRef(colPath, filters, limitCount),
    get: async () => queryStoreCollection(colPath, filters, limitCount),
    add: async (data: any) => {
      const id = `auto_${Math.random().toString(36).slice(2, 10)}`;
      mockAdminStore.set(`${colPath}/${id}`, structuredClone(data));
      return { id, path: `${colPath}/${id}` };
    },
    doc: (docId?: string) => {
      const id = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
      const fullPath = `${colPath}/${id}`;
      return {
        id,
        path: fullPath,
        collection: (subCol: string) => createAdminCollectionRef(`${fullPath}/${subCol}`),
        get: async () => buildDocSnapshot(fullPath),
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

function makeAdminDb() {
  return {
    doc: (docPath: string) => ({
      path: docPath,
      id: docPath.split("/").pop(),
      get: async () => buildDocSnapshot(docPath),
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
      const snapFromStaged = (docPath: string) => {
        const data = staged.get(docPath);
        const exists = data !== undefined;
        return {
          exists,
          id: docPath.split("/").pop(),
          data: () => (data ? structuredClone(data) : undefined)
        };
      };
      const ops: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => {
          if (typeof ref.path === "string") {
            return snapFromStaged(ref.path);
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
    getAdminApp: () => ({ name: "test-admin-app" }),
    getAdminFirestore: () => adminDb,
    getAdminAuth: () => ({
      verifyIdToken: mockVerifyIdToken
    })
  };
});

import { createApp } from "../../../../server";
import {
  AUTH_SESSIONS_COLLECTION,
  SESSION_IDLE_TTL_MS,
  UNIQUE_SESSION_COOKIE_NAME,
  generateOpaqueCookieSecret,
  hashSessionToken
} from "../../../domains/security/UniqueSessionService";

describe("GATE TILL-02A — Backend Security Remediation (P0-1 Safe RBAC & P0-4 GET FTDS)", () => {
  let server: any;
  let baseUrl: string;
  const mockSessionSecrets = new Map<string, string>();

  const BIZ_ALPHA = "biz_till02a_alpha";
  const BIZ_BETA = "biz_till02a_beta";
  const TEST_HMAC = "test_forensic_hmac_secret_v2_32_chars_min_till02a";

  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC;
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "report";
  });

  function seedSession(
    uid: string,
    businessId: string | null,
    status: "ACTIVE" | "REVOKED" | "EXPIRED" = "ACTIVE"
  ): string {
    const secret = generateOpaqueCookieSecret();
    const nowMs = Date.now();
    const expiresAtMs =
      status === "EXPIRED" ? nowMs - 60_000 : nowMs + SESSION_IDLE_TTL_MS;
    mockSessionSecrets.set(uid, secret);
    mockAdminStore.set(`${AUTH_SESSIONS_COLLECTION}/${uid}`, {
      uid,
      sessionId: `asid_${uid}`,
      sessionTokenHash: hashSessionToken(secret),
      status,
      deviceId: "test_device",
      activeBusinessId: businessId,
      createdAt: new Date(nowMs - 10_000).toISOString(),
      lastSeenAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      createdAtMs: nowMs - 10_000,
      lastSeenAtMs: nowMs,
      expiresAtMs,
      version: 1
    });
    return secret;
  }

  function seedActor(params: {
    uid: string;
    role: string;
    businessId: string;
    branchId?: string;
    operationalProfile?: string;
    status?: string;
    name?: string;
  }) {
    const email = `${params.uid}@till02a.test`;
    const userDoc: Record<string, any> = {
      uid: params.uid,
      email,
      displayName: params.name || params.uid,
      role: params.role,
      business_id: params.businessId,
      businessId: params.businessId,
      status: params.status || "ACTIVE",
      ...(params.branchId ? { branch_id: params.branchId, branchId: params.branchId } : {}),
      ...(params.operationalProfile ? { operational_profile: params.operationalProfile } : {})
    };
    mockAdminStore.set(`users/${params.uid}`, userDoc);
    mockAdminStore.set(`employees/${params.uid}`, {
      id: params.uid,
      firebase_uid: params.uid,
      uid: params.uid,
      name: params.name || `Emp ${params.uid}`,
      email,
      role: params.role,
      business_id: params.businessId,
      businessId: params.businessId,
      status: params.status || "ACTIVE",
      ...(params.branchId ? { branch_id: params.branchId, branchId: params.branchId } : {}),
      ...(params.operationalProfile ? { operational_profile: params.operationalProfile } : {})
    });
    mockAuthTokens.set(`tok_${params.uid}`, {
      uid: params.uid,
      email,
      email_verified: true,
      role: params.role,
      business_id: params.businessId,
      ...(params.branchId ? { branch_id: params.branchId } : {})
    });
    seedSession(params.uid, params.businessId, "ACTIVE");
  }

  async function reqJson(
    method: "GET" | "POST",
    endpoint: string,
    token: string,
    opts?: {
      body?: Record<string, any>;
      includeSessionCookie?: boolean;
      sessionCookie?: string;
      idempotencyKey?: string;
    }
  ) {
    const uid = mockAuthTokens.get(token)?.uid;
    const cookieSecret =
      opts?.includeSessionCookie === false
        ? undefined
        : opts?.sessionCookie ?? (uid ? mockSessionSecrets.get(uid) : undefined);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    };
    if (cookieSecret) {
      headers.Cookie = `${UNIQUE_SESSION_COOKIE_NAME}=${cookieSecret}`;
    }
    if (opts?.idempotencyKey) {
      headers["x-idempotency-key"] = opts.idempotencyKey;
    }
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: method === "POST" ? JSON.stringify(opts?.body || {}) : undefined
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  beforeEach(async () => {
    mockAdminStore.clear();
    mockAuthTokens.clear();
    mockSessionSecrets.clear();
    vi.clearAllMocks();

    mockAdminStore.set(`businesses/${BIZ_ALPHA}`, {
      id: BIZ_ALPHA,
      name: "Alpha Corp",
      status: "ACTIVE",
      ownerId: "owner_alpha",
      subscription: {
        plan: "ENTERPRISE",
        status: "ACTIVE",
        modules: { cashManagement: true, accounting: true, bi: true }
      }
    });
    mockAdminStore.set(`businesses/${BIZ_BETA}`, {
      id: BIZ_BETA,
      name: "Beta Corp",
      status: "ACTIVE",
      ownerId: "owner_beta",
      subscription: {
        plan: "ENTERPRISE",
        status: "ACTIVE",
        modules: { cashManagement: true }
      }
    });

    seedActor({ uid: "owner_alpha", role: "OWNER", businessId: BIZ_ALPHA, branchId: "br_1" });
    seedActor({ uid: "admin_alpha", role: "ADMIN", businessId: BIZ_ALPHA, branchId: "br_1" });
    seedActor({ uid: "mgr_br1", role: "MANAGER", businessId: BIZ_ALPHA, branchId: "br_1", name: "Manager BR1" });
    seedActor({ uid: "mgr_br2", role: "MANAGER", businessId: BIZ_ALPHA, branchId: "br_2", name: "Manager BR2" });
    seedActor({ uid: "mgr_inactive", role: "MANAGER", businessId: BIZ_ALPHA, branchId: "br_1", status: "SUSPENDED" });
    seedActor({ uid: "mgr_beta", role: "MANAGER", businessId: BIZ_BETA, branchId: "br_1" });
    seedActor({ uid: "ht_br1", role: "HEAD_TELLER", businessId: BIZ_ALPHA, branchId: "br_1", operationalProfile: "teller" });
    seedActor({ uid: "mht_alpha", role: "MASTER_HEAD_TELLER", businessId: BIZ_ALPHA, branchId: "br_1", operationalProfile: "teller" });
    seedActor({ uid: "auditor_alpha", role: "AUDITOR", businessId: BIZ_ALPHA, branchId: "br_1" });

    mockAdminStore.set("cash_tills/till_1", {
      id: "till_1",
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      name: "Guichet HTG 1",
      type: "TILL",
      currency: "HTG",
      linked_account_code: "1010",
      balance_cents: 50000,
      status: "CLOSED"
    });

    mockAdminStore.set("branch_safes/safe_1", {
      id: "safe_1",
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      name: "Coffre Principal BR1",
      type: "SAFE",
      safe_level: "MAIN_SAFE",
      currency: "HTG",
      linked_account_code: "1015",
      balance_cents: 200000,
      status: "ACTIVE"
    });

    mockVerifyIdToken.mockImplementation(async (token: string) => {
      const claim = mockAuthTokens.get(token);
      if (!claim) throw new Error("Invalid token");
      return claim;
    });

    const app = await createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // -------------------------------------------------------------------------
  // P0-1 — SAFE_ADMIN_ROLES RBAC & Server Validation
  // -------------------------------------------------------------------------
  it("1 & 2: denies HEAD_TELLER and MASTER_HEAD_TELLER (403) on safe creation, update, and suspension", async () => {
    for (const tok of ["tok_ht_br1", "tok_mht_alpha", "tok_auditor_alpha"]) {
      const createRes = await reqJson("POST", "/api/cash/safes", tok, {
        idempotencyKey: `ik_create_${tok}`,
        body: { id: `safe_new_${tok}`, branch_id: "br_1", name: "Illegal Safe", currency: "HTG" }
      });
      expect(createRes.status, `create by ${tok}`).toBe(403);
      expect(createRes.json.code).toBe("FORBIDDEN_ROLE");
      expect(mockAdminStore.get(`branch_safes/safe_new_${tok}`)).toBeUndefined();

      const lockRes = await reqJson("POST", "/api/cash/safes", tok, {
        idempotencyKey: `ik_lock_${tok}`,
        body: { id: "safe_1", branch_id: "br_1", status: "LOCKED", currency: "HTG" }
      });
      expect(lockRes.status, `lock by ${tok}`).toBe(403);
      expect(lockRes.json.code).toBe("FORBIDDEN_ROLE");
      expect(mockAdminStore.get("branch_safes/safe_1")?.status).toBe("ACTIVE");
    }
  });

  it("3: preserves OWNER, ADMIN, and branch-scoped MANAGER safe administration rights", async () => {
    // OWNER can create safe in br_2
    const ownerRes = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_owner_safe_br2",
      body: { id: "safe_br2_owner", branch_id: "br_2", name: "Coffre BR2 Owner", currency: "HTG" }
    });
    expect(ownerRes.status).toBe(201);
    expect(ownerRes.json.safe.branch_id).toBe("br_2");

    // ADMIN can create safe in br_2
    const adminRes = await reqJson("POST", "/api/cash/safes", "tok_admin_alpha", {
      idempotencyKey: "ik_admin_safe_br2",
      body: { id: "safe_br2_admin", branch_id: "br_2", name: "Coffre BR2 Admin", currency: "USD" }
    });
    expect(adminRes.status).toBe(201);

    // MANAGER in br_1 can edit safe_1 in br_1
    const mgrOk = await reqJson("POST", "/api/cash/safes", "tok_mgr_br1", {
      idempotencyKey: "ik_mgr_br1_ok",
      body: { id: "safe_1", branch_id: "br_1", name: "Coffre BR1 Mis à jour", currency: "HTG" }
    });
    expect(mgrOk.status).toBe(201);
    expect(mgrOk.json.safe.name).toBe("Coffre BR1 Mis à jour");

    // MANAGER in br_1 is denied on safe in br_2
    const mgrCrossBranch = await reqJson("POST", "/api/cash/safes", "tok_mgr_br1", {
      idempotencyKey: "ik_mgr_br1_xbr",
      body: { id: "safe_br2_owner", branch_id: "br_2", name: "Hack BR2", currency: "HTG" }
    });
    expect(mgrCrossBranch.status).toBe(403);
    expect(mgrCrossBranch.json.code).toBe("FORBIDDEN_BRANCH_ACCESS");
  });

  it("4: validates manager_id server-side (tenant, branch, active, exists) and derives manager_name", async () => {
    // Missing employee -> 404
    const missing = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_mgr_missing",
      body: { id: "safe_1", branch_id: "br_1", manager_id: "ghost_emp", currency: "HTG" }
    });
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe("SAFE_MANAGER_NOT_FOUND");

    // Cross-tenant manager -> 403
    const crossTenant = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_mgr_xt",
      body: { id: "safe_1", branch_id: "br_1", manager_id: "mgr_beta", currency: "HTG" }
    });
    expect(crossTenant.status).toBe(403);
    expect(crossTenant.json.code).toBe("FORBIDDEN_TENANT_ACCESS");

    // Cross-branch manager -> 403
    const crossBranch = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_mgr_xbr",
      body: { id: "safe_1", branch_id: "br_1", manager_id: "mgr_br2", currency: "HTG" }
    });
    expect(crossBranch.status).toBe(403);
    expect(crossBranch.json.code).toBe("FORBIDDEN_BRANCH_ACCESS");

    // Inactive manager -> 409
    const inactive = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_mgr_inactive",
      body: { id: "safe_1", branch_id: "br_1", manager_id: "mgr_inactive", currency: "HTG" }
    });
    expect(inactive.status).toBe(409);
    expect(inactive.json.code).toBe("SAFE_MANAGER_INACTIVE");

    // Valid manager_id derives manager_name from server record (ignores spoofed manager_name)
    const valid = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_mgr_ok",
      body: {
        id: "safe_1",
        branch_id: "br_1",
        manager_id: "mgr_br1",
        manager_name: "Spoofed Name",
        currency: "HTG"
      }
    });
    expect(valid.status).toBe(201);
    expect(valid.json.safe.manager_id).toBe("mgr_br1");
    expect(valid.json.safe.manager_name).toBe("Manager BR1");
  });

  it("5: blocks locking/suspending a safe with active pending or refused transfers, allows when only terminal", async () => {
    mockAdminStore.set("internal_transfers/trf_pending_1", {
      id: "trf_pending_1",
      business_id: BIZ_ALPHA,
      source_type: "SAFE",
      source_id: "safe_1",
      destination_type: "TILL",
      destination_id: "till_1",
      status: "PENDING_RECEIPT",
      amount_cents: 10000,
      currency: "HTG"
    });

    const suspendBlocked = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_suspend_blocked",
      body: { id: "safe_1", branch_id: "br_1", status: "SUSPENDED", currency: "HTG" }
    });
    expect(suspendBlocked.status).toBe(409);
    expect(suspendBlocked.json.code).toBe("SAFE_PENDING_TRANSFERS_BLOCKADE");
    expect(mockAdminStore.get("branch_safes/safe_1")?.status).toBe("ACTIVE");

    const lockBlocked = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_lock_blocked",
      body: { id: "safe_1", branch_id: "br_1", status: "LOCKED", currency: "HTG" }
    });
    expect(lockBlocked.status).toBe(409);
    expect(lockBlocked.json.code).toBe("SAFE_PENDING_TRANSFERS_BLOCKADE");

    // Incoming transfer refused receipt also blocks suspension
    mockAdminStore.set("internal_transfers/trf_pending_1", {
      ...mockAdminStore.get("internal_transfers/trf_pending_1"),
      source_type: "TILL",
      source_id: "till_1",
      destination_type: "SAFE",
      destination_id: "safe_1",
      status: "EXECUTED",
      receipt_status: "REFUSED"
    });
    const refusedBlocked = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_refused_blocked",
      body: { id: "safe_1", branch_id: "br_1", status: "LOCKED", currency: "HTG" }
    });
    expect(refusedBlocked.status).toBe(409);
    expect(refusedBlocked.json.code).toBe("SAFE_PENDING_TRANSFERS_BLOCKADE");

    // Once terminal & resolved, locking succeeds
    mockAdminStore.set("internal_transfers/trf_pending_1", {
      ...mockAdminStore.get("internal_transfers/trf_pending_1"),
      status: "EXECUTED",
      receipt_status: "CONFIRMED"
    });
    const lockAllowed = await reqJson("POST", "/api/cash/safes", "tok_owner_alpha", {
      idempotencyKey: "ik_lock_ok",
      body: { id: "safe_1", branch_id: "br_1", status: "LOCKED", currency: "HTG" }
    });
    expect(lockAllowed.status).toBe(201);
    expect(lockAllowed.json.safe.status).toBe("LOCKED");
  });

  // -------------------------------------------------------------------------
  // P0-4 — FTDS Session Protection on 3 Cash GET Routes
  // -------------------------------------------------------------------------
  it("6, 7 & 8: enforces requireActiveUniqueSession on all 3 till GET routes while allowing legitimate consultation without device cookie", async () => {
    const getEndpoints = [
      "/api/cash/tills/till_1/balance",
      "/api/cash/tills/till_1/statement",
      "/api/cash/tills/till_1/operational-context"
    ];

    // 6. Missing FTDS session cookie -> 401 SESSION_REQUIRED
    for (const ep of getEndpoints) {
      const noSess = await reqJson("GET", ep, "tok_owner_alpha", {
        includeSessionCookie: false
      });
      expect(noSess.status, `missing session on ${ep}`).toBe(401);
      expect(noSess.json.code).toBe("SESSION_REQUIRED");
    }

    // 7a. Mismatched/invalid cookie -> 401 SESSION_INVALID
    for (const ep of getEndpoints) {
      const invalidSess = await reqJson("GET", ep, "tok_owner_alpha", {
        sessionCookie: "ftds_invalid_cookie_value"
      });
      expect(invalidSess.status, `invalid session on ${ep}`).toBe(401);
      expect(invalidSess.json.code).toBe("SESSION_INVALID");
    }

    // 7b. Revoked session -> 401 SESSION_REVOKED
    seedSession("owner_alpha", BIZ_ALPHA, "REVOKED");
    for (const ep of getEndpoints) {
      const revokedSess = await reqJson("GET", ep, "tok_owner_alpha");
      expect(revokedSess.status, `revoked session on ${ep}`).toBe(401);
      expect(revokedSess.json.code).toBe("SESSION_REVOKED");
    }

    // 7c. Expired session -> 401 SESSION_EXPIRED
    seedSession("owner_alpha", BIZ_ALPHA, "EXPIRED");
    for (const ep of getEndpoints) {
      const expiredSess = await reqJson("GET", ep, "tok_owner_alpha");
      expect(expiredSess.status, `expired session on ${ep}`).toBe(401);
      expect(expiredSess.json.code).toBe("SESSION_EXPIRED");
    }

    // 8. Authorized consultation with ACTIVE session (no device cookie required) -> 200
    seedSession("owner_alpha", BIZ_ALPHA, "ACTIVE");
    for (const ep of getEndpoints) {
      const okRes = await reqJson("GET", ep, "tok_owner_alpha");
      expect(okRes.status, `active session on ${ep}`).toBe(200);
      expect(okRes.json.success).toBe(true);
    }
  });

  // -------------------------------------------------------------------------
  // Non-regression — Internal Transfer Approval Policy Unchanged
  // -------------------------------------------------------------------------
  it("9: keeps HEAD_TELLER and MASTER_HEAD_TELLER blocked (403) from approving or rejecting internal transfers", async () => {
    mockAdminStore.set("internal_transfers/trf_approval_1", {
      id: "trf_approval_1",
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      source_type: "SAFE",
      source_id: "safe_1",
      destination_type: "TILL",
      destination_id: "till_1",
      status: "PENDING_APPROVAL",
      initiator_id: "owner_alpha",
      amount_cents: 5000,
      currency: "HTG"
    });

    for (const tok of ["tok_ht_br1", "tok_mht_alpha"]) {
      const approveRes = await reqJson("POST", "/api/transfers/internal/trf_approval_1/approve", tok, {
        body: { businessId: BIZ_ALPHA }
      });
      expect(approveRes.status, `approve by ${tok}`).toBe(403);
      expect(["FORBIDDEN_ROLE", "FORBIDDEN_OPERATIONAL_PROFILE"]).toContain(approveRes.json.error);

      const rejectRes = await reqJson("POST", "/api/transfers/internal/trf_approval_1/reject", tok, {
        body: { businessId: BIZ_ALPHA, rejectionReason: "Unauthorized teller attempt" }
      });
      expect(rejectRes.status, `reject by ${tok}`).toBe(403);
      expect(["FORBIDDEN_ROLE", "FORBIDDEN_OPERATIONAL_PROFILE"]).toContain(rejectRes.json.error);
    }
  });
});
