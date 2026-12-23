import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const mockSetDoc = vi.fn();
vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return {
    ...actual,
    setDoc: (...args: any[]) => mockSetDoc(...args),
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

import {
  DEFAULT_SUBSCRIPTION_PLANS,
  SubscriptionPlanRepository,
} from "../../../repositories/SubscriptionPlanRepository";

describe("Gate 26I-F — Synchroniser Standards via Gate 26N Server Pipeline (Unit)", () => {
  const actor = { uid: "sa_uid_test", email: "sa@test.local", name: "Super Admin" };

  beforeEach(() => {
    mockSetDoc.mockReset();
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

  it("1-3 & 8-9. Sends 6 PUT requests, returns server-confirmed plans, preserves id/code, clears cache, never calls setDoc", async () => {
    const calledUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calledUrls.push(String(url));
      expect(init?.method).toBe("PUT");
      expect(init?.credentials).toBe("include");
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer mock-id-token");
      expect(headers["X-CSRF-Token"]).toBeTruthy();
      expect(headers["X-Requested-With"]).toBe("XMLHttpRequest");

      const sent = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          success: true,
          plan: {
            ...sent,
            code: sent.id === "CUSTOM" ? "CUSTOM_DISTINCT_CODE" : sent.code,
            version: 2,
            lastModifiedBy: actor,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const result = await SubscriptionPlanRepository.seedDefaultPlans(actor);

    expect(calledUrls).toHaveLength(DEFAULT_SUBSCRIPTION_PLANS.length);
    expect(calledUrls).toHaveLength(6);
    for (const plan of DEFAULT_SUBSCRIPTION_PLANS) {
      expect(calledUrls).toContain(`/api/superadmin/plans/${encodeURIComponent(plan.id)}`);
    }

    // Proves return value comes from server response, NOT static DEFAULT_SUBSCRIPTION_PLANS
    const customPlan = result.find((p) => p.id === "CUSTOM");
    expect(customPlan?.code).toBe("CUSTOM_DISTINCT_CODE");
    expect(customPlan?.version).toBe(2);
    expect(mockSetDoc).not.toHaveBeenCalled();
    expect(mockClearCache).toHaveBeenCalledTimes(6);
  });

  it("4-6 & 8. Propagates HTTP 401, 403, and 500 without client setDoc fallback or cache clear", async () => {
    for (const status of [401, 403, 500]) {
      mockClearCache.mockReset();
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: `ERR_${status}`, message: `Refused HTTP ${status}` }),
          { status, headers: { "Content-Type": "application/json" } }
        )
      );

      await expect(SubscriptionPlanRepository.seedDefaultPlans(actor)).rejects.toThrow(
        new RegExp(`ERR_${status}|${status}`)
      );
      expect(mockSetDoc).not.toHaveBeenCalled();
      expect(mockClearCache).not.toHaveBeenCalled();
    }
  });

  it("7-8. Propagates network error without client setDoc fallback", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await expect(SubscriptionPlanRepository.seedDefaultPlans(actor)).rejects.toThrow(/Erreur réseau/i);
    expect(mockSetDoc).not.toHaveBeenCalled();
    expect(mockClearCache).not.toHaveBeenCalled();
  });

  it("Rejects unauthenticated calls and mismatched actor UID", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    mockAuthState.currentUser = null;
    await expect(SubscriptionPlanRepository.seedDefaultPlans(actor)).rejects.toThrow(
      /Authentification SUPER_ADMIN requise/i
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    mockAuthState.currentUser = {
      uid: "other_uid",
      email: "other@test.local",
      getIdToken: vi.fn().mockResolvedValue("mock-id-token"),
    };
    await expect(SubscriptionPlanRepository.seedDefaultPlans(actor)).rejects.toThrow(
      /Incohérence d'identité/i
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockSetDoc).not.toHaveBeenCalled();
  });

  it("10-11. Static guard: zero setDoc in repo, success only after loadPlans, double-click lock in PlanManager", () => {
    const repoSrc = fs.readFileSync(path.resolve("src/repositories/SubscriptionPlanRepository.ts"), "utf8");
    const platformSrc = fs.readFileSync(path.resolve("src/pages/SuperAdminPlatform.tsx"), "utf8");
    const managerSrc = fs.readFileSync(path.resolve("src/components/superadmin/SuperAdminPlanManager.tsx"), "utf8");

    const repoCodeOnly = repoSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(repoCodeOnly).not.toMatch(/\bsetDoc\b/);
    expect(repoCodeOnly).not.toMatch(/\bserverTimestamp\b/);

    const seedHandlerMatch = platformSrc.match(
      /const handleSeedDefaults = useCallback\(async \(\) => \{[\s\S]*?\}, \[loadPlans\]\);/
    );
    expect(seedHandlerMatch).toBeTruthy();
    const body = seedHandlerMatch![0];
    expect(body).toContain("getAuthenticatedSuperAdminActor()");
    expect(body.indexOf("await loadPlans();")).toBeLessThan(body.indexOf("toast.success("));
    expect(body).toContain("FeatureResolver.clearCache()");
    expect(body).toContain("err?.message");
    expect(body).toContain("throw err;");

    expect(managerSrc).toContain("isSyncingDefaults");
    expect(managerSrc).toContain("isSyncingDefaultsRef");
    expect(managerSrc).toContain("disabled={isSyncingDefaults}");
    expect(managerSrc).toContain('"Synchronisation..."');
    expect(managerSrc).toMatch(/finally\s*\{[\s\S]*?isSyncingDefaultsRef\.current = false;[\s\S]*?setIsSyncingDefaults\(false\);/);
  });
});
