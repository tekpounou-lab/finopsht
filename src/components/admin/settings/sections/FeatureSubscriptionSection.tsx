import React, { useState, useEffect, useMemo } from "react";
import {
  CreditCard,
  Zap,
  Package,
  Check,
  ShieldCheck,
  ArrowUpRight,
  Activity,
  Users,
  AlertTriangle,
  Sparkles,
  X,
  RefreshCw,
  Clock,
  Building2,
  Database,
  Sliders,
} from "lucide-react";
import { useBusinessContext } from "../../../../contexts/BusinessContext";
import { useBusinessAdmin } from "../../../../hooks/useBusinessAdmin";
import {
  SubscriptionPlanRepository,
  SubscriptionPlanDocument,
} from "../../../../repositories/SubscriptionPlanRepository";
import { SubscriptionRepository } from "../../../../repositories";
import { SubscriptionService } from "../../../../services/billing/SubscriptionService";
import {
  resolveSubscriptionViewModel,
  isModuleIncludedInSubscription,
  normalizePlanCode,
  normalizeFeatureKey,
} from "../../../../services/billing/subscriptionViewModel";
import { PermissionService } from "../../../../services/PermissionService";
import { FeatureResolver } from "../../../../services/FeatureResolver";
import {
  EffectiveTenantEntitlements,
} from "../../../../services/billing/SaaSEntitlementEngine";
import {
  SAAS_MODULES,
  normalizeSaasModuleList,
} from "../../../../constants/saasModules";
import { toast } from "sonner";

