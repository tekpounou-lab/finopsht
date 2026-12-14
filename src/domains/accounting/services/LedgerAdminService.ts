import crypto from "crypto";
import { AuthenticatedUser } from "../../../modules/workflow/approval/serverAuthMiddleware";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { BackendAuthorizationService } from "../security/BackendAuthorizationService";
import {
  AccountingValidator,
  LedgerEntryValidationInput,
  ValidatedLedgerBlueprint
} from "../security/AccountingValidator";
import { FinancialTransactionContext } from "../security/FinancialTransactionContext";
import { LedgerTransaction } from "../../../types";
import {
  ACCOUNTING_PERIODS_COLLECTION,
  buildAccountingPeriodDocId,
  resolvePeriodKeyFromIsoDate,
} from "./AccountingPeriodService";

export const LEDGER_REFERENCE_LOCKS_COLLECTION = "ledger_reference_locks";
export const MAX_ATOMIC_BULK_ENTRIES = 200; // 2 writes/entry + audit + idem <= 402 (< 500 Firestore limit)
export const MAX_CHUNKED_BULK_ENTRIES = 1000;

const EXTRA_FORBIDDEN_CLIENT_KEYS = ["postedAt", "actor_uid", "tenant_id"] as const;
const DELETABLE_DRAFT_STATUSES = new Set(["DRAFT", "TEMP", "PENDING_IMPORT"]);

export interface DeleteDraftLedgerParams {
  adminDb: any;
  actor: AuthenticatedUser | null | undefined;
  actorStatus?: string;
  idempotencyKey: string;
  body: Record<string, any>;
  nowMs?: number;
}

export interface CreateLedgerEntryParams {
  adminDb: any;
  actor: AuthenticatedUser | null | undefined;
  actorStatus?: string;
  idempotencyKey: string;
  body: Record<string, any>;
  nowMs?: number;
}

export interface BulkImportLedgerParams {
  adminDb: any;
  actor: AuthenticatedUser | null | undefined;
  actorStatus?: string;
  idempotencyKey: string;
  body: Record<string, any>;
  nowMs?: number;
}

export interface ReverseLedgerEntryParams {
  adminDb: any;
  actor: AuthenticatedUser | null | undefined;
  actorStatus?: string;
  txId: string;
  idempotencyKey: string;
  body: Record<string, any>;
  nowMs?: number;
}

export function buildReferenceLockDocId(
  businessId: string,
  operationType: string,
  businessReference: string
): string {
  const safeBiz = businessId.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeOp = operationType.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "_");
  const refHash = crypto
    .createHash("sha256")
    .update(businessReference.trim())
    .digest("hex")
    .slice(0, 32);
  return `ref_${safeBiz}_${safeOp}_${refHash}`;
}

function generateServerTxId(prefix = "tx_gl"): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
}

function assertNoExtraForbiddenClientFields(raw: Record<string, any>): void {
  if (!raw || typeof raw !== "object") return;
  for (const key of EXTRA_FORBIDDEN_CLIENT_KEYS) {
    if (key in raw && raw[key] !== undefined) {
      throw new FinopsException(
        "CLIENT_SYSTEM_FIELD_FORBIDDEN",
        `Le champ système [${key}] ne peut pas être fourni par le client.`
      );
    }
  }
}

function resolveAmountCents(raw: Record<string, any>): unknown {
  if (raw.amountCents !== undefined) return raw.amountCents;
  if (raw.amount_cents !== undefined) return raw.amount_cents;
  if (typeof raw.amount === "number" && Number.isFinite(raw.amount)) {
    return Math.round(raw.amount * 100);
  }
  return undefined;
}

function resolveBusinessIdFromActorAndBody(
  actor: AuthenticatedUser | null | undefined,
  body: Record<string, any>
): string {
  const claimedBiz =
    typeof body.businessId === "string"
      ? body.businessId.trim()
      : typeof body.business_id === "string"
      ? body.business_id.trim()
      : "";
  if (actor?.isSuperAdmin && claimedBiz) {
    return claimedBiz;
  }
  return (actor?.business_id || "").trim() || claimedBiz;
}

