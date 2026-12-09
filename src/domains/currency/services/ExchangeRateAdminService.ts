import { FinopsException } from "../../../modules/runtime/FinopsException";
import { FinancialTransactionContext } from "../../accounting/security/FinancialTransactionContext";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import {
  DailyExchangeRateGrid,
  DEFAULT_RATE_GRID_VALUES,
  RateTypology
} from "../../../repositories/CurrencyRateRepository";

const SUPPORTED_CURRENCIES = new Set(["HTG", "USD", "CAD", "EUR", "DOP"]);
const VALID_RATE_SOURCES = new Set(["official_brh", "brh", "manual", "auto_inherited", "external"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DirectionalExchangeRateRecord {
  id: string;
  businessId: string;
  branchId?: string;
  fromCurrency: "HTG" | "USD" | "CAD" | "EUR" | "DOP";
  toCurrency: "HTG" | "USD" | "CAD" | "EUR" | "DOP";
  typology: RateTypology;
  rate: number;
  effectiveDate: string;
  validFrom: string;
  validTo?: string;
  source: "official_brh" | "brh" | "manual" | "auto_inherited" | "external";
  justification?: string;
  actorId: string;
  createdAt: string;
  updatedAt: string;
}

export class ExchangeRateAdminService {
  /**
   * Persists a directional currency pair rate (e.g. USD->HTG or HTG->USD independently)
   * with explicit effectiveDate and optional validTo validity window.
   */
  public static async savePairRate(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
  }): Promise<{ replayed: boolean; rateRecord: DirectionalExchangeRateRecord }> {
    const { adminDb, actor, idempotencyKey, body } = params;
    const businessId = String(body?.businessId || body?.business_id || "").trim();
    const branchId = body?.branchId ? String(body.branchId).trim() : undefined;
    const fromCurrency = String(body?.fromCurrency || "").trim().toUpperCase();
    const toCurrency = String(body?.toCurrency || "").trim().toUpperCase();
    const typology = String(body?.typology || "BRH").trim().toUpperCase() as RateTypology;
    const rate = Number(body?.rate);
    const effectiveDate = String(body?.effectiveDate || body?.validFrom || "").trim();
    const validFrom = String(body?.validFrom || effectiveDate).trim();
    const validTo = body?.validTo ? String(body.validTo).trim() : undefined;
    const rawSource = String(body?.source || "manual").trim().toLowerCase();
    const source = (VALID_RATE_SOURCES.has(rawSource)
      ? rawSource
      : "manual") as DirectionalExchangeRateRecord["source"];
    const justification = body?.justification ? String(body.justification).trim() : undefined;

    if (!businessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }
    if (!SUPPORTED_CURRENCIES.has(fromCurrency) || !SUPPORTED_CURRENCIES.has(toCurrency)) {
      throw new FinopsException(
        "INVALID_CURRENCY_PAIR",
        `Unsupported currency pair ${fromCurrency}/${toCurrency}.`
      );
    }
    if (fromCurrency === toCurrency) {
      throw new FinopsException(
        "INVALID_CURRENCY_PAIR",
        "fromCurrency and toCurrency must be different for directional FX rates."
      );
    }
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new FinopsException(
        "INVALID_EXCHANGE_RATE",
        "Exchange rate must be a finite strictly positive number (> 0)."
      );
    }
    if (!ISO_DATE_RE.test(effectiveDate) || !ISO_DATE_RE.test(validFrom)) {
      throw new FinopsException(
        "INVALID_RATE_DATE",
        "effectiveDate and validFrom must use YYYY-MM-DD format."
      );
    }
    if (validTo && !ISO_DATE_RE.test(validTo)) {
      throw new FinopsException("INVALID_RATE_DATE", "validTo must use YYYY-MM-DD format.");
    }
    if (validTo && validFrom > validTo) {
      throw new FinopsException(
        "INVALID_RATE_PERIOD",
        "validFrom cannot be after validTo."
      );
    }

    const rateId = String(
      body?.id || `${businessId}_${fromCurrency}_${toCurrency}_${validFrom}_${typology}`
    ).trim();

    const { replayed, result } = await FinancialTransactionContext.execute({
      adminDb,
      authorization: {
        actor,
        operation: "LEDGER_WRITE",
        targetBusinessId: businessId,
        targetBranchId: branchId
      },
      operationName: "EXCHANGE_RATE_PAIR_SAVE",
      idempotencyKey,
      requestPayload: {
        rateId,
        businessId,
        fromCurrency,
        toCurrency,
        typology,
        rate,
        validFrom,
        validTo: validTo || null,
        source
      },
      prepareReads: async (transaction) => {
        const rateRef = adminDb.collection("exchange_rates").doc(rateId);
        const rateSnap = await transaction.get(rateRef);
        return { rateRef, rateSnap };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const existing = reads.rateSnap?.exists ? reads.rateSnap.data() : null;
        if (existing) {
          const existingBiz = existing.businessId || existing.business_id;
          if (existingBiz && existingBiz !== auth.businessId) {
            throw new FinopsException(
              "TENANT_ISOLATION_VIOLATION",
              "Exchange rate belongs to another business."
            );
          }
          if (
            auth.role === "MANAGER" &&
            existing.branchId &&
            actor?.branch_id &&
            existing.branchId !== actor.branch_id
          ) {
            throw new FinopsException(
              "FORBIDDEN_BRANCH_ACCESS",
              "Manager cannot modify exchange rates outside their assigned branch."
            );
          }
        }

        const roundedRate = Math.round(rate * 1_000_000) / 1_000_000;
        const record: DirectionalExchangeRateRecord = {
          id: rateId,
          businessId: auth.businessId,
          ...(branchId ? { branchId } : {}),
          fromCurrency: fromCurrency as DirectionalExchangeRateRecord["fromCurrency"],
          toCurrency: toCurrency as DirectionalExchangeRateRecord["toCurrency"],
          typology,
          rate: roundedRate,
          effectiveDate,
          validFrom,
          ...(validTo ? { validTo } : {}),
          source,
          ...(justification ? { justification } : {}),
          actorId: auth.uid,
          createdAt: existing?.createdAt || serverIsoDate,
          updatedAt: serverIsoDate
        };

        transaction.set(reads.rateRef, record, { merge: false });

        return {
          result: { rateRecord: record },
          audit: {
            action: existing ? "EXCHANGE_RATE_UPDATED" : "EXCHANGE_RATE_CREATED",
            referenceId: rateId,
            status: "SUCCESS",
            details: `Exchange rate ${fromCurrency}->${toCurrency} = ${roundedRate} (${source}, validFrom=${validFrom}${validTo ? `, validTo=${validTo}` : ""})`,
            metadata: {
              fromCurrency,
              toCurrency,
              typology,
              rate: roundedRate,
              validFrom,
              validTo: validTo || null,
              source
            }
          }
        };
      }
    });

    return {
      replayed,
      rateRecord: result.rateRecord
    };
  }

  /**
   * Persists the daily exchange rate grid atomically via backend RBAC + audit.
   */
  public static async saveDailyRateGrid(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
  }): Promise<{ replayed: boolean; grid: DailyExchangeRateGrid }> {
    const { adminDb, actor, idempotencyKey, body } = params;
    const businessId = String(body?.businessId || body?.business_id || "").trim();
    const effectiveDate = String(body?.effectiveDate || "").trim();
    const allowHistoricalOverride = Boolean(body?.allowHistoricalOverride);
    const rawRates = body?.rates || {};

    if (!businessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }
    if (!ISO_DATE_RE.test(effectiveDate)) {
      throw new FinopsException("INVALID_RATE_DATE", "effectiveDate must use YYYY-MM-DD format.");
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    if (!allowHistoricalOverride && effectiveDate < todayStr) {
      throw new FinopsException(
        "HISTORICAL_RATE_IMMUTABLE",
        "Cannot modify historical exchange rate grids."
      );
    }

    const validatedRates: DailyExchangeRateGrid["rates"] = {
      ...DEFAULT_RATE_GRID_VALUES,
      LOCAL: 1.0
    };
    for (const [k, v] of Object.entries(rawRates)) {
      if (k === "LOCAL") continue;
      const num = Number(v);
      if (!Number.isFinite(num) || num <= 0) {
        throw new FinopsException(
          "INVALID_EXCHANGE_RATE",
          `Rate value for ${k} must be strictly positive (> 0).`
        );
      }
      (validatedRates as any)[k] = Math.round(num * 10000) / 10000;
    }
    validatedRates.LOCAL = 1.0;

    const docId = `fx_grid_${businessId}_${effectiveDate}`;

    const { replayed, result } = await FinancialTransactionContext.execute({
      adminDb,
      authorization: {
        actor,
        operation: "LEDGER_WRITE",
        targetBusinessId: businessId
      },
      operationName: "EXCHANGE_RATE_GRID_SAVE",
      idempotencyKey,
      requestPayload: {
        docId,
        businessId,
        effectiveDate,
        rates: validatedRates
      },
      prepareReads: async (transaction) => {
        const gridRef = adminDb.collection("daily_exchange_rate_grids").doc(docId);
        const gridSnap = await transaction.get(gridRef);
        return { gridRef, gridSnap };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const existing = reads.gridSnap?.exists ? reads.gridSnap.data() : null;
        if (existing && existing.businessId && existing.businessId !== auth.businessId) {
          throw new FinopsException(
            "TENANT_ISOLATION_VIOLATION",
            "Daily rate grid belongs to another business."
          );
        }

        const grid: DailyExchangeRateGrid = {
          id: docId,
          businessId: auth.businessId,
          effectiveDate,
          is_inherited: false,
          source: "manual",
          rates: validatedRates,
          actorId: auth.uid,
          updatedAt: serverIsoDate
        };

        transaction.set(reads.gridRef, grid, { merge: false });

        return {
          result: { grid },
          audit: {
            action: existing ? "EXCHANGE_RATE_GRID_UPDATED" : "EXCHANGE_RATE_GRID_CREATED",
            referenceId: docId,
            status: "SUCCESS",
            details: `Daily FX grid ${docId} saved for ${effectiveDate} (BRH=${validatedRates.BRH})`,
            metadata: {
              effectiveDate,
              BRH: validatedRates.BRH,
              ACHAT_CLIENT: validatedRates.ACHAT_CLIENT,
              VENTE_CLIENT: validatedRates.VENTE_CLIENT
            }
          }
        };
      }
    });

    return {
      replayed,
      grid: result.grid
    };
  }
}
