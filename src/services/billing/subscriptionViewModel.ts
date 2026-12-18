import {
  DEFAULT_SUBSCRIPTION_PLANS,
  SubscriptionPlanDocument,
} from "../../constants/subscriptionPlans";

export type NormalizedSubscriptionStatus =
  | "ACTIVE"
  | "TRIAL"
  | "PENDING_PAYMENT"
  | "PENDING_APPROVAL"
  | "GRACE_PERIOD"
  | "SUSPENDED"
  | "EXPIRED"
  | "UNKNOWN";

export interface SubscriptionSourceInput {
  subscriptionDoc?: Record<string, any> | null;
  businessDoc?: Record<string, any> | null;
  businessSettings?: Record<string, any> | null;
  plans?: SubscriptionPlanDocument[];
}

export interface ResolvedPlanSummary {
  code: string;
  rawCode: string;
  name: string;
  priceUsd: number | null;
  priceHtg: number | null;
  currency: string;
  userLimit: number | null;
  billingCycle: string;
  featuresEnabled: string[];
  isFree: boolean;
  foundInCatalog: boolean;
}

export interface ResolvedSubscriptionViewModel {
  status: NormalizedSubscriptionStatus;
  isConsistent: boolean;
  inconsistencyReason: string | null;
  hasActiveEntitlement: boolean;
  activePlan: ResolvedPlanSummary | null;
  pendingPlan: ResolvedPlanSummary | null;
  /** True only when there is an active plan AND a separate plan requested in pending state */
  hasDistinctPendingChange: boolean;
  /** Card header text: NEVER "ABONNEMENT ACTIF" when status is PENDING_PAYMENT / PENDING_APPROVAL / UNKNOWN / SUSPENDED / EXPIRED */
  cardHeading: string;
  /** Top badge text summarizing authoritative state */
  statusBadgeLabel: string;
  /** Seat limit from active entitlement (never fabricated when missing) */
  effectiveSeatLimit: number | null;
  /** Canonical set of enabled feature keys granted by the ACTIVE plan (never from unpaid pending plan) */
  grantedFeatures: Set<string>;
}

const VALID_STATUSES = new Set<NormalizedSubscriptionStatus>([
  "ACTIVE",
  "TRIAL",
  "PENDING_PAYMENT",
  "PENDING_APPROVAL",
  "GRACE_PERIOD",
  "SUSPENDED",
  "EXPIRED",
]);

const PLAN_ALIAS_MAP: Record<string, string> = {
  PRO: "PROFESSIONAL",
  PROF: "PROFESSIONAL",
  PROFESSIONAL: "PROFESSIONAL",
  STARTER: "STARTER",
  FREE: "FREE",
  TRIAL: "TRIAL",
  BUSINESS: "BUSINESS",
  ENTERPRISE: "ENTERPRISE",
  CUSTOM: "CUSTOM",
};

const FEATURE_KEY_ALIASES: Record<string, string> = {
  payroll: "payroll",
  attendance: "attendance",
  hr: "hr",
  accounting: "accounting",
  bi: "bi",
  inventory: "inventory",
  ai_cfo: "aiCfo",
  aicfo: "aiCfo",
  api_access: "apiAccess",
  apiaccess: "apiAccess",
  multi_branch: "multiBranch",
  multibranch: "multiBranch",
  commission_engine: "commissionEngine",
  commissionengine: "commissionEngine",
  white_label: "whiteLabel",
  whitelabel: "whiteLabel",
  audit_vault: "auditVault",
  auditvault: "auditVault",
  disaster_recovery: "disasterRecovery",
  disasterrecovery: "disasterRecovery",
};

export function normalizePlanCode(raw?: string | null): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned) return "";
  return PLAN_ALIAS_MAP[cleaned] || cleaned;
}

export function normalizeFeatureKey(raw?: string | null): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim();
  if (!cleaned) return "";
  return FEATURE_KEY_ALIASES[cleaned.toLowerCase()] || cleaned;
}

function findPlanInCatalog(
  planCode: string,
  plans: SubscriptionPlanDocument[]
): SubscriptionPlanDocument | null {
  const normalized = normalizePlanCode(planCode);
  if (!normalized) return null;

  const catalog = plans.length > 0 ? plans : DEFAULT_SUBSCRIPTION_PLANS;
  const direct = catalog.find(
    (p) =>
      normalizePlanCode(p.id) === normalized ||
      normalizePlanCode(p.code) === normalized
  );
  if (direct) return direct;

  // Fallback to default catalog only if a custom catalog omitted a canonical plan
  const fallback = DEFAULT_SUBSCRIPTION_PLANS.find(
    (p) =>
      normalizePlanCode(p.id) === normalized ||
      normalizePlanCode(p.code) === normalized
  );
  return fallback || null;
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  return null;
}

