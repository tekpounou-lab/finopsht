import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    collection: vi.fn((_db: any, name: string) => ({ name })),
    doc: vi.fn((_db: any, collName: string, id?: string) => ({ collName, id: id || "auto_role_id" })),
    setDoc: vi.fn(async () => {}),
    serverTimestamp: vi.fn(() => "SERVER_TS"),
  };
});

vi.mock("../../../contexts/BusinessContext", () => ({
  useBusinessContext: () => ({
    currentBusiness: { id: "biz_test", name: "Test Co", nif: "001-234-567-8" },
    branches: [],
    departments: [],
    forensicLogs: [],
    roles: [],
    permissionMatrix: {},
    roleModuleMatrix: {},
    businessSettings: {},
  }),
}));

vi.mock("../../../repositories/ForensicLogRepository", () => ({
  ForensicLogRepository: {
    listByBusiness: vi.fn(async () => []),
    ensureInitialAuditLogs: vi.fn(async () => []),
  },
}));

vi.mock("../../../hooks/useBusinessAdmin", () => ({
  useBusinessAdmin: () => ({
    updateSettings: vi.fn(),
    loading: false,
  }),
}));

vi.mock("../../../hooks/useAuth", () => ({
  useOptionalAuth: () => null,
  useAuth: () => ({ role: "OWNER", dbUser: null, logout: vi.fn(), targetRoute: "/dashboard" }),
}));

import {
  isSettingsSectionAuthorized,
  SETTINGS_CATEGORIES,
  SettingsSection,
} from "../../../components/admin/settings/BusinessAdministrationCenter";
import RolesPermissionsSection from "../../../components/admin/settings/sections/RolesPermissionsSection";
import SettingsHomeDashboard from "../../../components/admin/settings/sections/SettingsHomeDashboard";
import {
  BusinessAdministrationRepository,
  sanitizeSettingsPayloadForActor,
} from "../../../services/business/BusinessAdministrationRepository";
import { PermissionService } from "../../../services/PermissionService";
import {
  canRecordCommercialSales,
  canRecordCommercialServices,
  canOperateCashTill,
  canApproveInternalTransferRole,
  canSuperviseTillLifecycleRole,
} from "../../../domains/rbac/operationalProfilePolicy";

