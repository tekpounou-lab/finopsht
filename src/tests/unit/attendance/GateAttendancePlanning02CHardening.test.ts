import { describe, it, expect } from "vitest";
import { ServerAttendanceService } from "../../../domains/attendance/ServerAttendanceService";
import {
  canActorReadScopedLeave,
  decodeScopedAttendanceCursor,
  encodeScopedAttendanceCursor,
  resolveActorScopedTeam,
} from "../../../domains/attendance/scopedAttendancePolicy";
import { TrustedAttendanceActor } from "../../../domains/attendance/AttendanceAuthorizationService";

function makeFakeAdminDb(
  collections: Record<string, Array<{ id: string; data: Record<string, any> }>>
) {
  const reads: Record<string, number> = {};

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
      if (typeof limitCount === "number") {
        rows = rows.slice(0, limitCount);
      }
      reads[name] = (reads[name] || 0) + rows.length;
      return {
        empty: rows.length === 0,
        size: rows.length,
        docs: rows.map((d) => ({
          id: d.id,
          exists: true,
          data: () => ({ ...d.data }),
        })),
      };
    },
  });

  return {
    __reads: reads,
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

describe("GATE ATTENDANCE-PLANNING-02C — P2-1 empIdHint Validation", () => {
  it("1. Accepts same-tenant empIdHint matching actor UID", async () => {
    const db = makeFakeAdminDb({
      users: [{ id: "u1", data: { role: "SUPERVISOR", business_id: "biz_a", employeeId: "emp_1", branchId: "br_a" } }],
      employees: [{ id: "emp_1", data: { business_id: "biz_a", role: "SUPERVISOR", branchId: "br_a", firebase_uid: "u1", status: "ACTIVE" } }],
    });
    const actor = await ServerAttendanceService.resolveTrustedActor(db, {
      uid: "u1",
      email: "u1@a.ht",
      role: "SUPERVISOR",
      business_id: "biz_a",
      isSuperAdmin: false,
    });
    expect(actor.employeeId).toBe("emp_1");
    expect(actor.business_id).toBe("biz_a");
  });

  it("2. Rejects cross-tenant empIdHint", async () => {
    const db = makeFakeAdminDb({
      users: [{ id: "u1", data: { role: "MANAGER", business_id: "biz_a", employeeId: "emp_beta", branchId: "br_a" } }],
      employees: [{ id: "emp_beta", data: { business_id: "biz_b", role: "MANAGER", branchId: "br_a", status: "ACTIVE" } }],
    });
    await expect(
      ServerAttendanceService.resolveTrustedActor(db, {
        uid: "u1",
        email: "u1@a.ht",
        role: "MANAGER",
        business_id: "biz_a",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "CROSS_TENANT_ATTENDANCE_DENIED" });
  });

  it("3. Rejects empIdHint pointing to employee without business_id", async () => {
    const db = makeFakeAdminDb({
      users: [{ id: "u1", data: { role: "MANAGER", business_id: "biz_a", employeeId: "emp_nobiz" } }],
      employees: [{ id: "emp_nobiz", data: { role: "MANAGER", branchId: "br_a", status: "ACTIVE" } }],
    });
    await expect(
      ServerAttendanceService.resolveTrustedActor(db, {
        uid: "u1",
        email: "u1@a.ht",
        role: "MANAGER",
        business_id: "biz_a",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "MISSING_TENANT_CONTEXT" });
  });

  it("4. Rejects inconsistent employeeId bound to another UID or contradicting UID-linked employee", async () => {
    const dbBoundOther = makeFakeAdminDb({
      users: [{ id: "u1", data: { role: "MANAGER", business_id: "biz_a", employeeId: "emp_other" } }],
      employees: [{ id: "emp_other", data: { business_id: "biz_a", role: "MANAGER", firebase_uid: "u_someone_else", status: "ACTIVE" } }],
    });
    await expect(
      ServerAttendanceService.resolveTrustedActor(dbBoundOther, {
        uid: "u1",
        email: "u1@a.ht",
        role: "MANAGER",
        business_id: "biz_a",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "IDENTITY_SPOOFING_DETECTED" });

    const dbConflictDirect = makeFakeAdminDb({
      users: [{ id: "u1", data: { role: "MANAGER", business_id: "biz_a", employeeId: "emp_different" } }],
      employees: [
        { id: "u1", data: { business_id: "biz_a", role: "MANAGER", branchId: "br_a", status: "ACTIVE" } },
        { id: "emp_different", data: { business_id: "biz_a", role: "MANAGER", branchId: "br_b", status: "ACTIVE" } },
      ],
    });
    await expect(
      ServerAttendanceService.resolveTrustedActor(dbConflictDirect, {
        uid: "u1",
        email: "u1@a.ht",
        role: "MANAGER",
        business_id: "biz_a",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "IDENTITY_SPOOFING_DETECTED" });
  });

  it("5. Rejects empIdHint when user profile and token lack tenant", async () => {
    const db = makeFakeAdminDb({
      users: [{ id: "u1", data: { role: "MANAGER", employeeId: "emp_1" } }],
      employees: [{ id: "emp_1", data: { business_id: "biz_a", role: "MANAGER", branchId: "br_a", status: "ACTIVE" } }],
    });
    await expect(
      ServerAttendanceService.resolveTrustedActor(db, {
        uid: "u1",
        email: "u1@a.ht",
        role: "MANAGER",
        business_id: "",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "MISSING_TENANT_CONTEXT" });
  });

  it("6. Rejects non-existent empIdHint fail-closed", async () => {
    const db = makeFakeAdminDb({
      users: [{ id: "u1", data: { role: "MANAGER", business_id: "biz_a", employeeId: "emp_ghost" } }],
      employees: [],
    });
    await expect(
      ServerAttendanceService.resolveTrustedActor(db, {
        uid: "u1",
        email: "u1@a.ht",
        role: "MANAGER",
        business_id: "biz_a",
        isSuperAdmin: false,
      })
    ).rejects.toMatchObject({ code: "INVALID_EMPLOYEE_LINK" });
  });
});

describe("GATE ATTENDANCE-PLANNING-02C — P2-2 Pagination & Anti-Duplication", () => {
  it("paginates deterministically across merged attendance_records + attendance_logs with zero duplicates or losses", async () => {
    const db = makeFakeAdminDb({
      users: [{ id: "u_sup", data: { role: "SUPERVISOR", business_id: "biz_a", employeeId: "emp_sup", branchId: "br_a", departmentId: "dept_ops" } }],
      employees: [
        { id: "emp_sup", data: { business_id: "biz_a", role: "SUPERVISOR", branchId: "br_a", departmentId: "dept_ops", firebase_uid: "u_sup", status: "ACTIVE" } },
        { id: "emp_a1", data: { business_id: "biz_a", role: "EMPLOYEE", branchId: "br_a", departmentId: "dept_ops", managerId: "emp_sup", status: "ACTIVE" } },
        { id: "emp_b1", data: { business_id: "biz_a", role: "EMPLOYEE", branchId: "br_b", departmentId: "dept_ops", status: "ACTIVE" } },
      ],
      attendance_records: [
        { id: "r1", data: { business_id: "biz_a", employeeId: "emp_sup", branchId: "br_a", date: "2026-12-24", checkIn: "08:00", updatedAt: "2026-12-24T10:00:00Z" } },
        { id: "r2", data: { business_id: "biz_a", employeeId: "emp_a1", branchId: "br_a", date: "2026-12-24", checkIn: "08:05", updatedAt: "2026-12-24T10:05:00Z" } },
        { id: "r3", data: { business_id: "biz_a", employeeId: "emp_sup", branchId: "br_a", date: "2026-12-23", checkIn: "08:00", updatedAt: "2026-12-23T17:00:00Z" } },
        { id: "r4", data: { business_id: "biz_a", employeeId: "emp_a1", branchId: "br_a", date: "2026-12-22", checkIn: "08:00", updatedAt: "2026-12-22T17:00:00Z" } },
        { id: "r5", data: { business_id: "biz_a", employeeId: "emp_sup", branchId: "br_a", date: "2026-12-21", checkIn: "08:00", updatedAt: "2026-12-21T17:00:00Z" } },
        { id: "r_b1", data: { business_id: "biz_a", employeeId: "emp_b1", branchId: "br_b", date: "2026-12-24", checkIn: "08:00" } },
      ],
      attendance_logs: [
        // Duplicate ID r2 with newer checkOut — must merge, NOT duplicate!
        { id: "r2", data: { business_id: "biz_a", employeeId: "emp_a1", branchId: "br_a", date: "2026-12-24", checkIn: "08:05", checkOut: "16:30", updatedAt: "2026-12-24T21:30:00Z" } },
      ],
      leaves: [
        { id: "lv_a1", data: { business_id: "biz_a", employeeId: "emp_a1", status: "PENDING" } },
        { id: "lv_b1", data: { business_id: "biz_a", employeeId: "emp_b1", status: "PENDING" } },
      ],
      settings: [{ id: "biz_a", data: { timezone: "America/Port-au-Prince" } }],
    });

    const collected: string[] = [];
    let cursor: string | undefined = undefined;
    let pages = 0;

    while (true) {
      pages++;
      const res = await ServerAttendanceService.getScopedAttendanceWithAdmin(
        db,
        { uid: "u_sup", email: "sup@a.ht", role: "SUPERVISOR", business_id: "biz_a", isSuperAdmin: false },
        { limit: 2, cursor }
      );
      expect(res.metrics.strategy).toBe("PER_EMPLOYEE_INDEX");
      // emp_b1 docs must never be read or returned
      expect(res.records.some((r) => r.id === "r_b1")).toBe(false);
      expect(res.leaves.map((l) => l.id)).toEqual(["lv_a1"]);

      for (const r of res.records) {
        if (r.id === "r2") expect(r.checkOut).toBe("16:30");
        collected.push(r.id);
      }
      if (!res.hasMore) break;
      expect(res.nextCursor).toBeTruthy();
      cursor = res.nextCursor!;
      if (pages > 5) throw new Error("Infinite pagination loop");
    }

    expect(collected).toEqual(["r2", "r1", "r3", "r4", "r5"]);
    expect(new Set(collected).size).toBe(5);
    expect(pages).toBe(3);
  });

  it("rejects malformed cursors fail-closed", async () => {
    expect(decodeScopedAttendanceCursor("not-valid-cursor")).toBeNull();
    expect(encodeScopedAttendanceCursor({ d: "2026-12-24", id: "r1" })).toBeTruthy();

    const db = makeFakeAdminDb({
      users: [{ id: "u_sup", data: { role: "SUPERVISOR", business_id: "biz_a", employeeId: "emp_sup", branchId: "br_a" } }],
      employees: [{ id: "emp_sup", data: { business_id: "biz_a", role: "SUPERVISOR", branchId: "br_a", status: "ACTIVE" } }],
    });
    await expect(
      ServerAttendanceService.getScopedAttendanceWithAdmin(
        db,
        { uid: "u_sup", email: "sup@a.ht", role: "SUPERVISOR", business_id: "biz_a", isSuperAdmin: false },
        { cursor: "!!!" }
      )
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  });
});

describe("GATE ATTENDANCE-PLANNING-02C — P3-1 Scoped Leaves Security", () => {
  const actor: TrustedAttendanceActor = {
    uid: "u_sup",
    email: "sup@a.ht",
    displayName: "Sup",
    role: "SUPERVISOR",
    business_id: "biz_a",
    businessId: "biz_a",
    isSuperAdmin: false,
    employeeId: "emp_sup",
    branchId: "br_a",
    departmentId: "dept_ops",
    authorizedBranchIds: null,
    authorizedDepartmentIds: null,
    authorizedTeamIds: null,
    delegatedEmployeeIds: null,
    delegatedBranchIds: null,
    explicitAttendanceDelegation: false,
    status: "ACTIVE",
  };

  const emps = [
    { id: "emp_owner", business_id: "biz_a", role: "OWNER", branchId: "br_a" },
    { id: "emp_sup", business_id: "biz_a", role: "SUPERVISOR", branchId: "br_a", departmentId: "dept_ops", firebase_uid: "u_sup" },
    { id: "emp_team", business_id: "biz_a", role: "EMPLOYEE", branchId: "br_a", departmentId: "dept_ops", managerId: "emp_sup" },
    { id: "emp_other_branch", business_id: "biz_a", role: "EMPLOYEE", branchId: "br_b", departmentId: "dept_ops" },
  ];
  const empById = new Map(emps.map((e) => [e.id, e]));
  const scope = resolveActorScopedTeam(actor, emps);

  it("allows self, team, and verified legacy leave without branchId", () => {
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_sup", branchId: "br_a" }, empById)).toBe(true);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_team", branchId: "br_a" }, empById)).toBe(true);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_team" }, empById)).toBe(true); // legacy without branch
  });

  it("rejects incompatible explicit branch, cross-tenant, OWNER target, ambiguous/conflicting fields, and unknown employee", () => {
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_team", branchId: "br_b" }, empById)).toBe(false);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_team", branch_id: "br_b" }, empById)).toBe(false);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_other_branch" }, empById)).toBe(false);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_b", employeeId: "emp_team" }, empById)).toBe(false);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_owner" }, empById)).toBe(false);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_team", employee_id: "emp_other_branch" }, empById)).toBe(false);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_team", branchId: "br_a", branch_id: "br_b" }, empById)).toBe(false);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", businessId: "biz_b", employeeId: "emp_team" }, empById)).toBe(false);
    expect(canActorReadScopedLeave(actor, scope, { business_id: "biz_a", employeeId: "emp_unknown" }, empById)).toBe(false);
  });
});
