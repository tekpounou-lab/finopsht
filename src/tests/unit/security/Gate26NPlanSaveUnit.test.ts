import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const mockSetDoc = vi.fn();
const mockGetDoc = vi.fn();
vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return {
    ...actual,
    setDoc: (...args: any[]) => mockSetDoc(...args),
    getDoc: (...args: any[]) => mockGetDoc(...args),
  };
});

const mockClearCache = vi.fn();
vi.mock("../../../services/FeatureResolver", () => ({
  FeatureResolver: {
    clearCache: (...args: any[]) => mockClearCache(...args),
  },
}));

const mockAuthState: { currentUser: any } = {
  currentUser: {
    uid: "sa_uid_test",
    email: "sa@test.local",
    getIdToken: vi.fn().mockResolvedValue("mock-id-token"),
  },
};

vi.mock("../../../lib/firebase", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/firebase")>();
  return {
    ...actual,
    get auth() {
      return mockAuthState;
    },
  };
});

import { SubscriptionPlanRepository } from "../../../repositories/SubscriptionPlanRepository";

describe("Gate 26N — Super Admin Plan Save Fail-Closed & Propagation Suite", () => {
  const basePlan: any = {
    id: "PLAN_CUSTOM_1",
    code: "CODE_DISTINCT_99",
    name: "Plan Custom G26N",
    description: "Test plan",
    price: 49,
    priceUsd: 49,
    priceHtg: 6419,
    currency: "USD",
    billingCycle: "MONTHLY",
    userLimit: 25,
    maxBranches: 3,
    maxTransactions: 5000,
    maxStorageMB: 2000,
    featuresEnabled: ["attendance", "payroll", "hr"],
    status: "ACTIVE",
    isPublished: true,
    changePolicy: "IMMEDIATE",
  };

  beforeEach(() => {
    mockSetDoc.mockReset();
    mockGetDoc.mockReset();
    mockClearCache.mockReset();
    mockAuthState.currentUser = {
      uid: "sa_uid_test",
      email: "sa@test.local",
      getIdToken: vi.fn().mockResolvedValue("mock-id-token"),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends PUT /api/superadmin/plans/:planId with Bearer token, credentials include, CSRF headers, and preserves distinct id & code", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          plan: { ...basePlan, version: 2 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const saved = await SubscriptionPlanRepository.savePlan(basePlan);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/superadmin/plans/PLAN_CUSTOM_1");
    expect(init.method).toBe("PUT");
    expect(init.credentials).toBe("include");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer mock-id-token");
    expect(headers["X-CSRF-Token"]).toBeTruthy();
    expect(headers["X-Requested-With"]).toBe("XMLHttpRequest");

    expect(saved.id).toBe("PLAN_CUSTOM_1");
    expect(saved.code).toBe("CODE_DISTINCT_99");
    expect(saved.version).toBe(2);
    expect(mockSetDoc).not.toHaveBeenCalled();
    expect(mockClearCache).toHaveBeenCalledTimes(1);
  });

  it("never falls back to client Firestore setDoc on HTTP 401, 403, 404, 409, 422, or 500", async () => {
    for (const status of [401, 403, 404, 409, 422, 500]) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: `ERR_${status}`, message: `Server rejected with ${status}` }),
          { status, headers: { "Content-Type": "application/json" } }
        )
      );

      await expect(SubscriptionPlanRepository.savePlan(basePlan)).rejects.toThrow(
        new RegExp(`ERR_${status}|${status}`)
      );
      expect(mockSetDoc).not.toHaveBeenCalled();
    }
  });

  it("never falls back to client Firestore setDoc when network is unavailable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await expect(SubscriptionPlanRepository.savePlan(basePlan)).rejects.toThrow(/Erreur réseau/i);
    expect(mockSetDoc).not.toHaveBeenCalled();
  });

  it("fails closed when user is unauthenticated (no auth.currentUser)", async () => {
    mockAuthState.currentUser = null;
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(SubscriptionPlanRepository.savePlan(basePlan)).rejects.toThrow(/Authentification SUPER_ADMIN/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockSetDoc).not.toHaveBeenCalled();
  });

  it("archivePlan propagates 401/403/500 without client Firestore fallback", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: "SESSION_REQUIRED", message: "Session active requise sur ce navigateur." }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      )
    );

    await expect(SubscriptionPlanRepository.archivePlan("PLAN_CUSTOM_1")).rejects.toThrow(/SESSION_REQUIRED/);
    expect(mockSetDoc).not.toHaveBeenCalled();
  });

  it("verifies SuperAdminPlatform rethrows errors without duplicate success toast and PlanEditorModal stays open on error", () => {
    const platformSrc = fs.readFileSync(path.resolve("src/pages/SuperAdminPlatform.tsx"), "utf8");
    const managerSrc = fs.readFileSync(path.resolve("src/components/superadmin/SuperAdminPlanManager.tsx"), "utf8");
    const modalSrc = fs.readFileSync(path.resolve("src/components/superadmin/PlanEditorModal.tsx"), "utf8");
    const repoSrc = fs.readFileSync(path.resolve("src/repositories/SubscriptionPlanRepository.ts"), "utf8");

    expect(platformSrc).not.toContain("toast.success(`Forfait ${plan.name} enregistré avec succès.`)");
    expect(platformSrc).not.toContain('toast.success("Forfait archivé (abonnés existants préservés).")');
    expect(repoSrc).not.toMatch(/savePlan[\s\S]*?await setDoc\(/);
    expect(managerSrc).toContain("Échec du changement de statut");
    expect(managerSrc).toContain("Échec de l'archivage");
    expect(modalSrc).toMatch(/try\s*\{\s*setIsSaving\(true\);\s*await onSave\(payload\);[\s\S]*?onClose\(\);\s*\}\s*catch/);
  });
});
