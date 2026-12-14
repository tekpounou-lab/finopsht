import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../lib/firebase", () => ({
  db: null,
  auth: null
}));

import {
  ChartOfAccountsRepository,
  ChartOfAccountItem
} from "../../../repositories/accounting/ChartOfAccountsRepository";
import { ChartOfAccountsGuideEngine } from "../../../services/accounting/ChartOfAccountsGuideEngine";

describe("ChartOfAccounts Dynamic Code Generation & Guided Validation", () => {
  let starterAccounts: ChartOfAccountItem[] = [];

  beforeEach(async () => {
    starterAccounts = await ChartOfAccountsRepository.getAccountsByBusiness("biz_test_coa");
  });

  it("generates the next sequential free code in 10xx, 11xx, 40xx and 60xx without colliding with starter accounts", () => {
    const cashNext = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: starterAccounts,
      classId: "1",
      type: "POSTING",
      prefix: "10"
    });
    expect(cashNext.code).toBe("1030");
    expect(cashNext.suggestedParentCode).toBe("1000");

    const bankNext = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: starterAccounts,
      classId: "1",
      type: "POSTING",
      prefix: "11"
    });
    expect(bankNext.code).toBe("1130");
    expect(bankNext.suggestedParentCode).toBe("1100");

    const salesNext = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: starterAccounts,
      classId: "4",
      type: "POSTING",
      prefix: "40"
    });
    expect(salesNext.code).toBe("4030");
    expect(salesNext.suggestedParentCode).toBe("4000");

    const expNext = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: starterAccounts,
      classId: "6",
      type: "POSTING",
      prefix: "60"
    });
    expect(expNext.code).toBe("6030");
    expect(expNext.suggestedParentCode).toBe("6000");
  });

  it("prevents standard Class 12 receivables from spilling into sensitive 129x clearing range, while assigning 129x cleanly for Mobile Money", () => {
    const filledReceivables: ChartOfAccountItem[] = [
      ...starterAccounts,
      ...["1220", "1230", "1240", "1250", "1260", "1270", "1280"].map((c) => ({
        id: `acc_${c}`,
        businessId: "biz_test_coa",
        code: c,
        name: `Créance ${c}`,
        classId: "1" as const,
        className: "Classe 1",
        type: "POSTING" as const,
        normalBalance: "DEBIT" as const,
        smartUsage: "business" as const,
        isActive: true
      }))
    ];

    const recNext = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: filledReceivables,
      classId: "1",
      type: "POSTING",
      prefix: "12"
    });
    expect(recNext.code.startsWith("129")).toBe(false);
    expect(recNext.code).toBe("1211");

    const mobileNext = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: starterAccounts,
      classId: "1",
      type: "POSTING",
      prefix: "129"
    });
    expect(mobileNext.code).toBe("1291");
    expect(mobileNext.suggestedParentCode).toBe("1200");
  });

  it("never auto-generates reserved system clearing codes 1910 or 2910 even on empty accounts", () => {
    const gen19 = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: [],
      classId: "1",
      type: "POSTING",
      prefix: "19"
    });
    expect(gen19.code).not.toBe("1910");
    expect(gen19.code).toBe("1920");

    const gen29 = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: [],
      classId: "2",
      type: "POSTING",
      prefix: "29"
    });
    expect(gen29.code).not.toBe("2910");
    expect(gen29.code).toBe("2920");
  });

  it("generates available HEADER hundred-blocks (xx00) without colliding with existing headers", () => {
    const h1 = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: starterAccounts,
      classId: "1",
      type: "HEADER",
      prefix: "15"
    });
    expect(h1.code).toBe("1500");

    // When 1000..1900 are already headers, falls back to 5-digit header
    const fullHeaders: ChartOfAccountItem[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => ({
      id: `acc_1${d}00`,
      businessId: "biz_test_coa",
      code: `1${d}00`,
      name: `HEADER 1${d}00`,
      classId: "1",
      className: "Classe 1",
      type: "HEADER",
      normalBalance: "DEBIT",
      smartUsage: "header",
      isActive: true
    }));

    const hFallback = ChartOfAccountsGuideEngine.generateNextAvailableCode({
      existingAccounts: fullHeaders,
      classId: "1",
      type: "HEADER",
      prefix: "10"
    });
    expect(hFallback.code).toBe("11000");
  });

  it("blocks duplicate code creation, enforces explicit currency on sensitive accounts, and flags semantic mismatches", () => {
    const dupResult = ChartOfAccountsGuideEngine.validateAccountInput({
      accounts: starterAccounts,
      isEditing: false,
      code: "1010",
      name: "Nouvelle Caisse",
      classId: "1",
      type: "POSTING",
      currency: "HTG",
      parentCode: "1000"
    });
    expect(dupResult.isValid).toBe(false);
    expect(dupResult.duplicateError).toContain("1010");

    const editSameCodeResult = ChartOfAccountsGuideEngine.validateAccountInput({
      accounts: starterAccounts,
      isEditing: true,
      editingCode: "1010",
      code: "1010",
      name: "Caisse HTG Guichet Principal",
      classId: "1",
      type: "POSTING",
      currency: "HTG",
      parentCode: "1000"
    });
    expect(editSameCodeResult.isValid).toBe(true);

    const anyCurrencySensitive = ChartOfAccountsGuideEngine.validateAccountInput({
      accounts: starterAccounts,
      isEditing: false,
      code: "1030",
      name: "Caisse Succursale",
      classId: "1",
      type: "POSTING",
      currency: "ANY",
      parentCode: "1000"
    });
    expect(anyCurrencySensitive.isValid).toBe(false);
    expect(anyCurrencySensitive.currencyError).toBeTruthy();

    const mismatch = ChartOfAccountsGuideEngine.validateAccountInput({
      accounts: starterAccounts,
      isEditing: false,
      code: "6030",
      name: "Caisse Delmas USD",
      classId: "6",
      type: "POSTING",
      currency: "USD",
      parentCode: "6000"
    });
    expect(mismatch.semanticWarning?.suggestedTemplateId).toBe("CASH_DRAWER");
  });

  it("rejects duplicate creation in ChartOfAccountsRepository.upsertAccount when createOnly is true", async () => {
    await expect(
      ChartOfAccountsRepository.upsertAccount(
        "biz_test_coa",
        {
          code: "1010",
          name: "Tentative Écrasement",
          classId: "1",
          type: "POSTING",
          currency: "HTG"
        },
        { uid: "u_1", role: "OWNER" },
        { createOnly: true, existingCodes: starterAccounts.map((a) => a.code) }
      )
    ).rejects.toThrow(/existe déjà/i);

    const created = await ChartOfAccountsRepository.upsertAccount(
      "biz_test_coa",
      {
        code: "1030",
        name: "Caisse Delmas HTG",
        classId: "1",
        type: "POSTING",
        currency: "HTG",
        parentCode: "1000"
      },
      { uid: "u_1", role: "OWNER" },
      { createOnly: true, existingCodes: starterAccounts.map((a) => a.code) }
    );
    expect(created.code).toBe("1030");
    expect(created.smartUsage).toBe("business");
    expect(created.normalBalance).toBe("DEBIT");
  });
});