function buildValidationInput(
  raw: Record<string, any>,
  businessId: string,
  branchId: string,
  options?: { allowClientAccountingDate?: boolean; fallbackAccountingDate?: string }
): LedgerEntryValidationInput {
  assertNoExtraForbiddenClientFields(raw);
  const amountCents = resolveAmountCents(raw);
  const debitAccountCode = raw.debitAccountCode ?? raw.debit_account_code ?? raw.debit_account;
  const creditAccountCode = raw.creditAccountCode ?? raw.credit_account_code ?? raw.credit_account;
  const businessReference = raw.businessReference ?? raw.business_reference ?? raw.reference;
  const rawAccountingDate =
    typeof raw.accountingDate === "string" && raw.accountingDate.trim()
      ? raw.accountingDate.trim()
      : typeof raw.accounting_date === "string" && raw.accounting_date.trim()
      ? raw.accounting_date.trim()
      : options?.fallbackAccountingDate;

  return {
    rawClientPayload: raw,
    businessId,
    businessIdAlias:
      typeof raw.business_id === "string" && typeof raw.businessId === "string"
        ? raw.business_id
        : undefined,
    branchId,
    currency: raw.currency ?? "HTG",
    expectedCurrency: raw.expectedCurrency,
    amountCents,
    debitAmountCents: raw.debitAmountCents ?? raw.debit_cents,
    creditAmountCents: raw.creditAmountCents ?? raw.credit_cents,
    debitAccountCode,
    creditAccountCode,
    businessReference,
    type: raw.type || "INCOME",
    description: typeof raw.description === "string" ? raw.description : "",
    category: typeof raw.category === "string" ? raw.category : "GENERAL",
    source: raw.source || "SYSTEM",
    tillId: typeof raw.tillId === "string" ? raw.tillId : raw.till_id,
    tillSessionId: typeof raw.tillSessionId === "string" ? raw.tillSessionId : raw.till_session_id,
    ...(rawAccountingDate !== undefined ? { accountingDate: rawAccountingDate } : {}),
    allowClientAccountingDate: Boolean(options?.allowClientAccountingDate)
  };
}

function enrichOptionalLedgerFields(
  entry: LedgerTransaction,
  raw: Record<string, any>,
  serverIsoDate: string
): LedgerTransaction & { postedAt: string } {
  return {
    ...entry,
    postedAt: serverIsoDate,
    ...(typeof raw.departmentId === "string" && raw.departmentId.trim()
      ? { departmentId: raw.departmentId.trim() }
      : {}),
    ...(typeof raw.employeeId === "string" && raw.employeeId.trim()
      ? { employeeId: raw.employeeId.trim() }
      : {}),
    ...(typeof raw.costCenterId === "string" && raw.costCenterId.trim()
      ? { costCenterId: raw.costCenterId.trim() }
      : {}),
    ...(typeof raw.employeeName === "string" && raw.employeeName.trim()
      ? { employeeName: raw.employeeName.trim() }
      : {})
  };
}

export class LedgerAdminService {
  /**
   * P0-2.1: Server-owned single General Ledger entry creation.
   */
  public static async createLedgerEntry(params: CreateLedgerEntryParams): Promise<{
    replayed: boolean;
    entry: LedgerTransaction;
    transactionId: string;
    businessReference: string;
  }> {
    const body = params.body || {};
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const targetBranchId =
      typeof body.branchId === "string"
        ? body.branchId.trim()
        : typeof body.branch_id === "string"
        ? body.branch_id.trim()
        : "";
    const operationType = String(body.operationType || body.type || "LEDGER_ENTRY")
      .trim()
      .toUpperCase();

    // Enforce authentication, RBAC, tenant, and branch scope BEFORE ledger validation
    const preAuth = BackendAuthorizationService.authorize({
      actor: params.actor,
      actorStatus: params.actorStatus,
      operation: "LEDGER_WRITE",
      targetBusinessId,
      targetBranchId: targetBranchId || undefined,
      claimedRole: body.role,
      claimedBusinessId: body.businessId ?? body.business_id
    });

    const validationInput = buildValidationInput(
      body,
      preAuth.businessId,
      targetBranchId || (params.actor?.branch_id || "").trim()
    );
    const blueprint = AccountingValidator.validateLedgerIntent(validationInput);

    const execRes = await FinancialTransactionContext.execute<
      { lockExists: boolean; existingTxId?: string; lockRef: any; periodClosed?: boolean; periodKey?: string },
      { transactionId: string; businessReference: string; entry: LedgerTransaction }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        actorStatus: params.actorStatus,
        operation: "LEDGER_WRITE",
        targetBusinessId,
        targetBranchId: targetBranchId || undefined,
        claimedRole: body.role,
        claimedBusinessId: body.businessId ?? body.business_id
      },
      operationName: "POST_LEDGER_ENTRY",
      idempotencyKey: params.idempotencyKey,
      requestPayload: {
        businessId: blueprint.businessId,
        branchId: blueprint.branchId,
        currency: blueprint.currency,
        amountCents: blueprint.amountCents,
        debitAccountCode: blueprint.debitAccountCode,
        creditAccountCode: blueprint.creditAccountCode,
        businessReference: blueprint.businessReference,
        operationType,
        type: blueprint.type,
        description: blueprint.description,
        category: blueprint.category
      },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const lockId = buildReferenceLockDocId(
          auth.businessId,
          operationType,
          blueprint.businessReference
        );
        const lockRef = params.adminDb.collection(LEDGER_REFERENCE_LOCKS_COLLECTION).doc(lockId);
        const lockSnap = await transaction.get(lockRef);

