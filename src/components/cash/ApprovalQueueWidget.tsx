import React, { useMemo, useState } from "react";
import { InternalTransfer } from "../../types/cashManagement";
import { TransferUserContext } from "../../domains/cash/services/CashTransferEngine";
import {
  canApproveInternalTransferRole,
  normalizeRole
} from "../../domains/rbac/operationalProfilePolicy";
import { PermissionService } from "../../services/PermissionService";
import { safeFetchJson } from "../../utils/safeFetch";
import {
  Check,
  X,
  ShieldAlert,
  Clock,
  UserCheck,
  PackageCheck,
  AlertOctagon,
  CheckCircle2
} from "lucide-react";

interface ApprovalQueueWidgetProps {
  transfers: InternalTransfer[];
  currentUser: TransferUserContext;
  assignedTillIds?: string[] | Set<string>;
  onTransferUpdated: () => void;
}

function normalizePermissionAlias(rawRole: unknown): string {
  const role = normalizeRole(rawRole);
  if (!role) return "";
  if (role === "OWNER_ADMIN" || role === "BUSINESS_OWNER") return "OWNER";
  if (role === "ADMINISTRATOR") return "ADMIN";
  return role;
}

export function resolveApprovalQueueAuthorization(actorRole: unknown): {
  normalizedActorRole: string;
  canApproveTransfers: boolean;
} {
  const normalizedActorRole = normalizeRole(actorRole) || "";
  const canonicalPermissionRole = normalizePermissionAlias(PermissionService.getRole());
  const permissionRoleReady =
    Boolean(canonicalPermissionRole) && canonicalPermissionRole !== "UNASSIGNED";

  // Keep PermissionService authoritative once hydrated, while allowing canonical
  // approver roles during pre-hydration ("UNASSIGNED") so OWNER/MANAGER are never locked out.
  // Backend always re-verifies RBAC & Maker-Checker authoritatively.
  const permissionServiceAllows = !permissionRoleReady
    ? true
    : canonicalPermissionRole === normalizedActorRole
    ? PermissionService.can("transfer.approve")
    : false;

  const canApproveTransfers =
    canApproveInternalTransferRole(normalizedActorRole) && permissionServiceAllows;

  return { normalizedActorRole, canApproveTransfers };
}

function formatApiErrorMessage(err: any, fallback: string): string {
  const status = typeof err?.status === "number" ? err.status : undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  const rawMessage = typeof err?.message === "string" ? err.message : "";

  if (status === 401) {
    return "Session expirée ou non authentifiée. Veuillez vous reconnecter.";
  }
  if (status === 403) {
    if (code === "MAKER_CHECKER_VIOLATION" || rawMessage.includes("Maker-Checker")) {
      return "Séparation des tâches (Maker-Checker) : vous ne pouvez pas approuver votre propre virement.";
    }
    if (code === "NOT_DESTINATION_TELLER") {
      return (
        rawMessage ||
        "Accès refusé : seul le caissier affecté à la caisse destinataire peut confirmer ou refuser la réception physique."
      );
    }
    return rawMessage || "Accès refusé : rôle ou périmètre insuffisant pour cette action.";
  }
  if (status === 409) {
    return rawMessage || "Cette opération a déjà été traitée ou est dans un état terminal.";
  }
  if (status === 422) {
    return rawMessage || "Impossible d'exécuter : solde insuffisant ou précondition métier non satisfaite.";
  }
  if (status === 503) {
    return rawMessage || "Service momentanément indisponible. Réessayez dans quelques instants.";
  }
  return rawMessage || fallback;
}

