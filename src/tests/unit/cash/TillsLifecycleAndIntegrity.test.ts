import { beforeAll, describe, expect, it } from "vitest";
import { CashContainerAdminService } from "../../../domains/cash/services/CashContainerAdminService";
import { computeTillLedgerBalance } from "../../../domains/cash/services/TillBalanceCalculator";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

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
        if (filters.every((f) => data[f.field] === f.value)) {
          docs.push({ id: docId, exists: true, data: () => JSON.parse(JSON.stringify(data)) });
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
              return { id: docId, exists: Boolean(d), data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined) };
            }
          };
        },
        where(field: string, _op: string, value: any) {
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
          writes.push({ path: ref.path, data: JSON.parse(JSON.stringify(data)), merge: options?.merge });
        },
        update(ref: any, data: any) {
          writes.push({ path: ref.path, data: JSON.parse(JSON.stringify(data)), merge: true });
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
  uid: "owner_1",
  role: "OWNER",
  business_id: "biz_1",
  branch_id: "br_1",
  isSuperAdmin: false
};

const baseSeed = {
  "employees/emp_teller_1": {
    id: "emp_teller_1",
    name: "Alice Teller",
    business_id: "biz_1",
    branchId: "br_1",
    role: "SENIOR_TELLER",
    operational_profile: "teller",
    status: "ACTIVE",
    firebase_uid: "uid_teller_1"
  },
  "employees/emp_teller_2": {
    id: "emp_teller_2",
    name: "Bob Teller",
    business_id: "biz_1",
    branchId: "br_1",
    role: "JUNIOR_TELLER",
    operational_profile: "teller",
    status: "ACTIVE",
    firebase_uid: "uid_teller_2"
  },
  "employees/emp_other_branch": {
    id: "emp_other_branch",
    name: "Br2 Teller",
    business_id: "biz_1",
    branchId: "br_2",
    role: "SENIOR_TELLER",
    operational_profile: "teller",
    status: "ACTIVE"
  },
  "employees/emp_terminated": {
    id: "emp_terminated",
    name: "Former Teller",
    business_id: "biz_1",
    branchId: "br_1",
    role: "SENIOR_TELLER",
    operational_profile: "teller",
    status: "TERMINATED"
  },
  "employees/emp_other_biz": {
    id: "emp_other_biz",
    name: "Other Biz",
    business_id: "biz_2",
    branchId: "br_1",
    role: "SENIOR_TELLER",
    operational_profile: "teller",
    status: "ACTIVE"
  }
};

