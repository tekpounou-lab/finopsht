import { describe, it, expect, vi, beforeEach } from "vitest";
import { selectSubscriptionPlanServer } from "../../../services/billing/SubscriptionServerService";

/**
 * In-memory transactional Admin Firestore stub with true atomic commit/rollback semantics
 * so all 14 Lot 2 requirements (RBAC, 404, unpublished plan, idempotency, rollback, PENDING_PAYMENT, cross-tenant)
 * are tested deterministically.
 */
function createInMemoryAdminDb(initialDocs: Record<string, any> = {}, options?: { failOnWritePath?: string }) {
  const store = new Map<string, any>(Object.entries(initialDocs));

  const makeDocRef = (path: string): any => ({
    id: path.split("/").pop()!,
    path,
    collection: (sub: string) => makeCollectionRef(`${path}/${sub}`),
    get: async () => ({
      exists: store.has(path),
      id: path.split("/").pop()!,
      data: () => (store.has(path) ? structuredClone(store.get(path)) : undefined),
    }),
  });

  const makeCollectionRef = (colPath: string): any => ({
    doc: (id: string) => makeDocRef(`${colPath}/${id}`),
    limit: (_n: number) => ({
      get: async () => {
        const prefix = `${colPath}/`;
        const docs = [...store.entries()]
          .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
          .map(([k, v]) => ({ id: k.slice(prefix.length), data: () => structuredClone(v) }));
        return { empty: docs.length === 0, docs };
      },
    }),
  });

  const db: any = {
    store,
    collection: (colPath: string) => makeCollectionRef(colPath),
    runTransaction: async <T,>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const stagedWrites: Array<{ path: string; data: any; merge: boolean }> = [];
      const tx = {
        get: async (ref: any) => ({
          exists: store.has(ref.path),
          id: ref.id,
          data: () => (store.has(ref.path) ? structuredClone(store.get(ref.path)) : undefined),
        }),
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          if (options?.failOnWritePath && ref.path.includes(options.failOnWritePath)) {
            throw new Error(`Simulated atomic failure on ${ref.path}`);
          }
          stagedWrites.push({ path: ref.path, data: structuredClone(data), merge: Boolean(opts?.merge) });
        },
      };
      const result = await fn(tx);
      // Commit atomically ONLY if tx callback succeeded completely
      for (const w of stagedWrites) {
        if (w.merge && store.has(w.path)) {
          store.set(w.path, { ...store.get(w.path), ...w.data });
        } else {
          store.set(w.path, w.data);
        }
      }
      return result;
    },
  };

  return db;
}

