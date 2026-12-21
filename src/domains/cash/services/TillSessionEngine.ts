import {
  TillSession,
  CashTill,
  CurrencyCode,
  DenominationBreakdown,
  TillStatement,
  TillStatementSourceFilter
} from "../../../types/cashManagement";
import { FinopsException } from "../../../modules/runtime/FinopsException";
import { LedgerTransaction } from "../../../types";
import {
  OpenSessionParams,
  CloseSessionParams,
  ReopenSessionParams,
  CANONICAL_HTG_DENOMINATIONS,
  CANONICAL_USD_DENOMINATIONS,
  ALLOWED_HTG_DENOMINATIONS,
  ALLOWED_USD_DENOMINATIONS,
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
   * Fetches the server-authoritative Till Balance (ledger_balance, pending_reserved, available_balance).
   * Never silently falls back to 0 on failure.
   */
  public static async getTillBalance(
    tillId: string,
    businessId: string
  ): Promise<{
    tillId: string;
    tillName: string;
    branchId: string;
    currency: CurrencyCode;
    status: CashTill["status"];
    ledger_balance: number;
    effective_balance?: number;
    pending_reserved: number;
    available_balance: number;
    cached_balance: number;
    gl_sync_delta: number;
    gl_matched_entries_count: number;
    active_session_id?: string | null;
    session_reconciled_from_query?: boolean;
    session_diagnostic?: string | null;
    session_summary?: {
      session_id: string;
      status: TillSession["status"];
      opened_at: string;
      teller_id: string;
      teller_name: string;
      opening_balance_cents: number;
      total_inflows_cents: number;
      total_outflows_cents: number;
      expected_closing_cents: number;
    } | null;
    pending_blocking_count?: number;
    pending_blocking_reasons?: string[];
    has_balance_divergence?: boolean;
    timezone: string;
    business_date: string;
    calculated_at: string;
  }> {
    const { safeFetchJson } = await import("../../../utils/safeFetch");
    const qs = new URLSearchParams();
    if (businessId) qs.set("businessId", businessId);
    const res = await safeFetchJson<any>(
      `/api/cash/tills/${encodeURIComponent(tillId)}/balance${qs.toString() ? `?${qs.toString()}` : ""}`,
      {
        method: "GET",
        headers: businessId ? { "x-business-id": businessId } : undefined
      }
    );
    if (!res || res.success !== true) {
      throw new FinopsException(
        res?.code || "TILL_BALANCE_CALCULATION_FAILED",
        res?.message || "Impossible de récupérer le solde comptable autoritaire de la caisse."
      );
    }
    return res;
  }

  /**
   * Narrow detector for AI Studio preview environments where Firebase Admin SDK credentials (WIF)
   * are absent and the preview proxy intercepts HTTP 503 on Admin-protected routes.
   * Never matches 401/403/404/429/500 or quota errors.
   */
  private static isPreviewAdminUnavailableError(err: unknown): boolean {
    const msg = String((err as any)?.message || err || "");
    if (!msg) return false;
    const lower = msg.toLowerCase();
    return (
      lower.includes("503 intercepté par le proxy d'aperçu") ||
      lower.includes("non authentifié sur firestore admin") ||
      lower.includes("auth_verification_unavailable") ||
      lower.includes("admin_service_unavailable")
    );
  }

  /**
   * Reconstructs the authoritative Till Statement via the server API with deterministic pagination (>1,000 rows),
   * independent display source filtering, America/Port-au-Prince dates, and optional period comparison.
   * In preview environments lacking Firebase Admin SDK credentials (HTTP 503 intercepted by proxy),
   * falls back strictly to tenant-scoped read-only Client Firestore reads (enforced by firestore.rules)
   * using the identical deterministic `buildTillStatement` domain engine. Never silently returns 0.
   */
  public static async getTillStatement(
    tillId: string,
    businessId: string,
    startDate?: string,
    endDate?: string,
    options?: {
      sourceFilter?: TillStatementSourceFilter;
      page?: number;
      pageSize?: number;
      cursor?: string | null;
      includePeriodComparison?: boolean;
    }
  ): Promise<TillStatement> {
    const { safeFetchJson } = await import("../../../utils/safeFetch");
    const qs = new URLSearchParams();
    if (businessId) qs.set("businessId", businessId);
    if (startDate) qs.set("startDate", startDate);
    if (endDate) qs.set("endDate", endDate);
    if (options?.sourceFilter) qs.set("sourceFilter", options.sourceFilter);
    if (options?.page !== undefined) qs.set("page", String(options.page));
    if (options?.pageSize !== undefined) qs.set("pageSize", String(options.pageSize));
    if (options?.cursor) qs.set("cursor", options.cursor);
    if (options?.includePeriodComparison) qs.set("includePeriodComparison", "true");

    try {
      const res = await safeFetchJson<{ success: boolean; statement: TillStatement; message?: string; code?: string }>(
        `/api/cash/tills/${encodeURIComponent(tillId)}/statement${qs.toString() ? `?${qs.toString()}` : ""}`,
        {
          method: "GET",
          headers: businessId ? { "x-business-id": businessId } : undefined
        }
      );
      if (!res || res.success !== true || !res.statement) {
        throw new FinopsException(
          res?.code || "TILL_STATEMENT_CALCULATION_FAILED",
          res?.message || "Impossible de récupérer le relevé de caisse autoritaire."
        );
      }
      return res.statement;
    } catch (err: any) {
      if (!this.isPreviewAdminUnavailableError(err)) {
        throw err;
      }

      try {
        const [{ CashManagementRepository }, { buildTillStatement }] = await Promise.all([
          import("../../../repositories/CashManagementRepository"),
          import("./TillStatementService")
        ]);
        const sources = await CashManagementRepository.getTillStatementSources(tillId, businessId);
        return buildTillStatement({
          till: sources.till,
          ledgerTransactions: sources.ledgerTransactions,
          tellerTransactions: sources.tellerTransactions,
          internalTransfers: sources.internalTransfers,
          sessions: sources.sessions,
          startDate,
          endDate,
          sourceFilter: options?.sourceFilter,
          page: options?.page,
          pageSize: options?.pageSize,
          cursor: options?.cursor,
          includePeriodComparison: options?.includePeriodComparison
        });
      } catch (fallbackErr: any) {
        if (fallbackErr instanceof FinopsException) throw fallbackErr;
        throw new FinopsException(
          "TILL_STATEMENT_CALCULATION_FAILED",
          fallbackErr?.message || err?.message || "Impossible de récupérer le relevé de caisse."
        );
      }
    }
  }
}

