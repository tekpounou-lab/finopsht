import React, { useEffect, useMemo, useRef, useState } from "react";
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
  linkedEmployeeIds?: string[] | Set<string>;
  managedSafeIds?: string[] | Set<string>;
  authorizedBranchIds?: string[] | Set<string>;
  onTransferUpdated: () => void;
}

export type TransferApprovalBlockReason =
  | "MAKER_CHECKER"
  | "FORBIDDEN_ROLE"
  | "BRANCH_SCOPE"
  | "OWNER_SAFE_POLICY";

export type IncomingTransferDecisionBlockReason =
  | "SELF_INITIATOR"
  | "FORBIDDEN_ROLE"
  | "BRANCH_SCOPE"
  | "NOT_DESTINATION_RECEIVER";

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
  const normalizedActorRole = normalizePermissionAlias(actorRole);
  const canonicalPermissionRole = normalizePermissionAlias(PermissionService.getRole());
  const permissionRoleReady =
    Boolean(canonicalPermissionRole) && canonicalPermissionRole !== "UNASSIGNED";

  // Keep PermissionService authoritative once hydrated, while allowing canonical
  // approver roles during pre-hydration (null / "UNASSIGNED") so OWNER/MANAGER are never locked out.
  // If PermissionService is hydrated with ANY non-approver role (e.g. HEAD_TELLER, AUDITOR) or lacks
  // transfer.approve (e.g. expired subscription), fail closed immediately.
  // Backend always re-verifies RBAC, branch scope & Maker-Checker authoritatively.
  const permissionServiceAllows = !permissionRoleReady
    ? true
    : PermissionService.can("transfer.approve") &&
      (canonicalPermissionRole === normalizedActorRole ||
        canonicalPermissionRole === "SUPER_ADMIN" ||
        canApproveInternalTransferRole(canonicalPermissionRole));

  const canApproveTransfers =
    canApproveInternalTransferRole(normalizedActorRole) && permissionServiceAllows;

  return { normalizedActorRole, canApproveTransfers };
}

/**
 * Pure per-transfer UI authorization check mirroring ServerInternalTransferEngine
 * (Maker-Checker, RBAC, MANAGER branch scope, and Owner SAFE->SAFE cross-approval).
 * Prevents displaying actionable buttons that the backend would reject.
 */
export function canActorApproveTransferInScope(params: {
  transfer: InternalTransfer;
  actorId: string;
  actorRole: unknown;
  actorBranchId?: string | null;
}): {
  allowed: boolean;
  reason?: TransferApprovalBlockReason;
  normalizedActorRole: string;
} {
  const { normalizedActorRole, canApproveTransfers } = resolveApprovalQueueAuthorization(
    params.actorRole
  );
  const cleanActorId = String(params.actorId || "").trim();

  if (cleanActorId && params.transfer.initiator_id === cleanActorId) {
    return { allowed: false, reason: "MAKER_CHECKER", normalizedActorRole };
  }

  if (!canApproveTransfers) {
    return { allowed: false, reason: "FORBIDDEN_ROLE", normalizedActorRole };
  }

  if (normalizedActorRole === "MANAGER") {
    const approverBranch = String(params.actorBranchId || "").trim();
    const transferBranch = String(
      params.transfer.branch_id || (params.transfer as any).branchId || ""
    ).trim();
    if (!approverBranch || (transferBranch && approverBranch !== transferBranch)) {
      return { allowed: false, reason: "BRANCH_SCOPE", normalizedActorRole };
    }
  }

  if (
    params.transfer.source_type === "SAFE" &&
    params.transfer.destination_type === "SAFE" &&
    normalizePermissionAlias(params.transfer.initiator_role) === "OWNER" &&
    !["OWNER", "SUPER_ADMIN"].includes(normalizedActorRole)
  ) {
    return { allowed: false, reason: "OWNER_SAFE_POLICY", normalizedActorRole };
  }

  return { allowed: true, normalizedActorRole };
}

const TELLER_ROLES_UI = new Set<string>([
  "JUNIOR_TELLER",
  "SENIOR_TELLER",
  "TELLER",
  "HEAD_TELLER",
  "MASTER_HEAD_TELLER"
]);

/**
 * Pure per-transfer Gate 23 / TILL-04C authorization check mirroring
 * ServerInternalTransferEngine.verifyDestinationReceiverAuthorization.
 * - Anti-self-acceptance / anti-self-rejection strictly enforced (even for OWNER).
 * - TILL destination: ONLY genuinely assigned actor (UID or linked employee.id / firebase_uid).
 *   HEAD_TELLER and MASTER_HEAD_TELLER allowed ONLY when personally assigned (in branch / allowlist).
 *   NO supervisor fallback on unassigned TILL (OWNER / MANAGER / ADMIN / SUPER_ADMIN denied).
 * - SAFE destination: assigned manager_id or OWNER/ADMIN/SUPER_ADMIN (ALL teller roles forbidden).
 */
export function canActorDecideIncomingTransferInScope(params: {
  transfer: InternalTransfer;
  actorId: string;
  actorRole: unknown;
  actorBranchId?: string | null;
  assignedTillIds?: string[] | Set<string>;
  linkedEmployeeIds?: string[] | Set<string>;
  managedSafeIds?: string[] | Set<string>;
  authorizedBranchIds?: string[] | Set<string>;
}): {
  allowed: boolean;
  reason?: IncomingTransferDecisionBlockReason;
  normalizedActorRole: string;
} {
  const normalizedActorRole = normalizePermissionAlias(params.actorRole);
  const cleanActorId = String(params.actorId || "").trim();
  const destType = String(params.transfer.destination_type || "").trim().toUpperCase();
  const assignedSet =
    params.assignedTillIds instanceof Set
      ? params.assignedTillIds
      : new Set<string>(params.assignedTillIds || []);
  const linkedSet =
    params.linkedEmployeeIds instanceof Set
      ? params.linkedEmployeeIds
      : new Set<string>(params.linkedEmployeeIds || []);
  if (cleanActorId) linkedSet.add(cleanActorId);
  const managedSet =
    params.managedSafeIds instanceof Set
      ? params.managedSafeIds
      : new Set<string>(params.managedSafeIds || []);
  const allowSet =
    params.authorizedBranchIds instanceof Set
      ? params.authorizedBranchIds
      : new Set<string>(params.authorizedBranchIds || []);

  if (cleanActorId && params.transfer.initiator_id === cleanActorId) {
    return { allowed: false, reason: "SELF_INITIATOR", normalizedActorRole };
  }

  if (
    !normalizedActorRole ||
    normalizedActorRole === "AUDITOR" ||
    normalizedActorRole === "UNASSIGNED"
  ) {
    return { allowed: false, reason: "FORBIDDEN_ROLE", normalizedActorRole };
  }

  if (destType === "TILL") {
    if (normalizedActorRole === "MASTER_HEAD_TELLER") {
      const trfBranch = String(
        params.transfer.destination_branch_id || params.transfer.branch_id || ""
      ).trim();
      if (allowSet.size === 0 || (trfBranch && !allowSet.has(trfBranch))) {
        return { allowed: false, reason: "BRANCH_SCOPE", normalizedActorRole };
      }
    } else if (normalizedActorRole === "HEAD_TELLER") {
      const actorBranch = String(params.actorBranchId || "").trim();
      const trfBranch = String(
        params.transfer.destination_branch_id || params.transfer.branch_id || ""
      ).trim();
      if (!actorBranch || (trfBranch && actorBranch !== trfBranch)) {
        return { allowed: false, reason: "BRANCH_SCOPE", normalizedActorRole };
      }
    }

    const ownerId = String(params.transfer.destination_owner_id || "").trim();
    if (assignedSet.has(params.transfer.destination_id) || (ownerId && linkedSet.has(ownerId))) {
      return { allowed: true, normalizedActorRole };
    }
    return { allowed: false, reason: "NOT_DESTINATION_RECEIVER", normalizedActorRole };
  }

  if (destType === "SAFE") {
    if (TELLER_ROLES_UI.has(normalizedActorRole)) {
      return { allowed: false, reason: "FORBIDDEN_ROLE", normalizedActorRole };
    }
    if (normalizedActorRole === "MANAGER") {
      const actorBranch = String(params.actorBranchId || "").trim();
      const trfBranch = String(
        params.transfer.branch_id || (params.transfer as any).branchId || ""
      ).trim();
      if (trfBranch && actorBranch && actorBranch !== trfBranch) {
        return { allowed: false, reason: "BRANCH_SCOPE", normalizedActorRole };
      }
    }
    if (
      managedSet.has(params.transfer.destination_id) ||
      (cleanActorId &&
        params.transfer.destination_owner_id &&
        params.transfer.destination_owner_id === cleanActorId)
    ) {
      return { allowed: true, normalizedActorRole };
    }
    if (["OWNER", "ADMIN", "SUPER_ADMIN"].includes(normalizedActorRole)) {
      return { allowed: true, normalizedActorRole };
    }
    return { allowed: false, reason: "NOT_DESTINATION_RECEIVER", normalizedActorRole };
  }

  return { allowed: false, reason: "NOT_DESTINATION_RECEIVER", normalizedActorRole };
}

