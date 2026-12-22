/**
 * FINOPS ERP — Centralized SaaS Entitlement Engine (Single Source of Truth)
 *
 * Pure, deterministic resolver shared between Frontend (PermissionService, FeatureResolver,
 * PricingPage, Sidebar, DashboardShell) and Backend (Express middleware, SubscriptionServerService).
 *
 * Strictly separates four concepts:
 *  1. Commercial Plan Catalog (subscription_plans/{planId})
 *  2. Tenant Subscription (subscriptions/{businessId} — status, validity, historical price, snapshot)
 *  3. Explicit Commercial Overrides (traceable, revocable per-tenant grants/revocations)
 *  4. Computed Effective Entitlements (modules + quotas + sources + fail-closed status)
 */

import {
  ALL_SAAS_MODULE_IDS,
  SaasModuleId,
  normalizeSaasModuleId,
  normalizeSaasModuleList,
} from "../../constants/saasModules";
import {
  BillingCycleType,
  DEFAULT_SUBSCRIPTION_PLANS,
  PlanChangePolicy,
  PlanQuotas,
  SubscriptionPlanDocument,
  TenantCommercialOverrides,
} from "../../constants/subscriptionPlans";

export type EffectiveSubscriptionStatus =
  | "ACTIVE"
  | "TRIAL"
  | "GRACE_PERIOD"
  | "PENDING_PAYMENT"
  | "PENDING_APPROVAL"
  | "SUSPENDED"
  | "EXPIRED"
  | "INACTIVE"
  | "BLOCKED"
  | "INVALID";

export type ModuleEntitlementSource =
  | "PLAN"
  | "PLAN_SNAPSHOT"
  | "ADDON"
  | "OVERRIDE_GRANT"
  | "OVERRIDE_REVOKE"
  | "NOT_IN_PLAN"
  | "LOCKED_SUBSCRIPTION";

export type QuotaKey = "maxEmployees" | "maxBranches" | "maxMonthlyTransactions" | "storageMb";

export interface EntitlementResolutionInput {
  businessId?: string | null;
  subscriptionDoc?: Record<string, any> | null;
  businessDoc?: Record<string, any> | null;
  planCatalogDoc?: SubscriptionPlanDocument | null;
  /** Optional full plan catalog list used to look up planId if planCatalogDoc not explicitly supplied */
  catalogPlans?: SubscriptionPlanDocument[];
  /** Explicit traceable commercial overrides for this tenant */
  commercialOverrides?: TenantCommercialOverrides | null;
  /** Injectable current timestamp for deterministic tests */
  now?: Date;
}

export interface EffectiveTenantEntitlements {
  businessId: string | null;
  status: EffectiveSubscriptionStatus;
  /** True ONLY when the subscription grants operational access (ACTIVE, non-expired TRIAL, GRACE_PERIOD) */
  isEntitled: boolean;
  planId: string | null;
  planName: string;
  planVersion: number;
  policyApplied: PlanChangePolicy;
  /** Effective module access map across all 11 canonical FINOPS SaaS modules */
  modules: Record<SaasModuleId, boolean>;
  /** Exact audit provenance of each module's access decision */
  moduleSources: Record<SaasModuleId, ModuleEntitlementSource>;
  /** Effective operational quotas */
  quotas: PlanQuotas;
  /** Human-readable status or denial explanation */
  reason: string | null;
  /** Timestamp ISO when resolved */
  resolvedAt: string;
  /** Explicit active commercial overrides summary */
  activeOverridesCount: number;
}

export interface ModuleAccessCheckResult {
  allowed: boolean;
  moduleId: SaasModuleId | null;
  source: ModuleEntitlementSource | "UNKNOWN_MODULE";
  errorCode?: "MODULE_NOT_ENTITLED" | "SUBSCRIPTION_INACTIVE" | "UNKNOWN_MODULE";
  reason?: string;
}

export interface QuotaCheckResult {
  allowed: boolean;
  quotaKey: QuotaKey;
  limit: number;
  currentUsage: number;
  requestedIncrement: number;
  remaining: number;
  errorCode?: "QUOTA_EXCEEDED" | "SUBSCRIPTION_INACTIVE";
  reason?: string;
}

