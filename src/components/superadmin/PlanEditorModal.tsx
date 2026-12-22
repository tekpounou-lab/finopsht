import React, { useState, useEffect } from "react";
import {
  X,
  Check,
  DollarSign,
  Users,
  CreditCard,
  Landmark,
  Smartphone,
  Zap,
  Sparkles,
  AlertCircle,
  ShieldCheck,
  Globe,
  Layers,
} from "lucide-react";
import {
  SubscriptionPlanDocument,
  PaymentGatewayType,
} from "../../repositories/SubscriptionPlanRepository";
import {
  PlanChangePolicy,
  PlanPricingConfig,
  PlanQuotas,
} from "../../constants/subscriptionPlans";
import {
  SAAS_MODULES,
  ALL_SAAS_MODULE_IDS,
  normalizeSaasModuleList,
} from "../../constants/saasModules";
import { toast } from "sonner";

interface PlanEditorModalProps {
  isOpen: boolean;
  onClose: () => void;
  plan: SubscriptionPlanDocument | null;
  onSave: (plan: SubscriptionPlanDocument) => Promise<void>;
}

const CATEGORY_LABELS: Record<string, string> = {
  CORE: "Socle",
  FINANCE: "Finance",
  INTELLIGENCE: "BI / IA",
  OPERATIONS: "Opérations",
  ENTERPRISE: "Enterprise",
};

