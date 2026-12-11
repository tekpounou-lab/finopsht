import {
  TransactionTypeItem,
  OperationalProfile,
  RecommendationResult,
  FlowBehavior
} from "../../types/transactionTypes";
import {
  CanonicalOperationalProfile,
  EXECUTIVE_RBAC_ROLES,
  RETIRED_OPERATIONAL_PROFILES,
  TELLER_ROLES,
  normalizeOperationalProfile,
  normalizeRole,
  validateRoleOperationalProfileCompatibility
} from "../../domains/rbac/operationalProfilePolicy";

export const DEFAULT_SYSTEM_TRANSACTION_TYPES: Omit<TransactionTypeItem, "business_id">[] = [
  {
    id: "tt_sys_1001",
    code: "1001",
    name: "Dépôt Cash Client",
    category: "Money Transfer",
    behavior: 1,
    currency: "ALL",
    allowedProfiles: ["teller"],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "1111",
    debit_account_name: "Caisse Physique (Trésorerie)",
    credit_account_code: "1200",
    credit_account_name: "Comptes de Dépôt / Créances Clients",
    description: "Réception de liquidités au guichet pour crédit de compte client.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_2001",
    code: "2001",
    name: "Retrait Cash Client",
    category: "Money Transfer",
    behavior: -1,
    currency: "ALL",
    allowedProfiles: ["teller"],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "1200",
    debit_account_name: "Comptes de Dépôt / Créances Clients",
    credit_account_code: "1111",
    credit_account_name: "Caisse Physique (Trésorerie)",
    description: "Décaissement de liquidités au guichet au profit du client.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_3001",
    code: "3001",
    name: "Vente de Marchandises (Comptant)",
    category: "Sales",
    behavior: 1,
    currency: "ALL",
    allowedProfiles: ["vendeur", "polyvalent"],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "1111",
    debit_account_name: "Caisse Physique (Trésorerie)",
    credit_account_code: "4000",
    credit_account_name: "Produits de Ventes de Marchandises",
    description: "Encaissement direct issu d'une vente de marchandises.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_3101",
    code: "3101",
    name: "Prestation de Service",
    category: "Services",
    behavior: 1,
    currency: "ALL",
    allowedProfiles: ["polyvalent"],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "1111",
    debit_account_name: "Caisse Physique (Trésorerie)",
    credit_account_code: "4100",
    credit_account_name: "Produits des Prestations de Services",
    description: "Facturation et encaissement direct de services.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_4001",
    code: "4001",
    name: "Envoi Transfert d'Argent",
    category: "Money Transfer",
    behavior: 1,
    currency: "ALL",
    allowedProfiles: ["teller"],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "1111",
    debit_account_name: "Caisse Physique (Trésorerie)",
    credit_account_code: "2400",
    credit_account_name: "Compte d'Attente Transferts à Payer",
    description: "Encaissement des fonds expédiés par l'expéditeur.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_4002",
    code: "4002",
    name: "Paiement Transfert d'Argent",
    category: "Money Transfer",
    behavior: -1,
    currency: "ALL",
    allowedProfiles: ["teller"],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "2400",
    debit_account_name: "Compte d'Attente Transferts à Payer",
    credit_account_code: "1111",
    credit_account_name: "Caisse Physique (Trésorerie)",
    description: "Paiement en espèces au bénéficiaire d'un transfert.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_5001",
    code: "5001",
    name: "Recharge Mobile / Top-up",
    category: "Mobile Transfer",
    behavior: 1,
    currency: "ALL",
    allowedProfiles: ["teller"],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "1111",
    debit_account_name: "Caisse Physique (Trésorerie)",
    credit_account_code: "4200",
    credit_account_name: "Produits de Ventes de Crédits Mobiles",
    description: "Vente de recharges électroniques et minutes de communication.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_6001",
    code: "6001",
    name: "Dépense d'Exploitation Courante",
    category: "Operating Expenses",
    behavior: -1,
    currency: "ALL",
    allowedProfiles: [],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "6010",
    debit_account_name: "Charges d'Exploitation et Fournitures",
    credit_account_code: "1111",
    credit_account_name: "Caisse Physique (Trésorerie)",
    description: "Décaissement immédiat pour menues dépenses de fonctionnement.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_80001",
    code: "80001",
    name: "Achat / Change de Devises",
    category: "Currency Exchange",
    behavior: 1,
    currency: "ALL",
    allowedProfiles: ["teller"],
    isSystemDefault: true,
    isProtected: false,
    isActive: true,
    debit_account_code: "1121",
    debit_account_name: "Caisse Devise Étrangère (USD)",
    credit_account_code: "1111",
    credit_account_name: "Caisse Monnaie Nationale (HTG)",
    description: "Achat ou vente de devises avec ajustement de taux de change.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_1910",
    code: "1910",
    name: "Transfert Interne Caisse / Coffre",
    category: "Internal Transfers",
    behavior: 0,
    currency: "ALL",
    allowedProfiles: ["teller"],
    isSystemDefault: true,
    isProtected: true, // System reserved
    isActive: true,
    debit_account_code: "1910",
    debit_account_name: "Compte de Virement Interne de Fonds",
    credit_account_code: "1111",
    credit_account_name: "Caisse Physique (Trésorerie)",
    description: "Compte système réservé pour mouvements de fonds internes.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tt_sys_2910",
    code: "2910",
    name: "Compte de Clearing / Compensation",
    category: "Clearing",
    behavior: 0,
    currency: "ALL",
    allowedProfiles: [],
    isSystemDefault: true,
    isProtected: true, // System reserved
    isActive: true,
    debit_account_code: "2910",
    debit_account_name: "Compte de Clearing Interne",
    credit_account_code: "2910",
    credit_account_name: "Compte de Clearing Interne",
    description: "Compte système réservé au nivellement et à la compensation.",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z"
  }
];

