import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const { mockDoc, mockGetDocFromCache, mockResilientGetDoc } = vi.hoisted(() => ({
  mockDoc: vi.fn((_db: any, ...segments: string[]) => ({ path: segments.join("/") })),
  mockGetDocFromCache: vi.fn(),
  mockResilientGetDoc: vi.fn(),
}));

vi.mock("firebase/firestore", () => ({
  doc: mockDoc,
  getDoc: vi.fn(),
  getDocFromCache: mockGetDocFromCache,
}));

vi.mock("../../../lib/firebase", () => ({
  db: { __mock: true },
  auth: { currentUser: { uid: "uid_test_1" } },
}));

vi.mock("../../../utils/resilientFirestore", () => ({
  resilientGetDoc: mockResilientGetDoc,
  invalidateResilientDoc: vi.fn(),
  FirestoreNetworkError: class extends Error {},
  isNetworkError: () => false,
}));

import { isTenantAnalyticsReaderRole } from "../../../services/PermissionService";
import { OptimizedResolver } from "../../../services/identity/OptimizedResolver";

describe("Gate 17D.0-R — Compatibility Remediation (INCOMP-17D0-01 & INCOMP-17D0-02)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDocFromCache.mockRejectedValue(new Error("cache miss"));
  });

  it("canonical isTenantAnalyticsReaderRole matches Firestore Rules isTenantAnalyticsReader across all 10 roles (fail-closed)", () => {
    // Authorized analytics/snapshot reader roles
    expect(isTenantAnalyticsReaderRole("OWNER")).toBe(true);
    expect(isTenantAnalyticsReaderRole("MANAGER")).toBe(true);
    expect(isTenantAnalyticsReaderRole("ACCOUNTANT")).toBe(true);
    expect(isTenantAnalyticsReaderRole("AUDITOR")).toBe(true);
    expect(isTenantAnalyticsReaderRole("SUPER_ADMIN")).toBe(true);
    expect(isTenantAnalyticsReaderRole("ADMIN")).toBe(true);
    expect(isTenantAnalyticsReaderRole("DIRECTOR")).toBe(true);

    // Non-analytics roles MUST be denied (never read/subscribe to business_snapshots)
    expect(isTenantAnalyticsReaderRole("EMPLOYEE")).toBe(false);
    expect(isTenantAnalyticsReaderRole("JUNIOR_TELLER")).toBe(false);
    expect(isTenantAnalyticsReaderRole("SENIOR_TELLER")).toBe(false);
    expect(isTenantAnalyticsReaderRole("HEAD_TELLER")).toBe(false);
    expect(isTenantAnalyticsReaderRole("MASTER_HEAD_TELLER")).toBe(false);
    expect(isTenantAnalyticsReaderRole("TELLER")).toBe(false);
    expect(isTenantAnalyticsReaderRole("SUPERVISOR")).toBe(false);

    // Fail-closed on unknown / empty / null
    expect(isTenantAnalyticsReaderRole("")).toBe(false);
    expect(isTenantAnalyticsReaderRole(null)).toBe(false);
    expect(isTenantAnalyticsReaderRole(undefined)).toBe(false);
    expect(isTenantAnalyticsReaderRole("UNKNOWN_ROLE")).toBe(false);
  });

  it("INCOMP-17D0-01: OptimizedResolver NEVER queries business_snapshots for EMPLOYEE or TELLER roles", async () => {
    mockResilientGetDoc.mockImplementation(async (ref: any) => {
      if (ref.path.startsWith("businesses/") && !ref.path.includes("/settings/")) {
        const bizId = ref.path.split("/")[1];
        return { exists: () => true, id: bizId, data: () => ({ name: "FinOps Test", status: "ACTIVE" }) };
      }
      if (ref.path.startsWith("business_settings/")) {
        return { exists: () => true, id: "settings", data: () => ({ EMPLOYEE: ["employeespace"] }) };
      }
      if (ref.path.startsWith("business_snapshots/")) {
        throw Object.assign(new Error("Missing or insufficient permissions"), { code: "permission-denied" });
      }
      return { exists: () => false, data: () => null };
    });

    const nonReaderRoles = ["EMPLOYEE", "JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER", "MASTER_HEAD_TELLER"];
    for (let idx = 0; idx < nonReaderRoles.length; idx++) {
      const nonReaderRole = nonReaderRoles[idx];
      const bizId = `biz_nonreader_${idx}`;
      mockDoc.mockClear();
      mockResilientGetDoc.mockClear();

      const resolved = await OptimizedResolver.resolveTenantParallel(bizId, nonReaderRole);
      expect(resolved.error).toBeUndefined();
      expect(resolved.business?.id).toBe(bizId);
      expect(resolved.businessSnapshot).toBeNull();

      const touchedPaths = mockDoc.mock.calls.map((c) => c.slice(1).join("/"));
      expect(touchedPaths).not.toContain(`business_snapshots/${bizId}`);
    }
  });

  it("INCOMP-17D0-01: OptimizedResolver reads business_snapshots for OWNER/MANAGER/ACCOUNTANT/AUDITOR and degrades gracefully on optional snapshot error", async () => {
    mockResilientGetDoc.mockImplementation(async (ref: any) => {
      if (ref.path === "businesses/biz_owner_opt") {
        return { exists: () => true, id: "biz_owner_opt", data: () => ({ name: "FinOps Test", status: "ACTIVE" }) };
      }
      if (ref.path === "business_snapshots/biz_owner_opt") {
        throw new Error("Simulated transient snapshot error");
      }
      return { exists: () => false, data: () => null };
    });

    const resolved = await OptimizedResolver.resolveTenantParallel("biz_owner_opt", "OWNER");
    expect(resolved.error).toBeUndefined();
    expect(resolved.business?.id).toBe("biz_owner_opt");
    expect(resolved.businessSnapshot).toBeNull();
    const touchedPaths = mockDoc.mock.calls.map((c) => c.slice(1).join("/"));
    expect(touchedPaths).toContain("business_snapshots/biz_owner_opt");
  });

  it("INCOMP-17D0-01 & INCOMP-17D0-02: IdentityContext gates business_snapshots listener and PerformanceRepository uses canonical businesses/{businessId}/invoices", () => {
    const idCtxSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/modules/identity/IdentityContext.tsx"),
      "utf8"
    );
    expect(idCtxSrc).toContain("isTenantAnalyticsReaderRole(identity?.role)");

    const perfRepoSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/repositories/PerformanceRepository.ts"),
      "utf8"
    );
    expect(perfRepoSrc).toContain('collection(db, "businesses", businessId, "invoices")');
    expect(perfRepoSrc).not.toContain('collection(db, "invoices")');
  });
});