const PLAN_ALIASES: Record<string, string> = {
  PRO: "PROFESSIONAL",
  PROF: "PROFESSIONAL",
  PROFESSIONAL: "PROFESSIONAL",
  STARTER: "STARTER",
  BUSINESS: "BUSINESS",
  ADVANCED: "BUSINESS",
  ENTERPRISE: "ENTERPRISE",
  CUSTOM: "CUSTOM",
  TRIAL: "TRIAL",
  FREE: "FREE",
};

export function normalizeCanonicalPlanId(raw?: string | null): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned) return "";
  return PLAN_ALIASES[cleaned] || cleaned;
}

function emptyLockedModules(): Record<SaasModuleId, boolean> {
  const map = {} as Record<SaasModuleId, boolean>;
  for (const id of ALL_SAAS_MODULE_IDS) {
    map[id] = false;
  }
  return map;
}

function emptyLockedSources(source: ModuleEntitlementSource): Record<SaasModuleId, ModuleEntitlementSource> {
  const map = {} as Record<SaasModuleId, ModuleEntitlementSource>;
  for (const id of ALL_SAAS_MODULE_IDS) {
    map[id] = source;
  }
  return map;
}

function zeroQuotas(): PlanQuotas {
  return {
    maxEmployees: 0,
    maxBranches: 0,
    maxMonthlyTransactions: 0,
    storageMb: 0,
  };
}

function parseOptionalDateMs(val: unknown): number | null {
  if (!val) return null;
  if (val instanceof Date) {
    const t = val.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof val === "object" && val !== null && typeof (val as any).toDate === "function") {
    const d = (val as any).toDate();
    return d instanceof Date && Number.isFinite(d.getTime()) ? d.getTime() : null;
  }
  return null;
}

function extractQuotasFromPlan(plan?: Partial<SubscriptionPlanDocument> | null): PlanQuotas {
  return {
    maxEmployees: Math.max(0, Number(plan?.quotas?.maxEmployees ?? plan?.userLimit ?? 10)),
    maxBranches: Math.max(0, Number(plan?.quotas?.maxBranches ?? plan?.maxBranches ?? 1)),
    maxMonthlyTransactions: Math.max(
      0,
      Number(plan?.quotas?.maxMonthlyTransactions ?? plan?.maxTransactions ?? 1000)
    ),
    storageMb: Math.max(0, Number(plan?.quotas?.storageMb ?? plan?.maxStorageMB ?? 1000)),
    moduleLimits: plan?.quotas?.moduleLimits ? { ...plan.quotas.moduleLimits } : undefined,
  };
}

function findPlanDoc(
  planId: string,
  explicitDoc?: SubscriptionPlanDocument | null,
  catalogPlans?: SubscriptionPlanDocument[]
): SubscriptionPlanDocument | null {
  if (explicitDoc) return explicitDoc;
  if (!planId) return null;
  const norm = normalizeCanonicalPlanId(planId);
  if (Array.isArray(catalogPlans) && catalogPlans.length > 0) {
    const match = catalogPlans.find(
      (p) => normalizeCanonicalPlanId(p.id) === norm || normalizeCanonicalPlanId(p.code) === norm
    );
    if (match) return match;
  }
  const fallback = DEFAULT_SUBSCRIPTION_PLANS.find(
    (p) => normalizeCanonicalPlanId(p.id) === norm || normalizeCanonicalPlanId(p.code) === norm
  );
  return fallback || null;
}

const KNOWN_STATUSES = new Set<EffectiveSubscriptionStatus>([
  "ACTIVE",
  "TRIAL",
  "GRACE_PERIOD",
  "PENDING_PAYMENT",
  "PENDING_APPROVAL",
  "SUSPENDED",
  "EXPIRED",
  "INACTIVE",
  "BLOCKED",
]);

/**
 * Computes the single authoritative EffectiveTenantEntitlements for a tenant.
 * Strictly fail-closed on missing, expired, suspended, inactive, or corrupt subscription states.
 */
