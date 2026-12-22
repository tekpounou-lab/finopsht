import React, { useState, useEffect, useMemo } from "react";
import {
  X,
  Save,
  Sliders,
  RotateCcw,
  ShieldAlert,
  CheckCircle2,
  Ban,
  Layers,
} from "lucide-react";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { auth, db } from "../../lib/firebase";
import { FeatureResolver } from "../../services/FeatureResolver";
import {
  SAAS_MODULES,
  SaasModuleId,
  normalizeSaasModuleList,
} from "../../constants/saasModules";
import {
  DEFAULT_SUBSCRIPTION_PLANS,
  SubscriptionPlanDocument,
  TenantCommercialOverrides,
} from "../../constants/subscriptionPlans";
import {
  buildFeatureMatrixFromEntitlements,
  resolveEffectiveEntitlements,
} from "../../services/billing/SaaSEntitlementEngine";
import { toast } from "sonner";

interface TenantFeatureOverrideModalProps {
  isOpen: boolean;
  onClose: () => void;
  tenant: {
    id: string;
    name: string;
    plan?: string;
    subscription?: { plan?: string; planId?: string; status?: string };
  } | null;
  plans?: SubscriptionPlanDocument[];
  onSaveSuccess?: () => void;
}

type ModuleOverrideChoice = "INHERIT" | "FORCE_ON" | "FORCE_OFF";

