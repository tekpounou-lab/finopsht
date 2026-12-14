import { LedgerTransaction } from "../../../types";
import {
  CashTill,
  InternalTransfer,
  TellerTransaction,
  TillSession,
  TillStatement,
  TillStatementMovement,
  TillStatementPeriodComparison,
  TillStatementSourceFilter
} from "../../../types/cashManagement";
import { getHaitiDateString } from "../../../utils/dateUtils";
import { computeTillLedgerBalance } from "./TillBalanceCalculator";

export const HAITI_TIMEZONE = "America/Port-au-Prince";

export interface BuildTillStatementParams {
  till: CashTill;
  ledgerTransactions?: LedgerTransaction[];
  tellerTransactions?: TellerTransaction[];
  internalTransfers?: InternalTransfer[];
  sessions?: TillSession[];
  startDate?: string;
  endDate?: string;
  sourceFilter?: TillStatementSourceFilter;
  page?: number;
  pageSize?: number;
  cursor?: string | null;
  includePeriodComparison?: boolean;
}

export interface TillStatementExportDocument {
  title: string;
  tillId: string;
  tillName: string;
  currency: "HTG" | "USD";
  timezone: string;
  periodLabel: string;
  generatedAt: string;
  sourceFilter: TillStatementSourceFilter;
  summary: {
    openingBalanceCents: number;
    totalInflowsCents: number;
    totalOutflowsCents: number;
    closingBalanceCents: number;
    fullLedgerClosingBalanceCents: number;
    pendingReservedCents: number;
    availableBalanceCents: number;
  };
  columns: string[];
  rows: Array<{
    date: string;
    businessDate: string;
    code: string;
    type: string;
    description: string;
    referenceId: string;
    inflowFormatted: string;
    outflowFormatted: string;
    runningBalanceFormatted: string;
    operatorName: string;
    glAccounts: string;
  }>;
}

interface NormalizedMovement {
  id: string;
  dedupKey: string;
  date: string;
  timestampMs: number;
  businessDate: string;
  type: TillStatementMovement["type"];
  code: string;
  sourceType: NonNullable<TillStatementMovement["sourceType"]>;
  description: string;
  referenceId: string;
  inflow_cents: number;
  outflow_cents: number;
  operatorName: string;
  glAccountDebit?: string;
  glAccountCredit?: string;
}

function toTimestampMs(iso: string | undefined | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function toHaitiBusinessDate(isoOrDate: string | Date | undefined | null): string {
  if (!isoOrDate) return getHaitiDateString(new Date());
  if (isoOrDate instanceof Date) {
    return getHaitiDateString(isoOrDate);
  }
  const str = String(isoOrDate).trim();
  // Pure YYYY-MM-DD business date stays intact
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }
  const ms = Date.parse(str);
  if (!Number.isFinite(ms)) {
    return getHaitiDateString(new Date());
  }
  return getHaitiDateString(new Date(ms));
}

