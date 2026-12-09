import { describe, it, expect } from "vitest";
import {
  isSettingsSectionAuthorized,
  SettingsSection,
} from "../../../components/admin/settings/BusinessAdministrationCenter";
import { sanitizeSettingsPayloadForActor } from "../../../services/business/BusinessAdministrationRepository";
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
        expected: { OVERVIEW: true, USER_PROFILE: true, PROFILE: true, ROLES: true, PAYROLL_POLICIES: true, FEATURES: true, SECURITY: true, AUDIT: true, AI: true },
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
    it("allows OWNER to save tenant roleModuleMatrix while stripping SUPER_ADMIN/SYSTEM keys, reserved customRoles, and global features/subscription", () => {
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
      expect(sanitized.customRoles).toEqual([{ id: "CASH_AUDITOR_CUSTOM", label: "Custom" }]);
    });

    it("preserves full global settings payload for SUPER_ADMIN", () => {
      const payload = { features: { ai_cfo: true }, subscription: { plan: "ENTERPRISE" } };
      const sanitized = sanitizeSettingsPayloadForActor(payload, "SUPER_ADMIN");
      expect(sanitized.features).toEqual({ ai_cfo: true });
      expect(sanitized.subscription).toEqual({ plan: "ENTERPRISE" });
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
});
