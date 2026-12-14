import React from "react";
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CashContainerAdminService } from "../../../domains/cash/services/CashContainerAdminService";
import { ServerInternalTransferEngine } from "../../../domains/cash/services/ServerInternalTransferEngine";
import * as firebaseAdminModule from "../../../lib/firebaseAdmin";
import { computeTillLedgerBalance } from "../../../domains/cash/services/TillBalanceCalculator";
import { buildTillStatement } from "../../../domains/cash/services/TillStatementService";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { PermissionService } from "../../../services/PermissionService";
import CreateTransactionDialog from "../../../components/ledger/CreateTransactionDialog";
import { TillOperationalContext } from "../../../types/cashManagement";
import { LedgerTransaction } from "../../../types";

const TEST_HMAC_SECRET_V2 = "test_unified_cashier_hmac_secret_v2_min_32_chars_999";

const FULL_FEATURES = {
  attendance: true,
  payroll: true,
  accounting: true,
  pos: true,
  hr: true,
  crm: true,
  bi: true,
  aiCfo: true,
  documents: true,
  planning: true,
  leave: true
};

function makeActor(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    uid: "uid_junior_1",
    email: "junior1@finops.test",
    emailVerified: true,
    role: "JUNIOR_TELLER",
    business_id: "biz_main",
    branch_id: "br_port_au_prince",
    isSuperAdmin: false,
    ...overrides
  };
}

