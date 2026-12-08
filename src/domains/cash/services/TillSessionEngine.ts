import { db } from "../../../lib/firebase";
import { collection, doc, getDoc, getDocs, query, runTransaction, setDoc, where, deleteDoc } from "firebase/firestore";
import {
  TillSession,
  CashTill,
  CurrencyCode,
  DenominationBreakdown,
  TillStatement,
  TillStatementMovement,
  InternalTransfer,
  CustomerTransfer,
  TellerTransaction
} from "../../../types/cashManagement";
import { CashManagementRepository } from "../../../repositories/CashManagementRepository";
import { ForensicLogRepository } from "../../../repositories/ForensicLogRepository";
import { LedgerRepository } from "../../../repositories/LedgerRepository";
import { TellerTransactionEngine } from "./TellerTransactionEngine";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { getHaitiDateString } from "../../../utils/dateUtils";
import { LedgerTransaction } from "../../../types";
import {
  canOperateCashTill,
  normalizeRole
} from "../../rbac/operationalProfilePolicy";
import {
  OpenSessionParams,
  CloseSessionParams,
  ReopenSessionParams,
  MAX_CLOSING_AMOUNT_CENTS,
  CANONICAL_HTG_DENOMINATIONS,
  CANONICAL_USD_DENOMINATIONS,
  ALLOWED_HTG_DENOMINATIONS,
  ALLOWED_USD_DENOMINATIONS,
  ALLOWED_CLOSURE_ROLES,
  acquireTillLocks,
  releaseTillLocks,
  validateDenominationBreakdown as domainValidateDenominationBreakdown,
  evaluateTillClosure,
  evaluateTillReopen
} from "./TillSessionDomain";
import { TillSessionAdminService } from "./TillSessionAdminService";

export type { OpenSessionParams, CloseSessionParams, ReopenSessionParams };
export {
  CANONICAL_HTG_DENOMINATIONS,
  CANONICAL_USD_DENOMINATIONS,
  ALLOWED_HTG_DENOMINATIONS,
  ALLOWED_USD_DENOMINATIONS
};

export class TillSessionEngine {
  public static readonly CLOSE_SESSION_API_ENDPOINT = "/api/cash/sessions/close";
  public static readonly REOPEN_SESSION_API_ENDPOINT = "/api/cash/sessions/reopen";

  private static acquireLocks(keys: string[]): void {
    acquireTillLocks(keys);
  }

  private static releaseLocks(keys: string[]): void {
    releaseTillLocks(keys);
  }

  public static async recordAdminForensicEvent(
    adminDb: any,
    args: {
      businessId: string;
      actorId: string;
      actorName: string;
      actorRole: string;
      action:
        | "TILL_SESSION_CLOSED"
        | "TILL_SESSION_CLOSE_REFUSED"
        | "TILL_SESSION_REOPENED"
        | "TILL_SESSION_REOPEN_REFUSED";
      sessionId: string;
      tillId?: string;
      result: "SUCCESS" | "REFUSED";
      errorCode?: string;
      details: string;
      beforeState?: Record<string, any> | null;
      afterState?: Record<string, any> | null;
      timestamp?: string;
    }
  ): Promise<void> {
    return TillSessionAdminService.recordAdminForensicEvent(adminDb, args);
  }

  public static validateDenominationBreakdown(
    currency: CurrencyCode,
    actualClosingCents: number,
    denominationBreakdown?: DenominationBreakdown
  ): void {
    domainValidateDenominationBreakdown(currency, actualClosingCents, denominationBreakdown);
  }

  private static evaluateClosure(
    args: Parameters<typeof evaluateTillClosure>[0]
  ): ReturnType<typeof evaluateTillClosure> {
    return evaluateTillClosure(args);
  }

  private static evaluateReopen(
    args: Parameters<typeof evaluateTillReopen>[0]
  ): ReturnType<typeof evaluateTillReopen> {
    return evaluateTillReopen(args);
  }

