import { beforeAll, describe, expect, it } from "vitest";
import {
  CentralCurrencyConversionService,
  roundMonetaryAmount
} from "../../../services/currency/CentralCurrencyConversionService";
import { ExchangeRateAdminService } from "../../../domains/currency/services/ExchangeRateAdminService";
import { ExchangeRate } from "../../../repositories/CurrencyRateRepository";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

function makePairRate(overrides: Partial<ExchangeRate>): ExchangeRate {
  return {
    id: "rate_1",
    businessId: "biz-1",
    fromCurrency: "USD",
    toCurrency: "HTG",
    typology: "BRH",
    rate: 134.25,
    effectiveDate: "2026-03-01",
    validFrom: "2026-03-01",
    source: "official_brh",
    actorId: "user-1",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    ...overrides
  };
}

function createMockAdminDb() {
  const store = new Map<string, Record<string, any>>();
  const adminDb = {
    collection(colName: string) {
      return {
        doc(docId: string) {
          const path = `${colName}/${docId}`;
          return {
            id: docId,
            path,
            async get() {
              const d = store.get(path);
              return {
                id: docId,
                exists: Boolean(d),
                data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined)
              };
            }
          };
        }
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const writes: Array<{ path: string; data: any }> = [];
      const tx = {
        async get(ref: any) {
          return ref.get();
        },
        set(ref: any, data: any) {
          writes.push({ path: ref.path, data: JSON.parse(JSON.stringify(data)) });
        },
        update(ref: any, data: any) {
          writes.push({ path: ref.path, data: JSON.parse(JSON.stringify(data)) });
        }
      };
      const res = await fn(tx);
      writes.forEach((w) => store.set(w.path, w.data));
      return res;
    }
  };
  return { adminDb, store };
}

const ownerActor: AuthenticatedUser = {
  uid: "owner-1",
  role: "OWNER",
  business_id: "biz-1",
  branch_id: "branch-main",
  isSuperAdmin: false
};

