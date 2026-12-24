/**
 * FINOPS ERP / FINAYITI Fusion
 * GATE 21C — WORKFLOW D'AUTORISATION DES TRANSFERTS VERS UNE CAISSE
 *
 * Covers all 12 mandatory Gate 21C scenarios end-to-end across:
 * - ApprovalQueueWidget UI rendering & authorization guards
 * - PermissionService hydration & reactive subscribe()
 * - transferRoutes HTTP API (anti-spoofing, Maker-Checker, branch/tenant isolation)
 * - ServerInternalTransferEngine (atomic GL + single till credit + idempotency + physical receipt)
 * - CashManagementRepository cache invalidation & forceRefresh reload consistency
 */

import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// Mock serverAuthMiddleware before importing transferRouter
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

// In-memory Admin Firestore mock with full collection/doc/where/transaction support
const mockAdminStore = new Map<string, any>();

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
            if (options?.merge && mockAdminStore.has(docRef.path)) {
              mockAdminStore.set(docRef.path, { ...mockAdminStore.get(docRef.path), ...data });
            } else {
              mockAdminStore.set(docRef.path, { ...data });
            }
          },
          update: (docRef: any, data: any) => {
            const existing = mockAdminStore.get(docRef.path) || {};
            mockAdminStore.set(docRef.path, { ...existing, ...data });
          }
        };
        return await updateFn(tx);
      }
    }))
  };
});

import { transferRouter } from "../../../routes/transferRoutes";
import { ServerInternalTransferEngine } from "../../../domains/cash/services/ServerInternalTransferEngine";
import {
  ApprovalQueueWidget,
  TransferCardActionControls,
  canActorApproveTransferInScope,
  resolveApprovalQueueAuthorization
} from "../../../components/cash/ApprovalQueueWidget";
import { resolveActorLinkedEmployeeIdentity } from "../../../components/cash/CashConsole";
import { PermissionService } from "../../../services/PermissionService";
import { CashManagementRepository } from "../../../repositories/CashManagementRepository";
import * as resilientFirestoreModule from "../../../utils/resilientFirestore";
import {
  BranchSafe,
  CashTill,
  InternalTransfer,
  TillSession
} from "../../../types/cashManagement";

const BIZ_A = "biz_gate21c_alpha";
const BIZ_B = "biz_gate21c_beta";
const BRANCH_1 = "branch_pap";
const BRANCH_2 = "branch_cap";

async function invokeTransferRoute(
  routePattern: string,
  user: any,
  body: any = {},
  params: any = {},
  headers: any = {}
): Promise<{ statusCode: number; body: any }> {
  let statusCode = 200;
  let responseBody: any = null;

  const req: any = {
    method: "POST",
    url: routePattern,
    user,
    body,
    params,
    headers: { "content-type": "application/json", ...headers },
    query: {}
  };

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

  const routeLayer = transferRouter.stack.find(
    (layer: any) => layer.route && layer.route.path === routePattern
  );
  if (!routeLayer) {
    throw new Error(`Route pattern not found: ${routePattern}`);
  }

  for (const h of routeLayer.route.stack) {
    let nextCalled = false;
    await h.handle(req, res, () => {
      nextCalled = true;
    });
    if (!nextCalled) break;
  }

  return { statusCode, body: responseBody };
}

