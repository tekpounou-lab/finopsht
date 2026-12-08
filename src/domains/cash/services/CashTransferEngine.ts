import {
  InternalTransfer,
  TransferSourceType,
  TransferDestinationType
} from "../../../types/cashManagement";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { safeFetchJson } from "../../../utils/safeFetch";

export interface TransferUserContext {
  id: string;
  name: string;
  role: string;
  branch_id?: string;
  branchId?: string;
  operational_profile?: string;
}

export interface FundSafeParams {
  safeId: string;
  safeName: string;
  currency: "HTG" | "USD";
  amountCents: number;
  fundingCategory: "BANK_WITHDRAWAL" | "INTER_SAFE" | "OWNER_INJECTION" | "TILL_RELIEF";
  sourceId: string;
  sourceName: string;
  bankReference?: string;
  debitAccountCode: string;
  debitAccountName: string;
  creditAccountCode: string;
  creditAccountName: string;
  description: string;
  autoExecute?: boolean;
}

/**
 * P0-2.4: Backend-routed Internal Transfer Client Adapter (STT / TTS / STS / Safe Funding).
 * Eliminates all direct Client SDK mutations on internal_transfers, cash_tills, branch_safes, and ledger_transactions.
 */
export class CashTransferEngine {
  static async initiateTransfer(
    businessId: string,
    branchId: string,
    source: { type: TransferSourceType; id: string; name: string },
    destination: { type: TransferDestinationType; id: string; name: string },
    amountCents: number,
    currency: "HTG" | "USD",
    description: string,
    user: TransferUserContext,
    options?: {
      debitAccountCode?: string;
      debitAccountName?: string;
      creditAccountCode?: string;
      creditAccountName?: string;
      bankReference?: string;
      fundingCategory?: "BANK_WITHDRAWAL" | "INTER_SAFE" | "OWNER_INJECTION" | "TILL_RELIEF";
    }
  ): Promise<InternalTransfer> {
    const idempotencyKey = `xfer_req_${businessId}_${Date.now()}`;
    const res = await safeFetchJson<{ success: boolean; transfer: InternalTransfer }>(
      "/api/transfers/internal/request",
      {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: JSON.stringify({
          businessId,
          branchId,
          sourceType: source.type,
          sourceId: source.id,
          sourceName: source.name,
          destinationType: destination.type,
          destinationId: destination.id,
          destinationName: destination.name,
          amountCents,
          currency,
          reason: description,
          initiatorRole: user?.role,
          operationalProfile: user?.operational_profile,
          idempotencyKey,
          ...options
        })
      }
    );
    if (!res?.transfer) {
      throw new FinopsException("TRANSFER_REQUEST_FAILED", "Réponse serveur invalide lors de la demande de transfert.");
    }
    return res.transfer;
  }

  static async fundSafe(
    businessId: string,
    branchId: string,
    params: FundSafeParams,
    user: TransferUserContext
  ): Promise<InternalTransfer> {
    if (params.autoExecute) {
      throw new FinopsException(
        "MAKER_CHECKER_VIOLATION",
        "Auto-exécution interdite : toute alimentation de coffre doit être créée en attente (PENDING_APPROVAL) et approuvée par un tiers habilité."
      );
    }

    let sourceType: TransferSourceType = "BANK";
    if (params.fundingCategory === "INTER_SAFE") sourceType = "SAFE";
    else if (params.fundingCategory === "OWNER_INJECTION") sourceType = "EQUITY_INJECTION";
    else if (params.fundingCategory === "TILL_RELIEF") sourceType = "TILL";

    const idempotencyKey = `xfer_fund_${businessId}_${params.safeId}_${Date.now()}`;
    const res = await safeFetchJson<{ success: boolean; transfer: InternalTransfer }>(
      "/api/transfers/internal/fund-safe",
      {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: JSON.stringify({
          businessId,
          branchId,
          safeId: params.safeId,
          sourceType,
          sourceIdentifier: params.sourceId,
          amountCents: params.amountCents,
          currency: params.currency,
          reason: params.description,
          debitAccountCode: params.debitAccountCode,
          creditAccountCode: params.creditAccountCode,
          referenceNumber: params.bankReference,
          initiatorRole: user?.role,
          operationalProfile: user?.operational_profile,
          idempotencyKey
        })
      }
    );
    if (!res?.transfer) {
      throw new FinopsException("SAFE_FUNDING_FAILED", "Réponse serveur invalide lors de l'alimentation de coffre.");
    }
    return res.transfer;
  }