export default function TenantFeatureOverrideModal({
  isOpen,
  onClose,
  tenant,
  plans = [],
  onSaveSuccess,
}: TenantFeatureOverrideModalProps) {
  const [choices, setChoices] = useState<
    Record<SaasModuleId, ModuleOverrideChoice>
  >({} as Record<SaasModuleId, ModuleOverrideChoice>);
  const [reason, setReason] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [quotaEmployees, setQuotaEmployees] = useState<string>("");
  const [quotaBranches, setQuotaBranches] = useState<string>("");
  const [quotaTransactions, setQuotaTransactions] = useState<string>("");
  const [quotaStorageMb, setQuotaStorageMb] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const tenantPlanId = (
    tenant?.subscription?.planId ||
    tenant?.subscription?.plan ||
    tenant?.plan ||
    "STARTER"
  ).toUpperCase();

  const basePlan = useMemo(() => {
    const found =
      plans.find((p) => p.id.toUpperCase() === tenantPlanId) ||
      DEFAULT_SUBSCRIPTION_PLANS.find((p) => p.id === tenantPlanId) ||
      DEFAULT_SUBSCRIPTION_PLANS.find((p) => p.id === "STARTER")!;
    return found;
  }, [plans, tenantPlanId]);

  const baseModulesSet = useMemo(
    () => new Set(normalizeSaasModuleList(basePlan.featuresEnabled || [])),
    [basePlan]
  );

  useEffect(() => {
    if (!isOpen || !tenant?.id) return;
    let active = true;

    const loadOverrides = async () => {
      setLoading(true);
      try {
        let overrides: TenantCommercialOverrides | null = null;

        // 1. Prefer authoritative server endpoint
        try {
          const token = await auth.currentUser?.getIdToken?.();
          if (token) {
            const res = await fetch(
              `/api/superadmin/tenants/${encodeURIComponent(
                tenant.id
              )}/overrides`,
              {
                headers: { Authorization: `Bearer ${token}` },
              }
            );
            if (res.ok) {
              const body = await res.json();
              overrides = body?.overrides || null;
            }
          }
        } catch {
          // Fallback to direct Firestore read below
        }

        // 2. Fallback to Firestore businesses/{id}/settings/features
        if (!overrides) {
          const modernSnap = await getDoc(
            doc(db, "businesses", tenant.id, "settings", "features")
          );
          if (modernSnap.exists()) {
            const data = modernSnap.data() as any;
            overrides = data?.commercialOverrides || null;
          }
        }

        if (!active) return;

        const nextChoices = {} as Record<SaasModuleId, ModuleOverrideChoice>;
        for (const mod of SAAS_MODULES) {
          const entry = overrides?.modules?.[mod.id];
          if (entry && typeof entry.enabled === "boolean") {
            nextChoices[mod.id] = entry.enabled ? "FORCE_ON" : "FORCE_OFF";
          } else {
            nextChoices[mod.id] = "INHERIT";
          }
        }
        setChoices(nextChoices);
        const firstEntry = Object.values(overrides?.modules || {}).find(
          (m) => m?.reason || m?.expiresAt
        );
        setReason(firstEntry?.reason || "");
        setExpiresAt(
          firstEntry?.expiresAt ? String(firstEntry.expiresAt).slice(0, 10) : ""
        );
        setQuotaEmployees(
          overrides?.quotas?.maxEmployees != null
            ? String(overrides.quotas.maxEmployees)
            : ""
        );
        setQuotaBranches(
          overrides?.quotas?.maxBranches != null
            ? String(overrides.quotas.maxBranches)
            : ""
        );
        setQuotaTransactions(
          overrides?.quotas?.maxMonthlyTransactions != null
            ? String(overrides.quotas.maxMonthlyTransactions)
            : ""
        );
        setQuotaStorageMb(
          overrides?.quotas?.storageMb != null
            ? String(overrides.quotas.storageMb)
            : ""
        );
      } catch (err) {
        console.error("Failed to load tenant overrides:", err);
        toast.error("Échec du chargement des surcharges commerciales.");
      } finally {
        if (active) setLoading(false);
      }
    };

    loadOverrides();
    return () => {
      active = false;
    };
  }, [isOpen, tenant]);

  if (!isOpen || !tenant) return null;

  const activeOverridesCount = Object.values(choices).filter(
    (c) => c !== "INHERIT"
  ).length;

  const handleRevokeAll = () => {
    const reset = {} as Record<SaasModuleId, ModuleOverrideChoice>;
    for (const mod of SAAS_MODULES) {
      reset[mod.id] = "INHERIT";
    }
    setChoices(reset);
    setQuotaEmployees("");
    setQuotaBranches("");
    setQuotaTransactions("");
    setQuotaStorageMb("");
    setExpiresAt("");
    setReason("Réinitialisation au forfait standard");
  };

  const handleSave = async () => {
    try {
      setSaving(true);
      const isoExpiresAt = expiresAt
        ? new Date(`${expiresAt}T23:59:59.999Z`).toISOString()
        : null;
      const effectiveReason =
        reason.trim() || "Surcharge commerciale appliquée par SUPER_ADMIN";

      const modulesPayload: Record<
        string,
        { enabled: boolean; reason?: string; expiresAt?: string | null } | null
      > = {};
      for (const mod of SAAS_MODULES) {
        const choice = choices[mod.id] || "INHERIT";
        if (choice === "FORCE_ON") {
          modulesPayload[mod.id] = {
            enabled: true,
            reason: effectiveReason,
            expiresAt: isoExpiresAt,
          };
        } else if (choice === "FORCE_OFF") {
          modulesPayload[mod.id] = {
            enabled: false,
            reason: effectiveReason,
            expiresAt: isoExpiresAt,
          };
        } else {
          modulesPayload[mod.id] = null;
        }
      }

      const quotasPayload: Record<string, number> = {};
      if (quotaEmployees.trim() !== "" && Number(quotaEmployees) > 0) {
        quotasPayload.maxEmployees = Number(quotaEmployees);
      }
      if (quotaBranches.trim() !== "" && Number(quotaBranches) > 0) {
        quotasPayload.maxBranches = Number(quotaBranches);
      }
      if (quotaTransactions.trim() !== "" && Number(quotaTransactions) > 0) {
        quotasPayload.maxMonthlyTransactions = Number(quotaTransactions);
      }
      if (quotaStorageMb.trim() !== "" && Number(quotaStorageMb) > 0) {
        quotasPayload.storageMb = Number(quotaStorageMb);
      }

      let savedViaServer = false;
      try {
        const token = await auth.currentUser?.getIdToken?.();
        if (token) {
          const res = await fetch(
            `/api/superadmin/tenants/${encodeURIComponent(
              tenant.id
            )}/overrides`,
            {
              method: "PUT",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                modules: modulesPayload,
                quotas:
                  Object.keys(quotasPayload).length > 0 ? quotasPayload : null,
                reason: effectiveReason,
              }),
            }
          );
          if (res.ok) {
            savedViaServer = true;
          }
        }
      } catch {
        // Fallback to direct Firestore persistence below
      }

      if (!savedViaServer) {
        const nowIso = new Date().toISOString();
        const actorUid = auth.currentUser?.uid || "super_admin";
        const actorEmail = auth.currentUser?.email || "superadmin@finops.ht";
        const structuredModules: TenantCommercialOverrides["modules"] = {};
        for (const [k, v] of Object.entries(modulesPayload)) {
          if (v && typeof v.enabled === "boolean") {
            structuredModules[k] = {
              enabled: v.enabled,
              reason: v.reason || effectiveReason,
              grantedByUid: actorUid,
              grantedByEmail: actorEmail,
              grantedAt: nowIso,
              expiresAt: v.expiresAt || null,
            };
          }
        }

        const commercialOverrides: TenantCommercialOverrides = {
          businessId: tenant.id,
          modules: structuredModules,
          ...(Object.keys(quotasPayload).length > 0
            ? { quotas: quotasPayload }
            : {}),
          updatedAt: nowIso,
          updatedByUid: actorUid,
          updatedByEmail: actorEmail,
        };

        const entitlements = resolveEffectiveEntitlements({
          businessId: tenant.id,
          planCatalogDoc: basePlan,
          subscriptionDoc: {
            planId: tenantPlanId,
            status: tenant.subscription?.status || "ACTIVE",
          },
          commercialOverrides,
        });
        const featureMatrix = buildFeatureMatrixFromEntitlements(entitlements);

        await Promise.all([
          setDoc(
            doc(db, "businesses", tenant.id, "settings", "features"),
            {
              ...featureMatrix,
              commercialOverrides,
              updatedAt: nowIso,
            },
            { merge: true }
          ),
          setDoc(
            doc(db, "features", tenant.id),
            {
              ...featureMatrix,
              updatedAt: nowIso,
            },
            { merge: true }
          ),
        ]);
      }

      FeatureResolver.clearCache(tenant.id);
      toast.success(
        `Surcharges commerciales mises à jour pour ${tenant.name}`
      );
      if (onSaveSuccess) onSaveSuccess();
      onClose();
    } catch (err: any) {
      console.error("Failed to save feature override:", err);
      toast.error(
        err?.message || "Erreur lors de la sauvegarde des surcharges."
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
      id="tenant-override-modal"
    >
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-2xl overflow-hidden shadow-2xl animate-fade-in flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-5 border-b border-slate-800 flex justify-between items-center bg-slate-950/50">
          <div>
            <div className="flex items-center gap-2">
              <Sliders className="w-4 h-4 text-cyan-400" />
              <h3 className="text-sm font-bold text-slate-100 font-sans">
                Surcharges Commerciales — {tenant.name}
              </h3>
              {activeOverridesCount > 0 && (
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 font-bold">
                  {activeOverridesCount} surcharge
                  {activeOverridesCount > 1 ? "s" : ""} active
                  {activeOverridesCount > 1 ? "s" : ""}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400 mt-0.5 font-mono">
              Forfait de base :{" "}
              <span className="text-cyan-400 font-bold">{basePlan.name}</span>{" "}
              — Les surcharges sont explicites, auditées et révocables sans
              altérer le forfait global.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-200 rounded-lg hover:bg-slate-800 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 overflow-y-auto flex-1">
          {loading ? (
            <div className="py-10 text-center text-xs text-slate-400 font-mono">
              Chargement des droits effectifs et surcharges...
            </div>
          ) : (
            <>
              {/* Reason + Expiration + Revoke all */}
              <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="md:col-span-2">
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      Motif commercial / Justification d'audit
                    </label>
                    <input
                      type="text"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder="Ex: Essai commercial AI CFO 30 jours accordé par direction"
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      Expiration (optionnelle)
                    </label>
                    <input
                      type="date"
                      value={expiresAt}
                      onChange={(e) => setExpiresAt(e.target.value)}
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>
                <div className="flex justify-between items-center pt-1">
                  <span className="text-[10px] font-mono text-slate-400">
                    Hériter = suit dynamiquement le forfait {basePlan.name}.
                  </span>
                  <button
                    type="button"
                    onClick={handleRevokeAll}
                    className="px-2.5 py-1 bg-rose-950/40 hover:bg-rose-950/70 text-rose-300 border border-rose-500/30 rounded-lg text-[10px] font-mono font-bold flex items-center gap-1 transition"
                  >
                    <RotateCcw className="w-3 h-3" /> Révoquer toutes les
                    surcharges
                  </button>
                </div>
              </div>

              {/* Module Overrides List */}
              <div className="space-y-2">
                {SAAS_MODULES.map((mod) => {
                  const includedInPlan = baseModulesSet.has(mod.id);
                  const choice = choices[mod.id] || "INHERIT";
                  const effectiveEnabled =
                    choice === "FORCE_ON"
                      ? true
                      : choice === "FORCE_OFF"
                        ? false
                        : includedInPlan;

                  return (
                    <div
                      key={mod.id}
                      className={`p-3 rounded-xl border transition flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                        choice !== "INHERIT"
                          ? "bg-amber-950/15 border-amber-500/35"
                          : effectiveEnabled
                            ? "bg-slate-950/50 border-slate-800"
                            : "bg-slate-950/30 border-slate-850 opacity-80"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-bold font-sans text-slate-100">
                            {mod.label}
                          </span>
                          {choice === "FORCE_ON" ? (
                            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-bold">
                              SURCHARGE +
                            </span>
                          ) : choice === "FORCE_OFF" ? (
                            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/30 font-bold">
                              SURCHARGE -
                            </span>
                          ) : includedInPlan ? (
                            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/25">
                              FORFAIT
                            </span>
                          ) : (
                            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                              NON INCLUS
                            </span>
                          )}
                        </div>
                        <span className="text-[10px] font-mono text-slate-400 block mt-0.5">
                          {mod.description}
                        </span>
                      </div>

                      {/* 3-State Controls */}
                      <div className="flex items-center gap-1 shrink-0 bg-slate-950 p-1 rounded-lg border border-slate-800">
                        <button
                          type="button"
                          onClick={() =>
                            setChoices((p) => ({ ...p, [mod.id]: "INHERIT" }))
                          }
                          className={`px-2 py-1 rounded text-[10px] font-mono font-bold transition flex items-center gap-1 ${
                            choice === "INHERIT"
                              ? "bg-slate-700 text-white"
                              : "text-slate-400 hover:text-slate-200"
                          }`}
                        >
                          <Layers className="w-2.5 h-2.5" /> Forfait
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setChoices((p) => ({ ...p, [mod.id]: "FORCE_ON" }))
                          }
                          className={`px-2 py-1 rounded text-[10px] font-mono font-bold transition flex items-center gap-1 ${
                            choice === "FORCE_ON"
                              ? "bg-emerald-500 text-slate-950"
                              : "text-slate-400 hover:text-emerald-300"
                          }`}
                        >
                          <CheckCircle2 className="w-2.5 h-2.5" /> Activer
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setChoices((p) => ({ ...p, [mod.id]: "FORCE_OFF" }))
                          }
                          className={`px-2 py-1 rounded text-[10px] font-mono font-bold transition flex items-center gap-1 ${
                            choice === "FORCE_OFF"
                              ? "bg-rose-500 text-white"
                              : "text-slate-400 hover:text-rose-300"
                          }`}
                        >
                          <Ban className="w-2.5 h-2.5" /> Bloquer
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Optional Quota Overrides */}
              <div className="p-4 bg-slate-950/70 border border-slate-800 rounded-xl space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-mono font-bold text-slate-200">
                  <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />{" "}
                  Surcharges de Quotas (laisser vide = hériter du forfait)
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div>
                    <label className="block text-[10px] font-mono text-slate-400 mb-1">
                      Employés (Forfait: {basePlan.userLimit})
                    </label>
                    <input
                      type="number"
                      min="1"
                      placeholder={String(basePlan.userLimit)}
                      value={quotaEmployees}
                      onChange={(e) => setQuotaEmployees(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-slate-400 mb-1">
                      Succursales (Forfait: {basePlan.maxBranches ?? 1})
                    </label>
                    <input
                      type="number"
                      min="1"
                      placeholder={String(basePlan.maxBranches ?? 1)}
                      value={quotaBranches}
                      onChange={(e) => setQuotaBranches(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-slate-400 mb-1">
                      Tx/mois (Forfait: {basePlan.maxTransactions ?? 1000})
                    </label>
                    <input
                      type="number"
                      min="100"
                      placeholder={String(basePlan.maxTransactions ?? 1000)}
                      value={quotaTransactions}
                      onChange={(e) => setQuotaTransactions(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-slate-400 mb-1">
                      Stockage MB (Forfait: {basePlan.maxStorageMB ?? 1000})
                    </label>
                    <input
                      type="number"
                      min="100"
                      placeholder={String(basePlan.maxStorageMB ?? 1000)}
                      value={quotaStorageMb}
                      onChange={(e) => setQuotaStorageMb(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-slate-800 bg-slate-950/60 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 font-mono text-xs font-bold rounded-xl transition"
          >
            Annuler
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || loading}
            className="px-5 py-2 bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-mono text-xs font-bold rounded-xl shadow-lg shadow-cyan-500/20 transition flex items-center gap-1.5 disabled:opacity-50"
          >
            <Save className="w-4 h-4" />
            {saving ? "Enregistrement..." : "Enregistrer les Surcharges"}
          </button>
        </div>
      </div>
    </div>
  );
}
