import React, { useState, useEffect, useMemo } from "react";
import {
  X,
  Plus,
  Save,
  AlertTriangle,
  CheckCircle2,
  Sparkles,
  ArrowUpRight,
  ArrowDownLeft,
  MinusCircle,
  Lock,
  Unlock,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Wand2
} from "lucide-react";
import {
  TransactionTypeItem,
  TransactionTypeCategory,
  OperationalProfile
} from "../../types/transactionTypes";
import {
  DEFAULT_SYSTEM_TRANSACTION_TYPES,
  TransactionMappingEngine
} from "../../services/cash/transactionMappingEngine";
import { TransactionTypeRepository } from "../../repositories/TransactionTypeRepository";
import { ChartOfAccountsRepository, ChartOfAccountItem } from "../../repositories/accounting/ChartOfAccountsRepository";
import { toast } from "sonner";

interface TransactionTypeEditorDialogProps {
  isOpen: boolean;
  onClose: () => void;
  businessId: string;
  currentRole: string;
  initialData?: TransactionTypeItem | null;
  existingTypes?: TransactionTypeItem[];
  onSaved: (item: TransactionTypeItem) => void;
}

const CATEGORY_OPTIONS: { id: TransactionTypeCategory; label: string; hint: string }[] = [
  { id: "Sales", label: "Ventes (Encaissement +1)", hint: "Vente de marchandises / produits" },
  { id: "Services", label: "Prestations de Services (+1)", hint: "Services, soins, réparations, honoraires" },
  { id: "Money Transfer", label: "Transfert d'Argent (±1)", hint: "Dépôt, retrait, envoi ou paiement transfert" },
  { id: "Mobile Transfer", label: "Mobile Money / Recharge (±1)", hint: "MonCash, NatCash, recharge mobile" },
  { id: "Currency Exchange", label: "Change de Devises (FX)", hint: "Achat / vente entre HTG et USD" },
  { id: "Operating Expenses", label: "Dépenses d'Exploitation (-1)", hint: "Fournitures, loyer, électricité, frais" },
  { id: "Internal Transfers", label: "Virements Internes (0)", hint: "Mouvement entre caisse et coffre (1910)" },
  { id: "Clearing", label: "Compensation / Clearing (0)", hint: "Régularisation / écarts de caisse (2910)" },
  { id: "Other", label: "Autre Opération", hint: "Opération comptable personnalisée" }
];

const PROFILES: { id: OperationalProfile; label: string }[] = [
  { id: "vendeur", label: "Vendeur (Ventes uniquement)" },
  { id: "polyvalent", label: "Polyvalent (Ventes & Services)" },
  { id: "teller", label: "Caissier / Teller (Opérations de Caisse)" }
];

const CANONICAL_PROFILE_SET = new Set<OperationalProfile>(["vendeur", "polyvalent", "teller"]);

const COMMON_ACCOUNTS = [
  { code: "1010", name: "Caisse HTG Guichet", class: "1" },
  { code: "1020", name: "Caisse USD Guichet", class: "1" },
  { code: "1111", name: "Caisse Physique Monnaie Nationale (HTG)", class: "1" },
  { code: "1121", name: "Caisse Physique Monnaie Étrangère (USD)", class: "1" },
  { code: "1200", name: "Comptes de Dépôt / Créances Clients", class: "1" },
  { code: "1300", name: "Avances au Personnel", class: "1" },
  { code: "1910", name: "Compte de Virement Interne de Fonds", class: "1" },
  { code: "2400", name: "Compte d'Attente Transferts à Payer", class: "2" },
  { code: "2910", name: "Compte de Clearing / Compensation Interne", class: "2" },
  { code: "4000", name: "Produits de Ventes de Marchandises", class: "4" },
  { code: "4010", name: "Ventes de Marchandises HTG", class: "4" },
  { code: "4020", name: "Ventes de Marchandises USD", class: "4" },
  { code: "4100", name: "Produits des Prestations de Services", class: "4" },
  { code: "4200", name: "Produits de Ventes de Crédits Mobiles", class: "4" },
  { code: "5010", name: "Achats Stock Marchandises", class: "5" },
  { code: "6010", name: "Charges d'Exploitation et Fournitures", class: "6" },
  { code: "6020", name: "Frais Généraux et Services Extérieurs", class: "6" },
  { code: "6500", name: "Frais Bancaires et Commissions", class: "6" }
];