export class TransactionMappingEngine {
  /**
   * Resolves canonical operational profile strictly from explicit profile + RBAC role.
   * Fail-closed: returns null when missing, incompatible, executive/oversight, or unknown.
   */
  public static resolveOperationalProfile(
    role?: string,
    _position?: string,
    explicitProfile?: unknown
  ): CanonicalOperationalProfile | null {
    const normRole = normalizeRole(role);
    if (!normRole) return null;

    if (explicitProfile !== undefined && explicitProfile !== null && String(explicitProfile).trim() !== "") {
      const compat = validateRoleOperationalProfileCompatibility(normRole, explicitProfile, {
        allowLegacyBarberAlias: true,
        allowMissingForExecutiveOrOversight: false
      });
      return compat.valid ? compat.normalizedProfile : null;
    }

    if (TELLER_ROLES.has(normRole)) {
      return "teller";
    }

    // Executive RBAC roles, oversight roles, and EMPLOYEE without explicit operational_profile return null (fail-closed)
    return null;
  }

  /**
   * Checks whether the current RBAC role is authorized to switch context tabs in executive UI views.
   * Only executive RBAC roles can inspect different operational views.
   */
  public static canSwitchProfile(currentRole?: string): boolean {
    const roleUpper = normalizeRole(currentRole);
    return roleUpper !== null && EXECUTIVE_RBAC_ROLES.has(roleUpper);
  }

  /**
   * Checks whether a specific RBAC role can switch to a target canonical operational profile.
   */
  public static isProfileSwitchAllowed(
    currentRole: string | undefined,
    targetProfile: OperationalProfile | string,
    assignedProfile?: OperationalProfile | string | null
  ): boolean {
    const roleUpper = normalizeRole(currentRole);
    const cleanTarget = typeof targetProfile === "string" ? targetProfile.trim().toLowerCase() : "";
    if (!roleUpper || !cleanTarget || RETIRED_OPERATIONAL_PROFILES.has(cleanTarget)) {
      return false;
    }
    const canonicalTarget = normalizeOperationalProfile(cleanTarget, { allowLegacyBarberAlias: false });
    if (!canonicalTarget) return false;

    if (EXECUTIVE_RBAC_ROLES.has(roleUpper)) {
      return true;
    }
    if (TELLER_ROLES.has(roleUpper)) {
      return canonicalTarget === "teller";
    }
    const resolvedAssigned = assignedProfile
      ? normalizeOperationalProfile(assignedProfile, { role: roleUpper, allowLegacyBarberAlias: true })
      : null;
    return resolvedAssigned !== null && resolvedAssigned === canonicalTarget;
  }

