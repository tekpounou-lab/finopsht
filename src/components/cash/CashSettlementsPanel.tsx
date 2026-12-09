import React, { useState, useEffect, useCallback, useMemo } from "react";
import { CashSettlement } from "../../types/cash-basis";
import { CashSettlementRepository } from "../../repositories/CashSettlementRepository";
import { CurrencyRateRepository } from "../../repositories/CurrencyRateRepository";
import { CentralCurrencyConversionService } from "../../services/currency/CentralCurrencyConversionService";
import { normalizeRole } from "../../domains/rbac/operationalProfilePolicy";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Plus,
  RefreshCw,
  Search,
  CheckCircle2,
  AlertCircle,
  Banknote,
  X,
  Lock
} from "lucide-react";
import { toast } from "sonner";

interface CashSettlementsPanelProps {
  businessId: string;
  branchId?: string;
  currentUser: {
    id: string;
    name: string;
    role: string;
    branch_id?: string;
    branchId?: string;
  };
}

const SETTLEMENT_WRITE_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MANAGER",
  "ACCOUNTANT"
]);

const CATEGORY_LABELS: Record<CashSettlement["category"], string> = {
  SALES_COLLECTION: "Encaissement Ventes",
  SUPPLIER_PAYMENT: "Paiement Fournisseur",
  PAYROLL_PAYMENT: "Paiement Paie",
  ADVANCE_PAYMENT: "Avance Employé",
  RENT: "Loyer",
  TRANSFER: "Transfert",
  OTHER: "Autre"
};

const METHOD_LABELS: Record<CashSettlement["method"], string> = {
  CASH: "Espèces",
  BANK_TRANSFER: "Virement Bancaire",
  CHECK: "Chèque",
  MOBILE_MONEY: "Mobile Money"
};

export function summarizeSettlements(items: CashSettlement[]) {
  const totals = {
    HTG: { cashInCents: 0, cashOutCents: 0, netCents: 0 },
    USD: { cashInCents: 0, cashOutCents: 0, netCents: 0 }
  };
  for (const s of items) {
    const cur = s.currency === "USD" ? "USD" : "HTG";
    const amt = Number.isFinite(s.amount_cents) ? s.amount_cents : 0;
    if (s.type === "CASH_IN") {
      totals[cur].cashInCents += amt;
    } else {
      totals[cur].cashOutCents += amt;
    }
    totals[cur].netCents = totals[cur].cashInCents - totals[cur].cashOutCents;
  }
  return totals;
}

