import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Branch, LedgerTransaction } from "../../types";
import { BankReconciliation } from "../../types/accounting";
import { CashSettlement } from "../../types/cash-basis";
import { ExchangeRate, CurrencyRateRepository } from "../../repositories/CurrencyRateRepository";
import { CashSettlementRepository } from "../../repositories/CashSettlementRepository";
import { BankReconciliationRepository } from "../../repositories/accounting/BankReconciliationRepository";
import { FinancialAlertRepository } from "../../repositories/analytics/FinancialAlertRepository";
import {
  AlertSeverity,
  AlertStatus,
  AnomalyCategory,
  FinancialAnomalyAlert,
  FinancialAnomalyAndForecastEngine
} from "../../domains/analytics/services/FinancialAnomalyAndForecastEngine";
import { toast } from "sonner";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Filter,
  History,
  Loader2,
  RefreshCw,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
  XCircle
} from "lucide-react";

interface FinancialIntelligencePanelProps {
  businessId: string;
  currentRole?: string;
  actorBranchId?: string;
  branches?: Branch[];
  ledgerTransactions: LedgerTransaction[];
}

const TRIAGE_ALLOWED_ROLES = new Set(["OWNER", "ADMIN", "MANAGER", "ACCOUNTANT", "SUPER_ADMIN"]);

const CATEGORY_LABELS: Record<AnomalyCategory, string> = {
  UNUSUAL_AMOUNT: "Montant inhabituel",
  UNUSUAL_FREQUENCY: "Fréquence élevée",
  POTENTIAL_DUPLICATE: "Doublon potentiel",
  CASHFLOW_SWING: "Variation de flux",
  CASH_LEDGER_GAP: "Écart Trésorerie / GL",
  BANK_RECONCILIATION_GAP: "Écart Rapprochement Bancaire",
  FX_RATE_VARIATION: "Variation Taux de Change",
  BRANCH_CATEGORY_SPIKE: "Pic Agence / Catégorie"
};

