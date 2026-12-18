import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_SUBSCRIPTION_PLANS } from "../../../constants/subscriptionPlans";
import {
  resolveSubscriptionViewModel,
  isModuleIncludedInSubscription,
  normalizePlanCode,
  normalizeFeatureKey,
} from "../../../services/billing/subscriptionViewModel";
import {
  isAuthorizedSuperAdminSession,
  mergeTenantSubscriptionData,
} from "../../../pages/superadmin/hooks/useTenantManagement";

describe("Gate 3 — G2-P1-01 : FeatureSubscriptionSection SSOT ViewModel & Module Entitlements", () => {
  it("1. Plan gratuit actif (TRIAL $0 ACTIVE) : actif, prix $0, modules inclus accordés et exclus refusés", () => {
    const vm = resolveSubscriptionViewModel({
      subscriptionDoc: {
        plan: "TRIAL",
        status: "ACTIVE",
        currency: "USD",
      },
      businessDoc: { id: "biz_free", plan: "TRIAL" },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });

    expect(vm.isConsistent).toBe(true);
    expect(vm.status).toBe("ACTIVE");
    expect(vm.cardHeading).toBe("Abonnement Actif");
    expect(vm.hasActiveEntitlement).toBe(true);
    expect(vm.activePlan?.code).toBe("TRIAL");
    expect(vm.activePlan?.priceUsd).toBe(0);
    expect(vm.activePlan?.isFree).toBe(true);
    expect(vm.pendingPlan).toBeNull();
    expect(isModuleIncludedInSubscription(vm, "payroll")).toBe(true);
    expect(isModuleIncludedInSubscription(vm, "attendance")).toBe(true);
    expect(isModuleIncludedInSubscription(vm, "ai_cfo")).toBe(true);
    expect(isModuleIncludedInSubscription(vm, "api_access")).toBe(false);
  });

  it("2. Plan payant en attente (STARTER PENDING_PAYMENT sans plan actif préalable) : jamais ABONNEMENT ACTIF et 0 module accordé", () => {
    const vm = resolveSubscriptionViewModel({
      subscriptionDoc: {
        plan: "STARTER",
        pendingPlanId: "STARTER",
        pendingPlanName: "Starter Plan",
        pendingPriceUsd: 49,
        pendingPriceHtg: 6400,
        currency: "USD",
        status: "PENDING_PAYMENT",
      },
      businessDoc: {
        id: "biz_new_paid",
        subscription: {
          status: "PENDING_PAYMENT",
          pendingPlanId: "STARTER",
          pendingPriceUsd: 49,
          pendingPriceHtg: 6400,
        },
      },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });

    expect(vm.isConsistent).toBe(true);
    expect(vm.status).toBe("PENDING_PAYMENT");
    expect(vm.cardHeading).not.toMatch(/Abonnement Actif/i);
    expect(vm.cardHeading).toBe("Abonnement en Attente de Paiement");
    expect(vm.hasActiveEntitlement).toBe(false);
    expect(vm.activePlan).toBeNull();
    expect(vm.pendingPlan?.code).toBe("STARTER");
    expect(vm.pendingPlan?.priceUsd).toBe(49);
    expect(vm.pendingPlan?.priceHtg).toBe(6400);
    expect(vm.pendingPlan?.currency).toBe("USD");
    // Fail-closed: no paid modules granted while payment is unconfirmed
    expect(isModuleIncludedInSubscription(vm, "payroll")).toBe(false);
    expect(isModuleIncludedInSubscription(vm, "attendance")).toBe(false);
    expect(isModuleIncludedInSubscription(vm, "accounting")).toBe(false);
  });

  it("3. Plan PRO actif : résolu vers PROFESSIONAL ($149 / 19500 HTG / 50 sièges), jamais fallback $49", () => {
    const vm = resolveSubscriptionViewModel({
      businessDoc: {
        id: "biz_pro",
        plan: "PRO",
        subscription: { plan: "PRO", status: "ACTIVE" },
      },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });

    expect(vm.isConsistent).toBe(true);
    expect(vm.status).toBe("ACTIVE");
    expect(vm.cardHeading).toBe("Abonnement Actif");
    expect(vm.activePlan?.code).toBe("PROFESSIONAL");
    expect(vm.activePlan?.priceUsd).toBe(149);
    expect(vm.activePlan?.priceHtg).toBe(19500);
    expect(vm.effectiveSeatLimit).toBe(50);
    expect(vm.pendingPlan).toBeNull();
  });

  it("4. STARTER en attente avec PRO encore actif (cas Chiloo More Service) : distinction stricte sans mélange prix/libellé", () => {
    const vm = resolveSubscriptionViewModel({
      subscriptionDoc: {
        plan: "PRO",
        pendingPlanId: "STARTER",
        pendingPlanName: "Starter Plan",
        pendingPriceUsd: 49,
        pendingPriceHtg: 6400,
        currency: "USD",
        status: "PENDING_PAYMENT",
      },
      businessDoc: {
        id: "biz_2F4hA1vELyeo6iwf8fxQawJkOSI2",
        plan: "PRO",
        subscription: {
          plan: "PRO",
          status: "PENDING_PAYMENT",
          pendingPlanId: "STARTER",
          pendingPlanName: "Starter Plan",
          pendingPriceUsd: 49,
          pendingPriceHtg: 6400,
        },
      },
      businessSettings: {
        featureFlags: {},
      },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });

    expect(vm.isConsistent).toBe(true);
    expect(vm.status).toBe("PENDING_PAYMENT");
    // NEVER display "Abonnement Actif" while a PENDING_PAYMENT status is active
    expect(vm.cardHeading).not.toMatch(/Abonnement Actif/i);
    expect(vm.cardHeading).toBe("Changement en Attente de Paiement");
    expect(vm.hasDistinctPendingChange).toBe(true);
    expect(vm.hasActiveEntitlement).toBe(true);

    // Active plan preserves PRO / PROFESSIONAL pricing & limits (never Starter's $49)
    expect(vm.activePlan?.code).toBe("PROFESSIONAL");
    expect(vm.activePlan?.priceUsd).toBe(149);
    expect(vm.activePlan?.priceHtg).toBe(19500);
    expect(vm.effectiveSeatLimit).toBe(50);

    // Pending plan clearly carries STARTER's own price & currency
    expect(vm.pendingPlan?.code).toBe("STARTER");
    expect(vm.pendingPlan?.priceUsd).toBe(49);
    expect(vm.pendingPlan?.priceHtg).toBe(6400);
    expect(vm.pendingPlan?.currency).toBe("USD");
  });

  it("5. Modules inclus et exclus : calculés depuis le plan actif (sans blocage si featureFlags vide) + surcharge Super Admin respectée", () => {
    const vmProEmptyFlags = resolveSubscriptionViewModel({
      businessDoc: {
        id: "biz_pro_modules",
        plan: "PRO",
        subscription: { plan: "PRO", status: "ACTIVE" },
      },
      businessSettings: { featureFlags: {} },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });

    // Included in PROFESSIONAL: attendance, payroll, hr, accounting, bi
    expect(isModuleIncludedInSubscription(vmProEmptyFlags, "payroll")).toBe(true);
    expect(isModuleIncludedInSubscription(vmProEmptyFlags, "attendance")).toBe(true);
    expect(isModuleIncludedInSubscription(vmProEmptyFlags, "accounting")).toBe(true);
    // Excluded from PROFESSIONAL: inventory, ai_cfo, api_access
    expect(isModuleIncludedInSubscription(vmProEmptyFlags, "inventory")).toBe(false);
    expect(isModuleIncludedInSubscription(vmProEmptyFlags, "ai_cfo")).toBe(false);
    expect(isModuleIncludedInSubscription(vmProEmptyFlags, "api_access")).toBe(false);

    // Super Admin explicit overrides still respected
    const vmWithOverrides = resolveSubscriptionViewModel({
      businessDoc: {
        id: "biz_pro_override",
        plan: "PRO",
        subscription: { plan: "PRO", status: "ACTIVE" },
      },
      businessSettings: {
        featureFlags: {
          aiCfo: true,
          accounting: false,
        },
      },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });

    expect(isModuleIncludedInSubscription(vmWithOverrides, "ai_cfo")).toBe(true);
    expect(isModuleIncludedInSubscription(vmWithOverrides, "accounting")).toBe(false);
    expect(isModuleIncludedInSubscription(vmWithOverrides, "payroll")).toBe(true);
  });

  it("6. Absence de données d'abonnement : comportement fail-closed strict (0 module, aucun faux $49)", () => {
    const vm = resolveSubscriptionViewModel({});

    expect(vm.isConsistent).toBe(false);
    expect(vm.status).toBe("UNKNOWN");
    expect(vm.hasActiveEntitlement).toBe(false);
    expect(vm.activePlan).toBeNull();
    expect(vm.pendingPlan).toBeNull();
    expect(vm.effectiveSeatLimit).toBeNull();
    expect(vm.cardHeading).not.toMatch(/Abonnement Actif/i);
    expect(isModuleIncludedInSubscription(vm, "payroll")).toBe(false);
    expect(isModuleIncludedInSubscription(vm, "attendance")).toBe(false);
  });

  it("7. Données incohérentes ou contradictoires : comportement fail-closed strict", () => {
    // Case A: ACTIVE without any plan code
    const vmMissingPlan = resolveSubscriptionViewModel({
      subscriptionDoc: { status: "ACTIVE" },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });
    expect(vmMissingPlan.isConsistent).toBe(false);
    expect(vmMissingPlan.hasActiveEntitlement).toBe(false);
    expect(isModuleIncludedInSubscription(vmMissingPlan, "payroll")).toBe(false);

    // Case B: Unrecognized status
    const vmInvalidStatus = resolveSubscriptionViewModel({
      subscriptionDoc: { plan: "PRO", status: "INVALID_STATE" },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });
    expect(vmInvalidStatus.isConsistent).toBe(false);
    expect(vmInvalidStatus.hasActiveEntitlement).toBe(false);
    expect(isModuleIncludedInSubscription(vmInvalidStatus, "payroll")).toBe(false);

    // Case C: Contradictory ACTIVE plans across subscriptions and businesses
    const vmContradictory = resolveSubscriptionViewModel({
      subscriptionDoc: { plan: "STARTER", status: "ACTIVE" },
      businessDoc: { id: "biz_conflict", plan: "ENTERPRISE", subscription: { plan: "ENTERPRISE", status: "ACTIVE" } },
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });
    expect(vmContradictory.isConsistent).toBe(false);
    expect(vmContradictory.hasActiveEntitlement).toBe(false);
    expect(vmContradictory.inconsistencyReason).toContain("Incohérence");
    expect(isModuleIncludedInSubscription(vmContradictory, "payroll")).toBe(false);
  });

  it("Normalise les alias de plans et de clés de modules", () => {
    expect(normalizePlanCode("pro")).toBe("PROFESSIONAL");
    expect(normalizePlanCode("STARTER")).toBe("STARTER");
    expect(normalizeFeatureKey("ai_cfo")).toBe("aiCfo");
    expect(normalizeFeatureKey("api_access")).toBe("apiAccess");
  });
});

