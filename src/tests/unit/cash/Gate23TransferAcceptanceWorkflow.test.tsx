/**
 * FINOPS ERP / FINAYITI Fusion
 * GATE 23 — FINOPS TRANSFER ACCEPTANCE & DESTINATION BALANCE CONTROL
 *
 * Verifies end-to-end across ServerInternalTransferEngine, transferRoutes HTTP API,
 * TillBalanceCalculator, TillSessionDomain, and ApprovalQueueWidget UI:
 * - All 4 directions: SAFE -> TILL, TILL -> SAFE, TILL -> TILL, SAFE -> SAFE
 * - Lifecycle: DRAFT -> PENDING_RECEIPT -> ACCEPTED | REJECTED (plus EXPIRED)
 * - Financial invariants: source reservation, destination untouched before accept,
 *   single atomic debit/credit & 1 balanced GL entry on accept, zero GL & released
 *   reservation on reject, permanent immutable transfer record.
 * - Security: anti-self-acceptance (even OWNER), strict receiver authorization,
 *   HEAD_TELLER/MASTER_HEAD_TELLER denied on SAFE/unassigned TILL, tenant/currency/session checks.
 * - Concurrency & idempotency: concurrent requests & HTTP retries never double-credit.
 * - Closure blockade on PENDING_RECEIPT with transfer reference and amount.
 * - UI "Transferts à recevoir" visibility and fail-closed button gating.
 */

import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("../../../modules/workflow/approval/serverAuthMiddleware", async () => {
  const passAuth = (req: any, res: any, next: any) => {
    if (!req.user) {
      return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    }
    next();
  };
  return {
    authenticateToken: passAuth,
    authenticateIdentityOnly: passAuth,
    isInvalidTenantId: (tenantId: string) =>
      !tenantId || typeof tenantId !== "string" || tenantId.trim().length === 0
  };
});

// Serialized in-memory Admin Firestore mock mimicking Firestore optimistic transaction isolation
const mockAdminStore = new Map<string, any>();
let txQueue: Promise<any> = Promise.resolve();

function buildQuerySnapshot(collName: string, filters: Array<{ field: string; op: string; value: any }>) {
  const docs: any[] = [];
  const prefix = `${collName}/`;
  for (const [fullPath, data] of mockAdminStore.entries()) {
    if (!fullPath.startsWith(prefix)) continue;
    const remainder = fullPath.slice(prefix.length);
    if (remainder.includes("/")) continue;
    const match = filters.every((f) => f.op === "==" && data?.[f.field] === f.value);
    if (match) {
      docs.push({
        id: remainder,
        data: () => ({ ...data })
      });
    }
  }
  return { docs, empty: docs.length === 0 };
}

function makeQuery(collName: string, filters: Array<{ field: string; op: string; value: any }> = []): any {
  return {
    __isQuery: true,
    collName,
    filters,
    where: (field: string, op: string, value: any) =>
      makeQuery(collName, [...filters, { field, op, value }]),
    get: async () => buildQuerySnapshot(collName, filters)
  };
}

vi.mock("../../../lib/firebaseAdmin", () => {
  return {
    getAdminFirestore: vi.fn(() => ({
      doc: (fullPath: string) => ({
        path: fullPath,
        id: fullPath.split("/").pop() || fullPath,
        get: async () => {
          const data = mockAdminStore.get(fullPath);
          return {
            exists: Boolean(data),
            id: fullPath.split("/").pop() || fullPath,
            data: () => (data ? { ...data } : undefined)
          };
        }
      }),
      collection: (collName: string) => ({
        doc: (docId: string) => {
          const docPath = `${collName}/${docId}`;
          return {
            path: docPath,
            id: docId,
            get: async () => {
              const data = mockAdminStore.get(docPath);
              return {
                exists: Boolean(data),
                id: docId,
                data: () => (data ? { ...data } : undefined)
              };
            }
          };
        },
        where: (field: string, op: string, value: any) =>
          makeQuery(collName, [{ field, op, value }])
      }),
      runTransaction: async (updateFn: (tx: any) => Promise<any>) => {
        const exec = async () => {
          const pendingWrites: Array<() => void> = [];
          const tx = {
            get: async (refOrQuery: any) => {
              if (refOrQuery?.__isQuery) {
                return buildQuerySnapshot(refOrQuery.collName, refOrQuery.filters);
              }
              const data = mockAdminStore.get(refOrQuery.path);
              return {
                exists: Boolean(data),
                id: refOrQuery.id,
                data: () => (data ? { ...data } : undefined)
              };
            },
            set: (docRef: any, data: any, options?: any) => {
              pendingWrites.push(() => {
                if (options?.merge && mockAdminStore.has(docRef.path)) {
                  mockAdminStore.set(docRef.path, { ...mockAdminStore.get(docRef.path), ...data });
                } else {
                  mockAdminStore.set(docRef.path, { ...data });
                }
              });
            },
            update: (docRef: any, data: any) => {
              pendingWrites.push(() => {
                const existing = mockAdminStore.get(docRef.path) || {};
                mockAdminStore.set(docRef.path, { ...existing, ...data });
              });
            }
          };
          const res = await updateFn(tx);
          for (const w of pendingWrites) w();
          return res;
        };
        const chained = txQueue.then(exec, exec);
        txQueue = chained.catch(() => {});
        return await chained;
      }
    }))
  };
});