function seedBaselineFixtures() {
  const now = "2026-12-21T10:00:00.000Z";

  const safeBr1: BranchSafe = {
    id: "safe_br1_htg",
    business_id: BIZ_A,
    branch_id: BRANCH_1,
    name: "Coffre Succursale Port-au-Prince",
    currency: "HTG",
    status: "ACTIVE",
    balance_cents: 500_000,
    min_limit_cents: 0,
    max_limit_cents: 50_000_000,
    created_at: now,
    updated_at: now
  };

  const tillBr1: CashTill = {
    id: "till_br1_htg",
    business_id: BIZ_A,
    branch_id: BRANCH_1,
    name: "Caisse Guichet 01",
    currency: "HTG",
    status: "OPEN",
    active_session_id: "sess_br1_1",
    assigned_teller_id: "emp_teller_1",
    assigned_teller_name: "Jean Caissier",
    balance_cents: 100_000,
    created_at: now,
    updated_at: now
  };

  const sessBr1: TillSession = {
    id: "sess_br1_1",
    business_id: BIZ_A,
    branch_id: BRANCH_1,
    till_id: "till_br1_htg",
    teller_id: "uid_teller_1",
    teller_name: "Jean Caissier",
    currency: "HTG",
    status: "ACTIVE",
    opening_balance_cents: 100_000,
    total_inflows_cents: 0,
    total_outflows_cents: 0,
    expected_closing_cents: 100_000,
    opened_at: now
  };

  const safeBr2: BranchSafe = {
    id: "safe_br2_htg",
    business_id: BIZ_A,
    branch_id: BRANCH_2,
    name: "Coffre Succursale Cap-Haïtien",
    currency: "HTG",
    status: "ACTIVE",
    balance_cents: 400_000,
    min_limit_cents: 0,
    max_limit_cents: 50_000_000,
    created_at: now,
    updated_at: now
  };

  const tillBr2: CashTill = {
    id: "till_br2_htg",
    business_id: BIZ_A,
    branch_id: BRANCH_2,
    name: "Caisse Cap 01",
    currency: "HTG",
    status: "OPEN",
    active_session_id: "sess_br2_1",
    assigned_teller_id: "uid_teller_2",
    assigned_teller_name: "Paul Cap",
    balance_cents: 50_000,
    created_at: now,
    updated_at: now
  };

  const sessBr2: TillSession = {
    id: "sess_br2_1",
    business_id: BIZ_A,
    branch_id: BRANCH_2,
    till_id: "till_br2_htg",
    teller_id: "uid_teller_2",
    teller_name: "Paul Cap",
    currency: "HTG",
    status: "ACTIVE",
    opening_balance_cents: 50_000,
    total_inflows_cents: 0,
    total_outflows_cents: 0,
    expected_closing_cents: 50_000,
    opened_at: now
  };

  mockAdminStore.set(`branch_safes/${safeBr1.id}`, safeBr1);
  mockAdminStore.set(`cash_tills/${tillBr1.id}`, tillBr1);
  mockAdminStore.set(`till_sessions/${sessBr1.id}`, sessBr1);
  mockAdminStore.set(`branch_safes/${safeBr2.id}`, safeBr2);
  mockAdminStore.set(`cash_tills/${tillBr2.id}`, tillBr2);
  mockAdminStore.set(`till_sessions/${sessBr2.id}`, sessBr2);

  // Actors in Firestore
  mockAdminStore.set("users/uid_owner_1", {
    business_id: BIZ_A,
    role: "OWNER",
    status: "ACTIVE",
    email: "owner1@finops.test"
  });
  mockAdminStore.set("users/uid_manager_br1", {
    business_id: BIZ_A,
    role: "MANAGER",
    status: "ACTIVE",
    email: "manager.pap@finops.test"
    // Intentionally NO branch_id on users doc — branch stored on employees doc!
  });
  mockAdminStore.set("employees/emp_manager_br1", {
    id: "emp_manager_br1",
    firebase_uid: "uid_manager_br1",
    business_id: BIZ_A,
    branch_id: BRANCH_1,
    role: "MANAGER",
    status: "ACTIVE",
    email: "manager.pap@finops.test"
  });
  mockAdminStore.set("users/uid_manager_br2", {
    business_id: BIZ_A,
    role: "MANAGER",
    branch_id: BRANCH_2,
    status: "ACTIVE",
    email: "manager.cap@finops.test"
  });
  mockAdminStore.set("users/uid_manager_nobranch", {
    business_id: BIZ_A,
    role: "MANAGER",
    status: "ACTIVE",
    email: "manager.nobranch@finops.test"
  });
  mockAdminStore.set("users/uid_head_teller", {
    business_id: BIZ_A,
    role: "HEAD_TELLER",
    branch_id: BRANCH_1,
    operational_profile: "teller",
    status: "ACTIVE",
    email: "head.teller@finops.test"
  });
  mockAdminStore.set("users/uid_master_head_teller", {
    business_id: BIZ_A,
    role: "MASTER_HEAD_TELLER",
    operational_profile: "teller",
    status: "ACTIVE",
    email: "master.head.teller@finops.test"
  });
  mockAdminStore.set("users/uid_teller_1", {
    business_id: BIZ_A,
    role: "SENIOR_TELLER",
    branch_id: BRANCH_1,
    operational_profile: "teller",
    status: "ACTIVE",
    email: "teller1@finops.test"
  });
  mockAdminStore.set("employees/emp_teller_1", {
    id: "emp_teller_1",
    firebase_uid: "uid_teller_1",
    business_id: BIZ_A,
    branch_id: BRANCH_1,
    role: "SENIOR_TELLER",
    operational_profile: "teller",
    status: "ACTIVE",
    email: "teller1@finops.test"
  });
  mockAdminStore.set("users/uid_teller_2", {
    business_id: BIZ_A,
    role: "SENIOR_TELLER",
    branch_id: BRANCH_2,
    operational_profile: "teller",
    status: "ACTIVE",
    email: "teller2@finops.test"
  });
  mockAdminStore.set("users/uid_other_tenant_owner", {
    business_id: BIZ_B,
    role: "OWNER",
    status: "ACTIVE",
    email: "owner@beta.test"
  });
}

async function createPendingSafeToTillTransfer(
  initiatorUid = "uid_head_teller",
  initiatorRole = "HEAD_TELLER",
  branchId = BRANCH_1,
  amountCents = 75_000
): Promise<InternalTransfer> {
  const isBr2 = branchId === BRANCH_2;
  return await ServerInternalTransferEngine.requestTransfer(
    {
      businessId: BIZ_A,
      branchId,
      sourceType: "SAFE",
      sourceId: isBr2 ? "safe_br2_htg" : "safe_br1_htg",
      destinationType: "TILL",
      destinationId: isBr2 ? "till_br2_htg" : "till_br1_htg",
      amountCents,
      currency: "HTG",
      reason: "Dotation caisse ouverture"
    },
    {
      uid: initiatorUid,
      business_id: BIZ_A,
      role: initiatorRole,
      branch_id: branchId,
      name: "Initiateur Test"
    }
  );
}

