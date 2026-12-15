import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { WorkspaceOperationsAdminService } from "../../../domains/workspace/WorkspaceOperationsAdminService";
import { WorkspacePayrollSimulator } from "../../../services/payroll/WorkspacePayrollSimulator";
import { TaxPolicyEngine } from "../../../services/payroll/TaxPolicyEngine";
import { resolveTaxRatesForDate } from "../../../components/payroll/services/PayrollCalculationEngine";
import { SubscriptionAccessControl } from "../../../services/security/SubscriptionAccessControl";
import { LedgerRepository } from "../../../repositories/LedgerRepository";
import * as safeFetchModule from "../../../utils/safeFetch";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import {
  Employee,
  EmployeeContract,
  LedgerTransaction,
  PayrollCycle,
  PayrollRecord,
  SalaryAdvance
} from "../../../types";
import { ExpenseClaim } from "../../../types/workspace";

const TEST_HMAC_SECRET_V2 = "test_forensic_hmac_secret_v2_32_chars_min_123456";

/**
 * Full-featured in-memory Firestore Admin mock supporting nested subcollections,
 * `.where(field, "==", val)` queries, and `transaction.get(docRef | query)`.
 */
function createWorkspaceFirestoreMock() {
  const store = new Map<string, Record<string, any>>();

  const makeDocRef = (path: string): any => ({
    __isDocRef: true,
    path,
    id: path.split("/").pop()!,
    collection: (subCol: string) => makeCollectionRef(`${path}/${subCol}`),
    async get() {
      const data = store.get(path);
      return {
        id: path.split("/").pop()!,
        exists: Boolean(data),
        data: () => (data ? structuredClone(data) : undefined)
      };
    }
  });

  const executeQuery = (
    basePath: string,
    filters: Array<{ field: string; op: string; val: any }>,
    orders: Array<{ field: string; dir: "asc" | "desc" }> = [],
    limitCount?: number
  ) => {
    const prefix = `${basePath}/`;
    const docs: any[] = [];
    for (const [docPath, data] of store.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes("/")) continue; // direct children only
      const matches = filters.every((f) => {
        if (f.op === "==") return data[f.field] === f.val;
        return true;
      });
      if (matches) {
        docs.push({
          id: remainder,
          exists: true,
          data: () => structuredClone(data)
        });
      }
    }
    if (orders.length > 0) {
      docs.sort((a, b) => {
        const da = a.data();
        const dbData = b.data();
        for (const o of orders) {
          const va = da[o.field] ?? "";
          const vb = dbData[o.field] ?? "";
          if (va < vb) return o.dir === "desc" ? 1 : -1;
          if (va > vb) return o.dir === "desc" ? -1 : 1;
        }
        return 0;
      });
    }
    const sliced = typeof limitCount === "number" && limitCount >= 0 ? docs.slice(0, limitCount) : docs;
    return { docs: sliced };
  };

  const makeQueryObj = (
    basePath: string,
    filters: Array<{ field: string; op: string; val: any }> = [],
    orders: Array<{ field: string; dir: "asc" | "desc" }> = [],
    limitCount?: number
  ): any => ({
    __isQuery: true,
    basePath,
    filters,
    orders,
    limitCount,
    where(field: string, op: string, val: any) {
      return makeQueryObj(basePath, [...filters, { field, op, val }], orders, limitCount);
    },
    orderBy(field: string, dir: "asc" | "desc" = "asc") {
      return makeQueryObj(basePath, filters, [...orders, { field, dir }], limitCount);
    },
    limit(n: number) {
      return makeQueryObj(basePath, filters, orders, n);
    },
    async get() {
      return executeQuery(basePath, filters, orders, limitCount);
    }
  });

  const makeCollectionRef = (basePath: string): any => ({
    __isQuery: true,
    basePath,
    filters: [],
    orders: [],
    doc: (id: string) => makeDocRef(`${basePath}/${id}`),
    where(field: string, op: string, val: any) {
      return makeQueryObj(basePath, [{ field, op, val }]);
    },
    orderBy(field: string, dir: "asc" | "desc" = "asc") {
      return makeQueryObj(basePath, [], [{ field, dir }]);
    },
    limit(n: number) {
      return makeQueryObj(basePath, [], [], n);
    },
    async get() {
      return executeQuery(basePath, []);
    }
  });

  return {
    collection: (col: string) => makeCollectionRef(col),
    async runTransaction(fn: (tx: any) => Promise<void>) {
      const stagedWrites = new Map<string, Record<string, any>>();
      const tx = {
        async get(target: any) {
          if (target?.__isQuery) {
            const res = executeQuery(
              target.basePath,
              target.filters || [],
              target.orders || [],
              target.limitCount
            );
            return res;
          }
          const path = target.path;
          const data = stagedWrites.has(path) ? stagedWrites.get(path) : store.get(path);
          return {
            id: path.split("/").pop()!,
            exists: Boolean(data),
            data: () => (data ? structuredClone(data) : undefined)
          };
        },
        set(ref: { path: string }, data: Record<string, any>, opts?: { merge?: boolean }) {
          const prev = opts?.merge ? stagedWrites.get(ref.path) || store.get(ref.path) || {} : {};
          stagedWrites.set(ref.path, { ...structuredClone(prev), ...structuredClone(data) });
        },
        update(ref: { path: string }, data: Record<string, any>) {
          const prev = stagedWrites.get(ref.path) || store.get(ref.path) || {};
          stagedWrites.set(ref.path, { ...structuredClone(prev), ...structuredClone(data) });
        }
      };
      await fn(tx);
      for (const [k, v] of stagedWrites.entries()) {
        store.set(k, v);
      }
    },
    _seed(path: string, data: Record<string, any>) {
      store.set(path, structuredClone(data));
    },
    _store: store
  };
}

function makeActor(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    uid: "uid_emp_1",
    email: "emp1@finops.test",
    emailVerified: true,
    role: "EMPLOYEE",
    business_id: "biz_ws_1",
    isSuperAdmin: false,
    branch_id: "br_main",
    ...overrides
  };
}