import { transferRouter } from "../../../routes/transferRoutes";
import {
  ApprovalQueueWidget,
  TransferCardActionControls,
  canActorDecideIncomingTransferInScope
} from "../../../components/cash/ApprovalQueueWidget";
import { computeTillLedgerBalance } from "../../../domains/cash/services/TillBalanceCalculator";
import { evaluateTillClosure } from "../../../domains/cash/services/TillSessionDomain";
import { PermissionService } from "../../../services/PermissionService";
import { CashTill, InternalTransfer } from "../../../types/cashManagement";

const BIZ_ID = "biz_gate23_main";
const OTHER_BIZ_ID = "biz_gate23_other";
const BRANCH_1 = "branch_pap";

function findRouteHandlers(method: string, path: string) {
  const stack = (transferRouter as any).stack || [];
  const layer = stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods?.[method.toLowerCase()]
  );
  if (!layer) {
    throw new Error(`Route not found: ${method} ${path}`);
  }
  return layer.route.stack.map((s: any) => s.handle);
}

async function invokeTransferRoute(opts: {
  method: "POST";
  routePath: string;
  params?: Record<string, string>;
  body?: Record<string, any>;
  headers?: Record<string, string>;
  user: any;
}): Promise<{ status: number; body: any }> {
  const handlers = findRouteHandlers(opts.method, opts.routePath);
  const req: any = {
    method: opts.method,
    path: opts.routePath,
    params: opts.params || {},
    query: {},
    body: opts.body || {},
    headers: {
      "x-business-id": BIZ_ID,
      ...(opts.headers || {})
    },
    user: opts.user
  };

  let statusCode = 200;
  let responseBody: any = null;
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: any) {
      responseBody = payload;
      return this;
    }
  };

  for (const h of handlers) {
    let nextCalled = false;
    await new Promise<void>((resolve, reject) => {
      try {
        const out = h(req, res, (err?: any) => {
          if (err) reject(err);
          else {
            nextCalled = true;
            resolve();
          }
        });
        if (out && typeof out.then === "function") {
          out.then(() => resolve()).catch(reject);
        } else if (!nextCalled && responseBody !== null) {
          resolve();
        } else if (!nextCalled) {
          resolve();
        }
      } catch (err) {
        reject(err);
      }
    });
    if (responseBody !== null) break;
  }

  return { status: statusCode, body: responseBody };
}

function getJournalEntries(): any[] {
  const entries: any[] = [];
  for (const [k, v] of mockAdminStore.entries()) {
    if (k.startsWith("ledger_transactions/")) {
      entries.push({ id: k.slice("ledger_transactions/".length), ...v });
    }
  }
  return entries;
}

function assertJournalBalanced(entry: any, expectedAmountCents: number) {
  expect(entry).toBeTruthy();
  expect(entry.status).toBe("POSTED");
  expect(entry.debit_account_code).toBeTruthy();
  expect(entry.credit_account_code).toBeTruthy();
  const amtCents =
    typeof entry.amount_cents === "number"
      ? Math.round(entry.amount_cents)
      : Math.round(Math.abs(Number(entry.amount || 0)) * 100);
  expect(amtCents).toBe(expectedAmountCents);
  if (Array.isArray(entry.lines) && entry.lines.length >= 2) {
    const totalDebit = entry.lines.reduce(
      (s: number, l: any) => s + Math.round(Number(l.debit_cents || 0)),
      0
    );
    const totalCredit = entry.lines.reduce(
      (s: number, l: any) => s + Math.round(Number(l.credit_cents || 0)),
      0
    );
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(expectedAmountCents);
  }
}