        const periodKey = resolvePeriodKeyFromIsoDate(
          typeof body.date === "string" ? body.date : undefined,
          params.nowMs
        );
        const periodRef = params.adminDb
          .collection(ACCOUNTING_PERIODS_COLLECTION)
          .doc(buildAccountingPeriodDocId(auth.businessId, periodKey));
        const periodSnap = await transaction.get(periodRef);

        return {
          lockExists: Boolean(lockSnap && lockSnap.exists),
          existingTxId: lockSnap?.exists ? lockSnap.data()?.transaction_id : undefined,
          lockRef,
          periodClosed: Boolean(periodSnap && periodSnap.exists && periodSnap.data()?.status === "CLOSED"),
          periodKey
        };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        if (reads.periodClosed) {
          throw new FinopsException(
            "ACCOUNTING_PERIOD_CLOSED",
            `Écriture rétroactive refusée : la période comptable [${reads.periodKey}] est clôturée.`
          );
        }
        if (reads.lockExists) {
          throw new FinopsException(
            "DUPLICATE_BUSINESS_REFERENCE",
            `La référence métier [${blueprint.businessReference}] existe déjà pour cette opération (transaction: ${reads.existingTxId || "EXISTANTE"}).`
          );
        }

        const txId = generateServerTxId("tx_gl");
        const baseEntry = AccountingValidator.buildOfficialLedgerEntry({
          id: txId,
          blueprint,
          signerId: auth.uid,
          serverIsoDate
        });
        const entry = enrichOptionalLedgerFields(baseEntry, body, serverIsoDate);

        const txRef = params.adminDb.collection("ledger_transactions").doc(entry.id);
        transaction.set(txRef, entry);
        transaction.set(reads.lockRef, {
          id: reads.lockRef.id,
          business_id: auth.businessId,
          operation_type: operationType,
          business_reference: blueprint.businessReference,
          transaction_id: entry.id,
          actor_uid: auth.uid,
          created_at: serverIsoDate
        });

