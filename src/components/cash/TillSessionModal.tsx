import React, { useState, useEffect, useCallback } from "react";
import { CashTill, TillSession, DenominationBreakdown } from "../../types/cashManagement";
import {
  TillSessionEngine,
  CANONICAL_HTG_DENOMINATIONS,
  CANONICAL_USD_DENOMINATIONS
} from "../../domains/cash/services/TillSessionEngine";
import { evaluateVarianceTolerance } from "../../domains/cash/services/TillSessionDomain";
import { X, Calculator, AlertTriangle, CheckCircle, ShieldCheck, RefreshCw, RotateCcw } from "lucide-react";

interface TillSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  till: CashTill;
  currentSession?: TillSession;
  currentUser: { id: string; name: string; role: string; branch_id?: string; branchId?: string };
  onSessionUpdated: () => void;
}

export const HTG_DENOMINATIONS: readonly number[] = CANONICAL_HTG_DENOMINATIONS;
export const USD_DENOMINATIONS: readonly number[] = CANONICAL_USD_DENOMINATIONS;
const MAX_DENOMINATION_COUNT = 1_000_000;

interface AuthoritativeSessionSummary {
  session_id: string;
  status: TillSession["status"];
  opened_at: string;
  teller_id: string;
  teller_name: string;
  opening_balance_cents: number;
  total_inflows_cents: number;
  total_outflows_cents: number;
  expected_closing_cents: number;
}

interface AuthoritativeBalanceState {
  ledger_balance: number;
  effective_balance: number;
  pending_reserved: number;
  available_balance: number;
  cached_balance: number;
  gl_sync_delta: number;
  gl_matched_entries_count: number;
  active_session_id: string | null;
  session_summary: AuthoritativeSessionSummary | null;
  session_reconciled_from_query: boolean;
  session_diagnostic: string | null;
  pending_blocking_count: number;
  pending_blocking_reasons: string[];
  has_balance_divergence: boolean;
  business_date: string;
}

export function describeTillBalanceFailure(params: {
  code?: string | null;
  status?: number | null;
  message?: string | null;
  sessionDiagnostic?: string | null;
}): { title: string; cause: string; action: string } {
  const code = (params.code || "").trim().toUpperCase();
  const status = typeof params.status === "number" ? params.status : undefined;
  const rawMessage = (params.message || "").trim();

  if (params.sessionDiagnostic === "OPEN_TILL_MISSING_ACTIVE_SESSION") {
    return {
      title: "Session active introuvable — Clôture bloquée",
      cause:
        "Cette caisse est marquée OUVERTE, mais aucune session de caisse active correspondante n'a été trouvée sur le serveur.",
      action:
        "Contactez un superviseur (Head Teller / Manager / Owner) pour réconcilier l'état de la session avant de clôturer."
    };
  }

  if (
    status === 403 ||
    code === "TILL_ASSIGNED_TO_ANOTHER_TELLER" ||
    code === "FORBIDDEN_BRANCH_ACCESS" ||
    code === "BRANCH_MISMATCH" ||
    code === "FORBIDDEN_ROLE"
  ) {
    const specificCause =
      code === "TILL_ASSIGNED_TO_ANOTHER_TELLER"
        ? "Votre profil utilisateur n'est pas reconnu comme le caissier affecté à cette caisse."
        : code === "FORBIDDEN_BRANCH_ACCESS" || code === "BRANCH_MISMATCH"
        ? "Votre compte n'est pas rattaché à la succursale de cette caisse."
        : rawMessage || "Accès refusé par le contrôle d'autorisation serveur (403).";
    return {
      title: `Accès refusé au solde autoritaire (403)${code ? ` [${code}]` : ""}`,
      cause: specificCause,
      action:
        "Vérifiez que votre fiche employé est bien liée à votre compte utilisateur, à cette succursale et à cette caisse auprès d'un administrateur."
    };
  }

  if (status === 404 || code === "TILL_NOT_FOUND") {
    return {
      title: "Caisse introuvable (404)",
      cause: rawMessage || "La caisse demandée n'existe plus ou n'appartient pas à cet espace.",
      action: "Fermez ce modal et actualisez la console de trésorerie."
    };
  }

  if (status === 409 || code === "TILL_SESSION_CONFLICT") {
    return {
      title: "Conflit de sessions actives (409)",
      cause:
        rawMessage ||
        "Plusieurs sessions de caisse actives ont été détectées simultanément pour ce guichet.",
      action: "Demandez à un superviseur de résoudre le conflit de session avant la clôture."
    };
  }

  if (
    status === 503 ||
    code === "TILL_BALANCE_CALCULATION_FAILED" ||
    code === "TILL_AUTHORIZATION_UNAVAILABLE" ||
    code === "FIREBASE_ADMIN_CREDENTIALS_UNAVAILABLE" ||
    code === "FIREBASE_ADMIN_NOT_CONFIGURED"
  ) {
    return {
      title: `Service serveur temporairement indisponible (503)${code ? ` [${code}]` : ""}`,
      cause:
        rawMessage ||
        "Le serveur n'a pas pu interroger la base de données pour calculer le solde théorique autoritaire.",
      action:
        "Cliquez sur « Réessayer ». Si le problème persiste, signalez cette erreur technique à l'administrateur. La clôture reste bloquée pour éviter tout faux écart."
    };
  }

  return {
    title: `Solde indisponible — Clôture bloquée par sécurité${code ? ` [${code}]` : ""}`,
    cause:
      rawMessage ||
      "Impossible de récupérer le solde théorique autoritaire de cette caisse.",
    action: "Cliquez sur « Réessayer » ou contactez votre superviseur."
  };
}

