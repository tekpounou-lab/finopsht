import { FinopsException } from "../../modules/runtime/FinopsException";
import {
  DailyExchangeRateGrid,
  ExchangeRate,
  RateTypology
} from "../../repositories/CurrencyRateRepository";

export type SupportedCurrency = "HTG" | "USD" | "CAD" | "EUR" | "DOP";

export type RateValidityStatus = "CURRENT" | "FUTURE" | "EXPIRED";

export interface ConversionRequest {
  amount: number;
  fromCurrency: SupportedCurrency | string;
  toCurrency: SupportedCurrency | string;
  operationDate: string; // YYYY-MM-DD
  typology?: RateTypology;
  pairRates?: ExchangeRate[];
  dailyGrids?: Record<string, DailyExchangeRateGrid>;
  amountPrecision?: number;
  allowFallbackGrid?: boolean;
}

export interface ConversionResult {
  originalAmount: number;
  originalCurrency: string;
  convertedAmount: number;
  targetCurrency: string;
  appliedRate: number;
  rateId?: string;
  rateSource: "EXACT_PAIR" | "DAILY_GRID_EXACT" | "DAILY_GRID_PRIOR" | "IDENTITY" | "HISTORICAL_LOCKED";
  typologyUsed?: string;
  effectiveDate: string;
  validFrom?: string;
  validTo?: string;
  isHistoricalLocked?: boolean;
}

const CURRENCY_TYPOLOGY_MAP: Record<string, keyof DailyExchangeRateGrid["rates"]> = {
  CAD: "CANADA",
  EUR: "EURO",
  DOP: "PESO"
};

export function normalizeIsoDate(dateStr?: string): string {
  if (!dateStr) return new Date().toISOString().slice(0, 10);
  return String(dateStr).trim().slice(0, 10);
}

export function roundMonetaryAmount(value: number, decimals: number = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round((value + Math.sign(value) * Number.EPSILON) * factor) / factor;
}

