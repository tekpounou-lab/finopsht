import {
  AccountClassId,
  ACCOUNT_CLASS_NAMES,
  ChartOfAccountItem,
  SmartAccountUsage,
  classifySmartUsage,
  isSensitiveLiquidityAccount
} from "../../repositories/accounting/ChartOfAccountsRepository";

export type AccountIntentPillar =
  | "TREASURY"
  | "ASSETS_CLIENTS"
  | "LIABILITIES_EQUITY"
  | "OPERATIONS_PNL"
  | "STRUCTURE";

export interface AccountIntentTemplate {
  id: string;
  pillar: AccountIntentPillar;
  pillarLabel: string;
  label: string;
  shortHelp: string;
  exampleNames: string[];
  classId: AccountClassId;
  prefix: string;
  recommendedType: "POSTING" | "HEADER";
  requiresExplicitCurrency: boolean;
  defaultCurrency: "HTG" | "USD" | "ANY";
  statementBucket: string;
  usageRulePlain: string;
  antiMistakeTip: string;
}

export interface GeneratedCodeResult {
  code: string;
  prefixUsed: string;
  suggestedParentCode: string;
  rationale: string;
}

export interface SemanticMismatchWarning {
  message: string;
  suggestedTemplateId: string;
  suggestedTemplateLabel: string;
}

export interface AccountFormValidationResult {
  isValid: boolean;
  errors: string[];
  codeError?: string;
  nameError?: string;
  currencyError?: string;
  duplicateError?: string;
  semanticWarning?: SemanticMismatchWarning | null;
}

export interface AccountingCoachingSummary {
  classLabel: string;
  statementLabel: string;
  normalBalance: "DEBIT" | "CREDIT";
  normalBalancePlain: string;
  debitEffect: string;
  creditEffect: string;
  smartUsage: SmartAccountUsage;
  smartUsageLabel: string;
  isSensitive: boolean;
  imputationRule: string;
}

const RESERVED_SYSTEM_CODES = new Set<string>(["1910", "2910"]);

export const ACCOUNT_INTENT_PILLARS: { id: AccountIntentPillar; label: string; subtitle: string }[] = [
  { id: "TREASURY", label: "Argent & Banques", subtitle: "Caisses, coffres, banques, mobile money" },
  { id: "ASSETS_CLIENTS", label: "Clients, Stocks & Matériel", subtitle: "Créances, avances personnel, équipements" },
  { id: "LIABILITIES_EQUITY", label: "Dettes, Taxes & Capital", subtitle: "Fournisseurs, impôts, emprunts, associés" },
  { id: "OPERATIONS_PNL", label: "Ventes, Achats & Dépenses", subtitle: "Revenus quotidiens, achats, charges" },
  { id: "STRUCTURE", label: "Dossiers & Expert", subtitle: "Regroupement (Header) ou classe libre" }
];

