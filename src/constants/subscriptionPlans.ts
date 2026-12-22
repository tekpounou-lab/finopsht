/**
 * Pure canonical subscription plan definitions shared between backend routes and client repository.
 */

export type PaymentGatewayType = "stripe" | "moncash" | "natcash" | "bank_transfer";

export type PlanChangePolicy = "IMMEDIATE" | "NEXT_RENEWAL";

export type BillingCycleType = "MONTHLY" | "QUARTERLY" | "ANNUAL";

export interface PlanQuotas {
  maxEmployees: number;
  maxBranches: number;
  maxMonthlyTransactions: number;
  storageMb: number;
  moduleLimits?: Record<string, number>;
}

export interface PlanPricingConfig {
  monthlyUsd: number;
  monthlyHtg: number;
  quarterlyUsd?: number;
  quarterlyHtg?: number;
  annualUsd?: number;
  annualHtg?: number;
  quarterlyDiscountPct?: number;
  annualDiscountPct?: number;
}

export interface PlanAddonDefinition {
  id: string;
  name: string;
  description?: string;
  priceUsd: number;
  priceHtg: number;
  moduleId?: string;
}

export interface TenantModuleOverrideEntry {
  enabled: boolean;
  reason?: string;
  grantedByUid: string;
  grantedByEmail: string;
  grantedAt: string;
  expiresAt?: string | null;
}

export interface TenantCommercialOverrides {
  businessId: string;
  modules: Record<string, TenantModuleOverrideEntry>;
  quotas?: Partial<PlanQuotas>;
  updatedAt: string;
  updatedByUid?: string;
  updatedByEmail?: string;
}

export interface PlanCommercialAuditEntry {
  id: string;
  entityType: "PLAN" | "TENANT_OVERRIDE";
  entityId: string;
  action:
    | "PLAN_CREATED"
    | "PLAN_UPDATED"
    | "PLAN_DEACTIVATED"
    | "PLAN_ARCHIVED"
    | "PLAN_PUBLISHED"
    | "OVERRIDE_UPDATED"
    | "OVERRIDE_REVOKED";
  changePolicy?: PlanChangePolicy;
  actorUid: string;
  actorEmail: string;
  actorName?: string;
  timestamp: string;
  summary: string;
  beforeValues: Record<string, any> | null;
  afterValues: Record<string, any> | null;
}

export interface SubscriptionPlanDocument {
  id: string;
  code: string;
  name: string;
  price: number;
  currency: string;
  priceUsd: number;
  priceHtg: number;
  extraUserPriceUsd?: number;
  extraUserPriceHtg?: number;
  billingCycle: BillingCycleType;
  userLimit: number;
  maxBranches?: number;
  maxTransactions: number;
  maxStorageMB?: number;
  description: string;
  featuresEnabled: string[];
  status: "ACTIVE" | "INACTIVE" | "ARCHIVED";
  isPublished?: boolean;
  isPopular?: boolean;
  badgeText?: string;
  trialDays?: number;

  // Gate 22 Commercial Governance Fields (100% backward-compatible)
  version?: number;
  changePolicy?: PlanChangePolicy;
  pricing?: PlanPricingConfig;
  quotas?: PlanQuotas;
  addons?: PlanAddonDefinition[];
  archivedAt?: string | null;
  lastModifiedBy?: {
    uid: string;
    email: string;
    name?: string;
  };

  supportedGateways?: PaymentGatewayType[];
  stripePriceId?: string;
  stripeProductId?: string;
  moncashServiceId?: string;
  moncashMerchantCode?: string;
  natcashServiceId?: string;
  natcashMerchantCode?: string;

  createdAt?: any;
  updatedAt?: any;
}