function seedBaselineWorld() {
  mockAdminStore.clear();
  txQueue = Promise.resolve();

  // Users & employees
  const actors = [
    { uid: "user_owner_a", empId: "emp_owner_a", role: "OWNER", profile: undefined, branch: BRANCH_1, email: "owner.a@finops.test" },
    { uid: "user_owner_b", empId: "emp_owner_b", role: "OWNER", profile: undefined, branch: BRANCH_1, email: "owner.b@finops.test" },
    { uid: "user_mgr_safe_b", empId: "emp_mgr_safe_b", role: "MANAGER", profile: undefined, branch: BRANCH_1, email: "mgr.safe.b@finops.test" },
    { uid: "user_teller_a", empId: "emp_teller_a", role: "SENIOR_TELLER", profile: "teller", branch: BRANCH_1, email: "teller.a@finops.test" },
    { uid: "user_teller_b", empId: "emp_teller_b", role: "SENIOR_TELLER", profile: "teller", branch: BRANCH_1, email: "teller.b@finops.test" },
    { uid: "user_teller_c", empId: "emp_teller_c", role: "JUNIOR_TELLER", profile: "teller", branch: BRANCH_1, email: "teller.c@finops.test" },
    { uid: "user_head_teller", empId: "emp_head_teller", role: "HEAD_TELLER", profile: "teller", branch: BRANCH_1, email: "head@finops.test" },
    { uid: "user_master_head", empId: "emp_master_head", role: "MASTER_HEAD_TELLER", profile: "teller", branch: BRANCH_1, email: "master@finops.test" },
    { uid: "user_auditor", empId: "emp_auditor", role: "AUDITOR", profile: undefined, branch: BRANCH_1, email: "audit@finops.test" }
  ];

  for (const a of actors) {
    mockAdminStore.set(`users/${a.uid}`, {
      uid: a.uid,
      business_id: BIZ_ID,
      branch_id: a.branch,
      role: a.role,
      email: a.email,
      status: "ACTIVE",
      ...(a.profile ? { operational_profile: a.profile } : {})
    });
    mockAdminStore.set(`employees/${a.empId}`, {
      id: a.empId,
      firebase_uid: a.uid,
      uid: a.uid,
      business_id: BIZ_ID,
      branch_id: a.branch,
      role: a.role,
      email: a.email,
      status: "ACTIVE",
      ...(a.profile ? { operational_profile: a.profile } : {})
    });
  }

  // Safes
  mockAdminStore.set("branch_safes/safe_main", {
    id: "safe_main",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    name: "Coffre Principal",
    currency: "HTG",
    balance_cents: 50_000_000, // 500,000 HTG
    status: "ACTIVE",
    manager_id: "user_owner_a",
    manager_name: "Owner A"
  });
  mockAdminStore.set("branch_safes/safe_vault_b", {
    id: "safe_vault_b",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    name: "Coffre Réserve B",
    currency: "HTG",
    balance_cents: 10_000_000, // 100,000 HTG
    status: "ACTIVE",
    manager_id: "user_mgr_safe_b",
    manager_name: "Manager Safe B"
  });
  mockAdminStore.set("branch_safes/safe_usd", {
    id: "safe_usd",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    name: "Coffre USD",
    currency: "USD",
    balance_cents: 2_000_000,
    status: "ACTIVE",
    manager_id: "user_mgr_safe_b",
    manager_name: "Manager Safe B"
  });

  // Tills & active sessions
  mockAdminStore.set("cash_tills/till_a", {
    id: "till_a",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    name: "Caisse A",
    currency: "HTG",
    balance_cents: 20_000_000, // 200,000 HTG
    status: "OPEN",
    active_session_id: "sess_a",
    assigned_teller_id: "emp_teller_a",
    assigned_teller_name: "Caissier A"
  });
  mockAdminStore.set("till_sessions/sess_a", {
    id: "sess_a",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    till_id: "till_a",
    teller_id: "emp_teller_a",
    teller_name: "Caissier A",
    currency: "HTG",
    status: "ACTIVE",
    opening_balance_cents: 20_000_000,
    expected_closing_balance_cents: 20_000_000,
    total_transfers_in_cents: 0,
    total_transfers_out_cents: 0
  });

  mockAdminStore.set("cash_tills/till_b", {
    id: "till_b",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    name: "Caisse B",
    currency: "HTG",
    balance_cents: 5_000_000, // 50,000 HTG
    status: "OPEN",
    active_session_id: "sess_b",
    assigned_teller_id: "emp_teller_b",
    assigned_teller_name: "Caissier B"
  });
  mockAdminStore.set("till_sessions/sess_b", {
    id: "sess_b",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    till_id: "till_b",
    teller_id: "emp_teller_b",
    teller_name: "Caissier B",
    currency: "HTG",
    status: "ACTIVE",
    opening_balance_cents: 5_000_000,
    expected_closing_balance_cents: 5_000_000,
    total_transfers_in_cents: 0,
    total_transfers_out_cents: 0
  });

  mockAdminStore.set("cash_tills/till_closed", {
    id: "till_closed",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    name: "Caisse Fermée",
    currency: "HTG",
    balance_cents: 1_000_000,
    status: "CLOSED",
    active_session_id: null,
    assigned_teller_id: "emp_teller_c",
    assigned_teller_name: "Caissier C"
  });

  mockAdminStore.set("cash_tills/till_unassigned", {
    id: "till_unassigned",
    business_id: BIZ_ID,
    branch_id: BRANCH_1,
    name: "Caisse Libre",
    currency: "HTG",
    balance_cents: 1_000_000,
    status: "OPEN",
    active_session_id: null,
    assigned_teller_id: null,
    assigned_teller_name: null
  });
}