export function roundFxRate(rate: number, decimals: number = 6): number {
  if (!Number.isFinite(rate)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round((rate + Number.EPSILON) * factor) / factor;
}

export class CentralCurrencyConversionService {
  /**
   * Classifies whether a rate record is currently active, future/scheduled, or expired
   * relative to a reference date (YYYY-MM-DD).
   */
  public static classifyRateValidity(
    rate: Pick<ExchangeRate, "effectiveDate" | "validFrom" | "validTo">,
    referenceDate: string
  ): RateValidityStatus {
    const ref = normalizeIsoDate(referenceDate);
    const start = normalizeIsoDate(rate.validFrom || rate.effectiveDate);
    const end = rate.validTo ? normalizeIsoDate(rate.validTo) : undefined;

    if (start > ref) return "FUTURE";
    if (end && end < ref) return "EXPIRED";
    return "CURRENT";
  }

  /**
   * Selects the single most appropriate directional ExchangeRate for (fromCurrency -> toCurrency)
   * on operationDate. Never selects future (validFrom > operationDate) or expired (validTo < operationDate) rates.
   */
  public static selectApplicablePairRate(
    pairRates: ExchangeRate[],
    params: {
      fromCurrency: string;
      toCurrency: string;
      operationDate: string;
      typology?: RateTypology;
    }
  ): ExchangeRate | null {
    const from = params.fromCurrency.trim().toUpperCase();
    const to = params.toCurrency.trim().toUpperCase();
    const opDate = normalizeIsoDate(params.operationDate);

    const eligible = pairRates.filter((r) => {
      if (!r || !Number.isFinite(r.rate) || r.rate <= 0) return false;
      if ((r.fromCurrency || "").toUpperCase() !== from) return false;
      if ((r.toCurrency || "").toUpperCase() !== to) return false;
      if (params.typology && r.typology && r.typology !== params.typology) return false;
      return this.classifyRateValidity(r, opDate) === "CURRENT";
    });

    if (eligible.length === 0) return null;

    // Sort by newest validFrom/effectiveDate first, then official_brh/manual over auto_inherited, then updatedAt
    eligible.sort((a, b) => {
      const startA = normalizeIsoDate(a.validFrom || a.effectiveDate);
      const startB = normalizeIsoDate(b.validFrom || b.effectiveDate);
      if (startA !== startB) return startB.localeCompare(startA);

      const sourcePriority = (s?: string) =>
        s === "official_brh" || s === "brh" ? 3 : s === "manual" ? 2 : 1;
      const pDiff = sourcePriority(b.source) - sourcePriority(a.source);
      if (pDiff !== 0) return pDiff;

      return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });

    return eligible[0];
  }

  /**
   * Converts an amount using directional pairRates first, then optional dailyGrids.
   * Throws NO_APPLICABLE_EXCHANGE_RATE if no valid non-expired/non-future rate exists.
   */
  public static convert(req: ConversionRequest): ConversionResult {
    const {
      amount,
      fromCurrency,
      toCurrency,
      operationDate,
      typology,
      pairRates = [],
      dailyGrids = {},
      amountPrecision = 2,
      allowFallbackGrid = true
    } = req;

    if (!Number.isFinite(amount)) {
      throw new FinopsException("INVALID_AMOUNT", "Le montant à convertir doit être un nombre valide.");
    }

    const from = (fromCurrency || "HTG").trim().toUpperCase();
    const to = (toCurrency || "HTG").trim().toUpperCase();
    const opDate = normalizeIsoDate(operationDate);
    const roundedOriginal = roundMonetaryAmount(amount, amountPrecision);

    if (from === to) {
      return {
        originalAmount: roundedOriginal,
        originalCurrency: from,
        convertedAmount: roundedOriginal,
        targetCurrency: to,
        appliedRate: 1,
        rateSource: "IDENTITY",
        effectiveDate: opDate
      };
    }

    // 1. Directional pair rate lookup (respects independent HTG->USD vs USD->HTG rates and validFrom/validTo)
    const pairMatch = this.selectApplicablePairRate(pairRates, {
      fromCurrency: from,
      toCurrency: to,
      operationDate: opDate,
      typology
    });

    if (pairMatch) {
      const appliedRate = roundFxRate(pairMatch.rate);
      const convertedAmount = roundMonetaryAmount(roundedOriginal * appliedRate, amountPrecision);
      return {
        originalAmount: roundedOriginal,
        originalCurrency: from,
        convertedAmount,
        targetCurrency: to,
        appliedRate,
        rateId: pairMatch.id,
        rateSource: "EXACT_PAIR",
        typologyUsed: pairMatch.typology,
        effectiveDate: pairMatch.effectiveDate,
        validFrom: pairMatch.validFrom || pairMatch.effectiveDate,
        ...(pairMatch.validTo ? { validTo: pairMatch.validTo } : {})
      };
    }

    // 2. Fallback to daily rate grid (only <= opDate, never future grids!)
    if (allowFallbackGrid && Object.keys(dailyGrids).length > 0) {
      let grid: DailyExchangeRateGrid | undefined = dailyGrids[opDate];
      let rateSource: "DAILY_GRID_EXACT" | "DAILY_GRID_PRIOR" = "DAILY_GRID_EXACT";

      if (!grid) {
        const priorDates = Object.keys(dailyGrids)
          .filter((d) => d <= opDate)
          .sort((a, b) => b.localeCompare(a));
        if (priorDates.length > 0) {
          grid = dailyGrids[priorDates[0]];
          rateSource = "DAILY_GRID_PRIOR";
        }
      }

      if (grid && grid.rates) {
        if (from !== "HTG" && to === "HTG") {
          const gridKey = typology || CURRENCY_TYPOLOGY_MAP[from] || "BRH";
          const rawRate = Number((grid.rates as any)[gridKey] || grid.rates.BRH || 0);
          if (Number.isFinite(rawRate) && rawRate > 0) {
            const appliedRate = roundFxRate(rawRate);
            return {
              originalAmount: roundedOriginal,
              originalCurrency: from,
              convertedAmount: roundMonetaryAmount(roundedOriginal * appliedRate, amountPrecision),
              targetCurrency: to,
              appliedRate,
              rateId: grid.id,
              rateSource,
              typologyUsed: String(gridKey),
              effectiveDate: grid.effectiveDate
            };
          }
        }

        if (from === "HTG" && to !== "HTG") {
          const gridKey =
            typology === "ACHAT_CLIENT"
              ? "VENTE_CLIENT"
              : typology || CURRENCY_TYPOLOGY_MAP[to] || "VENTE_CLIENT";
          const quoteRate = Number((grid.rates as any)[gridKey] || grid.rates.BRH || 0);
          if (Number.isFinite(quoteRate) && quoteRate > 0) {
            const appliedRate = roundFxRate(1 / quoteRate);
            return {
              originalAmount: roundedOriginal,
              originalCurrency: from,
              convertedAmount: roundMonetaryAmount(roundedOriginal / quoteRate, amountPrecision),
              targetCurrency: to,
              appliedRate,
              rateId: grid.id,
              rateSource,
              typologyUsed: String(gridKey),
              effectiveDate: grid.effectiveDate
            };
          }
        }
      }
    }

    throw new FinopsException(
      "NO_APPLICABLE_EXCHANGE_RATE",
      `Aucun taux de change valide trouvé pour ${from} -> ${to} à la date ${opDate}.`
    );
  }

  /**
   * Preserves historical immutability: if an operation already stores its applied FX rate
   * and converted amount, returns the frozen historical conversion without recalculating.
   */
  public static resolveHistoricalOperation(params: {
    originalAmount: number;
    originalCurrency: string;
    targetCurrency: string;
    operationDate: string;
    persistedAppliedRate?: number;
    persistedConvertedAmount?: number;
    pairRates?: ExchangeRate[];
    dailyGrids?: Record<string, DailyExchangeRateGrid>;
    typology?: RateTypology;
  }): ConversionResult {
    const origCurr = (params.originalCurrency || "HTG").toUpperCase();
    const targetCurr = (params.targetCurrency || "HTG").toUpperCase();
    const opDate = normalizeIsoDate(params.operationDate);

    if (
      typeof params.persistedAppliedRate === "number" &&
      Number.isFinite(params.persistedAppliedRate) &&
      params.persistedAppliedRate > 0
    ) {
      const converted =
        typeof params.persistedConvertedAmount === "number" &&
        Number.isFinite(params.persistedConvertedAmount)
          ? roundMonetaryAmount(params.persistedConvertedAmount)
          : roundMonetaryAmount(params.originalAmount * params.persistedAppliedRate);

      return {
        originalAmount: roundMonetaryAmount(params.originalAmount),
        originalCurrency: origCurr,
        convertedAmount: converted,
        targetCurrency: targetCurr,
        appliedRate: roundFxRate(params.persistedAppliedRate),
        rateSource: "HISTORICAL_LOCKED",
        effectiveDate: opDate,
        isHistoricalLocked: true
      };
    }

    return this.convert({
      amount: params.originalAmount,
      fromCurrency: origCurr,
      toCurrency: targetCurr,
      operationDate: opDate,
      typology: params.typology,
      pairRates: params.pairRates,
      dailyGrids: params.dailyGrids
    });
  }
}