function formatAmountCents(cents: number): string {
  return (cents / 100).toLocaleString("fr-FR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function createIdempotencyNonce(): string {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export const TillSessionModal: React.FC<TillSessionModalProps> = ({
  isOpen,
  onClose,
  till,
  currentSession,
  currentUser,
  onSessionUpdated
}) => {
  const isClosing = till.status === "OPEN";
  const isOpening = till.status !== "OPEN";

  const denominationsList = till.currency === "HTG" ? HTG_DENOMINATIONS : USD_DENOMINATIONS;
  const authoritativeOpeningCents = Math.max(0, Math.round(Number(till.balance_cents || 0)));

  // Physical denomination counts are strictly un-prefilled (never copied from expected balance)
  const [denominations, setDenominations] = useState<DenominationBreakdown>({});
  const [notes, setNotes] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [closureAttemptNonce, setClosureAttemptNonce] = useState<string>(() => createIdempotencyNonce());

  const [authoritativeBalance, setAuthoritativeBalance] = useState<AuthoritativeBalanceState | null>(null);
  const [isLoadingBalance, setIsLoadingBalance] = useState(false);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [balanceErrorCode, setBalanceErrorCode] = useState<string | null>(null);
  const [balanceErrorStatus, setBalanceErrorStatus] = useState<number | null>(null);

  const loadAuthoritativeBalance = useCallback(async () => {
    setIsLoadingBalance(true);
    setBalanceError(null);
    setBalanceErrorCode(null);
    setBalanceErrorStatus(null);
    try {
      const bal = await TillSessionEngine.getTillBalance(till.id, till.business_id);
      const glEntriesCount = Number(bal.gl_matched_entries_count ?? 0);
      const effectiveBalance =
        typeof bal.effective_balance === "number" && Number.isFinite(bal.effective_balance)
          ? bal.effective_balance
          : glEntriesCount > 0
          ? bal.ledger_balance
          : bal.cached_balance;

      setAuthoritativeBalance({
        ledger_balance: bal.ledger_balance,
        effective_balance: effectiveBalance,
        pending_reserved: bal.pending_reserved,
        available_balance: bal.available_balance,
        cached_balance: bal.cached_balance,
        gl_sync_delta: bal.gl_sync_delta,
        gl_matched_entries_count: glEntriesCount,
        active_session_id: bal.active_session_id ?? null,
        session_summary: bal.session_summary ?? null,
        session_reconciled_from_query: Boolean(bal.session_reconciled_from_query),
        session_diagnostic: bal.session_diagnostic ?? null,
        pending_blocking_count: Number(bal.pending_blocking_count ?? 0),
        pending_blocking_reasons: Array.isArray(bal.pending_blocking_reasons)
          ? bal.pending_blocking_reasons
          : [],
        has_balance_divergence: Boolean(bal.has_balance_divergence),
        business_date: bal.business_date
      });
    } catch (err: any) {
      setAuthoritativeBalance(null);
      setBalanceErrorCode(typeof err?.code === "string" ? err.code : null);
      setBalanceErrorStatus(typeof err?.status === "number" ? err.status : null);
      setBalanceError(
        err?.message ||
          "Impossible de récupérer le solde comptable Grand Livre de cette caisse. La clôture est bloquée par sécurité."
      );
    } finally {
      setIsLoadingBalance(false);
    }
  }, [till.id, till.business_id]);

  useEffect(() => {
    if (isOpen) {
      setDenominations({});
      setNotes("");
      setErrorMessage(null);
      setClosureAttemptNonce(createIdempotencyNonce());
      if (isClosing) {
        loadAuthoritativeBalance();
      } else {
        setAuthoritativeBalance(null);
        setBalanceError(null);
        setBalanceErrorCode(null);
        setBalanceErrorStatus(null);
      }
    }
  }, [isOpen, isClosing, till.id, loadAuthoritativeBalance]);

  if (!isOpen) return null;

  // Independent physical denomination count total
  const actualClosingCents = denominationsList.reduce((acc, denom) => {
    const count = denominations[denom.toString()] || 0;
    return acc + count * denom * 100;
  }, 0);

  const hasAuthoritativeBalance = authoritativeBalance !== null && !balanceError;
  const resolvedSessionId = (
    authoritativeBalance?.active_session_id ||
    currentSession?.id ||
    till.active_session_id ||
    ""
  ).trim();
  const sessionSummary = hasAuthoritativeBalance ? authoritativeBalance.session_summary : null;
  const sessionDiagnostic = hasAuthoritativeBalance ? authoritativeBalance.session_diagnostic : null;
  const sessionReconciledFromQuery = hasAuthoritativeBalance
    ? authoritativeBalance.session_reconciled_from_query
    : false;

  const expectedClosingCents: number | null = hasAuthoritativeBalance
    ? typeof sessionSummary?.expected_closing_cents === "number" &&
      Number.isFinite(sessionSummary.expected_closing_cents)
      ? sessionSummary.expected_closing_cents
      : authoritativeBalance.effective_balance
    : null;
  const pendingReservedCents = hasAuthoritativeBalance ? authoritativeBalance.pending_reserved : 0;
  const availableBalanceCents = hasAuthoritativeBalance ? authoritativeBalance.available_balance : 0;
  const pendingBlockingCount = hasAuthoritativeBalance ? authoritativeBalance.pending_blocking_count : 0;
  const pendingBlockingReasons = hasAuthoritativeBalance ? authoritativeBalance.pending_blocking_reasons : [];
  const hasBalanceDivergence = hasAuthoritativeBalance ? authoritativeBalance.has_balance_divergence : false;
  const failureDiagnosis =
    balanceError || sessionDiagnostic === "OPEN_TILL_MISSING_ACTIVE_SESSION"
      ? describeTillBalanceFailure({
          code: balanceErrorCode,
          status: balanceErrorStatus,
          message: balanceError,
          sessionDiagnostic
        })
      : null;

  const discrepancyCents = expectedClosingCents !== null ? actualClosingCents - expectedClosingCents : 0;
  const varianceTolerance = evaluateVarianceTolerance(till.currency, discrepancyCents);

  const handleDenominationChange = (denom: number, countStr: string) => {
    const parsed = parseInt(countStr, 10);
    const clamped = Number.isFinite(parsed)
      ? Math.min(MAX_DENOMINATION_COUNT, Math.max(0, parsed))
      : 0;
    setClosureAttemptNonce(createIdempotencyNonce());
    setDenominations((prev) => ({
      ...prev,
      [denom.toString()]: clamped
    }));
  };

  const handleResetDenominations = () => {
    setDenominations({});
    setClosureAttemptNonce(createIdempotencyNonce());
  };

  const normalizedRole = (currentUser?.role || "").trim().toUpperCase();
  const isTellerRole = [
    "MASTER_HEAD_TELLER",
    "HEAD_TELLER",
    "SENIOR_TELLER",
    "JUNIOR_TELLER",
    "TELLER"
  ].includes(normalizedRole);
  const canOpenSession = isTellerRole && Boolean(till.assigned_teller_id) && till.status !== "LOCKED";
  const canCloseSession = [
    "SUPER_ADMIN",
    "OWNER",
    "ADMIN",
    "MANAGER",
    "MASTER_HEAD_TELLER",
    "HEAD_TELLER",
    "SENIOR_TELLER",
    "JUNIOR_TELLER",
    "TELLER"
  ].includes(normalizedRole);
  const resolvedOperatorBranchId = (
    currentUser?.branch_id ||
    currentUser?.branchId ||
    till.branch_id ||
    ""
  ).trim();

  const openingBlockReason = !canOpenSession
    ? till.status === "LOCKED"
      ? "Cette caisse est verrouillée. Elle doit être déverrouillée par un superviseur avant toute ouverture."
      : !till.assigned_teller_id
      ? "Aucun caissier n'est actuellement affecté à cette caisse."
      : "Autorisation insuffisante : seul le caissier affecté à cette caisse peut ouvrir la session."
    : null;

  const handleStartSession = async () => {
    if (!canOpenSession) {
      setErrorMessage(
        openingBlockReason ||
          "Autorisation insuffisante : seul le caissier affecté à cette caisse peut ouvrir la session."
      );
      return;
    }
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      await TillSessionEngine.openSession({
        tillId: till.id,
        operatorId: currentUser.id,
        operatorName: currentUser.name,
        operatorRole: currentUser.role,
        operatorBranchId: resolvedOperatorBranchId || undefined,
        openingBalanceCents: authoritativeOpeningCents
      });

      onSessionUpdated();
      onClose();
    } catch (err: any) {
      setErrorMessage(err.message || "Erreur lors de l'ouverture de la session de caisse.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCloseSession = async () => {
    if (!canCloseSession) {
      setErrorMessage("Autorisation insuffisante : ce rôle ne peut pas clôturer de session de caisse.");
      return;
    }
    if (!resolvedSessionId) {
      setErrorMessage("Aucune session active identifiée pour cette caisse. Actualisez la console de caisse.");
      return;
    }
    if (!hasAuthoritativeBalance || expectedClosingCents === null || isLoadingBalance) {
      setErrorMessage(
        balanceError || "Le solde comptable autoritaire doit être chargé avant de valider la clôture."
      );
      return;
    }
    if (pendingBlockingCount > 0) {
      setErrorMessage(
        "Clôture bloquée : des opérations sont encore en attente sur cette caisse. Traitez ou annulez-les puis actualisez."
      );
      return;
    }

    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      if (discrepancyCents !== 0 && (!notes || notes.trim().length === 0)) {
        setErrorMessage("Un mot d'explication est obligatoire en cas d'écart de caisse.");
        setIsSubmitting(false);
        return;
      }

      const idempotencyKey = `till_close_${till.id}_${resolvedSessionId}_${closureAttemptNonce}`;

      await TillSessionEngine.closeSessionViaApi({
        sessionId: resolvedSessionId,
        tillId: till.id,
        businessId: till.business_id,
        currency: till.currency,
        actualClosingCents,
        denominationBreakdown: denominations,
        operatorId: currentUser.id,
        operatorName: currentUser.name,
        operatorRole: currentUser.role,
        operatorBranchId: resolvedOperatorBranchId || undefined,
        notes: notes.trim(),
        idempotencyKey
      });

      onSessionUpdated();
      onClose();
    } catch (err: any) {
      setErrorMessage(err.message || "Erreur lors de la clôture de la caisse.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
      <div className="bg-slate-900 border border-slate-800 rounded-xl max-w-xl w-full p-6 text-slate-100 shadow-2xl relative max-h-[92vh] overflow-y-auto">
        <button
          type="button"
          onClick={onClose}
          className="absolute top-4 right-4 text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-3 mb-6">
          <div className={`p-3 rounded-lg ${isClosing ? "bg-amber-500/10 text-amber-400 border border-amber-500/20" : "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"}`}>
            <Calculator className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-lg font-bold text-white">
              {isClosing ? `Clôture de Caisse — ${till.name}` : `Ouverture de Caisse — ${till.name}`}
            </h3>
            <p className="text-xs text-slate-400">
              {till.currency} • Opérateur : <span className="text-slate-200 font-medium">{currentUser.name}</span>
            </p>
          </div>
        </div>

        {errorMessage && (
          <div className="mb-4 p-3 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {isOpening ? (
          <div className="space-y-4">
            {openingBlockReason && (
              <div className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-lg text-amber-300 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                <span>{openingBlockReason}</span>
              </div>
            )}

            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Fonds de Caisse Autoritaire ({till.currency})</span>
                <span className="text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-mono">
                  Lecture seule
                </span>
              </div>
              <div className="text-2xl font-mono font-bold text-white">
                {formatAmountCents(authoritativeOpeningCents)} {till.currency}
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                L'ouverture démarre exactement avec le solde enregistré sur cette caisse. Pour approvisionner le guichet en début de journée, initiez un <strong>Transfert Interne (Coffre ➔ Caisse)</strong>.
              </p>
            </div>

            <div className="pt-4 flex justify-end gap-3 border-t border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 transition"
              >
                Annuler
              </button>
              <button
                type="button"
                disabled={isSubmitting || !canOpenSession}
                onClick={handleStartSession}
                className="px-4 py-2 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white transition flex items-center gap-2 shadow-lg shadow-emerald-600/20"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>Confirmer & Ouvrir la Session</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {failureDiagnosis && (
              <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-xl text-red-300 text-xs flex items-start justify-between gap-3">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
                  <div className="space-y-1">
                    <p className="font-bold text-red-200">{failureDiagnosis.title}</p>
                    <p>{failureDiagnosis.cause}</p>
                    <p className="text-[11px] text-red-200/80">
                      <span className="font-semibold">Action corrective :</span> {failureDiagnosis.action}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={loadAuthoritativeBalance}
                  disabled={isLoadingBalance}
                  className="px-2.5 py-1 bg-red-500/20 hover:bg-red-500/30 text-red-200 rounded-lg text-[11px] font-semibold flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${isLoadingBalance ? "animate-spin" : ""}`} />
                  <span>Réessayer</span>
                </button>
              </div>
            )}

            {hasAuthoritativeBalance && pendingBlockingCount > 0 && (
              <div className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl text-amber-200 text-xs space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-bold flex items-center gap-1.5 text-amber-300">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>Opérations en attente ({pendingBlockingCount}) — Clôture bloquée</span>
                  </p>
                  <button
                    type="button"
                    onClick={loadAuthoritativeBalance}
                    disabled={isLoadingBalance}
                    className="px-2 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 rounded text-[11px] font-semibold flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${isLoadingBalance ? "animate-spin" : ""}`} />
                    <span>Actualiser</span>
                  </button>
                </div>
                <ul className="list-disc pl-5 text-[11px] text-amber-200/90 space-y-0.5">
                  {pendingBlockingReasons.map((reason, idx) => (
                    <li key={idx}>{reason}</li>
                  ))}
                </ul>
              </div>
            )}

            {hasAuthoritativeBalance && hasBalanceDivergence && (
              <div className="p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-200 text-xs flex items-start justify-between gap-3">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
                  <div className="space-y-0.5">
                    <p className="font-bold text-rose-200">
                      Divergence détectée entre le solde calculé et le solde enregistré
                    </p>
                    <p className="text-[11px] text-rose-200/90 font-mono">
                      Attendu : {formatAmountCents(expectedClosingCents ?? 0)} {till.currency} • Caisse :{" "}
                      {formatAmountCents(authoritativeBalance.cached_balance)} {till.currency}
                      {authoritativeBalance.gl_matched_entries_count > 0
                        ? ` • Grand Livre : ${formatAmountCents(authoritativeBalance.ledger_balance)} ${till.currency}`
                        : ""}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={loadAuthoritativeBalance}
                  disabled={isLoadingBalance}
                  className="px-2 py-1 bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 rounded text-[11px] font-semibold flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${isLoadingBalance ? "animate-spin" : ""}`} />
                  <span>Actualiser</span>
                </button>
              </div>
            )}

            <div>
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-xs font-semibold text-slate-300 uppercase tracking-wider">
                  Billetage Physique Indépendant (Comptage des coupures)
                </h4>
                {actualClosingCents > 0 && (
                  <button
                    type="button"
                    onClick={handleResetDenominations}
                    className="text-[11px] text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Réinitialiser</span>
                  </button>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 bg-slate-950 p-3 rounded-lg border border-slate-800">
                {denominationsList.map((denom) => {
                  const count = denominations[denom.toString()] || 0;
                  return (
                    <div key={denom} className="flex flex-col gap-1">
                      <span className="text-[11px] text-slate-400 font-mono">
                        {denom >= 10 ? `Billet ${denom}` : `Coupure ${denom}`} {till.currency}
                      </span>
                      <input
                        type="number"
                        min="0"
                        max={MAX_DENOMINATION_COUNT}
                        step="1"
                        value={count || ""}
                        onChange={(e) => handleDenominationChange(denom, e.target.value)}
                        placeholder="0"
                        className="bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-white focus:outline-hidden focus:border-amber-500 text-right font-mono"
                      />
                      {count > 0 && (
                        <span className="text-[10px] text-slate-500 font-mono text-right">
                          = {formatAmountCents(count * denom * 100)}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-2 text-xs">
              <div className="flex justify-between items-center text-slate-300">
                <span className="flex items-center gap-2 font-semibold">
                  <span>Solde théorique de caisse (Autoritaire) :</span>
                  {hasAuthoritativeBalance && (
                    <button
                      type="button"
                      onClick={loadAuthoritativeBalance}
                      disabled={isLoadingBalance}
                      title="Actualiser le solde serveur"
                      className="text-slate-500 hover:text-slate-200 transition cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${isLoadingBalance ? "animate-spin" : ""}`} />
                    </button>
                  )}
                </span>
                <span className={`font-mono font-bold text-sm ${hasAuthoritativeBalance ? "text-white" : "text-rose-400"}`}>
                  {isLoadingBalance
                    ? "Chargement..."
                    : expectedClosingCents !== null
                    ? `${formatAmountCents(expectedClosingCents)} ${till.currency}`
                    : "Solde indisponible"}
                </span>
              </div>

              {sessionSummary && (
                <div className="space-y-1.5 pt-1.5 border-t border-slate-900">
                  <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
                    <div className="bg-slate-900/70 rounded-lg px-2 py-1.5">
                      <div className="text-[10px] text-slate-500">Solde d'ouverture</div>
                      <div className="text-slate-200 font-semibold">
                        {formatAmountCents(sessionSummary.opening_balance_cents)}
                      </div>
                    </div>
                    <div className="bg-slate-900/70 rounded-lg px-2 py-1.5">
                      <div className="text-[10px] text-slate-500">Entrées (+)</div>
                      <div className="text-emerald-400 font-semibold">
                        +{formatAmountCents(sessionSummary.total_inflows_cents)}
                      </div>
                    </div>
                    <div className="bg-slate-900/70 rounded-lg px-2 py-1.5">
                      <div className="text-[10px] text-slate-500">Sorties (-)</div>
                      <div className="text-rose-400 font-semibold">
                        -{formatAmountCents(sessionSummary.total_outflows_cents)}
                      </div>
                    </div>
                  </div>
                  {sessionReconciledFromQuery && (
                    <p className="text-[10px] text-cyan-300/90 font-mono">
                      Session active réconciliée automatiquement depuis le serveur ({sessionSummary.session_id}).
                    </p>
                  )}
                </div>
              )}

              {hasAuthoritativeBalance && pendingReservedCents > 0 && (
                <div className="flex justify-between text-[11px] text-amber-400 font-mono">
                  <span>Réservé en attente d'approbation :</span>
                  <span>
                    -{formatAmountCents(pendingReservedCents)} {till.currency} (Dispo :{" "}
                    {formatAmountCents(availableBalanceCents)} {till.currency})
                  </span>
                </div>
              )}
              <p className="text-[10px] text-slate-500 font-mono italic">
                Source SSOT :{" "}
                {sessionSummary
                  ? `Session active + Grand Livre (${till.currency})`
                  : `Grand Livre cumulatif (${till.currency})`}{" "}
                — Tolérance d'écart : {formatAmountCents(varianceTolerance.toleranceCents)} {till.currency}
              </p>

              <div className="flex justify-between text-slate-300 pt-1.5 border-t border-slate-900">
                <span>Comptage physique (Billetage) :</span>
                <span className="font-mono text-emerald-400 font-bold">
                  {formatAmountCents(actualClosingCents)} {till.currency}
                </span>
              </div>

              <div className="flex justify-between pt-2 border-t border-slate-800">
                <span>Écart réel (Physique − Théorique) :</span>
                {!hasAuthoritativeBalance ? (
                  <span className="font-mono text-slate-500">—</span>
                ) : (
                  <span
                    className={`font-mono font-bold ${
                      discrepancyCents === 0
                        ? "text-emerald-400"
                        : discrepancyCents > 0
                        ? "text-blue-400"
                        : "text-rose-400"
                    }`}
                  >
                    {discrepancyCents === 0
                      ? "0.00 (Conforme)"
                      : `${discrepancyCents > 0 ? "+" : ""}${formatAmountCents(discrepancyCents)} ${till.currency} (${
                          discrepancyCents > 0 ? "Excédent 1910" : "Manque 2910"
                        })`}
                  </span>
                )}
              </div>

              {hasAuthoritativeBalance && varianceTolerance.exceedsTolerance && (
                <div className="mt-2 p-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px] flex items-center gap-2">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-400" />
                  <span>
                    Écart supérieur au seuil de tolérance ({formatAmountCents(varianceTolerance.toleranceCents)}{" "}
                    {till.currency}). Justification détaillée et contrôle superviseur requis.
                  </span>
                </div>
              )}
            </div>

            <div className="p-3 bg-cyan-950/40 border border-cyan-800/60 rounded-xl text-[11px] text-cyan-300 space-y-1">
              <p className="font-bold flex items-center gap-1.5">
                <span>ℹ️ Contrôle de Session vs Remise de Fonds</span>
              </p>
              <p className="font-light leading-relaxed">
                La clôture sert à contrôler le numéraire de la session. Si vous souhaitez remettre les recettes ou l'excédent de liquidités au coffre-fort de la succursale, veuillez initier une demande via <strong>Nouveau Transfert Interne</strong> (Remise Caisse ➔ Coffre).
              </p>
            </div>

            {hasAuthoritativeBalance && discrepancyCents !== 0 && (
              <div>
                <label className="block text-xs font-medium text-amber-400 mb-1 flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Motif d'explication de l'écart (Obligatoire)</span>
                </label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => {
                    setNotes(e.target.value);
                    setClosureAttemptNonce(createIdempotencyNonce());
                  }}
                  placeholder="Expliquez la raison de l'écart constaté..."
                  className="w-full bg-slate-950 border border-amber-500/30 rounded-lg p-2 text-xs text-white focus:outline-hidden focus:border-amber-500"
                />
              </div>
            )}

            <div className="pt-4 flex justify-end gap-3 border-t border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 transition"
              >
                Annuler
              </button>
              <button
                type="button"
                disabled={
                  isSubmitting ||
                  !canCloseSession ||
                  !hasAuthoritativeBalance ||
                  isLoadingBalance ||
                  !resolvedSessionId ||
                  pendingBlockingCount > 0
                }
                onClick={handleCloseSession}
                className="px-4 py-2 rounded-lg text-xs font-medium bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white transition flex items-center gap-2 shadow-lg shadow-amber-600/20"
              >
                <CheckCircle className="w-4 h-4" />
                <span>Valider le Billetage & Clôturer</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};