const USERS = {
  ownerA: { uid: "user_owner_a", business_id: BIZ_ID, branch_id: BRANCH_1, role: "OWNER", email: "owner.a@finops.test" },
  ownerB: { uid: "user_owner_b", business_id: BIZ_ID, branch_id: BRANCH_1, role: "OWNER", email: "owner.b@finops.test" },
  mgrSafeB: { uid: "user_mgr_safe_b", business_id: BIZ_ID, branch_id: BRANCH_1, role: "MANAGER", email: "mgr.safe.b@finops.test" },
  tellerA: { uid: "user_teller_a", business_id: BIZ_ID, branch_id: BRANCH_1, role: "SENIOR_TELLER", email: "teller.a@finops.test" },
  tellerB: { uid: "user_teller_b", business_id: BIZ_ID, branch_id: BRANCH_1, role: "SENIOR_TELLER", email: "teller.b@finops.test" },
  tellerC: { uid: "user_teller_c", business_id: BIZ_ID, branch_id: BRANCH_1, role: "JUNIOR_TELLER", email: "teller.c@finops.test" },
  headTeller: { uid: "user_head_teller", business_id: BIZ_ID, branch_id: BRANCH_1, role: "HEAD_TELLER", email: "head@finops.test" },
  masterHead: { uid: "user_master_head", business_id: BIZ_ID, branch_id: BRANCH_1, role: "MASTER_HEAD_TELLER", email: "master@finops.test" },
  auditor: { uid: "user_auditor", business_id: BIZ_ID, branch_id: BRANCH_1, role: "AUDITOR", email: "audit@finops.test" },
  otherTenant: { uid: "user_other", business_id: OTHER_BIZ_ID, branch_id: "branch_other", role: "OWNER", email: "other@evil.test" }
};

