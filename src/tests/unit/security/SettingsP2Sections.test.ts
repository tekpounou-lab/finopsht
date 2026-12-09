import { describe, it, expect } from "vitest";
import {
  canExportGovernanceData,
  canUseSettingsAiAssistant,
  buildTenantGovernanceExportPayload,
  resolveRealIntegrationsStatus,
  isSecurityOrAuthError,
  SECURITY_POLICIES_REGISTRY,
} from "../../../components/admin/settings/utils/settingsP2Utils";

describe("Settings P2 — DATA, INTEGRATIONS, AI & SECURITY/POLICIES", () => {
  describe("1. DATA — Governance Exports & Tenant Isolation", () => {
    it("allows only OWNER and SUPER_ADMIN to export governance data", () => {
      expect(canExportGovernanceData("OWNER")).toBe(true);
      expect(canExportGovernanceData("SUPER_ADMIN")).toBe(true);
      for (const denied of ["MANAGER", "ACCOUNTANT", "AUDITOR", "MASTER_HEAD_TELLER", "HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "UNKNOWN", undefined]) {
        expect(canExportGovernanceData(denied)).toBe(false);
      }
    });

    it("filters strictly by tenant businessId and prevents CSV formula injection", () => {
      const res = buildTenantGovernanceExportPayload({
        category: "ledger",
        format: "csv",
        businessId: "biz-A",
        role: "OWNER",
        ledgerTransactions: [
          { id: "tx-1", business_id: "biz-A", type: "EXPENSE", amount: 1500, description: "=cmd|'/C calc'!A0" },
          { id: "tx-other", business_id: "biz-B", type: "INCOME", amount: 99999, description: "Other tenant secret" },
        ],
      });

      expect(res.recordCount).toBe(1);
      expect(res.content).toContain("tx-1");
      expect(res.content).not.toContain("tx-other");
      expect(res.content).not.toContain("Other tenant secret");
      expect(res.content).toContain("\"'=cmd");
    });

    it("throws EXPORT_UNAUTHORIZED for unauthorized roles and TENANT_REQUIRED when businessId is missing", () => {
      expect(() =>
        buildTenantGovernanceExportPayload({ category: "employees", format: "csv", businessId: "biz-A", role: "AUDITOR" })
      ).toThrow(/EXPORT_UNAUTHORIZED/);
      expect(() =>
        buildTenantGovernanceExportPayload({ category: "audit_logs", format: "json", businessId: "", role: "OWNER" })
      ).toThrow(/TENANT_REQUIRED/);
    });
  });

  describe("2. INTEGRATIONS — Real Status Without Fake Connections", () => {
    it("distinguishes AUTHENTICATED, CONNECTED, ERROR, and DISCONNECTED for Firebase", () => {
      const probing = resolveRealIntegrationsStatus({ businessId: "biz-A", isAuthenticated: true, firestoreStatus: "PROBING" });
      expect(probing.find((i) => i.id === "firebase_core")?.status).toBe("AUTHENTICATED");

      const list = resolveRealIntegrationsStatus({ businessId: "biz-A", isAuthenticated: true, firestoreStatus: "CONNECTED" });
      const firebase = list.find((i) => i.id === "firebase_core");
      expect(firebase?.status).toBe("CONNECTED");

      const errored = resolveRealIntegrationsStatus({ businessId: "biz-A", isAuthenticated: true, firestoreStatus: "ERROR" });
      expect(errored.find((i) => i.id === "firebase_core")?.status).toBe("ERROR");

      const moncash = list.find((i) => i.id === "moncash");
      const natcash = list.find((i) => i.id === "natcash");
      const stripe = list.find((i) => i.id === "stripe");
      const twilio = list.find((i) => i.id === "twilio");
      const email = list.find((i) => i.id === "email_relay");

      expect(moncash?.status).toBe("NOT_CONFIGURED");
      expect(natcash?.status).toBe("NOT_CONFIGURED");
      expect(stripe?.status).toBe("NOT_CONFIGURED");
      expect(twilio?.status).toBe("NOT_CONFIGURED");
      expect(email?.status).toBe("NOT_VERIFIED");
      expect(list.every((i) => i.hasBackendAction === false)).toBe(true);
    });

    it("reports Firebase as DISCONNECTED when unauthenticated", () => {
      const list = resolveRealIntegrationsStatus({ businessId: undefined, isAuthenticated: false });
      expect(list.find((i) => i.id === "firebase_core")?.status).toBe("DISCONNECTED");
    });
  });

  describe("3. AI — Assistant RBAC & Security Error Discrimination", () => {
    it("allows SUPER_ADMIN, OWNER, ADMIN and denies other roles", () => {
      expect(canUseSettingsAiAssistant("SUPER_ADMIN")).toBe(true);
      expect(canUseSettingsAiAssistant("OWNER")).toBe(true);
      expect(canUseSettingsAiAssistant("ADMIN")).toBe(true);
      expect(canUseSettingsAiAssistant("MANAGER")).toBe(false);
      expect(canUseSettingsAiAssistant("AUDITOR")).toBe(false);
      expect(canUseSettingsAiAssistant("JUNIOR_TELLER")).toBe(false);
      expect(canUseSettingsAiAssistant("UNKNOWN")).toBe(false);
    });

    it("distinguishes security/auth errors (401/403) from network/unavailable errors", () => {
      expect(isSecurityOrAuthError(new Error("HTTP 401: Unauthorized"))).toBe(true);
      expect(isSecurityOrAuthError(new Error("FORBIDDEN_TENANT_ACCESS"))).toBe(true);
      expect(isSecurityOrAuthError(new Error("UNAUTHENTICATED"))).toBe(true);
      expect(isSecurityOrAuthError(new Error("Erreur réseau (/api/cfo/analyze) : Timeout"))).toBe(false);
      expect(isSecurityOrAuthError(new Error("HTTP 503: Service Unavailable"))).toBe(false);
    });
  });

  describe("4. SECURITY / POLICIES — No Fake Active Toggles", () => {
    it("explicitly marks unenforced MFA, password rotation, and IP whitelist as NOT_IMPLEMENTED", () => {
      expect(SECURITY_POLICIES_REGISTRY.map((p) => p.id)).toEqual([
        "mfa_enforcement",
        "password_rotation",
        "ip_whitelist",
      ]);
      expect(SECURITY_POLICIES_REGISTRY.every((p) => p.status === "NOT_IMPLEMENTED")).toBe(true);
    });
  });
});