  /**
   * Validates whether a transaction type and category are strictly permitted for an operational profile & RBAC role.
   * Fail-closed on missing, retired, or unknown profiles.
   */
  public static isOperationAllowedForProfile(
    typeItem: Partial<TransactionTypeItem> | undefined,
    profile: OperationalProfile | string | null | undefined,
    role?: string
  ): { isAllowed: boolean; reason?: string } {
    if (!typeItem) {
      return { isAllowed: false, reason: "Aucune opération métier sélectionnée." };
    }

    const normRole = normalizeRole(role);
    const category = typeItem.category;

    if (profile !== undefined && profile !== null && typeof profile === "string") {
      const trimmed = profile.trim().toLowerCase();
      if (RETIRED_OPERATIONAL_PROFILES.has(trimmed)) {
        return {
          isAllowed: false,
          reason: `Le pseudo-profil obsolète '${trimmed}' est interdit.`
        };
      }
    }

    if (normRole && EXECUTIVE_RBAC_ROLES.has(normRole)) {
      return { isAllowed: true };
    }

    const normProfile = normalizeOperationalProfile(profile, {
      role: normRole ?? "EMPLOYEE",
      allowLegacyBarberAlias: normRole === "EMPLOYEE"
    });

    if (!normProfile) {
      return {
        isAllowed: false,
        reason: "Profil opérationnel manquant, invalide ou non reconnu (accès refusé par défaut)."
      };
    }

    if (normRole && TELLER_ROLES.has(normRole) && normProfile !== "teller") {
      return {
        isAllowed: false,
        reason: `Un rôle caissier [${normRole}] ne peut utiliser que le profil 'teller'.`
      };
    }

    if (normRole === "EMPLOYEE" && normProfile === "teller") {
      return {
        isAllowed: false,
        reason: "Un collaborateur EMPLOYEE ne peut jamais exécuter d'opérations avec le profil 'teller'."
      };
    }

    switch (normProfile) {
      case "vendeur":
        if (category === "Sales") {
          return { isAllowed: true };
        }
        return {
          isAllowed: false,
          reason: `Le profil Vendeur est strictement limité aux Ventes. L'opération "${typeItem.name || typeItem.code || "Inconnue"}" (${category}) est interdite.`
        };

      case "polyvalent":
        if (category === "Sales" || category === "Services") {
          return { isAllowed: true };
        }
        return {
          isAllowed: false,
          reason: `Le profil Polyvalent (EMPLOYEE) est strictement limité aux Ventes et Services. Les opérations de caisse (${category}) sont interdites.`
        };

      case "teller":
        if (
          category === "Money Transfer" ||
          category === "Mobile Transfer" ||
          category === "Currency Exchange"
        ) {
          return { isAllowed: true };
        }
        if (
          (category === "Operating Expenses" || category === "Internal Transfers") &&
          (normRole === "HEAD_TELLER" || normRole === "MASTER_HEAD_TELLER")
        ) {
          return { isAllowed: true };
        }
        return {
          isAllowed: false,
          reason: `Le profil Caissier / Guichetier est réservé aux opérations de caisse (transferts et change de devises). La catégorie "${category}" est interdite.`
        };

      default:
        return { isAllowed: false, reason: "Profil opérationnel non reconnu." };
    }
  }

  /**
   * Filters transaction types strictly by canonical RH Operational Profile and RBAC role.
   * Fails closed (returns []) when profile is missing, retired, or unknown (unless explicit executive RBAC role).
   */
  public static filterTypesByProfile<T extends Partial<TransactionTypeItem>>(
    types: T[],
    profile?: OperationalProfile | string | null,
    role?: string
  ): T[] {
    const normRole = normalizeRole(role);

    if (profile !== undefined && profile !== null && typeof profile === "string") {
      const trimmed = profile.trim().toLowerCase();
      if (RETIRED_OPERATIONAL_PROFILES.has(trimmed)) {
        return [];
      }
    }

    if (normRole && EXECUTIVE_RBAC_ROLES.has(normRole)) {
      return types.filter((t) => t.isActive);
    }

    const normProfile = normalizeOperationalProfile(profile, {
      role: normRole ?? "EMPLOYEE",
      allowLegacyBarberAlias: normRole === "EMPLOYEE"
    });

    if (!normProfile) {
      return [];
    }

    return types.filter((type) => {
      if (!type.isActive) return false;
      return this.isOperationAllowedForProfile(type, normProfile, normRole ?? undefined).isAllowed;
    });
  }

  /**
   * Validates Sales & Services accounting rule:
   * Debit MUST be Class 1 (Asset/Treasury/Receivable)
   * Credit MUST be Class 4 or 7 (Revenue/Product)
   */
  public static validateSalesAndServicesRule(
    category: string,
    debitCode: string,
    creditCode: string
  ): { isValid: boolean; error?: string } {
    if (category === "Sales" || category === "Services") {
      const isDebitClass1 = debitCode.startsWith("1");
      const isCreditClass4Or7 = creditCode.startsWith("4") || creditCode.startsWith("7");

      if (!isDebitClass1) {
        return {
          isValid: false,
          error: `Pour les Ventes et Services, le compte débité (${debitCode}) doit obligatoirement appartenir aux actifs de trésorerie ou créances (Classe 1).`
        };
      }
      if (!isCreditClass4Or7) {
        return {
          isValid: false,
          error: `Pour les Ventes et Services, le compte crédité (${creditCode}) doit obligatoirement être un compte de produit d'exploitation (Classe 4 ou 7).`
        };
      }
    }
    return { isValid: true };
  }