describe("GATE 23 — Transfer Acceptance & Destination Balance Control", () => {
  beforeEach(() => {
    seedBaselineWorld();
    PermissionService.init(null, [], {
      subscriptionStatus: "ACTIVE",
      enabledModules: ["cashManagement"]
    } as any);
  });

  // =========================================================================
  // 1. ALL 4 DIRECTIONS: PENDING_RECEIPT -> ACCEPTED (2-User E2E Proof)
  // =========================================================================

  it("SAFE -> TILL (50,000 HTG A->B): destination balance unchanged until B accepts; atomic debit/credit + 1 GL", async () => {
    const reqRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.ownerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "SAFE",
        sourceId: "safe_main",
        destinationType: "TILL",
        destinationId: "till_b",
        amountCents: 5_000_000, // 50,000 HTG
        currency: "HTG",
        reason: "Alimentation matinale Caisse B",
        requireDestinationAcceptance: true
      }
    });

    expect(reqRes.status).toBe(201);
    const trf = reqRes.body.transfer as InternalTransfer;
    expect(trf.status).toBe("PENDING_RECEIPT");
    expect(trf.workflow_mode).toBe("DESTINATION_ACCEPTANCE");
    expect(trf.reference).toMatch(/^TRF-\d{8}-[A-Z0-9]{6}$/);
    expect(trf.source_reserved_cents).toBe(5_000_000);
    expect(trf.reservation_status).toBe("RESERVED");

    // Invariant BEFORE acceptance: destination unchanged, source untouched, 0 GL entries
    expect(mockAdminStore.get("branch_safes/safe_main").balance_cents).toBe(50_000_000);
    expect(mockAdminStore.get("cash_tills/till_b").balance_cents).toBe(5_000_000);
    expect(getJournalEntries()).toHaveLength(0);

    // Legacy /approve endpoint MUST refuse PENDING_RECEIPT transfers
    const legacyApprove = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/approve",
      params: { transferId: trf.id },
      user: USERS.ownerB,
      body: { businessId: BIZ_ID }
    });
    expect(legacyApprove.status).toBe(409);
    expect(legacyApprove.body.error).toBe("USE_DESTINATION_DECISION_ENDPOINT");

    // User B (assigned teller of till_b) explicitly ACCEPTS
    const accRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trf.id },
      user: USERS.tellerB,
      headers: { "idempotency-key": "e2e_accept_safe_till_1" },
      body: { businessId: BIZ_ID, notes: "Espèces comptées et reçues" }
    });
    expect(accRes.status).toBe(200);
    expect(accRes.body.transfer.status).toBe("ACCEPTED");
    expect(accRes.body.transfer.reservation_status).toBe("SETTLED");
    expect(accRes.body.transfer.source_reserved_cents).toBe(0);
    expect(accRes.body.transfer.amount_cents).toBe(5_000_000);

    // Invariant AFTER acceptance: exactly 1 debit, 1 credit, 1 balanced GL
    expect(mockAdminStore.get("branch_safes/safe_main").balance_cents).toBe(45_000_000);
    expect(mockAdminStore.get("cash_tills/till_b").balance_cents).toBe(10_000_000);
    expect(mockAdminStore.get("till_sessions/sess_b").total_inflows_cents).toBe(5_000_000);
    const gl = getJournalEntries();
    expect(gl).toHaveLength(1);
    assertJournalBalanced(gl[0], 5_000_000);
  });

  it("TILL -> SAFE: requires SAFE manager/OWNER acceptance; HEAD_TELLER/MASTER_HEAD_TELLER refused", async () => {
    const reqRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.tellerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "SAFE",
        destinationId: "safe_vault_b",
        amountCents: 3_000_000,
        currency: "HTG",
        reason: "Dégagement mi-journée",
        requireDestinationAcceptance: true
      }
    });
    expect(reqRes.status).toBe(201);
    const trfId = reqRes.body.transferId;
    expect(mockAdminStore.get("branch_safes/safe_vault_b").balance_cents).toBe(10_000_000);

    // Teller roles including HEAD_TELLER & MASTER_HEAD_TELLER MUST be denied on SAFE destination
    const headTry = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.headTeller,
      body: { businessId: BIZ_ID }
    });
    expect(headTry.status).toBe(403);

    const masterTry = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.masterHead,
      body: { businessId: BIZ_ID }
    });
    expect(masterTry.status).toBe(403);

    // Assigned SAFE manager accepts
    const accRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.mgrSafeB,
      body: { businessId: BIZ_ID }
    });
    expect(accRes.status).toBe(200);
    expect(mockAdminStore.get("cash_tills/till_a").balance_cents).toBe(17_000_000);
    expect(mockAdminStore.get("branch_safes/safe_vault_b").balance_cents).toBe(13_000_000);
    const gl = getJournalEntries();
    expect(gl).toHaveLength(1);
    assertJournalBalanced(gl[0], 3_000_000);
  });

  it("TILL -> TILL: destination teller accepts; sender cannot self-accept; other teller refused", async () => {
    const reqRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.tellerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "TILL",
        destinationId: "till_b",
        amountCents: 2_500_000,
        currency: "HTG",
        reason: "Appoint Caisse B",
        requireDestinationAcceptance: true
      }
    });
    expect(reqRes.status).toBe(201);
    const trfId = reqRes.body.transferId;

    // Sender self-acceptance refused
    const selfTry = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.tellerA,
      body: { businessId: BIZ_ID }
    });
    expect(selfTry.status).toBe(403);
    expect(selfTry.body.error).toBe("MAKER_CHECKER_VIOLATION");

    // Unrelated teller C refused
    const otherTry = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.tellerC,
      body: { businessId: BIZ_ID }
    });
    expect(otherTry.status).toBe(403);

    // Destination teller B accepts
    const accRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.tellerB,
      body: { businessId: BIZ_ID }
    });
    expect(accRes.status).toBe(200);
    expect(mockAdminStore.get("cash_tills/till_a").balance_cents).toBe(17_500_000);
    expect(mockAdminStore.get("cash_tills/till_b").balance_cents).toBe(7_500_000);
    expect(getJournalEntries()).toHaveLength(1);
    assertJournalBalanced(getJournalEntries()[0], 2_500_000);
  });

  it("SAFE -> SAFE: OWNER A cannot self-accept; OWNER B or SAFE manager accepts", async () => {
    const reqRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.ownerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "SAFE",
        sourceId: "safe_main",
        destinationType: "SAFE",
        destinationId: "safe_vault_b",
        amountCents: 10_000_000,
        currency: "HTG",
        reason: "Transfert inter-coffre",
        requireDestinationAcceptance: true
      }
    });
    expect(reqRes.status).toBe(201);
    const trfId = reqRes.body.transferId;

    // Even OWNER cannot self-accept
    const selfOwner = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.ownerA,
      body: { businessId: BIZ_ID }
    });
    expect(selfOwner.status).toBe(403);
    expect(selfOwner.body.error).toBe("MAKER_CHECKER_VIOLATION");

    const accRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.ownerB,
      body: { businessId: BIZ_ID }
    });
    expect(accRes.status).toBe(200);
    expect(mockAdminStore.get("branch_safes/safe_main").balance_cents).toBe(40_000_000);
    expect(mockAdminStore.get("branch_safes/safe_vault_b").balance_cents).toBe(20_000_000);
    expect(getJournalEntries()).toHaveLength(1);
    assertJournalBalanced(getJournalEntries()[0], 10_000_000);
  });

  // =========================================================================
  // 2. REJECTION INVARIANTS (ZERO BALANCE CHANGE, ZERO GL, PRESERVED RECORD)
  // =========================================================================

  it("REJECT with mandatory reason: zero balance/GL change, reservation released, record preserved", async () => {
    const reqRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.ownerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "SAFE",
        sourceId: "safe_main",
        destinationType: "TILL",
        destinationId: "till_b",
        amountCents: 4_000_000,
        currency: "HTG",
        reason: "Test rejet destinataire",
        requireDestinationAcceptance: true
      }
    });
    const trfId = reqRes.body.transferId;

    // Missing / short reason -> 400
    const badReject = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/reject-incoming",
      params: { transferId: trfId },
      user: USERS.tellerB,
      body: { businessId: BIZ_ID, rejectionReason: "non" }
    });
    expect(badReject.status).toBe(400);
    expect(badReject.body.error).toBe("REJECTION_REASON_REQUIRED");

    // Self-reject refused
    const selfReject = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/reject-incoming",
      params: { transferId: trfId },
      user: USERS.ownerA,
      body: { businessId: BIZ_ID, rejectionReason: "Tentative auto-rejet interdite" }
    });
    expect(selfReject.status).toBe(403);

    // Valid reject by destination teller B
    const rejRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/reject-incoming",
      params: { transferId: trfId },
      user: USERS.tellerB,
      body: { businessId: BIZ_ID, rejectionReason: "Montant incorrect non commandé" }
    });
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.transfer.status).toBe("REJECTED");
    expect(rejRes.body.transfer.reservation_status).toBe("RELEASED");
    expect(rejRes.body.transfer.source_reserved_cents).toBe(0);

    // Balances & GL strictly untouched; record preserved permanently
    expect(mockAdminStore.get("branch_safes/safe_main").balance_cents).toBe(50_000_000);
    expect(mockAdminStore.get("cash_tills/till_b").balance_cents).toBe(5_000_000);
    expect(getJournalEntries()).toHaveLength(0);
    expect(mockAdminStore.get(`internal_transfers/${trfId}`).status).toBe("REJECTED");
    expect(mockAdminStore.get(`internal_transfers/${trfId}`).rejection_reason).toBe(
      "Montant incorrect non commandé"
    );

    // Subsequent accept after rejection fails (terminal state)
    const afterAccept = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.tellerB,
      body: { businessId: BIZ_ID }
    });
    expect(afterAccept.status).toBe(409);
  });

  // =========================================================================
  // 3. CONCURRENCY, DOUBLE-CLICK, IDEMPOTENCY & RESERVATION PROTECTION
  // =========================================================================

  it("Concurrent accept requests & HTTP retries produce strictly 1 debit, 1 credit, 1 GL entry", async () => {
    const reqRes = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.ownerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "SAFE",
        sourceId: "safe_main",
        destinationType: "TILL",
        destinationId: "till_b",
        amountCents: 1_500_000,
        currency: "HTG",
        reason: "Test concurrence",
        requireDestinationAcceptance: true
      }
    });
    const trfId = reqRes.body.transferId;

    const [r1, r2] = await Promise.all([
      invokeTransferRoute({
        method: "POST",
        routePath: "/internal/:transferId/accept",
        params: { transferId: trfId },
        user: USERS.tellerB,
        headers: { "idempotency-key": "idem_concurrent_1" },
        body: { businessId: BIZ_ID }
      }),
      invokeTransferRoute({
        method: "POST",
        routePath: "/internal/:transferId/accept",
        params: { transferId: trfId },
        user: USERS.tellerB,
        headers: { "idempotency-key": "idem_concurrent_2" },
        body: { businessId: BIZ_ID }
      })
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Retry with the same key as r1 returns idempotent 200 without double credit
    const winningKey = r1.status === 200 ? "idem_concurrent_1" : "idem_concurrent_2";
    const retry = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: trfId },
      user: USERS.tellerB,
      headers: { "idempotency-key": winningKey },
      body: { businessId: BIZ_ID }
    });
    expect(retry.status).toBe(200);

    expect(mockAdminStore.get("branch_safes/safe_main").balance_cents).toBe(48_500_000);
    expect(mockAdminStore.get("cash_tills/till_b").balance_cents).toBe(6_500_000);
    expect(getJournalEntries()).toHaveLength(1);
  });

  it("Prevents double-spending reserved PENDING_RECEIPT funds and reflects reservation in TillBalanceCalculator", async () => {
    const req1 = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.tellerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "TILL",
        destinationId: "till_b",
        amountCents: 18_000_000, // 180,000 of 200,000 HTG reserved
        currency: "HTG",
        reason: "Réservation 180k",
        requireDestinationAcceptance: true
      }
    });
    expect(req1.status).toBe(201);

    // Second request for 50,000 HTG exceeds 20,000 HTG remaining available
    const req2 = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.tellerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "TILL",
        sourceId: "till_a",
        destinationType: "TILL",
        destinationId: "till_b",
        amountCents: 5_000_000,
        currency: "HTG",
        reason: "Tentative double dépense",
        requireDestinationAcceptance: true
      }
    });
    expect(req2.status).toBe(422);
    expect(req2.body.error).toBe("INSUFFICIENT_AVAILABLE_BALANCE");

    // TillBalanceCalculator includes PENDING_RECEIPT in reservedOutflowCents
    const tillA = mockAdminStore.get("cash_tills/till_a") as CashTill;
    const calc = computeTillLedgerBalance(tillA, [], [req1.body.transfer]);
    expect(calc.reservedOutflowCents).toBe(18_000_000);
    expect(calc.availableBalanceCents).toBe(2_000_000);
  });

  // =========================================================================
  // 4. TENANT, CURRENCY, CLOSED SESSION, EXPIRED & UNASSIGNED TILL GUARDS
  // =========================================================================

  it("Blocks wrong tenant, wrong currency, closed destination till, expired transfer, and HEAD_TELLER on unassigned till", async () => {
    // Wrong tenant
    const wrongTenant = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.otherTenant,
      headers: { "x-business-id": BIZ_ID },
      body: {
        businessId: BIZ_ID,
        sourceType: "SAFE",
        sourceId: "safe_main",
        destinationType: "TILL",
        destinationId: "till_b",
        amountCents: 100_000,
        currency: "HTG",
        reason: "Attaque cross-tenant",
        requireDestinationAcceptance: true
      }
    });
    expect(wrongTenant.status).toBe(403);

    // Wrong currency
    const wrongCurrency = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.ownerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "SAFE",
        sourceId: "safe_usd",
        destinationType: "TILL",
        destinationId: "till_b",
        amountCents: 100_000,
        currency: "HTG",
        reason: "Mauvaise devise",
        requireDestinationAcceptance: true
      }
    });
    expect(wrongCurrency.status).toBe(422);

    // Closed destination till
    const closedTill = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.ownerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "SAFE",
        sourceId: "safe_main",
        destinationType: "TILL",
        destinationId: "till_closed",
        amountCents: 100_000,
        currency: "HTG",
        reason: "Caisse fermée",
        requireDestinationAcceptance: true
      }
    });
    expect(closedTill.status).toBe(422);

    // Unassigned till: GATE TILL-04C blocks creation with 422 DESTINATION_TILL_UNASSIGNED
    const unassReq = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/request",
      user: USERS.ownerA,
      body: {
        businessId: BIZ_ID,
        branchId: BRANCH_1,
        sourceType: "SAFE",
        sourceId: "safe_main",
        destinationType: "TILL",
        destinationId: "till_unassigned",
        amountCents: 100_000,
        currency: "HTG",
        reason: "Test caisse non assignée",
        requireDestinationAcceptance: true
      }
    });
    expect(unassReq.status).toBe(422);
    expect(unassReq.body.error).toBe("DESTINATION_TILL_UNASSIGNED");

    // Seed a legacy PENDING_RECEIPT transfer on unassigned till to verify HEAD_TELLER/OWNER still denied on accept
    const seededUnassId = "trf_seeded_unassigned_gate23";
    mockAdminStore.set(`internal_transfers/${seededUnassId}`, {
      id: seededUnassId,
      reference: "TRF-SEEDED-UNASS",
      business_id: BIZ_ID,
      branch_id: BRANCH_1,
      source_branch_id: BRANCH_1,
      destination_branch_id: BRANCH_1,
      source_type: "SAFE",
      source_id: "safe_main",
      source_name: "Coffre Principal",
      destination_type: "TILL",
      destination_id: "till_unassigned",
      destination_name: "Caisse Non Assignée",
      amount_cents: 100_000,
      currency: "HTG",
      status: "PENDING_RECEIPT",
      workflow_mode: "DESTINATION_ACCEPTANCE",
      source_reserved_cents: 100_000,
      reservation_status: "RESERVED",
      initiator_id: USERS.ownerA.uid,
      initiator_name: "Owner A",
      description: "Legacy unassigned",
      created_at: new Date().toISOString()
    });
    const headUnassTry = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: seededUnassId },
      user: USERS.headTeller,
      body: { businessId: BIZ_ID }
    });
    expect(headUnassTry.status).toBe(403);

    // Expired transfer refused on accept
    const expId = seededUnassId;
    const existing = mockAdminStore.get(`internal_transfers/${expId}`);
    mockAdminStore.set(`internal_transfers/${expId}`, {
      ...existing,
      expires_at: "2020-01-01T00:00:00.000Z"
    });
    const expTry = await invokeTransferRoute({
      method: "POST",
      routePath: "/internal/:transferId/accept",
      params: { transferId: expId },
      user: USERS.ownerB,
      body: { businessId: BIZ_ID }
    });
    expect(expTry.status).toBe(409);
    expect(expTry.body.error).toBe("TRANSFER_EXPIRED");
  });

  // =========================================================================
  // 5. TILL CLOSURE BLOCKADE WITH REFERENCE & AMOUNT
  // =========================================================================

  it("Blocks till closure when PENDING_RECEIPT transfer exists and displays reference and amount", () => {
    const pendingTransfer: InternalTransfer = {
      id: "trf_block_1",
      reference: "TRF-20261221-BLK001",
      business_id: BIZ_ID,
      branch_id: BRANCH_1,
      source_type: "SAFE",
      source_id: "safe_main",
      source_name: "Coffre Principal",
      destination_type: "TILL",
      destination_id: "till_b",
      destination_name: "Caisse B",
      currency: "HTG",
      amount_cents: 5_000_000,
      status: "PENDING_RECEIPT",
      description: "Alimentation bloquante",
      initiator_id: "user_owner_a",
      initiator_name: "Owner A",
      created_at: new Date().toISOString()
    };

    let thrown: any = null;
    try {
      evaluateTillClosure({
        params: {
          businessId: BIZ_ID,
          tillId: "till_b",
          sessionId: "sess_b",
          actualClosingCents: 5_000_000,
          denominationBreakdown: { "1000": 50 },
          currency: "HTG",
          operatorId: "emp_teller_b",
          operatorName: "Caissier B",
          operatorRole: "SENIOR_TELLER",
          operatorProfile: "teller",
          authenticatedUid: "emp_teller_b"
        } as any,
        currentSession: mockAdminStore.get("till_sessions/sess_b"),
        till: mockAdminStore.get("cash_tills/till_b"),
        tellerTxs: [],
        internalTransfers: [pendingTransfer],
        customerTransfers: [],
        existingVarianceGlExists: false,
        now: new Date().toISOString()
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeTruthy();
    expect(thrown.code).toBe("PENDING_TRANSFERS_BLOCKADE");
    expect(String(thrown.message)).toContain("TRF-20261221-BLK001");
    expect(String(thrown.message)).toContain("50");
  });

  // =========================================================================
  // 6. UI "TRANSFERTS À RECEVOIR" & FAIL-CLOSED ACTION BUTTONS
  // =========================================================================

  it("Renders 'Transferts à recevoir' with ACCEPTER/REJETER strictly for authorized destination recipient", () => {
    const incoming: InternalTransfer = {
      id: "trf_ui_1",
      reference: "TRF-20261221-UI0001",
      business_id: BIZ_ID,
      branch_id: BRANCH_1,
      source_type: "SAFE",
      source_id: "safe_main",
      source_name: "Coffre Principal",
      destination_type: "TILL",
      destination_id: "till_b",
      destination_name: "Caisse B",
      destination_owner_id: "emp_teller_b",
      currency: "HTG",
      amount_cents: 5_000_000,
      status: "PENDING_RECEIPT",
      description: "Alimentation caisse B matin",
      initiator_id: "user_owner_a",
      initiator_name: "Owner A",
      created_at: "2026-12-21T10:00:00.000Z"
    };

    // Authorized destination teller B SEES ACCEPTER & REJETER + full metadata
    const tellerBHtml = renderToStaticMarkup(
      React.createElement(ApprovalQueueWidget, {
        transfers: [incoming],
        currentUser: { id: "user_teller_b", name: "Caissier B", role: "SENIOR_TELLER", branch_id: BRANCH_1 },
        assignedTillIds: ["till_b"],
        onTransferUpdated: () => {}
      })
    );
    expect(tellerBHtml).toContain("Transferts à recevoir (1)");
    expect(tellerBHtml).toContain("TRF-20261221-UI0001");
    expect(tellerBHtml).toContain("Coffre Principal");
    expect(tellerBHtml).toContain("Caisse B");
    expect(tellerBHtml).toContain("Owner A");
    expect(tellerBHtml).toContain("ACCEPTER");
    expect(tellerBHtml).toContain("REJETER");

    // Sender (Owner A) does NOT see ACCEPTER/REJETER buttons
    const senderHtml = renderToStaticMarkup(
      React.createElement(ApprovalQueueWidget, {
        transfers: [incoming],
        currentUser: { id: "user_owner_a", name: "Owner A", role: "OWNER", branch_id: BRANCH_1 },
        assignedTillIds: [],
        onTransferUpdated: () => {}
      })
    );
    expect(senderHtml).toContain("Transferts à recevoir (1)");
    expect(senderHtml).not.toContain(">ACCEPTER<");
    expect(senderHtml).not.toContain(">REJETER<");

    // Auditor & wrong teller see NO decision buttons
    const auditorCheck = canActorDecideIncomingTransferInScope({
      transfer: incoming,
      actorId: "user_auditor",
      actorRole: "AUDITOR",
      assignedTillIds: []
    });
    expect(auditorCheck.allowed).toBe(false);

    const cardHtmlAuthorized = renderToStaticMarkup(
      React.createElement(TransferCardActionControls, {
        transfer: incoming,
        currentUser: { id: "user_teller_b", name: "Caissier B", role: "SENIOR_TELLER", branch_id: BRANCH_1 },
        assignedTillIds: ["till_b"],
        onTransferUpdated: () => {}
      })
    );
    expect(cardHtmlAuthorized).toContain("Accepter");
    expect(cardHtmlAuthorized).toContain("Rejeter");
  });
});
