/**
 * FINOPS ERP — Server-Side SaaS Entitlement Guard & Commercial Governance Service (Admin SDK)
 *
 * Enforces dynamic plan entitlements, quotas, and commercial governance rules on the backend.
 * Zero bypass via direct API calls; strictly fail-closed on missing, expired, suspended,
 * inactive, or corrupt subscription states.
 */

import crypto from "node:crypto";
import {
  SaasModuleId,
  normalizeSaasModuleId,
  normalizeSaasModuleList,
} from "../../constants/saasModules";
import {
  DEFAULT_SUBSCRIPTION_PLANS,
  PlanChangePolicy,
  PlanCommercialAuditEntry,
  PlanQuotas,
  SubscriptionPlanDocument,
  TenantCommercialOverrides,
  TenantModuleOverrideEntry,
} from "../../constants/subscriptionPlans";
import {
  EffectiveTenantEntitlements,
  QuotaKey,
  buildFeatureMatrixFromEntitlements,
  checkModuleEntitlement,
  checkQuotaAllowance,
  normalizeCanonicalPlanId,
  resolveEffectiveEntitlements,
} from "./SaaSEntitlementEngine";

export interface ServerActorContext {
  uid: string;
  email: string;
  name?: string;
  role: string;
  isSuperAdmin?: boolean;
  businessId?: string | null;
}

export interface ServerGuardOutcome {
  allowed: boolean;
  httpStatus: number;
  error?: string;
  message?: string;
  moduleId?: SaasModuleId | null;
  planId?: string | null;
  entitlements?: EffectiveTenantEntitlements;
}

export interface SavePlanServerResult {
  httpStatus: number;
  body: {
    success: boolean;
    error?: string;
    message: string;
    plan?: SubscriptionPlanDocument;
    auditEntry?: PlanCommercialAuditEntry;
  };
}

export interface SaveOverrideServerResult {
  httpStatus: number;
  body: {
    success: boolean;
    error?: string;
    message: string;
    overrides?: TenantCommercialOverrides;
    effectiveEntitlements?: EffectiveTenantEntitlements;
    auditEntry?: PlanCommercialAuditEntry;
  };
}

// Short-lived in-memory cache (15s) invalidated immediately on plan/subscription/override writes
const entitlementCache = new Map<string, { value: EffectiveTenantEntitlements; expiresAt: number }>();
const SERVER_CACHE_TTL_MS = 15_000;

export function invalidateServerEntitlementCache(businessId?: string): void {
  if (businessId) {
    entitlementCache.delete(businessId);
  } else {
    entitlementCache.clear();
  }
}

function isActorSuperAdmin(actor?: ServerActorContext | null): boolean {
  if (!actor) return false;
  return actor.isSuperAdmin === true || String(actor.role || "").trim().toUpperCase() === "SUPER_ADMIN";
}

function extractCommercialOverridesFromDoc(
  businessId: string,
  settingsFeaturesData: Record<string, any> | null | undefined
): TenantCommercialOverrides | null {
  if (!settingsFeaturesData || typeof settingsFeaturesData !== "object") return null;
  const co = settingsFeaturesData.commercialOverrides;
  if (co && typeof co === "object") {
    return {
      businessId,
      modules: co.modules && typeof co.modules === "object" ? co.modules : {},
      quotas: co.quotas && typeof co.quotas === "object" ? co.quotas : undefined,
      updatedAt: String(co.updatedAt || new Date().toISOString()),
      updatedByUid: co.updatedByUid,
      updatedByEmail: co.updatedByEmail,
    };
  }
  return null;
}

/**
 * Resolves live EffectiveTenantEntitlements for a tenant directly from Firestore (Admin SDK).
 */
