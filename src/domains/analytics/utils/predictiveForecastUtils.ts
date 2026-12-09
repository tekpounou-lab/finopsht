export interface HistoricalForecastPoint {
  month: string;
  actualRevenue: number | null;
  actualExpenses: number | null;
  forecastRevenue: number | null;
  forecastExpenses: number | null;
  isForecast: boolean;
}

export interface ForecastSeriesResult {
  status: "READY" | "INSUFFICIENT_HISTORY";
  historyCount: number;
  data: HistoricalForecastPoint[];
  projections: {
    f7: number | null;
    f15: number | null;
    f30: number | null;
  };
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseTrendTimestamp(tp: any, fallbackIndex: number): number | null {
  const rawDate = tp?.periodDate || tp?.date || tp?.month || tp?.label;
  if (typeof rawDate === "string") {
    const trimmed = rawDate.trim();
    // Match YYYY-MM or YYYY-MM-DD
    const isoMatch = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/.exec(trimmed);
    if (isoMatch) {
      return Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3] || 1));
    }
    // Match "Jan 2026"
    const textMatch = /^([A-Za-z]{3})\s+(\d{4})/.exec(trimmed);
    if (textMatch) {
      const m = MONTH_INDEX[textMatch[1].toLowerCase()];
      if (m !== undefined) {
        return Date.UTC(Number(textMatch[2]), m, 1);
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackIndex;
}

function resolveTrendAmountHtg(rawVal: unknown, tp: any, usdToHtgRate: number): number | null {
  if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) return null;
  const currency = String(tp?.currency || tp?.currency_code || "HTG").toUpperCase();
  if (currency === "HTG") return rawVal;
  const explicitRate = Number(tp?.exchangeRate || tp?.exchange_rate);
  if (Number.isFinite(explicitRate) && explicitRate > 0) {
    return rawVal * explicitRate;
  }
  if (currency === "USD") {
    return rawVal * usdToHtgRate;
  }
  // Foreign currency without an available exchange rate must NEVER be treated as HTG
  return null;
}

/**
 * Builds historical and forecast series strictly from real snapshot historicalTrends.
 * Never fabricates past months or synthetic future multipliers when fewer than 3 distinct, valid real periods exist.
 */
export function buildRealHistoricalAndForecastSeries(params: {
  snapshot: any;
  seasonMultiplier: number;
  convertAmount: (valHtg: number) => number;
  now?: Date;
  usdToHtgRate?: number;
}): ForecastSeriesResult {
  const { snapshot, seasonMultiplier, convertAmount, now = new Date(), usdToHtgRate = 135 } = params;
  const monthNamesEn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const rawTrends: any[] = Array.isArray(snapshot?.historicalTrends) ? snapshot.historicalTrends : [];

  // 1. Validate values (exclude null/NaN/unconverted foreign currencies), deduplicate by period key, and sort chronologically
  const dedupedByPeriod = new Map<string, { label: string; revHtg: number; expHtg: number; sortKey: number }>();

  rawTrends.forEach((tp, idx) => {
    if (!tp || typeof tp !== "object") return;
    const rawRev = tp.gross !== undefined ? tp.gross : tp.revenue;
    const rawExp = tp.net !== undefined ? tp.net : tp.expenses;
    const revHtg = resolveTrendAmountHtg(rawRev, tp, usdToHtgRate);
    const expHtg = resolveTrendAmountHtg(rawExp, tp, usdToHtgRate);
    if (revHtg === null || expHtg === null) return;

    const fallbackDate = new Date(now.getFullYear(), now.getMonth() - (rawTrends.length - idx), 1);
    const label = String(tp.label || tp.month || `${monthNamesEn[fallbackDate.getMonth()]} ${fallbackDate.getFullYear()}`).trim();
    const periodKey = label.toLowerCase();
    const sortKey = parseTrendTimestamp(tp, idx) ?? idx;

    dedupedByPeriod.set(periodKey, { label, revHtg, expHtg, sortKey });
  });

  const validTrends = Array.from(dedupedByPeriod.values()).sort((a, b) => a.sortKey - b.sortKey);

  const currentRevenue = snapshot?.revenue?.currentValue;
  const currentExpenses = snapshot?.expenses?.currentValue;
  const hasCurrent =
    typeof currentRevenue === "number" &&
    Number.isFinite(currentRevenue) &&
    typeof currentExpenses === "number" &&
    Number.isFinite(currentExpenses);

  const baseData: HistoricalForecastPoint[] = validTrends.map((tp) => ({
    month: tp.label,
    actualRevenue: convertAmount(tp.revHtg),
    actualExpenses: convertAmount(tp.expHtg),
    forecastRevenue: null,
    forecastExpenses: null,
    isForecast: false,
  }));

  if (hasCurrent) {
    const currentLabel = `${monthNamesEn[now.getMonth()]} ${now.getFullYear()} (Actuel)`;
    baseData.push({
      month: currentLabel,
      actualRevenue: convertAmount(currentRevenue),
      actualExpenses: convertAmount(currentExpenses),
      forecastRevenue: validTrends.length >= 3 ? convertAmount(currentRevenue) : null,
      forecastExpenses: validTrends.length >= 3 ? convertAmount(currentExpenses) : null,
      isForecast: false,
    });
  }

  // Require at least 3 distinct real historical periods before projecting future values
  if (validTrends.length < 3 || !hasCurrent) {
    return {
      status: "INSUFFICIENT_HISTORY",
      historyCount: validTrends.length,
      data: baseData,
      projections: { f7: null, f15: null, f30: null },
    };
  }

  const revSeries = validTrends.map((tp) => tp.revHtg);
  const expSeries = validTrends.map((tp) => tp.expHtg);

  const computeAvgSlope = (series: number[]): number => {
    if (series.length < 2) return 0;
    let sumGrowth = 0;
    let count = 0;
    for (let i = 1; i < series.length; i++) {
      if (series[i - 1] > 0) {
        sumGrowth += (series[i] - series[i - 1]) / series[i - 1];
        count++;
      }
    }
    if (count === 0) return 0;
    return Math.max(-0.25, Math.min(0.25, sumGrowth / count));
  };

  const revGrowth = computeAvgSlope(revSeries);
  const expGrowth = computeAvgSlope(expSeries);

  const safeCurrentRev = Math.max(0, currentRevenue);
  const safeCurrentExp = Math.max(0, currentExpenses);
  const safeSeason = Number.isFinite(seasonMultiplier) && seasonMultiplier > 0 ? seasonMultiplier : 1;

  const f7Htg = Math.max(0, safeCurrentRev * (1 + revGrowth * 0.25) * safeSeason);
  const f15Htg = Math.max(0, safeCurrentRev * (1 + revGrowth * 0.5) * safeSeason);
  const f30Htg = Math.max(0, safeCurrentRev * (1 + revGrowth) * safeSeason);

  const forecastPoints = [
    { offset: 1, suffix: "(F+7)", revHtg: f7Htg, expHtg: Math.max(0, safeCurrentExp * (1 + expGrowth * 0.25)) },
    { offset: 2, suffix: "(F+15)", revHtg: f15Htg, expHtg: Math.max(0, safeCurrentExp * (1 + expGrowth * 0.5)) },
    { offset: 3, suffix: "(F+30)", revHtg: f30Htg, expHtg: Math.max(0, safeCurrentExp * (1 + expGrowth)) },
  ];

  forecastPoints.forEach(({ offset, suffix, revHtg, expHtg }) => {
    const fd = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    baseData.push({
      month: `${monthNamesEn[fd.getMonth()]} ${fd.getFullYear()} ${suffix}`,
      actualRevenue: null,
      actualExpenses: null,
      forecastRevenue: convertAmount(revHtg),
      forecastExpenses: convertAmount(expHtg),
      isForecast: true,
    });
  });

  return {
    status: "READY",
    historyCount: validTrends.length,
    data: baseData,
    projections: {
      f7: Math.round(convertAmount(f7Htg)),
      f15: Math.round(convertAmount(f15Htg)),
      f30: Math.round(convertAmount(f30Htg)),
    },
  };
}

