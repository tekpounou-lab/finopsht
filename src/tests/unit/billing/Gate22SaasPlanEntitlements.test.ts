import { describe, it, expect, beforeEach } from "vitest";
import {
  DEFAULT_SUBSCRIPTION_PLANS,
  SubscriptionPlanDocument,
} from "../../../constants/subscriptionPlans";
import {
  ALL_SAAS_MODULE_IDS,
  SAAS_MODULES,
  getSaasModuleForTab,
  normalizeSaasModuleId,
} from "../../../constants/saasModules";
import {
  resolveEffectiveEntitlements,
  checkModuleEntitlement,
  checkQuotaAllowance,
  computePlanCyclePrice,
} from "../../../services/billing/SaaSEntitlementEngine";
import {
  resolveTenantEntitlementsServer,
  enforceServerModuleEntitlement,
  enforceServerQuotaAllowance,
  savePlanCommercialServer,
  archivePlanCommercialServer,
  updateTenantOverridesServer,
  invalidateServerEntitlementCache,
} from "../../../services/billing/ServerEntitlementGuard";
import { selectSubscriptionPlanServer } from "../../../services/billing/SubscriptionServerService";
import { PermissionService } from "../../../services/PermissionService";
import {
  resolveSubscriptionViewModel,
  isModuleIncludedInSubscription,
} from "../../../services/billing/subscriptionViewModel";

/**
 * In-memory Firestore Admin SDK harness supporting nested subcollections
 * (businesses/{id}/settings/features), transactions, queries, and audit logs.
 */
function createInMemoryAdminDb() {
  const store = new Map<string, Record<string, any>>();

  const makeDocRef = (path: string): any => ({
    id: path.split("/").pop() || "",
    path,
    async get() {
      const data = store.get(path);
      return {
        id: path.split("/").pop() || "",
        exists: data !== undefined,
        data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
      };
    },
    async set(data: Record<string, any>, opts?: { merge?: boolean }) {
      const prev = opts?.merge ? store.get(path) || {} : {};
      store.set(path, JSON.parse(JSON.stringify({ ...prev, ...data })));
    },
    async update(data: Record<string, any>) {
      const prev = store.get(path) || {};
      store.set(path, JSON.parse(JSON.stringify({ ...prev, ...data })));
    },
    async delete() {
      store.delete(path);
    },
    collection(subName: string) {
      return makeCollectionRef(`${path}/${subName}`);
    },
  });

  const makeCollectionRef = (colPath: string): any => ({
    doc(id?: string) {
      const docId = id || `auto_${Math.random().toString(36).slice(2, 10)}`;
      return makeDocRef(`${colPath}/${docId}`);
    },
    async get() {
      const prefix = `${colPath}/`;
      const docs: any[] = [];
      for (const [k, v] of store.entries()) {
        if (k.startsWith(prefix) && !k.slice(prefix.length).includes("/")) {
          docs.push({
            id: k.slice(prefix.length),
            exists: true,
            data: () => JSON.parse(JSON.stringify(v)),
          });
        }
      }
      return { empty: docs.length === 0, docs };
    },
    where(field: string, _op: string, value: any) {
      return {
        async get() {
          const all = await makeCollectionRef(colPath).get();
          const filtered = all.docs.filter((d: any) => d.data()?.[field] === value);
          return { empty: filtered.length === 0, docs: filtered };
        },
      };
    },
  });

  const db: any = {
    store,
    collection(name: string) {
      return makeCollectionRef(name);
    },
    doc(path: string) {
      return makeDocRef(path);
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
        delete: (ref: any) => ref.delete(),
      };
      return fn(tx);
    },
  };

  // Seed default plans into subscription_plans collection
  for (const plan of DEFAULT_SUBSCRIPTION_PLANS) {
    store.set(`subscription_plans/${plan.id}`, JSON.parse(JSON.stringify(plan)));
  }

  return db;
}

const SUPER_ADMIN_ACTOR = {
  uid: "sa_root_1",
  email: "superadmin@finops.ht",
  name: "Super Admin",
  role: "SUPER_ADMIN",
  isSuperAdmin: true,
};

function makeTenantActor(businessId: string, role = "OWNER", uid = `user_${businessId}`) {
  return {
    uid,
    email: `${role.toLowerCase()}@${businessId}.ht`,
    name: `${role} ${businessId}`,
    role,
    businessId,
    isSuperAdmin: false,
  };
}

