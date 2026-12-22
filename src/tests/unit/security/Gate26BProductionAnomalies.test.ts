import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { SubscriptionAccessControl } from "../../../services/security/SubscriptionAccessControl";
import { SecurityAuditLogger } from "../../../services/security/SecurityAuditLogger";
import { PermissionService } from "../../../services/PermissionService";
import { safeFetchJson, SafeFetchError } from "../../../utils/safeFetch";
import { isUncertainAttendanceError } from "../../../hooks/useQRScanner";
import { AICFOChatService } from "../../../services/AICFOChatService";
import {
  CFO_GEMINI_MODELS,
  CFO_ANALYZE_TIME_BUDGET_MS,
  executeWithBackoff,
} from "../../../../server";

describe("Gate 26B — Production Anomalies Remediation Unit Suite", () => {
  const auditSpy = vi.spyOn(SecurityAuditLogger, "log").mockResolvedValue(undefined as any);

  beforeEach(() => {
    auditSpy.mockClear();
    PermissionService.init("JUNIOR_TELLER", [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("P0 — JUNIOR_TELLER & Staff Collection Subscription Gate", () => {
    const tellerRoles = [
      "JUNIOR_TELLER",
      "SENIOR_TELLER",
      "HEAD_TELLER",
      "MASTER_HEAD_TELLER",
      "TELLER",
    ];
    const staffCollections = ["employees", "branches", "departments"];

    it("denies employees, branches, and departments for all teller roles with zero ROLE_ESCALATION_BLOCKED logs", () => {
      for (const role of tellerRoles) {
        PermissionService.init(role, [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
        for (const col of staffCollections) {
          expect(SubscriptionAccessControl.canSubscribeToCollection(col, role)).toBe(false);
        }
      }
      expect(auditSpy).not.toHaveBeenCalled();
    });

    it("does not leak OWNER capability from stale PermissionService state when evaluating JUNIOR_TELLER", () => {
      PermissionService.init("OWNER", ["view_employees"], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
      for (const col of staffCollections) {
        expect(SubscriptionAccessControl.canSubscribeToCollection(col, "JUNIOR_TELLER")).toBe(false);
      }
      expect(auditSpy).not.toHaveBeenCalled();
    });

    it("keeps JUNIOR_TELLER without global staff.view capability", () => {
      PermissionService.init("JUNIOR_TELLER", [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
      expect(PermissionService.can("staff.view")).toBe(false);
    });

    it("fails closed for missing, empty, or unknown roles", () => {
      for (const badRole of [null, undefined, "", "UNKNOWN", "GUEST", "NONE"]) {
        expect(SubscriptionAccessControl.canSubscribeToCollection("employees", badRole as any)).toBe(false);
        expect(SubscriptionAccessControl.canSubscribeToCollection("branches", badRole as any)).toBe(false);
        expect(SubscriptionAccessControl.canSubscribeToCollection("departments", badRole as any)).toBe(false);
      }
    });

    it("preserves access for authorized roles (MANAGER, OWNER, ADMIN, CFO, DIRECTOR, SUPERVISOR, EMPLOYEE, SUPER_ADMIN)", () => {
      const allowedRoles = [
        "SUPER_ADMIN",
        "OWNER",
        "ADMIN",
        "CFO",
        "DIRECTOR",
        "MANAGER",
        "SUPERVISOR",
        "EMPLOYEE",
      ];
      for (const role of allowedRoles) {
        PermissionService.init(role, [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
        for (const col of staffCollections) {
          expect(SubscriptionAccessControl.canSubscribeToCollection(col, role)).toBe(true);
        }
      }
    });

    it("still enforces cross-tenant blocking and RBAC in SubscriptionAccessControl.evaluateSubscription", () => {
      PermissionService.init("JUNIOR_TELLER", [], {} as any, "ENTERPRISE", "ACTIVE", "biz_a");
      const crossTenant = SubscriptionAccessControl.evaluateSubscription(
        "attendance_logs",
        "biz_b",
        "biz_a",
        "JUNIOR_TELLER"
      );
      expect(crossTenant.allowed).toBe(false);
      expect(crossTenant.reason).toContain("Cross-tenant");

      const deniedStaff = SubscriptionAccessControl.evaluateSubscription(
        "employees",
        "biz_a",
        "biz_a",
        "JUNIOR_TELLER"
      );
      expect(deniedStaff.allowed).toBe(false);
      expect(deniedStaff.reason).toContain('Missing capability "staff.view"');
    });

    it("verifies useRepositories gates useEmployees, useBranches, and useDepartments before subscribing", () => {
      const repoSrc = fs.readFileSync(
        path.resolve("src/hooks/useRepositories.ts"),
        "utf8"
      );
      expect(repoSrc).toContain('SubscriptionAccessControl.canSubscribeToCollection("employees", role)');
      expect(repoSrc).toContain('SubscriptionAccessControl.canSubscribeToCollection("branches", role)');
      expect(repoSrc).toContain('SubscriptionAccessControl.canSubscribeToCollection("departments", role)');
      expect(repoSrc).toContain("identity.employee.business_id === business_id");
    });
  });

  describe("P1 — safeFetchJson Explicit Abort Reason & Attendance Error Classification", () => {
    it("aborts with explicit REQUEST_TIMEOUT reason and throws NETWORK_TIMEOUT", async () => {
      vi.useFakeTimers();
      let capturedReason: any = undefined;

      vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            capturedReason = init.signal?.reason;
            reject(init.signal?.reason);
          });
        });
      });

      const promise = safeFetchJson("/api/attendance/check-in", { method: "POST", body: "{}" });
      const assertion = expect(promise).rejects.toMatchObject({
        name: "SafeFetchError",
        code: "NETWORK_TIMEOUT",
        category: "NETWORK_ERROR",
      });

      await vi.advanceTimersByTimeAsync(60000);
      await assertion;

      expect(capturedReason).toBeDefined();
      expect(String(capturedReason?.message || capturedReason)).toBe("REQUEST_TIMEOUT");
    });

    it("distinguishes caller-initiated abort (REQUEST_ABORTED) from timeout (NETWORK_TIMEOUT)", async () => {
      const callerController = new AbortController();
      vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          });
        });
      });

      const promise = safeFetchJson("/api/attendance/check-in", {
        method: "POST",
        body: "{}",
        signal: callerController.signal,
      });

      callerController.abort(new Error("USER_CANCELLED"));

      await expect(promise).rejects.toMatchObject({
        name: "SafeFetchError",
        code: "REQUEST_ABORTED",
        category: "NETWORK_ERROR",
      });
    });

    it("rejects immediately without calling fetch when caller signal is already aborted", async () => {
      const callerController = new AbortController();
      callerController.abort();
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        safeFetchJson("/api/attendance/check-in", { signal: callerController.signal })
      ).rejects.toMatchObject({ code: "REQUEST_ABORTED" });

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("classifies uncertain vs definitive attendance errors accurately", () => {
      expect(isUncertainAttendanceError(new SafeFetchError("timeout", { code: "NETWORK_TIMEOUT", category: "NETWORK_ERROR" }))).toBe(true);
      expect(isUncertainAttendanceError(new SafeFetchError("offline", { code: "NETWORK_UNAVAILABLE", category: "NETWORK_ERROR" }))).toBe(true);
      expect(isUncertainAttendanceError(new SafeFetchError("aborted", { code: "REQUEST_ABORTED", category: "NETWORK_ERROR" }))).toBe(true);
      expect(isUncertainAttendanceError(new SafeFetchError("503", { status: 503, code: "HTTP_503", category: "HTTP_ERROR" }))).toBe(true);
      expect(isUncertainAttendanceError(new SafeFetchError("429", { status: 429, code: "HTTP_429", category: "RESOURCE_EXHAUSTED" }))).toBe(true);
      expect(isUncertainAttendanceError(new TypeError("Failed to fetch"))).toBe(true);

      expect(isUncertainAttendanceError(new SafeFetchError("bad", { status: 400, code: "INVALID_BADGE", category: "BUSINESS_ERROR" }))).toBe(false);
      expect(isUncertainAttendanceError(new SafeFetchError("unauth", { status: 401, code: "UNAUTHORIZED", category: "BUSINESS_ERROR" }))).toBe(false);
      expect(isUncertainAttendanceError(new SafeFetchError("forbid", { status: 403, code: "FORBIDDEN", category: "PERMISSION_DENIED" }))).toBe(false);
      expect(isUncertainAttendanceError(new SafeFetchError("conflict", { status: 409, code: "ALREADY_CHECKED_IN", category: "BUSINESS_ERROR" }))).toBe(false);
    });
  });

  describe("P2 — CFO Time Budget, Gemini Fallback & Honest Degraded Mode UI", () => {
    it("removes deprecated gemini-2.5-flash and enforces a strict < 10s server budget", () => {
      expect(CFO_GEMINI_MODELS).not.toContain("gemini-2.5-flash");
      expect(CFO_GEMINI_MODELS.length).toBeGreaterThanOrEqual(2);
      expect(CFO_ANALYZE_TIME_BUDGET_MS).toBeGreaterThan(0);
      expect(CFO_ANALYZE_TIME_BUDGET_MS).toBeLessThan(10000);
    });

    it("aborts slow/hung Gemini calls fast when deadline expires and triggers AbortSignal", async () => {
      const t0 = Date.now();
      let signalAborted = false;

      await expect(
        executeWithBackoff(
          (_model, signal) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => {
                signalAborted = true;
                reject(signal.reason);
              });
            }),
          1,
          300,
          CFO_GEMINI_MODELS,
          Date.now() + 250
        )
      ).rejects.toThrow(/CFO_TIME_BUDGET_EXCEEDED/);

      const elapsed = Date.now() - t0;
      expect(signalAborted).toBe(true);
      expect(elapsed).toBeLessThan(1500);
    });

    it("falls back to the second model when the first returns 503/404", async () => {
      const calls: string[] = [];
      const result = await executeWithBackoff(
        async (model) => {
          calls.push(String(model));
          if (calls.length === 1) {
            const err: any = new Error("This model is no longer available");
            err.status = 404;
            throw err;
          }
          return { ok: true, model };
        },
        1,
        50,
        CFO_GEMINI_MODELS,
        Date.now() + 3000
      );

      expect(calls).toEqual([CFO_GEMINI_MODELS[0], CFO_GEMINI_MODELS[1]]);
      expect(result).toEqual({ ok: true, model: CFO_GEMINI_MODELS[1] });
    });

    it("returns degradedMode=true and source=DETERMINISTIC_FALLBACK when AICFOChatService falls back locally", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
      const report = await AICFOChatService.queryCFO({
        business: { id: "biz_a", name: "Test Co", currency: "HTG" } as any,
        branch: null,
        employees: [],
        ledger: [],
        attendance: [],
        payroll: [],
        userQuestion: "Résume la trésorerie",
        userContext: {
          userId: "usr_owner",
          userName: "Owner",
          userEmail: "owner@example.com",
          role: "OWNER",
          businessId: "biz_a",
        },
      });

      expect(report.degradedMode).toBe(true);
      expect(report.source).toBe("DETERMINISTIC_FALLBACK");
    });

    it("removes hardcoded gemini-2.5-flash and displays honest degraded label in both CFO UI components", () => {
      const assistantSrc = fs.readFileSync(
        path.resolve("src/components/AiCfoAssistant.tsx"),
        "utf8"
      );
      const sidebarSrc = fs.readFileSync(
        path.resolve("src/components/CfoSidebar.tsx"),
        "utf8"
      );
      const serverSrc = fs.readFileSync(path.resolve("server.ts"), "utf8");

      expect(assistantSrc).not.toContain("gemini-2.5-flash");
      expect(assistantSrc).toContain("Analyse déterministe — mode dégradé");
      expect(sidebarSrc).toContain("Analyse déterministe — mode dégradé");
      expect(serverSrc).not.toContain("gemini-2.5-flash");
    });
  });

  describe("P3 — PWA Deferred Prompt Preserved Unchanged", () => {
    it("keeps beforeinstallprompt handling intact", () => {
      const pwaSrc = fs.readFileSync(path.resolve("src/pwa/pwaManager.ts"), "utf8");
      expect(pwaSrc).toContain("beforeinstallprompt");
    });
  });
});
