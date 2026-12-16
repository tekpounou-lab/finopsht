import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PermissionService } from "../../../services/PermissionService";
import {
  SubscriptionAccessControl,
  SelfScopedSubscriptionContext,
} from "../../../services/security/SubscriptionAccessControl";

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

describe("Gate 17D.2C-R2 — Employee Own Payroll Access (Unit & RBAC Matrix)", () => {
  beforeEach(() => {
    PermissionService.init("EMPLOYEE", [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
  });

  afterEach(() => {
    PermissionService.init("EMPLOYEE", [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
  });

  it("1. EMPLOYEE with valid self-scoped payroll context is ALLOWED", () => {
    const scope: SelfScopedSubscriptionContext = {
      selfScoped: true,
      actorEmployeeId: "emp_1",
      queryEmployeeIdFilter: "emp_1",
      queryBusinessIdFilter: "biz_a",
      isAuthenticated: true,
    };

    const res = withProductionGatekeeper(() =>
      SubscriptionAccessControl.evaluateSubscription(
        "payroll_records",
        "biz_a",
        "biz_a",
        "EMPLOYEE",
        scope
      )
    );
    expect(res.allowed).toBe(true);
    expect(res.enforcedTenantId).toBe("biz_a");
    expect(PermissionService.can("payroll.view_own")).toBe(true);
    expect(PermissionService.can("payroll.view")).toBe(false);
  });

  it("2. EMPLOYEE without reliable employeeId is DENIED (fail-closed)", () => {
    for (const badId of ["", "emp_default", "undefined", "null"]) {
      const scope: SelfScopedSubscriptionContext = {
        selfScoped: true,
        actorEmployeeId: badId,
        queryEmployeeIdFilter: badId,
        queryBusinessIdFilter: "biz_a",
        isAuthenticated: true,
      };
      const res = withProductionGatekeeper(() =>
        SubscriptionAccessControl.evaluateSubscription(
          "payroll_records",
          "biz_a",
          "biz_a",
          "EMPLOYEE",
          scope
        )
      );
      expect(res.allowed).toBe(false);
    }
  });

  it("3. EMPLOYEE with employeeId filter different from actor identity is DENIED", () => {
    const scope: SelfScopedSubscriptionContext = {
      selfScoped: true,
      actorEmployeeId: "emp_1",
      queryEmployeeIdFilter: "emp_other",
      queryBusinessIdFilter: "biz_a",
      isAuthenticated: true,
    };
    const res = withProductionGatekeeper(() =>
      SubscriptionAccessControl.evaluateSubscription(
        "payroll_records",
        "biz_a",
        "biz_a",
        "EMPLOYEE",
        scope
      )
    );
    expect(res.allowed).toBe(false);
  });

  it("4. EMPLOYEE without employeeId filter in query is DENIED", () => {
    const scope: SelfScopedSubscriptionContext = {
      selfScoped: true,
      actorEmployeeId: "emp_1",
      queryEmployeeIdFilter: "",
      queryBusinessIdFilter: "biz_a",
      isAuthenticated: true,
    };
    const res = withProductionGatekeeper(() =>
      SubscriptionAccessControl.evaluateSubscription(
        "payroll_records",
        "biz_a",
        "biz_a",
        "EMPLOYEE",
        scope
      )
    );
    expect(res.allowed).toBe(false);
  });

  it("5. EMPLOYEE with missing or cross-tenant business_id filter is DENIED", () => {
    const missingBiz: SelfScopedSubscriptionContext = {
      selfScoped: true,
      actorEmployeeId: "emp_1",
      queryEmployeeIdFilter: "emp_1",
      queryBusinessIdFilter: "",
      isAuthenticated: true,
    };
    const crossTenant: SelfScopedSubscriptionContext = {
      selfScoped: true,
      actorEmployeeId: "emp_1",
      queryEmployeeIdFilter: "emp_1",
      queryBusinessIdFilter: "biz_b",
      isAuthenticated: true,
    };

    expect(
      withProductionGatekeeper(() =>
        SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_a", "biz_a", "EMPLOYEE", missingBiz)
      ).allowed
    ).toBe(false);

    expect(
      withProductionGatekeeper(() =>
        SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_b", "biz_a", "EMPLOYEE", crossTenant)
      ).allowed
    ).toBe(false);
  });

  it("6. EMPLOYEE attempting global payroll_records or emp_payroll_records prefix bypass is DENIED", () => {
    const globalRes = withProductionGatekeeper(() =>
      SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_a", "biz_a", "EMPLOYEE")
    );
    const prefixBypassRes = withProductionGatekeeper(() =>
      SubscriptionAccessControl.evaluateSubscription("emp_payroll_records:biz_a:emp_1", "biz_a", "biz_a", "EMPLOYEE")
    );
    expect(globalRes.allowed).toBe(false);
    expect(prefixBypassRes.allowed).toBe(false);
  });

  it("7-9. EMPLOYEE requesting payroll.calculate, payroll.approve, or payroll.lock is DENIED", () => {
    expect(PermissionService.can("payroll.view")).toBe(false);
    expect(PermissionService.can("payroll.read")).toBe(false);
    expect(PermissionService.can("payroll.calculate")).toBe(false);
    expect(PermissionService.can("payroll.approve")).toBe(false);
    expect(PermissionService.can("payroll.lock")).toBe(false);
  });

  it("10-13. OWNER, MANAGER, ACCOUNTANT, and AUDITOR retain unchanged payroll permissions", () => {
    // OWNER
    PermissionService.init("OWNER", ["view_payroll", "manage_payroll", "lock_payroll"], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
    expect(PermissionService.can("payroll.view")).toBe(true);
    expect(
      withProductionGatekeeper(() =>
        SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_a", "biz_a", "OWNER")
      ).allowed
    ).toBe(true);

    // MANAGER
    PermissionService.init("MANAGER", ["view_payroll"], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
    expect(PermissionService.can("payroll.view")).toBe(true);
    expect(
      withProductionGatekeeper(() =>
        SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_a", "biz_a", "MANAGER")
      ).allowed
    ).toBe(true);

    // ACCOUNTANT (view allowed, calculate denied)
    PermissionService.init("ACCOUNTANT", ["view_payroll"], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
    expect(PermissionService.can("payroll.view")).toBe(true);
    expect(PermissionService.can("payroll.calculate")).toBe(false);
    expect(
      withProductionGatekeeper(() =>
        SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_a", "biz_a", "ACCOUNTANT")
      ).allowed
    ).toBe(true);

    // AUDITOR (read-only: mutations denied)
    PermissionService.init("AUDITOR", ["view_payroll"], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
    expect(PermissionService.can("payroll.view")).toBe(true);
    expect(PermissionService.can("payroll.calculate")).toBe(false);
    expect(PermissionService.can("payroll.approve")).toBe(false);
    expect(PermissionService.can("payroll.lock")).toBe(false);
  });

  it("14. Teller roles receive ZERO new payroll capabilities (including payroll.view_own)", () => {
    const tellerRoles = ["JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER", "MASTER_HEAD_TELLER", "TELLER"];
    for (const role of tellerRoles) {
      PermissionService.init(role, [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
      expect(PermissionService.can("payroll.view")).toBe(false);
      expect(PermissionService.can("payroll.view_own")).toBe(false);
      expect(PermissionService.can("payroll.calculate")).toBe(false);
      expect(PermissionService.can("payroll.approve")).toBe(false);
      expect(PermissionService.can("payroll.lock")).toBe(false);

      const scope: SelfScopedSubscriptionContext = {
        selfScoped: true,
        actorEmployeeId: "emp_teller",
        queryEmployeeIdFilter: "emp_teller",
        queryBusinessIdFilter: "biz_a",
        isAuthenticated: true,
      };
      const res = withProductionGatekeeper(() =>
        SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_a", "biz_a", role, scope)
      );
      expect(res.allowed).toBe(false);
    }
  });

  it("15. Unknown, empty, null, or unauthenticated role is DENIED (fail-closed)", () => {
    const scope: SelfScopedSubscriptionContext = {
      selfScoped: true,
      actorEmployeeId: "emp_1",
      queryEmployeeIdFilter: "emp_1",
      queryBusinessIdFilter: "biz_a",
      isAuthenticated: true,
    };

    for (const badRole of [null, "", "UNKNOWN", "GUEST", "INVALID_ROLE"]) {
      PermissionService.init(badRole || "", [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
      expect(PermissionService.can("payroll.view")).toBe(false);
      expect(PermissionService.can("payroll.view_own")).toBe(false);

      const res = withProductionGatekeeper(() =>
        SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_a", "biz_a", badRole, scope)
      );
      expect(res.allowed).toBe(false);
    }

    // Unauthenticated EMPLOYEE with valid scope is also denied
    PermissionService.init("EMPLOYEE", [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
    const unauthRes = withProductionGatekeeper(() =>
      SubscriptionAccessControl.evaluateSubscription("payroll_records", "biz_a", "biz_a", "EMPLOYEE", {
        ...scope,
        isAuthenticated: false,
      })
    );
    expect(unauthRes.allowed).toBe(false);
  });

  it("16. MyPayrollSection contains NO redundant unfiltered emp_payroll_records Firestore subscription", () => {
    const filePath = path.resolve(process.cwd(), "src/pages/employee/components/MyPayrollSection.tsx");
    const content = fs.readFileSync(filePath, "utf8");
    expect(content).not.toContain("emp_payroll_records");
    expect(content).not.toContain("realtimeManager.subscribe");
    expect(content).not.toContain('collection(db, "payroll_records")');
  });
});