function seedBaseTenant(db: ReturnType<typeof createWorkspaceFirestoreMock>) {
  db._seed("business_settings/biz_ws_1", {
    business_id: "biz_ws_1",
    workspace_controls: {
      sales_enabled: true,
      services_enabled: true,
      expense_claims_enabled: true,
      branchOverrides: {},
      employeeOverrides: {}
    }
  });
  db._seed("users/uid_owner", {
    id: "uid_owner",
    role: "OWNER",
    business_id: "biz_ws_1",
    fullName: "Marc Owner",
    email: "owner@finops.test"
  });
  db._seed("users/uid_manager", {
    id: "uid_manager",
    role: "MANAGER",
    business_id: "biz_ws_1",
    branchId: "br_main",
    fullName: "Claire Manager",
    email: "manager@finops.test"
  });
  db._seed("users/uid_global_manager", {
    id: "uid_global_manager",
    role: "MANAGER",
    business_id: "biz_ws_1",
    fullName: "Henri Manager Global",
    email: "global.manager@finops.test"
  });
  db._seed("users/uid_vendeur", {
    id: "uid_vendeur",
    role: "EMPLOYEE",
    business_id: "biz_ws_1",
    branchId: "br_main",
    fullName: "Paul Vendeur",
    email: "vendeur@finops.test",
    operational_profile: "vendeur"
  });
  db._seed("employees/emp_vendeur", {
    id: "emp_vendeur",
    firebase_uid: "uid_vendeur",
    business_id: "biz_ws_1",
    branchId: "br_main",
    departmentId: "dept_sales",
    role: "EMPLOYEE",
    operational_profile: "vendeur",
    fullName: "Paul Vendeur",
    email: "vendeur@finops.test",
    commission_rate: 0.05
  });
  db._seed("users/uid_poly", {
    id: "uid_poly",
    role: "EMPLOYEE",
    business_id: "biz_ws_1",
    branchId: "br_main",
    fullName: "Sarah Polyvalente",
    email: "poly@finops.test",
    operational_profile: "polyvalent"
  });
  db._seed("employees/emp_poly", {
    id: "emp_poly",
    firebase_uid: "uid_poly",
    business_id: "biz_ws_1",
    branchId: "br_main",
    departmentId: "dept_sales",
    role: "EMPLOYEE",
    operational_profile: "polyvalent",
    fullName: "Sarah Polyvalente",
    email: "poly@finops.test",
    commission_rate: 0.08
  });
  db._seed("users/uid_barber", {
    id: "uid_barber",
    role: "EMPLOYEE",
    business_id: "biz_ws_1",
    branchId: "br_main",
    fullName: "Jean Legacy",
    email: "barber@finops.test",
    operational_profile: "barber"
  });
  db._seed("employees/emp_barber", {
    id: "emp_barber",
    firebase_uid: "uid_barber",
    business_id: "biz_ws_1",
    branchId: "br_main",
    role: "EMPLOYEE",
    operational_profile: "barber",
    fullName: "Jean Legacy",
    email: "barber@finops.test"
  });
  db._seed("users/uid_no_profile", {
    id: "uid_no_profile",
    role: "EMPLOYEE",
    business_id: "biz_ws_1",
    branchId: "br_main",
    fullName: "No Profile",
    email: "noprofile@finops.test"
  });
  db._seed("employees/emp_no_profile", {
    id: "emp_no_profile",
    firebase_uid: "uid_no_profile",
    business_id: "biz_ws_1",
    branchId: "br_main",
    role: "EMPLOYEE",
    fullName: "No Profile",
    email: "noprofile@finops.test"
  });
  db._seed("users/uid_teller", {
    id: "uid_teller",
    role: "SENIOR_TELLER",
    business_id: "biz_ws_1",
    branchId: "br_main",
    fullName: "Luc Caissier",
    email: "teller@finops.test",
    operational_profile: "teller"
  });
  db._seed("employees/emp_teller", {
    id: "emp_teller",
    firebase_uid: "uid_teller",
    business_id: "biz_ws_1",
    branchId: "br_main",
    role: "SENIOR_TELLER",
    operational_profile: "teller",
    fullName: "Luc Caissier",
    email: "teller@finops.test"
  });
  db._seed("users/uid_auditor", {
    id: "uid_auditor",
    role: "AUDITOR",
    business_id: "biz_ws_1",
    fullName: "Anne Auditeur",
    email: "auditor@finops.test"
  });
}

