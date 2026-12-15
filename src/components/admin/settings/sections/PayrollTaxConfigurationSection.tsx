import React, { useState, useEffect, useCallback } from "react";
import {
  ShieldAlert,
  Zap,
  CheckCircle2,
  XCircle,
  History,
  Calculator,
  Lock,
  AlertTriangle,
  Percent,
  Info,
  CalendarDays,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";
import { useBusinessContext } from "../../../../contexts/BusinessContext";
import { useAuth } from "../../../../hooks/useAuth";
import { TaxPolicyEngine } from "../../../../services/payroll/TaxPolicyEngine";
import { STATUTORY_TAX_RATES } from "../../../../constants/finance";
import { safeFetchJson } from "../../../../utils/safeFetch";
import { getHaitiLocalDate } from "../../../../domains/workspace/workspaceSettingsPolicy";

export interface CustomTaxRule {
  id: string;
  name: string;
  category: string;
  employeeRate: number;
  employerRate: number;
  enabled: boolean;
  status?: string;
}

function sanitizeUiError(err: any, fallback: string): string {
  const msg = typeof err?.message === "string" ? err.message.trim() : "";
  if (!msg || msg.startsWith("{") || msg.startsWith("[")) return fallback;
  return msg.length > 200 ? `${msg.slice(0, 200)}…` : msg;
}

export default function PayrollTaxConfigurationSection() {
  const { currentBusiness, businessSettings } = useBusinessContext();
  const { dbUser, role: authRole } = useAuth();

  const userRole = String(dbUser?.role || authRole || "EMPLOYEE").toUpperCase();
  const isAuthorized = ["SUPER_ADMIN", "OWNER", "OWNER_ADMIN", "ADMIN"].includes(userRole);

  const initialRates = TaxPolicyEngine.getTaxRates(businessSettings);
  const initialMaster = TaxPolicyEngine.isSocialTaxEnabled(businessSettings);

  const [masterEnabled, setMasterEnabled] = useState<boolean>(initialMaster);
  const [onaEnabled, setOnaEnabled] = useState<boolean>(initialRates.onaEnabled ?? true);
  const [ofatmaEnabled, setOfatmaEnabled] = useState<boolean>(initialRates.ofatmaEnabled ?? true);

  const [onaEmployeePct, setOnaEmployeePct] = useState<number>(
    Math.round((initialRates.onaEmployee || STATUTORY_TAX_RATES.ONA.EMPLOYEE_RATE) * 10000) / 100
  );
  const [onaEmployerPct, setOnaEmployerPct] = useState<number>(
    Math.round((initialRates.onaEmployer || STATUTORY_TAX_RATES.ONA.EMPLOYER_RATE) * 10000) / 100
  );
  const [ofatmaEmployeePct, setOfatmaEmployeePct] = useState<number>(
    Math.round((initialRates.ofatmaEmployee || STATUTORY_TAX_RATES.OFATMA.EMPLOYEE_RATE) * 10000) / 100
  );
  const [ofatmaEmployerPct, setOfatmaEmployerPct] = useState<number>(
    Math.round((initialRates.ofatmaEmployer || STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT) * 10000) / 100
  );

  const [effectiveFrom, setEffectiveFrom] = useState<string>(() => getHaitiLocalDate());
  const [reason, setReason] = useState<string>("");
  const [simulationGross, setSimulationGross] = useState<number>(50000);

  const [policyHistory, setPolicyHistory] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState<boolean>(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const idemKeyRef = React.useRef<string>("");

  const payloadSignature = JSON.stringify({
    businessId: currentBusiness?.id || "",
    masterEnabled,
    onaEnabled,
    ofatmaEnabled,
    onaEmployeePct,
    onaEmployerPct,
    ofatmaEmployeePct,
    ofatmaEmployerPct,
    effectiveFrom,
    reason: reason.trim(),
  });
  const lastSignatureRef = React.useRef<string>("");

  const getStableIdempotencyKey = useCallback((): string => {
    if (!idemKeyRef.current || lastSignatureRef.current !== payloadSignature) {
      const rand =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      idemKeyRef.current = `tax_pol_${currentBusiness?.id || "biz"}_${rand}`;
      lastSignatureRef.current = payloadSignature;
    }
    return idemKeyRef.current;
  }, [currentBusiness?.id, payloadSignature]);

  const loadGovernance = useCallback(async () => {
    if (!currentBusiness?.id) return;
    setIsLoading(true);
    try {
      const res = await safeFetchJson<{
        currentPolicy?: any;
        history?: any[];
      }>(`/api/payroll/tax-policy?businessId=${encodeURIComponent(currentBusiness.id)}`);
      if (res?.currentPolicy) {
        const p = res.currentPolicy;
        setMasterEnabled(p.masterEnabled !== undefined ? Boolean(p.masterEnabled) : true);
        setOnaEnabled(p.onaEnabled !== undefined ? Boolean(p.onaEnabled) : true);
        setOfatmaEnabled(p.ofatmaEnabled !== undefined ? Boolean(p.ofatmaEnabled) : true);
        setOnaEmployeePct(Math.round((Number(p.onaEmployeeRate ?? STATUTORY_TAX_RATES.ONA.EMPLOYEE_RATE)) * 10000) / 100);
        setOnaEmployerPct(Math.round((Number(p.onaEmployerRate ?? STATUTORY_TAX_RATES.ONA.EMPLOYER_RATE)) * 10000) / 100);
        setOfatmaEmployeePct(Math.round((Number(p.ofatmaEmployeeRate ?? STATUTORY_TAX_RATES.OFATMA.EMPLOYEE_RATE)) * 10000) / 100);
        setOfatmaEmployerPct(Math.round((Number(p.ofatmaEmployerRate ?? STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT)) * 10000) / 100);
        if (typeof p.effectiveFrom === "string" && p.effectiveFrom) {
          setEffectiveFrom(p.effectiveFrom);
        }
      }
      if (Array.isArray(res?.history)) {
        setPolicyHistory(res.history);
      }
    } catch (err: any) {
      const r = TaxPolicyEngine.getTaxRates(businessSettings);
      setMasterEnabled(TaxPolicyEngine.isSocialTaxEnabled(businessSettings));
      setOnaEnabled(r.onaEnabled ?? true);
      setOfatmaEnabled(r.ofatmaEnabled ?? true);
      setErrorMessage(
        sanitizeUiError(
          err,
          "Impossible de charger la gouvernance fiscale depuis le serveur ; valeurs locales affichées."
        )
      );
    } finally {
      setIsLoading(false);
    }
  }, [currentBusiness?.id, businessSettings]);

  useEffect(() => {
    loadGovernance();
  }, [loadGovernance]);

  const simulationSource = {
    enable_social_taxes: masterEnabled,
    payroll: {
      enable_social_taxes: masterEnabled,
    },
    payroll_policies: {
      socialContributions: {
        enabled: masterEnabled,
        applyStatutoryTaxes: masterEnabled && (onaEnabled || ofatmaEnabled),
        cnssOna: {
          enabled: masterEnabled && onaEnabled,
          employeeRate: onaEmployeePct / 100,
          employerRate: onaEmployerPct / 100,
        },
        ofatmaCns: {
          enabled: masterEnabled && ofatmaEnabled,
          employeeRate: ofatmaEmployeePct / 100,
          employerRate: ofatmaEmployerPct / 100,
        },
      },
    },
  };

  const simResult = TaxPolicyEngine.calculateDualSideContributions(
    simulationGross,
    simulationSource,
    simulationGross
  );

  const handleSaveTaxConfiguration = async () => {
    if (!currentBusiness?.id || !isAuthorized || isSaving) return;
    const stableKey = getStableIdempotencyKey();
    setIsSaving(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const res = await safeFetchJson<{
        currentPolicy: any;
        history: any[];
      }>("/api/payroll/tax-policy", {
        method: "PUT",
        headers: {
          "x-idempotency-key": stableKey,
        },
        body: JSON.stringify({
          businessId: currentBusiness.id,
          masterEnabled,
          onaEnabled,
          ofatmaEnabled,
          onaEmployeeRate: onaEmployeePct / 100,
          onaEmployerRate: onaEmployerPct / 100,
          ofatmaEmployeeRate: ofatmaEmployeePct / 100,
          ofatmaEmployerRate: ofatmaEmployerPct / 100,
          effectiveFrom,
          reason: reason.trim() || "Mise à jour des retenues ONA / OFATMA",
        }),
      });

      if (Array.isArray(res?.history)) {
        setPolicyHistory(res.history);
      }
      idemKeyRef.current = "";
      lastSignatureRef.current = "";
      setShowConfirmDialog(false);
      setReason("");
      const msg = `Politique fiscale v${res?.currentPolicy?.version || ""} enregistrée (effet au ${effectiveFrom}). Les paies clôturées restent immuables.`;
      setSuccessMessage(msg);
      toast.success(msg);
    } catch (err: any) {
      const cleanMsg = sanitizeUiError(
        err,
        "Impossible d'enregistrer la politique fiscale de paie."
      );
      setErrorMessage(cleanMsg);
      setShowConfirmDialog(false);
      toast.error(cleanMsg);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-8" id="payroll-tax-config-root">
      {/* Compliance & Immutability Notice */}
      <div className="p-4 rounded-2xl bg-cyan-950/30 border border-cyan-700/50 text-cyan-200 text-xs flex items-start gap-3">
        <Info className="w-5 h-5 text-cyan-400 shrink-0 mt-0.5" />
        <div>
          <span className="font-bold uppercase tracking-wider text-cyan-100">
            Gouvernance ONA & OFATMA Versionnée (Haïti)
          </span>
          <p className="text-[11px] text-cyan-200/80 mt-0.5 leading-relaxed">
            Activez ou désactivez indépendamment les cotisations <strong>ONA</strong> et <strong>OFATMA</strong> avec date d&apos;entrée en vigueur (<code>effectiveFrom</code>) et historisation immuable. Les fiches de paie déjà clôturées ou scellées ne sont jamais modifiées rétroactivement.
          </p>
        </div>
      </div>

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-900 pb-5">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-lg font-black text-slate-100 uppercase tracking-tight">
              Paramétrage Retenues Gouvernementales (ONA / OFATMA)
            </h3>
            <span
              className={`px-2.5 py-0.5 rounded-full text-[10px] font-extrabold uppercase tracking-widest border ${
                isAuthorized
                  ? "bg-emerald-950/60 border-emerald-800/80 text-emerald-400"
                  : "bg-amber-950/60 border-amber-800/80 text-amber-400"
              }`}
            >
              {userRole}
            </span>
          </div>
          <p className="text-xs text-slate-400 font-medium mt-1">
            Distinction explicite entre retenues salariales (déduites du net) et cotisations patronales (charge employeur).
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadGovernance}
            disabled={isLoading}
            className="px-3 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs font-bold text-slate-300 hover:text-cyan-400 flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
            Actualiser
          </button>

          {isAuthorized && (
            <button
              type="button"
              onClick={() => setShowConfirmDialog(true)}
              disabled={isSaving}
              className="flex items-center gap-2 px-5 py-2.5 bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs font-black rounded-xl transition-all shadow-lg shadow-cyan-500/10 uppercase tracking-wider shrink-0"
            >
              <Zap className="w-4 h-4" />
              {isSaving ? "Enregistrement..." : "Publier Nouvelle Version"}
            </button>
          )}
        </div>
      </div>

      {successMessage && (
        <div className="p-4 rounded-2xl bg-emerald-950/40 border border-emerald-700/60 text-emerald-300 text-xs font-semibold flex items-center gap-3">
          <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
          <span>{successMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="p-4 rounded-2xl bg-rose-950/40 border border-rose-700/60 text-rose-300 text-xs font-semibold flex items-center gap-3">
          <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {!isAuthorized && (
        <div className="p-4 rounded-2xl bg-amber-950/30 border border-amber-800/50 text-amber-300 text-xs flex items-center gap-3">
          <Lock className="w-5 h-5 text-amber-400 shrink-0" />
          <div>
            <p className="font-bold">Accès en Lecture Seule</p>
            <p className="text-[11px] text-amber-400/80">
              Seuls les propriétaires (OWNER / ADMIN) peuvent modifier et publier une politique fiscale de paie.
            </p>
          </div>
        </div>
      )}

      {/* Master Regime Toggle + Effective From */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div
          className={`lg:col-span-2 p-6 rounded-2xl border transition-all ${
            masterEnabled
              ? "bg-emerald-950/20 border-emerald-800/80"
              : "bg-slate-900/40 border-slate-800"
          }`}
        >
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-black text-slate-100 uppercase">
                  Régime Social Global
                </span>
                {masterEnabled ? (
                  <span className="px-2 py-0.5 rounded text-[10px] bg-emerald-950 border border-emerald-600 text-emerald-300 font-extrabold uppercase">
                    ACTIF
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded text-[10px] bg-amber-950 border border-amber-700 text-amber-300 font-extrabold uppercase">
                    EXONÉRÉ (OFF)
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Interrupteur principal des cotisations sociales. Lorsque activé, ONA et OFATMA sont contrôlés indépendamment ci-dessous.
              </p>
            </div>

            <label
              className={`relative inline-flex items-center cursor-pointer shrink-0 ${
                !isAuthorized ? "opacity-50 pointer-events-none" : ""
              }`}
            >
              <input
                type="checkbox"
                checked={masterEnabled}
                onChange={(e) => setMasterEnabled(e.target.checked)}
                className="sr-only peer"
              />
              <div className="w-14 h-7 bg-slate-950 border border-slate-700 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[3px] after:left-[3px] after:bg-slate-300 after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-600" />
            </label>
          </div>
        </div>

        <div className="p-6 rounded-2xl border border-slate-800 bg-slate-900/50 space-y-3">
          <label className="text-xs font-black text-slate-200 uppercase flex items-center gap-2">
            <CalendarDays className="w-4 h-4 text-cyan-400" />
            Date d&apos;entrée en vigueur *
          </label>
          <input
            type="date"
            disabled={!isAuthorized}
            value={effectiveFrom}
            onChange={(e) => setEffectiveFrom(e.target.value)}
            className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-xs font-mono text-slate-100 outline-none focus:border-cyan-500 disabled:opacity-50"
          />
          <input
            type="text"
            disabled={!isAuthorized}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Motif réglementaire / décision interne..."
            className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 outline-none focus:border-cyan-500 disabled:opacity-50"
          />
        </div>
      </div>

      {/* Independent ONA & OFATMA Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* ONA */}
        <div
          className={`rounded-2xl p-6 border space-y-5 transition-all ${
            masterEnabled && onaEnabled
              ? "bg-slate-900/60 border-cyan-500/40"
              : "bg-slate-950/60 border-slate-800 opacity-75"
          }`}
        >
          <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
            <div>
              <h4 className="text-sm font-black text-slate-100 uppercase flex items-center gap-2">
                <Percent className="w-4 h-4 text-cyan-400" />
                ONA — Office National d&apos;Assurance-Vieillesse
              </h4>
              <p className="text-[11px] text-slate-400 mt-1">
                Activable/désactivable indépendamment de l&apos;OFATMA.
              </p>
            </div>
            <button
              type="button"
              disabled={!isAuthorized || !masterEnabled}
              onClick={() => setOnaEnabled((v) => !v)}
              className={`px-3 py-1 rounded-lg text-[10px] font-black uppercase border shrink-0 cursor-pointer disabled:opacity-50 ${
                masterEnabled && onaEnabled
                  ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                  : "bg-slate-900 text-slate-400 border-slate-700"
              }`}
            >
              {masterEnabled && onaEnabled ? "ONA Activé" : "ONA Désactivé"}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-[10px] font-bold text-rose-300 uppercase mb-1">
                Part Employé (Retenue %)
              </label>
              <input
                type="number"
                step="0.1"
                min="0"
                max="50"
                disabled={!isAuthorized || !masterEnabled || !onaEnabled}
                value={onaEmployeePct}
                onChange={(e) => setOnaEmployeePct(Math.max(0, parseFloat(e.target.value) || 0))}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-sm font-mono text-slate-100 outline-none focus:border-cyan-500 disabled:opacity-50"
              />
            </div>
            <div>
              <label className="block text-[10px] font-bold text-amber-300 uppercase mb-1">
                Part Employeur (Charge %)
              </label>
              <input
                type="number"
                step="0.1"
                min="0"
                max="50"
                disabled={!isAuthorized || !masterEnabled || !onaEnabled}
                value={onaEmployerPct}
                onChange={(e) => setOnaEmployerPct(Math.max(0, parseFloat(e.target.value) || 0))}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-sm font-mono text-slate-100 outline-none focus:border-cyan-500 disabled:opacity-50"
              />
            </div>
          </div>
        </div>

        {/* OFATMA */}
        <div
          className={`rounded-2xl p-6 border space-y-5 transition-all ${
            masterEnabled && ofatmaEnabled
              ? "bg-slate-900/60 border-emerald-500/40"
              : "bg-slate-950/60 border-slate-800 opacity-75"
          }`}
        >
          <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
            <div>
              <h4 className="text-sm font-black text-slate-100 uppercase flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-emerald-400" />
                OFATMA — Accidents du Travail & Maladie
              </h4>
              <p className="text-[11px] text-slate-400 mt-1">
                Activable/désactivable indépendamment de l&apos;ONA.
              </p>
            </div>
            <button
              type="button"
              disabled={!isAuthorized || !masterEnabled}
              onClick={() => setOfatmaEnabled((v) => !v)}
              className={`px-3 py-1 rounded-lg text-[10px] font-black uppercase border shrink-0 cursor-pointer disabled:opacity-50 ${
                masterEnabled && ofatmaEnabled
                  ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                  : "bg-slate-900 text-slate-400 border-slate-700"
              }`}
            >
              {masterEnabled && ofatmaEnabled ? "OFATMA Activé" : "OFATMA Désactivé"}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-[10px] font-bold text-rose-300 uppercase mb-1">
                Part Employé (Retenue %)
              </label>
              <input
                type="number"
                step="0.1"
                min="0"
                max="50"
                disabled={!isAuthorized || !masterEnabled || !ofatmaEnabled}
                value={ofatmaEmployeePct}
                onChange={(e) => setOfatmaEmployeePct(Math.max(0, parseFloat(e.target.value) || 0))}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-sm font-mono text-slate-100 outline-none focus:border-cyan-500 disabled:opacity-50"
              />
            </div>
            <div>
              <label className="block text-[10px] font-bold text-amber-300 uppercase mb-1">
                Part Employeur (Charge %)
              </label>
              <input
                type="number"
                step="0.1"
                min="0"
                max="50"
                disabled={!isAuthorized || !masterEnabled || !ofatmaEnabled}
                value={ofatmaEmployerPct}
                onChange={(e) => setOfatmaEmployerPct(Math.max(0, parseFloat(e.target.value) || 0))}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-sm font-mono text-slate-100 outline-none focus:border-cyan-500 disabled:opacity-50"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Live Preview via TaxPolicyEngine */}
      <div className="rounded-2xl p-6 space-y-5 border border-cyan-500/20 bg-slate-950/90">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-black text-cyan-400 uppercase tracking-widest flex items-center gap-2">
            <Calculator className="w-4 h-4" />
            Simulateur Moteur Paie (Employé vs Employeur)
          </h4>
          <span className="text-[10px] font-mono text-slate-500 uppercase">TaxPolicyEngine SSOT</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-5 gap-4 items-center">
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1.5">
              Salaire Brut Test (HTG)
            </label>
            <input
              type="number"
              value={simulationGross}
              onChange={(e) => setSimulationGross(Math.max(0, parseFloat(e.target.value) || 0))}
              className="w-full bg-slate-900 border border-slate-700 rounded-xl p-2.5 text-sm font-mono text-cyan-300 font-black outline-none"
            />
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <span className="text-[10px] font-bold text-slate-400 uppercase block">ONA Employé / Patron</span>
            <div className="text-xs font-mono text-slate-200 font-bold">
              -{simResult.onaEmployee.toLocaleString("fr-FR")} / +{simResult.onaEmployer.toLocaleString("fr-FR")} HTG
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <span className="text-[10px] font-bold text-slate-400 uppercase block">OFATMA Employé / Patron</span>
            <div className="text-xs font-mono text-slate-200 font-bold">
              -{simResult.ofatmaEmployee.toLocaleString("fr-FR")} / +{simResult.ofatmaEmployer.toLocaleString("fr-FR")} HTG
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-rose-950/30 border border-rose-800/50 space-y-1">
            <span className="text-[10px] font-bold text-rose-300 uppercase block">Total Retenues Salarié</span>
            <div className="text-sm font-mono font-black text-rose-400">
              -{simResult.totalEmployeeDeductions.toLocaleString("fr-FR")} HTG
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-emerald-950/40 border border-emerald-800/60 space-y-1">
            <span className="text-[10px] font-bold text-emerald-300 uppercase block">Net Avant Avances</span>
            <div className="text-base font-mono font-black text-emerald-300">
              {simResult.netPayBeforeAdvances.toLocaleString("fr-FR")} HTG
            </div>
          </div>
        </div>
      </div>

      {/* Versioned Policy History */}
      <div className="rounded-2xl p-6 space-y-4 border border-slate-800 bg-slate-900/40">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-black text-slate-200 uppercase tracking-widest flex items-center gap-2">
            <History className="w-4 h-4 text-cyan-400" />
            Historique Versionné et Immuable des Politiques Fiscales
          </h4>
          <span className="text-[10px] font-mono text-slate-400">
            {policyHistory.length} version(s)
          </span>
        </div>

        {policyHistory.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center italic">
            Aucune version historique publiée pour le moment.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[10px] font-mono uppercase text-slate-400">
                  <th className="py-2 pr-3">Version</th>
                  <th className="py-2 pr-3">Statut</th>
                  <th className="py-2 pr-3">Effet au</th>
                  <th className="py-2 pr-3">ONA (Emp/Pat)</th>
                  <th className="py-2 pr-3">OFATMA (Emp/Pat)</th>
                  <th className="py-2 pr-3">Auteur</th>
                  <th className="py-2">Motif</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                {policyHistory.map((h) => (
                  <tr key={h.id}>
                    <td className="py-2.5 pr-3 font-bold text-cyan-400">v{h.version || 1}</td>
                    <td className="py-2.5 pr-3">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          h.status === "ACTIVE"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : "bg-slate-800 text-slate-400"
                        }`}
                      >
                        {h.status || "SUPERSEDED"}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 text-slate-200">{h.effectiveFrom || "-"}</td>
                    <td className="py-2.5 pr-3 text-slate-300">
                      {h.onaEnabled === false ? (
                        <span className="text-amber-400">OFF</span>
                      ) : (
                        `${Math.round(Number(h.onaEmployeeRate ?? 0.06) * 10000) / 100}% / ${Math.round(Number(h.onaEmployerRate ?? 0.06) * 10000) / 100}%`
                      )}
                    </td>
                    <td className="py-2.5 pr-3 text-slate-300">
                      {h.ofatmaEnabled === false ? (
                        <span className="text-amber-400">OFF</span>
                      ) : (
                        `${Math.round(Number(h.ofatmaEmployeeRate ?? STATUTORY_TAX_RATES.OFATMA.EMPLOYEE_RATE) * 10000) / 100}% / ${Math.round(Number(h.ofatmaEmployerRate ?? STATUTORY_TAX_RATES.OFATMA.EMPLOYER_RATE_DEFAULT) * 10000) / 100}%`
                      )}
                    </td>
                    <td className="py-2.5 pr-3 font-sans text-slate-300">
                      {h.updatedByName || h.updatedBy || "-"}
                    </td>
                    <td className="py-2.5 font-sans text-slate-400">{h.reason || "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Confirmation Dialog */}
      {showConfirmDialog && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-md flex items-center justify-center p-4 z-50">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 max-w-md w-full space-y-5 shadow-2xl">
            <div className="flex items-center gap-3 text-amber-400">
              <AlertTriangle className="w-6 h-6 shrink-0" />
              <h3 className="text-sm font-black uppercase tracking-tight text-slate-100">
                Publier la Nouvelle Politique Fiscale
              </h3>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              Une nouvelle version immuable entrera en vigueur au <strong>{effectiveFrom}</strong>. Les cycles de paie déjà clôturés restent strictement inchangés.
            </p>

            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-mono space-y-1 text-slate-300">
              <div>Régime Global: <strong>{masterEnabled ? "ACTIF" : "DÉSACTIVÉ"}</strong></div>
              <div>ONA: <strong>{masterEnabled && onaEnabled ? `${onaEmployeePct}% emp / ${onaEmployerPct}% pat` : "DÉSACTIVÉ"}</strong></div>
              <div>OFATMA: <strong>{masterEnabled && ofatmaEnabled ? `${ofatmaEmployeePct}% emp / ${ofatmaEmployerPct}% pat` : "DÉSACTIVÉ"}</strong></div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setShowConfirmDialog(false)}
                className="px-4 py-2 bg-slate-800 text-slate-300 text-xs font-bold rounded-xl hover:bg-slate-700"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={handleSaveTaxConfiguration}
                disabled={isSaving}
                className="px-5 py-2 bg-cyan-500 text-slate-950 text-xs font-black rounded-xl hover:bg-cyan-400"
              >
                {isSaving ? "Publication..." : "Confirmer & Publier"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