export const FinancialIntelligencePanel: React.FC<FinancialIntelligencePanelProps> = ({
  businessId,
  currentRole = "OWNER",
  actorBranchId,
  branches = [],
  ledgerTransactions
}) => {
  const roleUpper = (currentRole || "OWNER").toUpperCase();
  const canTriage = TRIAGE_ALLOWED_ROLES.has(roleUpper);
  const isBranchLockedManager = roleUpper === "MANAGER" && Boolean(actorBranchId);

  const [settlements, setSettlements] = useState<CashSettlement[]>([]);
  const [reconciliations, setReconciliations] = useState<BankReconciliation[]>([]);
  const [exchangeRates, setExchangeRates] = useState<ExchangeRate[]>([]);
  const [persistedAlerts, setPersistedAlerts] = useState<FinancialAnomalyAlert[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [expandedAlertId, setExpandedAlertId] = useState<string | null>(null);
  const [reviewNote, setReviewNote] = useState<string>("");

  // Filters
  const [branchFilter, setBranchFilter] = useState<string>(
    isBranchLockedManager ? actorBranchId! : "ALL"
  );
  const [categoryFilter, setCategoryFilter] = useState<string>("ALL");
  const [severityFilter, setSeverityFilter] = useState<string>("ALL");
  const [statusFilter, setStatusFilter] = useState<string>("ALL");
  const [startDate, setStartDate] = useState<string>("");
  const [endDate, setEndDate] = useState<string>("");
  const [forecastCurrency, setForecastCurrency] = useState<"HTG" | "USD">("HTG");

  const loadIntelligenceSources = useCallback(async () => {
    if (!businessId) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [loadedSettlements, loadedRecons, loadedRates, loadedAlerts] = await Promise.all([
        CashSettlementRepository.getByBusiness(businessId),
        BankReconciliationRepository.listByBusiness(businessId, 50),
        CurrencyRateRepository.listPairRates(businessId, 100),
        FinancialAlertRepository.listByBusiness(businessId, 150)
      ]);
      setSettlements(loadedSettlements);
      setReconciliations(loadedRecons);
      setExchangeRates(loadedRates);
      setPersistedAlerts(loadedAlerts);
    } catch (err: any) {
      setLoadError(err?.message || "Erreur lors du chargement des sources d'intelligence financière.");
    } finally {
      setLoading(false);
    }
  }, [businessId]);

  useEffect(() => {
    loadIntelligenceSources();
  }, [loadIntelligenceSources]);

  const scopedLedgerTxs = useMemo(() => {
    if (!isBranchLockedManager) return ledgerTransactions;
    return ledgerTransactions.filter((t) => !t.branch_id || t.branch_id === actorBranchId);
  }, [ledgerTransactions, isBranchLockedManager, actorBranchId]);

  const detectedAlerts = useMemo(() => {
    const raw = FinancialAnomalyAndForecastEngine.detectAnomalies({
      businessId,
      ledgerTransactions: scopedLedgerTxs,
      cashSettlements: settlements,
      bankReconciliations: reconciliations,
      exchangeRates
    });

    const persistedMap = new Map(persistedAlerts.map((a) => [a.id, a]));
    return raw.map((alert) => {
      const saved = persistedMap.get(alert.id);
      if (!saved) return alert;
      return {
        ...alert,
        status: saved.status,
        reviewedBy: saved.reviewedBy,
        reviewedAt: saved.reviewedAt,
        reviewNote: saved.reviewNote,
        history: saved.history
      };
    });
  }, [businessId, scopedLedgerTxs, settlements, reconciliations, exchangeRates, persistedAlerts]);

  const filteredAlerts = useMemo(() => {
    return detectedAlerts.filter((a) => {
      if (isBranchLockedManager && a.branchId && a.branchId !== actorBranchId) return false;
      if (branchFilter !== "ALL" && a.branchId !== branchFilter) return false;
      if (categoryFilter !== "ALL" && a.category !== categoryFilter) return false;
      if (severityFilter !== "ALL" && a.severity !== (severityFilter as AlertSeverity)) return false;
      if (statusFilter !== "ALL" && a.status !== (statusFilter as AlertStatus)) return false;
      if (startDate && a.date < startDate) return false;
      if (endDate && a.date > endDate) return false;
      return true;
    });
  }, [
    detectedAlerts,
    isBranchLockedManager,
    actorBranchId,
    branchFilter,
    categoryFilter,
    severityFilter,
    statusFilter,
    startDate,
    endDate
  ]);

  const forecast = useMemo(() => {
    return FinancialAnomalyAndForecastEngine.generateFinancialForecast(
      {
        businessId,
        ledgerTransactions: scopedLedgerTxs,
        cashSettlements: settlements,
        bankReconciliations: reconciliations,
        exchangeRates
      },
      forecastCurrency
    );
  }, [businessId, scopedLedgerTxs, settlements, reconciliations, exchangeRates, forecastCurrency]);

  const handleUpdateAlertStatus = async (alert: FinancialAnomalyAlert, status: AlertStatus) => {
    if (!canTriage || updatingId) return;
    setUpdatingId(alert.id);
    try {
      const updated = await FinancialAlertRepository.updateStatus({
        alert,
        status,
        note: reviewNote
      });
      setPersistedAlerts((prev) => {
        const rest = prev.filter((p) => p.id !== updated.id);
        return [updated, ...rest];
      });
      setReviewNote("");
      toast.success(`Alerte marquée comme ${status}.`);
    } catch (err: any) {
      toast.error(err?.message || "Impossible de mettre à jour le statut de l'alerte.");
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-950/60 border border-slate-800 p-4 rounded-2xl">
        <div>
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-cyan-400" />
            Intelligence Financière : Anomalies & Prévisions ({detectedAlerts.length} alerte(s))
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Analyse explicable sur les écritures réelles, règlements, rapprochements bancaires et taux FX (aucune écriture modifiée automatiquement).
          </p>
        </div>
        <button
          onClick={loadIntelligenceSources}
          disabled={loading}
          className="px-3 py-1.5 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-xl transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          Actualiser l'Analyse
        </button>
      </div>

      {loadError && (
        <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-500/40 text-xs text-rose-200">
          {loadError}
        </div>
      )}

      {/* Predictive Cash-Flow Forecast Card */}
      <div className="bg-slate-950/70 border border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h4 className="text-xs font-bold uppercase tracking-wider text-cyan-300 flex items-center gap-2">
              {forecast.trendDirection === "IMPROVING" ? (
                <TrendingUp className="w-4 h-4 text-emerald-400" />
              ) : forecast.trendDirection === "DEGRADING" ? (
                <TrendingDown className="w-4 h-4 text-rose-400" />
              ) : (
                <TrendingUp className="w-4 h-4 text-amber-400" />
              )}
              Prévisions de Trésorerie & Exposition FX ({forecast.currency})
            </h4>
            <p className="text-[11px] text-slate-400 mt-0.5">{forecast.reliabilityNote}</p>
          </div>

          <div className="flex items-center gap-2">
            <span className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800 text-[10px] font-mono text-slate-300">
              Fiabilité : <strong>{forecast.reliabilityLevel}</strong> ({forecast.dataPointsCount} mois)
            </span>
            <select
              value={forecastCurrency}
              onChange={(e) => setForecastCurrency(e.target.value as "HTG" | "USD")}
              className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1 text-xs text-white"
            >
              <option value="HTG">HTG</option>
              <option value="USD">USD</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div className="bg-slate-900/80 border border-slate-800 p-3 rounded-xl">
            <span className="text-[10px] text-slate-400 uppercase block">Tendance Flux Net</span>
            <span className="font-mono font-bold text-white">{forecast.trendDirection}</span>
          </div>
          <div className="bg-slate-900/80 border border-slate-800 p-3 rounded-xl">
            <span className="text-[10px] text-slate-400 uppercase block">Besoin Liquidité Estimé</span>
            <span className="font-mono font-bold text-amber-300">
              {forecast.estimatedLiquidityNeed.toLocaleString()} {forecast.currency}
            </span>
          </div>
          <div className="bg-slate-900/80 border border-slate-800 p-3 rounded-xl">
            <span className="text-[10px] text-slate-400 uppercase block">Exposition Nette USD</span>
            <span className="font-mono font-bold text-cyan-300">
              {forecast.fxExposureUsd.toLocaleString()} USD
            </span>
          </div>
          <div className="bg-slate-900/80 border border-slate-800 p-3 rounded-xl">
            <span className="text-[10px] text-slate-400 uppercase block">Volatilité USD/HTG</span>
            <span className="font-mono font-bold text-slate-200">
              {forecast.fxVolatilityPct !== null ? `${forecast.fxVolatilityPct}%` : "Données insuffisantes"}
            </span>
          </div>
        </div>

        {forecast.status === "INSUFFICIENT_HISTORY" ? (
          <div className="p-4 rounded-xl bg-amber-950/25 border border-amber-500/30 text-xs text-amber-200">
            {forecast.reliabilityNote} Périodes détectées : {forecast.periodsCovered.join(", ") || "Aucune"}.
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-800 rounded-xl">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-900 text-[10px] font-mono uppercase text-slate-400 border-b border-slate-800">
                  <th className="p-2.5">Période</th>
                  <th className="p-2.5">Type</th>
                  <th className="p-2.5 text-right">Encaissements</th>
                  <th className="p-2.5 text-right">Décaissements</th>
                  <th className="p-2.5 text-right">Flux Net</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 font-mono">
                {forecast.series.slice(-6).map((pt) => (
                  <tr key={`${pt.kind}_${pt.period}`} className={pt.kind === "FORECAST" ? "bg-cyan-950/20" : ""}>
                    <td className="p-2.5 text-white">{pt.period}</td>
                    <td className="p-2.5">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] ${
                          pt.kind === "FORECAST"
                            ? "bg-cyan-500/20 text-cyan-300"
                            : "bg-slate-800 text-slate-300"
                        }`}
                      >
                        {pt.kind === "FORECAST" ? "PRÉVISION" : "RÉEL"}
                      </span>
                    </td>
                    <td className="p-2.5 text-right text-emerald-400">{pt.cashIn.toLocaleString()}</td>
                    <td className="p-2.5 text-right text-rose-400">{pt.cashOut.toLocaleString()}</td>
                    <td className={`p-2.5 text-right font-bold ${pt.netCashFlow >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                      {pt.netCashFlow.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Filters */}
      <div className="bg-slate-950/60 border border-slate-800 p-4 rounded-2xl space-y-3">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-300">
          <Filter className="w-3.5 h-3.5 text-cyan-400" />
          Filtrer les anomalies ({filteredAlerts.length} affichée(s))
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
          <select
            disabled={isBranchLockedManager}
            value={branchFilter}
            onChange={(e) => setBranchFilter(e.target.value)}
            className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white disabled:opacity-60"
          >
            <option value="ALL">Toutes les agences</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
          >
            <option value="ALL">Toutes catégories</option>
            {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
          <select
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value)}
            className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
          >
            <option value="ALL">Toutes gravités</option>
            <option value="HIGH">HIGH</option>
            <option value="MEDIUM">MEDIUM</option>
            <option value="LOW">LOW</option>
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
          >
            <option value="ALL">Tous statuts</option>
            <option value="OPEN">À EXAMINER (OPEN)</option>
            <option value="REVIEWED">EXAMINÉE (REVIEWED)</option>
            <option value="CONFIRMED">CONFIRMÉE (CONFIRMED)</option>
            <option value="DISMISSED">ÉCARTÉE (DISMISSED)</option>
          </select>
          <input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
          />
          <input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-white"
          />
        </div>
      </div>

      {/* Alerts List */}
      {loading && filteredAlerts.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-cyan-400" /> Analyse des données financières en cours...
        </div>
      ) : filteredAlerts.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-400 border border-dashed border-slate-800 rounded-2xl">
          Aucune anomalie détectée pour les critères sélectionnés.
        </div>
      ) : (
        <div className="space-y-3">
          {filteredAlerts.map((alert) => {
            const isExpanded = expandedAlertId === alert.id;
            return (
              <div
                key={alert.id}
                className={`p-4 rounded-xl border transition ${
                  alert.status === "DISMISSED"
                    ? "bg-slate-950/40 border-slate-800 opacity-70"
                    : alert.severity === "HIGH"
                    ? "bg-rose-950/20 border-rose-500/30"
                    : "bg-amber-950/20 border-amber-500/30"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                          alert.severity === "HIGH"
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {alert.severity}
                      </span>
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-200">
                        {CATEGORY_LABELS[alert.category]}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                          alert.status === "CONFIRMED"
                            ? "bg-rose-500/20 text-rose-300"
                            : alert.status === "REVIEWED"
                            ? "bg-cyan-500/20 text-cyan-300"
                            : alert.status === "DISMISSED"
                            ? "bg-slate-800 text-slate-400"
                            : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {alert.status}
                      </span>
                      <span className="text-[11px] font-mono text-slate-400">
                        {alert.date} · {alert.sourceModule}
                      </span>
                    </div>

                    <div className="text-xs font-bold text-white">{alert.title}</div>
                    <p className="text-xs text-slate-300">{alert.explanation}</p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      onClick={() => setExpandedAlertId(isExpanded ? null : alert.id)}
                      className="px-2.5 py-1.5 text-[11px] font-semibold bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 rounded-lg transition cursor-pointer"
                    >
                      {isExpanded ? "Masquer détails" : "Détails & Audit"}
                    </button>

                    {canTriage && (
                      <>
                        <button
                          disabled={updatingId === alert.id}
                          onClick={() => handleUpdateAlertStatus(alert, "REVIEWED")}
                          className="px-2.5 py-1.5 text-[11px] font-semibold bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 border border-cyan-500/40 rounded-lg transition flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <Eye className="w-3 h-3" /> Examinée
                        </button>
                        <button
                          disabled={updatingId === alert.id}
                          onClick={() => handleUpdateAlertStatus(alert, "CONFIRMED")}
                          className="px-2.5 py-1.5 text-[11px] font-semibold bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40 rounded-lg transition flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <AlertTriangle className="w-3 h-3" /> Confirmer
                        </button>
                        <button
                          disabled={updatingId === alert.id}
                          onClick={() => handleUpdateAlertStatus(alert, "DISMISSED")}
                          className="px-2.5 py-1.5 text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-lg transition flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <XCircle className="w-3 h-3" /> Écarter
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {isExpanded && (
                  <div className="mt-3 pt-3 border-t border-slate-800/80 space-y-2 text-[11px]">
                    <div className="text-slate-300 font-mono">
                      Règle déclenchée : <strong className="text-cyan-300">{alert.ruleTriggered}</strong>
                    </div>
                    <div className="text-slate-400 font-mono">
                      Opérations sources ({alert.sourceIds.length}) : {alert.sourceIds.join(", ") || "N/A"}
                    </div>

                    {canTriage && (
                      <input
                        type="text"
                        value={reviewNote}
                        onChange={(e) => setReviewNote(e.target.value)}
                        placeholder="Note d'examen optionnelle avant changement de statut..."
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white"
                      />
                    )}

                    {alert.history && alert.history.length > 0 && (
                      <div className="bg-slate-950/70 p-2.5 rounded-lg border border-slate-800 space-y-1">
                        <div className="font-bold text-slate-300 flex items-center gap-1.5">
                          <History className="w-3 h-3 text-cyan-400" /> Historique du traitement
                        </div>
                        {alert.history.map((h, i) => (
                          <div key={i} className="text-slate-400 font-mono flex flex-wrap gap-2">
                            <span className="text-cyan-300">{h.status}</span>
                            <span>par {h.actorUid} ({h.actorRole})</span>
                            <span>le {new Date(h.timestamp).toLocaleString()}</span>
                            {h.note && <span className="text-slate-200">— {h.note}</span>}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
