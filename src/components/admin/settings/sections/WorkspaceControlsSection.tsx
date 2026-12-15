import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Building2,
  CheckCircle2,
  History,
  Info,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Users,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { useBusinessContext } from "../../../../contexts/BusinessContext";
import { useAuth } from "../../../../hooks/useAuth";
import { safeFetchJson } from "../../../../utils/safeFetch";
import {
  canManageWorkspaceSettingsRole,
  extractWorkspaceControlsSettings,
} from "../../../../domains/workspace/workspaceSettingsPolicy";
import {
  WorkspaceControlsSettings,
  WorkspaceSettingsChangeLog,
} from "../../../../types/workspace";

function sanitizeUiError(err: any, fallback: string): string {
  const msg = typeof err?.message === "string" ? err.message.trim() : "";
  if (!msg || msg.startsWith("{") || msg.startsWith("[")) return fallback;
  return msg.length > 180 ? `${msg.slice(0, 180)}…` : msg;
}

export default function WorkspaceControlsSection() {
  const { currentBusiness, businessSettings, branches = [], employees = [] } = useBusinessContext();
  const { role: authRole, dbUser } = useAuth();
  const effectiveRole = String(dbUser?.role || authRole || "EMPLOYEE").toUpperCase();
  const isAuthorized = canManageWorkspaceSettingsRole(effectiveRole);

  const initialSettings = useMemo(
    () => extractWorkspaceControlsSettings(businessSettings),
    [businessSettings]
  );

  const [settings, setSettings] = useState<WorkspaceControlsSettings>(initialSettings);
  const [history, setHistory] = useState<WorkspaceSettingsChangeLog[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [globalReason, setGlobalReason] = useState("");

  // Branch Override Builder
  const [selectedBranchId, setSelectedBranchId] = useState("");
  const [branchSales, setBranchSales] = useState<"INHERIT" | "ALLOW" | "DENY">("INHERIT");
  const [branchServices, setBranchServices] = useState<"INHERIT" | "ALLOW" | "DENY">("INHERIT");
  const [branchExpenses, setBranchExpenses] = useState<"INHERIT" | "ALLOW" | "DENY">("INHERIT");
  const [branchReason, setBranchReason] = useState("");

  // Employee Override Builder
  const [selectedEmployeeId, setSelectedEmployeeId] = useState("");
  const [empSales, setEmpSales] = useState<"INHERIT" | "ALLOW" | "DENY">("INHERIT");
  const [empServices, setEmpServices] = useState<"INHERIT" | "ALLOW" | "DENY">("INHERIT");
  const [empExpenses, setEmpExpenses] = useState<"INHERIT" | "ALLOW" | "DENY">("INHERIT");
  const [empReason, setEmpReason] = useState("");
  const globalIdemRef = React.useRef<{ sig: string; key: string }>({ sig: "", key: "" });
  const ovrIdemRef = React.useRef<{ sig: string; key: string }>({ sig: "", key: "" });
  const rmIdemRef = React.useRef<{ sig: string; key: string }>({ sig: "", key: "" });

  const nextStableKey = (
    ref: React.MutableRefObject<{ sig: string; key: string }>,
    prefix: string,
    sig: string
  ): string => {
    if (!ref.current.key || ref.current.sig !== sig) {
      const rand =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      ref.current = { sig, key: `${prefix}_${rand}` };
    }
    return ref.current.key;
  };

  useEffect(() => {
    setSettings(initialSettings);
  }, [initialSettings]);

  const loadWorkspaceControls = useCallback(async () => {
    if (!currentBusiness?.id) return;
    setIsLoading(true);
    try {
      const res = await safeFetchJson<{
        settings?: WorkspaceControlsSettings;
        settingsHistory?: WorkspaceSettingsChangeLog[];
      }>(`/api/workspace/context?businessId=${encodeURIComponent(currentBusiness.id)}`);
      if (res?.settings) setSettings(res.settings);
      if (Array.isArray(res?.settingsHistory)) setHistory(res.settingsHistory);
    } catch (err: any) {
      setSettings(extractWorkspaceControlsSettings(businessSettings));
      console.warn("[WorkspaceControlsSection] Context load fallback notice:", err?.message || err);
    } finally {
      setIsLoading(false);
    }
  }, [currentBusiness?.id, businessSettings]);

  useEffect(() => {
    loadWorkspaceControls();
  }, [loadWorkspaceControls]);

  const toTriStateBoolean = (val: "INHERIT" | "ALLOW" | "DENY"): boolean | undefined => {
    if (val === "ALLOW") return true;
    if (val === "DENY") return false;
    return undefined;
  };

  const handleSaveGlobal = async () => {
    if (!currentBusiness?.id || !isAuthorized || isSaving) return;
    const payloadObj = {
      businessId: currentBusiness.id,
      scope: "GLOBAL",
      sales_enabled: settings.sales_enabled,
      services_enabled: settings.services_enabled,
      expense_claims_enabled: settings.expense_claims_enabled,
      reason: globalReason.trim() || "Mise à jour globale de l'espace collaborateur",
    };
    const idemKey = nextStableKey(globalIdemRef, `ws_global_${currentBusiness.id}`, JSON.stringify(payloadObj));
    setIsSaving(true);
    try {
      const res = await safeFetchJson<{
        settings: WorkspaceControlsSettings;
        historyEntry: WorkspaceSettingsChangeLog;
      }>("/api/workspace/settings", {
        method: "PUT",
        headers: {
          "x-idempotency-key": idemKey,
        },
        body: JSON.stringify(payloadObj),
      });
      if (res?.settings) setSettings(res.settings);
      if (res?.historyEntry) setHistory((prev) => [res.historyEntry, ...prev]);
      globalIdemRef.current = { sig: "", key: "" };
      setGlobalReason("");
      toast.success("Paramètres globaux de l'espace collaborateur enregistrés.");
    } catch (err: any) {
      toast.error(sanitizeUiError(err, "Impossible d'enregistrer les paramètres globaux."));
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveOverride = async (scope: "BRANCH" | "EMPLOYEE") => {
    if (!currentBusiness?.id || !isAuthorized || isSaving) return;
    const targetId = scope === "BRANCH" ? selectedBranchId : selectedEmployeeId;
    if (!targetId) {
      toast.error(
        scope === "BRANCH"
          ? "Sélectionnez une succursale."
          : "Sélectionnez un collaborateur."
      );
      return;
    }

    const sales_enabled = toTriStateBoolean(scope === "BRANCH" ? branchSales : empSales);
    const services_enabled = toTriStateBoolean(scope === "BRANCH" ? branchServices : empServices);
    const expense_claims_enabled = toTriStateBoolean(
      scope === "BRANCH" ? branchExpenses : empExpenses
    );

    if (
      sales_enabled === undefined &&
      services_enabled === undefined &&
      expense_claims_enabled === undefined
    ) {
      toast.error("Définissez au moins une règle explicite (Activé ou Désactivé).");
      return;
    }

    const targetLabel =
      scope === "BRANCH"
        ? branches.find((b: any) => b.id === targetId)?.name || targetId
        : employees.find((e: any) => e.id === targetId)?.name || targetId;

    const payloadObj = {
      businessId: currentBusiness.id,
      scope,
      targetId,
      targetLabel,
      ...(sales_enabled !== undefined ? { sales_enabled } : {}),
      ...(services_enabled !== undefined ? { services_enabled } : {}),
      ...(expense_claims_enabled !== undefined ? { expense_claims_enabled } : {}),
      reason:
        (scope === "BRANCH" ? branchReason : empReason).trim() ||
        `Exception ${scope.toLowerCase()} appliquée`,
    };
    const idemKey = nextStableKey(ovrIdemRef, `ws_ovr_${scope}_${targetId}`, JSON.stringify(payloadObj));

    setIsSaving(true);
    try {
      const res = await safeFetchJson<{
        settings: WorkspaceControlsSettings;
        historyEntry: WorkspaceSettingsChangeLog;
      }>("/api/workspace/settings", {
        method: "PUT",
        headers: {
          "x-idempotency-key": idemKey,
        },
        body: JSON.stringify(payloadObj),
      });
      if (res?.settings) setSettings(res.settings);
      if (res?.historyEntry) setHistory((prev) => [res.historyEntry, ...prev]);
      ovrIdemRef.current = { sig: "", key: "" };
      if (scope === "BRANCH") {
        setSelectedBranchId("");
        setBranchSales("INHERIT");
        setBranchServices("INHERIT");
        setBranchExpenses("INHERIT");
        setBranchReason("");
      } else {
        setSelectedEmployeeId("");
        setEmpSales("INHERIT");
        setEmpServices("INHERIT");
        setEmpExpenses("INHERIT");
        setEmpReason("");
      }
      toast.success(`Exception enregistrée pour ${targetLabel}.`);
    } catch (err: any) {
      toast.error(sanitizeUiError(err, "Impossible d'enregistrer l'exception."));
    } finally {
      setIsSaving(false);
    }
  };

  const handleRemoveOverride = async (scope: "BRANCH" | "EMPLOYEE", targetId: string) => {
    if (!currentBusiness?.id || !isAuthorized || isSaving) return;
    const payloadObj = {
      businessId: currentBusiness.id,
      scope,
      targetId,
      removeOverride: true,
      reason: "Suppression de l'exception (retour à l'héritage)",
    };
    const idemKey = nextStableKey(rmIdemRef, `ws_rm_${scope}_${targetId}`, JSON.stringify(payloadObj));
    setIsSaving(true);
    try {
      const res = await safeFetchJson<{
        settings: WorkspaceControlsSettings;
        historyEntry: WorkspaceSettingsChangeLog;
      }>("/api/workspace/settings", {
        method: "PUT",
        headers: {
          "x-idempotency-key": idemKey,
        },
        body: JSON.stringify(payloadObj),
      });
      if (res?.settings) setSettings(res.settings);
      if (res?.historyEntry) setHistory((prev) => [res.historyEntry, ...prev]);
      rmIdemRef.current = { sig: "", key: "" };
      toast.success("Exception supprimée.");
    } catch (err: any) {
      toast.error(sanitizeUiError(err, "Impossible de supprimer l'exception."));
    } finally {
      setIsSaving(false);
    }
  };

  const branchOverridesList = Object.entries(settings.branchOverrides || {});
  const employeeOverridesList = Object.entries(settings.employeeOverrides || {});

  return (
    <div className="space-y-8" id="workspace-controls-settings-root">
      {/* RBAC Guard Banner */}
      <div className="p-4 rounded-2xl bg-cyan-950/30 border border-cyan-700/50 text-cyan-200 text-xs flex items-start gap-3">
        <ShieldCheck className="w-5 h-5 text-cyan-400 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <span className="font-black uppercase tracking-wider text-cyan-300 block">
            Gouvernance Espace Collaborateur (/workspace) — Respect strict RBAC
          </span>
          <p className="text-[11px] text-cyan-200/80 leading-relaxed">
            Ces interrupteurs contrôlent la disponibilité fonctionnelle dans l&apos;espace collaborateur (globalement, par succursale ou par collaborateur) et sont appliqués côté serveur.{" "}
            <strong>Les profils opérationnels restent toujours prioritaires</strong> : un collaborateur <code>vendeur</code> ne peut jamais saisir de services et un <code>teller</code> ne peut jamais enregistrer de ventes, même si ces options sont activées.
          </p>
        </div>
      </div>

      {!isAuthorized && (
        <div className="p-4 rounded-2xl bg-amber-950/30 border border-amber-700/50 text-amber-300 text-xs flex items-center gap-3">
          <Lock className="w-5 h-5 text-amber-400 shrink-0" />
          <span>
            Mode lecture seule : seuls les rôles <strong>OWNER</strong> et <strong>MANAGER</strong> peuvent modifier ces paramètres.
          </span>
        </div>
      )}

      {/* Global Controls */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-6 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h3 className="text-sm font-black text-slate-100 uppercase tracking-wider flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-cyan-400" />
              Paramètres Globaux de l&apos;Entreprise
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              Activation ou désactivation indépendante des 3 actions commerciales et financières dans <code>/workspace</code>.
            </p>
          </div>
          <button
            type="button"
            onClick={loadWorkspaceControls}
            disabled={isLoading}
            className="px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs font-bold text-slate-300 hover:text-cyan-400 flex items-center gap-2 self-start sm:self-auto"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
            Actualiser
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {[
            {
              key: "sales_enabled" as const,
              title: "Saisir une vente (Produits)",
              desc: "Autorise la création de ventes produits pour les profils vendeur / polyvalent.",
            },
            {
              key: "services_enabled" as const,
              title: "Saisir un service",
              desc: "Autorise la saisie de prestations de services pour les profils polyvalents uniquement.",
            },
            {
              key: "expense_claims_enabled" as const,
              title: "Notes de frais collaborateurs",
              desc: "Autorise la soumission de demandes de remboursement (hors rôle AUDITOR).",
            },
          ].map((item) => {
            const active = settings[item.key];
            return (
              <div
                key={item.key}
                className={`p-4 rounded-xl border transition-all space-y-3 ${
                  active
                    ? "bg-emerald-950/20 border-emerald-700/60"
                    : "bg-slate-950/60 border-slate-800"
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-xs font-black text-slate-100">{item.title}</div>
                    <p className="text-[11px] text-slate-400 mt-1">{item.desc}</p>
                  </div>
                  <button
                    type="button"
                    disabled={!isAuthorized}
                    onClick={() =>
                      setSettings((prev) => ({ ...prev, [item.key]: !prev[item.key] }))
                    }
                    className={`px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider border shrink-0 transition cursor-pointer disabled:opacity-50 ${
                      active
                        ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                        : "bg-rose-500/10 text-rose-300 border-rose-500/30"
                    }`}
                  >
                    {active ? (
                      <span className="inline-flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3" /> Activé
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1">
                        <XCircle className="w-3 h-3" /> Désactivé
                      </span>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {isAuthorized && (
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 pt-2">
            <input
              type="text"
              value={globalReason}
              onChange={(e) => setGlobalReason(e.target.value)}
              placeholder="Motif de la modification (traçabilité audit)..."
              className="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200 outline-none focus:border-cyan-500"
            />
            <button
              type="button"
              onClick={handleSaveGlobal}
              disabled={isSaving}
              className="px-5 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs font-black uppercase tracking-wider transition disabled:opacity-50"
            >
              {isSaving ? "Enregistrement..." : "Enregistrer Global"}
            </button>
          </div>
        )}
      </div>

      {/* Branch & Employee Overrides */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Branch Overrides */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-6 space-y-5">
          <div>
            <h4 className="text-xs font-black text-slate-100 uppercase tracking-wider flex items-center gap-2">
              <Building2 className="w-4 h-4 text-cyan-400" />
              Exceptions par Succursale
            </h4>
            <p className="text-[11px] text-slate-400 mt-1">
              Surcharge la configuration globale pour une succursale spécifique.
            </p>
          </div>

          {isAuthorized && (
            <div className="space-y-3 p-4 rounded-xl bg-slate-950/70 border border-slate-800">
              <select
                value={selectedBranchId}
                onChange={(e) => setSelectedBranchId(e.target.value)}
                className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 outline-none"
              >
                <option value="">-- Sélectionner une succursale --</option>
                {branches.map((b: any) => (
                  <option key={b.id} value={b.id}>
                    {b.name || b.id}
                  </option>
                ))}
              </select>

              <div className="grid grid-cols-3 gap-2">
                {[
                  { label: "Ventes", value: branchSales, set: setBranchSales },
                  { label: "Services", value: branchServices, set: setBranchServices },
                  { label: "Frais", value: branchExpenses, set: setBranchExpenses },
                ].map((f) => (
                  <div key={f.label}>
                    <label className="block text-[10px] font-bold text-slate-400 mb-1">
                      {f.label}
                    </label>
                    <select
                      value={f.value}
                      onChange={(e) => f.set(e.target.value as any)}
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-[11px] text-slate-200 outline-none"
                    >
                      <option value="INHERIT">Hérité</option>
                      <option value="ALLOW">Activé</option>
                      <option value="DENY">Désactivé</option>
                    </select>
                  </div>
                ))}
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  value={branchReason}
                  onChange={(e) => setBranchReason(e.target.value)}
                  placeholder="Motif (optionnel)"
                  className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-200 outline-none"
                />
                <button
                  type="button"
                  onClick={() => handleSaveOverride("BRANCH")}
                  disabled={isSaving}
                  className="px-3.5 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs font-black flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" /> Appliquer
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            {branchOverridesList.length === 0 ? (
              <p className="text-xs text-slate-500 italic">Aucune exception par succursale.</p>
            ) : (
              branchOverridesList.map(([branchId, ovr]) => {
                const label = branches.find((b: any) => b.id === branchId)?.name || branchId;
                return (
                  <div
                    key={branchId}
                    className="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <div className="font-bold text-slate-200">{label}</div>
                      <div className="text-[10px] text-slate-400 font-mono">
                        Ventes: {ovr.sales_enabled === undefined ? "Hérité" : ovr.sales_enabled ? "ON" : "OFF"} |
                        Services: {ovr.services_enabled === undefined ? "Hérité" : ovr.services_enabled ? "ON" : "OFF"} |
                        Frais: {ovr.expense_claims_enabled === undefined ? "Hérité" : ovr.expense_claims_enabled ? "ON" : "OFF"}
                      </div>
                    </div>
                    {isAuthorized && (
                      <button
                        type="button"
                        onClick={() => handleRemoveOverride("BRANCH", branchId)}
                        className="p-1.5 text-slate-500 hover:text-rose-400 rounded-lg hover:bg-rose-950/40"
                        title="Supprimer l'exception"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Employee Overrides */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-6 space-y-5">
          <div>
            <h4 className="text-xs font-black text-slate-100 uppercase tracking-wider flex items-center gap-2">
              <Users className="w-4 h-4 text-emerald-400" />
              Exceptions par Collaborateur
            </h4>
            <p className="text-[11px] text-slate-400 mt-1">
              Prioritaire sur la règle succursale et globale (sans contourner le profil opérationnel).
            </p>
          </div>

          {isAuthorized && (
            <div className="space-y-3 p-4 rounded-xl bg-slate-950/70 border border-slate-800">
              <select
                value={selectedEmployeeId}
                onChange={(e) => setSelectedEmployeeId(e.target.value)}
                className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 outline-none"
              >
                <option value="">-- Sélectionner un collaborateur --</option>
                {employees.map((e: any) => (
                  <option key={e.id} value={e.id}>
                    {e.name || e.email || e.id} ({e.role})
                  </option>
                ))}
              </select>

              <div className="grid grid-cols-3 gap-2">
                {[
                  { label: "Ventes", value: empSales, set: setEmpSales },
                  { label: "Services", value: empServices, set: setEmpServices },
                  { label: "Frais", value: empExpenses, set: setEmpExpenses },
                ].map((f) => (
                  <div key={f.label}>
                    <label className="block text-[10px] font-bold text-slate-400 mb-1">
                      {f.label}
                    </label>
                    <select
                      value={f.value}
                      onChange={(e) => f.set(e.target.value as any)}
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-[11px] text-slate-200 outline-none"
                    >
                      <option value="INHERIT">Hérité</option>
                      <option value="ALLOW">Activé</option>
                      <option value="DENY">Désactivé</option>
                    </select>
                  </div>
                ))}
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  value={empReason}
                  onChange={(e) => setEmpReason(e.target.value)}
                  placeholder="Motif (optionnel)"
                  className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-200 outline-none"
                />
                <button
                  type="button"
                  onClick={() => handleSaveOverride("EMPLOYEE")}
                  disabled={isSaving}
                  className="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" /> Appliquer
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            {employeeOverridesList.length === 0 ? (
              <p className="text-xs text-slate-500 italic">Aucune exception individuelle.</p>
            ) : (
              employeeOverridesList.map(([empId, ovr]) => {
                const emp = employees.find((e: any) => e.id === empId);
                const label = emp ? `${emp.name} (${emp.role})` : empId;
                return (
                  <div
                    key={empId}
                    className="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <div className="font-bold text-slate-200">{label}</div>
                      <div className="text-[10px] text-slate-400 font-mono">
                        Ventes: {ovr.sales_enabled === undefined ? "Hérité" : ovr.sales_enabled ? "ON" : "OFF"} |
                        Services: {ovr.services_enabled === undefined ? "Hérité" : ovr.services_enabled ? "ON" : "OFF"} |
                        Frais: {ovr.expense_claims_enabled === undefined ? "Hérité" : ovr.expense_claims_enabled ? "ON" : "OFF"}
                      </div>
                    </div>
                    {isAuthorized && (
                      <button
                        type="button"
                        onClick={() => handleRemoveOverride("EMPLOYEE", empId)}
                        className="p-1.5 text-slate-500 hover:text-rose-400 rounded-lg hover:bg-rose-950/40"
                        title="Supprimer l'exception"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Audit History */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-black text-slate-100 uppercase tracking-wider flex items-center gap-2">
            <History className="w-4 h-4 text-cyan-400" />
            Journal d&apos;Audit des Modifications (Auteur, Date, Avant → Après)
          </h4>
          <span className="text-[10px] font-mono text-slate-400">
            {history.length} entrée(s)
          </span>
        </div>

        {history.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
            <Info className="w-4 h-4" />
            Aucune modification enregistrée pour le moment.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[10px] font-mono uppercase text-slate-400">
                  <th className="py-2 pr-3">Date</th>
                  <th className="py-2 pr-3">Auteur</th>
                  <th className="py-2 pr-3">Portée</th>
                  <th className="py-2 pr-3">Ancienne valeur</th>
                  <th className="py-2 pr-3">Nouvelle valeur</th>
                  <th className="py-2">Motif</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {history.map((log) => (
                  <tr key={log.id} className="align-top">
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                      {new Date(log.changedAt).toLocaleString("fr-FR")}
                    </td>
                    <td className="py-2.5 pr-3">
                      <div className="font-bold text-slate-200">{log.actorName}</div>
                      <div className="text-[10px] font-mono text-cyan-400">{log.actorRole}</div>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-300">
                      {log.scope}
                      {log.targetLabel ? ` (${log.targetLabel})` : ""}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[10px] text-slate-400">
                      {JSON.stringify(log.oldValue)}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[10px] text-emerald-300">
                      {JSON.stringify(log.newValue)}
                    </td>
                    <td className="py-2.5 text-slate-400 text-[11px]">{log.reason || "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