describe("Tills Lifecycle, Ownership, Assignment History & GL Balance", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "test-secret-key-for-hmac-v2-at-least-32-chars";
  });

  it("requires branch_id on creation and validates teller assignment with history", async () => {
    const { adminDb, store } = createMockAdminDb(baseSeed);

    // Missing branch_id rejected
    await expect(
      CashContainerAdminService.upsertTill({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "k_no_br",
        body: { id: "till_no_br", business_id: "biz_1", name: "No Branch", currency: "HTG" }
      })
    ).rejects.toMatchObject({ code: "MISSING_BRANCH_SCOPE" });

    // Create till in br_1
    const { till } = await CashContainerAdminService.upsertTill({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "k_create_1",
      body: { id: "till_htg_1", business_id: "biz_1", branch_id: "br_1", name: "Caisse 1", currency: "HTG" }
    });
    expect(till.status).toBe("CLOSED");
    expect(till.branch_id).toBe("br_1");

    // Assign to emp_teller_1
    await CashContainerAdminService.assignTillTeller({
      adminDb,
      actor: ownerActor,
      tillId: "till_htg_1",
      idempotencyKey: "k_assign_1",
      body: { businessId: "biz_1", branchId: "br_1", tellerId: "emp_teller_1" }
    });

    const savedTill = store.get("cash_tills/till_htg_1");
    expect(savedTill?.assigned_teller_id).toBe("emp_teller_1");
    expect(savedTill?.assignment_history).toHaveLength(1);
    expect(savedTill?.assignment_history[0].assigned_by).toBe("owner_1");
  });

  it("rejects cross-tenant, cross-branch, terminated, duplicate-currency, and open-till reassignment", async () => {
    const { adminDb } = createMockAdminDb(baseSeed);

    await CashContainerAdminService.upsertTill({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "k_c1",
      body: { id: "till_htg_1", business_id: "biz_1", branch_id: "br_1", name: "Caisse 1", currency: "HTG" }
    });
    await CashContainerAdminService.upsertTill({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "k_c2",
      body: { id: "till_htg_2", business_id: "biz_1", branch_id: "br_1", name: "Caisse 2", currency: "HTG" }
    });
    await CashContainerAdminService.assignTillTeller({
      adminDb,
      actor: ownerActor,
      tillId: "till_htg_1",
      idempotencyKey: "k_a1",
      body: { businessId: "biz_1", branchId: "br_1", tellerId: "emp_teller_1" }
    });

    // Duplicate HTG till for same employee rejected
    await expect(
      CashContainerAdminService.assignTillTeller({
        adminDb,
        actor: ownerActor,
        tillId: "till_htg_2",
        idempotencyKey: "k_dup_curr",
        body: { businessId: "biz_1", branchId: "br_1", tellerId: "emp_teller_1" }
      })
    ).rejects.toMatchObject({ code: "DUPLICATE_CURRENCY_ASSIGNMENT" });

    // Cross-tenant employee rejected
    await expect(
      CashContainerAdminService.assignTillTeller({
        adminDb,
        actor: ownerActor,
        tillId: "till_htg_2",
        idempotencyKey: "k_xbiz",
        body: { businessId: "biz_1", branchId: "br_1", tellerId: "emp_other_biz" }
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_TENANT_ACCESS" });

    // Cross-branch employee rejected
    await expect(
      CashContainerAdminService.assignTillTeller({
        adminDb,
        actor: ownerActor,
        tillId: "till_htg_2",
        idempotencyKey: "k_xbr_emp",
        body: { businessId: "biz_1", branchId: "br_1", tellerId: "emp_other_branch" }
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });

    // Terminated employee rejected
    await expect(
      CashContainerAdminService.assignTillTeller({
        adminDb,
        actor: ownerActor,
        tillId: "till_htg_2",
        idempotencyKey: "k_term",
        body: { businessId: "biz_1", branchId: "br_1", tellerId: "emp_terminated" }
      })
    ).rejects.toMatchObject({ code: "INACTIVE_STATUS" });

    // Open till_htg_1 as emp_teller_1 (via firebase_uid), then block reassignment while OPEN
    await CashContainerAdminService.openTillSession({
      adminDb,
      actor: { uid: "uid_teller_1", role: "SENIOR_TELLER", business_id: "biz_1", branch_id: "br_1", isSuperAdmin: false },
      idempotencyKey: "k_open_1",
      body: { tillId: "till_htg_1", operatorProfile: "teller" }
    });

    await expect(
      CashContainerAdminService.assignTillTeller({
        adminDb,
        actor: ownerActor,
        tillId: "till_htg_1",
        idempotencyKey: "k_reassign_open",
        body: { businessId: "biz_1", branchId: "br_1", tellerId: "emp_teller_2" }
      })
    ).rejects.toMatchObject({ code: "TILL_OPEN_REASSIGN_FORBIDDEN" });

    // Another teller cannot operate till assigned to emp_teller_1
    await expect(
      CashContainerAdminService.postTellerCashOperation({
        adminDb,
        actor: { uid: "uid_teller_2", role: "JUNIOR_TELLER", business_id: "biz_1", branch_id: "br_1", isSuperAdmin: false },
        idempotencyKey: "k_other_teller_op",
        body: {
          tillId: "till_htg_1",
          amountCents: 10000,
          flowBehavior: 1,
          currency: "HTG",
          operatorProfile: "teller"
        }
      })
    ).rejects.toMatchObject({ code: "TILL_ASSIGNED_TO_ANOTHER_TELLER" });
  });

  it("computes till GL balance, currency isolation, and pending transfer reservations", () => {
    const till: any = {
      id: "till_htg_1",
      business_id: "biz_1",
      branch_id: "br_1",
      currency: "HTG",
      linked_account_code: "1010",
      balance_cents: 150000
    };

    const ledgerTxs: any[] = [
      { id: "gl1", till_id: "till_htg_1", currency: "HTG", debit_account_code: "1010", credit_account_code: "4010", amount: 2000, status: "POSTED" },
      { id: "gl2", till_id: "till_htg_1", currency: "HTG", debit_account_code: "5010", credit_account_code: "1010", amount: 500, status: "POSTED" },
      { id: "gl_rev", till_id: "till_htg_1", currency: "HTG", debit_account_code: "1010", credit_account_code: "4010", amount: 999, status: "REVERSED" },
      { id: "gl_usd", till_id: "till_htg_1", currency: "USD", debit_account_code: "1010", credit_account_code: "4010", amount: 100, status: "POSTED" }
    ];

    const transfers: any[] = [
      { id: "tr1", source_id: "till_htg_1", currency: "HTG", amount_cents: 40000, status: "PENDING_APPROVAL" },
      { id: "tr2", source_id: "till_htg_1", currency: "USD", amount_cents: 1000, status: "PENDING_APPROVAL" }
    ];

    const summary = computeTillLedgerBalance(till, ledgerTxs, transfers);
    expect(summary.glCalculatedBalanceCents).toBe(150000);
    expect(summary.glSyncDeltaCents).toBe(0);
    expect(summary.reservedOutflowCents).toBe(40000);
    expect(summary.availableBalanceCents).toBe(110000);
  });
});