export function resolveEffectiveEntitlements(
  input: EntitlementResolutionInput
): EffectiveTenantEntitlements {
  const now = input.now || new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const businessId = input.businessId || input.subscriptionDoc?.business_id || input.subscriptionDoc?.businessId || input.businessDoc?.id || null;

  const subDoc = input.subscriptionDoc || null;
  const bizDoc = input.businessDoc || null;
  const bizSub = (bizDoc as any)?.subscription || null;

  // Fail-closed if no subscription record exists at all
  if (!subDoc && !bizSub && !bizDoc?.plan) {
    return {
      businessId,
      status: "INVALID",
      isEntitled: false,
      planId: null,
      planName: "Aucun forfait actif",
      planVersion: 0,
      policyApplied: "IMMEDIATE",
      modules: emptyLockedModules(),
      moduleSources: emptyLockedSources("LOCKED_SUBSCRIPTION"),
      quotas: zeroQuotas(),
      reason: "Aucune donnée d'abonnement valide n'a été trouvée pour cette entreprise.",
      resolvedAt: nowIso,
      activeOverridesCount: 0,
    };
  }

  // 1. Resolve status
  const rawStatus = String(subDoc?.status ?? bizSub?.status ?? "").trim().toUpperCase();
  let status: EffectiveSubscriptionStatus = KNOWN_STATUSES.has(rawStatus as EffectiveSubscriptionStatus)
    ? (rawStatus as EffectiveSubscriptionStatus)
    : rawStatus
    ? "INVALID"
    : bizDoc?.plan
    ? "ACTIVE"
    : "INVALID";

  // 2. Resolve plan ID
  const rawPlanId = subDoc?.plan ?? bizDoc?.plan ?? bizSub?.plan ?? null;
  const planId = normalizeCanonicalPlanId(rawPlanId);

  if (status === "INVALID" || !planId) {
    return {
      businessId,
      status: "INVALID",
      isEntitled: false,
      planId: planId || null,
      planName: planId ? `Forfait ${planId}` : "Forfait invalide",
      planVersion: 0,
      policyApplied: "IMMEDIATE",
      modules: emptyLockedModules(),
      moduleSources: emptyLockedSources("LOCKED_SUBSCRIPTION"),
      quotas: zeroQuotas(),
      reason: !planId
        ? "Abonnement corrompu : aucun identifiant de forfait associé."
        : `Statut d'abonnement non reconnu : "${rawStatus}".`,
      resolvedAt: nowIso,
      activeOverridesCount: 0,
    };
  }

  // 3. Check pending status distinction (only active if tenant already had a DIFFERENT active plan)
  const pendingPlanId = normalizeCanonicalPlanId(subDoc?.pendingPlanId ?? bizSub?.pendingPlanId ?? null);
  const isPendingStatus = status === "PENDING_PAYMENT" || status === "PENDING_APPROVAL";
  const hasDistinctPriorActivePlan = Boolean(isPendingStatus && pendingPlanId && planId && planId !== pendingPlanId);

  // 4. Enforce subscription validity dates (expiration / trial end / grace period)
  if (status === "ACTIVE" || status === "TRIAL" || status === "GRACE_PERIOD") {
    const expiresAtMs =
      status === "TRIAL"
        ? parseOptionalDateMs(subDoc?.trialEndsAt ?? subDoc?.expiresAt ?? subDoc?.endDate ?? bizSub?.endDate)
        : parseOptionalDateMs(subDoc?.expiresAt ?? subDoc?.endDate ?? bizSub?.endDate);
    const graceEndMs = parseOptionalDateMs(subDoc?.gracePeriodEndsAt ?? bizSub?.gracePeriodEndsAt);

    if (expiresAtMs !== null && nowMs > expiresAtMs) {
      if (graceEndMs !== null && nowMs <= graceEndMs) {
        status = "GRACE_PERIOD";
      } else {
        status = "EXPIRED";
      }
    }
  }

  const isEntitled =
    status === "ACTIVE" ||
    status === "TRIAL" ||
    status === "GRACE_PERIOD" ||
    hasDistinctPriorActivePlan;

  const catalogPlan = findPlanDoc(planId, input.planCatalogDoc, input.catalogPlans);
  const planSnapshot = subDoc?.planSnapshot || null;

  // Fail-closed if neither catalog plan nor subscription snapshot/limits exist
  if (!catalogPlan && !planSnapshot && !subDoc?.allowedLimits) {
    return {
      businessId,
      status: "INVALID",
      isEntitled: false,
      planId,
      planName: `Forfait ${planId}`,
      planVersion: 0,
      policyApplied: "IMMEDIATE",
      modules: emptyLockedModules(),
      moduleSources: emptyLockedSources("LOCKED_SUBSCRIPTION"),
      quotas: zeroQuotas(),
      reason: `Forfait "${planId}" introuvable dans le catalogue et sans instantané valide.`,
      resolvedAt: nowIso,
      activeOverridesCount: 0,
    };
  }

  // If subscription is EXPIRED, SUSPENDED, INACTIVE, BLOCKED, or PENDING with no prior active plan -> FAIL-CLOSED!
  if (!isEntitled) {
    const statusMessages: Record<string, string> = {
      EXPIRED: "Votre abonnement a expiré. Renouvelez votre forfait pour restaurer l'accès aux modules.",
      SUSPENDED: "Votre abonnement est suspendu. Contactez l'administration FINOPS pour réactivation.",
      INACTIVE: "Votre abonnement est inactif. Sélectionnez un forfait actif pour continuer.",
      BLOCKED: "Votre compte d'abonnement est bloqué par la plateforme.",
      PENDING_PAYMENT: "Votre abonnement est en attente de confirmation de paiement.",
      PENDING_APPROVAL: "Votre abonnement est en attente d'approbation.",
    };
    return {
      businessId,
      status,
      isEntitled: false,
      planId,
      planName: catalogPlan?.name || planSnapshot?.name || subDoc?.planName || `Forfait ${planId}`,
      planVersion: Number(catalogPlan?.version ?? planSnapshot?.version ?? 1),
      policyApplied: (catalogPlan?.changePolicy || subDoc?.entitlementPolicy || "IMMEDIATE") as PlanChangePolicy,
      modules: emptyLockedModules(),
      moduleSources: emptyLockedSources("LOCKED_SUBSCRIPTION"),
      quotas: zeroQuotas(),
      reason: statusMessages[status] || `Abonnement non actif (${status}).`,
      resolvedAt: nowIso,
      activeOverridesCount: 0,
    };
  }

  // 5. Determine whether to apply LIVE catalog plan (IMMEDIATE) or subscribed snapshot (NEXT_RENEWAL)
  const effectivePolicy: PlanChangePolicy =
    subDoc?.entitlementPolicy === "NEXT_RENEWAL" || catalogPlan?.changePolicy === "NEXT_RENEWAL"
      ? "NEXT_RENEWAL"
      : "IMMEDIATE";

  const useSnapshot =
    effectivePolicy === "NEXT_RENEWAL" &&
    Boolean(planSnapshot && Array.isArray(planSnapshot.featuresEnabled));

  // Base modules from plan (LIVE catalog for IMMEDIATE; snapshot for NEXT_RENEWAL; fallback to snapshot/allowedLimits if catalog archived/missing)
  const rawBaseModules = useSnapshot
    ? planSnapshot.featuresEnabled
    : catalogPlan
    ? catalogPlan.featuresEnabled
    : planSnapshot?.featuresEnabled ?? subDoc?.allowedLimits?.featuresEnabled ?? [];

  const baseModuleSet = new Set<SaasModuleId>(normalizeSaasModuleList(rawBaseModules));
  const baseSource: ModuleEntitlementSource = useSnapshot ? "PLAN_SNAPSHOT" : "PLAN";

  const modules = emptyLockedModules();
  const moduleSources = emptyLockedSources("NOT_IN_PLAN");

  for (const modId of ALL_SAAS_MODULE_IDS) {
    if (baseModuleSet.has(modId)) {
      modules[modId] = true;
      moduleSources[modId] = baseSource;
    } else {
      modules[modId] = false;
      moduleSources[modId] = "NOT_IN_PLAN";
    }
  }

  // 6. Apply purchased add-on modules on tenant subscription
  const addonModules = normalizeSaasModuleList(subDoc?.addonModules);
  for (const modId of addonModules) {
    modules[modId] = true;
    moduleSources[modId] = "ADDON";
  }

  // 7. Compute base quotas from live plan or snapshot
  let quotas: PlanQuotas = useSnapshot
    ? extractQuotasFromPlan(planSnapshot)
    : catalogPlan
    ? extractQuotasFromPlan(catalogPlan)
    : {
        maxEmployees: Number(subDoc?.allowedLimits?.maxEmployees ?? bizDoc?.seats ?? 10),
        maxBranches: Number(subDoc?.allowedLimits?.maxBranches ?? 1),
        maxMonthlyTransactions: Number(subDoc?.allowedLimits?.maxTransactions ?? 1000),
        storageMb: Number(subDoc?.allowedLimits?.storageMb ?? 1000),
      };

  // Preserve custom Super Admin seat override if explicitly set on subscription doc
  if (typeof subDoc?.customUserLimit === "number" && subDoc.customUserLimit > 0) {
    quotas = { ...quotas, maxEmployees: Math.floor(subDoc.customUserLimit) };
  }

  // 8. Apply explicit, traceable, revocable Tenant Commercial Overrides
  let activeOverridesCount = 0;
  const overrides = input.commercialOverrides;
  if (overrides && typeof overrides === "object") {
    if (overrides.modules && typeof overrides.modules === "object") {
      for (const [rawKey, entry] of Object.entries(overrides.modules)) {
        if (!entry || typeof entry !== "object" || typeof entry.enabled !== "boolean") continue;
        const expMs = parseOptionalDateMs(entry.expiresAt);
        if (expMs !== null && nowMs > expMs) {
          // Expired commercial override automatically falls back to plan
          continue;
        }
        const modId = normalizeSaasModuleId(rawKey);
        if (!modId) continue;
        modules[modId] = entry.enabled;
        moduleSources[modId] = entry.enabled ? "OVERRIDE_GRANT" : "OVERRIDE_REVOKE";
        activeOverridesCount++;
      }
    }

    if (overrides.quotas && typeof overrides.quotas === "object") {
      const oq = overrides.quotas;
      if (typeof oq.maxEmployees === "number" && Number.isFinite(oq.maxEmployees) && oq.maxEmployees >= 0) {
        quotas.maxEmployees = Math.floor(oq.maxEmployees);
        activeOverridesCount++;
      }
      if (typeof oq.maxBranches === "number" && Number.isFinite(oq.maxBranches) && oq.maxBranches >= 0) {
        quotas.maxBranches = Math.floor(oq.maxBranches);
        activeOverridesCount++;
      }
      if (
        typeof oq.maxMonthlyTransactions === "number" &&
        Number.isFinite(oq.maxMonthlyTransactions) &&
        oq.maxMonthlyTransactions >= 0
      ) {
        quotas.maxMonthlyTransactions = Math.floor(oq.maxMonthlyTransactions);
        activeOverridesCount++;
      }
      if (typeof oq.storageMb === "number" && Number.isFinite(oq.storageMb) && oq.storageMb >= 0) {
        quotas.storageMb = Math.floor(oq.storageMb);
        activeOverridesCount++;
      }
      if (oq.moduleLimits && typeof oq.moduleLimits === "object") {
        quotas.moduleLimits = { ...(quotas.moduleLimits || {}), ...oq.moduleLimits };
      }
    }
  }

  return {
    businessId,
    status,
    isEntitled: true,
    planId,
    planName: catalogPlan?.name || planSnapshot?.name || subDoc?.planName || `Forfait ${planId}`,
    planVersion: Number(
      useSnapshot
        ? planSnapshot?.version ?? 1
        : catalogPlan?.version ?? planSnapshot?.version ?? 1
    ),
    policyApplied: effectivePolicy,
    modules,
    moduleSources,
    quotas,
    reason: null,
    resolvedAt: nowIso,
    activeOverridesCount,
  };
}

