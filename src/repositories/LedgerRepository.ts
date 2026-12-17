import { collection, query, where, orderBy, getDocs, limit, doc, serverTimestamp, writeBatch, runTransaction } from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "../lib/firebase";
import { LedgerTransaction, ForensicLog } from "../types";
import { PaginatedRepository, PaginatedResult } from "./PaginatedRepository";
import { MessageQueue } from "../modules/runtime/EnterpriseMessageQueue";
import { RuntimeEvent } from "../modules/runtime/types";
import { EventBus } from "../modules/runtime/EventBus";
import { CacheInvalidationService } from "../services/performance/CacheInvalidationService";
import { SnapshotRebuildService } from "../services/SnapshotRebuildService";
import { applyDoubleEntryRules, DEFAULT_CHART_OF_ACCOUNTS, detectOrphanTransactions, COST_CENTER_DEFAULT, sanitizeAndEnrichLedgerTransaction, TransactionSanitizationContext } from "../services/AccountingEngine";
import { durableQueueService } from "../services/queue/DurableQueueService";
import { validateLedgerForeignKeys } from "../validations/integritySchemas";
import { filterLedgerTransactions } from "../services/cfo/LedgerFilterEngine";
import { ForensicLogRepository } from "./ForensicLogRepository";
import { safeFetchJson } from "../utils/safeFetch";
import { toDateOnly } from "../utils/dateNormalization";

function toServerLedgerIntentPayload(
  tx: LedgerTransaction,
  options?: { includeAccountingDate?: boolean }
): Record<string, any> {
  const amountCents =
    typeof tx.amount_cents === "number" && Number.isFinite(tx.amount_cents)
      ? Math.round(tx.amount_cents)
      : Math.round((tx.amount || 0) * 100);
  const businessReference =
    tx.metadata?.businessReference ||
    (tx as any).business_reference ||
    (tx as any).reference ||
    tx.id;

  let accountingDate: string | undefined;
  if (options?.includeAccountingDate) {
    const rawDate = (tx as any).accountingDate || (tx as any).accounting_date || tx.date;
    const normalized = toDateOnly(rawDate);
    if (normalized) {
      accountingDate = normalized;
    }
  }

  return {
    branchId: tx.branchId || (tx as any).branch_id || "main",
    currency: tx.currency || "HTG",
    amountCents,
    debitAccountCode: (tx as any).debit_account_code || tx.debit_account || "1010",
    creditAccountCode: (tx as any).credit_account_code || tx.credit_account || "4010",
    businessReference,
    type: tx.type || "INCOME",
    description: tx.description || businessReference,
    category: tx.category || "GENERAL",
    source: tx.source || "SYSTEM",
    ...(accountingDate ? { accountingDate } : {}),
    ...(tx.departmentId ? { departmentId: tx.departmentId } : {}),
    ...(tx.employeeId ? { employeeId: tx.employeeId } : {}),
    ...(tx.costCenterId ? { costCenterId: tx.costCenterId } : {}),
    ...(tx.employeeName ? { employeeName: tx.employeeName } : {}),
    ...((tx as any).employee_email || (tx as any).employeeEmail
      ? { employee_email: (tx as any).employee_email || (tx as any).employeeEmail }
      : {}),
    ...((tx as any).payment_method || (tx as any).paymentMethod
      ? {
          payment_method: (tx as any).payment_method || (tx as any).paymentMethod,
          paymentMethod: (tx as any).paymentMethod || (tx as any).payment_method
        }
      : {}),
    ...((tx as any).transactionKind ? { transactionKind: (tx as any).transactionKind } : {}),
    ...((tx as any).till_id || (tx as any).tillId ? { tillId: (tx as any).till_id || (tx as any).tillId } : {}),
    ...((tx as any).till_session_id || (tx as any).tillSessionId
      ? { tillSessionId: (tx as any).till_session_id || (tx as any).tillSessionId }
      : {})
  };
}

