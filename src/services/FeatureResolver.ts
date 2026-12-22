// src/services/FeatureResolver.ts

import { db, auth } from "@/lib/firebase";
import { doc, getDoc, setDoc, serverTimestamp } from "firebase/firestore";
import { EventBus } from "@/modules/runtime/EventBus";
import {
  EffectiveTenantEntitlements,
  buildFeatureMatrixFromEntitlements,
  normalizeCanonicalPlanId,
  resolveEffectiveEntitlements,
} from "./billing/SaaSEntitlementEngine";
import {
  DEFAULT_SUBSCRIPTION_PLANS,
  SubscriptionPlanDocument,
  TenantCommercialOverrides,
} from "../constants/subscriptionPlans";

// Setup BroadcastChannel for cross-tab cache invalidation
const channel = typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
  ? new BroadcastChannel("finops_feature_flags")
  : null;

// Handle cross-tab incoming invalidation messages
if (channel) {
  channel.onmessage = (event) => {
    if (event.data && event.data.type === "FEATURE_CACHE_INVALIDATED") {
      const { businessId } = event.data;

      // Invalidate local in-memory cache partition for this tab
      FeatureResolver.clearCacheLocal(businessId);

      // Notify the EventBus in this tab so that active UI context layers can re-evaluate reactively
      try {
        EventBus.publish(EventBus.createEvent({
          correlationId: `bc_invalidate_${businessId || "all"}_${Date.now()}`,
          businessId: businessId || undefined,
          module: "FeatureResolver",
          aggregate: "FeatureSettings",
          type: "FEATURE_CACHE_INVALIDATED",
          payload: { businessId, remote: true }
        }));
      } catch (err) {
        console.warn("[FeatureResolver] Failed to publish EventBus event from BroadcastChannel:", err);
      }
    }
  };
}

/**
 * FeatureFlag defines the authoritative modules and operational parameters
 * that can be toggled per tenant within FINOPS ERP.
 */
export enum FeatureFlag {
  // Core Modules
  ATTENDANCE = "attendance",
  PAYROLL = "payroll",
  ACCOUNTING = "accounting",
  CASH_MANAGEMENT = "cashManagement",
  POS = "pos",
  HR = "hr",
  CRM = "crm",
  BI = "bi",
  AI_CFO = "aiCfo",

  // Advanced Operations
  ADVANCED_PAYROLL = "advanced_payroll",
  MULTI_BRANCH = "multiBranch",
  COMMISSION_ENGINE = "commissionEngine",
  AUDIT_VAULT = "auditVault",
  CUSTOM_SLA = "customSla",
  DISASTER_RECOVERY = "disasterRecovery",
  FORENSIC_HASH_VERIFIER = "forensic_hash_verifier",
  PESSIMISTIC_LOCK_OVERRIDE = "pessimistic_lock_override"
}

export interface FeatureSettings {
  businessId: string;
  features: Record<string, boolean>;
  commercialOverrides?: TenantCommercialOverrides | null;
  updatedAt: any;
}

/**
 * FeatureResolver manages tenant-level feature & SaaS entitlement resolution.
 * Evaluates live subscription_plans/{planId} + subscriptions/{businessId} + explicit commercialOverrides
 * through the centralized SaaSEntitlementEngine.
 */
export class FeatureResolver {
  private static cache = new Map<
    string,
    {
      features: Record<string, boolean>;
      entitlements: EffectiveTenantEntitlements | null;
      expiresAt: number;
    }
  >();
  private static readonly CACHE_TTL_MS = 60 * 1000; // 1 minute TTL (invalidated immediately on plan/override updates)

  private static readonly FAIL_CLOSED_FEATURES: Record<string, boolean> = {
    attendance: false,
    payroll: false,
    accounting: false,
    ledger: false,
    cashManagement: false,
    cash_management: false,
    cash: false,
    pos: false,
    hr: false,
    crm: false,
    bi: false,
    aiCfo: false,
    aicfo: false,
    ai_cfo: false,
    advanced_payroll: false,
    multiBranch: false,
    multi_branch: false,
    commissionEngine: false,
    commission_engine: false,
    auditVault: false,
    audit_vault: false,
    customSla: false,
    custom_sla: false,
    disasterRecovery: false,
    disaster_recovery: false,
    forensic_hash_verifier: false,
    pessimistic_lock_override: false,
  };

  /**
   * Clears the local in-memory cache partition for this tab only.
   */
  public static clearCacheLocal(businessId?: string): void {
    if (businessId) {
      this.cache.delete(businessId);
    } else {
      this.cache.clear();
    }
  }

  /**
   * Clears the in-memory cache partition for a tenant or the whole cache.
   * Emits a local EventBus event and broadcasts a cross-tab invalidation event.
   */
  public static clearCache(businessId?: string, broadcast: boolean = true): void {
    this.clearCacheLocal(businessId);

    // Notify local EventBus
    try {
      EventBus.publish(EventBus.createEvent({
        correlationId: `invalidate_${businessId || "all"}_${Date.now()}`,
        businessId: businessId || undefined,
        module: "FeatureResolver",
        aggregate: "FeatureSettings",
        type: "FEATURE_CACHE_INVALIDATED",
        payload: { businessId }
      }));
    } catch (err) {
      console.warn("[FeatureResolver] Failed to publish local EventBus invalidation event:", err);
    }

    // Broadcast to other open tabs
    if (broadcast && channel) {
      try {
        channel.postMessage({
          type: "FEATURE_CACHE_INVALIDATED",
          businessId
        });
      } catch (err) {
        console.warn("[FeatureResolver] Failed to broadcast cache invalidation message:", err);
      }
    }
  }