export const ACCOUNT_INTENT_TEMPLATES: AccountIntentTemplate[] = [
  {
    id: "CASH_DRAWER",
    pillar: "TREASURY",
    pillarLabel: "Argent & Banques",
    label: "Caisse ou Coffre en Espèces",
    shortHelp: "Pour suivre l'argent liquide d'un guichet, d'une succursale ou d'un coffre.",
    exampleNames: ["Caisse Guichet Delmas HTG", "Coffre Principal USD", "Petite Caisse Bureau"],
    classId: "1",
    prefix: "10",
    recommendedType: "POSTING",
    requiresExplicitCurrency: true,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Actifs (Trésorerie disponible)",
    usageRulePlain: "Augmente au Débit quand vous encaissez, diminue au Crédit quand vous décaissez.",
    antiMistakeTip: "Créez toujours un compte séparé pour HTG et pour USD afin d'éviter les mélanges de devises."
  },
  {
    id: "BANK_ACCOUNT",
    pillar: "TREASURY",
    pillarLabel: "Argent & Banques",
    label: "Compte Bancaire",
    shortHelp: "Compte courant ou épargne ouvert auprès d'une banque (Sogebank, Unibank, BUH...).",
    exampleNames: ["Banque Sogebank HTG", "Banque Unibank USD", "Compte Dépôt Entreprise"],
    classId: "1",
    prefix: "11",
    recommendedType: "POSTING",
    requiresExplicitCurrency: true,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Actifs (Banques)",
    usageRulePlain: "Augmente au Débit (dépôts, virements reçus) et diminue au Crédit (paiements, frais).",
    antiMistakeTip: "Choisissez exactement la devise du relevé bancaire (HTG ou USD)."
  },
  {
    id: "MOBILE_CLEARING",
    pillar: "TREASURY",
    pillarLabel: "Argent & Banques",
    label: "Mobile Money / Terminal Carte / Compensation",
    shortHelp: "MonCash, NatCash, TPE carte bancaire ou fonds en attente de règlement.",
    exampleNames: ["Portefeuille MonCash Pro HTG", "Terminal POS Cartes USD", "NatCash Entreprise HTG"],
    classId: "1",
    prefix: "129",
    recommendedType: "POSTING",
    requiresExplicitCurrency: true,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Actifs (Compensation & Portefeuilles)",
    usageRulePlain: "Reçoit les encaissements numériques au Débit avant virement vers votre banque.",
    antiMistakeTip: "Exige une devise stricte (HTG ou USD) comme toute liquidité sensible."
  },
  {
    id: "CUSTOMER_RECEIVABLE",
    pillar: "ASSETS_CLIENTS",
    pillarLabel: "Clients, Stocks & Matériel",
    label: "Créance Client / Argent à Recevoir / Stock",
    shortHelp: "Factures clients à encaisser plus tard, prêts accordés ou valeur de stock.",
    exampleNames: ["Clients Crédit Entreprise", "Stock Marchandises Boutique", "Créances Partenaires"],
    classId: "1",
    prefix: "12",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Actifs Circulants",
    usageRulePlain: "Augmente au Débit quand le client vous doit de l'argent, diminue au Crédit quand il paie.",
    antiMistakeTip: "Ne confondez pas avec les ventes (Classe 4) : ici on suit ce qui reste dû."
  },
  {
    id: "STAFF_ADVANCE",
    pillar: "ASSETS_CLIENTS",
    pillarLabel: "Clients, Stocks & Matériel",
    label: "Avance ou Prêt au Personnel",
    shortHelp: "Avances sur salaire ou prêts temporaires accordés aux employés.",
    exampleNames: ["Avances sur Salaire Personnel", "Prêts Employés Remboursables"],
    classId: "1",
    prefix: "13",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Actifs Circulants (Personnel)",
    usageRulePlain: "Augmente au Débit lors du versement de l'avance, diminue au Crédit lors de la retenue paie.",
    antiMistakeTip: "N'utilisez pas la Classe 6 (Salaires) pour une avance remboursable."
  },
  {
    id: "FIXED_ASSET",
    pillar: "ASSETS_CLIENTS",
    pillarLabel: "Clients, Stocks & Matériel",
    label: "Matériel, Véhicule & Équipement Durable",
    shortHelp: "Biens durables de l'entreprise : ordinateurs, génératrice, mobilier, véhicules.",
    exampleNames: ["Matériel Informatique", "Véhicules de Livraison", "Équipement & Mobilier Bureau"],
    classId: "1",
    prefix: "15",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Actifs Immobilisés",
    usageRulePlain: "Augmente au Débit lors de l'acquisition d'un bien durable.",
    antiMistakeTip: "Réservé aux biens durables ; les petites fournitures jetables vont en Classe 6."
  },
  {
    id: "SUPPLIER_PAYABLE",
    pillar: "LIABILITIES_EQUITY",
    pillarLabel: "Dettes, Taxes & Capital",
    label: "Dette Fournisseur / Facture à Payer",
    shortHelp: "Sommes dues aux fournisseurs ou prestataires achetés à crédit.",
    exampleNames: ["Fournisseurs Locaux HTG", "Fournisseurs Importation USD", "Factures Électricité à Payer"],
    classId: "2",
    prefix: "20",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Passifs à Court Terme",
    usageRulePlain: "Augmente au Crédit quand une dette naît, diminue au Débit quand vous payez le fournisseur.",
    antiMistakeTip: "Un achat payé comptant ne passe pas par ici s'il est réglé immédiatement."
  },
  {
    id: "TAX_PAYABLE",
    pillar: "LIABILITIES_EQUITY",
    pillarLabel: "Dettes, Taxes & Capital",
    label: "Impôts, Taxes & Cotisations Sociales à Payer",
    shortHelp: "TVA / TCA, IRI, ONA, OFATMA ou autres taxes collectées à reverser à l'État.",
    exampleNames: ["TCA / TVA à Reverser DGI", "Cotisations ONA à Payer", "Retenues IRI Personnel"],
    classId: "2",
    prefix: "22",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Passifs Fiscaux & Sociaux",
    usageRulePlain: "Augmente au Crédit quand la taxe est due, diminue au Débit lors du paiement à l'État.",
    antiMistakeTip: "Distinguez les taxes à reverser (Classe 2) des charges d'impôts de l'entreprise."
  },
  {
    id: "CLIENT_DEPOSIT_LOAN",
    pillar: "LIABILITIES_EQUITY",
    pillarLabel: "Dettes, Taxes & Capital",
    label: "Dépôt Client, Acompte Reçu ou Emprunt",
    shortHelp: "Fonds confiés par des clients (épargne/acomptes) ou prêts bancaires reçus.",
    exampleNames: ["Acomptes Clients Reçus", "Emprunt Bancaire Moyen Terme", "Dépôts Épargne Membres"],
    classId: "2",
    prefix: "24",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Bilan — Passifs & Engagements",
    usageRulePlain: "Augmente au Crédit quand vous recevez l'avance ou le prêt, diminue au Débit au remboursement.",
    antiMistakeTip: "Un prêt reçu n'est pas un chiffre d'affaires (Classe 4) : il doit être remboursé."
  },
  {
    id: "EQUITY_CAPITAL",
    pillar: "LIABILITIES_EQUITY",
    pillarLabel: "Dettes, Taxes & Capital",
    label: "Capital Social / Apport des Associés",
    shortHelp: "Argent ou biens investis durablement par le propriétaire ou les actionnaires.",
    exampleNames: ["Apport Capital Fondateur", "Compte Courant Associés", "Réserves Statutaires"],
    classId: "3",
    prefix: "30",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "ANY",
    statementBucket: "Bilan — Capitaux Propres",
    usageRulePlain: "Augmente au Crédit lors d'un nouvel apport de capital par les propriétaires.",
    antiMistakeTip: "Un apport du propriétaire n'est pas une vente ni un revenu d'activité."
  },
  {
    id: "SALES_GOODS",
    pillar: "OPERATIONS_PNL",
    pillarLabel: "Ventes, Achats & Dépenses",
    label: "Revenu — Vente de Marchandises",
    shortHelp: "Recettes provenant de la vente de produits physiques ou marchandises.",
    exampleNames: ["Ventes Boutique Comptant HTG", "Ventes Gros USD", "Ventes Boissons & Snacks"],
    classId: "4",
    prefix: "40",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Compte de Résultat — Chiffre d'Affaires",
    usageRulePlain: "Augmente au Crédit à chaque vente (la contrepartie est débitée en Caisse/Banque/Client).",
    antiMistakeTip: "N'enregistrez jamais une dépense ou un retrait sur un compte de Classe 4."
  },
  {
    id: "SERVICES_REVENUE",
    pillar: "OPERATIONS_PNL",
    pillarLabel: "Ventes, Achats & Dépenses",
    label: "Revenu — Prestation de Services",
    shortHelp: "Recettes de services, réparations, soins, consultations, abonnements ou honoraires.",
    exampleNames: ["Prestations Coiffure & Soins", "Honoraires Conseil & Formation", "Réparations Techniques"],
    classId: "4",
    prefix: "41",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Compte de Résultat — Prestations & Services",
    usageRulePlain: "Augmente au Crédit lorsqu'un service est facturé ou encaissé.",
    antiMistakeTip: "Utilisez ce compte pour les services rendus à vos clients, jamais pour vos achats."
  },
  {
    id: "COMMISSIONS_REVENUE",
    pillar: "OPERATIONS_PNL",
    pillarLabel: "Ventes, Achats & Dépenses",
    label: "Revenu — Commissions, Transferts & Intérêts",
    shortHelp: "Commissions sur transferts d'argent, frais facturés ou intérêts perçus.",
    exampleNames: ["Commissions Transferts Internationaux", "Frais de Service Guichet", "Intérêts Perçus"],
    classId: "4",
    prefix: "42",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "HTG",
    statementBucket: "Compte de Résultat — Commissions & Produits",
    usageRulePlain: "Augmente au Crédit pour chaque commission ou frais gagné par l'entreprise.",
    antiMistakeTip: "Séparez les commissions que vous gagnez (42xx) de celles que vous payez (61xx)."
  },
  {
    id: "PURCHASES_COGS",
    pillar: "OPERATIONS_PNL",
    pillarLabel: "Ventes, Achats & Dépenses",
    label: "Achat de Marchandises / Stock à Revendre",
    shortHelp: "Coût direct des produits achetés pour être revendus ou matières premières.",
    exampleNames: ["Achats Marchandises Importées", "Approvisionnement Matières Premières", "Fret & Douane Marchandises"],
    classId: "5",
    prefix: "50",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "ANY",
    statementBucket: "Compte de Résultat — Coût des Ventes",
    usageRulePlain: "Augmente au Débit lors de l'achat de marchandises destinées à la revente.",
    antiMistakeTip: "Les frais généraux (loyer, électricité, bureau) vont en Classe 6, pas en Classe 5."
  },
  {
    id: "OPERATING_EXPENSE",
    pillar: "OPERATIONS_PNL",
    pillarLabel: "Ventes, Achats & Dépenses",
    label: "Dépense — Salaires, Loyer, Énergie & Bureau",
    shortHelp: "Dépenses courantes de fonctionnement : loyer, EDH/carburant, internet, salaires.",
    exampleNames: ["Loyer Local Principal", "Carburant & Électricité EDH", "Fournitures de Bureau"],
    classId: "6",
    prefix: "60",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "ANY",
    statementBucket: "Compte de Résultat — Charges d'Exploitation",
    usageRulePlain: "Augmente au Débit à chaque dépense engagée pour faire tourner l'entreprise.",
    antiMistakeTip: "N'utilisez pas ce compte pour des achats de matériel durable (Classe 1) ou remboursement de prêt (Classe 2)."
  },
  {
    id: "BANK_ADMIN_FEES",
    pillar: "OPERATIONS_PNL",
    pillarLabel: "Ventes, Achats & Dépenses",
    label: "Dépense — Frais Bancaires, Transport & Marketing",
    shortHelp: "Frais de tenue de compte bancaire, publicité, déplacements ou honoraires externes.",
    exampleNames: ["Frais Bancaires & Commissions TPE", "Marketing & Publicité Réseaux", "Transport & Livraison"],
    classId: "6",
    prefix: "61",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "ANY",
    statementBucket: "Compte de Résultat — Frais Généraux & Bancaires",
    usageRulePlain: "Augmente au Débit lors de la facturation ou du prélèvement du frais.",
    antiMistakeTip: "Idéal pour isoler vos frais bancaires et marketing du loyer et des salaires."
  },
  {
    id: "GROUP_HEADER",
    pillar: "STRUCTURE",
    pillarLabel: "Dossiers & Expert",
    label: "Dossier / Catégorie de Regroupement (HEADER)",
    shortHelp: "Crée un titre de section (ex. 1500 IMMOBILISATIONS) pour organiser vos sous-comptes.",
    exampleNames: ["IMMOBILISATIONS ET MATÉRIEL", "FRAIS MARKETING ET COMMERCIAL", "DETTES FISCALES"],
    classId: "1",
    prefix: "15",
    recommendedType: "HEADER",
    requiresExplicitCurrency: false,
    defaultCurrency: "ANY",
    statementBucket: "Structure — Dossier de regroupement (non imputable)",
    usageRulePlain: "Ne reçoit jamais d'écriture directe : sert uniquement à regrouper des sous-comptes dans les états financiers.",
    antiMistakeTip: "Choisissez « Compte Opérationnel » si vous voulez enregistrer des transactions dedans."
  },
  {
    id: "EXPERT_CUSTOM",
    pillar: "STRUCTURE",
    pillarLabel: "Dossiers & Expert",
    label: "Mode Avancé — Choix Direct Classe 1 à 9",
    shortHelp: "Pour comptes financiers (7), spéciaux (8), analytiques (9) ou personnalisation libre.",
    exampleNames: ["Intérêts sur Emprunts (70xx)", "Charges Exceptionnelles (80xx)", "Suivi Analytique Projet (90xx)"],
    classId: "7",
    prefix: "70",
    recommendedType: "POSTING",
    requiresExplicitCurrency: false,
    defaultCurrency: "ANY",
    statementBucket: "Selon la classe sélectionnée (1 à 9)",
    usageRulePlain: "Le code est généré automatiquement dans la classe choisie et contrôlé contre tout doublon.",
    antiMistakeTip: "Vérifiez la classe comptable avant de valider."
  }
];

