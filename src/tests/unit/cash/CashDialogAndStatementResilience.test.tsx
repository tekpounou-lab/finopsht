import React from "react";
import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { TransactionTypeEditorDialog } from "../../../components/cash/TransactionTypeEditorDialog";
import { TillSessionEngine } from "../../../domains/cash/services/TillSessionEngine";
import { CashManagementRepository } from "../../../repositories/CashManagementRepository";
import * as safeFetchModule from "../../../utils/safeFetch";
import type { CashTill, TellerTransaction } from "../../../types/cashManagement";

describe("Cash Dialog Hooks & Preview Statement Resilience", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("TransactionTypeEditorDialog Rules of Hooks", () => {
    it("declares zero React hooks after `if (!isOpen) return null` and renders cleanly in both closed and open states", () => {
      const sourcePath = path.resolve(
        process.cwd(),
        "src/components/cash/TransactionTypeEditorDialog.tsx"
      );
      const source = fs.readFileSync(sourcePath, "utf8");
      const earlyReturnIdx = source.indexOf("if (!isOpen) return null;");
      expect(earlyReturnIdx).toBeGreaterThan(-1);

      const afterEarlyReturn = source.slice(earlyReturnIdx);
      expect(afterEarlyReturn).not.toMatch(
        /\buse(State|Effect|Memo|Callback|Ref|Context|Reducer|LayoutEffect)\s*\(/
      );

      const closedHtml = renderToStaticMarkup(
        <TransactionTypeEditorDialog
          isOpen={false}
          onClose={() => {}}
          businessId="biz_test_hooks"
          currentRole="OWNER"
          onSaved={() => {}}
          existingTypes={[]}
        />
      );
      expect(closedHtml).toBe("");

      const openHtml = renderToStaticMarkup(
        <TransactionTypeEditorDialog
          isOpen={true}
          onClose={() => {}}
          businessId="biz_test_hooks"
          currentRole="OWNER"
          onSaved={() => {}}
          existingTypes={[]}
        />
      );
      expect(openHtml).toContain("Nouveau Type de Transaction");
    });
  });

  describe("TillSessionEngine.getTillStatement preview 503 read-only fallback", () => {
    const sampleTill: CashTill = {
      id: "till_preview_htg_1",
      business_id: "biz_preview_1",
      branch_id: "branch_1",
      name: "Caisse HTG Test",
      currency: "HTG",
      balance_cents: 250000,
      linked_account_code: "1010",
      linked_account_name: "Caisse HTG",
      status: "OPEN",
      created_at: "2026-06-01T12:00:00.000Z",
      updated_at: "2026-06-15T12:00:00.000Z"
    };

    const sampleTtx: TellerTransaction = {
      id: "ttx_preview_1",
      business_id: "biz_preview_1",
      branch_id: "branch_1",
      till_id: "till_preview_htg_1",
      session_id: "sess_1",
      business_date: "2026-06-15",
      transaction_type_code: "COLLECTION_CLIENT",
      transaction_type_name: "Encaissement Client",
      currency: "HTG",
      amount_cents: 250000,
      flow_behavior: 1,
      debit_account_code: "1010",
      debit_account_name: "Caisse HTG",
      credit_account_code: "1200",
      credit_account_name: "Clients",
      ledger_transaction_id: "gl_preview_1",
      notes: "Encaissement client preview",
      status: "POSTED",
      operator_id: "emp_1",
      operator_name: "Jean Caissier",
      created_at: "2026-06-15T14:00:00.000Z"
    };

    it("reconstructs till statement read-only when preview proxy intercepts HTTP 503", async () => {
      vi.spyOn(safeFetchModule, "safeFetchJson").mockRejectedValueOnce(
        new Error(
          "Backend API momentanément indisponible (503 intercepté par le proxy d'aperçu sur /api/cash/tills/till_preview_htg_1/statement). Dans l'aperçu AI Studio sans identifiants Firebase Admin (WIF Vercel)..."
        )
      );
      const sourcesSpy = vi
        .spyOn(CashManagementRepository, "getTillStatementSources")
        .mockResolvedValueOnce({
          till: sampleTill,
          ledgerTransactions: [],
          tellerTransactions: [sampleTtx],
          internalTransfers: [],
          sessions: []
        });

      const statement = await TillSessionEngine.getTillStatement(
        "till_preview_htg_1",
        "biz_preview_1",
        undefined,
        undefined,
        { sourceFilter: "ALL", page: 1, pageSize: 50, includePeriodComparison: true }
      );

      expect(sourcesSpy).toHaveBeenCalledWith("till_preview_htg_1", "biz_preview_1");
      expect(statement.tillId).toBe("till_preview_htg_1");
      expect(statement.totalInflowsCents).toBe(250000);
      expect(statement.movements.length).toBe(1);
    });

    it("fails closed without fallback on HTTP 403 or domain errors", async () => {
      vi.spyOn(safeFetchModule, "safeFetchJson").mockRejectedValueOnce(
        new Error("FORBIDDEN: Accès refusé à cette caisse.")
      );
      const sourcesSpy = vi.spyOn(CashManagementRepository, "getTillStatementSources");

      await expect(
        TillSessionEngine.getTillStatement("till_preview_htg_1", "biz_preview_1")
      ).rejects.toThrow("FORBIDDEN");

      expect(sourcesSpy).not.toHaveBeenCalled();
    });

    it("fails closed cleanly when preview fallback Firestore read fails (never silently returns 0)", async () => {
      vi.spyOn(safeFetchModule, "safeFetchJson").mockRejectedValueOnce(
        new Error(
          "Backend API momentanément indisponible (503 intercepté par le proxy d'aperçu sur /api/cash/tills/x/statement)."
        )
      );
      vi.spyOn(CashManagementRepository, "getTillStatementSources").mockRejectedValueOnce(
        new Error("permission-denied")
      );

      await expect(
        TillSessionEngine.getTillStatement("till_preview_htg_1", "biz_preview_1")
      ).rejects.toMatchObject({
        code: "TILL_STATEMENT_CALCULATION_FAILED"
      });
    });
  });
});