/**
 * Evaluates whether a specific module is accessible under the computed effective entitlements.
 * Always fail-closed when subscription is not entitled or module is disabled.
 */
export function checkModuleEntitlement(
  entitlements: EffectiveTenantEntitlements,
  rawModuleId: string
): ModuleAccessCheckResult {
  const modId = normalizeSaasModuleId(rawModuleId);
  if (!modId) {
    return {
      allowed: false,
      moduleId: null,
      source: "UNKNOWN_MODULE",
      errorCode: "UNKNOWN_MODULE",
      reason: `Module "${rawModuleId}" non reconnu par le moteur d'abonnements FINOPS.`,
    };
  }

  if (!entitlements.isEntitled) {
    return {
      allowed: false,
      moduleId: modId,
      source: "LOCKED_SUBSCRIPTION",
      errorCode: "SUBSCRIPTION_INACTIVE",
      reason: entitlements.reason || `Abonnement inactif (${entitlements.status}).`,
    };
  }

  if (!entitlements.modules[modId]) {
    const source = entitlements.moduleSources[modId] || "NOT_IN_PLAN";
    return {
      allowed: false,
      moduleId: modId,
      source,
      errorCode: "MODULE_NOT_ENTITLED",
      reason:
        source === "OVERRIDE_REVOKE"
          ? `Le module "${modId}" a été désactivé par surcharge commerciale pour votre organisation.`
          : `Le module "${modId}" n'est pas inclus dans votre forfait actuel (${entitlements.planName}).`,
    };
  }

  return {
    allowed: true,
    moduleId: modId,
    source: entitlements.moduleSources[modId] || "PLAN",
  };
}