function createMockAdminDb(seed: Record<string, Record<string, any>> = {}) {
  const store = new Map<string, Record<string, any>>();
  Object.entries(seed).forEach(([k, v]) => store.set(k, JSON.parse(JSON.stringify(v))));

  const makeQuery = (
    colName: string,
    filters: Array<{ field: string; op: string; value: any }> = [],
    limitCount?: number
  ): any => ({
    where(field: string, op: string, value: any) {
      return makeQuery(colName, [...filters, { field, op, value }], limitCount);
    },
    limit(n: number) {
      return makeQuery(colName, filters, n);
    },
    orderBy() {
      return makeQuery(colName, filters, limitCount);
    },
    async get() {
      let docs: Array<{ id: string; exists: boolean; data: () => any }> = [];
      for (const [path, data] of store.entries()) {
        if (!path.startsWith(`${colName}/`)) continue;
        const docId = path.slice(colName.length + 1);
        const matches = filters.every((f) => {
          const v = data[f.field];
          if (f.op === "==") return v === f.value;
          if (f.op === "in" && Array.isArray(f.value)) return f.value.includes(v);
          return v === f.value;
        });
        if (matches) {
          docs.push({ id: docId, exists: true, data: () => JSON.parse(JSON.stringify(data)) });
        }
      }
      if (typeof limitCount === "number") {
        docs = docs.slice(0, limitCount);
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
          return makeQuery(colName, [{ field, op, value }]);
        },
        limit(n: number) {
          return makeQuery(colName, [], n);
        },
        async get() {
          return makeQuery(colName).get();
        }
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const stagedWrites: Array<{ path: string; data: any; merge?: boolean }> = [];
      const tx = {
        async get(target: any) {
          return target.get();
        },
        set(ref: { path: string }, data: any, options?: { merge?: boolean }) {
          stagedWrites.push({
            path: ref.path,
            data: JSON.parse(JSON.stringify(data)),
            merge: options?.merge
          });
        },
        update(ref: { path: string }, data: any) {
          stagedWrites.push({
            path: ref.path,
            data: JSON.parse(JSON.stringify(data)),
            merge: true
          });
        }
      };
      const result = await fn(tx);
      for (const w of stagedWrites) {
        if (w.merge && store.has(w.path)) {
          store.set(w.path, { ...store.get(w.path), ...w.data });
        } else {
          store.set(w.path, w.data);
        }
      }
      return result;
    },
    _store: store
  };

  return { adminDb, store };
}

function buildStandardSeed(): Record<string, Record<string, any>> {
  return {
    "branches/br_port_au_prince": {
      id: "br_port_au_prince",
      business_id: "biz_main",
      name: "Port-au-Prince Centre",
      code: "PAP"
    },
    "branches/br_cap_haitien": {
      id: "br_cap_haitien",
      business_id: "biz_main",
      name: "Cap-Haïtien",
      code: "CAP"
    },
    "employees/emp_junior_1": {
      id: "emp_junior_1",
      name: "Jean Junior",
      email: "junior1@finops.test",
      firebase_uid: "uid_junior_1",
      business_id: "biz_main",
      branchId: "br_port_au_prince",
      role: "JUNIOR_TELLER",
      operational_profile: "teller",
      status: "ACTIVE"
    },
    "employees/emp_junior_2": {
      id: "emp_junior_2",
      name: "Marie Junior",
      email: "junior2@finops.test",
      firebase_uid: "uid_junior_2",
      business_id: "biz_main",
      branchId: "br_port_au_prince",
      role: "JUNIOR_TELLER",
      operational_profile: "teller",
      status: "ACTIVE"
    },
    "employees/emp_head_1": {
      id: "emp_head_1",
      name: "Paul Chef Caisse",
      email: "head1@finops.test",
      firebase_uid: "uid_head_1",
      business_id: "biz_main",
      branchId: "br_port_au_prince",
      role: "HEAD_TELLER",
      operational_profile: "teller",
      status: "ACTIVE"
    },
    "employees/emp_master_head": {
      id: "emp_master_head",
      name: "Claire Master Head",
      email: "masterhead@finops.test",
      firebase_uid: "uid_master_head",
      business_id: "biz_main",
      branchId: "br_port_au_prince",
      role: "MASTER_HEAD_TELLER",
      operational_profile: "teller",
      status: "ACTIVE"
    },
    "employees/emp_inactive": {
      id: "emp_inactive",
      name: "Suspended Teller",
      email: "inactive@finops.test",
      firebase_uid: "uid_inactive",
      business_id: "biz_main",
      branchId: "br_port_au_prince",
      role: "JUNIOR_TELLER",
      operational_profile: "teller",
      status: "SUSPENDED"
    },
    "employees/emp_bad_profile": {
      id: "emp_bad_profile",
      name: "Sales Clerk As Teller",
      email: "badprofile@finops.test",
      firebase_uid: "uid_bad_profile",
      business_id: "biz_main",
      branchId: "br_port_au_prince",
      role: "JUNIOR_TELLER",
      operational_profile: "commercial_agent",
      status: "ACTIVE"
    },
    "cash_tills/till_htg_j1": {
      id: "till_htg_j1",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      name: "Caisse HTG Junior 1",
      code: "TILL-HTG-01",
      type: "TILL",
      currency: "HTG",
      linked_account_code: "1010",
      linked_account_name: "Caisse HTG Principale",
      balance_cents: 100000, // 1,000.00 HTG
      status: "OPEN",
      assigned_teller_id: "emp_junior_1",
      assigned_teller_name: "Jean Junior",
      active_session_id: "sess_htg_j1_active"
    },
    "till_sessions/sess_htg_j1_active": {
      id: "sess_htg_j1_active",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      till_id: "till_htg_j1",
      teller_id: "uid_junior_1",
      teller_name: "Jean Junior",
      currency: "HTG",
      opened_at: "2026-04-10T08:00:00.000Z",
      opening_balance_cents: 100000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 100000,
      status: "ACTIVE"
    },
    "cash_tills/till_usd_j1": {
      id: "till_usd_j1",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      name: "Caisse USD Junior 1",
      code: "TILL-USD-01",
      type: "TILL",
      currency: "USD",
      linked_account_code: "1020",
      linked_account_name: "Caisse USD Principale",
      balance_cents: 50000, // 500.00 USD
      status: "OPEN",
      assigned_teller_id: "emp_junior_1",
      assigned_teller_name: "Jean Junior",
      active_session_id: "sess_usd_j1_active"
    },
    "till_sessions/sess_usd_j1_active": {
      id: "sess_usd_j1_active",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      till_id: "till_usd_j1",
      teller_id: "uid_junior_1",
      teller_name: "Jean Junior",
      currency: "USD",
      opened_at: "2026-04-10T08:05:00.000Z",
      opening_balance_cents: 50000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 50000,
      status: "ACTIVE"
    },
    "cash_tills/till_htg_closed": {
      id: "till_htg_closed",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      name: "Caisse HTG Fermée",
      code: "TILL-HTG-02",
      type: "TILL",
      currency: "HTG",
      linked_account_code: "1010",
      balance_cents: 25000,
      status: "CLOSED",
      assigned_teller_id: "emp_junior_1",
      assigned_teller_name: "Jean Junior",
      active_session_id: null
    },
    "cash_tills/till_htg_j2": {
      id: "till_htg_j2",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      name: "Caisse HTG Junior 2",
      code: "TILL-HTG-J2",
      type: "TILL",
      currency: "HTG",
      linked_account_code: "1010",
      balance_cents: 40000,
      status: "OPEN",
      assigned_teller_id: "emp_junior_2",
      assigned_teller_name: "Marie Junior",
      active_session_id: "sess_htg_j2"
    },
    "till_sessions/sess_htg_j2": {
      id: "sess_htg_j2",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      till_id: "till_htg_j2",
      teller_id: "uid_junior_2",
      teller_name: "Marie Junior",
      currency: "HTG",
      opened_at: "2026-04-10T08:00:00.000Z",
      opening_balance_cents: 40000,
      total_inflows_cents: 0,
      total_outflows_cents: 0,
      expected_closing_cents: 40000,
      status: "ACTIVE"
    },
    "cash_tills/till_other_branch": {
      id: "till_other_branch",
      business_id: "biz_main",
      branch_id: "br_cap_haitien",
      name: "Caisse Cap-Haïtien",
      code: "TILL-CAP-01",
      type: "TILL",
      currency: "HTG",
      linked_account_code: "1010",
      balance_cents: 80000,
      status: "OPEN",
      assigned_teller_id: "emp_junior_1",
      assigned_teller_name: "Jean Junior",
      active_session_id: "sess_cap_1"
    },
    "cash_tills/till_locked": {
      id: "till_locked",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      name: "Caisse Suspendue",
      code: "TILL-LOCKED",
      type: "TILL",
      currency: "HTG",
      linked_account_code: "1010",
      balance_cents: 10000,
      status: "LOCKED",
      assigned_teller_id: "emp_junior_1",
      assigned_teller_name: "Jean Junior",
      active_session_id: null
    },
    "branch_safes/safe_pap_htg": {
      id: "safe_pap_htg",
      business_id: "biz_main",
      branch_id: "br_port_au_prince",
      name: "Coffre PAP HTG",
      currency: "HTG",
      linked_account_code: "1011",
      balance_cents: 500000,
      status: "ACTIVE"
    }
  };
}

describe("FINOPS P0 — Unified Operational Cashier Workspace & Transaction Engine", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  afterEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
    PermissionService.reset();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // GROUP A — JUNIOR_TELLER OPERATIONAL FLOW & RESTRICTIONS
  // =========================================================================
  describe("Group A — JUNIOR_TELLER Operational Workspace & Boundaries", () => {
    it("returns server-verified operational context with teller-only catalog, locked currency/branch, and zero commercial/transfer ops", async () => {
      const { adminDb } = createMockAdminDb(buildStandardSeed());
      const juniorActor = makeActor();

      // Open HTG till
      const ctxHtg = await CashContainerAdminService.getTillOperationalContext({
        adminDb,
        actor: juniorActor,
        tillId: "till_htg_j1"
      });

      expect(ctxHtg.canCreateTransaction).toBe(true);
      expect(ctxHtg.blockCode).toBeNull();
      expect(ctxHtg.till.currency).toBe("HTG");
      expect(ctxHtg.till.linkedAccountCode).toBe("1010");
      expect(ctxHtg.session?.id).toBe("sess_htg_j1_active");
      expect(ctxHtg.effectiveRole).toBe("JUNIOR_TELLER");
      expect(ctxHtg.operationalProfile).toBe("teller");
      expect(ctxHtg.till.balanceCents).toBe(100000);
      expect(ctxHtg.till.availableBalanceCents).toBe(100000);
      expect(ctxHtg.permissions.canSwitchProfile).toBe(false);
      expect(ctxHtg.permissions.canEditAccounts).toBe(false);
      expect(ctxHtg.permissions.canSelectTill).toBe(false);
      expect(ctxHtg.permissions.canSelectCurrency).toBe(false);

      const allowedCodes = ctxHtg.allowedOperations.map((o) => o.code);
      // Teller catalog allowed
      expect(allowedCodes).toContain("1001"); // Cash Deposit
      expect(allowedCodes).toContain("4001"); // Transfer Payout
      expect(allowedCodes).toContain("5001"); // Bill Payment
      expect(allowedCodes).toContain("80001"); // Currency Exchange
      // Commercial & internal transfer operations strictly excluded
      expect(allowedCodes).not.toContain("3001"); // Sales
      expect(allowedCodes).not.toContain("3101"); // Services
      expect(allowedCodes).not.toContain("6001"); // Operating Expenses
      expect(allowedCodes).not.toContain("1910"); // Internal Cash Transfer
      expect(allowedCodes).not.toContain("2910"); // Clearing Settlement

      // Every allowed operation has balanced non-identical read-only accounting preview anchored to till 1010
      for (const op of ctxHtg.allowedOperations) {
        expect(op.resolvedDebitAccountCode).toBeTruthy();
        expect(op.resolvedCreditAccountCode).toBeTruthy();
        expect(op.resolvedDebitAccountCode).not.toBe(op.resolvedCreditAccountCode);
        expect([op.resolvedDebitAccountCode, op.resolvedCreditAccountCode]).toContain("1010");
      }

      // Open USD till maps cash leg to 1020
      const ctxUsd = await CashContainerAdminService.getTillOperationalContext({
        adminDb,
        actor: juniorActor,
        tillId: "till_usd_j1"
      });
      expect(ctxUsd.canCreateTransaction).toBe(true);
      expect(ctxUsd.till.currency).toBe("USD");
      for (const op of ctxUsd.allowedOperations) {
        expect([op.resolvedDebitAccountCode, op.resolvedCreditAccountCode]).toContain("1020");
      }

      // Closed till returns canCreateTransaction = false with explicit blockCode
      const ctxClosed = await CashContainerAdminService.getTillOperationalContext({
        adminDb,
        actor: juniorActor,
        tillId: "till_htg_closed"
      });
      expect(ctxClosed.canCreateTransaction).toBe(false);
      expect(ctxClosed.blockCode).toBe("TILL_NOT_OPEN");
      expect(ctxClosed.session).toBeNull();
    });

    it("executes allowed teller catalog operations (inflow, outflow, FX) and rejects commercial ops, wrong currency, account override, other till, other branch, and admin writes", async () => {
      const { adminDb } = createMockAdminDb(buildStandardSeed());
      const juniorActor = makeActor();

      // 1. Valid Cash Deposit (1001) on HTG till -> +25,000c
      const depositRes = await CashContainerAdminService.postTellerCashOperation({
        adminDb,
        actor: juniorActor,
        idempotencyKey: "k_j1_deposit_1",
        body: {
          tillId: "till_htg_j1",
          sessionId: "sess_htg_j1_active",
          transactionTypeCode: "1001",
          currency: "HTG",
          amountCents: 25000,
          counterpartyName: "Client Jean",
          description: "Dépôt guichet client"
        }
      });
      expect(depositRes.newBalanceCents).toBe(125000);
      expect(depositRes.debitAccountCode).toBe("1010");
      expect(depositRes.creditAccountCode).toBe("1200");
      expect(depositRes.flowBehavior).toBe(1);

      // 2. Valid Transfer Payout (4002) outflow -> -15,000c
      const payoutRes = await CashContainerAdminService.postTellerCashOperation({
        adminDb,
        actor: juniorActor,
        idempotencyKey: "k_j1_payout_1",
        body: {
          tillId: "till_htg_j1",
          sessionId: "sess_htg_j1_active",
          transactionTypeCode: "4002",
          currency: "HTG",
          amountCents: 15000,
          counterpartyName: "Bénéficiaire Luc",
          description: "Paiement transfert #4421"
        }
      });
      expect(payoutRes.newBalanceCents).toBe(110000);
      expect(payoutRes.debitAccountCode).toBe("2400");
      expect(payoutRes.creditAccountCode).toBe("1010");
      expect(payoutRes.flowBehavior).toBe(-1);

      // 3. Valid FX operation (80001) on USD till settles against 1920 FX_CLEARING
      const fxRes = await CashContainerAdminService.postTellerCashOperation({
        adminDb,
        actor: juniorActor,
        idempotencyKey: "k_j1_fx_1",
        body: {
          tillId: "till_usd_j1",
          sessionId: "sess_usd_j1_active",
          transactionTypeCode: "80001",
          currency: "USD",
          amountCents: 10000,
          exchangeRate: 132.5,
          counterpartyName: "Client Change",
          description: "Achat 100 USD au guichet"
        }
      });
      expect(fxRes.newBalanceCents).toBe(60000);
      expect(fxRes.debitAccountCode).toBe("1020");
      expect(fxRes.creditAccountCode).toBe("1920");

      // 4. Reject commercial operation (3001 Sales) for teller profile
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_j1_sales_forbidden",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "3001",
            currency: "HTG",
            amountCents: 5000
          }
        })
      ).rejects.toMatchObject({ code: "OPERATION_FORBIDDEN_FOR_PROFILE" });

      // 5. Reject operating expense (6001) for teller profile
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_j1_exp_forbidden",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "6001",
            currency: "HTG",
            amountCents: 5000
          }
        })
      ).rejects.toMatchObject({ code: "OPERATION_FORBIDDEN_FOR_PROFILE" });

      // 6. Reject currency mismatch (USD on HTG till)
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_j1_wrong_curr",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1001",
            currency: "USD",
            amountCents: 5000
          }
        })
      ).rejects.toMatchObject({ code: "CURRENCY_MISMATCH" });

      // 7. Reject client debit/credit account override
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_j1_override_acct",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 5000,
            debitAccountCode: "9999"
          }
        })
      ).rejects.toMatchObject({ code: "CLIENT_ACCOUNT_OVERRIDE_FORBIDDEN" });

      // 8. Reject access to another teller's till
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_j1_other_till",
          body: {
            tillId: "till_htg_j2",
            sessionId: "sess_htg_j2",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 5000
          }
        })
      ).rejects.toMatchObject({ code: "TILL_ASSIGNED_TO_ANOTHER_TELLER" });

      // 9. Reject access to another branch's till
      await expect(
        CashContainerAdminService.getTillOperationalContext({
          adminDb,
          actor: juniorActor,
          tillId: "till_other_branch"
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });

      // 10. Reject admin mutations (upsertTill, assignTillTeller, upsertSafe)
      await expect(
        CashContainerAdminService.upsertTill({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_j1_admin_till",
          body: { id: "till_new", branch_id: "br_port_au_prince", name: "Rogue", currency: "HTG" }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      await expect(
        CashContainerAdminService.upsertSafe({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_j1_admin_safe",
          body: { id: "safe_new", branch_id: "br_port_au_prince", name: "Rogue Safe", currency: "HTG" }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
    });
  });

  // =========================================================================
  // GROUP B — OWNER STRICT SEPARATION (SUPERVISION ONLY, NEVER AUTO-TELLER)
  // =========================================================================
  describe("Group B — OWNER Strict Supervision Separation", () => {
    it("allows OWNER supervision context & till management but strictly forbids till session open and teller transaction execution", async () => {
      const { adminDb } = createMockAdminDb(buildStandardSeed());
      const ownerActor = makeActor({
        uid: "uid_owner_1",
        email: "owner@finops.test",
        role: "OWNER",
        branch_id: ""
      });

      // OWNER can inspect operational context in read-only supervision mode
      const ctx = await CashContainerAdminService.getTillOperationalContext({
        adminDb,
        actor: ownerActor,
        tillId: "till_htg_j1"
      });
      expect(ctx.canCreateTransaction).toBe(false);
      expect(ctx.blockCode).toBe("FORBIDDEN_ROLE");
      expect(ctx.permissions.canSuperviseTill).toBe(true);
      expect(ctx.permissions.canApproveTransfers).toBe(true);
      expect(ctx.permissions.isReadOnly).toBe(true);

      // OWNER cannot open a till session as a cashier
      await expect(
        CashContainerAdminService.openTillSession({
          adminDb,
          actor: ownerActor,
          idempotencyKey: "k_owner_open",
          body: { tillId: "till_htg_closed", openingBalanceCents: 0 }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      // OWNER cannot post a counter transaction on an employee till
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: ownerActor,
          idempotencyKey: "k_owner_tx",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 10000
          }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      // OWNER retains till admin supervision
      const created = await CashContainerAdminService.upsertTill({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "k_owner_create_till",
        body: { id: "till_owner_created", branch_id: "br_port_au_prince", name: "Caisse 3", currency: "HTG" }
      });
      expect(created.till.id).toBe("till_owner_created");

      // OWNER retains General Ledger permission
      PermissionService.init("OWNER", [], FULL_FEATURES, "ENTERPRISE", "ACTIVE", "biz_main");
      expect(PermissionService.hasModule("ledger")).toBe(true);
      expect(PermissionService.can("transfer.approve")).toBe(true);
    });
  });

  // =========================================================================
  // GROUP C — MANAGER / HEAD_TELLER / MASTER_HEAD_TELLER / ACCOUNTANT / AUDITOR
  // =========================================================================
  describe("Group C — Role Matrix & Scope Enforcement", () => {
    it("enforces branch scope for MANAGER/HEAD_TELLER, blocks ACCOUNTANT/AUDITOR from till ops, and denies transfer.approve to MASTER_HEAD_TELLER", async () => {
      const { adminDb } = createMockAdminDb(buildStandardSeed());

      const managerPap = makeActor({ uid: "uid_mgr_pap", role: "MANAGER", branch_id: "br_port_au_prince" });
      const headPap = makeActor({ uid: "uid_head_1", role: "HEAD_TELLER", branch_id: "br_port_au_prince" });
      const masterHead = makeActor({ uid: "uid_master_head", role: "MASTER_HEAD_TELLER", branch_id: "br_port_au_prince" });
      const accountant = makeActor({ uid: "uid_acc_1", role: "ACCOUNTANT", branch_id: "" });
      const auditor = makeActor({ uid: "uid_aud_1", role: "AUDITOR", branch_id: "" });

      // MANAGER can supervise own branch till, blocked on other branch, blocked from counter tx
      const mgrCtx = await CashContainerAdminService.getTillOperationalContext({
        adminDb,
        actor: managerPap,
        tillId: "till_htg_j1"
      });
      expect(mgrCtx.canCreateTransaction).toBe(false);
      expect(mgrCtx.permissions.canSuperviseTill).toBe(true);

      await expect(
        CashContainerAdminService.getTillOperationalContext({
          adminDb,
          actor: managerPap,
          tillId: "till_other_branch"
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });

      // HEAD_TELLER blocked from other branch
      await expect(
        CashContainerAdminService.getTillOperationalContext({
          adminDb,
          actor: headPap,
          tillId: "till_other_branch"
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });

      // MASTER_HEAD_TELLER can supervise across branches, but NEVER approve internal transfers
      const mhCtx = await CashContainerAdminService.getTillOperationalContext({
        adminDb,
        actor: masterHead,
        tillId: "till_other_branch"
      });
      expect(mhCtx.permissions.canSuperviseTill).toBe(true);
      expect(mhCtx.permissions.canApproveTransfers).toBe(false);

      PermissionService.init("MASTER_HEAD_TELLER", [], FULL_FEATURES, "ENTERPRISE", "ACTIVE", "biz_main");
      expect(PermissionService.can("transfer.approve")).toBe(false);
      expect(PermissionService.can("transfer.reject")).toBe(false);

      // ACCOUNTANT & AUDITOR strictly blocked from counter transactions
      for (const nonTeller of [accountant, auditor]) {
        await expect(
          CashContainerAdminService.postTellerCashOperation({
            adminDb,
            actor: nonTeller,
            idempotencyKey: `k_block_${nonTeller.role}`,
            body: {
              tillId: "till_htg_j1",
              sessionId: "sess_htg_j1_active",
              transactionTypeCode: "1001",
              currency: "HTG",
              amountCents: 5000
            }
          })
        ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
      }
    });
  });

  // =========================================================================
  // GROUP D — DOUBLE-ENTRY LEDGER, ZERO DUPLICATES & STATEMENT RECONCILIATION
  // =========================================================================
  describe("Group D — Double-Entry Accounting, Zero Duplicates & Reconciliation", () => {
    it("writes exactly 1 balanced GL entry + 1 teller_transactions entry, syncs till & session totals, and reconciles cleanly with TillBalanceCalculator & TillStatementService", async () => {
      const { adminDb, store } = createMockAdminDb(buildStandardSeed());
      const juniorActor = makeActor();

      // Seed opening balance GL entry (POSTED) matching till's initial 100,000c
      store.set("ledger_transactions/gl_opening_htg", {
        id: "gl_opening_htg",
        business_id: "biz_main",
        branch_id: "br_port_au_prince",
        till_id: "till_htg_j1",
        date: "2026-04-10",
        timestamp: "2026-04-10T08:00:00.000Z",
        currency: "HTG",
        amount: 1000,
        amount_cents: 100000,
        debit_account: "1010",
        credit_account: "1011",
        debit_account_code: "1010",
        credit_account_code: "1011",
        debit_amount_cents: 100000,
        credit_amount_cents: 100000,
        status: "POSTED",
        description: "Approvisionnement ouverture"
      });

      const txIn = await CashContainerAdminService.postTellerCashOperation({
        adminDb,
        actor: juniorActor,
        idempotencyKey: "k_recon_in_1",
        body: {
          tillId: "till_htg_j1",
          sessionId: "sess_htg_j1_active",
          transactionTypeCode: "1001",
          currency: "HTG",
          amountCents: 40000,
          counterpartyName: "Client A",
          description: "Dépôt 400 HTG"
        }
      });

      const txOut = await CashContainerAdminService.postTellerCashOperation({
        adminDb,
        actor: juniorActor,
        idempotencyKey: "k_recon_out_1",
        body: {
          tillId: "till_htg_j1",
          sessionId: "sess_htg_j1_active",
          transactionTypeCode: "4002",
          currency: "HTG",
          amountCents: 12500,
          counterpartyName: "Client B",
          description: "Paiement transfert 125 HTG"
        }
      });

      // Verify exact document counts (1 opening + 2 new GL = 3 GL; 2 teller_transactions)
      const glDocs = Array.from(store.entries())
        .filter(([k]) => k.startsWith("ledger_transactions/"))
        .map(([, v]) => v as LedgerTransaction);
      const ttxDocs = Array.from(store.entries())
        .filter(([k]) => k.startsWith("teller_transactions/"))
        .map(([, v]) => v);

      expect(glDocs).toHaveLength(3);
      expect(ttxDocs).toHaveLength(2);

      // Verify strict double-entry equality on both newly posted GL docs
      const glIn = store.get(`ledger_transactions/${txIn.ledgerTransactionId}`)!;
      const glOut = store.get(`ledger_transactions/${txOut.ledgerTransactionId}`)!;
      expect(glIn.debit_amount_cents).toBe(40000);
      expect(glIn.credit_amount_cents).toBe(40000);
      expect(glIn.debit_account_code).toBe("1010");
      expect(glIn.credit_account_code).toBe("1200");
      expect(glIn.teller_transaction_id).toBe(txIn.transactionId);
      expect(glIn.till_session_id).toBe("sess_htg_j1_active");

      expect(glOut.debit_amount_cents).toBe(12500);
      expect(glOut.credit_amount_cents).toBe(12500);
      expect(glOut.debit_account_code).toBe("2400");
      expect(glOut.credit_account_code).toBe("1010");
      expect(glOut.teller_transaction_id).toBe(txOut.transactionId);

      // Verify till balance & session totals atomically synced
      const updatedTill = store.get("cash_tills/till_htg_j1")!;
      const updatedSession = store.get("till_sessions/sess_htg_j1_active")!;
      expect(updatedTill.balance_cents).toBe(127500);
      expect(updatedSession.total_inflows_cents).toBe(40000);
      expect(updatedSession.total_outflows_cents).toBe(12500);
      expect(updatedSession.expected_closing_cents).toBe(127500);

      // Verify GL balance calculator matches till projection with zero drift
      const computedSummary = computeTillLedgerBalance(updatedTill as any, glDocs);
      expect(computedSummary.glCalculatedBalanceCents).toBe(127500);
      expect(computedSummary.cachedBalanceCents).toBe(127500);
      expect(computedSummary.glSyncDeltaCents).toBe(0);
      expect(computedSummary.glMatchedEntriesCount).toBe(3);

      // Verify TillStatementService reconciles without double-counting GL + teller_transactions
      const statement = buildTillStatement({
        till: updatedTill as any,
        ledgerTransactions: glDocs,
        tellerTransactions: ttxDocs as any
      });
      expect(statement.closingBalanceCents).toBe(127500);
      expect(statement.fullLedgerClosingBalanceCents).toBe(127500);
      expect(statement.movements.length).toBe(3);
    });
  });

  // =========================================================================
  // GROUP E — MAKER-CHECKER & INTERNAL TRANSFERS GOVERNANCE
  // =========================================================================
  describe("Group E — Maker-Checker & Internal Transfers", () => {
    it("blocks internal transfer/clearing codes on direct teller endpoint and reserves pending outgoing transfers against outflows", async () => {
      const seed = buildStandardSeed();
      // Add a pending outgoing internal transfer reserving 80,000c of the 100,000c till balance
      seed["internal_transfers/tr_pending_1"] = {
        id: "tr_pending_1",
        business_id: "biz_main",
        branch_id: "br_port_au_prince",
        source_type: "TILL",
        source_id: "till_htg_j1",
        source_name: "Caisse HTG Junior 1",
        destination_type: "SAFE",
        destination_id: "safe_pap_htg",
        destination_name: "Coffre PAP HTG",
        currency: "HTG",
        amount_cents: 80000,
        status: "PENDING_APPROVAL",
        initiated_by: "uid_head_1",
        initiated_by_name: "Paul Chef Caisse",
        created_at: "2026-04-10T09:00:00.000Z"
      };
      const { adminDb } = createMockAdminDb(seed);
      const juniorActor = makeActor();

      // 1. Direct posting of Internal Cash Transfer (1910) forbidden
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_tr_direct_1910",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1910",
            currency: "HTG",
            amountCents: 10000
          }
        })
      ).rejects.toMatchObject({ code: "INTERNAL_TRANSFER_WORKFLOW_REQUIRED" });

      // 2. Operational context accurately reports reserved & available liquidity
      const ctx = await CashContainerAdminService.getTillOperationalContext({
        adminDb,
        actor: juniorActor,
        tillId: "till_htg_j1"
      });
      expect(ctx.till.balanceCents).toBe(100000);
      expect(ctx.till.pendingReservedCents).toBe(80000);
      expect(ctx.till.availableBalanceCents).toBe(20000);
      expect(ctx.pendingTransfersCount).toBe(1);

      // 3. Outflow (4002) exceeding available (25,000 > 20,000) is strictly blocked
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: juniorActor,
          idempotencyKey: "k_overdraw_reserved",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "4002",
            currency: "HTG",
            amountCents: 25000
          }
        })
      ).rejects.toMatchObject({ code: "INSUFFICIENT_AVAILABLE_BALANCE" });

      // 4. MASTER_HEAD_TELLER cannot approve internal transfers (Maker-Checker & RBAC)
      vi.spyOn(firebaseAdminModule, "getAdminFirestore").mockReturnValue(adminDb);
      await expect(
        ServerInternalTransferEngine.approveTransfer(
          "tr_pending_1",
          { businessId: "biz_main", idempotencyKey: "k_mh_approve_blocked" },
          {
            uid: "uid_master_head",
            name: "Claire Master Head",
            role: "MASTER_HEAD_TELLER",
            business_id: "biz_main",
            branch_id: "br_port_au_prince"
          }
        )
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      // 5. Maker-Checker: OWNER who initiates cannot approve their own transfer
      seed["internal_transfers/tr_owner_self"] = {
        ...seed["internal_transfers/tr_pending_1"],
        id: "tr_owner_self",
        initiator_id: "uid_owner_self",
        initiator_name: "Owner Self"
      };
      const { adminDb: db2 } = createMockAdminDb(seed);
      vi.spyOn(firebaseAdminModule, "getAdminFirestore").mockReturnValue(db2);
      await expect(
        ServerInternalTransferEngine.approveTransfer(
          "tr_owner_self",
          { businessId: "biz_main", idempotencyKey: "k_owner_self_approve" },
          {
            uid: "uid_owner_self",
            name: "Owner Self",
            role: "OWNER",
            business_id: "biz_main"
          }
        )
      ).rejects.toThrow(/Maker-Checker|propre|initié|auto-approbation|MAKER_CHECKER/i);
    });
  });

  // =========================================================================
  // GROUP F — SECURITY, IDOR, ROLLBACK, PERIOD LOCK & IDEMPOTENCY
  // =========================================================================
  describe("Group F — Security, Resilience, Period Lock & Atomic Rollback", () => {
    it("enforces cross-tenant isolation, inactive actor rejection, profile check, closed period, locked till, session conflict, idempotency, system field protection, and atomic rollback", async () => {
      const seed = buildStandardSeed();
      // Assign locked/inactive/bad-profile test tills
      seed["cash_tills/till_inactive_emp"] = {
        ...seed["cash_tills/till_htg_j1"],
        id: "till_inactive_emp",
        assigned_teller_id: "emp_inactive",
        active_session_id: "sess_inactive_emp"
      };
      seed["till_sessions/sess_inactive_emp"] = {
        ...seed["till_sessions/sess_htg_j1_active"],
        id: "sess_inactive_emp",
        till_id: "till_inactive_emp"
      };
      seed["cash_tills/till_bad_profile"] = {
        ...seed["cash_tills/till_htg_j1"],
        id: "till_bad_profile",
        assigned_teller_id: "emp_bad_profile",
        active_session_id: "sess_bad_profile"
      };
      seed["till_sessions/sess_bad_profile"] = {
        ...seed["till_sessions/sess_htg_j1_active"],
        id: "sess_bad_profile",
        till_id: "till_bad_profile"
      };

      const { adminDb, store } = createMockAdminDb(seed);

      // 1. Cross-tenant isolation
      await expect(
        CashContainerAdminService.getTillOperationalContext({
          adminDb,
          actor: makeActor({ business_id: "biz_evil" }),
          tillId: "till_htg_j1"
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_TENANT_ACCESS" });

      // 2. Suspended/inactive teller blocked
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor({ uid: "uid_inactive", email: "inactive@finops.test" }),
          idempotencyKey: "k_inactive_1",
          body: {
            tillId: "till_inactive_emp",
            sessionId: "sess_inactive_emp",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 1000
          }
        })
      ).rejects.toMatchObject({ code: "INACTIVE_ACTOR" });

      // 3. Conflicting operational profile (commercial_agent) blocked
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor({ uid: "uid_bad_profile", email: "badprofile@finops.test" }),
          idempotencyKey: "k_bad_prof_1",
          body: {
            tillId: "till_bad_profile",
            sessionId: "sess_bad_profile",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 1000
          }
        })
      ).rejects.toMatchObject({ code: "INVALID_OPERATIONAL_PROFILE" });

      // 4. Locked till blocked
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_locked_1",
          body: {
            tillId: "till_locked",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 1000
          }
        })
      ).rejects.toMatchObject({ code: "TILL_LOCKED" });

      // 5. Session conflict (stale/foreign sessionId) blocked
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_sess_conflict",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_stale_999",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 1000
          }
        })
      ).rejects.toMatchObject({ code: "TILL_SESSION_CONFLICT" });

      // 6. Invalid FX rate rejected
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_bad_fx_rate",
          body: {
            tillId: "till_usd_j1",
            sessionId: "sess_usd_j1_active",
            transactionTypeCode: "80001",
            currency: "USD",
            amountCents: 5000,
            exchangeRate: -10
          }
        })
      ).rejects.toMatchObject({ code: "INVALID_EXCHANGE_RATE" });

      // 7. Closed accounting period blocks posting
      const currentMonthKey = new Date().toISOString().slice(0, 7);
      store.set(`accounting_periods/biz_main_${currentMonthKey}`, {
        id: `biz_main_${currentMonthKey}`,
        business_id: "biz_main",
        period: currentMonthKey,
        status: "CLOSED"
      });
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_closed_period",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 5000
          }
        })
      ).rejects.toMatchObject({ code: "ACCOUNTING_PERIOD_CLOSED" });
      store.delete(`accounting_periods/biz_main_${currentMonthKey}`);

      // 8a. Client status injection is hard-rejected (CLIENT_STATUS_INJECTION_FORBIDDEN)
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_status_inject_1",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 7500,
            status: "DELETED"
          }
        })
      ).rejects.toMatchObject({ code: "CLIENT_STATUS_INJECTION_FORBIDDEN" });

      // 8b. Client date injection is also hard-rejected (CLIENT_DATE_INJECTION_FORBIDDEN)
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_date_inject_1",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 7500,
            date: "1999-01-01"
          }
        })
      ).rejects.toMatchObject({ code: "CLIENT_DATE_INJECTION_FORBIDDEN" });

      // 8c. Client system field (isImmutable) injection is also hard-rejected (CLIENT_SYSTEM_FIELD_FORBIDDEN)
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_sys_field_inject_1",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 7500,
            isImmutable: false
          }
        })
      ).rejects.toMatchObject({ code: "CLIENT_SYSTEM_FIELD_FORBIDDEN" });

      // 8d. Valid payload sets authoritative server fields (POSTED, isImmutable: true, server date) + idempotency replay & mismatch
      const cleanPayload = {
        tillId: "till_htg_j1",
        sessionId: "sess_htg_j1_active",
        transactionTypeCode: "1001",
        currency: "HTG",
        amountCents: 7500
      };
      const first = await CashContainerAdminService.postTellerCashOperation({
        adminDb,
        actor: makeActor(),
        idempotencyKey: "k_idem_sec_1",
        body: cleanPayload
      });
      const glDoc = store.get(`ledger_transactions/${first.ledgerTransactionId}`)!;
      expect(glDoc.status).toBe("POSTED");
      expect(glDoc.isImmutable).toBe(true);
      expect(glDoc.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const replay = await CashContainerAdminService.postTellerCashOperation({
        adminDb,
        actor: makeActor(),
        idempotencyKey: "k_idem_sec_1",
        body: cleanPayload
      });
      expect(replay.replayed).toBe(true);
      expect(store.get("cash_tills/till_htg_j1")?.balance_cents).toBe(107500);

      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_idem_sec_1",
          body: { ...cleanPayload, amountCents: 9999 }
        })
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });

      // 9. Atomic rollback when forensic signing fails (zero partial writes)
      const balanceBeforeFailure = store.get("cash_tills/till_htg_j1")!.balance_cents;
      const glCountBefore = Array.from(store.keys()).filter((k) => k.startsWith("ledger_transactions/")).length;
      const ttxCountBefore = Array.from(store.keys()).filter((k) => k.startsWith("teller_transactions/")).length;
      delete process.env.FORENSIC_HMAC_SECRET_V2;
      await expect(
        CashContainerAdminService.postTellerCashOperation({
          adminDb,
          actor: makeActor(),
          idempotencyKey: "k_rollback_forensic",
          body: {
            tillId: "till_htg_j1",
            sessionId: "sess_htg_j1_active",
            transactionTypeCode: "1001",
            currency: "HTG",
            amountCents: 5000
          }
        })
      ).rejects.toThrow(/FORENSIC_HMAC_SECRET|secret/i);

      expect(store.get("cash_tills/till_htg_j1")!.balance_cents).toBe(balanceBeforeFailure);
      expect(Array.from(store.keys()).filter((k) => k.startsWith("ledger_transactions/")).length).toBe(glCountBefore);
      expect(Array.from(store.keys()).filter((k) => k.startsWith("teller_transactions/")).length).toBe(ttxCountBefore);
    });
  });

  // =========================================================================
  // GROUP G — UI REUSE OF CreateTransactionDialog (CASHIER_TILL vs LEDGER)
  // =========================================================================
  describe("Group G — Unified CreateTransactionDialog UI Adaptation", () => {
    const sampleContext: TillOperationalContext = {
      businessId: "biz_main",
      actorUid: "uid_junior_1",
      employeeId: "emp_junior_1",
      employeeName: "Jean Junior",
      effectiveRole: "JUNIOR_TELLER",
      operationalProfile: "teller",
      businessDate: "2026-04-10",
      till: {
        id: "till_htg_j1",
        name: "Caisse HTG Junior 1",
        currency: "HTG",
        branchId: "br_port_au_prince",
        departmentId: null,
        status: "OPEN",
        linkedAccountCode: "1010",
        balanceCents: 100000,
        pendingReservedCents: 0,
        availableBalanceCents: 100000,
        assignedTellerId: "emp_junior_1",
        assignedTellerName: "Jean Junior"
      },
      session: {
        id: "sess_htg_j1_active",
        status: "ACTIVE",
        openedAt: "2026-04-10T08:00:00.000Z",
        businessDate: "2026-04-10",
        openingBalanceCents: 100000,
        totalInflowsCents: 0,
        totalOutflowsCents: 0,
        expectedClosingCents: 100000
      },
      canCreateTransaction: true,
      blockCode: null,
      blockReason: null,
      permissions: {
        canSwitchProfile: false,
        canEditAccounts: false,
        canSelectTill: false,
        canSelectCurrency: false,
        canInitiateTransfers: true,
        canApproveTransfers: false,
        canSuperviseTill: false,
        isReadOnly: false
      },
      allowedOperations: [
        {
          id: "sys_1001",
          code: "1001",
          name: "Cash Deposit",
          category: "Deposits",
          behavior: 1,
          currency: "ALL",
          resolvedDebitAccountCode: "1010",
          resolvedDebitAccountName: "Caisse HTG Principale",
          resolvedCreditAccountCode: "1200",
          resolvedCreditAccountName: "Accounts Receivable",
          requiresExchangeRate: false
        }
      ],
      recentTransactions: [],
      pendingTransfersCount: 0
    };

    it("renders CASHIER_TILL mode with locked context, read-only accounting preview, and zero profile switcher or editable debit/credit inputs", () => {
      const html = renderToStaticMarkup(
        <CreateTransactionDialog
          isOpen={true}
          onClose={() => {}}
          branches={[]}
          departments={[]}
          employees={[]}
          current_business_id="biz_main"
          onSave={async () => {}}
          currentRole="JUNIOR_TELLER"
          currentOperationalProfile="teller"
          mode="CASHIER_TILL"
          cashierContext={sampleContext}
        />
      );

      expect(html).toContain("Guichet Opérationnel — Caisse HTG Junior 1");
      expect(html).toContain("Caisse HTG Junior 1");
      expect(html).toContain("Jean Junior");
      expect(html).toContain("JUNIOR_TELLER");
      expect(html).toContain("Valider la Transaction");
      expect(html).toContain("Mono-devise verrouillée");
      // No profile switcher buttons in CASHIER_TILL mode
      expect(html).not.toContain("Agent Commercial / Ventes");
      expect(html).not.toContain("Comptable / Direction");
      // No editable debit/credit account text inputs
      expect(html).not.toContain('placeholder="Ex: 1111"');
    });

    it("renders explicit blocked state in CASHIER_TILL mode when till session is closed", () => {
      const blockedContext: TillOperationalContext = {
        ...sampleContext,
        till: { ...sampleContext.till, status: "CLOSED" },
        session: null,
        canCreateTransaction: false,
        blockCode: "TILL_NOT_OPEN",
        blockReason: "La caisse est fermée. Ouvrez une session active avant de saisir une transaction."
      };

      const html = renderToStaticMarkup(
        <CreateTransactionDialog
          isOpen={true}
          onClose={() => {}}
          branches={[]}
          departments={[]}
          employees={[]}
          current_business_id="biz_main"
          onSave={async () => {}}
          currentRole="JUNIOR_TELLER"
          currentOperationalProfile="teller"
          mode="CASHIER_TILL"
          cashierContext={blockedContext}
        />
      );

      expect(html).toContain("Ouvrez une session active");
      expect(html).toContain("disabled");
    });

    it("preserves backward-compatible LEDGER mode for OWNER", () => {
      const html = renderToStaticMarkup(
        <CreateTransactionDialog
          isOpen={true}
          onClose={() => {}}
          branches={[]}
          departments={[]}
          employees={[]}
          current_business_id="biz_main"
          onSave={async () => {}}
          currentRole="OWNER"
          currentOperationalProfile="admin"
          mode="LEDGER"
        />
      );

      expect(html).toContain("Guichet Opérationnel — Nouvelle Transaction");
      expect(html).toContain("Enregistrer l&#x27;Écriture");
    });
  });
});
