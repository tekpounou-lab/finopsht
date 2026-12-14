import { isInvalidTenantId } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { CurrencyCode } from "../../../types/cashManagement";
import { LedgerTransaction } from "../../../types";
import { FinopsException } from "../../../modules/runtime/FinopsException";

export const ALLOWED_FINANCIAL_CURRENCIES = new Set<CurrencyCode>(["HTG", "USD"]);
export const MAX_LEDGER_AMOUNT_CENTS = 100_000_000_000; // 1 billion units

/**
 * P0-2 Mandatory Uniqueness Contract:
 * AccountingValidator validates syntax and presence of businessReference ONLY.
 * It does NOT guarantee cross-request uniqueness of businessReference by itself.
 * P0-2 endpoints MUST enforce atomic uniqueness per (businessId, operationType, businessReference)
 * inside Firestore runTransaction() via a deterministic lock or document ID.
 */
export const BUSINESS_REFERENCE_UNIQUENESS_CONTRACT =
  "ENFORCED_BY_P0_2_ATOMIC_TRANSACTION_PER_TENANT_OPERATION_REFERENCE" as const;

const CLIENT_FORBIDDEN_SYSTEM_FIELDS = [
  "status",
  "isImmutable",
  "isLocked",
  "signerId",
  "createdAt",
  "updatedAt",
  "created_at",
  "updated_at",
  "createdBy",
  "approvedBy",
  "variance_ledger_tx_id"
] as const;

export interface LedgerEntryValidationInput {
  rawClientPayload?: Record<string, unknown>;
  businessId: string;
  businessIdAlias?: string;
  branchId: string;
  currency: unknown;
  expectedCurrency?: CurrencyCode;
  amountCents: unknown;
  debitAmountCents?: unknown;
  creditAmountCents?: unknown;
  debitAccountCode: unknown;
  creditAccountCode: unknown;
  allowedAccountCodes?: Set<string>;
  businessReference: unknown;
  type: LedgerTransaction["type"];
  description: string;
  category: string;
  source?: LedgerTransaction["source"];
  tillId?: string;
  tillSessionId?: string;
  accountingDate?: unknown;
  allowClientAccountingDate?: boolean;
}

export interface ValidatedLedgerBlueprint {
  businessId: string;
  branchId: string;
  currency: CurrencyCode;
  amountCents: number;
  debitAccountCode: string;
  creditAccountCode: string;
  businessReference: string;
  type: LedgerTransaction["type"];
  description: string;
  category: string;
  source: LedgerTransaction["source"];
  tillId?: string;
  tillSessionId?: string;
  accountingDate?: string;
}

function isValidStrictIsoDate(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() + 1 === month &&
    dt.getUTCDate() === day
  );
}

/**
 * FINOPS ERP — P0-1 Module B: Central Accounting Validator.
 * Pure, endpoint-independent double-entry invariant validator aligned with FINOPS conventions.
 */