  /**
   * Comprehensive accounting & uniqueness validation across all transaction type categories.
   */
  public static validateTransactionTypeRule(params: {
    code: string;
    category: string;
    debitCode: string;
    creditCode: string;
    existingCodes?: string[];
    isEditing?: boolean;
    originalCode?: string;
    isProtected?: boolean;
  }): { isValid: boolean; error?: string } {
    const code = (params.code || "").trim();
    const debitCode = (params.debitCode || "").trim();
    const creditCode = (params.creditCode || "").trim();
    const category = params.category || "Other";

    if (!code) {
      return { isValid: false, error: "Le code unique est requis." };
    }

    if (!/^\d{4,6}$/.test(code)) {
      return {
        isValid: false,
        error: "Le code comptable doit être composé de 4 à 6 chiffres (norme plan comptable)."
      };
    }

    if (!params.isProtected && (code === "1910" || code === "2910")) {
      return {
        isValid: false,
        error: `Le code [${code}] est réservé par le système (Transit / Clearing).`
      };
    }

    const existingSet = new Set((params.existingCodes || []).map((c) => String(c || "").trim()));
    if ((!params.isEditing || code !== params.originalCode) && existingSet.has(code)) {
      return {
        isValid: false,
        error: `Le code [${code}] est déjà utilisé par un autre type de transaction.`
      };
    }

    if (!/^\d{4,8}$/.test(debitCode) || !/^\d{4,8}$/.test(creditCode)) {
      return {
        isValid: false,
        error: "Les comptes Débit et Crédit doivent être des codes comptables numériques valides (4 à 8 chiffres)."
      };
    }

    if (!params.isProtected && debitCode === creditCode) {
      return {
        isValid: false,
        error: "Le compte débité et le compte crédité doivent être distincts pour respecter la partie double."
      };
    }

    if (category === "Sales" || category === "Services") {
      return this.validateSalesAndServicesRule(category, debitCode, creditCode);
    }

    if (category === "Operating Expenses") {
      const isDebitExpense =
        debitCode.startsWith("5") || debitCode.startsWith("6") || debitCode.startsWith("7");
      const isCreditAssetOrPayable = creditCode.startsWith("1") || creditCode.startsWith("2");
      if (!isDebitExpense) {
        return {
          isValid: false,
          error: `Pour une Dépense d'Exploitation, le compte débité (${debitCode}) doit être un compte de charges ou achats (Classe 5, 6 ou 7).`
        };
      }
      if (!isCreditAssetOrPayable) {
        return {
          isValid: false,
          error: `Pour une Dépense d'Exploitation, le compte crédité (${creditCode}) doit être un compte de trésorerie ou fournisseur (Classe 1 ou 2).`
        };
      }
      return { isValid: true };
    }

    if (category === "Money Transfer" || category === "Mobile Transfer") {
      const flow = this.calculateFlowBehavior(debitCode, creditCode);
      if (flow.behavior === 0) {
        return {
          isValid: false,
          error: `Une opération de ${category} doit impérativement impacter un compte de caisse/trésorerie (10xx ou 11xx) d'un seul côté (Entrée +1 ou Sortie -1).`
        };
      }
      return { isValid: true };
    }

    if (category === "Currency Exchange") {
      const isDebitTreasury = debitCode.startsWith("10") || debitCode.startsWith("11") || debitCode.startsWith("19");
      const isCreditTreasury = creditCode.startsWith("10") || creditCode.startsWith("11") || creditCode.startsWith("19");
      if (!isDebitTreasury || !isCreditTreasury) {
        return {
          isValid: false,
          error: "Le change de devises doit relier deux comptes de trésorerie / caisse distincts (10xx / 11xx)."
        };
      }
      return { isValid: true };
    }

    if (category === "Internal Transfers") {
      const hasTransit = debitCode.startsWith("19") || creditCode.startsWith("19");
      const hasCash =
        debitCode.startsWith("10") ||
        debitCode.startsWith("11") ||
        creditCode.startsWith("10") ||
        creditCode.startsWith("11");
      if (!hasTransit || !hasCash) {
        return {
          isValid: false,
          error: "Un Virement Interne doit relier un compte de transit (19xx) et un compte de caisse/banque (10xx/11xx)."
        };
      }
      return { isValid: true };
    }

    if (category === "Clearing") {
      const hasClearing = debitCode.startsWith("29") || creditCode.startsWith("29");
      if (!hasClearing) {
        return {
          isValid: false,
          error: "Une opération de Clearing / Régularisation doit impliquer un compte de compensation (29xx)."
        };
      }
      return { isValid: true };
    }

    return { isValid: true };
  }

  /**
   * Generates the next unique, norm-compliant numeric code for a transaction category.
   */
  public static generateNextUniqueCode(
    category: string,
    existingCodes: string[] = [],
    direction: "IN" | "OUT" | "NEUTRAL" = "IN"
  ): { code: string; rangeLabel: string } {
    const taken = new Set<string>([
      ...existingCodes.map((c) => String(c || "").trim()),
      ...DEFAULT_SYSTEM_TRANSACTION_TYPES.map((d) => d.code),
      "1910",
      "1920",
      "2910"
    ]);

    const ranges: Record<string, { start: number; end: number; label: string }> = {
      Sales: { start: 3001, end: 3099, label: "Plage 30xx — Ventes" },
      Services: { start: 3101, end: 3199, label: "Plage 31xx — Prestations de Services" },
      "Money Transfer":
        direction === "OUT"
          ? { start: 2001, end: 2899, label: "Plage 20xx — Décaissements & Retraits" }
          : { start: 4001, end: 4999, label: "Plage 40xx — Transferts & Encaissements" },
      "Mobile Transfer": { start: 5001, end: 5999, label: "Plage 50xx — Transferts & Crédits Mobiles" },
      "Operating Expenses": { start: 6001, end: 6999, label: "Plage 60xx — Charges d'Exploitation" },
      "Currency Exchange": { start: 80001, end: 80999, label: "Plage 800xx — Change de Devises" },
      "Internal Transfers": { start: 1901, end: 1999, label: "Plage 19xx — Virements Internes" },
      Clearing: { start: 2901, end: 2999, label: "Plage 29xx — Compensation / Clearing" },
      Other:
        direction === "OUT"
          ? { start: 9501, end: 9999, label: "Plage 95xx — Autres Sorties" }
          : { start: 9001, end: 9499, label: "Plage 90xx — Autres Opérations" }
    };

    const spec = ranges[category] || ranges.Other;
    for (let num = spec.start; num <= spec.end; num++) {
      const candidate = String(num);
      if (!taken.has(candidate)) {
        return { code: candidate, rangeLabel: spec.label };
      }
    }

    const fallback = `${spec.start}${Math.floor(10 + Math.random() * 89)}`;
    return { code: fallback, rangeLabel: spec.label };
  }

