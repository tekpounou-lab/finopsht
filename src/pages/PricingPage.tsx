import React, { useEffect, useState } from "react";
import {
  Check,
  X,
  Sparkles,
  ArrowRight,
  ShieldCheck,
  Mail,
  Users,
  Building2,
  Database,
  Activity,
  RefreshCw,
} from "lucide-react";
import { motion } from "motion/react";
import { useAnalytics } from "../lib/analyticsHooks";
import {
  MarketingLanguage,
  marketingTranslations,
} from "../lib/marketingTranslations";
import {
  BillingCycleType,
  DEFAULT_SUBSCRIPTION_PLANS,
  SubscriptionPlanDocument,
} from "../constants/subscriptionPlans";
import { SubscriptionPlanRepository } from "../repositories/SubscriptionPlanRepository";
import {
  SAAS_MODULES,
  normalizeSaasModuleList,
} from "../constants/saasModules";
import { computePlanCyclePrice } from "../services/billing/SaaSEntitlementEngine";

interface PricingPageProps {
  language: MarketingLanguage;
  onSelectPlan: (plan: any) => void;
  onNavigateToContact: () => void;
}

const INITIAL_PUBLISHED_FALLBACK = DEFAULT_SUBSCRIPTION_PLANS.filter(
  (p) => p.status === "ACTIVE" && p.isPublished !== false && p.id !== "TRIAL"
);