function seedTenant(
  db: any,
  businessId: string,
  planId: string,
  status: string = "ACTIVE",
  extraSub: Record<string, any> = {}
) {
  const plan = db.store.get(`subscription_plans/${planId}`) ||
    DEFAULT_SUBSCRIPTION_PLANS.find((p) => p.id === planId)!;

  db.store.set(`businesses/${businessId}`, {
    id: businessId,
    name: `Entreprise ${businessId}`,
    subscription: {
      plan: planId,
      planId,
      status,
      seats: plan?.userLimit ?? 10,
    },
  });

  db.store.set(`subscriptions/${businessId}`, {
    business_id: businessId,
    businessId,
    plan: planId,
    planId,
    status,
    planVersion: plan?.version ?? 1,
    entitlementPolicy: plan?.changePolicy ?? "IMMEDIATE",
    planSnapshot: {
      id: plan.id,
      name: plan.name,
      version: plan.version ?? 1,
      priceUsd: plan.priceUsd,
      priceHtg: plan.priceHtg,
      featuresEnabled: [...(plan.featuresEnabled || [])],
      quotas: {
        maxEmployees: plan.quotas?.maxEmployees ?? plan.userLimit ?? 10,
        maxBranches: plan.quotas?.maxBranches ?? plan.maxBranches ?? 1,
        maxMonthlyTransactions:
          plan.quotas?.maxMonthlyTransactions ?? plan.maxTransactions ?? 1000,
        storageMb: plan.quotas?.storageMb ?? plan.maxStorageMB ?? 1000,
      },
    },
    allowedLimits: {
      maxEmployees: plan.userLimit,
      maxBranches: plan.maxBranches ?? 1,
      maxTransactions: plan.maxTransactions ?? 1000,
      storageMb: plan.maxStorageMB ?? 1000,
    },
    ...extraSub,
  });
}

