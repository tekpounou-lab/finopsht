import React, { useState } from "react";
import { Database, Download, ShieldAlert, Archive, CheckCircle2, AlertTriangle, Lock } from "lucide-react";
import { useBusinessContext } from "../../../../contexts/BusinessContext";
import { useAuth } from "../../../../hooks/useAuth";
import { PermissionService } from "../../../../services/PermissionService";
import { safeFetchJson } from "../../../../utils/safeFetch";
import {
  canExportGovernanceData,
  ExportCategory,
  ExportFormat,
} from "../utils/settingsP2Utils";

export default function DataManagementSection() {
  const { currentBusiness, ledgerTransactions = [], employees = [], forensicLogs = [] } = useBusinessContext();
  const { role: authRole } = useAuth();
  const effectiveRole = authRole || PermissionService.getRole();
  const isAuthorized = canExportGovernanceData(effectiveRole);

  const [exportStatus, setExportStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [exportingKey, setExportingKey] = useState<string | null>(null);

  const triggerBrowserDownload = (filename: string, content: string, mimeType: string) => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleExport = async (category: ExportCategory, format: ExportFormat) => {
    setExportStatus(null);
    if (!isAuthorized) {
      setExportStatus({
        type: "error",
        message: "Accès refusé : seuls OWNER et SUPER_ADMIN peuvent exporter les données de gouvernance.",
      });
      return;
    }
    if (!currentBusiness?.id) {
      setExportStatus({ type: "error", message: "Aucune organisation active sélectionnée." });
      return;
    }

    const key = `${category}_${format}`;
    setExportingKey(key);
    try {
      const result = await safeFetchJson<{
        filename: string;
        content: string;
        mimeType: string;
        recordCount: number;
        auditLogId: string;
      }>("/api/governance/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId: currentBusiness.id,
          category,
          format,
        }),
      });

      if (!result?.filename || typeof result.content !== "string" || !result.auditLogId) {
        throw new Error("Réponse d'export serveur incomplète ou non journalisée.");
      }

      triggerBrowserDownload(result.filename, result.content, result.mimeType);

      setExportStatus({
        type: "success",
        message: `Export serveur ${result.filename} généré (${result.recordCount} enregistrement(s), audit #${result.auditLogId}).`,
      });
    } catch (err: any) {
      setExportStatus({
        type: "error",
        message: err?.message || "Échec lors de la génération de l'export serveur.",
      });
    } finally {
      setExportingKey(null);
    }
  };

  return (
    <div className="space-y-8" id="data-management-root">
      <div>
        <h3 className="text-lg font-bold text-slate-100 uppercase tracking-tight">Gestion des Données & Souveraineté</h3>
        <p className="text-xs text-slate-500 font-medium mt-1">
          Exports générés et journalisés côté serveur via <span className="font-mono">POST /api/governance/export</span> avant téléchargement.
        </p>
      </div>

      {!isAuthorized && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center gap-3 text-xs text-rose-300">
          <Lock className="w-4 h-4 shrink-0" />
          <span>Accès restreint : les exports de gouvernance requièrent le rôle OWNER ou SUPER_ADMIN.</span>
        </div>
      )}

      {exportStatus && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center gap-2.5 ${
            exportStatus.type === "success"
              ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
              : "bg-rose-500/10 border-rose-500/30 text-rose-300"
          }`}
        >
          {exportStatus.type === "success" ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{exportStatus.message}</span>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="glass rounded-2xl p-6 space-y-6">
          <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest flex items-center gap-2">
            <Download className="w-4 h-4 text-cyan-400" />
            Exports Stratégiques Serveur
          </h4>

          <div className="space-y-3">
            <div className="flex items-center justify-between p-4 bg-slate-950/50 border border-slate-900 rounded-xl">
              <div className="flex items-center gap-3">
                <Database className="w-4 h-4 text-cyan-400" />
                <div>
                  <p className="text-xs font-bold text-slate-200">Grand Livre Complet ({ledgerTransactions.length})</p>
                  <p className="text-[10px] text-slate-500 font-mono mt-0.5">Lecture serveur isolée par organisation</p>
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={!isAuthorized || exportingKey !== null}
                  onClick={() => handleExport("ledger", "csv")}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-bold text-cyan-300 hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                >
                  {exportingKey === "ledger_csv" ? "..." : "CSV"}
                </button>
                <button
                  type="button"
                  disabled={!isAuthorized || exportingKey !== null}
                  onClick={() => handleExport("ledger", "json")}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-bold text-slate-300 hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                >
                  {exportingKey === "ledger_json" ? "..." : "JSON"}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between p-4 bg-slate-950/50 border border-slate-900 rounded-xl">
              <div className="flex items-center gap-3">
                <Database className="w-4 h-4 text-cyan-400" />
                <div>
                  <p className="text-xs font-bold text-slate-200">Base Employés ({employees.length})</p>
                  <p className="text-[10px] text-slate-500 font-mono mt-0.5">Répertoire RH serveur sans salaires bruts</p>
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={!isAuthorized || exportingKey !== null}
                  onClick={() => handleExport("employees", "csv")}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-bold text-cyan-300 hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                >
                  {exportingKey === "employees_csv" ? "..." : "CSV"}
                </button>
                <button
                  type="button"
                  disabled={!isAuthorized || exportingKey !== null}
                  onClick={() => handleExport("employees", "json")}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-bold text-slate-300 hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                >
                  {exportingKey === "employees_json" ? "..." : "JSON"}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between p-4 bg-slate-950/50 border border-slate-900 rounded-xl">
              <div className="flex items-center gap-3">
                <ShieldAlert className="w-4 h-4 text-cyan-400" />
                <div>
                  <p className="text-xs font-bold text-slate-200">Journaux d'Audit ({forensicLogs.length})</p>
                  <p className="text-[10px] text-slate-500 font-mono mt-0.5">Format JSON immuable horodaté</p>
                </div>
              </div>
              <button
                type="button"
                disabled={!isAuthorized || exportingKey !== null}
                onClick={() => handleExport("audit_logs", "json")}
                className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-bold text-cyan-300 hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
              >
                {exportingKey === "audit_logs_json" ? "..." : "JSON"}
              </button>
            </div>
          </div>
        </div>

        <div className="glass rounded-2xl p-6 space-y-6">
          <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest flex items-center gap-2">
            <Archive className="w-4 h-4 text-amber-500" />
            Archivage à Froid & Restauration
          </h4>

          <div className="p-4 bg-amber-500/5 border border-amber-500/20 rounded-xl space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-amber-300">Statut Backend</span>
              <span className="px-2 py-0.5 rounded bg-slate-900 border border-amber-500/30 text-[10px] font-mono font-bold text-amber-300">
                NOT_IMPLEMENTED
              </span>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              L'archivage manuel à froid, la purge et la restauration destructive sont désactivés tant qu'un endpoint serveur dédié avec validation d'intégrité n'est pas déployé. Utilisez la console Plan de Reprise (DRP) réservée au Super Admin pour la gestion des sauvegardes plateforme.
            </p>
            <button
              type="button"
              disabled
              className="w-full py-2 rounded-lg bg-slate-900/70 border border-slate-800 text-slate-500 text-[10px] font-bold uppercase tracking-wider cursor-not-allowed"
            >
              ARCHIVAGE MANUEL INDISPONIBLE (NOT_IMPLEMENTED)
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
