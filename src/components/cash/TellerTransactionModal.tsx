import React, { useState, useEffect, useCallback } from "react";
import {
  CashTill,
  TillSession,
  TillStatement,
  TillStatementSourceFilter
} from "../../types/cashManagement";
import { TellerTransactionEngine } from "../../domains/cash/services/TellerTransactionEngine";
import { TillSessionEngine } from "../../domains/cash/services/TillSessionEngine";
import {
  formatTillStatementCsv,
  buildTillStatementExportDocument,
  formatHaitiDateTime,
  HAITI_TIMEZONE
} from "../../domains/cash/services/TillStatementService";
import { CurrencyRateRepository } from "../../repositories/CurrencyRateRepository";
import {
  X,
  ArrowDownLeft,
  ArrowUpRight,
  RefreshCw,
  Coins,
  FileText,
  AlertTriangle,
  Receipt,
  User,
  ShieldCheck,
  TrendingUp,
  Download,
  Printer,
  ChevronLeft,
  ChevronRight
} from "lucide-react";
import { toast } from "sonner";

interface TellerTransactionModalProps {
  isOpen: boolean;
  onClose: () => void;
  till: CashTill;
  currentSession?: TillSession;
  currentUser: { id: string; name: string; role: string; branch_id?: string; branchId?: string };
  onTransactionSuccess: () => void;
  initialTab?: "TRANSACTION" | "STATEMENT";
  statementOnly?: boolean;
}

