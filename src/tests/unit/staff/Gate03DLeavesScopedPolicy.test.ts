import { describe, expect, it } from "vitest";
import {
  LEAVES_MAX_PAGE_LIMIT,
  decodeScopedLeavesCursor,
  encodeScopedLeavesCursor,
  evaluateScopedLeaveAccess,
  hasConsistentLeaveDocument,
  resolveActorLeavesScope,
} from "../../../domains/leaves/ServerLeavesService";
import {
  TrustedAttendanceActor,
  normalizeCanonicalAttendanceRole,
} from "../../../domains/attendance/AttendanceAuthorizationService";

const mkActor = (overrides: Partial<TrustedAttendanceActor>): TrustedAttendanceActor => ({
  uid: "u_default",
  email: "u@test.ht",
  displayName: "User",
  role: "EMPLOYEE",
  business_id: "biz_alpha",
  businessId: "biz_alpha",
  isSuperAdmin: false,
  employeeId: "emp_default_u",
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
});

const EMPLOYEES: Array<Record<string, any>> = [
  { id: "emp_a_ops", business_id: "biz_alpha", branchId: "br_a", departmentId: "dept_ops", teamId: "team_1", role: "EMPLOYEE" },
  { id: "emp_a_fin", business_id: "biz_alpha", branchId: "br_a", departmentId: "dept_fin", teamId: "team_2", role: "EMPLOYEE" },
  { id: "emp_b_ops", business_id: "biz_alpha", branchId: "br_b", departmentId: "dept_ops", teamId: "team_1", role: "EMPLOYEE" },
  { id: "emp_owner", business_id: "biz_alpha", branchId: "br_a", departmentId: "dept_exec", role: "OWNER" },
  { id: "emp_beta", business_id: "biz_beta", branchId: "br_a", departmentId: "dept_ops", role: "EMPLOYEE" },
  { id: "emp_direct", business_id: "biz_alpha", branchId: "br_a", departmentId: "dept_other", supervisorId: "u_sup_a", role: "EMPLOYEE" },
];

const empMap = new Map<string, Record<string, any>>(EMPLOYEES.map((e) => [String(e.id), e]));

