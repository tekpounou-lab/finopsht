import React, { useCallback, useEffect, useMemo, useState } from "react";
import { LedgerTransaction } from "../../types";
import { BankReconciliation, BankStatementLine } from "../../types/accounting";
import { CashSettlement } from "../../types/cash-basis";
import { BankStatementImportService, BankStatementImportResult } from "../../services/accounting/BankStatementImportService";
import { BankReconciliationEngine } from "../../services/accounting/BankReconciliationEngine";
import { BankReconciliationRepository } from "../../repositories/accounting/BankReconciliationRepository";
import { CashSettlementRepository } from "../../repositories/CashSettlementRepository";
import { toast } from "sonner";
import {
  Building2,
  UploadCloud,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  FileText,
  Sparkles,
  ShieldCheck,
  Save,
  Lock,
  Plus,
  Filter,
  Loader2,
  Wallet
} from "lucide-react";

interface BankReconciliationConsoleProps {
  businessId: string;
  ledgerTransactions: LedgerTransaction[];
  currency?: string;
  currentRole?: string;
  branchId?: string;
}

const WRITE_ALLOWED_ROLES = new Set([
  "OWNER",
  "ADMIN",
  "MANAGER",
  "ACCOUNTANT",
  "SUPER_ADMIN"
]);

const DEMO_SYNTHETIC_CSV = `Date,Libelle,Debit,Credit,Ref
2026-03-01,Depot Ventes Caisse Principale,,150000,DEP-001
2026-03-05,Paiement Fournisseur Papeterie Haiti,45000,,CHQ-892
2026-03-10,Virement Client Entreprise ABC,,85000,VIR-441
2026-03-15,Frais de Tenue de Compte & Agios,2500,,FEE-03
2026-03-20,Prelevement Non Autorise / Erreur Banque,12000,,ERR-99`;