export function formatHaitiDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso || "";
  try {
    return new Intl.DateTimeFormat("fr-HT", {
      timeZone: HAITI_TIMEZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

function shiftHaitiDateDays(dateStr: string, deltaDays: number): string {
  const dt = new Date(`${dateStr}T12:00:00.000Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return getHaitiDateString(dt);
}

function diffDaysInclusive(startDate: string, endDate: string): number {
  const s = Date.parse(`${startDate}T12:00:00.000Z`);
  const e = Date.parse(`${endDate}T12:00:00.000Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return 1;
  return Math.max(1, Math.round((e - s) / 86_400_000) + 1);
}

function encodeCursor(timestampMs: number, id: string): string {
  return `${timestampMs}::${id}`;
}

function decodeCursor(cursor: string | null | undefined): { timestampMs: number; id: string } | null {
  if (!cursor || typeof cursor !== "string") return null;
  const idx = cursor.indexOf("::");
  if (idx <= 0) return null;
  const ts = Number(cursor.slice(0, idx));
  const id = cursor.slice(idx + 2);
  if (!Number.isFinite(ts) || !id) return null;
  return { timestampMs: ts, id };
}

function compareMovementsStable(a: { timestampMs: number; id: string }, b: { timestampMs: number; id: string }): number {
  if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
  return a.id.localeCompare(b.id);
}

/**
 * Pure authoritative V2 Till Statement builder.
 *
 * Guarantees:
 * 1. Opening and closing balances are calculated over the COMPLETE chronological movement
 *    history (never corrupted by display source filters or page slicing).
 * 2. Every business date is strictly resolved in America/Port-au-Prince timezone.
 * 3. Uses structured movement codes & source types (never description-text parsing).
 * 4. Deduplicates GL entries linked to teller_transactions or internal_transfers so movements
 *    are never double-counted while capturing GL-only variance/adjustment entries (1910/2910).
 * 5. Deterministic cursor & page pagination supporting >1,000 rows without duplicates or omissions.
 */
export function buildTillStatement(params: BuildTillStatementParams): TillStatement {
  const {
    till,
    ledgerTransactions = [],
    tellerTransactions = [],
    internalTransfers = [],
    sessions = [],
    startDate,
    endDate,
    sourceFilter = "ALL",
    includePeriodComparison = false
  } = params;

  const tillCurrency = (till.currency || "HTG").toUpperCase() as "HTG" | "USD";
  const accountCode = till.linked_account_code || (tillCurrency === "USD" ? "1020" : "1010");
  const normalizedFilter: TillStatementSourceFilter =
    sourceFilter === "TELLER_TRANSACTION" ||
    sourceFilter === "INTERNAL_TRANSFER" ||
    sourceFilter === "VARIANCE"
      ? sourceFilter
      : "ALL";

  const seenGlIds = new Set<string>();
  const seenTransferIds = new Set<string>();
  const allMovements: NormalizedMovement[] = [];

  // 1. Authoritative POSTED teller transactions for this till
  for (const tx of tellerTransactions) {
    if (!tx) continue;
    if (tx.till_id !== till.id) continue;
    if (tx.business_id && till.business_id && tx.business_id !== till.business_id) continue;
    if (String(tx.status || "").toUpperCase() !== "POSTED") continue;
    if (String(tx.currency || tillCurrency).toUpperCase() !== tillCurrency) continue;

    const amtCents = Math.round(Number(tx.amount_cents || 0));
    if (amtCents <= 0) continue;

    const isInflow = tx.flow_behavior === 1;
    const isOutflow = tx.flow_behavior === -1;
    if (!isInflow && !isOutflow) continue;

    const rawDate = tx.created_at || `${tx.business_date || getHaitiDateString()}T12:00:00.000Z`;
    const businessDate = tx.business_date && /^\d{4}-\d{2}-\d{2}$/.test(tx.business_date)
      ? tx.business_date
      : toHaitiBusinessDate(rawDate);

    if (tx.ledger_transaction_id) {
      seenGlIds.add(tx.ledger_transaction_id);
    }

    const txCode = tx.transaction_type_code
      ? `TTX_${String(tx.transaction_type_code).trim().toUpperCase()}`
      : isInflow
      ? "TTX_IN"
      : "TTX_OUT";

    allMovements.push({
      id: tx.id,
      dedupKey: `ttx:${tx.id}`,
      date: rawDate,
      timestampMs: toTimestampMs(rawDate),
      businessDate,
      type: "TRANSACTION",
      code: txCode,
      sourceType: "TELLER_TRANSACTION",
      description:
        (tx as any).description && String((tx as any).description).trim()
          ? String((tx as any).description).trim()
          : `${tx.transaction_type_name || (isInflow ? "Encaissement guichet" : "Décaissement guichet")}${
              tx.customer_name ? ` (Client: ${tx.customer_name})` : ""
            }`,
      referenceId: tx.ledger_transaction_id || tx.id,
      inflow_cents: isInflow ? amtCents : 0,
      outflow_cents: isOutflow ? amtCents : 0,
      operatorName: tx.operator_name || tx.operator_id || "Guichetier",
      glAccountDebit: tx.debit_account_code,
      glAccountCredit: tx.credit_account_code
    });
  }

  // 2. Authoritative EXECUTED internal transfers touching this till
  for (const trf of internalTransfers) {
    if (!trf) continue;
    if (trf.business_id && till.business_id && trf.business_id !== till.business_id) continue;
    if (String(trf.status || "").toUpperCase() !== "EXECUTED") continue;
    if (String(trf.currency || tillCurrency).toUpperCase() !== tillCurrency) continue;

    const isDest = trf.destination_type === "TILL" && trf.destination_id === till.id;
    const isSrc = trf.source_type === "TILL" && trf.source_id === till.id;
    if (!isDest && !isSrc) continue;
    if (isDest && isSrc) continue;

    const amtCents = Math.round(Number(trf.amount_cents || 0));
    if (amtCents <= 0) continue;

    seenTransferIds.add(trf.id);
    if (trf.gl_transaction_id) {
      seenGlIds.add(trf.gl_transaction_id);
    }

    const rawDate = trf.executed_at || trf.created_at;
    const businessDate = toHaitiBusinessDate(rawDate);
    const isTillToTill = trf.source_type === "TILL" && trf.destination_type === "TILL";
    const moveType: TillStatementMovement["type"] = isTillToTill ? "TTT" : isDest ? "STT" : "TTS";
    const moveCode = isTillToTill
      ? isDest
        ? "TTT_IN"
        : "TTT_OUT"
      : isDest
      ? "STT"
      : "TTS";

    allMovements.push({
      id: trf.id,
      dedupKey: `trf:${trf.id}`,
      date: rawDate,
      timestampMs: toTimestampMs(rawDate),
      businessDate,
      type: moveType,
      code: moveCode,
      sourceType: "INTERNAL_TRANSFER",
      description: isDest
        ? `Approvisionnement depuis ${trf.source_name}`
        : `Versement vers ${trf.destination_name}`,
      referenceId: trf.gl_transaction_id || trf.id,
      inflow_cents: isDest ? amtCents : 0,
      outflow_cents: isSrc ? amtCents : 0,
      operatorName: trf.approver_name || trf.initiator_name || "Trésorerie",
      glAccountDebit: trf.debit_account_code,
      glAccountCredit: trf.credit_account_code
    });
  }

  // 3. Authoritative POSTED ledger_transactions not already represented above (e.g. GL-only, variances 1910/2910)
  for (const gl of ledgerTransactions) {
    if (!gl) continue;
    if (seenGlIds.has(gl.id)) continue;
    if (String(gl.status || "").toUpperCase() !== "POSTED") continue;
    if (String(gl.currency || tillCurrency).toUpperCase() !== tillCurrency) continue;
    const glBiz = String(gl.business_id || gl.businessId || "").trim();
    if (glBiz && till.business_id && glBiz !== till.business_id) continue;

    const meta = ((gl as any).metadata || {}) as Record<string, any>;
    if (meta.transferId && seenTransferIds.has(String(meta.transferId))) continue;
    if (gl.referenceTransactionId && seenTransferIds.has(String(gl.referenceTransactionId))) continue;

    const amtCents =
      typeof (gl as any).amount_cents === "number"
        ? Math.round((gl as any).amount_cents)
        : Math.round(Math.abs(Number(gl.amount || 0)) * 100);
    if (amtCents <= 0) continue;

    const isTransferDest =
      String(meta.destinationType || "").toUpperCase() === "TILL" &&
      String(meta.destinationId || "").trim() === till.id;
    const isTransferSrc =
      String(meta.sourceType || "").toUpperCase() === "TILL" &&
      String(meta.sourceId || "").trim() === till.id;

    let inflowCents = 0;
    let outflowCents = 0;
    let moveType: TillStatementMovement["type"] = "TRANSACTION";
    let moveCode = "GL_ENTRY";
    let sourceType: NonNullable<TillStatementMovement["sourceType"]> = "TELLER_TRANSACTION";

    const debitCode = String(gl.debit_account_code || (gl as any).debit_account || "").trim();
    const creditCode = String(gl.credit_account_code || (gl as any).credit_account || "").trim();

    if (isTransferDest || isTransferSrc) {
      if (isTransferDest && isTransferSrc) continue;
      inflowCents = isTransferDest ? amtCents : 0;
      outflowCents = isTransferSrc ? amtCents : 0;
      const isTtt =
        String(meta.sourceType || "").toUpperCase() === "TILL" &&
        String(meta.destinationType || "").toUpperCase() === "TILL";
      moveType = isTtt ? "TTT" : isTransferDest ? "STT" : "TTS";
      moveCode = isTtt ? (isTransferDest ? "TTT_IN" : "TTT_OUT") : isTransferDest ? "STT" : "TTS";
      sourceType = "INTERNAL_TRANSFER";
    } else {
      const txTillId = String(
        (gl as any).till_id || (gl as any).tillId || meta.tillId || meta.till_id || ""
      ).trim();
      if (txTillId !== till.id) continue;

      if (debitCode === accountCode) {
        inflowCents = amtCents;
      } else if (creditCode === accountCode) {
        outflowCents = amtCents;
      } else if (gl.type === "INCOME") {
        inflowCents = amtCents;
      } else if (gl.type === "EXPENSE" || gl.type === "PAYROLL") {
        outflowCents = amtCents;
      } else {
        continue;
      }

      const categoryUpper = String(gl.category || "").toUpperCase();
      const rawVarianceType = String(meta.varianceType || meta.variance_type || "").toUpperCase();
      const refUpper = String((gl as any).reference || (gl as any).referenceId || "").trim().toUpperCase();
      const isExplicitInternalTransfer =
        !rawVarianceType &&
        categoryUpper !== "CASH_VARIANCE" &&
        (categoryUpper.includes("TRANSFER") ||
          Boolean(
            meta.transferId ||
              meta.transfer_id ||
              meta.transferType ||
              meta.transfer_type ||
              meta.internalTransferId
          ) ||
          refUpper.startsWith("TRF-") ||
          refUpper.startsWith("INT-TRF-"));
      const isVarianceGlAccount =
        debitCode === "2910" || creditCode === "2910" || debitCode === "1910" || creditCode === "1910";

      if (isExplicitInternalTransfer) {
        const trfCode = inflowCents > 0 ? "STT" : "TTS";
        moveType = trfCode;
        sourceType = "INTERNAL_TRANSFER";
        moveCode = trfCode;
      } else if (categoryUpper === "CASH_VARIANCE" || rawVarianceType || isVarianceGlAccount) {
        moveType = "VARIANCE";
        sourceType = "VARIANCE";
        moveCode =
          rawVarianceType === "OVERAGE" || creditCode === "1910" || inflowCents > 0
            ? "VARIANCE_OVERAGE_1910"
            : "VARIANCE_SHORTAGE_2910";
      } else {
        moveCode = inflowCents > 0 ? "TTX_IN" : "TTX_OUT";
      }
    }

    const rawDate =
      (meta.executedAt as string) ||
      (gl as any).createdAt ||
      (gl as any).created_at ||
      (gl.date && /^\d{4}-\d{2}-\d{2}$/.test(gl.date) ? `${gl.date}T12:00:00.000Z` : gl.date) ||
      new Date().toISOString();
    const businessDate =
      gl.date && /^\d{4}-\d{2}-\d{2}$/.test(gl.date) && !meta.executedAt && !(gl as any).createdAt
        ? gl.date
        : toHaitiBusinessDate(rawDate);

    allMovements.push({
      id: gl.id,
      dedupKey: `gl:${gl.id}`,
      date: rawDate,
      timestampMs: toTimestampMs(rawDate),
      businessDate,
      type: moveType,
      code: moveCode,
      sourceType,
      description: gl.description || "Écriture Grand Livre",
      referenceId: gl.id,
      inflow_cents: inflowCents,
      outflow_cents: outflowCents,
      operatorName: gl.createdBy || gl.signerId || "Système",
      glAccountDebit: debitCode || undefined,
      glAccountCredit: creditCode || undefined
    });
  }

  // Stable deterministic chronological sort (timestamp ASC, id ASC)
  allMovements.sort(compareMovementsStable);

  // Determine seed opening balance if historical movements started from a non-zero initial session
  const tillSessions = sessions
    .filter((s) => s && s.till_id === till.id)
    .sort((a, b) => toTimestampMs(a.opened_at) - toTimestampMs(b.opened_at));

  const cleanStart = startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate.trim()) ? startDate.trim() : "";
  const cleanEnd = endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate.trim()) ? endDate.trim() : "";

  let baseSeedOpeningCents = 0;
  if (allMovements.length === 0 && tillSessions.length > 0) {
    baseSeedOpeningCents = tillSessions[0].opening_balance_cents || 0;
  } else if (tillSessions.length > 0 && ledgerTransactions.length === 0) {
    // Only use session opening seed when GL entries are not the complete historical record
    const firstSession = tillSessions[0];
    if (firstSession.opening_balance_cents > 0) {
      baseSeedOpeningCents = firstSession.opening_balance_cents;
    }
  }

  // Calculate cumulative opening balance strictly BEFORE startDate on the FULL ledger
  let openingBalanceCents = baseSeedOpeningCents;
  const periodMovementsFull: Array<NormalizedMovement & { running_balance_cents: number }> = [];

  let runningBalanceCents = baseSeedOpeningCents;
  let totalInflowsCents = 0;
  let totalOutflowsCents = 0;

  for (const mv of allMovements) {
    if (cleanStart && mv.businessDate < cleanStart) {
      runningBalanceCents += mv.inflow_cents - mv.outflow_cents;
      openingBalanceCents = runningBalanceCents;
      continue;
    }
    if (cleanEnd && mv.businessDate > cleanEnd) {
      continue;
    }

    totalInflowsCents += mv.inflow_cents;
    totalOutflowsCents += mv.outflow_cents;
    runningBalanceCents += mv.inflow_cents - mv.outflow_cents;
    periodMovementsFull.push({
      ...mv,
      running_balance_cents: runningBalanceCents
    });
  }

  const fullLedgerClosingBalanceCents = openingBalanceCents + totalInflowsCents - totalOutflowsCents;

  // Apply display source filter WITHOUT altering accounting opening/closing balances!
  const filteredPeriodMovements =
    normalizedFilter === "ALL"
      ? periodMovementsFull
      : periodMovementsFull.filter((m) => m.sourceType === normalizedFilter);

  // Deterministic pagination (cursor OR page/pageSize) supporting >1,000 rows without duplicates/omissions
  const safePageSize = Math.max(
    1,
    Math.min(1000, Number.isFinite(Number(params.pageSize)) ? Math.floor(Number(params.pageSize)) : 50)
  );
  const decodedCursor = decodeCursor(params.cursor);

  let pageSlice: Array<NormalizedMovement & { running_balance_cents: number }>;
  let resolvedPage = Math.max(1, Number.isFinite(Number(params.page)) ? Math.floor(Number(params.page)) : 1);
  let hasMore = false;
  let nextCursor: string | null = null;

  if (decodedCursor) {
    const afterCursor = filteredPeriodMovements.filter(
      (m) => compareMovementsStable(m, decodedCursor) > 0
    );
    pageSlice = afterCursor.slice(0, safePageSize);
    hasMore = afterCursor.length > safePageSize;
    if (hasMore && pageSlice.length > 0) {
      const last = pageSlice[pageSlice.length - 1];
      nextCursor = encodeCursor(last.timestampMs, last.id);
    }
  } else {
    const startIdx = (resolvedPage - 1) * safePageSize;
    pageSlice = filteredPeriodMovements.slice(startIdx, startIdx + safePageSize);
    hasMore = startIdx + safePageSize < filteredPeriodMovements.length;
    if (hasMore && pageSlice.length > 0) {
      const last = pageSlice[pageSlice.length - 1];
      nextCursor = encodeCursor(last.timestampMs, last.id);
    }
  }

  const totalPages = Math.max(1, Math.ceil(filteredPeriodMovements.length / safePageSize));

  // Compute pending_reserved & available_balance from authoritative calculator
  const balanceSummary = computeTillLedgerBalance(till, ledgerTransactions, internalTransfers);

  // Optional period comparison (equal-length immediately preceding period in America/Port-au-Prince)
  let periodComparison: TillStatementPeriodComparison | undefined;
  if (includePeriodComparison) {
    const effectiveEnd = cleanEnd || getHaitiDateString(new Date());
    const effectiveStart = cleanStart || effectiveEnd;
    const spanDays = diffDaysInclusive(effectiveStart, effectiveEnd);
    const prevEnd = shiftHaitiDateDays(effectiveStart, -1);
    const prevStart = shiftHaitiDateDays(prevEnd, -(spanDays - 1));

    let prevInflows = 0;
    let prevOutflows = 0;
    let prevCount = 0;

    for (const mv of allMovements) {
      if (mv.businessDate >= prevStart && mv.businessDate <= prevEnd) {
        prevInflows += mv.inflow_cents;
        prevOutflows += mv.outflow_cents;
        prevCount++;
      }
    }

    const currentNet = totalInflowsCents - totalOutflowsCents;
    const prevNet = prevInflows - prevOutflows;
    periodComparison = {
      previousStartDate: prevStart,
      previousEndDate: prevEnd,
      previousInflowsCents: prevInflows,
      previousOutflowsCents: prevOutflows,
      previousNetCents: prevNet,
      previousMovementCount: prevCount,
      inflowsDeltaCents: totalInflowsCents - prevInflows,
      outflowsDeltaCents: totalOutflowsCents - prevOutflows,
      netDeltaCents: currentNet - prevNet
    };
  }

  const movements: TillStatementMovement[] = pageSlice.map((m) => ({
    id: m.id,
    date: m.date,
    businessDate: m.businessDate,
    type: m.type,
    code: m.code,
    sourceType: m.sourceType,
    description: m.description,
    referenceId: m.referenceId,
    inflow_cents: m.inflow_cents,
    outflow_cents: m.outflow_cents,
    running_balance_cents: m.running_balance_cents,
    currency: tillCurrency,
    operatorName: m.operatorName,
    glAccountDebit: m.glAccountDebit,
    glAccountCredit: m.glAccountCredit
  }));

  return {
    tillId: till.id,
    tillName: till.name,
    currency: tillCurrency,
    timezone: HAITI_TIMEZONE,
    startDate: cleanStart,
    endDate: cleanEnd,
    sourceFilter: normalizedFilter,
    openingBalanceCents,
    totalInflowsCents,
    totalOutflowsCents,
    closingBalanceCents: fullLedgerClosingBalanceCents,
    fullLedgerClosingBalanceCents,
    pendingReservedCents: balanceSummary.pending_reserved,
    availableBalanceCents: balanceSummary.available_balance,
    opening_balance_cents: openingBalanceCents,
    total_inflows_cents: totalInflowsCents,
    total_outflows_cents: totalOutflowsCents,
    closing_balance_cents: fullLedgerClosingBalanceCents,
    page: resolvedPage,
    pageSize: safePageSize,
    totalMovements: periodMovementsFull.length,
    filteredMovementsCount: filteredPeriodMovements.length,
    totalPages,
    hasMore,
    nextCursor,
    periodComparison,
    movements
  };
}

/**
 * Neutralizes CSV formula injection (=, +, -, @, tab, CR) and quotes cell values safely.
 */
function escapeCsvCell(value: string | number | undefined | null): string {
  const raw = value === undefined || value === null ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Formats a TillStatement into a standards-compliant CSV string (UTF-8 safe, formula-injection neutralized).
 */
export function formatTillStatementCsv(statement: TillStatement): string {
  const headers = [
    "Business Date (America/Port-au-Prince)",
    "Timestamp",
    "Code",
    "Type",
    "Source",
    "Description",
    "Reference GL",
    `Inflow (${statement.currency})`,
    `Outflow (${statement.currency})`,
    `Running Balance (${statement.currency})`,
    "Operator",
    "Debit Account",
    "Credit Account"
  ];

  const lines: string[] = [headers.map(escapeCsvCell).join(",")];

  for (const m of statement.movements) {
    lines.push(
      [
        m.businessDate || toHaitiBusinessDate(m.date),
        m.date,
        m.code || m.type,
        m.type,
        m.sourceType || "TELLER_TRANSACTION",
        m.description,
        m.referenceId,
        (m.inflow_cents / 100).toFixed(2),
        (m.outflow_cents / 100).toFixed(2),
        (m.running_balance_cents / 100).toFixed(2),
        m.operatorName,
        m.glAccountDebit || "",
        m.glAccountCredit || ""
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }

  return lines.join("\n");
}

/**
 * Builds a structured PDF / Print-ready export payload for a Till Statement.
 */
export function buildTillStatementExportDocument(
  statement: TillStatement,
  generatedAt: string = new Date().toISOString()
): TillStatementExportDocument {
  const fmt = (cents: number) => `${(cents / 100).toFixed(2)} ${statement.currency}`;
  const periodLabel =
    statement.startDate || statement.endDate
      ? `${statement.startDate || "Début"} → ${statement.endDate || "Aujourd'hui"}`
      : "Historique complet";

  return {
    title: `Relevé de Caisse Officiel — ${statement.tillName}`,
    tillId: statement.tillId,
    tillName: statement.tillName,
    currency: statement.currency,
    timezone: statement.timezone || HAITI_TIMEZONE,
    periodLabel,
    generatedAt,
    sourceFilter: statement.sourceFilter || "ALL",
    summary: {
      openingBalanceCents: statement.openingBalanceCents,
      totalInflowsCents: statement.totalInflowsCents,
      totalOutflowsCents: statement.totalOutflowsCents,
      closingBalanceCents: statement.closingBalanceCents,
      fullLedgerClosingBalanceCents:
        statement.fullLedgerClosingBalanceCents ?? statement.closingBalanceCents,
      pendingReservedCents: statement.pendingReservedCents ?? 0,
      availableBalanceCents: statement.availableBalanceCents ?? statement.closingBalanceCents
    },
    columns: [
      "Date (Port-au-Prince)",
      "Code",
      "Description",
      "Référence",
      "Entrée",
      "Sortie",
      "Solde Cumulé",
      "Opérateur",
      "Comptes GL"
    ],
    rows: statement.movements.map((m) => ({
      date: formatHaitiDateTime(m.date),
      businessDate: m.businessDate || toHaitiBusinessDate(m.date),
      code: m.code || m.type,
      type: m.type,
      description: m.description,
      referenceId: m.referenceId,
      inflowFormatted: m.inflow_cents > 0 ? `+${fmt(m.inflow_cents)}` : "-",
      outflowFormatted: m.outflow_cents > 0 ? `-${fmt(m.outflow_cents)}` : "-",
      runningBalanceFormatted: fmt(m.running_balance_cents),
      operatorName: m.operatorName,
      glAccounts: [m.glAccountDebit, m.glAccountCredit].filter(Boolean).join(" / ") || "-"
    }))
  };
}
