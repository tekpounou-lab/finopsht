import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";

import {
  ALL_SAAS_MODULE_IDS,
  SaasModuleId,
  getSaasModuleForTab,
} from "../../../constants/saasModules";
import {
  SubscriptionPlanDocument,
  TenantCommercialOverrides,
} from "../../../constants/subscriptionPlans";
import {
  resolveEffectiveEntitlements,
  EffectiveTenantEntitlements,
} from "../../../services/billing/SaaSEntitlementEngine";
import {
  enforceServerModuleEntitlement,
  invalidateServerEntitlementCache,
} from "../../../services/billing/ServerEntitlementGuard";
import { PermissionService } from "../../../services/PermissionService";
import {
  resolveAllowedFinanceLedgerViews,
} from "../../../pages/FinanceLedger";
import {
  resolveAllowedReportFamilies,
  REPORT_FAMILY_REQUIRED_MODULE,
  ReportCenterConsole,
} from "../../../components/reports/ReportCenterConsole";

const repoMocks = vi.hoisted(() => ({
  getAccountsByBusiness: vi.fn(async () => []),
  getTodayRatesWithFallback: vi.fn(async () => ({ rates: { BRH: 132 } })),
  listByBusiness: vi.fn(async () => []),
  getPayrollRecords: vi.fn(async () => []),
}));

vi.mock("../../../repositories/accounting/ChartOfAccountsRepository", () => ({
  ChartOfAccountsRepository: {
    getAccountsByBusiness: repoMocks.getAccountsByBusiness,
  },
}));
vi.mock("../../../repositories/CurrencyRateRepository", () => ({
  CurrencyRateRepository: {
    getTodayRatesWithFallback: repoMocks.getTodayRatesWithFallback,
  },
}));
vi.mock("../../../repositories/ForensicLogRepository", () => ({
  ForensicLogRepository: {
    listByBusiness: repoMocks.listByBusiness,
  },
}));
vi.mock("../../../repositories/PayrollRepository", () => ({
  PayrollRepository: {
    getPayrollRecords: repoMocks.getPayrollRecords,
  },
}));

vi.mock("../../../hooks/useAuth", () => ({
  useAuth: () => ({
    user: { uid: "u_owner", displayName: "Owner Test", email: "owner@test.ht" },
    dbEmployee: null,
    identity: null,
  }),
}));

vi.mock("../../../lib/firebase", () => ({
  auth: { currentUser: { uid: "u_owner", email: "owner@test.ht" } },
  db: {},
}));

vi.mock("../../../i18n", () => ({
  useI18n: () => ({ language: "fr" }),
  useTranslate: () => (s: string) => s,
}));

// Light mocks for heavy child views so FinanceLedger SSR checks which view mounts
vi.mock("../../../components/ledger/LedgerHeader", () => ({
  default: () => React.createElement("div", { "data-testid": "mounted-ledger-header" }, "LedgerHeader"),
}));
vi.mock("../../../components/ledger/FilterToolbar", () => ({
  default: () => React.createElement("div", { "data-testid": "mounted-filter-toolbar" }, "FilterToolbar"),
}));
vi.mock("../../../components/ledger/DoubleEntryTable", () => ({
  default: () => React.createElement("div", { "data-testid": "mounted-double-entry" }, "DoubleEntryTable"),
}));
vi.mock("../../../components/ledger/FinancialDashboard", () => ({
  FinancialDashboard: () => React.createElement("div", { "data-testid": "mounted-financial-dashboard" }, "FinancialDashboard"),
}));
vi.mock("../../../components/ledger/BankReconciliationConsole", () => ({
  BankReconciliationConsole: () => React.createElement("div", { "data-testid": "mounted-bank-recon" }, "BankReconciliationConsole"),
}));
vi.mock("../../../components/cash/CashConsole", () => ({
  CashConsole: () => React.createElement("div", { "data-testid": "mounted-cash-console" }, "CashConsole"),
}));
vi.mock("../../../components/ledger/CreateTransactionDialog", () => ({
  default: () => React.createElement("div", { "data-testid": "mounted-create-dialog" }, "CreateDialog"),
}));
vi.mock("../../../components/ledger/BulkTransactionImportDialog", () => ({
  default: () => React.createElement("div", { "data-testid": "mounted-import-dialog" }, "ImportDialog"),
}));
vi.mock("../../../components/ledger/CompensationDialog", () => ({
  default: () => React.createElement("div", { "data-testid": "mounted-comp-dialog" }, "CompDialog"),
}));
vi.mock("../../../components/ledger/DataIntegrityDialog", () => ({
  default: () => React.createElement("div", { "data-testid": "mounted-integrity-dialog" }, "IntegrityDialog"),
}));
vi.mock("../../../components/ledger/AICFOAnalysisSheet", () => ({
  default: () => React.createElement("div", { "data-testid": "mounted-aicfo-sheet" }, "AICFOAnalysisSheet"),
}));