  /**
   * Resolves automatic accounting preset (accounts, cash behavior, allowed RH profiles)
   * for any category, currency, and direction, respecting the tenant Chart of Accounts when present.
   */
  public static getCategoryPreset(params: {
    category: string;
    currency?: "HTG" | "USD" | "ALL";
    direction?: "IN" | "OUT" | "NEUTRAL";
    chartAccounts?: Array<{ code: string; name: string; type?: string; currency?: string }>;
  }): {
    direction: "IN" | "OUT" | "NEUTRAL";
    supportsDirectionToggle: boolean;
    behavior: FlowBehavior;
    debitCode: string;
    debitName: string;
    creditCode: string;
    creditName: string;
    allowedProfiles: OperationalProfile[];
    availableProfiles: OperationalProfile[];
    explanation: string;
  } {
    const { category, currency = "ALL", chartAccounts = [] } = params;
    const postingAccounts = chartAccounts.filter((a) => !a.type || a.type === "POSTING");

    const pickAccount = (preferredCodes: string[], fallbackCode: string, fallbackName: string) => {
      for (const code of preferredCodes) {
        const hit = postingAccounts.find((a) => a.code === code);
        if (hit) return { code: hit.code, name: hit.name };
      }
      return { code: fallbackCode, name: fallbackName };
    };

    const cashAccount =
      currency === "USD"
        ? pickAccount(["1020", "1121"], "1121", "Caisse Physique Monnaie Étrangère (USD)")
        : pickAccount(["1010", "1111"], "1111", "Caisse Physique Monnaie Nationale (HTG)");

    const secondaryCashAccount =
      currency === "USD"
        ? pickAccount(["1010", "1111"], "1111", "Caisse Physique Monnaie Nationale (HTG)")
        : pickAccount(["1020", "1121"], "1121", "Caisse Physique Monnaie Étrangère (USD)");

    switch (category) {
      case "Sales": {
        const revAcc =
          currency === "USD"
            ? pickAccount(["4020", "4010", "4000"], "4000", "Produits de Ventes de Marchandises")
            : pickAccount(["4010", "4000"], "4000", "Produits de Ventes de Marchandises");
        return {
          direction: "IN",
          supportsDirectionToggle: false,
          behavior: 1,
          debitCode: cashAccount.code,
          debitName: cashAccount.name,
          creditCode: revAcc.code,
          creditName: revAcc.name,
          allowedProfiles: ["vendeur", "polyvalent"],
          availableProfiles: ["vendeur", "polyvalent"],
          explanation: "Vente encaissée : la caisse est débitée (+1) et le compte de ventes est crédité automatiquement."
        };
      }

      case "Services": {
        const svcAcc = pickAccount(["4100", "4010", "4000"], "4100", "Produits des Prestations de Services");
        return {
          direction: "IN",
          supportsDirectionToggle: false,
          behavior: 1,
          debitCode: cashAccount.code,
          debitName: cashAccount.name,
          creditCode: svcAcc.code,
          creditName: svcAcc.name,
          allowedProfiles: ["polyvalent"],
          availableProfiles: ["polyvalent"],
          explanation: "Prestation de service : la caisse est débitée (+1) et le compte de services est crédité automatiquement."
        };
      }

      case "Money Transfer": {
        const dir = params.direction === "OUT" ? "OUT" : "IN";
        const transferAcc = pickAccount(
          ["2400", "1210", "1200"],
          "2400",
          "Compte d'Attente Transferts à Payer"
        );
        if (dir === "OUT") {
          return {
            direction: "OUT",
            supportsDirectionToggle: true,
            behavior: -1,
            debitCode: transferAcc.code,
            debitName: transferAcc.name,
            creditCode: cashAccount.code,
            creditName: cashAccount.name,
            allowedProfiles: ["teller"],
            availableProfiles: ["teller"],
            explanation: "Décaissement / paiement client : le compte d'attente est débité et la caisse diminue (-1)."
          };
        }
        return {
          direction: "IN",
          supportsDirectionToggle: true,
          behavior: 1,
          debitCode: cashAccount.code,
          debitName: cashAccount.name,
          creditCode: transferAcc.code,
          creditName: transferAcc.name,
          allowedProfiles: ["teller"],
          availableProfiles: ["teller"],
          explanation: "Réception de fonds : la caisse augmente (+1) et le compte d'attente transferts est crédité."
        };
      }

      case "Mobile Transfer": {
        const dir = params.direction === "OUT" ? "OUT" : "IN";
        const mobAcc =
          dir === "OUT"
            ? pickAccount(["2400", "1210", "1200"], "2400", "Compte d'Attente Transferts à Payer")
            : pickAccount(["4200", "2400", "4010"], "4200", "Produits de Ventes de Crédits Mobiles");
        if (dir === "OUT") {
          return {
            direction: "OUT",
            supportsDirectionToggle: true,
            behavior: -1,
            debitCode: mobAcc.code,
            debitName: mobAcc.name,
            creditCode: cashAccount.code,
            creditName: cashAccount.name,
            allowedProfiles: ["teller"],
            availableProfiles: ["teller"],
            explanation: "Retrait Mobile Money : le compte de contrepartie est débité et la caisse diminue (-1)."
          };
        }
        return {
          direction: "IN",
          supportsDirectionToggle: true,
          behavior: 1,
          debitCode: cashAccount.code,
          debitName: cashAccount.name,
          creditCode: mobAcc.code,
          creditName: mobAcc.name,
          allowedProfiles: ["teller"],
          availableProfiles: ["teller"],
          explanation: "Vente / Dépôt Mobile Money : la caisse augmente (+1) et le compte mobile est crédité."
        };
      }

      case "Currency Exchange": {
        return {
          direction: "NEUTRAL",
          supportsDirectionToggle: false,
          behavior: 0,
          debitCode: secondaryCashAccount.code,
          debitName: secondaryCashAccount.name,
          creditCode: cashAccount.code,
          creditName: cashAccount.name,
          allowedProfiles: ["teller"],
          availableProfiles: ["teller"],
          explanation: "Change bidevise : mouvement simultané entre la caisse devise reçue (Débit) et la caisse devise remise (Crédit)."
        };
      }

      case "Operating Expenses": {
        const expAcc = pickAccount(["6010", "6020", "6500"], "6010", "Charges d'Exploitation et Fournitures");
        return {
          direction: "OUT",
          supportsDirectionToggle: false,
          behavior: -1,
          debitCode: expAcc.code,
          debitName: expAcc.name,
          creditCode: cashAccount.code,
          creditName: cashAccount.name,
          allowedProfiles: ["teller"],
          availableProfiles: ["teller"],
          explanation: "Dépense payée en caisse : le compte de charges (Classe 6) est débité et la caisse diminue (-1)."
        };
      }

      case "Internal Transfers": {
        const transitAcc = pickAccount(["1910"], "1910", "Compte de Virement Interne de Fonds");
        return {
          direction: "NEUTRAL",
          supportsDirectionToggle: false,
          behavior: 0,
          debitCode: transitAcc.code,
          debitName: transitAcc.name,
          creditCode: cashAccount.code,
          creditName: cashAccount.name,
          allowedProfiles: ["teller"],
          availableProfiles: ["teller"],
          explanation: "Virement interne : passage par le compte de transit 1910 sans perte ni gain comptable."
        };
      }

      case "Clearing": {
        const clearingAcc = pickAccount(["2910"], "2910", "Compte d'Attente Écarts de Caisse");
        return {
          direction: "NEUTRAL",
          supportsDirectionToggle: false,
          behavior: 0,
          debitCode: clearingAcc.code,
          debitName: clearingAcc.name,
          creditCode: cashAccount.code,
          creditName: cashAccount.name,
          allowedProfiles: [],
          availableProfiles: ["teller"],
          explanation: "Régularisation / Clearing via le compte de compensation 2910 (réservé à la direction/supervision)."
        };
      }

      default: {
        const dir = params.direction || "IN";
        if (dir === "OUT") {
          const outCounter = pickAccount(["6020", "6010", "2010"], "6020", "Frais Généraux et Services Extérieurs");
          return {
            direction: "OUT",
            supportsDirectionToggle: true,
            behavior: -1,
            debitCode: outCounter.code,
            debitName: outCounter.name,
            creditCode: cashAccount.code,
            creditName: cashAccount.name,
            allowedProfiles: ["teller"],
            availableProfiles: ["teller"],
            explanation: "Sortie diverse : le compte de contrepartie est débité et la caisse diminue (-1)."
          };
        }
        if (dir === "NEUTRAL") {
          const clearingAcc = pickAccount(["2910"], "2910", "Compte d'Attente Écarts de Caisse");
          const clientAcc = pickAccount(["1210", "1200"], "1200", "Comptes de Dépôt / Créances Clients");
          return {
            direction: "NEUTRAL",
            supportsDirectionToggle: true,
            behavior: 0,
            debitCode: clientAcc.code,
            debitName: clientAcc.name,
            creditCode: clearingAcc.code,
            creditName: clearingAcc.name,
            allowedProfiles: ["teller"],
            availableProfiles: ["teller"],
            explanation: "Opération comptable neutre : aucun mouvement direct sur les espèces en caisse (0)."
          };
        }
        const inCounter = pickAccount(["1210", "1200", "4010"], "1200", "Comptes de Dépôt / Créances Clients");
        return {
          direction: "IN",
          supportsDirectionToggle: true,
          behavior: 1,
          debitCode: cashAccount.code,
          debitName: cashAccount.name,
          creditCode: inCounter.code,
          creditName: inCounter.name,
          allowedProfiles: ["teller"],
          availableProfiles: ["teller"],
          explanation: "Entrée diverse : la caisse est débitée (+1) et le compte de contrepartie est crédité."
        };
      }
    }
  }