export const BankReconciliationConsole: React.FC<BankReconciliationConsoleProps> = ({
  businessId,
  ledgerTransactions,
  currency = "HTG",
  currentRole = "OWNER",
  branchId
}) => {
  const normalizedRole = (currentRole || "OWNER").toUpperCase();
  const canWrite = WRITE_ALLOWED_ROLES.has(normalizedRole);

  // Saved sessions & cash settlements state
  const [savedReconciliations, setSavedReconciliations] = useState<BankReconciliation[]>([]);
  const [settlements, setSettlements] = useState<CashSettlement[]>([]);
  const [loadingSaved, setLoadingSaved] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState<boolean>(false);
  const [finalizing, setFinalizing] = useState<boolean>(false);

  // History Filters
  const [filterSearch, setFilterSearch] = useState<string>("");
  const [filterStatus, setFilterStatus] = useState<string>("ALL");
  const [filterCurrency, setFilterCurrency] = useState<string>("ALL");
  const [filterAccount, setFilterAccount] = useState<string>("ALL");
  const [filterStartDate, setFilterStartDate] = useState<string>("");
  const [filterEndDate, setFilterEndDate] = useState<string>("");

  // Active workspace state
  const [selectedCurrency, setSelectedCurrency] = useState<"HTG" | "USD">(
    currency === "USD" ? "USD" : "HTG"
  );
  const [bankAccount, setBankAccount] = useState<string>(
    currency === "USD" ? "1020_BANK_USD" : "1010_BANK_HTG"
  );
  const [statementStartDate, setStatementStartDate] = useState<string>(
    new Date().toISOString().slice(0, 8) + "01"
  );
  const [statementEndDate, setStatementEndDate] = useState<string>(
    new Date().toISOString().slice(0, 10)
  );
  const [csvContent, setCsvContent] = useState<string>("");
  const [importResult, setImportResult] = useState<BankStatementImportResult | null>(null);
  const [reconciliation, setReconciliation] = useState<BankReconciliation | null>(null);
  const [openingBalance, setOpeningBalance] = useState<number>(0);
  const [closingStatementBalance, setClosingStatementBalance] = useState<number>(0);
  const [notes, setNotes] = useState<string>("");

  // Match Selection state: value encoded as "LEDGER:<id>" or "SETTLEMENT:<id>"
  const [selectedMatchKey, setSelectedMatchKey] = useState<string>("");
  const [activeLineForMatch, setActiveLineForMatch] = useState<string | null>(null);

  const isLocked =
    reconciliation?.status === "COMPLETED" || reconciliation?.status === "LOCKED";
  const canEditActive = canWrite && !isLocked;

  const loadPersistedData = useCallback(async () => {
    if (!businessId) return;
    setLoadingSaved(true);
    setLoadError(null);
    try {
      const [recs, loadedSettlements] = await Promise.all([
        BankReconciliationRepository.listByBusiness(businessId, 50),
        CashSettlementRepository.getByBusiness(businessId)
      ]);
      setSavedReconciliations(recs);
      setSettlements(loadedSettlements);
    } catch (err: any) {
      const message = err?.message || "Impossible de charger les rapprochements bancaires.";
      setLoadError(message);
    } finally {
      setLoadingSaved(false);
    }
  }, [businessId]);

  useEffect(() => {
    loadPersistedData();
  }, [loadPersistedData]);

  // Strict currency isolation for ledger transactions & cash settlements
  const availableLedgerTxs = useMemo(() => {
    return ledgerTransactions.filter(
      (tx) =>
        (tx.currency || "HTG").toUpperCase() === selectedCurrency &&
        tx.status !== "REVERSED"
    );
  }, [ledgerTransactions, selectedCurrency]);

  const availableSettlements = useMemo(() => {
    return settlements.filter(
      (s) => (s.currency || "HTG").toUpperCase() === selectedCurrency
    );
  }, [settlements, selectedCurrency]);

  const accountOptions = useMemo(() => {
    const codes = new Set<string>(["1010_BANK_HTG", "1020_BANK_USD"]);
    savedReconciliations.forEach((r) => {
      if (r.bankAccountCode) codes.add(r.bankAccountCode);
    });
    return Array.from(codes);
  }, [savedReconciliations]);

  const filteredSavedReconciliations = useMemo(() => {
    const q = filterSearch.trim().toLowerCase();
    return savedReconciliations.filter((rec) => {
      if (filterStatus !== "ALL" && rec.status !== filterStatus) return false;
      if (filterCurrency !== "ALL" && (rec.currency || "HTG") !== filterCurrency) return false;
      if (filterAccount !== "ALL" && rec.bankAccountCode !== filterAccount) return false;
      if (filterStartDate && rec.statementEndDate < filterStartDate) return false;
      if (filterEndDate && rec.statementStartDate > filterEndDate) return false;
      if (q) {
        const hay = `${rec.id} ${rec.bankAccountCode} ${rec.notes || ""} ${rec.statementStartDate} ${rec.statementEndDate}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    savedReconciliations,
    filterSearch,
    filterStatus,
    filterCurrency,
    filterAccount,
    filterStartDate,
    filterEndDate
  ]);

  const handleResetToNew = () => {
    setReconciliation(null);
    setImportResult(null);
    setCsvContent("");
    setNotes("");
    setActiveLineForMatch(null);
    setSelectedMatchKey("");
  };

  const handleOpenSavedReconciliation = (rec: BankReconciliation) => {
    const recCurrency = (rec.currency || "HTG").toUpperCase() === "USD" ? "USD" : "HTG";
    setSelectedCurrency(recCurrency);
    setBankAccount(rec.bankAccountCode);
    setStatementStartDate(rec.statementStartDate);
    setStatementEndDate(rec.statementEndDate);
    setOpeningBalance((rec.statementOpeningBalanceCents || 0) / 100);
    setClosingStatementBalance((rec.statementClosingBalanceCents || 0) / 100);
    setNotes(rec.notes || "");
    setReconciliation(rec);
    setImportResult(null);
    setActiveLineForMatch(null);
    setSelectedMatchKey("");
    toast.info(`Session ${rec.id} chargée (${rec.status}).`);
  };

  const handleLoadDemoCSV = () => {
    if (!canEditActive) return;
    setCsvContent(DEMO_SYNTHETIC_CSV);
    setStatementStartDate("2026-03-01");
    setStatementEndDate("2026-03-31");
    setClosingStatementBalance(175500);
    toast.info("Relevé synthétique chargé. Cliquez sur 'Analyser & Valider le Relevé'.");
  };

  const handleParseCSV = () => {
    if (!canEditActive) return;
    if (!csvContent.trim()) {
      toast.error("Veuillez coller ou charger un relevé bancaire CSV.");
      return;
    }

    const result = BankStatementImportService.parseCSVString(csvContent, {
      businessId,
      currency: selectedCurrency,
      bankAccountCode: bankAccount
    });
    setImportResult(result);

    if (result.statementStartDate) setStatementStartDate(result.statementStartDate);
    if (result.statementEndDate) setStatementEndDate(result.statementEndDate);

    if (result.validCount === 0) {
      toast.error("Aucune ligne valide détectée dans le relevé CSV.");
    } else {
      const computedClosingCents = Math.round(openingBalance * 100) + result.netChangeCents;
      setClosingStatementBalance(computedClosingCents / 100);
      toast.success(
        `${result.validCount} lignes analysées (${result.invalidCount} invalides, ${result.duplicateCount} doublons ignorés).`
      );
    }
  };

  const handleRunReconciliation = () => {
    if (!canEditActive) return;
    if (!importResult || importResult.validCount === 0) {
      toast.error("Veuillez d'abord importer et analyser un relevé valide.");
      return;
    }

    const validLines = importResult.validLines;
    const openCents = Math.round(openingBalance * 100);
    const closeCents = Math.round(closingStatementBalance * 100);

    const engineResult = BankReconciliationEngine.reconcile(
      validLines,
      availableLedgerTxs,
      businessId,
      bankAccount,
      openCents,
      closeCents,
      { currency: selectedCurrency }
    );

    const start = statementStartDate || engineResult.statementStartDate;
    const end = statementEndDate || engineResult.statementEndDate;

    const draftSession: BankReconciliation = {
      ...engineResult,
      id:
        reconciliation?.status === "IN_PROGRESS"
          ? reconciliation.id
          : `recon_${businessId}_${bankAccount}_${start}_${end}`,
      ...(branchId ? { branchId } : {}),
      statementStartDate: start,
      statementEndDate: end,
      statementLines: engineResult.statementLines.map((line) => ({
        ...line,
        matchSource: line.matchedTransactionId ? "LEDGER" : "NONE"
      })),
      // Draft until explicitly finalized on backend
      status: "IN_PROGRESS",
      notes
    };

    setReconciliation(draftSession);
    toast.success("Moteur de rapprochement exécuté. Vous pouvez ajuster, enregistrer ou finaliser.");
  };

  const handleManualMatch = (lineId: string) => {
    if (!reconciliation || !canEditActive) return;
    if (!selectedMatchKey) {
      toast.error("Sélectionnez une transaction du Grand Livre ou un règlement de trésorerie.");
      return;
    }

    const [source, targetId] = selectedMatchKey.split(":");
    if (!targetId) return;

    // Prevent matching same reference twice in the same reconciliation
    const duplicate = reconciliation.statementLines.find(
      (l) =>
        l.id !== lineId &&
        ((source === "LEDGER" && l.matchedTransactionId === targetId) ||
          (source === "SETTLEMENT" && l.matchedSettlementId === targetId))
    );
    if (duplicate) {
      toast.error("Cette référence est déjà associée à une autre ligne du relevé.");
      return;
    }

    // Use engine recalculation, then preserve LEDGER vs SETTLEMENT attribution
    const baseUpdated = BankReconciliationEngine.manualMatchLine(reconciliation, lineId, targetId);
    const updatedLines: BankStatementLine[] = baseUpdated.statementLines.map((line) => {
      if (line.id !== lineId) return line;
      if (source === "SETTLEMENT") {
        return {
          ...line,
          matchedTransactionId: undefined,
          matchedSettlementId: targetId,
          matchSource: "SETTLEMENT",
          reconciliationStatus: "MANUAL_MATCH",
          matchConfidenceScore: 100
        };
      }
      return {
        ...line,
        matchedTransactionId: targetId,
        matchedSettlementId: undefined,
        matchSource: "LEDGER",
        reconciliationStatus: "MANUAL_MATCH",
        matchConfidenceScore: 100
      };
    });

    setReconciliation({
      ...baseUpdated,
      statementLines: updatedLines,
      status: "IN_PROGRESS"
    });
    setActiveLineForMatch(null);
    setSelectedMatchKey("");
    toast.success(
      source === "SETTLEMENT"
        ? "Rapprochement manuel lié au règlement de trésorerie."
        : "Rapprochement manuel lié au Grand Livre."
    );
  };

  const handleManualUnmatch = (lineId: string) => {
    if (!reconciliation || !canEditActive) return;
    const baseUpdated = BankReconciliationEngine.manualUnmatchLine(reconciliation, lineId);
    const updatedLines = baseUpdated.statementLines.map((line) =>
      line.id === lineId
        ? {
            ...line,
            matchedTransactionId: undefined,
            matchedSettlementId: undefined,
            matchSource: "NONE" as const
          }
        : line
    );
    setReconciliation({
      ...baseUpdated,
      statementLines: updatedLines,
      status: "IN_PROGRESS"
    });
    toast.info("Ligne dissociée. Statut repassé à NON RAPPROCHÉ.");
  };

  const handleMarkDisputed = (lineId: string) => {
    if (!reconciliation || !canEditActive) return;
    const reason = prompt(
      "Raison de la contestation / du litige bancaire :",
      "Prélevé à tort - Dossier envoyé à la banque"
    );
    if (!reason) return;

    const updated = BankReconciliationEngine.markLineDisputed(reconciliation, lineId, reason);
    setReconciliation({
      ...updated,
      status: "IN_PROGRESS"
    });
    toast.warning("Ligne marquée comme CONTESTÉE / EN LITIGE.");
  };

  const handleSaveDraft = async (): Promise<BankReconciliation | null> => {
    if (!reconciliation || !canEditActive) return null;
    setSavingDraft(true);
    try {
      const payload: BankReconciliation = {
        ...reconciliation,
        businessId,
        ...(branchId ? { branchId } : {}),
        bankAccountCode: bankAccount,
        currency: selectedCurrency,
        statementStartDate,
        statementEndDate,
        notes
      };
      const saved = await BankReconciliationRepository.save(payload);
      setReconciliation(saved);
      await loadPersistedData();
      toast.success("Rapprochement bancaire enregistré sur le serveur.");
      return saved;
    } catch (err: any) {
      toast.error(err?.message || "Erreur lors de l'enregistrement du rapprochement.");
      return null;
    } finally {
      setSavingDraft(false);
    }
  };

  const handleFinalize = async () => {
    if (!reconciliation || !canEditActive) return;
    const unexplained = reconciliation.breakdown?.unexplainedDifferenceCents ?? 0;
    if ((!reconciliation.isBalanced || unexplained !== 0) && !notes.trim()) {
      toast.error(
        "Un écart résiduel subsiste : veuillez saisir une note justificative avant de finaliser."
      );
      return;
    }

    setFinalizing(true);
    try {
      // Ensure latest line matches are saved before locking
      const saved = await BankReconciliationRepository.save({
        ...reconciliation,
        businessId,
        ...(branchId ? { branchId } : {}),
        bankAccountCode: bankAccount,
        currency: selectedCurrency,
        statementStartDate,
        statementEndDate,
        notes
      });

      const finalized = await BankReconciliationRepository.finalize(saved.id, businessId, {
        branchId,
        notes,
        lock: true
      });
      setReconciliation(finalized);
      await loadPersistedData();
      toast.success("Rapprochement finalisé et verrouillé avec piste d'audit HMAC.");
    } catch (err: any) {
      toast.error(err?.message || "Erreur lors de la finalisation du rapprochement.");
    } finally {
      setFinalizing(false);
    }
  };

  const reconciledAmountCents = useMemo(() => {
    if (!reconciliation) return 0;
    return reconciliation.statementLines.reduce((acc, line) => {
      const isMatched =
        line.reconciliationStatus === "EXACT_MATCH" ||
        line.reconciliationStatus === "SUGGESTED_MATCH" ||
        line.reconciliationStatus === "MANUAL_MATCH" ||
        line.reconciliationStatus === "RECONCILED" ||
        Boolean(line.matchedTransactionId || line.matchedSettlementId);
      return isMatched ? acc + Math.abs(line.amountCents) : acc;
    }, 0);
  }, [reconciliation]);

  return (
    <div className="flex flex-col gap-6 w-full text-slate-100 font-sans">
      {/* Header Banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 bg-slate-900/80 border border-slate-800 p-5 rounded-2xl backdrop-blur-md shadow-xl">
        <div className="flex items-center gap-3">
          <div className="p-3 bg-cyan-500/10 border border-cyan-500/30 rounded-xl text-cyan-400">
            <Building2 className="w-6 h-6" />
          </div>
          <div>
            <h2 className="text-lg font-black tracking-tight text-white flex items-center gap-2">
              Rapprochement Bancaire & Trésorerie
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                Persistant · Audit HMAC
              </span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Confrontation persistante du relevé bancaire avec le Grand Livre et les Règlements de Trésorerie ({selectedCurrency})
            </p>
          </div>
        </div>

        {/* Currency & Actions */}
        <div className="flex flex-wrap items-center gap-3">
          {!canWrite && (
            <span className="px-3 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-300 text-xs font-bold flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5" /> Lecture seule ({normalizedRole})
            </span>
          )}

          <div className="flex bg-slate-950 p-1 rounded-xl border border-slate-800">
            <button
              disabled={isLocked}
              onClick={() => {
                setSelectedCurrency("HTG");
                setBankAccount("1010_BANK_HTG");
              }}
              className={`px-3 py-1.5 text-xs font-bold rounded-lg transition ${
                selectedCurrency === "HTG"
                  ? "bg-cyan-500 text-slate-950 shadow-md"
                  : "text-slate-400 hover:text-white"
              } disabled:opacity-50`}
            >
              HTG (Gourdes)
            </button>
            <button
              disabled={isLocked}
              onClick={() => {
                setSelectedCurrency("USD");
                setBankAccount("1020_BANK_USD");
              }}
              className={`px-3 py-1.5 text-xs font-bold rounded-lg transition ${
                selectedCurrency === "USD"
                  ? "bg-cyan-500 text-slate-950 shadow-md"
                  : "text-slate-400 hover:text-white"
              } disabled:opacity-50`}
            >
              USD (Dollars)
            </button>
          </div>

          {canWrite && (
            <button
              onClick={handleResetToNew}
              className="px-3 py-2 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 rounded-xl transition flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> Nouveau Rapprochement
            </button>
          )}
        </div>
      </div>

      {/* Saved Reconciliations History & Filters */}
      <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-2xl flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-bold text-slate-200 flex items-center gap-2">
            <Filter className="w-4 h-4 text-cyan-400" />
            Sessions Enregistrées ({filteredSavedReconciliations.length})
          </h3>
          <button
            onClick={loadPersistedData}
            disabled={loadingSaved}
            className="px-3 py-1.5 text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {loadingSaved ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            Actualiser
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
          <input
            type="text"
            value={filterSearch}
            onChange={(e) => setFilterSearch(e.target.value)}
            placeholder="Rechercher ID, compte, note..."
            className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-cyan-500"
          />
          <select
            value={filterAccount}
            onChange={(e) => setFilterAccount(e.target.value)}
            className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none"
          >
            <option value="ALL">Tous les comptes</option>
            {accountOptions.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
          <select
            value={filterCurrency}
            onChange={(e) => setFilterCurrency(e.target.value)}
            className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none"
          >
            <option value="ALL">Toutes devises</option>
            <option value="HTG">HTG</option>
            <option value="USD">USD</option>
          </select>
          <select
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none"
          >
            <option value="ALL">Tous statuts</option>
            <option value="IN_PROGRESS">IN_PROGRESS</option>
            <option value="COMPLETED">COMPLETED</option>
            <option value="LOCKED">LOCKED</option>
          </select>
          <input
            type="date"
            value={filterStartDate}
            onChange={(e) => setFilterStartDate(e.target.value)}
            className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none"
          />
          <input
            type="date"
            value={filterEndDate}
            onChange={(e) => setFilterEndDate(e.target.value)}
            className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none"
          />
        </div>

        {loadError && (
          <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-500/40 text-xs text-rose-200">
            {loadError}
          </div>
        )}

        {loadingSaved && savedReconciliations.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-cyan-400" /> Chargement de l'historique...
          </div>
        ) : filteredSavedReconciliations.length === 0 ? (
          <div className="py-5 text-center text-xs text-slate-500 border border-dashed border-slate-800 rounded-xl">
            Aucun rapprochement enregistré ne correspond aux filtres sélectionnés.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {filteredSavedReconciliations.map((rec) => {
              const isSelected = reconciliation?.id === rec.id;
              const recCurrency = rec.currency || "HTG";
              const unexplained = rec.breakdown?.unexplainedDifferenceCents ?? 0;
              return (
                <button
                  key={rec.id}
                  onClick={() => handleOpenSavedReconciliation(rec)}
                  className={`text-left p-3.5 rounded-xl border transition cursor-pointer ${
                    isSelected
                      ? "bg-cyan-950/30 border-cyan-500/60"
                      : "bg-slate-950/60 border-slate-800 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <span className="font-mono text-xs font-bold text-white truncate">
                      {rec.bankAccountCode} · {recCurrency}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                        rec.status === "LOCKED"
                          ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                          : rec.status === "COMPLETED"
                          ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/40"
                          : "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                      }`}
                    >
                      {rec.status}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono">
                    Période : {rec.statementStartDate} → {rec.statementEndDate}
                  </div>
                  <div className="flex items-center justify-between mt-2 text-[11px]">
                    <span className="text-slate-300">
                      Rapprochées : <strong>{rec.reconciledCount}</strong> / {rec.statementLines?.length || 0}
                    </span>
                    <span className={unexplained === 0 ? "text-emerald-400 font-mono" : "text-rose-400 font-mono"}>
                      Écart : {(unexplained / 100).toLocaleString()} {recCurrency}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Step 1 & 2: Statement Import Section */}
      {canEditActive && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* CSV Editor / Import Controls */}
          <div className="lg:col-span-2 bg-slate-900/60 border border-slate-800 p-5 rounded-2xl flex flex-col gap-4">
            <div className="flex flex-wrap justify-between items-center gap-2">
              <h3 className="text-sm font-bold text-slate-200 flex items-center gap-2">
                <UploadCloud className="w-4 h-4 text-cyan-400" />
                1. Importation du Relevé Bancaire (CSV)
              </h3>
              <button
                onClick={handleLoadDemoCSV}
                className="px-3 py-1.5 text-xs font-semibold bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-500/40 rounded-lg transition flex items-center gap-1.5 cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" /> Charger Relevé Synthétique
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <div>
                <label className="text-[10px] text-slate-400 uppercase block mb-1">Compte Bancaire</label>
                <input
                  type="text"
                  value={bankAccount}
                  onChange={(e) => setBankAccount(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 font-mono text-xs text-white"
                />
              </div>
              <div>
                <label className="text-[10px] text-slate-400 uppercase block mb-1">Début Période</label>
                <input
                  type="date"
                  value={statementStartDate}
                  onChange={(e) => setStatementStartDate(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
                />
              </div>
              <div>
                <label className="text-[10px] text-slate-400 uppercase block mb-1">Fin Période</label>
                <input
                  type="date"
                  value={statementEndDate}
                  onChange={(e) => setStatementEndDate(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
                />
              </div>
              <div>
                <label className="text-[10px] text-slate-400 uppercase block mb-1">
                  Solde Ouverture ({selectedCurrency})
                </label>
                <input
                  type="number"
                  value={openingBalance}
                  onChange={(e) => setOpeningBalance(Number(e.target.value))}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-right font-mono text-xs text-white"
                />
              </div>
            </div>

            <textarea
              value={csvContent}
              onChange={(e) => setCsvContent(e.target.value)}
              placeholder="Collez ici le contenu CSV de votre relevé bancaire (ex: Date, Libelle, Debit, Credit, Ref)..."
              className="w-full h-32 bg-slate-950 border border-slate-800 rounded-xl p-3 text-xs font-mono text-slate-200 focus:outline-none focus:border-cyan-500 transition resize-none"
            />

            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-3 text-xs text-slate-400">
                <span>
                  Sources disponibles ({selectedCurrency}) :{" "}
                  <strong className="text-slate-200">{availableLedgerTxs.length} GL</strong> ·{" "}
                  <strong className="text-cyan-300">{availableSettlements.length} Règlements</strong>
                </span>
              </div>
              <button
                onClick={handleParseCSV}
                className="px-4 py-2 text-xs font-bold bg-cyan-500 hover:bg-cyan-400 text-slate-950 rounded-xl shadow-lg transition flex items-center gap-2 cursor-pointer"
              >
                <FileText className="w-4 h-4" /> Analyser & Valider le Relevé
              </button>
            </div>
          </div>

          {/* Import Summary Card */}
          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-2xl flex flex-col justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-200 mb-3 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                Rapport d'Analyse du Relevé
              </h3>

              {importResult ? (
                <div className="space-y-2 text-xs">
                  <div className="flex justify-between py-1 border-b border-slate-800">
                    <span className="text-slate-400">Lignes Valides :</span>
                    <span className="font-mono font-bold text-emerald-400">{importResult.validCount}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-slate-800">
                    <span className="text-slate-400">Lignes Invalides :</span>
                    <span className="font-mono font-bold text-rose-400">{importResult.invalidCount}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-slate-800">
                    <span className="text-slate-400">Doublons Ignorés :</span>
                    <span className="font-mono font-bold text-amber-400">{importResult.duplicateCount}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-slate-800">
                    <span className="text-slate-400">Total Crédits (Dépôts) :</span>
                    <span className="font-mono font-bold text-emerald-300">
                      +{(importResult.totalDepositsCents / 100).toLocaleString()} {selectedCurrency}
                    </span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-slate-800">
                    <span className="text-slate-400">Total Débits (Retraits) :</span>
                    <span className="font-mono font-bold text-rose-300">
                      -{(importResult.totalWithdrawalsCents / 100).toLocaleString()} {selectedCurrency}
                    </span>
                  </div>
                  <div className="flex justify-between py-1 pt-2 font-bold text-sm">
                    <span className="text-slate-200">Variation Nette :</span>
                    <span className="font-mono text-cyan-400">
                      {(importResult.netChangeCents / 100).toLocaleString()} {selectedCurrency}
                    </span>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-slate-500 italic">
                  Aucun relevé analysé. Chargez ou collez un CSV puis cliquez sur "Analyser & Valider".
                </p>
              )}
            </div>

            {importResult && (
              <div className="mt-4 pt-4 border-t border-slate-800 flex flex-col gap-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-400">Solde Clôture Banque ({selectedCurrency}) :</span>
                  <input
                    type="number"
                    value={closingStatementBalance}
                    onChange={(e) => setClosingStatementBalance(Number(e.target.value))}
                    className="w-28 bg-slate-950 border border-slate-800 rounded px-2 py-1 text-right font-mono text-xs text-white"
                  />
                </div>

                <button
                  onClick={handleRunReconciliation}
                  className="w-full py-2.5 text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 rounded-xl shadow-lg transition flex items-center justify-center gap-2 cursor-pointer"
                >
                  <RefreshCw className="w-4 h-4" /> Exécuter le Moteur de Rapprochement
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Step 3: Reconciliation Execution & KPI Cards */}
      {reconciliation && (
        <div className="flex flex-col gap-6 animate-in fade-in duration-300">
          {/* Status Bar */}
          <div
            className={`p-4 rounded-2xl border flex flex-wrap items-center justify-between gap-4 ${
              isLocked
                ? "bg-emerald-950/40 border-emerald-500/40 text-emerald-100"
                : reconciliation.isBalanced
                ? "bg-cyan-950/30 border-cyan-500/30 text-cyan-100"
                : "bg-amber-950/30 border-amber-500/30 text-amber-200"
            }`}
          >
            <div className="flex items-center gap-3">
              {isLocked ? (
                <Lock className="w-6 h-6 text-emerald-400 shrink-0" />
              ) : reconciliation.isBalanced ? (
                <CheckCircle2 className="w-6 h-6 text-cyan-400 shrink-0" />
              ) : (
                <AlertTriangle className="w-6 h-6 text-amber-400 shrink-0" />
              )}
              <div>
                <span className="text-xs font-bold uppercase tracking-wider block">
                  Session {reconciliation.id} · Statut : {reconciliation.status} (
                  {reconciliation.isBalanced ? "ÉQUILIBRÉ" : "ÉCART RÉSIDUEL"})
                </span>
                <span className="text-xs opacity-80">
                  {isLocked
                    ? `Verrouillé le ${reconciliation.finalizedAt || reconciliation.reconciledAt || "-"} par ${reconciliation.finalizedBy || reconciliation.reconciledBy || "N/A"}. Aucune modification autorisée.`
                    : reconciliation.isBalanced
                    ? "Toutes les variations bancaires sont justifiées. Vous pouvez enregistrer ou finaliser."
                    : `Écart inexpliqué résiduel : ${((reconciliation.breakdown?.unexplainedDifferenceCents ?? 0) / 100).toLocaleString()} ${selectedCurrency}.`}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs font-mono font-bold">
              <span>Rapprochées : {reconciliation.reconciledCount} / {reconciliation.statementLines.length}</span>
              <span>Non Rapprochées : {reconciliation.unreconciledCount}</span>
              <span>Montant Rapproché : {(reconciledAmountCents / 100).toLocaleString()} {selectedCurrency}</span>
            </div>
          </div>

          {/* Detailed Breakdown Grid */}
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
            <div className="bg-slate-900/60 border border-slate-800 p-3.5 rounded-xl">
              <span className="text-[10px] font-bold text-slate-400 uppercase block">Solde Clôture Relevé</span>
              <span className="text-sm font-mono font-black text-white">
                {(reconciliation.statementClosingBalanceCents / 100).toLocaleString()} {selectedCurrency}
              </span>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 p-3.5 rounded-xl">
              <span className="text-[10px] font-bold text-slate-400 uppercase block">Chèques en Transit</span>
              <span className="text-sm font-mono font-black text-amber-400">
                -{((reconciliation.breakdown?.outstandingChecksCents ?? 0) / 100).toLocaleString()} {selectedCurrency}
              </span>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 p-3.5 rounded-xl">
              <span className="text-[10px] font-bold text-slate-400 uppercase block">Dépôts en Transit</span>
              <span className="text-sm font-mono font-black text-cyan-400">
                +{((reconciliation.breakdown?.depositsInTransitCents ?? 0) / 100).toLocaleString()} {selectedCurrency}
              </span>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 p-3.5 rounded-xl">
              <span className="text-[10px] font-bold text-slate-400 uppercase block">Frais Non Enregistrés</span>
              <span className="text-sm font-mono font-black text-rose-400">
                -{((reconciliation.breakdown?.unrecordedBankFeesCents ?? 0) / 100).toLocaleString()} {selectedCurrency}
              </span>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 p-3.5 rounded-xl">
              <span className="text-[10px] font-bold text-slate-400 uppercase block">Lignes Contestées</span>
              <span className="text-sm font-mono font-black text-purple-400">
                {((reconciliation.breakdown?.disputedItemsCents ?? 0) / 100).toLocaleString()} {selectedCurrency}
              </span>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 p-3.5 rounded-xl">
              <span className="text-[10px] font-bold text-slate-400 uppercase block">Écart Inexpliqué</span>
              <span
                className={`text-sm font-mono font-black ${
                  (reconciliation.breakdown?.unexplainedDifferenceCents ?? 0) === 0
                    ? "text-emerald-400"
                    : "text-rose-400"
                }`}
              >
                {((reconciliation.breakdown?.unexplainedDifferenceCents ?? 0) / 100).toLocaleString()} {selectedCurrency}
              </span>
            </div>
          </div>

          {/* Notes & Persistence Toolbar */}
          <div className="bg-slate-900/60 border border-slate-800 p-4 rounded-2xl flex flex-wrap items-center justify-between gap-4">
            <div className="flex-1 min-w-[260px]">
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">
                Notes de rapprochement / Justification d'écart
              </label>
              <input
                type="text"
                disabled={!canEditActive}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Ex: Frais bancaires à passer en écriture de régularisation..."
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-cyan-500 disabled:opacity-60"
              />
            </div>

            {canEditActive && (
              <div className="flex items-center gap-3">
                <button
                  onClick={handleSaveDraft}
                  disabled={savingDraft || finalizing}
                  className="px-4 py-2.5 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 rounded-xl transition flex items-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {savingDraft ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4 text-cyan-400" />}
                  Enregistrer Brouillon
                </button>
                <button
                  onClick={handleFinalize}
                  disabled={savingDraft || finalizing}
                  className="px-4 py-2.5 text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 rounded-xl shadow-lg transition flex items-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {finalizing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Lock className="w-4 h-4" />}
                  Finaliser & Verrouiller
                </button>
              </div>
            )}
          </div>

          {/* Statement Lines Table */}
          <div className="bg-slate-900/60 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
            <div className="p-4 border-b border-slate-800 flex flex-wrap justify-between items-center gap-2">
              <h3 className="text-xs font-bold text-slate-200 uppercase tracking-wider flex items-center gap-2">
                <FileText className="w-4 h-4 text-cyan-400" />
                Lignes du Relevé Bancaire & Appariement (GL / Cash Settlements)
              </h3>
              <span className="text-xs text-slate-400">
                {reconciliation.statementLines.length} ligne(s) | {availableLedgerTxs.length} GL | {availableSettlements.length} Règlement(s)
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-950/80 border-b border-slate-800 text-slate-400 uppercase text-[10px] font-mono">
                    <th className="p-3">Date</th>
                    <th className="p-3">Libellé</th>
                    <th className="p-3 text-right">Débit (-)</th>
                    <th className="p-3 text-right">Crédit (+)</th>
                    <th className="p-3 text-center">Statut Appariement</th>
                    <th className="p-3">Correspondance (GL ou Trésorerie)</th>
                    <th className="p-3 text-center">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-sans">
                  {reconciliation.statementLines.map((line) => {
                    const matchedTx = line.matchedTransactionId
                      ? availableLedgerTxs.find((t) => t.id === line.matchedTransactionId) ||
                        ledgerTransactions.find((t) => t.id === line.matchedTransactionId)
                      : undefined;
                    const matchedSettlement = line.matchedSettlementId
                      ? availableSettlements.find((s) => s.id === line.matchedSettlementId) ||
                        settlements.find((s) => s.id === line.matchedSettlementId)
                      : undefined;
                    const isMatched = Boolean(line.matchedTransactionId || line.matchedSettlementId);

                    return (
                      <tr key={line.id} className="hover:bg-slate-800/40 transition">
                        <td className="p-3 font-mono text-slate-300">{line.date}</td>
                        <td className="p-3 font-medium text-white">
                          <div>{line.description}</div>
                          {line.validationError && (
                            <div className="text-[10px] text-purple-300 mt-0.5">{line.validationError}</div>
                          )}
                        </td>
                        <td className="p-3 text-right font-mono text-rose-400">
                          {line.amountCents < 0 ? `${(Math.abs(line.amountCents) / 100).toLocaleString()}` : "-"}
                        </td>
                        <td className="p-3 text-right font-mono text-emerald-400">
                          {line.amountCents > 0 ? `${(line.amountCents / 100).toLocaleString()}` : "-"}
                        </td>
                        <td className="p-3 text-center">
                          <span
                            className={`inline-block px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase ${
                              line.reconciliationStatus === "EXACT_MATCH"
                                ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                                : line.reconciliationStatus === "SUGGESTED_MATCH"
                                ? "bg-cyan-500/20 text-cyan-400 border border-cyan-500/30"
                                : line.reconciliationStatus === "MANUAL_MATCH"
                                ? "bg-indigo-500/20 text-indigo-400 border border-indigo-500/30"
                                : line.reconciliationStatus === "DISPUTED"
                                ? "bg-purple-500/20 text-purple-400 border border-purple-500/30"
                                : "bg-amber-500/20 text-amber-400 border border-amber-500/30"
                            }`}
                          >
                            {line.reconciliationStatus}
                          </span>
                        </td>
                        <td className="p-3 text-xs">
                          {matchedTx ? (
                            <div className="flex flex-col">
                              <span className="font-semibold text-slate-200 flex items-center gap-1.5">
                                <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-indigo-500/20 text-indigo-300">
                                  GL
                                </span>
                                {matchedTx.description}
                              </span>
                              <span className="text-[10px] font-mono text-slate-400">
                                ID: {matchedTx.id} | {matchedTx.amount.toLocaleString()} {matchedTx.currency}
                              </span>
                            </div>
                          ) : matchedSettlement ? (
                            <div className="flex flex-col">
                              <span className="font-semibold text-cyan-200 flex items-center gap-1.5">
                                <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-cyan-500/20 text-cyan-300 inline-flex items-center gap-1">
                                  <Wallet className="w-2.5 h-2.5" /> RÈGLEMENT
                                </span>
                                {matchedSettlement.reference || matchedSettlement.category} ({matchedSettlement.method})
                              </span>
                              <span className="text-[10px] font-mono text-slate-400">
                                ID: {matchedSettlement.id} | {(matchedSettlement.amount_cents / 100).toLocaleString()}{" "}
                                {matchedSettlement.currency}
                              </span>
                            </div>
                          ) : line.matchedTransactionId || line.matchedSettlementId ? (
                            <span className="text-[10px] font-mono text-slate-300">
                              Réf liée : {line.matchedTransactionId || line.matchedSettlementId}
                            </span>
                          ) : (
                            <span className="text-slate-500 italic text-[11px]">Aucune correspondance associée</span>
                          )}
                        </td>
                        <td className="p-3 text-center">
                          {canEditActive ? (
                            <div className="flex flex-col items-center gap-1">
                              <div className="flex items-center justify-center gap-1">
                                {isMatched ? (
                                  <button
                                    onClick={() => handleManualUnmatch(line.id)}
                                    className="px-2 py-1 text-[10px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 rounded border border-slate-700 transition cursor-pointer"
                                  >
                                    Dissocier
                                  </button>
                                ) : (
                                  <button
                                    onClick={() =>
                                      setActiveLineForMatch(activeLineForMatch === line.id ? null : line.id)
                                    }
                                    className="px-2 py-1 text-[10px] font-semibold bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 rounded border border-cyan-500/40 transition cursor-pointer"
                                  >
                                    Associer
                                  </button>
                                )}

                                {line.reconciliationStatus !== "DISPUTED" && (
                                  <button
                                    onClick={() => handleMarkDisputed(line.id)}
                                    className="px-2 py-1 text-[10px] font-semibold bg-purple-500/20 hover:bg-purple-500/30 text-purple-300 rounded border border-purple-500/40 transition cursor-pointer"
                                  >
                                    Litige
                                  </button>
                                )}
                              </div>

                              {/* Manual Match Popover Selector (GL + Cash Settlements) */}
                              {activeLineForMatch === line.id && (
                                <div className="mt-2 p-2 bg-slate-950 border border-slate-800 rounded-xl flex items-center gap-2 text-left z-10 shadow-2xl min-w-[280px]">
                                  <select
                                    value={selectedMatchKey}
                                    onChange={(e) => setSelectedMatchKey(e.target.value)}
                                    className="bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px] text-white flex-1 focus:outline-none"
                                  >
                                    <option value="">-- Sélectionner GL ou Règlement ({selectedCurrency}) --</option>
                                    {availableLedgerTxs.length > 0 && (
                                      <optgroup label="Grand Livre (ledger_transactions)">
                                        {availableLedgerTxs.map((tx) => (
                                          <option key={`LEDGER:${tx.id}`} value={`LEDGER:${tx.id}`}>
                                            [GL] {tx.date} — {tx.description} ({tx.amount.toLocaleString()} {tx.currency})
                                          </option>
                                        ))}
                                      </optgroup>
                                    )}
                                    {availableSettlements.length > 0 && (
                                      <optgroup label="Règlements Trésorerie (cash_settlements)">
                                        {availableSettlements.map((s) => (
                                          <option key={`SETTLEMENT:${s.id}`} value={`SETTLEMENT:${s.id}`}>
                                            [TRES] {s.date} — {s.reference || s.category} (
                                            {(s.amount_cents / 100).toLocaleString()} {s.currency})
                                          </option>
                                        ))}
                                      </optgroup>
                                    )}
                                  </select>
                                  <button
                                    onClick={() => handleManualMatch(line.id)}
                                    className="px-2.5 py-1 text-[11px] font-bold bg-cyan-500 text-slate-950 rounded hover:bg-cyan-400 transition cursor-pointer"
                                  >
                                    OK
                                  </button>
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-[10px] text-slate-500 font-mono">VERROUILLÉ</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
