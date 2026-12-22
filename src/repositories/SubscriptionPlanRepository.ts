import { collection, doc, getDoc, getDocs, setDoc, deleteDoc, serverTimestamp } from "firebase/firestore";
import { auth, db, handleFirestoreError, isDeterministicFirestoreError, OperationType } from "../lib/firebase";
import { ForensicLogRepository } from "./ForensicLogRepository";
import { normalizeSaasModuleList } from "../constants/saasModules";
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
   * Seeds default subscription plans into Firestore collection `subscription_plans` (Super Admin only).
   */
  static async seedDefaultPlans(): Promise<SubscriptionPlanDocument[]> {
    if (!auth?.currentUser) {
      handleFirestoreError(
        new Error("Missing or insufficient permissions: Super Admin authentication is required to seed subscription_plans."),
        OperationType.WRITE,
        this.collectionName
      );
    }

    for (const plan of DEFAULT_SUBSCRIPTION_PLANS) {
      try {
        const docRef = doc(db, this.collectionName, plan.id);
        await setDoc(docRef, {
          ...plan,
          updatedAt: serverTimestamp()
        }, { merge: true });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `${this.collectionName}/${plan.id}`);
      }
    }

    return [...DEFAULT_SUBSCRIPTION_PLANS].sort((a, b) => a.priceUsd - b.priceUsd);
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
   * Creates or updates a subscription plan via authoritative SUPER_ADMIN server endpoint
   * (with version increment, changePolicy, commercial audit log & cache invalidation),
   * falling back to direct Firestore SUPER_ADMIN write if server API is unreachable.
   */
  static async savePlan(
    plan: SubscriptionPlanDocument,
    actor?: { uid: string; email: string; name: string }
  ): Promise<SubscriptionPlanDocument> {
    const planId = (plan.id || plan.code || `PLAN_${Date.now()}`).trim().toUpperCase();
    const sanitizedPlan = hydratePlanDefaults(planId, plan);

    // 1. Prefer authoritative server endpoint so server cache & plan_audit_logs stay 100% synchronized
    if (typeof fetch === "function" && auth?.currentUser && typeof auth.currentUser.getIdToken === "function") {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/superadmin/plans/${encodeURIComponent(planId)}`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(sanitizedPlan),
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.success && data?.plan) {
            const { FeatureResolver } = await import("../services/FeatureResolver");
            FeatureResolver.clearCache();
            return hydratePlanDefaults(data.plan.id || planId, data.plan);
          }
        } else if (res.status === 400 || res.status === 401 || res.status === 403) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody?.message || `Échec sauvegarde forfait (HTTP ${res.status})`);
        }
      } catch (apiErr: any) {
        if (apiErr?.message && /Permission refusée|obligatoire|positifs/i.test(apiErr.message)) {
          throw apiErr;
        }
        // Network/preview fallback to direct Firestore SUPER_ADMIN write
      }
    }

    try {
      const docRef = doc(db, this.collectionName, planId);
      const existingSnap = await getDoc(docRef).catch(() => null);
      const prevPlan = existingSnap && existingSnap.exists() ? (existingSnap.data() as SubscriptionPlanDocument) : null;
      const nextVersion = prevPlan ? Number(prevPlan.version || 1) + 1 : 1;
      const persistedPlan: SubscriptionPlanDocument = {
        ...sanitizedPlan,
        version: nextVersion,
        lastModifiedBy: actor ? { uid: actor.uid, email: actor.email, name: actor.name } : undefined,
      };

      await setDoc(docRef, {
        ...persistedPlan,
        updatedAt: serverTimestamp()
      }, { merge: true });

      // Clear local feature/entitlement caches globally
      const { FeatureResolver } = await import("../services/FeatureResolver");
      FeatureResolver.clearCache();

      // Forensic Audit Log with before & after state
      if (actor) {
        const forensic = await ForensicLogRepository.createAndSignLog({
          business_id: "GLOBAL_SUPERADMIN",
          action: prevPlan ? "PLAN_UPDATED" : "PLAN_CREATED",
          userId: actor.uid,
          actorId: actor.uid,
          userName: actor.name || "Super Admin",
          userRole: "SUPER_ADMIN",
          userEmail: actor.email,
          timestamp: new Date().toISOString(),
          ipAddress: "127.0.0.1",
          userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "Node/SuperAdmin",
          details: `Plan ${persistedPlan.name} (${planId} v${nextVersion}, politique ${persistedPlan.changePolicy}) mis à jour : ${persistedPlan.featuresEnabled.length} modules, limite ${persistedPlan.userLimit} collaborateurs, $${persistedPlan.priceUsd}/mois (${persistedPlan.priceHtg} HTG).`,
          beforeState: prevPlan ? JSON.stringify(prevPlan) : undefined,
          afterState: JSON.stringify(persistedPlan)
        });
        await ForensicLogRepository.writeForensicLog(forensic);
      }

      return persistedPlan;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `${this.collectionName}/${plan.id}`);
      throw error;
    }
  }

  /**
   * Safely archives a subscription plan (hides from new clients while preserving existing & historical subscriptions).
   */
  static async archivePlan(
    planId: string,
    actor?: { uid: string; email: string; name: string }
  ): Promise<void> {
    if (typeof planId !== "string" || !planId.trim()) {
      throw new TypeError(`[SubscriptionPlanRepository.archivePlan] Invalid "planId".`);
    }
    const safePlanId = planId.trim().toUpperCase();

    if (typeof fetch === "function" && auth?.currentUser && typeof auth.currentUser.getIdToken === "function") {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/superadmin/plans/${encodeURIComponent(safePlanId)}/archive`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const { FeatureResolver } = await import("../services/FeatureResolver");
          FeatureResolver.clearCache();
          return;
        }
      } catch {
        // Fall through to direct Firestore archive
      }
    }

    const existing = await this.getPlanById(safePlanId);
    if (!existing) return;
    await this.savePlan(
      {
        ...existing,
        status: "ARCHIVED",
        isPublished: false,
        archivedAt: new Date().toISOString(),
      },
      actor
    );
  }

  /**
   * Fetches commercial plan & override audit history (Super Admin).
   */
  static async getCommercialAuditLogs(limitCount: number = 50): Promise<PlanCommercialAuditEntry[]> {
    if (typeof fetch === "function" && auth?.currentUser && typeof auth.currentUser.getIdToken === "function") {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/superadmin/plans/audit-logs?limit=${limitCount}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.success && Array.isArray(data.logs)) {
            return data.logs;
          }
        }
      } catch {
        // Fallback below
      }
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