export class ChartOfAccountsGuideEngine {
  public static getTemplateById(id: string): AccountIntentTemplate | undefined {
    return ACCOUNT_INTENT_TEMPLATES.find((t) => t.id === id);
  }

  /**
   * Suggests the best existing HEADER parent account for a given class & prefix.
   */
  public static suggestParentHeader(
    existingAccounts: ChartOfAccountItem[],
    classId: AccountClassId,
    prefix?: string
  ): { parentCode: string; headerAccount?: ChartOfAccountItem } {
    const headersInClass = existingAccounts
      .filter((a) => a.type === "HEADER" && a.classId === classId)
      .sort((a, b) => a.code.localeCompare(b.code));

    const twoDigit = (prefix && prefix.length >= 2 ? prefix.slice(0, 2) : `${classId}0`);
    const exactBlockHeader = headersInClass.find((h) => h.code.startsWith(twoDigit));
    if (exactBlockHeader) {
      return { parentCode: exactBlockHeader.code, headerAccount: exactBlockHeader };
    }

    const rootHeader = headersInClass.find((h) => h.code === `${classId}000`) || headersInClass[0];
    if (rootHeader) {
      return { parentCode: rootHeader.code, headerAccount: rootHeader };
    }

    return { parentCode: `${twoDigit}00`, headerAccount: undefined };
  }

