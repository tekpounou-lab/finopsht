import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { CashContainerAdminService } from "../../../domains/cash/services/CashContainerAdminService";
import { TillSessionAdminService } from "../../../domains/cash/services/TillSessionAdminService";
import { evaluateVarianceTolerance, CURRENCY_VARIANCE_TOLERANCE_CENTS } from "../../../domains/cash/services/TillSessionDomain";
import { ServerInternalTransferEngine } from "../../../domains/cash/services/ServerInternalTransferEngine";
import {
  buildTillStatement,
  formatTillStatementCsv,
  buildTillStatementExportDocument,
  toHaitiBusinessDate,
  HAITI_TIMEZONE
} from "../../../domains/cash/services/TillStatementService";
import { computeTillLedgerBalance } from "../../../domains/cash/services/TillBalanceCalculator";
import { CashTill, InternalTransfer, TellerTransaction, TillSession } from "../../../types/cashManagement";
import { LedgerTransaction } from "../../../types";

// ---------------------------------------------------------------------------
// Realistic Serialized In-Memory Firestore Admin Mock (supports real Promise.all concurrency)
// ---------------------------------------------------------------------------

interface MockStore {
  [collectionName: string]: Map<string, Record<string, any>>;
}

function deepClone<T>(obj: T): T {
  return obj === undefined ? obj : JSON.parse(JSON.stringify(obj));
}

