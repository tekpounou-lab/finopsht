import { LedgerTransaction } from "../../../types";
import { BankReconciliation } from "../../../types/accounting";
import { CashSettlement } from "../../../types/cash-basis";
import { ExchangeRate } from "../../../repositories/CurrencyRateRepository";

export type AlertSeverity = "LOW" | "MEDIUM" | "HIGH";
export type AlertStatus = "OPEN" | "REVIEWED" | "CONFIRMED" | "DISMISSED";
export type AnomalyCategory =
  | "UNUSUAL_AMOUNT"
  | "UNUSUAL_FREQUENCY"
  | "POTENTIAL_DUPLICATE"
  | "CASHFLOW_SWING"
  | "CASH_LEDGER_GAP"
  | "BANK_RECONCILIATION_GAP"
  | "FX_RATE_VARIATION"
  | "BRANCH_CATEGORY_SPIKE";

export interface AnomalyDetectionConfig {
  zScoreThreshold: number;
  duplicateWindowHours: number;
  cashflowSwingThresholdPct: number;
  fxRateVariationThresholdPct: number;
  reconciliationMinDiscrepancyCents: number;
  highFrequencyPerDayThreshold: number;
  cashLedgerGapThresholdCents: number;
}

export const DEFAULT_ANOMALY_CONFIG: AnomalyDetectionConfig = {
  zScoreThreshold: 2.5,
  duplicateWindowHours: 48,
  cashflowSwingThresholdPct: 40,
  fxRateVariationThresholdPct: 5,
  reconciliationMinDiscrepancyCents: 100,
  highFrequencyPerDayThreshold: 5,
  cashLedgerGapThresholdCents: 50000 // 500.00 HTG/USD
};

export interface AlertHistoryEntry {
  status: AlertStatus;
  actorUid: string;
  actorRole: string;
  note?: string;
  timestamp: string;
}

export interface FinancialAnomalyAlert {
  id: string;
  businessId: string;
  branchId?: string;
  category: AnomalyCategory;
  severity: AlertSeverity;
  status: AlertStatus;
  title: string;
  explanation: string;
  ruleTriggered: string;
  date: string;
  currency: string;
  amount: number;
  sourceModule: "LEDGER" | "CASH_SETTLEMENT" | "BANK_RECONCILIATION" | "EXCHANGE_RATE";
  sourceIds: string[];
  metrics?: Record<string, number | string>;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewNote?: string;
  history?: AlertHistoryEntry[];
}

export interface ForecastPeriodPoint {
  period: string; // YYYY-MM
  kind: "ACTUAL" | "FORECAST";
  cashIn: number;
  cashOut: number;
  netCashFlow: number;
}

export type TrendDirection = "IMPROVING" | "STABLE" | "DEGRADING" | "INSUFFICIENT_DATA";
export type ReliabilityLevel = "HIGH" | "MEDIUM" | "INSUFFICIENT";

export interface FinancialForecastReport {
  status: "READY" | "INSUFFICIENT_HISTORY";
  currency: string;
  periodsCovered: string[];
  dataPointsCount: number;
  reliabilityLevel: ReliabilityLevel;
  reliabilityNote: string;
  trendDirection: TrendDirection;
  estimatedLiquidityNeed: number;
  fxExposureUsd: number;
  fxVolatilityPct: number | null;
  sourcesUsed: {
    ledgerTransactions: number;
    cashSettlements: number;
    bankReconciliations: number;
    exchangeRates: number;
  };
  series: ForecastPeriodPoint[];
}

export interface DetectionInput {
  businessId: string;
  ledgerTransactions?: LedgerTransaction[];
  cashSettlements?: CashSettlement[];
  bankReconciliations?: BankReconciliation[];
  exchangeRates?: ExchangeRate[];
  config?: Partial<AnomalyDetectionConfig>;
}

function toIsoDate(raw?: string): string {
  if (!raw) return "";
  return String(raw).trim().slice(0, 10);
}

function stableHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export class FinancialAnomalyAndForecastEngine {
  /**
   * Runs all configurable financial anomaly detectors on real FINOPS records.
   * Never labels anything as fraud; uses explainable "anomalie détectée / à examiner" language.
   */
  public static detectAnomalies(input: DetectionInput): FinancialAnomalyAlert[] {
    const cfg: AnomalyDetectionConfig = {
      ...DEFAULT_ANOMALY_CONFIG,
      ...(input.config || {})
    };
    const businessId = input.businessId;
    const txs = (input.ledgerTransactions || []).filter(
      (t) => t && t.business_id === businessId && t.status !== "REVERSED"
    );
    const settlements = (input.cashSettlements || []).filter(
      (s) => s && s.business_id === businessId
    );
    const recons = (input.bankReconciliations || []).filter(
      (r) => r && r.businessId === businessId
    );
    const fxRates = (input.exchangeRates || []).filter(
      (r) => r && r.businessId === businessId
    );

    const alerts: FinancialAnomalyAlert[] = [];

    // 1. Unusual transaction amounts (Z-score per currency + type)
    const txGroups = new Map<string, LedgerTransaction[]>();
    txs.forEach((tx) => {
      const curr = (tx.currency || "HTG").toUpperCase();
      const key = `${curr}__${tx.type || "OTHER"}`;
      const list = txGroups.get(key) || [];
      list.push(tx);
      txGroups.set(key, list);
    });

    txGroups.forEach((group, key) => {
      if (group.length < 4) return;
      const valid = group
        .map((tx) => ({ tx, amt: Math.abs(Number(tx.amount || 0)) }))
        .filter((x) => x.amt > 0);
      if (valid.length < 4) return;

      valid.forEach(({ tx, amt }, idx) => {
        const others = valid.filter((_, j) => j !== idx).map((x) => x.amt);
        const mean = others.reduce((s, v) => s + v, 0) / others.length;
        const variance =
          others.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / others.length;
        const stdDev = Math.max(Math.sqrt(variance), mean * 0.1);
        if (stdDev <= 0) return;

        const z = (amt - mean) / stdDev;
        if (z >= cfg.zScoreThreshold) {
          const curr = (tx.currency || "HTG").toUpperCase();
          alerts.push({
            id: `anom_amt_${stableHash(`${businessId}_${tx.id}`)}`,
            businessId,
            branchId: tx.branch_id,
            category: "UNUSUAL_AMOUNT",
            severity: z >= cfg.zScoreThreshold + 1.5 ? "HIGH" : "MEDIUM",
            status: "OPEN",
            title: `Montant inhabituel à examiner (${amt.toLocaleString()} ${curr})`,
            explanation: `Anomalie détectée : cette opération (${tx.description || tx.id}) présente un écart statistique de ${z.toFixed(2)}σ par rapport à la moyenne habituelle (${Math.round(mean).toLocaleString()} ${curr}) pour ${key.replace("__", " / ")}.`,
            ruleTriggered: `Z-score >= ${cfg.zScoreThreshold} (observé: ${z.toFixed(2)})`,
            date: toIsoDate(tx.date),
            currency: curr,
            amount: amt,
            sourceModule: "LEDGER",
            sourceIds: [tx.id],
            metrics: { zScore: Number(z.toFixed(2)), baselineMean: Math.round(mean) }
          });
        }
      });
    });

    // 2. High daily frequency per branch/type
    const dailyFreq = new Map<string, LedgerTransaction[]>();
    txs.forEach((tx) => {
      const d = toIsoDate(tx.date);
      if (!d) return;
      const k = `${d}__${tx.branch_id || "GLOBAL"}__${tx.type || "OTHER"}`;
      const arr = dailyFreq.get(k) || [];
      arr.push(tx);
      dailyFreq.set(k, arr);
    });

    dailyFreq.forEach((group, key) => {
      if (group.length >= cfg.highFrequencyPerDayThreshold) {
        const [d, bId, txType] = key.split("__");
        const curr = (group[0]?.currency || "HTG").toUpperCase();
        const total = group.reduce((s, t) => s + Math.abs(Number(t.amount || 0)), 0);
        alerts.push({
          id: `anom_freq_${stableHash(`${businessId}_${key}`)}`,
          businessId,
          branchId: bId === "GLOBAL" ? undefined : bId,
          category: "UNUSUAL_FREQUENCY",
          severity: group.length >= cfg.highFrequencyPerDayThreshold * 2 ? "HIGH" : "MEDIUM",
          status: "OPEN",
          title: `Fréquence élevée d'opérations à examiner (${group.length} le ${d})`,
          explanation: `Anomalie détectée : ${group.length} écritures de type ${txType} enregistrées le ${d} pour un total de ${total.toLocaleString()} ${curr}.`,
          ruleTriggered: `Fréquence journalière >= ${cfg.highFrequencyPerDayThreshold}`,
          date: d,
          currency: curr,
          amount: total,
          sourceModule: "LEDGER",
          sourceIds: group.map((g) => g.id),
          metrics: { count: group.length }
        });
      }
    });

    // 3. Potential duplicate operations (ledger + cash settlements)
    const sortedTxs = [...txs].sort((a, b) => toIsoDate(a.date).localeCompare(toIsoDate(b.date)));
    const seenDupPairs = new Set<string>();
    for (let i = 0; i < sortedTxs.length; i++) {
      for (let j = i + 1; j < sortedTxs.length; j++) {
        const a = sortedTxs[i];
        const b = sortedTxs[j];
        const diffHours =
          Math.abs(new Date(toIsoDate(b.date)).getTime() - new Date(toIsoDate(a.date)).getTime()) /
          3600000;
        if (diffHours > cfg.duplicateWindowHours) break;
        if (
          a.amount > 0 &&
          a.amount === b.amount &&
          (a.currency || "HTG") === (b.currency || "HTG") &&
          a.type === b.type &&
          (a.branch_id || "") === (b.branch_id || "")
        ) {
          const pairKey = [a.id, b.id].sort().join("_");
          if (seenDupPairs.has(pairKey)) continue;
          seenDupPairs.add(pairKey);
          const curr = (a.currency || "HTG").toUpperCase();
          alerts.push({
            id: `anom_dup_${stableHash(`${businessId}_${pairKey}`)}`,
            businessId,
            branchId: a.branch_id,
            category: "POTENTIAL_DUPLICATE",
            severity: "HIGH",
            status: "OPEN",
            title: `Opérations potentiellement dupliquées (${a.amount.toLocaleString()} ${curr})`,
            explanation: `Risque potentiel de doublon : deux opérations ${a.type} identiques de ${a.amount.toLocaleString()} ${curr} détectées à ${Math.round(diffHours)}h d'intervalle (${toIsoDate(a.date)} / ${toIsoDate(b.date)}).`,
            ruleTriggered: `Même montant, devise et type sous ${cfg.duplicateWindowHours}h`,
            date: toIsoDate(b.date),
            currency: curr,
            amount: a.amount,
            sourceModule: "LEDGER",
            sourceIds: [a.id, b.id]
          });
        }
      }
    }

    // Also duplicate check on CashSettlements
    const sortedSettle = [...settlements].sort((a, b) => a.date.localeCompare(b.date));
    for (let i = 0; i < sortedSettle.length; i++) {
      for (let j = i + 1; j < sortedSettle.length; j++) {
        const a = sortedSettle[i];
        const b = sortedSettle[j];
        const diffHours =
          Math.abs(new Date(b.date).getTime() - new Date(a.date).getTime()) / 3600000;
        if (diffHours > cfg.duplicateWindowHours) break;
        if (
          a.amount_cents > 0 &&
          a.amount_cents === b.amount_cents &&
          a.currency === b.currency &&
          a.type === b.type
        ) {
          const amt = a.amount_cents / 100;
          alerts.push({
            id: `anom_sdup_${stableHash(`${businessId}_${a.id}_${b.id}`)}`,
            businessId,
            branchId: (a as any).branch_id,
            category: "POTENTIAL_DUPLICATE",
            severity: "HIGH",
            status: "OPEN",
            title: `Règlements de trésorerie répétés (${amt.toLocaleString()} ${a.currency})`,
            explanation: `Anomalie détectée : deux règlements ${a.type} de ${amt.toLocaleString()} ${a.currency} (${a.reference} / ${b.reference}) enregistrés sous ${cfg.duplicateWindowHours}h.`,
            ruleTriggered: `Règlements identiques sous ${cfg.duplicateWindowHours}h`,
            date: b.date,
            currency: a.currency,
            amount: amt,
            sourceModule: "CASH_SETTLEMENT",
            sourceIds: [a.id, b.id]
          });
        }
      }
    }

    // 4. Unusual cash-in / cash-out swings across periods
    const monthlyTotals = new Map<string, { inAmt: number; outAmt: number; ids: string[] }>();
    txs.forEach((tx) => {
      const m = toIsoDate(tx.date).slice(0, 7);
      if (!m || (tx.currency || "HTG").toUpperCase() !== "HTG") return;
      const cur = monthlyTotals.get(m) || { inAmt: 0, outAmt: 0, ids: [] };
      if (tx.type === "INCOME") cur.inAmt += Math.abs(Number(tx.amount || 0));
      else if (tx.type === "EXPENSE" || tx.type === "PAYROLL") cur.outAmt += Math.abs(Number(tx.amount || 0));
      cur.ids.push(tx.id);
      monthlyTotals.set(m, cur);
    });

    const sortedMonths = Array.from(monthlyTotals.keys()).sort();
    if (sortedMonths.length >= 3) {
      const avgOut =
        sortedMonths.slice(0, -1).reduce((s, m) => s + (monthlyTotals.get(m)?.outAmt || 0), 0) /
        (sortedMonths.length - 1);
      const lastMonth = sortedMonths[sortedMonths.length - 1];
      const lastData = monthlyTotals.get(lastMonth)!;
      if (avgOut > 0) {
        const swingPct = ((lastData.outAmt - avgOut) / avgOut) * 100;
        if (Math.abs(swingPct) >= cfg.cashflowSwingThresholdPct) {
          alerts.push({
            id: `anom_swing_${stableHash(`${businessId}_${lastMonth}`)}`,
            businessId,
            category: "CASHFLOW_SWING",
            severity: Math.abs(swingPct) >= cfg.cashflowSwingThresholdPct * 1.5 ? "HIGH" : "MEDIUM",
            status: "OPEN",
            title: `Variation inhabituelle des décaissements (${swingPct > 0 ? "+" : ""}${swingPct.toFixed(1)}%)`,
            explanation: `Anomalie détectée sur ${lastMonth} : décaissements de ${Math.round(lastData.outAmt).toLocaleString()} HTG contre une moyenne historique de ${Math.round(avgOut).toLocaleString()} HTG.`,
            ruleTriggered: `Variation décaissements >= ${cfg.cashflowSwingThresholdPct}%`,
            date: `${lastMonth}-01`,
            currency: "HTG",
            amount: Math.round(lastData.outAmt),
            sourceModule: "LEDGER",
            sourceIds: lastData.ids.slice(0, 10),
            metrics: { swingPct: Number(swingPct.toFixed(1)), baselineOut: Math.round(avgOut) }
          });
        }
      }
    }

    // 5. Persistent Bank Reconciliation Discrepancies
    recons.forEach((rec) => {
      const unexplained = Math.abs(rec.breakdown?.unexplainedDifferenceCents ?? 0);
      const disputed = Math.abs(rec.breakdown?.disputedItemsCents ?? 0);
      if (
        !rec.isBalanced ||
        unexplained >= cfg.reconciliationMinDiscrepancyCents ||
        disputed > 0
      ) {
        const curr = (rec.currency || "HTG").toUpperCase();
        const totalGap = (unexplained + disputed) / 100;
        alerts.push({
          id: `anom_recon_${stableHash(`${businessId}_${rec.id}`)}`,
          businessId,
          branchId: rec.branchId,
          category: "BANK_RECONCILIATION_GAP",
          severity: unexplained >= cfg.reconciliationMinDiscrepancyCents * 10 ? "HIGH" : "MEDIUM",
          status: "OPEN",
          title: `Écart persistant de rapprochement bancaire (${rec.bankAccountCode})`,
          explanation: `Anomalie détectée sur la session ${rec.id} (${rec.statementStartDate} → ${rec.statementEndDate}, statut ${rec.status}) : écart inexpliqué de ${(unexplained / 100).toLocaleString()} ${curr} et éléments contestés de ${(disputed / 100).toLocaleString()} ${curr}.`,
          ruleTriggered: `Écart rapprochement >= ${(cfg.reconciliationMinDiscrepancyCents / 100).toFixed(2)} ${curr}`,
          date: rec.statementEndDate,
          currency: curr,
          amount: totalGap,
          sourceModule: "BANK_RECONCILIATION",
          sourceIds: [rec.id],
          metrics: { unexplainedCents: unexplained, disputedCents: disputed }
        });
      }
    });

    // 6. Cash Settlements vs Ledger gap by currency (HTG/USD)
    const currenciesSeen = new Set<string>([
      ...settlements.map((s) => s.currency),
      ...txs.map((t) => (t.currency || "HTG").toUpperCase())
    ]);
    currenciesSeen.forEach((curr) => {
      const settleTotalCents = settlements
        .filter((s) => s.currency === curr)
        .reduce((sum, s) => sum + (s.type === "CASH_IN" ? s.amount_cents : -s.amount_cents), 0);
      const ledgerNetCents = txs
        .filter((t) => (t.currency || "HTG").toUpperCase() === curr)
        .reduce((sum, t) => {
          const c = Math.round(Math.abs(Number(t.amount || 0)) * 100);
          return sum + (t.type === "INCOME" ? c : t.type === "EXPENSE" || t.type === "PAYROLL" ? -c : 0);
        }, 0);

      if (settlements.some((s) => s.currency === curr) && txs.some((t) => (t.currency || "HTG").toUpperCase() === curr)) {
        const diffCents = Math.abs(settleTotalCents - ledgerNetCents);
        if (diffCents >= cfg.cashLedgerGapThresholdCents) {
          alerts.push({
            id: `anom_gap_${stableHash(`${businessId}_${curr}`)}`,
            businessId,
            category: "CASH_LEDGER_GAP",
            severity: diffCents >= cfg.cashLedgerGapThresholdCents * 5 ? "HIGH" : "MEDIUM",
            status: "OPEN",
            title: `Écart trésorerie / Grand Livre à examiner (${curr})`,
            explanation: `Risque potentiel de décalage en ${curr} : flux net des règlements de trésorerie (${(settleTotalCents / 100).toLocaleString()} ${curr}) différent du flux net Grand Livre (${(ledgerNetCents / 100).toLocaleString()} ${curr}).`,
            ruleTriggered: `Écart trésorerie/GL >= ${(cfg.cashLedgerGapThresholdCents / 100).toLocaleString()} ${curr}`,
            date: new Date().toISOString().slice(0, 10),
            currency: curr,
            amount: diffCents / 100,
            sourceModule: "CASH_SETTLEMENT",
            sourceIds: settlements.filter((s) => s.currency === curr).slice(0, 5).map((s) => s.id),
            metrics: {
              settlementNet: settleTotalCents / 100,
              ledgerNet: ledgerNetCents / 100
            }
          });
        }
      }
    });

    // 7. Abnormal FX rate variation
    const fxByPair = new Map<string, ExchangeRate[]>();
    fxRates.forEach((r) => {
      const k = `${r.fromCurrency}__${r.toCurrency}`;
      const arr = fxByPair.get(k) || [];
      arr.push(r);
      fxByPair.set(k, arr);
    });
    fxByPair.forEach((list, pairKey) => {
      if (list.length < 2) return;
      const sorted = [...list].sort((a, b) =>
        (a.validFrom || a.effectiveDate).localeCompare(b.validFrom || b.effectiveDate)
      );
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const curr = sorted[i];
        if (prev.rate <= 0) continue;
        const pct = ((curr.rate - prev.rate) / prev.rate) * 100;
        if (Math.abs(pct) >= cfg.fxRateVariationThresholdPct) {
          alerts.push({
            id: `anom_fx_${stableHash(`${businessId}_${curr.id}`)}`,
            businessId,
            branchId: curr.branchId,
            category: "FX_RATE_VARIATION",
            severity: Math.abs(pct) >= cfg.fxRateVariationThresholdPct * 2 ? "HIGH" : "MEDIUM",
            status: "OPEN",
            title: `Variation de taux de change marquée (${pairKey.replace("__", " → ")})`,
            explanation: `Anomalie détectée : le taux ${pairKey.replace("__", " → ")} est passé de ${prev.rate} à ${curr.rate} (${pct > 0 ? "+" : ""}${pct.toFixed(2)}%) le ${curr.validFrom || curr.effectiveDate}.`,
            ruleTriggered: `Variation taux FX >= ${cfg.fxRateVariationThresholdPct}%`,
            date: curr.validFrom || curr.effectiveDate,
            currency: curr.toCurrency,
            amount: curr.rate,
            sourceModule: "EXCHANGE_RATE",
            sourceIds: [prev.id, curr.id],
            metrics: { variationPct: Number(pct.toFixed(2)), previousRate: prev.rate, newRate: curr.rate }
          });
        }
      }
    });

    // Sort newest first, then severity HIGH -> MEDIUM -> LOW
    const sevRank = { HIGH: 3, MEDIUM: 2, LOW: 1 };
    return alerts.sort((a, b) => {
      const sevDiff = sevRank[b.severity] - sevRank[a.severity];
      if (sevDiff !== 0) return sevDiff;
      return b.date.localeCompare(a.date);
    });
  }

  /**
   * Computes cash-flow trends and 3-month projections strictly from real historical periods.
   * Refuses to fabricate projections when fewer than 3 historical months exist.
   */
  public static generateFinancialForecast(
    input: DetectionInput,
    targetCurrency: string = "HTG"
  ): FinancialForecastReport {
    const businessId = input.businessId;
    const currUpper = targetCurrency.toUpperCase();
    const txs = (input.ledgerTransactions || []).filter(
      (t) =>
        t &&
        t.business_id === businessId &&
        t.status !== "REVERSED" &&
        (t.currency || "HTG").toUpperCase() === currUpper
    );
    const settlements = (input.cashSettlements || []).filter(
      (s) => s && s.business_id === businessId
    );
    const recons = (input.bankReconciliations || []).filter((r) => r && r.businessId === businessId);
    const fxRates = (input.exchangeRates || []).filter((r) => r && r.businessId === businessId);

    const periodMap = new Map<string, { cashIn: number; cashOut: number }>();

    txs.forEach((tx) => {
      const m = toIsoDate(tx.date).slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(m)) return;
      const cur = periodMap.get(m) || { cashIn: 0, cashOut: 0 };
      const amt = Math.abs(Number(tx.amount || 0));
      if (tx.type === "INCOME") cur.cashIn += amt;
      else if (tx.type === "EXPENSE" || tx.type === "PAYROLL") cur.cashOut += amt;
      periodMap.set(m, cur);
    });

    settlements
      .filter((s) => s.currency === currUpper)
      .forEach((s) => {
        const m = toIsoDate(s.date).slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(m)) return;
        const cur = periodMap.get(m) || { cashIn: 0, cashOut: 0 };
        const amt = s.amount_cents / 100;
        if (s.type === "CASH_IN") cur.cashIn += amt;
        else cur.cashOut += amt;
        periodMap.set(m, cur);
      });

    const periodsCovered = Array.from(periodMap.keys()).sort();
    const actualSeries: ForecastPeriodPoint[] = periodsCovered.map((p) => {
      const d = periodMap.get(p)!;
      return {
        period: p,
        kind: "ACTUAL",
        cashIn: Math.round(d.cashIn * 100) / 100,
        cashOut: Math.round(d.cashOut * 100) / 100,
        netCashFlow: Math.round((d.cashIn - d.cashOut) * 100) / 100
      };
    });

    // FX exposure in USD from settlements + ledger
    const usdLedgerNet = (input.ledgerTransactions || [])
      .filter((t) => t.business_id === businessId && t.status !== "REVERSED" && (t.currency || "HTG").toUpperCase() === "USD")
      .reduce((s, t) => s + (t.type === "INCOME" ? Number(t.amount || 0) : -Number(t.amount || 0)), 0);
    const usdSettleNet = settlements
      .filter((s) => s.currency === "USD")
      .reduce((s, x) => s + (x.type === "CASH_IN" ? x.amount_cents / 100 : -(x.amount_cents / 100)), 0);
    const fxExposureUsd = Math.round((usdLedgerNet + usdSettleNet) * 100) / 100;

    // FX volatility from USD->HTG rates if available
    const usdHtgRates = fxRates
      .filter((r) => r.fromCurrency === "USD" && r.toCurrency === "HTG" && r.rate > 0)
      .sort((a, b) => (a.validFrom || a.effectiveDate).localeCompare(b.validFrom || b.effectiveDate));
    let fxVolatilityPct: number | null = null;
    if (usdHtgRates.length >= 2) {
      const minR = Math.min(...usdHtgRates.map((r) => r.rate));
      const maxR = Math.max(...usdHtgRates.map((r) => r.rate));
      fxVolatilityPct = minR > 0 ? Math.round(((maxR - minR) / minR) * 10000) / 100 : null;
    }

    const sourcesUsed = {
      ledgerTransactions: txs.length,
      cashSettlements: settlements.length,
      bankReconciliations: recons.length,
      exchangeRates: fxRates.length
    };

    if (actualSeries.length < 3) {
      return {
        status: "INSUFFICIENT_HISTORY",
        currency: currUpper,
        periodsCovered,
        dataPointsCount: actualSeries.length,
        reliabilityLevel: "INSUFFICIENT",
        reliabilityNote: `Historique insuffisant (${actualSeries.length} mois disponible(s), minimum requis : 3 mois) pour produire des prévisions fiables.`,
        trendDirection: "INSUFFICIENT_DATA",
        estimatedLiquidityNeed: 0,
        fxExposureUsd,
        fxVolatilityPct,
        sourcesUsed,
        series: actualSeries
      };
    }

    // Simple ordinary least-squares trend on monthly cashIn and cashOut
    const regressNext = (values: number[], stepsAhead: number): number[] => {
      const n = values.length;
      let sumX = 0;
      let sumY = 0;
      let sumXY = 0;
      let sumXX = 0;
      for (let i = 0; i < n; i++) {
        sumX += i;
        sumY += values[i];
        sumXY += i * values[i];
        sumXX += i * i;
      }
      const denom = n * sumXX - sumX * sumX;
      const slope = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
      const intercept = (sumY - slope * sumX) / n;
      const out: number[] = [];
      for (let k = 0; k < stepsAhead; k++) {
        const pred = Math.max(0, intercept + slope * (n + k));
        out.push(Math.round(pred * 100) / 100);
      }
      return out;
    };

    const nextMonths = (lastYm: string, count: number): string[] => {
      const [yStr, mStr] = lastYm.split("-");
      let y = Number(yStr);
      let m = Number(mStr);
      const out: string[] = [];
      for (let i = 0; i < count; i++) {
        m++;
        if (m > 12) {
          m = 1;
          y++;
        }
        out.push(`${y}-${String(m).padStart(2, "0")}`);
      }
      return out;
    };

    const predIn = regressNext(actualSeries.map((p) => p.cashIn), 3);
    const predOut = regressNext(actualSeries.map((p) => p.cashOut), 3);
    const futureLabels = nextMonths(periodsCovered[periodsCovered.length - 1], 3);

    const forecastPoints: ForecastPeriodPoint[] = futureLabels.map((label, idx) => ({
      period: label,
      kind: "FORECAST",
      cashIn: predIn[idx],
      cashOut: predOut[idx],
      netCashFlow: Math.round((predIn[idx] - predOut[idx]) * 100) / 100
    }));

    const avgRecentNet =
      actualSeries.slice(-3).reduce((s, p) => s + p.netCashFlow, 0) / 3;
    const avgForecastNet =
      forecastPoints.reduce((s, p) => s + p.netCashFlow, 0) / forecastPoints.length;

    let trendDirection: TrendDirection = "STABLE";
    const diff = avgForecastNet - avgRecentNet;
    const scale = Math.max(1, Math.abs(avgRecentNet));
    if (diff / scale > 0.05) trendDirection = "IMPROVING";
    else if (diff / scale < -0.05) trendDirection = "DEGRADING";

    const negativeProjectedSum = forecastPoints
      .filter((p) => p.netCashFlow < 0)
      .reduce((s, p) => s + Math.abs(p.netCashFlow), 0);

    const reliabilityLevel: ReliabilityLevel = actualSeries.length >= 6 ? "HIGH" : "MEDIUM";
    const reliabilityNote =
      reliabilityLevel === "HIGH"
        ? `Fiabilité élevée basée sur ${actualSeries.length} mois d'historique réel (${currUpper}).`
        : `Fiabilité modérée (${actualSeries.length} mois d'historique en ${currUpper} ; 6+ mois recommandés).`;

    return {
      status: "READY",
      currency: currUpper,
      periodsCovered,
      dataPointsCount: actualSeries.length,
      reliabilityLevel,
      reliabilityNote,
      trendDirection,
      estimatedLiquidityNeed: Math.round(negativeProjectedSum * 100) / 100,
      fxExposureUsd,
      fxVolatilityPct,
      sourcesUsed,
      series: [...actualSeries, ...forecastPoints]
    };
  }
}
