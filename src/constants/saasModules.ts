/**
 * Canonical SaaS Module Catalog — Single Source of Truth across:
 * - SUPER_ADMIN Plan Editor & Tenant Commercial Overrides
 * - Client PricingPage & Subscription Settings
 * - Entitlement Engine (Frontend & Backend)
 * - Sidebar, RouteGuards, DashboardShell, PermissionService & Express API Guards
 */

export type SaasModuleId =
  | "attendance"
  | "payroll"
  | "accounting"
  | "cashManagement"
  | "hr"
  | "bi"
  | "aiCfo"
  | "multiBranch"
  | "commissionEngine"
  | "auditVault"
  | "customSla"
  | "disasterRecovery";

export interface SaasModuleDefinition {
  id: SaasModuleId;
  label: string;
  shortLabel: string;
  description: string;
  category: "CORE" | "FINANCE" | "INTELLIGENCE" | "ENTERPRISE";
  recommendedTier: "STARTER" | "PROFESSIONAL" | "BUSINESS" | "ENTERPRISE";
  aliases: string[];
  /** UI tabs/routes governed by this SaaS module */
  uiTabs: string[];
}

export const SAAS_MODULES: readonly SaasModuleDefinition[] = [
  {
    id: "attendance",
    label: "Pointage QR et Présence",
    shortLabel: "Pointage QR",
    description: "Pointage QR sécurisé HMAC, badges employés, journaux et suivi des heures en temps réel.",
    category: "CORE",
    recommendedTier: "STARTER",
    aliases: ["attendance", "qr_attendance", "pointage", "badges"],
    uiTabs: ["attendance"],
  },
  {
    id: "payroll",
    label: "Paie V3 ONA/OFATMA",
    shortLabel: "Paie V3",
    description: "Moteur de paie conforme Haïti (ONA 6%, OFATMA 2%, IRI), cycles scellés et bulletins.",
    category: "CORE",
    recommendedTier: "STARTER",
    aliases: ["payroll", "advanced_payroll", "advancedpayroll", "paie"],
    uiTabs: ["payroll"],
  },
  {
    id: "accounting",
    label: "Grand livre à double entrée",
    shortLabel: "Grand Livre",
    description: "Comptabilité double-entrée, plan comptable, périodes fiscales et rapprochements bancaires.",
    category: "FINANCE",
    recommendedTier: "PROFESSIONAL",
    aliases: ["accounting", "ledger", "general_ledger", "generalledger", "grand_livre"],
    uiTabs: ["ledger"],
  },
  {
    id: "cashManagement",
    label: "Caisses & Coffres",
    shortLabel: "Caisses & Coffres",
    description: "Gestion des caisses, sessions caissiers, coffres-forts de succursale, transferts internes et réconciliation.",
    category: "FINANCE",
    recommendedTier: "PROFESSIONAL",
    aliases: [
      "cashmanagement",
      "cash_management",
      "cash-management",
      "cash",
      "caisse",
      "caisses",
      "coffre",
      "coffres",
      "tills",
      "safes",
      "treasury",
    ],
    uiTabs: ["cash"],
  },
  {
    id: "hr",
    label: "RH, congés et contrats",
    shortLabel: "RH & Congés",
    description: "Directoire du personnel, contrats de travail, gestion des congés et plannings opérationnels.",
    category: "CORE",
    recommendedTier: "STARTER",
    aliases: ["hr", "personnel", "leave", "leaves", "planning", "contracts", "rh"],
    uiTabs: ["personnel", "leaves", "planning"],
  },
  {
    id: "bi",
    label: "Business Intelligence",
    shortLabel: "BI & KPIs",
    description: "Tableaux de bord analytiques, KPIs exécutifs, alertes financières et centre des rapports.",
    category: "INTELLIGENCE",
    recommendedTier: "PROFESSIONAL",
    aliases: ["bi", "analytics", "dashboard_bi", "reports", "reporting"],
    uiTabs: ["dashboard", "reports"],
  },
  {
    id: "aiCfo",
    label: "AI CFO et prévisions",
    shortLabel: "AI CFO",
    description: "Assistant stratégique IA CFO, prévisions de trésorerie, narratifs financiers et détection d'anomalies.",
    category: "INTELLIGENCE",
    recommendedTier: "BUSINESS",
    aliases: ["aicfo", "ai_cfo", "cfo", "ai-cfo"],
    uiTabs: ["cfo"],
  },
  {
    id: "multiBranch",
    label: "Multi-succursales",
    shortLabel: "Multi-sites",
    description: "Gestion multi-succursales, consolidation des équipes, coffres et opérations par établissement.",
    category: "FINANCE",
    recommendedTier: "BUSINESS",
    aliases: ["multibranch", "multi_branch", "multi-branch", "branches"],
    uiTabs: [],
  },
  {
    id: "commissionEngine",
    label: "Commissions et ventes",
    shortLabel: "Commissions & Ventes",
    description: "Moteur de commissions, suivi commercial CRM, facturation, devis et performance ventes (PIC).",
    category: "FINANCE",
    recommendedTier: "BUSINESS",
    aliases: [
      "commissionengine",
      "commission_engine",
      "commissions",
      "sales_commissions",
      "sales",
      "performance",
      "pic",
      "crm",
      "pos",
    ],
    uiTabs: ["performance", "crm"],
  },
  {
    id: "auditVault",
    label: "Coffre-fort forensic SHA-256",
    shortLabel: "Coffre Forensic",
    description: "Traçabilité cryptographique SHA-256, exports de gouvernance certifiés et pistes d'audit immuables.",
    category: "ENTERPRISE",
    recommendedTier: "ENTERPRISE",
    aliases: ["auditvault", "audit_vault", "forensic_vault", "forensic_hash_verifier", "forensic", "audit"],
    uiTabs: ["forensic"],
  },
  {
    id: "customSla",
    label: "SLA dédié et support 24/7",
    shortLabel: "SLA & Support 24/7",
    description: "Engagement de niveau de service dédié, support prioritaire 24/7 et accompagnement compte clé.",
    category: "ENTERPRISE",
    recommendedTier: "ENTERPRISE",
    aliases: ["customsla", "custom_sla", "sla_support", "dedicatedsupport", "dedicated_support", "sla"],
    uiTabs: [],
  },
  {
    id: "disasterRecovery",
    label: "Sauvegardes et haute disponibilité",
    shortLabel: "Sauvegardes & HA",
    description: "Sauvegardes automatisées, plan de reprise d'activité (DRP) et continuité haute disponibilité.",
    category: "ENTERPRISE",
    recommendedTier: "ENTERPRISE",
    aliases: ["disasterrecovery", "disaster_recovery", "backups_ha", "backups", "ha", "recovery"],
    uiTabs: [],
  },
] as const;

