import { collection, doc, getDoc, getDocs, deleteDoc } from "firebase/firestore";
import { auth, db, handleFirestoreError, isDeterministicFirestoreError, OperationType } from "../lib/firebase";
import { ForensicLogRepository } from "./ForensicLogRepository";
import { normalizeSaasModuleList } from "../constants/saasModules";
import { safeFetchJson } from "../utils/safeFetch";
import {
  PaymentGatewayType,
  PlanCommercialAuditEntry,
  SubscriptionPlanDocument,
  TenantCommercialOverrides,
  DEFAULT_SUBSCRIPTION_PLANS
} from "../constants/subscriptionPlans";

export type { PaymentGatewayType, SubscriptionPlanDocument, PlanCommercialAuditEntry, TenantCommercialOverrides };
export { DEFAULT_SUBSCRIPTION_PLANS };

function hydratePlanDefaults(id: string, data: Partial<SubscriptionPlanDocument>): SubscriptionPlanDocument {
  const priceUsd = Number(data.pricing?.monthlyUsd ?? data.priceUsd ?? data.price ?? 0);
  const priceHtg = Number(data.pricing?.monthlyHtg ?? data.priceHtg ?? Math.round(priceUsd * 131));
  const maxEmployees = Number(data.quotas?.maxEmployees ?? data.userLimit ?? 10);
  const maxBranches = Number(data.quotas?.maxBranches ?? data.maxBranches ?? 1);
  const maxTransactions = Number(data.quotas?.maxMonthlyTransactions ?? data.maxTransactions ?? 1000);
  const maxStorageMB = Number(data.quotas?.storageMb ?? data.maxStorageMB ?? 1000);
  const qDisc = Number(data.pricing?.quarterlyDiscountPct ?? 5);
  const aDisc = Number(data.pricing?.annualDiscountPct ?? 15);
  const status: "ACTIVE" | "INACTIVE" | "ARCHIVED" =
    data.status === "INACTIVE" || data.status === "ARCHIVED" ? data.status : "ACTIVE";

  return {
    ...(data as SubscriptionPlanDocument),
    id,
    code: data.code || id,
    name: data.name || `Forfait ${id}`,
    description: data.description || "",
    price: priceUsd,
    currency: data.currency || "USD",
    priceUsd,
    priceHtg,
    billingCycle: data.billingCycle || "MONTHLY",
    userLimit: maxEmployees,
    maxBranches,
    maxTransactions,
    maxStorageMB,
    featuresEnabled: Array.isArray(data.featuresEnabled)
      ? normalizeSaasModuleList(data.featuresEnabled)
      : ["attendance", "payroll", "hr"],
    status,
    isPublished: status === "ACTIVE" ? data.isPublished !== false : false,
    version: Number(data.version || 1),
    changePolicy: data.changePolicy === "NEXT_RENEWAL" ? "NEXT_RENEWAL" : "IMMEDIATE",
    pricing: {
      monthlyUsd: priceUsd,
      monthlyHtg: priceHtg,
      quarterlyDiscountPct: qDisc,
      annualDiscountPct: aDisc,
      quarterlyUsd: data.pricing?.quarterlyUsd ?? Math.round(priceUsd * 3 * (1 - qDisc / 100)),
      quarterlyHtg: data.pricing?.quarterlyHtg ?? Math.round(priceHtg * 3 * (1 - qDisc / 100)),
      annualUsd: data.pricing?.annualUsd ?? Math.round(priceUsd * 12 * (1 - aDisc / 100)),
      annualHtg: data.pricing?.annualHtg ?? Math.round(priceHtg * 12 * (1 - aDisc / 100)),
    },
    quotas: {
      maxEmployees,
      maxBranches,
      maxMonthlyTransactions: maxTransactions,
      storageMb: maxStorageMB,
      ...(data.quotas?.moduleLimits ? { moduleLimits: data.quotas.moduleLimits } : {}),
    },
    supportedGateways: data.supportedGateways ?? ["stripe", "moncash", "natcash", "bank_transfer"],
  };
}

export class SubscriptionPlanRepository {
  private static collectionName = "subscription_plans";