export default function PlanEditorModal({
  isOpen,
  onClose,
  plan,
  onSave,
}: PlanEditorModalProps) {
  const [formData, setFormData] = useState<Partial<SubscriptionPlanDocument>>({});
  const [activeSubTab, setActiveSubTab] = useState<
    "general" | "pricing" | "gateways" | "features"
  >("general");
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (plan) {
      const priceUsd = plan.priceUsd ?? plan.price ?? 0;
      const priceHtg = plan.priceHtg ?? Math.round(priceUsd * 131);
      const normalizedFeatures = normalizeSaasModuleList(plan.featuresEnabled || []);
      const quarterlyDiscount = plan.pricing?.quarterlyDiscountPct ?? 5;
      const annualDiscount = plan.pricing?.annualDiscountPct ?? 15;

      setFormData({
        ...plan,
        priceUsd,
        priceHtg,
        userLimit: plan.quotas?.maxEmployees ?? plan.userLimit ?? 10,
        extraUserPriceUsd: plan.extraUserPriceUsd ?? 5,
        extraUserPriceHtg: plan.extraUserPriceHtg ?? 650,
        maxBranches: plan.quotas?.maxBranches ?? plan.maxBranches ?? 1,
        maxTransactions:
          plan.quotas?.maxMonthlyTransactions ?? plan.maxTransactions ?? 1000,
        maxStorageMB: plan.quotas?.storageMb ?? plan.maxStorageMB ?? 1000,
        supportedGateways: plan.supportedGateways ?? [
          "stripe",
          "moncash",
          "natcash",
          "bank_transfer",
        ],
        featuresEnabled: normalizedFeatures,
        isPublished: plan.isPublished ?? plan.status === "ACTIVE",
        changePolicy: plan.changePolicy ?? "IMMEDIATE",
        version: plan.version ?? 1,
        pricing: {
          monthlyUsd: plan.pricing?.monthlyUsd ?? priceUsd,
          monthlyHtg: plan.pricing?.monthlyHtg ?? priceHtg,
          quarterlyDiscountPct: quarterlyDiscount,
          annualDiscountPct: annualDiscount,
          quarterlyUsd:
            plan.pricing?.quarterlyUsd ??
            Math.round(priceUsd * 3 * (1 - quarterlyDiscount / 100) * 100) / 100,
          quarterlyHtg:
            plan.pricing?.quarterlyHtg ??
            Math.round(priceHtg * 3 * (1 - quarterlyDiscount / 100)),
          annualUsd:
            plan.pricing?.annualUsd ??
            Math.round(priceUsd * 12 * (1 - annualDiscount / 100) * 100) / 100,
          annualHtg:
            plan.pricing?.annualHtg ??
            Math.round(priceHtg * 12 * (1 - annualDiscount / 100)),
        },
      });
    } else {
      const defaultUsd = 99;
      const defaultHtg = 12900;
      setFormData({
        id: `PLAN_${Date.now().toString(36).toUpperCase()}`,
        code: `CUSTOM_${Date.now().toString(36).toUpperCase().slice(-4)}`,
        name: "Nouveau Forfait Personnalisé",
        price: defaultUsd,
        currency: "USD",
        priceUsd: defaultUsd,
        priceHtg: defaultHtg,
        extraUserPriceUsd: 4,
        extraUserPriceHtg: 520,
        billingCycle: "MONTHLY",
        userLimit: 30,
        maxBranches: 2,
        maxTransactions: 5000,
        maxStorageMB: 2000,
        description:
          "Forfait entreprise adaptable avec modules dynamiques et paiements multi-devises.",
        featuresEnabled: ["attendance", "payroll", "hr", "accounting"],
        status: "ACTIVE",
        isPublished: true,
        changePolicy: "IMMEDIATE",
        version: 1,
        trialDays: 14,
        pricing: {
          monthlyUsd: defaultUsd,
          monthlyHtg: defaultHtg,
          quarterlyDiscountPct: 5,
          annualDiscountPct: 15,
          quarterlyUsd: Math.round(defaultUsd * 3 * 0.95 * 100) / 100,
          quarterlyHtg: Math.round(defaultHtg * 3 * 0.95),
          annualUsd: Math.round(defaultUsd * 12 * 0.85 * 100) / 100,
          annualHtg: Math.round(defaultHtg * 12 * 0.85),
        },
        supportedGateways: ["stripe", "moncash", "natcash", "bank_transfer"],
        stripePriceId: "price_custom_usd_99",
        moncashServiceId: "MC_CUSTOM_12900HTG",
        natcashServiceId: "NC_CUSTOM_12900HTG",
      });
    }
  }, [plan, isOpen]);

  if (!isOpen) return null;

  const updatePricingFromMonthly = (
    monthlyUsd: number,
    monthlyHtg: number,
    quarterlyDiscountPct: number,
    annualDiscountPct: number
  ): PlanPricingConfig => ({
    monthlyUsd,
    monthlyHtg,
    quarterlyDiscountPct,
    annualDiscountPct,
    quarterlyUsd:
      Math.round(monthlyUsd * 3 * (1 - quarterlyDiscountPct / 100) * 100) /
      100,
    quarterlyHtg: Math.round(
      monthlyHtg * 3 * (1 - quarterlyDiscountPct / 100)
    ),
    annualUsd:
      Math.round(monthlyUsd * 12 * (1 - annualDiscountPct / 100) * 100) /
      100,
    annualHtg: Math.round(monthlyHtg * 12 * (1 - annualDiscountPct / 100)),
  });

  const handleGatewayToggle = (gateway: PaymentGatewayType) => {
    const current = formData.supportedGateways || [];
    if (current.includes(gateway)) {
      setFormData({
        ...formData,
        supportedGateways: current.filter((g) => g !== gateway),
      });
    } else {
      setFormData({ ...formData, supportedGateways: [...current, gateway] });
    }
  };

  const handleFeatureToggle = (featureId: string) => {
    const current = normalizeSaasModuleList(formData.featuresEnabled || []);
    if (current.includes(featureId as any)) {
      setFormData({
        ...formData,
        featuresEnabled: current.filter((f) => f !== featureId),
      });
    } else {
      setFormData({ ...formData, featuresEnabled: [...current, featureId] });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.name || !formData.userLimit || formData.userLimit < 1) {
      toast.error(
        "Veuillez renseigner le nom du forfait et une limite valide de collaborateurs."
      );
      return;
    }

    const cleanId = (formData.id || formData.code || "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, "_");
    if (!cleanId) {
      toast.error("Code unique du forfait invalide.");
      return;
    }

    const normalizedFeatures = normalizeSaasModuleList(
      formData.featuresEnabled || []
    );
    const quotas: PlanQuotas = {
      maxEmployees: Number(formData.userLimit) || 10,
      maxBranches: Number(formData.maxBranches) || 1,
      maxMonthlyTransactions: Number(formData.maxTransactions) || 1000,
      storageMb: Number(formData.maxStorageMB) || 1000,
    };

    const status = (formData.status || "ACTIVE") as
      | "ACTIVE"
      | "INACTIVE"
      | "ARCHIVED";
    const isPublished = status === "ACTIVE" ? formData.isPublished !== false : false;

    const payload: SubscriptionPlanDocument = {
      ...(formData as SubscriptionPlanDocument),
      id: cleanId,
      code: (formData.code || cleanId).trim().toUpperCase(),
      price: Number(formData.priceUsd ?? formData.price ?? 0),
      priceUsd: Number(formData.priceUsd ?? formData.price ?? 0),
      priceHtg: Number(formData.priceHtg ?? 0),
      userLimit: quotas.maxEmployees,
      maxBranches: quotas.maxBranches,
      maxTransactions: quotas.maxMonthlyTransactions,
      maxStorageMB: quotas.storageMb,
      quotas,
      featuresEnabled: normalizedFeatures,
      status,
      isPublished,
      changePolicy: (formData.changePolicy || "IMMEDIATE") as PlanChangePolicy,
      pricing: formData.pricing,
    };

    try {
      setIsSaving(true);
      await onSave(payload);
      toast.success(
        `Forfait ${payload.name} enregistré (${normalizedFeatures.length}/${ALL_SAAS_MODULE_IDS.length} modules, ${quotas.maxEmployees} collaborateurs).`
      );
      onClose();
    } catch (err: any) {
      console.error("Save plan error:", err);
      toast.error(
        "Erreur lors de la sauvegarde du forfait : " +
          (err?.message || "Inconnu")
      );
    } finally {
      setIsSaving(false);
    }
  };

  const selectedCount = normalizeSaasModuleList(
    formData.featuresEnabled || []
  ).length;
  const qDiscount = formData.pricing?.quarterlyDiscountPct ?? 5;
  const aDiscount = formData.pricing?.annualDiscountPct ?? 15;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in"
      id="plan-editor-modal"
    >
      <div className="bg-slate-900 border border-slate-800 w-full max-w-3xl rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Modal Header */}
        <div className="px-6 py-4 border-b border-slate-800 flex justify-between items-center bg-slate-900/80">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">
              <Zap className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-100 flex items-center gap-2">
                <span>
                  {plan
                    ? `Modifier le Forfait : ${plan.name}`
                    : "Créer un Nouveau Forfait SaaS"}
                </span>
                {plan?.version && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-cyan-300 border border-slate-700">
                    v{plan.version}
                  </span>
                )}
              </h3>
              <p className="text-xs text-slate-400">
                Gouvernance commerciale dynamique : modules ({selectedCount}/
                {ALL_SAAS_MODULE_IDS.length}), quotas, cycles multi-devises et
                politique de déploiement.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Sub-tabs Navigation */}
        <div className="px-6 py-2.5 bg-slate-950/60 border-b border-slate-800 flex gap-2 overflow-x-auto">
          {[
            { id: "general", label: "1. Capacité & Gouvernance", icon: Users },
            {
              id: "pricing",
              label: "2. Tarifs & Cycles",
              icon: DollarSign,
            },
            {
              id: "gateways",
              label: "3. Passerelles",
              icon: CreditCard,
            },
            {
              id: "features",
              label: `4. Modules (${selectedCount}/${ALL_SAAS_MODULE_IDS.length}) & Quotas`,
              icon: Sparkles,
            },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeSubTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveSubTab(tab.id as any)}
                className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 transition shrink-0 ${
                  active
                    ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/40"
                    : "text-slate-400 hover:text-slate-200 hover:bg-slate-800/40"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Modal Form Body */}
        <form
          onSubmit={handleSubmit}
          className="flex-1 flex flex-col min-h-0 overflow-hidden"
        >
          <div className="flex-1 overflow-y-auto p-6 space-y-5">
            {/* TAB 1: GENERAL & GOVERNANCE */}
            {activeSubTab === "general" && (
              <div className="space-y-4">
                <div className="p-4 bg-cyan-950/30 border border-cyan-500/20 rounded-xl flex gap-3">
                  <AlertCircle className="w-5 h-5 text-cyan-400 shrink-0 mt-0.5" />
                  <div className="text-xs text-slate-300 space-y-1">
                    <span className="font-bold text-cyan-300 block">
                      Source de Vérité Commerciale Dynamique :
                    </span>
                    Toute modification enregistrée ici met à jour le catalogue
                    Firestore, la grille tarifaire publique et les droits
                    effectifs côté client et backend sans modifier le code source.
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-mono font-bold text-slate-300 mb-1.5">
                      Code Unique du Forfait (ID)
                    </label>
                    <input
                      type="text"
                      required
                      disabled={!!plan}
                      value={formData.code || formData.id || ""}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          code: e.target.value.toUpperCase(),
                          id: e.target.value.toUpperCase(),
                        })
                      }
                      className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs font-mono text-slate-200 focus:outline-none focus:border-cyan-500 disabled:opacity-50"
                      placeholder="EX: PRO_30, ENTERPRISE"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-mono font-bold text-slate-300 mb-1.5">
                      Nom Commercial du Forfait
                    </label>
                    <input
                      type="text"
                      required
                      value={formData.name || ""}
                      onChange={(e) =>
                        setFormData({ ...formData, name: e.target.value })
                      }
                      className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs font-sans font-bold text-slate-200 focus:outline-none focus:border-cyan-500"
                      placeholder="Ex: Starter 30 Collaborateurs"
                    />
                  </div>
                </div>

                {/* Dynamic User Limit */}
                <div className="p-4 bg-slate-950/80 border border-cyan-500/30 rounded-xl space-y-3">
                  <div className="flex justify-between items-center">
                    <label className="text-xs font-mono font-bold text-cyan-400 flex items-center gap-1.5">
                      <Users className="w-4 h-4" /> Limite de Collaborateurs
                      Actifs
                    </label>
                    <span className="text-xs font-mono font-bold text-emerald-400 bg-emerald-950/60 border border-emerald-500/30 px-2 py-0.5 rounded">
                      {formData.userLimit || 10} Collaborateurs inclus
                    </span>
                  </div>
                  <input
                    type="number"
                    min="1"
                    max="100000"
                    required
                    value={formData.userLimit ?? 10}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        userLimit: parseInt(e.target.value, 10) || 10,
                      })
                    }
                    className="w-full px-3.5 py-2 bg-slate-900 border border-slate-800 rounded-xl text-sm font-mono font-bold text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                  <div className="flex flex-wrap gap-2 pt-1">
                    <span className="text-[11px] font-mono text-slate-400 py-1">
                      Préréglages :
                    </span>
                    {[10, 20, 30, 50, 100, 250, 500, 1000].map((count) => (
                      <button
                        key={count}
                        type="button"
                        onClick={() =>
                          setFormData({ ...formData, userLimit: count })
                        }
                        className={`px-2.5 py-1 text-xs font-mono rounded-lg border transition ${
                          formData.userLimit === count
                            ? "bg-cyan-500 text-slate-950 font-bold border-cyan-400 shadow-sm"
                            : "bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200"
                        }`}
                      >
                        {count}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-mono font-bold text-slate-300 mb-1.5">
                    Description Commerciale
                  </label>
                  <textarea
                    rows={2}
                    value={formData.description || ""}
                    onChange={(e) =>
                      setFormData({ ...formData, description: e.target.value })
                    }
                    className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-300 focus:outline-none focus:border-cyan-500"
                  />
                </div>

                {/* Change Policy & Publication Governance */}
                <div className="p-4 bg-slate-950/70 border border-indigo-500/25 rounded-xl space-y-3">
                  <div className="flex items-center gap-2 text-xs font-mono font-bold text-indigo-300">
                    <ShieldCheck className="w-4 h-4" /> Politique de Propagation
                    & Visibilité
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-mono text-slate-400 mb-1">
                        Politique d'application aux abonnés existants
                      </label>
                      <select
                        value={formData.changePolicy || "IMMEDIATE"}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            changePolicy: e.target.value as PlanChangePolicy,
                          })
                        }
                        className="w-full px-3 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs font-mono text-slate-200"
                      >
                        <option value="IMMEDIATE">
                          IMMEDIATE — Appliquer immédiatement aux abonnés actifs
                        </option>
                        <option value="NEXT_RENEWAL">
                          NEXT_RENEWAL — Préserver le contrat actuel jusqu'au
                          renouvellement
                        </option>
                      </select>
                      <p className="text-[10px] text-slate-400 mt-1">
                        {formData.changePolicy === "NEXT_RENEWAL"
                          ? "Les abonnés actuels gardent leur snapshot contractuel jusqu'au prochain cycle ; les nouveaux clients reçoivent la nouvelle version."
                          : "Les changements de modules et quotas prennent effet immédiatement sur les sessions clientes."}
                      </p>
                    </div>

                    <div className="space-y-2.5">
                      <div>
                        <label className="block text-[11px] font-mono text-slate-400 mb-1">
                          Statut du Forfait
                        </label>
                        <select
                          value={formData.status || "ACTIVE"}
                          onChange={(e) => {
                            const nextStatus = e.target.value as
                              | "ACTIVE"
                              | "INACTIVE"
                              | "ARCHIVED";
                            setFormData({
                              ...formData,
                              status: nextStatus,
                              isPublished:
                                nextStatus === "ACTIVE"
                                  ? formData.isPublished !== false
                                  : false,
                            });
                          }}
                          className="w-full px-3 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs font-mono text-slate-200"
                        >
                          <option value="ACTIVE">
                            ACTIVE (Disponible aux clients)
                          </option>
                          <option value="INACTIVE">
                            INACTIVE (Masqué temporairement)
                          </option>
                          <option value="ARCHIVED">
                            ARCHIVED (Archivé — abonnés existants préservés)
                          </option>
                        </select>
                      </div>

                      <label className="flex items-center gap-2 cursor-pointer text-xs font-mono text-slate-300">
                        <input
                          type="checkbox"
                          disabled={formData.status !== "ACTIVE"}
                          checked={
                            formData.status === "ACTIVE" &&
                            formData.isPublished !== false
                          }
                          onChange={(e) =>
                            setFormData({
                              ...formData,
                              isPublished: e.target.checked,
                            })
                          }
                          className="w-4 h-4 rounded text-cyan-500 bg-slate-950 border-slate-800"
                        />
                        <Globe className="w-3.5 h-3.5 text-cyan-400" />
                        <span>Publié dans la grille tarifaire publique</span>
                      </label>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-mono font-bold text-slate-300 mb-1.5">
                      Badge de Mise en Avant
                    </label>
                    <input
                      type="text"
                      value={formData.badgeText || ""}
                      onChange={(e) =>
                        setFormData({ ...formData, badgeText: e.target.value })
                      }
                      className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs font-sans text-slate-200"
                      placeholder="Ex: Recommandé, Populaire, Enterprise"
                    />
                  </div>

                  <div className="flex items-center pt-5">
                    <label className="flex items-center gap-2 cursor-pointer text-xs font-mono text-slate-300">
                      <input
                        type="checkbox"
                        checked={!!formData.isPopular}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            isPopular: e.target.checked,
                          })
                        }
                        className="w-4 h-4 rounded text-cyan-500 bg-slate-950 border-slate-800"
                      />
                      <span>Mettre en avant comme "Populaire"</span>
                    </label>
                  </div>
                </div>
              </div>
            )}

            {/* TAB 2: PRICING MULTI-CURRENCY & CYCLES */}
            {activeSubTab === "pricing" && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="p-4 bg-slate-950/80 border border-slate-800 rounded-xl space-y-2">
                    <label className="text-xs font-mono font-bold text-cyan-400 flex items-center gap-1.5">
                      <DollarSign className="w-4 h-4" /> Prix Mensuel (USD)
                    </label>
                    <div className="relative">
                      <span className="absolute left-3 top-2 text-slate-500 text-xs font-mono">
                        $
                      </span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        required
                        value={formData.priceUsd ?? formData.price ?? 0}
                        onChange={(e) => {
                          const usd = parseFloat(e.target.value) || 0;
                          const htg = Math.round(usd * 131);
                          setFormData({
                            ...formData,
                            priceUsd: usd,
                            price: usd,
                            priceHtg: htg,
                            pricing: updatePricingFromMonthly(
                              usd,
                              htg,
                              qDiscount,
                              aDiscount
                            ),
                          });
                        }}
                        className="w-full pl-8 pr-4 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs font-mono font-bold text-slate-100 focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                  </div>

                  <div className="p-4 bg-slate-950/80 border border-slate-800 rounded-xl space-y-2">
                    <label className="text-xs font-mono font-bold text-emerald-400 flex items-center gap-1.5">
                      <Landmark className="w-4 h-4" /> Prix Mensuel (HTG)
                    </label>
                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        step="1"
                        required
                        value={formData.priceHtg ?? 0}
                        onChange={(e) => {
                          const htg = parseFloat(e.target.value) || 0;
                          const usd = formData.priceUsd ?? formData.price ?? 0;
                          setFormData({
                            ...formData,
                            priceHtg: htg,
                            pricing: updatePricingFromMonthly(
                              usd,
                              htg,
                              qDiscount,
                              aDiscount
                            ),
                          });
                        }}
                        className="w-full pl-4 pr-12 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs font-mono font-bold text-emerald-400 focus:outline-none focus:border-emerald-500"
                      />
                      <span className="absolute right-3 top-2 text-slate-500 text-xs font-mono">
                        HTG
                      </span>
                    </div>
                  </div>
                </div>

                {/* Multi-cycle discounts */}
                <div className="p-4 bg-slate-950/70 border border-slate-800 rounded-xl space-y-3">
                  <h4 className="text-xs font-bold font-mono text-slate-200 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-cyan-400" /> Remises par
                    Cycle de Facturation (Trimestriel & Annuel)
                  </h4>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label className="block text-[11px] font-mono text-slate-400">
                        Remise Trimestrielle (%)
                      </label>
                      <input
                        type="number"
                        min="0"
                        max="80"
                        value={qDiscount}
                        onChange={(e) => {
                          const pct = Math.max(
                            0,
                            Math.min(80, parseFloat(e.target.value) || 0)
                          );
                          setFormData({
                            ...formData,
                            pricing: updatePricingFromMonthly(
                              formData.priceUsd ?? 0,
                              formData.priceHtg ?? 0,
                              pct,
                              aDiscount
                            ),
                          });
                        }}
                        className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                      />
                      <p className="text-[10px] font-mono text-cyan-400">
                        Aperçu : ${formData.pricing?.quarterlyUsd ?? 0} USD /{" "}
                        {(formData.pricing?.quarterlyHtg ?? 0).toLocaleString()}{" "}
                        HTG par trimestre
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <label className="block text-[11px] font-mono text-slate-400">
                        Remise Annuelle (%)
                      </label>
                      <input
                        type="number"
                        min="0"
                        max="80"
                        value={aDiscount}
                        onChange={(e) => {
                          const pct = Math.max(
                            0,
                            Math.min(80, parseFloat(e.target.value) || 0)
                          );
                          setFormData({
                            ...formData,
                            pricing: updatePricingFromMonthly(
                              formData.priceUsd ?? 0,
                              formData.priceHtg ?? 0,
                              qDiscount,
                              pct
                            ),
                          });
                        }}
                        className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                      />
                      <p className="text-[10px] font-mono text-emerald-400">
                        Aperçu : ${formData.pricing?.annualUsd ?? 0} USD /{" "}
                        {(formData.pricing?.annualHtg ?? 0).toLocaleString()}{" "}
                        HTG par an
                      </p>
                    </div>
                  </div>
                </div>

                {/* Extra Seat Addon Pricing */}
                <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-3">
                  <h4 className="text-xs font-bold font-mono text-slate-200 flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5 text-cyan-400" /> Tarif par
                    Collaborateur Additionnel
                  </h4>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-[11px] font-mono text-slate-400 mb-1">
                        Extra Seat (USD / mois)
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.1"
                        value={formData.extraUserPriceUsd ?? 5}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            extraUserPriceUsd: parseFloat(e.target.value) || 0,
                          })
                        }
                        className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-mono text-slate-400 mb-1">
                        Extra Seat (HTG / mois)
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        value={formData.extraUserPriceHtg ?? 650}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            extraUserPriceHtg: parseFloat(e.target.value) || 0,
                          })
                        }
                        className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-emerald-400"
                      />
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-mono font-bold text-slate-300 mb-1.5">
                      Cycle par Défaut
                    </label>
                    <select
                      value={formData.billingCycle || "MONTHLY"}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          billingCycle: e.target.value as any,
                        })
                      }
                      className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs font-mono text-slate-200"
                    >
                      <option value="MONTHLY">Mensuel</option>
                      <option value="QUARTERLY">Trimestriel</option>
                      <option value="ANNUAL">Annuel</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-mono font-bold text-slate-300 mb-1.5">
                      Période d'Essai Gratuit (Jours)
                    </label>
                    <input
                      type="number"
                      min="0"
                      value={formData.trialDays ?? 0}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          trialDays: parseInt(e.target.value, 10) || 0,
                        })
                      }
                      className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs font-mono text-slate-200"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* TAB 3: PAYMENT GATEWAYS */}
            {activeSubTab === "gateways" && (
              <div className="space-y-4">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {[
                    {
                      id: "stripe",
                      label: "Stripe",
                      icon: CreditCard,
                      color: "text-indigo-400",
                    },
                    {
                      id: "moncash",
                      label: "MonCash",
                      icon: Smartphone,
                      color: "text-rose-400",
                    },
                    {
                      id: "natcash",
                      label: "Natcash",
                      icon: Smartphone,
                      color: "text-cyan-400",
                    },
                    {
                      id: "bank_transfer",
                      label: "Virement",
                      icon: Landmark,
                      color: "text-amber-400",
                    },
                  ].map((gw) => {
                    const isChecked = (
                      formData.supportedGateways || []
                    ).includes(gw.id as any);
                    return (
                      <div
                        key={gw.id}
                        onClick={() => handleGatewayToggle(gw.id as any)}
                        className={`p-3 rounded-xl border cursor-pointer transition flex items-center gap-2.5 ${
                          isChecked
                            ? "bg-slate-900 border-cyan-500/50 shadow-sm"
                            : "bg-slate-950 border-slate-800 opacity-60 hover:opacity-100"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => {}}
                          className="w-4 h-4 rounded text-cyan-500 bg-slate-950 border-slate-800"
                        />
                        <div>
                          <span
                            className={`text-xs font-bold font-mono block ${gw.color}`}
                          >
                            {gw.label}
                          </span>
                          <span className="text-[10px] text-slate-400 font-mono">
                            {isChecked ? "Activé" : "Inactif"}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 p-4 bg-slate-950/80 border border-indigo-500/20 rounded-xl">
                  <div>
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      Stripe Price ID
                    </label>
                    <input
                      type="text"
                      value={formData.stripePriceId || ""}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          stripePriceId: e.target.value,
                        })
                      }
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      MonCash Service ID
                    </label>
                    <input
                      type="text"
                      value={formData.moncashServiceId || ""}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          moncashServiceId: e.target.value,
                        })
                      }
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      Natcash Service ID
                    </label>
                    <input
                      type="text"
                      value={formData.natcashServiceId || ""}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          natcashServiceId: e.target.value,
                        })
                      }
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      Stripe Product ID
                    </label>
                    <input
                      type="text"
                      value={formData.stripeProductId || ""}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          stripeProductId: e.target.value,
                        })
                      }
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* TAB 4: MODULES & QUOTAS */}
            {activeSubTab === "features" && (
              <div className="space-y-4">
                {/* Quotas */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl">
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      Succursales Max
                    </label>
                    <input
                      type="number"
                      min="1"
                      value={formData.maxBranches ?? 1}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          maxBranches: parseInt(e.target.value, 10) || 1,
                        })
                      }
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl">
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      Transactions Max / mois
                    </label>
                    <input
                      type="number"
                      min="100"
                      value={formData.maxTransactions ?? 1000}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          maxTransactions: parseInt(e.target.value, 10) || 1000,
                        })
                      }
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                  <div className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl">
                    <label className="block text-[11px] font-mono text-slate-400 mb-1">
                      Stockage Pièces (MB)
                    </label>
                    <input
                      type="number"
                      min="100"
                      value={formData.maxStorageMB ?? 1000}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          maxStorageMB: parseInt(e.target.value, 10) || 1000,
                        })
                      }
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs font-mono text-slate-200"
                    />
                  </div>
                </div>

                {/* Modules Matrix (Canonical SaaS Modules) */}
                <div>
                  <div className="flex flex-wrap justify-between items-center gap-2 mb-2.5">
                    <h4 className="text-xs font-bold font-mono text-slate-200">
                      Modules Inclus ({selectedCount} /{" "}
                      {ALL_SAAS_MODULE_IDS.length}) :
                    </h4>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setFormData({
                            ...formData,
                            featuresEnabled: [...ALL_SAAS_MODULE_IDS],
                          })
                        }
                        className="px-2.5 py-1 text-[10px] font-mono font-bold rounded-lg bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 hover:bg-cyan-500/25 transition"
                      >
                        Tout activer
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setFormData({
                            ...formData,
                            featuresEnabled: ["attendance", "payroll", "hr"],
                          })
                        }
                        className="px-2.5 py-1 text-[10px] font-mono font-bold rounded-lg bg-slate-800 text-slate-300 border border-slate-700 hover:bg-slate-700 transition"
                      >
                        Socle uniquement
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    {SAAS_MODULES.map((mod) => {
                      const isChecked = normalizeSaasModuleList(
                        formData.featuresEnabled || []
                      ).includes(mod.id);
                      return (
                        <div
                          key={mod.id}
                          onClick={() => handleFeatureToggle(mod.id)}
                          data-testid={`plan-module-toggle-${mod.id}`}
                          className={`p-3 rounded-xl border cursor-pointer transition flex items-start justify-between gap-2 ${
                            isChecked
                              ? "bg-slate-900 border-cyan-500/40 text-slate-100"
                              : "bg-slate-950/60 border-slate-800 text-slate-500 hover:text-slate-300"
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-sans font-bold truncate">
                                {mod.label}
                              </span>
                              <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                                {CATEGORY_LABELS[mod.category] || mod.category}
                              </span>
                            </div>
                            <span className="text-[10px] text-slate-400 block mt-0.5 line-clamp-1">
                              {mod.description}
                            </span>
                          </div>
                          <div
                            className={`w-4 h-4 mt-0.5 rounded flex items-center justify-center border shrink-0 ${
                              isChecked
                                ? "bg-cyan-500 border-cyan-400 text-slate-950"
                                : "border-slate-700"
                            }`}
                          >
                            {isChecked && (
                              <Check className="w-3 h-3 stroke-[3]" />
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Modal Footer Buttons */}
          <div className="p-6 bg-slate-900 border-t border-slate-800 flex justify-between items-center shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-mono transition"
            >
              Annuler
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="px-5 py-2 bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold rounded-xl text-xs font-mono transition shadow-lg shadow-cyan-500/20 flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              <Check className="w-4 h-4" />
              {isSaving
                ? "Sauvegarde en cours..."
                : "Enregistrer les Modifications"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