  /**
   * Automatically generates the next conflict-free decimal account code
   * based on classId, type, prefix/parentHeader, and existing business accounts.
   */
  public static generateNextAvailableCode(params: {
    existingAccounts: ChartOfAccountItem[];
    classId: AccountClassId;
    type: "HEADER" | "POSTING";
    prefix?: string;
    parentCode?: string;
  }): GeneratedCodeResult {
    const { existingAccounts, classId, type, prefix, parentCode } = params;
    const existingSet = new Set(
      existingAccounts.map((a) => String(a.code || "").trim()).filter(Boolean)
    );

    const sanitizedPrefix =
      prefix && /^\d+$/.test(prefix) && prefix.startsWith(classId) ? prefix : undefined;
    const parentPrefix =
      parentCode && /^\d{4,}$/.test(parentCode) && parentCode.startsWith(classId)
        ? parentCode.slice(0, 2)
        : undefined;

    if (type === "HEADER") {
      const candidatePrefixes: string[] = [];
      if (sanitizedPrefix && sanitizedPrefix.length >= 2) {
        candidatePrefixes.push(sanitizedPrefix.slice(0, 2));
      } else if (parentPrefix) {
        candidatePrefixes.push(parentPrefix);
      }

      // Standard 4-digit hundred blocks: x000, x100, ..., x900
      for (const p of candidatePrefixes) {
        const blockCode = `${p}00`;
        if (!existingSet.has(blockCode)) {
          return {
            code: blockCode,
            prefixUsed: p,
            suggestedParentCode: `${classId}000`,
            rationale: `Dossier de regroupement ${blockCode} disponible dans la Classe ${classId}.`
          };
        }
      }

      for (let digit = 0; digit <= 9; digit++) {
        const blockCode = `${classId}${digit}00`;
        if (!existingSet.has(blockCode)) {
          return {
            code: blockCode,
            prefixUsed: `${classId}${digit}`,
            suggestedParentCode: `${classId}000`,
            rationale: `Prochain bloc de regroupement disponible (${blockCode}) dans la Classe ${classId}.`
          };
        }
      }

      // 5-digit fallback if all 10 hundred-blocks are occupied
      for (let sub = 10; sub <= 99; sub++) {
        const blockCode = `${classId}${sub}00`;
        if (!existingSet.has(blockCode)) {
          return {
            code: blockCode,
            prefixUsed: `${classId}${sub}`,
            suggestedParentCode: `${classId}000`,
            rationale: `Bloc étendu ${blockCode} attribué automatiquement.`
          };
        }
      }
    }

    // POSTING account code generation
    const familyPrefix = sanitizedPrefix || parentPrefix || `${classId}0`;
    const avoid129SensitiveLeak = familyPrefix === "12";
    const avoid39System = familyPrefix === "39";

    const isAllowedAutoCode = (candidate: string): boolean => {
      if (existingSet.has(candidate)) return false;
      if (RESERVED_SYSTEM_CODES.has(candidate)) return false;
      if (avoid129SensitiveLeak && candidate.startsWith("129")) return false;
      if (!avoid39System && candidate.startsWith("39")) return false;
      return true;
    };

    const parentSuggestion = this.suggestParentHeader(existingAccounts, classId, familyPrefix);
    const resolvedParent = parentCode && parentCode.startsWith(classId)
      ? parentCode
      : parentSuggestion.parentCode;

    // 3-digit prefix (e.g. "129" for Mobile Money / Compensation)
    if (familyPrefix.length === 3) {
      for (let d = 1; d <= 9; d++) {
        const candidate = `${familyPrefix}${d}`;
        if (isAllowedAutoCode(candidate)) {
          return {
            code: candidate,
            prefixUsed: familyPrefix,
            suggestedParentCode: resolvedParent,
            rationale: `Sous-famille ${familyPrefix}x — premier code libre ${candidate}.`
          };
        }
      }
      for (let n = 10; n <= 99; n++) {
        const candidate = `${familyPrefix}${n}`;
        if (isAllowedAutoCode(candidate)) {
          return {
            code: candidate,
            prefixUsed: familyPrefix,
            suggestedParentCode: resolvedParent,
            rationale: `Extension 5 chiffres dans la famille ${familyPrefix} — code libre ${candidate}.`
          };
        }
      }
    }

    // 2-digit prefix (e.g. "10", "11", "40", "60"): prefer clean steps of 10 (xx10, xx20... xx90)
    const twoDigit = familyPrefix.slice(0, 2);
    for (let step = 10; step <= 90; step += 10) {
      const candidate = `${twoDigit}${String(step).padStart(2, "0")}`;
      if (isAllowedAutoCode(candidate)) {
        return {
          code: candidate,
          prefixUsed: twoDigit,
          suggestedParentCode: resolvedParent,
          rationale: `Famille ${twoDigit}xx (Classe ${classId}) — prochain code séquentiel libre ${candidate}.`
        };
      }
    }

    // If all 10er slots are taken, fill intermediate 4-digit codes (xx11..xx99)
    for (let num = 11; num <= 99; num++) {
      if (num % 10 === 0) continue; // already checked xx10..xx90 and skip xx00
      const candidate = `${twoDigit}${String(num).padStart(2, "0")}`;
      if (isAllowedAutoCode(candidate)) {
        return {
          code: candidate,
          prefixUsed: twoDigit,
          suggestedParentCode: resolvedParent,
          rationale: `Famille ${twoDigit}xx — créneau intermédiaire disponible ${candidate}.`
        };
      }
    }

    // 5-digit sub-accounts fallback if entire 4-digit block is full
    for (let ext = 101; ext <= 999; ext++) {
      const candidate = `${twoDigit}${ext}`;
      if (isAllowedAutoCode(candidate)) {
        return {
          code: candidate,
          prefixUsed: twoDigit,
          suggestedParentCode: resolvedParent,
          rationale: `Extension 5 chiffres dans la famille ${twoDigit}xx — code libre ${candidate}.`
        };
      }
    }

    return {
      code: `${classId}${Date.now().toString().slice(-5)}`,
      prefixUsed: twoDigit,
      suggestedParentCode: resolvedParent,
      rationale: "Code unique de secours généré automatiquement."
    };
  }