export const TellerTransactionModal: React.FC<TellerTransactionModalProps> = ({
  isOpen,
  onClose,
  till,
  currentSession,
  currentUser,
  onTransactionSuccess,
  initialTab = "TRANSACTION",
  statementOnly = false
}) => {
  const [activeTab, setActiveTab] = useState<"TRANSACTION" | "STATEMENT">(
    statementOnly ? "STATEMENT" : initialTab
  );
  const [txType, setTxType] = useState<"ENCAISSEMENT" | "DECAISSEMENT" | "FX">("ENCAISSEMENT");

  useEffect(() => {
    if (isOpen) {
      setActiveTab(statementOnly ? "STATEMENT" : initialTab);
    }
  }, [isOpen, initialTab, statementOnly]);

  // Form State
  const [amountStr, setAmountStr] = useState("");
  const [counterpartyName, setCounterpartyName] = useState("");
  const [description, setDescription] = useState("");
  const [notes, setNotes] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // FX specific state
  const [fxDirection, setFxDirection] = useState<"BUY_USD" | "SELL_USD">("BUY_USD");
  const [appliedRate, setAppliedRate] = useState<number>(132.5);
  const [rateType, setRateType] = useState<string>("ACHAT_CLIENT");
  const [isLoadingRates, setIsLoadingRates] = useState(false);

  // Statement State
  const [statement, setStatement] = useState<TillStatement | null>(null);
  const [isLoadingStatement, setIsLoadingStatement] = useState(false);
  const [statementError, setStatementError] = useState<string | null>(null);
  const [sourceFilter, setSourceFilter] = useState<TillStatementSourceFilter>("ALL");
  const [statementPage, setStatementPage] = useState<number>(1);
  const statementPageSize = 50;

  // Load today's exchange rates
  const loadRates = useCallback(async () => {
    setIsLoadingRates(true);
    try {
      const todayRates = await CurrencyRateRepository.getTodayRatesWithFallback(till.business_id);
      const isBuyingUsd = fxDirection === "BUY_USD";
      const resolvedRate = isBuyingUsd ? todayRates.rates.ACHAT_CLIENT : todayRates.rates.VENTE_CLIENT;
      setAppliedRate(resolvedRate);
      setRateType(isBuyingUsd ? "ACHAT_CLIENT" : "VENTE_CLIENT");
    } catch (err) {
      console.warn("Could not load exchange rates, using fallback 132.50", err);
      setAppliedRate(132.5);
    } finally {
      setIsLoadingRates(false);
    }
  }, [till.business_id, fxDirection]);

  useEffect(() => {
    if (isOpen && txType === "FX") {
      loadRates();
    }
  }, [isOpen, txType, loadRates]);

  // Load Till Statement (authoritative server endpoint — never silently falls back to 0)
  const loadStatement = useCallback(async () => {
    setIsLoadingStatement(true);
    setStatementError(null);
    try {
      const stmt = await TillSessionEngine.getTillStatement(
        till.id,
        till.business_id,
        undefined,
        undefined,
        {
          sourceFilter,
          page: statementPage,
          pageSize: statementPageSize,
          includePeriodComparison: true
        }
      );
      setStatement(stmt);
    } catch (err: any) {
      console.error("Error loading till statement:", err);
      setStatement(null);
      setStatementError(
        err?.message || "Impossible de charger le relevé comptable autoritaire de la caisse."
      );
    } finally {
      setIsLoadingStatement(false);
    }
  }, [till.id, till.business_id, sourceFilter, statementPage, statementPageSize]);

  const handleExportCsv = () => {
    if (!statement) return;
    const csv = formatTillStatementCsv(statement);
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `releve_${till.id}_${statement.startDate || "session"}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast.success("Export CSV téléchargé.");
  };

  const handleExportPrintableReport = () => {
    if (!statement) return;
    const docData = buildTillStatementExportDocument(statement);
    const escapeHtml = (val: string) =>
      String(val)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const fmtCents = (cents: number) =>
      `${(cents / 100).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${docData.currency}`;
    const rowsHtml = docData.rows
      .map(
        (r) =>
          `<tr><td>${escapeHtml(r.date)}</td><td>${escapeHtml(r.code)}</td><td>${escapeHtml(
            r.description
          )}</td><td style="text-align:right">${escapeHtml(r.inflowFormatted)}</td><td style="text-align:right">${escapeHtml(
            r.outflowFormatted
          )}</td><td style="text-align:right">${escapeHtml(r.runningBalanceFormatted)}</td><td>${escapeHtml(
            r.referenceId
          )}</td></tr>`
      )
      .join("");
    const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"/><title>${escapeHtml(
      docData.title
    )}</title><style>body{font-family:Arial,sans-serif;padding:24px;color:#0f172a}h1{font-size:18px;margin-bottom:4px}p{font-size:12px;color:#475569;margin:2px 0}.summary{display:flex;gap:16px;margin:16px 0;font-size:12px;background:#f8fafc;padding:12px;border:1px solid #cbd5e1}table{width:100%;border-collapse:collapse;font-size:11px;margin-top:12px}th,td{border:1px solid #cbd5e1;padding:6px 8px}th{background:#f1f5f9;text-align:left}</style></head><body><h1>${escapeHtml(
      docData.title
    )}</h1><p>${escapeHtml(docData.periodLabel)} • Fuseau horaire : ${escapeHtml(
      docData.timezone
    )} • Généré : ${escapeHtml(docData.generatedAt)}</p><div class="summary"><div><strong>Ouverture :</strong> ${escapeHtml(
      fmtCents(docData.summary.openingBalanceCents)
    )}</div><div><strong>Entrées :</strong> ${escapeHtml(
      fmtCents(docData.summary.totalInflowsCents)
    )}</div><div><strong>Sorties :</strong> ${escapeHtml(
      fmtCents(docData.summary.totalOutflowsCents)
    )}</div><div><strong>Clôture GL :</strong> ${escapeHtml(
      fmtCents(docData.summary.closingBalanceCents)
    )}</div></div><table><thead><tr><th>Date/Heure (${escapeHtml(
      docData.timezone
    )})</th><th>Code</th><th>Libellé</th><th>Entrée</th><th>Sortie</th><th>Solde Cumulé</th><th>Réf.</th></tr></thead><tbody>${rowsHtml}</tbody></table></body></html>`;
    const blob = new Blob([html], { type: "text/html;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `releve_${till.id}_${statement.startDate || "session"}_pdf.html`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast.success("Document imprimable (PDF/HTML) téléchargé.");
  };

  useEffect(() => {
    if (isOpen && activeTab === "STATEMENT") {
      loadStatement();
    }
  }, [isOpen, activeTab, loadStatement]);

  if (!isOpen) return null;

  const parsedAmount = parseFloat(amountStr) || 0;
  const amountCents = Math.round(parsedAmount * 100);

  // Calculations for FX
  const fxUsdAmount = parsedAmount;
  const fxHtgEquivalent = Math.round(fxUsdAmount * appliedRate * 100) / 100;

  const normalizedRole = (currentUser?.role || "").trim().toUpperCase();
  const canOperateTillTransactions = [
    "MASTER_HEAD_TELLER",
    "HEAD_TELLER",
    "SENIOR_TELLER",
    "JUNIOR_TELLER",
    "TELLER"
  ].includes(normalizedRole);
  const resolvedOperatorBranchId = (
    currentUser?.branch_id ||
    currentUser?.branchId ||
    till.branch_id ||
    ""
  ).trim();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canOperateTillTransactions) {
      setErrorMessage("Autorisation insuffisante : ce rôle ne peut pas enregistrer de transactions de guichet.");
      return;
    }
    if (!currentSession) {
      setErrorMessage("Une session de caisse active est obligatoire pour enregistrer une transaction.");
      return;
    }
    if (amountCents <= 0) {
      setErrorMessage("Le montant de la transaction doit être supérieur à zéro.");
      return;
    }

    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      const idempotencyKey = `tx_${till.id}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      if (txType === "ENCAISSEMENT") {
        await TellerTransactionEngine.postTellerTransaction({
          tillId: till.id,
          sessionId: currentSession.id,
          operatorId: currentUser.id,
          operatorName: currentUser.name,
          operatorRole: currentUser.role,
          operatorBranchId: resolvedOperatorBranchId || undefined,
          transactionType: "COLLECTION_CLIENT",
          currency: till.currency,
          amountCents,
          flowBehavior: 1, // Cash Inflow
          counterpartyName: counterpartyName.trim() || "Client Guichet",
          description: description.trim() || `Encaissement guichet ${till.currency}`,
          notes: notes.trim(),
          idempotencyKey
        });
        toast.success(`Encaissement de ${(amountCents / 100).toLocaleString()} ${till.currency} enregistré avec succès.`);
      } else if (txType === "DECAISSEMENT") {
        if (amountCents > till.balance_cents) {
          throw new Error(
            `Fonds insuffisants en caisse : solde disponible ${(till.balance_cents / 100).toLocaleString()} ${till.currency}, décaissement demandé ${(amountCents / 100).toLocaleString()} ${till.currency}.`
          );
        }
        await TellerTransactionEngine.postTellerTransaction({
          tillId: till.id,
          sessionId: currentSession.id,
          operatorId: currentUser.id,
          operatorName: currentUser.name,
          operatorRole: currentUser.role,
          operatorBranchId: resolvedOperatorBranchId || undefined,
          transactionType: "DISBURSEMENT_OPERATION",
          currency: till.currency,
          amountCents,
          flowBehavior: -1, // Cash Outflow
          counterpartyName: counterpartyName.trim() || "Bénéficiaire Guichet",
          description: description.trim() || `Décaissement opérationnel guichet ${till.currency}`,
          notes: notes.trim(),
          idempotencyKey
        });
        toast.success(`Décaissement de ${(amountCents / 100).toLocaleString()} ${till.currency} enregistré avec succès.`);
      } else if (txType === "FX") {
        // FX Counter transaction
        const isBuyingUsd = fxDirection === "BUY_USD";
        // If Buying USD: Customer gives USD, receives HTG.
        // For an HTG Till: Outflow of HTG = amountCents in HTG!
        // For a USD Till: Inflow of USD = amountCents in USD!
        await TellerTransactionEngine.postTellerTransaction({
          tillId: till.id,
          sessionId: currentSession.id,
          operatorId: currentUser.id,
          operatorName: currentUser.name,
          operatorRole: currentUser.role,
          operatorBranchId: resolvedOperatorBranchId || undefined,
          transactionType: "FX_EXCHANGE",
          currency: till.currency,
          amountCents,
          flowBehavior: till.currency === "HTG" ? (isBuyingUsd ? -1 : 1) : (isBuyingUsd ? 1 : -1),
          isCrossCurrency: true,
          sourceCurrency: isBuyingUsd ? "USD" : "HTG",
          targetCurrency: isBuyingUsd ? "HTG" : "USD",
          exchangeRateType: rateType,
          appliedExchangeRate: appliedRate,
          htgEquivalentCents: Math.round(fxHtgEquivalent * 100),
          counterpartyName: counterpartyName.trim() || "Client Change Devises",
          description: `Change devises: ${isBuyingUsd ? "Achat USD / Versement HTG" : "Vente USD / Encaissement HTG"} @ ${appliedRate}`,
          notes: notes.trim(),
          idempotencyKey
        });
        toast.success(`Opération de change enregistrée avec succès au taux gelé de ${appliedRate} HTG.`);
      }

      setAmountStr("");
      setCounterpartyName("");
      setDescription("");
      setNotes("");
      onTransactionSuccess();
      setActiveTab("STATEMENT");
    } catch (err: any) {
      setErrorMessage(err.message || "Erreur lors de l'enregistrement de la transaction de guichet.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-2xl w-full p-5 sm:p-6 text-slate-100 shadow-2xl relative max-h-[90vh] flex flex-col">
        {/* CLOSE BUTTON */}
        <button
          onClick={onClose}
          className="absolute top-4 right-4 text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>

        {/* HEADER */}
        <div className="flex items-center gap-3 mb-4 shrink-0">
          <div className="p-3 bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 rounded-xl">
            <Receipt className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base sm:text-lg font-bold text-white">
                {statementOnly ? "Relevé & Historique de Caisse" : "Guichet & Opérations de Caisse"}
              </h2>
              <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                {till.currency}
              </span>
              <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                {till.code || till.name}
              </span>
            </div>
            <p className="text-xs text-slate-400">
              {statementOnly ? "Consultant" : "Guichetier"} : <span className="text-slate-200 font-semibold">{currentUser.name}</span> • Session :{" "}
              <span className="font-mono text-cyan-400">{currentSession ? currentSession.id.slice(0, 16) + "..." : "Aucune"}</span>
            </p>
          </div>
        </div>

        {/* BALANCE HIGHLIGHT */}
        <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 mb-4 flex items-center justify-between shrink-0">
          <div>
            <span className="text-[10px] uppercase font-semibold text-slate-500">Solde Actuel Disponible</span>
            <div className="text-xl font-bold font-mono text-emerald-400">
              {(till.balance_cents / 100).toLocaleString()} {till.currency}
            </div>
          </div>
          <div className="text-right">
            <span className="text-[10px] uppercase font-semibold text-slate-500">Compte Comptable Grand Livre</span>
            <div className="text-xs font-mono font-bold text-slate-300">
              {till.linked_account_code || (till.currency === "HTG" ? "1010" : "1020")} — {till.linked_account_name || "Caisse Centrale"}
            </div>
          </div>
        </div>

        {/* NAVIGATION TABS */}
        {!statementOnly && (
          <div className="flex items-center gap-2 border-b border-slate-800 pb-3 mb-4 shrink-0">
            <button
              onClick={() => setActiveTab("TRANSACTION")}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                activeTab === "TRANSACTION"
                  ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                  : "text-slate-400 hover:text-slate-200 hover:bg-slate-800/60"
              }`}
            >
              <Coins className="w-3.5 h-3.5 text-emerald-400" />
              <span>Nouvelle Transaction Guichet</span>
            </button>

            <button
              onClick={() => setActiveTab("STATEMENT")}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                activeTab === "STATEMENT"
                  ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/30"
                  : "text-slate-400 hover:text-slate-200 hover:bg-slate-800/60"
              }`}
            >
              <FileText className="w-3.5 h-3.5 text-cyan-400" />
              <span>Relevé de Caisse & Mouvements</span>
            </button>
          </div>
        )}

        {errorMessage && (
          <div className="mb-4 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-400 text-xs flex items-center gap-2 shrink-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* TAB 1: NEW TRANSACTION */}
        {!statementOnly && activeTab === "TRANSACTION" ? (
          <form onSubmit={handleSubmit} className="space-y-4 overflow-y-auto pr-1 flex-1">
            {/* OPERATION TYPE SELECTOR */}
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                Type d'Opération Guichet *
              </label>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => setTxType("ENCAISSEMENT")}
                  className={`py-2 px-3 rounded-xl text-xs font-bold border transition flex items-center justify-center gap-1.5 cursor-pointer ${
                    txType === "ENCAISSEMENT"
                      ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40 shadow-sm"
                      : "bg-slate-950 text-slate-400 border-slate-800 hover:bg-slate-800"
                  }`}
                >
                  <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Encaissement</span>
                </button>

                <button
                  type="button"
                  onClick={() => setTxType("DECAISSEMENT")}
                  className={`py-2 px-3 rounded-xl text-xs font-bold border transition flex items-center justify-center gap-1.5 cursor-pointer ${
                    txType === "DECAISSEMENT"
                      ? "bg-rose-500/20 text-rose-300 border-rose-500/40 shadow-sm"
                      : "bg-slate-950 text-slate-400 border-slate-800 hover:bg-slate-800"
                  }`}
                >
                  <ArrowUpRight className="w-3.5 h-3.5 text-rose-400" />
                  <span>Décaissement</span>
                </button>

                <button
                  type="button"
                  onClick={() => setTxType("FX")}
                  className={`py-2 px-3 rounded-xl text-xs font-bold border transition flex items-center justify-center gap-1.5 cursor-pointer ${
                    txType === "FX"
                      ? "bg-amber-500/20 text-amber-300 border-amber-500/40 shadow-sm"
                      : "bg-slate-950 text-slate-400 border-slate-800 hover:bg-slate-800"
                  }`}
                >
                  <RefreshCw className="w-3.5 h-3.5 text-amber-400" />
                  <span>Change Devises</span>
                </button>
              </div>
            </div>

            {/* FX SECTION */}
            {txType === "FX" && (
              <div className="bg-slate-950 p-3.5 rounded-xl border border-amber-500/30 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-amber-400 flex items-center gap-1.5">
                    <TrendingUp className="w-3.5 h-3.5" />
                    <span>Sens de l'opération de Change</span>
                  </span>
                  <button
                    type="button"
                    onClick={loadRates}
                    disabled={isLoadingRates}
                    className="text-[10px] text-cyan-400 hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${isLoadingRates ? "animate-spin" : ""}`} />
                    <span>Actualiser Taux</span>
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setFxDirection("BUY_USD");
                      loadRates();
                    }}
                    className={`py-1.5 px-2 rounded-lg text-xs font-semibold border transition text-left cursor-pointer ${
                      fxDirection === "BUY_USD"
                        ? "bg-amber-500/20 text-amber-300 border-amber-500/40"
                        : "bg-slate-900 text-slate-400 border-slate-800"
                    }`}
                  >
                    <div className="font-bold">Achat Dollars (Client vend USD)</div>
                    <div className="text-[10px] text-slate-400">Versement de Gourdes (HTG)</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setFxDirection("SELL_USD");
                      loadRates();
                    }}
                    className={`py-1.5 px-2 rounded-lg text-xs font-semibold border transition text-left cursor-pointer ${
                      fxDirection === "SELL_USD"
                        ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/40"
                        : "bg-slate-900 text-slate-400 border-slate-800"
                    }`}
                  >
                    <div className="font-bold">Vente Dollars (Client achète USD)</div>
                    <div className="text-[10px] text-slate-400">Encaissement de Gourdes (HTG)</div>
                  </button>
                </div>

                <div className="flex items-center justify-between pt-1 text-xs text-slate-300">
                  <span>Taux appliqué ({rateType}) :</span>
                  <span className="font-mono font-bold text-amber-400">1 USD = {appliedRate.toFixed(4)} HTG</span>
                </div>
              </div>
            )}

            {/* AMOUNT INPUT */}
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1">
                Montant de l'opération ({till.currency}) *
              </label>
              <div className="relative">
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  value={amountStr}
                  onChange={(e) => setAmountStr(e.target.value)}
                  placeholder="0.00"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-sm font-mono font-bold text-white focus:outline-none focus:border-emerald-500"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-mono font-bold text-emerald-400">
                  {till.currency}
                </span>
              </div>
            </div>

            {/* COUNTERPARTY */}
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1">
                Nom du Client / Bénéficiaire *
              </label>
              <div className="relative">
                <User className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  required
                  value={counterpartyName}
                  onChange={(e) => setCounterpartyName(e.target.value)}
                  placeholder="Ex : Jean Baptiste, Société S.A., etc."
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-9 pr-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
                />
              </div>
            </div>

            {/* DESCRIPTION & NOTES */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Motif / Libellé
                </label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Ex : Règlement facture 2026-001"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Remarques / Référence externe
                </label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Ex : Récépissé #9842"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
                />
              </div>
            </div>

            {/* SUBMIT BUTTON */}
            <div className="pt-3 border-t border-slate-800 flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 transition cursor-pointer"
              >
                Fermer
              </button>
              <button
                type="submit"
                disabled={isSubmitting || !canOperateTillTransactions}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition flex items-center gap-1.5 shadow-lg shadow-emerald-600/20 cursor-pointer disabled:opacity-50"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>{isSubmitting ? "Enregistrement..." : "Valider & Imputer au Grand Livre"}</span>
              </button>
            </div>
          </form>
        ) : (
          /* TAB 2: TILL STATEMENT */
          <div className="space-y-3 overflow-y-auto pr-1 flex-1">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <span className="text-xs font-semibold text-slate-300 block">
                  Relevé de Caisse Autoritaire (Source : Grand Livre • {HAITI_TIMEZONE})
                </span>
                {statement && sourceFilter !== "ALL" && (
                  <span className="text-[10px] text-cyan-400">
                    Filtre d'affichage actif — les soldes GL d'ouverture et de clôture restent complets et non altérés.
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {statement && (
                  <>
                    <button
                      type="button"
                      onClick={handleExportCsv}
                      className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Download className="w-3 h-3 text-emerald-400" />
                      <span>CSV</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleExportPrintableReport}
                      className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Printer className="w-3 h-3 text-cyan-400" />
                      <span>PDF / Imprimer</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={loadStatement}
                  disabled={isLoadingStatement}
                  className="text-[10px] text-cyan-400 hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${isLoadingStatement ? "animate-spin" : ""}`} />
                  <span>Actualiser</span>
                </button>
              </div>
            </div>

            {/* SOURCE FILTER CHIPS */}
            <div className="flex items-center gap-1.5 flex-wrap">
              {(
                [
                  { id: "ALL", label: "Tous" },
                  { id: "TELLER_TRANSACTION", label: "Guichet (TTX)" },
                  { id: "INTERNAL_TRANSFER", label: "Transferts (STT/TTS)" },
                  { id: "VARIANCE", label: "Écarts (1910/2910)" }
                ] as Array<{ id: TillStatementSourceFilter; label: string }>
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => {
                    setSourceFilter(chip.id);
                    setStatementPage(1);
                  }}
                  className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border transition cursor-pointer ${
                    sourceFilter === chip.id
                      ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/40"
                      : "bg-slate-950 text-slate-400 border-slate-800 hover:bg-slate-800"
                  }`}
                >
                  {chip.label}
                </button>
              ))}
            </div>

            {statementError ? (
              <div className="p-4 bg-red-500/10 border border-red-500/30 rounded-xl text-red-300 text-xs flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
                <div>
                  <p className="font-bold text-red-200">Erreur de calcul du relevé de caisse</p>
                  <p className="mt-0.5">{statementError}</p>
                </div>
              </div>
            ) : isLoadingStatement ? (
              <div className="py-12 text-center text-xs text-slate-400">
                Génération du relevé depuis les écritures comptables...
              </div>
            ) : !statement ? (
              <div className="py-12 text-center text-xs text-slate-500 bg-slate-950 rounded-xl border border-slate-800">
                Aucun relevé disponible.
              </div>
            ) : (
              <div className="space-y-3">
                {/* STATEMENT SUMMARY (ALWAYS FULL-GL AUTHORITATIVE) */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 bg-slate-950 p-3 rounded-xl border border-slate-800 text-xs">
                  <div>
                    <span className="text-[10px] text-slate-500 block">Solde d'Ouverture GL</span>
                    <span className="font-mono font-bold text-slate-200">
                      {((statement.openingBalanceCents ?? statement.opening_balance_cents ?? 0) / 100).toLocaleString()}{" "}
                      {statement.currency}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Total Entrées GL</span>
                    <span className="font-mono font-bold text-emerald-400">
                      +{((statement.totalInflowsCents ?? statement.total_inflows_cents ?? 0) / 100).toLocaleString()}{" "}
                      {statement.currency}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Total Sorties GL</span>
                    <span className="font-mono font-bold text-rose-400">
                      -{((statement.totalOutflowsCents ?? statement.total_outflows_cents ?? 0) / 100).toLocaleString()}{" "}
                      {statement.currency}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Solde Clôture GL</span>
                    <span className="font-mono font-bold text-cyan-300">
                      {((statement.closingBalanceCents ?? statement.closing_balance_cents ?? 0) / 100).toLocaleString()}{" "}
                      {statement.currency}
                    </span>
                  </div>
                </div>

                {statement.periodComparison && (
                  <div className="bg-slate-950/70 px-3 py-2 rounded-lg border border-slate-800 text-[10px] text-slate-400 flex items-center justify-between flex-wrap gap-2 font-mono">
                    <span>
                      Période précédente ({statement.periodComparison.previousStartDate} →{" "}
                      {statement.periodComparison.previousEndDate})
                    </span>
                    <span>
                      Delta Net :{" "}
                      <strong
                        className={
                          statement.periodComparison.netDeltaCents >= 0
                            ? "text-emerald-400"
                            : "text-rose-400"
                        }
                      >
                        {statement.periodComparison.netDeltaCents >= 0 ? "+" : ""}
                        {(statement.periodComparison.netDeltaCents / 100).toLocaleString()} {statement.currency}
                      </strong>
                    </span>
                  </div>
                )}

                {statement.movements.length === 0 ? (
                  <div className="py-10 text-center text-xs text-slate-500 bg-slate-950 rounded-xl border border-slate-800">
                    Aucun mouvement pour le filtre sélectionné.
                  </div>
                ) : (
                  <>
                    {/* MOVEMENTS TABLE */}
                    <div className="overflow-x-auto rounded-xl border border-slate-800">
                      <table className="w-full text-left text-[11px]">
                        <thead className="bg-slate-950 text-slate-400 uppercase text-[10px] font-semibold border-b border-slate-800">
                          <tr>
                            <th className="py-2 px-3">Date / Heure (HT)</th>
                            <th className="py-2 px-3">Code</th>
                            <th className="py-2 px-3">Contrepartie / Réf</th>
                            <th className="py-2 px-3 text-right">Montant ({statement.currency})</th>
                            <th className="py-2 px-3 text-right">GL Ref</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/60 font-mono">
                          {statement.movements.map((m) => {
                            const isInflow = m.inflow_cents > 0;
                            const amount = isInflow ? m.inflow_cents : m.outflow_cents;
                            return (
                              <tr key={m.id} className="hover:bg-slate-800/40 transition">
                                <td className="py-2 px-3 text-slate-400 text-[10px] whitespace-nowrap">
                                  {formatHaitiDateTime(m.date)}
                                </td>
                                <td className="py-2 px-3">
                                  <span
                                    className={`text-[9px] px-1.5 py-0.2 rounded font-bold uppercase ${
                                      isInflow
                                        ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
                                        : "bg-rose-500/10 text-rose-400 border border-rose-500/20"
                                    }`}
                                  >
                                    {m.code || m.type}
                                  </span>
                                </td>
                                <td className="py-2 px-3 text-slate-200 truncate max-w-[160px]">
                                  {m.description || "N/A"}
                                </td>
                                <td
                                  className={`py-2 px-3 text-right font-bold ${
                                    isInflow ? "text-emerald-400" : "text-rose-400"
                                  }`}
                                >
                                  {isInflow ? "+" : "-"}
                                  {(amount / 100).toLocaleString()}
                                </td>
                                <td className="py-2 px-3 text-right text-slate-500 text-[9px] truncate max-w-[90px]">
                                  {m.referenceId ? m.referenceId.slice(0, 10) + "..." : "GL"}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {/* PAGINATION BAR */}
                    {(statement.totalPages ?? 1) > 1 && (
                      <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1">
                        <span>
                          Page <strong className="text-white">{statement.page ?? statementPage}</strong> /{" "}
                          <strong className="text-white">{statement.totalPages ?? 1}</strong> (
                          {statement.filteredMovementsCount ?? statement.totalMovements ?? statement.movements.length} mouvements)
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={(statement.page ?? statementPage) <= 1 || isLoadingStatement}
                            onClick={() => setStatementPage((p) => Math.max(1, p - 1))}
                            className="p-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                          >
                            <ChevronLeft className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={!statement.hasMore || isLoadingStatement}
                            onClick={() => setStatementPage((p) => p + 1)}
                            className="p-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                          >
                            <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