export const TransactionTypeEditorDialog: React.FC<TransactionTypeEditorDialogProps> = ({
  isOpen,
  onClose,
  businessId,
  currentRole,
  initialData,
  existingTypes = [],
  onSaved
}) => {
  const isEditing = Boolean(initialData?.id);

  const existingCodes = useMemo(() => {
    const set = new Set<string>(DEFAULT_SYSTEM_TRANSACTION_TYPES.map((d) => d.code));
    existingTypes.forEach((t) => {
      if (t?.code) set.add(String(t.code).trim());
    });
    return Array.from(set);
  }, [existingTypes]);

  const initialPreset = useMemo(() => {
    const initCat = initialData?.category || "Sales";
    const initCur = initialData?.currency || "ALL";
    const initDir: "IN" | "OUT" | "NEUTRAL" =
      initialData?.behavior === -1 ? "OUT" : initialData?.behavior === 0 ? "NEUTRAL" : "IN";
    return TransactionMappingEngine.getCategoryPreset({
      category: initCat,
      currency: initCur,
      direction: initDir
    });
  }, []);

  const initialGeneratedCode = useMemo(() => {
    if (initialData?.code) {
      return { code: initialData.code, rangeLabel: "Code existant" };
    }
    return TransactionMappingEngine.generateNextUniqueCode("Sales", existingCodes, "IN");
  }, []);

  const [code, setCode] = useState(() => initialGeneratedCode.code);
  const [codeRangeLabel, setCodeRangeLabel] = useState(() => initialGeneratedCode.rangeLabel);
  const [isCodeAuto, setIsCodeAuto] = useState(!isEditing);
  const [name, setName] = useState(initialData?.name || "");
  const [category, setCategory] = useState<TransactionTypeCategory>(initialData?.category || "Sales");
  const [direction, setDirection] = useState<"IN" | "OUT" | "NEUTRAL">(initialPreset.direction);
  const [currency, setCurrency] = useState<"HTG" | "USD" | "ALL">(initialData?.currency || "ALL");
  const [debitCode, setDebitCode] = useState(initialData?.debit_account_code || initialPreset.debitCode);
  const [debitName, setDebitName] = useState(initialData?.debit_account_name || initialPreset.debitName);
  const [creditCode, setCreditCode] = useState(initialData?.credit_account_code || initialPreset.creditCode);
  const [creditName, setCreditName] = useState(initialData?.credit_account_name || initialPreset.creditName);
  const [description, setDescription] = useState(initialData?.description || "");
  const [allowedProfiles, setAllowedProfiles] = useState<OperationalProfile[]>(() =>
    initialData?.allowedProfiles
      ? (initialData.allowedProfiles.filter((p) =>
          CANONICAL_PROFILE_SET.has(p as OperationalProfile)
        ) as OperationalProfile[])
      : initialPreset.allowedProfiles
  );
  const [isActive, setIsActive] = useState(initialData?.isActive !== false);
  const [isSaving, setIsSaving] = useState(false);
  const [chartAccounts, setChartAccounts] = useState<ChartOfAccountItem[]>([]);
  const [accountsManuallyEdited, setAccountsManuallyEdited] = useState(Boolean(initialData));
  const [showAdvancedAccounting, setShowAdvancedAccounting] = useState(false);

  useEffect(() => {
    if (isOpen && businessId) {
      ChartOfAccountsRepository.getAccountsByBusiness(businessId)
        .then((accs) => setChartAccounts(accs.filter((a) => a.type === "POSTING")))
        .catch((err) => console.warn("Error fetching accounts for editor:", err));
    }
  }, [isOpen, businessId]);

  const applyAutomaticPreset = (
    targetCategory: TransactionTypeCategory,
    targetCurrency: "HTG" | "USD" | "ALL",
    targetDirection: "IN" | "OUT" | "NEUTRAL",
    options?: { forceCode?: boolean; accountsSnapshot?: ChartOfAccountItem[] }
  ) => {
    const preset = TransactionMappingEngine.getCategoryPreset({
      category: targetCategory,
      currency: targetCurrency,
      direction: targetDirection,
      chartAccounts: options?.accountsSnapshot ?? chartAccounts
    });

    setDirection(preset.direction);
    setDebitCode(preset.debitCode);
    setDebitName(preset.debitName);
    setCreditCode(preset.creditCode);
    setCreditName(preset.creditName);
    setAllowedProfiles(preset.allowedProfiles);

    if (!isEditing && (isCodeAuto || options?.forceCode)) {
      const generated = TransactionMappingEngine.generateNextUniqueCode(
        targetCategory,
        existingCodes,
        preset.direction
      );
      setCode(generated.code);
      setCodeRangeLabel(generated.rangeLabel);
    }
  };

  useEffect(() => {
    if (!isOpen) return;

    if (initialData) {
      const initDir: "IN" | "OUT" | "NEUTRAL" =
        initialData.behavior === -1 ? "OUT" : initialData.behavior === 0 ? "NEUTRAL" : "IN";
      setCode(initialData.code || "");
      setCodeRangeLabel("Code existant");
      setIsCodeAuto(false);
      setName(initialData.name || "");
      setCategory(initialData.category || "Sales");
      setDirection(initDir);
      setCurrency(initialData.currency || "ALL");
      setDebitCode(initialData.debit_account_code || "1111");
      setDebitName(initialData.debit_account_name || "");
      setCreditCode(initialData.credit_account_code || "4000");
      setCreditName(initialData.credit_account_name || "");
      setDescription(initialData.description || "");
      setAllowedProfiles(
        (initialData.allowedProfiles || ["vendeur", "polyvalent"]).filter((p) =>
          CANONICAL_PROFILE_SET.has(p as OperationalProfile)
        ) as OperationalProfile[]
      );
      setIsActive(initialData.isActive !== false);
      setAccountsManuallyEdited(true);
      setShowAdvancedAccounting(false);
    } else {
      setIsCodeAuto(true);
      setName("");
      setCategory("Sales");
      setDirection("IN");
      setCurrency("ALL");
      setDescription("");
      setIsActive(true);
      setAccountsManuallyEdited(false);
      setShowAdvancedAccounting(false);

      const preset = TransactionMappingEngine.getCategoryPreset({
        category: "Sales",
        currency: "ALL",
        direction: "IN",
        chartAccounts
      });
      setDebitCode(preset.debitCode);
      setDebitName(preset.debitName);
      setCreditCode(preset.creditCode);
      setCreditName(preset.creditName);
      setAllowedProfiles(preset.allowedProfiles);

      const generated = TransactionMappingEngine.generateNextUniqueCode("Sales", existingCodes, "IN");
      setCode(generated.code);
      setCodeRangeLabel(generated.rangeLabel);
    }
  }, [initialData, isOpen]);

  // Keep accounts synchronized with loaded tenant Chart of Accounts before manual edits
  useEffect(() => {
    if (isOpen && !isEditing && !accountsManuallyEdited && chartAccounts.length > 0) {
      applyAutomaticPreset(category, currency, direction, {
        forceCode: false,
        accountsSnapshot: chartAccounts
      });
    }
  }, [chartAccounts, isOpen, isEditing, accountsManuallyEdited]);

  const activePreset = useMemo(
    () =>
      TransactionMappingEngine.getCategoryPreset({
        category,
        currency,
        direction,
        chartAccounts
      }),
    [category, currency, direction, chartAccounts]
  );

  // Smart real-time suggestion when user types a clear operation label in creation mode
  const smartSuggestion = useMemo(() => {
    if (isEditing || !name || name.trim().length < 4) return null;
    const rec = TransactionMappingEngine.recommendTransactionType("", name);
    if (rec.confidence < 0.85) return null;
    const targetDir: "IN" | "OUT" | "NEUTRAL" =
      rec.recommendedBehavior === -1 ? "OUT" : rec.recommendedBehavior === 0 ? "NEUTRAL" : "IN";
    if (rec.recommendedCategory === category && targetDir === direction) return null;
    return { ...rec, targetDir };
  }, [isEditing, name, category, direction]);

  if (!isOpen) return null;

  const flowInfo = TransactionMappingEngine.calculateFlowBehavior(debitCode, creditCode);

  const ruleValidation = TransactionMappingEngine.validateTransactionTypeRule({
    code,
    category,
    debitCode,
    creditCode,
    existingCodes,
    isEditing,
    originalCode: initialData?.code,
    isProtected: Boolean(initialData?.isProtected)
  });

  const handleCategoryChange = (nextCategory: TransactionTypeCategory) => {
    setCategory(nextCategory);
    if (!isEditing || !accountsManuallyEdited) {
      setAccountsManuallyEdited(false);
      const nextDir: "IN" | "OUT" | "NEUTRAL" =
        nextCategory === "Operating Expenses"
          ? "OUT"
          : nextCategory === "Internal Transfers" ||
            nextCategory === "Clearing" ||
            nextCategory === "Currency Exchange"
          ? "NEUTRAL"
          : "IN";
      applyAutomaticPreset(nextCategory, currency, nextDir, { forceCode: isCodeAuto });
    }
  };

  const handleCurrencyChange = (nextCurrency: "HTG" | "USD" | "ALL") => {
    setCurrency(nextCurrency);
    if (!isEditing && !accountsManuallyEdited) {
      applyAutomaticPreset(category, nextCurrency, direction, { forceCode: false });
    }
  };

  const handleDirectionChange = (nextDir: "IN" | "OUT" | "NEUTRAL") => {
    setDirection(nextDir);
    if (!isEditing) {
      setAccountsManuallyEdited(false);
      applyAutomaticPreset(category, currency, nextDir, { forceCode: isCodeAuto });
    }
  };

  const handleRegenerateCode = () => {
    if (isEditing) return;
    const generated = TransactionMappingEngine.generateNextUniqueCode(category, existingCodes, direction);
    setIsCodeAuto(true);
    setCode(generated.code);
    setCodeRangeLabel(generated.rangeLabel);
    toast.success(`Code unique régénéré : ${generated.code}`);
  };

  const handleRecommend = () => {
    if (!name.trim() && !code.trim()) {
      applyAutomaticPreset(category, currency, direction, { forceCode: !isEditing });
      toast.success("Paramètres comptables appliqués automatiquement selon la catégorie.");
      return;
    }
    const rec = TransactionMappingEngine.recommendTransactionType(code || creditCode, name || "Opération");
    const targetDir: "IN" | "OUT" | "NEUTRAL" =
      rec.recommendedBehavior === -1 ? "OUT" : rec.recommendedBehavior === 0 ? "NEUTRAL" : "IN";
    setCategory(rec.recommendedCategory);
    setAccountsManuallyEdited(false);
    applyAutomaticPreset(rec.recommendedCategory, currency, targetDir, { forceCode: !isEditing && isCodeAuto });
    toast.success(`Configuration automatique appliquée : ${rec.reasoning}`);
  };

  const handleSelectDebit = (accCode: string) => {
    setAccountsManuallyEdited(true);
    setDebitCode(accCode);
    const foundChart = chartAccounts.find((a) => a.code === accCode);
    if (foundChart) {
      setDebitName(foundChart.name);
      return;
    }
    const found = COMMON_ACCOUNTS.find((a) => a.code === accCode);
    if (found) setDebitName(found.name);
  };

  const handleSelectCredit = (accCode: string) => {
    setAccountsManuallyEdited(true);
    setCreditCode(accCode);
    const foundChart = chartAccounts.find((a) => a.code === accCode);
    if (foundChart) {
      setCreditName(foundChart.name);
      return;
    }
    const found = COMMON_ACCOUNTS.find((a) => a.code === accCode);
    if (found) setCreditName(found.name);
  };

  const toggleProfile = (p: OperationalProfile) => {
    if (!activePreset.availableProfiles.includes(p)) return;
    if (allowedProfiles.includes(p)) {
      setAllowedProfiles(allowedProfiles.filter((item) => item !== p));
    } else {
      setAllowedProfiles([...allowedProfiles, p]);
    }
  };

  const canEditTransactionTypes = ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER"].includes(
    (currentRole || "").trim().toUpperCase()
  );

  const accountPool = useMemo(() => {
    const map = new Map<string, { code: string; name: string }>();
    const source = chartAccounts.length > 0 ? chartAccounts : COMMON_ACCOUNTS;
    source.forEach((acc) => map.set(acc.code, { code: acc.code, name: acc.name }));
    COMMON_ACCOUNTS.forEach((acc) => {
      if (!map.has(acc.code)) map.set(acc.code, { code: acc.code, name: acc.name });
    });
    return Array.from(map.values()).sort((a, b) => a.code.localeCompare(b.code));
  }, [chartAccounts]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditTransactionTypes) {
      toast.error("Autorisation insuffisante pour enregistrer un type de transaction.");
      return;
    }
    if (!code.trim() || !name.trim()) {
      toast.error("Veuillez renseigner l'intitulé opérationnel.");
      return;
    }

    if (!ruleValidation.isValid) {
      setShowAdvancedAccounting(true);
      toast.error(ruleValidation.error);
      return;
    }

    const effectiveBehavior =
      category === "Currency Exchange" || category === "Internal Transfers" || category === "Clearing"
        ? activePreset.behavior
        : flowInfo.behavior;

    try {
      setIsSaving(true);
      const saved = await TransactionTypeRepository.upsertCompanyTransactionType(
        {
          id: initialData?.id,
          business_id: businessId,
          code: code.trim(),
          name: name.trim(),
          category,
          behavior: effectiveBehavior,
          currency,
          allowedProfiles,
          debit_account_code: debitCode.trim(),
          debit_account_name: debitName.trim(),
          credit_account_code: creditCode.trim(),
          credit_account_name: creditName.trim(),
          description: description.trim(),
          isActive,
          isSystemDefault: initialData?.isSystemDefault || false,
          isProtected: initialData?.isProtected || false
        },
        { role: currentRole }
      );

      toast.success(`Type de transaction [${saved.code} - ${saved.name}] enregistré avec succès.`);
      onSaved(saved);
      onClose();
    } catch (err: any) {
      toast.error(err?.message || "Erreur lors de l'enregistrement du type de transaction.");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-md p-4 overflow-y-auto">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-2xl shadow-2xl overflow-hidden my-8">
        <div className="flex items-center justify-between p-5 border-b border-slate-800 bg-slate-950/50">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-cyan-500/10 border border-cyan-500/20 text-cyan-400">
              <Plus className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-100">
                {initialData ? "Éditer le Type de Transaction" : "Nouveau Type de Transaction"}
              </h3>
              <p className="text-xs text-slate-400">
                Configuration automatique conforme aux normes comptables — aucune expertise comptable requise.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-200 rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5">
          {/* Guided Assistant Header */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-slate-950/60 p-3 rounded-xl border border-slate-800">
            <div className="flex items-center gap-2 text-xs text-slate-300">
              <Wand2 className="w-4 h-4 text-cyan-400 shrink-0" />
              <span>
                Choisissez la catégorie et le libellé : le code unique, les comptes et l'effet en caisse se configurent automatiquement.
              </span>
            </div>
            <button
              type="button"
              onClick={handleRecommend}
              className="px-3 py-1.5 rounded-lg bg-cyan-500/10 hover:bg-cyan-500/20 border border-cyan-500/30 text-cyan-300 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer shrink-0"
            >
              <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
              Auto-détecter
            </button>
          </div>

          {/* Primary User-Friendly Fields */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                1. Catégorie Métier *
              </label>
              <select
                value={category}
                disabled={Boolean(initialData?.isProtected)}
                onChange={(e) => handleCategoryChange(e.target.value as TransactionTypeCategory)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-cyan-500 disabled:opacity-50"
              >
                {CATEGORY_OPTIONS.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                2. Intitulé Opérationnel *
              </label>
              <input
                type="text"
                required
                placeholder="Ex. Vente de Boissons, Facture Électricité..."
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </div>

            {/* Smart 1-Click Classification Banner */}
            {smartSuggestion && (
              <div className="md:col-span-2 p-2.5 rounded-xl bg-cyan-500/10 border border-cyan-500/30 flex items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2 text-cyan-200">
                  <Sparkles className="w-4 h-4 text-cyan-400 shrink-0" />
                  <span>
                    Suggestion : « {name} » semble appartenir à{" "}
                    <strong>{smartSuggestion.recommendedCategory}</strong> ({smartSuggestion.reasoning})
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setCategory(smartSuggestion.recommendedCategory);
                    setAccountsManuallyEdited(false);
                    applyAutomaticPreset(
                      smartSuggestion.recommendedCategory,
                      currency,
                      smartSuggestion.targetDir,
                      { forceCode: isCodeAuto }
                    );
                  }}
                  className="px-2.5 py-1 rounded-lg bg-cyan-500 text-slate-950 font-bold text-[11px] hover:bg-cyan-400 transition shrink-0 cursor-pointer"
                >
                  Appliquer
                </button>
              </div>
            )}

            {/* Automatic Unique Code Field */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-[10px] uppercase font-bold text-slate-400">
                  Code Unique Automatique *
                </label>
                {!isEditing && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleRegenerateCode}
                      title="Regénérer le prochain code libre"
                      className="text-[10px] text-cyan-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" /> Regénérer
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsCodeAuto((prev) => !prev)}
                      className="text-[10px] text-slate-400 hover:text-slate-200 flex items-center gap-1 cursor-pointer"
                    >
                      {isCodeAuto ? (
                        <>
                          <Lock className="w-3 h-3 text-emerald-400" /> Auto
                        </>
                      ) : (
                        <>
                          <Unlock className="w-3 h-3 text-amber-400" /> Manuel
                        </>
                      )}
                    </button>
                  </div>
                )}
              </div>
              <div className="relative">
                <input
                  type="text"
                  required
                  readOnly={isCodeAuto || isEditing}
                  disabled={Boolean(initialData?.isProtected)}
                  placeholder="Généré automatiquement"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  className={`w-full bg-slate-950 border rounded-xl px-3 py-2 text-xs font-mono focus:outline-none ${
                    isCodeAuto || isEditing
                      ? "border-emerald-500/30 text-cyan-300 font-bold"
                      : "border-amber-500/40 text-slate-100 focus:border-cyan-500"
                  } disabled:opacity-50`}
                />
                <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[9px] font-mono px-1.5 py-0.5 rounded bg-slate-900 text-slate-400 border border-slate-800">
                  {codeRangeLabel}
                </span>
              </div>
            </div>

            {/* Currency */}
            <div>
              <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                3. Devise Applicable
              </label>
              <select
                value={currency}
                onChange={(e) => handleCurrencyChange(e.target.value as "HTG" | "USD" | "ALL")}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-cyan-500"
              >
                <option value="ALL">Toutes Devises (Multidevise)</option>
                <option value="HTG">HTG Uniquement</option>
                <option value="USD">USD Uniquement</option>
              </select>
            </div>
          </div>

          {/* Direction Selector for Categories that support Cash In vs Cash Out */}
          {activePreset.supportsDirectionToggle && !isEditing && (
            <div className="p-3.5 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
              <label className="block text-[10px] uppercase font-bold text-slate-400">
                Sens de l'Opération en Caisse (Configure les comptes automatiquement)
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => handleDirectionChange("IN")}
                  className={`px-3 py-2 rounded-xl text-xs font-semibold border flex items-center justify-center gap-1.5 transition cursor-pointer ${
                    direction === "IN"
                      ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                      : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                  }`}
                >
                  <ArrowDownLeft className="w-3.5 h-3.5" /> Entrée d'argent (+1)
                </button>
                <button
                  type="button"
                  onClick={() => handleDirectionChange("OUT")}
                  className={`px-3 py-2 rounded-xl text-xs font-semibold border flex items-center justify-center gap-1.5 transition cursor-pointer ${
                    direction === "OUT"
                      ? "bg-amber-500/15 border-amber-500/40 text-amber-300"
                      : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                  }`}
                >
                  <ArrowUpRight className="w-3.5 h-3.5" /> Sortie d'argent (-1)
                </button>
                {category === "Other" && (
                  <button
                    type="button"
                    onClick={() => handleDirectionChange("NEUTRAL")}
                    className={`px-3 py-2 rounded-xl text-xs font-semibold border flex items-center justify-center gap-1.5 transition cursor-pointer ${
                      direction === "NEUTRAL"
                        ? "bg-slate-700/40 border-slate-500 text-slate-200"
                        : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <MinusCircle className="w-3.5 h-3.5" /> Neutre (0)
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Automatic Cash Behavior & Double-Entry Summary Card */}
          <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                {flowInfo.behavior === 1 && (
                  <div className="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
                    <ArrowDownLeft className="w-5 h-5" />
                  </div>
                )}
                {flowInfo.behavior === -1 && (
                  <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-400">
                    <ArrowUpRight className="w-5 h-5" />
                  </div>
                )}
                {flowInfo.behavior === 0 && (
                  <div className="p-2 rounded-lg bg-slate-800 border border-slate-700 text-slate-400">
                    <MinusCircle className="w-5 h-5" />
                  </div>
                )}
                <div>
                  <p className="text-xs font-bold text-slate-200">
                    Comportement & Écriture Comptable Automatique
                  </p>
                  <p className="text-[11px] text-slate-400">
                    {accountsManuallyEdited ? flowInfo.label : activePreset.explanation}
                  </p>
                </div>
              </div>
              <span
                className={`px-2.5 py-1 rounded-full text-xs font-mono font-bold shrink-0 ${
                  flowInfo.behavior === 1
                    ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/30"
                    : flowInfo.behavior === -1
                    ? "bg-amber-500/10 text-amber-400 border border-amber-500/30"
                    : "bg-slate-800 text-slate-400 border border-slate-700"
                }`}
              >
                {flowInfo.behavior > 0 ? `+${flowInfo.behavior}` : flowInfo.behavior}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-800/80 text-[11px]">
              <div className="px-3 py-2 rounded-lg bg-slate-900/70 border border-slate-800/80 flex items-center justify-between gap-2">
                <span className="text-emerald-400 font-bold uppercase text-[10px]">Débit</span>
                <span className="font-mono text-slate-200 truncate">
                  {debitCode} — {debitName || "Compte Débit"}
                </span>
              </div>
              <div className="px-3 py-2 rounded-lg bg-slate-900/70 border border-slate-800/80 flex items-center justify-between gap-2">
                <span className="text-cyan-400 font-bold uppercase text-[10px]">Crédit</span>
                <span className="font-mono text-slate-200 truncate">
                  {creditCode} — {creditName || "Compte Crédit"}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between pt-1">
              {ruleValidation.isValid ? (
                <span className="text-[11px] text-emerald-400 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5" /> Conforme aux normes comptables
                </span>
              ) : (
                <span className="text-[11px] text-rose-400 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5" /> Règle comptable à corriger
                </span>
              )}

              <button
                type="button"
                onClick={() => setShowAdvancedAccounting((prev) => !prev)}
                className="text-[11px] text-slate-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Personnaliser les comptes (Avancé)</span>
                {showAdvancedAccounting ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>

          {!ruleValidation.isValid && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{ruleValidation.error}</span>
            </div>
          )}

          {/* Collapsible Advanced Accounting Mapping Section */}
          {(showAdvancedAccounting || !ruleValidation.isValid) && (
            <div className="space-y-3 pt-2 border-t border-slate-800">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Réglage Manuel Débit / Crédit (Plan Comptable)
                </h4>
                <button
                  type="button"
                  onClick={() => {
                    setAccountsManuallyEdited(false);
                    applyAutomaticPreset(category, currency, direction, { forceCode: false });
                    toast.success("Comptes réinitialisés selon la catégorie.");
                  }}
                  className="text-[11px] text-cyan-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" /> Réinitialiser selon norme
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Debit Account */}
                <div className="space-y-1.5 bg-slate-950/70 p-3 rounded-xl border border-slate-800">
                  <label className="block text-[10px] uppercase font-bold text-emerald-400">
                    Compte Débité *
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      required
                      disabled={Boolean(initialData?.isProtected)}
                      placeholder="1010"
                      value={debitCode}
                      onChange={(e) => {
                        setAccountsManuallyEdited(true);
                        setDebitCode(e.target.value.replace(/\D/g, "").slice(0, 8));
                      }}
                      className="w-24 bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 font-mono disabled:opacity-50"
                    />
                    <select
                      value={debitCode}
                      disabled={Boolean(initialData?.isProtected)}
                      onChange={(e) => handleSelectDebit(e.target.value)}
                      className="flex-1 bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-300 disabled:opacity-50"
                    >
                      {!accountPool.some((a) => a.code === debitCode) && (
                        <option value={debitCode}>{debitName || debitCode}</option>
                      )}
                      {accountPool.map((acc) => (
                        <option key={`deb_${acc.code}`} value={acc.code}>
                          {acc.code} - {acc.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="text"
                    placeholder="Intitulé du compte débité"
                    value={debitName}
                    onChange={(e) => {
                      setAccountsManuallyEdited(true);
                      setDebitName(e.target.value);
                    }}
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-300 mt-1"
                  />
                </div>

                {/* Credit Account */}
                <div className="space-y-1.5 bg-slate-950/70 p-3 rounded-xl border border-slate-800">
                  <label className="block text-[10px] uppercase font-bold text-cyan-400">
                    Compte Crédité *
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      required
                      disabled={Boolean(initialData?.isProtected)}
                      placeholder="4010"
                      value={creditCode}
                      onChange={(e) => {
                        setAccountsManuallyEdited(true);
                        setCreditCode(e.target.value.replace(/\D/g, "").slice(0, 8));
                      }}
                      className="w-24 bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 font-mono disabled:opacity-50"
                    />
                    <select
                      value={creditCode}
                      disabled={Boolean(initialData?.isProtected)}
                      onChange={(e) => handleSelectCredit(e.target.value)}
                      className="flex-1 bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-300 disabled:opacity-50"
                    >
                      {!accountPool.some((a) => a.code === creditCode) && (
                        <option value={creditCode}>{creditName || creditCode}</option>
                      )}
                      {accountPool.map((acc) => (
                        <option key={`cred_${acc.code}`} value={acc.code}>
                          {acc.code} - {acc.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="text"
                    placeholder="Intitulé du compte crédité"
                    value={creditName}
                    onChange={(e) => {
                      setAccountsManuallyEdited(true);
                      setCreditName(e.target.value);
                    }}
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-300 mt-1"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Operational RH Profile Authorization (Auto-Filtered by Category) */}
          <div className="space-y-2 pt-2 border-t border-slate-800">
            <div className="flex items-center justify-between">
              <label className="block text-[10px] uppercase font-bold text-slate-400">
                Profils RH Opérationnels Autorisés (Sélection automatique)
              </label>
              <span className="text-[10px] text-slate-500">
                Filtré selon la catégorie « {category} »
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {PROFILES.map((p) => {
                const isCompatible = activePreset.availableProfiles.includes(p.id);
                const isSelected = allowedProfiles.includes(p.id) && isCompatible;
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={!isCompatible}
                    onClick={() => toggleProfile(p.id)}
                    title={!isCompatible ? `Profil non compatible avec la catégorie ${category}` : undefined}
                    className={`px-3 py-2 rounded-xl text-[11px] font-medium border text-left transition ${
                      !isCompatible
                        ? "bg-slate-950/40 border-slate-900 text-slate-600 cursor-not-allowed opacity-50"
                        : isSelected
                        ? "bg-cyan-500/10 border-cyan-500/30 text-cyan-300 cursor-pointer"
                        : "bg-slate-950 border-slate-800 text-slate-500 hover:text-slate-300 cursor-pointer"
                    }`}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Description */}
          <div>
            <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
              Description / Notes d'Exploitation (Optionnel)
            </label>
            <textarea
              rows={2}
              placeholder="Explication sur l'utilisation métier de ce type..."
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
            />
          </div>

          {/* Active Toggle */}
          <div className="flex items-center gap-3 pt-2">
            <input
              type="checkbox"
              id="is_active_toggle"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="w-4 h-4 rounded border-slate-800 bg-slate-950 text-cyan-500 focus:ring-cyan-500 cursor-pointer"
            />
            <label htmlFor="is_active_toggle" className="text-xs text-slate-300 cursor-pointer">
              Type de transaction actif et visible sur les formulaires de caisse
            </label>
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold transition cursor-pointer"
            >
              Annuler
            </button>
            <button
              type="submit"
              disabled={isSaving || !ruleValidation.isValid || !name.trim() || !code.trim()}
              className="px-5 py-2 rounded-xl bg-gradient-to-r from-cyan-500 to-teal-500 hover:from-cyan-400 hover:to-teal-400 text-slate-950 text-xs font-bold flex items-center gap-1.5 transition disabled:opacity-50 cursor-pointer shadow-lg shadow-cyan-500/10"
            >
              <Save className="w-4 h-4" />
              {isSaving ? "Enregistrement..." : "Enregistrer le Type"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
