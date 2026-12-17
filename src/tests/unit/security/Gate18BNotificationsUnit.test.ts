import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  sanitizeNotificationActionUrl,
  mergeReadNotificationIds,
  MAX_PERSISTED_READ_NOTIFICATION_IDS,
  NotificationRepository,
} from "../../../repositories/NotificationRepository";
import { classifyNotificationError } from "../../../hooks/useNotifications";
import { isTenantAdminOrManagerRole } from "../../../services/PermissionService";

describe("Gate 18B — Notifications Security & Functional Unit Suite (Lots B–F)", () => {
  describe("Lot E — actionUrl Sanitization (XSS & Open Redirect Prevention)", () => {
    it("allows safe internal FINOPS paths and allowlisted HTTPS FINOPS domain", () => {
      expect(sanitizeNotificationActionUrl("/dashboard?tab=payroll")).toBe("/dashboard?tab=payroll");
      expect(sanitizeNotificationActionUrl("/admin")).toBe("/admin");
      expect(sanitizeNotificationActionUrl("https://finopsht.vercel.app/dashboard?tab=ledger")).toBe(
        "https://finopsht.vercel.app/dashboard?tab=ledger"
      );
    });

    it("rejects javascript:, data:, vbscript:, http:, protocol-relative //, foreign domains, control chars, and backslashes", () => {
      const maliciousUrls = [
        "javascript:alert(1)",
        "JAVASCRIPT:alert(document.cookie)",
        "  javascript:void(0)",
        "data:text/html,<script>alert(1)</script>",
        "vbscript:msgbox(1)",
        "file:///etc/passwd",
        "//evil.com/phish",
        "/\\evil.com",
        "http://finopsht.vercel.app/dashboard",
        "https://evil.example.com/steal",
        "java\nscript:alert(1)",
        "",
        "   ",
        null,
        undefined,
      ];
      for (const bad of maliciousUrls) {
        expect(sanitizeNotificationActionUrl(bad), `Should reject: ${String(bad)}`).toBeNull();
      }
    });
  });

  describe("Lot B — Per-User Individual Read State & Unread Counter", () => {
    it("merges read IDs per user with deduplication and enforces the 500-ID cap", () => {
      const merged = mergeReadNotificationIds(["n1", "n2"], ["n2", "n3"], true);
      expect(merged).toEqual(["n1", "n2", "n3"]);

      const unmarked = mergeReadNotificationIds(merged, ["n2"], false);
      expect(unmarked).toEqual(["n1", "n3"]);

      // Cap enforcement at MAX_PERSISTED_READ_NOTIFICATION_IDS (500)
      const existing = Array.from({ length: 498 }, (_, i) => `old_${i}`);
      const added = ["new_1", "new_2", "new_3", "new_4", "new_5"];
      const capped = mergeReadNotificationIds(existing, added, true);
      expect(capped).toHaveLength(MAX_PERSISTED_READ_NOTIFICATION_IDS);
      expect(capped[capped.length - 1]).toBe("new_5");
      expect(capped[0]).toBe("old_3");
    });

    it("requires explicit isBroadcast === true and never treats untargeted docs as public", () => {
      const empCtx = { uid: "u_emp", role: "EMPLOYEE" as const };
      const untargeted = NotificationRepository.mapDoc("n_orphan", {
        businessId: "biz_a",
        title: "Orphan",
        message: "No target",
        type: "INFO",
        isBroadcast: false,
      });
      const explicitBroadcast = NotificationRepository.mapDoc("n_bcast", {
        businessId: "biz_a",
        title: "Broadcast",
        message: "All staff",
        type: "INFO",
        isBroadcast: true,
      });
      expect(NotificationRepository.matchesFilters(untargeted, undefined, empCtx)).toBe(false);
      expect(NotificationRepository.matchesFilters(explicitBroadcast, undefined, empCtx)).toBe(true);
    });
  });

  describe("Lot D — Delete Button RBAC Parity", () => {
    it("allows delete UI strictly for canonical admin/manager roles and hides it for EMPLOYEE, AUDITOR, ACCOUNTANT, HR_PAYROLL, Tellers, and UNASSIGNED", () => {
      for (const allowed of ["SUPER_ADMIN", "OWNER", "OWNER_ADMIN", "ADMIN", "MANAGER"]) {
        expect(isTenantAdminOrManagerRole(allowed), `Delete allowed for ${allowed}`).toBe(true);
      }
      for (const denied of [
        "EMPLOYEE",
        "AUDITOR",
        "ACCOUNTANT",
        "HR_PAYROLL",
        "HR_MANAGER",
        "DIRECTOR",
        "JUNIOR_TELLER",
        "SENIOR_TELLER",
        "HEAD_TELLER",
        "MASTER_HEAD_TELLER",
        "UNASSIGNED",
        "",
        null,
      ]) {
        expect(isTenantAdminOrManagerRole(denied), `Delete denied for ${String(denied)}`).toBe(false);
      }
    });
  });

  describe("Lot F — Error Classification & Retry / Lot C — Employee Workspace Integration", () => {
    it("distinguishes PERMISSION_DENIED, NETWORK, and UNEXPECTED notification errors", () => {
      expect(classifyNotificationError({ code: "permission-denied" }).category).toBe("PERMISSION_DENIED");
      expect(classifyNotificationError(new Error("Missing or insufficient permissions")).category).toBe("PERMISSION_DENIED");
      expect(classifyNotificationError({ code: "unavailable" }).category).toBe("NETWORK");
      expect(classifyNotificationError(new Error("Unexpected parse failure")).category).toBe("UNEXPECTED");
    });

    it("verifies MyNotificationsSection uses useNotifications (no local RAM readIds) and NotificationCenter renders error banner + retry + RBAC delete guard", () => {
      const empSection = fs.readFileSync(
        path.resolve(process.cwd(), "src/pages/employee/components/MyNotificationsSection.tsx"),
        "utf8"
      );
      expect(empSection).toContain("useNotifications(");
      expect(empSection).not.toContain("useState<Set<string>>");
      expect(empSection).toContain("employee-notifications-error-banner");
      expect(empSection).toContain("Réessayer");

      const center = fs.readFileSync(
        path.resolve(process.cwd(), "src/components/notifications/NotificationCenter.tsx"),
        "utf8"
      );
      expect(center).toContain("isTenantAdminOrManagerRole");
      expect(center).toContain("notifications-error-banner");
      expect(center).toContain("btn-retry-notifications");
      expect(center).toContain('currentRole = "UNASSIGNED"');
    });
  });
});
