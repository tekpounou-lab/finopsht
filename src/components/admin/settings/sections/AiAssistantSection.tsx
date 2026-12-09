import React, { useState } from "react";
import { Bot, Sparkles, Activity, Send, BrainCircuit, AlertTriangle, Lock, RefreshCw } from "lucide-react";
import { useBusinessContext } from "../../../../contexts/BusinessContext";
import { useAuth } from "../../../../hooks/useAuth";
import { PermissionService } from "../../../../services/PermissionService";
import { safeFetchJson } from "../../../../utils/safeFetch";
import { FinancialRatioEngine } from "../../../../services/cfo/FinancialRatioEngine";
import { canUseSettingsAiAssistant, isSecurityOrAuthError } from "../utils/settingsP2Utils";

interface ChatMessage {
  role: "bot" | "user";
  text: string;
  source?: "API_CFO" | "DETERMINISTIC_FALLBACK" | "ERROR";
}

export default function AiAssistantSection() {
  const {
    currentBusiness,
    employees = [],
    ledgerTransactions = [],
    attendanceRecords = [],
    payrollRecords = [],
  } = useBusinessContext();
  const { role: authRole } = useAuth();
  const effectiveRole = authRole || PermissionService.getRole();
  const isAuthorized = canUseSettingsAiAssistant(effectiveRole);

  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      role: "bot",
      text: "Assistant CFO FINOPS prêt. Posez une question pour lancer une analyse réelle sur les données financières et RH de votre organisation.",
    },
  ]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [lastReport, setLastReport] = useState<any | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const runAnalysis = async (questionText: string) => {
    const q = questionText.trim();
    if (!q || loading) return;
    setErrorMsg(null);

    if (!isAuthorized) {
      setErrorMsg("Accès refusé : rôle non autorisé pour l'Assistant IA Stratégique.");
      return;
    }
    if (!currentBusiness?.id) {
      setErrorMsg("Aucune organisation active sélectionnée.");
      return;
    }

    setMessages((prev) => [...prev, { role: "user", text: q }]);
    setInput("");
    setLoading(true);

    const payload = {
      business: currentBusiness,
      employees: employees.slice(0, 500),
      ledger: ledgerTransactions.slice(0, 1000),
      attendance: attendanceRecords.slice(0, 1000),
      payroll: payrollRecords.slice(0, 500),
      userQuestion: q,
    };

    try {
      const response = await safeFetchJson("/api/cfo/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const isDeniedByServer = response?.metrics?.cash_flow === "[ACCÈS REFUSÉ]";
      if (isDeniedByServer) {
        setLastReport(null);
        setErrorMsg(response?.summary || "Accès refusé par le contrôleur RBAC serveur.");
        setMessages((prev) => [
          ...prev,
          {
            role: "bot",
            text: response?.summary || "Accès refusé par le contrôleur RBAC serveur.",
            source: "ERROR",
          },
        ]);
      } else {
        setLastReport(response);
        setMessages((prev) => [
          ...prev,
          {
            role: "bot",
            text: response?.summary || "Analyse CFO terminée.",
            source: "API_CFO",
          },
        ]);
      }
    } catch (err: any) {
      if (isSecurityOrAuthError(err)) {
        const secMsg = err?.message || "Accès refusé (authentification ou autorisation requise).";
        setLastReport(null);
        setErrorMsg(`Erreur de sécurité : ${secMsg}`);
        setMessages((prev) => [
          ...prev,
          {
            role: "bot",
            text: `Accès refusé par le serveur : ${secMsg}`,
            source: "ERROR",
          },
        ]);
      } else {
        const reason = err?.message || "Endpoint /api/cfo/analyze indisponible";
        const fallback = FinancialRatioEngine.calculate(payload, reason);
        setLastReport(fallback);
        setErrorMsg(`Service IA distant indisponible (${reason}). Affichage des ratios déterministes calculés localement.`);
        setMessages((prev) => [
          ...prev,
          {
            role: "bot",
            text: fallback?.summary || "Ratios financiers déterministes calculés localement.",
            source: "DETERMINISTIC_FALLBACK",
          },
        ]);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-8" id="ai-assistant-root">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-bold text-slate-100 uppercase tracking-tight flex items-center gap-2">
            <Bot className="w-6 h-6 text-cyan-400" />
            Assistant AI Strategic
          </h3>
          <p className="text-xs text-slate-500 font-medium mt-1">
            Analyse financière réelle via <span className="font-mono">/api/cfo/analyze</span> et repli déterministe <span className="font-mono">FinancialRatioEngine</span>.
          </p>
        </div>
        <div className="flex items-center gap-2 px-3 py-1.5 bg-cyan-500/10 border border-cyan-500/20 rounded-lg">
          <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
          <span className="text-[10px] font-bold text-cyan-400 uppercase tracking-widest">
            {loading ? "Analyse en cours..." : "Moteur CFO Réel"}
          </span>
        </div>
      </div>

      {!isAuthorized && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center gap-3 text-xs text-rose-300">
          <Lock className="w-4 h-4 shrink-0" />
          <span>Accès refusé : l'Assistant AI Stratégique requiert le rôle OWNER, ADMIN ou SUPER_ADMIN.</span>
        </div>
      )}

      {errorMsg && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center gap-2.5 text-xs text-amber-300">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* Calculated / Real Insights Panel */}
        <div className="lg:col-span-5 space-y-4">
          <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest flex items-center gap-2 mb-2">
            <Activity className="w-4 h-4 text-cyan-400" />
            Indicateurs & Recommandations Réelles
          </h4>

          {!lastReport ? (
            <div className="p-5 rounded-2xl bg-slate-900/50 border border-slate-800 text-xs text-slate-400 leading-relaxed">
              Aucune analyse exécutée pour cette session. Posez une question ou utilisez un raccourci pour interroger le moteur CFO sur vos données réelles ({ledgerTransactions.length} écritures, {employees.length} employés).
            </div>
          ) : (
            <div className="space-y-3">
              {lastReport.metrics && (
                <div className="p-4 rounded-2xl bg-slate-900/50 border border-slate-800 space-y-2 text-xs font-mono">
                  <div className="flex justify-between">
                    <span className="text-slate-400">Cashflow :</span>
                    <span className="text-cyan-300 font-bold">{String(lastReport.metrics.cash_flow ?? "N/D")}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Marge / Ratio :</span>
                    <span className="text-emerald-300 font-bold">{String(lastReport.metrics.profit_ratio ?? "N/D")}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Score Santé :</span>
                    <span className="text-slate-200 font-bold">{String(lastReport.metrics.financial_health_score ?? "N/D")}</span>
                  </div>
                </div>
              )}

              {(lastReport.recommendations || lastReport.alerts || []).slice(0, 4).map((rec: any, idx: number) => (
                <div key={idx} className="p-4 rounded-2xl bg-slate-900/50 border border-slate-800 text-xs text-slate-300 leading-relaxed">
                  {typeof rec === "string" ? rec : (rec.text || rec.message || JSON.stringify(rec))}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Chat Interface */}
        <div className="lg:col-span-7 flex flex-col glass rounded-2xl overflow-hidden border border-slate-800 h-[560px]">
          <div className="p-4 border-b border-slate-800 bg-slate-900/30 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-full bg-cyan-500/20 flex items-center justify-center border border-cyan-500/30">
                <BrainCircuit className="w-4 h-4 text-cyan-400" />
              </div>
              <div>
                <p className="text-xs font-bold text-slate-100 uppercase tracking-tight">FinOps CFO Engine</p>
                <p className="text-[9px] text-emerald-500 font-bold uppercase">
                  {loading ? "Traitement..." : "Prêt"}
                </p>
              </div>
            </div>
            {loading && <RefreshCw className="w-4 h-4 text-cyan-400 animate-spin" />}
          </div>

          <div className="flex-1 overflow-y-auto p-6 space-y-4 custom-scrollbar">
            {messages.map((m, i) => (
              <div key={i} className={`flex ${m.role === "bot" ? "justify-start" : "justify-end"}`}>
                <div
                  className={`max-w-[85%] p-4 rounded-2xl text-xs leading-relaxed ${
                    m.role === "bot"
                      ? "bg-slate-900 text-slate-300 border border-slate-800"
                      : "bg-cyan-600 text-slate-950 font-bold shadow-lg shadow-cyan-500/10"
                  }`}
                >
                  {m.source && (
                    <span className="block text-[9px] font-mono uppercase tracking-wider text-cyan-400 mb-1">
                      {m.source === "API_CFO" ? "Réponse Serveur /api/cfo/analyze" : "Calcul Déterministe Local"}
                    </span>
                  )}
                  {m.text}
                </div>
              </div>
            ))}
          </div>

          <div className="p-4 border-t border-slate-800 bg-slate-950/50">
            <div className="relative">
              <input
                type="text"
                value={input}
                disabled={!isAuthorized || loading}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && runAnalysis(input)}
                placeholder="Posez une question financière sur votre organisation..."
                className="w-full bg-slate-900 border border-slate-800 rounded-xl py-3 pl-4 pr-12 text-sm text-slate-200 outline-none focus:border-cyan-500/50 disabled:opacity-50"
              />
              <button
                type="button"
                disabled={!isAuthorized || loading || !input.trim()}
                onClick={() => runAnalysis(input)}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-2 bg-cyan-500 text-slate-950 rounded-lg hover:bg-cyan-400 disabled:opacity-40 cursor-pointer"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {[
                "Analyse de la masse salariale et rentabilité",
                "Audit des risques et dépenses inhabituelles",
                "Score de santé financière actuel",
              ].map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={!isAuthorized || loading}
                  onClick={() => runAnalysis(prompt)}
                  className="px-3 py-1 rounded-full bg-slate-900 border border-slate-800 text-[10px] text-slate-400 hover:text-slate-200 hover:border-slate-700 disabled:opacity-40 cursor-pointer"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