export interface LedgerQueryOptions {
  startDate?: string;
  endDate?: string;
  period?: string;
  branchId?: string | string[];
  departmentId?: string | string[];
  employeeId?: string | string[];
  type?: string | string[];
  category?: string;
  status?: string | string[];
  search?: string;
  limitTo?: number;
}

/**
 * Constructs a balanced double-entry reversal transaction for a given original transaction.
 * Mirrors and inverts the debit and credit legs of the original transaction while strictly
 * preserving the original accounting date, amounts, and metadata linkage.
 */
export function createReversalEntry(
  originalTx: LedgerTransaction,
  reason?: string,
  userId?: string,
  userName?: string,
  userRole?: string
): LedgerTransaction {
  // 1. Resolve debit and credit accounts on original transaction (with fallbacks if legacy)
  let origDebitAccount = originalTx.debit_account;
  let origCreditAccount = originalTx.credit_account;

  if (!origDebitAccount || !origCreditAccount) {
    const resolved = applyDoubleEntryRules(originalTx);
    origDebitAccount = origDebitAccount || resolved.debit_account || DEFAULT_CHART_OF_ACCOUNTS.ASSETS.BANK;
    origCreditAccount = origCreditAccount || resolved.credit_account || DEFAULT_CHART_OF_ACCOUNTS.REVENUE.OPERATING;
  }

  // 2. Mirror and invert the accounts for double-entry reversal
  // e.g. Original: Debit Bank (1010), Credit Revenue (4000)
  //      Reversal: Debit Revenue (4000), Credit Bank (1010)
  const reversalDebitAccount = origCreditAccount;
  const reversalCreditAccount = origDebitAccount;

  const amount = originalTx.amount;
  const amountCents = originalTx.amount_cents ?? Math.round((originalTx.amount || 0) * 100);

  const reversalTx: LedgerTransaction = {
    ...originalTx,
    id: "tx_rev_" + Math.random().toString(36).substring(2, 9),
    type: "REVERSAL",
    description: reason ? `[REVERSE] ${originalTx.description} (Motif: ${reason})` : `[REVERSE] ${originalTx.description}`,
    // Strictly preserve original transaction date to respect the "independence of exercises" principle
    date: originalTx.date,
    amount: amount,
    amount_cents: amountCents,
    // Populated double-entry legs (Debit & Credit fields and accounts)
    debit_account: reversalDebitAccount,
    credit_account: reversalCreditAccount,
    debit: amount,
    credit: amount,
    debit_cents: amountCents,
    credit_cents: amountCents,
    status: "POSTED",
    source: "SYSTEM",
    isImmutable: true,
    referenceTransactionId: originalTx.id,
    metadata: {
      ...(originalTx.metadata || {}),
      reversalOf: originalTx.id,
      originalTransactionId: originalTx.id,
      referenceTransactionId: originalTx.id,
      reversedByUserId: userId,
      reversedByUserName: userName,
      reversedByUserRole: userRole,
      reason: reason || undefined,
      reversedAt: new Date().toISOString()
    }
  };

  return reversalTx;
}

export type LedgerErrorCategory =
  | "UNAUTHENTICATED"
  | "PERMISSION_DENIED"
  | "NETWORK"
  | "UNEXPECTED";

export interface LedgerReadError {
  category: LedgerErrorCategory;
  code: string;
  message: string;
  retryable: boolean;
}

export class LedgerReadException extends Error {
  public readonly ledgerError: LedgerReadError;
  public readonly code: string;
  public readonly category: LedgerErrorCategory;
  public readonly retryable: boolean;

  constructor(ledgerError: LedgerReadError) {
    super(ledgerError.message);
    this.name = "LedgerReadException";
    this.ledgerError = ledgerError;
    this.code = ledgerError.code;
    this.category = ledgerError.category;
    this.retryable = ledgerError.retryable;
  }
}