/**
 * Evaluates whether a NEW write operation respects the tenant's quota.
 * CRITICAL GOVERNANCE RULE: Reducing a plan quota NEVER deletes existing records;
 * it ONLY blocks creation of new records when currentUsage + increment > limit.
 */
export function checkQuotaAllowance(
  entitlements: EffectiveTenantEntitlements,
  quotaKey: QuotaKey,
  currentUsage: number,
  requestedIncrement: number = 1
): QuotaCheckResult {
  const safeUsage = Math.max(0, Number(currentUsage) || 0);
  const safeInc = Math.max(0, Number(requestedIncrement) || 0);

  if (!entitlements.isEntitled) {
    return {
      allowed: false,
      quotaKey,
      limit: 0,
      currentUsage: safeUsage,
      requestedIncrement: safeInc,
      remaining: 0,
      errorCode: "SUBSCRIPTION_INACTIVE",
      reason: entitlements.reason || `Abonnement inactif (${entitlements.status}).`,
    };
  }

  const limit = Math.max(0, Number(entitlements.quotas?.[quotaKey] ?? 0));
  const projected = safeUsage + safeInc;
  const remaining = Math.max(0, limit - safeUsage);

  if (projected > limit) {
    return {
      allowed: false,
      quotaKey,
      limit,
      currentUsage: safeUsage,
      requestedIncrement: safeInc,
      remaining,
      errorCode: "QUOTA_EXCEEDED",
      reason: `Quota "${quotaKey}" dépassé : ${safeUsage} utilisé(s) sur ${limit} autorisé(s) pour le forfait ${entitlements.planName}. Les données existantes sont préservées, mais les nouvelles créations nécessitent un surclassement.`,
    };
  }

  return {
    allowed: true,
    quotaKey,
    limit,
    currentUsage: safeUsage,
    requestedIncrement: safeInc,
    remaining: Math.max(0, limit - projected),
  };
}

