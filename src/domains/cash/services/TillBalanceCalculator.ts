import { LedgerTransaction } from "../../../types";
import { CashTill, InternalTransfer } from "../../../types/cashManagement";

export interface TillLedgerBalanceSummary {
  tillId: string;
  currency: "HTG" | "USD";
  cachedBalanceCents: number;
  glCalculatedBalanceCents: number;
  glMatchedEntriesCount: number;
  glSyncDeltaCents: number;
  reservedOutflowCents: number;
  availableBalanceCents: number;
}

/**
 * Pure calculator deriving a till's accounting balance from ledger_transactions
 * and computing reserved funds from pending outgoing internal transfers.
 * Never mutates balances; strictly respects currency isolation.
 */
export function computeTillLedgerBalance(
  till: CashTill,
  ledgerTransactions: LedgerTransaction[] = [],
  internalTransfers: InternalTransfer[] = []
): TillLedgerBalanceSummary {
  const cachedBalanceCents = Math.round(Number(till.balance_cents || 0));
  const tillCurrency = (till.currency || "HTG").toUpperCase() as "HTG" | "USD";
  const accountCode = till.linked_account_code || (tillCurrency === "USD" ? "1020" : "1010");

  let glCalculatedBalanceCents = 0;
  let glMatchedEntriesCount = 0;

  for (const tx of ledgerTransactions) {
    if (!tx || tx.status === "REVERSED") continue;
    const txCurrency = (tx.currency || "HTG").toUpperCase();
    if (txCurrency !== tillCurrency) continue;

    // Only attribute entries explicitly tied to this till
    const txTillId = (tx as any).till_id || (tx as any).tillId || "";
    if (txTillId !== till.id) continue;

    glMatchedEntriesCount++;
    const amtCents =
      typeof (tx as any).amount_cents === "number"
        ? Math.round((tx as any).amount_cents)
        : Math.round(Math.abs(Number(tx.amount || 0)) * 100);

    const debitCode = tx.debit_account_code || (tx as any).debitAccountCode || "";
    const creditCode = tx.credit_account_code || (tx as any).creditAccountCode || "";

    if (debitCode === accountCode) {
      glCalculatedBalanceCents += amtCents;
    } else if (creditCode === accountCode) {
      glCalculatedBalanceCents -= amtCents;
    } else if (tx.type === "INCOME") {
      glCalculatedBalanceCents += amtCents;
    } else if (tx.type === "EXPENSE" || tx.type === "PAYROLL") {
      glCalculatedBalanceCents -= amtCents;
    }
  }

  let reservedOutflowCents = 0;
  for (const tr of internalTransfers) {
    if (!tr) continue;
    if (tr.source_id !== till.id) continue;
    if ((tr.currency || "HTG").toUpperCase() !== tillCurrency) continue;
    const st = String(tr.status || "").toUpperCase();
    if (st === "PENDING_APPROVAL" || st === "PENDING") {
      reservedOutflowCents += Math.round(Number(tr.amount_cents || 0));
    }
  }

  const availableBalanceCents = Math.max(0, cachedBalanceCents - reservedOutflowCents);
  const glSyncDeltaCents =
    glMatchedEntriesCount > 0 ? cachedBalanceCents - glCalculatedBalanceCents : 0;

  return {
    tillId: till.id,
    currency: tillCurrency,
    cachedBalanceCents,
    glCalculatedBalanceCents,
    glMatchedEntriesCount,
    glSyncDeltaCents,
    reservedOutflowCents,
    availableBalanceCents
  };
}
