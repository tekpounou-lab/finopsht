import React, { useState, useMemo, useEffect, useRef } from "react";
import { CashTill, BranchSafe, CurrencyCode } from "../../types/cashManagement";
import { TransferUserContext } from "../../domains/cash/services/CashTransferEngine";
import { isBranchScopedTellerRole, normalizeRole } from "../../domains/rbac/operationalProfilePolicy";
import { safeFetchJson } from "../../utils/safeFetch";
import { X, ArrowRightLeft, ShieldAlert } from "lucide-react";
import SearchableSelect from "../ui/SearchableSelect";

interface InternalTransferDialogProps {
  isOpen: boolean;
  onClose: () => void;
  businessId: string;
  branchId: string;
  tills: CashTill[];
  safes: BranchSafe[];
  currentUser: TransferUserContext;
  onTransferCreated: () => void;
}

const TRANSFER_INITIATOR_ROLES = new Set<string>([
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MANAGER",
  "MASTER_HEAD_TELLER",
  "HEAD_TELLER",
  "SENIOR_TELLER"
]);

/**
 * Pure fail-closed container scoping for internal transfers.
 * Branch-scoped tellers only see containers explicitly assigned to their branch_id (never untagged containers).
 */
export function scopeTransferContainers<T extends { branch_id?: string | null }>(
  containers: T[],
  isBranchScopedTeller: boolean,
  actorBranchId: string
): T[] {
  if (!isBranchScopedTeller) return containers;
  const cleanBranch = (actorBranchId || "").trim();
  if (!cleanBranch) return [];
  return containers.filter((c) => Boolean(c.branch_id && c.branch_id.trim() === cleanBranch));
}

export interface InternalTransferValidationInput {
  canInitiateTransfer: boolean;
  normalizedRole: string | null;
  isBranchScopedTeller: boolean;
  actorBranchId: string;
  sourceType: "TILL" | "SAFE" | "BANK";
  sourceId: string;
  destType: "TILL" | "SAFE" | "BANK";
  destId: string;
  currency: CurrencyCode;
  amountCents: number;
  sourceCurrency?: CurrencyCode;
  destCurrency?: CurrencyCode;
}

/**
 * Pure pre-submit validation for InternalTransferDialog to prevent empty container IDs
 * and cross-currency mismatches before calling `/api/cash/transfers/internal/request`.
 */
export function validateInternalTransferSubmission(
  input: InternalTransferValidationInput
): string | null {
  if (!input.canInitiateTransfer) {
    return `Accès refusé : le rôle (${input.normalizedRole || "INCONNU"}) n'est pas autorisé à initier un transfert interne.`;
  }
  if (input.isBranchScopedTeller && !input.actorBranchId) {
    return "Succursale assignée manquante : impossible d'initier un transfert sans branch_id.";
  }
  if (!input.sourceId || !input.sourceId.trim()) {
    return "Veuillez sélectionner un emplacement source valide.";
  }
  if (!input.destId || !input.destId.trim()) {
    return "Veuillez sélectionner un emplacement destination valide.";
  }
  if (input.sourceType === input.destType && input.sourceId === input.destId) {
    return "La source et la destination ne peuvent pas être identiques.";
  }
  if (input.sourceCurrency && input.destCurrency && input.sourceCurrency !== input.destCurrency) {
    return `Incompatibilité de devises : la source est en ${input.sourceCurrency} mais la destination est en ${input.destCurrency}.`;
  }
  if (input.sourceCurrency && input.sourceCurrency !== input.currency) {
    return `La devise du transfert (${input.currency}) doit correspondre à celle de la source (${input.sourceCurrency}).`;
  }
  if (input.destCurrency && input.destCurrency !== input.currency) {
    return `La devise du transfert (${input.currency}) doit correspondre à celle de la destination (${input.destCurrency}).`;
  }
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    return "Le montant du transfert doit être un entier positif supérieur à zéro.";
  }
  return null;
}