/**
 * Produces a complete backward-compatible feature flag dictionary from EffectiveTenantEntitlements,
 * populating canonical camelCase keys AND legacy snake_case/lowercase aliases consistently.
 */
export function buildFeatureMatrixFromEntitlements(
  entitlements: EffectiveTenantEntitlements
): Record<string, boolean> {
  const m = entitlements.modules;
  return {
    attendance: Boolean(m.attendance),
    payroll: Boolean(m.payroll),
    advanced_payroll: Boolean(m.payroll),
    accounting: Boolean(m.accounting),
    ledger: Boolean(m.accounting),
    cashManagement: Boolean(m.cashManagement),
    cash_management: Boolean(m.cashManagement),
    cash: Boolean(m.cashManagement),
    hr: Boolean(m.hr),
    personnel: Boolean(m.hr),
    leave: Boolean(m.hr),
    leaves: Boolean(m.hr),
    planning: Boolean(m.hr),
    bi: Boolean(m.bi),
    reports: Boolean(m.bi),
    aiCfo: Boolean(m.aiCfo),
    aicfo: Boolean(m.aiCfo),
    ai_cfo: Boolean(m.aiCfo),
    multiBranch: Boolean(m.multiBranch),
    multi_branch: Boolean(m.multiBranch),
    commissionEngine: Boolean(m.commissionEngine),
    commission_engine: Boolean(m.commissionEngine),
    crm: Boolean(m.commissionEngine),
    pos: Boolean(m.commissionEngine),
    performance: Boolean(m.commissionEngine),
    auditVault: Boolean(m.auditVault),
    audit_vault: Boolean(m.auditVault),
    forensic_hash_verifier: Boolean(m.auditVault),
    customSla: Boolean(m.customSla),
    custom_sla: Boolean(m.customSla),
    dedicatedSupport: Boolean(m.customSla),
    disasterRecovery: Boolean(m.disasterRecovery),
    disaster_recovery: Boolean(m.disasterRecovery),
  };
}