export const DEFAULT_SUBSCRIPTION_PLANS: SubscriptionPlanDocument[] = [
  {
    id: "STARTER",
    code: "STARTER",
    name: "Starter Plan",
    price: 49,
    currency: "USD",
    priceUsd: 49,
    priceHtg: 6400,
    extraUserPriceUsd: 5,
    extraUserPriceHtg: 650,
    billingCycle: "MONTHLY",
    userLimit: 10,
    maxBranches: 1,
    maxTransactions: 1000,
    maxStorageMB: 1000,
    description: "Idéal pour les TPE et startups débutant avec la paie et le pointage QR.",
    featuresEnabled: ["attendance", "payroll", "hr"],
    status: "ACTIVE",
    isPublished: true,
    version: 1,
    changePolicy: "IMMEDIATE",
    pricing: {
      monthlyUsd: 49,
      monthlyHtg: 6400,
      quarterlyDiscountPct: 5,
      annualDiscountPct: 15,
      quarterlyUsd: Math.round(49 * 3 * 0.95),
      quarterlyHtg: Math.round(6400 * 3 * 0.95),
      annualUsd: Math.round(49 * 12 * 0.85),
      annualHtg: Math.round(6400 * 12 * 0.85),
    },
    quotas: {
      maxEmployees: 10,
      maxBranches: 1,
      maxMonthlyTransactions: 1000,
      storageMb: 1000,
    },
    supportedGateways: ["stripe", "moncash", "natcash", "bank_transfer"],
    stripePriceId: "price_starter_usd_49",
    stripeProductId: "prod_finops_starter",
    moncashServiceId: "MC_STARTER_6400HTG",
    moncashMerchantCode: "FINOPS_MC_01",
    natcashServiceId: "NC_STARTER_6400HTG",
    natcashMerchantCode: "FINOPS_NC_01"
  },
  {
    id: "PROFESSIONAL",
    code: "PROFESSIONAL",
    name: "Professional Plan",
    price: 149,
    currency: "USD",
    priceUsd: 149,
    priceHtg: 19500,
    extraUserPriceUsd: 4,
    extraUserPriceHtg: 520,
    billingCycle: "MONTHLY",
    userLimit: 50,
    maxBranches: 3,
    maxTransactions: 5000,
    maxStorageMB: 5000,
    description: "Pour les PME en croissance : paie avancée, congés, comptabilité double-entrée et reporting.",
    featuresEnabled: ["attendance", "payroll", "hr", "accounting", "cashManagement", "bi"],
    status: "ACTIVE",
    isPublished: true,
    isPopular: true,
    badgeText: "Plus Populaire",
    version: 1,
    changePolicy: "IMMEDIATE",
    pricing: {
      monthlyUsd: 149,
      monthlyHtg: 19500,
      quarterlyDiscountPct: 5,
      annualDiscountPct: 15,
      quarterlyUsd: Math.round(149 * 3 * 0.95),
      quarterlyHtg: Math.round(19500 * 3 * 0.95),
      annualUsd: Math.round(149 * 12 * 0.85),
      annualHtg: Math.round(19500 * 12 * 0.85),
    },
    quotas: {
      maxEmployees: 50,
      maxBranches: 3,
      maxMonthlyTransactions: 5000,
      storageMb: 5000,
    },
    supportedGateways: ["stripe", "moncash", "natcash", "bank_transfer"],
    stripePriceId: "price_pro_usd_149",
    stripeProductId: "prod_finops_pro",
    moncashServiceId: "MC_PRO_19500HTG",
    moncashMerchantCode: "FINOPS_MC_01",
    natcashServiceId: "NC_PRO_19500HTG",
    natcashMerchantCode: "FINOPS_NC_01"
  },
  {
    id: "BUSINESS",
    code: "BUSINESS",
    name: "Business Plan",
    price: 349,
    currency: "USD",
    priceUsd: 349,
    priceHtg: 45700,
    extraUserPriceUsd: 3,
    extraUserPriceHtg: 390,
    billingCycle: "MONTHLY",
    userLimit: 150,
    maxBranches: 10,
    maxTransactions: 20000,
    maxStorageMB: 25000,
    description: "Pour entreprises multi-départements avec assistant IA CFO et gestion multi-succursales.",
    featuresEnabled: ["attendance", "payroll", "hr", "accounting", "cashManagement", "bi", "aiCfo", "multiBranch", "commissionEngine"],
    status: "ACTIVE",
    isPublished: true,
    version: 1,
    changePolicy: "IMMEDIATE",
    pricing: {
      monthlyUsd: 349,
      monthlyHtg: 45700,
      quarterlyDiscountPct: 5,
      annualDiscountPct: 15,
      quarterlyUsd: Math.round(349 * 3 * 0.95),
      quarterlyHtg: Math.round(45700 * 3 * 0.95),
      annualUsd: Math.round(349 * 12 * 0.85),
      annualHtg: Math.round(45700 * 12 * 0.85),
    },
    quotas: {
      maxEmployees: 150,
      maxBranches: 10,
      maxMonthlyTransactions: 20000,
      storageMb: 25000,
    },
    supportedGateways: ["stripe", "moncash", "natcash", "bank_transfer"],
    stripePriceId: "price_business_usd_349",
    stripeProductId: "prod_finops_business",
    moncashServiceId: "MC_BIZ_45700HTG",
    moncashMerchantCode: "FINOPS_MC_01",
    natcashServiceId: "NC_BIZ_45700HTG",
    natcashMerchantCode: "FINOPS_NC_01"
  },
  {
    id: "ENTERPRISE",
    code: "ENTERPRISE",
    name: "Enterprise Plan",
    price: 999,
    currency: "USD",
    priceUsd: 999,
    priceHtg: 130800,
    extraUserPriceUsd: 2,
    extraUserPriceHtg: 260,
    billingCycle: "MONTHLY",
    userLimit: 1000,
    maxBranches: 50,
    maxTransactions: 100000,
    maxStorageMB: 100000,
    description: "Grands comptes : isolation multi-tenant stricte, coffre-fort forensique SHA-256 et SLA dédié.",
    featuresEnabled: ["attendance", "payroll", "hr", "accounting", "cashManagement", "bi", "aiCfo", "multiBranch", "auditVault", "customSla", "commissionEngine", "disasterRecovery"],
    status: "ACTIVE",
    isPublished: true,
    badgeText: "Haute Disponibilité",
    version: 1,
    changePolicy: "IMMEDIATE",
    pricing: {
      monthlyUsd: 999,
      monthlyHtg: 130800,
      quarterlyDiscountPct: 5,
      annualDiscountPct: 15,
      quarterlyUsd: Math.round(999 * 3 * 0.95),
      quarterlyHtg: Math.round(130800 * 3 * 0.95),
      annualUsd: Math.round(999 * 12 * 0.85),
      annualHtg: Math.round(130800 * 12 * 0.85),
    },
    quotas: {
      maxEmployees: 1000,
      maxBranches: 50,
      maxMonthlyTransactions: 100000,
      storageMb: 100000,
    },
    supportedGateways: ["stripe", "moncash", "natcash", "bank_transfer"],
    stripePriceId: "price_enterprise_usd_999",
    stripeProductId: "prod_finops_enterprise",
    moncashServiceId: "MC_ENT_130800HTG",
    moncashMerchantCode: "FINOPS_MC_01",
    natcashServiceId: "NC_ENT_130800HTG",
    natcashMerchantCode: "FINOPS_NC_01"
  },
  {
    id: "CUSTOM",
    code: "CUSTOM",
    name: "Custom Corporate Plan",
    price: 2499,
    currency: "USD",
    priceUsd: 2499,
    priceHtg: 327000,
    extraUserPriceUsd: 1.5,
    extraUserPriceHtg: 195,
    billingCycle: "MONTHLY",
    userLimit: 10000,
    maxBranches: 200,
    maxTransactions: 500000,
    maxStorageMB: 500000,
    description: "Sur-mesure pour groupes industriels avec passerelles de paiement personnalisées et intégrations ERP.",
    featuresEnabled: ["attendance", "payroll", "hr", "accounting", "cashManagement", "bi", "aiCfo", "multiBranch", "auditVault", "customSla", "commissionEngine", "disasterRecovery"],
    status: "ACTIVE",
    isPublished: true,
    version: 1,
    changePolicy: "NEXT_RENEWAL",
    pricing: {
      monthlyUsd: 2499,
      monthlyHtg: 327000,
      quarterlyDiscountPct: 5,
      annualDiscountPct: 15,
      quarterlyUsd: Math.round(2499 * 3 * 0.95),
      quarterlyHtg: Math.round(327000 * 3 * 0.95),
      annualUsd: Math.round(2499 * 12 * 0.85),
      annualHtg: Math.round(327000 * 12 * 0.85),
    },
    quotas: {
      maxEmployees: 10000,
      maxBranches: 200,
      maxMonthlyTransactions: 500000,
      storageMb: 500000,
    },
    supportedGateways: ["stripe", "moncash", "natcash", "bank_transfer"],
    stripePriceId: "price_custom_usd_2499",
    stripeProductId: "prod_finops_custom",
    moncashServiceId: "MC_CUSTOM_327000HTG",
    moncashMerchantCode: "FINOPS_MC_01",
    natcashServiceId: "NC_CUSTOM_327000HTG",
    natcashMerchantCode: "FINOPS_NC_01"
  },
  {
    id: "TRIAL",
    code: "TRIAL",
    name: "Evaluation Trial (30 jours)",
    price: 0,
    currency: "USD",
    priceUsd: 0,
    priceHtg: 0,
    extraUserPriceUsd: 0,
    extraUserPriceHtg: 0,
    billingCycle: "MONTHLY",
    userLimit: 10,
    maxBranches: 1,
    maxTransactions: 500,
    maxStorageMB: 500,
    trialDays: 30,
    description: "Période d'évaluation complète sans engagement avec passerelles de test.",
    featuresEnabled: ["attendance", "payroll", "accounting", "cashManagement", "hr", "bi", "aiCfo"],
    status: "ACTIVE",
    isPublished: true,
    version: 1,
    changePolicy: "IMMEDIATE",
    pricing: {
      monthlyUsd: 0,
      monthlyHtg: 0,
      quarterlyUsd: 0,
      quarterlyHtg: 0,
      annualUsd: 0,
      annualHtg: 0,
      quarterlyDiscountPct: 0,
      annualDiscountPct: 0,
    },
    quotas: {
      maxEmployees: 10,
      maxBranches: 1,
      maxMonthlyTransactions: 500,
      storageMb: 500,
    },
    supportedGateways: ["stripe", "moncash", "natcash"]
  }
];