/**
 * Pure per-transfer GATE TILL-04C cancellation authorization check mirroring
 * ServerInternalTransferEngine.cancelTransfer (UI guard only; backend is authoritative).
 */
export function canActorCancelTransferInScope(params: {
  transfer: InternalTransfer;
  actorId: string;
  actorRole: unknown;
  actorBranchId?: string | null;
  authorizedBranchIds?: string[] | Set<string>;
}): boolean {
  const tr = params.transfer;
  if (tr.status !== "PENDING_RECEIPT" && tr.status !== "PENDING_APPROVAL") {
    return false;
  }
  if (tr.closure_session_id && String(tr.closure_session_id).trim()) {
    return false;
  }
  const cleanActorId = String(params.actorId || "").trim();
  if (cleanActorId && tr.initiator_id === cleanActorId) {
    return true;
  }
  const role = normalizePermissionAlias(params.actorRole);
  if (["OWNER", "ADMIN", "SUPER_ADMIN"].includes(role)) {
    return true;
  }
  const trBranches = [
    tr.branch_id || (tr as any).branchId || "",
    tr.source_branch_id || (tr as any).sourceBranchId || "",
    tr.destination_branch_id || (tr as any).destinationBranchId || ""
  ]
    .map((b) => String(b).trim())
    .filter(Boolean);

  if (role === "MANAGER" || role === "HEAD_TELLER") {
    const actorBranch = String(params.actorBranchId || "").trim();
    return Boolean(actorBranch && trBranches.includes(actorBranch));
  }
  if (role === "MASTER_HEAD_TELLER") {
    const allowSet =
      params.authorizedBranchIds instanceof Set
        ? params.authorizedBranchIds
        : new Set<string>(params.authorizedBranchIds || []);
    return allowSet.size > 0 && trBranches.some((b) => allowSet.has(b));
  }
  return false;
}