describe("FINOPS Workspace Sales & Finances Remediation Suite", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  afterEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
    vi.restoreAllMocks();
  });

  // =========================================================================
  // GROUP A — PERMISSIONS & PROFILE POLICY & ADMIN TOGGLES
  // =========================================================================
  describe("A. Permissions, Operational Profiles & Workspace Admin Controls", () => {
    it("allows SALE and forbids SERVICE for EMPLOYEE + vendeur even when services_enabled=true", async () => {
      const db = createWorkspaceFirestoreMock();
      seedBaseTenant(db);
      const actor = makeActor({
        uid: "uid_vendeur",
        email: "vendeur@finops.test",
        role: "EMPLOYEE"
      });

      const saleRes = await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
        adminDb: db,
        actor,
        idempotencyKey: "idem_vendeur_sale_1",
        body: {
          transactionKind: "SALE",
          amount: 2500,
          currency: "HTG",
          paymentMethod: "CASH",
          description: "Vente produit cosmétique",
          category: "RETAIL_SALES",
          accountingDate: "2026-12-10"
        }
      });

      expect(saleRes.replayed).toBe(false);
      expect(saleRes.entry.status).toBe("POSTED");
      expect(saleRes.entry.transactionKind).toBe("SALE");
      expect(saleRes.entry.payment_method).toBe("CASH");
      expect(saleRes.entry.employeeId).toBe("emp_vendeur");

      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor,
          idempotencyKey: "idem_vendeur_svc_1",
          body: {
            transactionKind: "SERVICE",
            amount: 1200,
            currency: "HTG",
            paymentMethod: "MONCASH",
            description: "Prestation coiffure",
            category: "SERVICES",
            accountingDate: "2026-12-10"
          }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_VENDEUR_SERVICES_ACCESS" });
    });

    it("allows both SALE and SERVICE for EMPLOYEE + polyvalent and enforces global/branch/employee toggles", async () => {
      const db = createWorkspaceFirestoreMock();
      seedBaseTenant(db);
      const polyActor = makeActor({
        uid: "uid_poly",
        email: "poly@finops.test",
        role: "EMPLOYEE"
      });

      const svcRes = await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
        adminDb: db,
        actor: polyActor,
        idempotencyKey: "idem_poly_svc_1",
        body: {
          transactionKind: "SERVICE",
          amount: 3500,
          currency: "HTG",
          paymentMethod: "MONCASH",
          description: "Consultation technique",
          category: "SERVICES",
          accountingDate: "2026-12-10"
        }
      });
      expect(svcRes.entry.transactionKind).toBe("SERVICE");
      expect(svcRes.entry.paymentMethod).toBe("MONCASH");

      // Branch-scoped manager CANNOT alter GLOBAL workspace settings (Gate 10 P1)
      const managerActor = makeActor({
        uid: "uid_manager",
        email: "manager@finops.test",
        role: "MANAGER"
      });
      await expect(
        WorkspaceOperationsAdminService.updateWorkspaceSettings({
          adminDb: db,
          actor: managerActor,
          idempotencyKey: "idem_cfg_branch_mgr_global_denied",
          body: {
            scope: "GLOBAL",
            services_enabled: false,
            reason: "Tentative globale par manager de branche"
          }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });

      // Company-wide Manager (no branch_id) disables services globally -> recorded in workspace_settings_history
      const globalManagerActor = makeActor({
        uid: "uid_global_manager",
        email: "global.manager@finops.test",
        role: "MANAGER",
        branch_id: undefined
      });
      const cfgUpdate = await WorkspaceOperationsAdminService.updateWorkspaceSettings({
        adminDb: db,
        actor: globalManagerActor,
        idempotencyKey: "idem_cfg_disable_svc",
        body: {
          scope: "GLOBAL",
          services_enabled: false,
          reason: "Suspension temporaire des services"
        }
      });
      expect(cfgUpdate.settings.services_enabled).toBe(false);
      expect(cfgUpdate.historyEntry.actorRole).toBe("MANAGER");
      expect(cfgUpdate.historyEntry.oldValue.services_enabled).toBe(true);
      expect(cfgUpdate.historyEntry.newValue.services_enabled).toBe(false);

      // Direct backend service request must now be rejected
      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: polyActor,
          idempotencyKey: "idem_poly_svc_blocked",
          body: {
            transactionKind: "SERVICE",
            amount: 1000,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "Service bloqué",
            accountingDate: "2026-12-10"
          }
        })
      ).rejects.toMatchObject({ code: "WORKSPACE_SERVICES_DISABLED" });

      // Owner grants employee-level exception enabling services back for emp_poly
      const ownerActor = makeActor({
        uid: "uid_owner",
        email: "owner@finops.test",
        role: "OWNER"
      });
      await WorkspaceOperationsAdminService.updateWorkspaceSettings({
        adminDb: db,
        actor: ownerActor,
        idempotencyKey: "idem_cfg_emp_override",
        body: {
          scope: "EMPLOYEE",
          targetId: "emp_poly",
          targetLabel: "Sarah Polyvalente",
          services_enabled: true,
          reason: "Autorisation pilote"
        }
      });

      const allowedByOverride =
        await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: polyActor,
          idempotencyKey: "idem_poly_svc_override_ok",
          body: {
            transactionKind: "SERVICE",
            amount: 1800,
            currency: "HTG",
            paymentMethod: "CARD",
            description: "Prestation autorisée par exception",
            accountingDate: "2026-12-10"
          }
        });
      expect(allowedByOverride.entry.status).toBe("POSTED");
    });

    it("forbids TELLER from both SALE and SERVICE, fails closed on missing profile, and maps legacy barber alias to vendeur only", async () => {
      const db = createWorkspaceFirestoreMock();
      seedBaseTenant(db);

      const tellerActor = makeActor({
        uid: "uid_teller",
        email: "teller@finops.test",
        role: "SENIOR_TELLER"
      });
      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: tellerActor,
          idempotencyKey: "idem_teller_sale",
          body: {
            transactionKind: "SALE",
            amount: 500,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "Vente caissier interdite",
            accountingDate: "2026-12-10"
          }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_TELLER_COMMERCIAL_ACCESS" });

      const noProfileActor = makeActor({
        uid: "uid_no_profile",
        email: "noprofile@finops.test",
        role: "EMPLOYEE"
      });
      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: noProfileActor,
          idempotencyKey: "idem_noprof_sale",
          body: {
            transactionKind: "SALE",
            amount: 500,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "Sans profil",
            accountingDate: "2026-12-10"
          }
        })
      ).rejects.toMatchObject({ code: "MISSING_OPERATIONAL_PROFILE" });

      const barberActor = makeActor({
        uid: "uid_barber",
        email: "barber@finops.test",
        role: "EMPLOYEE"
      });
      const barberSale = await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
        adminDb: db,
        actor: barberActor,
        idempotencyKey: "idem_barber_sale",
        body: {
          transactionKind: "SALE",
          amount: 700,
          currency: "HTG",
          paymentMethod: "CASH",
          description: "Vente produit legacy barber",
          accountingDate: "2026-12-10"
        }
      });
      expect(barberSale.entry.status).toBe("POSTED");

      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: barberActor,
          idempotencyKey: "idem_barber_svc",
          body: {
            transactionKind: "SERVICE",
            amount: 700,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "Service interdit pour vendeur/barber",
            accountingDate: "2026-12-10"
          }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_VENDEUR_SERVICES_ACCESS" });
    });

    it("rejects unauthorized roles (EMPLOYEE, AUDITOR) from modifying workspace controls", async () => {
      const db = createWorkspaceFirestoreMock();
      seedBaseTenant(db);

      for (const role of ["EMPLOYEE", "AUDITOR", "ACCOUNTANT"]) {
        await expect(
          WorkspaceOperationsAdminService.updateWorkspaceSettings({
            adminDb: db,
            actor: makeActor({ uid: `uid_${role.toLowerCase()}`, role }),
            idempotencyKey: `idem_forbid_${role}`,
            body: { scope: "GLOBAL", sales_enabled: false }
          })
        ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });
      }
    });

    it("blocks EMPLOYEE realtime subscriptions to workspace_ledger_tx and emp_ledger_transactions", () => {
      const prevNodeEnv = process.env.NODE_ENV;
      const prevVitest = process.env.VITEST;
      try {
        delete process.env.VITEST;
        process.env.NODE_ENV = "production";

        const check1 = SubscriptionAccessControl.evaluateSubscription(
          "workspace_ledger_tx:biz_ws_1:emp_vendeur",
          "biz_ws_1",
          "biz_ws_1",
          "EMPLOYEE"
        );
        const check2 = SubscriptionAccessControl.evaluateSubscription(
          "emp_ledger_transactions",
          "biz_ws_1",
          "biz_ws_1",
          "EMPLOYEE"
        );

        expect(check1.allowed).toBe(false);
        expect(check2.allowed).toBe(false);
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
        if (prevVitest !== undefined) process.env.VITEST = prevVitest;
      }
    });
  });

  // =========================================================================
  // GROUP B — SECURITY, ANTI-SPOOFING, ISOLATION & MAKER-CHECKER EXPENSE CLAIMS
  // =========================================================================
  describe("B. Security Enforcement, Tenant/Employee Isolation & Expense Claims", () => {
    it("blocks employeeId spoofing, cross-tenant access, and closed payroll backdating, and guarantees idempotent replay", async () => {
      const db = createWorkspaceFirestoreMock();
      seedBaseTenant(db);
      db._seed("payroll_cycles/cycle_2026_11", {
        id: "cycle_2026_11",
        business_id: "biz_ws_1",
        period_start: "2026-11-01",
        period_end: "2026-11-30",
        status: "CLOSED"
      });

      const vendeurActor = makeActor({
        uid: "uid_vendeur",
        email: "vendeur@finops.test",
        role: "EMPLOYEE"
      });

      // 1. Spoofing another employeeId
      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: vendeurActor,
          idempotencyKey: "idem_spoof_emp",
          body: {
            employeeId: "emp_poly",
            transactionKind: "SALE",
            amount: 500,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "Usurpation",
            accountingDate: "2026-12-10"
          }
        })
      ).rejects.toMatchObject({ code: "EMPLOYEE_IMPERSONATION_FORBIDDEN" });

      // 2. Cross-tenant isolation
      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: vendeurActor,
          idempotencyKey: "idem_xtenant",
          body: {
            businessId: "biz_foreign_99",
            transactionKind: "SALE",
            amount: 500,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "Inter-tenant",
            accountingDate: "2026-12-10"
          }
        })
      ).rejects.toMatchObject({ code: "TENANT_ISOLATION_VIOLATION" });

      // 3. Closed payroll period backdating blocked
      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: vendeurActor,
          idempotencyKey: "idem_closed_period",
          body: {
            transactionKind: "SALE",
            amount: 500,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "Vente antidatée sur cycle clôturé",
            accountingDate: "2026-11-15"
          }
        })
      ).rejects.toMatchObject({ code: "PAYROLL_PERIOD_CLOSED" });

      // 4. Double-submission idempotency replay
      const payload = {
        transactionKind: "SALE",
        amount: 1450,
        currency: "HTG",
        paymentMethod: "CASH",
        description: "Vente idempotente",
        accountingDate: "2026-12-12"
      };
      const first = await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
        adminDb: db,
        actor: vendeurActor,
        idempotencyKey: "idem_replay_ws_1",
        body: payload
      });
      const replay = await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
        adminDb: db,
        actor: vendeurActor,
        idempotencyKey: "idem_replay_ws_1",
        body: payload
      });
      expect(first.replayed).toBe(false);
      expect(replay.replayed).toBe(true);
      expect(replay.transactionId).toBe(first.transactionId);

      // Verify only one ledger_transactions doc was written
      const ledgerDocs = Array.from(db._store.keys()).filter((k) =>
        k.startsWith("ledger_transactions/")
      );
      expect(ledgerDocs).toHaveLength(1);
    });

    it("never exposes a colleague's sales in getScopedWorkspaceTransactions or getWorkspaceContext", async () => {
      const db = createWorkspaceFirestoreMock();
      seedBaseTenant(db);

      const vendeurActor = makeActor({
        uid: "uid_vendeur",
        email: "vendeur@finops.test",
        role: "EMPLOYEE"
      });
      const polyActor = makeActor({
        uid: "uid_poly",
        email: "poly@finops.test",
        role: "EMPLOYEE"
      });

      await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
        adminDb: db,
        actor: vendeurActor,
        idempotencyKey: "idem_v_own",
        body: {
          transactionKind: "SALE",
          amount: 1000,
          currency: "HTG",
          paymentMethod: "CASH",
          description: "Vente de Paul",
          accountingDate: "2026-12-10"
        }
      });

      await WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
        adminDb: db,
        actor: polyActor,
        idempotencyKey: "idem_p_own",
        body: {
          transactionKind: "SERVICE",
          amount: 2200,
          currency: "HTG",
          paymentMethod: "MONCASH",
          description: "Service de Sarah",
          accountingDate: "2026-12-10"
        }
      });

      const vendeurScope = await WorkspaceOperationsAdminService.getScopedWorkspaceTransactions({
        adminDb: db,
        actor: vendeurActor
      });
      expect(vendeurScope.transactions).toHaveLength(1);
      expect(vendeurScope.transactions[0].description).toBe("Vente de Paul");

      const polyCtx = await WorkspaceOperationsAdminService.getWorkspaceContext({
        adminDb: db,
        actor: polyActor
      });
      expect(polyCtx.transactions).toHaveLength(1);
      expect(polyCtx.transactions[0].description).toBe("Service de Sarah");
    });

    it("enforces full Expense Claim workflow (DRAFT->PENDING->APPROVED->POSTED), AUDITOR block, Maker-Checker, and GL isolation", async () => {
      const db = createWorkspaceFirestoreMock();
      seedBaseTenant(db);

      const auditorActor = makeActor({
        uid: "uid_auditor",
        email: "auditor@finops.test",
        role: "AUDITOR"
      });
      await expect(
        WorkspaceOperationsAdminService.createExpenseClaim({
          adminDb: db,
          actor: auditorActor,
          idempotencyKey: "idem_aud_claim",
          body: {
            amount: 500,
            currency: "HTG",
            description: "Frais interdits pour auditeur",
            expenseDate: "2026-12-10",
            submitImmediately: true
          }
        })
      ).rejects.toMatchObject({ code: "AUDITOR_READ_ONLY" });

      const polyActor = makeActor({
        uid: "uid_poly",
        email: "poly@finops.test",
        role: "EMPLOYEE"
      });
      // 1. Create DRAFT claim -> MUST NOT appear in ledger_transactions
      const draftRes = await WorkspaceOperationsAdminService.createExpenseClaim({
        adminDb: db,
        actor: polyActor,
        idempotencyKey: "idem_claim_draft_1",
        body: {
          amount: 950,
          currency: "HTG",
          description: "Transport client Pétion-Ville",
          category: "TRANSPORT",
          expenseDate: "2026-12-10",
          submitImmediately: false
        }
      });
      expect(draftRes.claim.status).toBe("DRAFT");
      expect(
        Array.from(db._store.keys()).filter((k) => k.startsWith("ledger_transactions/"))
      ).toHaveLength(0);

      // 2. Submit DRAFT -> PENDING
      const submitRes = await WorkspaceOperationsAdminService.submitExpenseClaim({
        adminDb: db,
        actor: polyActor,
        claimId: draftRes.claim.id,
        idempotencyKey: "idem_claim_submit_1"
      });
      expect(submitRes.claim.status).toBe("PENDING");

      // 3. Maker-Checker: requester cannot approve own claim (even if manager role!)
      const managerActor = makeActor({
        uid: "uid_manager",
        email: "manager@finops.test",
        role: "MANAGER"
      });
      const mgrSelfClaim = await WorkspaceOperationsAdminService.createExpenseClaim({
        adminDb: db,
        actor: managerActor,
        idempotencyKey: "idem_mgr_self_claim",
        body: {
          amount: 400,
          currency: "HTG",
          description: "Note manager",
          expenseDate: "2026-12-10",
          submitImmediately: true
        }
      });
      await expect(
        WorkspaceOperationsAdminService.decideExpenseClaim({
          adminDb: db,
          actor: managerActor,
          claimId: mgrSelfClaim.claim.id,
          idempotencyKey: "idem_mgr_self_approve",
          body: { decision: "APPROVED" }
        })
      ).rejects.toMatchObject({ code: "MAKER_CHECKER_VIOLATION" });

      // 4. Manager approves Sarah's PENDING claim -> still NOT in ledger_transactions yet
      const approvedRes = await WorkspaceOperationsAdminService.decideExpenseClaim({
        adminDb: db,
        actor: managerActor,
        claimId: draftRes.claim.id,
        idempotencyKey: "idem_mgr_approve_sarah",
        body: { decision: "APPROVED" }
      });
      expect(approvedRes.claim.status).toBe("APPROVED");
      expect(
        Array.from(db._store.keys()).filter((k) => k.startsWith("ledger_transactions/"))
      ).toHaveLength(0);

      // 5. 3-way Maker-Checker: Approving manager CANNOT post their own approval to ledger
      await expect(
        WorkspaceOperationsAdminService.postExpenseClaimToLedger({
          adminDb: db,
          actor: managerActor,
          claimId: draftRes.claim.id,
          idempotencyKey: "idem_mgr_self_post_denied",
          body: { settlementMode: "PAYABLE" }
        })
      ).rejects.toMatchObject({ code: "MAKER_CHECKER_VIOLATION" });

      // 6. Distinct 3rd actor (Owner) posts APPROVED claim to Grand Livre atomically
      const ownerActor = makeActor({
        uid: "uid_owner",
        email: "owner@finops.test",
        role: "OWNER",
        branch_id: undefined
      });
      const postedRes = await WorkspaceOperationsAdminService.postExpenseClaimToLedger({
        adminDb: db,
        actor: ownerActor,
        claimId: draftRes.claim.id,
        idempotencyKey: "idem_owner_post_sarah",
        body: { settlementMode: "PAYABLE" }
      });
      expect(postedRes.claim.status).toBe("POSTED");
      expect(postedRes.claim.ledgerTransactionId).toBe(postedRes.ledgerEntry.id);
      expect(postedRes.ledgerEntry.type).toBe("EXPENSE");
      expect(postedRes.ledgerEntry.debit_account_code).toBe("6000");
      expect(postedRes.ledgerEntry.credit_account_code).toBe("2100");

      // 7. Double posting blocked
      await expect(
        WorkspaceOperationsAdminService.postExpenseClaimToLedger({
          adminDb: db,
          actor: ownerActor,
          claimId: draftRes.claim.id,
          idempotencyKey: "idem_owner_post_sarah_2",
          body: { settlementMode: "PAYABLE" }
        })
      ).rejects.toMatchObject({ code: "EXPENSE_CLAIM_ALREADY_POSTED" });
    });

    it("preserves payment_method, paymentMethod, employee_email, and transactionKind in LedgerRepository.save", async () => {
      const fetchSpy = vi
        .spyOn(safeFetchModule, "safeFetchJson")
        .mockResolvedValue({ success: true } as any);

      await LedgerRepository.save({
        id: "tx_pm_test_1",
        business_id: "biz_ws_1",
        branchId: "br_main",
        date: "2026-12-12",
        description: "Vente MonCash",
        amount: 2500,
        amount_cents: 250000,
        currency: "HTG",
        type: "INCOME",
        category: "RETAIL_SALES",
        debit_account: "1010",
        credit_account: "4100",
        employeeId: "emp_vendeur",
        employee_email: "vendeur@finops.test",
        payment_method: "MONCASH",
        paymentMethod: "MONCASH",
        transactionKind: "SALE",
        status: "POSTED",
        createdAt: "2026-12-12T10:00:00Z"
      } as any);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const sentBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body || "{}"));
      expect(sentBody.payment_method).toBe("MONCASH");
      expect(sentBody.paymentMethod).toBe("MONCASH");
      expect(sentBody.employee_email).toBe("vendeur@finops.test");
      expect(sentBody.transactionKind).toBe("SALE");
      expect(sentBody.status).toBeUndefined();
      expect(sentBody.createdAt).toBeUndefined();
    });
  });

  // =========================================================================
  // GROUP C — UNIFIED PAYROLL SIMULATION & INDEPENDENT ONA / OFATMA GOVERNANCE
  // =========================================================================
  describe("C. Unified Payroll Simulator, Multi-Currency Separation & Independent ONA/OFATMA Config", () => {
    const baseEmployee: Employee = {
      id: "emp_sim_1",
      firebase_uid: "uid_sim_1",
      name: "Sarah Polyvalente",
      email: "poly@finops.test",
      role: "EMPLOYEE",
      operational_profile: "polyvalent",
      position: "Conseillère",
      departmentId: "dept_sales",
      branchId: "br_main",
      hireDate: "2025-01-01",
      status: "ACTIVE",
      isActive: true,
      baseSalary: 30000,
      paymentModel: "HYBRID",
      payRegime: "hybrid",
      commission_rate: 0.1,
      business_id: "biz_ws_1",
      createdAt: "2025-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z"
    };

    const baseContract: EmployeeContract = {
      id: "con_1",
      business_id: "biz_ws_1",
      employeeId: "emp_sim_1",
      status: "ACTIVE",
      payRegime: "HYBRID",
      salaryBaseHtg: 30000,
      commissionRate: 10, // 10%
      paymentFrequency: "BIWEEKLY",
      historical_commission_rates: [
        { rate: 5, effective_from: "2026-01-01", effective_to: "2026-12-09" },
        { rate: 10, effective_from: "2026-12-10", effective_to: "2099-12-31" }
      ],
      createdAt: "2025-01-01T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z"
    } as any;

    it("separates HTG/USD, excludes CANCELLED/REVERSED/PENDING sales, uses historical commission rates, and separates approved/posted expenses", () => {
      const transactions: LedgerTransaction[] = [
        // HTG eligible sale before Dec 10 -> 5% rate -> 500 HTG
        {
          id: "tx_1",
          business_id: "biz_ws_1",
          employeeId: "emp_sim_1",
          type: "INCOME",
          category: "RETAIL_SALES",
          amount: 10000,
          currency: "HTG",
          date: "2026-12-05",
          status: "POSTED",
          description: "Vente HTG 1"
        } as any,
        // HTG eligible sale on/after Dec 10 -> 10% rate -> 1000 HTG
        {
          id: "tx_2",
          business_id: "biz_ws_1",
          employeeId: "emp_sim_1",
          type: "INCOME",
          category: "SERVICES",
          amount: 10000,
          currency: "HTG",
          date: "2026-12-12",
          status: "POSTED",
          description: "Service HTG 2"
        } as any,
        // Invalid/excluded transactions (must NOT count!)
        {
          id: "tx_cancelled",
          business_id: "biz_ws_1",
          employeeId: "emp_sim_1",
          type: "INCOME",
          category: "RETAIL_SALES",
          amount: 50000,
          currency: "HTG",
          date: "2026-12-11",
          status: "CANCELLED",
          description: "Vente annulée"
        } as any,
        {
          id: "tx_reversed",
          business_id: "biz_ws_1",
          employeeId: "emp_sim_1",
          type: "INCOME",
          category: "RETAIL_SALES",
          amount: 25000,
          currency: "HTG",
          date: "2026-12-11",
          status: "REVERSED",
          description: "Vente renversée"
        } as any,
        {
          id: "tx_pending",
          business_id: "biz_ws_1",
          employeeId: "emp_sim_1",
          type: "INCOME",
          category: "RETAIL_SALES",
          amount: 15000,
          currency: "HTG",
          date: "2026-12-11",
          status: "PENDING",
          description: "Vente en attente"
        } as any,
        // USD sale -> separated strictly into USD breakdown (10% of 500 = 50 USD)
        {
          id: "tx_usd_1",
          business_id: "biz_ws_1",
          employeeId: "emp_sim_1",
          type: "INCOME",
          category: "RETAIL_SALES",
          amount: 500,
          currency: "USD",
          date: "2026-12-12",
          status: "POSTED",
          description: "Vente USD"
        } as any
      ];

      const expenseClaims: ExpenseClaim[] = [
        {
          id: "cl_app",
          business_id: "biz_ws_1",
          branchId: "br_main",
          employeeId: "emp_sim_1",
          employeeName: "Sarah Polyvalente",
          description: "Frais approuvés",
          category: "TRANSPORT",
          amount: 1200,
          amount_cents: 120000,
          currency: "HTG",
          expenseDate: "2026-12-08",
          status: "APPROVED",
          createdAt: "2026-12-08T10:00:00Z",
          updatedAt: "2026-12-08T12:00:00Z",
          createdByUid: "uid_sim_1"
        },
        {
          id: "cl_post",
          business_id: "biz_ws_1",
          branchId: "br_main",
          employeeId: "emp_sim_1",
          employeeName: "Sarah Polyvalente",
          description: "Frais comptabilisés",
          category: "SUPPLIES",
          amount: 800,
          amount_cents: 80000,
          currency: "HTG",
          expenseDate: "2026-12-09",
          status: "POSTED",
          ledgerTransactionId: "tx_linked_exp",
          createdAt: "2026-12-09T10:00:00Z",
          updatedAt: "2026-12-09T12:00:00Z",
          createdByUid: "uid_sim_1"
        }
      ];

      const advances: SalaryAdvance[] = [
        {
          id: "adv_1",
          business_id: "biz_ws_1",
          employeeId: "emp_sim_1",
          amount: 2000,
          installmentAmountCents: 200000,
          remainingCents: 200000,
          status: "APPROVED"
        } as any
      ];

      const result = WorkspacePayrollSimulator.simulate({
        employee: baseEmployee,
        contract: baseContract,
        transactions,
        expenseClaims,
        salaryAdvances: advances,
        referenceDate: "2026-12-12",
        businessSettings: {
          payroll_policies: {
            frequency: "BIWEEKLY",
            socialContributions: {
              cnssOna: { enabled: true, employeeRate: 0.06, employerRate: 0.06 },
              ofatmaCns: { enabled: true, employeeRate: 0.02, employerRate: 0.02 }
            }
          }
        }
      });

      expect(result.state).toBe("ESTIMATION_EN_COURS");
      expect(result.currencies).toEqual(["HTG", "USD"]);

      const htg = result.byCurrency.HTG!;
      expect(htg.baseSalary).toBe(15000); // half of 30,000 monthly
      expect(htg.attributedSalesTotal).toBe(20000); // 10,000 + 10,000 (excluded ignored)
      expect(htg.commissionEligibleSalesTotal).toBe(20000);
      expect(htg.excludedSalesCount).toBe(3); // cancelled + reversed + pending
      expect(htg.commissionsEarned).toBe(1500); // 5% of 10,000 + 10% of 10,000
      expect(htg.grossPay).toBe(16500);
      expect(htg.statutoryDeductions.onaEmployee).toBe(990); // 6% of 16,500
      expect(htg.statutoryDeductions.ofatmaEmployee).toBe(330); // 2% of 16,500
      expect(htg.advancesDeducted).toBe(2000);
      expect(htg.netPayEstimate).toBe(13180); // 16,500 - 990 - 330 - 2000
      expect(htg.approvedExpensesReimbursement).toBe(1200);
      expect(htg.postedExpensesReimbursement).toBe(800);
      expect(htg.totalWithApprovedExpenses).toBe(14380);

      const usd = result.byCurrency.USD!;
      expect(usd.baseSalary).toBe(0); // primary salary is HTG
      expect(usd.attributedSalesTotal).toBe(500);
      expect(usd.commissionsEarned).toBe(50);
    });

    it("computes ONA-only and OFATMA-only independently and matches across TaxPolicyEngine, resolveTaxRatesForDate, and WorkspacePayrollSimulator", () => {
      const onaOnlySettings = {
        payroll: { enable_social_taxes: true },
        payroll_policies: {
          frequency: "MONTHLY",
          effectiveFrom: "2026-12-01",
          socialContributions: {
            cnssOna: { enabled: true, employeeRate: 0.06, employerRate: 0.06 },
            ofatmaCns: { enabled: false, employeeRate: 0.02, employerRate: 0.02 }
          }
        }
      };

      const ratesOnaOnly = resolveTaxRatesForDate(onaOnlySettings as any, "2026-12-10");
      expect(ratesOnaOnly.onaEnabled).toBe(true);
      expect(ratesOnaOnly.ofatmaEnabled).toBe(false);

      const dualOnaOnly = TaxPolicyEngine.calculateDualSideContributions(10000, onaOnlySettings);
      expect(dualOnaOnly.onaEmployee).toBe(600);
      expect(dualOnaOnly.onaEmployer).toBe(600);
      expect(dualOnaOnly.ofatmaEmployee).toBe(0);
      expect(dualOnaOnly.ofatmaEmployer).toBe(0);

      const simOnaOnly = WorkspacePayrollSimulator.simulate({
        employee: { ...baseEmployee, baseSalary: 10000, paymentModel: "FIXED", payRegime: "fixe" },
        transactions: [],
        referenceDate: "2026-12-10",
        businessSettings: onaOnlySettings
      });
      expect(simOnaOnly.byCurrency.HTG?.statutoryDeductions.onaEnabled).toBe(true);
      expect(simOnaOnly.byCurrency.HTG?.statutoryDeductions.ofatmaEnabled).toBe(false);
      expect(simOnaOnly.byCurrency.HTG?.statutoryDeductions.onaEmployee).toBe(600);
      expect(simOnaOnly.byCurrency.HTG?.statutoryDeductions.ofatmaEmployee).toBe(0);

      const ofatmaOnlySettings = {
        payroll: { enable_social_taxes: true },
        payroll_policies: {
          frequency: "MONTHLY",
          effectiveFrom: "2026-12-01",
          socialContributions: {
            cnssOna: { enabled: false, employeeRate: 0.06, employerRate: 0.06 },
            ofatmaCns: { enabled: true, employeeRate: 0.02, employerRate: 0.03 }
          }
        }
      };

      const dualOfatmaOnly = TaxPolicyEngine.calculateDualSideContributions(10000, ofatmaOnlySettings);
      expect(dualOfatmaOnly.onaEmployee).toBe(0);
      expect(dualOfatmaOnly.onaEmployer).toBe(0);
      expect(dualOfatmaOnly.ofatmaEmployee).toBe(200);
      expect(dualOfatmaOnly.ofatmaEmployer).toBe(300);

      const simOfatmaOnly = WorkspacePayrollSimulator.simulate({
        employee: { ...baseEmployee, baseSalary: 10000, paymentModel: "FIXED", payRegime: "fixe" },
        transactions: [],
        referenceDate: "2026-12-10",
        businessSettings: ofatmaOnlySettings
      });
      expect(simOfatmaOnly.byCurrency.HTG?.statutoryDeductions.onaEnabled).toBe(false);
      expect(simOfatmaOnly.byCurrency.HTG?.statutoryDeductions.ofatmaEnabled).toBe(true);
      expect(simOfatmaOnly.byCurrency.HTG?.statutoryDeductions.onaEmployee).toBe(0);
      expect(simOfatmaOnly.byCurrency.HTG?.statutoryDeductions.ofatmaEmployee).toBe(200);
      expect(simOfatmaOnly.byCurrency.HTG?.statutoryDeductions.ofatmaEmployer).toBe(300);
    });

    it("honors closed payroll state (PAIE_CLOTUREE) and blocks retroactive tax policy updates touching closed cycles", async () => {
      const closedCycle: PayrollCycle = {
        id: "cyc_closed_dec1",
        business_id: "biz_ws_1",
        period_start: "2026-12-01",
        period_end: "2026-12-15",
        startDate: "2026-12-01",
        endDate: "2026-12-15",
        frequency: "BIWEEKLY",
        status: "SEALED"
      } as any;

      const sealedRecord: PayrollRecord = {
        id: "pr_sealed_1",
        business_id: "biz_ws_1",
        cycleId: "cyc_closed_dec1",
        employeeId: "emp_sim_1",
        status: "PAID",
        currency: "HTG",
        baseSalary: 15000,
        salesHtg: 20000,
        commissions: 2000,
        grossSalary: 17000,
        cnss_employee_cents: 102000,
        cns_employee_cents: 34000,
        cnss_employer_cents: 102000,
        cns_employer_cents: 34000,
        advancesDeducted: 1500,
        netPaid: 14140
      } as any;

      const simClosed = WorkspacePayrollSimulator.simulate({
        employee: baseEmployee,
        payrollCycles: [closedCycle],
        payrollRecords: [sealedRecord],
        selectedCycleId: "cyc_closed_dec1",
        transactions: [],
        referenceDate: "2026-12-14"
      });
      expect(simClosed.state).toBe("PAIE_CLOTUREE");
      expect(simClosed.byCurrency.HTG?.grossPay).toBe(17000);
      expect(simClosed.byCurrency.HTG?.netPayEstimate).toBe(14140);
      expect(simClosed.byCurrency.HTG?.statutoryDeductions.onaEmployee).toBe(1020);
      expect(simClosed.byCurrency.HTG?.statutoryDeductions.ofatmaEmployee).toBe(340);

      // Test backend tax governance immutability guard
      const db = createWorkspaceFirestoreMock();
      seedBaseTenant(db);
      db._seed("payroll_cycles/cyc_closed_dec1", closedCycle);

      const ownerActor = makeActor({
        uid: "uid_owner",
        email: "owner@finops.test",
        role: "OWNER"
      });

      // Retroactive effectiveFrom <= 2026-12-15 must fail!
      await expect(
        WorkspaceOperationsAdminService.updatePayrollTaxGovernance({
          adminDb: db,
          actor: ownerActor,
          idempotencyKey: "idem_tax_retro",
          body: {
            masterEnabled: true,
            onaEnabled: true,
            ofatmaEnabled: false,
            onaEmployeeRate: 6,
            onaEmployerRate: 6,
            ofatmaEmployeeRate: 2,
            ofatmaEmployerRate: 2,
            effectiveFrom: "2026-12-10",
            reason: "Tentative rétroactive"
          }
        })
      ).rejects.toMatchObject({ code: "CLOSED_PAYROLL_HISTORY_IMMUTABLE" });

      // Prospective effectiveFrom > 2026-12-15 succeeds and versions payrollPolicies cleanly
      const v1 = await WorkspaceOperationsAdminService.updatePayrollTaxGovernance({
        adminDb: db,
        actor: ownerActor,
        idempotencyKey: "idem_tax_v1",
        body: {
          masterEnabled: true,
          onaEnabled: true,
          ofatmaEnabled: false,
          onaEmployeeRate: 6,
          onaEmployerRate: 6,
          ofatmaEmployeeRate: 2,
          ofatmaEmployerRate: 2,
          effectiveFrom: "2026-12-16",
          reason: "Activation ONA seule"
        }
      });
      expect(v1.currentPolicy.onaEnabled).toBe(true);
      expect(v1.currentPolicy.ofatmaEnabled).toBe(false);
      expect(v1.history).toHaveLength(1);
      expect(v1.history[0].status).toBe("ACTIVE");

      const v2 = await WorkspaceOperationsAdminService.updatePayrollTaxGovernance({
        adminDb: db,
        actor: ownerActor,
        idempotencyKey: "idem_tax_v2",
        body: {
          masterEnabled: true,
          onaEnabled: true,
          ofatmaEnabled: true,
          onaEmployeeRate: 6,
          onaEmployerRate: 6,
          ofatmaEmployeeRate: 2,
          ofatmaEmployerRate: 3,
          effectiveFrom: "2027-01-01",
          reason: "Activation ONA + OFATMA 2027"
        }
      });
      expect(v2.currentPolicy.version).toBe(2);
      expect(v2.currentPolicy.ofatmaEnabled).toBe(true);
      expect(v2.currentPolicy.ofatmaEmployerRate).toBe(0.03);
      expect(v2.history).toHaveLength(2);
      expect(v2.history.find((h) => h.version === 2)?.status).toBe("ACTIVE");
      expect(v2.history.find((h) => h.version === 1)?.status).toBe("SUPERSEDED");
    });
  });
});