describe("GATE 03D — ServerLeavesService pure policy, cursor & legacy resolution", () => {
  it("encodes/decodes valid opaque cursors and rejects malformed cursors", () => {
    const encoded = encodeScopedLeavesCursor({ t: "2026-12-20T10:00:00.000Z", id: "lv_123" });
    expect(decodeScopedLeavesCursor(encoded)).toEqual({ t: "2026-12-20T10:00:00.000Z", id: "lv_123" });
    expect(decodeScopedLeavesCursor("not-valid-json!!!")).toBeNull();
    expect(decodeScopedLeavesCursor(Buffer.from(JSON.stringify({ t: 123, id: "lv_1" })).toString("base64url"))).toBeNull();
    expect(decodeScopedLeavesCursor(Buffer.from(JSON.stringify({ t: "2026-12-20", id: "lv_1", extra: true })).toString("base64url"))).toBeNull();
    expect(decodeScopedLeavesCursor("")).toBeNull();
    expect(LEAVES_MAX_PAGE_LIMIT).toBe(100);
  });

  it("rejects documents with contradictory scope fields across all pairs", () => {
    expect(hasConsistentLeaveDocument({ business_id: "biz_alpha", businessId: "biz_beta" })).toBe(false);
    expect(hasConsistentLeaveDocument({ business_id: "biz_alpha", branch_id: "br_a", branchId: "br_b" })).toBe(false);
    expect(hasConsistentLeaveDocument({ business_id: "biz_alpha", employee_id: "e1", employeeId: "e2" })).toBe(false);
    expect(hasConsistentLeaveDocument({ business_id: "biz_alpha", department_id: "d1", departmentId: "d2" })).toBe(false);
    expect(hasConsistentLeaveDocument({ business_id: "biz_alpha", team_id: "t1", teamId: "t2" })).toBe(false);
    expect(hasConsistentLeaveDocument({ business_id: "biz_alpha", businessId: "biz_alpha", branch_id: "br_a", branchId: "br_a" })).toBe(true);
  });

  it("MASTER_HEAD_TELLER ignores branchId fallback when authorizedBranchIds is empty", () => {
    const mhtEmpty = mkActor({
      uid: "u_mht_empty",
      role: "MASTER_HEAD_TELLER",
      employeeId: "emp_mht_empty",
      branchId: "br_a",
      authorizedBranchIds: [],
    });
    const scope = resolveActorLeavesScope(mhtEmpty, EMPLOYEES);
    expect(scope.allowed).toBe(true);
    expect(scope.isSelfOnly).toBe(true);
    expect(scope.branchIds).toEqual([]);
    expect(evaluateScopedLeaveAccess(mhtEmpty, scope, { id: "lv_1", business_id: "biz_alpha", employeeId: "emp_a_ops", branchId: "br_a" }, empMap).allowed).toBe(false);
    expect(evaluateScopedLeaveAccess(mhtEmpty, scope, { id: "lv_self", business_id: "biz_alpha", employeeId: "emp_mht_empty" }, empMap).allowed).toBe(true);
  });

  it("SUPERVISOR enforces branch + dept/team/direct-report boundaries and denies cross-branch dept match", () => {
    const sup = mkActor({
      uid: "u_sup_a",
      role: "SUPERVISOR",
      employeeId: "emp_sup_a",
      branchId: "br_a",
      departmentId: "dept_ops",
      authorizedTeamIds: ["team_1"],
    });
    const scope = resolveActorLeavesScope(sup, EMPLOYEES);
    expect(scope.allowedEmployeeIds.has("emp_a_ops")).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_direct")).toBe(true);
    expect(scope.allowedEmployeeIds.has("emp_a_fin")).toBe(false);
    expect(scope.allowedEmployeeIds.has("emp_b_ops")).toBe(false);
    expect(scope.allowedEmployeeIds.has("emp_owner")).toBe(false);

    // Legacy branchless doc resolved via verified same-tenant employee in scope -> ALLOW
    expect(evaluateScopedLeaveAccess(sup, scope, { id: "lv_leg_ok", business_id: "biz_alpha", employeeId: "emp_a_ops" }, empMap).allowed).toBe(true);
    // Legacy doc for unresolvable employee -> DENY + unresolvedLegacy=true
    const unres = evaluateScopedLeaveAccess(sup, scope, { id: "lv_leg_bad", business_id: "biz_alpha", employeeId: "emp_missing" }, empMap);
    expect(unres.allowed).toBe(false);
    expect(unres.unresolvedLegacy).toBe(true);
    // Cross-tenant employee link -> DENY + unresolvedLegacy=true
    const crossEmp = evaluateScopedLeaveAccess(sup, scope, { id: "lv_cross_emp", business_id: "biz_alpha", employeeId: "emp_beta" }, empMap);
    expect(crossEmp.allowed).toBe(false);
    expect(crossEmp.unresolvedLegacy).toBe(true);
  });

  it("denies GUEST/UNASSIGNED/unknown roles fail-closed", () => {
    const guest = mkActor({ role: "GUEST" as any });
    expect(resolveActorLeavesScope(guest, EMPLOYEES).allowed).toBe(false);
    const unknown = mkActor({ role: "RANDOM_ROLE" as any });
    expect(resolveActorLeavesScope(unknown, EMPLOYEES).allowed).toBe(false);
  });

  it("supports HR_PAYROLL read-only scope in Leaves without broadening Attendance role normalization", () => {
    expect(normalizeCanonicalAttendanceRole("HR_PAYROLL")).toBeNull();
    const hrPayroll = mkActor({ uid: "u_hrp", role: "HR_PAYROLL" as any, employeeId: "emp_hrp" });
    const scope = resolveActorLeavesScope(hrPayroll, EMPLOYEES);
    expect(scope.allowed).toBe(true);
    expect(scope.canonicalRole).toBe("HR_PAYROLL");
    expect(scope.isFullTenant).toBe(true);
    expect(evaluateScopedLeaveAccess(hrPayroll, scope, { id: "lv_beta", business_id: "biz_beta", employeeId: "emp_beta" }, empMap).allowed).toBe(false);
    expect(evaluateScopedLeaveAccess(hrPayroll, scope, { id: "lv_ok", business_id: "biz_alpha", employeeId: "emp_a_ops" }, empMap).allowed).toBe(true);
  });
});