  /**
   * Dynamic Cash Account Substitution:
   * When an operation touches physical cash (class 11xx), the engine injects
   * the exact account code for the till currency (1111 for HTG, 1121 for USD)
   * and attaches till_id. Only physical cash accounts receive a till_id.
   */
  public static resolveDynamicCashAccounts(params: {
    debitAccountCode: string;
    creditAccountCode: string;
    tillCurrency: "HTG" | "USD";
    tillId?: string;
  }): {
    debitAccountCode: string;
    creditAccountCode: string;
    debitTillId?: string;
    creditTillId?: string;
  } {
    const { debitAccountCode, creditAccountCode, tillCurrency, tillId } = params;

    let finalDebitCode = debitAccountCode;
    let finalCreditCode = creditAccountCode;
    let debitTillId: string | undefined = undefined;
    let creditTillId: string | undefined = undefined;

    // Is physical cash (starts with 11)
    if (finalDebitCode.startsWith("11")) {
      finalDebitCode = tillCurrency === "USD" ? "1121" : "1111";
      debitTillId = tillId;
    }

    if (finalCreditCode.startsWith("11")) {
      finalCreditCode = tillCurrency === "USD" ? "1121" : "1111";
      creditTillId = tillId;
    }

    return {
      debitAccountCode: finalDebitCode,
      creditAccountCode: finalCreditCode,
      debitTillId,
      creditTillId
    };
  }