describe("GATE 22 — FINOPS SaaS Plan Engine & Dynamic Module Entitlements", () => {
  let db: any;

  beforeEach(() => {
    db = createInMemoryAdminDb();
    invalidateServerEntitlementCache();
    PermissionService.reset();
  });

  it("Scenario 1: SUPER_ADMIN creates a custom plan -> stored in catalog with exact modules, multi-cycle prices & quotas", async () => {
    const res = await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      id: "GROWTH_HT",
      code: "GROWTH_HT",
      name: "Growth Haïti 35",
      description: "Forfait PME avec BI et Commissions",
      priceUsd: 219,
      priceHtg: 28700,
      userLimit: 35,
      maxBranches: 3,
      maxTransactions: 15000,
      maxStorageMB: 8000,
      featuresEnabled: ["attendance", "payroll", "hr", "accounting", "bi", "commissionEngine"],
      status: "ACTIVE",
      isPublished: true,
      changePolicy: "IMMEDIATE",
      pricing: {
        monthlyUsd: 219,
        monthlyHtg: 28700,
        quarterlyDiscountPct: 5,
        annualDiscountPct: 15,
      },
    });

    expect(res.httpStatus).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.plan?.id).toBe("GROWTH_HT");
    expect(res.body.plan?.version).toBe(1);
    expect(res.body.plan?.featuresEnabled).toEqual([
      "attendance",
      "payroll",
      "hr",
      "accounting",
      "bi",
      "commissionEngine",
    ]);

    const saved = db.store.get("subscription_plans/GROWTH_HT") as SubscriptionPlanDocument;
    expect(saved).toBeDefined();
    expect(saved.quotas?.maxEmployees).toBe(35);
    expect(saved.quotas?.maxBranches).toBe(3);

    const annualQuote = computePlanCyclePrice(saved, "ANNUAL", "USD");
    expect(annualQuote.discountPct).toBe(15);
    expect(annualQuote.totalAmount).toBe(Math.round(219 * 12 * 0.85));

    // Audit log written
    const auditLogs = await db.collection("plan_audit_logs").get();
    expect(auditLogs.docs.length).toBeGreaterThanOrEqual(1);
    expect(auditLogs.docs[0].data().action).toBe("PLAN_CREATED");
  });

  it("Scenario 2: SUPER_ADMIN enables a module on STARTER (bi) -> Starter tenant immediately gains access in PermissionService & backend guard", async () => {
    seedTenant(db, "biz_starter_1", "STARTER", "ACTIVE");
    const owner = makeTenantActor("biz_starter_1", "OWNER");

    // Before: BI is denied on STARTER
    const beforeGuard = await enforceServerModuleEntitlement(db, owner, "biz_starter_1", "bi");
    expect(beforeGuard.allowed).toBe(false);
    expect(beforeGuard.httpStatus).toBe(403);
    expect(beforeGuard.error).toBe("MODULE_NOT_ENTITLED");

    // SUPER_ADMIN adds "bi" to STARTER plan (IMMEDIATE policy)
    const starterPlan = db.store.get("subscription_plans/STARTER");
    const saveRes = await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      ...starterPlan,
      featuresEnabled: [...starterPlan.featuresEnabled, "bi"],
      changePolicy: "IMMEDIATE",
    });
    expect(saveRes.httpStatus).toBe(200);

    // After refresh: backend guard allows BI and PermissionService reflects it (no hardcoded STARTER override!)
    const afterGuard = await enforceServerModuleEntitlement(db, owner, "biz_starter_1", "bi");
    expect(afterGuard.allowed).toBe(true);
    expect(afterGuard.httpStatus).toBe(200);

    PermissionService.init("OWNER", [], {} as any, "STARTER");
    PermissionService.setEffectiveEntitlements(afterGuard.entitlements!);
    expect(PermissionService.hasModule("bi")).toBe(true);
    expect(PermissionService.hasModule("aiCfo")).toBe(false);
  });

  it("Scenario 3: SUPER_ADMIN disables a module on PROFESSIONAL (accounting) -> Pro tenant loses access in UI & backend returns 403", async () => {
    seedTenant(db, "biz_pro_1", "PROFESSIONAL", "ACTIVE");
    const owner = makeTenantActor("biz_pro_1", "OWNER");

    // Initially accounting is allowed on PROFESSIONAL
    const before = await enforceServerModuleEntitlement(db, owner, "biz_pro_1", "accounting");
    expect(before.allowed).toBe(true);

    // SUPER_ADMIN removes accounting from PROFESSIONAL
    const proPlan = db.store.get("subscription_plans/PROFESSIONAL");
    await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      ...proPlan,
      featuresEnabled: proPlan.featuresEnabled.filter((m: string) => m !== "accounting"),
      changePolicy: "IMMEDIATE",
    });

    // Backend denies immediately with 403 MODULE_NOT_ENTITLED
    const after = await enforceServerModuleEntitlement(db, owner, "biz_pro_1", "accounting");
    expect(after.allowed).toBe(false);
    expect(after.httpStatus).toBe(403);
    expect(after.error).toBe("MODULE_NOT_ENTITLED");

    // UI PermissionService denies accounting & ledger alias
    PermissionService.init("OWNER", [], {} as any, "PROFESSIONAL");
    PermissionService.setEffectiveEntitlements(after.entitlements!);
    expect(PermissionService.hasModule("accounting")).toBe(false);
    expect(PermissionService.hasModule("ledger")).toBe(false);
  });

  it("Scenario 4: SUPER_ADMIN updates plan price -> new pricing reflects new tariff while historical subscription payment record is untouched", async () => {
    seedTenant(db, "biz_hist_1", "PROFESSIONAL", "ACTIVE", {
      paymentReference: "INV_2026_001",
      paidAmountUsd: 149,
    });
    const historicalPaymentBefore = db.store.get("subscriptions/biz_hist_1").paidAmountUsd;

    const proPlan = db.store.get("subscription_plans/PROFESSIONAL");
    await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      ...proPlan,
      priceUsd: 179,
      priceHtg: 23450,
    });

    const updatedPlan = db.store.get("subscription_plans/PROFESSIONAL");
    expect(updatedPlan.priceUsd).toBe(179);
    expect(updatedPlan.priceHtg).toBe(23450);

    // Historical paid amount on existing subscription MUST NOT be mutated
    expect(db.store.get("subscriptions/biz_hist_1").paidAmountUsd).toBe(historicalPaymentBefore);
    expect(db.store.get("subscriptions/biz_hist_1").planSnapshot.priceUsd).toBe(149);
  });

  it("Scenario 5: SUPER_ADMIN reduces employee quota below existing headcount -> existing employees preserved, new creation blocked with QUOTA_EXCEEDED", async () => {
    seedTenant(db, "biz_quota_1", "STARTER", "ACTIVE");
    const owner = makeTenantActor("biz_quota_1", "OWNER");

    // Seed 8 existing active employees
    for (let i = 1; i <= 8; i++) {
      db.store.set(`employees/emp_${i}`, {
        id: `emp_${i}`,
        business_id: "biz_quota_1",
        status: "ACTIVE",
        isActive: true,
      });
    }

    // SUPER_ADMIN lowers STARTER maxEmployees to 5
    const starterPlan = db.store.get("subscription_plans/STARTER");
    await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      ...starterPlan,
      userLimit: 5,
      quotas: { ...starterPlan.quotas, maxEmployees: 5 },
      changePolicy: "IMMEDIATE",
    });

    // Verify all 8 existing employees remain intact (non-destructive)
    const empSnap = await db.collection("employees").where("business_id", "==", "biz_quota_1").get();
    expect(empSnap.docs.length).toBe(8);

    // Verify adding 1 new employee (8 + 1 > 5) is blocked with 403 QUOTA_EXCEEDED
    const quotaGuard = await enforceServerQuotaAllowance(db, owner, "biz_quota_1", "maxEmployees", 8, 1);
    expect(quotaGuard.allowed).toBe(false);
    expect(quotaGuard.httpStatus).toBe(403);
    expect(quotaGuard.error).toBe("QUOTA_EXCEEDED");

    // PermissionService.checkLimit also reflects dynamic limit 5
    PermissionService.init("OWNER", [], {} as any, "STARTER");
    PermissionService.setEffectiveEntitlements(quotaGuard.entitlements!);
    const uiLimit = PermissionService.checkLimit("employees", 8);
    expect(uiLimit.exceeded).toBe(true);
    expect(uiLimit.limit).toBe(5);
  });

  it("Scenario 6: SUPER_ADMIN archives a plan -> hidden from published catalog & rejected for new clients, existing subscriber retains access", async () => {
    await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      id: "LEGACY_SILVER",
      code: "LEGACY_SILVER",
      name: "Legacy Silver",
      priceUsd: 79,
      priceHtg: 10300,
      userLimit: 15,
      featuresEnabled: ["attendance", "payroll", "hr", "accounting"],
      status: "ACTIVE",
      isPublished: true,
    });

    seedTenant(db, "biz_legacy_1", "LEGACY_SILVER", "ACTIVE");
    const existingOwner = makeTenantActor("biz_legacy_1", "OWNER");
    const newClientOwner = makeTenantActor("biz_new_client", "OWNER");
    seedTenant(db, "biz_new_client", "STARTER", "ACTIVE");

    // Archive LEGACY_SILVER
    const archRes = await archivePlanCommercialServer(db, SUPER_ADMIN_ACTOR, "LEGACY_SILVER");
    expect(archRes.httpStatus).toBe(200);
    expect(db.store.get("subscription_plans/LEGACY_SILVER").status).toBe("ARCHIVED");
    expect(db.store.get("subscription_plans/LEGACY_SILVER").isPublished).toBe(false);

    // Existing subscriber still retains access to accounting
    const existingCheck = await enforceServerModuleEntitlement(
      db,
      existingOwner,
      "biz_legacy_1",
      "accounting"
    );
    expect(existingCheck.allowed).toBe(true);

    // New client cannot subscribe to archived plan
    const selectRes = await selectSubscriptionPlanServer(db, newClientOwner, {
      planId: "LEGACY_SILVER",
      businessId: "biz_new_client",
      idempotencyKey: "try_archived_plan_1",
    });
    expect(selectRes.httpStatus).toBe(400);
    expect(selectRes.body.error).toBe("PLAN_NOT_PUBLISHED");
  });

  it("Scenario 7: Non-SUPER_ADMIN (OWNER, ADMIN, MANAGER, EMPLOYEE) cannot edit plans, archive plans, or grant overrides", async () => {
    for (const role of ["OWNER", "ADMIN", "MANAGER", "EMPLOYEE"]) {
      const actor = makeTenantActor("biz_rbac_1", role);

      const editRes = await savePlanCommercialServer(db, actor, {
        id: "STARTER",
        name: "Hacked Starter",
        priceUsd: 0,
        featuresEnabled: [...ALL_SAAS_MODULE_IDS],
      });
      expect(editRes.httpStatus).toBe(403);
      expect(editRes.body.error).toBe("FORBIDDEN_ROLE");

      const archiveRes = await archivePlanCommercialServer(db, actor, "STARTER");
      expect(archiveRes.httpStatus).toBe(403);

      const overrideRes = await updateTenantOverridesServer(db, actor, "biz_rbac_1", {
        modules: { aiCfo: { enabled: true } },
      });
      expect(overrideRes.httpStatus).toBe(403);
      expect(overrideRes.body.error).toBe("FORBIDDEN_ROLE");
    }
  });

  it("Scenario 8: Direct backend API access to disabled module is blocked (403 MODULE_NOT_ENTITLED)", async () => {
    seedTenant(db, "biz_starter_api", "STARTER", "ACTIVE");
    const owner = makeTenantActor("biz_starter_api", "OWNER");

    const aiCheck = await enforceServerModuleEntitlement(db, owner, "biz_starter_api", "aiCfo");
    expect(aiCheck.allowed).toBe(false);
    expect(aiCheck.httpStatus).toBe(403);
    expect(aiCheck.error).toBe("MODULE_NOT_ENTITLED");

    const vaultCheck = await enforceServerModuleEntitlement(db, owner, "biz_starter_api", "auditVault");
    expect(vaultCheck.allowed).toBe(false);
    expect(vaultCheck.httpStatus).toBe(403);

    // SUPER_ADMIN platform supervision bypasses client plan lock cleanly
    const saCheck = await enforceServerModuleEntitlement(db, SUPER_ADMIN_ACTOR, "biz_starter_api", "aiCfo");
    expect(saCheck.allowed).toBe(true);
    expect(saCheck.httpStatus).toBe(200);
  });

  it("Scenario 9 & 10: Client upgrade (Starter -> Pro -> Business) expands modules & quotas; downgrade (Business -> Starter) locks removed modules", async () => {
    seedTenant(db, "biz_tier_1", "STARTER", "ACTIVE");
    const owner = makeTenantActor("biz_tier_1", "OWNER");

    // Upgrade to PROFESSIONAL via SUPER_ADMIN / confirmed payment
    const upPro = await selectSubscriptionPlanServer(db, SUPER_ADMIN_ACTOR, {
      planId: "PROFESSIONAL",
      businessId: "biz_tier_1",
      idempotencyKey: "upgrade_pro_1",
    });
    expect(upPro.httpStatus).toBe(200);

    let ent = await resolveTenantEntitlementsServer(db, "biz_tier_1", { bypassCache: true });
    expect(ent.planId).toBe("PROFESSIONAL");
    expect(ent.modules.accounting).toBe(true);
    expect(ent.modules.bi).toBe(true);
    expect(ent.modules.aiCfo).toBe(false);
    expect(ent.quotas.maxEmployees).toBe(50);

    // Upgrade to BUSINESS
    const upBiz = await selectSubscriptionPlanServer(db, SUPER_ADMIN_ACTOR, {
      planId: "BUSINESS",
      businessId: "biz_tier_1",
      idempotencyKey: "upgrade_biz_2",
    });
    expect(upBiz.httpStatus).toBe(200);

    ent = await resolveTenantEntitlementsServer(db, "biz_tier_1", { bypassCache: true });
    expect(ent.planId).toBe("BUSINESS");
    expect(ent.modules.aiCfo).toBe(true);
    expect(ent.modules.multiBranch).toBe(true);
    expect(ent.quotas.maxEmployees).toBe(150);

    // Downgrade back to STARTER -> aiCfo, accounting, bi, multiBranch locked immediately
    const downStarter = await selectSubscriptionPlanServer(db, SUPER_ADMIN_ACTOR, {
      planId: "STARTER",
      businessId: "biz_tier_1",
      idempotencyKey: "downgrade_starter_3",
    });
    expect(downStarter.httpStatus).toBe(200);

    const checkAi = await enforceServerModuleEntitlement(db, owner, "biz_tier_1", "aiCfo");
    const checkAcc = await enforceServerModuleEntitlement(db, owner, "biz_tier_1", "accounting");
    expect(checkAi.allowed).toBe(false);
    expect(checkAcc.allowed).toBe(false);
    expect(checkAi.entitlements?.quotas.maxEmployees).toBe(10);
  });

  it("Scenario 11: Explicit traceable & revocable individual commercial override (grant & revoke without altering base plan)", async () => {
    seedTenant(db, "biz_ovr_1", "STARTER", "ACTIVE");
    const owner = makeTenantActor("biz_ovr_1", "OWNER");

    // Grant aiCfo override with commercial reason
    const grantRes = await updateTenantOverridesServer(db, SUPER_ADMIN_ACTOR, "biz_ovr_1", {
      modules: {
        aiCfo: { enabled: true, reason: "Pilote commercial AI CFO 30j" },
      },
      quotas: { maxEmployees: 25 },
      reason: "Pilote commercial AI CFO 30j",
    });
    expect(grantRes.httpStatus).toBe(200);
    expect(grantRes.body.effectiveEntitlements?.modules.aiCfo).toBe(true);
    expect(grantRes.body.effectiveEntitlements?.moduleSources.aiCfo).toBe("OVERRIDE_GRANT");
    expect(grantRes.body.effectiveEntitlements?.quotas.maxEmployees).toBe(25);

    // Backend allows aiCfo for biz_ovr_1
    const allowCheck = await enforceServerModuleEntitlement(db, owner, "biz_ovr_1", "aiCfo");
    expect(allowCheck.allowed).toBe(true);

    // Base STARTER plan remains clean & unmodified
    expect(db.store.get("subscription_plans/STARTER").featuresEnabled).not.toContain("aiCfo");

    // Revoke all overrides -> falls back cleanly to STARTER base lock
    const revokeRes = await updateTenantOverridesServer(db, SUPER_ADMIN_ACTOR, "biz_ovr_1", {
      clearAll: true,
      reason: "Fin du pilote commercial",
    });
    expect(revokeRes.httpStatus).toBe(200);
    expect(revokeRes.body.effectiveEntitlements?.modules.aiCfo).toBe(false);
    expect(revokeRes.body.effectiveEntitlements?.moduleSources.aiCfo).toBe("NOT_IN_PLAN");
    expect(revokeRes.body.effectiveEntitlements?.quotas.maxEmployees).toBe(10);

    const denyCheck = await enforceServerModuleEntitlement(db, owner, "biz_ovr_1", "aiCfo");
    expect(denyCheck.allowed).toBe(false);
    expect(denyCheck.httpStatus).toBe(403);
  });

  it("Scenario 12: Strict multi-tenant isolation — overrides & plan changes on Tenant A never leak to Tenant B", async () => {
    seedTenant(db, "biz_tenant_A", "STARTER", "ACTIVE");
    seedTenant(db, "biz_tenant_B", "STARTER", "ACTIVE");
    const ownerA = makeTenantActor("biz_tenant_A", "OWNER");
    const ownerB = makeTenantActor("biz_tenant_B", "OWNER");

    await updateTenantOverridesServer(db, SUPER_ADMIN_ACTOR, "biz_tenant_A", {
      modules: { aiCfo: { enabled: true, reason: "Accord Tenant A uniquement" } },
    });

    const checkA = await enforceServerModuleEntitlement(db, ownerA, "biz_tenant_A", "aiCfo");
    const checkB = await enforceServerModuleEntitlement(db, ownerB, "biz_tenant_B", "aiCfo");
    expect(checkA.allowed).toBe(true);
    expect(checkB.allowed).toBe(false);

    // Tenant A OWNER cannot select a plan for Tenant B
    const crossTenantSelect = await selectSubscriptionPlanServer(db, ownerA, {
      planId: "BUSINESS",
      businessId: "biz_tenant_B",
      idempotencyKey: "cross_tenant_attack_1",
    });
    expect(crossTenantSelect.httpStatus).toBe(403);
    expect(crossTenantSelect.body.error).toBe("CROSS_TENANT_FORBIDDEN");
  });

  it("Change Policy NEXT_RENEWAL preserves existing subscriber snapshot until renewal while new subscribers get updated plan", async () => {
    seedTenant(db, "biz_existing_pro", "PROFESSIONAL", "ACTIVE");
    const existingOwner = makeTenantActor("biz_existing_pro", "OWNER");

    // SUPER_ADMIN removes BI on PROFESSIONAL with NEXT_RENEWAL policy
    const proPlan = db.store.get("subscription_plans/PROFESSIONAL");
    await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      ...proPlan,
      featuresEnabled: proPlan.featuresEnabled.filter((m: string) => m !== "bi"),
      changePolicy: "NEXT_RENEWAL",
    });

    // Existing subscriber retains BI via its contractual planSnapshot!
    const existingCheck = await enforceServerModuleEntitlement(db, existingOwner, "biz_existing_pro", "bi");
    expect(existingCheck.allowed).toBe(true);

    // Brand new subscriber signing up to PROFESSIONAL v2 does NOT get BI
    seedTenant(db, "biz_new_pro", "STARTER", "ACTIVE");
    await selectSubscriptionPlanServer(db, SUPER_ADMIN_ACTOR, {
      planId: "PROFESSIONAL",
      businessId: "biz_new_pro",
      idempotencyKey: "new_pro_v2_1",
    });
    const newOwner = makeTenantActor("biz_new_pro", "OWNER");
    const newCheck = await enforceServerModuleEntitlement(db, newOwner, "biz_new_pro", "bi");
    expect(newCheck.allowed).toBe(false);
  });

  it("Lifecycle States: EXPIRED, SUSPENDED, INACTIVE, expired TRIAL, and missing subscription all fail closed", async () => {
    const expiredStatuses = ["EXPIRED", "SUSPENDED", "INACTIVE", "BLOCKED", "CANCELLED"];
    for (const status of expiredStatuses) {
      const bizId = `biz_status_${status.toLowerCase()}`;
      seedTenant(db, bizId, "ENTERPRISE", status);
      const owner = makeTenantActor(bizId, "OWNER");
      const guard = await enforceServerModuleEntitlement(db, owner, bizId, "payroll");
      expect(guard.allowed).toBe(false);
      expect(guard.httpStatus).toBe(403);
      expect(guard.error).toBe("SUBSCRIPTION_INACTIVE");
    }

    // Expired TRIAL fails closed
    seedTenant(db, "biz_trial_exp", "TRIAL", "TRIAL", {
      trialEndsAt: "2020-01-01T00:00:00.000Z",
    });
    const trialOwner = makeTenantActor("biz_trial_exp", "OWNER");
    const trialGuard = await enforceServerModuleEntitlement(db, trialOwner, "biz_trial_exp", "payroll");
    expect(trialGuard.allowed).toBe(false);
    expect(trialGuard.httpStatus).toBe(403);

    // Unknown / missing tenant fails closed
    const ghostOwner = makeTenantActor("biz_missing_999", "OWNER");
    const missingGuard = await enforceServerModuleEntitlement(db, ghostOwner, "biz_missing_999", "attendance");
    expect(missingGuard.allowed).toBe(false);
    expect(missingGuard.httpStatus).toBe(403);
  });

  it("Phase 8 End-to-End Journey: Disable BI on PRO -> Refresh -> Hidden/Blocked -> Re-enable BI -> Restored -> Individual Override Grant & Revoke", async () => {
    seedTenant(db, "biz_e2e_pro", "PROFESSIONAL", "ACTIVE");
    const owner = makeTenantActor("biz_e2e_pro", "OWNER");
    const proPlan = db.store.get("subscription_plans/PROFESSIONAL");

    // Step 1: SUPER_ADMIN disables BI on PROFESSIONAL
    await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      ...proPlan,
      featuresEnabled: proPlan.featuresEnabled.filter((m: string) => m !== "bi"),
      changePolicy: "IMMEDIATE",
    });

    // Step 2: Client refreshes entitlements -> UI & Backend deny BI
    const entDisabled = await resolveTenantEntitlementsServer(db, "biz_e2e_pro", { bypassCache: true });
    PermissionService.init("OWNER", [], {} as any, "PROFESSIONAL");
    PermissionService.setEffectiveEntitlements(entDisabled);
    expect(PermissionService.hasModule("bi")).toBe(false);

    const apiDenied = await enforceServerModuleEntitlement(db, owner, "biz_e2e_pro", "bi");
    expect(apiDenied.allowed).toBe(false);
    expect(apiDenied.httpStatus).toBe(403);

    // Subscription viewModel also shows BI as NOT included
    const updatedPlans = [db.store.get("subscription_plans/PROFESSIONAL")];
    const vmDisabled = resolveSubscriptionViewModel({
      subscriptionDoc: db.store.get("subscriptions/biz_e2e_pro"),
      businessDoc: db.store.get("businesses/biz_e2e_pro"),
      plans: updatedPlans,
    });
    expect(isModuleIncludedInSubscription(vmDisabled, "bi")).toBe(false);

    // Step 3: SUPER_ADMIN re-enables BI on PROFESSIONAL
    const latestPro = db.store.get("subscription_plans/PROFESSIONAL");
    await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      ...latestPro,
      featuresEnabled: [...latestPro.featuresEnabled, "bi"],
      changePolicy: "IMMEDIATE",
    });

    // Step 4: Client refreshes -> UI & Backend restore BI
    const entRestored = await resolveTenantEntitlementsServer(db, "biz_e2e_pro", { bypassCache: true });
    PermissionService.setEffectiveEntitlements(entRestored);
    expect(PermissionService.hasModule("bi")).toBe(true);
    const apiRestored = await enforceServerModuleEntitlement(db, owner, "biz_e2e_pro", "bi");
    expect(apiRestored.allowed).toBe(true);

    // Step 5: SUPER_ADMIN grants individual override for aiCfo, then revokes it
    await updateTenantOverridesServer(db, SUPER_ADMIN_ACTOR, "biz_e2e_pro", {
      modules: { aiCfo: { enabled: true, reason: "Demo VIP" } },
    });
    const entWithOverride = await resolveTenantEntitlementsServer(db, "biz_e2e_pro", { bypassCache: true });
    PermissionService.setEffectiveEntitlements(entWithOverride);
    expect(PermissionService.hasModule("aiCfo")).toBe(true);
    expect(checkModuleEntitlement(entWithOverride, "aiCfo").allowed).toBe(true);

    await updateTenantOverridesServer(db, SUPER_ADMIN_ACTOR, "biz_e2e_pro", {
      modules: { aiCfo: null },
    });
    const entRevoked = await resolveTenantEntitlementsServer(db, "biz_e2e_pro", { bypassCache: true });
    PermissionService.setEffectiveEntitlements(entRevoked);
    expect(PermissionService.hasModule("aiCfo")).toBe(false);
    expect(checkQuotaAllowance(entRevoked, "maxEmployees", 10, 1).allowed).toBe(true);
  });

  it("Caisses & Coffres (cashManagement) is a canonical SaaS module governed across catalog, aliases, UI tab, PermissionService & backend guard", async () => {
    const def = SAAS_MODULES.find((m) => m.id === "cashManagement");
    expect(def).toBeDefined();
    expect(def?.label).toBe("Caisses & Coffres");
    expect(def?.category).toBe("FINANCE");
    expect(getSaasModuleForTab("cash")).toBe("cashManagement");

    for (const alias of ["cash", "cash_management", "cashManagement", "caisses", "coffres", "tills", "safes", "treasury"]) {
      expect(normalizeSaasModuleId(alias)).toBe("cashManagement");
    }

    // Default plan matrix: excluded from STARTER, included in PROFESSIONAL/BUSINESS/ENTERPRISE/CUSTOM/TRIAL
    const byId = new Map(DEFAULT_SUBSCRIPTION_PLANS.map((p) => [p.id, p]));
    expect(byId.get("STARTER")?.featuresEnabled).not.toContain("cashManagement");
    for (const tier of ["PROFESSIONAL", "BUSINESS", "ENTERPRISE", "CUSTOM", "TRIAL"]) {
      expect(byId.get(tier)?.featuresEnabled).toContain("cashManagement");
    }

    // STARTER tenant denied; PROFESSIONAL tenant allowed
    seedTenant(db, "biz_cash_starter", "STARTER", "ACTIVE");
    seedTenant(db, "biz_cash_pro", "PROFESSIONAL", "ACTIVE");
    const starterOwner = makeTenantActor("biz_cash_starter", "OWNER");
    const proOwner = makeTenantActor("biz_cash_pro", "OWNER");

    const starterDenied = await enforceServerModuleEntitlement(db, starterOwner, "biz_cash_starter", "cashManagement");
    expect(starterDenied.allowed).toBe(false);
    expect(starterDenied.httpStatus).toBe(403);
    expect(starterDenied.error).toBe("MODULE_NOT_ENTITLED");

    PermissionService.init("OWNER", [], {} as any, "STARTER");
    PermissionService.setEffectiveEntitlements(starterDenied.entitlements!);
    expect(PermissionService.hasModule("cashManagement")).toBe(false);
    expect(PermissionService.hasModule("cash")).toBe(false);
    expect(PermissionService.hasModule("cash_management")).toBe(false);

    const proAllowed = await enforceServerModuleEntitlement(db, proOwner, "biz_cash_pro", "cashManagement");
    expect(proAllowed.allowed).toBe(true);
    expect(proAllowed.httpStatus).toBe(200);

    PermissionService.init("OWNER", [], {} as any, "PROFESSIONAL");
    PermissionService.setEffectiveEntitlements(proAllowed.entitlements!);
    expect(PermissionService.hasModule("cashManagement")).toBe(true);
    expect(PermissionService.hasModule("cash")).toBe(true);
    expect(PermissionService.hasModule("cash_management")).toBe(true);

    // SUPER_ADMIN disables cashManagement on PROFESSIONAL -> immediately blocked in UI & backend
    const proPlan = db.store.get("subscription_plans/PROFESSIONAL");
    await savePlanCommercialServer(db, SUPER_ADMIN_ACTOR, {
      ...proPlan,
      featuresEnabled: proPlan.featuresEnabled.filter((m: string) => m !== "cashManagement"),
      changePolicy: "IMMEDIATE",
    });
    const proDisabled = await enforceServerModuleEntitlement(db, proOwner, "biz_cash_pro", "cashManagement");
    expect(proDisabled.allowed).toBe(false);
    expect(proDisabled.httpStatus).toBe(403);
  });
});