export const ApprovalQueueWidget: React.FC<ApprovalQueueWidgetProps> = ({
  transfers,
  currentUser,
  assignedTillIds,
  onTransferUpdated
}) => {
  const pendingTransfers = useMemo(
    () => transfers.filter((t) => t.status === "PENDING_APPROVAL"),
    [transfers]
  );

  const pendingReceiptTransfers = useMemo(
    () =>
      transfers.filter(
        (t) =>
          t.source_type === "SAFE" &&
          t.destination_type === "TILL" &&
          t.status === "EXECUTED" &&
          t.receipt_status === "PENDING_RECEIPT"
      ),
    [transfers]
  );

  const refusedReceiptTransfers = useMemo(
    () =>
      transfers.filter(
        (t) =>
          t.source_type === "SAFE" &&
          t.destination_type === "TILL" &&
          t.status === "EXECUTED" &&
          t.receipt_status === "REFUSED"
      ),
    [transfers]
  );

  const assignedTillSet = useMemo(() => {
    if (!assignedTillIds) return new Set<string>();
    return assignedTillIds instanceof Set ? assignedTillIds : new Set<string>(assignedTillIds);
  }, [assignedTillIds]);

  const [rejectingTransferId, setRejectingTransferId] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string>("");

  const [refusingReceiptId, setRefusingReceiptId] = useState<string | null>(null);
  const [receiptRefusalReason, setReceiptRefusalReason] = useState<string>("");

  const [resolvingRefusalId, setResolvingRefusalId] = useState<string | null>(null);
  const [resolutionAction, setResolutionAction] = useState<
    "REVERSAL_TRANSFER_CREATED" | "RECONCILED_WITH_SUPERVISOR"
  >("RECONCILED_WITH_SUPERVISOR");
  const [resolutionNotes, setResolutionNotes] = useState<string>("");
  const [resolutionReference, setResolutionReference] = useState<string>("");

  const [processingId, setProcessingId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const { normalizedActorRole, canApproveTransfers } = resolveApprovalQueueAuthorization(
    currentUser?.role
  );

  const handleApprove = async (transfer: InternalTransfer) => {
    if (!canApproveTransfers) {
      setErrorMessage(
        "Accès refusé : votre rôle (" +
          (normalizedActorRole || "INCONNU") +
          ") n'est pas autorisé à approuver des transferts internes."
      );
      return;
    }
    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      const idempotencyKey = `idemp_app_${transfer.id}_${Date.now()}`;
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/approve`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            approvalNotes: "Approuvé depuis la console de trésorerie",
            idempotencyKey
          })
        }
      );

      onTransferUpdated();
    } catch (err: any) {
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors de l'approbation du transfert."));
    } finally {
      setProcessingId(null);
    }
  };

  const handleConfirmReject = async (transfer: InternalTransfer) => {
    if (!canApproveTransfers) {
      setErrorMessage(
        "Accès refusé : votre rôle (" +
          (normalizedActorRole || "INCONNU") +
          ") n'est pas autorisé à rejeter des transferts internes."
      );
      return;
    }
    if (!rejectionReason || rejectionReason.trim().length < 5) {
      setErrorMessage("Le motif de refus doit comporter au moins 5 caractères.");
      return;
    }

    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      const idempotencyKey = `idemp_rej_${transfer.id}_${Date.now()}`;
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/reject`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            rejectionReason: rejectionReason.trim(),
            idempotencyKey
          })
        }
      );

      setRejectingTransferId(null);
      setRejectionReason("");
      onTransferUpdated();
    } catch (err: any) {
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors du rejet du transfert."));
    } finally {
      setProcessingId(null);
    }
  };

  const handleConfirmReceipt = async (transfer: InternalTransfer) => {
    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      const idempotencyKey = `idemp_rcpt_ok_${transfer.id}_${Date.now()}`;
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/confirm-receipt`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            notes: "Réception physique confirmée en caisse",
            idempotencyKey
          })
        }
      );

      onTransferUpdated();
    } catch (err: any) {
      setErrorMessage(
        formatApiErrorMessage(err, "Erreur lors de la confirmation de réception physique.")
      );
    } finally {
      setProcessingId(null);
    }
  };

  const handleSubmitReceiptRefusal = async (transfer: InternalTransfer) => {
    if (!receiptRefusalReason || receiptRefusalReason.trim().length < 5) {
      setErrorMessage("Le motif de refus de réception doit comporter au moins 5 caractères.");
      return;
    }

    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      const idempotencyKey = `idemp_rcpt_ref_${transfer.id}_${Date.now()}`;
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/refuse-receipt`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            reason: receiptRefusalReason.trim(),
            idempotencyKey
          })
        }
      );

      setRefusingReceiptId(null);
      setReceiptRefusalReason("");
      onTransferUpdated();
    } catch (err: any) {
      setErrorMessage(
        formatApiErrorMessage(err, "Erreur lors du signalement du refus de réception.")
      );
    } finally {
      setProcessingId(null);
    }
  };

  const handleResolveRefusal = async (transfer: InternalTransfer) => {
    if (!canApproveTransfers) {
      setErrorMessage(
        "Accès refusé : seul un superviseur autorisé (Manager / Owner / Admin) peut résoudre un refus de réception."
      );
      return;
    }
    if (!resolutionNotes || resolutionNotes.trim().length < 5) {
      setErrorMessage("Des notes de résolution d'au moins 5 caractères sont obligatoires.");
      return;
    }

    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/resolve-refusal`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            resolutionAction,
            resolutionNotes: resolutionNotes.trim(),
            resolutionReference: resolutionReference.trim() || undefined
          })
        }
      );

      setResolvingRefusalId(null);
      setResolutionNotes("");
      setResolutionReference("");
      onTransferUpdated();
    } catch (err: any) {
      setErrorMessage(
        formatApiErrorMessage(err, "Erreur lors de la résolution du refus de réception.")
      );
    } finally {
      setProcessingId(null);
    }
  };

  const hasAnyActionItem =
    pendingTransfers.length > 0 ||
    pendingReceiptTransfers.length > 0 ||
    refusedReceiptTransfers.length > 0;

  if (!hasAnyActionItem) {
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 text-center">
        <div className="inline-flex p-3 bg-slate-800 text-slate-400 rounded-full mb-2">
          <Clock className="w-5 h-5" />
        </div>
        <p className="text-xs font-medium text-slate-300">
          Aucun transfert en attente d'approbation ou de réception
        </p>
        <p className="text-[11px] text-slate-500 mt-1">
          Tous les mouvements de fonds ont été traités.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {errorMessage && (
        <div className="p-2.5 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-xs flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* 1. MAKER-CHECKER APPROVAL QUEUE */}
      {pendingTransfers.length > 0 && (
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between pb-2 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <UserCheck className="w-4 h-4 text-amber-400" />
              <h3 className="text-xs font-bold text-slate-200 uppercase tracking-wider">
                File d'Approbation Maker-Checker ({pendingTransfers.length})
              </h3>
            </div>
            <span className="text-[10px] bg-amber-500/10 text-amber-400 border border-amber-500/20 px-2 py-0.5 rounded-full font-medium">
              Approbation Requise
            </span>
          </div>

          <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
            {pendingTransfers.map((transfer) => {
              const isSelfInitiated = transfer.initiator_id === currentUser.id;

              return (
                <div
                  key={transfer.id}
                  className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-semibold text-white">
                        {transfer.source_name} ➔ {transfer.destination_name}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        {transfer.description} • Initié par{" "}
                        <span className="text-slate-200 font-medium">
                          {transfer.initiator_name}
                        </span>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div className="font-mono font-bold text-amber-400 text-sm">
                        {(transfer.amount_cents / 100).toLocaleString()} {transfer.currency}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {new Date(transfer.created_at).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit"
                        })}
                      </div>
                    </div>
                  </div>

                  {isSelfInitiated ? (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-slate-400 flex items-center justify-between gap-2">
                      <span>
                        🔒 Maker-Checker : Vous ne pouvez pas approuver votre propre virement
                      </span>
                      <span className="text-[10px] text-slate-500 font-mono shrink-0">
                        En attente Approbateur
                      </span>
                    </div>
                  ) : !canApproveTransfers ? (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-amber-300 flex items-center justify-between gap-2">
                      <span>
                        {normalizedActorRole === "MASTER_HEAD_TELLER" ||
                        normalizedActorRole === "HEAD_TELLER"
                          ? `👁️ Supervision uniquement — ${normalizedActorRole} ne peut pas approuver ni rejeter de transferts internes`
                          : "🔒 Rôle non autorisé à approuver ou rejeter les transferts internes"}
                      </span>
                      <span className="text-[10px] text-slate-400 font-mono shrink-0">
                        Approbation Manager / Owner / Admin
                      </span>
                    </div>
                  ) : (
                    <div className="pt-2 border-t border-slate-900 flex items-center justify-end gap-2">
                      {rejectingTransferId === transfer.id ? (
                        <div className="w-full flex items-center gap-2">
                          <input
                            type="text"
                            value={rejectionReason}
                            onChange={(e) => setRejectionReason(e.target.value)}
                            placeholder="Motif de refus obligatoire (min. 5 car.)..."
                            className="flex-1 bg-slate-900 border border-red-500/30 rounded-md px-2 py-1 text-xs text-white focus:outline-hidden"
                          />
                          <button
                            type="button"
                            onClick={() => handleConfirmReject(transfer)}
                            disabled={processingId === transfer.id}
                            className="px-2.5 py-1 bg-red-600 hover:bg-red-500 text-white rounded-md font-medium text-xs transition"
                          >
                            Confirmer Refus
                          </button>
                          <button
                            type="button"
                            onClick={() => setRejectingTransferId(null)}
                            className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-xs transition"
                          >
                            Annuler
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => setRejectingTransferId(transfer.id)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-red-500/20 text-slate-300 hover:text-red-300 rounded-md font-medium transition flex items-center gap-1.5"
                          >
                            <X className="w-3.5 h-3.5" />
                            <span>Rejeter</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleApprove(transfer)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md font-medium transition flex items-center gap-1.5 shadow-md shadow-emerald-600/20"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>Approuver & Exécuter</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 2. SAFE -> TILL PHYSICAL RECEIPT CONFIRMATION QUEUE */}
      {pendingReceiptTransfers.length > 0 && (
        <div className="bg-slate-900 border border-cyan-500/30 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between pb-2 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <PackageCheck className="w-4 h-4 text-cyan-400" />
              <h3 className="text-xs font-bold text-slate-200 uppercase tracking-wider">
                Réceptions Physiques à Confirmer ({pendingReceiptTransfers.length})
              </h3>
            </div>
            <span className="text-[10px] bg-cyan-500/10 text-cyan-300 border border-cyan-500/20 px-2 py-0.5 rounded-full font-medium">
              Coffre ➔ Caisse
            </span>
          </div>

          <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
            {pendingReceiptTransfers.map((transfer) => {
              const isDestinationTeller = assignedTillSet.has(transfer.destination_id);

              return (
                <div
                  key={transfer.id}
                  className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-semibold text-white">
                        {transfer.source_name} ➔ {transfer.destination_name}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        Approuvé par{" "}
                        <span className="text-slate-200 font-medium">
                          {transfer.approver_name || transfer.executed_by_name || "Superviseur"}
                        </span>{" "}
                        • Comptabilité :{" "}
                        <span className="text-emerald-400 font-mono">EXECUTED</span>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div className="font-mono font-bold text-cyan-300 text-sm">
                        {(transfer.amount_cents / 100).toLocaleString()} {transfer.currency}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {new Date(transfer.executed_at || transfer.created_at).toLocaleTimeString(
                          [],
                          { hour: "2-digit", minute: "2-digit" }
                        )}
                      </div>
                    </div>
                  </div>

                  {isDestinationTeller ? (
                    <div className="pt-2 border-t border-slate-900 space-y-2">
                      {refusingReceiptId === transfer.id ? (
                        <div className="space-y-2">
                          <input
                            type="text"
                            value={receiptRefusalReason}
                            onChange={(e) => setReceiptRefusalReason(e.target.value)}
                            placeholder="Motif obligatoire (ex. espèces non reçues, montant différent)..."
                            className="w-full bg-slate-900 border border-rose-500/40 rounded-md px-2 py-1.5 text-xs text-white focus:outline-hidden"
                          />
                          <p className="text-[10px] text-slate-400">
                            Le signalement de refus journalise un incident pour votre superviseur sans annuler l'écriture comptable.
                          </p>
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setRefusingReceiptId(null);
                                setReceiptRefusalReason("");
                              }}
                              className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-xs transition"
                            >
                              Annuler
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSubmitReceiptRefusal(transfer)}
                              disabled={processingId === transfer.id}
                              className="px-3 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded-md font-medium text-xs transition"
                            >
                              Signaler le Refus
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setRefusingReceiptId(transfer.id)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-rose-500/20 text-slate-300 hover:text-rose-300 rounded-md font-medium transition flex items-center gap-1.5"
                          >
                            <AlertOctagon className="w-3.5 h-3.5" />
                            <span>Signaler Refus</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleConfirmReceipt(transfer)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 text-white rounded-md font-medium transition flex items-center gap-1.5 shadow-md shadow-cyan-600/20"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Confirmer Réception</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-cyan-300 flex items-center justify-between gap-2">
                      <span>
                        En attente de confirmation physique par le caissier destinataire
                      </span>
                      <span className="text-[10px] text-slate-400 font-mono shrink-0">
                        PENDING_RECEIPT
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 3. REFUSED RECEIPTS REQUIRING SUPERVISOR RESOLUTION */}
      {refusedReceiptTransfers.length > 0 && (
        <div className="bg-slate-900 border border-rose-500/30 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between pb-2 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <AlertOctagon className="w-4 h-4 text-rose-400" />
              <h3 className="text-xs font-bold text-rose-200 uppercase tracking-wider">
                Incidents de Réception à Résoudre ({refusedReceiptTransfers.length})
              </h3>
            </div>
            <span className="text-[10px] bg-rose-500/10 text-rose-300 border border-rose-500/20 px-2 py-0.5 rounded-full font-medium">
              Clôture Bloquée
            </span>
          </div>

          <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
            {refusedReceiptTransfers.map((transfer) => (
              <div
                key={transfer.id}
                className="bg-slate-950 border border-rose-500/20 rounded-lg p-3 space-y-2 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-white">
                      {transfer.source_name} ➔ {transfer.destination_name}
                    </div>
                    <div className="text-[11px] text-rose-300 mt-0.5">
                      Refusé par{" "}
                      <span className="font-semibold">
                        {transfer.receipt_refused_by_name || "Caissier destinataire"}
                      </span>{" "}
                      : « {transfer.receipt_refusal_reason || "Motif consigné"} »
                    </div>
                    <div className="text-[10px] text-slate-400 mt-0.5">
                      Statut comptable conservé : EXECUTED • Résolution superviseur requise avant clôture.
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-mono font-bold text-rose-400 text-sm">
                      {(transfer.amount_cents / 100).toLocaleString()} {transfer.currency}
                    </div>
                  </div>
                </div>

                {canApproveTransfers ? (
                  <div className="pt-2 border-t border-slate-900 space-y-2">
                    {resolvingRefusalId === transfer.id ? (
                      <div className="space-y-2">
                        <select
                          value={resolutionAction}
                          onChange={(e) =>
                            setResolutionAction(
                              e.target.value as
                                | "REVERSAL_TRANSFER_CREATED"
                                | "RECONCILED_WITH_SUPERVISOR"
                            )
                          }
                          className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-white"
                        >
                          <option value="RECONCILED_WITH_SUPERVISOR">
                            Réconcilié physiquement avec le superviseur
                          </option>
                          <option value="REVERSAL_TRANSFER_CREATED">
                            Transfert de retour / correction comptable initié
                          </option>
                        </select>
                        <input
                          type="text"
                          value={resolutionNotes}
                          onChange={(e) => setResolutionNotes(e.target.value)}
                          placeholder="Notes de résolution obligatoires (min. 5 car.)..."
                          className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-white"
                        />
                        <input
                          type="text"
                          value={resolutionReference}
                          onChange={(e) => setResolutionReference(e.target.value)}
                          placeholder="Référence transfert retour / PV (optionnel)"
                          className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-white"
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setResolvingRefusalId(null);
                              setResolutionNotes("");
                              setResolutionReference("");
                            }}
                            className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-xs transition"
                          >
                            Annuler
                          </button>
                          <button
                            type="button"
                            onClick={() => handleResolveRefusal(transfer)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md font-medium text-xs transition"
                          >
                            Clôturer l'Incident
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => setResolvingRefusalId(transfer.id)}
                          disabled={processingId === transfer.id}
                          className="px-3 py-1.5 bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/30 text-rose-200 rounded-md font-medium text-xs transition"
                        >
                          Résoudre l'incident (Superviseur)
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-rose-300">
                    Incident transmis — En attente de résolution par un Manager / Owner avant clôture de la caisse.
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

