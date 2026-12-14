import React, { useState, useEffect, useCallback } from "react";
import { CashTill, TillSession, DenominationBreakdown } from "../../types/cashManagement";
import {
  TillSessionEngine,
  CANONICAL_HTG_DENOMINATIONS,
  CANONICAL_USD_DENOMINATIONS
} from "../../domains/cash/services/TillSessionEngine";
import { evaluateVarianceTolerance } from "../../domains/cash/services/TillSessionDomain";
import { X, Calculator, AlertTriangle, CheckCircle, ShieldCheck, RefreshCw } from "lucide-react";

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

interface AuthoritativeBalanceState {
  ledger_balance: number;
  pending_reserved: number;
  available_balance: number;
  business_date: string;
}

export const TillSessionModal: React.FC<TillSessionModalProps> = ({
  isOpen,
  onClose,
  till,
  currentSession,
  currentUser,
  onSessionUpdated
}) => {
  const isClosing = till.status === "OPEN" && currentSession;
  const isOpening = till.status === "CLOSED" || !currentSession;

  const denominationsList = till.currency === "HTG" ? HTG_DENOMINATIONS : USD_DENOMINATIONS;

  const [openingAmountStr, setOpeningAmountStr] = useState<string>(
    till.balance_cents ? (till.balance_cents / 100).toString() : "0"
  );
  // Physical denomination counts are strictly un-prefilled (never copied from expected balance)
  const [denominations, setDenominations] = useState<DenominationBreakdown>({});
  const [notes, setNotes] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [authoritativeBalance, setAuthoritativeBalance] = useState<AuthoritativeBalanceState | null>(null);
  const [isLoadingBalance, setIsLoadingBalance] = useState(false);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [balanceErrorCode, setBalanceErrorCode] = useState<string | null>(null);

  const loadAuthoritativeBalance = useCallback(async () => {
    setIsLoadingBalance(true);
    setBalanceError(null);
    setBalanceErrorCode(null);
    try {
      const bal = await TillSessionEngine.getTillBalance(till.id, till.business_id);
      setAuthoritativeBalance({
        ledger_balance: bal.ledger_balance,
        pending_reserved: bal.pending_reserved,
        available_balance: bal.available_balance,
        business_date: bal.business_date
      });
    } catch (err: any) {
      setAuthoritativeBalance(null);
      setBalanceErrorCode(typeof err?.code === "string" ? err.code : null);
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
      if (isClosing) {
        loadAuthoritativeBalance();
      } else {
        setAuthoritativeBalance(null);
        setBalanceError(null);
        setBalanceErrorCode(null);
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
  const expectedClosingCents: number | null = hasAuthoritativeBalance
    ? authoritativeBalance.ledger_balance
    : null;
  const pendingReservedCents = hasAuthoritativeBalance ? authoritativeBalance.pending_reserved : 0;
  const availableBalanceCents = hasAuthoritativeBalance ? authoritativeBalance.available_balance : 0;

  const discrepancyCents = expectedClosingCents !== null ? actualClosingCents - expectedClosingCents : 0;
  const varianceTolerance = evaluateVarianceTolerance(till.currency, discrepancyCents);

  const handleDenominationChange = (denom: number, countStr: string) => {
    const count = parseInt(countStr, 10) || 0;
    setDenominations((prev) => ({
      ...prev,
      [denom.toString()]: Math.max(0, count)
    }));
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

  const handleStartSession = async () => {
    if (!canOpenSession) {
      setErrorMessage(
        "Autorisation insuffisante : seul le caissier affecté à cette caisse peut ouvrir la session."
      );
      return;
    }
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const openingCents = Math.round((parseFloat(openingAmountStr) || 0) * 100);

      await TillSessionEngine.openSession({
        tillId: till.id,
        operatorId: currentUser.id,
        operatorName: currentUser.name,
        operatorRole: currentUser.role,
        operatorBranchId: resolvedOperatorBranchId || undefined,
        openingBalanceCents: openingCents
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
    if (!currentSession) {
      setErrorMessage("Aucune session active identifiée.");
      return;
    }
    if (!hasAuthoritativeBalance || expectedClosingCents === null || isLoadingBalance) {
      setErrorMessage(
        balanceError || "Le solde comptable autoritaire doit être chargé avant de valider la clôture."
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

      await TillSessionEngine.closeSessionViaApi({
        sessionId: currentSession.id,
        tillId: till.id,
        businessId: till.business_id,
        currency: till.currency,
        actualClosingCents,
        denominationBreakdown: denominations,
        operatorId: currentUser.id,
        operatorName: currentUser.name,
        operatorRole: currentUser.role,
        operatorBranchId: resolvedOperatorBranchId || undefined,
        notes: notes.trim()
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
              {till.currency} • Guichetier : <span className="text-slate-200 font-medium">{currentUser.name}</span>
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
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">
                Fonds de Caisse Initial ({till.currency})
              </label>
              <input
                type="number"
                step="0.01"
                value={openingAmountStr}
                onChange={(e) => setOpeningAmountStr(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-hidden focus:border-emerald-500"
                placeholder="0.00"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Saisissez le montant physique présent en caisse au démarrage du guichet.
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
            {balanceError && (
              <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-xl text-red-300 text-xs flex items-start justify-between gap-3">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
                  <div>
                    <p className="font-bold text-red-200">
                      Solde indisponible — Clôture bloquée par sécurité
                      {balanceErrorCode ? ` [${balanceErrorCode}]` : ""}
                    </p>
                    <p className="mt-0.5">{balanceError}</p>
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

            <div>
              <h4 className="text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
                Billetage Physique Indépendant (Comptage des coupures)
              </h4>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 bg-slate-950 p-3 rounded-lg border border-slate-800">
                {denominationsList.map((denom) => (
                  <div key={denom} className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-400 font-mono">
                      Billet {denom} {till.currency}
                    </span>
                    <input
                      type="number"
                      min="0"
                      value={denominations[denom.toString()] || ""}
                      onChange={(e) => handleDenominationChange(denom, e.target.value)}
                      placeholder="0"
                      className="bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-white focus:outline-hidden focus:border-amber-500 text-right font-mono"
                    />
                  </div>
                ))}
              </div>
            </div>

            <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-2 text-xs">
              <div className="flex justify-between text-slate-400">
                <span>Solde Attendu (Grand Livre Autoritaire) :</span>
                <span className={`font-mono font-bold ${hasAuthoritativeBalance ? "text-white" : "text-rose-400"}`}>
                  {isLoadingBalance
                    ? "Chargement..."
                    : expectedClosingCents !== null
                    ? `${(expectedClosingCents / 100).toLocaleString()} ${till.currency}`
                    : "Solde indisponible"}
                </span>
              </div>
              {hasAuthoritativeBalance && pendingReservedCents > 0 && (
                <div className="flex justify-between text-[11px] text-amber-400 font-mono">
                  <span>Réservé en attente d'approbation :</span>
                  <span>
                    -{(pendingReservedCents / 100).toLocaleString()} {till.currency} (Dispo :{" "}
                    {(availableBalanceCents / 100).toLocaleString()} {till.currency})
                  </span>
                </div>
              )}
              <p className="text-[10px] text-slate-500 font-mono italic">
                Source SSOT : Grand Livre cumulatif ({till.currency}) — Tolérance d'écart :{" "}
                {(varianceTolerance.toleranceCents / 100).toLocaleString()} {till.currency}
              </p>

              <div className="flex justify-between text-slate-400 pt-1.5 border-t border-slate-900">
                <span>Comptage Billetage Physique :</span>
                <span className="font-mono text-emerald-400 font-bold">
                  {(actualClosingCents / 100).toLocaleString()} {till.currency}
                </span>
              </div>

              <div className="flex justify-between pt-2 border-t border-slate-800">
                <span>Écart de Caisse :</span>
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
                      : `${discrepancyCents > 0 ? "+" : ""}${(discrepancyCents / 100).toLocaleString()} ${till.currency} (${
                          discrepancyCents > 0 ? "Excédent 1910" : "Manque 2910"
                        })`}
                  </span>
                )}
              </div>

              {hasAuthoritativeBalance && varianceTolerance.exceedsTolerance && (
                <div className="mt-2 p-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px] flex items-center gap-2">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-400" />
                  <span>
                    Écart supérieur au seuil de tolérance ({(varianceTolerance.toleranceCents / 100).toLocaleString()}{" "}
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
                  onChange={(e) => setNotes(e.target.value)}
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
                disabled={isSubmitting || !canCloseSession || !hasAuthoritativeBalance || isLoadingBalance}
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

