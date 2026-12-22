import crypto from "node:crypto";
import {
  DEFAULT_SUBSCRIPTION_PLANS,
  SubscriptionPlanDocument,
} from "../../constants/subscriptionPlans";
import { normalizeSaasModuleList } from "../../constants/saasModules";
import { buildFeatureFlagsFromPlanModules } from "./SaaSEntitlementEngine";
import { invalidateServerEntitlementCache } from "./ServerEntitlementGuard";

export type SubscriptionLifecycleStatus =
  | "ACTIVE"
  | "PENDING_PAYMENT"
  | "PENDING_APPROVAL"
  | "TRIAL"
  | "GRACE_PERIOD"
  | "SUSPENDED"
  | "EXPIRED";

export interface AuthenticatedSubscriptionActor {
  uid: string;
  email: string;
  name?: string;
  role: string;
  businessId?: string | null;
}

export interface SelectPlanRequest {
  planId: string;
  businessId?: string | null;
  idempotencyKey?: string;
  customUserLimit?: number;
  replacePending?: boolean;
  paymentConfirmed?: boolean;
  paymentReference?: string;
}

export interface SelectPlanResult {
  httpStatus: number;
  body: {
    success: boolean;
    error?: string;
    message: string;
    idempotentReplay?: boolean;
    requiresPayment?: boolean;
    subscription?: Record<string, any>;
  };
}

function addDaysIso(baseDate: Date, days: number): string {
  const next = new Date(baseDate.getTime() + days * 24 * 60 * 60 * 1000);
  return next.toISOString();
}

function resolveBillingDays(cycle?: string): number {
  switch (String(cycle || "MONTHLY").toUpperCase()) {
    case "ANNUAL":
      return 365;
    case "QUARTERLY":
      return 90;
    default:
      return 30;
  }
}

function buildFeatureFlagsFromPlan(featuresEnabled: string[]): Record<string, boolean> {
  return buildFeatureFlagsFromPlanModules(featuresEnabled);
}

function sanitizeIdempotencyKey(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 120);
  return cleaned.length >= 6 ? cleaned : null;
}

/**
 * Pure server-side subscription plan selection & assignment engine (Admin SDK).
 * Single Source of Truth shared by OWNER self-service and SUPER_ADMIN tenant assignment.
 */
