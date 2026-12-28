import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "fs";
import path from "path";
import {
  TENANT_WIDE_ATTENDANCE_READER_ROLES,
  SCOPED_SUPERVISION_ATTENDANCE_ROLES,
  isTenantWideAttendanceReaderRole,
  isScopedSupervisionAttendanceRole,
  classifyAttendanceReadError,
  resolveActorScopedTeam,
  canActorReadAttendanceRecord,
} from "../../../domains/attendance/scopedAttendancePolicy";
import { ServerAttendanceService } from "../../../domains/attendance/ServerAttendanceService";
import { getTodayInBusinessTimezone } from "../../../domains/attendance/manualOverrideCalculator";
import { SupervisorWorkspaceSection } from "../../../pages/employee/components/SupervisorWorkspaceSection";
import { TrustedAttendanceActor } from "../../../domains/attendance/AttendanceAuthorizationService";

vi.mock("../../../repositories/LeaveRepository", () => ({
  LeaveRepository: {
    evaluateLeave: vi.fn().mockResolvedValue({ success: true }),
  },
}));

function makeActor(overrides: Partial<TrustedAttendanceActor> = {}): TrustedAttendanceActor {
  return {
    uid: "uid_actor",
    email: "actor@finops.ht",
    displayName: "Actor",
    role: "SUPERVISOR",
    business_id: "biz_alpha",
    businessId: "biz_alpha",
    isSuperAdmin: false,
    employeeId: "emp_sup_a",
    branchId: "br_a",
    departmentId: "dept_ops",
    authorizedBranchIds: null,
    authorizedDepartmentIds: null,
    authorizedTeamIds: null,
    delegatedEmployeeIds: null,
    delegatedBranchIds: null,
    explicitAttendanceDelegation: false,
    status: "ACTIVE",
    ...overrides,
  };
}

