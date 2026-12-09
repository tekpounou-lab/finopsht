import { FinopsException } from "../../../modules/runtime/FinopsException";
import { BankReconciliation, BankReconciliationBreakdown, BankStatementLine } from "../../../types/accounting";
import { FinancialTransactionContext } from "../security/FinancialTransactionContext";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";

const SUPPORTED_CURRENCIES = new Set(["HTG", "USD"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function sanitizeIdPart(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function buildPeriodKey(
  businessId: string,
  bankAccountCode: string,
  statementStartDate: string,
  statementEndDate: string
): string {
  return [
    sanitizeIdPart(businessId),
    sanitizeIdPart(bankAccountCode),
    sanitizeIdPart(statementStartDate),
    sanitizeIdPart(statementEndDate)
  ].join("__");
}

function normalizeStatementLines(rawLines: unknown): BankStatementLine[] {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new FinopsException(
      "INVALID_STATEMENT_LINES",
      "At least one bank statement line is required."
    );
  }
  return rawLines.map((item: any, index: number) => {
    const lineId = String(item?.id || `stmt_line_${index + 1}`).trim();
    const date = String(item?.date || "").trim();
    const description = String(item?.description || "").trim();
    const amountCents = Number(item?.amountCents);
    if (!lineId || !date || !Number.isFinite(amountCents)) {
      throw new FinopsException(
        "INVALID_STATEMENT_LINES",
        `Invalid statement line at index ${index}.`
      );
    }

    const matchedTransactionId =
      typeof item?.matchedTransactionId === "string" && item.matchedTransactionId.trim()
        ? item.matchedTransactionId.trim()
        : undefined;
    const matchedSettlementId =
      typeof item?.matchedSettlementId === "string" && item.matchedSettlementId.trim()
        ? item.matchedSettlementId.trim()
        : undefined;

    if (matchedTransactionId && matchedSettlementId) {
      throw new FinopsException(
        "AMBIGUOUS_LINE_MATCH",
        `Statement line '${lineId}' cannot match both a ledger transaction and a cash settlement simultaneously.`
      );
    }

    const matchSource: "LEDGER" | "SETTLEMENT" | "NONE" = matchedSettlementId
      ? "SETTLEMENT"
      : matchedTransactionId
      ? "LEDGER"
      : "NONE";

    return {
      id: lineId,
      date,
      description,
      amountCents: Math.round(amountCents),
      ...(item?.reference ? { reference: String(item.reference) } : {}),
      ...(Number.isFinite(Number(item?.balanceAfterCents))
        ? { balanceAfterCents: Math.round(Number(item.balanceAfterCents)) }
        : {}),
      ...(matchedTransactionId ? { matchedTransactionId } : {}),
      ...(matchedSettlementId ? { matchedSettlementId } : {}),
      matchSource,
      reconciliationStatus: item?.reconciliationStatus || "UNMATCHED",
      ...(Number.isFinite(Number(item?.matchConfidenceScore))
        ? { matchConfidenceScore: Number(item.matchConfidenceScore) }
        : {}),
      ...(item?.currency ? { currency: String(item.currency).toUpperCase() } : {}),
      ...(typeof item?.isInvalid === "boolean" ? { isInvalid: item.isInvalid } : {}),
      ...(item?.validationError ? { validationError: String(item.validationError) } : {})
    };
  });
}

function normalizeBreakdown(raw: any): BankReconciliationBreakdown {
  return {
    depositsInTransitCents: Math.round(Number(raw?.depositsInTransitCents || 0)),
    outstandingChecksCents: Math.round(Number(raw?.outstandingChecksCents || 0)),
    unrecordedBankFeesCents: Math.round(Number(raw?.unrecordedBankFeesCents || 0)),
    disputedItemsCents: Math.round(Number(raw?.disputedItemsCents || 0)),
    unexplainedDifferenceCents: Math.round(Number(raw?.unexplainedDifferenceCents || 0))
  };
}

function summarizeLines(lines: BankStatementLine[]) {
  let reconciledCount = 0;
  let disputedItemsCents = 0;
  const matchedTransactionIds: string[] = [];
  const matchedSettlementIds: string[] = [];
  const seenTxIds = new Set<string>();
  const seenSettlementIds = new Set<string>();

  for (const line of lines) {
    const isMatchedStatus =
      line.reconciliationStatus === "EXACT_MATCH" ||
      line.reconciliationStatus === "SUGGESTED_MATCH" ||
      line.reconciliationStatus === "MANUAL_MATCH" ||
      line.reconciliationStatus === "RECONCILED";

    if (line.matchedTransactionId) {
      if (seenTxIds.has(line.matchedTransactionId)) {
        throw new FinopsException(
          "DUPLICATE_MATCH_REFERENCE",
          `Ledger transaction '${line.matchedTransactionId}' is matched more than once in this reconciliation.`
        );
      }
      seenTxIds.add(line.matchedTransactionId);
      matchedTransactionIds.push(line.matchedTransactionId);
    }

    if (line.matchedSettlementId) {
      if (seenSettlementIds.has(line.matchedSettlementId)) {
        throw new FinopsException(
          "DUPLICATE_MATCH_REFERENCE",
          `Cash settlement '${line.matchedSettlementId}' is matched more than once in this reconciliation.`
        );
      }
      seenSettlementIds.add(line.matchedSettlementId);
      matchedSettlementIds.push(line.matchedSettlementId);
    }

    if (isMatchedStatus || line.matchedTransactionId || line.matchedSettlementId) {
      reconciledCount++;
    } else if (line.reconciliationStatus === "DISPUTED") {
      disputedItemsCents += Math.abs(line.amountCents);
    }
  }

  const validLinesCount = lines.filter(
    (l) => !l.isInvalid && l.reconciliationStatus !== "IGNORED"
  ).length;

  return {
    reconciledCount,
    unreconciledCount: Math.max(0, validLinesCount - reconciledCount),
    disputedItemsCents,
    matchedTransactionIds,
    matchedSettlementIds
  };
}

export class BankReconciliationAdminService {
  /**
   * Creates or updates a draft (IN_PROGRESS) bank reconciliation atomically.
   * Verifies RBAC, branch scope, duplicate period locks, and reference integrity
   * against ledger_transactions and cash_settlements in the same tenant and currency.
   */
  public static async saveReconciliation(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    idempotencyKey: string;
    body: Record<string, any>;
  }): Promise<{ replayed: boolean; reconciliation: BankReconciliation }> {
    const { adminDb, actor, idempotencyKey, body } = params;
    const businessId = String(body?.businessId || body?.business_id || "").trim();
    const branchId = body?.branchId ? String(body.branchId).trim() : undefined;
    const bankAccountCode = String(body?.bankAccountCode || "").trim();
    const currency = String(body?.currency || "HTG").trim().toUpperCase();
    const statementStartDate = String(body?.statementStartDate || "").trim();
    const statementEndDate = String(body?.statementEndDate || "").trim();

    if (!businessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }
    if (!bankAccountCode) {
      throw new FinopsException("INVALID_BANK_ACCOUNT", "bankAccountCode is required.");
    }
    if (!SUPPORTED_CURRENCIES.has(currency)) {
      throw new FinopsException("INVALID_CURRENCY", `Unsupported currency '${currency}'.`);
    }
    if (!ISO_DATE_RE.test(statementStartDate) || !ISO_DATE_RE.test(statementEndDate)) {
      throw new FinopsException(
        "INVALID_PERIOD",
        "statementStartDate and statementEndDate must use YYYY-MM-DD format."
      );
    }
    if (statementStartDate > statementEndDate) {
      throw new FinopsException(
        "INVALID_PERIOD",
        "statementStartDate cannot be after statementEndDate."
      );
    }

    const statementLines = normalizeStatementLines(body?.statementLines);
    const summary = summarizeLines(statementLines);
    const breakdown = normalizeBreakdown(body?.breakdown);
    breakdown.disputedItemsCents = summary.disputedItemsCents;

    const reconId = String(
      body?.id ||
        `recon_${sanitizeIdPart(businessId)}_${sanitizeIdPart(bankAccountCode)}_${statementStartDate}_${statementEndDate}`
    ).trim();
    const periodKey = buildPeriodKey(businessId, bankAccountCode, statementStartDate, statementEndDate);

    const { replayed, result } = await FinancialTransactionContext.execute({
      adminDb,
      authorization: {
        actor,
        operation: "LEDGER_WRITE",
        targetBusinessId: businessId,
        targetBranchId: branchId
      },
      operationName: "BANK_RECONCILIATION_SAVE",
      idempotencyKey,
      requestPayload: {
        reconId,
        businessId,
        branchId: branchId || null,
        bankAccountCode,
        currency,
        statementStartDate,
        statementEndDate,
        statementClosingBalanceCents: Math.round(Number(body?.statementClosingBalanceCents || 0)),
        lineCount: statementLines.length,
        matchedTransactionIds: summary.matchedTransactionIds,
        matchedSettlementIds: summary.matchedSettlementIds
      },
      prepareReads: async (transaction, auth) => {
        const reconRef = adminDb.collection("bank_reconciliations").doc(reconId);
        const lockRef = adminDb.collection("bank_reconciliation_locks").doc(periodKey);
        const reconSnap = await transaction.get(reconRef);
        const lockSnap = await transaction.get(lockRef);

        // Fallback duplicate check for legacy records created before period lock docs
        const periodQuery = adminDb
          .collection("bank_reconciliations")
          .where("businessId", "==", auth.businessId)
          .where("bankAccountCode", "==", bankAccountCode)
          .where("statementStartDate", "==", statementStartDate)
          .where("statementEndDate", "==", statementEndDate);
        const periodQuerySnap = await transaction.get(periodQuery);

        const ledgerRefs = summary.matchedTransactionIds.map((txId) =>
          adminDb.collection("ledger_transactions").doc(txId)
        );
        const settlementRefs = summary.matchedSettlementIds.map((sId) =>
          adminDb.collection("cash_settlements").doc(sId)
        );

        const ledgerSnaps = await Promise.all(
          ledgerRefs.map((ref: any) => transaction.get(ref))
        );
        const settlementSnaps = await Promise.all(
          settlementRefs.map((ref: any) => transaction.get(ref))
        );

        return {
          reconRef,
          lockRef,
          reconSnap,
          lockSnap,
          periodDocs: periodQuerySnap?.docs || [],
          ledgerSnaps,
          settlementSnaps
        };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const existingData = reads.reconSnap?.exists ? reads.reconSnap.data() : null;
        if (existingData) {
          const existingBusinessId = existingData.businessId || existingData.business_id;
          if (existingBusinessId && existingBusinessId !== auth.businessId) {
            throw new FinopsException(
              "TENANT_ISOLATION_VIOLATION",
              "Bank reconciliation belongs to a different business."
            );
          }
          const actorBranchId = actor?.branch_id;
          if (
            auth.role === "MANAGER" &&
            existingData.branchId &&
            actorBranchId &&
            existingData.branchId !== actorBranchId
          ) {
            throw new FinopsException(
              "FORBIDDEN_BRANCH_ACCESS",
              "Manager cannot modify a reconciliation outside their assigned branch."
            );
          }
          if (existingData.status === "COMPLETED" || existingData.status === "LOCKED") {
            throw new FinopsException(
              "RECONCILIATION_LOCKED",
              `Reconciliation '${reconId}' is already ${existingData.status} and cannot be modified.`
            );
          }
        }

        if (reads.lockSnap?.exists) {
          const lockData = reads.lockSnap.data();
          if (lockData?.reconciliationId && lockData.reconciliationId !== reconId) {
            throw new FinopsException(
              "DUPLICATE_RECONCILIATION",
              `A reconciliation ('${lockData.reconciliationId}') already exists for account ${bankAccountCode} on period ${statementStartDate} to ${statementEndDate}.`
            );
          }
        }

        for (const docSnap of reads.periodDocs) {
          if (docSnap.id !== reconId) {
            throw new FinopsException(
              "DUPLICATE_RECONCILIATION",
              `A reconciliation ('${docSnap.id}') already exists for account ${bankAccountCode} on period ${statementStartDate} to ${statementEndDate}.`
            );
          }
        }

        // Verify referenced ledger transactions exist in same tenant & currency
        summary.matchedTransactionIds.forEach((txId, idx) => {
          const snap = reads.ledgerSnaps[idx];
          if (!snap?.exists) {
            throw new FinopsException(
              "REFERENCED_LEDGER_TX_NOT_FOUND",
              `Matched ledger transaction '${txId}' does not exist.`
            );
          }
          const txData = snap.data() || {};
          const txBusinessId = txData.business_id || txData.businessId;
          if (txBusinessId !== auth.businessId) {
            throw new FinopsException(
              "TENANT_ISOLATION_VIOLATION",
              `Matched ledger transaction '${txId}' belongs to another business.`
            );
          }
          const txCurrency = String(txData.currency || "HTG").toUpperCase();
          if (txCurrency !== currency) {
            throw new FinopsException(
              "CURRENCY_MISMATCH",
              `Ledger transaction '${txId}' currency (${txCurrency}) does not match reconciliation currency (${currency}).`
            );
          }
        });

        // Verify referenced cash settlements exist in same tenant & currency
        summary.matchedSettlementIds.forEach((sId, idx) => {
          const snap = reads.settlementSnaps[idx];
          if (!snap?.exists) {
            throw new FinopsException(
              "REFERENCED_SETTLEMENT_NOT_FOUND",
              `Matched cash settlement '${sId}' does not exist.`
            );
          }
          const sData = snap.data() || {};
          const sBusinessId = sData.business_id || sData.businessId;
          if (sBusinessId !== auth.businessId) {
            throw new FinopsException(
              "TENANT_ISOLATION_VIOLATION",
              `Matched cash settlement '${sId}' belongs to another business.`
            );
          }
          const sCurrency = String(sData.currency || "HTG").toUpperCase();
          if (sCurrency !== currency) {
            throw new FinopsException(
              "CURRENCY_MISMATCH",
              `Cash settlement '${sId}' currency (${sCurrency}) does not match reconciliation currency (${currency}).`
            );
          }
        });

        const persisted: BankReconciliation = {
          id: reconId,
          businessId: auth.businessId,
          ...(branchId ? { branchId } : existingData?.branchId ? { branchId: existingData.branchId } : {}),
          bankAccountCode,
          currency,
          statementStartDate,
          statementEndDate,
          statementOpeningBalanceCents: Math.round(Number(body?.statementOpeningBalanceCents || 0)),
          statementClosingBalanceCents: Math.round(Number(body?.statementClosingBalanceCents || 0)),
          ledgerOpeningBalanceCents: Math.round(Number(body?.ledgerOpeningBalanceCents || 0)),
          ledgerClosingBalanceCents: Math.round(Number(body?.ledgerClosingBalanceCents || 0)),
          statementLines,
          reconciledCount: summary.reconciledCount,
          unreconciledCount: summary.unreconciledCount,
          discrepancyDeltaCents: Math.round(Number(body?.discrepancyDeltaCents || 0)),
          isBalanced: breakdown.unexplainedDifferenceCents === 0,
          // Draft saves remain IN_PROGRESS until explicitly finalized via finalizeReconciliation
          status: "IN_PROGRESS",
          updatedBy: auth.uid,
          updatedAt: serverIsoDate,
          ...(typeof body?.notes === "string" ? { notes: body.notes.trim() } : existingData?.notes ? { notes: existingData.notes } : {}),
          matchedTransactionIds: summary.matchedTransactionIds,
          matchedSettlementIds: summary.matchedSettlementIds,
          breakdown
        };

        transaction.set(reads.reconRef, persisted, { merge: false });
        transaction.set(
          reads.lockRef,
          {
            reconciliationId: reconId,
            businessId: auth.businessId,
            bankAccountCode,
            statementStartDate,
            statementEndDate,
            currency,
            status: "IN_PROGRESS",
            updatedAt: serverIsoDate
          },
          { merge: true }
        );

        return {
          result: { reconciliation: persisted },
          audit: {
            action: existingData ? "BANK_RECONCILIATION_UPDATED" : "BANK_RECONCILIATION_CREATED",
            referenceId: reconId,
            status: "SUCCESS",
            details: `Bank reconciliation ${reconId} (${bankAccountCode} ${currency} ${statementStartDate}..${statementEndDate}) saved`,
            metadata: {
              targetCollection: "bank_reconciliations",
              bankAccountCode,
              currency,
              statementStartDate,
              statementEndDate,
              reconciledCount: summary.reconciledCount,
              unreconciledCount: summary.unreconciledCount,
              unexplainedDifferenceCents: breakdown.unexplainedDifferenceCents
            }
          }
        };
      }
    });

    return {
      replayed,
      reconciliation: result.reconciliation
    };
  }

  /**
   * Finalizes (COMPLETED / LOCKED) a saved bank reconciliation.
   * Once finalized, subsequent edits are rejected as immutable.
   */
  public static async finalizeReconciliation(params: {
    adminDb: any;
    actor: AuthenticatedUser | undefined;
    idempotencyKey: string;
    reconciliationId: string;
    body: Record<string, any>;
  }): Promise<{ replayed: boolean; reconciliation: BankReconciliation }> {
    const { adminDb, actor, idempotencyKey, reconciliationId, body } = params;
    const businessId = String(body?.businessId || body?.business_id || "").trim();
    const targetStatus: "COMPLETED" | "LOCKED" = body?.lock === true ? "LOCKED" : "COMPLETED";
    const notes = typeof body?.notes === "string" ? body.notes.trim() : "";

    if (!reconciliationId) {
      throw new FinopsException("MISSING_RECONCILIATION_ID", "reconciliationId is required.");
    }
    if (!businessId) {
      throw new FinopsException("MISSING_BUSINESS_ID", "businessId is required.");
    }

    const { replayed, result } = await FinancialTransactionContext.execute({
      adminDb,
      authorization: {
        actor,
        operation: "LEDGER_WRITE",
        targetBusinessId: businessId,
        targetBranchId: body?.branchId ? String(body.branchId).trim() : undefined
      },
      operationName: "BANK_RECONCILIATION_FINALIZE",
      idempotencyKey,
      requestPayload: {
        reconciliationId,
        businessId,
        targetStatus,
        notes
      },
      prepareReads: async (transaction) => {
        const reconRef = adminDb.collection("bank_reconciliations").doc(reconciliationId);
        const reconSnap = await transaction.get(reconRef);
        const existingData = reconSnap?.exists ? reconSnap.data() : null;
        const lockRef = existingData
          ? adminDb
              .collection("bank_reconciliation_locks")
              .doc(
                buildPeriodKey(
                  existingData.businessId || businessId,
                  existingData.bankAccountCode || "",
                  existingData.statementStartDate || "",
                  existingData.statementEndDate || ""
                )
              )
          : null;
        return { reconRef, reconSnap, lockRef };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        if (!reads.reconSnap?.exists) {
          throw new FinopsException(
            "RECONCILIATION_NOT_FOUND",
            `Bank reconciliation '${reconciliationId}' does not exist.`
          );
        }

        const existingData = reads.reconSnap.data() as BankReconciliation;
        const existingBusinessId = existingData.businessId || (existingData as any).business_id;
        if (existingBusinessId !== auth.businessId) {
          throw new FinopsException(
            "TENANT_ISOLATION_VIOLATION",
            "Cannot finalize a reconciliation belonging to another business."
          );
        }
        const actorBranchId = actor?.branch_id;
        if (
          auth.role === "MANAGER" &&
          existingData.branchId &&
          actorBranchId &&
          existingData.branchId !== actorBranchId
        ) {
          throw new FinopsException(
            "FORBIDDEN_BRANCH_ACCESS",
            "Manager cannot finalize a reconciliation outside their assigned branch."
          );
        }
        if (existingData.status === "COMPLETED" || existingData.status === "LOCKED") {
          throw new FinopsException(
            "RECONCILIATION_LOCKED",
            `Bank reconciliation '${reconciliationId}' is already finalized (${existingData.status}).`
          );
        }

        const effectiveNotes = notes || existingData.notes || "";
        const unexplained = existingData.breakdown?.unexplainedDifferenceCents ?? 0;
        if ((!existingData.isBalanced || unexplained !== 0) && !effectiveNotes) {
          throw new FinopsException(
            "UNBALANCED_RECONCILIATION_NOTES_REQUIRED",
            "Des notes justificatives sont requises pour finaliser un rapprochement avec écart résiduel."
          );
        }

        const finalized: BankReconciliation = {
          ...existingData,
          status: targetStatus,
          reconciledBy: auth.uid,
          reconciledAt: serverIsoDate,
          finalizedBy: auth.uid,
          finalizedAt: serverIsoDate,
          updatedBy: auth.uid,
          updatedAt: serverIsoDate,
          ...(effectiveNotes ? { notes: effectiveNotes } : {}),
          ...(targetStatus === "LOCKED"
            ? { lockReason: body?.lockReason ? String(body.lockReason).trim() : "Clôture bancaire verrouillée" }
            : {})
        };

        transaction.set(reads.reconRef, finalized, { merge: false });
        if (reads.lockRef) {
          transaction.set(
            reads.lockRef,
            {
              reconciliationId,
              status: targetStatus,
              finalizedAt: serverIsoDate,
              finalizedBy: auth.uid
            },
            { merge: true }
          );
        }

        return {
          result: { reconciliation: finalized },
          audit: {
            action: "BANK_RECONCILIATION_FINALIZED",
            referenceId: reconciliationId,
            status: "SUCCESS",
            details: `Bank reconciliation ${reconciliationId} finalized with status ${targetStatus}`,
            metadata: {
              targetCollection: "bank_reconciliations",
              status: targetStatus,
              bankAccountCode: existingData.bankAccountCode,
              currency: existingData.currency || "HTG",
              isBalanced: existingData.isBalanced,
              unexplainedDifferenceCents: unexplained
            }
          }
        };
      }
    });

    return {
      replayed,
      reconciliation: result.reconciliation
    };
  }
}