describe("Sprint 10 — Central Exchange Rates & Conversion", () => {
  beforeAll(() => {
    process.env.FORENSIC_HMAC_SECRET_V2 = "test-secret-key-for-hmac-v2-at-least-32-chars";
  });

  it("converts USD -> HTG and HTG -> USD with independent directional rates (not forced inverse)", () => {
    const pairRates: ExchangeRate[] = [
      makePairRate({
        id: "usd_htg_mar",
        fromCurrency: "USD",
        toCurrency: "HTG",
        rate: 132.0,
        validFrom: "2026-03-01"
      }),
      makePairRate({
        id: "htg_usd_mar",
        fromCurrency: "HTG",
        toCurrency: "USD",
        rate: 0.007326, // Independent from 1 / 132.0 (= 0.007576)
        validFrom: "2026-03-01"
      })
    ];

    const usdToHtg = CentralCurrencyConversionService.convert({
      amount: 100,
      fromCurrency: "USD",
      toCurrency: "HTG",
      operationDate: "2026-03-10",
      pairRates
    });
    expect(usdToHtg.appliedRate).toBe(132);
    expect(usdToHtg.convertedAmount).toBe(13200);
    expect(usdToHtg.rateSource).toBe("EXACT_PAIR");

    const htgToUsd = CentralCurrencyConversionService.convert({
      amount: 13650,
      fromCurrency: "HTG",
      toCurrency: "USD",
      operationDate: "2026-03-10",
      pairRates
    });
    expect(htgToUsd.appliedRate).toBe(0.007326);
    expect(htgToUsd.convertedAmount).toBe(roundMonetaryAmount(13650 * 0.007326, 2));
  });

  it("selects rate by operationDate and rejects missing, expired, or future rates", () => {
    const pairRates: ExchangeRate[] = [
      makePairRate({
        id: "old_expired",
        fromCurrency: "USD",
        toCurrency: "HTG",
        rate: 130.0,
        validFrom: "2026-01-01",
        validTo: "2026-01-31"
      }),
      makePairRate({
        id: "future_rate",
        fromCurrency: "USD",
        toCurrency: "HTG",
        rate: 140.0,
        validFrom: "2026-04-01"
      })
    ];

    // Valid inside Jan window
    const jan = CentralCurrencyConversionService.convert({
      amount: 50,
      fromCurrency: "USD",
      toCurrency: "HTG",
      operationDate: "2026-01-15",
      pairRates,
      allowFallbackGrid: false
    });
    expect(jan.appliedRate).toBe(130);
    expect(jan.convertedAmount).toBe(6500);

    // Gap in Feb -> expired Jan rate & future Apr rate must NOT be used
    expect(() =>
      CentralCurrencyConversionService.convert({
        amount: 50,
        fromCurrency: "USD",
        toCurrency: "HTG",
        operationDate: "2026-02-15",
        pairRates,
        allowFallbackGrid: false
      })
    ).toThrow(/NO_APPLICABLE_EXCHANGE_RATE|Aucun taux de change valide/);

    // Classifies validity statuses accurately
    expect(CentralCurrencyConversionService.classifyRateValidity(pairRates[0], "2026-02-15")).toBe("EXPIRED");
    expect(CentralCurrencyConversionService.classifyRateValidity(pairRates[1], "2026-02-15")).toBe("FUTURE");
    expect(CentralCurrencyConversionService.classifyRateValidity(pairRates[0], "2026-01-15")).toBe("CURRENT");
  });

  it("preserves monetary rounding precision", () => {
    expect(roundMonetaryAmount(10.125, 2)).toBe(10.13);
    expect(roundMonetaryAmount(10.124, 2)).toBe(10.12);

    const res = CentralCurrencyConversionService.convert({
      amount: 33.33,
      fromCurrency: "USD",
      toCurrency: "HTG",
      operationDate: "2026-03-10",
      pairRates: [makePairRate({ rate: 134.335 })]
    });
    expect(res.convertedAmount).toBe(4477.39);
  });

  it("never alters historical operations when central exchange rates change", () => {
    const newCentralRates = [
      makePairRate({ rate: 150.0, validFrom: "2026-03-01" })
    ];
    const historical = CentralCurrencyConversionService.resolveHistoricalOperation({
      originalAmount: 100,
      originalCurrency: "USD",
      targetCurrency: "HTG",
      operationDate: "2026-03-05",
      persistedAppliedRate: 131.5,
      persistedConvertedAmount: 13150,
      pairRates: newCentralRates
    });

    expect(historical.isHistoricalLocked).toBe(true);
    expect(historical.rateSource).toBe("HISTORICAL_LOCKED");
    expect(historical.appliedRate).toBe(131.5);
    expect(historical.convertedAmount).toBe(13150);
  });

  it("persists directional pair rates via backend with RBAC, branch scope, and validation", async () => {
    const { adminDb, store } = createMockAdminDb();

    const { rateRecord } = await ExchangeRateAdminService.savePairRate({
      adminDb,
      actor: ownerActor,
      idempotencyKey: "fx-save-1",
      body: {
        businessId: "biz-1",
        branchId: "branch-main",
        fromCurrency: "HTG",
        toCurrency: "USD",
        typology: "VENTE_CLIENT",
        rate: 0.007326,
        effectiveDate: "2026-03-01",
        validFrom: "2026-03-01",
        validTo: "2026-03-31",
        source: "official_brh"
      }
    });

    expect(rateRecord.fromCurrency).toBe("HTG");
    expect(rateRecord.toCurrency).toBe("USD");
    expect(rateRecord.source).toBe("official_brh");
    expect(store.get(`exchange_rates/${rateRecord.id}`)).toBeDefined();

    // AUDITOR denied
    await expect(
      ExchangeRateAdminService.savePairRate({
        adminDb,
        actor: { uid: "aud-1", role: "AUDITOR", business_id: "biz-1", isSuperAdmin: false },
        idempotencyKey: "fx-aud",
        body: {
          businessId: "biz-1",
          fromCurrency: "USD",
          toCurrency: "HTG",
          rate: 135,
          effectiveDate: "2026-03-01"
        }
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN_ROLE" });

    // Invalid validity range denied
    await expect(
      ExchangeRateAdminService.savePairRate({
        adminDb,
        actor: ownerActor,
        idempotencyKey: "fx-bad-dates",
        body: {
          businessId: "biz-1",
          fromCurrency: "USD",
          toCurrency: "HTG",
          rate: 135,
          effectiveDate: "2026-03-10",
          validFrom: "2026-03-10",
          validTo: "2026-03-01"
        }
      })
    ).rejects.toMatchObject({ code: "INVALID_RATE_PERIOD" });
  });
});