function buildPlanSummary(
  rawCode: string,
  plans: SubscriptionPlanDocument[],
  overrides?: {
    name?: string | null;
    priceUsd?: unknown;
    priceHtg?: unknown;
    currency?: string | null;
    userLimit?: unknown;
    billingCycle?: string | null;
    featuresEnabled?: string[] | null;
  }
): ResolvedPlanSummary | null {
  const normalizedCode = normalizePlanCode(rawCode);
  if (!normalizedCode) return null;

  const catalogPlan = findPlanInCatalog(normalizedCode, plans);
  const priceUsd =
    toFiniteNumber(overrides?.priceUsd) ??
    toFiniteNumber(catalogPlan?.priceUsd) ??
    toFiniteNumber(catalogPlan?.price);
  const priceHtg =
    toFiniteNumber(overrides?.priceHtg) ??
    toFiniteNumber(catalogPlan?.priceHtg);
  const userLimit =
    toFiniteNumber(overrides?.userLimit) ??
    toFiniteNumber(catalogPlan?.userLimit);
  const featuresEnabled =
    Array.isArray(overrides?.featuresEnabled) && overrides.featuresEnabled.length > 0
      ? overrides.featuresEnabled
      : Array.isArray(catalogPlan?.featuresEnabled)
      ? catalogPlan.featuresEnabled
      : [];

  return {
    code: normalizedCode,
    rawCode: rawCode.trim().toUpperCase(),
    name: overrides?.name || catalogPlan?.name || `Forfait ${normalizedCode}`,
    priceUsd,
    priceHtg,
    currency: String(overrides?.currency || catalogPlan?.currency || "USD").toUpperCase(),
    userLimit,
    billingCycle: String(overrides?.billingCycle || catalogPlan?.billingCycle || "MONTHLY").toUpperCase(),
    featuresEnabled,
    isFree: priceUsd !== null && priceUsd <= 0,
    foundInCatalog: Boolean(catalogPlan),
  };
}

/**
 * Pure Single Source of Truth resolver for subscription display and module entitlements.
 * Enforces strict separation between ACTIVE plan and PENDING_PAYMENT / PENDING_APPROVAL requested plan,
 * and fails closed on missing or contradictory subscription data.
 */
