import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { CashContainerAdminService } from "../../../domains/cash/services/CashContainerAdminService";
import { evaluateTillClosure } from "../../../domains/cash/services/TillSessionDomain";
import {
  ServerInternalTransferEngine,
  ServerActorContext
} from "../../../domains/cash/services/ServerInternalTransferEngine";
import {
  ApprovalQueueWidget,
  resolveApprovalQueueAuthorization
} from "../../../components/cash/ApprovalQueueWidget";
import {
  filterVisibleTransfersForCashActor,
  isSafeFundingOrVaultTransfer
} from "../../../components/cash/CashConsole";
import {
  TillSessionModal,
  describeTillBalanceFailure
} from "../../../components/cash/TillSessionModal";
import { PermissionService } from "../../../services/PermissionService";
import {
  BranchSafe,
  CashTill,
  InternalTransfer,
  TillSession
} from "../../../types/cashManagement";

const mockStore = new Map<string, any>();
let forcedQueryFailureCollection: string | null = null;

function buildMockAdminDb() {
  const queryCollection = (
    collPath: string,
    filters: Array<{ field: string; op: string; value: any }> = []
  ) => {
    const queryObj: any = {
      where: (field: string, op: string, value: any) =>
        queryCollection(collPath, [...filters, { field, op, value }]),
      limit: () => queryObj,
      orderBy: () => queryObj,
      get: async () => {
        if (forcedQueryFailureCollection && collPath === forcedQueryFailureCollection) {
          throw new Error(`Simulated Firestore read outage on ${collPath}`);
        }
        const docs: any[] = [];
        const prefix = `${collPath}/`;
        for (const [path, data] of mockStore.entries()) {
          if (!path.startsWith(prefix)) continue;
          const remainder = path.slice(prefix.length);
          if (remainder.includes("/")) continue; // Only direct children of collPath
          const matches = filters.every((f) => {
            const val = data?.[f.field];
            if (f.op === "==") return val === f.value;
            if (f.op === "in" && Array.isArray(f.value)) return f.value.includes(val);
            return true;
          });
          if (matches) {
            docs.push({ id: remainder, exists: true, data: () => data });
          }
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      }
    };
    return queryObj;
  };

  const makeCollectionRef = (collPath: string): any => ({
    ...queryCollection(collPath),
    doc: (docId: string) => {
      const docPath = `${collPath}/${docId}`;
      return {
        path: docPath,
        id: docId,
        collection: (subColl: string) => makeCollectionRef(`${docPath}/${subColl}`),
        get: async () => {
          if (forcedQueryFailureCollection && collPath === forcedQueryFailureCollection) {
            throw new Error(`Simulated Firestore doc read outage on ${collPath}`);
          }
          const data = mockStore.get(docPath);
          return {
            exists: Boolean(data),
            data: () => data,
            id: docId
          };
        }
      };
    }
  });

  return {
    collection: (collName: string) => makeCollectionRef(collName),
    runTransaction: async (updateFunction: (tx: any) => Promise<any>) => {
      const tx = {
        get: async (refOrQuery: any) => {
          if (typeof refOrQuery?.get === "function" && !refOrQuery.path) {
            return await refOrQuery.get();
          }
          const data = mockStore.get(refOrQuery.path);
          return {
            exists: Boolean(data),
            data: () => data,
            id: refOrQuery.id
          };
        },
        set: (docRef: any, data: any, options?: any) => {
          if (options?.merge && mockStore.has(docRef.path)) {
            mockStore.set(docRef.path, { ...mockStore.get(docRef.path), ...data });
          } else {
            mockStore.set(docRef.path, data);
          }
        },
        update: (docRef: any, data: any) => {
          const existing = mockStore.get(docRef.path) || {};
          mockStore.set(docRef.path, { ...existing, ...data });
        }
      };
      return await updateFunction(tx);
    }
  };
}

vi.mock("../../../lib/firebaseAdmin", () => ({
  getAdminFirestore: vi.fn(() => buildMockAdminDb())
}));

describe("Gate 21A — Cash Console Remediation Comprehensive Suite", () => {
  const BIZ_ID = "biz_gate21a";
  const BRANCH_A = "branch_a";
  const BRANCH_B = "branch_b";

  beforeEach(() => {
    mockStore.clear();
    forcedQueryFailureCollection = null;
    PermissionService.reset();
  });

  afterEach(() => {
    PermissionService.reset();
    forcedQueryFailureCollection = null;
  });

  // =========================================================================
  // 1 & 2. TELLER IDENTITY MATCHING (EMPLOYEE ID != UID, user_id, VERIFIED EMAIL)
  // =========================================================================
  it("1. Authorizes a teller assigned by employee document ID different from Firebase UID via firebase_uid", async () => {
    const adminDb = buildMockAdminDb();

    mockStore.set("employees/emp_marie_99", {
      id: "emp_marie_99",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      firebase_uid: "fb_uid_marie",
      email: "marie@finops.ht",
      role: "JUNIOR_TELLER",
      status: "ACTIVE"
    });
    mockStore.set("cash_tills/till_marie", {
      id: "till_marie",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Marie",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "emp_marie_99",
      active_session_id: "sess_marie",
      balance_cents: 80_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T09:00:00.000Z"
    });
    mockStore.set("till_sessions/sess_marie", {
      id: "sess_marie",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      till_id: "till_marie",
      teller_id: "emp_marie_99",
      teller_name: "Marie",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T08:00:00.000Z",
      opening_balance_cents: 80_000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 80_000
    });

    const result = await CashContainerAdminService.getTillBalance({
      adminDb,
      actor: {
        uid: "fb_uid_marie",
        email: "marie@finops.ht",
        emailVerified: true,
        role: "JUNIOR_TELLER",
        business_id: BIZ_ID,
        branch_id: BRANCH_A
      } as any,
      tillId: "till_marie",
      businessId: BIZ_ID
    });

    expect(result.effective_balance).toBe(80_000);
    expect(result.session_summary?.expected_closing_cents).toBe(80_000);
  });

  it("2. Matches snake_case user_id and verified email ONLY when safe; denies unverified email and conflicting UID", async () => {
    const adminDb = buildMockAdminDb();

    // Case 2a: snake_case user_id match
    mockStore.set("employees/emp_snake", {
      id: "emp_snake",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      user_id: "fb_uid_snake",
      role: "SENIOR_TELLER",
      status: "ACTIVE"
    });
    const okSnake = await CashContainerAdminService.verifyActorAssignedToTill({
      adminDb,
      actor: { uid: "fb_uid_snake", business_id: BIZ_ID },
      till: { id: "till_snake", business_id: BIZ_ID, assigned_teller_id: "emp_snake" }
    });
    expect(okSnake).toBe(true);

    // Case 2b: legacy employee without UID field — verified email allowed, unverified email DENIED
    mockStore.set("employees/emp_email_only", {
      id: "emp_email_only",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      email: "legacy.teller@finops.ht",
      role: "JUNIOR_TELLER",
      status: "ACTIVE"
    });
    const deniedUnverified = await CashContainerAdminService.verifyActorAssignedToTill({
      adminDb,
      actor: {
        uid: "fb_uid_unverified",
        email: "legacy.teller@finops.ht",
        emailVerified: false,
        business_id: BIZ_ID
      },
      till: { id: "till_email", business_id: BIZ_ID, assigned_teller_id: "emp_email_only" }
    });
    expect(deniedUnverified).toBe(false);

    const allowedVerified = await CashContainerAdminService.verifyActorAssignedToTill({
      adminDb,
      actor: {
        uid: "fb_uid_verified",
        email: "legacy.teller@finops.ht",
        emailVerified: true,
        business_id: BIZ_ID
      },
      till: { id: "till_email", business_id: BIZ_ID, assigned_teller_id: "emp_email_only" }
    });
    expect(allowedVerified).toBe(true);

    // Case 2c: verified email CANNOT bypass a conflicting bound UID
    mockStore.set("employees/emp_bound_other", {
      id: "emp_bound_other",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      firebase_uid: "fb_uid_real_owner",
      email: "shared@finops.ht",
      role: "JUNIOR_TELLER",
      status: "ACTIVE"
    });
    const deniedConflictUid = await CashContainerAdminService.verifyActorAssignedToTill({
      adminDb,
      actor: {
        uid: "fb_uid_impostor",
        email: "shared@finops.ht",
        emailVerified: true,
        business_id: BIZ_ID
      },
      till: { id: "till_bound", business_id: BIZ_ID, assigned_teller_id: "emp_bound_other" }
    });
    expect(deniedConflictUid).toBe(false);
  });

  // =========================================================================
  // 3 & 4. AUTHORITATIVE BRANCH RESOLUTION & ACCESS DENIALS
  // =========================================================================
  it("3. Resolves actor branch authoritatively from employee doc when user profile lacks branch_id (doc ID != UID)", async () => {
    const adminDb = buildMockAdminDb();

    mockStore.set("employees/emp_branch_resolved", {
      id: "emp_branch_resolved",
      business_id: BIZ_ID,
      branchId: BRANCH_A,
      firebase_uid: "fb_uid_nobranch",
      role: "JUNIOR_TELLER",
      status: "ACTIVE"
    });
    mockStore.set("cash_tills/till_branch_a", {
      id: "till_branch_a",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Succursale A",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "emp_branch_resolved",
      active_session_id: "sess_ba",
      balance_cents: 45_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T09:00:00.000Z"
    });
    mockStore.set("till_sessions/sess_ba", {
      id: "sess_ba",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      till_id: "till_branch_a",
      teller_id: "emp_branch_resolved",
      teller_name: "Teller A",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T08:00:00.000Z",
      opening_balance_cents: 45_000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 45_000
    });

    const result = await CashContainerAdminService.getTillBalance({
      adminDb,
      actor: {
        uid: "fb_uid_nobranch",
        role: "JUNIOR_TELLER",
        business_id: BIZ_ID,
        branch_id: "" // Missing on users/{uid} — must be resolved server-side from employee doc
      } as any,
      tillId: "till_branch_a",
      businessId: BIZ_ID
    });

    expect(result.effective_balance).toBe(45_000);
  });

  it("4. Denies access to another teller's till (TILL_ASSIGNED_TO_ANOTHER_TELLER) and another branch (FORBIDDEN_BRANCH_ACCESS)", async () => {
    const adminDb = buildMockAdminDb();

    mockStore.set("cash_tills/till_other_teller", {
      id: "till_other_teller",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Autre Caissier",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "emp_someone_else",
      balance_cents: 50_000
    });
    mockStore.set("cash_tills/till_other_branch", {
      id: "till_other_branch",
      business_id: BIZ_ID,
      branch_id: BRANCH_B,
      name: "Caisse Succursale B",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "fb_uid_teller_a",
      balance_cents: 50_000
    });

    await expect(
      CashContainerAdminService.getTillBalance({
        adminDb,
        actor: {
          uid: "fb_uid_teller_a",
          role: "JUNIOR_TELLER",
          business_id: BIZ_ID,
          branch_id: BRANCH_A
        } as any,
        tillId: "till_other_teller",
        businessId: BIZ_ID
      })
    ).rejects.toMatchObject({ code: "TILL_ASSIGNED_TO_ANOTHER_TELLER" });

    await expect(
      CashContainerAdminService.getTillBalance({
        adminDb,
        actor: {
          uid: "fb_uid_teller_a",
          role: "HEAD_TELLER",
          business_id: BIZ_ID,
          branch_id: BRANCH_A
        } as any,
        tillId: "till_other_branch",
        businessId: BIZ_ID
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });
  });

  // =========================================================================
  // 5, 6 & 7. THEORETICAL BALANCE, SESSION ISOLATION, RECONCILIATION & 503 ERRORS
  // =========================================================================
  it("5. Computes theoretical balance accurately (opening + inflows - outflows) and isolates transactions from other sessions", async () => {
    const adminDb = buildMockAdminDb();

    mockStore.set("cash_tills/till_calc", {
      id: "till_calc",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Calcul",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "uid_calc",
      active_session_id: "sess_current",
      balance_cents: 135_000
    });
    mockStore.set("till_sessions/sess_current", {
      id: "sess_current",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      till_id: "till_calc",
      teller_id: "uid_calc",
      teller_name: "Caissier Calcul",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T08:00:00.000Z",
      opening_balance_cents: 100_000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 100_000
    });
    // Belongs to current session: +50,000 and -15,000 -> expected 135,000
    mockStore.set("teller_transactions/tx_in", {
      id: "tx_in",
      business_id: BIZ_ID,
      till_id: "till_calc",
      session_id: "sess_current",
      flow_behavior: 1,
      amount_cents: 50_000,
      currency: "HTG",
      status: "POSTED",
      created_at: "2026-06-15T09:00:00.000Z"
    });
    mockStore.set("teller_transactions/tx_out", {
      id: "tx_out",
      business_id: BIZ_ID,
      till_id: "till_calc",
      session_id: "sess_current",
      flow_behavior: -1,
      amount_cents: 15_000,
      currency: "HTG",
      status: "POSTED",
      created_at: "2026-06-15T09:30:00.000Z"
    });
    // Belongs to ANOTHER session — MUST NOT be counted!
    mockStore.set("teller_transactions/tx_old_session", {
      id: "tx_old_session",
      business_id: BIZ_ID,
      till_id: "till_calc",
      session_id: "sess_yesterday",
      flow_behavior: 1,
      amount_cents: 999_900,
      currency: "HTG",
      status: "POSTED",
      created_at: "2026-06-14T15:00:00.000Z"
    });

    const result = await CashContainerAdminService.getTillBalance({
      adminDb,
      actor: {
        uid: "uid_calc",
        role: "JUNIOR_TELLER",
        business_id: BIZ_ID,
        branch_id: BRANCH_A
      } as any,
      tillId: "till_calc",
      businessId: BIZ_ID
    });

    expect(result.session_summary?.opening_balance_cents).toBe(100_000);
    expect(result.session_summary?.total_inflows_cents).toBe(50_000);
    expect(result.session_summary?.total_outflows_cents).toBe(15_000);
    expect(result.session_summary?.expected_closing_cents).toBe(135_000);
    expect(result.session_reconciled_from_query).toBe(false);
  });

  it("6. Reconciles active session when active_session_id is missing/stale; blocks cleanly when OPEN till has 0 active sessions", async () => {
    const adminDb = buildMockAdminDb();

    // 6a: Missing active_session_id on OPEN till -> reconciled via till_sessions query
    mockStore.set("cash_tills/till_desync", {
      id: "till_desync",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Desync",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "uid_desync",
      active_session_id: "stale_nonexistent_id",
      balance_cents: 60_000
    });
    mockStore.set("till_sessions/sess_real_open", {
      id: "sess_real_open",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      till_id: "till_desync",
      teller_id: "uid_desync",
      teller_name: "Desync Teller",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T08:00:00.000Z",
      opening_balance_cents: 60_000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 60_000
    });

    const reconciled = await CashContainerAdminService.getTillBalance({
      adminDb,
      actor: { uid: "uid_desync", role: "JUNIOR_TELLER", business_id: BIZ_ID, branch_id: BRANCH_A } as any,
      tillId: "till_desync",
      businessId: BIZ_ID
    });
    expect(reconciled.active_session_id).toBe("sess_real_open");
    expect(reconciled.session_reconciled_from_query).toBe(true);
    expect(reconciled.session_summary?.expected_closing_cents).toBe(60_000);

    // 6b: OPEN till with ZERO active sessions -> diagnostic + explicit blocker (never fabricates 0)
    mockStore.set("cash_tills/till_orphan", {
      id: "till_orphan",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Orpheline",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "uid_desync",
      active_session_id: "",
      balance_cents: 75_000
    });
    const orphanRes = await CashContainerAdminService.getTillBalance({
      adminDb,
      actor: { uid: "uid_desync", role: "JUNIOR_TELLER", business_id: BIZ_ID, branch_id: BRANCH_A } as any,
      tillId: "till_orphan",
      businessId: BIZ_ID
    });
    expect(orphanRes.active_session_id).toBeNull();
    expect(orphanRes.session_diagnostic).toBe("OPEN_TILL_MISSING_ACTIVE_SESSION");
    expect(orphanRes.pending_blocking_count).toBeGreaterThan(0);
    expect(orphanRes.effective_balance).toBe(75_000);
  });

  it("7. Propagates Firestore read failures on till_sessions or teller_transactions explicitly (never swallows as 0)", async () => {
    const adminDb = buildMockAdminDb();

    mockStore.set("cash_tills/till_err", {
      id: "till_err",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Erreur",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "uid_err",
      active_session_id: "sess_err",
      balance_cents: 100_000
    });
    mockStore.set("till_sessions/sess_err", {
      id: "sess_err",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      till_id: "till_err",
      teller_id: "uid_err",
      status: "ACTIVE",
      opened_at: "2026-06-15T08:00:00.000Z",
      opening_balance_cents: 100_000
    });

    forcedQueryFailureCollection = "teller_transactions";

    await expect(
      CashContainerAdminService.getTillBalance({
        adminDb,
        actor: { uid: "uid_err", role: "JUNIOR_TELLER", business_id: BIZ_ID, branch_id: BRANCH_A } as any,
        tillId: "till_err",
        businessId: BIZ_ID
      })
    ).rejects.toMatchObject({ code: "TILL_BALANCE_CALCULATION_FAILED" });
  });

  // =========================================================================
  // 8, 9 & 10. APPROVAL QUEUE RBAC, HYDRATION, MAKER-CHECKER & NO-TELLER APPROVAL
  // =========================================================================
  it("8. Allows OWNER and MANAGER to approve even when PermissionService is UNASSIGNED or OWNER_ADMIN alias", () => {
    const emptyFeatures = {} as any;
    // Pre-hydration: PermissionService is reset (null) or explicitly UNASSIGNED
    expect(PermissionService.getRole()).toBeNull();
    expect(resolveApprovalQueueAuthorization("OWNER").canApproveTransfers).toBe(true);
    expect(resolveApprovalQueueAuthorization("MANAGER").canApproveTransfers).toBe(true);

    PermissionService.init("UNASSIGNED", [], emptyFeatures, "ENTERPRISE", "ACTIVE", BIZ_ID);
    expect(PermissionService.getRole()).toBe("UNASSIGNED");
    expect(resolveApprovalQueueAuthorization("OWNER").canApproveTransfers).toBe(true);
    expect(resolveApprovalQueueAuthorization("MANAGER").canApproveTransfers).toBe(true);
    expect(resolveApprovalQueueAuthorization("owner").canApproveTransfers).toBe(true);

    // Hydrated with OWNER_ADMIN alias in PermissionService
    PermissionService.init("OWNER_ADMIN", ["transfer.approve", "transfer.reject"], emptyFeatures, "ENTERPRISE", "ACTIVE", BIZ_ID);
    expect(resolveApprovalQueueAuthorization("OWNER").canApproveTransfers).toBe(true);

    // Hydrated MANAGER with explicit approval permission
    PermissionService.init("MANAGER", ["transfer.approve", "transfer.reject"], emptyFeatures, "ENTERPRISE", "ACTIVE", BIZ_ID);
    expect(resolveApprovalQueueAuthorization("MANAGER").canApproveTransfers).toBe(true);

    // Hydrated PermissionService with non-approver role (e.g. HEAD_TELLER / AUDITOR) stays authoritative -> fail-closed
    PermissionService.init("HEAD_TELLER", ["cash.supervise"], emptyFeatures, "ENTERPRISE", "ACTIVE", BIZ_ID);
    expect(resolveApprovalQueueAuthorization("MANAGER").canApproveTransfers).toBe(false);
    expect(resolveApprovalQueueAuthorization("HEAD_TELLER").canApproveTransfers).toBe(false);
  });

  it("9. Strictly enforces Maker-Checker self-approval block even for a sole OWNER (backend + UI)", async () => {
    const safe: BranchSafe = {
      id: "safe_mc",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Coffre Principal",
      currency: "HTG",
      status: "ACTIVE",
      balance_cents: 500_000,
      min_limit_cents: 0,
      max_limit_cents: 50_000_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-01T08:00:00.000Z"
    };
    const till: CashTill = {
      id: "till_mc",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse 1",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "uid_teller_1",
      balance_cents: 0,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-01T08:00:00.000Z"
    };
    const selfInitiatedTransfer: InternalTransfer = {
      id: "tr_owner_self",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      source_type: "SAFE",
      source_id: "safe_mc",
      source_name: "Coffre Principal",
      destination_type: "TILL",
      destination_id: "till_mc",
      destination_name: "Caisse 1",
      amount_cents: 50_000,
      currency: "HTG",
      status: "PENDING_APPROVAL",
      initiator_id: "uid_sole_owner",
      initiator_name: "Sole Owner",
      description: "Approvisionnement initié par Owner",
      created_at: "2026-06-15T10:00:00.000Z"
    };

    mockStore.set("branch_safes/safe_mc", safe);
    mockStore.set("cash_tills/till_mc", till);
    mockStore.set("internal_transfers/tr_owner_self", selfInitiatedTransfer);

    const soleOwner: ServerActorContext = {
      uid: "uid_sole_owner",
      name: "Sole Owner",
      role: "OWNER",
      business_id: BIZ_ID
    };

    await expect(
      ServerInternalTransferEngine.approveTransfer("tr_owner_self", { businessId: BIZ_ID }, soleOwner)
    ).rejects.toMatchObject({ code: "MAKER_CHECKER_VIOLATION" });

    // UI also strictly blocks self-approval even for OWNER
    const html = renderToStaticMarkup(
      React.createElement(ApprovalQueueWidget, {
        transfers: [selfInitiatedTransfer],
        currentUser: { id: "uid_sole_owner", name: "Sole Owner", role: "OWNER" },
        onTransferUpdated: () => {}
      })
    );
    expect(html).toContain("Maker-Checker");
    expect(html).not.toContain("Approuver &amp; Exécuter");
  });

  it("10. Strictly prohibits HEAD_TELLER and MASTER_HEAD_TELLER from approving or rejecting internal transfers (backend + UI)", async () => {
    const pendingTransfer: InternalTransfer = {
      id: "tr_ht_block",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      source_type: "SAFE",
      source_id: "safe_1",
      source_name: "Coffre",
      destination_type: "TILL",
      destination_id: "till_1",
      destination_name: "Caisse 1",
      amount_cents: 25_000,
      currency: "HTG",
      status: "PENDING_APPROVAL",
      initiator_id: "uid_other",
      initiator_name: "Initiateur",
      description: "Test",
      created_at: "2026-06-15T10:00:00.000Z"
    };
    mockStore.set("internal_transfers/tr_ht_block", pendingTransfer);

    for (const forbiddenRole of ["HEAD_TELLER", "MASTER_HEAD_TELLER"] as const) {
      expect(resolveApprovalQueueAuthorization(forbiddenRole).canApproveTransfers).toBe(false);

      const actor: ServerActorContext = {
        uid: `uid_${forbiddenRole}`,
        name: forbiddenRole,
        role: forbiddenRole,
        business_id: BIZ_ID,
        branch_id: BRANCH_A
      };

      await expect(
        ServerInternalTransferEngine.approveTransfer("tr_ht_block", { businessId: BIZ_ID }, actor)
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      await expect(
        ServerInternalTransferEngine.rejectTransfer(
          "tr_ht_block",
          { businessId: BIZ_ID, rejectionReason: "Tentative non autorisée" },
          actor
        )
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      const html = renderToStaticMarkup(
        React.createElement(ApprovalQueueWidget, {
          transfers: [pendingTransfer],
          currentUser: { id: actor.uid, name: forbiddenRole, role: forbiddenRole },
          onTransferUpdated: () => {}
        })
      );
      expect(html).not.toContain("Approuver &amp; Exécuter");
      expect(html).toContain(forbiddenRole);
    }
  });

  // =========================================================================
  // 11, 12, 13, 14 & 15. SAFE -> TILL PHYSICAL RECEIPT CONFIRMATION, REFUSAL & CLOSURE BLOCKING
  // =========================================================================
  it("11-13. Executes SAFE->TILL with PENDING_RECEIPT, allows destination teller (by employee ID) to confirm once, denies non-destination teller, and prevents double confirmation / double credit", async () => {
    const safe: BranchSafe = {
      id: "safe_rcpt",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Coffre Agence A",
      currency: "HTG",
      status: "ACTIVE",
      balance_cents: 500_000,
      min_limit_cents: 0,
      max_limit_cents: 50_000_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-01T08:00:00.000Z"
    };
    const till: CashTill = {
      id: "till_dest",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Destinataire",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "emp_dest_007",
      active_session_id: "sess_dest",
      balance_cents: 100_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T08:00:00.000Z"
    };
    const session: TillSession = {
      id: "sess_dest",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      till_id: "till_dest",
      teller_id: "emp_dest_007",
      teller_name: "Dest Teller",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T08:00:00.000Z",
      opening_balance_cents: 100_000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 100_000
    };
    const pendingTransfer: InternalTransfer = {
      id: "tr_safe_to_till_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      source_type: "SAFE",
      source_id: "safe_rcpt",
      source_name: "Coffre Agence A",
      destination_type: "TILL",
      destination_id: "till_dest",
      destination_name: "Caisse Destinataire",
      amount_cents: 50_000,
      currency: "HTG",
      status: "PENDING_APPROVAL",
      initiator_id: "uid_head_teller",
      initiator_name: "Head Teller",
      description: "Dotation matinale",
      created_at: "2026-06-15T09:00:00.000Z"
    };

    mockStore.set("employees/emp_dest_007", {
      id: "emp_dest_007",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      firebase_uid: "fb_uid_dest_teller",
      role: "JUNIOR_TELLER",
      status: "ACTIVE"
    });
    mockStore.set("branch_safes/safe_rcpt", safe);
    mockStore.set("cash_tills/till_dest", till);
    mockStore.set("till_sessions/sess_dest", session);
    mockStore.set("internal_transfers/tr_safe_to_till_1", pendingTransfer);

    const managerApprover: ServerActorContext = {
      uid: "uid_mgr_approver",
      name: "Manager Approbateur",
      role: "MANAGER",
      business_id: BIZ_ID,
      branch_id: BRANCH_A
    };

    const executed = await ServerInternalTransferEngine.approveTransfer(
      "tr_safe_to_till_1",
      { businessId: BIZ_ID },
      managerApprover
    );

    // Accounting status is EXECUTED; physical receipt status is PENDING_RECEIPT
    expect(executed.status).toBe("EXECUTED");
    expect(executed.receipt_status).toBe("PENDING_RECEIPT");
    expect(executed.approver_id).toBe("uid_mgr_approver");
    expect(executed.executed_by_id).toBe("uid_mgr_approver");
    expect(mockStore.get("cash_tills/till_dest").balance_cents).toBe(150_000);

    // Case 12: Non-destination teller MUST be rejected (403 NOT_DESTINATION_TELLER)
    const otherTeller: ServerActorContext = {
      uid: "fb_uid_other_teller",
      name: "Autre Caissier",
      role: "JUNIOR_TELLER",
      business_id: BIZ_ID,
      branch_id: BRANCH_A
    };
    await expect(
      ServerInternalTransferEngine.confirmReceipt(
        "tr_safe_to_till_1",
        { businessId: BIZ_ID },
        otherTeller
      )
    ).rejects.toMatchObject({ code: "NOT_DESTINATION_TELLER" });

    // Case 11: Destination teller (matched via employee ID != Firebase UID) confirms receipt
    const destTeller: ServerActorContext = {
      uid: "fb_uid_dest_teller",
      name: "Dest Teller",
      role: "JUNIOR_TELLER",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      emailVerified: true
    };
    const confirmed = await ServerInternalTransferEngine.confirmReceipt(
      "tr_safe_to_till_1",
      { businessId: BIZ_ID, notes: "Billets comptés et conformes", idempotencyKey: "rcpt_key_1" },
      destTeller
    );

    expect(confirmed.status).toBe("EXECUTED");
    expect(confirmed.receipt_status).toBe("CONFIRMED");
    expect(confirmed.receipt_confirmed_by_id).toBe("fb_uid_dest_teller");
    expect(confirmed.receipt_confirmed_at).toBeTruthy();
    expect(confirmed.receipt_history?.length).toBeGreaterThanOrEqual(2);

    // Case 13: Zero double credit & double confirmation blocked (409 RECEIPT_ALREADY_CONFIRMED)
    expect(mockStore.get("cash_tills/till_dest").balance_cents).toBe(150_000);

    await expect(
      ServerInternalTransferEngine.confirmReceipt(
        "tr_safe_to_till_1",
        { businessId: BIZ_ID, idempotencyKey: "rcpt_key_different" },
        destTeller
      )
    ).rejects.toMatchObject({ code: "RECEIPT_ALREADY_CONFIRMED" });

    // Balance strictly unchanged after duplicate attempt
    expect(mockStore.get("cash_tills/till_dest").balance_cents).toBe(150_000);
  });

  it("14 & 15. Enforces mandatory refusal reason, preserves accounting EXECUTED/GL, blocks till closure until supervisor resolves REFUSED -> RESOLVED", async () => {
    const safe: BranchSafe = {
      id: "safe_ref",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Coffre A",
      currency: "HTG",
      status: "ACTIVE",
      balance_cents: 500_000,
      min_limit_cents: 0,
      max_limit_cents: 50_000_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-01T08:00:00.000Z"
    };
    const till: CashTill = {
      id: "till_ref",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Refus",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "uid_ref_teller",
      active_session_id: "sess_ref",
      balance_cents: 100_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T08:00:00.000Z"
    };
    const session: TillSession = {
      id: "sess_ref",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      till_id: "till_ref",
      teller_id: "uid_ref_teller",
      teller_name: "Ref Teller",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T08:00:00.000Z",
      opening_balance_cents: 100_000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 100_000
    };
    const pendingTransfer: InternalTransfer = {
      id: "tr_refuse_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      source_type: "SAFE",
      source_id: "safe_ref",
      source_name: "Coffre A",
      destination_type: "TILL",
      destination_id: "till_ref",
      destination_name: "Caisse Refus",
      amount_cents: 50_000,
      currency: "HTG",
      status: "PENDING_APPROVAL",
      initiator_id: "uid_init",
      initiator_name: "Initiateur",
      description: "Dotation",
      created_at: "2026-06-15T09:00:00.000Z"
    };

    mockStore.set("branch_safes/safe_ref", safe);
    mockStore.set("cash_tills/till_ref", till);
    mockStore.set("till_sessions/sess_ref", session);
    mockStore.set("internal_transfers/tr_refuse_1", pendingTransfer);

    const managerActor: ServerActorContext = {
      uid: "uid_mgr",
      name: "Manager",
      role: "MANAGER",
      business_id: BIZ_ID,
      branch_id: BRANCH_A
    };
    const tellerActor: ServerActorContext = {
      uid: "uid_ref_teller",
      name: "Ref Teller",
      role: "JUNIOR_TELLER",
      business_id: BIZ_ID,
      branch_id: BRANCH_A
    };

    const executed = await ServerInternalTransferEngine.approveTransfer(
      "tr_refuse_1",
      { businessId: BIZ_ID },
      managerActor
    );
    const glTxId = executed.gl_transaction_id!;
    expect(glTxId).toBeTruthy();

    // Closure blocked while PENDING_RECEIPT
    const updatedTill = mockStore.get("cash_tills/till_ref") as CashTill;
    const updatedSession = mockStore.get("till_sessions/sess_ref") as TillSession;
    expect(() =>
      evaluateTillClosure({
        params: {
          sessionId: "sess_ref",
          tillId: "till_ref",
          businessId: BIZ_ID,
          currency: "HTG",
          actualClosingCents: 150_000,
          denominationBreakdown: { "1000": 1, "500": 1 },
          operatorId: "uid_ref_teller",
          operatorName: "Ref Teller",
          operatorRole: "JUNIOR_TELLER",
          operatorProfile: "teller",
          operatorBranchId: BRANCH_A
        },
        currentSession: updatedSession,
        till: updatedTill,
        internalTransfers: [executed],
        customerTransfers: [],
        tellerTxs: [],
        existingVarianceGlExists: false,
        availableAccountCodes: new Set(["1010", "1910", "2910"]),
        remitSafe: null,
        now: "2026-06-15T12:00:00.000Z"
      })
    ).toThrow(/en attente de confirmation|PENDING_RECEIPT_BLOCKADE/);

    // Short/missing refusal reason rejected
    await expect(
      ServerInternalTransferEngine.refuseReceipt(
        "tr_refuse_1",
        { businessId: BIZ_ID, reason: "non" },
        tellerActor
      )
    ).rejects.toMatchObject({ code: "RECEIPT_REFUSAL_REASON_REQUIRED" });

    // Valid physical receipt refusal
    const refused = await ServerInternalTransferEngine.refuseReceipt(
      "tr_refuse_1",
      { businessId: BIZ_ID, reason: "Enveloppe non remise physiquement au guichet" },
      tellerActor
    );
    expect(refused.status).toBe("EXECUTED"); // Accounting status preserved!
    expect(refused.receipt_status).toBe("REFUSED");
    expect(refused.receipt_refusal_reason).toBe("Enveloppe non remise physiquement au guichet");
    expect(mockStore.get(`ledger_transactions/${glTxId}`)).toBeTruthy(); // GL entry intact!

    // Closure STILL blocked while REFUSED
    expect(() =>
      evaluateTillClosure({
        params: {
          sessionId: "sess_ref",
          tillId: "till_ref",
          businessId: BIZ_ID,
          currency: "HTG",
          actualClosingCents: 150_000,
          denominationBreakdown: { "1000": 1, "500": 1 },
          operatorId: "uid_ref_teller",
          operatorName: "Ref Teller",
          operatorRole: "JUNIOR_TELLER",
          operatorProfile: "teller",
          operatorBranchId: BRANCH_A
        },
        currentSession: updatedSession,
        till: updatedTill,
        internalTransfers: [refused],
        customerTransfers: [],
        tellerTxs: [],
        existingVarianceGlExists: false,
        availableAccountCodes: new Set(["1010", "1910", "2910"]),
        remitSafe: null,
        now: "2026-06-15T12:05:00.000Z"
      })
    ).toThrow(/refus de réception non résolu|REFUSED_RECEIPT_BLOCKADE/);

    // Non-supervisor cannot resolve refusal
    await expect(
      ServerInternalTransferEngine.resolveRefusedReceipt(
        "tr_refuse_1",
        {
          businessId: BIZ_ID,
          resolutionAction: "RECONCILED_WITH_SUPERVISOR",
          resolutionNotes: "Tentative caissier"
        },
        tellerActor
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

    // Supervisor resolves incident -> RESOLVED -> closure unblocked!
    const resolved = await ServerInternalTransferEngine.resolveRefusedReceipt(
      "tr_refuse_1",
      {
        businessId: BIZ_ID,
        resolutionAction: "RECONCILED_WITH_SUPERVISOR",
        resolutionNotes: "Fonds remis en main propre sous supervision du manager",
        resolutionReference: "PV-2026-0615-01"
      },
      managerActor
    );
    expect(resolved.status).toBe("EXECUTED");
    expect(resolved.receipt_status).toBe("RESOLVED");
    expect(resolved.receipt_resolved_by_id).toBe("uid_mgr");

    const closure = evaluateTillClosure({
      params: {
        sessionId: "sess_ref",
        tillId: "till_ref",
        businessId: BIZ_ID,
        currency: "HTG",
        actualClosingCents: 150_000,
        denominationBreakdown: { "1000": 1, "500": 1 },
        operatorId: "uid_ref_teller",
        operatorName: "Ref Teller",
        operatorRole: "JUNIOR_TELLER",
        operatorProfile: "teller",
        operatorBranchId: BRANCH_A
      },
      currentSession: updatedSession,
      till: updatedTill,
      internalTransfers: [resolved],
      customerTransfers: [],
      tellerTxs: [],
      existingVarianceGlExists: false,
      availableAccountCodes: new Set(["1010", "1910", "2910"]),
      remitSafe: null,
      now: "2026-06-15T12:10:00.000Z"
    });
    expect(closure.closedSession.status).toBe("CLOSED_MATCHED");
    expect(closure.discrepancyCents).toBe(0);
  });

  // =========================================================================
  // 16 & 17. TRANSFER VISIBILITY ISOLATION & MODAL DIAGNOSTICS
  // =========================================================================
  it("16. Isolates individual teller transfer history strictly to personal till (excludes BANK->SAFE and OWNER_INJECTION->SAFE)", () => {
    const allTransfers: InternalTransfer[] = [
      {
        id: "tr_bank_safe",
        business_id: BIZ_ID,
        branch_id: BRANCH_A,
        source_type: "BANK",
        source_id: "bank_1",
        source_name: "Banque",
        destination_type: "SAFE",
        destination_id: "safe_1",
        destination_name: "Coffre A",
        amount_cents: 500_000,
        currency: "HTG",
        status: "EXECUTED",
        initiator_id: "uid_owner",
        initiator_name: "Owner",
        description: "Alimentation banque",
        created_at: "2026-06-15T08:00:00.000Z"
      },
      {
        id: "tr_equity_safe",
        business_id: BIZ_ID,
        branch_id: BRANCH_A,
        source_type: "EQUITY_INJECTION",
        source_id: "owner_cap",
        source_name: "Apport Propriétaire",
        destination_type: "SAFE",
        destination_id: "safe_1",
        destination_name: "Coffre A",
        amount_cents: 300_000,
        currency: "HTG",
        status: "EXECUTED",
        initiator_id: "uid_owner",
        initiator_name: "Owner",
        description: "Apport capital",
        created_at: "2026-06-15T08:15:00.000Z"
      },
      {
        id: "tr_safe_to_my_till",
        business_id: BIZ_ID,
        branch_id: BRANCH_A,
        source_type: "SAFE",
        source_id: "safe_1",
        source_name: "Coffre A",
        destination_type: "TILL",
        destination_id: "till_mine",
        destination_name: "Ma Caisse",
        amount_cents: 50_000,
        currency: "HTG",
        status: "EXECUTED",
        receipt_status: "PENDING_RECEIPT",
        initiator_id: "uid_mgr",
        initiator_name: "Manager",
        description: "Dotation",
        created_at: "2026-06-15T09:00:00.000Z"
      },
      {
        id: "tr_my_till_to_safe",
        business_id: BIZ_ID,
        branch_id: BRANCH_A,
        source_type: "TILL",
        source_id: "till_mine",
        source_name: "Ma Caisse",
        destination_type: "SAFE",
        destination_id: "safe_1",
        destination_name: "Coffre A",
        amount_cents: 20_000,
        currency: "HTG",
        status: "PENDING_APPROVAL",
        initiator_id: "uid_me",
        initiator_name: "Moi",
        description: "Remise",
        created_at: "2026-06-15T11:00:00.000Z"
      },
      {
        id: "tr_other_till",
        business_id: BIZ_ID,
        branch_id: BRANCH_A,
        source_type: "SAFE",
        source_id: "safe_1",
        source_name: "Coffre A",
        destination_type: "TILL",
        destination_id: "till_other",
        destination_name: "Autre Caisse",
        amount_cents: 40_000,
        currency: "HTG",
        status: "EXECUTED",
        initiator_id: "uid_mgr",
        initiator_name: "Manager",
        description: "Dotation autre",
        created_at: "2026-06-15T09:30:00.000Z"
      }
    ];

    expect(isSafeFundingOrVaultTransfer(allTransfers[0])).toBe(true);
    expect(isSafeFundingOrVaultTransfer(allTransfers[1])).toBe(true);
    expect(isSafeFundingOrVaultTransfer(allTransfers[2])).toBe(false);

    const visibleToTeller = filterVisibleTransfersForCashActor({
      transfers: allTransfers,
      actorRole: "JUNIOR_TELLER",
      actorBranchId: BRANCH_A,
      scopedTillIds: ["till_mine", "till_other"],
      scopedSafeIds: ["safe_1"],
      assignedTillIds: new Set(["till_mine"])
    });
    expect(visibleToTeller.map((t) => t.id)).toEqual(["tr_safe_to_my_till", "tr_my_till_to_safe"]);

    const visibleToOwner = filterVisibleTransfersForCashActor({
      transfers: allTransfers,
      actorRole: "OWNER",
      actorBranchId: "",
      scopedTillIds: ["till_mine", "till_other"],
      scopedSafeIds: ["safe_1"],
      assignedTillIds: new Set()
    });
    expect(visibleToOwner.length).toBe(5);
  });

  it("17. Provides explicit actionable diagnostics for 403/503/404/409/missing session and renders clear theoretical balance labels in TillSessionModal", () => {
    const diag403 = describeTillBalanceFailure({
      status: 403,
      code: "TILL_ASSIGNED_TO_ANOTHER_TELLER"
    });
    expect(diag403.title).toContain("403");
    expect(diag403.cause).toContain("caissier affecté");

    const diag503 = describeTillBalanceFailure({
      status: 503,
      code: "TILL_BALANCE_CALCULATION_FAILED"
    });
    expect(diag503.title).toContain("503");
    expect(diag503.action).toContain("Réessayer");

    const diagMissingSession = describeTillBalanceFailure({
      sessionDiagnostic: "OPEN_TILL_MISSING_ACTIVE_SESSION"
    });
    expect(diagMissingSession.title).toContain("Session active introuvable");

    const openTill: CashTill = {
      id: "till_ui_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      name: "Caisse Guichet 1",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "uid_1",
      active_session_id: "sess_1",
      balance_cents: 125_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T10:00:00.000Z"
    };

    const html = renderToStaticMarkup(
      React.createElement(TillSessionModal, {
        isOpen: true,
        onClose: () => {},
        till: openTill,
        currentUser: { id: "uid_1", name: "Caissier 1", role: "JUNIOR_TELLER", branch_id: BRANCH_A },
        onSessionUpdated: () => {}
      })
    );
    expect(html).toContain("Solde théorique de caisse (Autoritaire)");
    expect(html).toContain("Comptage physique (Billetage)");
    expect(html).toContain("Écart réel (Physique − Théorique)");
    expect(html).toContain("Solde indisponible");
  });

  it("18. ApprovalQueueWidget renders receipt actions strictly to assigned destination teller and incident resolution strictly to supervisors", () => {
    const pendingReceiptTransfer: InternalTransfer = {
      id: "tr_ui_rcpt_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_A,
      source_type: "SAFE",
      source_id: "safe_1",
      source_name: "Coffre A",
      destination_type: "TILL",
      destination_id: "till_dest_ui",
      destination_name: "Caisse Guichet 1",
      amount_cents: 50_000,
      currency: "HTG",
      status: "EXECUTED",
      receipt_status: "PENDING_RECEIPT",
      initiator_id: "uid_ht",
      initiator_name: "Head Teller",
      approver_id: "uid_mgr",
      approver_name: "Manager",
      description: "Dotation",
      created_at: "2026-06-15T09:00:00.000Z",
      executed_at: "2026-06-15T09:10:00.000Z"
    };

    const destTellerHtml = renderToStaticMarkup(
      React.createElement(ApprovalQueueWidget, {
        transfers: [pendingReceiptTransfer],
        currentUser: { id: "uid_dest_teller", name: "Caissier Dest", role: "JUNIOR_TELLER", branch_id: BRANCH_A },
        assignedTillIds: ["till_dest_ui"],
        onTransferUpdated: () => {}
      })
    );
    expect(destTellerHtml).toContain("Confirmer la réception");
    expect(destTellerHtml).toContain("Signaler un refus physique");

    const otherUserHtml = renderToStaticMarkup(
      React.createElement(ApprovalQueueWidget, {
        transfers: [pendingReceiptTransfer],
        currentUser: { id: "uid_mgr", name: "Manager", role: "MANAGER", branch_id: BRANCH_A },
        assignedTillIds: [],
        onTransferUpdated: () => {}
      })
    );
    expect(otherUserHtml).not.toContain("Confirmer la réception");
    expect(otherUserHtml).toContain("En attente de confirmation physique par le caissier destinataire");

    const refusedTransfer: InternalTransfer = {
      ...pendingReceiptTransfer,
      id: "tr_ui_rcpt_refused",
      receipt_status: "REFUSED",
      receipt_refused_by_name: "Caissier Dest",
      receipt_refusal_reason: "Billets manquants"
    };
    const supervisorHtml = renderToStaticMarkup(
      React.createElement(ApprovalQueueWidget, {
        transfers: [refusedTransfer],
        currentUser: { id: "uid_mgr", name: "Manager", role: "MANAGER", branch_id: BRANCH_A },
        assignedTillIds: [],
        onTransferUpdated: () => {}
      })
    );
    expect(supervisorHtml).toContain("Résoudre l&#x27;incident (Superviseur)");
    expect(supervisorHtml).toContain("Billets manquants");
  });
});