  /**
   * Opens a new Till Session with strict state validation (CLOSED -> OPEN).
   */
  public static async openSession(params: OpenSessionParams): Promise<{ till: CashTill; session: TillSession }> {
    const { safeFetchJson } = await import("../../../utils/safeFetch");
    const res = await safeFetchJson<{ success: boolean; till: CashTill; session: TillSession }>(
      "/api/cash/sessions/open",
      {
        method: "POST",
        headers: {
          "x-idempotency-key": `till_open_${params.tillId}_${Date.now()}`
        },
        body: JSON.stringify({
          tillId: params.tillId,
          openingBalanceCents: params.openingBalanceCents,
          businessDate: params.businessDate,
          operatorName: params.operatorName,
          operatorProfile: params.operatorProfile
        })
      }
    );
    if (!res?.till || !res?.session) {
      throw new FinopsException("TILL_SESSION_OPEN_FAILED", "Réponse serveur invalide lors de l'ouverture de caisse.");
    }
    return { till: res.till, session: res.session };
  }

  /**
   * Controlled Frontend-to-Server API method for Till Session Closure (D3.1-B).
   * Eliminates direct client-side Firestore writes in the UI closure workflow.
   */
  public static async closeSessionViaApi(
    params: CloseSessionParams
  ): Promise<{ till: CashTill; session: TillSession; varianceLedgerTx?: LedgerTransaction }> {
    const { auth } = await import("../../../lib/firebase");
    const currentUser = auth?.currentUser;
    const token = currentUser ? await currentUser.getIdToken() : "";

    if (!token) {
      const authErr = new FinopsException(
        "UNAUTHORIZED",
        "Authentification requise pour clôturer la session de caisse."
      );
      (authErr as any).status = 401;
      throw authErr;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    };
    if (params.businessId && params.businessId.trim()) {
      headers["x-business-id"] = params.businessId.trim();
    }

    const response = await fetch(this.CLOSE_SESSION_API_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sessionId: params.sessionId,
        tillId: params.tillId,
        businessId: params.businessId,
        currency: params.currency,
        actualClosingCents: params.actualClosingCents,
        denominationBreakdown: params.denominationBreakdown,
        operatorName: params.operatorName,
        notes: params.notes,
        idempotencyKey: params.idempotencyKey
      })
    });

    let payload: any = null;
    const rawText = await response.text();
    if (rawText && rawText.trim().startsWith("{")) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        payload = null;
      }
    }

    if (!response.ok || !payload || payload.success !== true) {
      const errCode = payload?.error || payload?.code || `HTTP_${response.status}`;
      const errMsg =
        payload?.message ||
        payload?.error ||
        `Échec de la clôture serveur (HTTP ${response.status}).`;
      const serverErr = new FinopsException(errCode, errMsg);
      (serverErr as any).status = response.status;
      throw serverErr;
    }

    return {
      till: payload.till as CashTill,
      session: payload.session as TillSession,
      varianceLedgerTx: payload.varianceLedgerTx as LedgerTransaction | undefined
    };
  }

  /**
   * Controlled Frontend-to-Server API method for Till Session Reopening (D3.1-B / D3.1-G).
   */
  public static async reopenSessionViaApi(
    params: ReopenSessionParams
  ): Promise<{ till: CashTill; newSession: TillSession }> {
    const { auth } = await import("../../../lib/firebase");
    const currentUser = auth?.currentUser;
    const token = currentUser ? await currentUser.getIdToken() : "";

    if (!token) {
      const authErr = new FinopsException(
        "UNAUTHORIZED",
        "Authentification requise pour rouvrir la session de caisse."
      );
      (authErr as any).status = 401;
      throw authErr;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    };
    if (params.businessId && params.businessId.trim()) {
      headers["x-business-id"] = params.businessId.trim();
    }

    const response = await fetch(this.REOPEN_SESSION_API_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tillId: params.tillId,
        previousSessionId: params.previousSessionId,
        businessId: params.businessId,
        requesterId: params.requesterId,
        requesterName: params.requesterName,
        approverName: params.approverName,
        reason: params.reason,
        idempotencyKey: params.idempotencyKey
      })
    });

    let payload: any = null;
    const rawText = await response.text();
    if (rawText && rawText.trim().startsWith("{")) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        payload = null;
      }
    }

    if (!response.ok || !payload || payload.success !== true) {
      const errCode = payload?.error || payload?.code || `HTTP_${response.status}`;
      const errMsg =
        payload?.message ||
        payload?.error ||
        `Échec de la réouverture serveur (HTTP ${response.status}).`;
      const serverErr = new FinopsException(errCode, errMsg);
      (serverErr as any).status = response.status;
      throw serverErr;
    }

    return {
      till: payload.till as CashTill,
      newSession: payload.newSession as TillSession
    };
  }

  /**
   * Closes a Till Session (domain/unit-test method) by deriving expected balance from authoritative transactions,
   * verifying zero pending operations (D3-A), enforcing atomic & idempotent writes (D3-B / D3.1-C),
   * validating denomination & currency invariants (D3-C / D3.1-E), and posting balanced variance GL entry on 2910.
   */
  public static async closeSession(
    params: CloseSessionParams
  ): Promise<{ till: CashTill; session: TillSession; varianceLedgerTx?: LedgerTransaction }> {
    return this.closeSessionViaApi(params);
  }

  /**
   * Server-side Admin SDK transactional execution for Till Session Closure (D3-A, D3-B, D3-C, D3.1-A, D3.1-C, D3.1-D, D3.1-E, D3.1-H).
   * Executes all document and query reads (via tx.get) BEFORE all writes (till_sessions, cash_tills, ledger_transactions, event_outbox)
   * inside a single native Firebase Admin SDK transaction.
   */
  public static async closeSessionWithAdmin(
    adminDb: any,
    params: CloseSessionParams
  ): Promise<{ till: CashTill; session: TillSession; varianceLedgerTx?: LedgerTransaction }> {
    return TillSessionAdminService.closeSessionWithAdmin(adminDb, params);
  }

  /**
   * Reopens a closed till with mandatory authorization, Maker-Checker separation,
   * requester validation, tenant isolation, idempotency protection, and immutable audit trail (D3-D / D3.1-G).
   * Does NOT delete or mutate historical closure figures or variance GL entries.
   */
  public static async reopenSession(
    params: ReopenSessionParams
  ): Promise<{ till: CashTill; newSession: TillSession }> {
    return this.reopenSessionViaApi(params);
  }

  /**
   * Server-side Admin SDK transactional execution for Till Session Reopening (D3-D / D3.1-G / D3.1-H).
   */
  public static async reopenSessionWithAdmin(
    adminDb: any,
    params: ReopenSessionParams
  ): Promise<{ till: CashTill; newSession: TillSession }> {
    return TillSessionAdminService.reopenSessionWithAdmin(adminDb, params);
  }

  /**
   * Reconstructs the complete authoritative Till Statement from ledger movements and transactions.
   */
  public static async getTillStatement(
    tillId: string,
    businessId: string,
    startDate?: string,
    endDate?: string
  ): Promise<TillStatement> {
    const till = await CashManagementRepository.getTillById(tillId);
    if (!till) {
      throw new FinopsException("TILL_NOT_FOUND", `Caisse [${tillId}] introuvable.`);
    }

    const tellerTxs = await TellerTransactionEngine.getTransactionsByTill(tillId, businessId, startDate, endDate);
    const transfers = await CashManagementRepository.getTransfersByBusiness(businessId);

    const relevantTransfers = transfers.filter(
      (t) =>
        t.status === "EXECUTED" &&
        (t.source_id === tillId || t.destination_id === tillId) &&
        (!startDate || t.created_at.slice(0, 10) >= startDate) &&
        (!endDate || t.created_at.slice(0, 10) <= endDate)
    );

    const movements: TillStatementMovement[] = [];
    let runningBalanceCents = 0;

    // 1. Resolve Opening Balance for the period (either from a specific session or previous closure)
    let openingCents = 0;
    const sessionRef = doc(db, "till_sessions", tellerTxs[0]?.session_id || "none");
    const sessionSnap = await getDoc(sessionRef);
    if (sessionSnap.exists()) {
      openingCents = (sessionSnap.data() as TillSession).opening_balance_cents || 0;
    }
    runningBalanceCents = openingCents;

    // Merge transactions and transfers in chronological order
    const events: Array<{
      date: string;
      type: "TRANSACTION" | "STT" | "TTS";
      item: any;
    }> = [];

    tellerTxs.forEach((tx) => events.push({ date: tx.created_at, type: "TRANSACTION", item: tx }));
    relevantTransfers.forEach((trf) =>
      events.push({
        date: trf.executed_at || trf.created_at,
        type: trf.destination_id === tillId ? "STT" : "TTS",
        item: trf
      })
    );

    events.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    let totalInflowsCents = 0;
    let totalOutflowsCents = 0;

    for (const ev of events) {
      if (ev.type === "TRANSACTION") {
        const tx = ev.item;
        const inflow = tx.flow_behavior === 1 ? tx.amount_cents : 0;
        const outflow = tx.flow_behavior === -1 ? tx.amount_cents : 0;
        totalInflowsCents += inflow;
        totalOutflowsCents += outflow;
        runningBalanceCents += inflow - outflow;

        movements.push({
          id: tx.id,
          date: tx.created_at,
          type: "TRANSACTION",
          description: `${tx.transaction_type_name}${tx.customer_name ? ` (Client: ${tx.customer_name})` : ""}`,
          referenceId: tx.ledger_transaction_id,
          inflow_cents: inflow,
          outflow_cents: outflow,
          running_balance_cents: runningBalanceCents,
          currency: till.currency,
          operatorName: tx.operator_name,
          glAccountDebit: tx.debit_account_code,
          glAccountCredit: tx.credit_account_code
        });
      } else if (ev.type === "STT") {
        const trf = ev.item;
        totalInflowsCents += trf.amount_cents;
        runningBalanceCents += trf.amount_cents;

        movements.push({
          id: trf.id,
          date: trf.executed_at || trf.created_at,
          type: "STT",
          description: `Approvisionnement depuis ${trf.source_name}`,
          referenceId: trf.gl_transaction_id || trf.id,
          inflow_cents: trf.amount_cents,
          outflow_cents: 0,
          running_balance_cents: runningBalanceCents,
          currency: till.currency,
          operatorName: trf.initiator_name,
          glAccountDebit: trf.debit_account_code,
          glAccountCredit: trf.credit_account_code
        });
      } else if (ev.type === "TTS") {
        const trf = ev.item;
        totalOutflowsCents += trf.amount_cents;
        runningBalanceCents -= trf.amount_cents;

        movements.push({
          id: trf.id,
          date: trf.executed_at || trf.created_at,
          type: "TTS",
          description: `Versement vers ${trf.destination_name}`,
          referenceId: trf.gl_transaction_id || trf.id,
          inflow_cents: 0,
          outflow_cents: trf.amount_cents,
          running_balance_cents: runningBalanceCents,
          currency: till.currency,
          operatorName: trf.initiator_name,
          glAccountDebit: trf.debit_account_code,
          glAccountCredit: trf.credit_account_code
        });
      }
    }

    return {
      tillId,
      tillName: till.name,
      currency: till.currency,
      startDate: startDate || "",
      endDate: endDate || "",
      openingBalanceCents: openingCents,
      totalInflowsCents,
      totalOutflowsCents,
      closingBalanceCents: runningBalanceCents,
      movements
    };
  }
}

