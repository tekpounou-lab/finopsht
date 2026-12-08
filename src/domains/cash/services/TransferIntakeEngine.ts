import { CustomerTransfer, CurrencyCode } from "../../../types/cashManagement";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { safeFetchJson } from "../../../utils/safeFetch";

export interface InboundTransferParams {
  businessId: string;
  branchId: string;
  senderName: string;
  senderPhone?: string;
  senderCountry?: string;
  beneficiaryName: string;
  beneficiaryPhone?: string;
  amountCents: number;
  currency: CurrencyCode;
  tillId?: string;
  sessionId?: string;
  operatorId: string;
  operatorName: string;
  notes?: string;
  businessDate?: string;
}

export interface AuthenticatedUserContext {
  id: string;
  name: string;
  role?: string;
  operational_profile?: string;
  operationalProfile?: string;
}

export class TransferIntakeEngine {
  /**
   * P0-2.4: Delegates customer remittance intake exclusively to backend /api/transfers/intake.
   */
  public static async recordInboundTransfer(
    params: InboundTransferParams,
    authenticatedUser: AuthenticatedUserContext
  ): Promise<{ transfer: CustomerTransfer; intakeGlTxId: string }> {
    if (!authenticatedUser || !authenticatedUser.id) {
      throw new FinopsException(
        "AUTHENTICATION_REQUIRED",
        "Un identifiant d'opérateur authentifié est obligatoire pour enregistrer un transfert d'entrée."
      );
    }

    const res = await safeFetchJson<{
      success: boolean;
      transfer: CustomerTransfer;
      intakeGlTxId: string;
    }>("/api/transfers/intake", {
      method: "POST",
      headers: {
        "x-idempotency-key": `intake_${params.businessId}_${Date.now()}`
      },
      body: JSON.stringify(params)
    });

    if (!res?.transfer) {
      throw new FinopsException(
        "TRANSFER_INTAKE_FAILED",
        "Réponse serveur invalide lors de l'enregistrement du transfert."
      );
    }

    return {
      transfer: res.transfer,
      intakeGlTxId: res.intakeGlTxId || ""
    };
  }
}
