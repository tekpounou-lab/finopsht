import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const mockGetDocs = vi.fn();
vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return {
    ...actual,
    getDocs: (...args: any[]) => mockGetDocs(...args),
  };
});

import { resolveBusinessContextScopes } from "../../../contexts/BusinessContext";
import { canMountGlobalLedgerListener } from "../../../hooks/useRealtimeEnterpriseSync";
import { classifyLedgerReadError } from "../../../repositories/LedgerRepository";
import { EmployeeRepository } from "../../../repositories/EmployeeRepository";
import { PermissionService } from "../../../services/PermissionService";
import { SubscriptionAccessControl } from "../../../services/security/SubscriptionAccessControl";

function withProductionGatekeeper<T>(fn: () => T): T {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevVitest = process.env.VITEST;
  try {
    delete process.env.VITEST;
    process.env.NODE_ENV = "production";
    return fn();
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevVitest !== undefined) {
      process.env.VITEST = prevVitest;
    }
  }
}

describe("Gate 17D.2F-R — Targeted P1 Remediation & Teller Protection Suite", () => {
  beforeEach(() => {
    PermissionService.init("EMPLOYEE", [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
  });

  describe("D1. BusinessContext Fail-Closed Allowlist Matrix (19 roles)", () => {
    const BIZ = "biz_a";

    const expectedMatrix: Array<{
      role: string | null | undefined;
      hrPayroll: boolean;
      adminManager: boolean;
      analyticsReader: boolean;
      ledger: boolean;
    }> = [
      { role: "OWNER", hrPayroll: true, adminManager: true, analyticsReader: true, ledger: true },
      { role: "OWNER_ADMIN", hrPayroll: true, adminManager: true, analyticsReader: true, ledger: true },
      { role: "SUPER_ADMIN", hrPayroll: true, adminManager: true, analyticsReader: true, ledger: true },
      { role: "ADMIN", hrPayroll: true, adminManager: true, analyticsReader: true, ledger: true },
      { role: "MANAGER", hrPayroll: true, adminManager: true, analyticsReader: true, ledger: true },
      { role: "ACCOUNTANT", hrPayroll: true, adminManager: false, analyticsReader: true, ledger: true },
      { role: "AUDITOR", hrPayroll: true, adminManager: false, analyticsReader: true, ledger: true },
      { role: "HR_PAYROLL", hrPayroll: true, adminManager: false, analyticsReader: true, ledger: false },
      { role: "DIRECTOR", hrPayroll: false, adminManager: false, analyticsReader: true, ledger: false },
      { role: "HR_MANAGER", hrPayroll: false, adminManager: false, analyticsReader: true, ledger: false },
      { role: "EMPLOYEE", hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
      { role: "JUNIOR_TELLER", hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
      { role: "SENIOR_TELLER", hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
      { role: "HEAD_TELLER", hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
      { role: "MASTER_HEAD_TELLER", hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
      { role: null, hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
      { role: undefined, hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
      { role: "", hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
      { role: "UNKNOWN_ROLE", hrPayroll: false, adminManager: false, analyticsReader: false, ledger: false },
    ];

    it("resolves exact canonical fail-closed scopes for all 19 roles (salary_advances, payroll_bonuses, payroll_deductions, invitations, invoices, ledger_transactions)", () => {
      for (const row of expectedMatrix) {
        const scopes = resolveBusinessContextScopes(row.role, BIZ);
        expect(scopes.hrPayrollBusinessId, `hrPayroll for ${String(row.role)}`).toBe(
          row.hrPayroll ? BIZ : undefined
        );
        expect(scopes.adminManagerBusinessId, `adminManager (invitations) for ${String(row.role)}`).toBe(
          row.adminManager ? BIZ : undefined
        );
        expect(scopes.analyticsReaderBusinessId, `analyticsReader (invoices) for ${String(row.role)}`).toBe(
          row.analyticsReader ? BIZ : undefined
        );
        expect(scopes.ledgerBusinessId, `ledger_transactions for ${String(row.role)}`).toBe(
          row.ledger ? BIZ : undefined
        );
      }
    });

    it("returns all undefined when activeBusinessId is undefined", () => {
      const scopes = resolveBusinessContextScopes("OWNER", undefined);
      expect(scopes).toEqual({
        hrPayrollBusinessId: undefined,
        adminManagerBusinessId: undefined,
        analyticsReaderBusinessId: undefined,
        ledgerBusinessId: undefined,
      });
    });
  });

  describe("D2. Grand Livre RBAC Consistency & Error Classification", () => {
    it("keeps canMountGlobalLedgerListener strictly aligned with accounting.view & SubscriptionAccessControl", () => {
      const allowedRoles = ["SUPER_ADMIN", "OWNER", "OWNER_ADMIN", "ADMIN", "MANAGER", "ACCOUNTANT", "AUDITOR"];
      for (const role of allowedRoles) {
        PermissionService.init(role, ["view_ledger"], { accounting: true } as any, "ENTERPRISE", "ACTIVE", "biz_a");
        expect(canMountGlobalLedgerListener(role)).toBe(true);
        expect(PermissionService.can("accounting.view"), `accounting.view for ${role}`).toBe(true);
        const subCheck = withProductionGatekeeper(() =>
          SubscriptionAccessControl.evaluateSubscription("ledger_transactions", "biz_a", "biz_a", role)
        );
        expect(subCheck.allowed, `SubscriptionAccessControl ledger_transactions for ${role}`).toBe(true);
      }

      const deniedRoles = [
        "JUNIOR_TELLER",
        "SENIOR_TELLER",
        "HEAD_TELLER",
        "MASTER_HEAD_TELLER",
        "TELLER",
        "HR_PAYROLL",
        "HR_MANAGER",
        "DIRECTOR",
        "EMPLOYEE",
        "",
        null,
        undefined,
        "UNKNOWN_ROLE",
      ];
      for (const role of deniedRoles) {
        expect(canMountGlobalLedgerListener(role), `canMountGlobalLedgerListener for ${String(role)}`).toBe(false);
      }
    });

    it("classifies frontend Access denied errors as PERMISSION_DENIED while preserving NETWORK and failed-precondition", () => {
      const frontendDenial = classifyLedgerReadError(
        new Error('Access denied to collection "ledger_transactions" for role "JUNIOR_TELLER". Missing capability "accounting.view".')
      );
      expect(frontendDenial.category).toBe("PERMISSION_DENIED");
      expect(frontendDenial.retryable).toBe(false);

      const firestoreDenial = classifyLedgerReadError({ code: "permission-denied", message: "Missing or insufficient permissions." });
      expect(firestoreDenial.category).toBe("PERMISSION_DENIED");

      const networkErr = classifyLedgerReadError({ code: "unavailable", message: "The service is currently unavailable." });
      expect(networkErr.category).toBe("NETWORK");
      expect(networkErr.retryable).toBe(true);

      const failedPrecondition = classifyLedgerReadError({
        code: "failed-precondition",
        message: "The query requires an index.",
      });
      expect(failedPrecondition.category).toBe("UNEXPECTED");
      expect(failedPrecondition.code).toBe("failed-precondition");
    });
  });

  describe("D3. EmployeeRepository.listAll Fail-Closed Guards & Caller Verification", () => {
    it("allows authorized directory readers and blocks Tellers, DIRECTOR, HR_MANAGER, EMPLOYEE, unknown, and missing businessId BEFORE getDocs", async () => {
      mockGetDocs.mockReset();

      for (const allowed of [
        "SUPER_ADMIN",
        "OWNER",
        "OWNER_ADMIN",
        "ADMIN",
        "MANAGER",
        "ACCOUNTANT",
        "HR_PAYROLL",
        "AUDITOR",
        "SUPERVISOR",
      ]) {
        expect(EmployeeRepository.canListAll(allowed), `canListAll(${allowed})`).toBe(true);
      }

      const deniedRoles: Array<string | null | undefined> = [
        "JUNIOR_TELLER",
        "SENIOR_TELLER",
        "HEAD_TELLER",
        "MASTER_HEAD_TELLER",
        "TELLER",
        "DIRECTOR",
        "HR_MANAGER",
        "EMPLOYEE",
        "UNKNOWN_ROLE",
        "",
        null,
      ];

      for (const role of deniedRoles) {
        expect(EmployeeRepository.canListAll(role), `canListAll(${String(role)})`).toBe(false);
        await expect(EmployeeRepository.listAll("biz_a", role)).rejects.toThrow(/PERMISSION_DENIED/);
      }

      // Missing businessId must also reject before getDocs
      await expect(EmployeeRepository.listAll("", "OWNER")).rejects.toThrow(/MISSING_BUSINESS_ID/);
      await expect(EmployeeRepository.listAll(undefined, "OWNER")).rejects.toThrow(/MISSING_BUSINESS_ID/);

      // Critical guarantee: zero Firestore getDocs calls executed for any denied/invalid case
      expect(mockGetDocs).not.toHaveBeenCalled();
    });

    it("verifies CashConsole, CashManagementRepository, BulkTransactionImportDialog, and OrganizationBulkImportModal all guard EmployeeRepository.listAll", () => {
      const callerFiles = [
        "src/components/cash/CashConsole.tsx",
        "src/repositories/CashManagementRepository.ts",
        "src/components/ledger/BulkTransactionImportDialog.tsx",
        "src/components/org/components/OrganizationBulkImportModal.tsx",
      ];
      for (const rel of callerFiles) {
        const content = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
        expect(content, `${rel} must guard EmployeeRepository.listAll with EmployeeRepository.canListAll`).toContain(
          "EmployeeRepository.canListAll("
        );
      }
    });
  });

  describe("Addendum — Individual Teller Role Protection (Preserved Cash Ops + Zero Privilege Escalation)", () => {
    const tellerSpecs = [
      {
        role: "JUNIOR_TELLER",
        cashOperate: true,
        cashTransfer: false,
        cashSupervise: false,
        transferApprove: false,
      },
      {
        role: "SENIOR_TELLER",
        cashOperate: true,
        cashTransfer: true,
        cashSupervise: false,
        transferApprove: false,
      },
      {
        role: "HEAD_TELLER",
        cashOperate: true,
        cashTransfer: true,
        cashSupervise: true,
        transferApprove: false,
      },
      {
        role: "MASTER_HEAD_TELLER",
        cashOperate: true,
        cashTransfer: true,
        cashSupervise: true,
        transferApprove: false,
      },
    ];

    for (const spec of tellerSpecs) {
      it(`${spec.role}: preserves legitimate cash & attendance operations while blocking HR/invitations/employees/GL/transfer-approval`, () => {
        PermissionService.init(
          spec.role,
          ["cash.operate", "cash.transfer", "cash.supervise"],
          { cash: true, attendance: true, accounting: true, payroll: true } as any,
          "ENTERPRISE",
          "ACTIVE",
          "biz_a"
        );

        // 1. Preserved legitimate operational capabilities
        expect(PermissionService.can("cash.operate")).toBe(spec.cashOperate);
        expect(PermissionService.can("cash.transfer")).toBe(spec.cashTransfer);
        expect(PermissionService.can("cash.supervise")).toBe(spec.cashSupervise);
        expect(PermissionService.can("attendance.record_self")).toBe(true);

        // 2. Strict security boundaries (NEVER transfer approval, NEVER accounting/payroll/directory)
        expect(PermissionService.can("transfer.approve")).toBe(spec.transferApprove);
        expect(PermissionService.can("transfer.reject")).toBe(false);
        expect(PermissionService.can("accounting.view")).toBe(false);
        expect(PermissionService.can("payroll.view")).toBe(false);
        expect(PermissionService.can("payroll.view_own")).toBe(false);
        expect(canMountGlobalLedgerListener(spec.role)).toBe(false);
        expect(EmployeeRepository.canListAll(spec.role)).toBe(false);

        const scopes = resolveBusinessContextScopes(spec.role, "biz_a");
        expect(scopes.hrPayrollBusinessId).toBeUndefined();
        expect(scopes.adminManagerBusinessId).toBeUndefined();
        expect(scopes.analyticsReaderBusinessId).toBeUndefined();
        expect(scopes.ledgerBusinessId).toBeUndefined();
      });
    }
  });
});