const EXCLUDED_TX_STATUSES = new Set([
  "REVERSED",
  "VOID",
  "VOIDED",
  "CANCELLED",
  "REJECTED",
  "FAILED",
  "PENDING",
  "DRAFT",
  "REOPENED",
]);

/**
 * Aggregates valid EXPENSE/PAYROLL transactions in HTG.
 * Excludes REVERSED/VOID/CANCELLED/REJECTED/PENDING/DRAFT, invalid/negative amounts,
 * and foreign currencies without an available exchange rate (never treats them as HTG).
 */
export function computeActualExpenditureByCategory(
  transactions: any[],
  snapshotPayrollHtg: number = 0,
  usdToHtgRate: number = 135
): { salaries: number; operations: number; supplies: number; marketing: number } {
  const validExpenseTx = (transactions || []).filter((t) => {
    if (!t || typeof t !== "object") return false;
    const status = String(t.status || "").toUpperCase();
    if (EXCLUDED_TX_STATUSES.has(status)) return false;
    return t.type === "EXPENSE" || t.type === "PAYROLL";
  });

  const resolveHtg = (t: any): number => {
    if (typeof t.amount_htg === "number" && Number.isFinite(t.amount_htg) && t.amount_htg > 0) {
      return t.amount_htg;
    }
    if (typeof t.amountHtg === "number" && Number.isFinite(t.amountHtg) && t.amountHtg > 0) {
      return t.amountHtg;
    }
    const raw = Number(t.amount);
    if (!Number.isFinite(raw) || raw <= 0) return 0;

    const currency = String(t.currency || t.currency_code || t.currencyCode || "HTG").toUpperCase();
    if (currency === "HTG") return raw;

    const explicitRate = Number(t.exchange_rate ?? t.exchangeRate);
    if (Number.isFinite(explicitRate) && explicitRate > 0) {
      return raw * explicitRate;
    }
    if (currency === "USD" && Number.isFinite(usdToHtgRate) && usdToHtgRate > 0) {
      return raw * usdToHtgRate;
    }
    // Currency without available exchange rate MUST NOT be assimilated to HTG
    return 0;
  };

  let salariesSum = 0;
  let opsSum = 0;
  let suppliesSum = 0;
  let totalEx = 0;

  for (const t of validExpenseTx) {
    const amt = resolveHtg(t);
    if (amt <= 0) continue;
    totalEx += amt;
    const desc = String(t.description || "").toLowerCase();
    if (desc.includes("salaire") || desc.includes("pay") || t.type === "PAYROLL") {
      salariesSum += amt;
    } else if (desc.includes("logis") || desc.includes("oper") || desc.includes("carb") || desc.includes("fuel")) {
      opsSum += amt;
    } else if (desc.includes("equip") || desc.includes("bureau") || desc.includes("achat")) {
      suppliesSum += amt;
    }
  }

  const marketingSum = Math.max(0, totalEx - (salariesSum + opsSum + suppliesSum));
  return {
    salaries: salariesSum || (Number.isFinite(snapshotPayrollHtg) && snapshotPayrollHtg > 0 ? snapshotPayrollHtg : 0),
    operations: opsSum,
    supplies: suppliesSum,
    marketing: marketingSum,
  };
}