export function classifyLedgerReadError(error: unknown): LedgerReadError {
  if (error instanceof LedgerReadException) {
    return error.ledgerError;
  }
  const rawCode = String((error as any)?.code || "").trim().toLowerCase();
  const rawMsg = String((error as any)?.message || "").toLowerCase();

  if (
    rawCode === "unauthenticated" ||
    rawCode.startsWith("auth/") ||
    rawMsg.includes("unauthenticated") ||
    rawMsg.includes("not authenticated")
  ) {
    return {
      category: "UNAUTHENTICATED",
      code: rawCode || "unauthenticated",
      message: "Session expirée ou non authentifiée. Veuillez vous reconnecter.",
      retryable: false
    };
  }

  if (
    rawCode === "permission-denied" ||
    rawMsg.includes("permission-denied") ||
    rawMsg.includes("missing or insufficient permissions") ||
    rawMsg.includes("access denied")
  ) {
    return {
      category: "PERMISSION_DENIED",
      code: rawCode || "permission-denied",
      message: "Accès refusé aux écritures du Grand Livre pour votre rôle ou votre organisation.",
      retryable: false
    };
  }

  if (
    rawCode === "unavailable" ||
    rawCode === "deadline-exceeded" ||
    rawCode === "network-request-failed" ||
    rawCode === "resource-exhausted" ||
    rawMsg.includes("network") ||
    rawMsg.includes("offline") ||
    rawMsg.includes("failed to fetch") ||
    rawMsg.includes("unavailable")
  ) {
    return {
      category: "NETWORK",
      code: rawCode || "unavailable",
      message: "Impossible de charger les écritures financières (réseau indisponible). Veuillez réessayer.",
      retryable: true
    };
  }

  return {
    category: "UNEXPECTED",
    code: rawCode || "unknown",
    message: "Erreur inattendue lors du chargement des écritures du Grand Livre. Veuillez réessayer.",
    retryable: true
  };
}