  /**
   * Synchronizes the 6 standard subscription plans exclusively via the authoritative
   * Gate 26N server pipeline (`savePlan` -> `safeFetchJson` -> `PUT /api/superadmin/plans/:planId`).
   *
   * Strictly fail-closed: NO direct client-side Firestore `setDoc()` write or local fallback.
   * Returns only the server-confirmed plan documents.
   */
  static async seedDefaultPlans(
    actor?: { uid: string; email: string; name: string }
  ): Promise<SubscriptionPlanDocument[]> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification SUPER_ADMIN requise pour synchroniser les forfaits standards.");
    }

    if (actor && actor.uid && auth.currentUser.uid && actor.uid !== auth.currentUser.uid) {
      throw new Error("Incohérence d'identité : l'acteur transmis ne correspond pas à la session authentifiée.");
    }

    const persistedPlans: SubscriptionPlanDocument[] = [];
    for (const plan of DEFAULT_SUBSCRIPTION_PLANS) {
      const saved = await this.savePlan(
        {
          ...plan,
          id: plan.id,
          code: plan.code || plan.id,
        },
        actor
      );
      persistedPlans.push(saved);
    }

    return persistedPlans.sort((a, b) => a.priceUsd - b.priceUsd);
  }

  /**
   * Fetches all subscription plans stored in Firestore `subscription_plans`.
   * Falls back read-only to `/api/subscriptions/plans` or DEFAULT_SUBSCRIPTION_PLANS when unseeded.
   */
  static async getAllPlans(options?: { publishedOnly?: boolean }): Promise<SubscriptionPlanDocument[]> {
    const filterAndSort = (list: SubscriptionPlanDocument[]) => {
      const filtered = options?.publishedOnly
        ? list.filter((p) => p.status === "ACTIVE" && p.isPublished !== false)
        : list;
      return filtered.sort((a, b) => a.priceUsd - b.priceUsd);
    };

    try {
      const snap = await getDocs(collection(db, this.collectionName));
      if (!snap.empty) {
        const plans: SubscriptionPlanDocument[] = [];
        snap.forEach((d) => {
          plans.push(hydratePlanDefaults(d.id, d.data() as SubscriptionPlanDocument));
        });
        return filterAndSort(plans);
      }
    } catch (error) {
      if (isDeterministicFirestoreError(error)) {
        console.error("[SubscriptionPlanRepository] Deterministic Firestore error fetching subscription_plans:", error);
        throw error;
      }
      console.warn("[SubscriptionPlanRepository] Transient/offline Firestore read, trying API fallback:", error);
    }

    // Secondary fallback: public server API (handles unauthenticated PricingPage or offline-protected environments)
    if (typeof fetch === "function") {
      try {
        const url = options?.publishedOnly
          ? "/api/subscriptions/plans?publishedOnly=true"
          : "/api/subscriptions/plans";
        const res = await fetch(url);
        if (res.ok) {
          const data = await res.json();
          if (data?.success && Array.isArray(data.plans) && data.plans.length > 0) {
            return filterAndSort(
              data.plans.map((p: any) => hydratePlanDefaults(p.id || p.code, p))
            );
          }
        }
      } catch {
        // Silent fallback to DEFAULT_SUBSCRIPTION_PLANS
      }
    }

    return filterAndSort([...DEFAULT_SUBSCRIPTION_PLANS]);
  }

  /**
   * Convenience helper returning ONLY active & published plans for client pricing & selection UIs.
   */
  static async getPublishedPlans(): Promise<SubscriptionPlanDocument[]> {
    return this.getAllPlans({ publishedOnly: true });
  }

  /**
   * Fetches a single plan by code/id.
   */
  static async getPlanById(planId: string): Promise<SubscriptionPlanDocument | null> {
    if (typeof planId !== "string" || !planId.trim()) {
      throw new TypeError(`[SubscriptionPlanRepository.getPlanById] Invalid "planId": expected non-empty string, received ${planId === null ? "null" : typeof planId}.`);
    }
    const safePlanId = planId.trim();
    try {
      const docSnap = await getDoc(doc(db, this.collectionName, safePlanId));
      if (docSnap.exists()) {
        return hydratePlanDefaults(docSnap.id, docSnap.data() as SubscriptionPlanDocument);
      }
      const def = DEFAULT_SUBSCRIPTION_PLANS.find(p => p.id === safePlanId);
      return def ? hydratePlanDefaults(def.id, def) : null;
    } catch (error) {
      if (isDeterministicFirestoreError(error)) {
        console.error(`[SubscriptionPlanRepository] Deterministic Firestore error fetching plan ${safePlanId}:`, error);
        throw error;
      }
      console.warn(`[SubscriptionPlanRepository] Transient/offline error fetching plan ${safePlanId}:`, error);
      const def = DEFAULT_SUBSCRIPTION_PLANS.find(p => p.id === safePlanId);
      return def ? hydratePlanDefaults(def.id, def) : null;
    }
  }

  /**
   * Creates or updates a subscription plan exclusively via the authoritative SUPER_ADMIN
   * server endpoint (`PUT /api/superadmin/plans/:planId`), forwarding the Firebase ID token,
   * HttpOnly unique-session cookie (`credentials: "include"`), and CSRF headers via `safeFetchJson`.
   *
   * Strictly fail-closed: NO client-side Firestore `setDoc()` fallback is permitted on
   * HTTP 4xx/5xx or network errors.
   */
  static async savePlan(
    plan: SubscriptionPlanDocument,
    _actor?: { uid: string; email: string; name: string }
  ): Promise<SubscriptionPlanDocument> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification SUPER_ADMIN requise pour enregistrer un forfait.");
    }

    const planId = (plan.id || plan.code || `PLAN_${Date.now()}`).trim().toUpperCase();
    const preservedCode = (plan.code || planId).trim().toUpperCase();
    const sanitizedPlan = hydratePlanDefaults(planId, {
      ...plan,
      id: planId,
      code: preservedCode,
    });

    const data = await safeFetchJson<{
      success?: boolean;
      message?: string;
      plan?: SubscriptionPlanDocument;
    }>(`/api/superadmin/plans/${encodeURIComponent(planId)}`, {
      method: "PUT",
      body: JSON.stringify(sanitizedPlan),
    });

    if (!data?.success || !data?.plan) {
      throw new Error(data?.message || "Réponse serveur invalide lors de la sauvegarde du forfait.");
    }

    const { FeatureResolver } = await import("../services/FeatureResolver");
    FeatureResolver.clearCache();
    return hydratePlanDefaults(data.plan.id || planId, data.plan);
  }

  /**
   * Safely archives a subscription plan exclusively via the authoritative SUPER_ADMIN endpoint
   * (`POST /api/superadmin/plans/:planId/archive`). No client-side Firestore fallback.
   */
  static async archivePlan(
    planId: string,
    _actor?: { uid: string; email: string; name: string }
  ): Promise<void> {
    if (typeof planId !== "string" || !planId.trim()) {
      throw new TypeError(`[SubscriptionPlanRepository.archivePlan] Invalid "planId".`);
    }
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      throw new Error("Authentification SUPER_ADMIN requise pour archiver un forfait.");
    }
    const safePlanId = planId.trim().toUpperCase();

    const data = await safeFetchJson<{ success?: boolean; message?: string }>(
      `/api/superadmin/plans/${encodeURIComponent(safePlanId)}/archive`,
      {
        method: "POST",
      }
    );

    if (!data?.success) {
      throw new Error(data?.message || "Échec de l'archivage du forfait.");
    }

    const { FeatureResolver } = await import("../services/FeatureResolver");
    FeatureResolver.clearCache();
  }

  /**
   * Fetches commercial plan & override audit history (Super Admin).
   */
  static async getCommercialAuditLogs(limitCount: number = 50): Promise<PlanCommercialAuditEntry[]> {
    if (!auth?.currentUser || typeof auth.currentUser.getIdToken !== "function") {
      return [];
    }
    try {
      const data = await safeFetchJson<{ success?: boolean; logs?: PlanCommercialAuditEntry[] }>(
        `/api/superadmin/plans/audit-logs?limit=${limitCount}`
      );
      if (data?.success && Array.isArray(data.logs)) {
        return data.logs;
      }
    } catch (err) {
      console.warn("[SubscriptionPlanRepository] Audit logs fetch failed:", err);
    }
    return [];
  }

  /**
   * Deletes a subscription plan (prefer archivePlan for plans with existing/historical subscribers).
   */
  static async deletePlan(
    planId: string,
    actor?: { uid: string; email: string; name: string }
  ): Promise<void> {
    if (typeof planId !== "string" || !planId.trim()) {
      throw new TypeError(`[SubscriptionPlanRepository.deletePlan] Invalid "planId": expected non-empty string, received ${planId === null ? "null" : typeof planId}.`);
    }
    const safePlanId = planId.trim();
    try {
      const docRef = doc(db, this.collectionName, safePlanId);
      await deleteDoc(docRef);

      if (actor) {
        const forensic = await ForensicLogRepository.createAndSignLog({
          business_id: "GLOBAL_SUPERADMIN",
          action: "DELETE_SUBSCRIPTION_PLAN",
          userId: actor.uid,
          actorId: actor.uid,
          userName: actor.name || "Super Admin",
          userRole: "SUPER_ADMIN",
          userEmail: actor.email,
          timestamp: new Date().toISOString(),
          ipAddress: "127.0.0.1",
          userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "Node/SuperAdmin",
          details: `Plan ${planId} supprimé du catalogue Firestore par le Super Admin.`
        });
        await ForensicLogRepository.writeForensicLog(forensic);
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `${this.collectionName}/${planId}`);
    }
  }
}