export async function resolveTenantEntitlementsServer(
  adminDb: FirebaseFirestore.Firestore,
  businessId: string,
  options?: { bypassCache?: boolean; now?: Date }
): Promise<EffectiveTenantEntitlements> {
  const safeBizId = String(businessId || "").trim();
  if (!safeBizId) {
    return resolveEffectiveEntitlements({ businessId: null, now: options?.now });
  }

  if (!options?.bypassCache && !options?.now) {
    const cached = entitlementCache.get(safeBizId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }

  const [subSnap, bizSnap, settingsFeatSnap] = await Promise.all([
    adminDb.collection("subscriptions").doc(safeBizId).get(),
    adminDb.collection("businesses").doc(safeBizId).get(),
    adminDb.collection("businesses").doc(safeBizId).collection("settings").doc("features").get(),
  ]);

  const subDoc = subSnap.exists ? (subSnap.data() as Record<string, any>) : null;
  const bizDoc: Record<string, any> | null = bizSnap.exists ? { id: bizSnap.id, ...(bizSnap.data() as Record<string, any>) } : null;
  const settingsFeatData = settingsFeatSnap.exists ? (settingsFeatSnap.data() as Record<string, any>) : null;

  const rawPlanId = subDoc?.plan ?? bizDoc?.plan ?? bizDoc?.subscription?.plan ?? null;
  const planId = normalizeCanonicalPlanId(rawPlanId);

  let planCatalogDoc: SubscriptionPlanDocument | null = null;
  if (planId) {
    const planSnap = await adminDb.collection("subscription_plans").doc(planId).get();
    if (planSnap.exists) {
      planCatalogDoc = { id: planSnap.id, ...(planSnap.data() as any) };
    } else if (rawPlanId && String(rawPlanId).trim().toUpperCase() !== planId) {
      const rawSnap = await adminDb
        .collection("subscription_plans")
        .doc(String(rawPlanId).trim().toUpperCase())
        .get();
      if (rawSnap.exists) {
        planCatalogDoc = { id: rawSnap.id, ...(rawSnap.data() as any) };
      }
    }

    // Fallback to DEFAULT_SUBSCRIPTION_PLANS ONLY if catalog collection is unseeded or plan is canonical default
    if (!planCatalogDoc) {
      planCatalogDoc =
        DEFAULT_SUBSCRIPTION_PLANS.find(
          (p) => normalizeCanonicalPlanId(p.id) === planId || normalizeCanonicalPlanId(p.code) === planId
        ) || null;
    }
  }

  const commercialOverrides = extractCommercialOverridesFromDoc(safeBizId, settingsFeatData);

  const entitlements = resolveEffectiveEntitlements({
    businessId: safeBizId,
    subscriptionDoc: subDoc,
    businessDoc: bizDoc,
    planCatalogDoc,
    commercialOverrides,
    now: options?.now,
  });

  if (!options?.now) {
    entitlementCache.set(safeBizId, {
      value: entitlements,
      expiresAt: Date.now() + SERVER_CACHE_TTL_MS,
    });
  }

  return entitlements;
}

/**
 * Authoritative backend module guard.
 * SUPER_ADMIN retains platform supervision access cleanly without being treated as a client subscriber.
 * All tenant users (including OWNER) are strictly bound to their effective entitlements.
 */
export async function enforceServerModuleEntitlement(
  adminDb: FirebaseFirestore.Firestore,
  actor: ServerActorContext | null | undefined,
  businessId: string,
  rawModuleId: string,
  options?: { bypassCache?: boolean; now?: Date }
): Promise<ServerGuardOutcome> {
  if (!actor || !actor.uid) {
    return {
      allowed: false,
      httpStatus: 401,
      error: "UNAUTHENTICATED",
      message: "Authentification requise.",
    };
  }

  if (isActorSuperAdmin(actor)) {
    return {
      allowed: true,
      httpStatus: 200,
      moduleId: normalizeSaasModuleId(rawModuleId),
      planId: "PLATFORM_SUPER_ADMIN",
    };
  }

  const entitlements = await resolveTenantEntitlementsServer(adminDb, businessId, options);
  const check = checkModuleEntitlement(entitlements, rawModuleId);

  if (!check.allowed) {
    return {
      allowed: false,
      httpStatus: 403,
      error: check.errorCode || "MODULE_NOT_ENTITLED",
      message: check.reason || `Accès refusé : le module "${rawModuleId}" n'est pas inclus dans votre forfait.`,
      moduleId: check.moduleId,
      planId: entitlements.planId,
      entitlements,
    };
  }

  return {
    allowed: true,
    httpStatus: 200,
    moduleId: check.moduleId,
    planId: entitlements.planId,
    entitlements,
  };
}

/**
 * Authoritative backend quota guard for NEW write operations.
 * Never deletes existing records; blocks new creation when currentUsage + increment > limit.
 */
export async function enforceServerQuotaAllowance(
  adminDb: FirebaseFirestore.Firestore,
  actor: ServerActorContext | null | undefined,
  businessId: string,
  quotaKey: QuotaKey,
  currentUsage: number,
  requestedIncrement: number = 1,
  options?: { bypassCache?: boolean; now?: Date }
): Promise<ServerGuardOutcome> {
  if (!actor || !actor.uid) {
    return {
      allowed: false,
      httpStatus: 401,
      error: "UNAUTHENTICATED",
      message: "Authentification requise.",
    };
  }

  if (isActorSuperAdmin(actor)) {
    return { allowed: true, httpStatus: 200, planId: "PLATFORM_SUPER_ADMIN" };
  }

  const entitlements = await resolveTenantEntitlementsServer(adminDb, businessId, options);
  const check = checkQuotaAllowance(entitlements, quotaKey, currentUsage, requestedIncrement);

  if (!check.allowed) {
    return {
      allowed: false,
      httpStatus: 403,
      error: check.errorCode || "QUOTA_EXCEEDED",
      message: check.reason || `Quota ${quotaKey} dépassé.`,
      planId: entitlements.planId,
      entitlements,
    };
  }

  return {
    allowed: true,
    httpStatus: 200,
    planId: entitlements.planId,
    entitlements,
  };
}

/**
 * SUPER_ADMIN Commercial Plan Save (Create or Update) with versioning, change policy,
 * and complete commercial + forensic SHA-256 audit logging.
 * Never modifies historical invoices or past payment records.
 */
export async function savePlanCommercialServer(
  adminDb: FirebaseFirestore.Firestore,
  actor: ServerActorContext | null | undefined,
  planInput: Partial<SubscriptionPlanDocument>
): Promise<SavePlanServerResult> {
  if (!actor || !actor.uid) {
    return {
      httpStatus: 401,
      body: { success: false, error: "UNAUTHENTICATED", message: "Authentification requise." },
    };
  }
  if (!isActorSuperAdmin(actor)) {
    return {
      httpStatus: 403,
      body: {
        success: false,
        error: "FORBIDDEN_ROLE",
        message: "Permission refusée : seul SUPER_ADMIN peut créer ou modifier les forfaits SaaS.",
      },
    };
  }

  const rawId = String(planInput.id || planInput.code || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "_");
  if (!rawId) {
    return {
      httpStatus: 400,
      body: { success: false, error: "INVALID_PLAN_ID", message: "Le code unique du forfait est obligatoire." },
    };
  }

  const name = String(planInput.name || "").trim();
  if (!name) {
    return {
      httpStatus: 400,
      body: { success: false, error: "INVALID_PLAN_NAME", message: "Le nom commercial du forfait est obligatoire." },
    };
  }

  const priceUsd = Number(planInput.priceUsd ?? planInput.pricing?.monthlyUsd ?? planInput.price ?? 0);
  const priceHtg = Number(planInput.priceHtg ?? planInput.pricing?.monthlyHtg ?? Math.round(priceUsd * 131));
  if (!Number.isFinite(priceUsd) || priceUsd < 0 || !Number.isFinite(priceHtg) || priceHtg < 0) {
    return {
      httpStatus: 400,
      body: { success: false, error: "INVALID_PRICE", message: "Les tarifs USD et HTG doivent être des nombres positifs ou nuls." },
    };
  }

  const maxEmployees = Math.max(1, Math.floor(Number(planInput.quotas?.maxEmployees ?? planInput.userLimit ?? 10)));
  const maxBranches = Math.max(1, Math.floor(Number(planInput.quotas?.maxBranches ?? planInput.maxBranches ?? 1)));
  const maxMonthlyTransactions = Math.max(
    1,
    Math.floor(Number(planInput.quotas?.maxMonthlyTransactions ?? planInput.maxTransactions ?? 1000))
  );
  const storageMb = Math.max(50, Math.floor(Number(planInput.quotas?.storageMb ?? planInput.maxStorageMB ?? 1000)));

  const normalizedModules = normalizeSaasModuleList(planInput.featuresEnabled);
  const status: "ACTIVE" | "INACTIVE" | "ARCHIVED" =
    planInput.status === "INACTIVE" || planInput.status === "ARCHIVED" ? planInput.status : "ACTIVE";
  const isPublished = status === "ACTIVE" ? planInput.isPublished !== false : false;
  const changePolicy: PlanChangePolicy =
    planInput.changePolicy === "NEXT_RENEWAL" ? "NEXT_RENEWAL" : "IMMEDIATE";

  const quarterlyDiscountPct = Math.min(80, Math.max(0, Number(planInput.pricing?.quarterlyDiscountPct ?? 5)));
  const annualDiscountPct = Math.min(80, Math.max(0, Number(planInput.pricing?.annualDiscountPct ?? 15)));
  const quarterlyUsd =
    typeof planInput.pricing?.quarterlyUsd === "number" && Number.isFinite(planInput.pricing.quarterlyUsd)
      ? planInput.pricing.quarterlyUsd
      : Math.round(priceUsd * 3 * (1 - quarterlyDiscountPct / 100));
  const quarterlyHtg =
    typeof planInput.pricing?.quarterlyHtg === "number" && Number.isFinite(planInput.pricing.quarterlyHtg)
      ? planInput.pricing.quarterlyHtg
      : Math.round(priceHtg * 3 * (1 - quarterlyDiscountPct / 100));
  const annualUsd =
    typeof planInput.pricing?.annualUsd === "number" && Number.isFinite(planInput.pricing.annualUsd)
      ? planInput.pricing.annualUsd
      : Math.round(priceUsd * 12 * (1 - annualDiscountPct / 100));
  const annualHtg =
    typeof planInput.pricing?.annualHtg === "number" && Number.isFinite(planInput.pricing.annualHtg)
      ? planInput.pricing.annualHtg
      : Math.round(priceHtg * 12 * (1 - annualDiscountPct / 100));

  const nowIso = new Date().toISOString();
  const planRef = adminDb.collection("subscription_plans").doc(rawId);
  const prevSnap = await planRef.get();
  const prevPlan = prevSnap.exists ? (prevSnap.data() as SubscriptionPlanDocument) : null;
  const nextVersion = prevPlan ? Number(prevPlan.version || 1) + 1 : 1;

  const rawCode = String(planInput.code || prevPlan?.code || rawId)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "_");

  const nextPlan: SubscriptionPlanDocument = {
    ...(prevPlan || {}),
    ...planInput,
    id: rawId,
    code: rawCode || rawId,
    name,
    description: String(planInput.description || prevPlan?.description || ""),
    price: priceUsd,
    priceUsd,
    priceHtg,
    currency: String(planInput.currency || prevPlan?.currency || "USD").toUpperCase(),
    billingCycle: (planInput.billingCycle || prevPlan?.billingCycle || "MONTHLY") as any,
    extraUserPriceUsd: Math.max(0, Number(planInput.extraUserPriceUsd ?? prevPlan?.extraUserPriceUsd ?? 0)),
    extraUserPriceHtg: Math.max(0, Number(planInput.extraUserPriceHtg ?? prevPlan?.extraUserPriceHtg ?? 0)),
    trialDays: Math.max(0, Math.floor(Number(planInput.trialDays ?? prevPlan?.trialDays ?? 0))),
    userLimit: maxEmployees,
    maxBranches,
    maxTransactions: maxMonthlyTransactions,
    maxStorageMB: storageMb,
    featuresEnabled: normalizedModules,
    status,
    isPublished,
    isPopular: Boolean(planInput.isPopular),
    badgeText: planInput.badgeText || "",
    version: nextVersion,
    changePolicy,
    pricing: {
      monthlyUsd: priceUsd,
      monthlyHtg: priceHtg,
      quarterlyUsd,
      quarterlyHtg,
      annualUsd,
      annualHtg,
      quarterlyDiscountPct,
      annualDiscountPct,
    },
    quotas: {
      maxEmployees,
      maxBranches,
      maxMonthlyTransactions,
      storageMb,
      ...(planInput.quotas?.moduleLimits ? { moduleLimits: planInput.quotas.moduleLimits } : {}),
    },
    addons: Array.isArray(planInput.addons) ? planInput.addons : prevPlan?.addons || [],
    supportedGateways:
      Array.isArray(planInput.supportedGateways) && planInput.supportedGateways.length > 0
        ? planInput.supportedGateways
        : prevPlan?.supportedGateways || ["stripe", "moncash", "natcash", "bank_transfer"],
    archivedAt: status === "ARCHIVED" ? prevPlan?.archivedAt || nowIso : null,
    lastModifiedBy: {
      uid: actor.uid,
      email: actor.email,
      name: actor.name || actor.email,
    },
    createdAt: prevPlan?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  await planRef.set(nextPlan, { merge: true });

  const action: PlanCommercialAuditEntry["action"] = !prevPlan
    ? "PLAN_CREATED"
    : status === "ARCHIVED" && prevPlan.status !== "ARCHIVED"
    ? "PLAN_ARCHIVED"
    : status === "INACTIVE" && prevPlan.status === "ACTIVE"
    ? "PLAN_DEACTIVATED"
    : status === "ACTIVE" && prevPlan.status !== "ACTIVE"
    ? "PLAN_PUBLISHED"
    : "PLAN_UPDATED";

  const auditId = `paud_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const auditEntry: PlanCommercialAuditEntry = {
    id: auditId,
    entityType: "PLAN",
    entityId: rawId,
    action,
    changePolicy,
    actorUid: actor.uid,
    actorEmail: actor.email,
    actorName: actor.name || actor.email,
    timestamp: nowIso,
    summary: `Forfait ${name} (${rawId} v${nextVersion}) — ${action} [${changePolicy}] — ${normalizedModules.length} modules, $${priceUsd}/mois (${priceHtg} HTG), ${maxEmployees} employés max.`,
    beforeValues: prevPlan
      ? {
          name: prevPlan.name,
          status: prevPlan.status,
          priceUsd: prevPlan.priceUsd,
          priceHtg: prevPlan.priceHtg,
          userLimit: prevPlan.userLimit,
          maxBranches: prevPlan.maxBranches,
          maxTransactions: prevPlan.maxTransactions,
          maxStorageMB: prevPlan.maxStorageMB,
          featuresEnabled: prevPlan.featuresEnabled,
          changePolicy: prevPlan.changePolicy || "IMMEDIATE",
          version: prevPlan.version || 1,
        }
      : null,
    afterValues: {
      name: nextPlan.name,
      status: nextPlan.status,
      priceUsd: nextPlan.priceUsd,
      priceHtg: nextPlan.priceHtg,
      userLimit: nextPlan.userLimit,
      maxBranches: nextPlan.maxBranches,
      maxTransactions: nextPlan.maxTransactions,
      maxStorageMB: nextPlan.maxStorageMB,
      featuresEnabled: nextPlan.featuresEnabled,
      changePolicy: nextPlan.changePolicy,
      version: nextPlan.version,
    },
  };

  const forensicId = `flog_plan_${crypto.randomBytes(6).toString("hex")}`;
  const forensicPayload = {
    id: forensicId,
    business_id: "GLOBAL_SUPERADMIN",
    action,
    userId: actor.uid,
    actorId: actor.uid,
    userName: actor.name || actor.email || "Super Admin",
    userRole: "SUPER_ADMIN",
    userEmail: actor.email || "",
    timestamp: nowIso,
    details: auditEntry.summary,
    beforeState: JSON.stringify(auditEntry.beforeValues),
    afterState: JSON.stringify(auditEntry.afterValues),
  };
  const signature = crypto.createHash("sha256").update(JSON.stringify(forensicPayload)).digest("hex");

  await Promise.all([
    adminDb.collection("plan_audit_logs").doc(auditId).set(auditEntry),
    adminDb.collection("forensic_logs").doc(forensicId).set({ ...forensicPayload, signature }),
  ]);

  // Immediately clear server entitlement cache so IMMEDIATE-policy subscribers pick up changes right away
  invalidateServerEntitlementCache();

  return {
    httpStatus: 200,
    body: {
      success: true,
      message: `Forfait "${name}" enregistré (v${nextVersion}, politique: ${changePolicy}).`,
      plan: nextPlan,
      auditEntry,
    },
  };
}

/**
 * Safely archives a plan without deleting existing or historical tenant subscriptions.
 */
export async function archivePlanCommercialServer(
  adminDb: FirebaseFirestore.Firestore,
  actor: ServerActorContext | null | undefined,
  planId: string
): Promise<SavePlanServerResult> {
  if (!actor || !actor.uid) {
    return {
      httpStatus: 401,
      body: { success: false, error: "UNAUTHENTICATED", message: "Authentification requise." },
    };
  }
  if (!isActorSuperAdmin(actor)) {
    return {
      httpStatus: 403,
      body: { success: false, error: "FORBIDDEN_ROLE", message: "Action réservée au SUPER_ADMIN." },
    };
  }

  const safeId = String(planId || "").trim().toUpperCase();
  const snap = await adminDb.collection("subscription_plans").doc(safeId).get();
  if (!snap.exists) {
    return {
      httpStatus: 404,
      body: { success: false, error: "PLAN_NOT_FOUND", message: `Forfait "${safeId}" introuvable.` },
    };
  }

  const existing = { id: snap.id, ...(snap.data() as SubscriptionPlanDocument) };
  return savePlanCommercialServer(adminDb, actor, {
    ...existing,
    status: "ARCHIVED",
    isPublished: false,
  });
}

/**
 * SUPER_ADMIN Explicit Commercial Overrides Manager for a specific tenant.
 * Cleanly separates overrides from the subscribed plan:
 *  - moduleOverride: true (grant), false (revoke), or null/undefined (inherit from plan)
 *  - quotasOverride: optional custom quotas, or null to revert to plan quotas
 */
export async function updateTenantOverridesServer(
  adminDb: FirebaseFirestore.Firestore,
  actor: ServerActorContext | null | undefined,
  businessId: string,
  payload: {
    modules?: Record<string, { enabled: boolean; reason?: string; expiresAt?: string | null } | null>;
    quotas?: Partial<PlanQuotas> | null;
    reason?: string;
    clearAll?: boolean;
  }
): Promise<SaveOverrideServerResult> {
  if (!actor || !actor.uid) {
    return {
      httpStatus: 401,
      body: { success: false, error: "UNAUTHENTICATED", message: "Authentification requise." },
    };
  }
  if (!isActorSuperAdmin(actor)) {
    return {
      httpStatus: 403,
      body: {
        success: false,
        error: "FORBIDDEN_ROLE",
        message: "Permission refusée : seul SUPER_ADMIN peut gérer les surcharges commerciales par entreprise.",
      },
    };
  }

  const safeBizId = String(businessId || "").trim();
  if (!safeBizId) {
    return {
      httpStatus: 400,
      body: { success: false, error: "INVALID_BUSINESS_ID", message: "Identifiant d'entreprise manquant." },
    };
  }

  const nowIso = new Date().toISOString();
  const settingsFeatRef = adminDb
    .collection("businesses")
    .doc(safeBizId)
    .collection("settings")
    .doc("features");
  const legacyFeatRef = adminDb.collection("features").doc(safeBizId);

  const prevSnap = await settingsFeatRef.get();
  const prevData = prevSnap.exists ? (prevSnap.data() as Record<string, any>) : {};
  const prevOverrides = extractCommercialOverridesFromDoc(safeBizId, prevData);

  const nextModules: Record<string, TenantModuleOverrideEntry> = payload.clearAll
    ? {}
    : { ...(prevOverrides?.modules || {}) };

  if (!payload.clearAll && payload.modules && typeof payload.modules === "object") {
    for (const [rawKey, entry] of Object.entries(payload.modules)) {
      const modId = normalizeSaasModuleId(rawKey);
      if (!modId) continue;
      if (entry === null) {
        delete nextModules[modId];
      } else if (typeof entry === "object" && typeof entry.enabled === "boolean") {
        nextModules[modId] = {
          enabled: entry.enabled,
          reason: entry.reason || payload.reason || "Surcharge commerciale Super Admin",
          grantedByUid: actor.uid,
          grantedByEmail: actor.email,
          grantedAt: nowIso,
          expiresAt: entry.expiresAt || null,
        };
      }
    }
  }

  let nextQuotas: Partial<PlanQuotas> | undefined = payload.clearAll
    ? undefined
    : prevOverrides?.quotas
    ? { ...prevOverrides.quotas }
    : undefined;

  if (!payload.clearAll && payload.quotas !== undefined) {
    if (payload.quotas === null) {
      nextQuotas = undefined;
    } else if (typeof payload.quotas === "object") {
      nextQuotas = { ...(nextQuotas || {}), ...payload.quotas };
    }
  }

  const nextOverrides: TenantCommercialOverrides = {
    businessId: safeBizId,
    modules: nextModules,
    ...(nextQuotas && Object.keys(nextQuotas).length > 0 ? { quotas: nextQuotas } : {}),
    updatedAt: nowIso,
    updatedByUid: actor.uid,
    updatedByEmail: actor.email,
  };

  // Persist overrides cleanly under businesses/{bizId}/settings/features
  await settingsFeatRef.set(
    {
      businessId: safeBizId,
      commercialOverrides: nextOverrides,
      updatedAt: nowIso,
    },
    { merge: true }
  );

  // Recompute authoritative effective entitlements immediately and mirror boolean matrix
  invalidateServerEntitlementCache(safeBizId);
  const effectiveEntitlements = await resolveTenantEntitlementsServer(adminDb, safeBizId, {
    bypassCache: true,
  });
  const syncedMatrix = buildFeatureMatrixFromEntitlements(effectiveEntitlements);

  await Promise.all([
    settingsFeatRef.set(
      {
        businessId: safeBizId,
        features: syncedMatrix,
        commercialOverrides: nextOverrides,
        updatedAt: nowIso,
      },
      { merge: true }
    ),
    legacyFeatRef.set(
      {
        business_id: safeBizId,
        businessId: safeBizId,
        ...syncedMatrix,
        updatedAt: nowIso,
      },
      { merge: true }
    ),
  ]);

  const auditId = `oaud_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const isRevocationOnly =
    payload.clearAll ||
    (payload.modules && Object.values(payload.modules).every((v) => v === null));
  const action: PlanCommercialAuditEntry["action"] = isRevocationOnly
    ? "OVERRIDE_REVOKED"
    : "OVERRIDE_UPDATED";

  const auditEntry: PlanCommercialAuditEntry = {
    id: auditId,
    entityType: "TENANT_OVERRIDE",
    entityId: safeBizId,
    action,
    actorUid: actor.uid,
    actorEmail: actor.email,
    actorName: actor.name || actor.email,
    timestamp: nowIso,
    summary: `Surcharges commerciales ${safeBizId} — ${action} (${Object.keys(nextModules).length} surcharge(s) active(s)). ${payload.reason || ""}`.trim(),
    beforeValues: prevOverrides ? { modules: prevOverrides.modules, quotas: prevOverrides.quotas || null } : null,
    afterValues: { modules: nextOverrides.modules, quotas: nextOverrides.quotas || null },
  };

  const forensicId = `flog_ovr_${crypto.randomBytes(6).toString("hex")}`;
  const forensicPayload = {
    id: forensicId,
    business_id: safeBizId,
    action,
    userId: actor.uid,
    actorId: actor.uid,
    userName: actor.name || actor.email || "Super Admin",
    userRole: "SUPER_ADMIN",
    userEmail: actor.email || "",
    timestamp: nowIso,
    details: auditEntry.summary,
    beforeState: JSON.stringify(auditEntry.beforeValues),
    afterState: JSON.stringify(auditEntry.afterValues),
  };
  const signature = crypto.createHash("sha256").update(JSON.stringify(forensicPayload)).digest("hex");

  await Promise.all([
    adminDb.collection("plan_audit_logs").doc(auditId).set(auditEntry),
    adminDb.collection("forensic_logs").doc(forensicId).set({ ...forensicPayload, signature }),
  ]);

  return {
    httpStatus: 200,
    body: {
      success: true,
      message: "Surcharges commerciales mises à jour et recalculées avec succès.",
      overrides: nextOverrides,
      effectiveEntitlements,
      auditEntry,
    },
  };
}
