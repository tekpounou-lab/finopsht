import React from "react";
import { createPortal } from "react-dom";
import { TrendingDown, AlertTriangle } from "lucide-react";
import { Employee, LedgerTransaction, PayrollRecord, Business } from "../../../types";
import { EnrichedDepartmentMetric } from "../types";
import type { NormalizationContext } from "../../../domains/analytics/utils/NormalizedAmountResolver";
import {
  computeDepartmentExpenseBreakdown,
  resolveDashboardCurrencyState,
  formatAlreadyConvertedMoney,
  type DashboardCurrencyState,
} from "../../../domains/analytics/utils/dashboardFinancialIntegrity";

interface BIDepartmentExpensesModalProps {
  selectedDept: EnrichedDepartmentMetric | null;
  onClose: () => void;
  employees: Employee[];
  ledgerTransactions: LedgerTransaction[];
  payrollRecords?: PayrollRecord[];
  currentBusiness?: Business;
  selectedBranchId: string;
  startDate: string;
  endDate: string;
  accountingBasis?: "CASH" | "ACCRUAL";
  currencyState?: DashboardCurrencyState;
  normalizationContext?: NormalizationContext;
  isSocialTaxEnabled?: boolean;
}

export const BIDepartmentExpensesModal: React.FC<BIDepartmentExpensesModalProps> = ({
  selectedDept,
  onClose,
  employees,
  ledgerTransactions,
  payrollRecords = [],
  currentBusiness,
  selectedBranchId,
  startDate,
  endDate,
  accountingBasis = "CASH",
  currencyState,
  normalizationContext,
  isSocialTaxEnabled = false,
}) => {
  if (!selectedDept) return null;

  const d = selectedDept;
  const resolvedCurrencyState =
    currencyState || resolveDashboardCurrencyState("HTG", null, true);
  const displayCurrency = resolvedCurrencyState.effectiveCurrency;

  const breakdown = computeDepartmentExpenseBreakdown({
    departmentId: d.departmentId,
    employees,
    ledgerTransactions,
    payrollRecords,
    businessId: currentBusiness?.id,
    selectedBranchId,
    startDate,
    endDate,
    accountingBasis,
    currencyState: resolvedCurrencyState,
    normalizationContext,
    isSocialTaxEnabled,
  });

  const formatMoney = (val: number) => formatAlreadyConvertedMoney(val, displayCurrency);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-sm animate-in fade-in duration-200"
      id="origin-expenses-modal-overlay"
    >
      <div
        className="w-full max-w-3xl bg-slate-900 border border-slate-850 rounded-xl shadow-2xl flex flex-col overflow-hidden max-h-[85vh] animate-in zoom-in-95 duration-200 font-sans"
        id="origin-expenses-modal"
      >
        {/* Header */}
        <div className="p-4 border-b border-slate-800 bg-slate-950/40 flex items-center justify-between">
          <div className="flex flex-col gap-0.5">
            <h3 className="text-xs font-extrabold uppercase text-slate-200 tracking-wider flex items-center gap-1.5 font-mono">
              <span className="p-1 rounded bg-rose-500/10 text-rose-400">
                <TrendingDown className="w-4 h-4" />
              </span>
              Origine des Dépenses : {d.departmentName}
            </h3>
            <span className="text-[10px] text-slate-400 font-mono">
              Total Consolidé ({accountingBasis}) :{" "}
              <span className="text-rose-400 font-bold">
                {formatMoney(breakdown.grandTotalDisplay)}
              </span>{" "}
              · Période du {startDate || "début"} au {endDate || "aujourd'hui"}
            </span>
          </div>
          <button
            onClick={onClose}
            className="p-1 px-2.5 rounded bg-slate-800/80 hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition text-[11px] font-mono cursor-pointer border border-slate-750"
            type="button"
          >
            [X]
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto flex-1 flex flex-col gap-4">
          {resolvedCurrencyState.rateUnavailableWarning && (
            <div
              role="status"
              className="flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
              <span>{resolvedCurrencyState.rateUnavailableWarning}</span>
            </div>
          )}

          {/* SSOT Methodology Explanation */}
          <div className="p-3.5 bg-slate-950/50 border border-rose-950/30 rounded-lg text-xs leading-relaxed text-slate-300">
            <p className="mb-2 font-bold text-slate-100">
              Règles SSOT de consolidation ({accountingBasis === "CASH" ? "Trésorerie — CASH" : "Engagement — ACCRUAL"})
            </p>
            <ul className="list-disc pl-5 space-y-1 text-slate-400 font-mono text-[10px]">
              <li>
                <strong className="text-slate-200 font-semibold">Dépenses d'exploitation :</strong>{" "}
                Écritures <span className="text-rose-400 bg-rose-950/25 px-1 rounded font-bold">EXPENSE</span> actives imputées au département ou à ses collaborateurs (hors écritures annulées/extournées et hors doublons liés à un cycle de paie).
              </li>
              <li>
                <strong className="text-slate-200 font-semibold">Masse salariale réelle :</strong>{" "}
                Écritures <span className="text-indigo-400 bg-indigo-950/25 px-1 rounded font-bold">PAYROLL</span> du Grand Livre, ou fiches de paie validées ({accountingBasis === "CASH" ? "payées uniquement" : "engagées sur la période"}) lorsqu'aucune écriture GL de paie n'existe. Aucune estimation synthétique n'est injectée.
              </li>
            </ul>
          </div>

          {/* Aggregated summary */}
          <div className="grid grid-cols-3 gap-3">
            <div className="bg-slate-950/40 p-3 rounded-lg border border-slate-800">
              <span className="text-[9px] text-slate-500 uppercase tracking-wider block font-bold font-mono">
                Dépenses Exploitation
              </span>
              <span className="text-lg font-mono font-bold text-rose-400">
                {formatMoney(breakdown.ledgerExpenseTotalDisplay)}
              </span>
              <span className="text-[9px] text-slate-500 block font-mono">
                Grand Livre (hors annulées)
              </span>
            </div>

            <div className="bg-slate-950/40 p-3 rounded-lg border border-slate-800">
              <span className="text-[9px] text-slate-500 uppercase tracking-wider block font-bold font-mono">
                Masse Salariale ({accountingBasis})
              </span>
              <span className={`text-lg font-mono font-bold ${breakdown.payrollTotalDisplay > 0 ? "text-indigo-400" : "text-slate-500"}`}>
                {formatMoney(breakdown.payrollTotalDisplay)}
              </span>
              <span className="text-[9px] text-slate-400 block font-mono">
                Réel comptabilisé (sans doublon)
              </span>
            </div>

            <div className="bg-slate-950/40 p-3 rounded-lg border border-slate-850 bg-gradient-to-br from-rose-950/10 to-slate-900/50">
              <span className="text-[9px] text-rose-400 uppercase tracking-wider block font-bold font-mono">
                Total Consolidé
              </span>
              <span className="text-lg font-mono font-bold text-rose-400">
                {formatMoney(breakdown.grandTotalDisplay)}
              </span>
              <span className="text-[9px] text-slate-400 block font-mono">
                Somme exacte des lignes ci-dessous
              </span>
            </div>
          </div>

          {/* Detail Table */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[10px] uppercase font-bold text-slate-400 font-mono tracking-wider">
              Détail des Écritures Réelles ({breakdown.items.length})
            </span>

            {breakdown.items.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 border border-dashed border-slate-800 rounded-lg bg-slate-950/20 font-mono">
                Aucune dépense active (exploitation ou paie) enregistrée pour ce département sur cette période.
              </div>
            ) : (
              <div className="border border-slate-850 rounded-lg overflow-hidden bg-slate-950/30">
                <table className="w-full text-left font-mono text-[10px] border-collapse">
                  <thead>
                    <tr className="bg-slate-950/80 border-b border-slate-850 text-slate-400 uppercase text-[8.5px] tracking-wider">
                      <th className="p-2.5">Date</th>
                      <th className="p-2.5">Source</th>
                      <th className="p-2.5">Catégorie</th>
                      <th className="p-2.5">Description</th>
                      <th className="p-2.5">Employé / Tiers</th>
                      <th className="p-2.5 text-right">Montant ({displayCurrency})</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-850/60">
                    {breakdown.items.map((item, _i) => (
                      <tr key={`${item.id}-${_i}`} className="hover:bg-slate-900/40 transition">
                        <td className="p-2.5 text-slate-300 font-mono whitespace-nowrap">{item.date}</td>
                        <td className="p-2.5">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[8.5px] font-bold border ${
                              item.source === "LEDGER_EXPENSE"
                                ? "bg-rose-950/30 border-rose-800/40 text-rose-300"
                                : "bg-indigo-950/30 border-indigo-800/40 text-indigo-300"
                            }`}
                          >
                            {item.source === "LEDGER_EXPENSE"
                              ? "GL Dépense"
                              : item.source === "LEDGER_PAYROLL"
                                ? "GL Paie"
                                : "Fiche Paie"}
                          </span>
                        </td>
                        <td className="p-2.5">
                          <span className="px-1.5 py-0.5 rounded text-[8.5px] font-bold bg-slate-900 border border-slate-800 text-slate-300">
                            {item.category}
                          </span>
                        </td>
                        <td className="p-2.5 text-slate-400 max-w-xs truncate" title={item.description}>
                          {item.description}
                        </td>
                        <td className="p-2.5 text-slate-300 uppercase">
                          {item.employeeName ? (
                            <span className="text-cyan-400 font-sans text-[9px] font-bold">
                              👤 {item.employeeName}
                            </span>
                          ) : (
                            <span className="text-slate-500 italic">Général</span>
                          )}
                        </td>
                        <td className="p-2.5 text-right text-rose-400 font-bold whitespace-nowrap">
                          -{formatMoney(item.displayAmount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="p-3.5 border-t border-slate-800 bg-slate-950/60 flex justify-end">
          <button
            onClick={onClose}
            className="px-5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 transition text-xs font-mono font-semibold tracking-wide cursor-pointer"
            type="button"
          >
            Fermer
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
