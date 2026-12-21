import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { evaluateTillClosure } from "../../../domains/cash/services/TillSessionDomain";
import {
  ServerInternalTransferEngine,
  ServerActorContext
} from "../../../domains/cash/services/ServerInternalTransferEngine";
import { CashContainerAdminService } from "../../../domains/cash/services/CashContainerAdminService";
import { TillSessionModal } from "../../../components/cash/TillSessionModal";
import { CashTill, BranchSafe, TillSession, InternalTransfer } from "../../../types/cashManagement";

const mockStore = new Map<string, any>();

function buildMockAdminDb() {
  const queryCollection = (collName: string, filters: Array<{ field: string; op: string; value: any }> = []) => {
    const queryObj: any = {
      where: (field: string, op: string, value: any) => queryCollection(collName, [...filters, { field, op, value }]),
      limit: () => queryObj,
      orderBy: () => queryObj,
      get: async () => {
        const docs: any[] = [];
        for (const [path, data] of mockStore.entries()) {
          if (!path.startsWith(`${collName}/`)) continue;
          const matches = filters.every((f) => {
            const val = data?.[f.field];
            if (f.op === "==") return val === f.value;
            if (f.op === "in" && Array.isArray(f.value)) return f.value.includes(val);
            return true;
          });
          if (matches) {
            const id = path.slice(collName.length + 1);
            docs.push({ id, exists: true, data: () => data });
          }
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      }
    };
    return queryObj;
  };

  return {
    collection: (collName: string) => ({
      ...queryCollection(collName),
      doc: (docId: string) => {
        const docPath = `${collName}/${docId}`;
        return {
          path: docPath,
          id: docId,
          get: async () => {
            const data = mockStore.get(docPath);
            return {
              exists: Boolean(data),
              data: () => data,
              id: docId
            };
          }
        };
      }
    }),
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

describe("Till Closure Modal & Balance Audit Regression Suite", () => {
  const BIZ_ID = "biz_audit_001";
  const BRANCH_ID = "branch_audit_01";

  beforeEach(() => {
    mockStore.clear();
  });

  it("1. evaluateTillClosure includes internal transfers created BEFORE session open but executed DURING session", () => {
    const till: CashTill = {
      id: "till_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      name: "Caisse 1 HTG",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "usr_teller_1",
      assigned_teller_name: "Jean Caissier",
      active_session_id: "sess_1",
      balance_cents: 150_000, // 1000 opening + 500 executed transfer
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T10:30:00.000Z"
    };

    const session: TillSession = {
      id: "sess_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      till_id: "till_1",
      teller_id: "usr_teller_1",
      teller_name: "Jean Caissier",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T09:00:00.000Z",
      opening_balance_cents: 100_000,
      total_inflows_cents: 50_000,
      total_outflows_cents: 0,
      expected_closing_cents: 150_000
    };

    const transfers: InternalTransfer[] = [
      {
        id: "tr_executed_during_session",
        business_id: BIZ_ID,
        branch_id: BRANCH_ID,
        source_type: "SAFE",
        source_id: "safe_1",
        source_name: "Coffre Principal",
        destination_type: "TILL",
        destination_id: "till_1",
        destination_name: "Caisse 1 HTG",
        amount_cents: 50_000,
        currency: "HTG",
        status: "EXECUTED",
        initiator_id: "usr_mgr",
        initiator_name: "Manager",
        approver_id: "usr_head",
        approver_name: "Head Teller",
        created_at: "2026-06-15T08:30:00.000Z", // Created BEFORE session opened!
        approved_at: "2026-06-15T10:15:00.000Z",
        executed_at: "2026-06-15T10:15:00.000Z", // Executed DURING session!
        description: "Approvisionnement matinal"
      },
      {
        id: "tr_executed_before_session",
        business_id: BIZ_ID,
        branch_id: BRANCH_ID,
        source_type: "SAFE",
        source_id: "safe_1",
        source_name: "Coffre Principal",
        destination_type: "TILL",
        destination_id: "till_1",
        destination_name: "Caisse 1 HTG",
        amount_cents: 100_000,
        currency: "HTG",
        status: "EXECUTED",
        initiator_id: "usr_mgr",
        initiator_name: "Manager",
        created_at: "2026-06-14T16:00:00.000Z",
        executed_at: "2026-06-14T16:05:00.000Z", // Prior day — already in opening_balance_cents
        description: "Fonds veille"
      }
    ];

    const result = evaluateTillClosure({
      params: {
        sessionId: "sess_1",
        tillId: "till_1",
        businessId: BIZ_ID,
        currency: "HTG",
        actualClosingCents: 150_000,
        denominationBreakdown: { "1000": 1, "500": 1 },
        operatorId: "usr_teller_1",
        operatorName: "Jean Caissier",
        operatorRole: "JUNIOR_TELLER",
        operatorProfile: "teller",
        operatorBranchId: BRANCH_ID
      },
      currentSession: session,
      till,
      internalTransfers: transfers,
      customerTransfers: [],
      tellerTxs: [],
      existingVarianceGlExists: false,
      availableAccountCodes: new Set(["1010", "1910", "2910"]),
      remitSafe: null,
      now: "2026-06-15T12:00:00.000Z"
    });

    expect(result.expectedClosingCents).toBe(150_000);
    expect(result.discrepancyCents).toBe(0);
    expect(result.closedSession.total_inflows_cents).toBe(50_000);
    expect(result.closedSession.total_outflows_cents).toBe(0);
    expect(result.closedSession.status).toBe("CLOSED_MATCHED");
    expect(result.closedTill.status).toBe("CLOSED");
  });

  it("2. ServerInternalTransferEngine atomically updates active till_sessions running totals upon execution", async () => {
    const safe: BranchSafe = {
      id: "safe_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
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
      id: "till_open_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      name: "Caisse Active",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "usr_teller_1",
      active_session_id: "sess_open_1",
      balance_cents: 100_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T09:00:00.000Z"
    };
    const session: TillSession = {
      id: "sess_open_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      till_id: "till_open_1",
      teller_id: "usr_teller_1",
      teller_name: "Teller One",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T09:00:00.000Z",
      opening_balance_cents: 100_000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 100_000
    };
    const pendingTransfer: InternalTransfer = {
      id: "tr_fund_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      source_type: "SAFE",
      source_id: "safe_1",
      source_name: "Coffre Principal",
      destination_type: "TILL",
      destination_id: "till_open_1",
      destination_name: "Caisse Active",
      amount_cents: 75_000,
      currency: "HTG",
      status: "PENDING_APPROVAL",
      initiator_id: "usr_teller_1",
      initiator_name: "Teller One",
      description: "Renfort de liquidité",
      created_at: "2026-06-15T09:30:00.000Z"
    };

    mockStore.set("branch_safes/safe_1", safe);
    mockStore.set("cash_tills/till_open_1", till);
    mockStore.set("till_sessions/sess_open_1", session);
    mockStore.set("internal_transfers/tr_fund_1", pendingTransfer);

    const approver: ServerActorContext = {
      uid: "usr_mgr_1",
      name: "Manager Agence",
      role: "MANAGER",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID
    };

    const executed = await ServerInternalTransferEngine.approveTransfer(
      "tr_fund_1",
      { businessId: BIZ_ID },
      approver
    );

    expect(executed.status).toBe("EXECUTED");
    const updatedTill = mockStore.get("cash_tills/till_open_1");
    const updatedSession = mockStore.get("till_sessions/sess_open_1");
    expect(updatedTill.balance_cents).toBe(175_000);
    expect(updatedSession.total_inflows_cents).toBe(75_000);
    expect(updatedSession.total_outflows_cents).toBe(0);
    expect(updatedSession.expected_closing_cents).toBe(175_000);
  });

  it("3. CashContainerAdminService.getTillBalance returns accurate effective_balance, session_summary, and pending blockers", async () => {
    const adminDb = buildMockAdminDb();

    mockStore.set("cash_tills/till_bal_1", {
      id: "till_bal_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      name: "Caisse Principale",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "usr_teller_1",
      active_session_id: "sess_bal_1",
      balance_cents: 120_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T11:00:00.000Z"
    });
    mockStore.set("till_sessions/sess_bal_1", {
      id: "sess_bal_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      till_id: "till_bal_1",
      teller_id: "usr_teller_1",
      teller_name: "Marie Guichet",
      currency: "HTG",
      status: "ACTIVE",
      opened_at: "2026-06-15T08:00:00.000Z",
      opening_balance_cents: 100_000,
      total_inflows_cents: 20_000,
      total_outflows_cents: 0,
      expected_closing_cents: 120_000
    });
    mockStore.set("teller_transactions/ttx_1", {
      id: "ttx_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      till_id: "till_bal_1",
      session_id: "sess_bal_1",
      flow_behavior: 1,
      amount_cents: 20_000,
      currency: "HTG",
      status: "POSTED",
      created_at: "2026-06-15T10:00:00.000Z"
    });
    mockStore.set("internal_transfers/tr_pending_in", {
      id: "tr_pending_in",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      source_type: "SAFE",
      source_id: "safe_1",
      destination_type: "TILL",
      destination_id: "till_bal_1",
      amount_cents: 30_000,
      currency: "HTG",
      status: "PENDING_APPROVAL",
      created_at: "2026-06-15T10:30:00.000Z"
    });

    const result = await CashContainerAdminService.getTillBalance({
      adminDb,
      actor: {
        uid: "usr_teller_1",
        email: "teller@finops.ht",
        role: "JUNIOR_TELLER",
        business_id: BIZ_ID,
        branch_id: BRANCH_ID
      } as any,
      tillId: "till_bal_1",
      businessId: BIZ_ID
    });

    // When no GL entries exist yet, effective_balance still reflects cached_balance (never falsely 0)
    expect(result.gl_matched_entries_count).toBe(0);
    expect(result.effective_balance).toBe(120_000);
    expect(result.active_session_id).toBe("sess_bal_1");
    expect(result.session_summary).not.toBeNull();
    expect(result.session_summary?.opening_balance_cents).toBe(100_000);
    expect(result.session_summary?.total_inflows_cents).toBe(20_000);
    expect(result.session_summary?.total_outflows_cents).toBe(0);
    expect(result.session_summary?.expected_closing_cents).toBe(120_000);
    expect(result.pending_blocking_count).toBe(1);
    expect(result.pending_blocking_reasons.length).toBe(1);
    expect(result.has_balance_divergence).toBe(false);
  });

  it("4. TillSessionModal renders Closing view (not Opening) on OPEN till even without currentSession prop, and stays fail-closed", () => {
    const openTillWithoutLoadedSession: CashTill = {
      id: "till_open_only",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      name: "Caisse Guichet 2",
      currency: "HTG",
      status: "OPEN",
      assigned_teller_id: "usr_teller_1",
      active_session_id: "sess_999",
      balance_cents: 150_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T10:00:00.000Z"
    };

    const html = renderToStaticMarkup(
      React.createElement(TillSessionModal, {
        isOpen: true,
        onClose: () => {},
        till: openTillWithoutLoadedSession,
        currentSession: undefined,
        currentUser: { id: "usr_teller_1", name: "Teller 1", role: "JUNIOR_TELLER", branch_id: BRANCH_ID },
        onSessionUpdated: () => {}
      })
    );

    expect(html).toContain("Clôture de Caisse — Caisse Guichet 2");
    expect(html).not.toContain("Ouverture de Caisse");
    expect(html).toContain("Solde indisponible");
    expect(html).not.toContain("1500 HTG");
    expect(html).toMatch(/disabled[^>]*>.*Valider le Billetage &amp; Clôturer/s);
  });

  it("5. TillSessionModal renders read-only authoritative opening balance on CLOSED till", () => {
    const closedTill: CashTill = {
      id: "till_closed_1",
      business_id: BIZ_ID,
      branch_id: BRANCH_ID,
      name: "Caisse Matinale",
      currency: "HTG",
      status: "CLOSED",
      assigned_teller_id: "usr_teller_1",
      balance_cents: 250_000,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-15T07:00:00.000Z"
    };

    const html = renderToStaticMarkup(
      React.createElement(TillSessionModal, {
        isOpen: true,
        onClose: () => {},
        till: closedTill,
        currentSession: undefined,
        currentUser: { id: "usr_teller_1", name: "Teller 1", role: "JUNIOR_TELLER", branch_id: BRANCH_ID },
        onSessionUpdated: () => {}
      })
    );

    expect(html).toContain("Ouverture de Caisse — Caisse Matinale");
    expect(html).toContain("Fonds de Caisse Autoritaire");
    expect(html).toContain("Lecture seule");
    expect(html).not.toContain('<input type="number"');
    expect(html).toContain("Confirmer &amp; Ouvrir la Session");
  });
});
