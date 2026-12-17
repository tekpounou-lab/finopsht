import { auth } from "../../lib/firebase";
import { PermissionService } from "../PermissionService";
import { BusinessResolver } from "../business/BusinessResolver";
import { FeatureResolver } from "../FeatureResolver";
import { OptimizedResolver } from "../identity/OptimizedResolver";
import { EventBus } from "../../modules/runtime/EventBus";

export interface UpgradePlanActor {
  uid?: string;
  name?: string;
  email?: string;
  role?: string;
  businessId?: string;
}

export interface SelectPlanOptions {
  customUserLimit?: number;
  idempotencyKey?: string;
  replacePending?: boolean;
  paymentConfirmed?: boolean;
  paymentReference?: string;
}

export interface SelectPlanClientResult {
  success: boolean;
  message: string;
  requiresPayment?: boolean;
  idempotentReplay?: boolean;
  subscription: any;
}

export class SubscriptionService {
  /**
   * Authoritative client entry point for selecting or assigning a subscription plan.
   * Routes exclusively through POST /api/subscriptions/select-plan (Firebase Admin SDK transaction)
   * so OWNER never performs forbidden client-side Firestore writes to businesses/subscriptions/features.
   */
  static async upgradePlan(
    businessId: string,
    newPlanId: string,
    actorContext?: UpgradePlanActor,
    options?: SelectPlanOptions
  ): Promise<SelectPlanClientResult> {
    if (!businessId || typeof businessId !== "string" || !businessId.trim()) {
      throw new Error("L'identifiant de l'entreprise (businessId) est obligatoire.");
    }
    if (!newPlanId || typeof newPlanId !== "string" || !newPlanId.trim()) {
      throw new Error("Le plan sélectionné est invalide.");
    }

    const safeBusinessId = businessId.trim();
    const upperPlanId = newPlanId.trim().toUpperCase();
    const currentRole = (actorContext?.role || PermissionService.getRole() || "EMPLOYEE").toUpperCase();

    // 1. Pre-flight client authorization guard (authoritatively re-enforced server-side)
    const isSuperAdmin = currentRole === "SUPER_ADMIN";
    const isOwner = currentRole === "OWNER";

    if (!isSuperAdmin && !isOwner) {
      throw new Error("Permission refusée : Seuls le Propriétaire (OWNER) ou le Super Admin peuvent modifier l'abonnement.");
    }

    if (isOwner && !isSuperAdmin) {
      const activeBizId = actorContext?.businessId || PermissionService.getBusinessId();
      if (activeBizId && activeBizId !== safeBusinessId) {
        throw new Error("Permission refusée : Vous n'êtes pas autorisé à modifier l'abonnement d'un autre workspace.");
      }
    }

    const currentUser = auth?.currentUser;
    if (!currentUser || typeof currentUser.getIdToken !== "function") {
      throw new Error("Session authentifiée requise pour sélectionner ou modifier un forfait.");
    }

    const idToken = await currentUser.getIdToken();
    const idempotencyKey =
      options?.idempotencyKey ||
      `subsel_${safeBusinessId}_${upperPlanId}_${Date.now()}`;

    const response = await fetch("/api/subscriptions/select-plan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        businessId: safeBusinessId,
        planId: upperPlanId,
        idempotencyKey,
        customUserLimit: options?.customUserLimit,
        replacePending: options?.replacePending === true,
        paymentConfirmed: options?.paymentConfirmed === true,
        paymentReference: options?.paymentReference,
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.success) {
      const err: any = new Error(
        data?.message || `Échec de la mise à jour du forfait (HTTP ${response.status}).`
      );
      err.status = response.status;
      err.code = data?.error;
      throw err;
    }

    // 2. Local cache invalidation so next hydration reads authoritative server state
    FeatureResolver.clearCache(safeBusinessId);
    BusinessResolver.invalidateCache(safeBusinessId);
    OptimizedResolver.invalidateTenantCache(safeBusinessId);

    // 3. Local UI event notification
    try {
      EventBus.publish(
        EventBus.createEvent({
          correlationId: idempotencyKey,
          businessId: safeBusinessId,
          module: "IDENTITY",
          aggregate: "SUBSCRIPTION",
          type: "SubscriptionChanged",
          payload: {
            plan: data.subscription?.plan || upperPlanId,
            pendingPlanId: data.subscription?.pendingPlanId || null,
            status: data.subscription?.status || "PENDING_PAYMENT",
            userLimit: data.subscription?.allowedLimits?.maxEmployees,
            featuresEnabled: data.subscription?.allowedLimits?.featuresEnabled,
          },
        })
      );
    } catch (evtErr) {
      console.warn("[SubscriptionService] Local event publication notice:", evtErr);
    }

    return {
      success: true,
      requiresPayment: Boolean(data.requiresPayment),
      idempotentReplay: Boolean(data.idempotentReplay),
      message: data.message || `Demande de forfait ${upperPlanId} enregistrée.`,
      subscription: data.subscription,
    };
  }
}