describe("Settings — RBAC Matrix, OWNER/SUPER_ADMIN Governance & Operational Profiles", () => {
  describe("1. Settings Section Authorization across 6 Tabs", () => {
    const matrix: Array<{
      role: any;
      expected: Partial<Record<SettingsSection, boolean>>;
    }> = [
      {
        role: "SUPER_ADMIN",
        expected: { OVERVIEW: true, USER_PROFILE: true, PROFILE: true, ROLES: true, PAYROLL_POLICIES: true, FEATURES: true, SECURITY: true, AUDIT: true, AI: true },
      },
      {
        role: "OWNER",
        expected: { OVERVIEW: true, USER_PROFILE: true, PROFILE: true, ROLES: false, PAYROLL_POLICIES: true, FEATURES: true, SECURITY: true, AUDIT: true, AI: true },
      },
      {
        role: "ADMIN",
        expected: { OVERVIEW: true, USER_PROFILE: true, PROFILE: true, ROLES: false, PAYROLL_POLICIES: true, FEATURES: false, SECURITY: false, AUDIT: true, AI: true },
      },
      {
        role: "MANAGER",
        expected: { OVERVIEW: true, USER_PROFILE: true, ORGANIZATION: true, ATTENDANCE_POLICIES: true, ROLES: false, FEATURES: false, SECURITY: false, SUBSCRIPTION: false },
      },
      {
        role: "ACCOUNTANT",
        expected: { USER_PROFILE: true, OVERVIEW: false, ROLES: false, FEATURES: false, SECURITY: false },
      },
      {
        role: "AUDITOR",
        expected: { USER_PROFILE: true, AUDIT: true, OVERVIEW: false, ROLES: false, FEATURES: false, SECURITY: false },
      },
      {
        role: "MASTER_HEAD_TELLER",
        expected: { USER_PROFILE: true, OVERVIEW: false, ROLES: false, FEATURES: false, SECURITY: false },
      },
      {
        role: "HEAD_TELLER",
        expected: { USER_PROFILE: true, OVERVIEW: false, ROLES: false, FEATURES: false, SECURITY: false },
      },
      {
        role: "SENIOR_TELLER",
        expected: { USER_PROFILE: true, OVERVIEW: false, ROLES: false, FEATURES: false, SECURITY: false },
      },
      {
        role: "JUNIOR_TELLER",
        expected: { USER_PROFILE: true, OVERVIEW: false, ROLES: false, FEATURES: false, SECURITY: false },
      },
      {
        role: "UNKNOWN_ROLE",
        expected: { USER_PROFILE: false, OVERVIEW: false, ROLES: false, FEATURES: false, SECURITY: false, AUDIT: false },
      },
    ];

    it.each(matrix)("enforces Settings section access for role $role", ({ role, expected }) => {
      for (const [sec, allowed] of Object.entries(expected)) {
        expect(isSettingsSectionAuthorized(sec as SettingsSection, role)).toBe(allowed);
      }
    });
  });

  describe("2. OWNER vs SUPER_ADMIN Governance in Settings Persistence", () => {
    beforeEach(() => {
      PermissionService.init("OWNER", ["all"], {} as any, "STARTER", "ACTIVE", "biz_test");
    });

    it("allows OWNER to save tenant roleModuleMatrix while stripping SUPER_ADMIN/SYSTEM keys, customRoles, and global features/subscription", () => {
      const payload = {
        features: { ai_cfo: true },
        subscription: { plan: "ENTERPRISE" },
        roleModuleMatrix: {
          SUPER_ADMIN: { platform: false },
          SYSTEM: { platform: false },
          MANAGER: { ledger: true },
        },
        permissionMatrix: {
          SUPER_ADMIN: ["none"],
          MANAGER: ["read_bi"],
        },
        customRoles: [
          { id: "SUPER_ADMIN", label: "Fake SA" },
          { id: "CASH_AUDITOR_CUSTOM", label: "Custom" },
        ],
      };

      const sanitized = sanitizeSettingsPayloadForActor(payload, "OWNER");
      expect(sanitized.features).toBeUndefined();
      expect(sanitized.subscription).toBeUndefined();
      expect(sanitized.roleModuleMatrix.SUPER_ADMIN).toBeUndefined();
      expect(sanitized.roleModuleMatrix.SYSTEM).toBeUndefined();
      expect(sanitized.roleModuleMatrix.MANAGER).toEqual({ ledger: true });
      expect(sanitized.permissionMatrix.SUPER_ADMIN).toBeUndefined();
      expect(sanitized.customRoles).toBeUndefined();
    });

    it("preserves full global settings payload and customRoles for SUPER_ADMIN", () => {
      const payload = {
        features: { ai_cfo: true },
        subscription: { plan: "ENTERPRISE" },
        customRoles: [{ id: "CASH_AUDITOR_CUSTOM", label: "Custom" }],
      };
      const sanitized = sanitizeSettingsPayloadForActor(payload, "SUPER_ADMIN");
      expect(sanitized.features).toEqual({ ai_cfo: true });
      expect(sanitized.subscription).toEqual({ plan: "ENTERPRISE" });
      expect(sanitized.customRoles).toEqual([{ id: "CASH_AUDITOR_CUSTOM", label: "Custom" }]);
    });

    it("blocks non-SUPER_ADMIN from calling BusinessAdministrationRepository.saveRole and allows SUPER_ADMIN", async () => {
      PermissionService.init("OWNER", ["all"], {} as any, "STARTER", "ACTIVE", "biz_test");
      await expect(
        BusinessAdministrationRepository.saveRole("biz_test", { id: "CUSTOM_ROLE", name: "Custom" })
      ).rejects.toThrow(/Super Admin/i);

      PermissionService.init("MANAGER", ["all"], {} as any, "STARTER", "ACTIVE", "biz_test");
      await expect(
        BusinessAdministrationRepository.saveRole("biz_test", { id: "CUSTOM_ROLE", name: "Custom" })
      ).rejects.toThrow(/Super Admin/i);

      PermissionService.init("SUPER_ADMIN", ["all"], {} as any, "ENTERPRISE", "ACTIVE", "PLATFORM_GLOBAL");
      await expect(
        BusinessAdministrationRepository.saveRole("biz_test", { id: "CUSTOM_ROLE", name: "Custom" })
      ).resolves.toBeUndefined();
    });

    it("blocks MANAGER from modifying roleModuleMatrix, permissionMatrix, or payrollPolicies", () => {
      expect(() => sanitizeSettingsPayloadForActor({ roleModuleMatrix: {} }, "MANAGER")).toThrow(/SETTINGS_UNAUTHORIZED/);
      expect(() => sanitizeSettingsPayloadForActor({ payrollPolicies: {} }, "MANAGER")).toThrow(/SETTINGS_UNAUTHORIZED/);
    });

    it("blocks AUDITOR, ACCOUNTANT, all TELLER roles, and unknown roles from modifying settings", () => {
      for (const role of ["AUDITOR", "ACCOUNTANT", "MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "UNKNOWN_ROLE", undefined]) {
        expect(() => sanitizeSettingsPayloadForActor({ branding: {} }, role)).toThrow(/SETTINGS_UNAUTHORIZED/);
      }
    });
  });

  describe("3. Operational Profiles & Transfer Approval Invariants", () => {
    it("denies retired or unknown operational profiles by default (fail-closed)", () => {
      expect(canRecordCommercialSales("EMPLOYEE", "unknown_prof").allowed).toBe(false);
      expect(canRecordCommercialServices("EMPLOYEE", "unknown_prof").allowed).toBe(false);
      expect(canOperateCashTill("EMPLOYEE", "unknown_prof").allowed).toBe(false);

      expect(canRecordCommercialSales("EMPLOYEE", "manager").allowed).toBe(false);
      expect(canRecordCommercialServices("EMPLOYEE", "manager").allowed).toBe(false);
      expect(canOperateCashTill("EMPLOYEE", "manager").allowed).toBe(false);
    });

    it("allows vendeur/polyvalent sales/services without unlocking cash or admin rights", () => {
      expect(canRecordCommercialSales("EMPLOYEE", "vendeur").allowed).toBe(true);
      expect(canRecordCommercialServices("EMPLOYEE", "vendeur").allowed).toBe(false);
      expect(canOperateCashTill("EMPLOYEE", "vendeur").allowed).toBe(false);

      expect(canRecordCommercialSales("EMPLOYEE", "polyvalent").allowed).toBe(true);
      expect(canRecordCommercialServices("EMPLOYEE", "polyvalent").allowed).toBe(true);
      expect(canOperateCashTill("EMPLOYEE", "polyvalent").allowed).toBe(false);
    });

    it("enforces MASTER_HEAD_TELLER and HEAD_TELLER cannot approve internal transfers while retaining till supervision", () => {
      expect(canApproveInternalTransferRole("MASTER_HEAD_TELLER")).toBe(false);
      expect(canApproveInternalTransferRole("HEAD_TELLER")).toBe(false);
      expect(canApproveInternalTransferRole("OWNER")).toBe(true);
      expect(canApproveInternalTransferRole("MANAGER")).toBe(true);
      expect(canSuperviseTillLifecycleRole("MASTER_HEAD_TELLER")).toBe(true);
    });
  });

  describe("4. RolesPermissionsSection UI Guard (SUPER_ADMIN Only)", () => {
    it("hides role creation section from OWNER and all non-SUPER_ADMIN roles and renders it only for SUPER_ADMIN", () => {
      for (const blockedRole of ["OWNER", "ADMIN", "MANAGER", "ACCOUNTANT", "AUDITOR", "HEAD_TELLER", "EMPLOYEE"] as const) {
        PermissionService.init(blockedRole, [], {} as any, "STARTER", "ACTIVE", "biz_test");
        const html = renderToStaticMarkup(React.createElement(RolesPermissionsSection, { currentRole: blockedRole }));
        expect(html).toContain('data-testid="roles-superadmin-only-denied"');
        expect(html).not.toContain('id="roles-permissions-management-center"');
        expect(html).not.toContain("Créer un Rôle");
      }

      PermissionService.init("SUPER_ADMIN", ["all"], {} as any, "ENTERPRISE", "ACTIVE", "PLATFORM_GLOBAL");
      const superAdminHtml = renderToStaticMarkup(
        React.createElement(RolesPermissionsSection, { currentRole: "SUPER_ADMIN" })
      );
      expect(superAdminHtml).toContain('id="roles-permissions-management-center"');
      expect(superAdminHtml).toContain("Créer un Rôle");
      expect(superAdminHtml).not.toContain('data-testid="roles-superadmin-only-denied"');
    });

    it("hides ROLES navigation item and dashboard check pill from OWNER while showing both to SUPER_ADMIN", () => {
      const ownerNavIds = SETTINGS_CATEGORIES.flatMap((c) => c.items)
        .filter((i) => isSettingsSectionAuthorized(i.id, "OWNER"))
        .map((i) => i.id);
      const superAdminNavIds = SETTINGS_CATEGORIES.flatMap((c) => c.items)
        .filter((i) => isSettingsSectionAuthorized(i.id, "SUPER_ADMIN"))
        .map((i) => i.id);

      expect(ownerNavIds).not.toContain("ROLES");
      expect(superAdminNavIds).toContain("ROLES");

      const ownerDashboardHtml = renderToStaticMarkup(
        React.createElement(SettingsHomeDashboard, { onNavigate: vi.fn(), currentRole: "OWNER" })
      );
      expect(ownerDashboardHtml).not.toContain("Matrice des Rôles &amp; RBAC");
      expect(ownerDashboardHtml).not.toContain("Matrice des Rôles & RBAC");

      const superAdminDashboardHtml = renderToStaticMarkup(
        React.createElement(SettingsHomeDashboard, { onNavigate: vi.fn(), currentRole: "SUPER_ADMIN" })
      );
      expect(superAdminDashboardHtml).toContain("Matrice des Rôles");
    });
  });
});
