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

function buildDocSnapshot(store: Map<string, any>, docPath: string) {
  const data = store.get(docPath);
  const exists = data !== undefined;
  return {
    exists,
    id: docPath.split("/").pop(),
    data: () => (data ? structuredClone(data) : undefined)
  };
}

function queryStoreCollection(
  store: Map<string, any>,
  colName: string,
  filters: Array<{ field: string; op: string; value: any }>,
  limitCount?: number
) {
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
  limitCount?: number,
  targetStore?: Map<string, any>
): any {
  const activeStore = targetStore || mockAdminStore;
  return {
    where: (field: string, op: string, value: any) =>
      createAdminCollectionRef(colPath, [...filters, { field, op, value }], limitCount, activeStore),
    limit: (n: number) => createAdminCollectionRef(colPath, filters, n, activeStore),
    orderBy: () => createAdminCollectionRef(colPath, filters, limitCount, activeStore),
    get: async () => queryStoreCollection(activeStore, colPath, filters, limitCount),
    add: async (data: any) => {
      const id = `auto_${Math.random().toString(36).slice(2, 10)}`;
      activeStore.set(`${colPath}/${id}`, structuredClone(data));
      return { id, path: `${colPath}/${id}` };
    },
    doc: (docId?: string) => {
      const id = docId || `auto_${Math.random().toString(36).slice(2, 10)}`;
      const fullPath = `${colPath}/${id}`;
      return {
        id,
        path: fullPath,
        collection: (subCol: string) => createAdminCollectionRef(`${fullPath}/${subCol}`, [], undefined, activeStore),
        get: async () => buildDocSnapshot(activeStore, fullPath),
        set: async (data: any, opts?: { merge?: boolean }) => {
          if (opts?.merge) {
            const cur = activeStore.get(fullPath) || {};
            activeStore.set(fullPath, { ...cur, ...structuredClone(data) });
          } else {
            activeStore.set(fullPath, structuredClone(data));
          }
        },
        update: async (data: any) => {
          const cur = activeStore.get(fullPath) || {};
          activeStore.set(fullPath, { ...cur, ...structuredClone(data) });
        },
        delete: async () => {
          activeStore.delete(fullPath);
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

describe("GATE TILL-02B — Atomic TTS Remittance on Till Closure (P0-2)", () => {
  let server: any;
  let baseUrl: string;
  const mockSessionSecrets = new Map<string, string>();

  const BIZ_ALPHA = "biz_till02b_alpha";
  const BIZ_BETA = "biz_till02b_beta";
  const TEST_HMAC = "test_forensic_hmac_secret_v2_32_chars_min_till02b";

  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC;
    process.env.FTDS_TRUSTED_DEVICE_ENFORCEMENT = "report";
  });

  function seedSession(uid: string, businessId: string): string {
    const secret = generateOpaqueCookieSecret();
    const nowMs = Date.now();
    mockSessionSecrets.set(uid, secret);
    mockAdminStore.set(`${AUTH_SESSIONS_COLLECTION}/${uid}`, {
      uid,
      sessionId: `asid_${uid}`,
      sessionTokenHash: hashSessionToken(secret),
      status: "ACTIVE",
      deviceId: "test_device",
      activeBusinessId: businessId,
      createdAt: new Date(nowMs - 10_000).toISOString(),
      lastSeenAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + SESSION_IDLE_TTL_MS).toISOString(),
      createdAtMs: nowMs - 10_000,
      lastSeenAtMs: nowMs,
      expiresAtMs: nowMs + SESSION_IDLE_TTL_MS,
      version: 1
    });
    return secret;
  }

  function seedActor(params: {
    uid: string;
    role: string;
    businessId: string;
    branchId: string;
    operationalProfile?: string;
    name?: string;
  }) {
    const email = `${params.uid}@till02b.test`;
    mockAdminStore.set(`users/${params.uid}`, {
      uid: params.uid,
      email,
      displayName: params.name || params.uid,
      role: params.role,
      business_id: params.businessId,
      businessId: params.businessId,
      branch_id: params.branchId,
      branchId: params.branchId,
      status: "ACTIVE",
      ...(params.operationalProfile ? { operational_profile: params.operationalProfile } : {})
    });
    mockAdminStore.set(`employees/${params.uid}`, {
      id: params.uid,
      firebase_uid: params.uid,
      uid: params.uid,
      name: params.name || `Emp ${params.uid}`,
      email,
      role: params.role,
      business_id: params.businessId,
      businessId: params.businessId,
      branch_id: params.branchId,
      branchId: params.branchId,
      status: "ACTIVE",
      ...(params.operationalProfile ? { operational_profile: params.operationalProfile } : {})
    });
    mockAuthTokens.set(`tok_${params.uid}`, {
      uid: params.uid,
      email,
      email_verified: true,
      role: params.role,
      business_id: params.businessId,
      branch_id: params.branchId
    });
    seedSession(params.uid, params.businessId);
  }

  async function postJson(endpoint: string, token: string, body: Record<string, any>) {
    const uid = mockAuthTokens.get(token)?.uid;
    const cookieSecret = uid ? mockSessionSecrets.get(uid) : undefined;
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(cookieSecret ? { Cookie: `${UNIQUE_SESSION_COOKIE_NAME}=${cookieSecret}` } : {})
      },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  function seedOpenTillAndSession(params?: {
    sessionId?: string;
    openingCents?: number;
    balanceCents?: number;
  }) {
    const sessionId = params?.sessionId || "sess_remit_1";
    const openingCents = params?.openingCents ?? 100_000;
    const balanceCents = params?.balanceCents ?? 100_000;

    mockAdminStore.set("cash_tills/till_br1_htg", {
      id: "till_br1_htg",
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      name: "Guichet BR1 HTG",
      type: "TILL",
      currency: "HTG",
      linked_account_code: "1010",
      linked_account_name: "Caisse HTG",
      assigned_teller_id: "teller_1",
      assigned_teller_name: "Teller One",
      balance_cents: balanceCents,
      status: "OPEN",
      active_session_id: sessionId
    });

    mockAdminStore.set(`till_sessions/${sessionId}`, {
      id: sessionId,
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      till_id: "till_br1_htg",
      till_name: "Guichet BR1 HTG",
      teller_id: "teller_1",
      teller_name: "Teller One",
      currency: "HTG",
      business_date: "2026-12-23",
      opened_at: "2026-12-23T08:00:00.000Z",
      opening_balance_cents: openingCents,
      current_balance_cents: balanceCents,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: balanceCents,
      status: "ACTIVE"
    });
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
      subscription: { plan: "ENTERPRISE", status: "ACTIVE", modules: { cashManagement: true, accounting: true } }
    });
    mockAdminStore.set(`businesses/${BIZ_BETA}`, {
      id: BIZ_BETA,
      name: "Beta Corp",
      status: "ACTIVE",
      ownerId: "owner_beta",
      subscription: { plan: "ENTERPRISE", status: "ACTIVE", modules: { cashManagement: true } }
    });

    seedActor({ uid: "owner_alpha", role: "OWNER", businessId: BIZ_ALPHA, branchId: "br_1" });
    seedActor({ uid: "mgr_br1", role: "MANAGER", businessId: BIZ_ALPHA, branchId: "br_1", name: "Safe Manager BR1" });
    seedActor({ uid: "ht_br1", role: "HEAD_TELLER", businessId: BIZ_ALPHA, branchId: "br_1", operationalProfile: "teller" });
    seedActor({ uid: "mht_alpha", role: "MASTER_HEAD_TELLER", businessId: BIZ_ALPHA, branchId: "br_1", operationalProfile: "teller" });
    seedActor({ uid: "teller_1", role: "SENIOR_TELLER", businessId: BIZ_ALPHA, branchId: "br_1", operationalProfile: "teller", name: "Teller One" });

    // Valid target safe in BR1 HTG managed by mgr_br1
    mockAdminStore.set("branch_safes/safe_br1_htg", {
      id: "safe_br1_htg",
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      name: "Coffre BR1 HTG",
      type: "SAFE",
      currency: "HTG",
      linked_account_code: "1015",
      linked_account_name: "Coffre Principal HTG",
      manager_id: "mgr_br1",
      manager_name: "Safe Manager BR1",
      balance_cents: 500_000,
      status: "ACTIVE"
    });
    // USD safe (currency mismatch)
    mockAdminStore.set("branch_safes/safe_br1_usd", {
      id: "safe_br1_usd",
      business_id: BIZ_ALPHA,
      branch_id: "br_1",
      name: "Coffre BR1 USD",
      type: "SAFE",
      currency: "USD",
      linked_account_code: "1025",
      balance_cents: 50_000,
      status: "ACTIVE"
    });
    // Branch 2 safe (branch mismatch)
    mockAdminStore.set("branch_safes/safe_br2_htg", {
      id: "safe_br2_htg",
      business_id: BIZ_ALPHA,
      branch_id: "br_2",
      name: "Coffre BR2 HTG",
      type: "SAFE",
      currency: "HTG",
      linked_account_code: "1015",
      balance_cents: 100_000,
      status: "ACTIVE"
    });
    // Foreign tenant safe (tenant mismatch)
    mockAdminStore.set("branch_safes/safe_beta_htg", {
      id: "safe_beta_htg",
      business_id: BIZ_BETA,
      branch_id: "br_1",
      name: "Coffre Beta HTG",
      type: "SAFE",
      currency: "HTG",
      linked_account_code: "1015",
      balance_cents: 100_000,
      status: "ACTIVE"
    });

    seedOpenTillAndSession({ sessionId: "sess_remit_1", openingCents: 100_000, balanceCents: 100_000 });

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

  it("1, 2, 3, 5 & 6: closes with TTS PENDING_RECEIPT, keeps safe unchanged until accept, settles atomically with 1 balanced GL, blocks double close & double accept", async () => {
    const closePayload = {
      sessionId: "sess_remit_1",
      tillId: "till_br1_htg",
      businessId: BIZ_ALPHA,
      currency: "HTG",
      actualClosingCents: 100_000,
      denominationBreakdown: { "1000": 1 },
      remitToSafeId: "safe_br1_htg"
    };

    // 1. Closure creates TTS PENDING_RECEIPT linked to session
    const closeRes = await postJson("/api/cash/sessions/close", "tok_teller_1", closePayload);
    expect(closeRes.status).toBe(200);
    expect(closeRes.json.session.status).toBe("CLOSED_MATCHED");
    expect(closeRes.json.session.remitted_safe_id).toBe("safe_br1_htg");
    expect(closeRes.json.session.remittance_transfer_id).toBe("trf_remit_sess_remit_1");
    expect(closeRes.json.session.remittance_status).toBe("PENDING_RECEIPT");

    const trf = mockAdminStore.get("internal_transfers/trf_remit_sess_remit_1");
    expect(trf).toBeDefined();
    expect(trf.status).toBe("PENDING_RECEIPT");
    expect(trf.receipt_status).toBe("PENDING_RECEIPT");
    expect(trf.workflow_mode).toBe("DESTINATION_ACCEPTANCE");
    expect(trf.source_type).toBe("TILL");
    expect(trf.source_id).toBe("till_br1_htg");
    expect(trf.destination_type).toBe("SAFE");
    expect(trf.destination_id).toBe("safe_br1_htg");
    expect(trf.amount_cents).toBe(100_000);
    expect(trf.source_reserved_cents).toBe(100_000);
    expect(trf.reservation_status).toBe("RESERVED");
    expect(trf.closure_session_id).toBe("sess_remit_1");
    expect(mockAdminStore.get("forensic_logs/flog_remit_sess_remit_1")).toBeDefined();

    // 2. Safe balance AND till balance remain unchanged before acceptance
    expect(mockAdminStore.get("branch_safes/safe_br1_htg")?.balance_cents).toBe(500_000);
    expect(mockAdminStore.get("cash_tills/till_br1_htg")?.balance_cents).toBe(100_000);
    expect(mockAdminStore.get("ledger_transactions/gl_xfer_trf_remit_sess_remit_1")).toBeUndefined();

    // 5. Double closure request rejected, zero duplicate transfer
    const dupClose = await postJson("/api/cash/sessions/close", "tok_teller_1", closePayload);
    expect(dupClose.status).toBe(409);
    const allTransfers = Array.from(mockAdminStore.keys()).filter((k) => k.startsWith("internal_transfers/"));
    expect(allTransfers).toEqual(["internal_transfers/trf_remit_sess_remit_1"]);

    // 3. Acceptance by authorized safe manager atomically debits till, credits safe, posts 1 balanced GL entry
    const acceptRes = await postJson(
      "/api/transfers/internal/trf_remit_sess_remit_1/accept",
      "tok_mgr_br1",
      { businessId: BIZ_ALPHA, notes: "Cash counted and sealed in safe" }
    );
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.json.status).toBe("ACCEPTED");
    expect(mockAdminStore.get("cash_tills/till_br1_htg")?.balance_cents).toBe(0);
    expect(mockAdminStore.get("branch_safes/safe_br1_htg")?.balance_cents).toBe(600_000);
    expect(mockAdminStore.get("till_sessions/sess_remit_1")?.remittance_status).toBe("ACCEPTED");

    const glTx = mockAdminStore.get("ledger_transactions/gl_xfer_trf_remit_sess_remit_1");
    expect(glTx).toBeDefined();
    expect(glTx.status).toBe("POSTED");
    expect(glTx.debit_account_code).toBe("1015");
    expect(glTx.credit_account_code).toBe("1010");
    expect(glTx.debit_cents).toBe(100_000);
    expect(glTx.credit_cents).toBe(100_000);

    // 6. Double acceptance blocked, zero double credit
    const dupAccept = await postJson(
      "/api/transfers/internal/trf_remit_sess_remit_1/accept",
      "tok_owner_alpha",
      { businessId: BIZ_ALPHA }
    );
    expect(dupAccept.status).toBe(409);
    expect(dupAccept.json.error).toBe("TRANSFER_ALREADY_FINALIZED");
    expect(mockAdminStore.get("branch_safes/safe_br1_htg")?.balance_cents).toBe(600_000);
    expect(mockAdminStore.get("cash_tills/till_br1_htg")?.balance_cents).toBe(0);
  });

  it("4: rejects incoming remittance cleanly — releases reservation, preserves till/safe balances and GL", async () => {
    const closeRes = await postJson("/api/cash/sessions/close", "tok_teller_1", {
      sessionId: "sess_remit_1",
      tillId: "till_br1_htg",
      businessId: BIZ_ALPHA,
      currency: "HTG",
      actualClosingCents: 100_000,
      denominationBreakdown: { "1000": 1 },
      remitToSafeId: "safe_br1_htg"
    });
    expect(closeRes.status).toBe(200);

    const rejectRes = await postJson(
      "/api/transfers/internal/trf_remit_sess_remit_1/reject-incoming",
      "tok_mgr_br1",
      { businessId: BIZ_ALPHA, rejectionReason: "Enveloppe non scellée lors du comptage" }
    );
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.json.status).toBe("REJECTED");

    const trf = mockAdminStore.get("internal_transfers/trf_remit_sess_remit_1");
    expect(trf.status).toBe("REJECTED");
    expect(trf.reservation_status).toBe("RELEASED");
    expect(trf.source_reserved_cents).toBe(0);
    expect(mockAdminStore.get("till_sessions/sess_remit_1")?.remittance_status).toBe("REJECTED");
    expect(mockAdminStore.get("cash_tills/till_br1_htg")?.balance_cents).toBe(100_000);
    expect(mockAdminStore.get("branch_safes/safe_br1_htg")?.balance_cents).toBe(500_000);
    expect(mockAdminStore.get("ledger_transactions/gl_xfer_trf_remit_sess_remit_1")).toBeUndefined();
  });

  it("7, 8, 9 & 10: rejects currency mismatch, foreign tenant safe, cross-branch safe, and remitAmountCents > available count", async () => {
    // 7. Currency mismatch
    const diffCur = await postJson("/api/cash/sessions/close", "tok_teller_1", {
      sessionId: "sess_remit_1",
      tillId: "till_br1_htg",
      businessId: BIZ_ALPHA,
      currency: "HTG",
      actualClosingCents: 100_000,
      denominationBreakdown: { "1000": 1 },
      remitToSafeId: "safe_br1_usd"
    });
    expect(diffCur.status).toBe(400);
    expect(diffCur.json.code).toBe("CURRENCY_MISMATCH");

    // 8. Foreign tenant safe
    const diffBiz = await postJson("/api/cash/sessions/close", "tok_teller_1", {
      sessionId: "sess_remit_1",
      tillId: "till_br1_htg",
      businessId: BIZ_ALPHA,
      currency: "HTG",
      actualClosingCents: 100_000,
      denominationBreakdown: { "1000": 1 },
      remitToSafeId: "safe_beta_htg"
    });
    expect(diffBiz.status).toBe(403);
    expect(diffBiz.json.code).toBe("TENANT_ISOLATION_VIOLATION");

    // 9. Cross-branch safe
    const diffBranch = await postJson("/api/cash/sessions/close", "tok_teller_1", {
      sessionId: "sess_remit_1",
      tillId: "till_br1_htg",
      businessId: BIZ_ALPHA,
      currency: "HTG",
      actualClosingCents: 100_000,
      denominationBreakdown: { "1000": 1 },
      remitToSafeId: "safe_br2_htg"
    });
    expect(diffBranch.status).toBe(403);
    expect(diffBranch.json.code).toBe("BRANCH_ISOLATION_VIOLATION");

    // 10. Remittance amount exceeding physical counted balance
    const overRemit = await postJson("/api/cash/sessions/close", "tok_teller_1", {
      sessionId: "sess_remit_1",
      tillId: "till_br1_htg",
      businessId: BIZ_ALPHA,
      currency: "HTG",
      actualClosingCents: 100_000,
      denominationBreakdown: { "1000": 1 },
      remitToSafeId: "safe_br1_htg",
      remitAmountCents: 150_000
    });
    expect(overRemit.status).toBe(409);
    expect(overRemit.json.code).toBe("INSUFFICIENT_AVAILABLE_BALANCE");

    // Session remained ACTIVE and zero transfer created
    expect(mockAdminStore.get("till_sessions/sess_remit_1")?.status).toBe("ACTIVE");
    expect(mockAdminStore.get("internal_transfers/trf_remit_sess_remit_1")).toBeUndefined();
  });

  it("11: preserves GL variance accounting (2910 shortage) alongside TTS remittance for validated physical count", async () => {
    const closeRes = await postJson("/api/cash/sessions/close", "tok_teller_1", {
      sessionId: "sess_remit_1",
      tillId: "till_br1_htg",
      businessId: BIZ_ALPHA,
      currency: "HTG",
      actualClosingCents: 90_000,
      denominationBreakdown: { "500": 1, "100": 4 },
      notes: "Manquant 100 HTG déclaré lors du comptage",
      remitToSafeId: "safe_br1_htg"
    });
    expect(closeRes.status).toBe(200);
    expect(closeRes.json.session.status).toBe("CLOSED_DISCREPANCY");
    expect(closeRes.json.session.discrepancy_cents).toBe(-10_000);
    expect(closeRes.json.session.variance_account_code).toBe("2910");

    const varianceGl = mockAdminStore.get("ledger_transactions/gl_variance_sess_remit_1");
    expect(varianceGl).toBeDefined();
    expect(varianceGl.debit_account_code).toBe("2910");
    expect(varianceGl.credit_account_code).toBe("1010");
    expect(varianceGl.amount_cents).toBe(10_000);

    const trf = mockAdminStore.get("internal_transfers/trf_remit_sess_remit_1");
    expect(trf).toBeDefined();
    expect(trf.status).toBe("PENDING_RECEIPT");
    expect(trf.amount_cents).toBe(90_000);
    // GATE TILL-02E: TTS remittance keeps source_branch_id === destination_branch_id === branch_id === till.branch_id
    expect(trf.branch_id).toBe("br_1");
    expect(trf.source_branch_id).toBe("br_1");
    expect(trf.destination_branch_id).toBe("br_1");
    expect(mockAdminStore.get("branch_safes/safe_br1_htg")?.balance_cents).toBe(500_000);
  });

  it("12 & 13: enforces Maker-Checker (initiator self-accept refused) and blocks HEAD_TELLER / MASTER_HEAD_TELLER on accept, reject-incoming, approve, and reject", async () => {
    // Owner supervises closure with remittance -> owner_alpha is initiator_id
    const closeRes = await postJson("/api/cash/sessions/close", "tok_owner_alpha", {
      sessionId: "sess_remit_1",
      tillId: "till_br1_htg",
      businessId: BIZ_ALPHA,
      currency: "HTG",
      actualClosingCents: 100_000,
      denominationBreakdown: { "1000": 1 },
      remitToSafeId: "safe_br1_htg"
    });
    expect(closeRes.status).toBe(200);

    // 12. Initiator cannot accept own remittance
    const selfAccept = await postJson(
      "/api/transfers/internal/trf_remit_sess_remit_1/accept",
      "tok_owner_alpha",
      { businessId: BIZ_ALPHA }
    );
    expect(selfAccept.status).toBe(403);
    expect(selfAccept.json.error).toBe("MAKER_CHECKER_VIOLATION");

    // 13. HEAD_TELLER and MASTER_HEAD_TELLER blocked on all 4 decision endpoints
    for (const tok of ["tok_ht_br1", "tok_mht_alpha"]) {
      const acc = await postJson(
        "/api/transfers/internal/trf_remit_sess_remit_1/accept",
        tok,
        { businessId: BIZ_ALPHA }
      );
      expect(acc.status, `accept by ${tok}`).toBe(403);

      const rejIn = await postJson(
        "/api/transfers/internal/trf_remit_sess_remit_1/reject-incoming",
        tok,
        { businessId: BIZ_ALPHA, rejectionReason: "Attempt by teller supervisor" }
      );
      expect(rejIn.status, `reject-incoming by ${tok}`).toBe(403);

      const app = await postJson(
        "/api/transfers/internal/trf_remit_sess_remit_1/approve",
        tok,
        { businessId: BIZ_ALPHA }
      );
      expect(app.status, `approve by ${tok}`).toBe(403);

      const rej = await postJson(
        "/api/transfers/internal/trf_remit_sess_remit_1/reject",
        tok,
        { businessId: BIZ_ALPHA, rejectionReason: "Attempt by teller supervisor" }
      );
      expect(rej.status, `reject by ${tok}`).toBe(403);
    }

    // Safe remains completely untouched
    expect(mockAdminStore.get("branch_safes/safe_br1_htg")?.balance_cents).toBe(500_000);
    expect(mockAdminStore.get("internal_transfers/trf_remit_sess_remit_1")?.status).toBe("PENDING_RECEIPT");
  });
});