  /**
   * Resolves live EffectiveTenantEntitlements for a business from:
   *  1. Authoritative server endpoint `/api/subscriptions/entitlements` (when available)
   *  2. Direct Firestore reads (`subscriptions/{id}` + `businesses/{id}` + `subscription_plans/{planId}` + `businesses/{id}/settings/features`)
   */
  public static async resolveEntitlements(
    businessId: string | null,
    options?: { forceRefresh?: boolean }
  ): Promise<EffectiveTenantEntitlements | null> {
    if (!businessId) return null;

    if (!options?.forceRefresh) {
      const cached = this.cache.get(businessId);
      if (cached && cached.entitlements && cached.expiresAt > Date.now()) {
        return cached.entitlements;
      }
    }

    if (!auth?.currentUser) {
      return null;
    }

    // 1. Try server-authoritative endpoint first when running in browser with ID token
    if (typeof fetch === "function" && typeof auth.currentUser.getIdToken === "function") {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(
          `/api/subscriptions/entitlements?businessId=${encodeURIComponent(businessId)}`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }
        );
        if (res.ok) {
          const data = await res.json();
          if (data?.success && data?.entitlements) {
            const entitlements = data.entitlements as EffectiveTenantEntitlements;
            const features = buildFeatureMatrixFromEntitlements(entitlements);
            this.cache.set(businessId, {
              features,
              entitlements,
              expiresAt: Date.now() + this.CACHE_TTL_MS,
            });
            return entitlements;
          }
        }
      } catch {
        // Fall back to direct Firestore client resolution seamlessly
      }
    }

    // 2. Direct Firestore resolution (reads live subscription_plans/{planId} + subscription + commercialOverrides)
    try {
      const primaryDocRef = doc(db, "businesses", businessId, "settings", "features");
      const subDocRef = doc(db, "subscriptions", businessId);
      const bizDocRef = doc(db, "businesses", businessId);

      const [primarySnap, subSnap, bizSnap] = await Promise.all([
        getDoc(primaryDocRef).catch(() => null),
        getDoc(subDocRef).catch(() => null),
        getDoc(bizDocRef).catch(() => null),
      ]);

      const subDoc = subSnap && subSnap.exists() ? (subSnap.data() as Record<string, any>) : null;
      const bizDoc: Record<string, any> | null = bizSnap && bizSnap.exists() ? { id: bizSnap.id, ...(bizSnap.data() as Record<string, any>) } : null;
      const primaryData = primarySnap && primarySnap.exists() ? (primarySnap.data() as Record<string, any>) : null;

      const rawPlanId = subDoc?.plan ?? bizDoc?.plan ?? bizDoc?.subscription?.plan ?? null;
      const normPlanId = normalizeCanonicalPlanId(rawPlanId);

      let planCatalogDoc: SubscriptionPlanDocument | null = null;
      if (normPlanId) {
        const planSnap = await getDoc(doc(db, "subscription_plans", normPlanId)).catch(() => null);
        if (planSnap && planSnap.exists()) {
          planCatalogDoc = { id: planSnap.id, ...(planSnap.data() as any) };
        } else {
          planCatalogDoc =
            DEFAULT_SUBSCRIPTION_PLANS.find((p) => normalizeCanonicalPlanId(p.id) === normPlanId) || null;
        }
      }

      const commercialOverrides: TenantCommercialOverrides | null =
        primaryData?.commercialOverrides && typeof primaryData.commercialOverrides === "object"
          ? primaryData.commercialOverrides
          : null;

      const entitlements = resolveEffectiveEntitlements({
        businessId,
        subscriptionDoc: subDoc,
        businessDoc: bizDoc,
        planCatalogDoc,
        commercialOverrides,
      });

      const features = buildFeatureMatrixFromEntitlements(entitlements);
      this.cache.set(businessId, {
        features,
        entitlements,
        expiresAt: Date.now() + this.CACHE_TTL_MS,
      });
      return entitlements;
    } catch (error: any) {
      if (auth.currentUser) {
        console.warn(`[FeatureResolver] Error resolving entitlements for ${businessId}:`, error?.message || error);
      }
      return null;
    }
  }

  /**
   * Resolves all enabled features for a specific business.
   * Uses live SaaSEntitlementEngine so SUPER_ADMIN plan modifications reflect automatically.
   */
  public static async resolveAll(businessId: string | null): Promise<Record<string, boolean>> {
    if (!businessId) {
      return { ...this.FAIL_CLOSED_FEATURES };
    }

    const cached = this.cache.get(businessId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.features;
    }

    if (!auth?.currentUser) {
      return { ...this.FAIL_CLOSED_FEATURES };
    }

    const entitlements = await this.resolveEntitlements(businessId);
    if (entitlements) {
      return buildFeatureMatrixFromEntitlements(entitlements);
    }

    return { ...this.FAIL_CLOSED_FEATURES };
  }

  /**
   * Verifies if a specific feature flag is enabled for a given tenant.
   */
  public static async isEnabled(businessId: string, flag: FeatureFlag | string): Promise<boolean> {
    const features = await this.resolveAll(businessId);
    return !!features[flag];
  }

  /**
   * Overrides or updates the active features for a given tenant (SUPER_ADMIN only per Firestore rules).
   * Automatically invalidates the local in-memory cache to guarantee immediate runtime updates.
   */
  public static async saveFeatures(businessId: string, features: Record<string, boolean>): Promise<void> {
    const docRef = doc(db, "businesses", businessId, "settings", "features");

    await setDoc(docRef, {
      businessId,
      features,
      updatedAt: serverTimestamp()
    }, { merge: true });

    // Instantly invalidate cache to force a fresh pull on next invocation
    this.clearCache(businessId);
  }
}