import FinanceLedger from "../../../pages/FinanceLedger";

function makePlan(
  id: string,
  featuresEnabled: SaasModuleId[],
  overrides?: Partial<SubscriptionPlanDocument>
): SubscriptionPlanDocument {
  return {
    id,
    code: id,
    name: `Plan ${id}`,
    description: "Plan test Gate 24",
    version: 1,
    isActive: true,
    isArchived: false,
    isPublic: true,
    changePolicy: "IMMEDIATE",
    priceMonthly: 100,
    priceYearly: 1000,
    currency: "USD",
    userLimit: 25,
    maxBranches: 5,
    maxTransactions: 5000,
    maxStorageMB: 2000,
    quotas: {
      maxEmployees: 25,
      maxBranches: 5,
      maxMonthlyTransactions: 5000,
      storageMb: 2000,
    },
    featuresEnabled,
    features: featuresEnabled.reduce((acc, m) => ({ ...acc, [m]: true }), {} as Record<string, boolean>),
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as SubscriptionPlanDocument;
}

function buildEntitlements(
  featuresEnabled: SaasModuleId[],
  options?: {
    planId?: string;
    planVersion?: number;
    changePolicy?: "IMMEDIATE" | "NEXT_RENEWAL";
    snapshotModules?: SaasModuleId[];
    commercialOverrides?: TenantCommercialOverrides | null;
    status?: string;
  }
): EffectiveTenantEntitlements {
  const planId = options?.planId || "CUSTOM_G24";
  const plan = makePlan(planId, featuresEnabled, {
    version: options?.planVersion ?? 1,
    changePolicy: options?.changePolicy ?? "IMMEDIATE",
  });
  const subDoc: Record<string, any> = {
    businessId: "biz_g24",
    plan: planId,
    status: options?.status || "ACTIVE",
    currentPeriodEnd: "2099-12-31T23:59:59.000Z",
  };
  if (options?.snapshotModules) {
    subDoc.planSnapshot = {
      planId,
      planName: plan.name,
      planVersion: 1,
      featuresEnabled: options.snapshotModules,
      quotas: plan.quotas,
      capturedAt: "2026-01-01T00:00:00.000Z",
    };
  }
  return resolveEffectiveEntitlements({
    businessId: "biz_g24",
    subscriptionDoc: subDoc,
    planCatalogDoc: plan,
    commercialOverrides: options?.commercialOverrides ?? null,
    now: new Date("2026-06-01T12:00:00.000Z"),
  });
}

function applyTenantPermissions(role: string, ent: EffectiveTenantEntitlements) {
  PermissionService.reset();
  const basePerms = [
    "accounting.view",
    "ledger.view",
    "ledger.write",
    "cash.view",
    "view_reports",
    "reports.export",
    "export_reports",
    "bi.read",
    "read_bi",
    "aicfo.use",
  ];
  PermissionService.init(
    role as any,
    basePerms,
    {} as any,
    ent.planId || "STARTER",
    ent.status,
    "biz_g24",
    undefined,
    ent
  );
}

function createInMemoryAdminDb(seed: Record<string, Record<string, any>>) {
  const store = new Map<string, Record<string, any>>(Object.entries(seed));
  const makeDocRef = (docPath: string): any => ({
    id: docPath.split("/").pop() || "",
    path: docPath,
    async get() {
      const data = store.get(docPath);
      return {
        id: docPath.split("/").pop() || "",
        exists: data !== undefined,
        data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
      };
    },
    collection(sub: string) {
      return makeCol(`${docPath}/${sub}`);
    },
  });
  const makeCol = (colPath: string): any => ({
    doc(id: string) {
      return makeDocRef(`${colPath}/${id}`);
    },
  });
  return {
    collection(name: string) {
      return makeCol(name);
    },
  } as any;
}

function renderLedger(initialView: any = "TRANSACTIONS", role: any = "OWNER") {
  return renderToStaticMarkup(
    <FinanceLedger
      currentRole={role}
      current_business_id="biz_g24"
      currentBranchId="br_1"
      employees={[]}
      ledgerTransactions={[]}
      onAddTransaction={() => {}}
      onAddForensicLog={() => {}}
      onAddEvent={() => {}}
      currentBusiness={{ id: "biz_g24", name: "Test G24", currency: "HTG" } as any}
      branches={[{ id: "br_1", name: "Siège", business_id: "biz_g24" } as any]}
      departments={[]}
      selectedMonth={6}
      initialView={initialView}
    />
  );
}

function renderReportCenter(role = "OWNER") {
  return renderToStaticMarkup(
    <ReportCenterConsole
      businessId="biz_g24"
      businessName="Test G24"
      currentRole={role}
      currentBranchId="br_1"
      transactions={[]}
      branches={[{ id: "br_1", name: "Siège", business_id: "biz_g24" } as any]}
      departments={[]}
      employees={[]}
    />
  );
}

describe("GATE 24 — Finance Ledger Module Segregation & Report Center Entitlements", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateServerEntitlementCache();
  });

  it("keeps strictly the 12 canonical SaaS modules (no financialStatements / bankReconciliation)", () => {
    expect(ALL_SAAS_MODULE_IDS).toHaveLength(12);
    expect(ALL_SAAS_MODULE_IDS as readonly string[]).not.toContain("financialStatements");
    expect(ALL_SAAS_MODULE_IDS as readonly string[]).not.toContain("bankReconciliation");
    expect(getSaasModuleForTab("ledger")).toBe("accounting");
    expect(getSaasModuleForTab("cash")).toBe("cashManagement");
    expect(getSaasModuleForTab("reports")).toBe("bi");
    expect(REPORT_FAMILY_REQUIRED_MODULE).toEqual({
      COMPTABILITE: "accounting",
      TRESORERIE: "cashManagement",
      GUICHET: "cashManagement",
      RH_PAIE: "payroll",
      COMMISSIONS: "commissionEngine",
      AUDIT: "auditVault",
    });
  });

  it("1. accounting only -> shows 3 accounting tabs only; hides cash & report center; blocks report center", () => {
    const ent = buildEntitlements(["accounting"]);
    applyTenantPermissions("OWNER", ent);

    const views = resolveAllowedFinanceLedgerViews({
      hasAccountingModule: ent.modules.accounting,
      hasCashModule: ent.modules.cashManagement,
      hasBiModule: ent.modules.bi,
      canAccessAccountingLedger: true,
      canAccessCashModule: true,
      canViewReports: true,
      isTellerRole: false,
    });
    expect(views).toEqual(["TRANSACTIONS", "FINANCIAL_STATEMENTS", "BANK_RECONCILIATION"]);

    const html = renderLedger("CASH_MANAGEMENT"); // attempt direct forbidden navigation
    expect(html).toContain('id="btn_view_transactions"');
    expect(html).toContain('id="btn_view_financial_statements"');
    expect(html).toContain('id="btn_view_bank_reconciliation"');
    expect(html).not.toContain('id="btn_view_cash_management"');
    expect(html).not.toContain('id="btn_view_report_center"');
    // Redirected safely to TRANSACTIONS; forbidden CashConsole never mounted!
    expect(html).not.toContain('data-testid="mounted-cash-console"');
    expect(html).toContain('data-testid="mounted-double-entry"');
    expect(html).toContain('data-testid="mounted-ledger-header"');
    expect(html).not.toContain('data-testid="mounted-aicfo-sheet"');

    const repHtml = renderReportCenter("OWNER");
    expect(repHtml).toContain('data-testid="report-center-bi-locked"');
    expect(repoMocks.getAccountsByBusiness).not.toHaveBeenCalled();
    expect(repoMocks.getTodayRatesWithFallback).not.toHaveBeenCalled();
    expect(repoMocks.listByBusiness).not.toHaveBeenCalled();
    expect(repoMocks.getPayrollRecords).not.toHaveBeenCalled();
  });

  it("2. cashManagement only -> shows cash tab only; never mounts LedgerHeader/DoubleEntry/Reports", () => {
    const ent = buildEntitlements(["cashManagement"]);
    applyTenantPermissions("OWNER", ent);

    const html = renderLedger("TRANSACTIONS"); // direct forbidden navigation to GL
    expect(html).not.toContain('id="btn_view_transactions"');
    expect(html).not.toContain('id="btn_view_financial_statements"');
    expect(html).not.toContain('id="btn_view_bank_reconciliation"');
    expect(html).toContain('id="btn_view_cash_management"');
    expect(html).not.toContain('id="btn_view_report_center"');
    expect(html).toContain('data-testid="mounted-cash-console"');
    expect(html).not.toContain('data-testid="mounted-ledger-header"');
    expect(html).not.toContain('data-testid="mounted-filter-toolbar"');
    expect(html).not.toContain('data-testid="mounted-double-entry"');
    expect(html).not.toContain('data-testid="mounted-create-dialog"');
  });

  it("3. bi only -> Report Center tab visible, 0 report families available, zero background calls", () => {
    const ent = buildEntitlements(["bi"]);
    applyTenantPermissions("OWNER", ent);

    const html = renderLedger("TRANSACTIONS");
    expect(html).toContain('id="btn_view_report_center"');
    expect(html).not.toContain('id="btn_view_transactions"');
    expect(html).not.toContain('id="btn_view_cash_management"');
    expect(html).toContain('data-testid="report-center-no-families"');
    expect(html).not.toContain('id="btn_report_family_comptabilite"');
    expect(html).not.toContain('id="btn_report_family_tresorerie"');
    expect(html).not.toContain('id="btn_report_family_guichet"');
    expect(html).not.toContain('id="btn_report_family_rh_paie"');
    expect(html).not.toContain('id="btn_report_family_commissions"');
    expect(html).not.toContain('id="btn_report_family_audit"');
    expect(repoMocks.getAccountsByBusiness).not.toHaveBeenCalled();
    expect(repoMocks.listByBusiness).not.toHaveBeenCalled();
    expect(repoMocks.getPayrollRecords).not.toHaveBeenCalled();
  });

  it("4. bi + accounting -> only COMPTABILITE report family", () => {
    const ent = buildEntitlements(["bi", "accounting"]);
    applyTenantPermissions("OWNER", ent);

    expect(
      resolveAllowedReportFamilies({ role: "OWNER", hasModule: (m) => ent.modules[m] })
    ).toEqual(["COMPTABILITE"]);

    const repHtml = renderReportCenter("OWNER");
    expect(repHtml).toContain('id="btn_report_family_comptabilite"');
    expect(repHtml).not.toContain('id="btn_report_family_tresorerie"');
    expect(repHtml).not.toContain('id="btn_report_family_guichet"');
    expect(repHtml).not.toContain('id="btn_report_family_rh_paie"');
    expect(repHtml).not.toContain('id="btn_report_family_commissions"');
    expect(repHtml).not.toContain('id="btn_report_family_audit"');
  });

  it("5. bi + cashManagement -> only TRESORERIE & GUICHET families (no commission leakage)", () => {
    const ent = buildEntitlements(["bi", "cashManagement"]);
    applyTenantPermissions("OWNER", ent);

    expect(
      resolveAllowedReportFamilies({ role: "OWNER", hasModule: (m) => ent.modules[m] })
    ).toEqual(["TRESORERIE", "GUICHET"]);

    const repHtml = renderReportCenter("OWNER");
    expect(repHtml).not.toContain('id="btn_report_family_comptabilite"');
    expect(repHtml).toContain('id="btn_report_family_tresorerie"');
    expect(repHtml).toContain('id="btn_report_family_guichet"');
    expect(repHtml).not.toContain('id="btn_report_family_rh_paie"');
    expect(repHtml).not.toContain('id="btn_report_family_commissions"');
    expect(repHtml).not.toContain('id="btn_report_family_audit"');
  });

  it("6. bi + payroll -> only RH_PAIE family (no Commissions column leakage)", () => {
    const ent = buildEntitlements(["bi", "payroll"]);
    applyTenantPermissions("OWNER", ent);

    expect(
      resolveAllowedReportFamilies({ role: "OWNER", hasModule: (m) => ent.modules[m] })
    ).toEqual(["RH_PAIE"]);

    const repHtml = renderReportCenter("OWNER");
    expect(repHtml).toContain('id="btn_report_family_rh_paie"');
    expect(repHtml).not.toContain('id="btn_report_family_commissions"');
    expect(repHtml).not.toContain(">Commissions<");
  });

  it("7. bi + commissionEngine -> dedicated COMMISSIONS 6th family only", () => {
    const ent = buildEntitlements(["bi", "commissionEngine"]);
    applyTenantPermissions("OWNER", ent);

    expect(
      resolveAllowedReportFamilies({ role: "OWNER", hasModule: (m) => ent.modules[m] })
    ).toEqual(["COMMISSIONS"]);

    const repHtml = renderReportCenter("OWNER");
    expect(repHtml).toContain('id="btn_report_family_commissions"');
    expect(repHtml).not.toContain('id="btn_report_family_rh_paie"');
    expect(repHtml).toContain("Rapport des Commissions &amp; Performances");
  });

  it("8. bi + auditVault -> only AUDIT family (restricted to OWNER/MANAGER/ADMIN/AUDITOR)", () => {
    const ent = buildEntitlements(["bi", "auditVault"]);
    applyTenantPermissions("OWNER", ent);

    expect(
      resolveAllowedReportFamilies({ role: "OWNER", hasModule: (m) => ent.modules[m] })
    ).toEqual(["AUDIT"]);
    expect(
      resolveAllowedReportFamilies({ role: "AUDITOR", hasModule: (m) => ent.modules[m] })
    ).toEqual(["AUDIT"]);
    expect(
      resolveAllowedReportFamilies({ role: "ACCOUNTANT", hasModule: (m) => ent.modules[m] })
    ).toEqual([]);
    expect(
      resolveAllowedReportFamilies({ role: "HEAD_TELLER", hasModule: (m) => ent.modules[m] })
    ).toEqual([]);

    const repHtml = renderReportCenter("AUDITOR");
    expect(repHtml).toContain('id="btn_report_family_audit"');
    expect(repHtml).not.toContain('id="btn_report_family_comptabilite"');
  });

  it("9. no module -> shows explanatory locked pane and mounts ZERO functional views", () => {
    const ent = buildEntitlements([]);
    applyTenantPermissions("OWNER", ent);

    const html = renderLedger("TRANSACTIONS");
    expect(html).toContain('data-testid="finance-ledger-no-modules"');
    expect(html).not.toContain('id="btn_view_transactions"');
    expect(html).not.toContain('id="btn_view_cash_management"');
    expect(html).not.toContain('id="btn_view_report_center"');
    expect(html).not.toContain('data-testid="mounted-double-entry"');
    expect(html).not.toContain('data-testid="mounted-cash-console"');
  });

  it("10. FORCE_ON override grants bi + commissionEngine even when plan lacks them", () => {
    const overrides: TenantCommercialOverrides = {
      businessId: "biz_g24",
      updatedAt: "2026-06-01T00:00:00.000Z",
      modules: {
        bi: {
          enabled: true,
          reason: "Essai commercial",
          grantedByUid: "sa_1",
          grantedByEmail: "sa@finops.ht",
          grantedAt: "2026-06-01T00:00:00.000Z",
        },
        commissionEngine: {
          enabled: true,
          reason: "Promo",
          grantedByUid: "sa_1",
          grantedByEmail: "sa@finops.ht",
          grantedAt: "2026-06-01T00:00:00.000Z",
        },
      },
    };
    const ent = buildEntitlements(["accounting"], { commercialOverrides: overrides });
    expect(ent.modules.bi).toBe(true);
    expect(ent.moduleSources.bi).toBe("OVERRIDE_GRANT");
    expect(ent.modules.commissionEngine).toBe(true);
    expect(ent.moduleSources.commissionEngine).toBe("OVERRIDE_GRANT");

    expect(
      resolveAllowedReportFamilies({ role: "OWNER", hasModule: (m) => ent.modules[m] })
    ).toEqual(["COMPTABILITE", "COMMISSIONS"]);
  });

  it("11. FORCE_OFF override revokes accounting & cashManagement even when plan includes them", () => {
    const overrides: TenantCommercialOverrides = {
      businessId: "biz_g24",
      updatedAt: "2026-06-01T00:00:00.000Z",
      modules: {
        accounting: {
          enabled: false,
          reason: "Impayé module",
          grantedByUid: "sa_1",
          grantedByEmail: "sa@finops.ht",
          grantedAt: "2026-06-01T00:00:00.000Z",
        },
        cashManagement: {
          enabled: false,
          reason: "Audit",
          grantedByUid: "sa_1",
          grantedByEmail: "sa@finops.ht",
          grantedAt: "2026-06-01T00:00:00.000Z",
        },
      },
    };
    const ent = buildEntitlements(
      ["accounting", "cashManagement", "bi", "payroll"],
      { commercialOverrides: overrides }
    );
    expect(ent.modules.accounting).toBe(false);
    expect(ent.moduleSources.accounting).toBe("OVERRIDE_REVOKE");
    expect(ent.modules.cashManagement).toBe(false);
    expect(ent.moduleSources.cashManagement).toBe("OVERRIDE_REVOKE");

    applyTenantPermissions("OWNER", ent);
    const html = renderLedger("TRANSACTIONS");
    expect(html).not.toContain('id="btn_view_transactions"');
    expect(html).not.toContain('id="btn_view_financial_statements"');
    expect(html).not.toContain('id="btn_view_bank_reconciliation"');
    expect(html).not.toContain('id="btn_view_cash_management"');
    expect(html).toContain('id="btn_view_report_center"');

    expect(
      resolveAllowedReportFamilies({ role: "OWNER", hasModule: (m) => ent.modules[m] })
    ).toEqual(["RH_PAIE"]);
  });

  it("12. IMMEDIATE policy applies plan updates instantly", () => {
    const ent = buildEntitlements(["accounting", "cashManagement", "bi"], {
      planVersion: 2,
      changePolicy: "IMMEDIATE",
      snapshotModules: ["accounting"], // older snapshot lacked cash & bi
    });
    expect(ent.policyApplied).toBe("IMMEDIATE");
    expect(ent.modules.accounting).toBe(true);
    expect(ent.modules.cashManagement).toBe(true);
    expect(ent.modules.bi).toBe(true);
  });

  it("13. NEXT_RENEWAL policy preserves grandfathered snapshot until renewal", () => {
    const ent = buildEntitlements(["accounting"], {
      planVersion: 2,
      changePolicy: "NEXT_RENEWAL",
      snapshotModules: ["accounting", "cashManagement", "bi"],
    });
    expect(ent.policyApplied).toBe("NEXT_RENEWAL");
    expect(ent.modules.accounting).toBe(true);
    expect(ent.modules.cashManagement).toBe(true);
    expect(ent.modules.bi).toBe(true);
  });

  it("server enforceServerModuleEntitlement fails closed (403) when module missing or subscription absent", async () => {
    const dbMissing = createInMemoryAdminDb({});
    const missingRes = await enforceServerModuleEntitlement(
      dbMissing,
      { uid: "u1", email: "o@test.ht", role: "OWNER", businessId: "biz_missing" },
      "biz_missing",
      "accounting",
      { bypassCache: true }
    );
    expect(missingRes.allowed).toBe(false);
    expect(missingRes.httpStatus).toBe(403);

    const dbCashOnly = createInMemoryAdminDb({
      "subscriptions/biz_c": {
        plan: "CUSTOM_C",
        status: "ACTIVE",
        currentPeriodEnd: "2099-01-01T00:00:00.000Z",
      },
      "subscription_plans/CUSTOM_C": makePlan("CUSTOM_C", ["cashManagement"]),
    });
    const cashOk = await enforceServerModuleEntitlement(
      dbCashOnly,
      { uid: "u1", email: "o@test.ht", role: "OWNER", businessId: "biz_c" },
      "biz_c",
      "cashManagement",
      { bypassCache: true }
    );
    const accDeny = await enforceServerModuleEntitlement(
      dbCashOnly,
      { uid: "u1", email: "o@test.ht", role: "OWNER", businessId: "biz_c" },
      "biz_c",
      "accounting",
      { bypassCache: true }
    );
    const biDeny = await enforceServerModuleEntitlement(
      dbCashOnly,
      { uid: "u1", email: "o@test.ht", role: "OWNER", businessId: "biz_c" },
      "biz_c",
      "bi",
      { bypassCache: true }
    );

    expect(cashOk.allowed).toBe(true);
    expect(cashOk.httpStatus).toBe(200);
    expect(accDeny.allowed).toBe(false);
    expect(accDeny.httpStatus).toBe(403);
    expect(biDeny.allowed).toBe(false);
    expect(biDeny.httpStatus).toBe(403);
  });

  it("server.ts guards /api/transfers with cashManagement and ledger mutations with accounting while leaving /api/audit open", () => {
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), "server.ts"), "utf8");
    expect(serverSrc).toContain(
      'app.use("/api/transfers", authenticateToken, requireModuleEntitlement("cashManagement"), transferRouter);'
    );
    expect(serverSrc).toContain(
      'app.use("/api/cash/transfers", authenticateToken, requireModuleEntitlement("cashManagement"), transferRouter);'
    );
    // CRITICAL: /api/audit must remain cross-module for ForensicLogRepository writes
    expect(serverSrc).toContain('app.use("/api/audit", transferRouter);');
    expect(serverSrc).toContain(
      'app.post("/api/ledger/entries/batch-delete", authenticateToken, requireModuleEntitlement("accounting"),'
    );
    expect(serverSrc).toContain(
      'app.post("/api/ledger/entries/:txId/repair-attribution", authenticateToken, requireModuleEntitlement("accounting"),'
    );
  });

  it("DashboardShell redirects direct navigation from locked ledger/cash/reports without redirect loops", () => {
    const shellSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/DashboardShell.tsx"),
      "utf8"
    );
    expect(shellSrc).toContain('const financialTabs = ["ledger", "cash", "reports"] as const;');
    expect(shellSrc).toContain("t !== currentTab && isFinTabAccessible(t)");
    expect(shellSrc).toContain("entitlementTick");
  });
});