export async function selectSubscriptionPlanServer(
  adminDb: FirebaseFirestore.Firestore,
  actor: AuthenticatedSubscriptionActor | null | undefined,
  request: SelectPlanRequest
): Promise<SelectPlanResult> {
  // 1. Authentication check
  if (!actor || !actor.uid || typeof actor.uid !== "string") {
    return {
      httpStatus: 401,
      body: {
        success: false,
        error: "UNAUTHENTICATED",
        message: "Authentification requise pour gérer l'abonnement.",
      },
    };
  }

  const normalizedRole = String(actor.role || "").trim().toUpperCase();
  const isSuperAdmin = normalizedRole === "SUPER_ADMIN";
  const isOwner = normalizedRole === "OWNER";

  // 2. Role authorization check (strictly OWNER or SUPER_ADMIN; ADMIN/MANAGER/EMPLOYEE/AUDITOR denied)
  if (!isSuperAdmin && !isOwner) {
    return {
      httpStatus: 403,
      body: {
        success: false,
        error: "FORBIDDEN_ROLE",
        message: "Permission refusée : seuls OWNER (propre entreprise) ou SUPER_ADMIN peuvent modifier l'abonnement.",
      },
    };
  }

  // 3. Tenant resolution & strict multi-tenant boundary check
  const requestedBizId = typeof request.businessId === "string" ? request.businessId.trim() : "";
  const actorBizId = typeof actor.businessId === "string" ? actor.businessId.trim() : "";

  let targetBusinessId = "";
  if (isSuperAdmin) {
    targetBusinessId = requestedBizId || actorBizId;
  } else {
    // OWNER: businessId MUST come from verified authenticated context, never blindly from client
    if (!actorBizId) {
      return {
        httpStatus: 403,
        body: {
          success: false,
          error: "MISSING_TENANT_CONTEXT",
          message: "Contexte d'entreprise introuvable pour votre session OWNER.",
        },
      };
    }
    if (requestedBizId && requestedBizId !== actorBizId) {
      return {
        httpStatus: 403,
        body: {
          success: false,
          error: "CROSS_TENANT_FORBIDDEN",
          message: "Permission refusée : vous ne pouvez pas modifier l'abonnement d'une autre entreprise.",
        },
      };
    }
    targetBusinessId = actorBizId;
  }

  if (!targetBusinessId) {
    return {
      httpStatus: 400,
      body: {
        success: false,
        error: "INVALID_BUSINESS_ID",
        message: "L'identifiant d'entreprise (businessId) est obligatoire.",
      },
    };
  }

  // 4. Plan input validation
  const rawPlanId = typeof request.planId === "string" ? request.planId.trim().toUpperCase() : "";
  if (!rawPlanId) {
    return {
      httpStatus: 400,
      body: {
        success: false,
        error: "INVALID_PLAN_ID",
        message: "Le plan sélectionné est obligatoire.",
      },
    };
  }

  // 5. Load plan from Firestore subscription_plans (authoritative catalog)
  let planDoc: (SubscriptionPlanDocument & { isPublished?: boolean }) | null = null;
  const planSnap = await adminDb.collection("subscription_plans").doc(rawPlanId).get();
  if (planSnap.exists) {
    planDoc = { id: planSnap.id, ...(planSnap.data() as any) };
  } else {
    // Fallback to DEFAULT_SUBSCRIPTION_PLANS ONLY if catalog collection is completely unseeded
    const anyCatalogSnap = await adminDb.collection("subscription_plans").limit(1).get();
    if (anyCatalogSnap.empty) {
      planDoc = DEFAULT_SUBSCRIPTION_PLANS.find((p) => p.id.toUpperCase() === rawPlanId) || null;
    }
  }

  if (!planDoc) {
    return {
      httpStatus: 404,
      body: {
        success: false,
        error: "PLAN_NOT_FOUND",
        message: `Le plan d'abonnement "${rawPlanId}" est introuvable dans le catalogue.`,
      },
    };
  }

  // 6. Verify plan is published / active
  const planStatus = String(planDoc.status || "ACTIVE").toUpperCase();
  if (planStatus !== "ACTIVE" || planDoc.isPublished === false) {
    return {
      httpStatus: 400,
      body: {
        success: false,
        error: "PLAN_NOT_PUBLISHED",
        message: `Le plan "${planDoc.name || rawPlanId}" n'est pas publié ou n'est plus disponible.`,
      },
    };
  }

  const priceUsd = Number(planDoc.pricing?.monthlyUsd ?? planDoc.priceUsd ?? planDoc.price ?? 0);
  const priceHtg = Number(planDoc.pricing?.monthlyHtg ?? planDoc.priceHtg ?? priceUsd * 131);
  const userLimit =
    isSuperAdmin && typeof request.customUserLimit === "number" && request.customUserLimit > 0
      ? Math.floor(request.customUserLimit)
      : Number(planDoc.quotas?.maxEmployees ?? planDoc.userLimit ?? 10);
  const maxBranches = Number(planDoc.quotas?.maxBranches ?? planDoc.maxBranches ?? 1);
  const maxTransactions = Number(planDoc.quotas?.maxMonthlyTransactions ?? planDoc.maxTransactions ?? 5000);
  const storageMb = Number(planDoc.quotas?.storageMb ?? planDoc.maxStorageMB ?? 1000);
  const featuresEnabled = Array.isArray(planDoc.featuresEnabled)
    ? normalizeSaasModuleList(planDoc.featuresEnabled)
    : ["attendance", "payroll", "hr"];
  const billingDays = resolveBillingDays(planDoc.billingCycle);
  const planVersion = Number(planDoc.version ?? 1);
  const entitlementPolicy = planDoc.changePolicy === "NEXT_RENEWAL" ? "NEXT_RENEWAL" : "IMMEDIATE";

  // Honest activation policy: NEVER mark a paid plan ACTIVE for OWNER without verified payment confirmation
  const isFreePlan = priceUsd <= 0;
  const isVerifiedServerPayment = isSuperAdmin && request.paymentConfirmed === true;
  const shouldActivateImmediately = isSuperAdmin || isFreePlan || isVerifiedServerPayment;
  const nextStatus: SubscriptionLifecycleStatus = shouldActivateImmediately
    ? "ACTIVE"
    : "PENDING_PAYMENT";

  const idempotencyKey =
    sanitizeIdempotencyKey(request.idempotencyKey) ||
    `subsel_${targetBusinessId}_${rawPlanId}_${actor.uid}`;

  const bizRef = adminDb.collection("businesses").doc(targetBusinessId);
  const subRef = adminDb.collection("subscriptions").doc(targetBusinessId);
  const settingsRef = adminDb.collection("business_settings").doc(targetBusinessId);
  const featuresRef = adminDb.collection("features").doc(targetBusinessId);
  const modernFeaturesRef = bizRef.collection("settings").doc("features");
  const snapshotRef = adminDb.collection("business_snapshots").doc(targetBusinessId);
  const idempRef = bizRef.collection("subscription_idempotency").doc(idempotencyKey);
  const forensicLogId = `flog_sub_${crypto.randomBytes(6).toString("hex")}`;
  const forensicRef = adminDb.collection("forensic_logs").doc(forensicLogId);

  const now = new Date();
  const nowIso = now.toISOString();
  const endDateIso = addDaysIso(now, billingDays);

  // 7. Atomic Firestore transaction (all reads before writes)
  const txResult = await adminDb.runTransaction<SelectPlanResult>(async (tx) => {
    const [idempSnap, bizSnap, subSnap, snapshotSnap] = await Promise.all([
      tx.get(idempRef),
      tx.get(bizRef),
      tx.get(subRef),
      tx.get(snapshotRef),
    ]);

    // Idempotent replay protection
    if (idempSnap.exists) {
      const cached = idempSnap.data() as any;
      return {
        httpStatus: cached.httpStatus || 200,
        body: {
          ...(cached.body || { success: true, message: "Requête déjà traitée (idempotente)." }),
          idempotentReplay: true,
        },
      };
    }

    if (!bizSnap.exists) {
      return {
        httpStatus: 404,
        body: {
          success: false,
          error: "BUSINESS_NOT_FOUND",
          message: `L'entreprise "${targetBusinessId}" est introuvable.`,
        },
      };
    }

    const bizData = bizSnap.data() || {};
    const existingSub = subSnap.exists ? (subSnap.data() || {}) : {};
    const currentPlan = String(existingSub.plan || bizData.plan || bizData.subscription?.plan || "").toUpperCase();
    const currentStatus = String(existingSub.status || bizData.subscription?.status || "").toUpperCase();
    const existingPendingPlan = String(existingSub.pendingPlanId || bizData.subscription?.pendingPlanId || "").toUpperCase();

    // Prevent silent duplicate activation or conflicting concurrent pending change
    if (
      !isSuperAdmin &&
      currentStatus === "PENDING_PAYMENT" &&
      existingPendingPlan &&
      existingPendingPlan !== rawPlanId &&
      request.replacePending !== true
    ) {
      return {
        httpStatus: 409,
        body: {
          success: false,
          error: "SUBSCRIPTION_CHANGE_IN_PROGRESS",
          message: `Une demande de souscription pour le plan "${existingPendingPlan}" est déjà en attente de paiement.`,
        },
      };
    }

    if (!isSuperAdmin && currentStatus === "ACTIVE" && currentPlan === rawPlanId) {
      return {
        httpStatus: 409,
        body: {
          success: false,
          error: "ALREADY_ON_PLAN",
          message: `Votre entreprise dispose déjà du plan "${rawPlanId}" actif.`,
        },
      };
    }

    const syncedFeatureFlags = buildFeatureFlagsFromPlan(featuresEnabled);

    const planSnapshot = {
      id: rawPlanId,
      name: planDoc!.name,
      version: planVersion,
      priceUsd,
      priceHtg,
      billingCycle: planDoc!.billingCycle || "MONTHLY",
      featuresEnabled,
      quotas: {
        maxEmployees: userLimit,
        maxBranches,
        maxMonthlyTransactions: maxTransactions,
        storageMb,
      },
      capturedAt: nowIso,
    };

    const subscriptionRecord: Record<string, any> = shouldActivateImmediately
      ? {
          business_id: targetBusinessId,
          businessId: targetBusinessId,
          plan: rawPlanId,
          planName: planDoc!.name,
          planVersion,
          entitlementPolicy,
          planSnapshot,
          status: "ACTIVE",
          paymentStatus: isSuperAdmin ? "ADMIN_GRANTED" : "FREE_TIER",
          paymentReference: request.paymentReference || null,
          priceUsd,
          priceHtg,
          currency: planDoc!.currency || "USD",
          billingCycle: planDoc!.billingCycle || "MONTHLY",
          startDate: nowIso,
          endDate: endDateIso,
          activatedAt: nowIso,
          pendingPlanId: null,
          ...(isSuperAdmin && typeof request.customUserLimit === "number" && request.customUserLimit > 0
            ? { customUserLimit: Math.floor(request.customUserLimit) }
            : {}),
          allowedLimits: {
            maxEmployees: userLimit,
            maxBranches,
            maxTransactions,
            storageMb,
            featuresEnabled,
          },
          updatedAt: nowIso,
          updatedByUid: actor.uid,
          updatedByRole: normalizedRole,
        }
      : {
          business_id: targetBusinessId,
          businessId: targetBusinessId,
          plan: currentPlan || rawPlanId,
          pendingPlanId: rawPlanId,
          pendingPlanName: planDoc!.name,
          status: "PENDING_PAYMENT",
          paymentStatus: "AWAITING_PAYMENT",
          pendingPriceUsd: priceUsd,
          pendingPriceHtg: priceHtg,
          currency: planDoc!.currency || "USD",
          billingCycle: planDoc!.billingCycle || "MONTHLY",
          requestedAt: nowIso,
          allowedLimits: existingSub.allowedLimits || {
            maxEmployees: Number(bizData.seats || 10),
            maxBranches: 1,
            maxTransactions: 1000,
            storageMb: 1000,
            featuresEnabled: ["attendance", "payroll", "hr"],
          },
          updatedAt: nowIso,
          updatedByUid: actor.uid,
          updatedByRole: normalizedRole,
        };

    // Atomic multi-document synchronization
    if (shouldActivateImmediately) {
      tx.set(
        bizRef,
        {
          plan: rawPlanId,
          seats: userLimit,
          subscription: {
            plan: rawPlanId,
            planVersion,
            status: "ACTIVE",
            userLimit,
            maxBranches,
            maxTransactions,
            storageMb,
            startDate: nowIso,
            endDate: endDateIso,
            pendingPlanId: null,
            updatedAt: nowIso,
          },
          updatedAt: nowIso,
        },
        { merge: true }
      );

      tx.set(
        featuresRef,
        {
          business_id: targetBusinessId,
          businessId: targetBusinessId,
          ...syncedFeatureFlags,
          updatedAt: nowIso,
        },
        { merge: true }
      );

      tx.set(
        modernFeaturesRef,
        {
          businessId: targetBusinessId,
          features: syncedFeatureFlags,
          updatedAt: nowIso,
        },
        { merge: true }
      );
    } else {
      tx.set(
        bizRef,
        {
          subscription: {
            ...(bizData.subscription || {}),
            status: "PENDING_PAYMENT",
            pendingPlanId: rawPlanId,
            pendingPlanName: planDoc!.name,
            pendingPriceUsd: priceUsd,
            pendingPriceHtg: priceHtg,
            requestedAt: nowIso,
            updatedAt: nowIso,
          },
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    tx.set(subRef, subscriptionRecord, { merge: true });

    tx.set(
      settingsRef,
      {
        subscription: {
          plan: subscriptionRecord.plan,
          status: nextStatus,
          pendingPlanId: subscriptionRecord.pendingPlanId || null,
          userLimit: subscriptionRecord.allowedLimits.maxEmployees,
          updatedAt: nowIso,
        },
        ...(shouldActivateImmediately ? { featureFlags: syncedFeatureFlags } : {}),
        updatedAt: nowIso,
      },
      { merge: true }
    );

    if (snapshotSnap.exists) {
      tx.set(
        snapshotRef,
        {
          subscription: {
            plan: subscriptionRecord.plan,
            status: nextStatus,
            pendingPlanId: subscriptionRecord.pendingPlanId || null,
            userLimit: subscriptionRecord.allowedLimits.maxEmployees,
            updatedAt: nowIso,
          },
          ...(shouldActivateImmediately ? { featureFlags: syncedFeatureFlags } : {}),
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    const forensicPayload = {
      id: forensicLogId,
      business_id: targetBusinessId,
      action: shouldActivateImmediately
        ? "SUBSCRIPTION_PLAN_ACTIVATED"
        : "SUBSCRIPTION_PLAN_PENDING_PAYMENT",
      userId: actor.uid,
      actorId: actor.uid,
      userName: actor.name || actor.email || "Utilisateur",
      userRole: normalizedRole,
      userEmail: actor.email || "",
      timestamp: nowIso,
      details: shouldActivateImmediately
        ? `Plan ${rawPlanId} activé (${userLimit} sièges) par ${normalizedRole}.`
        : `Demande d'abonnement au plan ${rawPlanId} ($${priceUsd}/mois) enregistrée en attente de paiement par ${normalizedRole}.`,
      beforeState: JSON.stringify({ plan: currentPlan || "NONE", status: currentStatus || "NONE" }),
      afterState: JSON.stringify({
        plan: subscriptionRecord.plan,
        pendingPlanId: subscriptionRecord.pendingPlanId || null,
        status: nextStatus,
      }),
    };
    const signature = crypto
      .createHash("sha256")
      .update(JSON.stringify(forensicPayload))
      .digest("hex");
    tx.set(forensicRef, { ...forensicPayload, signature });

    const responseBody = {
      success: true,
      requiresPayment: !shouldActivateImmediately,
      message: shouldActivateImmediately
        ? `Abonnement activé avec succès sur le plan ${planDoc!.name}.`
        : `Votre sélection du plan ${planDoc!.name} ($${priceUsd} / ${priceHtg} HTG) est enregistrée en attente de confirmation de paiement (PENDING_PAYMENT).`,
      subscription: subscriptionRecord,
    };

    tx.set(idempRef, {
      idempotencyKey,
      businessId: targetBusinessId,
      planId: rawPlanId,
      actorUid: actor.uid,
      httpStatus: 200,
      body: responseBody,
      createdAt: nowIso,
    });

    return {
      httpStatus: 200,
      body: responseBody,
    };
  });

  if (txResult.httpStatus === 200) {
    invalidateServerEntitlementCache(targetBusinessId);
  }
  return txResult;
}