export const ALL_SAAS_MODULE_IDS: readonly SaasModuleId[] = SAAS_MODULES.map((m) => m.id);

const MODULE_BY_ID = new Map<SaasModuleId, SaasModuleDefinition>(
  SAAS_MODULES.map((m) => [m.id, m])
);

const ALIAS_TO_MODULE_ID = new Map<string, SaasModuleId>();
for (const mod of SAAS_MODULES) {
  ALIAS_TO_MODULE_ID.set(mod.id.toLowerCase(), mod.id);
  for (const alias of mod.aliases) {
    ALIAS_TO_MODULE_ID.set(alias.toLowerCase(), mod.id);
  }
}

const TAB_TO_MODULE_ID = new Map<string, SaasModuleId>();
for (const mod of SAAS_MODULES) {
  for (const tab of mod.uiTabs) {
    TAB_TO_MODULE_ID.set(tab.toLowerCase(), mod.id);
  }
}
// Extra tab alias mappings
TAB_TO_MODULE_ID.set("bi", "bi");
TAB_TO_MODULE_ID.set("aicfo", "aiCfo");
TAB_TO_MODULE_ID.set("leave", "hr");
TAB_TO_MODULE_ID.set("pic", "commissionEngine");
TAB_TO_MODULE_ID.set("accounting", "accounting");
TAB_TO_MODULE_ID.set("general-ledger", "accounting");
TAB_TO_MODULE_ID.set("grand-livre", "accounting");
TAB_TO_MODULE_ID.set("audit", "auditVault");

/**
 * Normalizes any module ID, feature key, or legacy alias (camelCase / snake_case / UI tab)
 * into a canonical SaasModuleId, or returns null if unrecognized.
 */
export function normalizeSaasModuleId(raw?: string | null): SaasModuleId | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  return ALIAS_TO_MODULE_ID.get(cleaned) || null;
}

/**
 * Normalizes an array of raw feature/module keys into a deduplicated canonical list.
 */
export function normalizeSaasModuleList(rawList?: unknown): SaasModuleId[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<SaasModuleId>();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const norm = normalizeSaasModuleId(item);
    if (norm) seen.add(norm);
  }
  return Array.from(seen);
}

/**
 * Looks up the canonical SaasModuleDefinition for a module ID or alias.
 */
export function getSaasModuleDefinition(raw?: string | null): SaasModuleDefinition | null {
  const id = normalizeSaasModuleId(raw);
  return id ? MODULE_BY_ID.get(id) || null : null;
}

/**
 * Resolves which canonical SaaS module governs a given Workspace UI tab (if any).
 * Operational base tabs like "settings", "employeeSpace", "documents", "organization"
 * return null unless explicitly gated at feature/quota level.
 */
export function getSaasModuleForTab(tabId?: string | null): SaasModuleId | null {
  if (typeof tabId !== "string") return null;
  const cleaned = tabId.trim().toLowerCase();
  if (!cleaned) return null;
  return TAB_TO_MODULE_ID.get(cleaned) || null;
}
