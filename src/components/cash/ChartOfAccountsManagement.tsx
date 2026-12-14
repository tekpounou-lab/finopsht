import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  BookOpen,
  Plus,
  Sparkles,
  RefreshCw,
  Search,
  AlertTriangle,
  X,
  Save,
  ShieldCheck,
  FolderTree,
  Wand2,
  Lock,
  Unlock,
  CheckCircle2,
  Info,
  ArrowRightLeft
} from "lucide-react";
import {
  ChartOfAccountsRepository,
  ChartOfAccountItem,
  AccountClassId,
  ACCOUNT_CLASS_NAMES,
  StarterPackType
} from "../../repositories/accounting/ChartOfAccountsRepository";
import {
  ACCOUNT_INTENT_PILLARS,
  ACCOUNT_INTENT_TEMPLATES,
  AccountIntentPillar,
  ChartOfAccountsGuideEngine
} from "../../services/accounting/ChartOfAccountsGuideEngine";
import { toast } from "sonner";

interface ChartOfAccountsManagementProps {
  businessId: string;
  currentRole: string;
}

export const ChartOfAccountsManagement: React.FC<ChartOfAccountsManagementProps> = ({
  businessId,
  currentRole
}) => {
  const [accounts, setAccounts] = useState<ChartOfAccountItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedClassFilter, setSelectedClassFilter] = useState<string>("ALL");

  // Modal State
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<ChartOfAccountItem | null>(null);

  // Guided Form State
  const [selectedPillar, setSelectedPillar] = useState<AccountIntentPillar>("TREASURY");
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("CASH_DRAWER");
  const [activePrefix, setActivePrefix] = useState<string>("10");
  const [isCodeAuto, setIsCodeAuto] = useState<boolean>(true);
  const [codeRationale, setCodeRationale] = useState<string>("");

  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [classId, setClassId] = useState<AccountClassId>("1");
  const [type, setType] = useState<"HEADER" | "POSTING">("POSTING");
  const [currency, setCurrency] = useState<"HTG" | "USD" | "ANY">("HTG");
  const [parentCode, setParentCode] = useState<string>("1000");
  const [description, setDescription] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const normalizedRole = (currentRole || "").trim().toUpperCase();
  const canEditChart = ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "ACCOUNTANT"].includes(normalizedRole);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    try {
      const data = await ChartOfAccountsRepository.getAccountsByBusiness(businessId);
      setAccounts(data);
    } catch (err: any) {
      toast.error(err?.message || "Erreur lors du chargement de la Charte des Comptes.");
    } finally {
      setIsLoading(false);
    }
  }, [businessId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleSeedStarterPack = async (packType: StarterPackType) => {
    if (!canEditChart) {
      toast.error("Consultation seule : ce rôle ne peut pas modifier la Charte des Comptes.");
      return;
    }
    if (!window.confirm("Voulez-vous injecter ce modèle sectoriel préconfiguré dans votre Plan Comptable ?")) {
      return;
    }
    try {
      setIsLoading(true);
      const items = await ChartOfAccountsRepository.seedStarterPack(businessId, packType, {
        uid: "USER",
        role: currentRole
      });
      setAccounts(items);
      toast.success("Modèle sectoriel injecté avec succès !");
    } catch (err: any) {
      toast.error(err?.message || "Erreur lors de l'injection du pack comptable.");
    } finally {
      setIsLoading(false);
    }
  };

  const applyTemplateSelection = useCallback(
    (templateId: string, accountsSnapshot: ChartOfAccountItem[] = accounts, forceAutoCode = true) => {
      const tpl = ChartOfAccountsGuideEngine.getTemplateById(templateId);
      if (!tpl) return;

      setSelectedPillar(tpl.pillar);
      setSelectedTemplateId(tpl.id);
      setClassId(tpl.classId);
      setActivePrefix(tpl.prefix);
      setType(tpl.recommendedType);

      const generated = ChartOfAccountsGuideEngine.generateNextAvailableCode({
        existingAccounts: accountsSnapshot,
        classId: tpl.classId,
        type: tpl.recommendedType,
        prefix: tpl.prefix
      });

      setParentCode(generated.suggestedParentCode);
      setCodeRationale(generated.rationale);

      if (forceAutoCode || isCodeAuto) {
        setIsCodeAuto(true);
        setCode(generated.code);
      }

      if (tpl.requiresExplicitCurrency) {
        setCurrency((prev) => (prev === "ANY" ? tpl.defaultCurrency : prev));
      } else {
        setCurrency(tpl.defaultCurrency);
      }
    },
    [accounts, isCodeAuto]
  );

  const regenerateAutoCode = useCallback(
    (nextClassId: AccountClassId, nextType: "HEADER" | "POSTING", nextPrefix?: string, nextParentCode?: string) => {
      const generated = ChartOfAccountsGuideEngine.generateNextAvailableCode({
        existingAccounts: accounts,
        classId: nextClassId,
        type: nextType,
        prefix: nextPrefix,
        parentCode: nextParentCode
      });
      setCode(generated.code);
      setParentCode(generated.suggestedParentCode);
      setCodeRationale(generated.rationale);
      setIsCodeAuto(true);
    },
    [accounts]
  );

  const openNewModal = () => {
    if (!canEditChart) {
      toast.error("Consultation seule : ce rôle ne peut pas créer de compte comptable.");
      return;
    }
    setEditingAccount(null);
    setName("");
    setDescription("");
    setCurrency("HTG");
    setIsCodeAuto(true);
    applyTemplateSelection("CASH_DRAWER", accounts, true);
    setIsEditorOpen(true);
  };

  const openEditModal = (acc: ChartOfAccountItem) => {
    if (!canEditChart) {
      toast.error("Consultation seule : ce rôle ne peut pas éditer les comptes comptables.");
      return;
    }
    setEditingAccount(acc);
    setCode(acc.code);
    setName(acc.name);
    setClassId(acc.classId);
    setType(acc.type);
    setCurrency(acc.currency || (acc.type === "HEADER" ? "ANY" : "HTG"));
    setParentCode(acc.parentCode || `${acc.code.substring(0, 2)}00`);
    setDescription(acc.description || "");
    setIsCodeAuto(false);
    setCodeRationale("Compte existant : code et classe verrouillés pour préserver la traçabilité du Grand Livre.");
    setIsEditorOpen(true);
  };

  // Auto-enforce explicit currency if sensitive code is generated or entered on a POSTING account
  useEffect(() => {
    if (!isEditorOpen) return;
    if (type === "POSTING" && currency === "ANY") {
      const checkSensitive = ChartOfAccountsGuideEngine.getAccountingCoachingSummary({
        code,
        classId,
        type,
        name
      }).isSensitive;
      if (checkSensitive) {
        setCurrency("HTG");
      }
    }
  }, [code, type, currency, classId, name, isEditorOpen]);

  const activeTemplate = useMemo(
    () => ChartOfAccountsGuideEngine.getTemplateById(selectedTemplateId),
    [selectedTemplateId]
  );

  const pillarTemplates = useMemo(
    () => ACCOUNT_INTENT_TEMPLATES.filter((t) => t.pillar === selectedPillar),
    [selectedPillar]
  );

  const headersInSelectedClass = useMemo(
    () =>
      accounts
        .filter((a) => a.type === "HEADER" && a.classId === classId)
        .sort((a, b) => a.code.localeCompare(b.code)),
    [accounts, classId]
  );

  const validation = useMemo(
    () =>
      ChartOfAccountsGuideEngine.validateAccountInput({
        accounts,
        isEditing: Boolean(editingAccount),
        editingCode: editingAccount?.code,
        code,
        name,
        classId,
        type,
        currency,
        parentCode
      }),
    [accounts, editingAccount, code, name, classId, type, currency, parentCode]
  );

  const coaching = useMemo(
    () =>
      ChartOfAccountsGuideEngine.getAccountingCoachingSummary({
        code,
        classId,
        type,
        name
      }),
    [code, classId, type, name]
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditChart) {
      toast.error("Autorisation insuffisante pour modifier le Plan Comptable.");
      return;
    }
    if (!validation.isValid) {
      toast.error(validation.errors[0] || "Veuillez corriger les erreurs du formulaire.");
      return;
    }

    try {
      setIsSaving(true);
      const saved = await ChartOfAccountsRepository.upsertAccount(
        businessId,
        {
          code: code.trim(),
          name: name.trim(),
          classId,
          type,
          currency,
          parentCode: parentCode.trim() || `${code.trim().substring(0, 2)}00`,
          description: description.trim(),
          isActive: editingAccount ? editingAccount.isActive : true,
          createdAt: editingAccount?.createdAt
        },
        { uid: "USER", role: currentRole },
        {
          createOnly: !editingAccount,
          existingCodes: editingAccount ? undefined : accounts.map((a) => a.code)
        }
      );

      toast.success(`Compte [${saved.code} - ${saved.name}] enregistré.`);
      setIsEditorOpen(false);
      loadData();
    } catch (err: any) {
      toast.error(err?.message || "Erreur d'enregistrement du compte.");
    } finally {
      setIsSaving(false);
    }
  };

  // Filtered Accounts
  const filteredAccounts = accounts.filter((acc) => {
    const q = searchQuery.toLowerCase().trim();
    const matchesSearch = !q || acc.code.toLowerCase().includes(q) || acc.name.toLowerCase().includes(q);
    const matchesClass = selectedClassFilter === "ALL" || acc.classId === selectedClassFilter;
    return matchesSearch && matchesClass;
  });

  return (
    <div className="space-y-6 text-slate-100">
      {/* HEADER BAR */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900 border border-slate-800 p-5 rounded-2xl shadow-xl">
        <div className="flex items-center gap-3">
          <div className="p-3 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 rounded-xl">
            <BookOpen className="w-7 h-7" />
          </div>
          <div>
            <h1 className="text-xl font-black text-white tracking-tight">
              Charte des Comptes (Plan Comptable Décimal & Bidevise)
            </h1>
            <p className="text-xs text-slate-400">
              Structure financière autoritative de l'entreprise (Classes 1 à 9, Comptes de Regroupement vs Imputation).
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={loadData}
            className="p-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl transition border border-slate-700 cursor-pointer"
            title="Rafraîchir"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? "animate-spin text-emerald-400" : ""}`} />
          </button>

          {canEditChart && (
            <button
              onClick={openNewModal}
              className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-semibold transition flex items-center gap-2 cursor-pointer shadow-lg shadow-emerald-600/20"
            >
              <Plus className="w-4 h-4" />
              <span>Nouveau Compte</span>
            </button>
          )}
        </div>
      </div>

      {/* STARTER PACKS SECTORIELS */}
      {canEditChart && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-emerald-400" />
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                Injecter un Modèle Sectoriel Préconfiguré (Starter Pack)
              </h3>
            </div>
            <span className="text-[10px] text-slate-500">
              Initialise instantanément une arborescence conforme bidevise.
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <button
              onClick={() => handleSeedStarterPack("GENERAL_COMMERCE")}
              className="p-3 rounded-xl bg-slate-950 border border-slate-800 hover:border-emerald-500/40 text-left transition group cursor-pointer"
            >
              <p className="text-xs font-bold text-slate-200 group-hover:text-emerald-400">
                Commerce Général
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">
                Achats, Ventes, Stocks, Caisses HTG/USD & Banques.
              </p>
            </button>

            <button
              onClick={() => handleSeedStarterPack("MICROFINANCE_TRANSFERS")}
              className="p-3 rounded-xl bg-slate-950 border border-slate-800 hover:border-cyan-500/40 text-left transition group cursor-pointer"
            >
              <p className="text-xs font-bold text-slate-200 group-hover:text-cyan-400">
                Microfinance & Transferts
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">
                Épargne, Microcrédits, Commissions & Clearing (1910/2910).
              </p>
            </button>

            <button
              onClick={() => handleSeedStarterPack("SERVICES_SALONS")}
              className="p-3 rounded-xl bg-slate-950 border border-slate-800 hover:border-purple-500/40 text-left transition group cursor-pointer"
            >
              <p className="text-xs font-bold text-slate-200 group-hover:text-purple-400">
                Salons & Prestations Services
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">
                Prestations coiffure/soins, commissions RH & fournitures.
              </p>
            </button>
          </div>
        </div>
      )}

      {/* FILTER & SEARCH */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-slate-900/60 p-3 rounded-xl border border-slate-800">
        <div className="relative w-full sm:w-80">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Rechercher par code ou nom..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-9 pr-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
          />
        </div>

        <div className="flex items-center gap-2 overflow-x-auto w-full sm:w-auto pb-1 sm:pb-0">
          <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider shrink-0">Classe:</span>
          <select
            value={selectedClassFilter}
            onChange={(e) => setSelectedClassFilter(e.target.value)}
            className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
          >
            <option value="ALL">Toutes les Classes (1 à 9)</option>
            {Object.entries(ACCOUNT_CLASS_NAMES).map(([clsId, clsInfo]) => (
              <option key={clsId} value={clsId}>
                {clsInfo.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* ACCOUNTS TABLE */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="p-4 border-b border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-bold text-white flex items-center gap-2">
            <FolderTree className="w-4 h-4 text-emerald-400" />
            <span>Nomenclature Comptable ({filteredAccounts.length} comptes)</span>
          </h2>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-950/80 text-[10px] font-bold text-slate-400 uppercase tracking-wider border-b border-slate-800">
                <th className="p-3.5">Code</th>
                <th className="p-3.5">Intitulé du Compte</th>
                <th className="p-3.5">Classe</th>
                <th className="p-3.5">Type / Nature</th>
                <th className="p-3.5">Devise</th>
                <th className="p-3.5">Sens Normal</th>
                <th className="p-3.5">Usage Moteur</th>
                {canEditChart && <th className="p-3.5 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs font-mono">
              {filteredAccounts.map((acc) => {
                const isHeader = acc.type === "HEADER";
                return (
                  <tr
                    key={acc.id}
                    className={`hover:bg-slate-800/40 transition ${
                      isHeader ? "bg-slate-950/40 font-bold text-slate-200" : "text-slate-300"
                    }`}
                  >
                    <td className="p-3.5 text-emerald-400 font-bold tracking-wider">
                      {acc.code}
                    </td>
                    <td className="p-3.5">
                      <div className="font-sans font-medium text-slate-100 flex items-center gap-2">
                        <span>{acc.name}</span>
                        {ChartOfAccountsGuideEngine.getAccountingCoachingSummary({
                          code: acc.code,
                          classId: acc.classId,
                          type: acc.type,
                          name: acc.name
                        }).isSensitive && (
                          <span className="text-[9px] px-1.5 py-0.2 rounded bg-amber-500/10 text-amber-400 border border-amber-500/20 font-mono">
                            Sensible
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="p-3.5 font-sans text-slate-400 text-[11px]">
                      {acc.className || `Classe ${acc.classId}`}
                    </td>
                    <td className="p-3.5">
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-bold uppercase ${
                          isHeader
                            ? "bg-purple-500/10 text-purple-400 border border-purple-500/20"
                            : "bg-blue-500/10 text-blue-400 border border-blue-500/20"
                        }`}
                      >
                        {isHeader ? "Header / Regroupement" : "Posting / Imputation"}
                      </span>
                    </td>
                    <td className="p-3.5">
                      <span
                        className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                          acc.currency === "HTG"
                            ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                            : acc.currency === "USD"
                            ? "bg-cyan-500/10 text-cyan-400 border-cyan-500/20"
                            : "bg-slate-800 text-slate-400 border-slate-700"
                        }`}
                      >
                        {acc.currency || "ANY"}
                      </span>
                    </td>
                    <td className="p-3.5 text-[11px]">
                      <span
                        className={
                          acc.normalBalance === "DEBIT" ? "text-emerald-400" : "text-cyan-400"
                        }
                      >
                        {acc.normalBalance}
                      </span>
                    </td>
                    <td className="p-3.5">
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded font-bold uppercase ${
                          acc.smartUsage === "business"
                            ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
                            : acc.smartUsage === "system"
                            ? "bg-rose-500/10 text-rose-400 border border-rose-500/20"
                            : "bg-slate-800 text-slate-400 border border-slate-700"
                        }`}
                      >
                        {acc.smartUsage}
                      </span>
                    </td>
                    {canEditChart && (
                      <td className="p-3.5 text-right font-sans">
                        <button
                          onClick={() => openEditModal(acc)}
                          className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs font-semibold transition cursor-pointer"
                        >
                          Éditer
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}

              {filteredAccounts.length === 0 && (
                <tr>
                  <td colSpan={canEditChart ? 8 : 7} className="p-8 text-center text-slate-500 font-sans text-xs">
                    Aucun compte comptable trouvé pour cette recherche.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* EDITOR MODAL */}
      {isEditorOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-md p-4 overflow-y-auto">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-2xl shadow-2xl overflow-hidden my-4 max-h-[92vh] flex flex-col">
            <div className="flex items-center justify-between p-5 border-b border-slate-800 bg-slate-950/50 shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
                  <Wand2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-100">
                    {editingAccount ? `Éditer le Compte [${editingAccount.code}]` : "Assistant Intelligent — Nouveau Compte"}
                  </h3>
                  <p className="text-xs text-slate-400">
                    {editingAccount
                      ? "Modification sécurisée du libellé, de la devise et du rattachement."
                      : "Choisissez simplement l'usage métier : le code comptable et les règles s'adaptent automatiquement."}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsEditorOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-200 rounded-lg hover:bg-slate-800 transition cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-6 space-y-5 overflow-y-auto">
              {/* STEP 1: GUIDED BUSINESS INTENT (CREATE MODE) */}
              {!editingAccount && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-400">
                      1. À quoi va servir ce compte ?
                    </span>
                    <span className="text-[11px] text-slate-400">
                      Aucune connaissance comptable requise
                    </span>
                  </div>

                  {/* Pillar tabs */}
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
                    {ACCOUNT_INTENT_PILLARS.map((pillar) => {
                      const active = selectedPillar === pillar.id;
                      return (
                        <button
                          key={pillar.id}
                          type="button"
                          onClick={() => {
                            setSelectedPillar(pillar.id);
                            const firstTpl = ACCOUNT_INTENT_TEMPLATES.find((t) => t.pillar === pillar.id);
                            if (firstTpl) {
                              applyTemplateSelection(firstTpl.id, accounts, true);
                            }
                          }}
                          className={`p-2 rounded-xl border text-left transition cursor-pointer ${
                            active
                              ? "bg-emerald-500/15 border-emerald-500/60 text-emerald-300"
                              : "bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700 hover:text-slate-200"
                          }`}
                        >
                          <div className="text-[11px] font-bold leading-tight">{pillar.label}</div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Template cards */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {pillarTemplates.map((tpl) => {
                      const isSelected = selectedTemplateId === tpl.id;
                      return (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() => applyTemplateSelection(tpl.id, accounts, true)}
                          className={`p-3 rounded-xl border text-left transition cursor-pointer flex items-start justify-between gap-2 ${
                            isSelected
                              ? "bg-emerald-500/10 border-emerald-500 text-slate-100 shadow-sm shadow-emerald-500/10"
                              : "bg-slate-950/70 border-slate-800 text-slate-300 hover:border-slate-700"
                          }`}
                        >
                          <div className="space-y-0.5">
                            <div className="text-xs font-bold flex items-center gap-1.5">
                              <span>{tpl.label}</span>
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-emerald-400">
                                {tpl.prefix}xx
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-400 leading-snug">{tpl.shortHelp}</p>
                          </div>
                          {isSelected && <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />}
                        </button>
                      );
                    })}
                  </div>

                  {/* Tip + Quick Example Chips */}
                  {activeTemplate && (
                    <div className="p-3 rounded-xl bg-slate-950/90 border border-slate-800 space-y-2">
                      <div className="flex items-start gap-2 text-[11px] text-cyan-300">
                        <Info className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
                        <span>
                          <strong>Bon réflexe :</strong> {activeTemplate.antiMistakeTip}
                        </span>
                      </div>
                      {activeTemplate.exampleNames.length > 0 && (
                        <div className="flex items-center gap-1.5 flex-wrap pt-1">
                          <span className="text-[10px] uppercase font-bold text-slate-500">Exemples rapides :</span>
                          {activeTemplate.exampleNames.map((ex) => (
                            <button
                              key={ex}
                              type="button"
                              onClick={() => setName(ex)}
                              className="text-[11px] px-2 py-0.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 hover:text-emerald-300 transition cursor-pointer"
                            >
                              {ex}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Expert / Structure controls when selected */}
                  {selectedPillar === "STRUCTURE" && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-xl bg-slate-950 border border-slate-800">
                      <div>
                        <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                          Classe Comptable (1 à 9) *
                        </label>
                        <select
                          value={classId}
                          onChange={(e) => {
                            const nextCls = e.target.value as AccountClassId;
                            const nextPref = `${nextCls}0`;
                            setClassId(nextCls);
                            setActivePrefix(nextPref);
                            if (isCodeAuto) {
                              regenerateAutoCode(nextCls, type, nextPref);
                            }
                          }}
                          className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                        >
                          {Object.entries(ACCOUNT_CLASS_NAMES).map(([clsKey, clsInfo]) => (
                            <option key={clsKey} value={clsKey}>
                              {clsInfo.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                          Rôle du Compte *
                        </label>
                        <select
                          value={type}
                          onChange={(e) => {
                            const nextType = e.target.value as "HEADER" | "POSTING";
                            setType(nextType);
                            if (isCodeAuto) {
                              regenerateAutoCode(classId, nextType, activePrefix);
                            }
                          }}
                          className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="POSTING">Compte Opérationnel (reçoit les transactions)</option>
                          <option value="HEADER">Dossier de Regroupement (HEADER — titre uniquement)</option>
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* STEP 2: IDENTIFICATION & CURRENCY */}
              <div className="space-y-3">
                <span className="block text-[11px] font-bold uppercase tracking-wider text-emerald-400">
                  {editingAccount ? "1. Identification & Devise" : "2. Nom du compte & Devise"}
                </span>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                      Intitulé du Compte *
                    </label>
                    <input
                      type="text"
                      required
                      placeholder={activeTemplate?.exampleNames[0] || "Ex. Caisse Guichet Monnaie Nationale"}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                    {validation.nameError && name.length > 0 && (
                      <p className="text-[11px] text-rose-400 mt-1 flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>{validation.nameError}</span>
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                      Devise Autorisée *
                    </label>
                    <select
                      value={currency}
                      onChange={(e) => setCurrency(e.target.value as "HTG" | "USD" | "ANY")}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                    >
                      <option value="HTG">HTG (Gourdes)</option>
                      <option value="USD">USD (Dollars)</option>
                      <option
                        value="ANY"
                        disabled={type === "POSTING" && coaching.isSensitive}
                      >
                        {type === "POSTING" && coaching.isSensitive
                          ? "ANY (Bloqué — Compte sensible)"
                          : "ANY (Multidevise)"}
                      </option>
                    </select>
                  </div>
                </div>

                {/* Semantic Mismatch Guard */}
                {!editingAccount && validation.semanticWarning && (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                      <span>{validation.semanticWarning.message}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        applyTemplateSelection(validation.semanticWarning!.suggestedTemplateId, accounts, true)
                      }
                      className="px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-[11px] shrink-0 transition cursor-pointer flex items-center gap-1"
                    >
                      <ArrowRightLeft className="w-3.5 h-3.5" />
                      <span>Corriger ({validation.semanticWarning.suggestedTemplateLabel})</span>
                    </button>
                  </div>
                )}

                {coaching.isSensitive && type === "POSTING" && (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-amber-400 shrink-0" />
                    <span>
                      Compte sensible de trésorerie ou compensation : devise explicite (HTG ou USD) verrouillée pour éviter les erreurs de conversion.
                    </span>
                  </div>
                )}
              </div>

              {/* STEP 3: AUTOMATIC CODE & PARENT GROUP */}
              <div className="space-y-3">
                <span className="block text-[11px] font-bold uppercase tracking-wider text-emerald-400">
                  {editingAccount ? "2. Code Comptable & Rattachement" : "3. Code Comptable Généré & Rattachement"}
                </span>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-[10px] uppercase font-bold text-slate-400">
                        Code Comptable (4 à 8 chiffres) *
                      </label>
                      {!editingAccount && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => regenerateAutoCode(classId, type, activePrefix, parentCode)}
                            className="text-[10px] text-emerald-400 hover:text-emerald-300 font-semibold flex items-center gap-1 cursor-pointer"
                            title="Recalculer le prochain code libre"
                          >
                            <RefreshCw className="w-3 h-3" />
                            <span>Régénérer</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setIsCodeAuto((prev) => !prev)}
                            className="text-[10px] text-slate-400 hover:text-slate-200 font-semibold flex items-center gap-1 cursor-pointer"
                          >
                            {isCodeAuto ? (
                              <>
                                <Unlock className="w-3 h-3" />
                                <span>Personnaliser</span>
                              </>
                            ) : (
                              <>
                                <Lock className="w-3 h-3" />
                                <span>Mode Auto</span>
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
                        readOnly={Boolean(editingAccount) || isCodeAuto}
                        placeholder={`Ex. ${classId}010`}
                        value={code}
                        onChange={(e) => {
                          setIsCodeAuto(false);
                          setCode(e.target.value.replace(/\D/g, "").slice(0, 8));
                        }}
                        className={`w-full rounded-xl px-3 py-2.5 text-xs font-mono font-bold border focus:outline-none ${
                          editingAccount || isCodeAuto
                            ? "bg-slate-950/60 border-slate-800 text-emerald-400 cursor-default"
                            : "bg-slate-950 border-slate-700 text-slate-100 focus:border-emerald-500"
                        }`}
                      />
                      <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] font-sans font-bold px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                        {editingAccount ? "Verrouillé" : isCodeAuto ? "Auto" : "Manuel"}
                      </span>
                    </div>

                    <p className="text-[11px] text-slate-400 mt-1">{codeRationale}</p>

                    {(validation.codeError || validation.duplicateError) && (
                      <p className="text-[11px] text-rose-400 mt-1 flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>{validation.duplicateError || validation.codeError}</span>
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                      Dossier Parent (Regroupement)
                    </label>
                    <select
                      value={parentCode}
                      onChange={(e) => {
                        const nextParent = e.target.value;
                        setParentCode(nextParent);
                        if (!editingAccount && isCodeAuto && selectedPillar === "STRUCTURE" && nextParent.length >= 2) {
                          const derivedPref = nextParent.slice(0, 2);
                          setActivePrefix(derivedPref);
                          regenerateAutoCode(classId, type, derivedPref, nextParent);
                        }
                      }}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                    >
                      {headersInSelectedClass.map((h) => (
                        <option key={h.code} value={h.code}>
                          {h.code} — {h.name}
                        </option>
                      ))}
                      {!headersInSelectedClass.some((h) => h.code === parentCode) && parentCode && (
                        <option value={parentCode}>
                          {parentCode} — Groupe Classe {classId} (auto-rattaché)
                        </option>
                      )}
                    </select>

                    {editingAccount && (
                      <div className="mt-2">
                        <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                          Nature du Compte
                        </label>
                        <select
                          value={type}
                          disabled={Boolean(editingAccount.isSystemAccount)}
                          onChange={(e) => setType(e.target.value as "HEADER" | "POSTING")}
                          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500 disabled:opacity-60"
                        >
                          <option value="POSTING">POSTING (Opérationnel / Imputation)</option>
                          <option value="HEADER">HEADER (Regroupement)</option>
                        </select>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* STEP 4: LIVE PRO ACCOUNTING PREVIEW */}
              <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-200 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Aperçu Comptable Automatique</span>
                  </span>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                    {coaching.classLabel}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Rapport Financier</div>
                    <div className="text-slate-200 font-semibold mt-0.5">{coaching.statementLabel}</div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Mécanisme Débit / Crédit</div>
                    <div className="text-slate-200 font-semibold mt-0.5">
                      Débit : {coaching.debitEffect} • Crédit : {coaching.creditEffect}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-500 uppercase font-bold">Usage dans l'ERP</div>
                    <div className="text-slate-200 font-semibold mt-0.5">{coaching.smartUsageLabel}</div>
                  </div>
                </div>

                <p className="text-[11px] text-slate-400 leading-relaxed">
                  {coaching.imputationRule}
                </p>
              </div>

              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                  Description / Notes internes (optionnel)
                </label>
                <textarea
                  rows={2}
                  placeholder="Précisez quand utiliser ce compte (ex. réservé à la succursale ou aux paiements fournisseurs)..."
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                />
              </div>

              {validation.currencyError && (
                <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{validation.currencyError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsEditorOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold transition cursor-pointer"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={isSaving || !validation.isValid}
                  className="px-5 py-2 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 text-xs font-bold flex items-center gap-1.5 transition disabled:opacity-50 cursor-pointer shadow-lg shadow-emerald-500/10"
                >
                  <Save className="w-4 h-4" />
                  {isSaving
                    ? "Enregistrement..."
                    : editingAccount
                    ? "Mettre à jour le Compte"
                    : `Créer le Compte [${code || "..."}]`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