function makeFakeAdminDb(collections: Record<string, Array<{ id: string; data: Record<string, any> }>>) {
  const buildQuery = (
    name: string,
    filters: Array<{ field: string; op: string; val: any }> = [],
    order?: { field: string; dir: "asc" | "desc" },
    limitCount?: number
  ) => ({
    where(field: string, op: string, val: any) {
      return buildQuery(name, [...filters, { field, op, val }], order, limitCount);
    },
    orderBy(field: string, dir: "asc" | "desc" = "asc") {
      return buildQuery(name, filters, { field, dir }, limitCount);
    },
    limit(n: number) {
      return buildQuery(name, filters, order, n);
    },
    async get() {
      let rows = (collections[name] || []).filter((d) =>
        filters.every((f) => {
          const v = d.data[f.field];
          if (f.op === "==") return v === f.val;
          if (f.op === ">=") return String(v ?? "") >= String(f.val);
          if (f.op === "<=") return String(v ?? "") <= String(f.val);
          return false;
        })
      );
      if (order) {
        rows = [...rows].sort((a, b) => {
          const av = String(a.data[order.field] ?? "");
          const bv = String(b.data[order.field] ?? "");
          return order.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      if (typeof limitCount === "number") rows = rows.slice(0, limitCount);
      const docs = rows.map((d) => ({
        id: d.id,
        exists: true,
        data: () => ({ ...d.data }),
      }));
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
      };
    },
  });

  return {
    collection(name: string) {
      return {
        doc(id: string) {
          return {
            async get() {
              const found = (collections[name] || []).find((d) => d.id === id);
              return {
                id,
                exists: Boolean(found),
                data: () => (found ? { ...found.data } : undefined),
              };
            },
          };
        },
        where(field: string, op: string, val: any) {
          return buildQuery(name, [{ field, op, val }]);
        },
        orderBy(field: string, dir: "asc" | "desc" = "asc") {
          return buildQuery(name, [], { field, dir });
        },
        limit(n: number) {
          return buildQuery(name, [], undefined, n);
        },
        async get() {
          return buildQuery(name).get();
        },
      };
    },
  } as any;
}

const tenantEmployees = [
  { id: "emp_owner", business_id: "biz_alpha", role: "OWNER", branchId: "br_a", departmentId: "dept_exec", name: "Owner Alpha" },
  { id: "emp_mgr_a", business_id: "biz_alpha", role: "MANAGER", branchId: "br_a", departmentId: "dept_ops", firebase_uid: "uid_mgr_a", name: "Manager A" },
  { id: "emp_sup_a", business_id: "biz_alpha", role: "SUPERVISOR", branchId: "br_a", departmentId: "dept_ops", firebase_uid: "uid_sup_a", name: "Supervisor A" },
  { id: "emp_staff_a1", business_id: "biz_alpha", role: "EMPLOYEE", branchId: "br_a", departmentId: "dept_ops", managerId: "emp_sup_a", name: "Staff A1" },
  { id: "emp_staff_a_other_dept", business_id: "biz_alpha", role: "EMPLOYEE", branchId: "br_a", departmentId: "dept_fin", name: "Staff A Fin" },
  { id: "emp_staff_b_same_dept", business_id: "biz_alpha", role: "EMPLOYEE", branchId: "br_b", departmentId: "dept_ops", name: "Staff B Ops" },
  { id: "emp_other_tenant", business_id: "biz_beta", role: "EMPLOYEE", branchId: "br_a", departmentId: "dept_ops", name: "Beta Staff" },
];

describe("GATE ATTENDANCE-PLANNING-02A — Scoped Attendance Policy & Server Endpoint", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("1. Role routing mirrors firestore.rules:370-372 strictly (no broadening)", () => {
    expect(isTenantWideAttendanceReaderRole("OWNER")).toBe(true);
    expect(isTenantWideAttendanceReaderRole("SUPER_ADMIN")).toBe(true);
    expect(isTenantWideAttendanceReaderRole("ACCOUNTANT")).toBe(true);
    expect(isTenantWideAttendanceReaderRole("AUDITOR")).toBe(true);
    expect(isTenantWideAttendanceReaderRole("HR_MANAGER")).toBe(true);

    // MANAGER, SUPERVISOR, TEAM_LEADER MUST NOT run tenant-wide Firestore list queries
    expect(isTenantWideAttendanceReaderRole("MANAGER")).toBe(false);
    expect(isTenantWideAttendanceReaderRole("SUPERVISOR")).toBe(false);
    expect(isTenantWideAttendanceReaderRole("TEAM_LEADER")).toBe(false);
    expect(isScopedSupervisionAttendanceRole("MANAGER")).toBe(true);
    expect(isScopedSupervisionAttendanceRole("SUPERVISOR")).toBe(true);
    expect(isScopedSupervisionAttendanceRole("TEAM_LEADER")).toBe(true);

    // Self-only roles remain excluded from both tenant-wide and supervision sets
    for (const r of ["HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "EMPLOYEE", "CFO", "KIOSK"]) {
      expect(TENANT_WIDE_ATTENDANCE_READER_ROLES.has(r)).toBe(false);
      expect(SCOPED_SUPERVISION_ATTENDANCE_ROLES.has(r)).toBe(false);
    }
  });

  it("2. OWNER sees full tenant scope (and never cross-tenant biz_beta)", () => {
    const owner = makeActor({ uid: "uid_owner", role: "OWNER", employeeId: "emp_owner", branchId: null });
    const scope = resolveActorScopedTeam(owner, tenantEmployees);
    expect(scope.allowed).toBe(true);
    expect(scope.isFullTenant).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_staff_b_same_dept")).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_other_tenant")).toBe(false);

    expect(canActorReadAttendanceRecord(owner, scope, { business_id: "biz_beta", employeeId: "emp_other_tenant" })).toBe(false);
    expect(canActorReadAttendanceRecord(owner, scope, { business_id: "biz_alpha", employeeId: "emp_staff_b_same_dept" })).toBe(true);
  });

  it("3. MANAGER is limited to authorized branch(es) + self (never other branch or OWNER)", () => {
    const mgr = makeActor({
      uid: "uid_mgr_a",
      role: "MANAGER",
      employeeId: "emp_mgr_a",
      branchId: "br_a",
      departmentId: null,
    });
    const scope = resolveActorScopedTeam(mgr, tenantEmployees);
    expect(scope.allowed).toBe(true);
    expect(scope.isFullTenant).toBe(false);
    expect(scope.allowedEmployeeIds.has("emp_mgr_a")).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_staff_a1")).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_staff_a_other_dept")).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_staff_b_same_dept")).toBe(false);
    expect(scope.allowedEmployeeIds.has("emp_owner")).toBe(false);
    expect(scope.allowedEmployeeIds.has("emp_other_tenant")).toBe(false);

    // Defense-in-depth on denormalized branchId on attendance record itself
    expect(
      canActorReadAttendanceRecord(mgr, scope, {
        business_id: "biz_alpha",
        employeeId: "emp_staff_a1",
        branchId: "br_b",
      })
    ).toBe(false);
  });

  it("4. SUPERVISOR includes self, blocks cross-branch leak via departmentId, and blocks OWNER", () => {
    const sup = makeActor({
      uid: "uid_sup_a",
      role: "SUPERVISOR",
      employeeId: "emp_sup_a",
      branchId: "br_a",
      departmentId: "dept_ops",
    });
    const scope = resolveActorScopedTeam(sup, tenantEmployees);
    expect(scope.allowed).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_sup_a")).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_staff_a1")).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_staff_a_other_dept")).toBe(false);
    expect(scope.allowedEmployeeIds.has("emp_staff_b_same_dept")).toBe(false);
    expect(scope.allowedEmployeeIds.has("emp_owner")).toBe(false);
    expect(scope.allowedEmployeeIds.has("emp_other_tenant")).toBe(false);
  });

  it("5. Non-supervision roles (incl. ACCOUNTANT, HEAD_TELLER, MASTER_HEAD_TELLER, EMPLOYEE) denied on /scoped", () => {
    for (const role of ["ACCOUNTANT", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "EMPLOYEE"]) {
      const actor = makeActor({ role: role as any });
      const scope = resolveActorScopedTeam(actor, tenantEmployees);
      expect(scope.allowed).toBe(false);
      expect(scope.code).toBe("FORBIDDEN_ATTENDANCE_ROLE");
    }
  });

  it("6. Missing scope or missing tenant fails closed", () => {
    const mgrNoBranch = makeActor({ role: "MANAGER", branchId: null, authorizedBranchIds: null });
    expect(resolveActorScopedTeam(mgrNoBranch, tenantEmployees)).toMatchObject({
      allowed: false,
      code: "MISSING_BRANCH_SCOPE",
    });

    const supNoScope = makeActor({
      uid: "uid_orphan_sup",
      employeeId: "emp_orphan_sup",
      role: "SUPERVISOR",
      branchId: null,
      departmentId: null,
      authorizedBranchIds: null,
      authorizedDepartmentIds: null,
      authorizedTeamIds: null,
    });
    expect(resolveActorScopedTeam(supNoScope, tenantEmployees)).toMatchObject({
      allowed: false,
      code: "SUPERVISOR_SCOPE_MISSING",
    });

    const noTenant = makeActor({ business_id: null, businessId: null });
    expect(resolveActorScopedTeam(noTenant, tenantEmployees)).toMatchObject({
      allowed: false,
      code: "MISSING_TENANT_CONTEXT",
    });
  });

  it("7. ServerAttendanceService.getScopedAttendanceWithAdmin returns supervisor self + team records & server-scoped leaves only", async () => {
    const adminDb = makeFakeAdminDb({
      users: [
        {
          id: "uid_sup_a",
          data: { role: "SUPERVISOR", business_id: "biz_alpha", employeeId: "emp_sup_a", branchId: "br_a", departmentId: "dept_ops" },
        },
      ],
      employees: tenantEmployees.map((e) => ({ id: e.id, data: e })),
      attendance_records: [
        { id: "att_sup_self", data: { business_id: "biz_alpha", employeeId: "emp_sup_a", branchId: "br_a", date: "2026-12-24", checkIn: "08:00", updatedAt: "2026-12-24T13:00:00Z" } },
        { id: "att_team_a1", data: { business_id: "biz_alpha", employeeId: "emp_staff_a1", branchId: "br_a", date: "2026-12-24", checkIn: "08:05", updatedAt: "2026-12-24T13:05:00Z" } },
        { id: "att_other_branch", data: { business_id: "biz_alpha", employeeId: "emp_staff_b_same_dept", branchId: "br_b", date: "2026-12-24", checkIn: "08:00" } },
        { id: "att_other_dept", data: { business_id: "biz_alpha", employeeId: "emp_staff_a_other_dept", branchId: "br_a", date: "2026-12-24", checkIn: "08:00" } },
        { id: "att_other_tenant", data: { business_id: "biz_beta", employeeId: "emp_other_tenant", branchId: "br_a", date: "2026-12-24", checkIn: "08:00" } },
      ],
      attendance_logs: [],
      leaves: [
        { id: "lv_team_a1", data: { business_id: "biz_alpha", employeeId: "emp_staff_a1", status: "PENDING" } },
        { id: "lv_other_branch", data: { business_id: "biz_alpha", employeeId: "emp_staff_b_same_dept", status: "PENDING" } },
        { id: "lv_other_dept", data: { business_id: "biz_alpha", employeeId: "emp_staff_a_other_dept", status: "PENDING" } },
        { id: "lv_other_tenant", data: { business_id: "biz_beta", employeeId: "emp_other_tenant", status: "PENDING" } },
      ],
      settings: [{ id: "biz_alpha", data: { timezone: "America/Port-au-Prince" } }],
    });

    const res = await ServerAttendanceService.getScopedAttendanceWithAdmin(adminDb, {
      uid: "uid_sup_a",
      email: "sup@finops.ht",
      role: "SUPERVISOR",
      business_id: "biz_alpha",
      isSuperAdmin: false,
    } as any);

    expect(res.records.map((r) => r.id).sort()).toEqual(["att_sup_self", "att_team_a1"]);
    expect(res.leaves.map((l) => l.id)).toEqual(["lv_team_a1"]);
    expect(res.allowedTeamEmployeeIds).toContain("emp_sup_a");
    expect(res.allowedTeamEmployeeIds).toContain("emp_staff_a1");
    expect(res.allowedTeamEmployeeIds).not.toContain("emp_staff_b_same_dept");
    expect(res.allowedTeamEmployeeIds).not.toContain("emp_other_tenant");
    expect(res.timezone).toBe("America/Port-au-Prince");
  });

  it("8. getScopedAttendanceWithAdmin refuses ACCOUNTANT & MANAGER-without-branch fail-closed", async () => {
    const adminDb = makeFakeAdminDb({
      users: [
        { id: "uid_acc", data: { role: "ACCOUNTANT", business_id: "biz_alpha", employeeId: "emp_acc" } },
        { id: "uid_mgr_noscope", data: { role: "MANAGER", business_id: "biz_alpha", employeeId: "emp_mgr_ns" } },
      ],
      employees: [
        { id: "emp_acc", data: { business_id: "biz_alpha", role: "ACCOUNTANT", firebase_uid: "uid_acc" } },
        { id: "emp_mgr_ns", data: { business_id: "biz_alpha", role: "MANAGER", firebase_uid: "uid_mgr_noscope" } },
      ],
      attendance_records: [],
      attendance_logs: [],
      leaves: [],
      settings: [],
    });

    await expect(
      ServerAttendanceService.getScopedAttendanceWithAdmin(adminDb, {
        uid: "uid_acc",
        email: "acc@finops.ht",
        role: "ACCOUNTANT",
        business_id: "biz_alpha",
        isSuperAdmin: false,
      } as any)
    ).rejects.toMatchObject({ code: "FORBIDDEN_ATTENDANCE_ROLE" });

    await expect(
      ServerAttendanceService.getScopedAttendanceWithAdmin(adminDb, {
        uid: "uid_mgr_noscope",
        email: "mgr@finops.ht",
        role: "MANAGER",
        business_id: "biz_alpha",
        isSuperAdmin: false,
      } as any)
    ).rejects.toMatchObject({ code: "MISSING_BRANCH_SCOPE" });
  });

  it("9. classifyAttendanceReadError never hides permission failures", () => {
    const fsErr = classifyAttendanceReadError({ code: "permission-denied", message: "Missing or insufficient permissions." });
    expect(fsErr.isPermissionError).toBe(true);
    expect(fsErr.code).toBe("permission-denied");

    const apiErr = classifyAttendanceReadError({ status: 403, code: "MISSING_BRANCH_SCOPE", message: "No branch scope" });
    expect(apiErr.isPermissionError).toBe(true);
    expect(apiErr.code).toBe("MISSING_BRANCH_SCOPE");

    const linkErr = classifyAttendanceReadError({ code: "MISSING_EMPLOYEE_LINK" });
    expect(linkErr.isPermissionError).toBe(true);
  });

  it("10. Timezone helper computes Haiti local date correctly around UTC midnight", () => {
    const eveningUtc = new Date("2026-12-25T02:30:00.000Z");
    expect(getTodayInBusinessTimezone("America/Port-au-Prince", eveningUtc)).toBe("2026-12-24");
  });
});