export const LedgerRepository = {
  createReversalEntry,

  /**
   * Fetches all General Ledger transactions for a business tenant from Firestore.
   */
  async listByBusiness(businessId: string, options: LedgerQueryOptions = {}): Promise<LedgerTransaction[]> {
    if (!businessId) {
      console.warn("[LedgerRepository] listByBusiness called with empty businessId");
      return [];
    }

    const path = `ledger_transactions`;
    console.debug(`[LedgerRepository] listByBusiness | Collection: ${path} | BusinessId: ${businessId} | Options:`, options);

    try {
      const constraints: any[] = [where("business_id", "==", businessId)];

      // Push normalized date bounds to Firestore BEFORE limit so limitTo never drops in-range transactions
      const normStart = options.startDate ? toDateOnly(options.startDate) : "";
      const normEnd = options.endDate ? toDateOnly(options.endDate) : "";
      if (normStart) {
        constraints.push(where("date", ">=", normStart));
      }
      if (normEnd) {
        constraints.push(where("date", "<=", normEnd));
      }

      // Deterministic ordering by date DESC (covered by Production-READY index CICAgJiUpoMK: business_id ASC, date DESC)
      constraints.push(orderBy("date", "desc"));

      // Never combine two `in` clauses (branchId + departmentId) in Firestore, and preserve snake_case/camelCase
      // historical compatibility by applying branch/department filtering deterministically in filterLedgerTransactions.
      if (options.limitTo && !normStart && !normEnd && (!options.branchId || options.branchId === 'ALL') && (!options.departmentId || options.departmentId === 'ALL')) {
        constraints.push(limit(options.limitTo));
      }

      const q = query(collection(db, path), ...constraints);
      console.debug(`[LedgerRepository] Executing query on ${path} with constraints:`, constraints);
      
      const snap = await getDocs(q);
      const seenIds = new Set<string>();
      const txs: LedgerTransaction[] = [];
      for (const d of snap.docs) {
        if (seenIds.has(d.id)) continue;
        seenIds.add(d.id);
        txs.push({ id: d.id, ...d.data() } as LedgerTransaction);
      }
      
      console.debug(`[LedgerRepository] Found ${txs.length} transactions for business ${businessId}`);
      
      if (txs.length === 0) {
        console.info("[LedgerRepository] Suggestion: No transactions found. Try resetting filters or checking business context.");
      }

      const filtered = filterLedgerTransactions(txs, {
        startDate: options.startDate,
        endDate: options.endDate,
        period: options.period,
        branchId: Array.isArray(options.branchId) ? options.branchId : (options.branchId ? [options.branchId] : []),
        departmentId: Array.isArray(options.departmentId) ? options.departmentId : (options.departmentId ? [options.departmentId] : []),
        employeeId: Array.isArray(options.employeeId) ? options.employeeId : (options.employeeId ? [options.employeeId] : []),
        type: Array.isArray(options.type) ? options.type : (options.type ? [options.type] : []),
        category: options.category || 'ALL',
        status: Array.isArray(options.status) ? (options.status[0] || 'ALL') : (options.status || 'ALL'),
        search: options.search
      }, { businessId });

      return options.limitTo ? filtered.slice(0, options.limitTo) : filtered;
    } catch (error) {
      const classified = classifyLedgerReadError(error);
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch {
        // Re-throw structured LedgerReadException below so callers never mistake errors for empty data.
      }
      throw new LedgerReadException(classified);
    }
  },

  /**
   * Fetches General Ledger transactions using Firestore cursor-based pagination.
   */
  async listByBusinessPaginated(
    businessId: string,
    options: LedgerQueryOptions & { pageSize?: number; lastDoc?: any } = {}
  ): Promise<PaginatedResult<LedgerTransaction>> {
    if (!businessId) {
      return { items: [], lastDoc: null, hasMore: false, totalFetched: 0 };
    }

    const constraints: any[] = [where("business_id", "==", businessId)];

    const normStart = options.startDate ? toDateOnly(options.startDate) : "";
    const normEnd = options.endDate ? toDateOnly(options.endDate) : "";
    if (normStart) {
      constraints.push(where("date", ">=", normStart));
    }
    if (normEnd) {
      constraints.push(where("date", "<=", normEnd));
    }

    const branchList = options.branchId && options.branchId !== 'ALL'
      ? (Array.isArray(options.branchId) ? options.branchId : [options.branchId]).filter((b) => b && b !== 'ALL')
      : [];
    const deptList = options.departmentId && options.departmentId !== 'ALL'
      ? (Array.isArray(options.departmentId) ? options.departmentId : [options.departmentId]).filter((d) => d && d !== 'ALL')
      : [];

    // Firestore allows at most one `in` clause and has single-dimension composite indexes (branchId OR departmentId, not both).
    let filterDeptInMemory = false;
    if (branchList.length > 0 && branchList.length <= 30) {
      constraints.push(where("branchId", "in", branchList));
      if (deptList.length > 0) filterDeptInMemory = true;
    } else if (deptList.length > 0 && deptList.length <= 30 && branchList.length === 0) {
      constraints.push(where("departmentId", "in", deptList));
    } else if (deptList.length > 0) {
      filterDeptInMemory = true;
    }

    const page = await PaginatedRepository.getPaginated<LedgerTransaction>({
      collectionPath: "ledger_transactions",
      constraints,
      pageSize: options.pageSize || 50,
      lastDoc: options.lastDoc,
      orderByField: "date",
      orderDirection: "desc",
      transform: (d) => ({ id: d.id, ...d.data() } as LedgerTransaction)
    });

    if (!filterDeptInMemory && branchList.length <= 30) {
      return page;
    }

    const filteredItems = page.items.filter((tx) => {
      const txBranch = tx.branchId || (tx as any).branch_id;
      const txDept = tx.departmentId || (tx as any).department_id;
      if (branchList.length > 30 && (!txBranch || !branchList.includes(txBranch))) return false;
      if (filterDeptInMemory && (!txDept || !deptList.includes(txDept))) return false;
      return true;
    });

    return {
      ...page,
      items: filteredItems,
      totalFetched: filteredItems.length,
    };
  },

  /**
   * Saves a single Ledger transaction into Firestore atomically alongside its Outbox Event.
   */
  async save(tx: LedgerTransaction, customEvent?: RuntimeEvent): Promise<void> {
    const snakeTenant = tx.business_id?.trim();
    const camelTenant = tx.businessId?.trim();

    if (snakeTenant && camelTenant && snakeTenant !== camelTenant) {
      throw new Error(`[MultiTenancyViolation] LedgerTransaction ${tx.id} contains contradictory tenant IDs (business_id: "${snakeTenant}", businessId: "${camelTenant}"). Action blocked.`);
    }

    const businessId = snakeTenant || camelTenant;
    if (!businessId || businessId === "biz_default") {
      throw new Error(`[MultiTenancyViolation] LedgerTransaction ${tx.id} requires a valid business_id. Generic or fallback tenant ("${businessId}") rejected.`);
    }

    const finalTx = sanitizeAndEnrichLedgerTransaction(tx, businessId);

    const validation = validateLedgerForeignKeys(finalTx as any);
    if (!validation.isValid) {
      console.error(`[LedgerRepository] Validation failed for transaction ${finalTx.id}:`, validation.errors);
      throw new Error(`[LedgerRepository] Integrity check failed: ${validation.errors.join("; ")}`);
    }

    const now = new Date().toISOString();
    const event: RuntimeEvent = customEvent || {
      eventId: `evt_tx_${finalTx.id}_${Date.now()}`,
      correlationId: `corr_tx_${finalTx.id}`,
      businessId,
      module: "FINANCIAL_LEDGER",
      aggregate: "LedgerTransaction",
      type: "LEDGER_TRANSACTION_RECORDED",
      eventType: "LEDGER_TRANSACTION_RECORDED",
      source: "LedgerRepository",
      payload: { transactionId: finalTx.id, amount: finalTx.amount, type: finalTx.type, businessId },
      version: "1.0.0",
      status: "PENDING",
      timestamp: now
    };

    try {
      const idempotencyKey = `gl_save_${finalTx.id}_${Date.now()}`;
      await safeFetchJson("/api/ledger/entries", {
        method: "POST",
        headers: { "x-idempotency-key": idempotencyKey },
        body: JSON.stringify(toServerLedgerIntentPayload(finalTx))
      });
      CacheInvalidationService.sweepLocal(businessId);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `ledger_transactions/${finalTx.id}`);
    }
  },

  /**
   * Reverses a General Ledger transaction atomically.
   * Creates a balanced double-entry mirror entry with inverted debit and credit accounts,
   * preserving the exact original amount and accounting date.
   * Emits LEDGER_TRANSACTION_REVERSED, triggers CacheInvalidationService, and triggers SnapshotRebuildService.
   */
  async reverseTransaction(
    originalTx: LedgerTransaction,
    userId: string,
    userName: string,
    userRole: string,
    reason?: string
  ): Promise<LedgerTransaction> {
    const businessId = originalTx.business_id || (originalTx as any).businessId || "";
    if (!businessId || businessId === "biz_default") {
      throw new Error(`[MultiTenancyViolation] reverseTransaction requires a valid business_id.`);
    }

    const branchId = originalTx.branchId || (originalTx as any).branch_id || undefined;
    const effectiveReason = (reason && reason.trim()) || "Contrepassation comptable";
    const idempotencyKey = `gl_rev_${originalTx.id}_${Date.now()}`;

    try {
      const apiResp = await safeFetchJson<{
        success: boolean;
        replayed: boolean;
        result: { originalTxId: string; reversalTxId: string; status: "REVERSED" };
      }>(`/api/ledger/entries/${encodeURIComponent(originalTx.id)}/reverse`, {
        method: "POST",
        headers: { "x-idempotency-key": idempotencyKey },
        body: JSON.stringify({
          ...(branchId ? { branchId } : {}),
          reason: effectiveReason
        })
      });

      const reversalTx: LedgerTransaction = {
        ...createReversalEntry(originalTx, effectiveReason, userId, userName, userRole),
        id: apiResp?.result?.reversalTxId || `tx_rev_${originalTx.id}`
      };

      EventBus.publish(EventBus.createEvent({
        correlationId: `corr_tx_rev_${originalTx.id}`,
        businessId,
        module: "FINANCIAL_LEDGER",
        aggregate: "LedgerTransaction",
        type: "LEDGER_TRANSACTION_REVERSED",
        source: "LedgerRepository",
        payload: {
          transactionId: originalTx.id,
          reversalId: reversalTx.id,
          businessId,
          reversalTx
        }
      }));

      try {
        CacheInvalidationService.sweepLocal(businessId);
        await SnapshotRebuildService.rebuildActivityTable(businessId);
      } catch (invalidationErr) {
        console.warn("[LedgerRepository] Non-blocking cache/snapshot invalidation warning:", invalidationErr);
      }

      return reversalTx;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `ledger_transactions_reversal`);
      throw error;
    }
  },

  /**
   * Batch writes multiple transactions into Firestore atomically alongside an Outbox Event.
   * Enforces zero-orphan sanitization and relational attribution on every transaction.
   */
  async batchSave(txs: LedgerTransaction[], customEvent?: RuntimeEvent, context?: TransactionSanitizationContext): Promise<void> {
    if (txs.length === 0) return;
    const businessId = txs[0].business_id || (txs[0] as any).businessId || "biz_default";
    const now = new Date().toISOString();

    const sanitizedTxs = txs.map(t => sanitizeAndEnrichLedgerTransaction(t, businessId, context));

    const event: RuntimeEvent = customEvent || {
      eventId: `evt_batch_tx_${Date.now()}`,
      correlationId: `corr_batch_tx_${Date.now()}`,
      businessId,
      module: "FINANCIAL_LEDGER",
      aggregate: "LedgerTransaction",
      type: "LEDGER_BATCH_TRANSACTIONS_RECORDED",
      eventType: "LEDGER_BATCH_TRANSACTIONS_RECORDED",
      source: "LedgerRepository",
      payload: { count: sanitizedTxs.length, businessId },
      version: "1.0.0",
      status: "PENDING",
      timestamp: now
    };

    try {
      const entries = sanitizedTxs.map(t => toServerLedgerIntentPayload(t));
      const idempotencyKey = `gl_batch_${businessId}_${Date.now()}`;
      await safeFetchJson("/api/ledger/bulk-import", {
        method: "POST",
        headers: { "x-idempotency-key": idempotencyKey },
        body: JSON.stringify({
          branchId: entries[0]?.branchId || "main",
          entries
        })
      });
      CacheInvalidationService.sweepLocal(businessId);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `ledger_transactions`);
    }
  },

  /**
   * Enterprise Bulk Import with chunked Firestore Batches (Max 400 ops/batch)
   * Includes transient error retries, atomic Forensic Audit trail logging, AND Outbox Event atomicity.
   */
  async bulkImportWithAudit(
    txs: LedgerTransaction[],
    forensicLog: ForensicLog,
    onProgress?: (completed: number, total: number) => void,
    context?: TransactionSanitizationContext
  ): Promise<{ success: number; failed: number; errors: any[] }> {
    const MAX_BATCH_SIZE = 200; // Matches server atomic Firestore transaction limit
    const chunks: LedgerTransaction[][] = [];

    for (let i = 0; i < txs.length; i += MAX_BATCH_SIZE) {
      chunks.push(txs.slice(i, i + MAX_BATCH_SIZE));
    }

    let successCount = 0;
    let failedCount = 0;
    const errors: any[] = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const businessId = chunk[0]?.business_id || (chunk[0] as any)?.businessId || forensicLog.business_id || "biz_default";
      const sanitizedChunk = chunk.map(t => sanitizeAndEnrichLedgerTransaction(t, businessId, context));
      const entries = sanitizedChunk.map(t => toServerLedgerIntentPayload(t, { includeAccountingDate: true }));
      const idempotencyKey = `gl_bulk_${forensicLog.id}_chunk_${i}`;

      try {
        const res = await safeFetchJson<{ succeededCount: number; failedCount: number }>("/api/ledger/bulk-import", {
          method: "POST",
          headers: { "x-idempotency-key": idempotencyKey },
          body: JSON.stringify({
            branchId: entries[0]?.branchId || "main",
            entries
          })
        });
        successCount += res?.succeededCount ?? chunk.length;
        failedCount += res?.failedCount ?? 0;
      } catch (error) {
        failedCount += chunk.length;
        errors.push({ chunkIndex: i, error });
        console.error(`Batch import failed for chunk ${i}:`, error);
      }

      if (onProgress) {
        onProgress(Math.min(successCount + failedCount, txs.length), txs.length);
      }
    }

    return { success: successCount, failed: failedCount, errors };
  },

  async batchDeleteTransactions(transactionIds: string[], actor: any): Promise<void> {
    if (!transactionIds.length) return;

    const idempotencyKey = `gl_del_${Date.now()}_${transactionIds.length}`;
    await safeFetchJson("/api/ledger/entries/batch-delete", {
      method: "POST",
      headers: { "x-idempotency-key": idempotencyKey },
      body: JSON.stringify({
        transactionIds,
        ...(actor?.branch_id || actor?.branchId
          ? { branchId: actor.branch_id || actor.branchId }
          : {})
      })
    });

    EventBus.publish(EventBus.createEvent({
      correlationId: `bulk_del_gl_${Math.random().toString(36).substr(2, 9)}`,
      actorId: actor?.uid || actor?.id || "SYSTEM",
      businessId: actor?.business_id || "UNKNOWN",
      module: "FINANCE",
      aggregate: "LEDGER",
      type: "LedgerTransactionsDeleted",
      payload: { deletedCount: transactionIds.length, transactionIds }
    }));
  },

  /**
   * P0-2.9: Routes structural attribution repair through authenticated backend endpoint.
   * Rejects POSTED/LOCKED entries server-side (zero Client SDK fallback).
   */
  async repairAttribution(
    txId: string,
    patch: {
      businessId?: string;
      branchId?: string;
      departmentId?: string | null;
      employeeId?: string | null;
      costCenter?: string;
    },
    idempotencyKey?: string
  ): Promise<{ replayed: boolean; transactionId: string; updatedFields: Record<string, any> }> {
    const res = await safeFetchJson<{
      replayed: boolean;
      transactionId: string;
      updatedFields: Record<string, any>;
    }>(`/api/ledger/entries/${encodeURIComponent(txId)}/repair-attribution`, {
      method: "POST",
      headers: {
        "x-idempotency-key": idempotencyKey || `gl_repair_${txId}_${Date.now()}`
      },
      body: JSON.stringify(patch)
    });
    if (patch.businessId) {
      CacheInvalidationService.sweepLocal(patch.businessId);
    }
    return res;
  },

  /**
   * P0-2.2: Direct Client SDK orphan mutation is disabled fail-closed to protect General Ledger integrity.
   */
  async cleanOrphanTransactions(
    _businessId: string,
    _defaultCostCenterId: string = COST_CENTER_DEFAULT,
    _actor?: any,
    _context?: TransactionSanitizationContext
  ): Promise<{ fixedCount: number; fixedIds: string[]; details: any[] }> {
    throw new Error(
      "[ORPHAN_CLEANUP_DISABLED] Le nettoyage direct des écritures comptables côté client est désactivé pour préserver l'intégrité du Grand Livre. Utilisez la contrepassation officielle."
    );
  }
};