export class AccountingValidator {
  public static validateLedgerIntent(
    input: LedgerEntryValidationInput
  ): ValidatedLedgerBlueprint {
    // 1. Reject client-injected authoritative/system fields (status, dates, locks, signers)
    if (input.rawClientPayload && typeof input.rawClientPayload === "object") {
      if ("status" in input.rawClientPayload && input.rawClientPayload.status !== undefined) {
        throw new FinopsException(
          "CLIENT_STATUS_INJECTION_FORBIDDEN",
          "Le statut comptable ne peut jamais être imposé par le client."
        );
      }
      if (
        ("date" in input.rawClientPayload && input.rawClientPayload.date !== undefined) ||
        ("transaction_date" in input.rawClientPayload &&
          input.rawClientPayload.transaction_date !== undefined)
      ) {
        throw new FinopsException(
          "CLIENT_DATE_INJECTION_FORBIDDEN",
          "La date comptable officielle doit être déterminée côté serveur."
        );
      }
      if (
        !input.allowClientAccountingDate &&
        (("accountingDate" in input.rawClientPayload &&
          input.rawClientPayload.accountingDate !== undefined) ||
          ("accounting_date" in input.rawClientPayload &&
            input.rawClientPayload.accounting_date !== undefined))
      ) {
        throw new FinopsException(
          "CLIENT_DATE_INJECTION_FORBIDDEN",
          "La date comptable officielle doit être déterminée côté serveur."
        );
      }
      for (const field of CLIENT_FORBIDDEN_SYSTEM_FIELDS) {
        if (field in input.rawClientPayload && input.rawClientPayload[field] !== undefined) {
          throw new FinopsException(
            "CLIENT_SYSTEM_FIELD_FORBIDDEN",
            `Le champ système [${field}] ne peut pas être fourni par le client.`
          );
        }
      }
    }

    let validatedAccountingDate: string | undefined;
    if (input.accountingDate !== undefined) {
      if (!input.allowClientAccountingDate) {
        throw new FinopsException(
          "CLIENT_DATE_INJECTION_FORBIDDEN",
          "La date comptable officielle doit être déterminée côté serveur."
        );
      }
      if (!isValidStrictIsoDate(input.accountingDate)) {
        throw new FinopsException(
          "INVALID_ACCOUNTING_DATE",
          `Date comptable d'imputation invalide [${String(input.accountingDate ?? "")}]. Format YYYY-MM-DD attendu.`
        );
      }
      validatedAccountingDate = input.accountingDate.trim();
    }

    // 2. Tenant consistency
    if (isInvalidTenantId(input.businessId)) {
      throw new FinopsException("INVALID_TENANT", "Identifiant d'entreprise invalide.");
    }
    if (
      input.businessIdAlias !== undefined &&
      input.businessIdAlias.trim() !== "" &&
      input.businessIdAlias.trim() !== input.businessId.trim()
    ) {
      throw new FinopsException(
        "TENANT_ISOLATION_VIOLATION",
        "Conflit entre business_id et businessId."
      );
    }

    if (!input.branchId || !input.branchId.trim()) {
      throw new FinopsException("MISSING_BRANCH_ID", "L'identifiant de succursale est requis.");
    }

    // 3. Currency validation
    if (
      typeof input.currency !== "string" ||
      !ALLOWED_FINANCIAL_CURRENCIES.has(input.currency.trim().toUpperCase() as CurrencyCode)
    ) {
      throw new FinopsException(
        "INVALID_CURRENCY",
        `Devise non supportée [${String(input.currency ?? "")}].`
      );
    }
    const currency = input.currency.trim().toUpperCase() as CurrencyCode;
    if (input.expectedCurrency && currency !== input.expectedCurrency) {
      throw new FinopsException(
        "CURRENCY_MISMATCH",
        `Devise incohérente : attendu [${input.expectedCurrency}], reçu [${currency}].`
      );
    }

    // 4. Positive integer cents validation
    if (
      typeof input.amountCents !== "number" ||
      !Number.isSafeInteger(input.amountCents) ||
      input.amountCents <= 0 ||
      input.amountCents > MAX_LEDGER_AMOUNT_CENTS
    ) {
      throw new FinopsException(
        "INVALID_AMOUNT_CENTS",
        `Montant en centimes invalide [${String(input.amountCents)}].`
      );
    }

    // 5. Double-entry balance check (when debit/credit amounts are supplied)
    const debitCents =
      input.debitAmountCents !== undefined ? input.debitAmountCents : input.amountCents;
    const creditCents =
      input.creditAmountCents !== undefined ? input.creditAmountCents : input.amountCents;
    if (
      typeof debitCents !== "number" ||
      typeof creditCents !== "number" ||
      !Number.isSafeInteger(debitCents) ||
      !Number.isSafeInteger(creditCents) ||
      debitCents <= 0 ||
      creditCents <= 0 ||
      debitCents !== creditCents ||
      debitCents !== input.amountCents
    ) {
      throw new FinopsException(
        "UNBALANCED_LEDGER_ENTRY",
        `Écriture comptable déséquilibrée : débit=${String(debitCents)}, crédit=${String(creditCents)}, montant=${input.amountCents}.`
      );
    }

    // 6. Account code validation
    const debitAccountCode =
      typeof input.debitAccountCode === "string" ? input.debitAccountCode.trim() : "";
    const creditAccountCode =
      typeof input.creditAccountCode === "string" ? input.creditAccountCode.trim() : "";
    if (!debitAccountCode || !creditAccountCode) {
      throw new FinopsException(
        "MISSING_ACCOUNT_CODE",
        "Les comptes de débit et de crédit sont obligatoires."
      );
    }
    if (debitAccountCode === creditAccountCode) {
      throw new FinopsException(
        "IDENTICAL_DEBIT_CREDIT_ACCOUNTS",
        "Les comptes de débit et de crédit ne peuvent pas être identiques."
      );
    }
    if (input.allowedAccountCodes) {
      if (
        !input.allowedAccountCodes.has(debitAccountCode) ||
        !input.allowedAccountCodes.has(creditAccountCode)
      ) {
        throw new FinopsException(
          "INVALID_ACCOUNT_CODE",
          `Compte comptable inconnu ou non autorisé (${debitAccountCode} / ${creditAccountCode}).`
        );
      }
    }

    // 7. Business reference validation
    const businessReference =
      typeof input.businessReference === "string" ? input.businessReference.trim() : "";
    if (!businessReference) {
      throw new FinopsException(
        "MISSING_BUSINESS_REFERENCE",
        "Une référence métier valide est requise pour toute écriture comptable."
      );
    }

    return {
      businessId: input.businessId.trim(),
      branchId: input.branchId.trim(),
      currency,
      amountCents: input.amountCents,
      debitAccountCode,
      creditAccountCode,
      businessReference,
      type: input.type,
      description: String(input.description || "").trim() || businessReference,
      category: String(input.category || "GENERAL").trim(),
      source: input.source || "SYSTEM",
      ...(input.tillId ? { tillId: input.tillId.trim() } : {}),
      ...(input.tillSessionId ? { tillSessionId: input.tillSessionId.trim() } : {}),
      ...(validatedAccountingDate ? { accountingDate: validatedAccountingDate } : {})
    };
  }

