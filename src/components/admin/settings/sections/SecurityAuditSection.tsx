import React, { useState, useEffect } from "react";
import { Lock, ShieldCheck, Activity, Search, Filter, ShieldAlert, Eye, Terminal, Clock, User, Globe, RefreshCw } from "lucide-react";
import { useBusinessContext } from "../../../../contexts/BusinessContext";
import { ForensicLogRepository } from "../../../../repositories/ForensicLogRepository";
import { ForensicLog } from "../../../../types";
import { SECURITY_POLICIES_REGISTRY } from "../utils/settingsP2Utils";
import { DeviceApprovalPanel } from "../../../security/DeviceApprovalPanel";

export default function SecurityAuditSection() {
  const { currentBusiness, forensicLogs: ctxForensicLogs } = useBusinessContext();
  const [activeTab, setActiveTab] = useState<"DEVICES" | "POLICIES" | "AUDIT">("DEVICES");
  const [logs, setLogs] = useState<ForensicLog[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");

  useEffect(() => {
    let isMounted = true;
    if (currentBusiness?.id) {
      setIsLoading(true);
      ForensicLogRepository.listByBusiness(currentBusiness.id, 50)
        .then((res) => {
          if (isMounted) {
            setLogs(res.length > 0 ? res : (ctxForensicLogs || []));
            setIsLoading(false);
          }
        })
        .catch(() => {
          if (isMounted) {
            setLogs(ctxForensicLogs || []);
            setIsLoading(false);
          }
        });
    } else if (ctxForensicLogs && ctxForensicLogs.length > 0) {
      setLogs(ctxForensicLogs);
    }
    return () => {
      isMounted = false;
    };
  }, [currentBusiness?.id, ctxForensicLogs]);

  const filteredLogs = logs.filter(log => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      (log.action && log.action.toLowerCase().includes(q)) ||
      (log.userName && log.userName.toLowerCase().includes(q)) ||
      (log.details && log.details.toLowerCase().includes(q)) ||
      ((log as any).module && (log as any).module.toLowerCase().includes(q))
    );
  });

  return (
    <div className="space-y-6" id="security-section-root">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-bold text-slate-100 uppercase tracking-tight">Centre de Sécurité & Audit</h3>
          <p className="text-xs text-slate-500 font-medium mt-1">Surveillez l'intégrité de votre ERP et configurez les barrières de protection.</p>
        </div>
        <div className="flex gap-2 p-1 bg-slate-900 rounded-xl border border-slate-800">
          <button
            onClick={() => setActiveTab("DEVICES")}
            className={`px-4 py-1.5 rounded-lg text-[10px] font-bold transition-all ${activeTab === "DEVICES" ? "bg-slate-800 text-cyan-400 shadow-sm" : "text-slate-500 hover:text-slate-300"}`}
          >
            APPAREILS & BORNES
          </button>
          <button 
            onClick={() => setActiveTab("POLICIES")}
            className={`px-4 py-1.5 rounded-lg text-[10px] font-bold transition-all ${activeTab === "POLICIES" ? "bg-slate-800 text-cyan-400 shadow-sm" : "text-slate-500 hover:text-slate-300"}`}
          >
            POLITIQUES
          </button>
          <button 
            onClick={() => setActiveTab("AUDIT")}
            className={`px-4 py-1.5 rounded-lg text-[10px] font-bold transition-all ${activeTab === "AUDIT" ? "bg-slate-800 text-cyan-400 shadow-sm" : "text-slate-500 hover:text-slate-300"}`}
          >
            JOURNAL D'AUDIT
          </button>
        </div>
      </div>

      {activeTab === "DEVICES" ? (
        <DeviceApprovalPanel />
      ) : activeTab === "POLICIES" ? (
        <div className="space-y-4">
          <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200 flex items-center gap-3">
            <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
            <span>
              Transparence sécurité : aucun bouton factice n'est activé. Les contrôles ci-dessous ne sont pas encore appliqués par Firebase Authentication ou <span className="font-mono">server.ts</span> et sont explicitement marqués <strong className="font-mono">NOT_IMPLEMENTED</strong>.
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {SECURITY_POLICIES_REGISTRY.map((policy) => (
              <div key={policy.id} className="glass rounded-2xl p-6 space-y-3 border border-slate-900">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h4 className="text-xs font-bold text-slate-200">{policy.title}</h4>
                    <p className="text-[11px] text-slate-400 mt-1">{policy.description}</p>
                  </div>
                  <span className="px-2 py-0.5 rounded bg-slate-900 border border-amber-500/30 text-[9px] font-mono font-bold text-amber-300 shrink-0">
                    {policy.status}
                  </span>
                </div>
                <p className="text-[10px] text-slate-500 font-mono border-t border-slate-900 pt-3">
                  {policy.technicalReason}
                </p>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="glass rounded-2xl overflow-hidden border border-slate-900">
          <div className="p-4 border-b border-slate-900 bg-slate-900/30 flex items-center justify-between">
            <div className="flex items-center gap-4">
              <div className="relative w-64">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500" />
                <input 
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Rechercher une action..."
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg py-1.5 pl-9 pr-3 text-[11px] text-slate-300 outline-none focus:border-cyan-500/30 transition-all"
                />
              </div>
            </div>
            <p className="text-[10px] font-bold text-cyan-500/80 uppercase tracking-widest flex items-center gap-2">
              {isLoading && <RefreshCw className="w-3 h-3 animate-spin text-cyan-400" />}
              Temps Réel : Actif
            </p>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-950/50">
                  <th className="px-6 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-widest border-b border-slate-900">Horodatage</th>
                  <th className="px-6 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-widest border-b border-slate-900">Acteur</th>
                  <th className="px-6 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-widest border-b border-slate-900">Action</th>
                  <th className="px-6 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-widest border-b border-slate-900">Signature / Hash</th>
                  <th className="px-6 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-widest border-b border-slate-900">Détails</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-900 font-mono">
                {filteredLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-6 py-8 text-center text-xs text-slate-500">
                      Aucun journal d'audit trouvé pour cette entreprise.
                    </td>
                  </tr>
                ) : (
                  filteredLogs.map(log => (
                    <tr key={log.id} className="hover:bg-slate-900/30 transition-colors">
                      <td className="px-6 py-4">
                        <div className="flex items-center gap-2">
                          <Clock className="w-3 h-3 text-slate-600" />
                          <span className="text-[10px] text-slate-400">
                            {log.timestamp ? new Date(log.timestamp).toLocaleString("fr-FR") : "N/A"}
                          </span>
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <div className="flex items-center gap-2">
                          <User className="w-3 h-3 text-slate-600" />
                          <span className="text-[10px] text-slate-300 font-bold">{log.userName || log.actorId || "SYSTEM"}</span>
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <span className="text-[10px] font-bold text-cyan-500/80">{log.action}</span>
                      </td>
                      <td className="px-6 py-4">
                        <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-900 text-slate-400 border border-slate-800 font-mono truncate max-w-[120px] inline-block">
                          {log.signature ? log.signature.substring(0, 16) + "..." : "UNSIGNED"}
                        </span>
                      </td>
                      <td className="px-6 py-4">
                        <span className="text-[10px] text-slate-400 max-w-xs truncate block">
                          {log.details || "-"}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="p-4 border-t border-slate-900 bg-slate-950/50 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <Terminal className="w-4 h-4 text-slate-600" />
              <p className="text-[10px] text-slate-500">
                Affichage de {filteredLogs.length} logs d'audit sur {logs.length} enregistrés dans la source de vérité.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
