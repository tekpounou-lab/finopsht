import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { WorkspaceOperationsAdminService } from "../../../domains/workspace/WorkspaceOperationsAdminService";
import { BackendAuthorizationService } from "../../../domains/accounting/security/BackendAuthorizationService";
import { WorkspacePayrollSimulator } from "../../../services/payroll/WorkspacePayrollSimulator";
import { PayrollService } from "../../../services/payroll/PayrollService";
import { PayrollPolicyResolver } from "../../../services/payroll/PayrollPolicyResolver";
import { BusinessAdministrationRepository } from "../../../repositories/BusinessAdministrationRepository";
import { ForensicLogRepository } from "../../../repositories/ForensicLogRepository";
import { resolveTaxRatesForDate } from "../../../components/payroll/services/PayrollCalculationEngine";
import { STATUTORY_TAX_RATES } from "../../../constants/finance";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { Employee, EmployeeContract, LedgerTransaction, PayrollCycle } from "../../../types";

const TEST_HMAC_SECRET_V2 = "test_gate10_hmac_secret_v2_32_chars_min_654321";

function createGate10FirestoreMock() {
  const store = new Map<string, Record<string, any>>();
  const queryTrace: Array<{
    collection: string;
    filters: Array<{ field: string; op: string; val: any }>;
    orders: Array<{ field: string; dir: "asc" | "desc" }>;
    limitCount?: number;
  }> = [];

  const makeDocRef = (docPath: string): any => ({
    __isDocRef: true,
    path: docPath,
    id: docPath.split("/").pop()!,
    collection: (subCol: string) => makeCollectionRef(`${docPath}/${subCol}`),
    async get() {
      const data = store.get(docPath);
      return {
        id: docPath.split("/").pop()!,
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
    queryTrace.push({
      collection: basePath,
      filters: [...filters],
      orders: [...orders],
      limitCount
    });
    const prefix = `${basePath}/`;
    const docs: any[] = [];
    for (const [docPath, data] of store.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes("/")) continue;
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
            return executeQuery(target.basePath, target.filters || [], target.orders || [], target.limitCount);
          }
          const docPath = target.path;
          const data = stagedWrites.has(docPath) ? stagedWrites.get(docPath) : store.get(docPath);
          return {
            id: docPath.split("/").pop()!,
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
    _seed(docPath: string, data: Record<string, any>) {
      store.set(docPath, structuredClone(data));
    },
    _store: store,
    _queryTrace: queryTrace
  };
}

function makeActor(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    uid: "uid_emp_1",
    email: "emp1@finops.test",
    emailVerified: true,
    role: "EMPLOYEE",
    business_id: "biz_g10",
    isSuperAdmin: false,
    branch_id: "br_main",
    ...overrides
  };
}

function seedTenant(db: ReturnType<typeof createGate10FirestoreMock>) {
  db._seed("business_settings/biz_g10", {
    business_id: "biz_g10",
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
    business_id: "biz_g10",
    fullName: "Owner",
    email: "owner@finops.test"
  });
  db._seed("users/uid_mgr_main", {
    id: "uid_mgr_main",
    role: "MANAGER",
    business_id: "biz_g10",
    branchId: "br_main",
    fullName: "Manager Main",
    email: "mgr.main@finops.test"
  });
  db._seed("users/uid_mgr_global", {
    id: "uid_mgr_global",
    role: "MANAGER",
    business_id: "biz_g10",
    fullName: "Manager Global",
    email: "mgr.global@finops.test"
  });
  db._seed("users/uid_emp_main", {
    id: "uid_emp_main",
    role: "EMPLOYEE",
    business_id: "biz_g10",
    branchId: "br_main",
    operational_profile: "polyvalent",
    fullName: "Employé Main",
    email: "emp.main@finops.test"
  });
  db._seed("employees/emp_main", {
    id: "emp_main",
    firebase_uid: "uid_emp_main",
    business_id: "biz_g10",
    branchId: "br_main",
    role: "EMPLOYEE",
    operational_profile: "polyvalent",
    fullName: "Employé Main",
    email: "emp.main@finops.test",
    commission_rate: 0.05
  });
  db._seed("users/uid_emp_north", {
    id: "uid_emp_north",
    role: "EMPLOYEE",
    business_id: "biz_g10",
    branchId: "br_north",
    operational_profile: "polyvalent",
    fullName: "Employé North",
    email: "emp.north@finops.test"
  });
  db._seed("employees/emp_north", {
    id: "emp_north",
    firebase_uid: "uid_emp_north",
    business_id: "biz_g10",
    branchId: "br_north",
    role: "EMPLOYEE",
    operational_profile: "polyvalent",
    fullName: "Employé North",
    email: "emp.north@finops.test"
  });
}

describe("FINOPS Gate 10 — P0/P1/P2 Security & Payroll Integrity Remediation", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
  });

  afterEach(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = TEST_HMAC_SECRET_V2;
    vi.restoreAllMocks();
  });

  // =========================================================================
  // PHASE 1 — FIRESTORE RULES & INDEXES HARDENING
  // =========================================================================
  describe("Phase 1: Firestore Security Rules & Composite Indexes", () => {
    it("enforces strict tenant/owner/self-only rules on all 10 Gate 10 collections + payrollPolicies + governed settings", () => {
      const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");

      // Required helper functions
      expect(rules).toContain("function isTenantAuditor(bizId)");
      expect(rules).toContain("function isTenantPayrollOrHrReader(bizId)");
      expect(rules).toContain("function isSelfEmployeeRecord(data)");

      // Required collections hardened
      for (const col of [
        "ledger_transactions",
        "employees",
        "employee_contracts",
        "payroll_records",
        "payrolls",
        "payslips",
        "payroll_cycles",
        "salary_advances",
        "payroll_bonuses",
        "payroll_deductions",
        "businesses/{businessId}/payrollPolicies",
        "businesses/{businessId}/settings/workspace_controls",
        "businesses/{businessId}/settings/tax_config",
        "businesses/{businessId}/settings/payroll_policies",
        "payroll_policies"
      ]) {
        expect(rules).toContain(`match /${col}`);
      }

      // EMPLOYEE cannot modify contracts, payslips, payroll cycles, or governed settings directly via client SDK
      const extractMatchBlock = (collectionPath: string) => {
        const marker = `match /${collectionPath}`;
        const idx = rules.indexOf(marker);
        expect(idx).toBeGreaterThan(-1);
        return rules.slice(idx, idx + 1200);
      };

      // EMPLOYEE cannot create/update/delete contracts or payroll cycle docs via client SDK
      const contractsBlock = extractMatchBlock("employee_contracts/");
      expect(contractsBlock).toContain("allow create:");
      expect(contractsBlock).toContain("isTenantAdminOrManager");
      expect(contractsBlock).not.toContain("isSelfEmployeeRecord(request.resource.data)");

      const cyclesBlock = extractMatchBlock("payroll_cycles/");
      expect(cyclesBlock).toContain("isTenantPayrollOrHrReader");
      expect(cyclesBlock).toContain("canCreatePayrollCycle(request.resource.data)");
      expect(cyclesBlock).toContain("canUpdatePayrollCycle(resource.data, request.resource.data)");

      const payrollRecordsBlock = extractMatchBlock("payroll_records/");
      expect(payrollRecordsBlock).toContain("isTenantPayrollOrHrReader");
      expect(payrollRecordsBlock).toContain("isSelfEmployeeRecord(resource.data)");
      expect(payrollRecordsBlock).not.toContain("isSelfEmployeeRecord(request.resource.data)");

      const payrollsBlock = extractMatchBlock("payrolls/");
      expect(payrollsBlock).toContain("isTenantPayrollOrHrReader");
      expect(payrollsBlock).toContain("isSelfEmployeeRecord(resource.data)");
      expect(payrollsBlock).not.toContain("isSelfEmployeeRecord(request.resource.data)");

      expect(extractMatchBlock("payslips/")).toContain("allow create, update, delete: if false");
      expect(extractMatchBlock("salary_advances/")).toContain("isTenantPayrollOrHrReader");
      expect(extractMatchBlock("payroll_bonuses/")).toContain("isTenantPayrollOrHrReader");
      expect(extractMatchBlock("payroll_deductions/")).toContain("isTenantPayrollOrHrReader");
      expect(extractMatchBlock("businesses/{businessId}/payrollPolicies/")).toContain("allow create, update, delete: if false");
      expect(extractMatchBlock("businesses/{businessId}/settings/workspace_controls")).toContain("allow create, update, delete: if false");
      expect(extractMatchBlock("businesses/{businessId}/settings/tax_config")).toContain("allow create, update, delete: if false");
      expect(extractMatchBlock("businesses/{businessId}/settings/payroll_policies")).toContain("allow create, update, delete: if false");

      // Auditor must NOT have client write privileges
      const ledgerBlock = extractMatchBlock("ledger_transactions/");
      expect(ledgerBlock).toContain("isTenantAuditor(getBusinessId(resource.data))");
      expect(ledgerBlock).toContain("allow create, update, delete: if false");
    });

    it("declares composite indexes required for bounded workspace ledger_transactions and expense_claims queries", () => {
      const raw = fs.readFileSync(path.resolve(process.cwd(), "firestore.indexes.json"), "utf8");
      const parsed = JSON.parse(raw);
      const hasIndex = (group: string, fields: string[]) =>
        parsed.indexes.some(
          (idx: any) =>
            idx.collectionGroup === group &&
            fields.every((f, i) => idx.fields[i]?.fieldPath === f)
        );

      expect(hasIndex("expense_claims", ["business_id", "employeeUid", "createdAt"])).toBe(true);
      expect(hasIndex("ledger_transactions", ["business_id", "employeeId", "date"])).toBe(true);
      expect(hasIndex("ledger_transactions", ["business_id", "employee_id", "date"])).toBe(true);
      expect(hasIndex("ledger_transactions", ["business_id", "employeeUid", "date"])).toBe(true);
      expect(hasIndex("ledger_transactions", ["business_id", "createdBy", "date"])).toBe(true);
      expect(hasIndex("ledger_transactions", ["business_id", "employeeEmail", "date"])).toBe(true);
    });
  });

  // =========================================================================
  // PHASE 2 — ONA / OFATMA HISTORICAL CONSISTENCY & CLOSED RECORD GUARD
  // =========================================================================
  describe("Phase 2: ONA/OFATMA Unified Schema, 3% Employer Default & Closed Record Guard", () => {
    it("uses 0.03 OFATMA employer default, keeps masterEnabled independent, and writes unified cnss/cns + ona/ofatma history", async () => {
      expect(STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT).toBe(0.03);

      const db = createGate10FirestoreMock();
      seedTenant(db);
      const ownerActor = makeActor({ uid: "uid_owner", role: "OWNER", branch_id: undefined });

      const res = await WorkspaceOperationsAdminService.updatePayrollTaxGovernance({
        adminDb: db,
        actor: ownerActor,
        idempotencyKey: "idem_g10_tax_1",
        body: {
          masterEnabled: true,
          onaEnabled: false,
          ofatmaEnabled: false,
          onaEmployeeRate: 6,
          onaEmployerRate: 6,
          ofatmaEmployeeRate: 2,
          // ofatmaEmployerRate omitted -> MUST default to 3% (0.03), NOT 2%
          effectiveFrom: "2027-02-01",
          reason: "Test default OFATMA 3% + master indépendant"
        }
      });

      expect(res.currentPolicy.ofatmaEmployerRate).toBe(0.03);
      expect(res.currentPolicy.masterEnabled).toBe(true);
      expect(res.currentPolicy.onaEnabled).toBe(false);
      expect(res.currentPolicy.ofatmaEnabled).toBe(false);

      const bizSettings = db._store.get("business_settings/biz_g10")!;
      // Master flag remains true independently of ONA/OFATMA sub-toggles
      expect(bizSettings.payroll.enable_social_taxes).toBe(true);
      expect(bizSettings.payroll_policies.socialContributions.enabled).toBe(true);
      expect(bizSettings.payroll_policies.socialContributions.ofatmaCns.employerRate).toBe(0.03);

      // Unified schema present in both businesses/{bizId}/payrollPolicies and tax_config.history
      const policyKey = Array.from(db._store.keys()).find((k) =>
        k.startsWith("businesses/biz_g10/payrollPolicies/pol_1_")
      );
      expect(policyKey).toBeDefined();
      const policyDoc = db._store.get(policyKey!)!;
      expect(policyDoc.cnssRateEmployee).toBe(0.06);
      expect(policyDoc.cnssRateEmployer).toBe(0.06);
      expect(policyDoc.cnsRateEmployee).toBe(0.02);
      expect(policyDoc.cnsRateEmployer).toBe(0.03);
      expect(policyDoc.survivalFloorHTG).toBe(15000);
      expect(policyDoc.onaEnabled).toBe(false);
      expect(policyDoc.ofatmaEnabled).toBe(false);

      const histEntry = bizSettings.tax_config.history[0];
      expect(histEntry.cnsRateEmployer).toBe(0.03);
      expect(histEntry.ofatmaEmployerRate).toBe(0.03);
      expect(histEntry.masterEnabled).toBe(true);

      // resolveTaxRatesForDate on tax_config returns finite numbers without undefined or NaN
      const resolved = resolveTaxRatesForDate(bizSettings.tax_config, "2027-02-15");
      expect(resolved.onaEnabled).toBe(false);
      expect(resolved.ofatmaEnabled).toBe(false);
      expect(Number.isFinite(resolved.cnssRateEmployee)).toBe(true);
      expect(Number.isFinite(resolved.cnssRateEmployer)).toBe(true);
      expect(Number.isFinite(resolved.cnsRateEmployee)).toBe(true);
      expect(Number.isFinite(resolved.cnsRateEmployer)).toBe(true);
      expect(resolved.cnssRateEmployee).toBe(0);
      expect(resolved.cnsRateEmployer).toBe(0);
    });

    it("propagates payrollTaxHistory to WorkspacePayrollSimulator and blocks retroactive updates touching closed payroll_records", async () => {
      const db = createGate10FirestoreMock();
      seedTenant(db);
      // Seed a closed payroll_record (even WITHOUT a matching payroll_cycles doc)
      db._seed("payroll_records/pr_closed_only", {
        id: "pr_closed_only",
        business_id: "biz_g10",
        employeeId: "emp_main",
        status: "PAID",
        period_start: "2026-12-01",
        period_end: "2026-12-15",
        grossSalary: 20000
      });

      const ownerActor = makeActor({ uid: "uid_owner", role: "OWNER", branch_id: undefined });
      await expect(
        WorkspaceOperationsAdminService.updatePayrollTaxGovernance({
          adminDb: db,
          actor: ownerActor,
          idempotencyKey: "idem_g10_retro_rec",
          body: {
            masterEnabled: true,
            onaEnabled: true,
            ofatmaEnabled: true,
            onaEmployeeRate: 6,
            onaEmployerRate: 6,
            ofatmaEmployeeRate: 2,
            ofatmaEmployerRate: 3,
            effectiveFrom: "2026-12-10",
            reason: "Tentative rétroactive sur payroll_records"
          }
        })
      ).rejects.toMatchObject({ code: "CLOSED_PAYROLL_HISTORY_IMMUTABLE" });

      // Simulator applies historical period policy from payrollTaxHistory based on cycle startDate
      const openCycle: PayrollCycle = {
        id: "cyc_jan_2027",
        business_id: "biz_g10",
        startDate: "2027-01-01",
        endDate: "2027-01-15",
        period_start: "2027-01-01",
        period_end: "2027-01-15",
        frequency: "BIWEEKLY",
        status: "OPEN"
      } as any;

      const sim = WorkspacePayrollSimulator.simulate({
        employee: {
          id: "emp_main",
          business_id: "biz_g10",
          name: "Employé Main",
          role: "EMPLOYEE",
          baseSalary: 20000,
          paymentModel: "FIXED",
          payRegime: "fixe",
          isActive: true,
          status: "ACTIVE"
        } as any,
        payrollCycles: [openCycle],
        selectedCycleId: "cyc_jan_2027",
        transactions: [],
        payrollTaxHistory: [
          {
            id: "v1",
            version: 1,
            effectiveFrom: "2026-12-01",
            effectiveTo: "2026-12-31",
            masterEnabled: true,
            onaEnabled: true,
            ofatmaEnabled: true,
            onaEmployeeRate: 0.06,
            onaEmployerRate: 0.06,
            ofatmaEmployeeRate: 0.02,
            ofatmaEmployerRate: 0.03
          },
          {
            id: "v2",
            version: 2,
            effectiveFrom: "2027-01-01",
            masterEnabled: true,
            onaEnabled: true,
            ofatmaEnabled: false,
            onaEmployeeRate: 0.06,
            onaEmployerRate: 0.06,
            ofatmaEmployeeRate: 0.02,
            ofatmaEmployerRate: 0.03
          }
        ],
        businessSettings: {
          payroll_policies: {
            frequency: "BIWEEKLY",
            socialContributions: {
              cnssOna: { enabled: true, employeeRate: 0.06, employerRate: 0.06 },
              ofatmaCns: { enabled: true, employeeRate: 0.02, employerRate: 0.03 }
            }
          }
        }
      });

      expect(sim.byCurrency.HTG?.statutoryDeductions.onaEnabled).toBe(true);
      expect(sim.byCurrency.HTG?.statutoryDeductions.ofatmaEnabled).toBe(false);
      expect(sim.byCurrency.HTG?.statutoryDeductions.onaEmployee).toBe(600); // 6% of 10,000 biweekly
      expect(sim.byCurrency.HTG?.statutoryDeductions.ofatmaEmployee).toBe(0);
    });
  });

  // =========================================================================
  // PHASE 3 — RBAC & BRANCH SCOPE
  // =========================================================================
  describe("Phase 3: Branch Scope Isolation & Zero Silent 'main' Fallback", () => {
    it("blocks branch-scoped MANAGER from GLOBAL, foreign BRANCH, and foreign EMPLOYEE settings, while allowing own BRANCH and company-wide MANAGER", async () => {
      const db = createGate10FirestoreMock();
      seedTenant(db);

      const branchMgr = makeActor({
        uid: "uid_mgr_main",
        email: "mgr.main@finops.test",
        role: "MANAGER",
        branch_id: "br_main"
      });
      const globalMgr = makeActor({
        uid: "uid_mgr_global",
        email: "mgr.global@finops.test",
        role: "MANAGER",
        branch_id: undefined
      });

      // BackendAuthorizationService enforces WORKSPACE_SETTINGS_WRITE branch scope directly
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: branchMgr,
          operation: "WORKSPACE_SETTINGS_WRITE",
          targetBusinessId: "biz_g10"
        })
      ).toThrow();
      expect(() =>
        BackendAuthorizationService.authorize({
          actor: globalMgr,
          operation: "WORKSPACE_SETTINGS_WRITE",
          targetBusinessId: "biz_g10"
        })
      ).not.toThrow();

      // Foreign branch blocked
      await expect(
        WorkspaceOperationsAdminService.updateWorkspaceSettings({
          adminDb: db,
          actor: branchMgr,
          idempotencyKey: "idem_g10_mgr_foreign_br",
          body: { scope: "BRANCH", targetId: "br_north", sales_enabled: false }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });

      // Foreign employee blocked
      await expect(
        WorkspaceOperationsAdminService.updateWorkspaceSettings({
          adminDb: db,
          actor: branchMgr,
          idempotencyKey: "idem_g10_mgr_foreign_emp",
          body: { scope: "EMPLOYEE", targetId: "emp_north", sales_enabled: false }
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN_BRANCH_ACCESS" });

      // Own branch allowed
      const ownBranchRes = await WorkspaceOperationsAdminService.updateWorkspaceSettings({
        adminDb: db,
        actor: branchMgr,
        idempotencyKey: "idem_g10_mgr_own_br",
        body: { scope: "BRANCH", targetId: "br_main", services_enabled: false, reason: "Scope branche" }
      });
      expect(ownBranchRes.settings.branchOverrides["br_main"].services_enabled).toBe(false);

      // Own-branch employee allowed
      const ownEmpRes = await WorkspaceOperationsAdminService.updateWorkspaceSettings({
        adminDb: db,
        actor: branchMgr,
        idempotencyKey: "idem_g10_mgr_own_emp",
        body: { scope: "EMPLOYEE", targetId: "emp_main", services_enabled: true, reason: "Exception locale" }
      });
      expect(ownEmpRes.settings.employeeOverrides["emp_main"].services_enabled).toBe(true);
    });

    it("rejects employee commercial transactions missing explicit branchId with MISSING_BRANCH_SCOPE", async () => {
      const db = createGate10FirestoreMock();
      seedTenant(db);
      db._seed("users/uid_emp_nobranch", {
        id: "uid_emp_nobranch",
        role: "EMPLOYEE",
        business_id: "biz_g10",
        operational_profile: "vendeur",
        fullName: "No Branch User",
        email: "nobranch@finops.test"
      });
      db._seed("employees/emp_nobranch", {
        id: "emp_nobranch",
        firebase_uid: "uid_emp_nobranch",
        business_id: "biz_g10",
        role: "EMPLOYEE",
        operational_profile: "vendeur",
        fullName: "No Branch Emp",
        email: "nobranch@finops.test"
      });

      const noBranchActor = makeActor({
        uid: "uid_emp_nobranch",
        email: "nobranch@finops.test",
        role: "EMPLOYEE",
        branch_id: undefined
      });

      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: noBranchActor,
          idempotencyKey: "idem_g10_nobranch",
          body: {
            transactionKind: "SALE",
            amount: 500,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "Vente sans succursale",
            accountingDate: "2026-12-10"
          }
        })
      ).rejects.toMatchObject({ code: "MISSING_BRANCH_SCOPE" });
    });
  });

  // =========================================================================
  // PHASE 4 — MANDATORY IDEMPOTENCY
  // =========================================================================
  describe("Phase 4: Explicit Mandatory Idempotency Keys Across Workspace & Tax Mutations", () => {
    it("throws MISSING_IDEMPOTENCY_KEY when idempotencyKey is missing or whitespace on every write operation", async () => {
      const db = createGate10FirestoreMock();
      seedTenant(db);
      const empActor = makeActor({ uid: "uid_emp_main", email: "emp.main@finops.test", role: "EMPLOYEE" });
      const ownerActor = makeActor({ uid: "uid_owner", email: "owner@finops.test", role: "OWNER", branch_id: undefined });

      await expect(
        WorkspaceOperationsAdminService.createWorkspaceCommercialTransaction({
          adminDb: db,
          actor: empActor,
          idempotencyKey: "   ",
          body: {
            transactionKind: "SALE",
            amount: 1000,
            currency: "HTG",
            paymentMethod: "CASH",
            description: "No idem"
          }
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

      await expect(
        WorkspaceOperationsAdminService.createExpenseClaim({
          adminDb: db,
          actor: empActor,
          idempotencyKey: "",
          body: { amount: 500, currency: "HTG", description: "No idem", expenseDate: "2026-12-10" }
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

      await expect(
        WorkspaceOperationsAdminService.submitExpenseClaim({
          adminDb: db,
          actor: empActor,
          claimId: "cl_1",
          idempotencyKey: undefined
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

      await expect(
        WorkspaceOperationsAdminService.decideExpenseClaim({
          adminDb: db,
          actor: ownerActor,
          claimId: "cl_1",
          idempotencyKey: "",
          body: { decision: "APPROVED" }
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

      await expect(
        WorkspaceOperationsAdminService.postExpenseClaimToLedger({
          adminDb: db,
          actor: ownerActor,
          claimId: "cl_1",
          idempotencyKey: "",
          body: { settlementMode: "PAYABLE" }
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

      await expect(
        WorkspaceOperationsAdminService.updateWorkspaceSettings({
          adminDb: db,
          actor: ownerActor,
          idempotencyKey: "",
          body: { scope: "GLOBAL", sales_enabled: true }
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

      await expect(
        WorkspaceOperationsAdminService.updatePayrollTaxGovernance({
          adminDb: db,
          actor: ownerActor,
          idempotencyKey: "",
          body: {
            masterEnabled: true,
            onaEnabled: true,
            ofatmaEnabled: true,
            onaEmployeeRate: 6,
            onaEmployerRate: 6,
            ofatmaEmployeeRate: 2,
            ofatmaEmployerRate: 3,
            effectiveFrom: "2027-03-01"
          }
        })
      ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });
    });
  });

  // =========================================================================
  // PHASE 5 — PAYROLL SERVICE & WORKSPACE SIMULATOR ALIGNMENT
  // =========================================================================
  describe("Phase 5: PayrollService vs WorkspacePayrollSimulator Mathematical Alignment", () => {
    it("aligns PayrollService.processPayrollCycle with WorkspacePayrollSimulator (HTG/USD separation, historical commission rates, CANCELED/DRAFT exclusion, stored ONA/OFATMA metadata)", async () => {
      vi.spyOn(PayrollPolicyResolver, "resolveEffectivePolicy").mockResolvedValue(null as any);
      vi.spyOn(BusinessAdministrationRepository, "getPayrollPolicies").mockResolvedValue({
        frequency: "BIWEEKLY",
        requireAttendanceForPayroll: false,
        enableSurvivalFloor: false,
        enableTaxes: true,
        onaEnabled: true,
        ofatmaEnabled: false,
        onaEmployeeRate: 0.06,
        onaEmployerRate: 0.06,
        ofatmaEmployeeRate: 0.02,
        ofatmaEmployerRate: 0.03
      } as any);
      vi.spyOn(BusinessAdministrationRepository, "getTaxConfiguration").mockResolvedValue(undefined as any);
      vi.spyOn(ForensicLogRepository, "createAndSignLog").mockResolvedValue({ id: "fl_1", signature: "sig_1" } as any);
      vi.spyOn(ForensicLogRepository, "writeForensicLog").mockResolvedValue(undefined as any);

      const emp: Employee = {
        id: "emp_align_1",
        firebase_uid: "uid_align_1",
        name: "Marc Align",
        email: "align@finops.test",
        role: "EMPLOYEE",
        position: "Vendeur",
        departmentId: "dept_sales",
        branchId: "br_main",
        hireDate: "2025-01-01",
        status: "ACTIVE",
        isActive: true,
        baseSalary: 30000,
        paymentModel: "HYBRID",
        payRegime: "hybrid",
        commission_rate: 0.1,
        historical_commission_rates: [
          { rate: 5, effective_from: "2026-01-01", effective_to: "2026-12-09" },
          { rate: 10, effective_from: "2026-12-10", effective_to: "2099-12-31" }
        ],
        business_id: "biz_g10",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2026-12-10T00:00:00Z"
      } as any;

      const contract: EmployeeContract = {
        id: "con_align_1",
        business_id: "biz_g10",
        employeeId: "emp_align_1",
        status: "ACTIVE",
        payRegime: "HYBRID",
        salaryBaseHtg: 30000,
        commissionRate: 10,
        paymentFrequency: "BIWEEKLY"
      } as any;

      const cycle: PayrollCycle = {
        id: "cyc_align_dec1",
        business_id: "biz_g10",
        cycleName: "Décembre Quinzaine 1",
        startDate: "2026-12-01",
        endDate: "2026-12-15",
        frequency: "BIWEEKLY",
        currency: "HTG",
        status: "DRAFT",
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z"
      } as any;

      const transactions: LedgerTransaction[] = [
        {
          id: "tx_htg_1",
          business_id: "biz_g10",
          employeeId: "emp_align_1",
          type: "INCOME",
          category: "SALES",
          amount: 10000,
          currency: "HTG",
          date: "2026-12-05",
          status: "POSTED",
          description: "Vente 5%"
        } as any,
        {
          id: "tx_htg_2",
          business_id: "biz_g10",
          employeeId: "emp_align_1",
          type: "INCOME",
          category: "SERVICE",
          amount: 10000,
          currency: "HTG",
          date: "2026-12-12",
          status: "POSTED",
          description: "Service 10%"
        } as any,
        // CANCELED & DRAFT must be ignored
        {
          id: "tx_canceled",
          business_id: "biz_g10",
          employeeId: "emp_align_1",
          type: "INCOME",
          category: "SALES",
          amount: 40000,
          currency: "HTG",
          date: "2026-12-12",
          status: "CANCELED",
          description: "Vente CANCELED"
        } as any,
        {
          id: "tx_draft",
          business_id: "biz_g10",
          employeeId: "emp_align_1",
          type: "INCOME",
          category: "SALES",
          amount: 20000,
          currency: "HTG",
          date: "2026-12-12",
          status: "DRAFT",
          description: "Vente DRAFT"
        } as any,
        // USD sale MUST NOT contaminate HTG payroll cycle
        {
          id: "tx_usd",
          business_id: "biz_g10",
          employeeId: "emp_align_1",
          type: "INCOME",
          category: "SALES",
          amount: 500,
          currency: "USD",
          date: "2026-12-12",
          status: "POSTED",
          description: "Vente USD séparée"
        } as any
      ];

      const records = await PayrollService.processPayrollCycle(cycle, [emp], "biz_g10", {
        ledgerTransactions: transactions,
        employeeContracts: [contract],
        payrollBonuses: [],
        payrollDeductions: [],
        salaryAdvances: [],
        attendanceRecords: [],
        onAddRecords: vi.fn(),
        onUpdateCycle: vi.fn(),
        onAddEvent: vi.fn(),
        onAddForensicLog: vi.fn()
      });

      expect(records).toHaveLength(1);
      const rec = records[0] as any;

      // Simulator for the exact same data
      const sim = WorkspacePayrollSimulator.simulate({
        employee: emp,
        contract,
        transactions,
        payrollCycles: [cycle],
        selectedCycleId: cycle.id,
        referenceDate: "2026-12-12",
        businessSettings: {
          payroll_policies: {
            frequency: "BIWEEKLY",
            socialContributions: {
              cnssOna: { enabled: true, employeeRate: 0.06, employerRate: 0.06 },
              ofatmaCns: { enabled: false, employeeRate: 0.02, employerRate: 0.03 }
            }
          }
        }
      });

      const htgSim = sim.byCurrency.HTG!;
      expect(rec.salesHtg).toBe(20000);
      expect(rec.salesHtg).toBe(htgSim.attributedSalesTotal);
      expect(rec.commissions).toBe(1500); // 5% * 10000 + 10% * 10000
      expect(rec.commissions).toBe(htgSim.commissionsEarned);
      expect(rec.grossSalary).toBe(htgSim.grossPay); // 15000 + 1500 = 16500
      expect(rec.cnssDeduction).toBe(htgSim.statutoryDeductions.onaEmployee); // 990
      expect(rec.cnsDeduction).toBe(0); // ofatmaEnabled = false
      expect(rec.onaEnabled).toBe(true);
      expect(rec.ofatmaEnabled).toBe(false);
      expect(rec.netPaid).toBe(htgSim.netPayEstimate); // 16500 - 990 = 15510
    });
  });

  // =========================================================================
  // PHASE 6 & 7 — 3-WAY SETTLEMENT MODES & BOUNDED FIRESTORE QUERIES
  // =========================================================================
  describe("Phase 6 & 7: 3-Way Expense Settlement Modes & Bounded Indexed Queries", () => {
    it("supports CASH and BANK credit accounts on 3rd-party posting and uses bounded orderBy/limit queries without full-tenant scans", async () => {
      const db = createGate10FirestoreMock();
      seedTenant(db);

      const empActor = makeActor({ uid: "uid_emp_main", email: "emp.main@finops.test", role: "EMPLOYEE" });
      const mgrActor = makeActor({ uid: "uid_mgr_main", email: "mgr.main@finops.test", role: "MANAGER" });
      const ownerActor = makeActor({ uid: "uid_owner", email: "owner@finops.test", role: "OWNER", branch_id: undefined });

      const c1 = await WorkspaceOperationsAdminService.createExpenseClaim({
        adminDb: db,
        actor: empActor,
        idempotencyKey: "idem_g10_cl_cash",
        body: { amount: 600, currency: "HTG", description: "Cash expense", expenseDate: "2026-12-10", submitImmediately: true }
      });
      await WorkspaceOperationsAdminService.decideExpenseClaim({
        adminDb: db,
        actor: mgrActor,
        claimId: c1.claim.id,
        idempotencyKey: "idem_g10_dec_cash",
        body: { decision: "APPROVED" }
      });
      const postCash = await WorkspaceOperationsAdminService.postExpenseClaimToLedger({
        adminDb: db,
        actor: ownerActor,
        claimId: c1.claim.id,
        idempotencyKey: "idem_g10_post_cash",
        body: { settlementMode: "CASH" }
      });
      expect(postCash.ledgerEntry.credit_account_code).toBe("1000");

      const c2 = await WorkspaceOperationsAdminService.createExpenseClaim({
        adminDb: db,
        actor: empActor,
        idempotencyKey: "idem_g10_cl_bank",
        body: { amount: 1200, currency: "HTG", description: "Bank expense", expenseDate: "2026-12-11", submitImmediately: true }
      });
      await WorkspaceOperationsAdminService.decideExpenseClaim({
        adminDb: db,
        actor: mgrActor,
        claimId: c2.claim.id,
        idempotencyKey: "idem_g10_dec_bank",
        body: { decision: "APPROVED" }
      });
      const postBank = await WorkspaceOperationsAdminService.postExpenseClaimToLedger({
        adminDb: db,
        actor: ownerActor,
        claimId: c2.claim.id,
        idempotencyKey: "idem_g10_post_bank",
        body: { settlementMode: "BANK" }
      });
      expect(postBank.ledgerEntry.credit_account_code).toBe("1010");

      // Phase 7: verify getScopedWorkspaceTransactions executes bounded indexed queries with orderBy + limit
      db._queryTrace.length = 0;
      const scopedRes = await WorkspaceOperationsAdminService.getScopedWorkspaceTransactions({
        adminDb: db,
        actor: empActor
      });
      // Employee sees the 2 posted expense claim ledger transactions belonging to them
      expect(scopedRes.transactions).toHaveLength(2);

      const ledgerQueries = db._queryTrace.filter((q) => q.collection === "ledger_transactions");
      expect(ledgerQueries.length).toBeGreaterThanOrEqual(4);
      for (const q of ledgerQueries) {
        expect(q.filters.some((f) => f.field === "business_id" && f.val === "biz_g10")).toBe(true);
        // Must NOT perform bare single-filter business_id full-tenant scan
        expect(q.filters.length).toBeGreaterThanOrEqual(2);
        expect(q.orders.some((o) => o.field === "date" && o.dir === "desc")).toBe(true);
        expect(q.limitCount).toBe(250);
      }

      db._queryTrace.length = 0;
      await WorkspaceOperationsAdminService.getWorkspaceContext({
        adminDb: db,
        actor: empActor
      });
      const claimQueries = db._queryTrace.filter((q) => q.collection === "expense_claims");
      expect(claimQueries.length).toBeGreaterThanOrEqual(2);
      expect(claimQueries.some((cq) => cq.filters.some((f) => f.field === "employeeUid"))).toBe(true);
      expect(claimQueries.some((cq) => cq.filters.some((f) => f.field === "employeeId"))).toBe(true);
      for (const cq of claimQueries) {
        expect(cq.filters.length).toBeGreaterThanOrEqual(2);
        expect(cq.orders.some((o) => o.field === "createdAt" && o.dir === "desc")).toBe(true);
        expect(cq.limitCount).toBe(200);
      }
    });
  });
});