export function resolveSubscriptionViewModel(
  input: SubscriptionSourceInput
): ResolvedSubscriptionViewModel {
  const subDoc = input.subscriptionDoc || null;
  const bizDoc = input.businessDoc || null;
  const settings = input.businessSettings || null;
  const plans = input.plans || [];

  const bizSub = (bizDoc as any)?.subscription || null;
  const settingsSub = (settings as any)?.subscription || null;

  const hasAnySource = Boolean(subDoc || bizDoc || settingsSub);
  if (!hasAnySource) {
    return {
      status: "UNKNOWN",
      isConsistent: false,
      inconsistencyReason: "Aucune donnée d'abonnement disponible.",
      hasActiveEntitlement: false,
      activePlan: null,
      pendingPlan: null,
      hasDistinctPendingChange: false,
      cardHeading: "Abonnement Non Synchronisé",
      statusBadgeLabel: "Abonnement indisponible",
      effectiveSeatLimit: null,
      grantedFeatures: new Set<string>(),
    };
  }

  // Authoritative status priority: subscriptions/{id} > businesses.subscription > business_settings.subscription
  const rawStatusCandidate =
    subDoc?.status ?? bizSub?.status ?? settingsSub?.status ?? null;
  const normalizedRawStatus =
    typeof rawStatusCandidate === "string"
      ? rawStatusCandidate.trim().toUpperCase()
      : "";

  const status: NormalizedSubscriptionStatus = VALID_STATUSES.has(
    normalizedRawStatus as NormalizedSubscriptionStatus
  )
    ? (normalizedRawStatus as NormalizedSubscriptionStatus)
    : "UNKNOWN";

  // Extract plan codes from sources
  const rawActivePlanCandidate =
    subDoc?.plan ?? bizDoc?.plan ?? bizSub?.plan ?? settingsSub?.plan ?? null;
  const rawPendingPlanCandidate =
    subDoc?.pendingPlanId ??
    bizSub?.pendingPlanId ??
    settingsSub?.pendingPlanId ??
    null;

  const activeCode = normalizePlanCode(rawActivePlanCandidate);
  const pendingCode = normalizePlanCode(rawPendingPlanCandidate);

  // Detect contradictory / corrupted states (fail-closed)
  if (status === "UNKNOWN") {
    return {
      status: "UNKNOWN",
      isConsistent: false,
      inconsistencyReason: normalizedRawStatus
        ? `Statut d'abonnement invalide ou non reconnu : "${normalizedRawStatus}".`
        : "Statut d'abonnement absent.",
      hasActiveEntitlement: false,
      activePlan: null,
      pendingPlan: null,
      hasDistinctPendingChange: false,
      cardHeading: "Abonnement Non Synchronisé",
      statusBadgeLabel: "Statut incohérent — Vérification requise",
      effectiveSeatLimit: null,
      grantedFeatures: new Set<string>(),
    };
  }

  // Contradiction check: ACTIVE/TRIAL without any plan code -> fail-closed
  if ((status === "ACTIVE" || status === "TRIAL" || status === "GRACE_PERIOD") && !activeCode) {
    return {
      status: "UNKNOWN",
      isConsistent: false,
      inconsistencyReason: `Statut "${status}" déclaré sans forfait associé.`,
      hasActiveEntitlement: false,
      activePlan: null,
      pendingPlan: null,
      hasDistinctPendingChange: false,
      cardHeading: "Abonnement Non Synchronisé",
      statusBadgeLabel: "Données d'abonnement incomplètes",
      effectiveSeatLimit: null,
      grantedFeatures: new Set<string>(),
    };
  }

  // Contradiction check: PENDING_PAYMENT/PENDING_APPROVAL with neither pendingPlanId nor plan -> fail-closed
  const isPendingStatus = status === "PENDING_PAYMENT" || status === "PENDING_APPROVAL";
  if (isPendingStatus && !pendingCode && !activeCode) {
    return {
      status: "UNKNOWN",
      isConsistent: false,
      inconsistencyReason: `Statut "${status}" sans forfait demandé ni forfait actif.`,
      hasActiveEntitlement: false,
      activePlan: null,
      pendingPlan: null,
      hasDistinctPendingChange: false,
      cardHeading: "Abonnement Non Synchronisé",
      statusBadgeLabel: "Demande d'abonnement incomplète",
      effectiveSeatLimit: null,
      grantedFeatures: new Set<string>(),
    };
  }

  // Contradiction check: cross-source plan mismatch when both subscriptions and businesses declare ACTIVE different plans
  const subDocStatus = typeof subDoc?.status === "string" ? subDoc.status.trim().toUpperCase() : "";
  const bizSubStatus = typeof bizSub?.status === "string" ? bizSub.status.trim().toUpperCase() : "";
  const subDocPlanNorm = normalizePlanCode(subDoc?.plan);
  const bizDocPlanNorm = normalizePlanCode(bizDoc?.plan || bizSub?.plan);
  if (
    subDoc &&
    bizDoc &&
    subDocStatus === "ACTIVE" &&
    bizSubStatus === "ACTIVE" &&
    subDocPlanNorm &&
    bizDocPlanNorm &&
    subDocPlanNorm !== bizDocPlanNorm
  ) {
    return {
      status: "UNKNOWN",
      isConsistent: false,
      inconsistencyReason: `Incohérence entre la souscription (${subDocPlanNorm}) et le profil entreprise (${bizDocPlanNorm}).`,
      hasActiveEntitlement: false,
      activePlan: null,
      pendingPlan: null,
      hasDistinctPendingChange: false,
      cardHeading: "Abonnement Non Synchronisé",
      statusBadgeLabel: "Incohérence de forfait détectée",
      effectiveSeatLimit: null,
      grantedFeatures: new Set<string>(),
    };
  }

  // Resolve pending plan when status is PENDING_PAYMENT or PENDING_APPROVAL
  const effectivePendingCode = isPendingStatus ? pendingCode || activeCode : "";
  const pendingPlan = effectivePendingCode
    ? buildPlanSummary(
        rawPendingPlanCandidate || rawActivePlanCandidate || effectivePendingCode,
        plans,
        {
          name: subDoc?.pendingPlanName ?? bizSub?.pendingPlanName ?? null,
          priceUsd: subDoc?.pendingPriceUsd ?? bizSub?.pendingPriceUsd,
          priceHtg: subDoc?.pendingPriceHtg ?? bizSub?.pendingPriceHtg,
          currency: subDoc?.currency ?? bizSub?.currency ?? null,
          billingCycle: subDoc?.billingCycle ?? bizSub?.billingCycle ?? null,
        }
      )
    : null;

  // Determine whether the tenant currently has a genuinely active entitlement.
  // - If ACTIVE / TRIAL / GRACE_PERIOD -> activePlan is activeCode.
  // - If PENDING_PAYMENT / PENDING_APPROVAL -> activePlan exists ONLY when activeCode is distinct from effectivePendingCode
  //   (e.g. PRO currently active while STARTER is pending payment). If activeCode === effectivePendingCode, the requested
  //   paid plan is NOT yet active!
  const hasDistinctPendingChange = Boolean(
    isPendingStatus && activeCode && effectivePendingCode && activeCode !== effectivePendingCode
  );
  const hasActiveEntitlement =
    status === "ACTIVE" ||
    status === "TRIAL" ||
    status === "GRACE_PERIOD" ||
    hasDistinctPendingChange;

  const activePlan = hasActiveEntitlement
    ? buildPlanSummary(rawActivePlanCandidate || activeCode, plans, {
        // Only trust allowedLimits.maxEmployees / featuresEnabled if they belong to the active plan
        // (and NOT a stale fallback when plan was upgraded/changed)
        userLimit:
          status === "ACTIVE" || status === "TRIAL"
            ? subDoc?.allowedLimits?.maxEmployees ?? bizSub?.userLimit ?? settingsSub?.userLimit
            : undefined,
        featuresEnabled:
          status === "ACTIVE" || status === "TRIAL"
            ? subDoc?.allowedLimits?.featuresEnabled
            : undefined,
        currency: subDoc?.currency ?? bizSub?.currency ?? null,
        billingCycle: subDoc?.billingCycle ?? bizSub?.billingCycle ?? null,
      })
    : null;

  // Compute granted features strictly from the ACTIVE plan (never from an unpaid pending plan)
  const grantedFeatures = new Set<string>();
  if (hasActiveEntitlement && activePlan) {
    for (const f of activePlan.featuresEnabled) {
      const norm = normalizeFeatureKey(f);
      if (norm) grantedFeatures.add(norm);
    }

    // Apply explicit Super Admin boolean overrides from businessSettings.featureFlags when present
    const rawOverrides = settings?.featureFlags;
    if (rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides)) {
      for (const [key, val] of Object.entries(rawOverrides)) {
        const normKey = normalizeFeatureKey(key);
        if (!normKey) continue;
        if (val === true) {
          grantedFeatures.add(normKey);
        } else if (val === false) {
          grantedFeatures.delete(normKey);
        }
      }
    }
  }

  // Card heading & badge label (NEVER show "Abonnement Actif" if status is PENDING_PAYMENT / PENDING_APPROVAL / SUSPENDED / EXPIRED)
  let cardHeading = "Abonnement Actif";
  let statusBadgeLabel = activePlan
    ? `Plan ${activePlan.code} (${status})`
    : `Statut ${status}`;

  if (status === "PENDING_PAYMENT") {
    cardHeading = hasDistinctPendingChange
      ? "Changement en Attente de Paiement"
      : "Abonnement en Attente de Paiement";
    statusBadgeLabel = `Plan ${pendingPlan?.code || effectivePendingCode} — En attente de paiement`;
  } else if (status === "PENDING_APPROVAL") {
    cardHeading = hasDistinctPendingChange
      ? "Changement en Attente d'Approbation"
      : "Abonnement en Attente d'Approbation";
    statusBadgeLabel = `Plan ${pendingPlan?.code || effectivePendingCode} — En attente d'approbation`;
  } else if (status === "SUSPENDED") {
    cardHeading = "Abonnement Suspendu";
    statusBadgeLabel = `Plan ${activeCode || "N/A"} — Suspendu`;
  } else if (status === "EXPIRED") {
    cardHeading = "Abonnement Expiré";
    statusBadgeLabel = `Plan ${activeCode || "N/A"} — Expiré`;
  } else if (status === "TRIAL") {
    cardHeading = "Période d'Essai Active";
    statusBadgeLabel = `Plan ${activePlan?.code || activeCode} (TRIAL)`;
  }

  return {
    status,
    isConsistent: true,
    inconsistencyReason: null,
    hasActiveEntitlement,
    activePlan,
    pendingPlan,
    hasDistinctPendingChange,
    cardHeading,
    statusBadgeLabel,
    effectiveSeatLimit: activePlan?.userLimit ?? null,
    grantedFeatures,
  };
}

/**
 * Checks whether a catalog module is granted by the resolved active subscription.
 * Always fails closed when no active entitlement exists.
 */
export function isModuleIncludedInSubscription(
  viewModel: ResolvedSubscriptionViewModel,
  moduleId: string
): boolean {
  if (!viewModel.isConsistent || !viewModel.hasActiveEntitlement) {
    return false;
  }
  const canonicalKey = normalizeFeatureKey(moduleId);
  if (!canonicalKey) return false;
  return viewModel.grantedFeatures.has(canonicalKey);
}
