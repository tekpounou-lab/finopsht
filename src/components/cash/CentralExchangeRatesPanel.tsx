import React, { useMemo, useState } from "react";
import {
  CurrencyRateRepository,
  DailyExchangeRateGrid,
  ExchangeRate,
  RateTypology,
  getHaitiDateString
} from "../../repositories/CurrencyRateRepository";
import {
  CentralCurrencyConversionService,
  SupportedCurrency
} from "../../services/currency/CentralCurrencyConversionService";
import { toast } from "sonner";
import { ArrowLeftRight, Calendar, CheckCircle2, Plus, RefreshCw } from "lucide-react";

interface CentralExchangeRatesPanelProps {
  businessId: string;
  isAuthorized: boolean;
  pairRates: ExchangeRate[];
  activeGrid: DailyExchangeRateGrid | null;
  onRateSaved: () => Promise<void> | void;
}

const CURRENCIES: SupportedCurrency[] = ["USD", "HTG", "CAD", "EUR", "DOP"];

export const CentralExchangeRatesPanel: React.FC<CentralExchangeRatesPanelProps> = ({
  businessId,
  isAuthorized,
  pairRates,
  activeGrid,
  onRateSaved
}) => {
  const todayStr = getHaitiDateString();

  // Form state for directional rate pair
  const [fromCurrency, setFromCurrency] = useState<SupportedCurrency>("USD");
  const [toCurrency, setToCurrency] = useState<SupportedCurrency>("HTG");
  const [typology, setTypology] = useState<RateTypology>("BRH");
  const [rateValue, setRateValue] = useState<string>("134.25");
  const [validFrom, setValidFrom] = useState<string>(todayStr);
  const [validTo, setValidTo] = useState<string>("");
  const [source, setSource] = useState<"official_brh" | "manual" | "external">("manual");
  const [justification, setJustification] = useState<string>("");
  const [savingPair, setSavingPair] = useState<boolean>(false);

  // Simulator state
  const [simAmount, setSimAmount] = useState<string>("100");
  const [simFrom, setSimFrom] = useState<SupportedCurrency>("USD");
  const [simTo, setSimTo] = useState<SupportedCurrency>("HTG");
  const [simDate, setSimDate] = useState<string>(todayStr);
  const [simTypology, setSimTypology] = useState<RateTypology>("BRH");

  const dailyGridsMap = useMemo(() => {
    const map: Record<string, DailyExchangeRateGrid> = {};
    if (activeGrid?.effectiveDate) {
      map[activeGrid.effectiveDate] = activeGrid;
    }
    return map;
  }, [activeGrid]);

  const simulation = useMemo(() => {
    const amt = parseFloat(simAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      return { ok: false as const, error: "Saisissez un montant positif." };
    }
    try {
      const res = CentralCurrencyConversionService.convert({
        amount: amt,
        fromCurrency: simFrom,
        toCurrency: simTo,
        operationDate: simDate,
        typology: simTypology,
        pairRates,
        dailyGrids: dailyGridsMap
      });
      return { ok: true as const, res };
    } catch (err: any) {
      return { ok: false as const, error: err?.message || "Aucun taux applicable." };
    }
  }, [simAmount, simFrom, simTo, simDate, simTypology, pairRates, dailyGridsMap]);

  const handleSavePair = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthorized) return;
    if (fromCurrency === toCurrency) {
      toast.error("Les devises source et cible doivent être différentes.");
      return;
    }
    const parsedRate = parseFloat(rateValue);
    if (!Number.isFinite(parsedRate) || parsedRate <= 0) {
      toast.error("Le taux doit être un nombre strictement positif.");
      return;
    }
    if (validTo && validFrom > validTo) {
      toast.error("La date de début de validité ne peut pas dépasser la date de fin.");
      return;
    }

    setSavingPair(true);
    try {
      await CurrencyRateRepository.savePairRate({
        businessId,
        fromCurrency,
        toCurrency,
        typology,
        rate: parsedRate,
        effectiveDate: validFrom,
        validFrom,
        ...(validTo ? { validTo } : {}),
        source,
        ...(justification.trim() ? { justification: justification.trim() } : {})
      });
      toast.success(`Taux ${fromCurrency} → ${toCurrency} enregistré (${parsedRate}).`);
      setJustification("");
      await onRateSaved();
    } catch (err: any) {
      toast.error(err?.message || "Erreur lors de l'enregistrement du taux.");
    } finally {
      setSavingPair(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Directional Rates & Validity Periods */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-5 space-y-5 shadow-xl">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <Calendar className="w-4 h-4 text-cyan-400" />
              Paires Directionnelles & Périodes de Validité (HTG / USD)
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Définissez indépendamment USD → HTG et HTG → USD avec date d'effet, expiration et source (Officiel BRH / Manuel).
            </p>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            {pairRates.length} taux enregistré(s)
          </span>
        </div>

        {isAuthorized && (
          <form onSubmit={handleSavePair} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-8 gap-3 items-end bg-slate-950/60 p-4 rounded-xl border border-slate-800">
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Source</label>
              <select
                value={fromCurrency}
                onChange={(e) => setFromCurrency(e.target.value as SupportedCurrency)}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-white"
              >
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Cible</label>
              <select
                value={toCurrency}
                onChange={(e) => setToCurrency(e.target.value as SupportedCurrency)}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-white"
              >
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Taux Direct</label>
              <input
                type="number"
                step="0.000001"
                min="0.000001"
                value={rateValue}
                onChange={(e) => setRateValue(e.target.value)}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs font-mono text-white"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Typologie</label>
              <select
                value={typology}
                onChange={(e) => setTypology(e.target.value as RateTypology)}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-white"
              >
                <option value="BRH">BRH</option>
                <option value="ACHAT_CLIENT">ACHAT_CLIENT</option>
                <option value="VENTE_CLIENT">VENTE_CLIENT</option>
                <option value="ACHAT_ENVOIE">ACHAT_ENVOIE</option>
                <option value="VENTE_ENVOIE">VENTE_ENVOIE</option>
              </select>
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Origine</label>
              <select
                value={source}
                onChange={(e) => setSource(e.target.value as any)}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-white"
              >
                <option value="official_brh">Officiel BRH</option>
                <option value="manual">Manuel</option>
                <option value="external">Source Externe</option>
              </select>
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Valide dès</label>
              <input
                type="date"
                value={validFrom}
                onChange={(e) => setValidFrom(e.target.value)}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-white"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Expire le (opt.)</label>
              <input
                type="date"
                value={validTo}
                onChange={(e) => setValidTo(e.target.value)}
                className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-white"
              />
            </div>
            <button
              type="submit"
              disabled={savingPair}
              className="px-3 py-2 bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs rounded-lg flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            >
              {savingPair ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              Enregistrer
            </button>
          </form>
        )}

        {/* Pair Rates History Table */}
        <div className="overflow-x-auto border border-slate-800 rounded-xl">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-950/80 border-b border-slate-800 text-[10px] font-mono uppercase text-slate-400">
                <th className="p-3">Paire</th>
                <th className="p-3">Typologie</th>
                <th className="p-3 text-right">Taux (1 Source = X Cible)</th>
                <th className="p-3">Origine</th>
                <th className="p-3">Période de validité</th>
                <th className="p-3 text-center">Statut au {todayStr}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {pairRates.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-5 text-center text-slate-500 italic">
                    Aucun taux directionnel spécifique enregistré. La grille journalière ci-dessus sert de référence par défaut.
                  </td>
                </tr>
              ) : (
                pairRates.slice(0, 20).map((r) => {
                  const status = CentralCurrencyConversionService.classifyRateValidity(r, todayStr);
                  return (
                    <tr key={r.id} className="hover:bg-slate-800/30">
                      <td className="p-3 font-mono font-bold text-white">
                        {r.fromCurrency} → {r.toCurrency}
                      </td>
                      <td className="p-3 font-mono text-slate-300">{r.typology || "BRH"}</td>
                      <td className="p-3 text-right font-mono font-bold text-cyan-300">{r.rate}</td>
                      <td className="p-3">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                            r.source === "official_brh" || r.source === "brh"
                              ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                              : r.source === "external"
                              ? "bg-indigo-500/20 text-indigo-300 border border-indigo-500/30"
                              : "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                          }`}
                        >
                          {r.source === "official_brh" || r.source === "brh"
                            ? "OFFICIEL BRH"
                            : r.source === "external"
                            ? "EXTERNE"
                            : r.source === "auto_inherited"
                            ? "HÉRITÉ"
                            : "MANUEL"}
                        </span>
                      </td>
                      <td className="p-3 font-mono text-slate-400">
                        {r.validFrom || r.effectiveDate} {r.validTo ? `→ ${r.validTo}` : "→ Sans expiration"}
                      </td>
                      <td className="p-3 text-center">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                            status === "CURRENT"
                              ? "bg-emerald-500/20 text-emerald-400"
                              : status === "FUTURE"
                              ? "bg-cyan-500/20 text-cyan-300"
                              : "bg-slate-800 text-slate-400"
                          }`}
                        >
                          {status === "CURRENT" ? "APPLICABLE" : status === "FUTURE" ? "FUTUR" : "EXPIRÉ"}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Central Conversion Simulator */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-5 space-y-4 shadow-xl">
        <h3 className="text-sm font-bold text-white flex items-center gap-2">
          <ArrowLeftRight className="w-4 h-4 text-emerald-400" />
          Simulateur de Conversion Centrale (Selon Date d'Opération)
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <div>
            <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Montant</label>
            <input
              type="number"
              step="0.01"
              value={simAmount}
              onChange={(e) => setSimAmount(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono text-white"
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">De</label>
            <select
              value={simFrom}
              onChange={(e) => setSimFrom(e.target.value as SupportedCurrency)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white"
            >
              {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div>
            <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Vers</label>
            <select
              value={simTo}
              onChange={(e) => setSimTo(e.target.value as SupportedCurrency)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white"
            >
              {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div>
            <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Date Opération</label>
            <input
              type="date"
              value={simDate}
              onChange={(e) => setSimDate(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white"
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Typologie</label>
            <select
              value={simTypology}
              onChange={(e) => setSimTypology(e.target.value as RateTypology)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white"
            >
              <option value="BRH">BRH</option>
              <option value="ACHAT_CLIENT">ACHAT_CLIENT</option>
              <option value="VENTE_CLIENT">VENTE_CLIENT</option>
              <option value="ACHAT_ENVOIE">ACHAT_ENVOIE</option>
              <option value="VENTE_ENVOIE">VENTE_ENVOIE</option>
            </select>
          </div>
        </div>

        {simulation.ok ? (
          <div className="p-4 rounded-xl bg-emerald-950/30 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-4 text-xs">
            <div className="flex items-center gap-2.5 text-emerald-200">
              <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
              <div>
                <div className="font-bold">
                  {simulation.res.originalAmount.toLocaleString()} {simulation.res.originalCurrency} ={" "}
                  <span className="text-base font-mono text-emerald-300">
                    {simulation.res.convertedAmount.toLocaleString()} {simulation.res.targetCurrency}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400 font-mono">
                  Taux appliqué : {simulation.res.appliedRate} | Source : {simulation.res.rateSource} | Date effective :{" "}
                  {simulation.res.effectiveDate}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="p-3 rounded-xl bg-amber-950/30 border border-amber-500/30 text-xs text-amber-200">
            {simulation.error}
          </div>
        )}
      </div>
    </div>
  );
};
