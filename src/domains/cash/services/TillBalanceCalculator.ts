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
  /** Canonical GL balance in cents (alias of glCalculatedBalanceCents). */
  ledger_balance: number;
  /** Canonical pending outgoing reserved amount in cents (alias of reservedOutflowCents). */
  pending_reserved: number;
  /** Canonical spendable balance in cents = max(0, ledger_balance - pending_reserved) when GL entries exist. */
  available_balance: number;
}

/**
 * Pure calculator deriving a till's accounting balance from POSTED ledger_transactions
 * and computing reserved funds from pending outgoing internal transfers.
 * Never mutates balances; strictly enforces HTG/USD currency isolation and excludes
 * non-POSTED / REVERSED ledger entries.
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
    if (!tx) continue;
    // Strict GL integrity: ONLY POSTED entries contribute to ledger_balance
    const txStatus = String(tx.status || "").trim().toUpperCase();
    if (txStatus !== "POSTED") continue;

    const txCurrency = (tx.currency || "HTG").toUpperCase();
    if (txCurrency !== tillCurrency) continue;

    const meta = ((tx as any).metadata || {}) as Record<string, any>;
    const amtCents =
      typeof (tx as any).amount_cents === "number"
        ? Math.round((tx as any).amount_cents)
        : Math.round(Math.abs(Number(tx.amount || 0)) * 100);

    // 1. Check explicit internal transfer source/destination attribution first (prevents double-counting)
    const isTransferDest =
      (String(meta.destinationType || meta.destination_type || "").toUpperCase() === "TILL" &&
        String(meta.destinationId || meta.destination_id || "").trim() === till.id) ||
      String(meta.destination_till_id || "").trim() === till.id;
    const isTransferSrc =
      (String(meta.sourceType || meta.source_type || "").toUpperCase() === "TILL" &&
        String(meta.sourceId || meta.source_id || "").trim() === till.id) ||
      String(meta.source_till_id || "").trim() === till.id;

    if (isTransferDest || isTransferSrc) {
      glMatchedEntriesCount++;
      if (isTransferDest && !isTransferSrc) {
        glCalculatedBalanceCents += amtCents;
      } else if (isTransferSrc && !isTransferDest) {
        glCalculatedBalanceCents -= amtCents;
      }
      continue;
    }

    // 2. Direct till-attributed ledger entry (teller_transactions, closures, settlements)
    const txTillId = String(
      (tx as any).till_id || (tx as any).tillId || meta.tillId || meta.till_id || ""
    ).trim();
    if (txTillId !== till.id) continue;

    glMatchedEntriesCount++;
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
    if (tr.source_type && String(tr.source_type).toUpperCase() !== "TILL") continue;
    if (tr.source_id !== till.id) continue;
    if ((tr.currency || "HTG").toUpperCase() !== tillCurrency) continue;
    const st = String(tr.status || "").toUpperCase();
    if (st === "PENDING_APPROVAL" || st === "PENDING" || st === "PENDING_RECEIPT") {
      reservedOutflowCents += Math.round(Number(tr.amount_cents || 0));
    }
  }

  const authoritativeBalanceCents =
    glMatchedEntriesCount > 0 ? glCalculatedBalanceCents : cachedBalanceCents;
  const availableBalanceCents = Math.max(0, authoritativeBalanceCents - reservedOutflowCents);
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
    availableBalanceCents,
    ledger_balance: glCalculatedBalanceCents,
    pending_reserved: reservedOutflowCents,
    available_balance: availableBalanceCents
  };
}