function formatTransferRouteBadge(transfer: InternalTransfer): string {
  const mapLabel = (type?: string) => {
    const t = String(type || "").toUpperCase();
    if (t === "SAFE") return "Coffre";
    if (t === "TILL") return "Caisse";
    if (t === "BANK") return "Banque";
    if (t === "EQUITY_INJECTION" || t === "OWNER_INJECTION") return "Apport";
    return t || "Source";
  };
  return `${mapLabel(transfer.source_type)} ➔ ${mapLabel(transfer.destination_type)}`;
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
      return "Séparation des tâches (Maker-Checker) : vous ne pouvez pas approuver ou rejeter votre propre virement.";
    }
    if (code === "BRANCH_ISOLATION_VIOLATION" || code === "MISSING_BRANCH_SCOPE") {
      return (
        rawMessage ||
        "Accès refusé : un Manager ne peut autoriser que les transferts de sa succursale."
      );
    }
    if (code === "NOT_DESTINATION_TELLER" || code === "NOT_DESTINATION_RECEIVER") {
      return (
        rawMessage ||
        "Accès refusé : seul le responsable autorisé de la destination peut accepter ou rejeter ce transfert."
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
  linkedEmployeeIds,
  managedSafeIds,
  authorizedBranchIds,
  onTransferUpdated
}) => {
  // Subscribe to PermissionService hydration so buttons appear immediately when role hydrates
  const [, setPermissionVersion] = useState(0);
  useEffect(() => {
    return PermissionService.subscribe(() => {
      setPermissionVersion((v) => v + 1);
    });
  }, []);

  const incomingAcceptanceTransfers = useMemo(
    () => transfers.filter((t) => t.status === "PENDING_RECEIPT"),
    [transfers]
  );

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

  const managedSafeSet = useMemo(() => {
    if (!managedSafeIds) return new Set<string>();
    return managedSafeIds instanceof Set ? managedSafeIds : new Set<string>(managedSafeIds);
  }, [managedSafeIds]);

  const linkedEmployeeSet = useMemo(() => {
    if (!linkedEmployeeIds) return new Set<string>();
    return linkedEmployeeIds instanceof Set ? linkedEmployeeIds : new Set<string>(linkedEmployeeIds);
  }, [linkedEmployeeIds]);

  const authorizedBranchSet = useMemo(() => {
    if (!authorizedBranchIds) return new Set<string>();
    return authorizedBranchIds instanceof Set ? authorizedBranchIds : new Set<string>(authorizedBranchIds);
  }, [authorizedBranchIds]);

  const [cancellingTransferId, setCancellingTransferId] = useState<string | null>(null);
  const [cancellationReason, setCancellationReason] = useState<string>("");

  const [rejectingIncomingId, setRejectingIncomingId] = useState<string | null>(null);
  const [incomingRejectionReason, setIncomingRejectionReason] = useState<string>("");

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
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Synchronous double-click lock + stable per-action attempt idempotency key
  const inFlightIdsRef = useRef<Set<string>>(new Set());
  const attemptKeysRef = useRef<Map<string, string>>(new Map());

  const actorBranchId = String(
    currentUser?.branch_id || (currentUser as any)?.branchId || ""
  ).trim();

  const { normalizedActorRole, canApproveTransfers } = resolveApprovalQueueAuthorization(
    currentUser?.role
  );

  const acquireInFlightAttempt = (
    actionPrefix: string,
    transferId: string
  ): { attemptMapKey: string; idempotencyKey: string } | null => {
    if (inFlightIdsRef.current.has(transferId)) {
      return null;
    }
    inFlightIdsRef.current.add(transferId);
    const attemptMapKey = `${actionPrefix}:${transferId}`;
    let idempotencyKey = attemptKeysRef.current.get(attemptMapKey);
    if (!idempotencyKey) {
      idempotencyKey = `idemp_${actionPrefix}_${transferId}_${Date.now()}_${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      attemptKeysRef.current.set(attemptMapKey, idempotencyKey);
    }
    return { attemptMapKey, idempotencyKey };
  };

  const releaseInFlightAttempt = (
    transferId: string,
    attemptMapKey: string,
    clearKey: boolean
  ) => {
    inFlightIdsRef.current.delete(transferId);
    if (clearKey) {
      attemptKeysRef.current.delete(attemptMapKey);
    }
  };

  const handleAcceptIncoming = async (transfer: InternalTransfer) => {
    const scopeCheck = canActorDecideIncomingTransferInScope({
      transfer,
      actorId: currentUser.id,
      actorRole: currentUser?.role,
      actorBranchId,
      assignedTillIds: assignedTillSet,
      linkedEmployeeIds: linkedEmployeeSet,
      managedSafeIds: managedSafeSet,
      authorizedBranchIds: authorizedBranchSet
    });
    if (!scopeCheck.allowed) {
      setErrorMessage(
        scopeCheck.reason === "SELF_INITIATOR"
          ? "Séparation des tâches : vous ne pouvez pas accepter votre propre transfert."
          : "Accès refusé : seul le responsable autorisé de la destination peut accepter ce transfert."
      );
      return;
    }

    const attempt = acquireInFlightAttempt("acc_inc", transfer.id);
    if (!attempt) return;

    let shouldClearKey = false;
    setProcessingId(transfer.id);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/accept`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            notes: "Accepté par le responsable autorisé de la destination",
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );

      shouldClearKey = true;
      setSuccessMessage(
        `Transfert ${transfer.reference || transfer.id} accepté : ${(transfer.amount_cents / 100).toLocaleString()} ${transfer.currency} crédités sur ${transfer.destination_name}.`
      );
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        shouldClearKey = true;
      }
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors de l'acceptation du transfert entrant."));
    } finally {
      releaseInFlightAttempt(transfer.id, attempt.attemptMapKey, shouldClearKey);
      setProcessingId(null);
    }
  };

  const handleConfirmRejectIncoming = async (transfer: InternalTransfer) => {
    const scopeCheck = canActorDecideIncomingTransferInScope({
      transfer,
      actorId: currentUser.id,
      actorRole: currentUser?.role,
      actorBranchId,
      assignedTillIds: assignedTillSet,
      linkedEmployeeIds: linkedEmployeeSet,
      managedSafeIds: managedSafeSet,
      authorizedBranchIds: authorizedBranchSet
    });
    if (!scopeCheck.allowed) {
      setErrorMessage(
        scopeCheck.reason === "SELF_INITIATOR"
          ? "Séparation des tâches : vous ne pouvez pas rejeter votre propre transfert."
          : "Accès refusé : seul le responsable autorisé de la destination peut rejeter ce transfert."
      );
      return;
    }
    if (!incomingRejectionReason || incomingRejectionReason.trim().length < 5) {
      setErrorMessage("Le motif de rejet doit comporter au moins 5 caractères.");
      return;
    }

    const attempt = acquireInFlightAttempt("rej_inc", transfer.id);
    if (!attempt) return;

    let shouldClearKey = false;
    setProcessingId(transfer.id);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/reject-incoming`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            rejectionReason: incomingRejectionReason.trim(),
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );

      shouldClearKey = true;
      setRejectingIncomingId(null);
      setIncomingRejectionReason("");
      setSuccessMessage(
        `Transfert ${transfer.reference || transfer.id} rejeté : aucune écriture comptable et solde de ${transfer.destination_name} inchangé.`
      );
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        shouldClearKey = true;
      }
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors du rejet du transfert entrant."));
    } finally {
      releaseInFlightAttempt(transfer.id, attempt.attemptMapKey, shouldClearKey);
      setProcessingId(null);
    }
  };

  const handleConfirmCancelTransfer = async (transfer: InternalTransfer) => {
    if (
      !canActorCancelTransferInScope({
        transfer,
        actorId: currentUser.id,
        actorRole: currentUser?.role,
        actorBranchId,
        authorizedBranchIds: authorizedBranchSet
      })
    ) {
      setErrorMessage("Accès refusé : vous n'êtes pas autorisé à annuler ce transfert.");
      return;
    }
    if (!cancellationReason || cancellationReason.trim().length < 5) {
      setErrorMessage("Le motif d'annulation doit comporter au moins 5 caractères.");
      return;
    }

    const attempt = acquireInFlightAttempt("cancel_trf", transfer.id);
    if (!attempt) return;

    let shouldClearKey = false;
    setProcessingId(transfer.id);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/cancel`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            cancellationReason: cancellationReason.trim(),
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );

      shouldClearKey = true;
      setCancellingTransferId(null);
      setCancellationReason("");
      setSuccessMessage(
        `Transfert ${transfer.reference || transfer.id} annulé : la réservation source a été libérée sans écriture comptable.`
      );
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        shouldClearKey = true;
      }
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors de l'annulation du transfert."));
    } finally {
      releaseInFlightAttempt(transfer.id, attempt.attemptMapKey, shouldClearKey);
      setProcessingId(null);
    }
  };

  const handleApprove = async (transfer: InternalTransfer) => {
    const scopeCheck = canActorApproveTransferInScope({
      transfer,
      actorId: currentUser.id,
      actorRole: currentUser?.role,
      actorBranchId
    });
    if (!scopeCheck.allowed) {
      if (scopeCheck.reason === "MAKER_CHECKER") {
        setErrorMessage(
          "Séparation des tâches (Maker-Checker) : vous ne pouvez pas approuver votre propre transfert."
        );
      } else if (scopeCheck.reason === "BRANCH_SCOPE") {
        setErrorMessage(
          "Accès refusé : un Manager ne peut autoriser que les transferts de sa succursale."
        );
      } else {
        setErrorMessage(
          "Accès refusé : votre rôle (" +
            (normalizedActorRole || "INCONNU") +
            ") n'est pas autorisé à accepter des transferts internes."
        );
      }
      return;
    }

    const attempt = acquireInFlightAttempt("app", transfer.id);
    if (!attempt) return;

    let shouldClearKey = false;
    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/approve`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            approvalNotes: "Accepté et exécuté depuis la console de trésorerie",
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );

      shouldClearKey = true;
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        shouldClearKey = true;
      }
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors de l'acceptation du transfert."));
    } finally {
      releaseInFlightAttempt(transfer.id, attempt.attemptMapKey, shouldClearKey);
      setProcessingId(null);
    }
  };

  const handleConfirmReject = async (transfer: InternalTransfer) => {
    const scopeCheck = canActorApproveTransferInScope({
      transfer,
      actorId: currentUser.id,
      actorRole: currentUser?.role,
      actorBranchId
    });
    if (!scopeCheck.allowed) {
      setErrorMessage(
        scopeCheck.reason === "BRANCH_SCOPE"
          ? "Accès refusé : un Manager ne peut rejeter que les transferts de sa succursale."
          : "Accès refusé : votre rôle (" +
              (normalizedActorRole || "INCONNU") +
              ") n'est pas autorisé à rejeter des transferts internes."
      );
      return;
    }
    if (!rejectionReason || rejectionReason.trim().length < 5) {
      setErrorMessage("Le motif de rejet doit comporter au moins 5 caractères.");
      return;
    }

    const attempt = acquireInFlightAttempt("rej", transfer.id);
    if (!attempt) return;

    let shouldClearKey = false;
    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/reject`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            rejectionReason: rejectionReason.trim(),
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );

      shouldClearKey = true;
      setRejectingTransferId(null);
      setRejectionReason("");
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        shouldClearKey = true;
      }
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors du rejet du transfert."));
    } finally {
      releaseInFlightAttempt(transfer.id, attempt.attemptMapKey, shouldClearKey);
      setProcessingId(null);
    }
  };

  const handleConfirmReceipt = async (transfer: InternalTransfer) => {
    const attempt = acquireInFlightAttempt("rcpt_ok", transfer.id);
    if (!attempt) return;

    let shouldClearKey = false;
    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/confirm-receipt`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            notes: "Réception physique confirmée en caisse",
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );

      shouldClearKey = true;
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        shouldClearKey = true;
      }
      setErrorMessage(
        formatApiErrorMessage(err, "Erreur lors de la confirmation de réception physique.")
      );
    } finally {
      releaseInFlightAttempt(transfer.id, attempt.attemptMapKey, shouldClearKey);
      setProcessingId(null);
    }
  };

  const handleSubmitReceiptRefusal = async (transfer: InternalTransfer) => {
    if (!receiptRefusalReason || receiptRefusalReason.trim().length < 5) {
      setErrorMessage("Le motif de refus physique doit comporter au moins 5 caractères.");
      return;
    }

    const attempt = acquireInFlightAttempt("rcpt_ref", transfer.id);
    if (!attempt) return;

    let shouldClearKey = false;
    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/refuse-receipt`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            reason: receiptRefusalReason.trim(),
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );

      shouldClearKey = true;
      setRefusingReceiptId(null);
      setReceiptRefusalReason("");
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        shouldClearKey = true;
      }
      setErrorMessage(
        formatApiErrorMessage(err, "Erreur lors du signalement du refus de réception.")
      );
    } finally {
      releaseInFlightAttempt(transfer.id, attempt.attemptMapKey, shouldClearKey);
      setProcessingId(null);
    }
  };

  const canSupervisorResolveInBranch = (transfer: InternalTransfer): boolean => {
    if (!canApproveTransfers) return false;
    if (normalizedActorRole !== "MANAGER") return true;
    const transferBranch = String(
      transfer.branch_id || (transfer as any).branchId || ""
    ).trim();
    return Boolean(actorBranchId) && (!transferBranch || transferBranch === actorBranchId);
  };

  const handleResolveRefusal = async (transfer: InternalTransfer) => {
    if (!canSupervisorResolveInBranch(transfer)) {
      setErrorMessage(
        "Accès refusé : seul un superviseur autorisé dans le périmètre (Manager de la succursale / Owner / Admin) peut résoudre un refus de réception."
      );
      return;
    }
    if (!resolutionNotes || resolutionNotes.trim().length < 5) {
      setErrorMessage("Des notes de résolution d'au moins 5 caractères sont obligatoires.");
      return;
    }

    const attempt = acquireInFlightAttempt("rcpt_res", transfer.id);
    if (!attempt) return;

    let shouldClearKey = false;
    setProcessingId(transfer.id);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/resolve-refusal`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            resolutionAction,
            resolutionNotes: resolutionNotes.trim(),
            resolutionReference: resolutionReference.trim() || undefined
          })
        }
      );

      shouldClearKey = true;
      setResolvingRefusalId(null);
      setResolutionNotes("");
      setResolutionReference("");
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) {
        shouldClearKey = true;
      }
      setErrorMessage(
        formatApiErrorMessage(err, "Erreur lors de la résolution du refus de réception.")
      );
    } finally {
      releaseInFlightAttempt(transfer.id, attempt.attemptMapKey, shouldClearKey);
      setProcessingId(null);
    }
  };

  const hasAnyActionItem =
    incomingAcceptanceTransfers.length > 0 ||
    pendingTransfers.length > 0 ||
    pendingReceiptTransfers.length > 0 ||
    refusedReceiptTransfers.length > 0;

  if (!hasAnyActionItem && !successMessage) {
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 text-center">
        <div className="inline-flex p-3 bg-slate-800 text-slate-400 rounded-full mb-2">
          <Clock className="w-5 h-5" />
        </div>
        <p className="text-xs font-medium text-slate-300">
          Aucun transfert en attente de réception ou d'autorisation
        </p>
        <p className="text-[11px] text-slate-500 mt-1">
          Tous les mouvements de fonds ont été traités.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {successMessage && (
        <div className="p-2.5 bg-emerald-500/10 border border-emerald-500/30 rounded-lg text-emerald-300 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{successMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessMessage(null)}
            className="text-emerald-300/70 hover:text-emerald-200 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {errorMessage && (
        <div className="p-2.5 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-xs flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* 0. GATE 23 — DEDICATED "TRANSFERTS À RECEVOIR" QUEUE (ALL 4 DIRECTIONS) */}
      {incomingAcceptanceTransfers.length > 0 && (
        <div
          data-testid="incoming-transfers-section"
          className="bg-slate-900 border border-emerald-500/30 rounded-xl p-4 space-y-3"
        >
          <div className="flex items-center justify-between pb-2 border-b border-slate-800 gap-2">
            <div className="flex items-center gap-2">
              <PackageCheck className="w-4 h-4 text-emerald-400" />
              <h3 className="text-xs font-bold text-slate-100 uppercase tracking-wider">
                Transferts à recevoir ({incomingAcceptanceTransfers.length})
              </h3>
            </div>
            <span className="text-[10px] bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 px-2 py-0.5 font-medium shrink-0">
              En attente de réception
            </span>
          </div>

          <div className="space-y-2.5 max-h-96 overflow-y-auto pr-1">
            {incomingAcceptanceTransfers.map((transfer) => {
              const scopeCheck = canActorDecideIncomingTransferInScope({
                transfer,
                actorId: currentUser.id,
                actorRole: currentUser?.role,
                actorBranchId,
                assignedTillIds: assignedTillSet,
                linkedEmployeeIds: linkedEmployeeSet,
                managedSafeIds: managedSafeSet,
                authorizedBranchIds: authorizedBranchSet
              });
              const canCancel = canActorCancelTransferInScope({
                transfer,
                actorId: currentUser.id,
                actorRole: currentUser?.role,
                actorBranchId,
                authorizedBranchIds: authorizedBranchSet
              });

              return (
                <div
                  key={transfer.id}
                  data-testid={`incoming-transfer-card-${transfer.id}`}
                  className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[10px] font-mono text-cyan-300 bg-cyan-500/10 border border-cyan-500/20 px-1.5 py-0.5">
                          {transfer.reference || transfer.id}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 bg-slate-800 text-slate-300 font-mono">
                          {formatTransferRouteBadge(transfer)}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 bg-amber-500/10 text-amber-300 border border-amber-500/20 font-medium">
                          En attente de réception
                        </span>
                      </div>
                      <div className="font-semibold text-white mt-1">
                        {transfer.source_name} ➔ {transfer.destination_name}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        Expéditeur :{" "}
                        <span className="text-slate-200 font-medium">
                          {transfer.initiator_name}
                        </span>
                        {transfer.description ? ` • Motif : ${transfer.description}` : ""}
                      </div>
                      <div className="text-[10px] text-emerald-300/90 mt-1">
                        La balance de {transfer.destination_name} reste inchangée jusqu'à votre acceptation explicite.
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div className="font-mono font-bold text-emerald-400 text-sm">
                        {(transfer.amount_cents / 100).toLocaleString()} {transfer.currency}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {new Date(transfer.created_at).toLocaleString([], {
                          day: "2-digit",
                          month: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit"
                        })}
                      </div>
                    </div>
                  </div>

                  {scopeCheck.allowed ? (
                    <div className="pt-2 border-t border-slate-900">
                      {rejectingIncomingId === transfer.id ? (
                        <div className="w-full space-y-2">
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={incomingRejectionReason}
                              onChange={(e) => setIncomingRejectionReason(e.target.value)}
                              placeholder="Motif de rejet obligatoire (min. 5 car.)..."
                              className="flex-1 bg-slate-900 border border-red-500/30 rounded-md px-2 py-1 text-xs text-white focus:outline-hidden"
                            />
                            <button
                              type="button"
                              onClick={() => handleConfirmRejectIncoming(transfer)}
                              disabled={processingId === transfer.id}
                              className="px-2.5 py-1 bg-red-600 hover:bg-red-500 text-white rounded-md font-medium text-xs transition disabled:opacity-50 cursor-pointer"
                            >
                              Confirmer le rejet
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRejectingIncomingId(null);
                                setIncomingRejectionReason("");
                              }}
                              className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-xs transition cursor-pointer"
                            >
                              Annuler
                            </button>
                          </div>
                          <p className="text-[10px] text-slate-400">
                            Le rejet libère les fonds réservés à la source sans créditer la destination ni créer d'écriture comptable.
                          </p>
                        </div>
                      ) : (
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setErrorMessage(null);
                              setRejectingIncomingId(transfer.id);
                            }}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-red-500/20 text-slate-200 hover:text-red-300 rounded-md font-medium transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                            <span>REJETER</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleAcceptIncoming(transfer)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md font-medium transition flex items-center gap-1.5 shadow-md shadow-emerald-600/20 disabled:opacity-50 cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>
                              {processingId === transfer.id ? "Traitement..." : "ACCEPTER"}
                            </span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-amber-300 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span>
                          {scopeCheck.reason === "SELF_INITIATOR"
                            ? "🔒 Vous êtes l'expéditeur : en attente de décision du responsable de destination"
                            : scopeCheck.reason === "FORBIDDEN_ROLE"
                            ? "👁️ Consultation uniquement — seul le responsable autorisé de la destination peut décider"
                            : `🔒 Réservé au responsable de ${transfer.destination_name}`}
                        </span>
                        <span className="text-[10px] text-slate-400 font-mono shrink-0">
                          PENDING_RECEIPT
                        </span>
                      </div>
                      {canCancel && (
                        cancellingTransferId === transfer.id ? (
                          <div className="flex items-center gap-2 pt-1 border-t border-slate-800">
                            <input
                              type="text"
                              value={cancellationReason}
                              onChange={(e) => setCancellationReason(e.target.value)}
                              placeholder="Motif d'annulation obligatoire (min. 5 car.)..."
                              className="flex-1 bg-slate-950 border border-amber-500/30 rounded-md px-2 py-1 text-xs text-white focus:outline-hidden"
                            />
                            <button
                              type="button"
                              onClick={() => handleConfirmCancelTransfer(transfer)}
                              disabled={processingId === transfer.id}
                              className="px-2.5 py-1 bg-amber-600 hover:bg-amber-500 text-white rounded-md font-medium text-xs transition disabled:opacity-50 cursor-pointer"
                            >
                              Confirmer
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setCancellingTransferId(null);
                                setCancellationReason("");
                              }}
                              className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-xs transition cursor-pointer"
                            >
                              Fermer
                            </button>
                          </div>
                        ) : (
                          <div className="flex justify-end pt-1 border-t border-slate-800">
                            <button
                              type="button"
                              onClick={() => {
                                setErrorMessage(null);
                                setCancellingTransferId(transfer.id);
                              }}
                              disabled={processingId === transfer.id}
                              className="px-2.5 py-1 bg-slate-800 hover:bg-amber-500/20 text-slate-200 hover:text-amber-300 rounded-md font-medium text-[11px] transition cursor-pointer disabled:opacity-50"
                            >
                              Annuler le transfert
                            </button>
                          </div>
                        )
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 1. ACCOUNTING AUTHORIZATION QUEUE (LEGACY MAKER-CHECKER) */}
      {pendingTransfers.length > 0 && (
        <div className="bg-slate-900 border border-amber-500/30 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between pb-2 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <UserCheck className="w-4 h-4 text-amber-400" />
              <h3 className="text-xs font-bold text-slate-200 uppercase tracking-wider">
                Autorisation Comptable des Transferts ({pendingTransfers.length})
              </h3>
            </div>
            <span className="text-[10px] bg-amber-500/10 text-amber-400 border border-amber-500/20 px-2 py-0.5 rounded-full font-medium">
              Étape 1 : Approbation
            </span>
          </div>

          <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
            {pendingTransfers.map((transfer) => {
              const scopeCheck = canActorApproveTransferInScope({
                transfer,
                actorId: currentUser.id,
                actorRole: currentUser?.role,
                actorBranchId
              });
              const isDestTill = transfer.destination_type === "TILL";

              return (
                <div
                  key={transfer.id}
                  className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-white">
                          {transfer.source_name} ➔ {transfer.destination_name}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono">
                          {formatTransferRouteBadge(transfer)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        {transfer.description} • Initié par{" "}
                        <span className="text-slate-200 font-medium">
                          {transfer.initiator_name}
                        </span>
                      </div>
                      {isDestTill && (
                        <div className="text-[10px] text-amber-300/90 mt-1">
                          Crédit de la caisse destinataire uniquement après acceptation comptable.
                        </div>
                      )}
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

                  {scopeCheck.reason === "MAKER_CHECKER" ? (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-slate-400 flex items-center justify-between gap-2">
                      <span>
                        🔒 Maker-Checker : Vous ne pouvez pas accepter ou rejeter votre propre virement
                      </span>
                      <span className="text-[10px] text-slate-500 font-mono shrink-0">
                        En attente Approbateur
                      </span>
                    </div>
                  ) : scopeCheck.reason === "BRANCH_SCOPE" ? (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-amber-300 flex items-center justify-between gap-2">
                      <span>
                        🔒 Hors périmètre succursale — autorisation réservée au Manager de cette succursale ou à un Owner/Admin
                      </span>
                      <span className="text-[10px] text-slate-400 font-mono shrink-0">
                        Périmètre Succursale
                      </span>
                    </div>
                  ) : scopeCheck.reason === "OWNER_SAFE_POLICY" ? (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-amber-300 flex items-center justify-between gap-2">
                      <span>
                        🔒 Transfert coffre-à-coffre initié par un Owner : validation réservée à un autre Owner
                      </span>
                      <span className="text-[10px] text-slate-400 font-mono shrink-0">
                        Owner Requis
                      </span>
                    </div>
                  ) : !scopeCheck.allowed ? (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-amber-300 flex items-center justify-between gap-2">
                      <span>
                        {normalizedActorRole === "MASTER_HEAD_TELLER" ||
                        normalizedActorRole === "HEAD_TELLER"
                          ? `👁️ Supervision uniquement — ${normalizedActorRole} ne peut pas accepter ni rejeter de transferts comptables`
                          : isDestTill && assignedTillSet.has(transfer.destination_id)
                          ? "⏳ Étape 1 : En attente d'approbation comptable (Manager/Owner) — vous pourrez confirmer ou refuser la réception physique dès validation"
                          : "🔒 Rôle non autorisé à accepter ou rejeter les transferts internes"}
                      </span>
                      <span className="text-[10px] text-slate-400 font-mono shrink-0">
                        Approbation Manager / Owner / Admin
                      </span>
                    </div>
                  ) : (
                    <div className="pt-2 border-t border-slate-900 flex items-center justify-end gap-2">
                      {rejectingTransferId === transfer.id ? (
                        <div className="w-full space-y-2">
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={rejectionReason}
                              onChange={(e) => setRejectionReason(e.target.value)}
                              placeholder="Motif de rejet obligatoire (min. 5 car.)..."
                              className="flex-1 bg-slate-900 border border-red-500/30 rounded-md px-2 py-1 text-xs text-white focus:outline-hidden"
                            />
                            <button
                              type="button"
                              onClick={() => handleConfirmReject(transfer)}
                              disabled={processingId === transfer.id}
                              className="px-2.5 py-1 bg-red-600 hover:bg-red-500 text-white rounded-md font-medium text-xs transition disabled:opacity-50"
                            >
                              Confirmer le rejet
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRejectingTransferId(null);
                                setRejectionReason("");
                              }}
                              className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-xs transition"
                            >
                              Annuler
                            </button>
                          </div>
                          <p className="text-[10px] text-slate-400">
                            Le rejet annule la demande avant toute écriture comptable et sans créditer la caisse destinataire.
                          </p>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => setRejectingTransferId(transfer.id)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-red-500/20 text-slate-300 hover:text-red-300 rounded-md font-medium transition flex items-center gap-1.5 disabled:opacity-50"
                            title="Rejeter la demande avant toute écriture comptable"
                          >
                            <X className="w-3.5 h-3.5" />
                            <span>Rejeter le transfert</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleApprove(transfer)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md font-medium transition flex items-center gap-1.5 shadow-md shadow-emerald-600/20 disabled:opacity-50"
                            title="Autoriser, exécuter l'écriture comptable et créditer la destination"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>
                              {processingId === transfer.id
                                ? "Exécution..."
                                : "Accepter le transfert"}
                            </span>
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

      {/* 2. SAFE -> TILL PHYSICAL RECEIPT CONFIRMATION QUEUE (DISTINCT POST-EXECUTION STEP) */}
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
              Étape 2 : Réception Caisse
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
                        Autorisé par{" "}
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
                            Le signalement de refus physique journalise un incident superviseur sans annuler l'écriture comptable déjà exécutée.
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
                              className="px-3 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded-md font-medium text-xs transition disabled:opacity-50"
                            >
                              Enregistrer le refus physique
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setRefusingReceiptId(transfer.id)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-rose-500/20 text-slate-300 hover:text-rose-300 rounded-md font-medium transition flex items-center gap-1.5 disabled:opacity-50"
                          >
                            <AlertOctagon className="w-3.5 h-3.5" />
                            <span>Signaler un refus physique</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleConfirmReceipt(transfer)}
                            disabled={processingId === transfer.id}
                            className="px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 text-white rounded-md font-medium transition flex items-center gap-1.5 shadow-md shadow-cyan-600/20 disabled:opacity-50"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Confirmer la réception</span>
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
            {refusedReceiptTransfers.map((transfer) => {
              const canResolveThisTransfer = canSupervisorResolveInBranch(transfer);

              return (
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

                  {canResolveThisTransfer ? (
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
                              className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md font-medium text-xs transition disabled:opacity-50"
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
                            className="px-3 py-1.5 bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/30 text-rose-200 rounded-md font-medium text-xs transition disabled:opacity-50"
                          >
                            Résoudre l'incident (Superviseur)
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="p-2 bg-slate-900 border border-slate-800 rounded-md text-[11px] text-rose-300">
                      Incident transmis — En attente de résolution par un Manager de la succursale / Owner avant clôture de la caisse.
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export interface TransferCardActionControlsProps {
  transfer: InternalTransfer;
  currentUser: TransferUserContext;
  assignedTillIds?: string[] | Set<string>;
  linkedEmployeeIds?: string[] | Set<string>;
  managedSafeIds?: string[] | Set<string>;
  authorizedBranchIds?: string[] | Set<string>;
  onTransferUpdated: () => void;
}

/**
 * Compact, fail-closed inline action controls rendered directly on individual transfer cards
 * inside CashConsole ("Mouvements de ma Caisse" / "Historique Récent des Transferts").
 * Mirrors ApprovalQueueWidget strictly:
 * - Gate 23 (PENDING_RECEIPT): ACCEPTER / REJETER ONLY for authorized destination receiver (never sender).
 * - Legacy Step 1 (PENDING_APPROVAL): Accepter / Rejeter ONLY for authorized non-initiator approvers in scope.
 * - Legacy Step 2 (SAFE -> TILL EXECUTED + PENDING_RECEIPT): Confirmer / Refuser réception ONLY for assigned destination teller.
 */
export const TransferCardActionControls: React.FC<TransferCardActionControlsProps> = ({
  transfer,
  currentUser,
  assignedTillIds,
  linkedEmployeeIds,
  managedSafeIds,
  authorizedBranchIds,
  onTransferUpdated
}) => {
  const [, setPermissionVersion] = useState(0);
  useEffect(() => {
    return PermissionService.subscribe(() => {
      setPermissionVersion((v) => v + 1);
    });
  }, []);

  const [mode, setMode] = useState<"IDLE" | "REJECT" | "REJECT_INCOMING" | "CANCEL" | "REFUSE_RECEIPT">("IDLE");
  const [reason, setReason] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const inFlightRef = useRef<boolean>(false);
  const attemptKeysRef = useRef<Map<string, string>>(new Map());

  const assignedTillSet = useMemo(() => {
    if (!assignedTillIds) return new Set<string>();
    return assignedTillIds instanceof Set ? assignedTillIds : new Set<string>(assignedTillIds);
  }, [assignedTillIds]);

  const managedSafeSet = useMemo(() => {
    if (!managedSafeIds) return new Set<string>();
    return managedSafeIds instanceof Set ? managedSafeIds : new Set<string>(managedSafeIds);
  }, [managedSafeIds]);

  const linkedEmployeeSet = useMemo(() => {
    if (!linkedEmployeeIds) return new Set<string>();
    return linkedEmployeeIds instanceof Set ? linkedEmployeeIds : new Set<string>(linkedEmployeeIds);
  }, [linkedEmployeeIds]);

  const authorizedBranchSet = useMemo(() => {
    if (!authorizedBranchIds) return new Set<string>();
    return authorizedBranchIds instanceof Set ? authorizedBranchIds : new Set<string>(authorizedBranchIds);
  }, [authorizedBranchIds]);

  const actorBranchId = String(
    currentUser?.branch_id || (currentUser as any)?.branchId || ""
  ).trim();

  const acquireAttempt = (actionPrefix: string): { mapKey: string; idempotencyKey: string } | null => {
    if (inFlightRef.current) return null;
    inFlightRef.current = true;
    const mapKey = `${actionPrefix}:${transfer.id}`;
    let idempotencyKey = attemptKeysRef.current.get(mapKey);
    if (!idempotencyKey) {
      idempotencyKey = `idemp_${actionPrefix}_${transfer.id}_${Date.now()}_${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      attemptKeysRef.current.set(mapKey, idempotencyKey);
    }
    return { mapKey, idempotencyKey };
  };

  const releaseAttempt = (mapKey: string, clearKey: boolean) => {
    inFlightRef.current = false;
    if (clearKey) {
      attemptKeysRef.current.delete(mapKey);
    }
  };

  const isPendingIncomingAcceptance = transfer.status === "PENDING_RECEIPT";
  const isPendingApproval = transfer.status === "PENDING_APPROVAL";
  const isSafeToTillPendingReceipt =
    transfer.source_type === "SAFE" &&
    transfer.destination_type === "TILL" &&
    transfer.status === "EXECUTED" &&
    transfer.receipt_status === "PENDING_RECEIPT";
  const isDestinationTillAssigned =
    transfer.destination_type === "TILL" && assignedTillSet.has(transfer.destination_id);

  if (!isPendingIncomingAcceptance && !isPendingApproval && !isSafeToTillPendingReceipt) {
    return null;
  }

  const incomingScopeCheck = isPendingIncomingAcceptance
    ? canActorDecideIncomingTransferInScope({
        transfer,
        actorId: currentUser.id,
        actorRole: currentUser?.role,
        actorBranchId,
        assignedTillIds: assignedTillSet,
        linkedEmployeeIds: linkedEmployeeSet,
        managedSafeIds: managedSafeSet,
        authorizedBranchIds: authorizedBranchSet
      })
    : null;

  const canCancelCard =
    isPendingIncomingAcceptance &&
    canActorCancelTransferInScope({
      transfer,
      actorId: currentUser.id,
      actorRole: currentUser?.role,
      actorBranchId,
      authorizedBranchIds: authorizedBranchSet
    });

  const scopeCheck = isPendingApproval
    ? canActorApproveTransferInScope({
        transfer,
        actorId: currentUser.id,
        actorRole: currentUser?.role,
        actorBranchId
      })
    : null;

  const handleAcceptIncoming = async () => {
    if (!incomingScopeCheck?.allowed) {
      setErrorMessage("Accès refusé : seul le responsable autorisé de la destination peut accepter ce transfert.");
      return;
    }
    const attempt = acquireAttempt("hist_acc_inc");
    if (!attempt) return;
    let clearKey = false;
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/accept`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            notes: "Accepté depuis l'historique des transferts",
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );
      clearKey = true;
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) clearKey = true;
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors de l'acceptation du transfert."));
    } finally {
      releaseAttempt(attempt.mapKey, clearKey);
      setIsProcessing(false);
    }
  };

  const handleRejectIncoming = async () => {
    if (!incomingScopeCheck?.allowed) {
      setErrorMessage("Accès refusé : seul le responsable autorisé de la destination peut rejeter ce transfert.");
      return;
    }
    if (!reason || reason.trim().length < 5) {
      setErrorMessage("Le motif de rejet doit comporter au moins 5 caractères.");
      return;
    }
    const attempt = acquireAttempt("hist_rej_inc");
    if (!attempt) return;
    let clearKey = false;
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/reject-incoming`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            rejectionReason: reason.trim(),
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );
      clearKey = true;
      setMode("IDLE");
      setReason("");
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) clearKey = true;
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors du rejet du transfert."));
    } finally {
      releaseAttempt(attempt.mapKey, clearKey);
      setIsProcessing(false);
    }
  };

  const handleApprove = async () => {
    if (!scopeCheck?.allowed) {
      setErrorMessage("Accès refusé pour l'acceptation de ce transfert.");
      return;
    }
    const attempt = acquireAttempt("hist_app");
    if (!attempt) return;
    let clearKey = false;
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/approve`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            approvalNotes: "Accepté et exécuté depuis l'historique des transferts",
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );
      clearKey = true;
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) clearKey = true;
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors de l'acceptation du transfert."));
    } finally {
      releaseAttempt(attempt.mapKey, clearKey);
      setIsProcessing(false);
    }
  };

  const handleReject = async () => {
    if (!scopeCheck?.allowed) {
      setErrorMessage("Accès refusé pour le rejet de ce transfert.");
      return;
    }
    if (!reason || reason.trim().length < 5) {
      setErrorMessage("Le motif de rejet doit comporter au moins 5 caractères.");
      return;
    }
    const attempt = acquireAttempt("hist_rej");
    if (!attempt) return;
    let clearKey = false;
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/reject`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            rejectionReason: reason.trim(),
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );
      clearKey = true;
      setMode("IDLE");
      setReason("");
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) clearKey = true;
      setErrorMessage(formatApiErrorMessage(err, "Erreur lors du rejet du transfert."));
    } finally {
      releaseAttempt(attempt.mapKey, clearKey);
      setIsProcessing(false);
    }
  };

  const handleConfirmReceipt = async () => {
    if (!isDestinationTillAssigned) return;
    const attempt = acquireAttempt("hist_rcpt_ok");
    if (!attempt) return;
    let clearKey = false;
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/confirm-receipt`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            notes: "Réception physique confirmée en caisse",
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );
      clearKey = true;
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) clearKey = true;
      setErrorMessage(
        formatApiErrorMessage(err, "Erreur lors de la confirmation de réception physique.")
      );
    } finally {
      releaseAttempt(attempt.mapKey, clearKey);
      setIsProcessing(false);
    }
  };

  const handleRefuseReceipt = async () => {
    if (!isDestinationTillAssigned) return;
    if (!reason || reason.trim().length < 5) {
      setErrorMessage("Le motif de refus physique doit comporter au moins 5 caractères.");
      return;
    }
    const attempt = acquireAttempt("hist_rcpt_ref");
    if (!attempt) return;
    let clearKey = false;
    setIsProcessing(true);
    setErrorMessage(null);
    try {
      await safeFetchJson(
        `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/refuse-receipt`,
        {
          method: "POST",
          headers: {
            "x-business-id": transfer.business_id,
            "Idempotency-Key": attempt.idempotencyKey
          },
          body: JSON.stringify({
            businessId: transfer.business_id,
            reason: reason.trim(),
            idempotencyKey: attempt.idempotencyKey
          })
        }
      );
      clearKey = true;
      setMode("IDLE");
      setReason("");
      onTransferUpdated();
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 0;
      if (status >= 400 && status < 500) clearKey = true;
      setErrorMessage(
        formatApiErrorMessage(err, "Erreur lors du signalement du refus de réception.")
      );
    } finally {
      releaseAttempt(attempt.mapKey, clearKey);
      setIsProcessing(false);
    }
  };

  // Gate 23: Incoming transfer awaiting explicit destination decision
  if (isPendingIncomingAcceptance && incomingScopeCheck) {
    if (incomingScopeCheck.allowed) {
      return (
        <div className="pt-2 mt-1 border-t border-emerald-500/20 space-y-2">
          {errorMessage && (
            <div className="p-2 bg-red-500/10 border border-red-500/20 rounded text-[11px] text-red-400">
              {errorMessage}
            </div>
          )}
          {mode === "REJECT_INCOMING" ? (
            <div className="space-y-1.5">
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Motif de rejet obligatoire (min. 5 car.)..."
                className="w-full bg-slate-900 border border-red-500/30 rounded-md px-2 py-1 text-[11px] text-white focus:outline-hidden"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setMode("IDLE");
                    setReason("");
                    setErrorMessage(null);
                  }}
                  className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] transition cursor-pointer"
                >
                  Annuler
                </button>
                <button
                  type="button"
                  onClick={handleRejectIncoming}
                  disabled={isProcessing}
                  className="px-2.5 py-1 bg-red-600 hover:bg-red-500 text-white rounded font-medium text-[11px] transition disabled:opacity-50 cursor-pointer"
                >
                  Confirmer le rejet
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setErrorMessage(null);
                  setMode("REJECT_INCOMING");
                }}
                disabled={isProcessing}
                className="px-2.5 py-1 bg-slate-800 hover:bg-red-500/20 text-slate-200 hover:text-red-300 rounded font-medium text-[11px] transition flex items-center gap-1 disabled:opacity-50 cursor-pointer"
              >
                <X className="w-3 h-3" />
                <span>Rejeter</span>
              </button>
              <button
                type="button"
                onClick={handleAcceptIncoming}
                disabled={isProcessing}
                className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded font-medium text-[11px] transition flex items-center gap-1 shadow-sm shadow-emerald-600/20 disabled:opacity-50 cursor-pointer"
              >
                <Check className="w-3 h-3" />
                <span>{isProcessing ? "Traitement..." : "Accepter"}</span>
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div className="pt-1.5 mt-1 border-t border-slate-900 space-y-1.5 text-[10px] text-amber-300/90">
        {errorMessage && (
          <div className="p-2 bg-red-500/10 border border-red-500/20 rounded text-[11px] text-red-400">
            {errorMessage}
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <span>
            {incomingScopeCheck.reason === "SELF_INITIATOR"
              ? "🔒 Envoyé par vous — en attente d'acceptation du destinataire"
              : `⏳ En attente de décision du responsable de ${transfer.destination_name}`}
          </span>
          {canCancelCard && mode !== "CANCEL" && (
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setMode("CANCEL");
              }}
              disabled={isProcessing}
              className="px-2 py-0.5 bg-slate-800 hover:bg-amber-500/20 text-slate-200 hover:text-amber-300 rounded font-medium text-[10px] transition cursor-pointer shrink-0"
            >
              Annuler
            </button>
          )}
        </div>
        {canCancelCard && mode === "CANCEL" && (
          <div className="space-y-1.5">
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Motif d'annulation obligatoire (min. 5 car.)..."
              className="w-full bg-slate-900 border border-amber-500/30 rounded-md px-2 py-1 text-[11px] text-white focus:outline-hidden"
            />
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setMode("IDLE");
                  setReason("");
                  setErrorMessage(null);
                }}
                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] transition cursor-pointer"
              >
                Fermer
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (!reason || reason.trim().length < 5) {
                    setErrorMessage("Le motif d'annulation doit comporter au moins 5 caractères.");
                    return;
                  }
                  const attempt = acquireAttempt("hist_cancel");
                  if (!attempt) return;
                  let clearKey = false;
                  setIsProcessing(true);
                  setErrorMessage(null);
                  try {
                    await safeFetchJson(
                      `/api/cash/transfers/internal/${encodeURIComponent(transfer.id)}/cancel`,
                      {
                        method: "POST",
                        headers: {
                          "x-business-id": transfer.business_id,
                          "Idempotency-Key": attempt.idempotencyKey
                        },
                        body: JSON.stringify({
                          businessId: transfer.business_id,
                          cancellationReason: reason.trim(),
                          idempotencyKey: attempt.idempotencyKey
                        })
                      }
                    );
                    clearKey = true;
                    setMode("IDLE");
                    setReason("");
                    onTransferUpdated();
                  } catch (err: any) {
                    const status = typeof err?.status === "number" ? err.status : 0;
                    if (status >= 400 && status < 500) clearKey = true;
                    setErrorMessage(formatApiErrorMessage(err, "Erreur lors de l'annulation du transfert."));
                  } finally {
                    releaseAttempt(attempt.mapKey, clearKey);
                    setIsProcessing(false);
                  }
                }}
                disabled={isProcessing}
                className="px-2.5 py-1 bg-amber-600 hover:bg-amber-500 text-white rounded font-medium text-[11px] transition disabled:opacity-50 cursor-pointer"
              >
                Confirmer l'annulation
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Step 1: Legacy Accounting Approval / Rejection directly on card
  if (isPendingApproval && scopeCheck) {
    if (scopeCheck.allowed) {
      return (
        <div className="pt-2 mt-1 border-t border-slate-800/80 space-y-2">
          {errorMessage && (
            <div className="p-2 bg-red-500/10 border border-red-500/20 rounded text-[11px] text-red-400">
              {errorMessage}
            </div>
          )}
          {mode === "REJECT" ? (
            <div className="space-y-1.5">
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Motif de rejet obligatoire (min. 5 car.)..."
                className="w-full bg-slate-900 border border-red-500/30 rounded-md px-2 py-1 text-[11px] text-white focus:outline-hidden"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setMode("IDLE");
                    setReason("");
                    setErrorMessage(null);
                  }}
                  className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] transition cursor-pointer"
                >
                  Annuler
                </button>
                <button
                  type="button"
                  onClick={handleReject}
                  disabled={isProcessing}
                  className="px-2.5 py-1 bg-red-600 hover:bg-red-500 text-white rounded font-medium text-[11px] transition disabled:opacity-50 cursor-pointer"
                >
                  Confirmer le rejet
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setErrorMessage(null);
                  setMode("REJECT");
                }}
                disabled={isProcessing}
                className="px-2.5 py-1 bg-slate-800 hover:bg-red-500/20 text-slate-300 hover:text-red-300 rounded font-medium text-[11px] transition flex items-center gap-1 disabled:opacity-50 cursor-pointer"
              >
                <X className="w-3 h-3" />
                <span>Rejeter le transfert</span>
              </button>
              <button
                type="button"
                onClick={handleApprove}
                disabled={isProcessing}
                className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded font-medium text-[11px] transition flex items-center gap-1 shadow-sm shadow-emerald-600/20 disabled:opacity-50 cursor-pointer"
              >
                <Check className="w-3 h-3" />
                <span>{isProcessing ? "Exécution..." : "Accepter le transfert"}</span>
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div className="pt-1.5 mt-1 border-t border-slate-900 text-[10px] text-amber-300/90 flex items-center justify-between gap-2">
        <span>
          {scopeCheck.reason === "MAKER_CHECKER"
            ? "🔒 Maker-Checker : validation requise par un autre approbateur"
            : isDestinationTillAssigned
            ? "⏳ Étape 1 : En attente d'approbation Manager/Owner avant réception en caisse"
            : scopeCheck.reason === "BRANCH_SCOPE"
            ? "🔒 Hors périmètre succursale"
            : scopeCheck.reason === "OWNER_SAFE_POLICY"
            ? "🔒 Validation réservée à un autre Owner"
            : "Approbation comptable réservée Manager / Owner / Admin"}
        </span>
      </div>
    );
  }

  // Step 2: Physical Receipt Confirmation / Refusal for Destination Teller directly on card
  if (isSafeToTillPendingReceipt && isDestinationTillAssigned) {
    return (
      <div className="pt-2 mt-1 border-t border-cyan-500/20 space-y-2">
        {errorMessage && (
          <div className="p-2 bg-red-500/10 border border-red-500/20 rounded text-[11px] text-red-400">
            {errorMessage}
          </div>
        )}
        {mode === "REFUSE_RECEIPT" ? (
          <div className="space-y-1.5">
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Motif obligatoire (ex. espèces non reçues, écart montant)..."
              className="w-full bg-slate-900 border border-rose-500/40 rounded-md px-2 py-1 text-[11px] text-white focus:outline-hidden"
            />
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setMode("IDLE");
                  setReason("");
                  setErrorMessage(null);
                }}
                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] transition cursor-pointer"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={handleRefuseReceipt}
                disabled={isProcessing}
                className="px-2.5 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded font-medium text-[11px] transition disabled:opacity-50 cursor-pointer"
              >
                Enregistrer le refus physique
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setMode("REFUSE_RECEIPT");
              }}
              disabled={isProcessing}
              className="px-2.5 py-1 bg-slate-800 hover:bg-rose-500/20 text-slate-300 hover:text-rose-300 rounded font-medium text-[11px] transition flex items-center gap-1 disabled:opacity-50 cursor-pointer"
            >
              <AlertOctagon className="w-3 h-3" />
              <span>Signaler un refus physique</span>
            </button>
            <button
              type="button"
              onClick={handleConfirmReceipt}
              disabled={isProcessing}
              className="px-2.5 py-1 bg-cyan-600 hover:bg-cyan-500 text-white rounded font-medium text-[11px] transition flex items-center gap-1 shadow-sm shadow-cyan-600/20 disabled:opacity-50 cursor-pointer"
            >
              <CheckCircle2 className="w-3 h-3" />
              <span>{isProcessing ? "Confirmation..." : "Confirmer la réception"}</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  return null;
};