export default function PricingPage({
  language,
  onSelectPlan,
  onNavigateToContact,
}: PricingPageProps) {
  const t = marketingTranslations[language];
  const { trackPricing, trackCta } = useAnalytics();

  const [currency, setCurrency] = useState<"HTG" | "USD">("USD");
  const [billingCycle, setBillingCycle] =
    useState<BillingCycleType>("MONTHLY");
  const [plans, setPlans] = useState<SubscriptionPlanDocument[]>(
    INITIAL_PUBLISHED_FALLBACK
  );
  const [loading, setLoading] = useState<boolean>(true);
  const [selectedPlanId, setSelectedPlanId] = useState<string>("PROFESSIONAL");

  useEffect(() => {
    let active = true;
    const loadCatalog = async () => {
      try {
        setLoading(true);
        const livePublished =
          await SubscriptionPlanRepository.getPublishedPlans();
        if (!active) return;
        const filtered = livePublished.filter(
          (p) =>
            p.status === "ACTIVE" &&
            p.isPublished !== false &&
            p.id.toUpperCase() !== "TRIAL"
        );
        if (filtered.length > 0) {
          setPlans(filtered);
          const popular = filtered.find((p) => p.isPopular) || filtered[0];
          if (popular) setSelectedPlanId(popular.id);
        }
      } catch (err) {
        console.warn("[PricingPage] Fallback to canonical defaults:", err);
      } finally {
        if (active) setLoading(false);
      }
    };
    loadCatalog();
    return () => {
      active = false;
    };
  }, []);

  const handleSelectPlan = (plan: SubscriptionPlanDocument) => {
    setSelectedPlanId(plan.id);
    const quote = computePlanCyclePrice(plan, billingCycle, currency);
    trackPricing(plan.id.toLowerCase(), currency, quote.totalAmount);
    onSelectPlan(plan.id.toLowerCase());
  };

  const cycleUnitLabel =
    billingCycle === "ANNUAL"
      ? "/ an"
      : billingCycle === "QUARTERLY"
        ? "/ trim."
        : t.pricing.monthly || "/ mois";

  return (
    <div
      className="relative py-12 px-6 overflow-hidden md:px-12 bg-slate-950"
      id="finops-saas-pricing-screen"
    >
      {/* Background Radial Glow */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[600px] h-[350px] bg-cyan-500/5 rounded-full blur-[110px] pointer-events-none -z-10 animate-pulse" />

      <div className="max-w-7xl mx-auto flex flex-col items-center">
        {/* Header Block */}
        <div className="text-center max-w-2xl mb-10">
          <span className="px-3 py-1 bg-cyan-500/10 border border-cyan-400/20 text-cyan-400 text-xs font-mono font-bold rounded-full uppercase tracking-widest inline-flex items-center gap-1.5 mb-3">
            <Sparkles className="w-3.5 h-3.5" /> FINOPS ERP — Grille Tarifaire
            Dynamique
          </span>
          <h2 className="text-3xl md:text-4xl font-extrabold tracking-tight text-slate-100 font-sans leading-tight">
            {t.pricing.title}
          </h2>
          <p className="text-slate-400 text-sm mt-3 leading-relaxed">
            {t.pricing.subtitle}
          </p>
        </div>

        {/* Currency + Billing Cycle Switchers */}
        <div className="flex flex-wrap items-center justify-center gap-4 mb-10">
          <div
            className="flex bg-slate-900/80 border border-slate-800/80 p-1 rounded-xl shadow-lg"
            id="currency-pricing-switcher"
          >
            <button
              type="button"
              onClick={() => {
                setCurrency("USD");
                trackCta("currency_switch_usd", "pricing_page");
              }}
              className={`px-4 py-1.5 rounded-lg text-xs font-mono font-bold transition-all cursor-pointer ${
                currency === "USD"
                  ? "bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/20"
                  : "text-slate-400 hover:text-slate-100"
              }`}
            >
              USD ($)
            </button>
            <button
              type="button"
              onClick={() => {
                setCurrency("HTG");
                trackCta("currency_switch_htg", "pricing_page");
              }}
              className={`px-4 py-1.5 rounded-lg text-xs font-mono font-bold transition-all cursor-pointer ${
                currency === "HTG"
                  ? "bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/20"
                  : "text-slate-400 hover:text-slate-100"
              }`}
            >
              HTG (Gourdes)
            </button>
          </div>

          <div
            className="flex bg-slate-900/80 border border-slate-800/80 p-1 rounded-xl shadow-lg"
            id="cycle-pricing-switcher"
          >
            {(
              [
                { id: "MONTHLY", label: "Mensuel" },
                { id: "QUARTERLY", label: "Trimestriel" },
                { id: "ANNUAL", label: "Annuel (-15%)" },
              ] as const
            ).map((cyc) => (
              <button
                key={cyc.id}
                type="button"
                onClick={() => setBillingCycle(cyc.id)}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-mono font-bold transition-all cursor-pointer ${
                  billingCycle === cyc.id
                    ? "bg-indigo-500 text-white shadow-md"
                    : "text-slate-400 hover:text-slate-100"
                }`}
              >
                {cyc.label}
              </button>
            ))}
          </div>
        </div>

        {loading && (
          <div className="mb-6 flex items-center gap-2 text-xs font-mono text-slate-400">
            <RefreshCw className="w-3.5 h-3.5 animate-spin text-cyan-400" />
            Synchronisation des forfaits publiés...
          </div>
        )}

        {/* Dynamic Plans Grid */}
        <div
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 w-full items-stretch mb-16"
          id="pricing-plans-grid"
        >
          {plans.map((plan) => {
            const isSelected = selectedPlanId === plan.id;
            const quote = computePlanCyclePrice(plan, billingCycle, currency);
            const includedModules = new Set(
              normalizeSaasModuleList(plan.featuresEnabled || [])
            );
            const maxEmployees = plan.quotas?.maxEmployees ?? plan.userLimit ?? 10;
            const maxBranches =
              plan.quotas?.maxBranches ?? plan.maxBranches ?? 1;
            const maxTransactions =
              plan.quotas?.maxMonthlyTransactions ??
              plan.maxTransactions ??
              1000;
            const storageMb =
              plan.quotas?.storageMb ?? plan.maxStorageMB ?? 1000;
            const isCustomEnterprise =
              plan.id.toUpperCase() === "CUSTOM" ||
              plan.id.toUpperCase() === "ENTERPRISE";

            return (
              <motion.div
                key={plan.id}
                whileHover={{ y: -4 }}
                onClick={() => setSelectedPlanId(plan.id)}
                data-testid={`pricing-plan-card-${plan.id}`}
                className={`flex flex-col rounded-2xl p-6 backdrop-blur-md transition-all duration-300 relative border ${
                  plan.isPopular || isSelected
                    ? "bg-slate-900/80 border-cyan-400/70 shadow-xl shadow-cyan-500/10"
                    : "bg-slate-900/35 border-slate-800/80 hover:border-slate-700"
                }`}
              >
                {(plan.isPopular || plan.badgeText) && (
                  <div className="absolute -top-3 left-1/2 -translate-x-1/2 px-3 py-0.5 bg-gradient-to-r from-cyan-500 to-blue-500 text-slate-950 text-[10px] font-extrabold uppercase tracking-widest rounded-full shadow-md whitespace-nowrap">
                    {plan.badgeText || "Populaire"}
                  </div>
                )}

                <div className="mb-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-lg font-bold text-slate-100">
                      {plan.name}
                    </h3>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-950 text-cyan-400 border border-slate-800">
                      {includedModules.size}/{SAAS_MODULES.length}
                    </span>
                  </div>
                  <p className="text-slate-400 text-xs mt-1.5 leading-relaxed min-h-[36px]">
                    {plan.description}
                  </p>

                  {/* Dynamic Price */}
                  <div className="mt-4">
                    <div className="flex items-baseline gap-1.5">
                      <span className="text-3xl font-extrabold text-cyan-400 font-mono">
                        {currency === "USD"
                          ? `$${quote.totalAmount.toLocaleString()}`
                          : `${quote.totalAmount.toLocaleString()} HTG`}
                      </span>
                      <span className="text-slate-400 text-xs font-mono">
                        {cycleUnitLabel}
                      </span>
                    </div>
                    {quote.discountPct > 0 && (
                      <span className="inline-block mt-1 text-[10px] font-mono font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded">
                        Économie {quote.discountPct}% ·{" "}
                        {currency === "USD"
                          ? `$${quote.monthlyEquivalent}/mois`
                          : `${quote.monthlyEquivalent.toLocaleString()} HTG/mois`}
                      </span>
                    )}
                    {plan.trialDays && plan.trialDays > 0 ? (
                      <p className="text-[10px] font-mono text-slate-400 mt-1">
                        Essai gratuit {plan.trialDays} jours inclus
                      </p>
                    ) : null}
                  </div>
                </div>

                {/* Quotas Summary */}
                <div className="grid grid-cols-2 gap-2 p-3 rounded-xl bg-slate-950/70 border border-slate-800/80 text-[10px] font-mono text-slate-300 mb-4">
                  <div className="flex items-center gap-1.5">
                    <Users className="w-3 h-3 text-cyan-400 shrink-0" />
                    <span>{maxEmployees.toLocaleString()} collabs</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Building2 className="w-3 h-3 text-cyan-400 shrink-0" />
                    <span>{maxBranches} succ.</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Activity className="w-3 h-3 text-cyan-400 shrink-0" />
                    <span>{maxTransactions.toLocaleString()} tx/m</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Database className="w-3 h-3 text-cyan-400 shrink-0" />
                    <span>
                      {storageMb >= 1024
                        ? `${Math.round(storageMb / 1024)} GB`
                        : `${storageMb} MB`}
                    </span>
                  </div>
                </div>

                {/* Dynamic Included & Non-Included Modules */}
                <div className="flex-1 space-y-2">
                  <p className="text-[10px] font-mono uppercase tracking-wider text-slate-500 font-bold">
                    Modules inclus & exclus
                  </p>
                  <ul className="space-y-1.5">
                    {SAAS_MODULES.map((mod) => {
                      const isIncluded = includedModules.has(mod.id);
                      return (
                        <li
                          key={mod.id}
                          className={`flex items-center gap-2 text-xs ${
                            isIncluded
                              ? "text-slate-200 font-medium"
                              : "text-slate-600 line-through"
                          }`}
                        >
                          {isIncluded ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          ) : (
                            <X className="w-3.5 h-3.5 text-slate-700 shrink-0" />
                          )}
                          <span className="truncate">{mod.shortLabel}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>

                {/* CTA Button */}
                {isCustomEnterprise && plan.id.toUpperCase() === "CUSTOM" ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      trackCta("contact_sales_pricing", "pricing_page");
                      onNavigateToContact();
                    }}
                    className="mt-6 w-full py-2.5 px-4 rounded-xl text-xs font-bold transition cursor-pointer bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center justify-center gap-1.5"
                  >
                    <Mail className="w-3.5 h-3.5" /> {t.pricing.ctaContact}
                  </button>
                ) : (
                  <button
                    type="button"
                    id={`btn-select-plan-${plan.id.toLowerCase()}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectPlan(plan);
                    }}
                    className={`mt-6 w-full py-2.5 px-4 rounded-xl text-xs font-bold transition cursor-pointer flex items-center justify-center gap-1.5 ${
                      plan.isPopular
                        ? "bg-cyan-500 text-slate-950 hover:bg-cyan-400 shadow-lg shadow-cyan-500/15"
                        : "bg-slate-900 hover:bg-slate-800 text-cyan-400 border border-cyan-500/25 hover:border-cyan-500/50"
                    }`}
                  >
                    <span>{t.pricing.ctaStart}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )}
              </motion.div>
            );
          })}
        </div>

        {/* Dynamic Comparison Matrix */}
        {plans.length > 1 && (
          <div
            className="w-full mb-14 bg-slate-900/40 border border-slate-800 rounded-2xl p-6 overflow-x-auto"
            id="pricing-comparison-matrix"
          >
            <h3 className="text-sm font-bold font-mono uppercase tracking-wider text-slate-200 mb-4">
              Comparatif Détaillé des Modules & Quotas
            </h3>
            <table className="w-full text-left text-xs font-mono border-collapse min-w-[640px]">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2.5 pr-4">Module / Quota</th>
                  {plans.map((p) => (
                    <th key={p.id} className="py-2.5 px-3 text-center text-slate-200">
                      {p.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                <tr>
                  <td className="py-2.5 pr-4 text-slate-300 font-sans font-semibold">
                    Collaborateurs inclus
                  </td>
                  {plans.map((p) => (
                    <td key={p.id} className="py-2.5 px-3 text-center text-cyan-400 font-bold">
                      {(p.quotas?.maxEmployees ?? p.userLimit ?? 0).toLocaleString()}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="py-2.5 pr-4 text-slate-300 font-sans font-semibold">
                    Succursales max
                  </td>
                  {plans.map((p) => (
                    <td key={p.id} className="py-2.5 px-3 text-center text-slate-200">
                      {p.quotas?.maxBranches ?? p.maxBranches ?? 1}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="py-2.5 pr-4 text-slate-300 font-sans font-semibold">
                    Transactions / mois
                  </td>
                  {plans.map((p) => (
                    <td key={p.id} className="py-2.5 px-3 text-center text-slate-200">
                      {(p.quotas?.maxMonthlyTransactions ?? p.maxTransactions ?? 1000).toLocaleString()}
                    </td>
                  ))}
                </tr>
                {SAAS_MODULES.map((mod) => (
                  <tr key={mod.id} className="hover:bg-slate-900/40">
                    <td className="py-2 pr-4 text-slate-300 font-sans">
                      {mod.label}
                    </td>
                    {plans.map((p) => {
                      const hasMod = normalizeSaasModuleList(
                        p.featuresEnabled || []
                      ).includes(mod.id);
                      return (
                        <td key={p.id} className="py-2 px-3 text-center">
                          {hasMod ? (
                            <Check className="w-4 h-4 text-emerald-400 inline-block" />
                          ) : (
                            <X className="w-4 h-4 text-slate-700 inline-block" />
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Security / Compliance Guarantee block */}
        <div
          className="w-full bg-slate-900/20 border border-slate-900 p-6 rounded-2xl flex flex-col md:flex-row items-center justify-between gap-6"
          id="compliance-pricing-banner"
        >
          <div className="flex items-center gap-4">
            <div className="w-10 h-10 rounded-full bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400 flex-shrink-0">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <h4 className="text-slate-200 font-bold text-sm">
                Garantie d'Audits Réglementaires & Isolation Multi-Tenant
              </h4>
              <p className="text-slate-400 text-xs mt-1 leading-snug">
                FinOps applique dynamiquement vos modules et quotas sur
                l'interface comme sur les APIs serveur avec traçabilité SHA-256.
              </p>
            </div>
          </div>
          <p className="text-slate-500 text-[11px] font-mono leading-tight max-w-[280px] bg-slate-950/40 p-2.5 rounded-lg border border-slate-900">
            FINOPS DYNAMIC SAAS ENTITLEMENT ENGINE // MULTI-CURRENCY HTG & USD
          </p>
        </div>
      </div>
    </div>
  );
}