export const CashSettlementsPanel: React.FC<CashSettlementsPanelProps> = ({
  businessId,
  branchId = "",
  currentUser
}) => {
  const [settlements, setSettlements] = useState<CashSettlement[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<"ALL" | "CASH_IN" | "CASH_OUT">("ALL");
  const [currencyFilter, setCurrencyFilter] = useState<"ALL" | "HTG" | "USD">("ALL");

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [date, setDate] = useState(() => new Date().toISOString().split("T")[0]);
  const [type, setType] = useState<"CASH_IN" | "CASH_OUT">("CASH_IN");
  const [amountInput, setAmountInput] = useState("");
  const [currency, setCurrency] = useState<"HTG" | "USD">("HTG");
  const [method, setMethod] = useState<CashSettlement["method"]>("BANK_TRANSFER");
  const [category, setCategory] = useState<CashSettlement["category"]>("SALES_COLLECTION");
  const [reference, setReference] = useState("");

  const normalizedRole = normalizeRole(currentUser?.role) || "UNASSIGNED";
  const canCreateSettlement = SETTLEMENT_WRITE_ROLES.has(normalizedRole);
  const effectiveBranchId = (currentUser?.branch_id || currentUser?.branchId || branchId || "").trim();

  const loadSettlements = useCallback(async () => {
    if (!businessId) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const list = await CashSettlementRepository.getByBusiness(businessId);
      const sorted = [...list].sort((a, b) =>
        (b.date || b.created_at || "").localeCompare(a.date || a.created_at || "")
      );
      setSettlements(sorted);
    } catch (err: any) {
      setLoadError(err?.message || "Impossible de charger les règlements de trésorerie.");
    } finally {
      setIsLoading(false);
    }
  }, [businessId]);

  useEffect(() => {
    loadSettlements();
  }, [loadSettlements]);

  const filteredSettlements = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return settlements.filter((s) => {
      if (typeFilter !== "ALL" && s.type !== typeFilter) return false;
      if (currencyFilter !== "ALL" && s.currency !== currencyFilter) return false;
      if (q) {
        const refMatch = (s.reference || "").toLowerCase().includes(q);
        const catMatch = (CATEGORY_LABELS[s.category] || s.category).toLowerCase().includes(q);
        if (!refMatch && !catMatch) return false;
      }
      return true;
    });
  }, [settlements, typeFilter, currencyFilter, searchQuery]);

  const summary = useMemo(() => summarizeSettlements(filteredSettlements), [filteredSettlements]);

  const resetForm = () => {
    setDate(new Date().toISOString().split("T")[0]);
    setType("CASH_IN");
    setAmountInput("");
    setCurrency("HTG");
    setMethod("BANK_TRANSFER");
    setCategory("SALES_COLLECTION");
    setReference("");
    setFormError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreateSettlement || isSubmitting) return;

    setFormError(null);
    const parsedAmount = Number(amountInput);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setFormError("Le montant doit être un nombre strictement positif.");
      return;
    }
    const amountCents = Math.round(parsedAmount * 100);
    if (amountCents <= 0) {
      setFormError("Le montant en centimes doit être supérieur à zéro.");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
      setFormError("La date doit être au format YYYY-MM-DD.");
      return;
    }
    if (!reference.trim()) {
      setFormError("La référence du règlement est obligatoire.");
      return;
    }

    setIsSubmitting(true);
    try {
      const settlementId = `settle_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      let fxMetadata: Record<string, any> | undefined;
      if (currency === "USD") {
        try {
          const [pairRates, dailyGrid] = await Promise.all([
            CurrencyRateRepository.listPairRates(businessId, 50),
            CurrencyRateRepository.getTodayRatesWithFallback(businessId, date.trim())
          ]);
          const fx = CentralCurrencyConversionService.convert({
            amount: parsedAmount,
            fromCurrency: "USD",
            toCurrency: "HTG",
            operationDate: date.trim(),
            typology: "BRH",
            pairRates,
            dailyGrids: dailyGrid?.effectiveDate ? { [dailyGrid.effectiveDate]: dailyGrid } : {}
          });
          fxMetadata = {
            original_amount_cents: amountCents,
            original_currency: "USD",
            applied_exchange_rate: fx.appliedRate,
            target_currency: "HTG",
            converted_amount_htg_cents: Math.round(fx.convertedAmount * 100),
            rate_source: fx.rateSource,
            rate_effective_date: fx.effectiveDate
          };
        } catch {
          // Non-blocking if no rate configured; original USD settlement still preserved
        }
      }

      const payload: CashSettlement & { branch_id?: string } = {
        id: settlementId,
        business_id: businessId,
        date: date.trim(),
        type,
        amount_cents: amountCents,
        currency,
        method,
        reference: reference.trim(),
        category,
        created_at: new Date().toISOString(),
        created_by: currentUser.id,
        ...(effectiveBranchId ? { branch_id: effectiveBranchId } : {}),
        ...(fxMetadata ? { metadata: fxMetadata } : {})
      };

      await CashSettlementRepository.save(payload);
      toast.success(`Règlement ${reference.trim()} enregistré côté serveur.`);
      setIsModalOpen(false);
      resetForm();
      await loadSettlements();
    } catch (err: any) {
      const msg = err?.message || "Échec lors de l'enregistrement du règlement.";
      setFormError(msg);
      toast.error(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-900 border border-slate-800 rounded-2xl p-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400">
            <Banknote className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-100">Règlements de Trésorerie (Cash Settlements)</h3>
            <p className="text-xs text-slate-400">
              Suivi des encaissements et décaissements vérifiés côté serveur (audit HMAC V2).
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadSettlements}
            disabled={isLoading}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 border border-slate-700 transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
            <span>Actualiser</span>
          </button>

          {canCreateSettlement ? (
            <button
              type="button"
              onClick={() => {
                resetForm();
                setIsModalOpen(true);
              }}
              className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-sm transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Nouveau Règlement</span>
            </button>
          ) : (
            <span className="px-3 py-1.5 rounded-xl bg-slate-800/80 border border-slate-700 text-slate-400 text-[11px] font-medium flex items-center gap-1.5">
              <Lock className="w-3 h-3" />
              Lecture seule ({normalizedRole})
            </span>
          )}
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl">
          <div className="text-[11px] font-semibold text-slate-400 uppercase">Encaissements (HTG)</div>
          <div className="text-lg font-bold font-mono text-emerald-400 mt-1">
            +{(summary.HTG.cashInCents / 100).toLocaleString()} HTG
          </div>
        </div>
        <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl">
          <div className="text-[11px] font-semibold text-slate-400 uppercase">Décaissements (HTG)</div>
          <div className="text-lg font-bold font-mono text-rose-400 mt-1">
            -{(summary.HTG.cashOutCents / 100).toLocaleString()} HTG
          </div>
        </div>
        <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl">
          <div className="text-[11px] font-semibold text-slate-400 uppercase">Flux Net (HTG)</div>
          <div className={`text-lg font-bold font-mono mt-1 ${summary.HTG.netCents >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
            {(summary.HTG.netCents / 100).toLocaleString()} HTG
          </div>
        </div>
        <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl">
          <div className="text-[11px] font-semibold text-slate-400 uppercase">Flux Net (USD)</div>
          <div className={`text-lg font-bold font-mono mt-1 ${summary.USD.netCents >= 0 ? "text-cyan-300" : "text-rose-300"}`}>
            {(summary.USD.netCents / 100).toLocaleString()} USD
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 bg-slate-900/70 border border-slate-800 rounded-xl p-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Rechercher par référence ou catégorie..."
            className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500/60"
          />
        </div>
        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as any)}
          className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
        >
          <option value="ALL">Tous les types</option>
          <option value="CASH_IN">Encaissements (CASH_IN)</option>
          <option value="CASH_OUT">Décaissements (CASH_OUT)</option>
        </select>
        <select
          value={currencyFilter}
          onChange={(e) => setCurrencyFilter(e.target.value as any)}
          className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
        >
          <option value="ALL">Toutes devises</option>
          <option value="HTG">HTG</option>
          <option value="USD">USD</option>
        </select>
      </div>

      {/* Table / Loading / Empty / Error */}
      {loadError ? (
        <div className="bg-rose-500/10 border border-rose-500/30 rounded-2xl p-6 text-center text-xs text-rose-300 flex flex-col items-center gap-2">
          <AlertCircle className="w-5 h-5" />
          <span>{loadError}</span>
        </div>
      ) : isLoading ? (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-10 text-center text-xs text-slate-400">
          Chargement des règlements de trésorerie...
        </div>
      ) : filteredSettlements.length === 0 ? (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-10 text-center text-xs text-slate-400">
          Aucun règlement de trésorerie trouvé pour ces critères.
        </div>
      ) : (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950/60 text-[11px] uppercase text-slate-400">
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Référence</th>
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4">Catégorie</th>
                  <th className="py-3 px-4">Méthode</th>
                  <th className="py-3 px-4 text-right">Montant</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-xs">
                {filteredSettlements.map((s) => (
                  <tr key={s.id} className="hover:bg-slate-800/40 transition-colors">
                    <td className="py-3 px-4 font-mono text-slate-300">{s.date}</td>
                    <td className="py-3 px-4 font-mono font-semibold text-slate-100">{s.reference}</td>
                    <td className="py-3 px-4">
                      {s.type === "CASH_IN" ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[11px] font-semibold">
                          <ArrowDownLeft className="w-3 h-3" /> Encaissement
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-400 border border-rose-500/30 text-[11px] font-semibold">
                          <ArrowUpRight className="w-3 h-3" /> Décaissement
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-slate-300">{CATEGORY_LABELS[s.category] || s.category}</td>
                    <td className="py-3 px-4 text-slate-400">{METHOD_LABELS[s.method] || s.method}</td>
                    <td
                      className={`py-3 px-4 text-right font-mono font-bold ${
                        s.type === "CASH_IN" ? "text-emerald-400" : "text-rose-400"
                      }`}
                    >
                      {s.type === "CASH_IN" ? "+" : "-"}
                      {(s.amount_cents / 100).toLocaleString()} {s.currency}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Creation Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
              <h4 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                Nouveau Règlement de Trésorerie
              </h4>
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="text-slate-400 hover:text-slate-200 p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-5 space-y-4">
              {formError && (
                <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-xs text-rose-300">
                  {formError}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-400 mb-1">Date</label>
                  <input
                    type="date"
                    value={date}
                    onChange={(e) => setDate(e.target.value)}
                    required
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-400 mb-1">Type</label>
                  <select
                    value={type}
                    onChange={(e) => setType(e.target.value as "CASH_IN" | "CASH_OUT")}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-100"
                  >
                    <option value="CASH_IN">Encaissement (CASH_IN)</option>
                    <option value="CASH_OUT">Décaissement (CASH_OUT)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-[11px] font-semibold text-slate-400 mb-1">Montant</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    placeholder="0.00"
                    required
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-400 mb-1">Devise</label>
                  <select
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value as "HTG" | "USD")}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-100"
                  >
                    <option value="HTG">HTG</option>
                    <option value="USD">USD</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-400 mb-1">Catégorie</label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as CashSettlement["category"])}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-100"
                  >
                    {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-400 mb-1">Méthode</label>
                  <select
                    value={method}
                    onChange={(e) => setMethod(e.target.value as CashSettlement["method"])}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-100"
                  >
                    {Object.entries(METHOD_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Référence</label>
                <input
                  type="text"
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                  placeholder="Ex: VIR-2026-0042 ou FAC-108"
                  required
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-100"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold disabled:opacity-50"
                >
                  {isSubmitting ? "Enregistrement..." : "Enregistrer"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
