import { CustomerTransfer, CashTill, TillSession } from "../../../types/cashManagement";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { safeFetchJson } from "../../../utils/safeFetch";

export interface PayoutParams {
  businessId: string;
  branchId: string;
  operatorBranchId?: string;
  transferId: string;
  tillId: string;
  sessionId: string;
  operatorId: string;
  operatorName: string;
  operatorRole?: string;
  idDocument: string;
  notes?: string;
  businessDate?: string;
}

export interface AuthenticatedUserContext {
  id: string;
  name: string;
  role?: string;
  branch_id?: string;
  branchId?: string;
  operational_profile?: string;
  operationalProfile?: string;
}

export class TransferPayoutEngine {
  /**
   * Validates if a transfer is eligible for payout at a specific till.
   */
  public static async validatePayoutEligibility(
    transfer: CustomerTransfer,
    till: CashTill,
    session: TillSession
  ): Promise<void> {
    if (transfer.status !== "READY_FOR_PAYOUT") {
      throw new FinopsException(
        "INVALID_TRANSFER_STATUS",
        `Le transfert [${transfer.reference}] n'est pas prêt pour le paiement (Statut: ${transfer.status}).`
      );
    }

    if (session.status !== "ACTIVE") {
      throw new FinopsException(
        "SESSION_NOT_ACTIVE",
        "Une session de caisse active est requise pour effectuer un paiement."
      );
    }

    if (till.currency !== transfer.currency) {
      throw new FinopsException(
        "CURRENCY_MISMATCH",
        `Incohérence de devise : Le transfert est en ${transfer.currency} mais cette caisse est en ${till.currency}.`
      );
    }

    if (till.balance_cents < transfer.amount_cents) {
      throw new FinopsException(
        "INSUFFICIENT_FUNDS",
        `Encaisse insuffisante dans la caisse pour payer ce transfert (${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency} requis).`
      );
    }
  }

  /**
   * P0-2.4: Delegates transfer payout exclusively to backend /api/transfers/payout.
   */
  public static async executePayout(
    params: PayoutParams,
    authenticatedUser?: AuthenticatedUserContext
  ): Promise<CustomerTransfer> {
    if (!authenticatedUser || !authenticatedUser.id) {
      throw new FinopsException(
        "AUTHENTICATION_REQUIRED",
        "Un identifiant d'opérateur authentifié valide est obligatoire pour valider cette opération de paiement."
      );
    }

    const res = await safeFetchJson<{
      success: boolean;
      transfer: CustomerTransfer;
    }>("/api/transfers/payout", {
      method: "POST",
      headers: {
        "x-idempotency-key": `payout_${params.transferId}_${Date.now()}`
      },
      body: JSON.stringify(params)
    });

    if (!res?.transfer) {
      throw new FinopsException(
        "TRANSFER_PAYOUT_FAILED",
        "Réponse serveur invalide lors du paiement du transfert."
      );
    }

    return res.transfer;
  }
}