  public static buildOfficialLedgerEntry(params: {
    id: string;
    blueprint: ValidatedLedgerBlueprint;
    signerId: string;
    serverIsoDate: string;
    referenceTransactionId?: string;
    isReversal?: boolean;
  }): LedgerTransaction {
    const { blueprint, id, signerId, serverIsoDate } = params;
    const amountUnits = Math.round(blueprint.amountCents) / 100;
    const effectiveAccountingDate = blueprint.accountingDate || serverIsoDate.slice(0, 10);
    return {
      id,
      business_id: blueprint.businessId,
      businessId: blueprint.businessId,
      branchId: blueprint.branchId,
      branch_id: blueprint.branchId,
      type: blueprint.type,
      amount: amountUnits,
      amount_cents: blueprint.amountCents,
      amountCents: blueprint.amountCents,
      description: blueprint.description,
      date: effectiveAccountingDate,
      ...(blueprint.accountingDate
        ? {
            accountingDate: blueprint.accountingDate,
            accounting_date: blueprint.accountingDate
          }
        : {}),
      transaction_date: serverIsoDate,
      category: blueprint.category,
      isImmutable: true,
      isLocked: true,
      signerId,
      currency: blueprint.currency,
      status: "POSTED",
      source: blueprint.source,
      debit_account_code: blueprint.debitAccountCode,
      credit_account_code: blueprint.creditAccountCode,
      debit_amount_cents: blueprint.amountCents,
      credit_amount_cents: blueprint.amountCents,
      ...(blueprint.tillId ? { till_id: blueprint.tillId } : {}),
      ...(blueprint.tillSessionId ? { till_session_id: blueprint.tillSessionId } : {}),
      ...(params.referenceTransactionId
        ? { referenceTransactionId: params.referenceTransactionId }
        : {}),
      ...(params.isReversal ? { isReversal: true, is_reversal: true } : {}),
      metadata: {
        businessReference: blueprint.businessReference
      },
      createdBy: signerId,
      createdAt: serverIsoDate,
      updatedAt: serverIsoDate
    };
  }

  public static validateReversalIntent(params: {
    originalTx: Partial<LedgerTransaction>;
    businessId: string;
    signerId: string;
    reversalId: string;
    reason: string;
    serverIsoDate: string;
  }): LedgerTransaction {
    const orig = params.originalTx;
    const origBiz = (orig.business_id || orig.businessId || "").trim();
    if (!origBiz || origBiz !== params.businessId.trim()) {
      throw new FinopsException(
        "FORBIDDEN_TENANT_ACCESS",
        "L'écriture d'origine n'appartient pas au tenant spécifié."
      );
    }
    if (orig.status !== "POSTED" && orig.status !== "LOCKED") {
      throw new FinopsException(
        "INVALID_REVERSAL_STATUS",
        `Seule une écriture POSTED ou LOCKED peut être contrepassée (statut actuel: ${String(orig.status)}).`
      );
    }
    if (orig.isReversal || orig.is_reversal) {
      throw new FinopsException(
        "DOUBLE_REVERSAL_FORBIDDEN",
        "Impossible de contrepasser une écriture qui est déjà une contrepassation."
      );
    }
    if (!params.reason || !params.reason.trim()) {
      throw new FinopsException(
        "MISSING_REVERSAL_REASON",
        "Un motif explicite est obligatoire pour contrepasser une écriture."
      );
    }

    const blueprint = this.validateLedgerIntent({
      businessId: params.businessId,
      branchId: (orig.branchId || orig.branch_id || "").trim(),
      currency: orig.currency,
      amountCents: orig.amount_cents ?? orig.amountCents,
      debitAccountCode: orig.credit_account_code || orig.creditAccount,
      creditAccountCode: orig.debit_account_code || orig.debitAccount,
      businessReference: `REV:${orig.id}:${params.reason.trim()}`,
      type: "REVERSAL",
      description: `Contrepassation [${orig.id}]: ${params.reason.trim()}`,
      category: orig.category || "REVERSAL",
      source: "SYSTEM",
      tillId: orig.till_id,
      tillSessionId: orig.till_session_id
    });

    return this.buildOfficialLedgerEntry({
      id: params.reversalId,
      blueprint,
      signerId: params.signerId,
      serverIsoDate: params.serverIsoDate,
      referenceTransactionId: orig.id,
      isReversal: true
    });
  }
}