/**
 * Builds a complete boolean feature flag map directly from a plan's featuresEnabled array.
 */
export function buildFeatureFlagsFromPlanModules(featuresEnabled: string[]): Record<string, boolean> {
  const canonicalSet = new Set(normalizeSaasModuleList(featuresEnabled));
  const fakeEntitlements: EffectiveTenantEntitlements = {
    businessId: null,
    status: "ACTIVE",
    isEntitled: true,
    planId: null,
    planName: "",
    planVersion: 1,
    policyApplied: "IMMEDIATE",
    modules: {
      attendance: canonicalSet.has("attendance"),
      payroll: canonicalSet.has("payroll"),
      accounting: canonicalSet.has("accounting"),
      cashManagement: canonicalSet.has("cashManagement"),
      hr: canonicalSet.has("hr"),
      bi: canonicalSet.has("bi"),
      aiCfo: canonicalSet.has("aiCfo"),
      multiBranch: canonicalSet.has("multiBranch"),
      commissionEngine: canonicalSet.has("commissionEngine"),
      auditVault: canonicalSet.has("auditVault"),
      customSla: canonicalSet.has("customSla"),
      disasterRecovery: canonicalSet.has("disasterRecovery"),
    },
    moduleSources: emptyLockedSources("PLAN"),
    quotas: zeroQuotas(),
    reason: null,
    resolvedAt: new Date().toISOString(),
    activeOverridesCount: 0,
  };
  return buildFeatureMatrixFromEntitlements(fakeEntitlements);
}

/**
 * Computes displayed commercial price for a given billing cycle and currency,
 * respecting explicit per-cycle prices or commercial discount percentages configured by SUPER_ADMIN.
 */
export function computePlanCyclePrice(
  plan: SubscriptionPlanDocument,
  cycle: BillingCycleType,
  currency: "USD" | "HTG"
): {
  totalAmount: number;
  monthlyEquivalent: number;
  discountPct: number;
} {
  const monthlyBase =
    currency === "USD"
      ? Number(plan.pricing?.monthlyUsd ?? plan.priceUsd ?? plan.price ?? 0)
      : Number(plan.pricing?.monthlyHtg ?? plan.priceHtg ?? Math.round((plan.priceUsd ?? plan.price ?? 0) * 131));

  if (cycle === "MONTHLY") {
    return {
      totalAmount: monthlyBase,
      monthlyEquivalent: monthlyBase,
      discountPct: 0,
    };
  }

  if (cycle === "QUARTERLY") {
    const discountPct = Number(plan.pricing?.quarterlyDiscountPct ?? 5);
    const explicit = currency === "USD" ? plan.pricing?.quarterlyUsd : plan.pricing?.quarterlyHtg;
    const total =
      typeof explicit === "number" && Number.isFinite(explicit)
        ? explicit
        : Math.round(monthlyBase * 3 * (1 - discountPct / 100));
    return {
      totalAmount: total,
      monthlyEquivalent: Math.round((total / 3) * 100) / 100,
      discountPct,
    };
  }

  // ANNUAL
  const discountPct = Number(plan.pricing?.annualDiscountPct ?? 15);
  const explicit = currency === "USD" ? plan.pricing?.annualUsd : plan.pricing?.annualHtg;
  const total =
    typeof explicit === "number" && Number.isFinite(explicit)
      ? explicit
      : Math.round(monthlyBase * 12 * (1 - discountPct / 100));
  return {
    totalAmount: total,
    monthlyEquivalent: Math.round((total / 12) * 100) / 100,
    discountPct,
  };
}