        return {
          result: {
            transactionId: entry.id,
            businessReference: blueprint.businessReference,
            entry
          },
          audit: {
            action: "LEDGER_ENTRY_POSTED",
            referenceId: entry.id,
            status: "SUCCESS",
            details: `Écriture comptable officielle ${entry.id} (${blueprint.currency} ${blueprint.amountCents}c, ref=${blueprint.businessReference})`,
            afterState: {
              id: entry.id,
              business_id: auth.businessId,
              branchId: blueprint.branchId,
              amount_cents: blueprint.amountCents,
              currency: blueprint.currency,
              debit_account_code: blueprint.debitAccountCode,
              credit_account_code: blueprint.creditAccountCode,
              business_reference: blueprint.businessReference,
              status: "POSTED"
            }
          }
        };
      }
    });

    return {
      replayed: execRes.replayed,
      entry: execRes.result.entry,
      transactionId: execRes.result.transactionId,
      businessReference: execRes.result.businessReference
    };
  }

  /**
   * P0-2.1: Server-owned Bulk Import.
   * - <= 200 entries: single atomic Firestore transaction (all-or-nothing).
   * - 201..1000 entries: explicit sequential chunked mode (globalAtomic: false) with per-chunk idempotency.
   * - > 1000 entries: rejected fail-closed.
   */
  public static async bulkImportLedgerEntries(params: BulkImportLedgerParams): Promise<{
    mode: "SINGLE_ATOMIC_TRANSACTION" | "CHUNKED_PARTIAL_ATOMICITY";
    globalAtomic: boolean;
    totalEntries: number;
    succeededCount: number;
    failedCount: number;
    replayed: boolean;
    transactionIds: string[];
    chunkResults: Array<{
      chunkIndex: number;
      status: "SUCCEEDED" | "FAILED";
      count: number;
      replayed?: boolean;
      errorCode?: string;
      errorMessage?: string;
    }>;
  }> {
    const body = params.body || {};
    const rawEntries = Array.isArray(body.entries) ? body.entries : null;
    if (!rawEntries || rawEntries.length === 0) {
      throw new FinopsException(
        "EMPTY_BULK_IMPORT",
        "Le lot d'importation doit contenir au moins une écriture."
      );
    }
    if (rawEntries.length > MAX_CHUNKED_BULK_ENTRIES) {
      throw new FinopsException(
        "BULK_LIMIT_EXCEEDED",
        `Le lot dépasse la limite maximale autorisée (${MAX_CHUNKED_BULK_ENTRIES} écritures).`
      );
    }

    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const defaultBranchId =
      typeof body.branchId === "string"
        ? body.branchId.trim()
        : typeof body.branch_id === "string"
        ? body.branch_id.trim()
        : (params.actor?.branch_id || "").trim();

    // Validate authorization upfront before processing entries
    BackendAuthorizationService.authorize({
      actor: params.actor,
      actorStatus: params.actorStatus,
      operation: "LEDGER_WRITE",
      targetBusinessId,
      targetBranchId: defaultBranchId || undefined,
      claimedRole: body.role,
      claimedBusinessId: body.businessId ?? body.business_id
    });

    // Validate all entries & detect intra-batch duplicate businessReferences before any write
    const seenKeys = new Set<string>();
    const prepared: Array<{
      raw: Record<string, any>;
      blueprint: ValidatedLedgerBlueprint;
      operationType: string;
    }> = [];

    const batchAccountingDate =
      typeof body.accountingDate === "string" && body.accountingDate.trim()
        ? body.accountingDate.trim()
        : typeof body.accounting_date === "string" && body.accounting_date.trim()
        ? body.accounting_date.trim()
        : undefined;

    for (let idx = 0; idx < rawEntries.length; idx++) {
      const item = rawEntries[idx];
      if (!item || typeof item !== "object") {
        throw new FinopsException(
          "INVALID_BULK_ENTRY",
          `L'écriture à l'index ${idx} est invalide.`
        );
      }
      const itemBranch =
        typeof item.branchId === "string" && item.branchId.trim()
          ? item.branchId.trim()
          : typeof item.branch_id === "string" && item.branch_id.trim()
          ? item.branch_id.trim()
          : defaultBranchId;
      const opType = String(item.operationType || item.type || "LEDGER_BULK_ENTRY")
        .trim()
        .toUpperCase();
      const input = buildValidationInput(item, targetBusinessId, itemBranch, {
        allowClientAccountingDate: true,
        fallbackAccountingDate: batchAccountingDate
      });
      const bp = AccountingValidator.validateLedgerIntent(input);

      // Re-check branch authorization per entry if branch differs
      BackendAuthorizationService.authorize({
        actor: params.actor,
        actorStatus: params.actorStatus,
        operation: "LEDGER_WRITE",
        targetBusinessId,
        targetBranchId: bp.branchId,
        claimedRole: item.role,
        claimedBusinessId: item.businessId ?? item.business_id
      });

      const dedupKey = `${opType}::${bp.businessReference}`;
      if (seenKeys.has(dedupKey)) {
        throw new FinopsException(
          "DUPLICATE_BUSINESS_REFERENCE_IN_BATCH",
          `Référence métier dupliquée dans le lot : [${bp.businessReference}] (index ${idx}).`
        );
      }
      seenKeys.add(dedupKey);
      prepared.push({ raw: item, blueprint: bp, operationType: opType });
    }

    const executeChunk = async (
      chunk: typeof prepared,
      chunkKey: string,
      chunkIdx: number
    ) => {
      return FinancialTransactionContext.execute<
        { locks: Array<{ ref: any; exists: boolean; existingTxId?: string; businessReference: string; operationType: string }>; periodClosed?: boolean; periodKey?: string },
        { transactionIds: string[] }
      >({
        adminDb: params.adminDb,
        authorization: {
          actor: params.actor,
          actorStatus: params.actorStatus,
          operation: "LEDGER_WRITE",
          targetBusinessId,
          targetBranchId: defaultBranchId || chunk[0].blueprint.branchId
        },
        operationName: "POST_LEDGER_BULK_IMPORT",
        idempotencyKey: chunkKey,
        requestPayload: chunk.map((c) => ({
          branchId: c.blueprint.branchId,
          currency: c.blueprint.currency,
          amountCents: c.blueprint.amountCents,
          debitAccountCode: c.blueprint.debitAccountCode,
          creditAccountCode: c.blueprint.creditAccountCode,
          businessReference: c.blueprint.businessReference,
          operationType: c.operationType,
          accountingDate: c.blueprint.accountingDate || null
        })),
        nowMs: params.nowMs,
        prepareReads: async (transaction, auth) => {
          const locks = [];
          for (const item of chunk) {
            const lockId = buildReferenceLockDocId(
              auth.businessId,
              item.operationType,
              item.blueprint.businessReference
            );
            const lockRef = params.adminDb
              .collection(LEDGER_REFERENCE_LOCKS_COLLECTION)
              .doc(lockId);
            const snap = await transaction.get(lockRef);
            locks.push({
              ref: lockRef,
              exists: Boolean(snap && snap.exists),
              existingTxId: snap?.exists ? snap.data()?.transaction_id : undefined,
              businessReference: item.blueprint.businessReference,
              operationType: item.operationType
            });
          }
          const periodKeys = Array.from(
            new Set(
              chunk.map((item) =>
                resolvePeriodKeyFromIsoDate(item.blueprint.accountingDate, params.nowMs)
              )
            )
          );
          let closedPeriodKey: string | undefined;
          for (const pk of periodKeys) {
            const periodRef = params.adminDb
              .collection(ACCOUNTING_PERIODS_COLLECTION)
              .doc(buildAccountingPeriodDocId(auth.businessId, pk));
            const periodSnap = await transaction.get(periodRef);
            if (periodSnap && periodSnap.exists && periodSnap.data()?.status === "CLOSED") {
              closedPeriodKey = pk;
              break;
            }
          }
          return {
            locks,
            periodClosed: Boolean(closedPeriodKey),
            periodKey: closedPeriodKey || periodKeys[0],
          };
        },
        validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
          if (reads.periodClosed) {
            throw new FinopsException(
              "ACCOUNTING_PERIOD_CLOSED",
              `Importation refusée : la période comptable [${reads.periodKey}] est clôturée.`
            );
          }
          const collision = reads.locks.find((l) => l.exists);
          if (collision) {
            throw new FinopsException(
              "DUPLICATE_BUSINESS_REFERENCE",
              `Collision avec une référence métier déjà persistée : [${collision.businessReference}] (transaction: ${collision.existingTxId || "EXISTANTE"}).`
            );
          }

          const txIds: string[] = [];
          for (let i = 0; i < chunk.length; i++) {
            const item = chunk[i];
            const lock = reads.locks[i];
            const txId = generateServerTxId(`tx_bulk_${chunkIdx}_${i}`);
            const baseEntry = AccountingValidator.buildOfficialLedgerEntry({
              id: txId,
              blueprint: item.blueprint,
              signerId: auth.uid,
              serverIsoDate
            });
            const entry = enrichOptionalLedgerFields(baseEntry, item.raw, serverIsoDate);

            const txRef = params.adminDb.collection("ledger_transactions").doc(entry.id);
            transaction.set(txRef, entry);
            transaction.set(lock.ref, {
              id: lock.ref.id,
              business_id: auth.businessId,
              operation_type: item.operationType,
              business_reference: item.blueprint.businessReference,
              transaction_id: entry.id,
              actor_uid: auth.uid,
              created_at: serverIsoDate
            });
            txIds.push(entry.id);
          }

          return {
            result: { transactionIds: txIds },
            audit: {
              action: "LEDGER_BULK_IMPORT_POSTED",
              referenceId: `bulk_${chunkIdx}_${txIds[0] || "empty"}`,
              status: "SUCCESS",
              details: `Import lot #${chunkIdx} : ${txIds.length} écritures comptables officielles`,
              afterState: { count: txIds.length, chunkIndex: chunkIdx }
            }
          };
        }
      });
    };

    if (prepared.length <= MAX_ATOMIC_BULK_ENTRIES) {
      const res = await executeChunk(prepared, params.idempotencyKey, 0);
      return {
        mode: "SINGLE_ATOMIC_TRANSACTION",
        globalAtomic: true,
        totalEntries: prepared.length,
        succeededCount: res.result.transactionIds.length,
        failedCount: 0,
        replayed: res.replayed,
        transactionIds: res.result.transactionIds,
        chunkResults: [
          {
            chunkIndex: 0,
            status: "SUCCEEDED",
            count: res.result.transactionIds.length,
            replayed: res.replayed
          }
        ]
      };
    }

    // Sequential chunked execution (never Promise.all) for > 200 entries
    const chunkResults: Array<{
      chunkIndex: number;
      status: "SUCCEEDED" | "FAILED";
      count: number;
      replayed?: boolean;
      errorCode?: string;
      errorMessage?: string;
    }> = [];
    const allTxIds: string[] = [];
    let succeededCount = 0;
    let failedCount = 0;

    let chunkIdx = 0;
    for (let offset = 0; offset < prepared.length; offset += MAX_ATOMIC_BULK_ENTRIES) {
      const chunk = prepared.slice(offset, offset + MAX_ATOMIC_BULK_ENTRIES);
      const chunkKey = `${params.idempotencyKey.trim()}_chunk_${chunkIdx}`;
      try {
        const res = await executeChunk(chunk, chunkKey, chunkIdx);
        succeededCount += res.result.transactionIds.length;
        allTxIds.push(...res.result.transactionIds);
        chunkResults.push({
          chunkIndex: chunkIdx,
          status: "SUCCEEDED",
          count: res.result.transactionIds.length,
          replayed: res.replayed
        });
      } catch (err: any) {
        failedCount += chunk.length;
        chunkResults.push({
          chunkIndex: chunkIdx,
          status: "FAILED",
          count: chunk.length,
          errorCode: err?.code || "CHUNK_FAILED",
          errorMessage: err?.message || "Échec du lot."
        });
      }
      chunkIdx += 1;
    }

    return {
      mode: "CHUNKED_PARTIAL_ATOMICITY",
      globalAtomic: false,
      totalEntries: prepared.length,
      succeededCount,
      failedCount,
      replayed: chunkResults.every((c) => c.status === "SUCCEEDED" && c.replayed === true),
      transactionIds: allTxIds,
      chunkResults
    };
  }

  /**
   * P0-2.1 optional integration: Server-owned atomic ledger reversal using P0-1.2 executeReversal.
   */
  public static async reverseLedgerEntry(params: ReverseLedgerEntryParams) {
    const body = params.body || {};
    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const targetBranchId =
      typeof body.branchId === "string"
        ? body.branchId.trim()
        : typeof body.branch_id === "string"
        ? body.branch_id.trim()
        : undefined;
    const reason = typeof body.reason === "string" ? body.reason : "";
    const reversalTxId = generateServerTxId("tx_rev");

    // Guard against reversing entries inside a CLOSED accounting period
    if (params.adminDb && targetBusinessId) {
      const origSnap = await params.adminDb.collection("ledger_transactions").doc(params.txId).get();
      if (origSnap?.exists) {
        const origData = origSnap.data() || {};
        const origPeriodKey = resolvePeriodKeyFromIsoDate(
          String(origData.date || origData.postedAt || origData.created_at || ""),
          params.nowMs
        );
        const origPeriodSnap = await params.adminDb
          .collection(ACCOUNTING_PERIODS_COLLECTION)
          .doc(buildAccountingPeriodDocId(targetBusinessId, origPeriodKey))
          .get();
        if (origPeriodSnap?.exists && origPeriodSnap.data()?.status === "CLOSED") {
          throw new FinopsException(
            "ACCOUNTING_PERIOD_CLOSED",
            `Contrepassation refusée : la période comptable [${origPeriodKey}] est clôturée.`
          );
        }
      }
      const nowPeriodKey = resolvePeriodKeyFromIsoDate(undefined, params.nowMs);
      const nowPeriodSnap = await params.adminDb
        .collection(ACCOUNTING_PERIODS_COLLECTION)
        .doc(buildAccountingPeriodDocId(targetBusinessId, nowPeriodKey))
        .get();
      if (nowPeriodSnap?.exists && nowPeriodSnap.data()?.status === "CLOSED") {
        throw new FinopsException(
          "ACCOUNTING_PERIOD_CLOSED",
          `Contrepassation refusée : la période comptable [${nowPeriodKey}] est clôturée.`
        );
      }
    }

    return FinancialTransactionContext.executeReversal({
      adminDb: params.adminDb,
      actor: params.actor,
      actorStatus: params.actorStatus,
      targetBusinessId,
      targetBranchId,
      originalTxId: params.txId,
      reversalTxId,
      reason,
      idempotencyKey: params.idempotencyKey,
      requireMakerChecker: body.requireMakerChecker === true,
      nowMs: params.nowMs
    });
  }

  /**
   * P0-2.2: Server-owned batch delete restricted strictly to non-posted DRAFT/TEMP entries.
   * Official POSTED, LOCKED, or REVERSED entries are ALWAYS refused (use reverseLedgerEntry instead).
   */
  public static async deleteDraftTransactions(params: DeleteDraftLedgerParams): Promise<{
    replayed: boolean;
    deletedCount: number;
    deletedIds: string[];
  }> {
    const body = params.body || {};
    const rawIds = Array.isArray(body.transactionIds) ? body.transactionIds : null;
    if (!rawIds || rawIds.length === 0) {
      throw new FinopsException(
        "MISSING_TRANSACTION_IDS",
        "La liste des identifiants d'écritures à supprimer est requise."
      );
    }
    if (rawIds.length > MAX_ATOMIC_BULK_ENTRIES) {
      throw new FinopsException(
        "BULK_LIMIT_EXCEEDED",
        `La suppression est limitée à ${MAX_ATOMIC_BULK_ENTRIES} brouillons par transaction.`
      );
    }

    const transactionIds = Array.from(
      new Set(
        rawIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean)
      )
    );
    if (transactionIds.length === 0) {
      throw new FinopsException(
        "MISSING_TRANSACTION_IDS",
        "Aucun identifiant d'écriture valide fourni."
      );
    }

    const targetBusinessId = resolveBusinessIdFromActorAndBody(params.actor, body);
    const targetBranchId =
      typeof body.branchId === "string"
        ? body.branchId.trim()
        : typeof body.branch_id === "string"
        ? body.branch_id.trim()
        : (params.actor?.branch_id || "").trim();

    const preAuth = BackendAuthorizationService.authorize({
      actor: params.actor,
      actorStatus: params.actorStatus,
      operation: "LEDGER_WRITE",
      targetBusinessId,
      targetBranchId: targetBranchId || undefined,
      claimedRole: body.role,
      claimedBusinessId: body.businessId ?? body.business_id
    });

    const execRes = await FinancialTransactionContext.execute<
      { docs: Array<{ id: string; ref: any; data: Record<string, any> }> },
      { deletedCount: number; deletedIds: string[] }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        actorStatus: params.actorStatus,
        operation: "LEDGER_WRITE",
        targetBusinessId: preAuth.businessId,
        targetBranchId: targetBranchId || undefined
      },
      operationName: "DELETE_DRAFT_LEDGER_ENTRIES",
      idempotencyKey: params.idempotencyKey,
      requestPayload: { transactionIds },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const docs: Array<{ id: string; ref: any; data: Record<string, any> }> = [];
        for (const id of transactionIds) {
          const ref = params.adminDb.collection("ledger_transactions").doc(id);
          const snap = await transaction.get(ref);
          if (!snap || !snap.exists) {
            throw new FinopsException(
              "LEDGER_TX_NOT_FOUND",
              `Écriture comptable [${id}] introuvable.`
            );
          }
          const data = (snap.data() || {}) as Record<string, any>;
          const docBiz = String(data.business_id || data.businessId || "").trim();
          if (!docBiz || docBiz !== auth.businessId) {
            throw new FinopsException(
              "FORBIDDEN_TENANT_ACCESS",
              `Accès inter-tenant interdit sur l'écriture [${id}].`
            );
          }
          const docBranch = String(data.branchId || data.branch_id || "").trim();
          if (docBranch) {
            BackendAuthorizationService.authorize({
              actor: params.actor,
              actorStatus: params.actorStatus,
              operation: "LEDGER_WRITE",
              targetBusinessId: auth.businessId,
              targetBranchId: docBranch
            });
          }

          const statusUpper = String(data.status || "").trim().toUpperCase();
          if (
            data.isImmutable === true ||
            data.isLocked === true ||
            !DELETABLE_DRAFT_STATUSES.has(statusUpper)
          ) {
            throw new FinopsException(
              "OFFICIAL_LEDGER_DELETE_FORBIDDEN",
              `Suppression physique interdite pour l'écriture officielle [${id}] (statut: ${statusUpper || "INCONNU"}). Utilisez la contrepassation.`
            );
          }
          const draftPeriodKey = resolvePeriodKeyFromIsoDate(
            String(data.date || data.created_at || ""),
            params.nowMs
          );
          const draftPeriodSnap = await transaction.get(
            params.adminDb
              .collection(ACCOUNTING_PERIODS_COLLECTION)
              .doc(buildAccountingPeriodDocId(auth.businessId, draftPeriodKey))
          );
          if (draftPeriodSnap?.exists && draftPeriodSnap.data()?.status === "CLOSED") {
            throw new FinopsException(
              "ACCOUNTING_PERIOD_CLOSED",
              `Suppression refusée : la période comptable [${draftPeriodKey}] est clôturée.`
            );
          }

          docs.push({ id, ref, data });
        }
        return { docs };
      },
      validateAndWrite: ({ transaction, reads }) => {
        const deletedIds: string[] = [];
        for (const item of reads.docs) {
          transaction.delete(item.ref);
          deletedIds.push(item.id);
        }
        return {
          result: { deletedCount: deletedIds.length, deletedIds },
          audit: {
            action: "LEDGER_DRAFT_ENTRIES_DELETED",
            referenceId: deletedIds[0] || "batch_delete",
            status: "SUCCESS",
            details: `Suppression contrôlée de ${deletedIds.length} brouillon(s) comptable(s)`,
            beforeState: { deletedIds }
          }
        };
      }
    });

    return {
      replayed: execRes.replayed,
      deletedCount: execRes.result.deletedCount,
      deletedIds: execRes.result.deletedIds
    };
  }

  /**
   * P0-2.9: Backend-owned structural attribution repair for non-posted/non-locked ledger entries.
   * Strictly rejects POSTED, LOCKED, SEALED, VALIDATED, PAID, or REVERSED entries.
   */
  public static async repairAttribution(params: {
    adminDb: any;
    actor: AuthenticatedUser | null | undefined;
    actorStatus?: string;
    txId: string;
    idempotencyKey: string;
    body: Record<string, any>;
    nowMs?: number;
  }): Promise<{ replayed: boolean; transactionId: string; updatedFields: Record<string, any> }> {
    const txId = typeof params.txId === "string" ? params.txId.trim() : "";
    if (!txId) {
      throw new FinopsException("MISSING_LEDGER_TX_ID", "Identifiant de transaction comptable requis.");
    }

    const body = params.body || {};
    const targetBusinessId =
      typeof body.businessId === "string" && body.businessId.trim()
        ? body.businessId.trim()
        : typeof body.business_id === "string" && body.business_id.trim()
          ? body.business_id.trim()
          : (params.actor?.business_id || "").trim();

    const requestedBranchId =
      typeof body.branchId === "string" && body.branchId.trim()
        ? body.branchId.trim()
        : (params.actor?.branch_id || params.actor?.branchId || "").trim();

    const preAuth = BackendAuthorizationService.authorize({
      actor: params.actor,
      actorStatus: params.actorStatus,
      operation: "LEDGER_WRITE",
      targetBusinessId,
      targetBranchId: requestedBranchId || undefined,
      claimedRole: body.role,
      claimedBusinessId: body.business_id ?? body.businessId
    });

    const patch: Record<string, any> = {};
    if (body.branchId !== undefined) {
      if (typeof body.branchId !== "string" || !body.branchId.trim()) {
        throw new FinopsException("INVALID_ATTRIBUTION_FIELD", "branchId doit être une chaîne non vide.");
      }
      patch.branchId = body.branchId.trim();
    }
    if (body.departmentId !== undefined) {
      if (body.departmentId === null) {
        patch.departmentId = null;
        patch.department_id = null;
      } else if (typeof body.departmentId === "string" && body.departmentId.trim()) {
        patch.departmentId = body.departmentId.trim();
        patch.department_id = body.departmentId.trim();
      } else {
        throw new FinopsException("INVALID_ATTRIBUTION_FIELD", "departmentId invalide.");
      }
    }
    if (body.employeeId !== undefined) {
      if (body.employeeId === null) {
        patch.employeeId = null;
      } else if (typeof body.employeeId === "string" && body.employeeId.trim()) {
        patch.employeeId = body.employeeId.trim();
      } else {
        throw new FinopsException("INVALID_ATTRIBUTION_FIELD", "employeeId invalide.");
      }
    }
    if (body.costCenter !== undefined) {
      if (typeof body.costCenter !== "string" || !body.costCenter.trim()) {
        throw new FinopsException("INVALID_ATTRIBUTION_FIELD", "costCenter invalide.");
      }
      patch.costCenter = body.costCenter.trim();
    }

    if (Object.keys(patch).length === 0) {
      throw new FinopsException(
        "NO_REPAIR_FIELDS",
        "Aucun champ d'attribution autorisé (branchId, departmentId, employeeId, costCenter) fourni."
      );
    }

    const IMMUTABLE_STATUSES = new Set([
      "POSTED",
      "LOCKED",
      "SEALED",
      "VALIDATED",
      "PAID",
      "REVERSED",
      "PESSIMISTIC_LOCKED"
    ]);

    const execRes = await FinancialTransactionContext.execute<
      { ref: any; existing: Record<string, any> },
      { transactionId: string; updatedFields: Record<string, any> }
    >({
      adminDb: params.adminDb,
      authorization: {
        actor: params.actor,
        actorStatus: params.actorStatus,
        operation: "LEDGER_WRITE",
        targetBusinessId: preAuth.businessId,
        targetBranchId: requestedBranchId || undefined,
        claimedRole: body.role,
        claimedBusinessId: body.business_id ?? body.businessId
      },
      operationName: "LEDGER_REPAIR_ATTRIBUTION",
      idempotencyKey: params.idempotencyKey || `repair_attr_${txId}`,
      requestPayload: { txId, ...patch },
      nowMs: params.nowMs,
      prepareReads: async (transaction, auth) => {
        const ref = params.adminDb.collection("ledger_transactions").doc(txId);
        const snap = await transaction.get(ref);
        if (!snap || !snap.exists) {
          throw new FinopsException("LEDGER_TX_NOT_FOUND", `Écriture comptable [${txId}] introuvable.`);
        }
        const existing = snap.data() as Record<string, any>;
        const docBiz = String(existing.business_id || existing.businessId || "").trim();
        if (!docBiz || docBiz !== auth.businessId) {
          throw new FinopsException("FORBIDDEN_TENANT_ACCESS", "Accès inter-tenant interdit sur cette écriture.");
        }

        const docBranch = String(existing.branchId || existing.branch_id || "").trim();
        if (docBranch) {
          BackendAuthorizationService.authorize({
            actor: params.actor,
            actorStatus: params.actorStatus,
            operation: "LEDGER_WRITE",
            targetBusinessId: auth.businessId,
            targetBranchId: docBranch
          });
        }

        const statusUpper = String(existing.status || "").trim().toUpperCase();
        if (
          existing.isImmutable === true ||
          existing.isLocked === true ||
          existing.posted === true ||
          IMMUTABLE_STATUSES.has(statusUpper)
        ) {
          throw new FinopsException(
            "LEDGER_ENTRY_IMMUTABLE",
            `Modification directe interdite sur l'écriture officielle [${txId}] (statut: ${statusUpper || "POSTED"}). Utilisez la contrepassation.`
          );
        }

        return { ref, existing };
      },
      validateAndWrite: ({ transaction, auth, reads, serverIsoDate }) => {
        const updatePayload: Record<string, any> = {
          ...patch,
          updated_at: serverIsoDate,
          updated_by: auth.uid
        };
        transaction.set(reads.ref, updatePayload, { merge: true });

        return {
          result: { transactionId: txId, updatedFields: patch },
          audit: {
            action: "LEDGER_ATTRIBUTION_REPAIRED",
            referenceId: txId,
            status: "SUCCESS",
            details: `Réparation d'attribution sur brouillon comptable [${txId}]`,
            beforeState: {
              branchId: reads.existing.branchId ?? null,
              departmentId: reads.existing.departmentId ?? null,
              employeeId: reads.existing.employeeId ?? null,
              costCenter: reads.existing.costCenter ?? null
            },
            afterState: patch
          }
        };
      }
    });

    return {
      replayed: execRes.replayed,
      transactionId: execRes.result.transactionId,
      updatedFields: execRes.result.updatedFields
    };
  }
}
