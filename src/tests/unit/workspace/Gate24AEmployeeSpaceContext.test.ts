import { describe, it, expect, vi } from "vitest";
import {
  WorkspaceOperationsAdminService,
  classifyWorkspaceContextServerError,
  isFirestoreIndexMissingError
} from "../../../domains/workspace/WorkspaceOperationsAdminService";
import { classifyWorkspaceContextError } from "../../../pages/employee/MyWorkspace";
import { normalizeTab } from "../../../components/dashboard/hooks/useNavigation";
import { getAuthorizedTabsForRole } from "../../../services/auth/routeResolver";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

type TestActor = AuthenticatedUser & { status?: string };

function createInMemoryDb(options?: {
  throwOnIndexedQuery?: (basePath: string, filters: any[], orders: any[]) => unknown;
}) {
  const store = new Map<string, Record<string, any>>();
  const queryTrace: Array<{
    collection: string;
    filters: Array<{ field: string; op: string; val: any }>;
    orders: Array<{ field: string; dir: "asc" | "desc" }>;
    limitCount?: number;
  }> = [];

  const makeDocRef = (docPath: string): any => ({
    path: docPath,
    id: docPath.split("/").pop()!,
    collection: (sub: string) => makeColRef(`${docPath}/${sub}`),
    async get() {
      const data = store.get(docPath);
      return {
        id: docPath.split("/").pop()!,
        exists: Boolean(data),
        data: () => (data ? structuredClone(data) : undefined)
      };
    }
  });

  const makeQuery = (
    basePath: string,
    filters: Array<{ field: string; op: string; val: any }> = [],
    orders: Array<{ field: string; dir: "asc" | "desc" }> = [],
    limitCount?: number
  ): any => ({
    where(field: string, op: string, val: any) {
      return makeQuery(basePath, [...filters, { field, op, val }], orders, limitCount);
    },
    orderBy(field: string, dir: "asc" | "desc" = "asc") {
      return makeQuery(basePath, filters, [...orders, { field, dir }], limitCount);
    },
    limit(n: number) {
      return makeQuery(basePath, filters, orders, n);
    },
    async get() {
      queryTrace.push({ collection: basePath, filters: [...filters], orders: [...orders], limitCount });
      if (options?.throwOnIndexedQuery) {
        const injected = options.throwOnIndexedQuery(basePath, filters, orders);
        if (injected) throw injected;
      }
      const prefix = `${basePath}/`;
      const docs: any[] = [];
      for (const [docPath, data] of store.entries()) {
        if (!docPath.startsWith(prefix)) continue;
        const remainder = docPath.slice(prefix.length);
        if (remainder.includes("/")) continue;
        const matches = filters.every((f) => (f.op === "==" ? data[f.field] === f.val : true));
        if (matches) {
          docs.push({ id: remainder, exists: true, data: () => structuredClone(data) });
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
      return { docs: typeof limitCount === "number" ? docs.slice(0, limitCount) : docs };
    }
  });

  const makeColRef = (basePath: string): any => ({
    doc: (id: string) => makeDocRef(`${basePath}/${id}`),
    where: (field: string, op: string, val: any) => makeQuery(basePath).where(field, op, val),
    orderBy: (field: string, dir: "asc" | "desc" = "asc") => makeQuery(basePath).orderBy(field, dir),
    limit: (n: number) => makeQuery(basePath).limit(n),
    get: () => makeQuery(basePath).get()
  });

  return {
    _store: store,
    _queryTrace: queryTrace,
    collection: (path: string) => makeColRef(path)
  };
}

const mapDomainStatus = (code: string): number => {
  if (code === "UNAUTHENTICATED") return 401;
  if (
    code === "USER_INACTIVE" ||
    code === "FORBIDDEN_ROLE" ||
    code === "FORBIDDEN_TENANT_ACCESS" ||
    code === "TENANT_ISOLATION_VIOLATION"
  ) {
    return 403;
  }
  return 400;
};

describe("GATE 24A — Employee Space Operational Context & Error Handling", () => {
  it("1. Authenticated employee with active HR record (direct, user.employee_id, user_id, camelCase businessId, subcollection, normalizedEmail) loads context cleanly", async () => {
    const db = createInMemoryDb();
    const actor: TestActor = {
      uid: "uid_emp_1",
      email: "alice@tenant-a.test",
      role: "EMPLOYEE",
      business_id: "biz_a",
      branch_id: "br_1",
      status: "ACTIVE",
      isSuperAdmin: false
    };

    db._store.set("users/uid_emp_1", {
      role: "EMPLOYEE",
      business_id: "biz_a",
      employee_id: "emp_canon_1",
      status: "ACTIVE"
    });
    db._store.set("employees/emp_canon_1", {
      business_id: "biz_a",
      branchId: "br_1",
      fullName: "Alice Jean",
      email: "alice@tenant-a.test",
      status: "ACTIVE",
      user_id: "uid_emp_1"
    });
    db._store.set("ledger_transactions/tx_own", {
      business_id: "biz_a",
      employeeId: "emp_canon_1",
      date: "2026-04-10",
      amount: 1500
    });
    db._store.set("ledger_transactions/tx_other_emp", {
      business_id: "biz_a",
      employeeId: "emp_other",
      date: "2026-04-11",
      amount: 9900
    });
    db._store.set("expense_claims/cl_own", {
      business_id: "biz_a",
      employeeId: "emp_canon_1",
      employeeUid: "uid_emp_1",
      createdAt: "2026-04-09T10:00:00.000Z",
      status: "DRAFT"
    });

    const res = await WorkspaceOperationsAdminService.getWorkspaceContext({
      adminDb: db,
      actor,
      businessId: "biz_a"
    });
    expect(res.businessId).toBe("biz_a");
    expect(res.employee?.id).toBe("emp_canon_1");
    expect(res.transactions.map((t) => t.id)).toEqual(["tx_own"]);
    expect(res.expenseClaims.map((c) => c.id)).toEqual(["cl_own"]);

    // Subcollection fallback
    const subDb = createInMemoryDb();
    subDb._store.set("users/uid_sub", { role: "EMPLOYEE", business_id: "biz_a", status: "ACTIVE" });
    subDb._store.set("businesses/biz_a/employees/uid_sub", {
      fullName: "Sub Employee",
      branchId: "br_sub",
      status: "ACTIVE"
    });
    const subCtx = await WorkspaceOperationsAdminService.resolveActorContext(
      subDb,
      { ...actor, uid: "uid_sub", email: "sub@tenant-a.test" },
      "biz_a"
    );
    expect(subCtx.employee?.id).toBe("uid_sub");
    expect(subCtx.branchId).toBe("br_sub");

    // camelCase businessId + normalizedEmail (never binds if bound to another UID)
    const camelDb = createInMemoryDb();
    camelDb._store.set("users/uid_norm", { role: "EMPLOYEE", business_id: "biz_a", status: "ACTIVE" });
    camelDb._store.set("employees/emp_camel_conflict", {
      businessId: "biz_a",
      normalizedEmail: "norm@tenant-a.test",
      firebase_uid: "someone_else",
      status: "ACTIVE"
    });
    camelDb._store.set("employees/emp_camel_ok", {
      businessId: "biz_a",
      normalizedEmail: "norm@tenant-a.test",
      status: "ACTIVE"
    });
    const camelCtx = await WorkspaceOperationsAdminService.resolveActorContext(
      camelDb,
      { ...actor, uid: "uid_norm", email: "norm@tenant-a.test" },
      "biz_a"
    );
    expect(camelCtx.employee?.id).toBe("emp_camel_ok");
  });

  it("2. Authenticated employee without active HR record returns employee: null cleanly with zero leaked colleague data", async () => {
    const db = createInMemoryDb();
    const unlinkedActor: TestActor = {
      uid: "uid_unlinked",
      email: "unlinked@tenant-a.test",
      role: "EMPLOYEE",
      business_id: "biz_a",
      branch_id: "br_1",
      status: "ACTIVE",
      isSuperAdmin: false
    };
    db._store.set("users/uid_unlinked", { role: "EMPLOYEE", business_id: "biz_a", status: "ACTIVE" });
    db._store.set("employees/emp_colleague", {
      business_id: "biz_a",
      firebase_uid: "uid_colleague",
      email: "colleague@tenant-a.test",
      status: "ACTIVE"
    });
    db._store.set("ledger_transactions/tx_colleague", {
      business_id: "biz_a",
      employeeId: "emp_colleague",
      employeeUid: "uid_colleague",
      date: "2026-04-10",
      amount: 500
    });

    const res = await WorkspaceOperationsAdminService.getWorkspaceContext({
      adminDb: db,
      actor: unlinkedActor,
      businessId: "biz_a"
    });
    expect(res.employee).toBeNull();
    expect(res.transactions).toEqual([]);
    expect(res.expenseClaims).toEqual([]);
  });

  it("3. User from another tenant is strictly denied with 403", async () => {
    const db = createInMemoryDb();
    const otherTenantActor: TestActor = {
      uid: "uid_other",
      email: "other@tenant-b.test",
      role: "EMPLOYEE",
      business_id: "biz_b",
      branch_id: "br_b",
      status: "ACTIVE",
      isSuperAdmin: false
    };

    await expect(
      WorkspaceOperationsAdminService.getWorkspaceContext({
        adminDb: db,
        actor: otherTenantActor,
        businessId: "biz_a"
      })
    ).rejects.toMatchObject({ code: "TENANT_ISOLATION_VIOLATION" });

    const classified = classifyWorkspaceContextServerError(
      new FinopsException("TENANT_ISOLATION_VIOLATION", "Incohérence de tenant"),
      mapDomainStatus
    );
    expect(classified.httpStatus).toBe(403);
    expect(classifyWorkspaceContextError({ status: 403, code: "TENANT_ISOLATION_VIOLATION" }).message).toContain(
      "Accès refusé"
    );
  });

  it("4. User without permission (inactive / forbidden role) is denied with 403", async () => {
    const db = createInMemoryDb();
    const inactiveActor: TestActor = {
      uid: "uid_inactive",
      email: "inactive@tenant-a.test",
      role: "EMPLOYEE",
      business_id: "biz_a",
      branch_id: "br_1",
      status: "INACTIVE",
      isSuperAdmin: false
    };

    await expect(
      WorkspaceOperationsAdminService.getWorkspaceContext({
        adminDb: db,
        actor: inactiveActor,
        businessId: "biz_a"
      })
    ).rejects.toMatchObject({ code: "USER_INACTIVE" });

    const serverErr = classifyWorkspaceContextServerError(
      new FinopsException("USER_INACTIVE", "Compte inactif"),
      mapDomainStatus
    );
    expect(serverErr.httpStatus).toBe(403);
  });

  it("5. Expired / unauthenticated session returns 401 and actionable reconnect message", () => {
    const serverErr = classifyWorkspaceContextServerError(
      new FinopsException("UNAUTHENTICATED", "Authentification requise."),
      mapDomainStatus
    );
    expect(serverErr.httpStatus).toBe(401);

    const uiErr = classifyWorkspaceContextError({ status: 401, code: "UNAUTHENTICATED" });
    expect(uiErr.diagnosticCode).toBe("UNAUTHENTICATED");
    expect(uiErr.message).toContain("session a expiré");

    const proxyRedirectErr = classifyWorkspaceContextError({
      status: 401,
      code: "PREVIEW_SESSION_REDIRECT"
    });
    expect(proxyRedirectErr.message).toContain("reconnecter");
  });

  it("6. Server & Firestore errors return 503/500 (never 400), preserve tenant scope on missing-index fallback, and never swallow PERMISSION_DENIED", async () => {
    // Classification checks
    const idxErr = Object.assign(new Error("The query requires an index."), { code: 9 });
    expect(isFirestoreIndexMissingError(idxErr)).toBe(true);
    const idxClassified = classifyWorkspaceContextServerError(idxErr, mapDomainStatus);
    expect(idxClassified.httpStatus).toBe(503);
    expect(idxClassified.code).toBe("FIRESTORE_INDEX_MISSING");

    const wifErr = new Error("VERCEL_WIF_OIDC_UNAVAILABLE: missing oidc token=secret_value");
    const wifClassified = classifyWorkspaceContextServerError(wifErr, mapDomainStatus);
    expect(wifClassified.httpStatus).toBe(503);
    expect(wifClassified.sanitizedLogDetail).not.toContain("secret_value");

    const permErr = Object.assign(new Error("PERMISSION_DENIED"), { code: 7 });
    const permClassified = classifyWorkspaceContextServerError(permErr, mapDomainStatus);
    expect(permClassified.httpStatus).toBe(503);
    expect(permClassified.code).toBe("FIRESTORE_PERMISSION_DENIED");

    const unknownErr = new Error("Unexpected boom");
    const unknownClassified = classifyWorkspaceContextServerError(unknownErr, mapDomainStatus);
    expect(unknownClassified.httpStatus).toBe(500);
    expect(unknownClassified.httpStatus).not.toBe(400);

    // UI error messages stay controlled and diagnostic
    expect(
      classifyWorkspaceContextError({ status: 503, code: "PREVIEW_PROXY_503", isPreviewProxy503: true }).message
    ).toContain("PREVIEW_PROXY_503");
    expect(classifyWorkspaceContextError({ status: 500, code: "INTERNAL_BACKEND_ERROR" }).message).toContain(
      "INTERNAL_BACKEND_ERROR"
    );
    expect(classifyWorkspaceContextError({ code: "NETWORK_TIMEOUT" }).message).toContain("NETWORK_TIMEOUT");

    // Missing composite index fallback succeeds while staying tenant + actor scoped
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fallbackDb = createInMemoryDb({
      throwOnIndexedQuery: (basePath, _filters, orders) => {
        if ((basePath === "ledger_transactions" || basePath === "expense_claims") && orders.length > 0) {
          return Object.assign(new Error("The query requires an index."), { code: 9 });
        }
        return null;
      }
    });
    fallbackDb._store.set("users/uid_fb", { role: "EMPLOYEE", business_id: "biz_a", status: "ACTIVE" });
    fallbackDb._store.set("employees/emp_fb", {
      business_id: "biz_a",
      firebase_uid: "uid_fb",
      email: "fb@tenant-a.test",
      status: "ACTIVE"
    });
    fallbackDb._store.set("ledger_transactions/tx_fb_own", {
      business_id: "biz_a",
      employeeId: "emp_fb",
      date: "2026-04-02",
      amount: 100
    });
    fallbackDb._store.set("ledger_transactions/tx_fb_other_tenant", {
      business_id: "biz_b",
      employeeId: "emp_fb",
      date: "2026-04-03",
      amount: 999
    });

    const fbRes = await WorkspaceOperationsAdminService.getWorkspaceContext({
      adminDb: fallbackDb,
      actor: {
        uid: "uid_fb",
        email: "fb@tenant-a.test",
        role: "EMPLOYEE",
        business_id: "biz_a",
        branch_id: "br_1",
        status: "ACTIVE",
        isSuperAdmin: false
      } as TestActor,
      businessId: "biz_a"
    });
    expect(fbRes.transactions.map((t) => t.id)).toEqual(["tx_fb_own"]);
    expect(warnSpy).toHaveBeenCalled();
    // Verify fallback queries never dropped business_id filter or limit
    const unorderedLedgerFallback = fallbackDb._queryTrace.filter(
      (q) => q.collection === "ledger_transactions" && q.orders.length === 0
    );
    expect(unorderedLedgerFallback.length).toBeGreaterThanOrEqual(4);
    for (const q of unorderedLedgerFallback) {
      expect(q.filters.some((f) => f.field === "business_id" && f.val === "biz_a")).toBe(true);
      expect(q.filters.length).toBeGreaterThanOrEqual(2);
      expect(q.limitCount).toBe(250);
    }
    warnSpy.mockRestore();

    // Non-index error (PERMISSION_DENIED) must NOT be swallowed
    const strictDb = createInMemoryDb({
      throwOnIndexedQuery: (basePath) => {
        if (basePath === "ledger_transactions") {
          return Object.assign(new Error("Missing or insufficient permissions."), { code: 7 });
        }
        return null;
      }
    });
    strictDb._store.set("users/uid_fb", { role: "EMPLOYEE", business_id: "biz_a", status: "ACTIVE" });
    strictDb._store.set("employees/emp_fb", {
      business_id: "biz_a",
      firebase_uid: "uid_fb",
      email: "fb@tenant-a.test",
      status: "ACTIVE"
    });
    await expect(
      WorkspaceOperationsAdminService.getWorkspaceContext({
        adminDb: strictDb,
        actor: {
          uid: "uid_fb",
          email: "fb@tenant-a.test",
          role: "EMPLOYEE",
          business_id: "biz_a",
          branch_id: "br_1",
          status: "ACTIVE",
          isSuperAdmin: false
        } as TestActor,
        businessId: "biz_a"
      })
    ).rejects.toMatchObject({ code: 7 });
  });

  it("7 & 8. Direct reload (/dashboard?tab=employeeSpace) and navigation from dashboard keep employeeSpace accessible for authorized roles", () => {
    expect(normalizeTab("employeeSpace")).toBe("employeeSpace");
    expect(normalizeTab("workspace")).toBe("employeeSpace");
    for (const role of ["EMPLOYEE", "OWNER", "MANAGER", "SENIOR_TELLER"] as const) {
      const tabs = getAuthorizedTabsForRole(role);
      expect(tabs).toContain("employeeSpace");
    }
  });
});