  static async approveAndExecuteTransfer(
    transferOrId: InternalTransfer | string,
    approverOrId: TransferUserContext | string,
    _approverName?: string,
    approverRole?: string
  ): Promise<any> {
    const transferId = typeof transferOrId === "string" ? transferOrId : transferOrId.id;
    const businessId = typeof transferOrId === "string" ? undefined : transferOrId.business_id;
    const role = typeof approverOrId === "string" ? approverRole : approverOrId?.role;
    const profile = typeof approverOrId === "string" ? undefined : approverOrId?.operational_profile;
    const idempotencyKey = `xfer_app_${transferId}_${Date.now()}`;

    const res = await safeFetchJson<{ success: boolean; transfer: InternalTransfer; [key: string]: any }>(
      `/api/transfers/internal/${encodeURIComponent(transferId)}/approve`,
      {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: JSON.stringify({
          ...(businessId ? { businessId } : {}),
          approverRole: role,
          operationalProfile: profile,
          idempotencyKey
        })
      }
    );
    if (!res?.transfer) {
      throw new FinopsException("TRANSFER_APPROVE_FAILED", "Réponse serveur invalide lors de l'approbation.");
    }
    return res;
  }

  static async rejectTransfer(
    transfer: InternalTransfer,
    rejector: TransferUserContext,
    reason: string
  ): Promise<InternalTransfer> {
    const idempotencyKey = `xfer_rej_${transfer.id}_${Date.now()}`;
    const res = await safeFetchJson<{ success: boolean; transfer: InternalTransfer }>(
      `/api/transfers/internal/${encodeURIComponent(transfer.id)}/reject`,
      {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: JSON.stringify({
          businessId: transfer.business_id,
          rejectionReason: reason,
          approverRole: rejector?.role,
          operationalProfile: rejector?.operational_profile,
          idempotencyKey
        })
      }
    );
    if (!res?.transfer) {
      throw new FinopsException("TRANSFER_REJECT_FAILED", "Réponse serveur invalide lors du rejet.");
    }
    return res.transfer;
  }

  static async requestTransfer(params: {
    business_id: string;
    branch_id?: string;
    source_id: string;
    destination_id: string;
    amount_cents: number;
    currency: "HTG" | "USD";
    initiator_id: string;
    initiator_name: string;
    initiator_role?: string;
    initiator_profile?: string;
    description: string;
    debit_account_code?: string;
    credit_account_code?: string;
  }): Promise<InternalTransfer> {
    const idempotencyKey = `xfer_req_${params.business_id}_${Date.now()}`;
    const res = await safeFetchJson<{ success: boolean; transfer: InternalTransfer }>(
      "/api/transfers/internal/request",
      {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: JSON.stringify({
          businessId: params.business_id,
          branchId: params.branch_id,
          sourceId: params.source_id,
          destinationId: params.destination_id,
          amountCents: params.amount_cents,
          currency: params.currency,
          reason: params.description,
          initiatorRole: params.initiator_role,
          operationalProfile: params.initiator_profile,
          debitAccountCode: params.debit_account_code,
          creditAccountCode: params.credit_account_code,
          idempotencyKey
        })
      }
    );
    if (!res?.transfer) {
      throw new FinopsException("TRANSFER_REQUEST_FAILED", "Réponse serveur invalide lors de la demande de transfert.");
    }
    return res.transfer;
  }
}