describe("SupervisorWorkspaceSection — Self-visibility, Timezone, Scoped Leaves & Error State", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("11. Includes supervisor self attendance in business timezone & blocks tenant-wide leave leakage", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T02:30:00.000Z")); // 2026-12-24 21:30 America/Port-au-Prince

    const supervisor = {
      id: "emp_sup_a",
      name: "Supervisor A",
      email: "sup@finops.ht",
      role: "SUPERVISOR" as any,
      business_id: "biz_alpha",
      branchId: "br_a",
      departmentId: "dept_ops",
    } as any;

    const html = renderToStaticMarkup(
      <SupervisorWorkspaceSection
        currentSupervisor={supervisor}
        employees={tenantEmployees as any}
        leaves={[
          { id: "lv_leak", business_id: "biz_alpha", employeeId: "emp_staff_b_same_dept", employeeName: "Leak Other Branch", type: "ANNUAL", startDate: "2026-12-26", endDate: "2026-12-28", reason: "Should NOT show", status: "PENDING" } as any,
        ]}
        scopedTeamLeaves={[
          { id: "lv_team", business_id: "biz_alpha", employeeId: "emp_staff_a1", employeeName: "Staff A1", type: "ANNUAL", startDate: "2026-12-26", endDate: "2026-12-27", reason: "Allowed leave", status: "PENDING" } as any,
          { id: "lv_self", business_id: "biz_alpha", employeeId: "emp_sup_a", employeeName: "Supervisor A", type: "SICK", startDate: "2026-12-28", endDate: "2026-12-28", reason: "Self leave", status: "PENDING" } as any,
        ]}
        allowedTeamEmployeeIds={["emp_sup_a", "emp_staff_a1"]}
        attendanceRecords={[
          { id: "att_self", business_id: "biz_alpha", employeeId: "emp_sup_a", date: "2026-12-24", checkIn: "20:00", realHours: 1.5, status: "ACTIVE" } as any,
        ]}
        businessTimezone="America/Port-au-Prince"
        shifts={[]}
        departments={[]}
        branches={[]}
        tw={{}}
      />
    );

    // Tenant-wide leave from other branch MUST NOT appear
    expect(html).not.toContain("Leak Other Branch");
    // Server-scoped team leave MUST appear
    expect(html).toContain("Staff A1");
    // Maker-checker self-approval guard remains active
    expect(html).toContain("Aval supérieur requis");
    // Supervisor self check-in counted on Haiti local date (2026-12-24) -> 1 présent(s) sur 2
    expect(html).toContain("1 présent(s) sur 2");
  });

  it("12. Renders explicit error alert & 'Indisponible' instead of fake empty list on permission error", () => {
    const supervisor = {
      id: "emp_mgr_a",
      name: "Manager A",
      email: "mgr@finops.ht",
      role: "MANAGER" as any,
      business_id: "biz_alpha",
      branchId: "",
    } as any;

    const html = renderToStaticMarkup(
      <SupervisorWorkspaceSection
        currentSupervisor={supervisor}
        employees={[supervisor]}
        leaves={[]}
        scopedTeamLeaves={[]}
        allowedTeamEmployeeIds={[]}
        attendanceRecords={[]}
        attendanceError={{
          code: "MISSING_BRANCH_SCOPE",
          message: "MANAGER sans succursale autorisée.",
          status: 403,
          isPermissionError: true,
        }}
        onRetryAttendance={() => {}}
        businessTimezone="America/Port-au-Prince"
        shifts={[]}
        departments={[]}
        branches={[]}
        tw={{}}
      />
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain("MISSING_BRANCH_SCOPE");
    expect(html).toContain("Indisponible");
    expect(html).toContain("Réessayer");
    expect(html).not.toContain("100%");
  });

  it("13. Wiring guarantees: combinedAttendance passed to SupervisorWorkspaceSection, no tenant-wide leave fallback, explicit error banners", () => {
    const root = process.cwd();
    const myWorkspaceSrc = fs.readFileSync(path.join(root, "src/pages/employee/MyWorkspace.tsx"), "utf8");
    expect(myWorkspaceSrc).toContain("attendanceRecords={combinedAttendance}");
    expect(myWorkspaceSrc).toContain("scopedTeamLeaves={scopedTeamLeaves}");

    const supSrc = fs.readFileSync(path.join(root, "src/pages/employee/components/SupervisorWorkspaceSection.tsx"), "utf8");
    expect(supSrc).not.toContain("l.business_id === currentSupervisor.business_id");
    expect(supSrc).not.toContain("e.id !== currentSupervisor.id");
    expect(supSrc).toContain("getTodayInBusinessTimezone(businessTimezone)");

    const ledgerSrc = fs.readFileSync(path.join(root, "src/pages/AttendanceLedger.tsx"), "utf8");
    expect(ledgerSrc).toContain('id="attendance-read-error-banner"');
    expect(ledgerSrc).toContain("attendanceError?.isPermissionError");

    const hooksSrc = fs.readFileSync(path.join(root, "src/hooks/useRepositories.ts"), "utf8");
    expect(hooksSrc).toContain("/api/attendance/scoped");
    expect(hooksSrc).toContain("isTenantWideAttendanceReaderRole");
    expect(hooksSrc).toContain("isScopedSupervisionAttendanceRole");
  });
});
