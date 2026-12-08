import { describe, it, expect, afterEach, vi } from "vitest";
import { CashTransferEngine } from "../../../domains/cash/services/CashTransferEngine";
import { TransferIntakeEngine } from "../../../domains/cash/services/TransferIntakeEngine";
import { TransferPayoutEngine } from "../../../domains/cash/services/TransferPayoutEngine";
import { CashManagementRepository } from "../../../repositories/CashManagementRepository";
import { BackendAuthorizationService } from "../../../domains/accounting/security/BackendAuthorizationService";
import * as safeFetchModule from "../../../utils/safeFetch";

describe("FINOPS P0-2.4 — Internal Transfers & Remittances Backend Migration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes all CashTransferEngine operations (STT/TTS/STS/fundSafe/approve/reject) via backend APIs", async () => {
    const fetchSpy = vi.spyOn(safeFetchModule, "safeFetchJson").mockResolvedValue({
      success: true,
      transfer: { id: "xfer_1", status: "PENDING_APPROVAL" }
    } as any);

    await CashTransferEngine.initiateTransfer(
      "biz_1",
      "br_1",
      { type: "SAFE", id: "safe_1", name: "Coffre" },
      { type: "TILL", id: "till_1", name: "Guichet" },
      5000,
      "HTG",
      "Approvisionnement STT",
      { id: "u_1", name: "Manager", role: "MANAGER" }
    );
    expect(fetchSpy.mock.calls[0][0]).toBe("/api/transfers/internal/request");

    await CashTransferEngine.fundSafe(
      "biz_1",
      "br_1",
      {
        safeId: "safe_1",
        safeName: "Coffre",
        currency: "HTG",
        amountCents: 10000,
        fundingCategory: "BANK_WITHDRAWAL",
        sourceId: "bank_1",
        sourceName: "Banque",
        debitAccountCode: "1020",
        debitAccountName: "Coffre",
        creditAccountCode: "1010",
        creditAccountName: "Banque",
        description: "Retrait banque"
      },
      { id: "u_1", name: "Owner", role: "OWNER" }
    );
    expect(fetchSpy.mock.calls[1][0]).toBe("/api/transfers/internal/fund-safe");

    await expect(
      CashTransferEngine.fundSafe(
        "biz_1",
        "br_1",
        {
          safeId: "safe_1",
          safeName: "Coffre",
          currency: "HTG",
          amountCents: 10000,
          fundingCategory: "BANK_WITHDRAWAL",
          sourceId: "bank_1",
          sourceName: "Banque",
          debitAccountCode: "1020",
          debitAccountName: "Coffre",
          creditAccountCode: "1010",
          creditAccountName: "Banque",
          description: "Auto exec test",
          autoExecute: true
        },
        { id: "u_1", name: "Owner", role: "OWNER" }
      )
    ).rejects.toThrow(/Auto-exécution interdite|MAKER_CHECKER_VIOLATION/i);

    await CashTransferEngine.approveAndExecuteTransfer("xfer_1", {
      id: "u_2",
      name: "Owner",
      role: "OWNER"
    });
    expect(fetchSpy.mock.calls[2][0]).toBe("/api/transfers/internal/xfer_1/approve");

    await CashTransferEngine.rejectTransfer(
      { id: "xfer_1", business_id: "biz_1" } as any,
      { id: "u_2", name: "Owner", role: "OWNER" },
      "Montant incorrect"
    );
    expect(fetchSpy.mock.calls[3][0]).toBe("/api/transfers/internal/xfer_1/reject");
  });

  it("routes TransferIntakeEngine and TransferPayoutEngine via backend APIs and disables CashManagementRepository.saveTransfer", async () => {
    const fetchSpy = vi.spyOn(safeFetchModule, "safeFetchJson").mockResolvedValue({
      success: true,
      transfer: { id: "trf_1", status: "READY_FOR_PAYOUT" },
      intakeGlTxId: "gl_1"
    } as any);

    await TransferIntakeEngine.recordInboundTransfer(
      {
        businessId: "biz_1",
        branchId: "br_1",
        senderName: "Alice",
        beneficiaryName: "Bob",
        amountCents: 10000,
        currency: "HTG",
        operatorId: "u_1",
        operatorName: "Teller"
      },
      { id: "u_1", name: "Teller", role: "SENIOR_TELLER" }
    );
    expect(fetchSpy.mock.calls[0][0]).toBe("/api/transfers/intake");

    await TransferPayoutEngine.executePayout(
      {
        businessId: "biz_1",
        branchId: "br_1",
        transferId: "trf_1",
        tillId: "till_1",
        sessionId: "sess_1",
        operatorId: "u_1",
        operatorName: "Teller",
        idDocument: "NIF-123"
      },
      { id: "u_1", name: "Teller", role: "SENIOR_TELLER" }
    );
    expect(fetchSpy.mock.calls[1][0]).toBe("/api/transfers/payout");

    await expect(CashManagementRepository.saveTransfer({ id: "xfer_1" } as any)).rejects.toThrow(
      /INTERNAL_TRANSFER_CLIENT_WRITE_DISABLED/
    );
  });

  it("enforces HEAD_TELLER, MASTER_HEAD_TELLER, AUDITOR, unknown role, and Maker-Checker rules", () => {
    for (const deniedRole of ["HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "AUDITOR", "UNKNOWN_ROLE"]) {
      for (const op of ["TRANSFER_APPROVE", "TRANSFER_REJECT"] as const) {
        expect(() =>
          BackendAuthorizationService.authorize({
            actor: {
              uid: "u_denied",
              role: deniedRole,
              business_id: "biz_1",
              branch_id: "br_1",
              isSuperAdmin: false
            },
            operation: op,
            targetBusinessId: "biz_1",
            targetBranchId: "br_1",
            initiatorUid: "u_other",
            requireMakerChecker: true
          })
        ).toThrow();
      }
    }

    // Maker-Checker self-approval denied even for OWNER
    expect(() =>
      BackendAuthorizationService.authorize({
        actor: {
          uid: "u_owner",
          role: "OWNER",
          business_id: "biz_1",
          isSuperAdmin: false
        },
        operation: "TRANSFER_APPROVE",
        targetBusinessId: "biz_1",
        initiatorUid: "u_owner",
        requireMakerChecker: true
      })
    ).toThrow(/Maker-Checker/i);
  });
});
