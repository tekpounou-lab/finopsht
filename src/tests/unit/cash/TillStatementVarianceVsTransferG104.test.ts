import { describe, it, expect } from "vitest";
import { buildTillStatement } from "../../../domains/cash/services/TillStatementService";

describe("G1-04 — TillStatementService 1910 Internal Transfer vs 1910/2910 Cash Variance", () => {
  const till: any = {
    id: "till-1",
    name: "Guichet 1 HTG",
    code: "TILL-01",
    business_id: "biz-1",
    branch_id: "br-1",
    currency: "HTG",
    linked_account_code: "1111",
    status: "OPEN",
  };

  it("distinguishes GL internal transfers on 1910 (TRF- / INT-TRF- / transferId / transferType) from overage (1910) and shortage (2910) variances", () => {
    const ledgerTransactions: any[] = [
      {
        id: "gl-trf-1",
        business_id: "biz-1",
        branch_id: "br-1",
        status: "POSTED",
        currency: "HTG",
        amount_cents: 500000,
        debit_account: "1111",
        credit_account: "1910",
        category: "INTERNAL_TRANSFER",
        reference: "TRF-001",
        date: "2026-12-14",
        metadata: { tillId: "till-1", transferId: "trf-1" },
      },
      {
        id: "gl-trf-2",
        business_id: "biz-1",
        branch_id: "br-1",
        status: "POSTED",
        currency: "HTG",
        amount_cents: 200000,
        debit_account: "1910",
        credit_account: "1111",
        category: "TRANSFER",
        reference: "INT-TRF-002",
        date: "2026-12-14",
        metadata: { tillId: "till-1", transferType: "TTS" },
      },
      {
        id: "gl-var-over",
        business_id: "biz-1",
        branch_id: "br-1",
        status: "POSTED",
        currency: "HTG",
        amount_cents: 25000,
        debit_account: "1111",
        credit_account: "1910",
        category: "CASH_VARIANCE",
        reference: "VAR-OVER-1",
        date: "2026-12-14",
        metadata: { tillId: "till-1", varianceType: "OVERAGE" },
      },
      {
        id: "gl-var-short",
        business_id: "biz-1",
        branch_id: "br-1",
        status: "POSTED",
        currency: "HTG",
        amount_cents: 10000,
        debit_account: "2910",
        credit_account: "1111",
        category: "CASH_VARIANCE",
        reference: "VAR-SHORT-1",
        date: "2026-12-14",
        metadata: { tillId: "till-1", varianceType: "SHORTAGE" },
      },
    ];

    const statement = buildTillStatement({
      till,
      ledgerTransactions,
      tellerTransactions: [],
      internalTransfers: [],
      page: 1,
      pageSize: 50,
    });

    const trf1 = statement.movements.find((m) => m.id === "gl-trf-1");
    const trf2 = statement.movements.find((m) => m.id === "gl-trf-2");
    const overRow = statement.movements.find((m) => m.id === "gl-var-over");
    const shortRow = statement.movements.find((m) => m.id === "gl-var-short");

    expect(trf1?.type).toBe("STT");
    expect(trf1?.sourceType).toBe("INTERNAL_TRANSFER");
    expect(trf1?.code).toBe("STT");
    expect(trf2?.type).toBe("TTS");
    expect(trf2?.sourceType).toBe("INTERNAL_TRANSFER");
    expect(trf2?.code).toBe("TTS");
    expect(overRow?.type).toBe("VARIANCE");
    expect(overRow?.code).toBe("VARIANCE_OVERAGE_1910");
    expect(shortRow?.type).toBe("VARIANCE");
    expect(shortRow?.code).toBe("VARIANCE_SHORTAGE_2910");
  });
});