describe("Gate 3 & 3C — G2-P1-02 & G3B-P2-01 : SuperAdminPlatform Session Guard, Cross-Tab Isolation & Audit Routing", () => {
  it("8.1. SUPER_ADMIN authentifié, identité résolue avec UID correspondant et loading=false : autorisé", () => {
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "SUPER_ADMIN", "uid_sa_01", false)).toBe(true);
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "super_admin", "uid_sa_01", false)).toBe(true);
  });

  it("8.2. Changement de compte inter-onglets (authUid !== identityUid) : refus strict même si ancien rôle = SUPER_ADMIN", () => {
    expect(isAuthorizedSuperAdminSession("uid_owner_02", "SUPER_ADMIN", "uid_sa_01", false)).toBe(false);
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "SUPER_ADMIN", "uid_sa_99", false)).toBe(false);
  });

  it("8.3. Hydratation en cours (identityLoading === true) : refus strict", () => {
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "SUPER_ADMIN", "uid_sa_01", true)).toBe(false);
  });

  it("8.4. UID absent (authUid ou identityUid null/vide) : refus strict", () => {
    expect(isAuthorizedSuperAdminSession(null, "SUPER_ADMIN", "uid_sa_01", false)).toBe(false);
    expect(isAuthorizedSuperAdminSession("", "SUPER_ADMIN", "uid_sa_01", false)).toBe(false);
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "SUPER_ADMIN", null, false)).toBe(false);
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "SUPER_ADMIN", "", false)).toBe(false);
    expect(isAuthorizedSuperAdminSession("uid_sa_01", null, "uid_sa_01", false)).toBe(false);
  });

  it("8.5. OWNER et autres rôles avec identité résolue : refus strict", () => {
    expect(isAuthorizedSuperAdminSession("uid_owner_01", "OWNER", "uid_owner_01", false)).toBe(false);
    expect(isAuthorizedSuperAdminSession("uid_mgr_01", "MANAGER", "uid_mgr_01", false)).toBe(false);
    expect(isAuthorizedSuperAdminSession("uid_emp_01", "EMPLOYEE", "uid_emp_01", false)).toBe(false);
    expect(isAuthorizedSuperAdminSession("uid_aud_01", "AUDITOR", "uid_aud_01", false)).toBe(false);
  });

  it("8.6. Transition complète SUPER_ADMIN -> OWNER -> retour SUPER_ADMIN : autorisation uniquement après résolution complète", () => {
    // 1. Initial valid SUPER_ADMIN
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "SUPER_ADMIN", "uid_sa_01", false)).toBe(true);
    // 2. Another tab signs in as OWNER: authUid switches first while identity is still stale SUPER_ADMIN
    expect(isAuthorizedSuperAdminSession("uid_owner_02", "SUPER_ADMIN", "uid_sa_01", false)).toBe(false);
    // 3. IdentityContext starts loading OWNER
    expect(isAuthorizedSuperAdminSession("uid_owner_02", "SUPER_ADMIN", "uid_sa_01", true)).toBe(false);
    // 4. IdentityContext finishes resolving OWNER
    expect(isAuthorizedSuperAdminSession("uid_owner_02", "OWNER", "uid_owner_02", false)).toBe(false);
    // 5. User switches back to SUPER_ADMIN: authUid switches first while identity is still OWNER
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "OWNER", "uid_owner_02", false)).toBe(false);
    // 6. IdentityContext is loading SUPER_ADMIN
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "SUPER_ADMIN", "uid_sa_01", true)).toBe(false);
    // 7. IdentityContext completes resolution for uid_sa_01 -> authorized again
    expect(isAuthorizedSuperAdminSession("uid_sa_01", "SUPER_ADMIN", "uid_sa_01", false)).toBe(true);
  });

  it("8.7. Câblage des hooks/listeners & purge complète des données globales à la perte d'autorisation", () => {
    const tenantHookSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/superadmin/hooks/useTenantManagement.ts"),
      "utf-8"
    );
    const healthHookSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/superadmin/hooks/useSystemHealth.ts"),
      "utf-8"
    );
    const platformSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/SuperAdminPlatform.tsx"),
      "utf-8"
    );

    // None of the three modules may rely on stale PermissionService.getRole() for global SUPER_ADMIN listener gating
    expect(tenantHookSource).not.toContain("PermissionService.getRole()");
    expect(healthHookSource).not.toContain("PermissionService.getRole()");
    expect(platformSource).not.toContain("PermissionService.getRole()");

    // All three modules must pass identity.user_uid and identityLoading into isAuthorizedSuperAdminSession
    expect(tenantHookSource).toContain("identity?.user_uid");
    expect(tenantHookSource).toContain("identityLoading");
    expect(healthHookSource).toContain("identity?.user_uid");
    expect(healthHookSource).toContain("identityLoading");
    expect(platformSource).toContain("identity?.user_uid");
    expect(platformSource).toContain("identityLoading");

    // On authorization loss, all 6 global arrays in SuperAdminPlatform + tenant/audit arrays MUST be cleared
    expect(platformSource).toContain("setEvents([])");
    expect(platformSource).toContain("setDepartments([])");
    expect(platformSource).toContain("setBranches([])");
    expect(platformSource).toContain("setInvitations([])");
    expect(platformSource).toContain("setEmployeeContracts([])");
    expect(platformSource).toContain("setEmployeeBadges([])");

    expect(tenantHookSource).toContain("setTenants([])");
    expect(tenantHookSource).toContain("setAllUsers([])");
    expect(tenantHookSource).toContain("setAllEmployees([])");
    expect(tenantHookSource).toContain("setSelectedTenant(null)");

    expect(healthHookSource).toContain("setAuditLogs([])");
  });

  it("9. Fusionne businesses + subscriptions sans écraser le plan actif PRO et expose STARTER PENDING_PAYMENT", () => {
    const merged = mergeTenantSubscriptionData(
      {
        id: "biz_2F4hA1vELyeo6iwf8fxQawJkOSI2",
        name: "Chiloo More Service",
        plan: "PRO",
        status: "ACTIVE",
        currency: "HTG",
      },
      {
        id: "biz_2F4hA1vELyeo6iwf8fxQawJkOSI2",
        plan: "PRO",
        pendingPlanId: "STARTER",
        pendingPlanName: "Starter Plan",
        pendingPriceUsd: 49,
        pendingPriceHtg: 6400,
        currency: "USD",
        status: "PENDING_PAYMENT",
      }
    );

    // Active business plan preserved
    expect(merged.plan).toBe("PRO");
    expect(merged.subscriptionRecord?.status).toBe("PENDING_PAYMENT");
    expect(merged.subscriptionRecord?.pendingPlanId).toBe("STARTER");

    // ViewModel consumed by TenantListTable & TenantDetailsDrawer reflects BOTH cleanly
    const vm = resolveSubscriptionViewModel({
      subscriptionDoc: merged.subscriptionRecord,
      businessDoc: merged as any,
      plans: DEFAULT_SUBSCRIPTION_PLANS,
    });
    expect(vm.activePlan?.code).toBe("PROFESSIONAL");
    expect(vm.pendingPlan?.code).toBe("STARTER");
    expect(vm.status).toBe("PENDING_PAYMENT");
  });

  it("10. SuperAdminPlatform route TenantDetailsDrawer.onUpdatePlan vers handleAssignTenantPlan (Admin SDK + acteur réel)", () => {
    const platformSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/pages/SuperAdminPlatform.tsx"),
      "utf-8"
    );
    expect(platformSource).toContain("onUpdatePlan={handleAssignTenantPlan}");
    expect(platformSource).not.toContain("onUpdatePlan={updateTenantPlan}");
  });
});