  /**
   * Detects obvious semantic mismatches between account name and chosen class
   * to prevent non-accountants from putting e.g. a Cash account into Expenses.
   */
  public static detectSemanticMismatchWarning(
    name: string,
    classId: AccountClassId,
    type: "HEADER" | "POSTING"
  ): SemanticMismatchWarning | null {
    if (type === "HEADER") return null;
    const lower = (name || "").trim().toLowerCase();
    if (lower.length < 3) return null;

    if ((lower.includes("caisse") || lower.includes("coffre")) && classId !== "1") {
      return {
        message: "Le libellé mentionne une caisse ou un coffre : ce type de compte appartient normalement à la Classe 1 (Actifs / Trésorerie).",
        suggestedTemplateId: "CASH_DRAWER",
        suggestedTemplateLabel: "Caisse ou Coffre en Espèces (10xx)"
      };
    }

    if ((lower.includes("banque") || lower.includes("sogebank") || lower.includes("unibank")) && classId !== "1" && classId !== "6") {
      return {
        message: "Le libellé mentionne une banque : s'il s'agit d'un compte bancaire, utilisez la Classe 1 (11xx) ; pour des frais bancaires, la Classe 6 (61xx).",
        suggestedTemplateId: "BANK_ACCOUNT",
        suggestedTemplateLabel: "Compte Bancaire (11xx)"
      };
    }

    if ((lower.includes("moncash") || lower.includes("natcash")) && classId !== "1") {
      return {
        message: "Un portefeuille MonCash / NatCash d'encaissement est un actif de trésorerie (Classe 1 — 129x).",
        suggestedTemplateId: "MOBILE_CLEARING",
        suggestedTemplateLabel: "Mobile Money / Compensation (129x)"
      };
    }

    if ((lower.includes("vente") || lower.includes("recette") || lower.includes("chiffre d'affaires")) && classId !== "4") {
      return {
        message: "Le libellé décrit une vente ou recette : cela doit normalement être classé en Classe 4 (Produits / Revenus) pour apparaître dans vos ventes.",
        suggestedTemplateId: "SALES_GOODS",
        suggestedTemplateLabel: "Revenu — Vente de Marchandises (40xx)"
      };
    }

    if ((lower.includes("loyer") || lower.includes("salaire") || lower.includes("électricité") || lower.includes("carburant") || lower.includes("dépense")) && classId !== "6" && classId !== "2") {
      return {
        message: "Le libellé décrit une dépense de fonctionnement : utilisez la Classe 6 (Charges d'Exploitation) afin de ne pas fausser votre bénéfice.",
        suggestedTemplateId: "OPERATING_EXPENSE",
        suggestedTemplateLabel: "Dépense — Salaires, Loyer & Fonctionnement (60xx)"
      };
    }

    if (lower.includes("fournisseur") && classId !== "2" && classId !== "5") {
      return {
        message: "Un compte fournisseur (dettes à payer) appartient normalement à la Classe 2 (20xx).",
        suggestedTemplateId: "SUPPLIER_PAYABLE",
        suggestedTemplateLabel: "Dette Fournisseur (20xx)"
      };
    }

    if ((lower.includes("capital") || lower.includes("apport associé")) && classId !== "3") {
      return {
        message: "Un apport de capital appartient à la Classe 3 (Capitaux Propres — 30xx).",
        suggestedTemplateId: "EQUITY_CAPITAL",
        suggestedTemplateLabel: "Capital Social / Apport (30xx)"
      };
    }

    return null;
  }