  /**
   * Calculates cash flow direction (behavior):
   * +1: Cash In (Entrée)
   * -1: Cash Out (Sortie)
   *  0: Neutral (Sans mouvement)
   */
  public static calculateFlowBehavior(
    debitCode: string,
    creditCode: string
  ): { behavior: FlowBehavior; label: string } {
    const d = (debitCode || "").trim();
    const c = (creditCode || "").trim();
    const touchesCashDebit = d.startsWith("10") || d.startsWith("11");
    const touchesCashCredit = c.startsWith("10") || c.startsWith("11");

    if (touchesCashDebit && !touchesCashCredit) {
      return { behavior: 1, label: "Entrée en caisse (+1)" };
    }
    if (!touchesCashDebit && touchesCashCredit) {
      return { behavior: -1, label: "Sortie de caisse (-1)" };
    }
    return { behavior: 0, label: "Sans mouvement de caisse (0)" };
  }

  /**
   * Recommendation Algorithm:
   * Analyzes account code and name to auto-suggest transaction types & mappings.
   */
  public static recommendTransactionType(
    accountCode: string,
    accountName: string
  ): RecommendationResult {
    const code = accountCode.trim();
    const nameLower = accountName.toLowerCase().trim();

    if (
      nameLower.includes("moncash") ||
      nameLower.includes("natcash") ||
      nameLower.includes("digicel") ||
      nameLower.includes("natcom") ||
      nameLower.includes("recharge") ||
      nameLower.includes("top-up") ||
      nameLower.includes("mobile")
    ) {
      const isOut =
        nameLower.includes("retrait") || nameLower.includes("paiement") || nameLower.includes("décaissement");
      return {
        recommendedCode: "5001",
        recommendedName: accountName || "Recharge / Mobile Money",
        recommendedCategory: "Mobile Transfer",
        recommendedBehavior: isOut ? -1 : 1,
        suggestedDebitCode: isOut ? "2400" : "1111",
        suggestedDebitName: isOut ? "Compte d'Attente Transferts à Payer" : "Caisse Physique (Trésorerie)",
        suggestedCreditCode: isOut ? "1111" : "4200",
        suggestedCreditName: isOut ? "Caisse Physique (Trésorerie)" : "Produits de Ventes de Crédits Mobiles",
        confidence: 0.93,
        reasoning: "Opération mobile money / recharge détectée automatiquement."
      };
    }

    if (
      code.startsWith("5") ||
      code.startsWith("6") ||
      nameLower.includes("charge") ||
      nameLower.includes("fourniture") ||
      nameLower.includes("loyer") ||
      nameLower.includes("dépense") ||
      nameLower.includes("depense") ||
      nameLower.includes("électricité") ||
      nameLower.includes("electricite") ||
      nameLower.includes("carburant") ||
      nameLower.includes("achat") ||
      nameLower.includes("frais") ||
      nameLower.includes("salaire")
    ) {
      const expenseCode = code.startsWith("5") || code.startsWith("6") ? code : "6010";
      return {
        recommendedCode: "6001",
        recommendedName: accountName || "Dépense d'Exploitation Courante",
        recommendedCategory: "Operating Expenses",
        recommendedBehavior: -1,
        suggestedDebitCode: expenseCode,
        suggestedDebitName: code.startsWith("5") || code.startsWith("6") ? accountName : "Charges d'Exploitation et Fournitures",
        suggestedCreditCode: "1111",
        suggestedCreditName: "Caisse Physique (Trésorerie)",
        confidence: 0.92,
        reasoning: "Dépense / charge d'exploitation détectée : Débit Charges (Classe 6) / Crédit Caisse (-1)."
      };
    }

    if (
      nameLower.includes("service") ||
      nameLower.includes("prestation") ||
      nameLower.includes("honoraires") ||
      nameLower.includes("coiffure") ||
      nameLower.includes("consultation") ||
      nameLower.includes("réparation") ||
      nameLower.includes("reparation")
    ) {
      return {
        recommendedCode: "3101",
        recommendedName: accountName || "Prestation de Service",
        recommendedCategory: "Services",
        recommendedBehavior: 1,
        suggestedDebitCode: "1111",
        suggestedDebitName: "Caisse Physique (Trésorerie)",
        suggestedCreditCode: code.startsWith("4") ? code : "4100",
        suggestedCreditName: "Produits des Prestations de Services",
        confidence: 0.9,
        reasoning: "Prestation de service détectée : Débit Caisse / Crédit Produits de Services (+1)."
      };
    }

    if (nameLower.includes("devise") || nameLower.includes("usd") || nameLower.includes("change") || nameLower.includes("taux")) {
      return {
        recommendedCode: "80001",
        recommendedName: accountName || "Achat / Change de Devises",
        recommendedCategory: "Currency Exchange",
        recommendedBehavior: 0,
        suggestedDebitCode: "1121",
        suggestedDebitName: "Caisse Devise Étrangère (USD)",
        suggestedCreditCode: "1111",
        suggestedCreditName: "Caisse Monnaie Nationale (HTG)",
        confidence: 0.88,
        reasoning: "Opération de change détectée : Débit Caisse USD / Crédit Caisse HTG."
      };
    }

    if (
      nameLower.includes("transfert") ||
      nameLower.includes("envoi") ||
      nameLower.includes("réception") ||
      nameLower.includes("retrait") ||
      nameLower.includes("dépôt") ||
      nameLower.includes("depot") ||
      nameLower.includes("western") ||
      nameLower.includes("moneygram")
    ) {
      const isOut =
        nameLower.includes("retrait") || nameLower.includes("paiement") || nameLower.includes("sortie");
      return {
        recommendedCode: isOut ? "2001" : "4001",
        recommendedName: accountName || (isOut ? "Paiement Transfert d'Argent" : "Envoi Transfert d'Argent"),
        recommendedCategory: "Money Transfer",
        recommendedBehavior: isOut ? -1 : 1,
        suggestedDebitCode: isOut ? "2400" : "1111",
        suggestedDebitName: isOut ? "Compte d'Attente Transferts à Payer" : "Caisse Physique (Trésorerie)",
        suggestedCreditCode: isOut ? "1111" : "2400",
        suggestedCreditName: isOut ? "Caisse Physique (Trésorerie)" : "Compte d'Attente Transferts à Payer",
        confidence: 0.87,
        reasoning: isOut
          ? "Décaissement / retrait détecté : Débit Compte d'attente / Crédit Caisse (-1)."
          : "Encaissement / transfert détecté : Débit Caisse / Crédit Compte d'attente (+1)."
      };
    }

    if (
      code.startsWith("4") ||
      nameLower.includes("vente") ||
      nameLower.includes("marchandise") ||
      nameLower.includes("produit") ||
      nameLower.includes("article") ||
      nameLower.includes("facture client")
    ) {
      const salesCode = code.startsWith("4") ? code : "4000";
      return {
        recommendedCode: "3001",
        recommendedName: accountName || "Vente de Marchandises",
        recommendedCategory: "Sales",
        recommendedBehavior: 1,
        suggestedDebitCode: "1111",
        suggestedDebitName: "Caisse Physique (Trésorerie)",
        suggestedCreditCode: salesCode,
        suggestedCreditName: code.startsWith("4") ? accountName : "Produits de Ventes de Marchandises",
        confidence: 0.95,
        reasoning: "Vente / produit détecté : Débit Caisse / Crédit Ventes (+1)."
      };
    }

    return {
      recommendedCode: "9001",
      recommendedName: accountName || "Opération Générale Caisse",
      recommendedCategory: "Other",
      recommendedBehavior: 1,
      suggestedDebitCode: "1111",
      suggestedDebitName: "Caisse Physique (Trésorerie)",
      suggestedCreditCode: code.startsWith("1") || code.startsWith("2") || code.startsWith("4") ? code : "1200",
      suggestedCreditName: "Comptes de Dépôt / Créances Clients",
      confidence: 0.5,
      reasoning: "Opération générale : Débit Caisse / Crédit Contrepartie."
    };
  }
}