export const InternalTransferDialog: React.FC<InternalTransferDialogProps> = ({
  isOpen,
  onClose,
  businessId,
  branchId,
  tills,
  safes,
  currentUser,
  onTransferCreated
}) => {
  const normalizedRole = normalizeRole(currentUser?.role);
  const canInitiateTransfer = Boolean(normalizedRole && TRANSFER_INITIATOR_ROLES.has(normalizedRole));
  const actorBranchId = (currentUser?.branch_id || currentUser?.branchId || branchId || "").trim();
  const isBranchScopedTeller = isBranchScopedTellerRole(normalizedRole);

  const scopedSafes = useMemo(
    () => scopeTransferContainers(safes, isBranchScopedTeller, actorBranchId),
    [safes, isBranchScopedTeller, actorBranchId]
  );

  const scopedTills = useMemo(
    () => scopeTransferContainers(tills, isBranchScopedTeller, actorBranchId),
    [tills, isBranchScopedTeller, actorBranchId]
  );

  const [sourceType, setSourceType] = useState<"TILL" | "SAFE" | "BANK">("SAFE");
  const [sourceId, setSourceId] = useState<string>(scopedSafes[0]?.id || "");
  const [destType, setDestType] = useState<"TILL" | "SAFE" | "BANK">("TILL");
  const [destId, setDestId] = useState<string>(scopedTills[0]?.id || "");
  const [currency, setCurrency] = useState<CurrencyCode>(scopedSafes[0]?.currency || "HTG");
  const [amountStr, setAmountStr] = useState<string>("");
  const [description, setDescription] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const attemptKeyRef = useRef<string | null>(null);

  // Hydrate sourceId when containers load asynchronously or dialog reopens
  useEffect(() => {
    if (!isOpen) return;
    if (sourceType === "SAFE") {
      if (!scopedSafes.some((s) => s.id === sourceId)) {
        setSourceId(scopedSafes[0]?.id || "");
      }
    } else if (sourceType === "TILL") {
      if (!scopedTills.some((t) => t.id === sourceId)) {
        setSourceId(scopedTills[0]?.id || "");
      }
    } else if (!sourceId) {
      setSourceId("BANK_SOGEBANK_HTG");
    }
  }, [isOpen, sourceType, sourceId, scopedSafes, scopedTills]);

  // Hydrate destId when containers load asynchronously or dialog reopens
  useEffect(() => {
    if (!isOpen) return;
    if (destType === "TILL") {
      if (!scopedTills.some((t) => t.id === destId)) {
        setDestId(scopedTills[0]?.id || "");
      }
    } else if (destType === "SAFE") {
      if (!scopedSafes.some((s) => s.id === destId)) {
        setDestId(scopedSafes[0]?.id || "");
      }
    } else if (!destId) {
      setDestId("BANK_SOGEBANK_HTG");
    }
  }, [isOpen, destType, destId, scopedSafes, scopedTills]);

  // Auto-align currency with selected source container (or destination container when source is BANK)
  useEffect(() => {
    if (!isOpen) return;
    const selectedSource =
      sourceType === "SAFE"
        ? scopedSafes.find((s) => s.id === sourceId)
        : sourceType === "TILL"
        ? scopedTills.find((t) => t.id === sourceId)
        : undefined;
    const selectedDest =
      destType === "SAFE"
        ? scopedSafes.find((s) => s.id === destId)
        : destType === "TILL"
        ? scopedTills.find((t) => t.id === destId)
        : undefined;
    const targetCurrency = selectedSource?.currency || selectedDest?.currency;
    if (targetCurrency && targetCurrency !== currency) {
      setCurrency(targetCurrency);
    }
  }, [isOpen, sourceType, sourceId, destType, destId, scopedSafes, scopedTills, currency]);

  if (!isOpen) return null;

  const safeOptions = scopedSafes.map((s) => ({
    id: s.id,
    name: `${s.name} (Solde : ${(s.balance_cents / 100).toLocaleString()} ${s.currency})`
  }));

  const tillOptions = scopedTills.map((t) => ({
    id: t.id,
    name: `${t.name} (Solde : ${(t.balance_cents / 100).toLocaleString()} ${t.currency})`
  }));

  const handleSourceTypeChange = (type: "TILL" | "SAFE" | "BANK") => {
    setSourceType(type);
    if (type === "SAFE") setSourceId(scopedSafes[0]?.id || "");
    else if (type === "TILL") setSourceId(scopedTills[0]?.id || "");
    else setSourceId("BANK_SOGEBANK_HTG");
  };

  const handleDestTypeChange = (type: "TILL" | "SAFE" | "BANK") => {
    setDestType(type);
    if (type === "TILL") setDestId(scopedTills[0]?.id || "");
    else if (type === "SAFE") setDestId(scopedSafes[0]?.id || "");
    else setDestId("BANK_SOGEBANK_HTG");
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const amountCents = Math.round((parseFloat(amountStr) || 0) * 100);
    const sourceContainer =
      sourceType === "SAFE"
        ? scopedSafes.find((s) => s.id === sourceId)
        : sourceType === "TILL"
        ? scopedTills.find((t) => t.id === sourceId)
        : undefined;
    const destContainer =
      destType === "SAFE"
        ? scopedSafes.find((s) => s.id === destId)
        : destType === "TILL"
        ? scopedTills.find((t) => t.id === destId)
        : undefined;

    const validationError = validateInternalTransferSubmission({
      canInitiateTransfer,
      normalizedRole,
      isBranchScopedTeller,
      actorBranchId,
      sourceType,
      sourceId,
      destType,
      destId,
      currency,
      amountCents,
      sourceCurrency: sourceContainer?.currency,
      destCurrency: destContainer?.currency,
    });
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setErrorMessage(null);

    if (!attemptKeyRef.current) {
      attemptKeyRef.current = `idemp_req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    }
    const idempotencyKey = attemptKeyRef.current;

    try {
      await safeFetchJson("/api/cash/transfers/internal/request", {
        method: "POST",
        headers: {
          "x-business-id": businessId,
          "Idempotency-Key": idempotencyKey
        },
        body: JSON.stringify({
          businessId,
          ...(actorBranchId ? { branchId: actorBranchId } : {}),
          sourceType,
          sourceId,
          destinationType: destType,
          destinationId: destId,
          amountCents,
          currency,
          reason: description.trim() || "Transfert interne de fonds",
          requireDestinationAcceptance: true,
          idempotencyKey
        })
      });

      attemptKeyRef.current = null;
      onTransferCreated();
      onClose();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        attemptKeyRef.current = null;
      }
      if (status === 401) {
        setErrorMessage("Session expirée ou non authentifiée. Veuillez vous reconnecter.");
      } else if (status === 403) {
        setErrorMessage(
          err?.message || "Accès refusé : vous n'avez pas l'autorisation d'initier ce transfert."
        );
      } else if (status === 422) {
        if (err?.code === "DESTINATION_TILL_UNASSIGNED" || String(err?.message || "").includes("DESTINATION_TILL_UNASSIGNED")) {
          setErrorMessage(
            err?.message ||
              "La caisse destinataire n'a aucun caissier actif affecté. Affectez un caissier avant d'initier le transfert."
          );
        } else {
          setErrorMessage(err?.message || "Conditions de transfert non satisfaites.");
        }
      } else {
        setErrorMessage(err?.message || "Erreur lors de l'initiation du transfert.");
      }
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
      <div className="bg-slate-900 border border-slate-800 rounded-xl max-w-lg w-full p-6 text-slate-100 shadow-2xl relative">
        <button
          onClick={onClose}
          className="absolute top-4 right-4 text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-3 mb-6">
          <div className="p-3 bg-blue-500/10 border border-blue-500/20 text-blue-400 rounded-lg">
            <ArrowRightLeft className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-lg font-bold text-white">Nouveau Transfert Interne de Fonds</h3>
            <p className="text-xs text-slate-400">
              Mouvements Caisse ↔ Coffre ↔ Banque (Soumis à validation Maker-Checker)
            </p>
          </div>
        </div>

        {!canInitiateTransfer ? (
          <div className="mb-4 p-3 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-xs flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>
              Accès refusé : le rôle ({normalizedRole || "INCONNU"}) n'est pas autorisé à initier un transfert interne.
            </span>
          </div>
        ) : isBranchScopedTeller && !actorBranchId ? (
          <div className="mb-4 p-3 bg-amber-500/10 border border-amber-500/20 rounded-lg text-amber-300 text-xs flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>
              Succursale assignée manquante : impossible d'initier un transfert sans branch_id.
            </span>
          </div>
        ) : null}

        {errorMessage && (
          <div className="mb-4 p-3 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-xs flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* SOURCE */}
          <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 space-y-2">
            <label className="block text-xs font-semibold text-slate-300">Emplacement Source</label>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => handleSourceTypeChange("SAFE")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition ${
                  sourceType === "SAFE"
                    ? "bg-blue-600 border-blue-500 text-white"
                    : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                Coffre
              </button>
              <button
                type="button"
                onClick={() => handleSourceTypeChange("TILL")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition ${
                  sourceType === "TILL"
                    ? "bg-blue-600 border-blue-500 text-white"
                    : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                Caisse
              </button>
              <button
                type="button"
                onClick={() => handleSourceTypeChange("BANK")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition ${
                  sourceType === "BANK"
                    ? "bg-blue-600 border-blue-500 text-white"
                    : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                Banque
              </button>
            </div>

            {sourceType === "SAFE" && (
              <SearchableSelect
                options={safeOptions}
                value={sourceId}
                onChange={setSourceId}
                placeholder="Tapez pour rechercher un coffre source..."
              />
            )}

            {sourceType === "TILL" && (
              <SearchableSelect
                options={tillOptions}
                value={sourceId}
                onChange={setSourceId}
                placeholder="Tapez pour rechercher une caisse source..."
              />
            )}
          </div>

          {/* DESTINATION */}
          <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 space-y-2">
            <label className="block text-xs font-semibold text-slate-300">Emplacement Destination</label>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => handleDestTypeChange("TILL")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition ${
                  destType === "TILL"
                    ? "bg-emerald-600 border-emerald-500 text-white"
                    : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                Caisse
              </button>
              <button
                type="button"
                onClick={() => handleDestTypeChange("SAFE")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition ${
                  destType === "SAFE"
                    ? "bg-emerald-600 border-emerald-500 text-white"
                    : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                Coffre
              </button>
              <button
                type="button"
                onClick={() => handleDestTypeChange("BANK")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition ${
                  destType === "BANK"
                    ? "bg-emerald-600 border-emerald-500 text-white"
                    : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                Banque
              </button>
            </div>

            {destType === "TILL" && (
              <SearchableSelect
                options={tillOptions}
                value={destId}
                onChange={setDestId}
                placeholder="Tapez pour rechercher une caisse destination..."
              />
            )}

            {destType === "SAFE" && (
              <SearchableSelect
                options={safeOptions}
                value={destId}
                onChange={setDestId}
                placeholder="Tapez pour rechercher un coffre destination..."
              />
            )}
          </div>

          {/* AMOUNT & CURRENCY */}
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="block text-xs font-medium text-slate-300 mb-1">Montant à transférer</label>
              <input
                type="number"
                step="0.01"
                required
                value={amountStr}
                onChange={(e) => setAmountStr(e.target.value)}
                placeholder="0.00"
                className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-hidden focus:border-blue-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Devise</label>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value as CurrencyCode)}
                className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-hidden"
              >
                <option value="HTG">HTG (Gourdes)</option>
                <option value="USD">USD ($)</option>
              </select>
            </div>
          </div>

          {/* DESCRIPTION */}
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Motif du virement</label>
            <input
              type="text"
              required
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="ex: Alimentation caisse du matin / Dégagement mi-journée"
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:outline-hidden focus:border-blue-500"
            />
          </div>

          <div className="p-3 bg-amber-500/10 border border-amber-500/20 rounded-lg text-[11px] text-amber-400">
            <strong>Validation Destinataire (Séparation des tâches) :</strong> Les fonds seront réservés à la source mais la balance destinataire ne changera qu'après acceptation explicite par le responsable autorisé de la destination.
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
              type="submit"
              disabled={isSubmitting || !canInitiateTransfer || (isBranchScopedTeller && !actorBranchId)}
              className="px-4 py-2 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white transition shadow-lg shadow-blue-600/20"
            >
              Envoyer pour Acceptation
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