  /**
   * Full synchronous form validation before saving a Chart of Accounts item.
   */
  public static validateAccountInput(params: {
    accounts: ChartOfAccountItem[];
    isEditing: boolean;
    editingCode?: string;
    code: string;
    name: string;
    classId: AccountClassId;
    type: "HEADER" | "POSTING";
    currency: "HTG" | "USD" | "ANY";
    parentCode?: string;
  }): AccountFormValidationResult {
    const { accounts, isEditing, editingCode, code, name, classId, type, currency, parentCode } = params;
    const trimmedCode = (code || "").trim();
    const trimmedName = (name || "").trim();
    const errors: string[] = [];

    let codeError: string | undefined;
    let nameError: string | undefined;
    let currencyError: string | undefined;
    let duplicateError: string | undefined;

    if (!trimmedCode || trimmedCode.length < 4 || trimmedCode.length > 8) {
      codeError = "Le code comptable doit comporter entre 4 et 8 chiffres.";
    } else if (!/^\d+$/.test(trimmedCode)) {
      codeError = "Le code comptable doit contenir uniquement des chiffres.";
    } else if (trimmedCode.charAt(0) !== classId) {
      codeError = `Le code [${trimmedCode}] doit commencer par [${classId}] pour correspondre à la Classe ${classId}.`;
    } else if (parentCode && parentCode === trimmedCode) {
      codeError = "Un compte ne peut pas être son propre dossier parent.";
    }

    if (codeError) errors.push(codeError);

    // Duplicate check (strictly blocks creating a second account with an existing code)
    const duplicate = accounts.find(
      (a) => a.code === trimmedCode && (!isEditing || trimmedCode !== editingCode)
    );
    if (duplicate) {
      duplicateError = `Le code [${trimmedCode}] existe déjà (« ${duplicate.name} »). Utilisez un autre code pour éviter tout écrasement.`;
      errors.push(duplicateError);
    }

    if (!trimmedName || trimmedName.length < 3) {
      nameError = "Saisissez un intitulé clair d'au moins 3 caractères.";
      errors.push(nameError);
    }

    const isSensitive = isSensitiveLiquidityAccount(trimmedCode);
    if (type === "POSTING" && isSensitive && (!currency || currency === "ANY")) {
      currencyError = "Tout compte de trésorerie, banque ou compensation (10xx, 11xx, 129x, 19xx, 29xx) exige une devise explicite (HTG ou USD).";
      errors.push(currencyError);
    }

    const semanticWarning = this.detectSemanticMismatchWarning(trimmedName, classId, type);

    return {
      isValid: errors.length === 0,
      errors,
      codeError,
      nameError,
      currencyError,
      duplicateError,
      semanticWarning
    };
  }