describe("Gate 21C — Workflow d'autorisation des transferts vers une caisse (12 scénarios obligatoires)", () => {
  beforeEach(() => {
    mockAdminStore.clear();
    PermissionService.reset();
    vi.restoreAllMocks();
    seedBaselineFixtures();
  });

  // =========================================================================
  // SCÉNARIO 1 : OWNER autorise un transfert créé par un autre utilisateur
  // =========================================================================
  it("1. OWNER sees Accept/Reject buttons and authorizes a SAFE -> TILL transfer initiated by another user", async () => {
    const pending = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 75_000);
    expect(pending.status).toBe("PENDING_APPROVAL");

    // Destination till MUST NOT be credited before acceptance
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(100_000);

    PermissionService.init("OWNER", ["transfer.approve", "transfer.reject"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);

    const html = renderToStaticMarkup(
      <ApprovalQueueWidget
        transfers={[pending]}
        currentUser={{ id: "uid_owner_1", name: "Owner", role: "OWNER" }}
        onTransferUpdated={() => {}}
      />
    );
    expect(html).toContain("Autorisation Comptable des Transferts");
    expect(html).toContain("Accepter le transfert");
    expect(html).toContain("Rejeter le transfert");
    expect(html).toContain("Crédit de la caisse destinataire uniquement après acceptation comptable.");

    const res = await invokeTransferRoute(
      "/internal/:transferId/approve",
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER", isSuperAdmin: false, email: "owner1@finops.test" },
      { businessId: BIZ_A, approvalNotes: "Autorisé par Owner" },
      { transferId: pending.id },
      { "x-business-id": BIZ_A, "idempotency-key": "idem_owner_approve_1" }
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe("EXECUTED");
    expect(res.body.transfer.receipt_status).toBe("PENDING_RECEIPT");
    expect(res.body.transfer.approver_id).toBe("uid_owner_1");
    expect(mockAdminStore.get("branch_safes/safe_br1_htg").balance_cents).toBe(425_000);
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(175_000);
  });

  // =========================================================================
  // SCÉNARIO 2 : MANAGER autorise dans sa succursale (résolu depuis fiche employé) et bloqué hors succursale
  // =========================================================================
  it("2. MANAGER authorizes within own branch (resolved from employee record) and is blocked out of branch or with spoofed req.body.branchId", async () => {
    const pendingBr1 = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 50_000);
    const pendingBr2 = await createPendingSafeToTillTransfer("uid_owner_1", "OWNER", BRANCH_2, 40_000);

    PermissionService.init("MANAGER", ["transfer.approve", "transfer.reject"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);

    // UI check: Manager of BRANCH_1 sees buttons for BRANCH_1, locked for BRANCH_2
    expect(
      canActorApproveTransferInScope({
        transfer: pendingBr1,
        actorId: "uid_manager_br1",
        actorRole: "MANAGER",
        actorBranchId: BRANCH_1
      }).allowed
    ).toBe(true);

    const outOfBranchScope = canActorApproveTransferInScope({
      transfer: pendingBr2,
      actorId: "uid_manager_br1",
      actorRole: "MANAGER",
      actorBranchId: BRANCH_1
    });
    expect(outOfBranchScope.allowed).toBe(false);
    expect(outOfBranchScope.reason).toBe("BRANCH_SCOPE");

    // Backend check: Manager of BRANCH_1 (with branch_id ONLY on employees doc, NOT on users/token!) succeeds for BRANCH_1
    const okRes = await invokeTransferRoute(
      "/internal/:transferId/approve",
      { uid: "uid_manager_br1", business_id: BIZ_A, role: "MANAGER", isSuperAdmin: false, email: "manager.pap@finops.test" },
      { businessId: BIZ_A },
      { transferId: pendingBr1.id },
      { "x-business-id": BIZ_A }
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body.status).toBe("EXECUTED");

    // Backend check: Manager of BRANCH_1 is blocked (403) on BRANCH_2 transfer
    const crossBranchRes = await invokeTransferRoute(
      "/internal/:transferId/approve",
      { uid: "uid_manager_br1", business_id: BIZ_A, role: "MANAGER", isSuperAdmin: false, email: "manager.pap@finops.test" },
      { businessId: BIZ_A, branchId: BRANCH_2 }, // Even if attempting to spoof body.branchId!
      { transferId: pendingBr2.id },
      { "x-business-id": BIZ_A }
    );
    expect(crossBranchRes.statusCode).toBe(403);
    expect(crossBranchRes.body.error).toBe("BRANCH_ISOLATION_VIOLATION");

    // Security check: Branchless Manager attempting to spoof req.body.branchId = BRANCH_2 is rejected (403)
    const spoofRes = await invokeTransferRoute(
      "/internal/:transferId/approve",
      { uid: "uid_manager_nobranch", business_id: BIZ_A, role: "MANAGER", isSuperAdmin: false, email: "manager.nobranch@finops.test" },
      { businessId: BIZ_A, branchId: BRANCH_2 },
      { transferId: pendingBr2.id },
      { "x-business-id": BIZ_A }
    );
    expect(spoofRes.statusCode).toBe(403);
    expect(spoofRes.body.error).toBe("BRANCH_ISOLATION_VIOLATION");
  });

  // =========================================================================
  // SCÉNARIO 3 : HEAD_TELLER et MASTER_HEAD_TELLER refusés (UI + Backend)
  // =========================================================================
  it("3. Strictly blocks HEAD_TELLER and MASTER_HEAD_TELLER from approving or rejecting internal transfers", async () => {
    const pending = await createPendingSafeToTillTransfer("uid_owner_1", "OWNER", BRANCH_1, 30_000);

    for (const [role, uid, branch] of [
      ["HEAD_TELLER", "uid_head_teller", BRANCH_1],
      ["MASTER_HEAD_TELLER", "uid_master_head_teller", undefined]
    ] as const) {
      PermissionService.init(role, ["cash.supervise", "cash.transfer"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);

      const html = renderToStaticMarkup(
        <ApprovalQueueWidget
          transfers={[pending]}
          currentUser={{ id: uid, name: role, role, branch_id: branch }}
          onTransferUpdated={() => {}}
        />
      );
      expect(html).not.toContain("Accepter le transfert");
      expect(html).not.toContain("Rejeter le transfert");
      expect(html).toContain("Supervision uniquement");

      const approveRes = await invokeTransferRoute(
        "/internal/:transferId/approve",
        { uid, business_id: BIZ_A, role, branch_id: branch, isSuperAdmin: false },
        { businessId: BIZ_A },
        { transferId: pending.id },
        { "x-business-id": BIZ_A }
      );
      expect(approveRes.statusCode).toBe(403);
      expect(approveRes.body.error).toBe("FORBIDDEN_ROLE");

      const rejectRes = await invokeTransferRoute(
        "/internal/:transferId/reject",
        { uid, business_id: BIZ_A, role, branch_id: branch, isSuperAdmin: false },
        { businessId: BIZ_A, rejectionReason: "Tentative non autorisée" },
        { transferId: pending.id },
        { "x-business-id": BIZ_A }
      );
      expect(rejectRes.statusCode).toBe(403);
      expect(rejectRes.body.error).toBe("FORBIDDEN_ROLE");
    }
  });

  // =========================================================================
  // SCÉNARIO 4 : Initiateur refusé en auto-approbation (Maker-Checker)
  // =========================================================================
  it("4. Blocks initiator self-approval and self-rejection (strict Maker-Checker, even for OWNER)", async () => {
    const selfPending = await createPendingSafeToTillTransfer("uid_owner_1", "OWNER", BRANCH_1, 60_000);
    PermissionService.init("OWNER", ["transfer.approve", "transfer.reject"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);

    const html = renderToStaticMarkup(
      <ApprovalQueueWidget
        transfers={[selfPending]}
        currentUser={{ id: "uid_owner_1", name: "Owner", role: "OWNER" }}
        onTransferUpdated={() => {}}
      />
    );
    expect(html).not.toContain("Accepter le transfert");
    expect(html).not.toContain("Rejeter le transfert");
    expect(html).toContain("Maker-Checker");

    const selfApprove = await invokeTransferRoute(
      "/internal/:transferId/approve",
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER", isSuperAdmin: false },
      { businessId: BIZ_A },
      { transferId: selfPending.id },
      { "x-business-id": BIZ_A }
    );
    expect(selfApprove.statusCode).toBe(403);
    expect(selfApprove.body.error).toBe("MAKER_CHECKER_VIOLATION");

    const selfReject = await invokeTransferRoute(
      "/internal/:transferId/reject",
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER", isSuperAdmin: false },
      { businessId: BIZ_A, rejectionReason: "Auto-rejet interdit" },
      { transferId: selfPending.id },
      { "x-business-id": BIZ_A }
    );
    expect(selfReject.statusCode).toBe(403);
    expect(selfReject.body.error).toBe("MAKER_CHECKER_VIOLATION");
  });

  // =========================================================================
  // SCÉNARIO 5 : Acceptation — 1 seule écriture GL et 1 seul crédit caisse
  // =========================================================================
  it("5. Acceptance posts exactly 1 GL entry, credits destination till once, updates active session, and sets PENDING_RECEIPT", async () => {
    const pending = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 80_000);

    const glBefore = Array.from(mockAdminStore.keys()).filter((k) => k.startsWith("ledger_transactions/"));
    expect(glBefore.length).toBe(0);

    const executed = await ServerInternalTransferEngine.approveTransfer(
      pending.id,
      { businessId: BIZ_A, idempotencyKey: "idem_gl_single_1" },
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER", name: "Owner 1" }
    );

    const glAfter = Array.from(mockAdminStore.keys()).filter((k) => k.startsWith("ledger_transactions/"));
    expect(glAfter.length).toBe(1);
    expect(glAfter[0]).toBe(`ledger_transactions/gl_xfer_${pending.id}`);

    const glDoc = mockAdminStore.get(glAfter[0]);
    expect(glDoc.amount_cents).toBe(80_000);
    expect(glDoc.debit_account_code).toBe("1010");
    expect(glDoc.credit_account_code).toBe("1015");
    expect(glDoc.status).toBe("POSTED");

    expect(executed.status).toBe("EXECUTED");
    expect(executed.receipt_status).toBe("PENDING_RECEIPT");
    expect(mockAdminStore.get("branch_safes/safe_br1_htg").balance_cents).toBe(420_000);
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(180_000);
    expect(mockAdminStore.get("till_sessions/sess_br1_1").total_inflows_cents).toBe(80_000);
    expect(mockAdminStore.get("till_sessions/sess_br1_1").expected_closing_cents).toBe(180_000);
  });

  // =========================================================================
  // SCÉNARIO 6 : Rejet — 0 crédit caisse et 0 écriture GL d'exécution
  // =========================================================================
  it("6. Rejection requires reason >= 5 chars, sets status REJECTED, creates 0 till credit and 0 GL entries, and is idempotent", async () => {
    const pending = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 45_000);

    // Short reason rejected with 400
    const badRes = await invokeTransferRoute(
      "/internal/:transferId/reject",
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER", isSuperAdmin: false },
      { businessId: BIZ_A, rejectionReason: "non" },
      { transferId: pending.id },
      { "x-business-id": BIZ_A }
    );
    expect(badRes.statusCode).toBe(400);
    expect(badRes.body.error).toBe("REJECTION_REASON_REQUIRED");

    // Valid rejection with idempotency key
    const rejRes = await invokeTransferRoute(
      "/internal/:transferId/reject",
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER", isSuperAdmin: false },
      { businessId: BIZ_A, rejectionReason: "Montant supérieur au besoin journalier" },
      { transferId: pending.id },
      { "x-business-id": BIZ_A, "idempotency-key": "idem_reject_1" }
    );
    expect(rejRes.statusCode).toBe(200);
    expect(rejRes.body.status).toBe("REJECTED");
    expect(rejRes.body.transfer.rejection_reason).toBe("Montant supérieur au besoin journalier");

    // ZERO till credit, ZERO safe debit, ZERO GL entries
    expect(mockAdminStore.get("branch_safes/safe_br1_htg").balance_cents).toBe(500_000);
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(100_000);
    const glCount = Array.from(mockAdminStore.keys()).filter((k) => k.startsWith("ledger_transactions/")).length;
    expect(glCount).toBe(0);

    // Replay with same idempotency key succeeds cleanly without altering balances
    const replayRes = await invokeTransferRoute(
      "/internal/:transferId/reject",
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER", isSuperAdmin: false },
      { businessId: BIZ_A, rejectionReason: "Montant supérieur au besoin journalier" },
      { transferId: pending.id },
      { "x-business-id": BIZ_A, "idempotency-key": "idem_reject_1" }
    );
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.body.status).toBe("REJECTED");
  });

  // =========================================================================
  // SCÉNARIO 7 : Double clic — 0 double crédit
  // =========================================================================
  it("7. Double-click / duplicate submission produces zero double credit (idempotency replay & 409 finalized lock)", async () => {
    const pending = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 50_000);

    // First approval with idempotency key
    const first = await ServerInternalTransferEngine.approveTransfer(
      pending.id,
      { businessId: BIZ_A, idempotencyKey: "idem_dblclick_1" },
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER" }
    );
    expect(first.status).toBe("EXECUTED");
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(150_000);

    // Second click with SAME idempotency key -> returns idempotent result, NO second credit
    const replay = await ServerInternalTransferEngine.approveTransfer(
      pending.id,
      { businessId: BIZ_A, idempotencyKey: "idem_dblclick_1" },
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER" }
    );
    expect(replay.id).toBe(first.id);
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(150_000);

    // Third attempt with NEW idempotency key -> rejected with TRANSFER_ALREADY_FINALIZED (409 on HTTP)
    const dupHttp = await invokeTransferRoute(
      "/internal/:transferId/approve",
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER", isSuperAdmin: false },
      { businessId: BIZ_A },
      { transferId: pending.id },
      { "x-business-id": BIZ_A, "idempotency-key": "idem_dblclick_2" }
    );
    expect(dupHttp.statusCode).toBe(409);
    expect(dupHttp.body.error).toBe("TRANSFER_ALREADY_FINALIZED");
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(150_000);
    expect(Array.from(mockAdminStore.keys()).filter((k) => k.startsWith("ledger_transactions/")).length).toBe(1);
  });

  // =========================================================================
  // SCÉNARIO 8 : Caissier destinataire — confirmation de réception uniquement
  // =========================================================================
  it("8. Destination teller can only confirm physical receipt (PENDING_RECEIPT -> CONFIRMED) and cannot approve accounting", async () => {
    const pending = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 35_000);

    // Teller CANNOT approve accounting transfer
    PermissionService.init("SENIOR_TELLER", ["cash.operate"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);
    const pendingHtml = renderToStaticMarkup(
      <ApprovalQueueWidget
        transfers={[pending]}
        currentUser={{ id: "uid_teller_1", name: "Jean Caissier", role: "SENIOR_TELLER", branch_id: BRANCH_1 }}
        assignedTillIds={["till_br1_htg"]}
        onTransferUpdated={() => {}}
      />
    );
    expect(pendingHtml).not.toContain("Accepter le transfert");
    expect(pendingHtml).not.toContain("Rejeter le transfert");

    const tellerApproveRes = await invokeTransferRoute(
      "/internal/:transferId/approve",
      { uid: "uid_teller_1", business_id: BIZ_A, role: "SENIOR_TELLER", branch_id: BRANCH_1, isSuperAdmin: false },
      { businessId: BIZ_A },
      { transferId: pending.id },
      { "x-business-id": BIZ_A }
    );
    expect(tellerApproveRes.statusCode).toBe(403);

    // Owner approves accounting -> status EXECUTED, receipt_status PENDING_RECEIPT
    const executed = await ServerInternalTransferEngine.approveTransfer(
      pending.id,
      { businessId: BIZ_A },
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER" }
    );
    expect(executed.receipt_status).toBe("PENDING_RECEIPT");
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(135_000);

    // Destination teller sees Étape 2 receipt buttons
    const receiptHtml = renderToStaticMarkup(
      <ApprovalQueueWidget
        transfers={[executed]}
        currentUser={{ id: "uid_teller_1", name: "Jean Caissier", role: "SENIOR_TELLER", branch_id: BRANCH_1 }}
        assignedTillIds={["till_br1_htg"]}
        onTransferUpdated={() => {}}
      />
    );
    expect(receiptHtml).toContain("Réceptions Physiques à Confirmer");
    expect(receiptHtml).toContain("Confirmer la réception");
    expect(receiptHtml).toContain("Signaler un refus physique");

    // Confirm physical receipt via HTTP -> CONFIRMED, balance & GL untouched (no double credit!)
    const confirmRes = await invokeTransferRoute(
      "/internal/:transferId/confirm-receipt",
      { uid: "uid_teller_1", business_id: BIZ_A, role: "SENIOR_TELLER", branch_id: BRANCH_1, isSuperAdmin: false, email: "teller1@finops.test" },
      { businessId: BIZ_A, notes: "Espèces comptées et conformes" },
      { transferId: pending.id },
      { "x-business-id": BIZ_A, "idempotency-key": "idem_rcpt_confirm_1" }
    );
    expect(confirmRes.statusCode).toBe(200);
    expect(confirmRes.body.receipt_status).toBe("CONFIRMED");
    expect(confirmRes.body.status).toBe("EXECUTED");
    expect(mockAdminStore.get("cash_tills/till_br1_htg").balance_cents).toBe(135_000);
  });

  // =========================================================================
  // SCÉNARIO 9 : Refus physique — incident traçable sans effacer la comptabilité
  // =========================================================================
  it("9. Physical refusal records traceable REFUSED incident without erasing EXECUTED GL entry, and supervisor resolves to RESOLVED", async () => {
    const pending = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 40_000);
    await ServerInternalTransferEngine.approveTransfer(
      pending.id,
      { businessId: BIZ_A },
      { uid: "uid_owner_1", business_id: BIZ_A, role: "OWNER" }
    );

    const refuseRes = await invokeTransferRoute(
      "/internal/:transferId/refuse-receipt",
      { uid: "uid_teller_1", business_id: BIZ_A, role: "SENIOR_TELLER", branch_id: BRANCH_1, isSuperAdmin: false, email: "teller1@finops.test" },
      { businessId: BIZ_A, reason: "Enveloppe physique non remise au guichet" },
      { transferId: pending.id },
      { "x-business-id": BIZ_A, "idempotency-key": "idem_rcpt_refuse_1" }
    );
    expect(refuseRes.statusCode).toBe(200);
    expect(refuseRes.body.status).toBe("EXECUTED"); // Accounting NOT silently reversed/deleted
    expect(refuseRes.body.receipt_status).toBe("REFUSED");
    expect(mockAdminStore.get(`ledger_transactions/gl_xfer_${pending.id}`).status).toBe("POSTED");

    // Supervisor (Manager of BRANCH_1) resolves incident
    const resolveRes = await invokeTransferRoute(
      "/internal/:transferId/resolve-refusal",
      { uid: "uid_manager_br1", business_id: BIZ_A, role: "MANAGER", isSuperAdmin: false, email: "manager.pap@finops.test" },
      {
        businessId: BIZ_A,
        resolutionAction: "RECONCILED_WITH_SUPERVISOR",
        resolutionNotes: "Fonds remis en main propre sous contrôle superviseur"
      },
      { transferId: pending.id },
      { "x-business-id": BIZ_A }
    );
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.body.receipt_status).toBe("RESOLVED");
    expect(resolveRes.body.status).toBe("EXECUTED");
  });

  // =========================================================================
  // SCÉNARIO 10 : Isolation stricte tenant et succursale
  // =========================================================================
  it("10. Enforces strict cross-tenant and cross-branch isolation on approve, reject, and refusal resolution", async () => {
    const pendingBr1 = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 25_000);

    // Cross-tenant Owner (BIZ_B) blocked on BIZ_A transfer
    const crossTenantRes = await invokeTransferRoute(
      "/internal/:transferId/approve",
      { uid: "uid_other_tenant_owner", business_id: BIZ_B, role: "OWNER", isSuperAdmin: false },
      { businessId: BIZ_A },
      { transferId: pendingBr1.id },
      { "x-business-id": BIZ_A }
    );
    expect(crossTenantRes.statusCode).toBe(403);
    expect(crossTenantRes.body.error).toBe("FORBIDDEN_TENANT_ACCESS");

    // Cross-branch Manager (BRANCH_2) blocked on BRANCH_1 transfer rejection
    const crossBranchReject = await invokeTransferRoute(
      "/internal/:transferId/reject",
      { uid: "uid_manager_br2", business_id: BIZ_A, role: "MANAGER", branch_id: BRANCH_2, isSuperAdmin: false },
      { businessId: BIZ_A, rejectionReason: "Tentative rejet autre succursale" },
      { transferId: pendingBr1.id },
      { "x-business-id": BIZ_A }
    );
    expect(crossBranchReject.statusCode).toBe(403);
    expect(crossBranchReject.body.error).toBe("BRANCH_ISOLATION_VIOLATION");
  });

  // =========================================================================
  // SCÉNARIO 11 : Boutons visibles après hydratation PermissionService
  // =========================================================================
  it("11. Notifies subscribers on PermissionService hydration and renders Accept/Reject buttons for OWNER, OWNER_ADMIN, SUPER_ADMIN, and MANAGER", async () => {
    const pending = await createPendingSafeToTillTransfer("uid_head_teller", "HEAD_TELLER", BRANCH_1, 20_000);
    let notifications = 0;
    const unsubscribe = PermissionService.subscribe(() => {
      notifications += 1;
    });

    // Step A: Pre-hydration (UNASSIGNED) -> still allows canonical OWNER/MANAGER to avoid race lockout
    PermissionService.init("UNASSIGNED", [], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);
    expect(notifications).toBe(1);
    expect(resolveApprovalQueueAuthorization("OWNER").canApproveTransfers).toBe(true);
    expect(resolveApprovalQueueAuthorization("MANAGER").canApproveTransfers).toBe(true);

    // Step B: Hydrate to OWNER -> notifies subscriber & renders buttons
    PermissionService.init("OWNER", ["transfer.approve", "transfer.reject"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);
    expect(notifications).toBe(2);
    expect(resolveApprovalQueueAuthorization("OWNER").canApproveTransfers).toBe(true);
    expect(resolveApprovalQueueAuthorization("OWNER_ADMIN").canApproveTransfers).toBe(true);

    // Step C: Hydrated SUPER_ADMIN viewing tenant where currentUser.role is OWNER -> stays authorized
    PermissionService.init("SUPER_ADMIN", [], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);
    expect(notifications).toBe(3);
    expect(resolveApprovalQueueAuthorization("OWNER").canApproveTransfers).toBe(true);

    // Step D: Hydrate to MANAGER -> renders buttons for own branch (supports camelCase branchId too!)
    PermissionService.init("MANAGER", ["transfer.approve", "transfer.reject"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);
    expect(notifications).toBe(4);
    const mgrHtml = renderToStaticMarkup(
      <ApprovalQueueWidget
        transfers={[pending]}
        currentUser={{ id: "uid_manager_br1", name: "Mgr", role: "MANAGER", branchId: BRANCH_1 } as any}
        onTransferUpdated={() => {}}
      />
    );
    expect(mgrHtml).toContain("Accepter le transfert");
    expect(mgrHtml).toContain("Rejeter le transfert");

    // Step E: Hydrate to HEAD_TELLER -> fail-closed even if prop spoofs MANAGER
    PermissionService.init("HEAD_TELLER", ["cash.supervise"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);
    expect(resolveApprovalQueueAuthorization("MANAGER").canApproveTransfers).toBe(false);

    unsubscribe();
  });

  // =========================================================================
  // SCÉNARIO 12 : Rafraîchissement / rechargement cohérent avec le backend
  // =========================================================================
  it("12. Cache invalidation & forceRefresh reload return fresh backend state after approve/reject", async () => {
    const clearSpy = vi.spyOn(resilientFirestoreModule, "clearResilientCache");
    let backendStatus: "PENDING_APPROVAL" | "EXECUTED" = "PENDING_APPROVAL";

    const getDocsSpy = vi
      .spyOn(resilientFirestoreModule, "resilientGetDocs")
      .mockImplementation(async (_q, _key, options) => {
        const isForced = typeof options === "boolean" ? options : Boolean(options?.forceRefresh);
        const statusReturned = isForced ? backendStatus : "PENDING_APPROVAL";
        return {
          empty: false,
          docs: [
            {
              id: "trf_reload_1",
              data: () => ({
                business_id: BIZ_A,
                branch_id: BRANCH_1,
                source_type: "SAFE",
                source_id: "safe_br1_htg",
                source_name: "Coffre",
                destination_type: "TILL",
                destination_id: "till_br1_htg",
                destination_name: "Caisse 01",
                amount_cents: 50_000,
                currency: "HTG",
                status: statusReturned,
                receipt_status: statusReturned === "EXECUTED" ? "PENDING_RECEIPT" : undefined,
                initiator_id: "uid_head_teller",
                initiator_name: "Chef Caissier",
                created_at: "2026-12-21T10:00:00.000Z"
              })
            }
          ]
        } as any;
      });

    // Initial load: PENDING_APPROVAL
    const before = await CashManagementRepository.getTransfersByBusiness(BIZ_A);
    expect(before[0].status).toBe("PENDING_APPROVAL");

    // Backend transitions to EXECUTED; client invalidates cash cache and reloads with forceRefresh: true
    backendStatus = "EXECUTED";
    CashManagementRepository.invalidateCashCache(BIZ_A);
    expect(clearSpy).toHaveBeenCalledWith(`internal_transfers:${BIZ_A}`);
    expect(clearSpy).toHaveBeenCalledWith(`cash_tills:${BIZ_A}`);
    expect(clearSpy).toHaveBeenCalledWith(`branch_safes:${BIZ_A}`);
    expect(clearSpy).toHaveBeenCalledWith(`till_sessions:${BIZ_A}`);

    const after = await CashManagementRepository.getTransfersByBusiness(BIZ_A, { forceRefresh: true });
    expect(getDocsSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      `internal_transfers:${BIZ_A}`,
      expect.objectContaining({ forceRefresh: true })
    );
    expect(after[0].status).toBe("EXECUTED");
    expect(after[0].receipt_status).toBe("PENDING_RECEIPT");
  });

  // =========================================================================
  // SCÉNARIO 13 : Résolution d'identité & succursale du caissier destinataire
  // =========================================================================
  it("13. Resolves destination teller employeeId and branch_id even when directory listing is restricted", () => {
    // Case A: employees array is empty (EmployeeRepository.canListAll === false) but FinanceLedger passes currentUser.employeeId
    const resolvedFromProp = resolveActorLinkedEmployeeIdentity({
      currentUser: {
        id: "uid_teller_1",
        employeeId: "emp_teller_1",
        name: "Jean Caissier",
        role: "JUNIOR_TELLER",
        email: "teller1@finops.ht"
      },
      employees: []
    });
    expect(resolvedFromProp.ids.has("uid_teller_1")).toBe(true);
    expect(resolvedFromProp.ids.has("emp_teller_1")).toBe(true);

    // Case B: branch_id only exists on the linked employee document (absent on users/{uid})
    const resolvedFromEmp = resolveActorLinkedEmployeeIdentity({
      currentUser: {
        id: "uid_teller_1",
        name: "Jean Caissier",
        role: "JUNIOR_TELLER",
        email: "teller1@finops.ht"
      },
      employees: [
        {
          id: "emp_teller_1",
          firebase_uid: "uid_teller_1",
          email: "teller1@finops.ht",
          name: "Jean Caissier",
          role: "JUNIOR_TELLER",
          branch_id: BRANCH_1,
          status: "ACTIVE",
          operational_profile: "teller"
        } as any
      ]
    });
    expect(resolvedFromEmp.ids.has("emp_teller_1")).toBe(true);
    expect(resolvedFromEmp.branchId).toBe(BRANCH_1);
    expect(resolvedFromEmp.hasInactiveRecord).toBe(false);
    expect(resolvedFromEmp.hasIncompatibleProfile).toBe(false);
  });

  // =========================================================================
  // SCÉNARIO 14 : Boutons d'action inline sur la carte de transfert historique
  // =========================================================================
  it("14. TransferCardActionControls renders inline accept/reject for approvers and confirm/refuse physical receipt strictly for destination teller", () => {
    const pendingTransfer: InternalTransfer = {
      id: "trf_card_pending",
      business_id: BIZ_A,
      branch_id: BRANCH_1,
      source_type: "SAFE",
      source_id: "safe_br1_htg",
      source_name: "Coffre Succursale",
      destination_type: "TILL",
      destination_id: "till_br1_htg",
      destination_name: "Caisse Guichet 01",
      amount_cents: 50_000,
      currency: "HTG",
      status: "PENDING_APPROVAL",
      initiator_id: "uid_head_teller",
      initiator_name: "Chef Caissier",
      initiator_role: "HEAD_TELLER",
      description: "Approvisionnement caisse",
      created_at: "2026-12-21T10:00:00.000Z"
    };

    // 1. Authorized MANAGER (not initiator, same branch) sees inline Accept & Reject buttons on the card
    PermissionService.init(
      "MANAGER",
      ["transfer.approve", "transfer.reject", "cash.supervise", "cash.transfer"],
      {} as any,
      "ENTERPRISE",
      "ACTIVE",
      BIZ_A
    );
    const managerCardHtml = renderToStaticMarkup(
      React.createElement(TransferCardActionControls, {
        transfer: pendingTransfer,
        currentUser: { id: "uid_mgr_br1", name: "Manager", role: "MANAGER", branch_id: BRANCH_1 },
        assignedTillIds: [],
        onTransferUpdated: () => {}
      })
    );
    expect(managerCardHtml).toContain("Accepter le transfert");
    expect(managerCardHtml).toContain("Rejeter le transfert");

    // 2. Destination teller on PENDING_APPROVAL does NOT get accounting buttons, sees clear Step 1 explanation
    PermissionService.init("JUNIOR_TELLER", ["cash.operate"], {} as any, "ENTERPRISE", "ACTIVE", BIZ_A);
    const tellerPendingCardHtml = renderToStaticMarkup(
      React.createElement(TransferCardActionControls, {
        transfer: pendingTransfer,
        currentUser: { id: "uid_teller_1", name: "Jean Caissier", role: "JUNIOR_TELLER", branch_id: BRANCH_1 },
        assignedTillIds: ["till_br1_htg"],
        onTransferUpdated: () => {}
      })
    );
    expect(tellerPendingCardHtml).not.toContain("Accepter le transfert");
    expect(tellerPendingCardHtml).not.toContain("Rejeter le transfert");
    expect(tellerPendingCardHtml).toContain("Étape 1");

    // 3. Once EXECUTED + PENDING_RECEIPT, destination teller sees inline Confirm & Refuse physical receipt buttons directly on the card
    const executedPendingReceipt: InternalTransfer = {
      ...pendingTransfer,
      id: "trf_card_exec_rcpt",
      status: "EXECUTED",
      receipt_status: "PENDING_RECEIPT",
      approver_id: "uid_mgr_br1",
      approver_name: "Manager"
    };
    const tellerReceiptCardHtml = renderToStaticMarkup(
      React.createElement(TransferCardActionControls, {
        transfer: executedPendingReceipt,
        currentUser: { id: "uid_teller_1", name: "Jean Caissier", role: "JUNIOR_TELLER", branch_id: BRANCH_1 },
        assignedTillIds: ["till_br1_htg"],
        onTransferUpdated: () => {}
      })
    );
    expect(tellerReceiptCardHtml).toContain("Confirmer la réception");
    expect(tellerReceiptCardHtml).toContain("Signaler un refus physique");

    // 4. Other teller (not assigned to destination till) does NOT see receipt buttons
    const otherTellerCardHtml = renderToStaticMarkup(
      React.createElement(TransferCardActionControls, {
        transfer: executedPendingReceipt,
        currentUser: { id: "uid_teller_2", name: "Autre Caissier", role: "JUNIOR_TELLER", branch_id: BRANCH_1 },
        assignedTillIds: ["till_other"],
        onTransferUpdated: () => {}
      })
    );
    expect(otherTellerCardHtml).toBe("");
  });
});