describe("Lot 2 — Authoritative Server Subscription Select-Plan (OWNER & SUPER_ADMIN)", () => {
  const baseDocs = () => ({
    "businesses/biz_a": { id: "biz_a", name: "Tenant A", ownerId: "uid_owner_a", plan: "FREE", seats: 5 },
    "businesses/biz_b": { id: "biz_b", name: "Tenant B", ownerId: "uid_owner_b", plan: "STARTER", seats: 10 },
    "business_snapshots/biz_a": { id: "biz_a", subscription: { plan: "FREE", status: "ACTIVE" } },
    "subscription_plans/STARTER": {
      id: "STARTER",
      code: "STARTER",
      name: "Starter Plan",
      price: 49,
      priceUsd: 49,
      priceHtg: 6400,
      currency: "USD",
      billingCycle: "MONTHLY",
      userLimit: 10,
      maxTransactions: 1000,
      featuresEnabled: ["attendance", "payroll", "hr"],
      status: "ACTIVE",
    },
    "subscription_plans/FREE": {
      id: "FREE",
      code: "FREE",
      name: "Free Discovery",
      price: 0,
      priceUsd: 0,
      priceHtg: 0,
      currency: "USD",
      billingCycle: "MONTHLY",
      userLimit: 5,
      maxTransactions: 200,
      featuresEnabled: ["attendance", "hr"],
      status: "ACTIVE",
    },
    "subscription_plans/DRAFT_VIP": {
      id: "DRAFT_VIP",
      code: "DRAFT_VIP",
      name: "Unpublished VIP",
      price: 999,
      priceUsd: 999,
      currency: "USD",
      billingCycle: "MONTHLY",
      userLimit: 500,
      maxTransactions: 50000,
      featuresEnabled: ["attendance", "payroll", "hr", "accounting", "bi", "aiCfo"],
      status: "INACTIVE",
      isPublished: false,
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("1 & 11 & 12 & 13. OWNER selecting paid STARTER for own tenant records honest PENDING_PAYMENT (never fake ACTIVE paid) and syncs documents persistently", async () => {
    const db = createInMemoryAdminDb(baseDocs());
    const res = await selectSubscriptionPlanServer(
      db,
      { uid: "uid_owner_a", email: "owner@a.com", name: "Owner A", role: "OWNER", businessId: "biz_a" },
      { planId: "STARTER", businessId: "biz_a", idempotencyKey: "req_owner_starter_01" }
    );

    expect(res.httpStatus).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.requiresPayment).toBe(true);
    expect(res.body.subscription?.status).toBe("PENDING_PAYMENT");
    expect(res.body.subscription?.pendingPlanId).toBe("STARTER");
    expect(res.body.subscription?.paymentStatus).toBe("AWAITING_PAYMENT");

    // Persistence verified in store across documents (and paid features NOT prematurely unlocked)
    expect(db.store.get("subscriptions/biz_a").status).toBe("PENDING_PAYMENT");
    expect(db.store.get("businesses/biz_a").subscription.status).toBe("PENDING_PAYMENT");
    expect(db.store.get("businesses/biz_a").subscription.pendingPlanId).toBe("STARTER");
    expect(db.store.get("business_settings/biz_a").subscription.status).toBe("PENDING_PAYMENT");
    expect(db.store.get("business_snapshots/biz_a").subscription.status).toBe("PENDING_PAYMENT");
    expect(db.store.has("features/biz_a")).toBe(false);
  });

  it("2 & 14. OWNER CANNOT select a plan for another business (403 CROSS_TENANT_FORBIDDEN, zero writes)", async () => {
    const db = createInMemoryAdminDb(baseDocs());
    const res = await selectSubscriptionPlanServer(
      db,
      { uid: "uid_owner_a", email: "owner@a.com", role: "OWNER", businessId: "biz_a" },
      { planId: "STARTER", businessId: "biz_b", idempotencyKey: "req_cross_01" }
    );

    expect(res.httpStatus).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe("CROSS_TENANT_FORBIDDEN");
    expect(db.store.has("subscriptions/biz_b")).toBe(false);
  });

  it("3 & 4. ADMIN, MANAGER, EMPLOYEE, AUDITOR and unauthenticated users are DENIED (403 / 401)", async () => {
    const db = createInMemoryAdminDb(baseDocs());

    const unauth = await selectSubscriptionPlanServer(db, null, { planId: "STARTER" });
    expect(unauth.httpStatus).toBe(401);

    for (const role of ["ADMIN", "MANAGER", "EMPLOYEE", "AUDITOR", "JUNIOR_TELLER"]) {
      const res = await selectSubscriptionPlanServer(
        db,
        { uid: `uid_${role}`, email: `${role}@a.com`, role, businessId: "biz_a" },
        { planId: "STARTER", businessId: "biz_a" }
      );
      expect(res.httpStatus).toBe(403);
      expect(res.body.error).toBe("FORBIDDEN_ROLE");
    }
  });

  it("5. SUPER_ADMIN can assign STARTER to any tenant, activating atomically across businesses/subscriptions/business_settings/features/snapshots with real actor forensic log", async () => {
    const db = createInMemoryAdminDb(baseDocs());
    const res = await selectSubscriptionPlanServer(
      db,
      { uid: "uid_sa_real", email: "boss@finops.ht", name: "Platform Admin", role: "SUPER_ADMIN" },
      { planId: "STARTER", businessId: "biz_a", idempotencyKey: "req_sa_assign_01" }
    );

    expect(res.httpStatus).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.requiresPayment).toBe(false);
    expect(res.body.subscription?.status).toBe("ACTIVE");
    expect(res.body.subscription?.startDate).toBeTruthy();
    expect(res.body.subscription?.endDate).toBeTruthy();

    expect(db.store.get("businesses/biz_a").plan).toBe("STARTER");
    expect(db.store.get("subscriptions/biz_a").status).toBe("ACTIVE");
    expect(db.store.get("business_settings/biz_a").subscription.status).toBe("ACTIVE");
    expect(db.store.get("features/biz_a").payroll).toBe(true);
    expect(db.store.get("business_snapshots/biz_a").subscription.status).toBe("ACTIVE");

    // Verify forensic log captured real authenticated UID (never hardcoded "super_admin")
    const forensicKey = [...db.store.keys()].find((k) => k.startsWith("forensic_logs/"));
    expect(forensicKey).toBeDefined();
    expect(db.store.get(forensicKey!).userId).toBe("uid_sa_real");
    expect(db.store.get(forensicKey!).userEmail).toBe("boss@finops.ht");
  });

  it("6 & 7. Non-existent plan returns 404; unpublished/inactive plan returns 400 PLAN_NOT_PUBLISHED", async () => {
    const db = createInMemoryAdminDb(baseDocs());
    const owner = { uid: "uid_owner_a", email: "owner@a.com", role: "OWNER", businessId: "biz_a" };

    const missing = await selectSubscriptionPlanServer(db, owner, { planId: "NON_EXISTENT_PLAN" });
    expect(missing.httpStatus).toBe(404);
    expect(missing.body.error).toBe("PLAN_NOT_FOUND");

    const unpublished = await selectSubscriptionPlanServer(db, owner, { planId: "DRAFT_VIP" });
    expect(unpublished.httpStatus).toBe(400);
    expect(unpublished.body.error).toBe("PLAN_NOT_PUBLISHED");
  });

  it("8 & 9. Double submission & request replay with same idempotencyKey returns cached idempotent response with zero duplicate forensic logs", async () => {
    const db = createInMemoryAdminDb(baseDocs());
    const owner = { uid: "uid_owner_a", email: "owner@a.com", role: "OWNER", businessId: "biz_a" };

    const first = await selectSubscriptionPlanServer(db, owner, {
      planId: "STARTER",
      businessId: "biz_a",
      idempotencyKey: "idemp_double_click_1",
    });
    const replay = await selectSubscriptionPlanServer(db, owner, {
      planId: "STARTER",
      businessId: "biz_a",
      idempotencyKey: "idemp_double_click_1",
    });

    expect(first.httpStatus).toBe(200);
    expect(replay.httpStatus).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.subscription?.status).toBe("PENDING_PAYMENT");

    const forensicKeys = [...db.store.keys()].filter((k) => k.startsWith("forensic_logs/"));
    expect(forensicKeys).toHaveLength(1);
  });

  it("10. Intermediate transaction failure rolls back completely (zero partial synchronization)", async () => {
    const db = createInMemoryAdminDb(baseDocs(), { failOnWritePath: "business_settings/biz_a" });
    const sa = { uid: "uid_sa_real", email: "boss@finops.ht", role: "SUPER_ADMIN" };

    await expect(
      selectSubscriptionPlanServer(db, sa, {
        planId: "STARTER",
        businessId: "biz_a",
        idempotencyKey: "req_atomic_fail_1",
      })
    ).rejects.toThrow(/Simulated atomic failure/);

    // Original state 100% untouched (no partial write to businesses, subscriptions, features, or forensic_logs)
    expect(db.store.get("businesses/biz_a").plan).toBe("FREE");
    expect(db.store.has("subscriptions/biz_a")).toBe(false);
    expect(db.store.has("features/biz_a")).toBe(false);
  });
});