  /**
   * Builds a plain-French accounting coaching summary so non-accountants
   * understand how the new account behaves in reports and transactions.
   */
  public static getAccountingCoachingSummary(params: {
    code: string;
    classId: AccountClassId;
    type: "HEADER" | "POSTING";
    name: string;
  }): AccountingCoachingSummary {
    const { code, classId, type, name } = params;
    const classInfo = ACCOUNT_CLASS_NAMES[classId];
    const normalBalance = classInfo.normalBalance;
    const smartUsage = classifySmartUsage(type, code || `${classId}010`, name || "");
    const isSensitive = isSensitiveLiquidityAccount(code || "");

    const statementMap: Record<AccountClassId, string> = {
      "1": "Bilan — Actifs (Ce que l'entreprise possède)",
      "2": "Bilan — Passifs (Ce que l'entreprise doit)",
      "3": "Bilan — Capitaux Propres (Apports & résultats)",
      "4": "Compte de Résultat — Produits / Revenus (+)",
      "5": "Compte de Résultat — Achats & Coût des Ventes (-)",
      "6": "Compte de Résultat — Charges d'Exploitation (-)",
      "7": "Compte de Résultat — Charges Financières (-)",
      "8": "Compte de Résultat — Éléments Spéciaux",
      "9": "Suivi Analytique & Inventaire"
    };

    const smartUsageLabels: Record<SmartAccountUsage, string> = {
      business: "Opérations courantes & Guichet",
      journal: "Journal Comptable & Écritures de gestion",
      header: "Dossier de regroupement (non imputable)",
      system: "Compte technique réservé au système"
    };

    const debitNormal = normalBalance === "DEBIT";
    const debitEffect = debitNormal ? "Augmente (+)" : "Diminue (-)";
    const creditEffect = debitNormal ? "Diminue (-)" : "Augmente (+)";

    const imputationRule =
      type === "HEADER"
        ? "Compte dossier uniquement : regroupe les sous-comptes dans la balance, interdit en saisie directe."
        : debitNormal
        ? `Ce compte augmente lorsqu'il est DÉBITÉ et diminue lorsqu'il est CRÉDITÉ (${classInfo.name}).`
        : `Ce compte augmente lorsqu'il est CRÉDITÉ et diminue lorsqu'il est DÉBITÉ (${classInfo.name}).`;

    return {
      classLabel: classInfo.name,
      statementLabel: statementMap[classId],
      normalBalance,
      normalBalancePlain: debitNormal ? "Débiteur (Actif / Charge)" : "Créditeur (Passif / Produit)",
      debitEffect,
      creditEffect,
      smartUsage,
      smartUsageLabel: smartUsageLabels[smartUsage],
      isSensitive,
      imputationRule
    };
  }
}