export default function FeatureSubscriptionSection() {
  const { currentBusiness, businessSettings, employees, branches } =
    useBusinessContext();
  const { updateFeatures, loading: adminLoading } = useBusinessAdmin();

  const [plans, setPlans] = useState<SubscriptionPlanDocument[]>([]);
  const [loadingPlans, setLoadingPlans] = useState(true);
  const [subscriptionDoc, setSubscriptionDoc] = useState<Record<
    string,
    any
  > | null>(null);
  const [liveEntitlements, setLiveEntitlements] =
    useState<EffectiveTenantEntitlements | null>(() =>
      PermissionService.getEffectiveEntitlements()
    );
  const [selectedPlanForUpgrade, setSelectedPlanForUpgrade] =
    useState<SubscriptionPlanDocument | null>(null);
  const [isUpgrading, setIsUpgrading] = useState(false);
  const [showPlansModal, setShowPlansModal] = useState(false);

  const businessId = currentBusiness?.id;
  const userRole = PermissionService.getRole();
  const isSuperAdmin = userRole === "SUPER_ADMIN";
  const canUpgrade = userRole === "OWNER" || isSuperAdmin;

  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [selectionIdempotencyKey, setSelectionIdempotencyKey] =
    useState<string>("");

  const enabledFeatures = businessSettings?.featureFlags || {};
  const activeEmployeesCount = (employees || []).filter(
    (e: any) => e.status !== "TERMINATED" && e.isActive !== false
  ).length;
  const activeBranchesCount = (branches || []).length;

  useEffect(() => {
    let isMounted = true;
    async function loadAuthoritativeData() {
      if (!businessId) {
        if (isMounted) {
          setSubscriptionDoc(null);
          setLiveEntitlements(null);
        }
        return;
      }
      const [docData, entitlements] = await Promise.all([
        SubscriptionRepository.getAuthoritativeSubscription(businessId),
        FeatureResolver.resolveEntitlements(businessId),
      ]);
      if (isMounted) {
        setSubscriptionDoc(docData);
        if (entitlements) {
          setLiveEntitlements(entitlements);
          PermissionService.setEffectiveEntitlements(entitlements);
        }
      }
    }
    loadAuthoritativeData();
    return () => {
      isMounted = false;
    };
  }, [businessId]);

  useEffect(() => {
    let isMounted = true;
    async function loadPlans() {
      try {
        setLoadingPlans(true);
        const data = await SubscriptionPlanRepository.getAllPlans();
        if (isMounted) setPlans(data);
      } catch (err) {
        console.error("Failed to load subscription plans:", err);
      } finally {
        if (isMounted) setLoadingPlans(false);
      }
    }
    loadPlans();
    return () => {
      isMounted = false;
    };
  }, [businessId]);

  const subView = useMemo(
    () =>
      resolveSubscriptionViewModel({
        subscriptionDoc,
        businessDoc: currentBusiness as any,
        businessSettings,
        plans,
      }),
    [subscriptionDoc, currentBusiness, businessSettings, plans]
  );

  // Only ACTIVE & published plans are offered to clients for new selection/upgrade
  const selectablePlans = useMemo(
    () =>
      plans.filter(
        (p) =>
          p.status === "ACTIVE" &&
          p.isPublished !== false &&
          p.id.toUpperCase() !== "TRIAL"
      ),
    [plans]
  );

  const activePlanCode = subView.activePlan?.code || "";
  const activeSubscriptionStatus = subView.status;
  const pendingPlanId = subView.pendingPlan?.code || null;

  const currentSeatLimit =
    liveEntitlements?.quotas?.maxEmployees ?? subView.effectiveSeatLimit;
  const currentBranchLimit = liveEntitlements?.quotas?.maxBranches ?? null;
  const currentTxLimit =
    liveEntitlements?.quotas?.maxMonthlyTransactions ?? null;
  const currentStorageLimitMb = liveEntitlements?.quotas?.storageMb ?? null;

  const seatUsagePercentage =
    currentSeatLimit && currentSeatLimit > 0
      ? Math.min(100, Math.round((activeEmployeesCount / currentSeatLimit) * 100))
      : 0;
  const isSeatExceeded =
    currentSeatLimit !== null &&
    currentSeatLimit > 0 &&
    activeEmployeesCount > currentSeatLimit;

  const handleToggleFeature = async (id: string) => {
    if (!isSuperAdmin) {
      toast.error(
        "L'activation des modules est réservée au Super Admin ou déterminée automatiquement par votre forfait d'abonnement."
      );
      return;
    }
    const canonicalKey = normalizeFeatureKey(id);
    const currentlyIncluded =
      liveEntitlements?.modules?.[canonicalKey as keyof typeof liveEntitlements.modules] ??
      isModuleIncludedInSubscription(subView, id);
    const newFeatures = {
      ...enabledFeatures,
      [canonicalKey]: !currentlyIncluded,
    };
    await updateFeatures(newFeatures);
    if (businessId) {
      FeatureResolver.clearCache(businessId);
      const refreshed = await FeatureResolver.resolveEntitlements(businessId, {
        forceRefresh: true,
      });
      if (refreshed) {
        setLiveEntitlements(refreshed);
        PermissionService.setEffectiveEntitlements(refreshed);
      }
    }
    toast.success("Surcharge du module mise à jour par le Super Admin.");
  };

  const handleSelectPlan = (plan: SubscriptionPlanDocument) => {
    setSelectedPlanForUpgrade(plan);
    setSubmissionError(null);
    setSelectionIdempotencyKey(
      `subsel_${businessId}_${plan.id.toUpperCase()}_${Date.now()}`
    );
  };

  const handleConfirmUpgrade = async () => {
    if (!selectedPlanForUpgrade || !businessId || isUpgrading) return;
    setIsUpgrading(true);
    setSubmissionError(null);
    const idempKey =
      selectionIdempotencyKey ||
      `subsel_${businessId}_${selectedPlanForUpgrade.id.toUpperCase()}_${Date.now()}`;
    try {
      const result = await SubscriptionService.upgradePlan(
        businessId,
        selectedPlanForUpgrade.id,
        {
          role: userRole,
          businessId,
        },
        {
          idempotencyKey: idempKey,
          replacePending: Boolean(pendingPlanId),
        }
      );

      if (
        result.requiresPayment ||
        result.subscription?.status === "PENDING_PAYMENT"
      ) {
        toast.info(
          result.message ||
            `Demande pour le plan ${selectedPlanForUpgrade.name} enregistrée en attente de paiement (PENDING_PAYMENT).`
        );
      } else {
        toast.success(
          result.message ||
            `Abonnement activé sur le plan ${selectedPlanForUpgrade.name} avec succès !`
        );
      }
      setSelectedPlanForUpgrade(null);
      setShowPlansModal(false);

      // Immediately refresh live entitlements & subscription state without stale cache
      FeatureResolver.clearCache(businessId);
      const [freshSub, freshEntitlements] = await Promise.all([
        SubscriptionRepository.getAuthoritativeSubscription(businessId),
        FeatureResolver.resolveEntitlements(businessId, { forceRefresh: true }),
      ]);
      setSubscriptionDoc(freshSub);
      if (freshEntitlements) {
        setLiveEntitlements(freshEntitlements);
        PermissionService.setEffectiveEntitlements(freshEntitlements);
      }
    } catch (err: any) {
      console.error("Upgrade error:", err);
      const errMsg =
        err?.message || "Impossible d'effectuer la mise à niveau.";
      setSubmissionError(errMsg);
      toast.error(errMsg);
    } finally {
      setIsUpgrading(false);
    }
  };

  return (
    <div className="space-y-8" id="subscription-section-root">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900/60 p-5 rounded-2xl border border-slate-800">
        <div>
          <h3 className="text-lg font-bold text-slate-100 uppercase tracking-tight flex items-center gap-2">
            <CreditCard className="w-5 h-5 text-cyan-400" />
            Modules & Formules d'Abonnement
          </h3>
          <p className="text-xs text-slate-400 font-medium mt-1">
            Vos droits d'accès et quotas sont synchronisés dynamiquement avec
            votre forfait actif et la plateforme FINOPS.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div
            className={`flex items-center gap-2 px-4 py-2 rounded-xl border ${
              !subView.isConsistent ||
              activeSubscriptionStatus === "SUSPENDED" ||
              activeSubscriptionStatus === "EXPIRED"
                ? "bg-red-500/10 border-red-500/30"
                : activeSubscriptionStatus === "PENDING_PAYMENT" ||
                    activeSubscriptionStatus === "PENDING_APPROVAL"
                  ? "bg-amber-500/10 border-amber-500/30"
                  : "bg-emerald-500/10 border-emerald-500/20"
            }`}
          >
            <ShieldCheck
              className={`w-4 h-4 ${
                !subView.isConsistent ||
                activeSubscriptionStatus === "SUSPENDED" ||
                activeSubscriptionStatus === "EXPIRED"
                  ? "text-red-400"
                  : activeSubscriptionStatus === "PENDING_PAYMENT" ||
                      activeSubscriptionStatus === "PENDING_APPROVAL"
                    ? "text-amber-400"
                    : "text-emerald-400"
              }`}
            />
            <span
              className={`text-xs font-bold uppercase tracking-wider ${
                !subView.isConsistent ||
                activeSubscriptionStatus === "SUSPENDED" ||
                activeSubscriptionStatus === "EXPIRED"
                  ? "text-red-300"
                  : activeSubscriptionStatus === "PENDING_PAYMENT" ||
                      activeSubscriptionStatus === "PENDING_APPROVAL"
                    ? "text-amber-300"
                    : "text-emerald-400"
              }`}
            >
              {subView.statusBadgeLabel}
            </span>
          </div>
          {canUpgrade && (
            <button
              onClick={() => setShowPlansModal(true)}
              className="px-4 py-2 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-slate-950 text-xs font-extrabold rounded-xl transition-all shadow-md shadow-cyan-500/10 active:scale-95 flex items-center gap-2"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Changer de Plan
            </button>
          )}
        </div>
      </div>

      {/* Fail-Closed Warning Banner */}
      {!subView.isConsistent && (
        <div className="p-4 bg-red-500/10 border border-red-500/30 rounded-2xl flex items-start gap-3">
          <div className="p-2 bg-red-500/20 text-red-400 rounded-lg">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <p className="text-xs font-bold text-red-300 uppercase tracking-wider">
              État d'Abonnement Non Synchronisé (Fail-Closed)
            </p>
            <p className="text-xs text-red-200/80 mt-1 leading-relaxed">
              {subView.inconsistencyReason ||
                "Les données d'abonnement sont incomplètes ou contradictoires. Aucun module payant n'est accordé tant que l'état n'est pas confirmé."}
            </p>
          </div>
        </div>
      )}

      {/* Seat Exceeded Warning Banner */}
      {isSeatExceeded && subView.activePlan && (
        <div className="p-4 bg-amber-500/10 border border-amber-500/30 rounded-2xl flex items-start justify-between gap-4 animate-fadeIn">
          <div className="flex items-start gap-3">
            <div className="p-2 bg-amber-500/20 text-amber-400 rounded-lg">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <p className="text-xs font-bold text-amber-300 uppercase tracking-wider">
                Capacité Collaborateurs Dépassée (Données existantes préservées)
              </p>
              <p className="text-xs text-amber-200/80 mt-1 leading-relaxed">
                Votre entreprise compte{" "}
                <span className="font-bold text-white">
                  {activeEmployeesCount}
                </span>{" "}
                collaborateurs pour une limite autorisée de{" "}
                <span className="font-bold text-white">{currentSeatLimit}</span>{" "}
                sur le plan {subView.activePlan.name}. Vos données existantes
                restent intactes, mais les nouvelles créations sont bloquées
                jusqu'à mise à niveau.
              </p>
            </div>
          </div>
          {canUpgrade && (
            <button
              onClick={() => setShowPlansModal(true)}
              className="shrink-0 px-3 py-1.5 bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs rounded-lg transition-all"
            >
              Upgrader Maintenant
            </button>
          )}
        </div>
      )}

      {/* Main Grid: All 11 Canonical Modules vs Billing Overview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-8 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
            <div>
              <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest flex items-center gap-2">
                <Package className="w-4 h-4 text-cyan-400" />
                Catalogue des Modules Métier ({SAAS_MODULES.length} modules)
              </h4>
              <p className="text-[11px] text-slate-500 mt-0.5">
                {subView.activePlan
                  ? `Modules régis dynamiquement par votre forfait (${subView.activePlan.name}) et vos éventuelles surcharges commerciales.`
                  : "Aucun forfait actif : les modules restent verrouillés jusqu'à confirmation de paiement ou activation."}
              </p>
            </div>
            {isSuperAdmin && (
              <span className="px-2.5 py-1 bg-amber-500/10 border border-amber-500/30 text-amber-400 rounded-lg text-[10px] font-bold uppercase tracking-wider">
                Mode Surcharge Super Admin
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {SAAS_MODULES.map((mod) => {
              const hasLive = liveEntitlements !== null && typeof liveEntitlements.modules?.[mod.id] === "boolean";
              const enabled = hasLive
                ? liveEntitlements!.modules[mod.id]
                : isModuleIncludedInSubscription(subView, mod.id);
              const source = hasLive
                ? liveEntitlements!.moduleSources[mod.id]
                : enabled
                  ? "PLAN"
                  : "NOT_IN_PLAN";
              const isPendingOnlyLock =
                !subView.hasActiveEntitlement &&
                activeSubscriptionStatus === "PENDING_PAYMENT";

              return (
                <div
                  key={mod.id}
                  data-testid={`client-module-card-${mod.id}`}
                  className={`p-4 rounded-2xl border transition-all relative overflow-hidden flex flex-col justify-between ${
                    enabled
                      ? "bg-slate-900 border-cyan-500/30"
                      : "bg-slate-950/50 border-slate-900 opacity-80"
                  }`}
                >
                  <div className="flex items-start justify-between mb-3">
                    <div
                      className={`p-2 rounded-lg ${
                        enabled
                          ? "bg-cyan-500/10 text-cyan-400"
                          : "bg-slate-900 text-slate-600"
                      }`}
                    >
                      <Zap className="w-4 h-4" />
                    </div>
                    <span className="text-[9px] font-extrabold px-2 py-0.5 rounded border border-slate-800 text-slate-400 font-mono">
                      {mod.category}
                    </span>
                  </div>

                  <div>
                    <p
                      className={`text-xs font-bold ${
                        enabled ? "text-slate-100" : "text-slate-400"
                      }`}
                    >
                      {mod.label}
                    </p>
                    <p className="text-[10px] text-slate-500 mt-1 line-clamp-2 leading-relaxed">
                      {mod.description}
                    </p>
                  </div>

                  <div className="mt-4 pt-3 border-t border-slate-800/80 flex items-center justify-between">
                    {isSuperAdmin ? (
                      <button
                        onClick={() => handleToggleFeature(mod.id)}
                        disabled={adminLoading}
                        className={`text-[10px] font-bold uppercase tracking-wider ${
                          enabled
                            ? "text-cyan-400"
                            : "text-slate-500 hover:text-slate-300"
                        }`}
                      >
                        {enabled
                          ? "DÉSACTIVER (SUPER ADMIN)"
                          : "ACTIVER (SUPER ADMIN)"}
                      </button>
                    ) : enabled && source === "OVERRIDE_GRANT" ? (
                      <div className="flex items-center gap-1.5 text-amber-300 font-bold text-[10px]">
                        <Sliders className="w-3.5 h-3.5" />
                        <span className="uppercase tracking-wider">
                          Surcharge Commerciale Active
                        </span>
                      </div>
                    ) : enabled ? (
                      <div className="flex items-center gap-1.5 text-emerald-400 font-bold text-[10px]">
                        <Check className="w-3.5 h-3.5" />
                        <span className="uppercase tracking-wider">
                          Inclus dans le Forfait
                        </span>
                      </div>
                    ) : isPendingOnlyLock ? (
                      <div className="flex items-center gap-1.5 text-amber-400 font-bold text-[10px]">
                        <Clock className="w-3.5 h-3.5" />
                        <span className="uppercase tracking-wider">
                          En attente de paiement
                        </span>
                      </div>
                    ) : canUpgrade ? (
                      <button
                        onClick={() => setShowPlansModal(true)}
                        className="flex items-center gap-1.5 text-amber-400 hover:text-amber-300 transition-colors"
                      >
                        <ArrowUpRight className="w-3.5 h-3.5" />
                        <span className="text-[10px] font-bold uppercase tracking-wider">
                          Non inclus — Surclassement
                        </span>
                      </button>
                    ) : (
                      <div className="flex items-center gap-1.5 text-slate-500 font-bold text-[10px]">
                        <span className="uppercase tracking-wider">
                          Non inclus dans le forfait
                        </span>
                      </div>
                    )}
                    {enabled && <Check className="w-4 h-4 text-emerald-500" />}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Subscription Info & Quotas Card */}
        <div className="lg:col-span-4 space-y-6">
          <div className="glass rounded-2xl p-6 space-y-6 relative overflow-hidden border border-slate-800">
            <div className="absolute top-0 right-0 p-4 opacity-5 pointer-events-none">
              <CreditCard className="w-28 h-28 text-slate-100" />
            </div>

            <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-cyan-400" />
              {subView.cardHeading}
            </h4>

            <div className="space-y-4">
              {subView.activePlan ? (
                <div className="p-4 bg-slate-950/60 border border-slate-800/80 rounded-xl space-y-1">
                  <p className="text-[10px] text-emerald-400 uppercase font-bold">
                    Forfait actuellement actif — {subView.activePlan.code}
                  </p>
                  <p className="text-xs font-semibold text-slate-200">
                    {subView.activePlan.name}
                  </p>
                  <div className="flex items-baseline gap-2 pt-1">
                    {subView.activePlan.priceUsd === null ? (
                      <span className="text-sm font-bold text-slate-400">
                        Tarif non renseigné
                      </span>
                    ) : subView.activePlan.isFree ? (
                      <span className="text-2xl font-black text-emerald-400">
                        Gratuit ($0)
                      </span>
                    ) : (
                      <>
                        <span className="text-2xl font-black text-slate-100">
                          ${subView.activePlan.priceUsd}
                        </span>
                        <span className="text-xs text-slate-500">
                          {subView.activePlan.currency} / mois
                          {subView.activePlan.priceHtg !== null
                            ? ` (${subView.activePlan.priceHtg.toLocaleString()} HTG)`
                            : ""}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <div className="p-4 bg-slate-950/60 border border-slate-800/80 rounded-xl">
                  <p className="text-[10px] text-slate-400 uppercase font-bold mb-1">
                    Forfait actuellement actif
                  </p>
                  <p className="text-xs text-slate-300">
                    {subView.isConsistent
                      ? "Aucun forfait actif tant que le paiement ou l'activation n'est pas confirmé."
                      : "Indisponible (données d'abonnement non synchronisées)."}
                  </p>
                </div>
              )}

              {subView.pendingPlan && (
                <div className="p-4 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-1">
                  <p className="text-[10px] text-amber-300 uppercase font-bold flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-amber-400" />
                    Demande en attente ({activeSubscriptionStatus})
                  </p>
                  <p className="text-xs font-bold text-white">
                    {subView.pendingPlan.name} ({subView.pendingPlan.code})
                  </p>
                  <p className="text-[10px] text-amber-200/70 pt-1">
                    Les fonctionnalités de ce forfait ne seront activées qu'après
                    confirmation du paiement.
                  </p>
                </div>
              )}

              {/* Dynamic Quotas Panel */}
              <div className="space-y-3 pt-1">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-slate-300">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Users className="w-3.5 h-3.5 text-cyan-400" />
                      Collaborateurs
                    </span>
                    <span className="font-mono font-bold text-slate-200">
                      {activeEmployeesCount} /{" "}
                      {currentSeatLimit !== null ? currentSeatLimit : "—"}
                    </span>
                  </div>
                  <div className="w-full h-2 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
                    <div
                      className={`h-full transition-all duration-500 ${
                        isSeatExceeded
                          ? "bg-amber-500"
                          : "bg-gradient-to-r from-cyan-500 to-emerald-500"
                      }`}
                      style={{ width: `${seatUsagePercentage}%` }}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 text-[10px] font-mono">
                  <div className="p-2.5 bg-slate-950/70 border border-slate-800 rounded-xl">
                    <div className="text-slate-500 flex items-center gap-1">
                      <Building2 className="w-3 h-3 text-cyan-400" /> Succ.
                    </div>
                    <div className="text-slate-200 font-bold mt-0.5">
                      {activeBranchesCount} / {currentBranchLimit ?? "—"}
                    </div>
                  </div>
                  <div className="p-2.5 bg-slate-950/70 border border-slate-800 rounded-xl">
                    <div className="text-slate-500 flex items-center gap-1">
                      <Activity className="w-3 h-3 text-cyan-400" /> Tx/mois
                    </div>
                    <div className="text-slate-200 font-bold mt-0.5">
                      {currentTxLimit ? currentTxLimit.toLocaleString() : "—"}
                    </div>
                  </div>
                  <div className="p-2.5 bg-slate-950/70 border border-slate-800 rounded-xl">
                    <div className="text-slate-500 flex items-center gap-1">
                      <Database className="w-3 h-3 text-cyan-400" /> Stockage
                    </div>
                    <div className="text-slate-200 font-bold mt-0.5">
                      {currentStorageLimitMb
                        ? currentStorageLimitMb >= 1024
                          ? `${Math.round(currentStorageLimitMb / 1024)} GB`
                          : `${currentStorageLimitMb} MB`
                        : "—"}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {canUpgrade && (
              <button
                onClick={() => setShowPlansModal(true)}
                className="w-full py-3 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-slate-950 text-xs font-bold rounded-xl transition-all shadow-lg shadow-cyan-500/10 active:scale-95 flex items-center justify-center gap-2 uppercase tracking-wider"
              >
                Gérer / Surclasser le Plan
                <ArrowUpRight className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="p-4 bg-slate-900/40 border border-slate-800 rounded-2xl flex items-start gap-3">
            <div className="p-2 bg-amber-500/10 border border-amber-500/20 rounded-lg">
              <Activity className="w-4 h-4 text-amber-500" />
            </div>
            <div>
              <p className="text-[11px] font-bold text-slate-200">
                Traçabilité & Sceaux Forensiques
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5 leading-relaxed">
                Toute modification d'abonnement génère une empreinte SHA-256
                consignée dans{" "}
                <span className="text-slate-300">forensic_logs</span>.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Upgrade / Plans Catalogue Modal (Only Published Active Plans) */}
      {canUpgrade && showPlansModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fadeIn">
          <div className="bg-slate-900 border border-slate-800 rounded-3xl max-w-5xl w-full max-h-[90vh] overflow-y-auto shadow-2xl p-6 sm:p-8 space-y-6">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
              <div>
                <h3 className="text-xl font-black text-slate-100 flex items-center gap-2">
                  <Sparkles className="w-5 h-5 text-cyan-400" />
                  Catalogue des Plans FINOPS ERP
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Seuls les forfaits actifs publiés par l'administration
                  commerciale sont proposés à la souscription.
                </p>
              </div>
              <button
                onClick={() => setShowPlansModal(false)}
                className="p-2 text-slate-400 hover:text-slate-200 rounded-xl hover:bg-slate-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {loadingPlans ? (
              <div className="py-12 flex flex-col items-center justify-center gap-3">
                <RefreshCw className="w-6 h-6 text-cyan-400 animate-spin" />
                <p className="text-xs text-slate-400">
                  Chargement des forfaits d'abonnement...
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {selectablePlans.map((plan) => {
                  const planCodeNorm = normalizePlanCode(plan.id);
                  const isCurrent =
                    Boolean(activePlanCode) && planCodeNorm === activePlanCode;
                  const isPendingPlan =
                    Boolean(pendingPlanId) && planCodeNorm === pendingPlanId;
                  const isSelected = selectedPlanForUpgrade?.id === plan.id;
                  const includedMods = normalizeSaasModuleList(
                    plan.featuresEnabled || []
                  );

                  return (
                    <div
                      key={plan.id}
                      className={`p-5 rounded-2xl border transition-all flex flex-col justify-between relative ${
                        isCurrent
                          ? "bg-emerald-500/5 border-emerald-500/40 ring-1 ring-emerald-500/30"
                          : isPendingPlan
                            ? "bg-amber-500/5 border-amber-500/40 ring-1 ring-amber-500/30"
                            : isSelected
                              ? "bg-cyan-500/10 border-cyan-500 ring-2 ring-cyan-500/50"
                              : "bg-slate-950 border-slate-800 hover:border-slate-700"
                      }`}
                    >
                      {plan.badgeText && (
                        <span className="absolute top-3 right-3 text-[9px] font-extrabold px-2 py-0.5 bg-cyan-500/20 text-cyan-400 border border-cyan-500/30 rounded-full uppercase tracking-wider">
                          {plan.badgeText}
                        </span>
                      )}

                      <div>
                        <h4 className="text-sm font-bold text-slate-100">
                          {plan.name}
                        </h4>
                        <div className="mt-3 flex items-baseline gap-1">
                          <span className="text-2xl font-black text-slate-100">
                            ${plan.priceUsd}
                          </span>
                          <span className="text-xs text-slate-500">/ mois</span>
                        </div>
                        <p className="text-[10px] text-cyan-400 font-medium mt-0.5">
                          {(plan.priceHtg || 0).toLocaleString()} HTG / mois
                        </p>

                        <p className="text-[11px] text-slate-400 mt-3 leading-relaxed">
                          {plan.description}
                        </p>

                        <div className="mt-4 pt-3 border-t border-slate-900 space-y-1.5">
                          <div className="flex items-center gap-2 text-xs text-slate-300 font-semibold">
                            <Users className="w-3.5 h-3.5 text-cyan-400" />
                            <span>
                              Jusqu'à {plan.quotas?.maxEmployees ?? plan.userLimit}{" "}
                              collaborateurs ·{" "}
                              {plan.quotas?.maxBranches ?? plan.maxBranches ?? 1}{" "}
                              succ.
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1 pt-1">
                            {SAAS_MODULES.map((m) => {
                              const ok = includedMods.includes(m.id);
                              return (
                                <span
                                  key={m.id}
                                  className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                                    ok
                                      ? "bg-emerald-950/40 text-emerald-300 border-emerald-500/25"
                                      : "bg-slate-900 text-slate-600 border-slate-800 line-through"
                                  }`}
                                >
                                  {m.shortLabel}
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      </div>

                      <div className="mt-6">
                        {isCurrent ? (
                          <div className="w-full py-2.5 bg-emerald-500/20 border border-emerald-500/40 text-emerald-400 text-xs font-bold rounded-xl flex items-center justify-center gap-2">
                            <Check className="w-4 h-4" />
                            PLAN ACTIF
                          </div>
                        ) : isPendingPlan ? (
                          <div className="w-full py-2.5 bg-amber-500/20 border border-amber-500/40 text-amber-300 text-xs font-bold rounded-xl flex items-center justify-center gap-2">
                            <Clock className="w-4 h-4" />
                            EN ATTENTE DE PAIEMENT
                          </div>
                        ) : (
                          <button
                            onClick={() => handleSelectPlan(plan)}
                            className={`w-full py-2.5 text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-2 ${
                              isSelected
                                ? "bg-cyan-400 text-slate-950 font-black"
                                : "bg-slate-800 hover:bg-slate-700 text-slate-200"
                            }`}
                          >
                            {isSelected ? "SÉLECTIONNÉ" : "CHOISIR CE PLAN"}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {submissionError && (
              <div className="p-3.5 bg-red-500/10 border border-red-500/30 rounded-xl text-xs text-red-300 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
                <span>{submissionError}</span>
              </div>
            )}

            {selectedPlanForUpgrade && (
              <div className="p-4 bg-cyan-500/10 border border-cyan-500/30 rounded-2xl flex flex-col sm:flex-row items-center justify-between gap-4 animate-fadeIn">
                <div>
                  <p className="text-xs font-bold text-cyan-300">
                    Forfait sélectionné :{" "}
                    <span className="text-white uppercase font-black">
                      {selectedPlanForUpgrade.name}
                    </span>
                  </p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Capacité :{" "}
                    {selectedPlanForUpgrade.quotas?.maxEmployees ??
                      selectedPlanForUpgrade.userLimit}{" "}
                    collaborateurs — Tarif : ${selectedPlanForUpgrade.priceUsd}{" "}
                    / mois.
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <button
                    onClick={() => setSelectedPlanForUpgrade(null)}
                    disabled={isUpgrading}
                    className="px-4 py-2 text-xs font-bold text-slate-400 hover:text-slate-200"
                  >
                    Annuler
                  </button>
                  <button
                    onClick={handleConfirmUpgrade}
                    disabled={isUpgrading}
                    className="px-5 py-2.5 bg-cyan-400 hover:bg-cyan-300 text-slate-950 text-xs font-black rounded-xl transition-all shadow-md shadow-cyan-500/20 flex items-center gap-2 active:scale-95"
                  >
                    {isUpgrading ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        Traitement...
                      </>
                    ) : (
                      <>
                        <Check className="w-4 h-4" />
                        CONFIRMER LE CHANGEMENT
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