function createTransactionalAdminDb(initial: Record<string, Record<string, any>> = {}, options?: { failReadsOn?: string[] }) {
  const store: MockStore = {};
  for (const [colName, docs] of Object.entries(initial)) {
    const map = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, deepClone(data));
    }
    store[colName] = map;
  }

  const getColMap = (name: string): Map<string, Record<string, any>> => {
    if (!store[name]) store[name] = new Map();
    return store[name];
  };

  // Async mutex queue to serialize Firestore transactions deterministically (simulates optimistic concurrency commit)
  let txTail: Promise<void> = Promise.resolve();
  const runSerialized = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = txTail;
    let release!: () => void;
    txTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      // Microtask yield ensures concurrent Promise.all callers actually interleave before commit
      await Promise.resolve();
      return await fn();
    } finally {
      release();
    }
  };

  const makeQuery = (colName: string, filters: Array<{ field: string; op: string; value: any }> = []) => {
    const queryObj: any = {
      __colName: colName,
      __filters: filters,
      where(field: string, op: string, value: any) {
        return makeQuery(colName, [...filters, { field, op, value }]);
      },
      limit(_n: number) {
        return queryObj;
      },
      async get() {
        if (options?.failReadsOn?.includes(colName)) {
          throw new Error(`Simulated Firestore read outage on ${colName}`);
        }
        const map = getColMap(colName);
        const docs: any[] = [];
        for (const [id, raw] of map.entries()) {
          let match = true;
          for (const f of filters) {
            const actual = raw[f.field];
            if (f.op === "==") {
              if (actual !== f.value) {
                match = false;
                break;
              }
            } else if (f.op === "in") {
              if (!Array.isArray(f.value) || !f.value.includes(actual)) {
                match = false;
                break;
              }
            }
          }
          if (match) {
            docs.push({
              id,
              exists: true,
              data: () => deepClone(raw)
            });
          }
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      }
    };
    return queryObj;
  };

  const makeDocRef = (colName: string, id: string) => ({
    __isDocRef: true,
    __colName: colName,
    id,
    path: `${colName}/${id}`,
    async get() {
      if (options?.failReadsOn?.includes(colName)) {
        throw new Error(`Simulated Firestore doc read outage on ${colName}/${id}`);
      }
      const raw = getColMap(colName).get(id);
      return {
        id,
        exists: raw !== undefined,
        data: () => (raw !== undefined ? deepClone(raw) : undefined)
      };
    },
    async set(data: any, opts?: { merge?: boolean }) {
      const map = getColMap(colName);
      if (opts?.merge && map.has(id)) {
        map.set(id, { ...map.get(id)!, ...deepClone(data) });
      } else {
        map.set(id, deepClone(data));
      }
    },
    async update(data: any) {
      const map = getColMap(colName);
      if (!map.has(id)) throw new Error(`Document ${colName}/${id} does not exist`);
      map.set(id, { ...map.get(id)!, ...deepClone(data) });
    },
    async delete() {
      getColMap(colName).delete(id);
    }
  });

  const adminDb: any = {
    __store: store,
    doc(docPath: string) {
      const parts = String(docPath || "").split("/").filter(Boolean);
      const colName = parts[0] || "unknown";
      const id = parts.slice(1).join("/") || `${colName}_${Date.now()}`;
      return makeDocRef(colName, id);
    },
    collection(colName: string) {
      return {
        ...makeQuery(colName, []),
        doc(id?: string) {
          const docId = id || `${colName}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          return makeDocRef(colName, docId);
        }
      };
    },
    async runTransaction<T>(callback: (tx: any) => Promise<T>): Promise<T> {
      return runSerialized(async () => {
        const stagedWrites: Array<() => void> = [];
        const tx = {
          async get(refOrQuery: any) {
            if (refOrQuery?.__isDocRef) {
              return refOrQuery.get();
            }
            if (typeof refOrQuery?.get === "function") {
              return refOrQuery.get();
            }
            throw new Error("Unsupported tx.get target");
          },
          set(ref: any, data: any, opts?: { merge?: boolean }) {
            stagedWrites.push(() => {
              const map = getColMap(ref.__colName);
              if (opts?.merge && map.has(ref.id)) {
                map.set(ref.id, { ...map.get(ref.id)!, ...deepClone(data) });
              } else {
                map.set(ref.id, deepClone(data));
              }
            });
          },
          update(ref: any, data: any) {
            stagedWrites.push(() => {
              const map = getColMap(ref.__colName);
              if (!map.has(ref.id)) throw new Error(`Missing doc ${ref.__colName}/${ref.id}`);
              map.set(ref.id, { ...map.get(ref.id)!, ...deepClone(data) });
            });
          },
          delete(ref: any) {
            stagedWrites.push(() => {
              getColMap(ref.__colName).delete(ref.id);
            });
          }
        };

        const result = await callback(tx);
        // Atomic commit ONLY if callback succeeds without throwing
        for (const apply of stagedWrites) {
          apply();
        }
        return result;
      });
    }
  };

  return adminDb;
}

// Active mock DB holder for ServerInternalTransferEngine tests
let activeTransferMockDb: any = null;
vi.mock("../../../lib/firebaseAdmin", () => ({
  getAdminFirestore: () => activeTransferMockDb
}));

// Shared fixtures
const BIZ_A = "biz_alpha";
const BIZ_B = "biz_beta";
const BR_1 = "branch_pap";
const BR_2 = "branch_cap";

function makeBaseFixtures() {
  return {
    users: {
      uid_teller_1: {
        uid: "uid_teller_1",
        businessId: BIZ_A,
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Jean Caissier",
        role: "SENIOR_TELLER",
        operational_profile: "teller",
        status: "ACTIVE"
      }
    },
    employees: {
      emp_teller_1: {
        id: "emp_teller_1",
        firebase_uid: "uid_teller_1",
        businessId: BIZ_A,
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Jean Caissier",
        role: "SENIOR_TELLER",
        operational_profile: "teller",
        status: "ACTIVE"
      },
      emp_teller_2: {
        id: "emp_teller_2",
        firebase_uid: "uid_teller_2",
        businessId: BIZ_A,
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Marie Guichet",
        role: "JUNIOR_TELLER",
        operational_profile: "teller",
        status: "ACTIVE"
      },
      emp_teller_br2: {
        id: "emp_teller_br2",
        firebase_uid: "uid_teller_br2",
        businessId: BIZ_A,
        business_id: BIZ_A,
        branch_id: BR_2,
        name: "Paul Cap",
        role: "HEAD_TELLER",
        operational_profile: "teller",
        status: "ACTIVE"
      },
      emp_master_ht: {
        id: "emp_master_ht",
        firebase_uid: "uid_master_ht",
        businessId: BIZ_A,
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Luc Master",
        role: "MASTER_HEAD_TELLER",
        operational_profile: "teller",
        status: "ACTIVE"
      },
      emp_inactive: {
        id: "emp_inactive",
        firebase_uid: "uid_inactive",
        businessId: BIZ_A,
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Ex Caissier",
        role: "SENIOR_TELLER",
        operational_profile: "teller",
        status: "TERMINATED"
      }
    },
    cash_tills: {
      till_htg_1: {
        id: "till_htg_1",
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Caisse HTG 1",
        currency: "HTG",
        linked_account_code: "1010",
        linked_account_name: "Caisse HTG",
        assigned_teller_id: "emp_teller_1",
        assigned_teller_name: "Jean Caissier",
        balance_cents: 100_000,
        status: "CLOSED",
        created_at: "2026-06-01T12:00:00.000Z",
        updated_at: "2026-06-01T12:00:00.000Z"
      },
      till_htg_unassigned: {
        id: "till_htg_unassigned",
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Caisse HTG Libre A",
        currency: "HTG",
        linked_account_code: "1010",
        linked_account_name: "Caisse HTG",
        assigned_teller_id: "",
        assigned_teller_name: "",
        balance_cents: 0,
        status: "CLOSED",
        created_at: "2026-06-01T12:00:00.000Z",
        updated_at: "2026-06-01T12:00:00.000Z"
      },
      till_htg_unassigned_2: {
        id: "till_htg_unassigned_2",
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Caisse HTG Libre B",
        currency: "HTG",
        linked_account_code: "1010",
        linked_account_name: "Caisse HTG",
        assigned_teller_id: "",
        assigned_teller_name: "",
        balance_cents: 0,
        status: "CLOSED",
        created_at: "2026-06-01T12:00:00.000Z",
        updated_at: "2026-06-01T12:00:00.000Z"
      },
      till_usd_1: {
        id: "till_usd_1",
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Caisse USD 1",
        currency: "USD",
        linked_account_code: "1020",
        linked_account_name: "Caisse USD",
        assigned_teller_id: "emp_teller_1",
        assigned_teller_name: "Jean Caissier",
        balance_cents: 50_000,
        status: "OPEN",
        active_session_id: "sess_usd_1",
        created_at: "2026-06-01T12:00:00.000Z",
        updated_at: "2026-06-01T12:00:00.000Z"
      },
      till_other_tenant: {
        id: "till_other_tenant",
        business_id: BIZ_B,
        branch_id: "branch_beta",
        name: "Caisse Beta",
        currency: "HTG",
        linked_account_code: "1010",
        balance_cents: 250_000,
        status: "OPEN",
        created_at: "2026-06-01T12:00:00.000Z",
        updated_at: "2026-06-01T12:00:00.000Z"
      }
    },
    branch_safes: {
      safe_htg_br1: {
        id: "safe_htg_br1",
        business_id: BIZ_A,
        branch_id: BR_1,
        safe_level: "BRANCH_SAFE",
        name: "Coffre Succursale PAP HTG",
        currency: "HTG",
        linked_account_code: "1011",
        linked_account_name: "Coffre HTG",
        balance_cents: 1_000_000,
        min_limit_cents: 50_000,
        max_limit_cents: 50_000_000,
        status: "ACTIVE",
        updated_at: "2026-06-01T12:00:00.000Z"
      },
      safe_htg_main: {
        id: "safe_htg_main",
        business_id: BIZ_A,
        branch_id: BR_1,
        safe_level: "MAIN_SAFE",
        name: "Coffre Principal HTG",
        currency: "HTG",
        linked_account_code: "1011",
        linked_account_name: "Coffre Principal HTG",
        balance_cents: 5_000_000,
        min_limit_cents: 100_000,
        max_limit_cents: 100_000_000,
        status: "ACTIVE",
        updated_at: "2026-06-01T12:00:00.000Z"
      },
      safe_htg_br2: {
        id: "safe_htg_br2",
        business_id: BIZ_A,
        branch_id: BR_2,
        safe_level: "BRANCH_SAFE",
        name: "Coffre Cap HTG",
        currency: "HTG",
        linked_account_code: "1011",
        balance_cents: 500_000,
        status: "ACTIVE",
        updated_at: "2026-06-01T12:00:00.000Z"
      },
      safe_usd_br1: {
        id: "safe_usd_br1",
        business_id: BIZ_A,
        branch_id: BR_1,
        safe_level: "BRANCH_SAFE",
        name: "Coffre PAP USD",
        currency: "USD",
        linked_account_code: "1021",
        balance_cents: 200_000,
        status: "ACTIVE",
        updated_at: "2026-06-01T12:00:00.000Z"
      }
    },
    till_sessions: {
      sess_usd_1: {
        id: "sess_usd_1",
        business_id: BIZ_A,
        branch_id: BR_1,
        till_id: "till_usd_1",
        till_name: "Caisse USD 1",
        teller_id: "uid_teller_1",
        teller_name: "Jean Caissier",
        currency: "USD",
        business_date: "2026-06-15",
        opened_at: "2026-06-15T13:00:00.000Z",
        opening_balance_cents: 50_000,
        total_inflows_cents: 0,
        total_outflows_cents: 0,
        expected_closing_cents: 50_000,
        status: "ACTIVE"
      }
    },
    chart_of_accounts: {
      coa_1010: { id: "coa_1010", business_id: BIZ_A, code: "1010", name: "Caisse HTG", is_active: true },
      coa_1020: { id: "coa_1020", business_id: BIZ_A, code: "1020", name: "Caisse USD", is_active: true },
      coa_1910: { id: "coa_1910", business_id: BIZ_A, code: "1910", name: "Excédents de Caisse", is_active: true },
      coa_2910: { id: "coa_2910", business_id: BIZ_A, code: "2910", name: "Manquants de Caisse", is_active: true }
    },
    ledger_transactions: {},
    teller_transactions: {},
    internal_transfers: {},
    notifications: {},
    forensic_logs: {},
    idempotency_keys: {},
    till_assignment_locks: {}
  };
}

const OWNER_ACTOR: any = {
  uid: "uid_owner_1",
  email: "owner@alpha.ht",
  role: "OWNER",
  business_id: BIZ_A,
  isSuperAdmin: false,
  status: "ACTIVE"
};

const MANAGER_BR1_ACTOR: any = {
  uid: "uid_mgr_br1",
  email: "mgr1@alpha.ht",
  role: "MANAGER",
  business_id: BIZ_A,
  branch_id: BR_1,
  isSuperAdmin: false,
  status: "ACTIVE"
};

const MANAGER_BR2_ACTOR: any = {
  uid: "uid_mgr_br2",
  email: "mgr2@alpha.ht",
  role: "MANAGER",
  business_id: BIZ_A,
  branch_id: BR_2,
  isSuperAdmin: false,
  status: "ACTIVE"
};

const TELLER1_ACTOR: any = {
  uid: "uid_teller_1",
  email: "jean@alpha.ht",
  role: "SENIOR_TELLER",
  business_id: BIZ_A,
  branch_id: BR_1,
  isSuperAdmin: false,
  status: "ACTIVE"
};

const TELLER2_ACTOR: any = {
  uid: "uid_teller_2",
  email: "marie@alpha.ht",
  role: "JUNIOR_TELLER",
  business_id: BIZ_A,
  branch_id: BR_1,
  isSuperAdmin: false,
  status: "ACTIVE"
};

const HEAD_TELLER_BR2_ACTOR: any = {
  uid: "uid_teller_br2",
  email: "paul@alpha.ht",
  role: "HEAD_TELLER",
  business_id: BIZ_A,
  branch_id: BR_2,
  isSuperAdmin: false,
  status: "ACTIVE"
};

const MASTER_HT_ACTOR: any = {
  uid: "uid_master_ht",
  email: "luc@alpha.ht",
  role: "MASTER_HEAD_TELLER",
  business_id: BIZ_A,
  branch_id: BR_1,
  isSuperAdmin: false,
  status: "ACTIVE"
};

describe("FINOPS ERP — Till Management V2 Comprehensive Audit & Non-Regression Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FORENSIC_HMAC_SECRET_V2 = "test_v2_forensic_hmac_secret_32bytes_minimum_key";
  });

  // =========================================================================
  // 1. SECURITY & ISOLATION
  // =========================================================================
  describe("1. Security, RBAC, Tenant & Branch Isolation, Firestore Rules", () => {
    it("blocks cross-tenant access to getTillBalance and getTillStatement", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      await expect(
        CashContainerAdminService.getTillBalance({
          adminDb,
          actor: OWNER_ACTOR,
          tillId: "till_other_tenant",
          businessId: BIZ_A
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_TENANT_ACCESS" });

      await expect(
        CashContainerAdminService.getTillStatement({
          adminDb,
          actor: OWNER_ACTOR,
          tillId: "till_other_tenant",
          businessId: BIZ_A
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_TENANT_ACCESS" });
    });

    it("blocks cross-branch access for HEAD_TELLER and MANAGER", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      await expect(
        CashContainerAdminService.getTillBalance({
          adminDb,
          actor: HEAD_TELLER_BR2_ACTOR,
          tillId: "till_htg_1",
          businessId: BIZ_A
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });

      await expect(
        CashContainerAdminService.getTillStatement({
          adminDb,
          actor: MANAGER_BR2_ACTOR,
          tillId: "till_htg_1",
          businessId: BIZ_A
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });
    });

    it("blocks unauthorized role (EMPLOYEE), missing role, inactive user, and other teller reading till", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      await expect(
        CashContainerAdminService.getTillBalance({
          adminDb,
          actor: { uid: "uid_emp", role: "EMPLOYEE", business_id: BIZ_A, isSuperAdmin: false, status: "ACTIVE" } as any,
          tillId: "till_htg_1"
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

      await expect(
        CashContainerAdminService.getTillBalance({
          adminDb,
          actor: { uid: "uid_norole", role: "", business_id: BIZ_A, isSuperAdmin: false, status: "ACTIVE" } as any,
          tillId: "till_htg_1"
        })
      ).rejects.toThrow();

      await expect(
        CashContainerAdminService.getTillBalance({
          adminDb,
          actor: { uid: "uid_suspended", role: "OWNER", business_id: BIZ_A, isSuperAdmin: false, status: "SUSPENDED" } as any,
          tillId: "till_htg_1"
        })
      ).rejects.toThrow();

      await expect(
        CashContainerAdminService.getTillBalance({
          adminDb,
          actor: TELLER2_ACTOR,
          tillId: "till_htg_1"
        })
      ).rejects.toMatchObject({ code: "TILL_ASSIGNED_TO_ANOTHER_TELLER" });
    });

    it("enforces zero direct client writes across ALL cash collections in firestore.rules", () => {
      const rulesPath = path.resolve(process.cwd(), "firestore.rules");
      const rulesContent = fs.readFileSync(rulesPath, "utf8");

      const protectedCollections = [
        "cash_tills",
        "branch_safes",
        "till_sessions",
        "teller_transactions",
        "internal_transfers",
        "cash_movements",
        "cash_closures",
        "till_assignment_locks"
      ];

      for (const col of protectedCollections) {
        const blockRegex = new RegExp(`match\\s+/${col}/\\{[^}]+\\}\\s*\\{[\\s\\S]*?\\}`, "m");
        const match = rulesContent.match(blockRegex);
        expect(match, `Missing firestore.rules match block for ${col}`).toBeTruthy();
        const block = match![0];
        const hasWriteLock =
          /allow\s+write\s*:\s*if\s+false\s*;/.test(block) ||
          /allow\s+create,\s*update,\s*delete\s*:\s*if\s+false\s*;/.test(block) ||
          /allow\s+read,\s*write\s*:\s*if\s+false\s*;/.test(block) ||
          (/allow\s+create,\s*delete\s*:\s*if\s+false\s*;/.test(block) &&
            /allow\s+update\s*:\s*if\s+false\s*;/.test(block));
        expect(hasWriteLock, `Collection ${col} must deny all direct client writes`).toBe(true);
      }
    });

    it("blocks MASTER_HEAD_TELLER from approving or rejecting internal transfers", async () => {
      const fixtures = makeBaseFixtures();
      fixtures.internal_transfers = {
        trf_pending_1: {
          id: "trf_pending_1",
          business_id: BIZ_A,
          branch_id: BR_1,
          source_type: "SAFE",
          source_id: "safe_htg_br1",
          source_name: "Coffre PAP",
          destination_type: "TILL",
          destination_id: "till_htg_1",
          destination_name: "Caisse HTG 1",
          amount_cents: 50_000,
          currency: "HTG",
          status: "PENDING_APPROVAL",
          initiated_by: "uid_teller_1",
          initiated_by_name: "Jean Caissier",
          initiated_by_role: "SENIOR_TELLER",
          created_at: "2026-06-15T14:00:00.000Z"
        }
      };
      activeTransferMockDb = createTransactionalAdminDb(fixtures);

      await expect(
        ServerInternalTransferEngine.approveTransfer(
          "trf_pending_1",
          { businessId: BIZ_A },
          {
            uid: MASTER_HT_ACTOR.uid,
            business_id: BIZ_A,
            role: "MASTER_HEAD_TELLER",
            branch_id: BR_1,
            name: "Luc Master"
          }
        )
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
    });
  });

  // =========================================================================
  // 2. ASSIGNMENTS, SAFE HIERARCHY & ATOMIC CONCURRENCY LOCK
  // =========================================================================
  describe("2. Till Assignments, OWNER vs TELLER Separation, Safe Levels & Atomic Locks", () => {
    it("allows OWNER to supervise/assign tills & create MAIN_SAFE, but forbids OWNER from opening an individual till", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      // OWNER creates a MAIN_SAFE
      const safeRes = await CashContainerAdminService.upsertSafe({
        adminDb,
        actor: OWNER_ACTOR,
        idempotencyKey: "safe_main_create_1",
        body: {
          id: "safe_new_main",
          name: "Coffre Central Siège",
          branch_id: BR_1,
          currency: "HTG",
          safe_level: "MAIN_SAFE",
          min_limit_cents: 100_000,
          max_limit_cents: 50_000_000
        }
      });
      expect(safeRes.safe.safe_level).toBe("MAIN_SAFE");

      // OWNER attempts to open an individual till -> FORBIDDEN_ROLE
      await expect(
        CashContainerAdminService.openTillSession({
          adminDb,
          actor: OWNER_ACTOR,
          idempotencyKey: "owner_open_attempt",
          body: { tillId: "till_htg_1", openingBalanceCents: 100_000 }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
    });

    it("blocks opening an unassigned till and blocks another teller from opening an assigned till", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      await expect(
        CashContainerAdminService.openTillSession({
          adminDb,
          actor: TELLER1_ACTOR,
          idempotencyKey: "open_unassigned_1",
          body: { tillId: "till_htg_unassigned", openingBalanceCents: 0 }
        })
      ).rejects.toMatchObject({ code: "TILL_UNASSIGNED" });

      await expect(
        CashContainerAdminService.openTillSession({
          adminDb,
          actor: TELLER2_ACTOR,
          idempotencyKey: "open_other_teller_1",
          body: { tillId: "till_htg_1", openingBalanceCents: 100_000 }
        })
      ).rejects.toMatchObject({ code: "TILL_ASSIGNED_TO_ANOTHER_TELLER" });
    });

    it("rejects assigning an inactive employee and emits zero notifications on failure", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      await expect(
        CashContainerAdminService.assignTillTeller({
          adminDb,
          actor: OWNER_ACTOR,
          tillId: "till_htg_unassigned",
          idempotencyKey: "assign_inactive_1",
          body: { tellerId: "emp_inactive" }
        })
      ).rejects.toThrow();

      expect(adminDb.__store.notifications.size).toBe(0);
    });

    it("enforces atomic dual-assignment uniqueness lock under real Promise.all concurrency and emits exactly 1 confirmed MEDIUM notification", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      // Two simultaneous requests try to assign emp_teller_2 to two different HTG tills at the exact same time
      const [resA, resB] = await Promise.allSettled([
        CashContainerAdminService.assignTillTeller({
          adminDb,
          actor: OWNER_ACTOR,
          tillId: "till_htg_unassigned",
          idempotencyKey: "concurrent_assign_A",
          body: { tellerId: "emp_teller_2" }
        }),
        CashContainerAdminService.assignTillTeller({
          adminDb,
          actor: OWNER_ACTOR,
          tillId: "till_htg_unassigned_2",
          idempotencyKey: "concurrent_assign_B",
          body: { tellerId: "emp_teller_2" }
        })
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter((r) => r.status === "rejected") as PromiseRejectedResult[];

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason.code).toBe("DUPLICATE_CURRENCY_ASSIGNMENT");

      // Deterministic atomic lock document exists
      expect(adminDb.__store.till_assignment_locks.size).toBe(1);

      // Strictly 1 notification created ONLY for the succeeded assignment with priority MEDIUM
      expect(adminDb.__store.notifications.size).toBe(1);
      const notif = Array.from(adminDb.__store.notifications.values())[0] as Record<string, any>;
      expect(notif.priority).toBe("MEDIUM");
      expect(notif.business_id).toBe(BIZ_A);
      expect(notif.target_user_id).toBe("uid_teller_2");
      expect(notif.read).toBe(false);
    });
  });

  // =========================================================================
  // 3. OPENINGS, CLOSURES, REOPENINGS, VARIANCE (1910/2910) & THRESHOLDS
  // =========================================================================
  describe("3. Openings, Closures, Reopenings, Variance 1910/2910 & Currency Thresholds", () => {
    it("applies currency-specific tolerance thresholds (HTG=500 HTG vs USD=5 USD — never HTG threshold on USD)", () => {
      expect(CURRENCY_VARIANCE_TOLERANCE_CENTS.HTG).toBe(50_000);
      expect(CURRENCY_VARIANCE_TOLERANCE_CENTS.USD).toBe(500);

      // 10 USD (1,000 cents) is LESS than 500 HTG (50,000 cents) numerically, but MUST exceed USD tolerance!
      const usdEval = evaluateVarianceTolerance("USD", -1_000);
      expect(usdEval.toleranceCents).toBe(500);
      expect(usdEval.exceedsTolerance).toBe(true);

      // 300 HTG (30,000 cents) is within 500 HTG tolerance
      const htgOk = evaluateVarianceTolerance("HTG", 30_000);
      expect(htgOk.exceedsTolerance).toBe(false);

      // 600 HTG (60,000 cents) exceeds 500 HTG tolerance
      const htgOver = evaluateVarianceTolerance("HTG", 60_000);
      expect(htgOver.exceedsTolerance).toBe(true);
    });

    it("posts OVERAGE to account 1910 and SHORTAGE to account 2910, and atomically aborts if variance account is missing in COA", async () => {
      // Case A: OVERAGE -> 1910
      const fixturesOver = makeBaseFixtures();
      const dbOver = createTransactionalAdminDb(fixturesOver);
      const overRes = await TillSessionAdminService.closeSessionWithAdmin(dbOver, {
        sessionId: "sess_usd_1",
        tillId: "till_usd_1",
        businessId: BIZ_A,
        currency: "USD",
        actualClosingCents: 51_000, // +10 USD overage
        denominationBreakdown: { "100": 5, "10": 1 },
        operatorId: "uid_teller_1",
        operatorName: "Jean Caissier",
        operatorRole: "SENIOR_TELLER",
        operatorBranchId: BR_1,
        notes: "Excédent constaté lors du billetage"
      });
      expect(overRes.session.status).toBe("CLOSED_DISCREPANCY");
      expect(overRes.session.variance_type).toBe("OVERAGE");
      expect(overRes.session.variance_account_code).toBe("1910");
      expect(overRes.session.exceeds_tolerance).toBe(true);
      expect(overRes.varianceLedgerTx?.credit_account_code).toBe("1910");
      expect(overRes.varianceLedgerTx?.debit_account_code).toBe("1020");

      // Case B: SHORTAGE -> 2910
      const fixturesShort = makeBaseFixtures();
      const dbShort = createTransactionalAdminDb(fixturesShort);
      const shortRes = await TillSessionAdminService.closeSessionWithAdmin(dbShort, {
        sessionId: "sess_usd_1",
        tillId: "till_usd_1",
        businessId: BIZ_A,
        currency: "USD",
        actualClosingCents: 49_000, // -10 USD shortage
        denominationBreakdown: { "100": 4, "50": 1, "20": 2 },
        operatorId: "uid_teller_1",
        operatorName: "Jean Caissier",
        operatorRole: "SENIOR_TELLER",
        operatorBranchId: BR_1,
        notes: "Manquant constaté lors du billetage"
      });
      expect(shortRes.session.variance_type).toBe("SHORTAGE");
      expect(shortRes.session.variance_account_code).toBe("2910");
      expect(shortRes.varianceLedgerTx?.debit_account_code).toBe("2910");
      expect(shortRes.varianceLedgerTx?.credit_account_code).toBe("1020");

      // Case C: Missing 1910 in tenant COA -> atomic abort (MISSING_VARIANCE_ACCOUNT, till stays OPEN)
      const fixturesNoCoa = makeBaseFixtures();
      delete (fixturesNoCoa.chart_of_accounts as any).coa_1910;
      const dbNoCoa = createTransactionalAdminDb(fixturesNoCoa);
      await expect(
        TillSessionAdminService.closeSessionWithAdmin(dbNoCoa, {
          sessionId: "sess_usd_1",
          tillId: "till_usd_1",
          businessId: BIZ_A,
          currency: "USD",
          actualClosingCents: 51_000,
          denominationBreakdown: { "100": 5, "10": 1 },
          operatorId: "uid_teller_1",
          operatorName: "Jean Caissier",
          operatorRole: "SENIOR_TELLER",
          operatorBranchId: BR_1,
          notes: "Excédent sans compte 1910"
        })
      ).rejects.toMatchObject({ code: "MISSING_VARIANCE_ACCOUNT" });

      // Verify zero partial write happened
      expect(dbNoCoa.__store.cash_tills.get("till_usd_1")?.status).toBe("OPEN");
      expect(dbNoCoa.__store.till_sessions.get("sess_usd_1")?.status).toBe("ACTIVE");
    });

    it("validates deterministic remitToSafeId (rejects wrong branch/currency) and supports formal Maker-Checker reopening", async () => {
      const fixtures = makeBaseFixtures();
      const adminDb = createTransactionalAdminDb(fixtures);

      // Wrong currency safe (HTG safe for USD till) -> rejected deterministically
      await expect(
        TillSessionAdminService.closeSessionWithAdmin(adminDb, {
          sessionId: "sess_usd_1",
          tillId: "till_usd_1",
          businessId: BIZ_A,
          currency: "USD",
          actualClosingCents: 50_000,
          denominationBreakdown: { "100": 5 },
          operatorId: "uid_teller_1",
          operatorName: "Jean Caissier",
          operatorRole: "SENIOR_TELLER",
          operatorBranchId: BR_1,
          remitToSafeId: "safe_htg_br1"
        })
      ).rejects.toMatchObject({ code: "CURRENCY_MISMATCH" });

      // Valid USD safe in same branch -> closes cleanly
      const closed = await TillSessionAdminService.closeSessionWithAdmin(adminDb, {
        sessionId: "sess_usd_1",
        tillId: "till_usd_1",
        businessId: BIZ_A,
        currency: "USD",
        actualClosingCents: 50_000,
        denominationBreakdown: { "100": 5 },
        operatorId: "uid_teller_1",
        operatorName: "Jean Caissier",
        operatorRole: "SENIOR_TELLER",
        operatorBranchId: BR_1,
        remitToSafeId: "safe_usd_br1"
      });
      expect(closed.session.remitted_safe_id).toBe("safe_usd_br1");

      // Self-reopen (Maker-Checker violation) blocked
      await expect(
        TillSessionAdminService.reopenSessionWithAdmin(adminDb, {
          tillId: "till_usd_1",
          previousSessionId: "sess_usd_1",
          businessId: BIZ_A,
          requesterId: "uid_owner_1",
          requesterName: "Owner",
          approverId: "uid_owner_1",
          approverName: "Owner",
          approverRole: "OWNER",
          reason: "Test auto-approbation"
        })
      ).rejects.toMatchObject({ code: "MAKER_CHECKER_VIOLATION" });

      // Valid formal reopen by OWNER for verified Teller requester preserves previous CLOSED session immutably
      const reopened = await TillSessionAdminService.reopenSessionWithAdmin(adminDb, {
        tillId: "till_usd_1",
        previousSessionId: "sess_usd_1",
        businessId: BIZ_A,
        requesterId: "uid_teller_1",
        requesterName: "Jean Caissier",
        approverId: "uid_owner_1",
        approverName: "Owner",
        approverRole: "OWNER",
        reason: "Client retardataire avec dépôt urgent autorisé"
      });
      expect(reopened.till.status).toBe("OPEN");
      expect(reopened.newSession.reopened_from_session_id).toBe("sess_usd_1");
      // Historical session is flagged REOPENED (preventing double reopen) while preserving immutable closure figures
      const prevSess = adminDb.__store.till_sessions.get("sess_usd_1");
      expect(prevSess?.status).toBe("REOPENED");
      expect(prevSess?.actual_closing_cents).toBe(50_000);
      expect(prevSess?.expected_closing_cents).toBe(50_000);
    });
  });

  // =========================================================================
  // 4. INTERNAL TRANSFERS (STT, TTS, STS), DOUBLE RESERVATION & CONCURRENCY
  // =========================================================================
  describe("4. Internal Transfers (STT/TTS/STS), Policy B Double-Reservation Prevention & Concurrent Approval", () => {
    it("prevents double-reservation of pending outgoing transfers (Policy B available_balance) and executes atomic STT/TTS/STS with concurrent double-approval protection", async () => {
      const fixtures: Record<string, any> = makeBaseFixtures();
      // Open till_htg_1 with 100,000 cents (1,000 HTG)
      fixtures.cash_tills.till_htg_1.status = "OPEN";
      fixtures.cash_tills.till_htg_1.active_session_id = "sess_htg_open";
      activeTransferMockDb = createTransactionalAdminDb(fixtures);

      const tellerCtx = {
        uid: "uid_teller_1",
        business_id: BIZ_A,
        role: "SENIOR_TELLER",
        branch_id: BR_1,
        name: "Jean Caissier"
      };
      const managerCtx = {
        uid: "uid_mgr_br1",
        business_id: BIZ_A,
        role: "MANAGER",
        branch_id: BR_1,
        name: "Manager PAP"
      };
      const ownerCtx = {
        uid: "uid_owner_1",
        business_id: BIZ_A,
        role: "OWNER",
        branch_id: BR_1,
        name: "Owner Alpha"
      };

      // 1) TTS: First outgoing request of 70,000 cents from till_htg_1 (balance = 100,000) -> PENDING_APPROVAL
      const trf1 = await ServerInternalTransferEngine.requestTransfer(
        {
          businessId: BIZ_A,
          sourceType: "TILL",
          sourceId: "till_htg_1",
          destinationType: "SAFE",
          destinationId: "safe_htg_br1",
          amountCents: 70_000,
          currency: "HTG",
          reason: "Remise fin de matinée",
          branchId: BR_1,
          idempotencyKey: "tts_req_1"
        },
        tellerCtx
      );
      expect(trf1.status).toBe("PENDING_APPROVAL");
      // Policy B: source balance untouched while pending
      expect(activeTransferMockDb.__store.cash_tills.get("till_htg_1").balance_cents).toBe(100_000);

      // 2) Double-reservation attempt: second outgoing request of 50,000 cents (70,000 + 50,000 > 100,000 available) -> BLOCKED!
      await expect(
        ServerInternalTransferEngine.requestTransfer(
          {
            businessId: BIZ_A,
            sourceType: "TILL",
            sourceId: "till_htg_1",
            destinationType: "SAFE",
            destinationId: "safe_htg_br1",
            amountCents: 50_000,
            currency: "HTG",
            reason: "Tentative double réservation",
            branchId: BR_1,
            idempotencyKey: "tts_req_double"
          },
          tellerCtx
        )
      ).rejects.toMatchObject({ code: "INSUFFICIENT_AVAILABLE_BALANCE" });

      // 3) Currency mismatch rejected
      await expect(
        ServerInternalTransferEngine.requestTransfer(
          {
            businessId: BIZ_A,
            sourceType: "TILL",
            sourceId: "till_htg_1",
            destinationType: "SAFE",
            destinationId: "safe_usd_br1",
            amountCents: 10_000,
            currency: "HTG",
            reason: "Devise incompatible",
            branchId: BR_1,
            idempotencyKey: "tts_mismatch_curr"
          },
          tellerCtx
        )
      ).rejects.toMatchObject({ code: "CURRENCY_MISMATCH" });

      // 4) Real concurrent double-approval (`Promise.all`) -> strictly 1 EXECUTED, 1 fails
      const [app1, app2] = await Promise.allSettled([
        ServerInternalTransferEngine.approveTransfer(
          trf1.id,
          { businessId: BIZ_A, idempotencyKey: "approve_race_1" },
          managerCtx
        ),
        ServerInternalTransferEngine.approveTransfer(
          trf1.id,
          { businessId: BIZ_A, idempotencyKey: "approve_race_2" },
          ownerCtx
        )
      ]);

      const appOk = [app1, app2].filter((r) => r.status === "fulfilled");
      const appErr = [app1, app2].filter((r) => r.status === "rejected");
      expect(appOk).toHaveLength(1);
      expect(appErr).toHaveLength(1);

      // Exact single balance deduction (100,000 - 70,000 = 30,000) and safe credit (1,000,000 + 70,000)
      expect(activeTransferMockDb.__store.cash_tills.get("till_htg_1").balance_cents).toBe(30_000);
      expect(activeTransferMockDb.__store.branch_safes.get("safe_htg_br1").balance_cents).toBe(1_070_000);
      expect(activeTransferMockDb.__store.ledger_transactions.size).toBe(1);

      // 5) STT: SAFE -> TILL + approval
      const stt = await ServerInternalTransferEngine.requestTransfer(
        {
          businessId: BIZ_A,
          sourceType: "SAFE",
          sourceId: "safe_htg_br1",
          destinationType: "TILL",
          destinationId: "till_htg_1",
          amountCents: 40_000,
          currency: "HTG",
          reason: "Approvisionnement caisse",
          branchId: BR_1,
          idempotencyKey: "stt_req_1"
        },
        tellerCtx
      );
      const sttExec = await ServerInternalTransferEngine.approveTransfer(
        stt.id,
        { businessId: BIZ_A, idempotencyKey: "stt_app_1" },
        managerCtx
      );
      expect(sttExec.status).toBe("EXECUTED");
      expect(activeTransferMockDb.__store.cash_tills.get("till_htg_1").balance_cents).toBe(70_000);

      // 6) STS: SAFE -> SAFE (Main -> Branch) + Maker-Checker approval (Manager initiates, Owner approves)
      const sts = await ServerInternalTransferEngine.requestTransfer(
        {
          businessId: BIZ_A,
          sourceType: "SAFE",
          sourceId: "safe_htg_main",
          destinationType: "SAFE",
          destinationId: "safe_htg_br1",
          amountCents: 200_000,
          currency: "HTG",
          reason: "Dotation coffre succursale",
          branchId: BR_1,
          idempotencyKey: "sts_req_1"
        },
        managerCtx
      );
      // Self-approval blocked
      await expect(
        ServerInternalTransferEngine.approveTransfer(
          sts.id,
          { businessId: BIZ_A, idempotencyKey: "sts_self_app" },
          managerCtx
        )
      ).rejects.toMatchObject({ code: "MAKER_CHECKER_VIOLATION" });

      const stsExec = await ServerInternalTransferEngine.approveTransfer(
        sts.id,
        { businessId: BIZ_A, idempotencyKey: "sts_owner_app" },
        ownerCtx
      );
      expect(stsExec.status).toBe("EXECUTED");
      expect(activeTransferMockDb.__store.branch_safes.get("safe_htg_main").balance_cents).toBe(4_800_000);
    });
  });

  // =========================================================================
  // 5. GL ACCOUNTING & BALANCES (HTG/USD ISOLATION, PENDING/AVAILABLE)
  // =========================================================================
  describe("5. GL Accounting, Multi-Currency Isolation, Pending & Available Balances", () => {
    it("computes cumulative POSTED GL balance ignoring DRAFT/REVERSED, isolates HTG vs USD, and computes pending_reserved/available_balance", async () => {
      const fixtures = makeBaseFixtures();
      fixtures.ledger_transactions = {
        gl_1: {
          id: "gl_1",
          business_id: BIZ_A,
          date: "2026-06-14",
          amount_cents: 150_000,
          currency: "HTG",
          debit_account_code: "1010",
          credit_account_code: "1011",
          status: "POSTED",
          metadata: { destination_till_id: "till_htg_1" }
        },
        gl_2: {
          id: "gl_2",
          business_id: BIZ_A,
          date: "2026-06-15",
          amount_cents: 25_000,
          currency: "HTG",
          debit_account_code: "6100",
          credit_account_code: "1010",
          status: "POSTED",
          metadata: { till_id: "till_htg_1" }
        },
        gl_draft_ignored: {
          id: "gl_draft_ignored",
          business_id: BIZ_A,
          date: "2026-06-15",
          amount_cents: 999_000,
          currency: "HTG",
          debit_account_code: "1010",
          credit_account_code: "4000",
          status: "DRAFT",
          metadata: { till_id: "till_htg_1" }
        },
        gl_usd_isolated: {
          id: "gl_usd_isolated",
          business_id: BIZ_A,
          date: "2026-06-15",
          amount_cents: 50_000,
          currency: "USD",
          debit_account_code: "1020",
          credit_account_code: "1021",
          status: "POSTED",
          metadata: { till_id: "till_usd_1" }
        }
      };
      fixtures.internal_transfers = {
        trf_pending_out: {
          id: "trf_pending_out",
          business_id: BIZ_A,
          source_type: "TILL",
          source_id: "till_htg_1",
          destination_type: "SAFE",
          destination_id: "safe_htg_br1",
          amount_cents: 30_000,
          currency: "HTG",
          status: "PENDING_APPROVAL",
          created_at: "2026-06-15T15:00:00.000Z"
        }
      };

      const adminDb = createTransactionalAdminDb(fixtures);
      const htgBal = await CashContainerAdminService.getTillBalance({
        adminDb,
        actor: TELLER1_ACTOR,
        tillId: "till_htg_1"
      });
      expect(htgBal.currency).toBe("HTG");
      expect(htgBal.ledger_balance).toBe(125_000); // 150,000 - 25,000 (ignores DRAFT & USD)
      expect(htgBal.pending_reserved).toBe(30_000);
      expect(htgBal.available_balance).toBe(95_000);
      expect(htgBal.timezone).toBe(HAITI_TIMEZONE);

      const usdBal = await CashContainerAdminService.getTillBalance({
        adminDb,
        actor: TELLER1_ACTOR,
        tillId: "till_usd_1"
      });
      expect(usdBal.currency).toBe("USD");
      expect(usdBal.ledger_balance).toBe(50_000);
      expect(usdBal.pending_reserved).toBe(0);
      expect(usdBal.available_balance).toBe(50_000);
    });

    it("throws visible server error instead of silently returning 0 when Firestore read fails", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures(), {
        failReadsOn: ["ledger_transactions"]
      });

      await expect(
        CashContainerAdminService.getTillBalance({
          adminDb,
          actor: OWNER_ACTOR,
          tillId: "till_htg_1"
        })
      ).rejects.toMatchObject({ code: "TILL_BALANCE_CALCULATION_FAILED" });

      await expect(
        CashContainerAdminService.getTillStatement({
          adminDb,
          actor: OWNER_ACTOR,
          tillId: "till_htg_1"
        })
      ).rejects.toMatchObject({ code: "TILL_STATEMENT_CALCULATION_FAILED" });
    });
  });

  // =========================================================================
  // 6. STATEMENTS, >1,000 PAGINATION, SOURCE FILTERS, HAITI TZ & EXPORTS
  // =========================================================================
  describe("6. Statements (>1,000 rows), Deterministic Pagination, Filters, Timezone & Exports", () => {
    it("paginates 1,250 movements cleanly across all pages and cursors with zero duplicates and zero omissions", () => {
      const till: CashTill = {
        id: "till_large",
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Caisse Gros Volume",
        currency: "HTG",
        linked_account_code: "1010",
        balance_cents: 125_000_000,
        status: "OPEN",
        created_at: "2026-06-01T12:00:00.000Z",
        updated_at: "2026-06-15T12:00:00.000Z"
      };

      const totalRows = 1250;
      const ttxs: TellerTransaction[] = [];
      const baseMs = Date.parse("2026-06-15T12:00:00.000Z");
      for (let i = 0; i < totalRows; i++) {
        ttxs.push({
          id: `ttx_${String(i).padStart(4, "0")}`,
          business_id: BIZ_A,
          branch_id: BR_1,
          till_id: till.id,
          session_id: "sess_large",
          transaction_type_code: "COLLECTION_CLIENT",
          transaction_type_name: "Encaissement Client",
          currency: "HTG",
          amount_cents: 100_000,
          flow_behavior: 1,
          description: `Encaissement #${i + 1}`,
          status: "POSTED",
          operator_id: "uid_teller_1",
          operator_name: "Jean Caissier",
          created_at: new Date(baseMs + i * 1000).toISOString()
        } as unknown as TellerTransaction);
      }

      // Page-based traversal
      const seenPageIds = new Set<string>();
      const pageSize = 50;
      const totalPagesExpected = 25;
      for (let p = 1; p <= totalPagesExpected; p++) {
        const stmt = buildTillStatement({
          till,
          tellerTransactions: ttxs,
          startDate: "2026-06-15",
          endDate: "2026-06-15",
          page: p,
          pageSize
        });
        expect(stmt.totalMovements).toBe(totalRows);
        expect(stmt.filteredMovementsCount).toBe(totalRows);
        expect(stmt.totalPages).toBe(totalPagesExpected);
        expect(stmt.movements).toHaveLength(pageSize);
        for (const m of stmt.movements) {
          expect(seenPageIds.has(m.id)).toBe(false);
          seenPageIds.add(m.id);
        }
      }
      expect(seenPageIds.size).toBe(totalRows);

      // Cursor-based traversal
      const seenCursorIds = new Set<string>();
      let cursor: string | null | undefined = null;
      let loops = 0;
      do {
        const stmt = buildTillStatement({
          till,
          tellerTransactions: ttxs,
          startDate: "2026-06-15",
          endDate: "2026-06-15",
          pageSize: 100,
          cursor
        });
        for (const m of stmt.movements) {
          expect(seenCursorIds.has(m.id)).toBe(false);
          seenCursorIds.add(m.id);
        }
        cursor = stmt.nextCursor;
        loops++;
      } while (cursor && loops < 30);
      expect(seenCursorIds.size).toBe(totalRows);
    });

    it("preserves full-GL opening/closing balances when sourceFilter is active, computes period comparison, handles Port-au-Prince midnight, and exports safe CSV/PDF", () => {
      const till: CashTill = {
        id: "till_stmt_1",
        business_id: BIZ_A,
        branch_id: BR_1,
        name: "Caisse Principale PAP",
        currency: "HTG",
        linked_account_code: "1010",
        balance_cents: 180_000,
        status: "OPEN",
        created_at: "2026-06-01T12:00:00.000Z",
        updated_at: "2026-06-15T12:00:00.000Z"
      };

      // Midnight Haiti test:
      // 2026-06-15T03:55:00.000Z = 2026-06-14 23:55 America/Port-au-Prince (EDT UTC-4) -> PRIOR DAY (opening balance!)
      // 2026-06-15T04:05:00.000Z = 2026-06-15 00:05 America/Port-au-Prince -> CURRENT DAY!
      expect(toHaitiBusinessDate("2026-06-15T03:55:00.000Z")).toBe("2026-06-14");
      expect(toHaitiBusinessDate("2026-06-15T04:05:00.000Z")).toBe("2026-06-15");

      const tellerTxs: TellerTransaction[] = [
        {
          id: "ttx_prev_night",
          business_id: BIZ_A,
          branch_id: BR_1,
          till_id: till.id,
          session_id: "sess_prev",
          transaction_type_code: "COLLECTION_CLIENT",
          transaction_type_name: "Encaissement Client",
          currency: "HTG",
          amount_cents: 100_000,
          flow_behavior: 1,
          description: "Encaissement 23h55 veille Haiti",
          status: "POSTED",
          operator_id: "uid_teller_1",
          operator_name: "Jean",
          created_at: "2026-06-15T03:55:00.000Z" // -> 2026-06-14 HT!
        } as unknown as TellerTransaction,
        {
          id: "ttx_today_formula",
          business_id: BIZ_A,
          branch_id: BR_1,
          till_id: till.id,
          session_id: "sess_today",
          transaction_type_code: "COLLECTION_CLIENT",
          transaction_type_name: "Encaissement Client",
          currency: "HTG",
          amount_cents: 50_000,
          flow_behavior: 1,
          description: "=SUM(A1:A5) Injection Test",
          status: "POSTED",
          operator_id: "uid_teller_1",
          operator_name: "Jean",
          created_at: "2026-06-15T04:05:00.000Z" // -> 2026-06-15 HT!
        } as unknown as TellerTransaction
      ];

      const transfers: InternalTransfer[] = [
        {
          id: "trf_stt_today",
          business_id: BIZ_A,
          branch_id: BR_1,
          source_type: "SAFE",
          source_id: "safe_htg_br1",
          source_name: "Coffre PAP",
          destination_type: "TILL",
          destination_id: till.id,
          destination_name: till.name,
          amount_cents: 40_000,
          currency: "HTG",
          status: "EXECUTED",
          initiator_id: "uid_teller_1",
          initiator_name: "Jean",
          initiator_role: "SENIOR_TELLER",
          created_at: "2026-06-15T14:00:00.000Z",
          executed_at: "2026-06-15T14:05:00.000Z"
        } as InternalTransfer
      ];

      const ledgerTxs: LedgerTransaction[] = [
        {
          id: "gl_var_shortage",
          business_id: BIZ_A,
          date: "2026-06-15",
          amount_cents: 10_000,
          currency: "HTG",
          debit_account_code: "2910",
          credit_account_code: "1010",
          description: "Écart Manquant Clôture",
          status: "POSTED",
          created_at: "2026-06-15T20:00:00.000Z",
          metadata: { till_id: till.id, variance_type: "SHORTAGE" }
        } as any
      ];

      // Full unfiltered statement for 2026-06-15
      const fullStmt = buildTillStatement({
        till,
        tellerTransactions: tellerTxs,
        internalTransfers: transfers,
        ledgerTransactions: ledgerTxs,
        startDate: "2026-06-15",
        endDate: "2026-06-15",
        includePeriodComparison: true
      });
      // Opening = 100,000 (from 2026-06-14 Haiti!); Inflows = 50,000 + 40,000 = 90,000; Outflows = 10,000; Closing = 180,000
      expect(fullStmt.openingBalanceCents).toBe(100_000);
      expect(fullStmt.totalInflowsCents).toBe(90_000);
      expect(fullStmt.totalOutflowsCents).toBe(10_000);
      expect(fullStmt.closingBalanceCents).toBe(180_000);
      expect(fullStmt.movements).toHaveLength(3);
      expect(fullStmt.periodComparison?.previousStartDate).toBe("2026-06-14");
      expect(fullStmt.periodComparison?.previousInflowsCents).toBe(100_000);

      // Display-filtered statement (INTERNAL_TRANSFER only) MUST keep exact full-GL balances!
      const filteredStmt = buildTillStatement({
        till,
        tellerTransactions: tellerTxs,
        internalTransfers: transfers,
        ledgerTransactions: ledgerTxs,
        startDate: "2026-06-15",
        endDate: "2026-06-15",
        sourceFilter: "INTERNAL_TRANSFER"
      });
      expect(filteredStmt.movements).toHaveLength(1);
      expect(filteredStmt.movements[0].code).toBe("STT");
      expect(filteredStmt.openingBalanceCents).toBe(100_000);
      expect(filteredStmt.closingBalanceCents).toBe(180_000);
      expect(filteredStmt.fullLedgerClosingBalanceCents).toBe(180_000);

      // CSV Export neutralizes spreadsheet formula injection (=SUM...)
      const csv = formatTillStatementCsv(fullStmt);
      expect(csv).toContain("'=SUM(A1:A5) Injection Test");
      expect(csv).not.toContain('"=SUM(A1:A5)');

      // PDF/Print Export document structure
      const exportDoc = buildTillStatementExportDocument(fullStmt);
      expect(exportDoc.timezone).toBe(HAITI_TIMEZONE);
      expect(exportDoc.summary.closingBalanceCents).toBe(180_000);
      expect(exportDoc.rows).toHaveLength(3);
    });
  });

  // =========================================================================
  // 7. REAL CONCURRENCY STRESS (Promise.all) — OPENING & CLOSING
  // =========================================================================
  describe("7. Real Concurrency (Promise.all) — Simultaneous Opening & Simultaneous Closing", () => {
    it("allows strictly 1 winner when opening the same till concurrently", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      const [open1, open2] = await Promise.allSettled([
        CashContainerAdminService.openTillSession({
          adminDb,
          actor: TELLER1_ACTOR,
          idempotencyKey: "race_open_1",
          body: { tillId: "till_htg_1", openingBalanceCents: 100_000 }
        }),
        CashContainerAdminService.openTillSession({
          adminDb,
          actor: TELLER1_ACTOR,
          idempotencyKey: "race_open_2",
          body: { tillId: "till_htg_1", openingBalanceCents: 100_000 }
        })
      ]);

      const winners = [open1, open2].filter((r) => r.status === "fulfilled");
      const losers = [open1, open2].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0].reason.code).toBe("TILL_ALREADY_OPEN");
    });

    it("allows strictly 1 winner when closing the same active session concurrently", async () => {
      const adminDb = createTransactionalAdminDb(makeBaseFixtures());

      const [close1, close2] = await Promise.allSettled([
        TillSessionAdminService.closeSessionWithAdmin(adminDb, {
          sessionId: "sess_usd_1",
          tillId: "till_usd_1",
          businessId: BIZ_A,
          currency: "USD",
          actualClosingCents: 50_000,
          denominationBreakdown: { "100": 5 },
          operatorId: "uid_teller_1",
          operatorName: "Jean Caissier",
          operatorRole: "SENIOR_TELLER",
          operatorBranchId: BR_1,
          idempotencyKey: "race_close_1"
        }),
        TillSessionAdminService.closeSessionWithAdmin(adminDb, {
          sessionId: "sess_usd_1",
          tillId: "till_usd_1",
          businessId: BIZ_A,
          currency: "USD",
          actualClosingCents: 50_000,
          denominationBreakdown: { "100": 5 },
          operatorId: "uid_teller_1",
          operatorName: "Jean Caissier",
          operatorRole: "SENIOR_TELLER",
          operatorBranchId: BR_1,
          idempotencyKey: "race_close_2"
        })
      ]);

      const winners = [close1, close2].filter((r) => r.status === "fulfilled");
      const losers = [close1, close2].filter((r) => r.status === "rejected");
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(adminDb.__store.cash_tills.get("till_usd_1")?.status).toBe("CLOSED");
    });
  });
});
