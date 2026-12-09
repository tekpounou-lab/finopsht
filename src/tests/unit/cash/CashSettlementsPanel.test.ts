import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { summarizeSettlements } from "../../../components/cash/CashSettlementsPanel";
import { CashSettlement } from "../../../types/cash-basis";

describe("CashSettlementsPanel — Règlements de Trésorerie", () => {
  it("1. summarizeSettlements computes HTG and USD CASH_IN, CASH_OUT, and netCents accurately", () => {
    const sample: CashSettlement[] = [
      {
        id: "s1",
        business_id: "biz_1",
        date: "2026-12-08",
        type: "CASH_IN",
        amount_cents: 150000,
        currency: "HTG",
        method: "BANK_TRANSFER",
        reference: "INV-1",
        category: "SALES_COLLECTION",
        created_at: "2026-12-08T00:00:00Z",
        created_by: "u1"
      },
      {
        id: "s2",
        business_id: "biz_1",
        date: "2026-12-08",
        type: "CASH_OUT",
        amount_cents: 45000,
        currency: "HTG",
        method: "CASH",
        reference: "SUP-1",
        category: "SUPPLIER_PAYMENT",
        created_at: "2026-12-08T00:00:00Z",
        created_by: "u1"
      },
      {
        id: "s3",
        business_id: "biz_1",
        date: "2026-12-08",
        type: "CASH_IN",
        amount_cents: 25000,
        currency: "USD",
        method: "CHECK",
        reference: "INV-USD-1",
        category: "SALES_COLLECTION",
        created_at: "2026-12-08T00:00:00Z",
        created_by: "u1"
      }
    ];

    const summary = summarizeSettlements(sample);
    expect(summary.HTG.cashInCents).toBe(150000);
    expect(summary.HTG.cashOutCents).toBe(45000);
    expect(summary.HTG.netCents).toBe(105000);
    expect(summary.USD.cashInCents).toBe(25000);
    expect(summary.USD.cashOutCents).toBe(0);
    expect(summary.USD.netCents).toBe(25000);
  });

  it("2. CashSettlementsPanel delegates persistence exclusively to CashSettlementRepository (no direct Firestore writes)", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/cash/CashSettlementsPanel.tsx"),
      "utf-8"
    );
    expect(src).toContain("CashSettlementRepository.getByBusiness");
    expect(src).toContain("CashSettlementRepository.save");
    expect(src).not.toMatch(/\b(setDoc|addDoc|updateDoc|deleteDoc)\b/);
  });

  it("3. CashConsole integrates CashSettlementsPanel under SETTLEMENTS tab", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/cash/CashConsole.tsx"),
      "utf-8"
    );
    expect(src).toContain("CashSettlementsPanel");
    expect(src).toContain('"SETTLEMENTS"');
  });
});
